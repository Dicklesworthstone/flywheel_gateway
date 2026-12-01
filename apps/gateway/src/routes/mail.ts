/**
 * Agent Mail Routes - REST API endpoints for inter-agent messaging and coordination.
 *
 * Endpoints:
 * - Projects: /mail/projects
 * - Agents: /mail/agents
 * - Messages: /mail/messages
 * - Reservations: /mail/reservations
 * - Sessions: /mail/sessions (macro)
 */

import {
  AgentMailClientError,
  AgentMailSchemas,
} from "@flywheel/flywheel-clients";
import type { GatewayError } from "@flywheel/shared/errors";
import { serializeGatewayError } from "@flywheel/shared/errors";
import { type Context, Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { requireAdminMiddleware } from "../middleware/auth";
import { getLogger } from "../middleware/correlation";
import {
  type AgentMailService,
  createAgentMailServiceFromEnv,
} from "../services/agentmail";
import { createMailEventsService } from "../services/mail-events";
import { patternsOverlap } from "../services/reservation-conflicts";
import { getLinkContext } from "../utils/links";
import {
  sendCreated,
  sendError,
  sendInternalError,
  sendList,
  sendResource,
  sendValidationError,
} from "../utils/response";
import { transformZodError } from "../utils/validation";
import { getHub } from "../ws/hub";

// ============================================================================
// Validation Schemas
// ============================================================================

const EnsureProjectSchema = AgentMailSchemas.EnsureProjectInputSchema;
const RegisterAgentSchema = AgentMailSchemas.RegisterAgentInputSchema;
const SendMessageSchema = AgentMailSchemas.SendMessageInputSchema;
const ReplySchema = AgentMailSchemas.ReplyInputSchema;
const ReserveFilesSchema = AgentMailSchemas.RequestFileReservationInputSchema;
const StartSessionSchema = RegisterAgentSchema.omit({
  project_key: true,
}).extend({ human_key: z.string().min(1) });
const MarkReadSchema = AgentMailSchemas.MarkReadInputSchema;
const AcknowledgeSchema = AgentMailSchemas.AcknowledgeInputSchema;
const positiveId = z
  .string()
  .regex(/^[1-9]\d*$/)
  .transform(Number)
  .pipe(z.number().int().positive().safe());
const queryLimit = positiveId.pipe(z.number().max(1000)).optional();
const SearchMessagesSchema = AgentMailSchemas.SearchMessagesInputSchema.extend({
  limit: queryLimit,
});

/**
 * Schema for boolean query parameters.
 * Note: z.coerce.boolean() uses Boolean() which treats any non-empty string as true,
 * so "false" would incorrectly become true. This transform handles "true"/"false" strings.
 */
const booleanQueryParam = z
  .enum(["true", "false", "1", "0"])
  .transform((value) => value === "true" || value === "1")
  .optional();

const InboxQuerySchema = AgentMailSchemas.FetchInboxInputSchema.extend({
  limit: queryLimit,
  urgent_only: booleanQueryParam,
  unread_only: booleanQueryParam,
  include_bodies: booleanQueryParam,
});

const SummarizeThreadSchema = z.object({
  project_key: z.string().min(1),
  thread_id: z.string().min(1),
  include_examples: booleanQueryParam,
  llm_mode: booleanQueryParam,
});

const ReleaseReservationsSchema =
  AgentMailSchemas.ReleaseReservationsInputSchema;
const RenewReservationsSchema = AgentMailSchemas.RenewReservationsInputSchema;

const WhoisSchema = z.object({
  project_key: z.string().min(1),
  agent_name: z.string().min(1),
  include_recent_commits: booleanQueryParam,
  commit_limit: queryLimit,
});

// ============================================================================
// Helper Functions
// ============================================================================

function respondWithGatewayError(c: Context, error: GatewayError) {
  const payload = serializeGatewayError(error);
  return sendError(
    c,
    payload.code,
    payload.message,
    payload.httpStatus as ContentfulStatusCode,
    { ...(payload.details && { details: payload.details }) },
  );
}

function handleError(error: unknown, c: Context) {
  const log = getLogger();
  const service = c.get("agentMail") ?? createAgentMailServiceFromEnv();

  if (error instanceof z.ZodError) {
    return sendValidationError(c, transformZodError(error));
  }
  if (error instanceof SyntaxError) {
    return sendError(
      c,
      "INVALID_REQUEST",
      "Request body must be valid JSON",
      400,
    );
  }

  if (error instanceof AgentMailClientError) {
    const mapped = service.mapError(error);
    return respondWithGatewayError(c, mapped);
  }

  log.error({ error }, "Unexpected error in mail route");
  return sendInternalError(c);
}

function publishDeliveredMessages(result: unknown): void {
  const parsed = AgentMailSchemas.DeliveryOutputSchema.safeParse(result);
  if (!parsed.success) return; // Respect redacted receipts; never reconstruct their contents.
  try {
    const events = createMailEventsService(getHub());
    for (const { project, payload } of parsed.data.deliveries) {
      for (const recipient of new Set([
        ...payload.to,
        ...(payload.cc ?? []),
        ...(payload.bcc ?? []),
      ])) {
        events.publishMailReceived(recipient, {
          messageId: String(payload.id),
          projectId: project,
          from: { agentId: payload.from },
          to: { agentId: recipient },
          subject: payload.subject,
          priority: payload.importance,
          receivedAt: payload.created_ts ?? new Date().toISOString(),
          ...(payload.thread_id && { threadId: payload.thread_id }),
        });
      }
    }
  } catch {
    // A disconnected dashboard cannot undo a committed server delivery.
  }
}

function deliveryStatus(result: unknown): ContentfulStatusCode {
  const parsed = AgentMailSchemas.DeliveryOutputSchema.safeParse(result);
  if (!parsed.success) return 201; // A validated redacted receipt has a committed message ID.
  if (parsed.data.delivery_errors?.length) return 207;
  return parsed.data.count > 0 ? 201 : 200;
}

function reservationDate(value: string): Date {
  // Native Agent Mail timestamps without offsets are UTC.
  const date = new Date(
    /(?:Z|[+-]\d{2}:\d{2})$/i.test(value) ? value : `${value}Z`,
  );
  if (!Number.isFinite(date.getTime())) {
    throw new AgentMailClientError(
      "response_validation",
      "Agent Mail returned an invalid reservation timestamp",
      { tool: "resources/read" },
    );
  }
  return date;
}

// ============================================================================
// Project Routes
// ============================================================================

/**
 * POST /mail/projects - Ensure a project exists (idempotent)
 */
function createMailRoutes(service?: AgentMailService) {
  const mail = new Hono<{
    Variables: {
      agentMail: AgentMailService;
    };
  }>();
  let cachedService: AgentMailService | undefined = service;

  mail.use("*", requireAdminMiddleware());

  mail.use("*", async (c, next) => {
    if (!cachedService) {
      cachedService = createAgentMailServiceFromEnv();
    }
    c.set("agentMail", cachedService);
    await next();
  });

  mail.post("/projects", async (c) => {
    try {
      const body = await c.req.json();
      const validated = EnsureProjectSchema.parse(body);
      const service = c.get("agentMail");

      const result = await service.client.ensureProject(validated);

      return sendResource(c, "project", result);
    } catch (error) {
      return handleError(error, c);
    }
  });

  // ============================================================================
  // Agent Routes
  // ============================================================================

  /**
   * POST /mail/agents - Register an agent
   */
  mail.post("/agents", async (c) => {
    try {
      const body = await c.req.json();
      const validated = RegisterAgentSchema.parse(body);
      const service = c.get("agentMail");

      const result = await service.client.registerAgent(validated);

      return sendCreated(
        c,
        "agent",
        result,
        `/mail/agents/${encodeURIComponent(result.name)}/whois?project_key=${encodeURIComponent(validated.project_key)}`,
      );
    } catch (error) {
      return handleError(error, c);
    }
  });

  mail.get("/agents", async (c) => {
    try {
      const project_key = z.string().min(1).parse(c.req.query("project_key"));
      const result = await c
        .get("agentMail")
        .client.listAgents({ project_key });
      return sendList(c, result.agents);
    } catch (error) {
      return handleError(error, c);
    }
  });

  // ============================================================================
  // Message Routes
  // ============================================================================

  /**
   * POST /mail/messages - Send a message
   */
  mail.post("/messages", async (c) => {
    try {
      const body = await c.req.json();
      const validated = SendMessageSchema.parse(body);
      const service = c.get("agentMail");

      const result = await service.client.sendMessage(validated);
      publishDeliveredMessages(result);
      return sendResource(
        c,
        "message_delivery",
        result,
        deliveryStatus(result),
      );
    } catch (error) {
      return handleError(error, c);
    }
  });

  /**
   * POST /mail/messages/:messageId/reply - Reply to a message
   */
  mail.post("/messages/:messageId/reply", async (c) => {
    try {
      const messageId = positiveId.parse(c.req.param("messageId"));
      const body = await c.req.json();
      const validated = ReplySchema.parse({ ...body, message_id: messageId });
      const service = c.get("agentMail");

      const result = await service.client.reply(validated);
      publishDeliveredMessages(result);
      return sendResource(c, "reply", result, deliveryStatus(result));
    } catch (error) {
      return handleError(error, c);
    }
  });

  /**
   * GET /mail/messages/inbox - Fetch inbox for an agent
   */
  mail.get("/messages/inbox", async (c) => {
    try {
      const service = c.get("agentMail");
      const input = InboxQuerySchema.parse({
        ...c.req.query(),
        registration_token: c.req.header("X-Agent-Mail-Registration-Token"),
      });
      const result = await service.client.fetchInbox(input);
      const ctx = getLinkContext(c);
      const messagesWithLinks = result.map((msg) => ({
        ...msg,
        links: {
          self: `${ctx.baseUrl}/mail/messages/${msg.id}?project_key=${encodeURIComponent(input.project_key)}&agent=${encodeURIComponent(input.agent_name)}`,
        },
      }));

      return sendList(c, messagesWithLinks);
    } catch (error) {
      return handleError(error, c);
    }
  });

  // ============================================================================
  // Reservation Routes
  // ============================================================================

  /**
   * POST /mail/reservations - Create file reservations
   *
   * Return the server's granted leases and advisory conflicts without inventing
   * an all-or-nothing grant from an in-process cache.
   */
  mail.post("/reservations", async (c) => {
    try {
      const body = await c.req.json();
      const validated = ReserveFilesSchema.parse(body);
      const service = c.get("agentMail");
      const result = await service.client.requestFileReservation(validated);
      try {
        const events = createMailEventsService(getHub());
        for (const reservation of result.granted) {
          events.publishReservationAcquired(validated.project_key, {
            reservationId: String(reservation.id),
            projectId: validated.project_key,
            requesterId: validated.agent_name,
            patterns: [reservation.path_pattern],
            exclusive: reservation.exclusive,
            acquiredAt: reservation.created_ts ?? new Date().toISOString(),
            expiresAt: reservation.expires_ts,
          });
        }
      } catch {
        /* Dashboard delivery cannot undo a committed lease. */
      }
      return sendResource(
        c,
        "reservations",
        result,
        result.granted.length > 0 && result.conflicts.length === 0 ? 201 : 200,
      );
    } catch (error) {
      return handleError(error, c);
    }
  });

  /**
   * GET /mail/reservations - List active reservations for a project
   */
  mail.get("/reservations", async (c) => {
    try {
      const input = AgentMailSchemas.ListFileReservationsInputSchema.extend({
        active_only: booleanQueryParam,
      }).parse(c.req.query());
      const result = await c
        .get("agentMail")
        .client.listFileReservations(input);
      return sendList(c, result);
    } catch (error) {
      return handleError(error, c);
    }
  });

  /**
   * GET /mail/reservations/conflicts - Check for potential conflicts
   *
   * Query params:
   * - project_key: required
   * - agent_name: required
   * - path: repeated query parameter for each requested pattern
   * - exclusive: "true" or "false" (default: "true")
   */
  mail.get("/reservations/conflicts", async (c) => {
    try {
      const input = z
        .object({
          project_key: z.string().min(1),
          agent_name: z.string().min(1),
          paths: z.array(z.string().min(1)).min(1),
          exclusive: booleanQueryParam,
        })
        .parse({ ...c.req.query(), paths: c.req.queries("path") });
      const reservations = await c
        .get("agentMail")
        .client.listFileReservations({
          project_key: input.project_key,
          active_only: true,
        });
      // Other gateway processes and CLI agents can change leases independently.
      // Orphaned reservations still conflict; do not invent an owning identity.
      const now = Date.now();
      const holders = reservations.filter(
        (reservation) =>
          !reservation.released_ts &&
          reservation.agent !== input.agent_name &&
          reservationDate(reservation.expires_ts).getTime() > now &&
          ((input.exclusive ?? true) || reservation.exclusive),
      );
      const conflicts = input.paths.flatMap((path) => {
        const matching = holders.filter((reservation) =>
          patternsOverlap(path, reservation.path_pattern),
        );
        return matching.length ? [{ path, holders: matching }] : [];
      });
      return sendResource(c, "conflict_check", {
        advisory: true,
        hasConflicts: conflicts.length > 0,
        canProceed: conflicts.length === 0,
        conflicts,
      });
    } catch (error) {
      return handleError(error, c);
    }
  });

  /**
   * DELETE /mail/reservations/:reservationId - Release a reservation
   */
  mail.delete("/reservations/:reservationId", async (c) => {
    try {
      const input = ReleaseReservationsSchema.parse({
        project_key: c.req.query("project_key"),
        agent_name: c.req.query("agent_name"),
        file_reservation_ids: [positiveId.parse(c.req.param("reservationId"))],
        registration_token: c.req.header("X-Agent-Mail-Registration-Token"),
      });
      const result = await c
        .get("agentMail")
        .client.releaseFileReservations(input);
      return sendResource(c, "reservations_released", result);
    } catch (error) {
      return handleError(error, c);
    }
  });

  // ============================================================================
  // Session Macro Routes
  // ============================================================================

  /**
   * POST /mail/sessions - Start a session (macro: ensure project + register agent)
   */
  mail.post("/sessions", async (c) => {
    try {
      const body = await c.req.json();
      const validated = StartSessionSchema.parse(body);
      const service = c.get("agentMail");

      const result = await service.client.startSession(validated);

      return sendCreated(
        c,
        "session",
        {
          project: result.project,
          agent: result.registration,
        },
        `/mail/agents/${encodeURIComponent(result.registration.name)}/whois?project_key=${encodeURIComponent(validated.human_key)}`,
      );
    } catch (error) {
      return handleError(error, c);
    }
  });

  // ============================================================================
  // Message State Routes
  // ============================================================================

  /**
   * POST /mail/messages/:messageId/read - Mark a message as read
   */
  mail.post("/messages/:messageId/read", async (c) => {
    try {
      const body = await c.req.json();
      const validated = MarkReadSchema.parse({
        ...body,
        message_id: positiveId.parse(c.req.param("messageId")),
      });
      const service = c.get("agentMail");

      const result = await service.client.markMessageRead(validated);

      return sendResource(c, "message_read", result);
    } catch (error) {
      return handleError(error, c);
    }
  });

  /**
   * POST /mail/messages/:messageId/acknowledge - Acknowledge a message
   */
  mail.post("/messages/:messageId/acknowledge", async (c) => {
    try {
      const body = await c.req.json();
      const validated = AcknowledgeSchema.parse({
        ...body,
        message_id: positiveId.parse(c.req.param("messageId")),
      });
      const service = c.get("agentMail");

      const result = await service.client.acknowledgeMessage(validated);
      return sendResource(
        c,
        "message_acknowledged",
        result,
        result.acknowledged ? 200 : 202,
      );
    } catch (error) {
      return handleError(error, c);
    }
  });

  // ============================================================================
  // Search & Thread Routes
  // ============================================================================

  /**
   * GET /mail/messages/search - Full-text search over messages
   */
  mail.get("/messages/search", async (c) => {
    try {
      const validated = SearchMessagesSchema.parse({
        project_key: c.req.query("project_key"),
        query: c.req.query("query"),
        limit: c.req.query("limit"),
        agent_name: c.req.query("agent_name"),
        registration_token: c.req.header("X-Agent-Mail-Registration-Token"),
      });
      const service = c.get("agentMail");

      const results = await service.client.searchMessages(validated);
      return sendList(c, results);
    } catch (error) {
      return handleError(error, c);
    }
  });

  mail.get("/messages/:messageId", async (c) => {
    try {
      const input = AgentMailSchemas.ReadMessageInputSchema.parse({
        project_key: c.req.query("project_key"),
        agent: c.req.query("agent"),
        message_id: positiveId.parse(c.req.param("messageId")),
        agent_token: c.req.header("X-Agent-Mail-Registration-Token"),
      });
      const result = await c.get("agentMail").client.readMessage(input);
      return sendResource(c, "message", result);
    } catch (error) {
      return handleError(error, c);
    }
  });

  /**
   * GET /mail/threads/:threadId/summary - Summarize a thread
   */
  mail.get("/threads/:threadId/summary", async (c) => {
    try {
      const validated = SummarizeThreadSchema.parse({
        project_key: c.req.query("project_key"),
        thread_id: c.req.param("threadId"),
        include_examples: c.req.query("include_examples"),
        llm_mode: c.req.query("llm_mode"),
      });
      const service = c.get("agentMail");

      const result = await service.client.summarizeThread(validated);
      return sendResource(c, "thread_summary", result);
    } catch (error) {
      return handleError(error, c);
    }
  });

  // ============================================================================
  // Reservation Management Routes
  // ============================================================================

  /**
   * POST /mail/reservations/release - Release file reservations
   */
  mail.post("/reservations/release", async (c) => {
    try {
      const body = await c.req.json();
      const validated = ReleaseReservationsSchema.parse(body);
      const service = c.get("agentMail");

      const result = await service.client.releaseFileReservations(validated);
      return sendResource(c, "reservations_released", result);
    } catch (error) {
      return handleError(error, c);
    }
  });

  /**
   * POST /mail/reservations/renew - Renew file reservations
   */
  mail.post("/reservations/renew", async (c) => {
    try {
      const body = await c.req.json();
      const validated = RenewReservationsSchema.parse(body);
      const service = c.get("agentMail");

      const result = await service.client.renewFileReservations(validated);
      return sendResource(c, "reservations_renewed", result);
    } catch (error) {
      return handleError(error, c);
    }
  });

  // ============================================================================
  // Agent Lookup Routes
  // ============================================================================

  /**
   * GET /mail/agents/:agentName/whois - Get agent profile
   */
  mail.get("/agents/:agentName/whois", async (c) => {
    try {
      const validated = WhoisSchema.parse({
        project_key: c.req.query("project_key"),
        agent_name: c.req.param("agentName"),
        include_recent_commits: c.req.query("include_recent_commits"),
        commit_limit: c.req.query("commit_limit"),
      });
      const service = c.get("agentMail");

      const result = await service.client.whois(validated);
      return sendResource(c, "agent_profile", result);
    } catch (error) {
      return handleError(error, c);
    }
  });

  // ============================================================================
  // Health Routes
  // ============================================================================

  /**
   * GET /mail/health - Health check for Agent Mail MCP server
   */
  mail.get("/health", async (c) => {
    try {
      const service = c.get("agentMail");
      const result = await service.client.healthCheck();
      return sendResource(c, "health", {
        ...result,
        healthy: result.status === "ok" || result.status === "healthy",
      });
    } catch (error) {
      return handleError(error, c);
    }
  });

  return mail;
}

const mail = createMailRoutes();

export { createMailRoutes, mail };
