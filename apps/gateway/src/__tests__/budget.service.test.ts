import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { db, sqlite } from "../db/connection";
import { costRecords, gatewayKvStore } from "../db/schema";
import type { BudgetPeriod } from "../models/cost";
import {
  calculateBurnRateAndProjection,
  checkBudgetThresholds,
  clearBudgetData,
  createBudget,
  getAllBudgetStatuses,
  getBudget,
  getBudgetAlerts,
  getBudgetPeriodBoundaries,
  getBudgetStatus,
  listBudgets,
  shouldBlockOperation,
  shouldThrottleOperation,
  updateBudget,
} from "../services/budget.service";

describe("Budget Logic - calculateBurnRateAndProjection", () => {
  test("projects correctly for daily budget 1 hour in", () => {
    const periodStart = new Date("2025-01-01T00:00:00Z");
    const periodEnd = new Date("2025-01-02T00:00:00Z"); // 24h later
    const now = new Date("2025-01-01T01:00:00Z"); // 1h in
    const usedUnits = 100;
    const amountUnits = 10000;

    const result = calculateBurnRateAndProjection(
      usedUnits,
      amountUnits,
      periodStart,
      periodEnd,
      "daily",
      now,
    );

    // We expect linear projection: 100 units in 1h -> 2400 units in 24h
    // Allow some floating point variance
    expect(result.projectedEndOfPeriodUnits).toBeGreaterThan(2300);
    expect(result.projectedEndOfPeriodUnits).toBeLessThan(2500);
  });

  test("projects correctly for weekly budget 1 day in", () => {
    const periodStart = new Date("2025-01-01T00:00:00Z");
    const periodEnd = new Date("2025-01-08T00:00:00Z"); // 7 days later
    const now = new Date("2025-01-02T00:00:00Z"); // 24h in
    const usedUnits = 1000;
    const amountUnits = 10000;

    const result = calculateBurnRateAndProjection(
      usedUnits,
      amountUnits,
      periodStart,
      periodEnd,
      "weekly",
      now,
    );

    // 1000 in 1 day -> 7000 in 7 days
    expect(result.projectedEndOfPeriodUnits).toBeGreaterThan(6900);
    expect(result.projectedEndOfPeriodUnits).toBeLessThan(7100);
  });
});

describe("Durable budget rollover", () => {
  beforeEach(async () => {
    expect(sqlite.filename).toBe(":memory:");
    await clearBudgetData();
    db.delete(costRecords).run();
    setSystemTime(new Date("2026-01-01T12:00:00.000Z"));
  });

  afterEach(async () => {
    setSystemTime();
    await clearBudgetData();
    db.delete(costRecords).run();
  });

  function spend(
    units: number,
    timestamp: string,
    projectId = "rollover-project",
  ) {
    db.insert(costRecords)
      .values({
        id: crypto.randomUUID(),
        timestamp: new Date(timestamp),
        projectId,
        model: "budget-test-model",
        provider: "openai",
        promptTokens: 1,
        completionTokens: 0,
        promptCostUnits: units,
        completionCostUnits: 0,
        totalCostUnits: units,
        success: true,
      })
      .run();
  }

  async function budget(period: BudgetPeriod = "daily", amountUnits = 100) {
    return createBudget({
      name: "Rollover budget",
      projectId: "rollover-project",
      period,
      amountUnits,
      rollover: true,
      actionOnExceed: "block",
      alertThresholds: [90, 100],
    });
  }

  test("uses one allowance for scoped status, blocking, throttling, projections and alerts", async () => {
    const created = await budget();
    spend(40, "2026-01-01T18:00:00Z");
    spend(900, "2026-01-01T18:00:00Z", "another-project");
    setSystemTime(new Date("2026-01-02T23:00:00Z"));
    spend(150, "2026-01-02T12:00:00Z");
    const status = await getBudgetStatus(created.id);
    expect(status).toMatchObject({
      baseAmountUnits: 100,
      rolloverUnits: 60,
      effectiveAmountUnits: 160,
      usedUnits: 150,
      usedPercent: 93.75,
      remainingUnits: 10,
      projectedExceed: false,
      periodTimezone: "UTC",
    });
    expect(
      await shouldBlockOperation({ projectId: "rollover-project" }),
    ).toEqual({ blocked: false });
    expect(await checkBudgetThresholds(created.id)).toEqual({
      alertCreated: true,
      threshold: 90,
    });
    expect(await checkBudgetThresholds(created.id)).toEqual({
      alertCreated: false,
    });
    expect(await getBudgetAlerts({ budgetId: created.id })).toMatchObject([
      { budgetUnits: 160, usedUnits: 150, usedPercent: 93.75 },
    ]);

    await updateBudget(created.id, {
      name: "Renamed",
      actionOnExceed: "throttle",
    });
    expect(
      await shouldThrottleOperation({ projectId: "rollover-project" }),
    ).toMatchObject({ throttle: true, delayMs: 1000, budgetId: created.id });
    spend(10, "2026-01-02T18:00:00Z");
    expect(
      await shouldThrottleOperation({ projectId: "rollover-project" }),
    ).toMatchObject({ throttle: true, delayMs: 30000 });
    await updateBudget(created.id, { actionOnExceed: "block" });
    expect(
      await shouldBlockOperation({ projectId: "rollover-project" }),
    ).toMatchObject({ blocked: true, budgetId: created.id });
    expect(
      await shouldBlockOperation({ projectId: "another-project" }),
    ).toEqual({ blocked: false });
  });

  test("recalculates late usage, accumulates empty periods, and never carries debt", async () => {
    const created = await budget();
    spend(40, "2026-01-01T12:00:00Z");
    spend(150, "2026-01-02T12:00:00Z");
    setSystemTime(new Date("2026-01-04T12:00:00Z"));
    expect((await getBudgetStatus(created.id))?.rolloverUnits).toBe(110);
    // A delayed record changes the settled January 1 usage to 90.
    spend(50, "2026-01-01T20:00:00Z");
    expect((await getBudgetStatus(created.id))?.rolloverUnits).toBe(100);
    expect((await getBudgetStatus(created.id))?.rolloverUnits).toBe(100);
    expect((await getBudgetStatus(created.id))?.effectiveAmountUnits).toBe(200);
  });

  test("structural edits reset carry while preserving spend already in this period", async () => {
    const created = await budget();
    setSystemTime(new Date("2026-01-03T12:00:00Z"));
    spend(30, "2026-01-03T06:00:00Z");
    expect((await getBudgetStatus(created.id))?.rolloverUnits).toBe(200);
    await updateBudget(created.id, { amountUnits: 200 });
    expect(await getBudgetStatus(created.id)).toMatchObject({
      rolloverUnits: 0,
      effectiveAmountUnits: 200,
      usedUnits: 30,
      remainingUnits: 170,
    });
    setSystemTime(new Date("2026-01-04T00:00:00Z"));
    expect((await getBudgetStatus(created.id))?.rolloverUnits).toBe(170);
    await updateBudget(created.id, { period: "monthly" });
    expect(await getBudgetStatus(created.id)).toMatchObject({
      rolloverUnits: 0,
      usedUnits: 30,
      remainingUnits: 170,
    });
    setSystemTime(new Date("2026-02-01T00:00:00Z"));
    expect((await getBudgetStatus(created.id))?.rolloverUnits).toBe(170);
    await updateBudget(created.id, { projectId: "new-project" });
    expect(await getBudgetStatus(created.id)).toMatchObject({
      rolloverUnits: 0,
      usedUnits: 0,
    });
  });

  test("disabled periods and toggling rollover never produce retroactive grants", async () => {
    const created = await budget();
    await updateBudget(created.id, { enabled: false });
    setSystemTime(new Date("2026-01-20T12:00:00Z"));
    expect((await getBudgetStatus(created.id))?.rolloverUnits).toBe(0);
    expect(await getAllBudgetStatuses()).toHaveLength(0);
    await updateBudget(created.id, { enabled: true });
    expect((await getBudgetStatus(created.id))?.rolloverUnits).toBe(0);
    setSystemTime(new Date("2026-01-21T00:00:00Z"));
    expect((await getBudgetStatus(created.id))?.rolloverUnits).toBe(100);
    await updateBudget(created.id, { rollover: false });
    setSystemTime(new Date("2026-01-24T12:00:00Z"));
    expect((await getBudgetStatus(created.id))?.rolloverUnits).toBe(0);
    await updateBudget(created.id, { rollover: true });
    expect((await getBudgetStatus(created.id))?.rolloverUnits).toBe(0);
  });

  test("starts backdated and legacy policies conservatively and respects effective/expiry dates", async () => {
    const backdated = await createBudget({
      name: "Backdated",
      period: "daily",
      amountUnits: 100,
      rollover: true,
      effectiveDate: new Date("2025-01-01T00:00:00Z"),
    });
    expect((await getBudgetStatus(backdated.id))?.rolloverUnits).toBe(0);
    const legacy = await budget();
    db.delete(gatewayKvStore).where(eq(gatewayKvStore.key, legacy.id)).run();
    setSystemTime(new Date("2026-01-10T12:00:00Z"));
    expect((await getBudgetStatus(legacy.id))?.rolloverUnits).toBe(0);
    setSystemTime(new Date("2026-01-11T00:00:00Z"));
    expect((await getBudgetStatus(legacy.id))?.rolloverUnits).toBe(100);
    const future = await createBudget({
      name: "Future",
      period: "daily",
      amountUnits: 100,
      rollover: true,
      effectiveDate: new Date("2026-02-01T12:00:00Z"),
      expiresAt: new Date("2026-02-03T00:00:00Z"),
    });
    expect((await getBudgetStatus(future.id))?.rolloverUnits).toBe(0);
    expect(
      (await getAllBudgetStatuses()).some((s) => s.budget.id === future.id),
    ).toBe(false);
    setSystemTime(new Date("2026-02-02T00:00:00Z"));
    expect((await getBudgetStatus(future.id))?.rolloverUnits).toBe(100);
    setSystemTime(new Date("2026-02-03T00:00:00Z"));
    expect(
      (await getAllBudgetStatuses()).some((s) => s.budget.id === future.id),
    ).toBe(false);
    expect(await checkBudgetThresholds(future.id)).toEqual({
      alertCreated: false,
    });
  });

  test.each([
    ["daily", "2026-03-08T23:59:59Z", "2026-03-09T00:00:00Z"],
    ["weekly", "2026-03-14T23:59:59Z", "2026-03-15T00:00:00Z"],
    ["monthly", "2028-02-29T23:59:59Z", "2028-03-01T00:00:00Z"],
    ["yearly", "2027-12-31T23:59:59Z", "2028-01-01T00:00:00Z"],
  ] as const)("%s rollover occurs once at its UTC boundary", async (period, before, after) => {
    setSystemTime(new Date(before));
    const created = await budget(period);
    spend(25, before);
    expect((await getBudgetStatus(created.id))?.rolloverUnits).toBe(0);
    setSystemTime(new Date(after));
    spend(10, after);
    expect(await getBudgetStatus(created.id)).toMatchObject({
      rolloverUnits: 75,
      usedUnits: 10,
    });
    expect((await getBudgetStatus(created.id))?.rolloverUnits).toBe(75);
  });

  test("UTC boundaries do not depend on the server's timezone or DST", () => {
    const originalTimezone = process.env["TZ"];
    try {
      process.env["TZ"] = "America/New_York";
      expect(
        getBudgetPeriodBoundaries(
          "daily",
          new Date("2026-03-08T03:00:00-04:00"),
        ),
      ).toEqual({
        start: new Date("2026-03-08T00:00:00Z"),
        end: new Date("2026-03-09T00:00:00Z"),
      });
      expect(
        getBudgetPeriodBoundaries(
          "weekly",
          new Date("2026-11-01T01:30:00-05:00"),
        ),
      ).toEqual({
        start: new Date("2026-11-01T00:00:00Z"),
        end: new Date("2026-11-08T00:00:00Z"),
      });
    } finally {
      if (originalTimezone === undefined) delete process.env["TZ"];
      else process.env["TZ"] = originalTimezone;
    }
  });

  test("counts centuries of empty periods without a period-by-period replay", async () => {
    setSystemTime(new Date("2000-01-01T00:00:00Z"));
    const created = await budget("daily", 1);
    setSystemTime(new Date("2500-01-01T00:00:00Z"));
    expect((await getBudgetStatus(created.id))?.rolloverUnits).toBe(
      (Date.parse("2500-01-01T00:00:00Z") -
        Date.parse("2000-01-01T00:00:00Z")) /
        86_400_000,
    );
  });

  test("rejects unsafe amounts and fails closed if accrued allowance overflows", async () => {
    await expect(budget("daily", Number.MAX_SAFE_INTEGER + 1)).rejects.toThrow(
      "safe integer",
    );
    const created = await budget("daily", Number.MAX_SAFE_INTEGER);
    setSystemTime(new Date("2026-01-02T00:00:00Z"));
    await expect(getBudgetStatus(created.id)).rejects.toThrow("safe integer");
    await expect(
      shouldBlockOperation({ projectId: "rollover-project" }),
    ).rejects.toThrow("safe integer");
  });

  test("corrupt accounting state never becomes fresh spend allowance", async () => {
    const created = await budget();
    db.update(gatewayKvStore)
      .set({ valueJson: "{}" })
      .where(eq(gatewayKvStore.key, created.id))
      .run();
    await expect(getBudgetStatus(created.id)).rejects.toThrow(
      "invalid rollover",
    );
    await expect(
      shouldBlockOperation({ projectId: "rollover-project" }),
    ).rejects.toThrow("invalid rollover");
    await expect(
      updateBudget(created.id, { name: "Must roll back" }),
    ).rejects.toThrow("invalid rollover");
    expect((await getBudget(created.id))?.name).toBe("Rollover budget");
  });

  test.each([
    -10, 0.5,
  ])("rejects corrupt usage %s even when other records make its aggregate valid", async (invalidUnits) => {
    const created = await budget();
    spend(invalidUnits, "2026-01-01T01:00:00Z");
    spend(50 - invalidUnits, "2026-01-01T02:00:00Z");
    await expect(getBudgetStatus(created.id)).rejects.toThrow(
      "invalid cost records",
    );
    await expect(
      shouldBlockOperation({ projectId: "rollover-project" }),
    ).rejects.toThrow("invalid cost records");
    // The same corruption must not become carry on the next period boundary.
    setSystemTime(new Date("2026-01-02T12:00:00Z"));
    await expect(getBudgetStatus(created.id)).rejects.toThrow(
      "invalid cost records",
    );
    await expect(checkBudgetThresholds(created.id)).rejects.toThrow(
      "invalid cost records",
    );
  });

  test("failed epoch persistence rolls back budget creation and policy edits", async () => {
    const created = await budget();
    sqlite.exec(`CREATE TEMP TRIGGER fail_budget_epoch BEFORE INSERT ON gateway_kv_store
      WHEN NEW.namespace = 'budget_rollover_epochs'
      BEGIN SELECT RAISE(ABORT, 'epoch write failed'); END`);
    try {
      await expect(budget()).rejects.toThrow();
      expect(await listBudgets()).toHaveLength(1);
      await expect(
        updateBudget(created.id, { amountUnits: 500 }),
      ).rejects.toThrow();
      expect((await getBudget(created.id))?.amountUnits).toBe(100);
    } finally {
      sqlite.exec("DROP TRIGGER fail_budget_epoch");
    }
    setSystemTime(new Date("2026-01-02T00:00:00Z"));
    expect((await getBudgetStatus(created.id))?.rolloverUnits).toBe(100);
  });

  test("a new process recovers the policy epoch and incorporates late usage", () => {
    const databasePath = join(
      mkdtempSync(join(tmpdir(), "flywheel-budget-")),
      "gateway.db",
    );
    const serviceUrl = new URL("../services/budget.service.ts", import.meta.url)
      .href;
    const connectionUrl = new URL("../db/connection.ts", import.meta.url).href;
    const run = (script: string) => {
      const result = Bun.spawnSync([process.execPath, "--eval", script], {
        env: {
          ...process.env,
          NODE_ENV: "test",
          LOG_LEVEL: "silent",
          DB_FILE_NAME: databasePath,
        },
      });
      expect(result.exitCode).toBe(0);
      return JSON.parse(result.stdout.toString().trim());
    };
    const id = run(`
      import { setSystemTime } from "bun:test";
      const service = await import(${JSON.stringify(serviceUrl)});
      setSystemTime(new Date("2026-01-01T12:00:00Z"));
      const budget = await service.createBudget({ name: "Persisted", period: "daily", amountUnits: 100, rollover: true });
      console.log(JSON.stringify(budget.id));
    `);
    const nextProcess = `
      import { setSystemTime } from "bun:test";
      const service = await import(${JSON.stringify(serviceUrl)});
      setSystemTime(new Date("2026-01-03T12:00:00Z"));
    `;
    expect(
      run(`${nextProcess}
      console.log(JSON.stringify((await service.getBudgetStatus(${JSON.stringify(id)})).rolloverUnits));
    `),
    ).toBe(200);
    expect(
      run(`${nextProcess}
      const { sqlite } = await import(${JSON.stringify(connectionUrl)});
      sqlite.query("INSERT INTO cost_records (id, timestamp, model, provider, prompt_tokens, completion_tokens, prompt_cost_units, completion_cost_units, total_cost_units, success) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run("late-usage", Date.parse("2026-01-01T18:00:00Z") / 1000, "test-model", "openai", 1, 0, 30, 0, 30, 1);
      console.log(JSON.stringify((await service.getBudgetStatus(${JSON.stringify(id)})).rolloverUnits));
    `),
    ).toBe(170);
  });
});
