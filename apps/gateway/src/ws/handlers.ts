import {
  context as otelContext,
  type Span,
  SpanKind,
  SpanStatusCode,
  trace,
} from "@opentelemetry/api";
import type { ServerWebSocket } from "bun";
import { InMemoryRateLimiter } from "../middleware/rate-limit";
import { getConfig } from "../services/config.service";
import { logger } from "../services/logger";
import { canSubscribe } from "./authorization";
import { type Channel, channelToString, parseChannel } from "./channels";
import { compareCursors } from "./cursor";
import { type ConnectionData, getHub } from "./hub";
import {
  createWSError,
  parseClientMessage,
  type ReplayContinuation,
  type ServerMessage,
  type SubscribedMessage,
  serializeServerMessage,
} from "./messages";

export interface WsRateLimitConfig {
  enabled: boolean;
  windowMs: number;
  perConnectionLimit: number;
  perAuthScopeLimit: number;
  maxViolationsBeforeClose: number;
}

const DEFAULT_WS_RATE_LIMIT_CONFIG: WsRateLimitConfig = {
  enabled: true,
  windowMs: 10_000,
  perConnectionLimit: 120,
  perAuthScopeLimit: 300,
  maxViolationsBeforeClose: 5,
};

let wsRateLimitConfig: WsRateLimitConfig = { ...DEFAULT_WS_RATE_LIMIT_CONFIG };
const wsRateLimiter = new InMemoryRateLimiter();
const wsViolations = new Map<string, number>();

export function configureWsRateLimits(
  config: Partial<WsRateLimitConfig>,
): void {
  wsRateLimitConfig = { ...wsRateLimitConfig, ...config };
}

export function resetWsRateLimits(): void {
  wsRateLimitConfig = { ...DEFAULT_WS_RATE_LIMIT_CONFIG };
  wsRateLimiter.clear();
  wsViolations.clear();
}

function getWsAuthScopeKey(ws: ServerWebSocket<ConnectionData>): string | null {
  const auth = ws.data.auth;
  if (!auth) return null;
  if (auth.apiKeyId) return `auth:key:${auth.apiKeyId}`;
  if (auth.userId) return `auth:user:${auth.userId}`;
  if (Array.isArray(auth.workspaceIds) && auth.workspaceIds.length === 1) {
    return `auth:ws:${auth.workspaceIds[0]}`;
  }
  return null;
}

function checkWsMessageRateLimit(ws: ServerWebSocket<ConnectionData>): boolean {
  if (
    !wsRateLimitConfig.enabled ||
    process.env["RATE_LIMIT_ENABLED"] === "false"
  ) {
    return true;
  }

  const connectionId = ws.data.connectionId;
  const connResult = wsRateLimiter.tryConsume(`conn:${connectionId}`, {
    limit: wsRateLimitConfig.perConnectionLimit,
    windowMs: wsRateLimitConfig.windowMs,
  });

  let exceededScope: "connection" | "auth" | null = null;
  let exceededInfo = connResult.info;

  if (!connResult.allowed) {
    exceededScope = "connection";
  } else {
    const authScopeKey = getWsAuthScopeKey(ws);
    if (authScopeKey) {
      const authResult = wsRateLimiter.tryConsume(authScopeKey, {
        limit: wsRateLimitConfig.perAuthScopeLimit,
        windowMs: wsRateLimitConfig.windowMs,
      });
      if (!authResult.allowed) {
        exceededScope = "auth";
        exceededInfo = authResult.info;
      }
    }
  }

  if (!exceededScope) {
    return true;
  }

  const violations = (wsViolations.get(connectionId) ?? 0) + 1;
  wsViolations.set(connectionId, violations);
  const retryAfterSeconds = Math.max(
    1,
    exceededInfo.reset - Math.ceil(Date.now() / 1000),
  );

  logger.info(
    {
      connectionId,
      scope: exceededScope,
      limit: exceededInfo.limit,
      windowMs: wsRateLimitConfig.windowMs,
      violations,
      retryAfterSeconds,
    },
    "WebSocket message rate limit exceeded",
  );

  try {
    ws.send(
      serializeServerMessage({
        type: "system:rate_limited",
        retryAfterSeconds,
        scope: exceededScope,
        limit: exceededInfo.limit,
        message:
          "Rate limit exceeded for WebSocket messages. Please slow down.",
      }),
    );
  } catch {
    // Ignore send errors on closing sockets
  }

  if (violations >= wsRateLimitConfig.maxViolationsBeforeClose) {
    wsViolations.delete(connectionId);
    try {
      ws.close(1008, "rate_limit_exceeded");
    } catch {
      // Ignore close errors
    }
  }

  return false;
}

function getTracer() {
  return trace.getTracer("flywheel-gateway");
}

function subscribeAndReplay(
  ws: ServerWebSocket<ConnectionData>,
  channel: Channel,
  cursor?: string,
): SubscribedMessage | ReplayContinuation | undefined {
  const channelStr = channelToString(channel);
  const result = getHub().subscribe(ws.data.connectionId, channel, cursor);
  if (
    result.missedMessages &&
    getHub().deliverReplayMessages(ws, channel, result.missedMessages, cursor) <
      result.missedMessages.length
  )
    return undefined;
  if (result.continuation) {
    return {
      type: "replay_continuation",
      channel: channelStr,
      cursor: result.continuation,
      ...(result.retryAfterMs !== undefined && {
        retryAfterMs: result.retryAfterMs,
      }),
      ...(result.expired && { cursorExpired: true }),
    };
  }
  return {
    type: "subscribed",
    channel: channelStr,
    ...(result.cursor !== undefined && { cursor: result.cursor }),
    ...(result.expired && { cursorExpired: true }),
  };
}

/**
 * Handle WebSocket connection open event.
 * Adds the connection to the hub and registers initial subscriptions.
 */
export function handleWSOpen(ws: ServerWebSocket<ConnectionData>): void {
  const startedAt = performance.now();
  const hub = getHub();
  const connectionId = ws.data.connectionId;

  const span = getTracer().startSpan("WS open", {
    kind: SpanKind.SERVER,
    attributes: {
      "ws.connection_id": connectionId,
      ...(ws.data.auth.userId !== undefined && {
        "enduser.id": ws.data.auth.userId,
      }),
      "flywheel.is_admin": ws.data.auth.isAdmin,
    },
  });
  const spanContext = trace.setSpan(otelContext.active(), span);

  ws.data.activeReplays = ws.data.activeReplays ?? 0;

  try {
    otelContext.with(spanContext, () => {
      hub.addConnection(ws, ws.data.auth);

      // Register pre-existing subscriptions (e.g. from upgrade)
      // These are considered "system-assigned" but still must pass authorization
      if (ws.data.subscriptions.size > 0) {
        // Clone entries to avoid iterator invalidation issues as hub.subscribe modifies the map
        const initialSubs = Array.from(ws.data.subscriptions.entries());
        // Treat upgrade-time subscriptions as "requested"; clear and re-add only those that pass auth.
        // This ensures `ws.data.subscriptions` reflects actual hub subscriptions (e.g. for ping reporting).
        ws.data.subscriptions.clear();

        for (const [channelStr, cursor] of initialSubs) {
          const channel = parseChannel(channelStr);
          if (channel) {
            // Enforce authorization even for system-assigned subscriptions
            // This prevents unauthorized access via URL parameters (e.g. /agents/:id/ws)
            const authResult = canSubscribe(ws.data.auth, channel);
            if (!authResult.allowed) {
              logger.warn(
                {
                  connectionId,
                  channel: channelStr,
                  reason: authResult.reason,
                },
                "Skipping unauthorized initial subscription",
              );
              continue;
            }

            const reply = subscribeAndReplay(ws, channel, cursor);
            if (!reply) return;
            if (reply.type === "replay_continuation" || reply.cursorExpired) {
              if (!hub.sendReplayFrame(ws, reply)) return;
            }
          }
        }
      }

      // Send welcome message with server info and capabilities
      const connectedMsg: ServerMessage = {
        type: "connected",
        connectionId: connectionId,
        serverTime: new Date().toISOString(),
        serverVersion: process.env["GATEWAY_VERSION"] ?? "dev",
        capabilities: {
          backfill: true,
          compression: false,
          acknowledgment: true,
        },
        heartbeatIntervalMs: 30000,
        ackPolicy: {
          deadlineMs: getConfig().websocket.ackDeadlineMs ?? 30_000,
          maxRetries: getConfig().websocket.ackMaxRetries ?? 3,
        },
        docs: "https://docs.flywheel.dev/websocket",
      };
      ws.send(serializeServerMessage(connectedMsg));
    });
    span.setStatus({ code: SpanStatusCode.OK });
  } catch (err) {
    span.setStatus({ code: SpanStatusCode.ERROR });
    const error = err instanceof Error ? err : new Error(String(err));
    span.recordException(error);
    throw err;
  } finally {
    span.setAttribute(
      "ws.duration_ms",
      Math.round(performance.now() - startedAt),
    );
    span.end();
  }
}

/**
 * Handle WebSocket message event.
 * Parses the message and delegates to the hub.
 */
export function handleWSMessage(
  ws: ServerWebSocket<ConnectionData>,
  message: string | Buffer,
): void {
  if (!checkWsMessageRateLimit(ws)) {
    return;
  }

  const tracer = getTracer();
  const hub = getHub();
  const connectionId = ws.data.connectionId;
  const startedAt = performance.now();
  let span: Span | undefined;
  let caughtError: unknown | undefined;

  try {
    const text = typeof message === "string" ? message : message.toString();
    const clientMsg = parseClientMessage(text);

    if (!clientMsg) {
      logger.warn({ connectionId, text }, "Invalid WebSocket message format");
      ws.send(
        serializeServerMessage(
          createWSError("INVALID_FORMAT", "Invalid message format"),
        ),
      );
      return;
    }

    span = tracer.startSpan(`WS message ${clientMsg.type}`, {
      kind: SpanKind.SERVER,
      attributes: {
        "ws.connection_id": connectionId,
        "ws.message_type": clientMsg.type,
        ...(ws.data.auth.userId !== undefined && {
          "enduser.id": ws.data.auth.userId,
        }),
        "flywheel.is_admin": ws.data.auth.isAdmin,
      },
    });

    const spanContext = trace.setSpan(otelContext.active(), span);

    // Any valid client message indicates the connection is alive
    hub.updateHeartbeat(connectionId);

    otelContext.with(spanContext, () => {
      switch (clientMsg.type) {
        case "subscribe": {
          const channelStr = clientMsg.channel;
          span?.setAttribute("ws.channel", channelStr);
          const channel = parseChannel(channelStr);
          if (channel) {
            span?.setAttribute("ws.channel_type", channel.type);
            if ("agentId" in channel) {
              span?.setAttribute("ws.agent_id", channel.agentId);
            }
          }
          if (!channel) {
            ws.send(
              serializeServerMessage(
                createWSError(
                  "INVALID_CHANNEL",
                  "Invalid channel format",
                  channelStr,
                ),
              ),
            );
            break;
          }

          // Check authorization
          const authResult = canSubscribe(ws.data.auth, channel);
          if (!authResult.allowed) {
            ws.send(
              serializeServerMessage(
                createWSError(
                  "WS_SUBSCRIPTION_DENIED",
                  `Subscription denied: ${authResult.reason}`,
                  channelStr,
                ),
              ),
            );
            break;
          }

          const reply = subscribeAndReplay(ws, channel, clientMsg.cursor);
          if (reply) hub.sendReplayFrame(ws, reply);
          break;
        }

        case "unsubscribe": {
          const channelStr = clientMsg.channel;
          span?.setAttribute("ws.channel", channelStr);
          const channel = parseChannel(channelStr);
          if (channel) {
            span?.setAttribute("ws.channel_type", channel.type);
            if ("agentId" in channel) {
              span?.setAttribute("ws.agent_id", channel.agentId);
            }
          }
          if (!channel) {
            ws.send(
              serializeServerMessage(
                createWSError(
                  "INVALID_CHANNEL",
                  "Invalid channel format",
                  channelStr,
                ),
              ),
            );
            break;
          }

          hub.unsubscribe(connectionId, channel);
          const unsubMsg: ServerMessage = {
            type: "unsubscribed",
            channel: channelStr,
          };
          ws.send(serializeServerMessage(unsubMsg));
          break;
        }

        case "ping": {
          const pongMsg: ServerMessage = {
            type: "pong",
            timestamp: clientMsg.timestamp,
            serverTime: Date.now(),
            subscriptions: Array.from(ws.data.subscriptions.keys()),
            cursors: Object.fromEntries(
              Array.from(ws.data.subscriptions.entries()).filter(
                ([_, v]) => v !== undefined,
              ) as [string, string][],
            ),
          };
          ws.send(serializeServerMessage(pongMsg));
          hub.updateHeartbeat(connectionId);
          break;
        }

        case "reconnect": {
          span?.setAttribute(
            "ws.reconnect.cursors_count",
            Object.keys(clientMsg.cursors).length,
          );
          const allowedCursors: Record<string, string> = {};

          for (const [channelStr, cursor] of Object.entries(
            clientMsg.cursors,
          )) {
            const channel = parseChannel(channelStr);
            if (!channel) {
              ws.send(
                serializeServerMessage(
                  createWSError(
                    "INVALID_CHANNEL",
                    "Invalid channel format",
                    channelStr,
                  ),
                ),
              );
              continue;
            }

            const authResult = canSubscribe(ws.data.auth, channel);
            if (!authResult.allowed) {
              ws.send(
                serializeServerMessage(
                  createWSError(
                    "WS_SUBSCRIPTION_DENIED",
                    `Reconnect denied: ${authResult.reason}`,
                    channelStr,
                  ),
                ),
              );
              continue;
            }

            allowedCursors[channelStr] = cursor;
          }

          // Handle reconnection logic for authorized channels only
          const result = hub.handleReconnect(connectionId, allowedCursors);
          if (hub.getConnection(connectionId)) hub.sendReplayFrame(ws, result);
          break;
        }

        case "backfill": {
          const channelStr = clientMsg.channel;
          span?.setAttribute("ws.channel", channelStr);
          const channel = parseChannel(channelStr);
          if (channel) {
            span?.setAttribute("ws.channel_type", channel.type);
            if ("agentId" in channel) {
              span?.setAttribute("ws.agent_id", channel.agentId);
            }
          }
          if (!channel) {
            ws.send(
              serializeServerMessage(
                createWSError(
                  "INVALID_CHANNEL",
                  "Invalid channel format",
                  channelStr,
                ),
              ),
            );
            break;
          }

          // Check authorization
          const authResult = canSubscribe(ws.data.auth, channel);
          if (!authResult.allowed) {
            ws.send(
              serializeServerMessage(
                createWSError(
                  "WS_SUBSCRIPTION_DENIED",
                  `Backfill denied: ${authResult.reason}`,
                  channelStr,
                ),
              ),
            );
            break;
          }

          const replayResult = hub.replayForConnection(
            ws.data,
            channel,
            clientMsg.fromCursor,
            clientMsg.limit,
          );
          if (replayResult.retryAfterMs !== undefined) {
            ws.send(
              serializeServerMessage(
                createWSError(
                  "WS_RATE_LIMITED",
                  "Replay rate limit exceeded",
                  channelStr,
                  {
                    retryAfterMs: replayResult.retryAfterMs,
                  },
                ),
              ),
            );
            break;
          }

          const backfillResponse: ServerMessage = {
            type: "backfill_response",
            channel: channelStr,
            messages: replayResult.messages,
            hasMore: replayResult.hasMore,
            ...(replayResult.lastCursor !== undefined && {
              lastCursor: replayResult.lastCursor,
            }),
            ...(replayResult.expired && { cursorExpired: true }),
          };
          if (!hub.sendReplayFrame(ws, backfillResponse)) break;

          const previous = ws.data.subscriptions.get(channelStr);
          if (
            replayResult.lastCursor !== undefined &&
            ws.data.subscriptions.has(channelStr) &&
            (!previous ||
              compareCursors(replayResult.lastCursor, previous) !== -1)
          ) {
            ws.data.subscriptions.set(channelStr, replayResult.lastCursor);
          }
          break;
        }

        case "ack": {
          span?.setAttribute(
            "ws.ack.message_ids_count",
            clientMsg.messageIds.length,
          );
          // Handle acknowledgment of messages
          const ackResponse = hub.handleAck(connectionId, clientMsg.messageIds);
          ws.send(serializeServerMessage(ackResponse));
          break;
        }

        default:
          logger.warn(
            { connectionId, type: (clientMsg as { type: string }).type },
            "Unknown message type",
          );
      }
    });
  } catch (err) {
    caughtError = err;
    logger.error({ err, connectionId }, "Error handling WebSocket message");
    ws.send(
      serializeServerMessage(
        createWSError("INTERNAL_ERROR", "Internal server error"),
      ),
    );
  } finally {
    if (span) {
      span.setAttribute(
        "ws.duration_ms",
        Math.round(performance.now() - startedAt),
      );
      if (caughtError) {
        span.setStatus({ code: SpanStatusCode.ERROR });
        const error =
          caughtError instanceof Error
            ? caughtError
            : new Error(String(caughtError));
        span.recordException(error);
      } else {
        span.setStatus({ code: SpanStatusCode.OK });
      }
      span.end();
    }
  }
}

/**
 * Handle WebSocket close event.
 * Removes the connection from the hub.
 */
export function handleWSClose(ws: ServerWebSocket<ConnectionData>): void {
  const startedAt = performance.now();
  const hub = getHub();
  const span = getTracer().startSpan("WS close", {
    kind: SpanKind.SERVER,
    attributes: {
      "ws.connection_id": ws.data.connectionId,
    },
  });
  try {
    wsViolations.delete(ws.data.connectionId);
    hub.removeConnection(ws.data.connectionId);
    span.setStatus({ code: SpanStatusCode.OK });
  } catch (err) {
    span.setStatus({ code: SpanStatusCode.ERROR });
    const error = err instanceof Error ? err : new Error(String(err));
    span.recordException(error);
    throw err;
  } finally {
    span.setAttribute(
      "ws.duration_ms",
      Math.round(performance.now() - startedAt),
    );
    span.end();
  }
}

/**
 * Handle WebSocket error event.
 */
export function handleWSError(
  ws: ServerWebSocket<ConnectionData>,
  error: Error,
): void {
  const startedAt = performance.now();
  const span = getTracer().startSpan("WS error", {
    kind: SpanKind.SERVER,
    attributes: {
      "ws.connection_id": ws.data.connectionId,
    },
  });
  span.recordException(error);
  span.setStatus({ code: SpanStatusCode.ERROR });
  logger.error(
    { connectionId: ws.data.connectionId, error },
    "WebSocket error",
  );
  // Connection removal is handled by close event usually,
  // but we can ensure cleanup here if needed.
  // Bun emits close after error typically.
  span.setAttribute(
    "ws.duration_ms",
    Math.round(performance.now() - startedAt),
  );
  span.end();
}
