/**
 * File Reservation Service.
 *
 * Provides file reservation management for multi-agent coordination.
 * Prevents file conflicts by allowing agents to reserve glob patterns
 * before editing files. Supports exclusive and shared modes with TTL-based
 * automatic expiration.
 *
 * Builds on the ReservationConflictEngine for conflict detection.
 */

import {
  createCursor,
  DEFAULT_PAGINATION,
  decodeCursor,
} from "@flywheel/shared/api/pagination";
import { sqlite } from "../db";
import { getCorrelationId } from "../middleware/correlation";
import type { Channel } from "../ws/channels";
import { getHub } from "../ws/hub";
import type { MessageType } from "../ws/messages";
import { logger } from "./logger";
import {
  createReservationConflictEngine,
  globToRegex,
  patternsOverlap,
  type Reservation,
  type ReservationConflict,
} from "./reservation-conflicts";

// ============================================================================
// Constants
// ============================================================================

/** Default TTL in seconds (5 minutes) */
const DEFAULT_TTL_SECONDS = 300;

/** Maximum TTL in seconds (1 hour) */
const MAX_TTL_SECONDS = 3600;

/** Maximum number of renewals allowed */
const MAX_RENEWALS = 10;

/** Background cleanup interval in milliseconds */
const CLEANUP_INTERVAL_MS = 10_000;

/** Warning threshold before expiration (30 seconds) */
const EXPIRATION_WARNING_MS = 30_000;

/** Retention period for resolved conflicts (24 hours) */
const RESOLVED_CONFLICT_RETENTION_MS = 24 * 60 * 60 * 1000;

// ============================================================================
// Types
// ============================================================================

export type ReservationMode = "exclusive" | "shared";
export type ConflictStatus = "open" | "resolved";

export interface FileReservation {
  id: string;
  projectId: string;
  agentId: string;
  patterns: string[];
  mode: ReservationMode;
  ttl: number;
  createdAt: Date;
  expiresAt: Date;
  renewCount: number;
  metadata: {
    reason?: string;
    taskId?: string;
  };
}

export interface ReservationConflictRecord {
  conflictId: string;
  projectId: string;
  type: "reservation_overlap";
  status: ConflictStatus;
  detectedAt: Date;
  resolvedAt?: Date;
  requesterId: string;
  existingReservationId: string;
  overlappingPattern: string;
  conflict: ReservationConflict;
  resolutionReason?: string;
  resolvedBy?: string;
}

export interface CreateReservationParams {
  projectId: string;
  agentId: string;
  patterns: string[];
  mode: ReservationMode;
  ttl?: number;
  reason?: string;
  taskId?: string;
}

export interface CreateReservationResult {
  reservation: FileReservation | null;
  conflicts: ReservationConflict[];
  granted: boolean;
}

export interface CheckReservationParams {
  projectId: string;
  agentId: string;
  filePath: string;
}

export interface CheckReservationResult {
  allowed: boolean;
  heldBy?: string;
  expiresAt?: Date;
  mode?: ReservationMode;
  reservationId?: string;
}

export interface ReleaseReservationParams {
  reservationId: string;
  agentId: string;
}

export interface ReleaseReservationResult {
  released: boolean;
  error?: string;
}

export interface TransferReservationParams {
  reservationId: string;
  projectId: string;
  sourceAgentId: string;
  targetAgentId: string;
}

export interface TransferReservationResult {
  transferred: boolean;
  error?: string;
}

export interface TransferReservationsParams {
  reservationIds: string[];
  projectId: string;
  sourceAgentId: string;
  targetAgentId: string;
}

export interface TransferReservationsResult extends TransferReservationResult {
  failedReservationIds: string[];
}

export interface RenewReservationParams {
  reservationId: string;
  agentId: string;
  additionalTtl?: number;
}

export interface RenewReservationResult {
  renewed: boolean;
  newExpiresAt?: Date;
  error?: string;
}

export interface ListReservationsParams {
  projectId: string;
  agentId?: string;
  filePath?: string;
  /** Pagination limit (default 50, max 100) */
  limit?: number;
  /** Cursor for forward pagination (starting_after) */
  startingAfter?: string;
  /** Cursor for backward pagination (ending_before) */
  endingBefore?: string;
}

export interface ListReservationsResult {
  reservations: FileReservation[];
  hasMore: boolean;
  nextCursor?: string;
  prevCursor?: string;
}

export interface ListConflictsParams {
  projectId: string;
  status?: ConflictStatus;
  limit?: number;
  startingAfter?: string;
  endingBefore?: string;
}

export interface ListConflictsResult {
  conflicts: ReservationConflictRecord[];
  hasMore: boolean;
  nextCursor?: string;
  prevCursor?: string;
}

export interface ResolveConflictParams {
  conflictId: string;
  resolvedBy?: string;
  reason?: string;
}

export interface ResolveConflictResult {
  resolved: boolean;
  conflict?: ReservationConflictRecord;
  error?: string;
}

// ============================================================================
// Storage
// ============================================================================

/** In-memory storage for reservations (keyed by reservation ID) */
const reservationStore: Map<string, FileReservation> = new Map();
const conflictStore: Map<string, ReservationConflictRecord> = new Map();

/** The conflict detection engine */
const conflictEngine = createReservationConflictEngine();

/** Cleanup interval handle */
let cleanupInterval: Timer | null = null;

/** Track which reservations have been warned about expiring (to avoid spam) */
const warnedExpiringReservations: Set<string> = new Set();

let reservationTableReady = false;
let reservationsHydrated = false;

function ensureReservationTable(): void {
  if (reservationTableReady) return;
  try {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS file_reservations (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        patterns TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'exclusive',
        ttl INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        renew_count INTEGER NOT NULL DEFAULT 0,
        metadata TEXT
      );
      CREATE INDEX IF NOT EXISTS file_reservations_project_idx ON file_reservations(project_id);
      CREATE INDEX IF NOT EXISTS file_reservations_agent_idx ON file_reservations(agent_id);
      CREATE INDEX IF NOT EXISTS file_reservations_expires_idx ON file_reservations(expires_at);
    `);
    reservationTableReady = true;
  } catch {
    // Ignore if sqlite is mocked in unit tests
  }
}

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Generate a cryptographically secure unique reservation ID.
 */
function generateReservationId(): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  const randomBytes = new Uint8Array(12);
  crypto.getRandomValues(randomBytes);
  let result = "";
  for (let i = 0; i < 12; i++) {
    const byte = randomBytes[i] ?? 0;
    result += chars.charAt(byte % chars.length);
  }
  return `rsv_${result}`;
}

/**
 * Convert FileReservation to the Reservation type used by conflict engine.
 */
function toConflictReservation(res: FileReservation): Reservation {
  return {
    id: res.id,
    projectId: res.projectId,
    requesterId: res.agentId,
    patterns: res.patterns,
    exclusive: res.mode === "exclusive",
    createdAt: res.createdAt,
    expiresAt: res.expiresAt,
  };
}

function persistReservationToDb(res: FileReservation): void {
  try {
    ensureReservationTable();
    sqlite
      .query(
        `INSERT OR REPLACE INTO file_reservations (
          id, project_id, agent_id, patterns, mode, ttl, created_at, expires_at, renew_count, metadata
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        res.id,
        res.projectId,
        res.agentId,
        JSON.stringify(res.patterns),
        res.mode,
        res.ttl,
        res.createdAt.getTime(),
        res.expiresAt.getTime(),
        res.renewCount,
        JSON.stringify(res.metadata ?? {}),
      );
  } catch {
    // Ignore if sqlite is mocked in unit tests
  }
}

function deleteReservationFromDb(reservationId: string): void {
  try {
    ensureReservationTable();
    sqlite
      .query(`DELETE FROM file_reservations WHERE id = ?`)
      .run(reservationId);
  } catch {
    // Ignore if sqlite is mocked
  }
}

function hydrateReservationsFromDb(): void {
  if (reservationsHydrated) return;
  reservationsHydrated = true;
  try {
    ensureReservationTable();
    const nowMs = Date.now();
    const rows = sqlite
      .query(`SELECT * FROM file_reservations WHERE expires_at > ?`)
      .all(nowMs) as Array<{
      id: string;
      project_id: string;
      agent_id: string;
      patterns: string;
      mode: string;
      ttl: number;
      created_at: number;
      expires_at: number;
      renew_count: number;
      metadata: string | null;
    }>;

    for (const row of rows) {
      if (reservationStore.has(row.id)) continue;
      let patterns: string[] = [];
      try {
        patterns = JSON.parse(row.patterns);
      } catch {
        patterns = [];
      }
      let metadata: { reason?: string; taskId?: string } = {};
      if (row.metadata) {
        try {
          metadata = JSON.parse(row.metadata);
        } catch {
          metadata = {};
        }
      }
      const res: FileReservation = {
        id: row.id,
        projectId: row.project_id,
        agentId: row.agent_id,
        patterns,
        mode: row.mode === "shared" ? "shared" : "exclusive",
        ttl: row.ttl,
        createdAt: new Date(row.created_at),
        expiresAt: new Date(row.expires_at),
        renewCount: row.renew_count,
        metadata,
      };
      reservationStore.set(res.id, res);
      conflictEngine.registerReservation(toConflictReservation(res));
    }
  } catch {
    // Ignore if sqlite is mocked
  }
}

/**
 * Publish a WebSocket event for reservation changes.
 */
function publishReservationEvent(
  workspaceId: string,
  eventType: MessageType,
  payload: Record<string, unknown>,
): void {
  const hub = getHub();
  const channel: Channel = { type: "workspace:reservations", workspaceId };
  hub.publish(channel, eventType, payload, { workspaceId });
}

/**
 * Publish a WebSocket event for conflict detection.
 */
function publishConflictEvent(
  workspaceId: string,
  eventType: MessageType,
  payload: Record<string, unknown>,
): void {
  const hub = getHub();
  const channel: Channel = { type: "workspace:conflicts", workspaceId };
  hub.publish(channel, eventType, payload, { workspaceId });
}

function recordConflict(
  conflict: ReservationConflict,
  requesterId: string,
): ReservationConflictRecord {
  const record: ReservationConflictRecord = {
    conflictId: conflict.conflictId,
    projectId: conflict.projectId,
    type: "reservation_overlap",
    status: "open",
    detectedAt: conflict.detectedAt,
    requesterId,
    existingReservationId: conflict.existingReservation.id,
    overlappingPattern: conflict.overlappingPattern,
    conflict,
  };
  conflictStore.set(record.conflictId, record);
  return record;
}

function resolveConflictsForReservation(
  projectId: string,
  reservationId: string,
  reason: string,
  resolvedBy?: string,
): number {
  let resolvedCount = 0;
  const now = new Date();

  for (const conflict of conflictStore.values()) {
    if (
      conflict.projectId !== projectId ||
      conflict.status !== "open" ||
      conflict.existingReservationId !== reservationId
    ) {
      continue;
    }

    conflict.status = "resolved";
    conflict.resolvedAt = now;
    conflict.resolutionReason = reason;
    if (resolvedBy !== undefined) {
      conflict.resolvedBy = resolvedBy;
    } else {
      delete conflict.resolvedBy;
    }
    resolvedCount++;

    publishConflictEvent(projectId, "conflict.resolved", {
      conflictId: conflict.conflictId,
      projectId,
      resolution: reason,
      resolvedAt: now.toISOString(),
    });
  }

  return resolvedCount;
}

/**
 * Check if a file path matches any pattern in the list.
 */
function fileMatchesPatterns(filePath: string, patterns: string[]): boolean {
  // Normalize the file path
  const normalizedPath = filePath.replace(/\/+/g, "/").replace(/^\//, "");

  for (const pattern of patterns) {
    try {
      const regex = globToRegex(pattern);
      if (regex.test(normalizedPath) || regex.test(filePath)) {
        return true;
      }
    } catch (err) {
      // Skip invalid patterns but log for debugging
      logger.debug({ pattern, error: err }, "Invalid glob pattern skipped");
    }
  }
  return false;
}

function normalizeCursorSortValue(
  sortValue: string | number | undefined,
): number {
  if (typeof sortValue === "number") return sortValue;
  if (typeof sortValue === "string") {
    const parsed = Number(sortValue);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

// ============================================================================
// Core Operations
// ============================================================================

/**
 * Create a new file reservation.
 *
 * @param params - Reservation parameters
 * @returns Result with reservation or conflicts
 */
export async function createReservation(
  params: CreateReservationParams,
): Promise<CreateReservationResult> {
  hydrateReservationsFromDb();
  const correlationId = getCorrelationId();
  const log = logger.child({
    correlationId,
    projectId: params.projectId,
    agentId: params.agentId,
  });

  // Validate patterns
  if (!params.patterns || params.patterns.length === 0) {
    log.warn("Reservation request with no patterns");
    return {
      reservation: null,
      conflicts: [],
      granted: false,
    };
  }

  // Validate and cap TTL
  let ttl = params.ttl ?? DEFAULT_TTL_SECONDS;
  if (ttl > MAX_TTL_SECONDS) {
    log.debug(
      { requestedTtl: ttl, maxTtl: MAX_TTL_SECONDS },
      "TTL capped to maximum",
    );
    ttl = MAX_TTL_SECONDS;
  }
  if (ttl <= 0) {
    ttl = DEFAULT_TTL_SECONDS;
  }

  const exclusive = params.mode === "exclusive";

  // Check for conflicts
  const conflictResult = conflictEngine.checkConflicts(
    params.projectId,
    params.agentId,
    params.patterns,
    exclusive,
  );

  if (conflictResult.hasConflicts) {
    log.info(
      {
        conflictCount: conflictResult.conflicts.length,
        patterns: params.patterns,
        exclusive,
      },
      "Reservation request has conflicts",
    );

    // Publish conflict events
    for (const conflict of conflictResult.conflicts) {
      recordConflict(conflict, params.agentId);
      publishConflictEvent(params.projectId, "conflict.detected", {
        conflictId: conflict.conflictId,
        projectId: params.projectId,
        pattern: conflict.overlappingPattern,
        existingReservation: {
          reservationId: conflict.existingReservation.id,
          requesterId: conflict.existingReservation.requesterId,
          expiresAt: conflict.existingReservation.expiresAt.toISOString(),
        },
        requestingAgent: params.agentId,
        detectedAt: new Date().toISOString(),
      });
    }

    return {
      reservation: null,
      conflicts: conflictResult.conflicts,
      granted: false,
    };
  }

  // Create the reservation
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttl * 1000);

  const reservation: FileReservation = {
    id: generateReservationId(),
    projectId: params.projectId,
    agentId: params.agentId,
    patterns: params.patterns,
    mode: params.mode,
    ttl,
    createdAt: now,
    expiresAt,
    renewCount: 0,
    metadata: {
      ...(params.reason !== undefined && { reason: params.reason }),
      ...(params.taskId !== undefined && { taskId: params.taskId }),
    },
  };

  // Store in memory, conflict engine, and SQLite
  reservationStore.set(reservation.id, reservation);
  conflictEngine.registerReservation(toConflictReservation(reservation));
  persistReservationToDb(reservation);

  log.info(
    {
      reservationId: reservation.id,
      patterns: params.patterns,
      exclusive,
      ttl,
      expiresAt: expiresAt.toISOString(),
    },
    "Reservation created",
  );

  // Publish acquired event
  publishReservationEvent(params.projectId, "reservation.acquired", {
    reservationId: reservation.id,
    projectId: params.projectId,
    requesterId: params.agentId,
    patterns: params.patterns,
    exclusive,
    expiresAt: expiresAt.toISOString(),
    acquiredAt: now.toISOString(),
  });

  return {
    reservation,
    conflicts: [],
    granted: true,
  };
}

/**
 * Check if an agent can access a specific file.
 *
 * @param params - Check parameters
 * @returns Result indicating access permission
 */
export async function checkReservation(
  params: CheckReservationParams,
): Promise<CheckReservationResult> {
  hydrateReservationsFromDb();
  const now = new Date();

  // Get all active reservations for the project
  const projectReservations = Array.from(reservationStore.values()).filter(
    (r) => r.projectId === params.projectId && r.expiresAt > now,
  );

  let allowed = true;
  let blockingReservation: FileReservation | undefined;
  const holdingReservations: FileReservation[] = [];

  for (const reservation of projectReservations) {
    // Check if the file matches any pattern in this reservation
    if (fileMatchesPatterns(params.filePath, reservation.patterns)) {
      if (reservation.agentId === params.agentId) {
        // Agent holds this reservation
        holdingReservations.push(reservation);
      } else {
        // Another agent holds this
        if (reservation.mode === "exclusive") {
          // Exclusive held by other -> Blocking
          allowed = false;
          blockingReservation = reservation;
          // Fail fast on first blocking reservation?
          // Yes, because one exclusive block is enough to deny.
          break;
        }
        // Shared held by other -> Non-blocking (continue checking)
        holdingReservations.push(reservation);
      }
    }
  }

  if (!allowed && blockingReservation) {
    return {
      allowed: false,
      heldBy: blockingReservation.agentId,
      expiresAt: blockingReservation.expiresAt,
      mode: blockingReservation.mode,
      reservationId: blockingReservation.id,
    };
  }

  // If we have holders (shared or self), return info about the 'best' one (e.g. self or first shared)
  // Prefer showing self-reservation if exists
  const relevantReservation =
    holdingReservations.find((r) => r.agentId === params.agentId) ||
    holdingReservations[0];

  if (relevantReservation) {
    return {
      allowed: true,
      heldBy: relevantReservation.agentId,
      expiresAt: relevantReservation.expiresAt,
      mode: relevantReservation.mode,
      reservationId: relevantReservation.id,
    };
  }

  // No reservation covers this file - access allowed
  return {
    allowed: true,
  };
}

/**
 * Release a reservation.
 *
 * @param params - Release parameters
 * @returns Result indicating success
 */
export async function releaseReservation(
  params: ReleaseReservationParams,
): Promise<ReleaseReservationResult> {
  hydrateReservationsFromDb();
  const correlationId = getCorrelationId();
  const log = logger.child({
    correlationId,
    reservationId: params.reservationId,
    agentId: params.agentId,
  });

  const reservation = reservationStore.get(params.reservationId);

  if (!reservation) {
    log.warn("Attempt to release non-existent reservation");
    return {
      released: false,
      error: "Reservation not found",
    };
  }

  if (reservation.agentId !== params.agentId) {
    log.warn(
      { holderId: reservation.agentId },
      "Attempt to release reservation by non-holder",
    );
    return {
      released: false,
      error: "Agent does not hold this reservation",
    };
  }

  // Remove from stores and SQLite
  reservationStore.delete(params.reservationId);
  deleteReservationFromDb(params.reservationId);
  warnedExpiringReservations.delete(params.reservationId);
  conflictEngine.removeReservation(reservation.projectId, params.reservationId);
  resolveConflictsForReservation(
    reservation.projectId,
    params.reservationId,
    "reservation_released",
    params.agentId,
  );

  log.info(
    { projectId: reservation.projectId, patterns: reservation.patterns },
    "Reservation released",
  );

  // Publish released event
  publishReservationEvent(reservation.projectId, "reservation.released", {
    reservationId: params.reservationId,
    projectId: reservation.projectId,
    requesterId: params.agentId,
    patterns: reservation.patterns,
    releasedAt: new Date().toISOString(),
  });

  return {
    released: true,
  };
}

/**
 * Transfer one lease, rejecting a move that would conflict with a lease left
 * behind. Handoffs use transferReservations so overlapping leases move together.
 */
export async function transferReservation(
  params: TransferReservationParams,
): Promise<TransferReservationResult> {
  return transferReservations({
    reservationIds: [params.reservationId],
    projectId: params.projectId,
    sourceAgentId: params.sourceAgentId,
    targetAgentId: params.targetAgentId,
  });
}

/**
 * Move a lease group atomically, preserving IDs and lease terms. Conflict checks
 * use the resulting owners inside the SQLite transaction, so moving one of two
 * overlapping source leases cannot grant exclusive access to both agents.
 */
export async function transferReservations(
  params: TransferReservationsParams,
): Promise<TransferReservationsResult> {
  hydrateReservationsFromDb();
  const ids = new Set(params.reservationIds);
  if (!params.targetAgentId || params.targetAgentId === params.sourceAgentId) {
    return {
      transferred: false,
      failedReservationIds: [...ids],
      error: "A different receiving agent is required",
    };
  }
  if (ids.size !== params.reservationIds.length) {
    return {
      transferred: false,
      failedReservationIds: [...ids],
      error: "Duplicate reservation IDs in transfer",
    };
  }

  const reservations: FileReservation[] = [];
  for (const id of ids) {
    const reservation = reservationStore.get(id);
    if (!reservation || reservation.expiresAt.getTime() <= Date.now()) {
      return {
        transferred: false,
        failedReservationIds: [id],
        error: "Reservation not found or expired",
      };
    }
    if (
      reservation.projectId !== params.projectId ||
      reservation.agentId !== params.sourceAgentId
    ) {
      return {
        transferred: false,
        failedReservationIds: [id],
        error: "Source agent does not hold this reservation in the project",
      };
    }
    reservations.push(reservation);
  }
  if (reservations.length === 0)
    return { transferred: true, failedReservationIds: [] };

  const failedReservationIds: string[] = [];
  try {
    ensureReservationTable();
    sqlite
      .transaction(() => {
        const now = Date.now();
        const active = sqlite
          .query(
            "SELECT id, agent_id, patterns, mode FROM file_reservations WHERE project_id = ? AND expires_at > ?",
          )
          .all(params.projectId, now) as Array<{
          id: string;
          agent_id: string;
          patterns: string;
          mode: string;
        }>;
        for (const reservation of reservations) {
          for (const other of active) {
            if (ids.has(other.id) || other.agent_id === params.targetAgentId)
              continue;
            if (reservation.mode === "shared" && other.mode === "shared")
              continue;
            const otherPatterns = JSON.parse(other.patterns) as string[];
            if (
              reservation.patterns.some((pattern) =>
                otherPatterns.some((otherPattern) =>
                  patternsOverlap(pattern, otherPattern),
                ),
              )
            ) {
              failedReservationIds.push(reservation.id);
              throw new Error(
                `Transfer would conflict with reservation ${other.id}`,
              );
            }
          }
        }
        const update = sqlite.query(
          `UPDATE file_reservations SET agent_id = ?
         WHERE id = ? AND project_id = ? AND agent_id = ? AND expires_at > ?`,
        );
        for (const reservation of reservations) {
          const result = update.run(
            params.targetAgentId,
            reservation.id,
            params.projectId,
            params.sourceAgentId,
            now,
          );
          if (result.changes !== 1) {
            failedReservationIds.push(reservation.id);
            throw new Error("Reservation ownership or expiry changed");
          }
        }
      })
      .immediate();
  } catch (error) {
    logger.warn(
      { error, reservationIds: [...ids] },
      "Reservation group transfer failed",
    );
    return {
      transferred: false,
      failedReservationIds:
        failedReservationIds.length > 0 ? failedReservationIds : [...ids],
      error:
        error instanceof Error
          ? error.message
          : "Failed to persist reservation transfer",
    };
  }

  // Update the complete in-memory group before publishing any events. No await
  // separates the persisted transaction, cache changes, or conflict index changes.
  for (const reservation of reservations) {
    reservation.agentId = params.targetAgentId;
    conflictEngine.removeReservation(reservation.projectId, reservation.id);
    conflictEngine.registerReservation(toConflictReservation(reservation));
  }

  for (const reservation of reservations) {
    try {
      publishReservationEvent(reservation.projectId, "reservation.acquired", {
        reservationId: reservation.id,
        projectId: reservation.projectId,
        requesterId: params.targetAgentId,
        previousRequesterId: params.sourceAgentId,
        patterns: reservation.patterns,
        exclusive: reservation.mode === "exclusive",
        expiresAt: reservation.expiresAt.toISOString(),
        acquiredAt: new Date().toISOString(),
      });
    } catch (error) {
      // A notification failure must not hide a durable ownership change from
      // the caller's transfer journal and compensating rollback.
      logger.error(
        { error, reservationId: reservation.id },
        "Reservation transfer notification failed",
      );
    }
  }
  return { transferred: true, failedReservationIds: [] };
}

/**
 * Renew a reservation to extend its TTL.
 *
 * @param params - Renew parameters
 * @returns Result with new expiration
 */
export async function renewReservation(
  params: RenewReservationParams,
): Promise<RenewReservationResult> {
  hydrateReservationsFromDb();
  const correlationId = getCorrelationId();
  const log = logger.child({
    correlationId,
    reservationId: params.reservationId,
    agentId: params.agentId,
  });

  const reservation = reservationStore.get(params.reservationId);

  if (!reservation) {
    log.warn("Attempt to renew non-existent reservation");
    return {
      renewed: false,
      error: "Reservation not found",
    };
  }

  if (reservation.agentId !== params.agentId) {
    log.warn(
      { holderId: reservation.agentId },
      "Attempt to renew reservation by non-holder",
    );
    return {
      renewed: false,
      error: "Agent does not hold this reservation",
    };
  }

  if (reservation.renewCount >= MAX_RENEWALS) {
    log.warn(
      { renewCount: reservation.renewCount, maxRenewals: MAX_RENEWALS },
      "Reservation renewal limit reached",
    );
    return {
      renewed: false,
      error: `Maximum renewals (${MAX_RENEWALS}) reached`,
    };
  }

  // Calculate new expiration time
  // Extend from max(now, current expiry) to prevent shortening
  const now = new Date();
  const baseTime = reservation.expiresAt > now ? reservation.expiresAt : now;
  const additionalTtl = params.additionalTtl ?? reservation.ttl;
  const cappedTtl = Math.min(additionalTtl, MAX_TTL_SECONDS);
  const newExpiresAt = new Date(baseTime.getTime() + cappedTtl * 1000);

  // Update reservation
  reservation.expiresAt = newExpiresAt;
  reservation.renewCount++;
  persistReservationToDb(reservation);

  // Reset warning flag so we warn again when next expiration approaches
  warnedExpiringReservations.delete(reservation.id);

  // Update in conflict engine (re-register with new expiration)
  conflictEngine.removeReservation(reservation.projectId, reservation.id);
  conflictEngine.registerReservation(toConflictReservation(reservation));

  log.info(
    {
      renewCount: reservation.renewCount,
      previousExpiry: baseTime.toISOString(),
      newExpiry: newExpiresAt.toISOString(),
    },
    "Reservation renewed",
  );

  // Publish renewal event (use acquired event with updated info)
  publishReservationEvent(reservation.projectId, "reservation.renewed", {
    reservationId: reservation.id,
    projectId: reservation.projectId,
    requesterId: reservation.agentId,
    renewCount: reservation.renewCount,
    newExpiresAt: newExpiresAt.toISOString(),
    renewedAt: now.toISOString(),
  });

  return {
    renewed: true,
    newExpiresAt,
  };
}

/**
 * List reservations for a project with optional filters and pagination.
 *
 * @param params - List parameters including pagination
 * @returns Paginated list of matching reservations
 */
export async function listReservations(
  params: ListReservationsParams,
): Promise<ListReservationsResult> {
  hydrateReservationsFromDb();
  const now = new Date();

  let reservations = Array.from(reservationStore.values()).filter(
    (r) => r.projectId === params.projectId && r.expiresAt > now,
  );

  // Filter by agent if specified
  if (params.agentId) {
    reservations = reservations.filter((r) => r.agentId === params.agentId);
  }

  // Filter by file path if specified
  if (params.filePath) {
    reservations = reservations.filter((r) =>
      fileMatchesPatterns(params.filePath!, r.patterns),
    );
  }

  // Sort by creation time (newest first)
  reservations.sort(
    (a, b) =>
      b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id),
  );

  const limit = Math.min(
    Math.max(1, params.limit ?? DEFAULT_PAGINATION.limit),
    DEFAULT_PAGINATION.maxLimit,
  );

  const direction = params.endingBefore ? "backward" : "forward";

  let resultItems: FileReservation[] = [];
  let hasMore = false;

  if (direction === "forward") {
    let afterCursor = reservations;
    if (params.startingAfter) {
      const cursor = decodeCursor(params.startingAfter);
      if (cursor) {
        const cursorTime = normalizeCursorSortValue(cursor.sortValue);
        afterCursor = reservations.filter(
          (r) =>
            r.createdAt.getTime() < cursorTime ||
            (r.createdAt.getTime() === cursorTime && r.id < cursor.id),
        );
      }
    }

    hasMore = afterCursor.length > limit;
    resultItems = hasMore ? afterCursor.slice(0, limit) : afterCursor;
  } else {
    let beforeCursor = reservations;
    if (params.endingBefore) {
      const cursor = decodeCursor(params.endingBefore);
      if (cursor) {
        const cursorTime = normalizeCursorSortValue(cursor.sortValue);
        beforeCursor = reservations.filter(
          (r) =>
            r.createdAt.getTime() > cursorTime ||
            (r.createdAt.getTime() === cursorTime && r.id > cursor.id),
        );
      }
    }

    const startIndex = Math.max(0, beforeCursor.length - limit);
    resultItems = beforeCursor.slice(startIndex);
    if (resultItems.length > 0) {
      const lastItem = resultItems[resultItems.length - 1]!;
      hasMore = reservations.some(
        (r) =>
          r.createdAt.getTime() < lastItem.createdAt.getTime() ||
          (r.createdAt.getTime() === lastItem.createdAt.getTime() &&
            r.id < lastItem.id),
      );
    } else {
      hasMore = false;
    }
  }

  const result: ListReservationsResult = { reservations: resultItems, hasMore };

  if (resultItems.length > 0) {
    const firstItem = resultItems[0]!;
    const lastItem = resultItems[resultItems.length - 1]!;

    if (direction === "forward") {
      if (hasMore) {
        result.nextCursor = createCursor(
          lastItem.id,
          lastItem.createdAt.getTime(),
        );
      }
      if (params.startingAfter) {
        result.prevCursor = createCursor(
          firstItem.id,
          firstItem.createdAt.getTime(),
        );
      }
    } else {
      const hasPrev = reservations.some(
        (r) =>
          r.createdAt.getTime() > firstItem.createdAt.getTime() ||
          (r.createdAt.getTime() === firstItem.createdAt.getTime() &&
            r.id > firstItem.id),
      );
      if (hasPrev) {
        result.prevCursor = createCursor(
          firstItem.id,
          firstItem.createdAt.getTime(),
        );
      }
      if (hasMore) {
        result.nextCursor = createCursor(
          lastItem.id,
          lastItem.createdAt.getTime(),
        );
      }
    }
  }

  return result;
}

/**
 * List conflicts for a project with optional status filter and pagination.
 */
export async function listConflicts(
  params: ListConflictsParams,
): Promise<ListConflictsResult> {
  const limit = Math.min(
    Math.max(1, params.limit ?? DEFAULT_PAGINATION.limit),
    DEFAULT_PAGINATION.maxLimit,
  );

  const conflicts = Array.from(conflictStore.values()).filter((conflict) => {
    if (conflict.projectId !== params.projectId) return false;
    if (params.status && conflict.status !== params.status) return false;
    return true;
  });

  // Sort by detection time (newest first)
  conflicts.sort(
    (a, b) =>
      b.detectedAt.getTime() - a.detectedAt.getTime() ||
      b.conflictId.localeCompare(a.conflictId),
  );

  const direction = params.endingBefore ? "backward" : "forward";

  let resultItems: ReservationConflictRecord[] = [];
  let hasMore = false;

  if (direction === "forward") {
    let afterCursor = conflicts;
    if (params.startingAfter) {
      const cursor = decodeCursor(params.startingAfter);
      if (cursor) {
        const cursorTime = normalizeCursorSortValue(cursor.sortValue);
        afterCursor = conflicts.filter(
          (c) =>
            c.detectedAt.getTime() < cursorTime ||
            (c.detectedAt.getTime() === cursorTime && c.conflictId < cursor.id),
        );
      }
    }

    hasMore = afterCursor.length > limit;
    resultItems = hasMore ? afterCursor.slice(0, limit) : afterCursor;
  } else {
    let beforeCursor = conflicts;
    if (params.endingBefore) {
      const cursor = decodeCursor(params.endingBefore);
      if (cursor) {
        const cursorTime = normalizeCursorSortValue(cursor.sortValue);
        beforeCursor = conflicts.filter(
          (c) =>
            c.detectedAt.getTime() > cursorTime ||
            (c.detectedAt.getTime() === cursorTime && c.conflictId > cursor.id),
        );
      }
    }

    const startIndex = Math.max(0, beforeCursor.length - limit);
    resultItems = beforeCursor.slice(startIndex);
    if (resultItems.length > 0) {
      const lastItem = resultItems[resultItems.length - 1]!;
      hasMore = conflicts.some(
        (c) =>
          c.detectedAt.getTime() < lastItem.detectedAt.getTime() ||
          (c.detectedAt.getTime() === lastItem.detectedAt.getTime() &&
            c.conflictId < lastItem.conflictId),
      );
    } else {
      hasMore = false;
    }
  }

  const result: ListConflictsResult = { conflicts: resultItems, hasMore };

  if (resultItems.length > 0) {
    const firstItem = resultItems[0]!;
    const lastItem = resultItems[resultItems.length - 1]!;

    if (direction === "forward") {
      if (hasMore) {
        result.nextCursor = createCursor(
          lastItem.conflictId,
          lastItem.detectedAt.getTime(),
        );
      }
      if (params.startingAfter) {
        result.prevCursor = createCursor(
          firstItem.conflictId,
          firstItem.detectedAt.getTime(),
        );
      }
    } else {
      const hasPrev = conflicts.some(
        (c) =>
          c.detectedAt.getTime() > firstItem.detectedAt.getTime() ||
          (c.detectedAt.getTime() === firstItem.detectedAt.getTime() &&
            c.conflictId > firstItem.conflictId),
      );
      if (hasPrev) {
        result.prevCursor = createCursor(
          firstItem.conflictId,
          firstItem.detectedAt.getTime(),
        );
      }
      if (hasMore) {
        result.nextCursor = createCursor(
          lastItem.conflictId,
          lastItem.detectedAt.getTime(),
        );
      }
    }
  }

  return result;
}

/**
 * Resolve a conflict by ID.
 */
export async function resolveConflict(
  params: ResolveConflictParams,
): Promise<ResolveConflictResult> {
  const conflict = conflictStore.get(params.conflictId);
  if (!conflict) {
    return { resolved: false, error: "Conflict not found" };
  }

  if (conflict.status === "resolved") {
    return { resolved: true, conflict };
  }

  const now = new Date();
  conflict.status = "resolved";
  conflict.resolvedAt = now;
  conflict.resolutionReason = params.reason ?? "manual";
  if (params.resolvedBy !== undefined) {
    conflict.resolvedBy = params.resolvedBy;
  } else {
    delete conflict.resolvedBy;
  }

  publishConflictEvent(conflict.projectId, "conflict.resolved", {
    conflictId: conflict.conflictId,
    projectId: conflict.projectId,
    resolution: conflict.resolutionReason,
    resolvedAt: now.toISOString(),
  });

  return { resolved: true, conflict };
}

/**
 * Get a single reservation by ID.
 *
 * @param reservationId - The reservation ID
 * @returns The reservation or null if not found
 */
export async function getReservation(
  reservationId: string,
): Promise<FileReservation | null> {
  hydrateReservationsFromDb();
  const reservation = reservationStore.get(reservationId);
  if (!reservation) {
    return null;
  }

  // Check if expired
  if (reservation.expiresAt <= new Date()) {
    return null;
  }

  return reservation;
}

// ============================================================================
// Background Cleanup
// ============================================================================

/**
 * Clean up expired reservations.
 * Called periodically by the background job.
 */
async function cleanupExpiredReservations(): Promise<number> {
  hydrateReservationsFromDb();
  const now = new Date();
  const warningThreshold = new Date(now.getTime() + EXPIRATION_WARNING_MS);
  let cleanedCount = 0;

  for (const [id, reservation] of reservationStore) {
    if (reservation.expiresAt <= now) {
      // Expired - remove it
      reservationStore.delete(id);
      deleteReservationFromDb(id);
      conflictEngine.removeReservation(reservation.projectId, id);
      cleanedCount++;

      logger.debug(
        {
          reservationId: id,
          projectId: reservation.projectId,
          agentId: reservation.agentId,
        },
        "Expired reservation cleaned up",
      );

      // Publish expiration event
      publishReservationEvent(reservation.projectId, "reservation.expired", {
        reservationId: id,
        projectId: reservation.projectId,
        requesterId: reservation.agentId,
        patterns: reservation.patterns,
        expiredAt: now.toISOString(),
      });

      resolveConflictsForReservation(
        reservation.projectId,
        id,
        "reservation_expired",
      );

      // Remove from warned set
      warnedExpiringReservations.delete(id);
    } else if (
      reservation.expiresAt <= warningThreshold &&
      !warnedExpiringReservations.has(id)
    ) {
      // About to expire - publish warning
      publishReservationEvent(reservation.projectId, "reservation.expiring", {
        reservationId: id,
        projectId: reservation.projectId,
        requesterId: reservation.agentId,
        expiresAt: reservation.expiresAt.toISOString(),
        expiresInMs: reservation.expiresAt.getTime() - now.getTime(),
      });
      warnedExpiringReservations.add(id);
    }
  }

  if (cleanedCount > 0) {
    logger.info({ cleanedCount }, "Reservation cleanup completed");
  }

  return cleanedCount;
}

/**
 * Clean up resolved conflicts that are older than the retention period.
 */
async function cleanupResolvedConflicts(): Promise<number> {
  const now = new Date();
  let cleanedCount = 0;

  for (const [id, conflict] of conflictStore) {
    if (conflict.status === "resolved" && conflict.resolvedAt) {
      const timeSinceResolved = now.getTime() - conflict.resolvedAt.getTime();
      if (timeSinceResolved > RESOLVED_CONFLICT_RETENTION_MS) {
        conflictStore.delete(id);
        cleanedCount++;
      }
    }
  }

  if (cleanedCount > 0) {
    logger.debug({ cleanedCount }, "Resolved conflict cleanup completed");
  }

  return cleanedCount;
}

/**
 * Start the background cleanup job.
 */
export function startCleanupJob(): void {
  if (cleanupInterval) {
    return; // Already running
  }

  cleanupInterval = setInterval(() => {
    cleanupExpiredReservations().catch((err) => {
      logger.error({ error: err }, "Error in reservation cleanup job");
    });
    cleanupResolvedConflicts().catch((err) => {
      logger.error({ error: err }, "Error in resolved conflict cleanup job");
    });
  }, CLEANUP_INTERVAL_MS);

  if (cleanupInterval.unref) {
    cleanupInterval.unref();
  }

  logger.info(
    { intervalMs: CLEANUP_INTERVAL_MS },
    "Reservation cleanup job started",
  );
}

/**
 * Stop the background cleanup job.
 */
export function stopCleanupJob(): void {
  if (cleanupInterval) {
    clearInterval(cleanupInterval);
    cleanupInterval = null;
    logger.info("Reservation cleanup job stopped");
  }
}

// ============================================================================
// Statistics
// ============================================================================

/**
 * Get reservation statistics.
 */
export function getReservationStats(): {
  totalActive: number;
  byProject: Record<string, number>;
  byMode: Record<ReservationMode, number>;
  averageRenewCount: number;
} {
  hydrateReservationsFromDb();
  const now = new Date();
  const active = Array.from(reservationStore.values()).filter(
    (r) => r.expiresAt > now,
  );

  const byProject: Record<string, number> = {};
  const byMode: Record<ReservationMode, number> = { exclusive: 0, shared: 0 };
  let totalRenewCount = 0;

  for (const reservation of active) {
    byProject[reservation.projectId] =
      (byProject[reservation.projectId] ?? 0) + 1;
    byMode[reservation.mode]++;
    totalRenewCount += reservation.renewCount;
  }

  return {
    totalActive: active.length,
    byProject,
    byMode,
    averageRenewCount: active.length > 0 ? totalRenewCount / active.length : 0,
  };
}

/**
 * Get conflict statistics for a specific agent.
 * Useful for agent analytics and performance tracking.
 *
 * @returns conflictRate - Percentage of conflicts relative to successful reservations.
 *   A rate > 100% means the agent caused more conflicts than successful reservations.
 */
export function getAgentConflictStats(agentId: string): {
  totalReservations: number;
  activeReservations: number;
  conflictsCaused: number;
  conflictsResolved: number;
  conflictRate: number;
} {
  hydrateReservationsFromDb();
  const now = new Date();

  // Count reservations for this agent
  const agentReservations = Array.from(reservationStore.values()).filter(
    (r) => r.agentId === agentId,
  );
  const activeReservations = agentReservations.filter(
    (r) => r.expiresAt > now,
  ).length;

  // Count conflicts caused by this agent (they requested and conflicted)
  const conflictsCaused = Array.from(conflictStore.values()).filter(
    (c) => c.requesterId === agentId,
  ).length;

  // Count conflicts resolved by this agent
  const conflictsResolved = Array.from(conflictStore.values()).filter(
    (c) => c.status === "resolved" && c.resolvedBy === agentId,
  ).length;

  // Calculate conflict rate as a ratio of conflicts to successful reservations.
  // Note: This is "conflicts per reservation" rather than "failed attempt rate"
  // because one failed attempt can cause multiple conflict records if it
  // overlaps with multiple existing reservations. A rate > 100% is possible
  // if conflicts outnumber successful reservations.
  //
  // Edge case: If agent has no successful reservations but has conflicts,
  // we return 100% per conflict to indicate high conflict rate.
  let conflictRate: number;
  if (agentReservations.length > 0) {
    conflictRate = (conflictsCaused / agentReservations.length) * 100;
  } else if (conflictsCaused > 0) {
    // All attempts failed - return 100% per conflict as a high-conflict indicator
    conflictRate = conflictsCaused * 100;
  } else {
    // No reservations and no conflicts
    conflictRate = 0;
  }

  return {
    totalReservations: agentReservations.length,
    activeReservations,
    conflictsCaused,
    conflictsResolved,
    conflictRate,
  };
}

/**
 * Get the count of currently-active (open) reservation conflicts involving an agent.
 *
 * This is intended for operational health scoring (bd-1x215), where we want a
 * simple "how many conflicts are happening right now?" number.
 */
export function getActiveReservationConflictCount(agentId: string): number {
  let count = 0;
  for (const conflict of conflictStore.values()) {
    if (conflict.status !== "open") continue;
    if (conflict.requesterId === agentId) {
      count++;
      continue;
    }
    if (conflict.conflict.existingReservation.requesterId === agentId) {
      count++;
    }
  }
  return count;
}

// ============================================================================
// Testing Utilities (only for tests)
// ============================================================================

/**
 * Clear all reservations (both in-memory and SQLite). Only for testing.
 */
export function _clearAllReservations(): void {
  // Remove all reservations from conflict engine first
  for (const [id, reservation] of reservationStore) {
    conflictEngine.removeReservation(reservation.projectId, id);
  }
  reservationStore.clear();
  warnedExpiringReservations.clear();
  conflictStore.clear();
  reservationsHydrated = true;
  try {
    ensureReservationTable();
    sqlite.query(`DELETE FROM file_reservations`).run();
  } catch {
    // Ignore if sqlite is mocked
  }
}

/**
 * Evict only in-memory reservation cache to test SQLite hydration on restart.
 */
export function _evictReservationCacheForTesting(): void {
  for (const [id, reservation] of reservationStore) {
    conflictEngine.removeReservation(reservation.projectId, id);
  }
  reservationStore.clear();
  warnedExpiringReservations.clear();
  reservationsHydrated = false;
}

/**
 * Get the raw reservation store. Only for testing.
 */
export function _getReservationStore(): Map<string, FileReservation> {
  return reservationStore;
}
