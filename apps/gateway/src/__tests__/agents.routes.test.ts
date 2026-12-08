/**
 * Tests for agent routes.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  type Agent,
  AgentBusyError,
  type AgentConfig,
  type AgentDriverType,
  BaseDriver,
  type Checkpoint,
  type CheckpointMetadata,
  createDriverOptions,
  DriverRegistry,
  getDriverRegistry,
  type ModelProvider,
  setDriverRegistry,
} from "@flywheel/agent-drivers";
import { Hono } from "hono";
import { LifecycleState } from "../models/agent-state";
import { agents as agentRoutes } from "../routes/agents";
import {
  _clearAgentsForTest,
  _registerAgentForTest,
  captureAgentCheckpointState,
  getManagedAgent,
  interruptAgent,
  listAgents,
  sendMessage,
  spawnAgent,
  terminateAgent,
} from "../services/agent";
import { getAgentState } from "../services/agent-state-machine";
import { getAgentCheckpoints } from "../services/checkpoint";

class SessionDriver extends BaseDriver {
  healthy = true;
  failTermination = false;
  sendError?: Error;
  calls: string[] = [];
  history = new Map<string, unknown[]>();
  waitingForApproval = new Set<string>();

  constructor(type: AgentDriverType) {
    super({
      ...createDriverOptions(type, { driverId: `${type}-default` }),
      stallThresholdMs: 0,
    });
  }

  protected async doHealthCheck() {
    return this.healthy;
  }

  protected async doSpawn(config: AgentConfig): Promise<Agent> {
    this.history.set(config.id, []);
    return {
      id: config.id,
      config,
      driverId: this.driverId,
      driverType: this.driverType,
      activityState: "idle",
      tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      contextHealth: "healthy",
      startedAt: new Date(),
      lastActivityAt: new Date(),
    };
  }

  protected async doSend(agentId: string, content: string) {
    this.calls.push(`send:${agentId}`);
    this.history.get(agentId)!.push({ role: "user", content });
    this.addOutput(agentId, { timestamp: new Date(), type: "text", content });
    if (this.sendError) throw this.sendError;
    return { messageId: crypto.randomUUID(), queued: false };
  }

  override async send(agentId: string, content: string) {
    if (this.waitingForApproval.has(agentId)) throw new AgentBusyError(agentId);
    return super.send(agentId, content);
  }

  waitForApproval(agentId: string) {
    this.waitingForApproval.add(agentId);
    this.updateState(agentId, { activityState: "waiting_input" });
  }

  finishTurn(agentId: string) {
    this.waitingForApproval.delete(agentId);
    this.updateState(agentId, { activityState: "idle" });
  }

  protected async doInterrupt(agentId: string) {
    this.calls.push(`interrupt:${agentId}`);
  }

  protected async doTerminate(agentId: string) {
    this.calls.push(`terminate:${agentId}`);
    if (this.failTermination) throw new Error("backend still running");
  }

  async createCheckpoint(agentId: string): Promise<CheckpointMetadata> {
    const state = await this.getState(agentId);
    return {
      id: "test-checkpoint",
      agentId,
      createdAt: new Date(),
      tokenUsage: state.tokenUsage,
      description: undefined,
      tags: undefined,
    };
  }

  async getCheckpoint(agentId: string): Promise<Checkpoint> {
    return {
      ...(await this.createCheckpoint(agentId)),
      conversationHistory: structuredClone(this.history.get(agentId)!),
      toolState: {},
    };
  }
}

function registerSessionDriver(
  type: AgentDriverType,
  providers: ModelProvider[] = ["claude", "codex", "gemini"],
) {
  const driver = new SessionDriver(type);
  getDriverRegistry().register({
    type,
    factory: async () => driver,
    description: `Test ${type}`,
    defaultCapabilities: driver.getCapabilities(),
    supportedProviders: providers,
  });
  return driver;
}

describe("Agent Routes", () => {
  const app = new Hono().route("/agents", agentRoutes);
  let previousRegistry: DriverRegistry;

  beforeEach(() => {
    _clearAgentsForTest();
    previousRegistry = getDriverRegistry();
    setDriverRegistry(new DriverRegistry());
  });

  afterEach(() => {
    _clearAgentsForTest();
    setDriverRegistry(previousRegistry);
  });

  describe("GET /agents", () => {
    test("returns list of agents with canonical envelope", async () => {
      const res = await app.request("/agents");

      expect(res.status).toBe(200);
      const body = await res.json();
      // Canonical envelope format
      expect(body.object).toBe("list");
      expect(body.data).toBeDefined();
      expect(Array.isArray(body.data)).toBe(true);
      expect(body.requestId).toBeDefined();
      expect(body.timestamp).toBeDefined();
      expect(body.url).toBe("/agents");
    });

    test("returns pagination info in canonical envelope", async () => {
      const res = await app.request("/agents");
      const body = await res.json();

      // Canonical list envelope has hasMore at top level
      expect(typeof body.hasMore).toBe("boolean");
    });

    test("paginates with a stable opaque cursor (no skip/dup)", async () => {
      const ts = new Date("2025-01-01T00:00:00.000Z");

      _registerAgentForTest({ id: "agent_1000_aaaa", createdAt: ts });
      _registerAgentForTest({ id: "agent_1000_bbbb", createdAt: ts });
      _registerAgentForTest({ id: "agent_1000_cccc", createdAt: ts });
      _registerAgentForTest({
        id: "agent_0900_zzzz",
        createdAt: new Date("2024-12-31T23:59:59.000Z"),
      });

      const page1Res = await app.request("/agents?limit=2");
      expect(page1Res.status).toBe(200);
      const page1 = await page1Res.json();
      expect(page1.data.map((a: { agentId: string }) => a.agentId)).toEqual([
        "agent_1000_cccc",
        "agent_1000_bbbb",
      ]);
      expect(page1.hasMore).toBe(true);
      expect(page1.nextCursor).toBeDefined();
      expect(page1.nextCursor).not.toMatch(/^\\d+$/);

      const cursor = encodeURIComponent(page1.nextCursor as string);
      const page2Res = await app.request(`/agents?limit=2&cursor=${cursor}`);
      expect(page2Res.status).toBe(200);
      const page2 = await page2Res.json();
      expect(page2.data.map((a: { agentId: string }) => a.agentId)).toEqual([
        "agent_1000_aaaa",
        "agent_0900_zzzz",
      ]);
      expect(page2.hasMore).toBe(false);
    });
  });

  describe("GET /agents/health-scores", () => {
    test("returns list envelope", async () => {
      const res = await app.request("/agents/health-scores");

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.object).toBe("list");
      expect(Array.isArray(body.data)).toBe(true);
      expect(body.requestId).toBeDefined();
      expect(body.timestamp).toBeDefined();
      expect(body.url).toBe("/agents/health-scores");
    });
  });

  describe("GET /agents/:id/health-score", () => {
    test("returns 404 for non-existent agent", async () => {
      const res = await app.request("/agents/nonexistent-agent/health-score");
      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body.object).toBe("error");
      expect(body.error.code).toBe("AGENT_NOT_FOUND");
    });
  });

  describe("POST /agents - validation", () => {
    test("rejects empty workingDirectory with canonical error envelope", async () => {
      const res = await app.request("/agents", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workingDirectory: "" }),
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      // Canonical error envelope format
      expect(body.object).toBe("error");
      expect(body.error).toBeDefined();
      expect(body.error.code).toBe("VALIDATION_FAILED");
      expect(body.requestId).toBeDefined();
      expect(body.timestamp).toBeDefined();
    });

    test("rejects missing workingDirectory", async () => {
      const res = await app.request("/agents", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });

      expect(res.status).toBe(400);
    });

    test("rejects invalid timeout", async () => {
      const res = await app.request("/agents", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workingDirectory: "/tmp",
          timeout: 100, // Too low, minimum is 1000
        }),
      });

      expect(res.status).toBe(400);
    });
  });

  describe("GET /agents/:id", () => {
    test("returns 404 for non-existent agent with canonical error envelope", async () => {
      const res = await app.request("/agents/nonexistent-agent-id");

      expect(res.status).toBe(404);
      const body = await res.json();
      // Canonical error envelope format
      expect(body.object).toBe("error");
      expect(body.error).toBeDefined();
      expect(body.error.code).toBe("AGENT_NOT_FOUND");
      expect(body.error.severity).toBe("terminal");
      expect(body.error.hint).toBeDefined();
      expect(body.requestId).toBeDefined();
    });
  });

  describe("POST /agents/:id/send", () => {
    test.each([
      new Error("Provider accepted the prompt but lost its response"),
      new AgentBusyError("a-different-agent"),
    ])("preserves recovery for an uncertain send failure: %s", async (error) => {
      const driver = registerSessionDriver("sdk");
      driver.sendError = error;
      const { agentId } = await spawnAgent({ workingDirectory: "/tmp" });
      const response = await app.request(`/agents/${agentId}/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: "user",
          content: "Accepted before failure",
        }),
      });
      expect(response.status).toBe(502);
      expect((await response.json()).error.code).toBe(
        "DRIVER_COMMUNICATION_ERROR",
      );
      expect(driver.history.get(agentId)).toHaveLength(1);
      expect(
        (await getAgentCheckpoints(agentId)).some((checkpoint) =>
          checkpoint.tags?.includes("error"),
        ),
      ).toBe(true);
      await terminateAgent(agentId);
    });

    test.each([
      "working",
      "waiting_input",
    ] as const)("returns conflict for an occupied %s session without disturbing its active turn", async (activity) => {
      const driver = registerSessionDriver("sdk");
      const { agentId } = await spawnAgent({ workingDirectory: "/tmp" });
      await sendMessage(agentId, "user", "Original request");
      if (activity === "waiting_input") driver.waitForApproval(agentId);
      await Bun.sleep(0);
      const before = getAgentState(agentId)!.currentState;
      const transitions = getAgentState(agentId)!.history.length;
      const response = await app.request(`/agents/${agentId}/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "user", content: "Concurrent prompt" }),
      });
      expect(response.status).toBe(409);
      expect((await response.json()).error.code).toBe("AGENT_BUSY");
      expect(getAgentState(agentId)!.currentState).toBe(before);
      expect(getAgentState(agentId)!.history).toHaveLength(transitions);
      expect((await driver.getState(agentId)).activityState).toBe(activity);
      expect(driver.history.get(agentId)).toEqual([
        { role: "user", content: "Original request" },
      ]);
      expect(
        (await getAgentCheckpoints(agentId)).filter((checkpoint) =>
          checkpoint.tags?.includes("SEND_FAILED"),
        ),
      ).toEqual([]);
      driver.finishTurn(agentId);
      await Bun.sleep(0);
      await sendMessage(agentId, "user", "Next accepted request");
      expect(driver.calls.filter((call) => call.startsWith("send:"))).toEqual([
        `send:${agentId}`,
        `send:${agentId}`,
      ]);
      await terminateAgent(agentId);
    });

    test("returns 404 for non-existent agent", async () => {
      const res = await app.request("/agents/nonexistent-agent/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "user", content: "hello" }),
      });

      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body.error.code).toBe("AGENT_NOT_FOUND");
    });
  });

  describe("POST /agents/:id/interrupt", () => {
    test("returns 404 for non-existent agent", async () => {
      const res = await app.request("/agents/nonexistent-agent/interrupt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ signal: "SIGINT" }),
      });

      expect(res.status).toBe(404);
    });
  });

  describe("POST /agents/:id/pause and resume", () => {
    test("blocks prompts with a conflict until resumed without replay", async () => {
      const driver = registerSessionDriver("sdk");
      const { agentId } = await spawnAgent({ workingDirectory: "/tmp" });
      const pause = await app.request(`/agents/${agentId}/pause`, {
        method: "POST",
      });
      expect(pause.status).toBe(200);
      expect((await pause.json()).data.state).toBe("paused");
      const blocked = await app.request(`/agents/${agentId}/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "user", content: "must wait" }),
      });
      expect(blocked.status).toBe(409);
      expect((await blocked.json()).error.code).toBe("AGENT_PAUSED");
      const resume = await app.request(`/agents/${agentId}/resume`, {
        method: "POST",
      });
      expect(resume.status).toBe(200);
      expect((await resume.json()).data.state).toBe("ready");
      expect(driver.calls.filter((call) => call.startsWith("send:"))).toEqual(
        [],
      );
      const sent = await app.request(`/agents/${agentId}/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "user", content: "new instruction" }),
      });
      expect(sent.status).toBe(202);
      expect(driver.calls.filter((call) => call.startsWith("send:"))).toEqual([
        `send:${agentId}`,
      ]);
      await terminateAgent(agentId);
    });

    test("returns not-found errors for an unknown session", async () => {
      for (const action of ["pause", "resume"]) {
        const response = await app.request(`/agents/missing/${action}`, {
          method: "POST",
        });
        expect(response.status).toBe(404);
        expect((await response.json()).error.code).toBe("AGENT_NOT_FOUND");
      }
    });
  });

  describe("DELETE /agents/:id", () => {
    test("returns 404 for non-existent agent", async () => {
      const res = await app.request("/agents/nonexistent-agent", {
        method: "DELETE",
      });

      expect(res.status).toBe(404);
    });
  });

  describe("GET /agents/:id/output", () => {
    test("returns 404 for non-existent agent", async () => {
      const res = await app.request("/agents/nonexistent-agent/output");

      expect(res.status).toBe(404);
    });
  });

  describe("GET /agents/:id/state", () => {
    test("returns 404 for non-existent agent", async () => {
      const res = await app.request("/agents/nonexistent-agent/state");

      expect(res.status).toBe(404);
    });
  });

  describe("Driver Registration", () => {
    test("registerDrivers registers sdk, acp, tmux, and ntm drivers", async () => {
      const { getDriverRegistry } = await import("@flywheel/agent-drivers");
      const { registerDrivers } = await import("../config/drivers");

      registerDrivers();
      const registry = getDriverRegistry();

      expect(registry.has("sdk")).toBe(true);
      expect(registry.has("acp")).toBe(true);
      expect(registry.has("tmux")).toBe(true);
      expect(registry.has("ntm")).toBe(true);
    });

    test("POST /agents respects custom provider and model and captureAgentCheckpointState returns live driver history", async () => {
      const { registerDrivers } = await import("../config/drivers");
      const { captureAgentCheckpointState, sendMessage, terminateAgent } =
        await import("../services/agent");

      registerSessionDriver("ntm", ["codex"]);
      registerDrivers();

      const agentId = `agent_custom_model_${Date.now()}`;
      const spawnRes = await app.request("/agents", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agentId,
          workingDirectory: "/data/projects/flywheel_gateway",
          provider: "codex",
          model: "o4-mini",
          driver: "ntm",
          systemPrompt: "Test multi-provider spawn",
        }),
      });

      expect(spawnRes.status).toBe(201);
      const spawnBody = await spawnRes.json();
      expect(spawnBody.data.agentId).toBe(agentId);

      try {
        const getRes = await app.request(`/agents/${agentId}`);
        expect(getRes.status).toBe(200);
        const getBody = await getRes.json();
        expect(getBody.data.config.provider).toBe("codex");
        expect(getBody.data.config.model).toBe("o4-mini");

        await sendMessage(agentId, "user", "Verify checkpoint state capture");
        const checkpointState = await captureAgentCheckpointState(agentId);
        expect(Array.isArray(checkpointState.conversationHistory)).toBe(true);
        expect(checkpointState.conversationHistory.length).toBeGreaterThan(0);
      } finally {
        await terminateAgent(agentId, false).catch(() => {});
      }
    });
  });

  describe("Mixed-driver sessions", () => {
    test("routes all operations to the owner even when another backend was selected first", async () => {
      const sdk = registerSessionDriver("sdk", ["claude"]);
      const ntm = registerSessionDriver("ntm", ["codex"]);
      const first = await spawnAgent({
        workingDirectory: "/tmp",
        driver: "sdk",
      });
      const second = await spawnAgent({
        workingDirectory: "/tmp",
        driver: "ntm",
        provider: "codex",
      });
      const third = await spawnAgent({
        workingDirectory: "/tmp",
        driver: "sdk",
      });

      // New-spawn health failures must not reroute an already-owned session.
      ntm.healthy = false;
      await getDriverRegistry().selectDriver({ preferredType: "ntm" });
      await sendMessage(second.agentId, "user", "Work in the Codex session");
      const listed = await listAgents({});
      expect(
        listed.agents.find((agent) => agent.agentId === second.agentId)?.state,
      ).toBe("working");
      expect(
        (await captureAgentCheckpointState(second.agentId)).conversationHistory,
      ).toEqual([{ role: "user", content: "Work in the Codex session" }]);
      await interruptAgent(second.agentId);
      expect((await getManagedAgent(second.agentId)).activityState).toBe(
        "idle",
      );
      await terminateAgent(second.agentId);
      expect(ntm.calls).toEqual([
        `send:${second.agentId}`,
        `interrupt:${second.agentId}`,
        `terminate:${second.agentId}`,
      ]);
      expect(sdk.calls).toEqual([]);
      expect((await getManagedAgent(first.agentId)).driverType).toBe("sdk");
      expect(third.driver).toBe("sdk");
      await terminateAgent(first.agentId);
      await terminateAgent(third.agentId);
    });

    test("selects a compatible provider backend instead of sending Codex through Claude", async () => {
      registerSessionDriver("sdk", ["claude"]);
      registerSessionDriver("acp", ["claude"]);
      registerSessionDriver("ntm", ["codex", "gemini"]);
      const spawned = await spawnAgent({
        workingDirectory: "/tmp",
        provider: "codex",
        driver: "sdk",
      });
      expect(spawned.driver).toBe("ntm");
      expect(spawned.provider).toBe("codex");
      await terminateAgent(spawned.agentId);
    });

    test("cleans up failed selection so the same requested ID can be retried", async () => {
      const candidates = ["sdk", "acp", "ntm", "tmux"].map((type) =>
        registerSessionDriver(type as AgentDriverType),
      );
      for (const candidate of candidates) candidate.healthy = false;
      const agentId = `selection-retry-${crypto.randomUUID()}`;
      await expect(
        spawnAgent({ workingDirectory: "/tmp", agentId }),
      ).rejects.toThrow("No suitable driver");
      expect(getAgentState(agentId)).toBeUndefined();
      candidates[0]!.healthy = true;
      expect(
        (await spawnAgent({ workingDirectory: "/tmp", agentId })).agentId,
      ).toBe(agentId);
      await terminateAgent(agentId);
    });

    test("retains a session after failed termination so an operator can retry", async () => {
      const sdk = registerSessionDriver("sdk");
      const { agentId } = await spawnAgent({ workingDirectory: "/tmp" });
      sdk.failTermination = true;
      await expect(terminateAgent(agentId)).rejects.toThrow(
        "backend still running",
      );
      expect((await getManagedAgent(agentId)).id).toBe(agentId);
      expect(getAgentState(agentId)?.currentState).toBe(
        LifecycleState.TERMINATING,
      );
      sdk.failTermination = false;
      await terminateAgent(agentId);
      await expect(getManagedAgent(agentId)).rejects.toThrow("not found");
      expect(getAgentState(agentId)?.currentState).toBe(
        LifecycleState.TERMINATED,
      );
    });

    test("managed snapshots preserve full config without exposing mutable session state", async () => {
      registerSessionDriver("sdk");
      const { agentId } = await spawnAgent({
        workingDirectory: "/tmp",
        systemPrompt: "Keep these instructions",
      });
      const snapshot = await getManagedAgent(agentId);
      snapshot.config.systemPrompt = "Changed outside the service";
      expect((await getManagedAgent(agentId)).config.systemPrompt).toBe(
        "Keep these instructions",
      );
      await terminateAgent(agentId);
    });

    test("rotation capture propagates driver failures instead of using incomplete output", async () => {
      const sdk = registerSessionDriver("sdk");
      const { agentId } = await spawnAgent({ workingDirectory: "/tmp" });
      sdk.getCheckpoint = async () => {
        throw new Error("checkpoint unavailable");
      };
      await expect(
        captureAgentCheckpointState(agentId, { requireDriverCheckpoint: true }),
      ).rejects.toThrow("checkpoint unavailable");
      expect(
        (await captureAgentCheckpointState(agentId)).conversationHistory,
      ).toEqual([]);
      await terminateAgent(agentId);
    });
  });
});
