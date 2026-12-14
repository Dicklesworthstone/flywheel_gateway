import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  type Agent,
  type AgentConfig,
  type AgentEvent,
  BaseDriver,
  createDriverOptions,
  DriverRegistry,
  getDriverRegistry,
  setDriverRegistry,
  type TokenUsage,
  type UsageEvent,
} from "@flywheel/agent-drivers";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { db } from "../db/connection";
import { costRecords, modelRateCards } from "../db/schema";
import { agents as agentRoutes } from "../routes/agents";
import {
  _clearAgentsForTest,
  getManagedAgent,
  sendMessage,
  spawnAgent,
  terminateAgent,
} from "../services/agent";
import {
  reconcileAgentUsage,
  recordAgentUsage,
} from "../services/agent-cost.service";
import {
  clearBudgetData,
  createBudget,
  getBudgetAlerts,
} from "../services/budget.service";
import {
  clearCostCapsForTesting,
  evaluateWorkspaceCostCap,
  recordWorkspaceSpend,
  upsertCostCapPolicy,
} from "../services/cost-cap.service";
import {
  clearCostData,
  getRateCard,
  recordCost,
  upsertRateCard,
} from "../services/cost-tracker.service";
import {
  kvClearNamespace,
  kvGetAll,
  kvSet,
} from "../services/kv-persistence.service";

const FIXTURE_EFFECTIVE_DATE = new Date("2025-01-01T00:00:00Z");

class MeteredDriver extends BaseDriver {
  sends = 0;
  spawns = 0;
  outputBacklog = 0;
  supportsMetering = true;
  usage: TokenUsage = {
    promptTokens: 1000,
    completionTokens: 0,
    totalTokens: 1000,
  };
  usageEvents: UsageEvent[] = [];

  constructor() {
    super({
      ...createDriverOptions("mock", { driverId: "metered-test" }),
      stallThresholdMs: 0,
    });
  }

  override getCapabilities() {
    return {
      ...super.getCapabilities(),
      usageAccounting: this.supportsMetering,
    };
  }

  protected async doHealthCheck() {
    return true;
  }
  protected async doSpawn(config: AgentConfig): Promise<Agent> {
    this.spawns++;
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
  protected async doSend(agentId: string) {
    this.sends++;
    for (let index = 0; index < this.outputBacklog; index++) {
      this.addOutput(agentId, {
        timestamp: new Date(),
        type: "text",
        content: `Output ${index}`,
      });
    }
    this.updateTokenUsage(agentId, this.usage);
    this.updateState(agentId, { activityState: "idle" });
    return { messageId: crypto.randomUUID(), queued: false };
  }
  protected async doInterrupt() {}
  protected async doTerminate() {}
  protected override emitEvent(agentId: string, event: AgentEvent) {
    if (event.type === "usage") this.usageEvents.push(event);
    super.emitEvent(agentId, event);
  }
}

async function waitUntil(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("Usage did not reach its durable state");
}

describe("Live agent cost controls", () => {
  const app = new Hono().route("/agents", agentRoutes);
  let previousRegistry: DriverRegistry;
  let driver: MeteredDriver;
  const liveAgents: string[] = [];

  beforeEach(async () => {
    delete process.env["GATEWAY_ADMIN_KEY"];
    _clearAgentsForTest();
    previousRegistry = getDriverRegistry();
    setDriverRegistry(new DriverRegistry());
    driver = new MeteredDriver();
    getDriverRegistry().register({
      type: "mock",
      factory: async () => driver,
      description: "Metered test driver",
      defaultCapabilities: driver.getCapabilities(),
      supportedProviders: ["claude", "codex", "gemini"],
    });
    clearCostCapsForTesting();
    await clearBudgetData();
    await clearCostData();
    kvClearNamespace("agent_usage_pending");
    kvClearNamespace("agent_cost_throttle");
    await upsertRateCard({
      model: "billing-fixture",
      provider: "anthropic",
      promptCostPer1kTokens: 100_000,
      completionCostPer1kTokens: 200_000,
      effectiveDate: FIXTURE_EFFECTIVE_DATE,
    });
  });

  afterEach(async () => {
    for (const agentId of liveAgents.splice(0))
      await terminateAgent(agentId).catch(() => {});
    _clearAgentsForTest();
    setDriverRegistry(previousRegistry);
    clearCostCapsForTesting();
    await clearBudgetData();
    await clearCostData();
    kvClearNamespace("agent_usage_pending");
    kvClearNamespace("agent_cost_throttle");
  });

  async function spawn(workspaceId: string, model = "billing-fixture") {
    const result = await spawnAgent({
      workingDirectory: "/tmp",
      workspaceId,
      model,
      driver: "mock",
    });
    liveAgents.push(result.agentId);
    return result.agentId;
  }

  test("real driver usage populates costs and blocks both REST send and spawn at the workspace cap", async () => {
    upsertCostCapPolicy({
      workspaceId: "live-cap",
      softCapUsd: 0.5,
      hardCapUsd: 1,
      actions: { onSoftCap: "notify", onHardCap: "pause" },
    });
    const response = await app.request("/agents", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        workingDirectory: "/tmp",
        workspaceId: "live-cap",
        model: "billing-fixture",
        driver: "mock",
      }),
    });
    expect(response.status).toBe(201);
    const body = await response.json();
    const agentId = body.data.agentId as string;
    liveAgents.push(agentId);
    expect((await getManagedAgent(agentId)).config.workspaceId).toBe(
      "live-cap",
    );
    await sendMessage(agentId, "user", "Use one unit of budget");
    await waitUntil(() => db.select().from(costRecords).all().length === 1);
    await reconcileAgentUsage();

    const record = db.select().from(costRecords).get()!;
    expect(record.projectId).toBe("live-cap");
    expect(record.provider).toBe("anthropic");
    expect(record.totalCostUnits).toBe(100_000);
    expect(
      (await evaluateWorkspaceCostCap({ workspaceId: "live-cap" })).allowed,
    ).toBe(false);

    const blocked = await app.request(`/agents/${agentId}/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "user",
        content: "This must not reach the driver",
      }),
    });
    expect(blocked.status).toBe(429);
    expect((await blocked.json()).error.code).toBe("QUOTA_EXCEEDED");
    await expect(spawn("live-cap")).rejects.toMatchObject({
      code: "QUOTA_EXCEEDED",
    });
    expect(driver.sends).toBe(1);
    expect(driver.spawns).toBe(1);
  });

  test("immediate resend cannot bypass a cap while output events delay the monitor", async () => {
    upsertCostCapPolicy({
      workspaceId: "backlog-cap",
      softCapUsd: 0.5,
      hardCapUsd: 1,
      actions: { onSoftCap: "notify", onHardCap: "pause" },
    });
    const agentId = await spawn("backlog-cap");
    driver.outputBacklog = 2000;
    await sendMessage(agentId, "user", "Consume the available budget");
    // Deliberately do not wait for a cost row or the event monitor to catch up.
    await expect(
      sendMessage(agentId, "user", "Must be blocked immediately"),
    ).rejects.toMatchObject({ code: "QUOTA_EXCEEDED" });
    expect(driver.sends).toBe(1);
    expect(db.select().from(costRecords).all()).toHaveLength(1);
  });

  test("cost controls reject backends without provider metering on spawn and existing sessions", async () => {
    const agentId = await spawn("unmetered-workspace");
    driver.supportsMetering = false;
    upsertCostCapPolicy({
      workspaceId: "unmetered-workspace",
      softCapUsd: 0.5,
      hardCapUsd: 1,
      actions: { onSoftCap: "notify", onHardCap: "pause" },
    });
    await expect(
      sendMessage(agentId, "user", "Unmetered work"),
    ).rejects.toMatchObject({ code: "COST_ACCOUNTING_UNAVAILABLE" });
    await expect(spawn("unmetered-workspace")).rejects.toMatchObject({
      code: "COST_ACCOUNTING_UNAVAILABLE",
    });
    expect(driver.sends).toBe(0);
    expect(driver.spawns).toBe(1);
  });

  test("journal replay after a committed charge never duplicates cost or threshold alerts", async () => {
    const budget = await createBudget({
      name: "Workspace budget",
      projectId: "replay-workspace",
      period: "daily",
      amountUnits: 100_000,
      actionOnExceed: "block",
      alertThresholds: [100],
    });
    const agentId = await spawn("replay-workspace");
    await sendMessage(agentId, "user", "Consume budget");
    await waitUntil(() => driver.usageEvents.length === 1);
    const event = driver.usageEvents[0]!;
    const config = (await getManagedAgent(agentId)).config;
    await Promise.all([
      recordAgentUsage(event, config),
      recordAgentUsage(event, config),
    ]);

    // Simulate a crash after the cost row/alert commits but before receipt deletion.
    kvSet(
      "agent_usage_pending",
      event.eventId,
      {
        workspaceId: "replay-workspace",
        event: { ...event, timestamp: event.timestamp.toISOString() },
      },
      { required: true },
    );
    await reconcileAgentUsage();
    await recordAgentUsage(event, config);
    expect(db.select().from(costRecords).all()).toHaveLength(1);
    expect(await getBudgetAlerts({ budgetId: budget.id })).toHaveLength(1);
    expect(kvGetAll("agent_usage_pending")).toHaveLength(0);
    await expect(
      sendMessage(agentId, "user", "Over budget"),
    ).rejects.toMatchObject({ code: "QUOTA_EXCEEDED" });
  });

  test("unknown model usage remains durable and blocks further work until a rate card is supplied", async () => {
    const model = `unpriced-${crypto.randomUUID()}`;
    const agentId = await spawn("unpriced-workspace", model);
    await sendMessage(
      agentId,
      "user",
      "First request reports an unknown model",
    );
    await waitUntil(() => kvGetAll("agent_usage_pending").length === 1);
    await expect(
      sendMessage(agentId, "user", "Cannot be free"),
    ).rejects.toMatchObject({ code: "COST_ACCOUNTING_UNAVAILABLE" });
    expect(driver.sends).toBe(1);
    expect(db.select().from(costRecords).all()).toHaveLength(0);

    await upsertRateCard({
      model,
      provider: "anthropic",
      promptCostPer1kTokens: 10_000,
      completionCostPer1kTokens: 20_000,
      effectiveDate: FIXTURE_EFFECTIVE_DATE,
    });
    await reconcileAgentUsage();
    expect(kvGetAll("agent_usage_pending")).toHaveLength(0);
    expect(db.select().from(costRecords).get()?.totalCostUnits).toBe(10_000);
    await sendMessage(agentId, "user", "Resume accounted execution");
    await waitUntil(() => db.select().from(costRecords).all().length === 2);
    expect(driver.sends).toBe(2);
  });

  test("cache reads use the configured cached rate without charging the same prompt tokens twice", async () => {
    await upsertRateCard({
      model: "billing-fixture",
      provider: "anthropic",
      promptCostPer1kTokens: 100_000,
      completionCostPer1kTokens: 200_000,
      cachedPromptCostPer1kTokens: 10_000,
      effectiveDate: FIXTURE_EFFECTIVE_DATE,
    });
    const agentId = await spawn("cached-workspace");
    driver.usage = {
      promptTokens: 1000,
      cachedTokens: 900,
      completionTokens: 0,
      totalTokens: 1000,
    };
    await sendMessage(agentId, "user", "Read the cache");
    await reconcileAgentUsage();
    const record = db.select().from(costRecords).get()!;
    expect(record.promptTokens).toBe(1000);
    expect(record.cachedTokens).toBe(900);
    expect(record.promptCostUnits).toBe(10_000);
    expect(record.cachedCostUnits).toBe(9_000);
    expect(record.totalCostUnits).toBe(19_000);
  });

  test("missing cache-write pricing remains durable and resumes after explicit TTL rates are configured", async () => {
    const agentId = await spawn("cache-write-workspace");
    driver.usage = {
      promptTokens: 1000,
      cacheCreationTokens: 10,
      cacheCreation1hTokens: 2,
      completionTokens: 0,
      totalTokens: 1000,
    };
    await sendMessage(agentId, "user", "Provider reports a cache write");
    expect(
      kvGetAll<{ event: UsageEvent }>("agent_usage_pending")[0]?.value.event
        .usage.cacheCreationTokens,
    ).toBe(10);
    await expect(
      sendMessage(agentId, "user", "Do not underprice the preceding request"),
    ).rejects.toMatchObject({ code: "COST_ACCOUNTING_UNAVAILABLE" });
    expect(driver.sends).toBe(1);
    expect(db.select().from(costRecords).all()).toHaveLength(0);

    await upsertRateCard({
      model: "billing-fixture",
      provider: "anthropic",
      promptCostPer1kTokens: 100_000,
      completionCostPer1kTokens: 200_000,
      cacheCreationCostPer1kTokens: 125_000,
      cacheCreation1hCostPer1kTokens: 200_000,
      effectiveDate: FIXTURE_EFFECTIVE_DATE,
    });
    await reconcileAgentUsage();
    expect(kvGetAll("agent_usage_pending")).toHaveLength(0);
    const record = db.select().from(costRecords).get()!;
    expect(record.cacheCreationTokens).toBe(10);
    expect(record.cacheCreation1hTokens).toBe(2);
    expect(record.cacheCreationCostUnits).toBe(1_400);
    expect(record.totalCostUnits).toBe(100_400);
    await sendMessage(agentId, "user", "Resume with configured write pricing");
    await reconcileAgentUsage();
    expect(driver.sends).toBe(2);
    expect(db.select().from(costRecords).all()).toHaveLength(2);
  });

  test("global budgets apply across workspaces while scoped and expired budgets stay isolated", async () => {
    await createBudget({
      name: "Other workspace",
      projectId: "unrelated",
      period: "daily",
      amountUnits: 1,
      actionOnExceed: "block",
    });
    await recordCost({
      model: "billing-fixture",
      provider: "anthropic",
      projectId: "unrelated",
      promptTokens: 1000,
      completionTokens: 0,
      success: true,
    });
    await createBudget({
      name: "Expired",
      period: "daily",
      amountUnits: 1,
      actionOnExceed: "block",
      effectiveDate: new Date(Date.now() - 2000),
      expiresAt: new Date(Date.now() - 1000),
    });
    const first = await spawn("workspace-a");
    await createBudget({
      name: "Global",
      period: "daily",
      amountUnits: 200_000,
      actionOnExceed: "block",
    });
    await sendMessage(first, "user", "Reach global cap");
    await waitUntil(() => db.select().from(costRecords).all().length === 2);
    await reconcileAgentUsage();
    await expect(spawn("workspace-b")).rejects.toMatchObject({
      code: "QUOTA_EXCEEDED",
    });
    expect(driver.spawns).toBe(1);
  });

  test("global throttles cannot be bypassed by switching workspaces", async () => {
    await createBudget({
      name: "Global throttle",
      period: "daily",
      amountUnits: 105_000,
      actionOnExceed: "throttle",
    });
    await createBudget({
      name: "Stricter project throttle",
      projectId: "throttle-a",
      period: "daily",
      amountUnits: 100_000,
      actionOnExceed: "throttle",
    });
    await recordCost({
      model: "billing-fixture",
      provider: "anthropic",
      projectId: "throttle-a",
      promptTokens: 1000,
      completionTokens: 0,
      success: true,
    });
    await spawn("throttle-a");
    await expect(spawn("throttle-b")).rejects.toMatchObject({
      code: "RATE_LIMITED",
    });
    expect(driver.spawns).toBe(1);
  });

  test("daily, weekly and monthly caps use persisted period spend", async () => {
    const at = (value: string) => new Date(value).getTime();
    for (const [period, nextPeriod] of [
      ["daily", "2026-11-01T00:00:00Z"],
      ["weekly", "2026-11-01T00:00:00Z"],
      ["monthly", "2026-11-01T00:00:00Z"],
    ] as const) {
      const workspaceId = `period-${period}`;
      upsertCostCapPolicy({
        workspaceId,
        period,
        softCapUsd: 0.5,
        hardCapUsd: 1,
        actions: { onSoftCap: "notify", onHardCap: "queue" },
      });
      await recordWorkspaceSpend({
        workspaceId,
        amountUsd: 0.25,
        nowMs: at("2026-10-31T23:58:00Z"),
      });
      await recordCost({
        model: "billing-fixture",
        provider: "anthropic",
        projectId: workspaceId,
        timestamp: new Date("2026-10-31T23:59:00Z"),
        promptTokens: 1000,
        completionTokens: 0,
        success: true,
      });
      const before = await evaluateWorkspaceCostCap({
        workspaceId,
        nowMs: at("2026-10-31T23:59:30Z"),
      });
      expect(before.currentSpendUsd).toBe(1.25);
      expect(before.allowed).toBe(false);
      expect(before.action).toBe("queue");
      const after = await evaluateWorkspaceCostCap({
        workspaceId,
        nowMs: at(nextPeriod),
      });
      expect(after.currentSpendUsd).toBe(0);
      expect(after.allowed).toBe(true);
    }
  });

  test("uses known aliases and longest matching dated model, without guessing new-generation prices", async () => {
    const fixtureIds: string[] = [];
    try {
      const sonnet = await upsertRateCard({
        model: "claude-sonnet-4",
        provider: "anthropic",
        promptCostPer1kTokens: 12_000,
        completionCostPer1kTokens: 24_000,
        effectiveDate: FIXTURE_EFFECTIVE_DATE,
      });
      fixtureIds.push(sonnet.id);
      const mini = await upsertRateCard({
        model: "gpt-4o-mini",
        provider: "openai",
        promptCostPer1kTokens: 2_000,
        completionCostPer1kTokens: 8_000,
        effectiveDate: FIXTURE_EFFECTIVE_DATE,
      });
      fixtureIds.push(mini.id);
      expect(await getRateCard("claude-sonnet-4", "anthropic")).toEqual(sonnet);
      expect(await getRateCard("sonnet-4", "anthropic")).toEqual(sonnet);
      expect(
        await getRateCard("claude-sonnet-4-20250514", "anthropic"),
      ).toEqual(sonnet);
      expect(
        await getRateCard("claude-sonnet-4-5", "anthropic"),
      ).toBeUndefined();
      expect(await getRateCard("gpt-4o-mini", "openai")).toEqual(mini);
      expect(await getRateCard("gpt-4o-mini-2024-07-18", "openai")).toEqual(
        mini,
      );
    } finally {
      for (const id of fixtureIds) {
        await db.delete(modelRateCards).where(eq(modelRateCards.id, id));
      }
    }
  });

  test("an immutable source ID rejects conflicting replays", async () => {
    const input = {
      eventId: crypto.randomUUID(),
      timestamp: new Date("2026-10-31T23:59:00Z"),
      model: "billing-fixture",
      provider: "anthropic" as const,
      promptTokens: 1000,
      completionTokens: 0,
      success: true,
    };
    const recorded = await recordCost(input);
    await expect(recordCost({ ...input, promptTokens: 2000 })).rejects.toThrow(
      "different contents",
    );
    expect(
      db.select().from(costRecords).where(eq(costRecords.id, recorded.id)).get()
        ?.promptTokens,
    ).toBe(1000);
  });
});
