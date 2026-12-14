/**
 * Agent Analytics Service - Core analytics computation for agent performance.
 *
 * Provides comprehensive agent performance analytics including:
 * - Productivity metrics (tasks completed, success rate, duration)
 * - Quality metrics (error rate, rollback rate, conflict rate)
 * - Efficiency metrics (tokens per task, usage per task)
 * - Model comparison reports
 * - AI-powered recommendations
 */

import { and, eq, gte, lte } from "drizzle-orm";
import { db } from "../db";
import { agents as agentsTable, history as historyTable } from "../db/schema";
import { getCorrelationId, getLogger } from "../middleware/correlation";
import { analyticsCache, generateCacheKey } from "./query-cache";
import { getAgentConflictStats } from "./reservation.service";

// ============================================================================
// Types
// ============================================================================

export type AnalyticsPeriod = "1h" | "24h" | "7d" | "30d";

export type TrendDirection = "improving" | "stable" | "declining";

export interface SuccessRateMetric {
  agentId: string;
  period: AnalyticsPeriod;
  totalTasks: number;
  successfulTasks: number;
  successRate: number;
  trend: TrendDirection;
  percentileRank: number;
}

export interface TaskDurationMetric {
  agentId: string;
  period: AnalyticsPeriod;
  measuredTasks: number;
  median: number;
  p95: number;
  p99: number;
  avgDuration: number;
  byComplexity: Record<string, number>;
}

export interface TokenEfficiencyMetric {
  agentId: string;
  model: string;
  period: AnalyticsPeriod;
  completedTasks: number;
  measuredTasks: number;
  unmeasuredTasks: number;
  fleetMeasuredTasks: number;
  avgTokensPerTask: number | null;
  avgPromptTokens: number | null;
  avgCompletionTokens: number | null;
  efficiencyScore: number | null;
  vsFleetAverage: number | null;
}

export interface QualityMetric {
  agentId: string;
  period: AnalyticsPeriod;
  errorRate: number;
  errorsByCategory: Record<string, number>;
  meanTimeBetweenErrors: number;
  conflictRate: number;
  conflictsResolved: number;
}

export interface ProductivityMetric {
  agentId: string;
  period: AnalyticsPeriod;
  tasksCompleted: number;
  successfulTasks: number;
  failedTasks: number;
  pendingTasks: number;
  interruptedTasks: number;
  measuredTokenTasks: number;
  avgDurationMs: number;
  totalTokens: number;
}

export interface ModelPerformance {
  model: string;
  tasksCompleted: number;
  successRate: number;
  avgDurationSeconds: number;
  measuredTokenTasks: number;
  avgTokensUsed: number | null;
  avgCostUnits: number | null;
  qualityScore: number;
}

export interface ModelComparisonReport {
  period: { start: Date; end: Date };
  models: ModelPerformance[];
  taskTypeBreakdown: Array<{
    taskType: string;
    modelPerformance: Record<string, number>;
  }>;
  recommendations: string[];
}

export interface PerformanceRecommendation {
  id: string;
  agentId: string;
  category: "configuration" | "model_selection" | "workload" | "prompt";
  priority: "high" | "medium" | "low";
  title: string;
  description: string;
  expectedImprovement: string;
  evidence: Array<{ metric: string; value: number; threshold: number }>;
  actions: string[];
}

export interface AgentPerformanceSummary {
  agentId: string;
  agentName?: string;
  model?: string;
  period: AnalyticsPeriod;
  productivity: ProductivityMetric;
  quality: QualityMetric;
  efficiency: TokenEfficiencyMetric;
  successRate: SuccessRateMetric;
  duration: TaskDurationMetric;
  recommendations: PerformanceRecommendation[];
}

export interface AnalyticsQueryOptions {
  agentId?: string;
  model?: string;
  period?: AnalyticsPeriod;
  startDate?: Date;
  endDate?: Date;
}

// ============================================================================
// Constants
// ============================================================================

const PERIOD_MS: Record<AnalyticsPeriod, number> = {
  "1h": 60 * 60 * 1000,
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
};

// ============================================================================
// Helper Functions
// ============================================================================

function getPeriodDates(period: AnalyticsPeriod): { start: Date; end: Date } {
  const end = new Date();
  const start = new Date(end.getTime() - PERIOD_MS[period]);
  return { start, end };
}

function completedOutcome(outcome: unknown): boolean {
  return (
    outcome === "success" || outcome === "failure" || outcome === "timeout"
  );
}

/** Only complete provider usage is a measurement; legacy estimates stay unknown. */
function measuredTokenUsage(
  input: Record<string, unknown> | null,
  output: Record<string, unknown> | null,
): { prompt: number; completion: number } | null {
  const metadata = input?.["metadata"] as Record<string, unknown> | undefined;
  const execution = metadata?.["execution"] as
    | Record<string, unknown>
    | undefined;
  if (
    execution?.["usageSource"] !== "provider" ||
    execution["usageIncomplete"] !== false
  )
    return null;
  const prompt = input?.["promptTokens"];
  const completion = output?.["responseTokens"];
  if (
    typeof prompt !== "number" ||
    !Number.isSafeInteger(prompt) ||
    prompt < 0 ||
    typeof completion !== "number" ||
    !Number.isSafeInteger(completion) ||
    completion < 0
  )
    return null;
  return { prompt, completion };
}

function calculatePercentile(values: number[], percentile: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.ceil((percentile / 100) * sorted.length) - 1;
  return sorted[Math.max(0, index)] ?? 0;
}

function calculateTrend(current: number, previous: number): TrendDirection {
  if (previous === 0) return current > 0 ? "improving" : "stable";
  const change = ((current - previous) / previous) * 100;
  if (change > 5) return "improving";
  if (change < -5) return "declining";
  return "stable";
}

function generateRecommendationId(): string {
  const timestamp = Date.now().toString(36);
  const randomBytes = new Uint8Array(4);
  crypto.getRandomValues(randomBytes);
  const random = Array.from(randomBytes)
    .map((b) => b.toString(36).padStart(2, "0"))
    .join("")
    .slice(0, 6);
  return `rec_${timestamp}_${random}`;
}

/**
 * Categorize a command into a task type for analytics.
 * Uses pattern matching to group similar operations together.
 * Patterns use word boundaries where needed to avoid false positives
 * (e.g., "test" shouldn't match "latest").
 */
function categorizeCommand(command: string): string {
  const cmd = command.toLowerCase();

  // Git operations (check early - "git push" shouldn't match shell patterns)
  if (cmd.startsWith("git ") || cmd.includes(" git ")) {
    return "git";
  }

  // Build/test operations - use word boundaries for common words
  if (
    /\btest\b/.test(cmd) ||
    /\bbuild\b/.test(cmd) ||
    /\bcompile\b/.test(cmd) ||
    cmd.startsWith("npm ") ||
    cmd.includes(" npm ") ||
    cmd.startsWith("bun ") ||
    cmd.includes(" bun ")
  ) {
    return "build_test";
  }

  // Search operations
  if (
    cmd.includes("grep") ||
    cmd.startsWith("rg ") ||
    cmd.includes(" rg ") ||
    cmd.startsWith("find ") ||
    cmd.includes(" find ") ||
    /\bsearch\b/.test(cmd) ||
    /\bglob\b/.test(cmd)
  ) {
    return "search";
  }

  // File read operations - use word boundaries for "read"
  if (
    /\bread\b/.test(cmd) ||
    cmd.startsWith("cat ") ||
    cmd.includes(" cat ") ||
    cmd.startsWith("head ") ||
    cmd.includes(" head ")
  ) {
    return "read";
  }

  // File write operations - use word boundaries for ambiguous words
  if (
    /\bwrite\b/.test(cmd) ||
    /\bedit\b/.test(cmd) ||
    cmd.startsWith("sed ") ||
    cmd.includes(" sed ") ||
    /\bpatch\b/.test(cmd)
  ) {
    return "write";
  }

  // Shell execution (check last)
  if (
    /\bbash\b/.test(cmd) ||
    cmd.startsWith("sh ") ||
    cmd.includes(" sh ") ||
    /\bexec\b/.test(cmd)
  ) {
    return "execute";
  }

  return "other";
}

/**
 * Calculate percentile rank of a value in a distribution.
 * Returns 0-100 indicating what percentage of values are strictly below the given value.
 * An agent at the 90th percentile outperforms 90% of the fleet.
 */
function calculatePercentileRankInDistribution(
  value: number,
  allValues: number[],
): number {
  if (allValues.length === 0) return 50; // Default to median if no data
  if (allValues.length === 1) return 50; // Single agent is at median

  let countBelow = 0;
  for (const v of allValues) {
    if (v < value) countBelow++;
  }

  // Percentile rank = (count below / total) * 100
  return Math.round((countBelow / allValues.length) * 100);
}

/**
 * Get success rates for all agents in a period.
 * Uses a single batch query for efficiency (avoids N+1 pattern).
 * Results are cached for 30 seconds to reduce database load.
 */
async function getFleetSuccessRates(
  period: AnalyticsPeriod,
): Promise<Map<string, number>> {
  const cacheKey = generateCacheKey("fleet_success_rates", { period });

  return analyticsCache.getOrCompute(cacheKey, async () => {
    const { start, end } = getPeriodDates(period);

    // Single batch query for all history in the period
    const allHistory = await db
      .select()
      .from(historyTable)
      .where(
        and(
          gte(historyTable.createdAt, start),
          lte(historyTable.createdAt, end),
        ),
      );

    // Aggregate by agent
    const agentStats = new Map<string, { successful: number; total: number }>();

    for (const row of allHistory) {
      if (!agentStats.has(row.agentId)) {
        agentStats.set(row.agentId, { successful: 0, total: 0 });
      }

      const output = row.output as Record<string, unknown> | null;
      const outcome = output?.["outcome"] as string | undefined;

      if (
        outcome === "success" ||
        outcome === "failure" ||
        outcome === "timeout"
      ) {
        const stats = agentStats.get(row.agentId)!;
        stats.total++;
        if (outcome === "success") stats.successful++;
      }
    }

    // Convert to success rates
    const successRates = new Map<string, number>();
    for (const [agentId, stats] of agentStats) {
      if (stats.total > 0) {
        successRates.set(agentId, (stats.successful / stats.total) * 100);
      }
    }

    return successRates;
  }) as Promise<Map<string, number>>;
}

/**
 * Get fleet-wide average tokens per task.
 * Uses a single batch query for efficiency (avoids N+1 pattern).
 * Results are cached for 30 seconds to reduce database load.
 */
async function getFleetAverageTokensPerTask(
  period: AnalyticsPeriod,
): Promise<{ average: number | null; measuredTasks: number }> {
  const cacheKey = generateCacheKey("fleet_avg_tokens", { period });

  return analyticsCache.getOrCompute(cacheKey, async () => {
    const { start, end } = getPeriodDates(period);

    // Single batch query for all history in the period
    const allHistory = await db
      .select()
      .from(historyTable)
      .where(
        and(
          gte(historyTable.createdAt, start),
          lte(historyTable.createdAt, end),
        ),
      );

    let totalTokens = 0;
    let totalTasks = 0;

    for (const row of allHistory) {
      const input = row.input as Record<string, unknown> | null;
      const output = row.output as Record<string, unknown> | null;
      const outcome = output?.["outcome"] as string | undefined;

      const usage = measuredTokenUsage(input, output);
      if (completedOutcome(outcome) && usage) {
        totalTasks++;
        totalTokens += usage.prompt + usage.completion;
      }
    }

    return {
      average: totalTasks > 0 ? totalTokens / totalTasks : null,
      measuredTasks: totalTasks,
    };
  }) as Promise<{ average: number | null; measuredTasks: number }>;
}

// ============================================================================
// Core Analytics Functions
// ============================================================================

/**
 * Get productivity metrics for an agent.
 * Results are cached for 30 seconds to reduce database load.
 */
export async function getProductivityMetrics(
  agentId: string,
  period: AnalyticsPeriod = "24h",
): Promise<ProductivityMetric> {
  const cacheKey = generateCacheKey("productivity", { agentId, period });

  return analyticsCache.getOrCompute(cacheKey, async () => {
    const { start, end } = getPeriodDates(period);

    const rows = await db
      .select()
      .from(historyTable)
      .where(
        and(
          eq(historyTable.agentId, agentId),
          gte(historyTable.createdAt, start),
          lte(historyTable.createdAt, end),
        ),
      );

    let successfulTasks = 0;
    let failedTasks = 0;
    let pendingTasks = 0;
    let interruptedTasks = 0;
    let measuredTokenTasks = 0;
    let totalDuration = 0;
    let totalTokens = 0;

    for (const row of rows) {
      const output = row.output as Record<string, unknown> | null;
      const input = row.input as Record<string, unknown> | null;
      const outcome = output?.["outcome"] as string | undefined;

      if (outcome === "pending") pendingTasks++;
      if (outcome === "interrupted") interruptedTasks++;
      if (!completedOutcome(outcome)) continue;

      if (outcome === "success") {
        successfulTasks++;
      } else if (outcome === "failure" || outcome === "timeout") {
        failedTasks++;
      }

      totalDuration += row.durationMs;
      const usage = measuredTokenUsage(input, output);
      if (usage) {
        measuredTokenTasks++;
        totalTokens += usage.prompt + usage.completion;
      }
    }

    const tasksCompleted = successfulTasks + failedTasks;

    return {
      agentId,
      period,
      tasksCompleted,
      successfulTasks,
      failedTasks,
      pendingTasks,
      interruptedTasks,
      measuredTokenTasks,
      avgDurationMs: tasksCompleted > 0 ? totalDuration / tasksCompleted : 0,
      totalTokens,
    };
  }) as Promise<ProductivityMetric>;
}

/**
 * Get success rate metrics for an agent.
 * Results are cached for 30 seconds to reduce database load.
 */
export async function getSuccessRateMetrics(
  agentId: string,
  period: AnalyticsPeriod = "24h",
): Promise<SuccessRateMetric> {
  const cacheKey = generateCacheKey("success_rate", { agentId, period });

  return analyticsCache.getOrCompute(cacheKey, async () => {
    const productivity = await getProductivityMetrics(agentId, period);

    // Get previous period for trend
    const previousPeriodMs = PERIOD_MS[period];
    const { start: prevStart, end: prevEnd } = {
      end: new Date(Date.now() - previousPeriodMs),
      start: new Date(Date.now() - 2 * previousPeriodMs),
    };

    const prevRows = await db
      .select()
      .from(historyTable)
      .where(
        and(
          eq(historyTable.agentId, agentId),
          gte(historyTable.createdAt, prevStart),
          lte(historyTable.createdAt, prevEnd),
        ),
      );

    let prevSuccessful = 0;
    let prevTotal = 0;
    for (const row of prevRows) {
      const output = row.output as Record<string, unknown> | null;
      const outcome = output?.["outcome"] as string | undefined;
      if (outcome === "success") prevSuccessful++;
      if (
        outcome === "success" ||
        outcome === "failure" ||
        outcome === "timeout"
      ) {
        prevTotal++;
      }
    }

    const currentRate =
      productivity.tasksCompleted > 0
        ? (productivity.successfulTasks / productivity.tasksCompleted) * 100
        : 0;
    const previousRate = prevTotal > 0 ? (prevSuccessful / prevTotal) * 100 : 0;

    // Calculate percentile rank vs fleet
    const fleetRates = await getFleetSuccessRates(period);
    const allRates = Array.from(fleetRates.values());
    const percentileRank = calculatePercentileRankInDistribution(
      currentRate,
      allRates,
    );

    return {
      agentId,
      period,
      totalTasks: productivity.tasksCompleted,
      successfulTasks: productivity.successfulTasks,
      successRate: currentRate,
      trend:
        productivity.tasksCompleted > 0 && prevTotal > 0
          ? calculateTrend(currentRate, previousRate)
          : "stable",
      percentileRank,
    };
  }) as Promise<SuccessRateMetric>;
}

/**
 * Get task duration metrics for an agent.
 * Results are cached for 30 seconds to reduce database load.
 */
export async function getTaskDurationMetrics(
  agentId: string,
  period: AnalyticsPeriod = "24h",
): Promise<TaskDurationMetric> {
  const cacheKey = generateCacheKey("duration", { agentId, period });

  return analyticsCache.getOrCompute(cacheKey, async () => {
    const { start, end } = getPeriodDates(period);

    const rows = await db
      .select()
      .from(historyTable)
      .where(
        and(
          eq(historyTable.agentId, agentId),
          gte(historyTable.createdAt, start),
          lte(historyTable.createdAt, end),
        ),
      );

    const durations: number[] = [];
    const byComplexity: Record<string, number[]> = {
      simple: [],
      medium: [],
      complex: [],
    };

    for (const row of rows) {
      const output = row.output as Record<string, unknown> | null;
      if (completedOutcome(output?.["outcome"]) && row.durationMs >= 0) {
        durations.push(row.durationMs);

        // Categorize by duration as proxy for complexity
        if (row.durationMs < 5000) {
          byComplexity["simple"]?.push(row.durationMs);
        } else if (row.durationMs < 30000) {
          byComplexity["medium"]?.push(row.durationMs);
        } else {
          byComplexity["complex"]?.push(row.durationMs);
        }
      }
    }

    const avgByComplexity: Record<string, number> = {};
    for (const [complexity, values] of Object.entries(byComplexity)) {
      avgByComplexity[complexity] =
        values.length > 0
          ? values.reduce((a, b) => a + b, 0) / values.length
          : 0;
    }

    return {
      agentId,
      period,
      measuredTasks: durations.length,
      median: calculatePercentile(durations, 50),
      p95: calculatePercentile(durations, 95),
      p99: calculatePercentile(durations, 99),
      avgDuration:
        durations.length > 0
          ? durations.reduce((a, b) => a + b, 0) / durations.length
          : 0,
      byComplexity: avgByComplexity,
    };
  }) as Promise<TaskDurationMetric>;
}

/**
 * Get quality metrics for an agent.
 * Results are cached for 30 seconds to reduce database load.
 */
export async function getQualityMetrics(
  agentId: string,
  period: AnalyticsPeriod = "24h",
): Promise<QualityMetric> {
  const cacheKey = generateCacheKey("quality", { agentId, period });

  return analyticsCache.getOrCompute(cacheKey, async () => {
    const { start, end } = getPeriodDates(period);

    const rows = await db
      .select()
      .from(historyTable)
      .where(
        and(
          eq(historyTable.agentId, agentId),
          gte(historyTable.createdAt, start),
          lte(historyTable.createdAt, end),
        ),
      );

    let totalTasks = 0;
    let errorCount = 0;
    const errorsByCategory: Record<string, number> = {};
    const errorTimestamps: number[] = [];

    for (const row of rows) {
      const output = row.output as Record<string, unknown> | null;
      const outcome = output?.["outcome"] as string | undefined;
      const error = output?.["error"] as string | undefined;

      if (
        outcome === "success" ||
        outcome === "failure" ||
        outcome === "timeout"
      ) {
        totalTasks++;
      }

      if (outcome === "failure" || outcome === "timeout") {
        errorCount++;
        errorTimestamps.push(row.createdAt.getTime());

        // Categorize error
        let category = outcome === "timeout" ? "timeout" : "unknown";
        if (error && outcome !== "timeout") {
          if (error.includes("timeout")) category = "timeout";
          else if (error.includes("tool")) category = "tool_failure";
          else if (error.includes("model") || error.includes("API"))
            category = "model_error";
          else if (error.includes("cancel")) category = "user_cancel";
          else category = "other";
        }
        errorsByCategory[category] = (errorsByCategory[category] ?? 0) + 1;
      }
    }

    // Calculate mean time between errors
    let mtbe = 0;
    if (errorTimestamps.length > 1) {
      errorTimestamps.sort((a, b) => a - b);
      let totalGap = 0;
      for (let i = 1; i < errorTimestamps.length; i++) {
        const curr = errorTimestamps[i];
        const prev = errorTimestamps[i - 1];
        if (curr !== undefined && prev !== undefined) {
          totalGap += curr - prev;
        }
      }
      mtbe = totalGap / (errorTimestamps.length - 1);
    }

    // Get conflict stats from reservation service
    const conflictStats = getAgentConflictStats(agentId);

    return {
      agentId,
      period,
      errorRate: totalTasks > 0 ? (errorCount / totalTasks) * 100 : 0,
      errorsByCategory,
      meanTimeBetweenErrors: mtbe,
      conflictRate: conflictStats.conflictRate,
      conflictsResolved: conflictStats.conflictsResolved,
    };
  }) as Promise<QualityMetric>;
}

/**
 * Get token efficiency metrics for an agent.
 * Results are cached for 30 seconds to reduce database load.
 */
export async function getTokenEfficiencyMetrics(
  agentId: string,
  model?: string,
  period: AnalyticsPeriod = "24h",
): Promise<TokenEfficiencyMetric> {
  const cacheKey = generateCacheKey("efficiency", { agentId, model, period });

  return analyticsCache.getOrCompute(cacheKey, async () => {
    // Get agent info to determine model
    const agentRows = await db
      .select()
      .from(agentsTable)
      .where(eq(agentsTable.id, agentId))
      .limit(1);

    const agentModel = model ?? agentRows[0]?.model ?? "unknown";

    // Get recent history
    const { start, end } = getPeriodDates(period);
    const rows = await db
      .select()
      .from(historyTable)
      .where(
        and(
          eq(historyTable.agentId, agentId),
          gte(historyTable.createdAt, start),
          lte(historyTable.createdAt, end),
        ),
      );

    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    let taskCount = 0;
    let completedTasks = 0;

    for (const row of rows) {
      const input = row.input as Record<string, unknown> | null;
      const output = row.output as Record<string, unknown> | null;
      const outcome = output?.["outcome"] as string | undefined;

      if (completedOutcome(outcome)) {
        completedTasks++;
        const usage = measuredTokenUsage(input, output);
        if (!usage) continue;
        taskCount++;
        totalPromptTokens += usage.prompt;
        totalCompletionTokens += usage.completion;
      }
    }

    const avgPromptTokens =
      taskCount > 0 ? totalPromptTokens / taskCount : null;
    const avgCompletionTokens =
      taskCount > 0 ? totalCompletionTokens / taskCount : null;
    const avgTokensPerTask =
      taskCount > 0
        ? (totalPromptTokens + totalCompletionTokens) / taskCount
        : null;

    // Calculate efficiency score (0-100 based on tokens per successful task)
    // Lower tokens = higher efficiency
    const efficiencyScore =
      avgTokensPerTask === null
        ? null
        : Math.max(0, Math.min(100, 100 - avgTokensPerTask / 100));

    // Calculate vs fleet average (percentage difference)
    // Positive = uses more tokens than average (worse)
    // Negative = uses fewer tokens than average (better)
    const fleet = await getFleetAverageTokensPerTask(period);
    const fleetAvg = fleet.average;
    const vsFleetAverage =
      avgTokensPerTask !== null && fleetAvg !== null && fleetAvg > 0
        ? Math.round(((avgTokensPerTask - fleetAvg) / fleetAvg) * 100)
        : null;

    return {
      agentId,
      model: agentModel,
      period,
      completedTasks,
      measuredTasks: taskCount,
      unmeasuredTasks: completedTasks - taskCount,
      fleetMeasuredTasks: fleet.measuredTasks,
      avgTokensPerTask,
      avgPromptTokens,
      avgCompletionTokens,
      efficiencyScore,
      vsFleetAverage,
    };
  }) as Promise<TokenEfficiencyMetric>;
}

/**
 * Get full performance summary for an agent.
 */
export async function getAgentPerformanceSummary(
  agentId: string,
  period: AnalyticsPeriod = "24h",
): Promise<AgentPerformanceSummary> {
  const log = getLogger();

  const [productivity, quality, efficiency, successRate, duration] =
    await Promise.all([
      getProductivityMetrics(agentId, period),
      getQualityMetrics(agentId, period),
      getTokenEfficiencyMetrics(agentId, undefined, period),
      getSuccessRateMetrics(agentId, period),
      getTaskDurationMetrics(agentId, period),
    ]);

  // Get agent info
  const agentRows = await db
    .select()
    .from(agentsTable)
    .where(eq(agentsTable.id, agentId))
    .limit(1);

  const agent = agentRows[0];
  const agentName = agent?.task ?? undefined;
  const model = agent?.model ?? undefined;

  // Generate recommendations
  const recommendations = generateRecommendations(
    agentId,
    productivity,
    quality,
    efficiency,
    successRate,
    duration,
  );

  log.info(
    {
      correlationId: getCorrelationId(),
      agentId,
      period,
      tasksCompleted: productivity.tasksCompleted,
      successRate: successRate.successRate,
    },
    "Agent performance summary generated",
  );

  const summary: AgentPerformanceSummary = {
    agentId,
    period,
    productivity,
    quality,
    efficiency,
    successRate,
    duration,
    recommendations,
  };
  if (agentName !== undefined) {
    summary.agentName = agentName;
  }
  if (model !== undefined) {
    summary.model = model;
  }
  return summary;
}

/**
 * Get model comparison report.
 *
 * Uses a single batch query with JOIN instead of per-agent queries
 * to avoid N+1 query pattern.
 * Results are cached for 2 minutes to reduce database load.
 */
export async function getModelComparisonReport(
  period: AnalyticsPeriod = "7d",
): Promise<ModelComparisonReport> {
  const cacheKey = generateCacheKey("models", { period });

  return analyticsCache.getOrCompute(cacheKey, async () => {
    const { start, end } = getPeriodDates(period);

    // Get all agents with their models in one query
    const agents = await db.select().from(agentsTable);

    // Build agent ID to model lookup
    const agentModelMap = new Map<string, string>();
    for (const agent of agents) {
      agentModelMap.set(
        agent.id,
        (agent.model as string | undefined) ?? "unknown",
      );
    }

    // Single batch query for all history in the period
    const allHistory = await db
      .select()
      .from(historyTable)
      .where(
        and(
          gte(historyTable.createdAt, start),
          lte(historyTable.createdAt, end),
        ),
      );

    const modelStats = new Map<
      string,
      {
        tasks: number;
        successful: number;
        totalDuration: number;
        totalTokens: number;
        measuredTokenTasks: number;
      }
    >();

    // Track task type performance per model: Map<taskType, Map<model, {tasks, successful}>>
    const taskTypeStats = new Map<
      string,
      Map<string, { tasks: number; successful: number }>
    >();

    // Process all history rows, grouping by model and task type
    for (const row of allHistory) {
      const input = row.input as Record<string, unknown> | null;
      const metadata = input?.["metadata"] as
        | Record<string, unknown>
        | undefined;
      const historicalModel = metadata?.["model"];
      const model =
        typeof historicalModel === "string" && historicalModel.length > 0
          ? historicalModel
          : (agentModelMap.get(row.agentId) ?? "unknown");
      if (!modelStats.has(model)) {
        modelStats.set(model, {
          tasks: 0,
          successful: 0,
          totalDuration: 0,
          totalTokens: 0,
          measuredTokenTasks: 0,
        });
      }

      const output = row.output as Record<string, unknown> | null;
      const outcome = output?.["outcome"] as string | undefined;

      if (completedOutcome(outcome)) {
        const stats = modelStats.get(model)!;
        stats.tasks++;
        if (outcome === "success") stats.successful++;
        stats.totalDuration += row.durationMs;
        const usage = measuredTokenUsage(input, output);
        if (usage) {
          stats.measuredTokenTasks++;
          stats.totalTokens += usage.prompt + usage.completion;
        }

        // Track by task type
        const taskType = categorizeCommand(row.command);
        if (!taskTypeStats.has(taskType)) {
          taskTypeStats.set(taskType, new Map());
        }
        const typeModelStats = taskTypeStats.get(taskType)!;
        if (!typeModelStats.has(model)) {
          typeModelStats.set(model, { tasks: 0, successful: 0 });
        }
        const modelTaskStats = typeModelStats.get(model)!;
        modelTaskStats.tasks++;
        if (outcome === "success") modelTaskStats.successful++;
      }
    }

    const models: ModelPerformance[] = [];
    for (const [model, stats] of modelStats) {
      if (stats.tasks > 0) {
        models.push({
          model,
          tasksCompleted: stats.tasks,
          successRate: (stats.successful / stats.tasks) * 100,
          avgDurationSeconds: stats.totalDuration / stats.tasks / 1000,
          measuredTokenTasks: stats.measuredTokenTasks,
          avgTokensUsed:
            stats.measuredTokenTasks > 0
              ? stats.totalTokens / stats.measuredTokenTasks
              : null,
          // History does not contain a rated price for these turns.
          avgCostUnits: null,
          qualityScore: (stats.successful / stats.tasks) * 100,
        });
      }
    }

    // Sort by quality score
    models.sort((a, b) => b.qualityScore - a.qualityScore);

    // Generate recommendations
    const recommendations: string[] = [];
    const best = models[0];
    const worst = models.at(-1);
    if (models.length >= 2 && best && worst) {
      if (best.successRate - worst.successRate > 10) {
        recommendations.push(
          `Consider using ${best.model} for complex tasks - ${best.successRate.toFixed(1)}% success rate vs ${worst.successRate.toFixed(1)}% for ${worst.model}`,
        );
      }
      if (best.avgDurationSeconds < worst.avgDurationSeconds * 0.7) {
        recommendations.push(
          `${best.model} is ${((1 - best.avgDurationSeconds / worst.avgDurationSeconds) * 100).toFixed(0)}% faster than ${worst.model}`,
        );
      }
    }

    // Build task type breakdown
    const taskTypeBreakdown: Array<{
      taskType: string;
      modelPerformance: Record<string, number>;
    }> = [];

    for (const [taskType, modelStatsForType] of taskTypeStats) {
      const modelPerformance: Record<string, number> = {};
      for (const [model, stats] of modelStatsForType) {
        // Success rate as the performance metric
        modelPerformance[model] =
          stats.tasks > 0
            ? Math.round((stats.successful / stats.tasks) * 100)
            : 0;
      }
      taskTypeBreakdown.push({ taskType, modelPerformance });
    }

    // Sort by task type name for consistent output
    taskTypeBreakdown.sort((a, b) => a.taskType.localeCompare(b.taskType));

    return {
      period: { start, end },
      models,
      taskTypeBreakdown,
      recommendations,
    };
  }) as Promise<ModelComparisonReport>;
}

/**
 * Generate performance recommendations based on metrics.
 */
function generateRecommendations(
  agentId: string,
  productivity: ProductivityMetric,
  quality: QualityMetric,
  efficiency: TokenEfficiencyMetric,
  successRate: SuccessRateMetric,
  duration: TaskDurationMetric,
): PerformanceRecommendation[] {
  const recommendations: PerformanceRecommendation[] = [];

  // High error rate recommendation
  if (quality.errorRate > 20) {
    recommendations.push({
      id: generateRecommendationId(),
      agentId,
      category: "configuration",
      priority: "high",
      title: "High error rate detected",
      description: `Agent has ${quality.errorRate.toFixed(1)}% error rate. Consider reviewing system prompt or adding error handling examples.`,
      expectedImprovement:
        "Potential error reduction; impact has not been measured.",
      evidence: [
        { metric: "error_rate", value: quality.errorRate, threshold: 20 },
      ],
      actions: [
        "Review recent failed tasks for patterns",
        "Add error recovery examples to system prompt",
        "Consider enabling retry mechanism",
      ],
    });
  }

  // Low success rate recommendation
  if (successRate.successRate < 80 && productivity.tasksCompleted > 5) {
    recommendations.push({
      id: generateRecommendationId(),
      agentId,
      category: "prompt",
      priority: successRate.successRate < 50 ? "high" : "medium",
      title: "Below average success rate",
      description: `Success rate of ${successRate.successRate.toFixed(1)}% is below the 80% target.`,
      expectedImprovement:
        "Potential improvement in turn completion; impact has not been measured.",
      evidence: [
        {
          metric: "success_rate",
          value: successRate.successRate,
          threshold: 80,
        },
      ],
      actions: [
        "Review task instructions for clarity",
        "Add more context to prompts",
        "Consider breaking complex tasks into smaller steps",
      ],
    });
  }

  // Declining trend recommendation
  if (successRate.trend === "declining") {
    recommendations.push({
      id: generateRecommendationId(),
      agentId,
      category: "workload",
      priority: "medium",
      title: "Performance declining",
      description:
        "Agent performance has been declining compared to previous period.",
      expectedImprovement: "Stabilize or improve performance",
      evidence: [],
      actions: [
        "Review recent changes to agent configuration",
        "Check for increased workload or complexity",
        "Monitor for external factors affecting performance",
      ],
    });
  }

  // High token usage recommendation
  if (
    efficiency.avgTokensPerTask !== null &&
    efficiency.avgTokensPerTask > 5000
  ) {
    recommendations.push({
      id: generateRecommendationId(),
      agentId,
      category: "configuration",
      priority: "low",
      title: "High token usage per task",
      description: `Average ${efficiency.avgTokensPerTask.toFixed(0)} tokens per task. Consider optimizing prompts for efficiency.`,
      expectedImprovement:
        "Potential token reduction; impact has not been measured.",
      evidence: [
        {
          metric: "tokens_per_task",
          value: efficiency.avgTokensPerTask,
          threshold: 5000,
        },
      ],
      actions: [
        "Review prompt length and verbosity",
        "Consider using a faster model for simple tasks",
        "Implement context summarization",
      ],
    });
  }

  // Slow task completion recommendation
  if (duration.avgDuration > 60000) {
    // > 1 minute average
    recommendations.push({
      id: generateRecommendationId(),
      agentId,
      category: "workload",
      priority: "medium",
      title: "Slow average task completion",
      description: `Average task takes ${(duration.avgDuration / 1000).toFixed(1)}s. Consider task optimization.`,
      expectedImprovement:
        "Potential duration reduction; impact has not been measured.",
      evidence: [
        {
          metric: "avg_duration_ms",
          value: duration.avgDuration,
          threshold: 60000,
        },
      ],
      actions: [
        "Break complex tasks into smaller chunks",
        "Pre-compute context where possible",
        "Consider parallel tool execution",
      ],
    });
  }

  return recommendations;
}

/**
 * Get analytics for all agents (fleet overview).
 *
 * Uses a single batch query instead of per-agent queries
 * to avoid N+1 query pattern (was 2N queries, now 2 queries total).
 * Results are cached for 30 seconds to reduce database load.
 */
export async function getFleetAnalytics(
  period: AnalyticsPeriod = "24h",
): Promise<{
  totalAgents: number;
  activeAgents: number;
  avgSuccessRate: number;
  totalTasksCompleted: number;
  topPerformers: Array<{ agentId: string; successRate: number }>;
  needsAttention: Array<{ agentId: string; issue: string }>;
}> {
  type FleetAnalyticsResult = {
    totalAgents: number;
    activeAgents: number;
    avgSuccessRate: number;
    totalTasksCompleted: number;
    topPerformers: Array<{ agentId: string; successRate: number }>;
    needsAttention: Array<{ agentId: string; issue: string }>;
  };

  const cacheKey = generateCacheKey("fleet", { period });

  return analyticsCache.getOrCompute(cacheKey, async () => {
    const { start, end } = getPeriodDates(period);

    // Two queries total: agents + all relevant history
    const agents = await db.select().from(agentsTable);

    const allHistory = await db
      .select()
      .from(historyTable)
      .where(
        and(
          gte(historyTable.createdAt, start),
          lte(historyTable.createdAt, end),
        ),
      );

    // Aggregate metrics per agent in-memory
    const agentMetrics = new Map<
      string,
      {
        successfulTasks: number;
        failedTasks: number;
        totalTasks: number;
        errorCount: number;
      }
    >();

    for (const row of allHistory) {
      if (!agentMetrics.has(row.agentId)) {
        agentMetrics.set(row.agentId, {
          successfulTasks: 0,
          failedTasks: 0,
          totalTasks: 0,
          errorCount: 0,
        });
      }

      const metrics = agentMetrics.get(row.agentId)!;
      const output = row.output as Record<string, unknown> | null;
      const outcome = output?.["outcome"] as string | undefined;

      if (outcome === "success") {
        metrics.successfulTasks++;
        metrics.totalTasks++;
      } else if (outcome === "failure" || outcome === "timeout") {
        metrics.failedTasks++;
        metrics.totalTasks++;
        metrics.errorCount++;
      }
    }

    let activeCount = 0;
    let totalSuccessRate = 0;
    let totalTasks = 0;
    const performanceData: Array<{
      agentId: string;
      successRate: number;
      errorRate: number;
      tasksCompleted: number;
    }> = [];

    for (const agent of agents) {
      const metrics = agentMetrics.get(agent.id);
      if (metrics && metrics.totalTasks > 0) {
        activeCount++;
        const successRate =
          (metrics.successfulTasks / metrics.totalTasks) * 100;
        const errorRate = (metrics.errorCount / metrics.totalTasks) * 100;
        totalSuccessRate += successRate;
        totalTasks += metrics.totalTasks;

        performanceData.push({
          agentId: agent.id,
          successRate,
          errorRate,
          tasksCompleted: metrics.totalTasks,
        });
      }
    }

    // Sort by success rate for top performers
    performanceData.sort((a, b) => b.successRate - a.successRate);

    const topPerformers = performanceData.slice(0, 5).map((p) => ({
      agentId: p.agentId,
      successRate: p.successRate,
    }));

    // Find agents needing attention
    const needsAttention: Array<{ agentId: string; issue: string }> = [];
    for (const p of performanceData) {
      if (p.successRate < 70 && p.tasksCompleted >= 3) {
        needsAttention.push({
          agentId: p.agentId,
          issue: `Low success rate: ${p.successRate.toFixed(1)}%`,
        });
      } else if (p.errorRate > 30) {
        needsAttention.push({
          agentId: p.agentId,
          issue: `High error rate: ${p.errorRate.toFixed(1)}%`,
        });
      }
    }

    return {
      totalAgents: agents.length,
      activeAgents: activeCount,
      avgSuccessRate: activeCount > 0 ? totalSuccessRate / activeCount : 0,
      totalTasksCompleted: totalTasks,
      topPerformers,
      needsAttention: needsAttention.slice(0, 5),
    };
  }) as Promise<FleetAnalyticsResult>;
}
