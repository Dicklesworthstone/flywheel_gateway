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
import { isDeepStrictEqual } from "node:util";
import type {
  CompleteHandoffResult,
  HandoffContext,
  HandoffDeliveryReceipt,
  HandoffFallbackOutcome,
  HandoffPhase,
  HandoffPreferences,
  HandoffReason,
  HandoffRecord,
  HandoffStats,
  HandoffUrgency,
  InitiateHandoffResult,
  PartialTransferDetails,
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
  getAgent,
  ManagedHandoffDeliveryError,
  withManagedHandoff,
} from "./agent";
import {
  rollbackTransfer,
  transferResources,
  verifyResourceDisposition,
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
    WHERE id = ? AND revision = ? RETURNING id`)
    .get(...values, record.id, revision);
  if (!changed) {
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
  afterCommit?: Array<() => void>,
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

  const terminal = newPhase === "complete" || newPhase === "cancelled" ||
    newPhase === "failed" || newPhase === "rejected";
  const completedAt = terminal ? new Date() : undefined;
  if (completedAt) record.completedAt = completedAt;
  persistHandoff(record);

  const notifyTransition = () => {
    if (completedAt) {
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
          completedAt.getTime() - record.createdAt.getTime();
        stats.totalTransferTimeMs += transferTime;
      } else if (newPhase === "failed") {
        stats.failedHandoffs++;
      } else if (newPhase === "cancelled") {
        stats.cancelledHandoffs++;
      }
    }
    publishHandoffEvent(record.request.projectId, "handoff.phase_changed", {
      handoffId,
      previousPhase,
      newPhase,
      timestamp: new Date().toISOString(),
      ...details,
    });
  };
  if (afterCommit) afterCommit.push(notifyTransition);
  else notifyTransition();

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
    await handleFallback(record);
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
  partialDetails?: PartialTransferDetails;
  rollbackFailures?: string[];
}

function hasVerifiedDelivery(
  record: HandoffRecord,
  receiverId: string,
  receipt: HandoffDeliveryReceipt | undefined,
): receipt is HandoffDeliveryReceipt {
  return (
    receipt?.status === "verified" &&
    receipt.handoffId === record.id &&
    receipt.sourceAgentId === record.request.sourceAgentId &&
    receipt.targetAgentId === receiverId &&
    !!receipt.safetyCheckpointId &&
    !!receipt.deliveredAt &&
    /^[a-f0-9]{64}$/.test(receipt.contextDigest)
  );
}

/** Accept, transfer owned resources, and verify live context under both agent leases. */
export async function acceptAndDeliverHandoff(
  params: Parameters<typeof acceptHandoff>[0],
): Promise<DeliveredHandoffResult> {
  const handoff = getHandoff(params.handoffId);
  if (!handoff) {
    return {
      success: false,
      handoffId: params.handoffId,
      phase: "cancelled",
      code: "HANDOFF_ACCEPT_FAILED",
      error: "Handoff not found",
    };
  }
  const receipt = handoff.deliveryReceipt;
  if (
    handoff.phase === "complete" &&
    !handoff.error &&
    handoff.acknowledgment?.receivingAgentId === params.receivingAgentId &&
    hasVerifiedDelivery(handoff, params.receivingAgentId, receipt)
  ) {
    return {
      success: true,
      handoffId: handoff.id,
      phase: handoff.phase,
      deliveryReceipt: receipt,
      ...(handoff.acknowledgment.partialDetails && {
        partialDetails: handoff.acknowledgment.partialDetails,
      }),
    };
  }

  // An open offer belongs to nobody until a compatible receiver has passed
  // live preflight under both leases. Named receivers retain their configured
  // failure/fallback behavior when unavailable.
  const claimAfterPreflight =
    handoff.phase === "pending" &&
    handoff.request.targetAgentId === null &&
    handoff.request.sourceAgentId !== params.receivingAgentId &&
    Date.now() < handoff.request.expiresAt.getTime();
  let receiverClaimed = false;
  let transferRecord = handoff;
  const claimReceiver = async () => {
    const accepted = await acceptHandoff(params);
    if (!accepted.success) {
      throw new AgentError(
        "HANDOFF_ACCEPT_FAILED",
        accepted.error ?? "Handoff could not be accepted",
      );
    }
    receiverClaimed = true;
    // Another gateway may have advanced the pending row's revision during preflight.
    transferRecord = getHandoff(handoff.id)!;
  };
  const request = structuredClone(handoff.request);
  let completionCommitted = false;
  let rollbackFailures: string[] = [];
  const canProceed = () => {
    const current = getHandoff(handoff.id);
    return (
      !!current &&
      current.request.sourceAgentId === request.sourceAgentId &&
      current.request.projectId === request.projectId &&
      current.request.preferences.allowPartialTransfer === request.preferences.allowPartialTransfer &&
      isDeepStrictEqual(current.request.resourceManifest, request.resourceManifest) &&
      JSON.stringify(current.request.context) ===
        JSON.stringify(request.context) &&
      (receiverClaimed
        ? handoffOwners.get(handoff.id)?.id === executor.id &&
          current.acknowledgment?.receivingAgentId === params.receivingAgentId &&
          ((current.phase === "transfer" &&
            Date.now() < current.request.expiresAt.getTime()) ||
            (completionCommitted && current.phase === "complete"))
        : claimAfterPreflight &&
          current.phase === "pending" &&
          current.request.targetAgentId === null &&
          Date.now() < current.request.expiresAt.getTime())
    );
  };
  // A cancellation in another gateway may advance the row revision. Merge
  // only this executor's evidence into that row, preserving its durable phase.
  const ownedRecord = () => {
    const current = getHandoff(handoff.id);
    if (
      !current ||
      handoffOwners.get(handoff.id)?.id !== executor.id ||
      current.acknowledgment?.receivingAgentId !== params.receivingAgentId
    ) {
      throw new AgentError(
        "HANDOFF_STATE_CONFLICT",
        "This gateway no longer owns the handoff transfer",
      );
    }
    return current;
  };
  const journalResources = () => {
    const current = ownedRecord();
    if (transferRecord.transferReceipts) current.transferReceipts = transferRecord.transferReceipts;
    if (transferRecord.transferProgress) current.transferProgress = transferRecord.transferProgress;
    current.updatedAt = new Date();
    persistHandoff(current);
  };
  const recordReceipt = (receipt: HandoffDeliveryReceipt) => {
    if (!receiverClaimed) return;
    const current = ownedRecord();
    current.deliveryReceipt = structuredClone(receipt);
    current.updatedAt = new Date();
    persistHandoff(current);
  };
  try {
    if (!claimAfterPreflight) await claimReceiver();
    await withManagedHandoff(
      {
        handoffId: handoff.id,
        sourceAgentId: request.sourceAgentId,
        targetAgentId: params.receivingAgentId,
        projectId: request.projectId,
        context: request.context,
        canProceed,
        ...(claimAfterPreflight && { claimReceiver }),
        onDeliveryReceipt: recordReceipt,
      },
      async (controls) => {
        try {
          controls.assertCurrent();
          const transferred = await transferResources(transferRecord, {
            assertCurrent: controls.assertCurrent,
            onJournal: journalResources,
          });
          journalResources();
          if (!transferred.success && !transferred.partialDetails) {
            throw new AgentError(
              "HANDOFF_TRANSFER_FAILED",
              transferred.error ?? "Resource transfer failed",
            );
          }
          const expectedResources = transferred.partialDetails ?? {
            accepted: (transferred.transfers ?? []).map((item) => item.resourceId),
            rejected: [],
            reasons: {},
          };
          controls.assertCurrent();
          await controls.deliverContext();
          controls.assertCurrent();
          const transferredReceipts = (transferRecord.transferReceipts ?? []).filter(
            (item) => item.success && !item.rolledBack,
          );
          const completed = await completeHandoff({
            handoffId: handoff.id,
            managed: { request, receivingAgentId: params.receivingAgentId, expectedResources },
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
                transferRecord,
                transferRecord.transferReceipts ?? [],
                { onJournal: journalResources },
              );
              if (transferRecord.transferProgress) {
                transferRecord.transferProgress.transferredResources = (
                  transferRecord.transferReceipts ?? []
                ).filter((item) => item.success && !item.rolledBack).length;
              }
              journalResources();
              addAuditEntry(ownedRecord(), "handoff_delivery_compensated", {
                rollbackFailures,
              });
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
      ...(current.acknowledgment?.partialDetails && {
        partialDetails: current.acknowledgment.partialDetails,
      }),
    };
  } catch (error) {
    if (!receiverClaimed) {
      if (!(error instanceof AgentError)) throw error;
      const current = getHandoff(handoff.id);
      return {
        success: false,
        handoffId: handoff.id,
        phase: current?.phase ?? "cancelled",
        code: error.code,
        error: error.message,
        ...(current?.acknowledgment?.receivingAgentId === params.receivingAgentId &&
          current.deliveryReceipt && { deliveryReceipt: current.deliveryReceipt }),
      };
    }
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

  if (
    record.request.sourceAgentId === params.receivingAgentId ||
    (record.request.targetAgentId !== null &&
      record.request.targetAgentId !== params.receivingAgentId)
  ) {
    return {
      success: false,
      handoffId: params.handoffId,
      phase: record.phase,
      error: "Agent is not an eligible receiver for this handoff",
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
  const fallback = await handleFallback(record);

  return {
    success: true,
    handoffId: params.handoffId,
    phase: getHandoff(record.id)?.phase ?? "rejected",
    ...(fallback && { fallback }),
  };
}

/**
 * An explicit cancellation never creates another offer. Expired offers are
 * distinguishable from operator cancellation in the durable transition audit.
 */
function needsFallback(record: HandoffRecord): boolean {
  if (record.auditTrail.some((entry) => entry.event === "handoff_cancelled"))
    return false;
  return (
    !record.fallback &&
    (record.phase === "rejected" ||
      record.phase === "failed" ||
      (record.phase === "cancelled" &&
        record.auditTrail.some(
          (entry) =>
            entry.event === "phase_transition" &&
            entry.details["from"] === "pending" &&
            ["expired", "timeout"].includes(String(entry.details["reason"])),
        )))
  );
}

function unsafeFallbackReason(record: HandoffRecord): string | undefined {
  if (record.fallbackOf)
    return "The automatic replacement was unsuccessful; operator review is required";
  const receipt = record.deliveryReceipt;
  if (
    receipt &&
    (receipt.status !== "not_applied" ||
      receipt.sourcePaused ||
      receipt.targetPaused)
  ) {
    return "Context delivery or retained runtime pauses require operator review";
  }
  if (
    record.transferReceipts?.some(
      (item) =>
        (item.success && !item.rolledBack) ||
        item.status === "transferring" ||
        item.status === "rolling_back" ||
        item.status === "uncertain",
    ) ||
    (record.transferProgress?.transferredResources ?? 0) > 0
  ) {
    return "Resource ownership has not been fully restored to the source";
  }
  if (
    record.phase === "failed" &&
    (!record.error?.recoverable ||
      !receipt ||
      receipt.handoffId !== record.id ||
      receipt.sourceAgentId !== record.request.sourceAgentId ||
      receipt.targetAgentId !== record.acknowledgment?.receivingAgentId)
  ) {
    return "A failed transfer needs verified non-delivery and compensation before another offer";
  }
  return undefined;
}

async function fallbackAvailability(
  record: HandoffRecord,
): Promise<string | undefined> {
  const ids = [record.request.sourceAgentId];
  if (record.request.preferences.fallbackBehavior === "retry") {
    if (!record.request.targetAgentId)
      return "Retry requires an original target agent";
    ids.push(record.request.targetAgentId);
  }
  for (const agentId of ids) {
    try {
      const agent = await getAgent(agentId);
      if (
        !agent.runtimeAvailable ||
        agent.config.workspaceId !== record.request.projectId ||
        !["idle", "ready"].includes(agent.state.toLowerCase())
      ) {
        return "The source or retry target is unavailable in the handoff workspace";
      }
    } catch {
      return "The source or retry target could not be verified";
    }
  }
  return undefined;
}

/** Commit the decision and its sole replacement together. Publishing and cache
 * updates happen afterward; a restart can neither lose nor duplicate admission. */
async function handleFallback(
  record: HandoffRecord,
): Promise<HandoffFallbackOutcome | undefined> {
  const observed = getHandoff(record.id);
  if (!observed || !needsFallback(observed)) return observed?.fallback;
  const behavior = observed.request.preferences.fallbackBehavior;
  const automatic = behavior === "retry" || behavior === "broadcast";
  const unavailable =
    automatic && !unsafeFallbackReason(observed)
      ? await fallbackAvailability(observed)
      : undefined;
  const committed = sqlite
    .transaction(() => {
      const row = sqlite
        .query<HandoffRow, [string]>(
          "SELECT * FROM handoff_records WHERE id = ?",
        )
        .get(record.id);
      if (!row) return undefined;
      const parent = decodeHandoff(row);
      if (!needsFallback(parent)) return undefined;
      // Recheck durable delivery evidence after every asynchronous availability read.
      let reason = unsafeFallbackReason(parent) ?? unavailable;
      if (automatic && !reason) {
        const pending = sqlite
          .query<{ count: number }, [string]>(
            "SELECT COUNT(*) AS count FROM handoff_records WHERE source_agent_id = ? AND phase IN ('initiate', 'pending', 'transfer')",
          )
          .get(parent.request.sourceAgentId)!.count;
        const total = sqlite
          .query<{ count: number }, []>(
            "SELECT COUNT(*) AS count FROM handoff_records",
          )
          .get()!.count;
        if (pending >= MAX_PENDING_PER_AGENT || total >= MAX_TOTAL_HANDOFFS) {
          reason =
            "The handoff queue has no capacity for an automatic replacement";
        }
      }
      const now = new Date();
      const previousPhase = parent.phase;
      let child: HandoffRecord | undefined;
      if (automatic && !reason) {
        const id = generateHandoffId();
        const request = structuredClone(parent.request);
        request.handoffId = id;
        request.targetAgentId =
          behavior === "broadcast" ? null : request.targetAgentId;
        request.createdAt = now;
        request.expiresAt = new Date(
          now.getTime() +
            Math.min(request.preferences.timeoutMs, MAX_TIMEOUT_MS),
        );
        // One new offer is the entire automatic budget. A receiver still has to
        // explicitly accept; unsuccessful replacement offers escalate.
        request.preferences.fallbackBehavior = "escalate";
        request.preferences.requireAcknowledgment = true;
        child = {
          id,
          phase: "pending",
          request,
          fallbackOf: parent.id,
          createdAt: now,
          updatedAt: now,
          auditTrail: [
            {
              timestamp: now,
              event: "handoff_fallback_offered",
              details: {
                parentHandoffId: parent.id,
                behavior,
                correlationId: getCorrelationId(),
              },
            },
          ],
        };
        parent.fallback = {
          behavior,
          status: "offered",
          handoffId: id,
          decidedAt: now.toISOString(),
        };
        sqlite
          .query(`INSERT INTO handoff_records
        (id, phase, source_agent_id, target_agent_id, project_id, record_json, created_at, updated_at, revision)
        VALUES (?, 'pending', ?, ?, ?, ?, ?, ?, 1)`)
          .run(
            id,
            request.sourceAgentId,
            request.targetAgentId,
            request.projectId,
            JSON.stringify(child),
            now.getTime(),
            now.getTime(),
          );
      } else if (behavior === "abort" && !reason) {
        parent.phase = "cancelled";
        parent.completedAt = now;
        parent.fallback = {
          behavior,
          status: "aborted",
          decidedAt: now.toISOString(),
        };
      } else {
        parent.fallback = {
          behavior,
          status: "escalated",
          decidedAt: now.toISOString(),
          reason: reason ?? "Operator review was requested",
        };
      }
      parent.updatedAt = now;
      parent.auditTrail.push({
        timestamp: now,
        event: "fallback_triggered",
        details: {
          ...parent.fallback,
          correlationId: getCorrelationId(),
        },
      });
      const saved = sqlite
        .query(`UPDATE handoff_records SET phase = ?, record_json = ?, updated_at = ?, revision = revision + 1
      WHERE id = ? AND revision = ? RETURNING id`)
        .get(
          parent.phase,
          JSON.stringify(parent),
          now.getTime(),
          parent.id,
          row.revision,
        );
      if (!saved)
        throw new AgentError(
          "HANDOFF_STATE_CONFLICT",
          "The handoff changed before fallback admission",
        );
      return { parent, child, previousPhase };
    })
    .immediate();
  if (!committed) return getHandoff(record.id)?.fallback;
  const { parent, child, previousPhase } = committed;
  // Do not leave a stale cached predecessor after the direct transactional write.
  handoffRevisions.delete(parent.id);
  getHandoff(parent.id);
  if (child) {
    getHandoff(child.id);
    addToIndex(sourceAgentIndex, child.request.sourceAgentId, child.id);
    if (child.request.targetAgentId)
      addToIndex(targetAgentIndex, child.request.targetAgentId, child.id);
    stats.totalHandoffs++;
    stats.byReason[child.request.reason] =
      (stats.byReason[child.request.reason] ?? 0) + 1;
    stats.byUrgency[child.request.urgency] =
      (stats.byUrgency[child.request.urgency] ?? 0) + 1;
    publishHandoffEvent(child.request.projectId, "handoff.initiated", {
      handoffId: child.id,
      fallbackOf: parent.id,
      sourceAgentId: child.request.sourceAgentId,
      targetAgentId: child.request.targetAgentId,
      reason: child.request.reason,
      urgency: child.request.urgency,
      expiresAt: child.request.expiresAt.toISOString(),
      initiatedAt: child.createdAt.toISOString(),
    });
  } else if (parent.fallback?.status === "escalated") {
    publishHandoffEvent(parent.request.projectId, "handoff.escalated", {
      handoffId: parent.id,
      reason: parent.fallback.reason,
      sourceAgentId: parent.request.sourceAgentId,
      originalTarget: parent.request.targetAgentId,
      escalatedAt: parent.fallback.decidedAt,
    });
  } else if (previousPhase !== parent.phase) {
    stats.cancelledHandoffs++;
    publishHandoffEvent(parent.request.projectId, "handoff.phase_changed", {
      handoffId: parent.id,
      previousPhase,
      newPhase: parent.phase,
      reason: "abort_fallback",
      timestamp: parent.updatedAt.toISOString(),
    });
  }
  return parent.fallback;
}

/** Recover a decision interrupted between terminal-state persistence and fallback.
 * The same queue is drained on startup and during normal expiration maintenance. */
export async function reconcileHandoffFallbacks(): Promise<void> {
  ensureHandoffStorage();
  const rows = sqlite
    .query<{ id: string }, []>(`SELECT id FROM handoff_records
    WHERE phase IN ('rejected', 'failed', 'cancelled') AND json_valid(record_json)
      AND json_extract(record_json, '$.fallback') IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM json_each(record_json, '$.auditTrail') entry
        WHERE json_extract(entry.value, '$.event') = 'handoff_cancelled'
      )
      AND (phase <> 'cancelled' OR EXISTS (
        SELECT 1 FROM json_each(record_json, '$.auditTrail') entry
        WHERE json_extract(entry.value, '$.event') = 'phase_transition'
          AND json_extract(entry.value, '$.details.from') = 'pending'
          AND json_extract(entry.value, '$.details.reason') IN ('expired', 'timeout')
      ))
    ORDER BY updated_at, id LIMIT 100`)
    .all();
  for (const { id } of rows) {
    const record = getHandoff(id);
    if (!record || !needsFallback(record)) continue;
    try {
      await handleFallback(record);
    } catch (error) {
      logger.error(
        { handoffId: id, error },
        "Handoff fallback reconciliation failed",
      );
    }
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
  if (
    record.phase === "complete" ||
    (record.phase === "cancelled" && record.fallback?.status !== "escalated")
  ) {
    return {
      success: false,
      handoffId: params.handoffId,
      phase: record.phase,
      error: `Cannot cancel handoff in ${record.phase} phase`,
    };
  }

  if (record.fallback?.status === "escalated") {
    record.fallback = { ...record.fallback, status: "resolved" };
  }
  addAuditEntry(record, "handoff_cancelled", {
    cancelledBy: params.agentId,
    reason: params.reason,
  });

  if (record.phase !== "cancelled") {
    await transitionPhase(params.handoffId, "cancelled", {
      reason: params.reason,
    });
  }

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
  /** Captured by the managed receiver while holding both live-session leases. */
  managed?: {
    request: HandoffRecord["request"];
    receivingAgentId: string;
    expectedResources: PartialTransferDetails;
  };
  transferSummary: {
    filesModified: number;
    reservationsTransferred: number;
    checkpointsTransferred: number;
    messagesForwarded: number;
  };
}): Promise<CompleteHandoffResult> {
  const afterCommit: Array<() => void> = [];
  let result: CompleteHandoffResult;
  try {
    result = sqlite.transaction(() => commitCompletion(params, afterCommit)).immediate();
  } catch (error) {
    // An aborted transaction can roll back several successful intermediate writes.
    handoffRevisions.delete(params.handoffId);
    throw error;
  }
  for (const notify of afterCommit) {
    try {
      notify();
    } catch (error) {
      getLogger().warn({ handoffId: params.handoffId, error }, "Could not publish committed handoff");
    }
  }
  return result;
}

function commitCompletion(
  params: Parameters<typeof completeHandoff>[0],
  afterCommit: Array<() => void>,
): CompleteHandoffResult {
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

  if (
    params.managed &&
    (handoffOwners.get(record.id)?.id !== executor.id ||
      receivingAgentId !== params.managed.receivingAgentId ||
      !isDeepStrictEqual(record.request, params.managed.request))
  ) {
    return {
      success: false,
      handoffId: params.handoffId,
      newOwnerAgentId: receivingAgentId,
      transferSummary: params.transferSummary,
      error: "The handoff request, executor or receiver changed before completion",
    };
  }
  if (!hasVerifiedDelivery(record, receivingAgentId, record.deliveryReceipt)) {
    return {
      success: false,
      handoffId: params.handoffId,
      newOwnerAgentId: receivingAgentId,
      transferSummary: params.transferSummary,
      error: "Handoff completion requires a verified context delivery receipt",
    };
  }
  // Verify the disposition again after the driver's asynchronous import. A
  // changed owner keeps the handoff from claiming partial completion.
  let partialDetails: PartialTransferDetails | undefined;
  if (
    params.managed ||
    record.transferReceipts?.some((item) => !item.success || item.rolledBack || item.error)
  ) {
    const verified = verifyResourceDisposition(record);
    if (!verified || (params.managed && !isDeepStrictEqual(verified, params.managed.expectedResources))) {
      addAuditEntry(record, "handoff_resource_verification_failed", {});
      return {
        success: false,
        handoffId: params.handoffId,
        newOwnerAgentId: receivingAgentId,
        transferSummary: params.transferSummary,
        error: "The complete resource manifest could not be verified after context delivery",
      };
    }
    if (verified.rejected.length) partialDetails = verified;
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
    if (partialDetails) {
      record.acknowledgment.status = "partial";
      record.acknowledgment.partialDetails = partialDetails;
    }
    record.acknowledgment.contextReceived = {
      filesModified: params.transferSummary.filesModified,
      decisionsReceived: record.request.context.decisionsMade.length,
      resourcesTransferred:
        params.transferSummary.reservationsTransferred +
        params.transferSummary.checkpointsTransferred +
        params.transferSummary.messagesForwarded,
    };
  }

  if (!transitionPhase(params.handoffId, "complete", undefined, afterCommit)) {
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
    ...(partialDetails && { partialDetails }),
    transferSummary: params.transferSummary,
  });

  afterCommit.push(() => {
    log.info(
      { receivingAgentId, transferSummary: params.transferSummary },
      "Handoff completed",
    );

    // Publish event
    publishHandoffEvent(record.request.projectId, "handoff.completed", {
      handoffId: params.handoffId,
      ...(partialDetails && { partialDetails }),
      sourceAgentId: record.request.sourceAgentId,
      receivingAgentId,
      transferSummary: params.transferSummary,
      completedAt: new Date().toISOString(),
      durationMs: record.completedAt
        ? record.completedAt.getTime() - record.createdAt.getTime()
        : 0,
    });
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
  const fallback = await handleFallback(record);

  return {
    success: true,
    handoffId: params.handoffId,
    phase: getHandoff(record.id)?.phase ?? "failed",
    ...(fallback && { fallback }),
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
  const toRemove: Array<{ id: string; revision: number }> = [];

  for (const id of handoffStore.keys()) {
    const record = getHandoff(id);
    if (!record) continue;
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
      await handleFallback(record);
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
      !needsFallback(record) &&
      record.fallback?.status !== "escalated" &&
      // Keep the original audit while its replacement is still retained.
      !(record.fallback?.handoffId && getHandoff(record.fallback.handoffId)) &&
      record.deliveryReceipt?.status !== "uncertain" &&
      !(
        record.phase !== "complete" &&
        (record.deliveryReceipt?.sourcePaused ||
          record.deliveryReceipt?.targetPaused)
      )
    ) {
      toRemove.push({ id, revision: handoffRevisions.get(id)! });
    }
  }

  // Remove old terminal handoffs
  for (const { id, revision } of toRemove) {
    const removed = sqlite
      .query("DELETE FROM handoff_records WHERE id = ? AND revision = ? RETURNING id")
      .get(id, revision);
    if (!removed) continue;
    handoffStore.delete(id);
    handoffRevisions.delete(id);
    handoffOwners.delete(id);
    removedCount++;
  }

  if (expiredCount > 0 || removedCount > 0) {
    logger.info({ expiredCount, removedCount }, "Handoff cleanup completed");
  }

  await reconcileHandoffFallbacks();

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

  void reconcileHandoffFallbacks().catch((error) => {
    logger.error({ error }, "Initial handoff fallback reconciliation failed");
  });

  cleanupInterval = setInterval(() => {
    return cleanupExpiredHandoffs().catch((err) => {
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
