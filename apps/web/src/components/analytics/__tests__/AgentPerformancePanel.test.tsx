import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useUiStore } from "../../../stores/ui";
import { AgentPerformancePanel } from "../AgentPerformancePanel";

try {
  GlobalRegistrator.register();
} catch {
  // Another DOM test may already have registered the environment.
}
const { cleanup, fireEvent, render, waitFor } = await import(
  "@testing-library/react"
);
const originalFetch = globalThis.fetch;
const clients = new Set<QueryClient>();

function summary(
  agentId = "agent-a",
  period = "24h",
  completed = 2,
  measured = 2,
) {
  const identity = { agentId, period };
  return {
    ...identity,
    productivity: {
      ...identity,
      tasksCompleted: completed,
      successfulTasks: completed / 2,
      failedTasks: completed / 2,
      pendingTasks: 1,
      interruptedTasks: 1,
      measuredTokenTasks: measured,
      totalTokens: measured * 300,
    },
    successRate: { ...identity, successRate: completed > 0 ? 50 : 0 },
    duration: {
      ...identity,
      measuredTasks: completed,
      avgDuration: completed > 0 ? 1500 : 0,
      median: completed > 0 ? 1000 : 0,
      p95: completed > 0 ? 2000 : 0,
    },
    efficiency: {
      ...identity,
      completedTasks: completed,
      measuredTasks: measured,
      unmeasuredTasks: completed - measured,
      fleetMeasuredTasks: measured,
      avgTokensPerTask: measured > 0 ? 300 : null,
      avgPromptTokens: measured > 0 ? 100 : null,
      avgCompletionTokens: measured > 0 ? 200 : null,
      vsFleetAverage: measured > 0 ? 0 : null,
    },
    quality: {
      ...identity,
      errorsByCategory: completed > 0 ? { timeout: 1 } : {},
    },
    recommendations: [],
  };
}

function response(data: unknown) {
  return Response.json({ data });
}

function server(respond: (url: URL) => Response | Promise<Response>) {
  const requests: URL[] = [];
  const fetch = mock(async (input: string | URL | Request) => {
    const url = new URL(String(input), "http://gateway.test");
    requests.push(url);
    return respond(url);
  });
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
  return { fetch, requests };
}

function renderPanel(agentId = "agent-a") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  clients.add(client);
  const content = (selected: string) => (
    <QueryClientProvider client={client}>
      <AgentPerformancePanel agentId={selected} />
    </QueryClientProvider>
  );
  const view = render(content(agentId));
  return {
    ...view,
    selectAgent: (selected: string) => view.rerender(content(selected)),
  };
}

beforeEach(() => useUiStore.getState().setMockMode(false));
afterEach(() => {
  cleanup();
  for (const client of clients) client.clear();
  clients.clear();
  globalThis.fetch = originalFetch;
  useUiStore.getState().setMockMode(false);
});

describe("AgentPerformancePanel", () => {
  test("loads measured outcomes, durations and token coverage with their limits", async () => {
    let finish: ((result: Response) => void) | undefined;
    const pending = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const api = server(() => pending);
    const view = renderPanel();
    expect(view.getByRole("status").textContent).toContain(
      "Loading performance",
    );
    finish?.(response(summary()));
    await view.findByText("2 of 2 completed turns measured");
    expect(
      view.getByText("Average duration").nextElementSibling?.textContent,
    ).toBe("1.5 s");
    expect(
      view.getByText("Tokens per measured turn").nextElementSibling
        ?.textContent,
    ).toBe("300");
    expect(
      view.getByText("Returned to idle").nextElementSibling?.textContent,
    ).toBe("1 (50%)");
    expect(view.getByText("timeout: 1")).toBeDefined();
    expect(
      view.getByText(/does not verify that the requested work was correct/),
    ).toBeDefined();
    expect(api.requests[0]?.pathname).toBe("/api/analytics/agents/agent-a");
    expect(api.requests[0]?.searchParams.get("period")).toBe("24h");
  });

  test("switches period and agent without displaying the previous selection's metrics", async () => {
    let finish: ((result: Response) => void) | undefined;
    const pending = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const api = server((url) => {
      const id = decodeURIComponent(url.pathname.split("/").at(-1)!);
      const period = url.searchParams.get("period")!;
      if (id === "agent-a" && period === "7d") return pending;
      return response(summary(id, period));
    });
    const view = renderPanel();
    await view.findByText("2 of 2 completed turns measured");
    fireEvent.change(view.getByLabelText("Performance period"), {
      target: { value: "7d" },
    });
    await view.findByText("Loading performance…");
    expect(view.queryByText("2 of 2 completed turns measured")).toBeNull();
    finish?.(response(summary("agent-a", "7d", 0, 0)));
    await view.findByText("No completed turns in this period.");
    view.selectAgent("agent/b");
    await view.findByText("2 of 2 completed turns measured");
    expect(view.queryByText("No completed turns in this period.")).toBeNull();
    expect(
      api.requests.map((request) => request.pathname + request.search),
    ).toEqual([
      "/api/analytics/agents/agent-a?period=24h",
      "/api/analytics/agents/agent-a?period=7d",
      "/api/analytics/agents/agent%2Fb?period=7d",
    ]);
  });

  test("keeps unknown provider usage distinct from a measured zero", async () => {
    server(() => response(summary("agent-a", "24h", 2, 0)));
    const view = renderPanel();
    await view.findByText("0 of 2 completed turns measured");
    expect(
      view.getByText("Tokens per measured turn").nextElementSibling
        ?.textContent,
    ).toBe("Not measured");
    expect(
      view.getByText("Total measured tokens").nextElementSibling?.textContent,
    ).toBe("Not measured");
    expect(
      view.getByText(/2 completed turns have no complete provider usage/),
    ).toBeDefined();
    expect(view.queryByText(/the fleet average for this period/)).toBeNull();
  });

  test("shows an empty completed cohort while retaining pending and interrupted counts", async () => {
    server(() => response(summary("agent-a", "24h", 0, 0)));
    const view = renderPanel();
    await view.findByText("No completed turns in this period.");
    expect(view.getByText("Pending").nextElementSibling?.textContent).toBe("1");
    expect(view.getByText("Interrupted").nextElementSibling?.textContent).toBe(
      "1",
    );
    expect(
      view.getByText("Average duration").nextElementSibling?.textContent,
    ).toBe("Not measured");
    expect(
      view.getByText("Returned to idle").nextElementSibling?.textContent,
    ).toBe("0");
  });

  test("shows request failure and recovers through an explicit retry", async () => {
    let failed = true;
    const api = server(() =>
      failed
        ? Response.json(
            { error: { message: "History storage unavailable" } },
            { status: 503 },
          )
        : response(summary()),
    );
    const view = renderPanel();
    expect((await view.findByRole("alert")).textContent).toContain(
      "History storage unavailable",
    );
    expect(view.queryByText("2 of 2 completed turns measured")).toBeNull();
    failed = false;
    fireEvent.click(view.getByRole("button", { name: "Retry performance" }));
    await view.findByText("2 of 2 completed turns measured");
    expect(api.fetch).toHaveBeenCalledTimes(2);
  });

  test("rejects a response for another agent or period", async () => {
    let data = summary("agent-b");
    const api = server(() => response(data));
    const view = renderPanel();
    expect((await view.findByRole("alert")).textContent).toContain(
      "does not match the selected agent and period",
    );
    data = summary();
    data.efficiency.period = "7d";
    fireEvent.click(view.getByRole("button", { name: "Retry performance" }));
    await waitFor(() => expect(api.fetch).toHaveBeenCalledTimes(2));
    await waitFor(() => expect((view.getByRole("button", { name: "Refresh performance" }) as HTMLButtonElement).disabled).toBe(false));
    expect(view.getByRole("alert").textContent).toContain("does not match the selected agent and period");
    expect(view.queryByText("2 of 2 completed turns measured")).toBeNull();
  });

  test("does not request live analytics or fabricate performance in demo mode", () => {
    const api = server(() => response(summary()));
    useUiStore.getState().setMockMode(true);
    const view = renderPanel();
    expect(
      view.getByText("Turn off demo mode to view measured agent performance."),
    ).toBeDefined();
    expect(
      (view.getByLabelText("Performance period") as HTMLSelectElement).disabled,
    ).toBe(true);
    expect(api.fetch).not.toHaveBeenCalled();
  });
});
