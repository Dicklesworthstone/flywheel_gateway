/**
 * Unit tests for the Handoff Service.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type {
  HandoffContext,
  HandoffReason,
  HandoffUrgency,
  ResourceManifest,
  TaskPhase,
} from "@flywheel/shared/types";
import { agents, db, sqlite } from "../db";
import { handoffs } from "../routes/handoffs";
import { createCheckpoint, getCheckpoint } from "../services/checkpoint";
import {
  _clearAllHandoffs,
  _getHandoffStore,
  acceptHandoff,
  cancelHandoff,
  completeHandoff,
  failHandoff,
  getHandoff,
  getHandoffStats,
  initiateHandoff,
  listBroadcastHandoffs,
  listHandoffsForSource,
  listHandoffsForTarget,
  rejectHandoff,
} from "../services/handoff.service";
import {
  buildResourceManifest,
  transferResources,
} from "../services/handoff-transfer.service";
import {
  _clearAllReservations,
  _evictReservationCacheForTesting,
  createReservation,
  getReservation,
} from "../services/reservation.service";

// ============================================================================
// Test Helpers
// ============================================================================

function createMockContext(
  overrides?: Partial<HandoffContext>,
): HandoffContext {
  return {
    taskDescription: "Test task description",
    currentPhase: "implementing" as TaskPhase,
    progressPercentage: 50,
    startedAt: new Date(),

    filesModified: [
      {
        path: "src/test.ts",
        originalHash: "abc123",
        currentHash: "def456",
        changeDescription: "Added test function",
      },
    ],
    filesCreated: ["src/new-file.ts"],
    filesDeleted: [],
    uncommittedChanges: [
      {
        path: "src/test.ts",
        diff: "+const test = () => {}",
        reason: "Adding test function",
      },
    ],

    decisionsMade: [
      {
        timestamp: new Date(),
        decision: "Use TypeScript",
        reasoning: "Type safety",
        alternatives: ["JavaScript"],
        outcome: "Better DX",
      },
    ],

    conversationSummary: "Working on implementing tests",
    keyPoints: ["Unit tests needed", "Integration tests important"],
    userRequirements: ["Full test coverage"],
    constraints: ["Must use bun:test"],

    workingMemory: { currentFile: "test.ts" },
    hypotheses: [
      {
        hypothesis: "Tests will pass",
        confidence: 0.8,
        evidence: ["All assertions correct"],
      },
    ],
    todoItems: [
      {
        task: "Write more tests",
        priority: 1,
        status: "pending",
      },
    ],

    environmentSnapshot: {
      workingDirectory: "/test",
      gitBranch: "main",
      gitCommit: "abc123",
      uncommittedFiles: ["src/test.ts"],
      envVars: { NODE_ENV: "test" },
    },
    ...overrides,
  };
}

function createMockResourceManifest(): ResourceManifest {
  return {
    fileReservations: [],
    checkpoints: [],
    pendingMessages: [],
    activeSubscriptions: [],
  };
}

/** State-machine fixture; real driver delivery is covered by the SDK integration suite. */
function seedVerifiedDelivery(handoffId: string): void {
  const record = getHandoff(handoffId)!;
  record.deliveryReceipt = {
    handoffId,
    sourceAgentId: record.request.sourceAgentId,
    targetAgentId: record.acknowledgment!.receivingAgentId,
    status: "verified",
    contextDigest: "a".repeat(64),
    safetyCheckpointId: "verified-test-checkpoint",
    deliveredAt: new Date().toISOString(),
    sourcePaused: true,
    targetPaused: true,
  };
}

// ============================================================================
// Tests
// ============================================================================

describe("Handoff Service", () => {
  beforeEach(() => {
    _clearAllHandoffs();
  });

  afterEach(() => {
    _clearAllHandoffs();
  });

  describe("initiateHandoff", () => {
    test("should create a handoff with valid parameters", async () => {
      const result = await initiateHandoff({
        sourceAgentId: "agent-1",
        targetAgentId: "agent-2",
        projectId: "project-1",
        beadId: "bead-123",
        reason: "session_limit" as HandoffReason,
        urgency: "normal" as HandoffUrgency,
        context: createMockContext(),
        resourceManifest: createMockResourceManifest(),
      });

      expect(result.success).toBe(true);
      expect(result.handoffId).toBeDefined();
      expect(result.phase).toBe("pending");
      expect(result.expiresAt).toBeInstanceOf(Date);
    });

    test("should create a broadcast handoff with null targetAgentId", async () => {
      const result = await initiateHandoff({
        sourceAgentId: "agent-1",
        targetAgentId: null,
        projectId: "project-1",
        reason: "load_balancing" as HandoffReason,
        context: createMockContext(),
        resourceManifest: createMockResourceManifest(),
      });

      expect(result.success).toBe(true);
      expect(result.handoffId).toBeDefined();

      const broadcasts = listBroadcastHandoffs("project-1");
      expect(broadcasts.length).toBe(1);
      expect(broadcasts[0]?.request.targetAgentId).toBeNull();
    });

    test("should fail when source agent has too many pending handoffs", async () => {
      // Create 5 handoffs (max allowed)
      for (let i = 0; i < 5; i++) {
        await initiateHandoff({
          sourceAgentId: "busy-agent",
          targetAgentId: `target-${i}`,
          projectId: "project-1",
          reason: "session_limit" as HandoffReason,
          context: createMockContext(),
          resourceManifest: createMockResourceManifest(),
        });
      }

      // 6th should fail
      const result = await initiateHandoff({
        sourceAgentId: "busy-agent",
        targetAgentId: "target-6",
        projectId: "project-1",
        reason: "session_limit" as HandoffReason,
        context: createMockContext(),
        resourceManifest: createMockResourceManifest(),
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain("Maximum pending handoffs");
    });

    test("should use default preferences when not provided", async () => {
      const result = await initiateHandoff({
        sourceAgentId: "agent-1",
        targetAgentId: "agent-2",
        projectId: "project-1",
        reason: "session_limit" as HandoffReason,
        context: createMockContext(),
        resourceManifest: createMockResourceManifest(),
      });

      expect(result.handoffId).toBeDefined();
      const handoff = getHandoff(result.handoffId as string);
      expect(handoff).not.toBeNull();
      expect(handoff?.request.preferences.requireAcknowledgment).toBe(true);
      expect(handoff?.request.preferences.fallbackBehavior).toBe("escalate");
    });

    test("should use provided urgency", async () => {
      const result = await initiateHandoff({
        sourceAgentId: "agent-1",
        targetAgentId: "agent-2",
        projectId: "project-1",
        reason: "session_limit" as HandoffReason,
        urgency: "critical" as HandoffUrgency,
        context: createMockContext(),
        resourceManifest: createMockResourceManifest(),
      });

      expect(result.handoffId).toBeDefined();
      const handoff = getHandoff(result.handoffId as string);
      expect(handoff?.request.urgency).toBe("critical");
    });
  });

  describe("acceptHandoff", () => {
    test("should accept a pending handoff", async () => {
      const initResult = await initiateHandoff({
        sourceAgentId: "agent-1",
        targetAgentId: "agent-2",
        projectId: "project-1",
        reason: "session_limit" as HandoffReason,
        context: createMockContext(),
        resourceManifest: createMockResourceManifest(),
      });

      expect(initResult.handoffId).toBeDefined();
      const handoffId = initResult.handoffId as string;

      const acceptResult = await acceptHandoff({
        handoffId,
        receivingAgentId: "agent-2",
        receiverNotes: "Ready to take over",
      });

      expect(acceptResult.success).toBe(true);
      expect(acceptResult.phase).toBe("transfer");

      const handoff = getHandoff(handoffId);
      expect(handoff?.acknowledgment).toBeDefined();
      expect(handoff?.acknowledgment?.status).toBe("accepted");
      expect(handoff?.acknowledgment?.receiverNotes).toBe("Ready to take over");
    });

    test("should fail when handoff is not in pending phase", async () => {
      const initResult = await initiateHandoff({
        sourceAgentId: "agent-1",
        targetAgentId: "agent-2",
        projectId: "project-1",
        reason: "session_limit" as HandoffReason,
        context: createMockContext(),
        resourceManifest: createMockResourceManifest(),
      });

      expect(initResult.handoffId).toBeDefined();
      const handoffId = initResult.handoffId as string;

      // Accept once
      await acceptHandoff({
        handoffId,
        receivingAgentId: "agent-2",
      });

      // Try to accept again
      const secondAccept = await acceptHandoff({
        handoffId,
        receivingAgentId: "agent-3",
      });

      expect(secondAccept.success).toBe(false);
      expect(secondAccept.error).toContain("Cannot accept handoff in");
    });

    test("should fail when wrong agent tries to accept targeted handoff", async () => {
      const initResult = await initiateHandoff({
        sourceAgentId: "agent-1",
        targetAgentId: "agent-2", // Specific target
        projectId: "project-1",
        reason: "session_limit" as HandoffReason,
        context: createMockContext(),
        resourceManifest: createMockResourceManifest(),
      });

      expect(initResult.handoffId).toBeDefined();
      const acceptResult = await acceptHandoff({
        handoffId: initResult.handoffId as string,
        receivingAgentId: "agent-3", // Wrong agent
      });

      expect(acceptResult.success).toBe(false);
      expect(acceptResult.error).toContain("not the intended target");
    });

    test("should allow any agent to accept broadcast handoff", async () => {
      const initResult = await initiateHandoff({
        sourceAgentId: "agent-1",
        targetAgentId: null, // Broadcast
        projectId: "project-1",
        reason: "load_balancing" as HandoffReason,
        context: createMockContext(),
        resourceManifest: createMockResourceManifest(),
      });

      expect(initResult.handoffId).toBeDefined();
      const acceptResult = await acceptHandoff({
        handoffId: initResult.handoffId as string,
        receivingAgentId: "any-agent",
      });

      expect(acceptResult.success).toBe(true);
    });

    test("should fail for non-existent handoff", async () => {
      const result = await acceptHandoff({
        handoffId: "non-existent",
        receivingAgentId: "agent-2",
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain("not found");
    });
  });

  describe("rejectHandoff", () => {
    test("should reject a pending handoff", async () => {
      const initResult = await initiateHandoff({
        sourceAgentId: "agent-1",
        targetAgentId: "agent-2",
        projectId: "project-1",
        reason: "session_limit" as HandoffReason,
        context: createMockContext(),
        resourceManifest: createMockResourceManifest(),
      });

      expect(initResult.handoffId).toBeDefined();
      const handoffId = initResult.handoffId as string;

      const rejectResult = await rejectHandoff({
        handoffId,
        receivingAgentId: "agent-2",
        reason: "Busy with other work",
        suggestedAlternative: "agent-3",
      });

      expect(rejectResult.success).toBe(true);
      expect(rejectResult.phase).toBe("rejected");

      const handoff = getHandoff(handoffId);
      expect(handoff?.acknowledgment?.status).toBe("rejected");
      expect(handoff?.acknowledgment?.rejectionReason).toBe(
        "Busy with other work",
      );
      expect(handoff?.acknowledgment?.suggestedAlternative).toBe("agent-3");
    });

    test("should fail when not in pending phase", async () => {
      const initResult = await initiateHandoff({
        sourceAgentId: "agent-1",
        targetAgentId: "agent-2",
        projectId: "project-1",
        reason: "session_limit" as HandoffReason,
        context: createMockContext(),
        resourceManifest: createMockResourceManifest(),
      });

      expect(initResult.handoffId).toBeDefined();
      const handoffId = initResult.handoffId as string;

      // Accept first
      await acceptHandoff({
        handoffId,
        receivingAgentId: "agent-2",
      });

      // Then try to reject
      const rejectResult = await rejectHandoff({
        handoffId,
        receivingAgentId: "agent-2",
        reason: "Changed my mind",
      });

      expect(rejectResult.success).toBe(false);
      expect(rejectResult.error).toContain("Cannot reject handoff in");
    });
  });

  describe("cancelHandoff", () => {
    test("should cancel a handoff by source agent", async () => {
      const initResult = await initiateHandoff({
        sourceAgentId: "agent-1",
        targetAgentId: "agent-2",
        projectId: "project-1",
        reason: "session_limit" as HandoffReason,
        context: createMockContext(),
        resourceManifest: createMockResourceManifest(),
      });

      expect(initResult.handoffId).toBeDefined();
      const handoffId = initResult.handoffId as string;

      const cancelResult = await cancelHandoff({
        handoffId,
        agentId: "agent-1",
        reason: "No longer needed",
      });

      expect(cancelResult.success).toBe(true);
      expect(cancelResult.phase).toBe("cancelled");

      const handoff = getHandoff(handoffId);
      expect(handoff?.completedAt).toBeDefined();
    });

    test("should fail when non-source agent tries to cancel", async () => {
      const initResult = await initiateHandoff({
        sourceAgentId: "agent-1",
        targetAgentId: "agent-2",
        projectId: "project-1",
        reason: "session_limit" as HandoffReason,
        context: createMockContext(),
        resourceManifest: createMockResourceManifest(),
      });

      expect(initResult.handoffId).toBeDefined();
      const cancelResult = await cancelHandoff({
        handoffId: initResult.handoffId as string,
        agentId: "agent-2", // Not the source
        reason: "Want to cancel",
      });

      expect(cancelResult.success).toBe(false);
      expect(cancelResult.error).toContain("Only source agent can cancel");
    });

    test("should fail when handoff is already completed", async () => {
      const initResult = await initiateHandoff({
        sourceAgentId: "agent-1",
        targetAgentId: "agent-2",
        projectId: "project-1",
        reason: "session_limit" as HandoffReason,
        context: createMockContext(),
        resourceManifest: createMockResourceManifest(),
      });

      expect(initResult.handoffId).toBeDefined();
      const handoffId = initResult.handoffId as string;

      // Accept and complete
      await acceptHandoff({
        handoffId,
        receivingAgentId: "agent-2",
      });
      seedVerifiedDelivery(handoffId);
      await completeHandoff({
        handoffId,
        transferSummary: {
          filesModified: 1,
          reservationsTransferred: 0,
          checkpointsTransferred: 0,
          messagesForwarded: 0,
        },
      });

      // Try to cancel
      const cancelResult = await cancelHandoff({
        handoffId,
        agentId: "agent-1",
        reason: "Too late",
      });

      expect(cancelResult.success).toBe(false);
      expect(cancelResult.error).toContain("Cannot cancel handoff in");
    });
  });

  describe("completeHandoff", () => {
    test("a concurrent durable cancellation cannot be reported as completed", async () => {
      const initiated = await initiateHandoff({
        sourceAgentId: "agent-1",
        targetAgentId: "agent-2",
        projectId: "project-1",
        reason: "user_requested",
        context: createMockContext(),
        resourceManifest: createMockResourceManifest(),
      });
      const handoffId = initiated.handoffId!;
      await acceptHandoff({ handoffId, receivingAgentId: "agent-2" });
      seedVerifiedDelivery(handoffId);
      const cancelled = structuredClone(getHandoff(handoffId)!);
      cancelled.phase = "cancelled";
      cancelled.completedAt = new Date();
      const now = Date.now();
      let cancelledAtBoundary = false;
      // Inject another gateway's committed cancellation at the expiry check,
      // after completion has read its initial transfer-phase snapshot.
      const clock = spyOn(Date, "now").mockImplementation(() => {
        if (!cancelledAtBoundary) {
          cancelledAtBoundary = true;
          sqlite
            .query(
              "UPDATE handoff_records SET phase = 'cancelled', record_json = ?, revision = revision + 1 WHERE id = ?",
            )
            .run(JSON.stringify(cancelled), handoffId);
        }
        return now;
      });
      try {
        const result = await completeHandoff({
          handoffId,
          transferSummary: {
            filesModified: 1,
            reservationsTransferred: 0,
            checkpointsTransferred: 0,
            messagesForwarded: 0,
          },
        });
        expect(cancelledAtBoundary).toBe(true);
        expect(result.success).toBe(false);
        expect(getHandoff(handoffId)?.phase).toBe("cancelled");
        expect(
          getHandoff(handoffId)?.auditTrail.map((entry) => entry.event),
        ).not.toContain("handoff_completed");
      } finally {
        clock.mockRestore();
      }
    });

    test("a failed SQLite completion write leaves GET at the last durable phase", async () => {
      const initiated = await initiateHandoff({
        sourceAgentId: "agent-1",
        targetAgentId: "agent-2",
        projectId: "project-1",
        reason: "user_requested",
        context: createMockContext(),
        resourceManifest: createMockResourceManifest(),
      });
      const handoffId = initiated.handoffId!;
      await acceptHandoff({ handoffId, receivingAgentId: "agent-2" });
      seedVerifiedDelivery(handoffId);
      // Connection-local fault injection, scoped to this generated handoff ID.
      sqlite.exec(`CREATE TEMP TRIGGER reject_completion_${handoffId}
        BEFORE UPDATE OF phase ON handoff_records
        WHEN NEW.id = '${handoffId}' AND NEW.phase = 'complete'
        BEGIN SELECT RAISE(FAIL, 'Simulated handoff storage failure'); END;`);
      await expect(
        completeHandoff({
          handoffId,
          transferSummary: {
            filesModified: 1,
            reservationsTransferred: 0,
            checkpointsTransferred: 0,
            messagesForwarded: 0,
          },
        }),
      ).rejects.toThrow("Simulated handoff storage failure");
      expect(getHandoff(handoffId)?.phase).toBe("transfer");
      const response = await handoffs.request(`/${handoffId}`);
      expect(response.status).toBe(200);
      expect((await response.json()).data.phase).toBe("transfer");
      expect(
        (
          sqlite
            .query("SELECT phase FROM handoff_records WHERE id = ?")
            .get(handoffId) as { phase: string }
        ).phase,
      ).toBe("transfer");
    });

    test("requires verified context before completing a handoff in transfer phase", async () => {
      const initResult = await initiateHandoff({
        sourceAgentId: "agent-1",
        targetAgentId: "agent-2",
        projectId: "project-1",
        reason: "session_limit" as HandoffReason,
        context: createMockContext(),
        resourceManifest: createMockResourceManifest(),
      });

      expect(initResult.handoffId).toBeDefined();
      const handoffId = initResult.handoffId as string;

      await acceptHandoff({
        handoffId,
        receivingAgentId: "agent-2",
      });

      const withoutDelivery = await completeHandoff({
        handoffId,
        transferSummary: {
          filesModified: 5,
          reservationsTransferred: 2,
          checkpointsTransferred: 1,
          messagesForwarded: 3,
        },
      });
      expect(withoutDelivery.success).toBe(false);
      expect(withoutDelivery.error).toContain(
        "verified context delivery receipt",
      );
      expect(getHandoff(handoffId)?.phase).toBe("transfer");
      seedVerifiedDelivery(handoffId);
      const completeResult = await completeHandoff({
        handoffId,
        transferSummary: {
          filesModified: 5,
          reservationsTransferred: 2,
          checkpointsTransferred: 1,
          messagesForwarded: 3,
        },
      });

      expect(completeResult.success).toBe(true);
      expect(completeResult.newOwnerAgentId).toBe("agent-2");
      expect(completeResult.transferSummary.filesModified).toBe(5);

      const handoff = getHandoff(handoffId);
      expect(handoff?.phase).toBe("complete");
      expect(handoff?.completedAt).toBeDefined();
    });

    test("should fail when not in transfer phase", async () => {
      const initResult = await initiateHandoff({
        sourceAgentId: "agent-1",
        targetAgentId: "agent-2",
        projectId: "project-1",
        reason: "session_limit" as HandoffReason,
        context: createMockContext(),
        resourceManifest: createMockResourceManifest(),
      });

      expect(initResult.handoffId).toBeDefined();

      // Try to complete without accepting
      const completeResult = await completeHandoff({
        handoffId: initResult.handoffId as string,
        transferSummary: {
          filesModified: 0,
          reservationsTransferred: 0,
          checkpointsTransferred: 0,
          messagesForwarded: 0,
        },
      });

      expect(completeResult.success).toBe(false);
      expect(completeResult.error).toContain("Cannot complete handoff in");
    });
  });

  describe("failHandoff", () => {
    test("should mark handoff as failed", async () => {
      const initResult = await initiateHandoff({
        sourceAgentId: "agent-1",
        targetAgentId: "agent-2",
        projectId: "project-1",
        reason: "session_limit" as HandoffReason,
        context: createMockContext(),
        resourceManifest: createMockResourceManifest(),
      });

      expect(initResult.handoffId).toBeDefined();
      const handoffId = initResult.handoffId as string;

      await acceptHandoff({
        handoffId,
        receivingAgentId: "agent-2",
      });

      const failResult = await failHandoff({
        handoffId,
        errorCode: "TRANSFER_FAILED",
        errorMessage: "Network error during transfer",
        recoverable: true,
      });

      expect(failResult.success).toBe(true);
      expect(failResult.phase).toBe("failed");

      const handoff = getHandoff(handoffId);
      expect(handoff?.error).toBeDefined();
      expect(handoff?.error?.code).toBe("TRANSFER_FAILED");
      expect(handoff?.error?.recoverable).toBe(true);
    });
  });

  describe("listing handoffs", () => {
    test("broadcast discovery includes durable requests outside the current gateway cache", async () => {
      const created = await initiateHandoff({
        sourceAgentId: "external-source",
        targetAgentId: null,
        projectId: "project-1",
        reason: "load_balancing",
        context: createMockContext(),
        resourceManifest: createMockResourceManifest(),
      });
      const handoffId = created.handoffId!;
      _getHandoffStore().delete(handoffId);
      expect(listBroadcastHandoffs("another-project")).toHaveLength(0);
      expect(
        listBroadcastHandoffs("project-1").map((record) => record.id),
      ).toEqual([handoffId]);
      expect(getHandoff(handoffId)?.request.expiresAt).toBeInstanceOf(Date);
    });

    test("should list handoffs for source agent", async () => {
      await initiateHandoff({
        sourceAgentId: "agent-1",
        targetAgentId: "agent-2",
        projectId: "project-1",
        reason: "session_limit" as HandoffReason,
        context: createMockContext(),
        resourceManifest: createMockResourceManifest(),
      });

      await initiateHandoff({
        sourceAgentId: "agent-1",
        targetAgentId: "agent-3",
        projectId: "project-1",
        reason: "load_balancing" as HandoffReason,
        context: createMockContext(),
        resourceManifest: createMockResourceManifest(),
      });

      const handoffs = listHandoffsForSource("agent-1");
      expect(handoffs.length).toBe(2);
    });

    test("should list handoffs for target agent", async () => {
      await initiateHandoff({
        sourceAgentId: "agent-1",
        targetAgentId: "agent-2",
        projectId: "project-1",
        reason: "session_limit" as HandoffReason,
        context: createMockContext(),
        resourceManifest: createMockResourceManifest(),
      });

      await initiateHandoff({
        sourceAgentId: "agent-3",
        targetAgentId: "agent-2",
        projectId: "project-1",
        reason: "load_balancing" as HandoffReason,
        context: createMockContext(),
        resourceManifest: createMockResourceManifest(),
      });

      const handoffs = listHandoffsForTarget("agent-2");
      expect(handoffs.length).toBe(2);
    });

    test("should filter handoffs by phase", async () => {
      const initResult = await initiateHandoff({
        sourceAgentId: "agent-1",
        targetAgentId: "agent-2",
        projectId: "project-1",
        reason: "session_limit" as HandoffReason,
        context: createMockContext(),
        resourceManifest: createMockResourceManifest(),
      });

      await initiateHandoff({
        sourceAgentId: "agent-1",
        targetAgentId: "agent-3",
        projectId: "project-1",
        reason: "load_balancing" as HandoffReason,
        context: createMockContext(),
        resourceManifest: createMockResourceManifest(),
      });

      expect(initResult.handoffId).toBeDefined();

      // Accept one to change its phase
      await acceptHandoff({
        handoffId: initResult.handoffId as string,
        receivingAgentId: "agent-2",
      });

      const pendingHandoffs = listHandoffsForSource("agent-1", {
        phase: "pending",
      });
      expect(pendingHandoffs.length).toBe(1);

      const transferHandoffs = listHandoffsForSource("agent-1", {
        phase: "transfer",
      });
      expect(transferHandoffs.length).toBe(1);
    });

    test("should respect limit parameter", async () => {
      for (let i = 0; i < 5; i++) {
        await initiateHandoff({
          sourceAgentId: "agent-1",
          targetAgentId: `agent-${i + 2}`,
          projectId: "project-1",
          reason: "session_limit" as HandoffReason,
          context: createMockContext(),
          resourceManifest: createMockResourceManifest(),
        });
      }

      const handoffs = listHandoffsForSource("agent-1", { limit: 3 });
      expect(handoffs.length).toBe(3);
    });
  });

  describe("getHandoffStats", () => {
    test("should track statistics correctly", async () => {
      // Create and complete one handoff
      const initResult1 = await initiateHandoff({
        sourceAgentId: "agent-1",
        targetAgentId: "agent-2",
        projectId: "project-1",
        reason: "session_limit" as HandoffReason,
        urgency: "high" as HandoffUrgency,
        context: createMockContext(),
        resourceManifest: createMockResourceManifest(),
      });

      expect(initResult1.handoffId).toBeDefined();
      const handoffId1 = initResult1.handoffId as string;

      await acceptHandoff({
        handoffId: handoffId1,
        receivingAgentId: "agent-2",
      });

      seedVerifiedDelivery(handoffId1);
      await completeHandoff({
        handoffId: handoffId1,
        transferSummary: {
          filesModified: 1,
          reservationsTransferred: 0,
          checkpointsTransferred: 0,
          messagesForwarded: 0,
        },
      });

      // Create and fail one handoff
      const initResult2 = await initiateHandoff({
        sourceAgentId: "agent-1",
        targetAgentId: "agent-3",
        projectId: "project-1",
        reason: "load_balancing" as HandoffReason,
        urgency: "normal" as HandoffUrgency,
        context: createMockContext(),
        resourceManifest: createMockResourceManifest(),
      });

      expect(initResult2.handoffId).toBeDefined();
      const handoffId2 = initResult2.handoffId as string;

      await acceptHandoff({
        handoffId: handoffId2,
        receivingAgentId: "agent-3",
      });

      await failHandoff({
        handoffId: handoffId2,
        errorCode: "TEST_ERROR",
        errorMessage: "Test failure",
        recoverable: false,
      });

      const stats = getHandoffStats();
      expect(stats.totalHandoffs).toBe(2);
      expect(stats.completedHandoffs).toBe(1);
      expect(stats.failedHandoffs).toBe(1);
      expect(stats.byReason.session_limit).toBe(1);
      expect(stats.byReason.load_balancing).toBe(1);
      expect(stats.byUrgency.high).toBe(1);
      expect(stats.byUrgency.normal).toBe(1);
    });
  });

  describe("audit trail", () => {
    test("should record audit entries for all state changes", async () => {
      const initResult = await initiateHandoff({
        sourceAgentId: "agent-1",
        targetAgentId: "agent-2",
        projectId: "project-1",
        reason: "session_limit" as HandoffReason,
        context: createMockContext(),
        resourceManifest: createMockResourceManifest(),
      });

      expect(initResult.handoffId).toBeDefined();
      const handoffId = initResult.handoffId as string;

      await acceptHandoff({
        handoffId,
        receivingAgentId: "agent-2",
      });

      seedVerifiedDelivery(handoffId);
      await completeHandoff({
        handoffId,
        transferSummary: {
          filesModified: 1,
          reservationsTransferred: 0,
          checkpointsTransferred: 0,
          messagesForwarded: 0,
        },
      });

      const handoff = getHandoff(handoffId);
      expect(handoff?.auditTrail.length).toBeGreaterThanOrEqual(4);

      const events = handoff?.auditTrail.map((e) => e.event);
      expect(events).toContain("handoff_initiated");
      expect(events).toContain("phase_transition");
      expect(events).toContain("handoff_accepted");
      expect(events).toContain("handoff_completed");
    });
  });
});

describe("Handoff resource transfer integration", () => {
  beforeEach(() => {
    _clearAllHandoffs();
    _clearAllReservations();
  });
  afterEach(() => {
    _clearAllHandoffs();
    _clearAllReservations();
  });

  async function prepareHandoff(
    manifest: ResourceManifest,
    source = "source",
    target = "receiver",
    allowPartialTransfer = false,
  ) {
    const initiated = await initiateHandoff({
      sourceAgentId: source,
      targetAgentId: target,
      projectId: "project-1",
      reason: "session_limit",
      context: createMockContext(),
      resourceManifest: manifest,
      preferences: { allowPartialTransfer },
    });
    expect(initiated.success).toBe(true);
    expect(
      (
        await acceptHandoff({
          handoffId: initiated.handoffId!,
          receivingAgentId: target,
        })
      ).success,
    ).toBe(true);
    return getHandoff(initiated.handoffId!)!;
  }

  async function reserve(source = "source", pattern = "src/**") {
    const result = await createReservation({
      projectId: "project-1",
      agentId: source,
      patterns: [pattern],
      mode: "exclusive",
      ttl: 300,
      reason: "Handoff work",
    });
    expect(result.granted).toBe(true);
    return result.reservation!;
  }

  test("includes every reservation beyond the first page", async () => {
    const expected: string[] = [];
    for (let i = 0; i < 130; i++) {
      expected.push((await reserve("source", `src/file-${i}.ts`)).id);
    }
    const manifest = await buildResourceManifest("project-1", "source");
    expect(
      manifest.fileReservations.map((item) => item.reservationId).sort(),
    ).toEqual(expected.sort());
    const handoff = await prepareHandoff(manifest);
    expect(await transferResources(handoff)).toMatchObject({
      success: true,
      transferredResources: 130,
      failedResources: [],
    });
    for (const id of expected)
      expect((await getReservation(id))?.agentId).toBe("receiver");
  });

  test("keeps the entire reservation group when one requested lease is missing", async () => {
    const reservation = structuredClone(await reserve());
    const manifest = await buildResourceManifest("project-1", "source");
    manifest.fileReservations.push({
      reservationId: "missing",
      patterns: ["other.ts"],
      mode: "exclusive",
      expiresAt: new Date(Date.now() + 60_000),
    });
    const handoff = await prepareHandoff(manifest);
    const result = await transferResources(handoff);
    expect(result.success).toBe(false);
    expect(result.transferredResources).toBe(0);
    expect(result.failedResources).toEqual([reservation.id, "missing"]);
    expect(handoff.transferProgress?.transferredResources).toBe(0);
    _evictReservationCacheForTesting();
    expect(await getReservation(reservation.id)).toEqual(reservation);
  });

  test("rolls back reservations and checkpoint ownership together", async () => {
    const source = `handoff-source-${crypto.randomUUID()}`;
    const target = `handoff-target-${crypto.randomUUID()}`;
    for (const id of [source, target]) {
      await db.insert(agents).values({
        id,
        repoUrl: "/test",
        task: "handoff",
        status: "idle",
        model: "test-model",
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    }
    const reservation = structuredClone(await reserve(source));
    const overlapping = structuredClone(await reserve(source, "src/api.ts"));
    const checkpoint = await createCheckpoint(source, {
      conversationHistory: [{ role: "user", content: "Finish the API" }],
      toolState: { files: ["src/api.ts"] },
      tokenUsage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
    });
    const manifest = await buildResourceManifest("project-1", source);
    expect(manifest.checkpoints.map((item) => item.checkpointId)).toContain(
      checkpoint.id,
    );
    manifest.checkpoints.push({
      checkpointId: "missing-checkpoint",
      description: "Missing",
      createdAt: new Date(),
    });
    const handoff = await prepareHandoff(manifest, source, target);
    const result = await transferResources(handoff);
    expect(result.success).toBe(false);
    expect(result.transferredResources).toBe(0);
    expect(result.failedResources).toEqual(["missing-checkpoint"]);
    expect((await getCheckpoint(checkpoint.id))?.agentId).toBe(source);
    expect(await getReservation(reservation.id)).toEqual(reservation);
    expect(await getReservation(overlapping.id)).toEqual(overlapping);
  });

  test("rollback does not overwrite a newer owner and reports unrecovered transfers", async () => {
    const first = await reserve("source", "src/first.ts");
    const second = await reserve("source", "src/second.ts");
    const manifest = await buildResourceManifest("project-1", "source");
    manifest.checkpoints.push({
      checkpointId: "missing-checkpoint",
      description: "Missing",
      createdAt: new Date(),
    });
    const handoff = await prepareHandoff(manifest);
    const result = await transferResources(handoff, {
      onProgress: ({ phase }) => {
        if (phase === "reservations") {
          sqlite
            .query("UPDATE file_reservations SET agent_id = ? WHERE id = ?")
            .run("new-owner", second.id);
        }
      },
    });
    expect(result.success).toBe(false);
    expect(result.transferredResources).toBe(2);
    expect(result.error).toContain("rollback failed");
    expect(result.failedResources).toContain(first.id);
    expect(result.failedResources).toContain(second.id);
    _evictReservationCacheForTesting();
    expect((await getReservation(first.id))?.agentId).toBe("receiver");
    expect((await getReservation(second.id))?.agentId).toBe("new-owner");
  });

  test("rejects unsupported message and subscription transfers before moving reservations", async () => {
    const reservation = await reserve();
    const manifest = await buildResourceManifest("project-1", "source");
    manifest.pendingMessages.push({
      messageId: "mail-1",
      threadId: "thread-1",
      subject: "Continue work",
    });
    manifest.activeSubscriptions.push({
      subscriptionId: "subscription-1",
      channel: "agents:source",
      type: "agent",
    });
    const handoff = await prepareHandoff(manifest);
    expect(await transferResources(handoff)).toMatchObject({
      success: false,
      transferredResources: 0,
      failedResources: ["mail-1", "subscription-1"],
    });
    expect((await getReservation(reservation.id))?.agentId).toBe("source");
  });

  test("retains explicitly permitted partial transfers and reports the remainder", async () => {
    const reservation = await reserve();
    const manifest = await buildResourceManifest("project-1", "source");
    manifest.pendingMessages.push({
      messageId: "mail-1",
      threadId: "thread-1",
      subject: "Continue work",
    });
    const handoff = await prepareHandoff(manifest, "source", "receiver", true);
    expect(await transferResources(handoff)).toMatchObject({
      success: false,
      transferredResources: 1,
      failedResources: ["mail-1"],
    });
    expect((await getReservation(reservation.id))?.agentId).toBe("receiver");
  });

  test.each([
    false,
    true,
  ])("cancellation restores transferred reservations when allowPartial=%s", async (allowPartialTransfer) => {
    const reservation = structuredClone(await reserve());
    const handoff = await prepareHandoff(
      await buildResourceManifest("project-1", "source"),
      "source",
      "receiver",
      allowPartialTransfer,
    );
    const result = await transferResources(handoff, {
      onProgress: () => {
        handoff.phase = "cancelled";
      },
    });
    expect(result.success).toBe(false);
    expect(result.transferredResources).toBe(0);
    expect(await getReservation(reservation.id)).toEqual(reservation);
  });

  test("timeout rolls back ownership even when partial transfers are allowed", async () => {
    const reservation = structuredClone(await reserve());
    const handoff = await prepareHandoff(
      await buildResourceManifest("project-1", "source"),
      "source",
      "receiver",
      true,
    );
    let now = Date.now();
    const mockNow = spyOn(Date, "now").mockImplementation(() => now);
    try {
      const result = await transferResources(handoff, {
        timeoutMs: 1000,
        onProgress: () => {
          now += 2000;
        },
      });
      expect(result.success).toBe(false);
      expect(result.error).toContain("timed out");
      expect(result.transferredResources).toBe(0);
      expect(await getReservation(reservation.id)).toEqual(reservation);
    } finally {
      mockNow.mockRestore();
    }
  });

  test("expired acceptance leaves a terminal state and removes pending indexes", async () => {
    const initiated = await initiateHandoff({
      sourceAgentId: "source",
      targetAgentId: "receiver",
      projectId: "project-1",
      reason: "session_limit",
      context: createMockContext(),
      resourceManifest: createMockResourceManifest(),
    });
    const handoff = getHandoff(initiated.handoffId!)!;
    handoff.request.expiresAt = new Date(Date.now() - 1);
    const result = await acceptHandoff({
      handoffId: handoff.id,
      receivingAgentId: "receiver",
    });
    expect(result.success).toBe(false);
    expect(result.phase).toBe("cancelled");
    expect(handoff.phase).toBe("cancelled");
    expect(listHandoffsForSource("source", { phase: "pending" })).toHaveLength(
      0,
    );
    expect(listHandoffsForSource("source")[0]?.phase).toBe("cancelled");
  });

  test("accept route returns a conflict when its durable receiver claim loses", async () => {
    const created = await initiateHandoff({
      sourceAgentId: "source",
      targetAgentId: "receiver",
      projectId: "project-1",
      reason: "user_requested",
      context: createMockContext(),
      resourceManifest: createMockResourceManifest(),
    });
    const handoffId = created.handoffId!;
    // A lost compare-and-swap affects no rows; inject that SQLite outcome.
    sqlite.exec(`CREATE TEMP TRIGGER reject_receiver_claim_${handoffId}
      BEFORE UPDATE OF phase ON handoff_records
      WHEN NEW.id = '${handoffId}' AND NEW.phase = 'transfer'
      BEGIN SELECT RAISE(IGNORE); END;`);
    const response = await handoffs.request(`/${handoffId}/accept`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ receivingAgentId: "receiver" }),
    });
    expect(response.status).toBe(409);
    expect((await response.json()).error.code).toBe("HANDOFF_STATE_CONFLICT");
    expect(getHandoff(handoffId)?.phase).toBe("pending");
    expect(getHandoff(handoffId)?.deliveryReceipt).toBeUndefined();
  });

  test("accept route rejects unmanaged agents before transferring resources", async () => {
    const reservation = await reserve();
    const response = await handoffs.request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sourceAgentId: "source",
        targetAgentId: "receiver",
        projectId: "project-1",
        reason: "session_limit",
        context: {
          taskDescription: "Complete the API",
          conversationSummary: "Keep this operator summary",
        },
      }),
    });
    expect(response.status).toBe(201);
    const created = await response.json();
    expect(
      getHandoff(created.data.handoffId)?.request.context.conversationSummary,
    ).toBe("Keep this operator summary");
    const accepted = await handoffs.request(
      `/${created.data.handoffId}/accept`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ receivingAgentId: "receiver" }),
      },
    );
    expect(accepted.status).toBe(409);
    expect((await accepted.json()).error).toMatchObject({
      code: "AGENT_NOT_FOUND",
      details: { phase: "failed", deliveryReceipt: { status: "not_applied" } },
    });
    expect((await getReservation(reservation.id))?.agentId).toBe("source");
  });

  test("a missing resource is reported and leaves original leases intact", async () => {
    const reservation = structuredClone(await reserve());
    const manifest = await buildResourceManifest("project-1", "source");
    manifest.fileReservations.push({
      reservationId: "missing",
      patterns: ["other.ts"],
      mode: "exclusive",
      expiresAt: new Date(Date.now() + 60_000),
    });
    const initiated = await initiateHandoff({
      sourceAgentId: "source",
      targetAgentId: "receiver",
      projectId: "project-1",
      reason: "session_limit",
      context: createMockContext(),
      resourceManifest: manifest,
    });
    await acceptHandoff({
      handoffId: initiated.handoffId!,
      receivingAgentId: "receiver",
    });
    const result = await transferResources(getHandoff(initiated.handoffId!)!);
    expect(result.success).toBe(false);
    expect(result.failedResources).toContain("missing");
    expect(result.transferredResources).toBe(0);
    expect(await getReservation(reservation.id)).toEqual(reservation);
  });
});
