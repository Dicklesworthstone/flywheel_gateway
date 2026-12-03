/**
 * Conflict Service Tests
 *
 * Tests for conflict detection, management, and resolution.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import type { FileOperationEvent } from "@flywheel/agent-drivers";
import { sqlite } from "../db";
import {
  _evictConflictCacheForTesting,
  type ConflictSeverity,
  type ConflictType,
  checkReservationConflicts,
  clearConflictState,
  detectResourceContention,
  getActiveConflicts,
  getAlertConfig,
  getConflict,
  getConflictHistory,
  getConflictStats,
  getRecommendedActions,
  getRecordedReservationConflicts,
  recordAgentFileOperation,
  recordReservationConflict,
  recordResourceAccess,
  registerReservation,
  removeReservation,
  resolveConflict,
  updateAlertConfig,
} from "../services/conflict.service";
import type { ReservationConflict } from "../services/reservation-conflicts";

// Reset state before each test
beforeEach(() => {
  clearConflictState();
});

describe("Conflict Service", () => {
  describe("Durable observations and decisions", () => {
    const reservationConflict = (
      id: string,
      projectId = "persisted-project",
    ): ReservationConflict => ({
      conflictId: id,
      projectId,
      overlappingPattern: "src/main.ts",
      existingReservation: {
        id: `reservation-${id}`,
        projectId,
        requesterId: "holder",
        patterns: ["src/**"],
        exclusive: true,
        createdAt: new Date(Date.now() - 1000),
        expiresAt: new Date(Date.now() + 300_000),
      },
      requestedPatterns: ["src/main.ts"],
      resolutions: [{ type: "wait", description: "Wait for the holder" }],
      detectedAt: new Date(),
    });

    test("rehydrates active reservations and preserves their original identity and evidence", () => {
      const observation = reservationConflict("durable-reservation");
      const recorded = recordReservationConflict(observation, "requester");
      recorded.involvedAgents.push("not-a-participant");
      recorded.metadata["existingReservationId"] = "not-the-reservation";
      _evictConflictCacheForTesting();

      const restored = getConflict(observation.conflictId)!;
      expect(restored.detectedAt).toEqual(observation.detectedAt);
      expect(restored.involvedAgents).toEqual(["requester", "holder"]);
      expect(restored.metadata["existingReservationId"]).toBe(
        observation.existingReservation.id,
      );
      expect(restored.metadata["reservationConflict"]).toEqual(
        JSON.parse(JSON.stringify(observation)),
      );
      expect(
        getRecordedReservationConflicts("persisted-project").map(
          (conflict) => conflict.id,
        ),
      ).toEqual([observation.conflictId]);
      expect(getRecordedReservationConflicts("unrelated-project")).toEqual([]);
      expect(
        getActiveConflicts({ projectId: "persisted-project" }).conflicts,
      ).toHaveLength(1);
    });

    test("a resolved record is immutable across replay, repeat decisions, and cache eviction", () => {
      const observation = reservationConflict("immutable-resolution");
      recordReservationConflict(observation, "requester");
      const resolved = resolveConflict(observation.conflictId, {
        type: "manual",
        description: "Agents agreed on separate files",
        resolvedBy: "operator",
      })!;
      const expected = structuredClone(resolved);
      resolved.resolution!.description = "mutated caller copy";
      _evictConflictCacheForTesting();

      expect(
        resolveConflict(observation.conflictId, {
          type: "override",
          description: "second decision",
          resolvedBy: "someone-else",
        }),
      ).toBeUndefined();
      expect(recordReservationConflict(observation, "requester")).toEqual(
        expected,
      );
      expect(getConflict(observation.conflictId)).toEqual(expected);
      expect(getActiveConflicts().conflicts).toEqual([]);
      expect(getConflictStats("persisted-project").resolved24h).toBe(1);
    });

    test("keeps full scoped history beyond the old in-memory retention limit", () => {
      for (let index = 0; index < 505; index++) {
        recordReservationConflict(
          reservationConflict(`retained-${index}`),
          "requester",
        );
      }
      recordReservationConflict(
        reservationConflict("other-project", "other"),
        "another-requester",
      );
      resolveConflict("retained-0", {
        type: "manual",
        description: "First conflict resolved",
      });
      _evictConflictCacheForTesting();

      expect(getConflictHistory({ projectId: "persisted-project" }).total).toBe(
        505,
      );
      expect(getConflictHistory({ agentId: "another-requester" }).total).toBe(
        1,
      );
      expect(getRecordedReservationConflicts("persisted-project")).toHaveLength(
        505,
      );
      expect(getConflict("retained-0")!.resolution!.description).toBe(
        "First conflict resolved",
      );
      expect(getConflictStats("persisted-project")).toMatchObject({
        activeCount: 504,
        last24h: 505,
        resolved24h: 1,
      });
      expect(getConflictStats("other").activeCount).toBe(1);
    });

    test("does not expose an uncommitted observation when SQLite rejects the write", () => {
      getConflict("initialize-kv-storage");
      sqlite.exec(`CREATE TEMP TRIGGER IF NOT EXISTS reject_conflict_test_write
        BEFORE INSERT ON gateway_kv_store
        WHEN NEW.namespace = 'coordination_conflicts' AND NEW.key = 'rejected-durable-observation'
        BEGIN SELECT RAISE(ABORT, 'conflict persistence unavailable'); END`);
      expect(() =>
        recordReservationConflict(
          reservationConflict("rejected-durable-observation"),
          "requester",
        ),
      ).toThrow("conflict persistence unavailable");
      expect(getConflict("rejected-durable-observation")).toBeUndefined();
      expect(getConflictStats().activeCount).toBe(0);
    });

    test("rehydrates alert configuration and live contention updates", () => {
      updateAlertConfig({ cooldownMs: 12_345, minSeverity: "error" });
      const config = {
        workingDirectory: "/workspace/durable",
        workspaceId: "durable",
      };
      const operation = (agentId: string): FileOperationEvent => ({
        type: "file_write",
        agentId,
        path: "index.ts",
        operation: "write",
        success: true,
        timestamp: new Date(),
      });
      recordAgentFileOperation(config, operation("a"));
      const first = recordAgentFileOperation(config, operation("b"))[0]!;
      _evictConflictCacheForTesting();
      expect(getAlertConfig().cooldownMs).toBe(12_345);
      recordAgentFileOperation(config, operation("b"));
      const updated = recordAgentFileOperation(config, operation("c"))[0]!;
      expect(updated.id).toBe(first.id);
      expect(updated.involvedAgents).toEqual(["a", "b", "c"]);
      _evictConflictCacheForTesting();
      expect(getConflict(first.id)!.involvedAgents).toEqual(["a", "b", "c"]);
      expect(getConflictHistory().total).toBe(1);
    });
  });

  describe("Reservation Conflict Detection", () => {
    test("detects no conflicts when no reservations exist", () => {
      const result = checkReservationConflicts(
        "project-1",
        "agent-1",
        ["src/**/*.ts"],
        true,
      );

      expect(result.hasConflicts).toBe(false);
      expect(result.canProceed).toBe(true);
      expect(result.conflicts).toHaveLength(0);
    });

    test("detects overlap conflict between exclusive reservations", () => {
      // Register first reservation
      registerReservation({
        id: "res-1",
        projectId: "project-1",
        requesterId: "agent-1",
        patterns: ["src/**/*.ts"],
        exclusive: true,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 3600000),
      });

      // Check for conflict with overlapping pattern
      const result = checkReservationConflicts(
        "project-1",
        "agent-2",
        ["src/index.ts"],
        true,
      );

      expect(result.hasConflicts).toBe(true);
      expect(result.conflicts.length).toBeGreaterThan(0);
      expect(result.conflicts[0]!.type).toBe("reservation_overlap");
    });

    test("allows non-overlapping reservations", () => {
      // Register first reservation
      registerReservation({
        id: "res-1",
        projectId: "project-1",
        requesterId: "agent-1",
        patterns: ["src/**/*.ts"],
        exclusive: true,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 3600000),
      });

      // Check for different directory
      const result = checkReservationConflicts(
        "project-1",
        "agent-2",
        ["test/**/*.ts"],
        true,
      );

      expect(result.hasConflicts).toBe(false);
      expect(result.canProceed).toBe(true);
    });

    test("allows same agent to extend their reservation", () => {
      // Register first reservation
      registerReservation({
        id: "res-1",
        projectId: "project-1",
        requesterId: "agent-1",
        patterns: ["src/**/*.ts"],
        exclusive: true,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 3600000),
      });

      // Same agent requesting overlapping pattern
      const result = checkReservationConflicts(
        "project-1",
        "agent-1",
        ["src/index.ts"],
        true,
      );

      expect(result.hasConflicts).toBe(false);
      expect(result.canProceed).toBe(true);
    });

    test("removes reservation correctly", () => {
      // Register reservation
      registerReservation({
        id: "res-1",
        projectId: "project-1",
        requesterId: "agent-1",
        patterns: ["src/**/*.ts"],
        exclusive: true,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 3600000),
      });

      // Remove it
      const removed = removeReservation("project-1", "res-1");
      expect(removed).toBe(true);

      // Now another agent should be able to reserve
      const result = checkReservationConflicts(
        "project-1",
        "agent-2",
        ["src/**/*.ts"],
        true,
      );

      expect(result.hasConflicts).toBe(false);
      expect(result.canProceed).toBe(true);
    });
  });

  describe("Resource Contention Detection", () => {
    test("detects no contention with single access", () => {
      recordResourceAccess({
        projectId: "project-1",
        resourceId: "project-1:api/users",
        agentId: "agent-1",
        accessType: "read",
        timestamp: new Date(),
      });

      const conflicts = detectResourceContention("project-1");
      expect(conflicts).toHaveLength(0);
    });

    test("detects contention with multiple exclusive accesses", () => {
      const now = new Date();

      recordResourceAccess({
        projectId: "project-1",
        resourceId: "project-1:api/users",
        agentId: "agent-1",
        accessType: "exclusive",
        timestamp: now,
      });

      recordResourceAccess({
        projectId: "project-1",
        resourceId: "project-1:api/users",
        agentId: "agent-2",
        accessType: "exclusive",
        timestamp: now,
      });

      const conflicts = detectResourceContention("project-1");
      expect(conflicts.length).toBeGreaterThan(0);
      expect(conflicts[0]!.type).toBe("resource_contention");
      expect(conflicts[0]!.involvedAgents).toContain("agent-1");
      expect(conflicts[0]!.involvedAgents).toContain("agent-2");
    });

    test("detects contention with write and read access", () => {
      const now = new Date();

      recordResourceAccess({
        projectId: "project-1",
        resourceId: "project-1:database/table",
        agentId: "agent-1",
        accessType: "write",
        timestamp: now,
      });

      recordResourceAccess({
        projectId: "project-1",
        resourceId: "project-1:database/table",
        agentId: "agent-2",
        accessType: "read",
        timestamp: now,
      });

      const conflicts = detectResourceContention("project-1");
      expect(conflicts.length).toBeGreaterThan(0);
    });

    test("detects contention with multiple write accesses from different agents", () => {
      const now = new Date();

      recordResourceAccess({
        projectId: "project-1",
        resourceId: "project-1:database/table",
        agentId: "agent-1",
        accessType: "write",
        timestamp: now,
      });

      recordResourceAccess({
        projectId: "project-1",
        resourceId: "project-1:database/table",
        agentId: "agent-2",
        accessType: "write",
        timestamp: now,
      });

      const conflicts = detectResourceContention("project-1");
      expect(conflicts.length).toBeGreaterThan(0);
      expect(conflicts[0]!.type).toBe("resource_contention");
    });

    test("does not detect contention for same agent multiple accesses", () => {
      const now = new Date();

      recordResourceAccess({
        projectId: "project-1",
        resourceId: "project-1:api/endpoint",
        agentId: "agent-1",
        accessType: "write",
        timestamp: now,
      });

      recordResourceAccess({
        projectId: "project-1",
        resourceId: "project-1:api/endpoint",
        agentId: "agent-1",
        accessType: "write",
        timestamp: now,
      });

      const conflicts = detectResourceContention("project-1");
      expect(conflicts).toHaveLength(0);
    });

    test("ignores old accesses outside window", () => {
      const oldTime = new Date(Date.now() - 10000); // 10 seconds ago
      const now = new Date();

      recordResourceAccess({
        projectId: "project-1",
        resourceId: "project-1:api/users",
        agentId: "agent-1",
        accessType: "exclusive",
        timestamp: oldTime,
      });

      recordResourceAccess({
        projectId: "project-1",
        resourceId: "project-1:api/users",
        agentId: "agent-2",
        accessType: "exclusive",
        timestamp: now,
      });

      // Using a 5 second window
      const conflicts = detectResourceContention("project-1", 5000);
      expect(conflicts).toHaveLength(0);
    });
  });

  describe("Live agent file operations", () => {
    const config = {
      workingDirectory: "/workspace/project",
      workspaceId: "project",
    };
    const operation = (
      agentId: string,
      path = "src/index.ts",
      type: FileOperationEvent["type"] = "file_write",
    ): FileOperationEvent => ({
      type,
      agentId,
      path,
      operation:
        type === "file_read" ? "read" : type === "file_edit" ? "edit" : "write",
      success: true,
      timestamp: new Date(),
    });

    test("normalizes driver paths and detects concurrent writes without a manual scan", () => {
      expect(
        recordAgentFileOperation(config, operation("a", "src/../src/index.ts")),
      ).toHaveLength(0);
      const conflicts = recordAgentFileOperation(
        config,
        operation("b", "/workspace/project/src/index.ts", "file_edit"),
      );
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0]!.involvedAgents).toEqual(["a", "b"]);
      expect(conflicts[0]!.affectedResources).toEqual([
        "/workspace/project/src/index.ts",
      ]);
      expect(
        getActiveConflicts({ projectId: "project" }).conflicts,
      ).toHaveLength(1);
    });

    test("isolates explicit workspaces, prefix-like IDs, and distinct working directories", () => {
      recordAgentFileOperation(config, operation("a"));
      recordAgentFileOperation(
        { ...config, workspaceId: "project:child" },
        operation("b"),
      );
      expect(detectResourceContention("project")).toHaveLength(0);
      expect(detectResourceContention("project:child")).toHaveLength(0);

      recordAgentFileOperation(
        { workingDirectory: "/workspace/first" },
        operation("c"),
      );
      recordAgentFileOperation(
        { workingDirectory: "/workspace/second" },
        operation("d"),
      );
      expect(getActiveConflicts().conflicts).toHaveLength(0);
      const conflicts = recordAgentFileOperation(
        { workingDirectory: "/workspace/first/." },
        operation("e"),
      );
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0]!.projectId).toBe("/workspace/first");
    });

    test("ignores failed, malformed, old, read-only, and same-agent activity", () => {
      recordAgentFileOperation(config, {
        ...operation("failed"),
        success: false,
      });
      recordAgentFileOperation(config, {
        ...operation("old"),
        timestamp: new Date(Date.now() - 60_000),
      });
      recordAgentFileOperation(config, {
        ...operation("invalid"),
        timestamp: new Date(Number.NaN),
      });
      recordAgentFileOperation(config, operation("blank", ""));
      recordAgentFileOperation(
        config,
        operation("reader-a", "src/index.ts", "file_read"),
      );
      recordAgentFileOperation(
        config,
        operation("reader-b", "src/index.ts", "file_read"),
      );
      recordAgentFileOperation(config, operation("writer", "other.ts"));
      recordAgentFileOperation(
        config,
        operation("writer", "./other.ts", "file_edit"),
      );
      expect(getActiveConflicts().conflicts).toHaveLength(0);

      const conflicts = recordAgentFileOperation(config, operation("writer"));
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0]!.involvedAgents).toEqual([
        "reader-a",
        "reader-b",
        "writer",
      ]);
    });

    test("coalesces observations and adds new participants without duplicating conflicts", () => {
      recordAgentFileOperation(config, operation("a"));
      const first = recordAgentFileOperation(config, operation("b"))[0]!;
      for (let i = 0; i < 10; i++) {
        expect(recordAgentFileOperation(config, operation("b"))[0]!.id).toBe(
          first.id,
        );
      }
      const updated = recordAgentFileOperation(config, operation("c"))[0]!;
      expect(updated.id).toBe(first.id);
      expect(updated.involvedAgents).toEqual(["a", "b", "c"]);
      expect(getActiveConflicts().conflicts).toHaveLength(1);
      expect(getConflictHistory().total).toBe(1);
    });

    test("resolved observations stay resolved and a new collision gets a new identity", () => {
      recordAgentFileOperation(config, operation("a"));
      const first = recordAgentFileOperation(config, operation("b"))[0]!;
      resolveConflict(first.id, {
        type: "manual",
        description: "Agents coordinated their edits",
      });
      expect(detectResourceContention("project")).toHaveLength(0);
      expect(recordAgentFileOperation(config, operation("a"))).toHaveLength(0);
      const next = recordAgentFileOperation(config, operation("b"))[0]!;
      expect(next.id).not.toBe(first.id);
      expect(getConflict(first.id)!.resolvedAt).toBeDefined();
      expect(getConflictHistory().total).toBe(2);
    });
  });

  describe("Conflict Management", () => {
    test("tracks active conflicts", () => {
      // Create a conflict
      checkReservationConflicts("project-1", "agent-1", ["src/**/*.ts"], true);
      registerReservation({
        id: "res-1",
        projectId: "project-1",
        requesterId: "agent-1",
        patterns: ["src/**/*.ts"],
        exclusive: true,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 3600000),
      });
      checkReservationConflicts("project-1", "agent-2", ["src/**/*.ts"], true);

      const result = getActiveConflicts();
      expect(result.conflicts.length).toBeGreaterThan(0);
    });

    test("filters conflicts by type", () => {
      // Create reservation conflicts
      registerReservation({
        id: "res-1",
        projectId: "project-1",
        requesterId: "agent-1",
        patterns: ["src/**/*.ts"],
        exclusive: true,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 3600000),
      });
      checkReservationConflicts("project-1", "agent-2", ["src/**/*.ts"], true);

      // Create resource contention
      const now = new Date();
      recordResourceAccess({
        projectId: "project-1",
        resourceId: "project-1:api",
        agentId: "agent-1",
        accessType: "exclusive",
        timestamp: now,
      });
      recordResourceAccess({
        projectId: "project-1",
        resourceId: "project-1:api",
        agentId: "agent-2",
        accessType: "exclusive",
        timestamp: now,
      });
      detectResourceContention("project-1");

      const reservationResult = getActiveConflicts({
        type: ["reservation_overlap"],
      });
      const contentionResult = getActiveConflicts({
        type: ["resource_contention"],
      });

      expect(
        reservationResult.conflicts.every(
          (c) => c.type === "reservation_overlap",
        ),
      ).toBe(true);
      expect(
        contentionResult.conflicts.every(
          (c) => c.type === "resource_contention",
        ),
      ).toBe(true);
    });

    test("filters conflicts by severity", () => {
      // Create conflicts with different severities
      registerReservation({
        id: "res-1",
        projectId: "project-1",
        requesterId: "agent-1",
        patterns: ["src/**/*.ts"],
        exclusive: true,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 3600000),
      });
      checkReservationConflicts("project-1", "agent-2", ["src/**/*.ts"], true);

      const warningResult = getActiveConflicts({
        severity: ["warning"],
      });

      expect(
        warningResult.conflicts.every((c) => c.severity === "warning"),
      ).toBe(true);
    });

    test("filters conflicts by project", () => {
      // Create conflicts in different projects
      registerReservation({
        id: "res-1",
        projectId: "project-1",
        requesterId: "agent-1",
        patterns: ["src/**/*.ts"],
        exclusive: true,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 3600000),
      });
      checkReservationConflicts("project-1", "agent-2", ["src/**/*.ts"], true);

      registerReservation({
        id: "res-2",
        projectId: "project-2",
        requesterId: "agent-3",
        patterns: ["lib/**/*.ts"],
        exclusive: true,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 3600000),
      });
      checkReservationConflicts("project-2", "agent-4", ["lib/**/*.ts"], true);

      const project1Result = getActiveConflicts({ projectId: "project-1" });
      const project2Result = getActiveConflicts({ projectId: "project-2" });

      expect(
        project1Result.conflicts.every((c) => c.projectId === "project-1"),
      ).toBe(true);
      expect(
        project2Result.conflicts.every((c) => c.projectId === "project-2"),
      ).toBe(true);
    });

    test("gets conflict by ID", () => {
      registerReservation({
        id: "res-1",
        projectId: "project-1",
        requesterId: "agent-1",
        patterns: ["src/**/*.ts"],
        exclusive: true,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 3600000),
      });
      const result = checkReservationConflicts(
        "project-1",
        "agent-2",
        ["src/**/*.ts"],
        true,
      );

      const conflictId = result.conflicts[0]!.id;
      const conflict = getConflict(conflictId);

      expect(conflict).toBeDefined();
      expect(conflict!.id).toBe(conflictId);
    });

    test("returns undefined for non-existent conflict", () => {
      const conflict = getConflict("non-existent-id");
      expect(conflict).toBeUndefined();
    });
  });

  describe("Conflict Resolution", () => {
    test("resolves a conflict", () => {
      registerReservation({
        id: "res-1",
        projectId: "project-1",
        requesterId: "agent-1",
        patterns: ["src/**/*.ts"],
        exclusive: true,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 3600000),
      });
      const result = checkReservationConflicts(
        "project-1",
        "agent-2",
        ["src/**/*.ts"],
        true,
      );

      const conflictId = result.conflicts[0]!.id;

      const resolved = resolveConflict(conflictId, {
        type: "wait",
        description: "Waiting for existing reservation to expire",
        resolvedBy: "agent-2",
      });

      expect(resolved).toBeDefined();
      expect(resolved!.resolvedAt).toBeDefined();
      expect(resolved!.resolution).toBeDefined();
      expect(resolved!.resolution!.type).toBe("wait");
    });

    test("removes resolved conflict from active list", () => {
      registerReservation({
        id: "res-1",
        projectId: "project-1",
        requesterId: "agent-1",
        patterns: ["src/**/*.ts"],
        exclusive: true,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 3600000),
      });
      const result = checkReservationConflicts(
        "project-1",
        "agent-2",
        ["src/**/*.ts"],
        true,
      );

      const conflictId = result.conflicts[0]!.id;
      const beforeCount = getActiveConflicts().conflicts.length;

      resolveConflict(conflictId, {
        type: "manual",
        description: "Resolved manually",
      });

      const afterCount = getActiveConflicts().conflicts.length;
      expect(afterCount).toBe(beforeCount - 1);
    });

    test("keeps resolved conflict in history", () => {
      registerReservation({
        id: "res-1",
        projectId: "project-1",
        requesterId: "agent-1",
        patterns: ["src/**/*.ts"],
        exclusive: true,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 3600000),
      });
      const result = checkReservationConflicts(
        "project-1",
        "agent-2",
        ["src/**/*.ts"],
        true,
      );

      const conflictId = result.conflicts[0]!.id;

      resolveConflict(conflictId, {
        type: "manual",
        description: "Resolved manually",
      });

      const conflict = getConflict(conflictId);
      expect(conflict).toBeDefined();
      expect(conflict!.resolvedAt).toBeDefined();
    });

    test("returns undefined when resolving non-existent conflict", () => {
      const resolved = resolveConflict("non-existent-id", {
        type: "manual",
        description: "Test",
      });

      expect(resolved).toBeUndefined();
    });
  });

  describe("Recommended Actions", () => {
    test("returns actions for reservation overlap", () => {
      registerReservation({
        id: "res-1",
        projectId: "project-1",
        requesterId: "agent-1",
        patterns: ["src/**/*.ts"],
        exclusive: true,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 3600000),
      });
      const result = checkReservationConflicts(
        "project-1",
        "agent-2",
        ["src/**/*.ts"],
        true,
      );

      const conflict = result.conflicts[0]!;
      const actions = getRecommendedActions(conflict);

      expect(actions.length).toBeGreaterThan(0);
      expect(actions.some((a) => a.type === "force")).toBe(true);
    });

    test("returns actions for resource contention", () => {
      const now = new Date();
      recordResourceAccess({
        projectId: "project-1",
        resourceId: "project-1:api",
        agentId: "agent-1",
        accessType: "exclusive",
        timestamp: now,
      });
      recordResourceAccess({
        projectId: "project-1",
        resourceId: "project-1:api",
        agentId: "agent-2",
        accessType: "exclusive",
        timestamp: now,
      });

      const conflicts = detectResourceContention("project-1");
      const conflict = conflicts[0]!;
      const actions = getRecommendedActions(conflict);

      expect(actions.length).toBeGreaterThan(0);
      expect(actions.some((a) => a.type === "retry")).toBe(true);
    });
  });

  describe("Conflict History", () => {
    test("tracks conflict history", () => {
      // Create a conflict
      registerReservation({
        id: "res-1",
        projectId: "project-1",
        requesterId: "agent-1",
        patterns: ["src/**/*.ts"],
        exclusive: true,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 3600000),
      });
      checkReservationConflicts("project-1", "agent-2", ["src/**/*.ts"], true);

      const { conflicts, total } = getConflictHistory();

      expect(total).toBeGreaterThan(0);
      expect(conflicts.length).toBeGreaterThan(0);
    });

    test("respects limit and offset", () => {
      // Create multiple conflicts
      for (let i = 0; i < 10; i++) {
        registerReservation({
          id: `res-${i}`,
          projectId: `project-${i}`,
          requesterId: `agent-${i}`,
          patterns: ["src/**/*.ts"],
          exclusive: true,
          createdAt: new Date(),
          expiresAt: new Date(Date.now() + 3600000),
        });
        checkReservationConflicts(
          `project-${i}`,
          `agent-${i + 100}`,
          ["src/**/*.ts"],
          true,
        );
      }

      const page1 = getConflictHistory({ limit: 5 });

      expect(page1.conflicts.length).toBe(5);
      expect(page1.total).toBe(10);
      expect(page1.hasMore).toBe(true);

      // Use the nextCursor for page 2
      expect(page1.nextCursor).toBeDefined();
      const page2 = getConflictHistory({
        limit: 5,
        startingAfter: page1.nextCursor!,
      });
      expect(page2.conflicts.length).toBe(5);
      expect(page2.hasMore).toBe(false);
    });
  });

  describe("Statistics", () => {
    test("returns correct statistics", () => {
      // Create some conflicts
      registerReservation({
        id: "res-1",
        projectId: "project-1",
        requesterId: "agent-1",
        patterns: ["src/**/*.ts"],
        exclusive: true,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 3600000),
      });
      checkReservationConflicts("project-1", "agent-2", ["src/**/*.ts"], true);

      const stats = getConflictStats();

      expect(stats.activeCount).toBeGreaterThan(0);
      expect(stats.byType.reservation_overlap).toBeGreaterThan(0);
      expect(stats.bySeverity.warning).toBeGreaterThan(0);
    });

    test("tracks resolved conflicts in last 24h", () => {
      registerReservation({
        id: "res-1",
        projectId: "project-1",
        requesterId: "agent-1",
        patterns: ["src/**/*.ts"],
        exclusive: true,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 3600000),
      });
      const result = checkReservationConflicts(
        "project-1",
        "agent-2",
        ["src/**/*.ts"],
        true,
      );

      // Resolve the conflict
      resolveConflict(result.conflicts[0]!.id, {
        type: "manual",
        description: "Test",
      });

      const stats = getConflictStats();
      expect(stats.resolved24h).toBe(1);
    });
  });

  describe("Alert Configuration", () => {
    test("returns default configuration", () => {
      const config = getAlertConfig();

      expect(config.minSeverity).toBe("warning");
      expect(config.cooldownMs).toBe(60000);
      expect(config.escalationTimeoutMs).toBe(300000);
    });

    test("updates configuration", () => {
      const updated = updateAlertConfig({
        minSeverity: "error",
        cooldownMs: 30000,
      });

      expect(updated.minSeverity).toBe("error");
      expect(updated.cooldownMs).toBe(30000);
      expect(updated.escalationTimeoutMs).toBe(300000); // unchanged
    });
  });
});
