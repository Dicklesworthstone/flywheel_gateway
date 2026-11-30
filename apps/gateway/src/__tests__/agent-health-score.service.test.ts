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
import { sqlite } from "../db/connection";
import type { AuthContext } from "../middleware/auth";
import { agents as agentRoutes } from "../routes/agents";
import {
  _clearAgentsForTest,
  _registerAgentForTest,
  getAgent,
} from "../services/agent";
import {
  clearAgentErrorEvents,
  recordAgentErrorEvent,
} from "../services/agent-health-score.events";
import {
  calculateCompositeHealthScore,
  getAgentHealthScoreService,
} from "../services/agent-health-score.service";
import {
  clearAllChannels,
  clearAllDeliveries,
  clearAllRules,
  createChannel,
  createRule,
  getDeliveries,
} from "../services/alert-channel.service";

class ContextScoreDriver extends BaseDriver {
  constructor() {
    super({
      ...createDriverOptions("sdk", { driverId: "health-context-fixture" }),
      stallThresholdMs: 0,
    });
  }

  protected async doSpawn(config: AgentConfig): Promise<Agent> {
    const now = new Date();
    return {
      id: config.id,
      config,
      driverId: this.driverId,
      driverType: this.driverType,
      activityState: "idle",
      startedAt: now,
      lastActivityAt: now,
      tokenUsage: {
        promptTokens: 480_000,
        completionTokens: 20_000,
        totalTokens: 500_000,
      },
      contextUsage: { tokens: 5_000, estimated: false },
      contextHealth: "healthy",
    };
  }

  protected async doSend(): Promise<SendResult> {
    throw new Error("Health scoring must not send prompts");
  }

  protected async doInterrupt(): Promise<void> {
    throw new Error("Health scoring must not interrupt work");
  }

  protected async doTerminate(): Promise<void> {
    // No external process is created by this fixture.
  }

  protected async doHealthCheck(): Promise<boolean> {
    return true;
  }

  setUsage(
    agentId: string,
    totalTokens: number,
    contextUsage?: ContextUsage,
  ): void {
    const agent = this.agents.get(agentId)!;
    agent.tokenUsage = {
      promptTokens: totalTokens,
      completionTokens: 0,
      totalTokens,
    };
    if (contextUsage) agent.contextUsage = contextUsage;
    else delete agent.contextUsage;
  }
}

describe("AgentHealthScoreService - composite scoring & endpoints (bd-1x215)", () => {
  beforeEach(() => {
    _clearAgentsForTest();
    clearAgentErrorEvents();
    getAgentHealthScoreService().clearCache();
    clearAllDeliveries();
    clearAllRules();
    clearAllChannels();
  });

  afterEach(() => {
    _clearAgentsForTest();
    clearAgentErrorEvents();
    getAgentHealthScoreService().clearCache();
    clearAllDeliveries();
    clearAllRules();
    clearAllChannels();
  });

  test("returns 100 when all components are healthy", () => {
    const { score, componentScores } = calculateCompositeHealthScore({
      contextUtilization: 0,
      costBurnRate: 1,
      stateHealth: 100,
      errorRate: 0,
      reservationConflicts: 0,
    });

    expect(score).toBe(100);
    expect(componentScores.contextScore).toBe(100);
    expect(componentScores.costScore).toBe(100);
    expect(componentScores.stateScore).toBe(100);
    expect(componentScores.errorScore).toBe(100);
    expect(componentScores.conflictScore).toBe(100);
  });

  test("penalizes fully utilized context headroom", () => {
    const { score } = calculateCompositeHealthScore({
      contextUtilization: 100,
      costBurnRate: 1,
      stateHealth: 100,
      errorRate: 0,
      reservationConflicts: 0,
    });

    // contextScore=0 contributes 0.25*0, others are 100 → 75 total
    expect(score).toBe(75);
  });

  test("unknown context is explicit and excluded from the weighted composite", () => {
    for (const contextUtilization of [
      null,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      const { score, componentScores } = calculateCompositeHealthScore({
        contextUtilization,
        costBurnRate: 2,
        stateHealth: 60,
        errorRate: 3,
        reservationConflicts: 2,
      });
      expect(componentScores.contextScore).toBe(null);
      // The known components contribute 38 of their available 75 points.
      expect(score).toBe(51);
    }
  });

  test("penalizes errors per minute, high cost burn, and reservation conflicts", () => {
    const { score, componentScores } = calculateCompositeHealthScore({
      contextUtilization: 20, // contextScore = 80
      costBurnRate: 2, // costScore = 50
      stateHealth: 60, // stateScore = 60
      errorRate: 3, // errorScore = 40
      reservationConflicts: 2, // conflictScore = 50
    });

    expect(componentScores).toEqual({
      contextScore: 80,
      costScore: 50,
      stateScore: 60,
      errorScore: 40,
      conflictScore: 50,
    });
    // 80*0.25 (20) + 50*0.20 (10) + 60*0.25 (15) + 40*0.20 (8) + 50*0.10 (5) = 58
    expect(score).toBe(58);
  });

  test("computes live agent score, caches with TTL, records DB history, and tracks declining trend", async () => {
    // Exercise migration from the original, non-null numeric history schema.
    sqlite.exec(`CREATE TABLE IF NOT EXISTS agent_health_history (
      id TEXT PRIMARY KEY NOT NULL, agent_id TEXT NOT NULL,
      score INTEGER NOT NULL, band TEXT NOT NULL,
      context_score INTEGER NOT NULL, cost_score INTEGER NOT NULL,
      state_score INTEGER NOT NULL, error_score INTEGER NOT NULL,
      conflict_score INTEGER NOT NULL, recorded_at TEXT NOT NULL
    )`);
    const agentId = `agent_health_test_${Date.now()}`;
    _registerAgentForTest({
      id: agentId,
      createdAt: new Date(),
    });

    const service = getAgentHealthScoreService();

    // First score (healthy)
    const first = await service.getAgentScore(agentId);
    expect(first.score).toBeGreaterThanOrEqual(80);
    expect(first.band).toBe("green");
    expect(first.cache.hit).toBe(false);
    expect(first.components.contextUtilization).toBe(null);
    expect(first.componentScores.contextScore).toBe(null);

    // Cached hit
    const cached = await service.getAgentScore(agentId);
    expect(cached.cache.hit).toBe(true);

    // Inject errors and force refresh to observe declining trend
    recordAgentErrorEvent(agentId, "tool_error");
    recordAgentErrorEvent(agentId, "tool_error");
    const second = await service.getAgentScore(agentId, {
      forceRefresh: true,
    });
    expect(second.score).toBeLessThan(first.score);
    expect(second.trend).toBe("declining");
    expect(second.consecutiveDrops).toBe(1);

    // Verify DB history
    const history = service.getAgentHealthHistory(agentId);
    expect(history.entries.length).toBeGreaterThanOrEqual(2);
    expect(history.trend).toBe("declining");
    expect(
      history.entries.every(
        (entry) => entry.componentScores.contextScore === null,
      ),
    ).toBe(true);
    const stored = sqlite
      .query(
        "SELECT context_known FROM agent_health_history WHERE agent_id = ?",
      )
      .all(agentId) as { context_known: number }[];
    expect(stored.every((entry) => entry.context_known === 0)).toBe(true);
  });

  test("uses active context while lifetime billing grows and persists missing occupancy as unknown", async () => {
    const agentId = `agent_health_context_${crypto.randomUUID()}`;
    const driver = new ContextScoreDriver();
    const { agent } = await driver.spawn({
      id: agentId,
      provider: "claude",
      model: "test-model",
      workingDirectory: "/tmp",
    });
    _registerAgentForTest({ id: agentId, driver, createdAt: agent.startedAt });
    const service = getAgentHealthScoreService();
    const first = await service.getAgentScore(agentId, { forceRefresh: true });
    expect(first.components.contextUtilization).toBe(5);
    expect(first.componentScores.contextScore).toBe(95);
    expect(first.score).toBe(99);
    expect((await getAgent(agentId)).stats.tokensUsed).toBe(500_000);

    driver.setUsage(agentId, 900_000, { tokens: 5_000, estimated: false });
    const moreCompletedWork = await service.getAgentScore(agentId, {
      forceRefresh: true,
    });
    expect(moreCompletedWork.score).toBe(first.score);
    expect(moreCompletedWork.trend).toBe("stable");
    expect((await getAgent(agentId)).stats.tokensUsed).toBe(900_000);

    driver.setUsage(agentId, 900_000, { tokens: 90_000, estimated: true });
    const pressure = await service.getAgentScore(agentId, {
      forceRefresh: true,
    });
    expect(pressure.components.contextUtilization).toBe(90);
    expect(pressure.score).toBe(78);

    driver.setUsage(agentId, 900_000);
    const unknown = await service.getAgentScore(agentId, {
      forceRefresh: true,
    });
    expect(unknown.components.contextUtilization).toBe(null);
    expect(unknown.componentScores.contextScore).toBe(null);
    expect(unknown.score).toBe(100);
    service.clearCache(agentId);
    const history = service.getAgentHealthHistory(agentId);
    expect(
      history.entries.some(
        (entry) => entry.componentScores.contextScore === null,
      ),
    ).toBe(true);
    expect(
      history.entries.some(
        (entry) => entry.componentScores.contextScore === 95,
      ),
    ).toBe(true);
  });

  test("serves GET /agents/health-scores, GET /agents/:agentId/health-score, and GET /agents/:agentId/health-history", async () => {
    const agentId = `agent_health_http_${Date.now()}`;
    _registerAgentForTest({
      id: agentId,
      createdAt: new Date(),
    });

    const app = new Hono<{ Variables: { auth?: AuthContext } }>();
    app.use("*", async (c, next) => {
      c.set("auth", {
        isAdmin: true,
        userId: "health-reviewer",
        workspaceIds: [],
      });
      await next();
    });
    app.route("/agents", agentRoutes);

    const singleRes = await app.request(`/agents/${agentId}/health-score`);
    expect(singleRes.status).toBe(200);
    const singleBody = await singleRes.json();
    expect(singleBody.data.agentId).toBe(agentId);
    expect(typeof singleBody.data.score).toBe("number");
    expect(singleBody.data.components.contextUtilization).toBe(null);
    expect(singleBody.data.componentScores.contextScore).toBe(null);

    const listRes = await app.request("/agents/health-scores");
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    expect(Array.isArray(listBody.data)).toBe(true);
    expect(
      listBody.data.some(
        (item: { agentId: string }) => item.agentId === agentId,
      ),
    ).toBe(true);

    const historyRes = await app.request(
      `/agents/${agentId}/health-history?limit=10`,
    );
    expect(historyRes.status).toBe(200);
    const historyBody = await historyRes.json();
    expect(historyBody.data.agentId).toBe(agentId);
    expect(historyBody.data.entries.length).toBeGreaterThanOrEqual(1);
    expect(historyBody.data.entries[0].componentScores.contextScore).toBe(null);
  });

  test("triggers alert channel routing when agent experiences 3 consecutive drops", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response("ok", { status: 200 })) as unknown as typeof fetch;

    try {
      const ch = createChannel({
        name: "Health Alert Channel",
        type: "webhook",
        config: { url: "https://hooks.example.com/health-alerts" },
      });
      createRule({
        name: "Agent Health Alerts",
        condition: { categories: ["agent_health"] },
        channelIds: [ch.id],
      });

      const agentId = `agent_health_alert_${Date.now()}`;
      _registerAgentForTest({
        id: agentId,
        createdAt: new Date(),
      });

      const service = getAgentHealthScoreService();
      await service.getAgentScore(agentId, { forceRefresh: true });

      // Drop 1
      recordAgentErrorEvent(agentId, "err1");
      await service.getAgentScore(agentId, { forceRefresh: true });

      // Drop 2
      recordAgentErrorEvent(agentId, "err2");
      await service.getAgentScore(agentId, { forceRefresh: true });

      // Drop 3 -> triggers declining_trend alert
      recordAgentErrorEvent(agentId, "err3");
      const fourth = await service.getAgentScore(agentId, {
        forceRefresh: true,
      });
      expect(fourth.consecutiveDrops).toBe(3);

      await Bun.sleep(25);
      const deliveries = getDeliveries({ channelId: ch.id });
      expect(deliveries.length).toBeGreaterThanOrEqual(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
