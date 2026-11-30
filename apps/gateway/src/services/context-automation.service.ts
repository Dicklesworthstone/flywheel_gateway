import type { Database } from "bun:sqlite";
import { monotonicFactory } from "ulid";
import { z } from "zod";
import { sqlite } from "../db";
import type { MessageType } from "../ws/messages";
import { logger } from "./logger";
import { getMaintenanceState } from "./maintenance.service";

const POLL_INTERVAL_MS = 10_000;
const PREPARATION_REFRESH_MS = 60_000;
const SAMPLE_LIMIT = 200;
const PROCESS_OWNER_ID = crypto.randomUUID();
const activeAttempts = new Set<string>();
const nextId = monotonicFactory();

const ThresholdsSchema = z
  .object({
    warning: z.number().min(1).max(99),
    critical: z.number().min(1).max(99),
    emergency: z.number().min(1).max(100),
  })
  .strict()
  .refine(
    (value) =>
      value.warning < value.critical && value.critical < value.emergency,
    {
      message: "Context thresholds must satisfy warning < critical < emergency",
    },
  );

const PolicyConfigSchema = z
  .object({
    thresholds: ThresholdsSchema,
    targetReduction: z.number().min(0.05).max(0.8),
    cooldownMs: z.number().int().min(1_000).max(86_400_000),
    maxActionsPerHour: z.number().int().min(1).max(100),
    strategy: z.enum([
      "summarize_and_continue",
      "fresh_start",
      "checkpoint_and_restart",
      "graceful_handoff",
    ]),
    summarizationPrompt: z.string().max(10_000).optional(),
  })
  .strict();

export const ContextAutomationPolicyUpdateSchema = z
  .object({
    enabled: z.boolean().optional(),
    expectedRevision: z.number().int().nonnegative().optional(),
    thresholds: z
      .object({
        warning: z.number().min(1).max(99).optional(),
        critical: z.number().min(1).max(99).optional(),
        emergency: z.number().min(1).max(100).optional(),
      })
      .strict()
      .optional(),
    targetReduction: z.number().min(0.05).max(0.8).optional(),
    cooldownMs: z.number().int().min(1_000).max(86_400_000).optional(),
    maxActionsPerHour: z.number().int().min(1).max(100).optional(),
    strategy: PolicyConfigSchema.shape.strategy.optional(),
    summarizationPrompt: z.string().max(10_000).optional(),
  })
  .strict();

export type ContextAutomationPolicyUpdate = z.infer<
  typeof ContextAutomationPolicyUpdateSchema
>;
export interface ContextAutomationPolicy
  extends z.infer<typeof PolicyConfigSchema> {
  agentId: string;
  subjectId: string;
  enabled: boolean;
  revision: number;
  updatedAt: string;
}
export type ContextAutomationLevel =
  | "unknown"
  | "healthy"
  | "warning"
  | "critical"
  | "emergency";
export interface ContextAutomationCapabilities {
  prepare: boolean;
  compact: boolean;
  rotate: boolean;
  reason: string | null;
}
export interface ContextAutomationObservation {
  state: string;
  currentTokens: number | null;
  maxTokens: number;
  usagePercent: number | null;
  usageKnown: boolean;
  tokenEstimate: boolean;
  capabilities: ContextAutomationCapabilities;
  reason?: string;
}
export interface ContextAutomationSample {
  id: string;
  agentId: string;
  timestamp: string;
  currentTokens: number | null;
  tokens: number | null;
  delta: number | null;
  maxTokens: number;
  usagePercent: number | null;
  usageKnown: boolean;
  tokenEstimate: boolean;
  level: ContextAutomationLevel;
  state: string;
  event: "sample";
}
/** Display-safe metadata only; driver snapshots and prepared history stay private. */
export interface ContextAutomationPreparation {
  preparationId: string;
  agentId: string;
  preparedAt: string;
  sourceFingerprint: string;
  beforeTokens: number;
  afterTokens: number;
  reduction: number;
  reductionPercent: number;
  tokenEstimate: true;
  method: "extractive";
  compacted: boolean;
  targetMet: boolean;
}
export interface ContextAutomationResult {
  changed: boolean;
  beforeTokens: number;
  afterTokens: number;
  reduction: number;
  reductionPercent: number;
  tokenEstimate: true;
  method: "extractive";
  targetMet: boolean;
  sourceFingerprint?: string;
  preparedReused?: boolean;
  agentId?: string;
  checkpointId?: string;
  safetyCheckpointId?: string;
  replacementAgentId?: string;
  uncertain?: boolean;
  replacementRetained?: boolean;
}
export interface ContextAutomationAttempt {
  id: string;
  agentId: string;
  subjectId: string;
  policyRevision: number;
  action: "prepare" | "compact" | "rotate";
  status:
    | "running"
    | "prepared"
    | "applied"
    | "no_change"
    | "deferred"
    | "failed"
    | "interrupted";
  startedAt: string;
  completedAt: string | null;
  reason: string | null;
  acknowledgedAt: string | null;
  acknowledgedBy: string | null;
  observedTokens?: number | null;
  /** Revision of a disabled placeholder created before replacement activation. */
  replacementPolicyRevision?: number;
  preparation?: ContextAutomationPreparation;
  result?: Partial<ContextAutomationResult>;
}
export interface ContextAutomationStatus {
  agentId: string;
  policy: ContextAutomationPolicy;
  state:
    | "disabled"
    | ContextAutomationLevel
    | "prepared"
    | "running"
    | "deferred"
    | "needs_review";
  reason: string | null;
  lastSample: ContextAutomationSample | null;
  lastAttempt: ContextAutomationAttempt | null;
  prepared: ContextAutomationPreparation | null;
  nextEligibleAt: string | null;
  capabilities: ContextAutomationCapabilities;
}

export class ContextAutomationError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: 400 | 404 | 409 = 409,
  ) {
    super(message);
    this.name = "ContextAutomationError";
  }
}

export interface ContextAutomationRuntime {
  observe(agentId: string): Promise<ContextAutomationObservation>;
  prepare(
    agentId: string,
    options: { targetReduction: number; canProceed: () => boolean },
  ): Promise<ContextAutomationPreparation>;
  compact(
    agentId: string,
    options: {
      targetReduction: number;
      respectPause: true;
      preparationId?: string;
      canProceed: () => boolean;
    },
  ): Promise<unknown>;
  rotate(
    agentId: string,
    options: {
      targetReduction: number;
      respectPause: true;
      preparationId?: string;
      canProceed: () => boolean;
      onReplacementCreated?: (progress: unknown) => void;
    },
  ): Promise<unknown>;
  maintenanceMode(): string;
  publish?(
    agentId: string,
    event: MessageType,
    data: Record<string, unknown>,
  ): void;
}

const productionRuntime: ContextAutomationRuntime = {
  observe: async (agentId) => {
    const agentService = await import("./agent");
    const managed = await agentService.getManagedAgent(agentId);
    const admission = await agentService.getAgent(agentId);
    const driver = agentService.getAgentDriver(agentId);
    const checkpoint =
      driver.getCapabilities().checkpoint &&
      Boolean(
        driver.captureCheckpointState ||
          (driver.createCheckpoint && driver.getCheckpoint),
      );
    const canApply = checkpoint && Boolean(driver.applyCheckpoint);
    const rotationBlocker =
      agentService.getAgentContextRotationBlocker(agentId);
    const health = (await import("./context-rotation")).getContextHealth(
      managed,
    );
    return {
      state: admission.state,
      currentTokens: health.currentTokens,
      maxTokens: health.maxTokens,
      usagePercent: health.usagePercent,
      usageKnown: health.usageKnown,
      tokenEstimate: health.tokenEstimate,
      capabilities: {
        prepare: canApply,
        compact: canApply,
        rotate: canApply && !rotationBlocker,
        reason: !canApply
          ? "The owning driver cannot import a verified conversation checkpoint"
          : rotationBlocker
            ? "Context rotation waits for active consumer: " + rotationBlocker
            : null,
      },
    };
  },
  prepare: async (agentId, options) => {
    const prepared = await (await import("./agent")).prepareAgentContext(
      agentId,
      options,
    );
    if (prepared.method !== "extractive")
      throw new Error(
        "Automatic context preparation requires extractive reduction",
      );
    return {
      preparationId: prepared.preparationId,
      agentId: prepared.agentId,
      preparedAt: prepared.preparedAt,
      sourceFingerprint: prepared.sourceFingerprint,
      beforeTokens: prepared.beforeTokens,
      afterTokens: prepared.afterTokens,
      reduction: prepared.reduction,
      reductionPercent: prepared.reductionPercent,
      tokenEstimate: true,
      method: "extractive",
      compacted: prepared.compacted,
      targetMet: prepared.targetMet,
    };
  },
  compact: async (agentId, options) =>
    (await import("./agent")).compactAgentContext(agentId, options),
  rotate: async (agentId, options) =>
    (await import("./agent")).rotateAgentContext(agentId, options),
  maintenanceMode: () => getMaintenanceState().mode,
  publish: (agentId, event, data) => {
    void import("../ws/hub")
      .then(({ getHub }) => {
        getHub().publish({ type: "session:health", id: agentId }, event, data);
        getHub().publish({ type: "system:context" }, event, data);
      })
      .catch((error) =>
        logger.warn(
          { error, agentId },
          "Could not publish automatic context event",
        ),
      );
  },
};

interface PolicyRow {
  agent_id: string;
  subject_id: string;
  enabled: number;
  revision: number;
  config_json: string;
  updated_at: string;
}
interface AttemptRow {
  id: string;
  agent_id: string;
  subject_id: string;
  action: ContextAutomationAttempt["action"];
  status: ContextAutomationAttempt["status"];
  error: string | null;
  started_at: string;
  started_at_ms: number;
  completed_at: string | null;
  acknowledged_at: string | null;
  acknowledged_by: string | null;
  owner_id: string;
  owner_pid: number;
  policy_revision: number;
  record_json: string;
}

function defaultPolicy(agentId: string): ContextAutomationPolicy {
  return {
    agentId,
    subjectId: agentId,
    enabled: false,
    revision: 0,
    thresholds: { warning: 75, critical: 85, emergency: 95 },
    targetReduction: 0.3,
    cooldownMs: 300_000,
    maxActionsPerHour: 3,
    strategy: "checkpoint_and_restart",
    updatedAt: new Date(0).toISOString(),
  };
}
function policyConfig(
  policy: ContextAutomationPolicy,
): z.infer<typeof PolicyConfigSchema> {
  return {
    thresholds: policy.thresholds,
    targetReduction: policy.targetReduction,
    cooldownMs: policy.cooldownMs,
    maxActionsPerHour: policy.maxActionsPerHour,
    strategy: policy.strategy,
    ...(policy.summarizationPrompt !== undefined && {
      summarizationPrompt: policy.summarizationPrompt,
    }),
  };
}
function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(
    0,
    2000,
  );
}
function codeOf(error: unknown): string | undefined {
  return error &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : undefined;
}
const DEFERRED_CODES = new Set([
  "AGENT_NOT_FOUND",
  "AGENT_BUSY",
  "AGENT_PAUSED",
  "AGENT_RECOVERY_BUSY",
  "CONTEXT_COMPACTION_BUSY",
  "CONTEXT_MAINTENANCE_CANCELLED",
  "CONTEXT_MAINTENANCE_CONFLICT",
  "CONTEXT_USAGE_UNKNOWN",
  "CONTEXT_ROTATION_IN_USE",
  "CONTEXT_COMPACTION_UNSUPPORTED",
  "CONTEXT_ROTATION_UNSUPPORTED",
]);
function receipt(raw: unknown): Partial<ContextAutomationResult> {
  if (!raw || typeof raw !== "object") return {};
  const value = raw as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const key of [
    "agentId",
    "checkpointId",
    "safetyCheckpointId",
    "replacementAgentId",
    "sourceFingerprint",
  ]) {
    if (typeof value[key] === "string") result[key] = value[key];
  }
  for (const key of [
    "beforeTokens",
    "afterTokens",
    "reduction",
    "reductionPercent",
  ]) {
    if (typeof value[key] === "number" && Number.isFinite(value[key]))
      result[key] = value[key];
  }
  for (const key of [
    "targetMet",
    "preparedReused",
    "uncertain",
    "replacementRetained",
  ]) {
    if (typeof value[key] === "boolean") result[key] = value[key];
  }
  if (typeof value["changed"] === "boolean")
    result["changed"] = value["changed"];
  else if (typeof value["compacted"] === "boolean")
    result["changed"] = value["compacted"];
  if (value["tokenEstimate"] === true) result["tokenEstimate"] = true;
  if (value["method"] === "extractive") result["method"] = "extractive";
  return result as Partial<ContextAutomationResult>;
}

export class ContextAutomationService {
  private initialized = false;
  private running = false;
  private generation = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private sweep: Promise<void> | undefined;
  private readonly runtime: ContextAutomationRuntime;
  private readonly now: () => number;
  private readonly owner: { id: string; pid: number };

  constructor(
    private readonly options: {
      database: Database;
      runtime?: ContextAutomationRuntime;
      now?: () => number;
      owner?: { id: string; pid: number };
      isOwnerAlive?: (owner: { id: string; pid: number }) => boolean;
      pollIntervalMs?: number;
    },
  ) {
    this.runtime = options.runtime ?? productionRuntime;
    this.now = options.now ?? Date.now;
    this.owner = options.owner ?? { id: PROCESS_OWNER_ID, pid: process.pid };
  }

  private ensure(): void {
    if (this.initialized) return;
    this.options.database.exec(`
      CREATE TABLE IF NOT EXISTS agent_context_policies (
        agent_id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, enabled INTEGER NOT NULL,
        revision INTEGER NOT NULL, config_json TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agent_context_attempts (
        id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, subject_id TEXT NOT NULL,
        action TEXT NOT NULL, status TEXT NOT NULL, error TEXT,
        started_at TEXT NOT NULL, started_at_ms INTEGER NOT NULL, completed_at TEXT,
        acknowledged_at TEXT, acknowledged_by TEXT,
        owner_id TEXT NOT NULL, owner_pid INTEGER NOT NULL,
        policy_revision INTEGER NOT NULL, record_json TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_context_active_subject
        ON agent_context_attempts(subject_id) WHERE status = 'running';
      CREATE INDEX IF NOT EXISTS idx_context_subject_time
        ON agent_context_attempts(subject_id, started_at_ms DESC);
      CREATE TABLE IF NOT EXISTS agent_context_samples (
        id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, observed_at_ms INTEGER NOT NULL,
        sample_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_context_samples_agent_time
        ON agent_context_samples(agent_id, observed_at_ms DESC);
    `);
    this.initialized = true;
  }

  getPolicy(agentId: string): ContextAutomationPolicy {
    this.ensure();
    const row = this.options.database
      .query("SELECT * FROM agent_context_policies WHERE agent_id = ?")
      .get(agentId) as PolicyRow | null;
    if (!row) return defaultPolicy(agentId);
    return {
      ...PolicyConfigSchema.parse(JSON.parse(row.config_json)),
      agentId: row.agent_id,
      subjectId: row.subject_id,
      enabled: row.enabled === 1,
      revision: row.revision,
      updatedAt: row.updated_at,
    };
  }

  updatePolicy(
    agentId: string,
    input: ContextAutomationPolicyUpdate,
  ): ContextAutomationPolicy {
    this.ensure();
    const parsed = ContextAutomationPolicyUpdateSchema.safeParse(input);
    if (!parsed.success)
      throw new ContextAutomationError(
        "CONTEXT_POLICY_INVALID",
        parsed.error.message,
        400,
      );
    return this.options.database
      .transaction(() => {
        const current = this.getPolicy(agentId);
        if (
          parsed.data.expectedRevision !== undefined &&
          parsed.data.expectedRevision !== current.revision
        ) {
          throw new ContextAutomationError(
            "CONTEXT_POLICY_CONFLICT",
            "Context policy changed; reload it before updating",
          );
        }
        const {
          expectedRevision: _expected,
          enabled,
          thresholds,
          ...patch
        } = parsed.data;
        const config = PolicyConfigSchema.safeParse({
          ...policyConfig(current),
          ...patch,
          thresholds: { ...current.thresholds, ...thresholds },
        });
        if (!config.success)
          throw new ContextAutomationError(
            "CONTEXT_POLICY_INVALID",
            config.error.message,
            400,
          );
        const next: ContextAutomationPolicy = {
          ...current,
          ...config.data,
          enabled: enabled ?? current.enabled,
          revision: current.revision + 1,
          updatedAt: new Date(this.now()).toISOString(),
        };
        this.writePolicy(next);
        return next;
      })
      .immediate();
  }

  private writePolicy(policy: ContextAutomationPolicy): void {
    this.options.database
      .query(`INSERT INTO agent_context_policies
      (agent_id, subject_id, enabled, revision, config_json, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(agent_id) DO UPDATE SET subject_id=excluded.subject_id, enabled=excluded.enabled,
        revision=excluded.revision, config_json=excluded.config_json, updated_at=excluded.updated_at`)
      .run(
        policy.agentId,
        policy.subjectId,
        policy.enabled ? 1 : 0,
        policy.revision,
        JSON.stringify(policyConfig(policy)),
        policy.updatedAt,
      );
  }

  /**
   * Bind the replacement before it can be activated. Existing operator choices
   * stay intact, but they cannot erase the source's limits or unresolved history.
   * The caller wraps this and the progress receipt in one SQLite transaction.
   */
  private joinReplacement(
    source: ContextAutomationPolicy,
    replacementId: string,
  ): { policy: ContextAutomationPolicy; created: boolean } {
    const existing = this.getPolicy(replacementId);
    const now = new Date(this.now()).toISOString();
    if (existing.revision === 0) {
      const policy = {
        ...existing,
        subjectId: source.subjectId,
        revision: 1,
        updatedAt: now,
      };
      this.writePolicy(policy);
      return { policy, created: true };
    }
    if (existing.subjectId === source.subjectId)
      return { policy: existing, created: false };
    if (existing.subjectId !== replacementId) {
      throw new ContextAutomationError(
        "CONTEXT_LINEAGE_CONFLICT",
        "Replacement already belongs to a different recovery lineage",
      );
    }
    // A generated replacement normally has no prior attempts. Preserve any
    // already recorded observations of its policy rather than resetting limits.
    // The unique running-subject index rejects an incompatible active operation.
    this.options.database
      .query(
        "UPDATE agent_context_attempts SET subject_id=? WHERE subject_id=?",
      )
      .run(source.subjectId, existing.subjectId);
    this.options.database
      .query(`UPDATE agent_context_policies SET subject_id=?,
      revision=revision+1,updated_at=? WHERE subject_id=?`)
      .run(source.subjectId, now, existing.subjectId);
    return { policy: this.getPolicy(replacementId), created: false };
  }

  private recordReplacement(
    policy: ContextAutomationPolicy,
    attempt: ContextAutomationAttempt,
    progress: unknown,
  ): void {
    const next = receipt(progress);
    const validId = (id: unknown): id is string =>
      typeof id === "string" && /^[A-Za-z0-9_.:-]{1,200}$/.test(id);
    if (
      next.agentId !== attempt.agentId ||
      !validId(next.replacementAgentId) ||
      next.replacementAgentId === attempt.agentId ||
      !validId(next.checkpointId) ||
      next.changed !== false ||
      (next.safetyCheckpointId !== undefined &&
        next.safetyCheckpointId !== next.checkpointId) ||
      (attempt.result?.replacementAgentId !== undefined &&
        attempt.result.replacementAgentId !== next.replacementAgentId) ||
      (attempt.result?.checkpointId !== undefined &&
        attempt.result.checkpointId !== next.checkpointId)
    ) {
      throw new ContextAutomationError(
        "CONTEXT_REPLACEMENT_RECEIPT_INVALID",
        "Runtime returned an inconsistent paused replacement receipt",
      );
    }
    this.options.database
      .transaction(() => {
        const joined = this.joinReplacement(policy, next.replacementAgentId!);
        if (joined.created)
          attempt.replacementPolicyRevision = joined.policy.revision;
        attempt.result = {
          ...next,
          changed: false,
          uncertain: true,
          replacementRetained: true,
        };
        this.saveAttempt(attempt);
      })
      .immediate();
  }

  private mapAttempt(row: AttemptRow): ContextAutomationAttempt {
    const saved = JSON.parse(row.record_json) as ContextAutomationAttempt;
    return {
      ...saved,
      id: row.id,
      agentId: row.agent_id,
      subjectId: row.subject_id,
      action: row.action,
      status: row.status,
      reason: row.error,
      policyRevision: row.policy_revision,
      startedAt: row.started_at,
      completedAt: row.completed_at,
      acknowledgedAt: row.acknowledged_at,
      acknowledgedBy: row.acknowledged_by,
    };
  }

  private saveAttempt(attempt: ContextAutomationAttempt): void {
    this.options.database
      .query(`INSERT INTO agent_context_attempts
      (id,agent_id,subject_id,action,status,error,started_at,started_at_ms,completed_at,
       acknowledged_at,acknowledged_by,owner_id,owner_pid,policy_revision,record_json)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
       status=excluded.status,error=excluded.error,completed_at=excluded.completed_at,
       acknowledged_at=excluded.acknowledged_at,acknowledged_by=excluded.acknowledged_by,
       record_json=excluded.record_json`)
      .run(
        attempt.id,
        attempt.agentId,
        attempt.subjectId,
        attempt.action,
        attempt.status,
        attempt.reason,
        attempt.startedAt,
        Date.parse(attempt.startedAt),
        attempt.completedAt,
        attempt.acknowledgedAt,
        attempt.acknowledgedBy,
        this.owner.id,
        this.owner.pid,
        attempt.policyRevision,
        JSON.stringify(attempt),
      );
  }

  private pruneHistory(subjectId: string): void {
    // Keep recent budget/cooldown evidence and every unresolved outcome. Older
    // completed history is bounded; it cannot affect a supported 24-hour cooldown.
    this.options.database
      .query(`DELETE FROM agent_context_attempts WHERE subject_id=?
      AND started_at_ms < ? AND status <> 'running'
      AND NOT (status='interrupted' AND acknowledged_at IS NULL)
      AND id NOT IN (SELECT id FROM agent_context_attempts WHERE subject_id=?
        ORDER BY started_at_ms DESC,id DESC LIMIT 500)`)
      .run(subjectId, this.now() - 86_400_000, subjectId);
  }

  private ownerAlive(row: AttemptRow): boolean {
    if (this.options.isOwnerAlive)
      return this.options.isOwnerAlive({
        id: row.owner_id,
        pid: row.owner_pid,
      });
    if (row.owner_id === this.owner.id && row.owner_pid === this.owner.pid)
      return activeAttempts.has(row.id);
    // A restarted process can reuse the same PID, but not its random owner ID.
    if (row.owner_pid === process.pid) return false;
    if (!Number.isInteger(row.owner_pid) || row.owner_pid <= 0) return false;
    try {
      process.kill(row.owner_pid, 0);
      return true;
    } catch (error) {
      return !(
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "ESRCH"
      );
    }
  }

  reconcileInterrupted(): number {
    this.ensure();
    let count = 0;
    const rows = this.options.database
      .query("SELECT * FROM agent_context_attempts WHERE status = 'running'")
      .all() as AttemptRow[];
    for (const row of rows) {
      if (activeAttempts.has(row.id) || this.ownerAlive(row)) continue;
      const attempt = this.mapAttempt(row);
      attempt.status =
        attempt.action === "prepare" ? "deferred" : "interrupted";
      attempt.reason =
        attempt.action === "prepare"
          ? "Read-only preparation was interrupted and can be prepared again"
          : "The gateway stopped before recording the mutation outcome; inspect the agent and checkpoint before acknowledging";
      attempt.completedAt = new Date(this.now()).toISOString();
      this.options.database
        .transaction(() => {
          const current = this.options.database
            .query("SELECT status FROM agent_context_attempts WHERE id = ?")
            .get(row.id) as { status: string } | null;
          if (current?.status !== "running") return;
          this.saveAttempt(attempt);
          count++;
        })
        .immediate();
    }
    return count;
  }

  listAttempts(
    agentId: string,
    options: { limit?: number; since?: Date } = {},
  ): ContextAutomationAttempt[] {
    this.ensure();
    const policy = this.getPolicy(agentId);
    const limit = Math.max(1, Math.min(500, options.limit ?? 100));
    return (
      this.options.database
        .query(`SELECT * FROM agent_context_attempts WHERE subject_id = ?
      AND started_at_ms >= ? ORDER BY started_at_ms DESC, id DESC LIMIT ?`)
        .all(
          policy.subjectId,
          options.since?.getTime() ?? 0,
          limit,
        ) as AttemptRow[]
    ).map((row) => this.mapAttempt(row));
  }

  listSamples(
    agentId: string,
    options: { limit?: number; since?: Date } = {},
  ): ContextAutomationSample[] {
    this.ensure();
    const limit = Math.max(1, Math.min(500, options.limit ?? 100));
    return (
      this.options.database
        .query(`SELECT sample_json FROM agent_context_samples WHERE agent_id = ?
      AND observed_at_ms >= ? ORDER BY observed_at_ms DESC, id DESC LIMIT ?`)
        .all(agentId, options.since?.getTime() ?? 0, limit) as {
        sample_json: string;
      }[]
    ).map((row) => JSON.parse(row.sample_json) as ContextAutomationSample);
  }

  acknowledge(
    agentId: string,
    attemptId: string,
    actorId = "operator",
  ): ContextAutomationAttempt {
    this.reconcileInterrupted();
    return this.options.database
      .transaction(() => {
        const row = this.options.database
          .query("SELECT * FROM agent_context_attempts WHERE id = ?")
          .get(attemptId) as AttemptRow | null;
        if (!row || row.subject_id !== this.getPolicy(agentId).subjectId)
          throw new ContextAutomationError(
            "CONTEXT_ATTEMPT_NOT_FOUND",
            "Context attempt not found",
            404,
          );
        if (row.status !== "interrupted")
          throw new ContextAutomationError(
            "CONTEXT_ATTEMPT_NOT_REVIEWABLE",
            "Only interrupted attempts can be acknowledged; a live operation cannot be overridden",
          );
        const attempt = this.mapAttempt(row);
        if (attempt.acknowledgedAt) return attempt;
        attempt.acknowledgedAt = new Date(this.now()).toISOString();
        attempt.acknowledgedBy = actorId.slice(0, 200);
        this.saveAttempt(attempt);
        // Reviewing an uncertain outcome does not authorize another operation.
        // Disable the whole lineage in the same transaction as acknowledgement.
        this.options.database
          .query(`UPDATE agent_context_policies SET enabled=0,
        revision=revision+1,updated_at=? WHERE subject_id=? AND enabled<>0`)
          .run(attempt.acknowledgedAt, attempt.subjectId);
        return attempt;
      })
      .immediate();
  }

  private level(
    observation: ContextAutomationObservation,
    policy: ContextAutomationPolicy,
  ): ContextAutomationLevel {
    const used = observation.usagePercent;
    if (
      !observation.usageKnown ||
      used === null ||
      !Number.isFinite(used) ||
      used < 0
    )
      return "unknown";
    if (used >= policy.thresholds.emergency) return "emergency";
    if (used >= policy.thresholds.critical) return "critical";
    if (used >= policy.thresholds.warning) return "warning";
    return "healthy";
  }

  private recordSample(
    agentId: string,
    observation: ContextAutomationObservation,
    policy: ContextAutomationPolicy,
  ): ContextAutomationSample {
    const prior = this.listSamples(agentId, { limit: 1 })[0];
    const level = this.level(observation, policy);
    const known =
      level !== "unknown" &&
      observation.currentTokens !== null &&
      Number.isFinite(observation.currentTokens) &&
      observation.currentTokens >= 0 &&
      observation.maxTokens > 0;
    const tokens = known ? observation.currentTokens : null;
    const sample: ContextAutomationSample = {
      id: "ctxs_" + nextId(),
      agentId,
      timestamp: new Date(this.now()).toISOString(),
      currentTokens: tokens,
      tokens,
      delta:
        tokens !== null &&
        prior?.currentTokens !== undefined &&
        prior.currentTokens !== null
          ? tokens - prior.currentTokens
          : null,
      maxTokens: observation.maxTokens,
      usagePercent: known ? observation.usagePercent : null,
      usageKnown: known,
      tokenEstimate: observation.tokenEstimate,
      level: known ? level : "unknown",
      state: observation.state,
      event: "sample",
    };
    this.options.database.transaction(() => {
      this.options.database
        .query(
          "INSERT INTO agent_context_samples (id,agent_id,observed_at_ms,sample_json) VALUES (?,?,?,?)",
        )
        .run(sample.id, agentId, this.now(), JSON.stringify(sample));
      this.options.database
        .query(`DELETE FROM agent_context_samples WHERE agent_id = ? AND id NOT IN
        (SELECT id FROM agent_context_samples WHERE agent_id = ? ORDER BY observed_at_ms DESC,id DESC LIMIT ?)`)
        .run(agentId, agentId, SAMPLE_LIMIT);
    })();
    return sample;
  }

  private async observe(
    agentId: string,
  ): Promise<ContextAutomationObservation> {
    try {
      return await this.runtime.observe(agentId);
    } catch (error) {
      return {
        state: "unavailable",
        currentTokens: null,
        maxTokens: 0,
        usagePercent: null,
        usageKnown: false,
        tokenEstimate: false,
        capabilities: {
          prepare: false,
          compact: false,
          rotate: false,
          reason: errorMessage(error),
        },
        reason: errorMessage(error),
      };
    }
  }

  private admission(policy: ContextAutomationPolicy): {
    state: "running" | "needs_review" | "deferred";
    reason: string;
    nextEligibleAt: string | null;
    attempt?: ContextAutomationAttempt;
  } | null {
    const unresolved = this.options.database
      .query(`SELECT * FROM agent_context_attempts WHERE subject_id = ?
      AND (status='running' OR (status='interrupted' AND acknowledged_at IS NULL))
      ORDER BY CASE WHEN status='interrupted' THEN 0 ELSE 1 END,started_at_ms DESC LIMIT 1`)
      .get(policy.subjectId) as AttemptRow | null;
    if (unresolved)
      return {
        state: unresolved.status === "running" ? "running" : "needs_review",
        reason:
          unresolved.error ??
          "An operation on this recovery lineage is still running",
        nextEligibleAt: null,
        attempt: this.mapAttempt(unresolved),
      };
    const rows = this.options.database
      .query(`SELECT started_at_ms FROM agent_context_attempts
      WHERE subject_id=? AND action IN ('compact','rotate') AND status IN ('running','applied','no_change','failed','interrupted')
      AND started_at_ms > ? ORDER BY started_at_ms DESC`)
      .all(
        policy.subjectId,
        this.now() - Math.max(3_600_000, policy.cooldownMs),
      ) as { started_at_ms: number }[];
    const last = rows[0]?.started_at_ms;
    let eligible = last === undefined ? 0 : last + policy.cooldownMs;
    let reason = "Context maintenance is cooling down";
    const hourly = rows.filter(
      (row) => row.started_at_ms > this.now() - 3_600_000,
    );
    if (hourly.length >= policy.maxActionsPerHour) {
      eligible = Math.max(
        eligible,
        hourly[policy.maxActionsPerHour - 1]!.started_at_ms + 3_600_000,
      );
      reason = "The hourly automatic context action limit has been reached";
    }
    if (eligible > this.now())
      return {
        state: "deferred",
        reason,
        nextEligibleAt: new Date(eligible).toISOString(),
      };
    return null;
  }

  private prepared(
    agentId: string,
    revision: number,
  ): ContextAutomationPreparation | null {
    const row = this.options.database
      .query(`SELECT * FROM agent_context_attempts WHERE agent_id=?
      AND policy_revision=? AND status='prepared' AND started_at_ms > COALESCE(
        (SELECT MAX(started_at_ms) FROM agent_context_attempts WHERE agent_id=?
          AND action IN ('compact','rotate') AND status IN ('applied','no_change','interrupted')), -1)
      ORDER BY started_at_ms DESC,id DESC LIMIT 1`)
      .get(agentId, revision, agentId) as AttemptRow | null;
    return row ? (this.mapAttempt(row).preparation ?? null) : null;
  }

  private status(
    agentId: string,
    observation: ContextAutomationObservation,
    sample: ContextAutomationSample,
  ): ContextAutomationStatus {
    const policy = this.getPolicy(agentId);
    const admitted = this.admission(policy);
    const prepared = this.prepared(agentId, policy.revision);
    const lastAttempt =
      admitted?.attempt ?? this.listAttempts(agentId, { limit: 1 })[0] ?? null;
    let state: ContextAutomationStatus["state"] = sample.level;
    let reason: string | null = null;
    if (admitted?.state === "needs_review" || admitted?.state === "running") {
      state = admitted.state;
      reason = admitted.reason;
    } else if (!policy.enabled) {
      state = "disabled";
      reason = "Automatic context maintenance is disabled for this agent";
    } else if (this.runtime.maintenanceMode() !== "running") {
      state = "deferred";
      reason = "Gateway maintenance or shutdown prevents automatic changes";
    } else if (!["idle", "waiting_input"].includes(observation.state)) {
      state = "deferred";
      reason =
        observation.reason ??
        "The agent must be idle and unpaused before automatic context maintenance";
    } else if (sample.level === "unknown") {
      state = "unknown";
      reason = "Active context occupancy is unavailable";
    } else if (sample.level !== "healthy") {
      const capability =
        sample.level === "warning"
          ? observation.capabilities.prepare
          : sample.level === "critical"
            ? observation.capabilities.compact
            : observation.capabilities.rotate;
      if (!capability) {
        state = "deferred";
        reason =
          observation.capabilities.reason ??
          "The owning driver does not support this context operation";
      } else if (sample.level !== "warning" && admitted) {
        state = admitted.state;
        reason = admitted.reason;
      } else if (sample.level === "warning" && prepared) {
        state = "prepared";
        reason =
          "A real driver context plan is prepared; the source is revalidated before applying it";
      } else if (
        lastAttempt?.status === "deferred" &&
        lastAttempt.policyRevision === policy.revision &&
        this.now() -
          Date.parse(lastAttempt.completedAt ?? lastAttempt.startedAt) <
          POLL_INTERVAL_MS
      ) {
        state = "deferred";
        reason = lastAttempt.reason;
      }
    }
    return {
      agentId,
      policy,
      state,
      reason,
      lastSample: sample,
      lastAttempt,
      prepared,
      nextEligibleAt: admitted?.nextEligibleAt ?? null,
      capabilities: observation.capabilities,
    };
  }

  async getStatus(agentId: string): Promise<ContextAutomationStatus> {
    this.reconcileInterrupted();
    const observation = await this.observe(agentId);
    const sample = this.recordSample(
      agentId,
      observation,
      this.getPolicy(agentId),
    );
    return this.status(agentId, observation, sample);
  }

  async evaluate(
    agentId: string,
    externallyAllowed: () => boolean = () => true,
  ): Promise<ContextAutomationStatus> {
    this.reconcileInterrupted();
    const policy = this.getPolicy(agentId);
    const observation = await this.observe(agentId);
    const sample = this.recordSample(agentId, observation, policy);
    const initial = this.status(agentId, observation, sample);
    if (
      !policy.enabled ||
      !externallyAllowed() ||
      this.runtime.maintenanceMode() !== "running" ||
      !["idle", "waiting_input"].includes(observation.state) ||
      ["unknown", "healthy"].includes(sample.level)
    )
      return initial;
    const action =
      sample.level === "warning"
        ? "prepare"
        : sample.level === "critical"
          ? "compact"
          : "rotate";
    if (!observation.capabilities[action]) return initial;
    const cached = this.prepared(agentId, policy.revision);
    const last = this.listAttempts(agentId, { limit: 1 })[0];
    if (action === "prepare") {
      if (
        cached &&
        (last?.observedTokens === sample.currentTokens ||
          this.now() - Date.parse(cached.preparedAt) < PREPARATION_REFRESH_MS)
      )
        return initial;
      if (
        last?.action === "prepare" &&
        last.policyRevision === policy.revision &&
        ["failed", "deferred"].includes(last.status) &&
        this.now() - Date.parse(last.startedAt) < PREPARATION_REFRESH_MS
      )
        return initial;
    }
    const attempt = this.options.database
      .transaction((): ContextAutomationAttempt | null => {
        const current = this.getPolicy(agentId);
        if (
          !current.enabled ||
          current.revision !== policy.revision ||
          !externallyAllowed() ||
          this.runtime.maintenanceMode() !== "running"
        )
          return null;
        const guard = this.admission(current);
        if (guard && (action !== "prepare" || guard.state !== "deferred"))
          return null;
        const entry: ContextAutomationAttempt = {
          id: "ctxa_" + nextId(),
          agentId,
          subjectId: policy.subjectId,
          policyRevision: policy.revision,
          action,
          status: "running",
          startedAt: new Date(this.now()).toISOString(),
          completedAt: null,
          reason: null,
          acknowledgedAt: null,
          acknowledgedBy: null,
          observedTokens: sample.currentTokens,
        };
        this.saveAttempt(entry);
        activeAttempts.add(entry.id);
        return entry;
      })
      .immediate();
    if (!attempt) return this.status(agentId, observation, sample);
    const canProceed = () => {
      const current = this.getPolicy(agentId);
      return (
        externallyAllowed() &&
        this.runtime.maintenanceMode() === "running" &&
        current.enabled &&
        current.revision === policy.revision &&
        current.subjectId === policy.subjectId
      );
    };
    try {
      if (!canProceed())
        throw new ContextAutomationError(
          "CONTEXT_MAINTENANCE_CANCELLED",
          "Context policy changed before execution",
        );
      if (action === "prepare") {
        attempt.preparation = await this.runtime.prepare(agentId, {
          targetReduction: policy.targetReduction,
          canProceed,
        });
        if (
          attempt.preparation.agentId !== agentId ||
          !attempt.preparation.preparationId ||
          !attempt.preparation.sourceFingerprint
        )
          throw new Error(
            "The driver did not return a verifiable prepared context receipt",
          );
        attempt.status = "prepared";
        attempt.reason =
          "Prepared an extractive plan from actual driver history; no live context was changed";
      } else {
        const options = {
          targetReduction: policy.targetReduction,
          respectPause: true as const,
          canProceed,
          ...(cached && { preparationId: cached.preparationId }),
          ...(action === "rotate" && {
            onReplacementCreated: (progress: unknown) =>
              this.recordReplacement(policy, attempt, progress),
          }),
        };
        const applied = await this.runtime[action](agentId, options);
        const completed = receipt(applied);
        if (typeof completed.changed !== "boolean")
          throw new Error(
            "The driver did not return a definitive context maintenance outcome",
          );
        if (
          action === "rotate" &&
          completed.changed &&
          (!completed.replacementAgentId ||
            !completed.checkpointId ||
            completed.replacementAgentId === agentId ||
            (attempt.result?.replacementAgentId !== undefined &&
              completed.replacementAgentId !==
                attempt.result.replacementAgentId) ||
            (attempt.result?.checkpointId !== undefined &&
              completed.checkpointId !== attempt.result.checkpointId))
        )
          throw new Error(
            "Completed rotation did not match its recorded replacement and checkpoint",
          );
        attempt.result = completed;
        attempt.status = attempt.result.changed ? "applied" : "no_change";
        attempt.reason = attempt.result.changed
          ? null
          : "No safe reduction was available; the live context was not replaced";
      }
      attempt.completedAt = new Date(this.now()).toISOString();
      this.options.database
        .transaction(() => {
          this.saveAttempt(attempt);
          if (
            action !== "rotate" ||
            attempt.status !== "applied" ||
            !attempt.result?.replacementAgentId
          )
            return;
          const current = this.getPolicy(agentId);
          const replacementId = attempt.result.replacementAgentId;
          const joined = this.joinReplacement(policy, replacementId);
          if (!current.enabled || current.revision !== policy.revision) return;
          const replacement = joined.policy;
          this.writePolicy({
            ...current,
            enabled: false,
            revision: current.revision + 1,
            updatedAt: attempt.completedAt!,
          });
          // Only an untouched disabled placeholder may inherit the source's
          // opt-in. Explicit replacement settings always win, including disable.
          if (
            !joined.created &&
            replacement.revision !== attempt.replacementPolicyRevision
          )
            return;
          this.writePolicy({
            ...current,
            agentId: replacementId,
            revision: replacement.revision + 1,
            updatedAt: attempt.completedAt!,
          });
        })
        .immediate();
      try {
        const event =
          attempt.status === "no_change"
            ? "context.automation_deferred"
            : action === "prepare"
              ? "context.warning"
              : action === "compact"
                ? "context.automation_compacted"
                : "context.emergency_rotated";
        this.runtime.publish?.(agentId, event, {
          agentId,
          attemptId: attempt.id,
          status: attempt.status,
          preparation: attempt.preparation,
          result: attempt.result,
        });
      } catch (error) {
        logger.warn(
          { error, agentId },
          "Could not publish context maintenance outcome",
        );
      }
    } catch (error) {
      const rawPartial =
        error &&
        typeof error === "object" &&
        "contextMaintenanceResult" in error
          ? error.contextMaintenanceResult
          : undefined;
      const partial = receipt(rawPartial);
      if (Object.keys(partial).length > 0)
        attempt.result = { ...attempt.result, ...partial };
      const definitelyUnchanged =
        rawPartial &&
        typeof rawPartial === "object" &&
        "uncertain" in rawPartial &&
        rawPartial.uncertain === false;
      const uncertain =
        action !== "prepare" &&
        (attempt.status === "applied" ||
          attempt.result?.changed === true ||
          attempt.result?.replacementRetained === true ||
          Boolean(attempt.result?.replacementAgentId) ||
          (!definitelyUnchanged && !DEFERRED_CODES.has(codeOf(error) ?? "")) ||
          (rawPartial &&
            typeof rawPartial === "object" &&
            "uncertain" in rawPartial &&
            rawPartial.uncertain === true));
      attempt.status = uncertain
        ? "interrupted"
        : DEFERRED_CODES.has(codeOf(error) ?? "")
          ? "deferred"
          : "failed";
      attempt.reason = errorMessage(error);
      attempt.completedAt = new Date(this.now()).toISOString();
      // If persistence fails, the original durable running record continues to
      // block admission. Reconciliation later marks that uncertain result.
      this.options.database
        .transaction(() => {
          if (
            attempt.result?.replacementAgentId &&
            attempt.result.replacementAgentId !== agentId
          ) {
            this.joinReplacement(policy, attempt.result.replacementAgentId);
          }
          this.saveAttempt(attempt);
        })
        .immediate();
    } finally {
      activeAttempts.delete(attempt.id);
    }
    this.pruneHistory(policy.subjectId);
    const after = await this.observe(agentId);
    const afterSample = this.recordSample(
      agentId,
      after,
      this.getPolicy(agentId),
    );
    return this.status(agentId, after, afterSample);
  }

  evaluateAll(canProceed: () => boolean = () => true): Promise<void> {
    if (this.sweep) return this.sweep;
    this.ensure();
    // Freeze the IDs before effects; replacement policies wait for the next pass.
    const ids = (
      this.options.database
        .query(
          "SELECT agent_id FROM agent_context_policies WHERE enabled = 1 ORDER BY agent_id",
        )
        .all() as { agent_id: string }[]
    ).map((row) => row.agent_id);
    const pass = (async () => {
      for (const agentId of ids) {
        if (!canProceed() || this.runtime.maintenanceMode() !== "running")
          return;
        try {
          await this.evaluate(agentId, canProceed);
        } catch (error) {
          logger.warn(
            { error, agentId },
            "Automatic context maintenance could not finish",
          );
        }
      }
    })().finally(() => {
      if (this.sweep === pass) this.sweep = undefined;
    });
    this.sweep = pass;
    return pass;
  }

  start(): void {
    if (this.running) return;
    this.reconcileInterrupted();
    this.running = true;
    const generation = ++this.generation;
    const schedule = () => {
      if (!this.running || this.generation !== generation) return;
      this.timer = setTimeout(() => {
        this.timer = undefined;
        void Promise.resolve()
          .then(() =>
            this.evaluateAll(
              () => this.running && this.generation === generation,
            ),
          )
          .catch((error) =>
            logger.warn({ error }, "Automatic context sweep could not start"),
          )
          .finally(schedule);
      }, this.options.pollIntervalMs ?? POLL_INTERVAL_MS);
      this.timer.unref();
    };
    if (this.sweep) void this.sweep.finally(schedule);
    else schedule();
  }

  stop(): Promise<void> {
    this.running = false;
    this.generation++;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    return this.sweep ?? Promise.resolve();
  }
}

const service = new ContextAutomationService({ database: sqlite });
export function getContextAutomationPolicy(
  agentId: string,
): ContextAutomationPolicy {
  return service.getPolicy(agentId);
}
export function updateContextAutomationPolicy(
  agentId: string,
  patch: ContextAutomationPolicyUpdate,
): ContextAutomationPolicy {
  return service.updatePolicy(agentId, patch);
}
export function getContextAutomationStatus(
  agentId: string,
): Promise<ContextAutomationStatus> {
  return service.getStatus(agentId);
}
export function listContextAutomationAttempts(
  agentId: string,
  options: { limit?: number; since?: Date } = {},
): ContextAutomationAttempt[] {
  return service.listAttempts(agentId, options);
}
export function listContextAutomationSamples(
  agentId: string,
  options: { limit?: number; since?: Date } = {},
): ContextAutomationSample[] {
  return service.listSamples(agentId, options);
}
export function acknowledgeContextAutomationAttempt(
  agentId: string,
  attemptId: string,
  actorId?: string,
): ContextAutomationAttempt {
  return service.acknowledge(agentId, attemptId, actorId);
}
export function evaluateContextAutomation(
  agentId: string,
): Promise<ContextAutomationStatus> {
  return service.evaluate(agentId);
}
export function startContextAutomationScheduler(): void {
  service.start();
}
export function stopContextAutomationScheduler(): Promise<void> {
  return service.stop();
}
