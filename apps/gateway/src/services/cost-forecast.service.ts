/**
 * Cost Forecast Service
 *
 * Generates cost forecasts using statistical methods.
 * Implements linear regression, exponential smoothing, and ensemble approaches.
 */

import { and, desc, eq, gte, isNull, lt, sql } from "drizzle-orm";
import { db } from "../db/connection";
import { costForecasts, costRecords } from "../db/schema";
import { getCorrelationId, getLogger } from "../middleware/correlation";
import type {
  CostForecast,
  CostTrend,
  DailyForecast,
  ForecastMethodology,
  ForecastScenario,
} from "../models/cost";

// ============================================================================
// Constants
// ============================================================================

/** Default forecast horizon in days */
const DEFAULT_HORIZON_DAYS = 30;

/** Minimum historical days required for forecasting */
const MIN_HISTORICAL_DAYS = 7;

/** Default historical days to use for training */
const DEFAULT_HISTORICAL_DAYS = 90;

const DAY_MS = 24 * 60 * 60 * 1000;
const VALIDATION_DAYS = 7;

type ForecastScope = { organizationId?: string; projectId?: string };
type HistoricalDay = { date: Date; costUnits: number };

export class ForecastError extends Error {
  constructor(
    message: string,
    readonly code:
      | "INVALID_FORECAST_OPTIONS"
      | "INSUFFICIENT_COST_HISTORY"
      | "INVALID_COST_HISTORY"
      | "INVALID_FORECAST_DATA",
    readonly status: 400 | 422 = 422,
  ) {
    super(message);
    this.name = "ForecastError";
  }
}

function startOfUtcDay(date: Date): Date {
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
  );
}

function validateOptions(
  horizonDays: number,
  historicalDays: number,
  methodology: ForecastMethodology,
): void {
  if (!Number.isInteger(horizonDays) || horizonDays < 1 || horizonDays > 90) {
    throw new ForecastError(
      "Forecast horizon must be an integer between 1 and 90 days",
      "INVALID_FORECAST_OPTIONS",
      400,
    );
  }
  if (
    !Number.isInteger(historicalDays) ||
    historicalDays < MIN_HISTORICAL_DAYS ||
    historicalDays > 365
  ) {
    throw new ForecastError(
      "Historical window must be an integer between 7 and 365 days",
      "INVALID_FORECAST_OPTIONS",
      400,
    );
  }
  if (!["linear", "exponential", "ensemble"].includes(methodology)) {
    throw new ForecastError(
      "Forecast methodology must be linear, exponential, or ensemble",
      "INVALID_FORECAST_OPTIONS",
      400,
    );
  }
}

function validateDailyCost(costUnits: number, minimumCost: number): void {
  if (
    !Number.isSafeInteger(costUnits) ||
    costUnits < 0 ||
    !Number.isSafeInteger(minimumCost) ||
    minimumCost < 0
  ) {
    throw new ForecastError(
      "Cost history contains invalid or out-of-range cost amounts",
      "INVALID_COST_HISTORY",
    );
  }
}

function errorMetrics(actual: number[], predicted: number[]) {
  let sumAbsPercent = 0;
  let sumSquaredError = 0;
  let percentageErrorDays = 0;
  let validatedDays = 0;

  for (let i = 0; i < actual.length; i++) {
    const observed = actual[i];
    const estimate = predicted[i];
    if (observed === undefined || estimate === undefined) continue;
    validatedDays++;
    sumSquaredError += (observed - estimate) ** 2;
    // Percentage error is undefined at zero actual spend. Those days still
    // contribute to RMSE, so forecasting spend on an idle day is not free.
    if (observed > 0) {
      percentageErrorDays++;
      sumAbsPercent += Math.abs((observed - estimate) / observed);
    }
  }

  return {
    validatedDays,
    percentageErrorDays,
    ...(validatedDays > 0 && {
      rmse: Math.sqrt(sumSquaredError / validatedDays),
    }),
    ...(percentageErrorDays > 0 && {
      mape: (sumAbsPercent / percentageErrorDays) * 100,
    }),
  };
}

// ============================================================================
// Statistical Helpers
// ============================================================================

/**
 * Calculate mean of an array.
 */
function mean(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

/**
 * Calculate standard deviation of an array.
 */
function stdDev(values: number[]): number {
  if (values.length < 2) return 0;
  const avg = mean(values);
  const squareDiffs = values.map((v) => (v - avg) ** 2);
  return Math.sqrt(
    squareDiffs.reduce((a, b) => a + b, 0) / (values.length - 1),
  );
}

/**
 * Simple linear regression.
 * Returns slope (m) and intercept (b) for y = mx + b.
 */
function linearRegression(
  xValues: number[],
  yValues: number[],
): { slope: number; intercept: number; r2: number } {
  const n = Math.min(xValues.length, yValues.length);
  if (n < 2) {
    return { slope: 0, intercept: mean(yValues), r2: 0 };
  }

  const xMean = mean(xValues);
  const yMean = mean(yValues);

  let numerator = 0;
  let denominator = 0;

  for (let i = 0; i < n; i++) {
    const x = xValues[i];
    const y = yValues[i];
    if (x === undefined || y === undefined) continue;
    numerator += (x - xMean) * (y - yMean);
    denominator += (x - xMean) ** 2;
  }

  const slope = denominator !== 0 ? numerator / denominator : 0;
  const intercept = yMean - slope * xMean;

  // Calculate R-squared
  let ssRes = 0;
  let ssTot = 0;
  for (let i = 0; i < n; i++) {
    const x = xValues[i];
    const y = yValues[i];
    if (x === undefined || y === undefined) continue;
    const predicted = slope * x + intercept;
    ssRes += (y - predicted) ** 2;
    ssTot += (y - yMean) ** 2;
  }
  const r2 = ssTot !== 0 ? 1 - ssRes / ssTot : 0;

  return { slope, intercept, r2 };
}

/**
 * Simple exponential smoothing.
 * Returns the smoothed forecast value.
 */
function exponentialSmoothing(values: number[], alpha: number = 0.3): number[] {
  const firstValue = values[0];
  if (values.length === 0 || firstValue === undefined) return [];

  const smoothed: number[] = [firstValue];

  for (let i = 1; i < values.length; i++) {
    const currValue = values[i];
    const prevSmoothed = smoothed[i - 1];
    if (currValue === undefined || prevSmoothed === undefined) continue;
    smoothed.push(alpha * currValue + (1 - alpha) * prevSmoothed);
  }

  return smoothed;
}

/**
 * Detect weekly seasonality in data.
 */
function detectSeasonality(dailyValues: number[]): boolean {
  if (dailyValues.length < 14) return false;

  // Simple check: compare variance within weeks vs across weeks
  const weeks: number[][] = [];
  for (let i = 0; i < dailyValues.length; i += 7) {
    const week = dailyValues.slice(i, Math.min(i + 7, dailyValues.length));
    if (week.length === 7) {
      weeks.push(week);
    }
  }

  if (weeks.length < 2) return false;

  // Calculate average day-of-week pattern
  const dayAverages = Array.from({ length: 7 }, () => [] as number[]);
  for (const week of weeks) {
    for (let d = 0; d < 7; d++) {
      const dayArray = dayAverages[d];
      const weekValue = week[d];
      if (dayArray !== undefined && weekValue !== undefined) {
        dayArray.push(weekValue);
      }
    }
  }

  // Check if day-of-week variation is significant
  const dayMeans = dayAverages.map(mean);
  const _overallMean = mean(dailyValues);
  const dayVariation = stdDev(dayMeans);
  const overallVariation = stdDev(dailyValues);

  // Seasonality is significant if day-of-week variation is >20% of overall variation
  return overallVariation > 0 && dayVariation / overallVariation > 0.2;
}

// ============================================================================
// Forecasting Methods
// ============================================================================

/**
 * Generate forecast using linear trend.
 */
function forecastLinear(
  historicalData: Array<{ date: Date; costUnits: number }>,
  horizonDays: number,
): DailyForecast[] {
  const n = historicalData.length;
  if (n === 0) {
    return [];
  }

  // Convert dates to day indices
  const firstDataPoint = historicalData[0];
  if (!firstDataPoint) {
    return [];
  }
  const baseDate = firstDataPoint.date.getTime();
  const xValues = historicalData.map(
    (d) => (d.date.getTime() - baseDate) / (24 * 60 * 60 * 1000),
  );
  const yValues = historicalData.map((d) => d.costUnits);

  const { slope, intercept } = linearRegression(xValues, yValues);

  // Calculate prediction error for confidence intervals
  const predictions = xValues.map((x) => slope * x + intercept);
  const errors = yValues.map((y, i) => y - (predictions[i] ?? 0));
  const errorStd = stdDev(errors);

  // Z-score for 95% confidence
  const zScore = 1.96;

  const forecasts: DailyForecast[] = [];
  const lastX = xValues.at(-1) ?? 0;

  for (let i = 1; i <= horizonDays; i++) {
    const x = lastX + i;
    const predicted = Math.max(0, slope * x + intercept);

    // Confidence interval widens with forecast horizon
    const intervalWidth =
      zScore * errorStd * Math.sqrt(1 + 1 / n + (i * i) / n);

    const date = new Date(baseDate + x * 24 * 60 * 60 * 1000);
    forecasts.push({
      date,
      predictedCostUnits: Math.round(predicted),
      lowerBoundUnits: Math.round(Math.max(0, predicted - intervalWidth)),
      upperBoundUnits: Math.round(predicted + intervalWidth),
      confidence: Math.max(0.5, 1 - i / (horizonDays * 2)), // Decreasing confidence
    });
  }

  return forecasts;
}

/**
 * Generate forecast using exponential smoothing.
 */
function forecastExponential(
  historicalData: Array<{ date: Date; costUnits: number }>,
  horizonDays: number,
): DailyForecast[] {
  if (historicalData.length === 0) {
    return [];
  }

  const values = historicalData.map((d) => d.costUnits);
  const smoothed = exponentialSmoothing(values, 0.3);
  const lastSmoothedValue = smoothed[smoothed.length - 1];
  if (lastSmoothedValue === undefined) {
    return [];
  }
  const lastSmoothed = lastSmoothedValue;

  // Calculate trend from smoothed data
  const recentSmoothed = smoothed.slice(-14);
  const firstRecent = recentSmoothed[0];
  const lastRecent = recentSmoothed[recentSmoothed.length - 1];
  const trend =
    recentSmoothed.length > 1 &&
    firstRecent !== undefined &&
    lastRecent !== undefined
      ? (lastRecent - firstRecent) / recentSmoothed.length
      : 0;

  // Error estimation
  const errors = values.map((v, i) => v - (smoothed[i] ?? 0));
  const errorStd = stdDev(errors);
  const zScore = 1.96;

  const forecasts: DailyForecast[] = [];
  const lastDataPoint = historicalData[historicalData.length - 1];
  if (!lastDataPoint) {
    return [];
  }
  const lastDate = lastDataPoint.date;

  for (let i = 1; i <= horizonDays; i++) {
    const predicted = Math.max(0, lastSmoothed + trend * i);
    const intervalWidth = zScore * errorStd * Math.sqrt(i);

    const date = new Date(lastDate.getTime() + i * 24 * 60 * 60 * 1000);
    forecasts.push({
      date,
      predictedCostUnits: Math.round(predicted),
      lowerBoundUnits: Math.round(Math.max(0, predicted - intervalWidth)),
      upperBoundUnits: Math.round(predicted + intervalWidth),
      confidence: Math.max(0.5, 1 - i / (horizonDays * 2)),
    });
  }

  return forecasts;
}

/**
 * Generate ensemble forecast (average of methods).
 */
function forecastEnsemble(
  historicalData: Array<{ date: Date; costUnits: number }>,
  horizonDays: number,
): DailyForecast[] {
  const linearForecasts = forecastLinear(historicalData, horizonDays);
  const exponentialForecasts = forecastExponential(historicalData, horizonDays);

  if (linearForecasts.length === 0) return exponentialForecasts;
  if (exponentialForecasts.length === 0) return linearForecasts;

  return linearForecasts.map((lf, i) => {
    const ef = exponentialForecasts[i];
    if (!ef) {
      // If exponential forecast is missing for this index, use linear only
      return lf;
    }
    return {
      date: lf.date,
      predictedCostUnits: Math.round(
        (lf.predictedCostUnits + ef.predictedCostUnits) / 2,
      ),
      lowerBoundUnits: Math.round(
        Math.min(lf.lowerBoundUnits, ef.lowerBoundUnits),
      ),
      upperBoundUnits: Math.round(
        Math.max(lf.upperBoundUnits, ef.upperBoundUnits),
      ),
      confidence: (lf.confidence + ef.confidence) / 2,
    };
  });
}

function runForecast(
  historicalData: HistoricalDay[],
  horizonDays: number,
  methodology: ForecastMethodology,
): DailyForecast[] {
  switch (methodology) {
    case "linear":
      return forecastLinear(historicalData, horizonDays);
    case "exponential":
      return forecastExponential(historicalData, horizonDays);
    default:
      return forecastEnsemble(historicalData, horizonDays);
  }
}

function hydrateDailyForecasts(value: unknown): DailyForecast[] {
  if (!Array.isArray(value)) {
    throw new ForecastError(
      "Stored forecast has invalid daily data",
      "INVALID_FORECAST_DATA",
    );
  }
  return value.map((point: unknown) => {
    if (!point || typeof point !== "object") {
      throw new ForecastError(
        "Stored forecast has invalid daily data",
        "INVALID_FORECAST_DATA",
      );
    }
    const data = point as Record<string, unknown>;
    const rawDate = data["date"];
    const date =
      rawDate instanceof Date || typeof rawDate === "string"
        ? new Date(rawDate)
        : new Date(Number.NaN);
    const predictedCostUnits = data["predictedCostUnits"];
    const lowerBoundUnits = data["lowerBoundUnits"];
    const upperBoundUnits = data["upperBoundUnits"];
    const confidence = data["confidence"];
    if (
      !Number.isFinite(date.getTime()) ||
      typeof predictedCostUnits !== "number" ||
      !Number.isSafeInteger(predictedCostUnits) ||
      predictedCostUnits < 0 ||
      typeof lowerBoundUnits !== "number" ||
      !Number.isSafeInteger(lowerBoundUnits) ||
      lowerBoundUnits < 0 ||
      lowerBoundUnits > predictedCostUnits ||
      typeof upperBoundUnits !== "number" ||
      !Number.isSafeInteger(upperBoundUnits) ||
      upperBoundUnits < predictedCostUnits ||
      typeof confidence !== "number" ||
      !Number.isFinite(confidence) ||
      confidence < 0 ||
      confidence > 1
    ) {
      throw new ForecastError(
        "Forecast contains invalid dates or out-of-range predictions",
        "INVALID_FORECAST_DATA",
      );
    }
    return {
      date,
      predictedCostUnits,
      lowerBoundUnits,
      upperBoundUnits,
      confidence,
    };
  });
}

// ============================================================================
// Main Forecast Generation
// ============================================================================

/**
 * Generate a cost forecast.
 */
export async function generateForecast(options: {
  organizationId?: string;
  projectId?: string;
  horizonDays?: number;
  historicalDays?: number;
  methodology?: ForecastMethodology;
}): Promise<CostForecast> {
  const correlationId = getCorrelationId();
  const log = getLogger();

  const horizonDays = options.horizonDays ?? DEFAULT_HORIZON_DAYS;
  const historicalDays = options.historicalDays ?? DEFAULT_HISTORICAL_DAYS;
  const methodology = options.methodology ?? "ensemble";
  validateOptions(horizonDays, historicalDays, methodology);

  // Train on completed UTC days only: [today - historicalDays, today).
  // Including today's partial usage would create an artificial falling trend.
  const now = new Date();
  const today = startOfUtcDay(now);
  const since = new Date(today.getTime() - historicalDays * DAY_MS);
  const conditions = [
    gte(costRecords.timestamp, since),
    lt(costRecords.timestamp, today),
  ];

  if (options.organizationId) {
    conditions.push(eq(costRecords.organizationId, options.organizationId));
  }
  if (options.projectId) {
    conditions.push(eq(costRecords.projectId, options.projectId));
  }

  const dailyData = await db
    .select({
      date: sql<string>`date(${costRecords.timestamp}, 'unixepoch')`,
      costUnits: sql<number>`sum(${costRecords.totalCostUnits})`,
      minimumCost: sql<number>`min(${costRecords.totalCostUnits})`,
    })
    .from(costRecords)
    .where(and(...conditions))
    .groupBy(sql`date(${costRecords.timestamp}, 'unixepoch')`)
    .orderBy(sql`date(${costRecords.timestamp}, 'unixepoch')`);

  const firstObservedDay = dailyData[0];
  if (!firstObservedDay) {
    throw new ForecastError(
      "At least 7 completed UTC days of cost history are required; no cost records were observed in this window",
      "INSUFFICIENT_COST_HISTORY",
    );
  }
  const firstDate = new Date(`${firstObservedDay.date}T00:00:00.000Z`);
  const observedDays = (today.getTime() - firstDate.getTime()) / DAY_MS;
  if (!Number.isInteger(observedDays) || observedDays < MIN_HISTORICAL_DAYS) {
    throw new ForecastError(
      `At least 7 completed UTC days of cost history are required; only ${observedDays} days have been observed`,
      "INSUFFICIENT_COST_HISTORY",
    );
  }

  const costsByDate = new Map<string, number>();
  for (const row of dailyData) {
    validateDailyCost(row.costUnits, row.minimumCost);
    costsByDate.set(row.date, row.costUnits);
  }
  // Missing days after the first observed record represent zero recorded spend.
  // Do not invent a pre-observation baseline, and keep idle days in the series
  // so seven sporadic charges are not treated as seven consecutive days.
  const historicalData: HistoricalDay[] = Array.from(
    { length: observedDays },
    (_, index) => {
      const date = new Date(firstDate.getTime() + index * DAY_MS);
      return {
        date,
        costUnits: costsByDate.get(date.toISOString().slice(0, 10)) ?? 0,
      };
    },
  );
  // The final training day is yesterday, so all methods start at today UTC.
  const dailyForecasts = hydrateDailyForecasts(
    runForecast(historicalData, horizonDays, methodology),
  );

  // Calculate totals and confidence intervals
  const totalForecastUnits = dailyForecasts.reduce(
    (sum, f) => sum + f.predictedCostUnits,
    0,
  );
  const confidenceLower = dailyForecasts.reduce(
    (sum, f) => sum + f.lowerBoundUnits,
    0,
  );
  const confidenceUpper = dailyForecasts.reduce(
    (sum, f) => sum + f.upperBoundUnits,
    0,
  );
  if (
    !Number.isSafeInteger(totalForecastUnits) ||
    !Number.isSafeInteger(confidenceLower) ||
    !Number.isSafeInteger(confidenceUpper)
  ) {
    throw new ForecastError(
      "Forecast total exceeds the supported cost range",
      "INVALID_FORECAST_DATA",
    );
  }

  // Detect trend and seasonality
  const values = historicalData.map((d) => d.costUnits);
  const seasonalityDetected = detectSeasonality(values);

  // Calculate trend direction
  let trendDirection: CostTrend = "stable";
  let trendStrength = 0;
  if (historicalData.length >= 7) {
    const recent = values.slice(-7);
    const earlier = values.slice(-14, -7);
    if (earlier.length > 0) {
      const recentMean = mean(recent);
      const earlierMean = mean(earlier);
      const change =
        earlierMean > 0
          ? (recentMean - earlierMean) / earlierMean
          : recentMean > 0
            ? 1
            : 0;
      if (change > 0.1) {
        trendDirection = "up";
        trendStrength = Math.min(1, change);
      } else if (change < -0.1) {
        trendDirection = "down";
        trendStrength = Math.min(1, Math.abs(change));
      }
    }
  }

  // Calculate accuracy metrics (based on validation if enough data)
  let accuracyMetrics: CostForecast["accuracyMetrics"] = {};
  if (historicalData.length >= MIN_HISTORICAL_DAYS + VALIDATION_DAYS) {
    // Backtest the requested method against held-out complete days. An absent
    // error metric means unvalidated, not a perfect 0% error forecast.
    const trainData = historicalData.slice(0, -VALIDATION_DAYS);
    const testData = historicalData.slice(-VALIDATION_DAYS);
    const testForecasts = runForecast(trainData, VALIDATION_DAYS, methodology);
    const metrics = errorMetrics(
      testData.map((day) => day.costUnits),
      testForecasts.map((day) => day.predictedCostUnits),
    );
    accuracyMetrics = {
      ...(metrics.mape !== undefined && { mape: metrics.mape }),
      ...(metrics.rmse !== undefined && { rmse: metrics.rmse }),
    };
  }

  // Generate unique ID
  const randomBytes = new Uint8Array(6);
  crypto.getRandomValues(randomBytes);
  const random = Array.from(randomBytes)
    .map((b) => b.toString(36).padStart(2, "0"))
    .join("")
    .slice(0, 8);
  const id = `forecast_${Date.now()}_${random}`;

  const forecast: CostForecast = {
    id,
    forecastDate: now,
    horizonDays,
    ...(options.organizationId !== undefined && {
      organizationId: options.organizationId,
    }),
    ...(options.projectId !== undefined && { projectId: options.projectId }),
    dailyForecasts,
    totalForecastUnits,
    confidenceInterval95: {
      lower: confidenceLower,
      upper: confidenceUpper,
    },
    methodology,
    accuracyMetrics,
    historicalDaysUsed: historicalData.length,
    seasonalityDetected,
    trendDirection,
    trendStrength,
    createdAt: now,
  };

  // Store forecast in database
  await db.insert(costForecasts).values({
    id: forecast.id,
    organizationId: forecast.organizationId ?? null,
    projectId: forecast.projectId ?? null,
    forecastDate: forecast.forecastDate,
    horizonDays: forecast.horizonDays,
    methodology: forecast.methodology,
    dailyForecasts: forecast.dailyForecasts,
    totalForecastUnits: forecast.totalForecastUnits,
    confidenceLower: forecast.confidenceInterval95.lower,
    confidenceUpper: forecast.confidenceInterval95.upper,
    mape: forecast.accuracyMetrics.mape ?? null,
    rmse: forecast.accuracyMetrics.rmse ?? null,
    historicalDaysUsed: forecast.historicalDaysUsed,
    seasonalityDetected: forecast.seasonalityDetected,
    trendDirection: forecast.trendDirection,
    trendStrength: forecast.trendStrength,
    createdAt: forecast.createdAt,
  });

  log.info({
    type: "forecast:generated",
    correlationId,
    forecastId: id,
    horizonDays,
    methodology,
    totalForecastUnits,
    historicalDaysUsed: historicalData.length,
  });

  return forecast;
}

function mapForecastRow(row: typeof costForecasts.$inferSelect): CostForecast {
  const result: CostForecast = {
    id: row.id,
    forecastDate: row.forecastDate,
    horizonDays: row.horizonDays,
    dailyForecasts: hydrateDailyForecasts(row.dailyForecasts),
    totalForecastUnits: row.totalForecastUnits,
    confidenceInterval95: {
      lower: row.confidenceLower,
      upper: row.confidenceUpper,
    },
    methodology: row.methodology as ForecastMethodology,
    accuracyMetrics: {
      ...(row.mape !== null && { mape: row.mape }),
      ...(row.rmse !== null && { rmse: row.rmse }),
    },
    historicalDaysUsed: row.historicalDaysUsed,
    seasonalityDetected: row.seasonalityDetected,
    trendDirection: (row.trendDirection as CostTrend) ?? "stable",
    trendStrength: row.trendStrength ?? 0,
    createdAt: row.createdAt,
  };
  if (row.organizationId !== null) {
    result.organizationId = row.organizationId;
  }
  if (row.projectId !== null) {
    result.projectId = row.projectId;
  }
  return result;
}

/**
 * Get the latest forecast.
 */
export async function getLatestForecast(
  filter?: ForecastScope,
): Promise<CostForecast | undefined> {
  // Forecasts aggregate a particular scope. A project forecast cannot stand in
  // for an organization-wide or global forecast merely because it is newer.
  const conditions = [
    filter?.organizationId
      ? eq(costForecasts.organizationId, filter.organizationId)
      : isNull(costForecasts.organizationId),
    filter?.projectId
      ? eq(costForecasts.projectId, filter.projectId)
      : isNull(costForecasts.projectId),
  ];

  const rows = await db
    .select()
    .from(costForecasts)
    .where(and(...conditions))
    .orderBy(desc(costForecasts.createdAt), desc(costForecasts.id))
    .limit(1);

  const row = rows[0];
  if (!row) return undefined;

  return mapForecastRow(row);
}

/**
 * Get forecast by ID.
 */
export async function getForecastById(
  forecastId: string,
  filter?: ForecastScope,
): Promise<CostForecast | undefined> {
  const conditions = [eq(costForecasts.id, forecastId)];

  if (filter?.organizationId) {
    conditions.push(eq(costForecasts.organizationId, filter.organizationId));
  }
  if (filter?.projectId) {
    conditions.push(eq(costForecasts.projectId, filter.projectId));
  }

  const rows = await db
    .select()
    .from(costForecasts)
    .where(and(...conditions))
    .limit(1);

  const row = rows[0];
  if (!row) return undefined;

  return mapForecastRow(row);
}

/**
 * Generate scenario analysis.
 */
export async function generateScenarios(
  baseForecast: CostForecast,
): Promise<ForecastScenario[]> {
  const scenarios: ForecastScenario[] = [];

  // Optimistic scenario (-20%)
  scenarios.push({
    name: "Optimistic",
    description: "20% reduction through optimization",
    adjustmentPercent: -20,
    totalForecastUnits: Math.round(baseForecast.totalForecastUnits * 0.8),
    dailyForecasts: baseForecast.dailyForecasts.map((f) => ({
      ...f,
      predictedCostUnits: Math.round(f.predictedCostUnits * 0.8),
      lowerBoundUnits: Math.round(f.lowerBoundUnits * 0.8),
      upperBoundUnits: Math.round(f.upperBoundUnits * 0.8),
    })),
  });

  // Base scenario (current forecast)
  scenarios.push({
    name: "Base",
    description: "Current trend continues",
    adjustmentPercent: 0,
    totalForecastUnits: baseForecast.totalForecastUnits,
    dailyForecasts: baseForecast.dailyForecasts,
  });

  // Growth scenario (+30%)
  scenarios.push({
    name: "Growth",
    description: "30% increase from scaling",
    adjustmentPercent: 30,
    totalForecastUnits: Math.round(baseForecast.totalForecastUnits * 1.3),
    dailyForecasts: baseForecast.dailyForecasts.map((f) => ({
      ...f,
      predictedCostUnits: Math.round(f.predictedCostUnits * 1.3),
      lowerBoundUnits: Math.round(f.lowerBoundUnits * 1.1),
      upperBoundUnits: Math.round(f.upperBoundUnits * 1.5),
    })),
  });

  return scenarios;
}

/**
 * Get forecast for a specific date.
 */
export function getForecastForDate(
  forecast: CostForecast,
  date: Date,
): DailyForecast | undefined {
  const targetDate = startOfUtcDay(date).getTime();
  return forecast.dailyForecasts.find(
    (point) => startOfUtcDay(point.date).getTime() === targetDate,
  );
}

/**
 * Calculate forecast accuracy for a completed period.
 */
export async function calculateForecastAccuracy(
  forecastId: string,
  filter?: ForecastScope,
): Promise<
  | {
      forecastId: string;
      validatedDays: number;
      percentageErrorDays: number;
      mape?: number;
      rmse?: number;
      accuracy?: number;
    }
  | undefined
> {
  const forecast = await getForecastById(forecastId, filter);
  if (!forecast) return undefined;

  const today = startOfUtcDay(new Date());
  const completedDays = forecast.dailyForecasts.filter(
    (point) => startOfUtcDay(point.date).getTime() + DAY_MS <= today.getTime(),
  );
  if (completedDays.length === 0) {
    return { forecastId, validatedDays: 0, percentageErrorDays: 0 };
  }

  // Only completed UTC days count. The exclusive end prevents a midnight
  // charge from being counted in two days, or today's partial spend entering
  // yesterday's accuracy calculation.
  const times = completedDays.map((point) =>
    startOfUtcDay(point.date).getTime(),
  );
  const conditions = [
    gte(costRecords.timestamp, new Date(Math.min(...times))),
    lt(costRecords.timestamp, new Date(Math.max(...times) + DAY_MS)),
  ];
  if (forecast.organizationId) {
    conditions.push(eq(costRecords.organizationId, forecast.organizationId));
  }
  if (forecast.projectId) {
    conditions.push(eq(costRecords.projectId, forecast.projectId));
  }

  const actualDays = await db
    .select({
      date: sql<string>`date(${costRecords.timestamp}, 'unixepoch')`,
      costUnits: sql<number>`sum(${costRecords.totalCostUnits})`,
      minimumCost: sql<number>`min(${costRecords.totalCostUnits})`,
    })
    .from(costRecords)
    .where(and(...conditions))
    .groupBy(sql`date(${costRecords.timestamp}, 'unixepoch')`);
  const costsByDate = new Map<string, number>();
  for (const row of actualDays) {
    validateDailyCost(row.costUnits, row.minimumCost);
    costsByDate.set(row.date, row.costUnits);
  }
  const metrics = errorMetrics(
    completedDays.map(
      (point) => costsByDate.get(point.date.toISOString().slice(0, 10)) ?? 0,
    ),
    completedDays.map((point) => point.predictedCostUnits),
  );

  return {
    forecastId,
    ...metrics,
    ...(metrics.mape !== undefined && {
      accuracy: Math.max(0, 100 - metrics.mape),
    }),
  };
}

// ============================================================================
// Testing Utilities
// ============================================================================

/**
 * Clear all forecast data (for testing).
 */
export async function clearForecastData(): Promise<void> {
  await db.delete(costForecasts);
}
