/**
 * Notification Routes Tests
 *
 * Tests for the notification system REST API endpoints and service.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { Hono } from "hono";
import { authMiddleware } from "../middleware/auth";
import { notifications } from "../routes/notifications";
import {
  clearNotifications,
  clearPreferences,
  createNotification,
  getNotification,
  getPreferences,
  markAsRead,
  processNotificationWork,
  updatePreferences,
} from "../services/notification.service";

// ============================================================================
// Test Setup
// ============================================================================

const app = new Hono();
app.route("/notifications", notifications);

beforeEach(() => {
  clearNotifications();
  clearPreferences();
});

afterEach(() => {
  clearNotifications();
  clearPreferences();
});

// ============================================================================
// Service Tests
// ============================================================================

describe("Notification Service", () => {
  describe("createNotification", () => {
    test("creates notification with all required fields", async () => {
      const notification = await createNotification({
        type: "agent.completed",
        category: "agents",
        priority: "normal",
        title: "Agent Completed",
        body: "Your agent session has completed successfully.",
        recipientId: "user_123",
        source: { type: "agent", id: "agent_456", name: "test-agent" },
      });

      expect(notification.id).toMatch(/^notif_\d+_[a-z0-9]+$/);
      expect(notification.type).toBe("agent.completed");
      expect(notification.category).toBe("agents");
      expect(notification.priority).toBe("normal");
      expect(notification.title).toBe("Agent Completed");
      expect(notification.body).toBe(
        "Your agent session has completed successfully.",
      );
      expect(notification.recipientId).toBe("user_123");
      expect(notification.source.type).toBe("agent");
      expect(notification.channels).toContain("in_app");
      expect(notification.createdAt).toBeInstanceOf(Date);
    });

    test("creates notification with actions", async () => {
      const notification = await createNotification({
        type: "approval.required",
        category: "tasks",
        priority: "high",
        title: "Approval Required",
        body: "An action requires your approval.",
        recipientId: "user_123",
        source: { type: "system" },
        actions: [
          {
            id: "approve",
            label: "Approve",
            style: "primary",
            action: "approve",
          },
          { id: "reject", label: "Reject", style: "danger", action: "reject" },
        ],
      });

      expect(notification.actions).toHaveLength(2);
      expect(notification.actions?.[0]?.id).toBe("approve");
      expect(notification.actions?.[1]?.id).toBe("reject");
    });

    test("creates notification with forced channels", async () => {
      const notification = await createNotification({
        type: "urgent",
        category: "security",
        priority: "urgent",
        title: "Security Alert",
        body: "Suspicious activity detected.",
        recipientId: "user_123",
        source: { type: "system" },
        forceChannels: ["in_app", "email"],
      });

      expect(notification.channels).toEqual(["in_app", "email"]);
    });
  });

  describe("getPreferences", () => {
    test("returns default preferences for new user", () => {
      const prefs = getPreferences("new_user");

      expect(prefs.userId).toBe("new_user");
      expect(prefs.enabled).toBe(true);
      expect(prefs.defaultChannels).toEqual(["in_app"]);
      expect(prefs.categories.agents.enabled).toBe(true);
      expect(prefs.categories.agents.channels).toEqual(["in_app"]);
    });
  });

  describe("updatePreferences", () => {
    test("updates notification preferences", () => {
      const prefs = updatePreferences("user_123", {
        enabled: false,
        defaultChannels: ["in_app", "email"],
      });

      expect(prefs.enabled).toBe(false);
      expect(prefs.defaultChannels).toEqual(["in_app", "email"]);
    });

    test("updates quiet hours", () => {
      const prefs = updatePreferences("user_123", {
        quietHours: {
          enabled: true,
          start: "22:00",
          end: "08:00",
          allowUrgent: true,
        },
      });

      expect(prefs.quietHours?.enabled).toBe(true);
      expect(prefs.quietHours?.start).toBe("22:00");
      expect(prefs.quietHours?.end).toBe("08:00");
      expect(prefs.quietHours?.allowUrgent).toBe(true);
    });

    test("updates category preferences", () => {
      const prefs = updatePreferences("user_123", {
        categories: {
          costs: {
            enabled: true,
            channels: ["in_app", "email", "slack"],
            minPriority: "low",
          },
        },
      });

      expect(prefs.categories.costs.channels).toEqual([
        "in_app",
        "email",
        "slack",
      ]);
      expect(prefs.categories.costs.minPriority).toBe("low");
    });
  });
});

// ============================================================================
// Route Tests
// ============================================================================

describe("Notification Routes", () => {
  test("discovers the local default recipient through preferences without changing list admission", async () => {
    const response = await app.request("/notifications/preferences");
    expect(response.status).toBe(200);
    expect((await response.json()).data.userId).toBe("default");
    expect((await app.request("/notifications")).status).toBe(400);
  });

  describe("GET /notifications", () => {
    test("returns notifications for user", async () => {
      // Create some notifications first
      await createNotification({
        type: "test",
        category: "agents",
        priority: "normal",
        title: "Test 1",
        body: "Body 1",
        recipientId: "user_123",
        source: { type: "system" },
      });
      await createNotification({
        type: "test",
        category: "tasks",
        priority: "high",
        title: "Test 2",
        body: "Body 2",
        recipientId: "user_123",
        source: { type: "system" },
      });

      const res = await app.request("/notifications?recipient_id=user_123");

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(2);
      expect(body.total).toBe(2);
      expect(body.unreadCount).toBe(2);
      expect(body.hasMore).toBe(false);
    });

    test("requires recipient_id", async () => {
      const res = await app.request("/notifications");

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error.code).toBe("INVALID_REQUEST");
    });

    test("filters by category", async () => {
      await createNotification({
        type: "test",
        category: "agents",
        priority: "normal",
        title: "Agent",
        body: "Body",
        recipientId: "user_123",
        source: { type: "system" },
      });
      await createNotification({
        type: "test",
        category: "tasks",
        priority: "normal",
        title: "Task",
        body: "Body",
        recipientId: "user_123",
        source: { type: "system" },
      });

      const res = await app.request(
        "/notifications?recipient_id=user_123&category=agents",
      );

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].category).toBe("agents");
    });
  });

  describe("GET /notifications/:id", () => {
    test("returns notification by id", async () => {
      const notification = await createNotification({
        type: "test",
        category: "agents",
        priority: "normal",
        title: "Test",
        body: "Body",
        recipientId: "user_123",
        source: { type: "system" },
      });

      const res = await app.request(
        `/notifications/${notification.id}?recipient_id=user_123`,
      );

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.id).toBe(notification.id);
      expect(body.data.title).toBe("Test");
    });

    test("returns 404 for unknown notification", async () => {
      const res = await app.request(
        "/notifications/notif_unknown?recipient_id=user_123",
      );

      expect(res.status).toBe(404);
    });
  });

  describe("POST /notifications/:id/read", () => {
    test("marks notification as read", async () => {
      const notification = await createNotification({
        type: "test",
        category: "agents",
        priority: "normal",
        title: "Test",
        body: "Body",
        recipientId: "user_123",
        source: { type: "system" },
      });

      const res = await app.request(
        `/notifications/${notification.id}/read?recipient_id=user_123`,
        { method: "POST" },
      );

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.status).toBe("read");
      expect(body.data.readAt).toBeDefined();
    });
  });

  describe("POST /notifications/read-all", () => {
    test("marks all notifications as read", async () => {
      await createNotification({
        type: "test",
        category: "agents",
        priority: "normal",
        title: "Test 1",
        body: "Body",
        recipientId: "user_123",
        source: { type: "system" },
      });
      await createNotification({
        type: "test",
        category: "agents",
        priority: "normal",
        title: "Test 2",
        body: "Body",
        recipientId: "user_123",
        source: { type: "system" },
      });

      const res = await app.request(
        "/notifications/read-all?recipient_id=user_123",
        {
          method: "POST",
        },
      );

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.markedCount).toBe(2);
    });
  });

  describe("POST /notifications/:id/action", () => {
    test("executes action on notification", async () => {
      const notification = await createNotification({
        type: "approval",
        category: "tasks",
        priority: "high",
        title: "Approval",
        body: "Needs approval",
        recipientId: "user_123",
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

      const res = await app.request(
        `/notifications/${notification.id}/action?recipient_id=user_123`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ actionId: "approve" }),
        },
      );

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.notification.status).toBe("actioned");
      expect(body.data.executedAction.id).toBe("approve");
    });
  });

  describe("GET /notifications/preferences", () => {
    test("returns user preferences", async () => {
      const res = await app.request(
        "/notifications/preferences?user_id=user_123",
      );

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.userId).toBe("user_123");
      expect(body.data.enabled).toBe(true);
    });
  });

  describe("PUT /notifications/preferences", () => {
    test("saves the weekly digest day and rejects days outside the calendar", async () => {
      const put = (dayOfWeek: number) =>
        app.request("/notifications/preferences?user_id=user_123", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            digest: {
              enabled: true,
              frequency: "weekly",
              dayOfWeek,
              timeOfDay: "09:30",
              timezone: "America/New_York",
            },
          }),
        });
      const response = await put(0);
      expect(response.status).toBe(200);
      expect((await response.json()).data.digest).toMatchObject({
        frequency: "weekly",
        dayOfWeek: 0,
        timeOfDay: "09:30",
        timezone: "America/New_York",
      });
      for (const invalidDay of [-1, 7, 1.5]) {
        expect((await put(invalidDay)).status).toBe(400);
      }
      expect(getPreferences("user_123").digest?.dayOfWeek).toBe(0);
    });

    test("updates one category without requiring or resetting the other categories", async () => {
      const original = getPreferences("user_123");
      const response = await app.request(
        "/notifications/preferences?user_id=user_123",
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            categories: { system: { channels: ["webhook"] } },
          }),
        },
      );
      expect(response.status).toBe(200);
      const updated = (await response.json()).data;
      expect(updated.categories.system.channels).toEqual(["webhook"]);
      expect(updated.categories.agents).toEqual(original.categories.agents);
      expect(updated.categories.system.minPriority).toBe(
        original.categories.system.minPriority,
      );
    });

    for (const setting of ["quietHours", "digest"] as const) {
      test(`rejects invalid ${setting} timezone before persisting preferences`, async () => {
        const response = await app.request(
          "/notifications/preferences?user_id=user_123",
          {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              [setting]: { timezone: "Mars/Olympus_Mons" },
            }),
          },
        );
        expect(response.status).toBe(400);
        expect(getPreferences("user_123")[setting]?.timezone).not.toBe(
          "Mars/Olympus_Mons",
        );
      });
    }

    test("updates user preferences", async () => {
      const res = await app.request(
        "/notifications/preferences?user_id=user_123",
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            enabled: false,
            quietHours: {
              enabled: true,
              start: "23:00",
              end: "07:00",
            },
          }),
        },
      );

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.enabled).toBe(false);
      expect(body.data.quietHours.enabled).toBe(true);
      expect(body.data.quietHours.start).toBe("23:00");
    });

    test("validates time format", async () => {
      const res = await app.request(
        "/notifications/preferences?user_id=user_123",
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            quietHours: {
              start: "invalid",
            },
          }),
        },
      );

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error.code).toBe("VALIDATION_FAILED");
    });
  });

  describe("POST /notifications/test", () => {
    test("sends test notification", async () => {
      const res = await app.request(
        "/notifications/test?recipient_id=user_123",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        },
      );

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.data.type).toBe("test");
      expect(body.data.title).toBe("Test Notification");
    });
  });

  describe("POST /notifications", () => {
    test("creates notification via API", async () => {
      const res = await app.request("/notifications", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: "custom",
          category: "system",
          priority: "normal",
          title: "Custom Notification",
          body: "This is a custom notification created via API.",
          recipientId: "user_123",
          source: { type: "system", name: "api" },
        }),
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.data.title).toBe("Custom Notification");
      expect(body.data.recipientId).toBe("user_123");
    });

    test("validates request body", async () => {
      const res = await app.request("/notifications", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: "test",
          // Missing required fields
        }),
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error.code).toBe("VALIDATION_FAILED");
    });
  });
});

describe("Notification delivery HTTP ownership", () => {
  const secret = "notification-route-scope-secret";
  const authenticatedApp = new Hono()
    .use("*", authMiddleware())
    .route("/notifications", notifications);
  let previousJwt: string | undefined;
  let previousAdminKey: string | undefined;
  let previousEncryptionKey: string | undefined;

  beforeEach(() => {
    previousJwt = process.env["JWT_SECRET"];
    previousAdminKey = process.env["GATEWAY_ADMIN_KEY"];
    previousEncryptionKey = process.env["ALERT_CHANNEL_ENCRYPTION_KEY"];
    process.env["JWT_SECRET"] = secret;
    delete process.env["GATEWAY_ADMIN_KEY"];
    process.env["ALERT_CHANNEL_ENCRYPTION_KEY"] =
      "notification-route-test-encryption-key";
  });

  afterEach(() => {
    if (previousJwt === undefined) delete process.env["JWT_SECRET"];
    else process.env["JWT_SECRET"] = previousJwt;
    if (previousAdminKey === undefined) delete process.env["GATEWAY_ADMIN_KEY"];
    else process.env["GATEWAY_ADMIN_KEY"] = previousAdminKey;
    if (previousEncryptionKey === undefined)
      delete process.env["ALERT_CHANNEL_ENCRYPTION_KEY"];
    else process.env["ALERT_CHANNEL_ENCRYPTION_KEY"] = previousEncryptionKey;
  });

  function headers(userId: string, isAdmin = false) {
    const header = Buffer.from(
      JSON.stringify({ alg: "HS256", typ: "JWT" }),
    ).toString("base64url");
    const payload = Buffer.from(
      JSON.stringify({
        sub: userId,
        isAdmin,
        exp: Math.floor(Date.now() / 1000) + 60,
      }),
    ).toString("base64url");
    const signature = createHmac("sha256", secret)
      .update(`${header}.${payload}`)
      .digest("base64url");
    return {
      Authorization: `Bearer ${header}.${payload}.${signature}`,
      "Content-Type": "application/json",
    };
  }

  const request = {
    type: "delivery.scope-test",
    category: "system" as const,
    priority: "normal" as const,
    title: "Scoped notification",
    body: "This queued delivery belongs to its recipient.",
    recipientId: "recipient-owner",
    source: { type: "system" as const },
    forceChannels: ["webhook" as const],
  };

  test("discovers the verified user while retaining explicit recipient authorization", async () => {
    const response = await authenticatedApp.request(
      "/notifications/preferences",
      {
        headers: headers("recipient-owner"),
      },
    );
    expect(response.status).toBe(200);
    expect((await response.json()).data.userId).toBe("recipient-owner");

    expect(
      (
        await authenticatedApp.request(
          "/notifications/preferences?user_id=default",
          {
            headers: headers("recipient-owner"),
          },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await authenticatedApp.request(
          "/notifications/preferences?user_id=someone-else",
          {
            headers: headers("recipient-owner"),
          },
        )
      ).status,
    ).toBe(403);

    const explicit = await authenticatedApp.request(
      "/notifications/preferences?user_id=recipient-owner",
      {
        headers: headers("operator", true),
      },
    );
    expect(explicit.status).toBe(200);
    expect((await explicit.json()).data.userId).toBe("recipient-owner");
    const operator = await authenticatedApp.request(
      "/notifications/preferences",
      {
        headers: headers("operator", true),
      },
    );
    expect((await operator.json()).data.userId).toBe("operator");
  });

  test("admin keys can discover the local inbox but subjectless user tokens cannot", async () => {
    process.env["GATEWAY_ADMIN_KEY"] = "notification-route-admin-key";
    const response = await authenticatedApp.request(
      "/notifications/preferences",
      {
        headers: { Authorization: "Bearer notification-route-admin-key" },
      },
    );
    expect(response.status).toBe(200);
    expect((await response.json()).data.userId).toBe("default");
    expect(
      (
        await authenticatedApp.request("/notifications/preferences", {
          headers: headers(""),
        })
      ).status,
    ).toBe(403);
    expect((await app.request("/notifications/preferences")).status).toBe(401);
    expect(
      (await authenticatedApp.request("/notifications/preferences")).status,
    ).toBe(401);
  });

  for (const action of ["cancel", "delete"] as const) {
    test(`only the recipient or an operator can ${action} queued delivery`, async () => {
      updatePreferences(request.recipientId, {
        categories: { system: { channels: ["webhook"] } },
        channelConfig: {
          webhook: { url: "https://example.com/notifications" },
        },
      });
      const notification = await createNotification(request);
      markAsRead(request.recipientId, notification.id);
      const path = `/notifications/${notification.id}${action === "cancel" ? "/cancel" : ""}`;
      const method = action === "cancel" ? "POST" : "DELETE";

      expect(
        (
          await authenticatedApp.request(
            `${path}?recipient_id=${request.recipientId}`,
            { method, headers: headers("someone-else") },
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await authenticatedApp.request(path, {
            method,
            headers: headers("someone-else"),
          })
        ).status,
      ).toBe(404);
      expect(
        getNotification(request.recipientId, notification.id)?.deliveries
          ?.webhook?.status,
      ).toBe("pending");

      const response = await authenticatedApp.request(path, {
        method,
        headers: headers(request.recipientId),
      });
      expect(response.status).toBe(action === "cancel" ? 200 : 204);
      if (action === "cancel") {
        const receipt = (await response.json()).data;
        expect(receipt.status).toBe("read");
        expect(receipt.deliveries.webhook.status).toBe("cancelled");
        expect(receipt.deliveries.webhook.attempts).toBe(0);
      } else {
        expect(
          getNotification(request.recipientId, notification.id),
        ).toBeUndefined();
      }
      expect((await processNotificationWork()).claimed).toBe(0);

      const operatorTarget = await createNotification(request);
      const operatorPath = `/notifications/${operatorTarget.id}${action === "cancel" ? "/cancel" : ""}?recipient_id=${request.recipientId}`;
      expect(
        (
          await authenticatedApp.request(operatorPath, {
            method,
            headers: headers("operator", true),
          })
        ).status,
      ).toBe(action === "cancel" ? 200 : 204);
    });
  }

  test("requires an operator to create arbitrary recipient notifications", async () => {
    const forged = await authenticatedApp.request("/notifications", {
      method: "POST",
      headers: headers("someone-else"),
      body: JSON.stringify(request),
    });
    expect(forged.status).toBe(403);
    const operator = await authenticatedApp.request("/notifications", {
      method: "POST",
      headers: headers("operator", true),
      body: JSON.stringify(request),
    });
    expect(operator.status).toBe(201);
  });

  test("fails closed when a configured router lacks verified authentication context", async () => {
    expect(
      (
        await app.request("/notifications?recipient_id=recipient-owner", {
          headers: headers("recipient-owner"),
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await authenticatedApp.request(
          "/notifications?recipient_id=recipient-owner",
        )
      ).status,
    ).toBe(401);
  });
});
