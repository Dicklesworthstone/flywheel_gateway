import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GatewaySdkClient } from "@flywheel/flywheel-clients";
import { sqlite } from "../db";
import app from "../index";
import {
  clearEventStreamForTesting,
  createWebhookSubscription,
  deleteWebhookSubscription,
  dispatchWebhookDeliveries,
  getGatewayCaptureStatus,
  getSseStreamBackfill,
  listDeadLetterQueue,
  listWebhookReceipts,
  listWebhookSubscriptions,
  publishStreamEvent,
  retryWebhookDelivery,
  setWebhookMaintenanceWindow,
  setWebhookSubscriptionEnabled,
  startEventDeliveryWorker,
  stopEventDeliveryWorker,
  stopGatewayEventCapture,
  verifyWebhookSignature,
  verifyWebhookSubscription,
} from "../services/event-stream.service";
import {
  drainGatewayCaptures,
  reviewGatewayCapture,
} from "../services/event-stream.store";
import {
  _resetMaintenanceStateForTests,
  enterMaintenance,
  exitMaintenance,
  startDraining,
} from "../services/maintenance.service";
import {
  cleanupExpiredEvents,
  persistEvent,
  trimChannelEvents,
} from "../services/ws-event-log.service";
import { decodeCursor, encodeCursor } from "../ws/cursor";
import { getHub, WebSocketHub } from "../ws/hub";
import { RingBuffer } from "../ws/ring-buffer";

const servers: Array<ReturnType<typeof Bun.serve>> = [];
const originalKey = process.env["FLYWHEEL_SECRET_KEY"];

beforeEach(async () => {
  delete process.env["GATEWAY_ADMIN_KEY"];
  process.env["FLYWHEEL_SECRET_KEY"] = "event-stream-test-encryption-key";
  await stopEventDeliveryWorker();
  _resetMaintenanceStateForTests();
  clearEventStreamForTesting();
});

afterEach(async () => {
  await stopEventDeliveryWorker();
  for (const server of servers.splice(0)) await server.stop(true);
  if (originalKey === undefined) delete process.env["FLYWHEEL_SECRET_KEY"];
  else process.env["FLYWHEEL_SECRET_KEY"] = originalKey;
});

function serve(fetch: (request: Request) => Response | Promise<Response>) {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch });
  servers.push(server);
  return server.url.toString();
}

const servicePath = new URL(
  "../services/event-stream.service.ts",
  import.meta.url,
).pathname;
async function worker(
  source: string,
  database: string,
): Promise<Record<string, unknown>> {
  const process = Bun.spawn(
    [Bun.which("bun") ?? globalThis.process.execPath, "--eval", source],
    {
      cwd: globalThis.process.cwd(),
      env: {
        ...globalThis.process.env,
        FLYWHEEL_SECRET_KEY: "",
        DB_FILE_NAME: database,
        DB_AUTO_MIGRATE: "1",
        NODE_ENV: "test",
        LOG_LEVEL: "error",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const timer = setTimeout(() => process.kill("SIGKILL"), 10_000);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
      process.exited,
    ]);
    if (code !== 0)
      throw new Error(`Worker exited ${code}: ${stderr.slice(-2000)}`);
    return JSON.parse(stdout.trim()) as Record<string, unknown>;
  } finally {
    clearTimeout(timer);
  }
}

function queueCapture(
  id: string,
  timestamp = Date.now(),
  channel = "system:jobs",
) {
  return persistEvent(
    {
      id,
      channel,
      cursor: encodeCursor({ timestamp, sequence: 1 }),
      sequence: 1,
      timestamp: new Date(timestamp).toISOString(),
      messageType: "capture.test",
      payload: { proof: id },
      metadata: {
        userId: "capture-operator",
        traceId: "trace-retained",
        spanId: "span-retained",
      },
    },
    { captureToStream: true },
  );
}

describe("durable outbound events", () => {
  test("makes real signed HTTP requests, observes backoff, and preserves delivery identity", async () => {
    const received: Array<{
      at: number;
      body: string;
      signature: string;
      delivery: string;
    }> = [];
    const url = serve(async (request) => {
      received.push({
        at: Date.now(),
        body: await request.text(),
        signature: request.headers.get("X-Flywheel-Signature")!,
        delivery: request.headers.get("X-Flywheel-Delivery")!,
      });
      return new Response("accepted", {
        status: received.length === 1 ? 503 : 200,
      });
    });
    const sub = createWebhookSubscription({
      name: "real receiver",
      url,
      secret: "receiver-signing-secret",
      eventTypes: ["job.finished"],
      requireVerification: false,
      baseDelayMs: 75,
    });
    const result = await publishStreamEvent({
      type: "job.finished",
      payload: { jobId: "job-real", result: 42 },
    });
    expect(received).toHaveLength(2);
    expect(received[1]!.at - received[0]!.at).toBeGreaterThanOrEqual(75);
    expect(received[1]!.delivery).toBe(received[0]!.delivery);
    expect(received[1]!.body).toBe(received[0]!.body);
    expect(
      verifyWebhookSignature(
        "receiver-signing-secret",
        received[0]!.body,
        received[0]!.signature,
      ),
    ).toBe(true);
    expect(result.receipts[0]?.status).toBe("delivered");
    expect(result.receipts[0]?.attempts).toBe(2);
    expect(listWebhookReceipts(result.event.seq)[0]?.receiptId).toBe(
      received[0]!.delivery,
    );
    expect("secret" in sub).toBe(false);
    expect(JSON.stringify(listWebhookSubscriptions())).not.toContain(
      "receiver-signing-secret",
    );
    const stored = sqlite
      .query<{ config_json: string; secret_ciphertext: Uint8Array }, [string]>(
        "SELECT config_json, secret_ciphertext FROM webhook_subscriptions WHERE id = ?",
      )
      .get(sub.id)!;
    expect(stored.config_json).not.toContain("receiver-signing-secret");
    expect(
      Buffer.from(stored.secret_ciphertext).includes(
        Buffer.from("receiver-signing-secret"),
      ),
    ).toBe(false);
  });

  test("verification requires the receiver to echo the signed challenge", async () => {
    let echo = false;
    let calls = 0;
    const url = serve(async (request) => {
      calls++;
      const body = await request.text();
      expect(
        verifyWebhookSignature(
          "challenge-secret",
          body,
          request.headers.get("X-Flywheel-Signature")!,
        ),
      ).toBe(true);
      return Response.json({
        challenge: echo ? JSON.parse(body).challenge : "wrong",
      });
    });
    const sub = createWebhookSubscription({
      name: "verified receiver",
      url,
      secret: "challenge-secret",
      eventTypes: ["*"],
    });
    await expect(
      verifyWebhookSubscription(sub.id, "wrong-local-token"),
    ).rejects.toThrow("Invalid challenge");
    expect(calls).toBe(0);
    await expect(
      verifyWebhookSubscription(sub.id, sub.challengeToken),
    ).rejects.toThrow("did not acknowledge");
    expect(listWebhookSubscriptions()[0]?.verified).toBe(false);
    echo = true;
    expect(
      (await verifyWebhookSubscription(sub.id, sub.challengeToken))?.verified,
    ).toBe(true);
  });

  test("times out a stalled receiver and supports an explicit durable DLQ retry", async () => {
    let healthy = false;
    const url = serve(async () => {
      if (!healthy) await Bun.sleep(400);
      return new Response("ok");
    });
    createWebhookSubscription({
      name: "slow receiver",
      url,
      secret: "timeout-secret",
      eventTypes: ["*"],
      requireVerification: false,
      maxRetries: 1,
      timeoutMs: 100,
    });
    const started = Date.now();
    const result = await publishStreamEvent({
      type: "agent.failed",
      payload: {},
    });
    expect(Date.now() - started).toBeLessThan(1500);
    expect(result.receipts[0]?.status).toBe("dlq");
    expect(result.receipts[0]?.error).toContain("timed out");
    const failed = listDeadLetterQueue()[0]!;
    healthy = true;
    expect(retryWebhookDelivery(failed.id)).toBe(true);
    expect(retryWebhookDelivery(failed.id)).toBe(false);
    await dispatchWebhookDeliveries();
    expect(listWebhookReceipts(result.event.seq)[0]?.status).toBe("delivered");
    expect(listDeadLetterQueue()).toHaveLength(0);
  });

  test("disabled subscriptions revoke queued delivery before the request starts", async () => {
    let requests = 0;
    const url = serve(() => {
      requests++;
      return new Response("ok");
    });
    const sub = createWebhookSubscription({
      name: "revoked receiver",
      url,
      secret: "disabled-secret",
      eventTypes: ["*"],
      requireVerification: false,
    });
    const event = await publishStreamEvent({
      type: "job.started",
      payload: {},
      waitForDelivery: false,
    });
    setWebhookSubscriptionEnabled(sub.id, false);
    await dispatchWebhookDeliveries();
    expect(requests).toBe(0);
    expect(listWebhookReceipts(event.event.seq)[0]?.status).toBe(
      "skipped_disabled",
    );
  });

  test("gateway maintenance holds queued deliveries until admission resumes", async () => {
    let requests = 0;
    const url = serve(() => {
      requests++;
      return new Response("ok");
    });
    createWebhookSubscription({
      name: "maintenance",
      url,
      secret: "maintenance-secret",
      eventTypes: ["first"],
      requireVerification: false,
    });
    const queued = await publishStreamEvent({
      type: "first",
      payload: {},
      waitForDelivery: false,
    });
    enterMaintenance();
    expect(await dispatchWebhookDeliveries()).toBe(0);
    expect(requests).toBe(0);
    expect(listWebhookReceipts(queued.event.seq)[0]?.status).toBe("pending");
    exitMaintenance();
    await dispatchWebhookDeliveries();
    expect(requests).toBe(1);
    expect(listWebhookReceipts(queued.event.seq)[0]?.status).toBe("delivered");
  });

  test("subscriptions and queued events survive a process exit and two workers claim only one request", async () => {
    let requests = 0;
    const url = serve(async () => {
      requests++;
      await Bun.sleep(100);
      return new Response("ok");
    });
    const database = join(
      mkdtempSync(join(tmpdir(), "flywheel-webhooks-")),
      "gateway.sqlite",
    );
    const seeded = await worker(
      `const m = await import(${JSON.stringify(servicePath)}); m.createWebhookSubscription({ name: 'persisted', url: ${JSON.stringify(url)}, secret: 'persistent-secret', eventTypes: ['*'], requireVerification: false }); const result = await m.publishStreamEvent({ type: 'job.finished', payload: { proof: 42 }, waitForDelivery: false }); console.log(JSON.stringify(result));`,
      database,
    );
    expect((seeded["receipts"] as Array<{ status: string }>)[0]?.status).toBe(
      "pending",
    );
    const dispatch = `const m = await import(${JSON.stringify(servicePath)}); await m.dispatchWebhookDeliveries(); console.log(JSON.stringify({ receipts: m.listWebhookReceipts() }));`;
    await Promise.all([worker(dispatch, database), worker(dispatch, database)]);
    expect(requests).toBe(1);
    const recovered = await worker(
      `const m = await import(${JSON.stringify(servicePath)}); console.log(JSON.stringify({ receipts: m.listWebhookReceipts(), events: m.getSseStreamBackfill().events, subscriptions: m.listWebhookSubscriptions() }));`,
      database,
    );
    expect(
      (recovered["receipts"] as Array<{ status: string }>)[0]?.status,
    ).toBe("delivered");
    expect(
      (recovered["events"] as Array<{ payload: unknown }>)[0]?.payload,
    ).toEqual({ proof: 42 });
    expect(recovered["subscriptions"]).toHaveLength(1);
  }, 15_000);

  test("expired worker leases recover with the same delivery ID and bounded attempts", async () => {
    let deliveryId = "";
    const url = serve((request) => {
      deliveryId = request.headers.get("X-Flywheel-Delivery")!;
      return new Response("ok");
    });
    createWebhookSubscription({
      name: "interrupted receiver",
      url,
      secret: "recovery-secret",
      eventTypes: ["*"],
      requireVerification: false,
    });
    const queued = await publishStreamEvent({
      type: "job.started",
      payload: {},
      waitForDelivery: false,
    });
    sqlite
      .query(
        "UPDATE webhook_deliveries SET status = 'delivering', owner = 'dead-worker', lease_until = 0, attempts = 1",
      )
      .run();
    await dispatchWebhookDeliveries();
    expect(deliveryId).toBe(queued.receipts[0]?.receiptId);
    expect(listWebhookReceipts()[0]?.attempts).toBe(2);
    expect(listWebhookReceipts()[0]?.status).toBe("delivered");
  });
});

describe("durable gateway control capture", () => {
  test("retries after stream capacity recovers, preserving the original source and timestamp", async () => {
    const blocker = createWebhookSubscription({
      name: "retention blocker",
      url: "http://127.0.0.1:1",
      secret: "blocked-secret",
      eventTypes: ["blocker"],
      requireVerification: false,
    });
    await publishStreamEvent({
      type: "blocker",
      payload: {},
      waitForDelivery: false,
    });
    sqlite
      .query(`WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value + 1 FROM n WHERE value < 9999)
      INSERT INTO stream_events (id, event_type, source, payload_json, created_at)
      SELECT 'capture-full-' || value, 'seeded', 'test', '{}', 1 FROM n`)
      .run();
    const timestamp = Date.now() - 5000;
    expect(queueCapture("capture-after-capacity", timestamp)).toBe(true);
    expect(drainGatewayCaptures()).toBe(0);
    expect(getGatewayCaptureStatus().pending).toBe(1);
    deleteWebhookSubscription(blocker.id);
    expect(drainGatewayCaptures()).toBe(1);
    expect(drainGatewayCaptures()).toBe(0);
    const [event] = getSseStreamBackfill({
      eventTypes: ["capture.test"],
    }).events;
    expect(event).toMatchObject({
      sourceEventId: "capture-after-capacity",
      source: "system:jobs",
      timestamp: new Date(timestamp).toISOString(),
      payload: {
        data: { proof: "capture-after-capacity" },
        metadata: {
          userId: "capture-operator",
          traceId: "trace-retained",
          spanId: "span-retained",
        },
      },
    });
    expect(getGatewayCaptureStatus().pending).toBe(0);
  });

  test("delayed capture preserves publication-time recipients and suppression decisions", async () => {
    let requests = 0;
    const url = serve(async (request) => {
      const body = (await request.json()) as {
        type: string;
        challenge?: string;
      };
      if (body.type === "webhook.challenge")
        return Response.json({ challenge: body.challenge });
      requests++;
      return new Response("ok");
    });
    const subscribe = (name: string, requireVerification = false) =>
      createWebhookSubscription({
        name,
        url,
        secret: "recipient-secret",
        eventTypes: ["capture.test"],
        requireVerification,
      });
    const original = subscribe("original");
    const disabled = subscribe("disabled");
    setWebhookSubscriptionEnabled(disabled.id, false);
    const unverified = subscribe("unverified", true);
    const muted = subscribe("muted");
    setWebhookMaintenanceWindow(muted.id, 10);
    const revoked = subscribe("deleted");
    expect(queueCapture("recipient-snapshot")).toBe(true);
    setWebhookSubscriptionEnabled(disabled.id, true);
    await verifyWebhookSubscription(unverified.id, unverified.challengeToken);
    sqlite
      .query(
        "UPDATE webhook_subscriptions SET config_json = json_remove(config_json, '$.maintenanceUntilMs') WHERE id = ?",
      )
      .run(muted.id);
    deleteWebhookSubscription(revoked.id);
    const late = subscribe("created later");
    expect(drainGatewayCaptures()).toBe(1);
    await dispatchWebhookDeliveries();
    const receipts = listWebhookReceipts();
    expect(receipts).toHaveLength(4);
    expect(
      receipts.find((item) => item.subscriptionId === original.id)?.status,
    ).toBe("delivered");
    expect(
      receipts.find((item) => item.subscriptionId === disabled.id)?.status,
    ).toBe("skipped_disabled");
    expect(
      receipts.find((item) => item.subscriptionId === unverified.id)?.status,
    ).toBe("skipped_unverified");
    expect(
      receipts.find((item) => item.subscriptionId === muted.id)?.status,
    ).toBe("suppressed_maintenance");
    expect(
      receipts.some(
        (item) =>
          item.subscriptionId === revoked.id || item.subscriptionId === late.id,
      ),
    ).toBe(false);
    expect(requests).toBe(1);
  });

  test("source acknowledgement failure rolls back stream and delivery creation together", () => {
    createWebhookSubscription({
      name: "atomic receiver",
      url: "http://127.0.0.1:1",
      secret: "atomic-secret",
      eventTypes: ["capture.test"],
      requireVerification: false,
    });
    expect(queueCapture("capture-atomic")).toBe(true);
    sqlite.exec(`CREATE TEMP TABLE capture_ack_fault (enabled INTEGER NOT NULL);
      INSERT INTO capture_ack_fault VALUES (1);
      CREATE TEMP TRIGGER fail_capture_ack BEFORE UPDATE OF stream_capture_state ON ws_event_log
      WHEN NEW.id = 'capture-atomic' AND NEW.stream_capture_state = 'captured' AND (SELECT enabled FROM capture_ack_fault) = 1
      BEGIN SELECT RAISE(ABORT, 'injected capture acknowledgement failure'); END;`);
    expect(() => drainGatewayCaptures()).toThrow(
      "injected capture acknowledgement failure",
    );
    expect(getSseStreamBackfill().events).toHaveLength(0);
    expect(listWebhookReceipts()).toHaveLength(0);
    expect(getGatewayCaptureStatus().pending).toBe(1);
    sqlite
      .query("UPDATE capture_ack_fault SET enabled = 0 WHERE enabled = 1")
      .run();
    expect(drainGatewayCaptures()).toBe(1);
    expect(drainGatewayCaptures()).toBe(0);
    expect(getSseStreamBackfill().events).toHaveLength(1);
    expect(listWebhookReceipts()).toHaveLength(1);
    const legacy = {
      id: "capture-legacy",
      channel: "system:jobs",
      cursor: encodeCursor({ timestamp: Date.now(), sequence: 1 }),
      sequence: 1,
      messageType: "capture.test",
      payload: {},
    };
    expect(persistEvent(legacy)).toBe(true);
    expect(persistEvent(legacy, { captureToStream: true })).toBe(false);
    expect(getGatewayCaptureStatus().pending).toBe(0);
  });

  test("replay expiry and channel trimming retain admitted pending captures", async () => {
    const channel = "capture:retention";
    const timestamp = Date.now() - 3_600_000;
    expect(queueCapture("capture-retained", timestamp, channel)).toBe(true);
    expect(queueCapture("capture-blocked", timestamp, channel)).toBe(true);
    expect(queueCapture("capture-quarantined", timestamp, channel)).toBe(true);
    sqlite
      .query(
        "UPDATE ws_event_log SET stream_capture_state = 'blocked' WHERE id = 'capture-blocked'",
      )
      .run();
    sqlite
      .query(
        "UPDATE ws_event_log SET stream_capture_state = 'quarantined' WHERE id = 'capture-quarantined'",
      )
      .run();
    expect(
      persistEvent({
        id: "ordinary-retention-event",
        channel,
        cursor: encodeCursor({ timestamp, sequence: 2 }),
        sequence: 2,
        messageType: "capture.test",
        payload: {},
      }),
    ).toBe(true);
    sqlite
      .query(
        "INSERT INTO ws_channel_config (id, channel_pattern, persist_events, retention_ms, max_events, snapshot_enabled, max_replay_requests_per_minute, created_at, updated_at) VALUES (?, ?, 1, 1000, 1, 0, 10, 1, 1)",
      )
      .run("capture-retention-config", channel);
    expect(await trimChannelEvents(channel)).toBe(1);
    const previous = process.env["WS_EVENT_LOG_ENABLED"];
    process.env["WS_EVENT_LOG_ENABLED"] = "false";
    try {
      await cleanupExpiredEvents();
      expect(getGatewayCaptureStatus()).toMatchObject({
        pending: 1,
        blocked: 1,
        quarantined: 1,
      });
      expect(drainGatewayCaptures()).toBe(1);
      expect(await cleanupExpiredEvents()).toBe(1);
      expect(getGatewayCaptureStatus()).toMatchObject({
        pending: 0,
        blocked: 1,
        quarantined: 1,
      });
      expect(getSseStreamBackfill().events[0]?.sourceEventId).toBe(
        "capture-retained",
      );
    } finally {
      if (previous === undefined) delete process.env["WS_EVENT_LOG_ENABLED"];
      else process.env["WS_EVENT_LOG_ENABLED"] = previous;
    }
  });

  test("two restarted workers recover a source admitted before process exit exactly once", async () => {
    let requests = 0;
    const url = serve(async () => {
      requests++;
      await Bun.sleep(100);
      return new Response("ok");
    });
    const database = join(
      mkdtempSync(join(tmpdir(), "flywheel-capture-")),
      "gateway.sqlite",
    );
    const logPath = new URL(
      "../services/ws-event-log.service.ts",
      import.meta.url,
    ).pathname;
    const storePath = new URL(
      "../services/event-stream.store.ts",
      import.meta.url,
    ).pathname;
    const timestamp = Date.now() - 5000;
    const event = {
      id: "source-before-exit",
      channel: "system:jobs",
      cursor: encodeCursor({ timestamp, sequence: 1 }),
      timestamp: new Date(timestamp).toISOString(),
      sequence: 1,
      messageType: "capture.test",
      payload: { durable: true },
    };
    const seed = await worker(
      `const m = await import(${JSON.stringify(servicePath)}); const log = await import(${JSON.stringify(logPath)}); m.createWebhookSubscription({ name: 'capture recovery', url: ${JSON.stringify(url)}, secret: 'capture-restart-secret', eventTypes: ['capture.test'], requireVerification: false }); console.log(JSON.stringify({ persisted: log.persistEvent(${JSON.stringify(event)}, { captureToStream: true }), events: m.getSseStreamBackfill().events }));`,
      database,
    );
    expect(seed["persisted"]).toBe(true);
    expect(seed["events"]).toEqual([]);
    const recover = `const m = await import(${JSON.stringify(servicePath)}); m.startEventDeliveryWorker(); await Bun.sleep(500); await m.stopEventDeliveryWorker(); console.log(JSON.stringify({ events: m.getSseStreamBackfill().events }));`;
    const recovered = await Promise.all([
      worker(recover, database),
      worker(recover, database),
    ]);
    expect(requests).toBe(1);
    for (const result of recovered) expect(result["events"]).toHaveLength(1);
    const retried = await worker(
      `const m = await import(${JSON.stringify(servicePath)}); const log = await import(${JSON.stringify(logPath)}); const store = await import(${JSON.stringify(storePath)}); log.persistEvent(${JSON.stringify(event)}, { captureToStream: true }); const captured = store.drainGatewayCaptures(); await m.dispatchWebhookDeliveries(); console.log(JSON.stringify({ captured, events: m.getSseStreamBackfill().events, receipts: m.listWebhookReceipts() }));`,
      database,
    );
    expect(retried["captured"]).toBe(0);
    expect(retried["events"]).toHaveLength(1);
    expect(retried["receipts"]).toHaveLength(1);
    expect(requests).toBe(1);
  }, 15_000);

  test("control capture remains durable with WebSocket replay disabled", async () => {
    const previous = process.env["WS_EVENT_LOG_ENABLED"];
    process.env["WS_EVENT_LOG_ENABLED"] = "false";
    try {
      startEventDeliveryWorker();
      const message = getHub().publish(
        { type: "system:jobs" },
        "job.completed",
        { jobId: "capture-without-replay" },
      );
      const [event] = getSseStreamBackfill({
        eventTypes: ["job.completed"],
      }).events;
      expect(event?.sourceEventId).toBe(message.id);
      expect(event?.timestamp).toBe(message.timestamp);
      expect(event?.payload).toEqual({
        data: { jobId: "capture-without-replay" },
      });
    } finally {
      if (previous === undefined) delete process.env["WS_EVENT_LOG_ENABLED"];
      else process.env["WS_EVENT_LOG_ENABLED"] = previous;
    }
  });

  test("capture backlog rejects new control events at capacity without discarding admitted sources", async () => {
    startEventDeliveryWorker();
    const hub = new WebSocketHub();
    const first = hub.publish({ type: "system:jobs" }, "job.completed", {
      jobId: "before-full",
    });
    await stopEventDeliveryWorker({ preserveGatewayCapture: true });
    sqlite
      .query(`WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value + 1 FROM n WHERE value < 10000)
      INSERT INTO ws_event_log (id, channel, cursor, sequence, message_type, payload, created_at, stream_capture_state, stream_capture_json)
      SELECT 'capacity-source-' || value, 'system:jobs', 'cursor-' || value, value, 'capture.test', '{}', 1, 'pending', '{"timestamp":1,"recipients":[]}' FROM n`)
      .run();
    expect(() =>
      hub.publish({ type: "system:jobs" }, "job.completed", {
        jobId: "capacity-rejected",
      }),
    ).toThrow("not durably accepted");
    expect(getGatewayCaptureStatus().pending).toBe(10000);
    expect(getSseStreamBackfill().events).toHaveLength(1);
    expect(hub.getMemoryStats().totalBufferItems).toBe(1);
    expect(hub.replay({ type: "system:jobs" }, first.cursor)).toMatchObject({
      messages: [],
      expired: false,
    });
    expect(() =>
      hub.publish({ type: "system:metrics" }, "graph.stats", {}),
    ).not.toThrow();
    expect(
      reviewGatewayCapture({
        id: "capacity-source-1",
        action: "discard",
        actor: "test-operator",
        reason: "Operator deliberately releases one reviewed test capture",
      }),
    ).toBe(true);
    const next = hub.publish({ type: "system:jobs" }, "job.completed", {
      jobId: "after-review",
    });
    expect(decodeCursor(next.cursor)?.sequence).toBe(
      (decodeCursor(first.cursor)?.sequence ?? -1) + 1,
    );
    expect(hub.replay({ type: "system:jobs" }, first.cursor).messages).toEqual([
      next,
    ]);
  });

  test("blocked and quarantined sources require explicit reviewed actions with durable audit evidence", async () => {
    expect(queueCapture("capture-reviewed")).toBe(true);
    sqlite
      .query(
        "UPDATE ws_event_log SET stream_capture_state = 'quarantined', stream_capture_error = 'SNAPSHOT_RECOVERY_REVIEW_REQUIRED' WHERE id = ?",
      )
      .run("capture-reviewed");
    expect(drainGatewayCaptures()).toBe(0);
    const inspection = await app.request("/events/capture");
    expect(inspection.status).toBe(200);
    expect(await inspection.text()).toContain(
      "SNAPSHOT_RECOVERY_REVIEW_REQUIRED",
    );
    const invalid = await app.request(
      "/events/capture/capture-reviewed/review",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "discard", reason: " " }),
      },
    );
    expect(invalid.status).toBe(400);
    expect(getGatewayCaptureStatus().quarantined).toBe(1);
    const retry = await app.request("/events/capture/capture-reviewed/review", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "retry",
        reason: "Receiver has not handled the source; reviewed after restore",
      }),
    });
    expect(retry.status).toBe(200);
    sqlite
      .query("UPDATE ws_event_log SET payload = '{invalid' WHERE id = ?")
      .run("capture-reviewed");
    expect(drainGatewayCaptures()).toBe(0);
    expect(getGatewayCaptureStatus().blocked).toBe(1);
    sqlite.exec(`CREATE TEMP TABLE capture_audit_fault (enabled INTEGER NOT NULL);
      INSERT INTO capture_audit_fault VALUES (1);
      CREATE TEMP TRIGGER fail_capture_audit BEFORE INSERT ON audit_logs
      WHEN NEW.resource = 'capture-reviewed' AND NEW.action = 'events.capture.discard' AND (SELECT enabled FROM capture_audit_fault) = 1
      BEGIN SELECT RAISE(ABORT, 'injected capture audit failure'); END;`);
    expect(() =>
      reviewGatewayCapture({
        id: "capture-reviewed",
        action: "discard",
        reason: "Source is corrupt",
        actor: "operator",
      }),
    ).toThrow("injected capture audit failure");
    expect(getGatewayCaptureStatus().blocked).toBe(1);
    sqlite
      .query("UPDATE capture_audit_fault SET enabled = 0 WHERE enabled = 1")
      .run();
    const discarded = await app.request(
      "/events/capture/capture-reviewed/review",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "discard",
          reason: "Source payload was corrupt; replacement operation reviewed",
        }),
      },
    );
    expect(discarded.status).toBe(200);
    expect(getGatewayCaptureStatus().entries).toHaveLength(0);
    sqlite
      .query(
        "UPDATE ws_event_log SET expires_at = 0 WHERE id = 'capture-reviewed'",
      )
      .run();
    await cleanupExpiredEvents();
    expect(
      sqlite
        .query("SELECT id FROM ws_event_log WHERE id = 'capture-reviewed'")
        .get(),
    ).toBeNull();
    const auditRows = sqlite
      .query<{ action: string; metadata: Uint8Array }, []>(
        "SELECT action, metadata FROM audit_logs WHERE resource = 'capture-reviewed' ORDER BY created_at, id",
      )
      .all();
    expect(auditRows.map((row) => row.action).sort()).toEqual([
      "events.capture.discard",
      "events.capture.retry",
    ]);
    expect(
      auditRows.map((row) => Buffer.from(row.metadata).toString()).join(" "),
    ).toContain("Source payload was corrupt");
    expect(drainGatewayCaptures()).toBe(0);
  });

  test("blocks malformed recipients without starving later valid captures", async () => {
    let requests = 0;
    const sub = createWebhookSubscription({
      name: "poison recovery",
      url: serve(() => {
        requests++;
        return new Response("ok");
      }),
      secret: "poison-recovery-secret",
      eventTypes: ["capture.test"],
      requireVerification: false,
    });
    const malformed = [
      [
        { id: sub.id, status: "pending" },
        { id: sub.id, status: "pending" },
      ],
      [{ id: "", status: "pending" }],
      [{ id: "x".repeat(129), status: "pending" }],
    ];
    for (const [index, recipients] of malformed.entries()) {
      const id = "poison-capture-" + index;
      expect(queueCapture(id)).toBe(true);
      sqlite
        .query("UPDATE ws_event_log SET stream_capture_json = ? WHERE id = ?")
        .run(JSON.stringify({ timestamp: Date.now(), recipients }), id);
    }
    expect(queueCapture("after-poison")).toBe(true);
    expect(drainGatewayCaptures()).toBe(1);
    expect(getGatewayCaptureStatus()).toMatchObject({ pending: 0, blocked: 3 });
    expect(getSseStreamBackfill().events).toMatchObject([
      { sourceEventId: "after-poison" },
    ]);
    await dispatchWebhookDeliveries();
    expect(requests).toBe(1);
  });

  test("rejected and reentrant ring admission preserve accepted history and sequence", () => {
    const buffer = new RingBuffer<string>({ capacity: 1, ttlMs: 0 });
    const first = buffer.push("accepted");
    expect(() =>
      buffer.push("rejected", () => {
        throw new Error("storage rejected");
      }),
    ).toThrow("storage rejected");
    for (const mutation of [
      () => buffer.push("nested"),
      () => buffer.clear(),
      () => buffer.prune(),
    ]) {
      expect(() =>
        buffer.push("reentrant", () => {
          mutation();
          return undefined;
        }),
      ).toThrow("during append admission");
    }
    expect(buffer.getAll()).toEqual(["accepted"]);
    expect(buffer.getLatestCursor()).toBe(first);
    expect(buffer.dropStats.capacityEvictions).toBe(0);
    const next = buffer.push("next", (cursor) => {
      expect(decodeCursor(cursor)?.sequence).toBe(
        (decodeCursor(first)?.sequence ?? -1) + 1,
      );
      return undefined;
    });
    expect(decodeCursor(next)?.sequence).toBe(
      (decodeCursor(first)?.sequence ?? -1) + 1,
    );
    expect(buffer.getAll()).toEqual(["next"]);
    expect(buffer.dropStats.capacityEvictions).toBe(1);
  });
});

describe("live SSE and gateway integration", () => {
  test("an open stream receives later matching events and closes on consumer cancellation", async () => {
    const first = await publishStreamEvent({
      type: "job.finished",
      payload: { n: 1 },
    });
    const response = await app.request(
      `/events/stream?types=job.finished&sinceSeq=${first.event.seq}`,
    );
    const reader = response.body!.getReader();
    const waiting = reader.read();
    await publishStreamEvent({
      type: "agent.started",
      payload: { ignored: true },
    });
    const second = await publishStreamEvent({
      type: "job.finished",
      payload: { n: 2 },
    });
    const next = await Promise.race([
      waiting,
      Bun.sleep(2000).then(() => {
        throw new Error("Live SSE did not deliver");
      }),
    ]);
    const frame = new TextDecoder().decode(next.value);
    expect(frame).toContain(`id: ${second.event.seq}\nevent: job.finished`);
    expect(frame).not.toContain("agent.started");
    await reader.cancel();
    expect((await reader.read()).done).toBe(true);
  });

  test("Last-Event-ID is durable and malformed/future cursors are rejected", async () => {
    await publishStreamEvent({ type: "first", payload: {} });
    await publishStreamEvent({ type: "second", payload: {} });
    const response = await app.request("/events/stream?live=false", {
      headers: { "Last-Event-ID": "1" },
    });
    expect(await response.text()).toContain("event: second");
    expect((await app.request("/events/stream?sinceSeq=1garbage")).status).toBe(
      400,
    );
    expect(
      (await app.request("/events/stream?sinceSeq=9007199254740992")).status,
    ).toBe(400);
    expect((await app.request("/events/stream?sinceSeq=999")).status).toBe(409);
  });

  test("retention records a durable resume floor and preserves unfinished deliveries", async () => {
    sqlite
      .query(`WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value + 1 FROM n WHERE value < 10001)
      INSERT INTO stream_events (id, event_type, source, payload_json, created_at)
      SELECT 'retained-' || value, 'seeded', 'test', '{}', 1 FROM n`)
      .run();
    await publishStreamEvent({ type: "new", payload: {} });
    expect(getSseStreamBackfill({ sinceSeq: 1 }).cursorExpired).toBe(true);
    expect(
      (await app.request("/events/stream?sinceSeq=1&live=false")).status,
    ).toBe(410);
    expect(
      (await app.request("/events/stream?sinceSeq=2&live=false")).status,
    ).toBe(200);
    clearEventStreamForTesting();
    const sub = createWebhookSubscription({
      name: "unfinished",
      url: "http://127.0.0.1:1",
      secret: "unfinished-secret",
      eventTypes: ["first"],
      requireVerification: false,
    });
    await publishStreamEvent({
      type: "first",
      payload: {},
      waitForDelivery: false,
    });
    sqlite
      .query(`WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value + 1 FROM n WHERE value < 9999)
      INSERT INTO stream_events (id, event_type, source, payload_json, created_at)
      SELECT 'blocked-' || value, 'seeded', 'test', '{}', 1 FROM n`)
      .run();
    await expect(
      publishStreamEvent({
        type: "overflow",
        payload: {},
        waitForDelivery: false,
      }),
    ).rejects.toThrow("pending deliveries");
    expect(listWebhookReceipts(1)[0]?.subscriptionId).toBe(sub.id);
    expect(listWebhookReceipts(1)[0]?.status).toBe("pending");
    expect(getSseStreamBackfill().events[0]?.seq).toBe(1);
  });

  test("invalid URLs are validation failures and signing keys are not in public API responses", async () => {
    const invalid = await app.request("/events/subscriptions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "invalid",
        url: "not-a-url",
        secret: "invalid-secret",
        eventTypes: ["*"],
      }),
    });
    expect(invalid.status).toBe(400);
    createWebhookSubscription({
      name: "private",
      url: "http://127.0.0.1:1",
      secret: "private-signing-secret",
      eventTypes: ["*"],
    });
    const listed = await app.request("/events/subscriptions");
    expect(await listed.text()).not.toContain("private-signing-secret");
  });

  test("the SDK cancels its reader when callers stop consuming a live stream", async () => {
    let cancelled = false;
    const client = new GatewaySdkClient({
      baseUrl: "http://gateway.test",
      fetch: (async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  'id: 1\nevent: ready\ndata: {"type":"ready","seq":1}\n\n',
                ),
              );
            },
            cancel() {
              cancelled = true;
            },
          }),
        )) as typeof fetch,
    });
    for await (const event of client.streamEvents()) {
      expect(event.type).toBe("ready");
      break;
    }
    expect(cancelled).toBe(true);
  });

  test("shutdown preserves final control events after outbound delivery stops", async () => {
    const sub = createWebhookSubscription({
      name: "shutdown receiver",
      url: "http://127.0.0.1:1",
      secret: "shutdown-secret",
      eventTypes: ["job.completed"],
      requireVerification: false,
    });
    startEventDeliveryWorker();
    startDraining({ deadlineSeconds: 1, reason: "test shutdown" });
    await stopEventDeliveryWorker({ preserveGatewayCapture: true });
    getHub().publish({ type: "system:jobs" }, "job.completed", {
      jobId: "draining-job",
    });
    const events = getSseStreamBackfill({
      eventTypes: ["job.completed"],
    }).events;
    expect(events).toHaveLength(1);
    expect(listWebhookReceipts(events[0]!.seq)).toMatchObject([
      { subscriptionId: sub.id, status: "pending", attempts: 0 },
    ]);
    stopGatewayEventCapture();
    getHub().publish({ type: "system:jobs" }, "job.completed", {
      jobId: "after-final-stop",
    });
    expect(
      getSseStreamBackfill({ eventTypes: ["job.completed"] }).events,
    ).toHaveLength(1);
  });

  test("production worker captures control events from the real WebSocket hub", async () => {
    startEventDeliveryWorker();
    getHub().publish(
      { type: "system:maintenance" },
      "maintenance.state_changed",
      { mode: "running" },
    );
    const events = getSseStreamBackfill({
      eventTypes: ["maintenance.state_changed"],
    }).events;
    expect(events).toHaveLength(1);
    expect(events[0]?.source).toBe("system:maintenance");
    expect(events[0]?.payload).toMatchObject({ data: { mode: "running" } });
    await stopEventDeliveryWorker();
  });
});
