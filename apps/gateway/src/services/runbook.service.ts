/**
 * Agent Auto-Recovery and Runbooks Service (bd-hrs1t, bd-1f4kb, bd-3gbt7)
 *
 * Provides:
 * - Strict Runbook DSL with validation (conditions, actions, cooldowns, max actions per window)
 * - Safety rails: per-agent cooldowns, per-agent window caps, global window caps, and approval gates
 * - Rule evaluation with "explain" traces (why a runbook matched or was blocked)
 * - Policy testing sandbox on historical telemetry without side effects
 * - SQLite persistence (`agent_runbooks`, `agent_recovery_history`)
 */

import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { ulid } from "ulid";
import { z } from "zod";
import { sqlite } from "../db";
import { getCorrelationId } from "../middleware/correlation";
import { LifecycleState } from "../models/agent-state";
import type {
  AgentRecoveryOptions,
  AgentRecoveryProgress,
  AgentRecoveryResult,
} from "./agent";
import { routeAlert } from "./alert-channel.service";
import { createApprovalRequest, getApproval } from "./approval.service";
import { logger } from "./logger";

// ============================================================================
// Runbook DSL Schema (bd-1f4kb)
// ============================================================================

export const RunbookConditionSchema = z
  .object({
    stuckDurationSeconds: z.number().int().min(10).max(86_400).optional(),
    maxHealthScore: z.number().min(0).max(100).optional(),
    minErrorRatePercent: z.number().min(0).max(100).optional(),
    minErrorsPerMinute: z.number().min(0).max(1000).optional(),
    minContextUsagePercent: z.number().min(0).max(100).optional(),
    reservationConflictCount: z.number().int().min(1).max(1000).optional(),
  })
  .refine(
    (c) =>
      c.stuckDurationSeconds !== undefined ||
      c.maxHealthScore !== undefined ||
      c.minErrorRatePercent !== undefined ||
      c.minErrorsPerMinute !== undefined ||
      c.minContextUsagePercent !== undefined ||
      c.reservationConflictCount !== undefined,
    {
      message:
        "Runbook condition must specify at least one threshold predicate",
    },
  );

export const RunbookActionTypeSchema = z.enum([
  "interrupt",
  "restart",
  "pause",
  "downgrade_model",
  "notify",
]);

export const RunbookActionSchema = z
  .object({
    type: RunbookActionTypeSchema,
    targetModel: z.string().min(1).optional(),
    requireApproval: z.boolean().default(false),
    notifySeverity: z.enum(["info", "warning", "error", "critical"]).optional(),
  })
  .refine(
    (a) => a.type !== "downgrade_model" || Boolean(a.targetModel?.trim()),
    {
      message: "targetModel is required when action.type is 'downgrade_model'",
    },
  );

export const RunbookSafetyRailsSchema = z.object({
  cooldownSeconds: z.number().int().min(5).max(86_400).default(60),
  maxActionsPerWindow: z.number().int().min(1).max(20).default(3),
  windowSeconds: z.number().int().min(60).max(86_400).default(3600),
  globalMaxActionsPerWindow: z.number().int().min(1).max(200).default(20),
});

export const CreateRunbookSchema = z.object({
  name: z.string().min(1).max(120),
  workspaceId: z.string().min(1).optional(),
  enabled: z.boolean().default(true),
  condition: RunbookConditionSchema,
  action: RunbookActionSchema,
  safetyRails: RunbookSafetyRailsSchema.optional().transform((v) =>
    RunbookSafetyRailsSchema.parse(v ?? {}),
  ),
});

export type RunbookCondition = z.infer<typeof RunbookConditionSchema>;
export type RunbookActionType = z.infer<typeof RunbookActionTypeSchema>;
export type RunbookAction = z.infer<typeof RunbookActionSchema>;
export type RunbookSafetyRails = z.infer<typeof RunbookSafetyRailsSchema>;
export type CreateRunbookInput = z.input<typeof CreateRunbookSchema>;

export interface Runbook {
  id: string;
  name: string;
  workspaceId?: string;
  enabled: boolean;
  condition: RunbookCondition;
  action: RunbookAction;
  safetyRails: RunbookSafetyRails;
  createdAt: string;
  updatedAt: string;
}

export interface AgentRecoveryTelemetry {
  agentId: string;
  workspaceId?: string | undefined;
  stuckDurationSeconds?: number | undefined;
  healthScore?: number | undefined;
  errorRatePercent?: number | undefined;
  errorsPerMinute?: number | undefined;
  contextUsagePercent?: number | undefined;
  reservationConflictCount?: number | undefined;
  timestamp?: string | undefined;
}

export interface CriterionEvaluation {
  criterion: string;
  passed: boolean;
  actual: number | null;
  threshold: number;
}

export type SafetyRailBlockReason =
  | "cooldown"
  | "agent_window_cap"
  | "global_window_cap"
  | "approval_required"
  | "recovery_in_progress"
  | "recovery_unresolved";

export interface RunbookEvaluationExplain {
  runbookId: string;
  runbookName: string;
  agentId: string;
  matched: boolean;
  criteria: CriterionEvaluation[];
  blockedBySafetyRail?: SafetyRailBlockReason;
  action: RunbookAction;
}

export interface RecoveryHistoryEntry {
  id: string;
  agentId: string;
  runbookId: string;
  runbookName: string;
  action: RunbookActionType;
  status:
    | "running"
    | "executed"
    | "failed"
    | "interrupted"
    | "denied"
    | "blocked_safety_rail"
    | "pending_approval";
  blockReason?: SafetyRailBlockReason;
  reason: string;
  explain: RunbookEvaluationExplain;
  executedAt: string;
  executedAtMs: number;
  workspaceId?: string;
  subjectId?: string;
  runbookFingerprint?: string;
  approvalId?: string;
  actorId?: string;
  completedAt?: string;
  error?: string;
  result?: RecoveryActionResult;
  progressUpdatedAt?: string;
  resolution?: { resolvedAt: string; resolvedBy: string; reason: string };
  executor?: { id: string; pid: number; hostname: string };
}

export interface RecoveryActionResult extends AgentRecoveryResult {
  deliveryIds?: string[];
}

export class RunbookRecoveryError extends Error {
  constructor(
    public readonly code:
      | "RUNBOOK_NOT_FOUND"
      | "RUNBOOK_NOT_APPLICABLE"
      | "APPROVAL_INVALID"
      | "RECOVERY_NOT_FOUND"
      | "RECOVERY_NOT_INTERRUPTED"
      | "RECOVERY_PROGRESS_CONFLICT",
    message: string,
  ) {
    super(message);
    this.name = "RunbookRecoveryError";
  }
}

export interface SandboxSimulationResult {
  runbookId: string;
  totalSamples: number;
  matchedCount: number;
  wouldExecuteCount: number;
  blockedByCooldownCount: number;
  blockedByWindowCapCount: number;
  pendingApprovalCount: number;
  traces: RunbookEvaluationExplain[];
}

// ============================================================================
// Storage Setup
// ============================================================================

let tablesInitialized = false;
const recoveryExecutor = { id: ulid(), pid: process.pid, hostname: hostname() };
const activeRecoveryIds = new Set<string>();
const recoveryAdmissions = new Map<symbol, RecoveryHistoryEntry>();

interface RunbookRow {
  id: string;
  name: string;
  workspace_id: string | null;
  enabled: number;
  condition_json: string;
  action_json: string;
  safety_rails_json: string;
  created_at: string;
  updated_at: string;
}

interface RecoveryHistoryRow {
  id: string;
  agent_id: string;
  runbook_id: string;
  runbook_name: string;
  action: RunbookActionType;
  status: RecoveryHistoryEntry["status"];
  block_reason: SafetyRailBlockReason | null;
  reason: string;
  explain_json: string;
  executed_at: string;
  executed_at_ms: number;
  record_json: string | null;
}

function ensureRunbookTables(): void {
  if (tablesInitialized) return;
  // Persistence is an admission requirement. Never perform a recovery when
  // its policy, attempt, or safety counters cannot be durably recorded.
  sqlite.exec(`
      CREATE TABLE IF NOT EXISTS agent_runbooks (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        workspace_id TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        condition_json TEXT NOT NULL,
        action_json TEXT NOT NULL,
        safety_rails_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agent_recovery_history (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        runbook_id TEXT NOT NULL,
        runbook_name TEXT NOT NULL,
        action TEXT NOT NULL,
        status TEXT NOT NULL,
        block_reason TEXT,
        reason TEXT NOT NULL,
        explain_json TEXT NOT NULL,
        executed_at TEXT NOT NULL,
        executed_at_ms INTEGER NOT NULL,
        record_json TEXT
      );
      CREATE TABLE IF NOT EXISTS agent_recovery_subjects (
        agent_id TEXT PRIMARY KEY,
        subject_id TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_recovery_history_agent_time
        ON agent_recovery_history(agent_id, executed_at_ms DESC);
    `);
  const columns = sqlite
    .query("PRAGMA table_info(agent_recovery_history)")
    .all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "record_json")) {
    sqlite.exec(
      "ALTER TABLE agent_recovery_history ADD COLUMN record_json TEXT",
    );
  }
  tablesInitialized = true;
}

function mapRunbook(row: RunbookRow): Runbook {
  const parsed = CreateRunbookSchema.parse({
    name: row.name,
    ...(row.workspace_id !== null && { workspaceId: row.workspace_id }),
    enabled: row.enabled === 1,
    condition: JSON.parse(row.condition_json),
    action: JSON.parse(row.action_json),
    safetyRails: JSON.parse(row.safety_rails_json),
  });
  return {
    id: row.id,
    name: parsed.name,
    ...(parsed.workspaceId !== undefined && {
      workspaceId: parsed.workspaceId,
    }),
    enabled: parsed.enabled,
    condition: parsed.condition,
    action: parsed.action,
    safetyRails: parsed.safetyRails,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapRecovery(row: RecoveryHistoryRow): RecoveryHistoryEntry {
  const saved = row.record_json
    ? (JSON.parse(row.record_json) as RecoveryHistoryEntry)
    : undefined;
  return {
    ...saved,
    id: row.id,
    agentId: row.agent_id,
    runbookId: row.runbook_id,
    runbookName: row.runbook_name,
    action: row.action,
    status: row.status,
    ...(row.block_reason !== null && { blockReason: row.block_reason }),
    reason: row.reason,
    explain: JSON.parse(row.explain_json) as RunbookEvaluationExplain,
    executedAt: row.executed_at,
    executedAtMs: row.executed_at_ms,
  };
}

function persistRecovery(entry: RecoveryHistoryEntry): void {
  sqlite
    .query(`INSERT INTO agent_recovery_history
    (id, agent_id, runbook_id, runbook_name, action, status, block_reason, reason, explain_json, executed_at, executed_at_ms, record_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET status=excluded.status, block_reason=excluded.block_reason,
      reason=excluded.reason, explain_json=excluded.explain_json,
      executed_at=excluded.executed_at, executed_at_ms=excluded.executed_at_ms, record_json=excluded.record_json`)
    .run(
      entry.id,
      entry.agentId,
      entry.runbookId,
      entry.runbookName,
      entry.action,
      entry.status,
      entry.blockReason ?? null,
      entry.reason,
      JSON.stringify(entry.explain),
      entry.executedAt,
      entry.executedAtMs,
      JSON.stringify(entry),
    );
}

function readRecovery(id: string): RecoveryHistoryEntry | undefined {
  const row = sqlite
    .query("SELECT * FROM agent_recovery_history WHERE id = ?")
    .get(id) as RecoveryHistoryRow | null;
  return row ? mapRecovery(row) : undefined;
}

function runbookFingerprint(runbook: Runbook): string {
  return createHash("sha256").update(JSON.stringify(runbook)).digest("hex");
}

function recoverySubject(agentId: string): string {
  const row = sqlite
    .query("SELECT subject_id FROM agent_recovery_subjects WHERE agent_id = ?")
    .get(agentId) as { subject_id: string } | null;
  return row?.subject_id ?? agentId;
}

function readAdmissionHistory(nowMs: number): RecoveryHistoryEntry[] {
  const rows = sqlite
    .query(`SELECT * FROM agent_recovery_history
    WHERE executed_at_ms > ? OR status IN ('running', 'interrupted')
    ORDER BY executed_at_ms DESC, id DESC`)
    .all(nowMs - 86_400_000) as RecoveryHistoryRow[];
  return rows.map(mapRecovery);
}

/** An unfinished lifecycle attempt holds its entire source/replacement lineage. */
export function getAgentRecoveryAdmissionBlocker(
  agentId: string,
  admission?: symbol,
): RecoveryHistoryEntry | undefined {
  ensureRunbookTables();
  const subjectId = recoverySubject(agentId);
  const permitted = admission ? recoveryAdmissions.get(admission) : undefined;
  if (permitted) {
    if (!activeRecoveryIds.has(permitted.id)) progressConflict();
    ownedRecoveryAttempt(permitted);
  }
  // Unresolved attempts never age out or disappear behind the UI history limit.
  const rows = sqlite
    .query(`SELECT * FROM agent_recovery_history
    WHERE status IN ('running', 'interrupted') AND action != 'notify'
    ORDER BY executed_at_ms DESC, id DESC`)
    .all() as RecoveryHistoryRow[];
  for (const row of rows) {
    const entry = mapRecovery(row);
    if (entry.status === "interrupted" && entry.resolution) continue;
    if ((entry.subjectId ?? recoverySubject(entry.agentId)) !== subjectId)
      continue;
    // A private capability admits only this live attempt, never another receipt
    // on the same lineage. Public APIs cannot manufacture or retain the symbol.
    if (permitted?.id === entry.id) continue;
    return entry;
  }
  return undefined;
}

// ============================================================================
// CRUD Operations
// ============================================================================

export function createRunbook(input: CreateRunbookInput): Runbook {
  ensureRunbookTables();
  const parsed = CreateRunbookSchema.parse(input);
  const nowIso = new Date().toISOString();
  const runbook: Runbook = {
    id: `rb_${ulid()}`,
    name: parsed.name,
    ...(parsed.workspaceId !== undefined && {
      workspaceId: parsed.workspaceId,
    }),
    enabled: parsed.enabled,
    condition: parsed.condition,
    action: parsed.action,
    safetyRails: parsed.safetyRails,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  sqlite
    .query(
      `INSERT OR REPLACE INTO agent_runbooks
           (id, name, workspace_id, enabled, condition_json, action_json, safety_rails_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      runbook.id,
      runbook.name,
      runbook.workspaceId ?? null,
      runbook.enabled ? 1 : 0,
      JSON.stringify(runbook.condition),
      JSON.stringify(runbook.action),
      JSON.stringify(runbook.safetyRails),
      runbook.createdAt,
      runbook.updatedAt,
    );
  return runbook;
}

export function updateRunbook(
  id: string,
  input: {
    name?: string | undefined;
    workspaceId?: string | undefined;
    enabled?: boolean | undefined;
    condition?: CreateRunbookInput["condition"] | undefined;
    action?: CreateRunbookInput["action"] | undefined;
    safetyRails?: CreateRunbookInput["safetyRails"] | undefined;
  },
): Runbook | undefined {
  ensureRunbookTables();
  const existing = getRunbook(id);
  if (!existing) return undefined;

  const mergedInput: CreateRunbookInput = {
    name: input.name ?? existing.name,
    workspaceId:
      input.workspaceId !== undefined
        ? input.workspaceId
        : existing.workspaceId,
    enabled: input.enabled ?? existing.enabled,
    condition: input.condition ?? existing.condition,
    action: input.action ?? existing.action,
    safetyRails: input.safetyRails ?? existing.safetyRails,
  };

  const parsed = CreateRunbookSchema.parse(mergedInput);
  const updated: Runbook = {
    ...existing,
    name: parsed.name,
    ...(parsed.workspaceId !== undefined && {
      workspaceId: parsed.workspaceId,
    }),
    enabled: parsed.enabled,
    condition: parsed.condition,
    action: parsed.action,
    safetyRails: parsed.safetyRails,
    updatedAt: new Date().toISOString(),
  };

  sqlite
    .query(`UPDATE agent_runbooks SET name = ?, workspace_id = ?, enabled = ?,
    condition_json = ?, action_json = ?, safety_rails_json = ?, updated_at = ? WHERE id = ?`)
    .run(
      updated.name,
      updated.workspaceId ?? null,
      updated.enabled ? 1 : 0,
      JSON.stringify(updated.condition),
      JSON.stringify(updated.action),
      JSON.stringify(updated.safetyRails),
      updated.updatedAt,
      id,
    );
  return updated;
}

export function listRunbooks(workspaceId?: string): Runbook[] {
  ensureRunbookTables();
  const rows = (
    workspaceId === undefined
      ? sqlite
          .query("SELECT * FROM agent_runbooks ORDER BY created_at, id")
          .all()
      : sqlite
          .query(
            "SELECT * FROM agent_runbooks WHERE workspace_id IS NULL OR workspace_id = ? ORDER BY created_at, id",
          )
          .all(workspaceId)
  ) as RunbookRow[];
  return rows.map(mapRunbook);
}

export function getRunbook(id: string): Runbook | undefined {
  ensureRunbookTables();
  const row = sqlite
    .query("SELECT * FROM agent_runbooks WHERE id = ?")
    .get(id) as RunbookRow | null;
  return row ? mapRunbook(row) : undefined;
}

// ============================================================================
// Condition Evaluation & Explain View
// ============================================================================

export function evaluateRunbookCondition(
  runbook: Runbook,
  telemetry: AgentRecoveryTelemetry,
): RunbookEvaluationExplain {
  const criteria: CriterionEvaluation[] = [];
  const cond = runbook.condition;
  const addCriterion = (
    criterion: string,
    value: number | undefined,
    threshold: number | undefined,
    maximum = false,
  ) => {
    if (threshold === undefined) return;
    const actual = value !== undefined && Number.isFinite(value) ? value : null;
    criteria.push({
      criterion,
      passed:
        actual !== null &&
        (maximum ? actual <= threshold : actual >= threshold),
      actual,
      threshold,
    });
  };
  // Missing telemetry is unknown, never an invented healthy or zero value.
  addCriterion(
    "stuckDurationSeconds >=",
    telemetry.stuckDurationSeconds,
    cond.stuckDurationSeconds,
  );
  addCriterion(
    "healthScore <=",
    telemetry.healthScore,
    cond.maxHealthScore,
    true,
  );
  addCriterion(
    "errorRatePercent >=",
    telemetry.errorRatePercent,
    cond.minErrorRatePercent,
  );
  addCriterion(
    "errorsPerMinute >=",
    telemetry.errorsPerMinute,
    cond.minErrorsPerMinute,
  );
  addCriterion(
    "contextUsagePercent >=",
    telemetry.contextUsagePercent,
    cond.minContextUsagePercent,
  );
  addCriterion(
    "reservationConflictCount >=",
    telemetry.reservationConflictCount,
    cond.reservationConflictCount,
  );

  const matched =
    criteria.length > 0 && criteria.every((c) => c.passed === true);

  return {
    runbookId: runbook.id,
    runbookName: runbook.name,
    agentId: telemetry.agentId,
    matched,
    criteria,
    action: runbook.action,
  };
}

function checkSafetyRails(
  runbook: Runbook,
  agentId: string,
  history: RecoveryHistoryEntry[],
  nowMs: number,
  approved: boolean,
  subjectId = agentId,
): SafetyRailBlockReason | undefined {
  const rails = runbook.safetyRails;
  const cooldownCutoff = nowMs - rails.cooldownSeconds * 1000;
  const windowCutoff = nowMs - rails.windowSeconds * 1000;

  const sameSubject = (entry: RecoveryHistoryEntry) =>
    (entry.subjectId ?? entry.agentId) === subjectId;
  if (history.some((entry) => sameSubject(entry) && entry.status === "running"))
    return "recovery_in_progress";
  if (
    history.some(
      (entry) =>
        sameSubject(entry) &&
        entry.status === "interrupted" &&
        !entry.resolution,
    )
  )
    return "recovery_unresolved";
  // Failed and interrupted attempts can already have changed an external
  // process. Counting only successes would permit an unbounded retry loop.
  const executedHistory = history.filter((entry) =>
    ["running", "executed", "failed", "interrupted"].includes(entry.status),
  );

  // 1. Per-agent cooldown check for this runbook
  const recentForAgentAndRunbook = executedHistory.find(
    (h) =>
      sameSubject(h) &&
      h.runbookId === runbook.id &&
      h.executedAtMs > cooldownCutoff,
  );
  if (recentForAgentAndRunbook) {
    return "cooldown";
  }

  // 2. Per-agent maxActionsPerWindow check (prevents restart thrash loops)
  const agentWindowActions = executedHistory.filter(
    (h) => sameSubject(h) && h.executedAtMs > windowCutoff,
  );
  if (agentWindowActions.length >= rails.maxActionsPerWindow) {
    return "agent_window_cap";
  }

  // 3. Global maxActionsPerWindow cap across all agents
  const globalWindowActions = executedHistory.filter(
    (h) => h.executedAtMs > windowCutoff,
  );
  if (globalWindowActions.length >= rails.globalMaxActionsPerWindow) {
    return "global_window_cap";
  }

  // 4. High-risk action approval gate
  if (runbook.action.requireApproval && !approved) {
    return "approval_required";
  }

  return undefined;
}

// ============================================================================
// Recovery Execution & History
// ============================================================================

type RecoveryOptions = {
  runbookId?: string;
  approvalId?: string;
  actorId?: string;
  nowMs?: number;
  reason?: string;
  source?: "manual" | "automatic";
};

interface RecoveryRuntime {
  recoverAgent: (
    agentId: string,
    action: Exclude<RunbookActionType, "notify">,
    options: AgentRecoveryOptions,
  ) => Promise<RecoveryActionResult>;
  collectTelemetry: (agentId: string) => Promise<AgentRecoveryTelemetry>;
}

const productionRuntime: RecoveryRuntime = {
  recoverAgent: async (agentId, action, options) =>
    (await import("./agent")).recoverAgent(agentId, action, options),
  collectTelemetry: async (agentId) => {
    const [
      { getManagedAgent, getAgent },
      { getAgentHealthScoreService },
      { getAgentState },
      { getAgentErrorRatePerMinute },
      { getContextHealth },
    ] = await Promise.all([
      import("./agent"),
      import("./agent-health-score.service"),
      import("./agent-state-machine"),
      import("./agent-health-score.events"),
      import("./context-rotation"),
    ]);
    const agent = await getManagedAgent(agentId);
    const admission = await getAgent(agentId);
    const state = getAgentState(agentId);
    if (
      admission.state === "paused" ||
      (state &&
        [LifecycleState.TERMINATED, LifecycleState.TERMINATING].includes(
          state.currentState,
        ))
    ) {
      throw new RunbookRecoveryError(
        "RUNBOOK_NOT_APPLICABLE",
        "Paused or terminating agents require an explicit lifecycle action, not automatic recovery",
      );
    }
    const health = await getAgentHealthScoreService().getAgentScore(agentId, {
      forceRefresh: true,
    });
    const context = getContextHealth(agent);
    return {
      agentId,
      workspaceId: agent.config.workspaceId ?? agent.config.workingDirectory,
      // An idle agent or a long-running tool is not evidence of a hang.
      stuckDurationSeconds:
        agent.activityState === "stalled"
          ? Math.max(0, (Date.now() - agent.lastActivityAt.getTime()) / 1000)
          : 0,
      healthScore: health.score,
      errorsPerMinute: getAgentErrorRatePerMinute(agentId),
      // The runtime measures events/minute, not a percentage of requests.
      // Percentage conditions remain available for explicit sandbox traces.
      // Lifetime billing is not active context occupancy. An unsupported
      // driver leaves this predicate unknown, rather than reporting zero.
      ...(context.usagePercent !== null && {
        contextUsagePercent: context.usagePercent,
      }),
      reservationConflictCount: health.components.reservationConflicts,
      timestamp: new Date().toISOString(),
    };
  },
};

let recoveryRuntime = productionRuntime;

/** Server-owned telemetry for live requests. Synthetic samples belong in the sandbox. */
export async function collectAgentRecoveryTelemetry(
  agentId: string,
): Promise<AgentRecoveryTelemetry> {
  return recoveryRuntime.collectTelemetry(agentId);
}

function makeRecoveryEntry(
  runbook: Runbook,
  telemetry: AgentRecoveryTelemetry,
  explain: RunbookEvaluationExplain,
  options: RecoveryOptions,
): RecoveryHistoryEntry {
  const nowMs = options.nowMs ?? Date.now();
  return {
    id: `rec_${ulid()}`,
    agentId: telemetry.agentId,
    subjectId: recoverySubject(telemetry.agentId),
    runbookId: runbook.id,
    runbookName: runbook.name,
    runbookFingerprint: runbookFingerprint(runbook),
    action: runbook.action.type,
    status: "running",
    executor: { ...recoveryExecutor },
    reason:
      options.reason ??
      `Runbook '${runbook.name}' matched (${explain.criteria.map((c) => `${c.criterion} ${c.threshold}`).join(", ")})`,
    explain,
    executedAt: new Date(nowMs).toISOString(),
    executedAtMs: nowMs,
    ...(telemetry.workspaceId !== undefined && {
      workspaceId: telemetry.workspaceId,
    }),
    ...(options.actorId !== undefined && { actorId: options.actorId }),
  };
}

function findPendingApproval(
  runbook: Runbook,
  telemetry: AgentRecoveryTelemetry,
  source: RecoveryOptions["source"],
): RecoveryHistoryEntry | undefined {
  const rows = sqlite
    .query(`SELECT * FROM agent_recovery_history WHERE agent_id = ? AND runbook_id = ?
    AND status IN ('pending_approval', 'denied') ORDER BY executed_at_ms DESC, id DESC LIMIT 50`)
    .all(telemetry.agentId, runbook.id) as RecoveryHistoryRow[];
  const fingerprint = runbookFingerprint(runbook);
  return rows
    .map(mapRecovery)
    .find(
      (entry) =>
        entry.runbookFingerprint === fingerprint &&
        (entry.status === "pending_approval" || source === "automatic"),
    );
}

async function approvedRecovery(
  runbook: Runbook,
  telemetry: AgentRecoveryTelemetry,
  options: RecoveryOptions,
): Promise<{ entry?: RecoveryHistoryEntry; approved: boolean }> {
  let pending = findPendingApproval(runbook, telemetry, options.source);
  if (options.approvalId) {
    const approval = await getApproval(options.approvalId);
    const recoveryId = approval?.operation.details["recoveryId"];
    pending =
      typeof recoveryId === "string" ? readRecovery(recoveryId) : undefined;
    if (!pending || pending.approvalId !== options.approvalId) {
      throw new RunbookRecoveryError(
        "APPROVAL_INVALID",
        "Approval is not bound to a pending recovery",
      );
    }
  }
  if (!pending) return { approved: false };
  if (pending.status === "denied" && !options.approvalId)
    return { entry: pending, approved: false };
  if (!pending.approvalId) return { entry: pending, approved: false };
  const approval = await getApproval(pending.approvalId);
  if (
    !approval ||
    pending.status !== "pending_approval" ||
    pending.agentId !== telemetry.agentId ||
    pending.runbookId !== runbook.id ||
    pending.runbookFingerprint !== runbookFingerprint(runbook) ||
    approval.agentId !== telemetry.agentId ||
    approval.workspaceId !== (telemetry.workspaceId ?? "default") ||
    approval.operation.details["recoveryId"] !== pending.id ||
    approval.operation.details["runbookFingerprint"] !==
      pending.runbookFingerprint
  ) {
    throw new RunbookRecoveryError(
      "APPROVAL_INVALID",
      "Approval is stale, already consumed, or belongs to another agent or runbook version",
    );
  }
  if (
    approval.status === "denied" ||
    approval.status === "expired" ||
    approval.status === "cancelled" ||
    approval.expiresAt.getTime() <= Date.now()
  ) {
    pending.status = "denied";
    pending.error = `Approval ${approval.expiresAt.getTime() <= Date.now() ? "expired" : approval.status}`;
    pending.completedAt = new Date().toISOString();
    persistRecovery(pending);
    return { entry: pending, approved: false };
  }
  return { entry: pending, approved: approval.status === "approved" };
}

async function requestRecoveryApproval(
  entry: RecoveryHistoryEntry,
  runbook: Runbook,
): Promise<void> {
  try {
    const approval = await createApprovalRequest({
      agentId: entry.agentId,
      sessionId: entry.agentId,
      workspaceId: entry.workspaceId ?? "default",
      operation: {
        type: "execution",
        description: `Runbook '${runbook.name}': ${runbook.action.type} agent ${entry.agentId}`,
        details: {
          recoveryId: entry.id,
          runbookId: runbook.id,
          runbookFingerprint: entry.runbookFingerprint,
          action: runbook.action,
        },
      },
      rule: {
        id: `runbook:${runbook.id}`,
        name: runbook.name,
        description: "Explicit approval required before agent recovery",
        category: "execution",
        conditions: [],
        conditionLogic: "and",
        action: "approve",
        severity: "high",
        message: entry.reason,
        enabled: true,
      },
      correlationId: getCorrelationId(),
    });
    entry.approvalId = approval.id;
    persistRecovery(entry);
  } catch (error) {
    entry.status = "failed";
    entry.error = `Could not create recovery approval: ${error instanceof Error ? error.message : String(error)}`;
    entry.completedAt = new Date().toISOString();
    persistRecovery(entry);
  }
}

async function executeRecovery(
  entry: RecoveryHistoryEntry,
  runbook: Runbook,
  source: RecoveryOptions["source"],
): Promise<RecoveryActionResult> {
  if (runbook.action.type !== "notify") {
    const admission = Symbol("runbook recovery admission");
    recoveryAdmissions.set(admission, entry);
    try {
      return await recoveryRuntime.recoverAgent(
        entry.agentId,
        runbook.action.type,
        {
          ...(runbook.action.targetModel !== undefined && {
            targetModel: runbook.action.targetModel,
          }),
          ...(source === "automatic" && { respectPause: true }),
          recoveryAdmission: admission,
          onProgress: (progress) => persistRecoveryProgress(entry, progress),
        },
      );
    } finally {
      recoveryAdmissions.delete(admission);
    }
  }
  const deliveries = await routeAlert({
    id: entry.id,
    type: "agent_auto_recovery",
    title: `Agent requires attention: ${runbook.name}`,
    body: entry.reason,
    severity: runbook.action.notifySeverity ?? "warning",
    category: "agent",
    source: { type: "agent", id: entry.agentId },
    metadata: {
      agentId: entry.agentId,
      runbookId: runbook.id,
      action: runbook.action.type,
    },
    timestamp: entry.executedAt,
  });
  const delivered = deliveries.filter((delivery) => delivery.status === "sent");
  if (delivered.length === 0) {
    throw new Error(
      "Recovery notification was not delivered; configure an available matching alert channel",
    );
  }
  return {
    agentId: entry.agentId,
    deliveryIds: delivered.map((delivery) => delivery.id),
  };
}

export async function triggerAgentRecovery(
  telemetry: AgentRecoveryTelemetry,
  options: RecoveryOptions = {},
): Promise<{
  triggered: boolean;
  entries: RecoveryHistoryEntry[];
}> {
  ensureRunbookTables();
  recoverInterruptedRunbookRecoveries();
  const nowMs = options.nowMs ?? Date.now();
  if (!Number.isFinite(nowMs))
    throw new Error("Recovery timestamp must be finite");
  let targetRunbookId = options.runbookId;
  if (options.approvalId && !targetRunbookId) {
    const approval = await getApproval(options.approvalId);
    const id = approval?.operation.details["runbookId"];
    if (typeof id !== "string")
      throw new RunbookRecoveryError(
        "APPROVAL_INVALID",
        "Not a runbook recovery approval",
      );
    targetRunbookId = id;
  }
  const targetRunbook = targetRunbookId
    ? getRunbook(targetRunbookId)
    : undefined;
  if (targetRunbookId && !targetRunbook)
    throw new RunbookRecoveryError(
      "RUNBOOK_NOT_FOUND",
      `Runbook ${targetRunbookId} not found`,
    );
  if (
    targetRunbook &&
    (!targetRunbook.enabled ||
      (targetRunbook.workspaceId !== undefined &&
        targetRunbook.workspaceId !== telemetry.workspaceId))
  ) {
    throw new RunbookRecoveryError(
      "RUNBOOK_NOT_APPLICABLE",
      "Runbook is disabled or belongs to another workspace",
    );
  }
  const candidates = targetRunbook
    ? [targetRunbook]
    : listRunbooks(telemetry.workspaceId).filter(
        (r) =>
          r.enabled &&
          (r.workspaceId === undefined ||
            r.workspaceId === telemetry.workspaceId),
      );

  const entries: RecoveryHistoryEntry[] = [];

  for (const runbook of candidates) {
    const explain = evaluateRunbookCondition(runbook, telemetry);
    if (!explain.matched) {
      continue;
    }

    const approval: { entry?: RecoveryHistoryEntry; approved: boolean } =
      runbook.action.requireApproval || options.approvalId
        ? await approvedRecovery(runbook, telemetry, options)
        : { approved: true };
    if (approval.entry && !approval.approved) {
      entries.push(approval.entry);
      break;
    }
    let needsApproval = false;
    const entry = sqlite
      .transaction(() => {
        const current = getRunbook(runbook.id);
        if (
          !current ||
          runbookFingerprint(current) !== runbookFingerprint(runbook) ||
          !current.enabled
        ) {
          throw new RunbookRecoveryError(
            "RUNBOOK_NOT_APPLICABLE",
            "Runbook changed while recovery was being admitted",
          );
        }
        const prior = approval.entry
          ? readRecovery(approval.entry.id)
          : undefined;
        if (approval.entry && (!prior || prior.status !== "pending_approval")) {
          throw new RunbookRecoveryError(
            "APPROVAL_INVALID",
            "Recovery approval has already been consumed",
          );
        }
        const subjectId = recoverySubject(telemetry.agentId);
        const blockReason = checkSafetyRails(
          runbook,
          telemetry.agentId,
          readAdmissionHistory(nowMs),
          nowMs,
          approval.approved,
          subjectId,
        );
        if (blockReason === "approval_required") {
          const pending = findPendingApproval(
            runbook,
            telemetry,
            options.source,
          );
          if (pending) return pending;
        }
        // A temporarily blocked operation does not consume a valid approval.
        const admitted =
          prior && !blockReason
            ? prior
            : makeRecoveryEntry(runbook, telemetry, explain, {
                ...options,
                nowMs,
              });
        admitted.executedAt = new Date(nowMs).toISOString();
        admitted.executedAtMs = nowMs;
        admitted.subjectId = subjectId;
        admitted.explain = explain;
        if (blockReason) {
          admitted.blockReason = blockReason;
          admitted.explain.blockedBySafetyRail = blockReason;
          admitted.status =
            blockReason === "approval_required"
              ? "pending_approval"
              : "blocked_safety_rail";
          needsApproval = blockReason === "approval_required";
        } else {
          admitted.status = "running";
          admitted.executor = { ...recoveryExecutor };
          delete admitted.blockReason;
          delete admitted.explain.blockedBySafetyRail;
        }
        persistRecovery(admitted);
        return admitted;
      })
      .immediate();
    entries.push(entry);
    if (needsApproval) {
      activeRecoveryIds.add(entry.id);
      try {
        await requestRecoveryApproval(entry, runbook);
      } finally {
        activeRecoveryIds.delete(entry.id);
      }
      break;
    }
    if (entry.status !== "running") continue;

    let result: RecoveryActionResult;
    activeRecoveryIds.add(entry.id);
    try {
      result = await executeRecovery(entry, runbook, options.source);
      if (result.phase && result.phase !== "replacement_activated") {
        throw new RunbookRecoveryError(
          "RECOVERY_PROGRESS_CONFLICT",
          "Recovery returned before its replacement activation was confirmed",
        );
      }
    } catch (error) {
      entry.status = "failed";
      entry.error = error instanceof Error ? error.message : String(error);
      entry.completedAt = new Date().toISOString();
      if (error && typeof error === "object" && "recoveryResult" in error) {
        entry.result = error.recoveryResult as RecoveryActionResult;
      }
      // A checkpoint or reserved replacement is a partial recovery receipt,
      // including when the next progress write failed before spawn. Preserve
      // it and require review; a fresh attempt must not invent another owner.
      if (entry.result?.checkpointId || entry.result?.replacementAgentId)
        entry.status = "interrupted";
      persistOutcome(entry);
      logger.error(
        {
          recoveryId: entry.id,
          agentId: entry.agentId,
          error: entry.error,
          result: entry.result,
        },
        "Agent recovery failed",
      );
      break;
    } finally {
      activeRecoveryIds.delete(entry.id);
    }
    entry.status = "executed";
    entry.result = result;
    entry.completedAt = new Date().toISOString();
    // A database failure leaves the attempt 'running'; callers cannot silently
    // repeat an effect whose durable outcome is unknown.
    persistOutcome(entry);
    logger.info(
      {
        recoveryId: entry.id,
        agentId: entry.agentId,
        action: entry.action,
        result,
      },
      "Agent recovery completed",
    );
    // A restart can replace the subject. Do not apply another action using the
    // source agent's now-stale telemetry.
    break;
  }

  return {
    triggered: entries.some((e) => e.status === "executed"),
    entries,
  };
}

const recoveryPhases = [
  "checkpoint_persisted",
  "replacement_reserved",
  "replacement_verified",
  "source_retired",
  "replacement_activated",
] as const;

const recoveryResultSchema = z
  .object({
    agentId: z.string().min(1).max(500),
    replacementAgentId: z.string().min(1).max(500).optional(),
    checkpointId: z.string().min(1).max(500).optional(),
    phase: z.enum(recoveryPhases).optional(),
    deliveryIds: z.array(z.string().min(1).max(500)).max(1000).optional(),
  })
  .strict();

function progressConflict(): never {
  throw new RunbookRecoveryError(
    "RECOVERY_PROGRESS_CONFLICT",
    "The admitted recovery attempt, progress, or replacement lineage changed; no further lifecycle action is authorized",
  );
}

function ownedRecoveryAttempt(
  entry: RecoveryHistoryEntry,
): RecoveryHistoryEntry {
  const current = readRecovery(entry.id);
  if (
    !current ||
    current.status !== "running" ||
    current.resolution ||
    current.agentId !== entry.agentId ||
    current.runbookId !== entry.runbookId ||
    current.action !== entry.action ||
    current.workspaceId !== entry.workspaceId ||
    current.subjectId !== entry.subjectId ||
    current.executedAtMs !== entry.executedAtMs ||
    current.runbookFingerprint !== entry.runbookFingerprint ||
    current.executor?.id !== recoveryExecutor.id ||
    current.executor.id !== entry.executor?.id ||
    current.executor.pid !== entry.executor?.pid ||
    current.executor.hostname !== entry.executor?.hostname ||
    recoverySubject(entry.agentId) !== (entry.subjectId ?? entry.agentId)
  )
    progressConflict();
  return current;
}

function checkedRecoveryResult(
  value: unknown,
  agentId: string,
): RecoveryActionResult {
  const parsed = recoveryResultSchema.safeParse(value);
  if (
    !parsed.success ||
    parsed.data.agentId !== agentId ||
    parsed.data.replacementAgentId === agentId ||
    (parsed.data.phase &&
      (!parsed.data.checkpointId ||
        (parsed.data.phase !== "checkpoint_persisted" &&
          !parsed.data.replacementAgentId)))
  ) {
    progressConflict();
  }
  const result = parsed.data;
  return {
    agentId: result.agentId,
    ...(result.replacementAgentId !== undefined && {
      replacementAgentId: result.replacementAgentId,
    }),
    ...(result.checkpointId !== undefined && {
      checkpointId: result.checkpointId,
    }),
    ...(result.phase !== undefined && { phase: result.phase }),
    ...(result.deliveryIds !== undefined && {
      deliveryIds: result.deliveryIds,
    }),
  };
}

function persistRecoveryLineage(entry: RecoveryHistoryEntry): void {
  const replacementId = entry.result?.replacementAgentId;
  if (!replacementId) return;
  const subjectId = entry.subjectId ?? entry.agentId;
  const existing = sqlite
    .query("SELECT subject_id FROM agent_recovery_subjects WHERE agent_id = ?")
    .get(replacementId) as { subject_id: string } | null;
  if (existing && existing.subject_id !== subjectId) progressConflict();
  sqlite
    .query(
      "INSERT INTO agent_recovery_subjects (agent_id, subject_id) VALUES (?, ?) ON CONFLICT(agent_id) DO NOTHING",
    )
    .run(replacementId, subjectId);
}

/** Each receipt and reserved replacement lineage commit before the next effect. */
function persistRecoveryProgress(
  entry: RecoveryHistoryEntry,
  progress: AgentRecoveryProgress,
): void {
  if (!activeRecoveryIds.has(entry.id)) progressConflict();
  const result = checkedRecoveryResult(progress, entry.agentId);
  const updated = sqlite
    .transaction(() => {
      const current = ownedRecoveryAttempt(entry);
      const previous = current.result
        ? checkedRecoveryResult(current.result, entry.agentId)
        : undefined;
      const index = result.phase ? recoveryPhases.indexOf(result.phase) : -1;
      const previousIndex = previous?.phase
        ? recoveryPhases.indexOf(previous.phase)
        : -1;
      if (
        index !== previousIndex + 1 ||
        index < 0 ||
        (index === 0 && result.replacementAgentId !== undefined) ||
        (previous?.checkpointId &&
          previous.checkpointId !== result.checkpointId) ||
        (previous?.replacementAgentId &&
          previous.replacementAgentId !== result.replacementAgentId)
      ) {
        progressConflict();
      }
      const next = {
        ...current,
        result,
        progressUpdatedAt: new Date().toISOString(),
      };
      persistRecovery(next);
      persistRecoveryLineage(next);
      return next;
    })
    .immediate();
  // Do not advance memory if either the receipt or its lineage rolled back.
  entry.result = updated.result;
  entry.progressUpdatedAt = updated.progressUpdatedAt;
}

function persistOutcome(entry: RecoveryHistoryEntry): void {
  const updated = sqlite
    .transaction(() => {
      const current = ownedRecoveryAttempt(entry);
      const previous = current.result
        ? checkedRecoveryResult(current.result, entry.agentId)
        : undefined;
      const supplied = entry.result
        ? checkedRecoveryResult(entry.result, entry.agentId)
        : undefined;
      if (
        (previous?.checkpointId &&
          supplied?.checkpointId &&
          previous.checkpointId !== supplied.checkpointId) ||
        (previous?.replacementAgentId &&
          supplied?.replacementAgentId &&
          previous.replacementAgentId !== supplied.replacementAgentId)
      ) {
        progressConflict();
      }
      const result =
        previous || supplied
          ? ({ ...previous, ...supplied } as RecoveryActionResult)
          : undefined;
      if (
        result &&
        previous?.phase &&
        (!result.phase ||
          recoveryPhases.indexOf(result.phase) <
            recoveryPhases.indexOf(previous.phase))
      ) {
        result.phase = previous.phase;
      }
      const next = { ...current, ...entry, ...(result && { result }) };
      persistRecovery(next);
      persistRecoveryLineage(next);
      return next;
    })
    .immediate();
  if (updated.result) entry.result = updated.result;
}

export function getAgentRecoveryHistory(
  agentId: string,
  limit: number = 50,
): RecoveryHistoryEntry[] {
  ensureRunbookTables();
  const safeLimit = Number.isFinite(limit)
    ? Math.max(1, Math.min(1000, Math.floor(limit)))
    : 50;
  const rows = sqlite
    .query(
      "SELECT * FROM agent_recovery_history WHERE agent_id = ? ORDER BY executed_at_ms DESC, id DESC LIMIT ?",
    )
    .all(agentId, safeLimit) as RecoveryHistoryRow[];
  return rows.map(mapRecovery);
}

/**
 * Reconcile attempts whose local execution process is demonstrably gone.
 * Unknown or remote owners stay blocked. No mutation is replayed on startup.
 */
export function recoverInterruptedRunbookRecoveries(): number {
  ensureRunbookTables();
  let recovered = 0;
  sqlite
    .transaction(() => {
      const rows = sqlite
        .query(
          "SELECT * FROM agent_recovery_history WHERE status IN ('running', 'pending_approval')",
        )
        .all() as RecoveryHistoryRow[];
      for (const row of rows) {
        const entry = mapRecovery(row);
        if (activeRecoveryIds.has(entry.id)) continue;
        // Linked approvals survive their creating process and remain usable.
        if (entry.status === "pending_approval" && entry.approvalId) continue;
        if (entry.executor) {
          if (entry.executor.hostname !== recoveryExecutor.hostname) continue;
          // A container restart can reuse our PID. A different process nonce
          // at this exact PID cannot still own an in-flight operation.
          if (entry.executor.pid === recoveryExecutor.pid) {
            if (entry.executor.id === recoveryExecutor.id) continue;
          } else {
            try {
              process.kill(entry.executor.pid, 0);
              continue;
            } catch (error) {
              if (
                !(
                  error &&
                  typeof error === "object" &&
                  "code" in error &&
                  error.code === "ESRCH"
                )
              )
                continue;
            }
          }
        }
        if (entry.status === "pending_approval") {
          // Recovery cannot execute before an approval is linked and consumed.
          // Close an abandoned request so it cannot block new approvals forever.
          entry.status = "failed";
          entry.error =
            "The approval creator exited before linking an approval. No recovery action was executed; request a fresh approval.";
        } else {
          entry.status = "interrupted";
          entry.error =
            "The recovery executor exited before recording an outcome. Inspect the agent and checkpoint before acknowledging this attempt; it will not be replayed automatically.";
        }
        entry.completedAt = new Date().toISOString();
        persistRecovery(entry);
        recovered++;
      }
    })
    .immediate();
  return recovered;
}

/** Acknowledge an uncertain outcome after an operator has inspected its effects. */
export function acknowledgeInterruptedRecovery(
  id: string,
  actorId: string,
  reason: string,
): RecoveryHistoryEntry {
  ensureRunbookTables();
  if (!actorId.trim() || !reason.trim())
    throw new Error(
      "An operator identity and reconciliation reason are required",
    );
  return sqlite
    .transaction(() => {
      const entry = readRecovery(id);
      if (!entry)
        throw new RunbookRecoveryError(
          "RECOVERY_NOT_FOUND",
          `Recovery ${id} not found`,
        );
      if (entry.status !== "interrupted")
        throw new RunbookRecoveryError(
          "RECOVERY_NOT_INTERRUPTED",
          "Only an interrupted recovery can be acknowledged",
        );
      if (!entry.resolution) {
        entry.resolution = {
          resolvedAt: new Date().toISOString(),
          resolvedBy: actorId,
          reason,
        };
        persistRecovery(entry);
      }
      return entry;
    })
    .immediate();
}

/**
 * Policy Testing Sandbox (bd-hrs1t):
 * Simulates a runbook on historical telemetry traces without side effects or
 * mutating recoveryHistoryStore.
 */
export function simulateRunbookSandbox(
  runbook: Runbook,
  historicalSamples: AgentRecoveryTelemetry[],
): SandboxSimulationResult {
  const simulatedHistory: RecoveryHistoryEntry[] = [];
  const traces: RunbookEvaluationExplain[] = [];

  let matchedCount = 0;
  let wouldExecuteCount = 0;
  let blockedByCooldownCount = 0;
  let blockedByWindowCapCount = 0;
  let pendingApprovalCount = 0;

  let currentSimMs = Date.now();

  for (const sample of historicalSamples) {
    const sampleMs = sample.timestamp
      ? new Date(sample.timestamp).getTime()
      : currentSimMs;
    currentSimMs = sampleMs + 1000;

    const explain = evaluateRunbookCondition(runbook, sample);
    if (!explain.matched) {
      traces.push(explain);
      continue;
    }

    matchedCount++;
    const blockReason = checkSafetyRails(
      runbook,
      sample.agentId,
      simulatedHistory,
      sampleMs,
      false,
    );

    if (blockReason) {
      explain.blockedBySafetyRail = blockReason;
      if (blockReason === "cooldown") blockedByCooldownCount++;
      else if (
        blockReason === "agent_window_cap" ||
        blockReason === "global_window_cap"
      ) {
        blockedByWindowCapCount++;
      } else if (blockReason === "approval_required") {
        pendingApprovalCount++;
      }
    } else {
      wouldExecuteCount++;
      simulatedHistory.push({
        id: `sim_${simulatedHistory.length}`,
        agentId: sample.agentId,
        runbookId: runbook.id,
        runbookName: runbook.name,
        action: runbook.action.type,
        status: "executed",
        reason: "sandbox",
        explain,
        executedAt: new Date(sampleMs).toISOString(),
        executedAtMs: sampleMs,
      });
    }

    traces.push(explain);
  }

  return {
    runbookId: runbook.id,
    totalSamples: historicalSamples.length,
    matchedCount,
    wouldExecuteCount,
    blockedByCooldownCount,
    blockedByWindowCapCount,
    pendingApprovalCount,
    traces,
  };
}

export function setRunbookRuntimeForTesting(
  overrides?: Partial<RecoveryRuntime>,
): void {
  if (process.env["NODE_ENV"] !== "test" && process.env["BUN_TEST"] !== "1") {
    throw new Error("Runbook runtime overrides are only available in tests");
  }
  recoveryRuntime = { ...productionRuntime, ...overrides };
}

export function clearRunbooksForTesting(): void {
  if (process.env["NODE_ENV"] !== "test" && process.env["BUN_TEST"] !== "1") {
    throw new Error("Runbook clearing is only available in tests");
  }
  if (activeRecoveryIds.size > 0)
    throw new Error("Cannot clear runbooks while recovery is running");
  ensureRunbookTables();
  sqlite
    .transaction(() => {
      const rows = sqlite
        .query("SELECT * FROM agent_recovery_history")
        .all() as RecoveryHistoryRow[];
      for (const row of rows) {
        const approvalId = mapRecovery(row).approvalId;
        if (approvalId)
          sqlite
            .query("DELETE FROM approval_requests WHERE id = ?")
            .run(approvalId);
      }
      sqlite
        .query("DELETE FROM agent_recovery_history WHERE id LIKE 'rec_%'")
        .run();
      sqlite.query("DELETE FROM agent_runbooks WHERE id LIKE 'rb_%'").run();
      sqlite
        .query("DELETE FROM agent_recovery_subjects WHERE agent_id IS NOT NULL")
        .run();
    })
    .immediate();
  recoveryRuntime = productionRuntime;
}
