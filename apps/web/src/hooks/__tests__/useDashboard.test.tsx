import { afterEach, describe, expect, mock, test } from "bun:test";
import { createRequire } from "node:module";
import type { Dashboard, Widget, WidgetData } from "@flywheel/shared";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { useDashboard } from "../useDashboard";

try {
  GlobalRegistrator.register();
} catch {
  // Shared DOM test environment.
}
const { act, cleanup, renderHook, waitFor } = await import(
  "@testing-library/react"
);
const originalFetch = globalThis.fetch;
const originalSetInterval = globalThis.setInterval;
const originalClearInterval = globalThis.clearInterval;
const originalAdminKey = process.env["GATEWAY_ADMIN_KEY"];
const originalJwtSecret = process.env["JWT_SECRET"];

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  globalThis.setInterval = originalSetInterval;
  globalThis.clearInterval = originalClearInterval;
  if (originalAdminKey === undefined) delete process.env["GATEWAY_ADMIN_KEY"];
  else process.env["GATEWAY_ADMIN_KEY"] = originalAdminKey;
  if (originalJwtSecret === undefined) delete process.env["JWT_SECRET"];
  else process.env["JWT_SECRET"] = originalJwtSecret;
});

function widget(overrides: Partial<Widget> = {}): Widget {
  return {
    id: "shared-widget",
    type: "metric-card",
    title: "Live fleet",
    position: { x: 0, y: 0, w: 3, h: 2 },
    config: { dataSource: { type: "api", endpoint: "/api/analytics/fleet" } },
    ...overrides,
  };
}
function dashboard(id: string, widgets = [widget()]): Dashboard {
  return {
    id,
    name: id,
    ownerId: "default",
    workspaceId: "default",
    widgets,
    layout: {
      columns: 12,
      rowHeight: 80,
      margin: [10, 10],
      containerPadding: [10, 10],
    },
    sharing: {
      visibility: "private",
      viewers: [],
      editors: [],
      requireAuth: true,
      embedEnabled: false,
    },
    refreshInterval: 0,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
}
function data(value: number): WidgetData {
  return {
    widgetId: "shared-widget",
    data: { value },
    fetchedAt: new Date().toISOString(),
  };
}
function dataPath(id: string) {
  return `/api/dashboards/${id}/widgets/shared-widget/data`;
}

interface PendingRequest {
  path: string;
  method: string;
  signal: AbortSignal | null | undefined;
  resolve: (response: Response) => void;
  reject: (error: Error) => void;
}
function delayedNetwork() {
  const requests: PendingRequest[] = [];
  // Deliberately ignore abort signals: response guards must work even when an
  // intermediary has already buffered a response before cancellation arrives.
  globalThis.fetch = mock(
    (input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) =>
        requests.push({
          path: String(input),
          method: init?.method ?? "GET",
          signal: init?.signal,
          resolve,
          reject,
        }),
      ),
  ) as unknown as typeof globalThis.fetch;
  function matching(path: string, method = "GET") {
    return requests.filter(
      (request) => request.path === path && request.method === method,
    );
  }
  function request(path: string, index = 0, method = "GET") {
    const found = matching(path, method)[index];
    if (!found) throw new Error(`Missing ${method} ${path} request ${index}`);
    return found;
  }
  return { requests, matching, request };
}
async function respond(request: PendingRequest, body: unknown, status = 200) {
  await act(async () =>
    request.resolve(
      status === 204
        ? new Response(null, { status })
        : Response.json({ data: body }, { status }),
    ),
  );
}

describe("custom dashboard live-data hook", () => {
  test("lists persisted dashboards using the actual gateway list envelope", async () => {
    delete process.env["GATEWAY_ADMIN_KEY"];
    delete process.env["JWT_SECRET"];
    const [{ dashboards }, { createDashboard }, { sqlite }] = await Promise.all(
      [
        import("../../../../gateway/src/routes/dashboards"),
        import("../../../../gateway/src/services/dashboard.service"),
        import("../../../../gateway/src/db"),
      ],
    );
    if (sqlite.filename !== ":memory:")
      throw new Error(
        "The route contract test requires an isolated in-memory database.",
      );
    const stored = await createDashboard(
      { name: "Live operations", widgets: [] },
      "default",
    );
    const gatewayRequire = createRequire(
      new URL("../../../../gateway/package.json", import.meta.url),
    );
    const { Hono } = gatewayRequire("hono") as {
      Hono: new () => typeof dashboards;
    };
    const app = new Hono();
    app.route("/api/dashboards", dashboards);
    globalThis.fetch = mock((input: RequestInfo | URL, init?: RequestInit) =>
      app.request(
        new URL(String(input), "http://gateway.test").toString(),
        init,
      ),
    ) as unknown as typeof globalThis.fetch;
    const { result } = renderHook(() =>
      useDashboard(undefined, { autoRefresh: false }),
    );
    await act(async () => result.current.listDashboards());
    expect(
      result.current.dashboards.find((item) => item.id === stored.id),
    ).toMatchObject({ name: "Live operations", widgetCount: 0 });
    expect(result.current.error).toBeNull();
    expect(result.current.loading).toBe(false);
  });

  test("a delayed dashboard definition cannot replace a newer selection", async () => {
    const network = delayedNetwork();
    const { result, rerender } = renderHook(
      ({ id }) => useDashboard(id, { autoRefresh: false }),
      { initialProps: { id: "first" } },
    );
    const oldLoad = network.request("/api/dashboards/first");
    rerender({ id: "second" });
    await respond(
      network.request("/api/dashboards/second"),
      dashboard("second"),
    );
    await respond(network.request(dataPath("second")), data(42));
    await respond(oldLoad, dashboard("first"));
    expect(oldLoad.signal?.aborted).toBe(true);
    expect(result.current.currentDashboard?.id).toBe("second");
    expect(result.current.widgetData.get("shared-widget")?.data).toEqual({
      value: 42,
    });
    expect(network.matching(dataPath("first"))).toHaveLength(0);
  });

  test("dashboard switches discard old widget data and ignore late successes and failures", async () => {
    const network = delayedNetwork();
    const { result, rerender } = renderHook(
      ({ id }) => useDashboard(id, { autoRefresh: false }),
      { initialProps: { id: "first" } },
    );
    await respond(network.request("/api/dashboards/first"), dashboard("first"));
    const oldRequest = network.request(dataPath("first"));
    let olderRefresh: Promise<WidgetData | null> | undefined;
    act(() => {
      olderRefresh = result.current.fetchWidgetData("shared-widget");
    });
    const oldFailure = network.request(dataPath("first"), 1);
    rerender({ id: "second" });
    expect(result.current.widgetData.size).toBe(0);
    await respond(
      network.request("/api/dashboards/second"),
      dashboard("second"),
    );
    await respond(network.request(dataPath("second")), data(27));
    await respond(oldRequest, data(1));
    await act(async () => {
      oldFailure.reject(new Error("Old source unavailable"));
      await olderRefresh;
    });
    expect(oldRequest.signal?.aborted).toBe(true);
    expect(oldFailure.signal?.aborted).toBe(true);
    expect(result.current.widgetData.get("shared-widget")?.data).toEqual({
      value: 27,
    });
    expect(
      result.current.widgetData.get("shared-widget")?.error,
    ).toBeUndefined();
    expect(result.current.currentDashboard?.id).toBe("second");
  });

  test("the newest refresh wins even when earlier requests ignore cancellation", async () => {
    const network = delayedNetwork();
    const { result } = renderHook(() =>
      useDashboard("live", { autoRefresh: false }),
    );
    await respond(network.request("/api/dashboards/live"), dashboard("live"));
    const first = network.request(dataPath("live"));
    let newest: Promise<WidgetData | null> | undefined;
    act(() => {
      newest = result.current.fetchWidgetData("shared-widget");
    });
    await respond(network.request(dataPath("live"), 1), data(88));
    await newest;
    await respond(first, data(4));
    expect(result.current.widgetData.get("shared-widget")?.data).toEqual({
      value: 88,
    });

    let olderFailure: Promise<WidgetData | null> | undefined;
    act(() => {
      olderFailure = result.current.fetchWidgetData("shared-widget");
    });
    const failing = network.request(dataPath("live"), 2);
    act(() => {
      newest = result.current.fetchWidgetData("shared-widget");
    });
    await respond(network.request(dataPath("live"), 3), data(99));
    await newest;
    await act(async () => {
      failing.reject(new Error("Late refresh failure"));
      await olderFailure;
    });
    expect(result.current.widgetData.get("shared-widget")?.data).toEqual({
      value: 99,
    });
    expect(
      result.current.widgetData.get("shared-widget")?.error,
    ).toBeUndefined();
  });

  for (const editor of ["widget", "dashboard"] as const) {
    test(`a ${editor} source edit waits for persistence, clears obsolete data, and automatically loads its replacement`, async () => {
      const network = delayedNetwork();
      const { result } = renderHook(() =>
        useDashboard("live", { autoRefresh: false }),
      );
      await respond(network.request("/api/dashboards/live"), dashboard("live"));
      await respond(network.request(dataPath("live")), data(11));
      let oldRefresh: Promise<WidgetData | null> | undefined;
      act(() => {
        oldRefresh = result.current.fetchWidgetData("shared-widget");
      });
      const oldRequest = network.request(dataPath("live"), 1);
      const configured = widget({
        config: {
          dataSource: {
            type: "api",
            endpoint: "/api/cost-analytics/summary",
            filters: { projectId: "release" },
          },
        },
      });
      let saved: Promise<Widget | Dashboard | null> | undefined;
      act(() => {
        saved =
          editor === "widget"
            ? result.current.updateWidget(configured.id, {
                config: configured.config,
              })
            : result.current.updateDashboard("live", { widgets: [configured] });
      });
      expect(result.current.widgetData.size).toBe(0);
      await act(async () =>
        expect(await result.current.fetchWidgetData(configured.id)).toBeNull(),
      );
      expect(network.matching(dataPath("live"))).toHaveLength(2);
      await respond(
        network.request(
          editor === "widget"
            ? "/api/dashboards/live/widgets/shared-widget"
            : "/api/dashboards/live",
          0,
          "PUT",
        ),
        dashboard("live", [configured]),
      );
      await saved;
      await waitFor(() =>
        expect(network.matching(dataPath("live"))).toHaveLength(3),
      );
      await respond(network.request(dataPath("live"), 2), data(54));
      await respond(oldRequest, data(12));
      await oldRefresh;
      expect(result.current.currentDashboard?.widgets[0]?.config).toEqual(
        configured.config,
      );
      expect(result.current.widgetData.get(configured.id)?.data).toEqual({
        value: 54,
      });
    });
  }

  test("a failed edit from another dashboard cannot roll back the selected dashboard", async () => {
    const network = delayedNetwork();
    const { result, rerender } = renderHook(
      ({ id }) => useDashboard(id, { autoRefresh: false }),
      { initialProps: { id: "first" } },
    );
    await respond(network.request("/api/dashboards/first"), dashboard("first"));
    let editing: Promise<Widget | null> | undefined;
    act(() => {
      editing = result.current.updateWidget("shared-widget", {
        title: "Pending edit",
      });
    });
    const pendingEdit = network.request(
      "/api/dashboards/first/widgets/shared-widget",
      0,
      "PUT",
    );
    rerender({ id: "second" });
    await respond(
      network.request("/api/dashboards/second"),
      dashboard("second", [widget({ title: "Current dashboard" })]),
    );
    await respond(network.request(dataPath("second")), data(7));
    await act(async () => {
      pendingEdit.resolve(
        Response.json(
          { error: { message: "Permission revoked" } },
          { status: 403 },
        ),
      );
      await editing;
    });
    expect(result.current.currentDashboard?.id).toBe("second");
    expect(result.current.currentDashboard?.widgets[0]?.title).toBe(
      "Current dashboard",
    );
    expect(result.current.widgetData.get("shared-widget")?.data).toEqual({
      value: 7,
    });
    expect(result.current.error).toBeNull();
  });

  for (const editor of ["widget", "dashboard"] as const) {
    test(`creating a dashboard releases pending ${editor} source edits from the old selection`, async () => {
      const network = delayedNetwork();
      const { result } = renderHook(() =>
        useDashboard("first", { autoRefresh: false }),
      );
      await respond(
        network.request("/api/dashboards/first"),
        dashboard("first"),
      );
      const configured = widget({
        config: {
          dataSource: { type: "api", endpoint: "/api/cost-analytics/summary" },
        },
      });
      let editing: Promise<Widget | Dashboard | null> | undefined;
      act(() => {
        editing =
          editor === "widget"
            ? result.current.updateWidget(configured.id, {
                config: configured.config,
              })
            : result.current.updateDashboard("first", {
                widgets: [configured],
              });
      });
      let created: Promise<Dashboard | null> | undefined;
      act(() => {
        created = result.current.createDashboard({ name: "created" });
      });
      await respond(
        network.request("/api/dashboards", 0, "POST"),
        dashboard("created"),
      );
      await created;
      const replacement = network.request(dataPath("created"));
      await respond(replacement, data(64));
      await respond(
        network.request(
          editor === "widget"
            ? "/api/dashboards/first/widgets/shared-widget"
            : "/api/dashboards/first",
          0,
          "PUT",
        ),
        dashboard("first", [configured]),
      );
      await editing;
      expect(result.current.currentDashboard?.id).toBe("created");
      expect(result.current.widgetData.get("shared-widget")?.data).toEqual({
        value: 64,
      });
      expect(network.request(dataPath("first")).signal?.aborted).toBe(true);
    });
  }

  test("successful empty-response removal does not roll back or resurrect a late widget response", async () => {
    const network = delayedNetwork();
    const { result } = renderHook(() =>
      useDashboard("live", { autoRefresh: false }),
    );
    await respond(network.request("/api/dashboards/live"), dashboard("live"));
    const oldData = network.request(dataPath("live"));
    let removed: Promise<boolean> | undefined;
    act(() => {
      removed = result.current.removeWidget("shared-widget");
    });
    await respond(
      network.request(
        "/api/dashboards/live/widgets/shared-widget",
        0,
        "DELETE",
      ),
      undefined,
      204,
    );
    expect(await removed).toBe(true);
    await respond(oldData, data(7));
    expect(result.current.currentDashboard?.widgets).toHaveLength(0);
    expect(result.current.widgetData.size).toBe(0);
    expect(result.current.error).toBeNull();
    expect(await result.current.fetchWidgetData("shared-widget")).toBeNull();
    expect(network.matching(dataPath("live"))).toHaveLength(1);
  });

  test("adding a widget loads it without switching dashboards", async () => {
    const network = delayedNetwork();
    const { result, unmount } = renderHook(() =>
      useDashboard("live", { autoRefresh: false }),
    );
    await respond(
      network.request("/api/dashboards/live"),
      dashboard("live", []),
    );
    let added: Promise<Widget | null | undefined> | undefined;
    act(() => {
      added = result.current.addWidget(widget());
    });
    await respond(
      network.request("/api/dashboards/live/widgets", 0, "POST"),
      dashboard("live"),
    );
    await added;
    const request = network.request(dataPath("live"));
    unmount();
    expect(request.signal?.aborted).toBe(true);
    await respond(request, data(15));
  });

  test("per-widget timers start after loading, follow interval edits, and honor disabled refresh", async () => {
    const network = delayedNetwork();
    const timers = new Map<number, { callback: () => void; delay: number }>();
    let nextTimer = 900_000;
    globalThis.setInterval = ((
      handler: () => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      if (delay === 15_000 || delay === 30_000) {
        const id = ++nextTimer;
        timers.set(id, { callback: handler as () => void, delay });
        return id;
      }
      return originalSetInterval(handler, delay, ...args);
    }) as typeof globalThis.setInterval;
    globalThis.clearInterval = ((id: number | undefined) => {
      if (id !== undefined && timers.delete(id)) return;
      originalClearInterval(id);
    }) as typeof globalThis.clearInterval;
    const { result, rerender } = renderHook(
      ({ autoRefresh }) =>
        useDashboard("live", { autoRefresh, refreshInterval: 0 }),
      { initialProps: { autoRefresh: true } },
    );
    expect(timers.size).toBe(0);
    await respond(
      network.request("/api/dashboards/live"),
      dashboard("live", [widget({ refreshInterval: 15 })]),
    );
    expect([...timers.values()].map((timer) => timer.delay)).toEqual([15_000]);
    act(() => {
      [...timers.values()][0]!.callback();
    });
    expect(network.matching(dataPath("live"))).toHaveLength(2);
    let saved: Promise<Widget | null> | undefined;
    act(() => {
      saved = result.current.updateWidget("shared-widget", {
        refreshInterval: 30,
      });
    });
    await respond(
      network.request("/api/dashboards/live/widgets/shared-widget", 0, "PUT"),
      dashboard("live", [widget({ refreshInterval: 30 })]),
    );
    await saved;
    expect([...timers.values()].map((timer) => timer.delay)).toEqual([30_000]);
    rerender({ autoRefresh: false });
    expect(timers.size).toBe(0);
  });
});
