import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BrIssue, createBrClient } from "@flywheel/flywheel-clients";
import { Hono } from "hono";
import { sqlite } from "../db";
import type { CreatePipelineInput, PipelineRun } from "../models/pipeline";
import { createBeadsRoutes } from "../routes/beads";
import { pipelines } from "../routes/pipelines";
import {
  createBrIssue,
  getBrMutationCaptureReceipt,
  setBrClientForTesting,
} from "../services/br.service";
import {
  ensureBrEventStorage,
  getBrEventDeliveryStatus,
} from "../services/br-event-outbox.service";
import {
  _resetMaintenanceStateForTests,
  enterMaintenance,
  exitMaintenance,
} from "../services/maintenance.service";
import {
  clearAll,
  createPipeline,
  deletePipeline,
  listRuns,
  updatePipeline,
} from "../services/pipeline.service";
import {
  drainPendingBeadDeliveries,
  startPipelineTriggers,
  stopPipelineTriggers,
} from "../services/pipeline-trigger.service";

const sourceRoot = "/work/bead-source";

function issue(id = "bd-durable"): BrIssue {
  return {
    id,
    title: "Deliver the committed mutation",
    status: "open",
    priority: 1,
    issue_type: "task",
    labels: ["backend"],
    created_at: "2026-12-01T13:00:00.000Z",
    updated_at: "2026-12-01T13:00:00.000Z",
  };
}

function definition(projectRoot?: string): CreatePipelineInput {
  return {
    name: "Durable bead workflow",
    trigger: {
      type: "bead_event",
      config: {
        type: "bead_event",
        config: { events: ["created"], ...(projectRoot && { projectRoot }) },
      },
    },
    steps: [
      {
        id: "record",
        name: "Record the event",
        type: "transform",
        config: {
          type: "transform",
          config: {
            operations: [{ op: "set", path: "delivered", value: true }],
            outputVariable: "result",
          },
        },
      },
    ],
  };
}

function client(run: () => BrIssue | Promise<BrIssue> = () => issue()): void {
  setBrClientForTesting(
    createBrClient({
      runner: {
        run: async () => ({
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify(await run()),
        }),
      },
    }),
  );
}

async function waitFor(check: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 4000;
  while (!(await check())) {
    if (Date.now() > deadline)
      throw new Error("Timed out waiting for durable bead delivery");
    await Bun.sleep(5);
  }
}

async function settled(run: PipelineRun): Promise<void> {
  await waitFor(() => {
    const row = sqlite
      .query(`SELECT r.status, json_extract(s.execution_state, '$.executionSettled') AS settled
      FROM pipeline_runs r JOIN pipeline_run_snapshots s ON s.run_id = r.id WHERE r.id = ?`)
      .get(run.id) as { status: string; settled: number } | null;
    return row?.status === "completed" && row.settled === 1;
  });
}

beforeEach(async () => {
  await stopPipelineTriggers();
  await clearAll();
  _resetMaintenanceStateForTests();
  ensureBrEventStorage();
  sqlite.exec(
    "DELETE FROM pipeline_bead_deliveries; DELETE FROM br_mutation_events; DELETE FROM br_mutation_intents;",
  );
});

afterEach(async () => {
  await stopPipelineTriggers();
  setBrClientForTesting(undefined);
  _resetMaintenanceStateForTests();
  sqlite.exec(
    "DROP TRIGGER IF EXISTS outbox_capture_failure; DROP TRIGGER IF EXISTS outbox_intent_failure; DROP TRIGGER IF EXISTS outbox_admission_failure; DROP TRIGGER IF EXISTS outbox_ack_failure;",
  );
  await clearAll();
});

describe("durable Gateway bead delivery", () => {
  test("captures without a subscriber, freezes matching project targets and preserves the original snapshot", async () => {
    const matching = createPipeline(definition(sourceRoot));
    const allProjects = createPipeline(definition());
    const other = createPipeline(definition("/work/another-project"));
    const original = issue();
    client(() => original);
    const result = await createBrIssue(
      { title: original.title },
      { cwd: sourceRoot },
    );
    const receipt = getBrMutationCaptureReceipt(result);
    expect(receipt?.status).toBe("recorded");
    expect(getBrEventDeliveryStatus().summary.pending).toBe(2);
    expect(listRuns(matching.id).total).toBe(0);
    original.title = "Changed after capture";
    const deliveries = await drainPendingBeadDeliveries();
    expect(deliveries).toHaveLength(2);
    for (const delivery of deliveries) await settled(delivery.run);
    expect(listRuns(matching.id).runs[0]?.context["bead"]).toMatchObject({
      title: "Deliver the committed mutation",
    });
    expect(listRuns(allProjects.id).total).toBe(1);
    expect(listRuns(other.id).total).toBe(0);
    expect(getBrEventDeliveryStatus().summary).toEqual({
      pending: 0,
      admitted: 2,
      skipped: 0,
      unconfirmedMutations: 0,
    });
    const response = await new Hono()
      .route("/pipelines", pipelines)
      .request(`/pipelines/bead-deliveries?pipelineId=${matching.id}`);
    expect(response.status).toBe(200);
    const filtered = (await response.json()).data;
    expect(filtered.summary.admitted).toBe(1);
    expect(filtered.deliveries).toHaveLength(1);
    expect(filtered.deliveries[0].pipelineId).toBe(matching.id);
    expect(await drainPendingBeadDeliveries()).toEqual([]);
  });

  test("maintenance retains captured work and the background drain resumes after maintenance", async () => {
    const pipeline = createPipeline(definition());
    client();
    startPipelineTriggers();
    enterMaintenance();
    const result = await createBrIssue(
      { title: "During maintenance" },
      { cwd: sourceRoot },
    );
    expect(getBrMutationCaptureReceipt(result)?.status).toBe("recorded");
    expect(listRuns(pipeline.id).total).toBe(0);
    expect(getBrEventDeliveryStatus().summary.pending).toBe(1);
    exitMaintenance();
    await waitFor(() => listRuns(pipeline.id).total === 1);
    await settled(listRuns(pipeline.id).runs[0]!);
    expect(getBrEventDeliveryStatus().summary.admitted).toBe(1);
  });

  test("a dry run never records or delivers a mutation", async () => {
    const pipeline = createPipeline(definition());
    client();
    startPipelineTriggers();
    const result = await createBrIssue({ title: "Preview", dryRun: true });
    expect(getBrMutationCaptureReceipt(result)).toBeUndefined();
    expect(getBrEventDeliveryStatus().mutations).toEqual([]);
    expect(listRuns(pipeline.id).total).toBe(0);
  });

  test("an intent write failure prevents the external command from starting", async () => {
    createPipeline(definition());
    let calls = 0;
    client(() => {
      calls++;
      return issue();
    });
    sqlite.exec(
      "CREATE TRIGGER outbox_intent_failure BEFORE INSERT ON br_mutation_intents BEGIN SELECT RAISE(ABORT, 'intent unavailable'); END;",
    );
    await expect(createBrIssue({ title: "Must not execute" })).rejects.toThrow(
      "intent unavailable",
    );
    expect(calls).toBe(0);
    expect(getBrEventDeliveryStatus().deliveries).toEqual([]);
  });

  test("a committed command with failed capture stays HTTP-successful with durable uncertainty and no replay", async () => {
    const pipeline = createPipeline(definition());
    let calls = 0;
    client(() => {
      calls++;
      return issue();
    });
    sqlite.exec(
      "CREATE TRIGGER outbox_capture_failure BEFORE INSERT ON br_mutation_events BEGIN SELECT RAISE(ABORT, 'capture unavailable'); END;",
    );
    const app = new Hono()
      .route("/beads", createBeadsRoutes())
      .route("/pipelines", pipelines);
    const response = await app.request("/beads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Committed once" }),
    });
    expect(response.status).toBe(201);
    expect(response.headers.get("X-Bead-Event-Capture")).toBe("uncertain");
    const body = await response.json();
    expect(body.data.id).toBe("bd-durable");
    expect(body.data.eventCapture.status).toBe("uncertain");
    const statusResponse = await app.request(
      `/pipelines/bead-deliveries?pipelineId=${pipeline.id}`,
    );
    expect(statusResponse.status).toBe(200);
    const status = (await statusResponse.json()).data;
    expect(status.summary.unconfirmedMutations).toBe(1);
    expect(status.mutations[0].mutationId).toBe(
      body.data.eventCapture.mutationId,
    );
    expect(status.mutations[0].phase).toBe("uncertain");
    sqlite.exec("DROP TRIGGER outbox_capture_failure;");
    await drainPendingBeadDeliveries();
    expect(calls).toBe(1);
    expect(listRuns(pipeline.id).total).toBe(0);
  });

  test("targets are frozen before the command and edited workflows cannot consume old events", async () => {
    const existing = createPipeline(definition());
    let added = "";
    client(() => {
      updatePipeline(existing.id, {
        expectedVersion: 1,
        name: "Reconfigured while the command ran",
      });
      added = createPipeline(definition()).id;
      return issue();
    });
    await createBrIssue({ title: "One mutation" });
    await drainPendingBeadDeliveries();
    expect(listRuns(existing.id).total).toBe(0);
    expect(listRuns(added).total).toBe(0);
    const status = getBrEventDeliveryStatus();
    expect(status.deliveries).toHaveLength(1);
    expect(status.deliveries[0]?.pipelineVersion).toBe(1);
    expect(status.deliveries[0]?.status).toBe("skipped");
    expect(status.deliveries[0]?.lastError).toContain("changed");
  });

  test("disabled and deleted subscribers are skipped with retained evidence", async () => {
    const disabled = createPipeline(definition());
    const deleted = createPipeline(definition());
    client();
    await createBrIssue({ title: "Captured before operator changes" });
    updatePipeline(disabled.id, { expectedVersion: 1, enabled: false });
    expect(deletePipeline(deleted.id)).toBe(true);
    await drainPendingBeadDeliveries();
    expect(getBrEventDeliveryStatus().summary.skipped).toBe(2);
    expect(getBrEventDeliveryStatus().summary.pending).toBe(0);
    expect(listRuns(disabled.id).total).toBe(0);
  });

  test("partial subscriber failure retains only failed admission and retries without duplicating successful work", async () => {
    const healthy = createPipeline(definition());
    const failing = createPipeline(definition());
    client();
    await createBrIssue({ title: "Fanout" });
    sqlite.exec(`CREATE TRIGGER outbox_admission_failure BEFORE INSERT ON pipeline_trigger_receipts
      WHEN NEW.pipeline_id = '${failing.id}' BEGIN SELECT RAISE(ABORT, 'admission unavailable'); END;`);
    const initial = await drainPendingBeadDeliveries();
    expect(initial).toHaveLength(1);
    await settled(initial[0]!.run);
    expect(listRuns(healthy.id).total).toBe(1);
    expect(listRuns(failing.id).total).toBe(0);
    const status = getBrEventDeliveryStatus();
    expect(status.summary.pending).toBe(1);
    expect(status.summary.admitted).toBe(1);
    expect(
      status.deliveries.find((row) => row.pipelineId === failing.id)?.lastError,
    ).toContain("admission unavailable");
    sqlite.exec("DROP TRIGGER outbox_admission_failure;");
    sqlite
      .query(
        "UPDATE pipeline_bead_deliveries SET next_attempt_at = 0 WHERE pipeline_id = ?",
      )
      .run(failing.id);
    const retried = await drainPendingBeadDeliveries();
    expect(retried).toHaveLength(1);
    await settled(retried[0]!.run);
    expect(listRuns(healthy.id).total).toBe(1);
    expect(listRuns(failing.id).total).toBe(1);
    expect(getBrEventDeliveryStatus().summary.pending).toBe(0);
  });

  test("a committed admission is reconciled after acknowledgment failure even if the definition changes", async () => {
    const pipeline = createPipeline(definition());
    client();
    await createBrIssue({ title: "Commit before acknowledgment" });
    sqlite.exec(
      "CREATE TRIGGER outbox_ack_failure BEFORE UPDATE ON pipeline_bead_deliveries WHEN NEW.status = 'admitted' BEGIN SELECT RAISE(ABORT, 'ack unavailable'); END;",
    );
    await drainPendingBeadDeliveries();
    expect(listRuns(pipeline.id).total).toBe(1);
    await settled(listRuns(pipeline.id).runs[0]!);
    expect(getBrEventDeliveryStatus().summary.pending).toBe(1);
    sqlite.exec("DROP TRIGGER outbox_ack_failure;");
    updatePipeline(pipeline.id, { expectedVersion: 1, enabled: false });
    sqlite
      .query(
        "UPDATE pipeline_bead_deliveries SET next_attempt_at = 0 WHERE pipeline_id = ?",
      )
      .run(pipeline.id);
    const retried = await drainPendingBeadDeliveries();
    expect(retried[0]?.duplicate).toBe(true);
    expect(listRuns(pipeline.id).total).toBe(1);
    expect(getBrEventDeliveryStatus().summary).toEqual({
      pending: 0,
      admitted: 1,
      skipped: 0,
      unconfirmedMutations: 0,
    });
  });
});

function processFixture() {
  const directory = mkdtempSync(join(tmpdir(), "flywheel-bead-outbox-"));
  const databasePath = join(directory, "gateway.db");
  const prelude = `
    import * as p from ${JSON.stringify(new URL("../services/pipeline.service.ts", import.meta.url).pathname)};
    import * as t from ${JSON.stringify(new URL("../services/pipeline-trigger.service.ts", import.meta.url).pathname)};
    import * as b from ${JSON.stringify(new URL("../services/br.service.ts", import.meta.url).pathname)};
    import * as o from ${JSON.stringify(new URL("../services/br-event-outbox.service.ts", import.meta.url).pathname)};
    import {sqlite} from ${JSON.stringify(new URL("../db/index.ts", import.meta.url).pathname)};
    const result = value => { console.log('RESULT ' + JSON.stringify(value)); process.exit(0); };
    const wait = async check => { const end=Date.now()+5000; while(!(await check())){ if(Date.now()>end)throw Error('child timeout'); await Bun.sleep(2); } };
  `;
  function launch(source: string) {
    return Bun.spawn([process.execPath, "-e", prelude + source], {
      env: {
        ...process.env,
        NODE_ENV: "test",
        DB_FILE_NAME: databasePath,
        LOG_LEVEL: "silent",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
  }
  async function collect(handle: ReturnType<typeof launch>) {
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
  return {
    directory,
    launch,
    collect,
    child: (source: string) => collect(launch(source)),
  };
}

test("independent processes recover a stopped gateway's backlog and execute each delivery once", async () => {
  const fixture = processFixture();
  const marker = join(fixture.directory, "executions.txt");
  const input = definition();
  input.steps = [
    {
      id: "effect",
      name: "One real effect",
      type: "script",
      config: {
        type: "script",
        config: {
          script: 'printf x >> "$MARKER_PATH"',
          env: { MARKER_PATH: marker },
        },
      },
    },
  ];
  const setup = await fixture.child(`
    const pipeline=p.createPipeline(${JSON.stringify(input)});
    b.setBrClientForTesting({create:async()=>(${JSON.stringify(issue())})});
    await b.createBrIssue({title:'durable'}, {cwd:${JSON.stringify(sourceRoot)}});
    result({pipelineId:pipeline.id,pending:o.getBrEventDeliveryStatus().summary.pending});
  `);
  expect(setup["pending"]).toBe(1);
  const release = join(fixture.directory, "release");
  const firstReady = join(fixture.directory, "first-ready");
  const secondReady = join(fixture.directory, "second-ready");
  const run = (ready: string) => `
    await Bun.write(${JSON.stringify(ready)}, 'ready');
    await wait(()=>Bun.file(${JSON.stringify(release)}).exists());
    const admitted=await t.drainPendingBeadDeliveries();
    await wait(()=>{
      const row=sqlite.query("SELECT r.status,json_extract(s.execution_state,'$.executionSettled') AS settled FROM pipeline_runs r JOIN pipeline_run_snapshots s ON s.run_id=r.id WHERE r.pipeline_id=?").get(${JSON.stringify(setup["pipelineId"])});
      return row?.status==='completed' && row.settled===1;
    });
    result({runs:sqlite.query('SELECT COUNT(*) AS n FROM pipeline_runs').get().n,status:o.getBrEventDeliveryStatus().summary});
  `;
  const first = fixture.launch(run(firstReady));
  const firstOutput = fixture.collect(first);
  await waitFor(() => Bun.file(firstReady).exists());
  const second = fixture.launch(run(secondReady));
  const secondOutput = fixture.collect(second);
  await waitFor(() => Bun.file(secondReady).exists());
  await Bun.write(release, "go");
  const results = await Promise.all([firstOutput, secondOutput]);
  expect(results.map((item) => item["runs"])).toEqual([1, 1]);
  expect(readFileSync(marker, "utf8")).toBe("x");
  const restarted = await fixture.child(
    "await t.drainPendingBeadDeliveries(); result({runs:sqlite.query('SELECT COUNT(*) AS n FROM pipeline_runs').get().n,status:o.getBrEventDeliveryStatus().summary});",
  );
  expect(restarted["runs"]).toBe(1);
  expect(restarted["status"]).toEqual({
    pending: 0,
    admitted: 1,
    skipped: 0,
    unconfirmedMutations: 0,
  });
  expect(readFileSync(marker, "utf8")).toBe("x");
});

test("process death after the external write preserves an unconfirmed intent without replaying the CLI", async () => {
  const fixture = processFixture();
  const marker = join(fixture.directory, "external-write.txt");
  const external = `await Bun.write(${JSON.stringify(marker)},'committed');`;
  const outcome = await fixture.child(`
    p.createPipeline(${JSON.stringify(definition())});
    b.setBrClientForTesting({create:async()=>{
      const command=Bun.spawn([process.execPath,'-e',${JSON.stringify(external)}],{stdout:'pipe',stderr:'pipe'});
      if(await command.exited!==0)throw Error('external command failed');
      result({externalCommitted:true});
    }});
    await b.createBrIssue({title:'external commit before capture'});
    throw Error('The gateway should have exited before capture');
  `);
  expect(outcome["externalCommitted"]).toBe(true);
  expect(readFileSync(marker, "utf8")).toBe("committed");
  const restarted = await fixture.child(
    "t.startPipelineTriggers(); await t.stopPipelineTriggers(); result({status:o.getBrEventDeliveryStatus(),runs:sqlite.query('SELECT COUNT(*) AS n FROM pipeline_runs').get().n});",
  );
  expect(restarted["runs"]).toBe(0);
  const status = restarted["status"] as ReturnType<
    typeof getBrEventDeliveryStatus
  >;
  expect(status.summary.unconfirmedMutations).toBe(1);
  expect(status.mutations[0]?.phase).toBe("prepared");
  expect(status.deliveries).toEqual([]);
  expect(readFileSync(marker, "utf8")).toBe("committed");
});
