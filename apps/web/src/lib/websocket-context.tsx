import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { useMountedRef } from "../hooks/useMountedRef";
import { useUiStore } from "../stores/ui";
import {
  type ConnectionState,
  type ConnectionStatus,
  calculateBackoff,
  createInitialStatus,
  DEFAULT_BACKOFF_CONFIG,
  getStatusHint,
  shouldRetry,
} from "./websocket/reconnect";

const gatewayToken = import.meta.env["VITE_GATEWAY_TOKEN"]?.trim();
const WS_READY_STATE_OPEN = 1;
const MAX_ACK_BATCH = 256;
const ACK_DELAY_MS = 25;
const MAX_RECENT_MESSAGE_IDS_PER_CHANNEL = 4096;
const MAX_UNCONFIRMED_DELIVERIES = 1000;

// ============================================================================
// Types
// ============================================================================

interface WebSocketContextValue {
  /** Current connection status including state and metadata */
  status: ConnectionStatus;
  /** Send a message over the WebSocket (queued if not connected) */
  send: (message: unknown) => void;
  /** Subscribe to events; reload authoritative state when replay has a gap. */
  subscribe: (
    channel: string,
    handler: (data: unknown) => void,
    onReplayGap?: () => void,
  ) => () => void;
  /** Manually trigger reconnection (after failed state) */
  reconnect: () => void;
  /** Unsubscribe from all channels (useful for cleanup) */
  unsubscribeAll: () => void;
}

interface QueuedMessage {
  message: unknown;
  timestamp: number;
}

interface ChannelSubscription {
  onMessage: (data: unknown) => void;
  onReplayGap?: () => void;
}

interface ChannelListeners {
  handlers: Set<ChannelSubscription>;
  replayGapDetected: boolean;
  /** Keep retry/reconnect deliveries idempotent without retaining all history. */
  recentMessageIds: Set<string>;
}

// ============================================================================
// Context
// ============================================================================

const WebSocketContext = createContext<WebSocketContextValue>({
  status: createInitialStatus(),
  send: () => {},
  subscribe: () => () => {},
  reconnect: () => {},
  unsubscribeAll: () => {},
});

// ============================================================================
// Provider
// ============================================================================

interface WebSocketProviderProps {
  children: ReactNode;
  /** WebSocket URL (defaults to auto-detect based on window.location) */
  url?: string;
  /**
   * Test-only override for the internal message queue instance.
   * Avoids global prototype patching in unit tests.
   */
  __testMessageQueue?: QueuedMessage[];
  /**
   * Test-only override for WebSocket creation.
   * Avoids mutating `globalThis.WebSocket` across concurrently running test files.
   */
  __testCreateWebSocket?: (url: string) => WebSocket;
}

export function WebSocketProvider({
  children,
  url,
  __testMessageQueue,
  __testCreateWebSocket,
}: WebSocketProviderProps) {
  "use no memo";

  const mockMode = useUiStore((state) => state.mockMode);
  const [status, setStatus] = useState<ConnectionStatus>(createInitialStatus());

  // Track component mount status to prevent setState after unmount
  const isMounted = useMountedRef();

  // Refs for mutable state that shouldn't trigger re-renders
  const wsRef = useRef<WebSocket | null>(null);
  const attemptRef = useRef(0);
  const reconnectTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const subscriptionsRef = useRef(new Map<string, ChannelListeners>());
  const cursorsRef = useRef(new Map<string, string>());
  const messageQueueRef = useRef<QueuedMessage[]>(__testMessageQueue ?? []);

  // Build WebSocket URL
  const wsUrlBase =
    url ??
    (typeof window !== "undefined"
      ? `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}/ws`
      : "ws://localhost:3000/ws");
  const wsUrl =
    gatewayToken && wsUrlBase
      ? (() => {
          try {
            const u = new URL(wsUrlBase);
            u.searchParams.set("token", gatewayToken);
            return u.toString();
          } catch {
            return wsUrlBase;
          }
        })()
      : wsUrlBase;

  // Update status helper (guarded against unmount)
  const updateStatus = useCallback(
    (state: ConnectionState, attempt: number = attemptRef.current) => {
      // Guard against setState after unmount
      if (!isMounted.current) return;

      setStatus((prev) => {
        const now = Date.now();
        const nextRetryInMs =
          state === "reconnecting"
            ? calculateBackoff(attempt, DEFAULT_BACKOFF_CONFIG)
            : null;

        return {
          state,
          attempt,
          lastConnectedAt: state === "connected" ? now : prev.lastConnectedAt,
          lastDisconnectedAt:
            state === "disconnected" || state === "reconnecting"
              ? now
              : prev.lastDisconnectedAt,
          nextRetryInMs,
          hint: getStatusHint(
            state,
            attempt,
            DEFAULT_BACKOFF_CONFIG.maxAttempts,
          ),
        };
      });
    },
    [isMounted],
  );

  // Flush queued messages when connected
  const flushQueue = useCallback(() => {
    if (wsRef.current?.readyState !== WS_READY_STATE_OPEN) return;

    const queue = messageQueueRef.current;
    messageQueueRef.current = [];

    for (const { message } of queue) {
      try {
        wsRef.current.send(JSON.stringify(message));
      } catch {
        // Re-queue on failure
        messageQueueRef.current.push({ message, timestamp: Date.now() });
      }
    }
  }, []);

  // Resubscribe to all channels after reconnect
  const resubscribeAll = useCallback(() => {
    if (wsRef.current?.readyState !== WS_READY_STATE_OPEN) return;

    for (const [channel, listeners] of subscriptionsRef.current) {
      listeners.replayGapDetected = false;
      try {
        wsRef.current.send(
          JSON.stringify({
            type: "subscribe",
            channel,
            cursor: cursorsRef.current.get(channel),
          }),
        );
      } catch {
        // Will be handled by message queue
      }
    }
  }, []);

  // Connect function
  const connect = useCallback(() => {
    // Guard against connecting after unmount
    if (!isMounted.current) return;

    if (mockMode) {
      updateStatus("connected", 0);
      return;
    }

    // Clear any pending reconnect
    if (reconnectTimeoutRef.current) {
      clearTimeout(reconnectTimeoutRef.current);
      reconnectTimeoutRef.current = null;
    }

    // Close existing connection if any
    if (wsRef.current) {
      wsRef.current.onclose = null; // Prevent triggering reconnect
      wsRef.current.close();
      wsRef.current = null;
    }

    updateStatus("connecting");

    try {
      const ws = __testCreateWebSocket
        ? __testCreateWebSocket(wsUrl)
        : new WebSocket(wsUrl);

      const pendingAcks = new Set<string>();
      // Keep unconfirmed critical IDs even if a busy channel evicts them from
      // its recent cache. The server applies this same outstanding-ACK cap.
      const unconfirmedDeliveries = new Map<string, ChannelListeners>();
      let ackTimer: ReturnType<typeof setTimeout> | undefined;

      const recoverReplayGap = (listeners: ChannelListeners) => {
        // A paginated replay may report the same missing prefix more than once.
        // Reload once while allowing the retained suffix to continue streaming.
        if (listeners.replayGapDetected) return;
        listeners.replayGapDetected = true;
        listeners.handlers.forEach(({ onReplayGap }) => {
          try {
            onReplayGap?.();
          } catch {
            // One consumer must not prevent other consumers from recovering.
          }
        });
      };

      const flushAcks = () => {
        clearTimeout(ackTimer);
        ackTimer = undefined;
        if (
          pendingAcks.size === 0 ||
          wsRef.current !== ws ||
          ws.readyState !== WS_READY_STATE_OPEN
        )
          return;
        try {
          ws.send(
            JSON.stringify({ type: "ack", messageIds: [...pendingAcks] }),
          );
        } finally {
          pendingAcks.clear();
        }
      };

      const acknowledge = (id: string) => {
        pendingAcks.add(id);
        if (pendingAcks.size >= MAX_ACK_BATCH) {
          flushAcks();
        } else if (ackTimer === undefined) {
          ackTimer = setTimeout(() => {
            try {
              flushAcks();
            } catch {
              // A closing socket cannot receive an acknowledgement.
            }
          }, ACK_DELAY_MS);
        }
      };

      ws.onopen = () => {
        // Guard against setState after unmount
        if (!isMounted.current) return;
        // Guard against stale socket callbacks after reconnect
        if (wsRef.current !== ws) return;

        attemptRef.current = 0;
        updateStatus("connected", 0);

        // Re-subscribe and flush queued messages
        resubscribeAll();
        flushQueue();
      };

      ws.onmessage = (event) => {
        // Guard against callbacks after unmount
        if (!isMounted.current) return;
        // Guard against stale socket callbacks after reconnect
        if (wsRef.current !== ws) return;

        try {
          const data = JSON.parse(event.data) as {
            type?: unknown;
            channel?: unknown;
            cursor?: unknown;
            retryAfterMs?: unknown;
            cursorExpired?: unknown;
            payload?: unknown;
            id?: unknown;
            ackRequired?: unknown;
            redelivered?: unknown;
            acknowledged?: unknown;
            notFound?: unknown;
            message?: {
              id?: unknown;
              channel?: unknown;
              cursor?: unknown;
              payload?: unknown;
            };
          };

          if (data.type === "heartbeat") {
            // The gateway expires connections that receive but never send.
            ws.send(JSON.stringify({ type: "ping", timestamp: Date.now() }));
            return;
          }

          if (data.type === "ack_response") {
            for (const ids of [data.acknowledged, data.notFound]) {
              if (!Array.isArray(ids)) continue;
              for (const id of ids) {
                if (typeof id === "string") unconfirmedDeliveries.delete(id);
              }
            }
            return;
          }

          if (data.type === "replay_continuation") {
            // Release this page's pending ACKs before requesting another page.
            flushAcks();
            const { channel, cursor } = data;
            if (typeof channel !== "string" || typeof cursor !== "string")
              return;
            const listeners = subscriptionsRef.current.get(channel);
            if (!listeners) return;
            cursorsRef.current.set(channel, cursor);
            if (data.cursorExpired === true) recoverReplayGap(listeners);
            const resume = () => {
              if (
                wsRef.current === ws &&
                ws.readyState === WS_READY_STATE_OPEN &&
                subscriptionsRef.current.get(channel) === listeners &&
                cursorsRef.current.get(channel) === cursor
              ) {
                ws.send(JSON.stringify({ type: "subscribe", channel, cursor }));
              }
            };
            if (
              typeof data.retryAfterMs === "number" &&
              data.retryAfterMs > 0
            ) {
              setTimeout(resume, data.retryAfterMs);
            } else {
              resume();
            }
            return;
          }

          if (data.type === "subscribed") {
            flushAcks();
            if (typeof data.channel === "string") {
              const listeners = subscriptionsRef.current.get(data.channel);
              if (!listeners) return;
              // The gateway sends missed messages before this confirmation.
              // An empty channel has no head yet; "0" replays its first events.
              cursorsRef.current.set(
                data.channel,
                typeof data.cursor === "string" ? data.cursor : "0",
              );
              if (data.cursorExpired === true) recoverReplayGap(listeners);
              listeners.replayGapDetected = false;
            }
            return;
          }
          if (data.type === "unsubscribed" || data.type === "error") {
            return;
          }

          // Hub envelope: { type: "message", message: HubMessage, ackRequired? }
          const hubMessage = data.message;
          if (
            data.type === "message" &&
            hubMessage &&
            typeof hubMessage.channel === "string"
          ) {
            const channel = hubMessage.channel;

            const listeners = subscriptionsRef.current.get(channel);
            const messageId =
              typeof hubMessage.id === "string" ? hubMessage.id : undefined;
            const duplicate =
              messageId !== undefined &&
              (listeners?.recentMessageIds.has(messageId) ||
                (listeners !== undefined &&
                  unconfirmedDeliveries.get(messageId) === listeners));

            if (listeners && !duplicate) {
              if (messageId !== undefined) {
                listeners.recentMessageIds.add(messageId);
                if (
                  listeners.recentMessageIds.size >
                  MAX_RECENT_MESSAGE_IDS_PER_CHANNEL
                ) {
                  const oldest = listeners.recentMessageIds
                    .values()
                    .next().value;
                  if (oldest !== undefined)
                    listeners.recentMessageIds.delete(oldest);
                }
              }
              // An ACK retry may arrive after newer events. Reprocessing it
              // would duplicate notifications and move reconnect behind work
              // the browser already received. It still needs an ACK below.
              if (
                data.redelivered !== true &&
                typeof hubMessage.cursor === "string"
              ) {
                cursorsRef.current.set(channel, hubMessage.cursor);
              }
              listeners.handlers.forEach(({ onMessage }) => {
                try {
                  onMessage(hubMessage.payload ?? hubMessage);
                } catch {
                  // Handler error, don't propagate
                }
              });
            }

            if (data.ackRequired === true && messageId !== undefined) {
              if (listeners) {
                // A protocol-violating peer must not make this map unbounded.
                if (
                  unconfirmedDeliveries.size >= MAX_UNCONFIRMED_DELIVERIES &&
                  !unconfirmedDeliveries.has(messageId)
                ) {
                  flushAcks();
                  ws.close(4008, "Unconfirmed delivery capacity exceeded");
                  return;
                }
                unconfirmedDeliveries.set(messageId, listeners);
              }
              acknowledge(messageId);
            }

            return;
          }

          // Route message to subscribers
          if (
            typeof data.channel === "string" &&
            subscriptionsRef.current.has(data.channel)
          ) {
            const handlers = subscriptionsRef.current.get(data.channel);
            handlers?.handlers.forEach(({ onMessage }) => {
              try {
                onMessage(data.payload ?? data);
              } catch {
                // Handler error, don't propagate
              }
            });
          }

          // Handle ack requirement
          if (data.ackRequired === true && typeof data.id === "string") {
            acknowledge(data.id);
          }
        } catch {
          // Invalid message format, ignore
        }
      };

      ws.onclose = (event) => {
        clearTimeout(ackTimer);
        pendingAcks.clear();
        unconfirmedDeliveries.clear();
        // Guard against stale socket callbacks after reconnect
        if (wsRef.current !== ws) return;
        wsRef.current = null;

        // Guard against callbacks after unmount
        if (!isMounted.current) return;

        // Don't reconnect on clean close
        if (event.code === 1000) {
          updateStatus("disconnected", 0);
          return;
        }

        // Check if we should retry
        if (shouldRetry(attemptRef.current, DEFAULT_BACKOFF_CONFIG)) {
          updateStatus("reconnecting", attemptRef.current);
          const delay = calculateBackoff(
            attemptRef.current,
            DEFAULT_BACKOFF_CONFIG,
          );

          reconnectTimeoutRef.current = setTimeout(() => {
            attemptRef.current++;
            connect();
          }, delay);
        } else {
          updateStatus("failed", attemptRef.current);
        }
      };

      ws.onerror = () => {
        // Guard against stale socket callbacks after reconnect
        if (wsRef.current !== ws) return;
        // Error handling is done in onclose
      };

      wsRef.current = ws;
    } catch {
      updateStatus("failed", attemptRef.current);
    }
  }, [
    isMounted,
    mockMode,
    wsUrl,
    updateStatus,
    resubscribeAll,
    flushQueue,
    __testCreateWebSocket,
  ]);

  // Manual reconnect (from failed state)
  const reconnect = useCallback(() => {
    attemptRef.current = 0;
    connect();
  }, [connect]);

  // Send message
  const send = useCallback(
    (message: unknown) => {
      if (mockMode) {
        return;
      }

      if (wsRef.current?.readyState === WS_READY_STATE_OPEN) {
        try {
          wsRef.current.send(JSON.stringify(message));
          return;
        } catch {
          // Fall through to queue
        }
      }

      // Queue message for later
      messageQueueRef.current.push({ message, timestamp: Date.now() });
    },
    [mockMode],
  );

  // Subscribe to channel
  const subscribe = useCallback(
    (
      channel: string,
      handler: (data: unknown) => void,
      onReplayGap?: () => void,
    ) => {
      // Add to subscriptions
      const firstSubscriber = !subscriptionsRef.current.has(channel);
      if (firstSubscriber) {
        subscriptionsRef.current.set(channel, {
          handlers: new Set(),
          replayGapDetected: false,
          recentMessageIds: new Set(),
        });
      }
      const subscription: ChannelSubscription = {
        onMessage: handler,
        ...(onReplayGap && { onReplayGap }),
      };
      subscriptionsRef.current.get(channel)?.handlers.add(subscription);

      // Send subscribe message if connected
      if (
        firstSubscriber &&
        wsRef.current?.readyState === WS_READY_STATE_OPEN
      ) {
        try {
          wsRef.current.send(JSON.stringify({ type: "subscribe", channel }));
        } catch {
          // Will be handled on reconnect
        }
      }

      // Return unsubscribe function
      return () => {
        const listeners = subscriptionsRef.current.get(channel);
        listeners?.handlers.delete(subscription);

        // Unsubscribe from channel if no more handlers
        if (listeners?.handlers.size === 0) {
          subscriptionsRef.current.delete(channel);
          cursorsRef.current.delete(channel);
          if (wsRef.current?.readyState === WS_READY_STATE_OPEN) {
            try {
              wsRef.current.send(
                JSON.stringify({ type: "unsubscribe", channel }),
              );
            } catch {
              // Ignore unsubscribe errors
            }
          }
        }
      };
    },
    [],
  );

  // Unsubscribe from all channels
  const unsubscribeAll = useCallback(() => {
    const channels = Array.from(subscriptionsRef.current.keys());
    subscriptionsRef.current.clear();
    cursorsRef.current.clear();

    if (wsRef.current?.readyState === WS_READY_STATE_OPEN) {
      for (const channel of channels) {
        try {
          wsRef.current.send(JSON.stringify({ type: "unsubscribe", channel }));
        } catch {
          // Ignore errors during cleanup
        }
      }
    }
  }, []);

  // Initialize connection on mount
  useEffect(() => {
    connect();

    return () => {
      // Clear reconnect timeout
      if (reconnectTimeoutRef.current) {
        clearTimeout(reconnectTimeoutRef.current);
      }

      // Close connection
      if (wsRef.current) {
        wsRef.current.onclose = null; // Prevent reconnect
        wsRef.current.close();
        wsRef.current = null;
      }

      // Mounted listeners survive endpoint or mock-mode changes. Cursors and
      // outbound messages belong to the previous connection configuration.
      cursorsRef.current.clear();
      for (const listeners of subscriptionsRef.current.values()) {
        listeners.recentMessageIds.clear();
      }
      messageQueueRef.current = [];
    };
  }, [connect]);

  const value: WebSocketContextValue = {
    status,
    send,
    subscribe,
    reconnect,
    unsubscribeAll,
  };

  return (
    <WebSocketContext.Provider value={value}>
      {children}
    </WebSocketContext.Provider>
  );
}

// ============================================================================
// Hooks
// ============================================================================

/**
 * Get the full WebSocket context including send/subscribe functions.
 */
export function useWebSocket() {
  return useContext(WebSocketContext);
}

/**
 * Get just the WebSocket connection status (for UI indicators).
 * @deprecated Use useWebSocket().status instead for new code.
 */
export function useWebSocketState() {
  const { status } = useContext(WebSocketContext);
  return {
    connected: status.state === "connected",
    connectionHint: status.hint,
    state: status.state,
    attempt: status.attempt,
    nextRetryInMs: status.nextRetryInMs,
  };
}
