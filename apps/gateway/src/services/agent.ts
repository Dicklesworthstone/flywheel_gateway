/**
 * Agent Service - Manages agent lifecycle and state.
 *
 * Provides a high-level interface for agent operations,
 * coordinating between the REST API and agent drivers.
 */

import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  type ActivityState,
  type Agent,
  type AgentAccountBinding,
  AgentBusyError,
  type AgentConfig,
  type AgentDriver,
  type AgentDriverType,
  type AgentEvent,
  type Checkpoint,
  getDriverRegistry,
  type ModelProvider,
  PartialAgentSpawnError,
  selectDriver,
} from "@flywheel/agent-drivers";
import { createCursor, decodeCursor } from "@flywheel/shared/api/pagination";
import {
  type AgentRoutingOptions,
  AgentRoutingOptionsSchema,
} from "@flywheel/shared/schemas";
import type {
  HandoffContext,
  HandoffDeliveryReceipt,
} from "@flywheel/shared/types";
import { eq, notInArray } from "drizzle-orm";
import { z } from "zod";
import {
  AccountOperationError,
  getProfile,
  isProfileAvailable,
  recordIsolatedProfileRateLimit,
} from "../caam/account.service";
import { registerDrivers } from "../config/drivers";
import { agents as agentsTable, db, sqlite } from "../db";
import { getCorrelationId, getLogger } from "../middleware/correlation";
import {
  type AgentFailure,
  isTerminalState,
  LifecycleState,
} from "../models/agent-state";
import {
  type ContextPackBinding,
  DEFAULT_CONTEXT_BUILDER_CONFIG,
} from "../types/context.types";
import { getHub } from "../ws/hub";
import {
  authorizeAgentCost,
  CostControlError,
  reconcileAgentUsage,
  recordAgentUsage,
  requiresAgentUsageAccounting,
} from "./agent-cost.service";
import {
  clearAgentHealth,
  getAgentHealth,
  getFleetHealthSummary,
  isSafeToRestart,
  pushOutputSample,
} from "./agent-health.service";
import {
  clearAgentErrorEvents,
  recordAgentErrorEvent,
} from "./agent-health-score.events";
import {
  type AgentIncidentKind,
  beginAgentIncidentRuntime,
  recordAgentIncident,
  resolveAgentIncident,
} from "./agent-incidents.service";
import {
  getAgentState,
  hydrateAgentState,
  initializeAgentState,
  markAgentExecuting,
  markAgentFailed,
  markAgentIdle,
  markAgentPaused,
  markAgentReady,
  markAgentTerminated,
  markAgentTerminating,
  removeAgentState,
} from "./agent-state-machine";
import {
  recordDriverTimelineEvent,
  recordManagedAgentTimeline,
} from "./agent-timeline.service";
import { audit } from "./audit";
import {
  type AutoCheckpointConfig,
  getAllAutoCheckpointServices,
  getAutoCheckpointService,
  removeAutoCheckpointService,
} from "./auto-checkpoint.service";
import {
  CheckpointError,
  createCheckpoint,
  createErrorCheckpoint,
  restoreCheckpoint,
} from "./checkpoint";
import { getConfig } from "./config.service";
import { recordAgentFileOperation } from "./conflict.service";
import { ContextPackError, composeContextPackPrompt } from "./context.service";
import {
  type ManagedContextCompactionOptions,
  planContextCompaction,
} from "./context-health.service";
import { renderHandoffContext } from "./handoff-context.service";
import {
  AgentHistoryRecorder,
  detachManagedHistoryObservations,
} from "./history.service";
import { kvGet, kvSet } from "./kv-persistence.service";
import {
  type ModelProvider as RoutingModelProvider,
  RoutingSelectionError,
  recordRoutingOutcome,
  type SelectedRoutingDecision,
  selectModelForNewAgent,
} from "./model-router.service";
import {
  cleanupOutputBuffer,
  getOutput as getOutputFromBuffer,
  pushOutput,
} from "./output.service";
import { getAgentRecoveryAdmissionBlocker } from "./runbook.service";
import {
  type EmergencyStopAgentOutcome,
  getEmergencyStopState,
} from "./safety.service";
import { countTokens } from "./tokenizer.service";
import { channelEventPersistenceEnabled } from "./ws-event-log.service";

// In-memory agent registry
const agents = new Map<string, AgentRecord>();

// Active monitoring subscriptions (agentId -> AbortController)
const activeMonitors = new Map<string, AbortController>();
const monitorTasks = new Map<string, Promise<void>>();
const usageObservers = new Map<string, () => void>();

// Keep the exact owner of each session. Driver selection is only for spawning;
// selecting again for an existing session can route it to a different backend.
const agentDrivers = new Map<string, AgentDriver>();

// Pausing is an admission decision, independent of a driver's transient idle
// notifications. The database's paused status restores this gate on reload.
const pausedAgents = new Set<string>();
/** An in-flight recovery cannot undo an operator stop after it clears. */
const emergencyPausedAgents = new WeakSet<AgentRecord>();
const activeRecoveries = new Set<string>();
const activeContextCompactions = new Set<string>();

type AgentContextSnapshot = Awaited<
  ReturnType<typeof captureAgentCheckpointState>
>;
type AgentContextPlan = ReturnType<typeof planContextCompaction>;
type AgentContextPlanMetrics = Omit<
  AgentContextPlan,
  "conversationHistory" | "summaries"
>;

export interface AgentContextMaintenanceOptions
  extends ManagedContextCompactionOptions {
  /** Automatic maintenance must respect an operator or lifecycle pause. */
  respectPause?: boolean;
  preparationId?: string;
  /** Synchronous policy/admission check, repeated before every live mutation. */
  canProceed?: () => boolean;
  /** Durably bind the still-paused replacement and checkpoint before retirement. */
  onReplacementCreated?: (
    receipt: AgentContextMaintenanceResult & {
      replacementAgentId: string;
      checkpointId: string;
    },
  ) => void;
}

export type PreparedAgentContext = AgentContextPlanMetrics & {
  agentId: string;
  preparationId: string;
  sourceFingerprint: string;
  preparedAt: string;
};

export type AgentContextMaintenanceResult = AgentContextPlanMetrics & {
  agentId: string;
  changed: boolean;
  sourceFingerprint: string;
  preparedReused: boolean;
  safetyCheckpointId?: string;
  checkpointId?: string;
  replacementAgentId?: string;
  replacementRetained?: boolean;
  appliedAt: Date;
};

interface PreparedContextState {
  receipt: PreparedAgentContext;
  owner: AgentRecord;
  driver: AgentDriver;
  config: AgentConfig;
  source: AgentContextSnapshot;
  plan: AgentContextPlan;
  options: ManagedContextCompactionOptions;
  expiresAt: number;
  estimatedBytes: number;
}

// Prepared summaries are disposable; durable safety checkpoints remain the
// recovery authority. Keep one bounded preparation per live agent, never an
// unbounded transcript cache or a second source of execution state.
const preparedContexts = new Map<string, PreparedContextState>();
const MAX_PREPARED_CONTEXTS = 128;
const PREPARED_CONTEXT_TTL_MS = 10 * 60_000;
const MAX_PREPARED_CONTEXT_BYTES = 16 * 1024 * 1024;
const MAX_PREPARED_CONTEXT_ITEM_BYTES = 2 * 1024 * 1024;

interface AgentRecord {
  agent: Agent;
  /** Private lifecycle identity, never supplied by a spawn request. */
  runtimeId: string;
  /** Private identity snapshot; a renamed profile must not inherit old failures. */
  accountProfileName?: string;
  createdAt: Date;
  timeout: number;
  /** Count of messages sent TO the agent (from users) */
  messagesReceived: number;
  /** Count of messages sent BY the agent - TODO: implement when output streaming is added */
  messagesSent: number;
  toolCalls: number;
  /** Durable reference state, never permission to replay the failed prompt. */
  recoveryCheckpointId?: string;
  /** A consumer still owns this exact ID and cannot follow a replacement. */
  contextRotationBlocker?: string;
  /** Unserializable capability held only by the task that owns prompt admission. */
  contextPackOwner?: symbol;
}

/** Public inventory data is never a credential or proof of runtime ownership. */
const AgentInventorySnapshotSchema = z.object({
  version: z.literal(1),
  agentId: z.string(),
  runtimeId: z.string().uuid().optional(),
  driver: z.enum(["sdk", "claude_code_ws", "acp", "tmux", "ntm", "mock"]),
  createdAt: z.string().datetime(),
  lastActivityAt: z.string().datetime(),
  recoveryCheckpointId: z.string().min(1).optional(),
  config: z.object({
    workingDirectory: z.string(),
    workspaceId: z.string(),
    accountId: z.string().optional(),
    provider: z.enum(["claude", "codex", "gemini"]),
    model: z.string(),
    timeout: z.number().finite().positive(),
    maxTokens: z.number().finite().positive(),
    pty: z.boolean(),
  }),
  stats: z.object({
    messagesReceived: z.number().int().nonnegative(),
    messagesSent: z.number().int().nonnegative(),
    tokensUsed: z.number().int().nonnegative(),
    toolCalls: z.number().int().nonnegative(),
  }),
});

type AgentInventorySnapshot = z.infer<typeof AgentInventorySnapshotSchema>;

export interface AgentInventorySummary {
  agentId: string;
  state: string;
  driver: string | null;
  createdAt: string;
  lastActivityAt: string;
  runtimeAvailable: boolean;
  metadataSource: "live" | "saved" | "legacy";
}

export type LiveAgentDetail = AgentInventorySummary & {
  runtimeAvailable: true;
  metadataSource: "live";
  driver: string;
  config: AgentInventorySnapshot["config"];
  stats: AgentInventorySnapshot["stats"];
  recoveryCheckpointId?: string;
  contextUsage?: { tokens: number; estimated: boolean };
};

export type SavedAgentDetail = AgentInventorySummary & {
  runtimeAvailable: false;
  metadataSource: "saved" | "legacy";
  recoveryCheckpointId?: string;
  config: {
    workingDirectory: string | null;
    workspaceId: string | null;
    accountId?: string;
    provider?: ModelProvider;
    model: string;
    timeout: number | null;
    maxTokens: number | null;
    pty: boolean | null;
  };
  stats: {
    messagesReceived: number | null;
    messagesSent: number | null;
    tokensUsed: number | null;
    toolCalls: number | null;
  };
};

export type AgentDetail = LiveAgentDetail | SavedAgentDetail;

const AGENT_INVENTORY_NAMESPACE = "agent-inventory";

/** Inventory scope without polling providers or treating saved IDs as live. */
export function listAgentWorkspaces(): Array<{
  workspaceId: string;
  liveAgents: number;
  savedAgents: number;
}> {
  const workspaces = new Map<
    string,
    { workspaceId: string; liveAgents: number; savedAgents: number }
  >();
  const add = (workspaceId: string, live: boolean) => {
    const entry = workspaces.get(workspaceId) ?? {
      workspaceId,
      liveAgents: 0,
      savedAgents: 0,
    };
    if (live) entry.liveAgents++;
    else entry.savedAgents++;
    workspaces.set(workspaceId, entry);
  };
  for (const { id } of db
    .select({ id: agentsTable.id })
    .from(agentsTable)
    .all()) {
    if (agents.has(id)) continue;
    const saved = readAgentInventory(id);
    if (saved) add(saved.config.workspaceId, false);
  }
  for (const { agent } of agents.values())
    add(agent.config.workspaceId ?? agent.config.workingDirectory, true);
  return [...workspaces.values()];
}

/** Capture a durable stop generation, rechecked at every dispatch boundary. */
function workspaceExecutionAdmission(
  workspaceId: string,
  deferInitialCheck = false,
): () => void {
  const admitted = getEmergencyStopState(workspaceId);
  const assertCurrent = () => {
    const current = getEmergencyStopState(workspaceId);
    if (current.active || current.stopId !== admitted.stopId) {
      throw new AgentError(
        "WORKSPACE_EMERGENCY_STOP",
        current.active
          ? `Workspace ${workspaceId} is stopped: ${current.reason ?? "Operator emergency stop"}`
          : `Workspace ${workspaceId} was stopped during admission; explicitly retry after reviewing the stop`,
      );
    }
  };
  if (!deferInitialCheck) assertCurrent();
  return assertCurrent;
}

function describeLiveAgent(record: AgentRecord): LiveAgentDetail {
  const { agent } = record;
  return {
    agentId: agent.id,
    state:
      pausedAgents.has(agent.id) || getAgentRecoveryAdmissionBlocker(agent.id)
        ? "paused"
        : agent.activityState,
    driver: agent.driverType,
    createdAt: record.createdAt.toISOString(),
    lastActivityAt: agent.lastActivityAt.toISOString(),
    runtimeAvailable: true,
    metadataSource: "live",
    ...(record.recoveryCheckpointId && {
      recoveryCheckpointId: record.recoveryCheckpointId,
    }),
    config: {
      workingDirectory: agent.config.workingDirectory,
      workspaceId: agent.config.workspaceId ?? agent.config.workingDirectory,
      ...(agent.config.accountId && { accountId: agent.config.accountId }),
      provider: agent.config.provider,
      model: agent.config.model,
      timeout: record.timeout,
      maxTokens: agent.config.maxTokens ?? 100000,
      pty: agent.driverType === "tmux" || agent.driverType === "ntm",
    },
    ...(agent.contextUsage && { contextUsage: { ...agent.contextUsage } }),
    stats: {
      messagesReceived: record.messagesReceived,
      messagesSent: record.messagesSent,
      tokensUsed: agent.tokenUsage.totalTokens,
      toolCalls: record.toolCalls,
    },
  };
}

function saveAgentInventory(record: AgentRecord, required = false): void {
  const detail = describeLiveAgent(record);
  // Explicit allowlist: never serialize AgentConfig/providerOptions, prompts,
  // environment, account credentials, tool state, or a private driver identity.
  const parsed = AgentInventorySnapshotSchema.safeParse({
    version: 1,
    agentId: detail.agentId,
    runtimeId: record.runtimeId,
    driver: detail.driver,
    createdAt: detail.createdAt,
    lastActivityAt: detail.lastActivityAt,
    ...(detail.recoveryCheckpointId && {
      recoveryCheckpointId: detail.recoveryCheckpointId,
    }),
    config: detail.config,
    stats: detail.stats,
  });
  if (!parsed.success) {
    if (required)
      throw new Error("Agent inventory metadata could not be validated");
    getLogger().warn(
      { agentId: detail.agentId },
      "Agent inventory snapshot could not be saved",
    );
    return;
  }
  kvSet(AGENT_INVENTORY_NAMESPACE, detail.agentId, parsed.data, { required });
}

/** Already-owned sessions must survive optional notification-storage failures.
 * Initial spawn registration stays required and uses the existing rollback. */
function retainManagedAgentIncidentRuntime(record: AgentRecord): void {
  try {
    beginAgentIncidentRuntime(record.agent.id, record.runtimeId);
  } catch {
    getLogger().error(
      { agentId: record.agent.id },
      "Failed to register agent attention state; retained the owning runtime",
    );
  }
}

function recordManagedAgentIncident(
  record: AgentRecord,
  kind: AgentIncidentKind,
): void {
  try {
    recordAgentIncident(record.agent.id, record.runtimeId, kind, {
      ...(record.recoveryCheckpointId && {
        recoveryCheckpointId: record.recoveryCheckpointId,
      }),
    });
  } catch {
    getLogger().error(
      { agentId: record.agent.id, kind },
      "Failed to persist agent attention episode",
    );
  }
}

function resolveManagedAgentIncident(
  record: AgentRecord,
  reason: "operator_stop" | "recovered",
  onlyKind?: AgentIncidentKind,
): void {
  try {
    resolveAgentIncident(record.agent.id, record.runtimeId, reason, onlyKind);
  } catch {
    getLogger().error(
      { agentId: record.agent.id },
      "Failed to persist agent incident resolution",
    );
  }
}

function readAgentInventory(
  agentId: string,
): AgentInventorySnapshot | undefined {
  const saved = AgentInventorySnapshotSchema.safeParse(
    kvGet<unknown>(AGENT_INVENTORY_NAMESPACE, agentId),
  );
  return saved.success && saved.data.agentId === agentId
    ? saved.data
    : undefined;
}

function describeSavedAgent(
  row: typeof agentsTable.$inferSelect,
): SavedAgentDetail {
  const saved = readAgentInventory(row.id);
  return {
    agentId: row.id,
    // Saved activity is not a live status observation. A confirmed terminal
    // receipt is retained; otherwise make runtime unavailability explicit.
    state: ["failed", "terminated"].includes(row.status)
      ? row.status
      : "unavailable",
    driver: saved?.driver ?? null,
    createdAt: row.createdAt.toISOString(),
    lastActivityAt: saved?.lastActivityAt ?? row.updatedAt.toISOString(),
    runtimeAvailable: false,
    metadataSource: saved ? "saved" : "legacy",
    ...(saved?.recoveryCheckpointId && {
      recoveryCheckpointId: saved.recoveryCheckpointId,
    }),
    config: saved
      ? {
          workingDirectory: saved.config.workingDirectory,
          workspaceId: saved.config.workspaceId,
          ...(saved.config.accountId !== undefined && {
            accountId: saved.config.accountId,
          }),
          provider: saved.config.provider,
          model: saved.config.model,
          timeout: saved.config.timeout,
          maxTokens: saved.config.maxTokens,
          pty: saved.config.pty,
        }
      : {
          // repoUrl may be a remote URL in a legacy row. Do not invent a local cwd,
          // workspace, backend, provider, or policy from that value/model name.
          workingDirectory: null,
          workspaceId: null,
          model: row.model,
          timeout: null,
          maxTokens: null,
          pty: null,
        },
    stats: saved?.stats ?? {
      messagesReceived: null,
      messagesSent: null,
      tokensUsed: null,
      toolCalls: null,
    },
  };
}

// A newly recovered owner must review old packs even when it reuses an agent ID.
const contextPackGenerations = new WeakMap<AgentRecord, string>();
const historyRecorders = new WeakMap<AgentRecord, AgentHistoryRecorder>();
const historyObservers = new Map<
  string,
  { owner: AgentRecord; stop: () => void }
>();

// The exact managed runtime owns this receipt, even after termination removes
// its public ID. Never look up another driver or recreate account selection.
const recoveryCheckpoints = new WeakMap<
  AgentRecord,
  Promise<string | undefined>
>();

function captureRuntimeRecoveryCheckpoint(
  record: AgentRecord,
  driver: AgentDriver,
  code: "AGENT_RUNTIME_ERROR" | "AGENT_ERROR_STATE" | "ACCOUNT_RATE_LIMITED",
): Promise<string | undefined> {
  const existing = recoveryCheckpoints.get(record);
  if (existing) return existing;
  const agentId = record.agent.id;
  if (
    agents.get(agentId) !== record ||
    agentDrivers.get(agentId) !== driver ||
    record.agent.driverType !== "sdk" ||
    driver.driverType !== "sdk" ||
    !driver.captureCheckpointState
  ) {
    return Promise.resolve(undefined);
  }

  const task = (async () => {
    try {
      // The native driver detaches one coherent snapshot synchronously, before
      // yielding. Its request has already finalized tool outcomes and usage at
      // the terminal error event. No interrupt or monitor join is required.
      const snapshot = await captureAgentCheckpointState(agentId, {
        requireDriverCheckpoint: true,
      });
      if (
        agents.get(agentId) !== record ||
        agentDrivers.get(agentId) !== driver
      ) {
        return undefined;
      }
      const checkpoint = await createCheckpoint(agentId, snapshot, {
        description:
          "Runtime failure recovery state. Review completed effects before submitting a new instruction.",
        tags: ["error", "auto", "runtime-recovery", code],
        compress: true,
      });
      record.recoveryCheckpointId = checkpoint.id;
      if (
        agents.get(agentId) === record &&
        agentDrivers.get(agentId) === driver
      ) {
        // Keep the reference reachable after terminal cleanup or restart.
        // The checkpoint contents stay in the existing checkpoint store.
        saveAgentInventory(record);
      }
      return checkpoint.id;
    } catch (error) {
      // A capture failure must not hide the original failure or prevent stop.
      // Driver and storage exceptions may include private launch information.
      getLogger().warn(
        {
          agentId,
          code:
            error instanceof CheckpointError
              ? error.code
              : "RECOVERY_CHECKPOINT_FAILED",
        },
        "Runtime failure checkpoint could not be saved",
      );
      return undefined;
    }
  })();
  recoveryCheckpoints.set(record, task);
  return task;
}

/**
 * Join this live runtime's failure checkpoint before its owner releases it.
 * A saved checkpoint preserves reference state; it never authorizes replay.
 */
export async function getAgentRecoveryCheckpoint(
  agentId: string,
): Promise<string | undefined> {
  const record = agents.get(agentId);
  const driver = agentDrivers.get(agentId);
  if (!record || !driver) return undefined;
  const pending = recoveryCheckpoints.get(record);
  if (pending) return pending;
  if (
    record.agent.driverType !== "sdk" ||
    driver.driverType !== "sdk" ||
    !driver.captureCheckpointState
  ) {
    return undefined;
  }
  try {
    // A pipeline can observe the driver's failure before the queued monitor.
    // The synchronous event observer normally already owns the capture; this
    // also covers drivers exposing state without a synchronous error event.
    const state = await driver.getState(agentId);
    if (state.activityState === "error") {
      return captureRuntimeRecoveryCheckpoint(
        record,
        driver,
        "AGENT_ERROR_STATE",
      );
    }
  } catch {
    // No confirmed failed live state; never fall back to an ambient driver.
  }
  return recoveryCheckpoints.get(record);
}

function getAgentHistoryRecorder(record: AgentRecord): AgentHistoryRecorder {
  let recorder = historyRecorders.get(record);
  if (!recorder) {
    recorder = new AgentHistoryRecorder(
      record.agent.id,
      {
        provider: record.agent.config.provider,
        model: record.agent.config.model,
        driver: record.agent.driverType,
        workspaceId:
          record.agent.config.workspaceId ??
          record.agent.config.workingDirectory,
      },
      historyObservers.get(record.agent.id)?.owner === record
        ? "emission_order"
        : "stream_order",
    );
    historyRecorders.set(record, recorder);
  }
  return recorder;
}

function stopAgentHistory(
  agentId: string,
  record: AgentRecord | undefined,
  reason: string,
  terminated = false,
): void {
  if (!record) return;
  const observer = historyObservers.get(agentId);
  if (observer?.owner === record) {
    try {
      observer.stop();
    } catch (error) {
      getLogger().warn(
        { error, agentId },
        "History observer could not be detached",
      );
    }
    historyObservers.delete(agentId);
  }
  historyRecorders.get(record)?.close(reason, terminated);
}

function startHistoryObserver(agentId: string, driver: AgentDriver): void {
  const record = agents.get(agentId);
  const previous = historyObservers.get(agentId);
  if (previous) {
    try {
      previous.stop();
    } catch (error) {
      getLogger().warn(
        { error, agentId },
        "Previous history observer could not be detached",
      );
    }
    historyObservers.delete(agentId);
    if (previous.owner !== record) {
      historyRecorders.get(previous.owner)?.close("runtime_replaced");
    }
  }
  if (!record || !driver.onEvent) return;
  try {
    const observer = { owner: record, stop: () => {} };
    observer.stop = driver.onEvent(agentId, (event) => {
      if (
        event.agentId !== agentId ||
        agents.get(agentId) !== record ||
        agentDrivers.get(agentId) !== driver ||
        historyObservers.get(agentId) !== observer
      )
        return;
      if (
        event.type === "error" ||
        (event.type === "state_change" && event.newState === "error")
      ) {
        // Start before the event iterator or a pipeline can retire the session.
        // Failed individual tools are not terminal request failures.
        void captureRuntimeRecoveryCheckpoint(
          record,
          driver,
          event.type === "error"
            ? event.providerFailure?.code === "rate_limit" &&
              record.agent.config.accountId !== undefined
              ? "ACCOUNT_RATE_LIMITED"
              : "AGENT_RUNTIME_ERROR"
            : "AGENT_ERROR_STATE",
        );
      }
      getAgentHistoryRecorder(record).observe(event);
    });
    historyObservers.set(agentId, observer);
  } catch (error) {
    getLogger().warn(
      { error, agentId },
      "History will use the driver event stream",
    );
  }
}

function stopUsageObserver(agentId: string): void {
  usageObservers.get(agentId)?.();
  usageObservers.delete(agentId);
  checkpointUsageTasks.delete(agentId);
}

const checkpointUsageTasks = new Map<
  string,
  { dirty: boolean; promise: Promise<void> }
>();

/** Read the driver's cumulative counter, not an individual billable delta.
 * Coalesce overlapping samples and fence completions to the same live owner.
 */
function observeAutoCheckpointUsage(
  agentId: string,
  driver: AgentDriver,
): void {
  const service = getAllAutoCheckpointServices().get(agentId);
  const record = agents.get(agentId);
  if (!service || !record) return;
  const existing = checkpointUsageTasks.get(agentId);
  if (existing) {
    existing.dirty = true;
    return;
  }
  const task = { dirty: true, promise: Promise.resolve() };
  task.promise = (async () => {
    while (task.dirty) {
      task.dirty = false;
      const state = await driver.getState(agentId);
      if (
        agents.get(agentId) !== record ||
        getAllAutoCheckpointServices().get(agentId) !== service
      )
        return;
      await service.onTokenUsage(state.tokenUsage);
    }
  })()
    .catch((error) => {
      getLogger().warn(
        { error, agentId },
        "Automatic checkpoint usage sample failed",
      );
    })
    .finally(() => {
      if (checkpointUsageTasks.get(agentId) !== task) return;
      checkpointUsageTasks.delete(agentId);
      // A usage event can arrive after the loop exits but before this finalizer.
      // Hand that last sample to a fresh task instead of dropping the threshold.
      if (
        task.dirty &&
        agents.get(agentId) === record &&
        getAllAutoCheckpointServices().get(agentId) === service
      )
        observeAutoCheckpointUsage(agentId, driver);
    });
  checkpointUsageTasks.set(agentId, task);
}

/** Apply a policy to the actual managed agent and capture restorable state. */
export function configureAgentAutoCheckpoints(
  agentId: string,
  config?: Partial<AutoCheckpointConfig>,
) {
  const record = agents.get(agentId);
  if (!record)
    throw new AgentError("AGENT_NOT_FOUND", `Agent ${agentId} not found`);
  const driver = getAgentDriver(agentId);
  const service = getAutoCheckpointService(agentId, config);
  service.setStateProvider(async () => {
    if (agents.get(agentId) !== record)
      throw new AgentError("AGENT_NOT_FOUND", "Checkpoint owner changed");
    const state = await captureAgentCheckpointState(agentId, {
      requireDriverCheckpoint: true,
    });
    if (agents.get(agentId) !== record)
      throw new AgentError(
        "AGENT_NOT_FOUND",
        "Checkpoint owner changed during capture",
      );
    return state;
  });
  service.start();
  observeAutoCheckpointUsage(agentId, driver);
  return service;
}

function startAgentMonitor(agentId: string, driver: AgentDriver): void {
  startHistoryObserver(agentId, driver);
  stopUsageObserver(agentId);
  const config = agents.get(agentId)?.agent.config;
  if (config && driver.onUsage) {
    usageObservers.set(
      agentId,
      driver.onUsage(agentId, (event) => {
        // recordAgentUsage writes the receipt synchronously before its first
        // await, so an output backlog cannot delay admission accounting until
        // after the driver announces idle. Reconciliation awaits settlement.
        void recordAgentUsage(event, config).catch((error) => {
          getLogger().error(
            { error, agentId, eventId: event.eventId },
            "Agent usage accounting is pending",
          );
          recordAgentErrorEvent(agentId, "cost_accounting_pending");
        });
        observeAutoCheckpointUsage(agentId, driver);
      }),
    );
  }
  const task = handleAgentEvents(agentId, driver).catch((error) => {
    getLogger().error(
      { error, agentId },
      "Unhandled error in agent event handler",
    );
  });
  monitorTasks.set(agentId, task);
  void task.finally(() => {
    if (monitorTasks.get(agentId) === task) monitorTasks.delete(agentId);
  });
}

async function checkAgentCost(
  config: AgentConfig,
  operation: "spawn" | "send",
) {
  try {
    return await authorizeAgentCost(config, operation);
  } catch (error) {
    if (error instanceof CostControlError)
      throw new AgentError(error.code, error.message);
    throw new AgentError(
      "COST_ACCOUNTING_UNAVAILABLE",
      `Cannot verify cost controls: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function requireUsageAccounting(driver: AgentDriver, required: boolean): void {
  if (
    required &&
    (!driver.getCapabilities().usageAccounting || !driver.onUsage)
  ) {
    throw new AgentError(
      "COST_ACCOUNTING_UNAVAILABLE",
      `Driver ${driver.driverType} does not report durable provider usage; use a metered driver before executing work with cost controls`,
    );
  }
}

/**
 * Handle agent events (output, state changes, etc.)
 */
async function handleAgentEvents(
  agentId: string,
  drv: AgentDriver,
): Promise<void> {
  const log = getLogger();
  const abortController = new AbortController();
  const owner = agents.get(agentId);

  // Clean up any existing monitor for this agent
  if (activeMonitors.has(agentId)) {
    activeMonitors.get(agentId)?.abort();
  }
  activeMonitors.set(agentId, abortController);

  const eventStream = drv.subscribe(agentId, abortController.signal);

  try {
    for await (const event of eventStream) {
      if (abortController.signal.aborted) break;

      // Persist before lifecycle handling can release the live owner/buffers.
      recordDriverTimelineEvent(event);
      if (
        owner &&
        agents.get(agentId) === owner &&
        historyObservers.get(agentId)?.owner !== owner
      ) {
        getAgentHistoryRecorder(owner).observe(event);
      }

      // Checkpoint public metadata at lifecycle/usage boundaries, never on a
      // read or for every streamed token. A later process may describe this
      // session without claiming that the old backend is still controlled.
      if (
        owner &&
        agents.get(agentId) === owner &&
        ["state_change", "usage", "terminated", "error"].includes(event.type)
      ) {
        await refreshAgentRecord(owner, drv);
        if (agents.get(agentId) === owner) {
          if (event.timestamp > owner.agent.lastActivityAt)
            owner.agent.lastActivityAt = event.timestamp;
          saveAgentInventory(owner);
        }
      }

      if (
        event.type === "file_read" ||
        event.type === "file_write" ||
        event.type === "file_edit"
      ) {
        const record = agents.get(agentId);
        if (record) {
          try {
            recordAgentFileOperation(record.agent.config, event);
          } catch (error) {
            log.error(
              { error, agentId },
              "Agent file conflict detection failed",
            );
          }
        }
      }

      // 1. Handle Output
      if (event.type === "output") {
        let streamType: "stdout" | "stderr" | "system" = "stdout";
        if (event.output.type === "error") {
          streamType = "stderr";
          recordAgentErrorEvent(agentId, "output_error");
        } else if (event.output.type === "system") {
          streamType = "system";
        }
        pushOutput(
          agentId,
          event.output.type,
          event.output.content,
          streamType,
          event.output.metadata,
        );

        // Feed output to health monitoring for work detection
        pushOutputSample(agentId, event.output.content);
      }

      // 2. Handle State Changes
      else if (event.type === "state_change") {
        if (!agents.has(agentId)) continue; // Race condition: Agent deleted

        const { newState } = event;
        if (pausedAgents.has(agentId) && newState !== "error") {
          // A late completion from an interrupted request must not resume a
          // paused agent or admit a new prompt during recovery.
          continue;
        }
        // Map ActivityState to LifecycleState actions
        if (["working", "thinking", "tool_calling"].includes(newState)) {
          try {
            markAgentExecuting(agentId);
            if (owner && agents.get(agentId) === owner)
              resolveManagedAgentIncident(owner, "recovered", "stalled");
          } catch (err) {
            // Ignore invalid transitions (e.g. if already executing) but log
            log.warn({ err, agentId }, "Failed to mark agent executing");
          }
        } else if (["idle", "waiting_input"].includes(newState)) {
          try {
            markAgentIdle(agentId);
            if (owner && agents.get(agentId) === owner)
              resolveManagedAgentIncident(owner, "recovered", "stalled");
          } catch (err) {
            // Ignore invalid transitions
            log.warn({ err, agentId }, "Failed to mark agent idle");
          }
          observeAutoCheckpointUsage(agentId, drv);
        } else if (newState === "stalled") {
          try {
            markAgentPaused(agentId, "timeout");
            if (owner && agents.get(agentId) === owner)
              recordManagedAgentIncident(owner, "stalled");
          } catch (err) {
            // Ignore invalid transitions (e.g. already paused/terminated)
            log.warn({ err, agentId }, "Failed to mark agent paused");
          }
        } else if (newState === "error") {
          if (
            !owner ||
            agents.get(agentId) !== owner ||
            event.agentId !== agentId ||
            agentDrivers.get(agentId) !== drv ||
            activeMonitors.get(agentId) !== abortController
          ) {
            continue;
          }
          const recoveryCheckpointId = await captureRuntimeRecoveryCheckpoint(
            owner,
            drv,
            "AGENT_ERROR_STATE",
          );
          const currentState = getAgentState(agentId);
          if (
            abortController.signal.aborted ||
            agents.get(agentId) !== owner ||
            agentDrivers.get(agentId) !== drv ||
            activeMonitors.get(agentId) !== abortController ||
            (currentState && isTerminalState(currentState.currentState))
          ) {
            continue;
          }
          try {
            markAgentFailed(agentId, "driver_error", {
              code: "AGENT_ERROR_STATE",
              message: "Agent entered error state",
              ...(recoveryCheckpointId && {
                details: { recoveryCheckpointId },
              }),
            });
            recordManagedAgentIncident(owner, "failed");
          } catch (err) {
            // Ignore invalid transitions (e.g. already failed/terminated)
            log.warn({ err, agentId }, "Failed to mark agent failed");
          }
        }
      } else if (event.type === "usage") {
        // Built-in drivers journal synchronously through onUsage. Keep this
        // idempotent path for drivers exposing only the event iterator.
        if (usageObservers.has(agentId)) continue;
        const record = agents.get(agentId);
        if (!record) continue;
        try {
          await recordAgentUsage(event, record.agent.config);
        } catch (error) {
          // The receipt remains pending; the next admission will retry it or
          // fail closed. A pricing failure must not stop output monitoring.
          log.error(
            { error, agentId, eventId: event.eventId },
            "Agent usage accounting is pending",
          );
          recordAgentErrorEvent(agentId, "cost_accounting_pending");
        } finally {
          observeAutoCheckpointUsage(agentId, drv);
        }
      }

      // 3. Handle Termination
      else if (event.type === "terminated") {
        if (
          event.reason === "error" &&
          owner &&
          agents.get(agentId) === owner &&
          agentDrivers.get(agentId) === drv &&
          activeMonitors.get(agentId) === abortController
        ) {
          // Cleanup of a crashed adapter does not resolve its failed work.
          recordManagedAgentIncident(owner, "failed");
        }
        // Driver reported termination
        try {
          const state = getAgentState(agentId);
          if (state && !isTerminalState(state.currentState)) {
            if (state.currentState !== LifecycleState.TERMINATING) {
              markAgentTerminating(agentId);
            }
            markAgentTerminated(agentId);
          }
        } catch (err) {
          log.error({ err, agentId }, "Error handling agent termination event");
        }
        removeAutoCheckpointService(agentId);
        cleanupOutputBuffer(agentId);
        clearAgentHealth(agentId);
        clearAgentErrorEvents(agentId);
        stopUsageObserver(agentId);
        stopAgentHistory(agentId, owner, "agent_terminated", true);
        agents.delete(agentId);
        agentDrivers.delete(agentId);
        pausedAgents.delete(agentId);
        preparedContexts.delete(agentId);

        await db
          .update(agentsTable)
          .set({ status: "terminated", updatedAt: new Date() })
          .where(eq(agentsTable.id, agentId))
          .catch((dbErr: unknown) => {
            log.error(
              { dbErr, agentId },
              "Failed to persist agent termination",
            );
          });
      }

      // 4. Handle tool call events for stats
      else if (event.type === "tool_call_start") {
        const record = agents.get(agentId);
        if (record) {
          record.toolCalls++;
        }
      }

      // 4b. Tool call completion - record failures for health scoring
      else if (event.type === "tool_call_end") {
        if (!event.success) {
          recordAgentErrorEvent(agentId, "tool_call_failed");
        }
      }

      // 5. Handle error events from driver
      else if (event.type === "error") {
        const record = agents.get(agentId);
        if (
          !owner ||
          record !== owner ||
          event.agentId !== agentId ||
          agentDrivers.get(agentId) !== drv ||
          activeMonitors.get(agentId) !== abortController
        ) {
          continue;
        }
        recordAgentErrorEvent(
          agentId,
          event.recoverable ? "driver_error_recoverable" : "driver_error",
        );
        // A recoverable provider warning may accompany a normal stop (for
        // example ACP max_tokens/refusal). The authoritative driver state was
        // refreshed above; warning text alone is not a failed runtime.
        if (event.recoverable && record.agent.activityState !== "error")
          continue;
        const stateRecord = getAgentState(agentId);
        if (stateRecord && isTerminalState(stateRecord.currentState)) {
          continue;
        }

        let failure: AgentFailure = {
          code: "AGENT_RUNTIME_ERROR",
          message:
            event.error instanceof Error
              ? event.error.message
              : String(event.error),
        };
        const { accountId, workspaceId, workingDirectory, provider } =
          record.agent.config;
        const recoveryCheckpointId = await captureRuntimeRecoveryCheckpoint(
          record,
          drv,
          accountId !== undefined &&
            event.providerFailure?.code === "rate_limit"
            ? "ACCOUNT_RATE_LIMITED"
            : "AGENT_RUNTIME_ERROR",
        );
        if (
          accountId !== undefined &&
          event.providerFailure?.code === "rate_limit"
        ) {
          failure = {
            code: "ACCOUNT_RATE_LIMITED",
            message:
              "The selected account was rate limited. Retry after its cooldown expires, or select another verified account for a new session.",
          };
          // Only this session's verified identity may receive the cooldown.
          // Restored legacy records without a private snapshot remain untouched.
          if (record.accountProfileName !== undefined) {
            try {
              const profile = await recordIsolatedProfileRateLimit(
                accountId,
                workspaceId ?? workingDirectory,
                provider,
                event.providerFailure.retryAt,
                record.accountProfileName,
              );
              if (profile?.cooldownUntil) {
                failure.message = `The selected account was rate limited. Retry after ${profile.cooldownUntil.toISOString()}, or select another verified account for a new session.`;
              }
            } catch (error) {
              // Database/CAAM errors can contain paths or credentials. Account
              // health publication must never hide the agent's runtime failure.
              log.warn(
                {
                  agentId,
                  accountId,
                  code:
                    error instanceof AccountOperationError
                      ? error.code
                      : "ACCOUNT_HEALTH_UPDATE_FAILED",
                },
                "Failed to record isolated account rate limit",
              );
            }
          }
        }

        if (recoveryCheckpointId) {
          failure.details = { recoveryCheckpointId };
        }

        // Account metadata can yield while this exact session is retired or
        // replaced. Never publish the old request's failure onto a new owner.
        const currentState = getAgentState(agentId);
        if (
          abortController.signal.aborted ||
          agents.get(agentId) !== record ||
          agentDrivers.get(agentId) !== drv ||
          activeMonitors.get(agentId) !== abortController ||
          (currentState && isTerminalState(currentState.currentState))
        ) {
          continue;
        }

        try {
          markAgentFailed(agentId, "driver_error", failure);
          recordManagedAgentIncident(record, "failed");
        } catch (err) {
          log.warn({ err, agentId }, "Failed to mark agent failed");
        }
      }
    }
  } catch (error: unknown) {
    if (!abortController.signal.aborted) {
      const err = error instanceof Error ? error : new Error(String(error));
      log.error({ error: err, agentId }, "Error in agent event loop");
    }
  } finally {
    if (activeMonitors.get(agentId) === abortController) {
      activeMonitors.delete(agentId);
    }
  }
}

async function refreshAgentRecord(
  record: AgentRecord,
  drv: AgentDriver,
): Promise<void> {
  try {
    const state = await drv.getState(record.agent.id);
    record.agent.activityState = state.activityState;
    record.agent.lastActivityAt = state.lastActivityAt;
    record.agent.tokenUsage = state.tokenUsage;
    record.agent.contextHealth = state.contextHealth;
    if (state.contextUsage) {
      record.agent.contextUsage = { ...state.contextUsage };
    } else {
      delete record.agent.contextUsage;
    }
  } catch {
    // Ignore refresh failures; caller can proceed with cached state.
  }
}

/**
 * Select a driver for a new agent, honoring the requested provider.
 */
async function getDriver(
  preferredOverride?: AgentDriverType,
  provider?: ModelProvider,
  account?: AgentAccountBinding,
): Promise<AgentDriver> {
  registerDrivers();
  const preferredType = preferredOverride ?? getConfig().agent.defaultDriver;
  try {
    const result = await selectDriver({
      preferredType,
      ...(provider && { provider }),
      ...(account && { account, allowFallback: false }),
    });
    return result.driver;
  } catch (error) {
    if (account) {
      throw new AccountOperationError(
        "PROFILE_NOT_READY",
        "The selected isolated account is unavailable. Verify it in Accounts and check the gateway's local CAAM configuration.",
        409,
      );
    }
    throw error;
  }
}

const routingProviders: Record<ModelProvider, RoutingModelProvider> = {
  claude: "anthropic",
  codex: "openai",
  gemini: "google",
};
const agentProviders: Record<RoutingModelProvider, ModelProvider> = {
  anthropic: "claude",
  openai: "codex",
  google: "gemini",
};

/** Check model-selecting backends without executing work or probing fallbacks. */
async function getRoutingDriver(
  provider: ModelProvider,
  pinnedDriver: AgentDriverType | undefined,
  requiresUsageAccounting: boolean,
  requiresSystemPrompt: boolean,
  account?: AgentAccountBinding,
  verifiedAccountDriver?: AgentDriver,
): Promise<AgentDriver> {
  if (account && provider !== account.provider) {
    throw new AgentError(
      "MODEL_ROUTING_UNAVAILABLE",
      "The selected account cannot execute a different provider's model",
    );
  }
  // SDK executes Claude; ACP admits only explicitly configured providers.
  // The registry verifies each adapter before selection. NTM verifies the
  // requested provider/model in its new-pane receipt, and tmux passes --model
  // to that provider's CLI. Neither terminal backend reports billable usage.
  const supported = new Set<AgentDriverType>(
    provider === "claude"
      ? ["sdk", "acp", "ntm", "tmux"]
      : ["acp", "ntm", "tmux"],
  );
  if (pinnedDriver && !supported.has(pinnedDriver)) {
    throw new AgentError(
      "MODEL_ROUTING_UNAVAILABLE",
      `Driver ${pinnedDriver} cannot enforce a routed model for provider ${provider}`,
    );
  }
  registerDrivers();
  const order = pinnedDriver
    ? [pinnedDriver]
    : [
        ...new Set<AgentDriverType>([
          getConfig().agent.defaultDriver,
          "sdk",
          "acp",
          "ntm",
          "tmux",
        ]),
      ].filter((type) => supported.has(type));
  let lastReason = "No compatible model-selecting backend is available";
  for (const type of order) {
    // A model candidate is unusable if selecting it would discard the caller's
    // instructions. Reject before admission so the policy can try its next
    // candidate without starting or abandoning an agent.
    if (requiresSystemPrompt && (type === "ntm" || type === "tmux")) {
      lastReason = `Driver ${type} cannot apply the requested system prompt`;
      continue;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = verifiedAccountDriver
        ? { driver: verifiedAccountDriver }
        : await Promise.race([
            selectDriver({
              preferredType: type,
              allowFallback: false,
              provider,
              ...(account && { account }),
              ...(requiresUsageAccounting && {
                requiredCapabilities: ["usageAccounting" as const],
              }),
            }),
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => reject(new Error("Backend availability check timed out")),
                3000,
              );
            }),
          ]);
      // A factory must still return the exact backend admitted for this policy.
      if (result.driver.driverType !== type) {
        lastReason =
          "Requested driver " + type + " is unavailable or incompatible";
        continue;
      }
      if (
        account &&
        (!result.driver.getCapabilities().accountIsolation ||
          !result.driver.isAccountHealthy)
      ) {
        lastReason = "The selected driver cannot isolate the bound account";
        continue;
      }
      requireUsageAccounting(result.driver, requiresUsageAccounting);
      return result.driver;
    } catch (error) {
      lastReason = error instanceof Error ? error.message : String(error);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  throw new AgentError("MODEL_ROUTING_UNAVAILABLE", lastReason);
}

function recordFailedRouting(
  decision: SelectedRoutingDecision | undefined,
  error: unknown,
  agentRetained = false,
): void {
  if (!decision) return;
  try {
    recordRoutingOutcome(decision.id, {
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
      agentRetained,
    });
  } catch (journalError) {
    // selected/admitted remains an honest unresolved record if storage fails.
    // Never turn failure to journal a failure into permission to execute work.
    getLogger().error(
      { journalError, decisionId: decision.id, agentId: decision.agentId },
      "Could not persist the failed routing outcome",
    );
  }
}

export function getAgentDriver(agentId: string): AgentDriver {
  const ownedDriver = agentDrivers.get(agentId);
  if (ownedDriver) return ownedDriver;

  const record = agents.get(agentId);
  const instance = record
    ? getDriverRegistry().getInstance(record.agent.driverId)
    : undefined;
  if (instance) {
    agentDrivers.set(agentId, instance);
    return instance;
  }
  throw new AgentError(
    "DRIVER_COMMUNICATION_ERROR",
    `The driver owning agent ${agentId} is unavailable`,
  );
}

/** Apply a portable checkpoint and independently read it back from its owner. */
export async function applyVerifiedAgentCheckpoint(
  agentId: string,
  checkpoint: Checkpoint,
  options?: Parameters<NonNullable<AgentDriver["applyCheckpoint"]>>[2],
): Promise<void> {
  const driver = getAgentDriver(agentId);
  if (
    !driver.applyCheckpoint ||
    !(
      driver.captureCheckpointState ||
      (driver.createCheckpoint && driver.getCheckpoint)
    )
  ) {
    throw new CheckpointError(
      "CHECKPOINT_RESTORE_UNSUPPORTED",
      `Driver ${driver.driverType} cannot apply and read back a durable checkpoint`,
    );
  }

  // Keep our comparison independent of a driver that normalizes its argument.
  await driver.applyCheckpoint(agentId, structuredClone(checkpoint), options);
  const actual = await captureAgentCheckpointState(agentId, {
    requireDriverCheckpoint: true,
  });
  // Archives encode Dates as ISO strings, whereas native capture may return Dates.
  const portableHistory = (history: unknown[]): unknown[] =>
    JSON.parse(JSON.stringify(history));
  const expectedHistory = portableHistory(checkpoint.conversationHistory);
  const observedHistory = portableHistory(actual.conversationHistory);
  const historyMatches =
    observedHistory.length === expectedHistory.length &&
    expectedHistory.every((expected, i) => {
      const observed = observedHistory[i];
      if (isDeepStrictEqual(expected, observed)) return true;
      // The SDK timestamps undated input turns on import. All supplied fields,
      // including existing timestamps, must still match the persisted turn.
      if (
        !expected ||
        typeof expected !== "object" ||
        !observed ||
        typeof observed !== "object" ||
        !("timestamp" in observed) ||
        typeof observed.timestamp !== "string" ||
        !Number.isFinite(Date.parse(observed.timestamp))
      )
        return false;
      const { timestamp: actualTime, ...actualTurn } = observed;
      const { timestamp: expectedTime, ...expectedTurn } = expected as Record<
        string,
        unknown
      >;
      return (
        (expectedTime === undefined ||
          (typeof expectedTime === "string" &&
            Date.parse(expectedTime) === Date.parse(actualTime))) &&
        isDeepStrictEqual(expectedTurn, actualTurn)
      );
    });
  if (
    !historyMatches ||
    !isDeepStrictEqual(actual.toolState, checkpoint.toolState) ||
    !isDeepStrictEqual(actual.tokenUsage, checkpoint.tokenUsage)
  ) {
    throw new CheckpointError(
      "CHECKPOINT_RESTORE_FAILED",
      "The driver did not restore the saved conversation, tool state, and token usage",
    );
  }
}

/** Return a snapshot of a managed agent, including its effective configuration. */
export async function getManagedAgent(agentId: string): Promise<Agent> {
  const record = agents.get(agentId);
  if (!record) {
    throw new AgentError("AGENT_NOT_FOUND", `Agent ${agentId} not found`);
  }
  const state = await getAgentDriver(agentId).getState(agentId);
  record.agent.activityState = state.activityState;
  record.agent.lastActivityAt = state.lastActivityAt;
  record.agent.tokenUsage = state.tokenUsage;
  record.agent.contextHealth = state.contextHealth;
  if (state.contextUsage) {
    record.agent.contextUsage = { ...state.contextUsage };
  } else {
    delete record.agent.contextUsage;
  }
  return structuredClone(record.agent);
}

/** Resolve pack scope and freshness from the actual owner, never request JSON. */
export async function getAgentContextPackBinding(
  agentId: string,
  contextPackOwner?: symbol,
): Promise<ContextPackBinding> {
  const record = agents.get(agentId);
  if (!record)
    throw new AgentError("AGENT_NOT_FOUND", `Agent ${agentId} not found`);
  const driver = getAgentDriver(agentId);
  const state = await driver.getState(agentId);
  if (state.activityState !== "idle") {
    throw new AgentError(
      "AGENT_BUSY",
      "Build or attach context after the agent is idle with no pending tool request",
    );
  }
  if (!isDeepStrictEqual(state.config, record.agent.config)) {
    throw new ContextPackError(
      "CONTEXT_PACK_STALE",
      "The owning driver changed this agent's configuration; review the session before building context",
    );
  }
  const blocker = getAgentContextRotationBlocker(agentId);
  if (
    (blocker && contextPackOwner === undefined) ||
    (contextPackOwner !== undefined &&
      record.contextPackOwner !== contextPackOwner)
  )
    throw new ContextPackError(
      "CONTEXT_PACK_IN_USE",
      "A pipeline or job currently owns this agent's next prompt",
    );
  const snapshot = driver.captureCheckpointState
    ? await driver.captureCheckpointState(agentId)
    : undefined;
  if (
    agents.get(agentId) !== record ||
    getAgentDriver(agentId) !== driver ||
    (contextPackOwner !== undefined &&
      record.contextPackOwner !== contextPackOwner)
  ) {
    throw new ContextPackError(
      "CONTEXT_PACK_STALE",
      "The agent owner changed while reading its context",
    );
  }
  const configuredLimit =
    record.agent.config.maxTokens ??
    DEFAULT_CONTEXT_BUILDER_CONFIG.defaultMaxTokens;
  if (!Number.isSafeInteger(configuredLimit) || configuredLimit <= 0) {
    throw new ContextPackError(
      "CONTEXT_PACK_UNSUPPORTED",
      "This agent has no valid context window limit",
    );
  }
  const maxTokens = Math.min(
    configuredLimit,
    DEFAULT_CONTEXT_BUILDER_CONFIG.modelLimits[record.agent.config.model] ??
      configuredLimit,
  );
  let contextTokens = state.contextUsage?.tokens ?? null;
  if (
    contextTokens !== null &&
    (!Number.isSafeInteger(contextTokens) || contextTokens < 0)
  ) {
    throw new ContextPackError(
      "CONTEXT_PACK_UNSUPPORTED",
      "The owning driver returned invalid active context usage",
    );
  }
  let contextEstimated = state.contextUsage?.estimated ?? true;
  if (snapshot) {
    const estimated =
      countTokens(JSON.stringify(snapshot.conversationHistory)) +
      countTokens(record.agent.config.systemPrompt ?? "");
    if (contextTokens === null || estimated > contextTokens) {
      contextTokens = estimated;
      contextEstimated = true;
    }
  }
  let generation = contextPackGenerations.get(record);
  if (!generation) {
    generation = crypto.randomUUID();
    contextPackGenerations.set(record, generation);
  }
  const hash = (value: unknown) =>
    createHash("sha256").update(JSON.stringify(value)).digest("hex");
  return {
    sessionId: agentId,
    generation,
    workspaceId:
      record.agent.config.workspaceId ??
      resolve(record.agent.config.workingDirectory),
    workingDirectory: resolve(record.agent.config.workingDirectory),
    model: record.agent.config.model,
    provider: record.agent.config.provider,
    maxTokens,
    configDigest: hash(record.agent.config),
    stateDigest: hash({
      startedAt: state.startedAt,
      lastActivityAt: state.lastActivityAt,
      contextUsage: state.contextUsage,
      tokenUsage: state.tokenUsage,
      messagesReceived: record.messagesReceived,
      snapshot,
    }),
    contextTokens,
    contextEstimated,
  };
}

/** Subscribe to the session's actual driver before starting an operation. */
export function subscribeAgentEvents(
  agentId: string,
  signal?: AbortSignal,
): AsyncIterable<AgentEvent> {
  if (!agents.has(agentId)) {
    throw new AgentError("AGENT_NOT_FOUND", `Agent ${agentId} not found`);
  }
  return getAgentDriver(agentId).subscribe(agentId, signal);
}

/**
 * Capture live checkpoint state (conversation history, tool state, token usage)
 * from the underlying agent driver, falling back to output buffer and cached state.
 */
export async function captureAgentCheckpointState(
  agentId: string,
  options: { requireDriverCheckpoint?: boolean } = {},
): Promise<{
  conversationHistory: unknown[];
  toolState: Record<string, unknown>;
  tokenUsage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  agentConfig?: Checkpoint["agentConfig"];
}> {
  const record = agents.get(agentId);
  const agentConfig: Checkpoint["agentConfig"] = record
    ? {
        provider: record.agent.config.provider,
        model: record.agent.config.model,
        workingDirectory: record.agent.config.workingDirectory,
        driver: record.agent.driverType,
        ...(record.agent.config.workspaceId !== undefined && {
          workspaceId: record.agent.config.workspaceId,
        }),
        ...(record.agent.config.accountId !== undefined && {
          accountId: record.agent.config.accountId,
        }),
        ...(record.agent.config.systemPrompt !== undefined && {
          systemPrompt: record.agent.config.systemPrompt,
        }),
        ...(record.agent.config.maxTokens !== undefined && {
          maxTokens: record.agent.config.maxTokens,
        }),
      }
    : undefined;
  const fallbackTokenUsage = record?.agent.tokenUsage ?? {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
  };

  const baseToolState: Record<string, unknown> = record
    ? {
        toolCalls: record.toolCalls,
        driverType: record.agent.driverType,
        provider: record.agent.config.provider,
        model: record.agent.config.model,
      }
    : {};

  try {
    const d = getAgentDriver(agentId);
    try {
      let driverCheckpoint: Pick<
        Checkpoint,
        "conversationHistory" | "toolState" | "tokenUsage"
      >;
      if (d.captureCheckpointState) {
        driverCheckpoint = await d.captureCheckpointState(agentId);
      } else {
        if (!d.createCheckpoint || !d.getCheckpoint) {
          throw new Error("Driver does not support checkpoints");
        }
        const meta = await d.createCheckpoint(agentId, "gateway-state-capture");
        driverCheckpoint = await d.getCheckpoint(agentId, meta.id);
      }
      if (options.requireDriverCheckpoint) {
        if (!Array.isArray(driverCheckpoint.conversationHistory)) {
          throw new Error(
            "Driver checkpoint has no restorable conversation history",
          );
        }
        const toolState = driverCheckpoint.toolState;
        if (
          !toolState ||
          typeof toolState !== "object" ||
          Array.isArray(toolState) ||
          (Object.getPrototypeOf(toolState) !== Object.prototype &&
            Object.getPrototypeOf(toolState) !== null)
        ) {
          throw new Error("Driver checkpoint has no restorable tool state");
        }
        const tokenUsage = driverCheckpoint.tokenUsage;
        if (
          !tokenUsage ||
          ![
            tokenUsage.promptTokens,
            tokenUsage.completionTokens,
            tokenUsage.totalTokens,
          ].every((value) => Number.isSafeInteger(value) && value >= 0)
        ) {
          throw new Error("Driver checkpoint has no restorable token usage");
        }
        // Compare-and-swap imports need the driver's exact state. Gateway
        // diagnostics belong in agentConfig or non-restorable fallback output,
        // not in the raw tool state used to detect concurrent mutations.
        return {
          conversationHistory: structuredClone(
            driverCheckpoint.conversationHistory,
          ),
          toolState: structuredClone(toolState),
          tokenUsage: structuredClone(tokenUsage),
          ...(agentConfig && { agentConfig }),
        };
      }
      return {
        conversationHistory: Array.isArray(driverCheckpoint.conversationHistory)
          ? driverCheckpoint.conversationHistory
          : [],
        toolState:
          driverCheckpoint.toolState &&
          typeof driverCheckpoint.toolState === "object"
            ? {
                ...driverCheckpoint.toolState,
                ...baseToolState,
              }
            : baseToolState,
        tokenUsage: driverCheckpoint.tokenUsage ?? fallbackTokenUsage,
        ...(agentConfig && { agentConfig }),
      };
    } catch (error) {
      if (options.requireDriverCheckpoint) throw error;
      // Driver does not implement createCheckpoint/getCheckpoint or agent session is not checkpointable;
      // fall back to getState + output ring buffer.
      const state = await d.getState(agentId);
      const buffered = getOutputFromBuffer(agentId, { limit: 100 });
      return {
        conversationHistory: buffered.chunks.map((chunk) => ({
          sequence: chunk.sequence,
          timestamp: chunk.timestamp,
          type: chunk.type,
          streamType: chunk.streamType,
          content: chunk.content,
        })),
        toolState: baseToolState,
        tokenUsage: state.tokenUsage ?? fallbackTokenUsage,
        ...(agentConfig && { agentConfig }),
      };
    }
  } catch (error) {
    if (options.requireDriverCheckpoint) throw error;
    const buffered = getOutputFromBuffer(agentId, { limit: 100 });
    return {
      conversationHistory: buffered.chunks.map((chunk) => ({
        sequence: chunk.sequence,
        timestamp: chunk.timestamp,
        type: chunk.type,
        streamType: chunk.streamType,
        content: chunk.content,
      })),
      toolState: baseToolState,
      tokenUsage: fallbackTokenUsage,
      ...(agentConfig && { agentConfig }),
    };
  }
}

function assertContextPolicy(options: AgentContextMaintenanceOptions): void {
  if (options.canProceed && !options.canProceed()) {
    throw new AgentError(
      "CONTEXT_MAINTENANCE_CANCELLED",
      "Context maintenance is no longer authorized by the current policy",
    );
  }
}

function assertContextPause(
  agentId: string,
  options: AgentContextMaintenanceOptions,
): void {
  if (
    options.respectPause &&
    (pausedAgents.has(agentId) ||
      getAgentState(agentId)?.currentState === LifecycleState.PAUSED)
  ) {
    throw new AgentError(
      "AGENT_PAUSED",
      "Paused agents are excluded from automatic context maintenance",
    );
  }
}

/** All live history changes and legacy manual rotations share this lease. */
export async function withAgentContextMutation<T>(
  agentId: string,
  operation: (assertCurrent: (allowOwnedPause?: boolean) => void) => Promise<T>,
  options: AgentContextMaintenanceOptions = {},
): Promise<T> {
  const owner = agents.get(agentId);
  if (!owner)
    throw new AgentError("AGENT_NOT_FOUND", "Agent " + agentId + " not found");
  if (activeContextCompactions.has(agentId)) {
    throw new AgentError(
      "CONTEXT_COMPACTION_BUSY",
      "Context maintenance is already in progress",
    );
  }
  if (activeRecoveries.has(agentId)) {
    throw new AgentError(
      "AGENT_RECOVERY_BUSY",
      "This agent has a recovery operation in progress",
    );
  }
  const driver = getAgentDriver(agentId);
  const config = structuredClone(owner.agent.config);
  const assertCurrent = (allowOwnedPause = false) => {
    assertAgentRecoveryAdmission(agentId);
    assertContextPolicy(options);
    if (!allowOwnedPause) assertContextPause(agentId, options);
    if (
      agents.get(agentId) !== owner ||
      getAgentDriver(agentId) !== driver ||
      !isDeepStrictEqual(owner.agent.config, config)
    ) {
      throw new AgentError(
        "CONTEXT_MAINTENANCE_CONFLICT",
        "Agent ownership or configuration changed during context maintenance",
      );
    }
    const lifecycle = getAgentState(agentId)?.currentState;
    if (
      lifecycle &&
      (isTerminalState(lifecycle) || lifecycle === LifecycleState.TERMINATING)
    ) {
      throw new AgentError(
        "AGENT_ERROR_STATE",
        "The source agent is no longer available for context maintenance",
      );
    }
  };
  // No await between the pause/policy check and closing prompt admission.
  assertCurrent();
  activeContextCompactions.add(agentId);
  try {
    return await operation(assertCurrent);
  } finally {
    activeContextCompactions.delete(agentId);
  }
}

function assertContextIdle(agent: Agent): void {
  if (!["idle", "waiting_input"].includes(agent.activityState)) {
    throw new AgentError(
      "AGENT_BUSY",
      "Context maintenance waits until the owning driver is idle",
    );
  }
}

function contextFingerprint(
  config: AgentConfig,
  source: AgentContextSnapshot,
): string {
  return createHash("sha256")
    .update(JSON.stringify({ config, source }))
    .digest("hex");
}

function contextPlanMetrics(plan: AgentContextPlan): AgentContextPlanMetrics {
  const {
    conversationHistory: _history,
    summaries: _summaries,
    ...metrics
  } = plan;
  return structuredClone(metrics);
}

function contextPlanOptions(
  options: ManagedContextCompactionOptions,
): ManagedContextCompactionOptions {
  return {
    strategy: options.strategy ?? "both",
    targetReduction: options.targetReduction ?? 0.3,
  };
}

function getContextPlan(
  agentId: string,
  source: Agent,
  captured: AgentContextSnapshot,
  options: AgentContextMaintenanceOptions,
): {
  plan: AgentContextPlan;
  preparedReused: boolean;
  sourceFingerprint: string;
} {
  const planOptions = contextPlanOptions(options);
  const snapshot = {
    conversationHistory: captured.conversationHistory,
    ...(source.config.systemPrompt !== undefined && {
      systemPrompt: source.config.systemPrompt,
    }),
  };
  const cached = preparedContexts.get(agentId);
  const prefixLength = cached?.source.conversationHistory.length ?? 0;
  const sameHistory =
    cached &&
    isDeepStrictEqual(
      captured.conversationHistory,
      cached.source.conversationHistory,
    );
  const reusable =
    cached &&
    options.preparationId === cached.receipt.preparationId &&
    cached.expiresAt > Date.now() &&
    cached.owner === agents.get(agentId) &&
    cached.driver === getAgentDriver(agentId) &&
    isDeepStrictEqual(cached.config, source.config) &&
    isDeepStrictEqual(cached.options, planOptions) &&
    captured.conversationHistory.length >= prefixLength &&
    isDeepStrictEqual(
      captured.conversationHistory.slice(0, prefixLength),
      cached.source.conversationHistory,
    ) &&
    (!sameHistory || isDeepStrictEqual(captured, cached.source));
  const sourceFingerprint = contextFingerprint(source.config, captured);
  if (reusable && cached) {
    // Append-only new turns are retained verbatim. Current tools and billing
    // are taken from the fresh snapshot, never from the preparation cache.
    const baseline = planContextCompaction(agentId, snapshot, {
      targetReduction: 0,
    });
    const conversationHistory = [
      ...structuredClone(cached.plan.conversationHistory),
      ...structuredClone(baseline.conversationHistory.slice(prefixLength)),
    ];
    const afterTokens =
      countTokens(source.config.systemPrompt ?? "") +
      conversationHistory.reduce(
        (sum, message) => sum + countTokens(message.content) + 4,
        0,
      );
    const reduction = baseline.beforeTokens - afterTokens;
    return {
      plan: {
        ...structuredClone(cached.plan),
        conversationHistory,
        compacted: reduction > 0,
        beforeTokens: baseline.beforeTokens,
        afterTokens,
        reduction,
        reductionPercent:
          baseline.beforeTokens > 0
            ? (reduction / baseline.beforeTokens) * 100
            : 0,
        targetMet:
          afterTokens <=
          Math.floor(
            baseline.beforeTokens * (1 - (planOptions.targetReduction ?? 0.3)),
          ),
      },
      preparedReused: true,
      sourceFingerprint,
    };
  }
  if (cached) preparedContexts.delete(agentId);
  return {
    plan: planContextCompaction(agentId, snapshot, planOptions),
    preparedReused: false,
    sourceFingerprint,
  };
}

/** Prepare an extractive summary without executing a prompt or rewriting state. */
export async function prepareAgentContext(
  agentId: string,
  options: AgentContextMaintenanceOptions = {},
): Promise<PreparedAgentContext> {
  const guarded = { ...options, respectPause: options.respectPause ?? true };
  return withAgentContextMutation(
    agentId,
    async (assertCurrent) => {
      const source = await getManagedAgent(agentId);
      assertCurrent();
      assertContextIdle(source);
      const driver = getAgentDriver(agentId);
      if (
        !driver.applyCheckpoint ||
        (!driver.captureCheckpointState &&
          (!driver.createCheckpoint || !driver.getCheckpoint))
      ) {
        throw new AgentError(
          "CONTEXT_COMPACTION_UNSUPPORTED",
          "The owning driver cannot safely import a compacted checkpoint",
        );
      }
      const captured = await captureAgentCheckpointState(agentId, {
        requireDriverCheckpoint: true,
      });
      assertCurrent();
      const planOptions = contextPlanOptions(options);
      const plan = planContextCompaction(
        agentId,
        {
          conversationHistory: captured.conversationHistory,
          ...(source.config.systemPrompt !== undefined && {
            systemPrompt: source.config.systemPrompt,
          }),
        },
        planOptions,
      );
      const receipt: PreparedAgentContext = {
        ...contextPlanMetrics(plan),
        agentId,
        preparationId: crypto.randomUUID(),
        sourceFingerprint: contextFingerprint(source.config, captured),
        preparedAt: new Date().toISOString(),
      };
      for (const [id, prepared] of preparedContexts) {
        if (prepared.expiresAt <= Date.now()) preparedContexts.delete(id);
      }
      preparedContexts.delete(agentId);
      // Count UTF-8 payload twice to conservatively cover retained strings and
      // structural copies. Oversized plans are recomputed at application time.
      const estimatedBytes =
        Buffer.byteLength(
          JSON.stringify({ config: source.config, captured, plan }),
        ) * 2;
      let retainedBytes = [...preparedContexts.values()].reduce(
        (sum, prepared) => sum + prepared.estimatedBytes,
        0,
      );
      while (
        estimatedBytes <= MAX_PREPARED_CONTEXT_ITEM_BYTES &&
        (preparedContexts.size >= MAX_PREPARED_CONTEXTS ||
          retainedBytes + estimatedBytes > MAX_PREPARED_CONTEXT_BYTES)
      ) {
        const oldest = preparedContexts.keys().next().value;
        if (oldest === undefined) break;
        retainedBytes -= preparedContexts.get(oldest)?.estimatedBytes ?? 0;
        preparedContexts.delete(oldest);
      }
      if (estimatedBytes <= MAX_PREPARED_CONTEXT_ITEM_BYTES)
        preparedContexts.set(agentId, {
          receipt,
          owner: agents.get(agentId)!,
          driver,
          config: structuredClone(source.config),
          source: structuredClone(captured),
          plan,
          options: planOptions,
          expiresAt: Date.now() + PREPARED_CONTEXT_TTL_MS,
          estimatedBytes,
        });
      return structuredClone(receipt);
    },
    guarded,
  );
}

/** Release a completed/detached consumer's exact-ID rotation blocker. */
export function releaseAgentContextRotationBlocker(agentId: string): void {
  const record = agents.get(agentId);
  if (record) {
    delete record.contextRotationBlocker;
    delete record.contextPackOwner;
  }
}

/** A source ID held by a live task must not disappear underneath its consumer. */
export function getAgentContextRotationBlocker(
  agentId: string,
): string | undefined {
  const binding = agents.get(agentId)?.contextRotationBlocker;
  if (binding) return binding;
  const job = sqlite
    .query(`
    SELECT id FROM jobs
    WHERE (agent_id = ? OR session_id = ?)
      AND status IN ('pending', 'running', 'paused')
    LIMIT 1
  `)
    .get(agentId, agentId) as { id: string } | null;
  return job ? "job:" + job.id : undefined;
}

function assertNoContextRotationConsumer(agentId: string): void {
  const blocker = getAgentContextRotationBlocker(agentId);
  if (blocker) {
    throw new AgentError(
      "CONTEXT_ROTATION_IN_USE",
      "Context rotation waits for the active consumer: " + blocker,
    );
  }
}

/** Informational only: handoff execution rechecks ownership and live state. */
export async function getAgentHandoffCapabilities(agentId: string): Promise<{
  capture: boolean;
  receive: boolean;
  ready: boolean;
  reason: string | null;
}> {
  try {
    const agent = await getManagedAgent(agentId);
    const driver = getAgentDriver(agentId);
    const capture =
      typeof driver.captureCheckpointState === "function" ||
      (driver.getCapabilities().checkpoint &&
        typeof driver.createCheckpoint === "function" &&
        typeof driver.getCheckpoint === "function");
    const receive = capture && typeof driver.applyCheckpoint === "function";
    const lifecycle = getAgentState(agentId)?.currentState;
    const blocker = getAgentContextRotationBlocker(agentId);
    let reason: string | null = null;
    if (!capture) reason = "The owning driver cannot capture live context";
    else if (
      lifecycle &&
      (isTerminalState(lifecycle) || lifecycle === LifecycleState.TERMINATING)
    ) {
      reason = "The managed session is no longer available";
    } else if (
      activeRecoveries.has(agentId) ||
      activeContextCompactions.has(agentId) ||
      getAgentRecoveryAdmissionBlocker(agentId)
    ) {
      reason = "Context maintenance or recovery is already in progress";
    } else if (blocker)
      reason = `An active consumer owns this session: ${blocker}`;
    else if (agent.activityState !== "idle") {
      reason = "The agent must be idle with no pending tool request";
    }
    return { capture, receive, ready: reason === null, reason };
  } catch (error) {
    return {
      capture: false,
      receive: false,
      ready: false,
      reason:
        error instanceof Error ? error.message : "Managed session unavailable",
    };
  }
}

export interface ManagedHandoffControls {
  safetyCheckpointId: string;
  readonly deliveryReceipt: HandoffDeliveryReceipt;
  assertCurrent(): void;
  /** Keep admission closed if resource transfer or its rollback is uncertain. */
  retainPauses(): void;
  deliverContext(): Promise<HandoffDeliveryReceipt>;
}

/**
 * Hold both live sessions while the caller journals and transfers resources.
 * Appending context never sends a prompt, imports source credentials, or changes
 * the receiving agent's configuration, tool state, or lifetime billed usage.
 */
export async function withManagedHandoff<T>(
  params: {
    handoffId: string;
    sourceAgentId: string;
    targetAgentId: string;
    projectId: string;
    context: HandoffContext;
    /** Synchronous authorization/expiry check before every live mutation. */
    canProceed?: () => boolean;
    /** Claim an open offer after live checks and before any handoff mutation. */
    claimReceiver?: () => Promise<void>;
    /** Persist each receipt before mutation, including uncertain import intent. */
    onDeliveryReceipt?: (receipt: HandoffDeliveryReceipt) => void;
  },
  operation: (controls: ManagedHandoffControls) => Promise<T>,
): Promise<T> {
  const { handoffId, sourceAgentId, targetAgentId } = params;
  const rendered = renderHandoffContext(
    handoffId,
    sourceAgentId,
    params.context,
  );
  const receipt: HandoffDeliveryReceipt = {
    handoffId,
    sourceAgentId,
    targetAgentId,
    contextDigest: createHash("sha256").update(rendered).digest("hex"),
    status: "not_applied",
    sourcePaused: pausedAgents.has(sourceAgentId),
    targetPaused: pausedAgents.has(targetAgentId),
  };
  const recordReceipt = () => {
    params.onDeliveryReceipt?.(structuredClone(receipt));
  };
  const fail = (error: unknown): ManagedHandoffDeliveryError =>
    error instanceof ManagedHandoffDeliveryError
      ? error
      : new ManagedHandoffDeliveryError(
          error instanceof AgentError ? error.code : "HANDOFF_DELIVERY_FAILED",
          error instanceof Error ? error.message : String(error),
          structuredClone(receipt),
        );
  if (sourceAgentId === targetAgentId) {
    throw fail(
      new AgentError(
        "HANDOFF_INVALID_TARGET",
        "Source and receiving agents must be different",
      ),
    );
  }
  try {
    recordReceipt();
    return await withAgentContextMutation(sourceAgentId, async (checkSource) =>
      withAgentContextMutation(targetAgentId, async (checkTarget) => {
        const originallyPaused = new Set(
          [sourceAgentId, targetAgentId].filter(
            (id) =>
              pausedAgents.has(id) ||
              getAgentState(id)?.currentState === LifecycleState.PAUSED,
          ),
        );
        const ownedPauses = new Set<string>();
        let retainPauses = false;
        let deliveryAttempted = false;
        const assertHandoffIdle = (agent: Pick<Agent, "activityState">) => {
          // waiting_input can mean a live tool permission request, whose
          // continuation is owned by the source and must not cross a handoff.
          if (agent.activityState !== "idle") {
            throw new AgentError(
              "AGENT_BUSY",
              "Both handoff agents must be idle with no pending tool request",
            );
          }
        };
        const assertOwnership = () => {
          checkSource(true);
          checkTarget(true);
          assertNoContextRotationConsumer(sourceAgentId);
          assertNoContextRotationConsumer(targetAgentId);
        };
        const assertCurrent = () => {
          assertOwnership();
          if (params.canProceed && !params.canProceed()) {
            throw new AgentError(
              "HANDOFF_DELIVERY_CANCELLED",
              "The handoff was cancelled, expired, or changed during delivery",
            );
          }
        };
        try {
          assertCurrent();
          const source = await getManagedAgent(sourceAgentId);
          const target = await getManagedAgent(targetAgentId);
          assertCurrent();
          assertHandoffIdle(source);
          assertHandoffIdle(target);
          const workspaceId =
            source.config.workspaceId ?? source.config.workingDirectory;
          if (
            source.config.workingDirectory !== target.config.workingDirectory ||
            workspaceId !==
              (target.config.workspaceId ?? target.config.workingDirectory) ||
            workspaceId !== params.projectId
          ) {
            throw new AgentError(
              "HANDOFF_WORKSPACE_MISMATCH",
              "Both agents and the handoff must belong to the same workspace and working directory",
            );
          }
          const sourceDriver = getAgentDriver(sourceAgentId);
          const targetDriver = getAgentDriver(targetAgentId);
          if (
            !targetDriver.applyCheckpoint ||
            (!targetDriver.captureCheckpointState &&
              (!targetDriver.createCheckpoint ||
                !targetDriver.getCheckpoint)) ||
            (!sourceDriver.captureCheckpointState &&
              (!sourceDriver.createCheckpoint || !sourceDriver.getCheckpoint))
          ) {
            throw new AgentError(
              "HANDOFF_CONTEXT_UNSUPPORTED",
              "Handoffs require live state capture and verified context import on the receiving driver",
            );
          }
          const assertLiveConfiguration = async () => {
            const [liveSource, liveTarget] = await Promise.all([
              sourceDriver.getState(sourceAgentId),
              targetDriver.getState(targetAgentId),
            ]);
            assertCurrent();
            assertHandoffIdle(liveSource);
            assertHandoffIdle(liveTarget);
            if (
              !isDeepStrictEqual(liveSource.config, source.config) ||
              !isDeepStrictEqual(liveTarget.config, target.config)
            ) {
              throw new AgentError(
                "HANDOFF_CONTEXT_CONFLICT",
                "An owning driver changed the leased agent configuration; review the session before transferring work",
              );
            }
          };
          await assertLiveConfiguration();
          const sourceBefore = await captureAgentCheckpointState(
            sourceAgentId,
            {
              requireDriverCheckpoint: true,
            },
          );
          const targetBefore = await captureAgentCheckpointState(
            targetAgentId,
            {
              requireDriverCheckpoint: true,
            },
          );
          assertCurrent();
          const maxTokens = target.config.maxTokens ?? 100000;
          const estimatedTokens =
            Math.max(
              target.contextUsage?.tokens ?? 0,
              countTokens(JSON.stringify(targetBefore.conversationHistory)) +
                countTokens(target.config.systemPrompt ?? ""),
            ) + countTokens(rendered);
          if (
            !Number.isFinite(maxTokens) ||
            maxTokens <= 0 ||
            estimatedTokens >= maxTokens
          ) {
            throw new AgentError(
              "HANDOFF_CONTEXT_TOO_LARGE",
              "The complete handoff cannot fit in the receiving agent's context window",
            );
          }
          if (params.claimReceiver) {
            await params.claimReceiver();
            assertCurrent();
            recordReceipt();
          }
          const safety = await createCheckpoint(targetAgentId, targetBefore, {
            description: `Before accepting handoff ${handoffId}`,
            tags: ["pre_handoff"],
            compress: true,
          });
          receipt.safetyCheckpointId = safety.id;
          recordReceipt();
          const saved = await restoreCheckpoint(safety.id, { verify: true });
          assertCurrent();
          if (
            JSON.stringify(saved.conversationHistory) !==
              JSON.stringify(targetBefore.conversationHistory) ||
            !isDeepStrictEqual(saved.toolState, targetBefore.toolState) ||
            !isDeepStrictEqual(saved.tokenUsage, targetBefore.tokenUsage)
          ) {
            throw new AgentError(
              "HANDOFF_CHECKPOINT_MISMATCH",
              "The safety checkpoint does not match the receiving agent's live state",
            );
          }
          for (const id of [sourceAgentId, targetAgentId]) {
            if (!originallyPaused.has(id)) ownedPauses.add(id);
            await persistAgentPause(id);
            receipt.sourcePaused = pausedAgents.has(sourceAgentId);
            receipt.targetPaused = pausedAgents.has(targetAgentId);
            recordReceipt();
            assertCurrent();
          }
          receipt.sourcePaused = true;
          receipt.targetPaused = true;
          await assertLiveConfiguration();
          const result = await operation({
            safetyCheckpointId: safety.id,
            get deliveryReceipt() {
              return structuredClone(receipt);
            },
            assertCurrent,
            retainPauses: () => {
              retainPauses = true;
            },
            deliverContext: async () => {
              if (deliveryAttempted) {
                throw new AgentError(
                  "HANDOFF_CONTEXT_ALREADY_ATTEMPTED",
                  "Context delivery cannot be repeated within a handoff attempt",
                );
              }
              deliveryAttempted = true;
              assertCurrent();
              const currentSource = await getManagedAgent(sourceAgentId);
              const currentTarget = await getManagedAgent(targetAgentId);
              assertHandoffIdle(currentSource);
              assertHandoffIdle(currentTarget);
              const currentSourceState = await captureAgentCheckpointState(
                sourceAgentId,
                { requireDriverCheckpoint: true },
              );
              const currentTargetState = await captureAgentCheckpointState(
                targetAgentId,
                { requireDriverCheckpoint: true },
              );
              assertCurrent();
              if (
                !isDeepStrictEqual(currentSourceState, sourceBefore) ||
                !isDeepStrictEqual(currentTargetState, targetBefore)
              ) {
                throw new AgentError(
                  "HANDOFF_CONTEXT_CONFLICT",
                  "An agent changed while the handoff was being prepared",
                );
              }
              await assertLiveConfiguration();
              const history = [
                ...saved.conversationHistory,
                { role: "user", content: rendered, timestamp: new Date() },
              ];
              // Persisted intent belongs to the caller. From this point any
              // failure is uncertain until the full resulting state is read.
              receipt.status = "uncertain";
              recordReceipt();
              await targetDriver.applyCheckpoint!(
                targetAgentId,
                { ...saved, conversationHistory: history },
                { expectedState: targetBefore },
              );
              preparedContexts.delete(targetAgentId);
              const imported = await captureAgentCheckpointState(
                targetAgentId,
                {
                  requireDriverCheckpoint: true,
                },
              );
              const verified = await targetDriver.getState(targetAgentId);
              const sourceAfter = await captureAgentCheckpointState(
                sourceAgentId,
                {
                  requireDriverCheckpoint: true,
                },
              );
              assertCurrent();
              assertHandoffIdle(verified);
              if (
                JSON.stringify(imported.conversationHistory) !==
                  JSON.stringify(history) ||
                !isDeepStrictEqual(
                  imported.toolState,
                  targetBefore.toolState,
                ) ||
                !isDeepStrictEqual(
                  imported.tokenUsage,
                  targetBefore.tokenUsage,
                ) ||
                !isDeepStrictEqual(verified.config, target.config) ||
                !isDeepStrictEqual(sourceAfter, sourceBefore) ||
                (verified.contextUsage !== undefined &&
                  (!Number.isSafeInteger(verified.contextUsage.tokens) ||
                    verified.contextUsage.tokens < 0 ||
                    verified.contextUsage.tokens >= maxTokens))
              ) {
                throw new AgentError(
                  "HANDOFF_CONTEXT_VERIFICATION_FAILED",
                  "The receiving driver did not preserve the full handoff and its existing state",
                );
              }
              receipt.status = "verified";
              receipt.deliveredAt = new Date().toISOString();
              recordReceipt();
              await getManagedAgent(targetAgentId);
              return structuredClone(receipt);
            },
          });
          if (receipt.status !== "verified") {
            throw new AgentError(
              "HANDOFF_CONTEXT_NOT_DELIVERED",
              "Handoff completion requires verified context delivery",
            );
          }
          assertCurrent();
          if (ownedPauses.has(targetAgentId) && !retainPauses) {
            await releaseAgentPause(targetAgentId, assertCurrent);
            receipt.targetPaused = false;
            recordReceipt();
          }
          return result;
        } catch (error) {
          // Pre-import failures can restore admission only after the caller has
          // compensated resource transfers. Imports and uncertain compensation
          // retain both paused sessions for explicit operator recovery.
          if (receipt.status === "not_applied" && !retainPauses) {
            for (const id of ownedPauses) {
              try {
                await releaseAgentPause(id, assertOwnership);
              } catch (pauseError) {
                getLogger().error(
                  { agentId: id, error: pauseError, handoffId },
                  "Could not restore admission after failed handoff",
                );
              }
            }
          }
          receipt.sourcePaused = pausedAgents.has(sourceAgentId);
          receipt.targetPaused = pausedAgents.has(targetAgentId);
          try {
            recordReceipt();
          } catch (journalError) {
            getLogger().error(
              { handoffId, journalError },
              "Could not persist the final handoff recovery receipt",
            );
          }
          throw fail(error);
        }
      }),
    );
  } catch (error) {
    throw fail(error);
  }
}

/**
 * Reduce the actual next-request context of an idle, managed agent.
 * The full original state is durable before a compare-and-swap driver import.
 * Lifetime token usage is preserved; compaction does not create billable work.
 */
export async function compactAgentContext(
  agentId: string,
  options: AgentContextMaintenanceOptions = {},
): Promise<AgentContextMaintenanceResult> {
  return withAgentContextMutation(
    agentId,
    async (assertCurrent) => {
      const ownedRecord = agents.get(agentId);
      if (!ownedRecord) {
        throw new AgentError(
          "AGENT_NOT_FOUND",
          "Agent " + agentId + " not found",
        );
      }
      let safetyCheckpointId: string | undefined;
      let receipt: AgentContextMaintenanceResult | undefined;
      let mutationStarted = false;

      try {
        const source = await getManagedAgent(agentId);
        assertCurrent();
        assertContextIdle(source);
        const driver = getAgentDriver(agentId);
        if (!driver.applyCheckpoint) {
          throw new AgentError(
            "CONTEXT_COMPACTION_UNSUPPORTED",
            "This driver cannot atomically replace its live conversation history",
          );
        }
        const before = await captureAgentCheckpointState(agentId, {
          requireDriverCheckpoint: true,
        });
        assertCurrent();
        const { plan, preparedReused, sourceFingerprint } = getContextPlan(
          agentId,
          source,
          before,
          options,
        );
        receipt = {
          ...contextPlanMetrics(plan),
          agentId,
          changed: false,
          sourceFingerprint,
          preparedReused,
          appliedAt: new Date(),
        };

        if (!plan.compacted) {
          return receipt;
        }

        const safety = await createCheckpoint(agentId, before, {
          description: "Before context compaction",
          tags: ["pre_compact"],
          compress: true,
        });
        safetyCheckpointId = safety.id;
        receipt.safetyCheckpointId = safety.id;
        assertCurrent();
        const saved = await restoreCheckpoint(safety.id, { verify: true });
        assertCurrent();
        const current = await getManagedAgent(agentId);
        assertCurrent();
        assertContextIdle(current);
        // Derive an in-memory import from the verified safety snapshot. Never save
        // a proposed compacted state as the latest recovery checkpoint before the
        // live driver accepts it.
        mutationStarted = true;
        const restored = await driver.applyCheckpoint(
          agentId,
          { ...saved, conversationHistory: plan.conversationHistory },
          { expectedState: before },
        );
        const record = agents.get(agentId);
        if (record === ownedRecord) {
          record.agent = {
            ...restored,
            driverId: driver.driverId,
            driverType: driver.driverType,
          };
        }

        preparedContexts.delete(agentId);
        const result = { ...receipt, changed: true, appliedAt: new Date() };
        // Observability must not turn an already applied mutation into a reported
        // failure. Neither observer is permitted to start another provider request.
        try {
          audit({
            action: "session.restore",
            resource: agentId,
            resourceType: "session",
            outcome: "success",
            metadata: {
              operation: "context.compact",
              safetyCheckpointId,
              method: result.method,
              beforeTokens: result.beforeTokens,
              afterTokens: result.afterTokens,
              tokenEstimate: true,
            },
          });
          const payload = {
            sessionId: agentId,
            safetyCheckpointId,
            beforeTokens: result.beforeTokens,
            afterTokens: result.afterTokens,
            reduction: result.reduction,
            reductionPercent: result.reductionPercent,
            tokenEstimate: true,
            method: result.method,
            timestamp: result.appliedAt.toISOString(),
          };
          getHub().publish(
            { type: "system:context" },
            "context.compacted",
            payload,
          );
          getHub().publish(
            { type: "session:health", id: agentId },
            "context.compacted",
            payload,
          );
        } catch (error) {
          getLogger().warn(
            { error, agentId },
            "Could not publish context compaction",
          );
        }
        return result;
      } catch (error) {
        if (mutationStarted && options.respectPause && agents.has(agentId)) {
          // A failed import may have changed state in a third-party driver. Keep
          // admission closed until an operator inspects the durable original.
          try {
            await persistAgentPause(agentId);
          } catch (pauseError) {
            getLogger().error(
              { agentId, error: pauseError },
              "Could not persist failed context maintenance pause",
            );
          }
        }
        if (error instanceof AgentError && !safetyCheckpointId) throw error;
        const recovery = safetyCheckpointId
          ? " Original state is saved in checkpoint " + safetyCheckpointId + "."
          : "";
        throw new AgentContextMaintenanceError(
          error instanceof AgentError
            ? error.code
            : "CONTEXT_COMPACTION_FAILED",
          "Context compaction failed: " +
            (error instanceof Error ? error.message : String(error)) +
            recovery,
          {
            ...receipt,
            agentId,
            ...(safetyCheckpointId && { safetyCheckpointId }),
            uncertain: mutationStarted,
          },
        );
      }
    },
    options,
  );
}

/**
 * Replace an idle source with a verified, smaller context on its exact owner.
 * The full source remains recoverable, and no prompt is sent to either agent.
 */
export async function rotateAgentContext(
  agentId: string,
  options: AgentContextMaintenanceOptions = {},
): Promise<AgentContextMaintenanceResult> {
  const guarded = { ...options, respectPause: options.respectPause ?? true };
  return withAgentContextMutation(
    agentId,
    async (assertCurrent) => {
      const owner = agents.get(agentId)!;
      const driver = getAgentDriver(agentId);
      const originallyPaused =
        pausedAgents.has(agentId) ||
        getAgentState(agentId)?.currentState === LifecycleState.PAUSED;
      let before: AgentContextSnapshot | undefined;
      let receipt: AgentContextMaintenanceResult | undefined;
      let replacementId: string | undefined;
      let ownsPause = false;
      let retirementStarted = false;
      let sourceRetired = false;
      try {
        const source = await getManagedAgent(agentId);
        assertCurrent();
        assertContextIdle(source);
        assertNoContextRotationConsumer(agentId);
        if (
          !driver.applyCheckpoint ||
          (!driver.captureCheckpointState &&
            (!driver.createCheckpoint || !driver.getCheckpoint))
        ) {
          throw new AgentError(
            "CONTEXT_COMPACTION_UNSUPPORTED",
            "The owning driver cannot import a reduced checkpoint into a replacement",
          );
        }
        if (
          !source.contextUsage ||
          !Number.isSafeInteger(source.contextUsage.tokens) ||
          source.contextUsage.tokens <= 0
        ) {
          throw new AgentError(
            "CONTEXT_USAGE_UNKNOWN",
            "Automatic rotation requires known active context usage",
          );
        }
        before = await captureAgentCheckpointState(agentId, {
          requireDriverCheckpoint: true,
        });
        assertCurrent();
        const { plan, preparedReused, sourceFingerprint } = getContextPlan(
          agentId,
          source,
          before,
          guarded,
        );
        receipt = {
          ...contextPlanMetrics(plan),
          agentId,
          changed: false,
          sourceFingerprint,
          preparedReused,
          appliedAt: new Date(),
        };
        // Re-importing the same full history is not an emergency intervention.
        if (!plan.compacted || plan.afterTokens >= plan.beforeTokens)
          return receipt;
        const maxTokens = source.config.maxTokens ?? 100000;
        if (
          !Number.isFinite(maxTokens) ||
          maxTokens <= 0 ||
          plan.afterTokens >= maxTokens
        ) {
          throw new AgentError(
            "CONTEXT_COMPACTION_INSUFFICIENT",
            "Protected context cannot fit into the replacement window",
          );
        }

        const safety = await createCheckpoint(agentId, before, {
          description: "Before reduced-context rotation",
          tags: ["context_rotation", "pre_compact"],
          compress: true,
        });
        receipt.safetyCheckpointId = safety.id;
        receipt.checkpointId = safety.id;
        assertCurrent();
        const saved = await restoreCheckpoint(safety.id, { verify: true });
        const current = await getManagedAgent(agentId);
        assertCurrent();
        assertContextIdle(current);
        assertNoContextRotationConsumer(agentId);
        ownsPause = true;
        await persistAgentPause(agentId);
        assertCurrent(true);

        replacementId = generateAgentId();
        activeRecoveries.add(replacementId);
        const replacement = await spawnAgent({
          agentId: replacementId,
          workingDirectory: source.config.workingDirectory,
          ...(source.config.workspaceId !== undefined && {
            workspaceId: source.config.workspaceId,
          }),
          provider: source.config.provider,
          model: source.config.model,
          driver: source.driverType,
          ...(source.config.systemPrompt !== undefined && {
            systemPrompt: source.config.systemPrompt,
          }),
          ...(source.config.maxTokens !== undefined && {
            maxTokens: source.config.maxTokens,
          }),
          timeout: owner.timeout,
          initialCheckpoint: {
            ...saved,
            conversationHistory: plan.conversationHistory,
          },
          recoveryDriver: driver,
          recoverySource: source.config,
          startPaused: true,
          assertRecoveryCurrent: () => assertCurrent(true),
        });
        receipt.replacementAgentId = replacement.agentId;
        guarded.onReplacementCreated?.({
          ...receipt,
          replacementAgentId: replacement.agentId,
          checkpointId: safety.id,
        });
        assertCurrent(true);
        const replacementOwner = agents.get(replacement.agentId);
        const ready = await getManagedAgent(replacement.agentId);
        const imported = await captureAgentCheckpointState(
          replacement.agentId,
          { requireDriverCheckpoint: true },
        );
        assertCurrent(true);
        assertContextIdle(ready);
        if (
          !replacementOwner ||
          getAgentDriver(replacement.agentId) !== driver ||
          ready.config.provider !== source.config.provider ||
          ready.config.model !== source.config.model ||
          ready.config.workingDirectory !== source.config.workingDirectory ||
          (ready.config.workspaceId ?? ready.config.workingDirectory) !==
            (source.config.workspaceId ?? source.config.workingDirectory) ||
          ready.config.systemPrompt !== source.config.systemPrompt ||
          ready.config.maxTokens !== source.config.maxTokens ||
          JSON.stringify(imported.conversationHistory) !==
            JSON.stringify(plan.conversationHistory) ||
          !isDeepStrictEqual(imported.toolState, saved.toolState) ||
          !isDeepStrictEqual(imported.tokenUsage, before.tokenUsage)
        ) {
          throw new AgentError(
            "CONTEXT_MAINTENANCE_CONFLICT",
            "The replacement did not preserve the verified reduced state and effective configuration",
          );
        }
        if (
          !ready.contextUsage ||
          !Number.isSafeInteger(ready.contextUsage.tokens) ||
          ready.contextUsage.tokens < 0 ||
          ready.contextUsage.tokens >= source.contextUsage.tokens ||
          ready.contextUsage.tokens >= maxTokens
        ) {
          throw new AgentError(
            "CONTEXT_COMPACTION_INSUFFICIENT",
            "The replacement did not demonstrate a smaller usable active context",
          );
        }

        const assertReplacement = () => {
          assertAgentRecoveryAdmission(agentId);
          assertAgentRecoveryAdmission(replacement.agentId);
          assertContextPolicy(guarded);
          if (
            agents.get(replacement.agentId) !== replacementOwner ||
            getAgentDriver(replacement.agentId) !== driver ||
            !pausedAgents.has(replacement.agentId) ||
            getAgentState(replacement.agentId)?.currentState !==
              LifecycleState.PAUSED ||
            !["idle", "waiting_input"].includes(
              replacementOwner.agent.activityState,
            )
          ) {
            throw new AgentError(
              "CONTEXT_MAINTENANCE_CONFLICT",
              "The paused replacement changed before source retirement or activation",
            );
          }
        };

        const finalSource = await getManagedAgent(agentId);
        const finalCapture = await captureAgentCheckpointState(agentId, {
          requireDriverCheckpoint: true,
        });
        assertCurrent(true);
        assertContextIdle(finalSource);
        if (
          finalSource.lastActivityAt.getTime() !==
            source.lastActivityAt.getTime() ||
          !isDeepStrictEqual(finalCapture, before) ||
          !isDeepStrictEqual(finalSource.contextUsage, source.contextUsage)
        ) {
          throw new AgentError(
            "CONTEXT_MAINTENANCE_CONFLICT",
            "The source changed while the replacement was prepared; both agents were preserved",
          );
        }
        assertNoContextRotationConsumer(agentId);
        assertCurrent(true);
        assertReplacement();
        retirementStarted = true;
        await terminateAgent(agentId, true, () => {
          assertAgentRecoveryAdmission(agentId);
          assertReplacement();
          if (
            agents.get(agentId) !== owner ||
            getAgentDriver(agentId) !== driver
          ) {
            throw new AgentError(
              "CONTEXT_MAINTENANCE_CONFLICT",
              "Source ownership changed before retirement",
            );
          }
        });
        sourceRetired = true;
        receipt.changed = true;
        await releaseAgentPause(replacement.agentId, assertReplacement);
        preparedContexts.delete(agentId);
        receipt.appliedAt = new Date();
        try {
          audit({
            action: "session.restore",
            resource: agentId,
            resourceType: "session",
            outcome: "success",
            metadata: {
              operation: "context.rotate",
              checkpointId: safety.id,
              newAgentId: replacement.agentId,
              beforeTokens: receipt.beforeTokens,
              afterTokens: receipt.afterTokens,
              tokenEstimate: true,
            },
          });
          const payload = {
            sourceSessionId: agentId,
            targetSessionId: replacement.agentId,
            oldAgentId: agentId,
            newAgentId: replacement.agentId,
            checkpointId: safety.id,
            reason: "context_pressure",
            beforeTokens: receipt.beforeTokens,
            afterTokens: receipt.afterTokens,
            freedTokens: receipt.reduction,
            tokenEstimate: true,
            method: receipt.method,
            timestamp: receipt.appliedAt.toISOString(),
          };
          getHub().publish(
            { type: "system:context" },
            "context.emergency_rotated",
            payload,
          );
          getHub().publish(
            { type: "session:health", id: agentId },
            "context.emergency_rotated",
            payload,
          );
        } catch (error) {
          getLogger().warn(
            { error, agentId },
            "Could not publish completed context rotation",
          );
        }
        return receipt;
      } catch (error) {
        const replacementRetained =
          replacementId !== undefined && agents.has(replacementId);
        if (replacementRetained && replacementId) {
          if (receipt) {
            receipt.replacementAgentId = replacementId;
            receipt.replacementRetained = true;
          }
          try {
            await persistAgentPause(replacementId);
          } catch (pauseError) {
            getLogger().error(
              { agentId: replacementId, error: pauseError },
              "Could not persist retained context replacement pause",
            );
          }
        } else if (
          ownsPause &&
          !originallyPaused &&
          !retirementStarted &&
          agents.get(agentId) === owner &&
          before
        ) {
          // Roll back our own pause when no replacement survived and the source
          // is provably unchanged. Cancellation never replays the interrupted task.
          try {
            const current = await getManagedAgent(agentId);
            const captured = await captureAgentCheckpointState(agentId, {
              requireDriverCheckpoint: true,
            });
            if (
              ["idle", "waiting_input"].includes(current.activityState) &&
              isDeepStrictEqual(captured, before)
            ) {
              await releaseAgentPause(agentId, () => {
                assertAgentRecoveryAdmission(agentId);
                if (
                  agents.get(agentId) !== owner ||
                  getAgentDriver(agentId) !== driver
                ) {
                  throw new AgentError(
                    "CONTEXT_MAINTENANCE_CONFLICT",
                    "Source ownership changed before pause rollback",
                  );
                }
              });
              ownsPause = false;
            }
          } catch (rollbackError) {
            getLogger().error(
              { agentId, error: rollbackError },
              "Could not restore source admission after context rotation failed",
            );
          }
        }
        const uncertain = replacementRetained || retirementStarted || ownsPause;
        if (!replacementRetained && receipt) delete receipt.replacementAgentId;
        if (
          error instanceof AgentError &&
          !receipt?.safetyCheckpointId &&
          !uncertain
        )
          throw error;
        throw new AgentContextMaintenanceError(
          error instanceof AgentError ? error.code : "CONTEXT_ROTATION_FAILED",
          "Context rotation failed: " +
            (error instanceof Error ? error.message : String(error)),
          {
            ...receipt,
            agentId,
            changed: sourceRetired,
            uncertain,
            ...(replacementRetained &&
              replacementId && {
                replacementAgentId: replacementId,
                replacementRetained: true,
              }),
          },
        );
      } finally {
        if (replacementId) activeRecoveries.delete(replacementId);
      }
    },
    guarded,
  );
}

/**
 * Generate a cryptographically secure unique agent ID.
 */
function generateAgentId(): string {
  const randomBytes = crypto.getRandomValues(
    new Uint8Array([0, 0, 0, 0, 0, 0]),
  );
  const random = Array.from(randomBytes)
    .map((b) => b.toString(36).padStart(2, "0"))
    .join("")
    .slice(0, 8);
  return `agent_${Date.now()}_${random}`;
}

/**
 * Spawn a new agent. Routing is explicitly opt-in and only selects an initial
 * model; imported sessions and recovery replacements retain their exact owner.
 */
export async function spawnAgent(config: {
  workingDirectory: string;
  workspaceId?: string;
  accountId?: string;
  agentId?: string;
  name?: string;
  provider?: ModelProvider;
  model?: string;
  driver?: AgentDriverType;
  routing?: AgentRoutingOptions;
  systemPrompt?: string;
  timeout?: number;
  maxTokens?: number;
  conversationHistory?: unknown[];
  toolState?: Record<string, unknown>;
  /** Internal exact-ID consumer binding; not exposed by the creation API. */
  contextRotationBlocker?: string;
  /** Internal capability for the consumer's own context build and attachment. */
  contextPackOwner?: symbol;
  /** Internal recovery path: import before publishing a ready session. */
  initialCheckpoint?: Checkpoint;
  /** Internal recovery must stay on the source session's owning backend. */
  recoveryDriver?: AgentDriver;
  /** Preserve effective runtime settings without persisting credentials. */
  recoverySource?: AgentConfig;
  /** Keep a recovery replacement closed until its source has retired. */
  startPaused?: boolean;
  /** Internal lifecycle lease, rechecked immediately before spawn and import. */
  assertRecoveryCurrent?: () => void;
}): Promise<{
  agentId: string;
  state: "spawning" | "ready";
  createdAt: string;
  driver: string;
  provider: ModelProvider;
  model: string;
  accountId?: string;
  routingDecisionId?: string;
}> {
  const log = getLogger();
  const agentId = config.agentId ?? generateAgentId();

  // Check if agent already exists (runtime or lifecycle state)
  const existingState = getAgentState(agentId);
  if (
    agents.has(agentId) ||
    (existingState && !isTerminalState(existingState.currentState))
  ) {
    throw new AgentError(
      "AGENT_ALREADY_EXISTS",
      `Agent ${agentId} already exists`,
    );
  }

  const routing =
    config.routing === undefined
      ? undefined
      : AgentRoutingOptionsSchema.safeParse(config.routing);
  if (routing && !routing.success) {
    throw new AgentError(
      "INVALID_REQUEST",
      "Invalid new-session routing options",
    );
  }
  const routingOptions = routing?.success ? routing.data : undefined;
  if (
    routingOptions?.enabled &&
    (config.initialCheckpoint !== undefined ||
      config.recoveryDriver !== undefined ||
      config.recoverySource !== undefined ||
      config.conversationHistory !== undefined ||
      config.toolState !== undefined)
  ) {
    throw new AgentError(
      "MODEL_ROUTING_UNAVAILABLE",
      "Model routing is only available for new sessions without imported context",
    );
  }

  let drv: AgentDriver | undefined;
  let spawned = false;
  let driverSpawnInvoked = false;
  let spawnedAgent: Agent | undefined;
  let routingDecision: SelectedRoutingDecision | undefined;

  const defaultModelsByProvider: Record<ModelProvider, string> = {
    claude: "sonnet-4",
    codex: "codex-mini-latest",
    gemini: "gemini-2.5-pro",
  };
  let requestedProvider: ModelProvider = config.provider ?? "claude";
  let requestedModel =
    config.model ?? defaultModelsByProvider[requestedProvider] ?? "sonnet-4";
  const workspaceId = config.workspaceId ?? config.workingDirectory;
  const assertWorkspaceCurrent = workspaceExecutionAdmission(workspaceId);
  const accountId = config.accountId ?? config.recoverySource?.accountId;
  let account: AgentAccountBinding | undefined;
  let accountProfileName: string | undefined;
  if (accountId !== undefined) {
    const profile = await getProfile(accountId);
    if (
      !profile ||
      profile.workspaceId !== workspaceId ||
      profile.provider !== requestedProvider
    ) {
      throw new AccountOperationError(
        "PROFILE_SCOPE_MISMATCH",
        "Select an account belonging to this workspace and provider",
        409,
      );
    }
    if (profile.credentialSource !== "isolated") {
      throw new AccountOperationError(
        "PROFILE_NOT_READY",
        "Account-bound execution requires an isolated CAAM profile and a backend configured to use it",
        409,
      );
    }
    if (
      config.driver === "tmux" ||
      config.driver === "ntm" ||
      (config.driver === "sdk" && profile.provider !== "claude")
    ) {
      // An unsupported explicit backend is a configuration error, not a failed
      // account preflight that a runbook could repair by switching accounts.
      throw new AccountOperationError(
        "PROFILE_NOT_READY",
        "The selected driver does not support this isolated account provider",
        409,
      );
    }
    if (!isProfileAvailable(profile)) {
      throw new AgentSpawnPreflightError(
        "PROFILE_NOT_READY",
        "Verify the selected isolated profile and wait for any cooldown to expire before starting an agent",
        409,
      );
    }
    if (
      config.recoverySource?.accountId !== undefined &&
      config.recoverySource.accountId !== accountId
    ) {
      throw new AccountOperationError(
        "PROFILE_SCOPE_MISMATCH",
        "Recovery must preserve the source agent's account binding",
        409,
      );
    }
    account = { accountId, workspaceId, provider: profile.provider };
    accountProfileName = profile.name;
  }
  // Keep Claude's native default while allowing explicitly configured ACP
  // adapters to use isolated profiles for their own provider. Account selection
  // still disables fallback: an unavailable profile never uses ambient auth.
  const requestedDriver =
    config.driver ??
    (account ? (requestedProvider === "claude" ? "sdk" : "acp") : undefined);
  let verifiedAccountDriver: AgentDriver | undefined;
  if (account && routingOptions?.enabled) {
    // Resolve the exact account before routing turns backend failures into
    // unavailable model candidates. This is still before driver.spawn: only
    // credential verification and shared driver initialization can occur.
    try {
      verifiedAccountDriver = await getDriver(
        requestedDriver,
        requestedProvider,
        account,
      );
    } catch (error) {
      if (error instanceof AccountOperationError) {
        throw new AgentSpawnPreflightError(
          error.code,
          error.message,
          error.status,
        );
      }
      throw error;
    }
  }
  const candidateDrivers = new Map<string, Promise<AgentDriver>>();
  const resolveCandidateDriver = (
    provider: ModelProvider,
    accounting: boolean,
  ) => {
    const key = provider + ":" + accounting;
    let pending = candidateDrivers.get(key);
    if (!pending) {
      pending = getRoutingDriver(
        provider,
        requestedDriver,
        accounting,
        Boolean(config.systemPrompt),
        account,
        verifiedAccountDriver,
      );
      candidateDrivers.set(key, pending);
    }
    return pending;
  };

  let costAdmission: Awaited<ReturnType<typeof checkAgentCost>>;
  try {
    if (routingOptions?.enabled) {
      let accounting: boolean;
      try {
        accounting = await requiresAgentUsageAccounting(workspaceId);
      } catch (error) {
        throw new AgentError(
          "COST_ACCOUNTING_UNAVAILABLE",
          "Cannot verify routing accounting requirements: " + String(error),
        );
      }
      routingDecision = await selectModelForNewAgent(
        {
          agentId,
          workspaceId,
          defaultProvider: routingProviders[requestedProvider],
          defaultModel: requestedModel,
          ...(routingOptions.taskType !== undefined && {
            taskType: routingOptions.taskType,
          }),
          ...(routingOptions.agentTags !== undefined && {
            agentTags: routingOptions.agentTags,
          }),
          // Only caller-supplied choices are pins. Runtime defaults remain eligible
          // for policy selection. A model-only pin also pins its resolved provider.
          pins: {
            ...((account !== undefined ||
              config.provider !== undefined ||
              config.model !== undefined) && {
              provider: routingProviders[requestedProvider],
            }),
            ...(config.model !== undefined && { model: config.model }),
            ...(requestedDriver !== undefined && { driver: requestedDriver }),
          },
        },
        async (candidate) => {
          if (accounting) {
            const { getRateCard } = await import("./cost-tracker.service");
            if (!(await getRateCard(candidate.model, candidate.provider))) {
              return {
                available: false,
                reason:
                  "Configured cost controls require a known rate card for this model",
              };
            }
          }
          try {
            await resolveCandidateDriver(
              agentProviders[candidate.provider],
              accounting,
            );
            return { available: true };
          } catch (error) {
            return {
              available: false,
              reason: error instanceof Error ? error.message : String(error),
            };
          }
        },
      );
      requestedProvider = agentProviders[routingDecision.provider];
      requestedModel = routingDecision.model;
    }

    // Reserve cost/throttle admission once, after read-only candidate checks.
    costAdmission = await checkAgentCost(
      {
        id: agentId,
        provider: requestedProvider,
        model: requestedModel,
        workingDirectory: config.workingDirectory,
        workspaceId,
      },
      "spawn",
    );
    if (routingDecision) {
      drv = await resolveCandidateDriver(
        costAdmission.provider,
        costAdmission.requiresUsageAccounting,
      );
    }
  } catch (error) {
    recordFailedRouting(routingDecision, error);
    if (error instanceof RoutingSelectionError) {
      throw new AgentError(
        error.code,
        error.message + " (decision " + error.decision.id + ")",
      );
    }
    if (error instanceof AgentError) throw error;
    if (!routingOptions?.enabled) throw error;
    throw new AgentError(
      "MODEL_ROUTING_UNAVAILABLE",
      "Cannot safely select the initial agent model: " + String(error),
    );
  }
  const { provider, model, requiresUsageAccounting } = costAdmission;
  if (account && provider !== account.provider) {
    throw new AccountOperationError(
      "PROFILE_SCOPE_MISMATCH",
      "Cost admission cannot change the selected account's provider",
      409,
    );
  }

  // Admission can yield to another spawn using this ID. Claim lifecycle state
  // only after checking again, before the next asynchronous operation.
  const currentState = getAgentState(agentId);
  if (
    agents.has(agentId) ||
    (currentState && !isTerminalState(currentState.currentState))
  ) {
    const error = new AgentError(
      "AGENT_ALREADY_EXISTS",
      `Agent ${agentId} already exists`,
    );
    recordFailedRouting(routingDecision, error);
    throw error;
  }

  // Cost admission happens before publishing any lifecycle or spawning work.
  initializeAgentState(agentId);

  const agentConfig: AgentConfig = {
    ...config.recoverySource,
    id: agentId,
    name: config.name ?? config.recoverySource?.name ?? `Agent ${agentId}`,
    provider,
    model,
    workingDirectory: config.workingDirectory,
    workspaceId,
    ...(account && { accountId: account.accountId }),
    ...(config.systemPrompt && { systemPrompt: config.systemPrompt }),
    ...(config.maxTokens && { maxTokens: config.maxTokens }),
    providerOptions: {
      ...config.recoverySource?.providerOptions,
      conversationHistory: config.conversationHistory,
      toolState: config.toolState,
    },
  };

  try {
    drv =
      config.recoveryDriver ??
      drv ??
      (await getDriver(requestedDriver, provider, account));
    if (
      account &&
      (!drv.getCapabilities().accountIsolation || !drv.isAccountHealthy)
    ) {
      throw new AccountOperationError(
        "PROFILE_NOT_READY",
        "The selected backend cannot execute with an isolated account",
        409,
      );
    }
    requireUsageAccounting(drv, requiresUsageAccounting);
    if (config.initialCheckpoint && !drv.applyCheckpoint) {
      throw new Error(
        `Driver ${drv.driverType} cannot import a persisted checkpoint`,
      );
    }
    const savedConfig = config.initialCheckpoint?.agentConfig;
    if (
      savedConfig &&
      (savedConfig.provider !== provider ||
        savedConfig.driver !== drv.driverType ||
        savedConfig.accountId !== accountId)
    ) {
      throw new Error(
        "Checkpoint recovery requires the original provider and driver",
      );
    }
    agentDrivers.set(agentId, drv);

    // Persist to DB immediately with spawning status
    await db.insert(agentsTable).values({
      id: agentId,
      repoUrl: config.workingDirectory,
      task: config.systemPrompt?.slice(0, 100) ?? "Interactive Session",
      model: agentConfig.model,
      status: "spawning",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    if (routingDecision) {
      try {
        // This synchronous transaction rechecks current policy priority/version,
        // pins and constraints immediately before the driver can create work.
        recordRoutingOutcome(routingDecision.id, {
          status: "admitted",
          effective: {
            provider: routingProviders[provider],
            model,
            driver: drv.driverType,
          },
        });
      } catch (error) {
        throw new AgentError("MODEL_ROUTING_UNAVAILABLE", String(error));
      }
    }

    assertWorkspaceCurrent();
    config.assertRecoveryCurrent?.();
    driverSpawnInvoked = true;
    const result = await drv.spawn(agentConfig);
    spawned = true;
    spawnedAgent = result.agent;
    // A stop can arrive while a backend is starting. Do not publish it as ready,
    // even if the operator has already cleared that stop.
    assertWorkspaceCurrent();
    let agent = result.agent;
    if (
      account &&
      (agent.config.accountId !== account.accountId ||
        agent.config.workspaceId !== account.workspaceId ||
        agent.config.provider !== account.provider)
    ) {
      throw new AccountOperationError(
        "PROFILE_SCOPE_MISMATCH",
        "The backend did not preserve the selected account and workspace",
        409,
      );
    }
    if (
      routingDecision &&
      (agent.config.provider !== provider ||
        agent.config.model !== model ||
        agent.driverType !== drv.driverType)
    ) {
      throw new AgentError(
        "MODEL_ROUTING_UNAVAILABLE",
        "The backend did not preserve the admitted model and driver selection",
      );
    }
    if (config.initialCheckpoint) {
      assertWorkspaceCurrent();
      config.assertRecoveryCurrent?.();
      await applyVerifiedAgentCheckpoint(agentId, config.initialCheckpoint);
      agent = {
        ...(await drv.getState(agentId)),
        driverId: drv.driverId,
        driverType: drv.driverType,
      };
      assertWorkspaceCurrent();
    }

    const record: AgentRecord = {
      agent,
      runtimeId: crypto.randomUUID(),
      ...(accountProfileName !== undefined && { accountProfileName }),
      createdAt: new Date(),
      timeout: config.timeout ?? 3600000, // Default 1 hour
      messagesReceived: 0,
      messagesSent: 0,
      toolCalls: 0,
      ...(config.contextRotationBlocker && {
        contextRotationBlocker: config.contextRotationBlocker,
        ...(config.contextPackOwner && {
          contextPackOwner: config.contextPackOwner,
        }),
      }),
    };

    saveAgentInventory(record, true);
    beginAgentIncidentRuntime(agentId, record.runtimeId);
    agents.set(agentId, record);

    recordManagedAgentTimeline(agentId, {
      type: "agent.state",
      summary: "Agent spawned",
      timestamp: agent.startedAt.toJSON() ?? undefined,
      payload: {
        state: agent.activityState,
        provider: agent.config.provider,
        model: agent.config.model,
        driver: agent.driverType,
      },
    });

    // Start event monitoring BEFORE marking ready to prevent TOCTOU race.
    // If subscribe comes after markReady + the awaited DB update, a concurrent
    // terminateAgent call during the await could remove the agent from the
    // driver before subscribe runs, causing "Agent not found" errors.
    startAgentMonitor(agentId, drv);

    // Transition to READY state
    markAgentReady(agentId);
    if (config.startPaused) {
      pausedAgents.add(agentId);
      markAgentPaused(agentId);
    }
    await db
      .update(agentsTable)
      .set({
        status: config.startPaused ? "paused" : "ready",
        updatedAt: new Date(),
      })
      .where(eq(agentsTable.id, agentId));

    assertWorkspaceCurrent();

    log.info(
      {
        agentId,
        provider: agentConfig.provider,
        model: agentConfig.model,
        driver: agent.driverType,
        workingDirectory: config.workingDirectory,
      },
      "Agent spawned",
    );

    // Initialize auto-checkpointing for the agent
    configureAgentAutoCheckpoints(agentId);

    audit({
      action: "agent.spawn",
      resource: agentId,
      resourceType: "agent",
      outcome: "success",
      metadata: {
        workingDirectory: config.workingDirectory,
        provider: agentConfig.provider,
        model: agentConfig.model,
        ...(routingDecision && { routingDecisionId: routingDecision.id }),
      },
    });
    if (routingDecision)
      recordRoutingOutcome(routingDecision.id, { status: "spawned" });

    return {
      agentId,
      state: agent.activityState === "idle" ? "ready" : "spawning",
      createdAt: agent.startedAt.toISOString(),
      driver: agent.driverType,
      provider: agent.config.provider,
      model: agent.config.model,
      ...(account && { accountId: account.accountId }),
      ...(routingDecision && { routingDecisionId: routingDecision.id }),
    };
  } catch (error) {
    let retainedSession = false;
    if (
      !spawned &&
      drv &&
      error instanceof PartialAgentSpawnError &&
      error.agentId === agentId &&
      error.driverId === drv.driverId
    ) {
      const retained = error.getRetainedAgent();
      if (
        retained.id === agentId &&
        retained.config.id === agentId &&
        retained.driverId === drv.driverId &&
        retained.driverType === drv.driverType
      ) {
        // Only this explicit receipt proves that this attempt created an agent.
        // Looking up arbitrary failed IDs could adopt and stop an older session.
        spawned = true;
        spawnedAgent = retained;
      }
    }
    if (spawned) {
      // Stop monitoring
      activeMonitors.get(agentId)?.abort();
      removeAutoCheckpointService(agentId);
      cleanupOutputBuffer(agentId);
      clearAgentHealth(agentId);
      clearAgentErrorEvents(agentId);
      try {
        await drv?.terminate(agentId, true);
      } catch (cleanupError) {
        // A failed import followed by a failed stop is still a live session.
        // Keep it owned and closed so recovery can report and reconcile it.
        if (drv && spawnedAgent) {
          retainedSession = true;
          let survivor = spawnedAgent;
          try {
            survivor = {
              ...(await drv.getState(agentId)),
              driverId: drv.driverId,
              driverType: drv.driverType,
            };
          } catch {
            // Preserve the last known state when the backend cannot be read.
          }
          agents.set(agentId, {
            agent: survivor,
            runtimeId: agents.get(agentId)?.runtimeId ?? crypto.randomUUID(),
            ...(accountProfileName !== undefined && { accountProfileName }),
            createdAt: survivor.startedAt,
            timeout: config.timeout ?? 3600000,
            messagesReceived: 0,
            messagesSent: 0,
            toolCalls: 0,
          });
          retainManagedAgentIncidentRuntime(agents.get(agentId)!);
          saveAgentInventory(agents.get(agentId)!);
          pausedAgents.add(agentId);
          const lifecycle = getAgentState(agentId)?.currentState;
          if (
            lifecycle &&
            !isTerminalState(lifecycle) &&
            lifecycle !== LifecycleState.TERMINATING
          ) {
            markAgentTerminating(agentId);
          }
          startAgentMonitor(agentId, drv);
          log.error(
            { agentId, cleanupError },
            "Failed spawn cleanup retained the session with prompt admission closed",
          );
        }
      }
      if (!retainedSession) {
        stopAgentHistory(agentId, agents.get(agentId), "spawn_failed", true);
        agents.delete(agentId);
        pausedAgents.delete(agentId);
      }
    }
    if (!retainedSession) {
      stopUsageObserver(agentId);
      agentDrivers.delete(agentId);
      try {
        markAgentFailed(agentId, "error", {
          code: "SPAWN_FAILED",
          message: String(error),
        });
      } finally {
        removeAgentState(agentId);
      }
    }

    // Update DB status to failed (record guaranteed to exist now)
    try {
      await db
        .update(agentsTable)
        .set({
          status: retainedSession ? "terminating" : "failed",
          updatedAt: new Date(),
        })
        .where(eq(agentsTable.id, agentId));
    } catch (dbError) {
      log.error({ dbError }, "Failed to update agent status to failed");
    }

    recordFailedRouting(routingDecision, error, retainedSession);
    log.error({ error, agentId }, "Failed to spawn agent");
    audit({
      action: "agent.spawn",
      resource: agentId,
      resourceType: "agent",
      outcome: "failure",
      metadata: { error: String(error) },
    });
    if (retainedSession && config.initialCheckpoint) {
      const failure = new CheckpointError(
        "CHECKPOINT_RESTORE_FAILED",
        `Checkpoint recovery failed and cleanup of the replacement could not be confirmed: ${String(error)}`,
      );
      failure.details = { newAgentId: agentId };
      throw failure;
    }
    if (retainedSession) throw new AgentSpawnCleanupError(agentId);
    if (error instanceof CheckpointError) throw error;
    if (error instanceof AccountOperationError) {
      if (!driverSpawnInvoked) {
        throw new AgentSpawnPreflightError(
          error.code,
          error.message,
          error.status,
        );
      }
      throw error;
    }
    if (error instanceof AgentError) throw error;
    throw new AgentError("SPAWN_FAILED", `Failed to spawn agent: ${error}`);
  }
}

/**
 * List all agents.
 */
export async function listAgents(options: {
  state?: string[];
  driver?: string[];
  runtimeAvailable?: boolean;
  createdAfter?: string;
  createdBefore?: string;
  limit?: number;
  cursor?: string;
}): Promise<{
  agents: AgentInventorySummary[];
  pagination: {
    nextCursor?: string;
    hasMore: boolean;
    total: number;
  };
}> {
  const limit = Math.min(Math.max(1, options.limit ?? 50), 1000);
  const owned = Array.from(agents.values());
  for (const record of owned) {
    try {
      await refreshAgentRecord(record, getAgentDriver(record.agent.id));
    } catch {
      // Records remain queryable if their owning driver is unavailable.
    }
  }
  // This map contains descriptions only. Persisted data must never be inserted
  // into agents/agentDrivers or become authority to execute on a saved ID.
  const inventory = new Map<string, AgentInventorySummary>();
  if (options.runtimeAvailable !== true) {
    for (const row of await db.select().from(agentsTable)) {
      if (!agents.has(row.id)) inventory.set(row.id, describeSavedAgent(row));
    }
  }
  if (options.runtimeAvailable !== false) {
    for (const record of agents.values()) {
      inventory.set(record.agent.id, describeLiveAgent(record));
    }
  }
  let agentList = Array.from(inventory.values());

  // Filter by state
  if (options.state?.length) {
    agentList = agentList.filter((r) => options.state?.includes(r.state));
  }

  // Filter by driver
  if (options.driver?.length) {
    agentList = agentList.filter(
      (r) => r.driver !== null && options.driver?.includes(r.driver),
    );
  }

  // Filter by createdAt time range
  if (options.createdAfter) {
    const parsed = new Date(options.createdAfter);
    if (!Number.isNaN(parsed.getTime())) {
      agentList = agentList.filter((r) => new Date(r.createdAt) >= parsed);
    }
  }
  if (options.createdBefore) {
    const parsed = new Date(options.createdBefore);
    if (!Number.isNaN(parsed.getTime())) {
      agentList = agentList.filter((r) => new Date(r.createdAt) <= parsed);
    }
  }

  // Sort by createdAt descending
  agentList.sort((a, b) => {
    const timeDiff =
      new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    if (timeDiff !== 0) return timeDiff;
    return b.agentId.localeCompare(a.agentId);
  });

  const total = agentList.length;

  // Apply cursor
  if (options.cursor) {
    const decoded = decodeCursor(options.cursor);
    const cursorId = decoded?.id;
    const cursorSortValueRaw = decoded?.sortValue;

    let cursorCreatedAtMs: number | undefined;
    if (typeof cursorSortValueRaw === "number") {
      cursorCreatedAtMs = cursorSortValueRaw;
    } else if (typeof cursorSortValueRaw === "string") {
      const parsed = Number.parseInt(cursorSortValueRaw, 10);
      if (!Number.isNaN(parsed)) {
        cursorCreatedAtMs = parsed;
      }
    }

    if (cursorId && cursorCreatedAtMs !== undefined) {
      agentList = agentList.filter((record) => {
        const createdAtMs = new Date(record.createdAt).getTime();
        if (createdAtMs < cursorCreatedAtMs) return true;
        if (createdAtMs > cursorCreatedAtMs) return false;
        return record.agentId.localeCompare(cursorId) < 0;
      });
    } else if (cursorId) {
      const cursorIndex = agentList.findIndex(
        (record) => record.agentId === cursorId,
      );
      if (cursorIndex >= 0) {
        agentList = agentList.slice(cursorIndex + 1);
      }
    }
  }

  const page = agentList.slice(0, limit + 1);
  const hasMore = page.length > limit;
  const pageAgents = hasMore ? page.slice(0, limit) : page;
  const lastRecord = pageAgents[pageAgents.length - 1];
  const nextCursor =
    hasMore && lastRecord
      ? createCursor(
          lastRecord.agentId,
          new Date(lastRecord.createdAt).getTime(),
        )
      : undefined;

  return {
    agents: pageAgents.map((r) => ({
      agentId: r.agentId,
      state: r.state,
      driver: r.driver,
      createdAt: r.createdAt,
      lastActivityAt: r.lastActivityAt,
      runtimeAvailable: r.runtimeAvailable,
      metadataSource: r.metadataSource,
    })),
    pagination: {
      ...(nextCursor && { nextCursor }),
      hasMore,
      total,
    },
  };
}

/**
 * Get agent details.
 */
export async function getAgent(agentId: string): Promise<AgentDetail> {
  const record = agents.get(agentId);
  if (!record) {
    const [row] = await db
      .select()
      .from(agentsTable)
      .where(eq(agentsTable.id, agentId));
    if (agents.has(agentId)) return getAgent(agentId);
    if (row) return describeSavedAgent(row);
    throw new AgentError("AGENT_NOT_FOUND", `Agent ${agentId} not found`);
  }

  try {
    const drv = getAgentDriver(agentId);
    await refreshAgentRecord(record, drv);
  } catch {
    // Proceed with cached record when driver is unavailable (e.g., mock test record)
  }
  // Driver refresh yields: termination may have retired the owner meanwhile.
  if (agents.get(agentId) !== record) {
    throw new AgentError(
      "AGENT_NOT_FOUND",
      "Agent ownership changed while reading its recovery state",
    );
  }
  const recoveryCheckpointId = await (recoveryCheckpoints.get(record) ??
    (record.agent.activityState === "error"
      ? getAgentRecoveryCheckpoint(agentId)
      : undefined));
  if (agents.get(agentId) !== record) {
    throw new AgentError(
      "AGENT_NOT_FOUND",
      "Agent ownership changed while reading its recovery state",
    );
  }
  return {
    ...describeLiveAgent(record),
    ...(recoveryCheckpointId && { recoveryCheckpointId }),
  };
}

/**
 * Terminate an agent.
 */
export async function terminateAgent(
  agentId: string,
  graceful = true,
  /** Internal lifecycle admission fence; explicit user termination stays available. */
  beforeTerminate?: () => void,
  /** Automatic cleanup must retain the incident that caused it. */
  options: { resolveIncident?: boolean } = {},
): Promise<{
  agentId: string;
  state: "terminating";
  recoveryCheckpointId?: string;
}> {
  const log = getLogger();
  const record = agents.get(agentId);
  const stateOwner = getAgentState(agentId);

  if (!record) {
    // Check if agent exists in state machine (e.g. stuck in spawning)
    const state = stateOwner;
    if (!state || isTerminalState(state.currentState)) {
      throw new AgentError("AGENT_NOT_FOUND", `Agent ${agentId} not found`);
    }
    log.warn(
      { agentId, state: state.currentState },
      "Terminating agent found in state machine but not in memory map",
    );
  }

  const drv = getAgentDriver(agentId);
  // Join capture before teardown can delete the native conversation/tools.
  // Capture only reads driver state; it never waits for this termination or
  // for the monitor, avoiding a request/monitor/termination dependency cycle.
  const recoveryCheckpointId = await getAgentRecoveryCheckpoint(agentId);
  if (
    agents.get(agentId) !== record ||
    agentDrivers.get(agentId) !== drv ||
    (!record && getAgentState(agentId) !== stateOwner)
  ) {
    throw new AgentError(
      "AGENT_NOT_FOUND",
      "Agent ownership changed before termination",
    );
  }
  beforeTerminate?.();

  // Transition only after resolving the session's owning driver.
  const lifecycle = getAgentState(agentId)?.currentState;
  if (
    lifecycle &&
    !isTerminalState(lifecycle) &&
    lifecycle !== LifecycleState.TERMINATING
  ) {
    markAgentTerminating(agentId);
  }
  let terminated = false;

  try {
    await drv.terminate(agentId, graceful);
    terminated = true;
    // Drain usage emitted during cancellation before aborting the subscriber.
    await monitorTasks.get(agentId);

    log.info({ agentId, graceful }, "Agent terminated");

    audit({
      action: "agent.terminate",
      resource: agentId,
      resourceType: "agent",
      outcome: "success",
      metadata: { graceful },
    });

    return {
      agentId,
      state: "terminating",
      ...(recoveryCheckpointId && { recoveryCheckpointId }),
    };
  } catch (error) {
    // If graceful termination failed, attempt force-terminate to avoid orphan
    if (graceful) {
      try {
        beforeTerminate?.();
        await drv.terminate(agentId, false);
        terminated = true;
        await monitorTasks.get(agentId);
        log.warn(
          { agentId },
          "Graceful termination failed; force-terminated agent",
        );

        audit({
          action: "agent.terminate",
          resource: agentId,
          resourceType: "agent",
          outcome: "success",
          metadata: { graceful: false, fallback: true },
        });

        return {
          agentId,
          state: "terminating",
          ...(recoveryCheckpointId && { recoveryCheckpointId }),
        };
      } catch (forceError) {
        log.error(
          { error: forceError, agentId },
          "Force termination also failed — agent process may be orphaned",
        );
      }
    }

    // A failed stop is not evidence that the process exited. Keep the
    // lifecycle in TERMINATING so a later successful retry can finish it.
    recordAgentErrorEvent(agentId, "termination_failed");
    audit({
      action: "agent.terminate",
      resource: agentId,
      resourceType: "agent",
      outcome: "failure",
      metadata: { graceful, error: String(error) },
    });

    log.error({ error, agentId }, "Failed to terminate agent");
    throw new AgentError(
      "DRIVER_COMMUNICATION_ERROR",
      `Failed to terminate: ${error}`,
    );
  } finally {
    // Preserve ownership when termination fails so the process remains visible
    // and an operator can retry. Forgetting it would orphan a still-live agent.
    if (terminated) {
      if (record && options.resolveIncident)
        resolveManagedAgentIncident(record, "operator_stop");
      if (record) saveAgentInventory(record);
      stopAgentHistory(agentId, record, "agent_terminated", true);
      agents.delete(agentId);
      agentDrivers.delete(agentId);
      pausedAgents.delete(agentId);
      preparedContexts.delete(agentId);

      // Stop event monitoring
      const monitor = activeMonitors.get(agentId);
      if (monitor) {
        monitor.abort();
        activeMonitors.delete(agentId);
      }

      // Stop auto-checkpointing
      removeAutoCheckpointService(agentId);

      // Clean up output buffer
      cleanupOutputBuffer(agentId);

      // Clean up health monitoring data
      clearAgentHealth(agentId);
      clearAgentErrorEvents(agentId);
    }

    // Persist the actual outcome, including a failed but still-owned process.
    try {
      await db
        .update(agentsTable)
        .set({
          status: terminated ? "terminated" : "terminating",
          updatedAt: new Date(),
        })
        .where(eq(agentsTable.id, agentId));
    } catch (dbError) {
      log.error({ dbError, agentId }, "Failed to update agent status in DB");
    }

    if (terminated) {
      stopUsageObserver(agentId);
      const state = getAgentState(agentId);
      if (state && !isTerminalState(state.currentState)) {
        try {
          markAgentTerminated(agentId);
        } catch {
          // May have become terminal after the driver's termination event.
        }
      }
    }
  }
}

function assertAgentRecoveryAdmission(
  agentId: string,
  admission?: symbol,
): void {
  const blocker = getAgentRecoveryAdmissionBlocker(agentId, admission);
  if (blocker) {
    throw new AgentError(
      "AGENT_RECOVERY_BUSY",
      `Recovery ${blocker.id} holds this agent; review any interrupted recovery before resuming work`,
    );
  }
}

function assertAgentAcceptsMessages(
  agentId: string,
  ownsContextLease = false,
): void {
  if (activeContextCompactions.has(agentId) && !ownsContextLease) {
    throw new AgentError(
      "CONTEXT_COMPACTION_BUSY",
      "Context compaction is in progress for this agent",
    );
  }
  if (activeRecoveries.has(agentId)) {
    throw new AgentError(
      "AGENT_RECOVERY_BUSY",
      `Agent ${agentId} has a recovery operation in progress`,
    );
  }
  assertAgentRecoveryAdmission(agentId);
  const lifecycle = getAgentState(agentId)?.currentState;
  if (pausedAgents.has(agentId) || lifecycle === LifecycleState.PAUSED) {
    throw new AgentError(
      "AGENT_PAUSED",
      `Agent ${agentId} is paused; resume it before sending another prompt`,
    );
  }
  if (
    lifecycle === LifecycleState.TERMINATING ||
    (lifecycle && isTerminalState(lifecycle))
  ) {
    throw new AgentError(
      "AGENT_ERROR_STATE",
      `Agent ${agentId} cannot accept prompts in lifecycle state ${lifecycle}`,
    );
  }
}

/**
 * Send a message to an agent.
 */
export async function sendMessage(
  agentId: string,
  type: "user" | "system",
  content: string,
  options: {
    contextPackId?: string;
    /** Internal capability; public endpoints never accept this value. */
    contextPackOwner?: symbol;
    /** Cancel admission before the provider has received the prompt. */
    signal?: AbortSignal;
  } = {},
): Promise<{
  messageId: string;
  receivedAt: string;
  state: "queued" | "processing";
  contextPackId?: string;
  contextPackDigest?: string;
}> {
  if (!options.contextPackId)
    return sendAgentMessage(agentId, type, content, undefined, options.signal);
  if (type !== "user") {
    throw new ContextPackError(
      "INVALID_CONTEXT_PACK_MESSAGE",
      "Context packs attach only to an explicit user prompt",
      400,
    );
  }
  return withAgentContextMutation(
    agentId,
    (assertCurrent) =>
      sendAgentMessage(
        agentId,
        type,
        content,
        {
          assertCurrent,
          contextPackId: options.contextPackId!,
          ...(options.contextPackOwner && {
            contextPackOwner: options.contextPackOwner,
          }),
        },
        options.signal,
      ),
    { respectPause: true, canProceed: () => !options.signal?.aborted },
  );
}

async function sendAgentMessage(
  agentId: string,
  type: "user" | "system",
  content: string,
  attachment?: {
    contextPackId: string;
    assertCurrent: () => void;
    contextPackOwner?: symbol;
  },
  signal?: AbortSignal,
): Promise<{
  messageId: string;
  receivedAt: string;
  state: "queued" | "processing";
  contextPackId?: string;
  contextPackDigest?: string;
}> {
  const log = getLogger();
  const record = agents.get(agentId);

  if (!record) {
    throw new AgentError("AGENT_NOT_FOUND", `Agent ${agentId} not found`);
  }

  const assertWorkspaceCurrent = workspaceExecutionAdmission(
    record.agent.config.workspaceId ?? record.agent.config.workingDirectory,
  );
  const assertAdmission = () => {
    assertWorkspaceCurrent();
    if (signal?.aborted) {
      throw new AgentError(
        "AGENT_SEND_CANCELLED",
        "Prompt admission was cancelled before provider dispatch",
      );
    }
    attachment?.assertCurrent();
    assertAgentAcceptsMessages(agentId, attachment !== undefined);
  };
  assertAdmission();

  if (record.agent.activityState === "error") {
    throw new AgentError(
      "AGENT_ERROR_STATE",
      `Agent ${agentId} is in error state`,
    );
  }

  const drv = getAgentDriver(agentId);
  const costAdmission = await checkAgentCost(record.agent.config, "send");
  requireUsageAccounting(drv, costAdmission.requiresUsageAccounting);
  if (agents.get(agentId) !== record) {
    throw new AgentError(
      "AGENT_NOT_FOUND",
      `Agent ${agentId} ended during cost admission`,
    );
  }
  // Admission can yield while a recovery or pause claims this session.
  assertAdmission();
  let messageContent = content;
  let contextPackDigest: string | undefined;
  if (attachment) {
    // Cost admission can yield. Resolve the live owner and budget after it,
    // while the same lease still excludes ordinary sends and recovery.
    const binding = await getAgentContextPackBinding(
      agentId,
      attachment.contextPackOwner,
    );
    assertAdmission();
    const composed = composeContextPackPrompt(
      agentId,
      attachment.contextPackId,
      binding,
      content,
    );
    messageContent = composed.content;
    contextPackDigest = composed.pack.digest;
  }

  try {
    // A send may fail after the provider accepted it. Invalidate prior packs
    // before crossing that boundary, so their attachment is never replayed.
    contextPackGenerations.set(record, crypto.randomUUID());
    // Record dispatch intent first: a provider can emit output before send()
    // resolves, and a failed send is not proof that it rejected the prompt.
    recordManagedAgentTimeline(agentId, {
      type: "agent.input",
      summary: `${type === "user" ? "User" : "System"} prompt dispatch requested`,
      correlationId: getCorrelationId(),
      payload: {
        type,
        content: messageContent,
        delivery: "requested",
        ...(attachment && {
          contextPackId: attachment.contextPackId,
          contextPackDigest,
        }),
      },
    });
    const result = await getAgentHistoryRecorder(record).dispatch(
      {
        // Keep the user's prompt reusable without recursively embedding a
        // context pack's own history. The attached artifact remains identified.
        prompt: content,
        ...(attachment && { contextPackId: attachment.contextPackId }),
        metadata: {
          messageType: type,
          ...(contextPackDigest && { contextPackDigest }),
        },
      },
      () => {
        assertAdmission();
        return drv.send(agentId, messageContent);
      },
    );
    record.messagesReceived++;
    saveAgentInventory(record);

    // Notify auto-checkpoint system of new message
    try {
      await getAllAutoCheckpointServices().get(agentId)?.onMessage();
    } catch (error) {
      // The driver has accepted the prompt. Checkpoint bookkeeping failure
      // must not report a failed send and invite a duplicate user retry.
      log.warn(
        { error, agentId },
        "Automatic checkpoint message tracking failed",
      );
    }

    // Driver state events own execution transitions, including a turn that
    // finishes before send() resolves. Rejected admission never starts a turn.

    log.info(
      { agentId, messageId: result.messageId, type },
      "Message sent to agent",
    );

    audit({
      action: "agent.send",
      resource: agentId,
      resourceType: "agent",
      outcome: "success",
      metadata: {
        messageId: result.messageId,
        type,
        ...(attachment && {
          contextPackId: attachment.contextPackId,
          contextPackDigest,
        }),
      },
    });

    return {
      messageId: result.messageId,
      receivedAt: new Date().toISOString(),
      state: result.queued ? "queued" : "processing",
      ...(attachment &&
        contextPackDigest && {
          contextPackId: attachment.contextPackId,
          contextPackDigest,
        }),
    };
  } catch (error) {
    if (error instanceof AgentBusyError && error.agentId === agentId) {
      throw new AgentError("AGENT_BUSY", error.message);
    }

    // Create error checkpoint before propagating the error
    const runtimeCheckpoint = recoveryCheckpoints.get(record);
    if (runtimeCheckpoint) {
      await runtimeCheckpoint;
    } else {
      const errorCheckpointState = await captureAgentCheckpointState(agentId);
      await createErrorCheckpoint(agentId, errorCheckpointState, {
        errorType: "SEND_FAILED",
        errorMessage: String(error),
      });
    }

    if (!pausedAgents.has(agentId)) {
      try {
        markAgentIdle(agentId);
      } catch {
        // Ignore invalid transitions on failure recovery.
      }
    }
    log.error({ error, agentId }, "Failed to send message");
    if (
      error instanceof AgentError &&
      error.code === "WORKSPACE_EMERGENCY_STOP"
    )
      throw error;
    throw new AgentError(
      "DRIVER_COMMUNICATION_ERROR",
      `Failed to send: ${error}`,
    );
  }
}

/**
 * Get agent output with cursor-based pagination.
 * Live sessions use the ring buffer; saved sessions use retained event-log
 * chunks without copying them into another store or extending retention.
 */
export async function getAgentOutput(
  agentId: string,
  options: {
    cursor?: string;
    limit?: number;
    types?: string[];
  },
): Promise<{
  chunks: Array<{
    cursor: string;
    timestamp: string;
    type: string;
    content: string | Record<string, unknown>;
    streamType?: string;
    sequence?: number;
  }>;
  pagination: {
    cursor: string;
    hasMore: boolean;
  };
}> {
  const record = agents.get(agentId);

  if (!record) {
    const [row] = await db
      .select({ id: agentsTable.id })
      .from(agentsTable)
      .where(eq(agentsTable.id, agentId));
    if (!row)
      throw new AgentError("AGENT_NOT_FOUND", `Agent ${agentId} not found`);
    return getRetainedAgentOutput(agentId, options);
  }

  // Build options conditionally (for exactOptionalPropertyTypes)
  const bufferOptions: Parameters<typeof getOutputFromBuffer>[1] = {};
  if (options.cursor !== undefined) bufferOptions.cursor = options.cursor;
  if (options.limit !== undefined) bufferOptions.limit = options.limit;
  if (options.types !== undefined) bufferOptions.types = options.types;

  // Use the output buffer service for cursor-based pagination
  const result = getOutputFromBuffer(agentId, bufferOptions);

  // Transform chunks to match the existing API format
  const chunks = result.chunks.map((chunk) => ({
    cursor: String(chunk.sequence),
    timestamp: chunk.timestamp,
    type: chunk.type,
    content: chunk.content,
    streamType: chunk.streamType,
    sequence: chunk.sequence,
  }));

  return {
    chunks,
    pagination: result.pagination,
  };
}

function getRetainedAgentOutput(
  agentId: string,
  options: { cursor?: string; limit?: number; types?: string[] },
): Awaited<ReturnType<typeof getAgentOutput>> {
  const channel = `agent:output:${agentId}`;
  let after = 0;
  if (options.cursor && options.cursor !== "0") {
    const decoded = options.cursor.startsWith("retained:")
      ? decodeCursor(options.cursor.slice("retained:".length))
      : undefined;
    if (
      decoded?.id !== agentId ||
      typeof decoded.sortValue !== "number" ||
      !Number.isSafeInteger(decoded.sortValue) ||
      decoded.sortValue < 0
    ) {
      throw new AgentError(
        "INVALID_REQUEST",
        "Saved output requires its retained cursor; reload output without the live-session cursor",
      );
    }
    after = decoded.sortValue;
  }
  const cursorFor = (position: number) =>
    `retained:${createCursor(agentId, position)}`;
  if (!channelEventPersistenceEnabled(channel)) {
    return {
      chunks: [],
      pagination: { cursor: cursorFor(after), hasMore: false },
    };
  }
  const limit = Math.min(1000, Math.max(1, options.limit ?? 100));
  const rows = sqlite
    .query<
      {
        position: number;
        timestamp: number;
        content: string;
        contentType: string;
        outputType: string;
        streamType: string | null;
        sequence: number | null;
      },
      [string, number, string, number]
    >(`
    WITH retained AS (
      SELECT rowid AS position, created_at AS timestamp,
        CASE WHEN json_valid(payload) THEN json_extract(payload, '$.content') END AS content,
        CASE WHEN json_valid(payload) THEN json_type(payload, '$.content') END AS contentType,
        CASE WHEN json_valid(payload) THEN json_extract(payload, '$.type') END AS outputType,
        CASE WHEN json_valid(payload) THEN json_extract(payload, '$.streamType') END AS streamType,
        CASE WHEN json_valid(payload) THEN json_extract(payload, '$.sequence') END AS sequence
      FROM ws_event_log
      WHERE channel = ? AND message_type = 'output.chunk' AND rowid > ?
        AND (expires_at IS NULL OR expires_at > unixepoch())
    )
    SELECT * FROM retained
    WHERE contentType IN ('text', 'object') AND typeof(outputType) = 'text'
      AND (json_array_length(?3) = 0 OR outputType IN (SELECT value FROM json_each(?3)))
    ORDER BY position ASC LIMIT ?4
  `)
    .all(channel, after, JSON.stringify(options.types ?? []), limit + 1);
  const page = rows.slice(0, limit);
  return {
    chunks: page.map((row) => ({
      cursor: cursorFor(row.position),
      timestamp: new Date(row.timestamp * 1000).toISOString(),
      type: row.outputType,
      content:
        row.contentType === "object"
          ? (JSON.parse(row.content) as Record<string, unknown>)
          : row.content,
      ...(row.streamType && { streamType: row.streamType }),
      ...(row.sequence !== null && { sequence: row.sequence }),
    })),
    pagination: {
      cursor: cursorFor(page[page.length - 1]?.position ?? after),
      hasMore: rows.length > limit,
    },
  };
}

export type AgentRecoveryAction =
  | "interrupt"
  | "pause"
  | "restart"
  | "downgrade_model";

export interface AgentRecoveryResult {
  agentId: string;
  /** Reserved before spawn; consult phase before treating this ID as live. */
  replacementAgentId?: string;
  checkpointId?: string;
  phase?: AgentRecoveryPhase;
  /** Manual rotation preserves an explicit source pause across the cutover. */
  replacementPaused?: boolean;
}

export type AgentRecoveryPhase =
  | "checkpoint_persisted"
  | "replacement_reserved"
  | "replacement_verified"
  | "source_retired"
  | "replacement_activated";

export interface AgentRecoveryProgress extends AgentRecoveryResult {
  phase: AgentRecoveryPhase;
  checkpointId: string;
}

export interface AgentRecoveryOptions {
  targetModel?: string;
  respectPause?: boolean;
  /** A durable receipt must settle before the next lifecycle boundary. */
  onProgress?: (progress: AgentRecoveryProgress) => void | Promise<void>;
  /** Private exact-attempt capability; never accepted by public endpoints. */
  recoveryAdmission?: symbol;
}

async function persistAgentPause(agentId: string): Promise<void> {
  // Close admission before yielding to SQLite or an interrupt operation. If
  // persistence fails, keep admission closed and report that failure.
  pausedAgents.add(agentId);
  const lifecycle = getAgentState(agentId)?.currentState;
  const saved = await db
    .update(agentsTable)
    .set({
      status:
        lifecycle === LifecycleState.TERMINATING ? "terminating" : "paused",
      updatedAt: new Date(),
    })
    .where(eq(agentsTable.id, agentId))
    .returning({ id: agentsTable.id });
  if (saved.length !== 1) {
    throw new AgentError(
      "AGENT_NOT_FOUND",
      `Agent ${agentId} has no durable session record`,
    );
  }
  if (
    lifecycle === LifecycleState.READY ||
    lifecycle === LifecycleState.EXECUTING
  ) {
    markAgentPaused(agentId);
  }
}

async function releaseAgentPause(
  agentId: string,
  beforeActivate?: () => void,
  explicitResume = false,
): Promise<void> {
  const record = agents.get(agentId);
  if (!record)
    throw new AgentError("AGENT_NOT_FOUND", `Agent ${agentId} not found`);
  const assertWorkspaceCurrent = workspaceExecutionAdmission(
    record.agent.config.workspaceId ?? record.agent.config.workingDirectory,
  );
  const assertActivation = () => {
    assertWorkspaceCurrent();
    if (!explicitResume && emergencyPausedAgents.has(record)) {
      throw new AgentError(
        "AGENT_PAUSED",
        "An emergency stop paused this agent; resume it explicitly after reviewing the stop",
      );
    }
    beforeActivate?.();
  };
  assertActivation();
  const lifecycle = getAgentState(agentId)?.currentState;
  if (
    lifecycle &&
    lifecycle !== LifecycleState.READY &&
    lifecycle !== LifecycleState.PAUSED
  ) {
    throw new AgentError(
      "AGENT_ERROR_STATE",
      `Agent ${agentId} requires a checkpoint recovery before it can resume`,
    );
  }
  const saved = await db
    .update(agentsTable)
    .set({ status: "ready", updatedAt: new Date() })
    .where(eq(agentsTable.id, agentId))
    .returning({ id: agentsTable.id });
  if (saved.length !== 1 || agents.get(agentId) !== record) {
    throw new AgentError("AGENT_NOT_FOUND", `Agent ${agentId} not found`);
  }
  try {
    assertActivation();
  } catch (error) {
    // The policy may change while the durable ready status is being written.
    // Keep the in-memory gate closed and restore the durable paused status.
    await persistAgentPause(agentId);
    throw error;
  }
  pausedAgents.delete(agentId);
  emergencyPausedAgents.delete(record);
  if (getAgentState(agentId)?.currentState === LifecycleState.PAUSED) {
    markAgentIdle(agentId);
  }
  resolveManagedAgentIncident(record, "recovered", "stalled");
}

/** Re-open prompt admission without replaying the interrupted prompt. */
export async function resumeAgent(
  agentId: string,
): Promise<{ agentId: string; state: "ready" }> {
  if (activeContextCompactions.has(agentId)) {
    throw new AgentError(
      "CONTEXT_COMPACTION_BUSY",
      "Context compaction is in progress for this agent",
    );
  }
  if (activeRecoveries.has(agentId)) {
    throw new AgentError(
      "AGENT_RECOVERY_BUSY",
      `Agent ${agentId} has a recovery operation in progress`,
    );
  }
  assertAgentRecoveryAdmission(agentId);
  const record = agents.get(agentId);
  if (!record)
    throw new AgentError("AGENT_NOT_FOUND", `Agent ${agentId} not found`);
  const assertWorkspaceCurrent = workspaceExecutionAdmission(
    record.agent.config.workspaceId ?? record.agent.config.workingDirectory,
  );
  activeRecoveries.add(agentId);
  try {
    const current = await getManagedAgent(agentId);
    if (!["idle", "waiting_input"].includes(current.activityState)) {
      throw new AgentError(
        "AGENT_RECOVERY_CONFLICT",
        "The owning driver must be idle before this agent can resume",
      );
    }
    await releaseAgentPause(
      agentId,
      () => {
        assertWorkspaceCurrent();
        assertAgentRecoveryAdmission(agentId);
      },
      true,
    );
    return { agentId, state: "ready" };
  } finally {
    activeRecoveries.delete(agentId);
  }
}

/** Close all matching admission gates before awaiting any driver's interrupt. */
export function pauseWorkspaceAgents(workspaceId: string): {
  settled: Promise<EmergencyStopAgentOutcome[]>;
  progress: () => { agents: EmergencyStopAgentOutcome[]; pending: boolean };
} {
  const owned = [...agents.values()].filter(
    ({ agent }) =>
      (agent.config.workspaceId ?? agent.config.workingDirectory) ===
      workspaceId,
  );
  const outcomes: EmergencyStopAgentOutcome[] = owned.map(({ agent }) => ({
    agentId: agent.id,
    outcome: "unconfirmed",
    error: "Interruption is still pending; agent admission is closed",
  }));
  let remaining = owned.length;
  for (const record of owned) {
    pausedAgents.add(record.agent.id);
    emergencyPausedAgents.add(record);
  }
  const settled = Promise.all(
    owned.map(async (record, index): Promise<EmergencyStopAgentOutcome> => {
      const agentId = record.agent.id;
      let outcome: EmergencyStopAgentOutcome;
      try {
        // A competing recovery may hold the interrupt lease. Persist the pause
        // anyway; its eventual activation cannot undo this operator stop.
        await persistAgentPause(agentId);
        if (agents.get(agentId) !== record)
          throw new Error("Agent ownership changed before interruption");
        await recoverAgent(agentId, "pause");
        outcome = { agentId, outcome: "paused" };
      } catch (error) {
        outcome = {
          agentId,
          outcome: "unconfirmed",
          error: error instanceof Error ? error.message : String(error),
        };
      }
      outcomes[index] = outcome;
      remaining--;
      return outcome;
    }),
  );
  return {
    settled,
    progress: () => ({
      agents: structuredClone(outcomes),
      pending: remaining > 0,
    }),
  };
}

/**
 * Apply a recovery to a real owned session. Restarts import a verified durable
 * checkpoint before the source is retired; no operation replays a prompt.
 * Failed or uncertain recovery leaves every still-live session paused.
 */
export async function recoverAgent(
  agentId: string,
  action: AgentRecoveryAction,
  options: AgentRecoveryOptions = {},
): Promise<AgentRecoveryResult> {
  return replaceManagedAgent(agentId, action, options);
}

/**
 * Rotate an idle session using the same owned, paused cutover as recovery.
 * A fresh start resets conversation/tool context, never the account or billing.
 */
export async function rotateAgentSession(
  agentId: string,
  strategy: "fresh_start" | "checkpoint_and_restart",
): Promise<AgentRecoveryResult> {
  return replaceManagedAgent(agentId, "restart", {}, strategy);
}

async function replaceManagedAgent(
  agentId: string,
  action: AgentRecoveryAction,
  options: AgentRecoveryOptions,
  rotationStrategy?: "fresh_start" | "checkpoint_and_restart",
): Promise<AgentRecoveryResult> {
  if (activeContextCompactions.has(agentId)) {
    throw new AgentError(
      "CONTEXT_COMPACTION_BUSY",
      "Context compaction is in progress for this agent",
    );
  }
  if (activeRecoveries.has(agentId)) {
    throw new AgentError(
      "AGENT_RECOVERY_BUSY",
      `Agent ${agentId} has a recovery operation in progress`,
    );
  }
  assertAgentRecoveryAdmission(agentId, options.recoveryAdmission);
  const record = agents.get(agentId);
  if (!record) {
    throw new AgentError("AGENT_NOT_FOUND", `Agent ${agentId} not found`);
  }
  // Automatic recovery may have awaited telemetry or an approval while the
  // operator paused this session. Check admission atomically with claiming it.
  if (options.respectPause && pausedAgents.has(agentId)) {
    throw new AgentError(
      "AGENT_PAUSED",
      `Agent ${agentId} was paused before automatic recovery could begin`,
    );
  }
  const driver = getAgentDriver(agentId);
  if (!["interrupt", "pause", "restart", "downgrade_model"].includes(action)) {
    throw new AgentError("INVALID_REQUEST", "Unknown agent recovery action");
  }
  const replacesSession = action === "restart" || action === "downgrade_model";
  const freshStart = rotationStrategy === "fresh_start";
  const canRestoreSnapshot = Boolean(
    driver.applyCheckpoint &&
      (driver.captureCheckpointState ||
        (driver.createCheckpoint && driver.getCheckpoint)),
  );
  const assertWorkspaceCurrent = workspaceExecutionAdmission(
    record.agent.config.workspaceId ?? record.agent.config.workingDirectory,
    !replacesSession,
  );
  if (replacesSession && !freshStart && !canRestoreSnapshot) {
    throw new AgentError(
      "AGENT_RECOVERY_UNSUPPORTED",
      `Driver ${driver.driverType} cannot restore a checkpoint into a replacement session`,
    );
  }
  const targetModel = options.targetModel?.trim();
  if (
    action === "downgrade_model" &&
    (!targetModel || targetModel === record.agent.config.model)
  ) {
    throw new AgentError(
      "INVALID_REQUEST",
      "A model downgrade requires a distinct, configured targetModel",
    );
  }

  const result: AgentRecoveryResult = { agentId };
  // Monitor timeouts also use lifecycle PAUSED. Only an explicit admission
  // pause should survive a successful interrupt of a stalled request.
  const wasPaused = pausedAgents.has(agentId);
  const sourceConfig = structuredClone(record.agent.config);
  activeRecoveries.add(agentId);
  let replacementId: string | undefined;
  let replacementOwner: AgentRecord | undefined;
  let sourceRetired = false;
  const assertOwnership = () => {
    if (replacesSession) assertWorkspaceCurrent();
    assertAgentRecoveryAdmission(agentId, options.recoveryAdmission);
    if (replacementOwner) {
      assertAgentRecoveryAdmission(
        replacementOwner.agent.id,
        options.recoveryAdmission,
      );
    }
    if (
      (!sourceRetired &&
        (agents.get(agentId) !== record ||
          agentDrivers.get(agentId) !== driver ||
          !isDeepStrictEqual(record.agent.config, sourceConfig))) ||
      (replacementOwner &&
        (agents.get(replacementOwner.agent.id) !== replacementOwner ||
          agentDrivers.get(replacementOwner.agent.id) !== driver))
    ) {
      throw new AgentError(
        "AGENT_RECOVERY_CONFLICT",
        "Agent ownership changed during recovery; no further lifecycle action was attempted",
      );
    }
  };
  const reportProgress = async (phase: AgentRecoveryPhase) => {
    assertOwnership();
    await options.onProgress?.({
      ...result,
      checkpointId: result.checkpointId!,
      phase,
    });
    assertOwnership();
    result.phase = phase;
  };
  try {
    if (rotationStrategy) {
      const source = await getManagedAgent(agentId);
      assertOwnership();
      assertContextIdle(source);
      assertNoContextRotationConsumer(agentId);
      const state = await driver.getState(agentId);
      assertOwnership();
      if (!isDeepStrictEqual(state.config, sourceConfig)) {
        throw new AgentError(
          "AGENT_RECOVERY_CONFLICT",
          "The source backend configuration changed before rotation",
        );
      }
      if (
        !canRestoreSnapshot &&
        Object.values(source.tokenUsage).some((value) => value !== 0)
      ) {
        throw new AgentError(
          "ROTATION_UNSUPPORTED",
          `Driver ${driver.driverType} cannot preserve accumulated usage in a fresh session`,
        );
      }
    }
    // The driver's interrupt contract must settle active work before returning.
    // In particular the SDK drains cancellation and its final usage receipts.
    // Context rotation is idle-only and must never interrupt an active request.
    if (!rotationStrategy) {
      await persistAgentPause(agentId);
      assertOwnership();
      await driver.interrupt(agentId);
    }
    const source = await getManagedAgent(agentId);
    assertOwnership();
    if (!["idle", "waiting_input"].includes(source.activityState)) {
      throw new AgentError(
        "AGENT_RECOVERY_CONFLICT",
        "The source agent did not become idle after interruption",
      );
    }

    if (!replacesSession) {
      if (action === "interrupt" && !wasPaused) {
        await releaseAgentPause(agentId, () => {
          assertWorkspaceCurrent();
          assertOwnership();
        });
      }
      return result;
    }

    const captured = await captureAgentCheckpointState(agentId, {
      requireDriverCheckpoint: canRestoreSnapshot,
    });
    assertOwnership();
    if (
      freshStart &&
      !canRestoreSnapshot &&
      Object.values(captured.tokenUsage).some((value) => value !== 0)
    ) {
      throw new AgentError(
        "ROTATION_UNSUPPORTED",
        `Driver ${driver.driverType} cannot preserve accumulated usage in a fresh session`,
      );
    }
    const checkpoint = await createCheckpoint(agentId, captured, {
      description: rotationStrategy
        ? `Before ${rotationStrategy} rotation`
        : `Before ${action} recovery`,
      tags: rotationStrategy
        ? ["rotation", rotationStrategy]
        : ["recovery", action],
    });
    result.checkpointId = checkpoint.id;
    await reportProgress("checkpoint_persisted");
    const restored = await restoreCheckpoint(checkpoint.id, { verify: true });
    if (rotationStrategy) {
      assertOwnership();
      assertNoContextRotationConsumer(agentId);
      await persistAgentPause(agentId);
      assertOwnership();
    }

    replacementId = generateAgentId();
    result.replacementAgentId = replacementId;
    activeRecoveries.add(replacementId);
    await reportProgress("replacement_reserved");
    const replacement = await spawnAgent({
      agentId: replacementId,
      workingDirectory: source.config.workingDirectory,
      ...(source.config.workspaceId !== undefined && {
        workspaceId: source.config.workspaceId,
      }),
      provider: source.config.provider,
      model: action === "downgrade_model" ? targetModel! : source.config.model,
      driver: source.driverType,
      ...(source.config.systemPrompt !== undefined && {
        systemPrompt: source.config.systemPrompt,
      }),
      ...(source.config.maxTokens !== undefined && {
        maxTokens: source.config.maxTokens,
      }),
      timeout: record.timeout,
      ...(canRestoreSnapshot && {
        initialCheckpoint: freshStart
          ? { ...restored, conversationHistory: [], toolState: {} }
          : restored,
      }),
      recoveryDriver: driver,
      recoverySource: source.config,
      startPaused: true,
      assertRecoveryCurrent: assertOwnership,
    });
    result.replacementAgentId = replacement.agentId;
    replacementOwner = agents.get(replacement.agentId);
    if (!replacementOwner) {
      throw new AgentError(
        "AGENT_RECOVERY_CONFLICT",
        "Replacement ownership was lost after checkpoint import",
      );
    }
    const ready = await getManagedAgent(replacement.agentId);
    const effective = await driver.getState(replacement.agentId);
    const withoutImportedContext = (config: AgentConfig) => {
      const {
        conversationHistory: _history,
        toolState: _tools,
        ...runtimeOptions
      } = config.providerOptions ?? {};
      return runtimeOptions;
    };
    const expectedModel =
      action === "downgrade_model" ? targetModel : source.config.model;
    if (
      getAgentDriver(ready.id) !== driver ||
      ready.config.provider !== source.config.provider ||
      ready.config.model !== expectedModel ||
      ready.config.accountId !== source.config.accountId ||
      ready.config.systemPrompt !== source.config.systemPrompt ||
      ready.config.maxTokens !== source.config.maxTokens ||
      ready.config.temperature !== source.config.temperature ||
      ready.config.workingDirectory !== source.config.workingDirectory ||
      ready.config.workspaceId !==
        (source.config.workspaceId ?? source.config.workingDirectory) ||
      !isDeepStrictEqual(effective.config, ready.config) ||
      !isDeepStrictEqual(
        withoutImportedContext(ready.config),
        withoutImportedContext(source.config),
      ) ||
      replacementOwner.timeout !== record.timeout ||
      !isDeepStrictEqual(ready.tokenUsage, captured.tokenUsage) ||
      !["idle", "waiting_input"].includes(ready.activityState)
    ) {
      throw new AgentError(
        "AGENT_RECOVERY_CONFLICT",
        "Replacement did not restore on the requested backend and model",
      );
    }
    await reportProgress("replacement_verified");

    const current = await getManagedAgent(agentId);
    const finalCapture = await captureAgentCheckpointState(agentId, {
      requireDriverCheckpoint: canRestoreSnapshot,
    });
    if (
      agents.get(agentId) !== record ||
      getAgentDriver(agentId) !== driver ||
      !["idle", "waiting_input"].includes(current.activityState) ||
      current.lastActivityAt.getTime() !== source.lastActivityAt.getTime() ||
      JSON.stringify(finalCapture) !== JSON.stringify(captured)
    ) {
      throw new AgentError(
        "AGENT_RECOVERY_CONFLICT",
        "Source activity changed while preparing recovery; both sessions were preserved",
      );
    }
    assertOwnership();
    if (rotationStrategy) assertNoContextRotationConsumer(agentId);
    await terminateAgent(agentId, true, assertOwnership);
    sourceRetired = true;
    await reportProgress("source_retired");
    if (rotationStrategy && wasPaused) {
      result.replacementPaused = true;
      return result;
    }
    await releaseAgentPause(replacement.agentId, assertOwnership);
    // activeRecoveries still closes prompt admission while this final receipt
    // settles, including after the durable ready status was written.
    await reportProgress("replacement_activated");
    resolveManagedAgentIncident(record, "recovered");
    return result;
  } catch (error) {
    if (
      !replacementOwner &&
      replacementId &&
      ((error instanceof CheckpointError &&
        error.details?.["newAgentId"] === replacementId) ||
        (error instanceof AgentSpawnCleanupError &&
          error.agentId === replacementId))
    ) {
      // Only a positive startup cleanup receipt proves we own a surviving
      // partial spawn. A reserved ID or duplicate-ID error is not ownership.
      replacementOwner = agents.get(replacementId);
    }
    if (
      replacementOwner &&
      agents.get(replacementOwner.agent.id) === replacementOwner &&
      agentDrivers.get(replacementOwner.agent.id) === driver
    ) {
      try {
        await persistAgentPause(replacementOwner.agent.id);
      } catch (pauseError) {
        getLogger().error(
          { agentId: replacementOwner.agent.id, error: pauseError },
          "Replacement admission is closed but durable pause could not be saved",
        );
      }
    }
    throw new AgentRecoveryError(
      error instanceof AgentError ? error.code : "AGENT_RECOVERY_FAILED",
      `Recovery ${action} failed: ${error instanceof Error ? error.message : String(error)}`,
      result,
    );
  } finally {
    activeRecoveries.delete(agentId);
    if (replacementId) activeRecoveries.delete(replacementId);
  }
}

/**
 * Interrupt an agent.
 */
export async function interruptAgent(
  agentId: string,
  signal: string = "SIGINT",
): Promise<{
  agentId: string;
  signal: string;
  sentAt: string;
  previousState: string;
}> {
  const log = getLogger();
  const record = agents.get(agentId);

  if (!record) {
    throw new AgentError("AGENT_NOT_FOUND", `Agent ${agentId} not found`);
  }

  const previousState = record.agent.activityState;
  try {
    if (signal === "SIGCONT") {
      await resumeAgent(agentId);
    } else {
      await recoverAgent(agentId, signal === "SIGTSTP" ? "pause" : "interrupt");
    }

    log.info({ agentId, signal }, "Agent interrupted");

    return {
      agentId,
      signal,
      sentAt: new Date().toISOString(),
      previousState,
    };
  } catch (error) {
    log.error({ error, agentId }, "Failed to interrupt agent");
    if (error instanceof AgentError) throw error;
    throw new AgentError(
      "DRIVER_COMMUNICATION_ERROR",
      `Failed to interrupt: ${error}`,
    );
  }
}

/**
 * Custom error class for agent operations.
 */
export class AgentError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = "AgentError";
  }
}

/** An owned startup session remains live and must be reconciled before retrying. */
export class AgentSpawnCleanupError extends AgentError {
  constructor(public readonly agentId: string) {
    super(
      "AGENT_SPAWN_CLEANUP_FAILED",
      "Agent startup failed and cleanup could not be confirmed. Review and stop the retained agent before retrying.",
    );
    this.name = "AgentSpawnCleanupError";
  }
}

/** Account admission failed before driver.spawn was invoked for this attempt.
 * Health probes and metadata updates may have occurred, but no task was sent.
 * This receipt must never be inferred from an ordinary account error's code. */
export class AgentSpawnPreflightError extends AccountOperationError {
  public override name = "AgentSpawnPreflightError";
}

export class AgentRecoveryError extends AgentError {
  constructor(
    code: string,
    message: string,
    public readonly recoveryResult: AgentRecoveryResult,
  ) {
    super(code, message);
    this.name = "AgentRecoveryError";
  }
}

export class ManagedHandoffDeliveryError extends AgentError {
  constructor(
    code: string,
    message: string,
    public readonly deliveryReceipt: HandoffDeliveryReceipt,
  ) {
    super(code, message);
    this.name = "ManagedHandoffDeliveryError";
  }
}

export class AgentContextMaintenanceError extends AgentError {
  constructor(
    code: string,
    message: string,
    public readonly contextMaintenanceResult: Partial<AgentContextMaintenanceResult> & {
      uncertain?: boolean;
    },
  ) {
    super(code, message);
    this.name = "AgentContextMaintenanceError";
  }
}

// =============================================================================
// Health Monitoring
// =============================================================================

/**
 * Get health status for a specific agent.
 * Combines local state assessment with provider usage tracking.
 */
export function getAgentHealthStatus(agentId: string) {
  const record = agents.get(agentId);
  if (!record) {
    throw new AgentError("AGENT_NOT_FOUND", `Agent ${agentId} not found`);
  }

  return getAgentHealth(agentId, record.agent.driverType);
}

/**
 * Check if it's safe to restart an agent.
 * Returns false if the agent is actively working.
 */
export function checkSafeToRestart(agentId: string) {
  const record = agents.get(agentId);
  if (!record) {
    throw new AgentError("AGENT_NOT_FOUND", `Agent ${agentId} not found`);
  }

  return isSafeToRestart(agentId, record.agent.driverType);
}

/**
 * Get fleet-wide health summary.
 */
export function getFleetHealth() {
  const agentIds = Array.from(agents.keys());

  // First, refresh health for all agents
  for (const agentId of agentIds) {
    const record = agents.get(agentId);
    if (record) {
      getAgentHealth(agentId, record.agent.driverType);
    }
  }

  return getFleetHealthSummary(agentIds);
}

/**
 * Recover only sessions that an instantiated backend actually owns. Selecting a
 * healthy default driver cannot recover an existing session, and a provider
 * outage must not prevent the gateway and its recovery APIs from starting.
 * Unreachable sessions are recorded as failed, not as successful terminations.
 */
export async function initializeAgentService(): Promise<void> {
  const log = getLogger();
  await reconcileAgentUsage().catch((error) => {
    log.error(
      { error },
      "Pending usage requires accounting recovery before new work",
    );
  });

  const activeAgents = await db
    .select()
    .from(agentsTable)
    .where(notInArray(agentsTable.status, ["terminated", "failed"]));

  if (activeAgents.length === 0) {
    log.info("No active agents found in database to restore");
    return;
  }

  const drivers = getDriverRegistry().getInstances();

  log.info(
    { count: activeAgents.length },
    "Attempting to restore active agents from database",
  );

  let restored = 0;
  let failed = 0;

  for (const row of activeAgents) {
    // A service reload must not replace a live monitor or reset its counters.
    if (agents.has(row.id)) continue;
    // No await may separate this ownership check and the scoped repair: an
    // existing live turn must never be detached by another initialization.
    detachManagedHistoryObservations(row.id, "gateway_recovery");
    let recoveryOwner: AgentRecord | undefined;

    try {
      const candidates = await Promise.allSettled(
        drivers.map(async (driver) => ({
          driver,
          state: await driver.getState(row.id),
        })),
      );
      const owners = candidates.flatMap((candidate) =>
        candidate.status === "fulfilled" ? [candidate.value] : [],
      );
      // Driver probes yield; a concurrent initializer may have claimed it.
      if (agents.has(row.id)) continue;
      if (owners.length !== 1) {
        throw new Error(
          owners.length === 0
            ? "No running backend owns this saved session; restore a checkpoint or start a new agent"
            : "Multiple backends claim this saved session; resolve ownership before recovery",
        );
      }
      const owner = owners[0]!;
      const drv = owner.driver;
      const state = owner.state;
      if (state.id !== row.id || state.config.id !== row.id) {
        throw new Error("Backend returned a different session during recovery");
      }
      const recoveryBlocked = Boolean(getAgentRecoveryAdmissionBlocker(row.id));
      if (recoveryBlocked) {
        // A crash after ready was persisted but before the recovery outcome
        // must not reopen this source or replacement for ordinary work.
        sqlite
          .query(
            "UPDATE agents SET status = 'paused', updated_at = ? WHERE id = ?",
          )
          .run(Math.floor(Date.now() / 1000), row.id);
      }

      // Preserve the owner's provider, workspace, instructions, and restored
      // context instead of reconstructing a Claude config from a model label.
      const savedInventory = readAgentInventory(row.id);
      const record: AgentRecord = {
        agent: {
          id: row.id,
          driverId: drv.driverId,
          driverType: drv.driverType,
          activityState: state.activityState,
          lastActivityAt: state.lastActivityAt,
          tokenUsage: state.tokenUsage,
          contextHealth: state.contextHealth,
          config: state.config,
          startedAt: state.startedAt,
        },
        runtimeId: savedInventory?.runtimeId ?? crypto.randomUUID(),
        createdAt: row.createdAt,
        timeout: savedInventory?.config.timeout ?? 3600000,
        messagesReceived: savedInventory?.stats.messagesReceived ?? 0,
        messagesSent: savedInventory?.stats.messagesSent ?? 0,
        toolCalls: savedInventory?.stats.toolCalls ?? 0,
        ...(savedInventory?.recoveryCheckpointId && {
          recoveryCheckpointId: savedInventory.recoveryCheckpointId,
        }),
      };

      recoveryOwner = record;
      retainManagedAgentIncidentRuntime(record);
      // The backend already owns a live session. Optional display metadata
      // must not make us abandon that owner when storage is unavailable.
      saveAgentInventory(record);
      agents.set(row.id, record);
      agentDrivers.set(row.id, drv);
      if (row.status === "paused" || recoveryBlocked) pausedAgents.add(row.id);

      // Subscribe BEFORE hydrating state to prevent TOCTOU race.
      // Once hydrated to READY, a concurrent terminateAgent could remove
      // the agent from the driver before subscribe runs.
      startAgentMonitor(row.id, drv);

      let lifecycleState = LifecycleState.READY;
      if (row.status === "paused" || recoveryBlocked) {
        lifecycleState = LifecycleState.PAUSED;
      } else if (row.status === "terminating") {
        lifecycleState = LifecycleState.TERMINATING;
      } else if (
        ["working", "thinking", "tool_calling"].includes(state.activityState)
      ) {
        lifecycleState = LifecycleState.EXECUTING;
      } else if (state.activityState === "error") {
        lifecycleState = LifecycleState.FAILED;
      } else if (state.activityState === "stalled") {
        lifecycleState = LifecycleState.PAUSED;
      }

      hydrateAgentState(row.id, lifecycleState);
      if (state.activityState === "error")
        recordManagedAgentIncident(record, "failed");
      else if (state.activityState === "stalled")
        recordManagedAgentIncident(record, "stalled");
      else if (lifecycleState === LifecycleState.READY)
        resolveManagedAgentIncident(record, "recovered", "stalled");

      // Initialize auto-checkpointing
      configureAgentAutoCheckpoints(row.id);

      restored++;
    } catch (err) {
      const currentOwner = agents.get(row.id);
      if (currentOwner && currentOwner !== recoveryOwner) continue;
      log.warn(
        { agentId: row.id, error: String(err) },
        "Saved agent could not be recovered; recording recovery failure",
      );

      // Failed recovery is not evidence that an external process terminated.
      // Keep checkpoints/history intact for an explicit operator recovery.
      activeMonitors.get(row.id)?.abort();
      stopUsageObserver(row.id);
      activeMonitors.delete(row.id);
      removeAutoCheckpointService(row.id);
      stopAgentHistory(row.id, agents.get(row.id), "recovery_failed");
      agents.delete(row.id);
      agentDrivers.delete(row.id);
      pausedAgents.delete(row.id);
      await db
        .update(agentsTable)
        .set({ status: "failed", updatedAt: new Date() })
        .where(eq(agentsTable.id, row.id));
      // The database update yielded; another initializer may now own this ID.
      // Never let a stale recovery attempt hydrate or supersede that runtime.
      if (agents.has(row.id)) continue;
      hydrateAgentState(row.id, LifecycleState.FAILED);
      const saved = readAgentInventory(row.id);
      const runtimeId = saved?.runtimeId ?? crypto.randomUUID();
      try {
        beginAgentIncidentRuntime(row.id, runtimeId);
        recordAgentIncident(row.id, runtimeId, "failed", {
          ...(saved?.recoveryCheckpointId && {
            recoveryCheckpointId: saved.recoveryCheckpointId,
          }),
        });
      } catch {
        log.error(
          { agentId: row.id },
          "Failed to persist saved-agent recovery attention episode",
        );
      }
      recordAgentErrorEvent(row.id, "recovery_failed");

      failed++;
    }
  }

  log.info({ restored, failed }, "Agent service initialization complete");
}

// ============================================================================
// Test Helpers
// ============================================================================

export function _clearAgentsForTest(): void {
  for (const record of agents.values()) {
    stopAgentHistory(record.agent.id, record, "agent_service_cleared");
  }
  for (const [agentId, { owner }] of historyObservers) {
    stopAgentHistory(agentId, owner, "agent_service_cleared");
  }
  for (const agentId of usageObservers.keys()) stopUsageObserver(agentId);
  for (const controller of activeMonitors.values()) {
    controller.abort();
  }
  activeMonitors.clear();
  monitorTasks.clear();
  for (const agentId of agents.keys()) {
    removeAutoCheckpointService(agentId);
  }
  agents.clear();
  agentDrivers.clear();
  pausedAgents.clear();
  activeRecoveries.clear();
  activeContextCompactions.clear();
  preparedContexts.clear();
}

export function _registerAgentForTest(input: {
  id: string;
  createdAt: Date;
  lastActivityAt?: Date;
  activityState?: ActivityState;
  driverType?: AgentDriverType;
  driverId?: string;
  driver?: AgentDriver;
  provider?: ModelProvider;
  model?: string;
  workingDirectory?: string;
  name?: string;
}): void {
  const createdAt = input.createdAt;

  const record: AgentRecord = {
    runtimeId: crypto.randomUUID(),
    agent: {
      id: input.id,
      driverId: input.driver?.driverId ?? input.driverId ?? "test-driver",
      driverType: input.driver?.driverType ?? input.driverType ?? "mock",
      activityState: input.activityState ?? "idle",
      tokenUsage: {
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
      },
      contextHealth: "healthy",
      config: {
        id: input.id,
        ...(input.name && { name: input.name }),
        provider: input.provider ?? "claude",
        model: input.model ?? "test-model",
        workingDirectory: input.workingDirectory ?? "/tmp",
      } satisfies AgentConfig,
      startedAt: createdAt,
      lastActivityAt: input.lastActivityAt ?? createdAt,
    } satisfies Agent,
    createdAt,
    timeout: 3600000,
    messagesReceived: 0,
    messagesSent: 0,
    toolCalls: 0,
  };

  agents.set(input.id, record);
  if (input.driver) agentDrivers.set(input.id, input.driver);
}
