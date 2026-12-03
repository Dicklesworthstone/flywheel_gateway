/** Tests for project-scoped collaboration graph refresh and replay recovery. */

import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { WebSocketProvider } from "../../lib/websocket-context";
import { useUiStore } from "../../stores/ui";
import {
  type CollabGraphData,
  useCollabGraphData,
  useGraphSubscription,
} from "../useCollabGraph";

try {
  GlobalRegistrator.register();
} catch {
  // Another test file has already registered the shared DOM.
}

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  url: string;
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  receive(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  deliver(channel: string, cursor: string): void {
    this.receive({
      type: "message",
      message: { id: cursor, cursor, channel, payload: { changed: true } },
    });
  }
}

const createWebSocket = (url: string) =>
  new MockWebSocket(url) as unknown as WebSocket;

function SubscriptionProbe({
  workspaceId,
  onRefresh,
}: {
  workspaceId: string;
  onRefresh: () => void;
}) {
  const { connected, eventCount, reconnect } = useGraphSubscription({
    workspaceIds: [workspaceId, workspaceId],
    agentIds: ["live-agent"],
    onRefresh,
  });
  return (
    <>
      <div data-testid="connected">
        {connected ? "connected" : "disconnected"}
      </div>
      <div data-testid="events">{eventCount}</div>
      <button type="button" onClick={reconnect}>
        Reconnect
      </button>
    </>
  );
}

function GraphConnection({
  workspaceId,
  onRefresh,
}: {
  workspaceId: string;
  onRefresh: () => void;
}) {
  return (
    <WebSocketProvider
      url="ws://example.test/ws"
      __testCreateWebSocket={createWebSocket}
    >
      <SubscriptionProbe workspaceId={workspaceId} onRefresh={onRefresh} />
    </WebSocketProvider>
  );
}

afterEach(cleanup);

describe("useGraphSubscription", () => {
  beforeEach(() => {
    useUiStore.getState().setMockMode(false);
    MockWebSocket.instances = [];
  });

  it("uses the shared connection and subscribes to actual workspace and agent channels", () => {
    const refresh = mock(() => {});
    const view = render(
      <GraphConnection workspaceId="/work/project-a" onRefresh={refresh} />,
    );
    expect(MockWebSocket.instances).toHaveLength(1);
    const ws = MockWebSocket.instances[0]!;
    expect(new URL(ws.url).pathname).toBe("/ws");
    expect(view.getByTestId("connected").textContent).toBe("disconnected");
    act(() => ws.open());
    expect(ws.sent.map((frame) => JSON.parse(frame))).toEqual([
      { type: "subscribe", channel: "agent:state:live-agent" },
      { type: "subscribe", channel: "workspace:conflicts:/work/project-a" },
      { type: "subscribe", channel: "workspace:graph:/work/project-a" },
      { type: "subscribe", channel: "workspace:handoffs:/work/project-a" },
      { type: "subscribe", channel: "workspace:reservations:/work/project-a" },
    ]);
    expect(view.getByTestId("connected").textContent).toBe("connected");
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("batches reservation, mail invalidation, and agent state changes into one snapshot refresh", async () => {
    const refresh = mock(() => {});
    const view = render(
      <GraphConnection workspaceId="project-a" onRefresh={refresh} />,
    );
    const ws = MockWebSocket.instances[0]!;
    act(() => ws.open());
    refresh.mockClear();
    act(() => {
      ws.deliver("workspace:reservations:project-a", "reservation-1");
      ws.deliver("workspace:graph:project-a", "mail-1");
      ws.deliver("agent:state:live-agent", "agent-1");
    });
    expect(refresh).not.toHaveBeenCalled();
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(view.getByTestId("events").textContent).toBe("3");
  });

  it("reloads immediately for retention gaps and resumes the shared cursor after reconnect", async () => {
    const refresh = mock(() => {});
    const view = render(
      <GraphConnection workspaceId="project-a" onRefresh={refresh} />,
    );
    const ws = MockWebSocket.instances[0]!;
    const channel = "workspace:graph:project-a";
    act(() => ws.open());
    refresh.mockClear();
    act(() => {
      ws.deliver(channel, "before-gap");
      ws.receive({
        type: "subscribed",
        channel,
        cursor: "retained-head",
        cursorExpired: true,
      });
    });
    expect(refresh).toHaveBeenCalledTimes(1);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 120));
    });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(view.getByTestId("events").textContent).toBe("0");

    fireEvent.click(view.getByRole("button", { name: "Reconnect" }));
    const replacement = MockWebSocket.instances[1]!;
    act(() => replacement.open());
    expect(replacement.sent.map((frame) => JSON.parse(frame))).toContainEqual({
      type: "subscribe",
      channel,
      cursor: "retained-head",
    });
    expect(refresh).toHaveBeenCalledTimes(2);
    act(() => ws.deliver(channel, "stale-socket"));
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("unsubscribes the old project and cancels its pending update when the selection changes", async () => {
    const refresh = mock(() => {});
    const view = render(
      <GraphConnection workspaceId="project-a" onRefresh={refresh} />,
    );
    const ws = MockWebSocket.instances[0]!;
    act(() => ws.open());
    refresh.mockClear();
    act(() => ws.deliver("workspace:graph:project-a", "old-project"));
    view.rerender(
      <GraphConnection workspaceId="project-b" onRefresh={refresh} />,
    );
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(ws.sent.map((frame) => JSON.parse(frame))).toContainEqual({
      type: "unsubscribe",
      channel: "workspace:graph:project-a",
    });
    expect(ws.sent.map((frame) => JSON.parse(frame))).toContainEqual({
      type: "subscribe",
      channel: "workspace:graph:project-b",
    });
    act(() => {
      ws.deliver("workspace:graph:project-a", "unsubscribed-project");
      ws.deliver("workspace:graph:project-b", "new-project");
    });
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(view.getByTestId("events").textContent).toBe("1");
  });

  it("does not open a connection or advertise live updates in demo mode", () => {
    useUiStore.getState().setMockMode(true);
    const refresh = mock(() => {});
    const view = render(
      <GraphConnection workspaceId="project-a" onRefresh={refresh} />,
    );
    expect(MockWebSocket.instances).toHaveLength(0);
    expect(view.getByTestId("connected").textContent).toBe("disconnected");
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe("useCollabGraphData project selection", () => {
  const originalFetch = globalThis.fetch;
  const snapshot = (projectId: string): CollabGraphData => ({
    projectIds: [projectId],
    agents: [],
    reservations: [],
    conflicts: [],
    recentMessages: [],
    edges: [],
    stats: {
      totalAgents: 0,
      activeAgents: 0,
      blockedAgents: 0,
      totalReservations: 0,
      activeConflicts: 0,
      messagesLast5m: 0,
    },
    lastUpdated: new Date().toISOString(),
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("encodes real project paths and discards responses from an obsolete selection", async () => {
    useUiStore.getState().setMockMode(false);
    const requests: Array<{
      url: string;
      signal: AbortSignal;
      resolve: (response: Response) => void;
    }> = [];
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((resolve) => {
        requests.push({ url: String(input), signal: init!.signal!, resolve });
      })) as typeof fetch;

    function Probe({ projectId }: { projectId: string }) {
      const { data } = useCollabGraphData(projectId);
      return (
        <div data-testid="project">{data?.projectIds?.[0] ?? "loading"}</div>
      );
    }
    const view = render(<Probe projectId="/work/project a" />);
    expect(requests[0]!.url).toContain(
      "/graph?projectId=%2Fwork%2Fproject%20a",
    );
    view.rerender(<Probe projectId="/work/project-b" />);
    expect(requests[0]!.signal.aborted).toBe(true);
    await act(async () => {
      requests[1]!.resolve(
        Response.json({ data: snapshot("/work/project-b") }),
      );
    });
    await waitFor(() =>
      expect(view.getByTestId("project").textContent).toBe("/work/project-b"),
    );
    await act(async () => {
      requests[0]!.resolve(
        Response.json({ data: snapshot("/work/project a") }),
      );
    });
    expect(view.getByTestId("project").textContent).toBe("/work/project-b");
  });

  it("finishes a slow snapshot and coalesces concurrent refresh requests without starving updates", async () => {
    useUiStore.getState().setMockMode(false);
    const requests: Array<{
      signal: AbortSignal;
      resolve: (response: Response) => void;
    }> = [];
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((resolve) => {
        requests.push({ signal: init!.signal!, resolve });
      })) as typeof fetch;
    function Probe() {
      const { data, refetch } = useCollabGraphData("project-a");
      return (
        <>
          <div data-testid="snapshot">{data?.lastUpdated ?? "loading"}</div>
          <button type="button" onClick={refetch}>
            Refresh snapshot
          </button>
        </>
      );
    }
    const view = render(<Probe />);
    for (let index = 0; index < 5; index++) {
      fireEvent.click(view.getByRole("button", { name: "Refresh snapshot" }));
    }
    expect(requests).toHaveLength(1);
    expect(requests[0]!.signal.aborted).toBe(false);

    const firstVersion = "2026-01-01T00:00:00.000Z";
    const latestVersion = "2026-01-01T00:00:01.000Z";
    await act(async () => {
      requests[0]!.resolve(
        Response.json({
          data: { ...snapshot("project-a"), lastUpdated: firstVersion },
        }),
      );
    });
    expect(view.getByTestId("snapshot").textContent).toBe(firstVersion);
    expect(requests).toHaveLength(2);
    expect(requests[0]!.signal.aborted).toBe(false);
    await act(async () => {
      requests[1]!.resolve(
        Response.json({
          data: { ...snapshot("project-a"), lastUpdated: latestVersion },
        }),
      );
    });
    expect(view.getByTestId("snapshot").textContent).toBe(latestVersion);
    expect(requests).toHaveLength(2);
  });
});
