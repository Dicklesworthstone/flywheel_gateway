import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const serviceUrl = new URL(
  "../services/alert-channel.service.ts",
  import.meta.url,
).href;
const adaptersUrl = new URL(
  "../services/alert-adapters/index.ts",
  import.meta.url,
).href;
const connectionUrl = new URL("../db/connection.ts", import.meta.url).href;

const payload = {
  id: "durable-alert",
  type: "workspace_hard_cap_exceeded",
  title: "Workspace needs attention",
  body: 'Original body\nwith "quotes" and ${context.literal}',
  severity: "critical",
  category: "cost",
  source: { type: "workspace", id: "workspace-a", name: "Release" },
  metadata: { spend: 42, nested: { preserved: true } },
  link: "https://gateway.example.com/costs",
  timestamp: "2026-12-07T15:00:00.000Z",
  correlationId: "alert-correlation",
};

interface Receipt {
  id: string;
  channelId: string;
  status: string;
  attempts: number;
  lastError?: string;
  lastErrorCode?: string;
  createdAt: string;
  sentAt?: string;
}

const imports = `
  const service = await import(${JSON.stringify(serviceUrl)});
  const { adapters } = await import(${JSON.stringify(adaptersUrl)});
  const { sqlite } = await import(${JSON.stringify(connectionUrl)});
  // No test process may contact a configured receiver, including on failure.
  for (const adapter of Object.values(adapters)) {
    adapter.send = async () => { throw new Error("Unstubbed alert adapter"); };
  }
`;

const helpers = `
  const payload = ${JSON.stringify(payload)};
  const success = { success: true, durationMs: 1, responseStatus: 200 };
  function channel(name = "Recovery webhook") {
    return service.createChannel({
      name, type: "webhook", config: { url: "https://93.184.216.34/original" },
      rateLimitPerMinute: 1000,
    });
  }
  function rule(channels) {
    return service.createRule({
      name: "Recovery rule", condition: { alertTypes: [payload.type] },
      channelIds: channels.map(channel => channel.id), throttleMaxAlerts: 1000,
    });
  }
  function seed(channelId, options = {}) {
    const id = options.id ?? "delivery-under-test";
    const now = Date.now();
    sqlite.query(
      "INSERT INTO alert_deliveries " +
      "(id, alert_id, channel_id, status, attempts, max_attempts, created_at, sent_at, " +
      "payload, available_at, lease_token, lease_expires_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(
      id, payload.id, channelId, options.status ?? "pending", options.attempts ?? 0,
      options.maxAttempts ?? 3, Math.floor(now / 1000),
      options.status === "sent" ? Math.floor(now / 1000) : null,
      options.payloadText !== undefined ? options.payloadText : JSON.stringify(payload),
      options.availableAt ?? 0, options.leaseToken ?? null, options.leaseExpiresAt ?? null,
    );
    return id;
  }
  function report(value) { console.log(JSON.stringify(value)); }
  async function otherProcess(source) {
    const child = Bun.spawn([process.execPath, "--eval", ${JSON.stringify(imports)} + source], {
      env: process.env, stdout: "pipe", stderr: "pipe",
    });
    const [exit, output, errors] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    if (exit !== 0) throw new Error("Competing process failed: " + errors);
    return output.trim() ? JSON.parse(output) : undefined;
  }
`;

function database(): string {
  return join(
    mkdtempSync(join(tmpdir(), "flywheel-alert-recovery-")),
    "gateway.sqlite",
  );
}

async function run<T>(file: string, source: string): Promise<T> {
  const child = Bun.spawn(
    [
      process.execPath,
      "--eval",
      `const deadline = setTimeout(() => {
        console.error("Alert recovery test process timed out"); process.exit(70);
      }, 12000);
      ${imports}
      ${helpers}
      try { ${source} } finally { clearTimeout(deadline); }`,
    ],
    {
      env: {
        ...process.env,
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        DB_FILE_NAME: file,
        DB_AUTO_MIGRATE: "1",
        ALERT_CHANNEL_ENCRYPTION_KEY: "alert-recovery-test-key",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [exit, output, errors] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (exit !== 0)
    throw new Error(`Alert recovery process failed (${exit}): ${errors}`);
  return JSON.parse(output) as T;
}

describe("durable direct-alert delivery", () => {
  test("queues every payload before sending and recovers both delivery and history after process exit", async () => {
    const file = database();
    const queued = await run<{
      rows: Array<{ id: string; payload: string; attempts: number }>;
    }>(
      file,
      `
      const first = channel("First receiver");
      const second = channel("Second receiver");
      rule([first, second]);
      adapters.webhook.send = async () => {
        report({ rows: sqlite.query("SELECT id, payload, attempts FROM alert_deliveries ORDER BY id").all() });
        process.exit(0);
      };
      void service.routeAlert(payload);
      await new Promise(() => {});
    `,
    );
    expect(queued.rows).toHaveLength(2);
    for (const row of queued.rows)
      expect(JSON.parse(row.payload)).toEqual(payload);

    const recovered = await run<{
      calls: Array<{ alert: typeof payload }>;
      receipts: Receipt[];
    }>(
      file,
      `
      const calls = [];
      adapters.webhook.send = async (alert) => { calls.push({ alert }); return success; };
      // The previous process exited without releasing its actual-time leases.
      sqlite.query("UPDATE alert_deliveries SET lease_expires_at = ? WHERE lease_token IS NOT NULL").run(Date.now() - 1);
      await service.processAlertDeliveryWork({ now: Date.now() + 40000, limit: 10 });
      report({ calls, receipts: service.getDeliveries() });
    `,
    );
    expect(recovered.calls).toHaveLength(2);
    for (const call of recovered.calls) expect(call.alert).toEqual(payload);
    for (const receipt of recovered.receipts) {
      expect(receipt.status).toBe("sent");
      expect(receipt.attempts).toBe(
        queued.rows.find((row) => row.id === receipt.id)!.attempts + 1,
      );
    }

    const history = await run<{
      receipts: Receipt[];
      filtered: Receipt[];
      limited: Receipt[];
      successes: number;
    }>(
      file,
      `
      report({
        receipts: service.getDeliveries(),
        filtered: service.getDeliveries({ alertId: payload.id, status: "sent" }),
        limited: service.getDeliveries({ limit: 1 }),
        successes: service.getAllChannelHealth().reduce((count, health) => count + health.successCount, 0),
      });
    `,
    );
    expect(history.receipts).toEqual(recovered.receipts);
    expect(history.filtered).toEqual(recovered.receipts);
    expect(history.limited).toHaveLength(1);
    expect(history.successes).toBe(2);
    expect(Date.parse(history.receipts[0]!.createdAt)).toBeGreaterThan(
      1_700_000_000_000,
    );
  }, 30000);

  test("independent worker processes claim a queued delivery only once", async () => {
    const file = database();
    await run(file, `const target = channel(); seed(target.id); report({});`);
    const source = `
      let calls = 0;
      adapters.webhook.send = async () => {
        calls++; await Bun.sleep(75); return success;
      };
      const processed = await service.processAlertDeliveryWork({ limit: 1 });
      report({ calls, processed });
    `;
    const workers = await Promise.all([
      run<{ calls: number; processed: number }>(file, source),
      run<{ calls: number; processed: number }>(file, source),
    ]);
    expect(workers.reduce((total, worker) => total + worker.calls, 0)).toBe(1);
    expect(workers.reduce((total, worker) => total + worker.processed, 0)).toBe(
      1,
    );
    const receipts = await run<Receipt[]>(
      file,
      "report(service.getDeliveries());",
    );
    expect(receipts[0]).toMatchObject({ status: "sent", attempts: 1 });
  }, 30000);

  test("persists millisecond retry availability and retries only when due after restart", async () => {
    const file = database();
    const pending = await run<{ availableAt: number; receipt: Receipt }>(
      file,
      `
      const target = channel();
      const id = seed(target.id);
      adapters.webhook.send = async () => ({
        success: false, error: "Temporary receiver failure", errorCode: "HTTP_503",
        responseStatus: 503, durationMs: 1,
      });
      await service.processAlertDeliveryWork({ limit: 1 });
      report({
        availableAt: sqlite.query("SELECT available_at FROM alert_deliveries WHERE id = ?").get(id).available_at,
        receipt: service.getDeliveries()[0],
      });
    `,
    );
    expect(pending.receipt).toMatchObject({ status: "pending", attempts: 1 });
    expect(pending.availableAt).toBeGreaterThan(1_700_000_000_000);
    const result = await run<{
      before: number;
      earlyCalls: number;
      due: number;
      calls: number;
      receipt: Receipt;
    }>(
      file,
      `
      let calls = 0;
      adapters.webhook.send = async () => { calls++; return success; };
      const before = await service.processAlertDeliveryWork({ now: ${pending.availableAt - 1}, limit: 1 });
      const earlyCalls = calls;
      const due = await service.processAlertDeliveryWork({ now: ${pending.availableAt}, limit: 1 });
      report({ before, earlyCalls, due, calls, receipt: service.getDeliveries()[0] });
    `,
    );
    expect(result.before).toBe(0);
    expect(result.earlyCalls).toBe(0);
    expect(result.due).toBe(1);
    expect(result.calls).toBe(1);
    expect(result.receipt).toMatchObject({ status: "sent", attempts: 2 });
    expect(result.receipt.lastError).toBeUndefined();
  }, 30000);

  test("a future retry clock recovers expired work without stealing live leases or resending exhausted work", async () => {
    const result = await run<{
      calls: number;
      processed: number;
      receipts: Receipt[];
    }>(
      database(),
      `
      const target = channel();
      const now = Date.now();
      seed(target.id, { id: "expired", attempts: 1, leaseToken: "old", leaseExpiresAt: now - 1 });
      seed(target.id, { id: "exhausted", attempts: 3, leaseToken: "last", leaseExpiresAt: now - 1 });
      seed(target.id, { id: "active", attempts: 1, leaseToken: "live", leaseExpiresAt: now + 60000 });
      let calls = 0;
      adapters.webhook.send = async () => { calls++; return success; };
      const processed = await service.processAlertDeliveryWork({ now: now + 120000, limit: 10 });
      report({ calls, processed, receipts: service.getDeliveries() });
    `,
    );
    expect(result.calls).toBe(1);
    expect(result.processed).toBe(2);
    expect(result.receipts.find((row) => row.id === "expired")).toMatchObject({
      status: "sent",
      attempts: 2,
    });
    expect(result.receipts.find((row) => row.id === "active")).toMatchObject({
      status: "pending",
      attempts: 1,
    });
    expect(result.receipts.find((row) => row.id === "exhausted")).toMatchObject(
      {
        status: "failed",
        attempts: 3,
        lastErrorCode: "DELIVERY_UNCONFIRMED",
      },
    );
  }, 30000);

  for (const lateSuccess of [false, true]) {
    test(`fences an expired owner's late ${lateSuccess ? "success" : "failure"} after a newer successful attempt`, async () => {
      const result = await run<{
        calls: number;
        receipt: Receipt;
        health: { successCount: number; errorCount: number };
      }>(
        database(),
        `
        const target = channel();
        const id = seed(target.id);
        const started = Promise.withResolvers();
        const release = Promise.withResolvers();
        let calls = 0;
        adapters.webhook.send = async () => {
          calls++;
          if (calls === 1) { started.resolve(); return release.promise; }
          return success;
        };
        const oldPass = service.processAlertDeliveryWork({ limit: 1 });
        await started.promise;
        sqlite.query("UPDATE alert_deliveries SET lease_expires_at = ? WHERE id = ?").run(Date.now() - 1, id);
        const newer = await otherProcess(
          "let calls = 0; adapters.webhook.send = async () => { calls++; return {success:true,durationMs:1}; };" +
          "await service.processAlertDeliveryWork({limit:1}); console.log(JSON.stringify({calls}));"
        );
        release.resolve(${lateSuccess ? "success" : '{ success: false, error: "Late receiver failure", errorCode: "HTTP_503", responseStatus: 503, durationMs: 1 }'});
        await oldPass;
        report({ calls: calls + newer.calls, receipt: service.getDeliveries()[0], health: service.getChannelHealth(target.id) });
      `,
      );
      expect(result.calls).toBe(2);
      expect(result.receipt).toMatchObject({ status: "sent", attempts: 2 });
      expect(result.receipt.lastError).toBeUndefined();
      expect(result.health).toMatchObject({ successCount: 1, errorCount: 0 });
    }, 30000);
  }

  test("a worker uses another process's updated configuration and honors channel disabling", async () => {
    const result = await run<{
      urls: string[];
      receipts: Receipt[];
      updatedId: string;
      disabledId: string;
    }>(
      database(),
      `
      const updated = channel("Rotated credentials");
      const disabled = channel("Disabled receiver");
      seed(updated.id, { id: "rotated" });
      seed(disabled.id, { id: "disabled" });
      service.getChannel(updated.id);
      service.getChannel(disabled.id);
      await otherProcess(
        "service.updateChannel(" + JSON.stringify(updated.id) + ", {config: {url: 'https://93.184.216.34/rotated'}});" +
        "service.updateChannel(" + JSON.stringify(disabled.id) + ", {enabled: false});"
      );
      const urls = [];
      adapters.webhook.send = async (_alert, config) => { urls.push(config.url); return success; };
      await service.processAlertDeliveryWork({ limit: 10 });
      report({ urls, receipts: service.getDeliveries(), updatedId: updated.id, disabledId: disabled.id });
    `,
    );
    expect(result.urls).toEqual(["https://93.184.216.34/rotated"]);
    expect(
      result.receipts.find((row) => row.channelId === result.updatedId)?.status,
    ).toBe("sent");
    expect(
      result.receipts.find((row) => row.channelId === result.disabledId)
        ?.status,
    ).toBe("failed");
  }, 30000);

  test("legacy and corrupt pending payloads fail visibly without resending terminal history", async () => {
    const result = await run<{ calls: number; receipts: Receipt[] }>(
      database(),
      `
      const target = channel();
      seed(target.id, { id: "legacy", payloadText: null });
      seed(target.id, { id: "corrupt", payloadText: "{invalid JSON" });
      seed(target.id, { id: "completed", payloadText: null, status: "sent", attempts: 1 });
      let calls = 0;
      adapters.webhook.send = async () => { calls++; return success; };
      await service.processAlertDeliveryWork({ limit: 10 });
      report({ calls, receipts: service.getDeliveries() });
    `,
    );
    expect(result.calls).toBe(0);
    expect(result.receipts.find((row) => row.id === "legacy")).toMatchObject({
      status: "failed",
      lastErrorCode: "PAYLOAD_UNAVAILABLE",
    });
    expect(result.receipts.find((row) => row.id === "corrupt")?.status).toBe(
      "failed",
    );
    expect(
      result.receipts.find((row) => row.id === "corrupt")?.lastError,
    ).toBeTruthy();
    expect(result.receipts.find((row) => row.id === "completed")).toMatchObject(
      { status: "sent", attempts: 1 },
    );
  }, 30000);

  test("an enqueue transaction failure rolls back all destinations and makes no external attempt", async () => {
    const result = await run<{
      rejected: boolean;
      calls: number;
      count: number;
      matchCount: number;
    }>(
      database(),
      `
      rule([channel("First receiver"), channel("Second receiver")]);
      sqlite.exec(
        "CREATE TRIGGER fail_second_delivery BEFORE INSERT ON alert_deliveries " +
        "WHEN (SELECT COUNT(*) FROM alert_deliveries) > 0 " +
        "BEGIN SELECT RAISE(ABORT, 'test queue unavailable'); END"
      );
      let calls = 0;
      let rejected = false;
      adapters.webhook.send = async () => { calls++; return success; };
      try { await service.routeAlert(payload); } catch { rejected = true; }
      report({
        rejected, calls,
        count: sqlite.query("SELECT COUNT(*) AS count FROM alert_deliveries").get().count,
        matchCount: service.listRules()[0].matchCount,
      });
    `,
    );
    expect(result.rejected).toBe(true);
    expect(result.calls).toBe(0);
    expect(result.count).toBe(0);
    expect(result.matchCount).toBe(0);
  }, 30000);

  test("shutdown aborts transport but retains ownership until settlement, then restart recovers pending work", async () => {
    const file = database();
    const stopped = await run<{
      aborted: boolean;
      stopPending: boolean;
      leaseHeld: boolean;
      competing: { calls: number; processed: number };
      receipt: Receipt;
    }>(
      file,
      `
      const target = channel();
      const id = seed(target.id);
      const started = Promise.withResolvers();
      const release = Promise.withResolvers();
      let transportSignal;
      adapters.webhook.send = async (_alert, _config, options) => {
        transportSignal = options?.signal;
        started.resolve();
        return release.promise;
      };
      service.startAlertDeliveryWorker();
      await started.promise;
      let completed = false;
      const stopping = service.stopAlertDeliveryWorker().then(() => { completed = true; });
      await Bun.sleep(5);
      const during = {
        aborted: transportSignal?.aborted === true,
        stopPending: !completed,
        leaseHeld: sqlite.query("SELECT lease_token FROM alert_deliveries WHERE id = ?").get(id).lease_token !== null,
      };
      const competing = await otherProcess(
        "let calls = 0; adapters.webhook.send = async () => { calls++; return {success:true,durationMs:1}; };" +
        "const processed = await service.processAlertDeliveryWork({limit:1});" +
        "console.log(JSON.stringify({calls,processed}));"
      );
      release.resolve({ success: false, error: "Transport aborted for shutdown", errorCode: "ABORTED", durationMs: 1 });
      await stopping;
      report({ ...during, competing, receipt: service.getDeliveries()[0] });
    `,
    );
    expect(stopped.aborted).toBe(true);
    expect(stopped.stopPending).toBe(true);
    expect(stopped.leaseHeld).toBe(true);
    expect(stopped.competing).toEqual({ calls: 0, processed: 0 });
    expect(stopped.receipt).toMatchObject({ status: "pending", attempts: 1 });
    const recovered = await run<{ calls: number; receipt: Receipt }>(
      file,
      `
      let calls = 0;
      adapters.webhook.send = async () => { calls++; return success; };
      await service.processAlertDeliveryWork({ now: Date.now() + 60000, limit: 1 });
      report({ calls, receipt: service.getDeliveries()[0] });
    `,
    );
    expect(recovered.calls).toBe(1);
    expect(recovered.receipt).toMatchObject({ status: "sent", attempts: 2 });
  }, 30000);
});
