import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import type { BrClient } from "@flywheel/flywheel-clients";
import { sqlite } from "../db";
import type { CreatePipelineInput, PipelineRun } from "../models/pipeline";
import { createBrIssue, setBrClientForTesting } from "../services/br.service";
import { _resetMaintenanceStateForTests } from "../services/maintenance.service";
import {
  _evictPipelineCacheForTesting,
  clearAll,
  createPipeline,
  dispatchScheduledPipelines,
  getPipeline,
  listRuns,
  pauseRun,
  submitApproval,
  updatePipeline,
} from "../services/pipeline.service";
import {
  dispatchPipelineBeadEvent,
  matchesPipelineBeadEvent,
  startPipelineTriggers,
  stopPipelineTriggers,
  triggerWebhookPipeline,
} from "../services/pipeline-trigger.service";

function definition(
  trigger: CreatePipelineInput["trigger"],
): CreatePipelineInput {
  return {
    name: "Trigger workflow",
    trigger,
    steps: [
      {
        id: "mark",
        name: "Record completed execution",
        type: "transform",
        config: {
          type: "transform",
          config: {
            operations: [{ op: "set", path: "executed", value: true }],
            outputVariable: "result",
          },
        },
      },
    ],
  };
}

function webhookDefinition(): CreatePipelineInput {
  return definition({
    type: "webhook",
    config: { type: "webhook", config: {} },
  });
}

async function finish(run: PipelineRun): Promise<void> {
  const deadline = Date.now() + 3000;
  while (
    run.status === "running" ||
    (
      sqlite
        .query(`SELECT json_extract(execution_state, '$.executionSettled') AS settled
          FROM pipeline_run_snapshots WHERE run_id = ?`)
        .get(run.id) as { settled: number | null } | null
    )?.settled === 0
  ) {
    if (Date.now() > deadline) throw new Error("Pipeline did not settle");
    await Bun.sleep(1);
  }
}

function count(table: string): number {
  return (
    sqlite.query(`SELECT COUNT(*) AS count FROM ${table}`).get() as {
      count: number;
    }
  ).count;
}

beforeEach(async () => {
  await stopPipelineTriggers();
  await clearAll();
  _resetMaintenanceStateForTests();
});
afterEach(async () => {
  await stopPipelineTriggers();
  setBrClientForTesting(undefined);
  await clearAll();
  _resetMaintenanceStateForTests();
});

describe("Durable pipeline trigger admission", () => {
  test("duplicate responses retain persisted partial approval quorum", async () => {
    const input = webhookDefinition();
    input.steps = [
      {
        id: "review",
        name: "Human review",
        type: "approval",
        config: {
          type: "approval",
          config: {
            message: "Approve execution",
            approvers: ["alice", "bob"],
            minApprovals: 2,
          },
        },
      },
    ];
    const pipeline = createPipeline(input);
    const first = await triggerWebhookPipeline(pipeline.id, {
      deliveryId: "approval-event",
      payload: {},
      headers: new Headers(),
    });
    const deadline = Date.now() + 1000;
    while (first.run.steps[0]?.approvals === undefined) {
      if (Date.now() > deadline) throw new Error("Approval step did not start");
      await Bun.sleep(1);
    }
    const snapshot = sqlite
      .query(
        "SELECT execution_state FROM pipeline_run_snapshots WHERE run_id = ?",
      )
      .get(first.run.id) as { execution_state: string };
    const executionState = JSON.parse(snapshot.execution_state) as {
      owner: { id: string; pid: number; hostname: string };
      executionSettled: boolean;
    };
    expect(typeof executionState.owner.id).toBe("string");
    expect(executionState.owner.id.length).toBeGreaterThan(0);
    expect(executionState.owner.pid).toBe(process.pid);
    expect(executionState.owner.hostname).toBe(hostname());
    expect(executionState.executionSettled).toBe(false);
    const timestamp = new Date("2026-12-01T12:00:00Z");
    expect(
      submitApproval(first.run.id, "review", {
        userId: "alice",
        decision: "approved",
        timestamp,
      }),
    ).toBe(true);
    const duplicate = await triggerWebhookPipeline(pipeline.id, {
      deliveryId: "approval-event",
      payload: {},
      headers: new Headers(),
    });
    expect(duplicate.duplicate).toBe(true);
    expect(duplicate.run.status).toBe("running");
    expect(duplicate.run.steps[0]?.approvals).toEqual([
      { userId: "alice", decision: "approved", timestamp },
    ]);
    expect(count("pipeline_runs")).toBe(1);
  });

  test("binds a real execution and immutable snapshot to one durable delivery", async () => {
    const input = webhookDefinition();
    const credential = crypto.randomUUID();
    input.trigger.config = {
      type: "webhook",
      config: {
        secret: credential,
        payloadMapping: { taskTitle: "$.task.title", first: "items[0].name" },
      },
    };
    const pipeline = createPipeline(input);
    const payload = {
      task: { title: "Implement feature" },
      items: [{ name: "source.ts" }],
    };
    await expect(
      triggerWebhookPipeline(pipeline.id, {
        deliveryId: "delivery-1",
        payload,
        headers: new Headers(),
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(count("pipeline_runs")).toBe(0);
    const headers = new Headers({ "X-Pipeline-Webhook-Token": credential });
    const first = await triggerWebhookPipeline(pipeline.id, {
      deliveryId: "delivery-1",
      payload,
      headers,
    });
    expect(first.duplicate).toBe(false);
    await finish(first.run);
    expect(first.run.status).toBe("completed");
    expect(first.run.context["taskTitle"]).toBe("Implement feature");
    expect(first.run.context["first"]).toBe("source.ts");
    expect(count("pipeline_run_snapshots")).toBe(1);
    _evictPipelineCacheForTesting();
    const duplicate = await triggerWebhookPipeline(pipeline.id, {
      deliveryId: "delivery-1",
      payload: { items: payload.items, task: payload.task },
      headers,
    });
    expect(duplicate.duplicate).toBe(true);
    expect(duplicate.run.id).toBe(first.run.id);
    expect(duplicate.run.status).toBe("completed");
    expect(count("pipeline_runs")).toBe(1);
    expect(count("pipeline_trigger_receipts")).toBe(1);
    await expect(
      triggerWebhookPipeline(pipeline.id, {
        deliveryId: "delivery-1",
        payload: { task: { title: "Different" } },
        headers,
      }),
    ).rejects.toMatchObject({ code: "TRIGGER_DELIVERY_CONFLICT", status: 409 });
  });

  test("duplicates require current credentials but retain original payload mapping and version", async () => {
    const pipeline = createPipeline(webhookDefinition());
    const first = await triggerWebhookPipeline(pipeline.id, {
      deliveryId: "stable",
      payload: { value: "original" },
      headers: new Headers(),
    });
    await finish(first.run);
    const credential = crypto.randomUUID();
    updatePipeline(pipeline.id, {
      expectedVersion: 1,
      trigger: {
        config: {
          type: "webhook",
          config: {
            secret: credential,
            payloadMapping: { newerField: "notInOriginalDelivery" },
          },
        },
      },
    });
    await expect(
      triggerWebhookPipeline(pipeline.id, {
        deliveryId: "stable",
        payload: { value: "original" },
        headers: new Headers(),
      }),
    ).rejects.toMatchObject({ status: 403 });
    const repeated = await triggerWebhookPipeline(pipeline.id, {
      deliveryId: "stable",
      payload: { value: "original" },
      headers: new Headers({ "X-Pipeline-Webhook-Token": credential }),
    });
    expect(repeated.run.pipelineVersion).toBe(1);
    expect(repeated.run.id).toBe(first.run.id);
    expect(count("pipeline_runs")).toBe(1);
  });

  test("a receipt write failure rolls back run and snapshot before external execution", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flywheel-trigger-rollback-"));
    const marker = join(directory, "marker.txt");
    const input = webhookDefinition();
    input.steps = [
      {
        id: "effect",
        name: "External effect",
        type: "script",
        config: {
          type: "script",
          config: { script: 'printf x >> "$MARKER"', env: { MARKER: marker } },
        },
      },
    ];
    const pipeline = createPipeline(input);
    sqlite.exec(`CREATE TRIGGER reject_pipeline_delivery BEFORE INSERT ON pipeline_trigger_receipts
      BEGIN SELECT RAISE(ABORT, 'receipt write rejected'); END`);
    try {
      await expect(
        triggerWebhookPipeline(pipeline.id, {
          deliveryId: "retryable",
          payload: {},
          headers: new Headers(),
        }),
      ).rejects.toThrow("receipt write rejected");
      expect(count("pipeline_runs")).toBe(0);
      expect(count("pipeline_run_snapshots")).toBe(0);
      expect(count("pipeline_trigger_receipts")).toBe(0);
      expect(await Bun.file(marker).exists()).toBe(false);
    } finally {
      sqlite.exec("DROP TRIGGER reject_pipeline_delivery");
    }
    const admitted = await triggerWebhookPipeline(pipeline.id, {
      deliveryId: "retryable",
      payload: {},
      headers: new Headers(),
    });
    await finish(admitted.run);
    expect(readFileSync(marker, "utf8")).toBe("x");
  });

  test("finishing an old run cannot overwrite a new definition or its trigger settings", async () => {
    const input = webhookDefinition();
    input.steps.unshift({
      id: "delay",
      name: "Brief wait",
      type: "wait",
      config: {
        type: "wait",
        config: { mode: "duration", duration: 20, timeout: 1000 },
      },
    });
    const pipeline = createPipeline(input);
    const first = await triggerWebhookPipeline(pipeline.id, {
      deliveryId: "editing",
      payload: {},
      headers: new Headers(),
    });
    const changed = updatePipeline(pipeline.id, {
      expectedVersion: 1,
      name: "New definition",
      trigger: { enabled: false },
    });
    expect(changed?.version).toBe(2);
    await finish(first.run);
    expect(getPipeline(pipeline.id)).toMatchObject({
      name: "New definition",
      version: 2,
      trigger: { enabled: false },
      stats: { totalRuns: 1, successfulRuns: 1 },
    });
    expect(() =>
      updatePipeline(pipeline.id, { expectedVersion: 1, name: "Stale edit" }),
    ).toThrow("changed since");
    expect(getPipeline(pipeline.id)?.name).toBe("New definition");
  });
});

describe("Pipeline schedule admission", () => {
  function scheduled(): ReturnType<typeof createPipeline> {
    return createPipeline(
      definition({
        type: "schedule",
        config: {
          type: "schedule",
          config: { cron: "* * * * *", timezone: "UTC" },
        },
      }),
    );
  }
  const now = new Date("2026-12-01T12:00:10Z");
  const due = new Date("2026-12-01T12:00:00Z");

  function setDue(pipelineId: string, occurrence: Date): void {
    sqlite
      .transaction(() => {
        sqlite
          .query(
            "UPDATE pipeline_schedules SET next_run_at = ? WHERE pipeline_id = ?",
          )
          .run(occurrence.getTime(), pipelineId);
        sqlite
          .query("UPDATE pipelines SET next_trigger_at = ? WHERE id = ?")
          .run(occurrence.getTime(), pipelineId);
      })
      .immediate();
  }

  test("one due occurrence advances past now and repeated scheduler passes do not duplicate it", async () => {
    const pipeline = scheduled();
    setDue(pipeline.id, due);
    const first = await dispatchScheduledPipelines(now);
    expect(first).toHaveLength(1);
    expect(await dispatchScheduledPipelines(now)).toEqual([]);
    const run = first[0]!;
    await finish(run);
    expect(run.triggeredBy).toEqual({
      type: "schedule",
      id: due.toISOString(),
    });
    expect(run.context["scheduledAt"]).toBe(due.toISOString());
    expect(getPipeline(pipeline.id)?.trigger.nextTriggerAt?.toISOString()).toBe(
      "2026-12-01T12:01:00.000Z",
    );
    expect(
      sqlite
        .query(
          "SELECT run_count, last_run_id FROM pipeline_schedules WHERE pipeline_id = ?",
        )
        .get(pipeline.id),
    ).toEqual({ run_count: 1, last_run_id: run.id });
    expect(count("pipeline_trigger_receipts")).toBe(0);
  });

  test("missed slots coalesce into one run, and disabled recovery snapshots cannot dispatch", async () => {
    const pipeline = scheduled();
    const overdue = new Date(due.getTime() - 3600_000);
    setDue(pipeline.id, overdue);
    const first = await dispatchScheduledPipelines(now);
    expect(first).toHaveLength(1);
    const run = first[0]!;
    await finish(run);
    expect(run.triggeredBy.id).toBe(overdue.toISOString());
    expect(run.context["scheduledAt"]).toBe(overdue.toISOString());
    expect(await dispatchScheduledPipelines(now)).toEqual([]);
    expect(count("pipeline_runs")).toBe(1);
    expect(getPipeline(pipeline.id)?.trigger.nextTriggerAt?.toISOString()).toBe(
      "2026-12-01T12:01:00.000Z",
    );
    sqlite
      .query(
        "UPDATE pipelines SET enabled = 0, trigger_enabled = 0 WHERE id = ?",
      )
      .run(pipeline.id);
    setDue(pipeline.id, due);
    expect(await dispatchScheduledPipelines(now)).toEqual([]);
    expect(count("pipeline_runs")).toBe(1);
  });

  test("active and interrupted runs prevent overlapping scheduled work", async () => {
    const input = definition({
      type: "schedule",
      config: { type: "schedule", config: { cron: "* * * * *" } },
    });
    input.steps = [
      {
        id: "wait",
        name: "Long work",
        type: "wait",
        config: {
          type: "wait",
          config: { mode: "duration", duration: 30_000, timeout: 60_000 },
        },
      },
    ];
    const pipeline = createPipeline(input);
    setDue(pipeline.id, due);
    const first = await dispatchScheduledPipelines(now);
    expect(first).toHaveLength(1);
    const run = first[0]!;
    expect(
      await dispatchScheduledPipelines(new Date(now.getTime() + 60_000)),
    ).toEqual([]);
    pauseRun(run.id);
    expect(
      await dispatchScheduledPipelines(new Date(now.getTime() + 120_000)),
    ).toEqual([]);
    expect(count("pipeline_runs")).toBe(1);
  });
});

describe("Gateway bead triggers", () => {
  const bead = {
    id: "bd-trigger",
    title: "Critical task",
    issue_type: "bug",
    priority: 1,
    labels: ["backend", "urgent"],
    updated_at: "2026-12-01T12:00:00.000Z",
  };
  const config = {
    events: ["created" as const],
    beadType: ["bug"],
    beadPriority: [0, 1],
    beadLabels: ["backend", "urgent"],
  };

  test("combines event/type/priority and all requested label filters", () => {
    expect(matchesPipelineBeadEvent(config, { type: "created", bead })).toBe(
      true,
    );
    expect(matchesPipelineBeadEvent(config, { type: "closed", bead })).toBe(
      false,
    );
    expect(
      matchesPipelineBeadEvent(config, {
        type: "created",
        bead: { ...bead, priority: 2 },
      }),
    ).toBe(false);
    expect(
      matchesPipelineBeadEvent(config, {
        type: "created",
        bead: { ...bead, labels: ["backend"] },
      }),
    ).toBe(false);
  });

  test("live BR mutations execute matching pipelines and stable event redelivery deduplicates", async () => {
    const pipeline = createPipeline(
      definition({
        type: "bead_event",
        config: { type: "bead_event", config },
      }),
    );
    setBrClientForTesting({ create: async () => bead } as unknown as BrClient);
    startPipelineTriggers();
    await createBrIssue({ title: bead.title });
    const run = listRuns(pipeline.id).runs[0]!;
    expect(run).toBeDefined();
    await finish(run);
    expect(run.context["bead"]).toMatchObject({ id: bead.id });
    await createBrIssue({ title: bead.title });
    expect(listRuns(pipeline.id).total).toBe(1);
    const nonmatching = await dispatchPipelineBeadEvent({
      id: "other-event",
      type: "closed",
      bead,
    });
    expect(nonmatching).toEqual([]);
    await stopPipelineTriggers();
    setBrClientForTesting({
      create: async () => ({ ...bead, id: "bd-after-stop" }),
    } as unknown as BrClient);
    await createBrIssue({ title: bead.title });
    expect(listRuns(pipeline.id).total).toBe(1);
  });
});

test("independent gateway processes execute one webhook delivery and preserve its receipt after restart", async () => {
  const directory = mkdtempSync(join(tmpdir(), "flywheel-trigger-processes-"));
  const databasePath = join(directory, "gateway.db");
  const markerPath = join(directory, "executions.txt");
  const pipelineModule = new URL(
    "../services/pipeline.service.ts",
    import.meta.url,
  ).pathname;
  const triggerModule = new URL(
    "../services/pipeline-trigger.service.ts",
    import.meta.url,
  ).pathname;
  const dbModule = new URL("../db/index.ts", import.meta.url).pathname;
  const prelude = `
    import * as p from ${JSON.stringify(pipelineModule)};
    import * as t from ${JSON.stringify(triggerModule)};
    import {sqlite} from ${JSON.stringify(dbModule)};
    const result = value => { console.log('RESULT ' + JSON.stringify(value)); process.exit(0); };
    const wait = async check => { const end=Date.now()+5000; while(!check()){if(Date.now()>end) throw Error('timeout'); await Bun.sleep(1);} };
  `;
  async function child(source: string): Promise<Record<string, unknown>> {
    const handle = Bun.spawn([process.execPath, "-e", prelude + source], {
      env: {
        ...process.env,
        NODE_ENV: "test",
        DB_FILE_NAME: databasePath,
        LOG_LEVEL: "silent",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      handle.exited,
      new Response(handle.stdout).text(),
      new Response(handle.stderr).text(),
    ]);
    if (code !== 0) throw new Error(`Child failed: ${stderr}\n${stdout}`);
    const line = stdout
      .split("\n")
      .find((entry) => entry.startsWith("RESULT "));
    if (!line) throw new Error(`Missing child result: ${stdout}`);
    return JSON.parse(line.slice(7)) as Record<string, unknown>;
  }
  const input = webhookDefinition();
  input.steps = [
    {
      id: "effect",
      name: "One external effect",
      type: "script",
      config: {
        type: "script",
        config: {
          script: 'printf x >> "$MARKER_PATH"',
          env: { MARKER_PATH: markerPath },
        },
      },
    },
  ];
  const setup = await child(
    `const pipeline = p.createPipeline(${JSON.stringify(input)}); result({id:pipeline.id});`,
  );
  const delivery = `await t.triggerWebhookPipeline(${JSON.stringify(setup["id"])}, {deliveryId:'shared-delivery',payload:{message:'once'},headers:new Headers()})`;
  const source = `
    const admission = ${delivery};
    await wait(() => {
      const row = sqlite.query("SELECT r.status, json_extract(s.execution_state, '$.executionSettled') AS settled FROM pipeline_runs r JOIN pipeline_run_snapshots s ON s.run_id = r.id WHERE r.id = ?").get(admission.run.id);
      return row?.status === 'completed' && row.settled === 1;
    });
    result({started:admission.duplicate?0:1,runId:admission.run.id});
  `;
  const outcomes = await Promise.all([child(source), child(source)]);
  expect(
    outcomes.reduce((total, item) => total + Number(item["started"]), 0),
  ).toBe(1);
  expect(outcomes[0]?.["runId"]).toBe(outcomes[1]?.["runId"]);
  expect(readFileSync(markerPath, "utf8")).toBe("x");
  const restarted = await child(
    `const admission=${delivery}; result({duplicate:admission.duplicate,runId:admission.run.id,receipts:sqlite.query('SELECT COUNT(*) AS n FROM pipeline_trigger_receipts').get().n,snapshots:sqlite.query('SELECT COUNT(*) AS n FROM pipeline_run_snapshots').get().n});`,
  );
  expect(restarted).toMatchObject({
    duplicate: true,
    runId: outcomes[0]?.["runId"],
    receipts: 1,
    snapshots: 1,
  });
  expect(readFileSync(markerPath, "utf8")).toBe("x");
});
