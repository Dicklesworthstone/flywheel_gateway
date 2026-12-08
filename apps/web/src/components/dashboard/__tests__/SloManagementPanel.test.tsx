import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  SloDefinition,
  SloEvaluation,
} from "../../../hooks/useSloManagement";
import { useUiStore } from "../../../stores/ui";
import { SloManagementPanel } from "../SloManagementPanel";

if (typeof document === "undefined") GlobalRegistrator.register();
const { cleanup, fireEvent, render, waitFor, within, act } = await import(
  "@testing-library/react"
);
const originalFetch = globalThis.fetch;
const originalMockMode = useUiStore.getState().mockMode;
const clients = new Set<QueryClient>();
const now = "2026-12-08T02:00:00.000Z";

function definition(overrides: Partial<SloDefinition> = {}): SloDefinition {
  return {
    id: "slo-first",
    name: "Agent details",
    target: "GET /agents/:id",
    source: "http",
    objectiveMs: 1000,
    errorBudgetPercent: 1,
    window: "1h",
    revision: 1,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function evaluation(
  slo: SloDefinition,
  state: SloEvaluation["state"] = "no_data",
): SloEvaluation {
  const observed = state !== "no_data";
  const breached = state === "breached";
  return {
    slo,
    source: slo.source,
    state,
    sampleCount: observed ? 100 : 0,
    violationCount: breached ? 10 : 0,
    errorCount: breached ? 2 : 0,
    p50Ms: observed ? 900 : null,
    p95Ms: observed ? 1050 : null,
    p99Ms: observed ? 1050 : null,
    violationRatePercent: observed ? (breached ? 10 : 0) : null,
    burnRate: observed ? (breached ? 10 : 0) : null,
    breached,
    percentileApproximate: true,
    evaluatedAt: now,
    windowStart: "2026-12-08T01:00:00.000Z",
    lastSampleAt: observed ? now : null,
  };
}

function server(initial: SloDefinition[] = []) {
  const state = {
    definitions: [...initial],
    statuses: new Map<string, SloEvaluation["state"]>(),
    statusError: 0,
    listError: 0,
    writeError: "",
    deleteError: "",
  };
  const requests: Array<{
    path: string;
    method: string;
    body: Record<string, unknown>;
  }> = [];
  globalThis.fetch = Object.assign(
    async (...[input, init]: Parameters<typeof fetch>) => {
      const path = String(input);
      const method = init?.method ?? "GET";
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
      requests.push({ path, method, body });
      if (method === "POST") {
        if (state.writeError)
          return Response.json(
            { error: { message: state.writeError } },
            { status: 400 },
          );
        const existing = state.definitions.find(
          (value) => value.id === body["id"],
        );
        const saved = definition({
          ...body,
          id: existing?.id ?? "created/1",
          revision: existing ? existing.revision + 1 : 1,
        } as Partial<SloDefinition>);
        state.definitions = [
          ...state.definitions.filter((value) => value.id !== saved.id),
          saved,
        ];
        return Response.json({ data: saved }, { status: 201 });
      }
      if (method === "DELETE") {
        if (state.deleteError)
          return Response.json(
            { error: { message: state.deleteError } },
            { status: 503 },
          );
        state.definitions = state.definitions.filter(
          (value) => `/api/slo/${encodeURIComponent(value.id)}` !== path,
        );
        return new Response(null, { status: 204 });
      }
      if (path === "/api/slo")
        return state.listError
          ? Response.json(
              { error: { message: "Admin access required" } },
              { status: state.listError },
            )
          : Response.json({ data: state.definitions });
      if (path === "/api/slo/status")
        return state.statusError
          ? Response.json(
              { error: { message: "Status service unavailable" } },
              { status: state.statusError },
            )
          : Response.json({
              data: state.definitions.map((value) =>
                evaluation(value, state.statuses.get(value.id)),
              ),
            });
      if (path === "/api/slo/targets")
        return Response.json({
          data: [
            {
              target: "GET /agents/:id",
              source: "http",
              firstSeenAt: now,
              lastSeenAt: now,
              sampleCount: 42,
            },
            {
              target: "checkout-probe",
              source: "synthetic",
              firstSeenAt: now,
              lastSeenAt: now,
              sampleCount: 8,
            },
          ],
        });
      return new Response(null, { status: 404 });
    },
    { preconnect: originalFetch.preconnect },
  );
  return { state, requests };
}

function mount() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  clients.add(client);
  client.setQueryData(["dashboard", "telemetry", "slo/status"], { data: [] });
  const ui = render(
    <QueryClientProvider client={client}>
      <SloManagementPanel />
    </QueryClientProvider>,
  );
  return { ui, client };
}

beforeEach(() => useUiStore.setState({ mockMode: false }));
afterEach(() => {
  cleanup();
  for (const client of clients) client.clear();
  clients.clear();
  globalThis.fetch = originalFetch;
  useUiStore.setState({ mockMode: originalMockMode });
});

describe("SLO management", () => {
  test("creates, edits and deletes durable definitions with typed values and refreshes dashboard telemetry", async () => {
    const api = server();
    const { ui, client } = mount();
    await ui.findByText("No service objectives configured.");
    await waitFor(() =>
      expect(
        ui.getByRole("option", { name: "GET /agents/:id · 42 observations" }),
      ).toBeDefined(),
    );
    expect(ui.queryByRole("option", { name: /checkout-probe/ })).toBeNull();
    fireEvent.change(ui.getByLabelText("Objective name"), {
      target: { value: "  Agent API  " },
    });
    fireEvent.change(ui.getByLabelText("Observed targets"), {
      target: { value: "GET /agents/:id" },
    });
    fireEvent.change(ui.getByLabelText("Latency limit (ms)"), {
      target: { value: "750" },
    });
    fireEvent.change(ui.getByLabelText("Error budget (%)"), {
      target: { value: "2.5" },
    });
    fireEvent.change(ui.getByLabelText("Rolling window"), {
      target: { value: "6h" },
    });
    fireEvent.submit(
      ui.getByRole("form", { name: "Create service objective" }),
    );
    await ui.findByText("Saved “Agent API”.");
    expect(
      api.requests.find((request) => request.method === "POST")?.body,
    ).toEqual({
      name: "Agent API",
      target: "GET /agents/:id",
      source: "http",
      objectiveMs: 750,
      errorBudgetPercent: 2.5,
      window: "6h",
    });
    expect(
      client.getQueryState(["dashboard", "telemetry", "slo/status"])
        ?.isInvalidated,
    ).toBe(true);
    expect(ui.getByText("Awaiting samples")).toBeDefined();

    fireEvent.click(ui.getByRole("button", { name: "Edit Agent API" }));
    fireEvent.change(ui.getByLabelText("Objective source"), {
      target: { value: "synthetic" },
    });
    expect(ui.queryByRole("option", { name: /GET \/agents/ })).toBeNull();
    fireEvent.change(ui.getByLabelText("Observed targets"), {
      target: { value: "checkout-probe" },
    });
    fireEvent.change(ui.getByLabelText("Latency limit (ms)"), {
      target: { value: "1500" },
    });
    expect(
      ui.getByText(
        "Saving these measurement changes will reset this objective’s history.",
      ),
    ).toBeDefined();
    fireEvent.submit(ui.getByRole("form", { name: "Edit service objective" }));
    await ui.findByText("Saved “Agent API”.");
    const writes = api.requests.filter((request) => request.method === "POST");
    expect(writes).toHaveLength(2);
    expect(writes[1]?.body).toMatchObject({
      id: "created/1",
      source: "synthetic",
      target: "checkout-probe",
      objectiveMs: 1500,
    });

    fireEvent.click(ui.getByRole("button", { name: "Delete Agent API" }));
    expect(
      api.requests.filter((request) => request.method === "DELETE"),
    ).toHaveLength(0);
    fireEvent.click(
      ui.getByRole("button", { name: "Confirm delete objective" }),
    );
    await ui.findByText("Deleted “Agent API”.");
    expect(
      api.requests.find((request) => request.method === "DELETE")?.path,
    ).toBe("/api/slo/created%2F1");
    expect(ui.getByText("No service objectives configured.")).toBeDefined();
    expect(
      api.requests.filter(
        (request) => request.path === "/api/slo" && request.method === "GET",
      ).length,
    ).toBeGreaterThanOrEqual(4);
  });

  test("distinguishes no data and exact budget breaches without treating approximate p95 as an alert", async () => {
    const idle = definition({ id: "idle", name: "New route" });
    const healthy = definition({ id: "healthy", name: "Healthy route" });
    const breach = definition({ id: "breach", name: "Failing route" });
    const api = server([idle, healthy, breach]);
    api.state.statuses.set(healthy.id, "healthy");
    api.state.statuses.set(breach.id, "breached");
    const { ui } = mount();
    await ui.findByText("Awaiting samples");
    const rows = ui.getAllByRole("listitem");
    expect(
      within(rows[0]!).getByText(/No matching http requests/i),
    ).toBeDefined();
    expect(within(rows[0]!).queryByText(/0×/)).toBeNull();
    expect(within(rows[1]!).getByText("Within budget")).toBeDefined();
    expect(within(rows[1]!).getByText(/p95 1,050 ms/)).toBeDefined();
    expect(within(rows[2]!).getByText("Budget exceeded")).toBeDefined();
    expect(
      within(rows[2]!).getByText("10 of 100 samples violated the objective"),
    ).toBeDefined();
  });

  test("retains failed create and edit drafts and failed deletion selection without retrying writes", async () => {
    const api = server([definition()]);
    const { ui } = mount();
    fireEvent.click(
      await ui.findByRole("button", { name: "Edit Agent details" }),
    );
    api.state.writeError = "The gateway cannot save this objective right now";
    fireEvent.change(ui.getByLabelText("Objective name"), {
      target: { value: "Keep my edit" },
    });
    fireEvent.change(ui.getByLabelText("Latency limit (ms)"), {
      target: { value: "1200" },
    });
    fireEvent.submit(ui.getByRole("form", { name: "Edit service objective" }));
    await ui.findByText(/The gateway cannot save this objective right now/);
    expect(
      (ui.getByLabelText("Objective name") as HTMLInputElement).value,
    ).toBe("Keep my edit");
    expect(
      (ui.getByLabelText("Latency limit (ms)") as HTMLInputElement).value,
    ).toBe("1200");
    expect(
      api.requests.filter((request) => request.method === "POST"),
    ).toHaveLength(1);
    fireEvent.click(ui.getByRole("button", { name: "Cancel editing" }));
    fireEvent.change(ui.getByLabelText("Objective name"), {
      target: { value: "Keep my creation" },
    });
    fireEvent.change(ui.getByLabelText("Objective target"), {
      target: { value: "GET /health" },
    });
    fireEvent.submit(
      ui.getByRole("form", { name: "Create service objective" }),
    );
    await ui.findByText(/The gateway cannot save this objective right now/);
    expect(
      (ui.getByLabelText("Objective name") as HTMLInputElement).value,
    ).toBe("Keep my creation");
    expect(
      api.requests.filter((request) => request.method === "POST"),
    ).toHaveLength(2);

    api.state.deleteError = "Delete service unavailable";
    fireEvent.click(ui.getByRole("button", { name: "Delete Agent details" }));
    fireEvent.click(
      ui.getByRole("button", { name: "Confirm delete objective" }),
    );
    await ui.findByText(/Delete service unavailable/);
    expect(
      ui.getByRole("group", { name: "Confirm objective deletion" }),
    ).toBeDefined();
    expect(
      api.requests.filter((request) => request.method === "DELETE"),
    ).toHaveLength(1);
  });

  test("rejects invalid targets and budget settings before submitting", async () => {
    const api = server();
    const { ui } = mount();
    fireEvent.change(ui.getByLabelText("Objective name"), {
      target: { value: "Invalid settings" },
    });
    fireEvent.change(ui.getByLabelText("Objective target"), {
      target: { value: "GET /agents?token=secret" },
    });
    fireEvent.submit(
      ui.getByRole("form", { name: "Create service objective" }),
    );
    expect(
      await ui.findByText(/Use an HTTP method and route template/),
    ).toBeDefined();
    fireEvent.change(ui.getByLabelText("Objective target"), {
      target: { value: "GET /agents/:id" },
    });
    fireEvent.change(ui.getByLabelText("Error budget (%)"), {
      target: { value: "0" },
    });
    fireEvent.submit(
      ui.getByRole("form", { name: "Create service objective" }),
    );
    expect(
      await ui.findByText("Error budget must be between 0.01% and 50%."),
    ).toBeDefined();
    expect(
      api.requests.filter((request) => request.method === "POST"),
    ).toHaveLength(0);
  });

  test("shows access failures and failed refreshes without displaying empty or stale healthy states", async () => {
    const slo = definition();
    const api = server([slo]);
    api.state.statuses.set(slo.id, "healthy");
    const { ui, client } = mount();
    await ui.findByText("Within budget");
    api.state.statusError = 503;
    await act(() =>
      client.invalidateQueries({ queryKey: ["dashboard", "slo-management"] }),
    );
    await ui.findByText(/Could not load current SLO status/);
    expect(ui.queryByText("Within budget")).toBeNull();
    expect(ui.queryByText(/0 of 100/)).toBeNull();
    api.state.listError = 403;
    await act(() =>
      client.invalidateQueries({ queryKey: ["dashboard", "slo-management"] }),
    );
    expect(
      await ui.findByText(/Administrator access required.*HTTP 403/),
    ).toBeDefined();
    expect(ui.queryByText("No service objectives configured.")).toBeNull();
  });

  test("mock mode makes no SLO requests and exposes no live mutations", async () => {
    const api = server();
    useUiStore.setState({ mockMode: true });
    const { ui } = mount();
    expect(
      ui.getByText(
        "Turn off mock mode to view and manage live service objectives.",
      ),
    ).toBeDefined();
    await act(async () => {
      await Promise.resolve();
    });
    expect(api.requests).toHaveLength(0);
    expect(ui.queryByRole("form")).toBeNull();
    expect(ui.queryByRole("button")).toBeNull();
  });
});
