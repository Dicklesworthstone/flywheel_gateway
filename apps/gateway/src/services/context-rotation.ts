/**
 * Context Rotation Service
 *
 * Manages context window health and implements rotation strategies
 * when context fills up. Prevents agents from running out of context
 * and losing state.
 */

import type {
  Agent,
  AgentConfig,
  AgentDriverType,
  TokenUsage,
} from "@flywheel/agent-drivers";
import { getCorrelationId, getLogger } from "../middleware/correlation";
import type { AgentRecoveryPhase } from "./agent";
import { createCheckpoint, restoreCheckpoint } from "./checkpoint";
import {
  type ContextAutomationPolicyUpdate,
  getContextAutomationPolicy,
  updateContextAutomationPolicy,
} from "./context-automation.service";

// ============================================================================
// Types
// ============================================================================

/**
 * Context health levels based on token usage percentage.
 */
export type ContextHealthLevel =
  | "healthy"
  | "warning"
  | "critical"
  | "emergency";

/**
 * Rotation strategies for handling context window limits.
 */
export type RotationStrategy =
  | "summarize_and_continue" // Summarize history, continue same agent
  | "fresh_start" // New agent with context pack
  | "checkpoint_and_restart" // Checkpoint, terminate, new agent
  | "graceful_handoff"; // New agent picks up from summary

/**
 * Threshold configuration for context health levels.
 */
export interface RotationThresholds {
  warning: number; // Default 75%
  critical: number; // Default 85%
  emergency: number; // Default 95%
}

/**
 * Configuration for context rotation.
 */
export interface RotationConfig {
  /** Strategy to use for rotation */
  strategy: RotationStrategy;
  /** Threshold percentages for health levels */
  thresholds: RotationThresholds;
  /** Whether to auto-rotate on emergency */
  autoRotate: boolean;
  /** Custom summarization prompt */
  summarizationPrompt?: string;
}

/**
 * Partial configuration for updating rotation settings.
 * Allows partial thresholds unlike Partial<RotationConfig>.
 */
export interface RotationConfigUpdate {
  strategy?: RotationStrategy;
  thresholds?: Partial<RotationThresholds>;
  autoRotate?: boolean;
  summarizationPrompt?: string;
}

/**
 * Result of a rotation operation.
 */
export interface RotationResult {
  success: boolean;
  strategy: RotationStrategy;
  /** ID of new agent (if applicable) */
  newAgentId: string | undefined;
  /** ID of checkpoint created (if applicable) */
  checkpointId: string | undefined;
  /** Summary of context (if summarize strategy) */
  summary: string | undefined;
  /** Error message if failed */
  error: string | undefined;
  /** Last completed cutover phase; a reserved replacement may not be live. */
  phase?: AgentRecoveryPhase | undefined;
  /** The source was explicitly paused, so its replacement remains paused. */
  paused?: boolean | undefined;
}

/**
 * Context health status for an agent.
 */
export interface ContextHealthStatus {
  agentId: string;
  level: ContextHealthLevel | "unknown";
  /** Lifetime consumed tokens, retained for accounting consumers. */
  tokenUsage: TokenUsage;
  currentTokens: number | null;
  usagePercent: number | null;
  usageKnown: boolean;
  tokenEstimate: boolean;
  maxTokens: number;
  suggestion: string;
}

/**
 * Handler callbacks for rotation operations.
 */
export type RotationHandlers = {
  spawnAgent?: (
    config: Pick<
      AgentConfig,
      | "workingDirectory"
      | "workspaceId"
      | "provider"
      | "model"
      | "systemPrompt"
      | "maxTokens"
    > & {
      driver: AgentDriverType;
      conversationHistory?: unknown[];
      toolState?: Record<string, unknown>;
    },
  ) => Promise<{ agentId: string }>;
  /** Verify the replacement is live before retiring the source. */
  validateReplacement?: (agentId: string) => Promise<void>;
  terminateAgent?: (agentId: string) => Promise<void>;
  sendMessage?: (
    agentId: string,
    type: "user" | "system",
    message: string,
  ) => Promise<void>;
  getConversationHistory?: (agentId: string) => Promise<unknown[]>;
  getToolState?: (agentId: string) => Promise<Record<string, unknown>>;
};

// ============================================================================
// Default Configuration
// ============================================================================

const DEFAULT_THRESHOLDS: RotationThresholds = {
  warning: 75,
  critical: 85,
  emergency: 95,
};

const DEFAULT_MAX_TOKENS = 100000;

/** A source agent may have only one replacement in flight. */
const activeRotations = new Set<string>();

// ============================================================================
// Configuration
// ============================================================================

/**
 * Update the same durable policy used by automatic context maintenance.
 */
export function setRotationConfig(
  agentId: string,
  config: RotationConfigUpdate,
): void {
  const patch: ContextAutomationPolicyUpdate = {
    ...(config.autoRotate !== undefined && { enabled: config.autoRotate }),
    ...(config.strategy !== undefined && { strategy: config.strategy }),
    ...(config.summarizationPrompt !== undefined && {
      summarizationPrompt: config.summarizationPrompt,
    }),
    ...(config.thresholds !== undefined && {
      thresholds: {
        ...(config.thresholds.warning !== undefined && {
          warning: config.thresholds.warning,
        }),
        ...(config.thresholds.critical !== undefined && {
          critical: config.thresholds.critical,
        }),
        ...(config.thresholds.emergency !== undefined && {
          emergency: config.thresholds.emergency,
        }),
      },
    }),
  };
  if (Object.keys(patch).length > 0) {
    updateContextAutomationPolicy(agentId, patch);
  }
}

/**
 * Read a compatibility view of the durable policy. Automation defaults off.
 */
export function getRotationConfig(agentId: string): RotationConfig {
  const policy = getContextAutomationPolicy(agentId);
  return {
    strategy: policy.strategy,
    thresholds: { ...policy.thresholds },
    autoRotate: policy.enabled,
    ...(policy.summarizationPrompt !== undefined && {
      summarizationPrompt: policy.summarizationPrompt,
    }),
  };
}

// ============================================================================
// Context Health Monitoring
// ============================================================================

/**
 * Calculate context health level from token usage.
 */
export function calculateHealthLevel(
  tokenUsage: TokenUsage,
  maxTokens: number,
  thresholds = DEFAULT_THRESHOLDS,
): ContextHealthLevel {
  const safeMaxTokens =
    Number.isFinite(maxTokens) && maxTokens > 0
      ? maxTokens
      : DEFAULT_MAX_TOKENS;
  const usagePercent = (tokenUsage.totalTokens / safeMaxTokens) * 100;

  if (usagePercent >= thresholds.emergency) {
    return "emergency";
  } else if (usagePercent >= thresholds.critical) {
    return "critical";
  } else if (usagePercent >= thresholds.warning) {
    return "warning";
  }
  return "healthy";
}

/**
 * Get context health status for an agent.
 */
export function getContextHealth(agent: Agent): ContextHealthStatus {
  const configuredMaxTokens = agent.config.maxTokens ?? DEFAULT_MAX_TOKENS;
  const maxTokens =
    Number.isFinite(configuredMaxTokens) && configuredMaxTokens > 0
      ? configuredMaxTokens
      : DEFAULT_MAX_TOKENS;
  if (maxTokens !== configuredMaxTokens) {
    const log = getLogger();
    log.warn(
      { agentId: agent.id, maxTokens: configuredMaxTokens },
      "Invalid maxTokens; using default",
    );
  }
  const usage = agent.contextUsage;
  if (!usage || !Number.isSafeInteger(usage.tokens) || usage.tokens < 0) {
    return {
      agentId: agent.id,
      level: "unknown",
      tokenUsage: { ...agent.tokenUsage },
      currentTokens: null,
      usagePercent: null,
      usageKnown: false,
      tokenEstimate: false,
      maxTokens,
      suggestion:
        "Active context usage is unavailable for this driver. Automatic rotation is disabled.",
    };
  }

  const config = getRotationConfig(agent.id);
  const level = calculateHealthLevel(
    {
      promptTokens: usage.tokens,
      completionTokens: 0,
      totalTokens: usage.tokens,
    },
    maxTokens,
    config.thresholds,
  );
  const usagePercent = (usage.tokens / maxTokens) * 100;

  let suggestion: string;
  switch (level) {
    case "emergency":
      suggestion = "Immediate rotation required. Context at capacity.";
      break;
    case "critical":
      suggestion = "Consider rotating soon. Context nearing limit.";
      break;
    case "warning":
      suggestion = "Context usage elevated. Monitor closely.";
      break;
    default:
      suggestion = "Context usage healthy.";
  }

  return {
    agentId: agent.id,
    level,
    tokenUsage: { ...agent.tokenUsage },
    currentTokens: usage.tokens,
    usagePercent,
    usageKnown: true,
    tokenEstimate: usage.estimated,
    maxTokens,
    suggestion,
  };
}

/**
 * Check if rotation is needed based on context health.
 */
export function needsRotation(agent: Agent): boolean {
  const config = getRotationConfig(agent.id);
  const health = getContextHealth(agent);

  if (config.autoRotate && health.usageKnown && health.level === "emergency") {
    return true;
  }

  return false;
}

// ============================================================================
// Rotation Strategies
// ============================================================================

/**
 * Execute context rotation for an agent.
 *
 * @param agent - The agent to rotate
 * @param strategy - Override strategy (uses agent config if not specified)
 * @param handlers - Callbacks for agent operations
 * @returns Rotation result
 */
export async function executeRotation(
  agent: Agent,
  strategy?: RotationStrategy,
  handlers?: RotationHandlers,
): Promise<RotationResult> {
  const log = getLogger();
  const correlationId = getCorrelationId();
  const config = getRotationConfig(agent.id);
  const rotationStrategy = strategy || config.strategy;
  const result: RotationResult = {
    success: false,
    strategy: rotationStrategy,
    newAgentId: undefined,
    checkpointId: undefined,
    summary: undefined,
    error: undefined,
  };

  if (activeRotations.has(agent.id)) {
    return {
      ...result,
      error: "A rotation is already in progress for this agent",
    };
  }

  activeRotations.add(agent.id);

  log.info(
    {
      type: "rotation",
      agentId: agent.id,
      strategy: rotationStrategy,
      tokenUsage: agent.tokenUsage.totalTokens,
      correlationId,
    },
    `[ROTATION] Starting ${rotationStrategy} rotation for agent ${agent.id}`,
  );

  try {
    if (
      rotationStrategy !== "fresh_start" &&
      rotationStrategy !== "checkpoint_and_restart"
    ) {
      throw new Error(
        `Rotation strategy ${rotationStrategy} requires context summarization and replacement, which are not supported`,
      );
    }
    if (
      !handlers?.spawnAgent ||
      !handlers.terminateAgent ||
      !handlers.getConversationHistory ||
      !handlers.getToolState
    ) {
      throw new Error(
        "Rotation requires live spawn, terminate, conversation history, and tool state handlers",
      );
    }

    if (!["idle", "waiting_input"].includes(agent.activityState)) {
      throw new Error(
        "Agent must be idle before rotating to preserve in-flight work",
      );
    }

    // Capture and persist a complete, recoverable source state before any
    // lifecycle changes. A failed checkpoint must leave the source untouched.
    const conversationHistory = await handlers.getConversationHistory(agent.id);
    const toolState = await handlers.getToolState(agent.id);
    const checkpoint = await createCheckpoint(
      agent.id,
      { conversationHistory, toolState, tokenUsage: agent.tokenUsage },
      {
        description: "Pre-rotation checkpoint",
        tags: ["rotation", rotationStrategy],
      },
    );
    result.checkpointId = checkpoint.id;

    // Verify the persisted checkpoint before entrusting state to a new agent.
    const restored = await restoreCheckpoint(checkpoint.id, { verify: true });
    const replacement = await handlers.spawnAgent({
      workingDirectory: agent.config.workingDirectory,
      ...(agent.config.workspaceId !== undefined && {
        workspaceId: agent.config.workspaceId,
      }),
      provider: agent.config.provider,
      model: agent.config.model,
      driver: agent.driverType,
      ...(agent.config.systemPrompt !== undefined && {
        systemPrompt: agent.config.systemPrompt,
      }),
      ...(agent.config.maxTokens !== undefined && {
        maxTokens: agent.config.maxTokens,
      }),
      ...(rotationStrategy === "checkpoint_and_restart" && {
        conversationHistory: restored.conversationHistory,
        toolState: restored.toolState,
      }),
    });

    if (!replacement.agentId || replacement.agentId === agent.id) {
      throw new Error("Rotation did not create a distinct replacement agent");
    }
    result.newAgentId = replacement.agentId;
    await handlers.validateReplacement?.(replacement.agentId);

    // The handler resolves only after the replacement is ready. Never retire
    // the source when checkpoint restoration or replacement startup failed.
    await handlers.terminateAgent(agent.id);
    result.success = true;
    log.info(
      {
        oldAgentId: agent.id,
        newAgentId: result.newAgentId,
        checkpointId: result.checkpointId,
      },
      "[ROTATION] Agent rotation completed",
    );
    return result;
  } catch (error) {
    log.error(
      { error, agentId: agent.id, strategy: rotationStrategy },
      "[ROTATION] Failed to rotate agent",
    );
    // Keep real resource IDs available for recovery if retiring the source
    // failed after the replacement was created.
    return { ...result, error: String(error) };
  } finally {
    activeRotations.delete(agent.id);
  }
}
