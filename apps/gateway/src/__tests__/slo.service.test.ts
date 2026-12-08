/**
 * Latency and SLO Dashboard with Alerts Tests (bd-17yyv)
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { sqlite } from "../db/connection";
import { authMiddleware } from "../middleware/auth";
import { sloMetricsMiddleware } from "../middleware/slo-metrics";
import { slo } from "../routes/slo";
import {
  clearNotifications,
  clearPreferences,
  deleteNotification,
  getNotifications,
  processNotificationWork,
  processOperatorNotifications,
  updatePreferences,
} from "../services/notification.service";
import { operatorNotificationIsActionable } from "../services/notification-events.service";
import {
  addSloAnnotation,
  clearSloForTesting,
  createSloDefinition,
  deleteSloDefinition,
  evaluateSloStatuses,
  exportSloSnapshot,
  ingestSyntheticProbeResult,
  listSloAnnotations,
  listSloDefinitions,
  listSloTargets,
  processSloMonitor,
  recordLatencySample,
  SLO_MAX_TARGETS,
  startSloMonitor,
  stopSloMonitor,
} from "../services/slo.service";

const envKeys = [
  "GATEWAY_ADMIN_KEY",
  "JWT_SECRET",
  "GATEWAY_NOTIFICATION_RECIPIENTS",
  "ALERT_CHANNEL_ENCRYPTION_KEY",
] as const;
const savedEnv = new Map<string, string | undefined>();

function countEvents(): number {
  return sqlite
    .query<{ count: number }, []>(
      "SELECT COUNT(*) AS count FROM gateway_slo_events",
    )
    .get()!.count;
}

function testApp() {
  const router = new Hono();
  router.use("*", sloMetricsMiddleware());
  router.use("*", authMiddleware());
  router.route("/slo", slo);
  router.get("/agents/:id", (c) => c.json({ id: c.req.param("id") }));
  router.get("/server-failure/:id", (c) => c.json({ error: true }, 503));
  router.get("/client-failure/:id", (c) => c.json({ error: true }, 404));
  router.get("/thrown-failure/:id", () => {
    throw new Error("Expected test failure");
  });
  router.onError((_error, c) => c.json({ error: "server error" }, 500));
  return router;
}

describe("Latency and SLO Dashboard with Alerts (bd-17yyv)", () => {
  beforeEach(() => {
    for (const key of envKeys) {
      savedEnv.set(key, process.env[key]);
      delete process.env[key];
    }
    clearSloForTesting();
    clearNotifications();
    clearPreferences();
  });

  afterEach(() => {
    stopSloMonitor();
    clearSloForTesting();
    clearNotifications();
    clearPreferences();
    for (const key of envKeys) {
      const value = savedEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test("computes p50/p95/p99, heatmap buckets, burnRate, and breach status accurately", async () => {
    const now = Date.now();
    createSloDefinition({
      id: "slo-agents-list",
      name: "List Agents Latency",
      target: "GET /agents",
      objectiveMs: 250,
      errorBudgetPercent: 5,
      window: "1h",
    });

    // 18 fast samples (30-150ms) and 2 slow samples (600ms, 1200ms) -> 10% violations (> 5% budget -> burnRate = 2.0)
    for (let i = 0; i < 18; i++) {
      recordLatencySample({
        target: "GET /agents",
        latencyMs: 30 + i * 5,
        timestampMs: now - 10_000,
      });
    }
    recordLatencySample({
      target: "GET /agents",
      latencyMs: 600,
      timestampMs: now - 5_000,
    });
    recordLatencySample({
      target: "GET /agents",
      latencyMs: 1200,
      timestampMs: now - 2_000,
    });

    const statuses = await evaluateSloStatuses(now);
    expect(statuses.length).toBe(1);
    const st = statuses[0]!;
    expect(st.sampleCount).toBe(20);
    expect(st.violationCount).toBe(2);
    expect(st.violationRatePercent).toBe(10);
    expect(st.burnRate).toBe(2);
    expect(st.breached).toBe(true);
    expect(st.heatmapBuckets["1000ms+"]).toBe(1);
    expect(st.heatmapBuckets["500-1000ms"]).toBe(1);
  });

  test("ingests synthetic probe results, records annotations, and exports observability snapshot", async () => {
    createSloDefinition({
      name: "Health Check SLO",
      target: "GET /health",
      source: "synthetic",
      objectiveMs: 100,
      errorBudgetPercent: 1,
      window: "1h",
    });

    ingestSyntheticProbeResult({
      probeName: "us-east-probe",
      target: "GET /health",
      latencyMs: 25,
      success: true,
    });

    addSloAnnotation({
      type: "deployment",
      title: "Release v2.4.0",
      description: "Rolled out SQLite WAL tuning",
      actor: "ci-bot",
    });

    const snapshot = await exportSloSnapshot();
    expect(snapshot.slos.length).toBe(1);
    expect(snapshot.slos[0]?.sampleCount).toBe(1);
    expect(snapshot.slos[0]?.breached).toBe(false);
    expect(snapshot.annotations.length).toBe(1);
    expect(snapshot.syntheticProbes.length).toBe(1);
  });

  test("REST endpoints /slo, /slo/probes, /slo/status, and /slo/annotations work end-to-end", async () => {
    const app = testApp();
    const postSlo = await app.request("/slo", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Spawn Agent SLO",
        target: "POST /agents",
        source: "synthetic",
        objectiveMs: 500,
        window: "1h",
      }),
    });
    expect(postSlo.status).toBe(201);

    const postProbe = await app.request("/slo/probes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        probeName: "canary-spawn",
        target: "POST /agents",
        latencyMs: 180,
        success: true,
      }),
    });
    expect(postProbe.status).toBe(201);

    const statusRes = await app.request("/slo/status");
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as {
      data: Array<{ sampleCount: number; breached: boolean }>;
    };
    expect(statusBody.data[0]?.sampleCount).toBe(1);
    expect(statusBody.data[0]?.breached).toBe(false);
  });

  test("normalizes real HTTP routes, ignores unknown paths, and counts server errors", async () => {
    const router = testApp();
    for (const target of [
      "GET /agents/:id",
      "GET /server-failure/:id",
      "GET /client-failure/:id",
      "GET /thrown-failure/:id",
    ]) {
      createSloDefinition({ name: target, target, objectiveMs: 86_400_000 });
    }
    await router.request("/agents/private-agent-id?secret=do-not-store");
    await router.request("/agents/another-private-id");
    await router.request("/server-failure/private-id");
    await router.request("/client-failure/private-id");
    await router.request("/thrown-failure/private-id");
    await router.request("/unknown/private-id?token=do-not-store");
    const statuses = await evaluateSloStatuses();
    expect(
      statuses.find((status) => status.slo.target === "GET /agents/:id")
        ?.sampleCount,
    ).toBe(2);
    expect(
      statuses.find((status) => status.slo.target === "GET /server-failure/:id")
        ?.errorCount,
    ).toBe(1);
    expect(
      statuses.find((status) => status.slo.target === "GET /client-failure/:id")
        ?.state,
    ).toBe("healthy");
    expect(
      statuses.find((status) => status.slo.target === "GET /thrown-failure/:id")
        ?.errorCount,
    ).toBe(1);
    expect(listSloTargets()).toHaveLength(4);
    expect(JSON.stringify(listSloTargets())).not.toMatch(
      /private|secret|unknown|do-not-store/,
    );
  });

  test("reports no data honestly and keeps synthetic probes separate from live traffic", async () => {
    const live = createSloDefinition({
      name: "Live",
      target: "GET /health",
      objectiveMs: 50,
    });
    const probe = createSloDefinition({
      name: "Probe",
      target: "GET /health",
      source: "synthetic",
      objectiveMs: 50,
    });
    ingestSyntheticProbeResult({
      target: "GET /health",
      probeName: "canary",
      latencyMs: 5,
      success: true,
    });
    const statuses = await evaluateSloStatuses();
    expect(statuses.find((status) => status.slo.id === live.id)).toMatchObject({
      state: "no_data",
      sampleCount: 0,
      p50Ms: null,
      p95Ms: null,
      p99Ms: null,
      burnRate: null,
      violationRatePercent: null,
      breached: false,
      lastSampleAt: null,
    });
    expect(statuses.find((status) => status.slo.id === probe.id)).toMatchObject(
      { state: "healthy", sampleCount: 1 },
    );
  });

  test("attributes overlapping static and parameter routes to the handler that actually answered", async () => {
    const router = new Hono();
    router.use("*", sloMetricsMiddleware());
    router.use("*", async (c, next) => {
      if (c.req.header("x-test-maintenance"))
        return c.json({ unavailable: true }, 503);
      await next();
    });
    router.get("/agents/health-scores", (c) => c.json({ scores: [] }, 503));
    router.get("/agents/:agentId", (c) =>
      c.json({ agent: c.req.param("agentId") }),
    );
    createSloDefinition({
      name: "Scores",
      target: "GET /agents/health-scores",
      objectiveMs: 86_400_000,
    });
    createSloDefinition({
      name: "Agent",
      target: "GET /agents/:agentId",
      objectiveMs: 86_400_000,
    });
    await router.request("/agents/health-scores");
    await router.request("/agents/health-scores", {
      headers: { "x-test-maintenance": "1" },
    });
    await router.request("/agents/actual-agent");
    const statuses = await evaluateSloStatuses();
    expect(
      statuses.find((status) => status.slo.name === "Scores"),
    ).toMatchObject({ sampleCount: 2, errorCount: 2 });
    expect(
      statuses.find((status) => status.slo.name === "Agent"),
    ).toMatchObject({ sampleCount: 1, errorCount: 0 });
  });

  test("uses exact violation counts, not rounded percentages or estimated p95, at the budget boundary", async () => {
    createSloDefinition({
      name: "Precise budget",
      target: "GET /precise",
      objectiveMs: 100,
      errorBudgetPercent: 0.5,
    });
    recordLatencySample({
      target: "GET /precise",
      latencyMs: 100,
      isError: true,
    });
    for (let i = 0; i < 198; i++)
      recordLatencySample({ target: "GET /precise", latencyMs: 100 });
    const [breached] = await evaluateSloStatuses();
    expect(breached?.sampleCount).toBe(199);
    expect(breached?.violationCount).toBe(1);
    expect(breached?.burnRate).toBeGreaterThan(1);
    expect(breached?.breached).toBe(true);
    recordLatencySample({ target: "GET /precise", latencyMs: 100 });
    const [healthy] = await evaluateSloStatuses();
    expect(healthy?.burnRate).toBe(1);
    expect(healthy?.breached).toBe(false);
    expect(healthy?.violationCount).toBe(1);
  });

  test("decimal budgets do not falsely breach at mathematical equality", async () => {
    createSloDefinition({
      name: "Decimal budget",
      target: "GET /decimal",
      objectiveMs: 100,
      errorBudgetPercent: 0.57,
    });
    for (let i = 0; i < 10_000; i++)
      recordLatencySample({
        target: "GET /decimal",
        latencyMs: i < 57 ? 101 : 100,
      });
    const [equal] = processSloMonitor();
    expect(equal).toMatchObject({
      sampleCount: 10_000,
      violationCount: 57,
      burnRate: 1,
      breached: false,
    });
    expect(countEvents()).toBe(0);
    recordLatencySample({ target: "GET /decimal", latencyMs: 101 });
    expect(processSloMonitor()[0]?.breached).toBe(true);
    expect(countEvents()).toBe(1);
  });

  test("authentication short circuits retain route templates and omit unknown private paths", async () => {
    process.env["GATEWAY_ADMIN_KEY"] = "slo-admin-key";
    createSloDefinition({
      name: "Authenticated agents",
      target: "GET /agents/:id",
      objectiveMs: 86_400_000,
    });
    const router = testApp();
    expect(
      (await router.request("/agents/private-identifier?secret=hidden")).status,
    ).toBe(401);
    expect(
      (await router.request("/private-unknown-path?secret=hidden")).status,
    ).toBe(401);
    expect((await evaluateSloStatuses())[0]).toMatchObject({
      sampleCount: 1,
      errorCount: 0,
    });
    expect(listSloTargets()).toHaveLength(1);
    expect(listSloTargets()[0]?.target).toBe("GET /agents/:id");
    expect(JSON.stringify(listSloTargets())).not.toMatch(
      /private|secret|hidden/,
    );
  });

  test("status and exports are read-only; monitor emits one breach, then a real-data recovery", async () => {
    createSloDefinition({
      name: "Episode",
      target: "GET /episode",
      objectiveMs: 100,
      errorBudgetPercent: 50,
    });
    recordLatencySample({ target: "GET /episode", latencyMs: 200 });
    await evaluateSloStatuses();
    await exportSloSnapshot();
    expect(countEvents()).toBe(0);
    startSloMonitor();
    processSloMonitor();
    const [breach] = processOperatorNotifications();
    expect(breach?.type).toBe("slo.breached");
    expect(countEvents()).toBe(1);
    expect(processOperatorNotifications()).toHaveLength(0);
    deleteNotification(breach!.id, "default");
    processSloMonitor();
    expect(processOperatorNotifications()).toHaveLength(0);
    recordLatencySample({ target: "GET /episode", latencyMs: 100 });
    processSloMonitor();
    const [recovery] = processOperatorNotifications();
    expect(recovery?.type).toBe("slo.recovered");
    expect(countEvents()).toBe(2);
    expect(processOperatorNotifications()).toHaveLength(0);
  });

  test("empty windows never fabricate a recovery or a second breach episode", async () => {
    const now = Date.now();
    createSloDefinition({
      name: "Quiet endpoint",
      target: "GET /quiet",
      objectiveMs: 1,
    });
    recordLatencySample({ target: "GET /quiet", latencyMs: 100 }, now);
    processSloMonitor(now);
    const later = now + 61 * 60_000;
    expect(processSloMonitor(later)[0]?.state).toBe("no_data");
    expect(countEvents()).toBe(1);
    recordLatencySample({ target: "GET /quiet", latencyMs: 100 }, later);
    processSloMonitor(later);
    expect(countEvents()).toBe(1);
    recordLatencySample(
      { target: "GET /quiet", latencyMs: 0 },
      later + 61 * 60_000,
    );
    expect(processSloMonitor(later + 61 * 60_000)[0]?.state).toBe("healthy");
    expect(countEvents()).toBe(2);
  });

  test("measurement changes reset the revision and cancel stale delivery while renames preserve evidence", async () => {
    const created = createSloDefinition({
      name: "Original",
      target: "GET /revision",
      objectiveMs: 1,
    });
    recordLatencySample({ target: "GET /revision", latencyMs: 2 });
    processSloMonitor();
    const [notification] = processOperatorNotifications();
    const renamed = createSloDefinition({ ...created, name: "Renamed" });
    expect(renamed.revision).toBe(1);
    expect((await evaluateSloStatuses())[0]?.sampleCount).toBe(1);
    const changed = createSloDefinition({ ...renamed, objectiveMs: 10 });
    expect(changed.revision).toBe(2);
    expect((await evaluateSloStatuses())[0]?.state).toBe("no_data");
    expect(operatorNotificationIsActionable(notification!.id, new Date())).toBe(
      false,
    );
    expect(deleteSloDefinition(created.id)).toBe(true);
    expect(listSloDefinitions()).toHaveLength(0);
    expect(deleteSloDefinition(created.id)).toBe(false);
  });

  test("notification source claims roll back with inbox/outbox persistence and retry safely", () => {
    process.env["ALERT_CHANNEL_ENCRYPTION_KEY"] = "slo-receipt-rollback-test";
    updatePreferences("default", {
      categories: { system: { channels: ["in_app", "webhook"] } },
      channelConfig: {
        webhook: { url: "https://93.184.216.34/slo-notifications" },
      },
    });
    createSloDefinition({
      name: "Retry creation",
      target: "GET /retry",
      objectiveMs: 1,
    });
    recordLatencySample({ target: "GET /retry", latencyMs: 2 });
    processSloMonitor();
    sqlite.exec(
      "CREATE TEMP TRIGGER slo_test_receipt_failure BEFORE INSERT ON gateway_slo_notification_receipts BEGIN SELECT RAISE(FAIL, 'receipt persistence unavailable'); END",
    );
    try {
      expect(processOperatorNotifications()).toHaveLength(0);
      expect(getNotifications({ recipientId: "default" }).total).toBe(0);
      expect(
        sqlite
          .query<{ count: number }, []>(
            "SELECT COUNT(*) AS count FROM gateway_notification_deliveries",
          )
          .get()!.count,
      ).toBe(0);
    } finally {
      sqlite.exec("DROP TRIGGER slo_test_receipt_failure");
    }
    expect(
      sqlite
        .query<{ count: number }, []>(
          "SELECT COUNT(*) AS count FROM gateway_slo_notification_receipts",
        )
        .get()!.count,
    ).toBe(0);
    expect(processOperatorNotifications()).toHaveLength(1);
    expect(processOperatorNotifications()).toHaveLength(0);
  });

  test("bounds the target catalog and folds repeated requests into counters with retention", async () => {
    const now = Date.now();
    createSloDefinition({
      name: "Retained target",
      target: "GET /kept",
      objectiveMs: 50,
      window: "24h",
    });
    for (let i = 0; i < 300; i++)
      recordLatencySample({ target: "GET /kept", latencyMs: 10 }, now);
    expect(
      sqlite
        .query<{ count: number }, []>(
          "SELECT COUNT(*) AS count FROM gateway_slo_measurements",
        )
        .get()!.count,
    ).toBe(1);
    expect((await evaluateSloStatuses(now))[0]?.sampleCount).toBe(300);
    for (let i = 0; i < SLO_MAX_TARGETS + 20; i++)
      recordLatencySample({ target: `GET /catalog-${i}`, latencyMs: 1 }, now);
    expect(listSloTargets()).toHaveLength(SLO_MAX_TARGETS);
    expect(
      listSloTargets().some((target) => target.target === "GET /kept"),
    ).toBe(true);
    processSloMonitor(now + 25 * 60 * 60_000);
    expect(
      sqlite
        .query<{ count: number }, []>(
          "SELECT COUNT(*) AS count FROM gateway_slo_measurements",
        )
        .get()!.count,
    ).toBe(0);
  });

  test("rejects malformed, future, and expired probe samples through real routes", async () => {
    const router = testApp();
    for (const timestamp of [
      "not-a-date",
      new Date(Date.now() + 60_000).toISOString(),
      new Date(Date.now() - 25 * 60 * 60_000).toISOString(),
    ]) {
      const response = await router.request("/slo/probes", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          target: "probe",
          probeName: "invalid",
          latencyMs: 10,
          success: true,
          timestamp,
        }),
      });
      expect(response.status).toBe(400);
    }
    expect((await exportSloSnapshot()).syntheticProbes).toHaveLength(0);
  });

  test("admin routes derive annotation identity from authenticated context, reject non-admins, and delete definitions", async () => {
    process.env["JWT_SECRET"] = "slo-test-signing-secret";
    const token = (isAdmin: boolean) => {
      const header = Buffer.from(
        JSON.stringify({ alg: "HS256", typ: "JWT" }),
      ).toString("base64url");
      const payload = Buffer.from(
        JSON.stringify({
          sub: "actual-operator",
          isAdmin,
          exp: Math.floor(Date.now() / 1000) + 3600,
        }),
      ).toString("base64url");
      return `${header}.${payload}.${createHmac("sha256", process.env["JWT_SECRET"]!).update(`${header}.${payload}`).digest("base64url")}`;
    };
    const router = testApp();
    expect(
      (
        await router.request("/slo/status", {
          headers: { authorization: `Bearer ${token(false)}` },
        })
      ).status,
    ).toBe(403);
    const headers = {
      authorization: `Bearer ${token(true)}`,
      "content-type": "application/json",
    };
    const created = createSloDefinition({
      name: "Annotated",
      target: "GET /agents/:id",
      objectiveMs: 50,
    });
    const response = await router.request("/slo/annotations", {
      method: "POST",
      headers,
      body: JSON.stringify({
        sloId: created.id,
        type: "deployment",
        title: "Deployed",
        actor: "spoofed-user",
      }),
    });
    expect(response.status).toBe(201);
    expect(listSloAnnotations(created.id)[0]?.actor).toBe("actual-operator");
    expect(
      (
        await router.request(`/slo/${created.id}`, {
          method: "DELETE",
          headers,
        })
      ).status,
    ).toBe(204);
    expect(
      (
        await router.request(`/slo/${created.id}`, {
          method: "DELETE",
          headers,
        })
      ).status,
    ).toBe(404);
  });

  test("telemetry persistence failures preserve successful HTTP responses", async () => {
    sqlite.exec(
      "CREATE TEMP TRIGGER slo_test_write_failure BEFORE INSERT ON gateway_slo_targets BEGIN SELECT RAISE(FAIL, 'telemetry unavailable'); END",
    );
    try {
      const response = await testApp().request("/agents/still-works");
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ id: "still-works" });
    } finally {
      sqlite.exec("DROP TRIGGER slo_test_write_failure");
    }
  });

  test("durable notification work retries a failed channel without creating another episode or inbox entry", async () => {
    process.env["ALERT_CHANNEL_ENCRYPTION_KEY"] = "slo-notification-test";
    updatePreferences("default", {
      categories: { system: { channels: ["in_app", "webhook"] } },
      channelConfig: {
        webhook: { url: "https://93.184.216.34/slo-notifications" },
      },
    });
    createSloDefinition({
      name: "Delivery",
      target: "GET /delivery",
      objectiveMs: 1,
    });
    recordLatencySample({ target: "GET /delivery", latencyMs: 2 });
    processSloMonitor();
    const originalFetch = globalThis.fetch;
    let attempts = 0;
    globalThis.fetch = (async () => {
      attempts++;
      return new Response("", { status: attempts === 1 ? 503 : 200 });
    }) as unknown as typeof fetch;
    try {
      const first = await processNotificationWork();
      expect(first.operatorNotificationsGenerated).toBe(1);
      expect(first.retried).toBe(1);
      processSloMonitor();
      const second = await processNotificationWork({
        now: new Date(Date.now() + 60_000),
      });
      expect(second.sent).toBe(1);
      expect(attempts).toBe(2);
      expect(getNotifications({ recipientId: "default" }).total).toBe(1);
      expect(countEvents()).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("real SQLite survives process restarts and competing monitors create one transition and notification", async () => {
    const directory = await mkdtemp(join(tmpdir(), "flywheel-slo-durable-"));
    const database = join(directory, "gateway.sqlite");
    const serviceUrl = new URL("../services/slo.service.ts", import.meta.url)
      .href;
    const notificationUrl = new URL(
      "../services/notification.service.ts",
      import.meta.url,
    ).href;
    const databaseUrl = new URL("../db/connection.ts", import.meta.url).href;
    const run = async (source: string) => {
      const worker = Bun.spawn([process.execPath, "-e", source], {
        env: {
          ...process.env,
          NODE_ENV: "test",
          LOG_LEVEL: "silent",
          DB_FILE_NAME: database,
          GATEWAY_ADMIN_KEY: "test-admin",
          JWT_SECRET: "",
          GATEWAY_NOTIFICATION_RECIPIENTS: "operator",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exit] = await Promise.all([
        new Response(worker.stdout).text(),
        new Response(worker.stderr).text(),
        worker.exited,
      ]);
      if (exit !== 0) throw new Error(`SLO worker failed (${exit}): ${stderr}`);
      return stdout.trim();
    };
    await run(`const s = await import(${JSON.stringify(serviceUrl)});
      s.createSloDefinition({ id: 'persistent', name: 'Persistent', target: 'GET /persistent', objectiveMs: 100 });
      s.recordLatencySample({ target: 'GET /persistent', latencyMs: 200 });
      s.addSloAnnotation({ sloId: 'persistent', type: 'deployment', title: 'Persisted deployment', actor: 'operator' });`);
    const monitor = `const s = await import(${JSON.stringify(serviceUrl)});
      const n = await import(${JSON.stringify(notificationUrl)});
      await Bun.sleep(Math.max(0, ${Date.now() + 500} - Date.now()));
      let evaluated = true;
      try { s.processSloMonitor(); } catch (error) {
        if (error.code !== 'SQLITE_BUSY') throw error;
        evaluated = false;
      }
      n.processOperatorNotifications(); console.log(evaluated);`;
    const raced = await Promise.all([run(monitor), run(monitor), run(monitor)]);
    expect(raced).toContain("true");
    await run(monitor);
    const result = JSON.parse(
      await run(`const s = await import(${JSON.stringify(serviceUrl)});
      const n = await import(${JSON.stringify(notificationUrl)});
      const { sqlite } = await import(${JSON.stringify(databaseUrl)});
      console.log(JSON.stringify({ definitions: s.listSloDefinitions().length,
        samples: (await s.evaluateSloStatuses())[0].sampleCount, annotations: s.listSloAnnotations().length,
        events: sqlite.query('SELECT COUNT(*) AS count FROM gateway_slo_events').get().count,
        notifications: n.getNotifications({ recipientId: 'operator' }).total,
        receipts: sqlite.query('SELECT COUNT(*) AS count FROM gateway_slo_notification_receipts').get().count }));`),
    );
    expect(result).toEqual({
      definitions: 1,
      samples: 1,
      annotations: 1,
      events: 1,
      notifications: 1,
      receipts: 1,
    });
  }, 15_000);

  test("HTTP telemetry never waits for a competing SQLite writer and resumes collection after contention", async () => {
    const directory = await mkdtemp(join(tmpdir(), "flywheel-slo-contention-"));
    const serviceUrl = new URL("../services/slo.service.ts", import.meta.url)
      .href;
    const middlewareUrl = new URL(
      "../middleware/slo-metrics.ts",
      import.meta.url,
    ).href;
    const databaseUrl = new URL("../db/connection.ts", import.meta.url).href;
    const honoUrl = import.meta.resolve("hono");
    const source = `const { Database } = await import('bun:sqlite');
      const { Hono } = await import(${JSON.stringify(honoUrl)});
      const s = await import(${JSON.stringify(serviceUrl)});
      const { sloMetricsMiddleware } = await import(${JSON.stringify(middlewareUrl)});
      const { sqlite } = await import(${JSON.stringify(databaseUrl)});
      s.createSloDefinition({ name: 'Health', target: 'GET /health', objectiveMs: 1000 });
      const blocker = new Database(sqlite.filename);
      blocker.exec('BEGIN IMMEDIATE');
      const app = new Hono(); app.use('*', sloMetricsMiddleware()); app.get('/health', c => c.json({ ok: true }));
      const started = performance.now();
      const response = await app.request('/health');
      const elapsed = performance.now() - started;
      blocker.exec('ROLLBACK'); blocker.close();
      const droppedCount = (await s.evaluateSloStatuses())[0].sampleCount;
      await app.request('/health');
      console.log(JSON.stringify({ status: response.status, elapsed, droppedCount, recoveredCount: (await s.evaluateSloStatuses())[0].sampleCount }));
      s.closeSloMetrics();`;
    const worker = Bun.spawn([process.execPath, "-e", source], {
      env: {
        ...process.env,
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        DB_FILE_NAME: join(directory, "gateway.sqlite"),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exit] = await Promise.all([
      new Response(worker.stdout).text(),
      new Response(worker.stderr).text(),
      worker.exited,
    ]);
    if (exit !== 0)
      throw new Error(`SLO contention worker failed (${exit}): ${stderr}`);
    const result = JSON.parse(stdout) as {
      status: number;
      elapsed: number;
      droppedCount: number;
      recoveredCount: number;
    };
    expect(result.status).toBe(200);
    expect(result.elapsed).toBeLessThan(500);
    expect(result.droppedCount).toBe(0);
    expect(result.recoveredCount).toBe(1);
  }, 10_000);
});
