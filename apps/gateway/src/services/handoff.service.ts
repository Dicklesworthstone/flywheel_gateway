/**
 * Handoff Service - Core orchestration for agent-to-agent work transfer.
 *
 * Implements the Session Handoff Protocol with:
 * - State machine for handoff phases
 * - Context packaging and transfer
 * - Resource handover (reservations, checkpoints, messages)
 * - Agent Mail notifications
 * - Full audit trail
 */

import { hostname } from "node:os";
import type {
  CompleteHandoffResult,
  HandoffContext,
  HandoffDeliveryReceipt,
  HandoffPhase,
  HandoffPreferences,
  HandoffReason,
  HandoffRecord,
  HandoffStats,
  HandoffUrgency,
  InitiateHandoffResult,
  ResourceManifest,
  RespondHandoffResult,
} from "@flywheel/shared/types";
import { sqlite } from "../db";
import { getCorrelationId, getLogger } from "../middleware/correlation";
import type { Channel } from "../ws/channels";
import { getHub } from "../ws/hub";
import type { MessageType } from "../ws/messages";
import {
  AgentError,
  ManagedHandoffDeliveryError,
  withManagedHandoff,
} from "./agent";
import {
  rollbackTransfer,
  transferResources,
} from "./handoff-transfer.service";
import { logger } from "./logger";

// ============================================================================
// Constants
// ============================================================================

/** Default handoff timeout in milliseconds (5 minutes) */
const DEFAULT_TIMEOUT_MS = 300_000;

/** Maximum handoff timeout in milliseconds (30 minutes) */
const MAX_TIMEOUT_MS = 1_800_000;

/** Cleanup interval for expired handoffs (1 minute) */
const CLEANUP_INTERVAL_MS = 60_000;

/** Retention period for completed handoffs before removal (1 hour) */
const COMPLETED_RETENTION_MS = 3_600_000;

/** Maximum pending handoffs per agent */
const MAX_PENDING_PER_AGENT = 5;

/** Maximum total handoffs in memory (prevents unbounded growth) */
const MAX_TOTAL_HANDOFFS = 10_000;

// ============================================================================
// Storage
// ============================================================================

/** In-memory storage for active handoffs */
const handoffStore: Map<string, HandoffRecord> = new Map();

/** Index: source agent ID -> handoff IDs */
const sourceAgentIndex: Map<string, Set<string>> = new Map();

/** Index: target agent ID -> handoff IDs */
const targetAgentIndex: Map<string, Set<string>> = new Map();

interface HandoffOwner {
  id: string;
  pid: number;
  hostname: string;
}

const executor: HandoffOwner = {
  id: crypto.randomUUID(),
  pid: process.pid,
  hostname: hostname(),
};
const handoffOwners = new Map<string, HandoffOwner>();
const handoffRevisions = new Map<string, number>();
let handoffStorageReady = false;
let handoffsHydrated = false;

interface HandoffRow {
  id: string;
  record_json: string;
  revision: number;
  owner_id: string | null;
  owner_pid: number | null;
  owner_hostname: string | null;
}

/** Cleanup interval handle */
let cleanupInterval: Timer | null = null;

/** Statistics tracking */
const stats = {
  totalHandoffs: 0,
  completedHandoffs: 0,
  failedHandoffs: 0,
  cancelledHandoffs: 0,
  totalTransferTimeMs: 0,
  byReason: {} as Record<HandoffReason, number>,
  byUrgency: {} as Record<HandoffUrgency, number>,
};

// ============================================================================
// Valid Transitions (reimplemented to avoid import issues)
// ============================================================================

const VALID_TRANSITIONS: Record<HandoffPhase, HandoffPhase[]> = {
  initiate: ["pending", "cancelled"],
  pending: ["transfer", "rejected", "cancelled"],
  transfer: ["complete", "failed", "cancelled"],
  complete: [],
  rejected: ["cancelled"],
  failed: ["cancelled"],
  cancelled: [],
};

function decodeHandoff(row: HandoffRow): HandoffRecord {
  const record = JSON.parse(row.record_json) as HandoffRecord;
  if (
    !record.request ||
    !VALID_TRANSITIONS[record.phase] ||
    record.id !== row.id
  ) {
    throw new Error(`Invalid saved handoff ${row.id}`);
  }
  record.createdAt = new Date(record.createdAt);
  record.updatedAt = new Date(record.updatedAt);
  if (record.completedAt) record.completedAt = new Date(record.completedAt);
  record.request.createdAt = new Date(record.request.createdAt);
  record.request.expiresAt = new Date(record.request.expiresAt);
  record.request.context.startedAt = new Date(record.request.context.startedAt);
  for (const decision of record.request.context.decisionsMade) {
    decision.timestamp = new Date(decision.timestamp);
  }
  for (const item of record.request.resourceManifest.fileReservations) {
    item.expiresAt = new Date(item.expiresAt);
  }
  for (const item of record.request.resourceManifest.checkpoints) {
    item.createdAt = new Date(item.createdAt);
  }
  for (const entry of record.auditTrail)
    entry.timestamp = new Date(entry.timestamp);
  const acknowledgment = record.acknowledgment;
  if (acknowledgment?.acceptedAt)
    acknowledgment.acceptedAt = new Date(acknowledgment.acceptedAt);
  if (acknowledgment?.rejectedAt)
    acknowledgment.rejectedAt = new Date(acknowledgment.rejectedAt);
  if (acknowledgment?.estimatedResumeTime)
    acknowledgment.estimatedResumeTime = new Date(
      acknowledgment.estimatedResumeTime,
    );
  if (record.transferProgress) {
    record.transferProgress.startedAt = new Date(
      record.transferProgress.startedAt,
    );
    if (record.transferProgress.estimatedCompletionAt) {
      record.transferProgress.estimatedCompletionAt = new Date(
        record.transferProgress.estimatedCompletionAt,
      );
    }
  }
  if (record.error) record.error.occurredAt = new Date(record.error.occurredAt);
  return record;
}

function ownerHasExited(owner: HandoffOwner | undefined): boolean {
  if (!owner) return true;
  if (owner.hostname !== executor.hostname) return false;
  if (owner.pid === executor.pid) return owner.id !== executor.id;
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

function cacheHandoff(row: HandoffRow): HandoffRecord {
  const record = decodeHandoff(row);
  handoffStore.set(record.id, record);
  handoffRevisions.set(record.id, row.revision);
  if (row.owner_id && row.owner_pid && row.owner_hostname) {
    handoffOwners.set(record.id, {
      id: row.owner_id,
      pid: row.owner_pid,
      hostname: row.owner_hostname,
    });
  } else handoffOwners.delete(record.id);
  return record;
}

/** Every state change is compare-and-swap; a stale gateway cannot overwrite cancellation. */
function persistHandoff(record: HandoffRecord): void {
  if (handoffStore.has(record.id) && handoffStore.get(record.id) !== record) {
    throw new AgentError(
      "HANDOFF_STATE_CONFLICT",
      "The handoff changed while its operation was in progress",
    );
  }
  const revision = handoffRevisions.get(record.id);
  const owner = handoffOwners.get(record.id);
  const values = [
    record.phase,
    record.request.sourceAgentId,
    record.acknowledgment?.receivingAgentId ?? record.request.targetAgentId,
    record.request.projectId,
    JSON.stringify(record),
    owner?.id ?? null,
    owner?.pid ?? null,
    owner?.hostname ?? null,
    record.createdAt.getTime(),
    record.updatedAt.getTime(),
  ];
  if (revision === undefined) {
    sqlite
      .query(`INSERT INTO handoff_records
      (phase, source_agent_id, target_agent_id, project_id, record_json,
       owner_id, owner_pid, owner_hostname, created_at, updated_at, id, revision)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`)
      .run(...values, record.id);
    handoffRevisions.set(record.id, 1);
    return;
  }
  // A failed write must never leave an uncommitted in-memory phase looking
  // current. The next read reloads the durable row unless this write succeeds.
  handoffRevisions.delete(record.id);
  const changed = sqlite
    .query(`UPDATE handoff_records SET phase = ?, source_agent_id = ?,
    target_agent_id = ?, project_id = ?, record_json = ?, owner_id = ?, owner_pid = ?,
    owner_hostname = ?, created_at = ?, updated_at = ?, revision = revision + 1
    WHERE id = ? AND revision = ?`)
    .run(...values, record.id, revision);
  if (changed.changes !== 1) {
    const row = sqlite
      .query("SELECT * FROM handoff_records WHERE id = ?")
      .get(record.id) as HandoffRow | null;
    if (row) cacheHandoff(row);
    throw new AgentError(
      "HANDOFF_STATE_CONFLICT",
      "The handoff changed in another gateway; reload its current state",
    );
  }
  handoffRevisions.set(record.id, revision + 1);
}

function ensureHandoffStorage(): void {
  if (!handoffStorageReady) {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS handoff_records (
      id TEXT PRIMARY KEY, phase TEXT NOT NULL, source_agent_id TEXT NOT NULL,
      target_agent_id TEXT, project_id TEXT NOT NULL, record_json TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1, owner_id TEXT, owner_pid INTEGER,
      owner_hostname TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS handoff_records_source_idx ON handoff_records(source_agent_id, phase);
    CREATE INDEX IF NOT EXISTS handoff_records_target_idx ON handoff_records(target_agent_id, phase);`);
    handoffStorageReady = true;
  }
  if (handoffsHydrated) return;
  const rows = sqlite
    .query("SELECT * FROM handoff_records")
    .all() as HandoffRow[];
  handoffsHydrated = true;
  for (const row of rows) {
    const record = cacheHandoff(row);
    if (
      record.phase === "transfer" &&
      ownerHasExited(handoffOwners.get(record.id))
    ) {
      record.phase = "failed";
      record.completedAt = new Date();
      record.error = {
        code: "HANDOFF_INTERRUPTED",
        message:
          "The gateway stopped during transfer. Review the delivery receipt, safety checkpoint and resource ownership before explicitly recovering either agent; context is never replayed automatically.",
        recoverable: false,
        occurredAt: new Date(),
      };
      addAuditEntry(record, "handoff_interrupted", {
        deliveryStatus: record.deliveryReceipt?.status ?? "not_applied",
      });
    }
    if (["initiate", "pending", "transfer"].includes(record.phase)) {
      addToIndex(sourceAgentIndex, record.request.sourceAgentId, record.id);
      const target =
        record.acknowledgment?.receivingAgentId ?? record.request.targetAgentId;
      if (target) addToIndex(targetAgentIndex, target, record.id);
    }
    stats.totalHandoffs++;
    stats.byReason[record.request.reason] =
      (stats.byReason[record.request.reason] ?? 0) + 1;
    stats.byUrgency[record.request.urgency] =
      (stats.byUrgency[record.request.urgency] ?? 0) + 1;
    if (record.phase === "complete") {
      stats.completedHandoffs++;
      stats.totalTransferTimeMs +=
        (record.completedAt?.getTime() ?? record.updatedAt.getTime()) -
        record.createdAt.getTime();
    } else if (record.phase === "failed") stats.failedHandoffs++;
    else if (record.phase === "cancelled") stats.cancelledHandoffs++;
  }
}

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Generate a unique handoff ID.
 */
function generateHandoffId(): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  const randomBytes = new Uint8Array(12);
  crypto.getRandomValues(randomBytes);
  let result = "";
  for (let i = 0; i < 12; i++) {
    const byte = randomBytes[i] ?? 0;
    result += chars.charAt(byte % chars.length);
  }
  return `hoff_${result}`;
}

/**
 * Check if a phase transition is valid.
 */
function isValidTransition(from: HandoffPhase, to: HandoffPhase): boolean {
  const validTargets = VALID_TRANSITIONS[from];
  return validTargets?.includes(to) ?? false;
}

/**
 * Publish handoff event to WebSocket.
 */
function publishHandoffEvent(
  workspaceId: string,
  eventType: MessageType,
  payload: Record<string, unknown>,
): void {
  const hub = getHub();
  const channel: Channel = { type: "workspace:handoffs", workspaceId };
  hub.publish(channel, eventType, payload, { workspaceId });
}

/**
 * Add to index. Uses get-or-create pattern that's safe
 * against async interleaving.
 */
function addToIndex(
  index: Map<string, Set<string>>,
  key: string,
  id: string,
): void {
  let set = index.get(key);
  if (!set) {
    set = new Set();
    index.set(key, set);
  }
  // Re-get to handle potential async interleaving
  // (another operation may have created the set)
  const actualSet = index.get(key) ?? set;
  actualSet.add(id);
}

/**
 * Remove from index.
 */
function removeFromIndex(
  index: Map<string, Set<string>>,
  key: string,
  id: string,
): void {
  const set = index.get(key);
  if (set) {
    set.delete(id);
    if (set.size === 0) {
      index.delete(key);
    }
  }
}

/**
 * Add audit trail entry.
 */
function addAuditEntry(
  record: HandoffRecord,
  event: string,
  details: Record<string, unknown> = {},
): void {
  record.auditTrail.push({
    timestamp: new Date(),
    event,
    details: {
      ...details,
      correlationId: getCorrelationId(),
    },
  });
  record.updatedAt = new Date();
  persistHandoff(record);
}

// ============================================================================
// Core Operations
// ============================================================================

/**
 * Initiate a handoff from source to target agent.
 */
export async function initiateHandoff(params: {
  sourceAgentId: string;
  targetAgentId: string | null;
  projectId: string;
  beadId?: string;
  reason: HandoffReason;
  urgency?: HandoffUrgency;
  context: HandoffContext;
  resourceManifest: ResourceManifest;
  preferences?: Partial<HandoffPreferences>;
}): Promise<InitiateHandoffResult> {
  ensureHandoffStorage();
  const log = getLogger().child({
    sourceAgentId: params.sourceAgentId,
    targetAgentId: params.targetAgentId,
    projectId: params.projectId,
    correlationId: getCorrelationId(),
  });

  if (params.targetAgentId === params.sourceAgentId) {
    return {
      success: false,
      error: "Source and receiving agents must be different",
    };
  }

  // Check pending limit for source agent
  const sourceHandoffs = sourceAgentIndex.get(params.sourceAgentId);
  if (sourceHandoffs && sourceHandoffs.size >= MAX_PENDING_PER_AGENT) {
    log.warn("Source agent has too many pending handoffs");
    return {
      success: false,
      error: `Maximum pending handoffs (${MAX_PENDING_PER_AGENT}) reached for source agent`,
    };
  }

  // Check global handoff store limit (prevents unbounded memory growth)
  if (handoffStore.size >= MAX_TOTAL_HANDOFFS) {
    log.error(
      { storeSize: handoffStore.size, limit: MAX_TOTAL_HANDOFFS },
      "Handoff store capacity reached",
    );
    return {
      success: false,
      error: "Handoff service is at capacity, please retry later",
    };
  }

  // Build preferences with defaults
  const preferences: HandoffPreferences = {
    requireAcknowledgment: true,
    allowPartialTransfer: params.preferences?.allowPartialTransfer ?? false,
    timeoutMs: Math.min(
      params.preferences?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      MAX_TIMEOUT_MS,
    ),
    fallbackBehavior: params.preferences?.fallbackBehavior ?? "escalate",
    priorityAgents: params.preferences?.priorityAgents ?? [],
  };

  const now = new Date();
  const expiresAt = new Date(now.getTime() + preferences.timeoutMs);
  const handoffId = generateHandoffId();

  // Create handoff record
  const record: HandoffRecord = {
    id: handoffId,
    phase: "initiate",
    request: {
      handoffId,
      sourceAgentId: params.sourceAgentId,
      targetAgentId: params.targetAgentId,
      projectId: params.projectId,
      ...(params.beadId !== undefined && { beadId: params.beadId }),
      reason: params.reason,
      urgency: params.urgency ?? "normal",
      context: params.context,
      resourceManifest: params.resourceManifest,
      preferences,
      expiresAt,
      createdAt: now,
    },
    auditTrail: [],
    createdAt: now,
    updatedAt: now,
  };

  // Add initial audit entry
  addAuditEntry(record, "handoff_initiated", {
    reason: params.reason,
    urgency: params.urgency ?? "normal",
    targetAgentId: params.targetAgentId,
    contextSize: JSON.stringify(params.context).length,
    resourceCount:
      params.resourceManifest.fileReservations.length +
      params.resourceManifest.checkpoints.length +
      params.resourceManifest.pendingMessages.length,
  });

  // Store and index
  handoffStore.set(handoffId, record);
  addToIndex(sourceAgentIndex, params.sourceAgentId, handoffId);
  if (params.targetAgentId) {
    addToIndex(targetAgentIndex, params.targetAgentId, handoffId);
  }

  // Transition to pending
  await transitionPhase(handoffId, "pending");

  // Update stats
  stats.totalHandoffs++;
  stats.byReason[params.reason] = (stats.byReason[params.reason] ?? 0) + 1;
  stats.byUrgency[params.urgency ?? "normal"] =
    (stats.byUrgency[params.urgency ?? "normal"] ?? 0) + 1;

  log.info(
    { handoffId, expiresAt: expiresAt.toISOString() },
    "Handoff initiated",
  );

  // Publish event
  publishHandoffEvent(params.projectId, "handoff.initiated", {
    handoffId,
    sourceAgentId: params.sourceAgentId,
    targetAgentId: params.targetAgentId,
    reason: params.reason,
    urgency: params.urgency ?? "normal",
    beadId: params.beadId,
    expiresAt: expiresAt.toISOString(),
    initiatedAt: now.toISOString(),
  });

  return {
    success: true,
    handoffId,
    phase: "pending",
    expiresAt,
  };
}

/**
 * Transition handoff to a new phase.
 */
function transitionPhase(
  handoffId: string,
  newPhase: HandoffPhase,
  details?: Record<string, unknown>,
): boolean {
  const record = getHandoff(handoffId);
  if (!record) {
    logger.warn({ handoffId }, "Handoff not found for transition");
    return false;
  }

  if (!isValidTransition(record.phase, newPhase)) {
    logger.warn(
      { handoffId, currentPhase: record.phase, targetPhase: newPhase },
      "Invalid handoff phase transition",
    );
    return false;
  }

  const previousPhase = record.phase;
  record.phase = newPhase;

  addAuditEntry(record, "phase_transition", {
    from: previousPhase,
    to: newPhase,
    ...details,
  });

  // Handle terminal states (rejected is semi-terminal - can only go to cancelled)
  if (
    newPhase === "complete" ||
    newPhase === "cancelled" ||
    newPhase === "failed" ||
    newPhase === "rejected"
  ) {
    record.completedAt = new Date();

    // Remove from indices to prevent memory leak
    removeFromIndex(sourceAgentIndex, record.request.sourceAgentId, handoffId);
    if (record.request.targetAgentId) {
      removeFromIndex(
        targetAgentIndex,
        record.request.targetAgentId,
        handoffId,
      );
    }
    if (record.acknowledgment?.receivingAgentId) {
      removeFromIndex(
        targetAgentIndex,
        record.acknowledgment.receivingAgentId,
        handoffId,
      );
    }

    // Update stats
    if (newPhase === "complete") {
      stats.completedHandoffs++;
      const transferTime =
        record.completedAt.getTime() - record.createdAt.getTime();
      stats.totalTransferTimeMs += transferTime;
    } else if (newPhase === "failed") {
      stats.failedHandoffs++;
    } else if (newPhase === "cancelled") {
      stats.cancelledHandoffs++;
    }
  }

  persistHandoff(record);
  // Publish event
  publishHandoffEvent(record.request.projectId, "handoff.phase_changed", {
    handoffId,
    previousPhase,
    newPhase,
    timestamp: new Date().toISOString(),
    ...details,
  });

  return true;
}

/**
 * Accept a handoff as the receiving agent.
 */
export async function acceptHandoff(params: {
  handoffId: string;
  receivingAgentId: string;
  estimatedResumeTime?: Date;
  receiverNotes?: string;
}): Promise<RespondHandoffResult> {
  const log = getLogger().child({
    handoffId: params.handoffId,
    receivingAgentId: params.receivingAgentId,
    correlationId: getCorrelationId(),
  });

  const record = getHandoff(params.handoffId);
  if (!record) {
    return {
      success: false,
      handoffId: params.handoffId,
      phase: "cancelled",
      error: "Handoff not found",
    };
  }

  // Check if still in pending phase
  if (record.phase !== "pending") {
    return {
      success: false,
      handoffId: params.handoffId,
      phase: record.phase,
      error: `Cannot accept handoff in ${record.phase} phase`,
    };
  }

  // Check if expired
  if (new Date() > record.request.expiresAt) {
    await transitionPhase(params.handoffId, "cancelled", { reason: "expired" });
    return {
      success: false,
      handoffId: params.handoffId,
      phase: "cancelled",
      error: "Handoff has expired",
    };
  }

  if (record.request.sourceAgentId === params.receivingAgentId) {
    return {
      success: false,
      handoffId: params.handoffId,
      phase: record.phase,
      error: "Source and receiving agents must be different",
    };
  }

  // Validate target agent (if specific target was requested)
  if (
    record.request.targetAgentId &&
    record.request.targetAgentId !== params.receivingAgentId
  ) {
    return {
      success: false,
      handoffId: params.handoffId,
      phase: record.phase,
      error: "Agent is not the intended target for this handoff",
    };
  }

  // Create acknowledgment
  const now = new Date();
  handoffOwners.set(record.id, { ...executor });
  record.acknowledgment = {
    handoffId: params.handoffId,
    receivingAgentId: params.receivingAgentId,
    status: "accepted",
    acceptedAt: now,
    ...(params.estimatedResumeTime !== undefined && {
      estimatedResumeTime: params.estimatedResumeTime,
    }),
    ...(params.receiverNotes !== undefined && {
      receiverNotes: params.receiverNotes,
    }),
  };

  // Persist the receiver and transfer phase in the same first write. A second
  // gateway must never observe an accepted acknowledgment still marked pending.
  const transition = transitionPhase(params.handoffId, "transfer");
  if (!transition) {
    return {
      success: false,
      handoffId: params.handoffId,
      phase: getHandoff(params.handoffId)?.phase ?? "cancelled",
      error: "The handoff changed before its receiver could be claimed",
    };
  }
  addAuditEntry(record, "handoff_accepted", {
    receivingAgentId: params.receivingAgentId,
    estimatedResumeTime: params.estimatedResumeTime?.toISOString(),
  });

  // Update target agent index if it was a broadcast
  if (!record.request.targetAgentId) {
    addToIndex(targetAgentIndex, params.receivingAgentId, params.handoffId);
  }

  await transition;

  log.info("Handoff accepted");

  // Publish event
  publishHandoffEvent(record.request.projectId, "handoff.accepted", {
    handoffId: params.handoffId,
    sourceAgentId: record.request.sourceAgentId,
    receivingAgentId: params.receivingAgentId,
    acceptedAt: now.toISOString(),
  });

  return {
    success: true,
    handoffId: params.handoffId,
    phase: "transfer",
  };
}

export interface DeliveredHandoffResult extends RespondHandoffResult {
  code?: string;
  deliveryReceipt?: HandoffDeliveryReceipt;
  rollbackFailures?: string[];
}

/** Accept, transfer owned resources, and verify live context under both agent leases. */
export async function acceptAndDeliverHandoff(
  params: Parameters<typeof acceptHandoff>[0],
): Promise<DeliveredHandoffResult> {
  let accepted: RespondHandoffResult;
  try {
    accepted = await acceptHandoff(params);
  } catch (error) {
    if (
      !(error instanceof AgentError) ||
      error.code !== "HANDOFF_STATE_CONFLICT"
    )
      throw error;
    const current = getHandoff(params.handoffId);
    return {
      success: false,
      handoffId: params.handoffId,
      phase: current?.phase ?? "cancelled",
      error: error.message,
      code: error.code,
      ...(current?.deliveryReceipt && {
        deliveryReceipt: current.deliveryReceipt,
      }),
    };
  }
  if (!accepted.success) {
    const receipt = getHandoff(params.handoffId)?.deliveryReceipt;
    return {
      ...accepted,
      code: "HANDOFF_ACCEPT_FAILED",
      ...(receipt && { deliveryReceipt: receipt }),
    };
  }
  const handoff = getHandoff(params.handoffId)!;
  const request = structuredClone(handoff.request);
  let completionCommitted = false;
  let rollbackFailures: string[] = [];
  const canProceed = () => {
    const current = getHandoff(handoff.id);
    return (
      !!current &&
      handoffOwners.get(handoff.id)?.id === executor.id &&
      current.request.sourceAgentId === request.sourceAgentId &&
      current.request.projectId === request.projectId &&
      current.acknowledgment?.receivingAgentId === params.receivingAgentId &&
      JSON.stringify(current.request.context) ===
        JSON.stringify(request.context) &&
      ((current.phase === "transfer" &&
        Date.now() < current.request.expiresAt.getTime()) ||
        (completionCommitted && current.phase === "complete"))
    );
  };
  const recordReceipt = (receipt: HandoffDeliveryReceipt) => {
    const current = getHandoff(handoff.id);
    if (!current)
      throw new AgentError(
        "HANDOFF_NOT_FOUND",
        "The handoff record is unavailable",
      );
    current.deliveryReceipt = structuredClone(receipt);
    current.updatedAt = new Date();
    persistHandoff(current);
  };
  try {
    await withManagedHandoff(
      {
        handoffId: handoff.id,
        sourceAgentId: request.sourceAgentId,
        targetAgentId: params.receivingAgentId,
        projectId: request.projectId,
        context: request.context,
        canProceed,
        onDeliveryReceipt: recordReceipt,
      },
      async (controls) => {
        try {
          controls.assertCurrent();
          const transferred = await transferResources(handoff, {
            assertCurrent: controls.assertCurrent,
            onProgress: () => {
              controls.assertCurrent();
              handoff.updatedAt = new Date();
              persistHandoff(handoff);
            },
          });
          handoff.updatedAt = new Date();
          persistHandoff(handoff);
          if (!transferred.success) {
            throw new AgentError(
              "HANDOFF_TRANSFER_FAILED",
              transferred.error ?? "Resource transfer failed",
            );
          }
          controls.assertCurrent();
          await controls.deliverContext();
          controls.assertCurrent();
          const transferredReceipts = (handoff.transferReceipts ?? []).filter(
            (item) => item.success && !item.rolledBack,
          );
          const completed = await completeHandoff({
            handoffId: handoff.id,
            transferSummary: {
              filesModified: request.context.filesModified.length,
              reservationsTransferred: transferredReceipts.filter(
                (item) => item.resourceType === "reservation",
              ).length,
              checkpointsTransferred: transferredReceipts.filter(
                (item) => item.resourceType === "checkpoint",
              ).length,
              messagesForwarded: transferredReceipts.filter(
                (item) => item.resourceType === "message",
              ).length,
            },
          });
          if (!completed.success) {
            throw new AgentError(
              "HANDOFF_COMPLETION_FAILED",
              completed.error ?? "Handoff could not complete",
            );
          }
          completionCommitted = true;
        } catch (error) {
          if (controls.deliveryReceipt.status === "not_applied") {
            try {
              rollbackFailures = await rollbackTransfer(
                handoff,
                handoff.transferReceipts ?? [],
              );
              if (handoff.transferProgress) {
                handoff.transferProgress.transferredResources = (
                  handoff.transferReceipts ?? []
                ).filter((item) => item.success && !item.rolledBack).length;
              }
              const current = getHandoff(handoff.id);
              if (current) {
                if (handoff.transferReceipts) {
                  current.transferReceipts = handoff.transferReceipts;
                }
                if (handoff.transferProgress) {
                  current.transferProgress = handoff.transferProgress;
                }
                addAuditEntry(current, "handoff_delivery_compensated", {
                  rollbackFailures,
                });
              }
              if (rollbackFailures.length > 0) controls.retainPauses();
            } catch (rollbackError) {
              controls.retainPauses();
              rollbackFailures = [
                "Resource ownership could not be fully verified after rollback",
              ];
              getLogger().error(
                { handoffId: handoff.id, rollbackError },
                "Handoff compensation requires review",
              );
            }
          } else {
            // The target may already hold the context. Returning resources and
            // resuming the source here could create two owners of the same work.
            controls.retainPauses();
          }
          throw error;
        }
      },
    );
    const current = getHandoff(handoff.id)!;
    return {
      success: true,
      handoffId: handoff.id,
      phase: current.phase,
      ...(current.deliveryReceipt && {
        deliveryReceipt: current.deliveryReceipt,
      }),
    };
  } catch (error) {
    const receipt =
      error instanceof ManagedHandoffDeliveryError
        ? error.deliveryReceipt
        : getHandoff(handoff.id)?.deliveryReceipt;
    if (receipt) recordReceipt(receipt);
    const code =
      error instanceof AgentError ? error.code : "HANDOFF_DELIVERY_FAILED";
    const message =
      error instanceof Error ? error.message : "Handoff delivery failed";
    const current = getHandoff(handoff.id)!;
    const recoverable =
      receipt?.status === "not_applied" && rollbackFailures.length === 0;
    if (current.phase === "transfer") {
      await failHandoff({
        handoffId: handoff.id,
        errorCode: code,
        errorMessage: message,
        recoverable,
      });
    } else {
      current.error = { code, message, recoverable, occurredAt: new Date() };
      addAuditEntry(current, "handoff_delivery_failed", {
        code,
        rollbackFailures,
      });
    }
    return {
      success: false,
      handoffId: handoff.id,
      phase: current.phase,
      error: message,
      code,
      ...(receipt && { deliveryReceipt: receipt }),
      ...(rollbackFailures.length > 0 && { rollbackFailures }),
    };
  }
}

/**
 * Reject a handoff as the receiving agent.
 */
export async function rejectHandoff(params: {
  handoffId: string;
  receivingAgentId: string;
  reason: string;
  suggestedAlternative?: string;
}): Promise<RespondHandoffResult> {
  const log = getLogger().child({
    handoffId: params.handoffId,
    receivingAgentId: params.receivingAgentId,
    correlationId: getCorrelationId(),
  });

  const record = getHandoff(params.handoffId);
  if (!record) {
    return {
      success: false,
      handoffId: params.handoffId,
      phase: "cancelled",
      error: "Handoff not found",
    };
  }

  if (record.phase !== "pending") {
    return {
      success: false,
      handoffId: params.handoffId,
      phase: record.phase,
      error: `Cannot reject handoff in ${record.phase} phase`,
    };
  }

  // Create rejection acknowledgment
  const now = new Date();
  record.acknowledgment = {
    handoffId: params.handoffId,
    receivingAgentId: params.receivingAgentId,
    status: "rejected",
    rejectedAt: now,
    rejectionReason: params.reason,
    ...(params.suggestedAlternative !== undefined && {
      suggestedAlternative: params.suggestedAlternative,
    }),
  };

  addAuditEntry(record, "handoff_rejected", {
    receivingAgentId: params.receivingAgentId,
    reason: params.reason,
    suggestedAlternative: params.suggestedAlternative,
  });

  // Transition to rejected
  await transitionPhase(params.handoffId, "rejected", {
    reason: params.reason,
  });

  log.info({ reason: params.reason }, "Handoff rejected");

  // Publish event
  publishHandoffEvent(record.request.projectId, "handoff.rejected", {
    handoffId: params.handoffId,
    sourceAgentId: record.request.sourceAgentId,
    receivingAgentId: params.receivingAgentId,
    reason: params.reason,
    suggestedAlternative: params.suggestedAlternative,
    rejectedAt: now.toISOString(),
  });

  // Handle fallback behavior
  await handleFallback(record);

  return {
    success: true,
    handoffId: params.handoffId,
    phase: "rejected",
  };
}

/**
 * Handle fallback behavior after rejection or failure.
 */
async function handleFallback(record: HandoffRecord): Promise<void> {
  const fallback = record.request.preferences.fallbackBehavior;

  addAuditEntry(record, "fallback_triggered", { behavior: fallback });

  switch (fallback) {
    case "broadcast":
      // Re-initiate as broadcast (implementation would create new handoff)
      logger.info(
        { handoffId: record.id },
        "Fallback: would broadcast to available agents",
      );
      break;

    case "retry":
      // Retry same target
      logger.info(
        { handoffId: record.id },
        "Fallback: would retry same target",
      );
      break;

    case "escalate":
      // Notify user
      publishHandoffEvent(record.request.projectId, "handoff.escalated", {
        handoffId: record.id,
        reason: "fallback_escalation",
        sourceAgentId: record.request.sourceAgentId,
        originalTarget: record.request.targetAgentId,
        escalatedAt: new Date().toISOString(),
      });
      break;

    case "abort":
      // Just cancel
      await transitionPhase(record.id, "cancelled", {
        reason: "abort_fallback",
      });
      break;
  }
}

/**
 * Cancel a handoff.
 */
export async function cancelHandoff(params: {
  handoffId: string;
  agentId: string;
  reason?: string;
}): Promise<RespondHandoffResult> {
  const log = getLogger().child({
    handoffId: params.handoffId,
    agentId: params.agentId,
    correlationId: getCorrelationId(),
  });

  const record = getHandoff(params.handoffId);
  if (!record) {
    return {
      success: false,
      handoffId: params.handoffId,
      phase: "cancelled",
      error: "Handoff not found",
    };
  }

  // Only source agent can cancel
  if (record.request.sourceAgentId !== params.agentId) {
    return {
      success: false,
      handoffId: params.handoffId,
      phase: record.phase,
      error: "Only source agent can cancel handoff",
    };
  }

  // Check if already in terminal state
  if (record.phase === "complete" || record.phase === "cancelled") {
    return {
      success: false,
      handoffId: params.handoffId,
      phase: record.phase,
      error: `Cannot cancel handoff in ${record.phase} phase`,
    };
  }

  addAuditEntry(record, "handoff_cancelled", {
    cancelledBy: params.agentId,
    reason: params.reason,
  });

  await transitionPhase(params.handoffId, "cancelled", {
    reason: params.reason,
  });

  log.info({ reason: params.reason }, "Handoff cancelled");

  // Publish event
  publishHandoffEvent(record.request.projectId, "handoff.cancelled", {
    handoffId: params.handoffId,
    cancelledBy: params.agentId,
    reason: params.reason,
    cancelledAt: new Date().toISOString(),
  });

  return {
    success: true,
    handoffId: params.handoffId,
    phase: "cancelled",
  };
}

/**
 * Complete a handoff after successful resource transfer.
 */
export async function completeHandoff(params: {
  handoffId: string;
  transferSummary: {
    filesModified: number;
    reservationsTransferred: number;
    checkpointsTransferred: number;
    messagesForwarded: number;
  };
}): Promise<CompleteHandoffResult> {
  const log = getLogger().child({
    handoffId: params.handoffId,
    correlationId: getCorrelationId(),
  });

  const record = getHandoff(params.handoffId);
  if (!record) {
    return {
      success: false,
      handoffId: params.handoffId,
      newOwnerAgentId: "",
      transferSummary: params.transferSummary,
      error: "Handoff not found",
    };
  }

  if (record.phase !== "transfer") {
    return {
      success: false,
      handoffId: params.handoffId,
      newOwnerAgentId: record.acknowledgment?.receivingAgentId ?? "",
      transferSummary: params.transferSummary,
      error: `Cannot complete handoff in ${record.phase} phase`,
    };
  }

  const receivingAgentId = record.acknowledgment?.receivingAgentId;
  if (!receivingAgentId) {
    return {
      success: false,
      handoffId: params.handoffId,
      newOwnerAgentId: "",
      transferSummary: params.transferSummary,
      error: "No receiving agent acknowledgment",
    };
  }

  const receipt = record.deliveryReceipt;
  if (
    !receipt ||
    receipt.status !== "verified" ||
    receipt.handoffId !== record.id ||
    receipt.sourceAgentId !== record.request.sourceAgentId ||
    receipt.targetAgentId !== receivingAgentId ||
    !receipt.safetyCheckpointId ||
    !receipt.deliveredAt ||
    !/^[a-f0-9]{64}$/.test(receipt.contextDigest)
  ) {
    return {
      success: false,
      handoffId: params.handoffId,
      newOwnerAgentId: receivingAgentId,
      transferSummary: params.transferSummary,
      error: "Handoff completion requires a verified context delivery receipt",
    };
  }
  if (Date.now() >= record.request.expiresAt.getTime()) {
    return {
      success: false,
      handoffId: params.handoffId,
      newOwnerAgentId: receivingAgentId,
      transferSummary: params.transferSummary,
      error: "Handoff expired before completion",
    };
  }

  // Update acknowledgment with receipt
  if (record.acknowledgment) {
    record.acknowledgment.contextReceived = {
      filesModified: params.transferSummary.filesModified,
      decisionsReceived: record.request.context.decisionsMade.length,
      resourcesTransferred:
        params.transferSummary.reservationsTransferred +
        params.transferSummary.checkpointsTransferred +
        params.transferSummary.messagesForwarded,
    };
  }

  if (!transitionPhase(params.handoffId, "complete")) {
    return {
      success: false,
      handoffId: params.handoffId,
      newOwnerAgentId: receivingAgentId,
      transferSummary: params.transferSummary,
      error: "The handoff changed before completion could be committed",
    };
  }
  addAuditEntry(record, "handoff_completed", {
    newOwnerAgentId: receivingAgentId,
    transferSummary: params.transferSummary,
  });

  log.info(
    { receivingAgentId, transferSummary: params.transferSummary },
    "Handoff completed",
  );

  // Publish event
  publishHandoffEvent(record.request.projectId, "handoff.completed", {
    handoffId: params.handoffId,
    sourceAgentId: record.request.sourceAgentId,
    receivingAgentId,
    transferSummary: params.transferSummary,
    completedAt: new Date().toISOString(),
    durationMs: record.completedAt
      ? record.completedAt.getTime() - record.createdAt.getTime()
      : 0,
  });

  return {
    success: true,
    handoffId: params.handoffId,
    newOwnerAgentId: receivingAgentId,
    transferSummary: params.transferSummary,
  };
}

/**
 * Mark a handoff as failed.
 */
export async function failHandoff(params: {
  handoffId: string;
  errorCode: string;
  errorMessage: string;
  recoverable: boolean;
}): Promise<RespondHandoffResult> {
  const log = getLogger().child({
    handoffId: params.handoffId,
    correlationId: getCorrelationId(),
  });

  const record = getHandoff(params.handoffId);
  if (!record) {
    return {
      success: false,
      handoffId: params.handoffId,
      phase: "cancelled",
      error: "Handoff not found",
    };
  }

  record.error = {
    code: params.errorCode,
    message: params.errorMessage,
    recoverable: params.recoverable,
    occurredAt: new Date(),
  };

  addAuditEntry(record, "handoff_failed", {
    errorCode: params.errorCode,
    errorMessage: params.errorMessage,
    recoverable: params.recoverable,
  });

  await transitionPhase(params.handoffId, "failed", {
    errorCode: params.errorCode,
  });

  log.error(
    { errorCode: params.errorCode, errorMessage: params.errorMessage },
    "Handoff failed",
  );

  // Publish event
  publishHandoffEvent(record.request.projectId, "handoff.failed", {
    handoffId: params.handoffId,
    sourceAgentId: record.request.sourceAgentId,
    errorCode: params.errorCode,
    errorMessage: params.errorMessage,
    recoverable: params.recoverable,
    failedAt: new Date().toISOString(),
  });

  // Handle fallback
  await handleFallback(record);

  return {
    success: true,
    handoffId: params.handoffId,
    phase: "failed",
  };
}

// ============================================================================
// Query Operations
// ============================================================================

/**
 * Get a handoff by ID.
 */
export function getHandoff(handoffId: string): HandoffRecord | null {
  ensureHandoffStorage();
  const row = sqlite
    .query("SELECT * FROM handoff_records WHERE id = ?")
    .get(handoffId) as HandoffRow | null;
  if (!row) return null;
  if (
    handoffRevisions.get(handoffId) !== row.revision ||
    !handoffStore.has(handoffId)
  ) {
    return cacheHandoff(row);
  }
  return handoffStore.get(handoffId) ?? null;
}

/**
 * List handoffs for a source agent.
 */
export function listHandoffsForSource(
  sourceAgentId: string,
  options?: { phase?: HandoffPhase; limit?: number },
): HandoffRecord[] {
  ensureHandoffStorage();
  const handoffIds = (
    sqlite
      .query("SELECT id FROM handoff_records WHERE source_agent_id = ?")
      .all(sourceAgentId) as Array<{ id: string }>
  ).map((row) => row.id);
  let results: HandoffRecord[] = [];

  for (const id of handoffIds) {
    const record = getHandoff(id);
    if (record) {
      if (!options?.phase || record.phase === options.phase) {
        results.push(record);
      }
    }
  }

  // Sort by created date (newest first)
  results.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

  // Apply limit
  if (options?.limit) {
    results = results.slice(0, options.limit);
  }

  return results;
}

/**
 * List handoffs targeting an agent.
 */
export function listHandoffsForTarget(
  targetAgentId: string,
  options?: { phase?: HandoffPhase; limit?: number },
): HandoffRecord[] {
  ensureHandoffStorage();
  const handoffIds = (
    sqlite
      .query("SELECT id FROM handoff_records WHERE target_agent_id = ?")
      .all(targetAgentId) as Array<{ id: string }>
  ).map((row) => row.id);
  let results: HandoffRecord[] = [];

  for (const id of handoffIds) {
    const record = getHandoff(id);
    if (record) {
      if (!options?.phase || record.phase === options.phase) {
        results.push(record);
      }
    }
  }

  results.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

  if (options?.limit) {
    results = results.slice(0, options.limit);
  }

  return results;
}

/**
 * List pending handoffs available for any agent to accept.
 */
export function listBroadcastHandoffs(projectId: string): HandoffRecord[] {
  ensureHandoffStorage();
  const results: HandoffRecord[] = [];

  const ids = sqlite
    .query(`SELECT id FROM handoff_records
    WHERE project_id = ? AND phase = 'pending' AND target_agent_id IS NULL
    ORDER BY created_at, id`)
    .all(projectId) as Array<{ id: string }>;
  for (const { id } of ids) {
    const record = getHandoff(id);
    if (
      record &&
      record.request.projectId === projectId &&
      record.request.targetAgentId === null &&
      record.phase === "pending"
    ) {
      results.push(record);
    }
  }

  results.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  return results;
}

/**
 * Get handoff statistics.
 */
export function getHandoffStats(): HandoffStats {
  ensureHandoffStorage();
  const completedCount = stats.completedHandoffs || 1; // Avoid division by zero
  return {
    totalHandoffs: stats.totalHandoffs,
    completedHandoffs: stats.completedHandoffs,
    failedHandoffs: stats.failedHandoffs,
    cancelledHandoffs: stats.cancelledHandoffs,
    averageTransferTimeMs: stats.totalTransferTimeMs / completedCount,
    byReason: { ...stats.byReason },
    byUrgency: { ...stats.byUrgency },
  };
}

// ============================================================================
// Background Cleanup
// ============================================================================

/**
 * Clean up expired handoffs and remove old terminal handoffs.
 */
async function cleanupExpiredHandoffs(): Promise<number> {
  ensureHandoffStorage();
  const now = new Date();
  let expiredCount = 0;
  let removedCount = 0;

  // Collect IDs to avoid modifying map during iteration
  const toRemove: string[] = [];

  for (const [id, record] of handoffStore) {
    // Clean up non-terminal handoffs that have expired
    // Note: rejected is excluded because fallback was already triggered
    if (
      record.phase !== "complete" &&
      record.phase !== "cancelled" &&
      record.phase !== "failed" &&
      record.phase !== "rejected" &&
      now > record.request.expiresAt
    ) {
      addAuditEntry(record, "handoff_expired", {
        phase: record.phase,
        expiresAt: record.request.expiresAt.toISOString(),
      });

      await transitionPhase(
        id,
        record.phase === "transfer" ? "failed" : "cancelled",
        { reason: "timeout" },
      );
      expiredCount++;

      logger.debug(
        {
          handoffId: id,
          phase: record.phase,
          sourceAgentId: record.request.sourceAgentId,
        },
        "Expired handoff cleaned up",
      );
    }

    // Remove old terminal handoffs to prevent memory leak
    if (
      record.completedAt &&
      (record.phase === "complete" ||
        record.phase === "cancelled" ||
        record.phase === "failed" ||
        record.phase === "rejected") &&
      now.getTime() - record.completedAt.getTime() > COMPLETED_RETENTION_MS &&
      record.deliveryReceipt?.status !== "uncertain" &&
      !(
        record.phase !== "complete" &&
        (record.deliveryReceipt?.sourcePaused ||
          record.deliveryReceipt?.targetPaused)
      )
    ) {
      toRemove.push(id);
    }
  }

  // Remove old terminal handoffs
  for (const id of toRemove) {
    sqlite.query("DELETE FROM handoff_records WHERE id = ?").run(id);
    handoffStore.delete(id);
    handoffRevisions.delete(id);
    handoffOwners.delete(id);
    removedCount++;
  }

  if (expiredCount > 0 || removedCount > 0) {
    logger.info({ expiredCount, removedCount }, "Handoff cleanup completed");
  }

  return expiredCount + removedCount;
}

/**
 * Start the background cleanup job.
 */
export function startCleanupJob(): void {
  ensureHandoffStorage();
  if (cleanupInterval) {
    return;
  }

  cleanupInterval = setInterval(() => {
    cleanupExpiredHandoffs().catch((err) => {
      logger.error({ error: err }, "Error in handoff cleanup job");
    });
  }, CLEANUP_INTERVAL_MS);

  if (cleanupInterval.unref) {
    cleanupInterval.unref();
  }

  logger.info(
    { intervalMs: CLEANUP_INTERVAL_MS },
    "Handoff cleanup job started",
  );
}

/**
 * Stop the background cleanup job.
 */
export function stopCleanupJob(): void {
  if (cleanupInterval) {
    clearInterval(cleanupInterval);
    cleanupInterval = null;
    logger.info("Handoff cleanup job stopped");
  }
}

// ============================================================================
// Testing Utilities
// ============================================================================

/**
 * Clear all handoffs. Only for testing.
 */
export function _clearAllHandoffs(): void {
  ensureHandoffStorage();
  sqlite.query("DELETE FROM handoff_records").run();
  handoffStore.clear();
  handoffRevisions.clear();
  handoffOwners.clear();
  sourceAgentIndex.clear();
  targetAgentIndex.clear();

  // Reset stats
  stats.totalHandoffs = 0;
  stats.completedHandoffs = 0;
  stats.failedHandoffs = 0;
  stats.cancelledHandoffs = 0;
  stats.totalTransferTimeMs = 0;
  stats.byReason = {} as Record<HandoffReason, number>;
  stats.byUrgency = {} as Record<HandoffUrgency, number>;
}

/**
 * Get the raw handoff store. Only for testing.
 */
export function _getHandoffStore(): Map<string, HandoffRecord> {
  ensureHandoffStorage();
  return handoffStore;
}
