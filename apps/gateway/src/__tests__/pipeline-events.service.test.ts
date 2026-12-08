import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { sqlite } from "../db";
import type { CreatePipelineInput } from "../models/pipeline";
import {
  clearEventStreamForTesting,
  getSseStreamBackfill,
  startEventDeliveryWorker,
  stopEventDeliveryWorker,
} from "../services/event-stream.service";
import {
  _evictPipelineCacheForTesting,
  cancelRun,
  clearAll,
  createPipeline,
  getRun,
  pauseRun,
  recoverInterruptedPipelineRuns,
  resumeRun,
  runPipeline,
  submitApproval,
} from "../services/pipeline.service";
import {
  dispatchPipelineEvents,
  type PipelineEventPayload,
  recordPipelineEvents,
  stopPipelineEventWorker,
} from "../services/pipeline-events.service";
import { readEventReplay } from "../services/ws-event-log.service";
import type { Channel } from "../ws/channels";
import { type ConnectionData, resetHub, WebSocketHub } from "../ws/hub";
import type { HubMessage } from "../ws/messages";

type Step = CreatePipelineInput["steps"][number];

const gate: Step = {
  id: "gate",
  name: "Private approval description",
  type: "approval",
  config: {
    type: "approval",
    config: {
      approvers: ["alice", "bob"],
      minApprovals: 2,
      message: "PRIVATE_APPROVAL_MESSAGE",
      timeout: 30_000,
    },
  },
};

const mark: Step = {
  id: "mark",
  name: "Private transform name",
  type: "transform",
  config: {
    type: "transform",
    config: {
      operations: [{ op: "set", path: "result", value: "PRIVATE_RESULT" }],
      outputVariable: "output",
    },
  },
};

function definition(steps: Step[]): CreatePipelineInput {
  return {
    name: "Pipeline event integration",
    trigger: { type: "manual", config: { type: "manual", config: {} } },
    retryPolicy: { maxRetries: 0, initialDelay: 1, maxDelay: 1 },
    steps,
  };
}

async function waitFor(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() >= deadline)
      throw new Error("Pipeline did not reach expected state");
    await Bun.sleep(2);
  }
}

function savedState(runId: string) {
  const row = sqlite
    .query<{ execution_state: string }, [string]>(
      "SELECT execution_state FROM pipeline_run_snapshots WHERE run_id = ?",
    )
    .get(runId)!;
  return JSON.parse(row.execution_state) as {
    approvals: Parameters<typeof recordPipelineEvents>[1];
    executionSettled?: boolean;
    owner?: unknown;
  };
}

async function atGate(runId: string): Promise<void> {
  await waitFor(() => {
    const step = getRun(runId)?.steps.find(
      (candidate) => candidate.id === "gate",
    );
    return step?.status === "running" && step.approvals !== undefined;
  });
}

function vote(
  runId: string,
  userId: string,
  decision: "approved" | "rejected" = "approved",
) {
  return submitApproval(runId, "gate", {
    userId,
    decision,
    comment: "PRIVATE_VOTER_COMMENT",
    timestamp: new Date(),
  });
}

function outbox(runId?: string) {
  return sqlite
    .query<
      {
        event_id: string;
        run_id: string;
        message_type: string;
        payload_json: string;
        all_message_id: string | null;
        run_message_id: string | null;
        lease_token: string | null;
        lease_until: number | null;
      },
      [string | null, string | null]
    >(
      "SELECT * FROM pipeline_event_outbox WHERE (? IS NULL OR run_id = ?) ORDER BY sequence",
    )
    .all(runId ?? null, runId ?? null);
}

function connect(hub: WebSocketHub, channel: Channel): HubMessage[] {
  const received: HubMessage[] = [];
  const data: ConnectionData = {
    connectionId: crypto.randomUUID(),
    connectedAt: new Date(),
    auth: { userId: "operator", isAdmin: true, workspaceIds: [] },
    subscriptions: new Map(),
    lastHeartbeat: new Date(),
    pendingAcks: new Map(),
    activeReplays: 0,
  };
  const socket = {
    data,
    send(frame: string) {
      // No visible event may escape a still-open source or receipt transaction.
      expect(sqlite.inTransaction).toBe(false);
      const value = JSON.parse(frame) as { type: string; message?: HubMessage };
      if (value.type === "message" && value.message)
        received.push(value.message);
      return frame.length;
    },
    close() {},
  } as unknown as ServerWebSocket<ConnectionData>;
  hub.addConnection(socket, data.auth);
  hub.subscribe(data.connectionId, channel);
  return received;
}

beforeEach(async () => {
  stopPipelineEventWorker();
  await stopEventDeliveryWorker();
  await clearAll();
  clearEventStreamForTesting();
  sqlite.query("DELETE FROM ws_event_log").run();
  resetHub();
  // Enable durable global capture without a background worker racing assertions.
  startEventDeliveryWorker();
  await stopEventDeliveryWorker({ preserveGatewayCapture: true });
  sqlite.exec(`CREATE TEMP TABLE IF NOT EXISTS pipeline_event_test_fault
    (kind TEXT PRIMARY KEY, enabled INTEGER NOT NULL);
    INSERT OR IGNORE INTO pipeline_event_test_fault VALUES ('admission', 0), ('ack', 0);
    UPDATE pipeline_event_test_fault SET enabled = 0;
    CREATE TEMP TRIGGER IF NOT EXISTS fail_pipeline_event_admission
      BEFORE INSERT ON pipeline_event_outbox
      WHEN (SELECT enabled FROM pipeline_event_test_fault WHERE kind = 'admission') = 1
      BEGIN SELECT RAISE(ABORT, 'injected pipeline event admission failure'); END;
    CREATE TEMP TRIGGER IF NOT EXISTS fail_pipeline_event_ack
      BEFORE UPDATE OF all_message_id ON pipeline_event_outbox
      WHEN (SELECT enabled FROM pipeline_event_test_fault WHERE kind = 'ack') = 1
      BEGIN SELECT RAISE(ABORT, 'injected pipeline event receipt failure'); END;`);
});

afterEach(async () => {
  sqlite.query("UPDATE pipeline_event_test_fault SET enabled = 0").run();
  stopPipelineEventWorker();
  await stopEventDeliveryWorker();
  await clearAll();
  clearEventStreamForTesting();
  resetHub();
});

describe("durable pipeline lifecycle events", () => {
  test("real executions publish ordered public transitions on both channels and one global event", async () => {
    const pipeline = createPipeline(definition([mark]));
    const run = await runPipeline(pipeline.id, {
      params: { secret: "PRIVATE_INPUT" },
    });
    await waitFor(() => getRun(run.id)?.status === "completed");
    const pending = outbox(run.id);
    expect(pending.map((event) => event.message_type)).toEqual([
      "pipeline.run_started",
      "pipeline.step_started",
      "pipeline.step_completed",
      "pipeline.run_progress",
      "pipeline.run_completed",
    ]);
    expect(JSON.stringify(pending)).not.toContain("PRIVATE_");
    const hub = new WebSocketHub();
    const all = connect(hub, { type: "pipeline:all" });
    const scoped = connect(hub, {
      type: "pipeline:run",
      pipelineId: pipeline.id,
      runId: run.id,
    });
    expect(all).toHaveLength(0);
    expect(dispatchPipelineEvents({ hub })).toBe(pending.length);
    expect(all.map((event) => event.type)).toEqual(
      pending.map((event) => event.message_type),
    );
    expect(scoped.map((event) => event.payload)).toEqual(
      all.map((event) => event.payload),
    );
    expect(all.at(-1)?.payload).toMatchObject({
      pipelineId: pipeline.id,
      runId: run.id,
      status: "completed",
      completedStepCount: 1,
      totalStepCount: 1,
    });
    expect(getSseStreamBackfill().events).toHaveLength(pending.length);
    expect(outbox()).toHaveLength(0);
    expect(dispatchPipelineEvents({ hub })).toBe(0);
  });

  test("approval votes and pause/resume are live transitions without checkpoint noise or private text", async () => {
    const pipeline = createPipeline(definition([gate, mark]));
    const run = await runPipeline(pipeline.id);
    await atGate(run.id);
    const before = outbox(run.id).length;
    const initialState = savedState(run.id);
    sqlite.transaction(() =>
      recordPipelineEvents(getRun(run.id)!, initialState.approvals, "running"),
    )();
    expect(outbox(run.id)).toHaveLength(before);
    expect(vote(run.id, "intruder")).toBe(false);
    expect(vote(run.id, "alice")).toBe(true);
    expect(vote(run.id, "alice")).toBe(false);
    expect(pauseRun(run.id)?.status).toBe("paused");
    await waitFor(() => savedState(run.id).executionSettled === true);
    await resumeRun(run.id);
    await atGate(run.id);
    expect(vote(run.id, "bob")).toBe(true);
    await waitFor(() => getRun(run.id)?.status === "completed");
    const events = outbox(run.id);
    const pendingApprovals = events.filter(
      (event) => event.message_type === "pipeline.approval_pending",
    );
    expect(pendingApprovals).toHaveLength(2);
    const first = JSON.parse(
      pendingApprovals[0]!.payload_json,
    ) as PipelineEventPayload;
    const resumed = JSON.parse(
      pendingApprovals[1]!.payload_json,
    ) as PipelineEventPayload;
    expect(resumed.approval?.deadline).toBe(first.approval?.deadline);
    expect(resumed.approval?.received).toBe(1);
    expect(
      events.filter(
        (event) => event.message_type === "pipeline.approval_received",
      ),
    ).toHaveLength(2);
    expect(
      events.filter((event) => event.message_type === "pipeline.run_paused"),
    ).toHaveLength(1);
    expect(
      events.filter((event) => event.message_type === "pipeline.run_resumed"),
    ).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain("PRIVATE_");
    expect(JSON.stringify(events)).not.toContain("alice");
  });

  test("approval event projection reads only checkpoints owned by the step ID", async () => {
    const pipeline = createPipeline(
      definition([{ ...gate, id: "constructor" }]),
    );
    const run = await runPipeline(pipeline.id);
    await waitFor(() => getRun(run.id)?.steps[0]?.approvals !== undefined);
    expect(
      outbox(run.id).filter(
        (event) => event.message_type === "pipeline.approval_pending",
      ),
    ).toHaveLength(1);
    for (const userId of ["alice", "bob"]) {
      expect(
        submitApproval(run.id, "constructor", {
          userId,
          decision: "approved",
          timestamp: new Date(),
        }),
      ).toBe(true);
    }
    await waitFor(() => getRun(run.id)?.status === "completed");
    expect(
      outbox(run.id).filter(
        (event) => event.message_type === "pipeline.approval_received",
      ),
    ).toHaveLength(2);
  });

  test("failed and cancelled executions publish terminal status without command output", async () => {
    const failed = createPipeline(
      definition([
        {
          id: "fail",
          name: "fail",
          type: "script",
          config: {
            type: "script",
            config: { script: "printf PRIVATE_STDERR >&2; exit 7" },
          },
        },
      ]),
    );
    const failedRun = await runPipeline(failed.id);
    await waitFor(() => getRun(failedRun.id)?.status === "failed");
    expect(outbox(failedRun.id).map((event) => event.message_type)).toContain(
      "pipeline.step_failed",
    );
    expect(outbox(failedRun.id).at(-1)?.message_type).toBe(
      "pipeline.run_failed",
    );
    expect(JSON.stringify(outbox(failedRun.id))).not.toContain(
      "PRIVATE_STDERR",
    );
    const waiting = createPipeline(definition([gate]));
    const cancelled = await runPipeline(waiting.id);
    await atGate(cancelled.id);
    await cancelRun(cancelled.id);
    await waitFor(() => savedState(cancelled.id).executionSettled === true);
    expect(
      outbox(cancelled.id).filter(
        (event) => event.message_type === "pipeline.run_cancelled",
      ),
    ).toHaveLength(1);
  });

  test("source admission failure rolls back the run and all nested event writes", async () => {
    const pipeline = createPipeline(definition([mark]));
    sqlite
      .query(
        "UPDATE pipeline_event_test_fault SET enabled = 1 WHERE kind = 'admission'",
      )
      .run();
    await expect(runPipeline(pipeline.id)).rejects.toThrow(
      "injected pipeline event admission failure",
    );
    expect(sqlite.query("SELECT id FROM pipeline_runs").all()).toHaveLength(0);
    expect(
      sqlite.query("SELECT run_id FROM pipeline_event_projections").all(),
    ).toHaveLength(0);
    expect(outbox()).toHaveLength(0);
    expect(getSseStreamBackfill().events).toHaveLength(0);
  });

  test("outbox saturation refuses step dispatch but preserves the failed run and its terminal event", async () => {
    const marker = join(
      mkdtempSync(join(tmpdir(), "pipeline-event-capacity-")),
      "dispatched",
    );
    const pipeline = createPipeline(
      definition([
        {
          id: "external",
          name: "must not dispatch",
          type: "script",
          config: {
            type: "script",
            config: {
              script: 'printf dispatched > "$PIPELINE_EVENT_MARKER"',
              env: { PIPELINE_EVENT_MARKER: marker },
            },
          },
        },
      ]),
    );
    // Leave room for the run admission but not its first step admission.
    // These unrelated events are unavailable for delivery during this test.
    sqlite.exec(`WITH RECURSIVE queued(n) AS (
      SELECT 1 UNION ALL SELECT n + 1 FROM queued WHERE n < 19999
    ) INSERT INTO pipeline_event_outbox
      (event_id, pipeline_id, run_id, message_type, payload_json, available_at, created_at)
      SELECT 'saturation-' || n, 'other-pipeline', 'other-run',
        'pipeline.run_progress', '{}', 9007199254740991, 0 FROM queued;`);
    const run = await runPipeline(pipeline.id);
    await waitFor(() => savedState(run.id).executionSettled === true);
    const saved = sqlite
      .query<{ status: string; error_message: string | null }, [string]>(
        "SELECT status, error_message FROM pipeline_runs WHERE id = ?",
      )
      .get(run.id)!;
    expect(saved.status).toBe("failed");
    expect(saved.error_message).toContain("Pipeline event outbox is full");
    expect(
      sqlite
        .query<
          {
            status: string;
            started_at: number | null;
            completed_at: number | null;
          },
          [string]
        >(
          "SELECT status, started_at, completed_at FROM pipeline_step_results WHERE run_id = ? AND step_id = 'external'",
        )
        .get(run.id),
    ).toEqual({ status: "pending", started_at: null, completed_at: null });
    expect(getRun(run.id)?.status).toBe("failed");
    expect(getRun(run.id)?.steps[0]?.startedAt).toBeUndefined();
    expect(existsSync(marker)).toBe(false);
    expect(outbox(run.id).map((event) => event.message_type)).toEqual([
      "pipeline.run_started",
      "pipeline.run_failed",
    ]);
    expect(
      sqlite
        .query<{ count: number }, []>(
          "SELECT count(*) AS count FROM pipeline_event_outbox",
        )
        .get()?.count,
    ).toBe(20001);
  });

  test("a rolled-back outer transaction cannot publish or advance the transition projection", async () => {
    const pipeline = createPipeline(definition([gate]));
    const run = await runPipeline(pipeline.id);
    await atGate(run.id);
    const before = outbox(run.id);
    const projection = sqlite
      .query("SELECT * FROM pipeline_event_projections WHERE run_id = ?")
      .get(run.id);
    expect(() =>
      sqlite.transaction(() => {
        sqlite
          .query("UPDATE pipeline_runs SET status = 'paused' WHERE id = ?")
          .run(run.id);
        recordPipelineEvents(
          { ...getRun(run.id)!, status: "paused" },
          savedState(run.id).approvals,
          "running",
        );
        expect(() => dispatchPipelineEvents()).toThrow(
          "Cannot publish uncommitted pipeline events",
        );
        throw new Error("outer admission rejected");
      })(),
    ).toThrow("outer admission rejected");
    expect(outbox(run.id)).toEqual(before);
    expect(
      sqlite
        .query("SELECT * FROM pipeline_event_projections WHERE run_id = ?")
        .get(run.id),
    ).toEqual(projection);
    expect(
      sqlite
        .query<{ status: string }, [string]>(
          "SELECT status FROM pipeline_runs WHERE id = ?",
        )
        .get(run.id)?.status,
    ).toBe("running");
  });

  test("a partial dual-channel delivery resumes after restart without duplicate fanout or global capture", async () => {
    const pipeline = createPipeline(definition([mark]));
    const run = await runPipeline(pipeline.id);
    await waitFor(() => getRun(run.id)?.status === "completed");
    const events = outbox(run.id);
    const firstId = events[0]!.event_id;
    const hub = new WebSocketHub();
    const firstLive = connect(hub, { type: "pipeline:all" });
    const publish = hub.publish.bind(hub);
    hub.publish = (...args: Parameters<WebSocketHub["publish"]>) => {
      if (args[0].type === "pipeline:run")
        throw new Error("temporary scoped delivery outage");
      return publish(...args);
    };
    expect(dispatchPipelineEvents({ hub })).toBe(0);
    expect(firstLive).toHaveLength(1);
    expect(outbox(run.id)[0]).toMatchObject({
      all_message_id: `pipeline:${firstId}:all`,
      run_message_id: null,
    });
    expect(getSseStreamBackfill().events).toHaveLength(1);
    const restarted = new WebSocketHub();
    const afterRestart = connect(restarted, { type: "pipeline:all" });
    expect(
      dispatchPipelineEvents({ hub: restarted, now: () => Date.now() + 2_000 }),
    ).toBe(events.length);
    expect(
      afterRestart.some(
        (event) => (event.payload as PipelineEventPayload).eventId === firstId,
      ),
    ).toBe(false);
    expect(getSseStreamBackfill().events).toHaveLength(events.length);
    expect(outbox()).toHaveLength(0);
    const replay = await readEventReplay({
      connectionId: "restarted",
      channel: "pipeline:all",
    });
    expect(
      replay.messages.map(
        (event) => (event.payload as PipelineEventPayload).eventId,
      ),
    ).toEqual(events.map((event) => event.event_id));
  });

  test("source receipt failure rolls back durable replay/global capture before any live fanout", async () => {
    const pipeline = createPipeline(definition([mark]));
    const run = await runPipeline(pipeline.id);
    await waitFor(() => getRun(run.id)?.status === "completed");
    const events = outbox(run.id);
    const hub = new WebSocketHub();
    const live = connect(hub, { type: "pipeline:all" });
    sqlite
      .query(
        "UPDATE pipeline_event_test_fault SET enabled = 1 WHERE kind = 'ack'",
      )
      .run();
    expect(dispatchPipelineEvents({ hub })).toBe(0);
    expect(live).toHaveLength(0);
    expect(sqlite.query("SELECT id FROM ws_event_log").all()).toHaveLength(0);
    expect(getSseStreamBackfill().events).toHaveLength(0);
    expect(outbox(run.id)[0]?.all_message_id).toBeNull();
    sqlite
      .query(
        "UPDATE pipeline_event_test_fault SET enabled = 0 WHERE kind = 'ack'",
      )
      .run();
    expect(dispatchPipelineEvents({ hub, now: () => Date.now() + 2_000 })).toBe(
      events.length,
    );
    expect(live).toHaveLength(events.length);
    expect(getSseStreamBackfill().events).toHaveLength(events.length);
  });

  test("active claims fence competing workers and expired claims are reclaimed in run order", async () => {
    const pipeline = createPipeline(definition([mark]));
    const run = await runPipeline(pipeline.id);
    await waitFor(() => getRun(run.id)?.status === "completed");
    const events = outbox(run.id);
    const now = Date.now();
    sqlite
      .query(
        "UPDATE pipeline_event_outbox SET lease_token = 'dead-worker', lease_until = ? WHERE event_id = ?",
      )
      .run(now + 1_000, events[0]!.event_id);
    const hub = new WebSocketHub();
    const live = connect(hub, { type: "pipeline:all" });
    expect(dispatchPipelineEvents({ hub, now: () => now })).toBe(0);
    expect(live).toHaveLength(0);
    expect(dispatchPipelineEvents({ hub, now: () => now + 1_001 })).toBe(
      events.length,
    );
    expect(
      live.map((event) => (event.payload as PipelineEventPayload).eventId),
    ).toEqual(events.map((event) => event.event_id));
  });

  test("startup recovery records an interrupted run's paused transition exactly once", async () => {
    const pipeline = createPipeline(definition([gate]));
    const run = await runPipeline(pipeline.id);
    await atGate(run.id);
    pauseRun(run.id);
    await waitFor(() => savedState(run.id).executionSettled === true);
    dispatchPipelineEvents();
    const state = savedState(run.id);
    delete state.owner;
    state.executionSettled = false;
    sqlite.transaction(() => {
      sqlite
        .query("UPDATE pipeline_runs SET status = 'running' WHERE id = ?")
        .run(run.id);
      sqlite
        .query(
          "UPDATE pipeline_step_results SET status = 'running' WHERE run_id = ? AND step_id = 'gate'",
        )
        .run(run.id);
      sqlite
        .query(
          "UPDATE pipeline_run_snapshots SET execution_state = ? WHERE run_id = ?",
        )
        .run(JSON.stringify(state), run.id);
      sqlite
        .query(
          "UPDATE pipeline_event_projections SET projection_json = json_set(projection_json, '$.status', 'running') WHERE run_id = ?",
        )
        .run(run.id);
    })();
    _evictPipelineCacheForTesting();
    expect(recoverInterruptedPipelineRuns()).toBe(1);
    expect(getRun(run.id)?.status).toBe("paused");
    expect(
      outbox(run.id).filter(
        (event) => event.message_type === "pipeline.run_paused",
      ),
    ).toHaveLength(1);
    expect(recoverInterruptedPipelineRuns()).toBe(0);
    expect(
      outbox(run.id).filter(
        (event) => event.message_type === "pipeline.run_paused",
      ),
    ).toHaveLength(1);
  });
});
