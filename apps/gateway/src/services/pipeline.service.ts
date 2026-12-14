/**
 * Pipeline Service - Manages pipeline lifecycle and execution.
 *
 * Provides:
 * - CRUD operations for pipelines
 * - Pipeline execution engine
 * - Step executors for each step type
 * - Checkpoint and resume
 * - Retry with exponential backoff
 */

import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AgentEvent, OutputLine } from "@flywheel/agent-drivers";
import {
  type IsolatedAccountCandidate,
  resolveIsolatedAccountCandidates,
  revalidateIsolatedAccountCandidate,
} from "../caam/account.service";
import { sqlite } from "../db";
import { getLogger } from "../middleware/correlation";
import {
  type AgentTaskConfig,
  type ApprovalConfig,
  type ApprovalRecord,
  type ConditionalConfig,
  type CreatePipelineInput,
  DEFAULT_RETRY_POLICY,
  type LoopConfig,
  legacyApprovalStepDeadline,
  type ParallelConfig,
  type Pipeline,
  type PipelineFilter,
  type PipelineRun,
  type PipelineRunFilter,
  type PipelineStep,
  type PipelineTrigger,
  type RetryPolicy,
  type ScriptConfig,
  type StepResult,
  type StepStatus,
  type SubPipelineConfig,
  type TransformConfig,
  type UpdatePipelineInput,
  type WaitConfig,
  type WebhookConfig,
} from "../models/pipeline";
import {
  ContextPackOptionsSchema,
  type ContextPackRequest,
  type SavedContextPack,
} from "../types/context.types";
import {
  fetchSafeExternalUrl,
  isPrivateNetworkUrl,
} from "../utils/url-security";
import {
  AgentSpawnCleanupError,
  AgentSpawnPreflightError,
  getAgentContextPackBinding,
  getAgentRecoveryCheckpoint,
  releaseAgentContextRotationBlocker,
  sendMessage,
  spawnAgent,
  subscribeAgentEvents,
  terminateAgent,
  withAgentContextMutation,
} from "./agent";
import {
  buildContextPack,
  ContextPackError,
  composeContextPackPrompt,
  getContextPackPromptOverhead,
  saveContextPack,
} from "./context.service";
import { createStrategy } from "./context-budget.service";
import { kvClearNamespace, kvGet, kvSet } from "./kv-persistence.service";
import { getMaintenanceState } from "./maintenance.service";
import {
  type ApprovalSubmission,
  closeApprovalGate,
  ensurePipelineApprovalGates,
  gateVotes,
  observeApprovalGate,
  openApprovalGate,
  readRunApprovalGates,
  recordApprovalVote,
  suspendApprovalGates,
} from "./pipeline-approval-gates.service";
import {
  ensurePipelineEventTables,
  recordPipelineEvents,
} from "./pipeline-events.service";
import {
  describeWebhookWait,
  ensurePipelineWebhookWaits,
  interruptWebhookWait,
  openWebhookWait,
  readOpenWebhookWaits,
  readWebhookWait,
  recordWebhookDelivery,
  suspendPendingWebhookWaits,
  type WebhookDeliveryResult,
} from "./pipeline-webhook-waits.service";

export type { WebhookDeliveryResult } from "./pipeline-webhook-waits.service";

import {
  nextPipelineSchedule,
  validatePipelineTrigger as validateScheduleTrigger,
} from "./pipeline-scheduler.service";

const UNSAFE_CONTEXT_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const MAX_PARALLEL_LOOP_CONCURRENCY = 64;
const MAX_STEP_TIMEOUT_MS = 2_147_483_647;
const MAX_PIPELINE_TREE_DEPTH = 32;
const MAX_PIPELINE_TREE_RUNS = 256;
// One script's stdout and stderr share this budget; HTTP responses use the
// same bound. Never let an external producer exhaust the gateway's memory.
const MAX_PIPELINE_OUTPUT_BYTES = 8 * 1024 * 1024;
const PIPELINE_ADMISSION_NAMESPACE = "pipeline_run_admission";

export const TRANSFORM_MAP_ALLOWED_IDENTIFIERS = ["$item", "$index"] as const;
export const TRANSFORM_REDUCE_ALLOWED_IDENTIFIERS = [
  "$acc",
  "$item",
  "$index",
] as const;

/**
 * Mask a URL for safe logging (show only host, hide path/query).
 */
function maskUrlForLogging(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}/***`;
  } catch {
    return "***invalid-url***";
  }
}

// ============================================================================
// In-Memory + SQLite Storage
// ============================================================================

/** Storage for pipelines */
const pipelines = new Map<string, Pipeline>();

/** Storage for pipeline runs */
const runs = new Map<string, PipelineRun>();

interface RunDefinition {
  version: number;
  steps: PipelineStep[];
  retryPolicy?: RetryPolicy;
}

/** Runtime-only bindings; concurrent branches never share mutable context. */
interface StepExecutionScope {
  context: Record<string, unknown>;
  conditions: Map<string, SafeExprNode>;
  completed: Set<string>;
  loopDepth: number;
  concurrentIterations: boolean;
  path: string[];
  /** Earliest enclosing control-flow deadline, carried into leaf admission. */
  deadline?: number;
  /** Completed children belong to this iteration, never a previous iteration. */
  iterationCompleted?: Set<string>;
  checkpoint?: (startedStepId?: string) => void;
}

interface ParallelExecutionFrame {
  /** Older untimed frames can resume; timed frames require the saved budget. */
  version?: 2;
  stepId?: string;
  deadline?: number | null;
  baseline: Record<string, unknown>;
  completedBefore: string[];
  branches: Record<
    string,
    { context: Record<string, unknown>; completed: string[] }
  >;
}

interface ConditionalExecutionFrame {
  version: 1 | 2;
  stepId: string;
  branch: "then" | "else";
  completedBefore: string[];
  completedChildren: string[];
  /** The direct child being dispatched, cleared with its completion receipt. */
  activeStepId: string | null;
  /** Version 2 saves the earliest enclosing deadline before branch admission. */
  deadline?: number | null;
  /** New invocations retain their own context and nested completion receipts. */
  context?: Record<string, unknown>;
  completed?: string[];
}

interface LoopExecutionFrame {
  version: 1 | 2;
  stepId: string;
  mode: "times" | "for_each";
  total: number;
  /** Frozen before the first iteration; accumulator mutations cannot change it. */
  items?: unknown[];
  nextIteration: number;
  iterationStarted: boolean;
  results: unknown[];
  context: Record<string, unknown>;
  completedBefore: string[];
  completedChildren: string[];
  /** Persisted before dispatch, cleared atomically with child completion. */
  activeStepId: string | null;
  /** Version 2 preserves the budget across iterations and explicit Resume. */
  deadline?: number | null;
  bindings: Array<{ key: string; present: boolean; value?: unknown }>;
}

interface PipelineRunTree {
  version: 1;
  rootRunId: string;
  ancestry: Array<{
    runId: string;
    pipelineId: string;
    pipelineVersion: number;
  }>;
}

interface PipelineTreeBudget {
  version: 1;
  rootPipelineId: string;
  rootPipelineVersion: number;
  admittedRuns: number;
}

/** Both runs save the same admission before the child can execute any work. */
interface SubPipelineInvocation {
  version: 1;
  parentRunId: string;
  parentPipelineId: string;
  parentPipelineVersion: number;
  invocationKey: string;
  stepId: string;
  childRunId: string;
  pipelineId: string;
  pipelineVersion: number;
  definitionHash: string;
  inputs: Record<string, unknown>;
  initialContext: Record<string, unknown>;
  waitForCompletion: boolean;
  startedAt: number;
  /** Includes any shorter enclosing deadline and never resets on Resume. */
  deadline: number;
  /** A hard step deadline cannot be ignored by continueOnFailure. */
  deadlineFromStep?: boolean;
  /** Immutable admission ancestry remains available after a detached root is deleted. */
  tree?: PipelineRunTree;
}

type AgentTaskAttemptStatus =
  | "spawning"
  | "preparing"
  | "dispatching"
  | "submitted"
  | "completed"
  | "failed"
  | "cancelled"
  | "skipped"
  | "cleanup_failed";

interface AgentTaskAttempt {
  accountId?: string;
  agentId?: string;
  messageId?: string;
  recoveryCheckpointId?: string;
  status: AgentTaskAttemptStatus;
  code?: string;
  /** Set durably before calling Send, whose rejection does not prove no work. */
  dispatched: boolean;
  /** True only when no spawn began or the exact owned session was stopped. */
  stopped: boolean;
}

interface AgentTaskJournal {
  stepId: string;
  attempts: AgentTaskAttempt[];
  /** Private admission pins and a deadline survive an explicit Resume. */
  failover?: {
    workspaceId: string;
    provider: "claude";
    accountIds: string[];
    deadline: number;
    candidates?: Array<
      Pick<IsolatedAccountCandidate, "accountId" | "profileName">
    >;
  };
}

const MAX_AGENT_TASK_ATTEMPTS = 64;
const AGENT_TASK_ATTEMPT_STATUSES = new Set<AgentTaskAttemptStatus>([
  "spawning",
  "preparing",
  "dispatching",
  "submitted",
  "completed",
  "failed",
  "cancelled",
  "skipped",
  "cleanup_failed",
]);

type ExecuteSteps = (
  stepIds: string[],
  signal?: AbortSignal,
  scope?: StepExecutionScope,
) => Promise<void>;

interface RunExecutionState {
  approvals: Record<
    string,
    {
      records: ApprovalRecord[];
      deadline?: number;
      invocationKey?: string;
      stepDeadline?: number;
    }
  >;
  tree?: PipelineRunTree;
  agentTasks?: Record<string, AgentTaskJournal>;
  parallelFrames?: Record<string, ParallelExecutionFrame>;
  conditionalFrames?: Record<string, ConditionalExecutionFrame>;
  loopFrames?: Record<string, LoopExecutionFrame>;
  subPipelines?: Record<string, SubPipelineInvocation>;
  /** Detached ownership transfers only with the parent's durable step result. */
  detachedSubPipelines?: string[];
  parentInvocation?: SubPipelineInvocation;
  owner?: PipelineRunOwner;
  completionRecorded?: boolean;
  executionSettled?: boolean;
  cleanupError?: string;
}

interface PipelineRunOwner {
  id: string;
  pid: number;
  hostname: string;
}

const pipelineRunExecutor: PipelineRunOwner = {
  id: crypto.randomUUID(),
  pid: process.pid,
  hostname: hostname(),
};

/** Persist with the run snapshot before dispatching any external operation. */
export function createPipelineRunOwner(): PipelineRunOwner {
  return { ...pipelineRunExecutor };
}

function isPipelineRunOwner(value: unknown): value is PipelineRunOwner {
  if (!value || typeof value !== "object") return false;
  const owner = value as Partial<PipelineRunOwner>;
  return (
    typeof owner.id === "string" &&
    owner.id.length > 0 &&
    typeof owner.hostname === "string" &&
    owner.hostname.length > 0 &&
    typeof owner.pid === "number" &&
    Number.isSafeInteger(owner.pid) &&
    owner.pid > 0
  );
}

function isCurrentRunOwner(owner: PipelineRunOwner): boolean {
  return (
    owner.id === pipelineRunExecutor.id &&
    owner.pid === pipelineRunExecutor.pid &&
    owner.hostname === pipelineRunExecutor.hostname
  );
}

/** A timeout cannot prove an external command stopped. Require a dead owner. */
function isRunOwnerGone(owner: PipelineRunOwner | undefined): boolean {
  // Older snapshots predate ownership tracking and keep explicit paused recovery.
  if (!owner) return true;
  if (owner.hostname !== pipelineRunExecutor.hostname) return false;
  if (owner.pid === pipelineRunExecutor.pid) {
    // Our PID may have been reused after a restart; the random token cannot be.
    return owner.id !== pipelineRunExecutor.id;
  }
  try {
    process.kill(owner.pid, 0);
    return false;
  } catch (error) {
    return !!(
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ESRCH"
    );
  }
}

function readPersistedRunState(runId: string):
  | {
      status: PipelineRun["status"];
      context: Record<string, unknown>;
      executionState: RunExecutionState | undefined;
    }
  | undefined {
  const row = sqlite
    .query(`SELECT r.status, r.context, s.execution_state
      FROM pipeline_runs r LEFT JOIN pipeline_run_snapshots s ON s.run_id = r.id
      WHERE r.id = ?`)
    .get(runId) as Record<string, unknown> | null;
  if (!row) return undefined;
  const state = parseJsonColumn<RunExecutionState | undefined>(
    row["execution_state"],
    undefined,
  );
  if (
    row["execution_state"] !== null &&
    row["execution_state"] !== undefined &&
    (!state ||
      !state.approvals ||
      typeof state.approvals !== "object" ||
      (state.owner !== undefined && !isPipelineRunOwner(state.owner)))
  ) {
    throw new PipelineResumeError(
      "RUN_STATE_UNAVAILABLE",
      "The saved run owner is invalid. Inspect the run before changing its state.",
    );
  }
  if (state) {
    for (const approval of Object.values(state.approvals)) {
      approval.records = approval.records.map((record) => ({
        ...record,
        timestamp: new Date(record.timestamp),
      }));
    }
  }
  return {
    status: String(row["status"]) as PipelineRun["status"],
    context: parseJsonColumn<Record<string, unknown>>(row["context"], {}),
    executionState: state,
  };
}

function assertRunMutationOwnership(owner: PipelineRunOwner | undefined): void {
  if (!owner || isCurrentRunOwner(owner) || isRunOwnerGone(owner)) return;
  throw new PipelineResumeError(
    "RUN_OWNED_BY_ANOTHER_PROCESS",
    "This run belongs to another live or remote gateway. Send the operation to its owning gateway; its external work cannot be safely stopped or resumed here.",
  );
}

/** Definitions never change when the editable pipeline is updated. */
const runDefinitions = new Map<string, RunDefinition>();
const runExecutionStates = new Map<string, RunExecutionState>();

/** A local vote wakes the executor immediately; other gateways only persist votes. */
const pendingApprovals = new Map<
  string,
  Map<string, { id: string; wake: () => void }>
>();

/** Active run controllers for cancellation */
const activeRunControllers = new Map<string, AbortController>();

/** Execution settlement prevents an aborted attempt from racing its resume. */
const activeRunExecutions = new Map<string, Promise<void>>();

/** Rotate bounded legacy migrations so invalid old schedules cannot starve later rows. */
let scheduleArmCursor = "";

/** Wake the local owner immediately when this gateway records its callback. */
const pendingWebhooks = new Map<string, Map<string, () => void>>();

let pipelineTablesReady = false;
let pipelinesHydrated = false;

function ensurePipelineTables(): void {
  if (pipelineTablesReady) return;
  sqlite.exec(`
      CREATE TABLE IF NOT EXISTS pipelines (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        enabled INTEGER NOT NULL DEFAULT 1,
        trigger_type TEXT NOT NULL,
        trigger_config BLOB NOT NULL,
        trigger_enabled INTEGER NOT NULL DEFAULT 1,
        next_trigger_at INTEGER,
        last_triggered_at INTEGER,
        steps BLOB NOT NULL,
        context_defaults BLOB,
        retry_policy BLOB,
        tags BLOB,
        owner_id TEXT,
        total_runs INTEGER NOT NULL DEFAULT 0,
        successful_runs INTEGER NOT NULL DEFAULT 0,
        failed_runs INTEGER NOT NULL DEFAULT 0,
        average_duration_ms INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_run_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS pipeline_runs (
        id TEXT PRIMARY KEY,
        pipeline_id TEXT NOT NULL REFERENCES pipelines(id) ON DELETE CASCADE,
        pipeline_version INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        current_step_index INTEGER NOT NULL DEFAULT 0,
        executed_step_ids BLOB NOT NULL,
        context BLOB NOT NULL,
        trigger_params BLOB,
        triggered_by_type TEXT NOT NULL,
        triggered_by_id TEXT,
        started_at INTEGER NOT NULL,
        completed_at INTEGER,
        duration_ms INTEGER,
        error_code TEXT,
        error_message TEXT,
        error_step_id TEXT,
        correlation_id TEXT
      );
      CREATE TABLE IF NOT EXISTS pipeline_step_results (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES pipeline_runs(id) ON DELETE CASCADE,
        step_id TEXT NOT NULL,
        step_name TEXT NOT NULL,
        step_type TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        success INTEGER,
        output BLOB,
        error_code TEXT,
        error_message TEXT,
        error_details BLOB,
        retry_count INTEGER NOT NULL DEFAULT 0,
        started_at INTEGER,
        completed_at INTEGER,
        duration_ms INTEGER
      );
      CREATE UNIQUE INDEX IF NOT EXISTS pipeline_step_results_run_step_idx ON pipeline_step_results(run_id, step_id);
      CREATE TABLE IF NOT EXISTS pipeline_run_snapshots (
        run_id TEXT PRIMARY KEY REFERENCES pipeline_runs(id) ON DELETE CASCADE,
        definition BLOB NOT NULL,
        execution_state BLOB NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pipeline_trigger_receipts (
        pipeline_id TEXT NOT NULL REFERENCES pipelines(id) ON DELETE CASCADE,
        trigger_type TEXT NOT NULL,
        delivery_id TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        run_id TEXT NOT NULL REFERENCES pipeline_runs(id) ON DELETE CASCADE,
        received_at INTEGER NOT NULL,
        PRIMARY KEY (pipeline_id, trigger_type, delivery_id)
      );
      CREATE TABLE IF NOT EXISTS pipeline_schedules (
        id TEXT PRIMARY KEY,
        pipeline_id TEXT NOT NULL REFERENCES pipelines(id) ON DELETE CASCADE,
        cron TEXT NOT NULL,
        timezone TEXT NOT NULL DEFAULT 'UTC',
        start_date INTEGER,
        end_date INTEGER,
        enabled INTEGER NOT NULL DEFAULT 1,
        next_run_at INTEGER,
        last_run_at INTEGER,
        last_run_id TEXT,
        run_count INTEGER NOT NULL DEFAULT 0,
        failure_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS pipeline_schedules_next_run_idx ON pipeline_schedules(next_run_at);
      CREATE INDEX IF NOT EXISTS pipeline_runs_pipeline_status_idx ON pipeline_runs(pipeline_id, status);
    `);
  ensurePipelineWebhookWaits();
  ensurePipelineApprovalGates();
  ensurePipelineEventTables();
  pipelineTablesReady = true;
}

function parseJsonColumn<T>(val: unknown, fallback: T): T {
  if (val === null || val === undefined) return fallback;
  try {
    if (typeof val === "string") return JSON.parse(val) as T;
    if (val instanceof Uint8Array) {
      return JSON.parse(new TextDecoder().decode(val)) as T;
    }
    if (typeof val === "object") return val as T;
  } catch {
    // Ignore parse error
  }
  return fallback;
}

function toEpochSeconds(date?: Date): number | null {
  return date ? Math.floor(date.getTime()) : null;
}

function fromEpochTimestamp(ts: number | null | undefined): Date | undefined {
  if (ts === null || ts === undefined) return undefined;
  return new Date(ts);
}

export class PipelineTriggerError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: 400 | 403 | 404 | 409 | 503 = 400,
  ) {
    super(message);
    this.name = "PipelineTriggerError";
  }
}

/** The supported mapping grammar is deliberately smaller than executable JSONPath. */
export function parsePipelinePayloadPath(path: string): string[] {
  if (path === "$" || path === "") return [];
  const normalized = path.startsWith("$.") ? path.slice(2) : path;
  if (!/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*|\[\d+\])*$/.test(normalized)) {
    throw new PipelineTriggerError(
      "INVALID_PAYLOAD_MAPPING",
      "Payload paths must use dotted property names and numeric array indexes",
    );
  }
  const parts = normalized.replace(/\[(\d+)\]/g, ".$1").split(".");
  if (parts.some((part) => UNSAFE_CONTEXT_KEYS.has(part))) {
    throw new PipelineTriggerError(
      "INVALID_PAYLOAD_MAPPING",
      "Unsafe payload path",
    );
  }
  return parts;
}

export function validatePipelineTrigger(
  trigger: Pick<PipelineTrigger, "type" | "config">,
): void {
  if (trigger.type !== trigger.config.type) {
    throw new PipelineTriggerError(
      "INVALID_TRIGGER",
      "Trigger type must match its configuration type",
    );
  }
  const config = trigger.config;
  if (config.type === "schedule") {
    validateScheduleTrigger(trigger);
  } else if (config.type === "webhook") {
    for (const [name, path] of Object.entries(
      config.config.payloadMapping ?? {},
    )) {
      if (!name || UNSAFE_CONTEXT_KEYS.has(name) || name.startsWith("__")) {
        throw new PipelineTriggerError(
          "INVALID_PAYLOAD_MAPPING",
          "Unsafe output variable",
        );
      }
      parsePipelinePayloadPath(path);
    }
    try {
      const headers = new Headers(config.config.expectedHeaders);
      headers.forEach((value, key) => {
        if (!key || value.length > 8192) throw new Error("Invalid header");
      });
    } catch {
      throw new PipelineTriggerError(
        "INVALID_TRIGGER_HEADERS",
        "Invalid expected webhook headers",
      );
    }
  } else if (config.type === "bead_event") {
    if (
      config.config.projectRoot !== undefined &&
      (!isAbsolute(config.config.projectRoot) ||
        config.config.projectRoot.includes("\0"))
    ) {
      throw new PipelineTriggerError(
        "INVALID_TRIGGER_PROJECT",
        "The bead trigger project directory must be an absolute path",
      );
    }
    if (
      config.config.events.length === 0 ||
      config.config.events.some(
        (event) =>
          !["created", "updated", "closed", "assigned"].includes(event),
      )
    ) {
      throw new PipelineTriggerError(
        "INVALID_TRIGGER",
        "Select at least one supported bead event",
      );
    }
  }
}

/** Fresh reads are essential for competing trigger dispatchers and configuration edits. */
export function listPipelineTriggerDefinitions(): Pipeline[] {
  ensurePipelineTables();
  return (
    sqlite
      .query(
        "SELECT * FROM pipelines WHERE enabled = 1 AND trigger_enabled = 1",
      )
      .all() as Array<Record<string, unknown>>
  ).map(pipelineFromRow);
}

function persistPipelineToDb(pipeline: Pipeline): void {
  try {
    ensurePipelineTables();
    sqlite
      .query(
        `INSERT INTO pipelines (
          id, name, description, version, enabled,
          trigger_type, trigger_config, trigger_enabled, next_trigger_at, last_triggered_at,
          steps, context_defaults, retry_policy, tags, owner_id,
          total_runs, successful_runs, failed_runs, average_duration_ms,
          created_at, updated_at, last_run_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          description = excluded.description,
          version = excluded.version,
          enabled = excluded.enabled,
          trigger_type = excluded.trigger_type,
          trigger_config = excluded.trigger_config,
          trigger_enabled = excluded.trigger_enabled,
          next_trigger_at = excluded.next_trigger_at,
          last_triggered_at = excluded.last_triggered_at,
          steps = excluded.steps,
          context_defaults = excluded.context_defaults,
          retry_policy = excluded.retry_policy,
          tags = excluded.tags,
          owner_id = excluded.owner_id,
          total_runs = excluded.total_runs,
          successful_runs = excluded.successful_runs,
          failed_runs = excluded.failed_runs,
          average_duration_ms = excluded.average_duration_ms,
          updated_at = excluded.updated_at,
          last_run_at = excluded.last_run_at`,
      )
      .run(
        pipeline.id,
        pipeline.name,
        pipeline.description ?? null,
        pipeline.version,
        pipeline.enabled ? 1 : 0,
        pipeline.trigger.type,
        JSON.stringify(pipeline.trigger.config),
        pipeline.trigger.enabled ? 1 : 0,
        toEpochSeconds(pipeline.trigger.nextTriggerAt),
        toEpochSeconds(pipeline.trigger.lastTriggeredAt),
        JSON.stringify(pipeline.steps),
        pipeline.contextDefaults
          ? JSON.stringify(pipeline.contextDefaults)
          : null,
        pipeline.retryPolicy ? JSON.stringify(pipeline.retryPolicy) : null,
        pipeline.tags ? JSON.stringify(pipeline.tags) : null,
        pipeline.ownerId ?? null,
        pipeline.stats.totalRuns,
        pipeline.stats.successfulRuns,
        pipeline.stats.failedRuns,
        Math.round(pipeline.stats.averageDurationMs),
        pipeline.createdAt.getTime(),
        pipeline.updatedAt.getTime(),
        toEpochSeconds(pipeline.lastRunAt),
      );
  } catch (error) {
    getLogger().error(
      { error, pipelineId: pipeline.id },
      "Failed to persist pipeline",
    );
    throw error;
  }
}

function deletePipelineFromDb(id: string): void {
  try {
    ensurePipelineTables();
    sqlite.query(`DELETE FROM pipelines WHERE id = ?`).run(id);
  } catch (error) {
    getLogger().error({ error, pipelineId: id }, "Failed to delete pipeline");
    throw error;
  }
}

function persistRunToDb(
  run: PipelineRun,
  snapshot?: { definition: RunDefinition; executionState: RunExecutionState },
): void {
  try {
    ensurePipelineTables();
    sqlite
      .transaction(() => {
        const previous = readPersistedRunState(run.id);
        assertRunMutationOwnership(previous?.executionState?.owner);
        const tree = snapshot?.executionState.tree;
        if (!previous && tree?.rootRunId === run.id) {
          // Keep this independent of definition/run cascades. A detached child
          // must retain the same consumed budget after its root is deleted.
          if (
            kvGet(PIPELINE_ADMISSION_NAMESPACE, run.id, { required: true }) !==
            undefined
          ) {
            throw new PipelineExecutionError(
              "PIPELINE_TREE_UNAVAILABLE",
              "The root admission budget already exists; it cannot be reset.",
            );
          }
          kvSet<PipelineTreeBudget>(
            PIPELINE_ADMISSION_NAMESPACE,
            run.id,
            {
              version: 1,
              rootPipelineId: run.pipelineId,
              rootPipelineVersion: run.pipelineVersion,
              admittedRuns: 1,
            },
            { required: true },
          );
        }
        sqlite
          .query(
            `INSERT INTO pipeline_runs (
          id, pipeline_id, pipeline_version, status, current_step_index,
          executed_step_ids, context, trigger_params, triggered_by_type, triggered_by_id,
          started_at, completed_at, duration_ms, error_code, error_message, error_step_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          status = excluded.status,
          current_step_index = excluded.current_step_index,
          executed_step_ids = excluded.executed_step_ids,
          context = excluded.context,
          completed_at = excluded.completed_at,
          duration_ms = excluded.duration_ms,
          error_code = excluded.error_code,
          error_message = excluded.error_message,
          error_step_id = excluded.error_step_id`,
          )
          .run(
            run.id,
            run.pipelineId,
            run.pipelineVersion,
            run.status,
            run.currentStepIndex,
            JSON.stringify(run.executedStepIds),
            JSON.stringify(run.context),
            run.triggerParams ? JSON.stringify(run.triggerParams) : null,
            run.triggeredBy.type,
            run.triggeredBy.id ?? null,
            run.startedAt.getTime(),
            toEpochSeconds(run.completedAt),
            run.durationMs ?? null,
            run.error?.code ?? null,
            run.error?.message ?? null,
            run.error?.stepId ?? null,
          );

        for (const step of run.steps) {
          sqlite
            .query(
              `INSERT INTO pipeline_step_results (
            id, run_id, step_id, step_name, step_type, status,
            success, output, error_code, error_message, error_details,
            retry_count, started_at, completed_at, duration_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(run_id, step_id) DO UPDATE SET
            status = excluded.status,
            success = excluded.success,
            output = excluded.output,
            error_code = excluded.error_code,
            error_message = excluded.error_message,
            error_details = excluded.error_details,
            retry_count = excluded.retry_count,
            started_at = excluded.started_at,
            completed_at = excluded.completed_at,
            duration_ms = excluded.duration_ms`,
            )
            .run(
              `${run.id}:${step.id}`,
              run.id,
              step.id,
              step.name,
              step.type,
              step.status,
              step.result ? (step.result.success ? 1 : 0) : null,
              step.result?.output !== undefined
                ? JSON.stringify(step.result.output)
                : null,
              step.result?.error?.code ?? null,
              step.result?.error?.message ?? null,
              step.result?.error?.details
                ? JSON.stringify(step.result.error.details)
                : null,
              step.result?.retryCount ?? 0,
              toEpochSeconds(step.startedAt),
              toEpochSeconds(step.completedAt),
              step.result?.durationMs ?? null,
            );
        }
        const definition = snapshot?.definition ?? runDefinitions.get(run.id);
        if (definition) {
          sqlite
            .query(`
        INSERT INTO pipeline_run_snapshots (run_id, definition, execution_state)
        VALUES (?, ?, ?)
        ON CONFLICT(run_id) DO UPDATE SET execution_state = excluded.execution_state
      `)
            .run(
              run.id,
              JSON.stringify(definition),
              JSON.stringify(
                snapshot?.executionState ??
                  runExecutionStates.get(run.id) ?? { approvals: {} },
              ),
            );
        }
        recordPipelineEvents(
          run,
          snapshot?.executionState.approvals ??
            runExecutionStates.get(run.id)?.approvals ??
            {},
          previous?.status,
        );
      })
      .immediate();
  } catch (error) {
    getLogger().error(
      { error, runId: run.id },
      "Failed to persist pipeline run",
    );
    throw error;
  }
}

function pipelineFromRow(row: Record<string, unknown>): Pipeline {
  const nextTriggerAt = fromEpochTimestamp(
    row["next_trigger_at"] as number | null,
  );
  const lastTriggeredAt = fromEpochTimestamp(
    row["last_triggered_at"] as number | null,
  );
  const contextDefaults = parseJsonColumn<Record<string, unknown> | undefined>(
    row["context_defaults"],
    undefined,
  );
  const retryPolicy = parseJsonColumn<RetryPolicy | undefined>(
    row["retry_policy"],
    undefined,
  );
  const tags = parseJsonColumn<string[] | undefined>(row["tags"], undefined);
  const lastRunAt = fromEpochTimestamp(row["last_run_at"] as number | null);
  return {
    id: String(row["id"]),
    name: String(row["name"]),
    ...(typeof row["description"] === "string" && {
      description: row["description"],
    }),
    version: Number(row["version"] ?? 1),
    enabled: Boolean(row["enabled"]),
    trigger: {
      type: String(row["trigger_type"]) as Pipeline["trigger"]["type"],
      config: parseJsonColumn(
        row["trigger_config"],
        {} as Pipeline["trigger"]["config"],
      ),
      enabled: Boolean(row["trigger_enabled"]),
      ...(nextTriggerAt !== undefined && { nextTriggerAt }),
      ...(lastTriggeredAt !== undefined && { lastTriggeredAt }),
    },
    steps: parseJsonColumn<PipelineStep[]>(row["steps"], []),
    ...(contextDefaults !== undefined && { contextDefaults }),
    ...(retryPolicy !== undefined && { retryPolicy }),
    ...(tags !== undefined && { tags }),
    ...(typeof row["owner_id"] === "string" && { ownerId: row["owner_id"] }),
    createdAt: new Date(Number(row["created_at"])),
    updatedAt: new Date(Number(row["updated_at"])),
    ...(lastRunAt !== undefined && { lastRunAt }),
    stats: {
      totalRuns: Number(row["total_runs"] ?? 0),
      successfulRuns: Number(row["successful_runs"] ?? 0),
      failedRuns: Number(row["failed_runs"] ?? 0),
      averageDurationMs: Number(row["average_duration_ms"] ?? 0),
    },
  };
}

/** Read authoritative definitions without interpreting another process's runs. */
function refreshPipelineFromDb(id: string): Pipeline | undefined {
  ensurePipelineTables();
  const row = sqlite
    .query("SELECT * FROM pipelines WHERE id = ?")
    .get(id) as Record<string, unknown> | null;
  if (!row) {
    pipelines.delete(id);
    return undefined;
  }
  const pipeline = pipelineFromRow(row);
  pipelines.set(id, pipeline);
  return pipeline;
}

function hydratePipelinesAndRunsFromDb(): number {
  if (pipelinesHydrated) return 0;
  try {
    ensurePipelineTables();
    const pipelineRows = sqlite.query(`SELECT * FROM pipelines`).all() as Array<
      Record<string, unknown>
    >;

    for (const row of pipelineRows) {
      const id = String(row["id"]);
      if (pipelines.has(id)) continue;
      pipelines.set(id, pipelineFromRow(row));
    }

    const runRows = sqlite.query(`SELECT * FROM pipeline_runs`).all() as Array<
      Record<string, unknown>
    >;
    const stepRows = sqlite
      .query(`SELECT * FROM pipeline_step_results`)
      .all() as Array<Record<string, unknown>>;
    const snapshotRows = sqlite
      .query(`SELECT * FROM pipeline_run_snapshots`)
      .all() as Array<Record<string, unknown>>;
    const snapshotsByRunId = new Map(
      snapshotRows.map((row) => [String(row["run_id"]), row]),
    );

    const stepsByRunId = new Map<string, Array<Record<string, unknown>>>();
    for (const sRow of stepRows) {
      const rId = String(sRow["run_id"]);
      const list = stepsByRunId.get(rId) ?? [];
      list.push(sRow);
      stepsByRunId.set(rId, list);
    }

    for (const row of runRows) {
      const runId = String(row["id"]);
      if (runs.has(runId)) continue;
      const snapshot = snapshotsByRunId.get(runId);
      const { run, definition, executionState } = decodeStoredRun(
        row,
        stepsByRunId.get(runId) ?? [],
        snapshot,
        pipelines.get(String(row["pipeline_id"])),
      );
      if (definition) runDefinitions.set(runId, definition);
      runExecutionStates.set(runId, executionState);
      if (!snapshot && definition) {
        // Preserve the last available copy before an edit advances the definition.
        persistRunToDb(run);
      }
      runs.set(runId, run);
    }
    pipelinesHydrated = true;
    return recoverOrphanedRuns();
  } catch (error) {
    getLogger().error({ error }, "Failed to restore pipeline state");
    throw error;
  }
}

/** Decode a read snapshot without claiming a run or dispatching any work. */
function decodeStoredRun(
  row: Record<string, unknown>,
  savedSteps: Array<Record<string, unknown>>,
  snapshot: Record<string, unknown> | undefined,
  parentPipeline?: Pipeline,
): {
  run: PipelineRun;
  definition: RunDefinition | undefined;
  executionState: RunExecutionState;
} {
  const runId = String(row["id"]);
  const pipelineId = String(row["pipeline_id"]);
  const pipelineVersion = Number(row["pipeline_version"]);
  const savedStepMap = new Map(
    savedSteps.map((s) => [String(s["step_id"]), s]),
  );

  let definition: RunDefinition | undefined;
  let executionState: RunExecutionState = { approvals: {} };
  if (snapshot) {
    definition = parseJsonColumn<RunDefinition | undefined>(
      snapshot["definition"],
      undefined,
    );
    const state = parseJsonColumn<RunExecutionState | undefined>(
      snapshot["execution_state"],
      undefined,
    );
    if (
      !definition ||
      definition.version !== pipelineVersion ||
      !Array.isArray(definition.steps) ||
      !state ||
      !state.approvals ||
      typeof state.approvals !== "object" ||
      (state.owner !== undefined && !isPipelineRunOwner(state.owner))
    ) {
      throw new Error(
        `Invalid persisted definition or checkpoint for run ${runId}`,
      );
    }
    executionState = state;
    for (const approval of Object.values(executionState.approvals)) {
      approval.records = approval.records.map((record) => ({
        ...record,
        timestamp: new Date(record.timestamp),
      }));
    }
  } else if (parentPipeline?.version === pipelineVersion) {
    // Upgrade old runs only when their recorded version is still available.
    // A changed definition cannot safely reconstruct an older execution.
    definition = {
      version: pipelineVersion,
      steps: structuredClone(parentPipeline.steps),
      ...(parentPipeline.retryPolicy && {
        retryPolicy: structuredClone(parentPipeline.retryPolicy),
      }),
    };
  }
  const baseSteps: PipelineStep[] = definition
    ? structuredClone(definition.steps)
    : savedSteps.map((s) => ({
        id: String(s["step_id"]),
        name: String(s["step_name"]),
        type: String(s["step_type"]) as PipelineStep["type"],
        config: {} as PipelineStep["config"],
        status: "pending" as StepStatus,
      }));

  const hydratedSteps: PipelineStep[] = baseSteps.map((s) => {
    const sr = savedStepMap.get(s.id);
    if (!sr) return s;
    const parsedOutput = parseJsonColumn<unknown>(sr["output"], undefined);
    const parsedErrorDetails = parseJsonColumn<
      Record<string, unknown> | undefined
    >(sr["error_details"], undefined);
    const stepResult: StepResult | undefined =
      sr["success"] !== null && sr["success"] !== undefined
        ? {
            success: Boolean(sr["success"]),
            ...(parsedOutput !== undefined && { output: parsedOutput }),
            ...(typeof sr["error_code"] === "string" && {
              error: {
                code: sr["error_code"],
                message: String(sr["error_message"] ?? ""),
                ...(parsedErrorDetails !== undefined && {
                  details: parsedErrorDetails,
                }),
              },
            }),
            durationMs: Number(sr["duration_ms"] ?? 0),
            retryCount: Number(sr["retry_count"] ?? 0),
          }
        : undefined;
    const startedAt = fromEpochTimestamp(sr["started_at"] as number | null);
    const completedAt = fromEpochTimestamp(sr["completed_at"] as number | null);
    return {
      ...s,
      status: String(sr["status"] ?? "pending") as StepStatus,
      ...(executionState.approvals[s.id] && {
        approvals: executionState.approvals[s.id]!.records,
      }),
      ...(startedAt !== undefined && { startedAt }),
      ...(completedAt !== undefined && { completedAt }),
      ...(stepResult !== undefined && { result: stepResult }),
    };
  });

  for (const gate of readRunApprovalGates(runId)) {
    const step = hydratedSteps.find(
      (candidate) => candidate.id === gate.step_id,
    );
    if (step) {
      step.approvals = gateVotes(gate);
      if (
        row["status"] === "running" &&
        step.status === "running" &&
        gate.active &&
        (gate.deadline === null || gate.deadline > Date.now())
      ) {
        step.approvalGateId = gate.gate_id;
      }
    }
  }
  if (row["status"] === "running") {
    for (const wait of readOpenWebhookWaits(runId)) {
      const step = hydratedSteps.find(
        (candidate) => candidate.id === wait.step_id,
      );
      if (step?.status === "running") {
        step.webhookWait = describeWebhookWait(
          pipelineId,
          runId,
          step.id,
          wait,
        );
      }
    }
  }
  const triggerParams = parseJsonColumn<Record<string, unknown> | undefined>(
    row["trigger_params"],
    undefined,
  );
  const completedAt = fromEpochTimestamp(row["completed_at"] as number | null);
  const run: PipelineRun = {
    id: runId,
    pipelineId,
    pipelineVersion,
    status: String(row["status"]) as PipelineRun["status"],
    currentStepIndex: Number(row["current_step_index"] ?? 0),
    executedStepIds: parseJsonColumn<string[]>(row["executed_step_ids"], []),
    context: parseJsonColumn<Record<string, unknown>>(row["context"], {}),
    ...(triggerParams !== undefined && { triggerParams }),
    triggeredBy: {
      type: String(
        row["triggered_by_type"] ?? "api",
      ) as PipelineRun["triggeredBy"]["type"],
      ...(typeof row["triggered_by_id"] === "string" && {
        id: row["triggered_by_id"],
      }),
    },
    startedAt: new Date(Number(row["started_at"])),
    ...(completedAt !== undefined && { completedAt }),
    ...(row["duration_ms"] !== null &&
      row["duration_ms"] !== undefined && {
        durationMs: Number(row["duration_ms"]),
      }),
    steps: hydratedSteps,
    ...(typeof row["error_code"] === "string" && {
      error: {
        code: row["error_code"],
        message: String(row["error_message"] ?? ""),
        ...(typeof row["error_step_id"] === "string" && {
          stepId: row["error_step_id"],
        }),
      },
    }),
  };
  return { run, definition, executionState };
}

function recoverOrphanedRuns(): number {
  const recoveredIds: string[] = [];
  sqlite
    .transaction(() => {
      for (const run of runs.values()) {
        if (
          (run.status !== "running" &&
            !(
              run.status === "cancelled" &&
              runExecutionStates.get(run.id)?.executionSettled === false
            )) ||
          activeRunExecutions.has(run.id) ||
          activeRunControllers.has(run.id)
        )
          continue;

        // Re-read under the write lock: a foreign process may have completed or
        // resumed since this process hydrated its cache. Never rewrite its steps
        // or checkpoint from the stale in-memory copy.
        const saved = readPersistedRunState(run.id);
        if (
          !saved ||
          (saved.status !== "running" &&
            !(
              saved.status === "cancelled" &&
              saved.executionState?.executionSettled === false
            ))
        )
          continue;
        const owner = saved.executionState?.owner;
        if (owner && !isCurrentRunOwner(owner) && !isRunOwnerGone(owner))
          continue;

        delete saved.context["__loopDepth"];
        sqlite
          .query(`UPDATE pipeline_runs SET status = 'paused', context = ?,
          completed_at = NULL, duration_ms = NULL,
          error_code = 'RUN_INTERRUPTED', error_message = ? WHERE id = ? AND status = ?`)
          .run(
            JSON.stringify(saved.context),
            "Gateway stopped during execution. Review unfinished steps before explicitly resuming; an interrupted external operation may have taken effect.",
            run.id,
            saved.status,
          );
        sqlite
          .query(`UPDATE pipeline_step_results SET status = 'pending'
          WHERE run_id = ? AND status = 'running'`)
          .run(run.id);
        const recoveredRow = sqlite
          .query("SELECT * FROM pipeline_runs WHERE id = ?")
          .get(run.id) as Record<string, unknown>;
        const recoveredSteps = sqlite
          .query("SELECT * FROM pipeline_step_results WHERE run_id = ?")
          .all(run.id) as Array<Record<string, unknown>>;
        const snapshot = sqlite
          .query("SELECT * FROM pipeline_run_snapshots WHERE run_id = ?")
          .get(run.id) as Record<string, unknown> | null;
        const recovered = decodeStoredRun(
          recoveredRow,
          recoveredSteps,
          snapshot ?? undefined,
        );
        recordPipelineEvents(
          recovered.run,
          recovered.executionState.approvals,
          saved.status,
        );
        recoveredIds.push(run.id);
        getLogger().warn(
          { runId: run.id },
          "Recovered interrupted pipeline as paused",
        );
      }
    })
    .immediate();

  if (recoveredIds.length > 0) {
    for (const runId of recoveredIds) {
      runs.delete(runId);
      runDefinitions.delete(runId);
      runExecutionStates.delete(runId);
    }
    // Reload only the evicted runs with their latest durable results and votes.
    // Their persisted status is now paused, so this does not recover them again.
    pipelinesHydrated = false;
    hydratePipelinesAndRunsFromDb();
  }
  return recoveredIds.length;
}

/** Startup recovery never dispatches work or repeats external side effects. */
export function recoverInterruptedPipelineRuns(): number {
  return hydratePipelinesAndRunsFromDb() + recoverOrphanedRuns();
}

// ============================================================================
// ID Generation
// ============================================================================

function generatePipelineId(): string {
  const randomBytes = new Uint8Array(6);
  crypto.getRandomValues(randomBytes);
  const random = Array.from(randomBytes)
    .map((b) => b.toString(36).padStart(2, "0"))
    .join("")
    .slice(0, 8);
  return `pipe_${Date.now()}_${random}`;
}

function generateRunId(): string {
  const randomBytes = new Uint8Array(6);
  crypto.getRandomValues(randomBytes);
  const random = Array.from(randomBytes)
    .map((b) => b.toString(36).padStart(2, "0"))
    .join("")
    .slice(0, 8);
  return `run_${Date.now()}_${random}`;
}

// ============================================================================
// Context Variable Substitution
// ============================================================================

/**
 * Substitute variables in a string using the context.
 * Supports ${context.variable} syntax.
 */
function substituteVariables(
  template: string,
  context: Record<string, unknown>,
): string {
  return template.replace(/\$\{context\.([^}]+)\}/g, (_, path) => {
    const parts = path.split(".");
    let value: unknown = context;
    for (const part of parts) {
      if (typeof value !== "object" || value === null) {
        return "";
      }
      if (UNSAFE_CONTEXT_KEYS.has(part) || !Object.hasOwn(value, part)) {
        return "";
      }
      value = (value as Record<string, unknown>)[part];
    }
    return value !== undefined ? String(value) : "";
  });
}

// ============================================================================
// Retry Logic
// ============================================================================

/**
 * Sleep for a given duration.
 */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Execution cancelled"));
      return;
    }

    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(new Error("Execution cancelled"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class PipelineResumeError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "PipelineResumeError";
  }
}

export class PipelineDeletionError extends Error {
  readonly code = "PIPELINE_IN_USE";

  constructor(message: string) {
    super(message);
    this.name = "PipelineDeletionError";
  }
}

class PipelineExecutionError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "PipelineExecutionError";
  }
}

function agentTaskErrorCode(error: unknown): string {
  const code =
    error instanceof Error
      ? (error as Error & { code?: unknown }).code
      : undefined;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,79}$/.test(code)
    ? code
    : "STEP_FAILED";
}

/** Public traces contain identifiers and outcomes, never prompts or raw errors. */
function copyAgentTaskAttempts(
  attempts: readonly AgentTaskAttempt[],
): AgentTaskAttempt[] {
  return attempts.map((attempt) => ({
    ...(attempt.accountId !== undefined && { accountId: attempt.accountId }),
    ...(attempt.agentId !== undefined && { agentId: attempt.agentId }),
    ...(attempt.messageId !== undefined && { messageId: attempt.messageId }),
    ...(attempt.recoveryCheckpointId !== undefined && {
      recoveryCheckpointId: attempt.recoveryCheckpointId,
    }),
    status: attempt.status,
    ...(attempt.code !== undefined && { code: attempt.code }),
    dispatched: attempt.dispatched,
    stopped: attempt.stopped,
  }));
}

class AgentTaskExecutionError extends PipelineExecutionError {
  readonly details: { agentAttempts: AgentTaskAttempt[] };

  constructor(
    readonly originalCause: unknown,
    attempts: readonly AgentTaskAttempt[],
    readonly retrySafe: boolean,
  ) {
    super(
      agentTaskErrorCode(originalCause),
      originalCause instanceof Error
        ? originalCause.message
        : String(originalCause),
    );
    this.name = "AgentTaskExecutionError";
    this.details = { agentAttempts: copyAgentTaskAttempts(attempts) };
  }
}

function isAgentTaskJournal(value: unknown): value is AgentTaskJournal {
  if (!value || typeof value !== "object") return false;
  const journal = value as Partial<AgentTaskJournal>;
  return (
    typeof journal.stepId === "string" &&
    (journal.failover === undefined || isAgentTaskFailoverJournal(journal)) &&
    Array.isArray(journal.attempts) &&
    journal.attempts.length <= MAX_AGENT_TASK_ATTEMPTS &&
    journal.attempts.every(
      (attempt) =>
        attempt &&
        typeof attempt === "object" &&
        AGENT_TASK_ATTEMPT_STATUSES.has(attempt.status) &&
        typeof attempt.dispatched === "boolean" &&
        typeof attempt.stopped === "boolean" &&
        [
          attempt.accountId,
          attempt.agentId,
          attempt.messageId,
          attempt.recoveryCheckpointId,
        ].every((id) => id === undefined || typeof id === "string") &&
        (attempt.code === undefined ||
          (typeof attempt.code === "string" &&
            /^[A-Z][A-Z0-9_]{0,79}$/.test(attempt.code))),
    )
  );
}

function agentTaskInvocationKey(scope: StepExecutionScope, stepId: string) {
  return JSON.stringify([...scope.path, stepId]);
}

function isAgentTaskAccountId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 500 &&
    value === value.trim()
  );
}

function isAgentTaskFailoverJournal(
  journal: Partial<AgentTaskJournal>,
): boolean {
  const policy = journal.failover;
  if (
    !policy ||
    typeof policy !== "object" ||
    typeof policy.workspaceId !== "string" ||
    policy.workspaceId.trim().length === 0 ||
    policy.provider !== "claude" ||
    !Number.isSafeInteger(policy.deadline) ||
    policy.deadline <= 0 ||
    !Array.isArray(policy.accountIds) ||
    policy.accountIds.length < 2 ||
    policy.accountIds.length > 6 ||
    ![...policy.accountIds].every(isAgentTaskAccountId) ||
    new Set(policy.accountIds).size !== policy.accountIds.length ||
    !Array.isArray(journal.attempts) ||
    journal.attempts.length > policy.accountIds.length ||
    journal.attempts.some(
      (attempt, index) =>
        !attempt || attempt.accountId !== policy.accountIds[index],
    ) ||
    new Set(journal.attempts.map((attempt) => attempt.accountId)).size !==
      journal.attempts.length
  ) {
    return false;
  }
  if (policy.candidates === undefined) return journal.attempts.length === 0;
  return (
    Array.isArray(policy.candidates) &&
    policy.candidates.length === policy.accountIds.length &&
    policy.candidates.every(
      (candidate, index) =>
        candidate &&
        candidate.accountId === policy.accountIds[index] &&
        typeof candidate.profileName === "string" &&
        candidate.profileName.length > 0,
    ) &&
    new Set(policy.candidates.map((candidate) => candidate.profileName))
      .size === policy.candidates.length
  );
}

/** Also protect internal callers and saved definitions that bypass API schemas. */
function validateAgentTaskFailover(config: AgentTaskConfig): void {
  const policy = config.accountFailover;
  if (policy === undefined) return;
  if (
    !policy ||
    typeof policy !== "object" ||
    Array.isArray(policy) ||
    Object.keys(policy).some((key) => key !== "accountIds") ||
    !isAgentTaskAccountId(config.accountId) ||
    !Array.isArray(policy.accountIds) ||
    policy.accountIds.length < 1 ||
    policy.accountIds.length > 5 ||
    ![...policy.accountIds].every(isAgentTaskAccountId) ||
    new Set([config.accountId, ...policy.accountIds]).size !==
      policy.accountIds.length + 1 ||
    (config.provider !== undefined && config.provider !== "claude") ||
    (config.driver !== undefined && config.driver !== "sdk") ||
    config.waitForCompletion === false ||
    (config.workspaceId !== undefined &&
      (typeof config.workspaceId !== "string" ||
        config.workspaceId.trim().length === 0)) ||
    (config.timeout !== undefined &&
      (!Number.isSafeInteger(config.timeout) ||
        config.timeout < 1 ||
        config.timeout > MAX_STEP_TIMEOUT_MS))
  ) {
    throw new PipelineExecutionError(
      "INVALID_PIPELINE",
      "Account failover requires a primary accountId, one to five distinct fallback IDs, the Claude SDK driver, completion tracking, and a valid task timeout",
    );
  }
}

function getAgentTaskJournal(
  run: PipelineRun,
  scope: StepExecutionScope,
  stepId: string,
): AgentTaskJournal {
  const state = runExecutionStates.get(run.id);
  if (!state) {
    throw new AgentTaskExecutionError(
      new PipelineExecutionError(
        "RUN_STATE_UNAVAILABLE",
        "The task execution journal is unavailable; no agent was started",
      ),
      [],
      false,
    );
  }
  state.agentTasks ??= {};
  const key = agentTaskInvocationKey(scope, stepId);
  const previous = state.agentTasks[key];
  if (previous !== undefined && !isAgentTaskJournal(previous)) {
    throw new AgentTaskExecutionError(
      new PipelineExecutionError(
        "RUN_STATE_UNAVAILABLE",
        "The saved task execution journal is invalid; inspect this run before starting replacement work",
      ),
      [],
      false,
    );
  }
  const journal: AgentTaskJournal = previous ?? { stepId, attempts: [] };
  if (
    journal.stepId !== stepId ||
    journal.attempts.some((attempt) => attempt.dispatched || !attempt.stopped)
  ) {
    throw new AgentTaskExecutionError(
      new PipelineExecutionError(
        "UNSAFE_AGENT_TASK_RETRY",
        "An earlier task attempt may have executed work or retained an agent. Inspect its recorded agents before starting replacement work.",
      ),
      journal.attempts,
      false,
    );
  }
  if (journal.attempts.length >= MAX_AGENT_TASK_ATTEMPTS) {
    throw new AgentTaskExecutionError(
      new PipelineExecutionError(
        "AGENT_TASK_ATTEMPT_LIMIT",
        `An agent task cannot exceed ${MAX_AGENT_TASK_ATTEMPTS} attempts in one invocation`,
      ),
      journal.attempts,
      false,
    );
  }
  state.agentTasks[key] = journal;
  return journal;
}

/** When a restored container has already expired, its body never executes.
 * Finish the original pending account admissions without opening an agent or
 * borrowing an attempt from a completed branch or a different loop iteration.
 */
function settleExpiredAccountAdmissions(
  run: PipelineRun,
  state: RunExecutionState,
  step: PipelineStep,
  path: string[],
  now: number,
): void {
  const key = JSON.stringify(path);
  if (step.config.type === "agent_task") {
    const journal = state.agentTasks?.[key];
    if (
      step.status !== "pending" ||
      !isAgentTaskJournal(journal) ||
      journal.stepId !== step.id ||
      !journal.failover ||
      journal.failover.deadline > now ||
      journal.attempts.some((attempt) => attempt.dispatched || !attempt.stopped)
    )
      return;
    const preparing = journal.attempts.at(-1);
    if (preparing?.status === "preparing") {
      preparing.status = "failed";
      preparing.code = "AGENT_TASK_TIMEOUT";
    }
    step.status = "failed";
    step.completedAt = new Date(now);
    step.result = {
      success: false,
      error: {
        code: "AGENT_TASK_TIMEOUT",
        message:
          "The agent task's shared account admission and execution deadline expired",
        details: { agentAttempts: copyAgentTaskAttempts(journal.attempts) },
      },
      durationMs: step.result?.durationMs ?? 0,
      retryCount: step.result?.retryCount ?? 0,
    };
    return;
  }
  const visit = (id: string, childPath: string[]) => {
    const child = run.steps.find((candidate) => candidate.id === id);
    if (child)
      settleExpiredAccountAdmissions(run, state, child, childPath, now);
  };
  if (step.config.type === "parallel") {
    const frame = state.parallelFrames?.[key];
    for (const id of step.config.config.steps) {
      const branch = frame?.branches[JSON.stringify(id)];
      if (branch && !branch.completed.includes(id))
        visit(id, [...path, id, id]);
    }
  } else if (step.config.type === "conditional") {
    const id = state.conditionalFrames?.[key]?.activeStepId;
    if (id) visit(id, [...path, id]);
  } else if (step.config.type === "loop") {
    const frame = state.loopFrames?.[key];
    if (frame?.activeStepId) {
      visit(frame.activeStepId, [
        ...path,
        String(frame.nextIteration),
        frame.activeStepId,
      ]);
    }
  }
}

function assertAgentTasksResumable(
  run: PipelineRun,
  state: RunExecutionState | undefined,
  consumed = new Set<string>(),
): void {
  const saved = state?.agentTasks;
  if (
    saved !== undefined &&
    (!saved ||
      typeof saved !== "object" ||
      Array.isArray(saved) ||
      !Object.values(saved).every(isAgentTaskJournal))
  ) {
    throw new PipelineResumeError(
      "RUN_STATE_UNAVAILABLE",
      "The saved task execution journal is invalid; inspect this run before starting replacement work",
    );
  }
  const journals = Object.values(saved ?? {});
  for (const [index, step] of run.steps.entries()) {
    if (
      step.type !== "agent_task" ||
      consumed.has(step.id) ||
      step.status === "completed" ||
      step.status === "skipped" ||
      run.executedStepIds.includes(step.id)
    ) {
      continue;
    }
    const taskJournals = journals.filter(
      (journal) => journal.stepId === step.id,
    );
    const started =
      step.startedAt !== undefined ||
      step.status === "running" ||
      taskJournals.length > 0 ||
      (saved === undefined &&
        run.error?.code === "RUN_INTERRUPTED" &&
        index <= run.currentStepIndex);
    if (
      started &&
      (taskJournals.length === 0 ||
        taskJournals.some((journal) =>
          journal.attempts.some(
            (attempt) => attempt.dispatched || !attempt.stopped,
          ),
        ))
    ) {
      throw new PipelineResumeError(
        "UNSAFE_AGENT_TASK_RESUME",
        `Agent task ${step.id} may have executed work or retained an agent. Review its attempt trace and external effects before starting a new run; Resume cannot replay this task.`,
      );
    }
  }
}

function supportsLoopCheckpoint(
  config: LoopConfig,
  steps: PipelineStep[],
): boolean {
  const supportsChild = (
    id: string,
    ancestors = new Set<string>(),
  ): boolean => {
    const step = steps.find((candidate) => candidate.id === id);
    if (!step || ancestors.has(id)) return false;
    if (step.config.type === "conditional") {
      return [
        ...step.config.config.thenSteps,
        ...(step.config.config.elseSteps ?? []),
      ].every((childId) => supportsChild(childId, new Set([...ancestors, id])));
    }
    return [
      "agent_task",
      "script",
      "webhook",
      "transform",
      "wait",
      "approval",
      "sub_pipeline",
    ].includes(step.type);
  };
  return (
    !config.parallel &&
    (config.mode === "times" || config.mode === "for_each") &&
    new Set(config.steps).size === config.steps.length &&
    config.steps.every((id) => supportsChild(id))
  );
}

function isLoopContext(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).every(isSafePipelineContextKey)
  );
}

/** Validate admission before a parallel branch can be reused after interruption. */
function assertParallelsResumable(
  run: PipelineRun,
  state: RunExecutionState | undefined,
): void {
  function reject(stepId: string, reason: string): never {
    throw new PipelineResumeError(
      "UNSAFE_PARALLEL_RESUME",
      `Parallel ${stepId} cannot resume: ${reason}. Inspect its branch checkpoints and external effects before starting replacement work.`,
    );
  }
  const frames = state?.parallelFrames;
  if (frames !== undefined && !isLoopContext(frames)) {
    reject("unknown", "the parallel checkpoint is invalid");
  }
  const steps = new Map(run.steps.map((step) => [step.id, step]));
  const stepIds = new Set(steps.keys());
  const visited = new Set<string>();
  const descendants = (id: string, found = new Set<string>()): Set<string> => {
    if (found.has(id)) return found;
    found.add(id);
    const config = steps.get(id)!.config;
    const children =
      config.type === "parallel" || config.type === "loop"
        ? config.config.steps
        : config.type === "conditional"
          ? [...config.config.thenSteps, ...(config.config.elseSteps ?? [])]
          : [];
    for (const child of children) descendants(child, found);
    return found;
  };
  const validCompletions = (value: unknown): value is string[] =>
    Array.isArray(value) &&
    value.every((id) => typeof id === "string" && stepIds.has(id)) &&
    new Set(value).size === value.length;
  const visit = (
    ids: string[],
    path: string[],
    completed: string[],
    inheritedBudget = false,
    enclosingDeadline?: number,
  ): void => {
    for (const id of ids) {
      const step = steps.get(id)!;
      const config = step.config;
      const key = JSON.stringify([...path, id]);
      if (completed.includes(id)) {
        // A consumed container cannot re-adopt abandoned descendants, including
        // after an explicit continueOnFailure. Their frames cannot cause replay.
        const prefix = `${key.slice(0, -1)},`;
        for (const savedKey of Object.keys(frames ?? {})) {
          if (savedKey === key || savedKey.startsWith(prefix))
            visited.add(savedKey);
        }
        continue;
      }
      const hasExecutionBudget = inheritedBudget || step.timeout !== undefined;
      if (config.type === "conditional") {
        const frame = state?.conditionalFrames?.[key];
        if (isConditionalExecutionFrame(frame, id, config.config, stepIds)) {
          visit(
            conditionalBranchSteps(config.config, frame.branch),
            [...path, id],
            completed,
            hasExecutionBudget,
            frame.deadline ?? enclosingDeadline,
          );
        }
        continue;
      }
      // Supported resumable loops have no parallel children. Their own guard
      // rejects unsupported interrupted invocations before this traversal.
      if (config.type !== "parallel") continue;
      const frame = frames?.[key];
      if (frame === undefined) {
        if (step.startedAt) reject(id, "its branch admission was not saved");
        continue;
      }
      visited.add(key);
      if (
        !isLoopContext(frame) ||
        !isLoopContext(frame.baseline) ||
        !isLoopContext(frame.branches) ||
        !validCompletions(frame.completedBefore) ||
        !frame.completedBefore.every((entry) => completed.includes(entry)) ||
        frame.completedBefore.includes(id) ||
        (frame.version === undefined
          ? frame.deadline !== undefined || frame.stepId !== undefined
          : frame.version !== 2 ||
            frame.stepId !== id ||
            !(
              frame.deadline === null ||
              (Number.isSafeInteger(frame.deadline) && frame.deadline! > 0)
            ))
      ) {
        reject(id, "its branch checkpoint does not match its definition");
      }
      if (
        hasExecutionBudget &&
        (frame.version !== 2 || frame.deadline === null)
      ) {
        reject(id, "its original execution deadline was not saved");
      }
      if (
        enclosingDeadline !== undefined &&
        (frame.deadline === undefined ||
          frame.deadline === null ||
          frame.deadline > enclosingDeadline)
      ) {
        reject(id, "its execution deadline exceeds the enclosing budget");
      }
      const branchKeys = new Set(
        config.config.steps.map((child) => JSON.stringify(child)),
      );
      if (
        Object.keys(frame.branches).some(
          (branchKey) => !branchKeys.has(branchKey),
        )
      ) {
        reject(id, "its checkpoint contains an unknown branch");
      }
      for (const childId of config.config.steps) {
        const child = steps.get(childId)!;
        const branch = frame.branches[JSON.stringify(childId)];
        if (branch === undefined) {
          if (
            !frame.completedBefore.includes(childId) &&
            (child.startedAt || run.executedStepIds.includes(childId))
          ) {
            reject(
              id,
              `branch ${childId} started without its admission receipt`,
            );
          }
          continue;
        }
        const allowed = descendants(childId);
        if (
          !isLoopContext(branch) ||
          !isLoopContext(branch.context) ||
          !validCompletions(branch.completed) ||
          !frame.completedBefore.every((entry) =>
            branch.completed.includes(entry),
          ) ||
          !branch.completed.every(
            (entry) =>
              run.executedStepIds.includes(entry) &&
              (frame.completedBefore.includes(entry) || allowed.has(entry)),
          ) ||
          branch.completed.includes(id)
        ) {
          reject(id, `branch ${childId} has inconsistent completion receipts`);
        }
        if (!branch.completed.includes(childId)) {
          if (run.executedStepIds.includes(childId)) {
            reject(id, `branch ${childId} lost its durable completion receipt`);
          }
          if (
            child.startedAt &&
            (child.type === "script" || child.type === "webhook")
          ) {
            reject(
              id,
              `unfinished ${child.type} step ${childId} may have executed external work`,
            );
          }
        }
        visit(
          [childId],
          [...path, id, childId],
          branch.completed,
          hasExecutionBudget,
          frame.deadline ?? enclosingDeadline,
        );
      }
    }
  };
  visit(getRootStepIds(run.steps), [], run.executedStepIds);
  if (Object.keys(frames ?? {}).some((key) => !visited.has(key))) {
    reject(
      "unknown",
      "a checkpoint does not belong to an unfinished parallel invocation",
    );
  }
}

function conditionalBranchSteps(
  config: ConditionalConfig,
  branch: "then" | "else",
): string[] {
  return branch === "then" ? config.thenSteps : (config.elseSteps ?? []);
}

function isConditionalExecutionFrame(
  value: unknown,
  stepId: string,
  config: ConditionalConfig,
  stepIds: Set<string>,
): value is ConditionalExecutionFrame {
  if (!value || typeof value !== "object") return false;
  const frame = value as ConditionalExecutionFrame;
  if (frame.branch !== "then" && frame.branch !== "else") return false;
  const selected = conditionalBranchSteps(config, frame.branch);
  return (
    ((frame.version === 1 && frame.deadline === undefined) ||
      (frame.version === 2 &&
        (frame.deadline === null ||
          (Number.isSafeInteger(frame.deadline) && frame.deadline! > 0)))) &&
    frame.stepId === stepId &&
    Array.isArray(frame.completedBefore) &&
    frame.completedBefore.every((id) => stepIds.has(id) && id !== stepId) &&
    new Set(frame.completedBefore).size === frame.completedBefore.length &&
    ((frame.context === undefined && frame.completed === undefined) ||
      (isLoopContext(frame.context) &&
        Array.isArray(frame.completed) &&
        frame.completed.every((id) => stepIds.has(id) && id !== stepId) &&
        new Set(frame.completed).size === frame.completed.length &&
        frame.completedBefore.every((id) => frame.completed!.includes(id)))) &&
    Array.isArray(frame.completedChildren) &&
    isDeepStrictEqual(
      frame.completedChildren,
      selected.filter((id) => frame.completedChildren.includes(id)),
    ) &&
    (frame.activeStepId === null ||
      (typeof frame.activeStepId === "string" &&
        frame.activeStepId ===
          selected.find((id) => !frame.completedChildren.includes(id))))
  );
}

/** Decisions and child receipts must belong to the saved, immutable branch. */
function assertConditionalsResumable(
  run: PipelineRun,
  state: RunExecutionState | undefined,
): void {
  function reject(stepId: string, reason: string): never {
    throw new PipelineResumeError(
      "UNSAFE_CONDITIONAL_RESUME",
      `Conditional ${stepId} cannot resume: ${reason}. Inspect its chosen branch and external effects before starting replacement work.`,
    );
  }
  const frames = state?.conditionalFrames;
  if (frames !== undefined && !isLoopContext(frames)) {
    reject("unknown", "the branch checkpoint is invalid");
  }
  const steps = new Map(run.steps.map((step) => [step.id, step]));
  const stepIds = new Set(steps.keys());
  const reachable = new Set<string>();
  const locations = new Map<
    string,
    {
      stepId: string;
      config: ConditionalConfig;
      path: string[];
      parents: Array<{ frameKey: string; branchKey: string }>;
      loop?: { frameKey: string; childId: string };
      hasExecutionBudget: boolean;
    }
  >();
  const visit = (
    ids: string[],
    path: string[],
    parents: Array<{ frameKey: string; branchKey: string }>,
    loop?: { frameKey: string; childId: string },
    inheritedBudget = false,
  ): void => {
    for (const id of ids) {
      const step = steps.get(id)!;
      const hasExecutionBudget = inheritedBudget || step.timeout !== undefined;
      if (step.config.type === "conditional") {
        const key = JSON.stringify([...path, id]);
        const config = step.config.config;
        reachable.add(id);
        locations.set(key, {
          stepId: id,
          config,
          path,
          parents,
          ...(loop && { loop }),
          hasExecutionBudget,
        });
        const frame = frames?.[key];
        if (isConditionalExecutionFrame(frame, id, config, stepIds)) {
          visit(
            loop
              ? frame.activeStepId
                ? [frame.activeStepId]
                : []
              : conditionalBranchSteps(config, frame.branch),
            [...path, id],
            parents,
            loop,
            hasExecutionBudget,
          );
        }
      } else if (step.config.type === "parallel") {
        const frameKey = JSON.stringify([...path, id]);
        for (const childId of step.config.config.steps) {
          visit(
            [childId],
            [...path, id, childId],
            [...parents, { frameKey, branchKey: JSON.stringify(childId) }],
            loop,
            hasExecutionBudget,
          );
        }
      } else if (step.config.type === "loop") {
        const frameKey = JSON.stringify([...path, id]);
        const frame = state?.loopFrames?.[frameKey];
        if (
          !loop &&
          supportsLoopCheckpoint(step.config.config, run.steps) &&
          isLoopExecutionFrame(frame, id, step.config.config, stepIds) &&
          frame.activeStepId
        ) {
          visit(
            [frame.activeStepId],
            [...path, id, String(frame.nextIteration)],
            parents,
            { frameKey, childId: frame.activeStepId },
            hasExecutionBudget,
          );
        }
      }
    }
  };
  visit(getRootStepIds(run.steps), [], []);
  const assertParallelChildren = (
    conditionalId: string,
    step: PipelineStep,
    path: string[],
  ): void => {
    if (step.config.type !== "parallel") return;
    const key = JSON.stringify([...path, step.id]);
    const frame = state?.parallelFrames?.[key];
    if (
      !isLoopContext(frame?.baseline) ||
      !isLoopContext(frame?.branches) ||
      !Array.isArray(frame?.completedBefore) ||
      !frame.completedBefore.every((id) => stepIds.has(id))
    ) {
      reject(
        conditionalId,
        `parallel step ${step.id} has no valid branch checkpoint`,
      );
    }
    for (const childId of step.config.config.steps) {
      const child = steps.get(childId)!;
      const branch = frame.branches[JSON.stringify(childId)];
      if (branch === undefined) {
        if (child.startedAt && !frame.completedBefore.includes(childId)) {
          reject(
            conditionalId,
            `parallel child ${childId} started without a branch receipt`,
          );
        }
        continue;
      }
      if (
        !isLoopContext(branch?.context) ||
        !Array.isArray(branch?.completed) ||
        !branch.completed.every((id) => stepIds.has(id))
      ) {
        reject(
          conditionalId,
          `parallel child ${childId} has an invalid branch receipt`,
        );
      }
      if (branch.completed.includes(childId)) continue;
      if (run.executedStepIds.includes(childId)) {
        reject(
          conditionalId,
          `parallel child ${childId} has inconsistent completion receipts`,
        );
      }
      if (!child.startedAt) continue;
      if (child.type === "script" || child.type === "webhook") {
        reject(
          conditionalId,
          `unfinished ${child.type} step ${childId} may have executed external work`,
        );
      }
      assertParallelChildren(conditionalId, child, [...path, step.id, childId]);
    }
  };
  const checkpointed = new Set<string>();
  for (const [key, frame] of Object.entries(frames ?? {})) {
    const location = locations.get(key);
    if (
      !location ||
      !isConditionalExecutionFrame(
        frame,
        location.stepId,
        location.config,
        stepIds,
      )
    ) {
      reject(
        location?.stepId ?? "unknown",
        "the branch checkpoint does not match its definition and invocation path",
      );
    }
    let completed = run.executedStepIds;
    for (const parent of location.parents) {
      const parallel = state?.parallelFrames?.[parent.frameKey];
      const branch = parallel?.branches?.[parent.branchKey];
      if (
        !isLoopContext(parallel?.baseline) ||
        !isLoopContext(branch?.context) ||
        !Array.isArray(branch?.completed) ||
        !branch.completed.every((id) => stepIds.has(id)) ||
        branch.completed.includes(location.stepId)
      ) {
        reject(
          location.stepId,
          "its owning parallel branch checkpoint is missing or inconsistent",
        );
      }
      completed = branch.completed;
    }
    const selected = conditionalBranchSteps(location.config, frame.branch);
    if (location.loop) {
      const iteration = state?.loopFrames?.[location.loop.frameKey];
      if (
        !iteration ||
        iteration.activeStepId !== location.loop.childId ||
        !isLoopContext(frame.context) ||
        !Array.isArray(frame.completed)
      ) {
        reject(
          location.stepId,
          "its iteration has no matching branch context and completion receipts",
        );
      }
      completed = frame.completed;
    }
    if (
      location.hasExecutionBudget &&
      (frame.version !== 2 || frame.deadline === null)
    ) {
      reject(location.stepId, "its original execution deadline was not saved");
    }
    if (
      completed.includes(location.stepId) ||
      !frame.completedBefore.every((id) => completed.includes(id)) ||
      !isDeepStrictEqual(
        frame.completedChildren,
        selected.filter((id) => completed.includes(id)),
      )
    ) {
      reject(
        location.stepId,
        "its chosen branch completion receipts are inconsistent",
      );
    }
    checkpointed.add(location.stepId);
    if (frame.activeStepId === null) {
      const next = steps.get(
        selected.find((id) => !frame.completedChildren.includes(id)) ?? "",
      );
      if (
        next?.startedAt &&
        (next.status === "running" || next.status === "pending")
      ) {
        reject(
          location.stepId,
          `step ${next.id} started without a branch dispatch receipt`,
        );
      }
      continue;
    }
    const active = steps.get(frame.activeStepId)!;
    if (active.type === "script" || active.type === "webhook") {
      reject(
        location.stepId,
        `unfinished ${active.type} step ${active.id} may have executed external work`,
      );
    }
    if (active.type === "agent_task") {
      const task =
        state?.agentTasks?.[
          JSON.stringify([...location.path, location.stepId, active.id])
        ];
      if (
        !isAgentTaskJournal(task) ||
        task.stepId !== active.id ||
        task.attempts.some((attempt) => attempt.dispatched || !attempt.stopped)
      ) {
        reject(
          location.stepId,
          `agent task ${active.id} may have executed work or retained an agent`,
        );
      }
    }
    assertParallelChildren(location.stepId, active, [
      ...location.path,
      location.stepId,
    ]);
  }
  for (const [key, location] of locations) {
    if (location.loop && frames?.[key] === undefined) {
      reject(
        location.stepId,
        "its current iteration has no durable branch decision",
      );
    }
  }
  for (const step of run.steps) {
    if (
      step.type === "conditional" &&
      reachable.has(step.id) &&
      step.startedAt &&
      step.status !== "completed" &&
      step.status !== "skipped" &&
      !run.executedStepIds.includes(step.id) &&
      !checkpointed.has(step.id)
    ) {
      reject(step.id, "no durable branch decision was saved");
    }
  }
}

function isLoopExecutionFrame(
  value: unknown,
  stepId: string,
  config: LoopConfig,
  stepIds: Set<string>,
): value is LoopExecutionFrame {
  if (!value || typeof value !== "object") return false;
  const frame = value as LoopExecutionFrame;
  return (
    ((frame.version === 1 && frame.deadline === undefined) ||
      (frame.version === 2 &&
        (frame.deadline === null ||
          (Number.isSafeInteger(frame.deadline) && frame.deadline! > 0)))) &&
    frame.stepId === stepId &&
    frame.mode === config.mode &&
    Number.isSafeInteger(frame.total) &&
    frame.total >= 0 &&
    frame.total <= config.maxIterations &&
    (frame.mode === "times"
      ? frame.total === Math.min(config.count ?? 0, config.maxIterations) &&
        frame.items === undefined
      : Array.isArray(frame.items) && frame.items.length === frame.total) &&
    Number.isSafeInteger(frame.nextIteration) &&
    frame.nextIteration >= 0 &&
    frame.nextIteration <= frame.total &&
    typeof frame.iterationStarted === "boolean" &&
    (frame.nextIteration < frame.total || !frame.iterationStarted) &&
    Array.isArray(frame.results) &&
    frame.results.length === frame.nextIteration &&
    isLoopContext(frame.context) &&
    Array.isArray(frame.completedBefore) &&
    frame.completedBefore.every((id) => stepIds.has(id) && id !== stepId) &&
    new Set(frame.completedBefore).size === frame.completedBefore.length &&
    Array.isArray(frame.completedChildren) &&
    frame.completedChildren.length <= config.steps.length &&
    frame.completedChildren.every((id, index) => id === config.steps[index]) &&
    (frame.activeStepId === null ||
      (typeof frame.activeStepId === "string" &&
        frame.activeStepId === config.steps[frame.completedChildren.length])) &&
    (frame.iterationStarted ||
      (frame.completedChildren.length === 0 && frame.activeStepId === null)) &&
    Array.isArray(frame.bindings) &&
    frame.bindings.length === 2 &&
    frame.bindings.every(
      (binding, index) =>
        binding &&
        binding.key === [config.itemVariable, config.indexVariable][index] &&
        typeof binding.present === "boolean",
    )
  );
}

/** Resolve the owning branch from the immutable definition, not saved keys. */
function assertLoopsResumable(
  run: PipelineRun,
  state: RunExecutionState | undefined,
): void {
  function reject(stepId: string, reason: string): never {
    throw new PipelineResumeError(
      "UNSAFE_LOOP_RESUME",
      `Loop ${stepId} cannot resume: ${reason}. Inspect completed iterations and external effects before starting replacement work.`,
    );
  }
  const locations = new Map<
    string,
    {
      stepId: string;
      config: LoopConfig;
      path: string[];
      parents: Array<{ frameKey: string; branchKey: string }>;
      hasExecutionBudget: boolean;
    }
  >();
  const steps = new Map(run.steps.map((step) => [step.id, step]));
  const visit = (
    ids: string[],
    path: string[],
    parents: Array<{ frameKey: string; branchKey: string }>,
    inheritedBudget = false,
  ): void => {
    for (const id of ids) {
      const step = steps.get(id)!;
      const config = step.config;
      const hasExecutionBudget = inheritedBudget || step.timeout !== undefined;
      if (config.type === "loop") {
        if (supportsLoopCheckpoint(config.config, run.steps)) {
          locations.set(JSON.stringify([...path, id]), {
            stepId: id,
            config: config.config,
            path,
            parents,
            hasExecutionBudget,
          });
        }
        // Nested loop invocations have no resumable frame in this version.
      } else if (config.type === "parallel") {
        const frameKey = JSON.stringify([...path, id]);
        for (const childId of config.config.steps) {
          visit(
            [childId],
            [...path, id, childId],
            [...parents, { frameKey, branchKey: JSON.stringify(childId) }],
            hasExecutionBudget,
          );
        }
      } else if (config.type === "conditional") {
        const frame = state?.conditionalFrames?.[JSON.stringify([...path, id])];
        if (
          isConditionalExecutionFrame(
            frame,
            id,
            config.config,
            new Set(steps.keys()),
          )
        ) {
          visit(
            conditionalBranchSteps(config.config, frame.branch),
            [...path, id],
            parents,
            hasExecutionBudget,
          );
        }
      }
    }
  };
  visit(getRootStepIds(run.steps), [], []);
  const frames = state?.loopFrames;
  if (frames !== undefined && !isLoopContext(frames)) {
    reject("unknown", "the iteration checkpoint is invalid");
  }
  const checkpointed = new Set<string>();
  for (const [key, frame] of Object.entries(frames ?? {})) {
    const location = locations.get(key);
    if (
      !location ||
      !isLoopExecutionFrame(
        frame,
        location.stepId,
        location.config,
        new Set(steps.keys()),
      )
    ) {
      reject(
        location?.stepId ?? "unknown",
        "the iteration checkpoint does not match its definition",
      );
    }
    if (
      location.hasExecutionBudget &&
      (frame.version !== 2 || frame.deadline === null)
    ) {
      reject(location.stepId, "its original execution deadline was not saved");
    }
    for (const parent of location.parents) {
      const parallel = state?.parallelFrames?.[parent.frameKey];
      const branch = parallel?.branches?.[parent.branchKey];
      if (
        !isLoopContext(parallel?.baseline) ||
        !isLoopContext(branch?.context) ||
        !Array.isArray(branch?.completed) ||
        branch.completed.includes(location.stepId)
      ) {
        reject(
          location.stepId,
          "its owning parallel branch checkpoint is missing or inconsistent",
        );
      }
    }
    checkpointed.add(location.stepId);
    if (frame.activeStepId === null) {
      const next = steps.get(
        location.config.steps[frame.completedChildren.length] ?? "",
      );
      if (
        frame.iterationStarted &&
        next?.startedAt &&
        (next.status === "running" || next.status === "pending")
      ) {
        reject(
          location.stepId,
          `step ${next.id} started without a matching active iteration marker`,
        );
      }
      continue;
    }
    const active = steps.get(frame.activeStepId)!;
    if (active.type === "script" || active.type === "webhook") {
      reject(
        location.stepId,
        `unfinished ${active.type} step ${active.id} may have executed external work`,
      );
    }
    if (active.type === "agent_task") {
      const task =
        state?.agentTasks?.[
          JSON.stringify([
            ...location.path,
            location.stepId,
            String(frame.nextIteration),
            active.id,
          ])
        ];
      if (
        !isAgentTaskJournal(task) ||
        task.stepId !== active.id ||
        task.attempts.some((attempt) => attempt.dispatched || !attempt.stopped)
      ) {
        reject(
          location.stepId,
          `agent task ${active.id} may have executed work or retained an agent`,
        );
      }
    }
  }
  for (const step of run.steps) {
    if (
      step.type === "loop" &&
      step.startedAt &&
      step.status !== "completed" &&
      step.status !== "skipped" &&
      !checkpointed.has(step.id)
    ) {
      reject(step.id, "no supported iteration checkpoint was saved");
    }
  }
}

function subPipelineRecoveryError(message: string): PipelineResumeError {
  return new PipelineResumeError("UNSAFE_SUB_PIPELINE_RESUME", message);
}

function isPipelineRunTree(value: unknown): value is PipelineRunTree {
  if (!isLoopContext(value)) return false;
  const tree = value as unknown as PipelineRunTree;
  if (
    tree.version !== 1 ||
    typeof tree.rootRunId !== "string" ||
    !tree.rootRunId ||
    !Array.isArray(tree.ancestry) ||
    tree.ancestry.length === 0 ||
    tree.ancestry.length > MAX_PIPELINE_TREE_DEPTH
  )
    return false;
  return (
    tree.ancestry.every(
      (entry) =>
        isLoopContext(entry) &&
        typeof entry.runId === "string" &&
        entry.runId.length > 0 &&
        typeof entry.pipelineId === "string" &&
        entry.pipelineId.length > 0 &&
        Number.isSafeInteger(entry.pipelineVersion) &&
        entry.pipelineVersion > 0,
    ) &&
    tree.ancestry[0]?.runId === tree.rootRunId &&
    new Set(tree.ancestry.map((entry) => entry.runId)).size ===
      tree.ancestry.length &&
    new Set(tree.ancestry.map((entry) => entry.pipelineId)).size ===
      tree.ancestry.length
  );
}

/** Called under the child admission write transaction, before any child work. */
function admitPipelineChildTree(
  parentRun: PipelineRun,
  state: RunExecutionState,
  child: PipelineRun,
): PipelineRunTree {
  const tree = state.tree;
  const current = Array.isArray(tree?.ancestry)
    ? tree.ancestry.at(-1)
    : undefined;
  if (
    !isPipelineRunTree(tree) ||
    current?.runId !== parentRun.id ||
    current.pipelineId !== parentRun.pipelineId ||
    current.pipelineVersion !== parentRun.pipelineVersion ||
    (state.parentInvocation !== undefined
      ? !isSubPipelineInvocation(state.parentInvocation) ||
        !isDeepStrictEqual(state.parentInvocation.tree, tree)
      : tree.ancestry.length !== 1)
  ) {
    throw new PipelineExecutionError(
      "PIPELINE_TREE_UNAVAILABLE",
      "The saved run has no verified admission ancestry. Resume may reuse an admitted child but cannot launch new child work.",
    );
  }
  if (tree.ancestry.some((entry) => entry.pipelineId === child.pipelineId)) {
    throw new PipelineExecutionError(
      "RECURSIVE_PIPELINE",
      `Pipeline ${child.pipelineId} already appears in this run's ancestry. Recursive child admission is not allowed.`,
    );
  }
  if (tree.ancestry.length >= MAX_PIPELINE_TREE_DEPTH) {
    throw new PipelineExecutionError(
      "PIPELINE_DEPTH_LIMIT",
      `This workflow reached the ${MAX_PIPELINE_TREE_DEPTH}-run nesting limit. No additional child was admitted.`,
    );
  }
  const root = tree.ancestry[0]!;
  let budget: PipelineTreeBudget | undefined;
  try {
    budget = kvGet<PipelineTreeBudget>(
      PIPELINE_ADMISSION_NAMESPACE,
      tree.rootRunId,
      { required: true },
    );
  } catch {
    throw new PipelineExecutionError(
      "PIPELINE_TREE_UNAVAILABLE",
      "The workflow's durable admission budget could not be read. No additional child was admitted.",
    );
  }
  if (
    !budget ||
    budget.version !== 1 ||
    budget.rootPipelineId !== root.pipelineId ||
    budget.rootPipelineVersion !== root.pipelineVersion ||
    !Number.isSafeInteger(budget.admittedRuns) ||
    budget.admittedRuns < tree.ancestry.length ||
    budget.admittedRuns > MAX_PIPELINE_TREE_RUNS
  ) {
    throw new PipelineExecutionError(
      "PIPELINE_TREE_UNAVAILABLE",
      "The workflow's durable admission budget is missing or invalid. It cannot be replaced with a fresh budget.",
    );
  }
  if (budget.admittedRuns >= MAX_PIPELINE_TREE_RUNS) {
    throw new PipelineExecutionError(
      "PIPELINE_TREE_LIMIT",
      `This workflow already admitted its maximum of ${MAX_PIPELINE_TREE_RUNS} runs. No additional child was admitted.`,
    );
  }
  kvSet(
    PIPELINE_ADMISSION_NAMESPACE,
    tree.rootRunId,
    {
      ...budget,
      admittedRuns: budget.admittedRuns + 1,
    },
    { required: true },
  );
  return {
    version: 1,
    rootRunId: tree.rootRunId,
    ancestry: [
      ...structuredClone(tree.ancestry),
      {
        runId: child.id,
        pipelineId: child.pipelineId,
        pipelineVersion: child.pipelineVersion,
      },
    ],
  };
}

function resolveSubPipelineInputs(
  config: SubPipelineConfig,
  context: Record<string, unknown>,
): Record<string, unknown> {
  const inputs: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config.inputs)) {
    setContextKey(
      inputs,
      key,
      typeof value === "string" ? substituteVariables(value, context) : value,
    );
  }
  // Receipts and trigger parameters use the same durable JSON representation.
  return JSON.parse(JSON.stringify(inputs)) as Record<string, unknown>;
}

function isSubPipelineInvocation(
  value: unknown,
): value is SubPipelineInvocation {
  if (!isLoopContext(value)) return false;
  const invocation = value as unknown as SubPipelineInvocation;
  return (
    invocation.version === 1 &&
    invocation.parentRunId !== invocation.childRunId &&
    [
      invocation.parentRunId,
      invocation.parentPipelineId,
      invocation.invocationKey,
      invocation.stepId,
      invocation.childRunId,
      invocation.pipelineId,
    ].every((id) => typeof id === "string" && id.length > 0) &&
    [invocation.parentPipelineVersion, invocation.pipelineVersion].every(
      (version) => Number.isSafeInteger(version) && version > 0,
    ) &&
    typeof invocation.definitionHash === "string" &&
    /^[a-f0-9]{64}$/.test(invocation.definitionHash) &&
    isLoopContext(invocation.inputs) &&
    isLoopContext(invocation.initialContext) &&
    typeof invocation.waitForCompletion === "boolean" &&
    (invocation.deadlineFromStep === undefined ||
      typeof invocation.deadlineFromStep === "boolean") &&
    Number.isSafeInteger(invocation.startedAt) &&
    invocation.startedAt > 0 &&
    Number.isSafeInteger(invocation.deadline) &&
    invocation.deadline > 0
  );
}

/** Read the exact child without changing its owner or consulting stale caches. */
function readSubPipelineChild(invocation: SubPipelineInvocation): {
  run: PipelineRun;
  definition: RunDefinition;
  executionState: RunExecutionState;
} {
  const row = sqlite
    .query("SELECT * FROM pipeline_runs WHERE id = ?")
    .get(invocation.childRunId) as Record<string, unknown> | null;
  const snapshot = sqlite
    .query("SELECT * FROM pipeline_run_snapshots WHERE run_id = ?")
    .get(invocation.childRunId) as Record<string, unknown> | null;
  if (!row || !snapshot) {
    throw subPipelineRecoveryError(
      `The admitted child ${invocation.childRunId} is unavailable. Resume cannot create a replacement.`,
    );
  }
  const steps = sqlite
    .query(
      "SELECT * FROM pipeline_step_results WHERE run_id = ? ORDER BY rowid",
    )
    .all(invocation.childRunId) as Array<Record<string, unknown>>;
  const child = decodeStoredRun(row, steps, snapshot);
  if (
    !child.definition ||
    child.run.pipelineId !== invocation.pipelineId ||
    child.run.pipelineVersion !== invocation.pipelineVersion ||
    createHash("sha256")
      .update(JSON.stringify(child.definition))
      .digest("hex") !== invocation.definitionHash ||
    child.run.startedAt.getTime() !== invocation.startedAt ||
    child.run.triggeredBy.type !== "api" ||
    child.run.triggeredBy.id !== invocation.parentRunId ||
    !isDeepStrictEqual(child.run.triggerParams, invocation.inputs) ||
    !isDeepStrictEqual(child.executionState.parentInvocation, invocation) ||
    (invocation.tree !== undefined &&
      !isDeepStrictEqual(child.executionState.tree, invocation.tree)) ||
    ["workspaceId", "workingDirectory"].some(
      (key) =>
        !isDeepStrictEqual(
          child.run.context[key],
          invocation.initialContext[key],
        ),
    )
  ) {
    throw subPipelineRecoveryError(
      `Child ${invocation.childRunId} does not match its saved parent, definition, inputs, or workspace. Inspect the admission receipt before continuing.`,
    );
  }
  return { ...child, definition: child.definition };
}

function assertSubPipelineInvocation(
  invocation: unknown,
  run: PipelineRun,
  step: PipelineStep,
  key: string,
  context: Record<string, unknown>,
): asserts invocation is SubPipelineInvocation {
  const config = step.config;
  if (
    !isSubPipelineInvocation(invocation) ||
    config.type !== "sub_pipeline" ||
    invocation.parentRunId !== run.id ||
    invocation.parentPipelineId !== run.pipelineId ||
    invocation.parentPipelineVersion !== run.pipelineVersion ||
    invocation.invocationKey !== key ||
    invocation.stepId !== step.id ||
    invocation.pipelineId !== config.config.pipelineId ||
    (config.config.version !== undefined &&
      invocation.pipelineVersion !== config.config.version) ||
    invocation.waitForCompletion !==
      (config.config.waitForCompletion !== false) ||
    !isDeepStrictEqual(
      invocation.inputs,
      resolveSubPipelineInputs(config.config, context),
    )
  ) {
    throw subPipelineRecoveryError(
      `Sub-pipeline ${step.id} has no matching durable admission for this invocation. Resume cannot launch a child that might repeat completed work.`,
    );
  }
}

/** Explicit Resume must not repeat an unfinished external operation. */
function assertExternalStepsResumable(
  run: PipelineRun,
  consumed: ReadonlySet<string>,
): void {
  const unfinished = run.steps.find(
    (step) =>
      (step.type === "script" || step.type === "webhook") &&
      step.startedAt &&
      !consumed.has(step.id) &&
      step.status !== "completed" &&
      step.status !== "skipped",
  );
  if (unfinished) {
    throw new PipelineResumeError(
      "UNSAFE_EXTERNAL_STEP_RESUME",
      `The unfinished ${unfinished.type} step ${unfinished.id} may have executed external work. Inspect its effects before starting replacement work; Resume cannot replay this step.`,
    );
  }
}

/** Existing task and loop guards also apply when resuming through a parent. */
function assertSubPipelineChildResumable(
  child: ReturnType<typeof readSubPipelineChild>,
  visited: Set<string>,
): void {
  const { run, executionState } = child;
  if (executionState.cleanupError) {
    throw subPipelineRecoveryError(
      `Child ${run.id} has unconfirmed cleanup. Review its owned execution before resuming its parent.`,
    );
  }
  const abandoned =
    run.status === "running" &&
    !activeRunExecutions.has(run.id) &&
    isRunOwnerGone(executionState.owner);
  if (run.status !== "paused" && !abandoned) {
    if (
      ["completed", "failed", "cancelled"].includes(run.status) &&
      executionState.executionSettled !== true &&
      !activeRunExecutions.has(run.id)
    ) {
      throw subPipelineRecoveryError(
        `Child ${run.id} has no terminal cleanup receipt.`,
      );
    }
    return;
  }
  assertRunMutationOwnership(executionState.owner);
  try {
    assertLoopsResumable(run, executionState);
    assertConditionalsResumable(run, executionState);
    assertParallelsResumable(run, executionState);
    const consumed = assertSubPipelinesResumable(run, executionState, visited);
    assertAgentTasksResumable(run, executionState, consumed);
    assertExternalStepsResumable(run, consumed);
  } catch (error) {
    throw subPipelineRecoveryError(
      `Child ${run.id} cannot safely resume: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Resolve the current invocation from saved branch and iteration ownership. */
function assertSubPipelinesResumable(
  run: PipelineRun,
  state: RunExecutionState,
  visited = new Set<string>(),
): Set<string> {
  if (visited.has(run.id) || visited.size >= 64) {
    throw subPipelineRecoveryError(
      "The saved child ownership chain is cyclic or too deep.",
    );
  }
  visited.add(run.id);
  const journals = state.subPipelines;
  if (
    journals !== undefined &&
    (!isLoopContext(journals) ||
      !Object.values(journals).every(isSubPipelineInvocation) ||
      new Set(Object.values(journals).map((entry) => entry.childRunId)).size !==
        Object.keys(journals).length)
  ) {
    throw subPipelineRecoveryError(
      "The saved child admission journal is invalid.",
    );
  }
  if (
    state.detachedSubPipelines !== undefined &&
    (!Array.isArray(state.detachedSubPipelines) ||
      state.detachedSubPipelines.some(
        (key) =>
          typeof key !== "string" ||
          !journals?.[key] ||
          journals[key].waitForCompletion,
      ))
  ) {
    throw subPipelineRecoveryError(
      "The saved child handoff receipts are invalid.",
    );
  }
  const checked = new Set<string>();
  const steps = new Map(run.steps.map((step) => [step.id, step]));
  const consumed = new Set<string>();
  const markConsumed = (ids: string[]): void => {
    for (const id of ids) {
      if (consumed.has(id)) continue;
      consumed.add(id);
      const config = steps.get(id)!.config;
      if (config.type === "conditional") {
        markConsumed([
          ...config.config.thenSteps,
          ...(config.config.elseSteps ?? []),
        ]);
      } else if (config.type === "parallel" || config.type === "loop") {
        markConsumed(config.config.steps);
      }
    }
  };
  const visit = (
    ids: string[],
    path: string[],
    context: Record<string, unknown>,
    completed: readonly string[],
  ): void => {
    for (const id of ids) {
      const step = steps.get(id)!;
      if (completed.includes(id)) {
        // A consumed container (including explicit continueOnFailure) cannot
        // re-adopt an abandoned descendant whose decision frame was cleared.
        markConsumed([id]);
        continue;
      }
      const key = JSON.stringify([...path, id]);
      if (step.config.type === "sub_pipeline" && step.startedAt) {
        const invocation = journals?.[key];
        assertSubPipelineInvocation(invocation, run, step, key, context);
        const child = readSubPipelineChild(invocation);
        // A detached admission still belongs to the parent until its handoff
        // result commits. A never-started child must run before that handoff.
        if (
          invocation.waitForCompletion ||
          !state.detachedSubPipelines?.includes(key)
        )
          assertSubPipelineChildResumable(child, new Set(visited));
        checked.add(id);
      } else if (step.config.type === "parallel") {
        const frame = state.parallelFrames?.[key];
        for (const childId of step.config.config.steps) {
          const branch = frame?.branches?.[JSON.stringify(childId)];
          if (
            branch &&
            isLoopContext(branch.context) &&
            Array.isArray(branch.completed)
          )
            visit(
              [childId],
              [...path, id, childId],
              branch.context,
              branch.completed,
            );
        }
      } else if (step.config.type === "loop") {
        const frame = state.loopFrames?.[key];
        if (frame?.activeStepId) {
          visit(
            [frame.activeStepId],
            [...path, id, String(frame.nextIteration)],
            frame.context,
            frame.completedChildren,
          );
        }
      } else if (step.config.type === "conditional") {
        const frame = state.conditionalFrames?.[key];
        if (
          isConditionalExecutionFrame(
            frame,
            id,
            step.config.config,
            new Set(steps.keys()),
          )
        ) {
          markConsumed(frame.completedChildren);
          visit(
            frame.completed
              ? frame.activeStepId
                ? [frame.activeStepId]
                : []
              : conditionalBranchSteps(step.config.config, frame.branch),
            [...path, id],
            frame.context ?? context,
            frame.completed ?? completed,
          );
        }
      }
    }
  };
  visit(getRootStepIds(run.steps), [], run.context, run.executedStepIds);
  for (const step of run.steps) {
    if (
      step.type === "sub_pipeline" &&
      step.startedAt &&
      !["completed", "skipped"].includes(step.status) &&
      !consumed.has(step.id) &&
      !checked.has(step.id)
    ) {
      throw subPipelineRecoveryError(
        `Sub-pipeline ${step.id} has no supported current invocation checkpoint. Inspect its child before starting replacement work.`,
      );
    }
  }
  return consumed;
}

const APPROVAL_FAILURE_CODES = new Set([
  "APPROVAL_REJECTED",
  "APPROVAL_TIMEOUT",
  "INVALID_APPROVAL_CONFIG",
]);

/**
 * Calculate delay for retry with exponential backoff.
 */
function calculateRetryDelay(
  attemptNumber: number,
  policy: RetryPolicy,
): number {
  const multiplier = policy.multiplier ?? 2;
  const delay = policy.initialDelay * multiplier ** attemptNumber;
  // Add jitter (10% random variation)
  const jitter = delay * 0.1 * Math.random();
  return Math.min(delay + jitter, policy.maxDelay);
}

/**
 * Error wrapper that preserves retry count for error handling.
 */
class RetryError extends Error {
  public readonly originalCause: unknown;
  public readonly retryCount: number;

  constructor(cause: unknown, retryCount: number) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "RetryError";
    this.originalCause = cause;
    this.retryCount = retryCount;
  }
}

/**
 * Execute a function with retry logic.
 */
async function withRetry<T>(
  fn: () => Promise<T>,
  policy: RetryPolicy,
  isRetryable: (error: unknown) => boolean,
  signal?: AbortSignal,
): Promise<{ result: T; retryCount: number }> {
  let lastError: unknown;
  let retryCount = 0;

  for (let attempt = 0; attempt <= policy.maxRetries; attempt++) {
    if (signal?.aborted) {
      throw new RetryError(new Error("Execution cancelled"), retryCount);
    }

    try {
      const result = await fn();
      return { result, retryCount };
    } catch (error) {
      lastError = error;

      // Check if we should retry
      if (
        !signal?.aborted &&
        attempt < policy.maxRetries &&
        isRetryable(error)
      ) {
        retryCount++;
        const delay = calculateRetryDelay(attempt, policy);
        try {
          await sleep(delay, signal);
        } catch (error) {
          throw new RetryError(error, retryCount);
        }
      } else {
        // Wrap error with retry count for proper reporting
        throw new RetryError(error, retryCount);
      }
    }
  }

  throw new RetryError(lastError, retryCount);
}

// ============================================================================
// Step Executors
// ============================================================================

/** Build the same durable attachment used by interactive Send. The task owns a
 * private capability; public context operations remain excluded from its session.
 */
async function prepareAgentTaskContext(
  agentId: string,
  owner: symbol,
  configured: NonNullable<AgentTaskConfig["contextPack"]>,
  prompt: string,
  context: Record<string, unknown>,
  signal: AbortSignal,
): Promise<SavedContextPack> {
  const parsed = ContextPackOptionsSchema.safeParse({
    ...configured,
    taskContext:
      configured.taskContext === undefined
        ? prompt
        : substituteVariables(configured.taskContext, context),
    searchQuery:
      configured.searchQuery === undefined
        ? prompt
        : substituteVariables(configured.searchQuery, context),
  });
  if (!parsed.success) {
    throw new ContextPackError(
      "INVALID_CONTEXT_PACK",
      `The expanded context retrieval options are invalid: ${parsed.error.message}`,
      400,
    );
  }
  const options = parsed.data;
  return withAgentContextMutation(
    agentId,
    async (assertCurrent) => {
      const prepare = async (): Promise<SavedContextPack> => {
        const binding = await getAgentContextPackBinding(agentId, owner);
        assertCurrent();
        if (binding.contextTokens === null) {
          throw new ContextPackError(
            "CONTEXT_PACK_UNSUPPORTED",
            "The task driver cannot report active context usage for a safe attachment",
          );
        }
        const available =
          binding.maxTokens -
          binding.contextTokens -
          getContextPackPromptOverhead(prompt);
        if (available < 1000) {
          throw new ContextPackError(
            "CONTEXT_PACK_TOO_LARGE",
            "The complete task leaves too little space for a context pack and response reserve",
          );
        }
        const request = {
          ...options,
          sessionId: agentId,
          model: binding.model,
          workingDirectory: binding.workingDirectory,
          maxTokens: Math.min(options.maxTokens ?? 16000, available),
        } as ContextPackRequest;
        const pack = await buildContextPack(request);
        assertCurrent();
        const current = await getAgentContextPackBinding(agentId, owner);
        assertCurrent();
        if (!isDeepStrictEqual(binding, current)) {
          throw new ContextPackError(
            "CONTEXT_PACK_STALE",
            "The task agent changed while its reference sources were being retrieved",
          );
        }
        const failedSources = Object.entries(pack.metadata.sources)
          .filter(
            ([, source]) =>
              source.status === "unavailable" || source.status === "error",
          )
          .map(([source]) => source);
        if (failedSources.length > 0) {
          throw new ContextPackError(
            "CONTEXT_PACK_SOURCE_UNAVAILABLE",
            `Task context could not be retrieved from: ${failedSources.join(", ")}`,
            503,
          );
        }
        const saved = saveContextPack(pack, binding);
        // Count the complete rendered prompt before releasing the build lease.
        // Send rechecks this same immutable artifact under a fresh admission lease.
        composeContextPackPrompt(agentId, saved.id, binding, prompt);
        return saved;
      };
      assertCurrent();
      let rejectCancelled: (error: Error) => void = () => {};
      const cancelled = new Promise<never>((_, reject) => {
        rejectCancelled = reject;
      });
      const onAbort = () =>
        rejectCancelled(new Error("Context pack preparation cancelled"));
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        // The builder and state captures are read-only and may not support
        // cancellation. Release the lease promptly, then stop the owned agent.
        // Every late continuation rechecks the aborted policy before any save;
        // Promise.race also observes late rejections from those source reads.
        return await Promise.race([prepare(), cancelled]);
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    },
    { respectPause: true, canProceed: () => !signal.aborted },
  );
}

interface AgentTaskAdmission {
  journal: AgentTaskJournal;
  attempt: AgentTaskAttempt;
  candidate: IsolatedAccountCandidate;
  workspaceId: string;
  deadline: number;
}

/** Consider explicit alternatives only before any prompt is dispatched. */
async function executeAgentTask(
  config: AgentTaskConfig,
  scope: StepExecutionScope,
  run: PipelineRun,
  stepId: string,
  signal?: AbortSignal,
  enclosingDeadline?: number,
): Promise<unknown> {
  if (config.accountFailover === undefined) {
    return executeAgentTaskAttempt(config, scope, run, stepId, signal);
  }
  validateAgentTaskFailover(config);
  const journal = getAgentTaskJournal(run, scope, stepId);
  const accountIds = [
    config.accountId ?? "",
    ...config.accountFailover.accountIds,
  ];
  const contextWorkspace = scope.context["workspaceId"];
  const workspaceId =
    config.workspaceId ??
    (typeof contextWorkspace === "string" && contextWorkspace.trim()
      ? contextWorkspace.trim()
      : undefined) ??
    config.workingDirectory ??
    (typeof scope.context["workingDirectory"] === "string"
      ? scope.context["workingDirectory"]
      : undefined) ??
    "/tmp";
  if (
    (journal.failover &&
      (journal.failover.workspaceId !== workspaceId ||
        !isDeepStrictEqual(journal.failover.accountIds, accountIds))) ||
    (!journal.failover && journal.attempts.length > 0)
  ) {
    throw new AgentTaskExecutionError(
      new PipelineExecutionError(
        "RUN_STATE_UNAVAILABLE",
        "The saved account policy does not match this task; no replacement agent was started",
      ),
      journal.attempts,
      false,
    );
  }
  journal.failover ??= {
    workspaceId,
    provider: "claude",
    accountIds,
    deadline: Math.min(
      Date.now() + (config.timeout ?? 3_600_000),
      enclosingDeadline ?? Infinity,
    ),
  };
  const policy = journal.failover;
  const controller = new AbortController();
  const timeoutError = new PipelineExecutionError(
    "AGENT_TASK_TIMEOUT",
    "The agent task's shared account admission and execution deadline expired",
  );
  let rejectStopped: (error: Error) => void = () => {};
  const stopped = new Promise<never>((_, reject) => {
    rejectStopped = reject;
  });
  // The task may be awaiting owned-session cleanup when its deadline expires.
  // Keep that wait settled while observing this admission-only cancellation.
  void stopped.catch(() => {});
  const stop = (reason: unknown) => {
    const error =
      reason instanceof Error ? reason : new Error("Execution cancelled");
    controller.abort(error);
    rejectStopped(error);
  };
  const onAbort = () => stop(signal?.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
  const timeoutId = setTimeout(
    () => stop(timeoutError),
    Math.max(0, policy.deadline - Date.now()),
  );
  const assertCurrent = () => {
    if (controller.signal.aborted) throw controller.signal.reason;
    if (Date.now() >= policy.deadline) {
      stop(timeoutError);
      throw timeoutError;
    }
  };
  const read = async <T>(operation: () => Promise<T>): Promise<T> => {
    assertCurrent();
    const result = await Promise.race([operation(), stopped]);
    assertCurrent();
    return result;
  };
  let currentAttempt: AgentTaskAttempt | undefined;
  try {
    assertCurrent();
    // Save the original deadline even if policy resolution is interrupted.
    persistRunToDb(run);
    const candidates = await read(() =>
      resolveIsolatedAccountCandidates(accountIds, workspaceId, "claude"),
    );
    const identities = candidates.map(({ accountId, profileName }) => ({
      accountId,
      profileName,
    }));
    if (
      policy.candidates !== undefined &&
      !isDeepStrictEqual(policy.candidates, identities)
    ) {
      throw new PipelineExecutionError(
        "PROFILE_CHANGED",
        "A configured isolated account identity changed before dispatch",
      );
    }
    policy.candidates = identities;
    persistRunToDb(run);

    // The prefix already in the durable journal was considered before a pause
    // or restart. Neither Resume nor a generic retry grants it another turn.
    for (const candidate of candidates.slice(journal.attempts.length)) {
      assertCurrent();
      currentAttempt = {
        accountId: candidate.accountId,
        status: "preparing",
        dispatched: false,
        stopped: true,
      };
      journal.attempts.push(currentAttempt);
      persistRunToDb(run);
      const available = await read(() =>
        revalidateIsolatedAccountCandidate(candidate, workspaceId, "claude"),
      );
      if (!available.available) {
        currentAttempt.status = "skipped";
        currentAttempt.code =
          available.unavailableReason === "cooldown"
            ? "ACCOUNT_COOLDOWN"
            : available.unavailableReason === "expired"
              ? "ACCOUNT_EXPIRED"
              : "PROFILE_NOT_READY";
        persistRunToDb(run);
        currentAttempt = undefined;
        continue;
      }
      try {
        return await executeAgentTaskAttempt(
          {
            ...config,
            workspaceId,
            accountId: candidate.accountId,
            provider: "claude",
            driver: "sdk",
          },
          scope,
          run,
          stepId,
          controller.signal,
          {
            journal,
            attempt: currentAttempt,
            candidate,
            workspaceId,
            deadline: policy.deadline,
          },
        );
      } catch (error) {
        if (
          !(error instanceof AgentTaskExecutionError) ||
          !error.retrySafe ||
          !(error.originalCause instanceof AgentSpawnPreflightError) ||
          error.originalCause.code !== "PROFILE_NOT_READY"
        ) {
          throw error;
        }
        // A driver's readiness check can normalize a concurrent rename into
        // PROFILE_NOT_READY. The explicit clean preflight receipt is necessary
        // but the admitted identity must still match before advancing.
        await read(() =>
          revalidateIsolatedAccountCandidate(candidate, workspaceId, "claude"),
        );
        currentAttempt = undefined;
      }
    }
    throw new PipelineExecutionError(
      "ACCOUNT_CANDIDATES_EXHAUSTED",
      "None of this task's configured isolated accounts passed admission; no task prompt was dispatched",
    );
  } catch (error) {
    let cause =
      error instanceof AgentTaskExecutionError ? error.originalCause : error;
    if (currentAttempt && currentAttempt.status !== "cleanup_failed") {
      currentAttempt.status = signal?.aborted ? "cancelled" : "failed";
      currentAttempt.code = agentTaskErrorCode(cause);
    }
    try {
      persistRunToDb(run);
    } catch {
      if (agentTaskErrorCode(cause) !== "RUN_CLEANUP_FAILED") {
        cause = new PipelineExecutionError(
          "AGENT_TASK_JOURNAL_UNAVAILABLE",
          "The account attempt outcome could not be saved; inspect the run before starting replacement work",
        );
      }
    }
    // The policy owns the entire attempt budget. Generic step retries must
    // never restart its candidate loop, even for pre-dispatch failures.
    throw new AgentTaskExecutionError(cause, journal.attempts, false);
  } finally {
    clearTimeout(timeoutId);
    signal?.removeEventListener("abort", onAbort);
    controller.abort();
  }
}

/** Execute one exact account/session, retaining ownership through cleanup. */
async function executeAgentTaskAttempt(
  config: AgentTaskConfig,
  scope: StepExecutionScope,
  run: PipelineRun,
  stepId: string,
  signal?: AbortSignal,
  admission?: AgentTaskAdmission,
): Promise<unknown> {
  const log = getLogger();
  if (signal?.aborted) {
    throw new Error("Execution cancelled");
  }

  const context = scope.context;
  const journal = admission?.journal ?? getAgentTaskJournal(run, scope, stepId);
  if (!admission && journal.failover !== undefined) {
    throw new AgentTaskExecutionError(
      new PipelineExecutionError(
        "RUN_STATE_UNAVAILABLE",
        "The saved account policy is missing from this task",
      ),
      journal.attempts,
      false,
    );
  }
  const attempt: AgentTaskAttempt = admission?.attempt ?? {
    ...(config.accountId !== undefined && { accountId: config.accountId }),
    status: "spawning",
    dispatched: false,
    stopped: false,
  };
  if (!admission) journal.attempts.push(attempt);
  attempt.status = "spawning";
  attempt.stopped = false;

  const prompt = substituteVariables(config.prompt, context);
  const workingDirectory =
    config.workingDirectory ??
    (typeof context["workingDirectory"] === "string"
      ? context["workingDirectory"]
      : undefined) ??
    "/tmp";
  const contextWorkspace = context["workspaceId"];
  const workspaceId =
    config.workspaceId ??
    (typeof contextWorkspace === "string" && contextWorkspace.trim()
      ? contextWorkspace.trim()
      : undefined);

  log.info(
    { workingDirectory, promptLength: prompt.length },
    "[PIPELINE] Executing agent_task step",
  );

  const spawnConfig: Parameters<typeof spawnAgent>[0] = {
    workingDirectory,
    // This executor owns the source ID from spawn through final output. A
    // replacement during the idle gap before send would orphan the task.
    contextRotationBlocker: "pipeline_task",
  };
  const contextPackOwner = Symbol("pipeline-task-context");
  if (config.contextPack) spawnConfig.contextPackOwner = contextPackOwner;
  if (workspaceId) spawnConfig.workspaceId = workspaceId;
  if (config.accountId !== undefined) spawnConfig.accountId = config.accountId;
  if (config.routing) spawnConfig.routing = config.routing;
  if (config.provider) spawnConfig.provider = config.provider;
  if (config.model) spawnConfig.model = config.model;
  if (config.driver) spawnConfig.driver = config.driver;
  if (config.systemPrompt) spawnConfig.systemPrompt = config.systemPrompt;
  if (admission) {
    spawnConfig.timeout = Math.max(1, admission.deadline - Date.now());
  } else if (config.timeout) {
    spawnConfig.timeout = config.timeout;
  }
  if (config.maxTokens) spawnConfig.maxTokens = config.maxTokens;

  const eventController = new AbortController();
  const timeoutMs = admission
    ? Math.max(0, admission.deadline - Date.now())
    : (config.timeout ?? 3_600_000);
  let agentId: string | undefined;
  let spawning: ReturnType<typeof spawnAgent> | undefined;
  let preparing: Promise<SavedContextPack> | undefined;
  let contextPack: SavedContextPack | undefined;
  let detached = false;
  let completed = false;
  let spawnInvoked = false;
  let result: Record<string, unknown> | undefined;
  let failed = false;
  let failure: unknown;
  let termination: Promise<void> | undefined;
  let rejectStopped: (error: Error) => void = () => {};
  const stopped = new Promise<never>((_, reject) => {
    rejectStopped = reject;
  });
  const stop = (error: Error) => {
    rejectStopped(error);
    eventController.abort(error);
  };
  const onAbort = () =>
    stop(
      signal?.reason instanceof Error
        ? signal.reason
        : new Error("Execution cancelled"),
    );
  signal?.addEventListener("abort", onAbort, { once: true });
  const timeoutId = setTimeout(() => {
    stop(
      Object.assign(new Error(`Agent task timeout after ${timeoutMs}ms`), {
        code: "AGENT_TASK_TIMEOUT",
      }),
    );
  }, timeoutMs);

  const assertCurrent = () => {
    if (eventController.signal.aborted) throw eventController.signal.reason;
    if (admission && Date.now() >= admission.deadline) {
      throw new PipelineExecutionError(
        "AGENT_TASK_TIMEOUT",
        "The agent task's shared deadline expired",
      );
    }
  };
  const revalidateAdmission = async () => {
    assertCurrent();
    if (!admission) return;
    const candidate = await Promise.race([
      revalidateIsolatedAccountCandidate(
        admission.candidate,
        admission.workspaceId,
        "claude",
      ),
      stopped,
    ]);
    assertCurrent();
    if (!candidate.available) {
      throw new PipelineExecutionError(
        "PROFILE_NOT_READY",
        "The selected isolated account became unavailable before task dispatch",
      );
    }
  };

  const cleanupAgent = (): Promise<void> => {
    if (!agentId || detached) return Promise.resolve();
    if (!termination) {
      const ownedAgentId = agentId;
      termination = (async () => {
        // Join a failing driver's capture before teardown, including errors
        // observed by this task before the gateway monitor publishes FAILED.
        try {
          const checkpointId = await getAgentRecoveryCheckpoint(ownedAgentId);
          if (checkpointId) attempt.recoveryCheckpointId = checkpointId;
        } catch (error) {
          log.warn(
            { error, agentId: ownedAgentId },
            "[PIPELINE] Failed to preserve an agent recovery checkpoint",
          );
        }
        return terminateAgent(ownedAgentId, completed);
      })()
        .then((receipt) => {
          attempt.stopped = true;
          if (receipt?.recoveryCheckpointId) {
            attempt.recoveryCheckpointId = receipt.recoveryCheckpointId;
          }
        })
        .catch((err: unknown) => {
          log.warn({ err, agentId }, "[PIPELINE] Failed to terminate agent");
          const message = `Agent ${agentId} could not be stopped. Review its execution before explicitly resuming or cancelling this pipeline.`;
          const state = runExecutionStates.get(run.id);
          if (state) state.cleanupError = message;
          throw new PipelineExecutionError("RUN_CLEANUP_FAILED", message);
        });
    }
    return termination;
  };

  try {
    assertCurrent();
    // Persist ownership uncertainty before starting even an idle session. A
    // rejected spawn is not evidence that its external process was stopped.
    persistRunToDb(run);
    assertCurrent();
    spawnInvoked = true;
    // Spawning is not cancellable in every driver. Keep execution unsettled
    // until even a late spawn has resolved and its agent has been stopped.
    spawning = spawnAgent(spawnConfig).then(
      (result) => {
        agentId = result.agentId;
        attempt.agentId = agentId;
        attempt.status = "preparing";
        persistRunToDb(run);
        return result;
      },
      (error: unknown) => {
        // Cancellation can win the race before this owned failure receipt
        // arrives. Preserve it for the finally block's exact-ID cleanup too.
        if (error instanceof AgentSpawnCleanupError) {
          agentId = error.agentId;
          attempt.agentId = agentId;
        } else if (error instanceof AgentSpawnPreflightError) {
          // This receipt explicitly proves driver.spawn was never invoked.
          attempt.stopped = true;
        }
        throw error;
      },
    );
    const spawned = await Promise.race([spawning, stopped]);
    await revalidateAdmission();

    if (config.contextPack) {
      assertCurrent();
      preparing = prepareAgentTaskContext(
        spawned.agentId,
        contextPackOwner,
        config.contextPack,
        prompt,
        context,
        eventController.signal,
      );
      contextPack = await Promise.race([preparing, stopped]);
    }
    assertCurrent();
    const messageOptions = {
      signal: eventController.signal,
      ...(contextPack && {
        contextPackId: contextPack.id,
        contextPackOwner,
      }),
    };
    const provenance = contextPack
      ? {
          contextPackId: contextPack.id,
          contextPackDigest: contextPack.digest,
          contextPackTokens: contextPack.renderedTokens,
          contextPackSources: contextPack.metadata.sources,
        }
      : {};

    const submit = async () => {
      await revalidateAdmission();
      assertCurrent();
      // Send may start work before returning, or reject after delivery. This
      // durable marker is the replay boundary, independent of receipts/output.
      attempt.dispatched = true;
      attempt.status = "dispatching";
      persistRunToDb(run);
      assertCurrent();
      const message = await sendMessage(
        spawned.agentId,
        "user",
        prompt,
        messageOptions,
      );
      if (!eventController.signal.aborted) {
        attempt.messageId = message.messageId;
        attempt.status = "submitted";
        persistRunToDb(run);
      }
      return message;
    };

    if (config.waitForCompletion === false) {
      const message = await Promise.race([submit(), stopped]);
      assertCurrent();
      detached = true;
      releaseAgentContextRotationBlocker(spawned.agentId);
      result = {
        agentId: spawned.agentId,
        ...(config.accountId !== undefined && { accountId: config.accountId }),
        messageId: message.messageId,
        status: "submitted",
        ...provenance,
      };
    } else {
      // Subscribe before sending: a fast driver may finish before sendMessage
      // returns its receipt. The receipt alone never means the task is complete.
      const completion = collectAgentTaskOutput(
        subscribeAgentEvents(spawned.agentId, eventController.signal),
        eventController.signal,
      );
      const [message, output] = await Promise.race([
        Promise.all([submit(), completion]),
        stopped,
      ]);
      assertCurrent();
      completed = true;
      attempt.status = "completed";

      result = {
        agentId: spawned.agentId,
        ...(config.accountId !== undefined && { accountId: config.accountId }),
        messageId: message.messageId,
        status: "completed",
        ...provenance,
        text: output
          .filter((line) => line.type === "text" || line.type === "markdown")
          .map((line) => line.content)
          .join(""),
        output,
      };
    }
  } catch (error) {
    failed = true;
    failure = error;
    if (error instanceof AgentSpawnCleanupError) {
      // Only this explicit receipt authorizes stopping a failed spawn's owner.
      agentId = error.agentId;
      attempt.agentId = agentId;
    } else if (error instanceof AgentSpawnPreflightError) {
      attempt.stopped = true;
    }
    attempt.status = signal?.aborted ? "cancelled" : "failed";
    attempt.code = agentTaskErrorCode(error);
  } finally {
    clearTimeout(timeoutId);
    signal?.removeEventListener("abort", onAbort);
    eventController.abort();
    await spawning?.catch(() => {});
    await preparing?.catch(() => {});
    if (failed) {
      attempt.status = signal?.aborted ? "cancelled" : "failed";
      attempt.code = agentTaskErrorCode(failure);
    }
    try {
      await cleanupAgent();
      if (!spawnInvoked) attempt.stopped = true;
    } catch (error) {
      failed = true;
      failure = error;
      attempt.status = "cleanup_failed";
      attempt.code = "RUN_CLEANUP_FAILED";
    }
    try {
      persistRunToDb(run);
    } catch (error) {
      if (
        !(
          failure instanceof PipelineExecutionError &&
          failure.code === "RUN_CLEANUP_FAILED"
        )
      ) {
        failed = true;
        failure = new PipelineExecutionError(
          "AGENT_TASK_JOURNAL_UNAVAILABLE",
          "The task outcome could not be saved. Inspect its recorded agent before starting replacement work.",
        );
        attempt.code = "AGENT_TASK_JOURNAL_UNAVAILABLE";
      }
      log.error(
        { error, runId: run.id, stepId },
        "Agent task journal update failed",
      );
    }
  }

  if (failed) {
    throw new AgentTaskExecutionError(
      failure,
      journal.attempts,
      !attempt.dispatched &&
        attempt.stopped &&
        !(failure instanceof AgentSpawnCleanupError) &&
        attempt.code !== "AGENT_TASK_JOURNAL_UNAVAILABLE",
    );
  }
  return { ...result, agentAttempts: copyAgentTaskAttempts(journal.attempts) };
}

/** Capture a complete task response, including output beyond the replay buffer. */
async function collectAgentTaskOutput(
  events: AsyncIterable<AgentEvent>,
  signal: AbortSignal,
): Promise<OutputLine[]> {
  const output: OutputLine[] = [];
  const activeStates = new Set(["thinking", "working", "tool_calling"]);
  let observedWork = false;

  for await (const event of events) {
    if (signal.aborted) throw new Error("Execution cancelled");

    if (event.type === "output") {
      output.push(event.output);
      if (event.output.type !== "system") observedWork = true;
    } else if (event.type === "state_change") {
      if (activeStates.has(event.newState)) observedWork = true;
      if (
        event.newState === "idle" &&
        (observedWork || activeStates.has(event.previousState))
      ) {
        return output;
      }
      if (event.newState === "error") {
        throw new Error(
          "Agent entered an error state before completing the task",
        );
      }
    } else if (event.type === "error") {
      if (event.providerFailure?.code === "rate_limit") {
        throw new PipelineExecutionError(
          "ACCOUNT_RATE_LIMITED",
          "The provider rate limited this task. Review its attempt before starting replacement work; a refusal does not prove that no work ran.",
        );
      }
      throw event.error;
    } else if (event.type === "interrupt") {
      throw new PipelineExecutionError(
        "AGENT_TASK_INTERRUPTED",
        `Agent task interrupted: ${event.reason}`,
      );
    } else if (event.type === "terminated") {
      throw new Error(
        `Agent terminated before completing the task: ${event.reason}`,
      );
    }
  }

  throw new Error(
    signal.aborted
      ? "Execution cancelled"
      : "Agent event stream ended before completing the task",
  );
}

/**
 * Execute a conditional step.
 */
async function executeConditional(
  config: ConditionalConfig,
  run: PipelineRun,
  stepId: string,
  scope: StepExecutionScope,
  executeSteps: ExecuteSteps,
): Promise<{ branch: "then" | "else"; executedSteps: string[] }> {
  const log = getLogger();
  const state = runExecutionStates.get(run.id)!;
  state.conditionalFrames ??= {};
  const path = [...scope.path, stepId];
  const key = JSON.stringify(path);
  let frame = state.conditionalFrames[key];
  if (frame === undefined) {
    const branch = evaluateCondition(config.condition, scope) ? "then" : "else";
    frame = {
      version: 2,
      stepId,
      branch,
      completedBefore: [...scope.completed],
      completedChildren:
        scope.loopDepth > 0
          ? []
          : conditionalBranchSteps(config, branch).filter((id) =>
              scope.completed.has(id),
            ),
      activeStepId: null,
      deadline: scope.deadline ?? null,
      context: structuredClone(scope.context),
      completed: [...scope.completed],
    };
    state.conditionalFrames[key] = frame;
    try {
      scope.checkpoint?.();
      // Save admission before any child can mutate the predicate or apply effects.
      persistRunToDb(run);
    } catch (error) {
      delete state.conditionalFrames[key];
      throw error;
    }
  } else if (
    !isConditionalExecutionFrame(
      frame,
      stepId,
      config,
      new Set(run.steps.map((step) => step.id)),
    )
  ) {
    throw new PipelineExecutionError(
      "UNSAFE_CONDITIONAL_RESUME",
      `The branch checkpoint for conditional ${stepId} is invalid`,
    );
  }
  if (frame.version === 1) {
    // Untimed legacy decisions remain safe. Resume rejects a legacy decision
    // with a configured budget before it can claim or launch any work.
    frame.version = 2;
    frame.deadline = scope.deadline ?? null;
    persistRunToDb(run);
  }
  const selected = conditionalBranchSteps(config, frame.branch);
  if (frame.context) {
    for (const name of Object.keys(scope.context))
      deleteContextKey(scope.context, name);
    for (const [name, value] of Object.entries(frame.context))
      setContextKey(scope.context, name, structuredClone(value));
  }
  for (const id of frame.completed ?? []) scope.completed.add(id);
  const completedChildren = new Set(frame.completedChildren);

  log.info(
    { condition: config.condition, branch: frame.branch },
    "[PIPELINE] Continuing selected conditional branch",
  );

  const checkpoint = (startedStepId?: string): void => {
    if (startedStepId !== undefined && selected.includes(startedStepId)) {
      if (
        frame.activeStepId !== startedStepId &&
        run.steps.find((step) => step.id === startedStepId)?.type === "approval"
      ) {
        // Each iteration owns a fresh quorum; the current invocation keeps it.
        delete state.approvals[startedStepId];
      }
      frame.activeStepId = startedStepId;
    }
    frame.completedChildren = selected.filter((id) =>
      completedChildren.has(id),
    );
    if (frame.activeStepId && completedChildren.has(frame.activeStepId)) {
      frame.activeStepId = null;
    }
    frame.context = structuredClone(scope.context);
    frame.completed = [...scope.completed];
    // The enclosing loop or conditional owns this container, not its children.
    scope.checkpoint?.();
  };
  await executeSteps(selected, undefined, {
    ...scope,
    path,
    iterationCompleted: completedChildren,
    checkpoint,
  });
  checkpoint();
  return { branch: frame.branch, executedSteps: selected };
}

/**
 * Execute a parallel step.
 */
async function executeParallel(
  config: ParallelConfig,
  run: PipelineRun,
  stepId: string,
  scope: StepExecutionScope,
  executeSteps: ExecuteSteps,
  signal?: AbortSignal,
): Promise<{ completedSteps: string[]; failedSteps: string[] }> {
  const log = getLogger();
  const completedSteps: string[] = [];
  const failedSteps: string[] = [];

  log.info(
    { steps: config.steps, maxConcurrency: config.maxConcurrency },
    "[PIPELINE] Executing parallel steps",
  );

  const maxConcurrency = config.maxConcurrency ?? config.steps.length;
  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) {
    throw new PipelineExecutionError(
      "INVALID_PIPELINE",
      "Parallel concurrency must be a positive integer",
    );
  }
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  let index = 0;
  let firstError: unknown;
  const executionState = runExecutionStates.get(run.id)!;
  executionState.parallelFrames ??= {};
  const frames = executionState.parallelFrames;
  const path = [...scope.path, stepId];
  const frameKey = JSON.stringify(path);
  frames[frameKey] ??= {
    version: 2,
    stepId,
    deadline: scope.deadline ?? null,
    baseline: structuredClone(scope.context),
    completedBefore: [...scope.completed],
    branches: {},
  };
  const frame = frames[frameKey];
  if (frame.version === undefined) {
    // Resume only admits legacy frames without a configured execution budget.
    frame.version = 2;
    frame.stepId = stepId;
    frame.deadline = scope.deadline ?? null;
  }
  // Commit each child's completion and branch variables together. On recovery,
  // use the original baseline so siblings still cannot observe one another.
  persistRunToDb(run);
  const baseline = frame.baseline;
  const completedBefore = new Set(frame.completedBefore);
  const writes = new Map<string, { present: boolean; value: unknown }>();
  const conflicts = new Set<string>();

  // Merge disjoint writes at the join. Conflicting sibling writes are an error,
  // never a timing-dependent last-writer-wins result. Nested values are cloned.
  const mergeBranch = (branch: StepExecutionScope): void => {
    for (const key of new Set([
      ...Object.keys(baseline),
      ...Object.keys(branch.context),
    ])) {
      const present = Object.hasOwn(branch.context, key);
      if (
        present === Object.hasOwn(baseline, key) &&
        isDeepStrictEqual(branch.context[key], baseline[key])
      )
        continue;
      const previous = writes.get(key);
      if (
        conflicts.has(key) ||
        (previous &&
          (previous.present !== present ||
            !isDeepStrictEqual(previous.value, branch.context[key])))
      ) {
        conflicts.add(key);
        if (Object.hasOwn(baseline, key)) {
          setContextKey(scope.context, key, structuredClone(baseline[key]));
        } else {
          deleteContextKey(scope.context, key);
        }
        throw new PipelineExecutionError(
          "PARALLEL_CONTEXT_CONFLICT",
          `Parallel branches wrote different values to context key ${key}. Use distinct output variables for each branch.`,
        );
      }
      const value = structuredClone(branch.context[key]);
      writes.set(key, { present, value });
      if (present) setContextKey(scope.context, key, value);
      else deleteContextKey(scope.context, key);
    }
    for (const id of branch.completed) scope.completed.add(id);
  };

  const executeNext = async (): Promise<void> => {
    while (index < config.steps.length) {
      if (controller.signal.aborted) return;

      const currentIndex = index;
      index++;
      const childStepId = config.steps[currentIndex];
      if (!childStepId) continue;
      const branchKey = JSON.stringify(childStepId);
      const savedBranch = frame.branches[branchKey];
      const branch: StepExecutionScope = {
        context: structuredClone(savedBranch?.context ?? baseline),
        conditions: scope.conditions,
        completed: new Set(savedBranch?.completed ?? completedBefore),
        loopDepth: scope.loopDepth,
        concurrentIterations: scope.concurrentIterations,
        ...(scope.deadline !== undefined && { deadline: scope.deadline }),
        path: [...path, childStepId],
        checkpoint: () => {
          frame.branches[branchKey] = {
            context: structuredClone(branch.context),
            completed: [...branch.completed],
          };
          scope.checkpoint?.();
        },
      };
      try {
        try {
          await executeSteps([childStepId], controller.signal, branch);
        } finally {
          branch.checkpoint?.();
          mergeBranch(branch);
        }
        completedSteps.push(childStepId);
      } catch (error) {
        failedSteps.push(childStepId);
        firstError ??= error;
        if (
          error instanceof PipelineExecutionError &&
          APPROVAL_FAILURE_CODES.has(error.code)
        ) {
          firstError = error;
        }
        if (config.failFast) controller.abort();
      }
    }
  };

  try {
    await Promise.all(
      Array.from(
        { length: Math.min(maxConcurrency, config.steps.length) },
        () => executeNext(),
      ),
    );
    if (signal?.aborted) throw new Error("Execution cancelled");
    if (firstError !== undefined) throw firstError;
    return { completedSteps, failedSteps };
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

/** Recover the hard step clock separately from the approval's timeout policy. */
function restoredApprovalStepDeadline(
  runId: string,
  step: PipelineStep,
  invocationKey: string,
  state: RunExecutionState | undefined,
): number | undefined {
  if (step.config.type !== "approval" || step.timeout === undefined) return;
  const admission = state?.approvals[step.id];
  if (!admission) return;
  if (admission.invocationKey !== undefined)
    return admission.invocationKey === invocationKey
      ? admission.stepDeadline
      : undefined;

  // Earlier gate receipts stored only the earlier of the hard and policy clocks.
  const gate = readRunApprovalGates(runId).find(
    (row) => row.step_id === step.id && row.invocation_key === invocationKey,
  );
  return legacyApprovalStepDeadline(
    gate?.deadline ?? null,
    admission.deadline,
    step.config.config.timeout,
    step.timeout,
  );
}

/**
 * Execute an approval step.
 */
async function executeApproval(
  step: PipelineStep,
  run: PipelineRun,
  config: ApprovalConfig,
  scope: StepExecutionScope,
  stepDeadline: number | undefined,
  signal?: AbortSignal,
): Promise<{ approved: boolean; approvals: ApprovalRecord[] }> {
  const log = getLogger();
  const runId = run.id;
  const stepId = step.id;
  const approvers = new Set(config.approvers);
  const minApprovals = config.minApprovals ?? 1;
  if (
    !Number.isInteger(minApprovals) ||
    minApprovals < 1 ||
    minApprovals > approvers.size
  ) {
    throw new PipelineExecutionError(
      "INVALID_APPROVAL_CONFIG",
      "Approval quorum must be a positive integer within the distinct approver count",
    );
  }
  const state = runExecutionStates.get(runId)!;
  const repeatedLoopStep =
    scope.loopDepth > 0 &&
    !scope.iterationCompleted &&
    run.executedStepIds.includes(stepId);
  if (!Object.hasOwn(state.approvals, stepId) || repeatedLoopStep) {
    Object.defineProperty(state.approvals, stepId, {
      value: { records: [] },
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  const checkpoint = state.approvals[stepId]!;
  // A staged recovery removes old votes and policy deadlines, retaining only
  // the original hard execution budget for this invocation.
  if (config.timeout && checkpoint.deadline === undefined)
    checkpoint.deadline = Date.now() + config.timeout;
  const invocationKey = JSON.stringify([...scope.path, stepId]);
  checkpoint.invocationKey = invocationKey;
  if (stepDeadline !== undefined) checkpoint.stepDeadline = stepDeadline;
  persistRunToDb(run);
  const effectiveDeadline = Math.min(
    checkpoint.deadline ?? Infinity,
    scope.deadline ?? Infinity,
  );
  const gate = openApprovalGate(
    runId,
    stepId,
    invocationKey,
    [...approvers],
    minApprovals,
    Number.isFinite(effectiveDeadline) ? effectiveDeadline : undefined,
    scope.loopDepth > 0,
    checkpoint.records,
  );
  step.approvalGateId = gate.gate_id;
  step.approvals = checkpoint.records;
  log.info({ stepId, runId }, "[PIPELINE] Waiting for approval");

  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    let projected: string | undefined;
    const cleanup = () => {
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      const pending = pendingApprovals.get(runId);
      if (pending?.get(stepId)?.id === gate.gate_id) pending.delete(stepId);
      if (!pending?.size) pendingApprovals.delete(runId);
      step.approvalGateId = undefined;
    };
    const onAbort = () => {
      cleanup();
      try {
        closeApprovalGate(runId, stepId, gate.gate_id);
        reject(new Error("Execution cancelled"));
      } catch (error) {
        reject(error);
      }
    };
    const wake = () => {
      if (settled) return;
      try {
        const now = Date.now();
        const row = observeApprovalGate(
          runId,
          stepId,
          gate.gate_id,
          gate.deadline,
          now,
        );
        if (row.votes !== projected) {
          step.approvals = checkpoint.records = gateVotes(row);
          persistRunToDb(run);
          projected = row.votes;
        }
        const approvals = checkpoint.records;
        const rejected = approvals.some((vote) => vote.decision === "rejected");
        if (rejected || approvals.length >= minApprovals) {
          closeApprovalGate(runId, stepId, gate.gate_id);
          cleanup();
          resolve({ approved: !rejected, approvals });
          return;
        }
        const remaining = row.deadline === null ? Infinity : row.deadline - now;
        if (remaining <= 0) {
          // The enclosing executor aborts its children and records their cancellation.
          if (
            checkpoint.deadline === undefined ||
            checkpoint.deadline >= (scope.deadline ?? Infinity)
          )
            return;
          cleanup();
          if (config.onTimeout === "approve" || config.onTimeout === "reject") {
            resolve({ approved: config.onTimeout === "approve", approvals });
            return;
          }
          throw new PipelineExecutionError(
            "APPROVAL_TIMEOUT",
            "Approval timeout",
          );
        }
        if (!row.active) throw new Error("Approval gate is no longer active");
        clearTimeout(timer);
        timer = setTimeout(wake, Math.min(remaining, 250));
      } catch (error) {
        cleanup();
        reject(error);
      }
    };
    if (signal?.aborted) return onAbort();
    let pending = pendingApprovals.get(runId);
    if (!pending) pendingApprovals.set(runId, (pending = new Map()));
    pending.set(stepId, { id: gate.gate_id, wake });
    signal?.addEventListener("abort", onAbort, { once: true });
    wake();
  });
}

/** Capture complete UTF-8 output or fail explicitly; never return a truncated
 * success. The shared byte counter bounds both pipes of one subprocess. */
async function readPipelineOutput(
  stream: ReadableStream<Uint8Array> | null,
  budget: { bytes: number },
  signal: AbortSignal,
): Promise<string> {
  if (signal.aborted && stream) {
    void stream.cancel(signal.reason).catch(() => {});
  }
  signal.throwIfAborted();
  if (!stream) return "";
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let pending: string[] = [];
  let pendingLength = 0;
  let completed = false;
  const cancel = () => {
    // Some producers settle cancel() only after their own cleanup. Cancelling
    // the reader immediately releases a pending read without awaiting that work.
    void reader.cancel(signal.reason).catch(() => {});
  };
  const append = (text: string) => {
    if (!text) return;
    pending.push(text);
    pendingLength += text.length;
    // Bound bookkeeping for producers that emit one byte at a time as well.
    if (pendingLength >= 64 * 1024 || pending.length >= 1024) {
      chunks.push(pending.join(""));
      pending = [];
      pendingLength = 0;
    }
  };
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) {
        completed = true;
        append(decoder.decode());
        chunks.push(pending.join(""));
        return chunks.join("");
      }
      if (value.byteLength > MAX_PIPELINE_OUTPUT_BYTES - budget.bytes) {
        throw new PipelineExecutionError(
          "PIPELINE_OUTPUT_LIMIT_EXCEEDED",
          "Pipeline output exceeded the " +
            MAX_PIPELINE_OUTPUT_BYTES +
            "-byte capture limit; capture was cancelled and this step will not be retried automatically",
        );
      }
      budget.bytes += value.byteLength;
      append(decoder.decode(value, { stream: true }));
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!completed) cancel();
    reader.releaseLock();
  }
}

/** Execute a script step, retaining ownership through process-group cleanup. */
async function executeScript(
  config: ScriptConfig,
  context: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  if (signal?.aborted) throw new Error("Execution cancelled");
  const log = getLogger();

  const isPathScript = config.isPath === true;

  // SECURITY: Do not substitute variables in inline scripts to prevent command injection.
  // Users should use environment variables (e.g., $PIPELINE_VAR) instead.
  // We only substitute for file paths to resolve locations.
  const script = isPathScript
    ? substituteVariables(config.script, context)
    : config.script;

  log.info(
    { isPath: config.isPath, workingDirectory: config.workingDirectory },
    "[PIPELINE] Executing script step",
  );

  // Build environment
  const env: Record<string, string> = {
    ...process.env,
    ...(config.env ?? {}),
  } as Record<string, string>;

  // Add context variables to environment
  for (const [key, value] of Object.entries(context)) {
    if (typeof value === "string" || typeof value === "number") {
      env[`PIPELINE_${key.toUpperCase()}`] = String(value);
    }
  }

  const shell = config.shell ?? "/bin/bash";
  const cwd = config.workingDirectory ?? "/tmp";

  // Use Bun's subprocess
  const spawnArgs = isPathScript
    ? // Execute the script file directly (no shell interpolation).
      // Use "--" to prevent script paths starting with "-" from being treated as flags.
      [shell, "--", script]
    : [shell, "-c", script];

  const proc = Bun.spawn(spawnArgs, {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
    // Keep the shell and its children in one cancellable process group.
    detached: true,
  });

  // Handle timeout with proper cleanup
  const timeoutMs = config.timeout ?? 300000; // 5 minute default
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let forceKillId: ReturnType<typeof setTimeout> | undefined;
  let stopping = false;
  const outputController = new AbortController();
  const killProcessGroup = (killSignal: "SIGTERM" | "SIGKILL") => {
    try {
      if (
        process.platform !== "win32" &&
        Number.isSafeInteger(proc.pid) &&
        proc.pid > 0
      ) {
        process.kill(-proc.pid, killSignal);
      } else if (proc.exitCode === null) {
        proc.kill(killSignal);
      }
    } catch (error) {
      if (
        !(
          error &&
          typeof error === "object" &&
          "code" in error &&
          error.code === "ESRCH"
        )
      )
        throw error;
    }
  };
  const stopProcess = (reason: unknown) => {
    if (stopping) return;
    stopping = true;
    outputController.abort(reason);
    killProcessGroup("SIGTERM");
    forceKillId = setTimeout(() => killProcessGroup("SIGKILL"), 1_000);
  };

  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      const error = new Error(`Script timeout after ${timeoutMs}ms`);
      stopProcess(error);
      reject(error);
    }, timeoutMs);
  });

  let abortCleanup: (() => void) | undefined;
  const abortPromise = signal
    ? new Promise<never>((_, reject) => {
        const onAbort = () => {
          const error = new Error("Execution cancelled");
          stopProcess(error);
          reject(error);
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
        abortCleanup = () => signal.removeEventListener("abort", onAbort);
      })
    : // Never resolves; keeps race signature stable when no signal provided.
      new Promise<never>(() => {});

  // Drain both pipes while the child runs; waiting for exit first deadlocks
  // verbose commands once either operating-system pipe buffer is full.
  const outputBudget = { bytes: 0 };
  const stdout = readPipelineOutput(
    proc.stdout,
    outputBudget,
    outputController.signal,
  );
  const stderr = readPipelineOutput(
    proc.stderr,
    outputBudget,
    outputController.signal,
  );
  const resultPromise = Promise.all([proc.exited, stdout, stderr]).then(
    ([exitCode, stdout, stderr]) => ({ exitCode, stdout, stderr }),
  );

  try {
    const result = await Promise.race([
      resultPromise,
      timeoutPromise,
      abortPromise,
    ]);
    return result;
  } catch (error) {
    // Read failures (including the byte cap) must stop the producer just like
    // cancellation. Do not publish a terminal receipt while children can run.
    stopProcess(error);
    throw error;
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
    abortCleanup?.();
    if (stopping) {
      try {
        await proc.exited;
        // A shell may exit before children that ignored the first signal.
        killProcessGroup("SIGKILL");
        await Promise.allSettled([stdout, stderr]);
      } finally {
        if (forceKillId) clearTimeout(forceKillId);
      }
    }
  }
}

/** Fixed sequential leaf loops retain an exact, durable iteration cursor. */
async function executeCheckpointedLoop(
  config: LoopConfig,
  run: PipelineRun,
  stepId: string,
  scope: StepExecutionScope,
  executeSteps: ExecuteSteps,
  signal?: AbortSignal,
): Promise<{ iterations: number; results: unknown[] }> {
  const state = runExecutionStates.get(run.id)!;
  state.loopFrames ??= {};
  const key = JSON.stringify([...scope.path, stepId]);
  const context = scope.context;
  let frame = state.loopFrames[key];
  if (frame === undefined) {
    let items: unknown[] | undefined;
    if (config.mode === "for_each") {
      const expression = config.collection ?? "";
      const reference = expression.match(/^\$\{context\.([^}]+)\}$/);
      const collection = getValueByPath(
        context,
        reference?.[1] ?? substituteVariables(expression, context),
      );
      if (!Array.isArray(collection)) {
        throw new Error("Loop mode for_each requires a valid collection");
      }
      items = structuredClone(collection.slice(0, config.maxIterations));
    }
    frame = {
      version: 2,
      stepId,
      mode: config.mode === "for_each" ? "for_each" : "times",
      total: items?.length ?? Math.min(config.count ?? 0, config.maxIterations),
      ...(items && { items }),
      nextIteration: 0,
      iterationStarted: false,
      results: [],
      context: structuredClone(context),
      completedBefore: [...scope.completed],
      completedChildren: [],
      activeStepId: null,
      deadline: scope.deadline ?? null,
      bindings: [config.itemVariable, config.indexVariable].map((name) => ({
        key: name,
        present: Object.hasOwn(context, name),
        value: structuredClone(context[name]),
      })),
    };
    state.loopFrames[key] = frame;
    scope.checkpoint?.();
    persistRunToDb(run);
  } else {
    if (
      !isLoopExecutionFrame(
        frame,
        stepId,
        config,
        new Set(run.steps.map((step) => step.id)),
      )
    ) {
      throw new PipelineExecutionError(
        "UNSAFE_LOOP_RESUME",
        `The iteration checkpoint for loop ${stepId} is invalid`,
      );
    }
    // Restore only this scope. A parallel sibling owns a different context object.
    for (const name of Object.keys(context)) deleteContextKey(context, name);
    for (const [name, value] of Object.entries(frame.context)) {
      setContextKey(context, name, structuredClone(value));
    }
  }
  if (frame.version === 1) {
    frame.version = 2;
    frame.deadline = scope.deadline ?? null;
    persistRunToDb(run);
  }
  const checkpoint = (): void => {
    frame.context = structuredClone(context);
    scope.checkpoint?.();
  };
  try {
    while (frame.nextIteration < frame.total) {
      if (signal?.aborted) throw new Error("Execution cancelled");
      const index = frame.nextIteration;
      if (!frame.iterationStarted) {
        setContextKey(
          context,
          config.itemVariable,
          frame.items ? structuredClone(frame.items[index]) : index,
        );
        setContextKey(context, config.indexVariable, index);
        frame.iterationStarted = true;
        checkpoint();
        persistRunToDb(run);
      }
      const completed = new Set(frame.completedChildren);
      await executeSteps(config.steps, signal, {
        context,
        conditions: scope.conditions,
        completed: new Set([...frame.completedBefore, ...completed]),
        iterationCompleted: completed,
        loopDepth: scope.loopDepth + 1,
        concurrentIterations: false,
        path: [...scope.path, stepId, String(index)],
        checkpoint: (startedStepId) => {
          if (startedStepId !== undefined) {
            if (
              frame.activeStepId !== startedStepId &&
              run.steps.find((step) => step.id === startedStepId)?.type ===
                "approval"
            ) {
              // Reset votes before the new invocation can be persisted or run.
              // A resumed current gate keeps its existing quorum and deadline.
              delete state.approvals[startedStepId];
            }
            frame.activeStepId = startedStepId;
          }
          frame.completedChildren = config.steps.filter((id) =>
            completed.has(id),
          );
          if (frame.activeStepId && completed.has(frame.activeStepId)) {
            frame.activeStepId = null;
          }
          checkpoint();
        },
      });
      const lastStepId = config.steps[config.steps.length - 1];
      frame.results.push(
        structuredClone(
          lastStepId ? context[`step_${lastStepId}_output`] : null,
        ),
      );
      frame.nextIteration++;
      frame.iterationStarted = false;
      frame.completedChildren = [];
      frame.activeStepId = null;
      checkpoint();
      persistRunToDb(run);
    }
    return { iterations: frame.nextIteration, results: frame.results };
  } finally {
    setContextKey(
      context,
      config.outputVariable,
      structuredClone(frame.results),
    );
    for (const binding of frame.bindings) {
      if (binding.present)
        setContextKey(context, binding.key, structuredClone(binding.value));
      else deleteContextKey(context, binding.key);
    }
    scope.checkpoint?.();
  }
}

/** Execute other loop modes with their existing non-resumable semantics. */
async function executeLoop(
  config: LoopConfig,
  run: PipelineRun,
  stepId: string,
  scope: StepExecutionScope,
  executeSteps: ExecuteSteps,
  signal?: AbortSignal,
): Promise<{ iterations: number; results: unknown[] }> {
  if (
    scope.loopDepth === 0 &&
    !scope.concurrentIterations &&
    supportsLoopCheckpoint(config, run.steps)
  ) {
    return executeCheckpointedLoop(
      config,
      run,
      stepId,
      scope,
      executeSteps,
      signal,
    );
  }
  const log = getLogger();
  const context = scope.context;
  const results: unknown[] = [];
  let iteration = 0;

  log.info(
    { mode: config.mode, maxIterations: config.maxIterations },
    "[PIPELINE] Starting loop step",
  );

  // Keep lexical bindings out of sibling branches and restore outer bindings
  // after nested loops, including failures. Sequential iterations still share
  // their accumulator context; parallel iterations each receive a deep copy.
  const bindings = [config.itemVariable, config.indexVariable].map((key) => ({
    key,
    present: Object.hasOwn(context, key),
    value: context[key],
  }));
  const completedBefore = new Set(scope.completed);
  const baseline = config.parallel ? structuredClone(context) : undefined;
  const getIterator = (): Iterator<unknown> | undefined => {
    switch (config.mode) {
      case "for_each": {
        const expression = config.collection ?? "";
        const reference = expression.match(/^\$\{context\.([^}]+)\}$/);
        const collection = getValueByPath(
          context,
          reference?.[1] ?? substituteVariables(expression, context),
        );
        if (Array.isArray(collection)) {
          return collection[Symbol.iterator]();
        }
        return undefined;
      }
      case "times": {
        let next = 0;
        const count = Math.min(config.count ?? 0, config.maxIterations);
        return {
          next: () =>
            next < count
              ? { value: next++, done: false }
              : { value: undefined, done: true },
        };
      }
      case "while":
      case "until": {
        // These modes use condition checking, not a fixed iterator
        return undefined;
      }
      default:
        return undefined;
    }
  };

  const shouldContinue = (): boolean => {
    if (iteration >= config.maxIterations) return false;

    switch (config.mode) {
      case "while":
        return evaluateCondition(config.condition ?? "false", scope);
      case "until":
        return !evaluateCondition(config.condition ?? "true", scope);
      default:
        return true;
    }
  };

  const iterator = getIterator();
  const executeIteration = async (
    item: unknown,
    index: number,
    iterationSignal?: AbortSignal,
  ): Promise<unknown> => {
    const iterationContext = baseline ? structuredClone(baseline) : context;
    setContextKey(
      iterationContext,
      config.itemVariable,
      baseline ? structuredClone(item) : item,
    );
    setContextKey(iterationContext, config.indexVariable, index);
    await executeSteps(config.steps, iterationSignal, {
      context: iterationContext,
      conditions: scope.conditions,
      completed: new Set(completedBefore),
      loopDepth: scope.loopDepth + 1,
      concurrentIterations:
        scope.concurrentIterations || Boolean(config.parallel),
      path: [...scope.path, stepId, String(index)],
      ...(scope.checkpoint && { checkpoint: scope.checkpoint }),
    });

    const lastStepId = config.steps[config.steps.length - 1];
    return lastStepId
      ? iterationContext[`step_${lastStepId}_output`]
      : undefined;
  };

  try {
    if (config.mode === "for_each" || config.mode === "times") {
      if (!iterator) {
        throw new Error(`Loop mode ${config.mode} requires a valid collection`);
      }

      const controller = new AbortController();
      const onAbort = () => controller.abort();
      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });
      let firstError: unknown;
      const work = async (): Promise<void> => {
        while (!controller.signal.aborted && iteration < config.maxIterations) {
          const next = iterator.next();
          if (next.done) return;
          const index = iteration++;
          try {
            results[index] = await executeIteration(
              next.value,
              index,
              controller.signal,
            );
          } catch (error) {
            firstError ??= error;
            controller.abort();
            return;
          }
        }
      };
      try {
        // Allocate workers, never one promise or array entry per requested count.
        const concurrency = config.parallel ? (config.parallelLimit ?? 4) : 1;
        await Promise.all(
          Array.from(
            { length: Math.min(concurrency, config.maxIterations) },
            () => work(),
          ),
        );
        if (signal?.aborted) throw new Error("Execution cancelled");
        if (firstError !== undefined) throw firstError;
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    } else {
      while (shouldContinue()) {
        if (signal?.aborted) throw new Error("Execution cancelled");
        results[iteration] = await executeIteration(
          iteration,
          iteration,
          signal,
        );
        iteration++;
      }
    }
  } finally {
    // Retain ordered completed results even when interrupted; resuming an
    // interrupted loop still requires operator review to prevent duplicate work.
    setContextKey(context, config.outputVariable, results);
    for (const binding of bindings) {
      if (binding.present) setContextKey(context, binding.key, binding.value);
      else deleteContextKey(context, binding.key);
    }
  }

  log.info(
    { iterations: iteration, resultsCount: results.length },
    "[PIPELINE] Loop step completed",
  );

  return { iterations: iteration, results };
}

/**
 * Execute a wait step.
 */
async function executeWait(
  config: WaitConfig,
  context: Record<string, unknown>,
  run: PipelineRun,
  step: PipelineStep,
  invocationKey: string,
  inheritedDeadline: number,
  signal?: AbortSignal,
): Promise<{ waitedMs: number; reason: string; payload?: unknown }> {
  const log = getLogger();
  const startTime = Date.now();

  log.info(
    { mode: config.mode, timeout: config.timeout },
    "[PIPELINE] Starting wait step",
  );

  switch (config.mode) {
    case "duration": {
      const duration = config.duration ?? 0;
      const actualWait = Math.min(Math.max(0, duration), config.timeout);

      await sleep(actualWait, signal);

      return { waitedMs: Date.now() - startTime, reason: "duration_elapsed" };
    }

    case "until": {
      const untilValue = substituteVariables(config.until ?? "", context);
      const targetTime = new Date(untilValue).getTime();
      if (!Number.isFinite(targetTime)) {
        throw new Error(`Invalid until timestamp: ${untilValue}`);
      }
      const now = Date.now();
      const msUntilTarget = targetTime - now;
      const waitTime = Math.min(Math.max(0, msUntilTarget), config.timeout);
      const timedOut = msUntilTarget > config.timeout;

      await sleep(waitTime, signal);

      return {
        waitedMs: Date.now() - startTime,
        reason: timedOut ? "timeout_elapsed" : "target_time_reached",
      };
    }

    case "webhook": {
      if (
        !Number.isFinite(config.timeout) ||
        config.timeout <= 0 ||
        config.timeout > 2_147_483_647
      ) {
        throw new PipelineExecutionError(
          "INVALID_WEBHOOK_WAIT",
          "Webhook wait timeout must be between 1 and 2147483647 milliseconds",
        );
      }
      if (signal?.aborted) throw new Error("Execution cancelled");
      let runWaiters = pendingWebhooks.get(run.id);
      if (runWaiters?.has(step.id)) {
        throw new PipelineExecutionError(
          "INVALID_WEBHOOK_WAIT",
          "Concurrent executions of the same webhook wait are not supported",
        );
      }
      const receipt = openWebhookWait(
        run.id,
        step.id,
        invocationKey,
        startTime,
        Math.min(startTime + config.timeout, inheritedDeadline),
        config.webhookToken,
      );
      const waitId = receipt.wait_id;
      return new Promise((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const cleanup = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          runWaiters?.delete(step.id);
          if (!runWaiters?.size) pendingWebhooks.delete(run.id);
          if (step.webhookWait?.id === waitId) step.webhookWait = undefined;
        };
        const onAbort = () => {
          cleanup();
          try {
            interruptWebhookWait(waitId);
            reject(new Error("Execution cancelled"));
          } catch (error) {
            reject(error);
          }
        };
        const observe = () => {
          const now = Date.now();
          const row = readWebhookWait(waitId, now);
          if (!row) throw new Error("Webhook wait is no longer active");
          if (row.accepted_at !== null) {
            // A timely delivery remains valid even when consumed after the deadline.
            const output = {
              waitedMs: row.accepted_at - row.started_at,
              reason: "webhook_received",
              payload: JSON.parse(row.payload_json!),
            };
            cleanup();
            resolve(output);
            return;
          }
          const remaining = row.deadline - now;
          if (remaining <= 0) {
            throw new PipelineExecutionError(
              "WEBHOOK_WAIT_TIMEOUT",
              "No webhook callback arrived before the wait deadline",
            );
          }
          if (!row.active) throw new Error("Webhook wait is no longer active");
          // A callback may be committed through another gateway sharing this DB.
          clearTimeout(timer);
          timer = setTimeout(wake, Math.min(remaining, 250));
        };
        const wake = () => {
          try {
            observe();
          } catch (error) {
            cleanup();
            reject(error);
          }
        };
        if (!runWaiters) {
          runWaiters = new Map();
          pendingWebhooks.set(run.id, runWaiters);
        }
        runWaiters.set(step.id, wake);
        step.webhookWait = describeWebhookWait(
          run.pipelineId,
          run.id,
          step.id,
          receipt,
        );
        signal?.addEventListener("abort", onAbort, { once: true });
        wake();
      });
    }

    default:
      throw new Error(`Unknown wait mode: ${config.mode}`);
  }
}

// ============================================================================
// Safe transform expression evaluation
// ============================================================================

const MAX_SAFE_TRANSFORM_EXPRESSION_LENGTH = 512;
const MAX_SAFE_TRANSFORM_EXPRESSION_TOKENS = 256;
const MAX_SAFE_TRANSFORM_EXPRESSION_DEPTH = 32;

type SafeExprNode =
  | { type: "literal"; value: unknown }
  | { type: "operand"; read: (context: Record<string, unknown>) => unknown }
  | { type: "identifier"; name: string }
  | { type: "member"; object: SafeExprNode; property: string }
  | { type: "unary"; operator: "!" | "+" | "-"; argument: SafeExprNode }
  | {
      type: "binary";
      operator:
        | "+"
        | "-"
        | "*"
        | "/"
        | "%"
        | "=="
        | "!="
        | "==="
        | "!=="
        | "<"
        | "<="
        | ">"
        | ">="
        | "&&"
        | "||"
        | "??";
      left: SafeExprNode;
      right: SafeExprNode;
    }
  | {
      type: "conditional";
      test: SafeExprNode;
      consequent: SafeExprNode;
      alternate: SafeExprNode;
    }
  | { type: "object"; properties: Array<{ key: string; value: SafeExprNode }> };

type SafeExprToken =
  | (Extract<SafeExprNode, { type: "operand" }> & { pos: number })
  | { type: "number"; value: number; pos: number }
  | { type: "string"; value: string; pos: number }
  | { type: "identifier"; value: string; pos: number }
  | { type: "operator"; value: string; pos: number }
  | { type: "punctuation"; value: string; pos: number }
  | { type: "eof"; pos: number };

function formatSafeExpressionError(
  message: string,
  expression: string,
  pos: number,
): string {
  const prefix = expression.slice(0, pos);
  const line = expression;
  const caret = `${" ".repeat(prefix.length)}^`;
  return `${message} at ${pos}:\n${line}\n${caret}`;
}

function tokenizeSafeExpression(expression: string): SafeExprToken[] {
  const trimmed = expression.trim();
  if (trimmed.length === 0) {
    throw new Error("Expression is empty");
  }
  if (trimmed.length > MAX_SAFE_TRANSFORM_EXPRESSION_LENGTH) {
    throw new Error(
      `Expression too long (max ${MAX_SAFE_TRANSFORM_EXPRESSION_LENGTH} chars)`,
    );
  }

  const tokens: SafeExprToken[] = [];
  let index = 0;

  const peek = () => trimmed[index];
  const consume = () => trimmed[index++];

  while (index < trimmed.length) {
    const ch = peek();
    if (ch === undefined) break;

    if (/\s/.test(ch)) {
      index++;
      continue;
    }

    if (ch === "`") {
      throw new Error(
        formatSafeExpressionError(
          "Backticks are not allowed in transform expressions",
          trimmed,
          index,
        ),
      );
    }

    // Strings
    if (ch === "'" || ch === '"') {
      const start = index;
      const quote = consume();
      let value = "";
      while (index < trimmed.length) {
        const c = consume();
        if (c === "\\") {
          const next = consume();
          if (next === undefined) {
            throw new Error(
              formatSafeExpressionError("Unterminated string", trimmed, start),
            );
          }
          switch (next) {
            case "n":
              value += "\n";
              break;
            case "r":
              value += "\r";
              break;
            case "t":
              value += "\t";
              break;
            case "\\":
            case "'":
            case '"':
              value += next;
              break;
            default:
              value += next;
              break;
          }
          continue;
        }
        if (c === quote) {
          tokens.push({ type: "string", value, pos: start });
          break;
        }
        value += c;
      }

      if (tokens.length === 0 || tokens[tokens.length - 1]?.pos !== start) {
        throw new Error(
          formatSafeExpressionError("Unterminated string", trimmed, start),
        );
      }
      continue;
    }

    // Numbers
    if (/\d/.test(ch) || (ch === "." && /\d/.test(trimmed[index + 1] ?? ""))) {
      const start = index;
      let numStr = "";
      let sawDot = false;

      while (index < trimmed.length) {
        const c = peek();
        if (c === undefined) break;
        if (c === ".") {
          if (sawDot) break;
          sawDot = true;
          numStr += consume();
          continue;
        }
        if (!/\d/.test(c)) break;
        numStr += consume();
      }

      const parsed = Number(numStr);
      if (!Number.isFinite(parsed)) {
        throw new Error(
          formatSafeExpressionError("Invalid number literal", trimmed, start),
        );
      }
      tokens.push({ type: "number", value: parsed, pos: start });
      continue;
    }

    // Identifiers
    if (/[A-Za-z_$]/.test(ch)) {
      const start = index;
      let ident = "";
      while (index < trimmed.length) {
        const c = peek();
        if (c === undefined) break;
        if (!/[A-Za-z0-9_$]/.test(c)) break;
        ident += consume();
      }
      tokens.push({ type: "identifier", value: ident, pos: start });
      continue;
    }

    // Multi-char operators (longest first)
    const start = index;
    const rest = trimmed.slice(index);
    if (rest.startsWith("==") && !rest.startsWith("===")) {
      throw new Error(
        formatSafeExpressionError(
          'Use strict equality (===) instead of "=="',
          trimmed,
          start,
        ),
      );
    }
    if (rest.startsWith("!=") && !rest.startsWith("!==")) {
      throw new Error(
        formatSafeExpressionError(
          'Use strict inequality (!==) instead of "!="',
          trimmed,
          start,
        ),
      );
    }
    const multi = rest.startsWith("!==")
      ? "!=="
      : rest.startsWith("===")
        ? "==="
        : rest.startsWith("&&")
          ? "&&"
          : rest.startsWith("||")
            ? "||"
            : rest.startsWith("<=")
              ? "<="
              : rest.startsWith(">=")
                ? ">="
                : rest.startsWith("??")
                  ? "??"
                  : undefined;

    if (multi) {
      index += multi.length;
      tokens.push({ type: "operator", value: multi, pos: start });
      continue;
    }

    // Single-char operators / punctuation
    switch (ch) {
      case "+":
      case "-":
      case "*":
      case "/":
      case "%":
      case "<":
      case ">":
      case "!":
        consume();
        tokens.push({ type: "operator", value: ch, pos: start });
        continue;
      case "(":
      case ")":
      case "{":
      case "}":
      case ":":
      case ",":
      case ".":
      case "?":
        consume();
        tokens.push({ type: "punctuation", value: ch, pos: start });
        continue;
      default:
        throw new Error(
          formatSafeExpressionError(
            `Unexpected character "${ch}"`,
            trimmed,
            start,
          ),
        );
    }
  }

  if (tokens.length > MAX_SAFE_TRANSFORM_EXPRESSION_TOKENS) {
    throw new Error(
      `Expression too complex (max ${MAX_SAFE_TRANSFORM_EXPRESSION_TOKENS} tokens)`,
    );
  }

  tokens.push({ type: "eof", pos: trimmed.length });
  return tokens;
}

class SafeExpressionParser {
  private index = 0;

  constructor(private readonly tokens: SafeExprToken[]) {}

  currentToken(): SafeExprToken {
    return this.peek();
  }

  private peek(): SafeExprToken {
    return this.tokens[this.index] ?? { type: "eof", pos: 0 };
  }

  private consume(): SafeExprToken {
    const tok = this.peek();
    this.index++;
    return tok;
  }

  private matchPunct(value: string): boolean {
    const tok = this.peek();
    if (tok.type === "punctuation" && tok.value === value) {
      this.consume();
      return true;
    }
    return false;
  }

  private expectPunct(value: string): void {
    const tok = this.peek();
    if (tok.type === "punctuation" && tok.value === value) {
      this.consume();
      return;
    }
    throw new Error(`Expected "${value}"`);
  }

  private matchOperator(value: string): boolean {
    const tok = this.peek();
    if (tok.type === "operator" && tok.value === value) {
      this.consume();
      return true;
    }
    return false;
  }

  parseExpression(): SafeExprNode {
    return this.parseTernary();
  }

  private parseTernary(): SafeExprNode {
    const test = this.parseLogicalOr();
    if (this.matchPunct("?")) {
      const consequent = this.parseExpression();
      this.expectPunct(":");
      const alternate = this.parseExpression();
      return { type: "conditional", test, consequent, alternate };
    }
    return test;
  }

  private parseLogicalOr(): SafeExprNode {
    let node = this.parseLogicalAnd();
    while (this.matchOperator("||")) {
      const right = this.parseLogicalAnd();
      node = { type: "binary", operator: "||", left: node, right };
    }
    return node;
  }

  private parseLogicalAnd(): SafeExprNode {
    let node = this.parseNullish();
    while (this.matchOperator("&&")) {
      const right = this.parseNullish();
      node = { type: "binary", operator: "&&", left: node, right };
    }
    return node;
  }

  private parseNullish(): SafeExprNode {
    let node = this.parseEquality();
    while (this.matchOperator("??")) {
      const right = this.parseEquality();
      node = { type: "binary", operator: "??", left: node, right };
    }
    return node;
  }

  private parseEquality(): SafeExprNode {
    let node = this.parseComparison();
    while (true) {
      const token = this.peek();
      if (
        token.type === "operator" &&
        (token.value === "===" ||
          token.value === "!==" ||
          token.value === "==" ||
          token.value === "!=")
      ) {
        this.consume();
        node = {
          type: "binary",
          operator: token.value,
          left: node,
          right: this.parseComparison(),
        };
        continue;
      }
      break;
    }
    return node;
  }

  private parseComparison(): SafeExprNode {
    let node = this.parseAdditive();
    while (true) {
      if (this.matchOperator("<=")) {
        const right = this.parseAdditive();
        node = { type: "binary", operator: "<=", left: node, right };
        continue;
      }
      if (this.matchOperator(">=")) {
        const right = this.parseAdditive();
        node = { type: "binary", operator: ">=", left: node, right };
        continue;
      }
      if (this.matchOperator("<")) {
        const right = this.parseAdditive();
        node = { type: "binary", operator: "<", left: node, right };
        continue;
      }
      if (this.matchOperator(">")) {
        const right = this.parseAdditive();
        node = { type: "binary", operator: ">", left: node, right };
        continue;
      }
      break;
    }
    return node;
  }

  private parseAdditive(): SafeExprNode {
    let node = this.parseMultiplicative();
    while (true) {
      if (this.matchOperator("+")) {
        const right = this.parseMultiplicative();
        node = { type: "binary", operator: "+", left: node, right };
        continue;
      }
      if (this.matchOperator("-")) {
        const right = this.parseMultiplicative();
        node = { type: "binary", operator: "-", left: node, right };
        continue;
      }
      break;
    }
    return node;
  }

  private parseMultiplicative(): SafeExprNode {
    let node = this.parseUnary();
    while (true) {
      if (this.matchOperator("*")) {
        const right = this.parseUnary();
        node = { type: "binary", operator: "*", left: node, right };
        continue;
      }
      if (this.matchOperator("/")) {
        const right = this.parseUnary();
        node = { type: "binary", operator: "/", left: node, right };
        continue;
      }
      if (this.matchOperator("%")) {
        const right = this.parseUnary();
        node = { type: "binary", operator: "%", left: node, right };
        continue;
      }
      break;
    }
    return node;
  }

  private parseUnary(): SafeExprNode {
    if (this.matchOperator("!")) {
      return { type: "unary", operator: "!", argument: this.parseUnary() };
    }
    if (this.matchOperator("+")) {
      return { type: "unary", operator: "+", argument: this.parseUnary() };
    }
    if (this.matchOperator("-")) {
      return { type: "unary", operator: "-", argument: this.parseUnary() };
    }
    return this.parseMember();
  }

  private parseMember(): SafeExprNode {
    let node = this.parsePrimary();
    while (this.matchPunct(".")) {
      const tok = this.peek();
      if (tok.type !== "identifier") {
        throw new Error("Expected property identifier after '.'");
      }
      const prop = tok.value;
      if (UNSAFE_CONTEXT_KEYS.has(prop)) {
        throw new Error(`Property access is not allowed: ${prop}`);
      }
      this.consume();
      node = { type: "member", object: node, property: prop };
    }
    return node;
  }

  private parsePrimary(): SafeExprNode {
    const tok = this.peek();

    if (tok.type === "operand") {
      this.consume();
      return tok;
    }

    if (tok.type === "number") {
      this.consume();
      return { type: "literal", value: tok.value };
    }

    if (tok.type === "string") {
      this.consume();
      return { type: "literal", value: tok.value };
    }

    if (tok.type === "identifier") {
      this.consume();
      if (tok.value === "true") return { type: "literal", value: true };
      if (tok.value === "false") return { type: "literal", value: false };
      if (tok.value === "null") return { type: "literal", value: null };
      return { type: "identifier", name: tok.value };
    }

    if (tok.type === "punctuation" && tok.value === "(") {
      this.consume();
      const expr = this.parseExpression();
      this.expectPunct(")");
      return expr;
    }

    if (tok.type === "punctuation" && tok.value === "{") {
      this.consume();
      const properties: Array<{ key: string; value: SafeExprNode }> = [];

      if (this.matchPunct("}")) {
        return { type: "object", properties };
      }

      while (true) {
        const keyTok = this.peek();
        if (keyTok.type !== "identifier" && keyTok.type !== "string") {
          throw new Error("Expected object key");
        }
        const key = keyTok.value;
        if (UNSAFE_CONTEXT_KEYS.has(key)) {
          throw new Error(`Object keys are not allowed: ${key}`);
        }
        this.consume();
        this.expectPunct(":");
        const value = this.parseExpression();
        properties.push({ key, value });
        if (this.matchPunct(",")) {
          const next = this.peek();
          if (next.type === "punctuation" && next.value === "}") {
            this.consume();
            break;
          }
          continue;
        }
        this.expectPunct("}");
        break;
      }

      return { type: "object", properties };
    }

    throw new Error("Unexpected token");
  }

  isAtEnd(): boolean {
    return this.peek().type === "eof";
  }
}

function validateIdentifiersInAst(
  node: SafeExprNode,
  allowed: ReadonlySet<string>,
): void {
  switch (node.type) {
    case "operand":
    case "literal":
      return;
    case "identifier":
      if (!allowed.has(node.name)) {
        throw new Error(`Unknown identifier: ${node.name}`);
      }
      return;
    case "member":
      validateIdentifiersInAst(node.object, allowed);
      return;
    case "unary":
      validateIdentifiersInAst(node.argument, allowed);
      return;
    case "binary":
      validateIdentifiersInAst(node.left, allowed);
      validateIdentifiersInAst(node.right, allowed);
      return;
    case "conditional":
      validateIdentifiersInAst(node.test, allowed);
      validateIdentifiersInAst(node.consequent, allowed);
      validateIdentifiersInAst(node.alternate, allowed);
      return;
    case "object":
      for (const prop of node.properties) {
        validateIdentifiersInAst(prop.value, allowed);
      }
      return;
  }
}

function compileSafeTransformExpression(
  expression: string,
  allowedIdentifiers: readonly string[],
): SafeExprNode {
  const ast = parseSafeExpression(
    expression,
    tokenizeSafeExpression(expression),
  );
  validateIdentifiersInAst(ast, new Set(allowedIdentifiers));
  return ast;
}

function parseSafeExpression(
  expression: string,
  tokens: SafeExprToken[],
): SafeExprNode {
  const parser = new SafeExpressionParser(tokens);
  const ast = parser.parseExpression();
  if (!parser.isAtEnd()) {
    const tok = parser.currentToken();
    throw new Error(
      formatSafeExpressionError("Unexpected token", expression, tok.pos),
    );
  }
  return ast;
}

// Conditions use the shared expression parser for precedence and short-circuit
// evaluation. Tokenize the definition before binding any run data. A status
// string containing quotes or operators must remain a single operand.
function compilePipelineCondition(expression: string): SafeExprNode {
  if (expression.length > MAX_SAFE_TRANSFORM_EXPRESSION_LENGTH) {
    throw new Error("Condition exceeds the 512-character limit");
  }
  const lexemes = Array.from(
    expression.matchAll(
      /\s+|\$\{context\.[^{}]+\}|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|!==?|===?|<=|>=|&&|\|\||[\w.-]+|./gs,
    ),
  ).filter(([value]) => value.trim().length > 0);
  if (lexemes.length > MAX_SAFE_TRANSFORM_EXPRESSION_TOKENS) {
    throw new Error("Condition has too many tokens");
  }
  const comparisons = new Set(["==", "===", "!=", "!==", "<", "<=", ">", ">="]);
  const tokens = lexemes.map((match): SafeExprToken => {
    const [value] = match;
    const pos = match.index!;
    if (comparisons.has(value) || ["&&", "||", "!"].includes(value)) {
      return { type: "operator", value, pos };
    }
    if (value === "(" || value === ")")
      return { type: "punctuation", value, pos };
    if (value === "true" || value === "false" || value === "null")
      return { type: "identifier", value, pos };
    if (/^-?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value))
      return { type: "number", value: Number(value), pos };

    const ref = /^\$\{context\.([^{}]+)\}$/.exec(value);
    if (ref) {
      const path = ref[1]!;
      if (!isSafePipelineContextPath(path))
        throw new Error("Invalid condition reference");
      return {
        type: "operand",
        read: (context) => getValueByPath(context, path),
        pos,
      };
    }
    if (value.startsWith("'") || value.startsWith('"')) {
      const literal = tokenizeSafeExpression(value)[0];
      if (literal?.type !== "string")
        throw new Error("Expected a quoted string");
      for (const match of literal.value.matchAll(/\$\{context\.([^}]*)\}/g)) {
        if (!isSafePipelineContextPath(match[1]!))
          throw new Error("Invalid condition reference");
      }
      return {
        type: "operand",
        read: (context) => substituteVariables(literal.value, context),
        pos,
      };
    }
    if (/^[\w.-]+$/.test(value)) return { type: "identifier", value, pos };
    throw new Error(
      formatSafeExpressionError("Unexpected condition token", expression, pos),
    );
  });
  tokens.push({ type: "eof", pos: expression.length });
  return bindConditionOperands(parseSafeExpression(expression, tokens));
}

function bindConditionOperands(
  node: SafeExprNode,
  comparison = false,
  depth = 0,
): SafeExprNode {
  if (depth > MAX_SAFE_TRANSFORM_EXPRESSION_DEPTH)
    throw new Error("Condition too deep");
  switch (node.type) {
    case "binary": {
      const compare = node.operator !== "&&" && node.operator !== "||";
      return {
        ...node,
        left: bindConditionOperands(node.left, compare, depth + 1),
        right: bindConditionOperands(node.right, compare, depth + 1),
      };
    }
    case "unary":
      return {
        ...node,
        argument: bindConditionOperands(node.argument, false, depth + 1),
      };
    case "identifier": {
      // Bare words are string literals in comparisons and context paths in guards.
      const path = node.name;
      if (comparison) return { type: "literal", value: path };
      if (!isSafePipelineContextPath(path))
        throw new Error("Invalid condition reference");
      return {
        type: "operand",
        read: (context) => isConditionTruthy(getValueByPath(context, path)),
      };
    }
    case "operand":
      return comparison
        ? node
        : {
            type: "operand",
            read: (context) => isConditionTruthy(node.read(context)),
          };
    case "literal":
      return node;
    default:
      throw new Error("Unsupported condition expression");
  }
}

function isConditionTruthy(value: unknown): boolean {
  return Boolean(value) && value !== "false" && value !== "0";
}

/** Loose condition equality historically received stringified scalar inputs. */
function conditionScalar(value: unknown): unknown {
  if (value === "true") return true;
  if (value === "false") return false;
  if (value === "null") return null;
  if (typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value))
    return Number(value);
  return value;
}

function evaluateCondition(
  expression: string,
  scope: StepExecutionScope,
): boolean {
  // All conditions were compiled before the first step started.
  return Boolean(
    evaluateSafeExpression(scope.conditions.get(expression)!, scope.context),
  );
}

export function isSafeTransformExpression(
  expression: string,
  allowedIdentifiers: readonly string[],
): boolean {
  try {
    compileSafeTransformExpression(expression, allowedIdentifiers);
    return true;
  } catch {
    return false;
  }
}

function evaluateSafeExpression(
  node: SafeExprNode,
  env: Record<string, unknown>,
  depth = 0,
): unknown {
  if (depth > MAX_SAFE_TRANSFORM_EXPRESSION_DEPTH) {
    throw new Error("Expression too deep");
  }

  switch (node.type) {
    case "operand":
      return node.read(env);

    case "literal":
      return node.value;

    case "identifier":
      return env[node.name];

    case "member": {
      const obj = evaluateSafeExpression(node.object, env, depth + 1);
      if (obj === null || obj === undefined) return undefined;
      if (typeof obj !== "object" && typeof obj !== "function")
        return undefined;
      if (UNSAFE_CONTEXT_KEYS.has(node.property)) {
        throw new Error(`Property access is not allowed: ${node.property}`);
      }
      return (obj as Record<string, unknown>)[node.property];
    }

    case "unary": {
      const val = evaluateSafeExpression(node.argument, env, depth + 1);
      switch (node.operator) {
        case "!":
          return !val;
        case "+":
          return Number(val);
        case "-":
          return -Number(val);
      }
      return undefined;
    }

    case "binary": {
      // Short-circuit ops first
      if (node.operator === "&&") {
        const left = evaluateSafeExpression(node.left, env, depth + 1);
        return left ? evaluateSafeExpression(node.right, env, depth + 1) : left;
      }
      if (node.operator === "||") {
        const left = evaluateSafeExpression(node.left, env, depth + 1);
        return left ? left : evaluateSafeExpression(node.right, env, depth + 1);
      }
      if (node.operator === "??") {
        const left = evaluateSafeExpression(node.left, env, depth + 1);
        return left === null || left === undefined
          ? evaluateSafeExpression(node.right, env, depth + 1)
          : left;
      }

      const left = evaluateSafeExpression(node.left, env, depth + 1);
      const right = evaluateSafeExpression(node.right, env, depth + 1);

      switch (node.operator) {
        case "+":
          return typeof left === "string" || typeof right === "string"
            ? `${String(left ?? "")}${String(right ?? "")}`
            : Number(left) + Number(right);
        case "-":
          return Number(left) - Number(right);
        case "*":
          return Number(left) * Number(right);
        case "/":
          return Number(left) / Number(right);
        case "%":
          return Number(left) % Number(right);
        case "==":
          return conditionScalar(left) === conditionScalar(right);
        case "!=":
          return conditionScalar(left) !== conditionScalar(right);
        case "===":
          return left === right;
        case "!==":
          return left !== right;
        case "<":
          return Number(left) < Number(right);
        case "<=":
          return Number(left) <= Number(right);
        case ">":
          return Number(left) > Number(right);
        case ">=":
          return Number(left) >= Number(right);
      }
      return undefined;
    }

    case "conditional": {
      const test = evaluateSafeExpression(node.test, env, depth + 1);
      return test
        ? evaluateSafeExpression(node.consequent, env, depth + 1)
        : evaluateSafeExpression(node.alternate, env, depth + 1);
    }

    case "object": {
      const obj = Object.create(null) as Record<string, unknown>;
      for (const prop of node.properties) {
        if (UNSAFE_CONTEXT_KEYS.has(prop.key)) {
          throw new Error(`Object keys are not allowed: ${prop.key}`);
        }
        obj[prop.key] = evaluateSafeExpression(prop.value, env, depth + 1);
      }
      return obj;
    }
  }
}

/**
 * Execute a transform step.
 */
async function executeTransform(
  config: TransformConfig,
  context: Record<string, unknown>,
): Promise<{ transformedValues: number }> {
  const log = getLogger();
  let transformedCount = 0;

  log.info(
    { operationsCount: config.operations.length },
    "[PIPELINE] Starting transform step",
  );

  for (const operation of config.operations) {
    switch (operation.op) {
      case "set": {
        setValueByPath(context, operation.path, operation.value);
        transformedCount++;
        break;
      }

      case "delete": {
        deleteValueByPath(context, operation.path);
        transformedCount++;
        break;
      }

      case "merge": {
        const sourceValue = getValueByPath(context, operation.source);
        const targetValue = getValueByPath(context, operation.target);
        if (
          typeof sourceValue === "object" &&
          typeof targetValue === "object"
        ) {
          setValueByPath(context, operation.target, {
            ...(targetValue as object),
            ...(sourceValue as object),
          });
          transformedCount++;
        }
        break;
      }

      case "map": {
        const sourceArray = getValueByPath(context, operation.source);
        if (Array.isArray(sourceArray)) {
          const ast = compileSafeTransformExpression(
            operation.expression,
            TRANSFORM_MAP_ALLOWED_IDENTIFIERS,
          );
          const mapped = sourceArray.map((item, index) =>
            evaluateSafeExpression(ast, { $item: item, $index: index }),
          );
          setValueByPath(context, operation.target, mapped);
          transformedCount++;
        }
        break;
      }

      case "filter": {
        const filterSource = getValueByPath(context, operation.source);
        if (Array.isArray(filterSource)) {
          const ast = compileSafeTransformExpression(
            operation.condition,
            TRANSFORM_MAP_ALLOWED_IDENTIFIERS,
          );
          const filtered = filterSource.filter((item, index) =>
            Boolean(
              evaluateSafeExpression(ast, { $item: item, $index: index }),
            ),
          );
          setValueByPath(context, operation.target, filtered);
          transformedCount++;
        }
        break;
      }

      case "reduce": {
        const reduceSource = getValueByPath(context, operation.source);
        if (Array.isArray(reduceSource)) {
          const ast = compileSafeTransformExpression(
            operation.expression,
            TRANSFORM_REDUCE_ALLOWED_IDENTIFIERS,
          );
          const reduced = reduceSource.reduce(
            (acc, item, index) =>
              evaluateSafeExpression(ast, {
                $acc: acc,
                $item: item,
                $index: index,
              }),
            operation.initial,
          );
          setValueByPath(context, operation.target, reduced);
          transformedCount++;
        }
        break;
      }

      case "extract": {
        // Simple JSONPath-like extraction
        const extractSource = getValueByPath(context, operation.source);
        const extracted = getValueByPath(
          { root: extractSource } as Record<string, unknown>,
          `root${operation.query.replace(/^\$/, "")}`,
        );
        setValueByPath(context, operation.target, extracted);
        transformedCount++;
        break;
      }
    }
  }

  // Store final context snapshot in output variable
  if (config.outputVariable) {
    setValueByPath(context, config.outputVariable, { ...context });
  }

  log.info({ transformedCount }, "[PIPELINE] Transform step completed");

  return { transformedValues: transformedCount };
}

/**
 * Execute a webhook step.
 */
async function executeWebhook(
  config: WebhookConfig,
  context: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  const log = getLogger();
  const url = substituteVariables(config.url, context);
  const maskedUrl = maskUrlForLogging(url);
  const timeout = config.timeout ?? 30000;

  // SECURITY: Prevent SSRF by blocking requests to internal network addresses
  if (isPrivateNetworkUrl(url)) {
    throw new Error(
      "Webhook URL blocked: Cannot make requests to private/internal network addresses",
    );
  }

  log.info(
    { method: config.method, url: maskedUrl },
    "[PIPELINE] Starting webhook step",
  );

  // Build headers
  const headers: Record<string, string> = {};
  if (config.headers) {
    for (const [key, value] of Object.entries(config.headers)) {
      headers[key] = substituteVariables(value, context);
    }
  }

  // Add authentication
  if (config.auth) {
    switch (config.auth.type) {
      case "basic": {
        const username = substituteVariables(
          config.auth.username ?? "",
          context,
        );
        const password = substituteVariables(
          config.auth.password ?? "",
          context,
        );
        headers["Authorization"] = `Basic ${btoa(`${username}:${password}`)}`;
        break;
      }
      case "bearer": {
        const token = substituteVariables(config.auth.token ?? "", context);
        headers["Authorization"] = `Bearer ${token}`;
        break;
      }
      case "api_key": {
        const headerName = config.auth.headerName ?? "X-API-Key";
        const apiKey = substituteVariables(config.auth.apiKey ?? "", context);
        headers[headerName] = apiKey;
        break;
      }
    }
  }

  // Build request body
  let body: string | undefined;
  if (config.body && config.method !== "GET") {
    if (typeof config.body === "string") {
      body = substituteVariables(config.body, context);
    } else {
      body = JSON.stringify(config.body);
      if (!headers["Content-Type"]) {
        headers["Content-Type"] = "application/json";
      }
    }
  }

  // Make the request
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeout);

  // Combine signals
  const abortHandler = () => controller.abort();
  if (signal?.aborted) abortHandler();
  else signal?.addEventListener("abort", abortHandler, { once: true });

  let response: Response | undefined;
  try {
    response = await fetchSafeExternalUrl(url, {
      method: config.method,
      headers,
      body: body ?? null, // Convert undefined to null for fetch compatibility
      signal: controller.signal,
    });

    // Validate status
    const validStatuses = config.validateStatus ?? [200, 201, 202, 203, 204];
    if (!validStatuses.includes(response.status)) {
      throw new Error(`Webhook returned status ${response.status}`);
    }

    // Parse response
    const contentType = response.headers.get("content-type") ?? "";
    const responseText = await readPipelineOutput(
      response.body,
      { bytes: 0 },
      controller.signal,
    );
    const responseData: unknown = contentType.includes("application/json")
      ? JSON.parse(responseText)
      : responseText;

    // Extract fields if configured
    // Convert headers to plain object (Headers.entries() available in modern runtimes)
    const headersObj: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      headersObj[key] = value;
    });
    const result: Record<string, unknown> = {
      status: response.status,
      headers: headersObj,
      data: responseData,
    };

    if (config.extractFields) {
      for (const [targetKey, jsonPath] of Object.entries(
        config.extractFields,
      )) {
        result[targetKey] = getValueByPath(
          { data: responseData } as Record<string, unknown>,
          jsonPath.replace(/^\$\.?data\.?/, "data."),
        );
      }
    }

    // Store in output variable
    setContextKey(context, config.outputVariable, result);

    log.info({ status: response.status }, "[PIPELINE] Webhook step completed");

    return result;
  } finally {
    clearTimeout(timeoutId);
    signal?.removeEventListener("abort", abortHandler);
    controller.abort();
    // Also cancel rejected-status bodies, which never entered the reader.
    if (response?.body) void response.body.cancel().catch(() => {});
  }
}

/**
 * Execute a sub-pipeline step.
 */
async function executeSubPipeline(
  config: SubPipelineConfig,
  step: PipelineStep,
  scope: StepExecutionScope,
  parentRun: PipelineRun,
  signal?: AbortSignal,
): Promise<unknown> {
  const log = getLogger();
  if (signal?.aborted) throw new Error("Sub-pipeline execution cancelled");
  const timeout = config.timeout ?? 300000;
  if (
    config.waitForCompletion !== false &&
    (!Number.isSafeInteger(timeout) ||
      timeout <= 0 ||
      timeout > MAX_STEP_TIMEOUT_MS)
  ) {
    throw new PipelineExecutionError(
      "INVALID_PIPELINE",
      "Sub-pipeline timeout must be a positive supported integer",
    );
  }

  log.info(
    { pipelineId: config.pipelineId, version: config.version },
    "[PIPELINE] Starting sub-pipeline step",
  );

  const state = runExecutionStates.get(parentRun.id);
  const parentDefinition = runDefinitions.get(parentRun.id);
  if (!state || !parentDefinition)
    throw subPipelineRecoveryError("The parent run snapshot is unavailable.");
  const key = JSON.stringify([...scope.path, step.id]);
  let invocation = state.subPipelines?.[key];
  let admittedChild:
    | { pipeline: Pipeline; prepared: PreparedPipelineRun }
    | undefined;
  if (invocation !== undefined) {
    assertSubPipelineInvocation(
      invocation,
      parentRun,
      step,
      key,
      scope.context,
    );
    readSubPipelineChild(invocation);
  } else {
    const admitted = sqlite
      .transaction(() => {
        const saved = readPersistedRunState(parentRun.id);
        if (
          saved?.status !== "running" ||
          !saved.executionState?.owner ||
          !isCurrentRunOwner(saved.executionState.owner) ||
          saved.executionState.subPipelines?.[key] !== undefined
        ) {
          throw subPipelineRecoveryError(
            "The parent no longer owns this child admission.",
          );
        }
        const pipeline = refreshPipelineFromDb(config.pipelineId);
        if (!pipeline || !pipeline.enabled)
          throw new Error(
            `Sub-pipeline is unavailable or disabled: ${config.pipelineId}`,
          );
        if (config.version !== undefined && pipeline.version !== config.version)
          throw new Error(
            `Sub-pipeline version mismatch: expected ${config.version}, got ${pipeline.version}`,
          );
        const now = new Date();
        const inputs = resolveSubPipelineInputs(config, scope.context);
        const prepared = preparePipelineRun(
          pipeline,
          { params: inputs, triggeredBy: { type: "api", id: parentRun.id } },
          now,
        );
        const tree = admitPipelineChildTree(
          parentRun,
          saved.executionState,
          prepared.run,
        );
        prepared.executionState.tree = tree;
        const childDeadline =
          now.getTime() +
          (config.waitForCompletion === false ? 300000 : timeout);
        const receipt: SubPipelineInvocation = {
          version: 1,
          parentRunId: parentRun.id,
          parentPipelineId: parentRun.pipelineId,
          parentPipelineVersion: parentRun.pipelineVersion,
          invocationKey: key,
          stepId: step.id,
          childRunId: prepared.run.id,
          pipelineId: pipeline.id,
          pipelineVersion: pipeline.version,
          definitionHash: createHash("sha256")
            .update(JSON.stringify(prepared.definition))
            .digest("hex"),
          inputs,
          initialContext: JSON.parse(JSON.stringify(prepared.run.context)),
          waitForCompletion: config.waitForCompletion !== false,
          startedAt: now.getTime(),
          deadline: Math.min(childDeadline, scope.deadline ?? Infinity),
          deadlineFromStep:
            scope.deadline !== undefined && scope.deadline <= childDeadline,
          tree: structuredClone(tree),
        };
        prepared.executionState.parentInvocation = structuredClone(receipt);
        const subPipelines = { ...state.subPipelines, [key]: receipt };
        persistRunToDb(prepared.run, prepared);
        persistRunToDb(parentRun, {
          definition: parentDefinition,
          executionState: { ...state, subPipelines },
        });
        return { pipeline, prepared, receipt, subPipelines };
      })
      .immediate();
    // No runtime map or child execution changes until BOTH snapshots commit.
    state.subPipelines = admitted.subPipelines;
    invocation = admitted.receipt;
    admittedChild = admitted;
  }
  const receipt = invocation;
  const context = scope.context;
  // Older receipts saved the minimum deadline without its source. A shortened
  // wait or an equal explicit step budget identifies a hard deadline there.
  const childBudget = receipt.waitForCompletion ? timeout : 300000;
  const hardDeadline =
    receipt.deadlineFromStep ??
    (receipt.deadline < receipt.startedAt + childBudget ||
      scope.deadline === receipt.deadline ||
      (step.timeout !== undefined && step.timeout <= childBudget));
  const enforceChildStepDeadline = () => {
    if (hardDeadline && Date.now() >= receipt.deadline) {
      throw new PipelineExecutionError(
        "STEP_TIMEOUT",
        `Step ${step.id} exceeded its admitted execution deadline`,
      );
    }
  };
  let detached = false;

  try {
    // Cancellation can race child admission. A detached child is independent
    // only after its handoff succeeds, not merely because it was spawned.
    if (signal?.aborted) throw new Error("Sub-pipeline execution cancelled");
    enforceChildStepDeadline();
    if (admittedChild) {
      // Synchronous admission can outlast the deadline before its timer runs.
      // The owned finally block settles a committed but never-started child.
      if (Date.now() >= receipt.deadline)
        throw new Error(`Sub-pipeline timeout after ${timeout}ms`);
      activatePipelineRun(admittedChild.pipeline, admittedChild.prepared);
    }
    // Reclaim only this exact, durably admitted child. Live foreign owners are
    // observed without claiming their execution; all paused children use the
    // same replay guards and atomic ownership claim as an explicit child Resume.
    let child = sqlite.transaction(() => readSubPipelineChild(receipt))();
    assertSubPipelineChildResumable(child, new Set([parentRun.id]));
    if (
      child.run.status === "running" &&
      !activeRunExecutions.has(child.run.id) &&
      isRunOwnerGone(child.executionState.owner)
    ) {
      sqlite
        .transaction(() => {
          const current = readSubPipelineChild(receipt);
          if (
            current.run.status !== "running" ||
            !isRunOwnerGone(current.executionState.owner)
          )
            return;
          sqlite
            .query(`UPDATE pipeline_runs SET status = 'paused', error_code = 'RUN_INTERRUPTED',
          error_message = 'The owning gateway stopped; the exact child awaits explicit recovery'
          WHERE id = ? AND status = 'running'`)
            .run(receipt.childRunId);
          sqlite
            .query(
              "UPDATE pipeline_step_results SET status = 'pending' WHERE run_id = ? AND status = 'running'",
            )
            .run(receipt.childRunId);
        })
        .immediate();
      child = readSubPipelineChild(receipt);
    }
    if (child.run.status === "paused" && Date.now() < receipt.deadline) {
      refreshPipelineFromDb(receipt.pipelineId);
      await resumeRun(receipt.childRunId);
    }
    if (signal?.aborted) throw new Error("Sub-pipeline execution cancelled");
    if (config.waitForCompletion === false) {
      const { run, executionState } = readSubPipelineChild(receipt);
      enforceChildStepDeadline();
      if (run.status === "paused" || executionState.cleanupError)
        throw subPipelineRecoveryError(
          "The admitted child has not started or still requires recovery; its handoff cannot be acknowledged.",
        );
      const result = {
        runId: run.id,
        pipelineId: config.pipelineId,
        status: run.status,
      };
      setContextKey(context, config.outputVariable, result);
      detached = true;
      return result;
    }

    for (;;) {
      if (signal?.aborted) throw new Error("Sub-pipeline execution cancelled");
      const current = readSubPipelineChild(receipt);
      const currentRun = current.run;
      if (current.executionState.cleanupError) {
        throw new PipelineExecutionError(
          "RUN_CLEANUP_FAILED",
          "Sub-pipeline cleanup requires operator review",
        );
      }
      if (["completed", "failed", "cancelled"].includes(currentRun.status)) {
        // A visible terminal status can precede subprocess/agent cleanup.
        // Retain the parent's worker slot until that execution is settled.
        await activeRunExecutions.get(receipt.childRunId);
        if (
          readSubPipelineChild(receipt).executionState.executionSettled !== true
        )
          throw subPipelineRecoveryError(
            "The child has no terminal cleanup receipt.",
          );
        enforceChildStepDeadline();
        const result = {
          runId: currentRun.id,
          pipelineId: config.pipelineId,
          status: currentRun.status,
          context: currentRun.context,
        };
        setContextKey(context, config.outputVariable, result);
        if (currentRun.status !== "completed") {
          throw new Error(
            `Sub-pipeline ${currentRun.status}: ${currentRun.error?.message ?? receipt.childRunId}`,
          );
        }
        log.info(
          { runId: currentRun.id, status: currentRun.status },
          "[PIPELINE] Sub-pipeline step completed",
        );
        return result;
      }
      const remaining = receipt.deadline - Date.now();
      if (remaining <= 0) {
        enforceChildStepDeadline();
        throw new Error(`Sub-pipeline timeout after ${timeout}ms`);
      }
      await sleep(Math.min(100, remaining), signal);
    }
  } finally {
    if (!detached)
      await settleSubPipelineChild(
        receipt,
        parentRun,
        parentRun.status === "paused",
      );
  }
}

async function settleSubPipelineChild(
  invocation: SubPipelineInvocation,
  parentRun: PipelineRun,
  pause: boolean,
): Promise<void> {
  try {
    const child = readSubPipelineChild(invocation);
    if (child.executionState.cleanupError)
      throw new Error("Child cleanup requires operator review");
    if (child.run.status === "running" || child.run.status === "paused") {
      assertRunMutationOwnership(child.executionState.owner);
      if (!activeRunExecutions.has(child.run.id)) {
        // A dead gateway is not proof that its external command stopped.
        if (child.executionState.executionSettled !== true)
          assertSubPipelineChildResumable(
            { ...child, run: { ...child.run, status: "paused" } },
            new Set([parentRun.id]),
          );
        runs.set(child.run.id, child.run);
        runDefinitions.set(child.run.id, child.definition);
        runExecutionStates.set(child.run.id, child.executionState);
      }
      if (pause) {
        if (child.run.status === "running") pauseRun(child.run.id);
      } else cancelRun(child.run.id);
    }
    await activeRunExecutions.get(child.run.id);
    const saved = readSubPipelineChild(invocation);
    if (
      !(
        pause
          ? ["paused", "completed", "failed", "cancelled"]
          : ["completed", "failed", "cancelled"]
      ).includes(saved.run.status) ||
      saved.executionState.executionSettled !== true ||
      saved.executionState.cleanupError
    ) {
      throw new Error("Child execution has no verified cleanup receipt");
    }
  } catch (error) {
    const message = `Sub-pipeline ${invocation.childRunId} could not be safely stopped. Review its execution before resuming or cancelling this pipeline: ${error instanceof Error ? error.message : String(error)}`;
    const state = runExecutionStates.get(parentRun.id);
    if (state) state.cleanupError = message;
    throw new PipelineExecutionError("RUN_CLEANUP_FAILED", message);
  }
}

// ============================================================================
// Helper functions for path-based context manipulation
// ============================================================================

export function isSafePipelineContextKey(key: string): boolean {
  const trimmed = key.trim();
  if (trimmed.length === 0) return false;
  return !UNSAFE_CONTEXT_KEYS.has(trimmed);
}

export function isSafePipelineContextPath(path: string): boolean {
  const trimmed = path.trim();
  if (trimmed.length === 0) return false;

  const parts = trimmed.split(".");
  for (const part of parts) {
    if (!part) return false;
    if (UNSAFE_CONTEXT_KEYS.has(part)) return false;
  }
  return true;
}

function assertSafePipelineContextKey(key: string, purpose: string): void {
  if (!isSafePipelineContextKey(key)) {
    throw new Error(`Unsafe ${purpose}: ${key}`);
  }
}

function assertSafePipelineContextPath(path: string, purpose: string): void {
  const trimmed = path.trim();
  if (trimmed.length === 0) return;

  const parts = trimmed.split(".");
  for (const part of parts) {
    if (!part) {
      throw new Error(`Invalid ${purpose}: ${path}`);
    }
    if (UNSAFE_CONTEXT_KEYS.has(part)) {
      throw new Error(`Unsafe ${purpose}: ${path}`);
    }
  }
}

function setContextKey(
  context: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  assertSafePipelineContextKey(key, "context key");
  context[key] = value;
}

function deleteContextKey(context: Record<string, unknown>, key: string): void {
  assertSafePipelineContextKey(key, "context key");
  delete context[key];
}

/**
 * Get a value from context by dot-notation path.
 */
function getValueByPath(obj: Record<string, unknown>, path: string): unknown {
  assertSafePipelineContextPath(path, "path");
  const parts = path.split(".");
  let current: unknown = obj;

  for (const part of parts) {
    if (current === null || current === undefined) return undefined;
    if (typeof current !== "object" || !Object.hasOwn(current, part))
      return undefined;
    current = (current as Record<string, unknown>)[part];
  }

  return current;
}

/**
 * Set a value in context by dot-notation path.
 */
function setValueByPath(
  obj: Record<string, unknown>,
  path: string,
  value: unknown,
): void {
  assertSafePipelineContextPath(path, "path");
  const parts = path.split(".");
  let current: Record<string, unknown> = obj;

  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    if (!part) continue;
    // Note: typeof null === "object" in JS, so we need an explicit null check
    if (
      !(part in current) ||
      current[part] === null ||
      typeof current[part] !== "object"
    ) {
      current[part] = {};
    }
    current = current[part] as Record<string, unknown>;
  }

  const lastPart = parts[parts.length - 1];
  if (lastPart) {
    current[lastPart] = value;
  }
}

/**
 * Delete a value from context by dot-notation path.
 */
function deleteValueByPath(obj: Record<string, unknown>, path: string): void {
  assertSafePipelineContextPath(path, "path");
  const parts = path.split(".");
  let current: Record<string, unknown> = obj;

  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    if (!part) continue;
    // Note: typeof null === "object" in JS, so we need an explicit null check
    if (
      !(part in current) ||
      current[part] === null ||
      typeof current[part] !== "object"
    ) {
      return; // Path doesn't exist or is not traversable
    }
    current = current[part] as Record<string, unknown>;
  }

  const lastPart = parts[parts.length - 1];
  if (lastPart && lastPart in current) {
    delete current[lastPart];
  }
}

// ============================================================================
// Pipeline Execution Engine
// ============================================================================

/**
 * Execute a single step.
 */
async function executeStep(
  step: PipelineStep,
  run: PipelineRun,
  pipeline: Pipeline,
  scope: StepExecutionScope,
  executeStepsById: ExecuteSteps,
  signal?: AbortSignal,
): Promise<StepResult> {
  const log = getLogger();
  const startTime = Date.now();

  log.info(
    {
      pipelineId: pipeline.id,
      runId: run.id,
      stepId: step.id,
      stepName: step.name,
    },
    "[PIPELINE] Starting step execution",
  );

  // Check condition
  const invocationKey = JSON.stringify([...scope.path, step.id]);
  const checkpoint = runExecutionStates.get(run.id);
  const admittedContainer =
    (step.type === "loop" &&
      checkpoint?.loopFrames?.[invocationKey] !== undefined) ||
    (step.type === "conditional" &&
      checkpoint?.conditionalFrames?.[invocationKey] !== undefined) ||
    (step.type === "parallel" &&
      checkpoint?.parallelFrames?.[invocationKey] !== undefined) ||
    (step.type === "sub_pipeline" &&
      checkpoint?.subPipelines?.[invocationKey] !== undefined);
  if (step.condition && !admittedContainer) {
    const shouldExecute = evaluateCondition(step.condition, scope);
    if (!shouldExecute) {
      log.info(
        { stepId: step.id, condition: step.condition },
        "[PIPELINE] Step skipped due to condition",
      );
      step.status = "skipped";
      return {
        success: true,
        output: { skipped: true, reason: "condition not met" },
        durationMs: Date.now() - startTime,
        retryCount: 0,
      };
    }
  }

  // Get retry policy
  const retryPolicy =
    step.retryPolicy ??
    runDefinitions.get(run.id)?.retryPolicy ??
    DEFAULT_RETRY_POLICY;

  // One budget covers the whole step, including retries and nested work. Abort
  // the executor cooperatively and await its cleanup; racing a timeout promise
  // would leave agents or subprocesses running after a terminal run receipt.
  const controller = new AbortController();
  const stepSignal = controller.signal;
  const onAbort = () => controller.abort(signal?.reason);
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  const containerAdmission =
    step.type === "conditional"
      ? checkpoint?.conditionalFrames?.[invocationKey]
      : step.type === "loop"
        ? checkpoint?.loopFrames?.[invocationKey]
        : step.type === "parallel"
          ? checkpoint?.parallelFrames?.[invocationKey]
          : undefined;
  const deadline =
    containerAdmission?.version === 2
      ? (containerAdmission.deadline ?? undefined)
      : step.timeout === undefined
        ? undefined
        : (restoredApprovalStepDeadline(
            run.id,
            step,
            invocationKey,
            checkpoint,
          ) ?? startTime + step.timeout);
  if (
    checkpoint &&
    containerAdmission?.version === 2 &&
    deadline !== undefined &&
    deadline <= startTime
  ) {
    settleExpiredAccountAdmissions(
      run,
      checkpoint,
      step,
      [...scope.path, step.id],
      startTime,
    );
  }
  const inheritedDeadline = Math.min(
    deadline ?? Infinity,
    scope.deadline ?? Infinity,
  );
  let timeoutError: PipelineExecutionError | undefined;
  const expireDeadline = (): void => {
    if (stepSignal.aborted) return;
    timeoutError = new PipelineExecutionError(
      "STEP_TIMEOUT",
      step.timeout === undefined
        ? `Step ${step.id} exceeded its admitted execution deadline`
        : `Step ${step.id} exceeded its ${step.timeout}ms execution timeout`,
    );
    controller.abort(timeoutError);
  };
  const enforceDeadline = (): void => {
    if (deadline !== undefined && Date.now() >= deadline) expireDeadline();
  };
  const timeoutId =
    deadline === undefined || stepSignal.aborted
      ? undefined
      : setTimeout(expireDeadline, Math.max(0, deadline - Date.now()));
  const executeChildren: ExecuteSteps = async (
    ids,
    childSignal,
    childScope,
  ) => {
    // Check the clock as well as the timer so a series of synchronous transforms
    // cannot starve the timer and dispatch more children beyond the deadline.
    for (const id of ids) {
      enforceDeadline();
      if (stepSignal.aborted) {
        throw timeoutError ?? new Error("Execution cancelled");
      }
      const selectedScope = childScope ?? scope;
      await executeStepsById([id], childSignal ?? stepSignal, {
        ...selectedScope,
        ...(Number.isFinite(inheritedDeadline) && {
          deadline: Math.min(
            inheritedDeadline,
            selectedScope.deadline ?? Infinity,
          ),
        }),
      });
    }
  };

  // Determine if error is retryable
  const isRetryable = (error: unknown): boolean => {
    // Invocation of Send is irreversible even when its receipt is absent.
    // No configured error allowlist may turn uncertain task work into a replay.
    if (error instanceof AgentTaskExecutionError && !error.retrySafe)
      return false;
    const cause =
      error instanceof AgentTaskExecutionError ? error.originalCause : error;
    // A fresh agent cannot repair invalid budgets, unavailable context telemetry,
    // or stale ownership. Only retrieval outages merit automatic context retries.
    if (cause instanceof ContextPackError && cause.status !== 503) return false;
    // Leaf steps own their retries. Retrying a control-flow container repeats
    // children that already completed and can duplicate external effects.
    if (["loop", "parallel", "conditional", "sub_pipeline"].includes(step.type))
      return false;
    if (
      error instanceof PipelineExecutionError &&
      (APPROVAL_FAILURE_CODES.has(error.code) ||
        error.code === "AGENT_TASK_INTERRUPTED" ||
        error.code === "WEBHOOK_WAIT_TIMEOUT" ||
        error.code === "INVALID_WEBHOOK_WAIT" ||
        error.code === "PIPELINE_OUTPUT_LIMIT_EXCEEDED" ||
        error.code === "STEP_TIMEOUT" ||
        error.code === "RUN_CLEANUP_FAILED")
    ) {
      return false;
    }
    if (retryPolicy.retryableErrors?.length) {
      const errorCode =
        error instanceof Error
          ? (error as Error & { code?: string }).code
          : undefined;
      return retryPolicy.retryableErrors.includes(errorCode ?? "UNKNOWN");
    }
    // Default: retry on transient errors
    return !(error instanceof Error && error.message.includes("cancelled"));
  };

  try {
    const { result: output, retryCount } = await withRetry(
      async () => {
        enforceDeadline();
        if (stepSignal.aborted) {
          throw timeoutError ?? new Error("Execution cancelled");
        }
        switch (step.type) {
          case "agent_task": {
            const config = step.config as {
              type: "agent_task";
              config: AgentTaskConfig;
            };
            return executeAgentTask(
              config.config,
              scope,
              run,
              step.id,
              stepSignal,
              Number.isFinite(inheritedDeadline)
                ? inheritedDeadline
                : undefined,
            );
          }
          case "conditional": {
            const config = step.config as {
              type: "conditional";
              config: ConditionalConfig;
            };
            return executeConditional(
              config.config,
              run,
              step.id,
              {
                ...scope,
                ...(Number.isFinite(inheritedDeadline) && {
                  deadline: inheritedDeadline,
                }),
              },
              executeChildren,
            );
          }
          case "parallel": {
            const config = step.config as {
              type: "parallel";
              config: ParallelConfig;
            };
            return executeParallel(
              config.config,
              run,
              step.id,
              {
                ...scope,
                ...(Number.isFinite(inheritedDeadline) && {
                  deadline: inheritedDeadline,
                }),
              },
              executeChildren,
              stepSignal,
            );
          }
          case "approval": {
            const config = step.config as {
              type: "approval";
              config: ApprovalConfig;
            };
            const approval = await executeApproval(
              step,
              run,
              config.config,
              Number.isFinite(inheritedDeadline)
                ? { ...scope, deadline: inheritedDeadline }
                : scope,
              deadline,
              stepSignal,
            );
            if (!approval.approved) {
              throw new PipelineExecutionError(
                "APPROVAL_REJECTED",
                "Approval rejected",
              );
            }
            return approval;
          }
          case "script": {
            const config = step.config as {
              type: "script";
              config: ScriptConfig;
            };
            const result = await executeScript(
              config.config,
              scope.context,
              stepSignal,
            );
            if (result.exitCode !== 0) {
              throw new Error(
                `Script failed with exit code ${result.exitCode}: ${result.stderr}`,
              );
            }
            return result;
          }
          case "loop": {
            const config = step.config as { type: "loop"; config: LoopConfig };
            return executeLoop(
              config.config,
              run,
              step.id,
              {
                ...scope,
                ...(Number.isFinite(inheritedDeadline) && {
                  deadline: inheritedDeadline,
                }),
              },
              executeChildren,
              stepSignal,
            );
          }
          case "wait": {
            const config = step.config as { type: "wait"; config: WaitConfig };
            return executeWait(
              config.config,
              scope.context,
              run,
              step,
              invocationKey,
              inheritedDeadline,
              stepSignal,
            );
          }
          case "transform": {
            const config = step.config as {
              type: "transform";
              config: TransformConfig;
            };
            return executeTransform(config.config, scope.context);
          }
          case "webhook": {
            const config = step.config as {
              type: "webhook";
              config: WebhookConfig;
            };
            return executeWebhook(config.config, scope.context, stepSignal);
          }
          case "sub_pipeline": {
            const config = step.config as {
              type: "sub_pipeline";
              config: SubPipelineConfig;
            };
            return executeSubPipeline(
              config.config,
              step,
              {
                ...scope,
                ...(Number.isFinite(inheritedDeadline) && {
                  deadline: inheritedDeadline,
                }),
              },
              run,
              stepSignal,
            );
          }
          default:
            throw new Error(`Unknown step type: ${step.type}`);
        }
      },
      retryPolicy,
      isRetryable,
      stepSignal,
    );

    enforceDeadline();
    if (timeoutError) throw new RetryError(timeoutError, retryCount);

    log.info(
      {
        pipelineId: pipeline.id,
        runId: run.id,
        stepId: step.id,
        status: "completed",
        retryCount,
      },
      "[PIPELINE] Step completed successfully",
    );

    return {
      success: true,
      output,
      durationMs: Date.now() - startTime,
      retryCount,
    };
  } catch (error) {
    log.error(
      { error, pipelineId: pipeline.id, runId: run.id, stepId: step.id },
      "[PIPELINE] Step failed",
    );

    // Extract retry count and original error from RetryError
    const actualRetryCount = error instanceof RetryError ? error.retryCount : 0;
    const executionError =
      error instanceof RetryError ? error.originalCause : error;
    // Cleanup uncertainty and failed approval decisions take precedence over a
    // deadline. Never turn either into a failure a caller could safely ignore.
    const originalError =
      executionError instanceof PipelineExecutionError &&
      (executionError.code === "RUN_CLEANUP_FAILED" ||
        APPROVAL_FAILURE_CODES.has(executionError.code))
        ? executionError
        : (timeoutError ?? executionError);

    const journal =
      step.type === "agent_task"
        ? runExecutionStates.get(run.id)?.agentTasks?.[
            agentTaskInvocationKey(scope, step.id)
          ]
        : undefined;
    const taskDetails = isAgentTaskJournal(journal)
      ? { agentAttempts: copyAgentTaskAttempts(journal.attempts) }
      : executionError instanceof AgentTaskExecutionError
        ? executionError.details
        : undefined;

    return {
      success: false,
      error: {
        code:
          originalError instanceof Error
            ? ((originalError as Error & { code?: string }).code ??
              "STEP_FAILED")
            : "STEP_FAILED",
        message:
          originalError instanceof Error
            ? originalError.message
            : String(originalError),
        ...(taskDetails && { details: taskDetails }),
      },
      durationMs: Date.now() - startTime,
      retryCount: actualRetryCount,
    };
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
    signal?.removeEventListener("abort", onAbort);
  }
}

/** Validate an editable definition before accepting it through the API. */
export function validatePipelineSteps(
  steps: CreatePipelineInput["steps"],
): void {
  getRootStepIds(steps.map((step) => ({ ...step, status: "pending" })));
}

/**
 * Control-flow children are stored beside their parent in the flat definition.
 * Only roots belong to the outer execution sequence; parents choose their children.
 */
function getRootStepIds(
  steps: PipelineStep[],
  conditions = new Map<string, SafeExprNode>(),
): string[] {
  const stepMap = new Map<string, PipelineStep>();
  const childrenById = new Map<string, string[]>();
  const childIds = new Set<string>();
  for (const step of steps) {
    if (stepMap.has(step.id)) {
      throw new PipelineExecutionError(
        "INVALID_PIPELINE",
        `Duplicate step ID: ${step.id}`,
      );
    }
    if (step.type !== step.config.type) {
      throw new PipelineExecutionError(
        "INVALID_PIPELINE",
        `Step ${step.id} has a mismatched configuration type`,
      );
    }
    if (step.config.type === "agent_task") {
      validateAgentTaskFailover(step.config.config);
    }
    const predicates = [step.condition];
    if (step.config.type === "conditional") {
      predicates.push(step.config.config.condition);
    } else if (step.config.type === "loop") {
      const config = step.config.config;
      if (config.mode === "while") predicates.push(config.condition ?? "false");
      if (config.mode === "until") predicates.push(config.condition ?? "true");
    }
    for (const predicate of predicates) {
      if (predicate === undefined || conditions.has(predicate)) continue;
      try {
        conditions.set(predicate, compilePipelineCondition(predicate));
      } catch (error) {
        throw new PipelineExecutionError(
          "INVALID_PIPELINE",
          `Invalid condition on step ${step.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (
      step.config.type === "agent_task" &&
      step.config.config.contextPack !== undefined
    ) {
      const options = ContextPackOptionsSchema.safeParse(
        step.config.config.contextPack,
      );
      if (!options.success) {
        throw new PipelineExecutionError(
          "INVALID_PIPELINE",
          `Step ${step.id} has invalid context pack options: ${options.error.message}`,
        );
      }
      if (options.data.strategy) {
        try {
          createStrategy(
            options.data.strategy as NonNullable<
              ContextPackRequest["strategy"]
            >,
          );
        } catch (error) {
          throw new PipelineExecutionError(
            "INVALID_PIPELINE",
            `Step ${step.id} has an invalid context budget: ${String(error)}`,
          );
        }
      }
    }
    if (
      step.timeout !== undefined &&
      (!Number.isSafeInteger(step.timeout) ||
        step.timeout < 1 ||
        step.timeout > MAX_STEP_TIMEOUT_MS)
    ) {
      throw new PipelineExecutionError(
        "INVALID_PIPELINE",
        `Step ${step.id} timeout must be an integer between 1 and ${MAX_STEP_TIMEOUT_MS} milliseconds`,
      );
    }
    if (
      step.config.type === "wait" &&
      step.config.config.mode === "webhook" &&
      (!Number.isFinite(step.config.config.timeout) ||
        step.config.config.timeout <= 0 ||
        step.config.config.timeout > 2_147_483_647)
    ) {
      throw new PipelineExecutionError(
        "INVALID_WEBHOOK_WAIT",
        "Webhook wait timeout must be between 1 and 2147483647 milliseconds",
      );
    }
    if (step.config.type === "loop") {
      const config = step.config.config;
      for (const key of [
        config.itemVariable,
        config.indexVariable,
        config.outputVariable,
      ]) {
        assertSafePipelineContextKey(key, "loop variable");
      }
      if (
        !Number.isSafeInteger(config.maxIterations) ||
        config.maxIterations < 1 ||
        (config.mode === "times" &&
          (!Number.isSafeInteger(config.count) || (config.count ?? -1) < 0)) ||
        (config.parallelLimit !== undefined &&
          (!Number.isInteger(config.parallelLimit) ||
            config.parallelLimit < 1 ||
            config.parallelLimit > MAX_PARALLEL_LOOP_CONCURRENCY)) ||
        new Set([
          config.itemVariable,
          config.indexVariable,
          config.outputVariable,
        ]).size !== 3 ||
        (config.parallel &&
          config.mode !== "for_each" &&
          config.mode !== "times")
      ) {
        throw new PipelineExecutionError(
          "INVALID_PIPELINE",
          `Loop ${step.id} requires distinct variables, valid iteration limits, and parallel concurrency between 1 and ${MAX_PARALLEL_LOOP_CONCURRENCY}. Only for_each and times loops support parallel iterations.`,
        );
      }
    }
    stepMap.set(step.id, step);
    let children: string[] = [];
    switch (step.config.type) {
      case "conditional":
        children = [
          ...step.config.config.thenSteps,
          ...(step.config.config.elseSteps ?? []),
        ];
        break;
      case "parallel":
      case "loop":
        children = step.config.config.steps;
        break;
    }
    childrenById.set(step.id, children);
    for (const childId of children) childIds.add(childId);
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (stepId: string): void => {
    if (!stepMap.has(stepId)) {
      throw new PipelineExecutionError(
        "INVALID_PIPELINE",
        `Step ${stepId} not found`,
      );
    }
    if (visiting.has(stepId)) {
      throw new PipelineExecutionError(
        "INVALID_PIPELINE",
        `Control-flow cycle at step ${stepId}`,
      );
    }
    if (visited.has(stepId)) return;
    visiting.add(stepId);
    for (const childId of childrenById.get(stepId) ?? []) visit(childId);
    visiting.delete(stepId);
    visited.add(stepId);
  };
  for (const step of steps) {
    visit(step.id);
    for (const dependency of step.dependsOn ?? []) {
      if (!stepMap.has(dependency)) {
        throw new PipelineExecutionError(
          "INVALID_PIPELINE",
          `Dependency ${dependency} of step ${step.id} not found`,
        );
      }
    }
  }

  const descendants = (id: string, result = new Set<string>()): Set<string> => {
    if (result.has(id)) return result;
    result.add(id);
    for (const child of childrenById.get(id) ?? []) descendants(child, result);
    return result;
  };
  for (const step of steps) {
    if (step.config.type === "parallel") {
      const seen = new Set<string>();
      for (const child of step.config.config.steps) {
        for (const id of descendants(child)) {
          if (seen.has(id)) {
            throw new PipelineExecutionError(
              "INVALID_PIPELINE",
              `Parallel step ${step.id} shares child ${id} between branches. Give each branch its own steps.`,
            );
          }
          seen.add(id);
        }
      }
    }
    if (step.config.type === "loop" && step.config.config.parallel) {
      for (const id of descendants(step.id)) {
        const child = stepMap.get(id)!;
        if (
          child.type === "approval" ||
          (child.config.type === "wait" &&
            child.config.config.mode === "webhook")
        ) {
          throw new PipelineExecutionError(
            "INVALID_PIPELINE",
            `Parallel loop ${step.id} contains interactive step ${id}. Approval and webhook waits require sequential iterations so each decision addresses exactly one execution.`,
          );
        }
      }
    }
  }

  const rootIds = steps
    .filter((step) => !childIds.has(step.id))
    .map((step) => step.id);

  // Validate dependency ordering before any work starts. Branches may only depend
  // on work guaranteed to have completed on their path; parallel siblings cannot
  // depend on one another and a loop may execute zero times.
  const validateSequence = (
    ids: string[],
    completed: Set<string>,
  ): Set<string> => {
    for (const id of ids) {
      const step = stepMap.get(id)!;
      for (const dependency of step.dependsOn ?? []) {
        if (!completed.has(dependency)) {
          throw new PipelineExecutionError(
            "INVALID_PIPELINE",
            `Step ${id} depends on ${dependency}, which is not guaranteed to complete before it`,
          );
        }
      }
      switch (step.config.type) {
        case "conditional": {
          const thenCompleted = validateSequence(
            step.config.config.thenSteps,
            new Set(completed),
          );
          const elseCompleted = validateSequence(
            step.config.config.elseSteps ?? [],
            new Set(completed),
          );
          for (const childId of thenCompleted) {
            if (elseCompleted.has(childId)) completed.add(childId);
          }
          break;
        }
        case "parallel": {
          const branches = step.config.config.steps.map((childId) =>
            validateSequence([childId], new Set(completed)),
          );
          for (const branch of branches)
            for (const childId of branch) completed.add(childId);
          break;
        }
        case "loop":
          validateSequence(step.config.config.steps, new Set(completed));
          break;
      }
      completed.add(id);
    }
    return completed;
  };
  validateSequence(rootIds, new Set());
  return rootIds;
}

/**
 * Execute a pipeline run.
 */
async function executePipeline(
  pipeline: Pipeline,
  run: PipelineRun,
  signal: AbortSignal,
): Promise<void> {
  const log = getLogger();

  log.info(
    { pipelineId: pipeline.id, runId: run.id },
    "[PIPELINE] Starting pipeline execution",
  );

  // Build step lookup from the run's copy of steps
  const stepMap = new Map(run.steps.map((s) => [s.id, s]));
  const rootScope: StepExecutionScope = {
    context: run.context,
    conditions: new Map(),
    completed: new Set(run.executedStepIds),
    loopDepth: 0,
    concurrentIterations: false,
    path: [],
  };
  const activeIterations = new Map<string, number>();
  const iterationFailures = new Map<string, StepResult>();

  // Helper to execute steps by ID
  const executeStepsById = async (
    stepIds: string[],
    executionSignal = signal,
    scope = rootScope,
  ): Promise<void> => {
    for (const stepId of stepIds) {
      if (executionSignal.aborted) {
        throw new Error("Execution cancelled");
      }

      const summaryStep = stepMap.get(stepId);
      if (!summaryStep) {
        throw new Error(`Step ${stepId} not found`);
      }
      // Concurrent iterations execute separate step objects. The persisted
      // definition holds aggregate status, never the mutable invocation state.
      const step = scope.concurrentIterations
        ? { ...summaryStep, status: "pending" as StepStatus, result: undefined }
        : summaryStep;

      if (
        (scope.loopDepth === 0 && scope.completed.has(stepId)) ||
        scope.iterationCompleted?.has(stepId)
      ) {
        continue;
      }

      // Check dependencies
      if (step.dependsOn?.length) {
        const unmetDeps = step.dependsOn.filter(
          (depId) => !scope.completed.has(depId),
        );
        if (unmetDeps.length > 0) {
          throw new Error(
            `Step ${stepId} has unmet dependencies: ${unmetDeps.join(", ")}`,
          );
        }
      }

      // Admission can fail before the executor is called (for example when
      // event delivery is backlogged). Preserve the prior visible state so
      // terminal persistence cannot invent a start for rejected work.
      const previous = {
        status: step.status,
        startedAt: step.startedAt,
        completedAt: step.completedAt,
        summaryStatus: summaryStep.status,
        summaryStartedAt: summaryStep.startedAt,
        summaryCompletedAt: summaryStep.completedAt,
        currentStepIndex: run.currentStepIndex,
        activeIterations: activeIterations.get(stepId),
      };
      try {
        step.status = "running";
        step.startedAt = new Date();
        if (scope.concurrentIterations) {
          activeIterations.set(stepId, (activeIterations.get(stepId) ?? 0) + 1);
          summaryStep.startedAt ??= step.startedAt;
          summaryStep.status = iterationFailures.has(stepId)
            ? "failed"
            : "running";
          summaryStep.completedAt = undefined;
        }
        run.currentStepIndex = run.steps.indexOf(summaryStep);
        scope.checkpoint?.(stepId);
        persistRunToDb(run);
      } catch (error) {
        step.status = previous.status;
        step.startedAt = previous.startedAt;
        step.completedAt = previous.completedAt;
        if (scope.concurrentIterations) {
          summaryStep.status = previous.summaryStatus;
          summaryStep.startedAt = previous.summaryStartedAt;
          summaryStep.completedAt = previous.summaryCompletedAt;
          if (previous.activeIterations === undefined)
            activeIterations.delete(stepId);
          else activeIterations.set(stepId, previous.activeIterations);
        }
        run.currentStepIndex = previous.currentStepIndex;
        throw error;
      }

      // Execute the step
      const result = await executeStep(
        step,
        run,
        pipeline,
        scope,
        (childIds, childSignal, childScope) =>
          executeStepsById(
            childIds,
            childSignal ?? executionSignal,
            childScope ?? scope,
          ),
        executionSignal,
      );

      if (scope.concurrentIterations) {
        activeIterations.set(stepId, (activeIterations.get(stepId) ?? 1) - 1);
      }

      if (executionSignal.aborted) {
        step.status = run.status === "paused" ? "pending" : "cancelled";
        const agentAttempts =
          step.type === "agent_task"
            ? (result.error?.details?.["agentAttempts"] ??
              (result.output as Record<string, unknown> | undefined)?.[
                "agentAttempts"
              ])
            : undefined;
        step.result =
          run.status === "paused" && agentAttempts === undefined
            ? undefined
            : {
                success: false,
                error: {
                  code:
                    run.status === "paused" ? "AGENT_TASK_PAUSED" : "CANCELLED",
                  message:
                    run.status === "paused"
                      ? "Execution paused; review the task attempt before resuming"
                      : "Execution cancelled",
                  ...(agentAttempts !== undefined && {
                    details: { agentAttempts },
                  }),
                },
                durationMs: result.durationMs,
                retryCount: result.retryCount,
              };
        if (scope.concurrentIterations && !activeIterations.get(stepId)) {
          summaryStep.status = iterationFailures.has(stepId)
            ? "failed"
            : step.status;
          summaryStep.result = iterationFailures.get(stepId) ?? step.result;
        }
        throw new Error("Execution cancelled");
      }

      // Update step with result
      if ((step.status as StepStatus) !== "skipped") {
        step.status = result.success ? "completed" : "failed";
      }
      step.completedAt = new Date();
      step.result = result;
      if (scope.concurrentIterations) {
        if (!result.success) iterationFailures.set(stepId, result);
        summaryStep.result = iterationFailures.get(stepId) ?? result;
        summaryStep.status = iterationFailures.has(stepId)
          ? "failed"
          : activeIterations.get(stepId)
            ? "running"
            : step.status;
        if (!activeIterations.get(stepId))
          summaryStep.completedAt = step.completedAt;
      }

      // Update context with step output
      if (result.output !== undefined) {
        setContextKey(scope.context, `step_${stepId}_output`, result.output);
      }

      // Mark step as executed (avoid duplicates from loop iterations)
      const requiresStop =
        APPROVAL_FAILURE_CODES.has(result.error?.code ?? "") ||
        result.error?.code === "STEP_TIMEOUT" ||
        result.error?.code === "RUN_CLEANUP_FAILED" ||
        result.error?.code === "PARALLEL_CONTEXT_CONFLICT";
      const consumed =
        result.success || (step.continueOnFailure && !requiresStop);
      if (consumed) {
        scope.completed.add(stepId);
        scope.iterationCompleted?.add(stepId);
        if (!run.executedStepIds.includes(stepId))
          run.executedStepIds.push(stepId);
      }
      if (
        result.success &&
        step.config.type === "sub_pipeline" &&
        step.config.config.waitForCompletion === false
      ) {
        const state = runExecutionStates.get(run.id)!;
        state.detachedSubPipelines ??= [];
        const key = JSON.stringify([...scope.path, stepId]);
        if (!state.detachedSubPipelines.includes(key))
          state.detachedSubPipelines.push(key);
      }
      if (step.type === "loop" && result.success) {
        const frames = runExecutionStates.get(run.id)?.loopFrames;
        if (frames) delete frames[JSON.stringify([...scope.path, stepId])];
      }
      if (step.type === "parallel" && consumed) {
        // Retire admission in the same durable update as its completion receipt.
        // A crash before this update must retain the original branch snapshots.
        const frames = runExecutionStates.get(run.id)?.parallelFrames;
        if (frames) delete frames[JSON.stringify([...scope.path, stepId])];
      }
      if (step.type === "conditional" && consumed) {
        const frames = runExecutionStates.get(run.id)?.conditionalFrames;
        if (frames) {
          const key = JSON.stringify([...scope.path, stepId]);
          const childPrefix = `${key.slice(0, -1)},`;
          for (const savedKey of Object.keys(frames)) {
            if (savedKey === key || savedKey.startsWith(childPrefix)) {
              delete frames[savedKey];
            }
          }
        }
      }
      scope.checkpoint?.();
      persistRunToDb(run);

      // Handle failure
      if (!result.success && (!step.continueOnFailure || requiresStop)) {
        throw new PipelineExecutionError(
          result.error?.code ?? "STEP_FAILED",
          `Step ${stepId} failed: ${result.error?.message}`,
        );
      }
    }
  };

  try {
    // Execute all steps in order (respecting dependencies)
    const stepIds = getRootStepIds(run.steps, rootScope.conditions);
    await executeStepsById(stepIds);

    if (signal.aborted) throw new Error("Execution cancelled");
    for (const step of run.steps) {
      if (step.status === "pending") step.status = "skipped";
    }

    // Mark run as completed
    run.status = "completed";
    run.completedAt = new Date();
    run.durationMs = run.completedAt.getTime() - run.startedAt.getTime();

    log.info(
      { pipelineId: pipeline.id, runId: run.id, durationMs: run.durationMs },
      "[PIPELINE] Pipeline completed successfully",
    );
  } catch (error) {
    // Don't update status if paused (pauseRun sets status before aborting)
    if (run.status !== "paused") {
      run.status = signal.aborted ? "cancelled" : "failed";
      run.completedAt = new Date();
      run.durationMs = run.completedAt.getTime() - run.startedAt.getTime();
      run.error = {
        code: signal.aborted
          ? "CANCELLED"
          : error instanceof PipelineExecutionError
            ? error.code
            : "EXECUTION_FAILED",
        message: error instanceof Error ? error.message : String(error),
      };

      log.error(
        { error, pipelineId: pipeline.id, runId: run.id },
        "[PIPELINE] Pipeline failed",
      );
    } else {
      log.info(
        { pipelineId: pipeline.id, runId: run.id },
        "[PIPELINE] Pipeline paused",
      );
    }

    throw error;
  } finally {
    try {
      // Completion must never overwrite an edited definition, schedule cursor,
      // or the counters concurrently advanced by another executor.
      persistRunCompletion(run);
    } finally {
      if (activeRunControllers.get(run.id)?.signal === signal) {
        activeRunControllers.delete(run.id);
        pendingApprovals.delete(run.id);
      }
    }
  }
}

// ============================================================================
// CRUD Operations
// ============================================================================

function persistRunCompletion(run: PipelineRun): void {
  const definition = runDefinitions.get(run.id);
  const state = runExecutionStates.get(run.id);
  if (state?.cleanupError) {
    run.status = "paused";
    run.completedAt = undefined;
    run.durationMs = undefined;
    run.error = { code: "RUN_CLEANUP_FAILED", message: state.cleanupError };
  }
  const terminal = ["completed", "failed", "cancelled"].includes(run.status);
  const settledState = state ? { ...state, executionSettled: true } : undefined;
  if (!terminal || !definition || !state) {
    persistRunToDb(
      run,
      definition && settledState
        ? { definition, executionState: settledState }
        : undefined,
    );
    if (settledState) runExecutionStates.set(run.id, settledState);
    return;
  }
  const completionState = {
    ...state,
    executionSettled: true,
    completionRecorded: true,
  };
  sqlite
    .transaction(() => {
      const row = sqlite
        .query(
          "SELECT execution_state FROM pipeline_run_snapshots WHERE run_id = ?",
        )
        .get(run.id) as { execution_state: unknown } | null;
      const persistedState = parseJsonColumn<RunExecutionState>(
        row?.execution_state,
        { approvals: {} },
      );
      persistRunToDb(run, { definition, executionState: completionState });
      if (!persistedState.completionRecorded) {
        sqlite
          .query(`UPDATE pipelines SET
        average_duration_ms = (average_duration_ms * total_runs + ?) / (total_runs + 1),
        total_runs = total_runs + 1,
        successful_runs = successful_runs + ?, failed_runs = failed_runs + ?, last_run_at = ?
        WHERE id = ?`)
          .run(
            Math.max(0, run.durationMs ?? 0),
            run.status === "completed" ? 1 : 0,
            run.status === "completed" ? 0 : 1,
            run.completedAt?.getTime() ?? Date.now(),
            run.pipelineId,
          );
      }
    })
    .immediate();
  runExecutionStates.set(run.id, completionState);
  refreshPipelineFromDb(run.pipelineId);
}

/** Called in the same transaction as a definition edit. Cursor state has its
 * own row so finishing an older run cannot restore an obsolete schedule. */
function syncPipelineSchedule(pipeline: Pipeline, now: Date): void {
  if (
    pipeline.trigger.type !== "schedule" ||
    pipeline.trigger.config.type !== "schedule"
  ) {
    sqlite
      .query("DELETE FROM pipeline_schedules WHERE pipeline_id = ?")
      .run(pipeline.id);
    sqlite
      .query("UPDATE pipelines SET next_trigger_at = NULL WHERE id = ?")
      .run(pipeline.id);
    delete pipeline.trigger.nextTriggerAt;
    return;
  }
  const config = pipeline.trigger.config.config;
  const next =
    pipeline.enabled && pipeline.trigger.enabled
      ? nextPipelineSchedule(config, now)
      : undefined;
  sqlite
    .query(`INSERT INTO pipeline_schedules (
    id, pipeline_id, cron, timezone, start_date, end_date, enabled, next_run_at, created_at, updated_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET cron = excluded.cron, timezone = excluded.timezone,
    start_date = excluded.start_date, end_date = excluded.end_date, enabled = excluded.enabled,
    next_run_at = excluded.next_run_at, updated_at = excluded.updated_at`)
    .run(
      pipeline.id,
      pipeline.id,
      config.cron,
      config.timezone ?? "UTC",
      config.startDate ? Date.parse(config.startDate) : null,
      config.endDate ? Date.parse(config.endDate) : null,
      pipeline.enabled && pipeline.trigger.enabled ? 1 : 0,
      next?.getTime() ?? null,
      now.getTime(),
      now.getTime(),
    );
  sqlite
    .query("UPDATE pipelines SET next_trigger_at = ? WHERE id = ?")
    .run(next?.getTime() ?? null, pipeline.id);
  if (next) pipeline.trigger.nextTriggerAt = next;
  else delete pipeline.trigger.nextTriggerAt;
}

/**
 * Create a new pipeline.
 */
export function createPipeline(input: CreatePipelineInput): Pipeline {
  hydratePipelinesAndRunsFromDb();
  validatePipelineTrigger(input.trigger);
  for (const step of input.steps) {
    if (step.config.type === "agent_task") {
      validateAgentTaskFailover(step.config.config);
    }
  }
  const log = getLogger();
  const id = generatePipelineId();

  const pipeline: Pipeline = {
    id,
    name: input.name,
    description: input.description,
    version: 1,
    enabled: input.enabled ?? true,
    trigger: {
      type: input.trigger.type,
      config: input.trigger.config,
      enabled: input.trigger.enabled ?? true,
    },
    steps: input.steps.map((s) => ({
      id: s.id,
      name: s.name,
      description: s.description,
      type: s.type,
      config: s.config,
      status: "pending" as StepStatus,
      dependsOn: s.dependsOn,
      retryPolicy: s.retryPolicy,
      condition: s.condition,
      continueOnFailure: s.continueOnFailure,
      timeout: s.timeout,
    })),
    contextDefaults: input.contextDefaults,
    retryPolicy: input.retryPolicy,
    tags: input.tags,
    ownerId: input.ownerId,
    createdAt: new Date(),
    updatedAt: new Date(),
    stats: {
      totalRuns: 0,
      successfulRuns: 0,
      failedRuns: 0,
      averageDurationMs: 0,
    },
  };

  sqlite
    .transaction(() => {
      persistPipelineToDb(pipeline);
      syncPipelineSchedule(pipeline, pipeline.createdAt);
    })
    .immediate();
  pipelines.set(id, pipeline);

  log.info({ pipelineId: id, name: input.name }, "[PIPELINE] Created pipeline");

  return pipeline;
}

/**
 * Get a pipeline by ID.
 */
export function getPipeline(id: string): Pipeline | undefined {
  return refreshPipelineFromDb(id);
}

/**
 * Update a pipeline.
 */
export function updatePipeline(
  id: string,
  input: UpdatePipelineInput,
): Pipeline | undefined {
  ensurePipelineTables();
  const updated = sqlite
    .transaction(() => {
      const row = sqlite
        .query("SELECT * FROM pipelines WHERE id = ?")
        .get(id) as Record<string, unknown> | null;
      const pipeline = row ? pipelineFromRow(row) : undefined;
      if (!pipeline) {
        return undefined;
      }
      if (
        input.expectedVersion !== undefined &&
        input.expectedVersion !== pipeline.version
      ) {
        throw new PipelineTriggerError(
          "PIPELINE_VERSION_CONFLICT",
          "This pipeline changed since it was loaded. Reload before applying your edit.",
          409,
        );
      }
      for (const step of input.steps ?? []) {
        if (step.config.type === "agent_task") {
          validateAgentTaskFailover(step.config.config);
        }
      }
      const previousTrigger = structuredClone(pipeline.trigger);
      const previouslyEnabled = pipeline.enabled;

      // Update fields
      if (input.name !== undefined) pipeline.name = input.name;
      if (input.description !== undefined)
        pipeline.description = input.description;
      if (input.enabled !== undefined) pipeline.enabled = input.enabled;
      if (input.contextDefaults !== undefined)
        pipeline.contextDefaults = input.contextDefaults;
      if (input.retryPolicy !== undefined)
        pipeline.retryPolicy = input.retryPolicy;
      if (input.tags !== undefined) pipeline.tags = input.tags;

      // Update trigger
      if (input.trigger) {
        if (input.trigger.type !== undefined)
          pipeline.trigger.type = input.trigger.type;
        if (input.trigger.config !== undefined) {
          const config = structuredClone(input.trigger.config);
          const previous = previousTrigger.config;
          if (config.type === "webhook" && previous.type === "webhook") {
            if (
              config.config.secret === undefined &&
              previous.config.secret !== undefined
            ) {
              config.config.secret = previous.config.secret;
            }
            if (
              config.config.expectedHeaders === undefined &&
              previous.config.expectedHeaders !== undefined
            ) {
              config.config.expectedHeaders = previous.config.expectedHeaders;
            }
          }
          pipeline.trigger.config = config;
        }
        if (input.trigger.enabled !== undefined)
          pipeline.trigger.enabled = input.trigger.enabled;
      }

      validatePipelineTrigger(pipeline.trigger);
      // Update steps (replace all)
      if (input.steps) {
        const previousSteps = new Map(
          pipeline.steps.map((step) => [step.id, step]),
        );
        pipeline.steps = input.steps.map((s) => {
          let config = s.config;
          const previous = previousSteps.get(s.id)?.config;
          // Responses omit the secret; an edit round-trip must not remove it.
          // An explicit empty token clears this optional additional credential.
          if (
            config.type === "wait" &&
            config.config.mode === "webhook" &&
            config.config.webhookToken === undefined &&
            previous?.type === "wait" &&
            previous.config.webhookToken !== undefined
          ) {
            config = {
              ...config,
              config: {
                ...config.config,
                webhookToken: previous.config.webhookToken,
              },
            };
          }
          return {
            id: s.id,
            name: s.name,
            description: s.description,
            type: s.type,
            config,
            status: "pending" as StepStatus,
            dependsOn: s.dependsOn,
            retryPolicy: s.retryPolicy,
            condition: s.condition,
            continueOnFailure: s.continueOnFailure,
            timeout: s.timeout,
          };
        });
      }

      pipeline.version++;
      pipeline.updatedAt = new Date();
      persistPipelineToDb(pipeline);
      if (
        previouslyEnabled !== pipeline.enabled ||
        previousTrigger.enabled !== pipeline.trigger.enabled ||
        previousTrigger.type !== pipeline.trigger.type ||
        JSON.stringify(previousTrigger.config) !==
          JSON.stringify(pipeline.trigger.config)
      ) {
        syncPipelineSchedule(pipeline, pipeline.updatedAt);
      }

      const log = getLogger();
      log.info({ pipelineId: id }, "[PIPELINE] Updated pipeline");

      return pipeline;
    })
    .immediate();
  if (updated) pipelines.set(id, updated);
  return updated;
}

/**
 * Delete a pipeline.
 */
export function deletePipeline(id: string): boolean {
  ensurePipelineTables();
  const log = getLogger();
  const deleted = sqlite
    .transaction(() => {
      if (!sqlite.query("SELECT id FROM pipelines WHERE id = ?").get(id))
        return false;

      // A definition owns its execution and recovery receipts. Deleting it must
      // never cascade those receipts while local or remote work still uses them.
      for (const run of runs.values()) {
        if (
          run.pipelineId === id &&
          (activeRunExecutions.has(run.id) || activeRunControllers.has(run.id))
        ) {
          throw new PipelineDeletionError(
            `Run ${run.id} is still executing or cleaning up. Cancel it and wait for cleanup before deleting this pipeline.`,
          );
        }
      }
      type DeletionRun = {
        id: string;
        status: string;
        execution_state: unknown;
      };
      const readState = (row: DeletionRun): RunExecutionState | undefined => {
        const state = parseJsonColumn<unknown>(row.execution_state, undefined);
        return isLoopContext(state)
          ? (state as unknown as RunExecutionState)
          : undefined;
      };
      const settled = (
        row: DeletionRun,
        state: RunExecutionState | undefined,
      ): boolean =>
        ["completed", "failed", "cancelled"].includes(row.status) &&
        state?.executionSettled === true &&
        !state.cleanupError &&
        !activeRunExecutions.has(row.id) &&
        !activeRunControllers.has(row.id);
      const savedRuns = sqlite
        .query<DeletionRun, [string]>(`SELECT r.id, r.status, s.execution_state
      FROM pipeline_runs r LEFT JOIN pipeline_run_snapshots s ON s.run_id = r.id
      WHERE r.pipeline_id = ?`)
        .all(id);
      for (const run of savedRuns) {
        const state = readState(run);
        if (!settled(run, state)) {
          throw new PipelineDeletionError(
            `Run ${run.id} is ${run.status} or has no verified cleanup receipt. Cancel or resolve its saved execution before deleting this pipeline; remote work must be settled by its owning gateway.`,
          );
        }
        const invocation = state!.parentInvocation;
        if (invocation === undefined) continue;
        if (
          !isSubPipelineInvocation(invocation) ||
          invocation.childRunId !== run.id ||
          invocation.pipelineId !== id
        ) {
          throw new PipelineDeletionError(
            `Run ${run.id} has an invalid parent ownership receipt. Review its saved child admission before deleting this pipeline.`,
          );
        }
        // Both sides of this backlink committed with the original admission.
        // Even a completed child may be read again when its parent resumes or
        // cancels, so retain it until the parent's execution has fully settled.
        const parent = sqlite
          .query<
            DeletionRun,
            [string]
          >(`SELECT r.id, r.status, s.execution_state
        FROM pipeline_runs r LEFT JOIN pipeline_run_snapshots s ON s.run_id = r.id
        WHERE r.id = ?`)
          .get(invocation.parentRunId);
        if (parent && !settled(parent, readState(parent))) {
          throw new PipelineDeletionError(
            `Parent run ${parent.id} still owns child run ${run.id}. Finish or cancel the parent and wait for cleanup before deleting this pipeline.`,
          );
        }
      }
      deletePipelineFromDb(id);
      return true;
    })
    .immediate();
  if (deleted) {
    pipelines.delete(id);
    for (const [runId, r] of runs.entries()) {
      if (r.pipelineId === id) {
        runs.delete(runId);
        runDefinitions.delete(runId);
        runExecutionStates.delete(runId);
        pendingApprovals.delete(runId);
        pendingWebhooks.delete(runId);
      }
    }
    log.info({ pipelineId: id }, "[PIPELINE] Deleted pipeline");
  }
  return deleted;
}

/**
 * List pipelines with filtering.
 */
export function listPipelines(filter: PipelineFilter = {}): {
  pipelines: Pipeline[];
  total: number;
  hasMore: boolean;
  nextCursor?: string;
} {
  ensurePipelineTables();
  let result = (
    sqlite.query("SELECT * FROM pipelines").all() as Array<
      Record<string, unknown>
    >
  ).map(pipelineFromRow);

  // Apply filters
  if (filter.enabled !== undefined) {
    result = result.filter((p) => p.enabled === filter.enabled);
  }

  if (filter.ownerId) {
    result = result.filter((p) => p.ownerId === filter.ownerId);
  }

  if (filter.tags?.length) {
    result = result.filter((p) =>
      filter.tags?.some((tag) => p.tags?.includes(tag)),
    );
  }

  if (filter.search) {
    const search = filter.search.toLowerCase();
    result = result.filter(
      (p) =>
        p.name.toLowerCase().includes(search) ||
        p.description?.toLowerCase().includes(search),
    );
  }

  // Sort by createdAt descending
  result.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

  const total = result.length;

  // Apply cursor pagination
  let startIndex = 0;
  if (filter.cursor) {
    const cursorIndex = result.findIndex((p) => p.id === filter.cursor);
    if (cursorIndex !== -1) {
      startIndex = cursorIndex + 1;
    }
  }

  const limit = filter.limit ?? 50;
  const paginatedResult = result.slice(startIndex, startIndex + limit);
  const hasMore = startIndex + limit < total;
  const nextCursor = hasMore
    ? paginatedResult[paginatedResult.length - 1]?.id
    : undefined;

  return {
    pipelines: paginatedResult,
    total,
    hasMore,
    ...(nextCursor && { nextCursor }),
  };
}

// ============================================================================
// Run Operations
// ============================================================================

function startRunExecution(
  pipeline: Pipeline,
  run: PipelineRun,
  signal: AbortSignal,
): void {
  const execution = executePipeline(pipeline, run, signal).catch(
    (error: unknown) => {
      // Execution failures already carry a terminal state. Persistence failures
      // still have to be visible rather than disappearing in a background task.
      getLogger().error(
        { error, runId: run.id, status: run.status },
        "Pipeline execution stopped",
      );
    },
  );
  activeRunExecutions.set(run.id, execution);
  void execution.then(() => {
    if (activeRunExecutions.get(run.id) === execution) {
      activeRunExecutions.delete(run.id);
    }
  });
}

/** Read a receipt's run without hydrating/recovering any other process's execution. */
function readTriggerRun(runId: string): PipelineRun {
  const row = sqlite
    .query("SELECT * FROM pipeline_runs WHERE id = ?")
    .get(runId) as Record<string, unknown> | null;
  const snapshot = sqlite
    .query(
      "SELECT definition, execution_state FROM pipeline_run_snapshots WHERE run_id = ?",
    )
    .get(runId) as { definition: unknown; execution_state: unknown } | null;
  if (row && snapshot) {
    const steps = sqlite
      .query("SELECT * FROM pipeline_step_results WHERE run_id = ?")
      .all(runId) as Array<Record<string, unknown>>;
    try {
      return decodeStoredRun(row, steps, snapshot).run;
    } catch (error) {
      getLogger().error(
        { runId, error },
        "Invalid durable run for pipeline trigger receipt",
      );
    }
  }
  throw new PipelineTriggerError(
    "TRIGGER_RECEIPT_UNAVAILABLE",
    "The accepted trigger's durable run cannot be read; inspect recovery state before retrying",
    503,
  );
}

export interface PipelineTriggerAdmission {
  type: "webhook" | "bead_event";
  deliveryId: string;
  payloadHash: string;
  /** Credentials are checked even when the delivery was already accepted. */
  authorize?(pipeline: Pipeline): void;
  /** Runs synchronously under write authority against the current definition. */
  prepare(pipeline: Pipeline): {
    params?: Record<string, unknown>;
    skip?: boolean;
  };
}

/**
 * One write transaction binds the delivery, run and immutable definition. A
 * crash after commit leaves a reviewable run; retransmission never repeats it.
 */
export function admitTriggeredPipelineRun(
  pipelineId: string,
  admission: PipelineTriggerAdmission,
): { run: PipelineRun; duplicate: boolean } | undefined {
  ensurePipelineTables();
  const admitted = sqlite
    .transaction(
      ():
        | { duplicate: true; run: PipelineRun }
        | {
            duplicate: false;
            pipeline: Pipeline;
            prepared: PreparedPipelineRun;
          }
        | undefined => {
        const row = sqlite
          .query("SELECT * FROM pipelines WHERE id = ?")
          .get(pipelineId) as Record<string, unknown> | null;
        if (!row)
          throw new PipelineTriggerError(
            "PIPELINE_NOT_FOUND",
            "Pipeline not found",
            404,
          );
        const pipeline = pipelineFromRow(row);
        if (!pipeline.enabled || !pipeline.trigger.enabled) {
          throw new PipelineTriggerError(
            "TRIGGER_DISABLED",
            "This pipeline trigger is disabled",
            409,
          );
        }
        if (pipeline.trigger.type !== admission.type) {
          throw new PipelineTriggerError(
            "TRIGGER_TYPE_MISMATCH",
            "This pipeline does not accept this trigger type",
            409,
          );
        }
        validatePipelineTrigger(pipeline.trigger);
        admission.authorize?.(pipeline);
        // Authenticate/validate the current configuration before disclosing an
        // earlier receipt. Secret rotation must also apply to duplicate requests.
        const receipt = sqlite
          .query(`SELECT payload_hash, run_id FROM pipeline_trigger_receipts
        WHERE pipeline_id = ? AND trigger_type = ? AND delivery_id = ?`)
          .get(pipelineId, admission.type, admission.deliveryId) as {
          payload_hash: string;
          run_id: string;
        } | null;
        if (receipt) {
          if (receipt.payload_hash !== admission.payloadHash) {
            throw new PipelineTriggerError(
              "TRIGGER_DELIVERY_CONFLICT",
              "This delivery ID was already used with different content",
              409,
            );
          }
          return {
            run: readTriggerRun(receipt.run_id),
            duplicate: true,
          };
        }
        const input = admission.prepare(pipeline);
        if (input.skip) return undefined;
        const prepared = preparePipelineRun(
          pipeline,
          {
            triggeredBy: { type: admission.type, id: admission.deliveryId },
            ...(input.params && { params: input.params }),
          },
          new Date(),
        );
        const { run } = prepared;
        persistRunToDb(run, prepared);
        sqlite
          .query(`INSERT INTO pipeline_trigger_receipts
        (pipeline_id, trigger_type, delivery_id, payload_hash, run_id, received_at)
        VALUES (?, ?, ?, ?, ?, ?)`)
          .run(
            pipelineId,
            admission.type,
            admission.deliveryId,
            admission.payloadHash,
            run.id,
            run.startedAt.getTime(),
          );
        sqlite
          .query("UPDATE pipelines SET last_triggered_at = ? WHERE id = ?")
          .run(run.startedAt.getTime(), pipelineId);
        pipeline.trigger.lastTriggeredAt = run.startedAt;
        return { pipeline, prepared, duplicate: false };
      },
    )
    .immediate();
  if (!admitted) return undefined;
  if (admitted.duplicate) {
    return { run: admitted.run, duplicate: true };
  }
  pipelines.set(pipelineId, admitted.pipeline);
  return {
    run: activatePipelineRun(admitted.pipeline, admitted.prepared),
    duplicate: false,
  };
}

interface PipelineRunOptions {
  triggeredBy?: PipelineRun["triggeredBy"];
  params?: Record<string, unknown>;
}

interface PreparedPipelineRun {
  run: PipelineRun;
  definition: RunDefinition;
  executionState: RunExecutionState;
}

/** Build a durable admission without launching work or mutating runtime maps. */
function preparePipelineRun(
  pipeline: Pipeline,
  options: PipelineRunOptions,
  now: Date,
): PreparedPipelineRun {
  const runId = generateRunId();
  const definition: RunDefinition = {
    version: pipeline.version,
    steps: structuredClone(pipeline.steps),
    ...(pipeline.retryPolicy && {
      retryPolicy: structuredClone(pipeline.retryPolicy),
    }),
  };

  // Create run record with a deep copy of steps to isolate state
  const run: PipelineRun = {
    id: runId,
    pipelineId: pipeline.id,
    pipelineVersion: definition.version,
    status: "running",
    currentStepIndex: 0,
    executedStepIds: [],
    context: structuredClone({
      ...(pipeline.contextDefaults ?? {}),
      ...(options.params ?? {}),
    }),
    triggerParams: structuredClone(options.params),
    triggeredBy: structuredClone(options.triggeredBy ?? { type: "api" }),
    startedAt: now,
    steps: structuredClone(definition.steps).map((s) => ({
      ...s,
      status: "pending", // Reset status for the run
      result: undefined,
      startedAt: undefined,
      completedAt: undefined,
    })),
  };

  return {
    run,
    definition,
    executionState: {
      approvals: {},
      tree: {
        version: 1,
        rootRunId: run.id,
        ancestry: [
          {
            runId: run.id,
            pipelineId: run.pipelineId,
            pipelineVersion: run.pipelineVersion,
          },
        ],
      },
      owner: createPipelineRunOwner(),
      executionSettled: false,
    },
  };
}

/** Called only after the transaction containing the run snapshot commits. */
function activatePipelineRun(
  pipeline: Pipeline,
  prepared: PreparedPipelineRun,
): PipelineRun {
  const { run, definition, executionState } = prepared;
  const abortController = new AbortController();
  runDefinitions.set(run.id, definition);
  runExecutionStates.set(run.id, executionState);
  runs.set(run.id, run);
  activeRunControllers.set(run.id, abortController);
  getLogger().info(
    { pipelineId: pipeline.id, runId: run.id, triggeredBy: run.triggeredBy },
    "[PIPELINE] Starting run",
  );
  startRunExecution(pipeline, run, abortController.signal);
  return run;
}

/** Start a manually requested run using the latest durable definition. */
export async function runPipeline(
  id: string,
  options: PipelineRunOptions = {},
): Promise<PipelineRun> {
  hydratePipelinesAndRunsFromDb();
  const admission = sqlite
    .transaction(() => {
      const pipeline = refreshPipelineFromDb(id);
      if (!pipeline) throw new Error(`Pipeline ${id} not found`);
      if (!pipeline.enabled) throw new Error(`Pipeline ${id} is disabled`);
      const prepared = preparePipelineRun(pipeline, options, new Date());
      persistRunToDb(prepared.run, prepared);
      return { pipeline, prepared };
    })
    .immediate();
  return activatePipelineRun(admission.pipeline, admission.prepared);
}

/**
 * Atomically claim due occurrences with their immutable run snapshots. Missed
 * ticks coalesce into one run; an active or explicitly paused run prevents
 * automatic overlap. A crash after admission leaves one recoverable paused
 * run, never an automatically repeated external operation.
 */
export async function dispatchScheduledPipelines(
  now = new Date(),
): Promise<PipelineRun[]> {
  ensurePipelineTables();
  if (getMaintenanceState().mode !== "running") return [];
  if (!Number.isFinite(now.getTime()))
    throw new Error("Invalid scheduler time");

  // Older definitions have never had a dispatcher. Arm them from now, without
  // manufacturing executions for the months before scheduling was supported.
  const unarmed = sqlite
    .query(`SELECT p.* FROM pipelines p
    LEFT JOIN pipeline_schedules s ON s.pipeline_id = p.id
    WHERE p.trigger_type = 'schedule' AND s.id IS NULL AND p.id > ?
    ORDER BY p.id LIMIT 100`)
    .all(scheduleArmCursor) as Array<Record<string, unknown>>;
  scheduleArmCursor = unarmed.length
    ? String(unarmed[unarmed.length - 1]!["id"])
    : "";
  for (const row of unarmed) {
    try {
      sqlite
        .transaction(() => {
          if (
            sqlite
              .query("SELECT id FROM pipeline_schedules WHERE pipeline_id = ?")
              .get(String(row["id"]))
          )
            return;
          const pipeline = refreshPipelineFromDb(String(row["id"]));
          if (pipeline) syncPipelineSchedule(pipeline, now);
        })
        .immediate();
    } catch (error) {
      getLogger().error(
        { error, pipelineId: row["id"] },
        "Unable to arm persisted pipeline schedule",
      );
    }
  }

  const candidates = sqlite
    .query(`SELECT s.pipeline_id FROM pipeline_schedules s
    JOIN pipelines p ON p.id = s.pipeline_id
    WHERE s.enabled = 1 AND p.enabled = 1 AND p.trigger_enabled = 1
      AND p.trigger_type = 'schedule' AND s.next_run_at <= ?
      AND NOT EXISTS (
        SELECT 1 FROM pipeline_runs r
        LEFT JOIN pipeline_run_snapshots snapshot ON snapshot.run_id = r.id
        WHERE r.pipeline_id = p.id AND (r.status IN ('running', 'paused') OR
          (r.status = 'cancelled' AND json_extract(snapshot.execution_state, '$.executionSettled') = 0))
      )
    ORDER BY s.next_run_at, s.pipeline_id LIMIT 100`)
    .all(now.getTime()) as Array<{ pipeline_id: string }>;
  const admitted: PipelineRun[] = [];
  for (const candidate of candidates) {
    if (getMaintenanceState().mode !== "running") break;
    const admission = sqlite
      .transaction(() => {
        const pipeline = refreshPipelineFromDb(candidate.pipeline_id);
        if (
          !pipeline?.enabled ||
          !pipeline.trigger.enabled ||
          pipeline.trigger.config.type !== "schedule"
        )
          return undefined;
        const schedule = sqlite
          .query(
            "SELECT enabled, next_run_at FROM pipeline_schedules WHERE pipeline_id = ?",
          )
          .get(pipeline.id) as {
          enabled: number;
          next_run_at: number | null;
        } | null;
        if (
          !schedule?.enabled ||
          schedule.next_run_at === null ||
          schedule.next_run_at > now.getTime()
        )
          return undefined;
        const config = pipeline.trigger.config.config;
        if (config.endDate && now.getTime() > Date.parse(config.endDate)) {
          sqlite
            .query(
              "UPDATE pipeline_schedules SET next_run_at = NULL WHERE pipeline_id = ?",
            )
            .run(pipeline.id);
          sqlite
            .query("UPDATE pipelines SET next_trigger_at = NULL WHERE id = ?")
            .run(pipeline.id);
          return undefined;
        }
        if (
          sqlite
            .query(`SELECT r.id FROM pipeline_runs r
        LEFT JOIN pipeline_run_snapshots snapshot ON snapshot.run_id = r.id
        WHERE r.pipeline_id = ? AND (r.status IN ('running', 'paused') OR
          (r.status = 'cancelled' AND json_extract(snapshot.execution_state, '$.executionSettled') = 0))
        LIMIT 1`)
            .get(pipeline.id)
        )
          return undefined;
        const occurrence = new Date(schedule.next_run_at);
        const next = nextPipelineSchedule(config, now);
        const prepared = preparePipelineRun(
          pipeline,
          {
            triggeredBy: { type: "schedule", id: occurrence.toISOString() },
            params: { scheduledAt: occurrence.toISOString() },
          },
          now,
        );
        persistRunToDb(prepared.run, prepared);
        sqlite
          .query(`UPDATE pipeline_schedules SET next_run_at = ?, last_run_at = ?,
        last_run_id = ?, run_count = run_count + 1, updated_at = ? WHERE pipeline_id = ?`)
          .run(
            next?.getTime() ?? null,
            occurrence.getTime(),
            prepared.run.id,
            now.getTime(),
            pipeline.id,
          );
        sqlite
          .query(
            "UPDATE pipelines SET next_trigger_at = ?, last_triggered_at = ? WHERE id = ?",
          )
          .run(next?.getTime() ?? null, occurrence.getTime(), pipeline.id);
        pipeline.trigger.lastTriggeredAt = occurrence;
        if (next) pipeline.trigger.nextTriggerAt = next;
        else delete pipeline.trigger.nextTriggerAt;
        return { pipeline, prepared };
      })
      .immediate();
    if (admission)
      admitted.push(
        activatePipelineRun(admission.pipeline, admission.prepared),
      );
  }
  return admitted;
}

/**
 * Pause a pipeline run.
 */
export function pauseRun(runId: string): PipelineRun | undefined {
  hydratePipelinesAndRunsFromDb();
  const run = runs.get(runId);
  if (!run || run.status !== "running") {
    return undefined;
  }

  const paused = sqlite
    .transaction(() => {
      const saved = readPersistedRunState(runId);
      if (!saved || saved.status !== "running") return false;
      assertRunMutationOwnership(saved.executionState?.owner);
      // Set status first, then abort (executePipeline checks it before overwriting).
      run.status = "paused";
      try {
        persistRunToDb(run);
      } finally {
        // Stop local side effects even if durable storage became unavailable.
        activeRunControllers.get(runId)?.abort();
      }
      return true;
    })
    .immediate();
  if (!paused) return undefined;

  const log = getLogger();
  log.info({ runId }, "[PIPELINE] Run paused");

  return run;
}

/**
 * Resume a paused pipeline run.
 */
export async function resumeRun(
  runId: string,
): Promise<PipelineRun | undefined> {
  hydratePipelinesAndRunsFromDb();
  const log = getLogger();
  const current = getRun(runId);

  if (!current || current.status !== "paused") {
    return undefined;
  }
  const run = runs.get(runId) ?? current;

  // Abort settles asynchronously. Starting a new attempt sooner lets the old
  // attempt mark its replacement cancelled or clear its live waiters.
  await activeRunExecutions.get(runId);

  const pipeline = pipelines.get(current.pipelineId);
  if (!pipeline) {
    return undefined;
  }

  const resumed = sqlite
    .transaction(() => {
      // Read the entire checkpoint under the same lock that claims it. A
      // gateway may still cache a previous owner's earlier paused iteration.
      const row = sqlite
        .query("SELECT * FROM pipeline_runs WHERE id = ?")
        .get(runId) as Record<string, unknown> | null;
      if (!row || row["status"] !== "paused") return false;
      const stepRows = sqlite
        .query(
          "SELECT * FROM pipeline_step_results WHERE run_id = ? ORDER BY rowid",
        )
        .all(runId) as Array<Record<string, unknown>>;
      const snapshot = sqlite
        .query("SELECT * FROM pipeline_run_snapshots WHERE run_id = ?")
        .get(runId) as Record<string, unknown> | null;
      const saved = decodeStoredRun(
        row,
        stepRows,
        snapshot ?? undefined,
        pipeline,
      );
      assertRunMutationOwnership(saved.executionState.owner);
      if (!saved.definition) {
        throw new PipelineResumeError(
          "RUN_DEFINITION_UNAVAILABLE",
          "The original pipeline version was not saved and the definition has changed. Review this run and start a new one; it cannot be safely resumed.",
        );
      }
      assertLoopsResumable(saved.run, saved.executionState);
      assertConditionalsResumable(saved.run, saved.executionState);
      assertParallelsResumable(saved.run, saved.executionState);
      const consumed = assertSubPipelinesResumable(
        saved.run,
        saved.executionState,
      );
      assertAgentTasksResumable(saved.run, saved.executionState, consumed);
      assertExternalStepsResumable(saved.run, consumed);
      const previousRun = { ...run };
      const previousCached = runs.get(runId);
      const previousState = runExecutionStates.get(runId);
      const previousDefinition = runDefinitions.get(runId);
      const replaceRun = (source: PipelineRun): void => {
        for (const key of Object.keys(run)) Reflect.deleteProperty(run, key);
        Object.assign(run, source);
      };
      replaceRun(saved.run);
      runs.set(runId, run);
      runDefinitions.set(runId, saved.definition);
      // Claim the paused row and its execution owner in the same transaction.
      // A competing gateway cannot resume the same snapshot a second time.
      runExecutionStates.set(runId, {
        ...saved.executionState,
        owner: createPipelineRunOwner(),
        executionSettled: false,
      });
      delete runExecutionStates.get(runId)!.cleanupError;
      run.status = "running";
      run.error = undefined;
      try {
        suspendPendingWebhookWaits(runId);
        suspendApprovalGates(runId);
        persistRunToDb(run);
      } catch (error) {
        replaceRun(previousRun);
        if (previousCached) runs.set(runId, previousCached);
        else runs.delete(runId);
        if (previousState) runExecutionStates.set(runId, previousState);
        else runExecutionStates.delete(runId);
        if (previousDefinition) runDefinitions.set(runId, previousDefinition);
        else runDefinitions.delete(runId);
        throw error;
      }
      return true;
    })
    .immediate();
  if (!resumed) return undefined;
  const abortController = new AbortController();
  activeRunControllers.set(runId, abortController);

  log.info({ runId, pipelineId: run.pipelineId }, "[PIPELINE] Resuming run");

  // Resume execution
  startRunExecution(pipeline, run, abortController.signal);

  return run;
}

/**
 * Cancel a pipeline run.
 */
export function cancelRun(runId: string): PipelineRun | undefined {
  hydratePipelinesAndRunsFromDb();
  const log = getLogger();
  const run = runs.get(runId);
  let ownedChildren: SubPipelineInvocation[] = [];

  if (!run || (run.status !== "running" && run.status !== "paused")) {
    return undefined;
  }

  const cancelled = sqlite
    .transaction(() => {
      const saved = readPersistedRunState(runId);
      if (!saved || (saved.status !== "running" && saved.status !== "paused")) {
        return false;
      }
      assertRunMutationOwnership(saved.executionState?.owner);
      const previousRun = { ...run };
      const previousState = runExecutionStates.get(runId);
      if (!activeRunExecutions.has(runId)) {
        const state = saved.executionState;
        if (state) {
          const journals = state.subPipelines;
          if (
            journals !== undefined &&
            (!isLoopContext(journals) ||
              !Object.entries(journals).every(
                ([key, child]) =>
                  isSubPipelineInvocation(child) &&
                  child.invocationKey === key &&
                  child.parentRunId === runId,
              ))
          ) {
            throw subPipelineRecoveryError(
              "The saved child ownership receipts are invalid.",
            );
          }
          if (
            state.detachedSubPipelines !== undefined &&
            (!Array.isArray(state.detachedSubPipelines) ||
              state.detachedSubPipelines.some(
                (key) =>
                  typeof key !== "string" ||
                  !journals?.[key] ||
                  journals[key].waitForCompletion,
              ))
          ) {
            throw subPipelineRecoveryError(
              "The saved child handoff receipts are invalid.",
            );
          }
          ownedChildren = Object.values(journals ?? {}).filter(
            (child) =>
              child.waitForCompletion ||
              !state.detachedSubPipelines?.includes(child.invocationKey),
          );
          runExecutionStates.set(runId, {
            ...state,
            owner: createPipelineRunOwner(),
            ...(ownedChildren.length > 0 && { executionSettled: false }),
          });
          delete runExecutionStates.get(runId)!.cleanupError;
        }
      }
      activeRunControllers.get(runId)?.abort();
      run.status = "cancelled";
      run.completedAt = new Date();
      run.durationMs = run.completedAt.getTime() - run.startedAt.getTime();
      try {
        if (activeRunExecutions.has(runId) || ownedChildren.length > 0)
          persistRunToDb(run);
        else persistRunCompletion(run);
      } catch (error) {
        if (!activeRunExecutions.has(runId)) {
          for (const key of Object.keys(run)) Reflect.deleteProperty(run, key);
          Object.assign(run, previousRun);
          if (previousState) runExecutionStates.set(runId, previousState);
          else runExecutionStates.delete(runId);
        }
        throw error;
      }
      return true;
    })
    .immediate();
  if (!cancelled) return undefined;

  if (ownedChildren.length > 0) {
    // A recovered parent has no live executor whose finally block can stop its
    // children. Keep its execution unsettled until every owned child is settled.
    const cleanup = (async () => {
      try {
        const outcomes = await Promise.allSettled(
          ownedChildren.map((child) =>
            settleSubPipelineChild(child, run, false),
          ),
        );
        const failure = outcomes.find(
          (outcome) => outcome.status === "rejected",
        );
        if (failure?.status === "rejected") throw failure.reason;
      } catch (error) {
        log.error(
          { error, runId },
          "Interrupted parent child cleanup requires review",
        );
      } finally {
        persistRunCompletion(run);
      }
    })().catch((error: unknown) => {
      log.error(
        { error, runId },
        "Unable to persist interrupted parent cleanup",
      );
    });
    activeRunExecutions.set(runId, cleanup);
    void cleanup.then(() => {
      if (activeRunExecutions.get(runId) === cleanup)
        activeRunExecutions.delete(runId);
    });
  }

  log.info({ runId }, "[PIPELINE] Run cancelled");

  return run;
}

/**
 * Get a pipeline run by ID.
 */
export function getRun(runId: string): PipelineRun | undefined {
  hydratePipelinesAndRunsFromDb();
  const live = localExecution(runId);
  if (live) return live;
  return sqlite.transaction(() => {
    const rows = sqlite
      .query(`${RUN_VIEW_SELECT} WHERE r.id = ?`)
      .all(runId) as Array<Record<string, unknown>>;
    return readRunViews(rows)[0];
  })();
}

const RUN_VIEW_SELECT = `SELECT r.*, s.run_id AS snapshot_id, s.definition, s.execution_state
  FROM pipeline_runs r LEFT JOIN pipeline_run_snapshots s ON s.run_id = r.id`;

function localExecution(runId: string): PipelineRun | undefined {
  if (activeRunExecutions.has(runId) || activeRunControllers.has(runId))
    return runs.get(runId);
  return undefined;
}

/** Called inside a read transaction so the status, votes, context and step
 * results describe the same instant, even while another executor advances. */
function readRunViews(rows: Array<Record<string, unknown>>): PipelineRun[] {
  const storedIds = rows
    .map((row) => String(row["id"]))
    .filter((id) => !localExecution(id));
  const stepsByRun = new Map<string, Array<Record<string, unknown>>>();
  if (storedIds.length) {
    const steps = sqlite
      .query(`SELECT * FROM pipeline_step_results
      WHERE run_id IN (SELECT value FROM json_each(?)) ORDER BY rowid`)
      .all(JSON.stringify(storedIds)) as Array<Record<string, unknown>>;
    for (const step of steps) {
      const id = String(step["run_id"]);
      const group = stepsByRun.get(id) ?? [];
      group.push(step);
      stepsByRun.set(id, group);
    }
  }
  return rows.map((row) => {
    const id = String(row["id"]);
    // Keep object identity for consumers observing the local executor.
    const live = localExecution(id);
    if (live) return live;
    const snapshot = row["snapshot_id"] != null ? row : undefined;
    const parent = snapshot
      ? undefined
      : refreshPipelineFromDb(String(row["pipeline_id"]));
    const { run, executionState } = decodeStoredRun(
      row,
      stepsByRun.get(id) ?? [],
      snapshot,
      parent,
    );
    // Existing callers can follow a locally paused run object through resume.
    // Preserve its identity only while the durable checkpoint still agrees.
    const cached = runs.get(id);
    if (
      cached?.status === "paused" &&
      run.status === "paused" &&
      ((executionState.owner && isCurrentRunOwner(executionState.owner)) ||
        isDeepStrictEqual(cached, run))
    )
      return cached;
    return run;
  });
}

/**
 * List runs for a pipeline.
 */
export function listRuns(
  pipelineId: string,
  filter: PipelineRunFilter = {},
): {
  runs: PipelineRun[];
  total: number;
  hasMore: boolean;
  nextCursor?: string;
} {
  hydratePipelinesAndRunsFromDb();
  const criteria = ["r.pipeline_id = ?"];
  const params: Array<string | number> = [pipelineId];
  if (filter.status?.length) {
    criteria.push("r.status IN (SELECT value FROM json_each(?))");
    params.push(JSON.stringify(filter.status));
  }
  if (filter.since) {
    criteria.push("r.started_at >= ?");
    params.push(filter.since.getTime());
  }
  if (filter.until) {
    criteria.push("r.started_at <= ?");
    params.push(filter.until.getTime());
  }
  return sqlite.transaction(() => {
    const where = criteria.join(" AND ");
    const { total } = sqlite
      .query(`SELECT COUNT(*) AS total FROM pipeline_runs r WHERE ${where}`)
      .get(...params) as { total: number };
    if (filter.cursor) {
      const cursor = sqlite
        .query(
          `SELECT r.started_at FROM pipeline_runs r WHERE ${where} AND r.id = ?`,
        )
        .get(...params, filter.cursor) as { started_at: number } | null;
      if (cursor) {
        criteria.push("(r.started_at, r.id) < (?, ?)");
        params.push(cursor.started_at, filter.cursor);
      }
    }
    const limit = Math.max(0, filter.limit ?? 50);
    const rows = sqlite
      .query(`${RUN_VIEW_SELECT} WHERE ${criteria.join(" AND ")}
      ORDER BY r.started_at DESC, r.id DESC LIMIT ?`)
      .all(...params, limit + 1) as Array<Record<string, unknown>>;
    const hasMore = rows.length > limit;
    if (hasMore) rows.pop();
    const page = readRunViews(rows);
    const nextCursor = hasMore ? page.at(-1)?.id : undefined;
    return { runs: page, total, hasMore, ...(nextCursor && { nextCursor }) };
  })();
}

/**
 * Submit an approval decision.
 */
export function submitApproval(
  runId: string,
  stepId: string,
  decision: ApprovalRecord,
): boolean {
  // Existing in-process callers address the current local invocation directly.
  return (
    submitApprovalDecision(
      runId,
      stepId,
      decision,
      pendingApprovals.get(runId)?.get(stepId)?.id,
    ) === "accepted"
  );
}

export function submitApprovalDecision(
  runId: string,
  stepId: string,
  decision: ApprovalRecord,
  gateId?: string,
): ApprovalSubmission {
  ensurePipelineTables();
  const result = recordApprovalVote(runId, stepId, decision, gateId);
  if (result === "accepted") pendingApprovals.get(runId)?.get(stepId)?.wake();
  return result;
}

/** Deliver one authenticated callback to the current execution of a wait step. */
export function submitWebhook(
  runId: string,
  stepId: string,
  waitId: string,
  payload: unknown,
  token?: string,
): WebhookDeliveryResult {
  ensurePipelineTables();
  const result = recordWebhookDelivery(runId, stepId, waitId, payload, token);
  if (result !== "unauthorized") pendingWebhooks.get(runId)?.get(stepId)?.();
  return result;
}

// ============================================================================
// Testing Utilities
// ============================================================================

/** Clear test data only after all previous execution callbacks have settled. */
export async function clearAll(): Promise<void> {
  for (const controller of activeRunControllers.values()) controller.abort();
  await Promise.allSettled(activeRunExecutions.values());
  kvClearNamespace(PIPELINE_ADMISSION_NAMESPACE);
  pipelines.clear();
  runs.clear();
  runDefinitions.clear();
  runExecutionStates.clear();
  pendingApprovals.clear();
  activeRunControllers.clear();
  activeRunExecutions.clear();
  scheduleArmCursor = "";
  pendingWebhooks.clear();
  pipelinesHydrated = true;
  ensurePipelineTables();
  sqlite.transaction(() => {
    sqlite.query(`DELETE FROM pipeline_event_outbox`).run();
    sqlite.query(`DELETE FROM pipeline_event_projections`).run();
    sqlite.query(`DELETE FROM pipeline_trigger_receipts`).run();
    sqlite.query(`DELETE FROM pipeline_webhook_waits`).run();
    sqlite.query(`DELETE FROM pipeline_run_snapshots`).run();
    sqlite.query(`DELETE FROM pipeline_step_results`).run();
    sqlite.query(`DELETE FROM pipeline_runs`).run();
    sqlite.query(`DELETE FROM pipeline_schedules`).run();
    sqlite.query(`DELETE FROM pipelines`).run();
  })();
}

/** Evict inactive caches without disrupting executions owned by this process. */
export function _evictPipelineCacheForTesting(): void {
  for (const [id] of pipelines) {
    if (
      ![...runs.values()].some(
        (run) => run.pipelineId === id && activeRunExecutions.has(run.id),
      )
    ) {
      pipelines.delete(id);
    }
  }
  for (const [id] of runs) {
    if (!activeRunExecutions.has(id)) {
      runs.delete(id);
      runDefinitions.delete(id);
      runExecutionStates.delete(id);
    }
  }
  pipelinesHydrated = false;
}
