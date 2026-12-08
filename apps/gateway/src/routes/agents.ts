/**
 * Agent Routes - REST API endpoints for agent lifecycle and communication.
 */

import { type ErrorCode, getHttpStatus } from "@flywheel/shared";
import { parseListQuery } from "@flywheel/shared/api/pagination";
import { AgentRoutingOptionsSchema } from "@flywheel/shared/schemas";
import { type Context, Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { AccountOperationError } from "../caam/account.service";
import { type AuthContext, requireAdminMiddleware } from "../middleware/auth";
import { getLogger } from "../middleware/correlation";
import { isAlive } from "../models/agent-state";
import {
  AgentError,
  AgentRecoveryError,
  AgentSpawnCleanupError,
  getAgent,
  getAgentHandoffCapabilities,
  getAgentOutput,
  interruptAgent,
  listAgents,
  recoverAgent,
  resumeAgent,
  sendMessage,
  spawnAgent,
  terminateAgent,
} from "../services/agent";
import { getAgentDetectionService } from "../services/agent-detection.service";
import { getAgentHealthScoreService } from "../services/agent-health-score.service";
import {
  acknowledgeAgentIncident,
  getCurrentAgentIncident,
} from "../services/agent-incidents.service";
import {
  getAgentState,
  getAgentStateHistory,
} from "../services/agent-state-machine";
import {
  AppendTimelineEventSchema,
  appendAgentTimelineEvent,
  exportAgentTimeline,
  getAgentTimelineEvent,
  queryAgentTimeline,
  TimelineEventTypeSchema,
  TimelineSeveritySchema,
} from "../services/agent-timeline.service";
import { ContextPackError } from "../services/context.service";
import { agentLinks, agentListLinks, getLinkContext } from "../utils/links";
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

const agents = new Hono();
agents.use("*", requireAdminMiddleware());

/** Maximum items allowed in comma-separated list parameters */
const MAX_CSV_ITEMS = 50;

// ============================================================================
// Validation Schemas
// ============================================================================

const SpawnRequestSchema = z.object({
  workingDirectory: z.string().min(1),
  workspaceId: z.string().min(1).optional(),
  accountId: z.string().trim().min(1).max(500).optional(),
  agentId: z.string().min(1).optional(),
  provider: z.enum(["claude", "codex", "gemini"]).optional(),
  model: z.string().min(1).optional(),
  driver: z.enum(["sdk", "acp", "tmux", "ntm", "mock"]).optional(),
  routing: AgentRoutingOptionsSchema.optional(),
  systemPrompt: z.string().min(1).optional(),
  timeout: z.number().min(1000).max(86400000).optional(),
  maxTokens: z.number().min(1000).max(1000000).optional(),
});

const SendRequestSchema = z.object({
  type: z.enum(["user", "system"]),
  content: z.string().min(1),
  stream: z.boolean().optional(),
  contextPackId: z.string().min(1).optional(),
});

const InterruptRequestSchema = z.object({
  signal: z.enum(["SIGINT", "SIGTSTP", "SIGCONT"]).default("SIGINT"),
});

// ============================================================================
// Error Handler Helper
// ============================================================================

/**
 * Safely parse an integer from query param, returning default if invalid.
 */
function safeParseInt(value: string | undefined, defaultValue: number): number {
  if (!value) return defaultValue;
  const parsed = parseInt(value, 10);
  return Number.isNaN(parsed) ? defaultValue : parsed;
}

function handleAgentError(error: unknown, c: Context) {
  const log = getLogger();

  if (error instanceof AccountOperationError) {
    return sendError(c, error.code, error.message, error.status);
  }

  if (error instanceof ContextPackError) {
    return sendError(c, error.code, error.message, error.status);
  }

  if (error instanceof AgentError) {
    // Try to get HTTP status from error codes, fall back to 500
    let httpStatus: ContentfulStatusCode = 500;
    try {
      const status = getHttpStatus(error.code as ErrorCode);
      if (status) httpStatus = status as ContentfulStatusCode;
    } catch {
      // Unknown error code, use 500
    }
    if (
      [
        "AGENT_PAUSED",
        "WORKSPACE_EMERGENCY_STOP",
        "AGENT_RECOVERY_BUSY",
        "AGENT_RECOVERY_CONFLICT",
        "AGENT_RECOVERY_UNSUPPORTED",
        "AGENT_RECOVERY_FAILED",
        "AGENT_SPAWN_CLEANUP_FAILED",
        "MODEL_ROUTING_UNAVAILABLE",
        "CONTEXT_COMPACTION_BUSY",
        "CONTEXT_MAINTENANCE_CONFLICT",
      ].includes(error.code)
    ) {
      httpStatus = 409;
    }
    log.warn(
      { error: error.code, message: error.message },
      "Agent operation failed",
    );
    return sendError(c, error.code, error.message, httpStatus, {
      ...(error instanceof AgentRecoveryError && {
        details: { ...error.recoveryResult },
      }),
      ...(error instanceof AgentSpawnCleanupError && {
        details: { agentId: error.agentId },
      }),
    });
  }

  if (error instanceof z.ZodError) {
    return sendValidationError(c, transformZodError(error));
  }

  // Handle JSON parse errors (SyntaxError from c.req.json())
  if (error instanceof SyntaxError && error.message.includes("JSON")) {
    return sendError(c, "INVALID_REQUEST", "Invalid JSON in request body", 400);
  }

  log.error({ error }, "Unexpected error in agent route");
  return sendInternalError(c);
}

// ============================================================================
// Routes
// ============================================================================

/**
 * POST /agents - Spawn a new agent
 */
agents.post("/", async (c) => {
  try {
    const body = await c.req.json();
    const validated = SpawnRequestSchema.parse(body);
    const result = await spawnAgent({
      workingDirectory: validated.workingDirectory,
      ...(validated.workspaceId && { workspaceId: validated.workspaceId }),
      ...(validated.accountId && { accountId: validated.accountId }),
      ...(validated.agentId && { agentId: validated.agentId }),
      ...(validated.provider && { provider: validated.provider }),
      ...(validated.model && { model: validated.model }),
      ...(validated.driver && { driver: validated.driver }),
      ...(validated.routing !== undefined && { routing: validated.routing }),
      ...(validated.systemPrompt && { systemPrompt: validated.systemPrompt }),
      ...(validated.timeout && { timeout: validated.timeout }),
      ...(validated.maxTokens && { maxTokens: validated.maxTokens }),
    });

    const ctx = getLinkContext(c);

    return sendResource(c, "agent", result, 201, {
      links: agentLinks({ agentId: result.agentId }, ctx),
    });
  } catch (error) {
    return handleAgentError(error, c);
  }
});

/**
 * GET /agents - List agents
 */
agents.get("/", async (c) => {
  try {
    const stateParam = c.req.query("state");
    const driverParam = c.req.query("driver");
    const createdAfterParam = c.req.query("createdAfter");
    const createdBeforeParam = c.req.query("createdBefore");
    const runtimeParam = c.req.query("runtimeAvailable");
    if (
      runtimeParam !== undefined &&
      !["true", "false"].includes(runtimeParam)
    ) {
      return sendError(
        c,
        "INVALID_REQUEST",
        "runtimeAvailable must be true or false",
        400,
      );
    }

    const listQuery = parseListQuery(
      {
        limit: c.req.query("limit"),
        cursor: c.req.query("cursor"),
      },
      { defaultLimit: 50, maxLimit: 100 },
    );

    const result = await listAgents({
      ...(stateParam && {
        state: stateParam.split(",").slice(0, MAX_CSV_ITEMS),
      }),
      ...(driverParam && {
        driver: driverParam.split(",").slice(0, MAX_CSV_ITEMS),
      }),
      ...(createdAfterParam && { createdAfter: createdAfterParam }),
      ...(createdBeforeParam && { createdBefore: createdBeforeParam }),
      ...(runtimeParam !== undefined && {
        runtimeAvailable: runtimeParam === "true",
      }),
      limit: listQuery.limit,
      ...(listQuery.cursor && { cursor: listQuery.cursor }),
    });

    const ctx = getLinkContext(c);

    // Add links to each agent
    const agentsWithLinks = result.agents.map((agent) => ({
      ...agent,
      links: agentListLinks({ agentId: agent.agentId }, ctx),
    }));

    const listOptions: Parameters<typeof sendList>[2] = {
      hasMore: result.pagination.hasMore,
    };
    if (result.pagination.nextCursor) {
      listOptions.nextCursor = result.pagination.nextCursor;
    }
    if (result.pagination.total !== undefined) {
      listOptions.total = result.pagination.total;
    }

    return sendList(c, agentsWithLinks, listOptions);
  } catch (error) {
    return handleAgentError(error, c);
  }
});

/**
 * GET /agents/detected - Detect available agent CLIs and tools
 *
 * Returns detected agent CLIs (claude, codex, gemini, aider, gh-copilot)
 * and setup tools (dcg, ubs, cass, cm, br, bv, ru) with version,
 * authentication status, and capabilities.
 */
agents.get("/detected", async (c) => {
  try {
    const bypassCache = c.req.query("refresh") === "true";
    const service = getAgentDetectionService();
    const result = await service.detectAll(bypassCache);

    return sendResource(c, "detected_clis", {
      agents: result.agents,
      tools: result.tools,
      summary: result.summary,
      cached: !bypassCache && service.getCacheStatus().cached,
      detectedAt: result.detectedAt.toISOString(),
      durationMs: result.durationMs,
    });
  } catch (error) {
    return handleAgentError(error, c);
  }
});

/**
 * GET /agents/health-scores - Get health scores for all active agents
 */
agents.get("/health-scores", async (c) => {
  try {
    const listQuery = parseListQuery(
      {
        limit: c.req.query("limit"),
        cursor: c.req.query("cursor"),
      },
      { defaultLimit: 1000, maxLimit: 1000 },
    );

    const agentsList = await listAgents({
      runtimeAvailable: true,
      limit: listQuery.limit,
      ...(listQuery.cursor && { cursor: listQuery.cursor }),
    });

    const agentIds = agentsList.agents.map((a) => a.agentId);
    const service = getAgentHealthScoreService();
    const scores = await service.getScoresForAgents(agentIds);

    return sendList(c, scores, {
      hasMore: agentsList.pagination.hasMore,
      ...(agentsList.pagination.nextCursor && {
        nextCursor: agentsList.pagination.nextCursor,
      }),
      total: agentsList.pagination.total,
    });
  } catch (error) {
    return handleAgentError(error, c);
  }
});

/**
 * GET /agents/:agentId - Get agent details
 */
agents.get("/:agentId", async (c) => {
  try {
    const agentId = c.req.param("agentId");
    const result = await getAgent(agentId);

    const ctx = getLinkContext(c);

    return sendResource(
      c,
      "agent",
      {
        ...result,
        handoffCapabilities: result.runtimeAvailable
          ? await getAgentHandoffCapabilities(agentId)
          : {
              capture: false,
              receive: false,
              ready: false,
              reason: "This saved session has no live runtime owner",
            },
      },
      200,
      {
        links: agentLinks({ agentId }, ctx),
      },
    );
  } catch (error) {
    return handleAgentError(error, c);
  }
});

/**
 * GET /agents/:agentId/health-score - Get composite health score for an agent
 */
agents.get("/:agentId/health-score", async (c) => {
  try {
    const agentId = c.req.param("agentId");
    const service = getAgentHealthScoreService();
    const result = await service.getAgentScore(agentId);
    return sendResource(c, "agent_health_score", result);
  } catch (error) {
    return handleAgentError(error, c);
  }
});

/**
 * GET /agents/:agentId/health-history - Get historical composite health scores and trend for an agent
 */
agents.get("/:agentId/health-history", async (c) => {
  try {
    const agentId = c.req.param("agentId");
    // Ensure agent exists first
    await getAgent(agentId);
    const limit = safeParseInt(c.req.query("limit"), 100);
    const service = getAgentHealthScoreService();
    const history = service.getAgentHealthHistory(agentId, { limit });
    return sendResource(c, "agent_health_history", history);
  } catch (error) {
    return handleAgentError(error, c);
  }
});

/**
 * GET /agents/:agentId/status - Get detailed agent status
 *
 * Returns lifecycle state, health checks, and recent state history.
 */
agents.get("/:agentId/status", async (c) => {
  try {
    const agentId = c.req.param("agentId");

    // Get lifecycle state
    const stateRecord = getAgentState(agentId);

    // Get agent details for additional metrics
    let agentDetails: Awaited<ReturnType<typeof getAgent>> | null;
    try {
      agentDetails = await getAgent(agentId);
    } catch {
      // Agent may be in terminal state and not in the agent registry
      agentDetails = null;
    }

    if (!stateRecord) {
      if (!agentDetails) return sendNotFound(c, "agent", agentId);
      // Historical inventory remains queryable without manufacturing a live
      // lifecycle record, process uptime, or a transition timestamp.
      return sendResource(c, "agent_status", {
        agentId,
        lifecycleState: agentDetails.state,
        stateEnteredAt: null,
        uptime: null,
        createdAt: agentDetails.createdAt,
        lastActivity: agentDetails.lastActivityAt,
        runtimeAvailable: agentDetails.runtimeAvailable,
        metadataSource: agentDetails.metadataSource,
        healthChecks: {
          lifecycle: "unhealthy",
          process: "unhealthy",
          driver: "unhealthy",
        },
        metrics: agentDetails.stats,
        history: [],
      });
    }

    const now = new Date();
    const stateEnteredAt = stateRecord.stateEnteredAt;
    const uptime = agentDetails?.runtimeAvailable
      ? Math.floor((now.getTime() - stateRecord.createdAt.getTime()) / 1000)
      : null;

    // Build health checks based on state
    const healthChecks: Record<string, "healthy" | "degraded" | "unhealthy"> = {
      lifecycle: isAlive(stateRecord.currentState) ? "healthy" : "unhealthy",
    };

    if (agentDetails?.runtimeAvailable) {
      healthChecks["process"] = "healthy";
      healthChecks["driver"] = "healthy";
    } else {
      healthChecks["process"] = "unhealthy";
      healthChecks["driver"] = "unhealthy";
    }

    // Get recent history (last 10 transitions)
    const history = getAgentStateHistory(agentId).slice(-10);

    const statusData = {
      agentId,
      lifecycleState: stateRecord.currentState,
      stateEnteredAt: stateEnteredAt.toISOString(),
      uptime,
      createdAt: stateRecord.createdAt.toISOString(),
      lastActivity:
        agentDetails?.lastActivityAt ?? stateEnteredAt.toISOString(),
      runtimeAvailable: agentDetails?.runtimeAvailable ?? false,
      ...(agentDetails && { metadataSource: agentDetails.metadataSource }),
      healthChecks,
      metrics: agentDetails
        ? {
            messagesReceived: agentDetails.stats.messagesReceived,
            messagesSent: agentDetails.stats.messagesSent,
            tokensUsed: agentDetails.stats.tokensUsed,
            toolCalls: agentDetails.stats.toolCalls,
          }
        : null,
      history: history.map((t) => ({
        previousState: t.previousState,
        newState: t.newState,
        timestamp: t.timestamp.toISOString(),
        reason: t.reason,
        ...(t.error && { error: t.error }),
      })),
    };

    return sendResource(c, "agent_status", statusData);
  } catch (error) {
    return handleAgentError(error, c);
  }
});

agents.get("/:agentId/incidents/current", (c) => {
  return sendResource(c, "agent_incident", {
    incident: getCurrentAgentIncident(c.req.param("agentId")) ?? null,
  });
});

agents.post("/:agentId/incidents/:episodeId/acknowledge", (c) => {
  const auth = c.get("auth") as AuthContext | undefined;
  const incident = acknowledgeAgentIncident(
    c.req.param("agentId"),
    c.req.param("episodeId"),
    auth?.userId ?? (auth ? "admin" : "local-operator"),
  );
  if (!incident) {
    return sendError(
      c,
      "AGENT_RECOVERY_CONFLICT",
      "This incident is no longer the current attention episode; refresh the agent.",
      409,
    );
  }
  return sendResource(c, "agent_incident", { incident });
});

/**
 * DELETE /agents/:agentId - Terminate agent
 */
agents.delete("/:agentId", async (c) => {
  try {
    const agentId = c.req.param("agentId");
    const graceful = c.req.query("graceful") !== "false";
    const result = await terminateAgent(agentId, graceful, undefined, {
      resolveIncident: true,
    });

    return sendResource(c, "agent_termination", result, 202);
  } catch (error) {
    return handleAgentError(error, c);
  }
});

/**
 * POST /agents/:agentId/send - Send message to agent
 */
agents.post("/:agentId/send", async (c) => {
  try {
    const agentId = c.req.param("agentId");
    const body = await c.req.json();
    const validated = SendRequestSchema.parse(body);
    const result = await sendMessage(
      agentId,
      validated.type,
      validated.content,
      validated.contextPackId ? { contextPackId: validated.contextPackId } : {},
    );

    return sendResource(c, "message_sent", result, 202);
  } catch (error) {
    return handleAgentError(error, c);
  }
});

/**
 * POST /agents/:agentId/interrupt - Interrupt agent
 */
agents.post("/:agentId/interrupt", async (c) => {
  try {
    const agentId = c.req.param("agentId");
    let signal = "SIGINT";

    try {
      const body = await c.req.json();
      const validated = InterruptRequestSchema.parse(body);
      signal = validated.signal;
    } catch (parseError) {
      // Use default SIGINT if no body or empty body, but propagate validation errors
      if (parseError instanceof z.ZodError) {
        throw parseError;
      }
      // SyntaxError or other JSON parsing issues - use default signal
    }

    const result = await interruptAgent(agentId, signal);
    return sendResource(c, "interrupt_sent", result, 202);
  } catch (error) {
    return handleAgentError(error, c);
  }
});

/** Pause new prompts and interrupt the owning backend's current operation. */
agents.post("/:agentId/pause", async (c) => {
  try {
    const result = await recoverAgent(c.req.param("agentId"), "pause");
    return sendResource(c, "agent_pause", { ...result, state: "paused" });
  } catch (error) {
    return handleAgentError(error, c);
  }
});

/** Resume prompt admission without automatically replaying interrupted work. */
agents.post("/:agentId/resume", async (c) => {
  try {
    const result = await resumeAgent(c.req.param("agentId"));
    return sendResource(c, "agent_resume", result);
  } catch (error) {
    return handleAgentError(error, c);
  }
});

/**
 * GET /agents/:agentId/output - Get agent output
 */
agents.get("/:agentId/output", async (c) => {
  try {
    const agentId = c.req.param("agentId");
    const cursorParam = c.req.query("cursor");
    const limitParam = c.req.query("limit");
    const typesParam = c.req.query("types");

    const result = await getAgentOutput(agentId, {
      ...(cursorParam && { cursor: cursorParam }),
      limit: safeParseInt(limitParam, 100),
      ...(typesParam && { types: typesParam.split(",") }),
    });

    const outputListOptions: Parameters<typeof sendList>[2] = {
      hasMore: result.pagination?.hasMore ?? false,
    };
    if (result.pagination?.cursor) {
      outputListOptions.nextCursor = result.pagination.cursor;
    }

    return sendList(c, result.chunks, outputListOptions);
  } catch (error) {
    return handleAgentError(error, c);
  }
});

/**
 * GET /agents/:agentId/timeline - Query normalized agent session timeline (bd-67lwz)
 */
agents.get("/:agentId/timeline", (c) => {
  const agentId = c.req.param("agentId");
  const cursorParam = c.req.query("cursor");
  const directionParam = c.req.query("direction");
  const limitParam = c.req.query("limit");
  const fromParam = c.req.query("from");
  const toParam = c.req.query("to");
  const typesParam = c.req.query("types");
  const severitiesParam = c.req.query("severities");
  const correlationId = c.req.query("correlationId");
  const search = c.req.query("search");

  const types = typesParam
    ? typesParam
        .split(",")
        .map((t) => TimelineEventTypeSchema.safeParse(t.trim()))
        .filter((r) => r.success)
        .map((r) => r.data)
    : undefined;

  const severities = severitiesParam
    ? severitiesParam
        .split(",")
        .map((s) => TimelineSeveritySchema.safeParse(s.trim()))
        .filter((r) => r.success)
        .map((r) => r.data)
    : undefined;

  const parsedCursor = cursorParam
    ? Number.parseInt(cursorParam, 10)
    : undefined;
  const result = queryAgentTimeline(agentId, {
    ...(parsedCursor !== undefined &&
      Number.isFinite(parsedCursor) && { cursor: parsedCursor }),
    direction: directionParam === "backward" ? "backward" : "forward",
    limit: safeParseInt(limitParam, 50),
    ...(fromParam && { from: fromParam }),
    ...(toParam && { to: toParam }),
    ...(types?.length && { types }),
    ...(severities?.length && { severities }),
    ...(correlationId && { correlationId }),
    ...(search && { search }),
  });

  return sendList(c, result.events, {
    total: result.totalMatching,
    hasMore: result.hasMore,
    ...(result.nextCursor && { nextCursor: result.nextCursor }),
    ...(result.prevCursor && { prevCursor: result.prevCursor }),
  });
});

/**
 * POST /agents/:agentId/timeline - Append normalized timeline event (bd-67lwz)
 */
agents.post("/:agentId/timeline", async (c) => {
  const agentId = c.req.param("agentId");
  const body = await c.req.json().catch(() => null);
  const parsed = AppendTimelineEventSchema.safeParse(body);
  if (!parsed.success) {
    return sendValidationError(c, transformZodError(parsed.error));
  }

  const event = appendAgentTimelineEvent(agentId, parsed.data);
  return sendCreated(
    c,
    "agent_timeline_event",
    event,
    `/agents/${agentId}/events/${event.id}`,
  );
});

/**
 * GET /agents/:agentId/timeline/export - Export session timeline in JSON or CSV (bd-67lwz)
 */
agents.get("/:agentId/timeline/export", (c) => {
  const agentId = c.req.param("agentId");
  const format = c.req.query("format") === "csv" ? "csv" : "json";
  const exported = exportAgentTimeline(agentId, format);

  c.header("Content-Type", exported.contentType);
  c.header(
    "Content-Disposition",
    `attachment; filename="${exported.filename}"`,
  );
  return c.body(exported.body, 200);
});

/**
 * GET /agents/:agentId/events/:eventId - Get single timeline event with full payload (bd-67lwz)
 */
agents.get("/:agentId/events/:eventId", (c) => {
  const agentId = c.req.param("agentId");
  const eventId = c.req.param("eventId");
  const event = getAgentTimelineEvent(agentId, eventId);
  if (!event) {
    return sendNotFound(c, "agent_timeline_event", eventId);
  }
  return sendResource(c, "agent_timeline_event", event);
});

export { agents };
