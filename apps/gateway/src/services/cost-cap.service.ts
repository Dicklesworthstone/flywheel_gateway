/**
 * Workspace Cost Caps and Auto-Throttle Service (bd-1weoa)
 *
 * Enforces soft and hard cost caps per workspace with automatic throttling
 * actions (notify, downgrade model, throttle rate, pause, queue), safety floor
 * for essential operations, temporary overrides, anomaly detection with
 * auto-suppression, and per-workspace audit/report export.
 */

import { and, eq, gte, lt, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { z } from "zod";
import { db } from "../db/connection";
import { costRecords } from "../db/schema";
import { routeAlert } from "./alert-channel.service";
import {
  kvClearNamespace,
  kvDelete,
  kvGetAll,
  kvSet,
} from "./kv-persistence.service";
import { ModelProviderSchema } from "./model-router.service";

// ============================================================================
// Schemas & Types
// ============================================================================

export const CostCapPeriodSchema = z.enum(["daily", "weekly", "monthly"]);
export const SoftCapActionSchema = z.enum(["notify", "downgrade", "throttle"]);
export const HardCapActionSchema = z.enum(["pause", "queue", "downgrade"]);

export const CostCapPolicySchema = z
  .object({
    workspaceId: z.string().min(1),
    period: CostCapPeriodSchema.default("daily"),
    softCapUsd: z.number().positive(),
    hardCapUsd: z.number().positive(),
    safetyFloorEssentialAgents: z.number().int().min(0).max(20).default(1),
    anomalySpikeMultiplier: z.number().min(1.1).max(100).default(2.5),
    baselineHourlyUsd: z.number().min(0).default(5),
    suppressKnownEventTypes: z.array(z.string()).default([]),
    downgradeModel: z
      .object({
        provider: ModelProviderSchema,
        model: z.string().min(1),
      })
      .optional(),
    actions: z.object({
      onSoftCap: SoftCapActionSchema.default("downgrade"),
      onHardCap: HardCapActionSchema.default("pause"),
    }),
  })
  .refine((data) => data.hardCapUsd >= data.softCapUsd, {
    message: "hardCapUsd must be greater than or equal to softCapUsd",
    path: ["hardCapUsd"],
  });

export const CostCapOverrideInputSchema = z.object({
  workspaceId: z.string().min(1),
  additionalBudgetUsd: z.number().positive(),
  expiresInMinutes: z.number().positive().max(10_080).default(60),
  reason: z.string().min(1).max(500),
  actor: z.string().min(1).default("admin"),
});

export type CostCapPolicy = z.infer<typeof CostCapPolicySchema> & {
  updatedAt: string;
};

export interface CostCapOverride {
  id: string;
  workspaceId: string;
  additionalBudgetUsd: number;
  expiresAtMs: number;
  expiresAt: string;
  reason: string;
  actor: string;
  createdAt: string;
}

export interface CostEnforcementAuditEntry {
  id: string;
  workspaceId: string;
  status:
    | "within_budget"
    | "soft_cap_exceeded"
    | "hard_cap_exceeded"
    | "overridden"
    | "safety_floor_allowed"
    | "anomaly_detected";
  action:
    | "allow"
    | "notify"
    | "downgrade"
    | "throttle"
    | "pause"
    | "queue"
    | "suppress_anomaly";
  currentSpendUsd: number;
  effectiveHardCapUsd: number;
  softCapUsd: number;
  allowed: boolean;
  downgradedTo?: { provider: string; model: string };
  reason: string;
  timestamp: string;
}

export interface WorkspaceCostEvaluation {
  workspaceId: string;
  allowed: boolean;
  status: CostEnforcementAuditEntry["status"];
  action: CostEnforcementAuditEntry["action"];
  currentSpendUsd: number;
  softCapUsd: number;
  hardCapUsd: number;
  effectiveHardCapUsd: number;
  downgradedTo?: { provider: string; model: string };
  reason: string;
  activeOverride?: CostCapOverride;
}

// ============================================================================
// State Stores
// ============================================================================

const policiesByWorkspace = new Map<string, CostCapPolicy>();
interface SpendBucket {
  dayStartMs: number;
  amountUnits: number;
}
// Manual/imported expenses supplement the authoritative agent cost records.
// Daily buckets permit policy changes without losing weekly/monthly totals.
const spendByWorkspace = new Map<string, SpendBucket[]>();
const overridesByWorkspace = new Map<string, CostCapOverride>();
const auditLogByWorkspace = new Map<string, CostEnforcementAuditEntry[]>();
let costCapsHydrated = false;

function hydrateCostCapsFromDb(): void {
  if (costCapsHydrated) return;
  for (const row of kvGetAll<CostCapPolicy>("cost_cap_policies", {
    required: true,
  })) {
    if (!policiesByWorkspace.has(row.key)) {
      policiesByWorkspace.set(row.key, row.value);
    }
  }
  for (const row of kvGetAll<SpendBucket[] | number>("cost_cap_spend", {
    required: true,
  })) {
    if (!spendByWorkspace.has(row.key)) {
      // Legacy totals have only a last-updated timestamp. Preserve that known
      // spend in its last recorded day rather than silently discarding it.
      spendByWorkspace.set(
        row.key,
        typeof row.value === "number"
          ? [
              {
                dayStartMs: getCostCapPeriod("daily", row.updatedAt).start,
                amountUnits: Math.round(row.value * 100_000),
              },
            ]
          : row.value,
      );
    }
  }
  for (const row of kvGetAll<CostCapOverride>("cost_cap_overrides", {
    required: true,
  })) {
    if (!overridesByWorkspace.has(row.key)) {
      overridesByWorkspace.set(row.key, row.value);
    }
  }
  for (const row of kvGetAll<CostEnforcementAuditEntry[]>("cost_cap_audit")) {
    if (!auditLogByWorkspace.has(row.key)) {
      auditLogByWorkspace.set(row.key, row.value);
    }
  }
  costCapsHydrated = true;
}

/** Cost-cap periods use UTC calendar boundaries, independent of server TZ. */
function getCostCapPeriod(
  period: CostCapPolicy["period"],
  nowMs: number,
): { start: number; end: number } {
  const start = new Date(nowMs);
  start.setUTCHours(0, 0, 0, 0);
  if (period === "weekly")
    start.setUTCDate(start.getUTCDate() - start.getUTCDay());
  if (period === "monthly") start.setUTCDate(1);
  const end = new Date(start);
  if (period === "monthly") end.setUTCMonth(end.getUTCMonth() + 1);
  else end.setUTCDate(end.getUTCDate() + (period === "weekly" ? 7 : 1));
  return { start: start.getTime(), end: end.getTime() };
}

function currentWorkspaceSpend(
  workspaceId: string,
  nowMs = Date.now(),
): number {
  const period = getCostCapPeriod(
    policiesByWorkspace.get(workspaceId)?.period ?? "daily",
    nowMs,
  );
  const manualUnits = (spendByWorkspace.get(workspaceId) ?? [])
    .filter(
      (bucket) =>
        bucket.dayStartMs >= period.start && bucket.dayStartMs < period.end,
    )
    .reduce((total, bucket) => total + bucket.amountUnits, 0);
  const recorded = db
    .select({
      total: sql<number>`coalesce(sum(${costRecords.totalCostUnits}), 0)`,
    })
    .from(costRecords)
    .where(
      and(
        eq(costRecords.projectId, workspaceId),
        gte(costRecords.timestamp, new Date(period.start)),
        lt(costRecords.timestamp, new Date(period.end)),
      ),
    )
    .get();
  return (manualUnits + Number(recorded?.total ?? 0)) / 100_000;
}

function appendAudit(entry: CostEnforcementAuditEntry): void {
  hydrateCostCapsFromDb();
  const list = auditLogByWorkspace.get(entry.workspaceId) ?? [];
  list.push(entry);
  auditLogByWorkspace.set(entry.workspaceId, list);
  kvSet("cost_cap_audit", entry.workspaceId, list);
}

// ============================================================================
// Policy & Override Management
// ============================================================================

export function upsertCostCapPolicy(
  input: z.input<typeof CostCapPolicySchema>,
): CostCapPolicy {
  hydrateCostCapsFromDb();
  const parsed = CostCapPolicySchema.parse(input);
  const policy: CostCapPolicy = {
    ...parsed,
    updatedAt: new Date().toISOString(),
  };
  kvSet("cost_cap_policies", policy.workspaceId, policy, { required: true });
  policiesByWorkspace.set(policy.workspaceId, policy);
  return policy;
}

export function listCostCapPolicies(): Array<
  CostCapPolicy & { currentSpendUsd: number }
> {
  hydrateCostCapsFromDb();
  return Array.from(policiesByWorkspace.values()).map((p) => ({
    ...p,
    currentSpendUsd: currentWorkspaceSpend(p.workspaceId),
  }));
}

export function getCostCapPolicy(
  workspaceId: string,
): CostCapPolicy | undefined {
  hydrateCostCapsFromDb();
  return policiesByWorkspace.get(workspaceId);
}

export function createCostCapOverride(
  input: z.input<typeof CostCapOverrideInputSchema>,
  nowMs: number = Date.now(),
): CostCapOverride {
  hydrateCostCapsFromDb();
  const parsed = CostCapOverrideInputSchema.parse(input);
  const expiresAtMs = nowMs + parsed.expiresInMinutes * 60_000;
  const override: CostCapOverride = {
    id: `cco_${ulid()}`,
    workspaceId: parsed.workspaceId,
    additionalBudgetUsd: parsed.additionalBudgetUsd,
    expiresAtMs,
    expiresAt: new Date(expiresAtMs).toISOString(),
    reason: parsed.reason,
    actor: parsed.actor,
    createdAt: new Date(nowMs).toISOString(),
  };
  kvSet("cost_cap_overrides", parsed.workspaceId, override, { required: true });
  overridesByWorkspace.set(parsed.workspaceId, override);

  const policy = policiesByWorkspace.get(parsed.workspaceId);
  const currentSpend = currentWorkspaceSpend(parsed.workspaceId, nowMs);
  appendAudit({
    id: `cea_${ulid()}`,
    workspaceId: parsed.workspaceId,
    status: "overridden",
    action: "allow",
    currentSpendUsd: currentSpend,
    softCapUsd: policy?.softCapUsd ?? 0,
    effectiveHardCapUsd:
      (policy?.hardCapUsd ?? 0) + override.additionalBudgetUsd,
    allowed: true,
    reason: `Override granted by ${override.actor}: +$${override.additionalBudgetUsd} (${override.reason})`,
    timestamp: override.createdAt,
  });

  return override;
}

function getActiveOverride(
  workspaceId: string,
  nowMs: number = Date.now(),
): CostCapOverride | undefined {
  hydrateCostCapsFromDb();
  const ov = overridesByWorkspace.get(workspaceId);
  if (!ov) return undefined;
  if (ov.expiresAtMs <= nowMs) {
    overridesByWorkspace.delete(workspaceId);
    kvDelete("cost_cap_overrides", workspaceId);
    return undefined;
  }
  return ov;
}

// ============================================================================
// Spend Recording, Anomaly Detection, and Enforcement Evaluation
// ============================================================================

export async function recordWorkspaceSpend(params: {
  workspaceId: string;
  amountUsd: number;
  eventType?: string | undefined;
  nowMs?: number | undefined;
}): Promise<{
  totalSpendUsd: number;
  anomalyDetected: boolean;
  anomalySuppressed: boolean;
}> {
  hydrateCostCapsFromDb();
  const nowMs = params.nowMs ?? Date.now();
  const amountUnits = Math.round(params.amountUsd * 100_000);
  if (
    !Number.isSafeInteger(amountUnits) ||
    amountUnits < 0 ||
    !Number.isFinite(new Date(nowMs).getTime())
  ) {
    throw new Error(
      "Spend must have a valid timestamp and non-negative finite amount",
    );
  }
  const dayStartMs = getCostCapPeriod("daily", nowMs).start;
  const buckets = structuredClone(
    spendByWorkspace.get(params.workspaceId) ?? [],
  );
  const bucket = buckets.find((item) => item.dayStartMs === dayStartMs);
  if (bucket) bucket.amountUnits += amountUnits;
  else buckets.push({ dayStartMs, amountUnits });
  if (bucket && !Number.isSafeInteger(bucket.amountUnits))
    throw new Error("Workspace spend exceeds safe accounting precision");
  kvSet("cost_cap_spend", params.workspaceId, buckets, { required: true });
  spendByWorkspace.set(params.workspaceId, buckets);
  const next = currentWorkspaceSpend(params.workspaceId, nowMs);

  const policy = policiesByWorkspace.get(params.workspaceId);
  let anomalyDetected = false;
  let anomalySuppressed = false;

  if (policy && policy.baselineHourlyUsd > 0) {
    const threshold = policy.baselineHourlyUsd * policy.anomalySpikeMultiplier;
    if (params.amountUsd >= threshold) {
      anomalyDetected = true;
      if (
        params.eventType &&
        policy.suppressKnownEventTypes.includes(params.eventType)
      ) {
        anomalySuppressed = true;
        appendAudit({
          id: `cea_${ulid()}`,
          workspaceId: params.workspaceId,
          status: "anomaly_detected",
          action: "suppress_anomaly",
          currentSpendUsd: next,
          softCapUsd: policy.softCapUsd,
          effectiveHardCapUsd: policy.hardCapUsd,
          allowed: true,
          reason: `Spend spike $${params.amountUsd} auto-suppressed for known event '${params.eventType}'`,
          timestamp: new Date(nowMs).toISOString(),
        });
      } else {
        appendAudit({
          id: `cea_${ulid()}`,
          workspaceId: params.workspaceId,
          status: "anomaly_detected",
          action: "notify",
          currentSpendUsd: next,
          softCapUsd: policy.softCapUsd,
          effectiveHardCapUsd: policy.hardCapUsd,
          allowed: true,
          reason: `Spend spike anomaly detected ($${params.amountUsd} >= threshold $${threshold})`,
          timestamp: new Date(nowMs).toISOString(),
        });
        await routeAlert({
          id: `anom_${ulid()}`,
          type: "budget_anomaly_spike",
          title: `Workspace Spend Anomaly (${params.workspaceId})`,
          body: `Single spend event of $${params.amountUsd} exceeded ${policy.anomalySpikeMultiplier}x baseline ($${threshold})`,
          severity: "warning",
          category: "cost",
          source: { type: "workspace", id: params.workspaceId },
          timestamp: new Date(nowMs).toISOString(),
        }).catch(() => {});
      }
    }
  }

  return {
    totalSpendUsd: next,
    anomalyDetected,
    anomalySuppressed,
  };
}

export async function evaluateWorkspaceCostCap(params: {
  workspaceId: string;
  isEssentialOperation?: boolean | undefined;
  activeEssentialAgents?: number | undefined;
  nowMs?: number | undefined;
}): Promise<WorkspaceCostEvaluation> {
  hydrateCostCapsFromDb();
  const nowMs = params.nowMs ?? Date.now();
  const policy = policiesByWorkspace.get(params.workspaceId);
  const currentSpendUsd = currentWorkspaceSpend(params.workspaceId, nowMs);

  if (!policy) {
    return {
      workspaceId: params.workspaceId,
      allowed: true,
      status: "within_budget",
      action: "allow",
      currentSpendUsd,
      softCapUsd: 0,
      hardCapUsd: 0,
      effectiveHardCapUsd: 0,
      reason: "No cost cap policy configured for workspace",
    };
  }

  const activeOverride = getActiveOverride(params.workspaceId, nowMs);
  const effectiveHardCapUsd =
    policy.hardCapUsd + (activeOverride?.additionalBudgetUsd ?? 0);
  const defaultDowngrade = policy.downgradeModel ?? {
    provider: "openai",
    model: "gpt-4.1-mini",
  };

  // Hard cap check
  if (currentSpendUsd >= effectiveHardCapUsd) {
    // Check safety floor for essential operations
    if (
      params.isEssentialOperation &&
      (params.activeEssentialAgents ?? 0) < policy.safetyFloorEssentialAgents
    ) {
      const evalResult: WorkspaceCostEvaluation = {
        workspaceId: params.workspaceId,
        allowed: true,
        status: "safety_floor_allowed",
        action: "downgrade",
        currentSpendUsd,
        softCapUsd: policy.softCapUsd,
        hardCapUsd: policy.hardCapUsd,
        effectiveHardCapUsd,
        downgradedTo: defaultDowngrade,
        reason: `Hard cap ($${effectiveHardCapUsd}) reached, but allowed via safety floor (${params.activeEssentialAgents ?? 0}/${policy.safetyFloorEssentialAgents} essential agents)`,
        ...(activeOverride && { activeOverride }),
      };
      appendAudit({
        id: `cea_${ulid()}`,
        ...evalResult,
        timestamp: new Date(nowMs).toISOString(),
      });
      return evalResult;
    }

    const hardAction = policy.actions.onHardCap;
    // Queueing defers execution; it must never authorize immediate work.
    const allowed = hardAction === "downgrade";
    const evalResult: WorkspaceCostEvaluation = {
      workspaceId: params.workspaceId,
      allowed,
      status: "hard_cap_exceeded",
      action: hardAction,
      currentSpendUsd,
      softCapUsd: policy.softCapUsd,
      hardCapUsd: policy.hardCapUsd,
      effectiveHardCapUsd,
      ...(hardAction === "downgrade" && { downgradedTo: defaultDowngrade }),
      reason: `Workspace spend ($${currentSpendUsd}) reached hard cap ($${effectiveHardCapUsd}); action=${hardAction}`,
      ...(activeOverride && { activeOverride }),
    };

    appendAudit({
      id: `cea_${ulid()}`,
      ...evalResult,
      timestamp: new Date(nowMs).toISOString(),
    });

    await routeAlert({
      id: `cap_hard_${ulid()}`,
      type: "workspace_hard_cap_exceeded",
      title: `Hard Cost Cap Exceeded (${params.workspaceId})`,
      body: evalResult.reason,
      severity: "critical",
      category: "cost",
      source: { type: "workspace", id: params.workspaceId },
      timestamp: new Date(nowMs).toISOString(),
    }).catch(() => {});

    return evalResult;
  }

  // Soft cap check
  if (currentSpendUsd >= policy.softCapUsd) {
    const softAction = policy.actions.onSoftCap;
    const status =
      activeOverride && currentSpendUsd >= policy.hardCapUsd
        ? "overridden"
        : "soft_cap_exceeded";

    const evalResult: WorkspaceCostEvaluation = {
      workspaceId: params.workspaceId,
      allowed: true,
      status,
      action: softAction,
      currentSpendUsd,
      softCapUsd: policy.softCapUsd,
      hardCapUsd: policy.hardCapUsd,
      effectiveHardCapUsd,
      ...(softAction === "downgrade" && { downgradedTo: defaultDowngrade }),
      reason: `Workspace spend ($${currentSpendUsd}) exceeded soft cap ($${policy.softCapUsd}); action=${softAction}`,
      ...(activeOverride && { activeOverride }),
    };

    appendAudit({
      id: `cea_${ulid()}`,
      ...evalResult,
      timestamp: new Date(nowMs).toISOString(),
    });

    return evalResult;
  }

  return {
    workspaceId: params.workspaceId,
    allowed: true,
    status: "within_budget",
    action: "allow",
    currentSpendUsd,
    softCapUsd: policy.softCapUsd,
    hardCapUsd: policy.hardCapUsd,
    effectiveHardCapUsd,
    reason: `Spend ($${currentSpendUsd}) is within soft cap ($${policy.softCapUsd})`,
    ...(activeOverride && { activeOverride }),
  };
}

export function exportWorkspaceCostCapReport(workspaceId: string): {
  workspaceId: string;
  generatedAt: string;
  policy: CostCapPolicy | null;
  currentSpendUsd: number;
  activeOverride: CostCapOverride | null;
  auditTrail: CostEnforcementAuditEntry[];
} {
  hydrateCostCapsFromDb();
  return {
    workspaceId,
    generatedAt: new Date().toISOString(),
    policy: policiesByWorkspace.get(workspaceId) ?? null,
    currentSpendUsd: currentWorkspaceSpend(workspaceId),
    activeOverride: getActiveOverride(workspaceId) ?? null,
    auditTrail: auditLogByWorkspace.get(workspaceId) ?? [],
  };
}

export function clearCostCapsForTesting(): void {
  policiesByWorkspace.clear();
  spendByWorkspace.clear();
  overridesByWorkspace.clear();
  auditLogByWorkspace.clear();
  kvClearNamespace("cost_cap_policies");
  kvClearNamespace("cost_cap_spend");
  kvClearNamespace("cost_cap_overrides");
  kvClearNamespace("cost_cap_audit");
  costCapsHydrated = true;
}

export function _evictCostCapsCacheForTesting(): void {
  policiesByWorkspace.clear();
  spendByWorkspace.clear();
  overridesByWorkspace.clear();
  auditLogByWorkspace.clear();
  costCapsHydrated = false;
}
