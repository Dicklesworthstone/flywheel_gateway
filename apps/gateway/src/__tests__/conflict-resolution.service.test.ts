import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { ConflictResolutionRequest } from "@flywheel/shared/types";
import { sqlite } from "../db";
import * as brService from "../services/br.service";
import * as cassService from "../services/cass.service";
import {
  clearConflictState,
  getConflict,
  recordAgentFileOperation,
  recordReservationConflict,
  resolveConflict,
} from "../services/conflict.service";
import {
  _evictResolutionCacheForTesting,
  clearResolutionState,
  getAuditRecords,
  getAutoResolutionCriteria,
  requestResolution,
  updateAutoResolutionCriteria,
} from "../services/conflict-resolution.service";
import {
  _clearAllReservations,
  createReservation,
  releaseReservation,
  renewReservation,
} from "../services/reservation.service";

const restoreSpies: Array<() => void> = [];

beforeEach(() => {
  _clearAllReservations();
  clearConflictState();
  clearResolutionState();
});

afterEach(() => {
  for (const restore of restoreSpies.splice(0)) restore();
  _clearAllReservations();
  clearConflictState();
  clearResolutionState();
});

async function createObservedConflict(
  projectId = "/workspace/resolution-project",
) {
  const created = await createReservation({
    projectId,
    agentId: "holder",
    patterns: ["src/**/*.ts"],
    mode: "exclusive",
    ttl: 120,
  });
  const failed = await createReservation({
    projectId,
    agentId: "requester",
    patterns: ["src/main.ts"],
    mode: "exclusive",
    ttl: 120,
  });
  expect(created.granted).toBe(true);
  expect(failed.granted).toBe(false);
  const observation = failed.conflicts[0]!;
  const request: ConflictResolutionRequest = {
    conflictId: observation.conflictId,
    projectId,
    requestingAgentId: "requester",
    holdingAgentId: "holder",
    contestedResources: [{ type: "file", path: "src/main.ts" }],
  };
  return { request, reservation: created.reservation!, observation };
}

describe("Conflict resolution evidence and provenance", () => {
  test("uses the exact live glob reservation for waiting and never invents historical evidence", async () => {
    const enabled = spyOn(cassService, "isCassEnabled").mockReturnValue(true);
    const search = spyOn(cassService, "searchSessions").mockResolvedValue({
      count: 1,
      total_matches: 1,
      limit: 20,
      offset: 0,
      query: "conflict resolution",
      hits: [
        {
          agent: "unrelated",
          source_path: "/other/session.jsonl",
          line_number: 3,
          content:
            "We discussed a possible resolution; no strategy outcome was recorded.",
        },
      ],
    });
    restoreSpies.push(
      () => enabled.mockRestore(),
      () => search.mockRestore(),
    );
    const { request, reservation } = await createObservedConflict();
    const result = await requestResolution(request);
    expect(result.success).toBe(true);
    const suggestion = result.suggestion!;
    expect(suggestion.recommendedStrategy.type).toBe("wait");
    expect(suggestion.estimatedResolutionTime).toBeGreaterThan(0);
    expect(suggestion.estimatedResolutionTime).toBeLessThanOrEqual(120_000);
    expect(
      suggestion.recommendedStrategy.expectedOutcome.successProbability,
    ).toBeNull();
    expect(suggestion.confidenceBreakdown.historicalMatch).toBe(0);
    expect(suggestion.confidenceBreakdown.progressCertainty).toBe(0);
    expect(suggestion.confidenceBreakdown.priorityDifferential).toBe(0);
    expect(suggestion.autoResolutionEligible).toBe(false);
    expect(suggestion.rationale).toContain("heuristic suitability");
    expect(suggestion.rationale).toContain(
      "Observed time until the reservation expires",
    );
    expect(suggestion.expiresAt.getTime()).toBeLessThanOrEqual(
      reservation.expiresAt.getTime(),
    );
    expect(getAuditRecords()[0]!.inputSources).toEqual({
      bvPriorityAvailable: false,
      checkpointProgressAvailable: false,
      cassHistoryRecords: 0,
      activeReservations: 1,
    });
    expect(getConflict(request.conflictId)!.resolvedAt).toBeUndefined();
  });

  test("rejects forged project, participants, roles and resources before returning cached advice", async () => {
    const { request } = await createObservedConflict();
    expect((await requestResolution(request)).success).toBe(true);
    const forged: ConflictResolutionRequest[] = [
      { ...request, projectId: "/other/project" },
      { ...request, requestingAgentId: "outsider" },
      { ...request, holdingAgentId: "outsider" },
      { ...request, requestingAgentId: "holder", holdingAgentId: "requester" },
      {
        ...request,
        contestedResources: [{ type: "file", path: "secrets.txt" }],
      },
      { ...request, contestedResources: [] },
      {
        ...request,
        contestedResources: [
          ...request.contestedResources,
          ...request.contestedResources,
        ],
      },
    ];
    for (const input of forged) {
      const result = await requestResolution(input);
      expect(result.success).toBe(false);
      expect(result.errorCode).toBe("CONFLICT_SCOPE_MISMATCH");
      expect(result.suggestion).toBeUndefined();
    }
    expect(getAuditRecords()).toHaveLength(1);
  });

  test("infers an omitted holder only from the recorded pair and invalidates advice on renewal", async () => {
    const { request, reservation } = await createObservedConflict();
    const { holdingAgentId: _holder, ...withoutHolder } = request;
    const first = (await requestResolution(withoutHolder)).suggestion!;
    expect(
      first.recommendedStrategy.expectedOutcome.agentImpact["holder"],
    ).toBe("none");
    expect(
      (await requestResolution(withoutHolder)).suggestion!.suggestionId,
    ).toBe(first.suggestionId);
    const renewed = await renewReservation({
      reservationId: reservation.id,
      agentId: "holder",
      additionalTtl: 60,
    });
    expect(renewed.renewed).toBe(true);
    const second = (await requestResolution(withoutHolder)).suggestion!;
    expect(second.suggestionId).not.toBe(first.suggestionId);
    expect(second.estimatedResolutionTime).toBeGreaterThan(
      first.estimatedResolutionTime!,
    );
    first.recommendedStrategy.expectedOutcome.agentImpact["forged"] = "none";
    expect(
      (await requestResolution(withoutHolder)).suggestion!.recommendedStrategy
        .expectedOutcome.agentImpact["forged"],
    ).toBeUndefined();
    const blocked = await createReservation({
      projectId: request.projectId,
      agentId: "another-requester",
      patterns: ["src/another.ts"],
      mode: "exclusive",
      ttl: 120,
    });
    expect(blocked.granted).toBe(false);
    expect(blocked.conflicts).toHaveLength(1);
    expect(blocked.conflicts[0]!.existingReservation.id).toBe(reservation.id);
  });

  test.each([
    "owner",
    "expiry",
  ] as const)("rejects cached advice after another gateway changes the lease %s", async (change) => {
    const { request, reservation } = await createObservedConflict();
    expect((await requestResolution(request)).success).toBe(true);
    if (change === "owner") {
      sqlite
        .query("UPDATE file_reservations SET agent_id = ? WHERE id = ?")
        .run("new-holder", reservation.id);
    } else {
      sqlite
        .query("UPDATE file_reservations SET expires_at = ? WHERE id = ?")
        .run(Date.now() - 1, reservation.id);
    }

    const result = await requestResolution(request);
    expect(result.success).toBe(false);
    expect(result.errorCode).toBe("CONFLICT_RESOLUTION_UNAVAILABLE");
    expect(result.suggestion).toBeUndefined();
    expect(getAuditRecords()).toHaveLength(1);
  });

  test("only includes overlapping paths from a multi-pattern reservation request", async () => {
    const projectId = "/workspace/multi-pattern-project";
    await createReservation({
      projectId,
      agentId: "holder",
      patterns: ["src/**/*.ts"],
      mode: "exclusive",
      ttl: 120,
    });
    const blocked = await createReservation({
      projectId,
      agentId: "requester",
      patterns: ["src/main.ts", "docs/readme.md"],
      mode: "exclusive",
      ttl: 120,
    });
    expect(blocked.granted).toBe(false);
    expect(blocked.conflicts).toHaveLength(1);
    const conflict = getConflict(blocked.conflicts[0]!.conflictId)!;
    expect(conflict.affectedResources).toEqual(["src/main.ts"]);
    const result = await requestResolution({
      conflictId: conflict.id,
      projectId,
      requestingAgentId: "requester",
      holdingAgentId: "holder",
      contestedResources: conflict.affectedResources.map((path) => ({
        type: "file",
        path,
      })),
    });
    expect(result.success).toBe(true);
    expect(result.suggestion!.recommendedStrategy.type).toBe("wait");
  });

  test("never substitutes a holder's unrelated reservation for the recorded lease", async () => {
    const { request, observation } = await createObservedConflict();
    await createReservation({
      projectId: request.projectId,
      agentId: "holder",
      patterns: ["docs/**"],
      mode: "exclusive",
      ttl: 3600,
    });
    const missing = {
      ...observation,
      conflictId: "missing-source-reservation",
      existingReservation: {
        ...observation.existingReservation,
        id: "no-such-lease",
      },
    };
    recordReservationConflict(missing, "requester");
    const result = await requestResolution({
      ...request,
      conflictId: missing.conflictId,
    });
    expect(result.success).toBe(false);
    expect(result.errorCode).toBe("CONFLICT_RESOLUTION_UNAVAILABLE");
    expect(getAuditRecords()).toHaveLength(0);
  });

  test("does not return cached suggestions after release or a final operator decision", async () => {
    const { request, reservation } = await createObservedConflict();
    expect((await requestResolution(request)).success).toBe(true);
    await releaseReservation({
      reservationId: reservation.id,
      agentId: "holder",
    });
    const afterRelease = await requestResolution(request);
    expect(afterRelease.success).toBe(false);
    expect(afterRelease.errorCode).toBe("CONFLICT_ALREADY_RESOLVED");

    const next = await createObservedConflict("/workspace/other-project");
    expect((await requestResolution(next.request)).success).toBe(true);
    resolveConflict(next.request.conflictId, {
      type: "manual",
      description: "Operator acknowledged coordination",
    });
    expect((await requestResolution(next.request)).errorCode).toBe(
      "CONFLICT_ALREADY_RESOLVED",
    );
    expect(getAuditRecords()).toHaveLength(2);
  });

  test("uses scoped, assigned active tasks for transfer advice and ignores unrelated tasks", async () => {
    const { request } = await createObservedConflict();
    const taskLookup = spyOn(brService, "getBrShow").mockImplementation(
      async (id) => [
        {
          id: String(id),
          title: "Observed task",
          status: "in_progress",
          assignee: id === "task-requester" ? "requester" : "holder",
          priority: id === "task-requester" ? 0 : 3,
        },
      ],
    );
    restoreSpies.push(() => taskLookup.mockRestore());
    const withTasks = {
      ...request,
      requestingBvId: "task-requester",
      holdingBvId: "task-holder",
    };
    const result = await requestResolution(withTasks);
    expect(result.success).toBe(true);
    expect(result.suggestion!.recommendedStrategy.type).toBe("transfer");
    expect(
      result.suggestion!.recommendedStrategy.prerequisites.some(
        (condition) => !condition.satisfied,
      ),
    ).toBe(true);
    expect(getAuditRecords()[0]!.inputSources.bvPriorityAvailable).toBe(true);
    for (const [, options] of taskLookup.mock.calls) {
      expect(options).toMatchObject({
        cwd: request.projectId,
        autoImport: false,
        autoFlush: false,
        noDb: true,
      });
    }

    taskLookup.mockImplementation(async (id) => [
      {
        id: String(id),
        title: "Someone else's task",
        status: "in_progress",
        assignee: "unrelated-agent",
        priority: 0,
      },
    ]);
    const unbound = await requestResolution(withTasks);
    expect(unbound.success).toBe(true);
    expect(unbound.suggestion!.suggestionId).not.toBe(
      result.suggestion!.suggestionId,
    );
    expect(unbound.suggestion!.recommendedStrategy.type).toBe("wait");
    expect(unbound.suggestion!.confidenceBreakdown.priorityDifferential).toBe(
      0,
    );
  });

  test("rechecks resolution after asynchronous evidence fetching", async () => {
    const { request } = await createObservedConflict();
    const taskLookup = spyOn(brService, "getBrShow").mockImplementation(
      async () => {
        resolveConflict(request.conflictId, {
          type: "manual",
          description: "Resolved during task lookup",
        });
        return [];
      },
    );
    restoreSpies.push(() => taskLookup.mockRestore());
    const result = await requestResolution({
      ...request,
      requestingBvId: "assigned-task",
    });
    expect(result.errorCode).toBe("CONFLICT_ALREADY_RESOLVED");
    expect(result.suggestion).toBeUndefined();
    expect(getAuditRecords()).toHaveLength(0);
  });

  test("returns unknown progress, probabilities and ETA for contention without a live lease", async () => {
    const config = {
      workingDirectory: "/workspace/project",
      workspaceId: "contention",
    };
    const record = (agentId: string) =>
      recordAgentFileOperation(config, {
        type: "file_write",
        agentId,
        path: "file.ts",
        operation: "write",
        success: true,
        timestamp: new Date(),
      });
    record("a");
    record("b");
    const conflict = record("c")[0]!;
    const result = await requestResolution({
      conflictId: conflict.id,
      projectId: conflict.projectId,
      requestingAgentId: "a",
      contestedResources: [
        { type: "file", path: conflict.affectedResources[0]! },
      ],
    });
    expect(result.success).toBe(true);
    expect(result.suggestion!.recommendedStrategy.type).toBe("escalate");
    expect(result.suggestion!.estimatedResolutionTime).toBeNull();
    expect(
      result.suggestion!.recommendedStrategy.expectedOutcome.successProbability,
    ).toBeNull();
    expect(
      Object.keys(
        result.suggestion!.recommendedStrategy.expectedOutcome.agentImpact,
      ),
    ).toEqual(["a", "b", "c"]);
    const params = result.suggestion!.recommendedStrategy.params;
    if (params.type !== "escalate")
      throw new Error("Expected escalation context");
    expect(params.contextPackage.involvedAgents).toEqual(
      ["a", "b", "c"].map((agentId) => ({
        agentId,
        currentTask: "unknown",
        progress: null,
        priority: "unknown",
      })),
    );
    expect(
      result.suggestion!.alternativeStrategies.some(
        (strategy) => strategy.type === "wait" || strategy.type === "transfer",
      ),
    ).toBe(false);
  });

  test("a single broad pattern is not presented as two verified resource partitions", async () => {
    const projectId = "/workspace/pattern-project";
    await createReservation({
      projectId,
      agentId: "holder",
      patterns: ["src/**"],
      mode: "exclusive",
    });
    const failed = await createReservation({
      projectId,
      agentId: "requester",
      patterns: ["src/**"],
      mode: "exclusive",
    });
    const result = await requestResolution({
      conflictId: failed.conflicts[0]!.conflictId,
      projectId,
      requestingAgentId: "requester",
      contestedResources: [{ type: "directory", path: "src/**" }],
      preferredStrategies: ["split"],
    });
    expect(result.success).toBe(true);
    expect(
      [
        result.suggestion!.recommendedStrategy,
        ...result.suggestion!.alternativeStrategies,
      ].some((strategy) => strategy.type === "split"),
    ).toBe(false);
  });

  test("audit and configuration survive eviction and remain scoped while advice stays advisory", async () => {
    const first = await createObservedConflict("project-a");
    const second = await createObservedConflict("project-b");
    updateAutoResolutionCriteria({
      minConfidence: 0,
      requireBothAgentsEnabled: false,
      disabledForCritical: false,
    });
    expect(
      (await requestResolution(first.request)).suggestion!
        .autoResolutionEligible,
    ).toBe(false);
    expect((await requestResolution(second.request)).success).toBe(true);
    _evictResolutionCacheForTesting();
    expect(getAutoResolutionCriteria().minConfidence).toBe(0);
    expect(
      getAuditRecords(100, "project-a").map((record) => record.conflictId),
    ).toEqual([first.request.conflictId]);
    expect(
      getAuditRecords(100, "project-b").map((record) => record.conflictId),
    ).toEqual([second.request.conflictId]);
    expect(getAuditRecords(100, "project-a")[0]!.timestamp).toBeInstanceOf(
      Date,
    );
    expect(
      getAuditRecords().every(
        (record) =>
          !record.autoResolved && record.appliedStrategy === undefined,
      ),
    ).toBe(true);
  });

  test("audit persistence failure cannot leave successful cached advice", async () => {
    const { request } = await createObservedConflict("reject-audit-project");
    sqlite.exec(`CREATE TEMP TRIGGER IF NOT EXISTS reject_resolution_audit_test
      BEFORE INSERT ON gateway_kv_store
      WHEN NEW.namespace = 'coordination_resolution_audit'
        AND json_extract(NEW.value_json, '$.projectId') = 'reject-audit-project'
      BEGIN SELECT RAISE(ABORT, 'audit storage unavailable'); END`);
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await requestResolution(request);
      expect(result.success).toBe(false);
      expect(result.errorCode).toBe("CONFLICT_RESOLUTION_UNAVAILABLE");
      expect(result.suggestion).toBeUndefined();
    }
    expect(getAuditRecords()).toHaveLength(0);
  });
});
