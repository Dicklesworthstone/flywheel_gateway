/**
 * br (Beads) Service
 *
 * Gateway service layer for br CLI operations.
 * Provides typed CRUD wrappers + ready/list/show/close/update/sync.
 */

import path from "node:path";
import type {
  BrClient,
  BrCloseOptions,
  BrCommandOptions,
  BrCommandResult,
  BrCommandRunner,
  BrCreateInput,
  BrIssue,
  BrListOptions,
  BrReadyOptions,
  BrSyncOptions,
  BrSyncResult,
  BrSyncStatus,
  BrUpdateInput,
} from "@flywheel/flywheel-clients";
import { createBrClient } from "@flywheel/flywheel-clients";
import {
  createToolLogger,
  logCliCommand,
  logCliWarning,
} from "../utils/cli-logging";
import {
  type BrMutationCaptureReceipt,
  type BrMutationIntent,
  beginBrMutationIntent,
  makeBrMutationEvent,
  markBrMutationUncertain,
  recordBrMutationEvents,
} from "./br-event-outbox.service";
import { beadsCommandEnvironment, clearBvCache } from "./bv.service";
import { logger } from "./logger";

// ============================================================================
// Constants
// ============================================================================

const DEFAULT_TIMEOUT_MS = 60000;
const DEFAULT_MAX_OUTPUT_BYTES = 5 * 1024 * 1024;

export interface BrMutationEvent {
  id: string;
  type: "created" | "updated" | "closed" | "assigned";
  bead: BrIssue;
  projectRoot?: string;
}

const mutationListeners = new Set<
  (event: BrMutationEvent) => void | Promise<void>
>();
const mutationReceipts = new WeakMap<object, BrMutationCaptureReceipt>();

/** Route callers can report capture uncertainty without repeating a completed CLI command. */
export function getBrMutationCaptureReceipt(
  result: object,
): BrMutationCaptureReceipt | undefined {
  return mutationReceipts.get(result);
}

/** Notifications describe completed Gateway mutations, not unobserved external CLI writes. */
export function onBrMutation(
  listener: (event: BrMutationEvent) => void | Promise<void>,
): () => void {
  mutationListeners.add(listener);
  return () => mutationListeners.delete(listener);
}

async function emitMutation(event: BrMutationEvent): Promise<void> {
  const outcomes = await Promise.allSettled(
    [...mutationListeners].map((listener) =>
      Promise.resolve().then(() => listener(event)),
    ),
  );
  for (const outcome of outcomes) {
    if (outcome.status === "rejected") {
      // The CLI mutation already committed; report downstream failure honestly
      // without making clients retry and repeat that successful mutation.
      logger.warn(
        { error: outcome.reason, eventId: event.id, beadId: event.bead.id },
        "Bead mutation subscriber failed",
      );
    }
  }
}

function prepareMutation(
  operation: string,
  command: unknown,
  options?: BrCommandOptions,
): BrMutationIntent {
  return beginBrMutationIntent({
    operation,
    command,
    projectRoot: options?.cwd ?? getBrProjectRoot(),
    ...(options?.db !== undefined && { db: options.db }),
    ...(options?.noDb !== undefined && { noDb: options.noDb }),
  });
}

async function captureMutation(
  intent: BrMutationIntent,
  type: BrMutationEvent["type"],
  issues: BrIssue[],
  result: object,
): Promise<void> {
  clearBvCache(intent.projectRoot);
  let events: BrMutationEvent[];
  try {
    events = issues.map((issue) => makeBrMutationEvent(intent, type, issue));
    const receipt = recordBrMutationEvents(intent, events);
    mutationReceipts.set(result, receipt);
  } catch (error) {
    const receipt = markBrMutationUncertain(intent, error);
    mutationReceipts.set(result, receipt);
    logger.error(
      { error, mutationId: intent.id, projectRoot: intent.projectRoot },
      "Bead command completed but event capture is uncertain; inspect the durable mutation intent before retrying",
    );
    return;
  }
  for (const event of events) await emitMutation(event);
}

// ============================================================================
// Helpers
// ============================================================================

function resolveProjectRoot(): string {
  const cwd = process.cwd();
  if (cwd.endsWith(`${path.sep}apps${path.sep}gateway`)) {
    return path.resolve(cwd, "../..");
  }
  return cwd;
}

export function getBrProjectRoot(): string {
  return (
    process.env["BR_PROJECT_ROOT"] ??
    process.env["BEADS_PROJECT_ROOT"] ??
    resolveProjectRoot()
  );
}

/**
 * Safely read a stream up to a limit, draining excess to avoid pipe blocking.
 */
async function readStreamSafe(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let content = "";
  let totalBytes = 0;
  const drainLimit = maxBytes * 5;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      totalBytes += value.length;

      if (content.length < maxBytes) {
        content += decoder.decode(value, { stream: true });
      }

      if (totalBytes > drainLimit) {
        await reader.cancel();
        break;
      }
    }
  } catch {
    // Ignore stream errors
  } finally {
    reader.releaseLock();
  }

  return content.length > maxBytes ? content.slice(0, maxBytes) : content;
}

// ============================================================================
// Command Runner
// ============================================================================

interface RunOptions {
  cwd?: string;
  timeout?: number;
  maxOutputBytes?: number;
}

export async function runBrCommand(
  command: string,
  args: string[],
  options: RunOptions = {},
): Promise<BrCommandResult> {
  const cwd = options.cwd ?? getBrProjectRoot();
  const timeoutMs = options.timeout ?? DEFAULT_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;

  const start = performance.now();
  const proc = Bun.spawn([command, ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: beadsCommandEnvironment(),
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill(9);
  }, timeoutMs);

  const stdoutPromise = readStreamSafe(proc.stdout, maxOutputBytes);
  const stderrPromise = readStreamSafe(proc.stderr, maxOutputBytes);

  await proc.exited;
  clearTimeout(timer);

  const stdout = await stdoutPromise;
  const stderr = await stderrPromise;

  const latencyMs = Math.round(performance.now() - start);
  const exitCode = proc.exitCode ?? -1;

  if (timedOut) {
    logCliWarning(
      { tool: "br", command, args, latencyMs, exitCode, timedOut: true },
      "br command timed out",
    );
  } else {
    logCliCommand(
      { tool: "br", command, args, exitCode, latencyMs },
      "br command completed",
    );
  }

  return {
    stdout,
    stderr,
    exitCode,
  };
}

// Create a scoped logger for br operations
const brLogger = createToolLogger("br");

export function createBrCommandRunner(
  executor: typeof runBrCommand = runBrCommand,
): BrCommandRunner {
  return {
    run: (command, args, options) => executor(command, args, options),
  };
}

// ============================================================================
// Client Management
// ============================================================================

let cachedClient: BrClient | undefined;

export function getBrClient(): BrClient {
  if (!cachedClient) {
    cachedClient = createBrClient({
      runner: createBrCommandRunner(),
      cwd: getBrProjectRoot(),
      timeout: DEFAULT_TIMEOUT_MS,
    });
  }
  return cachedClient;
}

/**
 * Test-only escape hatch to avoid cross-file mock.module() pollution.
 *
 * Prefer dependency injection where possible, but this keeps unit tests fast and
 * isolated without mocking the shared @flywheel/flywheel-clients module.
 */
export function setBrClientForTesting(client: BrClient | undefined): void {
  cachedClient = client;
}

export function clearBrCache(): void {
  cachedClient = undefined;
}

// ============================================================================
// CRUD Operations
// ============================================================================

/**
 * List ready (unblocked, not deferred) issues.
 */
export async function getBrReady(options?: BrReadyOptions): Promise<BrIssue[]> {
  const start = performance.now();
  const issues = await getBrClient().ready(options);
  const latencyMs = Math.round(performance.now() - start);
  brLogger.result("br ready", latencyMs, "br ready fetched", {
    count: issues.length,
  });
  return issues;
}

/**
 * List issues with filtering options.
 */
export async function getBrList(options?: BrListOptions): Promise<BrIssue[]> {
  const start = performance.now();
  const issues = await getBrClient().list(options);
  const latencyMs = Math.round(performance.now() - start);
  brLogger.result("br list", latencyMs, "br list fetched", {
    count: issues.length,
  });
  return issues;
}

/**
 * Show details of one or more issues by ID.
 */
export async function getBrShow(
  ids: string | string[],
  options?: BrCommandOptions,
): Promise<BrIssue[]> {
  const start = performance.now();
  const issues = await getBrClient().show(ids, options);
  const latencyMs = Math.round(performance.now() - start);
  brLogger.result("br show", latencyMs, "br show fetched", {
    ids: Array.isArray(ids) ? ids : [ids],
    count: issues.length,
  });
  return issues;
}

/**
 * Create a new issue.
 */
export async function createBrIssue(
  input: BrCreateInput,
  options?: BrCommandOptions,
): Promise<BrIssue> {
  const start = performance.now();
  const intent = input.dryRun
    ? undefined
    : prepareMutation("create", input, options);
  let issue: BrIssue;
  try {
    issue = await getBrClient().create(input, options);
  } catch (error) {
    if (intent) markBrMutationUncertain(intent, error);
    throw error;
  }
  const latencyMs = Math.round(performance.now() - start);
  brLogger.result("br create", latencyMs, "br issue created", {
    id: issue.id,
    title: input.title,
  });
  if (intent) await captureMutation(intent, "created", [issue], issue);
  return issue;
}

/**
 * Update one or more issues.
 */
export async function updateBrIssues(
  ids: string | string[],
  input: BrUpdateInput,
  options?: BrCommandOptions,
): Promise<BrIssue[]> {
  const start = performance.now();
  const intent = prepareMutation("update", { ids, input }, options);
  let issues: BrIssue[];
  try {
    issues = await getBrClient().update(ids, input, options);
  } catch (error) {
    markBrMutationUncertain(intent, error);
    throw error;
  }
  const latencyMs = Math.round(performance.now() - start);
  brLogger.result("br update", latencyMs, "br issues updated", {
    ids: Array.isArray(ids) ? ids : [ids],
    count: issues.length,
  });
  const eventType =
    input.status === "closed"
      ? "closed"
      : input.claim || input.assignee !== undefined
        ? "assigned"
        : "updated";
  await captureMutation(intent, eventType, issues, issues);
  return issues;
}

/**
 * Close one or more issues.
 */
export async function closeBrIssues(
  ids: string | string[],
  options?: BrCloseOptions,
): Promise<BrIssue[]> {
  const start = performance.now();
  const intent = prepareMutation(
    "close",
    { ids, reason: options?.reason },
    options,
  );
  let issues: BrIssue[];
  try {
    issues = await getBrClient().close(ids, options);
  } catch (error) {
    markBrMutationUncertain(intent, error);
    throw error;
  }
  const latencyMs = Math.round(performance.now() - start);
  brLogger.result("br close", latencyMs, "br issues closed", {
    ids: Array.isArray(ids) ? ids : [ids],
    count: issues.length,
  });
  await captureMutation(intent, "closed", issues, issues);
  return issues;
}

// ============================================================================
// Sync Operations
// ============================================================================

/**
 * Get sync status (dirty count, last export/import times).
 */
export async function getBrSyncStatus(
  options?: BrCommandOptions,
): Promise<BrSyncStatus> {
  const start = performance.now();
  const status = await getBrClient().syncStatus(options);
  const latencyMs = Math.round(performance.now() - start);
  brLogger.result("br sync --status", latencyMs, "br sync status fetched", {
    dirtyCount: status.dirty_count,
  });
  return status;
}

/**
 * Run sync operation (export, import, or merge).
 */
export async function syncBr(options?: BrSyncOptions): Promise<BrSyncResult> {
  const start = performance.now();
  const result = await getBrClient().sync(options);
  clearBvCache(options?.cwd ?? getBrProjectRoot());
  const latencyMs = Math.round(performance.now() - start);
  brLogger.result("br sync", latencyMs, "br sync completed", {
    mode: options?.mode ?? "default",
  });
  return result;
}

// ============================================================================
// Service Interface
// ============================================================================

export interface BrService {
  ready: (options?: BrReadyOptions) => Promise<BrIssue[]>;
  list: (options?: BrListOptions) => Promise<BrIssue[]>;
  show: (
    ids: string | string[],
    options?: BrCommandOptions,
  ) => Promise<BrIssue[]>;
  create: (
    input: BrCreateInput,
    options?: BrCommandOptions,
  ) => Promise<BrIssue>;
  update: (
    ids: string | string[],
    input: BrUpdateInput,
    options?: BrCommandOptions,
  ) => Promise<BrIssue[]>;
  close: (
    ids: string | string[],
    options?: BrCloseOptions,
  ) => Promise<BrIssue[]>;
  syncStatus: (options?: BrCommandOptions) => Promise<BrSyncStatus>;
  sync: (options?: BrSyncOptions) => Promise<BrSyncResult>;
}

export function createBrService(): BrService {
  return {
    ready: getBrReady,
    list: getBrList,
    show: getBrShow,
    create: createBrIssue,
    update: updateBrIssues,
    close: closeBrIssues,
    syncStatus: getBrSyncStatus,
    sync: syncBr,
  };
}
