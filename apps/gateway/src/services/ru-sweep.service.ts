/**
 * RU Sweep Service - Agent Sweep Orchestration.
 *
 * Runs RU's understanding and commit-planning workflow for registered checkouts.
 * Auto-approved sweeps authorize a complete fresh apply run. Other sweeps retain
 * plan previews; upstream RU cannot safely replay a separately reviewed plan.
 */

import { createHash } from "node:crypto";
import { mkdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { spawn } from "bun";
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
import { logger } from "./logger";
import {
  publishSweepCancelled,
  publishSweepCompleted,
  publishSweepCreated,
  publishSweepFailed,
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

export class SweepCapabilityError extends Error {
  readonly code = "RU_SWEEP_REVIEW_UNSUPPORTED";
  constructor() {
    super(
      "RU cannot apply a saved, reviewed agent-sweep plan. Its apply mode generates a new plan, and resume skips completed repositories. Review this preview manually or start a separate auto-approved sweep to authorize a fresh workflow.",
    );
  }
}

const activeSweeps = new Map<
  string,
  { controller: AbortController; completion: Promise<void> }
>();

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

/** Drain both pipes while the process runs, with gateway-enforced deadlines. */
async function runSweepCommand(
  args: string[],
  timeoutSeconds: number,
  signal: AbortSignal,
  env: Record<string, string | undefined>,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  throwIfCancelled(signal);
  const proc = spawn(["ru", "agent-sweep", ...args], {
    env,
    detached: process.platform !== "win32",
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const outputController = new AbortController();
  let stopped: Error | undefined;
  let completed = false;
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
    if (proc.exitCode === null) proc.kill(name);
  };
  let stop: (error: Error) => void = () => {};
  const termination = new Promise<never>((_, reject) => {
    stop = (error) => {
      if (stopped) return;
      stopped = error;
      sendSignal("SIGTERM");
      graceTimer = setTimeout(() => {
        sendSignal("SIGKILL");
        outputController.abort();
        reject(error);
      }, 2_000);
    };
  });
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
    const [exitCode, output, errors] = await Promise.race([
      Promise.all([proc.exited, stdout, stderr]),
      termination,
    ]);
    if (stopped) throw stopped;
    completed = true;
    return { stdout: output, stderr: errors, exitCode };
  } catch (error) {
    stop(error instanceof Error ? error : new Error(String(error)));
    await Promise.race([proc.exited, termination.catch(() => {})]);
    throw error;
  } finally {
    clearTimeout(timer);
    if (graceTimer) clearTimeout(graceTimer);
    signal.removeEventListener("abort", cancel);
    if (!completed) sendSignal("SIGKILL");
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
): void {
  if (activeSweeps.has(sessionId)) return;
  const controller = new AbortController();
  const completion = Promise.resolve()
    .then(() => runSweepPhases(sessionId, repos, config, controller.signal))
    .catch((error) => {
      logger.error({ sessionId, error }, "Sweep worker failed");
    })
    .finally(() => {
      if (activeSweeps.get(sessionId)?.controller === controller) {
        activeSweeps.delete(sessionId);
      }
    });
  activeSweeps.set(sessionId, { controller, completion });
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

/**
 * Start a new agent sweep session.
 */
export async function startAgentSweep(
  triggeredBy: string,
  config: SweepConfig,
): Promise<SweepSession> {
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

  // Create session
  const now = new Date();
  const session = {
    id: sessionId,
    targetRepos: JSON.stringify(repos.map((r) => r.id)),
    repoCount: repos.length,
    config,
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

  await db.insert(agentSweepSessions).values(session);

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
    startSweepWorker(sessionId, repos, config);
  } else {
    logger.info({ correlationId, sessionId }, "Sweep awaiting SLB approval");
  }

  const result = await db
    .select()
    .from(agentSweepSessions)
    .where(eq(agentSweepSessions.id, sessionId))
    .get();

  return result as SweepSession;
}

/**
 * Approve a sweep session to start execution.
 */
export async function approveSweepSession(
  sessionId: string,
  approvedBy: string,
): Promise<void> {
  const correlationId = getCorrelationId();

  const session = await db
    .select()
    .from(agentSweepSessions)
    .where(eq(agentSweepSessions.id, sessionId))
    .get();

  if (!session) {
    throw new Error(`Sweep session not found: ${sessionId}`);
  }

  if (session.status !== "pending") {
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

  // Claim before yielding so simultaneous approvals cannot start two workers.
  const claimed = db
    .update(agentSweepSessions)
    .set({
      status: "running",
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
  if (!claimed) throw new SweepStateError("Session is no longer pending");

  startSweepWorker(sessionId, repos, config);

  await logSweepEvent(sessionId, "info", "Session approved", { approvedBy });

  logger.info(
    { correlationId, sessionId, approvedBy },
    "Sweep session approved",
  );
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
  if (session.status === "completed" || session.status === "failed") {
    throw new SweepStateError(`Cannot cancel a ${session.status} sweep`);
  }

  const now = new Date();
  db.update(agentSweepSessions)
    .set({
      status: "cancelled",
      completedAt: now,
      totalDurationMs: session.startedAt
        ? now.getTime() - session.startedAt.getTime()
        : 0,
      updatedAt: now,
    })
    .where(eq(agentSweepSessions.id, sessionId))
    .run();

  const active = activeSweeps.get(sessionId);
  active?.controller.abort();
  await active?.completion;

  db.update(agentSweepPlans)
    .set({ executionStatus: "skipped", updatedAt: new Date() })
    .where(
      and(
        eq(agentSweepPlans.sessionId, sessionId),
        or(
          isNull(agentSweepPlans.executionStatus),
          inArray(agentSweepPlans.executionStatus, ["pending", "running"]),
        ),
      ),
    )
    .run();

  await logSweepEvent(sessionId, "info", "Session cancelled");

  publishSweepCancelled(sessionId);

  logger.info({ correlationId, sessionId }, "Sweep session cancelled");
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
async function prepareSweepRepository(sessionId: string, repo: FleetRepo) {
  if (!repo.isCloned || !repo.localPath) {
    throw new Error(`Clone ${repo.fullName} before starting an agent sweep`);
  }
  const path = await realpath(repo.localPath);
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
  const context = await prepareSweepRepository(sessionId, repo);
  throwIfCancelled(signal);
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
  throwIfCancelled(signal);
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
  throwIfCancelled(signal);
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
  await Promise.all(
    Array.from(
      { length: Math.min(config.parallelism ?? 1, repos.length) },
      async () => {
        while (next < repos.length) {
          throwIfCancelled(signal);
          const repo = repos[next++];
          if (!repo) return;
          try {
            const result = await runRepositoryWorkflow(
              sessionId,
              repo,
              config,
              signal,
            );
            throwIfCancelled(signal);
            analyzed += result.planned ? 1 : 0;
            planned += result.planned ? 1 : 0;
            executed += result.executed ? 1 : 0;
            skipped += result.skipped ? 1 : 0;
            failed += result.failed ? 1 : 0;
          } catch (error) {
            throwIfCancelled(signal);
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
          throwIfCancelled(signal);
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
  throwIfCancelled(signal);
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
    throwIfCancelled(signal);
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
    throwIfCancelled(signal);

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
    throwIfCancelled(signal);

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
    throwIfCancelled(signal);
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
