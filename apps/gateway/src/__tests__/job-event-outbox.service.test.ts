import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { sqlite } from "../db/connection";
import {
  clearEventStreamForTesting,
  getSseStreamBackfill,
  startEventDeliveryWorker,
  stopEventDeliveryWorker,
} from "../services/event-stream.service";
import {
  appendJobEvent,
  cleanupDeliveredJobEvents,
  drainJobEvents,
} from "../services/job-event-outbox.service";
import type { Job } from "../types/job.types";
import { resetHub, WebSocketHub } from "../ws/hub";

function job(id = crypto.randomUUID(), sessionId?: string): Job {
  return {
    id,
    type: "codebase_scan",
    status: "running",
    priority: 1,
    input: {},
    progress: { current: 0, total: 100, percentage: 0, message: "Running" },
    createdAt: new Date(),
    retry: { attempts: 0, maxAttempts: 0, backoffMs: 0 },
    metadata: {},
    ...(sessionId && { sessionId }),
  };
}

function rows() {
  return sqlite
    .query<
      {
        id: string;
        job_id: string;
        event_type: string;
        payload_json: string;
        jobs_delivered_at: number | null;
        session_delivered_at: number | null;
        delivered_at: number | null;
        lease_owner: string | null;
        next_attempt_at: number;
        attempts: number;
      },
      []
    >("SELECT * FROM job_event_outbox ORDER BY sequence")
    .all();
}

function replay() {
  return sqlite
    .query<{ id: string; channel: string; message_type: string }, []>(
      "SELECT id, channel, message_type FROM ws_event_log ORDER BY rowid",
    )
    .all();
}

function fault(kind: string, enabled: boolean): void {
  sqlite
    .query("UPDATE job_event_test_fault SET enabled = ? WHERE kind = ?")
    .run(enabled ? 1 : 0, kind);
}

beforeEach(async () => {
  await stopEventDeliveryWorker();
  clearEventStreamForTesting();
  sqlite.exec("DELETE FROM job_event_outbox; DELETE FROM ws_event_log;");
  resetHub();
  startEventDeliveryWorker();
  await stopEventDeliveryWorker({ preserveGatewayCapture: true });
  sqlite.exec(`CREATE TEMP TABLE IF NOT EXISTS job_event_test_fault
    (kind TEXT PRIMARY KEY, enabled INTEGER NOT NULL);
    INSERT OR IGNORE INTO job_event_test_fault VALUES ('admission', 0), ('jobs_ack', 0), ('session_ack', 0);
    UPDATE job_event_test_fault SET enabled = 0;
    CREATE TEMP TRIGGER IF NOT EXISTS fail_job_event_admission
      BEFORE INSERT ON job_event_outbox
      WHEN (SELECT enabled FROM job_event_test_fault WHERE kind = 'admission') = 1
      BEGIN SELECT RAISE(ABORT, 'injected job event admission failure'); END;
    CREATE TEMP TRIGGER IF NOT EXISTS fail_job_event_jobs_ack
      BEFORE UPDATE OF jobs_delivered_at ON job_event_outbox
      WHEN (SELECT enabled FROM job_event_test_fault WHERE kind = 'jobs_ack') = 1
      BEGIN SELECT RAISE(ABORT, 'injected job event jobs receipt failure'); END;
    CREATE TEMP TRIGGER IF NOT EXISTS fail_job_event_session_ack
      BEFORE UPDATE OF session_delivered_at ON job_event_outbox
      WHEN (SELECT enabled FROM job_event_test_fault WHERE kind = 'session_ack') = 1
      BEGIN SELECT RAISE(ABORT, 'injected job event session receipt failure'); END;`);
});

afterEach(async () => {
  sqlite.query("UPDATE job_event_test_fault SET enabled = 0").run();
  await stopEventDeliveryWorker();
  clearEventStreamForTesting();
  resetHub();
});

describe("durable job event outbox", () => {
  test("requires a state transaction and rolls back source changes on admission failure", () => {
    const saved = job();
    expect(() => appendJobEvent("job.created", saved, {})).toThrow(
      "transaction",
    );
    fault("admission", true);
    expect(() =>
      sqlite.transaction(() => {
        sqlite
          .query(
            "INSERT INTO jobs (id, type, input, created_at) VALUES (?, ?, '{}', ?)",
          )
          .run(saved.id, saved.type, Date.now() / 1_000);
        appendJobEvent("job.created", saved, {});
      })(),
    ).toThrow("injected job event admission failure");
    expect(
      sqlite.query("SELECT id FROM jobs WHERE id = ?").get(saved.id),
    ).toBeNull();
    expect(rows()).toHaveLength(0);
    expect(replay()).toHaveLength(0);
  });

  test("delivers one frozen event per destination and one global capture", () => {
    const saved = job("snapshot", "session-a");
    const data = { result: "original" };
    sqlite.transaction(() => appendJobEvent("job.completed", saved, data))();
    data.result = "changed later";
    saved.status = "cancelled";
    const id = rows()[0]!.id;
    expect(drainJobEvents()).toBe(1);
    expect(rows()[0]).toMatchObject({ attempts: 1, lease_owner: null });
    expect(rows()[0]!.delivered_at).not.toBeNull();
    expect(replay().map((event) => event.id)).toEqual([
      `job-event:${id}:jobs`,
      `job-event:${id}:session`,
    ]);
    const captured = getSseStreamBackfill().events;
    expect(captured).toHaveLength(1);
    expect(JSON.parse(rows()[0]!.payload_json)).toMatchObject({
      result: "original",
      status: "running",
    });
    expect(drainJobEvents()).toBe(0);
    expect(replay()).toHaveLength(2);
  });

  test("receipt failure rolls back replay and global capture with bounded retry backoff", () => {
    sqlite.transaction(() => appendJobEvent("job.started", job(), {}))();
    fault("jobs_ack", true);
    const now = Date.now();
    expect(drainJobEvents({ now: () => now })).toBe(0);
    expect(replay()).toHaveLength(0);
    expect(getSseStreamBackfill().events).toHaveLength(0);
    expect(rows()[0]).toMatchObject({
      jobs_delivered_at: null,
      lease_owner: null,
      attempts: 1,
      next_attempt_at: now + 250,
    });
    expect(drainJobEvents({ now: () => now })).toBe(0);
    expect(rows()[0]!.attempts).toBe(1);
    fault("jobs_ack", false);
    expect(drainJobEvents({ now: () => now + 250 })).toBe(1);
    expect(replay()).toHaveLength(1);
  });

  test("restart resumes only missing destinations and preserves each job's event order", () => {
    const saved = job("ordered", "session-b");
    sqlite.transaction(() => {
      appendJobEvent("job.started", saved, {});
      appendJobEvent("job.completed", { ...saved, status: "completed" }, {});
      appendJobEvent("job.completed", job("independent"), {});
    })();
    fault("session_ack", true);
    const now = Date.now();
    expect(drainJobEvents({ now: () => now })).toBe(1);
    expect(rows()[0]!.jobs_delivered_at).not.toBeNull();
    expect(rows()[0]!.session_delivered_at).toBeNull();
    expect(rows()[1]!.attempts).toBe(0);
    expect(replay()).toHaveLength(2);
    expect(getSseStreamBackfill().events).toHaveLength(2);
    resetHub();
    fault("session_ack", false);
    expect(
      drainJobEvents({ hub: new WebSocketHub(), now: () => now + 250 }),
    ).toBe(2);
    expect(replay().map((event) => event.channel)).toEqual([
      "system:jobs",
      "system:jobs",
      "session:job:session-b",
      "system:jobs",
      "session:job:session-b",
    ]);
    expect(new Set(replay().map((event) => event.id)).size).toBe(5);
    expect(getSseStreamBackfill().events).toHaveLength(3);
  });

  test("another dispatcher respects a live lease and recovers an expired lease", () => {
    sqlite.transaction(() => appendJobEvent("job.started", job(), {}))();
    const now = Date.now();
    sqlite
      .query(
        "UPDATE job_event_outbox SET lease_owner = 'other', lease_until = ?",
      )
      .run(now + 500);
    expect(drainJobEvents({ hub: new WebSocketHub(), now: () => now })).toBe(0);
    expect(replay()).toHaveLength(0);
    expect(
      drainJobEvents({ hub: new WebSocketHub(), now: () => now + 500 }),
    ).toBe(1);
    expect(replay()).toHaveLength(1);
  });

  test("a failure after durable acceptance cannot publish the same destination twice", () => {
    sqlite.transaction(() => appendJobEvent("job.completed", job(), {}))();
    const hub = new WebSocketHub();
    const publish = hub.publish.bind(hub);
    const failure = spyOn(hub, "publish").mockImplementation((...args) => {
      publish(...args);
      throw new Error("injected fanout failure after receipt committed");
    });
    try {
      expect(drainJobEvents({ hub })).toBe(0);
      expect(rows()[0]!.delivered_at).not.toBeNull();
      expect(replay()).toHaveLength(1);
      expect(drainJobEvents({ hub: new WebSocketHub() })).toBe(0);
      expect(replay()).toHaveLength(1);
      expect(getSseStreamBackfill().events).toHaveLength(1);
    } finally {
      failure.mockRestore();
    }
  });

  test("expired callbacks cannot acknowledge or fan out, and the event remains retryable", () => {
    sqlite.transaction(() => appendJobEvent("job.started", job(), {}))();
    let now = Date.now();
    const before = now;
    let reads = 0;
    expect(
      drainJobEvents({
        now: () => {
          if (++reads > 1) now = before + 30_001;
          return now;
        },
      }),
    ).toBe(0);
    expect(rows()[0]!.delivered_at).toBeNull();
    expect(replay()).toHaveLength(0);
    expect(drainJobEvents({ now: () => before + 60_000 })).toBe(1);
  });

  test("a drain has a fixed batch bound and retention never removes pending evidence", () => {
    sqlite.transaction(() => {
      for (let index = 0; index < 105; index++)
        appendJobEvent("job.started", job(`batch-${index}`), {});
    })();
    expect(drainJobEvents()).toBe(100);
    cleanupDeliveredJobEvents(Date.now() + 1);
    expect(rows()).toHaveLength(5);
    expect(rows().every((row) => row.delivered_at === null)).toBe(true);
    expect(drainJobEvents()).toBe(5);
  });
});
