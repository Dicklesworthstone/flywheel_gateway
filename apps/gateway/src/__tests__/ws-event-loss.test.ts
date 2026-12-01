/**
 * Unit tests for WebSocket event loss telemetry (bd-2gkx.2).
 *
 * Tests ring buffer drop stats (capacity evictions, TTL expirations)
 * and verifies the telemetry is exposed through the buffer API.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { RingBuffer } from "../ws/ring-buffer";

describe("RingBuffer Drop Stats", () => {
  describe("capacity evictions", () => {
    test("tracks evictions when buffer overflows", () => {
      const buf = new RingBuffer<string>({ capacity: 3, ttlMs: 0 });

      buf.push("a");
      buf.push("b");
      buf.push("c");
      expect(buf.dropStats.capacityEvictions).toBe(0);

      buf.push("d"); // evicts "a"
      expect(buf.dropStats.capacityEvictions).toBe(1);
      expect(buf.dropStats.lastEvictionAt).not.toBeNull();

      buf.push("e"); // evicts "b"
      buf.push("f"); // evicts "c"
      expect(buf.dropStats.capacityEvictions).toBe(3);
    });

    test("no evictions when under capacity", () => {
      const buf = new RingBuffer<string>({ capacity: 100, ttlMs: 0 });

      buf.push("a");
      buf.push("b");
      buf.push("c");

      expect(buf.dropStats.capacityEvictions).toBe(0);
      expect(buf.dropStats.lastEvictionAt).toBeNull();
    });
  });

  describe("TTL expirations", () => {
    test("tracks expirations during prune", async () => {
      const buf = new RingBuffer<string>({ capacity: 100, ttlMs: 5 });

      buf.push("a");
      buf.push("b");

      // Wait for TTL to expire
      await Bun.sleep(10);

      const pruned = buf.prune();
      expect(pruned).toBe(2);
      expect(buf.dropStats.ttlExpirations).toBe(2);
      expect(buf.dropStats.lastExpirationAt).not.toBeNull();
    });

    test("no expirations when items are fresh", () => {
      const buf = new RingBuffer<string>({ capacity: 100, ttlMs: 60000 });

      buf.push("a");
      buf.push("b");

      const pruned = buf.prune();
      expect(pruned).toBe(0);
      expect(buf.dropStats.ttlExpirations).toBe(0);
    });

    test("no expirations when ttlMs is 0", () => {
      const buf = new RingBuffer<string>({ capacity: 100, ttlMs: 0 });

      buf.push("a");
      const pruned = buf.prune();
      expect(pruned).toBe(0);
      expect(buf.dropStats.ttlExpirations).toBe(0);
    });
  });

  describe("combined tracking", () => {
    test("tracks both evictions and expirations independently", async () => {
      const buf = new RingBuffer<string>({ capacity: 2, ttlMs: 5 });

      buf.push("a");
      buf.push("b");
      buf.push("c"); // evicts "a"
      expect(buf.dropStats.capacityEvictions).toBe(1);

      await Bun.sleep(10);
      buf.prune(); // expires "b" and "c"

      expect(buf.dropStats.capacityEvictions).toBe(1);
      expect(buf.dropStats.ttlExpirations).toBe(2);
    });
  });

  describe("drop stats are readonly", () => {
    test("dropStats returns consistent snapshot", () => {
      const buf = new RingBuffer<string>({ capacity: 1, ttlMs: 0 });

      buf.push("a");
      buf.push("b"); // evicts "a"

      const stats = buf.dropStats;
      expect(stats.capacityEvictions).toBe(1);
      expect(stats.ttlExpirations).toBe(0);
      expect(stats.lastEvictionAt).not.toBeNull();
      expect(stats.lastExpirationAt).toBeNull();
    });
  });
});

// ============================================================================
// Per-Connection Backpressure, Queue Limits & Replay Stress Tests (bd-3mnr9 / bd-u7j2f)
// ============================================================================

import type { ServerWebSocket } from "bun";
import { Hono } from "hono";
import { ws as wsRoutes } from "../routes/ws";
import { wsReplay } from "../routes/ws-replay";
import {
  type AuthContext,
  type ConnectionData,
  resetHub,
  setHub,
  WebSocketHub,
} from "../ws/hub";

function createControllableWs(connectionId: string): {
  ws: ServerWebSocket<ConnectionData>;
  delivered: string[];
  setBackpressured: (bp: boolean) => void;
  setSendFailure: (failure: 0 | "throw" | undefined) => void;
  closedWith: { code?: number; reason?: string } | null;
} {
  const delivered: string[] = [];
  const socketBuffer: string[] = [];
  let isBackpressured = false;
  let sendFailure: 0 | "throw" | undefined;
  let closedWith: { code?: number; reason?: string } | null = null;

  const auth: AuthContext = {
    userId: "user-bp",
    workspaceIds: ["ws-1"],
    isAdmin: true,
  };

  const ws = {
    data: {
      connectionId,
      connectedAt: new Date(),
      auth,
      subscriptions: new Map(),
      lastHeartbeat: new Date(),
      pendingAcks: new Map(),
      activeReplays: 0,
    },
    send(msg: string) {
      if (sendFailure === "throw") throw new Error("Socket write failed");
      if (sendFailure === 0) return 0;
      if (isBackpressured) {
        // Bun has accepted the frame; drain means these buffered bytes have
        // been written, not that callers must submit the frame a second time.
        socketBuffer.push(msg);
        return -1;
      }
      delivered.push(msg);
      return msg.length;
    },
    close(code?: number, reason?: string) {
      closedWith = {
        ...(code !== undefined ? { code } : {}),
        ...(reason !== undefined ? { reason } : {}),
      };
    },
  } as unknown as ServerWebSocket<ConnectionData>;

  return {
    ws,
    delivered,
    setBackpressured(bp: boolean) {
      isBackpressured = bp;
      if (!bp) delivered.push(...socketBuffer.splice(0));
    },
    setSendFailure(failure: 0 | "throw" | undefined) {
      sendFailure = failure;
    },
    get closedWith() {
      return closedWith;
    },
  };
}

describe("WebSocketHub Slow-Client Backpressure & Replay Stress Tests", () => {
  afterEach(() => {
    resetHub();
  });

  test("caps per-connection outbound queue under stress (drop-oldest) and recovers via replay", () => {
    const hub = new WebSocketHub({
      maxOutboundQueueSize: 5,
      overflowPolicy: "drop-oldest",
    });
    const client = createControllableWs("conn-slow-1");
    hub.addConnection(client.ws, client.ws.data.auth);
    hub.subscribe("conn-slow-1", { type: "agent:output", agentId: "agent-bp" });

    // Deliver 2 messages normally
    const msg1 = hub.publish(
      { type: "agent:output", agentId: "agent-bp" },
      "output.chunk",
      { seq: 1 },
    );
    const msg2 = hub.publish(
      { type: "agent:output", agentId: "agent-bp" },
      "output.chunk",
      { seq: 2 },
    );
    expect(client.delivered.length).toBe(2);

    // Client becomes slow (socket backpressured) while 20 more events are published
    client.setBackpressured(true);
    for (let seq = 3; seq <= 22; seq++) {
      hub.publish(
        { type: "agent:output", agentId: "agent-bp" },
        "output.chunk",
        { seq },
      );
      // Queue must NEVER exceed maxOutboundQueueSize (5)
      expect(hub.getOutboundQueueSize("conn-slow-1")).toBeLessThanOrEqual(5);
    }

    expect(hub.getOutboundQueueSize("conn-slow-1")).toBe(5);
    const stats = hub.getStats();
    // Bun accepted the first frame; 19 subsequent frames compete for 5 slots.
    expect(stats.eventLoss.droppedEvents).toBe(14);
    expect(stats.eventLoss.lastDropAt).not.toBeNull();

    // Reconnect from msg2.cursor recovers all 20 missed events (seq 3..22) from ring buffer!
    const clientReconnected = createControllableWs("conn-reconnect-1");
    hub.addConnection(clientReconnected.ws, clientReconnected.ws.data.auth);
    const ack = hub.handleReconnect("conn-reconnect-1", {
      "agent:output:agent-bp": msg2.cursor,
    });
    expect(ack.replayed["agent:output:agent-bp"]).toBe(20);
    expect(ack.expired).toEqual([]);
    expect(msg1.cursor).not.toBe(msg2.cursor);
  });

  test("supports drop-newest policy and drainConnection()", () => {
    const hub = new WebSocketHub({
      maxOutboundQueueSize: 3,
      overflowPolicy: "drop-newest",
    });
    const client = createControllableWs("conn-slow-newest");
    hub.addConnection(client.ws, client.ws.data.auth);
    hub.subscribe("conn-slow-newest", { type: "system:health" });

    client.setBackpressured(true);
    for (let seq = 1; seq <= 6; seq++) {
      hub.publish({ type: "system:health" }, "health.score", { seq });
    }

    expect(hub.getOutboundQueueSize("conn-slow-newest")).toBe(3);
    expect(hub.getStats().eventLoss.droppedEvents).toBe(2);

    // Clear backpressure and drain queued messages
    client.setBackpressured(false);
    const flushed = hub.drainConnection("conn-slow-newest");
    expect(flushed).toBe(3);
    expect(hub.getOutboundQueueSize("conn-slow-newest")).toBe(0);

    const seqs = client.delivered.map((raw) => {
      const parsed = JSON.parse(raw) as {
        message: { payload: { seq: number } };
      };
      return parsed.message.payload.seq;
    });
    // Bun accepted 1 and drop-newest retained the next 3 in the app queue.
    expect(seqs).toEqual([1, 2, 3, 4]);
  });

  test("disconnects slow client when disconnectOnSlowClient threshold is reached", () => {
    const hub = new WebSocketHub({
      maxOutboundQueueSize: 2,
      overflowPolicy: "drop-oldest",
      disconnectOnSlowClient: true,
      slowClientDropThreshold: 3,
    });
    const client = createControllableWs("conn-slow-disconnect");
    hub.addConnection(client.ws, client.ws.data.auth);
    hub.subscribe("conn-slow-disconnect", { type: "system:health" });

    client.setBackpressured(true);
    // 1 accepted by Bun + 2 queued + 3 dropped => disconnect on the 6th event.
    for (let seq = 1; seq <= 6; seq++) {
      hub.publish({ type: "system:health" }, "health.score", { seq });
    }

    expect(client.closedWith).toEqual({
      code: 1008,
      reason: "slow_client_backpressure",
    });
    expect(hub.getStats().activeConnections).toBe(0);
    expect(hub.getStats().eventLoss.slowClientDisconnects).toBe(1);
    expect(hub.getStats().eventLoss.droppedEvents).toBe(3);
  });

  test("accepted backpressured frames are delivered once and queued ACKs start at transmission", () => {
    const hub = new WebSocketHub();
    const client = createControllableWs("conn-accepted");
    const channel = {
      type: "workspace:conflicts" as const,
      workspaceId: crypto.randomUUID(),
    };
    const key = `workspace:conflicts:${channel.workspaceId}`;
    hub.addConnection(client.ws, client.ws.data.auth);
    hub.subscribe(client.ws.data.connectionId, channel);

    client.setBackpressured(true);
    const first = hub.publish(channel, "conflict.detected", { seq: 1 });
    const second = hub.publish(channel, "conflict.detected", { seq: 2 });
    const third = hub.publish(channel, "conflict.detected", { seq: 3 });
    expect(hub.getOutboundQueueSize(client.ws.data.connectionId)).toBe(2);
    expect(client.ws.data.subscriptions.get(key)).toBe(first.cursor);
    expect([...client.ws.data.pendingAcks.keys()]).toEqual([first.id]);

    // Bun drains its accepted first frame. The next write is also buffered,
    // and must be removed from the application queue before the next drain.
    client.setBackpressured(false);
    client.setBackpressured(true);
    expect(hub.drainConnection(client.ws.data.connectionId)).toBe(1);
    expect(hub.getOutboundQueueSize(client.ws.data.connectionId)).toBe(1);
    expect(client.ws.data.subscriptions.get(key)).toBe(second.cursor);
    expect([...client.ws.data.pendingAcks.keys()]).toEqual([
      first.id,
      second.id,
    ]);

    client.setBackpressured(false);
    expect(hub.drainConnection(client.ws.data.connectionId)).toBe(1);
    expect(hub.drainConnection(client.ws.data.connectionId)).toBe(0);
    expect(client.delivered.map((raw) => JSON.parse(raw).message.id)).toEqual([
      first.id,
      second.id,
      third.id,
    ]);
    expect(client.ws.data.subscriptions.get(key)).toBe(third.cursor);
    expect(
      hub.handleAck(client.ws.data.connectionId, [
        first.id,
        second.id,
        third.id,
      ]),
    ).toMatchObject({
      acknowledged: [first.id, second.id, third.id],
      notFound: [],
    });
    expect(client.closedWith).toBeNull();
    expect(hub.getStats().eventLoss.totalSendFailures).toBe(0);
  });

  test("default overflow disconnects before newer cursors hide a missing frame", () => {
    const hub = new WebSocketHub({ maxOutboundQueueSize: 2 });
    const client = createControllableWs("conn-default-overflow");
    const channel = {
      type: "agent:output" as const,
      agentId: crypto.randomUUID(),
    };
    const key = `agent:output:${channel.agentId}`;
    hub.addConnection(client.ws, client.ws.data.auth);
    hub.subscribe(client.ws.data.connectionId, channel);
    const anchor = hub.publish(channel, "output.chunk", { seq: 0 });
    client.setBackpressured(true);
    const buffered = hub.publish(channel, "output.chunk", { seq: 1 });
    const queued = [
      hub.publish(channel, "output.chunk", { seq: 2 }),
      hub.publish(channel, "output.chunk", { seq: 3 }),
    ];
    const overflow = hub.publish(channel, "output.chunk", { seq: 4 });
    const later = hub.publish(channel, "output.chunk", { seq: 5 });

    expect(client.closedWith).toEqual({
      code: 1008,
      reason: "slow_client_backpressure",
    });
    expect(hub.getConnection(client.ws.data.connectionId)).toBeUndefined();
    expect(client.ws.data.subscriptions.get(key)).toBe(buffered.cursor);
    expect(client.delivered.map((raw) => JSON.parse(raw).message.id)).toEqual([
      anchor.id,
    ]);

    const resumed = createControllableWs("conn-after-overflow");
    hub.addConnection(resumed.ws, resumed.ws.data.auth);
    hub.handleReconnect(resumed.ws.data.connectionId, { [key]: anchor.cursor });
    expect(resumed.delivered.map((raw) => JSON.parse(raw).message.id)).toEqual([
      buffered.id,
      ...queued.map((message) => message.id),
      overflow.id,
      later.id,
    ]);
    expect(hub.getStats().eventLoss.slowClientDisconnects).toBe(1);
  });

  for (const failure of [0, "throw"] as const) {
    for (const duringDrain of [false, true]) {
      test(`replays a ${failure} send failure during ${duringDrain ? "drain" : "publication"} without advancing its cursor`, () => {
        const hub = new WebSocketHub();
        const client = createControllableWs(crypto.randomUUID());
        const channel = {
          type: "agent:output" as const,
          agentId: crypto.randomUUID(),
        };
        const key = `agent:output:${channel.agentId}`;
        hub.addConnection(client.ws, client.ws.data.auth);
        hub.subscribe(client.ws.data.connectionId, channel);

        if (duringDrain) client.setBackpressured(true);
        const anchor = hub.publish(channel, "output.chunk", { text: "A" });
        if (!duringDrain) client.setSendFailure(failure);
        const missed = hub.publish(channel, "output.chunk", { text: "B" });
        if (duringDrain) {
          client.setBackpressured(false);
          client.setSendFailure(failure);
          expect(hub.drainConnection(client.ws.data.connectionId)).toBe(0);
        }
        const later = hub.publish(channel, "output.chunk", { text: "C" });

        expect(client.closedWith).toEqual({
          code: 1013,
          reason: "resume_replay",
        });
        expect(hub.getConnection(client.ws.data.connectionId)).toBeUndefined();
        expect(client.ws.data.subscriptions.get(key)).toBe(anchor.cursor);
        expect(
          client.delivered.map((raw) => JSON.parse(raw).message.id),
        ).toEqual([anchor.id]);
        expect(hub.getStats().eventLoss.totalSendFailures).toBe(1);

        const resumed = createControllableWs(crypto.randomUUID());
        hub.addConnection(resumed.ws, resumed.ws.data.auth);
        hub.handleReconnect(resumed.ws.data.connectionId, {
          [key]: anchor.cursor,
        });
        expect(
          resumed.delivered.map((raw) => JSON.parse(raw).message.id),
        ).toEqual([missed.id, later.id]);
      });
    }
  }

  test("disconnects before sending an ACK-required frame that cannot be tracked", () => {
    const hub = new WebSocketHub();
    const client = createControllableWs("conn-ack-limit");
    const channel = {
      type: "workspace:conflicts" as const,
      workspaceId: crypto.randomUUID(),
    };
    const key = `workspace:conflicts:${channel.workspaceId}`;
    hub.addConnection(client.ws, client.ws.data.auth);
    hub.subscribe(client.ws.data.connectionId, channel);
    let lastAccepted: string | undefined;
    for (let seq = 0; seq < 1000; seq++) {
      lastAccepted = hub.publish(channel, "conflict.detected", { seq }).cursor;
    }
    const missed = hub.publish(channel, "conflict.detected", { seq: 1000 });
    expect(client.delivered).toHaveLength(1000);
    expect(client.closedWith).toEqual({
      code: 1013,
      reason: "replay_ack_limit",
    });
    expect(client.ws.data.subscriptions.get(key)).toBe(lastAccepted);
    expect(
      hub.replay(channel, lastAccepted!).messages.map((message) => message.id),
    ).toEqual([missed.id]);
  });

  test("GET /ws/stats exposes hub eventLoss and eventLog statistics", async () => {
    const hub = new WebSocketHub({ maxOutboundQueueSize: 1 });
    setHub(hub);

    const app = new Hono().route("/ws", wsRoutes);
    const res = await app.request("/ws/stats");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: {
        hub: {
          eventLoss: { droppedEvents: number; slowClientDisconnects: number };
        };
        eventLog: { totalEvents: number };
      };
    };
    expect(body.data.hub.eventLoss.droppedEvents).toBe(0);
    expect(body.data.hub.eventLoss.slowClientDisconnects).toBe(0);
    expect(typeof body.data.eventLog.totalEvents).toBe("number");
  });
});

describe("HTTP replay permissions", () => {
  test("both routes honor the same workspace and administrative scopes", async () => {
    const previousKey = process.env["GATEWAY_ADMIN_KEY"];
    process.env["GATEWAY_ADMIN_KEY"] = "replay-test-only";
    try {
      for (const route of [wsRoutes, wsReplay]) {
        const bare = new Hono().route("/events", route);
        expect(
          (await bare.request("/events/replay?channel=system:jobs")).status,
        ).toBe(401);
        const app = new Hono<{ Variables: { auth: AuthContext } }>();
        app.use("*", async (c, next) => {
          c.set("auth", {
            userId: "alice",
            workspaceIds: ["my-workspace"],
            isAdmin: false,
          });
          await next();
        });
        app.route("/events", route);
        const own = await app.request(
          "/events/replay?channel=workspace:agents:my-workspace",
        );
        expect(own.status).toBe(200);
        expect((await own.json()).data.channel).toBe(
          "workspace:agents:my-workspace",
        );
        expect(
          (
            await app.request(
              "/events/replay?channel=workspace:agents:other-workspace",
            )
          ).status,
        ).toBe(403);
        expect((await app.request("/events/stats")).status).toBe(403);
      }
    } finally {
      if (previousKey === undefined) delete process.env["GATEWAY_ADMIN_KEY"];
      else process.env["GATEWAY_ADMIN_KEY"] = previousKey;
    }
  });
});

test("production WebSocket drain delivers a backpressured burst once in order", async () => {
  const root = resolve(import.meta.dir, "../../../..");
  const child = Bun.spawn(
    [
      process.execPath,
      "--eval",
      `
        import assert from "node:assert/strict";
        const reserved = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
        process.env.PORT = String(reserved.port);
        await reserved.stop(true);
        const { startGateway } = await import("./apps/gateway/src/index.ts");
        const { getHub } = await import("./apps/gateway/src/ws/hub.ts");
        const server = await startGateway();
        const hub = getHub();
        const channel = { type: "agent:output", agentId: "burst-agent" };
        const key = "agent:output:burst-agent";
        const expected = Array.from({ length: 96 }, (_, i) => i);
        const received = [];
        let connectionId;
        let subscribed;
        let finished;
        const ready = new Promise((resolve) => { subscribed = resolve; });
        const complete = new Promise((resolve) => { finished = resolve; });
        const timeout = setTimeout(() => {
          console.error("Output stalled: " + JSON.stringify({ received: received.length, last: received.at(-1), queued: hub.getOutboundQueueSize(connectionId), stats: hub.getStats() }));
          process.exit(1);
        }, 10000);
        const client = new WebSocket("ws://127.0.0.1:" + server.port + "/ws");
        client.onopen = () => client.send(JSON.stringify({ type: "subscribe", channel: key }));
        client.onmessage = (event) => {
          const frame = JSON.parse(event.data);
          if (frame.type === "connected") connectionId = frame.connectionId;
          if (frame.type === "subscribed") subscribed();
          if (frame.type === "message" && frame.message.channel === key) {
            received.push(frame.message.payload.seq);
            if (received.length === expected.length) finished();
          }
        };
        await ready;
        const text = "output ".repeat(16384);
        for (const seq of expected) hub.publish(channel, "output.chunk", { seq, text });
        assert(hub.getOutboundQueueSize(connectionId) > 0, "Burst must exercise real Bun backpressure");
        await complete;
        assert.deepEqual(received, expected);
        assert.equal(hub.getOutboundQueueSize(connectionId), 0);
        assert.equal(hub.getStats().eventLoss.droppedEvents, 0);
        clearTimeout(timeout);
        client.close();
        await server.stop(true);
        console.log("stream-ok");
        process.exit(0);
      `,
    ],
    {
      cwd: root,
      env: {
        ...process.env,
        NODE_ENV: "test",
        DB_FILE_NAME: ":memory:",
        HOST: "127.0.0.1",
        NTM_ENABLED: "false",
        OTEL_ENABLED: "false",
        WS_EVENT_LOG_ENABLED: "false",
        GATEWAY_ADMIN_KEY: "",
        JWT_SECRET: "",
        LOG_LEVEL: "error",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(stderr).toBe("");
  expect(exitCode).toBe(0);
  expect(stdout).toBe("stream-ok\n");
}, 20_000);
