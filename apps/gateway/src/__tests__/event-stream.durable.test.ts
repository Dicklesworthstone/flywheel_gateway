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
  dispatchWebhookDeliveries,
  getSseStreamBackfill,
  listDeadLetterQueue,
  listWebhookReceipts,
  listWebhookSubscriptions,
  publishStreamEvent,
  retryWebhookDelivery,
  setWebhookSubscriptionEnabled,
  startEventDeliveryWorker,
  stopEventDeliveryWorker,
  stopGatewayEventCapture,
  verifyWebhookSignature,
  verifyWebhookSubscription,
} from "../services/event-stream.service";
import {
  _resetMaintenanceStateForTests,
  enterMaintenance,
  exitMaintenance,
  startDraining,
} from "../services/maintenance.service";
import { getHub } from "../ws/hub";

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
