/**
 * Git Coordination Service.
 *
 * Provides centralized management of git operations across multiple agents
 * working in the same repository. Prevents merge conflicts, manages branch
 * assignments, and provides conflict prediction.
 *
 * Key capabilities:
 * - Branch assignment with exclusive ownership
 * - Conflict prediction before agents begin work
 * - Sync operation coordination
 * - Real-time status updates via WebSocket
 */

import { realpath } from "node:fs/promises";
import { sqlite } from "../db";
import { getCorrelationId } from "../middleware/correlation";
import type { Channel } from "../ws/channels";
import { getHub } from "../ws/hub";
import type { MessageType } from "../ws/messages";
import { logger } from "./logger";
import { getFleetRepo } from "./ru-fleet.service";

// ============================================================================
// Constants
// ============================================================================

/** Default TTL for branch assignments (30 minutes) */
const DEFAULT_ASSIGNMENT_TTL_MS = 30 * 60 * 1000;

/** Maximum TTL for branch assignments (4 hours) */
const MAX_ASSIGNMENT_TTL_MS = 4 * 60 * 60 * 1000;

/** Background cleanup interval (30 seconds) */
const CLEANUP_INTERVAL_MS = 30_000;

/** Warning threshold before assignment expires (2 minutes) */
const EXPIRATION_WARNING_MS = 2 * 60 * 1000;

// ============================================================================
// Types
// ============================================================================

export type BranchAssignmentStatus = "active" | "stale" | "merged" | "expired";

export interface BranchAssignment {
  id: string;
  repositoryId: string;
  agentId: string;
  branchName: string;
  baseBranch: string;
  status: BranchAssignmentStatus;
  assignedAt: Date;
  expiresAt: Date;
  lastActivityAt: Date;
  metadata: {
    taskId?: string;
    taskDescription?: string;
    reservedPatterns?: string[];
  };
}

export interface ConflictPrediction {
  id: string;
  repositoryId: string;
  branchA: string;
  branchB: string;
  hasConflicts: boolean;
  conflictingFiles: string[];
  severity: "none" | "low" | "medium" | "high";
  recommendation: string;
  predictedAt: Date;
  details: {
    commonAncestor?: string;
    branchACommit?: string;
    branchBCommit?: string;
    changesInA: number;
    changesInB: number;
    overlappingFiles: string[];
  };
}

export interface MergeBaseInfo {
  branch: string;
  target: string;
  mergeBase: string;
  aheadBy: number;
  behindBy: number;
  diverged: boolean;
  lastChecked: Date;
  branchCommit?: string;
  targetCommit?: string;
}

export interface SyncOperation {
  type: "pull" | "push" | "fetch" | "rebase";
  branch: string;
  remote?: string;
  force?: boolean;
}

export interface SyncResult {
  success: boolean;
  operation: SyncOperation;
  fromCommit?: string;
  toCommit?: string;
  filesChanged?: number;
  error?: string;
  duration: number;
}

export interface GitGraphNode {
  sha: string;
  message: string;
  author: string;
  date: Date;
  parents: string[];
  branches: string[];
  isHead: boolean;
  isMerge: boolean;
}

export interface GitGraphData {
  nodes: GitGraphNode[];
  edges: Array<{ from: string; to: string }>;
  branches: Array<{
    name: string;
    sha: string;
    isDefault: boolean;
    assignedTo?: string;
  }>;
}

export interface AssignBranchParams {
  repositoryId: string;
  agentId: string;
  branchName: string;
  baseBranch?: string;
  ttlMs?: number;
  taskId?: string;
  taskDescription?: string;
  reservedPatterns?: string[];
}

export interface AssignBranchResult {
  assignment: BranchAssignment | null;
  granted: boolean;
  error?: string;
  existingAssignment?: BranchAssignment;
}

export interface ReleaseBranchParams {
  repositoryId: string;
  agentId: string;
  branchName?: string;
}

export interface ReleaseBranchResult {
  released: boolean;
  releasedAssignments: string[];
  error?: string;
}

export interface RenewAssignmentParams {
  assignmentId: string;
  agentId: string;
  additionalTtlMs?: number;
}

export interface RenewAssignmentResult {
  renewed: boolean;
  newExpiresAt?: Date;
  error?: string;
}

export interface PredictConflictsParams {
  repositoryId: string;
  branchA: string;
  branchB: string;
}

export interface GetOverlappingFilesParams {
  repositoryId: string;
  branches: string[];
}

export interface FileOverlapReport {
  repositoryId: string;
  branches: string[];
  overlappingFiles: Array<{
    path: string;
    modifiedIn: string[];
    risk: "low" | "medium" | "high";
  }>;
  generatedAt: Date;
}

// ============================================================================
// Storage
// ============================================================================

/** In-memory storage for branch assignments */
const assignmentStore: Map<string, BranchAssignment> = new Map();

/** In-memory storage for conflict predictions (cached) */
const predictionCache: Map<string, ConflictPrediction> = new Map();

/** In-memory storage for merge base info (cached) */
const mergeBaseCache: Map<string, MergeBaseInfo> = new Map();

/** Cleanup interval handle */
let cleanupInterval: Timer | null = null;

/** Track which assignments have been warned about expiring */
const warnedAssignments: Set<string> = new Set();

let gitTablesReady = false;
let gitHydrated = false;

function ensureGitTables(): void {
  if (gitTablesReady) return;
  try {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS branch_assignments (
        id TEXT PRIMARY KEY,
        agent_id TEXT,
        repository_id TEXT NOT NULL,
        branch_name TEXT NOT NULL,
        base_branch TEXT NOT NULL DEFAULT 'main',
        status TEXT NOT NULL DEFAULT 'active',
        assigned_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        last_activity_at INTEGER NOT NULL,
        task_id TEXT,
        task_description TEXT,
        reserved_patterns TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS conflict_predictions (
        id TEXT PRIMARY KEY,
        repository_id TEXT NOT NULL,
        branch_a TEXT NOT NULL,
        branch_b TEXT NOT NULL,
        has_conflicts INTEGER NOT NULL DEFAULT 0,
        conflicting_files TEXT,
        severity TEXT NOT NULL DEFAULT 'none',
        recommendation TEXT,
        common_ancestor TEXT,
        changes_in_a INTEGER NOT NULL DEFAULT 0,
        changes_in_b INTEGER NOT NULL DEFAULT 0,
        overlapping_files TEXT,
        predicted_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `);
    gitTablesReady = true;
  } catch {
    // Ignore if sqlite is mocked
  }
}

function resolveNullableAgentFk(agentId: string): string | null {
  try {
    const row = sqlite
      .query(`SELECT id FROM agents WHERE id = ? LIMIT 1`)
      .get(agentId);
    return row ? agentId : null;
  } catch {
    return null;
  }
}

function persistAssignmentToDb(assignment: BranchAssignment): void {
  try {
    ensureGitTables();
    const fkAgentId = resolveNullableAgentFk(assignment.agentId);
    const reservedPayload = JSON.stringify({
      agentId: assignment.agentId,
      patterns: assignment.metadata.reservedPatterns ?? undefined,
    });
    sqlite
      .query(
        `DELETE FROM branch_assignments WHERE repository_id = ? AND branch_name = ? AND id != ?`,
      )
      .run(assignment.repositoryId, assignment.branchName, assignment.id);
    sqlite
      .query(
        `INSERT OR REPLACE INTO branch_assignments (
          id, agent_id, repository_id, branch_name, base_branch, status,
          assigned_at, expires_at, last_activity_at, task_id, task_description,
          reserved_patterns, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        assignment.id,
        fkAgentId,
        assignment.repositoryId,
        assignment.branchName,
        assignment.baseBranch,
        assignment.status,
        assignment.assignedAt.getTime(),
        assignment.expiresAt.getTime(),
        assignment.lastActivityAt.getTime(),
        assignment.metadata.taskId ?? null,
        assignment.metadata.taskDescription ?? null,
        reservedPayload,
        assignment.assignedAt.getTime(),
        assignment.lastActivityAt.getTime(),
      );
  } catch {
    // Ignore if sqlite is mocked
  }
}

function deleteAssignmentFromDb(assignmentId: string): void {
  try {
    ensureGitTables();
    sqlite
      .query(`DELETE FROM branch_assignments WHERE id = ?`)
      .run(assignmentId);
  } catch {
    // Ignore if sqlite is mocked
  }
}

function persistPredictionToDb(prediction: ConflictPrediction): void {
  try {
    ensureGitTables();
    const expiresAtMs = prediction.predictedAt.getTime() + 5 * 60 * 1000;
    sqlite
      .query(
        `INSERT OR REPLACE INTO conflict_predictions (
          id, repository_id, branch_a, branch_b, has_conflicts, conflicting_files,
          severity, recommendation, common_ancestor, changes_in_a, changes_in_b,
          overlapping_files, predicted_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        prediction.id,
        prediction.repositoryId,
        prediction.branchA,
        prediction.branchB,
        prediction.hasConflicts ? 1 : 0,
        JSON.stringify(prediction.conflictingFiles),
        prediction.severity,
        prediction.recommendation,
        prediction.details.commonAncestor ?? null,
        prediction.details.changesInA,
        prediction.details.changesInB,
        JSON.stringify(prediction.details.overlappingFiles),
        prediction.predictedAt.getTime(),
        expiresAtMs,
      );
  } catch {
    // Ignore if sqlite is mocked
  }
}

function hydrateGitDataFromDb(): void {
  if (gitHydrated) return;
  gitHydrated = true;
  try {
    ensureGitTables();
    const assignmentRows = sqlite
      .query(`SELECT * FROM branch_assignments`)
      .all() as Array<Record<string, unknown>>;

    for (const row of assignmentRows) {
      const id = String(row["id"]);
      if (assignmentStore.has(id)) continue;
      let agentId =
        typeof row["agent_id"] === "string" ? row["agent_id"] : "unknown";
      let reservedPatterns: string[] | undefined;
      if (typeof row["reserved_patterns"] === "string") {
        try {
          const parsed = JSON.parse(row["reserved_patterns"]);
          if (Array.isArray(parsed)) {
            reservedPatterns = parsed;
          } else if (parsed && typeof parsed === "object") {
            if (typeof parsed.agentId === "string") agentId = parsed.agentId;
            if (Array.isArray(parsed.patterns))
              reservedPatterns = parsed.patterns;
          }
        } catch {
          // Ignore parse error
        }
      }
      const assignment: BranchAssignment = {
        id,
        repositoryId: String(row["repository_id"]),
        agentId,
        branchName: String(row["branch_name"]),
        baseBranch: String(row["base_branch"] ?? "main"),
        status: String(row["status"] ?? "active") as BranchAssignmentStatus,
        assignedAt: new Date(Number(row["assigned_at"])),
        expiresAt: new Date(Number(row["expires_at"])),
        lastActivityAt: new Date(Number(row["last_activity_at"])),
        metadata: {
          ...(typeof row["task_id"] === "string" && {
            taskId: row["task_id"],
          }),
          ...(typeof row["task_description"] === "string" && {
            taskDescription: row["task_description"],
          }),
          ...(reservedPatterns !== undefined && { reservedPatterns }),
        },
      };
      assignmentStore.set(id, assignment);
    }

    const predictionRows = sqlite
      .query(`SELECT * FROM conflict_predictions`)
      .all() as Array<Record<string, unknown>>;

    for (const row of predictionRows) {
      const repositoryId = String(row["repository_id"]);
      const branchA = String(row["branch_a"]);
      const branchB = String(row["branch_b"]);
      const key = predictionCacheKey(repositoryId, branchA, branchB);
      if (predictionCache.has(key)) continue;
      let conflictingFiles: string[] = [];
      let overlappingFiles: string[] = [];
      try {
        if (typeof row["conflicting_files"] === "string") {
          conflictingFiles = JSON.parse(row["conflicting_files"]);
        }
      } catch {}
      try {
        if (typeof row["overlapping_files"] === "string") {
          overlappingFiles = JSON.parse(row["overlapping_files"]);
        }
      } catch {}
      const prediction: ConflictPrediction = {
        id: String(row["id"]),
        repositoryId,
        branchA,
        branchB,
        hasConflicts: Boolean(row["has_conflicts"]),
        conflictingFiles,
        severity: String(
          row["severity"] ?? "none",
        ) as ConflictPrediction["severity"],
        recommendation: String(row["recommendation"] ?? ""),
        predictedAt: new Date(Number(row["predicted_at"])),
        details: {
          ...(typeof row["common_ancestor"] === "string" && {
            commonAncestor: row["common_ancestor"],
          }),
          changesInA: Number(row["changes_in_a"] ?? 0),
          changesInB: Number(row["changes_in_b"] ?? 0),
          overlappingFiles,
        },
      };
      predictionCache.set(key, prediction);
    }
  } catch {
    // Ignore if sqlite is mocked
  }
}

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Generate a unique assignment ID.
 */
function generateAssignmentId(): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  const randomBytes = new Uint8Array(12);
  crypto.getRandomValues(randomBytes);
  let result = "";
  for (let i = 0; i < 12; i++) {
    const byte = randomBytes[i] ?? 0;
    result += chars.charAt(byte % chars.length);
  }
  return `gba_${result}`;
}

/**
 * Generate a unique prediction ID.
 */
function generatePredictionId(): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  const randomBytes = new Uint8Array(8);
  crypto.getRandomValues(randomBytes);
  let result = "";
  for (let i = 0; i < 8; i++) {
    const byte = randomBytes[i] ?? 0;
    result += chars.charAt(byte % chars.length);
  }
  return `gcp_${result}`;
}

/**
 * Create a cache key for conflict predictions.
 */
function predictionCacheKey(
  repositoryId: string,
  branchA: string,
  branchB: string,
): string {
  // Keep direction: the change counts and branch names belong to each side.
  return JSON.stringify([repositoryId, branchA, branchB]);
}

/**
 * Create a cache key for merge base info.
 */
function mergeBaseCacheKey(
  repositoryId: string,
  branch: string,
  target: string,
): string {
  return JSON.stringify([repositoryId, branch, target]);
}

/** An inspection failure must never be reported as a clean merge. */
export class GitAnalysisError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: 400 | 404 | 409 | 503,
  ) {
    super(message);
    this.name = "GitAnalysisError";
  }
}

const GIT_TIMEOUT_MS = 30_000;
const MAX_GIT_OUTPUT_BYTES = 16 * 1024 * 1024;

/** Run bounded Git plumbing against an explicitly registered checkout. */
async function inspectGit(
  path: string,
  args: string[],
  allowedExitCodes: number[] = [0],
): Promise<{ stdout: string; exitCode: number }> {
  const env: Record<string, string | undefined> = { ...process.env };
  // A gateway's own Git environment must not redirect another repository.
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_")) delete env[key];
  }
  env["GIT_TERMINAL_PROMPT"] = "0";
  env["GIT_OPTIONAL_LOCKS"] = "0";
  env["LC_ALL"] = "C";

  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(
      ["git", "--no-pager", "-c", "core.fsmonitor=false", "-C", path, ...args],
      {
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        detached: process.platform !== "win32",
      },
    );
  } catch {
    throw new GitAnalysisError(
      "GIT_UNAVAILABLE",
      "Git could not be started for the registered repository",
      503,
    );
  }

  const abort = new AbortController();
  const stop = () => {
    // Merge drivers may spawn children that inherit Git's output pipes.
    // This process group belongs to this inspection, never the gateway.
    if (process.platform !== "win32") {
      try {
        process.kill(-proc.pid, "SIGKILL");
      } catch {
        // The group may already have exited.
      }
    }
    try {
      proc.kill("SIGKILL");
    } catch {
      // The direct process may already have exited.
    }
    abort.abort();
  };
  const readOutput = async (stream: ReadableStream<Uint8Array>) => {
    const reader = stream.getReader();
    const cancel = () => {
      void reader.cancel().catch(() => {});
    };
    abort.signal.addEventListener("abort", cancel, { once: true });
    if (abort.signal.aborted) cancel();
    const decoder = new TextDecoder();
    let size = 0;
    let output = "";
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_GIT_OUTPUT_BYTES) {
          throw new GitAnalysisError(
            "GIT_OUTPUT_LIMIT",
            "Git analysis exceeded its output limit; narrow the requested history",
            503,
          );
        }
        output += decoder.decode(value, { stream: true });
      }
      return output + decoder.decode();
    } finally {
      abort.signal.removeEventListener("abort", cancel);
      reader.releaseLock();
    }
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // Reject independently of process exit or output-pipe EOF.
      reject(
        new GitAnalysisError("GIT_TIMEOUT", "Git analysis timed out", 503),
      );
      stop();
    }, GIT_TIMEOUT_MS);
  });

  try {
    const [stdout, stderr, exitCode] = await Promise.race([
      Promise.all([
        readOutput(proc.stdout as ReadableStream<Uint8Array>),
        readOutput(proc.stderr as ReadableStream<Uint8Array>),
        proc.exited,
      ]),
      deadline,
    ]);
    if (!allowedExitCodes.includes(exitCode)) {
      logger.warn(
        { operation: args[0], exitCode, stderr },
        "Git analysis failed",
      );
      throw new GitAnalysisError(
        "GIT_ANALYSIS_FAILED",
        `Git ${args[0]} failed; verify the checkout and Git installation`,
        503,
      );
    }
    return { stdout, exitCode };
  } catch (error) {
    stop();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function getAnalysisRepository(repositoryId: string) {
  const repo = await getFleetRepo(repositoryId);
  if (!repo) {
    throw new GitAnalysisError(
      "REPOSITORY_NOT_FOUND",
      "Fleet repository not found",
      404,
    );
  }
  if (!repo.localPath || !repo.isCloned) {
    throw new GitAnalysisError(
      "REPOSITORY_NOT_READY",
      "Clone the fleet repository before requesting Git analysis",
      409,
    );
  }
  let path: string;
  try {
    path = await realpath(repo.localPath);
  } catch {
    throw new GitAnalysisError(
      "REPOSITORY_NOT_READY",
      "The registered checkout is unavailable",
      409,
    );
  }
  const root = await inspectGit(
    path,
    ["rev-parse", "--show-toplevel"],
    [0, 128],
  );
  if (root.exitCode !== 0 || (await realpath(root.stdout.trimEnd())) !== path) {
    throw new GitAnalysisError(
      "REPOSITORY_NOT_READY",
      "The registered path must be the root of a Git working tree",
      409,
    );
  }
  return { path, defaultBranch: repo.defaultBranch ?? "main" };
}

async function resolveGitBranch(path: string, branch: string): Promise<string> {
  if (!branch || branch.startsWith("-") || branch.includes("\0")) {
    throw new GitAnalysisError(
      "INVALID_BRANCH",
      "Invalid Git branch name",
      400,
    );
  }
  // Never let a same-named tag or an arbitrary revision shadow a branch.
  const qualified = branch.startsWith("refs/");
  if (
    qualified &&
    !branch.startsWith("refs/heads/") &&
    !branch.startsWith("refs/remotes/")
  ) {
    throw new GitAnalysisError(
      "INVALID_BRANCH",
      "Only local branches and explicitly qualified remote branches are supported",
      400,
    );
  }
  const branchRef = qualified ? branch : `refs/heads/${branch}`;
  const valid = await inspectGit(path, ["check-ref-format", branchRef], [0, 1]);
  if (valid.exitCode !== 0) {
    throw new GitAnalysisError(
      "INVALID_BRANCH",
      "Invalid Git branch name",
      400,
    );
  }
  const ref = await inspectGit(
    path,
    ["rev-parse", "--verify", "--end-of-options", `${branchRef}^{commit}`],
    [0, 128],
  );
  if (ref.exitCode !== 0) {
    throw new GitAnalysisError(
      "BRANCH_NOT_FOUND",
      `Git branch not found: ${branch}`,
      404,
    );
  }
  return ref.stdout.trim();
}

async function findMergeBase(
  path: string,
  a: string,
  b: string,
): Promise<string> {
  const base = await inspectGit(path, ["merge-base", a, b], [0, 1]);
  if (base.exitCode !== 0 || !base.stdout.trim()) {
    throw new GitAnalysisError(
      "UNRELATED_HISTORIES",
      "The branches have no common ancestor; a clean merge cannot be assumed",
      409,
    );
  }
  return base.stdout.trim();
}

async function getChangedPaths(
  path: string,
  base: string,
  head: string,
): Promise<string[]> {
  const diff = await inspectGit(path, [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "--name-only",
    "-z",
    base,
    head,
    "--",
  ]);
  return diff.stdout.split("\0").filter(Boolean);
}

/**
 * Publish a WebSocket event for git coordination changes.
 */
function publishGitEvent(
  repositoryId: string,
  eventType: MessageType,
  payload: Record<string, unknown>,
): void {
  const hub = getHub();
  const channel: Channel = { type: "workspace:git", workspaceId: repositoryId };
  hub.publish(channel, eventType, payload, { workspaceId: repositoryId });
}

// ============================================================================
// Branch Assignment Operations
// ============================================================================

/**
 * Assign a branch to an agent with exclusive ownership.
 */
export async function assignBranch(
  params: AssignBranchParams,
): Promise<AssignBranchResult> {
  hydrateGitDataFromDb();
  const correlationId = getCorrelationId();
  const log = logger.child({
    correlationId,
    repositoryId: params.repositoryId,
    agentId: params.agentId,
    branchName: params.branchName,
  });

  // Validate branch name
  if (!params.branchName || params.branchName.trim() === "") {
    return {
      assignment: null,
      granted: false,
      error: "Branch name is required",
    };
  }

  // Check if branch is already assigned
  const existingAssignment = Array.from(assignmentStore.values()).find(
    (a) =>
      a.repositoryId === params.repositoryId &&
      a.branchName === params.branchName &&
      a.status === "active" &&
      a.expiresAt > new Date(),
  );

  if (existingAssignment) {
    // If same agent, return existing assignment
    if (existingAssignment.agentId === params.agentId) {
      log.debug("Agent already owns this branch assignment");
      return {
        assignment: existingAssignment,
        granted: true,
      };
    }

    // Branch is held by another agent
    log.info(
      { existingAgentId: existingAssignment.agentId },
      "Branch already assigned to another agent",
    );
    return {
      assignment: null,
      granted: false,
      error: `Branch is already assigned to agent ${existingAssignment.agentId}`,
      existingAssignment,
    };
  }

  // Calculate TTL
  let ttlMs = params.ttlMs ?? DEFAULT_ASSIGNMENT_TTL_MS;
  if (ttlMs > MAX_ASSIGNMENT_TTL_MS) {
    log.debug({ requestedTtl: ttlMs }, "TTL capped to maximum");
    ttlMs = MAX_ASSIGNMENT_TTL_MS;
  }

  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlMs);

  const assignment: BranchAssignment = {
    id: generateAssignmentId(),
    repositoryId: params.repositoryId,
    agentId: params.agentId,
    branchName: params.branchName,
    baseBranch: params.baseBranch ?? "main",
    status: "active",
    assignedAt: now,
    expiresAt,
    lastActivityAt: now,
    metadata: {
      ...(params.taskId !== undefined && { taskId: params.taskId }),
      ...(params.taskDescription !== undefined && {
        taskDescription: params.taskDescription,
      }),
      ...(params.reservedPatterns !== undefined && {
        reservedPatterns: params.reservedPatterns,
      }),
    },
  };

  assignmentStore.set(assignment.id, assignment);
  persistAssignmentToDb(assignment);

  log.info(
    {
      assignmentId: assignment.id,
      expiresAt: expiresAt.toISOString(),
    },
    "Branch assigned to agent",
  );

  // Publish assignment event
  publishGitEvent(params.repositoryId, "git.branch.assigned", {
    assignmentId: assignment.id,
    repositoryId: params.repositoryId,
    agentId: params.agentId,
    branchName: params.branchName,
    baseBranch: assignment.baseBranch,
    assignedAt: now.toISOString(),
    expiresAt: expiresAt.toISOString(),
  });

  return {
    assignment,
    granted: true,
  };
}

/**
 * Release branch assignment(s) for an agent.
 */
export async function releaseBranch(
  params: ReleaseBranchParams,
): Promise<ReleaseBranchResult> {
  hydrateGitDataFromDb();
  const correlationId = getCorrelationId();
  const log = logger.child({
    correlationId,
    repositoryId: params.repositoryId,
    agentId: params.agentId,
    branchName: params.branchName,
  });

  const releasedAssignments: string[] = [];

  for (const [id, assignment] of assignmentStore) {
    if (
      assignment.repositoryId === params.repositoryId &&
      assignment.agentId === params.agentId &&
      assignment.status === "active"
    ) {
      // If specific branch requested, only release that one
      if (params.branchName && assignment.branchName !== params.branchName) {
        continue;
      }

      assignmentStore.delete(id);
      deleteAssignmentFromDb(id);
      warnedAssignments.delete(id);
      releasedAssignments.push(id);

      log.info(
        { assignmentId: id, branchName: assignment.branchName },
        "Branch assignment released",
      );

      // Publish release event
      publishGitEvent(params.repositoryId, "git.branch.released", {
        assignmentId: id,
        repositoryId: params.repositoryId,
        agentId: params.agentId,
        branchName: assignment.branchName,
        releasedAt: new Date().toISOString(),
      });
    }
  }

  if (releasedAssignments.length === 0 && params.branchName) {
    return {
      released: false,
      releasedAssignments: [],
      error: "No matching assignment found",
    };
  }

  return {
    released: releasedAssignments.length > 0,
    releasedAssignments,
  };
}

/**
 * Renew a branch assignment to extend its TTL.
 */
export async function renewAssignment(
  params: RenewAssignmentParams,
): Promise<RenewAssignmentResult> {
  hydrateGitDataFromDb();
  const correlationId = getCorrelationId();
  const log = logger.child({
    correlationId,
    assignmentId: params.assignmentId,
    agentId: params.agentId,
  });

  const assignment = assignmentStore.get(params.assignmentId);

  if (!assignment) {
    return {
      renewed: false,
      error: "Assignment not found",
    };
  }

  if (assignment.agentId !== params.agentId) {
    log.warn(
      { holderId: assignment.agentId },
      "Attempt to renew assignment by non-holder",
    );
    return {
      renewed: false,
      error: "Agent does not hold this assignment",
    };
  }

  if (assignment.status !== "active") {
    return {
      renewed: false,
      error: `Cannot renew assignment with status: ${assignment.status}`,
    };
  }

  // Calculate new expiration
  const now = new Date();
  const baseTime = assignment.expiresAt > now ? assignment.expiresAt : now;
  const additionalTtlMs = params.additionalTtlMs ?? DEFAULT_ASSIGNMENT_TTL_MS;
  const cappedTtl = Math.min(additionalTtlMs, MAX_ASSIGNMENT_TTL_MS);
  const newExpiresAt = new Date(baseTime.getTime() + cappedTtl);

  assignment.expiresAt = newExpiresAt;
  assignment.lastActivityAt = now;
  persistAssignmentToDb(assignment);
  warnedAssignments.delete(assignment.id);

  log.info(
    {
      previousExpiry: baseTime.toISOString(),
      newExpiry: newExpiresAt.toISOString(),
    },
    "Assignment renewed",
  );

  // Publish renewal event
  publishGitEvent(assignment.repositoryId, "git.branch.renewed", {
    assignmentId: assignment.id,
    repositoryId: assignment.repositoryId,
    agentId: assignment.agentId,
    branchName: assignment.branchName,
    newExpiresAt: newExpiresAt.toISOString(),
    renewedAt: now.toISOString(),
  });

  return {
    renewed: true,
    newExpiresAt,
  };
}

/**
 * Get all branch assignments for a repository.
 */
export async function getBranchAssignments(
  repositoryId: string,
  options?: { includeExpired?: boolean; agentId?: string },
): Promise<BranchAssignment[]> {
  hydrateGitDataFromDb();
  const now = new Date();
  const assignments = Array.from(assignmentStore.values()).filter((a) => {
    if (a.repositoryId !== repositoryId) return false;
    if (options?.agentId && a.agentId !== options.agentId) return false;
    if (!options?.includeExpired && a.expiresAt <= now) return false;
    return true;
  });

  // Sort by assigned time (newest first)
  assignments.sort((a, b) => b.assignedAt.getTime() - a.assignedAt.getTime());

  return assignments;
}

/**
 * Get a specific branch assignment by ID.
 */
export async function getAssignment(
  assignmentId: string,
): Promise<BranchAssignment | null> {
  hydrateGitDataFromDb();
  return assignmentStore.get(assignmentId) ?? null;
}

/**
 * Update assignment status (e.g., mark as merged or stale).
 */
export async function updateAssignmentStatus(
  assignmentId: string,
  status: BranchAssignmentStatus,
  agentId?: string,
): Promise<boolean> {
  hydrateGitDataFromDb();
  const assignment = assignmentStore.get(assignmentId);
  if (!assignment) return false;

  // If agentId provided, verify ownership
  if (agentId && assignment.agentId !== agentId) return false;

  const previousStatus = assignment.status;
  assignment.status = status;
  assignment.lastActivityAt = new Date();
  persistAssignmentToDb(assignment);

  logger.info(
    {
      assignmentId,
      previousStatus,
      newStatus: status,
    },
    "Assignment status updated",
  );

  // Publish status change event
  publishGitEvent(assignment.repositoryId, "git.branch.status_changed", {
    assignmentId,
    repositoryId: assignment.repositoryId,
    branchName: assignment.branchName,
    previousStatus,
    newStatus: status,
    updatedAt: new Date().toISOString(),
  });

  return true;
}

// ============================================================================
// Conflict Prediction Operations
// ============================================================================

/**
 * Predict conflicts between two branches.
 *
 * Analyze committed changes using Git's merge engine without checking out,
 * staging, or modifying any working-tree files.
 */
export async function predictConflicts(
  params: PredictConflictsParams,
): Promise<ConflictPrediction> {
  hydrateGitDataFromDb();
  const correlationId = getCorrelationId();
  const log = logger.child({
    correlationId,
    repositoryId: params.repositoryId,
    branchA: params.branchA,
    branchB: params.branchB,
  });

  const repo = await getAnalysisRepository(params.repositoryId);
  const [commitA, commitB] = await Promise.all([
    resolveGitBranch(repo.path, params.branchA),
    resolveGitBranch(repo.path, params.branchB),
  ]);
  const cacheKey = predictionCacheKey(
    params.repositoryId,
    params.branchA,
    params.branchB,
  );
  const cached = predictionCache.get(cacheKey);

  // Re-resolve both refs on every request: an external agent may have committed
  // since the last prediction. Legacy/persisted entries without revisions are
  // recomputed rather than trusting a stale clean-merge result after restart.
  if (
    cached &&
    cached.details.branchACommit === commitA &&
    cached.details.branchBCommit === commitB &&
    Date.now() - cached.predictedAt.getTime() < 5 * 60 * 1000
  ) {
    log.debug("Returning cached conflict prediction");
    return cached;
  }

  const commonAncestor = await findMergeBase(repo.path, commitA, commitB);
  const [changesA, changesB, merge] = await Promise.all([
    getChangedPaths(repo.path, commonAncestor, commitA),
    getChangedPaths(repo.path, commonAncestor, commitB),
    inspectGit(
      repo.path,
      [
        "merge-tree",
        "--write-tree",
        "--name-only",
        "--no-messages",
        "-z",
        commitA,
        commitB,
      ],
      [0, 1],
    ),
  ]);
  const changedInB = new Set(changesB);
  const overlappingFiles = changesA.filter((file) => changedInB.has(file));
  // The first NUL-delimited field is the result tree OID, followed by paths.
  // Exit status is authoritative: directory conflicts can have no file stages.
  const conflictingFiles = [
    ...new Set(merge.stdout.split("\0").slice(1).filter(Boolean)),
  ];
  const hasConflicts = merge.exitCode === 1;
  const now = new Date();
  const prediction: ConflictPrediction = {
    id: generatePredictionId(),
    repositoryId: params.repositoryId,
    branchA: params.branchA,
    branchB: params.branchB,
    hasConflicts,
    conflictingFiles,
    severity: hasConflicts
      ? conflictingFiles.length > 5
        ? "high"
        : "medium"
      : "none",
    recommendation: hasConflicts
      ? "Git detected merge conflicts. Coordinate with the other agent and resolve them before merging."
      : overlappingFiles.length > 0
        ? "Git can merge these commits automatically, but both branches change shared files. Review the combined behavior."
        : "Git can merge these commits cleanly. Uncommitted working-tree changes are not included.",
    predictedAt: now,
    details: {
      commonAncestor,
      branchACommit: commitA,
      branchBCommit: commitB,
      changesInA: changesA.length,
      changesInB: changesB.length,
      overlappingFiles,
    },
  };

  // Update cache and persist to SQLite
  predictionCache.set(cacheKey, prediction);
  persistPredictionToDb(prediction);

  log.info(
    {
      predictionId: prediction.id,
      hasConflicts: prediction.hasConflicts,
      severity: prediction.severity,
      conflictCount: prediction.conflictingFiles.length,
    },
    "Conflict prediction completed",
  );

  return prediction;
}

/**
 * Get files that are being modified across multiple branches.
 */
export async function getOverlappingFiles(
  params: GetOverlappingFilesParams,
): Promise<FileOverlapReport> {
  const correlationId = getCorrelationId();
  const log = logger.child({
    correlationId,
    repositoryId: params.repositoryId,
    branchCount: params.branches.length,
  });

  const repo = await getAnalysisRepository(params.repositoryId);
  const branches = [...new Set(params.branches)];
  if (branches.length > 20) {
    throw new GitAnalysisError(
      "INVALID_BRANCHES",
      "Compare at most 20 branches at a time",
      400,
    );
  }
  const commits = new Map<string, string>();
  for (const branch of branches) {
    commits.set(branch, await resolveGitBranch(repo.path, branch));
  }
  const pathBranches = new Map<string, Set<string>>();
  // Each pair uses its own merge base. A single octopus base would incorrectly
  // mark shared, already-merged work as concurrent edits on unrelated branches.
  for (let i = 0; i < branches.length; i++) {
    for (let j = i + 1; j < branches.length; j++) {
      const a = branches[i]!;
      const b = branches[j]!;
      const commitA = commits.get(a)!;
      const commitB = commits.get(b)!;
      const base = await findMergeBase(repo.path, commitA, commitB);
      const [changesA, changesB] = await Promise.all([
        getChangedPaths(repo.path, base, commitA),
        getChangedPaths(repo.path, base, commitB),
      ]);
      const changedInB = new Set(changesB);
      for (const path of changesA) {
        if (!changedInB.has(path)) continue;
        const owners = pathBranches.get(path) ?? new Set<string>();
        owners.add(a);
        owners.add(b);
        pathBranches.set(path, owners);
      }
    }
  }

  // Build overlap report
  const overlappingFiles: FileOverlapReport["overlappingFiles"] = [];

  for (const [path, owners] of pathBranches) {
    overlappingFiles.push({
      path,
      modifiedIn: [...owners],
      risk: owners.size > 2 ? "high" : "medium",
    });
  }

  const report: FileOverlapReport = {
    repositoryId: params.repositoryId,
    branches,
    overlappingFiles,
    generatedAt: new Date(),
  };

  log.info(
    { overlappingCount: overlappingFiles.length },
    "Overlapping files report generated",
  );

  return report;
}

/**
 * Get merge base information between a branch and target.
 */
export async function getMergeBase(
  repositoryId: string,
  branch: string,
  target: string,
): Promise<MergeBaseInfo> {
  const repo = await getAnalysisRepository(repositoryId);
  const [branchCommit, targetCommit] = await Promise.all([
    resolveGitBranch(repo.path, branch),
    resolveGitBranch(repo.path, target),
  ]);
  const cacheKey = mergeBaseCacheKey(repositoryId, branch, target);
  const cached = mergeBaseCache.get(cacheKey);

  // Cache valid for 1 minute
  if (
    cached &&
    cached.branchCommit === branchCommit &&
    cached.targetCommit === targetCommit &&
    Date.now() - cached.lastChecked.getTime() < 60 * 1000
  ) {
    return cached;
  }

  const [mergeBase, counts] = await Promise.all([
    findMergeBase(repo.path, branchCommit, targetCommit),
    inspectGit(repo.path, [
      "rev-list",
      "--left-right",
      "--count",
      `${branchCommit}...${targetCommit}`,
    ]),
  ]);
  const [aheadBy = 0, behindBy = 0] = counts.stdout
    .trim()
    .split(/\s+/)
    .map(Number);
  const info: MergeBaseInfo = {
    branch,
    target,
    mergeBase,
    aheadBy,
    behindBy,
    diverged: aheadBy > 0 && behindBy > 0,
    lastChecked: new Date(),
    branchCommit,
    targetCommit,
  };

  mergeBaseCache.set(cacheKey, info);
  return info;
}

// ============================================================================
// Git Graph Operations
// ============================================================================

/**
 * Get git graph data for visualization.
 *
 * Return real local branches, commits and parent edges with assignment metadata.
 */
export async function getGitGraph(
  repositoryId: string,
  options?: {
    maxCommits?: number;
    branches?: string[];
  },
): Promise<GitGraphData> {
  const maxCommits = options?.maxCommits ?? 50;
  if (!Number.isInteger(maxCommits) || maxCommits < 1 || maxCommits > 1000) {
    throw new GitAnalysisError(
      "INVALID_LIMIT",
      "maxCommits must be an integer between 1 and 1000",
      400,
    );
  }
  const filterBranches = options?.branches;
  const repo = await getAnalysisRepository(repositoryId);
  const assignments = await getBranchAssignments(repositoryId);

  // Build branch info
  const branches: GitGraphData["branches"] = [];
  const assignedBranches = new Map<string, string>();

  for (const assignment of assignments) {
    assignedBranches.set(assignment.branchName, assignment.agentId);
  }

  const refs = await inspectGit(repo.path, [
    "for-each-ref",
    "--format=%(refname:lstrip=2)%00%(objectname)",
    "refs/heads/",
  ]);
  for (const line of refs.stdout.trimEnd().split("\n")) {
    if (!line) continue;
    const [name, sha] = line.split("\0");
    if (!name || !sha) continue;
    const assignedTo = assignedBranches.get(name);
    branches.push({
      name,
      sha,
      isDefault: name === repo.defaultBranch,
      ...(assignedTo && { assignedTo }),
    });
  }

  // Filter if specific branches requested
  const filteredBranches = filterBranches
    ? branches.filter((b) => filterBranches.includes(b.name))
    : branches;

  for (const branch of filterBranches ?? []) {
    if (!branches.some((item) => item.name === branch)) {
      throw new GitAnalysisError(
        "BRANCH_NOT_FOUND",
        `Git branch not found: ${branch}`,
        404,
      );
    }
  }
  const head = await inspectGit(
    repo.path,
    ["rev-parse", "--verify", "HEAD"],
    [0, 128],
  );
  const headSha = head.exitCode === 0 ? head.stdout.trim() : undefined;
  const tips = new Set(filteredBranches.map((branch) => branch.sha));
  if (!filterBranches && headSha) tips.add(headSha); // Include detached HEAD.
  if (tips.size === 0)
    return { nodes: [], edges: [], branches: filteredBranches };
  const history = await inspectGit(repo.path, [
    "log",
    "--topo-order",
    `--max-count=${maxCommits}`,
    "-z",
    "--format=%H%x00%P%x00%an%x00%aI%x00%s",
    ...tips,
    "--",
  ]);
  const fields = history.stdout.split("\0");
  const nodes: GitGraphNode[] = [];
  for (let i = 0; i + 4 < fields.length; i += 5) {
    const sha = fields[i]!;
    const parents = fields[i + 1]!.split(" ").filter(Boolean);
    nodes.push({
      sha,
      parents,
      author: fields[i + 2]!,
      date: new Date(fields[i + 3]!),
      message: fields[i + 4]!,
      branches: filteredBranches
        .filter((branch) => branch.sha === sha)
        .map((branch) => branch.name),
      isHead: sha === headSha,
      isMerge: parents.length > 1,
    });
  }
  const visible = new Set(nodes.map((node) => node.sha));
  const edges = nodes.flatMap((node) =>
    node.parents
      .filter((parent) => visible.has(parent))
      .map((parent) => ({ from: node.sha, to: parent })),
  );
  return { nodes, edges, branches: filteredBranches };
}

// ============================================================================
// Sync Operations
// ============================================================================

/**
 * Coordinate a sync operation for a branch.
 *
 * This validates the operation and coordinates with the assignment system.
 * Actual git operations would be executed by the agent.
 */
export async function coordinateSync(
  repositoryId: string,
  agentId: string,
  operation: SyncOperation,
): Promise<{
  approved: boolean;
  error?: string;
  warnings: string[];
  recommendations: string[];
}> {
  const correlationId = getCorrelationId();
  const log = logger.child({
    correlationId,
    repositoryId,
    agentId,
    operation: operation.type,
    branch: operation.branch,
  });

  const warnings: string[] = [];
  const recommendations: string[] = [];

  // Check if agent has assignment for this branch
  const assignment = Array.from(assignmentStore.values()).find(
    (a) =>
      a.repositoryId === repositoryId &&
      a.branchName === operation.branch &&
      a.agentId === agentId &&
      a.status === "active",
  );

  if (!assignment) {
    // For push operations, require assignment
    if (operation.type === "push") {
      return {
        approved: false,
        error: "Agent does not have branch assignment for push operations",
        warnings,
        recommendations: ["Request branch assignment before pushing"],
      };
    }

    // For pull/fetch, allow but recommend getting assignment
    recommendations.push(
      "Consider requesting branch assignment for coordinated work",
    );
  }

  // Check for force operations
  if (operation.force) {
    warnings.push(
      "Force operations can cause data loss. Ensure other agents are not affected.",
    );

    // Check if other agents have work on related branches
    const otherAssignments = Array.from(assignmentStore.values()).filter(
      (a) =>
        a.repositoryId === repositoryId &&
        a.agentId !== agentId &&
        a.status === "active",
    );

    if (otherAssignments.length > 0) {
      warnings.push(
        `${otherAssignments.length} other agent(s) have active branch assignments`,
      );
    }
  }

  // Check for potential conflicts on push
  if (operation.type === "push" && assignment) {
    const baseBranch = assignment.baseBranch;
    const prediction = await predictConflicts({
      repositoryId,
      branchA: operation.branch,
      branchB: baseBranch,
    });

    if (prediction.hasConflicts) {
      warnings.push(
        `Potential conflicts detected with ${baseBranch}: ${prediction.conflictingFiles.length} file(s)`,
      );
      recommendations.push(prediction.recommendation);
    }
  }

  log.info(
    {
      approved: true,
      warningCount: warnings.length,
    },
    "Sync operation coordination completed",
  );

  // Publish sync event
  publishGitEvent(repositoryId, "git.sync.coordinated", {
    repositoryId,
    agentId,
    operation: operation.type,
    branch: operation.branch,
    approved: true,
    warnings,
    coordinatedAt: new Date().toISOString(),
  });

  return {
    approved: true,
    warnings,
    recommendations,
  };
}

/**
 * Record the result of a sync operation.
 */
export async function recordSyncResult(
  repositoryId: string,
  agentId: string,
  result: SyncResult,
): Promise<void> {
  const correlationId = getCorrelationId();
  const log = logger.child({
    correlationId,
    repositoryId,
    agentId,
    operation: result.operation.type,
    success: result.success,
  });

  // Update assignment activity
  const assignment = Array.from(assignmentStore.values()).find(
    (a) =>
      a.repositoryId === repositoryId &&
      a.branchName === result.operation.branch &&
      a.agentId === agentId &&
      a.status === "active",
  );

  if (assignment) {
    assignment.lastActivityAt = new Date();
  }

  log.info(
    {
      fromCommit: result.fromCommit,
      toCommit: result.toCommit,
      filesChanged: result.filesChanged,
      duration: result.duration,
      error: result.error,
    },
    "Sync result recorded",
  );

  // Publish sync result event
  publishGitEvent(repositoryId, "git.sync.completed", {
    repositoryId,
    agentId,
    operation: result.operation.type,
    branch: result.operation.branch,
    success: result.success,
    fromCommit: result.fromCommit,
    toCommit: result.toCommit,
    filesChanged: result.filesChanged,
    duration: result.duration,
    error: result.error,
    completedAt: new Date().toISOString(),
  });

  // Clear related caches
  if (result.success && result.operation.type === "push") {
    const branch = result.operation.branch;
    // Invalidate conflict predictions involving this branch
    for (const [key, prediction] of predictionCache) {
      if (
        prediction.repositoryId === repositoryId &&
        (prediction.branchA === branch || prediction.branchB === branch)
      ) {
        predictionCache.delete(key);
      }
    }

    // Invalidate merge base cache
    for (const key of mergeBaseCache.keys()) {
      const [repo, source, target] = JSON.parse(key) as string[];
      if (repo === repositoryId && (source === branch || target === branch)) {
        mergeBaseCache.delete(key);
      }
    }
  }
}

// ============================================================================
// Background Cleanup
// ============================================================================

/**
 * Clean up expired assignments and warn about expiring ones.
 */
async function cleanupExpiredAssignments(): Promise<number> {
  const now = new Date();
  const warningThreshold = new Date(now.getTime() + EXPIRATION_WARNING_MS);
  let cleanedCount = 0;

  for (const [id, assignment] of assignmentStore) {
    if (assignment.expiresAt <= now && assignment.status === "active") {
      // Expired - mark as expired
      assignment.status = "expired";
      cleanedCount++;

      logger.debug(
        {
          assignmentId: id,
          repositoryId: assignment.repositoryId,
          agentId: assignment.agentId,
          branchName: assignment.branchName,
        },
        "Branch assignment expired",
      );

      // Publish expiration event
      publishGitEvent(assignment.repositoryId, "git.branch.expired", {
        assignmentId: id,
        repositoryId: assignment.repositoryId,
        agentId: assignment.agentId,
        branchName: assignment.branchName,
        expiredAt: now.toISOString(),
      });

      warnedAssignments.delete(id);
    } else if (
      assignment.status === "active" &&
      assignment.expiresAt <= warningThreshold &&
      !warnedAssignments.has(id)
    ) {
      // About to expire - publish warning
      publishGitEvent(assignment.repositoryId, "git.branch.expiring", {
        assignmentId: id,
        repositoryId: assignment.repositoryId,
        agentId: assignment.agentId,
        branchName: assignment.branchName,
        expiresAt: assignment.expiresAt.toISOString(),
        expiresInMs: assignment.expiresAt.getTime() - now.getTime(),
      });
      warnedAssignments.add(id);
    }
  }

  // Clean old expired assignments (older than 1 hour)
  const oldThreshold = new Date(now.getTime() - 60 * 60 * 1000);
  for (const [id, assignment] of assignmentStore) {
    if (
      assignment.status === "expired" &&
      assignment.expiresAt < oldThreshold
    ) {
      assignmentStore.delete(id);
    }
  }

  if (cleanedCount > 0) {
    logger.info({ cleanedCount }, "Assignment cleanup completed");
  }

  return cleanedCount;
}

/**
 * Start the background cleanup job.
 */
export function startGitCleanupJob(): void {
  if (cleanupInterval) {
    return;
  }

  cleanupInterval = setInterval(() => {
    cleanupExpiredAssignments().catch((err) => {
      logger.error({ error: err }, "Error in git assignment cleanup job");
    });
  }, CLEANUP_INTERVAL_MS);

  if (cleanupInterval.unref) {
    cleanupInterval.unref();
  }

  logger.info(
    { intervalMs: CLEANUP_INTERVAL_MS },
    "Git assignment cleanup job started",
  );
}

/**
 * Stop the background cleanup job.
 */
export function stopGitCleanupJob(): void {
  if (cleanupInterval) {
    clearInterval(cleanupInterval);
    cleanupInterval = null;
    logger.info("Git assignment cleanup job stopped");
  }
}

// ============================================================================
// Statistics
// ============================================================================

/**
 * Get git coordination statistics.
 */
export function getGitStats(): {
  totalActiveAssignments: number;
  byRepository: Record<string, number>;
  byStatus: Record<BranchAssignmentStatus, number>;
  predictionCacheSize: number;
  mergeBaseCacheSize: number;
} {
  hydrateGitDataFromDb();
  const now = new Date();
  const activeAssignments = Array.from(assignmentStore.values()).filter(
    (a) => a.status === "active" && a.expiresAt > now,
  );

  const byRepository: Record<string, number> = {};
  const byStatus: Record<BranchAssignmentStatus, number> = {
    active: 0,
    stale: 0,
    merged: 0,
    expired: 0,
  };

  for (const assignment of assignmentStore.values()) {
    byRepository[assignment.repositoryId] =
      (byRepository[assignment.repositoryId] ?? 0) + 1;
    byStatus[assignment.status]++;
  }

  return {
    totalActiveAssignments: activeAssignments.length,
    byRepository,
    byStatus,
    predictionCacheSize: predictionCache.size,
    mergeBaseCacheSize: mergeBaseCache.size,
  };
}

// ============================================================================
// Testing Utilities
// ============================================================================

/** Clear all git coordination data. Only for testing. */
export function _clearAllGitData(): void {
  assignmentStore.clear();
  predictionCache.clear();
  mergeBaseCache.clear();
  warnedAssignments.clear();
  gitHydrated = true;
  try {
    ensureGitTables();
    sqlite.query(`DELETE FROM branch_assignments`).run();
    sqlite.query(`DELETE FROM conflict_predictions`).run();
  } catch {
    // Ignore if sqlite is mocked
  }
}

/** Evict only in-memory git cache to test SQLite hydration on restart. */
export function _evictGitCacheForTesting(): void {
  assignmentStore.clear();
  predictionCache.clear();
  mergeBaseCache.clear();
  warnedAssignments.clear();
  gitHydrated = false;
}

/** Get the raw assignment store. Only for testing. */
export function _getAssignmentStore(): Map<string, BranchAssignment> {
  return assignmentStore;
}
