import { beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { eq } from "drizzle-orm";
import { db, wsEventLog } from "../db";
import {
  createGuestAuthContext,
  createInternalAuthContext,
} from "../ws/authorization";
import { type Channel, channelToString } from "../ws/channels";
import { handleWSMessage, handleWSOpen } from "../ws/handlers";
import { type ConnectionData, setHub, WebSocketHub } from "../ws/hub";
import type { ServerMessage } from "../ws/messages";

function createMockWs(
  auth: ConnectionData["auth"],
  initialSubscriptions: Array<[string, string | undefined]>,
): ServerWebSocket<ConnectionData> {
  return {
    data: {
      connectionId: crypto.randomUUID(),
      connectedAt: new Date(),
      auth,
      subscriptions: new Map(initialSubscriptions),
      lastHeartbeat: new Date(),
      pendingAcks: new Map(),
    },
    send: mock(() => {}),
    close: mock(() => {}),
  } as unknown as ServerWebSocket<ConnectionData>;
}

describe("ws/handlers handleWSOpen", () => {
  beforeEach(() => {
    setHub(new WebSocketHub());
  });

  test("clears denied initial subscriptions so connection state is consistent", () => {
    const ws = createMockWs(createGuestAuthContext(), [
      ["agent:output:agent-1", "cursor_1"],
    ]);

    handleWSOpen(ws);

    // Guest connections cannot subscribe, so initial subscriptions should be dropped.
    expect(ws.data.subscriptions.size).toBe(0);
  });

  test("re-applies allowed initial subscriptions (admin) and preserves cursor", () => {
    const ws = createMockWs(createInternalAuthContext(), [
      ["agent:output:agent-1", "cursor_1"],
    ]);

    handleWSOpen(ws);

    expect(ws.data.subscriptions.get("agent:output:agent-1")).toBe("cursor_1");
  });

  test("advances stored cursor when subscribing with backfill cursor", () => {
    const hub = new WebSocketHub();
    setHub(hub);

    const ws = createMockWs(createInternalAuthContext(), []);
    handleWSOpen(ws);

    const channel: Channel = { type: "agent:output", agentId: "agent-1" };
    hub.publish(channel, "output.chunk", { text: "a" });
    const last = hub.publish(channel, "output.chunk", { text: "b" });

    handleWSMessage(
      ws,
      JSON.stringify({
        type: "subscribe",
        channel: "agent:output:agent-1",
        cursor: "0",
      }),
    );

    expect(ws.data.subscriptions.get("agent:output:agent-1")).toBe(last.cursor);
  });

  test("advances stored cursor when backfilling on a subscribed channel", () => {
    const hub = new WebSocketHub();
    setHub(hub);

    const ws = createMockWs(createInternalAuthContext(), []);
    handleWSOpen(ws);

    const channel: Channel = { type: "agent:output", agentId: "agent-1" };
    hub.publish(channel, "output.chunk", { text: "a" });
    const last = hub.publish(channel, "output.chunk", { text: "b" });

    handleWSMessage(
      ws,
      JSON.stringify({
        type: "subscribe",
        channel: "agent:output:agent-1",
      }),
    );

    // Subscribe without a cursor does not advance server-side cursors by itself.
    expect(ws.data.subscriptions.has("agent:output:agent-1")).toBe(true);
    expect(ws.data.subscriptions.get("agent:output:agent-1")).toBeUndefined();

    handleWSMessage(
      ws,
      JSON.stringify({
        type: "backfill",
        channel: "agent:output:agent-1",
        fromCursor: "0",
        limit: 100,
      }),
    );

    // Backfill should advance cursors to reflect delivered history.
    expect(ws.data.subscriptions.get("agent:output:agent-1")).toBe(last.cursor);
  });
});

function recordingConnection(auth = createInternalAuthContext()) {
  const ws = createMockWs(auth, []);
  const frames: ServerMessage[] = [];
  ws.send = (data) => {
    frames.push(JSON.parse(String(data)) as ServerMessage);
    return 1;
  };
  handleWSOpen(ws);
  frames.length = 0;
  return { ws, frames };
}

describe("durable WebSocket resume", () => {
  test("continues from a retained cursor with a gap signal when durable replay is unavailable", () => {
    const hub = new WebSocketHub();
    setHub(hub);
    const channel: Channel = { type: "agent:output", agentId: crypto.randomUUID() };
    const key = channelToString(channel);
    const anchor = hub.publish(channel, "output.chunk", {});
    const retained = hub.publish(channel, "output.chunk", {});
    const known = recordingConnection();
    const unknown = recordingConnection();
    const unavailable = spyOn(db, "select").mockImplementation(() => {
      throw new Error("WebSocket replay storage unavailable");
    });
    try {
      handleWSMessage(known.ws, JSON.stringify({ type: "subscribe", channel: key, cursor: anchor.cursor }));
      expect(known.frames).toHaveLength(2);
      expect(known.frames[0]).toMatchObject({ type: "message", message: { id: retained.id } });
      expect(known.frames[1]).toEqual({ type: "subscribed", channel: key, cursor: retained.cursor, cursorExpired: true });

      handleWSMessage(unknown.ws, JSON.stringify({ type: "subscribe", channel: key, cursor: "unknown" }));
      expect(unknown.frames).toHaveLength(1);
      expect(unknown.frames[0]).toMatchObject({ type: "error" });
      expect(unknown.ws.data.subscriptions.has(key)).toBe(false);
    } finally {
      unavailable.mockRestore();
    }
    const live = hub.publish(channel, "output.chunk", {});
    expect(known.frames.at(-1)).toMatchObject({ type: "message", message: { id: live.id } });
  });

  test("pages from durable history into live-only output without skipping a recovered write", () => {
    const channel: Channel = {
      type: "agent:output",
      agentId: crypto.randomUUID(),
    };
    const key = channelToString(channel);
    const oldHub = new WebSocketHub();
    const anchor = oldHub.publish(channel, "output.chunk", {});
    const old = oldHub.publish(channel, "output.chunk", {});
    const hub = new WebSocketHub();
    setHub(hub);
    const memoryOnly = hub.publish(channel, "output.chunk", {});
    const recovered = hub.publish(channel, "output.chunk", {});
    const tail = hub.publish(channel, "output.chunk", {});
    // Model a missing durable write followed by successful persistence.
    db.delete(wsEventLog).where(eq(wsEventLog.id, memoryOnly.id)).run();

    const { ws, frames } = recordingConnection();
    function page(fromCursor: string) {
      handleWSMessage(
        ws,
        JSON.stringify({
          type: "backfill",
          channel: key,
          fromCursor,
          limit: 2,
        }),
      );
      const response = frames.at(-1);
      if (response?.type !== "backfill_response") throw Error("missing page");
      return response;
    }
    const first = page(anchor.cursor);
    expect(first.messages.map((event) => event.id)).toEqual([
      old.id,
      memoryOnly.id,
    ]);
    expect(first.hasMore).toBe(true);
    expect(first.cursorExpired).not.toBe(true);
    const second = page(first.lastCursor!);
    expect(second.messages.map((event) => event.id)).toEqual([
      recovered.id,
      tail.id,
    ]);
    expect(second.hasMore).toBe(false);
    expect(second.cursorExpired).not.toBe(true);
  });

  test("signals an unrecoverable gap even when the requested cursor is still durable", () => {
    const channel: Channel = {
      type: "agent:output",
      agentId: crypto.randomUUID(),
    };
    const key = channelToString(channel);
    const old = new WebSocketHub();
    const anchor = old.publish(channel, "output.chunk", {});
    const lost = old.publish(channel, "output.chunk", {});
    const retained = old.publish(channel, "output.chunk", {});
    db.delete(wsEventLog).where(eq(wsEventLog.id, lost.id)).run();

    setHub(new WebSocketHub());
    const { ws, frames } = recordingConnection();
    handleWSMessage(
      ws,
      JSON.stringify({
        type: "subscribe",
        channel: key,
        cursor: anchor.cursor,
      }),
    );
    expect(frames).toHaveLength(2);
    expect(frames[0]).toMatchObject({
      type: "message",
      message: { id: retained.id },
    });
    expect(frames[1]).toMatchObject({
      type: "subscribed",
      cursor: retained.cursor,
      cursorExpired: true,
    });
  });

  test("interleaves multiple publishers and never rewinds a durable-only cursor", async () => {
    const local = new WebSocketHub();
    const other = new WebSocketHub();
    setHub(local);
    const channel: Channel = {
      type: "agent:output",
      agentId: crypto.randomUUID(),
    };
    const key = channelToString(channel);
    const anchor = other.publish(channel, "output.chunk", {});
    const first = local.publish(channel, "output.chunk", {});
    const missing = local.publish(channel, "output.chunk", {});
    db.delete(wsEventLog).where(eq(wsEventLog.id, missing.id)).run();
    // Independent writers can reuse sequence numbers. Separate their clocks
    // to give each event a distinct protocol cursor.
    await Bun.sleep(2);
    const remote = other.publish(channel, "output.chunk", {});
    await Bun.sleep(2);
    const lastLocal = local.publish(channel, "output.chunk", {});
    const { ws, frames } = recordingConnection();
    const read = (cursor: string) => {
      handleWSMessage(
        ws,
        JSON.stringify({
          type: "backfill",
          channel: key,
          fromCursor: cursor,
          limit: 1,
        }),
      );
      const page = frames.at(-1);
      if (page?.type !== "backfill_response") throw Error("missing page");
      return page;
    };
    let cursor = anchor.cursor;
    for (const event of [first, missing, remote, lastLocal]) {
      const page = read(cursor);
      expect(page.messages.map((msg) => msg.id)).toEqual([event.id]);
      expect(page.cursorExpired).not.toBe(true);
      expect(page.hasMore).toBe(event !== lastLocal);
      cursor = page.lastCursor!;
    }
    await Bun.sleep(2);
    const latest = other.publish(channel, "output.chunk", {});
    expect(read(cursor).messages.map((msg) => msg.id)).toEqual([latest.id]);
    expect(read(latest.cursor).messages).toEqual([]);
    handleWSMessage(
      ws,
      JSON.stringify({
        type: "subscribe",
        channel: key,
        cursor: latest.cursor,
      }),
    );
    expect(frames.at(-1)).toEqual({
      type: "subscribed",
      channel: key,
      cursor: latest.cursor,
    });
  });

  for (const kind of ["subscribe", "reconnect", "backfill"] as const) {
    test(`${kind} recovers old and new process events in order despite a populated ring`, () => {
      const channel: Channel = {
        type: "agent:output",
        agentId: crypto.randomUUID(),
      };
      const key = channelToString(channel);
      const previous = new WebSocketHub();
      const anchor = previous.publish(channel, "output.chunk", {});
      const firstMissed = previous.publish(channel, "output.chunk", {});
      const hub = new WebSocketHub();
      setHub(hub);
      const secondMissed = hub.publish(channel, "output.chunk", {});
      const { ws, frames } = recordingConnection();
      const message =
        kind === "reconnect"
          ? { type: kind, cursors: { [key]: anchor.cursor } }
          : kind === "backfill"
            ? { type: kind, channel: key, fromCursor: anchor.cursor, limit: 2 }
            : { type: kind, channel: key, cursor: anchor.cursor };
      handleWSMessage(ws, JSON.stringify(message));
      const ack = frames.at(-1);
      const expected = [firstMissed.id, secondMissed.id];
      if (kind === "backfill") {
        expect(ack?.type).toBe("backfill_response");
        if (ack?.type !== "backfill_response") throw Error("missing backfill");
        expect(ack.messages.map((msg) => msg.id)).toEqual(expected);
        expect(ack.cursorExpired).not.toBe(true);
      } else {
        expect(
          frames.filter((f) => f.type === "message").map((f) => f.message.id),
        ).toEqual(expected);
        if (kind === "subscribe")
          expect(ack).toEqual({
            type: "subscribed",
            channel: key,
            cursor: secondMissed.cursor,
          });
        else
          expect(ack).toMatchObject({
            type: "reconnect_ack",
            expired: [],
            newCursors: { [key]: secondMissed.cursor },
          });
        const live = hub.publish(channel, "output.chunk", {});
        expect(frames.at(-1)).toMatchObject({
          type: "message",
          message: { id: live.id },
        });
      }
    });
  }

  for (const failure of [0, -1, "throw"] as const) {
    test(`stops a partial replay at the last delivered cursor when send returns ${failure}`, () => {
      const channel: Channel = {
        type: "workspace:conflicts",
        workspaceId: crypto.randomUUID(),
      };
      const key = channelToString(channel);
      const old = new WebSocketHub();
      const anchor = old.publish(channel, "conflict.detected", {});
      const first = old.publish(channel, "conflict.detected", {});
      const second = old.publish(channel, "conflict.detected", {});
      old.publish(channel, "conflict.detected", {});
      const hub = new WebSocketHub();
      setHub(hub);
      const { ws, frames } = recordingConnection();
      const original = ws.send;
      let attempts = 0;
      ws.send = (data) => {
        if (++attempts === 1) return original.call(ws, data);
        if (failure === "throw") throw Error("socket closed");
        if (failure === -1) original.call(ws, data);
        return failure;
      };
      handleWSMessage(
        ws,
        JSON.stringify({
          type: "subscribe",
          channel: key,
          cursor: anchor.cursor,
        }),
      );
      expect(attempts).toBe(2);
      expect(frames).toHaveLength(failure === -1 ? 2 : 1);
      expect(frames[0]).toMatchObject({
        type: "message",
        ackRequired: true,
        message: { id: first.id },
      });
      expect(ws.close).toHaveBeenCalledWith(1013, "resume_replay");
      expect(ws.data.subscriptions.get(key)).toBe(
        failure === -1 ? second.cursor : first.cursor,
      );
      expect(hub.getConnection(ws.data.connectionId)).toBeUndefined();
    });
  }

  test("scopes replay by authorization and reports retention loss", () => {
    const channel: Channel = {
      type: "agent:output",
      agentId: crypto.randomUUID(),
    };
    const key = channelToString(channel);
    const previous = new WebSocketHub();
    const removed = previous.publish(channel, "output.chunk", {});
    const retained = previous.publish(channel, "output.chunk", {});
    db.delete(wsEventLog).where(eq(wsEventLog.id, removed.id)).run();
    setHub(new WebSocketHub());
    const denied = recordingConnection(createGuestAuthContext());
    const request = JSON.stringify({
      type: "subscribe",
      channel: key,
      cursor: removed.cursor,
    });
    handleWSMessage(denied.ws, request);
    expect(denied.frames).toHaveLength(1);
    expect(denied.frames[0]).toMatchObject({
      type: "error",
      code: "WS_SUBSCRIPTION_DENIED",
    });
    const allowed = recordingConnection();
    handleWSMessage(allowed.ws, request);
    expect(allowed.frames).toHaveLength(2);
    expect(allowed.frames[0]).toMatchObject({
      type: "message",
      message: { id: retained.id },
    });
    expect(allowed.frames[1]).toMatchObject({
      type: "subscribed",
      cursorExpired: true,
      cursor: retained.cursor,
    });
    const fresh = recordingConnection();
    handleWSMessage(
      fresh.ws,
      JSON.stringify({ type: "subscribe", channel: key }),
    );
    expect(fresh.frames).toEqual([
      { type: "subscribed", channel: key, cursor: retained.cursor },
    ]);
  });

  test("defers live delivery until the final catch-up page, including intervening publications", () => {
    const channel: Channel = {
      type: "agent:output",
      agentId: crypto.randomUUID(),
    };
    const key = channelToString(channel);
    const previous = new WebSocketHub();
    const anchor = previous.publish(channel, "output.chunk", {});
    const events = db.transaction(() =>
      Array.from({ length: 1001 }, () =>
        previous.publish(channel, "output.chunk", {}),
      ),
    );
    const hub = new WebSocketHub();
    setHub(hub);
    const { ws, frames } = recordingConnection();
    handleWSMessage(
      ws,
      JSON.stringify({
        type: "subscribe",
        channel: key,
        cursor: anchor.cursor,
      }),
    );
    const continuation = frames.at(-1);
    expect(continuation).toMatchObject({
      type: "replay_continuation",
      cursor: events[999]!.cursor,
    });
    expect(ws.data.subscriptions.has(key)).toBe(false);
    const newest = hub.publish(channel, "output.chunk", {});
    expect(frames.at(-1)).toBe(continuation);
    handleWSMessage(
      ws,
      JSON.stringify({
        type: "subscribe",
        channel: key,
        cursor: events[999]!.cursor,
      }),
    );
    expect(
      frames.filter((f) => f.type === "message").map((f) => f.message.id),
    ).toEqual([...events, newest].map((e) => e.id));
    expect(frames.at(-1)).toMatchObject({
      type: "subscribed",
      cursor: newest.cursor,
    });
    expect(ws.data.subscriptions.get(key)).toBe(newest.cursor);
  });
});
