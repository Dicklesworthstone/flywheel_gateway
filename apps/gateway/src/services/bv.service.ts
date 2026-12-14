import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import type {
  BvClient,
  BvCommandOptions,
  BvCommandResult,
  BvCommandRunner,
  BvGraphOptions,
  BvGraphResult,
  BvInsightsResult,
  BvPlanResult,
  BvTriageResult,
} from "@flywheel/flywheel-clients";
import { createBvClient } from "@flywheel/flywheel-clients";
import { getLogger } from "../middleware/correlation";
import {
  createToolLogger,
  logCliCommand,
  logCliWarning,
} from "../utils/cli-logging";

interface RunOptions {
  cwd?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

const DEFAULT_TIMEOUT_MS = 60000;
const DEFAULT_MAX_OUTPUT_BYTES = 5 * 1024 * 1024;
const DEFAULT_TRIAGE_TTL_MS = 30000;
const selectedBeadsProject = new AsyncLocalStorage<string>();

/** Carry a selection across awaits without process-wide environment changes. */
export function withBeadsProjectScope<T>(cwd: string, run: () => T): T {
  return selectedBeadsProject.run(path.resolve(cwd), run);
}

export function beadsCommandEnvironment(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    NO_COLOR: "1",
  };
  const project = selectedBeadsProject.getStore();
  if (project) {
    // BR and BV consult these before cwd. Keep an ambient selector from
    // redirecting a command admitted for a different fleet repository.
    for (const key of [
      "BEADS_DB",
      "BD_DB",
      "BD_DATABASE",
      "BEADS_JSONL",
      "BEADS_CACHE_DIR",
    ])
      delete env[key];
    env["BEADS_DIR"] = path.join(project, ".beads");
  }
  return env;
}

function resolveProjectRoot(): string {
  const cwd = process.cwd();
  if (cwd.endsWith(`${path.sep}apps${path.sep}gateway`)) {
    return path.resolve(cwd, "../..");
  }
  return cwd;
}

export function getBvProjectRoot(): string {
  return (
    process.env["BV_PROJECT_ROOT"] ??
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
  const drainLimit = maxBytes * 5; // Allow draining some excess to let process exit

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      totalBytes += value.length;

      if (content.length < maxBytes) {
        content += decoder.decode(value, { stream: true });
      }

      // If we've read way too much, stop draining to prevent CPU/time waste
      if (totalBytes > drainLimit) {
        await reader.cancel();
        break;
      }
    }
  } catch {
    // Ignore stream errors (e.g. process killed)
  } finally {
    reader.releaseLock();
  }

  // Flush any remaining bytes
  if (content.length < maxBytes) {
    content += decoder.decode();
  }

  return content.length > maxBytes ? content.slice(0, maxBytes) : content;
}

export async function runCommand(
  command: string,
  args: string[],
  options: RunOptions = {},
): Promise<BvCommandResult> {
  const cwd = options.cwd ?? getBvProjectRoot();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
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
    proc.kill(9); // SIGKILL
  }, timeoutMs);

  // Start reading output immediately to prevent pipe deadlocks
  // Use safe reader to prevent OOM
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
      { tool: "bv", command, args, latencyMs, exitCode, timedOut: true },
      "bv command timed out",
    );
  } else {
    logCliCommand(
      { tool: "bv", command, args, exitCode, latencyMs },
      "bv command completed",
    );
  }

  return {
    stdout,
    stderr,
    exitCode,
  };
}

// Create a scoped logger for bv operations
const bvLogger = createToolLogger("bv");

export function createBvCommandRunner(
  executor: typeof runCommand = runCommand,
): BvCommandRunner {
  return {
    run: (command, args, options) => executor(command, args, options),
  };
}

let cachedClient: BvClient | undefined;
const cachedTriage = new Map<
  string,
  { data: BvTriageResult; fetchedAt: number }
>();
let cacheGeneration = 0;

export function getBvClient(): BvClient {
  if (!cachedClient) {
    cachedClient = createBvClient({
      runner: createBvCommandRunner(),
      cwd: getBvProjectRoot(),
    });
  }
  return cachedClient;
}

export function clearBvCache(cwd?: string): void {
  cacheGeneration++;
  if (cwd) {
    const root = path.resolve(cwd);
    cachedTriage.delete(root);
    cachedTriage.delete(`${root}\0selected`);
  } else cachedTriage.clear();
}

export async function getBvTriage(options?: {
  cwd?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
}): Promise<BvTriageResult> {
  const log = getLogger();
  const ttlMs = Number(
    process.env["BV_TRIAGE_TTL_MS"] ?? DEFAULT_TRIAGE_TTL_MS,
  );
  const cwd = path.resolve(options?.cwd ?? getBvProjectRoot());
  const cacheKey = selectedBeadsProject.getStore() ? `${cwd}\0selected` : cwd;
  const cached = cachedTriage.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < Math.max(0, ttlMs)) {
    log.debug({ ttlMs }, "BV triage cache hit");
    return cached.data;
  }

  const start = performance.now();
  const generation = cacheGeneration;
  const data = await getBvClient().getTriage({
    cwd,
    ...(options?.timeoutMs !== undefined
      ? { timeoutMs: options.timeoutMs }
      : {}),
    ...(options?.maxOutputBytes !== undefined
      ? { maxOutputBytes: options.maxOutputBytes }
      : {}),
  });
  const latencyMs = Math.round(performance.now() - start);
  bvLogger.result("bv --robot-triage", latencyMs, "bv triage fetched", {
    dataHash: data.data_hash,
  });
  if (cachedTriage.size >= 128 && !cachedTriage.has(cacheKey)) {
    const oldest = cachedTriage.keys().next().value;
    if (oldest !== undefined) cachedTriage.delete(oldest);
  }
  // A concurrent mutation must not repopulate the cache with an older graph.
  if (generation === cacheGeneration)
    cachedTriage.set(cacheKey, { data, fetchedAt: Date.now() });
  return data;
}

export async function getBvInsights(
  options?: BvCommandOptions,
): Promise<BvInsightsResult> {
  const start = performance.now();
  const data = await getBvClient().getInsights(options);
  const latencyMs = Math.round(performance.now() - start);
  bvLogger.result("bv --robot-insights", latencyMs, "bv insights fetched", {
    dataHash: data.data_hash,
  });
  return data;
}

export async function getBvPlan(
  options?: BvCommandOptions,
): Promise<BvPlanResult> {
  const start = performance.now();
  const data = await getBvClient().getPlan(options);
  const latencyMs = Math.round(performance.now() - start);
  bvLogger.result("bv --robot-plan", latencyMs, "bv plan fetched", {
    dataHash: data.data_hash,
  });
  return data;
}

export async function getBvGraph(
  options?: BvGraphOptions,
): Promise<BvGraphResult> {
  const start = performance.now();
  const data = await getBvClient().getGraph(options);
  const latencyMs = Math.round(performance.now() - start);
  bvLogger.result("bv --robot-graph", latencyMs, "bv graph fetched", {
    format: options?.format ?? "json",
    rootId: options?.rootId,
    dataHash: data.data_hash,
  });
  return data;
}
