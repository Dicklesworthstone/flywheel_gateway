import { expect, test } from "bun:test";
import { Hono } from "hono";
import { sqlite } from "../db/connection";
import { registerJobHandlers } from "../jobs/handlers";
import { checkpoints } from "../routes/checkpoints";
import jobs from "../routes/jobs";
import { createCheckpoint, getCheckpoint } from "../services/checkpoint";
import {
  DEFAULT_COMPACTION_POLICY,
  getCompactionService,
} from "../services/checkpoint-compaction.service";
import {
  _clearJobService,
  initializeJobService,
} from "../services/job.service";

test("queued session export produces an importable archive and keeps transcript content out of completion events", async () => {
  const app = new Hono().route("/jobs", jobs).route("/sessions", checkpoints);
  const worker = initializeJobService();
  registerJobHandlers(worker);
  const source = crypto.randomUUID();
  const target = crypto.randomUUID();
  const secretText = "private transcript " + source;
  const state = {
    conversationHistory: ["first"],
    toolState: { step: 1 },
    tokenUsage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
  };
  await createCheckpoint(source, state);
  const saved = await createCheckpoint(
    source,
    {
      ...state,
      conversationHistory: ["first", secretText],
      toolState: { step: 2 },
    },
    { delta: true },
  );
  const submit = (sessionId: string, input: Record<string, string>) =>
    app.request("/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "session_export", sessionId, input }),
    });
  const waitForJob = async (id: string) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const job = await worker.getJob(id);
      if (job?.status === "completed" || job?.status === "failed") return job;
      await Bun.sleep(20);
    }
    throw new Error("Export did not settle");
  };
  try {
    const created = await submit(source, {});
    expect(created.status).toBe(201);
    const id = (await created.json()).data.id;
    worker.start();
    expect((await waitForJob(id)).status).toBe("completed");
    const response = await app.request("/jobs/" + id + "/output");
    expect(response.status).toBe(200);
    const archive = (await response.json()).data.output;
    expect(archive.checkpoint.id).toBe(saved.id);
    expect(archive.checkpoint.conversationHistory).toEqual([
      "first",
      secretText,
    ]);
    const imported = await app.request(
      "/sessions/" + target + "/checkpoints/import",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(archive),
      },
    );
    expect(imported.status).toBe(201);
    const recovered = await getCheckpoint((await imported.json()).data.id);
    expect(recovered?.agentId).toBe(target);
    expect(recovered?.toolState).toEqual({ step: 2 });
    const messages = sqlite
      .query<{ payload: string }, [string]>(
        "SELECT payload FROM ws_event_log WHERE message_type = 'job.completed' AND json_extract(payload, '$.jobId') = ?",
      )
      .all(id);
    expect(messages).toHaveLength(2);
    expect(messages.every((row) => !row.payload.includes(secretText))).toBe(
      true,
    );

    const wrong = await submit(target, { checkpointId: saved.id });
    const rejected = await waitForJob((await wrong.json()).data.id);
    expect(rejected.error?.code).toBe("VALIDATION_ERROR");
    expect(rejected.retry.attempts).toBe(0);
    expect(rejected.output).toBeUndefined();
  } finally {
    await worker.stop();
    _clearJobService();
  }
}, 30000);

test("queued checkpoint maintenance compacts a recoverable chain for only the selected agent", async () => {
  const app = new Hono().route("/jobs", jobs);
  const worker = initializeJobService();
  registerJobHandlers(worker);
  const compaction = getCompactionService();
  const previousPolicy = compaction.getPolicy();
  compaction.updatePolicy(DEFAULT_COMPACTION_POLICY);
  const source = crypto.randomUUID();
  const other = crypto.randomUUID();
  const state = {
    conversationHistory: ["initial"],
    toolState: { step: 1 },
    tokenUsage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
  };
  const conversationHistory = [
    ...state.conversationHistory,
    "Checkpoint contents must survive queued compaction. ".repeat(2000),
  ];
  await createCheckpoint(source, state, { compress: false });
  const delta = await createCheckpoint(
    source,
    { ...state, conversationHistory, toolState: { step: 2 } },
    { delta: true, compress: false },
  );
  const untouched = await createCheckpoint(other, state, { compress: false });
  sqlite.run("UPDATE checkpoints SET created_at = ? WHERE agent_id = ?", [
    Math.floor((Date.now() - 48 * 60 * 60 * 1000) / 1000),
    source,
  ]);
  const readState = (id: string) =>
    sqlite
      .query<{ state: string }, [string]>(
        "SELECT CAST(state AS TEXT) AS state FROM checkpoints WHERE id = ?",
      )
      .get(id)?.state;
  const beforeState = readState(delta.id);
  const otherState = readState(untouched.id);
  const submit = async (
    sessionId: string | undefined,
    input: Record<string, unknown> = {},
  ) => {
    const response = await app.request("/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "checkpoint_compact", sessionId, input }),
    });
    expect(response.status).toBe(201);
    return (await response.json()).data.id as string;
  };
  const wait = async (id: string) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const job = await worker.getJob(id);
      if (job?.status === "completed" || job?.status === "failed") return job;
      await Bun.sleep(20);
    }
    throw new Error("Checkpoint maintenance did not settle");
  };

  try {
    expect((await compaction.getStorageStats(source)).deltaCheckpoints).toBe(1);

    const cancelledId = await submit(source);
    const cancelled = await app.request(`/jobs/${cancelledId}/cancel`, {
      method: "POST",
    });
    expect(cancelled.status).toBe(200);
    worker.start();

    for (const [sessionId, input] of [
      [source, { agentId: other }],
      [undefined, {}],
      [crypto.randomUUID(), {}],
      [source, { all: true }],
    ] as const) {
      const rejected = await wait(await submit(sessionId, input));
      expect(rejected.status).toBe("failed");
      expect(rejected.error?.code).toBe("VALIDATION_ERROR");
      expect(rejected.retry.attempts).toBe(0);
    }
    expect((await worker.getJob(cancelledId))?.status).toBe("cancelled");
    expect(readState(delta.id)).toBe(beforeState);

    const id = await submit(source, { agentId: source });
    const completed = await wait(id);
    expect(completed.status).toBe("completed");
    expect(completed.progress.percentage).toBe(100);
    const result = await app.request(`/jobs/${id}/output`);
    expect(result.status).toBe(200);
    const output = (await result.json()).data.output;
    expect(output.agentId).toBe(source);
    expect(output.compacted).toBe(1);
    expect(output.deleted).toBe(0);
    expect(output.freedBytes).toBeGreaterThan(0);
    expect(output.storageBefore.deltaCheckpoints).toBe(1);
    expect(output.storageAfter.deltaCheckpoints).toBe(0);
    expect(output.storageAfter.totalCheckpoints).toBe(2);
    const restored = await getCheckpoint(delta.id);
    expect(restored?.conversationHistory).toEqual(conversationHistory);
    expect(restored?.toolState).toEqual({ step: 2 });
    expect(readState(untouched.id)).toBe(otherState);
  } finally {
    await worker.stop();
    _clearJobService();
    compaction.updatePolicy(previousPolicy);
  }
}, 30000);

test("job discovery reflects executable handlers and unsupported operations fail before state changes", async () => {
  const app = new Hono().route("/jobs", jobs);
  const worker = initializeJobService();
  registerJobHandlers(worker);
  const pending = Promise.withResolvers<Record<string, unknown>>();

  try {
    const response = await app.request("/jobs/types");
    expect(response.status).toBe(200);
    expect((await response.json()).data).toEqual([
      { type: "checkpoint_compact", supportsPause: false },
      { type: "codebase_scan", supportsPause: false },
      { type: "context_build", supportsPause: false },
      { type: "session_export", supportsPause: false },
    ]);
    const before = (await worker.listJobs({})).total;
    const unsupported = await app.request("/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "embedding_generate", input: {} }),
    });
    expect(unsupported.status).toBe(400);
    expect((await unsupported.json()).error.code).toBe("JOB_TYPE_UNAVAILABLE");
    expect((await worker.listJobs({})).total).toBe(before);

    worker.registerHandler("context_build", {
      validate: async () => ({ valid: true, errors: [] }),
      execute: async () => pending.promise,
    });
    const job = await worker.createJob({ type: "context_build", input: {} });
    worker.start();
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await worker.getJob(job.id))?.status === "running") break;
      await Bun.sleep(10);
    }
    expect((await worker.getJob(job.id))?.status).toBe("running");
    const pause = await app.request(`/jobs/${job.id}/pause`, {
      method: "POST",
    });
    expect(pause.status).toBe(409);
    expect((await pause.json()).error.code).toBe("JOB_PAUSE_UNSUPPORTED");
    expect((await worker.getJob(job.id))?.status).toBe("running");
    await worker.cancelJob(job.id);
  } finally {
    pending.resolve({});
    await worker.stop();
    _clearJobService();
  }
});
