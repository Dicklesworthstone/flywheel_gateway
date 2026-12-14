/**
 * Base Driver - Abstract base class for agent drivers.
 *
 * Provides common functionality that all drivers share:
 * - Agent state management
 * - Event emission infrastructure
 * - Output buffering
 * - Health check framework
 */

import type { AgentDriver, DriverOptions } from "./interface";
import {
  type Agent,
  AgentBusyError,
  type AgentConfig,
  type AgentDriverType,
  type AgentEvent,
  type AgentState,
  type ContextUsage,
  type DriverCapabilities,
  type OutputLine,
  type SendResult,
  type SpawnResult,
  type TokenUsage,
} from "./types";

type DriverLogLevel = "debug" | "info" | "warn" | "error";
type DriverLogger = (
  level: DriverLogLevel,
  message: string,
  context?: Record<string, unknown>,
) => void;
const DRIVER_DEBUG_ENABLED = process.env["FLYWHEEL_DRIVER_DEBUG"] === "1";
let driverLogger: DriverLogger | undefined;

// Alphanumeric charset for secure ID generation
const ID_CHARSET =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/**
 * Generate a cryptographically secure random ID with the given prefix.
 * Uses crypto.getRandomValues() with rejection sampling to ensure uniform distribution.
 */
export function generateSecureId(prefix: string, length = 6): string {
  const charsetLength = ID_CHARSET.length;
  // Calculate max valid byte value to avoid modulo bias
  // We want the largest multiple of charsetLength <= 256
  const maxValid = 256 - (256 % charsetLength);

  let suffix = "";
  // Generate a buffer slightly larger than needed to minimize refills
  const randomBytes = new Uint8Array(length * 2);
  crypto.getRandomValues(randomBytes);

  let byteIndex = 0;
  while (suffix.length < length) {
    if (byteIndex >= randomBytes.length) {
      // Refill buffer if exhausted (rare for short IDs)
      crypto.getRandomValues(randomBytes);
      byteIndex = 0;
    }

    const byte = randomBytes[byteIndex]!;
    byteIndex++;

    if (byte < maxValid) {
      suffix += ID_CHARSET[byte % charsetLength];
    }
  }

  return `${prefix}_${Date.now()}_${suffix}`;
}

export function logDriver(
  level: DriverLogLevel,
  driverType: AgentDriverType,
  message: string,
  context?: Record<string, unknown>,
): void {
  if (!DRIVER_DEBUG_ENABLED || !driverLogger) return;
  const formatted = `[DRIVER] ${driverType} ${message}`;
  driverLogger(level, formatted, context);
}

export function setDriverLogger(logger: DriverLogger | undefined): void {
  driverLogger = logger;
}

/**
 * Configuration for base driver.
 */
export interface BaseDriverConfig {
  driverId: string;
  driverType: AgentDriverType;
  capabilities: DriverCapabilities;
  maxConcurrentAgents: number;
  outputBufferSize: number;
  stallThresholdMs: number;
  onEventError?: (error: unknown, event: AgentEvent) => void;
}

/**
 * Internal agent state with additional driver-specific data.
 */
interface InternalAgentState extends AgentState {
  outputBuffer: OutputLine[];
  eventSubscribers: Set<(event: AgentEvent) => void>;
  stallCheckInterval?: ReturnType<typeof setInterval>;
}

/**
 * Abstract base class for agent drivers.
 * Concrete drivers should extend this and implement the abstract methods.
 */
export abstract class BaseDriver implements AgentDriver {
  readonly driverId: string;
  readonly driverType: AgentDriverType;
  protected readonly capabilities: DriverCapabilities;
  protected readonly config: BaseDriverConfig;
  protected agents = new Map<string, InternalAgentState>();
  private readonly pendingSpawns = new Set<string>();
  private readonly terminations = new WeakMap<
    InternalAgentState,
    Promise<void>
  >();
  private readonly closedAdmissions = new WeakSet<InternalAgentState>();

  constructor(config: BaseDriverConfig) {
    this.driverId = config.driverId;
    this.driverType = config.driverType;
    this.capabilities = config.capabilities;
    this.config = config;
  }

  // ============================================================================
  // Abstract methods that concrete drivers must implement
  // ============================================================================

  /**
   * Driver-specific agent spawning logic.
   */
  protected abstract doSpawn(config: AgentConfig): Promise<Agent>;

  /**
   * Driver-specific message sending logic.
   */
  protected abstract doSend(
    agentId: string,
    message: string,
  ): Promise<SendResult>;

  /**
   * Driver-specific termination logic.
   */
  protected abstract doTerminate(
    agentId: string,
    graceful: boolean,
  ): Promise<void>;

  /**
   * Driver-specific interrupt logic.
   */
  protected abstract doInterrupt(agentId: string): Promise<void>;

  /**
   * Driver-specific health check.
   */
  protected abstract doHealthCheck(): Promise<boolean>;

  // ============================================================================
  // Public interface implementation
  // ============================================================================

  getCapabilities(): DriverCapabilities {
    return { ...this.capabilities };
  }

  async isHealthy(): Promise<boolean> {
    try {
      return await this.doHealthCheck();
    } catch {
      return false;
    }
  }

  async spawn(config: AgentConfig): Promise<SpawnResult> {
    // Pin the requested identity before yielding to a backend. A caller may
    // reuse its config object while native creation is still in progress.
    const spawnConfig = { ...config };
    const agentId = spawnConfig.id;
    if (this.agents.has(agentId) || this.pendingSpawns.has(agentId)) {
      throw new Error(`Agent with ID ${agentId} already exists or is spawning`);
    }

    // A backend may retain a partially created agent while rollback is pending.
    // Count that ID once, and keep its capacity occupied if rollback fails.
    const occupiedIds = new Set([...this.agents.keys(), ...this.pendingSpawns]);
    if (occupiedIds.size >= this.config.maxConcurrentAgents) {
      throw new Error(
        `Driver ${this.driverId} at capacity (${this.config.maxConcurrentAgents} agents)`,
      );
    }

    // Reserve before the first await; checking only this.agents allows parallel
    // requests to create duplicate sessions or exceed the configured limit.
    this.pendingSpawns.add(agentId);
    try {
      const agent = await this.doSpawn(spawnConfig);

      // Initialize internal state
      const internalState: InternalAgentState = {
        ...agent,
        outputBuffer: [],
        eventSubscribers: new Set(),
      };

      // Set up stall detection
      if (this.config.stallThresholdMs > 0) {
        internalState.stallCheckInterval = setInterval(
          () => this.checkStall(agentId),
          this.config.stallThresholdMs / 2,
        );
      }

      this.agents.set(agentId, internalState);
      this.updateContextHealth(agentId, internalState);

      return {
        agent: { ...agent, contextHealth: internalState.contextHealth },
      };
    } finally {
      // Do not erase backend-owned state on failure: it may be the only handle
      // available to retry cleanup of a partially spawned external process.
      this.pendingSpawns.delete(agentId);
    }
  }

  async getState(agentId: string): Promise<AgentState> {
    const state = this.agents.get(agentId);
    if (!state) {
      throw new Error(`Agent not found: ${agentId}`);
    }
    // Return state without internal fields
    const {
      outputBuffer,
      eventSubscribers,
      stallCheckInterval,
      ...agentState
    } = state;
    return {
      ...agentState,
      ...(agentState.contextUsage && {
        contextUsage: { ...agentState.contextUsage },
      }),
    };
  }

  terminate(agentId: string, graceful = true): Promise<void> {
    const state = this.agents.get(agentId);
    if (!state) {
      return Promise.reject(new Error(`Agent not found: ${agentId}`));
    }
    const existing = this.terminations.get(state);
    if (existing) return existing;

    // Close admission before yielding. A failed stop is not proof of exit, so
    // this exact session stays closed until a later stop confirms cleanup.
    this.closedAdmissions.add(state);
    if (state.stallCheckInterval) {
      clearInterval(state.stallCheckInterval);
    }

    // Reserve a single stop before invoking backend code or observers, which
    // can synchronously request termination again. Key the receipt to the
    // captured session rather than a public ID that another session may reuse.
    const termination = Promise.resolve()
      .then(async () => {
        if (this.agents.get(agentId) !== state) {
          throw new Error(
            `Agent ownership changed before termination: ${agentId}`,
          );
        }
        await this.doTerminate(agentId, graceful);

        // A completed stop belongs to the original session. Never send its
        // terminal event to a replacement, or erase replacement subscribers.
        const event: AgentEvent = {
          type: "terminated",
          agentId,
          timestamp: new Date(),
          reason: "user_requested",
          exitCode: undefined,
        };
        if (this.agents.get(agentId) === state) {
          this.emitEvent(agentId, event);
        } else {
          this.emitStateEvent(state, event);
        }
        state.eventSubscribers.clear();
        if (this.agents.get(agentId) === state) this.agents.delete(agentId);
      })
      .finally(() => {
        if (this.terminations.get(state) === termination)
          this.terminations.delete(state);
      });
    this.terminations.set(state, termination);
    return termination;
  }

  async send(agentId: string, message: string): Promise<SendResult> {
    const state = this.agents.get(agentId);
    if (!state) {
      throw new Error(`Agent not found: ${agentId}`);
    }
    if (this.closedAdmissions.has(state)) {
      throw new AgentBusyError(
        agentId,
        "Agent admission is closed. Termination is pending or unconfirmed; retry termination before sending again",
      );
    }

    // Agent is busy if it's processing (thinking), actively working, or calling tools
    if (
      state.activityState === "thinking" ||
      state.activityState === "working" ||
      state.activityState === "tool_calling"
    ) {
      throw new AgentBusyError(agentId);
    }

    // Update state
    this.updateState(agentId, { activityState: "thinking" });

    try {
      // Send via concrete implementation
      return await this.doSend(agentId, message);
    } catch (err) {
      this.emitEvent(agentId, {
        type: "error",
        agentId,
        timestamp: new Date(),
        error: err instanceof Error ? err : new Error(String(err)),
        recoverable: true,
      });
      this.updateState(agentId, { activityState: "error" });
      throw err;
    }
  }

  async interrupt(agentId: string): Promise<void> {
    if (!this.capabilities.interrupt) {
      throw new Error(
        `Driver ${this.driverType} does not support interruption`,
      );
    }

    const state = this.agents.get(agentId);
    if (!state) {
      throw new Error(`Agent not found: ${agentId}`);
    }

    await this.doInterrupt(agentId);

    // Emit interrupt event
    this.emitEvent(agentId, {
      type: "interrupt",
      agentId,
      timestamp: new Date(),
      reason: "user",
    });

    this.updateState(agentId, { activityState: "idle" });
  }

  async getOutput(
    agentId: string,
    since?: Date,
    limit = 100,
  ): Promise<OutputLine[]> {
    const state = this.agents.get(agentId);
    if (!state) {
      throw new Error(`Agent not found: ${agentId}`);
    }

    let output = state.outputBuffer;
    if (since) {
      output = output.filter((line) => line.timestamp > since);
    }
    return output.slice(-limit);
  }

  onEvent(agentId: string, listener: (event: AgentEvent) => void): () => void {
    const state = this.agents.get(agentId);
    if (!state) throw new Error(`Agent not found: ${agentId}`);
    state.eventSubscribers.add(listener);
    // Bind to this exact session, including when a later spawn reuses its ID.
    return () => {
      state.eventSubscribers.delete(listener);
    };
  }

  onUsage(
    agentId: string,
    listener: (event: Extract<AgentEvent, { type: "usage" }>) => void,
  ): () => void {
    const state = this.agents.get(agentId);
    if (!state) throw new Error(`Agent not found: ${agentId}`);
    const observer = (event: AgentEvent) => {
      if (event.type === "usage") listener(event);
    };
    state.eventSubscribers.add(observer);
    return () => {
      state.eventSubscribers.delete(observer);
    };
  }

  async *subscribe(
    agentId: string,
    signal?: AbortSignal,
  ): AsyncIterable<AgentEvent> {
    const state = this.agents.get(agentId);
    if (!state) {
      throw new Error(`Agent not found: ${agentId}`);
    }

    // Create an async queue for events
    const queue: AgentEvent[] = [];
    let resolveNext: ((event: AgentEvent | null) => void) | null = null;
    let done = false;
    let cancelled = false;

    if (signal?.aborted) {
      return;
    }

    const subscriber = (event: AgentEvent) => {
      if (cancelled) return;
      if (event.type === "terminated") {
        done = true;
      }
      if (resolveNext) {
        resolveNext(event);
        resolveNext = null;
      } else {
        queue.push(event);
      }
    };

    state.eventSubscribers.add(subscriber);

    const handleAbort = () => {
      cancelled = true;
      done = true;
      queue.length = 0;
      if (resolveNext) {
        resolveNext(null);
        resolveNext = null;
      }
    };

    signal?.addEventListener("abort", handleAbort, { once: true });
    if (signal?.aborted) {
      handleAbort();
    }

    const liveState = this.agents.get(agentId);
    if (!liveState || liveState !== state) {
      done = true;
      queue.push({
        type: "terminated",
        agentId,
        timestamp: new Date(),
        reason: "system",
        exitCode: undefined,
      });
    }

    try {
      while (!done) {
        if (queue.length > 0) {
          yield queue.shift()!;
        } else {
          const event = await new Promise<AgentEvent | null>((resolve) => {
            resolveNext = resolve;
          });
          if (event === null) break;
          yield event;
        }
      }
      if (!cancelled) {
        // Drain any remaining queued events after done is set
        // This handles the case where terminated arrives while we're processing a previous event
        while (queue.length > 0) {
          yield queue.shift()!;
        }
      }
    } finally {
      signal?.removeEventListener("abort", handleAbort);
      state.eventSubscribers.delete(subscriber);
    }
  }

  // ============================================================================
  // Protected helper methods for concrete drivers
  // ============================================================================

  /**
   * Update agent state and emit state change event.
   */
  protected updateState(agentId: string, updates: Partial<AgentState>): void {
    const state = this.agents.get(agentId);
    if (!state) return;

    const previousState = state.activityState;
    Object.assign(state, updates, { lastActivityAt: new Date() });

    if (updates.activityState && updates.activityState !== previousState) {
      this.emitEvent(agentId, {
        type: "state_change",
        agentId,
        timestamp: new Date(),
        previousState,
        newState: updates.activityState,
      });
    }
  }

  /**
   * Add output line to buffer and emit output event.
   */
  protected addOutput(agentId: string, output: OutputLine): void {
    const state = this.agents.get(agentId);
    if (!state) return;

    // Add to buffer with size limit
    state.outputBuffer.push(output);
    if (state.outputBuffer.length > this.config.outputBufferSize) {
      state.outputBuffer.shift();
    }

    // Emit output event
    this.emitEvent(agentId, {
      type: "output",
      agentId,
      timestamp: output.timestamp,
      output,
    });

    // Update activity
    state.lastActivityAt = new Date();
    if (state.activityState === "thinking") {
      this.updateState(agentId, { activityState: "working" });
    }
  }

  /**
   * Update token usage for an agent by accumulating (adding) new usage.
   */
  protected updateTokenUsage(
    agentId: string,
    usage: Partial<TokenUsage>,
    details: { model?: string; success?: boolean; billable?: boolean } = {},
  ): void {
    const state = this.agents.get(agentId);
    if (!state) return;

    // Accumulate token usage (add new values to existing)
    const nextUsage: TokenUsage = {
      promptTokens:
        (state.tokenUsage.promptTokens ?? 0) + (usage.promptTokens ?? 0),
      completionTokens:
        (state.tokenUsage.completionTokens ?? 0) +
        (usage.completionTokens ?? 0),
      totalTokens: 0, // Will be calculated below
    };
    // Calculate total (use provided total if given, otherwise sum prompt + completion)
    if (usage.totalTokens !== undefined) {
      nextUsage.totalTokens =
        (state.tokenUsage.totalTokens ?? 0) + usage.totalTokens;
    } else {
      nextUsage.totalTokens =
        nextUsage.promptTokens + nextUsage.completionTokens;
    }
    if (
      usage.cachedTokens !== undefined ||
      state.tokenUsage.cachedTokens !== undefined
    ) {
      nextUsage.cachedTokens =
        (state.tokenUsage.cachedTokens ?? 0) + (usage.cachedTokens ?? 0);
    }
    if (
      usage.cacheCreationTokens !== undefined ||
      state.tokenUsage.cacheCreationTokens !== undefined
    ) {
      nextUsage.cacheCreationTokens =
        (state.tokenUsage.cacheCreationTokens ?? 0) +
        (usage.cacheCreationTokens ?? 0);
    }
    if (
      usage.cacheCreation1hTokens !== undefined ||
      state.tokenUsage.cacheCreation1hTokens !== undefined
    ) {
      nextUsage.cacheCreation1hTokens =
        (state.tokenUsage.cacheCreation1hTokens ?? 0) +
        (usage.cacheCreation1hTokens ?? 0);
    }
    state.tokenUsage = nextUsage;

    // Only newly consumed tokens are billable. setTokenUsage() intentionally
    // does not emit this event when a checkpoint restores existing context.
    if (
      details.billable !== false &&
      ((usage.promptTokens ?? 0) > 0 || (usage.completionTokens ?? 0) > 0)
    ) {
      this.emitEvent(agentId, {
        type: "usage",
        eventId: crypto.randomUUID(),
        agentId,
        timestamp: new Date(),
        provider: state.config.provider,
        model: details.model ?? state.config.model,
        usage: {
          promptTokens: usage.promptTokens ?? 0,
          completionTokens: usage.completionTokens ?? 0,
          totalTokens:
            usage.totalTokens ??
            (usage.promptTokens ?? 0) + (usage.completionTokens ?? 0),
          ...(usage.cachedTokens !== undefined && {
            cachedTokens: usage.cachedTokens,
          }),
          ...(usage.cacheCreationTokens !== undefined && {
            cacheCreationTokens: usage.cacheCreationTokens,
          }),
          ...(usage.cacheCreation1hTokens !== undefined && {
            cacheCreation1hTokens: usage.cacheCreation1hTokens,
          }),
        },
        success: details.success ?? true,
      });
    }
  }

  /**
   * Set token usage for an agent by replacing (not accumulating) current values.
   * Use this for checkpoint restore operations where we want to reset to a known state.
   */
  protected setTokenUsage(agentId: string, usage: TokenUsage): void {
    const state = this.agents.get(agentId);
    if (!state) return;

    state.tokenUsage = {
      promptTokens: usage.promptTokens ?? 0,
      completionTokens: usage.completionTokens ?? 0,
      totalTokens:
        usage.totalTokens ??
        (usage.promptTokens ?? 0) + (usage.completionTokens ?? 0),
      ...(usage.cachedTokens !== undefined && {
        cachedTokens: usage.cachedTokens,
      }),
      ...(usage.cacheCreationTokens !== undefined && {
        cacheCreationTokens: usage.cacheCreationTokens,
      }),
      ...(usage.cacheCreation1hTokens !== undefined && {
        cacheCreation1hTokens: usage.cacheCreation1hTokens,
      }),
      ...(usage.estimatedCost !== undefined && {
        estimatedCost: usage.estimatedCost,
      }),
    };
  }

  /**
   * Report the active window separately from cumulative billed token usage.
   * History rewrites may lower this value without undoing consumed tokens.
   */
  protected setContextUsage(agentId: string, usage: ContextUsage): void {
    if (!Number.isSafeInteger(usage.tokens) || usage.tokens < 0) {
      throw new Error("Context usage must be a non-negative safe integer");
    }
    const state = this.agents.get(agentId);
    if (!state) return;
    state.contextUsage = { ...usage };
    this.updateContextHealth(agentId, state);
  }

  /**
   * Update context health from active context occupancy, when known.
   */
  private updateContextHealth(
    agentId: string,
    state: InternalAgentState,
  ): void {
    // A backend that only reports billing totals cannot infer its live window.
    const usage = state.contextUsage;
    if (!usage || !Number.isSafeInteger(usage.tokens) || usage.tokens < 0) {
      return;
    }
    const configuredMaxTokens = state.config.maxTokens ?? 100000;
    const maxTokens =
      Number.isFinite(configuredMaxTokens) && configuredMaxTokens > 0
        ? configuredMaxTokens
        : 100000;
    const usagePercent = (usage.tokens / maxTokens) * 100;

    let contextHealth: AgentState["contextHealth"];
    if (usagePercent >= 95) {
      contextHealth = "emergency";
    } else if (usagePercent >= 85) {
      contextHealth = "critical";
    } else if (usagePercent >= 75) {
      contextHealth = "warning";
    } else {
      contextHealth = "healthy";
    }

    if (contextHealth !== state.contextHealth) {
      state.contextHealth = contextHealth;
      if (contextHealth !== "healthy") {
        this.emitEvent(agentId, {
          type: "context_warning",
          agentId,
          timestamp: new Date(),
          level:
            contextHealth === "emergency"
              ? "emergency"
              : contextHealth === "critical"
                ? "critical"
                : "warning",
          usagePercent,
          suggestion: this.getContextSuggestion(contextHealth),
        });
      }
    }
  }

  /**
   * Emit an event to all subscribers.
   */
  protected emitEvent(agentId: string, event: AgentEvent): void {
    const state = this.agents.get(agentId);
    if (!state) return;
    this.emitStateEvent(state, event);
  }

  private emitStateEvent(state: InternalAgentState, event: AgentEvent): void {
    for (const subscriber of state.eventSubscribers) {
      try {
        subscriber(event);
      } catch (err) {
        try {
          this.config.onEventError?.(err, event);
        } catch {
          // An observer or its error reporter must not fail a provider action
          // or prevent the remaining subscribers from receiving the event.
        }
      }
    }
  }

  /**
   * Check if agent has stalled.
   */
  private checkStall(agentId: string): void {
    const state = this.agents.get(agentId);
    if (!state) return;

    const timeSinceActivity = Date.now() - state.lastActivityAt.getTime();
    if (
      timeSinceActivity > this.config.stallThresholdMs &&
      state.activityState !== "idle" &&
      state.activityState !== "stalled"
    ) {
      this.updateState(agentId, { activityState: "stalled" });
    }
  }

  /**
   * Get suggestion for context health level.
   */
  private getContextSuggestion(level: AgentState["contextHealth"]): string {
    switch (level) {
      case "warning":
        return "Consider creating a checkpoint soon";
      case "critical":
        return "Recommend summarizing and rotating context";
      case "emergency":
        return "Context nearly full - immediate rotation needed";
      default:
        return "";
    }
  }
}

/**
 * Create default driver options with sensible defaults.
 */
export function createDriverOptions(
  type: AgentDriverType,
  options?: Partial<DriverOptions>,
): BaseDriverConfig {
  return {
    driverId: options?.driverId ?? `${type}-${Date.now()}`,
    driverType: type,
    capabilities: getDefaultCapabilities(type),
    maxConcurrentAgents: options?.maxConcurrentAgents ?? 10,
    outputBufferSize: 1000,
    stallThresholdMs: 5 * 60 * 1000, // 5 minutes
  };
}

/**
 * Get default capabilities for a driver type.
 */
function getDefaultCapabilities(type: AgentDriverType): DriverCapabilities {
  switch (type) {
    case "sdk":
      return {
        usageAccounting: true,
        structuredEvents: true,
        toolCalls: true,
        fileOperations: true,
        terminalAttach: false,
        diffRendering: false,
        checkpoint: true,
        interrupt: true,
        streaming: true,
      };
    case "claude_code_ws":
      return {
        structuredEvents: true,
        toolCalls: true,
        fileOperations: true,
        terminalAttach: false,
        diffRendering: false,
        checkpoint: false,
        interrupt: true,
        streaming: true,
      };
    case "acp":
      return {
        usageAccounting: false,
        structuredEvents: true,
        toolCalls: true,
        fileOperations: true,
        terminalAttach: false,
        diffRendering: false,
        checkpoint: false,
        interrupt: true,
        streaming: true,
      };
    case "tmux":
      return {
        structuredEvents: false,
        toolCalls: false,
        fileOperations: false,
        terminalAttach: true,
        diffRendering: false,
        checkpoint: false,
        interrupt: true,
        streaming: true,
      };
    case "ntm":
      return {
        structuredEvents: true,
        toolCalls: false,
        fileOperations: true,
        terminalAttach: true,
        diffRendering: false,
        checkpoint: false,
        interrupt: true,
        streaming: true,
      };
    case "mock":
      return {
        structuredEvents: true,
        toolCalls: true,
        fileOperations: true,
        terminalAttach: false,
        diffRendering: false,
        checkpoint: true,
        interrupt: true,
        streaming: true,
      };
  }
}
