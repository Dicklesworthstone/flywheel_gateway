/**
 * Context Routes - REST API endpoints for context pack building and health monitoring.
 */

import { isDeepStrictEqual } from "node:util";
import { Hono, type Context as HonoContext } from "hono";
import { z } from "zod";
import { type AuthContext, requireAdminMiddleware } from "../middleware/auth";
import { getLogger } from "../middleware/correlation";
import {
  AgentError,
  captureAgentCheckpointState,
  compactAgentContext,
  getAgentContextPackBinding,
  getAgentContextRotationBlocker,
  getManagedAgent,
  spawnAgent,
  terminateAgent,
  withAgentContextMutation,
} from "../services/agent";
import {
  buildContextPack,
  ContextPackError,
  getSavedContextPack,
  listSavedContextPacks,
  saveContextPack,
} from "../services/context.service";
import {
  acknowledgeContextAutomationAttempt,
  ContextAutomationError,
  ContextAutomationPolicyUpdateSchema,
  getContextAutomationStatus,
  listContextAutomationAttempts,
  listContextAutomationSamples,
  updateContextAutomationPolicy,
} from "../services/context-automation.service";
import { createStrategy } from "../services/context-budget.service";
import {
  executeRotation,
  getContextHealth,
  getRotationConfig,
  needsRotation,
  type RotationStrategy,
  setRotationConfig,
} from "../services/context-rotation";
import type {
  ContextPack,
  ContextPackBinding,
  ContextPackRequest,
} from "../types/context.types";
import {
  sendCreated,
  sendError,
  sendInternalError,
  sendList,
  sendNotFound,
  sendResource,
  sendValidationError,
} from "../utils/response";
import { transformZodError } from "../utils/validation";

const context = new Hono<{ Variables: { auth?: AuthContext } }>();
context.use("*", requireAdminMiddleware());

// ============================================================================
// Utilities
// ============================================================================

/**
 * Remove undefined values from an object (for exactOptionalPropertyTypes compatibility).
 */
function removeUndefined<T extends object>(obj: T): T {
  return Object.fromEntries(
    Object.entries(obj).filter(([, v]) => v !== undefined),
  ) as T;
}

// ============================================================================
// Validation Schemas
// ============================================================================

const BudgetStrategySchema = z.object({
  fixed: z
    .object({
      system: z.number().int().min(0).max(500000).optional(),
      reserved: z.number().int().min(0).max(500000).optional(),
    })
    .optional(),
  proportional: z
    .object({
      triage: z.number().min(0).max(1).optional(),
      memory: z.number().min(0).max(1).optional(),
      search: z.number().min(0).max(1).optional(),
      history: z.number().min(0).max(1).optional(),
    })
    .optional(),
  minimums: z
    .object({
      triage: z.number().int().min(0).max(500000).optional(),
      memory: z.number().int().min(0).max(500000).optional(),
      search: z.number().int().min(0).max(500000).optional(),
      history: z.number().int().min(0).max(500000).optional(),
    })
    .optional(),
  priority: z
    .array(z.enum(["triage", "memory", "search", "history"]))
    .length(4)
    .optional(),
});

const ContextBuildRequestSchema = z
  .object({
    maxTokens: z.number().int().min(1000).max(500000).optional(),
    strategy: BudgetStrategySchema.optional(),
    taskContext: z.string().max(50000).optional(),
    searchQuery: z.string().max(10000).optional(),
    model: z.string().optional(),
    triageOptions: z
      .object({
        maxBeads: z.number().int().min(1).max(100).optional(),
        minScore: z.number().min(0).max(1).optional(),
      })
      .optional(),
    searchOptions: z
      .object({
        maxResults: z.number().int().min(1).max(50).optional(),
        minScore: z.number().min(0).max(1).optional(),
      })
      .optional(),
    historyOptions: z
      .object({
        maxEntries: z.number().int().min(1).max(100).optional(),
        maxAgeMs: z.number().min(0).optional(),
        includeSystem: z.boolean().optional(),
      })
      .optional(),
  })
  .strict();

/** Build and finish under one owner lease, including the durable write. */
async function buildManagedContextPack<T>(
  sessionId: string,
  validated: z.infer<typeof ContextBuildRequestSchema>,
  finish: (pack: ContextPack, binding: ContextPackBinding) => T,
): Promise<T> {
  if (validated.strategy) {
    try {
      createStrategy(
        validated.strategy as NonNullable<ContextPackRequest["strategy"]>,
      );
    } catch (error) {
      throw new ContextPackError(
        "INVALID_CONTEXT_BUDGET",
        error instanceof Error ? error.message : "Invalid budget strategy",
        400,
      );
    }
  }
  return withAgentContextMutation(
    sessionId,
    async (assertCurrent) => {
      const binding = await getAgentContextPackBinding(sessionId);
      assertCurrent();
      if (validated.model !== undefined && validated.model !== binding.model) {
        throw new ContextPackError(
          "CONTEXT_PACK_MODEL_MISMATCH",
          "Context packs use the managed agent's current model",
          400,
        );
      }
      const available = binding.maxTokens - (binding.contextTokens ?? 0);
      if (available < 1000) {
        throw new ContextPackError(
          "CONTEXT_PACK_TOO_LARGE",
          "This agent has too little context space left; compact it before building a pack",
        );
      }
      const request = {
        ...removeUndefined(validated),
        sessionId,
        model: binding.model,
        workingDirectory: binding.workingDirectory,
        maxTokens: Math.min(
          validated.maxTokens ?? binding.maxTokens,
          available,
        ),
      } as ContextPackRequest;
      const pack = await buildContextPack(request);
      assertCurrent();
      const current = await getAgentContextPackBinding(sessionId);
      assertCurrent();
      if (!isDeepStrictEqual(binding, current)) {
        throw new ContextPackError(
          "CONTEXT_PACK_STALE",
          "The agent changed while sources were being retrieved; build the pack again",
        );
      }
      return finish(pack, binding);
    },
    { respectPause: true },
  );
}

// ============================================================================
// Error Handler
// ============================================================================

function handleContextError(error: unknown, c: HonoContext) {
  const log = getLogger();

  if (error instanceof z.ZodError) {
    return sendValidationError(c, transformZodError(error));
  }

  if (error instanceof SyntaxError) {
    return sendError(c, "INVALID_REQUEST", "Invalid JSON in request body", 400);
  }

  if (error instanceof ContextAutomationError) {
    return sendError(c, error.code, error.message, error.status);
  }

  if (error instanceof ContextPackError) {
    return sendError(c, error.code, error.message, error.status);
  }

  if (error instanceof AgentError) {
    if (error.code === "AGENT_NOT_FOUND") {
      return sendNotFound(c, "agent", c.req.param("sessionId"));
    }
    return sendError(c, error.code, error.message, 409);
  }

  log.error({ error }, "Unexpected error in context route");
  return sendInternalError(c);
}

// ============================================================================
// Routes
// ============================================================================

/**
 * POST /sessions/:sessionId/context/build - Build a context pack
 */
context.post("/:sessionId/context/build", async (c) => {
  try {
    const sessionId = c.req.param("sessionId");
    const body = await c.req.json();
    const validated = ContextBuildRequestSchema.parse(body);

    const pack = await buildManagedContextPack(
      sessionId,
      validated,
      saveContextPack,
    );
    const location = `/sessions/${sessionId}/context/packs/${pack.id}`;
    c.header("Location", location);

    return sendCreated(c, "context_pack", pack, location);
  } catch (error) {
    return handleContextError(error, c);
  }
});

/**
 * POST /sessions/:sessionId/context/preview - Preview context pack (dry run)
 */
context.post("/:sessionId/context/preview", async (c) => {
  try {
    const sessionId = c.req.param("sessionId");
    const body = await c.req.json();
    const validated = ContextBuildRequestSchema.parse(body);

    const preview = await buildManagedContextPack(
      sessionId,
      validated,
      (pack) => ({
        estimatedTokens: pack.budget.used,
        breakdown: pack.budget.breakdown,
        warnings: Object.entries(pack.metadata.sources)
          .filter(
            ([, source]) =>
              source.status === "unavailable" || source.status === "error",
          )
          .map(
            ([name, source]) => `${name}: ${source.message ?? source.status}`,
          ),
        sectionsAvailable: Object.fromEntries(
          Object.entries(pack.metadata.sources).map(([name, source]) => [
            name,
            source.status === "available" || source.status === "empty",
          ]),
        ),
        sources: pack.metadata.sources,
      }),
    );

    return sendResource(c, "context_preview", {
      sessionId,
      preview,
    });
  } catch (error) {
    return handleContextError(error, c);
  }
});

/**
 * POST /sessions/:sessionId/context/render - Build and render to prompt
 */
context.post("/:sessionId/context/render", async (c) => {
  try {
    const sessionId = c.req.param("sessionId");
    const body = await c.req.json();
    const validated = ContextBuildRequestSchema.parse(body);

    const pack = await buildManagedContextPack(
      sessionId,
      validated,
      saveContextPack,
    );

    return sendResource(c, "context_render", {
      packId: pack.id,
      rendered: pack.rendered,
      tokensUsed: pack.budget.used,
      tokensRemaining: pack.budget.remaining,
      buildTimeMs: pack.metadata.buildTimeMs,
      digest: pack.digest,
      binding: pack.binding,
      expiresAt: pack.expiresAt,
    });
  } catch (error) {
    return handleContextError(error, c);
  }
});

/** Saved packs remain reviewable after a session ends or the Gateway restarts. */
context.get("/:sessionId/context/packs", (c) => {
  try {
    return sendList(c, listSavedContextPacks(c.req.param("sessionId")));
  } catch (error) {
    return handleContextError(error, c);
  }
});

context.get("/:sessionId/context/packs/:packId", (c) => {
  try {
    const pack = getSavedContextPack(
      c.req.param("sessionId"),
      c.req.param("packId"),
    );
    return pack
      ? sendResource(c, "context_pack", pack)
      : sendNotFound(c, "context_pack", c.req.param("packId"));
  } catch (error) {
    return handleContextError(error, c);
  }
});

// ============================================================================
// Health Monitoring Routes
// ============================================================================

const CompactRequestSchema = z
  .object({
    strategy: z.enum(["summarize", "prune", "both"]).optional(),
    targetReduction: z.number().min(0).max(1).optional(),
  })
  .strict();

const RotateRequestSchema = z
  .object({
    reason: z.string().min(1).max(1000).optional(),
    strategy: z
      .enum([
        "summarize_and_continue",
        "fresh_start",
        "checkpoint_and_restart",
        "graceful_handoff",
      ])
      .optional(),
  })
  .strict();

/** Rotate an actual managed agent, preserving its effective driver and config. */
async function rotateManagedAgent(
  sessionId: string,
  strategy?: RotationStrategy,
) {
  return withAgentContextMutation(sessionId, async (assertCurrent) => {
    const assertNoConsumer = () => {
      const blocker = getAgentContextRotationBlocker(sessionId);
      if (blocker) {
        throw new AgentError(
          "CONTEXT_ROTATION_IN_USE",
          `Context rotation waits for the active consumer: ${blocker}`,
        );
      }
    };
    const agent = await getManagedAgent(sessionId);
    assertCurrent();
    assertNoConsumer();
    const selectedStrategy = strategy ?? getRotationConfig(sessionId).strategy;

    // Only the SDK driver currently imports conversation history at spawn.
    // Other drivers must not claim a restored session while discarding its state.
    if (
      selectedStrategy === "checkpoint_and_restart" &&
      agent.driverType !== "sdk"
    ) {
      throw new AgentError(
        "ROTATION_UNSUPPORTED",
        `Driver ${agent.driverType} does not support restoring conversation history into a replacement agent`,
      );
    }

    let snapshot: ReturnType<typeof captureAgentCheckpointState> | undefined;
    const capture = () => {
      snapshot ??= captureAgentCheckpointState(sessionId, {
        requireDriverCheckpoint: selectedStrategy === "checkpoint_and_restart",
      }).then((captured) => {
        assertCurrent();
        return captured;
      });
      return snapshot;
    };

    return executeRotation(agent, selectedStrategy, {
      spawnAgent,
      validateReplacement: async (newAgentId) => {
        const replacement = await getManagedAgent(newAgentId);
        assertCurrent();
        if (
          replacement.driverType !== agent.driverType ||
          replacement.config.provider !== agent.config.provider ||
          ["error", "stalled"].includes(replacement.activityState)
        ) {
          throw new Error(
            "Replacement agent is not ready on the source agent's driver and provider",
          );
        }
      },
      terminateAgent: async (agentId) => {
        assertCurrent();
        const current = await getManagedAgent(agentId);
        assertCurrent();
        if (
          !["idle", "waiting_input"].includes(current.activityState) ||
          current.lastActivityAt.getTime() !== agent.lastActivityAt.getTime()
        ) {
          throw new Error(
            "Source agent changed during rotation; both agents were preserved",
          );
        }
        assertNoConsumer();
        await terminateAgent(agentId);
      },
      getConversationHistory: async () => (await capture()).conversationHistory,
      getToolState: async () => (await capture()).toolState,
    });
  });
}

async function readRotationRequest(c: HonoContext) {
  const text = await c.req.text();
  return RotateRequestSchema.parse(text.trim() ? JSON.parse(text) : {});
}

/**
 * GET /sessions/:sessionId/context/health - Get context health status
 */
context.get("/:sessionId/context/health", async (c) => {
  try {
    const sessionId = c.req.param("sessionId");
    const agent = await getManagedAgent(sessionId);
    const health = getContextHealth(agent);
    const applied = listContextAutomationAttempts(sessionId, {
      limit: 500,
    }).filter(
      (attempt) => attempt.status === "applied" && attempt.result?.changed,
    );

    return sendResource(c, "context_health", {
      sessionId,
      status: health.level,
      currentTokens: health.currentTokens,
      tokenEstimate: health.tokenEstimate,
      usageKnown: health.usageKnown,
      maxTokens: health.maxTokens,
      percentUsed: health.usagePercent,
      projectedOverflowInMessages: null,
      estimatedTimeToWarning: null,
      lastCompaction:
        applied.find((attempt) => attempt.action === "compact")?.completedAt ??
        null,
      lastRotation:
        applied.find((attempt) => attempt.action === "rotate")?.completedAt ??
        null,
      recommendations: [],
      suggestion: health.suggestion,
      checkedAt: new Date().toISOString(),
    });
  } catch (error) {
    return handleContextError(error, c);
  }
});

/**
 * POST /sessions/:sessionId/context/compact - Trigger manual compaction
 */
context.post("/:sessionId/context/compact", async (c) => {
  try {
    const sessionId = c.req.param("sessionId");
    const text = await c.req.text();
    const validated = CompactRequestSchema.parse(
      text.trim() ? JSON.parse(text) : {},
    );

    const result = await compactAgentContext(sessionId, {
      ...(validated.strategy && { strategy: validated.strategy }),
      ...(validated.targetReduction !== undefined && {
        targetReduction: validated.targetReduction,
      }),
    });

    return sendResource(c, "compaction_result", {
      sessionId,
      compacted: result.compacted,
      targetMet: result.targetMet,
      tokenEstimate: result.tokenEstimate,
      method: result.method,
      safetyCheckpointId: result.safetyCheckpointId,
      beforeTokens: result.beforeTokens,
      afterTokens: result.afterTokens,
      reduction: result.reduction,
      reductionPercent: result.reductionPercent,
      summarizedSections: result.summarizedSections,
      preservedSections: result.preservedSections,
      appliedAt: result.appliedAt.toISOString(),
    });
  } catch (error) {
    return handleContextError(error, c);
  }
});

/**
 * POST /sessions/:sessionId/context/rotate - Trigger manual rotation
 */
context.post("/:sessionId/context/rotate", async (c) => {
  try {
    const sessionId = c.req.param("sessionId");
    const validated = await readRotationRequest(c);
    const result = await rotateManagedAgent(sessionId, validated.strategy);

    if (!result.success) {
      return sendError(
        c,
        "ROTATION_FAILED",
        result.error ?? "Rotation failed",
        409,
        {
          details: { ...result },
        },
      );
    }

    return sendCreated(
      c,
      "rotation_result",
      {
        sessionId,
        rotated: true,
        sourceSessionId: sessionId,
        newSessionId: result.newAgentId,
        checkpointId: result.checkpointId,
        strategy: result.strategy,
        reason: validated.reason ?? "manual",
        rotatedAt: new Date().toISOString(),
      },
      `/agents/${result.newAgentId}`,
    );
  } catch (error) {
    return handleContextError(error, c);
  }
});

const ContextHistoryQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(500).default(100),
    since: z.string().datetime({ offset: true }).optional(),
  })
  .strict();

function readHistoryQuery(c: HonoContext) {
  const query = ContextHistoryQuerySchema.parse(c.req.query());
  return {
    limit: query.limit,
    ...(query.since && { since: new Date(query.since) }),
  };
}

/** Get the live policy and evidence, including receipts for retired sources. */
context.get("/:sessionId/context/automation", async (c) => {
  try {
    return sendResource(
      c,
      "context_automation",
      await getContextAutomationStatus(c.req.param("sessionId")),
    );
  } catch (error) {
    return handleContextError(error, c);
  }
});

/** An explicit opt-in; updating a policy never triggers a synchronous mutation. */
context.put("/:sessionId/context/automation", async (c) => {
  try {
    const sessionId = c.req.param("sessionId");
    const validated = ContextAutomationPolicyUpdateSchema.parse(
      await c.req.json(),
    );
    if (validated.enabled === true) await getManagedAgent(sessionId);
    updateContextAutomationPolicy(sessionId, validated);
    return sendResource(
      c,
      "context_automation",
      await getContextAutomationStatus(sessionId),
    );
  } catch (error) {
    return handleContextError(error, c);
  }
});

context.get("/:sessionId/context/automation/history", (c) => {
  try {
    const sessionId = c.req.param("sessionId");
    const options = readHistoryQuery(c);
    return sendResource(c, "context_automation_history", {
      samples: listContextAutomationSamples(sessionId, options),
      attempts: listContextAutomationAttempts(sessionId, options),
    });
  } catch (error) {
    return handleContextError(error, c);
  }
});

context.post(
  "/:sessionId/context/automation/attempts/:attemptId/acknowledge",
  async (c) => {
    try {
      z.object({ acknowledge: z.literal(true) })
        .strict()
        .parse(await c.req.json());
      const auth = c.get("auth");
      const actorId =
        auth?.userId ??
        auth?.apiKeyId ??
        (auth?.isAdmin ? "admin-key" : "local-admin");
      const attempt = acknowledgeContextAutomationAttempt(
        c.req.param("sessionId"),
        c.req.param("attemptId"),
        actorId,
      );
      return sendResource(c, "context_automation_attempt", attempt);
    } catch (error) {
      return handleContextError(error, c);
    }
  },
);

/** GET /sessions/:sessionId/context/history - Real persisted occupancy samples. */
context.get("/:sessionId/context/history", async (c) => {
  try {
    const sessionId = c.req.param("sessionId");
    const history = listContextAutomationSamples(
      sessionId,
      readHistoryQuery(c),
    );

    return sendList(
      c,
      history.map((entry) => ({
        timestamp: entry.timestamp,
        tokens: entry.tokens,
        delta: entry.delta,
        event: entry.event,
        usageKnown: entry.usageKnown,
        tokenEstimate: entry.tokenEstimate,
      })),
      { total: history.length },
    );
  } catch (error) {
    return handleContextError(error, c);
  }
});

// ============================================================================
// Agent Context Window Rotation Routes (context-rotation.ts)
// ============================================================================

const RotationConfigUpdateSchema = z
  .object({
    strategy: z
      .enum([
        "summarize_and_continue",
        "fresh_start",
        "checkpoint_and_restart",
        "graceful_handoff",
      ])
      .optional(),
    thresholds: z
      .object({
        warning: z.number().min(1).max(100).optional(),
        critical: z.number().min(1).max(100).optional(),
        emergency: z.number().min(1).max(100).optional(),
      })
      .strict()
      .optional(),
    autoRotate: z.boolean().optional(),
    summarizationPrompt: z.string().max(10000).optional(),
  })
  .strict();

context.get("/:sessionId/context/rotation/config", (c) => {
  try {
    const sessionId = c.req.param("sessionId");
    const config = getRotationConfig(sessionId);
    return sendResource(c, "context_rotation_config", {
      sessionId,
      ...config,
    });
  } catch (error) {
    return handleContextError(error, c);
  }
});

context.put("/:sessionId/context/rotation/config", async (c) => {
  try {
    const sessionId = c.req.param("sessionId");
    const body = await c.req.json();
    const validated = RotationConfigUpdateSchema.parse(body);
    if (validated.autoRotate === true) await getManagedAgent(sessionId);
    setRotationConfig(
      sessionId,
      removeUndefined(validated) as Parameters<typeof setRotationConfig>[1],
    );
    const updated = getRotationConfig(sessionId);
    return sendResource(c, "context_rotation_config", {
      sessionId,
      ...updated,
    });
  } catch (error) {
    return handleContextError(error, c);
  }
});

context.post("/:sessionId/context/rotation/check", async (c) => {
  try {
    const sessionId = c.req.param("sessionId");
    const text = await c.req.text();
    z.object({})
      .strict()
      .parse(text.trim() ? JSON.parse(text) : {});
    const agent = await getManagedAgent(sessionId);
    const health = getContextHealth(agent);
    const rotationNeeded = needsRotation(agent);

    return sendResource(c, "context_rotation_check", {
      ...health,
      needsRotation: rotationNeeded,
    });
  } catch (error) {
    return handleContextError(error, c);
  }
});

context.get("/:sessionId/context/rotation", async (c) => {
  try {
    const sessionId = c.req.param("sessionId");
    const agent = await getManagedAgent(sessionId);
    const health = getContextHealth(agent);
    return sendResource(c, "context_rotation_status", {
      sessionId,
      shouldRotate: needsRotation(agent),
      utilizationPercent: health.usagePercent,
      ...health,
    });
  } catch (error) {
    return handleContextError(error, c);
  }
});

context.post("/:sessionId/context/rotation/execute", async (c) => {
  try {
    const sessionId = c.req.param("sessionId");
    const validated = await readRotationRequest(c);
    const result = await rotateManagedAgent(sessionId, validated.strategy);

    if (!result.success) {
      return sendError(
        c,
        "ROTATION_FAILED",
        result.error ?? "Rotation failed",
        409,
        {
          details: { ...result },
        },
      );
    }

    return sendResource(c, "context_rotation_result", result);
  } catch (error) {
    return handleContextError(error, c);
  }
});

export { context };
