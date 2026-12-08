/**
 * Cost Tracker Service
 *
 * Core service for recording, calculating, and querying cost data.
 * Handles real-time cost tracking with automatic aggregation.
 */

import {
  createCursor,
  DEFAULT_PAGINATION,
  decodeCursor,
} from "@flywheel/shared/api/pagination";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  isNull,
  lt,
  lte,
  or,
  sql,
} from "drizzle-orm";
import { db } from "../db/connection";
import { costAggregates, costRecords, modelRateCards } from "../db/schema";
import { getCorrelationId, getLogger } from "../middleware/correlation";
import type {
  ComplexityTier,
  CostBreakdown,
  CostFilter,
  CostRecord,
  CostRecordInput,
  CostRecordListResponse,
  CostTrend,
  ModelRateCard,
  ProviderId,
} from "../models/cost";
import { DEFAULT_RATE_CARDS } from "../models/cost";
import { logger } from "./logger";

// ============================================================================
// In-memory cache for rate cards (refreshed periodically)
// ============================================================================

/** Cached rate cards for fast lookup */
let rateCardCache = new Map<string, ModelRateCard>();
let rateCardCacheLastRefresh = 0;
const RATE_CARD_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

/**
 * Get rate card cache key.
 */
function getRateCardKey(model: string, provider: ProviderId): string {
  return `${provider}:${model}`;
}

/**
 * Refresh rate card cache from database.
 */
async function refreshRateCardCache(): Promise<void> {
  const now = Date.now();
  if (now - rateCardCacheLastRefresh < RATE_CARD_CACHE_TTL_MS) {
    return;
  }

  try {
    const cards = await db
      .select()
      .from(modelRateCards)
      .where(
        and(
          lte(modelRateCards.effectiveDate, new Date()),
          or(
            isNull(modelRateCards.expiresAt),
            gt(modelRateCards.expiresAt, new Date()),
          ),
        ),
      )
      .orderBy(asc(modelRateCards.effectiveDate));

    const newCache = new Map<string, ModelRateCard>();
    for (const card of cards) {
      const rateCard: ModelRateCard = {
        model: card.model,
        provider: card.provider as ProviderId,
        promptCostPer1kTokens: card.promptCostPer1kTokens,
        completionCostPer1kTokens: card.completionCostPer1kTokens,
        effectiveDate: card.effectiveDate,
      };
      if (card.cachedPromptCostPer1kTokens !== null) {
        rateCard.cachedPromptCostPer1kTokens = card.cachedPromptCostPer1kTokens;
      }
      if (card.cacheCreationCostPer1kTokens !== null) {
        rateCard.cacheCreationCostPer1kTokens =
          card.cacheCreationCostPer1kTokens;
      }
      if (card.cacheCreation1hCostPer1kTokens !== null) {
        rateCard.cacheCreation1hCostPer1kTokens =
          card.cacheCreation1hCostPer1kTokens;
      }
      if (card.expiresAt) {
        rateCard.expiresAt = card.expiresAt;
      }
      newCache.set(
        getRateCardKey(card.model, card.provider as ProviderId),
        rateCard,
      );
    }

    // Add default rate cards for missing models
    for (const defaultCard of DEFAULT_RATE_CARDS) {
      const key = getRateCardKey(defaultCard.model, defaultCard.provider);
      if (!newCache.has(key)) {
        newCache.set(key, defaultCard);
      }
    }

    rateCardCache = newCache;
    rateCardCacheLastRefresh = now;
    logger.debug(
      { cacheSize: rateCardCache.size },
      "Rate card cache refreshed",
    );
  } catch (error) {
    logger.error({ error }, "Failed to refresh rate card cache");
    // A failed lookup must not replace configured prices with defaults and
    // silently settle real usage at the wrong price. Its journal is retriable.
    throw error;
  }
}

/**
 * Get rate card for a model.
 */
export async function getRateCard(
  model: string,
  provider: ProviderId,
): Promise<ModelRateCard | undefined> {
  await refreshRateCardCache();

  // Try exact match
  const key = getRateCardKey(model, provider);
  if (rateCardCache.has(key)) {
    return rateCardCache.get(key);
  }

  // Keep explicitly configured alias prices above before resolving the short
  // model names accepted by agent launchers.
  const canonical =
    provider === "anthropic" && /^(sonnet|opus)-4$/.test(model)
      ? `claude-${model}`
      : model;
  const canonicalCard = rateCardCache.get(getRateCardKey(canonical, provider));
  if (canonicalCard) return canonicalCard;

  // Dated versions use their base model's card, with the most specific match
  // first. Other generations (e.g. sonnet-4-5) require their own prices.
  for (const card of [...rateCardCache.values()].sort(
    (a, b) => b.model.length - a.model.length,
  )) {
    if (
      card.provider === provider &&
      canonical.startsWith(`${card.model}-`) &&
      /^(?:\d{8}|\d{4}-\d{2}-\d{2}|latest)$/.test(
        canonical.slice(card.model.length + 1),
      )
    ) {
      return card;
    }
  }

  return undefined;
}

// ============================================================================
// Cost Calculation
// ============================================================================

function validateTokenBreakdown(
  promptTokens: number,
  completionTokens: number,
  cachedTokens: number,
  cacheCreationTokens: number,
  cacheCreation1hTokens: number,
): void {
  for (const value of [
    promptTokens,
    completionTokens,
    cachedTokens,
    cacheCreationTokens,
    cacheCreation1hTokens,
  ]) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error("Token counts must be non-negative safe integers");
    }
  }
  if (
    !Number.isSafeInteger(promptTokens + completionTokens) ||
    cachedTokens + cacheCreationTokens > promptTokens ||
    cacheCreation1hTokens > cacheCreationTokens
  ) {
    throw new Error(
      "Cache reads and writes must be disjoint prompt-token subsets, and 1-hour writes must be a subset of all cache writes",
    );
  }
}

/**
 * Calculate cost in millicents from token counts.
 */
export async function calculateCost(
  model: string,
  provider: ProviderId,
  promptTokens: number,
  completionTokens: number,
  cachedTokens = 0,
  cacheCreationTokens = 0,
  cacheCreation1hTokens = 0,
): Promise<{
  promptCostUnits: number;
  completionCostUnits: number;
  cachedCostUnits: number;
  cacheCreationCostUnits: number;
  totalCostUnits: number;
}> {
  validateTokenBreakdown(
    promptTokens,
    completionTokens,
    cachedTokens,
    cacheCreationTokens,
    cacheCreation1hTokens,
  );
  const rateCard = await getRateCard(model, provider);

  if (!rateCard) {
    throw new Error(
      `No rate card configured for ${provider}/${model}; configure pricing before continuing billable work`,
    );
  }

  const cacheCreation5mTokens = cacheCreationTokens - cacheCreation1hTokens;
  if (
    cacheCreation5mTokens > 0 &&
    rateCard.cacheCreationCostPer1kTokens === undefined
  ) {
    throw new Error(
      `No 5-minute cache-write rate configured for ${provider}/${model}; configure pricing to settle this usage`,
    );
  }
  if (
    cacheCreation1hTokens > 0 &&
    rateCard.cacheCreation1hCostPer1kTokens === undefined
  ) {
    throw new Error(
      `No 1-hour cache-write rate configured for ${provider}/${model}; configure pricing to settle this usage`,
    );
  }

  // Reads and writes are disjoint subsets of the complete prompt. Charge
  // each token once at its configured rate, without guessing write premiums.
  const nonCachedPromptTokens =
    promptTokens - cachedTokens - cacheCreationTokens;
  const promptCostUnits = Math.round(
    (nonCachedPromptTokens / 1000) * rateCard.promptCostPer1kTokens,
  );
  const completionCostUnits = Math.round(
    (completionTokens / 1000) * rateCard.completionCostPer1kTokens,
  );
  const cachedCostUnits = Math.round(
    (cachedTokens / 1000) *
      (rateCard.cachedPromptCostPer1kTokens ?? rateCard.promptCostPer1kTokens),
  );
  const cacheCreationCostUnits = Math.round(
    (cacheCreation5mTokens / 1000) *
      (rateCard.cacheCreationCostPer1kTokens ?? 0) +
      (cacheCreation1hTokens / 1000) *
        (rateCard.cacheCreation1hCostPer1kTokens ?? 0),
  );
  const totalCostUnits =
    promptCostUnits +
    completionCostUnits +
    cachedCostUnits +
    cacheCreationCostUnits;
  if (!Number.isSafeInteger(totalCostUnits) || totalCostUnits < 0) {
    throw new Error("Calculated cost exceeds safe accounting precision");
  }

  return {
    promptCostUnits,
    completionCostUnits,
    cachedCostUnits,
    cacheCreationCostUnits,
    totalCostUnits,
  };
}

// ============================================================================
// Cost Recording
// ============================================================================

/**
 * Generate a unique cost record ID.
 */
function generateCostRecordId(): string {
  const randomBytes = new Uint8Array(6);
  crypto.getRandomValues(randomBytes);
  const random = Array.from(randomBytes)
    .map((b) => b.toString(36).padStart(2, "0"))
    .join("")
    .slice(0, 8);
  return `cost_${Date.now()}_${random}`;
}

/**
 * Record a cost event.
 */
export async function recordCost(input: CostRecordInput): Promise<CostRecord> {
  const correlationId = input.correlationId ?? getCorrelationId();
  const log = getLogger();
  const timestamp = input.timestamp ?? new Date();
  validateTokenBreakdown(
    input.promptTokens,
    input.completionTokens,
    input.cachedTokens ?? 0,
    input.cacheCreationTokens ?? 0,
    input.cacheCreation1hTokens ?? 0,
  );
  if (!Number.isFinite(timestamp.getTime())) {
    throw new Error("Invalid cost usage timestamp");
  }

  const id = input.eventId ? `usage_${input.eventId}` : generateCostRecordId();
  const existing = db
    .select()
    .from(costRecords)
    .where(eq(costRecords.id, id))
    .get();
  if (existing) {
    assertUsageReplay(existing, input);
    return deserializeCostRecord(existing);
  }

  // Calculate costs
  const costs = await calculateCost(
    input.model,
    input.provider,
    input.promptTokens,
    input.completionTokens,
    input.cachedTokens ?? 0,
    input.cacheCreationTokens ?? 0,
    input.cacheCreation1hTokens ?? 0,
  );

  const record: CostRecord = {
    id,
    timestamp,
    model: input.model,
    provider: input.provider,
    promptTokens: input.promptTokens,
    completionTokens: input.completionTokens,
    cachedTokens: input.cachedTokens ?? 0,
    cacheCreationTokens: input.cacheCreationTokens ?? 0,
    cacheCreation1hTokens: input.cacheCreation1hTokens ?? 0,
    ...costs,
    success: input.success,
    correlationId,
  };
  if (input.organizationId) record.organizationId = input.organizationId;
  if (input.projectId) record.projectId = input.projectId;
  if (input.agentId) record.agentId = input.agentId;
  if (input.taskId) record.taskId = input.taskId;
  if (input.sessionId) record.sessionId = input.sessionId;
  if (input.taskType) record.taskType = input.taskType;
  if (input.complexityTier) record.complexityTier = input.complexityTier;
  if (input.requestDurationMs !== undefined)
    record.requestDurationMs = input.requestDurationMs;

  // Insert into database
  const inserted = db
    .insert(costRecords)
    .values({
      id: record.id,
      timestamp: record.timestamp,
      organizationId: record.organizationId ?? null,
      projectId: record.projectId ?? null,
      agentId: record.agentId ?? null,
      taskId: record.taskId ?? null,
      sessionId: record.sessionId ?? null,
      model: record.model,
      provider: record.provider,
      promptTokens: record.promptTokens,
      completionTokens: record.completionTokens,
      cachedTokens: record.cachedTokens,
      cacheCreationTokens: record.cacheCreationTokens,
      cacheCreation1hTokens: record.cacheCreation1hTokens,
      promptCostUnits: record.promptCostUnits,
      completionCostUnits: record.completionCostUnits,
      cachedCostUnits: record.cachedCostUnits,
      cacheCreationCostUnits: record.cacheCreationCostUnits,
      totalCostUnits: record.totalCostUnits,
      taskType: record.taskType ?? null,
      complexityTier: record.complexityTier ?? null,
      success: record.success,
      requestDurationMs: record.requestDurationMs ?? null,
      correlationId: record.correlationId ?? null,
    })
    .onConflictDoNothing({ target: costRecords.id })
    .returning()
    .get();

  // Consumers may race across the asynchronous rate lookup. The primary key
  // commits a charge once and every replay returns that original charge.
  if (!inserted) {
    const persisted = db
      .select()
      .from(costRecords)
      .where(eq(costRecords.id, id))
      .get();
    if (!persisted) throw new Error(`Cost record ${id} was not persisted`);
    assertUsageReplay(persisted, input);
    return deserializeCostRecord(persisted);
  }

  log.debug({
    type: "cost:recorded",
    correlationId,
    costRecordId: id,
    model: record.model,
    totalCostUnits: record.totalCostUnits,
    promptTokens: record.promptTokens,
    completionTokens: record.completionTokens,
  });

  // Return the stored representation, including SQLite's timestamp precision,
  // so the initial result, later queries and idempotent replays agree.
  return deserializeCostRecord(inserted);
}

function assertUsageReplay(
  row: typeof costRecords.$inferSelect,
  input: CostRecordInput,
): void {
  if (
    row.model !== input.model ||
    row.provider !== input.provider ||
    row.agentId !== (input.agentId ?? null) ||
    row.projectId !== (input.projectId ?? null) ||
    row.organizationId !== (input.organizationId ?? null) ||
    row.sessionId !== (input.sessionId ?? null) ||
    row.promptTokens !== input.promptTokens ||
    row.completionTokens !== input.completionTokens ||
    row.cachedTokens !== (input.cachedTokens ?? 0) ||
    row.success !== input.success ||
    row.cacheCreationTokens !== (input.cacheCreationTokens ?? 0) ||
    row.cacheCreation1hTokens !== (input.cacheCreation1hTokens ?? 0) ||
    (input.timestamp &&
      Math.floor(row.timestamp.getTime() / 1000) !==
        Math.floor(input.timestamp.getTime() / 1000))
  ) {
    throw new Error(
      `Usage event ${input.eventId} was replayed with different contents`,
    );
  }
}

function deserializeCostRecord(
  row: typeof costRecords.$inferSelect,
): CostRecord {
  return {
    id: row.id,
    timestamp: row.timestamp,
    model: row.model,
    provider: row.provider as ProviderId,
    promptTokens: row.promptTokens,
    completionTokens: row.completionTokens,
    cachedTokens: row.cachedTokens,
    cacheCreationTokens: row.cacheCreationTokens,
    cacheCreation1hTokens: row.cacheCreation1hTokens,
    promptCostUnits: row.promptCostUnits,
    completionCostUnits: row.completionCostUnits,
    cachedCostUnits: row.cachedCostUnits,
    cacheCreationCostUnits: row.cacheCreationCostUnits,
    totalCostUnits: row.totalCostUnits,
    success: row.success,
    ...(row.organizationId !== null && { organizationId: row.organizationId }),
    ...(row.projectId !== null && { projectId: row.projectId }),
    ...(row.agentId !== null && { agentId: row.agentId }),
    ...(row.taskId !== null && { taskId: row.taskId }),
    ...(row.sessionId !== null && { sessionId: row.sessionId }),
    ...(row.taskType !== null && { taskType: row.taskType }),
    ...(row.complexityTier !== null && {
      complexityTier: row.complexityTier as ComplexityTier,
    }),
    ...(row.requestDurationMs !== null && {
      requestDurationMs: row.requestDurationMs,
    }),
    ...(row.correlationId !== null && { correlationId: row.correlationId }),
  };
}

// ============================================================================
// Cost Queries
// ============================================================================

/**
 * Get cost records with filtering and pagination.
 */
export async function getCostRecords(
  filter?: CostFilter,
): Promise<CostRecordListResponse> {
  const baseConditions = [];

  if (filter?.organizationId) {
    baseConditions.push(eq(costRecords.organizationId, filter.organizationId));
  }
  if (filter?.projectId) {
    baseConditions.push(eq(costRecords.projectId, filter.projectId));
  }
  if (filter?.agentId) {
    baseConditions.push(eq(costRecords.agentId, filter.agentId));
  }
  if (filter?.model) {
    baseConditions.push(eq(costRecords.model, filter.model));
  }
  if (filter?.provider) {
    baseConditions.push(eq(costRecords.provider, filter.provider));
  }
  if (filter?.since) {
    baseConditions.push(gte(costRecords.timestamp, filter.since));
  }
  if (filter?.until) {
    baseConditions.push(lte(costRecords.timestamp, filter.until));
  }

  const baseWhereClause =
    baseConditions.length > 0 ? and(...baseConditions) : undefined;

  // Get total count
  const countResult = await db
    .select({ count: sql<number>`count(*)` })
    .from(costRecords)
    .where(baseWhereClause);
  const total = countResult[0]?.count ?? 0;

  // Determine limit
  const limit = filter?.limit ?? DEFAULT_PAGINATION.limit;

  let startingAfterCursor:
    | {
        id: string;
        timestamp: Date;
      }
    | undefined;

  if (filter?.startingAfter) {
    const decoded = decodeCursor(filter.startingAfter);
    if (decoded) {
      const cursorId = decoded.id;

      // Prefer sortValue if present (newer cursors can encode timestamp directly).
      if (typeof decoded.sortValue === "number") {
        startingAfterCursor = {
          id: cursorId,
          timestamp: new Date(decoded.sortValue),
        };
      } else {
        // Backward compat: older cursors only carry the id, so fetch the timestamp.
        const cursorRecord = await db
          .select({ timestamp: costRecords.timestamp })
          .from(costRecords)
          .where(
            baseWhereClause
              ? and(baseWhereClause, eq(costRecords.id, cursorId))
              : eq(costRecords.id, cursorId),
          )
          .limit(1);
        const cursorItem = cursorRecord[0];
        if (cursorItem) {
          startingAfterCursor = {
            id: cursorId,
            timestamp: cursorItem.timestamp,
          };
        }
      }
    }
  }

  const paginationConditions = [...baseConditions];
  if (startingAfterCursor) {
    // Descending order pagination:
    // - take records strictly older than the cursor timestamp
    // - if timestamps match, tie-break by id to avoid skipping same-timestamp rows
    const cursorCondition = or(
      lt(costRecords.timestamp, startingAfterCursor.timestamp),
      and(
        eq(costRecords.timestamp, startingAfterCursor.timestamp),
        lt(costRecords.id, startingAfterCursor.id),
      ),
    );
    if (cursorCondition) {
      paginationConditions.push(cursorCondition);
    }
  }

  const pageWhereClause =
    paginationConditions.length > 0 ? and(...paginationConditions) : undefined;
  const pageWhereClauseOrAll = pageWhereClause ?? sql`1=1`;

  // Fetch records (limit + 1 to determine hasMore)
  const rows = await db
    .select()
    .from(costRecords)
    .where(pageWhereClauseOrAll)
    .orderBy(desc(costRecords.timestamp), desc(costRecords.id))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const resultRows = hasMore ? rows.slice(0, limit) : rows;

  const records = resultRows.map(deserializeCostRecord);

  const result: CostRecordListResponse = {
    records,
    hasMore,
    total,
  };

  if (resultRows.length > 0) {
    const lastItem = resultRows[resultRows.length - 1]!;
    const firstItem = resultRows[0]!;

    if (hasMore) {
      result.nextCursor = createCursor(
        lastItem.id,
        lastItem.timestamp.getTime(),
      );
    }
    if (startingAfterCursor) {
      result.prevCursor = createCursor(
        firstItem.id,
        firstItem.timestamp.getTime(),
      );
    }
  }

  return result;
}

/**
 * Get cost summary for a time period.
 */
export async function getCostSummary(filter?: CostFilter): Promise<{
  totalCostUnits: number;
  totalTokens: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
  cacheCreation1hTokens: number;
  cacheCreationCostUnits: number;
  requestCount: number;
  successCount: number;
  failureCount: number;
  avgCostPerRequest: number;
}> {
  const conditions = [];

  if (filter?.organizationId) {
    conditions.push(eq(costRecords.organizationId, filter.organizationId));
  }
  if (filter?.projectId) {
    conditions.push(eq(costRecords.projectId, filter.projectId));
  }
  if (filter?.agentId) {
    conditions.push(eq(costRecords.agentId, filter.agentId));
  }
  if (filter?.since) {
    conditions.push(gte(costRecords.timestamp, filter.since));
  }
  if (filter?.until) {
    conditions.push(lte(costRecords.timestamp, filter.until));
  }

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  const result = await db
    .select({
      totalCostUnits: sql<number>`coalesce(sum(${costRecords.totalCostUnits}), 0)`,
      promptTokens: sql<number>`coalesce(sum(${costRecords.promptTokens}), 0)`,
      completionTokens: sql<number>`coalesce(sum(${costRecords.completionTokens}), 0)`,
      cachedTokens: sql<number>`coalesce(sum(${costRecords.cachedTokens}), 0)`,
      cacheCreationTokens: sql<number>`coalesce(sum(${costRecords.cacheCreationTokens}), 0)`,
      cacheCreation1hTokens: sql<number>`coalesce(sum(${costRecords.cacheCreation1hTokens}), 0)`,
      cacheCreationCostUnits: sql<number>`coalesce(sum(${costRecords.cacheCreationCostUnits}), 0)`,
      requestCount: sql<number>`count(*)`,
      successCount: sql<number>`sum(case when ${costRecords.success} = 1 then 1 else 0 end)`,
      failureCount: sql<number>`sum(case when ${costRecords.success} = 0 then 1 else 0 end)`,
    })
    .from(costRecords)
    .where(whereClause);

  const row = result[0] ?? {
    totalCostUnits: 0,
    promptTokens: 0,
    completionTokens: 0,
    cachedTokens: 0,
    cacheCreationTokens: 0,
    cacheCreation1hTokens: 0,
    cacheCreationCostUnits: 0,
    requestCount: 0,
    successCount: 0,
    failureCount: 0,
  };

  // Cache reads and writes are already included in promptTokens.
  const totalTokens = row.promptTokens + row.completionTokens;
  const avgCostPerRequest =
    row.requestCount > 0 ? row.totalCostUnits / row.requestCount : 0;

  return {
    totalCostUnits: row.totalCostUnits,
    totalTokens,
    promptTokens: row.promptTokens,
    completionTokens: row.completionTokens,
    cachedTokens: row.cachedTokens,
    cacheCreationTokens: row.cacheCreationTokens,
    cacheCreation1hTokens: row.cacheCreation1hTokens,
    cacheCreationCostUnits: row.cacheCreationCostUnits,
    requestCount: row.requestCount,
    successCount: row.successCount ?? 0,
    failureCount: row.failureCount ?? 0,
    avgCostPerRequest,
  };
}

/**
 * Get cost breakdown by dimension.
 */
export async function getCostBreakdown(
  dimension: "model" | "agent" | "project" | "provider",
  filter?: CostFilter,
): Promise<CostBreakdown> {
  const conditions = [];

  if (filter?.organizationId) {
    conditions.push(eq(costRecords.organizationId, filter.organizationId));
  }
  if (filter?.projectId) {
    conditions.push(eq(costRecords.projectId, filter.projectId));
  }
  if (filter?.since) {
    conditions.push(gte(costRecords.timestamp, filter.since));
  }
  if (filter?.until) {
    conditions.push(lte(costRecords.timestamp, filter.until));
  }

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  // Map dimension to column
  const dimensionColumn = {
    model: costRecords.model,
    agent: costRecords.agentId,
    project: costRecords.projectId,
    provider: costRecords.provider,
  }[dimension];

  const result = await db
    .select({
      key: dimensionColumn,
      totalCostUnits: sql<number>`sum(${costRecords.totalCostUnits})`,
      requestCount: sql<number>`count(*)`,
      // Note: cachedTokens is a SUBSET of promptTokens, so we don't add it to avoid double-counting
      totalTokens: sql<number>`sum(${costRecords.promptTokens} + ${costRecords.completionTokens})`,
    })
    .from(costRecords)
    .where(whereClause)
    .groupBy(dimensionColumn)
    .orderBy(sql`sum(${costRecords.totalCostUnits}) desc`);

  const totalCostUnits = result.reduce(
    (sum, row) => sum + row.totalCostUnits,
    0,
  );

  const items = result.map((row) => {
    const key = row.key ?? "unknown";
    const percentage =
      totalCostUnits > 0 ? (row.totalCostUnits / totalCostUnits) * 100 : 0;
    const avgCostPerRequest =
      row.requestCount > 0 ? row.totalCostUnits / row.requestCount : 0;
    const costPer1kTokens =
      row.totalTokens > 0 ? (row.totalCostUnits / row.totalTokens) * 1000 : 0;

    return {
      key,
      label: key,
      totalCostUnits: row.totalCostUnits,
      percentageOfTotal: percentage,
      requestCount: row.requestCount,
      avgCostPerRequest,
      totalTokens: row.totalTokens,
      costPer1kTokens,
      trend: "stable" as CostTrend, // Would need historical comparison for real trend
      trendPercent: 0,
    };
  });

  return {
    dimension,
    items,
    totalCostUnits,
    period: {
      start: filter?.since ?? new Date(0),
      end: filter?.until ?? new Date(),
    },
  };
}

/**
 * Get hourly cost trend data.
 */
export async function getHourlyCostTrend(
  filter?: CostFilter,
  hours = 24,
): Promise<Array<{ hour: Date; costUnits: number; requestCount: number }>> {
  const now = new Date();
  const since =
    filter?.since ?? new Date(now.getTime() - hours * 60 * 60 * 1000);

  const conditions = [gte(costRecords.timestamp, since)];

  if (filter?.organizationId) {
    conditions.push(eq(costRecords.organizationId, filter.organizationId));
  }
  if (filter?.projectId) {
    conditions.push(eq(costRecords.projectId, filter.projectId));
  }
  if (filter?.until) {
    conditions.push(lte(costRecords.timestamp, filter.until));
  }

  const result = await db
    .select({
      hour: sql<string>`strftime('%Y-%m-%dT%H:00:00Z', ${costRecords.timestamp}, 'unixepoch')`,
      costUnits: sql<number>`sum(${costRecords.totalCostUnits})`,
      requestCount: sql<number>`count(*)`,
    })
    .from(costRecords)
    .where(and(...conditions))
    .groupBy(
      sql`strftime('%Y-%m-%dT%H:00:00Z', ${costRecords.timestamp}, 'unixepoch')`,
    )
    .orderBy(
      sql`strftime('%Y-%m-%dT%H:00:00Z', ${costRecords.timestamp}, 'unixepoch')`,
    );

  return result.map((row) => ({
    hour: new Date(row.hour),
    costUnits: row.costUnits,
    requestCount: row.requestCount,
  }));
}

/**
 * Get daily cost trend data.
 */
export async function getDailyCostTrend(
  filter?: CostFilter,
  days = 30,
): Promise<Array<{ date: Date; costUnits: number; requestCount: number }>> {
  const now = new Date();
  const since =
    filter?.since ?? new Date(now.getTime() - days * 24 * 60 * 60 * 1000);

  const conditions = [gte(costRecords.timestamp, since)];

  if (filter?.organizationId) {
    conditions.push(eq(costRecords.organizationId, filter.organizationId));
  }
  if (filter?.projectId) {
    conditions.push(eq(costRecords.projectId, filter.projectId));
  }
  if (filter?.until) {
    conditions.push(lte(costRecords.timestamp, filter.until));
  }

  const result = await db
    .select({
      date: sql<string>`date(${costRecords.timestamp}, 'unixepoch')`,
      costUnits: sql<number>`sum(${costRecords.totalCostUnits})`,
      requestCount: sql<number>`count(*)`,
    })
    .from(costRecords)
    .where(and(...conditions))
    .groupBy(sql`date(${costRecords.timestamp}, 'unixepoch')`)
    .orderBy(sql`date(${costRecords.timestamp}, 'unixepoch')`);

  return result.map((row) => ({
    date: new Date(row.date),
    costUnits: row.costUnits,
    requestCount: row.requestCount,
  }));
}

/**
 * Get top spending agents.
 */
export async function getTopSpendingAgents(
  filter?: CostFilter,
  limit = 10,
): Promise<
  Array<{
    agentId: string;
    totalCostUnits: number;
    requestCount: number;
    avgCostPerRequest: number;
  }>
> {
  const conditions = [sql`${costRecords.agentId} IS NOT NULL`];

  if (filter?.organizationId) {
    conditions.push(eq(costRecords.organizationId, filter.organizationId));
  }
  if (filter?.projectId) {
    conditions.push(eq(costRecords.projectId, filter.projectId));
  }
  if (filter?.since) {
    conditions.push(gte(costRecords.timestamp, filter.since));
  }
  if (filter?.until) {
    conditions.push(lte(costRecords.timestamp, filter.until));
  }

  const result = await db
    .select({
      agentId: costRecords.agentId,
      totalCostUnits: sql<number>`sum(${costRecords.totalCostUnits})`,
      requestCount: sql<number>`count(*)`,
    })
    .from(costRecords)
    .where(and(...conditions))
    .groupBy(costRecords.agentId)
    .orderBy(sql`sum(${costRecords.totalCostUnits}) desc`)
    .limit(limit);

  return result.map((row) => ({
    agentId: row.agentId!,
    totalCostUnits: row.totalCostUnits,
    requestCount: row.requestCount,
    avgCostPerRequest:
      row.requestCount > 0 ? row.totalCostUnits / row.requestCount : 0,
  }));
}

// ============================================================================
// Rate Card Management
// ============================================================================

/**
 * Add or update a rate card.
 */
export async function upsertRateCard(
  rateCard: Omit<ModelRateCard, "effectiveDate"> & { effectiveDate?: Date },
): Promise<ModelRateCard> {
  const now = new Date();
  const effectiveDate = rateCard.effectiveDate ?? now;
  for (const rate of [
    rateCard.promptCostPer1kTokens,
    rateCard.completionCostPer1kTokens,
    rateCard.cachedPromptCostPer1kTokens,
    rateCard.cacheCreationCostPer1kTokens,
    rateCard.cacheCreation1hCostPer1kTokens,
  ]) {
    if (rate !== undefined && (!Number.isSafeInteger(rate) || rate < 0)) {
      throw new Error(
        "Rates must be non-negative safe integers in millicents per 1,000 tokens",
      );
    }
  }

  const id = `rate_${rateCard.provider}_${rateCard.model}_${effectiveDate.getTime()}`;

  await db
    .insert(modelRateCards)
    .values({
      id,
      model: rateCard.model,
      provider: rateCard.provider,
      promptCostPer1kTokens: rateCard.promptCostPer1kTokens,
      completionCostPer1kTokens: rateCard.completionCostPer1kTokens,
      cachedPromptCostPer1kTokens: rateCard.cachedPromptCostPer1kTokens ?? null,
      cacheCreationCostPer1kTokens:
        rateCard.cacheCreationCostPer1kTokens ?? null,
      cacheCreation1hCostPer1kTokens:
        rateCard.cacheCreation1hCostPer1kTokens ?? null,
      effectiveDate,
      expiresAt: rateCard.expiresAt ?? null,
      createdAt: now,
    })
    .onConflictDoUpdate({
      target: [
        modelRateCards.model,
        modelRateCards.provider,
        modelRateCards.effectiveDate,
      ],
      set: {
        promptCostPer1kTokens: rateCard.promptCostPer1kTokens,
        completionCostPer1kTokens: rateCard.completionCostPer1kTokens,
        cachedPromptCostPer1kTokens:
          rateCard.cachedPromptCostPer1kTokens ?? null,
        cacheCreationCostPer1kTokens:
          rateCard.cacheCreationCostPer1kTokens ?? null,
        cacheCreation1hCostPer1kTokens:
          rateCard.cacheCreation1hCostPer1kTokens ?? null,
        expiresAt: rateCard.expiresAt ?? null,
      },
    });

  // Invalidate cache
  rateCardCacheLastRefresh = 0;

  return {
    ...rateCard,
    effectiveDate,
  };
}

/**
 * Get all rate cards.
 */
export async function getAllRateCards(): Promise<ModelRateCard[]> {
  const rows = await db
    .select()
    .from(modelRateCards)
    .orderBy(desc(modelRateCards.effectiveDate));

  return rows.map((row) => {
    const rateCard: ModelRateCard = {
      model: row.model,
      provider: row.provider as ProviderId,
      promptCostPer1kTokens: row.promptCostPer1kTokens,
      completionCostPer1kTokens: row.completionCostPer1kTokens,
      effectiveDate: row.effectiveDate,
    };
    if (row.cachedPromptCostPer1kTokens !== null) {
      rateCard.cachedPromptCostPer1kTokens = row.cachedPromptCostPer1kTokens;
    }
    if (row.cacheCreationCostPer1kTokens !== null) {
      rateCard.cacheCreationCostPer1kTokens = row.cacheCreationCostPer1kTokens;
    }
    if (row.cacheCreation1hCostPer1kTokens !== null) {
      rateCard.cacheCreation1hCostPer1kTokens =
        row.cacheCreation1hCostPer1kTokens;
    }
    if (row.expiresAt) {
      rateCard.expiresAt = row.expiresAt;
    }
    return rateCard;
  });
}

// ============================================================================
// Cost Formatting Utilities
// ============================================================================

/**
 * Format cost units (millicents) to display string.
 */
export function formatCostUnits(units: number): string {
  // Convert millicents to dollars
  const dollars = units / 100000;
  return dollars.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 4,
  });
}

/**
 * Convert dollars to cost units (millicents).
 */
export function dollarsToUnits(dollars: number): number {
  return Math.round(dollars * 100000);
}

/**
 * Convert cost units to dollars.
 */
export function unitsToDollars(units: number): number {
  return units / 100000;
}

// ============================================================================
// Testing Utilities
// ============================================================================

/**
 * Clear all cost data (for testing).
 */
export async function clearCostData(): Promise<void> {
  await db.delete(costRecords);
  await db.delete(costAggregates);
  rateCardCache.clear();
  rateCardCacheLastRefresh = 0;
}
