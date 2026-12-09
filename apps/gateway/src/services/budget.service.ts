/**
 * Budget Service
 *
 * Manages cost budgets, tracks usage against limits, and triggers alerts.
 */

import { and, desc, eq, gt, gte, isNull, lt, lte, or, sql } from "drizzle-orm";
import { db, sqlite } from "../db/connection";
import {
  budgetAlerts,
  budgets,
  costRecords,
  gatewayKvStore,
} from "../db/schema";
import { getCorrelationId, getLogger } from "../middleware/correlation";
import type {
  Budget,
  BudgetAction,
  BudgetInput,
  BudgetPeriod,
  BudgetStatus,
} from "../models/cost";
import { logger } from "./logger";

// ============================================================================
// Budget Period Helpers
// ============================================================================

/**
 * Calendar periods use UTC on every worker, including across DST changes.
 */
export function getBudgetPeriodBoundaries(
  period: BudgetPeriod,
  referenceDate: Date = new Date(),
): { start: Date; end: Date } {
  const now = new Date(referenceDate);

  switch (period) {
    case "daily": {
      const start = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
      );
      const end = new Date(start);
      end.setUTCDate(end.getUTCDate() + 1);
      return { start, end };
    }
    case "weekly": {
      const dayOfWeek = now.getUTCDay();
      const start = new Date(
        Date.UTC(
          now.getUTCFullYear(),
          now.getUTCMonth(),
          now.getUTCDate() - dayOfWeek,
        ),
      );
      const end = new Date(start);
      end.setUTCDate(end.getUTCDate() + 7);
      return { start, end };
    }
    case "monthly": {
      const start = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
      );
      const end = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1),
      );
      return { start, end };
    }
    case "yearly": {
      const start = new Date(Date.UTC(now.getUTCFullYear(), 0, 1));
      const end = new Date(Date.UTC(now.getUTCFullYear() + 1, 0, 1));
      return { start, end };
    }
  }
}

/**
 * Get days remaining in the current period.
 */
export function getDaysRemainingInPeriod(period: BudgetPeriod): number {
  const { end } = getBudgetPeriodBoundaries(period);
  const now = new Date();
  const msRemaining = end.getTime() - now.getTime();
  return Math.max(0, Math.ceil(msRemaining / (24 * 60 * 60 * 1000)));
}

// ============================================================================
// Budget CRUD
// ============================================================================

const ROLLOVER_NAMESPACE = "budget_rollover_epochs";
const DAY_MS = 86_400_000;

interface RolloverEpoch {
  version: 1;
  policy: string;
  startedAt: number;
}

/** Policy changes reset carry; descriptive and alert-only edits preserve it. */
function rolloverPolicy(budget: Budget): string {
  return JSON.stringify([
    budget.organizationId ?? null,
    budget.projectId ?? null,
    budget.period,
    budget.amountUnits,
    budget.rollover,
    budget.enabled,
    Math.floor(budget.effectiveDate.getTime() / 1000),
    budget.expiresAt ? Math.floor(budget.expiresAt.getTime() / 1000) : null,
  ]);
}

function validateBudget(budget: Budget): void {
  if (!Number.isSafeInteger(budget.amountUnits) || budget.amountUnits <= 0) {
    throw new RangeError("Budget amount must be a positive safe integer");
  }
  if (
    !Number.isFinite(budget.effectiveDate.getTime()) ||
    (budget.expiresAt &&
      (!Number.isFinite(budget.expiresAt.getTime()) ||
        budget.expiresAt <= budget.effectiveDate))
  ) {
    throw new RangeError("Budget expiration must be after its effective date");
  }
}

function writeRolloverEpoch(budget: Budget, now: Date): RolloverEpoch {
  const epoch: RolloverEpoch = {
    version: 1,
    policy: rolloverPolicy(budget),
    // Backdating a budget never creates grants for time before this policy existed.
    startedAt: Math.max(now.getTime(), budget.effectiveDate.getTime()),
  };
  db.insert(gatewayKvStore)
    .values({
      namespace: ROLLOVER_NAMESPACE,
      key: budget.id,
      valueJson: JSON.stringify(epoch),
      updatedAt: now.getTime(),
    })
    .onConflictDoUpdate({
      target: [gatewayKvStore.namespace, gatewayKvStore.key],
      set: { valueJson: JSON.stringify(epoch), updatedAt: now.getTime() },
    })
    .run();
  return epoch;
}

/** Read inside the same transaction as the budget and usage; persistence is required. */
function readRolloverEpoch(budget: Budget, now: Date): RolloverEpoch {
  const row = db
    .select()
    .from(gatewayKvStore)
    .where(
      and(
        eq(gatewayKvStore.namespace, ROLLOVER_NAMESPACE),
        eq(gatewayKvStore.key, budget.id),
      ),
    )
    .get();
  // Legacy budgets have no trustworthy history of policy changes. Start now.
  if (!row) return writeRolloverEpoch(budget, now);
  const epoch: RolloverEpoch = JSON.parse(row.valueJson);
  if (
    epoch.version !== 1 ||
    epoch.policy !== rolloverPolicy(budget) ||
    !Number.isSafeInteger(epoch.startedAt) ||
    !Number.isFinite(new Date(epoch.startedAt).getTime())
  ) {
    throw new Error(
      `Budget ${budget.id} has invalid rollover accounting state`,
    );
  }
  return epoch;
}

function budgetFromRow(row: typeof budgets.$inferSelect): Budget {
  return {
    id: row.id,
    name: row.name,
    ...(row.organizationId && { organizationId: row.organizationId }),
    ...(row.projectId && { projectId: row.projectId }),
    period: row.period as BudgetPeriod,
    amountUnits: row.amountUnits,
    alertThresholds: JSON.parse(row.alertThresholds) as number[],
    actionOnExceed: row.actionOnExceed as BudgetAction,
    rollover: row.rollover,
    effectiveDate: row.effectiveDate,
    ...(row.expiresAt && { expiresAt: row.expiresAt }),
    enabled: row.enabled,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function readBudget(budgetId: string): Budget | undefined {
  const row = db.select().from(budgets).where(eq(budgets.id, budgetId)).get();
  return row ? budgetFromRow(row) : undefined;
}

function isBudgetActive(budget: Budget, now: Date): boolean {
  return (
    budget.enabled &&
    budget.effectiveDate <= now &&
    (!budget.expiresAt || budget.expiresAt > now)
  );
}

/**
 * Generate a unique budget ID.
 */
function generateBudgetId(): string {
  const randomBytes = new Uint8Array(6);
  crypto.getRandomValues(randomBytes);
  const random = Array.from(randomBytes)
    .map((b) => b.toString(36).padStart(2, "0"))
    .join("")
    .slice(0, 8);
  return `budget_${Date.now()}_${random}`;
}

/**
 * Create a new budget.
 */
export async function createBudget(input: BudgetInput): Promise<Budget> {
  const now = new Date();
  const id = generateBudgetId();

  const budget: Budget = {
    id,
    name: input.name,
    ...(input.organizationId && { organizationId: input.organizationId }),
    ...(input.projectId && { projectId: input.projectId }),
    period: input.period,
    amountUnits: input.amountUnits,
    alertThresholds: input.alertThresholds ?? [50, 75, 90, 100],
    actionOnExceed: input.actionOnExceed ?? "alert",
    rollover: input.rollover ?? false,
    effectiveDate: input.effectiveDate ?? now,
    ...(input.expiresAt && { expiresAt: input.expiresAt }),
    enabled: input.enabled ?? true,
    createdAt: now,
    updatedAt: now,
  };

  validateBudget(budget);
  sqlite
    .transaction(() => {
      db.insert(budgets)
        .values({
          id: budget.id,
          name: budget.name,
          organizationId: budget.organizationId ?? null,
          projectId: budget.projectId ?? null,
          period: budget.period,
          amountUnits: budget.amountUnits,
          alertThresholds: JSON.stringify(budget.alertThresholds),
          actionOnExceed: budget.actionOnExceed,
          rollover: budget.rollover,
          effectiveDate: budget.effectiveDate,
          expiresAt: budget.expiresAt ?? null,
          enabled: budget.enabled,
          createdAt: budget.createdAt,
          updatedAt: budget.updatedAt,
        })
        .run();
      writeRolloverEpoch(budget, now);
    })
    .immediate();

  logger.info(
    { budgetId: id, name: budget.name, amountUnits: budget.amountUnits },
    "Budget created",
  );

  return budget;
}

/**
 * Get a budget by ID.
 */
export async function getBudget(budgetId: string): Promise<Budget | undefined> {
  return readBudget(budgetId);
}

/**
 * Update a budget.
 */
export async function updateBudget(
  budgetId: string,
  updates: Partial<BudgetInput>,
): Promise<Budget | undefined> {
  return sqlite
    .transaction(() => {
      const existing = readBudget(budgetId);
      if (!existing) return undefined;
      const now = new Date();
      const next = { ...existing, ...updates, updatedAt: now };
      validateBudget(next);
      db.update(budgets)
        .set({
          name: next.name,
          organizationId: next.organizationId ?? null,
          projectId: next.projectId ?? null,
          period: next.period,
          amountUnits: next.amountUnits,
          alertThresholds: JSON.stringify(next.alertThresholds),
          actionOnExceed: next.actionOnExceed,
          rollover: next.rollover,
          effectiveDate: next.effectiveDate,
          expiresAt: next.expiresAt ?? null,
          enabled: next.enabled,
          updatedAt: now,
        })
        .where(eq(budgets.id, budgetId))
        .run();
      if (rolloverPolicy(existing) !== rolloverPolicy(next)) {
        writeRolloverEpoch(next, now);
      } else {
        readRolloverEpoch(next, now);
      }
      return readBudget(budgetId);
    })
    .immediate();
}

/**
 * Delete a budget.
 */
export async function deleteBudget(budgetId: string): Promise<boolean> {
  return sqlite
    .transaction(() => {
      if (!readBudget(budgetId)) return false;
      db.delete(budgets).where(eq(budgets.id, budgetId)).run();
      db.delete(gatewayKvStore)
        .where(
          and(
            eq(gatewayKvStore.namespace, ROLLOVER_NAMESPACE),
            eq(gatewayKvStore.key, budgetId),
          ),
        )
        .run();
      return true;
    })
    .immediate();
}

/**
 * List budgets with filtering.
 */
export async function listBudgets(filter?: {
  organizationId?: string;
  projectId?: string;
  enabled?: boolean;
}): Promise<Budget[]> {
  const conditions = [];

  if (filter?.organizationId) {
    conditions.push(eq(budgets.organizationId, filter.organizationId));
  }
  if (filter?.projectId) {
    conditions.push(eq(budgets.projectId, filter.projectId));
  }
  if (filter?.enabled !== undefined) {
    conditions.push(eq(budgets.enabled, filter.enabled));
  }

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  const rows = await db
    .select()
    .from(budgets)
    .where(whereClause)
    .orderBy(desc(budgets.createdAt));

  return rows.map(budgetFromRow);
}

// ============================================================================
// Budget Status
// ============================================================================

/**
 * Calculate burn rate and projection.
 *
 * @param usedUnits - Units used so far in the period
 * @param amountUnits - Total budget amount in units
 * @param periodStart - Start date of the period
 * @param periodEnd - End date of the period
 * @param now - Current date (defaults to new Date())
 * @param period - The budget period type (daily, weekly, etc.) - needed for legacy calculation compatibility
 */
export function calculateBurnRateAndProjection(
  usedUnits: number,
  amountUnits: number,
  periodStart: Date,
  periodEnd: Date,
  _period: BudgetPeriod,
  now: Date = new Date(),
): {
  burnRateUnitsPerDay: number;
  projectedEndOfPeriodUnits: number;
  projectedExceed: boolean;
  daysRemaining: number;
  daysUntilExhausted: number | undefined;
} {
  const periodDurationMs = periodEnd.getTime() - periodStart.getTime();
  // Ensure we don't divide by zero and have at least 1ms elapsed
  const elapsedMs = Math.max(1, now.getTime() - periodStart.getTime());

  // Calculate usage projection based on time fraction
  const fractionElapsed = Math.min(1, elapsedMs / periodDurationMs);
  const projectedEndOfPeriodUnits =
    fractionElapsed > 0 ? usedUnits / fractionElapsed : 0;

  const projectedExceed = projectedEndOfPeriodUnits > amountUnits;

  // Calculate burn rate (units per day)
  const durationDays = periodDurationMs / (24 * 60 * 60 * 1000);
  const burnRateUnitsPerDay =
    durationDays > 0 ? projectedEndOfPeriodUnits / durationDays : 0;

  // Days remaining (float for precision)
  const msRemaining = Math.max(0, periodEnd.getTime() - now.getTime());
  const daysRemaining = msRemaining / (24 * 60 * 60 * 1000);

  // Remaining units
  const remainingUnits = Math.max(0, amountUnits - usedUnits);

  // Days until exhausted (if burn rate continues)
  const daysUntilExhausted =
    burnRateUnitsPerDay > 0 ? remainingUnits / burnRateUnitsPerDay : undefined;

  return {
    burnRateUnitsPerDay,
    projectedEndOfPeriodUnits,
    projectedExceed,
    daysRemaining, // Return float for better precision
    daysUntilExhausted: daysUntilExhausted,
  };
}

function scopedUsageConditions(budget: Budget, start: Date, end: Date) {
  const conditions = [
    gte(costRecords.timestamp, start),
    lt(costRecords.timestamp, end),
  ];
  if (budget.organizationId) {
    conditions.push(eq(costRecords.organizationId, budget.organizationId));
  }
  if (budget.projectId) {
    conditions.push(eq(costRecords.projectId, budget.projectId));
  }
  return and(...conditions);
}

function safeUnits(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(
      "Budget accounting requires nonnegative safe integer units",
    );
  }
  return value;
}

// SQLite INTEGER affinity also accepts REAL/TEXT values. Check each input, not
// just its sum: refunds, corrupt fractions, or opposite signs must not mint carry.
const invalidUsageCount = sql<number>`coalesce(sum(case
  when typeof(${costRecords.totalCostUnits}) <> 'integer'
    or ${costRecords.totalCostUnits} < 0
    or ${costRecords.totalCostUnits} > ${Number.MAX_SAFE_INTEGER}
  then 1 else 0 end), 0)`;

function validateUsage(result: {
  totalCost: number;
  invalidCount: number;
}): number {
  if (result.invalidCount !== 0) {
    throw new RangeError("Budget accounting contains invalid cost records");
  }
  return safeUnits(result.totalCost);
}

function readUsage(budget: Budget, start: Date, end: Date): number {
  const result = db
    .select({
      totalCost: sql<number>`coalesce(sum(${costRecords.totalCostUnits}), 0)`,
      invalidCount: invalidUsageCount,
    })
    .from(costRecords)
    .where(scopedUsageConditions(budget, start, end))
    .get();
  return result ? validateUsage(result) : 0;
}

function periodIndex(period: BudgetPeriod, start: Date): number {
  switch (period) {
    case "daily":
      return Math.floor(start.getTime() / DAY_MS);
    case "weekly":
      return Math.floor((start.getTime() / DAY_MS + 4) / 7);
    case "monthly":
      return start.getUTCFullYear() * 12 + start.getUTCMonth();
    case "yearly":
      return start.getUTCFullYear();
  }
}

/**
 * Recompute from the durable policy epoch and actual usage, including late records.
 * Empty periods are counted arithmetically, so years offline never require a daily
 * loop. An overspent period uses all carry but does not borrow future allowance.
 */
function readRolloverUnits(
  budget: Budget,
  epoch: RolloverEpoch,
  periodStart: Date,
): number {
  if (!budget.rollover || !budget.enabled) return 0;
  const epochStart = getBudgetPeriodBoundaries(
    budget.period,
    new Date(epoch.startedAt),
  ).start;
  if (epochStart >= periodStart) return 0;

  const periodExpression = {
    daily: sql<string>`date(${costRecords.timestamp}, 'unixepoch')`,
    weekly: sql<string>`date(${costRecords.timestamp}, 'unixepoch', '-' || strftime('%w', ${costRecords.timestamp}, 'unixepoch') || ' days')`,
    monthly: sql<string>`date(${costRecords.timestamp}, 'unixepoch', 'start of month')`,
    yearly: sql<string>`date(${costRecords.timestamp}, 'unixepoch', 'start of year')`,
  }[budget.period];
  const usage = db
    .select({
      periodStart: periodExpression,
      totalCost: sql<number>`sum(${costRecords.totalCostUnits})`,
      invalidCount: invalidUsageCount,
    })
    .from(costRecords)
    .where(scopedUsageConditions(budget, epochStart, periodStart))
    .groupBy(periodExpression)
    .orderBy(periodExpression)
    .all();

  const amount = BigInt(budget.amountUnits);
  let nextPeriod = periodIndex(budget.period, epochStart);
  let carry = 0n;
  for (const period of usage) {
    const index = periodIndex(
      budget.period,
      new Date(`${period.periodStart}T00:00:00.000Z`),
    );
    carry += BigInt(index - nextPeriod + 1) * amount;
    carry -= BigInt(validateUsage(period));
    if (carry < 0n) carry = 0n;
    nextPeriod = index + 1;
  }
  carry +=
    BigInt(periodIndex(budget.period, periodStart) - nextPeriod) * amount;
  return safeUnits(Number(carry));
}

/** Caller holds a transaction covering policy, epoch, and all usage reads. */
function readBudgetStatus(budget: Budget, now: Date): BudgetStatus {
  validateBudget(budget);
  const { start: periodStart, end: periodEnd } = getBudgetPeriodBoundaries(
    budget.period,
    now,
  );
  const epoch = readRolloverEpoch(budget, now);
  const rolloverUnits = isBudgetActive(budget, now)
    ? readRolloverUnits(budget, epoch, periodStart)
    : 0;
  const effectiveAmountUnits = safeUnits(budget.amountUnits + rolloverUnits);
  const usedUnits = readUsage(budget, periodStart, periodEnd);

  const usedPercent = (usedUnits / effectiveAmountUnits) * 100;
  const remainingUnits = Math.max(0, effectiveAmountUnits - usedUnits);

  const {
    burnRateUnitsPerDay,
    projectedEndOfPeriodUnits,
    projectedExceed,
    daysUntilExhausted,
  } = calculateBurnRateAndProjection(
    usedUnits,
    effectiveAmountUnits,
    periodStart,
    periodEnd,
    budget.period,
    now,
  );

  // Get previous period usage for comparison
  const prevPeriodBoundaries = getBudgetPeriodBoundaries(
    budget.period,
    new Date(periodStart.getTime() - 1),
  );

  const previousPeriodUnits = readUsage(
    budget,
    prevPeriodBoundaries.start,
    prevPeriodBoundaries.end,
  );
  const changePercent =
    previousPeriodUnits && previousPeriodUnits > 0
      ? ((usedUnits - previousPeriodUnits) / previousPeriodUnits) * 100
      : undefined;

  // Determine current threshold crossed
  const alertsTriggered = budget.alertThresholds.filter(
    (threshold) => usedPercent >= threshold,
  );
  const currentThreshold =
    alertsTriggered.length > 0 ? Math.max(...alertsTriggered) : 0;

  // Determine status
  let status: BudgetStatus["status"];
  if (usedPercent >= 100) {
    status = "exceeded";
  } else if (usedPercent >= 90) {
    status = "critical";
  } else if (usedPercent >= 75) {
    status = "warning";
  } else {
    status = "healthy";
  }

  const budgetStatus: BudgetStatus = {
    budget,
    periodStart,
    periodEnd,
    baseAmountUnits: budget.amountUnits,
    rolloverUnits,
    effectiveAmountUnits,
    rolloverStartedAt: new Date(epoch.startedAt),
    periodTimezone: "UTC",
    usedUnits,
    usedPercent,
    remainingUnits,
    burnRateUnitsPerDay,
    projectedEndOfPeriodUnits,
    projectedExceed,
    currentThreshold,
    alertsTriggered,
    status,
    lastUpdatedAt: now,
  };
  if (daysUntilExhausted !== undefined)
    budgetStatus.daysUntilExhausted = daysUntilExhausted;
  if (previousPeriodUnits !== undefined)
    budgetStatus.previousPeriodUnits = previousPeriodUnits;
  if (changePercent !== undefined) budgetStatus.changePercent = changePercent;
  return budgetStatus;
}

/** Get one consistent policy/usage snapshot, initializing legacy epochs once. */
export async function getBudgetStatus(
  budgetId: string,
): Promise<BudgetStatus | undefined> {
  return sqlite
    .transaction(() => {
      const budget = readBudget(budgetId);
      return budget ? readBudgetStatus(budget, new Date()) : undefined;
    })
    .immediate();
}

/**
 * Get status for all active budgets.
 */
export async function getAllBudgetStatuses(): Promise<BudgetStatus[]> {
  return sqlite
    .transaction(() => {
      const now = new Date();
      return db
        .select()
        .from(budgets)
        .where(eq(budgets.enabled, true))
        .all()
        .map(budgetFromRow)
        .filter((budget) => isBudgetActive(budget, now))
        .map((budget) => readBudgetStatus(budget, now));
    })
    .immediate();
}

// ============================================================================
// Budget Alerts
// ============================================================================

/**
 * Generate a unique alert ID.
 */
function generateAlertId(): string {
  const randomBytes = new Uint8Array(6);
  crypto.getRandomValues(randomBytes);
  const random = Array.from(randomBytes)
    .map((b) => b.toString(36).padStart(2, "0"))
    .join("")
    .slice(0, 8);
  return `balert_${Date.now()}_${random}`;
}

/**
 * Check budget and create alerts if thresholds crossed.
 */
export async function checkBudgetThresholds(
  budgetId: string,
): Promise<{ alertCreated: boolean; threshold?: number }> {
  return sqlite
    .transaction(() => {
      const now = new Date();
      const budget = readBudget(budgetId);
      if (!budget || !isBudgetActive(budget, now)) {
        return { alertCreated: false };
      }
      const status = readBudgetStatus(budget, now);

      const log = getLogger();

      // Find the highest threshold that was crossed but not yet alerted for this period
      for (const threshold of [...status.budget.alertThresholds].sort(
        (a, b) => b - a,
      )) {
        if (status.usedPercent < threshold) {
          continue;
        }

        // Check if we already alerted for this threshold in this period
        const alertCreated = db.transaction((tx) => {
          const existingAlert = tx
            .select()
            .from(budgetAlerts)
            .where(
              and(
                eq(budgetAlerts.budgetId, budgetId),
                eq(budgetAlerts.threshold, threshold),
                gte(budgetAlerts.periodStart, status.periodStart),
                lte(budgetAlerts.periodEnd, status.periodEnd),
              ),
            )
            .get();
          if (existingAlert) return false;
          tx.insert(budgetAlerts)
            .values({
              id: generateAlertId(),
              budgetId,
              threshold,
              usedPercent: status.usedPercent,
              usedUnits: status.usedUnits,
              budgetUnits: status.effectiveAmountUnits,
              periodStart: status.periodStart,
              periodEnd: status.periodEnd,
              acknowledged: false,
              createdAt: new Date(),
            })
            .run();
          return true;
        });

        if (alertCreated) {
          log.info({
            type: "budget:threshold_crossed",
            correlationId: getCorrelationId(),
            budgetId,
            budgetName: status.budget.name,
            threshold,
            usedPercent: status.usedPercent,
            usedUnits: status.usedUnits,
          });

          return { alertCreated: true, threshold };
        }
      }

      return { alertCreated: false };
    })
    .immediate();
}

/**
 * Get budget alerts.
 */
export async function getBudgetAlerts(filter?: {
  budgetId?: string;
  acknowledged?: boolean;
  since?: Date;
  limit?: number;
}): Promise<
  Array<{
    id: string;
    budgetId: string;
    threshold: number;
    usedPercent: number;
    usedUnits: number;
    budgetUnits: number;
    periodStart: Date;
    periodEnd: Date;
    acknowledged: boolean;
    acknowledgedBy?: string;
    acknowledgedAt?: Date;
    createdAt: Date;
  }>
> {
  const conditions = [];

  if (filter?.budgetId) {
    conditions.push(eq(budgetAlerts.budgetId, filter.budgetId));
  }
  if (filter?.acknowledged !== undefined) {
    conditions.push(eq(budgetAlerts.acknowledged, filter.acknowledged));
  }
  if (filter?.since) {
    conditions.push(gte(budgetAlerts.createdAt, filter.since));
  }

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;
  const limit = filter?.limit ?? 50;

  const rows = await db
    .select()
    .from(budgetAlerts)
    .where(whereClause)
    .orderBy(desc(budgetAlerts.createdAt))
    .limit(limit);

  return rows.map((row) => {
    const alert: {
      id: string;
      budgetId: string;
      threshold: number;
      usedPercent: number;
      usedUnits: number;
      budgetUnits: number;
      periodStart: Date;
      periodEnd: Date;
      acknowledged: boolean;
      acknowledgedBy?: string;
      acknowledgedAt?: Date;
      createdAt: Date;
    } = {
      id: row.id,
      budgetId: row.budgetId,
      threshold: row.threshold,
      usedPercent: row.usedPercent,
      usedUnits: row.usedUnits,
      budgetUnits: row.budgetUnits,
      periodStart: row.periodStart,
      periodEnd: row.periodEnd,
      acknowledged: row.acknowledged,
      createdAt: row.createdAt,
    };
    if (row.acknowledgedBy) alert.acknowledgedBy = row.acknowledgedBy;
    if (row.acknowledgedAt) alert.acknowledgedAt = row.acknowledgedAt;
    return alert;
  });
}

/**
 * Acknowledge a budget alert.
 */
export async function acknowledgeBudgetAlert(
  alertId: string,
  acknowledgedBy?: string,
): Promise<boolean> {
  // Check if alert exists first
  const existing = await db
    .select()
    .from(budgetAlerts)
    .where(eq(budgetAlerts.id, alertId))
    .limit(1);

  if (existing.length === 0) {
    return false;
  }

  const now = new Date();
  await db
    .update(budgetAlerts)
    .set({
      acknowledged: true,
      acknowledgedBy: acknowledgedBy ?? null,
      acknowledgedAt: now,
    })
    .where(eq(budgetAlerts.id, alertId));

  return true;
}

// ============================================================================
// Budget Enforcement
// ============================================================================

/**
 * Check if a cost operation should be blocked based on budget.
 */
export async function shouldBlockOperation(filter: {
  organizationId?: string;
  projectId?: string;
}): Promise<{
  blocked: boolean;
  reason?: string;
  budgetId?: string;
}> {
  return sqlite
    .transaction(() => {
      const now = new Date();
      const matchingBudgets = readApplicableBudgets(filter, now);

      for (const budget of matchingBudgets) {
        if (budget.actionOnExceed !== "block") {
          continue;
        }

        const status = readBudgetStatus(budgetFromRow(budget), now);
        if (status.usedUnits >= status.effectiveAmountUnits) {
          return {
            blocked: true,
            reason: `Budget "${budget.name}" exceeded (${status.usedPercent.toFixed(1)}% used)`,
            budgetId: budget.id,
          };
        }
      }

      return { blocked: false };
    })
    .immediate();
}

/**
 * Check if operations should be throttled based on budget.
 */
export async function shouldThrottleOperation(filter: {
  organizationId?: string;
  projectId?: string;
}): Promise<{
  throttle: boolean;
  delayMs?: number;
  reason?: string;
  budgetId?: string;
  limits?: Array<{ budgetId: string; delayMs: number }>;
}> {
  return sqlite
    .transaction(() => {
      const now = new Date();
      const matchingBudgets = readApplicableBudgets(filter, now);
      let strongest: {
        throttle: boolean;
        delayMs?: number;
        reason?: string;
        budgetId?: string;
      } = { throttle: false };
      const limits: Array<{ budgetId: string; delayMs: number }> = [];

      for (const budget of matchingBudgets) {
        if (budget.actionOnExceed !== "throttle") {
          continue;
        }

        const status = readBudgetStatus(budgetFromRow(budget), now);
        if (status.usedPercent >= 90) {
          // Progressive throttling: 1s at 90%, 5s at 95%, 30s at 100%
          let delayMs = 0;
          if (status.usedPercent >= 100) {
            delayMs = 30000;
          } else if (status.usedPercent >= 95) {
            delayMs = 5000;
          } else {
            delayMs = 1000;
          }
          limits.push({ budgetId: budget.id, delayMs });

          if (delayMs > (strongest.delayMs ?? 0)) {
            strongest = {
              throttle: true,
              delayMs,
              reason: `Budget "${budget.name}" at ${status.usedPercent.toFixed(1)}%`,
              budgetId: budget.id,
            };
          }
        }
      }

      return { ...strongest, ...(limits.length > 0 && { limits }) };
    })
    .immediate();
}

/** Global limits apply alongside scoped limits, but never across unrelated scopes. */
export async function getApplicableBudgets(filter: {
  organizationId?: string;
  projectId?: string;
}): Promise<Array<typeof budgets.$inferSelect>> {
  return readApplicableBudgets(filter, new Date());
}

function readApplicableBudgets(
  filter: {
    organizationId?: string;
    projectId?: string;
  },
  now: Date,
): Array<typeof budgets.$inferSelect> {
  return db
    .select()
    .from(budgets)
    .where(
      and(
        eq(budgets.enabled, true),
        lte(budgets.effectiveDate, now),
        or(isNull(budgets.expiresAt), gt(budgets.expiresAt, now)),
        filter.organizationId
          ? or(
              isNull(budgets.organizationId),
              eq(budgets.organizationId, filter.organizationId),
            )
          : isNull(budgets.organizationId),
        filter.projectId
          ? or(
              isNull(budgets.projectId),
              eq(budgets.projectId, filter.projectId),
            )
          : isNull(budgets.projectId),
      ),
    )
    .all();
}

// ============================================================================
// Testing Utilities
// ============================================================================

/**
 * Clear all budget data (for testing).
 */
export async function clearBudgetData(): Promise<void> {
  await db.delete(budgetAlerts);
  await db.delete(budgets);
  await db
    .delete(gatewayKvStore)
    .where(eq(gatewayKvStore.namespace, ROLLOVER_NAMESPACE));
}
