/**
 * Agent Auto-Recovery & Runbooks Unit + Integration Tests
 * (bd-hrs1t, bd-1f4kb, bd-3gbt7)
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  type Agent,
  type AgentConfig,
  BaseDriver,
  type ContextUsage,
  createDriverOptions,
  type SendResult,
} from "@flywheel/agent-drivers";
import { Hono } from "hono";
import { agents, db, sqlite } from "../db";
import type { AuthContext } from "../middleware/auth";
import { runbooks } from "../routes/runbooks";
import {
  _clearAgentsForTest,
  _registerAgentForTest,
  AgentError,
  type AgentRecoveryProgress,
  getAgent,
  recoverAgent,
} from "../services/agent";
import {
  initializeAgentState,
  markAgentPaused,
  markAgentReady,
  removeAgentState,
} from "../services/agent-state-machine";
import { decideApproval, getApproval } from "../services/approval.service";
import {
  acknowledgeInterruptedRecovery,
  clearRunbooksForTesting,
  collectAgentRecoveryTelemetry,
  createRunbook,
  evaluateRunbookCondition,
  getAgentRecoveryAdmissionBlocker,
  getAgentRecoveryHistory,
  getRunbook,
  listRunbooks,
  type RecoveryHistoryEntry,
  recoverInterruptedRunbookRecoveries,
  setRunbookRuntimeForTesting,
  simulateRunbookSandbox,
  triggerAgentRecovery,
  updateRunbook,
} from "../services/runbook.service";

const app = new Hono<{ Variables: { auth?: AuthContext } }>();
app.use("*", async (c, next) => {
  c.set("auth", {
    isAdmin: true,
    userId: "runbook-reviewer",
    workspaceIds: [],
  });
  await next();
});
app.route("/runbooks", runbooks);

let appliedActions: Array<{
  agentId: string;
  action: string;
  targetModel?: string;
  respectPause?: boolean;
}> = [];

class TelemetryDriver extends BaseDriver {
  interruptions = 0;

  constructor() {
    super({
      ...createDriverOptions("sdk", { driverId: "runbook-telemetry" }),
      stallThresholdMs: 0,
    });
  }

  protected async doSpawn(config: AgentConfig): Promise<Agent> {
    const idleSince = new Date(Date.now() - 180_000);
    return {
      id: config.id,
      config,
      driverId: this.driverId,
      driverType: this.driverType,
      activityState: "stalled",
      startedAt: idleSince,
      lastActivityAt: idleSince,
      tokenUsage: {
        promptTokens: 480_000,
        completionTokens: 20_000,
        totalTokens: 500_000,
      },
      contextHealth: "healthy",
    };
  }

  protected async doSend(): Promise<SendResult> {
    throw new Error("Recovery must not replay prompts");
  }

  protected async doInterrupt(): Promise<void> {
    this.interruptions++;
  }

  protected async doTerminate(): Promise<void> {
    // Fixture termination has no external process to stop.
  }

  protected async doHealthCheck(): Promise<boolean> {
    return true;
  }

  override setContextUsage(agentId: string, usage?: ContextUsage): void {
    const agent = this.agents.get(agentId)!;
    if (usage) agent.contextUsage = usage;
    else delete agent.contextUsage;
  }
}

async function registerTelemetryAgent(
  agentId: string,
): Promise<TelemetryDriver> {
  const driver = new TelemetryDriver();
  const { agent } = await driver.spawn({
    id: agentId,
    provider: "claude",
    model: "test-model",
    workingDirectory: "/tmp",
  });
  _registerAgentForTest({
    id: agentId,
    driver,
    createdAt: agent.startedAt,
    lastActivityAt: agent.lastActivityAt,
    activityState: agent.activityState,
  });
  await db.insert(agents).values({
    id: agentId,
    status: "paused",
    repoUrl: "/tmp",
    task: "Runbook live telemetry fixture",
    model: "test-model",
    createdAt: agent.startedAt,
    updatedAt: agent.lastActivityAt,
  });
  initializeAgentState(agentId);
  markAgentReady(agentId);
  markAgentPaused(agentId, "timeout");
  return driver;
}

describe("Agent Auto-Recovery & Runbooks (bd-hrs1t, bd-1f4kb, bd-3gbt7)", () => {
  beforeEach(() => {
    clearRunbooksForTesting();
    appliedActions = [];
    setRunbookRuntimeForTesting({
      recoverAgent: async (agentId, action, options) => {
        appliedActions.push({
          agentId,
          action,
          ...(options.targetModel !== undefined && {
            targetModel: options.targetModel,
          }),
          ...(options.respectPause !== undefined && {
            respectPause: options.respectPause,
          }),
        });
        return { agentId };
      },
      collectTelemetry: async (agentId) => {
        if (agentId !== "ag-1")
          throw new AgentError("AGENT_NOT_FOUND", "Agent not found");
        return {
          agentId,
          workspaceId: "ws-a",
          stuckDurationSeconds: 120,
          healthScore: 35,
        };
      },
    });
  });

  afterEach(() => {
    clearRunbooksForTesting();
  });

  test("DSL validation rejects runbooks with empty conditions or missing targetModel on downgrade_model (bd-1f4kb)", () => {
    expect(() =>
      createRunbook({
        name: "Invalid Empty Condition",
        condition: {},
        action: { type: "restart", requireApproval: false },
      }),
    ).toThrow(/at least one threshold predicate/i);

    expect(() =>
      createRunbook({
        name: "Invalid Model Downgrade",
        condition: { maxHealthScore: 40 },
        action: { type: "downgrade_model", requireApproval: false },
      }),
    ).toThrow(/targetModel is required/i);
  });

  test("triggers recovery for a stuck agent, blocks during cooldown, and prevents restart thrash via window caps (bd-3gbt7)", async () => {
    const rb = createRunbook({
      name: "Restart Stuck Agent",
      condition: {
        stuckDurationSeconds: 120,
        maxHealthScore: 50,
      },
      action: {
        type: "restart",
        requireApproval: false,
      },
      safetyRails: {
        cooldownSeconds: 60,
        maxActionsPerWindow: 2,
        windowSeconds: 3600,
        globalMaxActionsPerWindow: 10,
      },
    });

    const t0 = 1_700_000_000_000;
    const telemetry = {
      agentId: "agent-stuck-1",
      stuckDurationSeconds: 180,
      healthScore: 35,
    };

    // 1st trigger at t0 -> executes
    const r1 = await triggerAgentRecovery(telemetry, { nowMs: t0 });
    expect(r1.triggered).toBe(true);
    expect(r1.entries[0]?.status).toBe("executed");
    expect(r1.entries[0]?.explain.matched).toBe(true);
    expect(appliedActions).toEqual([
      { agentId: "agent-stuck-1", action: "restart" },
    ]);

    // 2nd trigger 15s later -> blocked by 60s cooldown
    const r2 = await triggerAgentRecovery(telemetry, { nowMs: t0 + 15_000 });
    expect(r2.triggered).toBe(false);
    expect(r2.entries[0]?.status).toBe("blocked_safety_rail");
    expect(r2.entries[0]?.blockReason).toBe("cooldown");

    // 3rd trigger 70s later (cooldown elapsed) -> executes (2nd execution in window)
    const r3 = await triggerAgentRecovery(telemetry, { nowMs: t0 + 70_000 });
    expect(r3.triggered).toBe(true);
    expect(r3.entries[0]?.status).toBe("executed");

    // 4th trigger 140s later (cooldown elapsed, but maxActionsPerWindow=2 reached) -> blocked by agent_window_cap!
    const r4 = await triggerAgentRecovery(telemetry, { nowMs: t0 + 140_000 });
    expect(r4.triggered).toBe(false);
    expect(r4.entries[0]?.status).toBe("blocked_safety_rail");
    expect(r4.entries[0]?.blockReason).toBe("agent_window_cap");

    const history = getAgentRecoveryHistory("agent-stuck-1");
    expect(history.length).toBe(4);
    expect(history[0]?.runbookId).toBe(rb.id);
    expect(appliedActions).toHaveLength(2);
  });

  test("automatic effects request an atomic pause check while manual effects retain explicit control", async () => {
    createRunbook({
      name: "Respect operator pause",
      condition: { maxHealthScore: 40 },
      action: { type: "restart" },
    });
    await triggerAgentRecovery(
      { agentId: "automatic-agent", healthScore: 20 },
      { source: "automatic" },
    );
    await triggerAgentRecovery(
      { agentId: "manual-agent", healthScore: 20 },
      { source: "manual" },
    );
    expect(appliedActions).toEqual([
      { agentId: "automatic-agent", action: "restart", respectPause: true },
      { agentId: "manual-agent", action: "restart" },
    ]);
  });

  test("enforces globalMaxActionsPerWindow across multiple agents and approval gates for high-risk actions", async () => {
    createRunbook({
      name: "Global Cap & Approval Runbook",
      condition: { minErrorRatePercent: 50 },
      action: {
        type: "downgrade_model",
        targetModel: "claude-haiku-4-5",
        requireApproval: true,
      },
      safetyRails: {
        cooldownSeconds: 10,
        maxActionsPerWindow: 5,
        windowSeconds: 3600,
        globalMaxActionsPerWindow: 2,
      },
    });

    const t0 = 1_700_000_000_000;

    // Without approval -> pending_approval
    const unapproved = await triggerAgentRecovery(
      { agentId: "a1", errorRatePercent: 80 },
      { nowMs: t0 },
    );
    expect(unapproved.triggered).toBe(false);
    expect(unapproved.entries[0]?.status).toBe("pending_approval");
    expect(unapproved.entries[0]?.blockReason).toBe("approval_required");
    const firstApprovalId = unapproved.entries[0]!.approvalId!;
    expect(await getApproval(firstApprovalId)).toBeDefined();
    await decideApproval({
      requestId: firstApprovalId,
      decision: "approved",
      decidedBy: "reviewer",
    });

    // Approved on a1 and a2 -> 2 global executions
    const exec1 = await triggerAgentRecovery(
      { agentId: "a1", errorRatePercent: 80 },
      { nowMs: t0 + 1_000, approvalId: firstApprovalId },
    );
    const secondPending = await triggerAgentRecovery(
      { agentId: "a2", errorRatePercent: 80 },
      { nowMs: t0 + 2_000 },
    );
    const secondApprovalId = secondPending.entries[0]!.approvalId!;
    await decideApproval({
      requestId: secondApprovalId,
      decision: "approved",
      decidedBy: "reviewer",
    });
    const exec2 = await triggerAgentRecovery(
      { agentId: "a2", errorRatePercent: 80 },
      { nowMs: t0 + 2_000, approvalId: secondApprovalId },
    );
    expect(exec1.triggered).toBe(true);
    expect(exec2.triggered).toBe(true);

    // 3rd agent a3 hits globalMaxActionsPerWindow=2 -> blocked by global_window_cap
    const exec3 = await triggerAgentRecovery(
      { agentId: "a3", errorRatePercent: 80 },
      { nowMs: t0 + 3_000 },
    );
    expect(exec3.triggered).toBe(false);
    expect(exec3.entries[0]?.blockReason).toBe("global_window_cap");
    expect(appliedActions.map((action) => action.targetModel)).toEqual([
      "claude-haiku-4-5",
      "claude-haiku-4-5",
    ]);
  });

  test("sandbox simulation evaluates historical traces without side effects and respects workspace inheritance", () => {
    const globalRb = createRunbook({
      name: "Global Rule",
      condition: { maxHealthScore: 40 },
      action: { type: "pause", requireApproval: false },
      safetyRails: {
        cooldownSeconds: 60,
        maxActionsPerWindow: 2,
        windowSeconds: 3600,
        globalMaxActionsPerWindow: 10,
      },
    });
    createRunbook({
      name: "Workspace-A Rule",
      workspaceId: "ws-a",
      condition: { maxHealthScore: 60 },
      action: { type: "notify", requireApproval: false },
    });

    expect(listRunbooks("ws-a").length).toBe(2);
    expect(listRunbooks("ws-b").length).toBe(1);

    const sim = simulateRunbookSandbox(globalRb, [
      {
        agentId: "sim-agent-1",
        healthScore: 80,
        timestamp: "2026-10-14T10:00:00.000Z",
      },
      {
        agentId: "sim-agent-1",
        healthScore: 30,
        timestamp: "2026-10-14T10:01:00.000Z",
      },
      {
        agentId: "sim-agent-1",
        healthScore: 25,
        timestamp: "2026-10-14T10:01:20.000Z",
      },
    ]);

    expect(sim.totalSamples).toBe(3);
    expect(sim.matchedCount).toBe(2);
    expect(sim.wouldExecuteCount).toBe(1);
    expect(sim.blockedByCooldownCount).toBe(1);
    // Sandbox must not mutate real recovery history
    expect(getAgentRecoveryHistory("sim-agent-1").length).toBe(0);
  });

  test("REST endpoints: POST /runbooks, POST /runbooks/:id/simulate, POST /runbooks/agents/:id/recover, GET /runbooks/agents/:id/history", async () => {
    const createRes = await app.request("/runbooks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "API Stuck Agent Runbook",
        condition: { stuckDurationSeconds: 60 },
        action: { type: "interrupt", requireApproval: false },
      }),
    });
    expect(createRes.status).toBe(201);
    const createBody = await createRes.json();
    const runbookId = createBody.data.id as string;

    const simRes = await app.request(`/runbooks/${runbookId}/simulate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        samples: [{ agentId: "ag-1", stuckDurationSeconds: 90 }],
      }),
    });
    expect(simRes.status).toBe(200);
    const simBody = await simRes.json();
    expect(simBody.data.wouldExecuteCount).toBe(1);

    const recRes = await app.request("/runbooks/agents/ag-1/recover", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(recRes.status).toBe(200);
    const recBody = await recRes.json();
    expect(recBody.data.triggered).toBe(true);

    const histRes = await app.request("/runbooks/agents/ag-1/history");
    expect(histRes.status).toBe(200);
    const histBody = await histRes.json();
    expect(histBody.data.length).toBe(1);
    expect(histBody.data[0].explain.matched).toBe(true);
    expect(histBody.data[0].actorId).toBe("runbook-reviewer");
    expect(appliedActions).toEqual([{ agentId: "ag-1", action: "interrupt" }]);
  });

  test("failed actions remain failed and consume cooldown and window limits", async () => {
    createRunbook({
      name: "Failing restart",
      condition: { maxHealthScore: 40 },
      action: { type: "restart" },
    });
    let calls = 0;
    setRunbookRuntimeForTesting({
      recoverAgent: async () => {
        calls++;
        throw new Error("Driver refused interruption");
      },
    });
    const telemetry = { agentId: "failed-agent", healthScore: 20 };
    const result = await triggerAgentRecovery(telemetry, { nowMs: 100_000 });
    expect(result.triggered).toBe(false);
    expect(result.entries[0]?.status).toBe("failed");
    expect(result.entries[0]?.error).toContain("Driver refused interruption");
    const retry = await triggerAgentRecovery(telemetry, { nowMs: 101_000 });
    expect(retry.entries[0]?.blockReason).toBe("cooldown");
    expect(calls).toBe(1);
    expect(
      getAgentRecoveryHistory(telemetry.agentId).some(
        (entry) => entry.status === "executed",
      ),
    ).toBe(false);
  });

  test("in-flight admission serializes one agent and reserves the global action budget", async () => {
    createRunbook({
      name: "Bounded interrupt",
      condition: { maxHealthScore: 40 },
      action: { type: "interrupt" },
      safetyRails: {
        cooldownSeconds: 5,
        maxActionsPerWindow: 5,
        windowSeconds: 60,
        globalMaxActionsPerWindow: 1,
      },
    });
    let release!: () => void;
    let started!: () => void;
    const work = new Promise<void>((resolve) => {
      release = resolve;
    });
    const began = new Promise<void>((resolve) => {
      started = resolve;
    });
    let calls = 0;
    setRunbookRuntimeForTesting({
      recoverAgent: async (agentId) => {
        calls++;
        started();
        await work;
        return { agentId };
      },
    });
    const first = triggerAgentRecovery({ agentId: "one", healthScore: 20 });
    await began;
    try {
      expect(getAgentRecoveryHistory("one")[0]?.status).toBe("running");
      const repeated = await triggerAgentRecovery({
        agentId: "one",
        healthScore: 20,
      });
      expect(repeated.entries[0]?.blockReason).toBe("recovery_in_progress");
      const other = await triggerAgentRecovery({
        agentId: "two",
        healthScore: 20,
      });
      expect(other.entries[0]?.blockReason).toBe("global_window_cap");
      expect(calls).toBe(1);
    } finally {
      release();
      await first;
    }
    expect(
      getAgentRecoveryHistory("one").find(
        (entry) => entry.status === "executed",
      ),
    ).toBeDefined();
  });

  test("policy updates and completed effects are read from SQLite rather than process caches", async () => {
    const runbook = createRunbook({
      name: "Durable policy",
      workspaceId: "ws-a",
      condition: { maxHealthScore: 40 },
      action: { type: "interrupt" },
    });
    updateRunbook(runbook.id, {
      name: "Updated durable policy",
      safetyRails: { cooldownSeconds: 120 },
    });
    const raw = sqlite
      .query("SELECT name, safety_rails_json FROM agent_runbooks WHERE id = ?")
      .get(runbook.id) as { name: string; safety_rails_json: string };
    expect(raw.name).toBe("Updated durable policy");
    expect(JSON.parse(raw.safety_rails_json).cooldownSeconds).toBe(120);
    const result = await triggerAgentRecovery({
      agentId: "durable-agent",
      workspaceId: "ws-a",
      healthScore: 20,
    });
    const saved = sqlite
      .query(
        "SELECT status, record_json FROM agent_recovery_history WHERE id = ?",
      )
      .get(result.entries[0]!.id) as { status: string; record_json: string };
    expect(saved.status).toBe("executed");
    expect(JSON.parse(saved.record_json).result.agentId).toBe("durable-agent");
    // A second writer's policy change must immediately affect admission.
    sqlite
      .query("UPDATE agent_runbooks SET enabled = 0 WHERE id = ?")
      .run(runbook.id);
    expect(getRunbook(runbook.id)?.enabled).toBe(false);
    expect(
      (
        await triggerAgentRecovery({
          agentId: "other",
          workspaceId: "ws-a",
          healthScore: 20,
        })
      ).entries,
    ).toEqual([]);
  });

  test("disabled and foreign-workspace policies cannot be selected by ID", async () => {
    const runbook = createRunbook({
      name: "Scoped policy",
      workspaceId: "ws-a",
      condition: { maxHealthScore: 40 },
      action: { type: "restart" },
    });
    await expect(
      triggerAgentRecovery(
        { agentId: "other", workspaceId: "ws-b", healthScore: 20 },
        { runbookId: runbook.id },
      ),
    ).rejects.toThrow(/another workspace/);
    expect(
      (
        await triggerAgentRecovery({
          agentId: "unknown-workspace",
          healthScore: 20,
        })
      ).entries,
    ).toEqual([]);
    updateRunbook(runbook.id, { enabled: false });
    await expect(
      triggerAgentRecovery(
        { agentId: "other", workspaceId: "ws-a", healthScore: 20 },
        { runbookId: runbook.id },
      ),
    ).rejects.toThrow(/disabled/);
    expect(appliedActions).toEqual([]);
  });

  test("approvals are bound to one agent and exact policy version and cannot be replayed", async () => {
    const runbook = createRunbook({
      name: "Approved interrupt",
      condition: { maxHealthScore: 40 },
      action: { type: "interrupt", requireApproval: true },
    });
    const telemetry = {
      agentId: "approval-agent",
      workspaceId: "ws-a",
      healthScore: 20,
    };
    const pending = await triggerAgentRecovery(telemetry);
    const approvalId = pending.entries[0]!.approvalId!;
    const repeated = await triggerAgentRecovery(telemetry);
    expect(repeated.entries[0]?.id).toBe(pending.entries[0]?.id);
    expect(appliedActions).toHaveLength(0);
    await decideApproval({
      requestId: approvalId,
      decision: "approved",
      decidedBy: "operator",
    });
    await expect(
      triggerAgentRecovery(
        { ...telemetry, agentId: "another-agent" },
        { approvalId },
      ),
    ).rejects.toThrow(/another agent/);
    const executed = await triggerAgentRecovery(telemetry, { approvalId });
    expect(executed.entries[0]?.id).toBe(pending.entries[0]?.id);
    expect(executed.triggered).toBe(true);
    await expect(
      triggerAgentRecovery(telemetry, { approvalId }),
    ).rejects.toThrow(/already consumed/);
    expect(appliedActions).toHaveLength(1);

    const next = await triggerAgentRecovery({
      ...telemetry,
      agentId: "revised-agent",
    });
    const revisedApprovalId = next.entries[0]!.approvalId!;
    await decideApproval({
      requestId: revisedApprovalId,
      decision: "approved",
      decidedBy: "operator",
    });
    updateRunbook(runbook.id, {
      action: { type: "restart", requireApproval: true },
    });
    await expect(
      triggerAgentRecovery(
        { ...telemetry, agentId: "revised-agent" },
        { approvalId: revisedApprovalId },
      ),
    ).rejects.toThrow(/stale/);
    expect(appliedActions).toHaveLength(1);
  });

  test("unknown telemetry does not match threshold boundaries", () => {
    const runbook = createRunbook({
      name: "Needs evidence",
      condition: { maxHealthScore: 100, minErrorRatePercent: 0 },
      action: { type: "restart" },
    });
    const explain = evaluateRunbookCondition(runbook, { agentId: "unknown" });
    expect(explain.matched).toBe(false);
    expect(
      explain.criteria.every(
        (criterion) => criterion.actual === null && !criterion.passed,
      ),
    ).toBe(true);
  });

  test("a real stalled driver remains recoverable when the monitor lifecycle is paused", async () => {
    const agentId = `runbook-stalled-${crypto.randomUUID()}`;
    const driver = await registerTelemetryAgent(agentId);
    setRunbookRuntimeForTesting();
    try {
      createRunbook({
        name: "Interrupt a genuine stalled session",
        condition: { stuckDurationSeconds: 120 },
        action: { type: "interrupt" },
      });
      expect((await getAgent(agentId)).state).toBe("stalled");
      const telemetry = await collectAgentRecoveryTelemetry(agentId);
      expect(telemetry.stuckDurationSeconds).toBeGreaterThanOrEqual(180);
      const result = await triggerAgentRecovery(telemetry);
      expect(result.entries[0]?.status).toBe("executed");
      expect(driver.interruptions).toBe(1);
      expect((await getAgent(agentId)).state).toBe("idle");

      await recoverAgent(agentId, "pause");
      expect((await getAgent(agentId)).state).toBe("paused");
      await expect(collectAgentRecoveryTelemetry(agentId)).rejects.toThrow(
        /Paused or terminating agents/,
      );
    } finally {
      _clearAgentsForTest();
      removeAgentState(agentId);
      sqlite.query("DELETE FROM agents WHERE id = ?").run(agentId);
    }
  });

  test("live context telemetry ignores lifetime billing and preserves unsupported usage as unknown", async () => {
    const agentId = `runbook-context-${crypto.randomUUID()}`;
    const driver = await registerTelemetryAgent(agentId);
    setRunbookRuntimeForTesting();
    try {
      const runbook = createRunbook({
        name: "Only measured context may trigger recovery",
        condition: { minContextUsagePercent: 0 },
        action: { type: "interrupt" },
      });
      const unknown = await collectAgentRecoveryTelemetry(agentId);
      expect(unknown.contextUsagePercent).toBeUndefined();
      const explanation = evaluateRunbookCondition(runbook, unknown);
      expect(explanation.matched).toBe(false);
      expect(explanation.criteria[0]?.actual).toBe(null);
      expect((await triggerAgentRecovery(unknown)).triggered).toBe(false);
      expect(driver.interruptions).toBe(0);

      driver.setContextUsage(agentId, { tokens: 5_000, estimated: false });
      const measured = await collectAgentRecoveryTelemetry(agentId);
      expect(measured.contextUsagePercent).toBe(5);
      updateRunbook(runbook.id, {
        condition: { minContextUsagePercent: 90 },
      });
      expect((await triggerAgentRecovery(measured)).triggered).toBe(false);
      expect(driver.interruptions).toBe(0);

      driver.setContextUsage(agentId);
      expect(
        (await collectAgentRecoveryTelemetry(agentId)).contextUsagePercent,
      ).toBeUndefined();
    } finally {
      _clearAgentsForTest();
      removeAgentState(agentId);
      sqlite.query("DELETE FROM agents WHERE id = ?").run(agentId);
    }
  });

  test("partial replacement failures block both sessions until explicitly reconciled", async () => {
    createRunbook({
      name: "Restart with lineage",
      condition: { maxHealthScore: 40 },
      action: { type: "restart" },
      safetyRails: { cooldownSeconds: 5 },
    });
    setRunbookRuntimeForTesting({
      recoverAgent: async (agentId) => {
        throw Object.assign(new Error("Source termination failed"), {
          recoveryResult: {
            agentId,
            replacementAgentId: "replacement",
            checkpointId: "checkpoint",
          },
        });
      },
    });
    const failed = await triggerAgentRecovery(
      { agentId: "source", healthScore: 20 },
      { nowMs: 100_000 },
    );
    expect(failed.entries[0]?.status).toBe("interrupted");
    expect(failed.entries[0]?.result?.checkpointId).toBe("checkpoint");
    const retry = await triggerAgentRecovery(
      { agentId: "replacement", healthScore: 20 },
      { nowMs: 106_000 },
    );
    expect(retry.entries[0]?.blockReason).toBe("recovery_unresolved");
    const acknowledged = acknowledgeInterruptedRecovery(
      failed.entries[0]!.id,
      "operator",
      "Inspected both paused sessions; source retired manually",
    );
    expect(acknowledged.status).toBe("interrupted");
    expect(acknowledged.resolution?.resolvedBy).toBe("operator");
  });

  test("runbook recovery commits each milestone and reserved lineage before the next action", async () => {
    createRunbook({
      name: "Durable milestones",
      condition: { maxHealthScore: 40 },
      action: { type: "restart" },
      safetyRails: { cooldownSeconds: 5 },
    });
    const observed: string[] = [];
    let executions = 0;
    setRunbookRuntimeForTesting({
      recoverAgent: async (agentId, _action, options) => {
        executions++;
        let result: AgentRecoveryProgress | undefined;
        for (const phase of [
          "checkpoint_persisted",
          "replacement_reserved",
          "replacement_verified",
          "source_retired",
          "replacement_activated",
        ] as const) {
          result = {
            agentId,
            checkpointId: "checkpoint-progress",
            phase,
            ...(phase !== "checkpoint_persisted" && {
              replacementAgentId: "replacement-progress",
            }),
          };
          await options.onProgress!(result);
          const durable = getAgentRecoveryHistory(agentId)[0]!;
          expect(durable.status).toBe("running");
          expect(durable.result).toEqual(result);
          expect(durable.progressUpdatedAt).toBeDefined();
          observed.push(phase);
          if (phase === "replacement_reserved") {
            expect(
              sqlite
                .query(
                  "SELECT subject_id FROM agent_recovery_subjects WHERE agent_id = ?",
                )
                .get("replacement-progress"),
            ).toEqual({ subject_id: agentId });
            const blocked = await triggerAgentRecovery({
              agentId: "replacement-progress",
              healthScore: 20,
            });
            expect(blocked.entries[0]?.blockReason).toBe(
              "recovery_in_progress",
            );
            expect(executions).toBe(1);
          }
        }
        return result!;
      },
    });
    const completed = await triggerAgentRecovery({
      agentId: "progress-source",
      healthScore: 20,
    });
    expect(completed.entries[0]?.status).toBe("executed");
    expect(completed.entries[0]?.result?.phase).toBe("replacement_activated");
    expect(observed).toHaveLength(5);
    expect(executions).toBe(1);
  });

  for (const failure of ["progress", "lineage"] as const) {
    test(`${failure} storage failure rolls back replacement reservation and prevents spawn`, async () => {
      createRunbook({
        name: "Atomic progress",
        condition: { maxHealthScore: 40 },
        action: { type: "restart" },
      });
      if (failure === "progress") {
        sqlite.exec(`CREATE TEMP TRIGGER IF NOT EXISTS test_recovery_progress_failure
          BEFORE UPDATE OF record_json ON agent_recovery_history
          WHEN NEW.agent_id = 'progress-failure' AND NEW.status = 'running'
            AND json_extract(NEW.record_json, '$.result.phase') = 'replacement_reserved'
          BEGIN SELECT RAISE(FAIL, 'progress receipt unavailable'); END`);
      } else {
        sqlite.exec(`CREATE TEMP TRIGGER IF NOT EXISTS test_recovery_lineage_failure
          BEFORE INSERT ON agent_recovery_subjects WHEN NEW.agent_id = 'lineage-failure-replacement'
          BEGIN SELECT RAISE(FAIL, 'lineage receipt unavailable'); END`);
      }
      let spawns = 0;
      const source = `${failure}-failure`;
      const replacement = `${source}-replacement`;
      setRunbookRuntimeForTesting({
        recoverAgent: async (agentId, _action, options) => {
          await options.onProgress!({
            agentId,
            checkpointId: "checkpoint-before-failure",
            phase: "checkpoint_persisted",
          });
          await options.onProgress!({
            agentId,
            checkpointId: "checkpoint-before-failure",
            replacementAgentId: replacement,
            phase: "replacement_reserved",
          });
          spawns++;
          return { agentId };
        },
      });
      const failed = await triggerAgentRecovery({
        agentId: source,
        healthScore: 20,
      });
      expect(spawns).toBe(0);
      expect(failed.entries[0]?.status).toBe("interrupted");
      expect(getAgentRecoveryHistory(source)[0]?.result).toEqual({
        agentId: source,
        checkpointId: "checkpoint-before-failure",
        phase: "checkpoint_persisted",
      });
      expect(
        sqlite
          .query(
            "SELECT subject_id FROM agent_recovery_subjects WHERE agent_id = ?",
          )
          .get(replacement),
      ).toBeNull();
      const retry = await triggerAgentRecovery({
        agentId: source,
        healthScore: 20,
      });
      expect(retry.entries[0]?.blockReason).toBe("recovery_unresolved");
      expect(spawns).toBe(0);
    });
  }

  test("executor loss retains the reserved replacement and checkpoint without a second recovery", async () => {
    createRunbook({
      name: "Crash after reservation",
      condition: { maxHealthScore: 40 },
      action: { type: "restart" },
      safetyRails: { cooldownSeconds: 5 },
    });
    let inFlight: RecoveryHistoryEntry | undefined;
    let executions = 0;
    setRunbookRuntimeForTesting({
      recoverAgent: async (agentId, _action, options) => {
        executions++;
        await options.onProgress!({
          agentId,
          checkpointId: "checkpoint-reload",
          phase: "checkpoint_persisted",
        });
        const reserved: AgentRecoveryProgress = {
          agentId,
          checkpointId: "checkpoint-reload",
          replacementAgentId: "replacement-reload",
          phase: "replacement_reserved",
        };
        await options.onProgress!(reserved);
        inFlight = structuredClone(getAgentRecoveryHistory(agentId)[0]!);
        throw Object.assign(new Error("executor stopped after reservation"), {
          recoveryResult: reserved,
        });
      },
    });
    await triggerAgentRecovery({ agentId: "reload-source", healthScore: 20 });
    expect(inFlight?.status).toBe("running");
    // Restore the actual intermediate durable receipt, as left by process loss
    // before an outcome write. A fresh executor must only quarantine this row.
    inFlight!.executor!.id = "executor-before-reload";
    sqlite
      .query(
        "UPDATE agent_recovery_history SET status = 'running', record_json = ? WHERE id = ?",
      )
      .run(JSON.stringify(inFlight), inFlight!.id);
    expect(recoverInterruptedRunbookRecoveries()).toBe(1);
    const recovered = getAgentRecoveryHistory("reload-source").find(
      (row) => row.id === inFlight!.id,
    )!;
    expect(recovered.status).toBe("interrupted");
    expect(recovered.result).toEqual({
      agentId: "reload-source",
      checkpointId: "checkpoint-reload",
      replacementAgentId: "replacement-reload",
      phase: "replacement_reserved",
    });
    for (const agentId of ["reload-source", "replacement-reload"]) {
      const retry = await triggerAgentRecovery({ agentId, healthScore: 20 });
      expect(retry.entries[0]?.blockReason).toBe("recovery_unresolved");
    }
    expect(executions).toBe(1);
  });

  test("a stale recovery callback and outcome cannot overwrite another executor's admitted attempt", async () => {
    createRunbook({
      name: "Exact attempt fencing",
      condition: { maxHealthScore: 40 },
      action: { type: "restart" },
    });
    let otherOwner: RecoveryHistoryEntry | undefined;
    let spawns = 0;
    setRunbookRuntimeForTesting({
      recoverAgent: async (agentId, _action, options) => {
        await options.onProgress!({
          agentId,
          checkpointId: "checkpoint-owner",
          phase: "checkpoint_persisted",
        });
        otherOwner = getAgentRecoveryHistory(agentId)[0]!;
        otherOwner.executor!.id = "different-admitted-owner";
        sqlite
          .query(
            "UPDATE agent_recovery_history SET record_json = ? WHERE id = ?",
          )
          .run(JSON.stringify(otherOwner), otherOwner.id);
        await options.onProgress!({
          agentId,
          checkpointId: "checkpoint-owner",
          replacementAgentId: "must-not-spawn",
          phase: "replacement_reserved",
        });
        spawns++;
        return { agentId };
      },
    });
    await expect(
      triggerAgentRecovery({
        agentId: "stale-progress-source",
        healthScore: 20,
      }),
    ).rejects.toThrow(/admitted recovery attempt/);
    expect(spawns).toBe(0);
    expect(getAgentRecoveryHistory("stale-progress-source")[0]).toEqual(
      otherOwner!,
    );
    expect(
      sqlite
        .query(
          "SELECT subject_id FROM agent_recovery_subjects WHERE agent_id = ?",
        )
        .get("must-not-spawn"),
    ).toBeNull();
  });

  test("recovery progress cannot repoint an existing replacement lineage", async () => {
    createRunbook({
      name: "Preserve replacement lineage",
      condition: { maxHealthScore: 40 },
      action: { type: "restart" },
    });
    sqlite
      .query(
        "INSERT INTO agent_recovery_subjects (agent_id, subject_id) VALUES (?, ?)",
      )
      .run("foreign-replacement", "another-source");
    let spawns = 0;
    setRunbookRuntimeForTesting({
      recoverAgent: async (agentId, _action, options) => {
        await options.onProgress!({
          agentId,
          checkpointId: "checkpoint-lineage",
          phase: "checkpoint_persisted",
        });
        await options.onProgress!({
          agentId,
          checkpointId: "checkpoint-lineage",
          replacementAgentId: "foreign-replacement",
          phase: "replacement_reserved",
        });
        spawns++;
        return { agentId };
      },
    });
    const failed = await triggerAgentRecovery({
      agentId: "lineage-source",
      healthScore: 20,
    });
    expect(failed.entries[0]?.status).toBe("interrupted");
    expect(failed.entries[0]?.result?.phase).toBe("checkpoint_persisted");
    expect(spawns).toBe(0);
    expect(
      sqlite
        .query(
          "SELECT subject_id FROM agent_recovery_subjects WHERE agent_id = ?",
        )
        .get("foreign-replacement"),
    ).toEqual({ subject_id: "another-source" });
  });

  test("an older failure result cannot regress a committed lifecycle milestone", async () => {
    createRunbook({
      name: "Monotonic recovery progress",
      condition: { maxHealthScore: 40 },
      action: { type: "restart" },
    });
    setRunbookRuntimeForTesting({
      recoverAgent: async (agentId, _action, options) => {
        await options.onProgress!({
          agentId,
          checkpointId: "monotonic-checkpoint",
          phase: "checkpoint_persisted",
        });
        await options.onProgress!({
          agentId,
          checkpointId: "monotonic-checkpoint",
          replacementAgentId: "monotonic-replacement",
          phase: "replacement_reserved",
        });
        throw Object.assign(
          new Error("ownership changed after durable callback"),
          {
            recoveryResult: {
              agentId,
              checkpointId: "monotonic-checkpoint",
              phase: "checkpoint_persisted",
            },
          },
        );
      },
    });
    const failed = await triggerAgentRecovery({
      agentId: "monotonic-source",
      healthScore: 20,
    });
    expect(failed.entries[0]?.status).toBe("interrupted");
    expect(failed.entries[0]?.result).toEqual({
      agentId: "monotonic-source",
      checkpointId: "monotonic-checkpoint",
      replacementAgentId: "monotonic-replacement",
      phase: "replacement_reserved",
    });
    expect(getAgentRecoveryAdmissionBlocker("monotonic-replacement")?.id).toBe(
      failed.entries[0]?.id,
    );
  });

  test("durable admission includes old unresolved sources beyond the history limit and excludes notifications", async () => {
    createRunbook({
      name: "Old interrupted recovery",
      condition: { maxHealthScore: 40 },
      action: { type: "restart" },
    });
    const completed = await triggerAgentRecovery({
      agentId: "old-held-source",
      healthScore: 20,
    });
    const entry = completed.entries[0]!;
    const interrupted: RecoveryHistoryEntry = {
      ...entry,
      status: "interrupted",
      executedAtMs: 1,
      executedAt: new Date(1).toISOString(),
    };
    delete interrupted.result;
    sqlite
      .query(
        "UPDATE agent_recovery_history SET status = 'interrupted', executed_at_ms = 1, record_json = ? WHERE id = ?",
      )
      .run(JSON.stringify(interrupted), entry.id);
    const insert = sqlite.query(`INSERT INTO agent_recovery_history
      (id, agent_id, runbook_id, runbook_name, action, status, block_reason, reason, explain_json, executed_at, executed_at_ms, record_json)
      SELECT ?, agent_id, runbook_id, runbook_name, action, 'blocked_safety_rail', NULL, reason, explain_json, executed_at, ?, record_json
      FROM agent_recovery_history WHERE id = ?`);
    sqlite
      .transaction(() => {
        for (let i = 0; i < 1_005; i++)
          insert.run(`rec_newer_${i}`, i + 2, entry.id);
      })
      .immediate();
    expect(
      getAgentRecoveryHistory(entry.agentId, 1_000).some(
        (row) => row.id === entry.id,
      ),
    ).toBe(false);
    expect(getAgentRecoveryAdmissionBlocker(entry.agentId)?.id).toBe(entry.id);
    sqlite
      .query("UPDATE agent_recovery_history SET action = 'notify' WHERE id = ?")
      .run(entry.id);
    expect(getAgentRecoveryAdmissionBlocker(entry.agentId)).toBeUndefined();
  });

  test("a recovery capability bypasses only its own active attempt and is revoked afterward", async () => {
    createRunbook({
      name: "Private recovery admission",
      condition: { maxHealthScore: 40 },
      action: { type: "restart" },
    });
    let admission: symbol | undefined;
    setRunbookRuntimeForTesting({
      recoverAgent: async (agentId, _action, options) => {
        admission = options.recoveryAdmission;
        const own = getAgentRecoveryAdmissionBlocker(agentId)!;
        expect(own.status).toBe("running");
        expect(
          getAgentRecoveryAdmissionBlocker(agentId, admission),
        ).toBeUndefined();
        expect(
          getAgentRecoveryAdmissionBlocker(agentId, Symbol("untrusted"))?.id,
        ).toBe(own.id);
        const other: RecoveryHistoryEntry = {
          ...own,
          id: "rec_other_unresolved",
          status: "interrupted",
        };
        sqlite
          .query(`INSERT INTO agent_recovery_history
        (id, agent_id, runbook_id, runbook_name, action, status, block_reason, reason, explain_json, executed_at, executed_at_ms, record_json)
        SELECT ?, agent_id, runbook_id, runbook_name, action, 'interrupted', NULL, reason, explain_json, executed_at, executed_at_ms, ?
        FROM agent_recovery_history WHERE id = ?`)
          .run(other.id, JSON.stringify(other), own.id);
        expect(getAgentRecoveryAdmissionBlocker(agentId, admission)?.id).toBe(
          other.id,
        );
        acknowledgeInterruptedRecovery(
          other.id,
          "operator",
          "Unrelated old attempt reviewed",
        );
        expect(
          getAgentRecoveryAdmissionBlocker(agentId, admission),
        ).toBeUndefined();
        return { agentId };
      },
    });
    const completed = await triggerAgentRecovery({
      agentId: "capability-source",
      healthScore: 20,
    });
    const entry = completed.entries[0]!;
    expect(entry.status).toBe("executed");
    sqlite
      .query(
        "UPDATE agent_recovery_history SET status = 'interrupted' WHERE id = ?",
      )
      .run(entry.id);
    expect(getAgentRecoveryAdmissionBlocker(entry.agentId, admission)?.id).toBe(
      entry.id,
    );
  });

  test("admission storage failure prevents effects and outcome storage failure blocks replay", async () => {
    createRunbook({
      name: "Durable admission",
      condition: { maxHealthScore: 40 },
      action: { type: "interrupt" },
    });
    sqlite.exec(`CREATE TEMP TRIGGER IF NOT EXISTS test_recovery_admission_failure
      BEFORE INSERT ON agent_recovery_history
      WHEN NEW.agent_id = 'write-failure' AND NEW.status = 'running'
      BEGIN SELECT RAISE(FAIL, 'injected admission failure'); END`);
    await expect(
      triggerAgentRecovery({ agentId: "write-failure", healthScore: 20 }),
    ).rejects.toThrow(/injected admission failure/);
    expect(appliedActions).toHaveLength(0);

    sqlite.exec(`CREATE TEMP TRIGGER IF NOT EXISTS test_recovery_outcome_failure
      BEFORE UPDATE OF status ON agent_recovery_history
      WHEN NEW.agent_id = 'lost-outcome' AND NEW.status = 'executed'
      BEGIN SELECT RAISE(FAIL, 'injected outcome failure'); END`);
    await expect(
      triggerAgentRecovery({ agentId: "lost-outcome", healthScore: 20 }),
    ).rejects.toThrow(/injected outcome failure/);
    expect(appliedActions).toHaveLength(1);
    const running = getAgentRecoveryHistory("lost-outcome")[0]!;
    expect(running.status).toBe("running");
    expect(recoverInterruptedRunbookRecoveries()).toBe(0); // Current process is still alive.
    const retry = await triggerAgentRecovery({
      agentId: "lost-outcome",
      healthScore: 20,
    });
    expect(retry.entries[0]?.blockReason).toBe("recovery_in_progress");
    expect(appliedActions).toHaveLength(1);

    // A fresh gateway must quarantine a dead owner's uncertain effect.
    running.executor!.pid = 2_147_483_647;
    sqlite
      .query("UPDATE agent_recovery_history SET record_json = ? WHERE id = ?")
      .run(JSON.stringify(running), running.id);
    expect(recoverInterruptedRunbookRecoveries()).toBe(1);
    const afterRestart = await triggerAgentRecovery({
      agentId: "lost-outcome",
      healthScore: 20,
    });
    expect(afterRestart.entries[0]?.blockReason).toBe("recovery_unresolved");
    expect(appliedActions).toHaveLength(1);
  });

  test("a restarted process with the same PID quarantines uncertain effects without replay", async () => {
    createRunbook({
      name: "PID reuse recovery",
      condition: { maxHealthScore: 40 },
      action: { type: "interrupt" },
    });
    const result = await triggerAgentRecovery({
      agentId: "reused-pid",
      healthScore: 20,
    });
    const entry = result.entries[0]!;
    entry.status = "running";
    entry.executor!.id = "executor-before-container-restart";
    expect(entry.executor!.pid).toBe(process.pid);
    delete entry.result;
    delete entry.completedAt;
    sqlite
      .query(
        "UPDATE agent_recovery_history SET status = 'running', record_json = ? WHERE id = ?",
      )
      .run(JSON.stringify(entry), entry.id);

    const retry = await triggerAgentRecovery({
      agentId: "reused-pid",
      healthScore: 20,
    });
    expect(retry.entries[0]?.blockReason).toBe("recovery_unresolved");
    expect(
      getAgentRecoveryHistory("reused-pid").find((row) => row.id === entry.id)
        ?.status,
    ).toBe("interrupted");
    expect(appliedActions).toHaveLength(1);
  });

  test("abandoned approval creation can be retried but an unlinked approval cannot authorize recovery", async () => {
    createRunbook({
      name: "Approval crash recovery",
      condition: { maxHealthScore: 40 },
      action: { type: "restart", requireApproval: true },
      safetyRails: { cooldownSeconds: 5 },
    });
    const telemetry = { agentId: "orphan-approval", healthScore: 20 };
    const pending = await triggerAgentRecovery(telemetry, { nowMs: 100_000 });
    const orphan = pending.entries[0]!;
    const unlinkedApprovalId = orphan.approvalId!;
    delete orphan.approvalId;
    sqlite
      .query("UPDATE agent_recovery_history SET record_json = ? WHERE id = ?")
      .run(JSON.stringify(orphan), orphan.id);
    expect(recoverInterruptedRunbookRecoveries()).toBe(0); // Live creator is protected.
    orphan.executor!.id = "approval-creator-before-restart";
    sqlite
      .query("UPDATE agent_recovery_history SET record_json = ? WHERE id = ?")
      .run(JSON.stringify(orphan), orphan.id);

    expect(recoverInterruptedRunbookRecoveries()).toBe(1);
    const recovered = getAgentRecoveryHistory(telemetry.agentId)[0]!;
    expect(recovered.status).toBe("failed");
    expect(recovered.error).toMatch(/No recovery action was executed/);
    await decideApproval({
      requestId: unlinkedApprovalId,
      decision: "approved",
      decidedBy: "reviewer",
    });
    await expect(
      triggerAgentRecovery(telemetry, {
        approvalId: unlinkedApprovalId,
        nowMs: 106_000,
      }),
    ).rejects.toThrow(/not bound to a pending recovery/);
    const retry = await triggerAgentRecovery(telemetry, { nowMs: 106_000 });
    expect(retry.entries[0]?.status).toBe("pending_approval");
    expect(retry.entries[0]?.approvalId).not.toBe(unlinkedApprovalId);
    expect(retry.entries[0]?.id).not.toBe(orphan.id);
    expect(appliedActions).toHaveLength(0);
    sqlite
      .query("DELETE FROM approval_requests WHERE id = ?")
      .run(unlinkedApprovalId);
  });

  test("live REST rejects synthetic telemetry, boolean approvals, and missing agents", async () => {
    createRunbook({
      name: "Live evidence",
      condition: { stuckDurationSeconds: 60 },
      action: { type: "interrupt" },
    });
    for (const body of [
      { approved: true },
      { telemetry: { workspaceId: "ws-b", stuckDurationSeconds: 9999 } },
      { actorId: "someone-else" },
    ]) {
      const result = await app.request("/runbooks/agents/ag-1/recover", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(result.status).toBe(400);
    }
    const missing = await app.request("/runbooks/agents/missing/recover", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(missing.status).toBe(404);
    expect(appliedActions).toHaveLength(0);
  });
});
