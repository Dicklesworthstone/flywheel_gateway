/**
 * RU Sweep Service - Agent Sweep Orchestration.
 *
 * Runs RU's understanding and commit-planning workflow for registered checkouts.
 * Auto-approved sweeps authorize a complete fresh apply run. Other sweeps retain
 * plan previews; upstream RU cannot safely replay a separately reviewed plan.
 */

import { createHash } from "node:crypto";
import { mkdir, realpath, stat } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { type Subprocess, spawn } from "bun";
import { and, count, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db";
import {
  agentSweepLogs,
  agentSweepPlans,
  agentSweepSessions,
  fleetRepos,
} from "../db/schema";
import { getCorrelationId } from "../middleware/correlation";
import {
  findFleetCheckoutConflict,
  hasLocalFleetProcessScope,
  inspectFleetProcess,
  inspectFleetProcessGroup,
  readFleetProcessScope,
  readFleetProcessStartTicks,
  parseFleetSweepRepositoryPaths as reservationPaths,
} from "./fleet-checkout-claims";
import { logger } from "./logger";
import { isMaintenanceActive } from "./maintenance.service";
import {
  publishSweepCancelled,
  publishSweepCompleted,
  publishSweepCreated,
  publishSweepFailed,
  publishSweepInterrupted,
  publishSweepPlanCreated,
  publishSweepPlanRejected,
  publishSweepProgress,
  publishSweepStarted,
} from "./ru-events";
import type { FleetRepo } from "./ru-fleet.service";

// ============================================================================
// Types
// ============================================================================

export type SweepPhase =
  | "phase1_analysis"
  | "phase2_planning"
  | "phase3_execution";

export type SweepStatus =
  | "pending"
  | "running"
  | "paused"
  | "interrupted"
  | "completed"
  | "failed"
  | "cancelled";

export type PlanApprovalStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "auto_approved";

export type PlanExecutionStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "skipped";

export type RiskLevel = "low" | "medium" | "high" | "critical";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface SweepConfig {
  /** Target repos: array of repo IDs or "*" for all */
  targetRepos: string[] | "*";
  /** Parallelism for operations (default: 1) */
  parallelism?: number;
  /** Generate previews without RU commit execution */
  dryRun?: boolean;
  /** Authorize a fresh RU apply workflow without reviewing its generated plan */
  autoApprove?: boolean;
  /** Phase 1 timeout in seconds (default: 300) */
  phase1Timeout?: number;
  /** Phase 2 timeout in seconds (default: 600) */
  phase2Timeout?: number;
  /** Phase 3 timeout in seconds (default: 300) */
  phase3Timeout?: number;
}

export interface SweepSession {
  id: string;
  targetRepos: string;
  repoCount: number;
  config: SweepConfig | null;
  parallelism: number;
  currentPhase: SweepPhase | null;
  phase1CompletedAt: Date | null;
  phase2CompletedAt: Date | null;
  phase3CompletedAt: Date | null;
  status: SweepStatus;
  reposAnalyzed: number;
  reposPlanned: number;
  reposExecuted: number;
  reposFailed: number;
  reposSkipped: number;
  startedAt: Date | null;
  completedAt: Date | null;
  totalDurationMs: number | null;
  slbApprovalRequired: boolean;
  slbApprovalId: string | null;
  slbApprovedBy: string | null;
  slbApprovedAt: Date | null;
  triggeredBy: string | null;
  notes: string | null;
  createdAt: Date;
  updatedAt: Date | null;
}

export interface SweepPlan {
  id: string;
  sessionId: string | null;
  repoId: string | null;
  repoFullName: string;
  planJson: string;
  planVersion: number;
  actionCount: number | null;
  estimatedDurationMs: number | null;
  riskLevel: RiskLevel | null;
  commitActions: number;
  releaseActions: number;
  branchActions: number;
  prActions: number;
  otherActions: number;
  validatedAt: Date | null;
  validationResult: string | null;
  validationErrors: string | null;
  approvalStatus: PlanApprovalStatus;
  approvedBy: string | null;
  approvedAt: Date | null;
  rejectedReason: string | null;
  executionStatus: PlanExecutionStatus | null;
  executedAt: Date | null;
  executionResult: string | null;
  createdAt: Date;
  updatedAt: Date | null;
}

export interface SweepLog {
  id: string;
  sessionId: string | null;
  planId: string | null;
  repoId: string | null;
  phase: string;
  level: LogLevel;
  message: string;
  data: unknown;
  timestamp: Date;
  durationMs: number | null;
  actionType: string | null;
  actionIndex: number | null;
}

export interface SweepSessionWithDetails extends SweepSession {
  plans: SweepPlan[];
  logs: SweepLog[];
}

export class SweepStateError extends Error {}

export class SweepUnavailableError extends Error {
  readonly code = "RU_SWEEP_UNAVAILABLE";
  constructor() {
    super(
      "Fleet sweeps are unavailable while the gateway is draining or in maintenance",
    );
  }
}

export class SweepOwnershipError extends Error {
  readonly code = "RU_SWEEP_OWNER_UNAVAILABLE";
  constructor() {
    super(
      "This gateway does not own the running sweep. Its worker must be inspected before cancellation can be confirmed.",
    );
  }
}

const SWEEP_INTERRUPTION_REASON =
  "The RU workflow was interrupted. Detached agent cleanup and repository changes require inspection before this work can be considered stopped.";

export class SweepStopUnconfirmedError extends Error {
  readonly code = "RU_SWEEP_STOP_UNCONFIRMED";
  constructor() {
    super(SWEEP_INTERRUPTION_REASON);
  }
}

export class SweepConflictError extends Error {
  readonly code = "RU_SWEEP_CHECKOUT_BUSY";
  constructor() {
    super(
      "An unfinished fleet sync or sweep reserves a selected checkout. Inspect and resolve that operation before starting overlapping work.",
    );
  }
}

export class SweepRecoveryError extends Error {
  constructor(
    readonly code:
      | "RU_SWEEP_RECOVERY_BLOCKED"
      | "RU_SWEEP_RECOVERY_CONFLICT"
      | "RU_SWEEP_RECOVERY_INVALID",
    message: string,
    readonly status: 400 | 409 = 409,
  ) {
    super(message);
  }
}

export interface SweepRecoveryResolution {
  actor: string;
  reviewedAt: string;
  notes: string;
  acknowledgeStopped: true;
  previousStatus: "interrupted";
}

export interface SweepRecoveryInspection {
  sessionId: string;
  expectedRevision: string;
  state: "blocked" | "recoverable" | "review_required" | "resolved";
  reason: string;
  repositoryPaths: string[];
  execution?: {
    owner: "alive" | "absent" | "settled" | "unknown";
    processes: "alive" | "absent" | "unknown" | "not_dispatched";
    dispatchPending: boolean;
    recordedProcessCount: number;
  };
  resolution?: SweepRecoveryResolution;
}

export class SweepCapabilityError extends Error {
  readonly code = "RU_SWEEP_REVIEW_UNSUPPORTED";
  constructor() {
    super(
      "RU cannot apply a saved, reviewed agent-sweep plan. Its apply mode generates a new plan, and resume skips completed repositories. Review this preview manually or start a separate auto-approved sweep to authorize a fresh workflow.",
    );
  }
}

interface SweepOwner {
  controller: AbortController;
  completion: Promise<void>;
  worker?: Promise<void>;
  claimed: boolean;
  interrupted: boolean;
  unsettledRepositories: Set<string>;
}

interface StoredSweepConfig extends SweepConfig {
  /** Computed by the gateway; caller-supplied snapshots are never trusted. */
  repositoryPaths?: Record<string, string>;
  executionReceipt?: SweepExecutionReceipt;
  recoveryResolution?: SweepRecoveryResolution;
}

const sweepProcessIdentitySchema = z.object({
  pid: z.number().int().positive(),
  bootId: z.string().min(1).max(128).nullable(),
  startTicks: z.string().regex(/^\d+$/).nullable(),
  pidNamespace: z.string().min(1).max(128).nullable(),
});
const sweepExecutionReceiptSchema = z
  .object({
    version: z.literal(1),
    owner: sweepProcessIdentitySchema
      .extend({
        instanceId: z.string().min(1).max(128),
        hostname: z.string().min(1).max(255),
      })
      .strict(),
    dispatches: z.array(
      z
        .object({
          repoId: z.string().min(1),
          startedAt: z.string().datetime(),
          process: sweepProcessIdentitySchema
            .extend({ processGroupId: z.number().int().min(2).nullable() })
            .strict()
            .nullable(),
        })
        .strict(),
    ),
    interruption: z
      .object({
        reason: z.literal("owner_absent"),
        recordedBy: z.string().min(1).max(200),
        recordedAt: z.string().datetime(),
      })
      .strict()
      .optional(),
  })
  .strict();

type SweepExecutionReceipt = z.infer<typeof sweepExecutionReceiptSchema>;

const sweepProcessOwner: SweepExecutionReceipt["owner"] = {
  instanceId: crypto.randomUUID(),
  hostname: hostname(),
  pid: process.pid,
  ...readFleetProcessScope(),
  startTicks: readFleetProcessStartTicks(process.pid),
};

function createSweepExecutionReceipt(): SweepExecutionReceipt {
  return { version: 1, owner: { ...sweepProcessOwner }, dispatches: [] };
}

/** Every recorded dispatch must belong to the original reserved target set. */
function parseSweepExecutionReceipt(
  session: typeof agentSweepSessions.$inferSelect,
): SweepExecutionReceipt | null {
  const parsed = sweepExecutionReceiptSchema.safeParse(
    (session.config as StoredSweepConfig | null)?.executionReceipt,
  );
  if (!parsed.success) return null;
  const paths = reservationPaths(session);
  if (!paths) return null;
  const seen = new Set<string>();
  for (const dispatch of parsed.data.dispatches) {
    if (!Object.hasOwn(paths, dispatch.repoId) || seen.has(dispatch.repoId))
      return null;
    seen.add(dispatch.repoId);
    if (
      dispatch.process &&
      (dispatch.process.bootId !== parsed.data.owner.bootId ||
        dispatch.process.pidNamespace !== parsed.data.owner.pidNamespace)
    )
      return null;
  }
  return parsed.data;
}

function isCurrentSweepOwner(receipt: SweepExecutionReceipt): boolean {
  return (
    receipt.owner.instanceId === sweepProcessOwner.instanceId &&
    receipt.owner.hostname === sweepProcessOwner.hostname &&
    receipt.owner.pid === sweepProcessOwner.pid &&
    receipt.owner.bootId === sweepProcessOwner.bootId &&
    receipt.owner.startTicks === sweepProcessOwner.startTicks &&
    receipt.owner.pidNamespace === sweepProcessOwner.pidNamespace
  );
}

/** A dispatch receipt must commit before the process it authorizes can start. */
function updateSweepExecutionReceipt(
  sessionId: string,
  update: (receipt: SweepExecutionReceipt) => SweepExecutionReceipt,
): void {
  db.transaction(
    (tx) => {
      const session = tx
        .select()
        .from(agentSweepSessions)
        .where(eq(agentSweepSessions.id, sessionId))
        .get();
      const receipt = session ? parseSweepExecutionReceipt(session) : null;
      if (
        session?.status !== "running" ||
        !receipt ||
        !isCurrentSweepOwner(receipt) ||
        receipt.interruption ||
        !activeSweeps.get(sessionId)?.claimed
      )
        throw new SweepOwnershipError();
      tx.update(agentSweepSessions)
        .set({
          config: {
            ...getSweepConfig(session),
            executionReceipt: update(receipt),
          },
          updatedAt: new Date(),
        })
        .where(eq(agentSweepSessions.id, sessionId))
        .run();
    },
    { behavior: "immediate" },
  );
}

const activeSweeps = new Map<string, SweepOwner>();
let sweepAdmissionsClosed = false;

function assertSweepAvailable(): void {
  if (sweepAdmissionsClosed || isMaintenanceActive()) {
    throw new SweepUnavailableError();
  }
}

function assertSweepAdmission(owner: SweepOwner): void {
  throwIfCancelled(owner.controller.signal);
  assertSweepAvailable();
}

/** Register preparation before its first await and retain ownership through every worker. */
function ownSweepAdmission<T>(
  sessionId: string,
  prepare: (owner: SweepOwner) => Promise<T>,
): Promise<T> {
  assertSweepAvailable();
  if (activeSweeps.has(sessionId)) {
    throw new SweepStateError(
      "This sweep already has a local operation in progress",
    );
  }
  const owner: SweepOwner = {
    controller: new AbortController(),
    completion: Promise.resolve(),
    claimed: false,
    interrupted: false,
    unsettledRepositories: new Set(),
  };
  activeSweeps.set(sessionId, owner);
  const operation = Promise.resolve().then(() => {
    assertSweepAdmission(owner);
    return prepare(owner);
  });
  owner.completion = operation
    .then(
      () => owner.worker,
      () => {
        requestSweepStop(sessionId, owner);
        return owner.worker;
      },
    )
    .then(() => finishSweepOwnerCancellation(sessionId, owner))
    .finally(() => {
      if (activeSweeps.get(sessionId) === owner) activeSweeps.delete(sessionId);
    });
  void owner.completion.catch((error) => {
    logger.error({ sessionId, error }, "Sweep ownership cleanup failed");
  });
  return operation;
}

function hasNoExecutableWorker(
  session: typeof agentSweepSessions.$inferSelect,
): boolean {
  if (session.status === "pending") {
    return (
      session.startedAt === null &&
      session.currentPhase === null &&
      session.phase1CompletedAt === null &&
      session.phase2CompletedAt === null &&
      session.phase3CompletedAt === null
    );
  }
  return (
    session.status === "paused" &&
    session.phase2CompletedAt !== null &&
    session.phase3CompletedAt === null &&
    getSweepConfig(session).autoApprove !== true
  );
}

export function getSweepExecutionState(sessionId: string): {
  localOwner: boolean;
  cancellationAvailable: boolean;
  interruptionReason?: string;
} {
  const session = db
    .select()
    .from(agentSweepSessions)
    .where(eq(agentSweepSessions.id, sessionId))
    .get();
  const owner = activeSweeps.get(sessionId);
  const localOwner = owner?.claimed === true;
  const interrupted =
    session?.status === "interrupted" || owner?.interrupted === true;
  const unavailableOwner = session?.status === "running" && !localOwner;
  return {
    localOwner,
    cancellationAvailable:
      !!session &&
      !interrupted &&
      ["pending", "running", "paused"].includes(session.status) &&
      (localOwner
        ? !owner?.controller.signal.aborted
        : hasNoExecutableWorker(session)),
    ...(interrupted
      ? { interruptionReason: SWEEP_INTERRUPTION_REASON }
      : unavailableOwner
        ? { interruptionReason: new SweepOwnershipError().message }
        : {}),
  };
}

function inspectSweepExecution(
  sessionId: string,
  receipt: SweepExecutionReceipt,
): NonNullable<SweepRecoveryInspection["execution"]> {
  const owner =
    isCurrentSweepOwner(receipt) && !activeSweeps.has(sessionId)
      ? "settled"
      : receipt.owner.startTicks === null ||
          receipt.owner.hostname !== hostname() ||
          !hasLocalFleetProcessScope(receipt.owner)
        ? "unknown"
        : inspectFleetProcess(receipt.owner);
  const dispatchPending = receipt.dispatches.some(
    (dispatch) => dispatch.process === null,
  );
  let processes: NonNullable<
    SweepRecoveryInspection["execution"]
  >["processes"] =
    receipt.dispatches.length === 0
      ? "not_dispatched"
      : dispatchPending
        ? "unknown"
        : "absent";
  let recordedProcessCount = 0;
  for (const dispatch of receipt.dispatches) {
    if (!dispatch.process) continue;
    recordedProcessCount++;
    const child = inspectFleetProcess(dispatch.process);
    const group = inspectFleetProcessGroup(dispatch.process);
    if (child === "alive" || group === "alive") processes = "alive";
    else if (
      processes !== "alive" &&
      (child === "unknown" || group === "unknown")
    )
      processes = "unknown";
  }
  return { owner, processes, dispatchPending, recordedProcessCount };
}

function recoveryInspection(
  session: typeof agentSweepSessions.$inferSelect,
): SweepRecoveryInspection {
  const locallyOwned = activeSweeps.has(session.id);
  const paths = reservationPaths(session);
  const receipt = parseSweepExecutionReceipt(session);
  const rawReceipt = (session.config as StoredSweepConfig | null)
    ?.executionReceipt;
  const malformedReceipt =
    rawReceipt !== undefined && rawReceipt !== null && !receipt;
  const storedResolution = (session.config as StoredSweepConfig | null)
    ?.recoveryResolution;
  const resolution =
    storedResolution &&
    typeof storedResolution.actor === "string" &&
    storedResolution.actor.trim().length > 0 &&
    typeof storedResolution.notes === "string" &&
    storedResolution.notes.trim().length > 0 &&
    typeof storedResolution.reviewedAt === "string" &&
    Number.isFinite(Date.parse(storedResolution.reviewedAt)) &&
    storedResolution.acknowledgeStopped === true &&
    storedResolution.previousStatus === "interrupted"
      ? storedResolution
      : undefined;
  // A recorded final review is durable history, independent of which gateway
  // later reads it or whether an unrelated process reuses an old PID.
  const execution =
    receipt && !(session.status === "failed" && resolution)
      ? inspectSweepExecution(session.id, receipt)
      : undefined;
  const expectedRevision = createHash("sha256")
    .update(JSON.stringify({ session, locallyOwned, execution }))
    .digest("hex");
  let state: SweepRecoveryInspection["state"] = "blocked";
  let reason: string;
  if (locallyOwned) {
    reason =
      "This gateway still owns sweep preparation or a worker. Wait for every local operation to settle before reviewing recovery.";
  } else if (session.status === "failed" && resolution) {
    state = "resolved";
    reason =
      "An administrator reviewed the interrupted workflow. It remains failed; its checkout reservation has been released without replay or rollback.";
  } else if (malformedReceipt) {
    reason =
      "The saved sweep execution receipt is malformed or inconsistent with its original targets. Preserve it for investigation; recovery cannot overwrite this evidence.";
  } else if (!paths) {
    reason =
      "The sweep has no reliable original checkout snapshot. Its reservation cannot be released through this API.";
  } else if (session.status === "running") {
    if (!receipt) {
      reason =
        "The running sweep has no durable ownership receipt. This API cannot establish that its gateway worker stopped.";
    } else if (receipt.interruption) {
      reason =
        "The saved interruption receipt conflicts with the running sweep. Preserve it for investigation.";
    } else if (execution?.owner === "absent") {
      state = "recoverable";
      reason =
        execution.processes === "alive"
          ? "The recorded gateway owner has exited, but an RU process or process group is still alive. Marking this sweep interrupted preserves its checkout reservation; final review remains blocked while that process is alive."
          : "The recorded gateway owner has exited. This sweep can be marked interrupted without replaying work or releasing its checkout reservation. RU and detached agent effects still require a separate review.";
    } else if (execution?.owner === "unknown") {
      reason =
        "The recorded gateway owner's host, boot, PID namespace, or process start identity cannot be verified here. A running sweep cannot be recovered without proof that its owner exited.";
    } else {
      reason =
        "The gateway process that admitted this running sweep has not exited. Recovery cannot take over or release its checkout reservation.";
    }
  } else if (session.status === "interrupted") {
    if (execution?.owner === "alive") {
      reason =
        "The recorded gateway owner is still alive. Wait for its worker to settle on the originating gateway before reviewing recovery.";
    } else if (execution?.processes === "alive") {
      reason =
        "A recorded RU process or process group is still alive. Recovery does not terminate it and cannot release its checkout reservation.";
    } else {
      state = "review_required";
      reason =
        execution?.dispatchPending ||
        execution?.processes === "unknown" ||
        execution?.owner === "unknown"
          ? "Some execution could not be verified, including any dispatch without a saved child identity. Inspect the originating gateway, all RU and detached agent sessions, and repository changes; explicitly confirm that all work stopped before releasing this reservation."
          : "Inspect all RU and detached agent sessions and the affected repository changes. An administrator must explicitly confirm they have stopped before releasing this reservation.";
    }
  } else {
    reason =
      "Only an abandoned running sweep or an interrupted sweep can be recovered here.";
  }
  return {
    sessionId: session.id,
    expectedRevision,
    state,
    reason,
    repositoryPaths: paths ? [...new Set(Object.values(paths))].sort() : [],
    ...(execution ? { execution } : {}),
    ...(resolution ? { resolution } : {}),
  };
}

/** Read-only identity and process probes; never signal, restart, or relabel work. */
export function inspectSweepRecovery(
  sessionId: string,
): SweepRecoveryInspection {
  const session = db
    .select()
    .from(agentSweepSessions)
    .where(eq(agentSweepSessions.id, sessionId))
    .get();
  if (!session) throw new Error(`Sweep session not found: ${sessionId}`);
  return recoveryInspection(session);
}

/** Record proven gateway loss without claiming its RU or detached agents stopped. */
export async function recoverAbandonedSweepSession(
  sessionId: string,
  input: { expectedRevision: string },
  actor: string,
): Promise<SweepRecoveryInspection> {
  if (
    typeof input.expectedRevision !== "string" ||
    !/^[a-f0-9]{64}$/.test(input.expectedRevision) ||
    typeof actor !== "string" ||
    actor.trim().length === 0 ||
    actor.trim().length > 200
  )
    throw new SweepRecoveryError(
      "RU_SWEEP_RECOVERY_INVALID",
      "Recovery requires a current inspection revision and an identified administrator.",
      400,
    );
  const result = db.transaction(
    (tx) => {
      const session = tx
        .select()
        .from(agentSweepSessions)
        .where(eq(agentSweepSessions.id, sessionId))
        .get();
      if (!session) throw new Error(`Sweep session not found: ${sessionId}`);
      const inspection = recoveryInspection(session);
      if (input.expectedRevision !== inspection.expectedRevision)
        throw new SweepRecoveryError(
          "RU_SWEEP_RECOVERY_CONFLICT",
          "Sweep ownership or execution evidence changed. Inspect it again before recovery.",
        );
      const receipt = parseSweepExecutionReceipt(session);
      if (
        inspection.state !== "recoverable" ||
        inspection.execution?.owner !== "absent" ||
        !receipt
      )
        throw new SweepRecoveryError(
          "RU_SWEEP_RECOVERY_BLOCKED",
          inspection.reason,
        );
      const interruption: NonNullable<SweepExecutionReceipt["interruption"]> = {
        reason: "owner_absent",
        recordedBy: actor.trim(),
        recordedAt: new Date().toISOString(),
      };
      const updated = tx
        .update(agentSweepSessions)
        .set({
          status: "interrupted",
          notes:
            "The recorded gateway owner exited before recording an outcome. RU and detached agent effects remain unresolved; the original checkout reservations are retained.",
          config: {
            ...getSweepConfig(session),
            executionReceipt: { ...receipt, interruption },
          },
          completedAt: null,
          totalDurationMs: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(agentSweepSessions.id, sessionId),
            eq(agentSweepSessions.status, "running"),
          ),
        )
        .returning()
        .get();
      if (!updated)
        throw new SweepRecoveryError(
          "RU_SWEEP_RECOVERY_CONFLICT",
          "The sweep changed before abandoned execution could be recorded.",
        );
      tx.insert(agentSweepLogs)
        .values({
          id: generateId("log_"),
          sessionId,
          phase: "recovery",
          level: "warn",
          message:
            "Abandoned running sweep marked interrupted; no work was replayed and checkout reservations remain held",
          data: {
            action: "sweep.recover_abandoned",
            expectedRevision: input.expectedRevision,
            execution: inspection.execution,
            ...interruption,
          },
          timestamp: new Date(),
        })
        .run();
      return recoveryInspection(updated);
    },
    { behavior: "immediate" },
  );
  publishSweepInterrupted(sessionId, SWEEP_INTERRUPTION_REASON);
  logger.warn(
    { sessionId, actor: actor.trim() },
    "Abandoned sweep marked interrupted; reservations retained",
  );
  return result;
}

/** Close only an explicitly reviewed interruption; never resume or roll back work. */
export async function reconcileSweepSession(
  sessionId: string,
  input: { expectedRevision: string; notes: string; acknowledgeStopped: true },
  actor: string,
): Promise<SweepRecoveryInspection> {
  if (
    input.acknowledgeStopped !== true ||
    typeof input.expectedRevision !== "string" ||
    !/^[a-f0-9]{64}$/.test(input.expectedRevision) ||
    typeof input.notes !== "string" ||
    input.notes.trim().length === 0 ||
    input.notes.trim().length > 2000 ||
    typeof actor !== "string" ||
    actor.trim().length === 0 ||
    actor.trim().length > 200
  ) {
    throw new SweepRecoveryError(
      "RU_SWEEP_RECOVERY_INVALID",
      "Recovery requires a current inspection revision, review notes, an identified administrator, and explicit confirmation that workers have stopped.",
      400,
    );
  }
  const result = db.transaction(
    (tx) => {
      const session = tx
        .select()
        .from(agentSweepSessions)
        .where(eq(agentSweepSessions.id, sessionId))
        .get();
      if (!session) throw new Error(`Sweep session not found: ${sessionId}`);
      const inspection = recoveryInspection(session);
      if (activeSweeps.has(sessionId)) {
        throw new SweepRecoveryError(
          "RU_SWEEP_RECOVERY_BLOCKED",
          inspection.reason,
        );
      }
      if (input.expectedRevision !== inspection.expectedRevision) {
        throw new SweepRecoveryError(
          "RU_SWEEP_RECOVERY_CONFLICT",
          "Sweep state changed since inspection. Inspect it again before recording a review.",
        );
      }
      if (inspection.state !== "review_required") {
        throw new SweepRecoveryError(
          "RU_SWEEP_RECOVERY_BLOCKED",
          inspection.reason,
        );
      }
      const now = new Date();
      const resolution: SweepRecoveryResolution = {
        actor: actor.trim(),
        reviewedAt: now.toISOString(),
        notes: input.notes.trim(),
        acknowledgeStopped: true,
        previousStatus: "interrupted",
      };
      const updated = tx
        .update(agentSweepSessions)
        .set({
          status: "failed",
          completedAt: now,
          totalDurationMs: session.startedAt
            ? now.getTime() - session.startedAt.getTime()
            : 0,
          notes: `Interrupted workflow reviewed by ${resolution.actor}: ${resolution.notes}`,
          config: {
            ...getSweepConfig(session),
            recoveryResolution: resolution,
          },
          updatedAt: now,
        })
        .where(
          and(
            eq(agentSweepSessions.id, sessionId),
            eq(agentSweepSessions.status, "interrupted"),
          ),
        )
        .returning()
        .get();
      if (!updated)
        throw new SweepRecoveryError(
          "RU_SWEEP_RECOVERY_CONFLICT",
          "Sweep state changed during recovery review.",
        );
      tx.insert(agentSweepLogs)
        .values({
          id: generateId("log_"),
          sessionId,
          phase: "recovery",
          level: "warn",
          message:
            "Interrupted sweep closed as failed after administrator review; no work was replayed or rolled back",
          data: {
            action: "sweep.reconcile",
            expectedRevision: input.expectedRevision,
            execution: inspection.execution,
            ...resolution,
          },
          timestamp: now,
        })
        .run();
      return recoveryInspection(updated);
    },
    { behavior: "immediate" },
  );
  publishSweepFailed(
    sessionId,
    "Interrupted workflow closed as failed after administrator review",
  );
  logger.info(
    { sessionId, actor: actor.trim() },
    "Sweep recovery review recorded",
  );
  return result;
}

/** Close admission permanently and drain every admitted local lifetime. */
export async function stopFleetSweeps(): Promise<void> {
  sweepAdmissionsClosed = true;
  const entries = [...activeSweeps.entries()];
  const owners = entries.map(([, owner]) => owner);
  for (const [sessionId, owner] of entries) requestSweepStop(sessionId, owner);
  const results = await Promise.allSettled(
    owners.map((owner) => owner.completion),
  );
  const failed = results.find((result) => result.status === "rejected");
  if (failed?.status === "rejected") throw failed.reason;
  await Promise.all(
    entries.map(([sessionId, owner]) =>
      finishSweepOwnerCancellation(sessionId, owner),
    ),
  );
  if (owners.some((owner) => owner.interrupted))
    throw new SweepStopUnconfirmedError();
}

function requestSweepStop(sessionId: string, owner: SweepOwner): void {
  // A process may have exited while its result/artifacts are still being read.
  // Cancellation cannot erase a dispatched workflow that has no durable result.
  if (owner.unsettledRepositories.size > 0) markSweepInterrupted(sessionId);
  else owner.controller.abort();
}

async function finishSweepOwnerCancellation(
  sessionId: string,
  owner: SweepOwner,
): Promise<void> {
  if (!owner.claimed || !owner.controller.signal.aborted || owner.interrupted)
    return;
  const session = db
    .select()
    .from(agentSweepSessions)
    .where(eq(agentSweepSessions.id, sessionId))
    .get();
  if (session && ["pending", "running", "paused"].includes(session.status)) {
    const receipt = parseSweepExecutionReceipt(session);
    if (
      session.status === "running" &&
      (!receipt || !isCurrentSweepOwner(receipt))
    )
      return;
    await markSweepCancelled(sessionId, session.status);
  }
}

// ============================================================================
// Helpers
// ============================================================================

/**
 * Generate a cryptographically secure random ID.
 */
function generateId(prefix: string, length = 12): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  const randomBytes = new Uint8Array(length);
  crypto.getRandomValues(randomBytes);
  let result = "";
  for (let i = 0; i < length; i++) {
    const byte = randomBytes[i] ?? 0;
    result += chars.charAt(byte % chars.length);
  }
  return `${prefix}${result}`;
}

const MAX_LOG_BYTES = 5 * 1024 * 1024;

/**
 * Safely read a stream up to a limit, draining excess to avoid pipe blocking.
 */
async function readStreamSafe(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string> {
  const reader = stream.getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  const decoder = new TextDecoder();
  let content = "";
  let capturedBytes = 0;
  let truncated = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      const remaining = Math.max(0, maxBytes - capturedBytes);
      const captured = value.subarray(0, remaining);
      capturedBytes += captured.length;
      truncated ||= captured.length < value.length;
      content += decoder.decode(captured, { stream: true });
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }

  content += decoder.decode();
  return truncated ? `${content}\n[TRUNCATED]` : content;
}

function throwIfCancelled(signal: AbortSignal): void {
  if (signal.aborted) throw new Error("Agent sweep cancelled");
}

function assertSweepOwnership(sessionId: string, signal: AbortSignal): void {
  throwIfCancelled(signal);
  const owner = activeSweeps.get(sessionId);
  if (!owner?.claimed || owner.controller.signal !== signal)
    throw new SweepOwnershipError();
  const session = db
    .select()
    .from(agentSweepSessions)
    .where(eq(agentSweepSessions.id, sessionId))
    .get();
  if (session?.status !== "running") {
    throw new SweepStateError(
      "The sweep no longer permits subprocess dispatch",
    );
  }
  const receipt = parseSweepExecutionReceipt(session);
  if (!receipt || !isCurrentSweepOwner(receipt) || receipt.interruption)
    throw new SweepOwnershipError();
}

function assertSweepDispatch(sessionId: string, signal: AbortSignal): void {
  assertSweepOwnership(sessionId, signal);
  assertSweepAvailable();
}

function markSweepInterrupted(sessionId: string): void {
  const owner = activeSweeps.get(sessionId);
  if (owner) owner.interrupted = true;
  try {
    const changed = db.transaction(
      (tx) => {
        const session = tx
          .select()
          .from(agentSweepSessions)
          .where(eq(agentSweepSessions.id, sessionId))
          .get();
        const receipt = session ? parseSweepExecutionReceipt(session) : null;
        if (!receipt || !isCurrentSweepOwner(receipt) || receipt.interruption)
          return false;
        const changed = tx
          .update(agentSweepSessions)
          .set({
            status: "interrupted",
            notes: SWEEP_INTERRUPTION_REASON,
            completedAt: null,
            totalDurationMs: null,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(agentSweepSessions.id, sessionId),
              eq(agentSweepSessions.status, "running"),
            ),
          )
          .returning({ id: agentSweepSessions.id })
          .get();
        if (!changed) return false;
        tx.insert(agentSweepLogs)
          .values({
            id: generateId("log_"),
            sessionId,
            phase: "sweep",
            level: "error",
            message: SWEEP_INTERRUPTION_REASON,
            data: { code: "RU_SWEEP_STOP_UNCONFIRMED" },
            timestamp: new Date(),
          })
          .run();
        return true;
      },
      { behavior: "immediate" },
    );
    if (changed) publishSweepInterrupted(sessionId, SWEEP_INTERRUPTION_REASON);
  } catch (error) {
    // An unchanged running row still blocks overlapping work after a restart.
    logger.error({ sessionId, error }, "Could not persist sweep interruption");
  }
  owner?.controller.abort();
}

/** Drain both pipes while the process runs, with gateway-enforced deadlines. */
async function runSweepCommand(
  sessionId: string,
  repoId: string,
  args: string[],
  timeoutSeconds: number,
  signal: AbortSignal,
  env: Record<string, string | undefined>,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  // No await may separate this final ownership/admission check from spawn.
  assertSweepDispatch(sessionId, signal);
  updateSweepExecutionReceipt(sessionId, (receipt) => {
    if (receipt.dispatches.some((dispatch) => dispatch.repoId === repoId))
      throw new SweepStateError(
        "A sweep cannot replay a recorded repository dispatch",
      );
    return {
      ...receipt,
      dispatches: [
        ...receipt.dispatches,
        { repoId, startedAt: new Date().toISOString(), process: null },
      ],
    };
  });
  activeSweeps.get(sessionId)?.unsettledRepositories.add(repoId);
  let proc: Subprocess<"ignore", "pipe", "pipe">;
  try {
    proc = spawn(["ru", "agent-sweep", ...args], {
      env,
      detached: process.platform !== "win32",
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (error) {
    // A dispatch intent without a child receipt remains uncertain after loss.
    // Preserve that fact instead of releasing the checkout as a clean failure.
    logger.error(
      { sessionId, repoId, error },
      "RU dispatch has no child receipt",
    );
    markSweepInterrupted(sessionId);
    throw new SweepStopUnconfirmedError();
  }
  const outputController = new AbortController();
  let stopped: Error | undefined;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  const sendSignal = (name: "SIGTERM" | "SIGKILL") => {
    // RU's TERM trap cleans up tmux sessions outside this process group.
    if (process.platform !== "win32") {
      try {
        process.kill(-proc.pid, name);
        return;
      } catch {
        // The group may already have exited.
      }
    }
    if (proc.exitCode === null) {
      try {
        proc.kill(name);
      } catch {
        /* Exit may have raced this signal. */
      }
    }
  };
  const stop = (error: Error) => {
    if (stopped) return;
    stopped = error;
    markSweepInterrupted(sessionId);
    sendSignal("SIGTERM");
    graceTimer = setTimeout(() => {
      sendSignal("SIGKILL");
      outputController.abort();
    }, 2_000);
  };
  const cancel = () => stop(new Error("Agent sweep cancelled"));
  const timer = setTimeout(
    () =>
      stop(new Error(`Agent sweep command timed out after ${timeoutSeconds}s`)),
    timeoutSeconds * 1000,
  );
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();

  const stdout = readStreamSafe(
    proc.stdout,
    MAX_LOG_BYTES,
    outputController.signal,
  );
  const stderr = readStreamSafe(
    proc.stderr,
    MAX_LOG_BYTES,
    outputController.signal,
  );
  try {
    updateSweepExecutionReceipt(sessionId, (receipt) => {
      if (
        !receipt.dispatches.some(
          (dispatch) => dispatch.repoId === repoId && dispatch.process === null,
        )
      )
        throw new SweepOwnershipError();
      return {
        ...receipt,
        dispatches: receipt.dispatches.map((dispatch) =>
          dispatch.repoId === repoId
            ? {
                ...dispatch,
                process: {
                  pid: proc.pid,
                  processGroupId:
                    process.platform === "win32" ? null : proc.pid,
                  ...readFleetProcessScope(),
                  startTicks: readFleetProcessStartTicks(proc.pid),
                },
              }
            : dispatch,
        ),
      };
    });
    const [exitCode, output, errors] = await Promise.all([
      proc.exited,
      stdout,
      stderr,
    ]);
    if (stopped) throw new SweepStopUnconfirmedError();
    return { stdout: output, stderr: errors, exitCode };
  } catch (error) {
    stop(error instanceof Error ? error : new Error(String(error)));
    // A deadline or kill request is not an exit receipt. Retain local ownership
    // until Bun observes this exact child exiting and both readers settle.
    await proc.exited;
    sendSignal("SIGKILL");
    outputController.abort();
    await Promise.allSettled([stdout, stderr]);
    throw new SweepStopUnconfirmedError();
  } finally {
    clearTimeout(timer);
    if (graceTimer) clearTimeout(graceTimer);
    signal.removeEventListener("abort", cancel);
    if (stopped) sendSignal("SIGKILL");
    outputController.abort();
  }
}

function getSweepConfig(
  session: typeof agentSweepSessions.$inferSelect,
): SweepConfig {
  // Drizzle's JSON blob mode has already decoded the stored object.
  return (
    (session.config as SweepConfig | null) ?? {
      targetRepos: JSON.parse(session.targetRepos) as string[],
    }
  );
}

function startSweepWorker(
  sessionId: string,
  repos: FleetRepo[],
  config: SweepConfig,
  owner: SweepOwner,
): void {
  assertSweepAdmission(owner);
  if (activeSweeps.get(sessionId) !== owner || owner.worker) {
    throw new SweepStateError("Sweep worker ownership changed");
  }
  owner.worker = Promise.resolve()
    .then(() =>
      runSweepPhases(sessionId, repos, config, owner.controller.signal),
    )
    .catch((error) => {
      logger.error({ sessionId, error }, "Sweep worker failed");
    });
}

/** A rejected preview can finish without starting a new RU execution. */
async function finishRejectedSweep(sessionId: string): Promise<void> {
  const status = db
    .select({ status: agentSweepSessions.status })
    .from(agentSweepSessions)
    .where(eq(agentSweepSessions.id, sessionId))
    .get();
  if (status?.status !== "paused") return;
  await activeSweeps.get(sessionId)?.completion;
  const session = db
    .select()
    .from(agentSweepSessions)
    .where(eq(agentSweepSessions.id, sessionId))
    .get();
  if (!session || session.status !== "paused" || !session.phase2CompletedAt)
    return;
  if (getSweepConfig(session).dryRun) return;
  const pending = db
    .select({ count: count() })
    .from(agentSweepPlans)
    .where(
      and(
        eq(agentSweepPlans.sessionId, sessionId),
        inArray(agentSweepPlans.approvalStatus, [
          "pending",
          "approved",
          "auto_approved",
        ]),
      ),
    )
    .get();
  if (pending?.count) return;
  const totalDurationMs = session.startedAt
    ? Date.now() - session.startedAt.getTime()
    : 0;
  const failed = session.reposFailed > 0;
  const finished = db
    .update(agentSweepSessions)
    .set({
      status: failed ? "failed" : "completed",
      completedAt: new Date(),
      totalDurationMs,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(agentSweepSessions.id, sessionId),
        eq(agentSweepSessions.status, "paused"),
      ),
    )
    .returning({ id: agentSweepSessions.id })
    .get();
  if (!finished) return;
  if (failed)
    publishSweepFailed(sessionId, `${session.reposFailed} repositories failed`);
  else publishSweepCompleted({ sessionId, totalDurationMs });
}

/**
 * Log a sweep event to the database.
 */
async function logSweepEvent(
  sessionId: string,
  level: LogLevel,
  message: string,
  data?: Record<string, unknown>,
  options?: {
    planId?: string;
    repoId?: string;
    phase?: string;
    actionType?: string;
    actionIndex?: number;
    durationMs?: number;
  },
): Promise<void> {
  const now = new Date();

  await db.insert(agentSweepLogs).values({
    id: generateId("log_"),
    sessionId,
    planId: options?.planId,
    repoId: options?.repoId,
    phase: options?.phase || "sweep",
    level,
    message,
    data: data ?? null,
    timestamp: now,
    durationMs: options?.durationMs,
    actionType: options?.actionType,
    actionIndex: options?.actionIndex,
  });

  logger.info({ sessionId, level, message, data }, "Sweep event");
}

/**
 * Assess the risk level of a plan.
 */
function assessRiskLevel(plan: unknown): RiskLevel {
  const actions =
    (plan as { actions?: Array<{ type: string; destructive?: boolean }> })
      ?.actions || [];
  const hasRelease = actions.some(
    (a) => a.type === "release" || a.type === "push",
  );
  const hasDestructive = actions.some((a) => a.destructive);
  const actionCount = actions.length;

  if (hasDestructive) return "critical";
  if (hasRelease && actionCount > 5) return "high";
  if (hasRelease || actionCount > 10) return "medium";
  return "low";
}

/**
 * Count actions by type in a plan.
 */
function countActionsByType(plan: unknown): {
  commit: number;
  release: number;
  branch: number;
  pr: number;
  other: number;
} {
  const actions =
    (plan as { actions?: Array<{ type: string }> })?.actions || [];
  const counts = { commit: 0, release: 0, branch: 0, pr: 0, other: 0 };

  for (const action of actions) {
    switch (action.type) {
      case "commit":
        counts.commit++;
        break;
      case "release":
        counts.release++;
        break;
      case "branch":
        counts.branch++;
        break;
      case "pr":
      case "pull_request":
        counts.pr++;
        break;
      default:
        counts.other++;
    }
  }

  return counts;
}

// ============================================================================
// Session Management
// ============================================================================

async function resolveRepositoryPaths(
  repos: FleetRepo[],
): Promise<Record<string, string>> {
  const entries = await Promise.all(
    repos.map(async (repo) => {
      if (!repo.isCloned || !repo.localPath) {
        throw new SweepStateError(
          `Clone ${repo.fullName} before starting an agent sweep`,
        );
      }
      return [repo.id, await realpath(repo.localPath)] as const;
    }),
  );
  if (new Set(entries.map((entry) => entry[1])).size !== entries.length) {
    throw new SweepConflictError();
  }
  return Object.fromEntries(entries);
}

function assertCheckoutReservations(
  tx: Pick<typeof db, "select">,
  repos: FleetRepo[],
  paths: Record<string, string>,
  excludeId?: string,
): void {
  for (const repo of repos) {
    const current = tx
      .select()
      .from(fleetRepos)
      .where(eq(fleetRepos.id, repo.id))
      .get();
    if (
      !current ||
      current.localPath !== repo.localPath ||
      current.fullName !== repo.fullName ||
      current.isCloned !== repo.isCloned
    ) {
      throw new SweepStateError(
        "Selected repository metadata changed during sweep admission",
      );
    }
  }
  if (
    findFleetCheckoutConflict(
      tx,
      paths,
      excludeId ? { excludeSweepId: excludeId } : undefined,
    )
  ) {
    throw new SweepConflictError();
  }
}

/**
 * Start a new agent sweep session.
 */
export async function startAgentSweep(
  triggeredBy: string,
  config: SweepConfig,
): Promise<SweepSession> {
  assertSweepAvailable();
  const correlationId = getCorrelationId();
  const sessionId = generateId("sweep_");
  if (
    config.parallelism !== undefined &&
    (!Number.isInteger(config.parallelism) ||
      config.parallelism < 1 ||
      config.parallelism > 10)
  ) {
    throw new SweepStateError(
      "Sweep parallelism must be an integer between 1 and 10",
    );
  }
  for (const timeout of [
    config.phase1Timeout,
    config.phase2Timeout,
    config.phase3Timeout,
  ]) {
    if (
      timeout !== undefined &&
      (!Number.isFinite(timeout) || timeout <= 0 || timeout > 3600)
    ) {
      throw new SweepStateError(
        "Sweep timeouts must be positive and at most 3600 seconds",
      );
    }
  }

  logger.info(
    { correlationId, sessionId, triggeredBy, config },
    "Starting agent sweep",
  );

  return ownSweepAdmission(sessionId, async (owner) => {
    // Determine target repos
    let repos: FleetRepo[];
    if (config.targetRepos === "*") {
      const result = await db
        .select()
        .from(fleetRepos)
        .where(eq(fleetRepos.isCloned, true));
      repos = result as FleetRepo[];
    } else {
      const result = await db
        .select()
        .from(fleetRepos)
        .where(inArray(fleetRepos.id, config.targetRepos));
      repos = result as FleetRepo[];
    }
    if (
      config.targetRepos !== "*" &&
      repos.length !== new Set(config.targetRepos).size
    ) {
      throw new Error("One or more sweep repositories were not found");
    }
    if (repos.length === 0)
      throw new SweepStateError(
        "Select at least one cloned repository for a sweep",
      );

    const repositoryPaths = await resolveRepositoryPaths(repos);
    assertSweepAdmission(owner);
    const storedConfig: StoredSweepConfig = { ...config, repositoryPaths };
    delete storedConfig.recoveryResolution;
    delete storedConfig.executionReceipt;
    if (config.autoApprove)
      storedConfig.executionReceipt = createSweepExecutionReceipt();

    // Create session
    const now = new Date();
    const session = {
      id: sessionId,
      targetRepos: JSON.stringify(repos.map((r) => r.id)),
      repoCount: repos.length,
      config: storedConfig,
      parallelism: config.parallelism || 1,
      status: (config.autoApprove ? "running" : "pending") as SweepStatus,
      ...(config.autoApprove && { startedAt: now }),
      reposAnalyzed: 0,
      reposPlanned: 0,
      reposExecuted: 0,
      reposFailed: 0,
      reposSkipped: 0,
      slbApprovalRequired: !config.autoApprove,
      notes:
        !config.autoApprove && !config.dryRun
          ? new SweepCapabilityError().message
          : null,
      triggeredBy,
      createdAt: now,
    };

    db.transaction(
      (tx) => {
        assertSweepAdmission(owner);
        assertCheckoutReservations(tx, repos, repositoryPaths);
        tx.insert(agentSweepSessions).values(session).run();
      },
      { behavior: "immediate" },
    );
    owner.claimed = true;

    // Log session start
    await logSweepEvent(sessionId, "info", "Agent sweep session created", {
      repoCount: repos.length,
      config,
    });

    // Publish event
    publishSweepCreated({
      sessionId,
      repoCount: repos.length,
      triggeredBy,
      requiresApproval: !config.autoApprove,
    });

    // If auto-approve, start immediately
    if (config.autoApprove) {
      startSweepWorker(sessionId, repos, storedConfig, owner);
    } else {
      logger.info({ correlationId, sessionId }, "Sweep awaiting SLB approval");
    }

    const result = await db
      .select()
      .from(agentSweepSessions)
      .where(eq(agentSweepSessions.id, sessionId))
      .get();

    return result as SweepSession;
  });
}

/**
 * Approve a sweep session to start execution.
 */
export async function approveSweepSession(
  sessionId: string,
  approvedBy: string,
): Promise<void> {
  const correlationId = getCorrelationId();

  return ownSweepAdmission(sessionId, async (owner) => {
    const session = await db
      .select()
      .from(agentSweepSessions)
      .where(eq(agentSweepSessions.id, sessionId))
      .get();

    if (!session) {
      throw new Error(`Sweep session not found: ${sessionId}`);
    }

    if (session.status !== "pending" || !hasNoExecutableWorker(session)) {
      throw new SweepStateError(
        `Session not in pending state: ${session.status}`,
      );
    }

    const repoIds = JSON.parse(session.targetRepos) as string[];
    const config = getSweepConfig(session);
    const repos = db
      .select()
      .from(fleetRepos)
      .where(inArray(fleetRepos.id, repoIds))
      .all() as FleetRepo[];
    if (repos.length !== new Set(repoIds).size) {
      throw new Error("One or more sweep repositories were not found");
    }

    const repositoryPaths = await resolveRepositoryPaths(repos);
    const previousPaths = reservationPaths(session);
    if (
      previousPaths &&
      Object.entries(repositoryPaths).some(
        ([id, path]) => previousPaths[id] !== path,
      )
    ) {
      throw new SweepStateError(
        "A reserved sweep checkout changed before approval",
      );
    }
    const storedConfig: StoredSweepConfig = {
      ...config,
      repositoryPaths,
      executionReceipt: createSweepExecutionReceipt(),
    };
    delete storedConfig.recoveryResolution;
    assertSweepAdmission(owner);

    // Claim before yielding so simultaneous approvals cannot start two workers.
    const claimed = db.transaction(
      (tx) => {
        assertSweepAdmission(owner);
        assertCheckoutReservations(tx, repos, repositoryPaths, sessionId);
        return tx
          .update(agentSweepSessions)
          .set({
            status: "running",
            config: storedConfig,
            startedAt: new Date(),
            slbApprovedBy: approvedBy,
            slbApprovedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(agentSweepSessions.id, sessionId),
              eq(agentSweepSessions.status, "pending"),
            ),
          )
          .returning({ id: agentSweepSessions.id })
          .get();
      },
      { behavior: "immediate" },
    );
    if (!claimed) throw new SweepStateError("Session is no longer pending");
    owner.claimed = true;

    startSweepWorker(sessionId, repos, storedConfig, owner);

    await logSweepEvent(sessionId, "info", "Session approved", { approvedBy });

    logger.info(
      { correlationId, sessionId, approvedBy },
      "Sweep session approved",
    );
  });
}

/**
 * Cancel a sweep session.
 */
export async function cancelSweepSession(sessionId: string): Promise<void> {
  const correlationId = getCorrelationId();
  const session = db
    .select()
    .from(agentSweepSessions)
    .where(eq(agentSweepSessions.id, sessionId))
    .get();
  if (!session) throw new Error(`Sweep session not found: ${sessionId}`);
  if (session.status === "cancelled") {
    await activeSweeps.get(sessionId)?.completion;
    return;
  }
  if (session.status === "interrupted") {
    await activeSweeps.get(sessionId)?.completion;
    throw new SweepStopUnconfirmedError();
  }
  if (session.status === "completed" || session.status === "failed") {
    throw new SweepStateError(`Cannot cancel a ${session.status} sweep`);
  }
  const active = activeSweeps.get(sessionId);
  if (active?.claimed) {
    requestSweepStop(sessionId, active);
    await active.completion;
    await finishSweepOwnerCancellation(sessionId, active);
    const current = db
      .select({ status: agentSweepSessions.status })
      .from(agentSweepSessions)
      .where(eq(agentSweepSessions.id, sessionId))
      .get();
    if (active.interrupted || current?.status === "interrupted")
      throw new SweepStopUnconfirmedError();
    if (current?.status !== "cancelled")
      throw new SweepStateError(
        "The sweep finished before cancellation could be claimed",
      );
  } else {
    if (!hasNoExecutableWorker(session)) throw new SweepOwnershipError();
    // CAS prevents a concurrent approval from turning an unowned pending row
    // into a running worker between our inspection and cancellation.
    if (!(await markSweepCancelled(sessionId, session.status))) {
      const current = db
        .select({ status: agentSweepSessions.status })
        .from(agentSweepSessions)
        .where(eq(agentSweepSessions.id, sessionId))
        .get();
      if (current?.status === "running") throw new SweepOwnershipError();
      if (current?.status !== "cancelled")
        throw new SweepStateError("The sweep changed during cancellation");
    }
  }

  logger.info({ correlationId, sessionId }, "Sweep session cancelled");
}

async function markSweepCancelled(
  sessionId: string,
  expectedStatus: string,
): Promise<boolean> {
  const now = new Date();
  const changed = db.transaction(
    (tx) => {
      const session = tx
        .select()
        .from(agentSweepSessions)
        .where(
          and(
            eq(agentSweepSessions.id, sessionId),
            eq(agentSweepSessions.status, expectedStatus),
          ),
        )
        .get();
      if (!session) return false;
      const updated = tx
        .update(agentSweepSessions)
        .set({
          status: "cancelled",
          completedAt: now,
          totalDurationMs: session.startedAt
            ? now.getTime() - session.startedAt.getTime()
            : 0,
          updatedAt: now,
        })
        .where(
          and(
            eq(agentSweepSessions.id, sessionId),
            eq(agentSweepSessions.status, expectedStatus),
          ),
        )
        .returning({ id: agentSweepSessions.id })
        .get();
      if (!updated) return false;

      tx.update(agentSweepPlans)
        .set({ executionStatus: "skipped", updatedAt: new Date() })
        .where(
          and(
            eq(agentSweepPlans.sessionId, sessionId),
            or(
              isNull(agentSweepPlans.executionStatus),
              eq(agentSweepPlans.executionStatus, "pending"),
            ),
          ),
        )
        .run();
      return true;
    },
    { behavior: "immediate" },
  );
  if (!changed) return false;

  await logSweepEvent(sessionId, "info", "Session cancelled");

  publishSweepCancelled(sessionId);

  return true;
}

// ============================================================================
// Phase Execution
// ============================================================================

const ruCommitPlanSchema = z
  .object({
    commits: z
      .array(
        z
          .object({
            message: z.string().refine((value) => value.trim().length > 0),
            files: z
              .array(
                z
                  .string()
                  .min(1)
                  .refine((value) => !value.includes("\0")),
              )
              .min(1),
            source: z.enum(["worktree", "index"]).optional(),
          })
          .passthrough(),
      )
      .min(1),
    push: z.boolean().optional(),
  })
  .passthrough();

const ruRunSummarySchema = z
  .object({
    run_id: z.string().regex(/^[A-Za-z0-9_-]+$/),
    artifacts_dir: z.string().min(1),
    summary: z.object({
      total: z.number().int().nonnegative(),
      succeeded: z.number().int().nonnegative(),
      failed: z.number().int().nonnegative(),
      skipped: z.number().int().nonnegative(),
    }),
    repos: z.array(
      z.object({
        name: z.string(),
        status: z.enum(["success", "failed", "skipped"]),
        error: z.string().optional(),
      }),
    ),
  })
  .passthrough();

/** Isolate RU's repository selection while retaining its per-checkout lock. */
async function prepareSweepRepository(
  sessionId: string,
  repo: FleetRepo,
  config: SweepConfig,
) {
  if (!repo.isCloned || !repo.localPath) {
    throw new Error(`Clone ${repo.fullName} before starting an agent sweep`);
  }
  const path = await realpath(repo.localPath);
  if ((config as StoredSweepConfig).repositoryPaths?.[repo.id] !== path) {
    throw new SweepStateError(
      "The checkout no longer matches this sweep's reservation",
    );
  }
  if (!(await stat(path)).isDirectory())
    throw new Error("Sweep checkout must be a directory");
  await stat(join(path, ".git"));
  const name = basename(path);
  if (
    /\s|[\\\x00-\x1f\x7f]/.test(name) ||
    name.startsWith("-") ||
    /[\r\n\0]/.test(path)
  ) {
    throw new Error(
      "RU requires a checkout directory name without whitespace, control characters, or a leading dash",
    );
  }
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo.fullName)) {
    throw new Error("Invalid fleet repository name for RU");
  }

  const stateRoot = resolve(
    process.env["FLYWHEEL_RU_STATE_DIR"]?.trim() ||
      join(
        process.env["XDG_STATE_HOME"]?.trim() ||
          join(homedir(), ".local", "state"),
        "flywheel-gateway",
        "ru-sweeps",
      ),
  );
  const repositoryKey = createHash("sha256").update(path).digest("hex");
  const configDir = join(
    stateRoot,
    "sessions",
    sessionId,
    repositoryKey,
    "config",
  );
  // All gateway sweeps of the same checkout share RU's instance lock. Separate
  // sessions retain their configuration and RU retains each run's artifacts.
  const stateDir = join(stateRoot, "repositories", repositoryKey);
  await mkdir(join(configDir, "repos.d"), { recursive: true });
  await mkdir(stateDir, { recursive: true });
  const repoSpec = `${repo.fullName} as ${name}`;
  await Bun.write(join(configDir, "repos.d", "gateway.txt"), `${repoSpec}\n`);
  await Bun.write(
    join(configDir, "config"),
    `PROJECTS_DIR=${dirname(path)}\nLAYOUT=flat\n`,
  );
  const env = { ...process.env };
  // Ignore inherited repository pointers while preserving commit identity and
  // SSH/authentication settings needed by an explicitly authorized apply run.
  for (const key of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_NAMESPACE",
    "GIT_SHALLOW_FILE",
    "GIT_CONFIG",
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_PARAMETERS",
    "AGENT_SWEEP_STATE_DIR",
  ]) {
    delete env[key];
  }
  env["RU_CONFIG_DIR"] = configDir;
  env["RU_STATE_DIR"] = stateDir;
  env["RU_PROJECTS_DIR"] = dirname(path);
  env["RU_LAYOUT"] = "flat";
  return { path, name, repoSpec, stateDir, env };
}

/** RU plans and applies whole workflows; it cannot replay an approved plan. */
async function runRepositoryWorkflow(
  sessionId: string,
  repo: FleetRepo,
  config: SweepConfig,
  signal: AbortSignal,
): Promise<{
  planned: boolean;
  executed: boolean;
  skipped: boolean;
  failed: boolean;
}> {
  assertSweepDispatch(sessionId, signal);
  const context = await prepareSweepRepository(sessionId, repo, config);
  assertSweepDispatch(sessionId, signal);
  const mode = config.autoApprove && !config.dryRun ? "apply" : "plan";
  const phase1 = config.phase1Timeout ?? 300;
  const phase2 = config.phase2Timeout ?? 600;
  const phase3 = config.phase3Timeout ?? 300;
  const started = Date.now();
  await logSweepEvent(
    sessionId,
    "info",
    `Starting RU ${mode} workflow for ${repo.fullName}`,
    {
      executionMode: mode,
      stateDirectory: context.stateDir,
    },
    { repoId: repo.id, phase: mode === "apply" ? "phase3" : "phase2" },
  );
  const result = await runSweepCommand(
    sessionId,
    repo.id,
    [
      `--execution-mode=${mode}`,
      "--parallel=1",
      `--phase1-timeout=${Math.ceil(phase1)}`,
      `--phase2-timeout=${Math.ceil(phase2)}`,
      `--phase3-timeout=${Math.ceil(phase3)}`,
      "--json",
    ],
    phase1 + phase2 + (mode === "apply" ? phase3 : 0),
    signal,
    context.env,
  );
  assertSweepOwnership(sessionId, signal);
  let output: unknown;
  try {
    output = JSON.parse(result.stdout);
  } catch {
    throw new Error(
      `RU ${mode} returned no valid JSON (exit ${result.exitCode}): ${result.stderr}`,
    );
  }
  // RU reports clean repositories before creating a run or any plan artifacts.
  if (
    result.exitCode === 0 &&
    z
      .object({ status: z.literal("success"), repos_processed: z.literal(0) })
      .safeParse(output).success
  ) {
    return { planned: false, executed: false, skipped: true, failed: false };
  }
  const summary = ruRunSummarySchema.parse(output);
  const repoResult = summary.repos[0];
  if (
    summary.summary.total !== 1 ||
    summary.repos.length !== 1 ||
    repoResult?.name !== context.repoSpec ||
    summary.summary.succeeded +
      summary.summary.failed +
      summary.summary.skipped !==
      1
  ) {
    throw new Error(
      "RU returned results for an unexpected set of repositories",
    );
  }
  if (
    result.exitCode === 0 &&
    repoResult.status === "skipped" &&
    summary.summary.skipped === 1
  ) {
    await logSweepEvent(
      sessionId,
      "warn",
      `RU skipped ${repo.fullName}`,
      { reason: repoResult.error },
      { repoId: repo.id },
    );
    return { planned: false, executed: false, skipped: true, failed: false };
  }
  const succeeded =
    result.exitCode === 0 &&
    repoResult.status === "success" &&
    summary.summary.succeeded === 1;
  const artifacts = join(
    context.stateDir,
    "agent-sweep",
    "runs",
    summary.run_id,
  );
  if (resolve(summary.artifacts_dir) !== artifacts)
    throw new Error("RU returned an unexpected artifact directory");
  const planFile = await realpath(
    join(artifacts, context.name, "commit_plan.json"),
  );
  const artifactRoot = await realpath(artifacts);
  const artifactRelative = relative(artifactRoot, planFile);
  if (
    isAbsolute(artifactRelative) ||
    artifactRelative === ".." ||
    artifactRelative.startsWith(
      `..${process.platform === "win32" ? "\\" : "/"}`,
    )
  ) {
    throw new Error("RU plan artifact is outside the run directory");
  }
  const file = Bun.file(planFile);
  if (file.size > MAX_LOG_BYTES)
    throw new Error("RU commit plan exceeds the supported size");
  const nativePlan = ruCommitPlanSchema.parse(await file.json());
  assertSweepOwnership(sessionId, signal);
  const actions = [
    ...nativePlan.commits.map((commit) => ({ ...commit, type: "commit" })),
    ...(nativePlan.push
      ? [{ type: "push", description: "Publish generated commits" }]
      : []),
  ];
  const plan = {
    actions,
    ru: {
      executionMode: mode,
      runId: summary.run_id,
      artifactsDirectory: artifacts,
      commitPlan: nativePlan,
    },
  };
  const counts = countActionsByType(plan);
  const riskLevel = assessRiskLevel(plan);
  const now = new Date();
  const planId = generateId("plan_");
  db.insert(agentSweepPlans)
    .values({
      id: planId,
      sessionId,
      repoId: repo.id,
      repoFullName: repo.fullName,
      planJson: JSON.stringify(plan),
      planVersion: 1,
      actionCount: actions.length,
      riskLevel,
      commitActions: counts.commit,
      releaseActions: counts.release,
      branchActions: counts.branch,
      prActions: counts.pr,
      otherActions: counts.other,
      approvalStatus: config.autoApprove ? "auto_approved" : "pending",
      executionStatus:
        mode === "apply"
          ? succeeded
            ? "completed"
            : "failed"
          : config.dryRun
            ? "skipped"
            : "pending",
      executedAt: mode === "apply" ? now : null,
      executionResult: JSON.stringify({
        ...summary,
        exitCode: result.exitCode,
      }),
      createdAt: now,
    })
    .run();
  publishSweepPlanCreated({
    sessionId,
    planId,
    repoFullName: repo.fullName,
    actionCount: actions.length,
    riskLevel,
  });
  await logSweepEvent(
    sessionId,
    succeeded ? "info" : "error",
    `RU ${mode} workflow ${succeeded ? "completed" : "failed"} for ${repo.fullName}`,
    {
      runId: summary.run_id,
      error: repoResult.error,
      exitCode: result.exitCode,
    },
    { repoId: repo.id, planId, durationMs: Date.now() - started },
  );
  return {
    planned: true,
    executed: mode === "apply" && succeeded,
    skipped: false,
    failed: !succeeded,
  };
}

async function runRepositoryWorkflows(
  sessionId: string,
  repos: FleetRepo[],
  config: SweepConfig,
  signal: AbortSignal,
): Promise<void> {
  let next = 0;
  let analyzed = 0;
  let planned = 0;
  let executed = 0;
  let skipped = 0;
  let failed = 0;
  const workers = await Promise.allSettled(
    Array.from(
      { length: Math.min(config.parallelism ?? 1, repos.length) },
      async () => {
        while (next < repos.length) {
          assertSweepDispatch(sessionId, signal);
          const repo = repos[next++];
          if (!repo) return;
          try {
            const result = await runRepositoryWorkflow(
              sessionId,
              repo,
              config,
              signal,
            );
            assertSweepOwnership(sessionId, signal);
            analyzed += result.planned ? 1 : 0;
            planned += result.planned ? 1 : 0;
            executed += result.executed ? 1 : 0;
            skipped += result.skipped ? 1 : 0;
            failed += result.failed ? 1 : 0;
          } catch (error) {
            assertSweepOwnership(sessionId, signal);
            failed++;
            await logSweepEvent(
              sessionId,
              "error",
              `RU workflow failed for ${repo.fullName}`,
              {
                error: error instanceof Error ? error.message : String(error),
              },
              { repoId: repo.id },
            );
          }
          assertSweepOwnership(sessionId, signal);
          db.update(agentSweepSessions)
            .set({
              reposAnalyzed: analyzed,
              reposPlanned: planned,
              reposExecuted: executed,
              reposSkipped: skipped,
              reposFailed: failed,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(agentSweepSessions.id, sessionId),
                eq(agentSweepSessions.status, "running"),
              ),
            )
            .run();
          activeSweeps.get(sessionId)?.unsettledRepositories.delete(repo.id);
          publishSweepProgress({
            sessionId,
            phase: config.autoApprove && !config.dryRun ? "phase3" : "phase2",
            analyzed,
            planned,
            executed,
            failed,
            total: repos.length,
          });
        }
      },
    ),
  );
  assertSweepOwnership(sessionId, signal);
  const failure = workers.find((worker) => worker.status === "rejected");
  if (failure?.status === "rejected") throw failure.reason;
  db.update(agentSweepSessions)
    .set({
      phase1CompletedAt: new Date(),
      phase2CompletedAt: new Date(),
      ...(config.autoApprove && !config.dryRun
        ? { phase3CompletedAt: new Date() }
        : {}),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(agentSweepSessions.id, sessionId),
        eq(agentSweepSessions.status, "running"),
      ),
    )
    .run();
}

/**
 * Run RU's complete workflows and retain previews for manual review.
 */
async function runSweepPhases(
  sessionId: string,
  repos: FleetRepo[],
  config: SweepConfig,
  signal: AbortSignal,
): Promise<void> {
  const correlationId = getCorrelationId();

  try {
    assertSweepOwnership(sessionId, signal);
    await db
      .update(agentSweepSessions)
      .set({
        currentPhase:
          config.autoApprove && !config.dryRun
            ? "phase3_execution"
            : "phase2_planning",
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(agentSweepSessions.id, sessionId),
          eq(agentSweepSessions.status, "running"),
        ),
      );

    publishSweepStarted(sessionId);
    await runRepositoryWorkflows(sessionId, repos, config, signal);
    assertSweepOwnership(sessionId, signal);

    if (!config.dryRun && !config.autoApprove) {
      // Check and pause synchronously so the last review cannot be lost.
      const pending = db
        .select({ count: count() })
        .from(agentSweepPlans)
        .where(
          and(
            eq(agentSweepPlans.sessionId, sessionId),
            eq(agentSweepPlans.approvalStatus, "pending"),
          ),
        )
        .get();
      if (pending?.count) {
        db.update(agentSweepSessions)
          .set({
            status: "paused",
            notes: new SweepCapabilityError().message,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(agentSweepSessions.id, sessionId),
              eq(agentSweepSessions.status, "running"),
            ),
          )
          .run();
        await logSweepEvent(
          sessionId,
          "warn",
          "Preview ready; RU cannot apply a saved reviewed plan",
          {
            pendingPlans: pending.count,
            code: "RU_SWEEP_REVIEW_UNSUPPORTED",
          },
        );
        return;
      }
    }
    assertSweepOwnership(sessionId, signal);

    // Complete
    const session = db
      .select()
      .from(agentSweepSessions)
      .where(eq(agentSweepSessions.id, sessionId))
      .get();

    const startedAt = session?.startedAt;
    const totalDurationMs = startedAt
      ? Date.now() - new Date(startedAt).getTime()
      : 0;

    const failed = (session?.reposFailed ?? 0) > 0;
    assertSweepOwnership(sessionId, signal);
    const finished = db
      .update(agentSweepSessions)
      .set({
        status: failed ? "failed" : "completed",
        completedAt: new Date(),
        totalDurationMs,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(agentSweepSessions.id, sessionId),
          eq(agentSweepSessions.status, "running"),
        ),
      )
      .returning({ id: agentSweepSessions.id })
      .get();
    if (!finished) return;

    if (failed) {
      publishSweepFailed(
        sessionId,
        `${session?.reposFailed} repositories failed`,
      );
    } else {
      publishSweepCompleted({ sessionId, totalDurationMs });
    }

    logger.info(
      { correlationId, sessionId, totalDurationMs },
      "Agent sweep completed",
    );
  } catch (error) {
    if (signal.aborted) return;
    try {
      assertSweepOwnership(sessionId, signal);
    } catch {
      logger.warn(
        { sessionId, error },
        "Sweep outcome withheld after durable ownership changed",
      );
      return;
    }
    if (activeSweeps.get(sessionId)?.unsettledRepositories.size) {
      markSweepInterrupted(sessionId);
      logger.error(
        { sessionId, error },
        "Sweep stopped with an unsettled dispatch receipt",
      );
      return;
    }
    const errorMessage = error instanceof Error ? error.message : String(error);

    const failedSession = db
      .update(agentSweepSessions)
      .set({
        status: "failed",
        completedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(agentSweepSessions.id, sessionId),
          eq(agentSweepSessions.status, "running"),
        ),
      )
      .returning({ id: agentSweepSessions.id })
      .get();
    if (!failedSession) return;

    await logSweepEvent(sessionId, "error", "Sweep failed", {
      error: errorMessage,
    });

    publishSweepFailed(sessionId, errorMessage);

    logger.error({ correlationId, sessionId, error }, "Agent sweep failed");
    throw error;
  }
}

// ============================================================================
// Plan Management
// ============================================================================

function getReviewablePlan(
  planId: string,
): typeof agentSweepPlans.$inferSelect {
  const plan = db
    .select()
    .from(agentSweepPlans)
    .where(eq(agentSweepPlans.id, planId))
    .get();
  if (!plan) throw new Error(`Sweep plan not found: ${planId}`);
  const session = plan.sessionId
    ? db
        .select()
        .from(agentSweepSessions)
        .where(eq(agentSweepSessions.id, plan.sessionId))
        .get()
    : undefined;
  if (
    !session ||
    session.status !== "paused" ||
    getSweepConfig(session).dryRun
  ) {
    throw new SweepStateError("Sweep is not awaiting plan review");
  }
  if (
    plan.approvalStatus !== "pending" ||
    (plan.executionStatus !== null && plan.executionStatus !== "pending")
  ) {
    throw new SweepStateError("Plan is no longer pending review");
  }
  return plan;
}

/**
 * Reject unsafe replay: RU apply generates a fresh plan instead of this one.
 */
export async function approveSweepPlan(
  planId: string,
  _approvedBy: string,
): Promise<void> {
  getReviewablePlan(planId);
  throw new SweepCapabilityError();
}

/**
 * Reject a sweep plan.
 */
export async function rejectSweepPlan(
  planId: string,
  rejectedBy: string,
  reason: string,
): Promise<void> {
  const correlationId = getCorrelationId();
  const plan = getReviewablePlan(planId);

  db.update(agentSweepPlans)
    .set({
      approvalStatus: "rejected",
      rejectedReason: reason,
      executionStatus: "skipped",
      updatedAt: new Date(),
    })
    .where(eq(agentSweepPlans.id, planId))
    .run();
  if (plan.sessionId) {
    db.update(agentSweepSessions)
      .set({
        reposSkipped: sql`${agentSweepSessions.reposSkipped} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(agentSweepSessions.id, plan.sessionId))
      .run();
  }

  // Build event data conditionally for exactOptionalPropertyTypes
  const rejectedEventData: Parameters<typeof publishSweepPlanRejected>[0] = {
    planId,
    rejectedBy,
    reason,
  };
  if (plan?.sessionId) rejectedEventData.sessionId = plan.sessionId;
  if (plan?.repoFullName) rejectedEventData.repoFullName = plan.repoFullName;
  publishSweepPlanRejected(rejectedEventData);

  logger.info(
    { correlationId, planId, rejectedBy, reason },
    "Sweep plan rejected",
  );
  if (plan.sessionId) await finishRejectedSweep(plan.sessionId);
}

// ============================================================================
// Query Functions
// ============================================================================

/**
 * Get a sweep session with its plans and logs.
 */
export async function getSweepSession(
  sessionId: string,
): Promise<SweepSessionWithDetails | null> {
  const session = await db
    .select()
    .from(agentSweepSessions)
    .where(eq(agentSweepSessions.id, sessionId))
    .get();

  if (!session) {
    return null;
  }

  const plans = await db
    .select()
    .from(agentSweepPlans)
    .where(eq(agentSweepPlans.sessionId, sessionId));

  const logs = await db
    .select()
    .from(agentSweepLogs)
    .where(eq(agentSweepLogs.sessionId, sessionId))
    .orderBy(desc(agentSweepLogs.timestamp))
    .limit(100);

  return {
    ...(session as SweepSession),
    plans: plans as SweepPlan[],
    logs: logs as SweepLog[],
  };
}

/**
 * List sweep sessions.
 */
export async function listSweepSessions(options?: {
  status?: SweepStatus;
  limit?: number;
  offset?: number;
}): Promise<{ sessions: SweepSession[]; total: number }> {
  const conditions = [];
  if (options?.status) {
    conditions.push(eq(agentSweepSessions.status, options.status));
  }

  const [totalResult] = await db
    .select({ count: count() })
    .from(agentSweepSessions)
    .where(conditions.length > 0 ? and(...conditions) : undefined);

  const sessions = await db
    .select()
    .from(agentSweepSessions)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(agentSweepSessions.createdAt))
    .limit(options?.limit || 20)
    .offset(options?.offset || 0);

  return {
    sessions: sessions as SweepSession[],
    total: totalResult?.count || 0,
  };
}

/**
 * Get plans for a session.
 */
export async function getSweepPlans(
  sessionId: string,
  options?: {
    approvalStatus?: PlanApprovalStatus;
    executionStatus?: PlanExecutionStatus;
  },
): Promise<SweepPlan[]> {
  const conditions = [eq(agentSweepPlans.sessionId, sessionId)];

  if (options?.approvalStatus) {
    conditions.push(eq(agentSweepPlans.approvalStatus, options.approvalStatus));
  }
  if (options?.executionStatus) {
    conditions.push(
      eq(agentSweepPlans.executionStatus, options.executionStatus),
    );
  }

  const plans = await db
    .select()
    .from(agentSweepPlans)
    .where(and(...conditions))
    .orderBy(agentSweepPlans.repoFullName);

  return plans as SweepPlan[];
}

/**
 * Get a specific plan.
 */
export async function getSweepPlan(planId: string): Promise<SweepPlan | null> {
  const plan = await db
    .select()
    .from(agentSweepPlans)
    .where(eq(agentSweepPlans.id, planId))
    .get();

  return plan ? (plan as SweepPlan) : null;
}

/**
 * Get logs for a session.
 */
export async function getSweepLogs(
  sessionId: string,
  options?: {
    level?: LogLevel;
    phase?: string;
    limit?: number;
    offset?: number;
  },
): Promise<{ logs: SweepLog[]; total: number }> {
  const conditions = [eq(agentSweepLogs.sessionId, sessionId)];

  if (options?.level) {
    conditions.push(eq(agentSweepLogs.level, options.level));
  }
  if (options?.phase) {
    conditions.push(eq(agentSweepLogs.phase, options.phase));
  }

  const [totalResult] = await db
    .select({ count: count() })
    .from(agentSweepLogs)
    .where(and(...conditions));

  const logs = await db
    .select()
    .from(agentSweepLogs)
    .where(and(...conditions))
    .orderBy(desc(agentSweepLogs.timestamp))
    .limit(options?.limit || 100)
    .offset(options?.offset || 0);

  return {
    logs: logs as SweepLog[],
    total: totalResult?.count || 0,
  };
}
