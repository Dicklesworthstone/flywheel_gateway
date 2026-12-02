/**
 * NTM Driver - Agent driver backed by NTM (Named Tmux Manager).
 *
 * This driver provides integration with NTM for agent orchestration:
 * - Uses NTM robot commands for session management
 * - Maps agent operations to tmux sessions via NTM
 * - Supports real-time output streaming via tail/snapshot
 * - Provides terminal attach capability for debugging
 */

import { resolve } from "node:path";
import {
  createBunNtmCommandRunner,
  createNtmClient,
  type NtmClient,
  NtmClientError,
  type NtmCommandRunner,
  type NtmSpawnOutput,
  type NtmTailOutput,
} from "@flywheel/flywheel-clients";
import {
  BaseDriver,
  type BaseDriverConfig,
  createDriverOptions,
  generateSecureId,
  logDriver,
} from "../base-driver";
import type { DriverOptions } from "../interface";
import { generateNtmSessionName } from "../naming";
import {
  type Agent,
  type AgentConfig,
  PartialAgentSpawnError,
  type SendResult,
  type SpawnResult,
} from "../types";

/**
 * Configuration specific to NTM driver.
 */
export interface NtmDriverOptions extends DriverOptions {
  /** Custom command runner (for testing) */
  runner?: NtmCommandRunner;
  /** Working directory for NTM commands */
  cwd?: string;
  /** Poll interval for output streaming in ms (default: 1000) */
  pollIntervalMs?: number;
  /** Number of tail lines to fetch (default: 50) */
  tailLines?: number;
  /** Default timeout for NTM commands in ms (default: 30000) */
  commandTimeoutMs?: number;
  /** Max consecutive poll errors before marking agent as failed (default: 5) */
  maxConsecutivePollErrors?: number;
  /** Max time in ms without successful poll before marking agent as failed (default: 60000) */
  maxPollStaleMs?: number;
}

/**
 * Internal state for an NTM agent session.
 */
interface NtmAgentSession {
  config: AgentConfig;
  sessionName: string;
  paneId: string;
  paneAddress: string;
  pollInterval?: ReturnType<typeof setInterval>;
  polling: boolean;
  generation: number;
  inFlight?: Promise<unknown>;
  termination?: Promise<void>;
  terminating: boolean;
  stopped: boolean;
  monitorFailed: boolean;
  previousLines: string[];
  /** Count of consecutive poll errors for zombie detection */
  consecutiveErrors: number;
  /** Timestamp of last successful poll for staleness detection */
  lastSuccessfulPoll: Date;
}

/**
 * NTM Driver implementation.
 *
 * This driver delegates agent execution to NTM-managed tmux sessions.
 * It uses NTM's robot-mode commands for structured status and control.
 */
export class NtmDriver extends BaseDriver {
  private client: NtmClient;
  private commandTimeoutMs: number;
  private cwd: string | undefined;
  private pollIntervalMs: number;
  private tailLines: number;
  private maxConsecutivePollErrors: number;
  private maxPollStaleMs: number;
  private sessions = new Map<string, NtmAgentSession>();
  private spawning = new Set<string>();

  constructor(config: BaseDriverConfig, options: NtmDriverOptions = {}) {
    super(config);
    const runner = options.runner ?? createBunNtmCommandRunner();
    this.commandTimeoutMs = options.commandTimeoutMs ?? 30000;
    // Build client options, only including cwd if defined
    const clientOpts: {
      runner: NtmCommandRunner;
      cwd?: string;
      timeout?: number;
    } = {
      runner,
      timeout: this.commandTimeoutMs,
    };
    if (options.cwd !== undefined) {
      clientOpts.cwd = options.cwd;
    }
    this.client = createNtmClient(clientOpts);
    this.cwd = options.cwd;
    this.pollIntervalMs = options.pollIntervalMs ?? 1000;
    this.tailLines = options.tailLines ?? 50;
    this.maxConsecutivePollErrors = options.maxConsecutivePollErrors ?? 5;
    this.maxPollStaleMs = options.maxPollStaleMs ?? 60000; // 1 minute
  }

  override async spawn(config: AgentConfig): Promise<SpawnResult> {
    if (this.spawning.has(config.id) || this.sessions.has(config.id)) {
      throw new Error(
        `Agent with ID ${config.id} already exists or is spawning`,
      );
    }
    if (
      this.agents.size + this.spawning.size >=
      this.config.maxConcurrentAgents
    ) {
      throw new Error(`Driver ${this.driverId} is at capacity`);
    }
    this.spawning.add(config.id);
    try {
      const result = await super.spawn(structuredClone(config));
      this.startOutputPolling(config.id);
      return result;
    } finally {
      this.spawning.delete(config.id);
    }
  }

  // ============================================================================
  // Abstract method implementations
  // ============================================================================

  protected async doHealthCheck(): Promise<boolean> {
    try {
      const available = await this.client.isAvailable();
      if (!available) {
        logDriver("warn", this.driverType, "ntm_not_available");
        return false;
      }

      // Check if we can get status
      const statusOpts = this.cwd !== undefined ? { cwd: this.cwd } : undefined;
      const status = await this.client.status(statusOpts);
      logDriver("debug", this.driverType, "health_check_passed", {
        totalSessions: status.sessions.length,
        totalAgents: status.summary.total_agents,
      });
      return true;
    } catch (err) {
      logDriver("error", this.driverType, "health_check_failed", {
        error: String(err),
      });
      return false;
    }
  }

  protected async doSpawn(config: AgentConfig): Promise<Agent> {
    if (
      config.systemPrompt !== undefined ||
      config.temperature !== undefined ||
      config.accountId !== undefined ||
      Object.values(config.providerOptions ?? {}).some(
        (value) => value !== undefined,
      )
    ) {
      throw new Error(
        "NTM cannot apply system prompts, temperature, account overrides, or imported provider state; choose a driver supporting those options",
      );
    }
    const sessionName = generateNtmSessionName({ config });
    let receipt: NtmSpawnOutput | undefined;
    try {
      receipt = await this.client.spawn(sessionName, {
        provider: config.provider,
        model: config.model,
        workingDirectory: config.workingDirectory,
        timeoutMs: this.commandTimeoutMs,
        ...(this.cwd !== undefined && { cwd: this.cwd }),
      });
      const session = this.bindSpawnReceipt(config, sessionName, receipt);
      const launched = receipt.agents.find((agent) => agent.type !== "user");
      if (
        !session ||
        !receipt.success ||
        !launched?.ready ||
        launched.error ||
        launched.variant !== config.model
      ) {
        throw new Error(
          `NTM did not verify the requested model ready in its new pane for ${sessionName}`,
        );
      }
      this.sessions.set(config.id, session);
      logDriver("info", this.driverType, "action=spawn", {
        agentId: config.id,
        sessionName,
        paneId: session.paneId,
        model: config.model,
        workingDirectory: config.workingDirectory,
      });
      return this.newAgent(config, "idle");
    } catch (error) {
      const partial =
        receipt ??
        (error instanceof NtmClientError
          ? (error.details?.["receipt"] as NtmSpawnOutput | undefined)
          : undefined);
      const session = this.bindSpawnReceipt(config, sessionName, partial);
      if (session) {
        // A physical ID in a matching spawn receipt is evidence of our new
        // process. A conflict or lost receipt is never permission to adopt an
        // existing same-name session or to guess its pane.
        const retained = this.newAgent(config, "error");
        this.sessions.set(config.id, session);
        this.agents.set(config.id, {
          ...retained,
          outputBuffer: [],
          eventSubscribers: new Set(),
        });
        try {
          await this.doTerminate(config.id, false);
          this.agents.delete(config.id);
        } catch {
          throw new PartialAgentSpawnError(retained, error);
        }
      }
      throw error;
    }
  }

  private bindSpawnReceipt(
    config: AgentConfig,
    sessionName: string,
    receipt?: NtmSpawnOutput,
  ): NtmAgentSession | undefined {
    if (
      !receipt ||
      receipt.session !== sessionName ||
      receipt.dry_run ||
      !receipt.working_dir ||
      resolve(receipt.working_dir) !== resolve(config.workingDirectory)
    )
      return;
    const agents = receipt.agents.filter((agent) => agent.type !== "user");
    const launched = agents[0];
    if (
      agents.length !== 1 ||
      !launched ||
      launched.type !== config.provider ||
      !launched.pane_id ||
      !/^%\d+$/.test(launched.pane_id)
    )
      return;
    return {
      config,
      sessionName,
      paneId: launched.pane_id,
      paneAddress: launched.pane,
      polling: false,
      generation: 0,
      terminating: false,
      stopped: false,
      monitorFailed: false,
      previousLines: [],
      consecutiveErrors: 0,
      lastSuccessfulPoll: new Date(),
    };
  }

  private newAgent(
    config: AgentConfig,
    activityState: "idle" | "error",
  ): Agent {
    const now = new Date();
    return {
      id: config.id,
      config,
      driverId: this.driverId,
      driverType: this.driverType,
      activityState,
      tokenUsage: {
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
      },
      contextHealth: "healthy",
      startedAt: now,
      lastActivityAt: now,
    };
  }

  protected async doSend(
    agentId: string,
    message: string,
  ): Promise<SendResult> {
    const session = this.sessions.get(agentId);
    if (!session) {
      throw new Error(`Session not found for agent: ${agentId}`);
    }

    if (session.terminating || session.stopped || session.monitorFailed) {
      throw new Error(
        "NTM agent admission is closed; reconcile or interrupt the original agent before sending again",
      );
    }
    const messageId = generateSecureId("msg");
    try {
      await this.runControl(session, () =>
        this.client.send(session.sessionName, message, {
          ...this.targetOptions(session),
          provider: session.config.provider,
          operationId: messageId,
        }),
      );
    } catch (error) {
      // A lost receipt must not trigger automatic prompt replay.
      session.monitorFailed = true;
      this.stopOutputPolling(session);
      throw error;
    }

    logDriver("info", this.driverType, "action=send", {
      agentId,
      sessionName: session.sessionName,
      paneId: session.paneId,
      messageLength: message.length,
      messageId,
    });

    // Update state to indicate we're processing
    this.updateState(agentId, { activityState: "working" });

    return { messageId, queued: false };
  }

  protected async doTerminate(
    agentId: string,
    graceful: boolean,
  ): Promise<void> {
    const session = this.sessions.get(agentId);
    if (!session) throw new Error(`Session not found for agent: ${agentId}`);
    if (session.termination) return session.termination;
    session.terminating = true;
    session.generation++;
    this.stopOutputPolling(session);
    const termination = (async () => {
      // Settle the bounded send/interrupt before removing its physical target.
      if (session.inFlight) await session.inFlight.catch(() => undefined);
      try {
        let paneMissing = false;
        if (!session.stopped) {
          const receipt = await this.client.stop(session.sessionName, {
            ...this.targetOptions(session),
            graceful,
          });
          paneMissing = receipt.results[0]?.pane_state === "missing";
          session.stopped = true;
        }
        if (!paneMissing) {
          await this.client.removePane(
            session.sessionName,
            this.targetOptions(session),
          );
        }
      } catch (error) {
        // A removal may have completed before its receipt was lost. A fresh,
        // successful inventory can prove the physical ID gone without acting
        // on a replacement pane now occupying the old index.
        let absent = false;
        try {
          const inventory = await this.client.paneAddresses(
            session.sessionName,
            this.targetOptions(session),
          );
          absent =
            inventory.success &&
            inventory.session === session.sessionName &&
            !inventory.panes.some((pane) => pane.pane_id === session.paneId);
        } catch {
          /* Unavailable telemetry is not proof of process exit. */
        }
        if (!absent) throw error;
      }
      this.sessions.delete(agentId);
      logDriver("info", this.driverType, "action=terminate", {
        agentId,
        sessionName: session.sessionName,
        paneId: session.paneId,
        graceful,
      });
    })();
    session.termination = termination;
    try {
      await termination;
    } catch (error) {
      session.monitorFailed = true;
      this.updateState(agentId, { activityState: "error" });
      throw error;
    } finally {
      delete session.termination;
      session.terminating = false;
      session.generation++;
    }
  }

  protected async doInterrupt(agentId: string): Promise<void> {
    const session = this.sessions.get(agentId);
    if (!session || session.terminating || session.stopped) {
      throw new Error(`NTM agent is unavailable for interruption: ${agentId}`);
    }
    try {
      await this.runControl(session, () =>
        this.client.interrupt(session.sessionName, {
          ...this.targetOptions(session),
          provider: session.config.provider,
          operationId: generateSecureId("interrupt"),
        }),
      );
    } catch (error) {
      session.monitorFailed = true;
      this.stopOutputPolling(session);
      this.updateState(agentId, { activityState: "error" });
      throw error;
    }
    session.monitorFailed = false;
    session.consecutiveErrors = 0;
    session.lastSuccessfulPoll = new Date();
    this.startOutputPolling(agentId);
    logDriver("info", this.driverType, "action=interrupt", {
      agentId,
      sessionName: session.sessionName,
      paneId: session.paneId,
    });
  }

  private targetOptions(session: NtmAgentSession) {
    return {
      pane: session.paneId,
      timeoutMs: this.commandTimeoutMs,
      ...(this.cwd !== undefined && { cwd: this.cwd }),
    };
  }

  private async runControl<T>(
    session: NtmAgentSession,
    operation: () => Promise<T>,
  ): Promise<T> {
    if (session.inFlight)
      throw new Error("An NTM control operation is already in progress");
    session.generation++;
    const promise = Promise.resolve().then(operation);
    session.inFlight = promise;
    try {
      return await promise;
    } finally {
      if (session.inFlight === promise) delete session.inFlight;
      session.generation++;
    }
  }

  private stopOutputPolling(session: NtmAgentSession): void {
    if (session.pollInterval) {
      clearInterval(session.pollInterval);
      delete session.pollInterval;
    }
  }

  // ============================================================================
  // NTM-specific methods
  // ============================================================================

  /**
   * Start polling for output from the NTM session.
   */
  private startOutputPolling(agentId: string): void {
    const session = this.sessions.get(agentId);
    if (
      !session ||
      session.pollInterval ||
      session.terminating ||
      session.stopped ||
      session.monitorFailed
    )
      return;

    session.pollInterval = setInterval(() => {
      this.pollOutput(agentId).catch((err) => {
        logDriver("error", this.driverType, "output_poll_error", {
          agentId,
          error: String(err),
        });
      });
    }, this.pollIntervalMs);
  }

  /**
   * Poll NTM for output updates.
   * Tracks consecutive errors and marks agent as failed when threshold is exceeded.
   */
  private async pollOutput(agentId: string): Promise<void> {
    const session = this.sessions.get(agentId);
    if (
      !session ||
      session.polling ||
      session.inFlight ||
      session.terminating ||
      session.stopped ||
      session.monitorFailed
    )
      return;
    session.polling = true;
    const generation = session.generation;
    try {
      // Build tail options
      const tailOpts: { lines: number; panes: string[]; cwd?: string } = {
        lines: this.tailLines,
        panes: [session.paneId],
      };
      if (this.cwd !== undefined) {
        tailOpts.cwd = this.cwd;
      }

      // Use tail to get recent output
      const tail = await this.client.tail(session.sessionName, tailOpts);
      if (
        session.generation !== generation ||
        this.sessions.get(agentId) !== session
      )
        return;
      this.processOutputFromTail(agentId, tail);

      // Reset error tracking on successful poll
      session.consecutiveErrors = 0;
      session.lastSuccessfulPoll = new Date();
    } catch (err) {
      if (
        session.generation !== generation ||
        this.sessions.get(agentId) !== session
      )
        return;
      // Track consecutive errors for zombie detection
      session.consecutiveErrors++;

      // Log at warn level so operators can see issues (not debug which is often hidden)
      logDriver("warn", this.driverType, "poll_output_error", {
        agentId,
        sessionName: session.sessionName,
        error: String(err),
        consecutiveErrors: session.consecutiveErrors,
        maxConsecutivePollErrors: this.maxConsecutivePollErrors,
      });

      // Check if we've exceeded the error threshold
      if (session.consecutiveErrors >= this.maxConsecutivePollErrors) {
        logDriver("error", this.driverType, "poll_failure_threshold_exceeded", {
          agentId,
          sessionName: session.sessionName,
          consecutiveErrors: session.consecutiveErrors,
          lastSuccessfulPoll: session.lastSuccessfulPoll.toISOString(),
        });

        await this.markAgentFailed(
          agentId,
          `NTM poll failures exceeded threshold (${session.consecutiveErrors} consecutive errors)`,
        );
        return;
      }

      // Also check for staleness (no successful poll for too long)
      const staleMs = Date.now() - session.lastSuccessfulPoll.getTime();
      if (staleMs > this.maxPollStaleMs) {
        logDriver("error", this.driverType, "poll_stale_threshold_exceeded", {
          agentId,
          sessionName: session.sessionName,
          staleMs,
          maxPollStaleMs: this.maxPollStaleMs,
          lastSuccessfulPoll: session.lastSuccessfulPoll.toISOString(),
        });

        await this.markAgentFailed(
          agentId,
          `NTM agent stale - no successful poll for ${Math.round(staleMs / 1000)}s`,
        );
      }
    } finally {
      session.polling = false;
    }
  }

  /**
   * Mark an agent as failed due to persistent poll failures.
   * Stops failed telemetry without claiming that a live process has exited.
   */
  private async markAgentFailed(
    agentId: string,
    reason: string,
  ): Promise<void> {
    const session = this.sessions.get(agentId);
    if (!session) return;

    logDriver("warn", this.driverType, "marking_agent_failed", {
      agentId,
      sessionName: session.sessionName,
      reason,
    });

    this.stopOutputPolling(session);
    session.monitorFailed = true;
    session.generation++;

    // Emit error event for observability
    this.emitEvent(agentId, {
      type: "error",
      agentId,
      timestamp: new Date(),
      error: new Error(reason),
      recoverable: true,
    });

    // Update state to reflect failure
    this.updateState(agentId, { activityState: "error" });

    // Retain its physical identity so interrupt/terminate can reconcile it.
  }

  /**
   * Process output lines from NTM tail command.
   */
  private processOutputFromTail(agentId: string, tail: NtmTailOutput): void {
    const session = this.sessions.get(agentId);
    if (!session) return;

    // NTM keys this map by canonical address, even for a physical %N selector.
    // The filtered request must return exactly the one requested provider pane.
    const selected = Object.entries(tail.panes);
    const entry = selected[0];
    if (
      !tail.success ||
      tail.session !== session.sessionName ||
      selected.length !== 1 ||
      !entry ||
      entry[1].type !== session.config.provider
    ) {
      throw new Error("NTM tail did not confirm the selected agent pane");
    }
    const [paneAddress, paneOutput] = entry;
    const ntmState = paneOutput.observation_state ?? paneOutput.state;
    if (
      paneOutput.capture_provenance === "unavailable" ||
      paneOutput.capture_error ||
      (paneOutput.observation_freshness &&
        paneOutput.observation_freshness !== "fresh") ||
      ![
        "idle",
        "waiting",
        "waiting_input",
        "working",
        "thinking",
        "active",
        "tool_calling",
        "stalled",
        "error",
      ].includes(ntmState)
    ) {
      throw new Error("NTM agent telemetry is unavailable or stale");
    }
    session.paneAddress = paneAddress;
    // Tail is a sliding window. Emit only its new suffix, not the same window
    // every second (which previously inflated output and masked stalls).
    let overlap = Math.min(
      session.previousLines.length,
      paneOutput.lines.length,
    );
    while (
      overlap > 0 &&
      !session.previousLines
        .slice(-overlap)
        .every((line, index) => line === paneOutput.lines[index])
    )
      overlap--;
    for (const line of paneOutput.lines.slice(overlap)) {
      this.addOutput(agentId, {
        timestamp: new Date(),
        type: "text",
        content: line,
        metadata: {
          source: "ntm_tail",
          pane: session.paneId,
        },
      });
    }
    session.previousLines = [...paneOutput.lines];

    // Update state based on pane state
    let activityState = this.agents.get(agentId)?.activityState;

    if (ntmState === "idle" && paneOutput.safe_to_dispatch !== false) {
      activityState = "idle";
    } else if (
      ntmState === "idle" ||
      ntmState === "waiting" ||
      ntmState === "waiting_input"
    ) {
      activityState = "waiting_input";
    } else if (
      ntmState === "working" ||
      ntmState === "thinking" ||
      ntmState === "active"
    ) {
      activityState = "working";
    } else if (ntmState === "tool_calling") {
      activityState = "tool_calling";
    } else if (ntmState === "stalled") {
      activityState = "stalled";
    } else if (ntmState === "error") {
      activityState = "error";
    }

    if (
      activityState &&
      activityState !== this.agents.get(agentId)?.activityState
    ) {
      this.updateState(agentId, { activityState });
    }
  }

  /**
   * Get NTM context for an agent (token usage estimation).
   */
  async getContext(agentId: string): Promise<{
    estimatedTokens: number;
    usagePercent: number;
    contextLimit: number;
  }> {
    const session = this.sessions.get(agentId);
    if (!session) {
      throw new Error(`Session not found for agent: ${agentId}`);
    }

    try {
      const contextOpts: { cwd?: string } = {};
      if (this.cwd !== undefined) {
        contextOpts.cwd = this.cwd;
      }
      const context = await this.client.context(
        session.sessionName,
        Object.keys(contextOpts).length > 0 ? contextOpts : undefined,
      );

      const agentContext =
        context.success && context.session === session.sessionName
          ? context.agents.find(
              (a) =>
                a.pane === session.paneId &&
                a.agent_type === session.config.provider,
            )
          : undefined;

      if (agentContext) {
        return {
          estimatedTokens: agentContext.estimated_tokens,
          usagePercent: agentContext.usage_percent,
          contextLimit: agentContext.context_limit,
        };
      }

      throw new Error("NTM did not report context for the owned physical pane");
    } catch (err) {
      logDriver("warn", this.driverType, "get_context_failed", {
        agentId,
        error: String(err),
      });
      throw err;
    }
  }

  /**
   * Get NTM health for an agent.
   */
  async getHealth(agentId: string): Promise<{
    healthy: boolean;
    idleSinceSeconds: number;
    restarts: number;
  }> {
    const session = this.sessions.get(agentId);
    if (!session) {
      throw new Error(`Session not found for agent: ${agentId}`);
    }

    try {
      const healthOpts: { cwd?: string } = {};
      if (this.cwd !== undefined) {
        healthOpts.cwd = this.cwd;
      }
      const health = await this.client.health(
        session.sessionName,
        Object.keys(healthOpts).length > 0 ? healthOpts : undefined,
      );

      const inventory = await this.client.paneAddresses(
        session.sessionName,
        this.targetOptions(session),
      );
      const ownedPane = inventory.panes.find(
        (pane) => pane.pane_id === session.paneId,
      );
      // The health endpoint uses numeric indices. Only a fresh single-window
      // inventory can bind that index to our original physical pane.
      const agentHealth =
        health.success &&
        inventory.success &&
        health.session === session.sessionName &&
        inventory.session === session.sessionName &&
        !inventory.multi_window &&
        ownedPane &&
        /^\d+$/.test(ownedPane.selector)
          ? health.agents.find(
              (a) =>
                a.pane === Number(ownedPane.selector) &&
                a.agent_type === session.config.provider,
            )
          : undefined;

      if (agentHealth) {
        return {
          healthy:
            agentHealth.health === "healthy" &&
            !session.monitorFailed &&
            !session.stopped &&
            !session.terminating,
          idleSinceSeconds: agentHealth.idle_since_seconds,
          restarts: agentHealth.restarts,
        };
      }

      return {
        healthy: false,
        idleSinceSeconds: 0,
        restarts: 0,
      };
    } catch (err) {
      logDriver("warn", this.driverType, "get_health_failed", {
        agentId,
        error: String(err),
      });
      return {
        healthy: false,
        idleSinceSeconds: 0,
        restarts: 0,
      };
    }
  }
}

/**
 * Factory function to create an NTM driver.
 */
export async function createNtmDriver(
  options?: NtmDriverOptions,
): Promise<NtmDriver> {
  const config = createDriverOptions("ntm", options);
  const driver = new NtmDriver(config, options);

  // Verify health
  if (!(await driver.isHealthy())) {
    logDriver("warn", "ntm", "driver_unhealthy", {
      reason: "ntm_not_available_or_check_failed",
    });
  }

  return driver;
}
