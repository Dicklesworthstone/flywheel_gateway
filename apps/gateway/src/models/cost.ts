/**
 * Cost Analytics Data Model
 *
 * Defines structures for cost tracking, budgets, forecasting, and optimization.
 */

// ============================================================================
// Provider and Model Types
// ============================================================================

/**
 * AI provider identifiers.
 */
export type ProviderId = "anthropic" | "openai" | "google" | "local";

/**
 * Complexity tier for cost attribution.
 */
export type ComplexityTier = "simple" | "moderate" | "complex";

/**
 * Cost trend direction.
 */
export type CostTrend = "up" | "down" | "stable";

// ============================================================================
// Cost Records
// ============================================================================

/**
 * Individual cost record for API usage.
 */
export interface CostRecord {
  id: string;
  timestamp: Date;
  /** Applied price and exact occurrence time; absent only on legacy records. */
  pricing?: CostPricing;

  // Attribution dimensions
  organizationId?: string;
  projectId?: string;
  agentId?: string;
  taskId?: string;
  sessionId?: string;

  // Model info
  model: string;
  provider: ProviderId;

  // Token breakdown
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  /** Cache writes are included in promptTokens; 1h writes are a subset. */
  cacheCreationTokens: number;
  cacheCreation1hTokens: number;

  // Cost calculation (in millicents to avoid floating point)
  promptCostUnits: number;
  completionCostUnits: number;
  cachedCostUnits: number;
  cacheCreationCostUnits: number;
  totalCostUnits: number;

  // Context
  taskType?: string;
  complexityTier?: ComplexityTier;
  success: boolean;

  // Request metadata
  requestDurationMs?: number;
  correlationId?: string;
}

/**
 * Input for recording a cost event.
 */
export interface CostRecordInput {
  /** Stable usage ID for idempotent ingestion by internal producers. */
  eventId?: string;
  /** Original occurrence time, required with eventId for recovery and replay. */
  timestamp?: Date;
  organizationId?: string;
  projectId?: string;
  agentId?: string;
  taskId?: string;
  sessionId?: string;
  model: string;
  provider: ProviderId;
  promptTokens: number;
  completionTokens: number;
  cachedTokens?: number;
  cacheCreationTokens?: number;
  cacheCreation1hTokens?: number;
  taskType?: string;
  complexityTier?: ComplexityTier;
  success: boolean;
  requestDurationMs?: number;
  correlationId?: string;
}

// ============================================================================
// Cost Aggregates
// ============================================================================

/**
 * Aggregation period types.
 */
export type AggregationPeriod = "minute" | "hour" | "day" | "week" | "month";

/**
 * Cost aggregate for a time period.
 */
export interface CostAggregate {
  id: string;
  period: AggregationPeriod;
  periodStart: Date;
  periodEnd: Date;

  // Scope (optional - null means global)
  organizationId?: string;
  projectId?: string;
  agentId?: string;

  // Totals
  totalCostUnits: number;
  totalTokens: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;

  // Request stats
  requestCount: number;
  successCount: number;
  failureCount: number;

  // By model breakdown (JSON)
  byModel: Record<string, { costUnits: number; tokens: number; count: number }>;

  // By provider breakdown (JSON)
  byProvider: Record<
    ProviderId,
    { costUnits: number; tokens: number; count: number }
  >;
}

/**
 * Cost breakdown by a specific dimension.
 */
export interface CostBreakdown {
  dimension: "model" | "agent" | "project" | "taskType" | "provider";
  items: Array<{
    key: string;
    label: string;
    totalCostUnits: number;
    percentageOfTotal: number;
    requestCount: number;
    avgCostPerRequest: number;
    totalTokens: number;
    costPer1kTokens: number;
    trend: CostTrend;
    trendPercent: number;
  }>;
  totalCostUnits: number;
  period: { start: Date; end: Date };
}

// ============================================================================
// Budget Management
// ============================================================================

/**
 * Budget period types.
 */
export type BudgetPeriod = "daily" | "weekly" | "monthly" | "yearly";

/**
 * Budget action when exceeded.
 */
export type BudgetAction = "alert" | "throttle" | "block";

/**
 * Budget configuration.
 */
export interface Budget {
  id: string;
  name: string;
  organizationId?: string;
  projectId?: string;

  // Budget config
  period: BudgetPeriod;
  amountUnits: number; // Budget amount in millicents
  alertThresholds: number[]; // e.g., [50, 75, 90, 100]
  actionOnExceed: BudgetAction;
  rollover: boolean;

  // Dates
  effectiveDate: Date;
  expiresAt?: Date;
  enabled: boolean;

  createdAt: Date;
  updatedAt: Date;
}

/**
 * Current budget status.
 */
export interface BudgetStatus {
  budget: Budget;
  periodStart: Date;
  periodEnd: Date;

  // Allowance: base plus cumulative unused allowance from completed UTC periods.
  baseAmountUnits: number;
  rolloverUnits: number;
  effectiveAmountUnits: number;
  rolloverStartedAt: Date;
  periodTimezone: "UTC";

  // Usage
  usedUnits: number;
  usedPercent: number;
  remainingUnits: number;

  // Burn rate
  burnRateUnitsPerDay: number;
  projectedEndOfPeriodUnits: number;
  projectedExceed: boolean;
  daysUntilExhausted?: number;

  // Comparison
  previousPeriodUnits?: number;
  changePercent?: number;

  // Thresholds
  currentThreshold: number; // Highest threshold crossed
  alertsTriggered: number[];

  // Status
  status: "healthy" | "warning" | "critical" | "exceeded";
  lastUpdatedAt: Date;
}

/**
 * Budget creation/update input.
 */
export interface BudgetInput {
  name: string;
  organizationId?: string;
  projectId?: string;
  period: BudgetPeriod;
  amountUnits: number;
  alertThresholds?: number[];
  actionOnExceed?: BudgetAction;
  rollover?: boolean;
  effectiveDate?: Date;
  expiresAt?: Date;
  enabled?: boolean;
}

// ============================================================================
// Cost Forecasting
// ============================================================================

/**
 * Forecasting methodology.
 */
export type ForecastMethodology =
  | "linear"
  | "arima"
  | "prophet"
  | "exponential"
  | "ensemble";

/**
 * Daily forecast point.
 */
export interface DailyForecast {
  date: Date;
  predictedCostUnits: number;
  lowerBoundUnits: number;
  upperBoundUnits: number;
  confidence: number; // 0-1
}

/**
 * Complete cost forecast.
 */
export interface CostForecast {
  id: string;
  forecastDate: Date;
  horizonDays: number;

  // Scope
  organizationId?: string;
  projectId?: string;

  // Forecast data
  dailyForecasts: DailyForecast[];
  totalForecastUnits: number;
  confidenceInterval95: {
    lower: number;
    upper: number;
  };

  // Methodology
  methodology: ForecastMethodology;
  accuracyMetrics: {
    mape?: number; // Mean Absolute Percentage Error, when actual spend is nonzero
    rmse?: number; // Root Mean Square Error, when a holdout period is available
  };

  // Historical basis
  historicalDaysUsed: number;
  seasonalityDetected: boolean;
  trendDirection: CostTrend;
  trendStrength: number; // 0-1

  createdAt: Date;
}

/**
 * Scenario analysis for forecasting.
 */
export interface ForecastScenario {
  name: string;
  description: string;
  adjustmentPercent: number; // e.g., -20 for 20% reduction
  totalForecastUnits: number;
  dailyForecasts: DailyForecast[];
}

// ============================================================================
// Cost Optimization
// ============================================================================

/**
 * Optimization recommendation category.
 */
export type OptimizationCategory =
  | "model_optimization"
  | "caching"
  | "batching"
  | "context_optimization"
  | "consolidation"
  | "scheduling"
  | "rate_limiting";

/**
 * Risk level for recommendations.
 */
export type RiskLevel = "low" | "medium" | "high";

/**
 * Implementation status.
 */
export type ImplementationStatus =
  | "pending"
  | "in_progress"
  | "implemented"
  | "rejected"
  | "failed";

/**
 * Optimization recommendation.
 */
export interface OptimizationRecommendation {
  id: string;
  category: OptimizationCategory;
  title: string;
  description: string;

  // Savings estimation
  currentCostUnits: number;
  optimizedCostUnits: number;
  estimatedSavingsUnits: number;
  savingsPercent: number;
  confidence: number; // 0-1

  // Implementation
  implementation: string;
  risk: RiskLevel;
  effortHours?: number;
  prerequisites?: string[];

  // Scope
  organizationId?: string;
  projectId?: string;
  affectedAgents?: string[];
  affectedModels?: string[];

  // Status
  status: ImplementationStatus;
  implementedAt?: Date;
  implementedBy?: string;
  rejectedReason?: string;

  // Validation
  actualSavingsUnits?: number;
  validatedAt?: Date;

  // Metadata
  priority: number; // 1-5, higher = more important
  expiresAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Optimization summary.
 */
export interface OptimizationSummary {
  totalRecommendations: number;
  byCategory: Record<OptimizationCategory, number>;
  totalPotentialSavingsUnits: number;
  implementedSavingsUnits: number;
  pendingRecommendations: OptimizationRecommendation[];
}

// ============================================================================
// Cost Dashboard
// ============================================================================

/**
 * Cost dashboard overview.
 */
export interface CostDashboard {
  timestamp: Date;
  correlationId?: string;

  // Current period summary
  currentPeriod: {
    start: Date;
    end: Date;
    totalCostUnits: number;
    totalTokens: number;
    requestCount: number;
  };

  // Trends
  trends: {
    daily: Array<{ date: Date; costUnits: number }>;
    hourly: Array<{ hour: Date; costUnits: number }>;
    byModel: CostBreakdown;
    byProvider: CostBreakdown;
  };

  // Budgets
  budgets: BudgetStatus[];

  // Forecast
  forecast?: CostForecast;

  // Top spenders
  topAgents: Array<{
    agentId: string;
    agentName?: string;
    costUnits: number;
    requestCount: number;
  }>;

  // Recommendations
  recommendations: OptimizationRecommendation[];
}

// ============================================================================
// Rate Cards
// ============================================================================

/**
 * Model rate card for cost calculation.
 */
export interface ModelRateCard {
  model: string;
  provider: ProviderId;
  promptCostPer1kTokens: number; // In millicents
  completionCostPer1kTokens: number;
  cachedPromptCostPer1kTokens?: number;
  /** Explicit cache-write rates; missing rates cannot price that write tier. */
  cacheCreationCostPer1kTokens?: number;
  cacheCreation1hCostPer1kTokens?: number;
  effectiveDate: Date;
  expiresAt?: Date;
}

/** Only configured or explicitly accepted prices can settle usage. */
export type RateCardSource = "configured" | "accepted_builtin" | "estimate";

export interface ResolvedRateCard extends ModelRateCard {
  /** Identifies the applied revision, including when a configured card is edited. */
  id: string;
  source: RateCardSource;
  /** Identifies the built-in snapshot used for an estimate or explicit acceptance. */
  builtinId?: string;
}

export interface CostPricing {
  usageTimestamp: Date;
  /** Snapshot retained independently of subsequent rate-card edits. */
  rateCard: ResolvedRateCard;
}

export interface CostCalculation {
  promptCostUnits: number;
  completionCostUnits: number;
  cachedCostUnits: number;
  cacheCreationCostUnits: number;
  totalCostUnits: number;
}

export interface CostEstimate extends CostCalculation {
  kind: "estimate";
  pricing: CostPricing;
}

/**
 * Estimate-only built-in rate cards. These placeholders never authorize or
 * settle usage unless an operator explicitly accepts a snapshot and interval.
 * Actual rates should normally be configured externally.
 */
export const DEFAULT_RATE_CARDS: ModelRateCard[] = [
  // Anthropic standard prices: https://platform.claude.com/docs/en/about-claude/pricing
  // USD per million tokens * 100 = millicents per 1,000 tokens.
  // Cache writes use the published 5-minute and 1-hour rates, not a fallback
  // for custom cards (which must supply their own write prices).
  {
    model: "claude-opus-4",
    provider: "anthropic",
    promptCostPer1kTokens: 1500,
    completionCostPer1kTokens: 7500,
    cachedPromptCostPer1kTokens: 150,
    cacheCreationCostPer1kTokens: 1875,
    cacheCreation1hCostPer1kTokens: 3000,
    effectiveDate: new Date("2024-01-01"),
  },
  {
    model: "claude-sonnet-4",
    provider: "anthropic",
    promptCostPer1kTokens: 300,
    completionCostPer1kTokens: 1500,
    cachedPromptCostPer1kTokens: 30,
    cacheCreationCostPer1kTokens: 375,
    cacheCreation1hCostPer1kTokens: 600,
    effectiveDate: new Date("2024-01-01"),
  },
  {
    model: "claude-3-5-haiku",
    provider: "anthropic",
    promptCostPer1kTokens: 80,
    completionCostPer1kTokens: 400,
    cachedPromptCostPer1kTokens: 8,
    cacheCreationCostPer1kTokens: 100,
    cacheCreation1hCostPer1kTokens: 160,
    effectiveDate: new Date("2024-01-01"),
  },
  // OpenAI standard text prices: https://developers.openai.com/api/docs/models/gpt-4o
  // https://developers.openai.com/api/docs/models/gpt-4o-mini
  {
    model: "gpt-4o",
    provider: "openai",
    promptCostPer1kTokens: 250,
    completionCostPer1kTokens: 1000,
    effectiveDate: new Date("2024-01-01"),
  },
  {
    model: "gpt-4o-mini",
    provider: "openai",
    promptCostPer1kTokens: 15,
    completionCostPer1kTokens: 60,
    effectiveDate: new Date("2024-01-01"),
  },
  // Google models
  {
    model: "gemini-2.0-flash",
    provider: "google",
    promptCostPer1kTokens: 75,
    completionCostPer1kTokens: 300,
    effectiveDate: new Date("2024-01-01"),
  },
  {
    model: "gemini-1.5-pro",
    provider: "google",
    promptCostPer1kTokens: 1250,
    completionCostPer1kTokens: 5000,
    effectiveDate: new Date("2024-01-01"),
  },
];

// ============================================================================
// Filter Types
// ============================================================================

/**
 * Filter for cost queries.
 */
export interface CostFilter {
  organizationId?: string;
  projectId?: string;
  agentId?: string;
  model?: string;
  provider?: ProviderId;
  taskType?: string;
  since?: Date;
  until?: Date;
  limit?: number;
  startingAfter?: string;
  endingBefore?: string;
}

/**
 * Response with pagination for cost records.
 */
export interface CostRecordListResponse {
  records: CostRecord[];
  hasMore: boolean;
  total: number;
  nextCursor?: string;
  prevCursor?: string;
}

// ============================================================================
// Events
// ============================================================================

/**
 * Cost-related WebSocket event types.
 */
export type CostEventType =
  | "cost:recorded"
  | "cost:aggregate_updated"
  | "budget:threshold_crossed"
  | "budget:exceeded"
  | "forecast:updated"
  | "recommendation:created"
  | "recommendation:implemented";

/**
 * Cost event payload.
 */
export interface CostEvent {
  type: CostEventType;
  timestamp: Date;
  correlationId?: string;
  data:
    | CostRecord
    | CostAggregate
    | BudgetStatus
    | CostForecast
    | OptimizationRecommendation;
}
