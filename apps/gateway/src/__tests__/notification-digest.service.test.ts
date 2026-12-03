import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sqlite } from "../db/connection";
import type {
  CreateNotificationRequest,
  DigestConfig,
  PreferencesUpdateRequest,
} from "../models/notification";
import {
  cancelNotificationDelivery,
  clearNotifications,
  clearPreferences,
  createNotification,
  deleteNotification,
  getNotification,
  getNotifications,
  markAsRead,
  onNotification,
  processNotificationDigests,
  processNotificationWork,
  stopNotificationWorker,
  updatePreferences,
} from "../services/notification.service";
import { getDueDigestPeriod } from "../services/notification-digest.service";

describe("Notification digest calendar scheduling", () => {
  const daily: DigestConfig = {
    enabled: true,
    frequency: "daily",
    timeOfDay: "09:00",
  };

  test("daily periods use the latest due time and default to UTC", () => {
    expect(getDueDigestPeriod(daily, new Date("2026-12-03T08:59:59Z"))).toEqual(
      {
        frequency: "daily",
        periodKey: "2026-12-02",
        scheduledAt: new Date("2026-12-02T09:00:00Z"),
      },
    );
    expect(getDueDigestPeriod(daily, new Date("2026-12-03T09:00:00Z"))).toEqual(
      {
        frequency: "daily",
        periodKey: "2026-12-03",
        scheduledAt: new Date("2026-12-03T09:00:00Z"),
      },
    );
  });

  test("supports timezone offsets that are not whole hours", () => {
    expect(
      getDueDigestPeriod(
        { ...daily, timezone: "Asia/Kathmandu" },
        new Date("2026-12-03T03:15:00Z"),
      ).scheduledAt,
    ).toEqual(new Date("2026-12-03T03:15:00Z"));
  });

  test("weekly digests default to Monday and allow a different delivery day", () => {
    const weekly: DigestConfig = { ...daily, frequency: "weekly" };
    expect(
      getDueDigestPeriod(weekly, new Date("2026-12-07T08:59:00Z")),
    ).toEqual({
      frequency: "weekly",
      periodKey: "2026-11-30",
      scheduledAt: new Date("2026-11-30T09:00:00Z"),
    });
    expect(
      getDueDigestPeriod(
        { ...weekly, dayOfWeek: 3 },
        new Date("2026-12-03T12:00:00Z"),
      ),
    ).toEqual({
      frequency: "weekly",
      periodKey: "2026-12-02",
      scheduledAt: new Date("2026-12-02T09:00:00Z"),
    });
  });

  test("a skipped spring-forward time runs at the first valid minute after the gap", () => {
    expect(
      getDueDigestPeriod(
        { ...daily, timeOfDay: "02:30", timezone: "America/New_York" },
        new Date("2026-03-08T07:01:00Z"),
      ),
    ).toEqual({
      frequency: "daily",
      periodKey: "2026-03-08",
      scheduledAt: new Date("2026-03-08T07:00:00Z"),
    });
  });

  test("a repeated autumn hour selects one period even while the local clock goes backwards", () => {
    const config = {
      ...daily,
      timeOfDay: "01:30",
      timezone: "America/New_York",
    };
    const expected = {
      frequency: "daily",
      periodKey: "2026-11-01",
      scheduledAt: new Date("2026-11-01T05:30:00Z"),
    };
    expect(
      getDueDigestPeriod(config, new Date("2026-11-01T05:31:00Z")),
    ).toEqual(expected);
    expect(
      getDueDigestPeriod(config, new Date("2026-11-01T06:10:00Z")),
    ).toEqual(expected);
    expect(
      getDueDigestPeriod(config, new Date("2026-11-01T06:31:00Z")),
    ).toEqual(expected);
  });
});

describe("Durable scheduled notification digests", () => {
  const now = new Date("2030-01-02T09:00:00Z");
  const request: CreateNotificationRequest = {
    type: "agent.task.completed",
    category: "agents",
    priority: "high",
    title: "Alice completed task A",
    body: "The real task finished",
    recipientId: "alice",
    source: { type: "agent", id: "agent-a" },
  };
  let encryptionKey: string | undefined;
  let originalFetch: typeof fetch;
  let fetchMock: ReturnType<typeof mock>;

  beforeEach(() => {
    encryptionKey = process.env["ALERT_CHANNEL_ENCRYPTION_KEY"];
    process.env["ALERT_CHANNEL_ENCRYPTION_KEY"] = "digest-test-key";
    clearNotifications();
    clearPreferences();
    originalFetch = globalThis.fetch;
    fetchMock = mock(async () => new Response("ok"));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    updatePreferences("alice", {
      defaultChannels: ["in_app", "webhook"],
      digest: {
        enabled: true,
        frequency: "daily",
        timeOfDay: "09:00",
        timezone: "UTC",
      },
      channelConfig: {
        webhook: { url: "https://93.184.216.34/digest-receiver" },
      },
    });
  });

  afterEach(async () => {
    await stopNotificationWorker();
    globalThis.fetch = originalFetch;
    clearNotifications();
    clearPreferences();
    if (encryptionKey === undefined)
      delete process.env["ALERT_CHANNEL_ENCRYPTION_KEY"];
    else process.env["ALERT_CHANNEL_ENCRYPTION_KEY"] = encryptionKey;
  });

  test("summarizes real recipient-scoped content through the durable delivery queue", async () => {
    updatePreferences("bob", {
      digest: { enabled: true },
      defaultChannels: ["in_app"],
    });
    const read = await createNotification(request);
    markAsRead("alice", read.id);
    await createNotification({
      ...request,
      category: "tasks",
      title: "Alice completed task B",
    });
    await createNotification({
      ...request,
      title: "Below Alice's priority threshold",
      priority: "low",
    });
    await createNotification({
      ...request,
      recipientId: "bob",
      title: "Bob private task",
    });
    const generated = processNotificationDigests(now);
    expect(generated).toHaveLength(2);
    const alice = generated.find(
      (notification) => notification.recipientId === "alice",
    )!;
    expect(alice.metadata?.["digest"]).toMatchObject({
      count: 2,
      categoryCounts: { agents: 1, tasks: 1 },
    });
    expect(alice.body).toContain("Alice completed task A");
    expect(alice.body).toContain("Alice completed task B");
    expect(alice.body).not.toContain("Bob private task");
    expect(alice.body).not.toContain("Below Alice");
    expect(alice.deliveries?.webhook?.status).toBe("pending");
    expect(getNotification("bob", alice.id)).toBeUndefined();
    expect((await processNotificationWork({ now })).sent).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(
      getNotification("alice", alice.id)?.deliveries?.webhook?.status,
    ).toBe("sent");
  });

  test("period receipts prevent duplicates across repeated runs and digest deletion", async () => {
    await createNotification(request);
    const first = processNotificationDigests(now)[0]!;
    expect(processNotificationDigests(now)).toEqual([]);
    expect(deleteNotification("alice", first.id)).toBe(true);
    expect(processNotificationDigests(now)).toEqual([]);
    await createNotification({ ...request, title: "A later event" });
    expect(processNotificationDigests(now)).toEqual([]);
    const next = processNotificationDigests(new Date("2030-01-03T09:00:00Z"));
    expect(next).toHaveLength(1);
    expect(next[0]?.metadata?.["digest"]).toMatchObject({ count: 1 });
    expect(next[0]?.body).toContain("A later event");
    expect(next[0]?.body).not.toContain("Alice completed task A");
    expect(next[0]?.body).not.toContain("notification digest:");
  });

  test("disabled preferences and empty periods never create empty summaries", async () => {
    expect(processNotificationDigests(now)).toEqual([]);
    updatePreferences("alice", { digest: { enabled: false } });
    await createNotification(request);
    expect(processNotificationDigests(now)).toEqual([]);
    updatePreferences("alice", { digest: { enabled: true } });
    await createNotification(request);
    updatePreferences("alice", { enabled: false });
    expect(processNotificationDigests(now)).toEqual([]);
    expect(
      sqlite
        .query(
          "SELECT COUNT(*) AS count FROM gateway_notification_digest_items",
        )
        .get(),
    ).toEqual({ count: 0 });
    expect(() =>
      updatePreferences("alice", { digest: { dayOfWeek: 7 } }),
    ).toThrow("dayOfWeek");
  });

  test("digest input survives inbox retention and preserves full counts with bounded previews", async () => {
    updatePreferences("alice", { defaultChannels: ["in_app"] });
    const oldest = await createNotification(request);
    for (let index = 0; index < 500; index++)
      await createNotification({ ...request, title: `Task ${index}` });
    expect(getNotifications({ recipientId: "alice", limit: 500 }).total).toBe(
      500,
    );
    expect(getNotification("alice", oldest.id)).toBeDefined();
    const digest = processNotificationDigests(now)[0]!;
    expect(digest.metadata?.["digest"]).toMatchObject({
      count: 501,
      categoryCounts: { agents: 501 },
    });
    expect(digest.body.match(/^- \[HIGH\]/gm)).toHaveLength(12);
    expect(digest.body).toContain("489 more");
    expect(getNotification("alice", oldest.id)).toBeUndefined();
    expect(getNotifications({ recipientId: "alice", limit: 500 }).total).toBe(
      500,
    );
  });

  test("scheduled digests wait through quiet hours without losing their period", async () => {
    updatePreferences("alice", {
      defaultChannels: ["webhook"],
      digest: { timeOfDay: "23:00", timezone: "America/New_York" },
      quietHours: {
        enabled: true,
        start: "22:00",
        end: "08:00",
        timezone: "America/New_York",
      },
    });
    await createNotification(request);
    const night = new Date("2030-01-02T04:30:00Z");
    const first = await processNotificationWork({ now: night });
    expect(first.digestsGenerated).toBe(1);
    expect(first.deferred).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();
    const digest = getNotifications({
      recipientId: "alice",
    }).notifications.find(
      (notification) => notification.type === "notification.digest",
    )!;
    expect(digest.deliveries?.webhook?.attempts).toBe(0);
    const morning = await processNotificationWork({
      now: new Date("2030-01-02T13:00:00Z"),
    });
    expect(morning.digestsGenerated).toBe(0);
    expect(morning.sent).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test.each([
    { enabled: false },
    { digest: { enabled: false } },
    { digest: { frequency: "weekly" } },
    { categories: { agents: { enabled: false } } },
    { categories: { agents: { minPriority: "urgent" } } },
    { defaultChannels: ["in_app"] },
  ] satisfies PreferencesUpdateRequest[])("rechecks current preferences before delivering a generated summary: %j", async (preferences) => {
    await createNotification(request);
    const digest = processNotificationDigests(now)[0]!;
    updatePreferences("alice", preferences);
    expect((await processNotificationWork({ now })).cancelled).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(
      getNotification("alice", digest.id)?.deliveries?.webhook?.status,
    ).toBe("cancelled");
  });

  test("explicit cancellation or deletion also removes pending digest input and cancels derived delivery", async () => {
    const cancelled = await createNotification(request);
    cancelNotificationDelivery("alice", cancelled.id);
    expect(processNotificationDigests(now)).toEqual([]);
    const source = await createNotification(request);
    const digest = processNotificationDigests(now)[0]!;
    expect(deleteNotification("other-user", source.id)).toBe(false);
    expect(
      getNotification("alice", digest.id)?.deliveries?.webhook?.status,
    ).toBe("pending");
    expect(deleteNotification("alice", source.id)).toBe(true);
    expect(
      getNotification("alice", digest.id)?.deliveries?.webhook?.status,
    ).toBe("cancelled");
    expect((await processNotificationWork({ now })).sent).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("summary persistence failures roll back the period claim and keep all input recoverable", async () => {
    await createNotification(request);
    let published = 0;
    const unsubscribe = onNotification((notification) => {
      if (notification.type === "notification.digest") published++;
    });
    sqlite.exec(`CREATE TEMP TRIGGER reject_digest_insert
      BEFORE INSERT ON gateway_notifications WHEN json_extract(NEW.payload, '$.type') = 'notification.digest'
      BEGIN SELECT RAISE(ABORT, 'digest storage unavailable'); END;`);
    try {
      expect(processNotificationDigests(now)).toEqual([]);
      expect(published).toBe(0);
      expect(
        sqlite
          .query(
            "SELECT COUNT(*) AS count FROM gateway_notification_digest_receipts",
          )
          .get(),
      ).toEqual({ count: 0 });
      expect(
        sqlite
          .query(
            "SELECT COUNT(*) AS count FROM gateway_notification_digest_items WHERE digest_notification_id IS NULL",
          )
          .get(),
      ).toEqual({ count: 1 });
    } finally {
      sqlite.exec("DROP TRIGGER reject_digest_insert");
      unsubscribe();
    }
    expect(processNotificationDigests(now)).toHaveLength(1);
    expect(processNotificationDigests(now)).toEqual([]);
  });

  test("migration recovers opted-in legacy inbox content without collecting other users", async () => {
    const database = new Database(":memory:");
    try {
      database.exec(
        await Bun.file(
          new URL(
            "../db/migrations/0017_durable_notifications.sql",
            import.meta.url,
          ),
        ).text(),
      );
      database.exec(
        await Bun.file(
          new URL(
            "../db/migrations/0023_notification_deliveries.sql",
            import.meta.url,
          ),
        ).text(),
      );
      const prefs = database.query(
        "INSERT INTO gateway_kv_store (namespace, key, value_json, updated_at) VALUES ('notification_preferences', ?, ?, ?)",
      );
      prefs.run(
        "alice",
        JSON.stringify({ enabled: true, digest: { enabled: true } }),
        1,
      );
      prefs.run(
        "bob",
        JSON.stringify({ enabled: true, digest: { enabled: false } }),
        1,
      );
      prefs.run(
        "disabled",
        JSON.stringify({ enabled: false, digest: { enabled: true } }),
        1,
      );
      const insert = database.query(
        "INSERT INTO gateway_notifications (id, recipient_id, created_at, payload) VALUES (?, ?, ?, ?)",
      );
      for (const [id, recipientId, type] of [
        ["alice-event", "alice", "agent.error"],
        ["cancelled-event", "alice", "agent.error"],
        ["old-digest", "alice", "notification.digest"],
        ["bob-event", "bob", "agent.error"],
        ["disabled-event", "disabled", "agent.error"],
      ]) {
        insert.run(
          id!,
          recipientId!,
          1,
          JSON.stringify({
            ...request,
            id,
            recipientId,
            type,
            channels: ["in_app"],
            status: "sent",
          }),
        );
      }
      database
        .query(`INSERT INTO gateway_notification_deliveries
        (notification_id, channel, status, available_at, last_error, created_at, updated_at)
        VALUES ('cancelled-event', 'webhook', 'cancelled', 1, 'Delivery cancelled by recipient', 1, 1)`)
        .run();
      database
        .query(`INSERT INTO gateway_notification_deliveries
        (notification_id, channel, status, available_at, created_at, updated_at)
        VALUES ('alice-event', 'webhook', 'sent', 1, 1, 1)`)
        .run();
      database.exec(
        await Bun.file(
          new URL(
            "../db/migrations/0024_notification_digests.sql",
            import.meta.url,
          ),
        ).text(),
      );
      expect(
        database
          .query(
            "SELECT notification_id, recipient_id, priority FROM gateway_notification_digest_items",
          )
          .all(),
      ).toEqual([
        { notification_id: "alice-event", recipient_id: "alice", priority: 2 },
      ]);
    } finally {
      database.close();
    }
  });

  test("independent processes recover digest input and claim each period once", async () => {
    const directory = await mkdtemp(
      join(tmpdir(), "flywheel-notification-digest-"),
    );
    const file = join(directory, "gateway.sqlite");
    const serviceUrl = new URL(
      "../services/notification.service.ts",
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
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exit, output, errors] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      if (exit !== 0) throw new Error(`Digest process failed: ${errors}`);
      return JSON.parse(output);
    };
    await run(`
      const service = await import(process.env.NOTIFICATION_SERVICE_URL);
      service.updatePreferences("alice", { digest: { enabled: true, timeOfDay: "09:00" } });
      await service.createNotification(${JSON.stringify(request)});
      await service.createNotification(${JSON.stringify(request)});
      console.log(JSON.stringify({ created: 2 }));
    `);
    const source = `
      const service = await import(process.env.NOTIFICATION_SERVICE_URL);
      console.log(JSON.stringify(service.processNotificationDigests(new Date(${JSON.stringify(now.toISOString())})).length));
    `;
    const generated = await Promise.all([run(source), run(source)]);
    expect(generated.reduce((total, count) => total + count, 0)).toBe(1);
    const restored = await run(`
      const service = await import(process.env.NOTIFICATION_SERVICE_URL);
      console.log(JSON.stringify(service.getNotifications({ recipientId: "alice" })));
    `);
    expect(
      restored.notifications.filter(
        (notification: { type: string }) =>
          notification.type === "notification.digest",
      ),
    ).toHaveLength(1);
    expect(
      restored.notifications.find(
        (notification: { type: string }) =>
          notification.type === "notification.digest",
      ).metadata.digest.count,
    ).toBe(2);
    expect(await run(source)).toBe(0);
  }, 30000);
});
