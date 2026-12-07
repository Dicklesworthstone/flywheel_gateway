/**
 * Tests for CAAM (Coding Agent Account Manager) module.
 *
 * Tests profile management, pool operations, and rotation strategies.
 */

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import { restoreRealDb } from "./test-utils/db-mock-restore";

// Mock the logger with child method (needed for service dependencies)
const mockLogger = {
  info: () => {},
  error: () => {},
  warn: () => {},
  debug: () => {},
  child: () => mockLogger,
};

mock.module("../services/logger", () => ({
  logger: mockLogger,
}));

// Ensure we use the real db by re-mocking with the real implementation
// This prevents other test files' db mocks from affecting these tests
import { Database } from "bun:sqlite";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as schema from "../db/schema";

// Default to an in-memory DB to avoid touching any on-disk dev database when a
// test file is run without DB_FILE_NAME configured.
const dbFile = process.env["DB_FILE_NAME"] ?? ":memory:";
const realSqlite = new Database(dbFile);

function runMigrations(sqliteDb: Database): void {
  const migrationsFolder = join(import.meta.dir, "../db/migrations");
  const migrationFiles = readdirSync(migrationsFolder)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  sqliteDb.exec(`
    CREATE TABLE IF NOT EXISTS "__drizzle_migrations" (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      hash TEXT NOT NULL,
      created_at INTEGER
    )
  `);

  const appliedMigrations = new Set(
    (
      sqliteDb.query(`SELECT hash FROM "__drizzle_migrations"`).all() as {
        hash: string;
      }[]
    ).map((row) => row.hash),
  );

  for (const file of migrationFiles) {
    if (appliedMigrations.has(file)) continue;

    const raw = readFileSync(join(migrationsFolder, file), "utf-8");
    const statements = raw
      .split("--> statement-breakpoint")
      .map((statement) => statement.trim())
      .filter(Boolean);

    for (const stmt of statements) {
      sqliteDb.exec(stmt);
    }

    sqliteDb
      .query(
        `INSERT INTO "__drizzle_migrations" (hash, created_at) VALUES (?, ?)`,
      )
      .run(file, Date.now());
  }
}

realSqlite.exec("PRAGMA journal_mode = WAL");
realSqlite.exec("PRAGMA synchronous = NORMAL");
realSqlite.exec("PRAGMA foreign_keys = ON");
runMigrations(realSqlite);

const realDb = drizzle(realSqlite, { schema });

mock.module("../db", () => ({
  db: realDb,
  sqlite: realSqlite,
}));

afterAll(() => {
  mock.restore();
  // Restore real db module for other test files (mock.restore doesn't restore mock.module)
  restoreRealDb();
});

import {
  createMockCaamExecutor,
  type MockCaamExecutor,
} from "@flywheel/test-utils";
import { eq } from "drizzle-orm";
import {
  activateProfile,
  createProfile,
  deleteProfile,
  getByoaStatus,
  getPool,
  getPoolProfiles,
  getProfile,
  listProfiles,
  markVerified,
  recordIsolatedProfileRateLimit,
  resolveIsolatedAccountCandidates,
  resolveIsolatedProfileEnvironment,
  revalidateIsolatedAccountCandidate,
  setCooldown,
  updateProfile,
  verifyProfile,
} from "../caam/account.service";
import {
  handleRateLimit,
  isRateLimitError,
  peekNextProfile,
  rotate,
} from "../caam/rotation";
import {
  CaamRunner,
  DockerExecutor,
  LocalExecutor,
  parseIsolatedProfileEnvironment,
  setCaamRunnerForTesting,
} from "../caam/runner";
import type { AccountProfile, ProviderId } from "../caam/types";
import { db } from "../db";
import {
  accountPoolMembers,
  accountPools,
  accountProfiles,
} from "../db/schema";
import { accounts as accountsRoutes } from "../routes/accounts";

function useSavedProfiles(...profiles: AccountProfile[]): MockCaamExecutor {
  const executor = createMockCaamExecutor({
    validations: profiles.map((profile) => ({
      provider: profile.provider,
      profile: profile.name,
      valid: true,
      method: "passive",
    })),
  });
  setCaamRunnerForTesting(new CaamRunner(executor));
  return executor;
}

describe("CAAM Account Service", () => {
  beforeEach(() => {
    useSavedProfiles();
  });
  // Clean up test data after each test
  afterEach(async () => {
    setCaamRunnerForTesting(null);
    await db.delete(accountPoolMembers);
    await db.delete(accountProfiles);
    await db.delete(accountPools);
  });

  describe("createProfile", () => {
    test("creates a profile with default values", async () => {
      const profile = await createProfile({
        workspaceId: "test-ws",
        provider: "claude",
        name: "Test Profile",
        authMode: "device_code",
      });

      expect(profile.id).toMatch(/^prof_/);
      expect(profile.workspaceId).toBe("test-ws");
      expect(profile.provider).toBe("claude");
      expect(profile.name).toBe("Test Profile");
      expect(profile.authMode).toBe("device_code");
      expect(profile.credentialSource).toBe("vault");
      expect(profile.status).toBe("unlinked");
      expect(profile.artifacts.authFilesPresent).toBe(false);
    });

    test("creates a profile with labels", async () => {
      const profile = await createProfile({
        workspaceId: "test-ws",
        provider: "codex",
        name: "Work Account",
        authMode: "api_key",
        labels: ["work", "primary"],
      });

      expect(profile.labels).toEqual(["work", "primary"]);
    });

    test("automatically creates a pool for the provider", async () => {
      await createProfile({
        workspaceId: "test-ws",
        provider: "gemini",
        name: "Gemini Profile",
        authMode: "oauth_browser",
      });

      const pool = await getPool("test-ws", "gemini");
      expect(pool).not.toBeNull();
      expect(pool!.provider).toBe("gemini");
      expect(pool!.rotationStrategy).toBe("smart");
    });
  });

  describe("getProfile", () => {
    test("returns profile by ID", async () => {
      const created = await createProfile({
        workspaceId: "test-ws",
        provider: "claude",
        name: "Test",
        authMode: "device_code",
      });

      const profile = await getProfile(created.id);
      expect(profile).not.toBeNull();
      expect(profile!.id).toBe(created.id);
    });

    test("returns null for non-existent profile", async () => {
      const profile = await getProfile("non-existent-id");
      expect(profile).toBeNull();
    });
  });

  describe("listProfiles", () => {
    test("lists all profiles", async () => {
      await createProfile({
        workspaceId: "test-ws",
        provider: "claude",
        name: "Profile 1",
        authMode: "device_code",
      });
      await createProfile({
        workspaceId: "test-ws",
        provider: "codex",
        name: "Profile 2",
        authMode: "api_key",
      });

      const result = await listProfiles();
      expect(result.profiles.length).toBeGreaterThanOrEqual(2);
    });

    test("filters by workspaceId", async () => {
      await createProfile({
        workspaceId: "ws-1",
        provider: "claude",
        name: "WS1 Profile",
        authMode: "device_code",
      });
      await createProfile({
        workspaceId: "ws-2",
        provider: "claude",
        name: "WS2 Profile",
        authMode: "device_code",
      });

      const result = await listProfiles({ workspaceId: "ws-1" });
      expect(result.profiles.every((p) => p.workspaceId === "ws-1")).toBe(true);
    });

    test("filters by provider", async () => {
      await createProfile({
        workspaceId: "test-ws",
        provider: "claude",
        name: "Claude Profile",
        authMode: "device_code",
      });
      await createProfile({
        workspaceId: "test-ws",
        provider: "codex",
        name: "Codex Profile",
        authMode: "api_key",
      });

      const result = await listProfiles({ provider: "claude" });
      expect(result.profiles.every((p) => p.provider === "claude")).toBe(true);
    });

    test("respects limit", async () => {
      for (let i = 0; i < 5; i++) {
        await createProfile({
          workspaceId: "test-ws",
          provider: "claude",
          name: `Profile ${i}`,
          authMode: "device_code",
        });
      }

      const result = await listProfiles({ limit: 3 });
      expect(result.profiles.length).toBeLessThanOrEqual(3);
      expect(result.pagination.hasMore).toBe(true);
    });
  });

  describe("updateProfile", () => {
    test("updates profile name", async () => {
      const created = await createProfile({
        workspaceId: "test-ws",
        provider: "claude",
        name: "Original",
        authMode: "device_code",
      });

      const updated = await updateProfile(created.id, { name: "Updated" });
      expect(updated!.name).toBe("Updated");
    });

    test("updates profile status", async () => {
      const created = await createProfile({
        workspaceId: "test-ws",
        provider: "claude",
        name: "Test",
        authMode: "device_code",
      });

      const updated = await updateProfile(created.id, {
        status: "error",
        statusMessage: "Test error",
      });
      expect(updated!.status).toBe("error");
      expect(updated!.statusMessage).toBe("Test error");
    });

    test("returns null for non-existent profile", async () => {
      const result = await updateProfile("non-existent", { name: "Test" });
      expect(result).toBeNull();
    });
  });

  describe("deleteProfile", () => {
    test("deletes existing profile", async () => {
      const created = await createProfile({
        workspaceId: "test-ws",
        provider: "claude",
        name: "To Delete",
        authMode: "device_code",
      });

      const deleted = await deleteProfile(created.id);
      expect(deleted).toBe(true);

      const after = await getProfile(created.id);
      expect(after).toBeNull();
    });

    test("returns false for non-existent profile", async () => {
      const deleted = await deleteProfile("non-existent");
      expect(deleted).toBe(false);
    });
  });

  describe("setCooldown", () => {
    test("sets profile to cooldown status", async () => {
      const created = await createProfile({
        workspaceId: "test-ws",
        provider: "claude",
        name: "Test",
        authMode: "device_code",
      });

      await markVerified(created.id);
      const cooled = await setCooldown(created.id, 15, "Rate limited");

      expect(cooled!.status).toBe("cooldown");
      expect(cooled!.statusMessage).toContain("Rate limited");
      expect(cooled!.cooldownUntil).toBeDefined();
      expect(cooled!.cooldownUntil!.getTime()).toBeGreaterThan(Date.now());
    });
  });

  describe("markVerified", () => {
    test("marks profile as verified", async () => {
      const created = await createProfile({
        workspaceId: "test-ws",
        provider: "claude",
        name: "Test",
        authMode: "device_code",
      });

      const verified = await markVerified(created.id);

      expect(verified!.status).toBe("verified");
      expect(verified!.healthScore).toBe(100);
      expect(verified!.artifacts.authFilesPresent).toBe(true);
      expect(verified!.lastVerifiedAt).toBeDefined();
    });
  });

  describe("activateProfile", () => {
    test("activates a profile and updates lastUsedAt", async () => {
      const created = await createProfile({
        workspaceId: "test-ws",
        provider: "claude",
        name: "Test",
        authMode: "device_code",
      });

      const before = Date.now();
      await markVerified(created.id);
      useSavedProfiles(created);
      const activated = await activateProfile(created.id);

      expect(activated!.lastUsedAt).toBeDefined();
      // Allow 2 second tolerance for database timestamp precision
      expect(activated!.lastUsedAt!.getTime()).toBeGreaterThanOrEqual(
        before - 2000,
      );
      expect(activated!.lastUsedAt!.getTime()).toBeLessThanOrEqual(
        Date.now() + 2000,
      );
    });

    test("updates pool's active profile", async () => {
      const created = await createProfile({
        workspaceId: "test-ws",
        provider: "claude",
        name: "Test",
        authMode: "device_code",
      });

      await markVerified(created.id);
      useSavedProfiles(created);
      await activateProfile(created.id);
      const pool = await getPool("test-ws", "claude");

      expect(pool!.activeProfileId).toBe(created.id);
    });
  });

  describe("getByoaStatus", () => {
    test("returns not ready when no verified profiles", async () => {
      await createProfile({
        workspaceId: "test-ws",
        provider: "claude",
        name: "Unlinked",
        authMode: "device_code",
      });

      const status = await getByoaStatus("test-ws");

      expect(status.ready).toBe(false);
      expect(status.verifiedProviders).toEqual([]);
      expect(status.recommendedAction).toBeDefined();
    });

    test("returns ready with verified profile", async () => {
      const created = await createProfile({
        workspaceId: "test-ws",
        provider: "claude",
        name: "Verified",
        authMode: "device_code",
      });
      await markVerified(created.id);

      const status = await getByoaStatus("test-ws");

      expect(status.ready).toBe(true);
      expect(status.verifiedProviders).toContain("claude");
      expect(status.profileSummary.verified).toBe(1);
    });

    test("counts cooldown and error profiles", async () => {
      const p1 = await createProfile({
        workspaceId: "test-ws",
        provider: "claude",
        name: "Profile 1",
        authMode: "device_code",
      });
      const p2 = await createProfile({
        workspaceId: "test-ws",
        provider: "codex",
        name: "Profile 2",
        authMode: "api_key",
      });

      await markVerified(p1.id);
      await setCooldown(p1.id, 15);
      await updateProfile(p2.id, { status: "error" });

      const status = await getByoaStatus("test-ws");

      expect(status.profileSummary.inCooldown).toBe(1);
      expect(status.profileSummary.error).toBe(1);
    });
  });

  describe("getPoolProfiles", () => {
    test("returns profiles in a pool", async () => {
      const p1 = await createProfile({
        workspaceId: "test-ws",
        provider: "claude",
        name: "Profile 1",
        authMode: "device_code",
      });
      const p2 = await createProfile({
        workspaceId: "test-ws",
        provider: "claude",
        name: "Profile 2",
        authMode: "device_code",
      });

      const pool = await getPool("test-ws", "claude");
      const profiles = await getPoolProfiles(pool!.id);

      expect(profiles.length).toBe(2);
      expect(profiles.some((p) => p.id === p1.id)).toBe(true);
      expect(profiles.some((p) => p.id === p2.id)).toBe(true);
    });
  });
});

describe("CAAM Rotation", () => {
  beforeEach(() => {
    useSavedProfiles();
  });
  afterEach(async () => {
    setCaamRunnerForTesting(null);
    await db.delete(accountPoolMembers);
    await db.delete(accountProfiles);
    await db.delete(accountPools);
  });

  describe("rotate", () => {
    test("rotates to next available profile", async () => {
      const p1 = await createProfile({
        workspaceId: "test-ws",
        provider: "claude",
        name: "Profile 1",
        authMode: "device_code",
      });
      const p2 = await createProfile({
        workspaceId: "test-ws",
        provider: "claude",
        name: "Profile 2",
        authMode: "device_code",
      });

      await markVerified(p1.id);
      await markVerified(p2.id);
      useSavedProfiles(p1, p2);
      await activateProfile(p1.id);

      const result = await rotate("test-ws", "claude", "Test rotation");

      expect(result.success).toBe(true);
      expect(result.previousProfileId).toBe(p1.id);
      expect(result.newProfileId).toBe(p2.id);
      expect(result.retriesRemaining).toBeGreaterThanOrEqual(0);
    });

    test("fails when no pool exists", async () => {
      const result = await rotate("non-existent-ws", "claude");

      expect(result.success).toBe(false);
      expect(result.reason).toContain("No pool found");
    });

    test("fails when no profiles available", async () => {
      await createProfile({
        workspaceId: "test-ws",
        provider: "claude",
        name: "Unverified",
        authMode: "device_code",
      });

      const result = await rotate("test-ws", "claude");

      expect(result.success).toBe(false);
      expect(result.reason).toContain("No available profiles");
    });

    test("skips profiles in cooldown", async () => {
      const p1 = await createProfile({
        workspaceId: "test-ws",
        provider: "claude",
        name: "Profile 1",
        authMode: "device_code",
      });
      const p2 = await createProfile({
        workspaceId: "test-ws",
        provider: "claude",
        name: "Profile 2",
        authMode: "device_code",
      });

      await markVerified(p1.id);
      await markVerified(p2.id);
      // Put BOTH profiles in cooldown
      await setCooldown(p1.id, 15);
      await setCooldown(p2.id, 15);

      const result = await rotate("test-ws", "claude");

      // Should fail since all profiles are in cooldown
      expect(result.success).toBe(false);
      expect(result.reason).toContain("No available profiles");
    });
  });

  describe("handleRateLimit", () => {
    test("puts current profile in cooldown and rotates", async () => {
      const p1 = await createProfile({
        workspaceId: "test-ws",
        provider: "claude",
        name: "Profile 1",
        authMode: "device_code",
      });
      const p2 = await createProfile({
        workspaceId: "test-ws",
        provider: "claude",
        name: "Profile 2",
        authMode: "device_code",
      });

      await markVerified(p1.id);
      await markVerified(p2.id);
      useSavedProfiles(p1, p2);
      await activateProfile(p1.id);

      const result = await handleRateLimit(
        "test-ws",
        "claude",
        "429 Too Many Requests",
      );

      expect(result.success).toBe(true);
      expect(result.newProfileId).toBe(p2.id);

      // Check p1 is in cooldown
      const updatedP1 = await getProfile(p1.id);
      expect(updatedP1!.status).toBe("cooldown");
    });

    test("fails when no active profile", async () => {
      await createProfile({
        workspaceId: "test-ws",
        provider: "claude",
        name: "Profile",
        authMode: "device_code",
      });

      const result = await handleRateLimit("test-ws", "claude");

      expect(result.success).toBe(false);
      expect(result.reason).toContain("No active profile");
    });
  });

  describe("isRateLimitError", () => {
    test("detects Claude rate limit errors", () => {
      expect(isRateLimitError("claude", "rate_limit_error")).toBe(true);
      expect(isRateLimitError("claude", "overloaded_error")).toBe(true);
      expect(isRateLimitError("claude", "429")).toBe(true);
      expect(isRateLimitError("claude", "normal error")).toBe(false);
    });

    test("detects Codex rate limit errors", () => {
      expect(isRateLimitError("codex", "rate_limit_exceeded")).toBe(true);
      expect(isRateLimitError("codex", "Too Many Requests")).toBe(true);
      expect(isRateLimitError("codex", "429")).toBe(true);
      expect(isRateLimitError("codex", "normal error")).toBe(false);
    });

    test("detects Gemini rate limit errors", () => {
      expect(isRateLimitError("gemini", "RESOURCE_EXHAUSTED")).toBe(true);
      expect(isRateLimitError("gemini", "quota exceeded")).toBe(true);
      expect(isRateLimitError("gemini", "429")).toBe(true);
      expect(isRateLimitError("gemini", "normal error")).toBe(false);
    });
  });

  describe("peekNextProfile", () => {
    test("returns next profile without actually rotating", async () => {
      const p1 = await createProfile({
        workspaceId: "test-ws",
        provider: "claude",
        name: "Profile 1",
        authMode: "device_code",
      });
      const p2 = await createProfile({
        workspaceId: "test-ws",
        provider: "claude",
        name: "Profile 2",
        authMode: "device_code",
      });

      await markVerified(p1.id);
      await markVerified(p2.id);
      useSavedProfiles(p1, p2);
      await activateProfile(p1.id);

      const next = await peekNextProfile("test-ws", "claude");

      expect(next).not.toBeNull();

      // Verify pool wasn't actually rotated
      const pool = await getPool("test-ws", "claude");
      expect(pool!.activeProfileId).toBe(p1.id);
    });

    test("returns null when no pool exists", async () => {
      const next = await peekNextProfile("non-existent", "claude");
      expect(next).toBeNull();
    });
  });
});

describe("CAAM activation and rotation integration", () => {
  async function readyProfile(name: string, workspaceId = "test-ws") {
    const profile = await createProfile({
      workspaceId,
      provider: "claude",
      name,
      authMode: "oauth_browser",
    });
    return (await markVerified(profile.id))!;
  }

  function gate() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  afterEach(async () => {
    setCaamRunnerForTesting(null);
    await db.delete(accountPoolMembers);
    await db.delete(accountProfiles);
    await db.delete(accountPools);
  });

  test("publishes activation metadata only after the exact saved account is activated", async () => {
    const previous = await readyProfile("previous");
    const next = await readyProfile("next");
    const executor = useSavedProfiles(previous, next);
    await activateProfile(previous.id);
    executor.clearCallHistory();
    const started = gate();
    const finish = gate();
    const workspaces: string[] = [];
    setCaamRunnerForTesting(
      new CaamRunner({
        exec: async (options) => {
          workspaces.push(options.workspaceId);
          if (options.args[0] === "activate") {
            started.resolve();
            await finish.promise;
          }
          return executor.exec(options);
        },
      }),
    );
    const activation = activateProfile(next.id);
    await started.promise;
    try {
      expect((await getPool("test-ws", "claude"))?.activeProfileId).toBe(
        previous.id,
      );
      expect((await getProfile(next.id))?.lastUsedAt).toBeUndefined();
    } finally {
      finish.resolve();
    }
    const result = await activation;
    expect(result?.lastUsedAt).toBeDefined();
    expect((await getPool("test-ws", "claude"))?.activeProfileId).toBe(next.id);
    expect(workspaces).toEqual(["test-ws", "test-ws"]);
    expect(executor.getCallHistory().map((call) => call.args)).toEqual([
      ["validate", "claude", "next", "--json"],
      ["activate", "claude", "next", "--json"],
    ]);
  });

  test("a failed activation preserves the previous account and rotation timestamp, and releases the queue", async () => {
    const previous = await readyProfile("previous");
    const next = await readyProfile("next");
    const executor = useSavedProfiles(previous, next);
    await activateProfile(previous.id);
    const originalPool = await getPool("test-ws", "claude");
    executor.injectFailure(
      "activate claude next",
      "CAAM activation unavailable",
      1,
    );
    await expect(rotate("test-ws", "claude")).rejects.toThrow(
      "CAAM activation unavailable",
    );
    const pool = await getPool("test-ws", "claude");
    expect(pool?.activeProfileId).toBe(previous.id);
    expect(pool?.lastRotatedAt).toEqual(originalPool?.lastRotatedAt);
    expect((await getProfile(next.id))?.lastUsedAt).toBeUndefined();
    executor.clearFailures();
    expect((await rotate("test-ws", "claude")).newProfileId).toBe(next.id);
  });

  test("activation rejects unverified, expired, and cooling accounts without invoking CAAM", async () => {
    const unverified = await createProfile({
      workspaceId: "test-ws",
      provider: "claude",
      name: "unverified",
      authMode: "oauth_browser",
    });
    const expired = await readyProfile("expired");
    const cooling = await readyProfile("cooling");
    const executor = useSavedProfiles(expired, cooling);
    await setCooldown(cooling.id, 15);
    await db
      .update(accountProfiles)
      .set({ tokenExpiresAt: new Date(Date.now() - 60_000) })
      .where(eq(accountProfiles.id, expired.id));
    executor.clearCallHistory();
    for (const profile of [unverified, expired, cooling]) {
      await expect(activateProfile(profile.id)).rejects.toThrow(
        "verified, unexpired, and out of cooldown",
      );
    }
    expect(executor.getCallHistory()).toHaveLength(0);
    expect((await getByoaStatus("test-ws")).ready).toBe(false);
  });

  test("cached verification cannot activate a missing or invalid saved credential", async () => {
    const profile = await readyProfile("missing-from-vault");
    const executor = useSavedProfiles();
    await expect(activateProfile(profile.id)).rejects.toThrow(
      "Saved profile failed passive validation",
    );
    expect((await getProfile(profile.id))?.status).toBe("error");
    expect(
      (await getPool("test-ws", "claude"))?.activeProfileId,
    ).toBeUndefined();
    expect(
      executor.getCallHistory().some((call) => call.args[0] === "activate"),
    ).toBe(false);
    expect((await getByoaStatus("test-ws")).ready).toBe(false);
  });

  test("a failed CAAM cooldown does not publish a successful cooldown", async () => {
    const profile = await readyProfile("work");
    const executor = useSavedProfiles(profile);
    executor.injectFailure("cooldown set", "Workspace unavailable", 1);
    await expect(setCooldown(profile.id, 15)).rejects.toThrow(
      "Workspace unavailable",
    );
    expect((await getProfile(profile.id))?.status).toBe("verified");
    expect((await getProfile(profile.id))?.cooldownUntil).toBeUndefined();
    executor.clearFailures();
    expect((await setCooldown(profile.id, 15))?.status).toBe("cooldown");
  });

  test("reverification retires stale expiry without bypassing an active cooldown", async () => {
    const profile = await readyProfile("work");
    useSavedProfiles(profile);
    const cooling = (await setCooldown(profile.id, 15))!;
    await db
      .update(accountProfiles)
      .set({ tokenExpiresAt: new Date(Date.now() - 60_000) })
      .where(eq(accountProfiles.id, profile.id));
    const verified = (await verifyProfile(profile.id))!;
    expect(verified.status).toBe("cooldown");
    expect(verified.cooldownUntil).toEqual(cooling.cooldownUntil);
    expect(verified.tokenExpiresAt).toBeUndefined();
    expect(verified.artifacts.authFilesPresent).toBe(true);
    expect((await getByoaStatus("test-ws")).ready).toBe(false);
  });

  test("a thrown verification failure removes readiness and releases the mutation queue", async () => {
    const profile = await readyProfile("work");
    const executor = useSavedProfiles(profile);
    class FailingValidationRunner extends CaamRunner {
      override async validateProfile(): Promise<never> {
        throw new Error("Workspace credential store unavailable");
      }
    }
    setCaamRunnerForTesting(new FailingValidationRunner(executor));
    await expect(verifyProfile(profile.id)).rejects.toMatchObject({
      code: "CAAM_UNAVAILABLE",
      status: 503,
    });
    expect((await getProfile(profile.id))?.status).toBe("error");
    expect((await getByoaStatus("test-ws")).ready).toBe(false);
    useSavedProfiles(profile);
    expect((await verifyProfile(profile.id))?.status).toBe("verified");
  });

  test("elapsed cooldown restores verified accounts across readiness, filtered lists and rotation", async () => {
    const profile = await readyProfile("work");
    useSavedProfiles(profile);
    await setCooldown(profile.id, 15);
    expect((await getByoaStatus("test-ws")).ready).toBe(false);
    await db
      .update(accountProfiles)
      .set({ cooldownUntil: new Date(Date.now() - 60_000) })
      .where(eq(accountProfiles.id, profile.id));
    expect((await getByoaStatus("test-ws")).ready).toBe(true);
    expect(
      (
        await listProfiles({ workspaceId: "test-ws", status: ["verified"] })
      ).profiles.map((entry) => entry.id),
    ).toEqual([profile.id]);
    expect((await peekNextProfile("test-ws", "claude"))?.id).toBe(profile.id);
    expect((await getProfile(profile.id))?.cooldownUntil).toBeUndefined();
    expect((await rotate("test-ws", "claude")).newProfileId).toBe(profile.id);
  });

  test("an elapsed timer cannot restore unverified or expired credentials", async () => {
    const expired = await readyProfile("expired");
    const unverified = await createProfile({
      workspaceId: "test-ws",
      provider: "claude",
      name: "unverified",
      authMode: "oauth_browser",
    });
    const past = new Date(Date.now() - 60_000);
    await db
      .update(accountProfiles)
      .set({ status: "cooldown", cooldownUntil: past, tokenExpiresAt: past })
      .where(eq(accountProfiles.id, expired.id));
    await db
      .update(accountProfiles)
      .set({ status: "cooldown", cooldownUntil: past })
      .where(eq(accountProfiles.id, unverified.id));
    expect((await getByoaStatus("test-ws")).ready).toBe(false);
    expect(
      (await listProfiles({ status: ["verified"] })).profiles,
    ).toHaveLength(0);
    expect(await peekNextProfile("test-ws", "claude")).toBeNull();
    expect((await getProfile(expired.id))?.status).toBe("expired");
  });

  test("rate-limit recovery preserves round-robin order while cooling the current account", async () => {
    const profiles = await Promise.all([
      readyProfile("first"),
      readyProfile("second"),
      readyProfile("third"),
    ]);
    const [first, second, third] = profiles as [
      AccountProfile,
      AccountProfile,
      AccountProfile,
    ];
    const executor = useSavedProfiles(...profiles);
    const pool = (await getPool("test-ws", "claude"))!;
    await db
      .update(accountPools)
      .set({ rotationStrategy: "round_robin" })
      .where(eq(accountPools.id, pool.id));
    for (let index = 0; index < profiles.length; index++) {
      await db
        .update(accountPoolMembers)
        .set({ priority: index })
        .where(eq(accountPoolMembers.profileId, profiles[index]!.id));
    }
    await activateProfile(second.id);
    executor.clearCallHistory();
    const result = await handleRateLimit("test-ws", "claude", "429");
    expect(result.previousProfileId).toBe(second.id);
    expect(result.newProfileId).toBe(third.id);
    expect((await getProfile(second.id))?.status).toBe("cooldown");
    expect((await getProfile(first.id))?.lastUsedAt).toBeUndefined();
    const calls = executor.getCallHistory().map((call) => call.args);
    expect(calls[0]).toEqual([
      "cooldown",
      "set",
      "claude/second",
      "--minutes",
      String(pool.cooldownMinutesDefault),
      "--notes",
      "Rate limit: 429",
    ]);
    expect(calls.slice(1)).toEqual([
      ["validate", "claude", "third", "--json"],
      ["activate", "claude", "third", "--json"],
    ]);
  });

  test("rotation does not report the current account as an alternative", async () => {
    const profile = await readyProfile("only-account");
    const executor = useSavedProfiles(profile);
    await activateProfile(profile.id);
    executor.clearCallHistory();
    expect((await rotate("test-ws", "claude")).success).toBe(false);
    expect(await peekNextProfile("test-ws", "claude")).toBeNull();
    expect(executor.getCallHistory()).toHaveLength(0);
    expect((await getPool("test-ws", "claude"))?.lastRotatedAt).toBeUndefined();
  });

  test("concurrent rotations select from the last confirmed state", async () => {
    const profiles = await Promise.all([
      readyProfile("first"),
      readyProfile("second"),
      readyProfile("third"),
    ]);
    const [first, second, third] = profiles as [
      AccountProfile,
      AccountProfile,
      AccountProfile,
    ];
    const executor = useSavedProfiles(...profiles);
    const pool = (await getPool("test-ws", "claude"))!;
    await db
      .update(accountPools)
      .set({ rotationStrategy: "round_robin" })
      .where(eq(accountPools.id, pool.id));
    for (let index = 0; index < profiles.length; index++) {
      await db
        .update(accountPoolMembers)
        .set({ priority: index })
        .where(eq(accountPoolMembers.profileId, profiles[index]!.id));
    }
    await activateProfile(first.id);
    const started = gate();
    const finish = gate();
    const attempted: string[] = [];
    setCaamRunnerForTesting(
      new CaamRunner({
        exec: async (options) => {
          if (options.args[0] === "activate") {
            attempted.push(options.args[2]!);
            if (options.args[2] === "second") {
              started.resolve();
              await finish.promise;
            }
          }
          return executor.exec(options);
        },
      }),
    );
    const one = rotate("test-ws", "claude");
    await started.promise;
    const two = rotate("test-ws", "claude");
    try {
      expect((await getPool("test-ws", "claude"))?.activeProfileId).toBe(
        first.id,
      );
      expect(attempted).toEqual(["second"]);
    } finally {
      finish.resolve();
    }
    const results = await Promise.all([one, two]);
    expect(results.map((result) => result.newProfileId)).toEqual([
      second.id,
      third.id,
    ]);
    expect(attempted).toEqual(["second", "third"]);
    expect((await getPool("test-ws", "claude"))?.activeProfileId).toBe(
      third.id,
    );
  });

  test("verification cannot attach old credential evidence to a concurrently renamed profile", async () => {
    const profile = await readyProfile("original");
    const executor = useSavedProfiles(profile);
    const started = gate();
    const finish = gate();
    setCaamRunnerForTesting(
      new CaamRunner({
        exec: async (options) => {
          if (options.args[0] === "validate") {
            started.resolve();
            await finish.promise;
          }
          return executor.exec(options);
        },
      }),
    );
    const verification = verifyProfile(profile.id);
    await started.promise;
    const rename = updateProfile(profile.id, { name: "different-vault-entry" });
    try {
      expect((await getProfile(profile.id))?.name).toBe("original");
    } finally {
      finish.resolve();
    }
    await Promise.all([verification, rename]);
    const renamed = (await getProfile(profile.id))!;
    expect(renamed.name).toBe("different-vault-entry");
    expect(renamed.status).toBe("unlinked");
    expect(renamed.lastVerifiedAt).toBeUndefined();
    expect(renamed.artifacts.authFilesPresent).toBe(false);
    expect((await getByoaStatus("test-ws")).ready).toBe(false);
  });

  test("an activation in one workspace does not block another workspace", async () => {
    const first = await readyProfile("first", "workspace-a");
    const second = await readyProfile("second", "workspace-b");
    const executor = useSavedProfiles(first, second);
    const started = gate();
    const finish = gate();
    setCaamRunnerForTesting(
      new CaamRunner({
        exec: async (options) => {
          if (
            options.workspaceId === "workspace-a" &&
            options.args[0] === "activate"
          ) {
            started.resolve();
            await finish.promise;
          }
          return executor.exec(options);
        },
      }),
    );
    const pending = activateProfile(first.id);
    await started.promise;
    try {
      expect((await activateProfile(second.id))?.id).toBe(second.id);
      expect(
        (await getPool("workspace-a", "claude"))?.activeProfileId,
      ).toBeUndefined();
      expect((await getPool("workspace-b", "claude"))?.activeProfileId).toBe(
        second.id,
      );
    } finally {
      finish.resolve();
    }
    await pending;
  });

  test("deleting an active Gateway profile clears the metadata pointer without deleting CAAM credentials", async () => {
    const profile = await readyProfile("work");
    const executor = useSavedProfiles(profile);
    await activateProfile(profile.id);
    executor.clearCallHistory();
    expect(await deleteProfile(profile.id)).toBe(true);
    expect(
      (await getPool("test-ws", "claude"))?.activeProfileId,
    ).toBeUndefined();
    expect(executor.getCallHistory()).toHaveLength(0);
  });

  test("activation routes expose eligibility and upstream failures instead of success", async () => {
    const profile = await createProfile({
      workspaceId: "test-ws",
      provider: "claude",
      name: "work",
      authMode: "oauth_browser",
    });
    const executor = useSavedProfiles(profile);
    const unverified = await accountsRoutes.request(
      `/profiles/${profile.id}/activate`,
      { method: "POST" },
    );
    expect(unverified.status).toBe(409);
    expect(((await unverified.json()) as any).error.code).toBe(
      "PROFILE_NOT_READY",
    );
    await markVerified(profile.id);
    executor.injectFailure("activate", "Activation rejected", 1);
    const failed = await accountsRoutes.request(
      `/profiles/${profile.id}/activate`,
      { method: "POST" },
    );
    expect(failed.status).toBe(502);
    expect(((await failed.json()) as any).error.code).toBe("ACTIVATION_FAILED");
    expect(
      (await getPool("test-ws", "claude"))?.activeProfileId,
    ).toBeUndefined();
  });
});

describe("CAAM Types", () => {
  // Import type conversion functions
  const {
    caamAuthModeToGateway,
    gatewayAuthModeToCaam,
    parseHealthStatus,
    RATE_LIMIT_SIGNATURES,
    DEFAULT_COOLDOWN_MINUTES,
  } = require("../caam/types");

  describe("caamAuthModeToGateway", () => {
    test("converts oauth to oauth_browser", () => {
      expect(caamAuthModeToGateway("oauth")).toBe("oauth_browser");
    });

    test("converts device-code to device_code", () => {
      expect(caamAuthModeToGateway("device-code")).toBe("device_code");
    });

    test("converts api-key to api_key", () => {
      expect(caamAuthModeToGateway("api-key")).toBe("api_key");
    });

    test("converts vertex-adc to vertex_adc", () => {
      expect(caamAuthModeToGateway("vertex-adc")).toBe("vertex_adc");
    });

    test("returns device_code for unknown mode", () => {
      expect(caamAuthModeToGateway("unknown" as any)).toBe("device_code");
    });
  });

  describe("gatewayAuthModeToCaam", () => {
    test("converts oauth_browser to oauth", () => {
      expect(gatewayAuthModeToCaam("oauth_browser")).toBe("oauth");
    });

    test("converts device_code to device-code", () => {
      expect(gatewayAuthModeToCaam("device_code")).toBe("device-code");
    });

    test("converts api_key to api-key", () => {
      expect(gatewayAuthModeToCaam("api_key")).toBe("api-key");
    });

    test("converts vertex_adc to vertex-adc", () => {
      expect(gatewayAuthModeToCaam("vertex_adc")).toBe("vertex-adc");
    });

    test("returns device-code for unknown mode", () => {
      expect(gatewayAuthModeToCaam("unknown" as any)).toBe("device-code");
    });
  });

  describe("parseHealthStatus", () => {
    test("parses healthy status", () => {
      expect(parseHealthStatus("healthy")).toBe("healthy");
      expect(parseHealthStatus("HEALTHY")).toBe("healthy");
      expect(parseHealthStatus("Healthy")).toBe("healthy");
    });

    test("parses warning status", () => {
      expect(parseHealthStatus("warning")).toBe("warning");
      expect(parseHealthStatus("WARNING")).toBe("warning");
    });

    test("parses critical status", () => {
      expect(parseHealthStatus("critical")).toBe("critical");
      expect(parseHealthStatus("CRITICAL")).toBe("critical");
    });

    test("returns unknown for invalid input", () => {
      expect(parseHealthStatus("invalid")).toBe("unknown");
      expect(parseHealthStatus("")).toBe("unknown");
      expect(parseHealthStatus("error")).toBe("unknown");
    });
  });

  describe("RATE_LIMIT_SIGNATURES", () => {
    test("has patterns for claude", () => {
      expect(RATE_LIMIT_SIGNATURES.claude).toBeDefined();
      expect(RATE_LIMIT_SIGNATURES.claude.length).toBeGreaterThan(0);
      expect(RATE_LIMIT_SIGNATURES.claude).toContain("rate limit");
      expect(RATE_LIMIT_SIGNATURES.claude).toContain("429");
    });

    test("has patterns for codex", () => {
      expect(RATE_LIMIT_SIGNATURES.codex).toBeDefined();
      expect(RATE_LIMIT_SIGNATURES.codex.length).toBeGreaterThan(0);
      expect(RATE_LIMIT_SIGNATURES.codex).toContain("429");
    });

    test("has patterns for gemini", () => {
      expect(RATE_LIMIT_SIGNATURES.gemini).toBeDefined();
      expect(RATE_LIMIT_SIGNATURES.gemini.length).toBeGreaterThan(0);
      expect(RATE_LIMIT_SIGNATURES.gemini).toContain("RESOURCE_EXHAUSTED");
      expect(RATE_LIMIT_SIGNATURES.gemini).toContain("429");
    });
  });

  describe("DEFAULT_COOLDOWN_MINUTES", () => {
    test("has values for all providers", () => {
      expect(DEFAULT_COOLDOWN_MINUTES.claude).toBeDefined();
      expect(DEFAULT_COOLDOWN_MINUTES.codex).toBeDefined();
      expect(DEFAULT_COOLDOWN_MINUTES.gemini).toBeDefined();
    });

    test("has positive cooldown values", () => {
      expect(DEFAULT_COOLDOWN_MINUTES.claude).toBeGreaterThan(0);
      expect(DEFAULT_COOLDOWN_MINUTES.codex).toBeGreaterThan(0);
      expect(DEFAULT_COOLDOWN_MINUTES.gemini).toBeGreaterThan(0);
    });

    test("claude has longer cooldown than gemini", () => {
      // Claude has stricter rate limits, so longer cooldown
      expect(DEFAULT_COOLDOWN_MINUTES.claude).toBeGreaterThan(
        DEFAULT_COOLDOWN_MINUTES.gemini,
      );
    });
  });
});

describe("CAAM Runner", () => {
  let mockExecutor: MockCaamExecutor;
  let runner: CaamRunner;

  beforeEach(() => {
    mockExecutor = createMockCaamExecutor({
      profiles: [
        {
          tool: "claude",
          name: "work",
          active: true,
          health: { status: "healthy", error_count: 0 },
          identity: { email: "user@example.com", plan_type: "pro" },
        },
        {
          tool: "claude",
          name: "personal",
          active: false,
          health: { status: "warning", error_count: 2 },
        },
        {
          tool: "codex",
          name: "default",
          active: true,
          health: { status: "healthy" },
        },
      ],
      statusTools: [
        {
          tool: "claude",
          logged_in: true,
          active_profile: "work",
          health: { status: "healthy", error_count: 0 },
          identity: { email: "user@example.com", plan_type: "pro" },
        },
      ],
    });
    runner = new CaamRunner(mockExecutor as any);
  });

  describe("listProfiles", () => {
    test("lists all profiles from mock CLI", async () => {
      const profiles = await runner.listProfiles("test-ws");

      expect(profiles.length).toBe(3);
      expect(profiles[0]!.name).toBe("work");
      expect(profiles[0]!.active).toBe(true);
    });

    test("filters profiles by provider", async () => {
      const profiles = await runner.listProfiles("test-ws", "claude");

      expect(profiles.length).toBe(2);
      expect(profiles.every((p) => p.provider === "claude")).toBe(true);
    });

    test("returns empty array on CLI failure", async () => {
      mockExecutor.injectFailure("ls", "CLI not found", 127);

      const profiles = await runner.listProfiles("test-ws");

      expect(profiles).toEqual([]);
    });
  });

  describe("getStatus", () => {
    test("returns status for provider", async () => {
      const status = await runner.getStatus("test-ws", "claude");

      expect(status.provider).toBe("claude");
      expect(status.logged_in).toBe(true);
      expect(status.profile).toBe("work");
    });

    test("returns error status on CLI failure", async () => {
      mockExecutor.injectFailure("status", "Command failed", 1);

      const status = await runner.getStatus("test-ws", "claude");

      expect(status.logged_in).toBe(false);
      expect(status.error).toBeDefined();
    });
  });

  describe("activate", () => {
    test("activates a specific profile", async () => {
      const result = await runner.activate("test-ws", "claude", "personal");

      expect(result.success).toBe(true);
      expect(result.profile).toBe("personal");
    });

    test("returns failure on CLI error", async () => {
      mockExecutor.injectFailure("activate", "Profile not found", 1);

      const result = await runner.activate("test-ws", "claude", "nonexistent");

      expect(result.success).toBe(false);
      expect(result.error).toBeDefined();
    });

    test.each([
      "",
      "Activated successfully",
      "null",
      "[]",
      JSON.stringify({ success: true, tool: "codex", profile: "work" }),
      JSON.stringify({ success: true, tool: "claude", profile: "other" }),
      JSON.stringify({ success: "true", tool: "claude", profile: "work" }),
      JSON.stringify({
        success: false,
        tool: "claude",
        profile: "work",
        error: "Rejected",
      }),
      JSON.stringify({
        success: true,
        tool: "claude",
        profile: "work",
        error: "Rejected",
      }),
    ])("does not report activation for an invalid or mismatched response: %s", async (stdout) => {
      const invalidRunner = new CaamRunner({
        exec: async () => ({ stdout, stderr: "", exitCode: 0 }),
      });
      const result = await invalidRunner.activate("test-ws", "claude", "work");
      expect(result.success).toBe(false);
      expect(result.error).toBeDefined();
      expect(result.tool).toBe("claude");
      expect(result.profile).toBe("work");
    });

    test("does not treat a profile name as a CLI flag", async () => {
      for (const name of ["", "  ", "--force", "--auto"]) {
        expect((await runner.activate("test-ws", "claude", name)).success).toBe(
          false,
        );
      }
      expect(mockExecutor.getCallHistory()).toHaveLength(0);
    });
  });

  describe("validateProfile", () => {
    test.each([
      "",
      "  ",
      "--live",
    ])("rejects an invalid saved profile name without invoking CAAM: %s", async (name) => {
      const result = await runner.validateProfile("test-ws", "claude", name);
      expect(result.valid).toBe(false);
      expect(mockExecutor.getCallHistory()).toHaveLength(0);
    });

    test("validates the exact saved profile using passive CAAM validation", async () => {
      const executor = createMockCaamExecutor({
        validations: [
          {
            provider: "codex",
            profile: "work",
            valid: true,
            method: "passive",
          },
        ],
      });
      const result = await new CaamRunner(executor).validateProfile(
        "test-ws",
        "codex",
        "work",
      );
      expect(result).toMatchObject({
        provider: "codex",
        profile: "work",
        valid: true,
        method: "passive",
      });
      expect(executor.getCallHistory().map((call) => call.args)).toEqual([
        ["validate", "codex", "work", "--json"],
      ]);
    });

    test.each([
      "not JSON",
      JSON.stringify([]),
      JSON.stringify([
        {
          provider: "claude",
          profile: "other",
          valid: true,
          method: "passive",
        },
      ]),
      JSON.stringify([
        { provider: "codex", profile: "work", valid: true, method: "passive" },
      ]),
      JSON.stringify([
        {
          provider: "claude",
          profile: "work",
          valid: "true",
          method: "passive",
        },
      ]),
      JSON.stringify([
        {
          provider: "claude",
          profile: "work",
          valid: true,
          method: "passive",
          source: "live",
        },
      ]),
      JSON.stringify([
        {
          provider: "claude",
          profile: "work",
          valid: true,
          method: "passive",
          error: "Invalid credentials",
        },
      ]),
      JSON.stringify([
        { provider: "claude", profile: "work", valid: true, method: "passive" },
        {
          provider: "claude",
          profile: "other",
          valid: true,
          method: "passive",
        },
      ]),
    ])("rejects malformed or mismatched validation even with a successful CLI exit: %s", async (stdout) => {
      const validator = new CaamRunner({
        exec: async () => ({ stdout, stderr: "", exitCode: 0 }),
      });
      const result = await validator.validateProfile(
        "test-ws",
        "claude",
        "work",
      );
      expect(result.valid).toBe(false);
      expect(result.error).toBeDefined();
    });
  });

  describe("activateAuto", () => {
    test("activates using smart rotation", async () => {
      const result = await runner.activateAuto("test-ws", "claude");

      expect(result.success).toBe(true);
      expect(result.new_profile).toBeDefined();
    });

    test("returns failure when no profiles available", async () => {
      mockExecutor.injectFailure("activate", "No profiles available", 1);

      const result = await runner.activateAuto("test-ws", "claude");

      expect(result.success).toBe(false);
      expect(result.reason).toContain("No profiles available");
    });

    test.each([
      "not JSON",
      "null",
      JSON.stringify({ success: true, tool: "codex", profile: "work" }),
      JSON.stringify({ success: true, tool: "claude", profile: "" }),
      JSON.stringify({ success: true, tool: "claude", profile: " " }),
      JSON.stringify({
        success: false,
        tool: "claude",
        profile: "work",
        error: "Rejected",
      }),
      JSON.stringify({
        success: true,
        tool: "claude",
        profile: "work",
        rotation: { algorithm: "smart", selected: "other" },
      }),
    ])("rejects an unconfirmed automatic activation: %s", async (stdout) => {
      const invalidRunner = new CaamRunner({
        exec: async () => ({ stdout, stderr: "", exitCode: 0 }),
      });
      const result = await invalidRunner.activateAuto("test-ws", "claude");
      expect(result.success).toBe(false);
      expect(result.new_profile).toBe("");
      expect(result.provider).toBe("claude");
    });
  });

  describe("setCooldown", () => {
    test("sets cooldown for a profile", async () => {
      // Should complete without throwing
      await runner.setCooldown("test-ws", "claude", "work", 15, "Rate limited");

      const calls = mockExecutor.getCallHistory();
      const cooldownCall = calls.find((c) => c.args[0] === "cooldown");
      expect(cooldownCall).toBeDefined();
      expect(cooldownCall!.args).toEqual([
        "cooldown",
        "set",
        "claude/work",
        "--minutes",
        "15",
        "--notes",
        "Rate limited",
      ]);
    });

    test.each([
      0,
      -1,
      0.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ])("rejects invalid cooldown duration %s without invoking CAAM", async (minutes) => {
      await expect(
        runner.setCooldown("test-ws", "claude", "work", minutes),
      ).rejects.toThrow("positive integer");
      expect(mockExecutor.getCallHistory()).toHaveLength(0);
    });

    test("throws on CLI failure", async () => {
      mockExecutor.injectFailure("cooldown set", "Failed to set", 1);

      await expect(
        runner.setCooldown("test-ws", "claude", "work", 15),
      ).rejects.toThrow();
    });
  });

  describe("clearCooldown", () => {
    test("clears cooldown for a profile", async () => {
      // Should complete without throwing
      await runner.clearCooldown("test-ws", "claude", "work");

      const calls = mockExecutor.getCallHistory();
      const cooldownCall = calls.find((c) => c.args[0] === "cooldown");
      expect(cooldownCall).toBeDefined();
      expect(cooldownCall!.args).toEqual(["cooldown", "clear", "claude/work"]);
    });
  });

  describe("listCooldowns", () => {
    test("lists active cooldowns", async () => {
      mockExecutor.setCooldowns([
        {
          provider: "claude",
          profile: "work",
          hit_at: new Date().toISOString(),
          cooldown_until: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
          remaining_minutes: 15,
          notes: "Rate limited",
        },
      ]);

      const cooldowns = await runner.listCooldowns("test-ws");

      expect(cooldowns.length).toBe(1);
      expect(cooldowns[0]!.profile).toBe("work");
      expect(cooldowns[0]!.remaining_minutes).toBe(15);
    });

    test("returns empty array when no cooldowns", async () => {
      const cooldowns = await runner.listCooldowns("test-ws");
      expect(cooldowns).toEqual([]);
    });
  });

  describe("backup", () => {
    test("creates a backup", async () => {
      // Should complete without throwing
      await runner.backup("test-ws", "claude", "pre-update");

      const calls = mockExecutor.getCallHistory();
      const backupCall = calls.find((c) => c.args[0] === "backup");
      expect(backupCall).toBeDefined();
      expect(backupCall!.args).toContain("claude");
      expect(backupCall!.args).toContain("pre-update");
    });
  });

  describe("clear", () => {
    test("clears auth files for a provider", async () => {
      // Should complete without throwing
      await runner.clear("test-ws", "claude");

      const calls = mockExecutor.getCallHistory();
      const clearCall = calls.find((c) => c.args[0] === "clear");
      expect(clearCall).toBeDefined();
      expect(clearCall!.args).toContain("claude");
      expect(clearCall!.args).toContain("--force");
    });
  });

  describe("isAvailable", () => {
    test("returns true when CLI responds", async () => {
      const available = await runner.isAvailable("test-ws");
      expect(available).toBe(true);
    });

    test("returns false when CLI fails", async () => {
      mockExecutor.injectFailure("version", "Not found", 127);

      const available = await runner.isAvailable("test-ws");
      expect(available).toBe(false);
    });
  });

  describe("call history tracking", () => {
    test("tracks all CLI calls", async () => {
      await runner.listProfiles("test-ws");
      await runner.getStatus("test-ws", "claude");
      await runner.isAvailable("test-ws");

      const calls = mockExecutor.getCallHistory();
      expect(calls.length).toBe(3);
      expect(calls[0]!.args[0]).toBe("ls");
      expect(calls[1]!.args[0]).toBe("status");
      expect(calls[2]!.args[0]).toBe("version");
    });
  });
});

describe("CAAM workspace execution contract", () => {
  test("executes cooldown commands against the real CAAM CLI argument contract", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flywheel-caam-contract-"));
    const binary = join(directory, "caam");
    // This executable implements the positional/flag contract from CAAM's
    // cmd/caam/cmd/cooldown.go. A subprocess rejects the former invalid argv.
    writeFileSync(
      binary,
      `#!${process.execPath}
const args = process.argv.slice(2);
const expected = args[1] === "set"
  ? ["cooldown", "set", "claude/work account", "--minutes", "15", "--notes", "rate limit -- not a flag"]
  : ["cooldown", "clear", "claude/work account"];
if (JSON.stringify(args) !== JSON.stringify(expected)) {
  console.error("Unexpected CLI arguments: " + JSON.stringify(args));
  process.exit(2);
}
console.log("Cooldown updated");
`,
      { mode: 0o755 },
    );
    const executor = new LocalExecutor("isolated-workspace", binary);
    const runner = new CaamRunner(executor);
    await runner.setCooldown(
      "isolated-workspace",
      "claude",
      "work account",
      15,
      "rate limit -- not a flag",
    );
    await runner.clearCooldown("isolated-workspace", "claude", "work account");
    await expect(
      executor.exec({ workspaceId: "different-workspace", args: ["version"] }),
    ).rejects.toThrow("bound to workspace");
  });

  test("the default local executor cannot access another workspace's host credentials", async () => {
    await expect(
      new LocalExecutor().exec({
        workspaceId: "tenant-b",
        args: ["activate", "claude", "work", "--json"],
      }),
    ).rejects.toThrow("bound to workspace 'default'");
    await expect(
      new DockerExecutor().exec({
        workspaceId: "../host",
        args: ["version"],
      }),
    ).rejects.toThrow("Invalid CAAM workspace ID");
  });

  test("drains stdout and stderr before waiting for subprocess exit", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flywheel-caam-output-"));
    const binary = join(directory, "caam");
    writeFileSync(
      binary,
      `#!${process.execPath}
await Bun.write(Bun.stdout, "o".repeat(256 * 1024));
await Bun.write(Bun.stderr, "e".repeat(256 * 1024));
`,
      { mode: 0o755 },
    );
    const result = await new LocalExecutor("default", binary).exec({
      workspaceId: "default",
      args: ["ls", "--json"],
      timeout: 3000,
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toHaveLength(256 * 1024);
    expect(result.stderr).toHaveLength(256 * 1024);
  });
});

describe("CAAM Login Routes", () => {
  afterEach(async () => {
    setCaamRunnerForTesting(null);
    await db.delete(accountPoolMembers);
    await db.delete(accountProfiles);
    await db.delete(accountPools);
  });

  test("POST /providers/:provider/login/start returns CAAM CLI challenge and complete verifies via CaamRunner", async () => {
    // Only this explicit saved-profile validation authorizes verification;
    // ambient status and profile-list health are not credential evidence.
    const validatedExecutor = createMockCaamExecutor({
      validations: [
        {
          provider: "claude",
          profile: "work-profile",
          valid: true,
          method: "passive",
        },
      ],
    });
    setCaamRunnerForTesting(new CaamRunner(validatedExecutor));

    const startRes = await accountsRoutes.request(
      "/providers/claude/login/start",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspaceId: "ws-login",
          mode: "oauth_browser",
          name: "work-profile",
        }),
      },
    );
    expect(startRes.status).toBe(201);
    const startBody = (await startRes.json()) as any;
    expect(startBody.data.challenge.caamAvailable).toBe(true);
    expect(startBody.data.challenge.command).toBe(
      "caam profile add claude 'work-profile'",
    );
    expect(startBody.data.challenge.instructions).toContain("/login");
    expect(startBody.data.challenge.instructions).toContain(
      "caam profile backup claude 'work-profile'",
    );
    expect(startBody.data.challenge.userCode).toBeUndefined();
    expect(startBody.data.challenge.verificationUrl).toBeUndefined();
    expect(startBody.data.challenge.expiresInSeconds).toBeUndefined();
    const profileId = startBody.data.profile.id as string;

    const completeRes = await accountsRoutes.request(
      "/providers/claude/login/complete",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ profileId }),
      },
    );
    expect(completeRes.status).toBe(200);
    const completeBody = (await completeRes.json()) as any;
    expect(completeBody.data.status).toBe("linked");
    expect(completeBody.data.verifiedVia).toBe("caam_passive");
    expect(completeBody.data.profile.status).toBe("verified");
    expect(completeBody.data.profile.artifacts.authFilesPresent).toBe(true);
    expect(completeBody.data.profile.artifacts.authFileHash).toBeUndefined();

    const calls = validatedExecutor.getCallHistory();
    expect(
      calls.some((c) => c.args[0] === "backup" || c.args[0] === "activate"),
    ).toBe(false);
    expect(
      calls.some(
        (c) => c.args.join(" ") === "validate claude work-profile --json",
      ),
    ).toBe(true);
    expect((await getByoaStatus("ws-login")).ready).toBe(true);
  });

  test("POST /providers/:provider/login/complete rejects when the saved profile has no credentials", async () => {
    const mockExecutor = createMockCaamExecutor({
      profiles: [],
      statusTools: [
        {
          tool: "claude",
          logged_in: false,
          error: "No active token found",
        },
      ],
    });
    setCaamRunnerForTesting(new CaamRunner(mockExecutor as any));

    const profile = await createProfile({
      workspaceId: "ws-unauth",
      provider: "claude",
      name: "unauth-profile",
      authMode: "device_code",
    });

    const completeRes = await accountsRoutes.request(
      "/providers/claude/login/complete",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ profileId: profile.id }),
      },
    );
    expect(completeRes.status).toBe(400);
    const body = (await completeRes.json()) as any;
    expect(body.error.code).toBe("VERIFICATION_FAILED");

    const updated = await getProfile(profile.id);
    expect(updated?.status).toBe("error");
  });

  test("reuses the wizard's profile and selected authentication mode on retries", async () => {
    setCaamRunnerForTesting(new CaamRunner(createMockCaamExecutor()));
    const profile = await createProfile({
      workspaceId: "ws-existing",
      provider: "codex",
      name: "Team's account",
      authMode: "device_code",
    });
    const body = {
      workspaceId: profile.workspaceId,
      profileId: profile.id,
      name: profile.name,
      mode: profile.authMode,
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await accountsRoutes.request("/providers/codex/login/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(201);
      const result = (await res.json()) as any;
      expect(result.data.profile.id).toBe(profile.id);
      expect(result.data.challenge.mode).toBe("device_code");
      expect(result.data.challenge.command).toBe(
        "caam add codex 'Team'\\''s account' --device-code",
      );
    }
    expect(
      (await listProfiles({ workspaceId: profile.workspaceId })).profiles,
    ).toHaveLength(1);
  });

  test("rejects login requests that do not match the existing profile", async () => {
    const profile = await createProfile({
      workspaceId: "ws-owner",
      provider: "codex",
      name: "work",
      authMode: "oauth_browser",
    });
    for (const overrides of [
      { workspaceId: "another-workspace" },
      { mode: "api_key" },
      { name: "another-profile" },
    ]) {
      const res = await accountsRoutes.request("/providers/codex/login/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspaceId: profile.workspaceId,
          profileId: profile.id,
          ...overrides,
        }),
      });
      expect(res.status).toBe(400);
    }
    expect((await listProfiles()).profiles).toHaveLength(1);
  });

  test("does not verify an account when CAAM is unavailable", async () => {
    const executor = createMockCaamExecutor();
    executor.injectFailure("version", "CAAM not installed", 127);
    setCaamRunnerForTesting(new CaamRunner(executor));
    const profile = await createProfile({
      workspaceId: "ws-unavailable",
      provider: "claude",
      name: "work",
      authMode: "oauth_browser",
    });
    const res = await accountsRoutes.request(
      "/providers/claude/login/complete",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ profileId: profile.id }),
      },
    );
    expect(res.status).toBe(503);
    expect((await getProfile(profile.id))?.artifacts.authFilesPresent).toBe(
      false,
    );
    expect((await getByoaStatus(profile.workspaceId)).ready).toBe(false);
  });

  test("an unrelated active login cannot verify a missing profile or overwrite it from ambient credentials", async () => {
    const executor = createMockCaamExecutor({
      profiles: [
        {
          tool: "claude",
          name: "other",
          active: true,
          health: { status: "healthy" },
        },
      ],
      statusTools: [
        { tool: "claude", logged_in: true, active_profile: "other" },
      ],
      validations: [
        {
          provider: "claude",
          profile: "other",
          valid: true,
          method: "passive",
        },
      ],
    });
    setCaamRunnerForTesting(new CaamRunner(executor));
    const profile = await createProfile({
      workspaceId: "ws-isolation",
      provider: "claude",
      name: "requested",
      authMode: "oauth_browser",
    });
    const res = await accountsRoutes.request(
      "/providers/claude/login/complete",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ profileId: profile.id }),
      },
    );
    expect(res.status).toBe(400);
    expect((await getByoaStatus(profile.workspaceId)).ready).toBe(false);
    expect(
      executor
        .getCallHistory()
        .some((call) =>
          ["backup", "activate", "clear"].includes(call.args[0]!),
        ),
    ).toBe(false);
  });

  test.each([
    { skipCliVerification: true },
    { code: "unverified-code" },
    { authFileHash: "caller-supplied-hash" },
  ])("rejects client-supplied verification bypasses: %j", async (override) => {
    const profile = await createProfile({
      workspaceId: "ws-bypass",
      provider: "codex",
      name: "work",
      authMode: "oauth_browser",
    });
    const res = await accountsRoutes.request(
      "/providers/codex/login/complete",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ profileId: profile.id, ...override }),
      },
    );
    expect(res.status).toBe(400);
    expect((await getProfile(profile.id))?.status).toBe("unlinked");
  });

  test("failed reverification removes BYOA readiness", async () => {
    const profile = await createProfile({
      workspaceId: "ws-expired",
      provider: "codex",
      name: "expired",
      authMode: "oauth_browser",
    });
    await markVerified(profile.id);
    expect((await getByoaStatus(profile.workspaceId)).ready).toBe(true);
    setCaamRunnerForTesting(
      new CaamRunner(
        createMockCaamExecutor({
          validations: [
            {
              provider: "codex",
              profile: "expired",
              method: "passive",
              valid: false,
              error: "Saved credentials expired",
            },
          ],
        }),
      ),
    );
    const res = await accountsRoutes.request(
      "/providers/codex/login/complete",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ profileId: profile.id }),
      },
    );
    expect(res.status).toBe(400);
    expect((await getByoaStatus(profile.workspaceId)).ready).toBe(false);
  });
});

describe("CAAM isolated profile execution", () => {
  const privateEnvironment = {
    set: {
      HOME: "/tmp/flywheel-isolated-work/home",
      XDG_CONFIG_HOME: "/tmp/flywheel-isolated-work/xdg_config",
      CLAUDE_CONFIG_DIR: "/tmp/flywheel-isolated-work/claude",
      ANTHROPIC_API_KEY: "synthetic-isolated-key",
    },
    unset: ["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"],
  };
  const accepted = {
    provider: "claude",
    profile: "work",
    valid: true,
    source: "isolated",
    method: "active",
    outcome: "accepted",
  };

  function installIsolatedRunner(
    options: {
      verification?: unknown;
      environment?: unknown;
      local?: boolean;
      fail?: boolean;
      changeEnvironment?: boolean;
      onVerify?: () => Promise<void>;
    } = {},
  ) {
    const calls: string[][] = [];
    let environmentReads = 0;
    const runner = new CaamRunner({
      isLocalWorkspace: (workspaceId) =>
        options.local !== false && workspaceId === "isolated-ws",
      exec: async ({ workspaceId, args }) => {
        expect(workspaceId).toBe("isolated-ws");
        calls.push([...args]);
        if (options.fail) {
          return {
            exitCode: 1,
            stdout: "synthetic-isolated-key",
            stderr: "synthetic-isolated-key",
          };
        }
        if (args[0] === "profile") {
          await options.onVerify?.();
          return {
            exitCode: 0,
            stdout: JSON.stringify(options.verification ?? [accepted]),
            stderr: "",
          };
        }
        if (args[0] === "env") {
          environmentReads++;
          const value =
            options.changeEnvironment && environmentReads > 1
              ? {
                  ...privateEnvironment,
                  set: {
                    ...privateEnvironment.set,
                    ANTHROPIC_API_KEY: "changed-key",
                  },
                }
              : (options.environment ?? privateEnvironment);
          return { exitCode: 0, stdout: JSON.stringify(value), stderr: "" };
        }
        throw new Error(`Unexpected isolated profile command: ${args[0]}`);
      },
    });
    setCaamRunnerForTesting(runner);
    return { calls, runner };
  }

  async function isolatedProfile() {
    return createProfile({
      workspaceId: "isolated-ws",
      provider: "claude",
      name: "work",
      authMode: "oauth_browser",
      credentialSource: "isolated",
    });
  }

  afterEach(async () => {
    setCaamRunnerForTesting(null);
    await db.delete(accountPoolMembers);
    await db.delete(accountProfiles);
    await db.delete(accountPools);
  });

  test("keeps same-named vault and isolated identities separate from global rotation", async () => {
    const isolated = await isolatedProfile();
    expect(isolated.credentialSource).toBe("isolated");
    expect(await getPool("isolated-ws", "claude")).toBeNull();
    const vault = await createProfile({
      workspaceId: "isolated-ws",
      provider: "claude",
      name: "work",
      authMode: "oauth_browser",
    });
    const pool = (await getPool("isolated-ws", "claude"))!;
    expect((await getPoolProfiles(pool.id)).map((entry) => entry.id)).toEqual([
      vault.id,
    ]);
    await markVerified(isolated.id);
    const { calls } = installIsolatedRunner();
    await expect(activateProfile(isolated.id)).rejects.toMatchObject({
      code: "PROFILE_SOURCE_UNSUPPORTED",
    });
    expect(calls).toHaveLength(0);
    expect(
      (await getPool("isolated-ws", "claude"))?.activeProfileId,
    ).toBeUndefined();
    expect(await peekNextProfile("isolated-ws", "claude")).toBeNull();
  });

  test("registers and verifies isolated metadata through the API without resolving credentials", async () => {
    const { calls } = installIsolatedRunner();
    const created = await accountsRoutes.request("/profiles", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        workspaceId: "isolated-ws",
        provider: "claude",
        name: "work",
        authMode: "oauth_browser",
        credentialSource: "isolated",
      }),
    });
    expect(created.status).toBe(201);
    const record = (await created.json()).data;
    expect(record.credentialSource).toBe("isolated");
    const verified = await accountsRoutes.request(
      `/profiles/${record.id}/verify`,
      { method: "POST" },
    );
    expect(verified.status).toBe(200);
    const body = await verified.json();
    expect(body.data.profile.status).toBe("verified");
    expect(body.data.profile.credentialSource).toBe("isolated");
    expect(calls).toEqual([
      ["profile", "verify", "claude", "work", "--json", "--timeout", "15s"],
    ]);
    expect(JSON.stringify(body)).not.toContain("synthetic-isolated-key");
    expect(JSON.stringify(body)).not.toContain("CLAUDE_CONFIG_DIR");
    const listed = await accountsRoutes.request(
      "/profiles?credentialSource=isolated&workspaceId=isolated-ws",
    );
    expect(
      (await listed.json()).data.map((item: AccountProfile) => item.id),
    ).toEqual([record.id]);
  });

  test("resolves private set/unset only after current exact identity verification", async () => {
    const profile = await isolatedProfile();
    await markVerified(profile.id);
    const { calls } = installIsolatedRunner();
    const previousHome = process.env["HOME"];
    const previousKey = process.env["ANTHROPIC_API_KEY"];
    const result = await resolveIsolatedProfileEnvironment(
      profile.id,
      "isolated-ws",
      "claude",
    );
    expect(result).toEqual(privateEnvironment);
    expect(calls.map((args) => args.slice(0, 2))).toEqual([
      ["env", "claude"],
      ["profile", "verify"],
      ["env", "claude"],
    ]);
    expect(process.env["HOME"]).toBe(previousHome);
    expect(process.env["ANTHROPIC_API_KEY"]).toBe(previousKey);
    expect(JSON.stringify(await getProfile(profile.id))).not.toContain(
      "synthetic-isolated-key",
    );
    expect(
      JSON.stringify(
        realSqlite
          .query("SELECT * FROM account_profiles WHERE id = ?")
          .get(profile.id),
      ),
    ).not.toContain("synthetic-isolated-key");
  });

  test("rejects unverified, wrong-workspace, wrong-provider, vault, and missing profiles before any CLI operation", async () => {
    const profile = await isolatedProfile();
    const { calls } = installIsolatedRunner();
    await expect(
      resolveIsolatedProfileEnvironment(profile.id, "isolated-ws", "claude"),
    ).rejects.toMatchObject({ code: "PROFILE_NOT_READY" });
    await markVerified(profile.id);
    await expect(
      resolveIsolatedProfileEnvironment(profile.id, "other", "claude"),
    ).rejects.toMatchObject({ code: "PROFILE_SCOPE_MISMATCH" });
    await expect(
      resolveIsolatedProfileEnvironment(profile.id, "isolated-ws", "codex"),
    ).rejects.toMatchObject({ code: "PROFILE_SCOPE_MISMATCH" });
    const vault = await createProfile({
      workspaceId: "isolated-ws",
      provider: "claude",
      name: "work",
      authMode: "oauth_browser",
    });
    await markVerified(vault.id);
    await expect(
      resolveIsolatedProfileEnvironment(vault.id, "isolated-ws", "claude"),
    ).rejects.toMatchObject({ code: "PROFILE_SOURCE_UNSUPPORTED" });
    await expect(
      resolveIsolatedProfileEnvironment("missing", "isolated-ws", "claude"),
    ).rejects.toMatchObject({ code: "PROFILE_NOT_FOUND" });
    expect(calls).toHaveLength(0);
  });

  test("isolated cooldown gates execution without touching the same-named vault", async () => {
    const profile = await isolatedProfile();
    await markVerified(profile.id);
    const { calls } = installIsolatedRunner();
    await setCooldown(profile.id, 5, "Quota reached");
    expect((await getProfile(profile.id))?.status).toBe("cooldown");
    await expect(
      resolveIsolatedProfileEnvironment(profile.id, "isolated-ws", "claude"),
    ).rejects.toMatchObject({ code: "PROFILE_NOT_READY" });
    expect(calls).toHaveLength(0);
  });

  describe("isolated account fallback candidates", () => {
    async function candidateProfile(name: string) {
      const profile = await createProfile({
        workspaceId: "isolated-ws",
        provider: "claude",
        name,
        authMode: "oauth_browser",
        credentialSource: "isolated",
      });
      await markVerified(profile.id);
      return profile;
    }

    test("preserves explicit order without reading credentials or changing a same-named vault", async () => {
      const primary = await candidateProfile("primary");
      const fallback = await candidateProfile("fallback");
      await candidateProfile("not-configured");
      const vault = await createProfile({
        workspaceId: "isolated-ws",
        provider: "claude",
        name: "primary",
        authMode: "oauth_browser",
      });
      await markVerified(vault.id);
      const pool = await getPool("isolated-ws", "claude");
      if (!pool) throw new Error("Expected the vault's pool");
      await db
        .update(accountPools)
        .set({ activeProfileId: vault.id })
        .where(eq(accountPools.id, pool.id));
      const before = db.select().from(accountProfiles).all();
      const { calls } = installIsolatedRunner({ fail: true });

      const candidates = await resolveIsolatedAccountCandidates(
        [fallback.id, primary.id],
        "isolated-ws",
        "claude",
      );

      expect(candidates).toEqual([
        { accountId: fallback.id, profileName: "fallback", available: true },
        { accountId: primary.id, profileName: "primary", available: true },
      ]);
      expect(db.select().from(accountProfiles).all()).toEqual(before);
      expect((await getPool("isolated-ws", "claude"))?.activeProfileId).toBe(
        vault.id,
      );
      expect(calls).toHaveLength(0);
    });

    test("rejects malformed, duplicate, empty, and excessive candidate lists", async () => {
      const { calls } = installIsolatedRunner();
      const invalid: unknown[] = [
        null,
        "not-an-array",
        [],
        ["only-one"],
        ["one", "one"],
        ["one", ""],
        ["one", " "],
        ["one", " padded"],
        ["one", 42],
        ["one", "x".repeat(501)],
        new Array(2),
        ["1", "2", "3", "4", "5", "6", "7"],
      ];
      for (const ids of invalid) {
        await expect(
          resolveIsolatedAccountCandidates(
            ids as readonly string[],
            "isolated-ws",
            "claude",
          ),
        ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
      }
      expect(calls).toHaveLength(0);
    });

    test("rejects unsupported providers and nonlocal or empty workspaces", async () => {
      const { calls } = installIsolatedRunner();
      for (const provider of ["codex", "gemini"] as const) {
        await expect(
          resolveIsolatedAccountCandidates(
            ["one", "two"],
            "isolated-ws",
            provider,
          ),
        ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
      }
      await expect(
        resolveIsolatedAccountCandidates(["one", "two"], " ", "claude"),
      ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
      await expect(
        resolveIsolatedAccountCandidates(["one", "two"], "remote-ws", "claude"),
      ).rejects.toMatchObject({ code: "PROFILE_SCOPE_MISMATCH" });
      expect(calls).toHaveLength(0);
      const remote = installIsolatedRunner({ local: false });
      await expect(
        resolveIsolatedAccountCandidates(
          ["one", "two"],
          "isolated-ws",
          "claude",
        ),
      ).rejects.toMatchObject({ code: "PROFILE_SCOPE_MISMATCH" });
      expect(remote.calls).toHaveLength(0);
    });

    test("a ready primary does not hide a missing fallback", async () => {
      const primary = await candidateProfile("primary");
      const { calls } = installIsolatedRunner();
      await expect(
        resolveIsolatedAccountCandidates(
          [primary.id, "missing"],
          "isolated-ws",
          "claude",
        ),
      ).rejects.toMatchObject({ code: "PROFILE_NOT_FOUND" });
      expect(calls).toHaveLength(0);
    });

    for (const [label, changes, code] of [
      ["workspace", { workspaceId: "another-ws" }, "PROFILE_SCOPE_MISMATCH"],
      ["provider", { provider: "codex" }, "PROFILE_SCOPE_MISMATCH"],
      ["source", { credentialSource: "vault" }, "PROFILE_SOURCE_UNSUPPORTED"],
    ] as const) {
      test(`an unavailable primary cannot hide a fallback's invalid ${label}`, async () => {
        const primary = await candidateProfile("primary");
        const fallback = await candidateProfile("fallback");
        await db
          .update(accountProfiles)
          .set({
            status: "unlinked",
            lastVerifiedAt: null,
            authFilesPresent: false,
          })
          .where(eq(accountProfiles.id, primary.id));
        await db
          .update(accountProfiles)
          .set(changes)
          .where(eq(accountProfiles.id, fallback.id));
        const { calls } = installIsolatedRunner();
        await expect(
          resolveIsolatedAccountCandidates(
            [primary.id, fallback.id],
            "isolated-ws",
            "claude",
          ),
        ).rejects.toMatchObject({ code });
        expect(calls).toHaveLength(0);
      });
    }

    test("rejects different IDs that name the same isolated CAAM profile", async () => {
      const first = await candidateProfile("same-profile");
      const alias = await candidateProfile("same-profile");
      const { calls } = installIsolatedRunner();
      await expect(
        resolveIsolatedAccountCandidates(
          [first.id, alias.id],
          "isolated-ws",
          "claude",
        ),
      ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
      expect(calls).toHaveLength(0);
    });

    test("reports readiness for all six candidates from metadata without changing it", async () => {
      const ready = await candidateProfile("ready");
      const cooling = await candidateProfile("cooling");
      const expired = await candidateProfile("expired");
      const unverified = await candidateProfile("unverified");
      const legacyExpired = await candidateProfile("legacy-expired");
      const elapsed = await candidateProfile("elapsed");
      const past = new Date(Date.now() - 60_000);
      await db
        .update(accountProfiles)
        .set({
          status: "cooldown",
          cooldownUntil: new Date(Date.now() + 60_000),
        })
        .where(eq(accountProfiles.id, cooling.id));
      await db
        .update(accountProfiles)
        .set({ tokenExpiresAt: past })
        .where(eq(accountProfiles.id, expired.id));
      await db
        .update(accountProfiles)
        .set({
          status: "unlinked",
          authFilesPresent: false,
          lastVerifiedAt: null,
        })
        .where(eq(accountProfiles.id, unverified.id));
      await db
        .update(accountProfiles)
        .set({ expiresAt: past })
        .where(eq(accountProfiles.id, legacyExpired.id));
      await db
        .update(accountProfiles)
        .set({ status: "cooldown", cooldownUntil: past })
        .where(eq(accountProfiles.id, elapsed.id));
      const before = db.select().from(accountProfiles).all();
      const { calls } = installIsolatedRunner({ fail: true });

      const candidates = await resolveIsolatedAccountCandidates(
        [
          ready.id,
          cooling.id,
          expired.id,
          unverified.id,
          legacyExpired.id,
          elapsed.id,
        ],
        "isolated-ws",
        "claude",
      );

      expect(candidates).toEqual([
        { accountId: ready.id, profileName: "ready", available: true },
        {
          accountId: cooling.id,
          profileName: "cooling",
          available: false,
          unavailableReason: "cooldown",
        },
        {
          accountId: expired.id,
          profileName: "expired",
          available: false,
          unavailableReason: "expired",
        },
        {
          accountId: unverified.id,
          profileName: "unverified",
          available: false,
          unavailableReason: "unverified",
        },
        {
          accountId: legacyExpired.id,
          profileName: "legacy-expired",
          available: false,
          unavailableReason: "expired",
        },
        { accountId: elapsed.id, profileName: "elapsed", available: true },
      ]);
      expect(db.select().from(accountProfiles).all()).toEqual(before);
      expect(calls).toHaveLength(0);
    });

    test("elapsed cooldown cannot revive missing authentication evidence or expired credentials", async () => {
      const missingFiles = await candidateProfile("missing-files");
      const missingVerification = await candidateProfile(
        "missing-verification",
      );
      const expired = await candidateProfile("expired");
      const past = new Date(Date.now() - 60_000);
      for (const profile of [missingFiles, missingVerification, expired]) {
        await db
          .update(accountProfiles)
          .set({ status: "cooldown", cooldownUntil: past })
          .where(eq(accountProfiles.id, profile.id));
      }
      await db
        .update(accountProfiles)
        .set({ authFilesPresent: false })
        .where(eq(accountProfiles.id, missingFiles.id));
      await db
        .update(accountProfiles)
        .set({ lastVerifiedAt: null })
        .where(eq(accountProfiles.id, missingVerification.id));
      await db
        .update(accountProfiles)
        .set({ tokenExpiresAt: past })
        .where(eq(accountProfiles.id, expired.id));
      const { calls } = installIsolatedRunner();
      const candidates = await resolveIsolatedAccountCandidates(
        [missingFiles.id, missingVerification.id, expired.id],
        "isolated-ws",
        "claude",
      );
      expect(
        candidates.map(({ available, unavailableReason }) => ({
          available,
          unavailableReason,
        })),
      ).toEqual([
        { available: false, unavailableReason: "unverified" },
        { available: false, unavailableReason: "unverified" },
        { available: false, unavailableReason: "expired" },
      ]);
      expect(calls).toHaveLength(0);
    });

    test("revalidation recomputes readiness instead of trusting the saved availability", async () => {
      const profile = await candidateProfile("primary");
      const candidate = {
        accountId: profile.id,
        profileName: profile.name,
        available: true,
      };
      const { calls } = installIsolatedRunner();
      await setCooldown(profile.id, 5);
      expect(
        await revalidateIsolatedAccountCandidate(
          candidate,
          "isolated-ws",
          "claude",
        ),
      ).toEqual({
        ...candidate,
        available: false,
        unavailableReason: "cooldown",
      });
      await db
        .update(accountProfiles)
        .set({ tokenExpiresAt: new Date(Date.now() - 60_000) })
        .where(eq(accountProfiles.id, profile.id));
      expect(
        await revalidateIsolatedAccountCandidate(
          candidate,
          "isolated-ws",
          "claude",
        ),
      ).toEqual({
        ...candidate,
        available: false,
        unavailableReason: "expired",
      });
      await db
        .update(accountProfiles)
        .set({
          status: "unlinked",
          cooldownUntil: null,
          tokenExpiresAt: null,
          lastVerifiedAt: null,
          authFilesPresent: false,
        })
        .where(eq(accountProfiles.id, profile.id));
      const unavailable = await revalidateIsolatedAccountCandidate(
        candidate,
        "isolated-ws",
        "claude",
      );
      expect(unavailable).toEqual({
        ...candidate,
        available: false,
        unavailableReason: "unverified",
      });
      await markVerified(profile.id);
      expect(
        await revalidateIsolatedAccountCandidate(
          unavailable,
          "isolated-ws",
          "claude",
        ),
      ).toEqual(candidate);
      expect(candidate.available).toBe(true);
      expect(calls).toHaveLength(0);
    });

    for (const [label, changes, code] of [
      ["workspace", { workspaceId: "another-ws" }, "PROFILE_SCOPE_MISMATCH"],
      ["provider", { provider: "codex" }, "PROFILE_SCOPE_MISMATCH"],
      ["source", { credentialSource: "vault" }, "PROFILE_SOURCE_UNSUPPORTED"],
    ] as const) {
      test(`revalidation hard-fails a changed ${label}`, async () => {
        const profile = await candidateProfile("primary");
        const candidate = {
          accountId: profile.id,
          profileName: profile.name,
          available: true,
        };
        await db
          .update(accountProfiles)
          .set(changes)
          .where(eq(accountProfiles.id, profile.id));
        const { calls } = installIsolatedRunner();
        await expect(
          revalidateIsolatedAccountCandidate(
            candidate,
            "isolated-ws",
            "claude",
          ),
        ).rejects.toMatchObject({ code });
        expect(calls).toHaveLength(0);
      });
    }

    test("revalidation rejects a renamed and reverified identity", async () => {
      const profile = await candidateProfile("primary");
      const candidate = {
        accountId: profile.id,
        profileName: profile.name,
        available: true,
      };
      await updateProfile(profile.id, { name: "replacement" });
      await markVerified(profile.id);
      const { calls } = installIsolatedRunner();
      await expect(
        revalidateIsolatedAccountCandidate(candidate, "isolated-ws", "claude"),
      ).rejects.toMatchObject({ code: "PROFILE_CHANGED" });
      expect((await getProfile(profile.id))?.name).toBe("replacement");
      expect((await getProfile(profile.id))?.status).toBe("verified");
      expect(calls).toHaveLength(0);
    });

    test("revalidation rejects removed profiles and invalid snapshots without commands", async () => {
      const profile = await candidateProfile("primary");
      const candidate = {
        accountId: profile.id,
        profileName: profile.name,
        available: true,
      };
      await deleteProfile(profile.id);
      const { calls } = installIsolatedRunner();
      await expect(
        revalidateIsolatedAccountCandidate(candidate, "isolated-ws", "claude"),
      ).rejects.toMatchObject({ code: "PROFILE_NOT_FOUND" });
      await expect(
        revalidateIsolatedAccountCandidate(
          { ...candidate, profileName: "" },
          "isolated-ws",
          "claude",
        ),
      ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
      await expect(
        revalidateIsolatedAccountCandidate(
          { ...candidate, accountId: " " },
          "isolated-ws",
          "claude",
        ),
      ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
      expect(calls).toHaveLength(0);
    });
  });

  describe("runtime rate-limit cooldown", () => {
    test("cools only the exact isolated account without calling CAAM or changing the active vault", async () => {
      const isolated = await isolatedProfile();
      const other = await createProfile({
        workspaceId: "isolated-ws",
        provider: "claude",
        name: "other",
        authMode: "oauth_browser",
        credentialSource: "isolated",
      });
      const vault = await createProfile({
        workspaceId: "isolated-ws",
        provider: "claude",
        name: "work",
        authMode: "oauth_browser",
      });
      await markVerified(isolated.id);
      await markVerified(other.id);
      await markVerified(vault.id);
      const pool = (await getPool("isolated-ws", "claude"))!;
      await db
        .update(accountPools)
        .set({ activeProfileId: vault.id })
        .where(eq(accountPools.id, pool.id));
      const otherBefore = await getProfile(other.id);
      const vaultBefore = await getProfile(vault.id);
      const { calls } = installIsolatedRunner({ fail: true });
      const startedAt = Date.now();

      const cooled = await recordIsolatedProfileRateLimit(
        isolated.id,
        "isolated-ws",
        "claude",
        undefined,
        "work",
      );

      expect(cooled?.status).toBe("cooldown");
      expect(cooled?.statusMessage).toBe(
        "Provider reported a rate limit for this isolated account",
      );
      expect(cooled?.cooldownUntil?.getTime()).toBeGreaterThanOrEqual(
        startedAt + 15 * 60 * 1000 - 1000,
      );
      expect(cooled?.cooldownUntil?.getTime()).toBeLessThanOrEqual(
        Date.now() + 15 * 60 * 1000,
      );
      expect(await getProfile(other.id)).toEqual(otherBefore);
      expect(await getProfile(vault.id)).toEqual(vaultBefore);
      expect((await getPool("isolated-ws", "claude"))?.activeProfileId).toBe(
        vault.id,
      );
      expect(
        await recordIsolatedProfileRateLimit(
          vault.id,
          "isolated-ws",
          "claude",
          undefined,
          "work",
        ),
      ).toBeNull();
      await expect(
        resolveIsolatedProfileEnvironment(isolated.id, "isolated-ws", "claude"),
      ).rejects.toMatchObject({ code: "PROFILE_NOT_READY" });
      expect(calls).toHaveLength(0);
    });

    test("ignores missing profiles and mismatched workspace, provider, or expected identity", async () => {
      const profile = await isolatedProfile();
      await markVerified(profile.id);
      const before = await getProfile(profile.id);
      for (const args of [
        ["missing", "isolated-ws", "claude", undefined, "work"],
        [profile.id, "other-ws", "claude", undefined, "work"],
        [profile.id, "isolated-ws", "codex", undefined, "work"],
        [profile.id, "isolated-ws", "claude", undefined, "another"],
      ] as const) {
        expect(await recordIsolatedProfileRateLimit(...args)).toBeNull();
      }
      expect(await getProfile(profile.id)).toEqual(before);
    });

    test("does not revive profiles with unverified credentials or an error state", async () => {
      for (const change of [
        { status: "unlinked" },
        { status: "error" },
        { authFilesPresent: false },
        { lastVerifiedAt: null },
        {
          status: "cooldown",
          lastVerifiedAt: null,
          cooldownUntil: new Date(Date.now() + 60000),
        },
      ]) {
        const profile = await isolatedProfile();
        await markVerified(profile.id);
        await db
          .update(accountProfiles)
          .set(change)
          .where(eq(accountProfiles.id, profile.id));
        const before = await getProfile(profile.id);
        expect(
          await recordIsolatedProfileRateLimit(
            profile.id,
            "isolated-ws",
            "claude",
          ),
        ).toBeNull();
        expect(await getProfile(profile.id)).toEqual(before);
      }
    });

    for (const field of ["expiresAt", "tokenExpiresAt"] as const) {
      test(`does not revive a profile with expired ${field}`, async () => {
        const profile = await isolatedProfile();
        await markVerified(profile.id);
        await db
          .update(accountProfiles)
          .set({ [field]: new Date(Date.now() - 1000) })
          .where(eq(accountProfiles.id, profile.id));
        expect(
          await recordIsolatedProfileRateLimit(
            profile.id,
            "isolated-ws",
            "claude",
          ),
        ).toBeNull();
        const current = await getProfile(profile.id);
        expect(current?.status).toBe("expired");
        expect(current?.cooldownUntil).toBeUndefined();
      });
    }

    test("rejects an old session's identity after rename and reverification", async () => {
      const profile = await isolatedProfile();
      await markVerified(profile.id);
      await updateProfile(profile.id, { name: "replacement" });
      expect(
        await recordIsolatedProfileRateLimit(
          profile.id,
          "isolated-ws",
          "claude",
          undefined,
          "work",
        ),
      ).toBeNull();
      expect((await getProfile(profile.id))?.status).toBe("unlinked");
      await markVerified(profile.id);
      expect(
        await recordIsolatedProfileRateLimit(
          profile.id,
          "isolated-ws",
          "claude",
          undefined,
          "work",
        ),
      ).toBeNull();
      const current = await getProfile(profile.id);
      expect(current?.name).toBe("replacement");
      expect(current?.status).toBe("verified");
      expect(current?.cooldownUntil).toBeUndefined();
    });

    for (const days of [7, 31]) {
      test(`accepts a trusted absolute retry deadline ${days} days away`, async () => {
        const profile = await isolatedProfile();
        const verified = await markVerified(profile.id);
        const retryAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
        const cooled = await recordIsolatedProfileRateLimit(
          profile.id,
          "isolated-ws",
          "claude",
          retryAt,
          "work",
        );
        expect(cooled?.status).toBe("cooldown");
        expect(cooled?.cooldownUntil?.getTime()).toBe(
          Math.floor(retryAt.getTime() / 1000) * 1000,
        );
        expect(cooled?.lastVerifiedAt).toEqual(verified?.lastVerifiedAt);
      });
    }

    for (const reset of ["invalid", "past", "beyond31days"] as const) {
      test(`uses a 15-minute cooldown for a ${reset} retry deadline`, async () => {
        const profile = await isolatedProfile();
        await markVerified(profile.id);
        const startedAt = Date.now();
        const retryAt = new Date(
          reset === "invalid"
            ? NaN
            : startedAt +
                (reset === "past" ? -60000 : 32 * 24 * 60 * 60 * 1000),
        );
        const cooled = await recordIsolatedProfileRateLimit(
          profile.id,
          "isolated-ws",
          "claude",
          retryAt,
        );
        expect(cooled?.status).toBe("cooldown");
        expect(cooled?.cooldownUntil?.getTime()).toBeGreaterThanOrEqual(
          startedAt + 15 * 60 * 1000 - 1000,
        );
        expect(cooled?.cooldownUntil?.getTime()).toBeLessThanOrEqual(
          Date.now() + 15 * 60 * 1000,
        );
      });
    }

    test("preserves a longer existing cooldown for both explicit and default deadlines", async () => {
      const profile = await isolatedProfile();
      await markVerified(profile.id);
      const longer = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
      await db
        .update(accountProfiles)
        .set({ status: "cooldown", cooldownUntil: longer })
        .where(eq(accountProfiles.id, profile.id));
      const expected = Math.floor(longer.getTime() / 1000) * 1000;
      const withReset = await recordIsolatedProfileRateLimit(
        profile.id,
        "isolated-ws",
        "claude",
        new Date(Date.now() + 60000),
      );
      const withDefault = await recordIsolatedProfileRateLimit(
        profile.id,
        "isolated-ws",
        "claude",
      );
      expect(withReset?.cooldownUntil?.getTime()).toBe(expected);
      expect(withDefault?.cooldownUntil?.getTime()).toBe(expected);
      expect(withDefault?.status).toBe("cooldown");
    });
  });

  test("expired profiles cannot release private execution input", async () => {
    const profile = await isolatedProfile();
    await markVerified(profile.id);
    await db
      .update(accountProfiles)
      .set({ tokenExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(accountProfiles.id, profile.id));
    const { calls } = installIsolatedRunner();
    await expect(
      resolveIsolatedProfileEnvironment(profile.id, "isolated-ws", "claude"),
    ).rejects.toMatchObject({ code: "PROFILE_NOT_READY" });
    expect(calls).toHaveLength(0);
  });

  test("cannot use a remote workspace's credential paths on the gateway host", async () => {
    const profile = await isolatedProfile();
    await markVerified(profile.id);
    const { calls } = installIsolatedRunner({ local: false });
    await expect(
      resolveIsolatedProfileEnvironment(profile.id, "isolated-ws", "claude"),
    ).rejects.toMatchObject({ code: "PROFILE_SCOPE_MISMATCH" });
    expect(calls).toHaveLength(0);
    expect(
      new CaamRunner(new DockerExecutor()).isLocalWorkspace("isolated-ws"),
    ).toBe(false);
    expect(
      new CaamRunner(new LocalExecutor("isolated-ws")).isLocalWorkspace(
        "isolated-ws",
      ),
    ).toBe(true);
    expect(
      new CaamRunner(new LocalExecutor("other")).isLocalWorkspace(
        "isolated-ws",
      ),
    ).toBe(false);
  });

  for (const mismatch of [
    { source: "vault" },
    { method: "passive" },
    { profile: "other" },
    { provider: "codex" },
    { outcome: "rejected" },
    { valid: false },
  ]) {
    test(`rejects mismatched isolated verification ${JSON.stringify(mismatch)}`, async () => {
      const profile = await isolatedProfile();
      installIsolatedRunner({ verification: [{ ...accepted, ...mismatch }] });
      await expect(verifyProfile(profile.id)).rejects.toMatchObject({
        code: "VERIFICATION_FAILED",
      });
      expect((await getProfile(profile.id))?.status).toBe("error");
    });
  }

  test("credential replacement during verification is rejected", async () => {
    const profile = await isolatedProfile();
    await markVerified(profile.id);
    installIsolatedRunner({ changeEnvironment: true });
    await expect(
      resolveIsolatedProfileEnvironment(profile.id, "isolated-ws", "claude"),
    ).rejects.toMatchObject({ code: "PROFILE_CHANGED" });
  });

  test("isolated profile rename invalidates evidence and rejects invalid registration names", async () => {
    const profile = await isolatedProfile();
    await markVerified(profile.id);
    await expect(
      updateProfile(profile.id, { name: "../another" }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect((await getProfile(profile.id))?.status).toBe("verified");
    const renamed = await updateProfile(profile.id, { name: "another" });
    expect(renamed?.status).toBe("unlinked");
    expect(renamed?.lastVerifiedAt).toBeUndefined();
    expect(renamed?.artifacts.authFilesPresent).toBe(false);
  });

  test("a concurrent metadata identity change cannot inherit isolated verification", async () => {
    const profile = await isolatedProfile();
    installIsolatedRunner({
      onVerify: async () => {
        await db
          .update(accountProfiles)
          .set({ name: "replacement" })
          .where(eq(accountProfiles.id, profile.id));
      },
    });
    await expect(verifyProfile(profile.id)).rejects.toMatchObject({
      code: "PROFILE_CHANGED",
    });
    const current = await getProfile(profile.id);
    expect(current?.name).toBe("replacement");
    expect(current?.status).toBe("unlinked");
    expect(current?.lastVerifiedAt).toBeUndefined();
  });

  test("a concurrent metadata identity change cannot release an isolated environment", async () => {
    const profile = await isolatedProfile();
    await markVerified(profile.id);
    installIsolatedRunner({
      onVerify: async () => {
        await db
          .update(accountProfiles)
          .set({ credentialSource: "vault" })
          .where(eq(accountProfiles.id, profile.id));
      },
    });
    await expect(
      resolveIsolatedProfileEnvironment(profile.id, "isolated-ws", "claude"),
    ).rejects.toMatchObject({ code: "PROFILE_CHANGED" });
  });

  test("never reflects secret-bearing CLI failures through account verification", async () => {
    const profile = await isolatedProfile();
    installIsolatedRunner({ fail: true });
    const response = await accountsRoutes.request(
      `/profiles/${profile.id}/verify`,
      { method: "POST" },
    );
    expect(response.status).toBe(409);
    expect(await response.text()).not.toContain("synthetic-isolated-key");
    expect(JSON.stringify(await getProfile(profile.id))).not.toContain(
      "synthetic-isolated-key",
    );
  });

  test("validates environment data without reflecting rejected credential values", () => {
    expect(() =>
      parseIsolatedProfileEnvironment(
        {
          ...privateEnvironment,
          set: { ...privateEnvironment.set, XDG_CONFIG_HOME: "relative" },
        },
        "claude",
      ),
    ).toThrow("isolated credential paths");
    expect(() =>
      parseIsolatedProfileEnvironment(
        {
          set: {
            HOME: "relative",
            CLAUDE_CONFIG_DIR: "/tmp/claude",
            ANTHROPIC_API_KEY: "synthetic-isolated-key",
          },
          unset: [],
        },
        "claude",
      ),
    ).toThrow("isolated credential paths");
    expect(() =>
      parseIsolatedProfileEnvironment(
        {
          set: {
            ...privateEnvironment.set,
            ANTHROPIC_API_KEY: "synthetic-isolated-key\0",
          },
          unset: [],
        },
        "claude",
      ),
    ).toThrow("invalid isolated environment");
  });

  test("login guidance and completion remain in the isolated namespace", async () => {
    const profile = await isolatedProfile();
    const { calls } = installIsolatedRunner();
    const response = await accountsRoutes.request(
      "/providers/claude/login/start",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          profileId: profile.id,
          workspaceId: profile.workspaceId,
        }),
      },
    );
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body.data.challenge.instructions).toContain(
      "caam profile verify claude 'work' --json",
    );
    expect(body.data.challenge.instructions).not.toContain("backup");
    calls.length = 0;
    const complete = await accountsRoutes.request(
      "/providers/claude/login/complete",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ profileId: profile.id }),
      },
    );
    expect(complete.status).toBe(200);
    expect((await complete.json()).data.verifiedVia).toBe(
      "caam_isolated_active",
    );
    expect(
      calls.every((args) => args[0] === "profile" && args[1] === "verify"),
    ).toBe(true);
  });
});
