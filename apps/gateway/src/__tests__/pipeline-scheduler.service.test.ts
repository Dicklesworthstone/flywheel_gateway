import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { sqlite } from "../db";
import type { CreatePipelineInput, PipelineRun } from "../models/pipeline";
import { pipelines as pipelineRoutes } from "../routes/pipelines";
import {
  _resetMaintenanceStateForTests,
  enterMaintenance,
} from "../services/maintenance.service";
import {
  _evictPipelineCacheForTesting,
  cancelRun,
  clearAll,
  createPipeline,
  dispatchScheduledPipelines,
  getPipeline,
  listRuns,
  pauseRun,
  updatePipeline,
} from "../services/pipeline.service";
import {
  nextPipelineSchedule,
  PipelineScheduler,
  validatePipelineTrigger,
} from "../services/pipeline-scheduler.service";

function definition(): CreatePipelineInput {
  return {
    name: "Scheduled verification",
    trigger: {
      type: "schedule",
      config: {
        type: "schedule",
        config: { cron: "* * * * *", timezone: "UTC" },
      },
    },
    retryPolicy: { maxRetries: 0, initialDelay: 1, maxDelay: 1 },
    steps: [
      {
        id: "verify",
        name: "Verify context",
        type: "transform",
        config: {
          type: "transform",
          config: {
            operations: [{ op: "set", path: "verified", value: true }],
            outputVariable: "verification",
          },
        },
      },
    ],
  };
}

async function settled(run: PipelineRun): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (
    run.status === "running" ||
    (
      sqlite
        .query(`SELECT json_extract(execution_state, '$.executionSettled') AS settled
    FROM pipeline_run_snapshots WHERE run_id = ?`)
        .get(run.id) as { settled: number | null } | null
    )?.settled === 0
  ) {
    if (Date.now() > deadline) throw new Error("Scheduled run did not settle");
    await Bun.sleep(1);
  }
}

beforeEach(async () => {
  await clearAll();
  _resetMaintenanceStateForTests();
});
afterEach(async () => {
  await clearAll();
  _resetMaintenanceStateForTests();
});

describe("pipeline schedule calendar", () => {
  test("five-field cron preserves calendar semantics and UTC by default", () => {
    expect(
      nextPipelineSchedule(
        { cron: "*/15 9-17 * * 1-5" },
        new Date("2026-12-04T17:59:00Z"),
      )?.toISOString(),
    ).toBe("2026-12-07T09:00:00.000Z");
    // When both fields are constrained, normal cron uses day-of-month OR weekday.
    expect(
      nextPipelineSchedule(
        { cron: "0 0 1 * 1" },
        new Date("2026-12-01T00:00:00Z"),
      )?.toISOString(),
    ).toBe("2026-12-07T00:00:00.000Z");
  });

  test("timezone schedules follow daylight saving changes", () => {
    const config = { cron: "0 9 * * *", timezone: "America/New_York" };
    expect(
      nextPipelineSchedule(
        config,
        new Date("2026-03-07T15:00:00Z"),
      )?.toISOString(),
    ).toBe("2026-03-08T13:00:00.000Z");
    expect(
      nextPipelineSchedule(
        config,
        new Date("2026-10-31T15:00:00Z"),
      )?.toISOString(),
    ).toBe("2026-11-01T14:00:00.000Z");
  });

  test("start and end are inclusive, while exhausted schedules have no next occurrence", () => {
    const config = {
      cron: "0 9 * * *",
      startDate: "2026-12-02T09:00:00Z",
      endDate: "2026-12-02T09:00:00Z",
    };
    expect(
      nextPipelineSchedule(
        config,
        new Date("2026-12-01T00:00:00Z"),
      )?.toISOString(),
    ).toBe(config.startDate.replace("Z", ".000Z"));
    expect(
      nextPipelineSchedule(config, new Date(config.endDate)),
    ).toBeUndefined();
  });

  test("invalid cron, zones, boundaries and mismatched trigger types are rejected", () => {
    for (const config of [
      { cron: "garbage" },
      { cron: "60 * * * *" },
      { cron: "* * * * * *" },
      { cron: "H * * * *" },
      { cron: "* * * * *", timezone: "Not/AZone" },
      { cron: "* * * * *", startDate: "2026-12-01" },
      {
        cron: "* * * * *",
        startDate: "2026-12-03T00:00:00Z",
        endDate: "2026-12-01T00:00:00Z",
      },
    ]) {
      expect(() =>
        validatePipelineTrigger({
          type: "schedule",
          config: { type: "schedule", config },
        }),
      ).toThrow();
    }
    expect(() =>
      validatePipelineTrigger({
        type: "schedule",
        config: { type: "manual", config: {} },
      }),
    ).toThrow("match");
  });
});

describe("durable scheduled dispatch", () => {
  test("a due schedule executes once, records its occurrence, and coalesces missed ticks", async () => {
    const pipeline = createPipeline(definition());
    const due = pipeline.trigger.nextTriggerAt!;
    expect(
      await dispatchScheduledPipelines(new Date(due.getTime() - 1)),
    ).toEqual([]);
    const now = new Date(due.getTime() + 10 * 60_000);
    const [run] = await dispatchScheduledPipelines(now);
    expect(run).toBeDefined();
    await settled(run!);
    expect(run!.status).toBe("completed");
    expect(run!.context["verified"]).toBe(true);
    expect(run!.triggeredBy).toEqual({
      type: "schedule",
      id: due.toISOString(),
    });
    expect(run!.triggerParams).toEqual({ scheduledAt: due.toISOString() });
    expect(await dispatchScheduledPipelines(now)).toEqual([]);
    _evictPipelineCacheForTesting();
    const restored = getPipeline(pipeline.id)!;
    expect(restored.trigger.lastTriggeredAt?.getTime()).toBe(due.getTime());
    expect(restored.trigger.nextTriggerAt?.getTime()).toBe(
      now.getTime() + 60_000,
    );
    expect(restored.stats.totalRuns).toBe(1);
    expect(listRuns(pipeline.id).runs).toHaveLength(1);
  });

  test("disabled pipelines, disabled triggers, and maintenance never admit work", async () => {
    const pipeline = createPipeline(definition());
    const due = pipeline.trigger.nextTriggerAt!;
    updatePipeline(pipeline.id, { trigger: { enabled: false } });
    expect(await dispatchScheduledPipelines(due)).toEqual([]);
    updatePipeline(pipeline.id, { trigger: { enabled: true }, enabled: false });
    expect(await dispatchScheduledPipelines(due)).toEqual([]);
    updatePipeline(pipeline.id, { enabled: true });
    enterMaintenance({ reason: "test" });
    expect(await dispatchScheduledPipelines(due)).toEqual([]);
    expect(listRuns(pipeline.id).runs).toEqual([]);
  });

  test("active and explicitly paused runs prevent automatic overlap", async () => {
    const input = definition();
    input.steps = [
      {
        id: "wait",
        name: "Wait",
        type: "wait",
        config: {
          type: "wait",
          config: { mode: "duration", duration: 60_000, timeout: 120_000 },
        },
      },
    ];
    const pipeline = createPipeline(input);
    const due = pipeline.trigger.nextTriggerAt!;
    const [run] = await dispatchScheduledPipelines(due);
    const later = new Date(due.getTime() + 60_000);
    expect(await dispatchScheduledPipelines(later)).toEqual([]);
    pauseRun(run!.id);
    await settled(run!);
    expect(await dispatchScheduledPipelines(later)).toEqual([]);
    cancelRun(run!.id);
    const next = await dispatchScheduledPipelines(later);
    expect(next).toHaveLength(1);
    cancelRun(next[0]!.id);
  });

  test("cancellation keeps automatic work blocked until the old execution settles", async () => {
    const input = definition();
    input.steps = [
      {
        id: "wait",
        name: "Wait",
        type: "wait",
        config: {
          type: "wait",
          config: { mode: "duration", duration: 60_000, timeout: 120_000 },
        },
      },
    ];
    const pipeline = createPipeline(input);
    const [run] = await dispatchScheduledPipelines(
      pipeline.trigger.nextTriggerAt!,
    );
    const later = new Date(pipeline.trigger.nextTriggerAt!.getTime() + 60_000);
    cancelRun(run!.id);
    expect(await dispatchScheduledPipelines(later)).toEqual([]);
    await settled(run!);
    expect(getPipeline(pipeline.id)?.stats.failedRuns).toBe(1);
    const next = await dispatchScheduledPipelines(later);
    expect(next).toHaveLength(1);
    cancelRun(next[0]!.id);
  });

  test("more than one batch of paused schedules cannot starve eligible work", async () => {
    const blocked = Array.from({ length: 100 }, () =>
      createPipeline(definition()),
    );
    const eligible = createPipeline(definition());
    const due = eligible.trigger.nextTriggerAt!;
    const insert = sqlite.query(`INSERT INTO pipeline_runs
      (id, pipeline_id, pipeline_version, status, executed_step_ids, context, triggered_by_type, started_at)
      VALUES (?, ?, 1, 'paused', '[]', '{}', 'schedule', ?)`);
    sqlite.transaction(() => {
      for (const pipeline of blocked) {
        insert.run(
          `paused-${pipeline.id}`,
          pipeline.id,
          due.getTime() - 60_000,
        );
        sqlite
          .query(
            "UPDATE pipeline_schedules SET next_run_at = ? WHERE pipeline_id = ?",
          )
          .run(due.getTime() - 60_000, pipeline.id);
      }
    })();
    const admitted = await dispatchScheduledPipelines(due);
    expect(admitted.map((run) => run.pipelineId)).toEqual([eligible.id]);
    await settled(admitted[0]!);
  });

  test("a script that ignores termination blocks scheduling until its process exits", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pipeline-schedule-cancel-"));
    const ready = join(directory, "ready");
    const program = join(directory, "stubborn.ts");
    await Bun.write(
      program,
      `process.on("SIGTERM", () => {}); await Bun.write(process.env.READY, String(process.pid)); setInterval(() => {}, 50);`,
    );
    const input = definition();
    input.steps = [
      {
        id: "script",
        name: "Stubborn script",
        type: "script",
        config: {
          type: "script",
          config: {
            script: 'exec "$BUN" "$PROGRAM"',
            env: { BUN: process.execPath, PROGRAM: program, READY: ready },
          },
        },
      },
    ];
    const pipeline = createPipeline(input);
    const [run] = await dispatchScheduledPipelines(
      pipeline.trigger.nextTriggerAt!,
    );
    const deadline = Date.now() + 3_000;
    while (!(await Bun.file(ready).exists())) {
      if (Date.now() > deadline) throw new Error("Script did not start");
      await Bun.sleep(5);
    }
    const pid = Number(await Bun.file(ready).text());
    const later = new Date(pipeline.trigger.nextTriggerAt!.getTime() + 60_000);
    cancelRun(run!.id);
    expect(await dispatchScheduledPipelines(later)).toEqual([]);
    process.kill(pid, 0);
    await settled(run!);
    expect(() => process.kill(pid, 0)).toThrow();
    const next = await dispatchScheduledPipelines(later);
    expect(next).toHaveLength(1);
    cancelRun(next[0]!.id);
    await settled(next[0]!);
  });

  test("invalid legacy definitions cannot permanently block later schedules from being armed", async () => {
    const legacy = Array.from({ length: 101 }, () =>
      createPipeline(definition()),
    ).sort((left, right) => left.id.localeCompare(right.id));
    const valid = legacy[100]!;
    sqlite.transaction(() => {
      sqlite.query("DELETE FROM pipeline_schedules").run();
      sqlite.query("UPDATE pipelines SET next_trigger_at = NULL").run();
      for (const pipeline of legacy.slice(0, 100)) {
        sqlite
          .query("UPDATE pipelines SET trigger_config = ? WHERE id = ?")
          .run(
            JSON.stringify({ type: "schedule", config: { cron: "invalid" } }),
            pipeline.id,
          );
      }
    })();
    const now = new Date();
    expect(await dispatchScheduledPipelines(now)).toEqual([]);
    expect(await dispatchScheduledPipelines(now)).toEqual([]);
    const armed = getPipeline(valid.id)!;
    expect(armed.trigger.nextTriggerAt).toBeDefined();
    const admitted = await dispatchScheduledPipelines(
      armed.trigger.nextTriggerAt!,
    );
    expect(admitted.map((run) => run.pipelineId)).toEqual([valid.id]);
    await settled(admitted[0]!);
  });

  test("changing a scheduled pipeline to manual removes its durable cursor", async () => {
    const pipeline = createPipeline(definition());
    const due = pipeline.trigger.nextTriggerAt!;
    updatePipeline(pipeline.id, {
      trigger: { type: "manual", config: { type: "manual", config: {} } },
    });
    _evictPipelineCacheForTesting();
    expect(getPipeline(pipeline.id)?.trigger.nextTriggerAt).toBeUndefined();
    expect(
      sqlite
        .query("SELECT id FROM pipeline_schedules WHERE pipeline_id = ?")
        .get(pipeline.id),
    ).toBeNull();
    expect(await dispatchScheduledPipelines(due)).toEqual([]);
  });

  test("an older running definition cannot overwrite edits or a disabled schedule on completion", async () => {
    const input = definition();
    input.steps.unshift({
      id: "wait",
      name: "Wait",
      type: "wait",
      config: {
        type: "wait",
        config: { mode: "duration", duration: 30, timeout: 1_000 },
      },
    });
    const pipeline = createPipeline(input);
    const [run] = await dispatchScheduledPipelines(
      pipeline.trigger.nextTriggerAt!,
    );
    updatePipeline(pipeline.id, {
      name: "Edited while running",
      enabled: false,
    });
    await settled(run!);
    const current = getPipeline(pipeline.id)!;
    expect(current.name).toBe("Edited while running");
    expect(current.enabled).toBe(false);
    expect(current.version).toBe(2);
    expect(current.trigger.nextTriggerAt).toBeUndefined();
    expect(current.stats.successfulRuns).toBe(1);
    expect(run!.pipelineVersion).toBe(1);
  });

  test("API rejects invalid updates without changing the stored schedule", async () => {
    const app = new Hono().route("/pipelines", pipelineRoutes);
    const pipeline = createPipeline(definition());
    const response = await app.request(`/pipelines/${pipeline.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Should not persist",
        trigger: {
          config: { type: "schedule", config: { cron: "99 * * * *" } },
        },
      }),
    });
    expect(response.status).toBe(400);
    expect(getPipeline(pipeline.id)?.name).toBe(pipeline.name);
    expect(getPipeline(pipeline.id)?.version).toBe(1);
  });

  test("exhausted schedules never run after their end boundary", async () => {
    const input = definition();
    input.trigger.config = {
      type: "schedule",
      config: { cron: "* * * * *", endDate: "2000-01-01T00:00:00Z" },
    };
    const pipeline = createPipeline(input);
    expect(pipeline.trigger.nextTriggerAt).toBeUndefined();
    expect(await dispatchScheduledPipelines()).toEqual([]);
  });

  test("two independent processes claim one occurrence and execute one real side effect", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pipeline-schedule-race-"));
    const marker = join(directory, "executed");
    const database = join(directory, "gateway.db");
    const release = join(directory, "release");
    const input = definition();
    input.steps = [
      {
        id: "effect",
        name: "Count execution",
        type: "script",
        config: {
          type: "script",
          config: { script: 'printf x >> "$MARKER"', env: { MARKER: marker } },
        },
      },
    ];
    const modulePath = new URL(
      "../services/pipeline.service.ts",
      import.meta.url,
    ).pathname;
    const env = { ...process.env, DB_FILE_NAME: database, LOG_LEVEL: "silent" };
    const pipeline = createPipeline(input);
    // Both independent executors receive the same durable starting database;
    // the parent never dispatches work against this copy.
    await Bun.write(database, sqlite.serialize());
    const workers = [0, 1].map((worker) =>
      Bun.spawn(
        [
          process.execPath,
          "-e",
          `
      const p = await import(${JSON.stringify(modulePath)});
      p.recoverInterruptedPipelineRuns();
      await Bun.write(${JSON.stringify(join(directory, `ready-${worker}`))}, "ready");
      const deadline = Date.now() + 10000;
      while (!(await Bun.file(${JSON.stringify(release)}).exists())) { if(Date.now()>deadline) throw new Error("Barrier timed out"); await Bun.sleep(2); }
      const admitted = await p.dispatchScheduledPipelines(new Date(${JSON.stringify(pipeline.trigger.nextTriggerAt!.toISOString())}));
      for (const run of admitted) { while(run.status==="running") { if(Date.now()>deadline) throw new Error("Run timed out"); await Bun.sleep(2); } if(run.status!=="completed") throw new Error(JSON.stringify(run.error)); }
      console.log(JSON.stringify({count:admitted.length}));
      process.exit(0);
    `,
        ],
        { env, stdout: "pipe", stderr: "pipe" },
      ),
    );
    const outputs = workers.map((worker) => new Response(worker.stdout).text());
    const errors = workers.map((worker) => new Response(worker.stderr).text());
    try {
      const deadline = Date.now() + 10_000;
      while (
        !(await Bun.file(join(directory, "ready-0")).exists()) ||
        !(await Bun.file(join(directory, "ready-1")).exists())
      ) {
        if (
          workers.some((worker) => worker.exitCode !== null) ||
          Date.now() > deadline
        ) {
          for (const worker of workers)
            if (worker.exitCode === null) worker.kill();
          await Promise.all(workers.map((worker) => worker.exited));
          throw new Error(
            `Workers failed to reach barrier: ${JSON.stringify(await Promise.all(errors))}`,
          );
        }
        await Bun.sleep(5);
      }
      await Bun.write(release, "go");
      for (const worker of workers) expect(await worker.exited).toBe(0);
      expect(await Promise.all(errors)).toEqual(["", ""]);
      expect(
        (await Promise.all(outputs))
          .map((output) => JSON.parse(output).count)
          .sort(),
      ).toEqual([0, 1]);
      expect(readFileSync(marker, "utf8")).toBe("x");
    } finally {
      for (const worker of workers) if (worker.exitCode === null) worker.kill();
      await Promise.all(workers.map((worker) => worker.exited));
    }
  }, 20_000);
});

test("scheduler prevents overlapping passes and revokes stopped/maintenance admission", async () => {
  const callbacks: Array<() => void> = [];
  let allowed = true;
  let calls = 0;
  let release: (() => void) | undefined;
  const scheduler = new PipelineScheduler({
    dispatch: async () => {
      calls++;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    },
    now: () => new Date(),
    canDispatch: () => allowed,
    schedule: (callback) => {
      callbacks.push(callback);
      return () => {};
    },
    onError: (error) => {
      throw error;
    },
  });
  scheduler.start();
  callbacks.shift()!();
  expect(calls).toBe(1);
  expect(callbacks).toHaveLength(0);
  const stopped = scheduler.stop();
  release!();
  await stopped;
  expect(callbacks).toHaveLength(0);
  allowed = false;
  scheduler.start();
  callbacks.shift()!();
  await scheduler.stop();
  expect(calls).toBe(1);
});
