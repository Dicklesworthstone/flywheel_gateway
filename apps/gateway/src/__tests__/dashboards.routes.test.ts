/**
 * Dashboard routes auth hardening tests.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHmac } from "node:crypto";
import type { Widget, WidgetData, WidgetType } from "@flywheel/shared";
import { Hono } from "hono";
import { costRecords, db, sqlite } from "../db";
import { authMiddleware } from "../middleware/auth";
import { agents as agentsRoutes } from "../routes/agents";
import { collaboration as collaborationRoutes } from "../routes/collaboration";
import { costAnalytics } from "../routes/cost-analytics";
import {
  dashboardDataSourceMiddleware,
  dashboards as dashboardsRoutes,
} from "../routes/dashboards";
import { notifications } from "../routes/notifications";
import { velocity as velocityRoutes } from "../routes/velocity";
import { _clearAgentsForTest, _registerAgentForTest } from "../services/agent";
import {
  clearConflictState,
  detectResourceContention,
  recordResourceAccess,
} from "../services/conflict.service";
import { clearCostData } from "../services/cost-tracker.service";
import {
  clearDashboardStore,
  createDashboard,
  getDashboard,
  listPermissions,
} from "../services/dashboard.service";
import {
  clearNotifications,
  createNotification,
} from "../services/notification.service";
import {
  _clearAllReservations,
  _getReservationStore,
  createReservation,
} from "../services/reservation.service";
import { getHub } from "../ws/hub";

const TEST_JWT_SECRET = crypto.randomUUID();

function createJwt(payload: Record<string, unknown>, secret: string) {
  const header = { alg: "HS256", typ: "JWT" };
  const headerB64 = Buffer.from(JSON.stringify(header)).toString("base64url");
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const data = `${headerB64}.${payloadB64}`;
  const signature = createHmac("sha256", secret)
    .update(data)
    .digest("base64url");
  return `${data}.${signature}`;
}

function createApp() {
  const app = new Hono();
  app.use("*", authMiddleware());
  app.use("/dashboards/*", dashboardDataSourceMiddleware(app));
  app.route("/cost-analytics", costAnalytics);
  app.route("/agents", agentsRoutes);
  app.route("/notifications", notifications);
  app.route("/dashboards", dashboardsRoutes);
  app.route("/velocity", velocityRoutes);
  app.route("/collaboration", collaborationRoutes);
  return app;
}

function dashboardUserHeaders(userId: string) {
  return {
    Authorization: `Bearer ${createJwt({ sub: userId }, TEST_JWT_SECRET)}`,
    "Content-Type": "application/json",
  };
}

describe("Live dashboard widget routes", () => {
  beforeEach(async () => {
    delete process.env["JWT_SECRET"];
    delete process.env["GATEWAY_ADMIN_KEY"];
    await clearDashboardStore();
    await clearCostData();
    clearNotifications();
  });
  afterEach(() => {
    delete process.env["JWT_SECRET"];
    delete process.env["GATEWAY_ADMIN_KEY"];
    clearNotifications();
  });

  function liveWidget(
    type: WidgetType,
    endpoint: string,
    filters?: Record<string, unknown>,
  ): Widget {
    return {
      id: crypto.randomUUID(),
      title: "Live operations",
      type,
      position: { x: 0, y: 0, w: 4, h: 3 },
      config: {
        dataSource: { type: "api", endpoint, ...(filters ? { filters } : {}) },
      },
    };
  }
  async function load(
    app: ReturnType<typeof createApp>,
    dashboardId: string,
    widgetId: string,
    userId?: string,
  ): Promise<WidgetData> {
    const response = await app.request(
      `/dashboards/${dashboardId}/widgets/${widgetId}/data`,
      { headers: userId ? dashboardUserHeaders(userId) : {} },
    );
    expect(response.status).toBe(200);
    return (await response.json()).data as WidgetData;
  }

  it("returns real zero spend for an empty database and live filtered spend after recording usage", async () => {
    const filters = {
      projectId: "widget-project",
      since: "2026-01-01T00:00:00Z",
      until: "2026-01-02T00:00:00Z",
    };
    const widgets = [
      liveWidget("metric-card", "/api/cost-analytics/summary", filters),
      liveWidget("line-chart", "/api/cost-analytics/trends/hourly", filters),
      liveWidget("line-chart", "/api/cost-analytics/trends/daily", filters),
      liveWidget(
        "cost-breakdown",
        "/api/cost-analytics/breakdown/model",
        filters,
      ),
      liveWidget(
        "pie-chart",
        "/api/cost-analytics/breakdown/provider",
        filters,
      ),
      liveWidget("heatmap", "/api/cost-analytics/trends/hourly", filters),
    ];
    const dashboard = await createDashboard(
      { name: "Real cost widgets", widgets },
      "default",
    );
    const app = createApp();
    expect((await load(app, dashboard.id, widgets[0]!.id)).data).toEqual({
      value: 0,
      label: "Recorded spend",
      unit: "USD",
    });
    const usage = (
      id: string,
      timestamp: string,
      totalCostUnits: number,
      projectId = "widget-project",
    ) => ({
      id,
      timestamp: new Date(timestamp),
      projectId,
      model: "test-model",
      provider: "openai",
      promptTokens: 100,
      completionTokens: 20,
      promptCostUnits: totalCostUnits,
      completionCostUnits: 0,
      totalCostUnits,
      success: true,
    });
    await db
      .insert(costRecords)
      .values([
        usage("widget-cost-1", "2026-01-01T01:10:00Z", 125_000),
        usage("widget-cost-2", "2026-01-01T01:20:00Z", 12_500),
        usage(
          "widget-cost-other-project",
          "2026-01-01T01:10:00Z",
          900_000,
          "other-project",
        ),
        usage("widget-cost-other-date", "2026-01-03T01:10:00Z", 500_000),
      ]);
    const results = await Promise.all(
      widgets.map((widget) => load(app, dashboard.id, widget.id)),
    );
    for (const result of results) expect(result.error).toBeUndefined();
    expect(results[0]!.data).toEqual({
      value: 1.375,
      label: "Recorded spend",
      unit: "USD",
    });
    expect(results[1]!.data).toMatchObject({
      series: [{ data: [{ x: "2026-01-01T01:00:00.000Z", y: 1.375 }] }],
    });
    expect(results[2]!.data).toMatchObject({
      series: [{ data: [{ x: "2026-01-01T00:00:00.000Z", y: 1.375 }] }],
    });
    expect(results[3]!.data).toEqual({
      items: [{ label: "test-model", value: 1.375 }],
      horizontal: true,
    });
    expect(results[4]!.data).toMatchObject({
      items: [{ label: "openai", value: 1.375 }],
    });
    expect(results[5]!.data).toMatchObject({
      rows: [{ label: "2026-01-01T01:00:00.000Z", cells: [{ value: 1.375 }] }],
    });
  });

  it("uses the viewer's notification identity on a shared dashboard and rejects another recipient", async () => {
    process.env["JWT_SECRET"] = TEST_JWT_SECRET;
    for (const recipientId of ["owner", "viewer"]) {
      await createNotification({
        type: "system.notice",
        category: "system",
        priority: "normal",
        title: `${recipientId} private notice`,
        body: "Private details",
        recipientId,
        source: { type: "system" },
      });
    }
    const personal = liveWidget("activity-feed", "/api/notifications");
    const forged = liveWidget("activity-feed", "/api/notifications", {
      recipient_id: "owner",
    });
    const dashboard = await createDashboard(
      {
        name: "Shared",
        widgets: [personal, forged],
        sharing: { viewers: ["viewer"] },
      },
      "owner",
    );
    const app = createApp();
    const result = await load(app, dashboard.id, personal.id, "viewer");
    expect(result.error).toBeUndefined();
    expect(result.data).toMatchObject({
      events: [{ title: "viewer private notice" }],
    });
    expect(JSON.stringify(result.data)).not.toContain("owner private notice");
    const denied = await load(app, dashboard.id, forged.id, "viewer");
    expect(denied.data).toBeNull();
    expect(denied.error).toContain("403");
    const forbiddenDashboard = await app.request(
      `/dashboards/${dashboard.id}/widgets/${personal.id}/data`,
      { headers: dashboardUserHeaders("outsider") },
    );
    expect(forbiddenDashboard.status).toBe(403);
  });

  it("keeps admin-only source restrictions even for the dashboard owner", async () => {
    process.env["JWT_SECRET"] = TEST_JWT_SECRET;
    const widget = liveWidget("agent-list", "/api/agents");
    const dashboard = await createDashboard(
      { name: "Private fleet", widgets: [widget] },
      "ordinary-user",
    );
    const result = await load(
      createApp(),
      dashboard.id,
      widget.id,
      "ordinary-user",
    );
    expect(result.data).toBeNull();
    expect(result.error).toContain("403");
  });

  it("uses the selected dashboard identity for admin-key notification widgets", async () => {
    process.env["GATEWAY_ADMIN_KEY"] = "dashboard-admin-fixture";
    const app = createApp();
    for (const userId of ["default", "selected-operator"]) {
      await createNotification({
        type: "system.notice",
        category: "system",
        priority: "normal",
        title: `${userId} notification`,
        body: "Details",
        recipientId: userId,
        source: { type: "system" },
      });
      const widget = liveWidget("activity-feed", "/api/notifications");
      const dashboard = await createDashboard(
        { name: "Admin notifications", widgets: [widget] },
        userId,
      );
      const response = await app.request(
        `/dashboards/${dashboard.id}/widgets/${widget.id}/data`,
        {
          headers: {
            Authorization: "Bearer dashboard-admin-fixture",
            ...(userId !== "default" ? { "X-User-Id": userId } : {}),
          },
        },
      );
      expect(response.status).toBe(200);
      const result = (await response.json()).data as WidgetData;
      expect(result.error).toBeUndefined();
      expect(result.data).toMatchObject({
        events: [{ title: `${userId} notification` }],
      });
    }
  });

  it("uses the local dashboard identity for notifications when authentication is disabled", async () => {
    await createNotification({
      type: "system.notice",
      category: "system",
      priority: "normal",
      title: "Local operator notice",
      body: "Details",
      recipientId: "default",
      source: { type: "system" },
    });
    const widget = liveWidget("activity-feed", "/api/notifications");
    const dashboard = await createDashboard(
      { name: "Local", widgets: [widget] },
      "default",
    );
    const result = await load(createApp(), dashboard.id, widget.id);
    expect(result.error).toBeUndefined();
    expect(result.data).toMatchObject({
      events: [{ title: "Local operator notice" }],
    });
  });
});

describe("Dashboard Routes", () => {
  beforeEach(async () => {
    await clearDashboardStore();
    _clearAllReservations();
    delete process.env["GATEWAY_ADMIN_KEY"];
  });

  afterEach(() => {
    _clearAllReservations();
    delete process.env["JWT_SECRET"];
    delete process.env["GATEWAY_ADMIN_KEY"];
  });

  it("ignores X-User headers when JWT auth is enabled", async () => {
    process.env["JWT_SECRET"] = TEST_JWT_SECRET;

    await createDashboard({ name: "User A Dashboard" }, "user-a");
    await createDashboard({ name: "User B Dashboard" }, "user-b");

    const app = createApp();
    const token = createJwt({ sub: "user-a" }, TEST_JWT_SECRET);

    const res = await app.request("/dashboards", {
      headers: {
        Authorization: `Bearer ${token}`,
        "X-User-Id": "user-b",
      },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.object).toBe("list");

    const items = body.data as Array<{ name: string }>;
    expect(items.some((d) => d.name === "User A Dashboard")).toBe(true);
    expect(items.some((d) => d.name === "User B Dashboard")).toBe(false);
  });

  it("allows X-User headers when auth is disabled (local dev mode)", async () => {
    delete process.env["JWT_SECRET"];

    await createDashboard({ name: "User B Dashboard" }, "user-b");

    const app = createApp();
    const res = await app.request("/dashboards", {
      headers: {
        "X-User-Id": "user-b",
      },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.object).toBe("list");

    const items = body.data as Array<{ name: string }>;
    expect(items.some((d) => d.name === "User B Dashboard")).toBe(true);
  });

  it("denies editor sharing changes through general updates without changing content or permissions", async () => {
    process.env["JWT_SECRET"] = TEST_JWT_SECRET;
    const dashboard = await createDashboard(
      {
        name: "Private operations",
        description: "Owner-controlled audience",
        sharing: { editors: ["editor"], viewers: ["viewer"] },
      },
      "owner",
    );
    const initialPermissions = await listPermissions(dashboard.id);
    const app = createApp();

    for (const sharing of [
      { visibility: "public" },
      { teamId: "another-team" },
      { viewers: ["outsider"] },
      { editors: ["outsider"] },
      { publicSlug: "exposed-operations" },
      { requireAuth: false },
      { embedEnabled: true },
      {},
    ]) {
      const denied = await app.request(`/dashboards/${dashboard.id}`, {
        method: "PUT",
        headers: {
          ...dashboardUserHeaders("editor"),
          "X-User-Id": "owner",
        },
        body: JSON.stringify({ name: "Unapproved edit", sharing }),
      });
      expect(denied.status).toBe(403);
      expect((await denied.json()).error.code).toBe("FORBIDDEN");
      expect(await getDashboard(dashboard.id)).toEqual(dashboard);
      expect(await listPermissions(dashboard.id)).toEqual(initialPermissions);
    }

    const outsider = await app.request(`/dashboards/${dashboard.id}`, {
      headers: dashboardUserHeaders("outsider"),
    });
    expect(outsider.status).toBe(403);
  });

  it("lets editors update dashboard content while retaining the owner's audience", async () => {
    process.env["JWT_SECRET"] = TEST_JWT_SECRET;
    const dashboard = await createDashboard(
      {
        name: "Original",
        sharing: { editors: ["editor"], viewers: ["viewer"] },
      },
      "owner",
    );
    const app = createApp();
    const edited = await app.request(`/dashboards/${dashboard.id}`, {
      method: "PUT",
      headers: dashboardUserHeaders("editor"),
      body: JSON.stringify({
        name: "Operations overview",
        description: "Current status",
        refreshInterval: 30,
      }),
    });
    expect(edited.status).toBe(200);
    const { data } = await edited.json();
    expect(data.name).toBe("Operations overview");
    expect(data.description).toBe("Current status");
    expect(data.refreshInterval).toBe(30);
    expect(data.sharing).toEqual(dashboard.sharing);

    const viewer = await app.request(`/dashboards/${dashboard.id}`, {
      method: "PUT",
      headers: dashboardUserHeaders("viewer"),
      body: JSON.stringify({ name: "Viewer edit" }),
    });
    expect(viewer.status).toBe(403);
    expect((await getDashboard(dashboard.id))?.name).toBe(
      "Operations overview",
    );
  });

  it("allows owners to manage sharing through both update endpoints", async () => {
    process.env["JWT_SECRET"] = TEST_JWT_SECRET;
    const dashboard = await createDashboard({ name: "Private" }, "owner");
    const app = createApp();
    const combined = await app.request(`/dashboards/${dashboard.id}`, {
      method: "PUT",
      headers: dashboardUserHeaders("owner"),
      body: JSON.stringify({
        name: "Shared operations",
        sharing: { viewers: ["reader"], editors: ["editor"] },
      }),
    });
    expect(combined.status).toBe(200);
    expect((await combined.json()).data.name).toBe("Shared operations");
    expect(
      (
        await app.request(`/dashboards/${dashboard.id}`, {
          headers: dashboardUserHeaders("reader"),
        })
      ).status,
    ).toBe(200);

    const denied = await app.request(`/dashboards/${dashboard.id}/sharing`, {
      method: "PUT",
      headers: dashboardUserHeaders("editor"),
      body: JSON.stringify({ visibility: "public" }),
    });
    expect(denied.status).toBe(403);

    const published = await app.request(`/dashboards/${dashboard.id}/sharing`, {
      method: "PUT",
      headers: dashboardUserHeaders("owner"),
      body: JSON.stringify({ visibility: "public", publicSlug: "operations" }),
    });
    expect(published.status).toBe(200);
    expect(
      (
        await app.request("/dashboards/public/operations", {
          headers: dashboardUserHeaders("outsider"),
        })
      ).status,
    ).toBe(200);
  });

  it("removes revoked dashboard metadata from favorites while keeping authorized bookmarks", async () => {
    process.env["JWT_SECRET"] = TEST_JWT_SECRET;
    const dashboard = await createDashboard(
      {
        name: "Sensitive project",
        description: "Private future work",
        sharing: { viewers: ["reader"], editors: ["editor"] },
      },
      "owner",
    );
    const app = createApp();
    for (const userId of ["owner", "reader", "editor"]) {
      const bookmarked = await app.request(
        `/dashboards/${dashboard.id}/favorite`,
        {
          method: "POST",
          headers: dashboardUserHeaders(userId),
        },
      );
      expect(bookmarked.status).toBe(200);
    }
    const before = await app.request("/dashboards/favorites", {
      headers: dashboardUserHeaders("reader"),
    });
    expect(
      (await before.json()).data.map((item: { id: string }) => item.id),
    ).toEqual([dashboard.id]);

    const revoked = await app.request(
      `/dashboards/${dashboard.id}/permissions/reader`,
      {
        method: "DELETE",
        headers: dashboardUserHeaders("owner"),
      },
    );
    expect(revoked.status).toBe(200);
    const after = await app.request("/dashboards/favorites", {
      headers: dashboardUserHeaders("reader"),
    });
    expect(after.status).toBe(200);
    expect((await after.json()).data).toEqual([]);
    expect(
      (
        await app.request(`/dashboards/${dashboard.id}`, {
          headers: dashboardUserHeaders("reader"),
        })
      ).status,
    ).toBe(403);
    for (const userId of ["owner", "editor"]) {
      const allowed = await app.request("/dashboards/favorites", {
        headers: dashboardUserHeaders(userId),
      });
      expect(
        (await allowed.json()).data.map((item: { id: string }) => item.id),
      ).toEqual([dashboard.id]);
    }
  });

  it("hides formerly public favorites after the owner makes a dashboard private", async () => {
    process.env["JWT_SECRET"] = TEST_JWT_SECRET;
    const dashboard = await createDashboard(
      { name: "Published", sharing: { visibility: "public" } },
      "owner",
    );
    const app = createApp();
    const bookmarked = await app.request(
      `/dashboards/${dashboard.id}/favorite`,
      {
        method: "POST",
        headers: dashboardUserHeaders("reader"),
      },
    );
    expect(bookmarked.status).toBe(200);
    const before = await app.request("/dashboards/favorites", {
      headers: dashboardUserHeaders("reader"),
    });
    expect((await before.json()).data).toHaveLength(1);

    const hidden = await app.request(`/dashboards/${dashboard.id}/sharing`, {
      method: "PUT",
      headers: dashboardUserHeaders("owner"),
      body: JSON.stringify({ visibility: "private" }),
    });
    expect(hidden.status).toBe(200);
    const after = await app.request("/dashboards/favorites", {
      headers: dashboardUserHeaders("reader"),
    });
    expect(after.status).toBe(200);
    expect((await after.json()).data).toEqual([]);
  });
});

describe("Velocity Dashboard Routes (/velocity)", () => {
  beforeEach(() => {
    _clearAllReservations();
    delete process.env["JWT_SECRET"];
    delete process.env["GATEWAY_ADMIN_KEY"];
    sqlite.exec("SAVEPOINT velocity_dashboard_routes");
    sqlite.exec("DELETE FROM history");
    sqlite.exec("DELETE FROM handoff_records");
    sqlite.exec("DELETE FROM br_mutation_events");
    sqlite.exec("DELETE FROM scanner_scans");
    sqlite.exec(
      "DELETE FROM gateway_kv_store WHERE namespace LIKE 'context-packs:%'",
    );
  });

  afterEach(() => {
    sqlite.exec("ROLLBACK TO velocity_dashboard_routes");
    sqlite.exec("RELEASE velocity_dashboard_routes");
    _clearAllReservations();
  });

  it("GET /velocity/score reports unavailable observations for an empty database", async () => {
    const app = createApp();
    const res = await app.request("/velocity/score?period=7d");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.object).toBe("velocity_score");
    expect(body.data.period).toBe("7d");
    expect(body.data.overall_score).toBeNull();
    expect(Object.values(body.data.components)).toEqual([
      null,
      null,
      null,
      null,
      null,
    ]);
    expect(body.data.coverage.status).toBe("unavailable");
    expect(body.data.evidence.completed_interactions).toBe(0);
  });

  it("GET /velocity/score rejects invalid period parameter", async () => {
    const app = createApp();
    const res = await app.request("/velocity/score?period=invalid");
    expect(res.status).toBe(400);
  });

  it("GET /velocity/stages returns metrics for all 5 Flywheel stages", async () => {
    const app = createApp();
    const res = await app.request("/velocity/stages");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.object).toBe("velocity_stages");
    expect(body.data.plan).toBeDefined();
    expect(body.data.coordinate).toBeDefined();
    expect(body.data.execute).toBeDefined();
    expect(body.data.scan).toBeDefined();
    expect(body.data.remember).toBeDefined();
  });

  it("GET /velocity/learning, /trends, and /history return structured analytics", async () => {
    const app = createApp();

    const learningRes = await app.request("/velocity/learning");
    expect(learningRes.status).toBe(200);
    const learningBody = await learningRes.json();
    expect(learningBody.data.improvement_rate.overall).toBeNull();
    expect(learningBody.data.sample_size.current).toBe(0);

    const trendsRes = await app.request("/velocity/trends");
    expect(trendsRes.status).toBe(200);
    const trendsBody = await trendsRes.json();
    expect(trendsBody.data.forecast_7d).toBeNull();
    expect(trendsBody.data.confidence).toBeNull();
    expect(Array.isArray(trendsBody.data.recommendations)).toBe(true);

    const historyRes = await app.request("/velocity/history?period=30d");
    expect(historyRes.status).toBe(200);
    const historyBody = await historyRes.json();
    expect(historyBody.data.period).toBe("30d");
    expect(historyBody.data.points.length).toBe(30);
    expect(
      historyBody.data.points.every(
        (point: { score: number | null }) => point.score === null,
      ),
    ).toBe(true);
  });
});

describe("Collaboration Graph Routes (/collaboration)", () => {
  beforeEach(() => {
    _clearAllReservations();
    _clearAgentsForTest();
    clearConflictState();
    delete process.env["JWT_SECRET"];
    delete process.env["GATEWAY_ADMIN_KEY"];
  });

  afterEach(() => {
    _clearAllReservations();
    _clearAgentsForTest();
    clearConflictState();
    delete process.env["JWT_SECRET"];
    delete process.env["GATEWAY_ADMIN_KEY"];
  });

  it("reflects live reservations, conflicts, agents, and edges in /collaboration/graph", async () => {
    // Agent 1 acquires an exclusive reservation
    const r1 = await createReservation({
      projectId: "default",
      agentId: "agent-holder",
      patterns: ["src/routes/collaboration.ts"],
      mode: "exclusive",
      ttl: 300,
    });
    expect(r1.granted).toBe(true);

    // Agent 2 attempts a conflicting exclusive reservation
    const r2 = await createReservation({
      projectId: "default",
      agentId: "agent-waiter",
      patterns: ["src/routes/collaboration.ts"],
      mode: "exclusive",
      ttl: 300,
    });
    expect(r2.granted).toBe(false);

    const app = createApp();
    const graphRes = await app.request("/collaboration/graph");
    expect(graphRes.status).toBe(200);
    const graphBody = await graphRes.json();
    expect(graphBody.object).toBe("collaboration_graph");

    const data = graphBody.data;
    expect(data.reservations.length).toBeGreaterThanOrEqual(1);
    const resNode = data.reservations.find(
      (r: { id: string }) => r.id === r1.reservation!.id,
    );
    expect(resNode).toBeDefined();
    expect(resNode.holderId).toBe("agent-holder");
    expect(resNode.waiters).toContain("agent-waiter");

    expect(data.conflicts.length).toBeGreaterThanOrEqual(1);
    expect(
      data.agents.some(
        (a: { agentId: string }) => a.agentId === "agent-holder",
      ),
    ).toBe(true);
    expect(
      data.agents.some(
        (a: { agentId: string; status: string }) =>
          a.agentId === "agent-waiter" && a.status === "waiting",
      ),
    ).toBe(true);
    expect(
      data.edges.some((e: { type: string }) => e.type === "reservation"),
    ).toBe(true);
    expect(data.edges.some((e: { type: string }) => e.type === "waiting")).toBe(
      true,
    );
    expect(data.stats.totalReservations).toBeGreaterThanOrEqual(1);
    expect(data.stats.activeConflicts).toBeGreaterThanOrEqual(1);
  });

  it("serves /collaboration/graph/stats, /agents, /reservations, /conflicts, and /messages", async () => {
    await createReservation({
      projectId: "default",
      agentId: "agent-collab-1",
      patterns: ["packages/shared/**"],
      mode: "shared",
      ttl: 300,
    });

    const app = createApp();

    const statsRes = await app.request("/collaboration/graph/stats");
    expect(statsRes.status).toBe(200);
    const statsBody = await statsRes.json();
    expect(statsBody.data.totalReservations).toBeGreaterThanOrEqual(1);

    const agentsRes = await app.request("/collaboration/agents");
    expect(agentsRes.status).toBe(200);

    const resvRes = await app.request("/collaboration/reservations");
    expect(resvRes.status).toBe(200);
    const resvBody = await resvRes.json();
    expect(resvBody.data.length).toBeGreaterThanOrEqual(1);

    const conflictsRes = await app.request("/collaboration/conflicts");
    expect(conflictsRes.status).toBe(200);

    const messagesRes = await app.request("/collaboration/messages?limit=5");
    expect(messagesRes.status).toBe(200);
    const messagesBody = await messagesRes.json();
    expect(Array.isArray(messagesBody.data)).toBe(true);
  });

  it("discovers real projects, scopes all nodes, and preserves millisecond reservation dates", async () => {
    const projectA = "/work/graph-alpha";
    const projectB = "/work/graph-beta";
    const first = await createReservation({
      projectId: projectA,
      agentId: "SharedName",
      patterns: ["src/a.ts", "tests/a.ts"],
      mode: "exclusive",
      ttl: 300,
    });
    await createReservation({
      projectId: projectB,
      agentId: "SharedName",
      patterns: ["src/b.ts"],
      mode: "exclusive",
      ttl: 300,
    });
    await createReservation({
      projectId: projectA,
      agentId: "Waiter",
      patterns: ["src/a.ts"],
      mode: "exclusive",
      ttl: 300,
    });
    _registerAgentForTest({
      id: "live-alpha",
      createdAt: new Date(),
      workingDirectory: projectA,
      activityState: "thinking",
    });
    _registerAgentForTest({
      id: "live-beta",
      createdAt: new Date(),
      workingDirectory: projectB,
    });

    const app = createApp();
    const scoped = await app.request(
      `/collaboration/graph?projectId=${encodeURIComponent(projectA)}`,
    );
    expect(scoped.status).toBe(200);
    const { data } = await scoped.json();
    expect(data.projectIds).toContain(projectA);
    expect(data.projectIds).toContain(projectB);
    expect(data.reservations).toHaveLength(1);
    expect(data.reservations[0]).toMatchObject({
      projectId: projectA,
      patterns: ["src/a.ts", "tests/a.ts"],
      acquiredAt: first.reservation!.createdAt.toISOString(),
      expiresAt: first.reservation!.expiresAt.toISOString(),
    });
    expect(data.conflicts).toHaveLength(1);
    expect(data.conflicts[0].projectId).toBe(projectA);
    expect(
      data.agents.every(
        (agent: { projectId: string }) => agent.projectId === projectA,
      ),
    ).toBe(true);
    expect(
      data.agents.find(
        (agent: { agentId: string }) => agent.agentId === "live-alpha",
      ).status,
    ).toBe("active");
    expect(
      data.agents.some(
        (agent: { agentId: string }) => agent.agentId === "live-beta",
      ),
    ).toBe(false);

    const { data: all } = await (
      await app.request("/collaboration/graph")
    ).json();
    const sameNames = all.agents.filter(
      (agent: { agentId: string }) => agent.agentId === "SharedName",
    );
    expect(sameNames).toHaveLength(2);
    expect(
      new Set(sameNames.map((agent: { id: string }) => agent.id)).size,
    ).toBe(2);
    for (const edge of all.edges.filter(
      (edge: { type: string }) => edge.type === "reservation",
    )) {
      const owner = all.agents.find(
        (agent: { id: string }) => agent.id === edge.source,
      );
      const reservation = all.reservations.find(
        (item: { id: string }) => item.id === edge.target,
      );
      expect(owner.projectId).toBe(reservation.projectId);
    }
  });

  it("does not resurrect expired reservations from persisted rows or show their waiting edges", async () => {
    const projectId = "/work/graph-expired";
    const created = await createReservation({
      projectId,
      agentId: "holder",
      patterns: ["stale.ts"],
      mode: "exclusive",
      ttl: 300,
    });
    await createReservation({
      projectId,
      agentId: "waiter",
      patterns: ["stale.ts"],
      mode: "exclusive",
      ttl: 300,
    });
    const expiredAt = Date.now() - 1000;
    _getReservationStore().get(created.reservation!.id)!.expiresAt = new Date(
      expiredAt,
    );
    sqlite
      .query("UPDATE file_reservations SET expires_at = ? WHERE id = ?")
      .run(expiredAt, created.reservation!.id);
    const response = await createApp().request(
      `/collaboration/graph?projectId=${encodeURIComponent(projectId)}`,
    );
    expect(response.status).toBe(200);
    const { data } = await response.json();
    expect(data.reservations).toHaveLength(0);
    expect(data.conflicts).toHaveLength(0);
    expect(data.edges).toHaveLength(0);
  });

  it("includes reservation pages beyond the first hundred", async () => {
    const projectId = "/work/graph-pagination";
    for (let index = 0; index < 101; index++) {
      await createReservation({
        projectId,
        agentId: "holder",
        patterns: [`src/${index}.ts`],
        mode: "shared",
        ttl: 300,
      });
    }
    const response = await createApp().request(
      `/collaboration/graph?projectId=${encodeURIComponent(projectId)}`,
    );
    expect(response.status).toBe(200);
    const { data } = await response.json();
    expect(data.reservations).toHaveLength(101);
    expect(data.stats.totalReservations).toBe(101);
    expect(
      new Set(
        data.reservations.map((reservation: { id: string }) => reservation.id),
      ).size,
    ).toBe(101);
    expect(data.agents[0].reservationCount).toBe(101);
  });

  it("projects actual file contention with project-scoped dependency edges", async () => {
    const projectId = "/work/graph-contention";
    for (const agentId of ["writer-a", "writer-b"]) {
      recordResourceAccess({
        projectId,
        resourceId: "/work/graph-contention/src/shared.ts",
        agentId,
        accessType: "write",
        timestamp: new Date(),
      });
    }
    const conflicts = detectResourceContention(projectId);
    expect(conflicts).toHaveLength(1);
    const app = createApp();
    const { data } = await (
      await app.request(
        `/collaboration/graph?projectId=${encodeURIComponent(projectId)}`,
      )
    ).json();
    expect(data.conflicts).toHaveLength(1);
    expect(data.conflicts[0]).toMatchObject({
      id: conflicts[0]!.id,
      projectId,
      involvedResources: ["/work/graph-contention/src/shared.ts"],
      conflictType: "contention",
    });
    expect(
      data.edges.filter((edge: { type: string }) => edge.type === "dependency"),
    ).toHaveLength(1);
    const { data: other } = await (
      await app.request("/collaboration/graph?projectId=other-project")
    ).json();
    expect(other.conflicts).toHaveLength(0);
  });

  it("uses retained mail receipts, deduplicates deliveries, and never manufactures reservation messages", async () => {
    const projectId = "/work/graph-mail";
    const app = createApp();
    await createReservation({
      projectId,
      agentId: "sender",
      patterns: ["messages.ts"],
      mode: "shared",
      ttl: 300,
    });
    const empty = await (
      await app.request(
        `/collaboration/messages?projectId=${encodeURIComponent(projectId)}`,
      )
    ).json();
    expect(empty.data).toHaveLength(0);

    const payload = {
      messageId: "graph-message-1",
      projectId,
      from: { agentId: "sender" },
      to: { agentId: "receiver" },
      subject: "Ready for review",
      priority: "normal",
      receivedAt: new Date().toISOString(),
    };
    const channel = { type: "user:mail" as const, userId: "receiver" };
    getHub().publish(channel, "mail.received", payload);
    getHub().publish(channel, "mail.received", payload);
    getHub().publish(channel, "mail.received", {
      ...payload,
      projectId: "other-project",
      subject: "Private elsewhere",
    });
    const expired = getHub().publish(channel, "mail.received", {
      ...payload,
      messageId: "expired",
      subject: "Expired message",
    });
    sqlite
      .query("UPDATE ws_event_log SET expires_at = ? WHERE id = ?")
      .run(Math.floor(Date.now() / 1000) - 1, expired.id);
    getHub().publish(channel, "mail.received", {
      ...payload,
      messageId: "malformed",
      receivedAt: "invalid",
    });

    const response = await app.request(
      `/collaboration/graph?projectId=${encodeURIComponent(projectId)}`,
    );
    expect(response.status).toBe(200);
    const { data } = await response.json();
    expect(data.recentMessages).toHaveLength(1);
    expect(data.recentMessages[0].subject).toBe("Ready for review");
    expect(data.stats.messagesLast5m).toBe(1);
    expect(
      data.edges.filter((edge: { type: string }) => edge.type === "message"),
    ).toHaveLength(1);
    expect(
      data.agents.find(
        (agent: { agentId: string }) => agent.agentId === "sender",
      ).messagesSent,
    ).toBe(1);
    expect(
      data.agents.find(
        (agent: { agentId: string }) => agent.agentId === "receiver",
      ).messagesReceived,
    ).toBe(1);
  });

  it("keeps actual mail metadata behind the same admin boundary as Agent Mail", async () => {
    process.env["JWT_SECRET"] = TEST_JWT_SECRET;
    const scopedToken = createJwt(
      { sub: "reader", workspaceIds: ["project-a"] },
      TEST_JWT_SECRET,
    );
    const adminToken = createJwt(
      { sub: "operator", isAdmin: true },
      TEST_JWT_SECRET,
    );
    const app = createApp();
    for (const path of [
      "/graph?projectId=project-a",
      "/messages?projectId=project-a",
      "/graph",
    ]) {
      const denied = await app.request(`/collaboration${path}`, {
        headers: { Authorization: `Bearer ${scopedToken}` },
      });
      expect(denied.status).toBe(403);
      expect((await denied.json()).error.code).toBe("AUTH_INSUFFICIENT_SCOPE");
      const allowed = await app.request(`/collaboration${path}`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(allowed.status).toBe(200);
    }
  });
});
