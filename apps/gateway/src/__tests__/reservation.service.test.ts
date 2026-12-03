/**
 * Unit tests for the File Reservation Service.
 *
 * Tests core reservation operations: create, check, release, renew, list.
 * Also tests conflict detection, TTL handling, and pattern matching.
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
import { sqlite } from "../db";
import {
  _evictConflictCacheForTesting,
  getActiveConflicts,
  getConflict as getRecordedConflict,
} from "../services/conflict.service";

// Mock the logger with child method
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

afterAll(() => {
  mock.restore();
});

import {
  _clearAllReservations,
  _evictReservationCacheForTesting,
  checkReservation,
  createReservation,
  getAgentConflictStats,
  getReservation,
  getReservationStats,
  listConflicts,
  listReservations,
  releaseReservation,
  renewReservation,
  resolveConflict,
  startCleanupJob,
  stopCleanupJob,
  transferReservation,
  transferReservations,
} from "../services/reservation.service";

// Clean up before each test
beforeEach(() => {
  _clearAllReservations();
  stopCleanupJob();
});

afterEach(() => {
  _clearAllReservations();
  stopCleanupJob();
});

describe("Reservation Service", () => {
  describe("transferReservation", () => {
    test("preserves identity and lease terms and persists the new owner", async () => {
      const created = await createReservation({
        projectId: "project-1",
        agentId: "source",
        patterns: ["src/**"],
        mode: "exclusive",
        ttl: 240,
        reason: "Implement API",
        taskId: "bead-123",
      });
      const original = structuredClone(created.reservation!);
      const result = await transferReservation({
        reservationId: original.id,
        projectId: original.projectId,
        sourceAgentId: "source",
        targetAgentId: "receiver",
      });
      expect(result.transferred).toBe(true);
      expect(await getReservation(original.id)).toEqual({
        ...original,
        agentId: "receiver",
      });
      expect(
        await checkReservation({
          projectId: "project-1",
          agentId: "source",
          filePath: "src/index.ts",
        }),
      ).toMatchObject({ allowed: false, heldBy: "receiver" });
      expect(
        await checkReservation({
          projectId: "project-1",
          agentId: "receiver",
          filePath: "src/index.ts",
        }),
      ).toMatchObject({ allowed: true });

      _evictReservationCacheForTesting();
      expect(await getReservation(original.id)).toEqual({
        ...original,
        agentId: "receiver",
      });
      expect(
        (
          await releaseReservation({
            reservationId: original.id,
            agentId: "source",
          })
        ).released,
      ).toBe(false);
      expect(
        (
          await releaseReservation({
            reservationId: original.id,
            agentId: "receiver",
          })
        ).released,
      ).toBe(true);
    });

    test("allows the durable holder to hand off a lease transferred by another worker", async () => {
      const { reservation } = await createReservation({
        projectId: "project-1",
        agentId: "original-holder",
        patterns: ["src/**"],
        mode: "exclusive",
      });
      expect(reservation).toBeDefined();
      if (!reservation) throw new Error("Expected a created lease");
      sqlite
        .query("UPDATE file_reservations SET agent_id = ? WHERE id = ?")
        .run("current-holder", reservation.id);

      const result = await transferReservation({
        reservationId: reservation.id,
        projectId: "project-1",
        sourceAgentId: "current-holder",
        targetAgentId: "next-holder",
      });

      expect(result.transferred).toBe(true);
      expect(
        sqlite
          .query("SELECT agent_id FROM file_reservations WHERE id = ?")
          .get(reservation.id),
      ).toEqual({ agent_id: "next-holder" });
      expect((await getReservation(reservation.id))?.agentId).toBe(
        "next-holder",
      );
    });

    test("rejects wrong owners and projects without altering the reservation", async () => {
      const { reservation } = await createReservation({
        projectId: "project-1",
        agentId: "source",
        patterns: ["src/**"],
        mode: "exclusive",
      });
      const params = {
        reservationId: reservation!.id,
        projectId: "project-1",
        sourceAgentId: "source",
        targetAgentId: "receiver",
      };
      expect(
        (await transferReservation({ ...params, sourceAgentId: "intruder" }))
          .transferred,
      ).toBe(false);
      expect(
        (await transferReservation({ ...params, projectId: "another-project" }))
          .transferred,
      ).toBe(false);
      expect(
        (await transferReservation({ ...params, targetAgentId: "source" }))
          .transferred,
      ).toBe(false);
      expect((await getReservation(reservation!.id))?.agentId).toBe("source");
    });

    test("moves overlapping leases as one group and rejects splitting them", async () => {
      const broad = await createReservation({
        projectId: "project-1",
        agentId: "source",
        patterns: ["src/**"],
        mode: "exclusive",
      });
      const narrow = await createReservation({
        projectId: "project-1",
        agentId: "source",
        patterns: ["src/api.ts"],
        mode: "exclusive",
      });
      const params = {
        projectId: "project-1",
        sourceAgentId: "source",
        targetAgentId: "receiver",
      };
      const split = await transferReservation({
        ...params,
        reservationId: broad.reservation!.id,
      });
      expect(split.transferred).toBe(false);
      expect(split.error).toContain("conflict");
      expect((await getReservation(broad.reservation!.id))?.agentId).toBe(
        "source",
      );
      expect((await getReservation(narrow.reservation!.id))?.agentId).toBe(
        "source",
      );

      const moved = await transferReservations({
        ...params,
        reservationIds: [broad.reservation!.id, narrow.reservation!.id],
      });
      expect(moved.transferred).toBe(true);
      _evictReservationCacheForTesting();
      expect((await getReservation(broad.reservation!.id))?.agentId).toBe(
        "receiver",
      );
      expect((await getReservation(narrow.reservation!.id))?.agentId).toBe(
        "receiver",
      );
      expect(
        (
          await checkReservation({
            projectId: "project-1",
            agentId: "source",
            filePath: "src/api.ts",
          })
        ).allowed,
      ).toBe(false);
    });

    test("rolls back the entire SQL batch if another instance changed a later owner", async () => {
      const first = await createReservation({
        projectId: "project-1",
        agentId: "source",
        patterns: ["src/first.ts"],
        mode: "exclusive",
      });
      const second = await createReservation({
        projectId: "project-1",
        agentId: "source",
        patterns: ["src/second.ts"],
        mode: "exclusive",
      });
      // Simulate a different gateway instance updating the durable owner while
      // this instance still has its original cache.
      sqlite
        .query("UPDATE file_reservations SET agent_id = ? WHERE id = ?")
        .run("new-owner", second.reservation!.id);
      const result = await transferReservations({
        projectId: "project-1",
        sourceAgentId: "source",
        targetAgentId: "receiver",
        reservationIds: [first.reservation!.id, second.reservation!.id],
      });
      expect(result.transferred).toBe(false);
      expect(result.failedReservationIds).toEqual([second.reservation!.id]);
      _evictReservationCacheForTesting();
      expect((await getReservation(first.reservation!.id))?.agentId).toBe(
        "source",
      );
      expect((await getReservation(second.reservation!.id))?.agentId).toBe(
        "new-owner",
      );
    });
  });

  describe("createReservation", () => {
    test("creates reservation with valid parameters", async () => {
      const result = await createReservation({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["src/**/*.ts"],
        mode: "exclusive",
        ttl: 300,
        reason: "Editing source files",
      });

      expect(result.granted).toBe(true);
      expect(result.reservation).not.toBeNull();
      expect(result.reservation!.id).toMatch(/^rsv_/);
      expect(result.reservation!.projectId).toBe("project-1");
      expect(result.reservation!.agentId).toBe("agent-1");
      expect(result.reservation!.patterns).toEqual(["src/**/*.ts"]);
      expect(result.reservation!.mode).toBe("exclusive");
      expect(result.reservation!.ttl).toBe(300);
      expect(result.reservation!.renewCount).toBe(0);
      expect(result.reservation!.metadata.reason).toBe("Editing source files");
      expect(result.conflicts).toHaveLength(0);
    });

    test("creates shared reservation", async () => {
      const result = await createReservation({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["docs/**/*.md"],
        mode: "shared",
      });

      expect(result.granted).toBe(true);
      expect(result.reservation!.mode).toBe("shared");
    });

    test("uses default TTL when not provided", async () => {
      const result = await createReservation({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["src/**"],
        mode: "exclusive",
      });

      expect(result.granted).toBe(true);
      expect(result.reservation!.ttl).toBe(300); // Default 5 minutes
    });

    test("caps TTL at maximum (1 hour)", async () => {
      const result = await createReservation({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["src/**"],
        mode: "exclusive",
        ttl: 7200, // 2 hours - exceeds max
      });

      expect(result.granted).toBe(true);
      expect(result.reservation!.ttl).toBe(3600); // Capped to 1 hour
    });

    test("rejects empty patterns array", async () => {
      const result = await createReservation({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: [],
        mode: "exclusive",
      });

      expect(result.granted).toBe(false);
      expect(result.reservation).toBeNull();
    });

    test("detects conflict with overlapping exclusive reservation", async () => {
      // First reservation
      await createReservation({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["src/**/*.ts"],
        mode: "exclusive",
      });

      // Conflicting reservation
      const result = await createReservation({
        projectId: "project-1",
        agentId: "agent-2",
        patterns: ["src/index.ts"], // Overlaps with src/**/*.ts
        mode: "exclusive",
      });

      expect(result.granted).toBe(false);
      expect(result.conflicts.length).toBeGreaterThan(0);
      expect(result.conflicts[0]!.existingReservation.requesterId).toBe(
        "agent-1",
      );
    });

    test("allows shared reservations to overlap", async () => {
      // First shared reservation
      await createReservation({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["docs/**/*.md"],
        mode: "shared",
      });

      // Second shared reservation on same patterns
      const result = await createReservation({
        projectId: "project-1",
        agentId: "agent-2",
        patterns: ["docs/**/*.md"],
        mode: "shared",
      });

      expect(result.granted).toBe(true);
    });

    test("detects conflict when exclusive overlaps with shared", async () => {
      // First exclusive reservation
      await createReservation({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["src/**/*.ts"],
        mode: "exclusive",
      });

      // Shared reservation that overlaps
      const result = await createReservation({
        projectId: "project-1",
        agentId: "agent-2",
        patterns: ["src/index.ts"],
        mode: "shared",
      });

      expect(result.granted).toBe(false);
      expect(result.conflicts.length).toBeGreaterThan(0);
    });

    test("allows same agent to extend reservation patterns", async () => {
      // First reservation
      await createReservation({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["src/**/*.ts"],
        mode: "exclusive",
      });

      // Same agent, overlapping pattern
      const result = await createReservation({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["src/index.ts"],
        mode: "exclusive",
      });

      expect(result.granted).toBe(true);
    });

    test("allows reservations in different projects", async () => {
      // First reservation in project 1
      await createReservation({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["src/**/*.ts"],
        mode: "exclusive",
      });

      // Same pattern in different project
      const result = await createReservation({
        projectId: "project-2",
        agentId: "agent-2",
        patterns: ["src/**/*.ts"],
        mode: "exclusive",
      });

      expect(result.granted).toBe(true);
    });
  });

  describe("shared SQLite lease authority", () => {
    const insertExternalLease = (projectId: string, agentId: string) => {
      const id = `external-${projectId}`;
      const now = Date.now();
      sqlite
        .query(`INSERT INTO file_reservations (
        id, project_id, agent_id, patterns, mode, ttl, created_at, expires_at, renew_count, metadata
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          id,
          projectId,
          agentId,
          JSON.stringify(["src/**/*.ts"]),
          "exclusive",
          300,
          now,
          now + 300_000,
          0,
          JSON.stringify({ reason: "Acquired by another gateway" }),
        );
      return id;
    };

    test("rejects acquisition against a lease committed by another worker after hydration", async () => {
      const projectId = "external-admission";
      await listReservations({ projectId });
      const externalId = insertExternalLease(projectId, "remote-holder");

      const blocked = await createReservation({
        projectId,
        agentId: "requester",
        patterns: ["src/main.ts"],
        mode: "exclusive",
      });
      expect(blocked.granted).toBe(false);
      expect(blocked.reservation).toBeNull();
      expect(blocked.conflicts).toHaveLength(1);
      expect(blocked.conflicts[0]!.existingReservation).toMatchObject({
        id: externalId,
        requesterId: "remote-holder",
        projectId,
      });
      const recorded = getRecordedConflict(blocked.conflicts[0]!.conflictId)!;
      expect(recorded.involvedAgents).toEqual(["requester", "remote-holder"]);
      expect(recorded.metadata["existingReservationId"]).toBe(externalId);
      const persisted = sqlite
        .query("SELECT id FROM file_reservations WHERE project_id = ?")
        .all(projectId);
      expect(persisted).toEqual([{ id: externalId }]);
    });

    test("file checks observe externally inserted, transferred and expired leases without cache eviction", async () => {
      const projectId = "external-file-check";
      const input = {
        projectId,
        agentId: "requester",
        filePath: "src/main.ts",
      };
      expect((await checkReservation(input)).allowed).toBe(true);
      const externalId = insertExternalLease(projectId, "remote-holder");
      expect(await checkReservation(input)).toMatchObject({
        allowed: false,
        heldBy: "remote-holder",
        mode: "exclusive",
      });
      expect(
        (await checkReservation({ ...input, projectId: "other-project" }))
          .allowed,
      ).toBe(true);

      sqlite
        .query("UPDATE file_reservations SET agent_id = ? WHERE id = ?")
        .run("requester", externalId);
      expect(await checkReservation(input)).toMatchObject({
        allowed: true,
        heldBy: "requester",
        mode: "exclusive",
      });
      expect(
        await checkReservation({ ...input, agentId: "remote-holder" }),
      ).toMatchObject({ allowed: false, heldBy: "requester" });

      sqlite
        .query("UPDATE file_reservations SET expires_at = ? WHERE id = ?")
        .run(Date.now() - 1, externalId);
      const expired = await checkReservation(input);
      expect(expired.allowed).toBe(true);
      expect(expired.heldBy).toBeUndefined();
      expect(expired.expiresAt).toBeUndefined();
    });

    test("admission respects external ownership and expiry changes to a cached lease", async () => {
      const projectId = "external-cached-lease";
      const created = await createReservation({
        projectId,
        agentId: "requester",
        patterns: ["src/**"],
        mode: "exclusive",
        ttl: 300,
      });
      const leaseId = created.reservation!.id;
      sqlite
        .query("UPDATE file_reservations SET agent_id = ? WHERE id = ?")
        .run("remote-holder", leaseId);

      const blocked = await createReservation({
        projectId,
        agentId: "requester",
        patterns: ["src/main.ts"],
        mode: "exclusive",
      });
      expect(blocked.granted).toBe(false);
      expect(blocked.conflicts).toHaveLength(1);
      expect(blocked.conflicts[0]!.existingReservation.requesterId).toBe(
        "remote-holder",
      );

      sqlite
        .query("UPDATE file_reservations SET expires_at = ? WHERE id = ?")
        .run(Date.now() - 1, leaseId);
      const granted = await createReservation({
        projectId,
        agentId: "another-requester",
        patterns: ["src/main.ts"],
        mode: "exclusive",
      });
      expect(granted.granted).toBe(true);
      expect(granted.conflicts).toEqual([]);
      expect((await getReservation(granted.reservation!.id))?.agentId).toBe(
        "another-requester",
      );
    });
  });

  describe("checkReservation", () => {
    test("allows access to file not covered by any reservation", async () => {
      const result = await checkReservation({
        projectId: "project-1",
        agentId: "agent-1",
        filePath: "src/index.ts",
      });

      expect(result.allowed).toBe(true);
      expect(result.heldBy).toBeUndefined();
    });

    test("allows access to own exclusive reservation", async () => {
      await createReservation({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["src/**/*.ts"],
        mode: "exclusive",
      });

      const result = await checkReservation({
        projectId: "project-1",
        agentId: "agent-1",
        filePath: "src/index.ts",
      });

      expect(result.allowed).toBe(true);
      expect(result.heldBy).toBe("agent-1");
      expect(result.mode).toBe("exclusive");
    });

    test("denies access to file held by another agent exclusively", async () => {
      await createReservation({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["src/**/*.ts"],
        mode: "exclusive",
      });

      const result = await checkReservation({
        projectId: "project-1",
        agentId: "agent-2",
        filePath: "src/index.ts",
      });

      expect(result.allowed).toBe(false);
      expect(result.heldBy).toBe("agent-1");
      expect(result.mode).toBe("exclusive");
      expect(result.expiresAt).toBeInstanceOf(Date);
    });

    test("allows access to shared reservation", async () => {
      await createReservation({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["docs/**/*.md"],
        mode: "shared",
      });

      const result = await checkReservation({
        projectId: "project-1",
        agentId: "agent-2",
        filePath: "docs/README.md",
      });

      expect(result.allowed).toBe(true);
      expect(result.heldBy).toBe("agent-1");
      expect(result.mode).toBe("shared");
    });

    test("allows access to file in different project", async () => {
      await createReservation({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["src/**/*.ts"],
        mode: "exclusive",
      });

      const result = await checkReservation({
        projectId: "project-2",
        agentId: "agent-2",
        filePath: "src/index.ts",
      });

      expect(result.allowed).toBe(true);
      expect(result.heldBy).toBeUndefined();
    });
  });

  describe("releaseReservation", () => {
    test("allows the durable holder to release after another worker transfers the lease", async () => {
      const { reservation } = await createReservation({
        projectId: "project-1",
        agentId: "original-holder",
        patterns: ["src/**"],
        mode: "exclusive",
      });
      expect(reservation).toBeDefined();
      if (!reservation) throw new Error("Expected a created lease");
      sqlite
        .query("UPDATE file_reservations SET agent_id = ? WHERE id = ?")
        .run("current-holder", reservation.id);

      const result = await releaseReservation({
        reservationId: reservation.id,
        agentId: "current-holder",
      });

      expect(result.released).toBe(true);
      expect(
        sqlite
          .query("SELECT id FROM file_reservations WHERE id = ?")
          .get(reservation.id),
      ).toBeNull();
      expect(
        (
          await createReservation({
            projectId: "project-1",
            agentId: "next-holder",
            patterns: ["src/**"],
            mode: "exclusive",
          })
        ).granted,
      ).toBe(true);
    });

    test("releases reservation successfully", async () => {
      const createResult = await createReservation({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["src/**/*.ts"],
        mode: "exclusive",
      });

      const releaseResult = await releaseReservation({
        reservationId: createResult.reservation!.id,
        agentId: "agent-1",
      });

      expect(releaseResult.released).toBe(true);

      // Verify reservation is gone
      const reservation = await getReservation(createResult.reservation!.id);
      expect(reservation).toBeNull();
    });

    test("returns error for non-existent reservation", async () => {
      const result = await releaseReservation({
        reservationId: "rsv_nonexistent",
        agentId: "agent-1",
      });

      expect(result.released).toBe(false);
      expect(result.error).toBe("Reservation not found");
    });

    test("returns error when non-holder tries to release", async () => {
      const createResult = await createReservation({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["src/**/*.ts"],
        mode: "exclusive",
      });

      const releaseResult = await releaseReservation({
        reservationId: createResult.reservation!.id,
        agentId: "agent-2", // Different agent
      });

      expect(releaseResult.released).toBe(false);
      expect(releaseResult.error).toBe("Agent does not hold this reservation");
    });

    test("file becomes available after release", async () => {
      const createResult = await createReservation({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["src/**/*.ts"],
        mode: "exclusive",
      });

      await releaseReservation({
        reservationId: createResult.reservation!.id,
        agentId: "agent-1",
      });

      // Now another agent can reserve
      const newResult = await createReservation({
        projectId: "project-1",
        agentId: "agent-2",
        patterns: ["src/**/*.ts"],
        mode: "exclusive",
      });

      expect(newResult.granted).toBe(true);
    });
  });

  describe("renewReservation", () => {
    test("renews reservation successfully", async () => {
      const createResult = await createReservation({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["src/**/*.ts"],
        mode: "exclusive",
        ttl: 60,
      });

      const originalExpiry = createResult.reservation!.expiresAt;

      // Wait a bit
      await new Promise((resolve) => setTimeout(resolve, 50));

      const renewResult = await renewReservation({
        reservationId: createResult.reservation!.id,
        agentId: "agent-1",
        additionalTtl: 120,
      });

      expect(renewResult.renewed).toBe(true);
      expect(renewResult.newExpiresAt).toBeInstanceOf(Date);
      expect(renewResult.newExpiresAt!.getTime()).toBeGreaterThan(
        originalExpiry.getTime(),
      );
    });

    test("uses original TTL if additionalTtl not provided", async () => {
      const createResult = await createReservation({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["src/**/*.ts"],
        mode: "exclusive",
        ttl: 120,
      });

      const renewResult = await renewReservation({
        reservationId: createResult.reservation!.id,
        agentId: "agent-1",
      });

      expect(renewResult.renewed).toBe(true);
    });

    test("caps additionalTtl at maximum", async () => {
      const createResult = await createReservation({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["src/**/*.ts"],
        mode: "exclusive",
        ttl: 60, // Short initial TTL for clearer testing
      });

      const beforeRenew = Date.now();
      const originalExpiry = createResult.reservation!.expiresAt;

      const renewResult = await renewReservation({
        reservationId: createResult.reservation!.id,
        agentId: "agent-1",
        additionalTtl: 7200, // 2 hours - exceeds max
      });

      expect(renewResult.renewed).toBe(true);
      // Renewal extends from original expiry (which is still in the future)
      // New expiry = originalExpiry + 1 hour (capped from 2 hours)
      const expectedExpiry = originalExpiry.getTime() + 3600 * 1000;
      expect(renewResult.newExpiresAt!.getTime()).toBeLessThanOrEqual(
        expectedExpiry + 100,
      );
      expect(renewResult.newExpiresAt!.getTime()).toBeGreaterThanOrEqual(
        expectedExpiry - 100,
      );
    });

    test("returns error for non-existent reservation", async () => {
      const result = await renewReservation({
        reservationId: "rsv_nonexistent",
        agentId: "agent-1",
      });

      expect(result.renewed).toBe(false);
      expect(result.error).toBe("Reservation not found");
    });

    test("returns error when non-holder tries to renew", async () => {
      const createResult = await createReservation({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["src/**/*.ts"],
        mode: "exclusive",
      });

      const result = await renewReservation({
        reservationId: createResult.reservation!.id,
        agentId: "agent-2",
      });

      expect(result.renewed).toBe(false);
      expect(result.error).toBe("Agent does not hold this reservation");
    });

    test("enforces maximum renewal limit", async () => {
      const createResult = await createReservation({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["src/**/*.ts"],
        mode: "exclusive",
        ttl: 60,
      });

      // Renew 10 times (the max)
      for (let i = 0; i < 10; i++) {
        const result = await renewReservation({
          reservationId: createResult.reservation!.id,
          agentId: "agent-1",
          additionalTtl: 60,
        });
        expect(result.renewed).toBe(true);
      }

      // 11th renewal should fail
      const result = await renewReservation({
        reservationId: createResult.reservation!.id,
        agentId: "agent-1",
        additionalTtl: 60,
      });

      expect(result.renewed).toBe(false);
      expect(result.error).toContain("Maximum renewals");
    });

    test("increments renewCount on each renewal", async () => {
      const createResult = await createReservation({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["src/**/*.ts"],
        mode: "exclusive",
      });

      await renewReservation({
        reservationId: createResult.reservation!.id,
        agentId: "agent-1",
      });

      await renewReservation({
        reservationId: createResult.reservation!.id,
        agentId: "agent-1",
      });

      const reservation = await getReservation(createResult.reservation!.id);
      expect(reservation!.renewCount).toBe(2);
    });
  });

  describe("listReservations", () => {
    test("lists all reservations for a project", async () => {
      await createReservation({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["src/**/*.ts"],
        mode: "exclusive",
      });

      await createReservation({
        projectId: "project-1",
        agentId: "agent-2",
        patterns: ["docs/**/*.md"],
        mode: "shared",
      });

      const result = await listReservations({ projectId: "project-1" });

      expect(result.reservations).toHaveLength(2);
    });

    test("filters by agentId", async () => {
      await createReservation({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["src/**/*.ts"],
        mode: "exclusive",
      });

      await createReservation({
        projectId: "project-1",
        agentId: "agent-2",
        patterns: ["docs/**/*.md"],
        mode: "shared",
      });

      const result = await listReservations({
        projectId: "project-1",
        agentId: "agent-1",
      });

      expect(result.reservations).toHaveLength(1);
      expect(result.reservations[0]!.agentId).toBe("agent-1");
    });

    test("filters by filePath", async () => {
      await createReservation({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["src/**/*.ts"],
        mode: "exclusive",
      });

      await createReservation({
        projectId: "project-1",
        agentId: "agent-2",
        patterns: ["docs/**/*.md"],
        mode: "shared",
      });

      const result = await listReservations({
        projectId: "project-1",
        filePath: "src/index.ts",
      });

      expect(result.reservations).toHaveLength(1);
      expect(result.reservations[0]!.patterns).toContain("src/**/*.ts");
    });

    test("returns empty array for project with no reservations", async () => {
      const result = await listReservations({ projectId: "project-999" });

      expect(result.reservations).toHaveLength(0);
    });

    test("sorts by creation time (newest first)", async () => {
      await createReservation({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["src/**/*.ts"],
        mode: "exclusive",
      });

      await new Promise((resolve) => setTimeout(resolve, 10));

      await createReservation({
        projectId: "project-1",
        agentId: "agent-2",
        patterns: ["docs/**/*.md"],
        mode: "shared",
      });

      const result = await listReservations({ projectId: "project-1" });

      expect(result.reservations[0]!.agentId).toBe("agent-2"); // Newer one first
    });

    test("supports ending_before pagination with forward hasMore", async () => {
      await createReservation({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["src/**/*.ts"],
        mode: "exclusive",
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      await createReservation({
        projectId: "project-1",
        agentId: "agent-2",
        patterns: ["docs/**/*.md"],
        mode: "shared",
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      await createReservation({
        projectId: "project-1",
        agentId: "agent-3",
        patterns: ["lib/**/*.ts"],
        mode: "shared",
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      await createReservation({
        projectId: "project-1",
        agentId: "agent-4",
        patterns: ["tests/**/*.ts"],
        mode: "shared",
      });

      const page1 = await listReservations({
        projectId: "project-1",
        limit: 2,
      });
      expect(page1.reservations).toHaveLength(2);
      expect(page1.hasMore).toBe(true);
      expect(page1.nextCursor).toBeDefined();

      const page2 = await listReservations({
        projectId: "project-1",
        limit: 2,
        startingAfter: page1.nextCursor!,
      });
      expect(page2.reservations).toHaveLength(2);
      expect(page2.prevCursor).toBeDefined();

      const back = await listReservations({
        projectId: "project-1",
        limit: 2,
        endingBefore: page2.prevCursor!,
      });

      expect(back.reservations.map((r) => r.id)).toEqual(
        page1.reservations.map((r) => r.id),
      );
      expect(back.hasMore).toBe(true);
      expect(back.nextCursor).toBeDefined();
      expect(back.prevCursor).toBeUndefined();
    });
  });

  describe("getReservation", () => {
    test("returns reservation by ID", async () => {
      const createResult = await createReservation({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["src/**/*.ts"],
        mode: "exclusive",
      });

      const reservation = await getReservation(createResult.reservation!.id);

      expect(reservation).not.toBeNull();
      expect(reservation!.id).toBe(createResult.reservation!.id);
    });

    test("returns null for non-existent ID", async () => {
      const reservation = await getReservation("rsv_nonexistent");

      expect(reservation).toBeNull();
    });
  });

  describe("getReservationStats", () => {
    test("returns correct statistics", async () => {
      await createReservation({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["src/**/*.ts"],
        mode: "exclusive",
      });

      await createReservation({
        projectId: "project-1",
        agentId: "agent-2",
        patterns: ["docs/**/*.md"],
        mode: "shared",
      });

      await createReservation({
        projectId: "project-2",
        agentId: "agent-3",
        patterns: ["lib/**/*.ts"],
        mode: "exclusive",
      });

      const stats = getReservationStats();

      expect(stats.totalActive).toBe(3);
      expect(stats.byProject["project-1"]).toBe(2);
      expect(stats.byProject["project-2"]).toBe(1);
      expect(stats.byMode.exclusive).toBe(2);
      expect(stats.byMode.shared).toBe(1);
      expect(stats.averageRenewCount).toBe(0);
    });

    test("returns zeros for empty state", async () => {
      const stats = getReservationStats();

      expect(stats.totalActive).toBe(0);
      expect(Object.keys(stats.byProject)).toHaveLength(0);
      expect(stats.byMode.exclusive).toBe(0);
      expect(stats.byMode.shared).toBe(0);
    });
  });

  describe("cleanup job", () => {
    test("starts and stops cleanup job", () => {
      expect(() => startCleanupJob()).not.toThrow();
      expect(() => stopCleanupJob()).not.toThrow();
    });

    test("can be called multiple times without error", () => {
      startCleanupJob();
      startCleanupJob(); // Should not start another
      stopCleanupJob();
      stopCleanupJob(); // Should not error
    });
  });

  describe("conflict resolutions", () => {
    test("suggests wait resolution when expiry is soon", async () => {
      // Create reservation with short TTL (30 seconds)
      await createReservation({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["src/**/*.ts"],
        mode: "exclusive",
        ttl: 30,
      });

      // Try to create conflicting reservation
      const result = await createReservation({
        projectId: "project-1",
        agentId: "agent-2",
        patterns: ["src/index.ts"],
        mode: "exclusive",
      });

      expect(result.granted).toBe(false);
      expect(result.conflicts.length).toBeGreaterThan(0);

      const resolutions = result.conflicts[0]!.resolutions;
      const waitResolution = resolutions.find((r) => r.type === "wait");
      expect(waitResolution).toBeDefined();
    });

    test("suggests share resolution when existing reservation is shared", async () => {
      await createReservation({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["src/**/*.ts"],
        mode: "shared",
      });

      const result = await createReservation({
        projectId: "project-1",
        agentId: "agent-2",
        patterns: ["src/index.ts"],
        mode: "exclusive",
      });

      expect(result.granted).toBe(false);

      const resolutions = result.conflicts[0]!.resolutions;
      const shareResolution = resolutions.find((r) => r.type === "share");
      expect(shareResolution).toBeDefined();
    });

    test("does not suggest share when existing reservation is exclusive", async () => {
      await createReservation({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["src/**/*.ts"],
        mode: "exclusive",
      });

      const result = await createReservation({
        projectId: "project-1",
        agentId: "agent-2",
        patterns: ["src/index.ts"],
        mode: "exclusive",
      });

      expect(result.granted).toBe(false);

      const resolutions = result.conflicts[0]!.resolutions;
      const shareResolution = resolutions.find((r) => r.type === "share");
      expect(shareResolution).toBeUndefined();
    });
  });

  describe("conflict tracking", () => {
    async function createBlockedReservation(projectId = "project-1") {
      const { reservation } = await createReservation({
        projectId,
        agentId: "holder",
        patterns: ["src/**"],
        mode: "exclusive",
        ttl: 120,
      });
      const denied = await createReservation({
        projectId,
        agentId: "waiting",
        patterns: ["src/index.ts"],
        mode: "exclusive",
      });
      expect(denied.granted).toBe(false);
      expect(denied.conflicts).toHaveLength(1);
      return {
        reservation: reservation!,
        conflictId: denied.conflicts[0]!.conflictId,
      };
    }

    test("live reservation failures share durable conflict IDs and release history after restart", async () => {
      const { reservation, conflictId } = await createBlockedReservation();
      expect(getRecordedConflict(conflictId)).toMatchObject({
        projectId: "project-1",
        involvedAgents: ["waiting", "holder"],
      });
      _evictReservationCacheForTesting();
      _evictConflictCacheForTesting();
      const listed = await listConflicts({
        projectId: "project-1",
        status: "open",
      });
      expect(listed.conflicts.map((row) => row.conflictId)).toEqual([
        conflictId,
      ]);
      expect(
        listed.conflicts[0]!.conflict.existingReservation.expiresAt,
      ).toBeInstanceOf(Date);
      expect(
        listed.conflicts[0]!.conflict.resolutions[0]!.expiresAt,
      ).toBeInstanceOf(Date);
      expect(
        await releaseReservation({
          reservationId: reservation.id,
          agentId: "holder",
        }),
      ).toEqual({ released: true });
      _evictConflictCacheForTesting();
      expect(getRecordedConflict(conflictId)?.resolution).toMatchObject({
        type: "auto",
        description: "reservation_released",
        resolvedBy: "holder",
      });
      expect(
        getActiveConflicts({ projectId: "project-1" }).conflicts,
      ).toHaveLength(0);
      expect(
        (await listConflicts({ projectId: "project-1", status: "resolved" }))
          .conflicts,
      ).toHaveLength(1);
    });

    test("reconciles offline expiry from the durable lease instead of its original snapshot", async () => {
      const { reservation, conflictId } = await createBlockedReservation();
      const originalExpiry = reservation.expiresAt.getTime();
      await renewReservation({
        reservationId: reservation.id,
        agentId: "holder",
        additionalTtl: 60,
      });
      expect(getRecordedConflict(conflictId)?.resolvedAt).toBeUndefined();
      expect(
        (await listConflicts({ projectId: "project-1", status: "open" }))
          .conflicts,
      ).toHaveLength(1);
      const stored = sqlite
        .query("SELECT expires_at FROM file_reservations WHERE id = ?")
        .get(reservation.id) as { expires_at: number };
      expect(stored.expires_at).toBeGreaterThan(originalExpiry);
      sqlite
        .query("UPDATE file_reservations SET expires_at = ? WHERE id = ?")
        .run(Date.now() - 1, reservation.id);
      _evictReservationCacheForTesting();
      _evictConflictCacheForTesting();
      expect(
        (await listConflicts({ projectId: "project-1", status: "open" }))
          .conflicts,
      ).toHaveLength(0);
      expect(getRecordedConflict(conflictId)?.resolution?.description).toBe(
        "reservation_expired",
      );
    });

    test("transferring to a requester settles only that requester's conflict", async () => {
      const { reservation, conflictId } = await createBlockedReservation();
      const other = await createReservation({
        projectId: "project-1",
        agentId: "other-waiting",
        patterns: ["src/index.ts"],
        mode: "exclusive",
      });
      const otherId = other.conflicts[0]!.conflictId;
      expect(
        await transferReservation({
          reservationId: reservation.id,
          projectId: "project-1",
          sourceAgentId: "holder",
          targetAgentId: "waiting",
        }),
      ).toMatchObject({ transferred: true });
      expect(getRecordedConflict(conflictId)?.resolution?.description).toBe(
        "reservation_transferred",
      );
      expect(getRecordedConflict(otherId)?.resolvedAt).toBeUndefined();
      expect(
        (
          await listConflicts({ projectId: "project-1", status: "open" })
        ).conflicts.map((row) => row.conflictId),
      ).toEqual([otherId]);
    });

    test("manual resolution remains immutable when followed by release or a repeated request", async () => {
      const { reservation, conflictId } = await createBlockedReservation();
      const first = await resolveConflict({
        conflictId,
        resolvedBy: "operator",
        reason: "work reassigned",
      });
      const second = await resolveConflict({
        conflictId,
        resolvedBy: "someone-else",
        reason: "replacement",
      });
      expect(second).toEqual(first);
      await releaseReservation({
        reservationId: reservation.id,
        agentId: "holder",
      });
      _evictConflictCacheForTesting();
      expect(getRecordedConflict(conflictId)?.resolution).toMatchObject({
        type: "manual",
        resolvedBy: "operator",
        description: "work reassigned",
        resolvedAt: first.conflict!.resolvedAt,
      });
    });

    test("failed durable release cannot close a conflict or remove the lease from memory", async () => {
      const { reservation, conflictId } = await createBlockedReservation();
      sqlite.exec(`CREATE TEMP TRIGGER reject_conflict_lease_release
        BEFORE DELETE ON file_reservations BEGIN SELECT RAISE(ABORT, 'release unavailable'); END;`);
      try {
        await expect(
          releaseReservation({
            reservationId: reservation.id,
            agentId: "holder",
          }),
        ).rejects.toThrow("release unavailable");
        expect((await getReservation(reservation.id))?.agentId).toBe("holder");
        expect(getRecordedConflict(conflictId)?.resolvedAt).toBeUndefined();
      } finally {
        sqlite.exec("DROP TRIGGER reject_conflict_lease_release");
      }
    });

    test("a stale owner cannot release or renew a lease transferred by another gateway", async () => {
      const { reservation, conflictId } = await createBlockedReservation();
      sqlite
        .query("UPDATE file_reservations SET agent_id = ? WHERE id = ?")
        .run("new-holder", reservation.id);
      expect(
        (
          await releaseReservation({
            reservationId: reservation.id,
            agentId: "holder",
          })
        ).released,
      ).toBe(false);
      expect(
        (
          await renewReservation({
            reservationId: reservation.id,
            agentId: "holder",
          })
        ).renewed,
      ).toBe(false);
      _evictReservationCacheForTesting();
      expect((await getReservation(reservation.id))?.agentId).toBe(
        "new-holder",
      );
      expect(getRecordedConflict(conflictId)?.resolvedAt).toBeUndefined();
    });

    test("records conflicts and lists them by project", async () => {
      await createReservation({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["src/**/*.ts"],
        mode: "exclusive",
      });

      await createReservation({
        projectId: "project-1",
        agentId: "agent-2",
        patterns: ["src/index.ts"],
        mode: "exclusive",
      });

      const result = await listConflicts({ projectId: "project-1" });
      expect(result.conflicts).toHaveLength(1);
      expect(result.conflicts[0]!.status).toBe("open");
      expect(result.conflicts[0]!.requesterId).toBe("agent-2");
      expect(result.conflicts[0]!.existingReservationId).toBeDefined();
    });

    test("resolves conflicts and filters by status", async () => {
      await createReservation({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["src/**/*.ts"],
        mode: "exclusive",
      });

      await createReservation({
        projectId: "project-1",
        agentId: "agent-2",
        patterns: ["src/index.ts"],
        mode: "exclusive",
      });

      const conflictsResult = await listConflicts({ projectId: "project-1" });
      const conflictId = conflictsResult.conflicts[0]!.conflictId;

      const resolved = await resolveConflict({
        conflictId,
        resolvedBy: "agent-2",
        reason: "manual",
      });

      expect(resolved.resolved).toBe(true);
      expect(resolved.conflict?.status).toBe("resolved");

      const openResult = await listConflicts({
        projectId: "project-1",
        status: "open",
      });
      expect(openResult.conflicts).toHaveLength(0);

      const resolvedResult = await listConflicts({
        projectId: "project-1",
        status: "resolved",
      });
      expect(resolvedResult.conflicts).toHaveLength(1);
    });

    test("supports ending_before pagination with forward hasMore", async () => {
      await createReservation({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["src/**"],
        mode: "exclusive",
      });

      for (const agentId of ["agent-2", "agent-3", "agent-4", "agent-5"]) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        await createReservation({
          projectId: "project-1",
          agentId,
          patterns: ["src/index.ts"],
          mode: "exclusive",
        });
      }

      const page1 = await listConflicts({ projectId: "project-1", limit: 2 });
      expect(page1.conflicts).toHaveLength(2);
      expect(page1.hasMore).toBe(true);
      expect(page1.nextCursor).toBeDefined();

      const page2 = await listConflicts({
        projectId: "project-1",
        limit: 2,
        startingAfter: page1.nextCursor!,
      });
      expect(page2.conflicts).toHaveLength(2);
      expect(page2.prevCursor).toBeDefined();

      const back = await listConflicts({
        projectId: "project-1",
        limit: 2,
        endingBefore: page2.prevCursor!,
      });

      expect(back.conflicts.map((c) => c.conflictId)).toEqual(
        page1.conflicts.map((c) => c.conflictId),
      );
      expect(back.hasMore).toBe(true);
      expect(back.nextCursor).toBeDefined();
      expect(back.prevCursor).toBeUndefined();
    });
  });

  describe("SQLite persistence & rehydration", () => {
    test("rehydrates active reservations from file_reservations table after cache eviction", async () => {
      const created = await createReservation({
        projectId: "project-persist",
        agentId: "agent-persist",
        patterns: ["src/core/**/*.ts", "packages/shared/**/*.ts"],
        mode: "exclusive",
        ttl: 600,
        reason: "Persist across restart",
        taskId: "bd-rza6z.7",
      });
      expect(created.granted).toBe(true);
      const reservationId = created.reservation!.id;

      // Simulate process restart by evicting in-memory Maps without clearing SQLite
      _evictReservationCacheForTesting();

      const rehydrated = await getReservation(reservationId);
      expect(rehydrated).not.toBeNull();
      expect(rehydrated!.projectId).toBe("project-persist");
      expect(rehydrated!.agentId).toBe("agent-persist");
      expect(rehydrated!.patterns).toEqual([
        "src/core/**/*.ts",
        "packages/shared/**/*.ts",
      ]);
      expect(rehydrated!.mode).toBe("exclusive");
      expect(rehydrated!.metadata.reason).toBe("Persist across restart");
      expect(rehydrated!.metadata.taskId).toBe("bd-rza6z.7");

      // Conflict detection works against rehydrated reservation
      const check = await checkReservation({
        projectId: "project-persist",
        agentId: "agent-other",
        filePath: "src/core/engine.ts",
      });
      expect(check.allowed).toBe(false);
      expect(check.heldBy).toBe("agent-persist");
      expect(check.reservationId).toBe(reservationId);
    });
  });
});

describe("Reservation renewal preserves durable lease ownership", () => {
  test("cannot revive an expired exclusive lease after another agent acquires its files", async () => {
    const { setSystemTime } = await import("bun:test");
    const initialTime = new Date("2026-01-01T00:00:00.000Z");
    setSystemTime(initialTime);
    try {
      const original = await createReservation({
        projectId: "renewal-expiry-project",
        agentId: "previous-owner",
        patterns: ["src/**"],
        mode: "exclusive",
        ttl: 60,
      });
      expect(original.granted).toBe(true);
      const originalLease = original.reservation!;
      const originalExpiry = originalLease.expiresAt.getTime();

      // Let the lease expire without running cleanup, leaving its original
      // row and process cache present while another owner acquires the files.
      setSystemTime(new Date(initialTime.getTime() + 61_000));
      const replacement = await createReservation({
        projectId: "renewal-expiry-project",
        agentId: "current-owner",
        patterns: ["src/**"],
        mode: "exclusive",
        ttl: 60,
      });
      expect(replacement.granted).toBe(true);

      const renewal = await renewReservation({
        reservationId: originalLease.id,
        agentId: "previous-owner",
        additionalTtl: 60,
      });
      expect(renewal.renewed).toBe(false);
      expect(renewal.error).toContain("expired");
      expect(
        sqlite
          .query(
            "SELECT id, agent_id FROM file_reservations WHERE project_id = ? AND expires_at > ?",
          )
          .all("renewal-expiry-project", Date.now()),
      ).toEqual([
        { id: replacement.reservation!.id, agent_id: "current-owner" },
      ]);
      expect(
        sqlite
          .query(
            "SELECT expires_at, renew_count FROM file_reservations WHERE id = ?",
          )
          .get(originalLease.id),
      ).toEqual({ expires_at: originalExpiry, renew_count: 0 });
      expect(
        await checkReservation({
          projectId: "renewal-expiry-project",
          agentId: "previous-owner",
          filePath: "src/index.ts",
        }),
      ).toMatchObject({ allowed: false, heldBy: "current-owner" });
    } finally {
      setSystemTime();
    }
  });

  test("renews a transferred owner's latest committed lease terms despite a stale cache", async () => {
    const created = await createReservation({
      projectId: "renewal-transfer-project",
      agentId: "cached-owner",
      patterns: ["src/**"],
      mode: "exclusive",
      ttl: 60,
    });
    const lease = created.reservation!;
    const durableExpiry = lease.expiresAt.getTime() + 120_000;
    sqlite
      .query(
        "UPDATE file_reservations SET agent_id = ?, expires_at = ?, renew_count = ? WHERE id = ?",
      )
      .run("durable-owner", durableExpiry, 2, lease.id);

    const renewal = await renewReservation({
      reservationId: lease.id,
      agentId: "durable-owner",
      additionalTtl: 60,
    });
    expect(renewal).toEqual({
      renewed: true,
      newExpiresAt: new Date(durableExpiry + 60_000),
    });
    expect(await getReservation(lease.id)).toMatchObject({
      agentId: "durable-owner",
      expiresAt: new Date(durableExpiry + 60_000),
      renewCount: 3,
    });
  });

  test("renews an externally inserted lease that is absent from the hydrated cache", async () => {
    const now = Date.now();
    sqlite
      .query(
        `INSERT INTO file_reservations
         (id, project_id, agent_id, patterns, mode, ttl, created_at, expires_at, renew_count, metadata)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "rsv_external_renewal",
        "renewal-external-project",
        "external-owner",
        JSON.stringify(["src/**"]),
        "exclusive",
        60,
        now,
        now + 60_000,
        0,
        "{}",
      );

    const renewal = await renewReservation({
      reservationId: "rsv_external_renewal",
      agentId: "external-owner",
      additionalTtl: 60,
    });
    expect(renewal).toEqual({
      renewed: true,
      newExpiresAt: new Date(now + 120_000),
    });
    expect(await getReservation("rsv_external_renewal")).toMatchObject({
      agentId: "external-owner",
      renewCount: 1,
      expiresAt: new Date(now + 120_000),
    });
  });
});

describe("Reservation lists and statistics use committed leases", () => {
  function insertExternalLease(params: {
    id: string;
    projectId: string;
    agentId: string;
    patterns?: string[];
    mode?: "exclusive" | "shared";
    renewCount?: number;
    createdAt?: number;
    expiresAt?: number;
  }): void {
    const now = Date.now();
    sqlite
      .query(`INSERT INTO file_reservations (
      id, project_id, agent_id, patterns, mode, ttl, created_at, expires_at, renew_count, metadata
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        params.id,
        params.projectId,
        params.agentId,
        JSON.stringify(params.patterns ?? [`src/${params.id}.ts`]),
        params.mode ?? "exclusive",
        300,
        params.createdAt ?? now,
        params.expiresAt ?? now + 300_000,
        params.renewCount ?? 0,
        JSON.stringify({ reason: "Committed by another gateway" }),
      );
  }

  test("lists external inserts and changed lease terms with current filters and isolated returned data", async () => {
    const projectId = "durable-list-project";
    const created = await createReservation({
      projectId,
      agentId: "original-owner",
      patterns: ["src/local.ts"],
      mode: "exclusive",
      ttl: 120,
    });
    const localId = created.reservation!.id;
    expect(
      (await listReservations({ projectId })).reservations.map(
        (lease) => lease.id,
      ),
    ).toEqual([localId]);
    insertExternalLease({
      id: "external-list",
      projectId,
      agentId: "external-owner",
      patterns: ["docs/**"],
    });
    insertExternalLease({
      id: "other-project-list",
      projectId: "other-project",
      agentId: "external-owner",
    });
    const extendedExpiry = Date.now() + 600_000;
    sqlite
      .query(
        "UPDATE file_reservations SET agent_id = ?, expires_at = ?, renew_count = ? WHERE id = ?",
      )
      .run("current-owner", extendedExpiry, 3, localId);

    const filtered = await listReservations({
      projectId,
      agentId: "current-owner",
      filePath: "src/local.ts",
    });
    expect(filtered.reservations).toHaveLength(1);
    expect(filtered.reservations[0]).toMatchObject({
      id: localId,
      agentId: "current-owner",
      renewCount: 3,
      expiresAt: new Date(extendedExpiry),
    });
    expect(
      (await listReservations({ projectId, agentId: "original-owner" }))
        .reservations,
    ).toEqual([]);
    expect(
      (
        await listReservations({ projectId, filePath: "docs/README.md" })
      ).reservations.map((lease) => lease.id),
    ).toEqual(["external-list"]);

    filtered.reservations[0]!.patterns.push("uncommitted/**");
    filtered.reservations[0]!.agentId = "caller-mutation";
    const fresh = await listReservations({
      projectId,
      agentId: "current-owner",
    });
    expect(fresh.reservations[0]).toMatchObject({
      agentId: "current-owner",
      patterns: ["src/local.ts"],
    });

    sqlite
      .query("UPDATE file_reservations SET expires_at = ? WHERE id = ?")
      .run(Date.now() - 1, "external-list");
    sqlite.query("DELETE FROM file_reservations WHERE id = ?").run(localId);
    expect((await listReservations({ projectId })).reservations).toEqual([]);
    expect(
      (await listReservations({ projectId: "other-project" })).reservations,
    ).toHaveLength(1);
  });

  test("paginates current committed rows when another worker inserts between requests", async () => {
    const projectId = "durable-list-pagination";
    const now = Date.now();
    expect((await listReservations({ projectId })).reservations).toEqual([]);
    insertExternalLease({
      id: "external-older",
      projectId,
      agentId: "owner",
      createdAt: now - 3000,
    });
    insertExternalLease({
      id: "external-middle",
      projectId,
      agentId: "owner",
      createdAt: now - 2000,
    });
    const first = await listReservations({ projectId, limit: 1 });
    expect(first.reservations.map((lease) => lease.id)).toEqual([
      "external-middle",
    ]);
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).toBeDefined();

    insertExternalLease({
      id: "external-newer",
      projectId,
      agentId: "owner",
      createdAt: now - 1000,
    });
    const next = await listReservations({
      projectId,
      limit: 1,
      startingAfter: first.nextCursor!,
    });
    expect(next.reservations.map((lease) => lease.id)).toEqual([
      "external-older",
    ]);
    expect(next.hasMore).toBe(false);
    const previous = await listReservations({
      projectId,
      limit: 1,
      endingBefore: first.nextCursor!,
    });
    expect(previous.reservations.map((lease) => lease.id)).toEqual([
      "external-newer",
    ]);
  });

  test("global statistics reflect external inserts, renewal counts, expiry and release", () => {
    expect(getReservationStats().totalActive).toBe(0);
    insertExternalLease({
      id: "stats-exclusive",
      projectId: "stats-a",
      agentId: "owner-a",
      renewCount: 2,
    });
    insertExternalLease({
      id: "stats-shared",
      projectId: "stats-b",
      agentId: "owner-b",
      mode: "shared",
      renewCount: 4,
    });
    expect(getReservationStats()).toEqual({
      totalActive: 2,
      byProject: { "stats-a": 1, "stats-b": 1 },
      byMode: { exclusive: 1, shared: 1 },
      averageRenewCount: 3,
    });
    sqlite
      .query("UPDATE file_reservations SET renew_count = ? WHERE id = ?")
      .run(6, "stats-shared");
    expect(getReservationStats().averageRenewCount).toBe(4);
    insertExternalLease({
      id: "stats-added",
      projectId: "stats-a",
      agentId: "owner-c",
      mode: "shared",
    });
    expect(getReservationStats()).toMatchObject({
      totalActive: 3,
      byProject: { "stats-a": 2, "stats-b": 1 },
    });

    sqlite
      .query("UPDATE file_reservations SET expires_at = ? WHERE id = ?")
      .run(Date.now() - 1, "stats-exclusive");
    expect(getReservationStats()).toEqual({
      totalActive: 2,
      byProject: { "stats-a": 1, "stats-b": 1 },
      byMode: { exclusive: 0, shared: 2 },
      averageRenewCount: 3,
    });
    sqlite
      .query("DELETE FROM file_reservations WHERE id = ?")
      .run("stats-shared");
    expect(getReservationStats()).toEqual({
      totalActive: 1,
      byProject: { "stats-a": 1 },
      byMode: { exclusive: 0, shared: 1 },
      averageRenewCount: 0,
    });
  });

  test("agent statistics follow durable ownership and distinguish retained from active leases", () => {
    insertExternalLease({
      id: "agent-stats-active",
      projectId: "agent-stats",
      agentId: "original-owner",
    });
    expect(getAgentConflictStats("original-owner")).toMatchObject({
      totalReservations: 1,
      activeReservations: 1,
    });
    sqlite
      .query("UPDATE file_reservations SET agent_id = ? WHERE id = ?")
      .run("current-owner", "agent-stats-active");
    expect(getAgentConflictStats("original-owner")).toMatchObject({
      totalReservations: 0,
      activeReservations: 0,
    });
    expect(getAgentConflictStats("current-owner")).toMatchObject({
      totalReservations: 1,
      activeReservations: 1,
    });
    insertExternalLease({
      id: "agent-stats-expired",
      projectId: "agent-stats",
      agentId: "current-owner",
      expiresAt: Date.now() - 1,
    });
    expect(getAgentConflictStats("current-owner")).toMatchObject({
      totalReservations: 2,
      activeReservations: 1,
    });
    sqlite
      .query("UPDATE file_reservations SET expires_at = ? WHERE id = ?")
      .run(Date.now() - 1, "agent-stats-active");
    expect(getAgentConflictStats("current-owner")).toMatchObject({
      totalReservations: 2,
      activeReservations: 0,
    });
    sqlite
      .query("DELETE FROM file_reservations WHERE agent_id = ?")
      .run("current-owner");
    expect(getAgentConflictStats("current-owner")).toEqual({
      totalReservations: 0,
      activeReservations: 0,
      conflictsCaused: 0,
      conflictsResolved: 0,
      conflictRate: 0,
    });
  });
});
