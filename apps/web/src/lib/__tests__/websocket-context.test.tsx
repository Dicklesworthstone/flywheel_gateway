/**
 * Tests for WebSocketProvider stale callback guards.
 *
 * Regression: bd-26wr9 — ensure callbacks from a replaced WebSocket instance
 * (e.g. late onopen) do not mutate provider state or interfere with the
 * active connection.
 */

import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import "@testing-library/jest-dom";
import { NotificationCenter } from "../../components/notifications/NotificationCenter";
import type { OutputLine } from "../../components/VirtualizedOutput";
import {
  type Notification,
  useNotificationSubscription,
} from "../../hooks/useNotifications";
import { AgentsPage } from "../../pages/Agents";
import { useUiStore } from "../../stores/ui";
import { useWebSocket, WebSocketProvider } from "../websocket-context";

// Wrap in try-catch to avoid errors when running with other test files that already registered
try {
  GlobalRegistrator.register();
} catch {
  // Already registered by another test file
}

class MockWebSocket {
  static instances: MockWebSocket[] = [];

  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  url: string;
  readyState = MockWebSocket.CONNECTING;
  sent: string[] = [];

  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    // Intentionally do not invoke onclose automatically; the provider registers
    // reconnection timers on close, which we don't want in unit tests.
    this.readyState = MockWebSocket.CLOSED;
  }

  open(): void {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  receive(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  deliver(channel: string, payload: unknown): void {
    this.onmessage?.({
      data: JSON.stringify({
        type: "message",
        message: { id: crypto.randomUUID(), channel, payload },
      }),
    });
  }
}

const createTestWebSocket = (url: string) =>
  new MockWebSocket(url) as unknown as WebSocket;

describe("WebSocketProvider", () => {
  beforeEach(() => {
    // Ensure mock mode is disabled for these tests
    useUiStore.getState().setMockMode(false);

    MockWebSocket.instances = [];
  });

  const createWebSocket = (url: string) =>
    new MockWebSocket(url) as unknown as WebSocket;

  it("does not queue messages in mock mode", () => {
    useUiStore.getState().setMockMode(true);

    const testQueue = [] as Array<{ message: unknown; timestamp: number }>;
    Object.defineProperty(testQueue, "push", {
      value: () => {
        throw new Error("Unexpected queue push");
      },
    });

    let api: ReturnType<typeof useWebSocket> | null = null;

    function Probe() {
      api = useWebSocket();
      return null;
    }

    const { unmount } = render(
      <WebSocketProvider
        url="ws://example.test/ws"
        __testCreateWebSocket={createWebSocket}
        __testMessageQueue={testQueue}
      >
        <Probe />
      </WebSocketProvider>,
    );

    expect(() => {
      act(() => {
        api?.send({ type: "ping" });
      });
    }).not.toThrow();

    expect(MockWebSocket.instances).toHaveLength(0);
    unmount();
  });

  it("ignores stale onopen callbacks after reconnect", () => {
    let api: ReturnType<typeof useWebSocket> | null = null;

    function Probe() {
      api = useWebSocket();
      return <div data-testid="state">{api.status.state}</div>;
    }

    const { getByTestId, unmount } = render(
      <WebSocketProvider
        url="ws://example.test/ws"
        __testCreateWebSocket={createWebSocket}
      >
        <Probe />
      </WebSocketProvider>,
    );

    expect(MockWebSocket.instances).toHaveLength(1);
    const ws1 = MockWebSocket.instances[0]!;

    act(() => {
      api?.reconnect();
    });

    expect(getByTestId("state").textContent).toBe("connecting");
    expect(MockWebSocket.instances).toHaveLength(2);
    const ws2 = MockWebSocket.instances[1]!;

    // Stale socket opens late; should not flip provider state to connected.
    ws1.readyState = MockWebSocket.OPEN;
    act(() => {
      ws1.onopen?.();
    });
    expect(getByTestId("state").textContent).toBe("connecting");

    // Active socket opens; should connect and be used for sends.
    ws2.readyState = MockWebSocket.OPEN;
    act(() => {
      ws2.onopen?.();
    });
    expect(getByTestId("state").textContent).toBe("connected");

    act(() => {
      api?.send({ type: "ping" });
    });

    expect(ws2.sent.map((m) => JSON.parse(m))).toContainEqual({ type: "ping" });
    unmount();
  });

  it("recovers a retention gap once per catch-up while preserving replay and socket guards", () => {
    let api!: ReturnType<typeof useWebSocket>;
    function Probe() {
      api = useWebSocket();
      return null;
    }
    const view = render(
      <WebSocketProvider
        url="ws://example.test/ws"
        __testCreateWebSocket={createWebSocket}
      >
        <Probe />
      </WebSocketProvider>,
    );
    const socket = MockWebSocket.instances[0]!;
    act(() => socket.open());
    const onMessage = mock((_payload: unknown) => {});
    const recover = mock(() => {});
    const recoverOther = mock(() => {});
    const channel = "agent:output:agent-one";
    const stop = api.subscribe(channel, onMessage, recover);
    api.subscribe(
      channel,
      () => {},
      () => {
        throw new Error("Consumer failed");
      },
    );
    api.subscribe(channel, () => {}, recoverOther);

    socket.receive({ type: "subscribed", channel, cursor: "before" });
    socket.receive({
      type: "subscribed",
      channel: "unknown",
      cursorExpired: true,
    });
    expect(recover).not.toHaveBeenCalled();
    socket.receive({
      type: "replay_continuation",
      channel,
      cursor: "page-1",
      cursorExpired: true,
    });
    socket.receive({
      type: "replay_continuation",
      channel,
      cursor: "page-2",
      cursorExpired: true,
    });
    socket.deliver(channel, "retained output");
    socket.receive({
      type: "subscribed",
      channel,
      cursor: "head",
      cursorExpired: true,
    });
    expect(recover).toHaveBeenCalledTimes(1);
    expect(recoverOther).toHaveBeenCalledTimes(1);
    expect(onMessage.mock.calls).toEqual([["retained output"]]);
    expect(socket.sent.map((frame) => JSON.parse(frame))).toContainEqual({
      type: "subscribe",
      channel,
      cursor: "page-2",
    });

    // A new gap on the same connection still needs its own replacement snapshot.
    stop();
    socket.receive({
      type: "subscribed",
      channel,
      cursor: "new-head",
      cursorExpired: true,
    });
    expect(recover).toHaveBeenCalledTimes(1);
    expect(recoverOther).toHaveBeenCalledTimes(2);
    act(() => api.reconnect());
    socket.receive({
      type: "subscribed",
      channel,
      cursor: "stale",
      cursorExpired: true,
    });
    expect(recoverOther).toHaveBeenCalledTimes(2);
    const nextSocket = MockWebSocket.instances[1]!;
    act(() => nextSocket.open());
    expect(nextSocket.sent.map((frame) => JSON.parse(frame))).toEqual([
      { type: "subscribe", channel, cursor: "new-head" },
    ]);
    api.unsubscribeAll();
    nextSocket.receive({ type: "subscribed", channel, cursorExpired: true });
    expect(recoverOther).toHaveBeenCalledTimes(2);
    view.unmount();
  });

  it("routes hub messages and batches acknowledgements before the next catch-up page", async () => {
    let api: ReturnType<typeof useWebSocket> | null = null;
    let lastPayload: unknown = null;

    function Probe() {
      api = useWebSocket();
      return null;
    }

    const { unmount } = render(
      <WebSocketProvider
        url="ws://example.test/ws"
        __testCreateWebSocket={createWebSocket}
      >
        <Probe />
      </WebSocketProvider>,
    );

    expect(MockWebSocket.instances).toHaveLength(1);
    const ws = MockWebSocket.instances[0]!;

    act(() => {
      api?.subscribe("system:dcg", (payload) => {
        lastPayload = payload;
      });
    });

    ws.readyState = MockWebSocket.OPEN;
    act(() => {
      ws.onopen?.();
    });

    // Ensure the subscribe command was sent.
    expect(ws.sent.map((m) => JSON.parse(m))).toContainEqual({
      type: "subscribe",
      channel: "system:dcg",
    });

    act(() => {
      ws.onmessage?.({
        data: JSON.stringify({
          type: "message",
          ackRequired: true,
          message: {
            id: "msg_123",
            channel: "system:dcg",
            payload: { ok: true },
            type: "dcg.warn",
            timestamp: new Date().toISOString(),
          },
        }),
      });
    });

    expect(lastPayload).toEqual({ ok: true });
    await waitFor(() => {
      expect(ws.sent.map((m) => JSON.parse(m))).toContainEqual({
        type: "ack",
        messageIds: ["msg_123"],
      });
    });
    ws.receive({
      type: "ack_response",
      acknowledged: ["msg_123"],
      notFound: [],
    });
    ws.sent.length = 0;
    const ids = Array.from({ length: 1000 }, (_, i) => `replay-${i}`);
    act(() => {
      for (const id of ids) {
        ws.onmessage?.({
          data: JSON.stringify({
            type: "message",
            ackRequired: true,
            message: { id, channel: "system:dcg" },
          }),
        });
      }
      ws.onmessage?.({
        data: JSON.stringify({
          type: "replay_continuation",
          channel: "system:dcg",
          cursor: "page-end",
        }),
      });
    });
    const frames = ws.sent.map((m) => JSON.parse(m));
    expect(frames.at(-1)).toEqual({
      type: "subscribe",
      channel: "system:dcg",
      cursor: "page-end",
    });
    const acks = frames.filter((f) => f.type === "ack");
    expect(acks).toHaveLength(4);
    expect(acks.flatMap((f) => f.messageIds)).toEqual(ids);
    ws.receive({ type: "ack_response", acknowledged: ids, notFound: [] });

    // An ACK queued by the old socket cannot leak onto its replacement.
    ws.sent.length = 0;
    act(() => {
      ws.onmessage?.({
        data: JSON.stringify({
          type: "message",
          ackRequired: true,
          message: { id: "old", channel: "system:dcg" },
        }),
      });
      api?.reconnect();
      MockWebSocket.instances[1]?.open();
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(
      [...ws.sent, ...MockWebSocket.instances[1]!.sent].map(
        (s) => JSON.parse(s).type,
      ),
    ).not.toContain("ack");

    // Sanity check: API was captured from the provider.
    expect(api).not.toBeNull();
    unmount();
  });

  it("acknowledges timed redelivery without repeating effects or regressing reconnect cursors", async () => {
    let api!: ReturnType<typeof useWebSocket>;
    function Probe() {
      api = useWebSocket();
      return null;
    }
    const view = render(
      <WebSocketProvider
        url="ws://example.test/ws"
        __testCreateWebSocket={createWebSocket}
      >
        <Probe />
      </WebSocketProvider>,
    );
    const socket = MockWebSocket.instances[0]!;
    act(() => socket.open());
    const handler = mock((_payload: unknown) => {});
    api.subscribe("system:dcg", handler);
    const frame = (id: string, cursor: string) => ({
      type: "message",
      ackRequired: true,
      message: { id, channel: "system:dcg", cursor, payload: { id } },
    });
    socket.receive(frame("earlier", "cursor-1"));
    socket.receive(frame("later", "cursor-2"));
    await waitFor(() =>
      expect(socket.sent.map((data) => JSON.parse(data))).toContainEqual({
        type: "ack",
        messageIds: ["earlier", "later"],
      }),
    );
    socket.sent.length = 0;
    socket.receive(frame("earlier", "cursor-1"));
    await waitFor(() =>
      expect(socket.sent.map((data) => JSON.parse(data))).toContainEqual({
        type: "ack",
        messageIds: ["earlier"],
      }),
    );
    expect(handler.mock.calls).toEqual([
      [{ id: "earlier" }],
      [{ id: "later" }],
    ]);

    act(() => api.reconnect());
    const next = MockWebSocket.instances[1]!;
    act(() => next.open());
    expect(next.sent.map((data) => JSON.parse(data))).toContainEqual({
      type: "subscribe",
      channel: "system:dcg",
      cursor: "cursor-2",
    });
    next.receive(frame("later", "cursor-2"));
    expect(handler).toHaveBeenCalledTimes(2);
    await waitFor(() =>
      expect(next.sent.map((data) => JSON.parse(data))).toContainEqual({
        type: "ack",
        messageIds: ["later"],
      }),
    );
    view.unmount();
  });

  it("scopes delivery deduplication to active channels and releases it on unsubscribe", () => {
    let api!: ReturnType<typeof useWebSocket>;
    function Probe() {
      api = useWebSocket();
      return null;
    }
    const view = render(
      <WebSocketProvider
        url="ws://example.test/ws"
        __testCreateWebSocket={createWebSocket}
      >
        <Probe />
      </WebSocketProvider>,
    );
    const socket = MockWebSocket.instances[0]!;
    act(() => socket.open());
    const handler = mock((_payload: unknown) => {});
    const deliver = (channel: string, id = "same-id") =>
      socket.receive({
        type: "message",
        message: { id, channel, payload: channel },
      });
    const stop = api.subscribe("system:dcg", handler);
    api.subscribe("system:health", handler);
    deliver("system:dcg");
    deliver("system:health");
    deliver("system:dcg");
    expect(handler.mock.calls).toEqual([["system:dcg"], ["system:health"]]);
    stop();
    api.subscribe("system:dcg", handler);
    deliver("system:dcg");
    expect(handler).toHaveBeenCalledTimes(3);
    api.unsubscribeAll();
    api.subscribe("system:health", handler);
    deliver("system:health");
    expect(handler).toHaveBeenCalledTimes(4);
    // A sustained stream remains bounded, and recent frames still deduplicate.
    for (let i = 0; i < 5000; i++) deliver("system:health", `event-${i}`);
    deliver("system:health", "event-4999");
    expect(handler).toHaveBeenCalledTimes(5004);
    view.unmount();
  });

  it("retains unconfirmed critical identities across a busy stream and never advances a redelivery cursor", () => {
    let api!: ReturnType<typeof useWebSocket>;
    function Probe() {
      api = useWebSocket();
      return null;
    }
    const view = render(
      <WebSocketProvider
        url="ws://example.test/ws"
        __testCreateWebSocket={createWebSocket}
      >
        <Probe />
      </WebSocketProvider>,
    );
    const socket = MockWebSocket.instances[0]!;
    act(() => socket.open());
    const handler = mock((_payload: unknown) => {});
    api.subscribe("system:dcg", handler);
    const critical = {
      type: "message",
      ackRequired: true,
      message: {
        id: "critical",
        channel: "system:dcg",
        cursor: "old",
        payload: "approval",
      },
    };
    socket.receive(critical);
    for (let i = 0; i < 5000; i++) {
      socket.receive({
        type: "message",
        message: {
          id: `busy-${i}`,
          channel: "system:dcg",
          cursor: `cursor-${i}`,
          payload: i,
        },
      });
    }
    socket.receive({ ...critical, redelivered: true });
    expect(handler).toHaveBeenCalledTimes(5001);
    // An unseen retry is still delivered, but cannot move the replay frontier.
    socket.receive({
      type: "message",
      redelivered: true,
      message: {
        id: "unseen",
        channel: "system:dcg",
        cursor: "older",
        payload: "late approval",
      },
    });
    expect(handler.mock.calls.at(-1)).toEqual(["late approval"]);
    act(() => api.reconnect());
    const next = MockWebSocket.instances[1]!;
    act(() => next.open());
    expect(next.sent.map((data) => JSON.parse(data))).toContainEqual({
      type: "subscribe",
      channel: "system:dcg",
      cursor: "cursor-4999",
    });
    view.unmount();
  });

  it("resumes each active channel from its last confirmed position", () => {
    let api!: ReturnType<typeof useWebSocket>;
    const onMessage = mock((_payload: unknown) => {});
    function Probe() {
      api = useWebSocket();
      return null;
    }

    const view = render(
      <WebSocketProvider
        url="ws://example.test/ws"
        __testCreateWebSocket={createWebSocket}
      >
        <Probe />
      </WebSocketProvider>,
    );
    const first = MockWebSocket.instances[0]!;
    act(() => first.open());
    const stop = api.subscribe("system:dcg", onMessage);
    const stopSecondListener = api.subscribe("system:dcg", () => {});
    api.subscribe("user:notifications:operator", onMessage);
    api.subscribe("system:health", onMessage);
    const subscribeFrames = first.sent.map((frame) => JSON.parse(frame));
    expect(subscribeFrames).toHaveLength(3);
    const frame = (socket: MockWebSocket, value: unknown) =>
      socket.onmessage?.({ data: JSON.stringify(value) });
    frame(first, { type: "subscribed", channel: "system:dcg", cursor: "c1" });
    frame(first, {
      type: "subscribed",
      channel: "user:notifications:operator",
    });
    frame(first, {
      type: "subscribed",
      channel: "system:health",
      cursor: "health-head",
    });
    frame(first, {
      type: "message",
      message: { channel: "system:dcg", cursor: "c2", payload: "before" },
    });
    frame(first, { type: "heartbeat", serverTime: 42 });
    expect(JSON.parse(first.sent.at(-1)!)).toEqual({
      type: "ping",
      timestamp: expect.any(Number),
    });
    stopSecondListener();
    act(() => api.reconnect());
    frame(first, {
      type: "message",
      message: { channel: "system:dcg", cursor: "stale", payload: "late" },
    });
    const second = MockWebSocket.instances[1]!;
    act(() => second.open());
    expect(second.sent.map((item) => JSON.parse(item))).toEqual([
      { type: "subscribe", channel: "system:dcg", cursor: "c2" },
      {
        type: "subscribe",
        channel: "user:notifications:operator",
        cursor: "0",
      },
      { type: "subscribe", channel: "system:health", cursor: "health-head" },
    ]);
    frame(second, {
      type: "message",
      message: { channel: "system:dcg", cursor: "c3", payload: "replayed" },
    });
    frame(second, {
      type: "replay_continuation",
      channel: "system:dcg",
      cursor: "c3",
    });
    expect(JSON.parse(second.sent.at(-1)!)).toEqual({
      type: "subscribe",
      channel: "system:dcg",
      cursor: "c3",
    });
    expect(onMessage.mock.calls).toEqual([["before"], ["replayed"]]);
    stop();
    api.subscribe("system:dcg", onMessage);
    act(() => api.reconnect());
    const third = MockWebSocket.instances[2]!;
    act(() => third.open());
    expect(third.sent.map((item) => JSON.parse(item))).toContainEqual({
      type: "subscribe",
      channel: "system:dcg",
    });
    view.unmount();
  });
});

describe("notification subscriptions", () => {
  beforeEach(() => {
    useUiStore.getState().setMockMode(false);
    MockWebSocket.instances = [];
  });

  afterEach(cleanup);

  it("keeps one shared subscription across callback changes and reconnects", () => {
    let api: ReturnType<typeof useWebSocket> | undefined;
    const first = mock((_notification: Notification) => {});
    const latest = mock((_notification: Notification) => {});
    function Probe({
      onNotification,
    }: {
      onNotification: (notification: Notification) => void;
    }) {
      api = useWebSocket();
      const { connected, lastNotification } = useNotificationSubscription(
        "operator",
        onNotification,
      );
      return (
        <div>
          <span data-testid="notification-connected">{String(connected)}</span>
          <span data-testid="notification-title">
            {lastNotification?.title}
          </span>
        </div>
      );
    }
    const tree = (callback: (notification: Notification) => void) => (
      <WebSocketProvider
        url="ws://example.test/ws"
        __testCreateWebSocket={createTestWebSocket}
      >
        <Probe onNotification={callback} />
      </WebSocketProvider>
    );

    const view = render(tree(first));
    const socket = MockWebSocket.instances[0]!;
    act(() => socket.open());
    view.rerender(tree(latest));
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(socket.sent.map((message) => JSON.parse(message))).toEqual([
      { type: "subscribe", channel: "user:notifications:operator" },
    ]);

    act(() => {
      socket.deliver("user:notifications:operator", {
        id: "notification-1",
        recipientId: "operator",
        title: "Agent completed",
      });
    });
    expect(view.getByTestId("notification-title").textContent).toBe(
      "Agent completed",
    );
    expect(first).not.toHaveBeenCalled();
    expect(latest).toHaveBeenCalledTimes(1);

    act(() => api?.reconnect());
    expect(view.getByTestId("notification-connected").textContent).toBe(
      "false",
    );
    const nextSocket = MockWebSocket.instances[1]!;
    act(() => nextSocket.open());
    expect(
      nextSocket.sent.map((message) => JSON.parse(message)),
    ).toContainEqual({
      type: "subscribe",
      channel: "user:notifications:operator",
    });
    act(() => {
      nextSocket.deliver("user:notifications:operator", {
        id: "notification-2",
        recipientId: "operator",
        title: "Agent restarted",
      });
    });
    expect(view.getByTestId("notification-title").textContent).toBe(
      "Agent restarted",
    );
    expect(latest).toHaveBeenCalledTimes(2);
  });
});

describe("notification snapshot recovery", () => {
  let originalFetch: typeof fetch;
  let notifications: Notification[];
  let requests: string[];

  beforeEach(() => {
    useUiStore.getState().setMockMode(false);
    MockWebSocket.instances = [];
    originalFetch = globalThis.fetch;
    notifications = [];
    requests = [];
    globalThis.fetch = mock((input: RequestInfo | URL) => {
      requests.push(String(input));
      return Promise.resolve(
        Response.json({
          data: notifications,
          total: notifications.length,
          unreadCount: notifications.length,
          hasMore: false,
        }),
      );
    }) as typeof fetch;
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
  });

  it("reloads the notification list and unread count when retained events cannot fill the gap", async () => {
    const view = render(
      <WebSocketProvider
        url="ws://example.test/ws"
        __testCreateWebSocket={createTestWebSocket}
      >
        <NotificationCenter userId="operator" />
      </WebSocketProvider>,
    );
    const socket = MockWebSocket.instances[0]!;
    act(() => socket.open());
    fireEvent.click(view.getByRole("button", { name: "Notifications" }));
    await waitFor(() =>
      expect(view.getByText("You're all caught up!")).toBeTruthy(),
    );
    const listRequests = requests.filter((url) =>
      url.includes("limit=20"),
    ).length;
    const countRequests = requests.filter(
      (url) => url.includes("limit=1&") || url.endsWith("limit=1"),
    ).length;
    notifications = [
      {
        id: "missed-notification",
        type: "system.info",
        category: "system",
        priority: "high",
        title: "Recovered missed notification",
        body: "This notification is no longer present in WebSocket retention.",
        recipientId: "operator",
        source: { type: "system" },
        status: "sent",
        channels: ["in_app"],
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    act(() =>
      socket.receive({
        type: "subscribed",
        channel: "user:notifications:operator",
        cursor: "notification-head",
        cursorExpired: true,
      }),
    );
    await waitFor(() =>
      expect(view.getByText("Recovered missed notification")).toBeTruthy(),
    );
    expect(
      view.getByRole("button", { name: "Notifications (panel open)" }),
    ).toHaveTextContent("1");
    expect(requests.filter((url) => url.includes("limit=20"))).toHaveLength(
      listRequests + 1,
    );
    expect(
      requests.filter(
        (url) => url.includes("limit=1&") || url.endsWith("limit=1"),
      ),
    ).toHaveLength(countRequests + 1);
    expect(MockWebSocket.instances).toHaveLength(1);
  });
});

describe("live agent console", () => {
  let originalFetch: typeof globalThis.fetch;
  let queryClient: QueryClient;
  let requests: string[];
  let output: Array<Record<string, unknown>>;
  let resolveOutput: ((response: Response) => void) | undefined;
  let deferOutput: boolean;

  const agents = ["agent-one", "agent-two"].map((agentId) => ({
    agentId,
    name: agentId,
    state: "ready",
    driver: "sdk",
    model: "claude-sonnet",
    createdAt: "2026-01-01T00:00:00.000Z",
    lastActivityAt: "2026-01-01T00:00:00.000Z",
  }));
  let agentSnapshot = agents;

  beforeEach(() => {
    useUiStore.getState().setMockMode(false);
    MockWebSocket.instances = [];
    originalFetch = globalThis.fetch;
    requests = [];
    output = [];
    deferOutput = false;
    resolveOutput = undefined;
    agentSnapshot = agents.map((agent) => ({ ...agent }));
    queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, gcTime: 0 },
        mutations: { retry: false },
      },
    });
    globalThis.fetch = mock((input: RequestInfo | URL) => {
      const url = String(input);
      requests.push(url);
      if (url === "/api/agents")
        return Promise.resolve(Response.json({ data: agentSnapshot }));
      if (url.includes("/output?")) {
        if (deferOutput) {
          return new Promise<Response>((resolve) => {
            resolveOutput = resolve;
          });
        }
        return Promise.resolve(Response.json({ data: output }));
      }
      return Promise.resolve(Response.json({ data: [] }));
    }) as typeof fetch;
  });

  afterEach(() => {
    cleanup();
    queryClient.clear();
    globalThis.fetch = originalFetch;
  });

  function renderAgents() {
    let api: ReturnType<typeof useWebSocket> | undefined;
    function Probe() {
      api = useWebSocket();
      return <AgentsPage />;
    }
    const view = render(
      <QueryClientProvider client={queryClient}>
        <WebSocketProvider
          url="ws://example.test/ws"
          __testCreateWebSocket={createTestWebSocket}
        >
          <Probe />
        </WebSocketProvider>
      </QueryClientProvider>,
    );
    return { ...view, reconnect: () => api?.reconnect() };
  }

  it("renders streamed text and lifecycle changes without a request per token", async () => {
    const view = renderAgents();
    const socket = MockWebSocket.instances[0]!;
    act(() => socket.open());
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    await waitFor(() =>
      expect(socket.sent.map((message) => JSON.parse(message))).toContainEqual({
        type: "subscribe",
        channel: "agent:output:agent-one",
      }),
    );
    const outputRequestCount = requests.filter((url) =>
      url.includes("/output?"),
    ).length;
    const metadata = { partial: true, messageId: "message-1", blockIndex: 0 };

    act(() => {
      socket.deliver("agent:output:agent-one", {
        sequence: 1,
        content: "Hello",
        type: "text",
        metadata,
      });
      socket.deliver("agent:output:agent-one", {
        sequence: 2,
        content: " world",
        type: "text",
        metadata,
      });
      socket.deliver("agent:output:agent-one", {
        sequence: 2,
        content: " world",
        type: "text",
        metadata,
      });
      socket.deliver("agent:output:agent-one", {
        sequence: 3,
        content: { tool: "read_file", path: "src/main.ts" },
        type: "tool_call",
      });
      socket.deliver("agent:state:agent-one", {
        currentState: "executing",
        timestamp: "2026-01-01T00:01:00.000Z",
      });
    });

    await waitFor(() => expect(view.getByText("Hello world")).toBeTruthy());
    expect(
      view.getByText('{"tool":"read_file","path":"src/main.ts"}'),
    ).toBeTruthy();
    expect(view.getByText("executing")).toBeTruthy();
    expect(
      queryClient.getQueryData<OutputLine[]>([
        "agents",
        "output",
        "agent-one",
        false,
      ]),
    ).toHaveLength(3);
    expect(requests.filter((url) => url.includes("/output?"))).toHaveLength(
      outputRequestCount,
    );
  });

  it("preserves chunks received during snapshot loading and reconciles after reconnect", async () => {
    deferOutput = true;
    const view = renderAgents();
    const socket = MockWebSocket.instances[0]!;
    act(() => socket.open());
    await waitFor(() => expect(resolveOutput).toBeDefined());
    act(() =>
      socket.deliver("agent:output:agent-one", {
        sequence: 2,
        content: "Live during fetch",
      }),
    );
    await waitFor(() =>
      expect(view.getByText("Live during fetch")).toBeTruthy(),
    );
    await act(async () => {
      resolveOutput?.(
        Response.json({ data: [{ sequence: 1, content: "Earlier output" }] }),
      );
    });
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(view.getByText("Earlier output")).toBeTruthy();
    expect(view.getByText("Live during fetch")).toBeTruthy();

    deferOutput = false;
    output = [
      { sequence: 1, content: "Earlier output" },
      { sequence: 2, content: "Live during fetch" },
      { sequence: 3, content: "Produced while offline" },
    ];
    act(() => view.reconnect());
    const nextSocket = MockWebSocket.instances[1]!;
    act(() => nextSocket.open());
    await waitFor(() =>
      expect(view.getByText("Produced while offline")).toBeTruthy(),
    );
    expect(
      queryClient.getQueryData<OutputLine[]>([
        "agents",
        "output",
        "agent-one",
        false,
      ]),
    ).toHaveLength(3);
  });

  it("replaces pre-gap output and state while preserving new chunks received during recovery", async () => {
    output = [{ sequence: 1, content: "Old cached fragment" }];
    const view = renderAgents();
    const socket = MockWebSocket.instances[0]!;
    act(() => socket.open());
    await waitFor(() =>
      expect(view.getByText("Old cached fragment")).toBeTruthy(),
    );
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    const queryKey = ["agents", "output", "agent-one", false];

    // A snapshot requested before the gap must not overwrite its replacement.
    deferOutput = true;
    act(() => {
      void queryClient.invalidateQueries({ queryKey, exact: true });
    });
    await waitFor(() => expect(resolveOutput).toBeDefined());
    const staleSnapshot = resolveOutput;
    agentSnapshot = [{ ...agents[0]!, state: "failed" }, agents[1]!];
    act(() => {
      socket.deliver("agent:output:agent-one", {
        sequence: 2,
        content: "Pre-gap queued fragment",
      });
      socket.receive({
        type: "subscribed",
        channel: "agent:output:agent-one",
        cursor: "output-head",
        cursorExpired: true,
      });
      socket.receive({
        type: "replay_continuation",
        channel: "agent:state:agent-one",
        cursor: "state-page",
        cursorExpired: true,
      });
      socket.receive({
        type: "subscribed",
        channel: "agent:state:agent-one",
        cursor: "state-head",
      });
    });
    await waitFor(() => expect(resolveOutput).not.toBe(staleSnapshot));
    await waitFor(() =>
      expect(view.queryByText("Old cached fragment")).toBeNull(),
    );
    act(() =>
      socket.deliver("agent:output:agent-one", {
        sequence: 4,
        content: "Live after gap",
      }),
    );
    await waitFor(() => expect(view.getByText("Live after gap")).toBeTruthy());
    await act(async () => {
      resolveOutput?.(
        Response.json({
          data: [{ sequence: 3, content: "Recovered snapshot" }],
        }),
      );
      staleSnapshot?.(
        Response.json({
          data: [{ sequence: 1, content: "Stale in-flight snapshot" }],
        }),
      );
    });
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(view.getByText("Recovered snapshot")).toBeTruthy();
    expect(view.getByText("Live after gap")).toBeTruthy();
    expect(view.getByText("failed")).toBeTruthy();
    expect(
      queryClient.getQueryData<OutputLine[]>(queryKey)?.map((line) => line.id),
    ).toEqual(["3", "4"]);
    expect(view.queryByText("Pre-gap queued fragment")).toBeNull();
    expect(view.queryByText("Stale in-flight snapshot")).toBeNull();
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it("unsubscribes when selection changes and bounds the retained stream", async () => {
    const view = renderAgents();
    const socket = MockWebSocket.instances[0]!;
    act(() => socket.open());
    await waitFor(() =>
      expect(view.getAllByRole("button", { name: "Inspect" })).toHaveLength(2),
    );
    fireEvent.click(view.getAllByRole("button", { name: "Inspect" })[1]!);
    await waitFor(() =>
      expect(socket.sent.map((message) => JSON.parse(message))).toContainEqual({
        type: "subscribe",
        channel: "agent:output:agent-two",
      }),
    );
    expect(socket.sent.map((message) => JSON.parse(message))).toContainEqual({
      type: "unsubscribe",
      channel: "agent:output:agent-one",
    });

    act(() => {
      socket.deliver("agent:output:agent-one", {
        sequence: 1,
        content: "Wrong agent",
      });
      for (let sequence = 1; sequence <= 1005; sequence++) {
        socket.deliver("agent:output:agent-two", {
          sequence,
          content: `Line ${sequence}`,
        });
      }
    });
    await waitFor(() =>
      expect(
        queryClient.getQueryData<OutputLine[]>([
          "agents",
          "output",
          "agent-two",
          false,
        ]),
      ).toHaveLength(1000),
    );
    const lines = queryClient.getQueryData<OutputLine[]>([
      "agents",
      "output",
      "agent-two",
      false,
    ])!;
    expect(lines[0]?.id).toBe("6");
    expect(lines[lines.length - 1]?.id).toBe("1005");
    expect(view.queryByText("Wrong agent")).toBeNull();
  });
});
