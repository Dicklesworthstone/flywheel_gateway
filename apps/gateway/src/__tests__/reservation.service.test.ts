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
