import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { sqlite } from "../db";
import type {
  CreatePipelineInput,
  LoopConfig,
  PipelineRun,
} from "../models/pipeline";
import { pipelines } from "../routes/pipelines";
import {
  _evictPipelineCacheForTesting,
  clearAll,
  createPipeline,
  getRun,
  pauseRun,
  resumeRun,
  runPipeline,
  submitApproval,
  updatePipeline,
} from "../services/pipeline.service";

type Step = CreatePipelineInput["steps"][number];

beforeEach(async () => {
  await clearAll();
});
afterEach(async () => {
  await clearAll();
});

function definition(steps: Step[]): CreatePipelineInput {
  return {
    name: "Conditional recovery",
    trigger: { type: "manual", config: { type: "manual", config: {} } },
    retryPolicy: { maxRetries: 0, initialDelay: 1, maxDelay: 1 },
    steps,
  };
}

function choice(
  id: string,
  thenSteps: string[],
  elseSteps: string[] = [],
): Step {
  return {
    id,
    name: id,
    type: "conditional",
    config: {
      type: "conditional",
      config: {
        condition: "${context.selected} == original",
        thenSteps,
        elseSteps,
      },
    },
  };
}

function mark(id: string, path = id, value: unknown = true): Step {
  return {
    id,
    name: id,
    type: "transform",
    config: {
      type: "transform",
      config: {
        operations: [{ op: "set", path, value }],
        outputVariable: `${id}_result`,
      },
    },
  };
}

function gate(id = "gate"): Step {
  return {
    id,
    name: id,
    type: "approval",
    config: {
      type: "approval",
      config: {
        approvers: ["alice", "bob"],
        minApprovals: 2,
        message: "Continue?",
        timeout: 30_000,
      },
    },
  };
}

function script(
  id: string,
  command: string,
  env: Record<string, string> = {},
): Step {
  return {
    id,
    name: id,
    type: "script",
    config: { type: "script", config: { script: command, env } },
  };
}

function parallel(id: string, steps: string[]): Step {
  return {
    id,
    name: id,
    type: "parallel",
    config: {
      type: "parallel",
      config: { steps, maxConcurrency: steps.length },
    },
  };
}

function sequentialLoop(
  steps: string[],
  options: Partial<LoopConfig> = {},
): Step {
  return {
    id: "loop",
    name: "loop",
    type: "loop",
    config: {
      type: "loop",
      config: {
        mode: "times",
        count: 2,
        maxIterations: 3,
        itemVariable: "item",
        indexVariable: "index",
        outputVariable: "results",
        steps,
        ...options,
      },
    },
  };
}

function childStep(
  id: string,
  pipelineId: string,
  waitForCompletion = true,
): Step {
  return {
    id,
    name: id,
    type: "sub_pipeline",
    config: {
      type: "sub_pipeline",
      config: {
        pipelineId,
        inputs: {},
        outputVariable: `${id}_result`,
        waitForCompletion,
        timeout: 30_000,
      },
    },
  };
}

function state(runId: string): Record<string, any> {
  const row = sqlite
    .query(
      "SELECT execution_state FROM pipeline_run_snapshots WHERE run_id = ?",
    )
    .get(runId) as { execution_state: string };
  return JSON.parse(row.execution_state);
}

function saveState(runId: string, value: Record<string, any>): void {
  sqlite
    .query(
      "UPDATE pipeline_run_snapshots SET execution_state = ? WHERE run_id = ?",
    )
    .run(JSON.stringify(value), runId);
}

async function waitFor(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline)
      throw new Error("Pipeline did not reach the expected state");
    await Bun.sleep(2);
  }
}

async function paused(runId: string): Promise<void> {
  expect(pauseRun(runId)?.status).toBe("paused");
  await waitFor(() => state(runId)["executionSettled"] === true);
}

async function atGate(runId: string, stepId = "gate"): Promise<void> {
  await waitFor(() => {
    const step = getRun(runId)?.steps.find((entry) => entry.id === stepId);
    return step?.status === "running" && step.approvals !== undefined;
  });
}

function approve(runId: string, stepId = "gate", userId = "bob"): boolean {
  return submitApproval(runId, stepId, {
    userId,
    decision: "approved",
    timestamp: new Date(),
  });
}

async function finish(runId: string, stepId = "gate"): Promise<PipelineRun> {
  await atGate(runId, stepId);
  approve(runId, stepId, "alice");
  expect(approve(runId, stepId)).toBe(true);
  await waitFor(() => getRun(runId)?.status === "completed");
  return getRun(runId)!;
}

describe("Durable external step recovery", () => {
  test("refuses an interrupted root script before claiming the run or repeating its effects", async () => {
    const marker = join(
      mkdtempSync(join(tmpdir(), "root-script-uncertain-")),
      "effect.txt",
    );
    const pipeline = createPipeline(
      definition([
        script("write", 'printf x >> "$MARKER"; sleep 10', { MARKER: marker }),
        mark("done"),
      ]),
    );
    const run = await runPipeline(pipeline.id);
    await waitFor(
      () => existsSync(marker) && readFileSync(marker, "utf8") === "x",
    );
    await paused(run.id);
    const checkpoint = state(run.id);
    _evictPipelineCacheForTesting();
    await expect(resumeRun(run.id)).rejects.toMatchObject({
      code: "UNSAFE_EXTERNAL_STEP_RESUME",
    });
    const app = new Hono().route("/pipelines", pipelines);
    for (const path of [
      `/pipelines/${pipeline.id}/resume?run_id=${run.id}`,
      `/pipelines/${pipeline.id}/runs/${run.id}/resume`,
    ]) {
      const response = await app.request(path, { method: "POST" });
      expect(response.status).toBe(409);
      expect((await response.json()).error.code).toBe(
        "UNSAFE_EXTERNAL_STEP_RESUME",
      );
    }
    expect(getRun(run.id)?.status).toBe("paused");
    expect(getRun(run.id)?.context["done"]).toBeUndefined();
    expect(state(run.id)).toEqual(checkpoint);
    expect(readFileSync(marker, "utf8")).toBe("x");
  });

  test("retains explicitly consumed failed root script effects when later work resumes", async () => {
    const marker = join(
      mkdtempSync(join(tmpdir(), "root-script-consumed-")),
      "effect.txt",
    );
    const pipeline = createPipeline(
      definition([
        {
          ...script("write", 'printf once >> "$MARKER"; exit 1', {
            MARKER: marker,
          }),
          continueOnFailure: true,
        },
        gate(),
        mark("done"),
      ]),
    );
    const run = await runPipeline(pipeline.id);
    await atGate(run.id);
    expect(
      getRun(run.id)?.steps.find((step) => step.id === "write")?.status,
    ).toBe("failed");
    await paused(run.id);
    _evictPipelineCacheForTesting();
    await resumeRun(run.id);
    expect((await finish(run.id)).context["done"]).toBe(true);
    expect(readFileSync(marker, "utf8")).toBe("once");
  });
});

describe("Durable parallel branch recovery", () => {
  test("Resume retains the original parallel deadline before dispatching any child", async () => {
    const pipeline = createPipeline(
      definition([
        { ...parallel("both", ["gate", "other"]), timeout: 250 },
        gate(),
        mark("other"),
        mark("done"),
      ]),
    );
    const run = await runPipeline(pipeline.id);
    await atGate(run.id);
    await paused(run.id);
    const deadline = state(run.id)["parallelFrames"]['["both"]'].deadline;
    expect(Number.isSafeInteger(deadline)).toBe(true);
    await Bun.sleep(Math.max(0, deadline - Date.now()) + 5);
    _evictPipelineCacheForTesting();
    await resumeRun(run.id);
    await waitFor(() => getRun(run.id)?.status !== "running");
    expect(getRun(run.id)?.status).toBe("failed");
    expect(getRun(run.id)?.error?.code).toBe("STEP_TIMEOUT");
    expect(getRun(run.id)?.context["done"]).toBeUndefined();
  });

  test("nested parallel branches retain the shorter enclosing budget across repeated Resume", async () => {
    const pipeline = createPipeline(
      definition([
        { ...parallel("outer", ["inner"]), timeout: 400 },
        { ...parallel("inner", ["gate"]), timeout: 60_000 },
        gate(),
        mark("done"),
      ]),
    );
    const run = await runPipeline(pipeline.id);
    await atGate(run.id);
    const key = '["outer","inner","inner"]';
    const deadline = state(run.id)["parallelFrames"][key].deadline;
    expect(deadline).toBe(
      state(run.id)["parallelFrames"]['["outer"]'].deadline,
    );
    await paused(run.id);
    await resumeRun(run.id);
    await atGate(run.id);
    expect(state(run.id)["parallelFrames"][key].deadline).toBe(deadline);
    await paused(run.id);
    await Bun.sleep(Math.max(0, deadline - Date.now()) + 5);
    await resumeRun(run.id);
    await waitFor(() => getRun(run.id)?.status !== "running");
    expect(getRun(run.id)?.error?.code).toBe("STEP_TIMEOUT");
    expect(getRun(run.id)?.context["done"]).toBeUndefined();
  });

  test("completed branch effects, votes, and the admitted definition survive cache eviction", async () => {
    const marker = join(
      mkdtempSync(join(tmpdir(), "parallel-once-")),
      "effect.txt",
    );
    const pipeline = createPipeline(
      definition([
        parallel("both", ["write", "gate"]),
        script("write", 'printf once >> "$MARKER"', { MARKER: marker }),
        gate(),
        mark("done"),
      ]),
    );
    const run = await runPipeline(pipeline.id);
    await atGate(run.id);
    await waitFor(
      () =>
        getRun(run.id)?.steps.find((step) => step.id === "write")?.status ===
        "completed",
    );
    expect(approve(run.id, "gate", "alice")).toBe(true);
    await paused(run.id);
    updatePipeline(pipeline.id, { steps: [mark("replacement")] });
    _evictPipelineCacheForTesting();
    await resumeRun(run.id);
    await atGate(run.id);
    expect(approve(run.id, "gate", "alice")).toBe(false);
    const done = await finish(run.id);
    expect(done.pipelineVersion).toBe(1);
    expect(done.context["done"]).toBe(true);
    expect(done.context["replacement"]).toBeUndefined();
    expect(readFileSync(marker, "utf8")).toBe("once");
    expect(state(run.id)["parallelFrames"]).toEqual({});
  });

  for (const nested of [false, true]) {
    test(`refuses uncertain script effects in ${nested ? "nested" : "plain"} parallel branches`, async () => {
      const marker = join(
        mkdtempSync(join(tmpdir(), "parallel-uncertain-")),
        "effect.txt",
      );
      const pipeline = createPipeline(
        definition([
          parallel("outer", [nested ? "inner" : "write"]),
          ...(nested ? [parallel("inner", ["write"])] : []),
          script("write", 'printf x >> "$MARKER"; sleep 10', {
            MARKER: marker,
          }),
        ]),
      );
      const run = await runPipeline(pipeline.id);
      await waitFor(() => existsSync(marker));
      await paused(run.id);
      _evictPipelineCacheForTesting();
      await expect(resumeRun(run.id)).rejects.toMatchObject({
        code: "UNSAFE_PARALLEL_RESUME",
      });
      const response = await new Hono()
        .route("/pipelines", pipelines)
        .request(`/pipelines/${pipeline.id}/runs/${run.id}/resume`, {
          method: "POST",
        });
      expect(response.status).toBe(409);
      expect((await response.json()).error.code).toBe("UNSAFE_PARALLEL_RESUME");
      expect(getRun(run.id)?.status).toBe("paused");
      expect(readFileSync(marker, "utf8")).toBe("x");
    });
  }

  test("rejects missing, malformed, foreign, and inconsistent parallel receipts before claiming a run", async () => {
    const pipeline = createPipeline(
      definition([
        { ...parallel("both", ["other", "gate"]), timeout: 60_000 },
        mark("other"),
        gate(),
        mark("done"),
      ]),
    );
    const run = await runPipeline(pipeline.id);
    await atGate(run.id);
    await paused(run.id);
    const saved = state(run.id);
    const mutations = [
      (value: Record<string, any>) => {
        delete value["parallelFrames"];
      },
      (value: Record<string, any>) => {
        delete value["parallelFrames"]['["both"]'].deadline;
      },
      (value: Record<string, any>) => {
        value["parallelFrames"]['["both"]'].stepId = "other";
      },
      (value: Record<string, any>) => {
        delete value["parallelFrames"]['["both"]'].branches['"other"'];
      },
      (value: Record<string, any>) => {
        value["parallelFrames"]['["both"]'].branches['"gate"'].completed = [
          "gate",
        ];
      },
      (value: Record<string, any>) => {
        value["parallelFrames"]['["both"]'].branches['"gate"'].context = [];
      },
      (value: Record<string, any>) => {
        value["parallelFrames"]['["both"]'].branches['"foreign"'] = {
          context: {},
          completed: [],
        };
      },
    ];
    for (const mutate of mutations) {
      const corrupt = structuredClone(saved);
      mutate(corrupt);
      saveState(run.id, corrupt);
      await expect(resumeRun(run.id)).rejects.toMatchObject({
        code: "UNSAFE_PARALLEL_RESUME",
      });
      expect(getRun(run.id)?.status).toBe("paused");
      expect(getRun(run.id)?.context["done"]).toBeUndefined();
    }
    saveState(run.id, saved);
    await resumeRun(run.id);
    expect((await finish(run.id)).context["done"]).toBe(true);
  });

  for (const timed of [false, true]) {
    test(`legacy parallel checkpoints ${timed ? "reject an unknown original budget" : "resume when no budget was configured"}`, async () => {
      const pipeline = createPipeline(
        definition([
          { ...parallel("both", ["gate"]), ...(timed && { timeout: 60_000 }) },
          gate(),
          mark("done"),
        ]),
      );
      const run = await runPipeline(pipeline.id);
      await atGate(run.id);
      await paused(run.id);
      const saved = state(run.id);
      const frame = saved["parallelFrames"]['["both"]'];
      delete frame.version;
      delete frame.stepId;
      delete frame.deadline;
      saveState(run.id, saved);
      _evictPipelineCacheForTesting();
      if (timed) {
        await expect(resumeRun(run.id)).rejects.toMatchObject({
          code: "UNSAFE_PARALLEL_RESUME",
        });
        expect(getRun(run.id)?.status).toBe("paused");
      } else {
        await resumeRun(run.id);
        expect((await finish(run.id)).context["done"]).toBe(true);
      }
    });
  }

  test("a consumed conditional never re-adopts its abandoned parallel children", async () => {
    const pipeline = createPipeline(
      definition([
        { ...choice("choose", ["both"]), continueOnFailure: true },
        parallel("both", ["fail"]),
        script("fail", "exit 1"),
        gate(),
        mark("done"),
      ]),
    );
    const run = await runPipeline(pipeline.id, {
      params: { selected: "original" },
    });
    await atGate(run.id);
    await paused(run.id);
    await resumeRun(run.id);
    expect((await finish(run.id)).context["done"]).toBe(true);
  });
});

describe("Durable conditional branch recovery", () => {
  test("Resume retains the original conditional deadline and cannot dispatch children after it expires", async () => {
    const pipeline = createPipeline(
      definition([
        { ...choice("choose", ["gate", "done"]), timeout: 80 },
        gate(),
        mark("done"),
      ]),
    );
    const run = await runPipeline(pipeline.id, {
      params: { selected: "original" },
    });
    await atGate(run.id);
    await paused(run.id);
    const deadline = state(run.id)["conditionalFrames"]['["choose"]'].deadline;
    expect(Number.isSafeInteger(deadline)).toBe(true);
    await Bun.sleep(Math.max(0, deadline - Date.now()) + 5);
    await resumeRun(run.id);
    // Resume must enforce the original budget before recreating the gate.
    await Bun.sleep(5);
    expect(getRun(run.id)?.status).toBe("failed");
    expect(getRun(run.id)?.error?.code).toBe("STEP_TIMEOUT");
    expect(getRun(run.id)?.context["done"]).toBeUndefined();
  });

  test("a conditional retains its shorter enclosing budget across repeated Resume", async () => {
    const pipeline = createPipeline(
      definition([
        { ...parallel("both", ["choose"]), timeout: 400 },
        { ...choice("choose", ["gate", "done"]), timeout: 60_000 },
        gate(),
        mark("done"),
      ]),
    );
    const run = await runPipeline(pipeline.id, {
      params: { selected: "original" },
    });
    await atGate(run.id);
    const key = JSON.stringify(["both", "choose", "choose"]);
    const deadline = state(run.id)["conditionalFrames"][key].deadline;
    expect(deadline).toBeLessThanOrEqual(Date.now() + 400);
    await paused(run.id);
    await resumeRun(run.id);
    await atGate(run.id);
    expect(state(run.id)["conditionalFrames"][key].deadline).toBe(deadline);
    await paused(run.id);
    await Bun.sleep(Math.max(0, deadline - Date.now()) + 5);
    _evictPipelineCacheForTesting();
    await resumeRun(run.id);
    await waitFor(() => getRun(run.id)?.status !== "running");
    expect(getRun(run.id)?.status).toBe("failed");
    expect(getRun(run.id)?.error?.code).toBe("STEP_TIMEOUT");
    expect(getRun(run.id)?.context["done"]).toBeUndefined();
  });

  for (const timed of [false, true]) {
    test(`legacy branch decisions ${timed ? "reject an unknown original execution budget" : "still resume when no execution budget was configured"}`, async () => {
      const pipeline = createPipeline(
        definition([
          {
            ...choice("choose", ["gate", "done"]),
            ...(timed && { timeout: 60_000 }),
          },
          gate(),
          mark("done"),
        ]),
      );
      const run = await runPipeline(pipeline.id, {
        params: { selected: "original" },
      });
      await atGate(run.id);
      await paused(run.id);
      const saved = state(run.id);
      const frame = saved["conditionalFrames"]['["choose"]'];
      frame.version = 1;
      delete frame.deadline;
      delete frame.context;
      delete frame.completed;
      saveState(run.id, saved);
      _evictPipelineCacheForTesting();
      if (timed) {
        await expect(resumeRun(run.id)).rejects.toMatchObject({
          code: "UNSAFE_CONDITIONAL_RESUME",
        });
        expect(getRun(run.id)?.status).toBe("paused");
      } else {
        await resumeRun(run.id);
        const completed = await finish(run.id);
        expect(completed.context["done"]).toBe(true);
      }
    });
  }

  test("sequential iterations retain nested branch context, completed effects and the current quorum", async () => {
    const marker = join(
      mkdtempSync(join(tmpdir(), "conditional-loop-quorum-")),
      "effects.txt",
    );
    const inner = choice("inner", ["gate"], ["gate"]);
    if (inner.config.type === "conditional")
      inner.config.config.condition = "${context.index} == 0";
    const pipeline = createPipeline(
      definition([
        sequentialLoop(["reset", "choose"]),
        mark("reset", "selected", "original"),
        choice("choose", ["write", "mutate", "inner"], ["wrong"]),
        script("write", 'printf "%s|" "$PIPELINE_INDEX" >> "$MARKER"', {
          MARKER: marker,
        }),
        mark("mutate", "selected", "changed"),
        inner,
        gate(),
        mark("wrong"),
      ]),
    );
    const run = await runPipeline(pipeline.id, {
      params: { item: "outer", index: 42 },
    });
    await atGate(run.id);
    expect(approve(run.id, "gate", "alice")).toBe(true);
    expect(approve(run.id)).toBe(true);
    await waitFor(
      () =>
        getRun(run.id)?.context["index"] === 1 &&
        getRun(run.id)?.steps.find((step) => step.id === "gate")?.approvals
          ?.length === 0,
    );
    expect(approve(run.id, "gate", "alice")).toBe(true);
    await paused(run.id);
    const saved = state(run.id);
    expect(saved["loopFrames"]['["loop"]'].activeStepId).toBe("choose");
    expect(Object.keys(saved["conditionalFrames"]).sort()).toEqual(
      ['["loop","1","choose","inner"]', '["loop","1","choose"]'].sort(),
    );
    expect(saved["conditionalFrames"]['["loop","1","choose"]']).toMatchObject({
      branch: "then",
      completedChildren: ["write", "mutate"],
      activeStepId: "inner",
      context: { index: 1, selected: "changed" },
    });
    expect(
      saved["conditionalFrames"]['["loop","1","choose","inner"]'].branch,
    ).toBe("else");
    _evictPipelineCacheForTesting();
    await resumeRun(run.id);
    await atGate(run.id);
    expect(approve(run.id, "gate", "alice")).toBe(false);
    expect(approve(run.id)).toBe(true);
    await waitFor(() => getRun(run.id)?.status !== "running");
    expect(getRun(run.id)?.status).toBe("completed");
    expect(getRun(run.id)?.context).toMatchObject({ item: "outer", index: 42 });
    expect(getRun(run.id)?.context["results"]).toHaveLength(2);
    expect(getRun(run.id)?.context["wrong"]).toBeUndefined();
    expect(readFileSync(marker, "utf8")).toBe("0|1|");
  });

  test("a resumed loop keeps its original budget after the interrupted conditional completes", async () => {
    const pipeline = createPipeline(
      definition([
        { ...sequentialLoop(["choose"]), timeout: 400 },
        choice("choose", ["gate"]),
        gate(),
        mark("after"),
      ]),
    );
    const run = await runPipeline(pipeline.id, {
      params: { selected: "original" },
    });
    await atGate(run.id);
    const deadline = state(run.id)["loopFrames"]['["loop"]'].deadline;
    expect(Number.isSafeInteger(deadline)).toBe(true);
    await paused(run.id);
    await Bun.sleep(150);
    await resumeRun(run.id);
    await atGate(run.id);
    expect(approve(run.id, "gate", "alice")).toBe(true);
    expect(approve(run.id)).toBe(true);
    await waitFor(
      () =>
        getRun(run.id)?.context["index"] === 1 &&
        getRun(run.id)?.steps.find((step) => step.id === "gate")?.approvals
          ?.length === 0,
    );
    expect(state(run.id)["loopFrames"]['["loop"]'].deadline).toBe(deadline);
    expect(
      state(run.id)["conditionalFrames"]['["loop","1","choose"]'].deadline,
    ).toBe(deadline);
    await Bun.sleep(Math.max(0, deadline - Date.now()) + 10);
    await waitFor(() => getRun(run.id)?.status !== "running");
    expect(getRun(run.id)?.status).toBe("failed");
    expect(getRun(run.id)?.error?.code).toBe("STEP_TIMEOUT");
    expect(getRun(run.id)?.context["results"]).toHaveLength(1);
    expect(getRun(run.id)?.context["after"]).toBeUndefined();
  });

  for (const timed of [false, true]) {
    test(`a legacy loop checkpoint ${timed ? "cannot reset its missing original budget" : "can retain an untimed current conditional invocation"}`, async () => {
      const pipeline = createPipeline(
        definition([
          {
            ...sequentialLoop(["choose"], { count: 1 }),
            ...(timed && { timeout: 60_000 }),
          },
          choice("choose", ["gate"]),
          gate(),
          mark("done"),
        ]),
      );
      const run = await runPipeline(pipeline.id, {
        params: { selected: "original" },
      });
      await atGate(run.id);
      await paused(run.id);
      const saved = state(run.id);
      saved["loopFrames"]['["loop"]'].version = 1;
      delete saved["loopFrames"]['["loop"]'].deadline;
      saveState(run.id, saved);
      _evictPipelineCacheForTesting();
      if (timed) {
        await expect(resumeRun(run.id)).rejects.toMatchObject({
          code: "UNSAFE_LOOP_RESUME",
        });
        expect(getRun(run.id)?.status).toBe("paused");
      } else {
        await resumeRun(run.id);
        expect((await finish(run.id)).context["done"]).toBe(true);
      }
    });
  }

  test("a conditional in a parallel-owned loop reattaches its current child without repeating earlier child effects", async () => {
    const marker = join(
      mkdtempSync(join(tmpdir(), "conditional-loop-child-")),
      "effects.txt",
    );
    const child = createPipeline(
      definition([
        script("write", 'printf "%s|" "$PIPELINE_VALUE" >> "$MARKER"', {
          MARKER: marker,
        }),
        gate(),
        mark("childDone"),
      ]),
    );
    const task = childStep("child", child.id);
    if (task.config.type === "sub_pipeline")
      task.config.config.inputs = { value: "${context.item}" };
    const select = choice("choose", ["child"], ["child"]);
    if (select.config.type === "conditional")
      select.config.config.condition = "${context.index} == 0";
    const parent = createPipeline(
      definition([
        parallel("both", ["outer", "other"]),
        choice("outer", ["mutate", "loop"], ["wrong"]),
        mark("mutate", "selected", "changed"),
        sequentialLoop(["choose"], {
          mode: "for_each",
          collection: "${context.items}",
        }),
        select,
        task,
        mark("other"),
        mark("wrong"),
        mark("done"),
      ]),
    );
    const run = await runPipeline(parent.id, {
      params: {
        selected: "original",
        items: ["first", "second"],
        item: "outer",
        index: 42,
      },
    });
    const receipts = () => state(run.id)["subPipelines"] ?? {};
    await waitFor(() => Object.keys(receipts()).length === 1);
    const firstKey = JSON.stringify([
      "both",
      "outer",
      "outer",
      "loop",
      "0",
      "choose",
      "child",
    ]);
    const firstId = receipts()[firstKey].childRunId;
    await finish(firstId);
    await waitFor(() => Object.keys(receipts()).length === 2);
    const secondKey = JSON.stringify([
      "both",
      "outer",
      "outer",
      "loop",
      "1",
      "choose",
      "child",
    ]);
    const secondId = receipts()[secondKey].childRunId;
    expect(secondId).not.toBe(firstId);
    await atGate(secondId);
    expect(approve(secondId, "gate", "alice")).toBe(true);
    await paused(run.id);
    expect(getRun(secondId)?.status).toBe("paused");
    const admitted = structuredClone(receipts());
    _evictPipelineCacheForTesting();
    await resumeRun(run.id);
    await atGate(secondId);
    expect(approve(secondId, "gate", "alice")).toBe(false);
    expect(approve(secondId)).toBe(true);
    await waitFor(() => getRun(run.id)?.status !== "running");
    expect(getRun(run.id)?.status).toBe("completed");
    expect(receipts()).toEqual(admitted);
    expect(getRun(run.id)?.context).toMatchObject({
      done: true,
      item: "outer",
      index: 42,
    });
    expect(getRun(run.id)?.context["results"]).toHaveLength(2);
    expect(getRun(run.id)?.context["wrong"]).toBeUndefined();
    expect(readFileSync(marker, "utf8")).toBe("first|second|");
  });

  test("a loop rejects missing or foreign current branch receipts even after an earlier iteration completed", async () => {
    const pipeline = createPipeline(
      definition([
        sequentialLoop(["choose"]),
        choice("choose", ["gate"]),
        gate(),
      ]),
    );
    const run = await runPipeline(pipeline.id, {
      params: { selected: "original" },
    });
    await atGate(run.id);
    expect(approve(run.id, "gate", "alice")).toBe(true);
    expect(approve(run.id)).toBe(true);
    await waitFor(
      () =>
        getRun(run.id)?.context["index"] === 1 &&
        getRun(run.id)?.steps.find((step) => step.id === "gate")?.approvals
          ?.length === 0,
    );
    await paused(run.id);
    expect(getRun(run.id)?.executedStepIds).toContain("choose");
    const saved = state(run.id);
    const key = '["loop","1","choose"]';
    const frame = saved["conditionalFrames"][key];
    for (const conditionalFrames of [
      {},
      { [key]: { ...frame, context: undefined } },
      { [key]: { ...frame, completed: undefined } },
      { '["loop","0","choose"]': frame },
    ]) {
      saveState(run.id, { ...saved, conditionalFrames });
      _evictPipelineCacheForTesting();
      await expect(resumeRun(run.id)).rejects.toMatchObject({
        code: "UNSAFE_CONDITIONAL_RESUME",
      });
      expect(getRun(run.id)?.status).toBe("paused");
    }
  });

  test("a conditional loop cannot replay its unfinished current script despite an earlier completed invocation", async () => {
    const marker = join(
      mkdtempSync(join(tmpdir(), "conditional-loop-effects-")),
      "effects.txt",
    );
    const pipeline = createPipeline(
      definition([
        sequentialLoop(["choose"]),
        choice("choose", ["write"]),
        script(
          "write",
          'printf "%s|" "$PIPELINE_INDEX" >> "$MARKER"; if [ "$PIPELINE_INDEX" = 1 ]; then while [ ! -f "$MARKER.release" ]; do sleep 0.01; done; fi',
          { MARKER: marker },
        ),
      ]),
    );
    const run = await runPipeline(pipeline.id, {
      params: { selected: "original" },
    });
    await waitFor(
      () => existsSync(marker) && readFileSync(marker, "utf8") === "0|1|",
    );
    expect(getRun(run.id)?.executedStepIds).toContain("write");
    await paused(run.id);
    await expect(resumeRun(run.id)).rejects.toMatchObject({
      code: "UNSAFE_CONDITIONAL_RESUME",
    });
    expect(readFileSync(marker, "utf8")).toBe("0|1|");
  });

  test("a failed conditional admission transaction starts no child effects", async () => {
    const marker = join(
      mkdtempSync(join(tmpdir(), "conditional-admission-")),
      "effects.txt",
    );
    const pipeline = createPipeline(
      definition([
        sequentialLoop(["choose"]),
        choice("choose", ["write"]),
        script("write", 'printf x >> "$MARKER"', { MARKER: marker }),
      ]),
    );
    sqlite.exec(`CREATE TEMP TRIGGER reject_conditional_admission BEFORE UPDATE ON pipeline_run_snapshots
      WHEN (SELECT pipeline_id FROM pipeline_runs WHERE id = NEW.run_id) = '${pipeline.id}'
        AND EXISTS (SELECT 1 FROM json_each(NEW.execution_state, '$.conditionalFrames'))
      BEGIN SELECT RAISE(ABORT, 'branch receipt unavailable'); END`);
    try {
      const run = await runPipeline(pipeline.id, {
        params: { selected: "original" },
      });
      await waitFor(() => state(run.id)["executionSettled"] === true);
      expect(getRun(run.id)?.status).toBe("failed");
      expect(getRun(run.id)?.error?.message).toContain(
        "branch receipt unavailable",
      );
      expect(existsSync(marker)).toBe(false);
      expect(state(run.id)["conditionalFrames"]).toEqual({});
    } finally {
      sqlite.exec("DROP TRIGGER reject_conditional_admission");
    }
  });

  test("retains the chosen branch, original definition, guard, completed effects and quorum", async () => {
    const marker = join(
      mkdtempSync(join(tmpdir(), "conditional-effect-")),
      "effects.txt",
    );
    const pipeline = createPipeline(
      definition([
        {
          ...choice(
            "choose",
            ["write", "mutate", "guard", "gate", "done"],
            ["wrong"],
          ),
          condition: "${context.allowed}",
        },
        script("write", 'printf x >> "$MARKER"', { MARKER: marker }),
        mark("mutate", "selected", "changed"),
        mark("guard", "allowed", false),
        gate(),
        mark("done"),
        mark("wrong"),
      ]),
    );
    const run = await runPipeline(pipeline.id, {
      params: { selected: "original", allowed: true },
    });
    await atGate(run.id);
    expect(approve(run.id, "gate", "alice")).toBe(true);
    const deadline = state(run.id)["approvals"]["gate"].deadline;
    await paused(run.id);
    updatePipeline(pipeline.id, { steps: [mark("replacement")] });
    await resumeRun(run.id);
    await atGate(run.id);
    expect(approve(run.id, "gate", "alice")).toBe(false);
    expect(state(run.id)["approvals"]["gate"].deadline).toBe(deadline);
    expect(approve(run.id)).toBe(true);
    await waitFor(() => getRun(run.id)?.status === "completed");
    const completed = getRun(run.id)!;
    expect(completed.pipelineVersion).toBe(1);
    expect(completed.context["done"]).toBe(true);
    expect(completed.context["wrong"]).toBeUndefined();
    expect(completed.context["replacement"]).toBeUndefined();
    expect(readFileSync(marker, "utf8")).toBe("x");
    expect(state(run.id)["conditionalFrames"]).toEqual({});
  });

  test("keeps nested decisions and rejects an unchosen invocation before claiming the run", async () => {
    const pipeline = createPipeline(
      definition([
        choice("outer", ["inner"], ["outerWrong"]),
        choice("inner", ["mutate", "gate", "done"], ["innerWrong"]),
        mark("mutate", "selected", "changed"),
        gate(),
        mark("done"),
        mark("outerWrong"),
        mark("innerWrong"),
      ]),
    );
    const run = await runPipeline(pipeline.id, {
      params: { selected: "original" },
    });
    await atGate(run.id);
    await paused(run.id);
    const saved = state(run.id);
    expect(Object.keys(saved["conditionalFrames"])).toEqual([
      '["outer"]',
      '["outer","inner"]',
    ]);
    const corrupt = structuredClone(saved);
    corrupt["conditionalFrames"]['["outer","outerWrong"]'] = {
      ...corrupt["conditionalFrames"]['["outer","inner"]'],
      stepId: "outerWrong",
    };
    saveState(run.id, corrupt);
    await expect(resumeRun(run.id)).rejects.toMatchObject({
      code: "UNSAFE_CONDITIONAL_RESUME",
    });
    expect(getRun(run.id)?.status).toBe("paused");
    saveState(run.id, saved);
    await resumeRun(run.id);
    const done = await finish(run.id);
    expect(done.context["done"]).toBe(true);
    expect(done.context["outerWrong"]).toBeUndefined();
    expect(done.context["innerWrong"]).toBeUndefined();
  });

  for (const conflicting of [false, true]) {
    test(`retains parallel conditional ownership with ${conflicting ? "conflicting" : "disjoint"} writes`, async () => {
      const pipeline = createPipeline(
        definition([
          parallel("both", ["left", "right"]),
          choice("left", ["leftWrite", "leftGate"]),
          choice("right", ["rightWrite", "rightGate"]),
          mark("leftWrite", conflicting ? "shared" : "leftValue", "left"),
          mark("rightWrite", conflicting ? "shared" : "rightValue", "right"),
          gate("leftGate"),
          gate("rightGate"),
        ]),
      );
      const run = await runPipeline(pipeline.id, {
        params: { selected: "original" },
      });
      await atGate(run.id, "leftGate");
      await atGate(run.id, "rightGate");
      await paused(run.id);
      expect(Object.keys(state(run.id)["conditionalFrames"]).sort()).toEqual([
        '["both","left","left"]',
        '["both","right","right"]',
      ]);
      await resumeRun(run.id);
      await atGate(run.id, "leftGate");
      await atGate(run.id, "rightGate");
      for (const id of ["leftGate", "rightGate"]) {
        expect(approve(run.id, id, "alice")).toBe(true);
        expect(approve(run.id, id)).toBe(true);
      }
      await waitFor(() =>
        ["completed", "failed"].includes(getRun(run.id)!.status),
      );
      if (conflicting)
        expect(getRun(run.id)?.error?.code).toBe("PARALLEL_CONTEXT_CONFLICT");
      else
        expect(getRun(run.id)?.context).toMatchObject({
          leftValue: "left",
          rightValue: "right",
        });
    });
  }

  test("resumes a supported sequential loop beneath a changed conditional predicate", async () => {
    const pipeline = createPipeline(
      definition([
        choice("choose", ["mutate", "loop", "done"], ["wrong"]),
        mark("mutate", "selected", "changed"),
        {
          id: "loop",
          name: "loop",
          type: "loop",
          config: {
            type: "loop",
            config: {
              mode: "times",
              count: 2,
              maxIterations: 2,
              steps: ["gate"],
              itemVariable: "item",
              indexVariable: "index",
              outputVariable: "results",
            },
          },
        },
        gate(),
        mark("done"),
        mark("wrong"),
      ]),
    );
    const run = await runPipeline(pipeline.id, {
      params: { selected: "original" },
    });
    await atGate(run.id);
    await paused(run.id);
    await resumeRun(run.id);
    for (const index of [0, 1]) {
      await waitFor(
        () =>
          state(run.id)["loopFrames"]['["choose","loop"]']?.nextIteration ===
            index &&
          getRun(run.id)?.steps.find((step) => step.id === "gate")?.status ===
            "running",
      );
      expect(approve(run.id, "gate", "alice")).toBe(true);
      expect(approve(run.id)).toBe(true);
    }
    await waitFor(() => getRun(run.id)?.status === "completed");
    expect(getRun(run.id)?.context).toMatchObject({
      done: true,
      selected: "changed",
    });
    expect(getRun(run.id)?.context["results"]).toHaveLength(2);
    expect(getRun(run.id)?.context["wrong"]).toBeUndefined();
  });

  for (const concurrency of [1, 2]) {
    test(`makes fresh decisions in successive loop invocations with concurrency ${concurrency}`, async () => {
      const marker = join(
        mkdtempSync(join(tmpdir(), "conditional-iterations-")),
        "values.txt",
      );
      const select = choice("choose", ["then"], ["else"]);
      if (select.config.type === "conditional")
        select.config.config.condition = "${context.item} == yes";
      const pipeline = createPipeline(
        definition([
          {
            id: "loop",
            name: "loop",
            type: "loop",
            config: {
              type: "loop",
              config: {
                mode: "for_each",
                collection: "${context.items}",
                steps: ["choose"],
                maxIterations: 3,
                parallel: concurrency > 1,
                parallelLimit: concurrency,
                itemVariable: "item",
                indexVariable: "index",
                outputVariable: "results",
              },
            },
          },
          select,
          script("then", 'printf T >> "$MARKER"', { MARKER: marker }),
          script("else", 'printf F >> "$MARKER"', { MARKER: marker }),
        ]),
      );
      const run = await runPipeline(pipeline.id, {
        params: { items: ["yes", "no", "yes"] },
      });
      await waitFor(() => getRun(run.id)?.status === "completed");
      expect(readFileSync(marker, "utf8").split("").sort().join("")).toBe(
        "FTT",
      );
      expect(state(run.id)["conditionalFrames"]).toEqual({});
    });
  }

  test("rejects missing, malformed and inconsistent branch receipts before resuming", async () => {
    const pipeline = createPipeline(
      definition([choice("choose", ["gate", "done"]), gate(), mark("done")]),
    );
    const run = await runPipeline(pipeline.id, {
      params: { selected: "original" },
    });
    await atGate(run.id);
    await paused(run.id);
    const saved = state(run.id);
    const mutations = [
      (value: Record<string, any>) => {
        delete value["conditionalFrames"];
      },
      (value: Record<string, any>) => {
        value["conditionalFrames"] = [];
      },
      (value: Record<string, any>) => {
        value["conditionalFrames"]['["choose"]'].branch = "wrong";
      },
      (value: Record<string, any>) => {
        value["conditionalFrames"]['["choose"]'].completedChildren = ["done"];
      },
      (value: Record<string, any>) => {
        value["conditionalFrames"]['["choose"]'].activeStepId = "done";
      },
    ];
    for (const mutate of mutations) {
      const corrupt = structuredClone(saved);
      mutate(corrupt);
      saveState(run.id, corrupt);
      await expect(resumeRun(run.id)).rejects.toMatchObject({
        code: "UNSAFE_CONDITIONAL_RESUME",
      });
      expect(getRun(run.id)?.status).toBe("paused");
      expect(getRun(run.id)?.context["done"]).toBeUndefined();
    }
    saveState(run.id, saved);
  });

  for (const nested of [false, true]) {
    test(`refuses unfinished script effects ${nested ? "through nested parallel children" : "in the selected branch"}`, async () => {
      const marker = join(
        mkdtempSync(join(tmpdir(), "conditional-uncertain-")),
        "effect.txt",
      );
      const pipeline = createPipeline(
        definition([
          choice("choose", [nested ? "outer" : "write"]),
          ...(nested
            ? [parallel("outer", ["inner"]), parallel("inner", ["write"])]
            : []),
          script("write", 'printf x >> "$MARKER"; sleep 10', {
            MARKER: marker,
          }),
        ]),
      );
      const run = await runPipeline(pipeline.id, {
        params: { selected: "original" },
      });
      await waitFor(() => existsSync(marker));
      await paused(run.id);
      await expect(resumeRun(run.id)).rejects.toMatchObject({
        code: "UNSAFE_CONDITIONAL_RESUME",
      });
      expect(readFileSync(marker, "utf8")).toBe("x");
    });
  }

  test("permits a consumed conditional with no remaining frame while later work is paused", async () => {
    const pipeline = createPipeline(
      definition([
        choice("choose", ["mutate"]),
        mark("mutate", "selected", "changed"),
        gate(),
        mark("done"),
      ]),
    );
    const run = await runPipeline(pipeline.id, {
      params: { selected: "original" },
    });
    await atGate(run.id);
    await paused(run.id);
    expect(state(run.id)["conditionalFrames"]).toEqual({});
    await resumeRun(run.id);
    const done = await finish(run.id);
    expect(done.context["done"]).toBe(true);
  });

  test("clears abandoned nested decisions after explicit continueOnFailure", async () => {
    const pipeline = createPipeline(
      definition([
        { ...choice("outer", ["inner"]), continueOnFailure: true },
        choice("inner", ["fail"]),
        script("fail", "exit 1"),
        gate(),
        mark("done"),
      ]),
    );
    const run = await runPipeline(pipeline.id, {
      params: { selected: "original" },
    });
    await atGate(run.id);
    await paused(run.id);
    expect(state(run.id)["conditionalFrames"]).toEqual({});
    await resumeRun(run.id);
    expect((await finish(run.id)).context["done"]).toBe(true);
  });

  for (const outside of [true, false]) {
    test(`reattaches the exact paused child with parallel ${outside ? "outside" : "inside"} the chosen conditional`, async () => {
      const child = createPipeline(definition([gate(), mark("childDone")]));
      const task = childStep("child", child.id);
      if (task.config.type === "sub_pipeline")
        task.config.config.inputs = { value: "${context.value}" };
      const parent = createPipeline(
        definition([
          ...(outside
            ? [
                parallel("both", ["choose", "other"]),
                choice("choose", ["mutate", "value", "child"]),
              ]
            : [
                choice("choose", ["mutate", "value", "both"]),
                parallel("both", ["child", "other"]),
              ]),
          mark("mutate", "selected", "changed"),
          mark("value", "value", "branch-owned"),
          task,
          mark("other"),
          mark("done"),
        ]),
      );
      const run = await runPipeline(parent.id, {
        params: { selected: "original" },
      });
      const key = outside
        ? '["both","choose","choose","child"]'
        : '["choose","both","child","child"]';
      await waitFor(() => state(run.id)["subPipelines"]?.[key] !== undefined);
      const receipt = state(run.id)["subPipelines"][key];
      const childId = receipt.childRunId;
      await atGate(childId);
      expect(approve(childId, "gate", "alice")).toBe(true);
      await paused(run.id);
      expect(getRun(childId)?.status).toBe("paused");
      await resumeRun(run.id);
      await atGate(childId);
      expect(approve(childId, "gate", "alice")).toBe(false);
      expect(approve(childId)).toBe(true);
      await waitFor(() => getRun(run.id)?.status === "completed");
      expect(getRun(run.id)?.context).toMatchObject({
        done: true,
        other: true,
        child_result: {
          runId: childId,
          context: { value: "branch-owned", childDone: true },
        },
      });
      expect(state(run.id)["subPipelines"][key].deadline).toBe(
        receipt.deadline,
      );
      expect(
        sqlite
          .query(
            "SELECT COUNT(*) AS n FROM pipeline_runs WHERE pipeline_id = ?",
          )
          .get(child.id),
      ).toEqual({ n: 1 });
    });
  }

  test("a missing conditional decision rejects before adopting its correctly journaled child", async () => {
    const child = createPipeline(definition([gate()]));
    const parent = createPipeline(
      definition([
        choice("choose", ["child"]),
        childStep("child", child.id),
        mark("done"),
      ]),
    );
    const run = await runPipeline(parent.id, {
      params: { selected: "original" },
    });
    await waitFor(
      () => state(run.id)["subPipelines"]?.['["choose","child"]'] !== undefined,
    );
    const childId = state(run.id)["subPipelines"]['["choose","child"]']
      .childRunId;
    await atGate(childId);
    await paused(run.id);
    const childBefore = state(childId);
    const legacy = state(run.id);
    delete legacy["conditionalFrames"];
    saveState(run.id, legacy);
    await expect(resumeRun(run.id)).rejects.toMatchObject({
      code: "UNSAFE_CONDITIONAL_RESUME",
    });
    expect(getRun(childId)?.status).toBe("paused");
    expect(state(childId)).toEqual(childBefore);
    expect(getRun(run.id)?.context["done"]).toBeUndefined();
    expect(
      sqlite
        .query("SELECT COUNT(*) AS n FROM pipeline_runs WHERE pipeline_id = ?")
        .get(child.id),
    ).toEqual({ n: 1 });
  });

  test("keeps a failed descendant child consumed after its conditional explicitly continues", async () => {
    const child = createPipeline(definition([script("fail", "exit 1")]));
    const parent = createPipeline(
      definition([
        { ...choice("choose", ["child"]), continueOnFailure: true },
        childStep("child", child.id),
        gate(),
        mark("done"),
      ]),
    );
    const run = await runPipeline(parent.id, {
      params: { selected: "original" },
    });
    await atGate(run.id);
    await paused(run.id);
    const childId = state(run.id)["subPipelines"]['["choose","child"]']
      .childRunId;
    expect(getRun(childId)?.status).toBe("failed");
    await resumeRun(run.id);
    expect((await finish(run.id)).context["done"]).toBe(true);
    expect(getRun(childId)?.status).toBe("failed");
    expect(
      sqlite
        .query("SELECT COUNT(*) AS n FROM pipeline_runs WHERE pipeline_id = ?")
        .get(child.id),
    ).toEqual({ n: 1 });
  });

  test("resumes a child past a consumed conditional without retrying its failed script", async () => {
    const marker = join(
      mkdtempSync(join(tmpdir(), "conditional-child-failure-")),
      "effect.txt",
    );
    const child = createPipeline({
      ...definition([
        { ...choice("choose", ["fail"]), continueOnFailure: true },
        script("fail", 'printf x >> "$MARKER"; exit 1', { MARKER: marker }),
        gate(),
        mark("childDone"),
      ]),
      contextDefaults: { selected: "original" },
    });
    const parent = createPipeline(
      definition([childStep("child", child.id), mark("done")]),
    );
    const run = await runPipeline(parent.id);
    await waitFor(
      () => state(run.id)["subPipelines"]?.['["child"]'] !== undefined,
    );
    const childId = state(run.id)["subPipelines"]['["child"]'].childRunId;
    await atGate(childId);
    await paused(run.id);
    await resumeRun(run.id);
    await finish(childId);
    await waitFor(() => getRun(run.id)?.status === "completed");
    expect(readFileSync(marker, "utf8")).toBe("x");
    expect(getRun(run.id)?.context["done"]).toBe(true);
  });

  test("a chosen child with uncertain external effects rejects before downstream work", async () => {
    const marker = join(
      mkdtempSync(join(tmpdir(), "conditional-child-uncertain-")),
      "effect.txt",
    );
    const child = createPipeline(
      definition([
        script("write", 'printf x >> "$MARKER"; sleep 10', { MARKER: marker }),
      ]),
    );
    const parent = createPipeline(
      definition([
        choice("choose", ["child"]),
        childStep("child", child.id),
        mark("done"),
      ]),
    );
    const run = await runPipeline(parent.id, {
      params: { selected: "original" },
    });
    await waitFor(() => existsSync(marker));
    await paused(run.id);
    await expect(resumeRun(run.id)).rejects.toMatchObject({
      code: "UNSAFE_SUB_PIPELINE_RESUME",
    });
    expect(getRun(run.id)?.context["done"]).toBeUndefined();
    expect(readFileSync(marker, "utf8")).toBe("x");
    expect(
      sqlite
        .query("SELECT COUNT(*) AS n FROM pipeline_runs WHERE pipeline_id = ?")
        .get(child.id),
    ).toEqual({ n: 1 });
  });

  for (const looped of [false, true]) {
    for (const completedChild of [false, true]) {
      test(`a killed owner preserves nested choices${looped ? " in a sequential loop" : ""} with its child ${completedChild ? "completed before the parent receipt" : "waiting for its remaining vote"}`, async () => {
        const directory = mkdtempSync(
          join(tmpdir(), "conditional-child-restart-"),
        );
        const database = join(directory, "gateway.db");
        const marker = join(directory, "effects.txt");
        const ready = join(directory, "ready.json");
        const modulePath = new URL(
          "../services/pipeline.service.ts",
          import.meta.url,
        ).pathname;
        const databaseModule = new URL("../db/index.ts", import.meta.url)
          .pathname;
        const childDefinition = definition([
          script("write", 'printf once >> "$MARKER"', { MARKER: marker }),
          gate(),
          mark("childDone"),
        ]);
        const parentDefinition = definition([
          ...(looped ? [sequentialLoop(["outer"], { count: 1 })] : []),
          {
            ...choice("outer", ["inner"], ["outerWrong"]),
            condition: "${context.allowed}",
          },
          choice("inner", ["mutate", "guard", "child", "done"], ["innerWrong"]),
          mark("mutate", "selected", "changed"),
          mark("guard", "allowed", false),
          childStep("child", "pending"),
          mark("done"),
          mark("outerWrong"),
          mark("innerWrong"),
        ]);
        const prelude = `
        import assert from "node:assert/strict";
        import * as p from ${JSON.stringify(modulePath)};
        import { sqlite } from ${JSON.stringify(databaseModule)};
        const waitFor = async check => {
          const deadline = Date.now() + 10000;
          while (!check()) { if (Date.now() > deadline) throw new Error("Child recovery timeout"); await Bun.sleep(2); }
        };
      `;
        const env = {
          ...process.env,
          DB_FILE_NAME: database,
          NODE_ENV: "test",
          LOG_LEVEL: "silent",
        };
        const owner = Bun.spawn(
          [
            process.execPath,
            "--smol",
            "-e",
            prelude +
              `
        const child = p.createPipeline(${JSON.stringify(childDefinition)});
        const definition = ${JSON.stringify(parentDefinition)};
        definition.steps.find(step => step.id === "child").config.config.pipelineId = child.id;
        const parent = p.createPipeline(definition);
        ${completedChild ? `sqlite.exec("CREATE TEMP TRIGGER lose_parent_receipt BEFORE UPDATE ON pipeline_step_results WHEN NEW.run_id IN (SELECT id FROM pipeline_runs WHERE pipeline_id = '" + parent.id + "') AND NEW.step_id = 'child' AND NEW.status = 'completed' BEGIN SELECT RAISE(ABORT, 'fixture lost completion receipt'); END");` : ""}
        const run = await p.runPipeline(parent.id, { params: { selected: "original", allowed: true } });
        let childId;
        await waitFor(() => { childId = sqlite.query("SELECT id FROM pipeline_runs WHERE pipeline_id = ?").get(child.id)?.id; return childId && p.getRun(childId).steps.find(step => step.id === "gate").approvals !== undefined; });
        assert.equal(p.submitApproval(childId, "gate", { userId: "alice", decision: "approved", timestamp: new Date() }), true);
        ${
          completedChild
            ? `
        assert.equal(p.submitApproval(childId, "gate", { userId: "bob", decision: "approved", timestamp: new Date() }), true);
        await waitFor(() => p.getRun(childId).status === "completed" && JSON.parse(sqlite.query("SELECT execution_state FROM pipeline_run_snapshots WHERE run_id = ?").get(childId).execution_state).executionSettled === true);
        await waitFor(() => run.status === "failed");
        assert.equal(sqlite.query("SELECT status FROM pipeline_runs WHERE id = ?").get(run.id).status, "running");
        `
            : ""
        }
        p.updatePipeline(parent.id, { steps: ${JSON.stringify([mark("replacement")])} });
        await Bun.write(${JSON.stringify(ready)}, JSON.stringify({ runId: run.id, childId, childPipelineId: child.id }));
        setInterval(() => {}, 1000); await new Promise(() => {});
      `,
          ],
          { env, stdout: "ignore", stderr: "pipe" },
        );
        const errors = new Response(owner.stderr).text();
        let recovered: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
        try {
          await waitFor(() => existsSync(ready) || owner.exitCode !== null);
          if (!existsSync(ready)) throw new Error(await errors);
          const saved = JSON.parse(readFileSync(ready, "utf8"));
          expect(readFileSync(marker, "utf8")).toBe("once");
          owner.kill("SIGKILL");
          await owner.exited;
          recovered = Bun.spawn(
            [
              process.execPath,
              "--smol",
              "-e",
              prelude +
                `
          const saved = ${JSON.stringify(saved)};
          const run = p.getRun(saved.runId);
          assert.equal(run.status, "paused");
          await p.resumeRun(run.id);
          ${
            completedChild
              ? ""
              : `
          await waitFor(() => p.getRun(saved.childId).steps.find(step => step.id === "gate").status === "running");
          assert.equal(p.submitApproval(saved.childId, "gate", { userId: "alice", decision: "approved", timestamp: new Date() }), false);
          assert.equal(p.submitApproval(saved.childId, "gate", { userId: "bob", decision: "approved", timestamp: new Date() }), true);
          `
          }
          await waitFor(() => run.status !== "running");
          assert.equal(run.status, "completed", JSON.stringify(run.error));
          assert.equal(run.pipelineVersion, 1);
          assert.equal(run.context.done, true);
          assert.equal(run.context.outerWrong, undefined);
          assert.equal(run.context.innerWrong, undefined);
          assert.equal(run.context.replacement, undefined);
          assert.equal(run.context.child_result.runId, saved.childId);
          assert.equal(run.context.child_result.context.childDone, true);
          assert.equal(sqlite.query("SELECT COUNT(*) AS n FROM pipeline_runs WHERE pipeline_id = ?").get(saved.childPipelineId).n, 1);
          console.log("recovered"); process.exit(0);
        `,
            ],
            { env, stdout: "pipe", stderr: "pipe" },
          );
          const [code, stdout, stderr] = await Promise.all([
            recovered.exited,
            new Response(recovered.stdout).text(),
            new Response(recovered.stderr).text(),
          ]);
          expect({ code, stdout, stderr }).toEqual({
            code: 0,
            stdout: "recovered\n",
            stderr: "",
          });
          expect(readFileSync(marker, "utf8")).toBe("once");
        } finally {
          if (owner.exitCode === null) owner.kill("SIGTERM");
          if (recovered?.exitCode === null) recovered.kill("SIGTERM");
          await Promise.all([owner.exited, recovered?.exited, errors]);
        }
      }, 30_000);
    }
  }
});
