/**
 * Supervisor Service - Daemon process management.
 *
 * Provides:
 * - Start/stop/restart for allowlisted daemons
 * - Health checks with automatic restart
 * - Log streaming and collection
 * - WebSocket events for status changes
 */

import type { Subprocess } from "bun";
import { getCorrelationId, getLogger } from "../middleware/correlation";
import type { Channel } from "../ws/channels";
import { getHub } from "../ws/hub";
import { logger } from "./logger";

// ============================================================================
// Types
// ============================================================================

export type RestartPolicy = "always" | "on-failure" | "never";

export type DaemonStatus =
  | "starting"
  | "running"
  | "stopping"
  | "stopped"
  | "failed";

export interface DaemonSpec {
  name: string;
  command: string[];
  port?: number;
  healthEndpoint?: string;
  restartPolicy: RestartPolicy;
  maxRestarts: number;
  restartDelayMs: number;
  /** Cap for exponential restart backoff (default: 30 seconds). */
  maxRestartDelayMs?: number;
  healthCheckIntervalMs?: number;
  healthCheckTimeoutMs?: number;
  /** Failed probes during initial startup do not trigger recovery. */
  healthStartupGraceMs?: number;
  healthFailureThreshold?: number;
  /** Grace period for each of SIGTERM and SIGKILL (default: 5 seconds). */
  stopTimeoutMs?: number;
  env?: Record<string, string>;
}

export interface DaemonState {
  name: string;
  status: DaemonStatus;
  pid?: number;
  port?: number;
  startedAt?: Date;
  stoppedAt?: Date;
  restartCount: number;
  lastHealthCheck?: Date;
  health?: "unknown" | "healthy" | "unhealthy";
  consecutiveHealthFailures?: number;
  lastError?: string;
  uptime?: number;
}

export interface DaemonLogEntry {
  timestamp: Date;
  level: "stdout" | "stderr";
  message: string;
}

export interface SupervisorEvent {
  type:
    | "daemon.started"
    | "daemon.stopped"
    | "daemon.failed"
    | "daemon.health_changed"
    | "daemon.restarting";
  data: {
    name: string;
    status: DaemonStatus;
    pid?: number;
    port?: number;
    error?: string;
    restartCount?: number;
    health?: DaemonState["health"];
    consecutiveHealthFailures?: number;
  };
}

// ============================================================================
// Default Daemon Specifications
// ============================================================================

const DEFAULT_SPECS: DaemonSpec[] = [
  {
    name: "agent-mail",
    command: ["mcp-agent-mail", "serve"],
    port: 8765,
    healthEndpoint: "/health",
    restartPolicy: "always",
    maxRestarts: 5,
    restartDelayMs: 1000,
  },
  {
    name: "cm-server",
    command: ["cm", "serve"],
    port: 8766,
    healthEndpoint: "/health",
    restartPolicy: "always",
    maxRestarts: 5,
    restartDelayMs: 1000,
  },
];

// ============================================================================
// Supervisor Service Class
// ============================================================================

export class SupervisorService {
  private daemons = new Map<string, DaemonState>();
  private processes = new Map<string, Subprocess>();
  private specs = new Map<string, DaemonSpec>();
  private logs = new Map<string, DaemonLogEntry[]>();
  private healthCheckIntervals = new Map<
    string,
    ReturnType<typeof setInterval>
  >();
  private startingTimeouts = new Map<string, ReturnType<typeof setTimeout>>();
  private restartTimeouts = new Map<string, ReturnType<typeof setTimeout>>();
  private healthProbes = new Map<string, AbortController>();
  private commandRevisions = new Map<string, number>();
  private pendingStops = new Map<string, Promise<DaemonState>>();
  private terminations = new Map<Subprocess, Promise<void>>();
  private started = false;

  private static readonly MAX_LOG_ENTRIES = 1000;
  private static readonly HEALTH_CHECK_INTERVAL = 5000;

  constructor(specs: DaemonSpec[] = DEFAULT_SPECS) {
    for (const spec of specs) {
      this.specs.set(spec.name, spec);
      this.logs.set(spec.name, []);
    }
  }

  // ==========================================================================
  // Lifecycle Methods
  // ==========================================================================

  /**
   * Start all configured daemons.
   */
  async startAll(): Promise<void> {
    const correlationId = getCorrelationId();
    const log = getLogger();

    log.info(
      { correlationId, daemonCount: this.specs.size },
      "Starting all daemons",
    );

    for (const spec of this.specs.values()) {
      try {
        await this.startDaemon(spec.name);
      } catch (error) {
        log.error(
          { correlationId, daemon: spec.name, error },
          "Failed to start daemon",
        );
      }
    }

    this.started = true;
  }

  /**
   * Stop all running daemons.
   */
  async stopAll(): Promise<void> {
    const correlationId = getCorrelationId();
    const log = getLogger();

    log.info({ correlationId }, "Stopping all daemons");

    // Fence every daemon before waiting for any process to exit. Otherwise a
    // different daemon can restart while an earlier one is still stopping.
    await Promise.all(
      Array.from(this.specs.keys(), async (name) => {
        try {
          await this.stopDaemon(name);
        } catch (error) {
          log.error(
            { correlationId, daemon: name, error },
            "Failed to stop daemon",
          );
        }
      }),
    );

    this.started = false;
  }

  /**
   * Start a specific daemon.
   */
  async startDaemon(name: string): Promise<DaemonState> {
    if (!this.specs.has(name)) throw new DaemonNotFoundError(name);
    const revision = this.nextCommandRevision(name);
    this.clearRestartTimeout(name);
    const stopping = this.pendingStops.get(name);
    if (stopping) await stopping;
    if (this.commandRevisions.get(name) !== revision) {
      return this.getDaemonStatus(name);
    }
    return this.spawnDaemon(name);
  }

  private async spawnDaemon(name: string): Promise<DaemonState> {
    const correlationId = getCorrelationId();
    const log = getLogger();

    const spec = this.specs.get(name);
    if (!spec) {
      throw new DaemonNotFoundError(name);
    }

    // Check if already running
    const existingState = this.daemons.get(name);
    // A pending restart also has status "starting", but owns no process yet.
    // Only a real process may make spawn idempotent.
    if (existingState && this.processes.has(name)) {
      log.warn({ correlationId, daemon: name }, "Daemon already running");
      return existingState;
    }

    log.info(
      { correlationId, daemon: name, command: spec.command },
      "Starting daemon",
    );

    // Initialize state
    const state: DaemonState = {
      name,
      status: "starting",
      restartCount: existingState?.restartCount ?? 0,
      startedAt: new Date(),
      ...(spec.port && { port: spec.port }),
      ...(spec.healthEndpoint && {
        health: "unknown" as const,
        consecutiveHealthFailures: 0,
      }),
    };
    this.daemons.set(name, state);

    try {
      // Spawn the process
      const proc = Bun.spawn(spec.command, {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, ...spec.env },
        onExit: (exitedProcess, exitCode) => {
          this.handleExit(name, exitedProcess, exitCode);
        },
      });

      this.processes.set(name, proc);
      state.pid = proc.pid;

      // Start collecting logs
      this.collectLogs(name, proc);

      // Start health checks if endpoint configured
      if (spec.healthEndpoint && spec.port) {
        this.startHealthCheck(name);
      } else {
        // No health endpoint - assume running after short delay
        // Track the timeout so we can clear it if daemon exits
        this.clearStartingTimeout(name);
        const timeout = setTimeout(() => {
          this.startingTimeouts.delete(name);
          const currentState = this.daemons.get(name);
          if (
            currentState === state &&
            this.processes.get(name) === proc &&
            currentState.status === "starting"
          ) {
            currentState.status = "running";
            this.emitEvent("daemon.started", currentState);
          }
        }, 500);
        this.startingTimeouts.set(name, timeout);
      }

      log.info(
        { correlationId, daemon: name, pid: proc.pid },
        "Daemon process started",
      );
      return state;
    } catch (error) {
      state.status = "failed";
      state.lastError =
        error instanceof Error ? error.message : "Unknown error";
      this.emitEvent("daemon.failed", state);
      throw error;
    }
  }

  /**
   * Stop a specific daemon.
   */
  async stopDaemon(name: string): Promise<DaemonState> {
    if (!this.specs.has(name)) throw new DaemonNotFoundError(name);
    this.nextCommandRevision(name);
    return this.stopDaemonProcess(name);
  }

  private stopDaemonProcess(name: string): Promise<DaemonState> {
    this.stopHealthCheck(name);
    this.clearRestartTimeout(name);
    this.clearStartingTimeout(name);
    const pending = this.pendingStops.get(name);
    if (pending) return pending;
    const stopping = this.finishStopDaemon(name);
    this.pendingStops.set(name, stopping);
    void stopping
      .finally(() => {
        if (this.pendingStops.get(name) === stopping)
          this.pendingStops.delete(name);
      })
      .catch(() => {});
    return stopping;
  }

  private async finishStopDaemon(name: string): Promise<DaemonState> {
    const correlationId = getCorrelationId();
    const log = getLogger();

    const spec = this.specs.get(name);
    if (!spec) {
      throw new DaemonNotFoundError(name);
    }

    const state = this.daemons.get(name);
    if (!state || state.status === "stopped") {
      log.warn({ correlationId, daemon: name }, "Daemon not running");
      return state ?? { name, status: "stopped", restartCount: 0 };
    }

    log.info(
      { correlationId, daemon: name, pid: state.pid },
      "Stopping daemon",
    );

    // Update state
    state.status = "stopping";

    // Kill the process
    const proc = this.processes.get(name);
    if (proc) {
      try {
        await this.terminateProcess(proc, spec);
      } catch (error) {
        state.status = "failed";
        state.lastError =
          error instanceof Error ? error.message : String(error);
        this.emitEvent("daemon.failed", state);
        throw error;
      }
      if (this.processes.get(name) === proc) this.processes.delete(name);
    }

    state.status = "stopped";
    state.stoppedAt = new Date();
    delete state.pid;

    this.emitEvent("daemon.stopped", state);

    log.info({ correlationId, daemon: name }, "Daemon stopped");
    return state;
  }

  /**
   * Restart a specific daemon.
   */
  async restartDaemon(name: string): Promise<DaemonState> {
    const correlationId = getCorrelationId();
    const log = getLogger();

    log.info({ correlationId, daemon: name }, "Restarting daemon");

    if (!this.specs.has(name)) throw new DaemonNotFoundError(name);
    const revision = this.nextCommandRevision(name);
    await this.stopDaemonProcess(name);
    // An operator stop issued during termination must not resurrect the daemon.
    if (this.commandRevisions.get(name) !== revision) {
      return this.getDaemonStatus(name);
    }

    // Reset restart count on manual restart
    const state = this.daemons.get(name);
    if (state) {
      state.restartCount = 0;
    }

    return this.spawnDaemon(name);
  }

  // ==========================================================================
  // Status Methods
  // ==========================================================================

  /**
   * Get status of all daemons.
   */
  getStatus(): DaemonState[] {
    const result: DaemonState[] = [];

    for (const spec of this.specs.values()) {
      const state = this.daemons.get(spec.name);
      if (state) {
        // Calculate uptime
        if (state.status === "running" && state.startedAt) {
          state.uptime = Math.floor(
            (Date.now() - state.startedAt.getTime()) / 1000,
          );
        }
        result.push({ ...state });
      } else {
        result.push({
          name: spec.name,
          status: "stopped",
          restartCount: 0,
          ...(spec.port && { port: spec.port }),
        });
      }
    }

    return result;
  }

  /**
   * Get status of a specific daemon.
   */
  getDaemonStatus(name: string): DaemonState {
    const spec = this.specs.get(name);
    if (!spec) {
      throw new DaemonNotFoundError(name);
    }

    const state = this.daemons.get(name);
    if (state) {
      if (state.status === "running" && state.startedAt) {
        state.uptime = Math.floor(
          (Date.now() - state.startedAt.getTime()) / 1000,
        );
      }
      return { ...state };
    }

    return {
      name,
      status: "stopped",
      restartCount: 0,
      ...(spec.port && { port: spec.port }),
    };
  }

  /**
   * Get logs for a specific daemon.
   */
  getLogs(name: string, limit = 100): DaemonLogEntry[] {
    const spec = this.specs.get(name);
    if (!spec) {
      throw new DaemonNotFoundError(name);
    }

    const logs = this.logs.get(name) ?? [];
    return logs.slice(-limit);
  }

  /**
   * Check if supervisor has started.
   */
  isStarted(): boolean {
    return this.started;
  }

  /**
   * Get list of available daemon names.
   */
  getDaemonNames(): string[] {
    return Array.from(this.specs.keys());
  }

  // ==========================================================================
  // Private Methods
  // ==========================================================================

  private nextCommandRevision(name: string): number {
    const revision = (this.commandRevisions.get(name) ?? 0) + 1;
    this.commandRevisions.set(name, revision);
    return revision;
  }

  private handleExit(
    name: string,
    proc: Subprocess,
    exitCode: number | null,
  ): void {
    const correlationId = getCorrelationId();
    const log = getLogger();

    const spec = this.specs.get(name);
    const state = this.daemons.get(name);

    // Exit callbacks from a previous generation must never change a new
    // process's status, cancel its probes, or schedule an extra restart.
    if (!spec || !state || this.processes.get(name) !== proc) return;
    this.processes.delete(name);
    this.clearStartingTimeout(name);
    this.stopHealthCheck(name);

    // If we're stopping, don't restart
    if (state.status === "stopping" || state.status === "stopped") {
      return;
    }

    log.warn({ correlationId, daemon: name, exitCode }, "Daemon exited");

    state.status = "stopped";
    state.stoppedAt = new Date();
    delete state.pid;

    // Check restart policy
    const shouldRestart =
      spec.restartPolicy === "always" ||
      (spec.restartPolicy === "on-failure" &&
        (exitCode !== 0 || state.health === "unhealthy"));

    if (exitCode !== 0 && state.health !== "unhealthy") {
      state.lastError = `Daemon exited with code ${exitCode ?? "signal"}`;
    }

    if (shouldRestart && state.restartCount < spec.maxRestarts) {
      state.restartCount++;
      state.status = "starting";

      log.info(
        {
          correlationId,
          daemon: name,
          restartCount: state.restartCount,
          maxRestarts: spec.maxRestarts,
        },
        "Scheduling daemon restart",
      );

      this.emitEvent("daemon.restarting", state);

      // Schedule restart (track timeout so stopDaemon can cancel it)
      this.clearRestartTimeout(name);
      const revision = this.commandRevisions.get(name);
      const delayMs = Math.min(
        spec.maxRestartDelayMs ?? 30_000,
        spec.restartDelayMs * 2 ** Math.min(state.restartCount - 1, 30),
      );
      const restartTimeout = setTimeout(async () => {
        this.restartTimeouts.delete(name);
        if (
          this.commandRevisions.get(name) !== revision ||
          this.daemons.get(name) !== state ||
          state.status !== "starting"
        )
          return;
        try {
          await this.spawnDaemon(name);
        } catch (error) {
          log.error(
            { correlationId, daemon: name, error },
            "Failed to restart daemon",
          );
        }
      }, delayMs);
      restartTimeout.unref?.();
      this.restartTimeouts.set(name, restartTimeout);
    } else if (shouldRestart) {
      state.status = "failed";
      state.lastError = `Max restarts (${spec.maxRestarts}) exceeded${state.lastError ? `: ${state.lastError}` : ""}`;

      log.error(
        { correlationId, daemon: name, restartCount: state.restartCount },
        "Daemon max restarts exceeded",
      );
      this.emitEvent("daemon.failed", state);
    } else {
      state.status = "stopped";
      this.emitEvent("daemon.stopped", state);
    }
  }

  /** Do not release process ownership until the old process really exits. */
  private terminateProcess(proc: Subprocess, spec: DaemonSpec): Promise<void> {
    const pending = this.terminations.get(proc);
    if (pending) return pending;
    const termination = (async () => {
      const timeoutMs = spec.stopTimeoutMs ?? 5000;
      for (const signal of ["SIGTERM", "SIGKILL"] as const) {
        try {
          proc.kill(signal);
        } catch {
          // A concurrently exited process can still resolve its exit promise.
        }
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          const exited = await Promise.race([
            proc.exited.then(() => true),
            new Promise<false>((resolve) => {
              timeout = setTimeout(() => resolve(false), timeoutMs);
            }),
          ]);
          if (exited) return;
        } finally {
          if (timeout !== undefined) clearTimeout(timeout);
        }
      }
      throw new Error(`Daemon ${spec.name} did not exit after SIGKILL`);
    })();
    this.terminations.set(proc, termination);
    void termination
      .finally(() => {
        if (this.terminations.get(proc) === termination)
          this.terminations.delete(proc);
      })
      .catch(() => {});
    return termination;
  }

  private startHealthCheck(name: string): void {
    const spec = this.specs.get(name);
    if (!spec || !spec.healthEndpoint || !spec.port) return;

    // Clear any existing interval
    this.stopHealthCheck(name);

    const interval = setInterval(async () => {
      await this.checkHealth(name);
    }, spec.healthCheckIntervalMs ?? SupervisorService.HEALTH_CHECK_INTERVAL);

    // Ensure the interval doesn't prevent process exit
    if (interval.unref) {
      interval.unref();
    }

    this.healthCheckIntervals.set(name, interval);

    // Also do an immediate check (fire-and-forget)
    void this.checkHealth(name);
  }

  private stopHealthCheck(name: string): void {
    const interval = this.healthCheckIntervals.get(name);
    if (interval) {
      clearInterval(interval);
      this.healthCheckIntervals.delete(name);
    }
    const probe = this.healthProbes.get(name);
    if (probe) {
      this.healthProbes.delete(name);
      probe.abort();
    }
  }

  private clearStartingTimeout(name: string): void {
    const timeout = this.startingTimeouts.get(name);
    if (timeout) {
      clearTimeout(timeout);
      this.startingTimeouts.delete(name);
    }
  }

  private clearRestartTimeout(name: string): void {
    const timeout = this.restartTimeouts.get(name);
    if (timeout) {
      clearTimeout(timeout);
      this.restartTimeouts.delete(name);
    }
  }

  private async checkHealth(name: string): Promise<void> {
    const spec = this.specs.get(name);
    const state = this.daemons.get(name);
    const proc = this.processes.get(name);

    if (
      !spec ||
      !state ||
      !proc ||
      !spec.healthEndpoint ||
      !spec.port ||
      this.healthProbes.has(name) ||
      (state.status !== "starting" && state.status !== "running")
    )
      return;

    const controller = new AbortController();
    this.healthProbes.set(name, controller);
    const timeout = setTimeout(
      () => controller.abort(),
      spec.healthCheckTimeoutMs ?? 3000,
    );
    let failure: string | undefined;

    try {
      const res = await fetch(
        `http://localhost:${spec.port}${spec.healthEndpoint}`,
        {
          signal: controller.signal,
          redirect: "error",
        },
      );
      if (!res.ok) failure = `Health endpoint returned HTTP ${res.status}`;
      // Probes use only the status; do not retain unread response streams.
      void res.body?.cancel().catch(() => {});
    } catch (error) {
      failure = controller.signal.aborted
        ? "Health check timed out"
        : `Health check failed: ${error instanceof Error ? error.message : String(error)}`;
    } finally {
      clearTimeout(timeout);
    }

    // Stopped/replaced processes can finish an already-running probe later.
    if (
      this.healthProbes.get(name) !== controller ||
      this.processes.get(name) !== proc ||
      this.daemons.get(name) !== state
    )
      return;

    try {
      state.lastHealthCheck = new Date();
      if (!failure) {
        const healthChanged = state.health !== "healthy";
        state.health = "healthy";
        state.consecutiveHealthFailures = 0;
        delete state.lastError;
        if (state.status === "starting") {
          state.status = "running";
          this.emitEvent("daemon.started", state);
        }
        if (healthChanged) this.emitEvent("daemon.health_changed", state);
        return;
      }

      state.lastError = failure;
      // Warm-up failures must not consume the bounded restart budget.
      if (
        state.status === "starting" &&
        state.startedAt &&
        Date.now() - state.startedAt.getTime() <
          (spec.healthStartupGraceMs ?? 30_000)
      )
        return;

      state.consecutiveHealthFailures =
        (state.consecutiveHealthFailures ?? 0) + 1;
      logger.warn(
        {
          daemon: name,
          failures: state.consecutiveHealthFailures,
          error: failure,
        },
        "Daemon health check failed",
      );
      if (state.consecutiveHealthFailures < (spec.healthFailureThreshold ?? 3))
        return;
      if (state.health !== "unhealthy") {
        state.health = "unhealthy";
        this.emitEvent("daemon.health_changed", state);
      }
      // A never-restart daemon remains observable and can recover naturally.
      if (spec.restartPolicy === "never") return;

      this.stopHealthCheck(name);
      try {
        await this.terminateProcess(proc, spec);
        // The process's exit callback performs the same bounded restart path
        // as a crash, including clean exits caused by SIGTERM handling.
      } catch (error) {
        if (
          this.processes.get(name) === proc &&
          this.daemons.get(name)?.status !== "stopping"
        ) {
          state.status = "failed";
          state.lastError =
            error instanceof Error ? error.message : String(error);
          this.emitEvent("daemon.failed", state);
        }
      }
    } finally {
      if (this.healthProbes.get(name) === controller)
        this.healthProbes.delete(name);
    }
  }

  private collectLogs(name: string, proc: Subprocess): void {
    const logs = this.logs.get(name) ?? [];

    // Read stdout
    const stdout = proc.stdout;
    if (stdout && typeof stdout !== "number") {
      this.readStream(stdout, (line) => {
        this.addLog(logs, "stdout", line);
      });
    }

    // Read stderr
    const stderr = proc.stderr;
    if (stderr && typeof stderr !== "number") {
      this.readStream(stderr, (line) => {
        this.addLog(logs, "stderr", line);
      });
    }
  }

  private async readStream(
    stream: ReadableStream<Uint8Array>,
    callback: (line: string) => void,
  ): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });

        // Process complete lines
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          if (line.trim()) {
            callback(this.redactSecrets(line));
          }
        }
      }

      // Process remaining buffer
      if (buffer.trim()) {
        callback(this.redactSecrets(buffer));
      }
    } catch {
      // Stream closed
    }
  }

  private addLog(
    logs: DaemonLogEntry[],
    level: "stdout" | "stderr",
    message: string,
  ): void {
    logs.push({
      timestamp: new Date(),
      level,
      message,
    });

    // Trim logs to max size
    if (logs.length > SupervisorService.MAX_LOG_ENTRIES) {
      logs.splice(0, logs.length - SupervisorService.MAX_LOG_ENTRIES);
    }
  }

  private redactSecrets(message: string): string {
    // Redact common secret patterns
    return message
      .replace(
        /(?:api[_-]?key|token|password|secret|auth)[=:]\s*["']?[^\s"']+["']?/gi,
        "[REDACTED]",
      )
      .replace(/sk-[a-zA-Z0-9]{20,}/g, "sk-[REDACTED]")
      .replace(/Bearer\s+[a-zA-Z0-9._-]+/gi, "Bearer [REDACTED]");
  }

  private emitEvent(type: SupervisorEvent["type"], state: DaemonState): void {
    const data: SupervisorEvent["data"] = {
      name: state.name,
      status: state.status,
    };
    if (state.pid !== undefined) data.pid = state.pid;
    if (state.port !== undefined) data.port = state.port;
    if (state.lastError !== undefined) data.error = state.lastError;
    if (state.restartCount !== undefined)
      data.restartCount = state.restartCount;
    if (state.health !== undefined) data.health = state.health;
    if (state.consecutiveHealthFailures !== undefined)
      data.consecutiveHealthFailures = state.consecutiveHealthFailures;

    const event: SupervisorEvent = { type, data };

    // Publish to WebSocket
    try {
      const channel: Channel = { type: "system:supervisor" };
      getHub().publish(channel, type, event.data, {
        correlationId: getCorrelationId(),
      });
    } catch {
      // Hub may not be initialized yet
    }

    logger.info({ event }, "Supervisor event emitted");
  }
}

// ============================================================================
// Error Classes
// ============================================================================

export class DaemonNotFoundError extends Error {
  public override name = "DaemonNotFoundError";
  public daemonName: string;

  constructor(daemonName: string) {
    super(`Daemon not found: ${daemonName}`);
    this.daemonName = daemonName;
  }
}

// ============================================================================
// Singleton Instance
// ============================================================================

let supervisorInstance: SupervisorService | null = null;

/**
 * Get the supervisor service singleton.
 */
export function getSupervisor(): SupervisorService {
  if (!supervisorInstance) {
    supervisorInstance = new SupervisorService();
  }
  return supervisorInstance;
}

/**
 * Initialize supervisor with custom specs (for testing).
 */
export function initializeSupervisor(specs?: DaemonSpec[]): SupervisorService {
  supervisorInstance = new SupervisorService(specs);
  return supervisorInstance;
}

/**
 * Clear the supervisor singleton (for testing).
 */
export function _clearSupervisor(): void {
  supervisorInstance = null;
}
