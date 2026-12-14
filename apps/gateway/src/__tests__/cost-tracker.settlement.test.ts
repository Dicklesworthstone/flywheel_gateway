import { Database } from "bun:sqlite";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import type { AgentConfig, UsageEvent } from "@flywheel/agent-drivers";
import { eq, sql } from "drizzle-orm";
import {
  CostEstimateResponseSchema,
  CostRecordListResponseSchema,
  CostRecordResponseSchema,
  RateCardSchema,
} from "../api/schemas";
import { db, sqlite } from "../db/connection";
import { agents, costRecords, modelRateCards } from "../db/schema";
import { costAnalytics } from "../routes/cost-analytics";
import {
  authorizeAgentCost,
  reconcileAgentUsage,
  recordAgentUsage,
} from "../services/agent-cost.service";
import { clearBudgetData, createBudget } from "../services/budget.service";
import {
  acceptBuiltinRateCard,
  calculateCost,
  clearCostData,
  estimateCost,
  getCostRecords,
  getRateCard,
  recordCost,
  upsertRateCard,
} from "../services/cost-tracker.service";
import { kvClearNamespace, kvGetAll } from "../services/kv-persistence.service";

const NOW = new Date("2026-06-01T12:00:00.123Z");
const RATES = {
  provider: "anthropic" as const,
  promptCostPer1kTokens: 10_000,
  completionCostPer1kTokens: 20_000,
  cachedPromptCostPer1kTokens: 1_000,
  cacheCreationCostPer1kTokens: 12_500,
  cacheCreation1hCostPer1kTokens: 20_000,
};
const TOKENS = {
  promptTokens: 600,
  completionTokens: 50,
  cachedTokens: 200,
  cacheCreationTokens: 300,
  cacheCreation1hTokens: 100,
};

interface PendingUsage {
  workspaceId: string;
  event: Omit<UsageEvent, "timestamp"> & { timestamp: string };
}

describe("Approved usage settlement", () => {
  let savedCards: Array<typeof modelRateCards.$inferSelect> = [];
  const fixtureAgentIds: string[] = [];

  beforeEach(async () => {
    setSystemTime(NOW);
    savedCards = db.select().from(modelRateCards).all();
    db.delete(modelRateCards).where(sql`1 = 1`).run();
    await clearCostData();
    await clearBudgetData();
    kvClearNamespace("agent_usage_pending");
  });

  afterEach(async () => {
    setSystemTime();
    await clearCostData();
    await clearBudgetData();
    kvClearNamespace("agent_usage_pending");
    for (const id of fixtureAgentIds.splice(0))
      db.delete(agents).where(eq(agents.id, id)).run();
    db.delete(modelRateCards).where(sql`1 = 1`).run();
    if (savedCards.length > 0)
      db.insert(modelRateCards).values(savedCards).run();
  });

  function usage(model: string, timestamp = NOW) {
    const id = `settlement-agent-${crypto.randomUUID()}`;
    fixtureAgentIds.push(id);
    db.insert(agents)
      .values({
        id,
        repoUrl: "/tmp/settlement",
        task: "Usage settlement regression",
        model,
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
    const config: AgentConfig = {
      id,
      provider: "claude",
      model,
      workingDirectory: "/tmp/settlement",
      workspaceId: `settlement-workspace-${id}`,
    };
    const event: UsageEvent = {
      type: "usage",
      eventId: crypto.randomUUID(),
      agentId: id,
      timestamp: new Date(timestamp),
      provider: "claude",
      model,
      usage: { ...TOKENS, totalTokens: 650 },
      success: true,
    };
    return { config, event };
  }

  test("empty prices permit labeled estimates while usage stays pending until approved and settles once", async () => {
    expect(db.select().from(modelRateCards).all()).toHaveLength(0);
    const model = "claude-sonnet-4";
    const estimate = await estimateCost(model, "anthropic", 1000, 0);
    expect(estimate).toMatchObject({
      kind: "estimate",
      promptCostUnits: 300,
      totalCostUnits: 300,
      pricing: { usageTimestamp: NOW, rateCard: { model, source: "estimate" } },
    });
    expect(await getRateCard(model, "anthropic")).toBeUndefined();
    await expect(calculateCost(model, "anthropic", 1000, 0)).rejects.toThrow();
    const { config, event } = usage(model);
    await createBudget({
      name: "Unapproved prices cannot authorize work",
      projectId: config.workspaceId ?? config.workingDirectory,
      period: "daily",
      amountUnits: 1_000_000,
      actionOnExceed: "block",
    });
    await expect(authorizeAgentCost(config, "spawn")).rejects.toMatchObject({
      code: "COST_RATE_CARD_MISSING",
    });
    await expect(recordAgentUsage(event, config)).rejects.toThrow();
    const pending = kvGetAll<PendingUsage>("agent_usage_pending");
    expect(pending).toHaveLength(1);
    expect(pending[0]?.value.event).toEqual({
      ...event,
      timestamp: NOW.toISOString(),
    });
    expect(db.select().from(costRecords).all()).toHaveLength(0);
    await expect(reconcileAgentUsage()).rejects.toMatchObject({
      code: "COST_ACCOUNTING_UNAVAILABLE",
    });
    const approved = await upsertRateCard({
      model,
      ...RATES,
      effectiveDate: NOW,
    });
    await Promise.all([
      reconcileAgentUsage(config.workspaceId),
      recordAgentUsage(event, config),
      recordAgentUsage(event, config),
    ]);
    await reconcileAgentUsage();
    expect(kvGetAll("agent_usage_pending")).toHaveLength(0);
    const records = await getCostRecords({ model });
    expect(records.records).toHaveLength(1);
    expect(records.records[0]).toMatchObject({
      id: `usage_${event.eventId}`,
      totalCostUnits: 6_700,
      pricing: {
        usageTimestamp: NOW,
        rateCard: { id: approved.id, source: "configured", model },
      },
    });
    expect(db.select().from(costRecords).get()).toMatchObject({
      pricingTimestamp: NOW,
      rateCardId: approved.id,
      rateCardSource: "configured",
    });
  });

  test("explicit built-in acceptance records its own approval interval and provenance", async () => {
    const model = "claude-sonnet-4";
    const estimate = await estimateCost(model, "anthropic", 1000, 0);
    const expiresAt = new Date(NOW.getTime() + 1000);
    const accepted = await acceptBuiltinRateCard(model, "anthropic", {
      effectiveDate: NOW,
      expiresAt,
    });
    expect(accepted.source).toBe("accepted_builtin");
    expect(accepted.builtinId).toBe(estimate.pricing.rateCard.builtinId);
    expect(accepted.builtinId).toBeTruthy();
    expect(accepted.id).not.toBe(estimate.pricing.rateCard.id);
    expect(accepted.effectiveDate).toEqual(NOW);
    expect(accepted.expiresAt).toEqual(expiresAt);
    expect(
      await getRateCard(model, "anthropic", new Date(NOW.getTime() - 1)),
    ).toBeUndefined();
    const record = await recordCost({
      eventId: crypto.randomUUID(),
      timestamp: NOW,
      model,
      provider: "anthropic",
      promptTokens: 1000,
      completionTokens: 0,
      success: true,
    });
    expect(record.totalCostUnits).toBe(300);
    expect(record.pricing).toEqual({ usageTimestamp: NOW, rateCard: accepted });
    expect(await getRateCard("sonnet-4", "anthropic", NOW)).toEqual(accepted);
    expect(await getRateCard(model, "anthropic", expiresAt)).toBeUndefined();
  });

  test("a warm cache crosses expiry, an unpriced gap, and scheduled activation for exact, alias and dated models", async () => {
    const model = "claude-sonnet-4";
    const expiresAt = new Date(NOW.getTime() + 1000);
    const activation = new Date(NOW.getTime() + 2000);
    const old = await upsertRateCard({
      model,
      ...RATES,
      effectiveDate: new Date(NOW.getTime() - 1000),
      expiresAt,
    });
    const next = await upsertRateCard({
      model,
      ...RATES,
      promptCostPer1kTokens: 30_000,
      effectiveDate: activation,
    });
    const requests = [model, "sonnet-4", "claude-sonnet-4-20250514"];
    for (const requested of requests) {
      expect(await getRateCard(requested, "anthropic")).toEqual(old);
      const record = await recordCost({
        eventId: crypto.randomUUID(),
        timestamp: NOW,
        model: requested,
        provider: "anthropic",
        promptTokens: 1000,
        completionTokens: 0,
        success: true,
      });
      expect(record).toMatchObject({
        model: requested,
        totalCostUnits: 10_000,
        pricing: { usageTimestamp: NOW, rateCard: old },
      });
    }
    // No writes invalidate the cache after warming; both changes occur within TTL.
    setSystemTime(expiresAt);
    for (const requested of requests) {
      expect(await getRateCard(requested, "anthropic")).toBeUndefined();
      await expect(
        recordCost({
          eventId: crypto.randomUUID(),
          timestamp: expiresAt,
          model: requested,
          provider: "anthropic",
          promptTokens: 1000,
          completionTokens: 0,
          success: true,
        }),
      ).rejects.toThrow();
    }
    expect(db.select().from(costRecords).all()).toHaveLength(3);
    // A separate writer changes the scheduled revision without invalidating
    // this process's cache. Activation must refresh, not just select cached history.
    db.update(modelRateCards)
      .set({ promptCostPer1kTokens: 40_000 })
      .where(eq(modelRateCards.id, next.id))
      .run();
    const refreshedNext = { ...next, promptCostPer1kTokens: 40_000 };
    setSystemTime(activation);
    for (const requested of requests) {
      expect(await getRateCard(requested, "anthropic")).toEqual(refreshedNext);
      const record = await recordCost({
        eventId: crypto.randomUUID(),
        timestamp: activation,
        model: requested,
        provider: "anthropic",
        promptTokens: 1000,
        completionTokens: 0,
        success: true,
      });
      expect(record).toMatchObject({
        model: requested,
        totalCostUnits: 40_000,
        pricing: { usageTimestamp: activation, rateCard: refreshedNext },
      });
    }
    expect(db.select().from(costRecords).all()).toHaveLength(6);
  });

  test("exact configured aliases and dated models take precedence without guessing new generations", async () => {
    const canonical = await upsertRateCard({
      model: "claude-sonnet-4",
      ...RATES,
      effectiveDate: NOW,
    });
    expect(await getRateCard("sonnet-4-20250514", "anthropic")).toEqual(
      canonical,
    );
    const alias = await upsertRateCard({
      model: "sonnet-4",
      ...RATES,
      promptCostPer1kTokens: 111,
      effectiveDate: NOW,
    });
    expect(await getRateCard("sonnet-4", "anthropic")).toEqual(alias);
    expect(await getRateCard("sonnet-4-20250514", "anthropic")).toEqual(alias);
    expect(await getRateCard("claude-sonnet-4-20250514", "anthropic")).toEqual(
      canonical,
    );
    const dated = await upsertRateCard({
      model: "claude-sonnet-4-20250514",
      ...RATES,
      promptCostPer1kTokens: 222,
      effectiveDate: NOW,
    });
    expect(await getRateCard("claude-sonnet-4-20250514", "anthropic")).toEqual(
      dated,
    );
    expect(await getRateCard("claude-sonnet-4-latest", "anthropic")).toEqual(
      canonical,
    );
    expect(await getRateCard("claude-sonnet-4-5", "anthropic")).toBeUndefined();
    expect(await getRateCard("claude-sonnet-4", "openai")).toBeUndefined();
    await upsertRateCard({
      model: "gpt-4o",
      provider: "openai",
      promptCostPer1kTokens: 250,
      completionCostPer1kTokens: 1000,
      effectiveDate: NOW,
    });
    const mini = await upsertRateCard({
      model: "gpt-4o-mini",
      provider: "openai",
      promptCostPer1kTokens: 15,
      completionCostPer1kTokens: 60,
      effectiveDate: NOW,
    });
    expect(await getRateCard("gpt-4o-mini-2024-07-18", "openai")).toEqual(mini);
    expect(await getRateCard("gpt-4o-mini-future", "openai")).toBeUndefined();
  });

  test("historical settlement respects half-open validity with distinct millisecond revisions", async () => {
    const model = `historical-${crypto.randomUUID()}`;
    const start = new Date("2025-01-01T00:00:00.100Z");
    const boundary = new Date("2025-01-01T00:00:00.500Z");
    const end = new Date("2025-01-01T00:00:00.900Z");
    const old = await upsertRateCard({
      model,
      ...RATES,
      effectiveDate: start,
      expiresAt: boundary,
    });
    const next = await upsertRateCard({
      model,
      ...RATES,
      promptCostPer1kTokens: 30_000,
      effectiveDate: boundary,
      expiresAt: end,
    });
    expect(db.select().from(modelRateCards).all()).toHaveLength(2);
    const input = {
      eventId: crypto.randomUUID(),
      timestamp: new Date(boundary.getTime() - 1),
      model,
      provider: "anthropic" as const,
      promptTokens: 1000,
      completionTokens: 0,
      success: true,
    };
    const before = await recordCost(input);
    const after = await recordCost({
      ...input,
      eventId: crypto.randomUUID(),
      timestamp: boundary,
    });
    expect(before).toMatchObject({
      totalCostUnits: 10_000,
      pricing: { usageTimestamp: input.timestamp, rateCard: old },
    });
    expect(after).toMatchObject({
      totalCostUnits: 30_000,
      pricing: { usageTimestamp: boundary, rateCard: next },
    });
    expect(await getRateCard(model, "anthropic", start)).toEqual(old);
    expect(
      await getRateCard(model, "anthropic", new Date(start.getTime() - 1)),
    ).toBeUndefined();
    expect(await getRateCard(model, "anthropic", end)).toBeUndefined();
    expect(await getRateCard(model, "anthropic")).toBeUndefined();
    await expect(
      recordCost({ ...input, timestamp: new Date(boundary.getTime() - 2) }),
    ).rejects.toThrow("different contents");
  });

  test("database outage recovery keeps occurrence time, identity and each token price despite a later price change", async () => {
    const model = `outage-${crypto.randomUUID()}`;
    const transition = new Date(NOW.getTime() + 1000);
    const old = await upsertRateCard({
      model,
      ...RATES,
      effectiveDate: new Date(NOW.getTime() - 1000),
      expiresAt: transition,
    });
    const { config, event } = usage(model);
    const originalPrepare = sqlite.prepare.bind(sqlite);
    let failedPriceReads = 0;
    const failure = spyOn(sqlite, "prepare").mockImplementation(
      (query, ...args) => {
        if (query.includes('from "model_rate_cards"')) {
          failedPriceReads++;
          throw new Error("Injected rate-card database outage");
        }
        return originalPrepare(query, ...args);
      },
    );
    try {
      await expect(recordAgentUsage(event, config)).rejects.toThrow();
    } finally {
      failure.mockRestore();
    }
    expect(failedPriceReads).toBeGreaterThan(0);
    expect(db.select().from(costRecords).all()).toHaveLength(0);
    expect(
      kvGetAll<PendingUsage>("agent_usage_pending")[0]?.value.event,
    ).toEqual({ ...event, timestamp: NOW.toISOString() });

    setSystemTime(new Date(NOW.getTime() + 120_000));
    const current = await upsertRateCard({
      model,
      ...RATES,
      promptCostPer1kTokens: 100_000,
      completionCostPer1kTokens: 200_000,
      cachedPromptCostPer1kTokens: 10_000,
      cacheCreationCostPer1kTokens: 125_000,
      cacheCreation1hCostPer1kTokens: 200_000,
      effectiveDate: transition,
    });
    expect(await getRateCard(model, "anthropic")).toEqual(current);
    await Promise.all([
      reconcileAgentUsage(config.workspaceId),
      recordAgentUsage(event, config),
    ]);
    await reconcileAgentUsage();
    const records = (await getCostRecords({ model })).records;
    expect(records).toHaveLength(1);
    // Independent totals: 100 uncached, 50 output, 200 read, 200 five-minute
    // writes and 100 one-hour writes: 1000 + 1000 + 200 + 2500 + 2000.
    expect(records[0]).toMatchObject({
      id: `usage_${event.eventId}`,
      ...TOKENS,
      promptCostUnits: 1_000,
      completionCostUnits: 1_000,
      cachedCostUnits: 200,
      cacheCreationCostUnits: 4_500,
      totalCostUnits: 6_700,
      pricing: { usageTimestamp: NOW, rateCard: old },
    });
    expect(
      (await calculateCost(model, "anthropic", 200, 0, 0, 200, 0, NOW))
        .cacheCreationCostUnits,
    ).toBe(2_500);
    expect(
      (await calculateCost(model, "anthropic", 100, 0, 0, 100, 100, NOW))
        .cacheCreationCostUnits,
    ).toBe(2_000);
    expect(kvGetAll("agent_usage_pending")).toHaveLength(0);
  });

  test("an absent cache-read coefficient leaves usage pending until that coefficient is explicit", async () => {
    const model = `unpriced-read-${crypto.randomUUID()}`;
    await upsertRateCard({
      model,
      provider: "anthropic",
      promptCostPer1kTokens: 10_000,
      completionCostPer1kTokens: 20_000,
      cacheCreationCostPer1kTokens: 12_500,
      cacheCreation1hCostPer1kTokens: 20_000,
      effectiveDate: NOW,
    });
    const { config, event } = usage(model);
    await expect(recordAgentUsage(event, config)).rejects.toThrow();
    expect(db.select().from(costRecords).all()).toHaveLength(0);
    expect(kvGetAll("agent_usage_pending")).toHaveLength(1);
    const estimate = await estimateCost(model, "anthropic", 200, 0, 200);
    expect(estimate.kind).toBe("estimate");
    expect(estimate.cachedCostUnits).toBe(2_000);
    await upsertRateCard({ model, ...RATES, effectiveDate: NOW });
    await reconcileAgentUsage(config.workspaceId);
    expect(kvGetAll("agent_usage_pending")).toHaveLength(0);
    expect(db.select().from(costRecords).get()).toMatchObject({
      id: `usage_${event.eventId}`,
      cachedCostUnits: 200,
      totalCostUnits: 6_700,
    });
  });

  test("settled prices and provenance remain immutable when the configured revision is edited", async () => {
    const model = `immutable-price-${crypto.randomUUID()}`;
    const original = await upsertRateCard({
      model,
      ...RATES,
      effectiveDate: NOW,
    });
    const input = {
      eventId: crypto.randomUUID(),
      timestamp: NOW,
      model,
      provider: "anthropic" as const,
      ...TOKENS,
      success: true,
    };
    const first = await recordCost(input);
    const edited = await upsertRateCard({
      model,
      ...RATES,
      promptCostPer1kTokens: 99_000,
      effectiveDate: NOW,
    });
    expect(edited.id).not.toBe(original.id);
    expect(await getRateCard(model, "anthropic")).toEqual(edited);
    expect(await recordCost(input)).toEqual(first);
    expect((await getCostRecords({ model })).records).toEqual([first]);
    expect(first.pricing).toEqual({ usageTimestamp: NOW, rateCard: original });
    expect(first.totalCostUnits).toBe(6_700);
    expect(db.select().from(costRecords).all()).toHaveLength(1);
  });

  test("mutating returned estimate and approved-card objects cannot change cached prices or validity", async () => {
    const model = "claude-sonnet-4";
    const firstEstimate = await estimateCost(model, "anthropic", 1000, 0);
    const expectedEstimate = structuredClone(firstEstimate);
    firstEstimate.pricing.rateCard.effectiveDate.setUTCFullYear(2040);
    firstEstimate.pricing.usageTimestamp.setUTCFullYear(2040);
    firstEstimate.pricing.rateCard.promptCostPer1kTokens = 0;
    expect(await estimateCost(model, "anthropic", 1000, 0)).toEqual(
      expectedEstimate,
    );
    const approved = await upsertRateCard({
      model,
      ...RATES,
      effectiveDate: NOW,
    });
    const returned = await getRateCard(model, "anthropic");
    expect(returned).toBeDefined();
    if (!returned) throw new Error("Approved fixture price was not returned");
    returned.effectiveDate.setUTCFullYear(2040);
    returned.promptCostPer1kTokens = 0;
    returned.source = "estimate";
    expect(await getRateCard(model, "anthropic")).toEqual(approved);
    expect(
      (await calculateCost(model, "anthropic", 1000, 0)).totalCostUnits,
    ).toBe(10_000);
  });

  test("an idempotent usage ID requires its occurrence timestamp before any charge can be made", async () => {
    const model = `missing-time-${crypto.randomUUID()}`;
    await upsertRateCard({ model, ...RATES, effectiveDate: NOW });
    const input = {
      eventId: crypto.randomUUID(),
      model,
      provider: "anthropic" as const,
      ...TOKENS,
      success: true,
    };
    await expect(recordCost(input)).rejects.toThrow("timestamp");
    expect(db.select().from(costRecords).all()).toHaveLength(0);
    setSystemTime(new Date(NOW.getTime() + 60_000));
    await expect(recordCost(input)).rejects.toThrow("timestamp");
    expect(db.select().from(costRecords).all()).toHaveLength(0);
    const settled = await recordCost({ ...input, timestamp: NOW });
    expect(settled).toMatchObject({
      id: `usage_${input.eventId}`,
      totalCostUnits: 6_700,
      pricing: { usageTimestamp: NOW },
    });
  });

  test("invalid validity intervals and occurrence timestamps cannot settle usage", async () => {
    const model = `invalid-price-${crypto.randomUUID()}`;
    for (const dates of [
      { effectiveDate: new Date(Number.NaN) },
      { effectiveDate: NOW, expiresAt: NOW },
      { effectiveDate: NOW, expiresAt: new Date(NOW.getTime() - 1) },
      { effectiveDate: NOW, expiresAt: new Date(Number.NaN) },
    ]) {
      await expect(
        upsertRateCard({ model, ...RATES, ...dates }),
      ).rejects.toThrow();
    }
    expect(db.select().from(modelRateCards).all()).toHaveLength(0);
    await upsertRateCard({ model, ...RATES, effectiveDate: NOW });
    await expect(
      recordCost({
        eventId: crypto.randomUUID(),
        timestamp: new Date(Number.NaN),
        model,
        provider: "anthropic",
        ...TOKENS,
        success: true,
      }),
    ).rejects.toThrow();
    expect(db.select().from(costRecords).all()).toHaveLength(0);
  });

  test("REST estimates do not write charges and explicit acceptance exposes the applied provenance", async () => {
    const model = "claude-sonnet-4";
    const request = (path: string, body: unknown) =>
      costAnalytics.request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const estimated = await request("/estimates", {
      model,
      provider: "anthropic",
      promptTokens: 1000,
      completionTokens: 0,
      timestamp: NOW.toISOString(),
    });
    expect(estimated.status).toBe(200);
    const estimate = CostEstimateResponseSchema.parse(
      await estimated.json(),
    ).data;
    expect(estimate).toMatchObject({
      kind: "estimate",
      totalCostUnits: 300,
      pricing: {
        usageTimestamp: NOW.toISOString(),
        rateCard: { source: "estimate", model },
      },
    });
    expect(db.select().from(costRecords).all()).toHaveLength(0);
    expect(db.select().from(modelRateCards).all()).toHaveLength(0);
    expect(
      (
        await request("/rate-cards/accept-builtin", {
          model,
          provider: "anthropic",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await request("/rate-cards", {
          model,
          ...RATES,
          effectiveDate: NOW.toISOString(),
          source: "accepted_builtin",
        })
      ).status,
    ).toBe(400);

    const accepted = await request("/rate-cards/accept-builtin", {
      model,
      provider: "anthropic",
      effectiveDate: NOW.toISOString(),
    });
    expect(accepted.status).toBe(201);
    const acceptedCard = RateCardSchema.parse((await accepted.json()).data);
    expect(acceptedCard).toMatchObject({
      source: "accepted_builtin",
      builtinId: estimate.pricing.rateCard.builtinId,
      effectiveDate: NOW.toISOString(),
    });
    const usageInput = {
      eventId: crypto.randomUUID(),
      timestamp: NOW.toISOString(),
      model,
      provider: "anthropic",
      promptTokens: 1000,
      completionTokens: 0,
      success: true,
      organizationId: "",
      projectId: "",
      taskId: "",
      taskType: "",
      sessionId: "",
      correlationId: "",
      requestDurationMs: 0,
    };
    const { timestamp: _timestamp, ...missingTimestamp } = usageInput;
    expect((await request("/records", missingTimestamp)).status).toBe(400);
    expect(db.select().from(costRecords).all()).toHaveLength(0);
    const charged = await request("/records", usageInput);
    expect(charged.status).toBe(201);
    const record = CostRecordResponseSchema.parse(await charged.json()).data;
    expect(record.pricing).toEqual({
      usageTimestamp: NOW.toISOString(),
      rateCard: acceptedCard,
    });
    setSystemTime(new Date(NOW.getTime() + 60_000));
    const replay = await request("/records", usageInput);
    expect(replay.status).toBe(201);
    expect(CostRecordResponseSchema.parse(await replay.json()).data).toEqual(
      record,
    );
    expect(db.select().from(costRecords).get()).toMatchObject({
      organizationId: "",
      projectId: "",
      taskId: "",
      taskType: "",
      sessionId: "",
      correlationId: "",
      requestDurationMs: 0,
    });
    const listed = await costAnalytics.request(`/records?model=${model}`);
    expect(listed.status).toBe(200);
    const records = CostRecordListResponseSchema.parse(
      await listed.json(),
    ).data;
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      id: record.id,
      totalCostUnits: 300,
      pricing: record.pricing,
    });
  });

  test("migration retains unknown legacy provenance and converts rate validity seconds to milliseconds", async () => {
    const legacy = new Database(":memory:");
    try {
      legacy.exec(`
        CREATE TABLE cost_records (id TEXT PRIMARY KEY, timestamp INTEGER NOT NULL);
        CREATE TABLE model_rate_cards (id TEXT PRIMARY KEY, effective_date INTEGER NOT NULL, expires_at INTEGER);
        INSERT INTO cost_records VALUES ('legacy-charge', 1735689600);
        INSERT INTO model_rate_cards VALUES ('legacy-finite', 1735689600, 1735776000);
        INSERT INTO model_rate_cards VALUES ('legacy-open', 1735689600, NULL);
      `);
      legacy.exec(
        await Bun.file(
          new URL(
            "../db/migrations/0036_usage_pricing_provenance.sql",
            import.meta.url,
          ),
        ).text(),
      );
      expect(legacy.query("SELECT * FROM cost_records").get()).toEqual({
        id: "legacy-charge",
        timestamp: 1735689600,
        pricing_timestamp: null,
        rate_card_id: null,
        rate_card_source: null,
        rate_card_snapshot: null,
      });
      expect(
        legacy.query("SELECT * FROM model_rate_cards ORDER BY id").all(),
      ).toEqual([
        {
          id: "legacy-finite",
          effective_date: 1735689600000,
          expires_at: 1735776000000,
          source: "configured",
          builtin_id: null,
        },
        {
          id: "legacy-open",
          effective_date: 1735689600000,
          expires_at: null,
          source: "configured",
          builtin_id: null,
        },
      ]);
    } finally {
      legacy.close();
    }
  });
});
