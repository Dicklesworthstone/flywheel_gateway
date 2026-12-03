import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sqlite } from "../db/connection";
import { recordAgentUsage } from "../services/agent-cost.service";
import { encryptChannelConfig } from "../services/alert-channel.service";
import {
  cancelApproval,
  createApprovalRequest,
  decideApproval,
} from "../services/approval.service";
import {
  acknowledgeBudgetAlert,
  checkBudgetThresholds,
  createBudget,
  deleteBudget,
  getBudgetAlerts,
  updateBudget,
} from "../services/budget.service";
import { upsertRateCard } from "../services/cost-tracker.service";
import {
  clearNotifications,
  clearPreferences,
  createNotification,
  deleteNotification,
  getNotification,
  getNotifications,
  onNotification,
  processNotificationDigests,
  processNotificationWork,
  processOperatorNotifications,
  startNotificationWorker,
  stopNotificationWorker,
  updatePreferences,
} from "../services/notification.service";
import { getOperatorNotificationRecipients } from "../services/notification-events.service";
import type { SafetyRule } from "../services/safety-rules.engine";

const rule: SafetyRule = {
  id: "notification-event-rule",
  name: "Operator review",
  description: "Review a tool operation",
  category: "execution",
  conditions: [],
  conditionLogic: "and",
  action: "approve",
  severity: "high",
  message: "Requires approval",
  enabled: true,
};
const envKeys = [
  "GATEWAY_ADMIN_KEY",
  "JWT_SECRET",
  "GATEWAY_NOTIFICATION_RECIPIENTS",
  "ALERT_CHANNEL_ENCRYPTION_KEY",
] as const;
const saved = new Map<string, string | undefined>();
const approvalIds: string[] = [];
const budgetIds: string[] = [];
const costEventIds: string[] = [];
let originalFetch: typeof fetch;

async function approval() {
  const request = await createApprovalRequest({
    agentId: "notification-event-agent",
    sessionId: "notification-event-session",
    workspaceId: "notification-event-workspace",
    rule,
    operation: {
      type: "execution",
      command: "echo secret-command-value",
      description: "secret-description-value",
      details: { token: "secret-parameter-value" },
    },
  });
  approvalIds.push(request.id);
  return request;
}

async function spend(projectId: string, promptTokens: number) {
  const eventId = crypto.randomUUID();
  costEventIds.push(eventId);
  await recordAgentUsage(
    {
      type: "usage",
      eventId,
      agentId: "notification-event-agent",
      timestamp: new Date(),
      provider: "claude",
      model: "notification-event-model",
      usage: { promptTokens, completionTokens: 0, totalTokens: promptTokens },
      success: true,
    },
    {
      id: "notification-event-agent",
      provider: "claude",
      model: "notification-event-model",
      workingDirectory: "/notification-event-workspace",
      workspaceId: projectId,
    },
  );
}

async function budget() {
  const projectId = crypto.randomUUID();
  const created = await createBudget({
    name: "Operator event budget",
    projectId,
    period: "daily",
    amountUnits: 2000,
    alertThresholds: [50, 75, 100],
  });
  budgetIds.push(created.id);
  await spend(projectId, 1500);
  return { ...created, projectId };
}

function webhookPreferences(recipientId = "operator") {
  updatePreferences(recipientId, {
    categories: {
      security: { channels: ["in_app", "webhook"] },
      costs: { channels: ["in_app", "webhook"] },
    },
    channelConfig: { webhook: { url: "https://93.184.216.34/notifications" } },
  });
}

beforeEach(async () => {
  for (const key of envKeys) saved.set(key, process.env[key]);
  delete process.env["GATEWAY_ADMIN_KEY"];
  delete process.env["JWT_SECRET"];
  process.env["GATEWAY_NOTIFICATION_RECIPIENTS"] = "operator";
  process.env["ALERT_CHANNEL_ENCRYPTION_KEY"] = "notification-event-test";
  originalFetch = globalThis.fetch;
  clearNotifications();
  clearPreferences();
  sqlite
    .query(`INSERT INTO agents (id, repo_url, task, model, status, created_at, updated_at)
    VALUES ('notification-event-agent', 'https://example.com/test', 'Operator event test', 'notification-event-model', 'idle', unixepoch(), unixepoch())
    ON CONFLICT (id) DO NOTHING`)
    .run();
  await upsertRateCard({
    provider: "anthropic",
    model: "notification-event-model",
    promptCostPer1kTokens: 1000,
    completionCostPer1kTokens: 2000,
    effectiveDate: new Date("2020-01-01"),
  });
});

afterEach(async () => {
  await stopNotificationWorker();
  globalThis.fetch = originalFetch;
  for (const id of approvalIds.splice(0))
    sqlite.query("DELETE FROM approval_requests WHERE id = ?").run(id);
  for (const id of budgetIds.splice(0)) await deleteBudget(id);
  for (const id of costEventIds.splice(0))
    sqlite.query("DELETE FROM cost_records WHERE id = ?").run(`usage_${id}`);
  sqlite
    .query("DELETE FROM agents WHERE id = 'notification-event-agent'")
    .run();
  clearNotifications();
  clearPreferences();
  for (const key of envKeys) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("Production operator notification sources", () => {
  test("real approval creation reaches the outbox and worker without exposing commands", async () => {
    const request = await approval();
    webhookPreferences();
    const send = mock(async () => new Response("accepted"));
    globalThis.fetch = send as unknown as typeof fetch;
    const published: string[] = [];
    const unsubscribe = onNotification((notification) => {
      expect(
        getNotification(notification.recipientId, notification.id),
      ).toBeDefined();
      published.push(notification.id);
    });
    try {
      const result = await processNotificationWork();
      expect(result.operatorNotificationsGenerated).toBe(1);
      expect(result.sent).toBe(1);
      expect(send).toHaveBeenCalledTimes(1);
      const notification = getNotifications({ recipientId: "operator" })
        .notifications[0]!;
      expect(notification.type).toBe("agent.needs_approval");
      expect(notification.link).toBe("/agents");
      expect(notification.metadata?.["approvalId"]).toBe(request.id);
      expect(notification.deliveries?.webhook?.status).toBe("sent");
      expect(JSON.stringify(notification)).not.toContain("secret-");
      expect(published).toEqual([notification.id]);
      expect(
        (await processNotificationWork()).operatorNotificationsGenerated,
      ).toBe(0);
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }
  });

  test("the startup worker automatically discovers a stored pending approval", async () => {
    await approval();
    updatePreferences("operator", {
      categories: { security: { channels: ["in_app"] } },
    });
    startNotificationWorker();
    await stopNotificationWorker();
    expect(
      getNotifications({ recipientId: "operator" }).notifications,
    ).toHaveLength(1);
  });

  test("real usage accounting creates budget warnings and a higher threshold escalates once", async () => {
    const created = await budget();
    updatePreferences("operator", {
      categories: { costs: { channels: ["in_app"] } },
    });
    const warning = processOperatorNotifications()[0]!;
    expect(warning.type).toBe("cost.budget_warning");
    expect(warning.metadata?.["threshold"]).toBe(75);
    expect(warning.metadata?.["usedPercent"]).toBe(75);
    await checkBudgetThresholds(created.id); // The producer can record an older lower threshold.
    expect(processOperatorNotifications()).toHaveLength(0);
    await spend(created.projectId, 700);
    const exceeded = processOperatorNotifications()[0]!;
    expect(exceeded.type).toBe("cost.budget_exceeded");
    expect(exceeded.priority).toBe("urgent");
    expect(exceeded.metadata?.["usedPercent"]).toBeCloseTo(110);
    expect(processOperatorNotifications()).toHaveLength(0);
  });

  test("inbox deletion and another scheduler pass cannot recreate a source", async () => {
    await approval();
    const first = processOperatorNotifications()[0]!;
    expect(deleteNotification("operator", first.id)).toBe(true);
    expect(processOperatorNotifications()).toEqual([]);
    expect(getNotifications({ recipientId: "operator" }).notifications).toEqual(
      [],
    );
  });

  test("source and inbox changes roll back together when receipt persistence fails", async () => {
    await approval();
    sqlite.exec(`CREATE TRIGGER fail_operator_receipt BEFORE INSERT ON gateway_notification_source_receipts
      WHEN NEW.recipient_id = 'broken-operator' BEGIN SELECT RAISE(ABORT, 'test disk failure'); END;`);
    process.env["GATEWAY_NOTIFICATION_RECIPIENTS"] = "broken-operator";
    expect(processOperatorNotifications()).toEqual([]);
    expect(
      getNotifications({ recipientId: "broken-operator" }).notifications,
    ).toHaveLength(0);
    process.env["GATEWAY_NOTIFICATION_RECIPIENTS"] = "operator";
    expect(processOperatorNotifications()).toHaveLength(1);
  });

  test("saved preferences never grant a scoped user the operator audience", async () => {
    await approval();
    process.env["JWT_SECRET"] = "test-auth-enabled";
    delete process.env["GATEWAY_NOTIFICATION_RECIPIENTS"];
    webhookPreferences("scoped-user");
    expect(getOperatorNotificationRecipients()).toEqual([]);
    expect(processOperatorNotifications()).toEqual([]);
    process.env["GATEWAY_NOTIFICATION_RECIPIENTS"] =
      "operator, operator, second";
    expect(
      processOperatorNotifications().map((item) => item.recipientId),
    ).toEqual(["operator", "second"]);
    expect(
      getNotifications({ recipientId: "scoped-user" }).notifications,
    ).toHaveLength(0);
  });

  test("one unreadable operator preference cannot starve other recipients or existing deliveries", async () => {
    await approval();
    process.env["GATEWAY_NOTIFICATION_RECIPIENTS"] =
      "healthy-first,broken-preferences,operator";
    process.env["ALERT_CHANNEL_ENCRYPTION_KEY"] = "old-notification-key";
    webhookPreferences("broken-preferences");
    process.env["ALERT_CHANNEL_ENCRYPTION_KEY"] = "notification-event-test";
    for (const recipient of ["healthy-first", "operator", "outbox-only"])
      webhookPreferences(recipient);
    await createNotification({
      type: "test.already-queued",
      category: "security",
      priority: "high",
      title: "An existing durable message",
      body: "Deliver despite another recipient's broken preferences",
      recipientId: "outbox-only",
      source: { type: "system" },
    });
    const published: string[] = [];
    const unsubscribe = onNotification((notification) =>
      published.push(notification.recipientId),
    );
    const send = mock(async () => new Response("accepted"));
    globalThis.fetch = send as unknown as typeof fetch;
    try {
      const result = await processNotificationWork();
      expect(result.operatorNotificationsGenerated).toBe(2);
      expect(result.sent).toBe(3);
      expect(published).toEqual(["healthy-first", "operator"]);
      expect(
        getNotifications({ recipientId: "broken-preferences" }).notifications,
      ).toEqual([]);
      expect((await processNotificationWork()).claimed).toBe(0);
      // Restore this recipient's channel settings with the current key. Their
      // failed source transaction left no receipt, so recovery creates it once.
      sqlite
        .query(`UPDATE gateway_kv_store
        SET value_json = json_set(value_json, '$.encryptedChannelConfig', ?)
        WHERE namespace = 'notification_preferences' AND key = 'broken-preferences'`)
        .run(
          encryptChannelConfig({
            webhook: { url: "https://93.184.216.34/notifications" },
          }),
        );
      const recovered = await processNotificationWork();
      expect(recovered.operatorNotificationsGenerated).toBe(1);
      expect(recovered.sent).toBe(1);
      expect(send).toHaveBeenCalledTimes(4);
      expect(published).toEqual([
        "healthy-first",
        "operator",
        "broken-preferences",
      ]);
    } finally {
      unsubscribe();
    }
  });

  test("local default, explicit disable and invalid recipient config are safe", () => {
    delete process.env["GATEWAY_NOTIFICATION_RECIPIENTS"];
    expect(getOperatorNotificationRecipients()).toEqual(["default"]);
    process.env["GATEWAY_ADMIN_KEY"] = "test-admin";
    expect(getOperatorNotificationRecipients()).toEqual([]);
    process.env["GATEWAY_NOTIFICATION_RECIPIENTS"] = "";
    expect(getOperatorNotificationRecipients()).toEqual([]);
    process.env["GATEWAY_NOTIFICATION_RECIPIENTS"] = "x".repeat(257);
    expect(getOperatorNotificationRecipients()).toEqual([]);
    process.env["GATEWAY_NOTIFICATION_RECIPIENTS"] = "bad\u0001recipient";
    expect(getOperatorNotificationRecipients()).toEqual([]);
    process.env["GATEWAY_NOTIFICATION_RECIPIENTS"] = Array.from(
      { length: 51 },
      (_, i) => `u${i}`,
    ).join(",");
    expect(getOperatorNotificationRecipients()).toEqual([]);
  });

  test.each([
    "resolved",
    "expired",
    "removed",
  ])("queued approval delivery is cancelled when %s", async (condition) => {
    const request = await approval();
    webhookPreferences();
    const notification = processOperatorNotifications()[0]!;
    if (condition === "resolved") {
      await decideApproval({
        requestId: request.id,
        decision: "approved",
        decidedBy: "operator",
      });
    } else if (condition === "expired") {
      sqlite
        .query("UPDATE approval_requests SET expires_at = ? WHERE id = ?")
        .run(1, request.id);
    } else {
      process.env["GATEWAY_NOTIFICATION_RECIPIENTS"] = "";
    }
    const send = mock(async () => new Response("unexpected"));
    globalThis.fetch = send as unknown as typeof fetch;
    expect((await processNotificationWork()).cancelled).toBe(1);
    expect(send).not.toHaveBeenCalled();
    expect(
      getNotification("operator", notification.id)?.deliveries?.webhook?.status,
    ).toBe("cancelled");
  });

  test("resolved approvals and acknowledged, disabled or previous-period budgets are not generated", async () => {
    const request = await approval();
    await cancelApproval(request.id, "No longer needed");
    const acknowledged = await budget();
    await acknowledgeBudgetAlert(
      (await getBudgetAlerts({ budgetId: acknowledged.id }))[0]!.id,
    );
    const disabled = await budget();
    await updateBudget(disabled.id, { enabled: false });
    const old = await budget();
    sqlite
      .query("UPDATE budget_alerts SET period_end = 1 WHERE budget_id = ?")
      .run(old.id);
    expect(processOperatorNotifications()).toEqual([]);
  });

  test("a superseding budget threshold cancels the obsolete queued warning", async () => {
    const created = await budget();
    webhookPreferences();
    const warning = processOperatorNotifications()[0]!;
    await spend(created.projectId, 700);
    const send = mock(async () => new Response("accepted"));
    globalThis.fetch = send as unknown as typeof fetch;
    const work = await processNotificationWork();
    expect(work.cancelled).toBe(1);
    expect(work.sent).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(
      getNotification("operator", warning.id)?.deliveries?.webhook?.status,
    ).toBe("cancelled");
  });

  test("category suppression and quiet hours still govern production events", async () => {
    await approval();
    webhookPreferences();
    const now = new Date();
    const hour = now.getUTCHours();
    const start = `${String(hour).padStart(2, "0")}:00`;
    const end = `${String((hour + 1) % 24).padStart(2, "0")}:00`;
    updatePreferences("operator", {
      quietHours: { enabled: true, start, end, timezone: "UTC" },
    });
    const send = mock(async () => new Response("accepted"));
    globalThis.fetch = send as unknown as typeof fetch;
    expect((await processNotificationWork({ now })).deferred).toBe(1);
    expect(send).not.toHaveBeenCalled();
    updatePreferences("operator", {
      categories: { security: { enabled: false } },
    });
    expect(
      (await processNotificationWork({ now: new Date(now.getTime() + 60_000) }))
        .cancelled,
    ).toBe(1);
    expect(send).not.toHaveBeenCalled();
  });

  test.each([
    false,
    true,
  ])("operator removal also stops digest delivery (already generated: %s)", async (generated) => {
    await approval();
    webhookPreferences();
    const now = new Date();
    const later = new Date(now.getTime() + 60_000);
    updatePreferences("operator", {
      defaultChannels: ["webhook"],
      categories: { security: { channels: ["in_app"] } },
      digest: {
        enabled: true,
        frequency: "daily",
        timeOfDay: `${String(later.getUTCHours()).padStart(2, "0")}:${String(later.getUTCMinutes()).padStart(2, "0")}`,
        timezone: "UTC",
      },
    });
    processOperatorNotifications(now);
    if (generated) expect(processNotificationDigests(later)).toHaveLength(1);
    process.env["GATEWAY_NOTIFICATION_RECIPIENTS"] = "";
    const send = mock(async () => new Response("unexpected"));
    globalThis.fetch = send as unknown as typeof fetch;
    const work = await processNotificationWork({ now: later });
    expect(work.digestsGenerated).toBe(0);
    expect(work.cancelled).toBe(generated ? 1 : 0);
    expect(send).not.toHaveBeenCalled();
  });

  test("digest operator provenance survives ordinary source retention without restricting future private summaries", async () => {
    await approval();
    webhookPreferences();
    const now = new Date();
    const due = new Date(now.getTime() + 60_000);
    updatePreferences("operator", {
      defaultChannels: ["webhook"],
      categories: {
        security: { channels: ["in_app"] },
        agents: { enabled: false },
      },
      digest: {
        enabled: true,
        frequency: "daily",
        timeOfDay: `${String(due.getUTCHours()).padStart(2, "0")}:${String(due.getUTCMinutes()).padStart(2, "0")}`,
        timezone: "UTC",
      },
    });
    const source = processOperatorNotifications(now)[0]!;
    const digest = processNotificationDigests(due)[0]!;
    expect(
      (digest.metadata?.["digest"] as { operatorScoped: boolean })
        .operatorScoped,
    ).toBe(true);
    // These ordinary inbox entries do not create external work or digest input.
    // Their real retention pass must eventually prune the consumed source.
    for (let index = 0; index < 505; index++) {
      await createNotification({
        type: "retention.filler",
        category: "agents",
        priority: "low",
        title: "Retention fixture",
        body: `Entry ${index}`,
        recipientId: "operator",
        source: { type: "system" },
      });
    }
    expect(getNotification("operator", source.id)).toBeUndefined();
    expect(
      sqlite
        .query(
          "SELECT 1 FROM gateway_notification_digest_items WHERE notification_id = ?",
        )
        .get(source.id),
    ).toBeNull();
    expect(
      getNotification("operator", digest.id)?.deliveries?.webhook?.status,
    ).toBe("pending");
    process.env["GATEWAY_NOTIFICATION_RECIPIENTS"] = "";
    const send = mock(async () => new Response("accepted"));
    globalThis.fetch = send as unknown as typeof fetch;
    expect((await processNotificationWork({ now: due })).cancelled).toBe(1);
    expect(send).not.toHaveBeenCalled();

    await createNotification({
      type: "private.update",
      category: "system",
      priority: "high",
      title: "Personal update",
      body: "This does not include gateway-wide operator events",
      recipientId: "operator",
      source: { type: "user" },
    });
    const nextDay = new Date(due.getTime() + 86_400_000);
    const privateDigest = processNotificationDigests(nextDay)[0]!;
    expect(
      (privateDigest.metadata?.["digest"] as { operatorScoped: boolean })
        .operatorScoped,
    ).toBe(false);
    expect((await processNotificationWork({ now: nextDay })).sent).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  test("migration protects older operator digests even when their source membership was pruned", async () => {
    const database = new Database(":memory:");
    try {
      database.exec(`CREATE TABLE gateway_notifications (id TEXT, recipient_id TEXT, payload TEXT);
        CREATE TABLE gateway_notification_source_receipts (recipient_id TEXT);`);
      for (const recipient of ["operator", "private-user"]) {
        database
          .query("INSERT INTO gateway_notifications VALUES (?, ?, ?)")
          .run(
            recipient,
            recipient,
            JSON.stringify({
              type: "notification.digest",
              metadata: { digest: { count: 1 } },
            }),
          );
      }
      database
        .query(
          "INSERT INTO gateway_notification_source_receipts VALUES ('operator')",
        )
        .run();
      database.exec(
        await Bun.file(
          new URL(
            "../db/migrations/0026_operator_digest_provenance.sql",
            import.meta.url,
          ),
        ).text(),
      );
      const rows = database
        .query<{ id: string; payload: string }, []>(
          "SELECT * FROM gateway_notifications ORDER BY id",
        )
        .all();
      expect(JSON.parse(rows[0]!.payload).metadata.digest.operatorScoped).toBe(
        true,
      );
      expect(
        JSON.parse(rows[1]!.payload).metadata.digest.operatorScoped,
      ).toBeUndefined();
    } finally {
      database.close();
    }
  });

  test("fresh processes recover a durable source, race safely and retain receipts after deletion", async () => {
    const directory = await mkdtemp(
      join(tmpdir(), "flywheel-operator-events-"),
    );
    const file = join(directory, "gateway.sqlite");
    const serviceUrl = new URL(
      "../services/notification.service.ts",
      import.meta.url,
    ).href;
    const approvalUrl = new URL(
      "../services/approval.service.ts",
      import.meta.url,
    ).href;
    const run = async (source: string) => {
      const child = Bun.spawn([process.execPath, "--eval", source], {
        env: {
          ...process.env,
          NODE_ENV: "test",
          LOG_LEVEL: "silent",
          DB_FILE_NAME: file,
          DB_AUTO_MIGRATE: "1",
          NOTIFICATION_SERVICE_URL: serviceUrl,
          APPROVAL_SERVICE_URL: approvalUrl,
          GATEWAY_NOTIFICATION_RECIPIENTS: "operator",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exit, output, errors] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      if (exit !== 0)
        throw new Error(`Operator notification process failed: ${errors}`);
      return JSON.parse(output);
    };
    await run(`
      const approval = await import(process.env.APPROVAL_SERVICE_URL);
      const service = await import(process.env.NOTIFICATION_SERVICE_URL);
      service.updatePreferences('operator', { categories: { security: { channels: ['in_app'] } } });
      const source = await approval.createApprovalRequest({ agentId: 'agent', sessionId: 'session', workspaceId: 'workspace', rule: ${JSON.stringify(rule)}, operation: { type: 'execution', description: 'review' } });
      console.log(JSON.stringify({ id: source.id }));
    `);
    const processSource = `
      const service = await import(process.env.NOTIFICATION_SERVICE_URL);
      console.log(JSON.stringify(service.processOperatorNotifications().map(n => n.id)));
    `;
    const results = await Promise.all([run(processSource), run(processSource)]);
    const ids = results.flat();
    expect(ids).toHaveLength(1);
    const remaining = await run(`
      const service = await import(process.env.NOTIFICATION_SERVICE_URL);
      service.deleteNotification('operator', ${JSON.stringify(ids[0])});
      console.log(JSON.stringify(service.processOperatorNotifications()));
    `);
    expect(remaining).toEqual([]);
  }, 30_000);
});
