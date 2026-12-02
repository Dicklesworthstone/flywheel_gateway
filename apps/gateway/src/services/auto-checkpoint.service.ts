/**
 * Auto-Checkpoint Service - Automatic checkpoint triggers.
 *
 * Provides automatic checkpointing based on:
 * - Time intervals (e.g., every 5 minutes)
 * - Message count thresholds (e.g., every 50 messages)
 * - Token count thresholds (e.g., every 10,000 tokens)
 *
 * Usage:
 *   const autoCheckpoint = new AutoCheckpointService(agentId, config);
 *   autoCheckpoint.start();
 *   // ... later
 *   autoCheckpoint.onMessage(message);  // Track messages
 *   autoCheckpoint.onTokenUsage(usage); // Track tokens
 */

import { z } from "zod";
import { getLogger } from "../middleware/correlation";
import {
  type CompressionStats,
  type CreateCheckpointOptions,
  createCheckpoint,
} from "./checkpoint";
import { kvGet, kvSet } from "./kv-persistence.service";

// ============================================================================
// Types
// ============================================================================

/**
 * Configuration for auto-checkpointing.
 */
export interface AutoCheckpointConfig {
  /** Enable auto-checkpointing */
  enabled: boolean;
  /** Interval in minutes between automatic checkpoints (0 = disabled) */
  intervalMinutes: number;
  /** Create checkpoint every N messages (0 = disabled) */
  messageCountThreshold: number;
  /** Newly consumed tokens between checkpoints (0 = disabled) */
  tokenThreshold: number;
  /** Minimum time between checkpoints in seconds (cooldown) */
  cooldownSeconds: number;
  /** Enable compression for auto-checkpoints */
  compressAutoCheckpoints: boolean;
  /** Description prefix for auto-checkpoints */
  descriptionPrefix: string;
}

/**
 * Default configuration.
 */
export const DEFAULT_AUTO_CHECKPOINT_CONFIG: AutoCheckpointConfig = {
  enabled: true,
  intervalMinutes: 5,
  messageCountThreshold: 50,
  tokenThreshold: 10000,
  cooldownSeconds: 30,
  compressAutoCheckpoints: true,
  descriptionPrefix: "Auto-checkpoint",
};

export const AutoCheckpointConfigSchema = z
  .object({
    enabled: z.boolean(),
    intervalMinutes: z.number().min(0).max(1440),
    messageCountThreshold: z.number().int().min(0).max(10000),
    tokenThreshold: z.number().int().min(0).max(10000000),
    cooldownSeconds: z.number().min(0).max(3600),
    compressAutoCheckpoints: z.boolean(),
    descriptionPrefix: z.string().max(100),
  })
  .strict();

const POLICY_NAMESPACE = "agent_auto_checkpoint";
const REQUIRED = { required: true } as const;
const StoredPolicySchema = z.object({
  version: z.literal(1),
  config: AutoCheckpointConfigSchema,
  state: z.object({
    messageCount: z.number().int().nonnegative(),
    totalTokens: z.number().int().nonnegative(),
    lastCheckpointAt: z.string().datetime().nullable(),
    lastCheckpointId: z.string().nullable(),
    checkpointCount: z.number().int().nonnegative(),
  }),
  checkpointedTokens: z.number().int().nonnegative(),
});

/**
 * Trigger type for auto-checkpoints.
 */
export type AutoCheckpointTrigger =
  | "interval"
  | "message_count"
  | "token_threshold"
  | "manual";

/**
 * State tracked by the auto-checkpoint service.
 */
interface AutoCheckpointState {
  messageCount: number;
  totalTokens: number;
  lastCheckpointAt: Date | null;
  lastCheckpointId: string | null;
  checkpointCount: number;
}

/**
 * Result of an auto-checkpoint operation.
 */
export interface AutoCheckpointResult {
  created: boolean;
  checkpointId?: string;
  trigger?: AutoCheckpointTrigger;
  reason?: string;
  compressionStats?: CompressionStats;
  /** The checkpoint exists, but its scheduler bookkeeping needs persistence. */
  warning?: string;
}

// ============================================================================
// Auto-Checkpoint Service
// ============================================================================

/**
 * Service for managing automatic checkpoints for an agent.
 */
export class AutoCheckpointService {
  private readonly agentId: string;
  private config: AutoCheckpointConfig;
  private state: AutoCheckpointState;
  private intervalTimer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private generation = 0;
  private checkpointedTokens = 0;
  private usageEpoch = 0;
  /** All trigger sources share one capture, including manual requests. */
  private inFlight: Promise<AutoCheckpointResult> | null = null;
  private thresholdTimer: ReturnType<typeof setTimeout> | null = null;
  private stateProvider:
    | (() => Promise<{
        conversationHistory: unknown[];
        toolState: Record<string, unknown>;
        tokenUsage: {
          promptTokens: number;
          completionTokens: number;
          totalTokens: number;
        };
        contextPack?: unknown;
      }>)
    | null = null;

  constructor(agentId: string, config: Partial<AutoCheckpointConfig> = {}) {
    this.agentId = agentId;
    const savedValue = kvGet<unknown>(POLICY_NAMESPACE, agentId, REQUIRED);
    const saved =
      savedValue === undefined
        ? undefined
        : StoredPolicySchema.parse(savedValue);
    this.config = AutoCheckpointConfigSchema.parse({
      ...DEFAULT_AUTO_CHECKPOINT_CONFIG,
      ...saved?.config,
      ...config,
    });
    this.state = {
      messageCount: 0,
      totalTokens: 0,
      lastCheckpointAt: null,
      lastCheckpointId: null,
      checkpointCount: 0,
    };
    if (saved) {
      this.state = {
        ...saved.state,
        lastCheckpointAt: saved.state.lastCheckpointAt
          ? new Date(saved.state.lastCheckpointAt)
          : null,
      };
      this.checkpointedTokens = saved.checkpointedTokens;
    }
    this.persist();
  }

  private persist(config = this.config): void {
    kvSet(
      POLICY_NAMESPACE,
      this.agentId,
      {
        version: 1,
        config,
        state: {
          ...this.state,
          lastCheckpointAt: this.state.lastCheckpointAt?.toISOString() ?? null,
        },
        checkpointedTokens: this.checkpointedTokens,
      },
      REQUIRED,
    );
  }

  configure(config: Partial<AutoCheckpointConfig>): void {
    const next = AutoCheckpointConfigSchema.parse({
      ...this.config,
      ...config,
    });
    // A rejected policy update must leave the previous scheduler running.
    // No await separates this durable write from activating the new policy.
    this.persist(next);
    const wasRunning = this.running;
    this.stop();
    this.config = next;
    if (wasRunning) this.start();
  }

  isActive(): boolean {
    return this.running && this.config.enabled;
  }

  async settle(): Promise<void> {
    await this.inFlight;
  }

  /**
   * Set the state provider function.
   * This function is called to get the current agent state when creating a checkpoint.
   */
  setStateProvider(provider: typeof this.stateProvider): void {
    this.stateProvider = provider;
  }

  /**
   * Start the auto-checkpoint service.
   */
  start(): void {
    if (this.running || !this.config.enabled) {
      return;
    }
    this.running = true;

    const log = getLogger();
    log.info(
      {
        agentId: this.agentId,
        config: this.config,
      },
      `[AUTO-CHECKPOINT] Started for agent ${this.agentId}`,
    );

    // Start interval timer if configured
    if (this.config.intervalMinutes > 0) {
      const intervalMs = this.config.intervalMinutes * 60 * 1000;
      this.intervalTimer = setInterval(() => {
        void this.tryCheckpoint("interval");
      }, intervalMs);

      // Ensure the interval doesn't prevent process exit
      if (this.intervalTimer.unref) {
        this.intervalTimer.unref();
      }
    }
    this.scheduleThresholdCheck();
  }

  /**
   * Stop the auto-checkpoint service.
   */
  stop(): void {
    this.running = false;
    this.generation++;
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
    if (this.thresholdTimer) clearTimeout(this.thresholdTimer);
    this.thresholdTimer = null;

    const log = getLogger();
    log.info(
      {
        agentId: this.agentId,
        checkpointCount: this.state.checkpointCount,
      },
      `[AUTO-CHECKPOINT] Stopped for agent ${this.agentId}`,
    );
  }

  /**
   * Track a new message and check if checkpoint is needed.
   */
  async onMessage(): Promise<AutoCheckpointResult> {
    if (!this.isActive())
      return {
        created: false,
        reason: "Auto-checkpointing is stopped or disabled",
      };
    this.state.messageCount++;
    this.persist();

    if (
      this.config.messageCountThreshold > 0 &&
      this.state.messageCount >= this.config.messageCountThreshold
    ) {
      return await this.tryCheckpoint("message_count");
    }

    return { created: false };
  }

  /**
   * Track token usage and check if checkpoint is needed.
   */
  async onTokenUsage(usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  }): Promise<AutoCheckpointResult> {
    if (!Number.isSafeInteger(usage.totalTokens) || usage.totalTokens < 0)
      throw new Error("Token usage must be a nonnegative safe integer");
    // A restored provider transcript can reset its cumulative counter. Start
    // the next interval from that observed counter, without counting old work.
    if (usage.totalTokens < this.state.totalTokens) {
      this.usageEpoch++;
      this.checkpointedTokens = usage.totalTokens;
    }
    this.state.totalTokens = usage.totalTokens;
    if (!this.config.enabled) this.checkpointedTokens = usage.totalTokens;
    this.persist();
    if (!this.isActive())
      return {
        created: false,
        reason: "Auto-checkpointing is stopped or disabled",
      };

    if (
      this.config.tokenThreshold > 0 &&
      this.state.totalTokens - this.checkpointedTokens >=
        this.config.tokenThreshold
    ) {
      return await this.tryCheckpoint("token_threshold");
    }

    return { created: false };
  }

  /**
   * Force a checkpoint (manual trigger).
   */
  async forceCheckpoint(): Promise<AutoCheckpointResult> {
    return await this.tryCheckpoint("manual", true);
  }

  /**
   * Get current state for diagnostics.
   */
  getState(): Readonly<AutoCheckpointState> {
    return { ...this.state };
  }

  /**
   * Get configuration.
   */
  getConfig(): Readonly<AutoCheckpointConfig> {
    return { ...this.config };
  }

  private pendingTrigger(): AutoCheckpointTrigger | undefined {
    if (
      this.config.tokenThreshold > 0 &&
      this.state.totalTokens - this.checkpointedTokens >=
        this.config.tokenThreshold
    )
      return "token_threshold";
    if (
      this.config.messageCountThreshold > 0 &&
      this.state.messageCount >= this.config.messageCountThreshold
    )
      return "message_count";
    return undefined;
  }

  /** A threshold reached during cooldown must not need another user prompt. */
  private scheduleThresholdCheck(): void {
    if (this.thresholdTimer || !this.isActive() || !this.pendingTrigger())
      return;
    const elapsed = this.state.lastCheckpointAt
      ? Date.now() - this.state.lastCheckpointAt.getTime()
      : Infinity;
    const delay = Math.max(25, this.config.cooldownSeconds * 1000 - elapsed);
    this.thresholdTimer = setTimeout(() => {
      this.thresholdTimer = null;
      const trigger = this.pendingTrigger();
      if (trigger && this.isActive()) void this.tryCheckpoint(trigger);
    }, delay);
    this.thresholdTimer.unref();
  }

  /**
   * Try to create a checkpoint if cooldown allows.
   */
  private tryCheckpoint(
    trigger: AutoCheckpointTrigger,
    force = false,
  ): Promise<AutoCheckpointResult> {
    if (this.inFlight) return this.inFlight;
    if (!force && !this.isActive())
      return Promise.resolve({
        created: false,
        reason: "Auto-checkpointing is stopped or disabled",
      });
    const work = this.capture(trigger, force);
    this.inFlight = work;
    const settled = () => {
      if (this.inFlight === work) this.inFlight = null;
    };
    void work.then(settled, settled);
    return work;
  }

  private async capture(
    trigger: AutoCheckpointTrigger,
    force: boolean,
  ): Promise<AutoCheckpointResult> {
    const log = getLogger();
    const generation = this.generation;
    const usageEpoch = this.usageEpoch;

    // Check cooldown (unless forced)
    if (!force && this.state.lastCheckpointAt) {
      const elapsed = Date.now() - this.state.lastCheckpointAt.getTime();
      const cooldownMs = this.config.cooldownSeconds * 1000;
      if (elapsed < cooldownMs) {
        this.scheduleThresholdCheck();
        const remaining = Math.ceil((cooldownMs - elapsed) / 1000);
        log.debug(
          {
            agentId: this.agentId,
            trigger,
            cooldownRemaining: remaining,
          },
          `[AUTO-CHECKPOINT] Skipped - cooldown active (${remaining}s remaining)`,
        );
        return {
          created: false,
          reason: `Cooldown active (${remaining}s remaining)`,
        };
      }
    }

    // Check if state provider is set
    if (!this.stateProvider) {
      log.warn(
        { agentId: this.agentId, trigger },
        "[AUTO-CHECKPOINT] No state provider set - cannot create checkpoint",
      );
      return {
        created: false,
        reason: "No state provider configured",
      };
    }

    try {
      const capturedMessages = this.state.messageCount;
      // Get current state
      const currentState = await this.stateProvider();
      if (generation !== this.generation || usageEpoch !== this.usageEpoch)
        return {
          created: false,
          reason:
            "Checkpoint configuration or lifecycle changed during capture",
        };

      // Build checkpoint options
      const options: CreateCheckpointOptions = {
        description: `${this.config.descriptionPrefix}: ${trigger}`,
        tags: ["auto", trigger],
        compress: this.config.compressAutoCheckpoints,
        delta: true,
      };

      // Create checkpoint
      const metadata = await createCheckpoint(
        this.agentId,
        currentState,
        options,
      );

      // Update state
      this.state.lastCheckpointAt = new Date();
      this.state.lastCheckpointId = metadata.id;
      this.state.checkpointCount++;
      // Every checkpoint covers the work in its snapshot, regardless of which
      // trigger won. Preserve messages/usage arriving while capture yielded.
      this.state.messageCount = Math.max(
        0,
        this.state.messageCount - capturedMessages,
      );
      if (usageEpoch === this.usageEpoch) {
        this.checkpointedTokens = this.config.enabled
          ? currentState.tokenUsage.totalTokens
          : Math.max(
              this.state.totalTokens,
              currentState.tokenUsage.totalTokens,
            );
        this.state.totalTokens = Math.max(
          this.state.totalTokens,
          this.checkpointedTokens,
        );
      }
      let warning: string | undefined;
      try {
        this.persist();
      } catch (error) {
        // Checkpoint creation has already committed. Never invite a duplicate
        // retry by reporting that this durable checkpoint does not exist.
        warning =
          "Checkpoint created, but automatic checkpoint progress could not be persisted";
        log.error(
          { error, agentId: this.agentId, checkpointId: metadata.id },
          warning,
        );
      }
      this.scheduleThresholdCheck();

      log.info(
        {
          agentId: this.agentId,
          checkpointId: metadata.id,
          trigger,
          checkpointCount: this.state.checkpointCount,
          compressionStats: metadata.compressionStats,
        },
        `[AUTO-CHECKPOINT] Created checkpoint ${metadata.id} (trigger: ${trigger})`,
      );

      // Build result conditionally (for exactOptionalPropertyTypes)
      const result: AutoCheckpointResult = {
        created: true,
        checkpointId: metadata.id,
        trigger,
      };
      if (metadata.compressionStats !== undefined)
        result.compressionStats = metadata.compressionStats;
      if (warning !== undefined) result.warning = warning;
      return result;
    } catch (error) {
      log.error(
        { error, agentId: this.agentId, trigger },
        "[AUTO-CHECKPOINT] Failed to create checkpoint",
      );
      return {
        created: false,
        reason: error instanceof Error ? error.message : "Unknown error",
      };
    }
  }
}

// ============================================================================
// Service Registry
// ============================================================================

/**
 * Registry of active auto-checkpoint services by agent ID.
 */
const autoCheckpointServices = new Map<string, AutoCheckpointService>();

/**
 * Get or create an auto-checkpoint service for an agent.
 */
export function getAutoCheckpointService(
  agentId: string,
  config?: Partial<AutoCheckpointConfig>,
): AutoCheckpointService {
  let service = autoCheckpointServices.get(agentId);
  if (!service) {
    service = new AutoCheckpointService(agentId, config);
    autoCheckpointServices.set(agentId, service);
  } else if (config !== undefined) {
    service.configure(config);
  }
  return service;
}

/**
 * Remove an auto-checkpoint service for an agent.
 */
export function removeAutoCheckpointService(agentId: string): void {
  const service = autoCheckpointServices.get(agentId);
  if (service) {
    service.stop();
    autoCheckpointServices.delete(agentId);
  }
}

/**
 * Get all active auto-checkpoint services.
 */
export function getAllAutoCheckpointServices(): ReadonlyMap<
  string,
  AutoCheckpointService
> {
  return autoCheckpointServices;
}
