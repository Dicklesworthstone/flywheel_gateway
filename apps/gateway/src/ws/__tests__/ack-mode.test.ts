/**
 * Integration tests for WebSocket Ack Mode.
 *
 * Tests the acknowledgment workflow for critical topic channels:
 * - workspace:conflicts
 * - workspace:reservations
 * - user:notifications
 *
 * These channels require explicit acknowledgment and will replay
 * unacknowledged messages on reconnection.
 */

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { WEBSOCKET_DELIVERY_FAILURE_TYPE } from "../../models/notification";
import {
  getConfig,
  resetConfigHistoryForTesting,
  updateConfigRuntime,
} from "../../services/config.service";
import {
  clearNotifications,
  getNotifications,
} from "../../services/notification.service";
import type { Channel } from "../channels";
import { HeartbeatManager } from "../heartbeat";
import { type ConnectionData, setHub, WebSocketHub } from "../hub";
import type { ServerMessage } from "../messages";

// Helper to create mock WebSocket
function createMockWS(connectionId: string): {
  ws: ServerWebSocket<ConnectionData>;
  sent: string[];
  data: ConnectionData;
} {
  const data: ConnectionData = {
    connectionId,
    connectedAt: new Date(),
    auth: {
      workspaceIds: ["workspace-1"],
      isAdmin: false,
    },
    subscriptions: new Map(),
    lastHeartbeat: new Date(),
    pendingAcks: new Map(),
    activeReplays: 0,
  };

  const sent: string[] = [];
  const ws = {
    data,
    send: mock((msg: string) => {
      sent.push(msg);
    }),
    close: mock(() => {}),
  } as unknown as ServerWebSocket<ConnectionData>;

  return { ws, sent, data };
}

describe("WebSocket Ack Mode", () => {
  let hub: WebSocketHub;

  beforeEach(() => {
    hub = new WebSocketHub();
    setHub(hub);
  });

  describe("Ack-Required Channels", () => {
    test("messages on workspace:conflicts require ack", () => {
      const { ws, sent } = createMockWS("conn-1");
      hub.addConnection(ws, ws.data.auth);

      const channel: Channel = {
        type: "workspace:conflicts",
        workspaceId: "workspace-1",
      };
      hub.subscribe("conn-1", channel);

      const message = hub.publish(channel, "conflict.detected", {
        fileId: "file-1",
      });

      // Should have sent one message
      expect(sent.length).toBe(1);
      const parsed = JSON.parse(sent[0]!) as ServerMessage;
      expect(parsed.type).toBe("message");
      expect((parsed as { ackRequired?: boolean }).ackRequired).toBe(true);

      // Should be tracked in pending acks
      const pending = hub.getPendingAcks("conn-1");
      expect(pending.length).toBe(1);
      expect(pending[0]!.message.id).toBe(message.id);
    });

    test("messages on workspace:reservations require ack", () => {
      const { ws, sent } = createMockWS("conn-2");
      hub.addConnection(ws, ws.data.auth);

      const channel: Channel = {
        type: "workspace:reservations",
        workspaceId: "workspace-1",
      };
      hub.subscribe("conn-2", channel);

      hub.publish(channel, "reservation.acquired", { path: "/src/file.ts" });

      const parsed = JSON.parse(sent[0]!) as ServerMessage;
      expect((parsed as { ackRequired?: boolean }).ackRequired).toBe(true);
    });

    test("messages on user:notifications require ack", () => {
      const { ws, sent } = createMockWS("conn-3");
      hub.addConnection(ws, ws.data.auth);

      const channel: Channel = { type: "user:notifications", userId: "user-1" };
      hub.subscribe("conn-3", channel);

      hub.publish(channel, "mail.received", { subject: "Test" });

      const parsed = JSON.parse(sent[0]!) as ServerMessage;
      expect((parsed as { ackRequired?: boolean }).ackRequired).toBe(true);
    });

    test("messages on agent:output do NOT require ack", () => {
      const { ws, sent } = createMockWS("conn-4");
      hub.addConnection(ws, ws.data.auth);

      const channel: Channel = { type: "agent:output", agentId: "agent-1" };
      hub.subscribe("conn-4", channel);

      hub.publish(channel, "output.chunk", { text: "Hello" });

      const parsed = JSON.parse(sent[0]!) as ServerMessage;
      expect((parsed as { ackRequired?: boolean }).ackRequired).toBeUndefined();

      // Should NOT be tracked in pending acks
      const pending = hub.getPendingAcks("conn-4");
      expect(pending.length).toBe(0);
    });
  });

  describe("handleAck", () => {
    test("acknowledges pending messages", () => {
      const { ws } = createMockWS("conn-5");
      hub.addConnection(ws, ws.data.auth);

      const channel: Channel = {
        type: "workspace:conflicts",
        workspaceId: "workspace-1",
      };
      hub.subscribe("conn-5", channel);

      const msg1 = hub.publish(channel, "conflict.detected", {
        fileId: "file-1",
      });
      const msg2 = hub.publish(channel, "conflict.resolved", {
        fileId: "file-1",
      });

      // Both should be pending
      expect(hub.getPendingAcks("conn-5").length).toBe(2);

      // Acknowledge first message
      const result = hub.handleAck("conn-5", [msg1.id]);
      expect(result.acknowledged).toEqual([msg1.id]);
      expect(result.notFound).toEqual([]);

      // Only second message should be pending now
      const pending = hub.getPendingAcks("conn-5");
      expect(pending.length).toBe(1);
      expect(pending[0]!.message.id).toBe(msg2.id);
    });

    test("reports not found for unknown message IDs", () => {
      const { ws } = createMockWS("conn-6");
      hub.addConnection(ws, ws.data.auth);

      const result = hub.handleAck("conn-6", ["unknown-1", "unknown-2"]);
      expect(result.acknowledged).toEqual([]);
      expect(result.notFound).toEqual(["unknown-1", "unknown-2"]);
    });

    test("handles mixed known and unknown IDs", () => {
      const { ws } = createMockWS("conn-7");
      hub.addConnection(ws, ws.data.auth);

      const channel: Channel = {
        type: "workspace:conflicts",
        workspaceId: "workspace-1",
      };
      hub.subscribe("conn-7", channel);

      const msg = hub.publish(channel, "conflict.detected", {
        fileId: "file-1",
      });

      const result = hub.handleAck("conn-7", [msg.id, "unknown-1"]);
      expect(result.acknowledged).toEqual([msg.id]);
      expect(result.notFound).toEqual(["unknown-1"]);
    });

    test("returns all not found for unknown connection", () => {
      const result = hub.handleAck("unknown-conn", ["msg-1", "msg-2"]);
      expect(result.acknowledged).toEqual([]);
      expect(result.notFound).toEqual(["msg-1", "msg-2"]);
    });
  });

  describe("replayPendingAcks", () => {
    test("replays all pending ack messages", () => {
      const { ws, sent } = createMockWS("conn-8");
      hub.addConnection(ws, ws.data.auth);

      const channel: Channel = {
        type: "workspace:conflicts",
        workspaceId: "workspace-1",
      };
      hub.subscribe("conn-8", channel);

      hub.publish(channel, "conflict.detected", { fileId: "file-1" });
      hub.publish(channel, "conflict.escalated", { fileId: "file-1" });

      // Clear sent messages to isolate replay
      sent.length = 0;

      // Replay pending
      const replayed = hub.replayPendingAcks("conn-8");
      expect(replayed).toBe(2);

      // Should have sent 2 replay messages
      expect(sent.length).toBe(2);

      // All should have ackRequired flag
      for (const msgStr of sent) {
        const parsed = JSON.parse(msgStr) as ServerMessage;
        expect((parsed as { ackRequired?: boolean }).ackRequired).toBe(true);
      }
    });

    test("increments replay count", () => {
      const { ws } = createMockWS("conn-9");
      hub.addConnection(ws, ws.data.auth);

      const channel: Channel = {
        type: "workspace:conflicts",
        workspaceId: "workspace-1",
      };
      hub.subscribe("conn-9", channel);

      hub.publish(channel, "conflict.detected", { fileId: "file-1" });

      // First replay
      hub.replayPendingAcks("conn-9");
      let pending = hub.getPendingAcks("conn-9");
      expect(pending[0]!.replayCount).toBe(1);

      // Second replay
      hub.replayPendingAcks("conn-9");
      pending = hub.getPendingAcks("conn-9");
      expect(pending[0]!.replayCount).toBe(2);
    });

    test("returns 0 for unknown connection", () => {
      const replayed = hub.replayPendingAcks("unknown-conn");
      expect(replayed).toBe(0);
    });
  });

  describe("handleReconnect with Ack Mode", () => {
    test("replays pending acks after reconnection", () => {
      const { ws, sent } = createMockWS("conn-10");
      hub.addConnection(ws, ws.data.auth);

      const channel: Channel = {
        type: "workspace:conflicts",
        workspaceId: "workspace-1",
      };
      hub.subscribe("conn-10", channel);

      // Publish message that requires ack
      const msg = hub.publish(channel, "conflict.detected", {
        fileId: "file-1",
      });

      // Clear sent to simulate reconnection
      sent.length = 0;

      // Simulate reconnection with cursor
      const result = hub.handleReconnect("conn-10", {
        "workspace:conflicts:workspace-1": msg.cursor,
      });

      // Should indicate pending acks were replayed
      expect(result.pendingAcksReplayed).toBe(1);
    });

    test("tracks new messages on reconnect as pending acks", () => {
      const { ws, sent } = createMockWS("conn-11");
      hub.addConnection(ws, ws.data.auth);

      const channel: Channel = {
        type: "workspace:conflicts",
        workspaceId: "workspace-reconnect-tracking",
      };
      const channelStr = "workspace:conflicts:workspace-reconnect-tracking";

      // First, publish a message without the connection subscribed
      const published = hub.publish(channel, "conflict.detected", {
        fileId: "file-1",
      });

      // Now subscribe and reconnect with old cursor (from beginning)
      hub.subscribe("conn-11", channel);

      // Clear initial messages
      sent.length = 0;

      // Reconnect should replay missed messages and track as pending
      hub.handleReconnect("conn-11", {
        [channelStr]: "0", // Start from beginning
      });

      // Should not double-send the same message during reconnect handling
      expect(sent.length).toBe(1);

      // Cursor tracking should reflect what was actually delivered
      expect(ws.data.subscriptions.get(channelStr)).toBe(published.cursor);

      // The reconnect should have tracked the replayed messages as pending acks
      const pending = hub.getPendingAcks("conn-11");
      expect(pending.length).toBeGreaterThan(0);
    });
  });

  describe("getConnection pendingAckCount", () => {
    test("includes pending ack count in connection handle", () => {
      const { ws } = createMockWS("conn-12");
      hub.addConnection(ws, ws.data.auth);

      const channel: Channel = {
        type: "workspace:conflicts",
        workspaceId: "workspace-1",
      };
      hub.subscribe("conn-12", channel);

      // Initially no pending acks
      let handle = hub.getConnection("conn-12");
      expect(handle?.pendingAckCount).toBe(0);

      // Publish messages
      hub.publish(channel, "conflict.detected", { fileId: "file-1" });
      hub.publish(channel, "conflict.resolved", { fileId: "file-1" });

      // Should have 2 pending acks
      handle = hub.getConnection("conn-12");
      expect(handle?.pendingAckCount).toBe(2);

      // Acknowledge one
      const pending = hub.getPendingAcks("conn-12");
      hub.handleAck("conn-12", [pending[0]!.message.id]);

      // Should have 1 pending ack
      handle = hub.getConnection("conn-12");
      expect(handle?.pendingAckCount).toBe(1);
    });
  });

  describe("Acknowledgment deadlines", () => {
    const channel: Channel = {
      type: "workspace:conflicts",
      workspaceId: "ack-deadlines",
    };
    const key = "workspace:conflicts:ack-deadlines";
    const policy = { deadlineMs: 1000, maxRetries: 2 };

    test("retries only overdue events, reuses their identity and preserves the latest cursor", () => {
      const { ws, sent } = createMockWS("deadlines");
      hub.addConnection(ws, ws.data.auth);
      hub.subscribe("deadlines", channel);
      const first = hub.publish(channel, "conflict.detected", {
        fileId: "first",
      });
      const later = hub.publish(channel, "conflict.resolved", {
        fileId: "later",
      });
      hub.handleAck("deadlines", [later.id]);
      const initial = hub.getPendingAcks("deadlines")[0]!;
      const start = initial.sentAt.getTime();
      sent.length = 0;

      hub.updateHeartbeat("deadlines");
      expect(hub.retryExpiredAcks(policy, start + 999)).toEqual([]);
      expect(sent).toHaveLength(0);
      expect(hub.retryExpiredAcks(policy, start + 1000)).toEqual([]);
      expect(JSON.parse(sent[0]!)).toMatchObject({
        type: "message",
        ackRequired: true,
        message: first,
      });
      expect(ws.data.subscriptions.get(key)).toBe(later.cursor);
      expect(hub.getStats().ackDelivery).toMatchObject({
        pending: 1,
        retries: 1,
        failures: 0,
      });

      // A late ACK after the retry cancels all further delivery work.
      expect(hub.handleAck("deadlines", [first.id]).acknowledged).toEqual([
        first.id,
      ]);
      hub.retryExpiredAcks(policy, start + 10_000);
      expect(sent).toHaveLength(1);
      expect(hub.getStats().ackDelivery.pending).toBe(0);
    });

    test("caps retries and reports one payload-free failure per exhausted connection", () => {
      const { ws, sent } = createMockWS("exhausted");
      ws.data.auth.userId = "recipient";
      hub.addConnection(ws, ws.data.auth);
      hub.subscribe("exhausted", channel);
      const first = hub.publish(channel, "conflict.detected", {
        privateContent: "not in failure",
      });
      hub.publish(channel, "conflict.updated", {
        privateContent: "also private",
      });
      const start = Math.max(
        ...hub
          .getPendingAcks("exhausted")
          .map((pending) => pending.sentAt.getTime()),
      );
      sent.length = 0;

      expect(hub.retryExpiredAcks(policy, start + 1000)).toEqual([]);
      expect(hub.retryExpiredAcks(policy, start + 2000)).toEqual([]);
      expect(sent).toHaveLength(4);
      const failures = hub.retryExpiredAcks(policy, start + 3000);
      expect(failures).toEqual([
        {
          code: "WS_ACK_TIMEOUT",
          connectionId: "exhausted",
          userId: "recipient",
          messageId: first.id,
          channel: key,
          retryCount: 2,
          pendingCount: 2,
          notifyRecipient: true,
        },
      ]);
      expect(JSON.stringify(failures)).not.toContain("privateContent");
      expect(JSON.parse(sent.at(-1)!)).toMatchObject({
        type: "error",
        code: "WS_ACK_TIMEOUT",
      });
      expect(ws.close).toHaveBeenCalledWith(4008, "ack_timeout");
      expect(hub.getConnection("exhausted")).toBeUndefined();
      expect(hub.getPendingAcks("exhausted")).toEqual([]);
      expect(hub.getStats().ackDelivery).toEqual({
        pending: 0,
        retries: 4,
        failures: 1,
        lastFailureAt: new Date(start + 3000).toISOString(),
      });
      expect(hub.retryExpiredAcks(policy, start + 4000)).toEqual([]);
    });

    test("a durable replay gets the full timed retry budget", () => {
      const { ws } = createMockWS("replayed");
      hub.addConnection(ws, ws.data.auth);
      hub.publish(channel, "conflict.detected", {});
      hub.subscribe("replayed", channel);
      hub.handleReconnect("replayed", { [key]: "0" });
      const pending = hub.getPendingAcks("replayed");
      expect(pending.length).toBeGreaterThan(0);
      expect(pending[0]!.deadlineRetries).toBe(0);
      const start = Math.max(...pending.map((item) => item.sentAt.getTime()));
      expect(hub.retryExpiredAcks(policy, start + 1000)).toEqual([]);
      expect(hub.retryExpiredAcks(policy, start + 2000)).toEqual([]);
      expect(hub.retryExpiredAcks(policy, start + 3000)).toHaveLength(1);
    });

    test("retry backpressure never queues duplicates or advances subscription cursors", () => {
      const { ws, sent } = createMockWS("backpressured");
      hub.addConnection(ws, ws.data.auth);
      hub.subscribe("backpressured", channel);
      const first = hub.publish(channel, "conflict.detected", {});
      const second = hub.publish(channel, "conflict.updated", {});
      const start = Math.max(
        ...hub
          .getPendingAcks("backpressured")
          .map((pending) => pending.sentAt.getTime()),
      );
      ws.send = mock((frame: string) => {
        sent.push(frame);
        return -1;
      });
      sent.length = 0;

      hub.retryExpiredAcks(policy, start + 1000);
      expect(sent).toHaveLength(1);
      expect(JSON.parse(sent[0]!).message.id).toBe(first.id);
      expect(ws.data.subscriptions.get(key)).toBe(second.cursor);
      expect(hub.getStats().ackDelivery.retries).toBe(1);
      expect(hub.getOutboundQueueSize("backpressured")).toBe(0);
      hub.retryExpiredAcks(policy, start + 2000);
      expect(ws.close).toHaveBeenCalledWith(1013, "resume_replay");
      expect(sent).toHaveLength(1);
      expect(hub.getStats().ackDelivery.failures).toBe(0);
    });

    test("unsubscribe stops delivery retries without discarding another channel's ACKs", () => {
      const { ws, sent } = createMockWS("unsubscribed");
      const other: Channel = {
        type: "user:notifications",
        userId: "recipient",
      };
      hub.addConnection(ws, ws.data.auth);
      hub.subscribe("unsubscribed", channel);
      hub.subscribe("unsubscribed", other);
      hub.publish(channel, "conflict.detected", {});
      const retained = hub.publish(other, "notification.created", {});
      const start = Math.max(
        ...hub
          .getPendingAcks("unsubscribed")
          .map((pending) => pending.sentAt.getTime()),
      );
      hub.unsubscribe("unsubscribed", channel);
      sent.length = 0;
      hub.retryExpiredAcks(policy, start + 1000);
      expect(sent).toHaveLength(1);
      expect(JSON.parse(sent[0]!).message.id).toBe(retained.id);
    });

    test("delivery-failure notices cannot recursively request fallback notifications", () => {
      const { ws } = createMockWS("no-recursion");
      ws.data.auth.userId = "recipient";
      const notifications: Channel = {
        type: "user:notifications",
        userId: "recipient",
      };
      hub.addConnection(ws, ws.data.auth);
      hub.subscribe("no-recursion", notifications);
      hub.publish(notifications, "notification.created", {
        type: WEBSOCKET_DELIVERY_FAILURE_TYPE,
      });
      const start = hub.getPendingAcks("no-recursion")[0]!.sentAt.getTime();
      const failures = hub.retryExpiredAcks(
        { deadlineMs: 1000, maxRetries: 0 },
        start + 1000,
      );
      expect(failures[0]?.notifyRecipient).toBe(false);
    });

    test("rejects invalid retry policies before sending or removing pending messages", () => {
      const { ws, sent } = createMockWS("invalid-policy");
      hub.addConnection(ws, ws.data.auth);
      hub.subscribe("invalid-policy", channel);
      hub.publish(channel, "conflict.detected", {});
      for (const invalid of [
        { deadlineMs: 0, maxRetries: 3 },
        { deadlineMs: Number.NaN, maxRetries: 3 },
        { deadlineMs: 1000, maxRetries: -1 },
        { deadlineMs: 1000, maxRetries: 100 },
      ])
        expect(() => hub.retryExpiredAcks(invalid)).toThrow();
      expect(sent).toHaveLength(1);
      expect(hub.getPendingAcks("invalid-policy")).toHaveLength(1);
    });
  });

  describe("Heartbeat acknowledgment delivery", () => {
    beforeEach(() => {
      resetConfigHistoryForTesting();
      clearNotifications();
    });
    afterEach(() => {
      resetConfigHistoryForTesting();
      clearNotifications();
    });

    test("uses hot-reloaded deadlines and queues only the authenticated recipient's fallback", () => {
      const { ws } = createMockWS("heartbeat-policy");
      ws.data.auth.userId = "ack-recipient";
      hub.addConnection(ws, ws.data.auth);
      const channel: Channel = {
        type: "workspace:conflicts",
        workspaceId: "heartbeat-policy",
      };
      hub.subscribe("heartbeat-policy", channel);
      hub.publish(channel, "conflict.detected", {});
      const start = hub.getPendingAcks("heartbeat-policy")[0]!.sentAt.getTime();
      const manager = new HeartbeatManager(hub);
      manager.checkAcknowledgments(start + 1000);
      expect(hub.getConnection("heartbeat-policy")).toBeDefined();
      updateConfigRuntime({
        websocket: {
          ...getConfig().websocket,
          ackDeadlineMs: 1000,
          ackMaxRetries: 0,
        },
      });
      manager.checkAcknowledgments(start + 1000);
      expect(hub.getConnection("heartbeat-policy")).toBeUndefined();
      expect(
        getNotifications({ recipientId: "ack-recipient" }).notifications,
      ).toHaveLength(1);
      expect(
        getNotifications({ recipientId: "default" }).notifications,
      ).toHaveLength(0);
      manager.checkAcknowledgments(start + 2000);
      expect(
        getNotifications({ recipientId: "ack-recipient" }).notifications,
      ).toHaveLength(1);
    });
  });
});
