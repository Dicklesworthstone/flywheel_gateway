import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import { costForecasts, costRecords, db } from "../db";
import { costAnalytics } from "../routes/cost-analytics";
import {
  calculateForecastAccuracy,
  ForecastError,
  generateForecast,
  generateScenarios,
  getForecastById,
  getForecastForDate,
  getLatestForecast,
} from "../services/cost-forecast.service";

const DAY_MS = 86_400_000;
const TODAY = Date.UTC(2030, 2, 11);
const NOW = new Date(TODAY + 12 * 60 * 60 * 1000);
type Scope = { organizationId?: string; projectId?: string };

async function insertCost(
  day: number,
  costUnits: number,
  scope: Scope = {},
  offsetMs = 12 * 60 * 60 * 1000,
) {
  await db.insert(costRecords).values({
    id: `forecast-test-${crypto.randomUUID()}`,
    timestamp: new Date(TODAY + day * DAY_MS + offsetMs),
    ...scope,
    model: "forecast-test-model",
    provider: "local",
    promptTokens: 1,
    completionTokens: 0,
    promptCostUnits: costUnits,
    completionCostUnits: 0,
    totalCostUnits: costUnits,
    success: true,
  });
}

async function insertHistory(days: number, costUnits = 100, scope: Scope = {}) {
  for (let day = -days; day < 0; day++) {
    await insertCost(day, costUnits, scope);
  }
}

async function createForecastRequest(body: string) {
  return costAnalytics.request("/forecasts", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
}

describe("Cost forecasts from recorded usage", () => {
  beforeEach(async () => {
    setSystemTime(NOW);
    await db.delete(costForecasts);
    await db.delete(costRecords);
  });

  afterEach(async () => {
    await db.delete(costForecasts);
    await db.delete(costRecords);
    setSystemTime();
  });

  test("refuses an empty history instead of persisting a zero-cost forecast", async () => {
    await expect(generateForecast({})).rejects.toBeInstanceOf(ForecastError);
    const response = await createForecastRequest("{}");
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({
      error: { code: "INSUFFICIENT_COST_HISTORY" },
    });
    expect(db.select().from(costForecasts).all()).toHaveLength(0);
  });

  test("requires seven elapsed history days without padding an unknown baseline", async () => {
    await insertHistory(6);
    await expect(generateForecast({ historicalDays: 90 })).rejects.toThrow(
      "only 6 days have been observed",
    );
    await insertCost(-7, 100);
    const forecast = await generateForecast({ historicalDays: 90 });
    expect(forecast.historicalDaysUsed).toBe(7);
    expect(forecast.accuracyMetrics).toEqual({});
  });

  test("validates direct service options before reading or storing forecasts", async () => {
    for (const horizonDays of [0, -1, 1.5, 91, Number.NaN, Infinity]) {
      await expect(generateForecast({ horizonDays })).rejects.toThrow(
        "Forecast horizon",
      );
    }
    for (const historicalDays of [0, 6, 7.5, 366, Number.NaN, Infinity]) {
      await expect(generateForecast({ historicalDays })).rejects.toThrow(
        "Historical window",
      );
    }
    await expect(generateForecast({ methodology: "arima" })).rejects.toThrow(
      "Forecast methodology",
    );
    expect(db.select().from(costForecasts).all()).toHaveLength(0);
  });

  test("rejects malformed request bodies and invalid horizons as client errors", async () => {
    for (const body of [
      "{",
      "null",
      "[]",
      '{"horizonDays":0}',
      '{"horizonDays":91}',
      '{"historicalDays":6}',
      '{"methodology":"prophet"}',
    ]) {
      expect((await createForecastRequest(body)).status).toBe(400);
    }
    expect(db.select().from(costForecasts).all()).toHaveLength(0);
  });

  test("buckets Unix-second records into complete UTC days for every method", async () => {
    await insertHistory(7, 80);
    for (let day = -7; day < 0; day++) {
      await insertCost(day, 20, {}, 23 * 60 * 60 * 1000);
    }
    // The left boundary is included, but earlier records, partial today, and
    // future-dated records must never bias the seven-day training series.
    await insertCost(-8, 1_000_000, {}, DAY_MS - 1_000);
    await insertCost(0, 1_000_000, {}, 0);
    await insertCost(5, 1_000_000);
    for (const methodology of ["linear", "exponential", "ensemble"] as const) {
      const forecast = await generateForecast({
        horizonDays: 3,
        historicalDays: 7,
        methodology,
      });
      expect(forecast.historicalDaysUsed).toBe(7);
      expect(forecast.totalForecastUnits).toBe(300);
      expect(
        forecast.dailyForecasts.map((day) => day.date.toISOString()),
      ).toEqual([
        "2030-03-11T00:00:00.000Z",
        "2030-03-12T00:00:00.000Z",
        "2030-03-13T00:00:00.000Z",
      ]);
      expect(
        forecast.dailyForecasts.map((day) => day.predictedCostUnits),
      ).toEqual([100, 100, 100]);
    }
  });

  test("keeps idle calendar days in a sparse history instead of compressing time", async () => {
    await insertCost(-7, 100);
    await insertCost(-1, 100);
    const forecast = await generateForecast({
      methodology: "linear",
      horizonDays: 1,
    });
    expect(forecast.historicalDaysUsed).toBe(7);
    // [100,0,0,0,0,0,100] has zero slope and mean 200/7, not 100.
    expect(forecast.totalForecastUnits).toBe(29);
    expect(forecast.dailyForecasts[0]?.date.getTime()).toBe(TODAY);
  });

  test("distinguishes observed free usage from absent history", async () => {
    await insertHistory(14, 0);
    const forecast = await generateForecast({ horizonDays: 1 });
    expect(forecast.totalForecastUnits).toBe(0);
    expect(forecast.historicalDaysUsed).toBe(14);
    expect(forecast.accuracyMetrics).toEqual({ rmse: 0 });
    expect((await getLatestForecast())?.accuracyMetrics).toEqual({ rmse: 0 });
  });

  test("rejects invalid daily cost amounts rather than producing invalid predictions", async () => {
    await insertHistory(7);
    await insertCost(-2, -1);
    await expect(generateForecast({})).rejects.toThrow(
      "invalid or out-of-range",
    );
    expect(db.select().from(costForecasts).all()).toHaveLength(0);
  });

  test("backtests the requested method against held-out days", async () => {
    for (let day = -14; day < 0; day++) {
      await insertCost(day, (day + 15) * 100);
    }
    const forecast = await generateForecast({
      methodology: "linear",
      horizonDays: 1,
    });
    expect(forecast.totalForecastUnits).toBe(1_500);
    expect(forecast.accuracyMetrics).toEqual({ mape: 0, rmse: 0 });
    expect((await getLatestForecast())?.accuracyMetrics).toEqual({
      mape: 0,
      rmse: 0,
    });
  });

  test("rehydrates persisted forecast dates for the dashboard, date lookup, and scenarios", async () => {
    await insertHistory(7);
    const created = await createForecastRequest('{"horizonDays":2}');
    expect(created.status).toBe(201);
    const { data: creation } = await created.json();
    expect(creation.historicalDaysUsed).toBe(7);

    const loaded = await getForecastById(creation.id);
    if (!loaded) throw new Error("Expected persisted forecast");
    expect(loaded.dailyForecasts[0]?.date).toBeInstanceOf(Date);
    expect(loaded.accuracyMetrics).toEqual({});
    expect(
      getForecastForDate(
        loaded,
        new Date("2030-03-12T01:00:00+09:00"),
      )?.date.toISOString(),
    ).toBe("2030-03-11T00:00:00.000Z");
    const scenarios = await generateScenarios(loaded);
    expect(scenarios[0]?.dailyForecasts[0]?.date).toBeInstanceOf(Date);

    const latest = await costAnalytics.request("/forecasts/latest");
    expect(latest.status).toBe(200);
    const { data } = await latest.json();
    expect(data.id).toBe(creation.id);
    expect(data.dailyForecasts).toHaveLength(2);
    expect(data.dailyForecasts[0].date).toBe("2030-03-11T00:00:00.000Z");
    expect(data.accuracyMetrics).toEqual({});
  });

  test("uses exactly the requested aggregate scope for latest forecasts", async () => {
    const first = { organizationId: "org-a", projectId: "project-a" };
    const second = { organizationId: "org-a", projectId: "project-b" };
    await insertHistory(7, 100, first);
    await insertHistory(7, 200, second);
    await insertHistory(7, 900, { organizationId: "org-b" });

    const global = await generateForecast({ horizonDays: 1 });
    setSystemTime(new Date(NOW.getTime() + 1_000));
    const organization = await generateForecast({
      organizationId: "org-a",
      horizonDays: 1,
    });
    setSystemTime(new Date(NOW.getTime() + 2_000));
    const project = await generateForecast({ ...first, horizonDays: 1 });
    expect(global.totalForecastUnits).toBe(1_200);
    expect(organization.totalForecastUnits).toBe(300);
    expect(project.totalForecastUnits).toBe(100);
    expect((await getLatestForecast())?.id).toBe(global.id);
    expect((await getLatestForecast({ organizationId: "org-a" }))?.id).toBe(
      organization.id,
    );
    expect((await getLatestForecast(first))?.id).toBe(project.id);
    expect(await getLatestForecast(second)).toBeUndefined();
    expect(await getLatestForecast({ projectId: "project-a" })).toBeUndefined();
    expect(
      await getForecastById(project.id, { organizationId: "org-b" }),
    ).toBeUndefined();
  });

  test("does not return a project forecast when the requested aggregate has never been generated", async () => {
    await insertHistory(7, 100, { projectId: "one-project" });
    await generateForecast({ projectId: "one-project" });
    expect(await getLatestForecast()).toBeUndefined();
    const response = await costAnalytics.request("/forecasts/latest");
    expect(response.status).toBe(200);
    expect((await response.json()).data).toBeNull();
  });

  test("accuracy waits for complete days and exposes unvalidated state without a false 404", async () => {
    await insertHistory(7);
    const forecast = await generateForecast({ horizonDays: 2 });
    const accuracy = await calculateForecastAccuracy(forecast.id);
    expect(accuracy).toEqual({
      forecastId: forecast.id,
      validatedDays: 0,
      percentageErrorDays: 0,
    });
    const response = await costAnalytics.request(
      `/forecasts/${forecast.id}/accuracy`,
    );
    expect(response.status).toBe(200);
    expect((await response.json()).data).toEqual(accuracy);
    expect(
      (await costAnalytics.request("/forecasts/missing/accuracy")).status,
    ).toBe(404);
  });

  test("accuracy counts each UTC midnight once and excludes partial days and other scopes", async () => {
    const scope = { organizationId: "org-a", projectId: "project-a" };
    await insertHistory(7, 100, scope);
    const forecast = await generateForecast({ ...scope, horizonDays: 3 });
    await insertCost(0, 100, scope, 0);
    await insertCost(1, 300, scope, 0);
    await insertCost(2, 900, scope, 0);
    await insertCost(0, 50_000, { organizationId: "org-b" }, 0);
    setSystemTime(new Date(TODAY + 2 * DAY_MS + 12 * 60 * 60 * 1000));

    const accuracy = await calculateForecastAccuracy(forecast.id, scope);
    expect(accuracy?.validatedDays).toBe(2);
    expect(accuracy?.percentageErrorDays).toBe(2);
    expect(accuracy?.mape).toBeCloseTo(100 / 3);
    expect(accuracy?.rmse).toBeCloseTo(Math.sqrt(20_000));
    expect(
      await calculateForecastAccuracy(forecast.id, { organizationId: "org-b" }),
    ).toBeUndefined();
    const response = await costAnalytics.request(
      `/forecasts/${forecast.id}/accuracy?projectId=another-project`,
    );
    expect(response.status).toBe(404);
  });

  test("zero-spend validation days count toward absolute error without inventing percentage accuracy", async () => {
    await insertHistory(7, 100);
    const forecast = await generateForecast({ horizonDays: 2 });
    setSystemTime(new Date(TODAY + DAY_MS + 12 * 60 * 60 * 1000));
    expect(await calculateForecastAccuracy(forecast.id)).toEqual({
      forecastId: forecast.id,
      validatedDays: 1,
      percentageErrorDays: 0,
      rmse: 100,
    });
  });
});
