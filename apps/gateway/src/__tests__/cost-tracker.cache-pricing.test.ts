import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  CostRecordInputSchema,
  CostRecordListResponseSchema,
  CostRecordResponseSchema,
  CostSummaryResponseSchema,
  RateCardSchema,
} from "../api/schemas";
import { costRecords, db, modelRateCards } from "../db";
import { costAnalytics } from "../routes/cost-analytics";
import {
  calculateCost,
  clearCostData,
  estimateCost,
  getAllRateCards,
  getCostRecords,
  getCostSummary,
  getRateCard,
  recordCost,
  unitsToDollars,
  upsertRateCard,
} from "../services/cost-tracker.service";

describe("Explicit cache-write pricing", () => {
  let model: string;
  const rates = {
    provider: "anthropic" as const,
    promptCostPer1kTokens: 10_000,
    completionCostPer1kTokens: 20_000,
    cachedPromptCostPer1kTokens: 1_000,
    cacheCreationCostPer1kTokens: 12_500,
    cacheCreation1hCostPer1kTokens: 20_000,
  };

  beforeEach(async () => {
    model = `cache-pricing-${crypto.randomUUID()}`;
    await clearCostData();
  });

  afterEach(async () => {
    await clearCostData();
    await db.delete(modelRateCards).where(eq(modelRateCards.model, model));
  });

  test("Anthropic estimate-only defaults convert per-million prices into dollars", async () => {
    // Standard prices from https://platform.claude.com/docs/en/about-claude/pricing
    for (const [name, inputUsd, outputUsd, readUsd, write5mUsd, write1hUsd] of [
      ["claude-opus-4", 15, 75, 1.5, 18.75, 30],
      ["claude-sonnet-4", 3, 15, 0.3, 3.75, 6],
      ["claude-3-5-haiku", 0.8, 4, 0.08, 1, 1.6],
    ] as const) {
      expect(
        unitsToDollars(
          (await estimateCost(name, "anthropic", 1_000_000, 0)).totalCostUnits,
        ),
      ).toBe(inputUsd);
      expect(
        unitsToDollars(
          (await estimateCost(name, "anthropic", 0, 1_000_000)).totalCostUnits,
        ),
      ).toBe(outputUsd);
      expect(
        unitsToDollars(
          (await estimateCost(name, "anthropic", 1_000_000, 0, 1_000_000))
            .totalCostUnits,
        ),
      ).toBe(readUsd);
      expect(
        unitsToDollars(
          (await estimateCost(name, "anthropic", 1_000_000, 0, 0, 1_000_000))
            .totalCostUnits,
        ),
      ).toBe(write5mUsd);
      expect(
        unitsToDollars(
          (
            await estimateCost(
              name,
              "anthropic",
              1_000_000,
              0,
              0,
              1_000_000,
              1_000_000,
            )
          ).totalCostUnits,
        ),
      ).toBe(write1hUsd);
    }
  });

  test("OpenAI estimate-only defaults convert per-million prices into dollars", async () => {
    // Standard text prices from https://developers.openai.com/api/docs/models/gpt-4o
    // and https://developers.openai.com/api/docs/models/gpt-4o-mini
    for (const [name, inputUsd, outputUsd] of [
      ["gpt-4o", 2.5, 10],
      ["gpt-4o-mini", 0.15, 0.6],
    ] as const) {
      expect(
        unitsToDollars(
          (await estimateCost(name, "openai", 1_000_000, 0)).totalCostUnits,
        ),
      ).toBe(inputUsd);
      expect(
        unitsToDollars(
          (await estimateCost(name, "openai", 0, 1_000_000)).totalCostUnits,
        ),
      ).toBe(outputUsd);
    }
  });

  test("prices mixed uncached, read, 5-minute write and 1-hour write tokens once", async () => {
    await upsertRateCard({ model, ...rates });
    const calculated = await calculateCost(
      model,
      "anthropic",
      600,
      50,
      200,
      300,
      100,
    );
    expect(calculated).toEqual({
      promptCostUnits: 1_000,
      completionCostUnits: 1_000,
      cachedCostUnits: 200,
      cacheCreationCostUnits: 4_500,
      totalCostUnits: 6_700,
    });

    const record = await recordCost({
      model,
      provider: "anthropic",
      promptTokens: 600,
      completionTokens: 50,
      cachedTokens: 200,
      cacheCreationTokens: 300,
      cacheCreation1hTokens: 100,
      success: true,
    });
    expect((await getCostRecords({ model })).records).toEqual([record]);
    expect(db.select().from(costRecords).get()).toMatchObject({
      cacheCreationTokens: 300,
      cacheCreation1hTokens: 100,
      cacheCreationCostUnits: 4_500,
      totalCostUnits: 6_700,
    });
    expect(await getCostSummary()).toMatchObject({
      totalTokens: 650,
      cacheCreationTokens: 300,
      cacheCreation1hTokens: 100,
      cacheCreationCostUnits: 4_500,
      totalCostUnits: 6_700,
    });
  });

  test("requires only the write tiers actually used and permits explicit zero rates", async () => {
    await upsertRateCard({
      model,
      provider: "anthropic",
      promptCostPer1kTokens: 10_000,
      completionCostPer1kTokens: 20_000,
    });
    expect(
      (await calculateCost(model, "anthropic", 100, 0)).totalCostUnits,
    ).toBe(1_000);
    await expect(
      calculateCost(model, "anthropic", 100, 0, 0, 100),
    ).rejects.toThrow("5-minute cache-write rate");
    await expect(
      calculateCost(model, "anthropic", 100, 0, 0, 100, 100),
    ).rejects.toThrow("1-hour cache-write rate");

    await upsertRateCard({
      model,
      provider: "anthropic",
      promptCostPer1kTokens: 10_000,
      completionCostPer1kTokens: 20_000,
      cacheCreation1hCostPer1kTokens: 0,
    });
    expect(
      (await calculateCost(model, "anthropic", 100, 0, 0, 100, 100))
        .totalCostUnits,
    ).toBe(0);
    await expect(
      calculateCost(model, "anthropic", 100, 0, 0, 100, 50),
    ).rejects.toThrow("5-minute cache-write rate");
    expect(db.select().from(costRecords).all()).toHaveLength(0);
  });

  test("rejects invalid overlapping token categories before persisting a charge", async () => {
    await upsertRateCard({ model, ...rates });
    for (const usage of [
      { promptTokens: 100, cachedTokens: 80, cacheCreationTokens: 30 },
      { promptTokens: 100, cacheCreationTokens: 30, cacheCreation1hTokens: 31 },
      { promptTokens: 100, cacheCreationTokens: -1 },
      { promptTokens: 100, cacheCreationTokens: 1.5 },
      { promptTokens: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      await expect(
        recordCost({
          model,
          provider: "anthropic",
          completionTokens: 0,
          success: true,
          ...usage,
        }),
      ).rejects.toThrow();
    }
    expect(db.select().from(costRecords).all()).toHaveLength(0);
  });

  test("replays preserve the original write charge and reject a changed TTL split", async () => {
    await upsertRateCard({ model, ...rates });
    const input = {
      eventId: crypto.randomUUID(),
      timestamp: new Date(),
      model,
      provider: "anthropic" as const,
      promptTokens: 100,
      completionTokens: 0,
      cacheCreationTokens: 100,
      cacheCreation1hTokens: 40,
      success: true,
    };
    const [first, replay] = await Promise.all([
      recordCost(input),
      recordCost(input),
    ]);
    expect(first.id).toBe(replay.id);
    expect(first.cacheCreationCostUnits).toBe(1_550);
    await upsertRateCard({
      model,
      ...rates,
      cacheCreation1hCostPer1kTokens: 30_000,
    });
    expect((await recordCost(input)).cacheCreationCostUnits).toBe(1_550);
    await expect(
      recordCost({ ...input, cacheCreation1hTokens: 50 }),
    ).rejects.toThrow("different contents");
    expect(db.select().from(costRecords).all()).toHaveLength(1);
  });

  test("rate-card REST round trips explicit write rates and cost records expose the breakdown", async () => {
    const created = await costAnalytics.request("/rate-cards", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, ...rates }),
    });
    expect(created.status).toBe(201);
    expect(RateCardSchema.parse((await created.json()).data)).toMatchObject({
      cacheCreationCostPer1kTokens: 12_500,
      cacheCreation1hCostPer1kTokens: 20_000,
    });
    await clearCostData();
    expect(await getRateCard(model, "anthropic")).toMatchObject(rates);
    expect(
      (await getAllRateCards()).find((card) => card.model === model),
    ).toMatchObject(rates);
    const listed = await costAnalytics.request("/rate-cards");
    expect(
      (await listed.json()).data.find(
        (card: { model: string }) => card.model === model,
      ),
    ).toMatchObject(rates);

    const usage = CostRecordInputSchema.parse({
      model,
      provider: "anthropic",
      promptTokens: 100,
      completionTokens: 0,
      cacheCreationTokens: 100,
      cacheCreation1hTokens: 40,
      success: true,
    });
    expect(usage).toMatchObject({
      cacheCreationTokens: 100,
      cacheCreation1hTokens: 40,
    });
    const charged = await costAnalytics.request("/records", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(usage),
    });
    expect(charged.status).toBe(201);
    expect(
      CostRecordResponseSchema.parse(await charged.json()).data
        .cacheCreationCostUnits,
    ).toBe(1_550);
    const records = await costAnalytics.request(`/records?model=${model}`);
    expect(
      CostRecordListResponseSchema.parse(await records.json()).data[0],
    ).toMatchObject({
      cacheCreationTokens: 100,
      cacheCreation1hTokens: 40,
      promptCostUnits: 0,
      cacheCreationCostUnits: 1_550,
      totalCostUnits: 1_550,
    });
    const invalid = await costAnalytics.request("/records", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        provider: "anthropic",
        promptTokens: 10,
        completionTokens: 0,
        cacheCreationTokens: 10,
        cacheCreation1hTokens: 11,
        success: true,
      }),
    });
    expect(invalid.status).toBe(400);
    expect(
      CostRecordInputSchema.safeParse({ ...usage, cacheCreation1hTokens: 101 })
        .success,
    ).toBe(false);
    await recordCost({
      model: usage.model,
      provider: usage.provider,
      promptTokens: 1,
      completionTokens: usage.completionTokens,
      cacheCreationTokens: 1,
      cacheCreation1hTokens: 0,
      success: usage.success,
    });
    const summary = await costAnalytics.request("/summary");
    expect(summary.status).toBe(200);
    expect(
      CostSummaryResponseSchema.parse(await summary.json()).data,
    ).toMatchObject({
      requestCount: 2,
      promptTokens: 101,
      totalTokens: 101,
      cacheCreationTokens: 101,
      cacheCreation1hTokens: 40,
      cacheCreationCostUnits: 1_563,
      totalCostUnits: 1_563,
      avgCostPerRequest: 781.5,
    });
  });

  test("replacing a custom rate card does not inherit omitted write prices", async () => {
    const effectiveDate = new Date("2025-01-01T00:00:00Z");
    await upsertRateCard({ model, ...rates, effectiveDate });
    await upsertRateCard({
      model,
      provider: "anthropic",
      promptCostPer1kTokens: 10_000,
      completionCostPer1kTokens: 20_000,
      effectiveDate,
    });
    const card = await getRateCard(model, "anthropic");
    expect(card?.cacheCreationCostPer1kTokens).toBeUndefined();
    expect(card?.cacheCreation1hCostPer1kTokens).toBeUndefined();
    await expect(
      calculateCost(model, "anthropic", 100, 0, 0, 100),
    ).rejects.toThrow("5-minute cache-write rate");
  });

  test("the migration preserves existing rows with zero writes and unknown write rates", async () => {
    const legacy = new Database(":memory:");
    try {
      legacy.exec(
        "CREATE TABLE cost_records (id TEXT PRIMARY KEY); CREATE TABLE model_rate_cards (id TEXT PRIMARY KEY); INSERT INTO cost_records VALUES ('old-charge'); INSERT INTO model_rate_cards VALUES ('old-rate');",
      );
      const migration = await Bun.file(
        new URL(
          "../db/migrations/0012_cache_write_pricing.sql",
          import.meta.url,
        ),
      ).text();
      legacy.exec(migration);
      expect(legacy.query("SELECT * FROM cost_records").get()).toEqual({
        id: "old-charge",
        cache_creation_tokens: 0,
        cache_creation_1h_tokens: 0,
        cache_creation_cost_units: 0,
      });
      expect(legacy.query("SELECT * FROM model_rate_cards").get()).toEqual({
        id: "old-rate",
        cache_creation_cost_per_1k_tokens: null,
        cache_creation_1h_cost_per_1k_tokens: null,
      });
    } finally {
      legacy.close();
    }
  });
});
