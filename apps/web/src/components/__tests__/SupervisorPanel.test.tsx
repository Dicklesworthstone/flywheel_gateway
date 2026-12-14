import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WebSocketProvider } from "../../lib/websocket-context";
import { useUiStore } from "../../stores/ui";
import { SupervisorPanel } from "../SupervisorPanel";

if (typeof document === "undefined") GlobalRegistrator.register();
const { act, cleanup, fireEvent, render, waitFor, within } = await import(
  "@testing-library/react"
);
const originalFetch = globalThis.fetch;
const originalMockMode = useUiStore.getState().mockMode;
const clients = new Set<QueryClient>();
const now = "2026-12-14T01:00:00.000Z";

interface DaemonFixture {
  name: string;
  status: string;
  restartCount: number;
  [key: string]: unknown;
}
interface Request {
  path: string;
  method: string;
  init: RequestInit | undefined;
}
const data = (value: unknown) => Response.json({ data: value });
const error = (message: string, status = 503) =>
  Response.json({ error: { message } }, { status });

function server(
  daemons: DaemonFixture[] = [
    {
      name: "agent-mail",
      status: "failed",
      restartCount: 5,
      health: "unhealthy",
      consecutiveHealthFailures: 3,
      port: 8765,
      lastHealthCheck: now,
      lastError: "Health endpoint returned HTTP 503",
    },
    { name: "cm-server", status: "stopped", restartCount: 0 },
  ],
) {
  const state = {
    daemons,
    listError: "",
    override: undefined as
      | ((request: Request) => Response | Promise<Response> | undefined)
      | undefined,
  };
  const requests: Request[] = [];
  globalThis.fetch = Object.assign(
    async (...[input, init]: Parameters<typeof fetch>) => {
      const request = {
        path: String(input),
        method: init?.method ?? "GET",
        init,
      };
      requests.push(request);
      const overridden = state.override?.(request);
      if (overridden) return overridden;
      if (request.path === "/api/supervisor/status")
        return state.listError
          ? error(state.listError, 403)
          : data(state.daemons);
      const match = /^\/api\/supervisor\/([^/]+)\/(start|stop|restart)$/.exec(
        request.path,
      );
      if (request.method === "POST" && match) {
        const name = decodeURIComponent(match[1]!);
        const current = state.daemons.find((daemon) => daemon.name === name);
        if (!current) return error("Unknown daemon", 404);
        const next: DaemonFixture = {
          name,
          status: match[2] === "stop" ? "stopped" : "starting",
          restartCount: match[2] === "restart" ? 0 : current.restartCount,
          ...(match[2] !== "stop" && { health: "unknown", pid: 1234 }),
        };
        state.daemons = state.daemons.map((daemon) =>
          daemon.name === name ? next : daemon,
        );
        return data(next);
      }
      if (request.path.endsWith("/logs?limit=100")) return data([]);
      return error("Unexpected request", 404);
    },
    { preconnect: originalFetch.preconnect },
  );
  return { state, requests };
}

class Socket {
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  send(frame: string) {
    this.sent.push(frame);
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  receive(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

function mount(socket?: Socket) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  clients.add(client);
  client.setQueryData(["dashboard", "telemetry", "supervisor/status"], {
    data: [],
  });
  const panel = socket ? (
    <WebSocketProvider
      url="ws://example.test/ws"
      __testCreateWebSocket={() => socket as unknown as WebSocket}
    >
      <SupervisorPanel />
    </WebSocketProvider>
  ) : (
    <SupervisorPanel />
  );
  return {
    client,
    ui: render(
      <QueryClientProvider client={client}>{panel}</QueryClientProvider>,
    ),
  };
}

beforeEach(() => useUiStore.setState({ mockMode: false }));
afterEach(() => {
  cleanup();
  for (const client of clients) client.clear();
  clients.clear();
  globalThis.fetch = originalFetch;
  useUiStore.setState({ mockMode: originalMockMode });
});

describe("Managed daemon recovery", () => {
  test("shows actual failure evidence separately from process and health state", async () => {
    server();
    const { ui } = mount();
    const mail = within(
      await ui.findByRole("article", { name: "Daemon agent-mail" }),
    );
    expect(mail.getByText("Failed")).toBeTruthy();
    expect(mail.getByText("unhealthy")).toBeTruthy();
    expect(
      mail.getByText("Last reported error: Health endpoint returned HTTP 503"),
    ).toBeTruthy();
    expect(mail.getByText("5")).toBeTruthy();
    expect(mail.getByText("8765")).toBeTruthy();
    expect(mail.getByText("3")).toBeTruthy();
    expect(ui.container.querySelector("#supervisor")).toBeTruthy();
    const cm = within(ui.getByRole("article", { name: "Daemon cm-server" }));
    expect(cm.getByText("Stopped")).toBeTruthy();
    expect(cm.getAllByText("Not checked")).toHaveLength(2);
    expect(
      (
        mail.getByRole("button", {
          name: "Start agent-mail",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(
      (cm.getByRole("button", { name: "Stop cm-server" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  test("starts, observes health, stops and restarts through exact daemon controls without duplicate requests", async () => {
    const api = server();
    let completeStart: ((response: Response) => void) | undefined;
    api.state.override = (request) =>
      request.path === "/api/supervisor/cm-server/start"
        ? new Promise<Response>((resolve) => {
            completeStart = resolve;
          })
        : undefined;
    const { ui, client } = mount();
    const start = (await ui.findByRole("button", {
      name: "Start cm-server",
    })) as HTMLButtonElement;
    await waitFor(() => expect(start.disabled).toBe(false));
    act(() => {
      fireEvent.click(start);
      fireEvent.click(start);
    });
    await waitFor(() => expect(completeStart).toBeDefined());
    expect(
      api.requests.filter((request) => request.method === "POST"),
    ).toHaveLength(1);
    expect(
      (
        ui.getByRole("button", {
          name: "Restart agent-mail",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);

    const starting = {
      name: "cm-server",
      status: "starting",
      health: "unknown",
      restartCount: 0,
      pid: 1234,
    };
    api.state.daemons[1] = starting;
    await act(async () => {
      completeStart?.(data(starting));
    });
    await ui.findByText(
      "cm-server reported starting after the start request. Waiting for a health check.",
    );
    const cm = within(ui.getByRole("article", { name: "Daemon cm-server" }));
    expect(cm.getByText("Starting")).toBeTruthy();
    expect(cm.queryByText("healthy")).toBeNull();

    api.state.daemons[1] = {
      ...starting,
      status: "running",
      health: "healthy",
      lastHealthCheck: now,
    };
    const refresh = (await ui.findByRole("button", {
      name: "Refresh daemon status",
    })) as HTMLButtonElement;
    await waitFor(() => expect(refresh.disabled).toBe(false));
    fireEvent.click(refresh);
    await cm.findByText("Running");
    expect(cm.getByText("healthy")).toBeTruthy();
    expect(ui.queryByText(/Waiting for a health check/)).toBeNull();
    api.state.override = undefined;
    const stop = cm.getByRole("button", {
      name: "Stop cm-server",
    }) as HTMLButtonElement;
    await waitFor(() => expect(stop.disabled).toBe(false));
    fireEvent.click(stop);
    await ui.findByText("cm-server reported stopped after the stop request.");
    await cm.findByText("Stopped");
    const restart = ui.getByRole("button", {
      name: "Restart agent-mail",
    }) as HTMLButtonElement;
    await waitFor(() => expect(restart.disabled).toBe(false));
    fireEvent.click(restart);
    await ui.findByText(
      "agent-mail reported starting after the restart request. Waiting for a health check.",
    );
    const writes = api.requests.filter((request) => request.method === "POST");
    expect(writes.map((request) => request.path)).toEqual([
      "/api/supervisor/cm-server/start",
      "/api/supervisor/cm-server/stop",
      "/api/supervisor/agent-mail/restart",
    ]);
    expect(
      new Set(
        writes.map((request) =>
          new Headers(request.init?.headers).get("Idempotency-Key"),
        ),
      ).size,
    ).toBe(3);
    expect(
      client.getQueryState(["dashboard", "telemetry", "supervisor/status"])
        ?.isInvalidated,
    ).toBe(true);
  });

  test("clears stale status and controls after a failed refresh and recovers explicitly", async () => {
    const api = server([
      {
        name: "agent-mail",
        status: "running",
        health: "healthy",
        restartCount: 0,
      },
    ]);
    const { ui } = mount();
    await ui.findByText("Running");
    api.state.listError = "Administrator access is required";
    fireEvent.click(ui.getByRole("button", { name: "Refresh daemon status" }));
    await ui.findByText(
      "Could not load daemon status: Administrator access is required",
    );
    expect(ui.queryByText("Running")).toBeNull();
    expect(ui.queryByRole("button", { name: "Restart agent-mail" })).toBeNull();
    expect(ui.queryByText(/No managed daemons/)).toBeNull();
    api.state.listError = "";
    fireEvent.click(ui.getByRole("button", { name: "Refresh daemon status" }));
    await ui.findByText("Running");
  });

  test("reconciles failed commands with observed state instead of claiming a successful recovery", async () => {
    const api = server();
    api.state.override = (request) => {
      if (request.method !== "POST") return undefined;
      api.state.daemons[0] = {
        name: "agent-mail",
        status: "failed",
        restartCount: 0,
        lastError: "Executable was not found",
      };
      return error("Unable to launch service");
    };
    const { ui } = mount();
    const restart = (await ui.findByRole("button", {
      name: "Restart agent-mail",
    })) as HTMLButtonElement;
    await waitFor(() => expect(restart.disabled).toBe(false));
    fireEvent.click(restart);
    await ui.findByText(
      "Could not confirm restart for agent-mail: Unable to launch service",
    );
    await ui.findByText("Last reported error: Executable was not found");
    expect(ui.queryByText(/reported running/)).toBeNull();
    expect(
      api.requests.filter((request) => request.method === "POST"),
    ).toHaveLength(1);
  });

  test("rejects a control response for another daemon and keeps the selected daemon unchanged", async () => {
    const api = server();
    api.state.override = (request) =>
      request.method === "POST"
        ? data({
            name: "other-service",
            status: "running",
            health: "healthy",
            restartCount: 0,
          })
        : undefined;
    const { ui } = mount();
    const restart = (await ui.findByRole("button", {
      name: "Restart agent-mail",
    })) as HTMLButtonElement;
    await waitFor(() => expect(restart.disabled).toBe(false));
    fireEvent.click(restart);
    await ui.findByText(
      "Could not confirm restart for agent-mail: The gateway did not confirm the selected daemon's state.",
    );
    expect(ui.queryByText("Running")).toBeNull();
    expect(ui.queryByText("other-service")).toBeNull();
    await waitFor(() => expect(restart.disabled).toBe(false));
  });

  test("keeps logs bounded and isolated across daemon switches, late responses and failures", async () => {
    const api = server([
      { name: "agent-mail", status: "failed", restartCount: 1 },
      { name: "cm/server", status: "running", restartCount: 0 },
    ]);
    let finishOldLogs: ((response: Response) => void) | undefined;
    let failLogs = false;
    api.state.override = (request) => {
      if (request.path === "/api/supervisor/agent-mail/logs?limit=100")
        return new Promise<Response>((resolve) => {
          finishOldLogs = resolve;
        });
      if (request.path === "/api/supervisor/cm%2Fserver/logs?limit=100")
        return failLogs
          ? error("Log buffer unavailable")
          : data([
              {
                timestamp: now,
                level: "stdout",
                message: "CM ready <script>untrusted</script>",
              },
            ]);
      return undefined;
    };
    const { ui } = mount();
    fireEvent.click(
      await ui.findByRole("button", { name: "View logs for agent-mail" }),
    );
    await ui.findByText("Loading logs for agent-mail…");
    await waitFor(() => expect(finishOldLogs).toBeDefined());
    fireEvent.click(
      ui.getByRole("button", { name: "View logs for cm/server" }),
    );
    await ui.findByText(/CM ready <script>untrusted<\/script>/);
    await act(async () => {
      finishOldLogs?.(
        data([{ timestamp: now, level: "stderr", message: "Old mail log" }]),
      );
    });
    expect(ui.queryByText(/Old mail log/)).toBeNull();
    expect(ui.container.querySelector("script")).toBeNull();
    failLogs = true;
    fireEvent.click(
      ui.getByRole("button", { name: "Refresh logs for cm/server" }),
    );
    await ui.findByText("Could not load logs: Log buffer unavailable");
    expect(ui.queryByText(/CM ready/)).toBeNull();
    failLogs = false;
    fireEvent.click(
      ui.getByRole("button", { name: "Refresh logs for cm/server" }),
    );
    await ui.findByText(/CM ready/);
    fireEvent.click(ui.getByRole("button", { name: "Close logs" }));
    expect(ui.container.querySelector("pre")).toBeNull();
  });

  test("rejects malformed or ambiguous status instead of displaying healthy or empty data", async () => {
    const api = server([
      { name: "agent-mail", status: "healthy", restartCount: -1 },
    ]);
    const { ui } = mount();
    await ui.findByText(
      "Could not load daemon status: The gateway returned an invalid daemon status response.",
    );
    expect(ui.queryByRole("article")).toBeNull();
    api.state.daemons = [
      { name: "agent-mail", status: "running", restartCount: 0 },
      { name: "agent-mail", status: "stopped", restartCount: 0 },
    ];
    fireEvent.click(ui.getByRole("button", { name: "Refresh daemon status" }));
    await ui.findByText(
      "Could not load daemon status: The gateway returned duplicate daemon identities.",
    );
    api.state.daemons = [];
    fireEvent.click(ui.getByRole("button", { name: "Refresh daemon status" }));
    await ui.findByText("No managed daemons are configured for this gateway.");
  });

  test("refreshes authoritative status for supervisor events and replay gaps on the shared connection", async () => {
    const api = server([
      {
        name: "agent-mail",
        status: "starting",
        health: "unknown",
        restartCount: 0,
      },
    ]);
    const socket = new Socket();
    const { ui } = mount(socket);
    await ui.findByText("Starting");
    act(() => socket.open());
    expect(socket.sent.map((frame) => JSON.parse(frame))).toContainEqual({
      type: "subscribe",
      channel: "system:supervisor",
    });
    api.state.daemons[0] = {
      name: "agent-mail",
      status: "running",
      health: "healthy",
      restartCount: 0,
    };
    act(() =>
      socket.receive({
        type: "message",
        message: {
          id: "daemon-started-1",
          cursor: "daemon-started-1",
          channel: "system:supervisor",
          payload: { name: "agent-mail", status: "running" },
        },
      }),
    );
    await ui.findByText("Running");
    api.state.daemons[0] = {
      name: "agent-mail",
      status: "failed",
      restartCount: 5,
      lastError: "Restart limit reached",
    };
    act(() =>
      socket.receive({
        type: "subscribed",
        channel: "system:supervisor",
        cursor: "retained-head",
        cursorExpired: true,
      }),
    );
    await ui.findByText("Last reported error: Restart limit reached");
  });

  test("does not fetch live service state or expose controls in mock mode", () => {
    useUiStore.setState({ mockMode: true });
    const api = server();
    const { ui } = mount();
    expect(
      ui.getByText(
        "Turn off mock mode to inspect and control live background services.",
      ),
    ).toBeTruthy();
    expect(api.requests).toHaveLength(0);
    expect(ui.queryByRole("button")).toBeNull();
  });
});
