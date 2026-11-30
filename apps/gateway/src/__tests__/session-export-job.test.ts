import { expect, test } from "bun:test";
import { Hono } from "hono";
import { sqlite } from "../db/connection";
import { registerJobHandlers } from "../jobs/handlers";
import { checkpoints } from "../routes/checkpoints";
import jobs from "../routes/jobs";
import { createCheckpoint, getCheckpoint } from "../services/checkpoint";
import { _clearJobService, initializeJobService } from "../services/job.service";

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
  const saved = await createCheckpoint(source, { ...state, conversationHistory: ["first", secretText], toolState: { step: 2 } }, { delta: true });
  const submit = (sessionId: string, input: Record<string, string>) => app.request("/jobs", {
    method: "POST", headers: { "Content-Type": "application/json" },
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
    expect(archive.checkpoint.conversationHistory).toEqual(["first", secretText]);
    const imported = await app.request("/sessions/" + target + "/checkpoints/import", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(archive),
    });
    expect(imported.status).toBe(201);
    const recovered = await getCheckpoint((await imported.json()).data.id);
    expect(recovered?.agentId).toBe(target);
    expect(recovered?.toolState).toEqual({ step: 2 });
    const messages = sqlite.query<{ payload: string }, [string]>("SELECT payload FROM ws_event_log WHERE message_type = 'job.completed' AND json_extract(payload, '$.jobId') = ?").all(id);
    expect(messages).toHaveLength(2);
    expect(messages.every(row => !row.payload.includes(secretText))).toBe(true);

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
