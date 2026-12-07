/**
 * Notification Service Unit Tests
 *
 * Additional tests for notification routing, quiet hours, deduplication,
 * and channel delivery behaviors per bead flywheel_gateway-59c requirements.
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import type { LookupAddress, LookupAllOptions } from "node:dns";
import * as dns from "node:dns/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sqlite } from "../db/connection";
import type {
  CreateNotificationRequest,
  Notification,
  NotificationCategory,
  NotificationChannel,
  NotificationPriority,
} from "../models/notification";
import {
  cancelNotificationDelivery,
  clearNotifications,
  clearPreferences,
  createNotification,
  createWebSocketDeliveryFailureNotification,
  deleteNotification,
  executeAction,
  getNotification,
  getNotifications,
  getPreferences,
  markAllAsRead,
  markAsRead,
  onNotification,
  processNotificationWork,
  sendTestNotification,
  startNotificationWorker,
  stopNotificationWorker,
  updatePreferences,
} from "../services/notification.service";
import type { AckDeliveryFailure } from "../ws/hub";

// ============================================================================
// Test Setup
// ============================================================================

let previousEncryptionKey: string | undefined;
const resolver: {
  lookup: (
    hostname: string,
    options: LookupAllOptions,
  ) => Promise<LookupAddress[]>;
} = dns;
let lookupSpy: ReturnType<typeof spyOn<typeof resolver, "lookup">>;

beforeEach(() => {
  lookupSpy = spyOn(resolver, "lookup").mockResolvedValue([
    { address: "93.184.216.34", family: 4 },
  ]);
  previousEncryptionKey = process.env["ALERT_CHANNEL_ENCRYPTION_KEY"];
  process.env["ALERT_CHANNEL_ENCRYPTION_KEY"] = "notification-test-key";
  clearNotifications();
  clearPreferences();
});

afterEach(async () => {
  await stopNotificationWorker();
  lookupSpy.mockRestore();
  clearNotifications();
  clearPreferences();
  if (previousEncryptionKey === undefined) {
    delete process.env["ALERT_CHANNEL_ENCRYPTION_KEY"];
  } else {
    process.env["ALERT_CHANNEL_ENCRYPTION_KEY"] = previousEncryptionKey;
  }
});

// ============================================================================
// Routing Tests: Per-category preferences
// ============================================================================

describe("WebSocket delivery fallback", () => {
  const failure: AckDeliveryFailure = {
    code: "WS_ACK_TIMEOUT",
    connectionId: "failed-browser",
    userId: "ack-recipient",
    messageId: "unacknowledged-conflict-event",
    channel: "workspace:conflicts:project",
    retryCount: 3,
    pendingCount: 10,
    notifyRecipient: true,
  };

  test("uses the recipient's channels and creates one durable notice across failing tabs", () => {
    updatePreferences("ack-recipient", {
      categories: {
        system: {
          enabled: true,
          channels: ["in_app", "email"],
          minPriority: "normal",
        },
      },
      channelConfig: { email: { address: "operator@example.com" } },
    });
    const first = createWebSocketDeliveryFailureNotification(failure)!;
    const second = createWebSocketDeliveryFailureNotification({
      ...failure,
      connectionId: "another-browser",
    })!;
    expect(second.id).toBe(first.id);
    expect(first.channels).toEqual(["in_app", "email"]);
    expect(first.deliveries?.email).toMatchObject({
      status: "pending",
      attempts: 0,
    });
    expect(getNotifications({ recipientId: "ack-recipient" }).total).toBe(1);
    expect(getNotifications({ recipientId: "default" }).total).toBe(0);
    expect(
      sqlite
        .query<{ forced: number }, [string]>(
          "SELECT forced FROM gateway_notification_deliveries WHERE notification_id = ?",
        )
        .get(first.id)?.forced,
    ).toBe(0);
    const other = createWebSocketDeliveryFailureNotification({
      ...failure,
      userId: "another-recipient",
    })!;
    expect(other.id).not.toBe(first.id);
    expect(other.recipientId).toBe("another-recipient");
  });

  test("honors disabled preferences and has no implicit recipient or recursive fallback", () => {
    updatePreferences("ack-recipient", { enabled: false });
    const notice = createWebSocketDeliveryFailureNotification(failure)!;
    expect(notice.channels).toEqual([]);
    expect(notice.deliveries).toBeUndefined();
    expect(
      createWebSocketDeliveryFailureNotification({
        ...failure,
        notifyRecipient: false,
      }),
    ).toBeUndefined();
    const { userId: _userId, ...anonymous } = failure;
    expect(
      createWebSocketDeliveryFailureNotification(anonymous),
    ).toBeUndefined();
    expect(getNotifications({ recipientId: "ack-recipient" }).total).toBe(1);
    expect(getNotifications({ recipientId: "default" }).total).toBe(0);
  });

  test("defers external fallback delivery during the recipient's quiet hours", async () => {
    updatePreferences("ack-recipient", {
      categories: {
        system: { enabled: true, channels: ["email"], minPriority: "normal" },
      },
      channelConfig: { email: { address: "operator@example.com" } },
      quietHours: {
        enabled: true,
        start: "00:00",
        end: "23:59",
        timezone: "UTC",
        allowUrgent: true,
      },
    });
    const notification = createWebSocketDeliveryFailureNotification(failure)!;
    const now = new Date(Date.now() + 24 * 60 * 60 * 1000);
    now.setUTCHours(12, 0, 0, 0);
    expect((await processNotificationWork({ now })).deferred).toBe(1);
    expect(
      getNotification("ack-recipient", notification.id)?.deliveries?.email,
    ).toMatchObject({ status: "pending", attempts: 0 });
  });
});

describe("Notification Routing - Category Preferences", () => {
  test("routes to category-specific channels", async () => {
    updatePreferences("user_001", {
      categories: {
        costs: {
          enabled: true,
          channels: ["in_app", "email", "slack"],
          minPriority: "normal",
        },
      },
    });

    const notification = await createNotification({
      type: "cost.warning",
      category: "costs",
      priority: "high",
      title: "Budget Alert",
      body: "Budget threshold reached",
      recipientId: "user_001",
      source: { type: "system" },
    });

    expect(notification.channels).toContain("in_app");
    expect(notification.channels).toContain("email");
    expect(notification.channels).toContain("slack");
  });

  test("respects disabled categories", async () => {
    updatePreferences("user_001", {
      categories: {
        tasks: {
          enabled: false,
          channels: ["in_app"],
          minPriority: "low",
        },
      },
    });

    const notification = await createNotification({
      type: "task.completed",
      category: "tasks",
      priority: "normal",
      title: "Task Done",
      body: "A task was completed",
      recipientId: "user_001",
      source: { type: "system" },
    });

    // Disabled category gets no channels
    expect(notification.channels).toEqual([]);
  });

  test("respects minimum priority threshold", async () => {
    updatePreferences("user_001", {
      categories: {
        agents: {
          enabled: true,
          channels: ["in_app", "email"],
          minPriority: "high",
        },
      },
    });

    // Low priority notification should be filtered
    const lowPriority = await createNotification({
      type: "agent.info",
      category: "agents",
      priority: "low",
      title: "Agent Info",
      body: "Informational message",
      recipientId: "user_001",
      source: { type: "system" },
    });

    // High priority should get channels
    const highPriority = await createNotification({
      type: "agent.error",
      category: "agents",
      priority: "high",
      title: "Agent Error",
      body: "Error occurred",
      recipientId: "user_001",
      source: { type: "system" },
    });

    expect(lowPriority.channels).toEqual([]);
    expect(highPriority.channels).toContain("in_app");
    expect(highPriority.channels).toContain("email");
  });

  test("uses default channels when category has no specific channels", async () => {
    updatePreferences("user_001", {
      defaultChannels: ["in_app", "webhook"],
      categories: {
        system: {
          enabled: true,
          channels: [], // Empty channels list
          minPriority: "low",
        },
      },
    });

    const notification = await createNotification({
      type: "system.update",
      category: "system",
      priority: "normal",
      title: "System Update",
      body: "System maintenance",
      recipientId: "user_001",
      source: { type: "system" },
    });

    expect(notification.channels).toContain("in_app");
    expect(notification.channels).toContain("webhook");
  });
});

// ============================================================================
// Routing Tests: Quiet Hours
// ============================================================================

describe("Notification Routing - Quiet Hours", () => {
  test("allows urgent notifications during quiet hours when configured", async () => {
    updatePreferences("user_001", {
      quietHours: {
        enabled: true,
        start: "00:00",
        end: "23:59", // Always quiet (for testing)
        allowUrgent: true,
      },
    });

    const urgent = await createNotification({
      type: "security.breach",
      category: "security",
      priority: "urgent",
      title: "Security Breach",
      body: "Immediate attention required",
      recipientId: "user_001",
      source: { type: "system" },
    });

    // Urgent bypasses quiet hours
    expect(urgent.channels.length).toBeGreaterThan(0);
  });

  test("blocks all channels during quiet hours when allowUrgent is false", async () => {
    updatePreferences("user_001", {
      quietHours: {
        enabled: true,
        start: "00:00",
        end: "23:59", // Always quiet (for testing)
        allowUrgent: false,
      },
    });

    const normal = await createNotification({
      type: "task.completed",
      category: "tasks",
      priority: "normal",
      title: "Task Done",
      body: "Task completed",
      recipientId: "user_001",
      source: { type: "system" },
    });

    const urgent = await createNotification({
      type: "urgent.alert",
      category: "security",
      priority: "urgent",
      title: "Alert",
      body: "Important alert",
      recipientId: "user_001",
      source: { type: "system" },
    });

    // During quiet hours with allowUrgent: false, only in_app is used (silent)
    // The implementation filters to only in_app during quiet hours
    expect(normal.channels.every((c) => c === "in_app")).toBe(true);
  });
});

// ============================================================================
// Force Channels Tests
// ============================================================================

describe("Notification Routing - Force Channels", () => {
  test("forceChannels overrides user preferences", async () => {
    updatePreferences("user_001", {
      enabled: false, // Notifications disabled
      categories: {
        agents: {
          enabled: false,
          channels: [],
          minPriority: "urgent",
        },
      },
    });

    const notification = await createNotification({
      type: "forced.notification",
      category: "agents",
      priority: "low",
      title: "Forced",
      body: "This notification is forced",
      recipientId: "user_001",
      source: { type: "system" },
      forceChannels: ["in_app", "email", "slack"],
    });

    // Force channels bypass all preferences
    expect(notification.channels).toEqual(["in_app", "email", "slack"]);
  });
});

// ============================================================================
// Event Listener Tests
// ============================================================================

describe("Notification Events", () => {
  test("triggers listeners on notification creation", async () => {
    const notifications: Notification[] = [];
    const unsubscribe = onNotification((n) => notifications.push(n));

    await createNotification({
      type: "test",
      category: "system",
      priority: "normal",
      title: "Test",
      body: "Test notification",
      recipientId: "user_001",
      source: { type: "system" },
    });

    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.title).toBe("Test");

    unsubscribe();
  });

  test("unsubscribe removes listener", async () => {
    const notifications: Notification[] = [];
    const unsubscribe = onNotification((n) => notifications.push(n));

    await createNotification({
      type: "test1",
      category: "system",
      priority: "normal",
      title: "Before",
      body: "Before unsubscribe",
      recipientId: "user_001",
      source: { type: "system" },
    });

    unsubscribe();

    await createNotification({
      type: "test2",
      category: "system",
      priority: "normal",
      title: "After",
      body: "After unsubscribe",
      recipientId: "user_001",
      source: { type: "system" },
    });

    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.title).toBe("Before");
  });

  test("multiple listeners receive notifications", async () => {
    const listener1Notifications: Notification[] = [];
    const listener2Notifications: Notification[] = [];

    const unsub1 = onNotification((n) => listener1Notifications.push(n));
    const unsub2 = onNotification((n) => listener2Notifications.push(n));

    await createNotification({
      type: "broadcast",
      category: "system",
      priority: "normal",
      title: "Broadcast",
      body: "To all listeners",
      recipientId: "user_001",
      source: { type: "system" },
    });

    expect(listener1Notifications).toHaveLength(1);
    expect(listener2Notifications).toHaveLength(1);

    unsub1();
    unsub2();
  });
});

// ============================================================================
// Filtering Tests
// ============================================================================

describe("Notification Filtering", () => {
  test("filters by multiple categories", async () => {
    const categories: NotificationCategory[] = ["agents", "tasks", "costs"];
    for (const cat of categories) {
      await createNotification({
        type: `${cat}.event`,
        category: cat,
        priority: "normal",
        title: `${cat} notification`,
        body: "Test",
        recipientId: "user_001",
        source: { type: "system" },
      });
    }

    const result = getNotifications({
      recipientId: "user_001",
      category: ["agents", "costs"],
    });

    expect(result.notifications).toHaveLength(2);
    expect(
      result.notifications.every((n) =>
        ["agents", "costs"].includes(n.category),
      ),
    ).toBe(true);
  });

  test("filters by priority", async () => {
    const priorities: NotificationPriority[] = [
      "low",
      "normal",
      "high",
      "urgent",
    ];
    for (const priority of priorities) {
      await createNotification({
        type: "test",
        category: "system",
        priority,
        title: `${priority} notification`,
        body: "Test",
        recipientId: "user_001",
        source: { type: "system" },
      });
    }

    const result = getNotifications({
      recipientId: "user_001",
      priority: ["high", "urgent"],
    });

    expect(result.notifications).toHaveLength(2);
    expect(
      result.notifications.every((n) =>
        ["high", "urgent"].includes(n.priority),
      ),
    ).toBe(true);
  });

  test("filters by status", async () => {
    const notif1 = await createNotification({
      type: "test",
      category: "system",
      priority: "normal",
      title: "Notification 1",
      body: "Test",
      recipientId: "user_001",
      source: { type: "system" },
    });

    await createNotification({
      type: "test",
      category: "system",
      priority: "normal",
      title: "Notification 2",
      body: "Test",
      recipientId: "user_001",
      source: { type: "system" },
    });

    // Mark first as read
    markAsRead("user_001", notif1.id);

    const unreadResult = getNotifications({
      recipientId: "user_001",
      status: ["sent", "delivered", "pending"],
    });

    expect(unreadResult.notifications).toHaveLength(1);
    expect(unreadResult.notifications[0]?.title).toBe("Notification 2");
  });

  test("filters by date range", async () => {
    const now = new Date();
    const oneHourAgo = new Date(now.getTime() - 3600000);
    const twoHoursAgo = new Date(now.getTime() - 7200000);

    await createNotification({
      type: "test",
      category: "system",
      priority: "normal",
      title: "Recent",
      body: "Test",
      recipientId: "user_001",
      source: { type: "system" },
    });

    const result = getNotifications({
      recipientId: "user_001",
      since: oneHourAgo,
    });

    expect(result.notifications).toHaveLength(1);
  });
});

// ============================================================================
// Pagination Tests
// ============================================================================

describe("Notification Pagination", () => {
  test("respects limit parameter", async () => {
    // Create 10 notifications
    for (let i = 0; i < 10; i++) {
      await createNotification({
        type: "test",
        category: "system",
        priority: "normal",
        title: `Notification ${i}`,
        body: "Test",
        recipientId: "user_001",
        source: { type: "system" },
      });
    }

    const result = getNotifications({
      recipientId: "user_001",
      limit: 5,
    });

    expect(result.notifications).toHaveLength(5);
    expect(result.hasMore).toBe(true);
    expect(result.total).toBe(10);
  });

  test("provides cursor for next page", async () => {
    for (let i = 0; i < 10; i++) {
      await createNotification({
        type: "test",
        category: "system",
        priority: "normal",
        title: `Notification ${i}`,
        body: "Test",
        recipientId: "user_001",
        source: { type: "system" },
      });
    }

    const page1 = getNotifications({
      recipientId: "user_001",
      limit: 3,
    });

    expect(page1.nextCursor).toBeDefined();
    expect(page1.notifications).toHaveLength(3);

    const page2 = getNotifications({
      recipientId: "user_001",
      limit: 3,
      startingAfter: page1.nextCursor!,
    });

    expect(page2.notifications).toHaveLength(3);
    // Verify different notifications
    expect(page2.notifications[0]?.id).not.toBe(page1.notifications[0]?.id);
  });
});

// ============================================================================
// Test Notification Tests
// ============================================================================

describe("Test Notification", () => {
  test("sends test notification to all channels", async () => {
    const notification = await sendTestNotification("user_001");

    expect(notification.type).toBe("test");
    expect(notification.category).toBe("system");
    expect(notification.priority).toBe("low");
    expect(notification.title).toBe("Test Notification");
    expect(notification.actions).toHaveLength(1);
    expect(notification.actions?.[0]?.id).toBe("dismiss");
  });

  test("sends test notification to specific channel", async () => {
    const notification = await sendTestNotification("user_001", "email");

    expect(notification.channels).toEqual(["email"]);
  });
});

// ============================================================================
// Slack Payload Tests
// ============================================================================

describe("Slack Payload", () => {
  let originalFetch: typeof fetch;
  let fetchMock: ReturnType<typeof mock>;
  let capturedBody: unknown;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    capturedBody = undefined;

    fetchMock = mock((_input: string | URL, init?: RequestInit) => {
      if (typeof init?.body === "string") {
        capturedBody = JSON.parse(init.body);
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        text: () => Promise.resolve("ok"),
      } as Response);
    });

    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("truncates long headers and falls back to source type", async () => {
    const slackWebhookUrl = "https://hooks.slack.com/services/" + "example";

    updatePreferences("user_001", {
      channelConfig: {
        slack: { webhookUrl: slackWebhookUrl },
      },
    });

    await createNotification({
      type: "test",
      category: "system",
      priority: "normal",
      title: "A".repeat(300),
      body: "body",
      recipientId: "user_001",
      source: { type: "system" },
      forceChannels: ["slack"],
    });

    await processNotificationWork();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(capturedBody).toBeDefined();

    const payload = capturedBody as { blocks?: unknown[] };
    const blocks = payload.blocks ?? [];
    expect(blocks.length).toBeGreaterThanOrEqual(3);

    const headerBlock = blocks[0] as {
      type?: unknown;
      text?: { text?: unknown };
    };
    expect(headerBlock.type).toBe("header");

    const headerText = headerBlock.text?.text;
    expect(typeof headerText).toBe("string");
    expect(Array.from(headerText as string).length).toBeLessThanOrEqual(150);
    expect((headerText as string).endsWith("…")).toBe(true);

    const contextBlock = blocks[2] as {
      type?: unknown;
      elements?: Array<{ text?: unknown }>;
    };
    expect(contextBlock.type).toBe("context");
    const contextText = contextBlock.elements?.[0]?.text;
    expect(typeof contextText).toBe("string");
    expect(contextText as string).toContain("*Source:* system");
    expect(contextText as string).not.toContain("undefined");
  });
});

describe("Outbound notification request safety", () => {
  test.each([
    "slack",
    "webhook",
  ] as const)("records %s redirects as failed without sending to their destination", async (channel) => {
    const originalFetch = globalThis.fetch;
    const fetchMock = mock(
      async (_input: string | URL | Request, init?: RequestInit) => {
        expect(init?.redirect).toBe("manual");
        return new Response(null, {
          status: 307,
          headers: { Location: "http://[::ffff:127.0.0.1]/internal" },
        });
      },
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    try {
      updatePreferences("user_001", {
        channelConfig: {
          slack: { webhookUrl: "https://hooks.slack.com/services/example" },
          webhook: { url: "https://receiver.example.com/notifications" },
        },
      });
      const notification = await createNotification({
        type: "test",
        category: "system",
        priority: "normal",
        title: "Redirect safety",
        body: "Must remain at the configured receiver",
        recipientId: "user_001",
        source: { type: "system" },
        forceChannels: [channel],
      });
      await processNotificationWork();
      expect(
        getNotification("user_001", notification.id)?.channelStatus?.[channel],
      ).toBe("failed");
      expect(getNotification("user_001", notification.id)?.status).toBe(
        "failed",
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

// ============================================================================
// Mark As Read Tests
// ============================================================================

describe("Mark As Read", () => {
  test("marks notification as read with timestamp", async () => {
    const notification = await createNotification({
      type: "test",
      category: "system",
      priority: "normal",
      title: "Test",
      body: "Test",
      recipientId: "user_001",
      source: { type: "system" },
    });

    const before = new Date();
    const updated = markAsRead("user_001", notification.id);
    const after = new Date();

    expect(updated?.status).toBe("read");
    expect(updated?.readAt).toBeDefined();
    expect(updated?.readAt?.getTime()).toBeGreaterThanOrEqual(before.getTime());
    expect(updated?.readAt?.getTime()).toBeLessThanOrEqual(after.getTime());
  });

  test("does not update already read notification", async () => {
    const notification = await createNotification({
      type: "test",
      category: "system",
      priority: "normal",
      title: "Test",
      body: "Test",
      recipientId: "user_001",
      source: { type: "system" },
    });

    const firstRead = markAsRead("user_001", notification.id);
    const firstReadAt = firstRead?.readAt;

    // Small delay
    await new Promise((resolve) => setTimeout(resolve, 10));

    const secondRead = markAsRead("user_001", notification.id);

    // Should have same readAt timestamp
    expect(secondRead?.readAt?.getTime()).toBe(firstReadAt?.getTime());
  });

  test("mark all as read returns count", async () => {
    for (let i = 0; i < 5; i++) {
      await createNotification({
        type: "test",
        category: "system",
        priority: "normal",
        title: `Test ${i}`,
        body: "Test",
        recipientId: "user_001",
        source: { type: "system" },
      });
    }

    // Read 2 of them first
    const result1 = getNotifications({ recipientId: "user_001" });
    const first = result1.notifications[0];
    const second = result1.notifications[1];
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    if (!first || !second) {
      throw new Error("Expected at least 2 notifications");
    }
    markAsRead("user_001", first.id);
    markAsRead("user_001", second.id);

    // Mark all should only count the remaining 3
    const count = markAllAsRead("user_001");
    expect(count).toBe(3);

    // Verify all are read
    const result2 = getNotifications({
      recipientId: "user_001",
      status: ["read"],
    });
    expect(result2.notifications).toHaveLength(5);
  });
});

// ============================================================================
// Unread Count Tests
// ============================================================================

describe("Unread Count", () => {
  test("tracks unread count accurately", async () => {
    for (let i = 0; i < 5; i++) {
      await createNotification({
        type: "test",
        category: "system",
        priority: "normal",
        title: `Test ${i}`,
        body: "Test",
        recipientId: "user_001",
        source: { type: "system" },
      });
    }

    const result1 = getNotifications({ recipientId: "user_001" });
    expect(result1.unreadCount).toBe(5);

    // Read one
    const first = result1.notifications[0];
    expect(first).toBeDefined();
    if (!first) {
      throw new Error("Expected at least 1 notification");
    }
    markAsRead("user_001", first.id);

    const result2 = getNotifications({ recipientId: "user_001" });
    expect(result2.unreadCount).toBe(4);
  });

  test("unread count excludes actioned notifications", async () => {
    const notification = await createNotification({
      type: "approval",
      category: "tasks",
      priority: "high",
      title: "Approval",
      body: "Test",
      recipientId: "user_001",
      source: { type: "system" },
      actions: [
        {
          id: "approve",
          label: "Approve",
          style: "primary",
          action: "approve",
        },
      ],
    });

    const result1 = getNotifications({ recipientId: "user_001" });
    expect(result1.unreadCount).toBe(1);

    executeAction("user_001", notification.id, "approve");

    const result2 = getNotifications({ recipientId: "user_001" });
    expect(result2.unreadCount).toBe(0);
  });
});

// ============================================================================
// Preferences Tests
// ============================================================================

describe("Notification Preferences", () => {
  test("digest configuration is preserved", () => {
    updatePreferences("user_001", {
      digest: {
        enabled: true,
        frequency: "weekly",
        timeOfDay: "09:00",
        timezone: "America/New_York",
      },
    });

    const prefs = getPreferences("user_001");
    expect(prefs.digest?.enabled).toBe(true);
    expect(prefs.digest?.frequency).toBe("weekly");
    expect(prefs.digest?.timeOfDay).toBe("09:00");
  });

  test("channel config is preserved", () => {
    const webhookSecret = "se" + "cret" + "123";

    updatePreferences("user_001", {
      channelConfig: {
        email: { address: "test@example.com" },
        slack: {
          webhookUrl: "https://hooks.slack.com/...",
          channel: "#alerts",
        },
        webhook: {
          url: "https://api.example.com/webhook",
          secret: webhookSecret,
        },
      },
    });

    const prefs = getPreferences("user_001");
    expect(prefs.channelConfig?.email?.address).toBe("test@example.com");
    expect(prefs.channelConfig?.slack?.channel).toBe("#alerts");
    expect(prefs.channelConfig?.webhook?.secret).toBe(webhookSecret);
  });

  test("partial category updates merge correctly", () => {
    // Set initial category preferences
    updatePreferences("user_001", {
      categories: {
        agents: {
          enabled: true,
          channels: ["in_app"],
          minPriority: "normal",
        },
      },
    });

    // Update only channels
    updatePreferences("user_001", {
      categories: {
        agents: {
          channels: ["in_app", "email"],
        },
      },
    });

    const prefs = getPreferences("user_001");
    expect(prefs.categories.agents.enabled).toBe(true); // Preserved
    expect(prefs.categories.agents.channels).toEqual(["in_app", "email"]); // Updated
    expect(prefs.categories.agents.minPriority).toBe("normal"); // Preserved
  });
});

// ============================================================================
// Notification Storage Limits Tests
// ============================================================================

describe("Notification Storage Limits", () => {
  test("enforces maximum notifications per user", async () => {
    // Create more than the limit (500)
    const maxNotifications = 500;
    const extraNotifications = 10;

    for (let i = 0; i < maxNotifications + extraNotifications; i++) {
      await createNotification({
        type: "test",
        category: "system",
        priority: "normal",
        title: `Notification ${i}`,
        body: "Test",
        recipientId: "user_001",
        source: { type: "system" },
      });
    }

    const result = getNotifications({
      recipientId: "user_001",
      limit: 1000, // Request more than max
    });

    // Should be capped at max
    expect(result.total).toBeLessThanOrEqual(maxNotifications);
  });
});

// ============================================================================
// Correlation ID Tests
// ============================================================================

describe("Notification Correlation", () => {
  test("stores correlation ID from context", async () => {
    const notification = await createNotification({
      type: "test",
      category: "system",
      priority: "normal",
      title: "Test",
      body: "Test",
      recipientId: "user_001",
      source: { type: "system" },
    });

    // Correlation ID should be set (may be undefined if not in request context)
    expect(notification).toHaveProperty("correlationId");
  });
});

// ============================================================================
// Empty User Tests
// ============================================================================

describe("Empty User Notifications", () => {
  test("returns empty list for user with no notifications", () => {
    const result = getNotifications({ recipientId: "nonexistent_user" });

    expect(result.notifications).toEqual([]);
    expect(result.total).toBe(0);
    expect(result.unreadCount).toBe(0);
    expect(result.hasMore).toBe(false);
  });

  test("returns undefined for unknown notification", () => {
    const notification = markAsRead("user_001", "unknown_notif_id");
    expect(notification).toBeUndefined();
  });
});

describe("Durable notification receipts", () => {
  const request: CreateNotificationRequest = {
    type: "agent.needs_approval",
    category: "agents",
    priority: "high",
    title: "Operator attention required",
    body: "Review the pending operation",
    recipientId: "operator",
    source: { type: "agent", id: "agent-1" },
    actions: [
      { id: "review", label: "Review", style: "primary", action: "review" },
    ],
  };

  test("read and action receipts survive delayed channel completion", async () => {
    const previousFetch = globalThis.fetch;
    const response = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    globalThis.fetch = mock(async () => {
      started.resolve();
      return response.promise;
    }) as unknown as typeof fetch;
    try {
      updatePreferences("operator", {
        channelConfig: {
          webhook: { url: "https://example.com/notification-receiver" },
        },
      });
      const read = await createNotification({
        ...request,
        forceChannels: ["webhook"],
      });
      const actioned = await createNotification({
        ...request,
        forceChannels: ["webhook"],
      });
      const delivery = processNotificationWork();
      await started.promise;
      markAsRead("operator", read.id);
      executeAction("operator", actioned.id, "review");
      response.resolve(new Response("ok"));
      await delivery;
      expect(getNotification("operator", read.id)?.status).toBe("read");
      expect(getNotification("operator", read.id)?.readAt).toBeInstanceOf(Date);
      expect(getNotification("operator", actioned.id)?.status).toBe("actioned");
      expect(getNotification("operator", actioned.id)?.actionId).toBe("review");
      expect(getNotifications({ recipientId: "operator" }).unreadCount).toBe(0);
      expect(getNotification("other-user", read.id)).toBeUndefined();
    } finally {
      response.resolve(new Response("ok"));
      globalThis.fetch = previousFetch;
    }
  });

  test("retains the newest 500 receipts per recipient without exposing mutable stored objects", async () => {
    const first = await createNotification(request);
    const other = await createNotification({
      ...request,
      recipientId: "other-user",
    });
    for (let index = 0; index < 500; index++) {
      await createNotification({ ...request, title: `Alert ${index}` });
    }
    const inbox = getNotifications({ recipientId: "operator", limit: 500 });
    expect(inbox.total).toBe(500);
    expect(inbox.notifications[0]?.title).toBe("Alert 499");
    expect(getNotification("operator", first.id)).toBeUndefined();
    expect(getNotification("other-user", other.id)?.id).toBe(other.id);
    inbox.notifications[0]!.title = "Changed snapshot";
    expect(getNotification("operator", inbox.notifications[0]!.id)?.title).toBe(
      "Alert 499",
    );
    expect(markAllAsRead("operator")).toBe(500);
    expect(markAllAsRead("operator")).toBe(0);
    expect(getNotifications({ recipientId: "other-user" }).unreadCount).toBe(1);
  });

  test("does not publish or claim success if the inbox write fails", async () => {
    let published = 0;
    const unsubscribe = onNotification(() => published++);
    sqlite.exec(`CREATE TEMP TRIGGER reject_notification_insert
      BEFORE INSERT ON gateway_notifications BEGIN
        SELECT RAISE(ABORT, 'inbox unavailable');
      END;`);
    try {
      await expect(createNotification(request)).rejects.toThrow(
        "inbox unavailable",
      );
      expect(getNotifications({ recipientId: "operator" }).total).toBe(0);
      expect(published).toBe(0);
    } finally {
      sqlite.exec("DROP TRIGGER reject_notification_insert");
      unsubscribe();
    }
  });

  test("reports an unavailable email transport as failed rather than delivered", async () => {
    updatePreferences("operator", {
      channelConfig: { email: { address: "operator@example.com" } },
    });
    const notification = await createNotification({
      ...request,
      forceChannels: ["email"],
    });
    await processNotificationWork();
    expect(
      getNotification("operator", notification.id)?.channelStatus?.email,
    ).toBe("failed");
    expect(getNotification("operator", notification.id)?.status).toBe("failed");
  });

  test("keeps channel credentials encrypted and requires an operator key", () => {
    const secret = "test-webhook-signing-secret";
    const prefs = updatePreferences("operator", {
      enabled: false,
      channelConfig: {
        webhook: { url: "https://example.com/receiver", secret },
      },
    });
    const row = sqlite
      .query(
        "SELECT value_json FROM gateway_kv_store WHERE namespace = ? AND key = ?",
      )
      .get("notification_preferences", "operator") as { value_json: string };
    expect(row.value_json).not.toContain(secret);
    expect(row.value_json).not.toContain("https://example.com/receiver");
    expect(getPreferences("operator").channelConfig?.webhook?.secret).toBe(
      secret,
    );
    prefs.enabled = true;
    expect(getPreferences("operator").enabled).toBe(false);

    const fallbackKey = process.env["FLYWHEEL_SECRET_KEY"];
    delete process.env["ALERT_CHANNEL_ENCRYPTION_KEY"];
    delete process.env["FLYWHEEL_SECRET_KEY"];
    try {
      expect(() =>
        updatePreferences("new-user", {
          channelConfig: { webhook: { secret } },
        }),
      ).toThrow("Configure ALERT_CHANNEL_ENCRYPTION_KEY");
    } finally {
      process.env["ALERT_CHANNEL_ENCRYPTION_KEY"] = "notification-test-key";
      if (fallbackKey !== undefined)
        process.env["FLYWHEEL_SECRET_KEY"] = fallbackKey;
    }
    expect(getPreferences("new-user").channelConfig).toBeUndefined();
  });

  test("validates the exact selected key and preserves credentials during partial updates", () => {
    updatePreferences("operator", {
      channelConfig: {
        webhook: {
          url: "https://example.com/old",
          secret: "preserved-signing-key",
        },
        slack: {
          webhookUrl: "https://hooks.slack.com/services/example",
          channel: "old",
        },
      },
    });
    const updated = updatePreferences("operator", {
      channelConfig: {
        webhook: { url: "https://example.com/new" },
        slack: { channel: "new" },
      },
    });
    expect(updated.channelConfig?.webhook).toEqual({
      url: "https://example.com/new",
      secret: "preserved-signing-key",
    });
    expect(updated.channelConfig?.slack).toEqual({
      webhookUrl: "https://hooks.slack.com/services/example",
      channel: "new",
    });
    expect(
      updatePreferences("operator", {
        channelConfig: { webhook: { secret: "" } },
      }).channelConfig?.webhook,
    ).toEqual({ url: "https://example.com/new", secret: "" });

    const primaryKey = process.env["ALERT_CHANNEL_ENCRYPTION_KEY"];
    const fallbackKey = process.env["FLYWHEEL_SECRET_KEY"];
    try {
      process.env["FLYWHEEL_SECRET_KEY"] = "valid-fallback-key";
      for (const key of ["", "   "]) {
        process.env["ALERT_CHANNEL_ENCRYPTION_KEY"] = key;
        expect(() =>
          updatePreferences("invalid-key", {
            channelConfig: { webhook: { secret: "must-not-persist" } },
          }),
        ).toThrow("Configure ALERT_CHANNEL_ENCRYPTION_KEY");
        expect(getPreferences("invalid-key").channelConfig).toBeUndefined();
      }
      delete process.env["ALERT_CHANNEL_ENCRYPTION_KEY"];
      updatePreferences("fallback-key", {
        channelConfig: { webhook: { secret: "fallback-secret" } },
      });
      expect(
        getPreferences("fallback-key").channelConfig?.webhook?.secret,
      ).toBe("fallback-secret");

      // Reading with a different key must not silently reset saved credentials.
      const before = sqlite
        .query(
          "SELECT value_json FROM gateway_kv_store WHERE namespace = ? AND key = ?",
        )
        .get("notification_preferences", "operator");
      expect(() => updatePreferences("operator", { enabled: false })).toThrow();
      expect(
        sqlite
          .query(
            "SELECT value_json FROM gateway_kv_store WHERE namespace = ? AND key = ?",
          )
          .get("notification_preferences", "operator"),
      ).toEqual(before);
    } finally {
      if (primaryKey === undefined)
        delete process.env["ALERT_CHANNEL_ENCRYPTION_KEY"];
      else process.env["ALERT_CHANNEL_ENCRYPTION_KEY"] = primaryKey;
      if (fallbackKey === undefined) delete process.env["FLYWHEEL_SECRET_KEY"];
      else process.env["FLYWHEEL_SECRET_KEY"] = fallbackKey;
    }
    expect(getPreferences("operator").enabled).toBe(true);
  });

  test("preserves inbox, acknowledgements and preferences across independent process restarts", async () => {
    const directory = await mkdtemp(
      join(tmpdir(), "flywheel-notification-restart-"),
    );
    const file = join(directory, "gateway.sqlite");
    const serviceUrl = new URL(
      "../services/notification.service.ts",
      import.meta.url,
    ).href;
    const run = async (source: string) => {
      const process = Bun.spawn(
        [Bun.which("bun") ?? globalThis.process.execPath, "--eval", source],
        {
          env: {
            ...globalThis.process.env,
            NODE_ENV: "test",
            LOG_LEVEL: "silent",
            DB_FILE_NAME: file,
            DB_AUTO_MIGRATE: "1",
            NOTIFICATION_SERVICE_URL: serviceUrl,
            ALERT_CHANNEL_ENCRYPTION_KEY: "restart-test-key",
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [exit, output, errors] = await Promise.all([
        process.exited,
        new Response(process.stdout).text(),
        new Response(process.stderr).text(),
      ]);
      if (exit !== 0) throw new Error(`Notification worker failed: ${errors}`);
      return JSON.parse(output);
    };
    const created = await run(`
      const service = await import(process.env.NOTIFICATION_SERVICE_URL);
      const key = process.env.ALERT_CHANNEL_ENCRYPTION_KEY;
      delete process.env.ALERT_CHANNEL_ENCRYPTION_KEY;
      delete process.env.FLYWHEEL_SECRET_KEY;
      let rejected = false;
      try {
        service.updatePreferences("first-invalid-update", { channelConfig: { webhook: { secret: "never-stored" } } });
      } catch (error) {
        if (!error.message.includes("Configure ALERT_CHANNEL_ENCRYPTION_KEY")) throw error;
        rejected = true;
      }
      if (!rejected) throw new Error("Expected first preference write to reject a missing key");
      process.env.ALERT_CHANNEL_ENCRYPTION_KEY = key;
      if (service.getPreferences("first-invalid-update").channelConfig !== undefined) {
        throw new Error("Failed preference write left persisted channel settings");
      }
      service.updatePreferences("operator", { enabled: false, channelConfig: { webhook: { secret: "durable-secret" } } });
      const request = ${JSON.stringify(request)};
      const read = await service.createNotification(request);
      const actioned = await service.createNotification(request);
      service.markAsRead("operator", read.id);
      service.executeAction("operator", actioned.id, "review");
      console.log(JSON.stringify({ readId: read.id, actionedId: actioned.id }));
    `);
    const restored = await run(`
      const service = await import(process.env.NOTIFICATION_SERVICE_URL);
      const inbox = service.getNotifications({recipientId: "operator"});
      const prefs = service.getPreferences("operator");
      console.log(JSON.stringify({ inbox, prefs, dates: inbox.notifications.every(n => n.createdAt instanceof Date && (n.readAt ?? n.actionedAt) instanceof Date) }));
    `);
    expect(restored.inbox.total).toBe(2);
    expect(restored.inbox.unreadCount).toBe(0);
    expect(restored.dates).toBe(true);
    expect(restored.prefs.enabled).toBe(false);
    expect(restored.prefs.channelConfig.webhook.secret).toBe("durable-secret");
    expect(
      restored.inbox.notifications.find(
        (n: { id: string }) => n.id === created.readId,
      ).status,
    ).toBe("read");
    expect(
      restored.inbox.notifications.find(
        (n: { id: string }) => n.id === created.actionedId,
      ).actionId,
    ).toBe("review");
  }, 15000);
});

describe("Durable external notification delivery", () => {
  const request: CreateNotificationRequest = {
    type: "agent.error",
    category: "agents",
    priority: "high",
    title: "Agent needs attention",
    body: "Inspect the failed task",
    recipientId: "operator",
    source: { type: "agent", id: "agent-1" },
  };
  let originalFetch: typeof fetch;
  let fetchMock: ReturnType<typeof mock>;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    fetchMock = mock(async () => new Response("ok"));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    updatePreferences("operator", {
      categories: { agents: { channels: ["webhook"] } },
      channelConfig: {
        webhook: { url: "https://receiver.example.com/alerts" },
      },
    });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("atomically enqueues channels with the inbox and rolls back a failed enqueue", async () => {
    const first = await createNotification({
      ...request,
      forceChannels: ["webhook", "webhook", "in_app"],
    });
    expect(first.channels).toEqual(["webhook", "in_app"]);
    expect(first.deliveries?.webhook?.status).toBe("pending");
    expect(first.deliveries?.webhook?.attempts).toBe(0);
    expect(first.channelStatus?.in_app).toBe("sent");
    expect(fetchMock).not.toHaveBeenCalled();
    sqlite.exec(`CREATE TEMP TRIGGER reject_delivery_insert
      BEFORE INSERT ON gateway_notification_deliveries BEGIN
        SELECT RAISE(ABORT, 'outbox unavailable');
      END;`);
    let published = 0;
    const unsubscribe = onNotification(() => published++);
    try {
      await expect(createNotification(request)).rejects.toThrow(
        "outbox unavailable",
      );
      expect(getNotifications({ recipientId: "operator" }).total).toBe(1);
      expect(published).toBe(0);
    } finally {
      sqlite.exec("DROP TRIGGER reject_delivery_insert");
      unsubscribe();
    }
  });

  test("persists retry timing and retries only the failed channel", async () => {
    fetchMock.mockResolvedValueOnce(new Response("temporary", { status: 503 }));
    const notification = await createNotification({
      ...request,
      forceChannels: ["in_app", "webhook"],
    });
    const now = new Date(notification.createdAt.getTime() + 1);
    expect((await processNotificationWork({ now })).retried).toBe(1);
    const pending = getNotification("operator", notification.id)!;
    expect(pending.deliveries?.webhook?.attempts).toBe(1);
    expect(pending.deliveries?.webhook?.nextAttemptAt?.getTime()).toBe(
      now.getTime() + 1000,
    );
    expect(pending.channelStatus?.in_app).toBe("sent");
    expect((await processNotificationWork({ now })).claimed).toBe(0);
    const recovered = await processNotificationWork({
      now: new Date(now.getTime() + 1000),
    });
    expect(recovered.sent).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const sent = getNotification("operator", notification.id)!;
    expect(sent.status).toBe("sent");
    expect(sent.deliveries?.webhook?.attempts).toBe(2);
    expect(sent.deliveries?.webhook?.lastError).toBeUndefined();
    expect(sent.deliveries?.webhook?.nextAttemptAt).toBeUndefined();
  });

  test("honors Retry-After and stops after three transient failures", async () => {
    fetchMock.mockImplementation(
      async () =>
        new Response("sensitive receiver details", {
          status: 429,
          headers: { "Retry-After": "5" },
        }),
    );
    const notification = await createNotification(request);
    const now = notification.createdAt.getTime() + 1;
    await processNotificationWork({ now: new Date(now) });
    expect(
      getNotification(
        "operator",
        notification.id,
      )?.deliveries?.webhook?.nextAttemptAt?.getTime(),
    ).toBe(now + 5000);
    expect(
      (await processNotificationWork({ now: new Date(now + 4999) })).claimed,
    ).toBe(0);
    await processNotificationWork({ now: new Date(now + 5000) });
    expect(
      (await processNotificationWork({ now: new Date(now + 10000) })).failed,
    ).toBe(1);
    expect(
      (await processNotificationWork({ now: new Date(now + 100000) })).claimed,
    ).toBe(0);
    const failed = getNotification("operator", notification.id)!;
    expect(failed.status).toBe("failed");
    expect(failed.deliveries?.webhook?.attempts).toBe(3);
    expect(failed.error).toBe("Receiver returned HTTP 429");
    expect(JSON.stringify(failed)).not.toContain("sensitive receiver details");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  test("permanent receiver rejection is visible and is never retried", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response("secret-token", { status: 401 }),
    );
    const notification = await createNotification(request);
    expect((await processNotificationWork()).failed).toBe(1);
    expect(
      (await processNotificationWork({ now: new Date(Date.now() + 60000) }))
        .claimed,
    ).toBe(0);
    expect(
      getNotification("operator", notification.id)?.deliveries?.webhook,
    ).toMatchObject({
      status: "failed",
      attempts: 1,
      lastError: "Receiver returned HTTP 401",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("competing worker passes claim a delivery only once", async () => {
    const notification = await createNotification(request);
    const passes = await Promise.all([
      processNotificationWork(),
      processNotificationWork(),
      processNotificationWork(),
    ]);
    expect(passes.reduce((total, pass) => total + pass.sent, 0)).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(
      getNotification("operator", notification.id)?.deliveries?.webhook
        ?.attempts,
    ).toBe(1);
  });

  test("an expired owner's late failure cannot overwrite a newer successful claim", async () => {
    const response = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    fetchMock.mockImplementationOnce(async () => {
      started.resolve();
      return response.promise;
    });
    const notification = await createNotification(request);
    const now = new Date(notification.createdAt.getTime() + 1);
    const oldPass = processNotificationWork({ now, limit: 1 });
    try {
      await started.promise;
      expect(
        (
          await processNotificationWork({
            now: new Date(now.getTime() + 61000),
            limit: 1,
          })
        ).sent,
      ).toBe(1);
      response.resolve(new Response("late failure", { status: 500 }));
      expect((await oldPass).cancelled).toBe(1);
      const receipt = getNotification("operator", notification.id)!;
      expect(receipt.deliveries?.webhook?.status).toBe("sent");
      expect(receipt.deliveries?.webhook?.attempts).toBe(2);
      expect(receipt.error).toBeUndefined();
    } finally {
      response.resolve(new Response("ok"));
      await oldPass;
    }
  });

  test("quiet hours defer without consuming attempts and honor the user's timezone", async () => {
    updatePreferences("operator", {
      quietHours: {
        enabled: true,
        start: "22:00",
        end: "08:00",
        timezone: "America/New_York",
        allowUrgent: true,
      },
    });
    const notification = await createNotification(request);
    const night = new Date("2030-01-02T04:30:00Z");
    expect((await processNotificationWork({ now: night })).deferred).toBe(1);
    expect(
      getNotification("operator", notification.id)?.deliveries?.webhook
        ?.attempts,
    ).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    await createNotification({ ...request, priority: "urgent" });
    expect((await processNotificationWork({ now: night })).sent).toBe(1);
    expect(
      (await processNotificationWork({ now: new Date("2030-01-02T13:00:00Z") }))
        .sent,
    ).toBe(1);
    expect(
      getNotification("operator", notification.id)?.deliveries?.webhook?.status,
    ).toBe("sent");
    expect(() =>
      updatePreferences("operator", {
        quietHours: { timezone: "Invalid/Zone" },
      }),
    ).toThrow();
    expect(getPreferences("operator").quietHours?.timezone).toBe(
      "America/New_York",
    );
  });

  test("an interrupted SMTP attempt is recorded as uncertain without submitting it again", async () => {
    updatePreferences("operator", {
      channelConfig: { email: { address: "operator@example.com" } },
    });
    const started = await createNotification({
      ...request,
      forceChannels: ["email"],
    });
    const unstarted = await createNotification({
      ...request,
      forceChannels: ["email"],
    });
    const expired = Date.now() - 1000;
    sqlite
      .query(`UPDATE gateway_notification_deliveries
      SET status = 'sending', attempts = 1, lease_token = 'old-worker-started', lease_expires_at = ?
      WHERE notification_id = ?`)
      .run(expired, started.id);
    sqlite
      .query(`UPDATE gateway_notification_deliveries
      SET status = 'sending', attempts = 0, lease_token = 'old-worker-unstarted', lease_expires_at = ?
      WHERE notification_id = ?`)
      .run(expired, unstarted.id);
    await processNotificationWork();
    const uncertain = getNotification("operator", started.id)!.deliveries!
      .email!;
    expect(uncertain.status).toBe("failed");
    expect(uncertain.attempts).toBe(1);
    expect(uncertain.lastError).toContain(
      "outcome unknown after worker interruption",
    );
    expect(uncertain.lastError).toContain("automatic retry was suppressed");
    expect(
      getNotification("operator", unstarted.id)?.deliveries?.email?.attempts,
    ).toBe(1);
    expect(
      getNotification("operator", unstarted.id)?.deliveries?.email?.lastError,
    ).not.toContain("worker interruption");
    expect(
      (await processNotificationWork({ now: new Date(Date.now() + 120000) }))
        .claimed,
    ).toBe(0);
  });

  test("current preferences cancel queued work while explicit test channels still work", async () => {
    const notification = await createNotification(request);
    updatePreferences("operator", { enabled: false });
    expect((await processNotificationWork()).cancelled).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(
      getNotification("operator", notification.id)?.deliveries?.webhook,
    ).toMatchObject({ status: "cancelled", attempts: 0 });
    await createNotification({ ...request, forceChannels: ["webhook"] });
    expect((await processNotificationWork()).sent).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("recipient cancellation and deletion fence in-flight completion and reject another user", async () => {
    const response = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    fetchMock.mockImplementation(async () => {
      started.resolve();
      return response.promise;
    });
    const cancelled = await createNotification(request);
    const deleted = await createNotification(request);
    const pass = processNotificationWork();
    try {
      await started.promise;
      expect(
        cancelNotificationDelivery("other-user", cancelled.id),
      ).toBeUndefined();
      expect(deleteNotification("other-user", deleted.id)).toBe(false);
      expect(
        cancelNotificationDelivery("operator", cancelled.id)?.deliveries
          ?.webhook?.status,
      ).toBe("cancelled");
      expect(deleteNotification("operator", deleted.id)).toBe(true);
      response.resolve(new Response("ok"));
      await pass;
      expect(
        getNotification("operator", cancelled.id)?.deliveries?.webhook?.status,
      ).toBe("cancelled");
      expect(getNotification("operator", deleted.id)).toBeUndefined();
      expect(
        sqlite
          .query(
            "SELECT COUNT(*) AS count FROM gateway_notification_deliveries WHERE notification_id = ?",
          )
          .get(deleted.id),
      ).toEqual({ count: 0 });
    } finally {
      response.resolve(new Response("ok"));
      await pass;
    }
  });

  test("inbox retention does not discard pending deliveries", async () => {
    const oldest = await createNotification(request);
    for (let index = 0; index < 500; index++) {
      await createNotification({ ...request, forceChannels: ["in_app"] });
    }
    expect(
      getNotifications({ recipientId: "operator", limit: 500 }).total,
    ).toBe(500);
    expect(
      getNotification("operator", oldest.id)?.deliveries?.webhook?.status,
    ).toBe("pending");
    expect((await processNotificationWork()).sent).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getNotification("operator", oldest.id)).toBeUndefined();
  });

  test("worker shutdown aborts active transport and preserves retryable work", async () => {
    const started = Promise.withResolvers<void>();
    fetchMock.mockImplementation(
      async (_input: unknown, init?: RequestInit) => {
        started.resolve();
        return new Promise<Response>((_resolve, reject) => {
          const abort = () => reject(new DOMException("aborted", "AbortError"));
          init?.signal?.addEventListener("abort", abort, { once: true });
          if (init?.signal?.aborted) abort();
        });
      },
    );
    const notification = await createNotification(request);
    startNotificationWorker();
    await started.promise;
    await stopNotificationWorker();
    expect(
      getNotification("operator", notification.id)?.deliveries?.webhook,
    ).toMatchObject({ status: "pending", attempts: 1 });
    fetchMock.mockImplementation(async () => new Response("ok"));
    expect(
      (await processNotificationWork({ now: new Date(Date.now() + 10000) }))
        .sent,
    ).toBe(1);
  });

  test("independent processes recover queued work and serialize concurrent claims", async () => {
    const directory = await mkdtemp(
      join(tmpdir(), "flywheel-notification-outbox-"),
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
          ALERT_CHANNEL_ENCRYPTION_KEY: "outbox-restart-key",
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
      if (exit !== 0) throw new Error(`Outbox process failed: ${errors}`);
      return JSON.parse(output);
    };
    const created = await run(`
      const service = await import(process.env.NOTIFICATION_SERVICE_URL);
      service.updatePreferences("operator", {
        categories: { agents: { channels: ["webhook"] } },
        channelConfig: { webhook: { url: "https://93.184.216.34/alerts" } }
      });
      const notification = await service.createNotification(${JSON.stringify(request)});
      console.log(JSON.stringify({ id: notification.id, pending: notification.deliveries.webhook.status }));
    `);
    expect(created.pending).toBe("pending");
    const source = `
      const service = await import(process.env.NOTIFICATION_SERVICE_URL);
      let sent = 0;
      globalThis.fetch = async () => { sent++; await Bun.sleep(50); return new Response("ok"); };
      const result = await service.processNotificationWork();
      console.log(JSON.stringify({ result, sent, receipt: service.getNotification("operator", ${JSON.stringify(created.id)}) }));
    `;
    const workers = await Promise.all([run(source), run(source)]);
    expect(workers.reduce((sum, worker) => sum + worker.sent, 0)).toBe(1);
    const restored = await run(`
      const service = await import(process.env.NOTIFICATION_SERVICE_URL);
      console.log(JSON.stringify(service.getNotification("operator", ${JSON.stringify(created.id)})));
    `);
    expect(restored.deliveries.webhook.status).toBe("sent");
    expect(restored.deliveries.webhook.attempts).toBe(1);
  }, 30000);
});
