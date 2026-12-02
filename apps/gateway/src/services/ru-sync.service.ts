/**
 * RU Sync Service - Fleet Synchronization Operations.
 *
 * Handles clone, pull, fetch, and push operations for fleet repositories.
 * Spawns RU CLI processes and tracks results in the database.
 */

import { mkdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { type Subprocess, spawn } from "bun";
import {
  and,
  count,
  countDistinct,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import { db } from "../db";
import { fleetRepos, fleetSyncOps } from "../db/schema";
import { getCorrelationId } from "../middleware/correlation";
import { logger } from "./logger";
import { getMaintenanceState } from "./maintenance.service";
import {
  publishRepoUpdated,
  publishSyncCancelled,
  publishSyncCompleted,
  publishSyncProgress,
  publishSyncStarted,
} from "./ru-events";
import type { FleetRepo, RepoStatus } from "./ru-fleet.service";

// ============================================================================
// Types
// ============================================================================

export type SyncOperation = "clone" | "pull" | "fetch" | "push" | "preview";
export type SyncStatus =
  | "pending"
  | "running"
  | "success"
  | "failed"
  | "cancelled";

export interface SyncOptions {
  /** Number of parallel sync operations (default: 4) */
  parallelism?: number;
  /** Don't actually sync, just report what would happen */
  dryRun?: boolean;
  /** RU sync has no force mode; true is rejected before starting work. */
  force?: boolean;
  /** Maximum lifetime of each RU command, in seconds (default: 300). */
  timeoutSeconds?: number;
  /** Filter which repos to sync */
  filter?: {
    repos?: string[];
    group?: string;
    owner?: string;
  };
}

export interface SyncOpRecord {
  id: string;
  repoId: string | null;
  repoFullName: string;
  operation: SyncOperation;
  status: SyncStatus;
  startedAt: Date | null;
  completedAt: Date | null;
  durationMs: number | null;
  fromCommit: string | null;
  toCommit: string | null;
  commitCount: number | null;
  filesChanged: number | null;
  error: string | null;
  errorCode: string | null;
  retryCount: number;
  triggeredBy: string | null;
  correlationId: string | null;
  createdAt: Date;
}

export interface SyncProgress {
  sessionId: string;
  total: number;
  completed: number;
  failed: number;
  cancelled: number;
  current?: string;
}

export interface SyncResult {
  sessionId: string;
  total: number;
  completed: number;
  failed: number;
  cancelled: number;
  durationMs: number;
  operations: SyncOpRecord[];
}

export interface SyncSessionSummary {
  sessionId: string;
  status: SyncStatus;
  total: number;
  pending: number;
  running: number;
  completed: number;
  failed: number;
  cancelled: number;
  preview: boolean;
  localOwner: boolean;
  triggeredBy: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface SyncAdmission {
  sessionId: string;
  targets: Array<{ repoId: string; fullName: string; path: string }>;
}

// ============================================================================
// State
// ============================================================================

interface SyncTarget {
  repo: FleetRepo;
  operationId: string;
  path: string;
  ownershipKeys: string[];
}

interface ActiveSyncSession {
  controller: AbortController;
  completion: Promise<void>;
  processes: Set<Subprocess>;
  startTime: number;
  targets: SyncTarget[];
}

const activeSessions = new Map<string, ActiveSyncSession>();
// Configuration reads have no journaled mutation yet, but shutdown still owns
// their subprocesses until they settle.
const activePreparations = new Set<ActiveSyncSession>();
// Reserve pending repositories too, before any worker yields to the event loop.
const repositoryOwners = new Map<string, string>();

export class SyncStateError extends Error {
  readonly code = "FLEET_SYNC_IN_PROGRESS";
}

export class SyncValidationError extends Error {
  readonly code = "INVALID_SYNC_OPTIONS";
}

export class SyncUnavailableError extends Error {
  readonly code = "GATEWAY_UNAVAILABLE";
}

function requireSyncAdmission(): void {
  if (getMaintenanceState().mode !== "running")
    throw new SyncUnavailableError(
      "Fleet sync is suspended during maintenance or shutdown",
    );
}

class SyncExecutionError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

// ============================================================================
// Helpers
// ============================================================================

const MAX_LOG_BYTES = 5 * 1024 * 1024;

const DEFAULT_TIMEOUT_SECONDS = 300;
const TERMINATION_GRACE_MS = 2_000;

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

      const captured = value.subarray(0, maxBytes - capturedBytes);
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
  if (signal.aborted)
    throw new SyncExecutionError("SYNC_CANCELLED", "Fleet sync cancelled");
}

/** A cancelled session owns its processes until exit and pipe cleanup settle. */
async function runSyncCommand(
  session: ActiveSyncSession,
  args: string[],
  env: Record<string, string | undefined>,
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const signal = session.controller.signal;
  throwIfCancelled(signal);
  // Preparation and earlier repository work may have yielded since the session
  // was admitted. Fence every external command at its actual spawn boundary.
  if (getMaintenanceState().mode !== "running") {
    session.controller.abort();
    throw new SyncExecutionError(
      "SYNC_CANCELLED",
      "Fleet sync cancelled before the next command during maintenance or shutdown",
    );
  }
  const proc = spawn(args, {
    env,
    detached: process.platform !== "win32",
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  session.processes.add(proc);
  const outputController = new AbortController();
  let stopped: Error | undefined;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  const sendSignal = (name: "SIGTERM" | "SIGKILL") => {
    try {
      if (process.platform !== "win32") {
        // RU may be waiting on git/ssh grandchildren. Terminate the owned group,
        // including descendants that outlive the RU leader.
        try {
          process.kill(-proc.pid, name);
          return;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
      if (proc.exitCode === null) proc.kill(name);
    } catch (error) {
      // Do not release ownership or report cancellation while a process whose
      // termination was denied is still alive.
      logger.error(
        { error, pid: proc.pid, signal: name },
        "Sync process termination failed",
      );
    }
  };
  const stop = (error: Error) => {
    if (stopped) return;
    stopped = error;
    sendSignal("SIGTERM");
    graceTimer = setTimeout(() => {
      sendSignal("SIGKILL");
      outputController.abort();
    }, TERMINATION_GRACE_MS);
  };
  const cancel = () =>
    stop(new SyncExecutionError("SYNC_CANCELLED", "Fleet sync cancelled"));
  const timer = setTimeout(
    () =>
      stop(
        new SyncExecutionError(
          "SYNC_TIMEOUT",
          `Sync command timed out after ${timeoutMs / 1000}s`,
        ),
      ),
    timeoutMs,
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
    const [exitCode, output, errors] = await Promise.all([
      proc.exited,
      stdout,
      stderr,
    ]);
    if (stopped) throw stopped;
    return { stdout: output, stderr: errors, exitCode };
  } catch (error) {
    stop(error instanceof Error ? error : new Error(String(error)));
    await proc.exited;
    throw stopped ?? error;
  } finally {
    // A leader can exit before a redirected grandchild. Kill any remaining
    // members of the owned group before releasing a cancelled operation.
    if (stopped) sendSignal("SIGKILL");
    outputController.abort();
    await Promise.allSettled([stdout, stderr]);
    clearTimeout(timer);
    if (graceTimer) clearTimeout(graceTimer);
    signal.removeEventListener("abort", cancel);
    session.processes.delete(proc);
  }
}

// repo_updater's generate_json_report is wrapped by build_json_envelope.
// Exit zero alone is insufficient: its repository result can still be skipped.
const ruSyncReportSchema = z.object({
  command: z.literal("sync"),
  data: z.object({
    summary: z.object({
      total: z.number().int().nonnegative(),
      failed: z.number().int().nonnegative(),
      conflicts: z.number().int().nonnegative(),
      skipped: z.number().int().nonnegative(),
    }),
    repos: z.array(
      z.object({
        name: z.string(),
        action: z.enum(["clone", "pull", "skip"]),
        status: z.string(),
        path: z.string(),
        message: z.string(),
      }),
    ),
  }),
  _meta: z.object({ exit_code: z.number().int().optional() }).optional(),
});

const ruConfigurationSchema = z.object({
  command: z.literal("config"),
  data: z.object({
    resolved: z.object({
      PROJECTS_DIR: z.string().min(1).max(4096),
      LAYOUT: z.enum(["flat", "owner-repo", "full"]),
    }),
  }),
  _meta: z.object({ exit_code: z.number().int().optional() }).optional(),
});

type CheckoutConfiguration = z.infer<
  typeof ruConfigurationSchema
>["data"]["resolved"];

/** Ask RU for its resolved settings instead of guessing its file/env defaults. */
async function readCheckoutConfiguration(): Promise<CheckoutConfiguration> {
  const preparation: ActiveSyncSession = {
    controller: new AbortController(),
    completion: Promise.resolve(),
    processes: new Set(),
    startTime: Date.now(),
    targets: [],
  };
  const operation = runSyncCommand(
    preparation,
    ["ru", "config", "--json", "--non-interactive"],
    syncEnvironment(),
    10_000,
  );
  preparation.completion = operation.then(
    () => undefined,
    () => undefined,
  );
  activePreparations.add(preparation);
  try {
    const result = await operation;
    const parsed = ruConfigurationSchema.parse(JSON.parse(result.stdout));
    if (
      result.exitCode !== 0 ||
      (parsed._meta?.exit_code !== undefined &&
        parsed._meta.exit_code !== result.exitCode) ||
      !parsed.data.resolved.PROJECTS_DIR.trim() ||
      /[\r\n\0]/.test(parsed.data.resolved.PROJECTS_DIR)
    )
      throw new Error("Invalid resolved checkout configuration");
    return parsed.data.resolved;
  } catch {
    throw new SyncUnavailableError(
      "RU checkout configuration could not be resolved; check ru config --json or register explicit checkout paths before syncing",
    );
  } finally {
    activePreparations.delete(preparation);
  }
}

function defaultCheckoutPath(
  fullName: string,
  configuration: CheckoutConfiguration,
): string {
  if (
    !/^[A-Za-z0-9_][A-Za-z0-9_.-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(fullName)
  )
    throw new SyncValidationError("Invalid fleet repository name for RU");
  const [owner, name] = fullName.split("/") as [string, string];
  const root = resolve(configuration.PROJECTS_DIR);
  switch (configuration.LAYOUT) {
    case "flat":
      return join(root, name);
    case "owner-repo":
      return join(root, owner, name);
    case "full":
      return join(root, "github.com", owner, name);
  }
}

function syncEnvironment(): Record<string, string | undefined> {
  const env = { ...process.env };
  // RU gives these environment settings precedence over its config file.
  env["RU_UPDATE_STRATEGY"] = "ff-only";
  env["RU_AUTOSTASH"] = "false";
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
  ])
    delete env[key];
  return env;
}

/** Resolve aliases even when several final directories have not been cloned. */
async function canonicalCheckoutPath(localPath: string): Promise<string> {
  let ancestor = resolve(localPath);
  const missing: string[] = [];
  while (true) {
    try {
      return join(await realpath(ancestor), ...missing);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = dirname(ancestor);
      if (parent === ancestor) throw error;
      missing.unshift(basename(ancestor));
      ancestor = parent;
    }
  }
}

/** Keep a registered checkout independent of RU's default path and layout. */
async function prepareSyncCommand(sessionId: string, target: SyncTarget) {
  const env = syncEnvironment();
  const stateRoot = resolve(
    process.env["FLYWHEEL_RU_STATE_DIR"]?.trim() ||
      join(
        process.env["XDG_STATE_HOME"]?.trim() ||
          join(homedir(), ".local", "state"),
        "flywheel-gateway",
        "ru-syncs",
      ),
  );
  const directory = join(
    stateRoot,
    "sync-sessions",
    sessionId,
    target.operationId,
  );
  const configDir = join(directory, "config");
  await mkdir(configDir, { recursive: true });
  await Bun.write(
    join(configDir, "config"),
    `PROJECTS_DIR=${dirname(target.path)}\nLAYOUT=flat\nUPDATE_STRATEGY=ff-only\nAUTOSTASH=false\n`,
  );
  env["RU_CONFIG_DIR"] = configDir;
  env["RU_STATE_DIR"] = join(directory, "state");
  env["RU_PROJECTS_DIR"] = dirname(target.path);
  env["RU_LAYOUT"] = "flat";
  const spec = `${target.repo.fullName} as ${basename(target.path)}`;
  return { env, spec };
}

/** Capture actual checkout state; a successful pull can still leave it ahead. */
async function inspectSyncedCheckout(
  session: ActiveSyncSession,
  path: string,
  env: Record<string, string | undefined>,
): Promise<Partial<typeof fleetRepos.$inferInsert>> {
  const result = await runSyncCommand(
    session,
    ["git", "-C", path, "status", "--porcelain=v2", "--branch", "-z"],
    { ...env, GIT_OPTIONAL_LOCKS: "0" },
    10_000,
  );
  if (result.exitCode !== 0)
    throw new SyncExecutionError(
      "SYNC_STATUS_UNAVAILABLE",
      `RU finished, but checkout status could not be verified: ${result.stderr.slice(0, 2000)}`,
    );
  const entries = result.stdout.split("\0").filter(Boolean);
  const head = entries
    .find((line) => line.startsWith("# branch.oid "))
    ?.slice(13);
  const branch = entries
    .find((line) => line.startsWith("# branch.head "))
    ?.slice(14);
  const counts = entries
    .find((line) => line.startsWith("# branch.ab "))
    ?.match(/^# branch\.ab \+(\d+) -(\d+)$/);
  const aheadBy = Number(counts?.[1] ?? 0);
  const behindBy = Number(counts?.[2] ?? 0);
  const dirty = entries.some((line) => !line.startsWith("# "));
  const status: RepoStatus = dirty
    ? "dirty"
    : aheadBy && behindBy
      ? "diverged"
      : behindBy
        ? "behind"
        : aheadBy
          ? "ahead"
          : counts
            ? "healthy"
            : "unknown";
  return {
    isCloned: true,
    localPath: path,
    currentBranch: branch && branch !== "(detached)" ? branch : null,
    lastCommit: head && head !== "(initial)" ? head : null,
    hasUncommittedChanges: dirty,
    hasUnpushedCommits: aheadBy > 0,
    aheadBy,
    behindBy,
    status,
    lastSyncAt: new Date(),
    updatedAt: new Date(),
  };
}

function publishSafely(publish: () => void): void {
  try {
    publish();
  } catch (error) {
    logger.warn({ error }, "Fleet sync event publication failed");
  }
}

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

// ============================================================================
// Sync Operations
// ============================================================================

/**
 * Start a fleet sync operation.
 */
export async function startFleetSync(
  triggeredBy: string,
  options?: SyncOptions,
): Promise<SyncAdmission> {
  requireSyncAdmission();
  const correlationId = getCorrelationId();
  const sessionId = generateId("sync_");
  const startTime = Date.now();
  const parallelism = options?.parallelism ?? 4;
  if (!Number.isInteger(parallelism) || parallelism < 1 || parallelism > 20)
    throw new SyncValidationError(
      "Sync parallelism must be an integer between 1 and 20",
    );
  const timeout = options?.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
  if (!Number.isFinite(timeout) || timeout <= 0 || timeout > 3600)
    throw new SyncValidationError(
      "Sync timeout must be positive and at most 3600 seconds",
    );
  if (options?.force)
    throw new SyncValidationError(
      "RU sync does not support force; resolve checkout conflicts before retrying",
    );
  if (options?.filter?.repos?.length === 0)
    throw new SyncValidationError("Select at least one repository to sync");
  if (
    options?.filter &&
    (Object.values(options.filter).filter((value) => value !== undefined)
      .length !== 1 ||
      [options.filter.group, options.filter.owner].some(
        (value) => value !== undefined && value.trim().length === 0,
      ))
  )
    throw new SyncValidationError(
      "Choose exactly one nonempty repository, group, or owner filter",
    );

  // Get target repos
  let repos: FleetRepo[];
  if (options?.filter?.repos) {
    repos = db
      .select()
      .from(fleetRepos)
      .where(inArray(fleetRepos.id, options.filter.repos))
      .all() as FleetRepo[];
    if (repos.length !== new Set(options.filter.repos).size)
      throw new Error("One or more sync repositories were not found");
  } else if (options?.filter?.group) {
    repos = db
      .select()
      .from(fleetRepos)
      .where(eq(fleetRepos.ruGroup, options.filter.group))
      .all() as FleetRepo[];
  } else if (options?.filter?.owner) {
    repos = db
      .select()
      .from(fleetRepos)
      .where(eq(fleetRepos.owner, options.filter.owner))
      .all() as FleetRepo[];
  } else {
    repos = db.select().from(fleetRepos).all() as FleetRepo[];
  }
  if (repos.length === 0)
    throw new SyncValidationError("No repositories matched the sync selection");

  // Snapshot all aliases before asynchronous filesystem resolution. The
  // immediate transaction below rechecks this snapshot before claiming work.
  const registered = db
    .select({
      id: fleetRepos.id,
      localPath: fleetRepos.localPath,
      fullName: fleetRepos.fullName,
    })
    .from(fleetRepos)
    .all();
  const registrations = new Map(registered.map((repo) => [repo.id, repo]));
  // Ask RU for its resolved configuration instead of guessing its defaults.
  // Resolve unselected registrations too: they may alias a selected checkout.
  const configuration = registered.some((repo) => !repo.localPath)
    ? await readCheckoutConfiguration()
    : undefined;
  const canonicalPaths = new Map(
    await Promise.all(
      registered.map(async (repo) => {
        const path =
          repo.localPath ??
          (configuration && defaultCheckoutPath(repo.fullName, configuration));
        if (!path || /[\r\n\0]/.test(path))
          throw new SyncValidationError(
            "Invalid registered checkout path for RU",
          );
        return [repo.id, await canonicalCheckoutPath(path)] as const;
      }),
    ),
  );

  const targets = repos.map((repo): SyncTarget => {
    const registration = registrations.get(repo.id);
    if (
      !registration ||
      registration.localPath !== repo.localPath ||
      registration.fullName !== repo.fullName
    )
      throw new SyncStateError(
        "Fleet checkout registration changed during sync admission; retry the request",
      );
    if (
      !/^[A-Za-z0-9_][A-Za-z0-9_.-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(
        repo.fullName,
      )
    )
      throw new SyncValidationError("Invalid fleet repository name for RU");
    const path = canonicalPaths.get(repo.id);
    if (!path)
      throw new SyncStateError(
        "Fleet checkout registration changed during sync admission; retry the request",
      );
    const name = basename(path);
    if (
      !name ||
      /\s/.test(name) ||
      name.includes("\\") ||
      name.startsWith("-") ||
      [...name].some(
        (character) =>
          character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
      )
    )
      throw new SyncValidationError(
        "RU requires a checkout directory name without whitespace, control characters, or a leading dash",
      );
    return {
      repo,
      path,
      operationId: generateId("syncop_"),
      ownershipKeys: [`repo:${repo.id}`, `path:${path}`],
    };
  });

  const targetPaths = new Set(targets.map((target) => target.path));
  const conflictRepoIds = new Set(targets.map((target) => target.repo.id));
  for (const [repoId, path] of canonicalPaths) {
    if (targetPaths.has(path)) conflictRepoIds.add(repoId);
  }

  requireSyncAdmission();
  const claimedKeys = new Set<string>();
  for (const target of targets) {
    for (const key of target.ownershipKeys) {
      const owner = repositoryOwners.get(key);
      if (owner)
        throw new SyncStateError(
          `${target.repo.fullName} already belongs to active sync ${owner}`,
        );
      if (claimedKeys.has(key))
        throw new SyncValidationError(
          "Selected repositories share the same checkout path",
        );
      claimedKeys.add(key);
    }
  }

  // Claim without an await, including repositories queued behind other workers.
  for (const key of claimedKeys) repositoryOwners.set(key, sessionId);
  const now = new Date();
  try {
    db.transaction(
      (tx) => {
        const currentRegistrations = tx
          .select({
            id: fleetRepos.id,
            localPath: fleetRepos.localPath,
            fullName: fleetRepos.fullName,
          })
          .from(fleetRepos)
          .all();
        if (
          currentRegistrations.length !== registered.length ||
          currentRegistrations.some(
            (repo) =>
              registrations.get(repo.id)?.localPath !== repo.localPath ||
              registrations.get(repo.id)?.fullName !== repo.fullName,
          )
        ) {
          throw new SyncStateError(
            "Fleet checkout registrations changed during sync admission; retry the request",
          );
        }
        const outstanding = tx
          .select({
            repoFullName: fleetSyncOps.repoFullName,
            sessionId: fleetSyncOps.correlationId,
            localPath: fleetRepos.localPath,
          })
          .from(fleetSyncOps)
          .leftJoin(fleetRepos, eq(fleetSyncOps.repoId, fleetRepos.id))
          .where(
            and(
              or(
                inArray(fleetSyncOps.repoId, [...conflictRepoIds]),
                // Historical work and default-path previews have no durable
                // checkout identity. Today's RU config cannot prove where a
                // different owner started them, so no new claim may bypass it.
                isNull(fleetRepos.localPath),
                eq(fleetRepos.localPath, ""),
              ),
              inArray(fleetSyncOps.status, ["pending", "running"]),
            ),
          )
          .get();
        if (outstanding)
          throw new SyncStateError(
            `${outstanding.repoFullName} has unfinished sync ${outstanding.sessionId}${outstanding.localPath ? "" : " without a recorded checkout path"}; confirm its process outcome before starting another sync`,
          );
        // Commit default-path ownership with the journal claim. A preview
        // records its own operation, but never edits checkout registration.
        if (!options?.dryRun) {
          for (const target of targets) {
            if (!target.repo.localPath) {
              tx.update(fleetRepos)
                .set({ localPath: target.path, updatedAt: now })
                .where(eq(fleetRepos.id, target.repo.id))
                .run();
            }
          }
        }
        tx.insert(fleetSyncOps)
          .values(
            targets.map(({ repo, operationId }) => ({
              id: operationId,
              repoId: repo.id,
              repoFullName: repo.fullName,
              operation: (options?.dryRun
                ? "preview"
                : repo.isCloned
                  ? "pull"
                  : "clone") as SyncOperation,
              status: "pending" as SyncStatus,
              triggeredBy,
              correlationId: sessionId,
              retryCount: 0,
              createdAt: now,
            })),
          )
          .run();
      },
      { behavior: "immediate" },
    );
  } catch (error) {
    for (const key of claimedKeys) repositoryOwners.delete(key);
    throw error;
  }

  const session: ActiveSyncSession = {
    controller: new AbortController(),
    completion: Promise.resolve(),
    processes: new Set(),
    startTime,
    targets,
  };
  activeSessions.set(sessionId, session);
  session.completion = Promise.resolve()
    .then(() => runSyncProcess(sessionId, session, options))
    .finally(() => {
      if (activeSessions.get(sessionId) === session)
        activeSessions.delete(sessionId);
      for (const key of claimedKeys)
        if (repositoryOwners.get(key) === sessionId)
          repositoryOwners.delete(key);
    });
  void session.completion.catch((error) =>
    logger.error({ correlationId, sessionId, error }, "Sync process failed"),
  );
  publishSafely(() =>
    publishSyncStarted({ sessionId, repoCount: repos.length, triggeredBy }),
  );
  logger.info(
    { correlationId, sessionId, triggeredBy, options },
    "Starting fleet sync",
  );

  return {
    sessionId,
    targets: targets.map((target) => ({
      repoId: target.repo.id,
      fullName: target.repo.fullName,
      path: target.path,
    })),
  };
}

/**
 * Run the actual sync process.
 */
async function runSyncProcess(
  sessionId: string,
  session: ActiveSyncSession,
  options?: SyncOptions,
): Promise<void> {
  const correlationId = getCorrelationId();
  const signal = session.controller.signal;
  const targets = session.targets;
  const parallelism = options?.parallelism ?? 4;
  const timeoutMs = (options?.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000;
  let next = 0;
  let completed = 0;
  let failed = 0;
  let cancelled = 0;

  const workers = Array.from(
    { length: Math.min(parallelism, targets.length) },
    async () => {
      try {
        while (!signal.aborted && next < targets.length) {
          if (getMaintenanceState().mode !== "running") {
            session.controller.abort();
            break;
          }
          const target = targets[next++];
          if (!target) return;
          const { repo, operationId } = target;
          const opStartTime = Date.now();
          let status: SyncStatus = "running";
          try {
            db.update(fleetSyncOps)
              .set({ status: "running", startedAt: new Date() })
              .where(eq(fleetSyncOps.id, operationId))
              .run();
            publishSafely(() =>
              publishSyncProgress({
                sessionId,
                repoId: repo.id,
                fullName: repo.fullName,
                status: "running",
                completed,
                failed,
                total: targets.length,
              }),
            );

            const { env, spec } = await prepareSyncCommand(sessionId, target);
            const args = [
              "ru",
              "sync",
              "--json",
              "--non-interactive",
              "--parallel",
              "1",
            ];
            if (options?.dryRun) args.push("--dry-run");
            args.push(spec);
            const result = await runSyncCommand(session, args, env, timeoutMs);
            throwIfCancelled(signal);
            let report: z.infer<typeof ruSyncReportSchema>;
            try {
              report = ruSyncReportSchema.parse(JSON.parse(result.stdout));
            } catch {
              throw new SyncExecutionError(
                result.exitCode === 0
                  ? "RU_INVALID_RESPONSE"
                  : `EXIT_${result.exitCode}`,
                `RU returned no valid sync report (exit ${result.exitCode}): ${result.stderr.slice(0, 2000)}`,
              );
            }
            const outcome = report.data.repos[0];
            if (
              report.data.summary.total !== 1 ||
              report.data.repos.length !== 1 ||
              outcome?.name !== spec ||
              (report._meta?.exit_code !== undefined &&
                report._meta.exit_code !== result.exitCode) ||
              !outcome.path ||
              !isAbsolute(outcome.path) ||
              resolve(outcome.path) !== target.path
            ) {
              throw new SyncExecutionError(
                "RU_INVALID_RESPONSE",
                "RU returned results for an unexpected repository, checkout, or exit status",
              );
            }
            const success =
              result.exitCode === 0 &&
              outcome.action !== "skip" &&
              report.data.summary.failed === 0 &&
              report.data.summary.conflicts === 0 &&
              report.data.summary.skipped === 0 &&
              (["ok", "updated", "current"].includes(outcome.status) ||
                (options?.dryRun === true && outcome.status === "dry_run"));
            if (!success) {
              // Exit zero can still report a skip. Never turn it into a healthy
              // clone or a successful pull, and never rewrite state for previews.
              if (!options?.dryRun) {
                const observedStatus: RepoStatus =
                  outcome.status === "dirty"
                    ? "dirty"
                    : outcome.status === "diverged"
                      ? "diverged"
                      : "unknown";
                db.update(fleetRepos)
                  .set({
                    status: observedStatus,
                    ...(outcome.status === "dirty" && {
                      hasUncommittedChanges: true,
                    }),
                    updatedAt: new Date(),
                  })
                  .where(eq(fleetRepos.id, repo.id))
                  .run();
                publishSafely(() =>
                  publishRepoUpdated({
                    repoId: repo.id,
                    fullName: repo.fullName,
                    status: observedStatus,
                  }),
                );
              }
              throw new SyncExecutionError(
                `RU_${outcome.status.toUpperCase().replace(/[^A-Z0-9_]/g, "_")}`,
                `RU ${outcome.action} reported ${outcome.status}: ${outcome.message || result.stderr.slice(0, 2000) || "No sync was completed"}`,
              );
            }

            const checkout = options?.dryRun
              ? undefined
              : await inspectSyncedCheckout(session, outcome.path, env);
            throwIfCancelled(signal);
            const duration = Date.now() - opStartTime;
            db.transaction((tx) => {
              if (checkout)
                tx.update(fleetRepos)
                  .set(checkout)
                  .where(eq(fleetRepos.id, repo.id))
                  .run();
              tx.update(fleetSyncOps)
                .set({
                  status: "success",
                  operation: options?.dryRun
                    ? "preview"
                    : outcome.action === "clone"
                      ? "clone"
                      : "pull",
                  completedAt: new Date(),
                  durationMs: duration,
                  fromCommit: repo.lastCommit ?? null,
                  toCommit: checkout?.lastCommit ?? null,
                })
                .where(eq(fleetSyncOps.id, operationId))
                .run();
            });
            status = "success";
            completed++;
            if (checkout)
              publishSafely(() =>
                publishRepoUpdated({
                  repoId: repo.id,
                  fullName: repo.fullName,
                  status: checkout.status as RepoStatus,
                }),
              );
          } catch (error) {
            status = signal.aborted ? "cancelled" : "failed";
            if (status === "cancelled") cancelled++;
            else failed++;
            db.update(fleetSyncOps)
              .set({
                status,
                completedAt: new Date(),
                durationMs: Date.now() - opStartTime,
                error: (error instanceof Error
                  ? error.message
                  : String(error)
                ).slice(0, 16_000),
                errorCode:
                  status === "cancelled"
                    ? "SYNC_CANCELLED"
                    : error instanceof SyncExecutionError
                      ? error.code
                      : "EXCEPTION",
              })
              .where(eq(fleetSyncOps.id, operationId))
              .run();
            logger.warn(
              { correlationId, sessionId, repoId: repo.id, error },
              "Sync operation did not complete",
            );
          }
          publishSafely(() =>
            publishSyncProgress({
              sessionId,
              repoId: repo.id,
              fullName: repo.fullName,
              status,
              completed,
              failed,
              total: targets.length,
              duration: Date.now() - opStartTime,
            }),
          );
        }
      } catch (error) {
        // A journal failure is different from a single repository failure. Stop
        // admitting side effects, but retain all workers until cleanup settles.
        session.controller.abort();
        throw error;
      }
    },
  );
  const results = await Promise.allSettled(workers);
  if (signal.aborted) {
    const pending = db
      .update(fleetSyncOps)
      .set({
        status: "cancelled",
        completedAt: new Date(),
        durationMs: 0,
        error: "Fleet sync cancelled before this operation started",
        errorCode: "SYNC_CANCELLED",
      })
      .where(
        and(
          eq(fleetSyncOps.correlationId, sessionId),
          eq(fleetSyncOps.status, "pending"),
        ),
      )
      .returning({ id: fleetSyncOps.id })
      .all();
    cancelled += pending.length;
    publishSafely(() => publishSyncCancelled(sessionId));
  }
  for (const result of results)
    if (result.status === "rejected") throw result.reason;
  publishSafely(() =>
    publishSyncCompleted({
      sessionId,
      completed,
      failed,
      cancelled,
      total: targets.length,
      durationMs: Date.now() - session.startTime,
    }),
  );
  logger.info(
    {
      correlationId,
      sessionId,
      completed,
      failed,
      cancelled,
      total: targets.length,
    },
    "Fleet sync settled",
  );
}

/**
 * Cancel a running sync session.
 */
export async function cancelSync(sessionId: string): Promise<void> {
  const session = activeSessions.get(sessionId);
  if (!session) {
    const operations = db
      .select({ status: fleetSyncOps.status })
      .from(fleetSyncOps)
      .where(eq(fleetSyncOps.correlationId, sessionId))
      .all();
    if (!operations.length)
      throw new Error(`Sync session not found: ${sessionId}`);
    if (
      operations.some(
        (operation) =>
          operation.status === "pending" || operation.status === "running",
      )
    )
      throw new SyncStateError(
        `Sync ${sessionId} has no local process owner; its outcome must be reconciled before it can be marked cancelled`,
      );
    return;
  }
  session.controller.abort();
  await session.completion;
}

/** Fence every session before waiting, so shutdown cannot launch queued work. */
export async function stopFleetSyncs(): Promise<void> {
  const sessions = [...activeSessions.values(), ...activePreparations];
  for (const session of sessions) session.controller.abort();
  const results = await Promise.allSettled(
    sessions.map((session) => session.completion),
  );
  const failures = results.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  if (failures.length)
    throw new AggregateError(
      failures,
      "Fleet sync shutdown journal cleanup failed",
    );
}

/**
 * Get sync operation history.
 */
export async function getSyncHistory(options?: {
  repoId?: string;
  sessionId?: string;
  status?: SyncStatus;
  limit?: number;
  offset?: number;
}): Promise<{ operations: SyncOpRecord[]; total: number }> {
  const correlationId = getCorrelationId();

  // Build conditions
  const conditions = [];
  if (options?.repoId) {
    conditions.push(eq(fleetSyncOps.repoId, options.repoId));
  }
  if (options?.sessionId) {
    conditions.push(eq(fleetSyncOps.correlationId, options.sessionId));
  }
  if (options?.status) {
    conditions.push(eq(fleetSyncOps.status, options.status));
  }

  // Get total count
  const [totalResult] = await db
    .select({ count: count() })
    .from(fleetSyncOps)
    .where(conditions.length > 0 ? and(...conditions) : undefined);

  // Get operations
  const operations = await db
    .select()
    .from(fleetSyncOps)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(fleetSyncOps.createdAt), desc(fleetSyncOps.id))
    .limit(options?.limit || 50)
    .offset(options?.offset || 0);

  logger.debug(
    {
      correlationId,
      count: operations.length,
      total: totalResult?.count,
    },
    "Fetched sync history",
  );

  return {
    operations: operations as SyncOpRecord[],
    total: totalResult?.count || 0,
  };
}

/** Aggregate the durable journal, including work owned by another gateway. */
export function getSyncSessions(options?: {
  sessionId?: string;
  limit?: number;
  offset?: number;
}): { sessions: SyncSessionSummary[]; total: number } {
  const where = and(
    isNotNull(fleetSyncOps.correlationId),
    options?.sessionId
      ? eq(fleetSyncOps.correlationId, options.sessionId)
      : undefined,
  );
  return db.transaction((tx) => {
    const total =
      tx
        .select({ count: countDistinct(fleetSyncOps.correlationId) })
        .from(fleetSyncOps)
        .where(where)
        .get()?.count ?? 0;
    const rows = tx
      .select({
        sessionId: fleetSyncOps.correlationId,
        total: count(),
        pending: sql<number>`SUM(CASE WHEN ${fleetSyncOps.status} = 'pending' THEN 1 ELSE 0 END)`,
        running: sql<number>`SUM(CASE WHEN ${fleetSyncOps.status} = 'running' THEN 1 ELSE 0 END)`,
        completed: sql<number>`SUM(CASE WHEN ${fleetSyncOps.status} = 'success' THEN 1 ELSE 0 END)`,
        failed: sql<number>`SUM(CASE WHEN ${fleetSyncOps.status} = 'failed' THEN 1 ELSE 0 END)`,
        cancelled: sql<number>`SUM(CASE WHEN ${fleetSyncOps.status} = 'cancelled' THEN 1 ELSE 0 END)`,
        previews: sql<number>`SUM(CASE WHEN ${fleetSyncOps.operation} = 'preview' THEN 1 ELSE 0 END)`,
        createdAt: sql<number>`MIN(${fleetSyncOps.createdAt})`,
        completedAt: sql<number | null>`MAX(${fleetSyncOps.completedAt})`,
        triggeredBy: sql<string | null>`MIN(${fleetSyncOps.triggeredBy})`,
      })
      .from(fleetSyncOps)
      .where(where)
      .groupBy(fleetSyncOps.correlationId)
      .orderBy(
        sql`MIN(${fleetSyncOps.createdAt}) DESC`,
        desc(fleetSyncOps.correlationId),
      )
      .limit(options?.limit ?? 20)
      .offset(options?.offset ?? 0)
      .all();
    const sessions = rows.map((row): SyncSessionSummary => {
      const unfinished = row.pending + row.running > 0;
      const sessionId = row.sessionId as string;
      return {
        sessionId,
        total: row.total,
        pending: row.pending,
        running: row.running,
        completed: row.completed,
        failed: row.failed,
        cancelled: row.cancelled,
        status:
          row.running > 0
            ? "running"
            : row.pending > 0
              ? "pending"
              : row.failed > 0
                ? "failed"
                : row.cancelled > 0
                  ? "cancelled"
                  : "success",
        preview: row.previews === row.total,
        localOwner: activeSessions.has(sessionId),
        triggeredBy: row.triggeredBy,
        createdAt: new Date(row.createdAt * 1000).toISOString(),
        completedAt:
          !unfinished && row.completedAt !== null
            ? new Date(row.completedAt * 1000).toISOString()
            : null,
      };
    });
    return { sessions, total };
  });
}

/**
 * Get a specific sync operation.
 */
export async function getSyncOperation(
  opId: string,
): Promise<SyncOpRecord | null> {
  const op = await db
    .select()
    .from(fleetSyncOps)
    .where(eq(fleetSyncOps.id, opId))
    .get();

  return op ? (op as SyncOpRecord) : null;
}

/**
 * Get active sync sessions.
 */
export function getActiveSyncSessions(): Array<{
  sessionId: string;
  startTime: number;
  repoCount: number;
}> {
  const sessions: Array<{
    sessionId: string;
    startTime: number;
    repoCount: number;
  }> = [];

  for (const [sessionId, session] of activeSessions) {
    sessions.push({
      sessionId,
      startTime: session.startTime,
      repoCount: session.targets.length,
    });
  }

  return sessions;
}

/**
 * Check if a sync session is active.
 */
export function isSyncSessionActive(sessionId: string): boolean {
  return activeSessions.has(sessionId);
}

/**
 * Sync a single repository.
 */
export async function syncSingleRepo(
  repoId: string,
  triggeredBy: string,
  options?: { force?: boolean; dryRun?: boolean; timeoutSeconds?: number },
): Promise<SyncAdmission> {
  return startFleetSync(triggeredBy, {
    ...options,
    filter: { repos: [repoId] },
  });
}

/**
 * Get sync stats for a time period.
 */
export async function getSyncStats(since?: Date): Promise<{
  total: number;
  success: number;
  failed: number;
  avgDurationMs: number;
}> {
  const conditions = since ? [gte(fleetSyncOps.createdAt, since)] : [];

  const [stats] = await db
    .select({
      total: count(),
      success: sql<number>`SUM(CASE WHEN ${fleetSyncOps.status} = 'success' THEN 1 ELSE 0 END)`,
      failed: sql<number>`SUM(CASE WHEN ${fleetSyncOps.status} = 'failed' THEN 1 ELSE 0 END)`,
      avgDurationMs: sql<number>`AVG(${fleetSyncOps.durationMs})`,
    })
    .from(fleetSyncOps)
    .where(conditions.length > 0 ? and(...conditions) : undefined);

  return {
    total: stats?.total || 0,
    success: Number(stats?.success) || 0,
    failed: Number(stats?.failed) || 0,
    avgDurationMs: Number(stats?.avgDurationMs) || 0,
  };
}
