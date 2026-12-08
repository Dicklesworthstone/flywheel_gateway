/**
 * WebSocket Hub - Central message broker for real-time communication.
 *
 * The hub manages:
 * - Connection lifecycle (add, remove, track)
 * - Channel subscriptions
 * - Message publishing and fan-out
 * - Ring buffer storage and replay
 * - Reconnection with cursor-based catch-up
 */

import type { ServerWebSocket } from "bun";
import { sqlite } from "../db";
import { WEBSOCKET_DELIVERY_FAILURE_TYPE } from "../models/notification";
import {
  captureGatewayStreamEvent,
  shouldCaptureGatewayStreamEvent,
} from "../services/event-stream.service";
import { logger } from "../services/logger";
import {
  clearConnectionRateLimits,
  durablePageInMemory,
  getDurableChannelHead,
  persistEvent,
  type ReplayResult,
  readEventReplay,
} from "../services/ws-event-log.service";
import { redactWsPayload } from "../utils/redaction";
import {
  type Channel,
  channelRequiresAck,
  channelToString,
  getChannelTypePrefix,
  parseChannel,
} from "./channels";
import { compareCursors, decodeCursor } from "./cursor";
import {
  type AckResponseMessage,
  type ChannelMessage,
  createHubMessage,
  type HubMessage,
  type MessageMetadata,
  type MessageType,
  type ReconnectAckMessage,
  type ServerMessage,
  serializeServerMessage,
} from "./messages";
import { getBufferConfig, RingBuffer } from "./ring-buffer";

/**
 * Maximum pending acknowledgments per connection.
 * Prevents memory exhaustion from clients that don't acknowledge messages.
 */
const MAX_PENDING_ACKS_PER_CONNECTION = 1000;
const MAX_ACK_REDELIVERIES_PER_SWEEP = 1000;

export interface AckRetryPolicy {
  deadlineMs: number;
  maxRetries: number;
}

/** One exhausted connection is reported once, without copying event payloads. */
export interface AckDeliveryFailure {
  code: "WS_ACK_TIMEOUT";
  connectionId: string;
  userId?: string;
  messageId: string;
  channel: string;
  retryCount: number;
  pendingCount: number;
  notifyRecipient: boolean;
}

/**
 * Authentication context for a connection.
 */
export interface AuthContext {
  /** Authenticated user ID */
  userId?: string;
  /** API key ID if using API key auth */
  apiKeyId?: string;
  /** Workspace IDs the user has access to */
  workspaceIds: string[];
  /** Whether this is an admin connection */
  isAdmin: boolean;
}

/**
 * A message pending acknowledgment.
 */
export interface PendingAck {
  /** The message awaiting ack */
  message: HubMessage;
  /** When the message was sent */
  sentAt: Date;
  /** Number of times this message has been replayed */
  replayCount: number;
  /** Deadline-driven retries, independent of explicitly requested replay. */
  deadlineRetries: number;
}

/**
 * Backpressure configuration for per-connection outbound queues.
 */
export interface BackpressureConfig {
  /** Maximum queued outbound messages per connection before overflow policy triggers (default: 256) */
  maxOutboundQueueSize: number;
  /** Policy when per-connection outbound queue is full (default: "disconnect") */
  overflowPolicy: "drop-oldest" | "drop-newest" | "disconnect";
  /** Disconnect a slow client after this many dropped events when disconnectOnSlowClient is true (default: 500) */
  slowClientDropThreshold: number;
  /** Whether to automatically disconnect slow clients that exceed slowClientDropThreshold (default: false) */
  disconnectOnSlowClient: boolean;
}

const DEFAULT_BACKPRESSURE_CONFIG: BackpressureConfig = {
  maxOutboundQueueSize: 256,
  // Reconnect resumes from the client's received cursor. Dropping an older
  // frame and delivering newer cursors would make the gap unrecoverable.
  overflowPolicy: "disconnect",
  slowClientDropThreshold: 500,
  disconnectOnSlowClient: false,
};

/**
 * Data attached to each WebSocket connection.
 */
export interface ConnectionData {
  /** Unique connection ID */
  connectionId: string;
  /** When the connection was established */
  connectedAt: Date;
  /** Authentication context */
  auth: AuthContext;
  /** Subscribed channels (channel string -> latest cursor) */
  subscriptions: Map<string, string | undefined>;
  /** Last heartbeat received */
  lastHeartbeat: Date;
  /** Messages pending acknowledgment (message ID -> pending ack) */
  pendingAcks: Map<string, PendingAck>;
  activeReplays: number;
  /** Bounded per-connection outbound queue when socket is backpressured */
  outboundQueue?: Array<{
    json: string;
    channel: string;
    cursor: string;
    ackMessage?: HubMessage;
  }>;
  /** Whether the socket is currently backpressured */
  backpressured?: boolean;
  /** Total events dropped for this connection due to backpressure */
  droppedEvents?: number;
}

/**
 * Handle for a managed connection.
 */
export interface ConnectionHandle {
  connectionId: string;
  connectedAt: Date;
  subscriptions: string[];
  lastHeartbeat: Date;
  cursors: Record<string, string>;
  /** Number of messages pending acknowledgment */
  pendingAckCount: number;
}

/**
 * Hub statistics.
 */
export interface HubStats {
  /** Number of active connections */
  activeConnections: number;
  /** Subscriptions per channel type */
  subscriptionsByChannel: Record<string, number>;
  /** Approximate messages per second (last minute) */
  messagesPerSecond: number;
  /** Buffer utilization per channel type (0-100) */
  bufferUtilization: Record<string, number>;
  /** Critical delivery acknowledgments; counters cover this hub's lifetime. */
  ackDelivery: {
    pending: number;
    retries: number;
    failures: number;
    lastFailureAt: string | null;
  };
  /** Event loss telemetry */
  eventLoss: {
    /** Total buffer capacity evictions across all channels */
    totalCapacityEvictions: number;
    /** Total TTL expirations across all channels */
    totalTtlExpirations: number;
    /** Total WebSocket send failures */
    totalSendFailures: number;
    /** Total events dropped due to per-connection outbound queue backpressure */
    droppedEvents: number;
    /** Total slow clients disconnected due to backpressure overflow */
    slowClientDisconnects: number;
    /** Timestamp of last drop event */
    lastDropAt: string | null;
    /** Per-channel drop counts (only channels with drops) */
    byChannel: Record<
      string,
      { capacityEvictions: number; ttlExpirations: number }
    >;
  };
}

interface ChannelReplay {
  messages: HubMessage[];
  hasMore: boolean;
  lastCursor?: string;
  expired: boolean;
  retryAfterMs?: number;
}

export class WebSocketHub {
  /** Active connections by ID */
  private connections = new Map<string, ServerWebSocket<ConnectionData>>();
  /** Ring buffers per channel (channel string -> buffer) */
  private buffers = new Map<string, RingBuffer<HubMessage>>();
  /** Subscribers per channel (channel string -> set of connection IDs) */
  private subscribers = new Map<string, Set<string>>();
  /** Message count for stats */
  private messageCount = 0;
  private lastStatsReset = Date.now();
  /** WebSocket send failure counter */
  private sendFailureCount = 0;
  /** Per-connection backpressure dropped event counter */
  private droppedEventCount = 0;
  /** Slow client disconnect counter */
  private slowClientDisconnectCount = 0;
  /** Timestamp of last backpressure drop */
  private lastBackpressureDropAt: number | null = null;
  /** Backpressure configuration */
  private backpressureConfig: BackpressureConfig;
  private ackRetryCount = 0;
  private ackFailureCount = 0;
  private lastAckFailureAt: number | null = null;

  constructor(backpressureConfig?: Partial<BackpressureConfig>) {
    this.backpressureConfig = {
      ...DEFAULT_BACKPRESSURE_CONFIG,
      ...backpressureConfig,
    };
  }

  /**
   * Add a new connection to the hub.
   *
   * @param ws - The WebSocket connection
   * @param auth - Authentication context
   * @returns Connection handle with assigned ID
   */
  addConnection(
    ws: ServerWebSocket<ConnectionData>,
    auth: AuthContext,
  ): ConnectionHandle {
    const connectionId = ws.data.connectionId;
    this.connections.set(connectionId, ws);

    logger.info(
      { connectionId, userId: auth.userId },
      "WebSocket connection added to hub",
    );

    return {
      connectionId,
      connectedAt: ws.data.connectedAt,
      subscriptions: [],
      lastHeartbeat: ws.data.lastHeartbeat,
      cursors: {},
      pendingAckCount: 0,
    };
  }

  /**
   * Remove a connection from the hub.
   *
   * @param connectionId - The connection ID to remove
   */
  removeConnection(connectionId: string): void {
    const ws = this.connections.get(connectionId);
    if (!ws) return;

    // Clear pending acks to prevent memory leaks
    ws.data.pendingAcks.clear();
    clearConnectionRateLimits(connectionId);

    // Unsubscribe from all channels
    for (const channelStr of ws.data.subscriptions.keys()) {
      const subs = this.subscribers.get(channelStr);
      if (subs) {
        subs.delete(connectionId);
        if (subs.size === 0) {
          this.subscribers.delete(channelStr);
        }
      }
    }

    this.connections.delete(connectionId);
    logger.info({ connectionId }, "WebSocket connection removed from hub");
  }

  /**
   * Close and remove a connection from the hub.
   * This properly closes the underlying WebSocket before removing it.
   *
   * @param connectionId - The connection ID to close
   * @param code - WebSocket close code (default: 1000 Normal Closure)
   * @param reason - Close reason message
   */
  closeConnection(connectionId: string, code = 1000, reason?: string): void {
    const ws = this.connections.get(connectionId);
    if (!ws) return;

    // Close the WebSocket connection
    try {
      ws.close(code, reason);
    } catch (err) {
      logger.warn(
        { connectionId, error: err },
        "Error closing WebSocket connection",
      );
    }

    // Remove from hub tracking
    this.removeConnection(connectionId);
  }

  /**
   * Close and remove all active connections from the hub.
   *
   * @param code - WebSocket close code (default: 1000 Normal Closure)
   * @param reason - Close reason message
   * @returns Number of connections closed
   */
  closeAllConnections(code = 1000, reason?: string): number {
    const connectionIds = Array.from(this.connections.keys());
    for (const connectionId of connectionIds) {
      this.closeConnection(connectionId, code, reason);
    }
    return connectionIds.length;
  }

  /**
   * Subscribe a connection to a channel.
   *
   * @param connectionId - The connection ID
   * @param channel - The channel to subscribe to
   * @param cursor - Optional cursor to resume from
   * @returns Messages missed since cursor (if provided and valid)
   */
  subscribe(
    connectionId: string,
    channel: Channel,
    cursor?: string,
  ): {
    cursor?: string;
    missedMessages?: HubMessage[];
    expired?: boolean;
    continuation?: string;
    retryAfterMs?: number;
  } {
    const ws = this.connections.get(connectionId);
    if (!ws) {
      logger.warn({ connectionId }, "Subscribe failed: connection not found");
      return {};
    }

    const channelStr = channelToString(channel);

    const replay = cursor
      ? this.replayForConnection(ws.data, channel, cursor, 1000)
      : undefined;
    if (replay?.retryAfterMs || (replay?.hasMore && replay.lastCursor)) {
      // Join live fan-out only after every replay page has been delivered.
      this.unsubscribe(connectionId, channel, true);
      return {
        missedMessages: replay.messages,
        expired: replay.expired,
        continuation: replay.lastCursor ?? cursor!,
        ...(replay.retryAfterMs !== undefined && {
          retryAfterMs: replay.retryAfterMs,
        }),
      };
    }
    ws.data.subscriptions.set(channelStr, cursor);

    // Add to subscriber set
    let subs = this.subscribers.get(channelStr);
    if (!subs) {
      subs = new Set();
      this.subscribers.set(channelStr, subs);
    }
    subs.add(connectionId);

    const currentCursor = cursor
      ? (replay?.lastCursor ?? cursor)
      : (this.buffers.get(channelStr)?.getLatestCursor() ??
        getDurableChannelHead(channelStr));
    return {
      ...(currentCursor !== undefined && { cursor: currentCursor }),
      ...(replay && {
        missedMessages: replay.messages,
        expired: replay.expired,
      }),
    };
  }

  /**
   * Unsubscribe a connection from a channel.
   *
   * @param connectionId - The connection ID
   * @param channel - The channel to unsubscribe from
   */
  unsubscribe(
    connectionId: string,
    channel: Channel,
    retainPendingAcks = false,
  ): void {
    const ws = this.connections.get(connectionId);
    if (!ws) return;

    const channelStr = channelToString(channel);

    // Remove from subscriptions
    ws.data.subscriptions.delete(channelStr);

    // Paginated replay temporarily leaves live fan-out while retaining its ACKs.
    // An explicit unsubscribe must stop retries and queued delivery immediately.
    if (!retainPendingAcks) {
      for (const [id, pending] of ws.data.pendingAcks) {
        if (pending.message.channel === channelStr)
          ws.data.pendingAcks.delete(id);
      }
      if (ws.data.outboundQueue) {
        ws.data.outboundQueue = ws.data.outboundQueue.filter(
          (entry) => entry.channel !== channelStr,
        );
      }
    }

    // Remove from subscriber set
    const subs = this.subscribers.get(channelStr);
    if (subs) {
      subs.delete(connectionId);
      if (subs.size === 0) {
        this.subscribers.delete(channelStr);
      }
    }

    logger.debug(
      { connectionId, channel: channelStr },
      "Connection unsubscribed from channel",
    );
  }

  /**
   * Publish a message to a channel.
   *
   * @param channel - The channel to publish to
   * @param type - Message type
   * @param payload - Message payload
   * @param metadata - Optional metadata
   * @returns The published message with cursor
   */
  publish(
    channel: Channel,
    type: MessageType,
    payload: unknown,
    metadata?: MessageMetadata,
    options: {
      /** An alternate channel copy may opt out of global SSE/webhook capture. */
      captureToStream?: boolean;
      /** The source receipt commits atomically with durable replay/capture.
       * This callback may write to SQLite only; it must not perform delivery. */
      durable?: { id: string; acknowledge: () => void };
    } = {},
  ): HubMessage {
    if (options.durable && sqlite.inTransaction) {
      throw new Error(
        "Durable source publication requires a committed source transaction",
      );
    }
    const channelStr = channelToString(channel);
    const requiresAck = channelRequiresAck(channel);
    const safePayload = redactWsPayload(payload);

    // Create message (cursor will be set by buffer)
    const message = createHubMessage(
      type,
      channelStr,
      safePayload,
      metadata,
    ) as HubMessage;
    if (options.durable) message.id = options.durable.id;

    const buffer = this.getOrCreateBuffer(channelStr);
    const captureToStream =
      options.captureToStream !== false &&
      shouldCaptureGatewayStreamEvent(message);
    message.cursor = buffer.push(message, (cursor) => {
      const cursorData = decodeCursor(cursor);
      const persisted = persistEvent(
        {
          id: message.id,
          channel: message.channel,
          cursor,
          sequence: cursorData?.sequence ?? 0,
          messageType: message.type,
          payload: message.payload,
          timestamp: message.timestamp,
          ...(message.metadata !== undefined && { metadata: message.metadata }),
        },
        {
          captureToStream,
          ...(options.durable && {
            requirePersistence: true,
            acknowledgeSource: options.durable.acknowledge,
          }),
        },
      );
      if ((captureToStream || options.durable) && !persisted)
        throw new Error(
          "Gateway control event was not durably accepted; inspect event capture storage and capacity",
        );
      return undefined;
    });

    // Fan out to subscribers
    if (captureToStream) captureGatewayStreamEvent(message);
    const subs = this.subscribers.get(channelStr);
    if (subs && subs.size > 0) {
      const serverMessage: ChannelMessage = {
        type: "message",
        message,
        ...(requiresAck && { ackRequired: true }),
      };
      const json = serializeServerMessage(serverMessage);

      for (const connId of Array.from(subs)) {
        const ws = this.connections.get(connId);
        if (ws) {
          if (ws.data.backpressured) {
            this.enqueueOutbound(
              ws,
              json,
              channelStr,
              message.cursor,
              requiresAck ? message : undefined,
            );
          } else if (
            (!requiresAck || this.canTrackAck(ws, message)) &&
            this.sendFrame(ws, json)
          ) {
            ws.data.subscriptions.set(channelStr, message.cursor);
            if (requiresAck) this.trackAck(ws, message);
          }
        }
      }
    }

    this.messageCount++;
    return message;
  }

  /**
   * Enqueue an outbound message for a backpressured connection, enforcing
   * bounded queue capacity and the configured overflow policy.
   */
  private enqueueOutbound(
    ws: ServerWebSocket<ConnectionData>,
    json: string,
    channel: string,
    cursor: string,
    ackMessage?: HubMessage,
  ): void {
    const connId = ws.data.connectionId;
    if (!ws.data.outboundQueue) {
      ws.data.outboundQueue = [];
    }

    const queue = ws.data.outboundQueue;
    const entry = {
      json,
      channel,
      cursor,
      ...(ackMessage !== undefined && { ackMessage }),
    };
    const {
      maxOutboundQueueSize,
      overflowPolicy,
      slowClientDropThreshold,
      disconnectOnSlowClient,
    } = this.backpressureConfig;

    if (queue.length >= maxOutboundQueueSize) {
      this.droppedEventCount++;
      this.lastBackpressureDropAt = Date.now();
      ws.data.droppedEvents = (ws.data.droppedEvents ?? 0) + 1;

      const shouldDisconnect =
        overflowPolicy === "disconnect" ||
        (disconnectOnSlowClient &&
          ws.data.droppedEvents >= slowClientDropThreshold);

      if (shouldDisconnect) {
        this.slowClientDisconnectCount++;
        logger.info(
          {
            connectionId: connId,
            userId: ws.data.auth.userId,
            apiKeyId: ws.data.auth.apiKeyId,
            droppedEvents: ws.data.droppedEvents,
            queueLength: queue.length,
          },
          "Disconnecting slow WebSocket client due to backpressure overflow",
        );
        this.closeConnection(connId, 1008, "slow_client_backpressure");
        return;
      }

      if (overflowPolicy === "drop-oldest") {
        queue.shift();
        queue.push(entry);
      }
      // For "drop-newest", we leave the existing queue untouched and drop the new item.

      logger.debug(
        {
          connectionId: connId,
          userId: ws.data.auth.userId,
          policy: overflowPolicy,
          droppedEvents: ws.data.droppedEvents,
          queueLength: queue.length,
        },
        "Dropped WebSocket event due to per-connection backpressure limit",
      );
      return;
    }

    queue.push(entry);
  }

  /**
   * Drain queued outbound messages for a connection once socket backpressure clears.
   * Returns the number of messages flushed.
   */
  drainConnection(connectionId: string): number {
    const ws = this.connections.get(connectionId);
    if (!ws) return 0;

    ws.data.backpressured = false;
    const queue = ws.data.outboundQueue;
    if (!queue || queue.length === 0) return 0;

    let flushed = 0;
    while (queue.length > 0) {
      const next = queue[0]!;
      if (!ws.data.subscriptions.has(next.channel)) {
        queue.shift();
        continue;
      }
      if (next.ackMessage && !this.canTrackAck(ws, next.ackMessage)) break;
      if (!this.sendFrame(ws, next.json)) break;

      // Bun's -1 means accepted into its socket buffer. Remove this entry
      // before waiting for drain, otherwise it would be transmitted twice.
      queue.shift();
      ws.data.subscriptions.set(next.channel, next.cursor);
      if (next.ackMessage) this.trackAck(ws, next.ackMessage);
      flushed++;
      if (ws.data.backpressured) break;
    }

    return flushed;
  }

  /**
   * Bun send(): positive = sent, -1 = buffered, 0 = dropped. An accepted
   * frame must never be requeued. A dropped frame must not be followed by a
   * newer cursor; reconnect lets the client replay from its received cursor.
   */
  private sendFrame(
    ws: ServerWebSocket<ConnectionData>,
    json: string,
  ): boolean {
    try {
      const status = ws.send(json);
      if (status !== 0) {
        if (status === -1) ws.data.backpressured = true;
        return true;
      }
    } catch (error) {
      logger.warn(
        { error, connectionId: ws.data.connectionId },
        "WebSocket send failed",
      );
    }
    this.sendFailureCount++;
    this.closeConnection(ws.data.connectionId, 1013, "resume_replay");
    return false;
  }

  private canTrackAck(
    ws: ServerWebSocket<ConnectionData>,
    message: HubMessage,
  ): boolean {
    if (
      !ws.data.pendingAcks.has(message.id) &&
      ws.data.pendingAcks.size >= MAX_PENDING_ACKS_PER_CONNECTION
    ) {
      this.closeConnection(ws.data.connectionId, 1013, "replay_ack_limit");
      return false;
    }
    return true;
  }

  private trackAck(
    ws: ServerWebSocket<ConnectionData>,
    message: HubMessage,
  ): void {
    ws.data.pendingAcks.set(message.id, {
      message,
      sentAt: new Date(),
      replayCount: 0,
      deadlineRetries: 0,
    });
  }

  /**
   * Retry overdue acknowledgments even while the client is sending heartbeats.
   * Retries reuse the original message and never move the subscription cursor.
   * Exhaustion closes the connection and returns a recipient-scoped failure for
   * the heartbeat worker to enqueue through the notification delivery policy.
   */
  retryExpiredAcks(
    policy: AckRetryPolicy,
    now = Date.now(),
  ): AckDeliveryFailure[] {
    if (
      !Number.isSafeInteger(policy.deadlineMs) ||
      policy.deadlineMs < 1000 ||
      policy.deadlineMs > 3_600_000 ||
      !Number.isSafeInteger(policy.maxRetries) ||
      policy.maxRetries < 0 ||
      policy.maxRetries > 10 ||
      !Number.isFinite(now)
    ) {
      throw new Error("Invalid WebSocket acknowledgment retry policy");
    }

    const failures: AckDeliveryFailure[] = [];
    let retries = 0;
    for (const [connectionId, ws] of this.connections) {
      const overdue = [...ws.data.pendingAcks.values()].filter(
        (pending) => now - pending.sentAt.getTime() >= policy.deadlineMs,
      );
      const exhausted = overdue.filter(
        (pending) => pending.deadlineRetries >= policy.maxRetries,
      );
      if (exhausted.length > 0) {
        const isFailureNotice = (pending: PendingAck): boolean => {
          const payload = pending.message.payload;
          return (
            pending.message.type === "notification.created" &&
            typeof payload === "object" &&
            payload !== null &&
            "type" in payload &&
            payload.type === WEBSOCKET_DELIVERY_FAILURE_TYPE
          );
        };
        // Prefer an original event over a notice when reporting a whole batch.
        const pending =
          exhausted.find((entry) => !isFailureNotice(entry)) ?? exhausted[0]!;
        const failure: AckDeliveryFailure = {
          code: "WS_ACK_TIMEOUT",
          connectionId,
          ...(ws.data.auth.userId && { userId: ws.data.auth.userId }),
          messageId: pending.message.id,
          channel: pending.message.channel,
          retryCount: pending.deadlineRetries,
          pendingCount: ws.data.pendingAcks.size,
          notifyRecipient: !isFailureNotice(pending),
        };
        this.ackFailureCount++;
        this.lastAckFailureAt = now;
        failures.push(failure);
        logger.warn(failure, "WebSocket acknowledgment deadline exhausted");
        // A blocked socket cannot safely accept another control frame. Close
        // without appending more data; durable replay remains available.
        if (!ws.data.backpressured) {
          this.sendToConnection(connectionId, {
            type: "error",
            code: failure.code,
            message:
              "Critical events were not acknowledged within the retry budget",
            channel: failure.channel,
            severity: "recoverable",
            hint: "Acknowledge each message ID, including repeated IDs; reload authoritative state if replay reports a gap.",
            details: {
              messageId: failure.messageId,
              retryCount: failure.retryCount,
              pendingCount: failure.pendingCount,
            },
          });
        }
        this.closeConnection(connectionId, 4008, "ack_timeout");
        continue;
      }

      for (const pending of overdue) {
        if (retries >= MAX_ACK_REDELIVERIES_PER_SWEEP) break;
        if (
          !this.sendReplayFrame(ws, {
            type: "message",
            message: pending.message,
            ackRequired: true,
            redelivered: true,
          })
        )
          break;
        pending.sentAt = new Date(now);
        pending.replayCount++;
        pending.deadlineRetries++;
        this.ackRetryCount++;
        retries++;
        // Bun accepted this frame into its buffer. Allow drain before attempting
        // another retry; a later failed send closes for cursor-based recovery.
        if (ws.data.backpressured) break;
      }
    }
    return failures;
  }

  /**
   * Get the current per-connection outbound queue length.
   */
  getOutboundQueueSize(connectionId: string): number {
    const ws = this.connections.get(connectionId);
    return ws?.data.outboundQueue?.length ?? 0;
  }

  /**
   * Handle acknowledgment of messages from a client.
   *
   * @param connectionId - The connection acknowledging messages
   * @param messageIds - IDs of messages being acknowledged
   * @returns Acknowledgment result
   */
  handleAck(connectionId: string, messageIds: string[]): AckResponseMessage {
    const ws = this.connections.get(connectionId);
    if (!ws) {
      return {
        type: "ack_response",
        acknowledged: [],
        notFound: messageIds,
      };
    }

    const acknowledged: string[] = [];
    const notFound: string[] = [];

    for (const msgId of messageIds) {
      if (ws.data.pendingAcks.has(msgId)) {
        ws.data.pendingAcks.delete(msgId);
        acknowledged.push(msgId);
      } else {
        notFound.push(msgId);
      }
    }

    if (acknowledged.length > 0) {
      logger.debug(
        { connectionId, acknowledged: acknowledged.length },
        "Messages acknowledged",
      );
    }

    return {
      type: "ack_response",
      acknowledged,
      notFound,
    };
  }

  /**
   * Get pending acks for a connection.
   *
   * @param connectionId - The connection ID
   * @returns Array of pending ack messages
   */
  getPendingAcks(connectionId: string): PendingAck[] {
    const ws = this.connections.get(connectionId);
    if (!ws) return [];
    return Array.from(ws.data.pendingAcks.values());
  }

  /**
   * Replay pending acks for a connection (e.g., on reconnect).
   *
   * @param connectionId - The connection ID
   * @param messageIds - Optional subset of message IDs to replay
   * @returns Number of messages replayed
   */
  replayPendingAcks(
    connectionId: string,
    messageIds?: ReadonlySet<string>,
  ): number {
    const ws = this.connections.get(connectionId);
    if (!ws) return 0;

    let replayed = 0;
    const entries = messageIds
      ? Array.from(
          messageIds,
          (id) => [id, ws.data.pendingAcks.get(id)] as const,
        )
      : Array.from(ws.data.pendingAcks.entries());

    for (const [, pending] of entries) {
      if (!pending) continue;
      const serverMessage: ChannelMessage = {
        type: "message",
        message: pending.message,
        ackRequired: true,
        redelivered: true,
      };
      if (!this.sendReplayFrame(ws, serverMessage)) break;
      pending.replayCount++;
      pending.sentAt = new Date();
      replayed++;
    }

    if (replayed > 0) {
      logger.info(
        { connectionId, replayed },
        "Replayed pending ack messages on reconnect",
      );
    }

    return replayed;
  }

  /** An incomplete replay must not be followed by a head cursor or live frames. */
  sendReplayFrame(
    ws: ServerWebSocket<ConnectionData>,
    message: ServerMessage,
  ): boolean {
    if (!this.connections.has(ws.data.connectionId)) return false;
    if (!ws.data.backpressured) {
      return this.sendFrame(ws, serializeServerMessage(message));
    }
    this.closeConnection(ws.data.connectionId, 1013, "resume_replay");
    return false;
  }

  deliverReplayMessages(
    ws: ServerWebSocket<ConnectionData>,
    channel: Channel,
    messages: HubMessage[],
    cursor?: string,
  ): number {
    const key = channelToString(channel);
    const requiresAck = channelRequiresAck(channel);
    let sent = 0;
    for (const message of messages) {
      const pending = ws.data.pendingAcks.get(message.id);
      if (requiresAck && !this.canTrackAck(ws, message)) break;
      if (
        !this.sendReplayFrame(ws, {
          type: "message",
          message,
          ...(requiresAck && { ackRequired: true }),
        })
      )
        break;
      sent++;
      cursor = message.cursor;
      if (ws.data.subscriptions.has(key))
        ws.data.subscriptions.set(key, cursor);
      if (requiresAck) {
        ws.data.pendingAcks.set(message.id, {
          message,
          sentAt: new Date(),
          replayCount: (pending?.replayCount ?? 0) + 1,
          deadlineRetries: pending?.deadlineRetries ?? 0,
        });
      }
    }
    if (sent < messages.length) ws.data.subscriptions.set(key, cursor);
    return sent;
  }

  /**
   * Replay messages from a cursor.
   *
   * @param channel - The channel to replay
   * @param cursor - Starting cursor (exclusive)
   * @param limit - Maximum messages to return
   * @returns Array of messages and metadata
   */
  replay(
    channel: Channel,
    cursor: string,
    limit = 100,
  ): {
    messages: HubMessage[];
    hasMore: boolean;
    lastCursor?: string;
    expired: boolean;
  } {
    const channelStr = channelToString(channel);
    const buffer = this.buffers.get(channelStr);

    if (!buffer) {
      // No in-memory history for this channel (e.g. process restart).
      // Treat as expired so callers can choose a durable replay path.
      return { messages: [], hasMore: false, expired: true };
    }

    // Check if cursor is still valid
    const expired = !buffer.isValidCursor(cursor);
    if (expired) {
      // Cursor expired - return all available messages
      const messages = buffer.getAll(limit + 1);
      const hasMore = messages.length > limit;
      const trimmed = hasMore ? messages.slice(0, limit) : messages;
      const lastCursor =
        trimmed.length > 0 ? trimmed[trimmed.length - 1]?.cursor : undefined;

      return {
        messages: trimmed,
        hasMore,
        ...(lastCursor !== undefined && { lastCursor }),
        expired: true,
      };
    }

    // Slice from cursor
    const messages = buffer.slice(cursor, limit + 1);
    const hasMore = messages.length > limit;
    const trimmed = hasMore ? messages.slice(0, limit) : messages;
    const lastCursor =
      trimmed.length > 0 ? trimmed[trimmed.length - 1]?.cursor : undefined;

    return {
      messages: trimmed,
      hasMore,
      ...(lastCursor !== undefined && { lastCursor }),
      expired: false,
    };
  }

  /** Read the next ordered page for a channel the caller has authorized. */
  replayForConnection(
    data: ConnectionData,
    channel: Channel,
    cursor: string,
    requestedLimit = 100,
  ): ChannelReplay {
    const limit = Math.max(1, Math.min(1000, Math.trunc(requestedLimit)));
    const memory = this.replay(channel, cursor, limit);
    const channelStr = channelToString(channel);
    const buffer = this.buffers.get(channelStr);
    let durable: ReplayResult;
    try {
      if (!memory.expired && durablePageInMemory(channelStr, cursor, memory))
        return memory;
      durable = readEventReplay(
        {
          connectionId: data.connectionId,
          ...(data.auth.userId !== undefined && { userId: data.auth.userId }),
          channel: channelStr,
          ...(cursor !== "0" && { fromCursor: cursor }),
        },
        limit,
        !memory.expired,
      );
    } catch (error) {
      if (memory.expired) throw error;
      logger.warn(
        { error, channel: channelStr, connectionId: data.connectionId },
        "Durable replay unavailable; serving retained events from memory",
      );
      // The ring knows this anchor. It cannot confirm whether SQLite has
      // additional events from another publisher until storage recovers.
      return { ...memory, expired: true };
    }

    if (durable.retryAfterMs !== undefined) {
      return {
        messages: [],
        hasMore: false,
        expired: false,
        retryAfterMs: durable.retryAfterMs,
      };
    }

    // SQLite can miss best-effort writes, and other publishers can have
    // durable rows absent from this ring. Merge both histories up to one page.
    let local = memory.messages;
    let lastLocal = memory.expired ? undefined : decodeCursor(cursor)?.sequence;
    if (memory.expired && !durable.cursorExpired && cursor !== "0") {
      local = [];
      for (const event of buffer?.getAll() ?? []) {
        if (compareCursors(event.cursor, cursor) === 1) {
          local.push(event);
          if (local.length > limit) break;
        } else {
          lastLocal = decodeCursor(event.cursor)?.sequence;
        }
      }
    }
    const messages: HubMessage[] = [];
    let i = 0;
    let j = 0;
    while (
      messages.length < limit &&
      (i < local.length || j < durable.messages.length)
    ) {
      const cached = local[i];
      const stored = durable.messages[j];
      if (
        cached &&
        (!stored || compareCursors(cached.cursor, stored.cursor) === -1)
      ) {
        messages.push(cached);
        i++;
      } else if (stored) {
        messages.push(stored);
        j++;
        if (stored.id === cached?.id) i++;
      }
    }
    const hasMore =
      i < local.length ||
      j < durable.messages.length ||
      durable.hasMore ||
      (local === memory.messages && memory.hasMore);
    let expired = durable.cursorExpired;
    let previous = cursor === "0" ? -1 : decodeCursor(cursor)?.sequence;
    for (const message of messages) {
      const sequence = decodeCursor(message.cursor)?.sequence;
      const fromRing = buffer?.get(message.cursor)?.id === message.id;
      if (
        previous !== undefined &&
        sequence !== undefined &&
        sequence > previous + 1 &&
        // An interleaved remote publication has an independent counter.
        !(fromRing && lastLocal !== undefined && sequence === lastLocal + 1)
      ) {
        expired = true;
        break;
      }
      // Older databases may reset sequence to zero at a process boundary.
      previous = sequence;
      if (fromRing) lastLocal = sequence;
    }
    const lastCursor = messages.at(-1)?.cursor;
    return {
      messages,
      hasMore,
      expired,
      ...(lastCursor !== undefined && { lastCursor }),
    };
  }

  /**
   * Handle reconnection with multiple cursors.
   *
   * @param connectionId - The connection ID
   * @param cursors - Map of channel -> last known cursor
   * @returns Reconnection result with replay info
   */
  handleReconnect(
    connectionId: string,
    cursors: Record<string, string>,
  ): ReconnectAckMessage & { pendingAcksReplayed?: number } {
    const ws = this.connections.get(connectionId);
    if (!ws) {
      return {
        type: "reconnect_ack",
        replayed: {},
        expired: [],
        newCursors: {},
      };
    }

    const pendingAckIdsBefore = new Set(ws.data.pendingAcks.keys());
    let pendingAcksReplayed = 0;

    const replayed: Record<string, number> = {};
    const expired: string[] = [];
    const newCursors: Record<string, string> = {};

    for (const [channelStr, cursor] of Object.entries(cursors)) {
      const channel = parseChannel(channelStr);
      if (!channel) continue;

      // Subscribe to the channel
      const result = this.subscribe(connectionId, channel, cursor);

      if (result.missedMessages) {
        const sent = this.deliverReplayMessages(
          ws,
          channel,
          result.missedMessages,
          cursor,
        );
        replayed[channelStr] = sent;
        for (const message of result.missedMessages.slice(0, sent)) {
          if (pendingAckIdsBefore.delete(message.id)) pendingAcksReplayed++;
        }
        if (sent < result.missedMessages.length) break;
      }
      if (result.expired) expired.push(channelStr);
      if (result.continuation) {
        if (
          !this.sendReplayFrame(ws, {
            type: "replay_continuation",
            channel: channelStr,
            cursor: result.continuation,
            ...(result.retryAfterMs !== undefined && {
              retryAfterMs: result.retryAfterMs,
            }),
            ...(result.expired && { cursorExpired: true }),
          })
        )
          break;
      }

      // Record new cursor
      if (result.cursor) {
        newCursors[channelStr] = result.cursor;
      }
    }

    // Also replay any previously pending acks that weren't acknowledged
    pendingAcksReplayed += this.replayPendingAcks(
      connectionId,
      pendingAckIdsBefore,
    );

    logger.info(
      { connectionId, replayed, expired: expired.length, pendingAcksReplayed },
      "Reconnection handled",
    );

    return {
      type: "reconnect_ack",
      replayed,
      expired,
      newCursors,
      ...(pendingAcksReplayed > 0 && { pendingAcksReplayed }),
    };
  }

  /**
   * Get a connection handle by ID.
   */
  getConnection(connectionId: string): ConnectionHandle | undefined {
    const ws = this.connections.get(connectionId);
    if (!ws) return undefined;

    const cursors: Record<string, string> = {};
    for (const [ch, cursor] of ws.data.subscriptions) {
      if (cursor) cursors[ch] = cursor;
    }

    return {
      connectionId,
      connectedAt: ws.data.connectedAt,
      subscriptions: Array.from(ws.data.subscriptions.keys()),
      lastHeartbeat: ws.data.lastHeartbeat,
      cursors,
      pendingAckCount: ws.data.pendingAcks.size,
    };
  }

  /**
   * Update last heartbeat for a connection.
   */
  updateHeartbeat(connectionId: string): void {
    const ws = this.connections.get(connectionId);
    if (ws) {
      ws.data.lastHeartbeat = new Date();
    }
  }

  /**
   * Get all connections that haven't sent a heartbeat within timeout.
   *
   * @param timeoutMs - Timeout in milliseconds
   * @returns Array of connection IDs
   */
  getDeadConnections(timeoutMs: number): string[] {
    const now = Date.now();
    const dead: string[] = [];

    for (const [connId, ws] of this.connections) {
      if (now - ws.data.lastHeartbeat.getTime() > timeoutMs) {
        dead.push(connId);
      }
    }

    return dead;
  }

  /**
   * Get hub statistics.
   *
   * Note: This is a pure read operation with no side effects.
   * Use resetMessageStats() to reset the message counter if needed.
   */
  getStats(): HubStats {
    const now = Date.now();
    const elapsed = (now - this.lastStatsReset) / 1000; // seconds
    const messagesPerSecond = elapsed > 0 ? this.messageCount / elapsed : 0;

    // Count subscriptions by channel type
    const subscriptionsByChannel: Record<string, number> = {};
    for (const [channelStr, subs] of this.subscribers) {
      const channel = parseChannel(channelStr);
      if (channel) {
        const prefix = getChannelTypePrefix(channel);
        subscriptionsByChannel[prefix] =
          (subscriptionsByChannel[prefix] ?? 0) + subs.size;
      }
    }

    // Get buffer utilization by type
    const bufferUtilization: Record<string, number> = {};
    const bufferCounts: Record<string, { total: number; count: number }> = {};

    for (const [channelStr, buffer] of this.buffers) {
      const channel = parseChannel(channelStr);
      if (channel) {
        const prefix = getChannelTypePrefix(channel);
        const bucket = bufferCounts[prefix] ?? { total: 0, count: 0 };
        bucket.total += buffer.utilization();
        bucket.count += 1;
        bufferCounts[prefix] = bucket;
      }
    }

    for (const [prefix, data] of Object.entries(bufferCounts)) {
      bufferUtilization[prefix] = data.count > 0 ? data.total / data.count : 0;
    }

    // Aggregate event loss telemetry from ring buffers
    let totalCapacityEvictions = 0;
    let totalTtlExpirations = 0;
    let lastDropAt: number | null = null;
    const byChannel: Record<
      string,
      { capacityEvictions: number; ttlExpirations: number }
    > = {};

    for (const [channelStr, buffer] of this.buffers) {
      const stats = buffer.dropStats;
      if (stats.capacityEvictions > 0 || stats.ttlExpirations > 0) {
        const channel = parseChannel(channelStr);
        const prefix = channel ? getChannelTypePrefix(channel) : channelStr;

        const channelStats = byChannel[prefix] ?? {
          capacityEvictions: 0,
          ttlExpirations: 0,
        };
        channelStats.capacityEvictions += stats.capacityEvictions;
        channelStats.ttlExpirations += stats.ttlExpirations;
        byChannel[prefix] = channelStats;
        totalCapacityEvictions += stats.capacityEvictions;
        totalTtlExpirations += stats.ttlExpirations;

        const lastDrop = Math.max(
          stats.lastEvictionAt ?? 0,
          stats.lastExpirationAt ?? 0,
        );
        if (lastDrop > 0 && (lastDropAt === null || lastDrop > lastDropAt)) {
          lastDropAt = lastDrop;
        }
      }
    }

    if (
      this.lastBackpressureDropAt !== null &&
      (lastDropAt === null || this.lastBackpressureDropAt > lastDropAt)
    ) {
      lastDropAt = this.lastBackpressureDropAt;
    }

    return {
      activeConnections: this.connections.size,
      subscriptionsByChannel,
      messagesPerSecond,
      bufferUtilization,
      ackDelivery: {
        pending: [...this.connections.values()].reduce(
          (total, ws) => total + ws.data.pendingAcks.size,
          0,
        ),
        retries: this.ackRetryCount,
        failures: this.ackFailureCount,
        lastFailureAt:
          this.lastAckFailureAt === null
            ? null
            : new Date(this.lastAckFailureAt).toISOString(),
      },
      eventLoss: {
        totalCapacityEvictions,
        totalTtlExpirations,
        totalSendFailures: this.sendFailureCount,
        droppedEvents: this.droppedEventCount,
        slowClientDisconnects: this.slowClientDisconnectCount,
        lastDropAt: lastDropAt ? new Date(lastDropAt).toISOString() : null,
        byChannel,
      },
    };
  }

  /**
   * Reset message statistics counter.
   *
   * Call this after getStats() if you want to start a new measurement period.
   * Returns the stats from the period that was just reset.
   */
  resetMessageStats(): { messageCount: number; elapsedMs: number } {
    const now = Date.now();
    const elapsedMs = now - this.lastStatsReset;
    const messageCount = this.messageCount;

    this.messageCount = 0;
    this.lastStatsReset = now;

    return { messageCount, elapsedMs };
  }

  /**
   * Prune expired entries from all buffers.
   *
   * @returns Total number of entries pruned
   */
  pruneBuffers(): number {
    let total = 0;
    for (const buffer of this.buffers.values()) {
      total += buffer.prune();
    }
    return total;
  }

  /**
   * Remove buffers for channels that have no subscribers and are empty.
   * This prevents unbounded memory growth from accumulated channel buffers.
   *
   * @returns Number of buffers removed
   */
  pruneUnusedBuffers(): number {
    let removed = 0;

    for (const [channelStr, buffer] of this.buffers) {
      // Check if channel has any subscribers
      const subs = this.subscribers.get(channelStr);
      if (subs && subs.size > 0) {
        continue; // Channel still has subscribers, keep buffer
      }

      // Prune expired entries first
      buffer.prune();

      // If buffer is now empty (or was already empty), remove it
      if (buffer.validSize() === 0) {
        this.buffers.delete(channelStr);
        removed++;
      }
    }

    if (removed > 0) {
      logger.debug(
        { buffersRemoved: removed, buffersRemaining: this.buffers.size },
        "Pruned unused channel buffers",
      );
    }

    return removed;
  }

  /**
   * Get memory usage statistics for monitoring.
   */
  getMemoryStats(): {
    connections: number;
    buffers: number;
    subscriberSets: number;
    totalBufferItems: number;
  } {
    let totalBufferItems = 0;
    for (const buffer of this.buffers.values()) {
      totalBufferItems += buffer.size();
    }

    return {
      connections: this.connections.size,
      buffers: this.buffers.size,
      subscriberSets: this.subscribers.size,
      totalBufferItems,
    };
  }

  /**
   * Send a message to a specific connection.
   */
  sendToConnection(connectionId: string, message: ServerMessage): boolean {
    const ws = this.connections.get(connectionId);
    if (!ws) return false;

    return this.sendFrame(ws, serializeServerMessage(message));
  }

  /**
   * Broadcast a message to all connections.
   */
  broadcast(message: ServerMessage): number {
    const json = serializeServerMessage(message);
    let sent = 0;
    let failed = 0;

    for (const ws of this.connections.values()) {
      if (this.sendFrame(ws, json)) {
        sent++;
      } else {
        failed++;
      }
    }

    // Log if there were failures for observability
    if (failed > 0) {
      logger.warn(
        {
          messageType: message.type,
          sent,
          failed,
          total: this.connections.size,
        },
        "Broadcast had send failures",
      );
    }

    return sent;
  }

  /**
   * Get or create a ring buffer for a channel.
   */
  private getOrCreateBuffer(channelStr: string): RingBuffer<HubMessage> {
    let buffer = this.buffers.get(channelStr);
    if (!buffer) {
      // Determine config based on channel type
      const channel = parseChannel(channelStr);
      const prefix = channel ? getChannelTypePrefix(channel) : "default";
      const config = getBufferConfig(prefix);

      // Resume the channel sequence as well as its history on process restart.
      const previous = getDurableChannelHead(channelStr);
      const sequence = previous ? decodeCursor(previous)?.sequence : undefined;
      buffer = new RingBuffer(
        config,
        sequence !== undefined ? sequence + 1 : 0,
      );
      this.buffers.set(channelStr, buffer);
    }
    return buffer;
  }
}

// Singleton hub instance
let hubInstance: WebSocketHub | undefined;

/** Cleanup interval handle */
let cleanupIntervalHandle: ReturnType<typeof setInterval> | null = null;

/** Cleanup interval in milliseconds (default: 5 minutes) */
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Get the singleton WebSocket hub instance.
 */
export function getHub(): WebSocketHub {
  if (!hubInstance) {
    hubInstance = new WebSocketHub();
  }
  return hubInstance;
}

/**
 * Set the hub instance (for testing).
 */
export function setHub(hub: WebSocketHub): void {
  hubInstance = hub;
}

/**
 * Start the periodic hub cleanup job.
 * This prunes expired buffer entries and removes unused channel buffers.
 * Safe to call multiple times - will not create duplicate intervals.
 */
export function startHubCleanupJob(): void {
  if (cleanupIntervalHandle !== null) {
    return; // Already running
  }

  cleanupIntervalHandle = setInterval(() => {
    const hub = hubInstance;
    if (!hub) return;

    // First prune expired entries from all buffers
    const entriesPruned = hub.pruneBuffers();

    // Then remove empty/unused buffers
    const buffersPruned = hub.pruneUnusedBuffers();

    if (entriesPruned > 0 || buffersPruned > 0) {
      const stats = hub.getMemoryStats();
      logger.debug(
        {
          entriesPruned,
          buffersPruned,
          ...stats,
        },
        "Hub cleanup completed",
      );
    }
  }, CLEANUP_INTERVAL_MS);

  // Ensure the interval doesn't prevent process exit
  if (cleanupIntervalHandle.unref) {
    cleanupIntervalHandle.unref();
  }

  logger.info("WebSocket hub cleanup job started");
}

/**
 * Stop the periodic hub cleanup job.
 */
export function stopHubCleanupJob(): void {
  if (cleanupIntervalHandle !== null) {
    clearInterval(cleanupIntervalHandle);
    cleanupIntervalHandle = null;
    logger.info("WebSocket hub cleanup job stopped");
  }
}

/**
 * Reset the hub instance and cleanup job (for testing).
 */
export function resetHub(): void {
  stopHubCleanupJob();
  hubInstance = undefined;
}
