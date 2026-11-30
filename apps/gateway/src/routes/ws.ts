import { type Context, Hono } from "hono";
import { z } from "zod";
import { isAuthEnabled, requireAdminMiddleware } from "../middleware/auth";
import { getCorrelationId, getLogger } from "../middleware/correlation";
import { audit } from "../services/audit";
import {
  getStats as getEventLogStats,
  replayEvents,
} from "../services/ws-event-log.service";
import {
  sendError,
  sendResource,
  sendValidationError,
} from "../utils/response";
import { transformZodError } from "../utils/validation";
import { canSubscribe, createInternalAuthContext } from "../ws/authorization";
import { parseChannel } from "../ws/channels";
import { type AuthContext, getHub } from "../ws/hub";

const ws = new Hono();

const ReplayQuerySchema = z.object({
  channel: z.string().min(1),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
});

function getClientIp(c: Context): string | undefined {
  const forwarded = c.req.header("X-Forwarded-For");
  if (forwarded) {
    const clientIp = forwarded.split(",")[0]?.trim();
    if (clientIp) return clientIp;
  }

  const realIp = c.req.header("X-Real-IP");
  if (realIp) return realIp;

  return undefined;
}

ws.get("/stats", requireAdminMiddleware(), async (c) => {
  const hubStats = getHub().getStats();
  const eventLogStats = await getEventLogStats();
  return sendResource(c, "ws_stats", {
    hub: hubStats,
    eventLog: eventLogStats,
  });
});

ws.get("/replay", async (c) => {
  const parsed = ReplayQuerySchema.safeParse({
    channel: c.req.query("channel"),
    cursor: c.req.query("cursor"),
    limit: c.req.query("limit"),
  });

  if (!parsed.success) {
    return sendValidationError(c, transformZodError(parsed.error));
  }

  return replayChannel(
    c,
    parsed.data.channel,
    parsed.data.cursor,
    parsed.data.limit ?? 100,
  );
});

/** Both HTTP replay surfaces share the live channel authorization policy. */
export async function replayChannel(
  c: Context,
  channelStr: string,
  fromCursor: string | undefined,
  limit: number,
) {
  const log = getLogger();
  const channel = parseChannel(channelStr);
  if (!channel) {
    return sendError(c, "INVALID_REQUEST", "Invalid channel format", 400);
  }

  const auth =
    (c.get("auth") as AuthContext | undefined) ??
    (isAuthEnabled() ? undefined : createInternalAuthContext());
  if (!auth)
    return sendError(
      c,
      "AUTH_TOKEN_INVALID",
      "Authorization token required",
      401,
    );
  const authResult = canSubscribe(auth, channel);
  if (!authResult.allowed) {
    return sendError(
      c,
      "AUTH_INSUFFICIENT_SCOPE",
      `Replay denied: ${authResult.reason ?? "Not authorized"}`,
      403,
    );
  }

  try {
    const connectionId =
      c.req.header("X-Connection-Id")?.trim() ?? `http-${crypto.randomUUID()}`;
    const correlationId = getCorrelationId();

    const result = await replayEvents(
      {
        connectionId,
        ...(auth.userId !== undefined && { userId: auth.userId }),
        channel: channelStr,
        ...(fromCursor !== undefined && {
          fromCursor,
        }),
        ...(correlationId !== undefined && { correlationId }),
      },
      limit,
    );

    if (result.retryAfterMs !== undefined) {
      c.header("Retry-After", String(Math.ceil(result.retryAfterMs / 1000)));
      return sendError(
        c,
        "RATE_LIMIT_EXCEEDED",
        "Replay rate limit exceeded",
        429,
      );
    }

    const ipAddress = getClientIp(c);
    const userAgent = c.req.header("User-Agent") ?? undefined;

    audit({
      action: "ws.replay",
      resource: channelStr,
      resourceType: "ws_channel",
      outcome: "success",
      ...(auth.userId !== undefined && { userId: auth.userId }),
      ...(auth.apiKeyId !== undefined && { apiKeyId: auth.apiKeyId }),
      ...(ipAddress !== undefined && { ipAddress }),
      ...(userAgent !== undefined && { userAgent }),
      metadata: {
        cursor: fromCursor,
        limit,
        cursorExpired: result.cursorExpired,
        messageCount: result.messages.length,
      },
    });

    return sendResource(c, "ws_replay", {
      channel: channelStr,
      ...result,
      count: result.messages.length,
    });
  } catch (error) {
    log.error({ error, channel: channelStr }, "WS replay failed");

    const ipAddress = getClientIp(c);
    const userAgent = c.req.header("User-Agent") ?? undefined;

    audit({
      action: "ws.replay",
      resource: channelStr,
      resourceType: "ws_channel",
      outcome: "failure",
      ...(auth.userId !== undefined && { userId: auth.userId }),
      ...(auth.apiKeyId !== undefined && { apiKeyId: auth.apiKeyId }),
      ...(ipAddress !== undefined && { ipAddress }),
      ...(userAgent !== undefined && { userAgent }),
      metadata: {
        cursor: fromCursor,
        limit,
      },
    });
    return sendError(c, "INTERNAL_ERROR", "Replay failed", 500);
  }
}

export { ws };
