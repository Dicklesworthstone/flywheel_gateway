import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { useUiStore } from "../../stores/ui";
import { DCGPage } from "../DCG";

try {
  GlobalRegistrator.register();
} catch {
  // Shared web test DOM.
}
const { act, cleanup, fireEvent, render, waitFor } = await import(
  "@testing-library/react"
);
const originalFetch = globalThis.fetch;

interface StopState {
  workspaceId: string;
  active: boolean;
  reason?: string;
  interruption?: {
    pending: boolean;
    agents: Array<{
      agentId: string;
      outcome: "paused" | "unconfirmed";
      error?: string;
    }>;
  };
}
interface RequestRecord {
  url: URL;
  method: string;
  body: unknown;
}

function response(data: unknown, status = 200) {
  return new Response(JSON.stringify({ data }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function connect(
  override?: (
    request: RequestRecord,
  ) => Response | undefined | Promise<Response | undefined>,
) {
  const requests: RequestRecord[] = [];
  const states: Record<string, StopState> = {
    "workspace-a": { workspaceId: "workspace-a", active: false },
    "workspace-b": { workspaceId: "workspace-b", active: false },
  };
  globalThis.fetch = mock(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = {
        url: new URL(String(input), "http://gateway.local"),
        method: init?.method ?? "GET",
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      };
      requests.push(request);
      const overridden = await override?.(request);
      if (overridden) return overridden;
      const { pathname, searchParams } = request.url;
      if (pathname === "/api/safety/workspaces")
        return response([
          { workspaceId: "workspace-a", liveAgents: 2, savedAgents: 0 },
          { workspaceId: "workspace-b", liveAgents: 1, savedAgents: 1 },
        ]);
      if (pathname === "/api/safety/emergency-stop") {
        const workspaceId =
          request.method === "POST"
            ? (request.body as { workspaceId: string }).workspaceId
            : (searchParams.get("workspaceId") ?? "");
        if (request.method !== "GET")
          states[workspaceId] = {
            ...states[workspaceId],
            workspaceId,
            active: request.method === "POST",
          };
        return response(states[workspaceId]);
      }
      if (pathname === "/api/safety/stats")
        return response({
          config: { enabled: true, totalRules: 8, enabledRules: 7 },
          violations: { total: 0 },
        });
      if (pathname === "/api/dcg/status")
        return response({ available: true, version: "test", message: "ready" });
      if (pathname === "/api/dcg/stats/full")
        return response({
          overview: {
            blocksLast24h: 0,
            totalBlocks: 0,
            falsePositiveRate: 0,
            pendingExceptionsCount: 0,
          },
          distributions: { bySeverity: {}, byPack: {} },
        });
      return response([]);
    },
  ) as unknown as typeof fetch;
  return { requests, states };
}

beforeEach(() => useUiStore.setState({ mockMode: false }));
afterEach(() => {
  cleanup();
  useUiStore.setState({ mockMode: false });
  globalThis.fetch = originalFetch;
});

test("loads the saved stop for a real workspace and clears without resuming agents", async () => {
  const { requests, states } = connect();
  states["workspace-a"] = {
    workspaceId: "workspace-a",
    active: true,
    reason: "Saved operator stop",
    interruption: {
      pending: false,
      agents: [{ agentId: "agent-a", outcome: "paused" }],
    },
  };
  const view = render(<DCGPage />);
  const clear = await view.findByRole("button", {
    name: "Clear Emergency Stop",
  });
  await waitFor(() =>
    expect((clear as HTMLButtonElement).disabled).toBe(false),
  );
  expect((view.getByLabelText("Workspace") as HTMLSelectElement).value).toBe(
    "workspace-a",
  );
  expect(view.getByText(/Saved operator stop/)).toBeTruthy();
  expect(view.getByText(/Interruption confirmed; agent paused/)).toBeTruthy();
  fireEvent.click(clear);
  await view.findByText("Workspace emergency stop is clear.");
  const mutation = requests.find((request) => request.method === "DELETE");
  expect(mutation?.url.searchParams.get("workspaceId")).toBe("workspace-a");
  expect(
    requests.some((request) => request.url.pathname.includes("/agents/")),
  ).toBe(false);
  expect(view.getByText(/resume it explicitly/)).toBeTruthy();
});

test("stops the selected workspace, displays partial receipts, and retries interruptions", async () => {
  let attempts = 0;
  const { requests } = connect((request) => {
    if (
      request.url.pathname === "/api/safety/emergency-stop" &&
      request.method === "POST"
    ) {
      attempts++;
      return response({
        workspaceId: "workspace-b",
        active: true,
        interruption: {
          pending: false,
          agents: [
            { agentId: "settled", outcome: "paused" },
            attempts === 1
              ? {
                  agentId: "uncertain",
                  outcome: "unconfirmed",
                  error: "Provider cancellation refused",
                }
              : { agentId: "uncertain", outcome: "paused" },
          ],
        },
      });
    }
    return undefined;
  });
  const view = render(<DCGPage />);
  await view.findByText("Workspace emergency stop is clear.");
  fireEvent.change(view.getByLabelText("Workspace"), {
    target: { value: "workspace-b" },
  });
  await waitFor(() =>
    expect(
      (
        view.getByRole("button", {
          name: /^Emergency Stop$/,
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(false),
  );
  fireEvent.click(view.getByRole("button", { name: /^Emergency Stop$/ }));
  await view.findByText(/Interruption unconfirmed/);
  expect(view.getByText(/Provider cancellation refused/)).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Retry interruptions" }));
  await waitFor(() =>
    expect(view.queryByText(/Interruption unconfirmed/) === null).toBe(true),
  );
  const attemptsSent = requests.filter((request) => request.method === "POST");
  expect(attemptsSent).toHaveLength(2);
  expect(
    attemptsSent.map(
      (request) => (request.body as { workspaceId: string }).workspaceId,
    ),
  ).toEqual(["workspace-b", "workspace-b"]);
  expect(
    view.getAllByText(/Interruption confirmed; agent paused/),
  ).toHaveLength(2);
});

test("a manual refresh from the previous workspace cannot replace the selected workspace status", async () => {
  let reads = 0;
  let release: ((value: Response) => void) | undefined;
  const delayed = new Promise<Response>((resolve) => {
    release = resolve;
  });
  connect((request) => {
    if (
      request.url.pathname !== "/api/safety/emergency-stop" ||
      request.method !== "GET"
    )
      return undefined;
    if (request.url.searchParams.get("workspaceId") === "workspace-a") {
      reads++;
      if (reads === 2) return delayed;
    } else {
      return response({
        workspaceId: "workspace-b",
        active: true,
        reason: "Second workspace stop",
      });
    }
    return undefined;
  });
  const view = render(<DCGPage />);
  await view.findByText("Workspace emergency stop is clear.");
  fireEvent.click(
    view.getByRole("button", { name: "Refresh workspace status" }),
  );
  await waitFor(() => expect(reads).toBe(2));
  fireEvent.change(view.getByLabelText("Workspace"), {
    target: { value: "workspace-b" },
  });
  await view.findByText(/Second workspace stop/);
  await act(async () => {
    release?.(response({ workspaceId: "workspace-a", active: false }));
    await delayed;
  });
  expect(
    view.getByRole("button", { name: "Clear Emergency Stop" }),
  ).toBeTruthy();
  expect(view.getByText(/Second workspace stop/)).toBeTruthy();
  expect(view.queryByText("Workspace emergency stop is clear.") === null).toBe(
    true,
  );
  expect((view.getByLabelText("Workspace") as HTMLSelectElement).value).toBe(
    "workspace-b",
  );
});

test("failed mutations remain visible, failed refreshes keep the known stop, and demo mode is read-only", async () => {
  let failRefresh = false;
  const { requests, states } = connect((request) => {
    if (request.url.pathname !== "/api/safety/emergency-stop") return undefined;
    if (request.method === "DELETE" || failRefresh)
      return new Response(
        JSON.stringify({ error: { message: "Gateway unavailable" } }),
        {
          status: 503,
          headers: { "Content-Type": "application/json" },
        },
      );
    return undefined;
  });
  states["workspace-a"] = { workspaceId: "workspace-a", active: true };
  const view = render(<DCGPage />);
  fireEvent.click(
    await view.findByRole("button", { name: "Clear Emergency Stop" }),
  );
  await view.findByRole("alert");
  expect(
    view.getByText(/Cannot clear emergency stop: Gateway unavailable/),
  ).toBeTruthy();
  expect(view.getByText("Last confirmed emergency stop: active.")).toBeTruthy();
  failRefresh = true;
  fireEvent.click(
    view.getByRole("button", { name: "Refresh workspace status" }),
  );
  await view.findByText(/Cannot refresh workspace status: Gateway unavailable/);
  expect(view.getByText("Last confirmed emergency stop: active.")).toBeTruthy();
  await act(async () => useUiStore.setState({ mockMode: true }));
  await view.findByText(/Demo mode is read-only/);
  const mutationsBefore = requests.filter(
    (request) => request.method !== "GET",
  ).length;
  fireEvent.click(view.getByRole("button", { name: /^Emergency Stop$/ }));
  expect(
    (
      view.getByRole("button", {
        name: /^Emergency Stop$/,
      }) as HTMLButtonElement
    ).disabled,
  ).toBe(true);
  expect(requests.filter((request) => request.method !== "GET")).toHaveLength(
    mutationsBefore,
  );
});

test("slow statistics do not delay stop controls and a 202 receipt stays visibly unconfirmed", async () => {
  let release: ((value: Response) => void) | undefined;
  const delayedStats = new Promise<Response>((resolve) => {
    release = resolve;
  });
  connect((request) => {
    if (request.url.pathname === "/api/safety/stats") return delayedStats;
    if (
      request.url.pathname === "/api/safety/emergency-stop" &&
      request.method === "POST"
    )
      return response(
        {
          workspaceId: "workspace-a",
          active: true,
          interruption: {
            pending: true,
            agents: [
              {
                agentId: "slow-provider",
                outcome: "unconfirmed",
                error: "Interruption is still pending",
              },
            ],
          },
        },
        202,
      );
    return undefined;
  });
  const view = render(<DCGPage />);
  await view.findByText("Workspace emergency stop is clear.");
  const stop = view.getByRole("button", { name: /^Emergency Stop$/ });
  expect((stop as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(stop);
  await view.findByText("Workspace emergency stop is active.");
  expect(
    view.getByRole("status").textContent?.includes("Interruption is pending"),
  ).toBe(true);
  expect(view.getByText(/Interruption unconfirmed/)).toBeTruthy();
  expect(
    view.queryByText(/Interruption confirmed; agent paused/) === null,
  ).toBe(true);
  await act(async () => {
    release?.(response({}));
    await delayedStats;
  });
  expect(
    view.getByRole("button", { name: "Clear Emergency Stop" }),
  ).toBeTruthy();
});
