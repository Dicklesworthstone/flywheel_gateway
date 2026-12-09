/**
 * Cost analytics formatting, budget boundaries, and persisted optimization evidence.
 *
 * Recommendation tests use the same SQLite timestamps and accounting as production.
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import { db, sqlite } from "../db/connection";
import { agents, costRecords, optimizationRecommendations } from "../db/schema";
import type { OptimizationRecommendation } from "../models/cost";
import { costAnalytics } from "../routes/cost-analytics";

import {
  getBudgetPeriodBoundaries,
  getDaysRemainingInPeriod,
} from "../services/budget.service";
import {
  generateRecommendations,
  getOptimizationSummary,
  getRecommendations,
  updateRecommendationStatus,
} from "../services/cost-optimization.service";
import {
  dollarsToUnits,
  formatCostUnits,
  unitsToDollars,
} from "../services/cost-tracker.service";

// ============================================================================
// Cost Formatting Tests
// ============================================================================

describe("Cost Formatting", () => {
  describe("formatCostUnits", () => {
    test("formats zero correctly", () => {
      expect(formatCostUnits(0)).toBe("$0.00");
    });

    test("formats whole dollar amounts", () => {
      expect(formatCostUnits(100000)).toBe("$1.00");
      expect(formatCostUnits(500000)).toBe("$5.00");
      expect(formatCostUnits(10000000)).toBe("$100.00");
    });

    test("formats cents correctly", () => {
      expect(formatCostUnits(50000)).toBe("$0.50");
      expect(formatCostUnits(1000)).toBe("$0.01");
      // Sub-cent amounts show more precision
      expect(formatCostUnits(500)).toBe("$0.005");
    });

    test("formats fractional dollars correctly", () => {
      expect(formatCostUnits(125000)).toBe("$1.25");
      // formatCostUnits preserves sub-cent precision
      expect(formatCostUnits(99999)).toBe("$1.00");
      expect(formatCostUnits(12345)).toBe("$0.1235"); // Shows 4 decimal places
    });

    test("formats large amounts correctly", () => {
      // Large amounts include thousands separator and preserve precision
      expect(formatCostUnits(100000000)).toBe("$1,000.00");
      expect(formatCostUnits(1234567890)).toBe("$12,345.6789");
    });
  });

  describe("dollarsToUnits", () => {
    test("converts dollars to units", () => {
      expect(dollarsToUnits(1)).toBe(100000);
      expect(dollarsToUnits(0.01)).toBe(1000);
      expect(dollarsToUnits(10)).toBe(1000000);
      expect(dollarsToUnits(0)).toBe(0);
    });

    test("handles fractional dollars", () => {
      expect(dollarsToUnits(1.5)).toBe(150000);
      expect(dollarsToUnits(0.001)).toBe(100);
    });
  });

  describe("unitsToDollars", () => {
    test("converts units to dollars", () => {
      expect(unitsToDollars(100000)).toBe(1);
      expect(unitsToDollars(1000)).toBe(0.01);
      expect(unitsToDollars(1000000)).toBe(10);
      expect(unitsToDollars(0)).toBe(0);
    });

    test("handles fractional units", () => {
      expect(unitsToDollars(150000)).toBe(1.5);
      expect(unitsToDollars(12345)).toBeCloseTo(0.12345, 5);
    });
  });

  describe("round-trip conversion", () => {
    test("dollars -> units -> dollars preserves value", () => {
      const testValues = [0, 0.01, 0.5, 1, 1.23, 10, 100.99, 1000];
      for (const dollars of testValues) {
        const units = dollarsToUnits(dollars);
        const backToDollars = unitsToDollars(units);
        expect(backToDollars).toBeCloseTo(dollars, 5);
      }
    });
  });
});

// ============================================================================
// Budget Period Tests
// ============================================================================

describe("Budget Period Calculations", () => {
  describe("getBudgetPeriodBoundaries", () => {
    describe("daily periods", () => {
      test("returns correct boundaries for mid-day", () => {
        const testDate = new Date("2025-06-15T14:30:00Z");
        const { start, end } = getBudgetPeriodBoundaries("daily", testDate);

        // Start should be midnight on the 15th
        expect(start.getDate()).toBe(15);
        expect(start.getMonth()).toBe(5); // June
        expect(start.getHours()).toBe(0);
        expect(start.getMinutes()).toBe(0);

        // End should be midnight on the 16th
        expect(end.getDate()).toBe(16);
      });

      test("handles start of day", () => {
        const testDate = new Date("2025-06-15T00:00:00Z");
        const { start, end } = getBudgetPeriodBoundaries("daily", testDate);

        expect(start.getDate()).toBe(15);
        expect(end.getDate()).toBe(16);
      });

      test("handles end of day", () => {
        const testDate = new Date("2025-06-15T23:59:59Z");
        const { start, end } = getBudgetPeriodBoundaries("daily", testDate);

        expect(start.getDate()).toBe(15);
        expect(end.getDate()).toBe(16);
      });
    });

    describe("weekly periods", () => {
      test("returns correct boundaries for Wednesday", () => {
        const testDate = new Date("2025-06-18T14:30:00Z"); // Wednesday
        const { start, end } = getBudgetPeriodBoundaries("weekly", testDate);

        // Start should be Sunday
        expect(start.getDay()).toBe(0);

        // Duration should be exactly 7 days
        const daysDiff =
          (end.getTime() - start.getTime()) / (24 * 60 * 60 * 1000);
        expect(daysDiff).toBe(7);
      });

      test("returns correct boundaries for Sunday", () => {
        const testDate = new Date("2025-06-15T14:30:00Z"); // Sunday
        const { start, end } = getBudgetPeriodBoundaries("weekly", testDate);

        expect(start.getDay()).toBe(0);
        expect(start.getDate()).toBe(15);
      });

      test("returns correct boundaries for Saturday", () => {
        const testDate = new Date("2025-06-21T14:30:00Z"); // Saturday
        const { start, end } = getBudgetPeriodBoundaries("weekly", testDate);

        expect(start.getDay()).toBe(0);
        // Start should be Sunday the 15th
        expect(start.getDate()).toBe(15);
      });
    });

    describe("monthly periods", () => {
      test("returns correct boundaries for mid-month", () => {
        const testDate = new Date("2025-06-15T14:30:00Z");
        const { start, end } = getBudgetPeriodBoundaries("monthly", testDate);

        // Start should be June 1st
        expect(start.getMonth()).toBe(5);
        expect(start.getDate()).toBe(1);

        // End should be July 1st
        expect(end.getMonth()).toBe(6);
        expect(end.getDate()).toBe(1);
      });

      test("handles first day of month", () => {
        const testDate = new Date("2025-06-01T00:00:00Z");
        const { start, end } = getBudgetPeriodBoundaries("monthly", testDate);

        expect(start.getMonth()).toBe(5);
        expect(start.getDate()).toBe(1);
        expect(end.getMonth()).toBe(6);
      });

      test("handles last day of month", () => {
        const testDate = new Date("2025-06-30T23:59:59Z");
        const { start, end } = getBudgetPeriodBoundaries("monthly", testDate);

        expect(start.getMonth()).toBe(5);
        expect(end.getMonth()).toBe(6);
      });

      test("handles December to January transition", () => {
        const testDate = new Date("2025-12-15T14:30:00Z");
        const { start, end } = getBudgetPeriodBoundaries("monthly", testDate);

        expect(start.getFullYear()).toBe(2025);
        expect(start.getMonth()).toBe(11);
        expect(end.getFullYear()).toBe(2026);
        expect(end.getMonth()).toBe(0);
      });
    });

    describe("yearly periods", () => {
      test("returns correct boundaries for mid-year", () => {
        const testDate = new Date("2025-06-15T14:30:00Z");
        const { start, end } = getBudgetPeriodBoundaries("yearly", testDate);

        expect(start.getFullYear()).toBe(2025);
        expect(start.getMonth()).toBe(0);
        expect(start.getDate()).toBe(1);

        expect(end.getFullYear()).toBe(2026);
        expect(end.getMonth()).toBe(0);
        expect(end.getDate()).toBe(1);
      });

      test("handles January 1st", () => {
        const testDate = new Date("2025-01-01T00:00:00Z");
        const { start, end } = getBudgetPeriodBoundaries("yearly", testDate);

        expect(start.getFullYear()).toBe(2025);
        expect(end.getFullYear()).toBe(2026);
      });

      test("handles December 31st", () => {
        const testDate = new Date("2025-12-31T23:59:59Z");
        const { start, end } = getBudgetPeriodBoundaries("yearly", testDate);

        expect(start.getFullYear()).toBe(2025);
        expect(end.getFullYear()).toBe(2026);
      });
    });
  });

  describe("getDaysRemainingInPeriod", () => {
    test("returns valid range for daily period", () => {
      const days = getDaysRemainingInPeriod("daily");

      // Should be between 0 and 1
      expect(days).toBeGreaterThanOrEqual(0);
      expect(days).toBeLessThanOrEqual(1);
    });

    test("returns valid range for weekly period", () => {
      const days = getDaysRemainingInPeriod("weekly");

      // Should be between 0 and 7
      expect(days).toBeGreaterThanOrEqual(0);
      expect(days).toBeLessThanOrEqual(7);
    });

    test("returns valid range for monthly period", () => {
      const days = getDaysRemainingInPeriod("monthly");

      // Should be between 0 and 31
      expect(days).toBeGreaterThanOrEqual(0);
      expect(days).toBeLessThanOrEqual(31);
    });

    test("returns valid range for yearly period", () => {
      const days = getDaysRemainingInPeriod("yearly");

      // Should be between 0 and 366 (leap year)
      expect(days).toBeGreaterThanOrEqual(0);
      expect(days).toBeLessThanOrEqual(366);
    });
  });
});

// ============================================================================
// Cost Model Validation Tests
// ============================================================================

describe("Cost Models", () => {
  test("DEFAULT_RATE_CARDS has expected providers", async () => {
    const { DEFAULT_RATE_CARDS } = await import("../models/cost");

    const providers = [...new Set(DEFAULT_RATE_CARDS.map((rc) => rc.provider))];
    expect(providers).toContain("anthropic");
    expect(providers).toContain("openai");
    expect(providers).toContain("google");
  });

  test("DEFAULT_RATE_CARDS has valid pricing", async () => {
    const { DEFAULT_RATE_CARDS } = await import("../models/cost");

    for (const card of DEFAULT_RATE_CARDS) {
      expect(card.model).toBeTruthy();
      expect(card.provider).toBeTruthy();
      expect(card.promptCostPer1kTokens).toBeGreaterThanOrEqual(0);
      expect(card.completionCostPer1kTokens).toBeGreaterThanOrEqual(0);
    }
  });

  test("Anthropic models have correct pricing structure", async () => {
    const { DEFAULT_RATE_CARDS } = await import("../models/cost");

    const anthropicCards = DEFAULT_RATE_CARDS.filter(
      (rc) => rc.provider === "anthropic",
    );

    expect(anthropicCards.length).toBeGreaterThan(0);

    // Find Opus (should be most expensive) and Haiku (least expensive)
    const opusCard = anthropicCards.find((rc) => rc.model.includes("opus"));
    const haikuCard = anthropicCards.find((rc) => rc.model.includes("haiku"));

    if (opusCard && haikuCard) {
      // Opus should be more expensive than Haiku
      expect(opusCard.promptCostPer1kTokens).toBeGreaterThan(
        haikuCard.promptCostPer1kTokens,
      );
      expect(opusCard.completionCostPer1kTokens).toBeGreaterThan(
        haikuCard.completionCostPer1kTokens,
      );
    }
  });

  test("Rate cards include caching discounts", async () => {
    const { DEFAULT_RATE_CARDS } = await import("../models/cost");

    const cardsWithCaching = DEFAULT_RATE_CARDS.filter(
      (rc) => rc.cachedPromptCostPer1kTokens !== undefined,
    );

    // Most models should have caching defined
    expect(cardsWithCaching.length).toBeGreaterThan(0);

    // Cached cost should be less than regular prompt cost
    for (const card of cardsWithCaching) {
      if (card.cachedPromptCostPer1kTokens !== undefined) {
        expect(card.cachedPromptCostPer1kTokens).toBeLessThanOrEqual(
          card.promptCostPer1kTokens,
        );
      }
    }
  });
});

describe("Optimization recommendations from persisted cost evidence", () => {
  const originalTimezone = process.env["TZ"];
  const scope = {
    organizationId: "optimizer-org",
    projectId: "optimizer-project",
  };

  beforeEach(() => {
    expect(sqlite.filename).toBe(":memory:");
    sqlite.exec("BEGIN");
    db.delete(costRecords).run();
    db.delete(optimizationRecommendations).run();
    setSystemTime(new Date("2026-03-31T12:00:00Z"));
  });

  afterEach(() => {
    sqlite.exec("ROLLBACK");
    setSystemTime();
    if (originalTimezone === undefined) delete process.env["TZ"];
    else process.env["TZ"] = originalTimezone;
  });

  function agent(): string {
    const id = crypto.randomUUID();
    db.insert(agents)
      .values({
        id,
        repoUrl: "https://example.test/optimizer",
        task: "Optimizer fixture",
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .run();
    return id;
  }

  function cost(overrides: Partial<typeof costRecords.$inferInsert> = {}) {
    db.insert(costRecords)
      .values({
        id: crypto.randomUUID(),
        timestamp: new Date("2026-03-20T12:00:00Z"),
        ...scope,
        model: "optimizer-test-model",
        provider: "openai",
        promptTokens: 1,
        completionTokens: 0,
        promptCostUnits: 1_000,
        completionCostUnits: 0,
        totalCostUnits: 1_000,
        success: true,
        ...overrides,
      })
      .run();
  }

  function findRecommendation(
    recommendations: OptimizationRecommendation[],
    category: OptimizationRecommendation["category"],
  ): OptimizationRecommendation {
    const recommendation = recommendations.find(
      (row) => row.category === category,
    );
    if (!recommendation)
      throw new Error(`Expected a ${category} recommendation`);
    return recommendation;
  }

  function peakUsage() {
    for (let hour = 0; hour < 24; hour++) {
      const amount = hour >= 9 && hour <= 14 ? 100_000 : 1_000;
      cost({
        timestamp: new Date(Date.UTC(2026, 2, 20, hour)),
        totalCostUnits: amount,
        promptCostUnits: amount,
      });
    }
  }

  test("does not call agents idle when Unix timestamps show activity on ten separate days", async () => {
    for (let index = 0; index < 3; index++) {
      const agentId = agent();
      for (let day = 20; day < 30; day++) {
        cost({ agentId, timestamp: new Date(Date.UTC(2026, 2, day, 12)) });
      }
    }
    const recommendations = await generateRecommendations({
      ...scope,
      daysBack: 30,
    });
    expect(
      recommendations.filter((row) => row.category === "consolidation"),
    ).toHaveLength(0);
  });

  test("counts distinct UTC days even when both dates fall on one local day", async () => {
    process.env["TZ"] = "America/New_York";
    for (let index = 0; index < 3; index++) {
      const agentId = agent();
      for (let request = 0; request < 10; request++) {
        cost({
          agentId,
          timestamp: new Date(
            request < 5 ? "2026-03-20T23:59:59Z" : "2026-03-21T00:00:00Z",
          ),
        });
      }
    }
    const recommendations = await generateRecommendations({
      ...scope,
      daysBack: 20,
    });
    expect(
      recommendations.filter((row) => row.category === "consolidation"),
    ).toHaveLength(0);
  });

  test("consolidates only genuinely sparse in-scope activity and labels the overhead assumption", async () => {
    const sparseAgents = [agent(), agent(), agent()];
    for (const agentId of sparseAgents) {
      for (let request = 0; request < 10; request++) cost({ agentId });
    }
    for (const organizationId of ["outside-org", scope.organizationId]) {
      const agentId = agent();
      cost({
        agentId,
        organizationId,
        projectId: "outside-project",
        totalCostUnits: 9_000_000,
      });
    }
    const recommendations = await generateRecommendations({
      ...scope,
      daysBack: 30,
    });
    const recommendation = findRecommendation(recommendations, "consolidation");
    expect(recommendation.affectedAgents?.sort()).toEqual(sparseAgents.sort());
    expect(recommendation).toMatchObject({
      currentCostUnits: 30_000,
      estimatedSavingsUnits: 9_000,
      optimizedCostUnits: 21_000,
      savingsPercent: 30,
    });
    expect(recommendation.description).toContain("fewer than 10 requests");
    expect(recommendation.description).toContain("assumes 30%");
    expect(recommendation.prerequisites?.join(" ")).toContain(
      "same billable tokens alone does not reduce API cost",
    );
  });

  test("recovers peak UTC hours and reports the actual 15% aggregate batch scenario", async () => {
    process.env["TZ"] = "America/Los_Angeles";
    peakUsage();
    cost({ totalCostUnits: 9_000_000, organizationId: "outside-org" });
    cost({ totalCostUnits: 9_000_000, projectId: "outside-project" });
    cost({
      totalCostUnits: 9_000_000,
      timestamp: new Date("2026-02-01T12:00:00Z"),
    });
    cost({
      totalCostUnits: 9_000_000,
      timestamp: new Date("2026-04-01T12:00:00Z"),
    });
    const recommendations = await generateRecommendations({
      ...scope,
      daysBack: 30,
    });
    const recommendation = findRecommendation(recommendations, "scheduling");
    expect(recommendation).toMatchObject({
      currentCostUnits: 600_000,
      estimatedSavingsUnits: 90_000,
      optimizedCostUnits: 510_000,
      savingsPercent: 15,
    });
    for (const hour of ["09", "10", "11", "12", "13", "14"]) {
      expect(recommendation.description).toContain(`${hour}:00`);
    }
    expect(recommendation.description).toContain("UTC");
    expect(recommendation.description).toContain("assumes 30%");
    expect(recommendation.description).toContain(
      "Changing execution time alone does not imply lower API prices",
    );
    expect(
      await getRecommendations({ ...scope, category: "scheduling" }),
    ).toMatchObject([
      {
        id: recommendation.id,
        estimatedSavingsUnits: 90_000,
        savingsPercent: 15,
      },
    ]);
  });

  test("does not infer scheduling savings from sparse or balanced hourly observations", async () => {
    for (let hour = 0; hour < 11; hour++) {
      cost({
        timestamp: new Date(Date.UTC(2026, 2, 20, hour)),
        totalCostUnits: 100_000,
      });
    }
    expect(
      (await generateRecommendations(scope)).filter(
        (row) => row.category === "scheduling",
      ),
    ).toHaveLength(0);
    for (let hour = 11; hour < 24; hour++) {
      cost({
        timestamp: new Date(Date.UTC(2026, 2, 20, hour)),
        totalCostUnits: 100_000,
      });
    }
    expect(
      (await generateRecommendations(scope)).filter(
        (row) => row.category === "scheduling",
      ),
    ).toHaveLength(0);
  });

  test("reports 37.5% caching savings from the stated half-at-75% scenario", async () => {
    for (let request = 0; request < 60; request++) {
      cost({
        promptTokens: 2_000,
        promptCostUnits: 2_000,
        totalCostUnits: 2_000,
      });
    }
    const recommendation = findRecommendation(
      await generateRecommendations(scope),
      "caching",
    );
    expect(recommendation).toMatchObject({
      currentCostUnits: 120_000,
      estimatedSavingsUnits: 45_000,
      optimizedCostUnits: 75_000,
      savingsPercent: 37.5,
    });
    expect(recommendation.description).toContain("assumes 50%");
    expect(recommendation.prerequisites?.join(" ")).toContain(
      "cache-write costs",
    );
  });

  test("does not attribute current-model success to an untested cheaper alternative", async () => {
    for (let request = 0; request < 20; request++) {
      cost({
        model: "gpt-4o",
        taskType: "classification",
        totalCostUnits: 100_000,
        success: request < 10,
      });
    }
    const recommendation = findRecommendation(
      await generateRecommendations(scope),
      "model_optimization",
    );
    expect(recommendation.description).toContain(
      "gpt-4o, with 50% observed success on that model",
    );
    expect(recommendation.description).toContain(
      "Performance on gpt-4o-mini has not been measured",
    );
    expect(recommendation.risk).toBe("medium");
    expect(recommendation.savingsPercent).toBe(
      (recommendation.estimatedSavingsUnits / recommendation.currentCostUnits) *
        100,
    );
  });

  test("implementation alone is not measured savings; explicit zero and actual amounts are validated", async () => {
    peakUsage();
    const recommendation = findRecommendation(
      await generateRecommendations(scope),
      "scheduling",
    );
    const implemented = await updateRecommendationStatus(
      recommendation.id,
      "implemented",
    );
    expect(implemented?.validatedAt).toBeUndefined();
    expect(implemented?.actualSavingsUnits).toBeUndefined();
    expect((await getOptimizationSummary(scope)).implementedSavingsUnits).toBe(
      0,
    );
    const zero = await updateRecommendationStatus(
      recommendation.id,
      "implemented",
      { actualSavingsUnits: 0 },
    );
    expect(zero?.actualSavingsUnits).toBe(0);
    expect(zero?.validatedAt).toEqual(new Date());
    const measured = await updateRecommendationStatus(
      recommendation.id,
      "implemented",
      { actualSavingsUnits: 12_345 },
    );
    expect(measured?.actualSavingsUnits).toBe(12_345);
    expect((await getOptimizationSummary(scope)).implementedSavingsUnits).toBe(
      12_345,
    );
  });

  test("rejects negative, fractional, and unsafe measured savings before changing stored evidence", async () => {
    peakUsage();
    const recommendation = findRecommendation(
      await generateRecommendations(scope),
      "scheduling",
    );
    for (const amount of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(
        updateRecommendationStatus(recommendation.id, "implemented", {
          actualSavingsUnits: amount,
        }),
      ).rejects.toThrow("nonnegative safe integer");
      const response = await costAnalytics.request(
        `/recommendations/${recommendation.id}/status`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            status: "implemented",
            actualSavingsUnits: amount,
          }),
        },
      );
      expect(response.status).toBe(400);
    }
    expect(
      await getRecommendations({ ...scope, category: "scheduling" }),
    ).toMatchObject([{ status: "pending" }]);
  });
});
