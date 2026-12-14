/**
 * Pipeline Routes Tests
 *
 * Tests for the pipeline workflow engine REST API endpoints and service.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { LookupAddress, LookupAllOptions } from "node:dns";
import * as dns from "node:dns/promises";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentEvent } from "@flywheel/agent-drivers";
import { Hono } from "hono";
import * as accountService from "../caam/account.service";
import { sqlite } from "../db";
import { authMiddleware } from "../middleware/auth";
import type {
  AgentTaskConfig,
  CreatePipelineInput,
  LoopConfig,
} from "../models/pipeline";
import { pipelines } from "../routes/pipelines";
import * as agentService from "../services/agent";
import {
  _evictPipelineCacheForTesting,
  cancelRun,
  clearAll,
  createPipeline,
  getPipeline,
  getRun,
  pauseRun,
  recoverInterruptedPipelineRuns,
  resumeRun,
  runPipeline,
  submitApproval,
  submitWebhook,
  updatePipeline,
  validatePipelineSteps,
} from "../services/pipeline.service";

// ============================================================================
// Test Setup
// ============================================================================

const app = new Hono();
app.route("/pipelines", pipelines);

beforeEach(async () => {
  await clearAll();
});

afterEach(async () => {
  await clearAll();
});

// ============================================================================
// Test Data
// ============================================================================

function createTestPipelineInput(): CreatePipelineInput {
  return {
    name: "Test Pipeline",
    description: "A test pipeline",
    trigger: {
      type: "manual",
      config: { type: "manual", config: { description: "Manual trigger" } },
      enabled: true,
    },
    steps: [
      {
        id: "step1",
        name: "First Step",
        type: "script",
        config: {
          type: "script",
          config: { script: "echo 'Hello World'" },
        },
      },
      {
        id: "step2",
        name: "Second Step",
        type: "script",
        config: {
          type: "script",
          config: { script: "echo 'Goodbye'" },
        },
        dependsOn: ["step1"],
      },
    ],
    tags: ["test", "example"],
  };
}

function markerStep(id: string): CreatePipelineInput["steps"][number] {
  return {
    id,
    name: id,
    type: "transform",
    config: {
      type: "transform",
      config: {
        operations: [{ op: "set", path: id, value: true }],
        outputVariable: `${id}_snapshot`,
      },
    },
  };
}

function executionPipeline(
  steps: CreatePipelineInput["steps"],
): CreatePipelineInput {
  return {
    name: "Execution regression",
    trigger: { type: "manual", config: { type: "manual", config: {} } },
    retryPolicy: { maxRetries: 0, initialDelay: 1, maxDelay: 1 },
    steps,
  };
}

async function waitForPipeline(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!check()) {
    if (Date.now() >= deadline)
      throw new Error("Pipeline did not reach expected state");
    await Bun.sleep(1);
  }
}

function storedTaskState(runId: string): {
  agentTasks?: Record<
    string,
    {
      stepId: string;
      attempts: Array<Record<string, unknown>>;
      failover?: {
        workspaceId: string;
        provider: string;
        accountIds: string[];
        deadline: number;
        candidates?: Array<{ accountId: string; profileName: string }>;
      };
    }
  >;
  executionSettled?: boolean;
} {
  const row = sqlite
    .query(
      "SELECT execution_state FROM pipeline_run_snapshots WHERE run_id = ?",
    )
    .get(runId) as { execution_state: string };
  return JSON.parse(row.execution_state);
}

function storedAttempts(runId: string): Array<Record<string, unknown>> {
  return (
    storedTaskState(runId).agentTasks?.[JSON.stringify(["task"])]?.attempts ??
    []
  );
}

describe("Pipeline step execution deadlines", () => {
  function slowStep(id = "wait"): CreatePipelineInput["steps"][number] {
    return {
      id,
      name: id,
      type: "wait",
      config: {
        type: "wait",
        config: { mode: "duration", duration: 10_000, timeout: 20_000 },
      },
    };
  }

  test("rejects unusable deadlines before accepting a definition", async () => {
    for (const timeout of [0, -1, 0.5, 2_147_483_648, Infinity, NaN]) {
      expect(() => validatePipelineSteps([{ ...slowStep(), timeout }])).toThrow(
        "timeout must be an integer between 1 and 2147483647",
      );
    }
    const response = await app.request("/pipelines", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        executionPipeline([{ ...slowStep(), timeout: 2_147_483_648 }]),
      ),
    });
    expect(response.status).toBe(400);
  });

  test("persists timeout failure and cannot continue past an expired hard budget", async () => {
    const run = await runPipeline(
      createPipeline(
        executionPipeline([
          { ...slowStep(), timeout: 25, continueOnFailure: true },
          markerStep("after_wait"),
        ]),
      ).id,
    );
    await waitForPipeline(() => run.status !== "running");
    expect(run.status).toBe("failed");
    expect(run.error?.code).toBe("STEP_TIMEOUT");
    expect(run.steps[0]?.result).toMatchObject({
      success: false,
      retryCount: 0,
      error: { code: "STEP_TIMEOUT" },
    });
    expect(run.context["after_wait"]).toBeUndefined();
    expect(run.executedStepIds).toEqual([]);
    _evictPipelineCacheForTesting();
    const saved = getRun(run.id);
    expect(saved?.status).toBe("failed");
    expect(saved?.error?.code).toBe("STEP_TIMEOUT");
    expect(saved?.steps[0]?.result?.error?.code).toBe("STEP_TIMEOUT");
  });

  test("includes retry backoff in the deadline without dispatching another command", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pipeline-step-retry-"));
    const attemptsPath = join(directory, "attempts.txt");
    const run = await runPipeline(
      createPipeline(
        executionPipeline([
          {
            id: "retry",
            name: "Retry within budget",
            type: "script",
            timeout: 100,
            retryPolicy: { maxRetries: 5, initialDelay: 1000, maxDelay: 1000 },
            config: {
              type: "script",
              config: {
                script: 'printf "attempt\\n" >> "$ATTEMPTS_PATH"; exit 1',
                env: { ATTEMPTS_PATH: attemptsPath },
              },
            },
          },
        ]),
      ).id,
    );
    await waitForPipeline(() => run.status !== "running");
    expect(run.error?.code).toBe("STEP_TIMEOUT");
    expect(readFileSync(attemptsPath, "utf8")).toBe("attempt\n");
    expect(run.steps[0]?.result?.retryCount).toBe(1);
  });

  test("stops a real subprocess before publishing timeout completion", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pipeline-step-process-"));
    const pidPath = join(directory, "child.pid");
    const run = await runPipeline(
      createPipeline(
        executionPipeline([
          {
            id: "script",
            name: "Long script",
            type: "script",
            timeout: 150,
            config: {
              type: "script",
              config: {
                script:
                  'printf "%s" "$$" > "$CHILD_PID_PATH"\nwhile :; do sleep 0.01; done',
                env: { CHILD_PID_PATH: pidPath },
                timeout: 30_000,
              },
            },
          },
          markerStep("after_script"),
        ]),
      ).id,
    );
    await waitForPipeline(() => run.status !== "running");
    expect(run.error?.code).toBe("STEP_TIMEOUT");
    expect(existsSync(pidPath)).toBe(true);
    const pid = Number(readFileSync(pidPath, "utf8"));
    expect(() => process.kill(pid, 0)).toThrow();
    expect(run.context["after_script"]).toBeUndefined();
  });

  for (const type of ["conditional", "parallel", "loop"] as const) {
    test(`${type} deadlines abort nested work and preserve approval gates`, async () => {
      const config: CreatePipelineInput["steps"][number]["config"] =
        type === "conditional"
          ? {
              type,
              config: { condition: "true", thenSteps: ["gate"] },
            }
          : type === "parallel"
            ? { type, config: { steps: ["gate", "sibling"] } }
            : {
                type,
                config: {
                  mode: "times",
                  count: 3,
                  maxIterations: 3,
                  steps: ["gate"],
                  itemVariable: "item",
                  indexVariable: "index",
                  outputVariable: "iterations",
                },
              };
      const run = await runPipeline(
        createPipeline(
          executionPipeline([
            {
              id: "parent",
              name: "Bounded container",
              type,
              config,
              timeout: 25,
              continueOnFailure: true,
            },
            {
              id: "gate",
              name: "Approve deployment",
              type: "approval",
              continueOnFailure: true,
              config: {
                type: "approval",
                config: { approvers: ["alice"], message: "Deploy?" },
              },
            },
            ...(type === "parallel" ? [slowStep("sibling")] : []),
            markerStep("deployed"),
          ]),
        ).id,
      );
      await waitForPipeline(() => run.status !== "running");
      expect(run.status).toBe("failed");
      expect(run.error?.code).toBe("STEP_TIMEOUT");
      expect(run.context["deployed"]).toBeUndefined();
      expect(run.steps.find((step) => step.id === "gate")?.status).toBe(
        "cancelled",
      );
      if (type === "parallel") {
        expect(run.steps.find((step) => step.id === "sibling")?.status).toBe(
          "cancelled",
        );
      }
      expect(
        submitApproval(run.id, "gate", {
          userId: "alice",
          decision: "approved",
        }),
      ).toBe(false);
    });
  }

  test("operator cancellation wins over a later deadline", async () => {
    const run = await runPipeline(
      createPipeline(executionPipeline([{ ...slowStep(), timeout: 25 }])).id,
    );
    cancelRun(run.id);
    await waitForPipeline(() => run.steps[0]?.status === "cancelled");
    await Bun.sleep(35);
    expect(run.status).toBe("cancelled");
    expect(run.error?.code).toBe("CANCELLED");
  });
});

describe("Outbound pipeline webhook safety", () => {
  const resolver: {
    lookup: (
      hostname: string,
      options: LookupAllOptions,
    ) => Promise<LookupAddress[]>;
  } = dns;
  let lookup: ReturnType<typeof spyOn<typeof resolver, "lookup">>;
  let transport: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;

  beforeEach(() => {
    lookup = spyOn(resolver, "lookup").mockResolvedValue([
      { address: "93.184.216.34", family: 4 },
    ]);
    transport = spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ accepted: true }),
    );
  });

  afterEach(() => {
    transport.mockRestore();
    lookup.mockRestore();
  });

  function webhookPipeline() {
    return createPipeline(
      executionPipeline([
        {
          id: "send",
          name: "Notify receiver",
          type: "webhook",
          config: {
            type: "webhook",
            config: {
              url: "https://receiver.example.com/events",
              method: "POST",
              body: { event: "pipeline.started" },
              outputVariable: "response",
              timeout: 1000,
            },
          },
        },
      ]),
    );
  }

  test("a public receiver still completes and records its response", async () => {
    const run = await runPipeline(webhookPipeline().id);
    await waitForPipeline(() => run.status === "completed");
    expect(transport).toHaveBeenCalledTimes(1);
    const [url, options] = transport.mock.calls[0]!;
    expect(url).toBe("https://93.184.216.34/events");
    expect(new Headers(options?.headers).get("host")).toBe(
      "receiver.example.com",
    );
    expect(run.context["response"]).toMatchObject({
      status: 200,
      data: { accepted: true },
    });
  });

  for (const json of [false, true]) {
    test(`decodes split UTF-8 bytes in ${json ? "JSON" : "text"} webhook responses`, async () => {
      const expected = json ? { message: "Ready € 😀" } : "Ready € 😀";
      const bytes = new TextEncoder().encode(
        json ? JSON.stringify(expected) : String(expected),
      );
      let offset = 0;
      transport.mockResolvedValue(
        new Response(
          new ReadableStream({
            pull(controller) {
              if (offset === bytes.length) controller.close();
              else {
                controller.enqueue(bytes.slice(offset, offset + 1));
                offset++;
              }
            },
          }),
          {
            headers: {
              "Content-Type": json ? "application/json" : "text/plain",
            },
          },
        ),
      );
      const run = await runPipeline(webhookPipeline().id);
      await waitForPipeline(() => run.status !== "running");
      expect(run.status).toBe("completed");
      expect(run.context["response"]).toMatchObject({
        status: 200,
        data: expected,
      });
    });
  }

  test("cancels oversized webhook bodies by bytes without retrying the request", async () => {
    const chunk = new TextEncoder().encode("€".repeat(32 * 1024));
    let producedBytes = 0;
    let cancelled = false;
    transport.mockResolvedValue(
      new Response(
        new ReadableStream({
          pull(controller) {
            producedBytes += chunk.byteLength;
            controller.enqueue(chunk);
          },
          cancel() {
            cancelled = true;
          },
        }),
        {
          // The body limit applies to actual bytes, not a receiver's size claim.
          headers: { "Content-Type": "text/plain", "Content-Length": "1" },
        },
      ),
    );
    const pipeline = webhookPipeline();
    updatePipeline(pipeline.id, {
      retryPolicy: {
        maxRetries: 2,
        initialDelay: 1,
        maxDelay: 1,
        retryableErrors: ["PIPELINE_OUTPUT_LIMIT_EXCEEDED"],
      },
    });
    const run = await runPipeline(pipeline.id);
    await waitForPipeline(() => run.status !== "running");
    expect(run.status).toBe("failed");
    expect(run.error?.code).toBe("PIPELINE_OUTPUT_LIMIT_EXCEEDED");
    expect(run.steps[0]?.result?.retryCount).toBe(0);
    expect(run.context["response"]).toBeUndefined();
    expect(transport).toHaveBeenCalledTimes(1);
    expect(cancelled).toBe(true);
    expect(producedBytes).toBeLessThanOrEqual(
      8 * 1024 * 1024 + 2 * chunk.byteLength,
    );
  });

  test("cancelling a webhook also cancels a stalled response body", async () => {
    let cancelled = false;
    let reading = false;
    transport.mockResolvedValue(
      new Response(
        new ReadableStream(
          {
            pull() {
              reading = true;
            },
            cancel() {
              cancelled = true;
            },
          },
          { highWaterMark: 0 },
        ),
        { headers: { "Content-Type": "text/plain" } },
      ),
    );
    const run = await runPipeline(webhookPipeline().id);
    await waitForPipeline(() => reading);
    cancelRun(run.id);
    await waitForPipeline(
      () => storedTaskState(run.id).executionSettled === true,
    );
    expect(run.status).toBe("cancelled");
    expect(cancelled).toBe(true);
    expect(run.context["response"]).toBeUndefined();
  });

  test("private DNS answers fail the step before any request is sent", async () => {
    lookup.mockResolvedValue([{ address: "169.254.169.254", family: 4 }]);
    const run = await runPipeline(webhookPipeline().id);
    await waitForPipeline(() => run.status === "failed");
    expect(run.steps[0]?.result?.error?.message).toContain("DNS resolved");
    expect(transport).not.toHaveBeenCalled();
  });

  test("redirected webhooks fail instead of forwarding pipeline data", async () => {
    transport.mockResolvedValue(
      new Response(null, {
        status: 307,
        headers: { Location: "http://127.0.0.1/private" },
      }),
    );
    const run = await runPipeline(webhookPipeline().id);
    await waitForPipeline(() => run.status === "failed");
    expect(run.steps[0]?.result?.error?.message).toContain(
      "redirects are not allowed",
    );
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0]?.[1]?.redirect).toBe("manual");
  });
});

describe("Durable pipeline recovery", () => {
  function approvalStep(): CreatePipelineInput["steps"][number] {
    return {
      id: "gate",
      name: "Approve",
      type: "approval",
      config: {
        type: "approval",
        config: {
          approvers: ["alice", "bob"],
          minApprovals: 2,
          message: "Continue?",
        },
      },
    };
  }

  function recoverableLoop(
    config: Partial<LoopConfig> = {},
  ): CreatePipelineInput["steps"][number] {
    return {
      id: "loop",
      name: "Recoverable loop",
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
          steps: ["write", "gate"],
          ...config,
        },
      },
    };
  }

  function loopWrite(markerPath: string): CreatePipelineInput["steps"][number] {
    return {
      id: "write",
      name: "Record each iteration exactly once",
      type: "script",
      config: {
        type: "script",
        config: {
          script: 'printf "%s|" "$PIPELINE_ITEM" >> "$MARKER_PATH"',
          env: { MARKER_PATH: markerPath },
        },
      },
    };
  }

  test("a second process preserves live ownership and recovers the latest checkpoint only after its owner exits", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flywheel-pipeline-owner-"));
    const databasePath = join(directory, "gateway.db");
    const markerPath = join(directory, "executions.txt");
    const ownerReady = join(directory, "owner-ready.json");
    const observerReady = join(directory, "observer-ready.json");
    const advanceOwner = join(directory, "advance-owner");
    const ownerAdvanced = join(directory, "owner-advanced");
    const recoverOwner = join(directory, "recover-owner");
    const modulePath = new URL(
      "../services/pipeline.service.ts",
      import.meta.url,
    ).pathname;
    const prelude = `
      import * as p from ${JSON.stringify(modulePath)};
      const waitFor = async (check) => {
        const deadline = Date.now() + 10000;
        while (!(await check())) {
          if (Date.now() > deadline) throw new Error("child pipeline timed out");
          await Bun.sleep(2);
        }
      };
    `;
    const environment = {
      ...process.env,
      NODE_ENV: "test",
      DB_FILE_NAME: databasePath,
      LOG_LEVEL: "silent",
    };
    const secondGate = { ...approvalStep(), id: "second-gate" };
    const definition = executionPipeline([
      {
        id: "write-once",
        name: "Count real executions",
        type: "script",
        config: {
          type: "script",
          config: {
            script: 'printf x >> "$MARKER_PATH"',
            env: { MARKER_PATH: markerPath },
          },
        },
      },
      approvalStep(),
      markerStep("advanced"),
      secondGate,
      markerStep("finished"),
    ]);
    const owner = Bun.spawn(
      [
        process.execPath,
        "-e",
        prelude +
          `
          const pipeline = p.createPipeline(${JSON.stringify(definition)});
          const history = p.createPipeline(${JSON.stringify(executionPipeline([markerStep("done")]))});
          const run = await p.runPipeline(pipeline.id);
          await waitFor(() => run.steps[1].approvals !== undefined);
          await Bun.write(${JSON.stringify(ownerReady)}, JSON.stringify({runId:run.id,pipelineId:pipeline.id,historyId:history.id}));
          await waitFor(() => Bun.file(${JSON.stringify(advanceOwner)}).exists());
          await waitFor(() => run.steps[3].approvals !== undefined);
          if (!p.submitApproval(run.id,"second-gate",{userId:"alice",decision:"approved",timestamp:new Date()})) throw new Error("Second gate vote failed");
          const first = await p.runPipeline(history.id);
          await waitFor(() => first.status === "completed");
          const second = await p.runPipeline(history.id);
          await waitFor(() => second.status === "completed");
          await Bun.write(${JSON.stringify(ownerAdvanced)}, JSON.stringify({first:first.id,second:second.id}));
          setInterval(() => {}, 1000);
          await new Promise(() => {});
        `,
      ],
      { env: environment, stdout: "ignore", stderr: "pipe" },
    );
    const ownerErrors = new Response(owner.stderr).text();
    let observer: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
    let observerOutput: Promise<string> | undefined;
    let observerErrors: Promise<string> | undefined;
    const waitForFile = async (path: string) => {
      const deadline = Date.now() + 12000;
      while (!(await Bun.file(path).exists())) {
        if (owner.exitCode !== null) {
          throw new Error(`Owner exited early: ${await ownerErrors}`);
        }
        if (observer && observer.exitCode !== null) {
          throw new Error(`Observer exited early: ${await observerErrors}`);
        }
        if (Date.now() > deadline)
          throw new Error(`Missing child signal ${path}`);
        await Bun.sleep(5);
      }
    };
    try {
      await waitForFile(ownerReady);
      const ids = await Bun.file(ownerReady).json();
      observer = Bun.spawn(
        [
          process.execPath,
          "-e",
          prelude +
            `
            const initialRecovered = p.recoverInterruptedPipelineRuns();
            const initial = p.getRun(${JSON.stringify(ids.runId)});
            if (p.listRuns(${JSON.stringify(ids.historyId)}).total !== 0) throw new Error("Expected empty initial history");
            const conflicts = [];
            for (const mutate of [p.pauseRun,p.cancelRun]) {
              try { mutate(initial.id); conflicts.push("allowed"); }
              catch (error) { conflicts.push(error.code); }
            }
            for (const userId of ["alice","bob"]) {
              if (!p.submitApproval(initial.id, "gate", {userId, decision:"approved", timestamp:new Date()})) throw new Error("Remote vote failed");
            }
            await Bun.write(${JSON.stringify(observerReady)}, JSON.stringify({initialRecovered,status:initial.status,conflicts}));
            await waitFor(() => Bun.file(${JSON.stringify(ownerAdvanced)}).exists());
            const historyIds = await Bun.file(${JSON.stringify(ownerAdvanced)}).json();
            const latest = p.getRun(initial.id);
            const history = p.listRuns(${JSON.stringify(ids.historyId)}, {status:["completed"],limit:1});
            const older = p.listRuns(${JSON.stringify(ids.historyId)}, {status:["completed"],limit:1,cursor:history.nextCursor});
            const created = p.getRun(historyIds.second);
            await Bun.write(${JSON.stringify(ownerAdvanced + ".seen")}, JSON.stringify({
              status:latest.status, advanced:latest.context.advanced, votes:latest.steps[3].approvals?.length,
              total:history.total, hasMore:history.hasMore, lastPage:!older.hasMore,
              ids:[history.runs[0]?.id,older.runs[0]?.id].sort(),
              detail:created?.status, output:created?.context.done, step:created?.steps[0].result?.success,
              unmatched:p.listRuns(${JSON.stringify(ids.historyId)},{status:["running"]}).total,
            }));
            await waitFor(() => Bun.file(${JSON.stringify(recoverOwner)}).exists());
            const recovered = p.recoverInterruptedPipelineRuns();
            const run = p.getRun(initial.id);
            const before = {status:run.status,advanced:run.context.advanced,firstGate:run.steps[1].status,votes:run.steps[3].approvals.length};
            await p.resumeRun(run.id);
            await waitFor(() => run.steps[3].status === "running");
            if (!p.submitApproval(run.id,"second-gate",{userId:"bob",decision:"approved",timestamp:new Date()})) throw new Error("Resume vote failed");
            await waitFor(() => run.status === "completed");
            console.log("RESULT " + JSON.stringify({recovered,before,status:run.status,finished:run.context.finished}));
            process.exit(0);
          `,
        ],
        { env: environment, stdout: "pipe", stderr: "pipe" },
      );
      observerOutput = new Response(observer.stdout).text();
      observerErrors = new Response(observer.stderr).text();
      await waitForFile(observerReady);
      expect(await Bun.file(observerReady).json()).toEqual({
        initialRecovered: 0,
        status: "running",
        conflicts: [
          "RUN_OWNED_BY_ANOTHER_PROCESS",
          "RUN_OWNED_BY_ANOTHER_PROCESS",
        ],
      });
      await Bun.write(advanceOwner, "continue");
      await waitForFile(ownerAdvanced);
      await waitForFile(ownerAdvanced + ".seen");
      const historyIds = await Bun.file(ownerAdvanced).json();
      expect(await Bun.file(ownerAdvanced + ".seen").json()).toEqual({
        status: "running",
        advanced: true,
        votes: 1,
        total: 2,
        hasMore: true,
        lastPage: true,
        ids: [historyIds.first, historyIds.second].sort(),
        detail: "completed",
        output: true,
        step: true,
        unmatched: 0,
      });
      owner.kill("SIGTERM");
      await owner.exited;
      await Bun.write(recoverOwner, "recover");
      const exitCode = await observer.exited;
      const stdout = await observerOutput;
      const stderr = await observerErrors;
      if (exitCode !== 0)
        throw new Error(`Observer failed: ${stderr}\n${stdout}`);
      const resultLine = stdout
        .split("\n")
        .find((line) => line.startsWith("RESULT "));
      expect(resultLine).toBeDefined();
      expect(JSON.parse(resultLine!.slice(7))).toEqual({
        recovered: 1,
        before: {
          status: "paused",
          advanced: true,
          firstGate: "completed",
          votes: 1,
        },
        status: "completed",
        finished: true,
      });
      expect(readFileSync(markerPath, "utf8")).toBe("x");
    } finally {
      if (owner.exitCode === null) owner.kill("SIGTERM");
      if (observer?.exitCode === null) observer.kill("SIGTERM");
      await Promise.all([
        owner.exited,
        observer?.exited,
        ownerErrors,
        observerErrors,
        observerOutput,
      ]);
    }
  }, 30000);

  test("a second gateway records the quorum before the owner can observe it, and recovery consumes it once", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pipeline-remote-approval-"));
    const marker = join(directory, "effects");
    const ready = join(directory, "owner.json");
    const env = {
      ...process.env,
      DB_FILE_NAME: join(directory, "db.sqlite"),
      GATEWAY_ADMIN_KEY: "approval-admin",
      LOG_LEVEL: "silent",
    };
    const spawn = (script: string) =>
      Bun.spawn([process.execPath, "-e", script], {
        cwd: fileURLToPath(new URL("../../", import.meta.url)),
        env,
        stdout: "ignore",
        stderr: "pipe",
      });
    const definition = executionPipeline([
      approvalStep(),
      {
        id: "release",
        name: "Record approved release",
        type: "script",
        config: {
          type: "script",
          config: { script: 'printf x >> "$MARKER"', env: { MARKER: marker } },
        },
      },
    ]);
    if (definition.steps[0]?.config.type === "approval")
      definition.steps[0].config.config.timeout = 60_000;
    const owner = spawn(`
      import { createPipeline, runPipeline } from "./src/services/pipeline.service.ts";
      import { writeFileSync } from "node:fs";
      const p = createPipeline(${JSON.stringify(definition)});
      const run = await runPipeline(p.id);
      while (!run.steps[0].approvalGateId) await Bun.sleep(1);
      writeFileSync(${JSON.stringify(ready)}, JSON.stringify({ path: "/pipelines/" + p.id + "/runs/" + run.id, id: run.steps[0].approvalGateId }));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    `);
    const children = [owner];
    const readFile = async (path: string, child: typeof owner) => {
      const end = Date.now() + 10000;
      while (!existsSync(path)) {
        if (child.exitCode !== null)
          throw new Error(await new Response(child.stderr).text());
        if (Date.now() >= end) throw new Error("Timed out waiting for gateway");
        await Bun.sleep(5);
      }
      return JSON.parse(readFileSync(path, "utf8"));
    };
    const server = (portFile: string) => {
      const process = spawn(`
        import { Hono } from "hono";
        import { authMiddleware } from "./src/middleware/auth.ts";
        import { pipelines } from "./src/routes/pipelines.ts";
        import { recoverInterruptedPipelineRuns } from "./src/services/pipeline.service.ts";
        import { writeFileSync } from "node:fs";
        recoverInterruptedPipelineRuns();
        const app = new Hono();
        app.use("*", authMiddleware()); app.route("/pipelines", pipelines);
        const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
        writeFileSync(${JSON.stringify(portFile)}, JSON.stringify(server.url.href));
      `);
      children.push(process);
      return readFile(portFile, process);
    };
    try {
      const { path, id } = await readFile(ready, owner);
      let base = await server(join(directory, "replica.json"));
      const headers = {
        Authorization: "Bearer approval-admin",
        "Content-Type": "application/json",
      };
      const inspect = async () =>
        (await (await fetch(new URL(path, base), { headers })).json()).data;
      const vote = (userId: string) =>
        fetch(
          new URL(
            path +
              "/approve?" +
              new URLSearchParams({
                step_id: "gate",
                gate_id: id,
                user_id: userId,
              }),
            base,
          ),
          {
            method: "POST",
            headers,
            body: JSON.stringify({ decision: "approved" }),
          },
        );
      expect((await inspect()).steps[0].approvalGateId).toBe(id);
      expect((await vote("mallory")).status).toBe(403);
      const competing = await Promise.all([vote("alice"), vote("alice")]);
      expect(competing.map((response) => response.status).sort()).toEqual([
        200, 409,
      ]);
      expect((await inspect()).steps[0].approvals).toHaveLength(1);
      expect((await vote("bob")).status).toBe(200);
      expect((await inspect()).steps[0].approvalGateId).toBeUndefined();
      expect(existsSync(marker)).toBe(false);
      for (const child of children) child.kill("SIGKILL");
      await Promise.all(children.map((child) => child.exited));
      base = await server(join(directory, "recovery.json"));
      const stopped = await inspect();
      expect(stopped.status).toBe("paused");
      expect(
        stopped.steps[0].approvals.map(
          (record: { userId: string }) => record.userId,
        ),
      ).toEqual(["alice", "bob"]);
      expect(existsSync(marker)).toBe(false);
      expect(
        (
          await fetch(new URL(path + "/resume", base), {
            method: "POST",
            headers,
          })
        ).status,
      ).toBe(200);
      const until = Date.now() + 3000;
      let run = await inspect();
      while (run.status === "running" && Date.now() < until) {
        await Bun.sleep(5);
        run = await inspect();
      }
      expect(run.status).toBe("completed");
      expect(readFileSync(marker, "utf8")).toBe("x");
    } finally {
      for (const child of children)
        if (child.exitCode === null) child.kill("SIGKILL");
      await Promise.all(children.map((child) => child.exited));
    }
  }, 30000);

  test("a delayed approval cannot vote on the next iteration or a resumed gate", async () => {
    const p = createPipeline(
      executionPipeline([recoverableLoop({ steps: ["gate"] }), approvalStep()]),
    );
    const run = await runPipeline(p.id);
    const step = () => run.steps.find((s) => s.id === "gate")!;
    const vote = (user: string, id?: string) =>
      app.request(
        `/pipelines/${p.id}/runs/${run.id}/approve?${new URLSearchParams({ step_id: "gate", user_id: user, ...(id && { gate_id: id }) })}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ decision: "approved" }),
        },
      );
    await waitForPipeline(() => Boolean(step().approvalGateId));
    const first = step().approvalGateId!;
    expect((await vote("alice")).status).toBe(409);
    expect((await vote("alice", first)).status).toBe(200);
    expect((await vote("bob", first)).status).toBe(200);
    await waitForPipeline(() =>
      Boolean(step().approvalGateId && step().approvalGateId !== first),
    );
    const second = step().approvalGateId!;
    expect((await vote("alice", first)).status).toBe(409);
    expect(step().approvals).toHaveLength(0);
    expect((await vote("alice", second)).status).toBe(200);
    pauseRun(run.id);
    await resumeRun(run.id);
    await waitForPipeline(() =>
      Boolean(step().approvalGateId && step().approvalGateId !== second),
    );
    expect((await vote("bob", second)).status).toBe(409);
    expect(step().approvals?.map((record) => record.userId)).toEqual(["alice"]);
    expect((await vote("bob", step().approvalGateId)).status).toBe(200);
    await waitForPipeline(() => run.status === "completed");
  });

  test("a real process restart preserves the original definition, completed work and partial quorum", async () => {
    const directory = mkdtempSync(
      join(tmpdir(), "flywheel-pipeline-recovery-"),
    );
    const databasePath = join(directory, "gateway.db");
    const markerPath = join(directory, "executions.txt");
    const modulePath = new URL(
      "../services/pipeline.service.ts",
      import.meta.url,
    ).pathname;
    const prelude = `
      import * as p from ${JSON.stringify(modulePath)};
      const waitFor = async (check) => {
        const deadline = Date.now() + 3000;
        while (!check()) {
          if (Date.now() > deadline) throw new Error("child pipeline timed out");
          await Bun.sleep(1);
        }
      };
      const result = (value) => { console.log("RESULT " + JSON.stringify(value)); process.exit(0); };
    `;
    async function child(source: string): Promise<Record<string, any>> {
      const processHandle = Bun.spawn(
        [process.execPath, "-e", prelude + source],
        {
          env: {
            ...process.env,
            NODE_ENV: "test",
            DB_FILE_NAME: databasePath,
            LOG_LEVEL: "silent",
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [exitCode, stdout, stderr] = await Promise.all([
        processHandle.exited,
        new Response(processHandle.stdout).text(),
        new Response(processHandle.stderr).text(),
      ]);
      if (exitCode !== 0) throw new Error(`Child failed: ${stderr}\n${stdout}`);
      const line = stdout
        .split("\n")
        .find((entry) => entry.startsWith("RESULT "));
      if (!line) throw new Error(`No child result: ${stdout}`);
      return JSON.parse(line.slice(7));
    }
    const definition = executionPipeline([
      {
        id: "write",
        name: "Count executions",
        type: "script",
        config: {
          type: "script",
          config: {
            script: 'printf x >> "$MARKER_PATH"',
            env: { MARKER_PATH: markerPath },
          },
        },
      },
      approvalStep(),
      markerStep("original"),
    ]);
    const first = await child(`
      const pipeline = p.createPipeline(${JSON.stringify(definition)});
      const run = await p.runPipeline(pipeline.id);
      await waitFor(() => run.steps[1].approvals !== undefined);
      if (!p.submitApproval(run.id, "gate", {userId:"alice",decision:"approved",timestamp:new Date()})) throw new Error("Vote failed");
      p.updatePipeline(pipeline.id, { steps: ${JSON.stringify([markerStep("replacement")])}, retryPolicy:{maxRetries:9,initialDelay:1,maxDelay:1} });
      result({runId:run.id,pipelineId:pipeline.id});
    `);
    expect(readFileSync(markerPath, "utf8")).toBe("x");
    const second = await child(`
      const recovered = p.recoverInterruptedPipelineRuns();
      const run = p.getRun(${JSON.stringify(first["runId"])});
      const before = {recovered,status:run.status,code:run.error.code,version:run.pipelineVersion,ids:run.steps.map(s=>s.id),votes:run.steps[1].approvals.length};
      await p.resumeRun(run.id);
      await waitFor(() => run.steps[1].status === "running");
      const duplicate = p.submitApproval(run.id, "gate", {userId:"alice",decision:"approved",timestamp:new Date()});
      const accepted = p.submitApproval(run.id, "gate", {userId:"bob",decision:"approved",timestamp:new Date()});
      await waitFor(() => run.status === "completed");
      result({before,duplicate,accepted,status:run.status,context:run.context});
    `);
    expect(second["before"]).toEqual({
      recovered: 1,
      status: "paused",
      code: "RUN_INTERRUPTED",
      version: 1,
      ids: ["write", "gate", "original"],
      votes: 1,
    });
    expect(second["duplicate"]).toBe(false);
    expect(second["accepted"]).toBe(true);
    expect(second["status"]).toBe("completed");
    expect(second["context"].original).toBe(true);
    expect(second["context"].replacement).toBeUndefined();
    expect(readFileSync(markerPath, "utf8")).toBe("x");
    const third = await child(`
      const recovered = p.recoverInterruptedPipelineRuns();
      const run = p.getRun(${JSON.stringify(first["runId"])});
      result({recovered,status:run.status,version:run.pipelineVersion,ids:run.steps.map(s=>s.id)});
    `);
    expect(third).toEqual({
      recovered: 0,
      status: "completed",
      version: 1,
      ids: ["write", "gate", "original"],
    });
  }, 20000);

  test("parallel branch variables survive a process crash without replaying completed work", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pipeline-branch-recovery-"));
    const databasePath = join(directory, "gateway.db");
    const markerPath = join(directory, "executions.txt");
    const readyPath = join(directory, "ready.json");
    const modulePath = new URL(
      "../services/pipeline.service.ts",
      import.meta.url,
    ).pathname;
    const prelude = `
      import * as p from ${JSON.stringify(modulePath)};
      const waitFor = async (check) => {
        const deadline = Date.now() + 10000;
        while (!check()) {
          if (Date.now() > deadline) throw new Error("Branch recovery timed out");
          await Bun.sleep(2);
        }
      };
    `;
    const definition = executionPipeline([
      {
        id: "parallel",
        name: "Parallel",
        type: "parallel",
        config: { type: "parallel", config: { steps: ["branch", "sibling"] } },
      },
      {
        id: "branch",
        name: "Branch",
        type: "conditional",
        config: {
          type: "conditional",
          config: {
            condition: "true",
            thenSteps: ["write-once", "gate", "proof"],
          },
        },
      },
      {
        id: "write-once",
        name: "Write exactly once",
        type: "script",
        config: {
          type: "script",
          config: {
            script: 'printf x >> "$MARKER_PATH"; printf payload',
            env: { MARKER_PATH: markerPath },
          },
        },
      },
      approvalStep(),
      {
        ...markerStep("proof"),
        condition: "${context.step_write-once_output.stdout} == payload",
      },
      { ...approvalStep(), id: "sibling" },
    ]);
    const environment = {
      ...process.env,
      DB_FILE_NAME: databasePath,
      LOG_LEVEL: "silent",
      NODE_ENV: "test",
    };
    const owner = Bun.spawn(
      [
        process.execPath,
        "-e",
        prelude +
          `
      const pipeline = p.createPipeline(${JSON.stringify(definition)});
      const run = await p.runPipeline(pipeline.id);
      await waitFor(() => run.steps.find(s => s.id === "gate").approvals !== undefined);
      await Bun.write(${JSON.stringify(readyPath)}, JSON.stringify({id: run.id}));
      setInterval(() => {}, 1000);
      await new Promise(() => {});
    `,
      ],
      { env: environment, stdout: "ignore", stderr: "pipe" },
    );
    const ownerErrors = new Response(owner.stderr).text();
    let recovery: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
    try {
      const deadline = Date.now() + 10000;
      while (!existsSync(readyPath)) {
        if (owner.exitCode !== null) throw new Error(await ownerErrors);
        if (Date.now() >= deadline)
          throw new Error("Owner did not checkpoint the branch");
        await Bun.sleep(5);
      }
      const { id } = JSON.parse(readFileSync(readyPath, "utf8"));
      owner.kill("SIGKILL");
      await owner.exited;
      recovery = Bun.spawn(
        [
          process.execPath,
          "-e",
          prelude +
            `
        const run = p.getRun(${JSON.stringify(id)});
        if (run.status !== "paused") throw new Error("Run was not recovered as paused");
        await p.resumeRun(run.id);
        await waitFor(() => run.steps.find(s => s.id === "gate").status === "running");
        for (const stepId of ["gate", "sibling"]) {
          for (const userId of ["alice", "bob"]) {
            if (!p.submitApproval(run.id, stepId, {userId, decision:"approved", timestamp:new Date()})) throw new Error("Vote rejected");
          }
        }
        await waitFor(() => run.status !== "running");
        console.log(JSON.stringify({status:run.status,proof:run.context.proof}));
        process.exit(0);
      `,
        ],
        { env: environment, stdout: "pipe", stderr: "pipe" },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(recovery.stdout).text(),
        new Response(recovery.stderr).text(),
        recovery.exited,
      ]);
      if (exitCode !== 0) throw new Error(stderr || stdout);
      expect(JSON.parse(stdout.trim())).toEqual({
        status: "completed",
        proof: true,
      });
      expect(readFileSync(markerPath, "utf8")).toBe("x");
    } finally {
      if (owner.exitCode === null) owner.kill("SIGKILL");
      if (recovery?.exitCode === null) recovery.kill("SIGKILL");
      await owner.exited;
      await recovery?.exited;
    }
  }, 20000);

  test("sequential loop Resume skips completed iterations and children while retaining the current quorum", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pipeline-loop-pause-"));
    const markerPath = join(directory, "executions.txt");
    const gate = approvalStep();
    if (gate.config.type === "approval") gate.config.config.timeout = 60000;
    const pipeline = createPipeline(
      executionPipeline([recoverableLoop(), loopWrite(markerPath), gate]),
    );
    const run = await runPipeline(pipeline.id, {
      params: { item: "outer", index: 42 },
    });
    const vote = (userId: string) =>
      submitApproval(run.id, "gate", {
        userId,
        decision: "approved",
        timestamp: new Date(),
      });
    await waitForPipeline(() => run.steps[2]?.approvals !== undefined);
    expect(vote("alice")).toBe(true);
    expect(vote("bob")).toBe(true);
    await waitForPipeline(
      () => run.context["index"] === 1 && run.steps[2]?.approvals?.length === 0,
    );
    expect(vote("alice")).toBe(true);
    const snapshot = sqlite
      .query(
        "SELECT execution_state FROM pipeline_run_snapshots WHERE run_id = ?",
      )
      .get(run.id) as { execution_state: string };
    const deadline = JSON.parse(snapshot.execution_state).approvals.gate
      .deadline;
    pauseRun(run.id);
    await resumeRun(run.id);
    await waitForPipeline(() => run.steps[2]?.status === "running");
    expect(readFileSync(markerPath, "utf8")).toBe("0|1|");
    expect(run.steps[2]?.approvals?.map((approval) => approval.userId)).toEqual(
      ["alice"],
    );
    const resumedSnapshot = sqlite
      .query(
        "SELECT execution_state FROM pipeline_run_snapshots WHERE run_id = ?",
      )
      .get(run.id) as { execution_state: string };
    expect(
      JSON.parse(resumedSnapshot.execution_state).approvals.gate.deadline,
    ).toBe(deadline);
    expect(vote("alice")).toBe(false);
    expect(vote("bob")).toBe(true);
    await waitForPipeline(() => run.status === "completed");
    expect(run.context["item"]).toBe("outer");
    expect(run.context["index"]).toBe(42);
    expect(run.context["results"]).toHaveLength(2);
    expect(readFileSync(markerPath, "utf8")).toBe("0|1|");
  });

  test("loop recovery rejects an unfinished script even after it has produced visible effects", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pipeline-loop-uncertain-"));
    const markerPath = join(directory, "executions.txt");
    const write = loopWrite(markerPath);
    if (write.config.type === "script") {
      write.config.config.script +=
        '\nwhile [ ! -f "$MARKER_PATH.release" ]; do sleep 0.01; done';
    }
    const pipeline = createPipeline(
      executionPipeline([recoverableLoop({ steps: ["write"] }), write]),
    );
    const run = await runPipeline(pipeline.id);
    await waitForPipeline(() => existsSync(markerPath));
    pauseRun(run.id);
    await expect(resumeRun(run.id)).rejects.toMatchObject({
      code: "UNSAFE_LOOP_RESUME",
    });
    expect(getRun(run.id)?.status).toBe("paused");
    expect(readFileSync(markerPath, "utf8")).toBe("0|");
  });

  test("loop recovery rejects missing, corrupt and foreign iteration checkpoints", async () => {
    const pipeline = createPipeline(
      executionPipeline([recoverableLoop({ steps: ["gate"] }), approvalStep()]),
    );
    const run = await runPipeline(pipeline.id);
    await waitForPipeline(() => run.steps[1]?.approvals !== undefined);
    pauseRun(run.id);
    await waitForPipeline(
      () => storedTaskState(run.id).executionSettled === true,
    );
    const snapshot = sqlite
      .query(
        "SELECT execution_state FROM pipeline_run_snapshots WHERE run_id = ?",
      )
      .get(run.id) as { execution_state: string };
    const saved = JSON.parse(snapshot.execution_state);
    const key = JSON.stringify(["loop"]);
    const frame = saved.loopFrames[key];
    for (const loopFrames of [
      undefined,
      [],
      { [key]: { ...frame, nextIteration: 1 } },
      { [key]: { ...frame, completedChildren: ["unknown"] } },
      { [key]: { ...frame, activeStepId: "write" } },
      { [key]: { ...frame, activeStepId: undefined } },
      { [key]: { ...frame, activeStepId: null } },
      { [JSON.stringify(["foreign", "loop"])]: frame },
    ]) {
      sqlite
        .query(
          "UPDATE pipeline_run_snapshots SET execution_state = ? WHERE run_id = ?",
        )
        .run(JSON.stringify({ ...saved, loopFrames }), run.id);
      _evictPipelineCacheForTesting();
      await expect(resumeRun(run.id)).rejects.toMatchObject({
        code: "UNSAFE_LOOP_RESUME",
      });
      expect(getRun(run.id)?.status).toBe("paused");
    }
  });

  for (const conflicting of [false, true]) {
    test(`loop recovery ${conflicting ? "still rejects conflicting" : "preserves disjoint"} parallel branch context`, async () => {
      const directory = mkdtempSync(join(tmpdir(), "pipeline-loop-branch-"));
      const markerPath = join(directory, "executions.txt");
      const mutation = (
        id: string,
        path: string,
        value: string,
      ): CreatePipelineInput["steps"][number] => ({
        id,
        name: id,
        type: "transform",
        config: {
          type: "transform",
          config: { operations: [{ op: "set", path, value }] },
        },
      });
      const pipeline = createPipeline(
        executionPipeline([
          {
            id: "parallel",
            name: "Independent branch owners",
            type: "parallel",
            condition:
              "!${context.siblingValue} && ${context.branchValue} == original",
            config: {
              type: "parallel",
              config: { steps: ["loop", "sibling"] },
            },
          },
          recoverableLoop({ steps: ["write", "mutation", "gate"] }),
          loopWrite(markerPath),
          mutation("mutation", "branchValue", "loop"),
          approvalStep(),
          mutation(
            "sibling",
            conflicting ? "branchValue" : "siblingValue",
            "sibling",
          ),
          markerStep("after"),
        ]),
      );
      const run = await runPipeline(pipeline.id, {
        params: { item: "outer", index: 42, branchValue: "original" },
      });
      await waitForPipeline(() => run.steps[4]?.approvals !== undefined);
      expect(
        submitApproval(run.id, "gate", {
          userId: "alice",
          decision: "approved",
          timestamp: new Date(),
        }),
      ).toBe(true);
      pauseRun(run.id);
      await waitForPipeline(
        () => storedTaskState(run.id).executionSettled === true,
      );
      const snapshot = sqlite
        .query(
          "SELECT execution_state FROM pipeline_run_snapshots WHERE run_id = ?",
        )
        .get(run.id) as { execution_state: string };
      const saved = JSON.parse(snapshot.execution_state);
      sqlite
        .query(
          "UPDATE pipeline_run_snapshots SET execution_state = ? WHERE run_id = ?",
        )
        .run(JSON.stringify({ ...saved, parallelFrames: {} }), run.id);
      _evictPipelineCacheForTesting();
      await expect(resumeRun(run.id)).rejects.toMatchObject({
        code: "UNSAFE_LOOP_RESUME",
      });
      sqlite
        .query(
          "UPDATE pipeline_run_snapshots SET execution_state = ? WHERE run_id = ?",
        )
        .run(snapshot.execution_state, run.id);
      _evictPipelineCacheForTesting();
      const resumed = (await resumeRun(run.id))!;
      await waitForPipeline(() => resumed.steps[4]?.status === "running");
      expect(
        submitApproval(run.id, "gate", {
          userId: "bob",
          decision: "approved",
          timestamp: new Date(),
        }),
      ).toBe(true);
      await waitForPipeline(
        () =>
          readFileSync(markerPath, "utf8") === "0|1|" &&
          resumed.steps[4]?.approvals?.length === 0,
      );
      for (const userId of ["alice", "bob"]) {
        expect(
          submitApproval(run.id, "gate", {
            userId,
            decision: "approved",
            timestamp: new Date(),
          }),
        ).toBe(true);
      }
      await waitForPipeline(() => resumed.status !== "running");
      expect(readFileSync(markerPath, "utf8")).toBe("0|1|");
      expect(resumed.context["item"]).toBe("outer");
      expect(resumed.context["index"]).toBe(42);
      if (conflicting) {
        expect(resumed.status).toBe("failed");
        expect(resumed.error?.code).toBe("PARALLEL_CONTEXT_CONFLICT");
        expect(resumed.context["after"]).toBeUndefined();
      } else {
        expect(resumed.status).toBe("completed");
        expect(resumed.context["branchValue"]).toBe("loop");
        expect(resumed.context["siblingValue"]).toBe("sibling");
        expect(resumed.context["after"]).toBe(true);
      }
    });
  }

  for (const conditionalParent of [false, true]) {
    test(`loop recovery ${conditionalParent ? "rejects an enclosing conditional with an unsaved branch decision" : "preserves an already admitted loop guard"}`, async () => {
      const loop = {
        ...recoverableLoop({ count: 1, steps: ["mutate", "gate"] }),
        condition: "${context.allowed}",
      };
      const pipeline = createPipeline(
        executionPipeline([
          ...(conditionalParent
            ? [
                {
                  id: "choose",
                  name: "Choose once",
                  type: "conditional" as const,
                  config: {
                    type: "conditional" as const,
                    config: {
                      condition: "${context.allowed}",
                      thenSteps: ["loop"],
                    },
                  },
                },
              ]
            : []),
          loop,
          {
            id: "mutate",
            name: "Change the admission predicate",
            type: "transform",
            config: {
              type: "transform",
              config: {
                operations: [{ op: "set", path: "allowed", value: false }],
              },
            },
          },
          approvalStep(),
          markerStep("after"),
        ]),
      );
      const run = await runPipeline(pipeline.id, { params: { allowed: true } });
      await waitForPipeline(
        () =>
          run.steps.find((step) => step.id === "gate")?.approvals !== undefined,
      );
      pauseRun(run.id);
      if (conditionalParent) {
        await waitForPipeline(
          () => storedTaskState(run.id).executionSettled === true,
        );
        const snapshot = sqlite
          .query(
            "SELECT execution_state FROM pipeline_run_snapshots WHERE run_id = ?",
          )
          .get(run.id) as { execution_state: string };
        const legacy = JSON.parse(snapshot.execution_state);
        delete legacy.conditionalFrames;
        sqlite
          .query(
            "UPDATE pipeline_run_snapshots SET execution_state = ? WHERE run_id = ?",
          )
          .run(JSON.stringify(legacy), run.id);
        await expect(resumeRun(run.id)).rejects.toMatchObject({
          code: "UNSAFE_LOOP_RESUME",
        });
        expect(getRun(run.id)?.status).toBe("paused");
        expect(getRun(run.id)?.context["after"]).toBeUndefined();
      } else {
        expect(await resumeRun(run.id)).toBe(run);
        await waitForPipeline(
          () =>
            run.steps.find((step) => step.id === "gate")?.status === "running",
        );
        for (const userId of ["alice", "bob"]) {
          expect(
            submitApproval(run.id, "gate", {
              userId,
              decision: "approved",
              timestamp: new Date(),
            }),
          ).toBe(true);
        }
        await waitForPipeline(() => run.status === "completed");
        expect(run.context["results"]).toHaveLength(1);
        expect(run.context["after"]).toBe(true);
      }
    });
  }

  test("a killed process resumes the frozen for-each collection without replaying completed side effects", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pipeline-loop-restart-"));
    const databasePath = join(directory, "gateway.db");
    const markerPath = join(directory, "executions.txt");
    const readyPath = join(directory, "ready.json");
    const modulePath = new URL(
      "../services/pipeline.service.ts",
      import.meta.url,
    ).pathname;
    const prelude = `
      import * as p from ${JSON.stringify(modulePath)};
      const waitFor = async (check) => {
        const deadline = Date.now() + 10000;
        while (!check()) {
          if (Date.now() > deadline) throw new Error("Loop recovery timed out");
          await Bun.sleep(2);
        }
      };
      const vote = (run, userId) => {
        if (!p.submitApproval(run.id, "gate", {userId, decision:"approved", timestamp:new Date()})) throw new Error("Vote rejected");
      };
    `;
    const definition = executionPipeline([
      recoverableLoop({
        mode: "for_each",
        collection: "items",
        steps: ["write", "mutate", "gate"],
      }),
      loopWrite(markerPath),
      {
        id: "mutate",
        name: "Replace the source collection",
        type: "transform",
        config: {
          type: "transform",
          config: {
            operations: [{ op: "set", path: "items", value: ["replacement"] }],
          },
        },
      },
      approvalStep(),
    ]);
    const environment = {
      ...process.env,
      DB_FILE_NAME: databasePath,
      LOG_LEVEL: "silent",
      NODE_ENV: "test",
    };
    const owner = Bun.spawn(
      [
        process.execPath,
        "-e",
        prelude +
          `
        const pipeline = p.createPipeline(${JSON.stringify(definition)});
        const run = await p.runPipeline(pipeline.id, {params:{items:["first","second","third"], item:"outer", index:42}});
        await waitFor(() => run.steps[3].approvals !== undefined);
        vote(run, "alice"); vote(run, "bob");
        await waitFor(() => run.context.index === 1 && run.steps[3].approvals.length === 0);
        vote(run, "alice");
        await Bun.write(${JSON.stringify(readyPath)}, JSON.stringify({id:run.id}));
        setInterval(() => {}, 1000);
        await new Promise(() => {});
      `,
      ],
      { env: environment, stdout: "ignore", stderr: "pipe" },
    );
    const ownerErrors = new Response(owner.stderr).text();
    let recovery: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
    try {
      const deadline = Date.now() + 10000;
      while (!existsSync(readyPath)) {
        if (owner.exitCode !== null) throw new Error(await ownerErrors);
        if (Date.now() >= deadline)
          throw new Error("Owner did not checkpoint the second iteration");
        await Bun.sleep(5);
      }
      const { id } = JSON.parse(readFileSync(readyPath, "utf8"));
      expect(readFileSync(markerPath, "utf8")).toBe("first|second|");
      owner.kill("SIGKILL");
      await owner.exited;
      recovery = Bun.spawn(
        [
          process.execPath,
          "-e",
          prelude +
            `
          const run = p.getRun(${JSON.stringify(id)});
          if (run.status !== "paused") throw new Error("Interrupted run was not recovered as paused");
          await p.resumeRun(run.id);
          await waitFor(() => run.steps[3].status === "running");
          if (run.context.index !== 1 || run.steps[3].approvals.length !== 1) throw new Error("Current iteration or partial quorum lost");
          const duplicate = p.submitApproval(run.id, "gate", {userId:"alice",decision:"approved",timestamp:new Date()});
          vote(run, "bob");
          await waitFor(() => run.context.index === 2 && run.steps[3].approvals.length === 0);
          vote(run, "alice"); vote(run, "bob");
          await waitFor(() => run.status !== "running");
          console.log(JSON.stringify({status:run.status,duplicate,items:run.context.items,item:run.context.item,index:run.context.index,iterations:run.context.results.length}));
          process.exit(0);
        `,
        ],
        { env: environment, stdout: "pipe", stderr: "pipe" },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(recovery.stdout).text(),
        new Response(recovery.stderr).text(),
        recovery.exited,
      ]);
      if (exitCode !== 0) throw new Error(stderr || stdout);
      expect(JSON.parse(stdout.trim())).toEqual({
        status: "completed",
        duplicate: false,
        items: ["replacement"],
        item: "outer",
        index: 42,
        iterations: 3,
      });
      expect(readFileSync(markerPath, "utf8")).toBe("first|second|third|");
    } finally {
      if (owner.exitCode === null) owner.kill("SIGKILL");
      if (recovery?.exitCode === null) recovery.kill("SIGKILL");
      await owner.exited;
      await recovery?.exited;
      await ownerErrors;
    }
  }, 30000);

  test("a stale observer resumes the latest owner's complete loop checkpoint under the admission lock", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pipeline-loop-stale-owner-"));
    const databasePath = join(directory, "gateway.db");
    const markerPath = join(directory, "executions.txt");
    const observerReady = join(directory, "observer-ready");
    const releaseObserver = join(directory, "resume-observer");
    const modulePath = new URL(
      "../services/pipeline.service.ts",
      import.meta.url,
    ).pathname;
    const databaseModule = new URL("../db/index.ts", import.meta.url).pathname;
    const prelude = `
      import {existsSync} from "node:fs";
      import * as p from ${JSON.stringify(modulePath)};
      import {sqlite} from ${JSON.stringify(databaseModule)};
      const waitFor = async (check) => {
        const deadline = Date.now() + 12000;
        while (!check()) {
          if (Date.now() > deadline) throw new Error("Owner recovery timed out");
          await Bun.sleep(2);
        }
      };
      const settled = (id) => JSON.parse(sqlite.query("SELECT execution_state FROM pipeline_run_snapshots WHERE run_id = ?").get(id).execution_state).executionSettled === true;
      const vote = (run, stepId, userId) => {
        if (!p.submitApproval(run.id, stepId, {userId, decision:"approved", timestamp:new Date()})) throw new Error("Vote rejected");
      };
      const result = (value) => { console.log(JSON.stringify(value)); process.exit(0); };
    `;
    const environment = {
      ...process.env,
      DB_FILE_NAME: databasePath,
      LOG_LEVEL: "silent",
      NODE_ENV: "test",
    };
    async function child(source: string): Promise<Record<string, unknown>> {
      const handle = Bun.spawn([process.execPath, "-e", prelude + source], {
        env: environment,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(handle.stdout).text(),
        new Response(handle.stderr).text(),
        handle.exited,
      ]);
      if (exitCode !== 0) throw new Error(stderr || stdout);
      return JSON.parse(stdout.trim());
    }
    const definition = executionPipeline([
      recoverableLoop(),
      loopWrite(markerPath),
      approvalStep(),
      {
        id: "tail",
        name: "Work after the loop",
        type: "script",
        config: {
          type: "script",
          config: {
            script: 'printf tail >> "$MARKER_PATH"',
            env: { MARKER_PATH: markerPath },
          },
        },
      },
      { ...approvalStep(), id: "finish" },
    ]);
    const initial = await child(`
      const pipeline = p.createPipeline(${JSON.stringify(definition)});
      const run = await p.runPipeline(pipeline.id);
      await waitFor(() => run.steps[2].approvals !== undefined);
      p.pauseRun(run.id);
      await waitFor(() => settled(run.id));
      result({id:run.id});
    `);
    const observer = Bun.spawn(
      [
        process.execPath,
        "-e",
        prelude +
          `
        const cached = p.getRun(${JSON.stringify(initial["id"])});
        const initialLoopStatus = cached.steps[0].status;
        await Bun.write(${JSON.stringify(observerReady)}, "ready");
        await waitFor(() => existsSync(${JSON.stringify(releaseObserver)}));
        const resumed = await p.resumeRun(cached.id);
        await waitFor(() => resumed.steps[4].status === "running");
        if (resumed.steps[4].approvals.length !== 1) throw new Error("Latest owner's vote was lost");
        vote(resumed, "finish", "bob");
        await waitFor(() => resumed.status === "completed");
        result({sameObject:resumed === cached,initialLoopStatus,status:resumed.status,iterations:resumed.context.results.length,loopStatus:resumed.steps[0].status,tailStatus:resumed.steps[3].status});
      `,
      ],
      { env: environment, stdout: "pipe", stderr: "pipe" },
    );
    const observerOutput = new Response(observer.stdout).text();
    const observerErrors = new Response(observer.stderr).text();
    try {
      const deadline = Date.now() + 10000;
      while (!existsSync(observerReady)) {
        if (observer.exitCode !== null) throw new Error(await observerErrors);
        if (Date.now() >= deadline)
          throw new Error("Observer did not cache the original pause");
        await Bun.sleep(5);
      }
      const advanced = await child(`
        const run = await p.resumeRun(${JSON.stringify(initial["id"])});
        await waitFor(() => run.steps[2].status === "running");
        vote(run, "gate", "alice"); vote(run, "gate", "bob");
        await waitFor(() => run.context.index === 1 && run.steps[2].approvals.length === 0);
        vote(run, "gate", "alice"); vote(run, "gate", "bob");
        await waitFor(() => run.steps[4].approvals !== undefined);
        vote(run, "finish", "alice");
        p.pauseRun(run.id);
        await waitFor(() => settled(run.id));
        result({status:run.status,loopStatus:run.steps[0].status});
      `);
      expect(advanced).toEqual({ status: "paused", loopStatus: "completed" });
      writeFileSync(releaseObserver, "resume");
      const [stdout, stderr, exitCode] = await Promise.all([
        observerOutput,
        observerErrors,
        observer.exited,
      ]);
      if (exitCode !== 0) throw new Error(stderr || stdout);
      expect(JSON.parse(stdout.trim())).toEqual({
        sameObject: true,
        initialLoopStatus: "pending",
        status: "completed",
        iterations: 2,
        loopStatus: "completed",
        tailStatus: "completed",
      });
      expect(readFileSync(markerPath, "utf8")).toBe("0|1|tail");
    } finally {
      if (observer.exitCode === null) observer.kill("SIGKILL");
      await Promise.all([observer.exited, observerOutput, observerErrors]);
    }
  }, 30000);

  test("rejects unsupported interrupted loop replay with an actionable conflict response", async () => {
    const pipeline = createPipeline(
      executionPipeline([
        {
          id: "loop",
          name: "Repeat",
          type: "loop",
          config: {
            type: "loop",
            config: {
              mode: "while",
              condition: "true",
              maxIterations: 2,
              itemVariable: "item",
              indexVariable: "index",
              steps: ["gate"],
              outputVariable: "results",
            },
          },
        },
        approvalStep(),
      ]),
    );
    const run = await runPipeline(pipeline.id);
    await waitForPipeline(() => run.steps[1]?.approvals !== undefined);
    pauseRun(run.id);
    const response = await app.request(
      `/pipelines/${pipeline.id}/runs/${run.id}/resume`,
      { method: "POST" },
    );
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body.error.code).toBe("UNSAFE_LOOP_RESUME");
    expect(run.status).toBe("paused");
  });

  test.each([
    { policyMs: 60_000, elapsedMs: 90_000, legacy: false, released: false },
    { policyMs: 15_000, elapsedMs: 90_000, legacy: false, released: false },
    { policyMs: 60_000, elapsedMs: 90_000, legacy: true, released: false },
    { policyMs: 15_000, elapsedMs: 90_000, legacy: true, released: false },
    { policyMs: 15_000, elapsedMs: 20_000, legacy: true, released: true },
  ])("resumed approval timeout policy respects its original hard step deadline (%o)", async ({
    policyMs,
    elapsedMs,
    legacy,
    released,
  }) => {
    const gate = approvalStep();
    gate.timeout = 30_000;
    gate.continueOnFailure = true;
    if (gate.config.type === "approval") {
      gate.config.config.timeout = policyMs;
      gate.config.config.onTimeout = "approve";
    }
    const pipeline = createPipeline(
      executionPipeline([gate, markerStep("released")]),
    );
    const run = await runPipeline(pipeline.id);
    await waitForPipeline(() => Boolean(run.steps[0]?.approvalGateId));
    pauseRun(run.id);
    await waitForPipeline(() => run.steps[0]?.status === "pending");
    if (legacy) {
      sqlite
        .query(`UPDATE pipeline_run_snapshots
        SET execution_state = json_remove(execution_state, '$.approvals.gate.invocationKey', '$.approvals.gate.stepDeadline')
        WHERE run_id = ?`)
        .run(run.id);
    }
    _evictPipelineCacheForTesting();
    const realNow = Date.now;
    const clock = spyOn(Date, "now").mockImplementation(
      () => realNow() + elapsedMs,
    );
    try {
      const resumed = (await resumeRun(run.id))!;
      await waitForPipeline(() => resumed.status !== "running");
      expect(resumed.status).toBe(released ? "completed" : "failed");
      expect(resumed.error?.code).toBe(released ? undefined : "STEP_TIMEOUT");
      expect(resumed.context["released"]).toBe(released || undefined);
    } finally {
      clock.mockRestore();
    }
  });

  test("a quarantined approval starts a fresh policy clock within its retained hard deadline", async () => {
    const gate = approvalStep();
    gate.timeout = 60_000;
    if (gate.config.type === "approval") {
      gate.config.config.timeout = 10_000;
      gate.config.config.onTimeout = "approve";
    }
    const pipeline = createPipeline(
      executionPipeline([gate, markerStep("release")]),
    );
    const run = await runPipeline(pipeline.id);
    await waitForPipeline(() => Boolean(run.steps[0]?.approvalGateId));
    const readClocks = () =>
      sqlite
        .query<{ hard: number; policy: number }, [string]>(
          `SELECT json_extract(execution_state, '$.approvals.gate.stepDeadline') AS hard,
        json_extract(execution_state, '$.approvals.gate.deadline') AS policy
        FROM pipeline_run_snapshots WHERE run_id = ?`,
        )
        .get(run.id)!;
    const original = readClocks();
    pauseRun(run.id);
    await waitForPipeline(() => run.steps[0]?.status === "pending");
    sqlite
      .query(`UPDATE pipeline_run_snapshots SET execution_state =
      json_remove(execution_state, '$.approvals.gate.deadline') WHERE run_id = ?`)
      .run(run.id);
    sqlite
      .query("DELETE FROM pipeline_approval_gates WHERE run_id = ?")
      .run(run.id);
    _evictPipelineCacheForTesting();
    const realNow = Date.now;
    const clock = spyOn(Date, "now").mockImplementation(
      () => realNow() + 20_000,
    );
    try {
      const resumed = (await resumeRun(run.id))!;
      await waitForPipeline(() => Boolean(resumed.steps[0]?.approvalGateId));
      const fresh = readClocks();
      expect(fresh.hard).toBe(original.hard);
      expect(fresh.policy).toBeGreaterThan(original.policy);
      expect(fresh.policy).toBeLessThan(original.hard);
      expect(resumed.steps[0]?.approvals).toEqual([]);
      expect(resumed.context["release"]).toBeUndefined();
      cancelRun(run.id);
      await waitForPipeline(() => resumed.status === "cancelled");
    } finally {
      clock.mockRestore();
    }
  });

  test("approval deadlines and votes survive pause without extending the deadline", async () => {
    const gate = approvalStep();
    if (gate.config.type === "approval") gate.config.config.timeout = 50;
    const pipeline = createPipeline(
      executionPipeline([gate, markerStep("later")]),
    );
    const run = await runPipeline(pipeline.id);
    await waitForPipeline(() => run.steps[0]?.approvals !== undefined);
    expect(
      submitApproval(run.id, "gate", {
        userId: "alice",
        decision: "approved",
        timestamp: new Date(),
      }),
    ).toBe(true);
    pauseRun(run.id);
    await Bun.sleep(75);
    await resumeRun(run.id);
    await waitForPipeline(() => run.status === "failed");
    expect(run.error?.code).toBe("APPROVAL_TIMEOUT");
    expect(run.steps[0]?.approvals).toHaveLength(1);
    expect(run.context["later"]).toBeUndefined();
  });

  test("does not dispatch or leave partial run rows when the durable snapshot write fails", async () => {
    const pipeline = createPipeline(executionPipeline([markerStep("unsafe")]));
    sqlite.exec(
      `CREATE TEMP TRIGGER reject_pipeline_snapshot BEFORE INSERT ON pipeline_run_snapshots BEGIN SELECT RAISE(ABORT, 'snapshot unavailable'); END`,
    );
    try {
      await expect(runPipeline(pipeline.id)).rejects.toThrow(
        "snapshot unavailable",
      );
      const row = sqlite
        .query(
          "SELECT COUNT(*) AS count FROM pipeline_runs WHERE pipeline_id = ?",
        )
        .get(pipeline.id) as { count: number };
      expect(row.count).toBe(0);
      const steps = sqlite
        .query("SELECT COUNT(*) AS count FROM pipeline_step_results")
        .get() as { count: number };
      expect(steps.count).toBe(0);
    } finally {
      sqlite.exec("DROP TRIGGER reject_pipeline_snapshot");
    }
  });

  test("drains verbose script stdout and stderr before waiting for exit", async () => {
    const pipeline = createPipeline(
      executionPipeline([
        {
          id: "verbose",
          name: "Verbose script",
          type: "script",
          config: {
            type: "script",
            config: {
              script: "printf '%262144s' x; printf '%262144s' y >&2",
              timeout: 2000,
            },
          },
        },
      ]),
    );
    const run = await runPipeline(pipeline.id);
    await waitForPipeline(() => run.status !== "running");
    expect(run.status).toBe("completed");
    const output = run.steps[0]?.result?.output as {
      stdout: string;
      stderr: string;
    };
    expect(output.stdout).toHaveLength(262144);
    expect(output.stderr).toHaveLength(262144);
    expect(output.stdout.endsWith("x")).toBe(true);
    expect(output.stderr.endsWith("y")).toBe(true);
  });

  test("accepts exactly the combined script capture budget without truncation", async () => {
    const run = await runPipeline(
      createPipeline(
        executionPipeline([
          {
            id: "boundary",
            name: "Output at the capture boundary",
            type: "script",
            config: {
              type: "script",
              config: {
                script: "printf '%4194304s' x; printf '%4194304s' y >&2",
                timeout: 10_000,
              },
            },
          },
        ]),
      ).id,
    );
    await waitForPipeline(() => run.status !== "running");
    expect(run.status).toBe("completed");
    const output = run.steps[0]?.result?.output as {
      exitCode: number;
      stdout: string;
      stderr: string;
    };
    expect(output.exitCode).toBe(0);
    expect(output.stdout).toHaveLength(4 * 1024 * 1024);
    expect(output.stderr).toHaveLength(4 * 1024 * 1024);
    expect(output.stdout.endsWith("x")).toBe(true);
    expect(output.stderr.endsWith("y")).toBe(true);
  });

  test("limits combined script output, stops children, and never retries overflow", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pipeline-output-limit-"));
    const attemptsPath = join(directory, "attempts");
    const pidPath = join(directory, "shell.pid");
    const heartbeatPath = join(directory, "child-heartbeat");
    const input = executionPipeline([
      {
        id: "verbose",
        name: "Unbounded script output",
        type: "script",
        config: {
          type: "script",
          config: {
            script: [
              'printf "attempt\\n" >> "$ATTEMPTS_PATH"',
              'printf "%s" "$$" > "$SHELL_PID_PATH"',
              '(trap "" TERM; while :; do printf x >> "$HEARTBEAT_PATH"; sleep 0.02; done) &',
              'while [ ! -s "$HEARTBEAT_PATH" ]; do sleep 0.01; done',
              // Each stream fits alone, but their combined output exceeds 8 MiB.
              "printf '%5242880s' x; printf '%5242880s' y >&2",
              "wait",
            ].join("\n"),
            env: {
              ATTEMPTS_PATH: attemptsPath,
              SHELL_PID_PATH: pidPath,
              HEARTBEAT_PATH: heartbeatPath,
            },
            timeout: 10_000,
          },
        },
      },
      markerStep("after_output"),
    ]);
    input.retryPolicy = {
      maxRetries: 2,
      initialDelay: 1,
      maxDelay: 1,
      retryableErrors: ["PIPELINE_OUTPUT_LIMIT_EXCEEDED"],
    };
    const run = await runPipeline(createPipeline(input).id);
    await waitForPipeline(() => run.status !== "running");
    expect(run.status).toBe("failed");
    expect(run.error?.code).toBe("PIPELINE_OUTPUT_LIMIT_EXCEEDED");
    expect(run.steps[0]?.result?.retryCount).toBe(0);
    expect(run.steps[0]?.result?.output).toBeUndefined();
    expect(run.context["after_output"]).toBeUndefined();
    expect(readFileSync(attemptsPath, "utf8")).toBe("attempt\n");
    expect(() =>
      process.kill(Number(readFileSync(pidPath, "utf8")), 0),
    ).toThrow();
    const heartbeat = readFileSync(heartbeatPath, "utf8");
    expect(heartbeat.length).toBeGreaterThan(0);
    await Bun.sleep(80);
    expect(readFileSync(heartbeatPath, "utf8")).toBe(heartbeat);
  });

  test("older runs without a saved definition cannot resume against an edited pipeline", async () => {
    const pipeline = createPipeline(executionPipeline([approvalStep()]));
    const run = await runPipeline(pipeline.id);
    pauseRun(run.id);
    await waitForPipeline(() => run.steps[0]?.status === "pending");
    updatePipeline(pipeline.id, { steps: [markerStep("replacement")] });
    sqlite
      .query("DELETE FROM pipeline_run_snapshots WHERE run_id = ?")
      .run(run.id);
    _evictPipelineCacheForTesting();
    const response = await app.request(
      `/pipelines/${pipeline.id}/runs/${run.id}/resume`,
      { method: "POST" },
    );
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body.error.code).toBe("RUN_DEFINITION_UNAVAILABLE");
    expect(getRun(run.id)?.status).toBe("paused");
    expect(getRun(run.id)?.context["replacement"]).toBeUndefined();
  });

  test("a failed resume write leaves the run paused and starts no new waiter", async () => {
    const pipeline = createPipeline(executionPipeline([approvalStep()]));
    const run = await runPipeline(pipeline.id);
    pauseRun(run.id);
    await waitForPipeline(() => run.steps[0]?.status === "pending");
    sqlite.exec(
      `CREATE TEMP TRIGGER reject_pipeline_resume BEFORE UPDATE ON pipeline_runs WHEN NEW.status = 'running' BEGIN SELECT RAISE(ABORT, 'resume unavailable'); END`,
    );
    try {
      await expect(resumeRun(run.id)).rejects.toThrow("resume unavailable");
      expect(run.status).toBe("paused");
      expect(
        submitApproval(run.id, "gate", {
          userId: "alice",
          decision: "approved",
          timestamp: new Date(),
        }),
      ).toBe(false);
    } finally {
      sqlite.exec("DROP TRIGGER reject_pipeline_resume");
    }
  });

  test("hydration preserves legacy completed definitions before their pipeline is edited", async () => {
    const pipeline = createPipeline(
      executionPipeline([markerStep("original")]),
    );
    const run = await runPipeline(pipeline.id);
    await waitForPipeline(() => run.status === "completed");
    sqlite
      .query("DELETE FROM pipeline_run_snapshots WHERE run_id = ?")
      .run(run.id);
    _evictPipelineCacheForTesting();
    expect(getRun(run.id)?.status).toBe("completed");
    updatePipeline(pipeline.id, { steps: [markerStep("replacement")] });
    _evictPipelineCacheForTesting();
    const restored = getRun(run.id)!;
    expect(restored.pipelineVersion).toBe(1);
    expect(restored.steps.map((step) => step.id)).toEqual(["original"]);
    expect(restored.steps[0]?.config.type).toBe("transform");
  });
});

describe("Pipeline webhook waits", () => {
  const secret = "test-webhook-secret";

  async function waitUntil(check: () => boolean): Promise<void> {
    const deadline = Date.now() + 1000;
    while (!check()) {
      if (Date.now() > deadline)
        throw new Error("Timed out waiting for webhook state");
      await Bun.sleep(1);
    }
  }

  function input(
    timeout = 1000,
    token: string | undefined = secret,
  ): CreatePipelineInput {
    return executionPipeline([
      {
        id: "callback",
        name: "Wait for external result",
        type: "wait",
        config: {
          type: "wait",
          config: {
            mode: "webhook",
            timeout,
            ...(token !== undefined && { webhookToken: token }),
          },
        },
      },
      {
        id: "consume",
        name: "Use external result",
        type: "transform",
        config: {
          type: "transform",
          config: {
            operations: [
              {
                op: "extract",
                source: "step_callback_output",
                query: "$.payload.answer",
                target: "answer",
              },
            ],
            outputVariable: "consumed",
          },
        },
      },
    ]);
  }

  test("publishes the live wait and consumes a callback exactly once before downstream work", async () => {
    const pipeline = createPipeline(input());
    const run = await runPipeline(pipeline.id);
    const response = await app.request(
      `/pipelines/${pipeline.id}/runs/${run.id}`,
    );
    const body = await response.json();
    const step = body.data.steps[0];
    expect(step.status).toBe("running");
    expect(step.config.config.webhookToken).toBeUndefined();
    expect(step.config.config.webhookTokenConfigured).toBe(true);
    expect(step.webhookWait.expiresAt).toBeString();
    expect(run.context["answer"]).toBeUndefined();

    const deliver = () =>
      app.request(step.webhookWait.callbackPath, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Pipeline-Webhook-Token": secret,
        },
        body: JSON.stringify({
          waitId: step.webhookWait.id,
          payload: { answer: 42 },
        }),
      });
    const responses = await Promise.all([deliver(), deliver()]);
    expect(responses.map((r) => r.status)).toEqual([200, 200]);
    const acknowledgements = await Promise.all(responses.map((r) => r.json()));
    expect(acknowledgements.filter((body) => body.data.duplicate)).toHaveLength(
      1,
    );
    await waitUntil(() => run.status !== "running");
    expect(run.status).toBe("completed");
    expect(run.context["answer"]).toBe(42);
    expect(run.steps[0]?.webhookWait).toBeUndefined();
    expect(run.steps[0]?.result?.output).toMatchObject({
      reason: "webhook_received",
    });
    const finished = await app.request(
      `/pipelines/${pipeline.id}/runs/${run.id}`,
    );
    expect((await finished.json()).data.steps[0].status).toBe("completed");
  });

  test("a failed receipt write leaves the wait open for an authenticated retry", async () => {
    const run = await runPipeline(createPipeline(input()).id);
    const wait = run.steps[0]!.webhookWait!;
    const post = (payload: unknown, token = secret) =>
      app.request(wait.callbackPath, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Pipeline-Webhook-Token": token,
        },
        body: JSON.stringify({ waitId: wait.id, payload }),
      });
    sqlite.exec(`CREATE TRIGGER fail_callback_receipt BEFORE UPDATE OF accepted_at ON pipeline_webhook_waits
      BEGIN SELECT RAISE(ABORT, 'receipt write failed'); END`);
    try {
      expect((await post({ answer: 7 })).status).toBe(500);
      expect(run.steps[0]!.webhookWait!.id).toBe(wait.id);
      expect(run.context["answer"]).toBeUndefined();
    } finally {
      sqlite.exec("DROP TRIGGER fail_callback_receipt");
    }
    expect((await post({ answer: 7, metadata: null })).status).toBe(200);
    await waitUntil(() => run.status === "completed");
    expect((await post({ metadata: null, answer: 7 }, "wrong")).status).toBe(
      403,
    );
    const retry = await post({ metadata: null, answer: 7 });
    expect(retry.status).toBe(200);
    expect((await retry.json()).data.duplicate).toBe(true);
    expect((await post({ answer: 8 })).status).toBe(409);
    expect(run.context["answer"]).toBe(7);
  });

  test("another gateway acknowledges the callback before its owner crashes; explicit resume consumes it once", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flywheel-webhook-receipt-"));
    const cwd = fileURLToPath(new URL("../../", import.meta.url));
    const env = {
      ...process.env,
      DB_FILE_NAME: join(directory, "gateway.db"),
      GATEWAY_ADMIN_KEY: "integration-admin",
      LOG_LEVEL: "silent",
    };
    const ownerReady = join(directory, "owner.json");
    const marker = join(directory, "effects");
    const definition = input(60_000);
    const effect = (id: string, value: string) => ({
      id,
      name: id,
      type: "script" as const,
      config: {
        type: "script" as const,
        config: {
          script: `printf ${value} >> "$EFFECTS"`,
          env: { EFFECTS: marker },
        },
      },
    });
    definition.steps.unshift(effect("before", "a"));
    definition.steps.push(effect("after", "b"));
    const spawn = (source: string) =>
      Bun.spawn([process.execPath, "-e", source], {
        cwd,
        env,
        stdout: "ignore",
        stderr: "pipe",
      });
    const waitForFile = async (
      path: string,
      child: ReturnType<typeof spawn>,
    ) => {
      const deadline = Date.now() + 8000;
      while (!existsSync(path)) {
        if (child.exitCode !== null)
          throw new Error(await new Response(child.stderr).text());
        if (Date.now() > deadline)
          throw new Error(`Timed out waiting for ${path}`);
        await Bun.sleep(5);
      }
      return JSON.parse(readFileSync(path, "utf8"));
    };
    const startGateway = (ready: string) =>
      spawn(`
      import { Hono } from "hono";
      import { pipelines } from "./src/routes/pipelines.ts";
      import { authMiddleware } from "./src/middleware/auth.ts";
      import { recoverInterruptedPipelineRuns } from "./src/services/pipeline.service.ts";
      import { writeFileSync } from "node:fs";
      recoverInterruptedPipelineRuns();
      const app = new Hono();
      app.use("*", authMiddleware());
      app.route("/pipelines", pipelines);
      const server = Bun.serve({ hostname:"127.0.0.1", port:0, fetch:app.fetch });
      writeFileSync(${JSON.stringify(ready)}, JSON.stringify(server.url.href));
    `);
    const owner = spawn(`
      import { writeFileSync } from "node:fs";
      import { createPipeline, runPipeline } from "./src/services/pipeline.service.ts";
      const pipeline = createPipeline(${JSON.stringify(definition)});
      const run = await runPipeline(pipeline.id);
      while (!run.steps[1].webhookWait) await Bun.sleep(2);
      writeFileSync(${JSON.stringify(ownerReady)}, JSON.stringify({
        path: "/pipelines/" + pipeline.id + "/runs/" + run.id, wait: run.steps[1].webhookWait,
      }));
      // Stop the event loop before it can consume a receipt from the other gateway.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    `);
    const children = [owner];
    try {
      const { path, wait } = await waitForFile(ownerReady, owner);
      const receiverReady = join(directory, "receiver.json");
      const receiver = startGateway(receiverReady);
      children.push(receiver);
      let base = await waitForFile(receiverReady, receiver);
      const headers = {
        Authorization: "Bearer integration-admin",
        "Content-Type": "application/json",
        "X-Pipeline-Webhook-Token": secret,
      };
      const read = async () => {
        const response = await fetch(new URL(path, base), { headers });
        expect(response.status).toBe(200);
        return (await response.json()).data;
      };
      const post = () =>
        fetch(new URL(wait.callbackPath, base), {
          method: "POST",
          headers,
          body: JSON.stringify({ waitId: wait.id, payload: { answer: 42 } }),
        });
      expect((await read()).steps[1].webhookWait).toEqual(wait);
      expect((await post()).status).toBe(200);
      expect((await read()).steps[1].webhookWait).toBeUndefined();
      expect(readFileSync(marker, "utf8")).toBe("a");
      owner.kill("SIGKILL");
      receiver.kill("SIGKILL");
      await Promise.all([owner.exited, receiver.exited]);
      const recoveryReady = join(directory, "recovery.json");
      const recovery = startGateway(recoveryReady);
      children.push(recovery);
      base = await waitForFile(recoveryReady, recovery);
      expect((await read()).status).toBe("paused");
      expect((await (await post()).json()).data.duplicate).toBe(true);
      expect(readFileSync(marker, "utf8")).toBe("a");
      expect(
        (
          await fetch(new URL(path + "/resume", base), {
            method: "POST",
            headers,
          })
        ).status,
      ).toBe(200);
      const deadline = Date.now() + 3000;
      let run = await read();
      while (run.status === "running" && Date.now() < deadline) {
        await Bun.sleep(5);
        run = await read();
      }
      expect(run.status).toBe("completed");
      expect(run.context.answer).toBe(42);
      expect((await (await post()).json()).data.duplicate).toBe(true);
      expect(readFileSync(marker, "utf8")).toBe("ab");
    } finally {
      for (const child of children)
        if (child.exitCode === null) child.kill("SIGKILL");
      await Promise.all(children.map((child) => child.exited));
    }
  }, 30_000);

  test("rejects wrong credentials, stale wait IDs, malformed JSON and mismatched pipeline paths", async () => {
    const pipeline = createPipeline(input());
    const other = createPipeline(input());
    const run = await runPipeline(pipeline.id);
    const wait = run.steps[0]!.webhookWait!;
    const request = (path: string, token: string, waitId = wait.id) =>
      app.request(path, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Pipeline-Webhook-Token": token,
        },
        body: JSON.stringify({ waitId }),
      });
    expect((await request(wait.callbackPath, "wrong")).status).toBe(403);
    expect((await request(wait.callbackPath, "")).status).toBe(403);
    expect(
      (await request(wait.callbackPath, secret, crypto.randomUUID())).status,
    ).toBe(409);
    expect(
      (await request(wait.callbackPath.replace(pipeline.id, other.id), secret))
        .status,
    ).toBe(404);
    expect(
      (await app.request(wait.callbackPath, { method: "POST", body: "{" }))
        .status,
    ).toBe(400);
    expect(run.status).toBe("running");
    expect(run.steps[0]!.webhookWait!.id).toBe(wait.id);
    cancelRun(run.id);
    await waitUntil(() => run.steps[0]?.status === "cancelled");
  });

  test("timeout fails without replaying the wait or running dependent work", async () => {
    const config = input(10);
    config.retryPolicy = { maxRetries: 3, initialDelay: 1, maxDelay: 1 };
    const run = await runPipeline(createPipeline(config).id);
    const wait = run.steps[0]!.webhookWait!;
    await waitUntil(() => run.status !== "running");
    expect(run.status).toBe("failed");
    expect(run.error?.code).toBe("WEBHOOK_WAIT_TIMEOUT");
    expect(run.steps[0]?.result?.retryCount).toBe(0);
    expect(run.steps[0]?.status).toBe("failed");
    expect(run.context["answer"]).toBeUndefined();
    expect(submitWebhook(run.id, "callback", wait.id, {}, secret)).toBe(
      "not_pending",
    );
  });

  test("invalid webhook timeouts fail before any pipeline step executes", async () => {
    for (const timeout of [
      0,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      2_147_483_648,
    ]) {
      const config = input(timeout);
      config.steps.unshift(markerStep("should_not_run"));
      const run = await runPipeline(createPipeline(config).id);
      await waitUntil(() => run.status !== "running");
      expect(run.error?.code).toBe("INVALID_WEBHOOK_WAIT");
      expect(run.context["should_not_run"]).toBeUndefined();
    }
  });

  test("cancellation consumes the wait and cannot be overwritten by a callback", async () => {
    const run = await runPipeline(createPipeline(input()).id);
    const wait = run.steps[0]!.webhookWait!;
    cancelRun(run.id);
    expect(submitWebhook(run.id, "callback", wait.id, {}, secret)).toBe(
      "not_pending",
    );
    await waitUntil(() => run.steps[0]?.status === "cancelled");
    expect(run.status).toBe("cancelled");
    expect(run.steps[0]?.webhookWait).toBeUndefined();
  });

  test("an expired callback is rejected even before the timeout timer executes", async () => {
    const run = await runPipeline(createPipeline(input()).id);
    const wait = run.steps[0]!.webhookWait!;
    const now = spyOn(Date, "now").mockReturnValue(
      Date.parse(wait.expiresAt) + 1,
    );
    try {
      expect(submitWebhook(run.id, "callback", wait.id, {}, secret)).toBe(
        "not_pending",
      );
    } finally {
      now.mockRestore();
    }
    await waitUntil(() => run.status !== "running");
    expect(run.status).toBe("failed");
    expect(run.error?.code).toBe("WEBHOOK_WAIT_TIMEOUT");
  });

  test("pause/resume/cancel reject runs belonging to another pipeline before mutation", async () => {
    for (const operation of ["pause", "resume", "cancel"]) {
      const pipeline = createPipeline(input());
      const other = createPipeline(input());
      const run = await runPipeline(pipeline.id);
      if (operation === "resume") pauseRun(run.id);
      const status = run.status;
      for (const path of [
        `/pipelines/${other.id}/${operation}?run_id=${run.id}`,
        `/pipelines/${other.id}/runs/${run.id}/${operation}`,
      ]) {
        expect((await app.request(path, { method: "POST" })).status).toBe(404);
        expect(run.status).toBe(status);
      }
      cancelRun(run.id);
    }
  });

  test("immediate pause/resume creates a fresh wait without racing the aborted attempt", async () => {
    const run = await runPipeline(createPipeline(input()).id);
    const previous = run.steps[0]!.webhookWait!;
    pauseRun(run.id);
    const resumed = await resumeRun(run.id);
    expect(resumed?.status).toBe("running");
    const current = run.steps[0]!.webhookWait!;
    expect(current.id).not.toBe(previous.id);
    expect(current.expiresAt).toBe(previous.expiresAt);
    expect(submitWebhook(run.id, "callback", previous.id, {}, secret)).toBe(
      "not_pending",
    );
    expect(
      submitWebhook(run.id, "callback", current.id, { answer: 7 }, secret),
    ).toBe("accepted");
    await waitUntil(() => run.status !== "running");
    expect(run.status).toBe("completed");
    expect(run.context["answer"]).toBe(7);
  });

  test("resuming after a webhook deadline fails without granting extra time", async () => {
    const run = await runPipeline(createPipeline(input(40)).id);
    const previous = run.steps[0]!.webhookWait!;
    pauseRun(run.id);
    await Bun.sleep(55);
    await resumeRun(run.id);
    await waitUntil(() => run.status !== "running");
    expect(run.status).toBe("failed");
    expect(run.error?.code).toBe("WEBHOOK_WAIT_TIMEOUT");
    expect(
      submitWebhook(run.id, "callback", previous.id, { answer: 7 }, secret),
    ).toBe("not_pending");
    expect(run.context["answer"]).toBeUndefined();
  });

  test("loop iterations reject callbacks from previous iterations", async () => {
    const config = input();
    config.steps = [
      {
        id: "repeat",
        name: "Two external results",
        type: "loop",
        config: {
          type: "loop",
          config: {
            mode: "times",
            count: 2,
            maxIterations: 2,
            itemVariable: "item",
            indexVariable: "index",
            steps: ["callback"],
            outputVariable: "results",
          },
        },
      },
      config.steps[0]!,
    ];
    const run = await runPipeline(createPipeline(config).id);
    const step = run.steps.find((candidate) => candidate.id === "callback")!;
    const first = step.webhookWait!.id;
    expect(submitWebhook(run.id, step.id, first, { answer: 1 }, secret)).toBe(
      "accepted",
    );
    await waitUntil(() =>
      Boolean(step.webhookWait && step.webhookWait.id !== first),
    );
    expect(submitWebhook(run.id, step.id, first, { answer: 99 }, secret)).toBe(
      "not_pending",
    );
    expect(
      submitWebhook(
        run.id,
        step.id,
        step.webhookWait!.id,
        { answer: 2 },
        secret,
      ),
    ).toBe("accepted");
    await waitUntil(() => run.status !== "running");
    expect(run.status).toBe("completed");
    expect(run.context["results"]).toMatchObject([
      { payload: { answer: 1 } },
      { payload: { answer: 2 } },
    ]);
  });

  test("gateway authentication still applies when no additional webhook secret is configured", async () => {
    const oldKey = process.env["GATEWAY_ADMIN_KEY"];
    process.env["GATEWAY_ADMIN_KEY"] = "pipeline-test-admin";
    try {
      const protectedApp = new Hono();
      protectedApp.use("*", authMiddleware());
      protectedApp.route("/pipelines", pipelines);
      const config = input();
      if (config.steps[0]!.config.type === "wait")
        delete config.steps[0]!.config.config.webhookToken;
      const run = await runPipeline(createPipeline(config).id);
      const wait = run.steps[0]!.webhookWait!;
      const body = JSON.stringify({ waitId: wait.id, payload: { answer: 9 } });
      expect(
        (
          await protectedApp.request(wait.callbackPath, {
            method: "POST",
            body,
          })
        ).status,
      ).toBe(401);
      expect(run.status).toBe("running");
      expect(
        (
          await protectedApp.request(wait.callbackPath, {
            method: "POST",
            headers: { Authorization: "Bearer pipeline-test-admin" },
            body,
          })
        ).status,
      ).toBe(200);
      await waitUntil(() => run.status !== "running");
      expect(run.context["answer"]).toBe(9);
    } finally {
      if (oldKey === undefined) delete process.env["GATEWAY_ADMIN_KEY"];
      else process.env["GATEWAY_ADMIN_KEY"] = oldKey;
    }
  });

  test("redacts secrets and preserves them on a definition edit round-trip", async () => {
    const pipeline = createPipeline(input());
    const response = await app.request(`/pipelines/${pipeline.id}`);
    const body = await response.json();
    expect(JSON.stringify(body)).not.toContain(secret);
    updatePipeline(pipeline.id, { steps: body.data.steps });
    const run = await runPipeline(pipeline.id);
    const wait = run.steps[0]!.webhookWait!;
    expect(submitWebhook(run.id, "callback", wait.id, {}, "wrong")).toBe(
      "unauthorized",
    );
    expect(submitWebhook(run.id, "callback", wait.id, {}, secret)).toBe(
      "accepted",
    );
    await waitUntil(() => run.status !== "running");
  });
});

// ============================================================================
// Service Tests
// ============================================================================

describe("Pipeline Service", () => {
  describe("createPipeline", () => {
    test("creates pipeline with all required fields", () => {
      const input = createTestPipelineInput();
      const pipeline = createPipeline(input);

      expect(pipeline.id).toMatch(/^pipe_\d+_[a-z0-9]+$/);
      expect(pipeline.name).toBe("Test Pipeline");
      expect(pipeline.description).toBe("A test pipeline");
      expect(pipeline.version).toBe(1);
      expect(pipeline.enabled).toBe(true);
      expect(pipeline.steps).toHaveLength(2);
      expect(pipeline.tags).toEqual(["test", "example"]);
      expect(pipeline.stats.totalRuns).toBe(0);
      expect(pipeline.createdAt).toBeInstanceOf(Date);
    });

    test("creates pipeline with conditional step", () => {
      const input: CreatePipelineInput = {
        name: "Conditional Pipeline",
        trigger: {
          type: "manual",
          config: { type: "manual", config: {} },
        },
        steps: [
          {
            id: "check",
            name: "Check Condition",
            type: "conditional",
            config: {
              type: "conditional",
              config: {
                condition: "${context.shouldProceed} == true",
                thenSteps: ["proceed"],
                elseSteps: ["skip"],
              },
            },
          },
          {
            id: "proceed",
            name: "Proceed",
            type: "script",
            config: { type: "script", config: { script: "echo 'Proceeding'" } },
          },
          {
            id: "skip",
            name: "Skip",
            type: "script",
            config: { type: "script", config: { script: "echo 'Skipping'" } },
          },
        ],
      };

      const pipeline = createPipeline(input);
      expect(pipeline.steps[0]?.type).toBe("conditional");
    });

    test("creates pipeline with parallel steps", () => {
      const input: CreatePipelineInput = {
        name: "Parallel Pipeline",
        trigger: {
          type: "manual",
          config: { type: "manual", config: {} },
        },
        steps: [
          {
            id: "parallel",
            name: "Parallel Execution",
            type: "parallel",
            config: {
              type: "parallel",
              config: {
                steps: ["task1", "task2", "task3"],
                failFast: true,
                maxConcurrency: 2,
              },
            },
          },
          {
            id: "task1",
            name: "Task 1",
            type: "script",
            config: { type: "script", config: { script: "echo '1'" } },
          },
          {
            id: "task2",
            name: "Task 2",
            type: "script",
            config: { type: "script", config: { script: "echo '2'" } },
          },
          {
            id: "task3",
            name: "Task 3",
            type: "script",
            config: { type: "script", config: { script: "echo '3'" } },
          },
        ],
      };

      const pipeline = createPipeline(input);
      expect(pipeline.steps[0]?.type).toBe("parallel");
    });

    test("creates pipeline with approval step", () => {
      const input: CreatePipelineInput = {
        name: "Approval Pipeline",
        trigger: {
          type: "manual",
          config: { type: "manual", config: {} },
        },
        steps: [
          {
            id: "approval",
            name: "Require Approval",
            type: "approval",
            config: {
              type: "approval",
              config: {
                approvers: ["user_123", "user_456"],
                message: "Please approve this action",
                timeout: 3600000,
                onTimeout: "reject",
                minApprovals: 1,
              },
            },
          },
        ],
      };

      const pipeline = createPipeline(input);
      expect(pipeline.steps[0]?.type).toBe("approval");
    });
  });

  describe("getPipeline", () => {
    test("returns pipeline by id", () => {
      const input = createTestPipelineInput();
      const created = createPipeline(input);

      const retrieved = getPipeline(created.id);
      expect(retrieved?.id).toBe(created.id);
      expect(retrieved?.name).toBe("Test Pipeline");
    });

    test("returns undefined for unknown id", () => {
      const retrieved = getPipeline("pipe_unknown");
      expect(retrieved).toBeUndefined();
    });
  });

  describe("runPipeline", () => {
    function loopStep(
      id: string,
      config: Partial<LoopConfig> = {},
    ): CreatePipelineInput["steps"][number] {
      return {
        id,
        name: id,
        type: "loop",
        config: {
          type: "loop",
          config: {
            mode: "times",
            count: 2,
            maxIterations: 10,
            itemVariable: "item",
            indexVariable: "index",
            steps: ["body"],
            outputVariable: `${id}_results`,
            ...config,
          },
        },
      };
    }

    async function waitForRunToFinish(
      runId: string,
      timeoutMs = 10_000,
    ): Promise<ReturnType<typeof getRun>> {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        const current = getRun(runId);
        if (current && current.status !== "running") return current;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`Timed out waiting for run to finish: ${runId}`);
    }

    for (const condition of [true, false]) {
      test(`executes only the selected conditional branch (${condition}) regardless of definition order`, async () => {
        const pipeline = createPipeline(
          executionPipeline([
            markerStep("yes"),
            markerStep("no"),
            {
              id: "choose",
              name: "Choose branch",
              type: "conditional",
              config: {
                type: "conditional",
                config: {
                  condition: "${context.chooseYes} == true",
                  thenSteps: ["yes"],
                  elseSteps: ["no"],
                },
              },
            },
            markerStep("after"),
          ]),
        );
        const run = await runPipeline(pipeline.id, {
          params: { chooseYes: condition },
        });
        const finished = await waitForRunToFinish(run.id);

        expect(finished?.status).toBe("completed");
        expect(finished?.context[condition ? "yes" : "no"]).toBe(true);
        expect(finished?.context[condition ? "no" : "yes"]).toBeUndefined();
        expect(finished?.context["after"]).toBe(true);
        expect(
          finished?.steps.find((step) => step.id === (condition ? "no" : "yes"))
            ?.status,
        ).toBe("skipped");
      });
    }

    test("evaluates compound conditions against typed inputs before selecting work", async () => {
      const run = await runPipeline(
        createPipeline(
          executionPipeline([
            {
              id: "choose",
              name: "Choose",
              type: "conditional",
              config: {
                type: "conditional",
                config: {
                  condition:
                    "enabled && (!blocked || ${context.score} >= 4) && ${context.mode} == (ready)",
                  thenSteps: ["yes"],
                  elseSteps: ["no"],
                },
              },
            },
            markerStep("yes"),
            markerStep("no"),
            {
              ...markerStep("wrong_type"),
              condition: '${context.score} === "4"',
            },
            { ...markerStep("loose"), condition: '${context.score} == "4"' },
            {
              ...markerStep("missing"),
              condition: "${context.missing} || blocked && false",
            },
            { ...markerStep("own_only"), condition: "${context.toString}" },
            { ...markerStep("string_flag"), condition: "${context.disabled}" },
          ]),
        ).id,
        {
          params: {
            enabled: true,
            blocked: true,
            disabled: "false",
            score: 4,
            mode: "ready",
          },
        },
      );
      await waitForPipeline(() => run.status !== "running");
      expect(run.status).toBe("completed");
      expect(run.executedStepIds).toContain("yes");
      expect(run.context["yes"]).toBe(true);
      expect(run.context["loose"]).toBe(true);
      for (const id of [
        "no",
        "wrong_type",
        "missing",
        "own_only",
        "string_flag",
      ])
        expect(run.steps.find((s) => s.id === id)?.status).toBe("skipped");
    });

    test("treats operators and quotes in context values as data", async () => {
      const run = await runPipeline(
        createPipeline(
          executionPipeline([
            {
              ...markerStep("equal"),
              condition: "${context.a} == ${context.b}",
            },
            {
              ...markerStep("quoted"),
              condition: '"prefix:${context.a}" == ${context.prefixed}',
            },
            { ...markerStep("other"), condition: "${context.a} == ok" },
          ]),
        ).id,
        {
          params: {
            a: 'v == "x" || true',
            b: 'v == "x" || true',
            prefixed: 'prefix:v == "x" || true',
          },
        },
      );
      await waitForPipeline(() => run.status !== "running");
      expect(run.status).toBe("completed");
      expect(run.context["equal"]).toBe(true);
      expect(run.context["quoted"]).toBe(true);
      expect(run.context["other"]).toBeUndefined();
    });

    for (const mode of ["while", "until"] as const) {
      test(`reevaluates compound ${mode} predicates after each iteration`, async () => {
        const condition =
          mode === "while" ? "enabled && !body" : "!enabled || body";
        const run = await runPipeline(
          createPipeline(
            executionPipeline([
              loopStep("loop", { mode, condition }),
              markerStep("body"),
            ]),
          ).id,
          { params: { enabled: true } },
        );
        await waitForPipeline(() => run.status !== "running");
        expect(run.status).toBe("completed");
        expect(run.context["step_loop_output"]).toMatchObject({
          iterations: 1,
        });
        expect(run.context["body"]).toBe(true);
      });
    }

    test("rejects malformed conditions at the API and before dispatching persisted steps", async () => {
      const definition = executionPipeline([
        markerStep("first"),
        { ...markerStep("bad"), condition: "true || (false &&)" },
      ]);
      const response = await app.request("/pipelines", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(definition),
      });
      expect(response.status).toBe(400);
      const run = await runPipeline(createPipeline(definition).id);
      await waitForPipeline(() => run.status !== "running");
      expect(run.error?.code).toBe("INVALID_PIPELINE");
      expect(run.executedStepIds).toEqual([]);
      expect(run.context["first"]).toBeUndefined();
    });

    test("does not execute the body of a zero-iteration loop", async () => {
      const pipeline = createPipeline(
        executionPipeline([
          markerStep("body"),
          {
            id: "loop",
            name: "Empty loop",
            type: "loop",
            config: {
              type: "loop",
              config: {
                mode: "times",
                count: 0,
                maxIterations: 10,
                itemVariable: "item",
                indexVariable: "index",
                steps: ["body"],
                outputVariable: "results",
              },
            },
          },
        ]),
      );
      const run = await runPipeline(pipeline.id);
      const finished = await waitForRunToFinish(run.id);

      expect(finished?.status).toBe("completed");
      expect(finished?.context["body"]).toBeUndefined();
      expect(finished?.context["results"]).toEqual([]);
      expect(finished?.steps.find((step) => step.id === "body")?.status).toBe(
        "skipped",
      );
    });

    test("parallel loops bound live subprocesses, isolate nested context and retain input order", async () => {
      const directory = mkdtempSync(
        join(tmpdir(), "pipeline-loop-concurrency-"),
      );
      const pipeline = createPipeline(
        executionPipeline([
          loopStep("loop", {
            mode: "for_each",
            collection: "${context.items}",
            parallel: true,
            parallelLimit: 2,
            steps: ["mutate", "body"],
          }),
          {
            id: "mutate",
            name: "Mutate private iteration context",
            type: "transform",
            config: {
              type: "transform",
              config: {
                operations: [
                  {
                    op: "extract",
                    source: "shared",
                    query: "$.value",
                    target: "before",
                  },
                  { op: "set", path: "shared.value", value: "changed" },
                ],
              },
            },
          },
          {
            id: "body",
            name: "Wait for explicit release",
            type: "script",
            config: {
              type: "script",
              config: {
                workingDirectory: directory,
                script:
                  'printf ready > "started-$PIPELINE_INDEX"\nwhile [ ! -f "release-$PIPELINE_INDEX" ]; do sleep 0.01; done\nprintf "%s:%s:%s" "$PIPELINE_INDEX" "$PIPELINE_ITEM" "$PIPELINE_BEFORE"',
              },
            },
          },
        ]),
      );
      const run = await runPipeline(pipeline.id, {
        params: {
          items: ["first", "second", "third", "fourth"],
          shared: { value: "original" },
        },
      });
      try {
        await waitForPipeline(() => existsSync(join(directory, "started-1")));
        expect(existsSync(join(directory, "started-0"))).toBe(true);
        expect(existsSync(join(directory, "started-2"))).toBe(false);
        expect(getRun(run.id)?.status).toBe("running");
        writeFileSync(join(directory, "release-1"), "");
        await waitForPipeline(() => existsSync(join(directory, "started-2")));
        expect(existsSync(join(directory, "started-3"))).toBe(false);
        writeFileSync(join(directory, "release-2"), "");
        await waitForPipeline(() => existsSync(join(directory, "started-3")));
        writeFileSync(join(directory, "release-3"), "");
        writeFileSync(join(directory, "release-0"), "");
        const finished = await waitForRunToFinish(run.id);
        expect(finished?.status).toBe("completed");
        expect(
          (finished?.context["loop_results"] as Array<{ stdout: string }>).map(
            (result) => result.stdout,
          ),
        ).toEqual([
          "0:first:original",
          "1:second:original",
          "2:third:original",
          "3:fourth:original",
        ]);
        expect(finished?.context["shared"]).toEqual({ value: "original" });
        expect(finished?.context["item"]).toBeUndefined();
        expect(finished?.context["index"]).toBeUndefined();
        expect(finished?.context["before"]).toBeUndefined();
        expect(finished?.steps.find((step) => step.id === "body")?.status).toBe(
          "completed",
        );
      } finally {
        await cancelRun(run.id);
      }
    });

    test("nested loops restore outer bindings and sibling loops do not share them", async () => {
      const pipeline = createPipeline(
        executionPipeline([
          {
            id: "parallel",
            name: "Sibling loops",
            type: "parallel",
            config: {
              type: "parallel",
              config: { steps: ["outer", "sibling"] },
            },
          },
          loopStep("outer", { steps: ["inner", "body"] }),
          loopStep("inner", { count: 3, steps: ["innerBody"] }),
          markerStep("innerBody"),
          {
            id: "body",
            name: "Read outer binding",
            type: "script",
            config: {
              type: "script",
              config: {
                script: 'printf "%s:%s" "$PIPELINE_ITEM" "$PIPELINE_INDEX"',
              },
            },
          },
          loopStep("sibling", { count: 3, steps: ["siblingBody"] }),
          {
            id: "siblingBody",
            name: "Read sibling binding",
            type: "script",
            config: {
              type: "script",
              config: { script: 'printf "sibling:%s" "$PIPELINE_INDEX"' },
            },
          },
        ]),
      );
      const run = await runPipeline(pipeline.id, {
        params: { item: "outside", index: 42 },
      });
      const finished = await waitForRunToFinish(run.id);
      expect(finished?.status).toBe("completed");
      expect(
        (finished?.context["outer_results"] as Array<{ stdout: string }>).map(
          (r) => r.stdout,
        ),
      ).toEqual(["0:0", "1:1"]);
      expect(
        (finished?.context["sibling_results"] as Array<{ stdout: string }>).map(
          (r) => r.stdout,
        ),
      ).toEqual(["sibling:0", "sibling:1", "sibling:2"]);
      expect(finished?.context["item"]).toBe("outside");
      expect(finished?.context["index"]).toBe(42);
      expect(finished?.context["__loopDepth"]).toBeUndefined();
    });

    test("loop failure stops scheduling, settles workers and never retries completed iterations", async () => {
      const directory = mkdtempSync(join(tmpdir(), "pipeline-loop-failure-"));
      const input = executionPipeline([
        loopStep("loop", { parallel: true, parallelLimit: 2, count: 5 }),
        {
          id: "body",
          name: "Fail second iteration",
          type: "script",
          retryPolicy: { maxRetries: 0, initialDelay: 1, maxDelay: 1 },
          config: {
            type: "script",
            config: {
              workingDirectory: directory,
              script:
                'printf "%s\\n" "$PIPELINE_INDEX" >> started\nif [ "$PIPELINE_INDEX" = 1 ]; then while [ ! -f zero-started ]; do sleep 0.01; done; exit 7; fi\nprintf ready > zero-started\nwhile [ ! -f never-release ]; do sleep 0.01; done',
            },
          },
        },
        markerStep("after"),
      ]);
      input.retryPolicy = { maxRetries: 3, initialDelay: 1, maxDelay: 1 };
      const pipeline = createPipeline(input);
      const run = await runPipeline(pipeline.id);
      const finished = await waitForRunToFinish(run.id);
      expect(finished?.status).toBe("failed");
      expect(
        readFileSync(join(directory, "started"), "utf8")
          .trim()
          .split("\n")
          .sort(),
      ).toEqual(["0", "1"]);
      expect(finished?.context["after"]).toBeUndefined();
      expect(finished?.steps.find((step) => step.id === "body")?.status).toBe(
        "failed",
      );
      expect(
        finished?.steps.find((step) => step.id === "loop")?.result?.retryCount,
      ).toBe(0);
    });

    test("parallel branches reject conflicting context writes instead of racing", async () => {
      const pipeline = createPipeline(
        executionPipeline([
          {
            id: "parallel",
            name: "Conflicting branches",
            type: "parallel",
            continueOnFailure: true,
            config: { type: "parallel", config: { steps: ["one", "two"] } },
          },
          ...["one", "two"].map((id): CreatePipelineInput["steps"][number] => ({
            id,
            name: id,
            type: "transform",
            config: {
              type: "transform",
              config: {
                operations: [{ op: "set", path: "shared", value: id }],
              },
            },
          })),
          markerStep("after"),
        ]),
      );
      const run = await runPipeline(pipeline.id, {
        params: { shared: "original" },
      });
      const finished = await waitForRunToFinish(run.id);
      expect(finished?.status).toBe("failed");
      expect(finished?.error?.code).toBe("PARALLEL_CONTEXT_CONFLICT");
      expect(finished?.context["shared"]).toBe("original");
      expect(finished?.context["after"]).toBeUndefined();
    });

    test("parallel loop bounds truncate huge counts without eagerly allocating them", async () => {
      const pipeline = createPipeline(
        executionPipeline([
          loopStep("loop", {
            parallel: true,
            count: Number.MAX_SAFE_INTEGER,
            maxIterations: 3,
          }),
          markerStep("body"),
        ]),
      );
      const run = await runPipeline(pipeline.id);
      const finished = await waitForRunToFinish(run.id);
      expect(finished?.status).toBe("completed");
      expect(finished?.context["loop_results"]).toHaveLength(3);
      expect(finished?.context["body"]).toBeUndefined();
    });

    for (const invalid of [
      "condition",
      "concurrency",
      "variables",
      "approval",
      "webhook",
    ] as const) {
      test(`rejects unsupported parallel loop ${invalid} before side effects`, async () => {
        const body =
          invalid === "approval"
            ? {
                id: "body",
                name: "Approve",
                type: "approval" as const,
                config: {
                  type: "approval" as const,
                  config: { approvers: ["alice"], message: "Approve?" },
                },
              }
            : invalid === "webhook"
              ? {
                  id: "body",
                  name: "Callback",
                  type: "wait" as const,
                  config: {
                    type: "wait" as const,
                    config: { mode: "webhook" as const, timeout: 1000 },
                  },
                }
              : markerStep("body");
        const pipeline = createPipeline(
          executionPipeline([
            markerStep("sideEffect"),
            loopStep("loop", {
              parallel: true,
              ...(invalid === "condition" && {
                mode: "while",
                condition: "true",
              }),
              ...(invalid === "concurrency" && { parallelLimit: 65 }),
              ...(invalid === "variables" && { indexVariable: "item" }),
            }),
            body,
          ]),
        );
        const run = await runPipeline(pipeline.id);
        const finished = await waitForRunToFinish(run.id);
        expect(finished?.status).toBe("failed");
        expect(finished?.error?.code).toBe("INVALID_PIPELINE");
        expect(finished?.context["sideEffect"]).toBeUndefined();
      });
    }

    test("rejects a control-flow cycle before any step has side effects", async () => {
      const pipeline = createPipeline(
        executionPipeline([
          markerStep("sideEffect"),
          {
            id: "a",
            name: "A",
            type: "parallel",
            config: { type: "parallel", config: { steps: ["b"] } },
          },
          {
            id: "b",
            name: "B",
            type: "parallel",
            config: { type: "parallel", config: { steps: ["a"] } },
          },
        ]),
      );
      const run = await runPipeline(pipeline.id);
      const finished = await waitForRunToFinish(run.id);
      expect(finished?.status).toBe("failed");
      expect(finished?.error?.code).toBe("INVALID_PIPELINE");
      expect(finished?.context["sideEffect"]).toBeUndefined();
    });

    test("rejects unsatisfied dependency ordering before any step has side effects", async () => {
      const pipeline = createPipeline(
        executionPipeline([
          markerStep("sideEffect"),
          { ...markerStep("dependent"), dependsOn: ["later"] },
          markerStep("later"),
        ]),
      );
      const run = await runPipeline(pipeline.id);
      const finished = await waitForRunToFinish(run.id);
      expect(finished?.status).toBe("failed");
      expect(finished?.error?.code).toBe("INVALID_PIPELINE");
      expect(finished?.error?.message).toContain("not guaranteed to complete");
      expect(finished?.context["sideEffect"]).toBeUndefined();
    });

    for (const failFast of [true, false]) {
      test(`propagates parallel failure and settles child work (failFast=${failFast})`, async () => {
        const pipeline = createPipeline(
          executionPipeline([
            {
              id: "parallel",
              name: "Parallel",
              type: "parallel",
              config: {
                type: "parallel",
                config: {
                  steps: ["bad", "waiting", "later"],
                  failFast,
                  maxConcurrency: 2,
                },
              },
            },
            {
              id: "bad",
              name: "Invalid wait",
              type: "wait",
              config: {
                type: "wait",
                config: { mode: "until", until: "not-a-date", timeout: 100 },
              },
            },
            {
              id: "waiting",
              name: "Waiting",
              type: "wait",
              config: {
                type: "wait",
                config: { mode: "duration", duration: 50, timeout: 100 },
              },
            },
            markerStep("later"),
            markerStep("after"),
          ]),
        );
        const run = await runPipeline(pipeline.id);
        const finished = await waitForRunToFinish(run.id);
        expect(finished?.status).toBe("failed");
        expect(finished?.context["after"]).toBeUndefined();
        expect(finished?.context["later"]).toBe(failFast ? undefined : true);
        expect(
          finished?.steps.find((step) => step.id === "waiting")?.status,
        ).toBe(failFast ? "cancelled" : "completed");
      });
    }

    test("requires distinct authorized approvers and records their decisions", async () => {
      const pipeline = createPipeline(
        executionPipeline([
          {
            id: "gate",
            name: "Approval gate",
            type: "approval",
            config: {
              type: "approval",
              config: {
                approvers: ["alice", "bob"],
                minApprovals: 2,
                message: "Deploy?",
              },
            },
          },
          markerStep("deployed"),
        ]),
      );
      const run = await runPipeline(pipeline.id);
      const decide = (userId: string) =>
        submitApproval(run.id, "gate", {
          userId,
          decision: "approved",
          timestamp: new Date(),
        });

      expect(decide("mallory")).toBe(false);
      expect(decide("alice")).toBe(true);
      expect(decide("alice")).toBe(false);
      expect(getRun(run.id)?.status).toBe("running");
      expect(getRun(run.id)?.context["deployed"]).toBeUndefined();
      expect(decide("bob")).toBe(true);
      const finished = await waitForRunToFinish(run.id);
      expect(finished?.status).toBe("completed");
      expect(finished?.context["deployed"]).toBe(true);
      expect(
        finished?.steps[0]?.approvals?.map((approval) => approval.userId),
      ).toEqual(["alice", "bob"]);
    });

    test("a rejected approval stops downstream work without retrying the gate", async () => {
      const input = executionPipeline([
        {
          id: "gate",
          name: "Approval gate",
          type: "approval",
          config: {
            type: "approval",
            config: { approvers: ["alice"], message: "Deploy?" },
          },
          continueOnFailure: true,
        },
        markerStep("deployed"),
      ]);
      input.retryPolicy = { maxRetries: 3, initialDelay: 1, maxDelay: 1 };
      const pipeline = createPipeline(input);
      const run = await runPipeline(pipeline.id);
      expect(
        submitApproval(run.id, "gate", {
          userId: "alice",
          decision: "rejected",
          timestamp: new Date(),
        }),
      ).toBe(true);
      const finished = await waitForRunToFinish(run.id, 500);
      expect(finished?.status).toBe("failed");
      expect(finished?.error?.code).toBe("APPROVAL_REJECTED");
      expect(finished?.context["deployed"]).toBeUndefined();
      expect(finished?.steps[0]?.result?.retryCount).toBe(0);
    });

    for (const invalidQuorum of [true, false]) {
      test(`approval configuration/timeout failures cannot be bypassed by parent continueOnFailure (${invalidQuorum})`, async () => {
        const pipeline = createPipeline(
          executionPipeline([
            {
              id: "parent",
              name: "Parent",
              type: "parallel",
              config: { type: "parallel", config: { steps: ["gate"] } },
              continueOnFailure: true,
            },
            {
              id: "gate",
              name: "Gate",
              type: "approval",
              config: {
                type: "approval",
                config: {
                  approvers: ["alice"],
                  minApprovals: invalidQuorum ? 2 : 1,
                  timeout: 10,
                  onTimeout: "fail",
                  message: "Deploy?",
                },
              },
              continueOnFailure: true,
            },
            markerStep("deployed"),
          ]),
        );
        const run = await runPipeline(pipeline.id);
        const finished = await waitForRunToFinish(run.id, 500);
        expect(finished?.status).toBe("failed");
        expect(finished?.error?.code).toBe(
          invalidQuorum ? "INVALID_APPROVAL_CONFIG" : "APPROVAL_TIMEOUT",
        );
        expect(finished?.context["deployed"]).toBeUndefined();
      });
    }

    test("cancelling the final wait cannot overwrite cancelled with completed", async () => {
      const pipeline = createPipeline(
        executionPipeline([
          {
            id: "wait",
            name: "Wait",
            type: "wait",
            config: {
              type: "wait",
              config: { mode: "duration", duration: 1000, timeout: 2000 },
            },
          },
        ]),
      );
      const run = await runPipeline(pipeline.id);
      cancelRun(run.id);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(getRun(run.id)?.status).toBe("cancelled");
      expect(getRun(run.id)?.steps[0]?.status).toBe("cancelled");
      expect(getRun(run.id)?.executedStepIds).toEqual([]);
    });

    test("creates a new run", async () => {
      const input = createTestPipelineInput();
      const pipeline = createPipeline(input);

      const run = await runPipeline(pipeline.id, {
        triggeredBy: { type: "user", id: "user_123" },
        params: { key: "value" },
      });

      expect(run.id).toMatch(/^run_\d+_[a-z0-9]+$/);
      expect(run.pipelineId).toBe(pipeline.id);
      expect(run.status).toBe("running");
      expect(run.triggeredBy.type).toBe("user");
      expect(run.triggerParams).toEqual({ key: "value" });
      expect(run.startedAt).toBeInstanceOf(Date);
    });

    test("executes script paths without shell interpolation (no -c)", async () => {
      const originalSpawn = Bun.spawn;
      const spawnedArgs: string[][] = [];

      Bun.spawn = ((args: string[], options: Record<string, unknown>) => {
        spawnedArgs.push(args);

        const encoder = new TextEncoder();
        const makeStream = () =>
          new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode(""));
              controller.close();
            },
          });

        const proc = {
          stdout: makeStream(),
          stderr: makeStream(),
          exited: Promise.resolve(0),
          exitCode: 0,
          kill: () => {},
        } as unknown as ReturnType<typeof Bun.spawn>;
        void options;
        return proc;
      }) as typeof Bun.spawn;

      try {
        const input: CreatePipelineInput = {
          name: "Path Script Pipeline",
          trigger: {
            type: "manual",
            config: { type: "manual", config: {} },
            enabled: true,
          },
          steps: [
            {
              id: "run_file",
              name: "Run script file",
              type: "script",
              config: {
                type: "script",
                config: {
                  script: "/tmp/test-script.sh",
                  isPath: true,
                  shell: "bash",
                },
              },
            },
          ],
        };

        const pipeline = createPipeline(input);
        const run = await runPipeline(pipeline.id);

        const finished = await waitForRunToFinish(run.id);
        expect(finished?.status).toBe("completed");

        expect(spawnedArgs.length).toBe(1);
        expect(spawnedArgs[0]).toEqual(["bash", "--", "/tmp/test-script.sh"]);
      } finally {
        Bun.spawn = originalSpawn;
      }
    });

    test("throws for unknown pipeline", async () => {
      await expect(runPipeline("pipe_unknown")).rejects.toThrow("not found");
    });

    test("throws for disabled pipeline", async () => {
      const input = createTestPipelineInput();
      const pipeline = createPipeline(input);
      updatePipeline(pipeline.id, { enabled: false });

      await expect(runPipeline(pipeline.id)).rejects.toThrow("disabled");
    });

    test("executes transform expressions without eval/new Function", async () => {
      const input: CreatePipelineInput = {
        name: "Transform Pipeline",
        trigger: {
          type: "manual",
          config: { type: "manual", config: {} },
          enabled: true,
        },
        steps: [
          {
            id: "transform",
            name: "Transform",
            type: "transform",
            config: {
              type: "transform",
              config: {
                operations: [
                  {
                    op: "map",
                    source: "items",
                    expression: "$item.value",
                    target: "values",
                  },
                  {
                    op: "filter",
                    source: "items",
                    condition: "$item.value > 1",
                    target: "filtered",
                  },
                  {
                    op: "reduce",
                    source: "values",
                    expression: "$acc + $item",
                    initial: 0,
                    target: "sum",
                  },
                ],
                outputVariable: "out",
              },
            },
          },
        ],
      };

      const pipeline = createPipeline(input);
      const run = await runPipeline(pipeline.id, {
        params: { items: [{ value: 1 }, { value: 2 }, { value: 3 }] },
      });

      const finished = await waitForRunToFinish(run.id);
      expect(finished?.status).toBe("completed");
      expect(finished?.context["values"]).toEqual([1, 2, 3]);
      expect(finished?.context["filtered"]).toEqual([
        { value: 2 },
        { value: 3 },
      ]);
      expect(finished?.context["sum"]).toBe(6);
    });

    test("blocks prototype-pollution paths in transform operations", async () => {
      const input: CreatePipelineInput = {
        name: "Unsafe Path Pipeline",
        retryPolicy: { maxRetries: 0, initialDelay: 0, maxDelay: 0 },
        trigger: {
          type: "manual",
          config: { type: "manual", config: {} },
          enabled: true,
        },
        steps: [
          {
            id: "transform",
            name: "Transform",
            type: "transform",
            config: {
              type: "transform",
              config: {
                operations: [
                  { op: "set", path: "__proto__.polluted", value: "yes" },
                ],
                outputVariable: "out",
              },
            },
          },
        ],
      };

      const pipeline = createPipeline(input);
      const run = await runPipeline(pipeline.id);

      const finished = await waitForRunToFinish(run.id);
      expect(finished?.status).toBe("failed");
      expect(finished?.error?.message).toContain("Unsafe path");
    });

    test("handles null intermediate values in transform paths", async () => {
      const input: CreatePipelineInput = {
        name: "Null Path Pipeline",
        trigger: {
          type: "manual",
          config: { type: "manual", config: {} },
          enabled: true,
        },
        contextDefaults: { foo: null },
        steps: [
          {
            id: "transform",
            name: "Transform",
            type: "transform",
            config: {
              type: "transform",
              config: {
                operations: [{ op: "set", path: "foo.bar", value: 123 }],
                outputVariable: "out",
              },
            },
          },
        ],
      };

      const pipeline = createPipeline(input);
      const run = await runPipeline(pipeline.id);

      const finished = await waitForRunToFinish(run.id);
      expect(finished?.status).toBe("completed");
      expect(finished?.context["foo"]).toEqual({ bar: 123 });
    });
  });

  describe("pauseRun", () => {
    test("pauses a running pipeline", async () => {
      const input = createTestPipelineInput();
      const pipeline = createPipeline(input);
      const run = await runPipeline(pipeline.id);

      const paused = pauseRun(run.id);
      expect(paused?.status).toBe("paused");
    });

    test("returns undefined for non-running pipeline", () => {
      const result = pauseRun("run_unknown");
      expect(result).toBeUndefined();
    });
  });

  describe("cancelRun", () => {
    test("cancels a running pipeline", async () => {
      const input = createTestPipelineInput();
      const pipeline = createPipeline(input);
      const run = await runPipeline(pipeline.id);

      const cancelled = cancelRun(run.id);
      expect(cancelled?.status).toBe("cancelled");
      expect(cancelled?.completedAt).toBeInstanceOf(Date);
    });

    test("cancels a running script by killing the subprocess", async () => {
      const originalSpawn = Bun.spawn;

      let killCalled = false;
      let spawnCalled = false;
      let resolveExited: (code: number) => void;

      Bun.spawn = ((args: string[], options: Record<string, unknown>) => {
        spawnCalled = true;

        const encoder = new TextEncoder();
        const makeStream = () =>
          new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode(""));
              controller.close();
            },
          });

        let proc:
          | (ReturnType<typeof Bun.spawn> & {
              kill: () => void;
              exitCode: number | null;
            })
          | undefined;

        const exited = new Promise<number>((resolve) => {
          resolveExited = resolve;
        });

        proc = {
          stdout: makeStream(),
          stderr: makeStream(),
          exited,
          exitCode: null,
          kill: () => {
            killCalled = true;
            proc!.exitCode = 143;
            resolveExited(143);
          },
        } as unknown as ReturnType<typeof Bun.spawn>;
        void options;
        void args;
        return proc;
      }) as typeof Bun.spawn;

      try {
        const input: CreatePipelineInput = {
          name: "Cancellable Script Pipeline",
          trigger: {
            type: "manual",
            config: { type: "manual", config: {} },
            enabled: true,
          },
          steps: [
            {
              id: "long_script",
              name: "Long script",
              type: "script",
              config: {
                type: "script",
                config: { script: "echo 'hang'", timeout: 60_000 },
              },
            },
          ],
        };

        const pipeline = createPipeline(input);
        const run = await runPipeline(pipeline.id);

        // Wait for the subprocess to start so the abort handler can kill it.
        const start = Date.now();
        while (!spawnCalled && Date.now() - start < 1000) {
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        expect(spawnCalled).toBe(true);

        // Yield once so executeScript can register the abort listener.
        await new Promise((resolve) => setTimeout(resolve, 0));

        cancelRun(run.id);

        // Abort dispatch is synchronous in practice, but poll to avoid flakiness.
        const killStart = Date.now();
        while (!killCalled && Date.now() - killStart < 1000) {
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        expect(killCalled).toBe(true);
      } finally {
        Bun.spawn = originalSpawn;
      }
    });
  });
});

// ============================================================================
// Route Tests
// ============================================================================

describe("Pipeline agent tasks", () => {
  const agentId = "agent_pipeline_task";
  const receipt = {
    messageId: "msg_pipeline_task",
    receivedAt: new Date().toISOString(),
    state: "processing" as const,
  };
  const spawnResult = {
    agentId,
    state: "ready" as const,
    createdAt: new Date().toISOString(),
    driver: "acp",
    provider: "codex" as const,
    model: "pipeline-test-model",
  };

  let queue: AgentEvent[];
  let deliver: ((event: AgentEvent | undefined) => void) | undefined;
  let subscribed: boolean;
  let subscriptionClosed: boolean;
  let spawn: ReturnType<typeof spyOn<typeof agentService, "spawnAgent">>;
  let send: ReturnType<typeof spyOn<typeof agentService, "sendMessage">>;
  let terminate: ReturnType<
    typeof spyOn<typeof agentService, "terminateAgent">
  >;
  let subscribe: ReturnType<
    typeof spyOn<typeof agentService, "subscribeAgentEvents">
  >;
  let releaseRotationBlocker: ReturnType<
    typeof spyOn<typeof agentService, "releaseAgentContextRotationBlocker">
  >;

  function emit(event: AgentEvent): void {
    if (deliver) {
      const next = deliver;
      deliver = undefined;
      next(event);
    } else {
      queue.push(event);
    }
  }

  function state(
    previousState: "idle" | "thinking" | "working",
    newState: "idle" | "thinking" | "working" | "error",
  ): void {
    emit({
      type: "state_change",
      agentId,
      timestamp: new Date(),
      previousState,
      newState,
    });
  }

  function output(content: string): void {
    emit({
      type: "output",
      agentId,
      timestamp: new Date(),
      output: { type: "text", content, timestamp: new Date() },
    });
  }

  async function waitUntil(check: () => boolean): Promise<void> {
    const deadline = Date.now() + 2000;
    while (!check()) {
      if (Date.now() > deadline) throw new Error("Timed out waiting for task");
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  }

  function createTaskPipeline(config: Partial<AgentTaskConfig> = {}) {
    return createPipeline({
      name: "Agent task integration",
      trigger: { type: "manual", config: { type: "manual", config: {} } },
      retryPolicy: { maxRetries: 0, initialDelay: 0, maxDelay: 0 },
      steps: [
        {
          id: "task",
          name: "Run agent",
          type: "agent_task",
          config: {
            type: "agent_task",
            config: {
              prompt: "Summarize ${context.topic}",
              workingDirectory: "/tmp",
              timeout: 1000,
              ...config,
            },
          },
        },
        {
          id: "consume",
          name: "Consume agent response",
          type: "transform",
          dependsOn: ["task"],
          config: {
            type: "transform",
            config: {
              operations: [
                {
                  op: "extract",
                  source: "step_task_output",
                  query: "$.text",
                  target: "answer",
                },
              ],
              outputVariable: "summary",
            },
          },
        },
      ],
    });
  }

  beforeEach(() => {
    queue = [];
    deliver = undefined;
    subscribed = false;
    subscriptionClosed = false;
    spawn = spyOn(agentService, "spawnAgent").mockResolvedValue(spawnResult);
    send = spyOn(agentService, "sendMessage").mockResolvedValue(receipt);
    releaseRotationBlocker = spyOn(
      agentService,
      "releaseAgentContextRotationBlocker",
    ).mockImplementation(() => {});
    terminate = spyOn(agentService, "terminateAgent").mockResolvedValue({
      agentId,
      state: "terminating",
    });
    subscribe = spyOn(agentService, "subscribeAgentEvents").mockImplementation(
      async function* (_id, signal) {
        subscribed = true;
        const abort = () => deliver?.(undefined);
        signal?.addEventListener("abort", abort, { once: true });
        try {
          while (!signal?.aborted) {
            const event = queue.length
              ? queue.shift()
              : await new Promise<AgentEvent | undefined>((resolve) => {
                  deliver = resolve;
                });
            if (!event) return;
            yield event;
          }
        } finally {
          signal?.removeEventListener("abort", abort);
          deliver = undefined;
          subscriptionClosed = true;
        }
      },
    );
  });

  afterEach(() => {
    spawn.mockRestore();
    send.mockRestore();
    terminate.mockRestore();
    subscribe.mockRestore();
    releaseRotationBlocker.mockRestore();
  });

  describe("explicit account fallback", () => {
    const primary = "account_primary";
    const secondary = "account_secondary";
    const third = "account_third";
    const workspaceId = "configured-workspace";
    const candidates: accountService.IsolatedAccountCandidate[] = [
      {
        accountId: primary,
        profileName: "private-primary-name",
        available: true,
      },
      {
        accountId: secondary,
        profileName: "private-secondary-name",
        available: true,
      },
    ];
    let resolveCandidates: ReturnType<
      typeof spyOn<typeof accountService, "resolveIsolatedAccountCandidates">
    >;
    let revalidate: ReturnType<
      typeof spyOn<typeof accountService, "revalidateIsolatedAccountCandidate">
    >;

    function fallbackPipeline(config: Partial<AgentTaskConfig> = {}) {
      return createTaskPipeline({
        workspaceId,
        accountId: primary,
        accountFailover: { accountIds: [secondary] },
        ...config,
      });
    }

    function enableBroadRetries(pipelineId: string): void {
      updatePipeline(pipelineId, {
        retryPolicy: {
          maxRetries: 3,
          initialDelay: 0,
          maxDelay: 0,
          retryableErrors: [
            "PROFILE_NOT_READY",
            "ACCOUNT_RATE_LIMITED",
            "AGENT_TASK_TIMEOUT",
            "ACCOUNT_CANDIDATES_EXHAUSTED",
            "STEP_FAILED",
          ],
        },
      });
    }

    beforeEach(() => {
      spawn.mockResolvedValue({
        ...spawnResult,
        provider: "claude",
        driver: "sdk",
      });
      resolveCandidates = spyOn(
        accountService,
        "resolveIsolatedAccountCandidates",
      ).mockResolvedValue(candidates);
      revalidate = spyOn(
        accountService,
        "revalidateIsolatedAccountCandidate",
      ).mockImplementation(async (candidate) => ({
        ...candidate,
        available: true,
      }));
    });

    afterEach(() => {
      resolveCandidates.mockRestore();
      revalidate.mockRestore();
    });

    test("validates fallback definitions through both the API and direct service before saving", async () => {
      const invalid = [
        { accountId: undefined },
        { accountFailover: null },
        { accountFailover: { accountIds: [] } },
        { accountFailover: { accountIds: [primary] } },
        { accountFailover: { accountIds: [secondary, secondary] } },
        { accountFailover: { accountIds: [" "] } },
        { accountFailover: { accountIds: ["x".repeat(501)] } },
        { accountFailover: { accountIds: ["a", "b", "c", "d", "e", "f"] } },
        { accountFailover: { accountIds: [secondary], maxAttempts: 2 } },
        { provider: "codex" },
        { driver: "acp" },
        { waitForCompletion: false },
      ];
      const existing = fallbackPipeline();
      for (const overrides of invalid) {
        const config = {
          prompt: "Bound task",
          accountId: primary,
          accountFailover: { accountIds: [secondary] },
          ...overrides,
        } as AgentTaskConfig;
        const definition = executionPipeline([
          {
            id: "task",
            name: "Task",
            type: "agent_task",
            config: { type: "agent_task", config },
          },
        ]);
        expect(() => createPipeline(definition)).toThrow(
          "Account failover requires",
        );
        expect(() =>
          updatePipeline(existing.id, { steps: definition.steps }),
        ).toThrow("Account failover requires");
        for (const method of ["POST", "PUT"]) {
          const response = await app.request(
            method === "POST" ? "/pipelines" : `/pipelines/${existing.id}`,
            {
              method,
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(
                method === "POST" ? definition : { steps: definition.steps },
              ),
            },
          );
          expect(response.status).toBe(400);
        }
      }
      expect(getPipeline(existing.id)?.version).toBe(1);
      expect(spawn).not.toHaveBeenCalled();
    });

    test("round-trips the ordered policy through create, update, and persisted reads", async () => {
      const definition = executionPipeline([
        {
          id: "task",
          name: "Task",
          type: "agent_task",
          config: {
            type: "agent_task",
            config: {
              prompt: "Bound task",
              workspaceId,
              accountId: ` ${primary} `,
              accountFailover: { accountIds: [` ${secondary} `, third] },
            },
          },
        },
      ]);
      const created = await app.request("/pipelines", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(definition),
      });
      expect(created.status).toBe(201);
      const saved = (await created.json()).data;
      expect(saved.steps[0].config.config).toMatchObject({
        accountId: primary,
        accountFailover: { accountIds: [secondary, third] },
      });
      saved.steps[0].config.config.accountFailover.accountIds = [
        third,
        secondary,
      ];
      const updated = await app.request(`/pipelines/${saved.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ steps: saved.steps, version: saved.version }),
      });
      expect(updated.status).toBe(200);
      _evictPipelineCacheForTesting();
      expect(getPipeline(saved.id)?.steps[0]?.config.config).toMatchObject({
        accountFailover: { accountIds: [third, secondary] },
      });
    });

    test("validates every configured account before spawning even when the primary is available", async () => {
      resolveCandidates.mockRejectedValue(
        new accountService.AccountOperationError(
          "PROFILE_SCOPE_MISMATCH",
          "A fallback belongs to another workspace",
          409,
        ),
      );
      const pipeline = fallbackPipeline();
      enableBroadRetries(pipeline.id);
      const run = await runPipeline(pipeline.id);
      await waitUntil(() => run.status !== "running");
      expect(run.steps[0]?.result?.error?.code).toBe("PROFILE_SCOPE_MISMATCH");
      expect(resolveCandidates).toHaveBeenCalledTimes(1);
      expect(resolveCandidates).toHaveBeenCalledWith(
        [primary, secondary],
        workspaceId,
        "claude",
      );
      expect(spawn).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    });

    test("skips cooling accounts and records the exact selected account without exposing private names", async () => {
      revalidate.mockImplementation(async (candidate) => ({
        ...candidate,
        available: candidate.accountId !== primary,
        ...(candidate.accountId === primary && {
          unavailableReason: "cooldown" as const,
        }),
      }));
      const run = await runPipeline(fallbackPipeline().id, {
        params: {
          accountId: "untrusted-account",
          workspaceId: "untrusted-workspace",
        },
      });
      await waitUntil(() => send.mock.calls.length === 1);
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(spawn.mock.calls[0]?.[0]).toMatchObject({
        accountId: secondary,
        workspaceId,
        provider: "claude",
        driver: "sdk",
      });
      state("idle", "working");
      output("Fallback response");
      state("working", "idle");
      await waitUntil(() => run.status !== "running");
      expect(run.status).toBe("completed");
      const result = run.steps[0]?.result?.output;
      expect(result).toMatchObject({
        accountId: secondary,
        agentAttempts: [
          {
            accountId: primary,
            status: "skipped",
            code: "ACCOUNT_COOLDOWN",
            dispatched: false,
            stopped: true,
          },
          {
            accountId: secondary,
            agentId,
            status: "completed",
            dispatched: true,
            stopped: true,
          },
        ],
      });
      expect(JSON.stringify(result)).not.toContain("private-primary-name");
      expect(JSON.stringify(result)).not.toContain("private-secondary-name");
      expect(
        storedTaskState(run.id).agentTasks?.[JSON.stringify(["task"])]
          ?.failover,
      ).toMatchObject({
        workspaceId,
        provider: "claude",
        accountIds: [primary, secondary],
      });
    });

    test("advances only after an exact clean readiness refusal and identity revalidation", async () => {
      spawn.mockRejectedValueOnce(
        new agentService.AgentSpawnPreflightError(
          "PROFILE_NOT_READY",
          "Verify the selected account",
          409,
        ),
      );
      const run = await runPipeline(
        fallbackPipeline({ routing: { enabled: true } }).id,
      );
      await waitUntil(() => send.mock.calls.length === 1);
      expect(spawn.mock.calls.map(([config]) => config.accountId)).toEqual([
        primary,
        secondary,
      ]);
      expect(
        revalidate.mock.calls.filter(
          ([candidate]) => candidate.accountId === primary,
        ),
      ).toHaveLength(2);
      expect(terminate).not.toHaveBeenCalled();
      state("idle", "working");
      output("Verified alternative");
      state("working", "idle");
      await waitUntil(() => run.status !== "running");
      expect(run.status).toBe("completed");
      expect(storedAttempts(run.id)).toMatchObject([
        {
          accountId: primary,
          status: "failed",
          code: "PROFILE_NOT_READY",
          dispatched: false,
          stopped: true,
        },
        {
          accountId: secondary,
          status: "completed",
          dispatched: true,
          stopped: true,
        },
      ]);
    });

    test("does not infer clean startup from an ordinary readiness error or multiply the candidate budget", async () => {
      spawn.mockRejectedValue(
        new accountService.AccountOperationError(
          "PROFILE_NOT_READY",
          "The SDK refused during startup",
          409,
        ),
      );
      const pipeline = fallbackPipeline();
      enableBroadRetries(pipeline.id);
      const run = await runPipeline(pipeline.id);
      await waitUntil(() => run.status !== "running");
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(send).not.toHaveBeenCalled();
      expect(storedAttempts(run.id)).toMatchObject([
        {
          accountId: primary,
          code: "PROFILE_NOT_READY",
          dispatched: false,
          stopped: false,
        },
      ]);
    });

    test("exhausts each configured account once even with an explicit generic retry allowlist", async () => {
      spawn.mockRejectedValue(
        new agentService.AgentSpawnPreflightError(
          "PROFILE_NOT_READY",
          "Verification failed",
          409,
        ),
      );
      const pipeline = fallbackPipeline();
      enableBroadRetries(pipeline.id);
      const run = await runPipeline(pipeline.id);
      await waitUntil(() => run.status !== "running");
      expect(run.steps[0]?.result?.error?.code).toBe(
        "ACCOUNT_CANDIDATES_EXHAUSTED",
      );
      expect(spawn.mock.calls.map(([config]) => config.accountId)).toEqual([
        primary,
        secondary,
      ]);
      expect(send).not.toHaveBeenCalled();
      expect(storedAttempts(run.id)).toHaveLength(2);
    });

    test("treats a renamed account hidden behind readiness failure as fatal", async () => {
      spawn.mockRejectedValueOnce(
        new agentService.AgentSpawnPreflightError(
          "PROFILE_NOT_READY",
          "Verification failed",
          409,
        ),
      );
      revalidate
        .mockResolvedValueOnce(candidates[0]!)
        .mockRejectedValueOnce(
          new accountService.AccountOperationError(
            "PROFILE_CHANGED",
            "The profile was renamed",
            409,
          ),
        );
      const run = await runPipeline(fallbackPipeline().id);
      await waitUntil(() => run.status !== "running");
      expect(run.steps[0]?.result?.error?.code).toBe("PROFILE_CHANGED");
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(send).not.toHaveBeenCalled();
    });

    test("stops the exact idle session when post-spawn identity changes and never selects another account", async () => {
      revalidate
        .mockResolvedValueOnce(candidates[0]!)
        .mockRejectedValueOnce(
          new accountService.AccountOperationError(
            "PROFILE_CHANGED",
            "The profile was renamed",
            409,
          ),
        );
      const run = await runPipeline(fallbackPipeline().id);
      await waitUntil(() => run.status !== "running");
      expect(run.steps[0]?.result?.error?.code).toBe("PROFILE_CHANGED");
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(terminate).toHaveBeenCalledWith(agentId, false);
      expect(send).not.toHaveBeenCalled();
      expect(storedAttempts(run.id)).toMatchObject([
        { accountId: primary, agentId, dispatched: false, stopped: true },
      ]);
    });

    test("pauses on unconfirmed idle-session cleanup without advancing the fallback list", async () => {
      revalidate
        .mockResolvedValueOnce(candidates[0]!)
        .mockRejectedValueOnce(
          new accountService.AccountOperationError(
            "PROFILE_CHANGED",
            "The profile was renamed",
            409,
          ),
        );
      terminate.mockRejectedValue(new Error("Cannot confirm stop"));
      const run = await runPipeline(fallbackPipeline().id);
      await waitUntil(() => storedTaskState(run.id).executionSettled === true);
      expect(run.status).toBe("paused");
      expect(run.error?.code).toBe("RUN_CLEANUP_FAILED");
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(send).not.toHaveBeenCalled();
      expect(storedAttempts(run.id)).toMatchObject([
        {
          accountId: primary,
          agentId,
          status: "cleanup_failed",
          dispatched: false,
          stopped: false,
        },
      ]);
    });

    test("never switches accounts or replays an empty rate-limit refusal after dispatch", async () => {
      const pipeline = fallbackPipeline();
      enableBroadRetries(pipeline.id);
      const run = await runPipeline(pipeline.id);
      await waitUntil(() => send.mock.calls.length === 1);
      emit({
        type: "error",
        agentId,
        timestamp: new Date(),
        error: new Error("Claude request was rate limited"),
        recoverable: false,
        providerFailure: { code: "rate_limit" },
      });
      await waitUntil(() => run.status !== "running");
      expect(run.steps[0]?.result?.error?.code).toBe("ACCOUNT_RATE_LIMITED");
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledTimes(1);
      expect(storedAttempts(run.id)).toMatchObject([
        { accountId: primary, agentId, dispatched: true, stopped: true },
      ]);
    });

    for (const code of ["MODEL_ROUTING_UNAVAILABLE", "COST_LIMIT_EXCEEDED"]) {
      test(`does not interpret ${code} as account readiness`, async () => {
        spawn.mockRejectedValue(
          Object.assign(new Error("Admission refused"), { code }),
        );
        const run = await runPipeline(
          fallbackPipeline({ routing: { enabled: true } }).id,
        );
        await waitUntil(() => run.status !== "running");
        expect(run.steps[0]?.result?.error?.code).toBe(code);
        expect(spawn).toHaveBeenCalledTimes(1);
        expect(send).not.toHaveBeenCalled();
      });
    }

    test("considers the complete bounded list once when every profile is unavailable", async () => {
      const ids = [primary, secondary, third, "fourth", "fifth", "sixth"];
      resolveCandidates.mockResolvedValue(
        ids.map((accountId) => ({
          accountId,
          profileName: `profile-${accountId}`,
          available: false,
          unavailableReason: "expired" as const,
        })),
      );
      revalidate.mockImplementation(async (candidate) => ({
        ...candidate,
        available: false,
        unavailableReason: "expired",
      }));
      const pipeline = fallbackPipeline({
        accountFailover: { accountIds: ids.slice(1) },
      });
      enableBroadRetries(pipeline.id);
      const run = await runPipeline(pipeline.id);
      await waitUntil(() => run.status !== "running");
      expect(run.steps[0]?.result?.error?.code).toBe(
        "ACCOUNT_CANDIDATES_EXHAUSTED",
      );
      expect(
        storedAttempts(run.id).map((attempt) => attempt["accountId"]),
      ).toEqual(ids);
      expect(
        storedAttempts(run.id).every(
          (attempt) => attempt["status"] === "skipped",
        ),
      ).toBe(true);
      expect(resolveCandidates).toHaveBeenCalledTimes(1);
      expect(revalidate).toHaveBeenCalledTimes(6);
      expect(spawn).not.toHaveBeenCalled();
    });

    test("uses one deadline across account attempts and stops a late idle spawn without dispatch", async () => {
      resolveCandidates.mockResolvedValue([
        ...candidates,
        {
          accountId: third,
          profileName: "private-third-name",
          available: true,
        },
      ]);
      spawn
        .mockImplementationOnce(async () => {
          await Bun.sleep(50);
          throw new agentService.AgentSpawnPreflightError(
            "PROFILE_NOT_READY",
            "Verification failed",
            409,
          );
        })
        .mockImplementationOnce(async () => {
          await Bun.sleep(80);
          return { ...spawnResult, provider: "claude", driver: "sdk" };
        });
      const pipeline = fallbackPipeline({
        timeout: 100,
        accountFailover: { accountIds: [secondary, third] },
      });
      enableBroadRetries(pipeline.id);
      const run = await runPipeline(pipeline.id);
      await waitUntil(() => storedTaskState(run.id).executionSettled === true);
      expect(run.steps[0]?.result?.error?.code).toBe("AGENT_TASK_TIMEOUT");
      expect(spawn.mock.calls.map(([config]) => config.accountId)).toEqual([
        primary,
        secondary,
      ]);
      expect(spawn.mock.calls[1]?.[0].timeout).toBeLessThan(100);
      expect(send).not.toHaveBeenCalled();
      expect(terminate).toHaveBeenCalledWith(agentId, false);
      expect(storedAttempts(run.id)).toMatchObject([
        { accountId: primary, dispatched: false, stopped: true },
        { accountId: secondary, agentId, dispatched: false, stopped: true },
      ]);
    });

    test("Resume retains the candidate budget and late readiness reads cannot rewrite the new owner", async () => {
      let finishRead:
        | ((candidate: accountService.IsolatedAccountCandidate) => void)
        | undefined;
      revalidate.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishRead = resolve;
          }),
      );
      const run = await runPipeline(fallbackPipeline().id);
      await waitUntil(() => revalidate.mock.calls.length === 1);
      const originalPolicy = storedTaskState(run.id).agentTasks?.[
        JSON.stringify(["task"])
      ]?.failover;
      pauseRun(run.id);
      await waitUntil(() => storedTaskState(run.id).executionSettled === true);
      expect(storedAttempts(run.id)).toMatchObject([
        {
          accountId: primary,
          status: "cancelled",
          dispatched: false,
          stopped: true,
        },
      ]);
      _evictPipelineCacheForTesting();
      const resumed = (await resumeRun(run.id))!;
      await waitUntil(() => send.mock.calls.length === 1);
      expect(spawn.mock.calls.map(([config]) => config.accountId)).toEqual([
        secondary,
      ]);
      state("idle", "working");
      output("Resumed on the unused candidate");
      state("working", "idle");
      await waitUntil(() => resumed.status !== "running");
      expect(resumed.status).toBe("completed");
      const saved = storedTaskState(run.id);
      finishRead?.(candidates[0]!);
      await Bun.sleep(1);
      expect(storedTaskState(run.id)).toEqual(saved);
      expect(saved.agentTasks?.[JSON.stringify(["task"])]?.failover).toEqual(
        originalPolicy,
      );
      expect(storedAttempts(run.id)).toHaveLength(2);
      expect(send).toHaveBeenCalledTimes(1);
    });

    test("Resume cannot respawn the already considered account after confirmed pre-send cleanup", async () => {
      let finishSpawn:
        | ((value: Awaited<ReturnType<typeof agentService.spawnAgent>>) => void)
        | undefined;
      spawn.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishSpawn = resolve;
          }),
      );
      const run = await runPipeline(fallbackPipeline().id);
      await waitUntil(() => spawn.mock.calls.length === 1);
      pauseRun(run.id);
      finishSpawn?.({ ...spawnResult, provider: "claude", driver: "sdk" });
      await waitUntil(() => storedTaskState(run.id).executionSettled === true);
      expect(terminate).toHaveBeenCalledWith(agentId, false);
      await resumeRun(run.id);
      await waitUntil(() => send.mock.calls.length === 1);
      expect(spawn.mock.calls.map(([config]) => config.accountId)).toEqual([
        primary,
        secondary,
      ]);
      state("idle", "working");
      output("First dispatch after Resume");
      state("working", "idle");
      await waitUntil(() => run.status !== "running");
      expect(run.status).toBe("completed");
      expect(storedAttempts(run.id)).toMatchObject([
        {
          accountId: primary,
          status: "cancelled",
          dispatched: false,
          stopped: true,
        },
        {
          accountId: secondary,
          status: "completed",
          dispatched: true,
          stopped: true,
        },
      ]);
    });

    test("Resume rejects a renamed and reverified saved account before considering an unused fallback", async () => {
      let finishRead:
        | ((candidate: accountService.IsolatedAccountCandidate) => void)
        | undefined;
      revalidate.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishRead = resolve;
          }),
      );
      const run = await runPipeline(fallbackPipeline().id);
      await waitUntil(() => revalidate.mock.calls.length === 1);
      pauseRun(run.id);
      await waitUntil(() => storedTaskState(run.id).executionSettled === true);
      resolveCandidates.mockResolvedValue([
        { ...candidates[0]!, profileName: "renamed-and-reverified-profile" },
        candidates[1]!,
      ]);
      _evictPipelineCacheForTesting();
      const resumed = (await resumeRun(run.id))!;
      await waitUntil(() => resumed.status !== "running");
      expect(resumed.steps[0]?.result?.error?.code).toBe("PROFILE_CHANGED");
      expect(spawn).not.toHaveBeenCalled();
      expect(storedAttempts(run.id)).toHaveLength(1);
      finishRead?.(candidates[0]!);
    });

    for (const enclosing of ["task", "step", "parallel"] as const) {
      test(`Resume preserves the expired ${enclosing} deadline during account preparation`, async () => {
        let finishRead:
          | ((candidate: accountService.IsolatedAccountCandidate) => void)
          | undefined;
        revalidate.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finishRead = resolve;
            }),
        );
        const pipeline = fallbackPipeline({
          timeout: enclosing === "task" ? 40 : 1000,
        });
        if (enclosing === "step") {
          updatePipeline(pipeline.id, {
            steps: [{ ...pipeline.steps[0]!, timeout: 40 }, pipeline.steps[1]!],
          });
        } else if (enclosing === "parallel") {
          updatePipeline(pipeline.id, {
            steps: [
              {
                id: "group",
                name: "Bounded group",
                type: "parallel",
                timeout: 40,
                config: { type: "parallel", config: { steps: ["task"] } },
              },
              pipeline.steps[0]!,
            ],
          });
        }
        const run = await runPipeline(pipeline.id);
        await waitUntil(() => revalidate.mock.calls.length === 1);
        const original = storedTaskState(run.id);
        pauseRun(run.id);
        await waitUntil(
          () => storedTaskState(run.id).executionSettled === true,
        );
        const pausedTask = run.steps.find((step) => step.id === "task");
        expect(pausedTask?.status).toBe("pending");
        expect(pausedTask?.result?.error?.code).toBe("AGENT_TASK_PAUSED");
        await Bun.sleep(60);
        _evictPipelineCacheForTesting();
        const resumed = (await resumeRun(run.id))!;
        await waitUntil(() => resumed.status !== "running");
        expect(resumed.status).toBe("failed");
        expect(
          resumed.steps.find((step) => step.id === "task")?.result?.error?.code,
        ).toBe("AGENT_TASK_TIMEOUT");
        expect(spawn).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
        expect(resolveCandidates).toHaveBeenCalledTimes(1);
        const saved = storedTaskState(run.id);
        expect(
          Object.values(saved.agentTasks ?? {}).map(
            (journal) => journal.failover?.deadline,
          ),
        ).toEqual(
          Object.values(original.agentTasks ?? {}).map(
            (journal) => journal.failover?.deadline,
          ),
        );
        finishRead?.(candidates[0]!);
      });
    }

    test("a cold restart settles expired admitted accounts without starting queued branches", async () => {
      const database = join(
        mkdtempSync(join(tmpdir(), "parallel-account-deadline-")),
        "state.db",
      );
      const cwd = fileURLToPath(new URL("../../", import.meta.url));
      const task = fallbackPipeline().steps[0]!;
      const definition = executionPipeline([
        {
          id: "group",
          name: "Bounded group",
          type: "parallel",
          timeout: 1000,
          config: {
            type: "parallel",
            config: { maxConcurrency: 1, steps: ["done", "choice", "queued"] },
          },
        },
        markerStep("done"),
        {
          id: "choice",
          name: "Choose account",
          type: "conditional",
          config: {
            type: "conditional",
            config: { condition: "true", thenSteps: ["task"] },
          },
        },
        task,
        markerStep("queued"),
      ]);
      const child = async (source: string) => {
        const prelude = `
          import { spyOn } from "bun:test";
          import * as accounts from "./src/caam/account.service.ts";
          import * as agents from "./src/services/agent.ts";
          import * as p from "./src/services/pipeline.service.ts";
          import { sqlite } from "./src/db";
          const result = value => { console.log("RESULT " + JSON.stringify(value)); process.exit(0); };
          setTimeout(() => { throw new Error("Child timed out"); }, 5000);
        `;
        const processHandle = Bun.spawn(
          [process.execPath, "-e", prelude + source],
          {
            cwd,
            env: {
              ...process.env,
              DB_FILE_NAME: database,
              LOG_LEVEL: "silent",
            },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        const [code, output, error] = await Promise.all([
          processHandle.exited,
          new Response(processHandle.stdout).text(),
          new Response(processHandle.stderr).text(),
        ]);
        if (code !== 0) throw new Error(`Child failed: ${error}\n${output}`);
        const line = output
          .split("\n")
          .find((line) => line.startsWith("RESULT "));
        if (!line) throw new Error(`Missing child receipt in ${output}`);
        return JSON.parse(line.slice(7));
      };
      const owner = await child(`
        spyOn(accounts, "resolveIsolatedAccountCandidates").mockResolvedValue(${JSON.stringify(candidates)});
        let admitted;
        const ready = new Promise(resolve => { admitted = resolve; });
        spyOn(accounts, "revalidateIsolatedAccountCandidate").mockImplementation(() => {
          admitted();
          return new Promise(() => {});
        });
        const pipeline = p.createPipeline(${JSON.stringify(definition)});
        const run = await p.runPipeline(pipeline.id);
        await ready;
        const state = JSON.parse(sqlite.query("SELECT execution_state FROM pipeline_run_snapshots WHERE run_id = ?").get(run.id).execution_state);
        result({ id: run.id, deadline: Object.values(state.agentTasks)[0].failover.deadline });
      `);
      const recovered = await child(`
        const calls = ["resolveIsolatedAccountCandidates", "revalidateIsolatedAccountCandidate"].map(method => spyOn(accounts, method));
        calls.push(spyOn(agents, "spawnAgent"), spyOn(agents, "sendMessage"));
        const restored = p.recoverInterruptedPipelineRuns();
        const before = p.getRun(${JSON.stringify(owner.id)}).status;
        await Bun.sleep(Math.max(0, ${owner.deadline} - Date.now()) + 1);
        const run = await p.resumeRun(${JSON.stringify(owner.id)});
        while (run.status === "running") await Bun.sleep(1);
        const saved = p.getRun(run.id);
        result({ restored, before, status: saved.status, code: saved.error.code,
          steps: saved.steps.map(s => [s.id, s.status]), task: saved.steps.find(s => s.id === "task").result.error,
          calls: calls.map(mock => mock.mock.calls.length),
        });
      `);
      expect(recovered).toMatchObject({
        restored: 1,
        before: "paused",
        status: "failed",
        code: "STEP_TIMEOUT",
        task: {
          code: "AGENT_TASK_TIMEOUT",
          details: {
            agentAttempts: [
              {
                accountId: primary,
                status: "failed",
                code: "AGENT_TASK_TIMEOUT",
                dispatched: false,
                stopped: true,
              },
            ],
          },
        },
        calls: [0, 0, 0, 0],
      });
      expect(recovered.steps).toContainEqual(["done", "completed"]);
      expect(recovered.steps).toContainEqual(["task", "failed"]);
      expect(recovered.steps).toContainEqual(["queued", "pending"]);
    }, 15_000);

    test("rejects corrupt private policy snapshots instead of resetting identities or attempt budget", async () => {
      let finishRead:
        | ((candidate: accountService.IsolatedAccountCandidate) => void)
        | undefined;
      revalidate.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishRead = resolve;
          }),
      );
      const run = await runPipeline(fallbackPipeline().id);
      await waitUntil(() => revalidate.mock.calls.length === 1);
      pauseRun(run.id);
      await waitUntil(() => storedTaskState(run.id).executionSettled === true);
      const saved = storedTaskState(run.id);
      const journal = saved.agentTasks?.[JSON.stringify(["task"])];
      const policy = journal?.failover;
      expect(policy).toBeDefined();
      for (const corrupt of [
        { ...policy, provider: "codex" },
        { ...policy, workspaceId: "" },
        { ...policy, accountIds: [secondary, primary] },
        { ...policy, deadline: null },
        { ...policy, candidates: undefined },
        { ...policy, candidates: [candidates[0], candidates[0]] },
      ]) {
        sqlite
          .query(
            "UPDATE pipeline_run_snapshots SET execution_state = ? WHERE run_id = ?",
          )
          .run(
            JSON.stringify({
              ...saved,
              agentTasks: {
                [JSON.stringify(["task"])]: { ...journal, failover: corrupt },
              },
            }),
            run.id,
          );
        _evictPipelineCacheForTesting();
        await expect(resumeRun(run.id)).rejects.toMatchObject({
          code: "RUN_STATE_UNAVAILABLE",
        });
      }
      expect(spawn).not.toHaveBeenCalled();
      finishRead?.(candidates[0]!);
    });
  });

  test("waits for real completion and passes all streamed output to later steps", async () => {
    send.mockImplementation(async () => {
      const row = sqlite
        .query("SELECT execution_state FROM pipeline_run_snapshots LIMIT 1")
        .get() as { execution_state: string };
      const journal = JSON.parse(row.execution_state).agentTasks[
        JSON.stringify(["task"])
      ];
      expect(journal.attempts).toEqual([
        { agentId, status: "dispatching", dispatched: true, stopped: false },
      ]);
      return receipt;
    });
    const pipeline = createTaskPipeline({
      provider: "codex",
      model: "pipeline-test-model",
      driver: "acp",
    });
    const run = await runPipeline(pipeline.id, {
      params: { topic: "testing" },
    });
    await waitUntil(() => send.mock.calls.length === 1);
    expect(subscribed).toBe(true);
    expect(send).toHaveBeenCalledWith(agentId, "user", "Summarize testing", {
      signal: expect.any(AbortSignal),
    });
    expect(send.mock.calls[0]?.[3]?.signal?.aborted).toBe(false);
    expect(spawn.mock.calls[0]?.[0]).toMatchObject({
      provider: "codex",
      model: "pipeline-test-model",
      driver: "acp",
      contextRotationBlocker: "pipeline_task",
    });

    state("idle", "idle");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(run.status).toBe("running");
    expect(terminate).not.toHaveBeenCalled();
    expect(run.steps[1]?.status).toBe("pending");

    state("idle", "thinking");
    // More output than the gateway replay ring can retain must still reach the
    // next step; the pipeline captures the live stream, not a trailing snapshot.
    for (let i = 0; i < 1200; i++) output("part ");
    state("working", "idle");
    await waitUntil(() => run.status !== "running");

    expect(run.status).toBe("completed");
    expect(run.context["answer"]).toBe("part ".repeat(1200));
    expect(run.context["step_task_output"]).toMatchObject({
      agentId,
      messageId: receipt.messageId,
      status: "completed",
      agentAttempts: [
        {
          agentId,
          messageId: receipt.messageId,
          status: "completed",
          dispatched: true,
          stopped: true,
        },
      ],
    });
    expect(terminate).toHaveBeenCalledWith(agentId, true);
    expect(releaseRotationBlocker).not.toHaveBeenCalled();
    expect(subscriptionClosed).toBe(true);
    expect(send.mock.calls[0]?.[3]?.signal?.aborted).toBe(true);
    _evictPipelineCacheForTesting();
    expect(getRun(run.id)?.context["answer"]).toBe("part ".repeat(1200));
    expect(
      (getRun(run.id)?.steps[0]?.result?.output as { agentAttempts: unknown })
        .agentAttempts,
    ).toEqual(storedAttempts(run.id));
  });

  test("passes routing and explicit account pins into execution with configured workspace precedence", async () => {
    const routing = {
      enabled: true,
      taskType: "coding",
      agentTags: { team: "release" },
    };
    spawn.mockResolvedValue({
      ...spawnResult,
      provider: "claude",
      driver: "sdk",
    });
    const run = await runPipeline(
      createTaskPipeline({
        workspaceId: "configured-workspace",
        accountId: "selected-isolated-profile",
        routing,
        provider: "claude",
        model: "pipeline-test-model",
        driver: "sdk",
      }).id,
      {
        params: {
          workspaceId: "run-workspace",
          accountId: "untrusted-trigger-account",
          topic: "routing",
        },
      },
    );
    await waitUntil(() => send.mock.calls.length === 1);
    expect(spawn.mock.calls[0]?.[0]).toMatchObject({
      workingDirectory: "/tmp",
      workspaceId: "configured-workspace",
      accountId: "selected-isolated-profile",
      routing,
      provider: "claude",
      model: "pipeline-test-model",
      driver: "sdk",
    });
    state("idle", "thinking");
    output("Routed response");
    state("working", "idle");
    await waitUntil(() => run.status !== "running");
    expect(run.status).toBe("completed");
  });

  for (const accountId of ["unverified-profile", ""]) {
    test(`fails an unavailable account pin (${accountId || "empty"}) before sending a prompt`, async () => {
      const errorCode = accountId
        ? "PROFILE_NOT_READY"
        : "PROFILE_SCOPE_MISMATCH";
      spawn.mockRejectedValue(
        Object.assign(new Error("The selected profile is not ready"), {
          code: errorCode,
        }),
      );
      const run = await runPipeline(
        createTaskPipeline({
          accountId,
          workspaceId: "configured-workspace",
          provider: "claude",
          driver: "sdk",
        }).id,
      );
      await waitUntil(() => run.status !== "running");
      expect(run.status).toBe("failed");
      expect(run.steps[0]?.result?.error?.code).toBe(errorCode);
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(spawn.mock.calls[0]?.[0]).toMatchObject({
        accountId,
        workspaceId: "configured-workspace",
        provider: "claude",
        driver: "sdk",
      });
      expect(send).not.toHaveBeenCalled();
      expect(subscribe).not.toHaveBeenCalled();
      expect(run.steps[1]?.status).toBe("pending");
    });
  }

  test("inherits the run workspace and leaves policy choices unpinned", async () => {
    const run = await runPipeline(
      createTaskPipeline({
        routing: { enabled: true },
      }).id,
      { params: { workspaceId: "run-workspace", topic: "routing" } },
    );
    await waitUntil(() => send.mock.calls.length === 1);
    expect(spawn.mock.calls[0]?.[0]).toEqual({
      workingDirectory: "/tmp",
      workspaceId: "run-workspace",
      contextRotationBlocker: "pipeline_task",
      routing: { enabled: true },
      timeout: 1000,
    });
    state("idle", "thinking");
    output("Routed response");
    state("working", "idle");
    await waitUntil(() => run.status !== "running");
    expect(run.status).toBe("completed");
  });

  test("leaves workspace derivation to creation when run context has no valid workspace", async () => {
    const run = await runPipeline(
      createTaskPipeline({
        routing: { enabled: false },
      }).id,
      { params: { workspaceId: { invalid: true }, topic: "legacy" } },
    );
    await waitUntil(() => send.mock.calls.length === 1);
    expect(spawn.mock.calls[0]?.[0]).toEqual({
      workingDirectory: "/tmp",
      contextRotationBlocker: "pipeline_task",
      routing: { enabled: false },
      timeout: 1000,
    });
    state("idle", "thinking");
    output("Legacy response");
    state("working", "idle");
    await waitUntil(() => run.status !== "running");
    expect(run.status).toBe("completed");
  });

  test("fails a routing rejection before sending a prompt or spawning a fallback", async () => {
    spawn.mockRejectedValue(
      Object.assign(new Error("No eligible model for this workspace"), {
        code: "MODEL_ROUTING_UNAVAILABLE",
      }),
    );
    const run = await runPipeline(
      createTaskPipeline({ routing: { enabled: true } }).id,
    );
    await waitUntil(() => run.status !== "running");
    expect(run.status).toBe("failed");
    expect(run.error?.message).toContain("No eligible model");
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    expect(subscribe).not.toHaveBeenCalled();
  });

  test("captures completion before the send receipt without finishing early", async () => {
    let accept: ((value: typeof receipt) => void) | undefined;
    send.mockImplementation(() => {
      expect(subscribed).toBe(true);
      state("idle", "thinking");
      output("Synchronous response");
      state("working", "idle");
      return new Promise((resolve) => {
        accept = resolve;
      });
    });
    const run = await runPipeline(createTaskPipeline().id);
    await waitUntil(() => subscriptionClosed);
    expect(run.status).toBe("running");
    expect(terminate).not.toHaveBeenCalled();
    accept?.(receipt);
    await waitUntil(() => run.status !== "running");
    expect(run.context["answer"]).toBe("Synchronous response");
  });

  test("fails on driver errors and never runs dependent steps", async () => {
    const run = await runPipeline(createTaskPipeline().id);
    await waitUntil(() => subscribed);
    emit({
      type: "error",
      agentId,
      timestamp: new Date(),
      error: new Error("Provider rejected the task"),
      recoverable: false,
    });
    await waitUntil(() => run.status !== "running");
    expect(run.status).toBe("failed");
    expect(run.error?.message).toContain("Provider rejected the task");
    expect(run.steps[1]?.status).toBe("pending");
    expect(terminate).toHaveBeenCalledWith(agentId, false);
    expect(subscriptionClosed).toBe(true);
  });

  test("waits for a failure checkpoint before teardown and retains its receipt after reload", async () => {
    let releaseCapture: ((id: string) => void) | undefined;
    const capture = spyOn(
      agentService,
      "getAgentRecoveryCheckpoint",
    ).mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseCapture = resolve;
        }),
    );
    try {
      const run = await runPipeline(
        createTaskPipeline({ accountId: "selected-account" }).id,
      );
      await waitUntil(() => send.mock.calls.length === 1);
      output("A tool changed the checkout before this failure");
      emit({
        type: "error",
        agentId,
        timestamp: new Date(),
        error: new Error("Provider failed after tool execution"),
        recoverable: false,
      });
      await waitUntil(() => capture.mock.calls.length === 1);
      expect(capture).toHaveBeenCalledWith(agentId);
      expect(terminate).not.toHaveBeenCalled();
      expect(run.status).toBe("running");
      releaseCapture?.("chk_durable_failure");
      await waitUntil(() => run.status !== "running");
      expect(run.status).toBe("failed");
      expect(terminate).toHaveBeenCalledWith(agentId, false);
      expect(storedAttempts(run.id)).toMatchObject([
        {
          agentId,
          accountId: "selected-account",
          recoveryCheckpointId: "chk_durable_failure",
          dispatched: true,
          stopped: true,
        },
      ]);
      _evictPipelineCacheForTesting();
      expect(
        getRun(run.id)?.steps[0]?.result?.error?.details?.["agentAttempts"],
      ).toMatchObject([{ recoveryCheckpointId: "chk_durable_failure" }]);
      await resumeRun(run.id);
      expect(getRun(run.id)?.status).toBe("failed");
      expect(send).toHaveBeenCalledTimes(1);
      expect(spawn).toHaveBeenCalledTimes(1);
    } finally {
      releaseCapture?.("chk_durable_failure");
      capture.mockRestore();
    }
  });

  test("retains a saved checkpoint when failure cleanup cannot confirm termination", async () => {
    const capture = spyOn(
      agentService,
      "getAgentRecoveryCheckpoint",
    ).mockResolvedValue("chk_cleanup_unconfirmed");
    terminate.mockRejectedValue(
      new Error("Cannot confirm process termination"),
    );
    try {
      const run = await runPipeline(createTaskPipeline().id);
      await waitUntil(() => send.mock.calls.length === 1);
      emit({
        type: "error",
        agentId,
        timestamp: new Date(),
        error: new Error("Asynchronous provider failure"),
        recoverable: false,
      });
      await waitUntil(() => run.status !== "running");
      expect(run.status).toBe("paused");
      expect(run.error?.code).toBe("RUN_CLEANUP_FAILED");
      expect(storedAttempts(run.id)).toMatchObject([
        {
          recoveryCheckpointId: "chk_cleanup_unconfirmed",
          status: "cleanup_failed",
          stopped: false,
        },
      ]);
      _evictPipelineCacheForTesting();
      expect(
        getRun(run.id)?.steps[0]?.result?.error?.details?.["agentAttempts"],
      ).toMatchObject([
        { recoveryCheckpointId: "chk_cleanup_unconfirmed", stopped: false },
      ]);
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      capture.mockRestore();
    }
  });

  for (const partial of [false, true]) {
    test(`never retries a dispatched ${partial ? "partial response" : "rate refusal without output"}, even when its code is allowlisted`, async () => {
      const code = partial
        ? "TRANSIENT_PROVIDER_FAILURE"
        : "ACCOUNT_RATE_LIMITED";
      const pipeline = createTaskPipeline({ accountId: "selected-account" });
      updatePipeline(pipeline.id, {
        retryPolicy: {
          maxRetries: 3,
          initialDelay: 0,
          maxDelay: 0,
          retryableErrors: [code],
        },
      });
      const run = await runPipeline(pipeline.id);
      await waitUntil(() => send.mock.calls.length === 1);
      if (partial) output("A change may already have been applied");
      emit({
        type: "error",
        agentId,
        timestamp: new Date(),
        recoverable: true,
        error: Object.assign(new Error("Provider request failed"), { code }),
        ...(!partial && { providerFailure: { code: "rate_limit" as const } }),
      });
      await waitUntil(() => run.status !== "running");
      expect(run.status).toBe("failed");
      expect(run.steps[0]?.result?.error?.code).toBe(code);
      expect(run.steps[0]?.result?.retryCount).toBe(0);
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledTimes(1);
      expect(run.steps[1]?.status).toBe("pending");
      const trace = storedAttempts(run.id);
      expect(trace).toEqual([
        {
          accountId: "selected-account",
          agentId,
          messageId: receipt.messageId,
          status: "failed",
          code,
          dispatched: true,
          stopped: true,
        },
      ]);
      _evictPipelineCacheForTesting();
      expect(
        getRun(run.id)?.steps[0]?.result?.error?.details?.["agentAttempts"],
      ).toEqual(trace);
    });
  }

  test("a rejected Send without a receipt is never treated as proof that work did not start", async () => {
    send.mockRejectedValue(
      Object.assign(new Error("Acknowledgement lost"), {
        code: "SEND_CONNECTION_LOST",
      }),
    );
    const pipeline = createTaskPipeline();
    updatePipeline(pipeline.id, {
      retryPolicy: {
        maxRetries: 4,
        initialDelay: 0,
        maxDelay: 0,
        retryableErrors: ["SEND_CONNECTION_LOST"],
      },
    });
    const run = await runPipeline(pipeline.id);
    await waitUntil(() => run.status !== "running");
    expect(run.steps[0]?.result?.retryCount).toBe(0);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(storedAttempts(run.id)).toEqual([
      {
        agentId,
        status: "failed",
        code: "SEND_CONNECTION_LOST",
        dispatched: true,
        stopped: true,
      },
    ]);
  });

  test("pre-dispatch retries require confirmed cleanup and preserve every attempt", async () => {
    subscribe.mockImplementationOnce(() => {
      throw Object.assign(new Error("Subscription temporarily unavailable"), {
        code: "SUBSCRIPTION_UNAVAILABLE",
      });
    });
    const pipeline = createTaskPipeline();
    updatePipeline(pipeline.id, {
      retryPolicy: { maxRetries: 1, initialDelay: 0, maxDelay: 0 },
    });
    const run = await runPipeline(pipeline.id);
    await waitUntil(() => send.mock.calls.length === 1);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(terminate).toHaveBeenCalledTimes(1);
    state("idle", "thinking");
    output("Completed safely");
    state("working", "idle");
    await waitUntil(() => run.status !== "running");
    expect(run.status).toBe("completed");
    expect(run.steps[0]?.result?.retryCount).toBe(1);
    expect(storedAttempts(run.id)).toEqual([
      {
        agentId,
        status: "failed",
        code: "SUBSCRIPTION_UNAVAILABLE",
        dispatched: false,
        stopped: true,
      },
      {
        agentId,
        messageId: receipt.messageId,
        status: "completed",
        dispatched: true,
        stopped: true,
      },
    ]);
  });

  test("an unknown rejected spawn cannot be retried or treated as a stopped session", async () => {
    spawn.mockRejectedValue(new Error("Startup outcome unavailable"));
    const pipeline = createTaskPipeline();
    updatePipeline(pipeline.id, {
      retryPolicy: { maxRetries: 3, initialDelay: 0, maxDelay: 0 },
    });
    const run = await runPipeline(pipeline.id);
    await waitUntil(() => run.status !== "running");
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    expect(terminate).not.toHaveBeenCalled();
    expect(storedAttempts(run.id)).toEqual([
      {
        status: "failed",
        code: "STEP_FAILED",
        dispatched: false,
        stopped: false,
      },
    ]);
  });

  test("journal publication must succeed before the prompt can be dispatched", async () => {
    sqlite.exec(`CREATE TEMP TRIGGER reject_agent_dispatch BEFORE UPDATE ON pipeline_run_snapshots
      WHEN INSTR(NEW.execution_state, '"status":"dispatching"') > 0
      BEGIN SELECT RAISE(ABORT, 'dispatch journal unavailable'); END;`);
    try {
      const pipeline = createTaskPipeline();
      updatePipeline(pipeline.id, {
        retryPolicy: { maxRetries: 3, initialDelay: 0, maxDelay: 0 },
      });
      const run = await runPipeline(pipeline.id);
      await waitUntil(() => run.status !== "running");
      expect(run.status).toBe("failed");
      expect(send).not.toHaveBeenCalled();
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(terminate).toHaveBeenCalledWith(agentId, false);
      expect(storedAttempts(run.id)).toMatchObject([
        { agentId, status: "failed", dispatched: true, stopped: true },
      ]);
    } finally {
      sqlite.exec("DROP TRIGGER reject_agent_dispatch");
    }
  });

  test("times out silent agents and releases their subscription and process", async () => {
    const pipeline = createTaskPipeline({ timeout: 25 });
    updatePipeline(pipeline.id, {
      retryPolicy: {
        maxRetries: 3,
        initialDelay: 0,
        maxDelay: 0,
        retryableErrors: ["AGENT_TASK_TIMEOUT"],
      },
    });
    const run = await runPipeline(pipeline.id);
    await waitUntil(() => run.status !== "running");
    expect(run.status).toBe("failed");
    expect(run.steps[0]?.result?.error?.code).toBe("AGENT_TASK_TIMEOUT");
    expect(terminate).toHaveBeenCalledWith(agentId, false);
    expect(subscriptionClosed).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(run.steps[0]?.result?.retryCount).toBe(0);
  });

  test("a step deadline waits for agent termination before publishing durable failure", async () => {
    let finishTermination: (() => void) | undefined;
    terminate.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishTermination = () => resolve({ agentId, state: "terminating" });
        }),
    );
    const pipeline = createTaskPipeline();
    updatePipeline(pipeline.id, {
      steps: pipeline.steps.map((step) =>
        step.id === "task" ? { ...step, timeout: 25 } : step,
      ),
      retryPolicy: { maxRetries: 3, initialDelay: 1, maxDelay: 1 },
    });
    const run = await runPipeline(pipeline.id);
    try {
      await waitUntil(() => terminate.mock.calls.length === 1);
      expect(run.status).toBe("running");
      expect(run.steps[0]?.result).toBeUndefined();
      expect(subscriptionClosed).toBe(true);
    } finally {
      finishTermination?.();
    }
    await waitUntil(() => run.status !== "running");
    expect(run.status).toBe("failed");
    expect(run.error?.code).toBe("STEP_TIMEOUT");
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(terminate).toHaveBeenCalledWith(agentId, false);
    expect(run.steps[1]?.status).toBe("pending");
    _evictPipelineCacheForTesting();
    expect(getRun(run.id)?.steps[0]?.result?.error?.code).toBe("STEP_TIMEOUT");
  });

  test("failed agent cleanup takes precedence over a step deadline", async () => {
    terminate.mockRejectedValue(new Error("Cannot verify remote termination"));
    const pipeline = createTaskPipeline();
    updatePipeline(pipeline.id, {
      steps: pipeline.steps.map((step) =>
        step.id === "task" ? { ...step, timeout: 25 } : step,
      ),
    });
    const run = await runPipeline(pipeline.id);
    await waitUntil(() => run.status !== "running");
    expect(run.status).toBe("paused");
    expect(run.error?.code).toBe("RUN_CLEANUP_FAILED");
    expect(run.steps[0]?.result?.error?.code).toBe("RUN_CLEANUP_FAILED");
    expect(run.steps[1]?.status).toBe("pending");
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  test("cancels a task while its prompt submission is still pending", async () => {
    let accept: ((value: typeof receipt) => void) | undefined;
    send.mockImplementation(
      () =>
        new Promise((resolve) => {
          accept = resolve;
        }),
    );
    const run = await runPipeline(createTaskPipeline().id);
    await waitUntil(() => send.mock.calls.length === 1);
    cancelRun(run.id);
    await waitUntil(() => run.steps[0]?.result !== undefined);
    expect(run.status).toBe("cancelled");
    expect(terminate).toHaveBeenCalledWith(agentId, false);
    expect(subscriptionClosed).toBe(true);
    accept?.(receipt);
  });

  test("pause and Resume cannot replay a pending send, and a late receipt cannot rewrite its trace", async () => {
    let accept: ((value: typeof receipt) => void) | undefined;
    send.mockImplementation(
      () =>
        new Promise((resolve) => {
          accept = resolve;
        }),
    );
    const run = await runPipeline(createTaskPipeline().id);
    await waitUntil(() => send.mock.calls.length === 1);
    pauseRun(run.id);
    await waitUntil(() => storedTaskState(run.id).executionSettled === true);
    const trace = storedAttempts(run.id);
    expect(trace).toEqual([
      {
        agentId,
        status: "cancelled",
        code: "STEP_FAILED",
        dispatched: true,
        stopped: true,
      },
    ]);
    expect(run.steps[0]?.result?.error?.details?.["agentAttempts"]).toEqual(
      trace,
    );
    await expect(resumeRun(run.id)).rejects.toMatchObject({
      code: "UNSAFE_AGENT_TASK_RESUME",
    });
    accept?.(receipt);
    await Bun.sleep(1);
    expect(storedAttempts(run.id)).toEqual(trace);
    _evictPipelineCacheForTesting();
    await expect(resumeRun(run.id)).rejects.toMatchObject({
      code: "UNSAFE_AGENT_TASK_RESUME",
    });
    expect(getRun(run.id)?.status).toBe("paused");
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  test("Resume can continue after a pre-send pause once the late owned spawn is stopped", async () => {
    let finishSpawn: ((value: typeof spawnResult) => void) | undefined;
    spawn.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishSpawn = resolve;
        }),
    );
    const run = await runPipeline(createTaskPipeline().id);
    await waitUntil(() => spawn.mock.calls.length === 1);
    pauseRun(run.id);
    finishSpawn?.(spawnResult);
    await waitUntil(() => storedTaskState(run.id).executionSettled === true);
    expect(storedAttempts(run.id)).toMatchObject([
      { agentId, status: "cancelled", dispatched: false, stopped: true },
    ]);
    expect(await resumeRun(run.id)).toBe(run);
    await waitUntil(() => send.mock.calls.length === 1);
    state("idle", "thinking");
    output("First actual dispatch");
    state("working", "idle");
    await waitUntil(() => run.status !== "running");
    expect(run.status).toBe("completed");
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(1);
    expect(storedAttempts(run.id)).toMatchObject([
      { status: "cancelled", dispatched: false, stopped: true },
      { status: "completed", dispatched: true, stopped: true },
    ]);
  });

  test("Resume preserves a completed agent task while continuing its later approval", async () => {
    const pipeline = createTaskPipeline();
    updatePipeline(pipeline.id, {
      steps: [
        pipeline.steps[0]!,
        {
          id: "review",
          name: "Review response",
          type: "approval",
          config: {
            type: "approval",
            config: { approvers: ["reviewer"], message: "Continue?" },
          },
        },
        pipeline.steps[1]!,
      ],
    });
    const run = await runPipeline(pipeline.id);
    await waitUntil(() => send.mock.calls.length === 1);
    state("idle", "thinking");
    output("Saved result");
    state("working", "idle");
    await waitUntil(() => run.steps[1]?.approvals !== undefined);
    pauseRun(run.id);
    await waitUntil(() => storedTaskState(run.id).executionSettled === true);
    expect(await resumeRun(run.id)).toBe(run);
    expect(
      submitApproval(run.id, "review", {
        userId: "reviewer",
        decision: "approved",
        timestamp: new Date(),
      }),
    ).toBe(true);
    await waitUntil(() => run.status !== "running");
    expect(run.status).toBe("completed");
    expect(run.context["answer"]).toBe("Saved result");
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(storedAttempts(run.id)).toMatchObject([
      { status: "completed", dispatched: true, stopped: true },
    ]);
  });

  for (const legacy of [false, true]) {
    test(`restart recovery refuses to replay ${legacy ? "legacy unjournaled" : "journaled"} dispatched agent work`, async () => {
      const run = await runPipeline(createTaskPipeline().id);
      await waitUntil(() => send.mock.calls.length === 1);
      pauseRun(run.id);
      await waitUntil(() => storedTaskState(run.id).executionSettled === true);
      // Restore the durable shape left by a process that stopped mid-request.
      // Cache eviction exercises the same decoder and orphan recovery as boot.
      sqlite
        .query(
          "UPDATE pipeline_runs SET status = 'running', error_code = NULL, error_message = NULL WHERE id = ?",
        )
        .run(run.id);
      sqlite
        .query(
          "UPDATE pipeline_step_results SET status = 'running', success = NULL, output = NULL, error_code = NULL, error_message = NULL, error_details = NULL WHERE run_id = ? AND step_id = 'task'",
        )
        .run(run.id);
      sqlite
        .query(
          "UPDATE pipeline_run_snapshots SET execution_state = json_set(execution_state, '$.executionSettled', json('false')) WHERE run_id = ?",
        )
        .run(run.id);
      if (legacy) {
        sqlite
          .query(
            "UPDATE pipeline_run_snapshots SET execution_state = json_remove(execution_state, '$.agentTasks') WHERE run_id = ?",
          )
          .run(run.id);
      }
      _evictPipelineCacheForTesting();
      expect(recoverInterruptedPipelineRuns()).toBe(1);
      expect(getRun(run.id)?.status).toBe("paused");
      expect(getRun(run.id)?.error?.code).toBe("RUN_INTERRUPTED");
      await expect(resumeRun(run.id)).rejects.toMatchObject({
        code: "UNSAFE_AGENT_TASK_RESUME",
      });
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledTimes(1);
    });
  }

  test("pausing a parent after its child sends cannot relaunch the child through Resume", async () => {
    const child = createTaskPipeline();
    const parent = createPipeline(
      executionPipeline([
        {
          id: "child-run",
          name: "Run child",
          type: "sub_pipeline",
          config: {
            type: "sub_pipeline",
            config: {
              pipelineId: child.id,
              inputs: {},
              outputVariable: "child_result",
            },
          },
        },
        markerStep("after-child"),
      ]),
    );
    const run = await runPipeline(parent.id);
    await waitUntil(() => send.mock.calls.length === 1);
    pauseRun(run.id);
    await waitUntil(() => storedTaskState(run.id).executionSettled === true);
    await expect(resumeRun(run.id)).rejects.toMatchObject({
      code: "UNSAFE_SUB_PIPELINE_RESUME",
    });
    _evictPipelineCacheForTesting();
    await expect(resumeRun(run.id)).rejects.toMatchObject({
      code: "UNSAFE_SUB_PIPELINE_RESUME",
    });
    expect(getRun(run.id)?.status).toBe("paused");
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(terminate).toHaveBeenCalledWith(agentId, false);
  });

  test("releases an agent that finishes spawning after cancellation", async () => {
    let finishSpawn: ((value: typeof spawnResult) => void) | undefined;
    spawn.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishSpawn = resolve;
        }),
    );
    const run = await runPipeline(createTaskPipeline().id);
    cancelRun(run.id);
    await Bun.sleep(5);
    expect(run.steps[0]?.result).toBeUndefined();
    expect(
      (
        sqlite
          .query(`SELECT json_extract(execution_state, '$.executionSettled') AS settled
      FROM pipeline_run_snapshots WHERE run_id = ?`)
          .get(run.id) as { settled: number }
      ).settled,
    ).toBe(0);
    finishSpawn?.(spawnResult);
    await waitUntil(() => terminate.mock.calls.length === 1);
    await waitUntil(() => run.steps[0]?.result !== undefined);
    expect(run.status).toBe("cancelled");
    expect(send).not.toHaveBeenCalled();
    expect(terminate).toHaveBeenCalledWith(agentId, false);
  });

  test("a late retained-spawn receipt after cancellation is cleaned up using only its owned ID", async () => {
    let rejectSpawn: ((error: Error) => void) | undefined;
    spawn.mockImplementation(
      () =>
        new Promise((_, reject) => {
          rejectSpawn = reject;
        }),
    );
    const run = await runPipeline(createTaskPipeline().id);
    await waitUntil(() => spawn.mock.calls.length === 1);
    cancelRun(run.id);
    const ownedId = "owned-late-startup-session";
    rejectSpawn?.(new agentService.AgentSpawnCleanupError(ownedId));
    await waitUntil(() => storedTaskState(run.id).executionSettled === true);
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(terminate).toHaveBeenCalledWith(ownedId, false);
    expect(send).not.toHaveBeenCalled();
    expect(storedAttempts(run.id)).toMatchObject([
      {
        agentId: ownedId,
        status: "cancelled",
        dispatched: false,
        stopped: true,
      },
    ]);
  });

  test("a retained spawn that still cannot be stopped pauses and cannot be replayed", async () => {
    const ownedId = "owned-retained-startup-session";
    spawn.mockRejectedValue(new agentService.AgentSpawnCleanupError(ownedId));
    terminate.mockRejectedValue(new Error("Stop unconfirmed"));
    const pipeline = createTaskPipeline();
    updatePipeline(pipeline.id, {
      retryPolicy: { maxRetries: 3, initialDelay: 0, maxDelay: 0 },
    });
    const run = await runPipeline(pipeline.id);
    await waitUntil(() => storedTaskState(run.id).executionSettled === true);
    expect(run.status).toBe("paused");
    expect(run.error?.code).toBe("RUN_CLEANUP_FAILED");
    expect(terminate).toHaveBeenCalledWith(ownedId, false);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    expect(storedAttempts(run.id)).toEqual([
      {
        agentId: ownedId,
        status: "cleanup_failed",
        code: "RUN_CLEANUP_FAILED",
        dispatched: false,
        stopped: false,
      },
    ]);
    await expect(resumeRun(run.id)).rejects.toMatchObject({
      code: "UNSAFE_AGENT_TASK_RESUME",
    });
  });

  test("Resume passes an explicitly consumed conditional task failure without dispatching it again", async () => {
    const pipeline = createPipeline(
      executionPipeline([
        {
          id: "choose",
          name: "Continue after a task failure",
          type: "conditional",
          continueOnFailure: true,
          config: {
            type: "conditional",
            config: { condition: "true", thenSteps: ["task"] },
          },
        },
        {
          id: "task",
          name: "Task",
          type: "agent_task",
          config: {
            type: "agent_task",
            config: { prompt: "Perform the task", timeout: 1000 },
          },
        },
        {
          id: "gate",
          name: "Later gate",
          type: "approval",
          config: {
            type: "approval",
            config: {
              approvers: ["alice"],
              minApprovals: 1,
              message: "Continue?",
            },
          },
        },
        markerStep("done"),
      ]),
    );
    const run = await runPipeline(pipeline.id);
    await waitUntil(() => send.mock.calls.length === 1);
    state("idle", "thinking");
    state("thinking", "error");
    await waitUntil(() => run.steps[2]?.approvals !== undefined);
    expect(run.steps[1]?.status).toBe("failed");
    const key = JSON.stringify(["choose", "task"]);
    expect(storedTaskState(run.id).agentTasks?.[key]?.attempts).toMatchObject([
      { dispatched: true, stopped: true },
    ]);
    pauseRun(run.id);
    await resumeRun(run.id);
    await waitUntil(() => run.steps[2]?.status === "running");
    expect(
      submitApproval(run.id, "gate", {
        userId: "alice",
        decision: "approved",
        timestamp: new Date(),
      }),
    ).toBe(true);
    await waitUntil(() => run.status !== "running");
    expect(run.status).toBe("completed");
    expect(run.context["done"]).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  for (const conditional of [false, true]) {
    for (const dispatched of [false, true]) {
      test(`sequential loop${conditional ? " with a conditional" : ""} Resume ${dispatched ? "rejects the dispatched current task" : "retries only a stopped pre-dispatch current task"} after an earlier completed iteration`, async () => {
        let finishSpawn: ((value: typeof spawnResult) => void) | undefined;
        if (!dispatched) {
          spawn.mockResolvedValueOnce(spawnResult).mockImplementationOnce(
            () =>
              new Promise((resolve) => {
                finishSpawn = resolve;
              }),
          );
        }
        const pipeline = createPipeline(
          executionPipeline([
            {
              id: "loop",
              name: "Sequential tasks",
              type: "loop",
              config: {
                type: "loop",
                config: {
                  mode: "times",
                  count: 2,
                  maxIterations: 2,
                  itemVariable: "item",
                  indexVariable: "index",
                  outputVariable: "results",
                  steps: [conditional ? "choose" : "task"],
                },
              },
            },
            ...(conditional
              ? [
                  {
                    id: "choose",
                    name: "Iteration decision",
                    type: "conditional" as const,
                    config: {
                      type: "conditional" as const,
                      config: {
                        condition: "${context.index} == 0",
                        thenSteps: ["task"],
                        elseSteps: ["task"],
                      },
                    },
                  },
                ]
              : []),
            {
              id: "task",
              name: "Current task",
              type: "agent_task",
              config: {
                type: "agent_task",
                config: { prompt: "Process ${context.index}", timeout: 1000 },
              },
            },
          ]),
        );
        const run = await runPipeline(pipeline.id);
        await waitUntil(() => send.mock.calls.length === 1);
        state("idle", "thinking");
        output("First iteration complete");
        state("working", "idle");
        await waitUntil(() =>
          dispatched
            ? send.mock.calls.length === 2
            : spawn.mock.calls.length === 2,
        );
        expect(run.executedStepIds).toContain("task");
        pauseRun(run.id);
        finishSpawn?.(spawnResult);
        await waitUntil(
          () => storedTaskState(run.id).executionSettled === true,
        );
        const key = JSON.stringify([
          "loop",
          "1",
          ...(conditional ? ["choose"] : []),
          "task",
        ]);
        expect(
          storedTaskState(run.id).agentTasks?.[key]?.attempts,
        ).toMatchObject([{ dispatched, stopped: true }]);
        if (dispatched) {
          await expect(resumeRun(run.id)).rejects.toMatchObject({
            code: conditional
              ? "UNSAFE_CONDITIONAL_RESUME"
              : "UNSAFE_LOOP_RESUME",
          });
          _evictPipelineCacheForTesting();
          await expect(resumeRun(run.id)).rejects.toMatchObject({
            code: conditional
              ? "UNSAFE_CONDITIONAL_RESUME"
              : "UNSAFE_LOOP_RESUME",
          });
          expect(spawn).toHaveBeenCalledTimes(2);
          expect(send).toHaveBeenCalledTimes(2);
        } else {
          expect(await resumeRun(run.id)).toBe(run);
          await waitUntil(() => send.mock.calls.length === 2);
          state("idle", "thinking");
          output("Second iteration complete");
          state("working", "idle");
          await waitUntil(() => run.status !== "running");
          expect(run.status).toBe("completed");
          expect(run.context["results"]).toHaveLength(2);
          expect(spawn).toHaveBeenCalledTimes(3);
          expect(send).toHaveBeenCalledTimes(2);
          expect(
            storedTaskState(run.id).agentTasks?.[key]?.attempts,
          ).toMatchObject([
            { dispatched: false, stopped: true },
            { dispatched: true, stopped: true, status: "completed" },
          ]);
        }
      });
    }
  }

  test("concurrent loop invocations keep separate durable agent attempt traces", async () => {
    let nextAgent = 0;
    spawn.mockImplementation(async () => ({
      ...spawnResult,
      agentId: `loop-agent-${nextAgent++}`,
    }));
    subscribe.mockImplementation(
      async function* (id): AsyncIterable<AgentEvent> {
        yield {
          type: "state_change",
          agentId: id,
          timestamp: new Date(),
          previousState: "idle",
          newState: "thinking",
        };
        yield {
          type: "output",
          agentId: id,
          timestamp: new Date(),
          output: { type: "text", content: "Finished", timestamp: new Date() },
        };
        yield {
          type: "state_change",
          agentId: id,
          timestamp: new Date(),
          previousState: "thinking",
          newState: "idle",
        };
      },
    );
    const pipeline = createPipeline(
      executionPipeline([
        {
          id: "items",
          name: "Parallel items",
          type: "loop",
          config: {
            type: "loop",
            config: {
              mode: "times",
              count: 2,
              maxIterations: 2,
              parallel: true,
              parallelLimit: 2,
              steps: ["task"],
              itemVariable: "item",
              indexVariable: "index",
              outputVariable: "results",
            },
          },
        },
        {
          id: "task",
          name: "Each task",
          type: "agent_task",
          config: {
            type: "agent_task",
            config: { prompt: "Process ${context.index}", timeout: 1000 },
          },
        },
      ]),
    );
    const run = await runPipeline(pipeline.id);
    await waitUntil(() => run.status !== "running");
    expect(run.status).toBe("completed");
    const journals = storedTaskState(run.id).agentTasks ?? {};
    expect(Object.keys(journals).sort()).toEqual([
      JSON.stringify(["items", "0", "task"]),
      JSON.stringify(["items", "1", "task"]),
    ]);
    const attempts = Object.values(journals).flatMap(
      (journal) => journal.attempts,
    );
    expect(new Set(attempts.map((attempt) => attempt["agentId"])).size).toBe(2);
    expect(
      attempts.every(
        (attempt) =>
          attempt["dispatched"] === true && attempt["stopped"] === true,
      ),
    ).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(2);
  });

  test("a failed agent cleanup pauses for review without retrying or continuing", async () => {
    terminate.mockRejectedValue(new Error("Adapter would not stop"));
    const pipeline = createTaskPipeline();
    updatePipeline(pipeline.id, {
      retryPolicy: { maxRetries: 2, initialDelay: 1, maxDelay: 1 },
      steps: pipeline.steps.map((step) => ({
        ...step,
        continueOnFailure: true,
      })),
    });
    const run = await runPipeline(pipeline.id);
    await waitUntil(() => subscribed);
    state("idle", "thinking");
    output("Completed response");
    state("working", "idle");
    await waitUntil(() => run.status !== "running");
    expect(run.status).toBe("paused");
    expect(run.error?.code).toBe("RUN_CLEANUP_FAILED");
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(run.steps[1]?.status).toBe("pending");
  });

  test("leaves explicitly detached tasks alive after successful submission", async () => {
    let acceptMessage: (value: typeof receipt) => void = () => {};
    send.mockImplementation(
      () =>
        new Promise((resolve) => {
          acceptMessage = resolve;
        }),
    );
    const run = await runPipeline(
      createTaskPipeline({ waitForCompletion: false }).id,
    );
    await waitUntil(() => send.mock.calls.length === 1);
    expect(spawn.mock.calls[0]?.[0].contextRotationBlocker).toBe(
      "pipeline_task",
    );
    expect(releaseRotationBlocker).not.toHaveBeenCalled();
    acceptMessage(receipt);
    await waitUntil(() => run.status !== "running");
    expect(run.status).toBe("completed");
    expect(run.context["step_task_output"]).toMatchObject({
      status: "submitted",
      agentId,
      messageId: receipt.messageId,
    });
    expect(terminate).not.toHaveBeenCalled();
    expect(subscribe).not.toHaveBeenCalled();
    expect(releaseRotationBlocker).toHaveBeenCalledWith(agentId);
  });

  test("cleans up a failed prompt submission even for detached tasks", async () => {
    send.mockRejectedValue(new Error("Prompt delivery failed"));
    const run = await runPipeline(
      createTaskPipeline({ waitForCompletion: false }).id,
    );
    await waitUntil(() => run.status !== "running");
    expect(run.status).toBe("failed");
    expect(terminate).toHaveBeenCalledWith(agentId, false);
    expect(releaseRotationBlocker).not.toHaveBeenCalled();
  });

  test("does not mistake an interrupt followed by idle for completion", async () => {
    const run = await runPipeline(createTaskPipeline().id);
    await waitUntil(() => subscribed);
    state("idle", "thinking");
    emit({ type: "interrupt", agentId, timestamp: new Date(), reason: "user" });
    state("thinking", "idle");
    await waitUntil(() => run.status !== "running");
    expect(run.status).toBe("failed");
    expect(run.error?.message).toContain("interrupted");
    expect(terminate).toHaveBeenCalledWith(agentId, false);
  });
});

test("real ACP outcomes stop pipelines without retrying or destroying reusable sessions", async () => {
  const directory = mkdtempSync(join(tmpdir(), "flywheel-acp-outcomes-"));
  const recordPath = join(directory, "requests.jsonl");
  const agentUrl = new URL("../services/agent.ts", import.meta.url).href;
  const stateUrl = new URL(
    "../services/agent-state-machine.ts",
    import.meta.url,
  ).href;
  const pipelineUrl = new URL(
    "../services/pipeline.service.ts",
    import.meta.url,
  ).href;
  // Real independent stdio peer: no provider credentials or paid requests.
  const adapterSource = String.raw`
    import { createInterface } from "node:readline";
    import { appendFileSync } from "node:fs";
    let active;
    const sessionId = "outcomes-session";
    const send = value => process.stdout.write(JSON.stringify(value) + "\n");
    const result = (id, value) => send({ jsonrpc: "2.0", id, result: value });
    const output = text => send({ jsonrpc: "2.0", method: "session/update", params: {
      sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } }
    } });
    createInterface({ input: process.stdin }).on("line", line => {
      const { id, method, params } = JSON.parse(line);
      const text = params?.prompt?.at(-1)?.text;
      appendFileSync(process.env.ACP_TEST_RECORD, JSON.stringify({ method, text }) + "\n");
      if (method === "initialize") return result(id, { protocolVersion: 1 });
      if (method === "session/new") return result(id, { sessionId, configOptions: [{
        id: "model", name: "Model", category: "model", type: "select", currentValue: "test-model",
        options: [{ value: "test-model", name: "Test model" }]
      }] });
      if (method === "session/prompt") {
        const reason = text.split(":").at(-1);
        active = { id, reason };
        if (reason === "user_cancel" || reason === "cancel_completes") {
          output("waiting for interrupt");
          return;
        }
        const stopReason = ["max_tokens", "max_turn_requests", "refusal", "cancelled"].includes(reason)
          ? reason : "end_turn";
        output(stopReason === "end_turn" ? "completed response" : "partial response");
        active = undefined;
        return result(id, { stopReason });
      }
      if (method === "session/cancel" && active) {
        const request = active;
        active = undefined;
        result(request.id, { stopReason: request.reason === "cancel_completes" ? "end_turn" : "cancelled" });
      }
    });
  `;
  const child = Bun.spawn(
    [
      process.execPath,
      "--smol",
      "--eval",
      `
      import assert from "node:assert/strict";
      import { createAcpDriver, DriverRegistry, setDriverRegistry } from "@flywheel/agent-drivers";
      const agent = await import(${JSON.stringify(agentUrl)});
      const { getAgentState } = await import(${JSON.stringify(stateUrl)});
      const pipeline = await import(${JSON.stringify(pipelineUrl)});
      const workingDirectory = ${JSON.stringify(directory)};
      const recordPath = ${JSON.stringify(recordPath)};
      const registry = new DriverRegistry();
      const driver = await createAcpDriver({
        driverId: "acp-default", agentBinary: process.execPath,
        agentArgs: ["--eval", ${JSON.stringify(adapterSource)}],
        agentEnv: { ACP_TEST_RECORD: recordPath },
        rpcTimeoutMs: 5000, promptTimeoutMs: 5000,
      });
      registry.register({ type: "acp", description: "Real ACP outcome fixture",
        supportedProviders: ["claude"], defaultCapabilities: driver.getCapabilities(),
        factory: async () => driver });
      setDriverRegistry(registry);
      const waitFor = async check => {
        const deadline = Date.now() + 8000;
        while (!(await check())) {
          if (Date.now() >= deadline) throw new Error("ACP outcome scenario timed out");
          await Bun.sleep(2);
        }
      };
      const requests = async () => (await Bun.file(recordPath).text()).trim().split("\\n").map(JSON.parse);
      const spawnConfig = { workingDirectory, driver: "acp", provider: "claude", model: "test-model" };
      const runTask = async reason => {
        const marker = workingDirectory + "/downstream-" + reason;
        const prompt = "pipeline:" + reason;
        const definition = pipeline.createPipeline({
          name: "ACP outcome " + reason,
          trigger: { type: "manual", config: { type: "manual", config: {} } },
          retryPolicy: { maxRetries: 2, initialDelay: 1, maxDelay: 1 },
          steps: [
            { id: "task", name: "ACP task", type: "agent_task", config: { type: "agent_task",
              config: { ...spawnConfig, prompt, timeout: 5000 } } },
            { id: "downstream", name: "Side effect", type: "script", dependsOn: ["task"],
              config: { type: "script", config: { script: 'printf executed > "$ACP_DOWNSTREAM_MARKER"',
                env: { ACP_DOWNSTREAM_MARKER: marker } } } },
          ],
        });
        const run = await pipeline.runPipeline(definition.id);
        if (reason === "user_cancel" || reason === "cancel_completes") {
          await waitFor(async () => (await requests()).some(request => request.text === prompt));
          const taskAgent = (await agent.listAgents({ runtimeAvailable: true })).agents[0]?.agentId;
          assert.ok(taskAgent);
          await driver.interrupt(taskAgent);
        }
        await waitFor(() => run.status !== "running");
        assert.equal((await requests()).filter(request => request.text === prompt).length, 1);
        assert.equal(run.steps[0].result.retryCount, 0);
        if (reason === "end_turn") {
          assert.equal(run.status, "completed");
          assert.equal(await Bun.file(marker).text(), "executed");
        } else {
          assert.equal(run.status, "failed", reason);
          assert.equal(run.error.code, "AGENT_TASK_INTERRUPTED");
          assert.equal(run.steps[1].result, undefined);
          assert.equal(await Bun.file(marker).exists(), false);
        }
      };
      try {
        for (const reason of ["max_tokens", "max_turn_requests", "refusal", "cancelled"]) {
          const { agentId } = await agent.spawnAgent(spawnConfig);
          let historyLength = getAgentState(agentId).history.length;
          await agent.sendMessage(agentId, "user", "direct:" + reason);
          await waitFor(() => getAgentState(agentId).history.length >= historyLength + 2 &&
            getAgentState(agentId).currentState === "ready");
          assert.equal((await driver.getOutput(agentId)).at(-1).metadata.acpStopReason, reason);
          historyLength = getAgentState(agentId).history.length;
          await agent.sendMessage(agentId, "user", "explicit follow-up");
          await waitFor(() => getAgentState(agentId).history.length >= historyLength + 2 &&
            getAgentState(agentId).currentState === "ready");
          assert.equal((await driver.getOutput(agentId)).at(-1).content, "completed response");
          await agent.terminateAgent(agentId, false);
          await runTask(reason);
        }
        await runTask("user_cancel");
        await runTask("cancel_completes");
        await runTask("end_turn");
        console.log("acp-outcomes-ok");
      } finally {
        await pipeline.clearAll();
        for (const entry of (await agent.listAgents({ runtimeAvailable: true })).agents)
          await agent.terminateAgent(entry.agentId, false);
        agent._clearAgentsForTest();
      }
    `,
    ],
    {
      cwd: fileURLToPath(new URL("../../../../", import.meta.url)),
      env: {
        ...process.env,
        NODE_ENV: "test",
        DB_FILE_NAME: ":memory:",
        LOG_LEVEL: "silent",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const timer = setTimeout(() => child.kill("SIGKILL"), 25_000);
  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(stderr).toBe("");
    expect(exitCode).toBe(0);
    expect(stdout).toBe("acp-outcomes-ok\n");
  } finally {
    clearTimeout(timer);
  }
}, 30_000);

describe("Pipeline Routes", () => {
  describe("GET /pipelines", () => {
    test("returns empty list initially", async () => {
      const res = await app.request("/pipelines");

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(0);
      expect(body.total).toBe(0);
    });

    test("returns pipelines", async () => {
      createPipeline(createTestPipelineInput());
      createPipeline({
        ...createTestPipelineInput(),
        name: "Another Pipeline",
      });

      const res = await app.request("/pipelines");

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(2);
      expect(body.total).toBe(2);
    });

    test("filters by tags", async () => {
      createPipeline({ ...createTestPipelineInput(), tags: ["api"] });
      createPipeline({ ...createTestPipelineInput(), tags: ["ui"] });

      const res = await app.request("/pipelines?tags=api");

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].tags).toContain("api");
    });

    test("filters by enabled status", async () => {
      const p1 = createPipeline(createTestPipelineInput());
      const p2 = createPipeline(createTestPipelineInput());
      updatePipeline(p2.id, { enabled: false });

      const res = await app.request("/pipelines?enabled=true");

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].id).toBe(p1.id);
    });

    test("searches by name", async () => {
      createPipeline({ ...createTestPipelineInput(), name: "Build Pipeline" });
      createPipeline({ ...createTestPipelineInput(), name: "Deploy Pipeline" });

      const res = await app.request("/pipelines?search=Build");

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].name).toBe("Build Pipeline");
    });
  });

  describe("POST /pipelines", () => {
    test("creates a new pipeline", async () => {
      const input = createTestPipelineInput();

      const res = await app.request("/pipelines", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.data.name).toBe("Test Pipeline");
      expect(body.data.steps).toHaveLength(2);
    });

    test("validates request body", async () => {
      const res = await app.request("/pipelines", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "" }), // Invalid: empty name
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error.code).toBe("VALIDATION_FAILED");
    });

    test("rejects unsafe transform expressions", async () => {
      const input: CreatePipelineInput = {
        name: "Unsafe Transform Pipeline",
        trigger: {
          type: "manual",
          config: { type: "manual", config: {} },
          enabled: true,
        },
        steps: [
          {
            id: "transform",
            name: "Transform",
            type: "transform",
            config: {
              type: "transform",
              config: {
                operations: [
                  {
                    op: "map",
                    source: "items",
                    expression: "$item.constructor.constructor('return 1')()",
                    target: "values",
                  },
                ],
                outputVariable: "out",
              },
            },
          },
        ],
      };

      const res = await app.request("/pipelines", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error.code).toBe("VALIDATION_FAILED");
    });
  });

  describe("GET /pipelines/:id", () => {
    test("returns pipeline by id", async () => {
      const pipeline = createPipeline(createTestPipelineInput());

      const res = await app.request(`/pipelines/${pipeline.id}`);

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.id).toBe(pipeline.id);
    });

    test("returns 404 for unknown id", async () => {
      const res = await app.request("/pipelines/pipe_unknown");

      expect(res.status).toBe(404);
    });
  });

  describe("PUT /pipelines/:id", () => {
    test("updates pipeline", async () => {
      const pipeline = createPipeline(createTestPipelineInput());

      const res = await app.request(`/pipelines/${pipeline.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Updated Pipeline",
          enabled: false,
        }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.name).toBe("Updated Pipeline");
      expect(body.data.enabled).toBe(false);
      expect(body.data.version).toBe(2);
    });

    test("returns 404 for unknown id", async () => {
      const res = await app.request("/pipelines/pipe_unknown", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Updated" }),
      });

      expect(res.status).toBe(404);
    });
  });

  describe("DELETE /pipelines/:id", () => {
    test("preserves a running script and its cancellation receipt until cleanup settles", async () => {
      const directory = mkdtempSync(join(tmpdir(), "pipeline-delete-running-"));
      const pidPath = join(directory, "child.pid");
      const pipeline = createPipeline(
        executionPipeline([
          {
            id: "work",
            name: "Owned script",
            type: "script",
            config: {
              type: "script",
              config: {
                script:
                  'printf "%s" "$$" > "$CHILD_PID_PATH"\nwhile :; do sleep 0.01; done',
                env: { CHILD_PID_PATH: pidPath },
                timeout: 30_000,
              },
            },
          },
        ]),
      );
      const run = await runPipeline(pipeline.id);
      await waitForPipeline(() => existsSync(pidPath));
      const pid = Number(readFileSync(pidPath, "utf8"));
      const denied = await app.request(`/pipelines/${pipeline.id}`, {
        method: "DELETE",
      });
      expect(denied.status).toBe(409);
      const body = await denied.json();
      expect(body.error.code).toBe("PIPELINE_IN_USE");
      expect(body.error.message).toContain(run.id);
      expect(getRun(run.id)?.status).toBe("running");
      expect(() => process.kill(pid, 0)).not.toThrow();
      expect(cancelRun(run.id)?.status).toBe("cancelled");
      await waitForPipeline(
        () => storedTaskState(run.id).executionSettled === true,
      );
      expect(() => process.kill(pid, 0)).toThrow();
      const deleted = await app.request(`/pipelines/${pipeline.id}`, {
        method: "DELETE",
      });
      expect(deleted.status).toBe(200);
      expect(getRun(run.id)).toBeUndefined();
      expect(getPipeline(pipeline.id)).toBeUndefined();
    });

    test("retains paused work even after its current executor has settled", async () => {
      const pipeline = createPipeline(
        executionPipeline([
          {
            id: "wait",
            name: "Recoverable wait",
            type: "wait",
            config: {
              type: "wait",
              config: { mode: "duration", duration: 30_000, timeout: 30_000 },
            },
          },
        ]),
      );
      const run = await runPipeline(pipeline.id);
      expect(pauseRun(run.id)?.status).toBe("paused");
      await waitForPipeline(
        () => storedTaskState(run.id).executionSettled === true,
      );
      const denied = await app.request(`/pipelines/${pipeline.id}`, {
        method: "DELETE",
      });
      expect(denied.status).toBe(409);
      expect(getRun(run.id)?.status).toBe("paused");
      expect(cancelRun(run.id)?.status).toBe("cancelled");
      expect(
        (await app.request(`/pipelines/${pipeline.id}`, { method: "DELETE" }))
          .status,
      ).toBe(200);
    });

    test("reads foreign ownership and cleanup state from storage rather than a completed cached run", async () => {
      const pipeline = createPipeline(executionPipeline([markerStep("done")]));
      const run = await runPipeline(pipeline.id);
      await waitForPipeline(
        () => storedTaskState(run.id).executionSettled === true,
      );
      expect(run.status).toBe("completed");
      const original = sqlite
        .query(
          "SELECT execution_state FROM pipeline_run_snapshots WHERE run_id = ?",
        )
        .get(run.id) as { execution_state: string };
      const state = JSON.parse(original.execution_state);
      sqlite
        .query("UPDATE pipeline_runs SET status = 'running' WHERE id = ?")
        .run(run.id);
      sqlite
        .query(
          "UPDATE pipeline_run_snapshots SET execution_state = ? WHERE run_id = ?",
        )
        .run(
          JSON.stringify({
            ...state,
            executionSettled: false,
            owner: {
              id: "foreign-executor",
              hostname: "remote-gateway",
              pid: 42,
            },
          }),
          run.id,
        );
      try {
        const denied = await app.request(`/pipelines/${pipeline.id}`, {
          method: "DELETE",
        });
        expect(denied.status).toBe(409);
        expect((await denied.json()).error.code).toBe("PIPELINE_IN_USE");
        expect(
          sqlite
            .query("SELECT status FROM pipeline_runs WHERE id = ?")
            .get(run.id),
        ).toEqual({ status: "running" });
        expect(storedTaskState(run.id).executionSettled).toBe(false);
      } finally {
        sqlite
          .query("UPDATE pipeline_runs SET status = 'completed' WHERE id = ?")
          .run(run.id);
        sqlite
          .query(
            "UPDATE pipeline_run_snapshots SET execution_state = ? WHERE run_id = ?",
          )
          .run(original.execution_state, run.id);
      }
    });

    test("requires verified cleanup even when a run already has a terminal status", async () => {
      const pipeline = createPipeline(executionPipeline([markerStep("done")]));
      const run = await runPipeline(pipeline.id);
      await waitForPipeline(
        () => storedTaskState(run.id).executionSettled === true,
      );
      const original = sqlite
        .query(
          "SELECT execution_state FROM pipeline_run_snapshots WHERE run_id = ?",
        )
        .get(run.id) as { execution_state: string };
      const state = JSON.parse(original.execution_state);
      try {
        for (const damaged of [
          JSON.stringify({ ...state, executionSettled: false }),
          JSON.stringify({
            ...state,
            cleanupError: "Owned child cleanup is uncertain",
          }),
          "invalid execution receipt",
        ]) {
          sqlite
            .query(
              "UPDATE pipeline_run_snapshots SET execution_state = ? WHERE run_id = ?",
            )
            .run(damaged, run.id);
          const denied = await app.request(`/pipelines/${pipeline.id}`, {
            method: "DELETE",
          });
          expect(denied.status).toBe(409);
          expect((await denied.json()).error.code).toBe("PIPELINE_IN_USE");
          expect(
            sqlite
              .query("SELECT id FROM pipeline_runs WHERE id = ?")
              .get(run.id),
          ).toEqual({ id: run.id });
        }
      } finally {
        sqlite
          .query(
            "UPDATE pipeline_run_snapshots SET execution_state = ? WHERE run_id = ?",
          )
          .run(original.execution_state, run.id);
      }
    });

    test("keeps completed child receipts while their parent still needs cancellation or recovery", async () => {
      const child = createPipeline(
        executionPipeline([markerStep("child_done")]),
      );
      const parent = createPipeline(
        executionPipeline([
          {
            id: "child",
            name: "Child",
            type: "sub_pipeline",
            config: {
              type: "sub_pipeline",
              config: {
                pipelineId: child.id,
                inputs: {},
                outputVariable: "child_result",
              },
            },
          },
          {
            id: "gate",
            name: "Parent gate",
            type: "approval",
            config: {
              type: "approval",
              config: {
                approvers: ["operator"],
                message: "Review child work",
              },
            },
          },
        ]),
      );
      const run = await runPipeline(parent.id);
      await waitForPipeline(() => run.steps[1]?.approvals !== undefined);
      const childId = (run.context["child_result"] as { runId: string }).runId;
      expect(getRun(childId)?.status).toBe("completed");
      const denied = await app.request(`/pipelines/${child.id}`, {
        method: "DELETE",
      });
      expect(denied.status).toBe(409);
      expect((await denied.json()).error.message).toContain(run.id);
      expect(getRun(childId)?.context["child_done"]).toBe(true);
      expect(cancelRun(run.id)?.status).toBe("cancelled");
      await waitForPipeline(
        () => storedTaskState(run.id).executionSettled === true,
      );
      expect(
        (await app.request(`/pipelines/${child.id}`, { method: "DELETE" }))
          .status,
      ).toBe(200);
      expect(getRun(run.id)?.status).toBe("cancelled");
    });

    test("a database deletion failure leaves the definition available for a later successful delete", async () => {
      const pipeline = createPipeline(
        executionPipeline([markerStep("unused")]),
      );
      sqlite.exec(`CREATE TEMP TRIGGER reject_pipeline_delete BEFORE DELETE ON pipelines
        WHEN OLD.id = '${pipeline.id}' BEGIN SELECT RAISE(ABORT, 'delete unavailable'); END`);
      try {
        expect(
          (await app.request(`/pipelines/${pipeline.id}`, { method: "DELETE" }))
            .status,
        ).toBe(500);
        expect(
          sqlite
            .query("SELECT id FROM pipelines WHERE id = ?")
            .get(pipeline.id),
        ).toEqual({ id: pipeline.id });
      } finally {
        sqlite.exec("DROP TRIGGER reject_pipeline_delete");
      }
      // Do not refresh the cache between attempts: a failed transaction must
      // leave the definition available to the ordinary delete path.
      expect(
        (await app.request(`/pipelines/${pipeline.id}`, { method: "DELETE" }))
          .status,
      ).toBe(200);
    });

    test("deletes pipeline", async () => {
      const pipeline = createPipeline(createTestPipelineInput());

      const res = await app.request(`/pipelines/${pipeline.id}`, {
        method: "DELETE",
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.deleted).toBe(true);

      // Verify deleted
      expect(getPipeline(pipeline.id)).toBeUndefined();
    });

    test("returns 404 for unknown id", async () => {
      const res = await app.request("/pipelines/pipe_unknown", {
        method: "DELETE",
      });

      expect(res.status).toBe(404);
    });
  });

  describe("POST /pipelines/:id/run", () => {
    test("starts a pipeline run", async () => {
      const pipeline = createPipeline(createTestPipelineInput());

      const res = await app.request(
        `/pipelines/${pipeline.id}/run?user_id=user_123`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ params: { env: "test" } }),
        },
      );

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.data.pipelineId).toBe(pipeline.id);
      expect(body.data.status).toBe("running");
      expect(body.data.triggeredBy.type).toBe("user");
    });

    test("returns 400 for invalid JSON body", async () => {
      const pipeline = createPipeline(createTestPipelineInput());

      const res = await app.request(`/pipelines/${pipeline.id}/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{invalid-json",
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error.code).toBe("INVALID_REQUEST");
    });

    test("returns 404 for unknown pipeline", async () => {
      const res = await app.request("/pipelines/pipe_unknown/run", {
        method: "POST",
      });

      expect(res.status).toBe(404);
    });

    test("returns 400 for disabled pipeline", async () => {
      const pipeline = createPipeline(createTestPipelineInput());
      updatePipeline(pipeline.id, { enabled: false });

      const res = await app.request(`/pipelines/${pipeline.id}/run`, {
        method: "POST",
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error.code).toBe("PIPELINE_DISABLED");
    });
  });

  describe("POST /pipelines/:id/pause", () => {
    test("pauses a running pipeline", async () => {
      const pipeline = createPipeline(createTestPipelineInput());
      const run = await runPipeline(pipeline.id);

      const res = await app.request(
        `/pipelines/${pipeline.id}/pause?run_id=${run.id}`,
        {
          method: "POST",
        },
      );

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.status).toBe("paused");
    });

    test("requires run_id parameter", async () => {
      const pipeline = createPipeline(createTestPipelineInput());

      const res = await app.request(`/pipelines/${pipeline.id}/pause`, {
        method: "POST",
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error.code).toBe("INVALID_REQUEST");
    });
  });

  describe("POST /pipelines/:id/cancel", () => {
    test("cancels a running pipeline", async () => {
      const pipeline = createPipeline(createTestPipelineInput());
      const run = await runPipeline(pipeline.id);

      const res = await app.request(
        `/pipelines/${pipeline.id}/cancel?run_id=${run.id}`,
        {
          method: "POST",
        },
      );

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.status).toBe("cancelled");
    });
  });

  describe("GET /pipelines/:id/runs", () => {
    test("returns run history", async () => {
      const pipeline = createPipeline(createTestPipelineInput());
      await runPipeline(pipeline.id);
      await runPipeline(pipeline.id);

      const res = await app.request(`/pipelines/${pipeline.id}/runs`);

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(2);
    });

    test("filters by status", async () => {
      const pipeline = createPipeline(createTestPipelineInput());
      const run1 = await runPipeline(pipeline.id);
      await runPipeline(pipeline.id);

      cancelRun(run1.id);

      const res = await app.request(
        `/pipelines/${pipeline.id}/runs?status=cancelled`,
      );

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].status).toBe("cancelled");
    });

    test("returns 404 for unknown pipeline", async () => {
      const res = await app.request("/pipelines/pipe_unknown/runs");

      expect(res.status).toBe(404);
    });
  });

  describe("GET /pipelines/:id/runs/:runId", () => {
    test("returns run details with steps", async () => {
      const pipeline = createPipeline(createTestPipelineInput());
      const run = await runPipeline(pipeline.id);

      const res = await app.request(`/pipelines/${pipeline.id}/runs/${run.id}`);

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.id).toBe(run.id);
      expect(body.data.steps).toBeDefined();
      expect(body.data.steps).toHaveLength(2);
    });

    test("returns 404 for unknown run", async () => {
      const pipeline = createPipeline(createTestPipelineInput());

      const res = await app.request(
        `/pipelines/${pipeline.id}/runs/run_unknown`,
      );

      expect(res.status).toBe(404);
    });
  });

  describe("POST /pipelines/:id/runs/:runId/approve", () => {
    test("a failed vote write can be retried without releasing the gate", async () => {
      const pipeline = createPipeline(
        executionPipeline([
          {
            id: "gate",
            name: "Approval",
            type: "approval",
            config: {
              type: "approval",
              config: { approvers: ["alice"], message: "Ready?" },
            },
          },
          markerStep("released"),
        ]),
      );
      const run = await runPipeline(pipeline.id);
      const url = `/pipelines/${pipeline.id}/runs/${run.id}/approve?step_id=gate&user_id=alice`;
      const post = () =>
        app.request(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ decision: "approved" }),
        });
      sqlite.exec(
        `CREATE TRIGGER reject_approval_vote BEFORE UPDATE OF votes ON pipeline_approval_gates BEGIN SELECT RAISE(ABORT, 'vote write failed'); END`,
      );
      try {
        expect((await post()).status).toBe(500);
        expect(run.steps[0]?.approvals).toEqual([]);
        expect(run.context["released"]).toBeUndefined();
      } finally {
        sqlite.exec("DROP TRIGGER reject_approval_vote");
      }
      expect((await post()).status).toBe(200);
      await waitForPipeline(() => run.status === "completed");
      expect(run.context["released"]).toBe(true);
    });

    test("rejects unauthorized and duplicate votes without completing the gate", async () => {
      const pipeline = createPipeline(
        executionPipeline([
          {
            id: "gate",
            name: "Approval gate",
            type: "approval",
            config: {
              type: "approval",
              config: {
                approvers: ["alice", "bob"],
                minApprovals: 2,
                message: "Deploy?",
              },
            },
          },
        ]),
      );
      const run = await runPipeline(pipeline.id);
      const request = (userId: string) =>
        app.request(
          `/pipelines/${pipeline.id}/runs/${run.id}/approve?step_id=gate&user_id=${userId}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ decision: "approved" }),
          },
        );
      expect((await request("mallory")).status).toBe(403);
      expect((await request("alice")).status).toBe(200);
      expect((await request("alice")).status).toBe(409);
      expect(getRun(run.id)?.status).toBe("running");
      expect(getRun(run.id)?.steps[0]?.approvals).toHaveLength(1);
      cancelRun(run.id);
    });

    test("rejects an impossible approval quorum when creating a pipeline", async () => {
      const input = executionPipeline([
        {
          id: "gate",
          name: "Approval gate",
          type: "approval",
          config: {
            type: "approval",
            config: {
              approvers: ["alice", "alice"],
              minApprovals: 2,
              message: "Deploy?",
            },
          },
        },
      ]);
      const response = await app.request("/pipelines", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });
      expect(response.status).toBe(400);
      expect((await response.json()).error.code).toBe("VALIDATION_FAILED");
    });

    test("requires step_id parameter", async () => {
      const pipeline = createPipeline(createTestPipelineInput());
      const run = await runPipeline(pipeline.id);

      const res = await app.request(
        `/pipelines/${pipeline.id}/runs/${run.id}/approve?user_id=user_123`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ decision: "approved" }),
        },
      );

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error.message).toContain("step_id");
    });

    test("requires user_id parameter", async () => {
      const pipeline = createPipeline(createTestPipelineInput());
      const run = await runPipeline(pipeline.id);

      const res = await app.request(
        `/pipelines/${pipeline.id}/runs/${run.id}/approve?step_id=step1`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ decision: "approved" }),
        },
      );

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error.message).toContain("user_id");
    });

    test("validates decision", async () => {
      const pipeline = createPipeline(createTestPipelineInput());
      const run = await runPipeline(pipeline.id);

      const res = await app.request(
        `/pipelines/${pipeline.id}/runs/${run.id}/approve?step_id=step1&user_id=user_123`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ decision: "invalid" }),
        },
      );

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error.code).toBe("VALIDATION_FAILED");
    });
  });
});

// ============================================================================
// Step Execution Tests
// ============================================================================

describe("Step Execution", () => {
  test("sequential steps run in order", async () => {
    const input: CreatePipelineInput = {
      name: "Sequential",
      trigger: { type: "manual", config: { type: "manual", config: {} } },
      steps: [
        {
          id: "step1",
          name: "Step 1",
          type: "script",
          config: { type: "script", config: { script: "echo '1'" } },
        },
        {
          id: "step2",
          name: "Step 2",
          type: "script",
          config: { type: "script", config: { script: "echo '2'" } },
          dependsOn: ["step1"],
        },
        {
          id: "step3",
          name: "Step 3",
          type: "script",
          config: { type: "script", config: { script: "echo '3'" } },
          dependsOn: ["step2"],
        },
      ],
    };

    const pipeline = createPipeline(input);
    const run = await runPipeline(pipeline.id);

    expect(run.status).toBe("running");
    expect(pipeline.steps[0]?.dependsOn).toBeUndefined();
    expect(pipeline.steps[1]?.dependsOn).toEqual(["step1"]);
    expect(pipeline.steps[2]?.dependsOn).toEqual(["step2"]);
  });

  test("pipeline with context defaults", async () => {
    const input: CreatePipelineInput = {
      name: "Context Pipeline",
      trigger: { type: "manual", config: { type: "manual", config: {} } },
      steps: [
        {
          id: "step1",
          name: "Step 1",
          type: "script",
          config: {
            type: "script",
            config: { script: "echo ${PIPELINE_MESSAGE}" },
          },
        },
      ],
      contextDefaults: { message: "Hello from context" },
    };

    const pipeline = createPipeline(input);
    expect(pipeline.contextDefaults?.["message"]).toBe("Hello from context");

    const run = await runPipeline(pipeline.id, {
      params: { extra: "value" },
    });

    expect(run.context["message"]).toBe("Hello from context");
    expect(run.context["extra"]).toBe("value");
  });

  test("pipeline with retry policy", async () => {
    const input: CreatePipelineInput = {
      name: "Retry Pipeline",
      trigger: { type: "manual", config: { type: "manual", config: {} } },
      steps: [
        {
          id: "step1",
          name: "Step 1",
          type: "script",
          config: { type: "script", config: { script: "exit 0" } },
          retryPolicy: {
            maxRetries: 3,
            initialDelay: 100,
            maxDelay: 1000,
            multiplier: 2,
          },
        },
      ],
      retryPolicy: {
        maxRetries: 2,
        initialDelay: 50,
        maxDelay: 500,
      },
    };

    const pipeline = createPipeline(input);
    expect(pipeline.retryPolicy?.maxRetries).toBe(2);
    expect(pipeline.steps[0]?.retryPolicy?.maxRetries).toBe(3);
  });

  test("conditional step with condition", async () => {
    const input: CreatePipelineInput = {
      name: "Conditional",
      trigger: { type: "manual", config: { type: "manual", config: {} } },
      steps: [
        {
          id: "optional",
          name: "Optional Step",
          type: "script",
          config: { type: "script", config: { script: "echo 'Optional'" } },
          condition: "${context.runOptional} == true",
        },
      ],
    };

    const pipeline = createPipeline(input);
    expect(pipeline.steps[0]?.condition).toBe("${context.runOptional} == true");
  });

  test("step with continueOnFailure", async () => {
    const input: CreatePipelineInput = {
      name: "Continue Pipeline",
      trigger: { type: "manual", config: { type: "manual", config: {} } },
      steps: [
        {
          id: "step1",
          name: "May Fail",
          type: "script",
          config: { type: "script", config: { script: "exit 1" } },
          continueOnFailure: true,
        },
        {
          id: "step2",
          name: "Always Run",
          type: "script",
          config: { type: "script", config: { script: "echo 'Done'" } },
        },
      ],
    };

    const pipeline = createPipeline(input);
    expect(pipeline.steps[0]?.continueOnFailure).toBe(true);
  });
});

// ============================================================================
// Trigger Tests
// ============================================================================

describe("Pipeline Triggers", () => {
  test("schedule trigger", () => {
    const input: CreatePipelineInput = {
      name: "Scheduled",
      trigger: {
        type: "schedule",
        config: {
          type: "schedule",
          config: {
            cron: "0 0 * * *",
            timezone: "America/New_York",
          },
        },
      },
      steps: [
        {
          id: "step1",
          name: "Step",
          type: "script",
          config: { type: "script", config: { script: "echo 'Scheduled'" } },
        },
      ],
    };

    const pipeline = createPipeline(input);
    expect(pipeline.trigger.type).toBe("schedule");
    const config = pipeline.trigger.config as {
      type: "schedule";
      config: { cron: string };
    };
    expect(config.config.cron).toBe("0 0 * * *");
  });

  test("webhook trigger", () => {
    const webhookSecret =
      process.env["TEST_WEBHOOK_SECRET"] ?? crypto.randomUUID();
    const input: CreatePipelineInput = {
      name: "Webhook",
      trigger: {
        type: "webhook",
        config: {
          type: "webhook",
          config: {
            secret: webhookSecret,
            expectedHeaders: { "X-Custom-Header": "value" },
          },
        },
      },
      steps: [
        {
          id: "step1",
          name: "Step",
          type: "script",
          config: { type: "script", config: { script: "echo 'Webhook'" } },
        },
      ],
    };

    const pipeline = createPipeline(input);
    expect(pipeline.trigger.type).toBe("webhook");
  });

  test("bead_event trigger", () => {
    const input: CreatePipelineInput = {
      name: "Bead Event",
      trigger: {
        type: "bead_event",
        config: {
          type: "bead_event",
          config: {
            events: ["created", "closed"],
            beadType: ["bug", "feature"],
            beadPriority: [0, 1],
          },
        },
      },
      steps: [
        {
          id: "step1",
          name: "Step",
          type: "script",
          config: { type: "script", config: { script: "echo 'Bead event'" } },
        },
      ],
    };

    const pipeline = createPipeline(input);
    expect(pipeline.trigger.type).toBe("bead_event");
    const config = pipeline.trigger.config as {
      type: "bead_event";
      config: { events: string[] };
    };
    expect(config.config.events).toContain("created");
  });

  test("rehydrates pipelines, runs, and step results from SQLite after cache eviction", async () => {
    const pipeline = createPipeline(createTestPipelineInput());
    const run = await runPipeline(pipeline.id, {
      params: { persistCheck: "yes" },
    });

    // Evict in-memory caches without deleting SQLite rows
    _evictPipelineCacheForTesting();

    const rehydratedPipeline = getPipeline(pipeline.id);
    expect(rehydratedPipeline).toBeDefined();
    expect(rehydratedPipeline!.name).toBe("Test Pipeline");
    expect(rehydratedPipeline!.steps).toHaveLength(2);

    const rehydratedRun = getRun(run.id);
    expect(rehydratedRun).toBeDefined();
    expect(rehydratedRun!.pipelineId).toBe(pipeline.id);
    expect(rehydratedRun!.context["persistCheck"]).toBe("yes");
    expect(rehydratedRun!.steps.map((s) => s.id)).toEqual(["step1", "step2"]);
  });
});

describe("Durable sub-pipeline recovery", () => {
  function approvalStep(): CreatePipelineInput["steps"][number] {
    return {
      id: "gate",
      name: "Approve",
      type: "approval",
      config: {
        type: "approval",
        config: {
          approvers: ["alice", "bob"],
          minApprovals: 2,
          message: "Continue?",
        },
      },
    };
  }

  function recoverableLoop(
    config: Partial<LoopConfig>,
  ): CreatePipelineInput["steps"][number] {
    return {
      id: "loop",
      name: "Child loop",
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
          steps: ["child"],
          ...config,
        },
      },
    };
  }

  function childIds(pipelineId: string): string[] {
    return (
      sqlite
        .query(
          "SELECT id FROM pipeline_runs WHERE pipeline_id = ? ORDER BY started_at",
        )
        .all(pipelineId) as Array<{ id: string }>
    ).map((row) => row.id);
  }

  interface ChildReceipt {
    parentRunId: string;
    childRunId: string;
    invocationKey: string;
    inputs: Record<string, unknown>;
    deadline: number;
  }

  function snapshot(runId: string): {
    executionSettled?: boolean;
    subPipelines: Record<string, ChildReceipt>;
    parentInvocation: ChildReceipt;
    detachedSubPipelines?: string[];
  } {
    const row = sqlite
      .query(
        "SELECT execution_state FROM pipeline_run_snapshots WHERE run_id = ?",
      )
      .get(runId) as { execution_state: string };
    return JSON.parse(row.execution_state);
  }

  function childStep(
    pipelineId: string,
    timeout = 30_000,
  ): CreatePipelineInput["steps"][number] {
    return {
      id: "child",
      name: "Durable child",
      type: "sub_pipeline",
      config: {
        type: "sub_pipeline",
        config: {
          pipelineId,
          inputs: { value: "${context.item}" },
          outputVariable: "child_result",
          timeout,
        },
      },
    };
  }

  function gateChild(markerPath?: string) {
    return createPipeline({
      ...executionPipeline([
        ...(markerPath
          ? [
              {
                id: "write",
                name: "Write once",
                type: "script" as const,
                config: {
                  type: "script" as const,
                  config: {
                    script: 'printf "%s|" "$PIPELINE_VALUE" >> "$MARKER_PATH"',
                    env: { MARKER_PATH: markerPath },
                  },
                },
              },
            ]
          : []),
        approvalStep(),
        markerStep("child_finished"),
      ]),
      contextDefaults: { workspaceId: "original-workspace" },
    });
  }

  function approve(runId: string): void {
    for (const userId of ["alice", "bob"])
      expect(
        submitApproval(runId, "gate", {
          userId,
          decision: "approved",
          timestamp: new Date(),
        }),
      ).toBe(true);
  }

  async function pauseParent(runId: string): Promise<void> {
    expect(pauseRun(runId)?.status).toBe("paused");
    await waitForPipeline(() => snapshot(runId)["executionSettled"] === true);
  }

  test("child admission rolls back both snapshots before any child work when the parent receipt cannot commit", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pipeline-child-admission-"));
    const markerPath = join(directory, "work.txt");
    const child = gateChild(markerPath);
    const parent = createPipeline(executionPipeline([childStep(child.id)]));
    sqlite.exec(`CREATE TEMP TRIGGER reject_sub_pipeline_admission BEFORE UPDATE ON pipeline_run_snapshots
      WHEN (SELECT pipeline_id FROM pipeline_runs WHERE id = NEW.run_id) = '${parent.id}'
        AND json_extract(NEW.execution_state, '$.subPipelines') IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'parent receipt unavailable'); END`);
    try {
      const run = await runPipeline(parent.id);
      await waitForPipeline(
        () => snapshot(run.id)["executionSettled"] === true,
      );
      expect(run.status).toBe("failed");
      expect(run.error?.message).toContain("parent receipt unavailable");
      expect(childIds(child.id)).toEqual([]);
      expect(existsSync(markerPath)).toBe(false);
      expect(snapshot(run.id)["subPipelines"]).toBeUndefined();
      expect(
        sqlite
          .query(
            "SELECT json_extract(value_json, '$.admittedRuns') AS count FROM gateway_kv_store WHERE namespace = 'pipeline_run_admission' AND key = ?",
          )
          .get(run.id),
      ).toEqual({ count: 1 });
    } finally {
      sqlite.exec("DROP TRIGGER reject_sub_pipeline_admission");
    }
  });

  test("pause and cache reload resume the original child and version without repeating completed work", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pipeline-child-resume-"));
    const markerPath = join(directory, "work.txt");
    const child = gateChild(markerPath);
    const parent = createPipeline(
      executionPipeline([childStep(child.id), markerStep("parent_finished")]),
    );
    const run = await runPipeline(parent.id, { params: { item: "first" } });
    await waitForPipeline(
      () =>
        childIds(child.id).length === 1 &&
        getRun(childIds(child.id)[0]!)?.steps.find((step) => step.id === "gate")
          ?.approvals !== undefined,
    );
    const childId = childIds(child.id)[0]!;
    const receipt = snapshot(run.id)["subPipelines"]['["child"]']!;
    expect(snapshot(childId)["parentInvocation"]).toEqual(receipt);
    await pauseParent(run.id);
    expect(getRun(childId)?.status).toBe("paused");
    updatePipeline(child.id, {
      steps: [markerStep("replacement")],
      enabled: false,
    });
    _evictPipelineCacheForTesting();
    const resumed = (await resumeRun(run.id))!;
    await waitForPipeline(
      () =>
        getRun(childId)?.steps.find((step) => step.id === "gate")?.status ===
        "running",
    );
    approve(childId);
    await waitForPipeline(() => resumed.status !== "running");
    expect(resumed.status).toBe("completed");
    expect(resumed.context["parent_finished"]).toBe(true);
    expect(resumed.context["child_result"]).toMatchObject({
      runId: childId,
      status: "completed",
      context: { child_finished: true, workspaceId: "original-workspace" },
    });
    expect(getRun(childId)?.pipelineVersion).toBe(1);
    expect(getRun(childId)?.context["replacement"]).toBeUndefined();
    expect(readFileSync(markerPath, "utf8")).toBe("first|");
    expect(childIds(child.id)).toEqual([childId]);
    expect(snapshot(run.id)["subPipelines"]['["child"]']).toEqual(receipt);
    expect(
      sqlite
        .query(
          "SELECT json_extract(value_json, '$.admittedRuns') AS count FROM gateway_kv_store WHERE namespace = 'pipeline_run_admission' AND key = ?",
        )
        .get(run.id),
    ).toEqual({ count: 2 });
  });

  test("a completed child is consumed after interruption before the parent records its result", async () => {
    const child = createPipeline(executionPipeline([markerStep("done")]));
    const parent = createPipeline(executionPipeline([childStep(child.id)]));
    const run = await runPipeline(parent.id);
    await waitForPipeline(
      () =>
        childIds(child.id).length === 1 &&
        getRun(childIds(child.id)[0]!)?.status === "completed",
    );
    const childId = childIds(child.id)[0]!;
    expect(run.steps[0]?.status).toBe("running");
    await pauseParent(run.id);
    _evictPipelineCacheForTesting();
    const resumed = (await resumeRun(run.id))!;
    await waitForPipeline(() => resumed.status === "completed");
    expect(resumed.context["child_result"]).toMatchObject({
      runId: childId,
      context: { done: true },
    });
    expect(childIds(child.id)).toEqual([childId]);
  });

  for (const legacyReceipt of [false, true])
    test(`resuming an expired parent step cannot continue past its admitted child (legacy=${legacyReceipt})`, async () => {
      const directory = mkdtempSync(join(tmpdir(), "pipeline-expired-parent-"));
      const marker = join(directory, "effect");
      const child = gateChild(marker);
      const parent = createPipeline(
        executionPipeline([
          { ...childStep(child.id), timeout: 30_000, continueOnFailure: true },
          markerStep("after_expired_step"),
        ]),
      );
      const run = await runPipeline(parent.id, { params: { item: "first" } });
      await waitForPipeline(() => {
        const id = childIds(child.id)[0];
        return (
          id !== undefined &&
          Boolean(
            getRun(id)?.steps.find((step) => step.id === "gate")
              ?.approvalGateId,
          )
        );
      });
      const childId = childIds(child.id)[0]!;
      const deadline = snapshot(run.id)["subPipelines"]['["child"]']!.deadline;
      await pauseParent(run.id);
      if (legacyReceipt) {
        const parentState = snapshot(run.id);
        const childState = snapshot(childId);
        Reflect.deleteProperty(
          parentState.subPipelines['["child"]']!,
          "deadlineFromStep",
        );
        Reflect.deleteProperty(childState.parentInvocation, "deadlineFromStep");
        const save = sqlite.query(
          "UPDATE pipeline_run_snapshots SET execution_state = ? WHERE run_id = ?",
        );
        sqlite.transaction(() => {
          save.run(JSON.stringify(parentState), run.id);
          save.run(JSON.stringify(childState), childId);
        })();
      }
      _evictPipelineCacheForTesting();
      const realNow = Date.now.bind(Date);
      const offset = deadline - realNow() + 10;
      const clock = spyOn(Date, "now").mockImplementation(
        () => realNow() + offset,
      );
      try {
        const resumed = (await resumeRun(run.id))!;
        await waitForPipeline(() => resumed.status !== "running");
        expect(resumed.status).toBe("failed");
        expect(resumed.error?.code).toBe("STEP_TIMEOUT");
        expect(resumed.context["after_expired_step"]).toBeUndefined();
        expect(getRun(childId)?.status).toBe("cancelled");
        expect(childIds(child.id)).toEqual([childId]);
        expect(readFileSync(marker, "utf8")).toBe("first|");
      } finally {
        clock.mockRestore();
      }
    });

  test("an expired original deadline never resumes or replaces a paused child", async () => {
    const child = gateChild();
    const parent = createPipeline(executionPipeline([childStep(child.id, 80)]));
    const run = await runPipeline(parent.id);
    await waitForPipeline(() => childIds(child.id).length === 1);
    const childId = childIds(child.id)[0]!;
    await pauseParent(run.id);
    const deadline = snapshot(run.id)["subPipelines"]['["child"]']!.deadline;
    await Bun.sleep(Math.max(0, deadline - Date.now() + 5));
    const resumed = (await resumeRun(run.id))!;
    await waitForPipeline(() => snapshot(run.id)["executionSettled"] === true);
    expect(resumed.status).toBe("failed");
    expect(resumed.error?.message).toContain("Sub-pipeline timeout after 80ms");
    expect(getRun(childId)?.status).toBe("cancelled");
    expect(getRun(childId)?.context["child_finished"]).toBeUndefined();
    expect(snapshot(run.id)["subPipelines"]['["child"]']!.deadline).toBe(
      deadline,
    );
    expect(childIds(child.id)).toEqual([childId]);
  });

  test("a deadline elapsed during durable admission never activates the admitted child", async () => {
    const directory = mkdtempSync(
      join(tmpdir(), "pipeline-child-admission-deadline-"),
    );
    const markerPath = join(directory, "work.txt");
    const child = gateChild(markerPath);
    const parent = createPipeline(
      executionPipeline([{ ...childStep(child.id), timeout: 1000 }]),
    );
    const realNow = Date.now.bind(Date);
    const clock = spyOn(Date, "now").mockImplementation(() => {
      const admitted = sqlite
        .query(`SELECT r.id FROM pipeline_runs r
        JOIN pipeline_run_snapshots s ON s.run_id = r.id
        WHERE r.pipeline_id = ? AND json_extract(s.execution_state, '$.subPipelines') IS NOT NULL`)
        .get(parent.id);
      return realNow() + (admitted ? 10_000 : 0);
    });
    try {
      const run = await runPipeline(parent.id);
      await waitForPipeline(
        () => snapshot(run.id)["executionSettled"] === true,
      );
      expect(run.status).toBe("failed");
      expect(existsSync(markerPath)).toBe(false);
      const ids = childIds(child.id);
      expect(ids).toHaveLength(1);
      const admitted = getRun(ids[0]!)!;
      expect(admitted.status).toBe("cancelled");
      expect(admitted.steps.every((step) => step.startedAt === undefined)).toBe(
        true,
      );
      expect(snapshot(ids[0]!)["executionSettled"]).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  for (const corruption of [
    "missing receipt",
    "wrong invocation",
    "changed inputs",
    "changed workspace",
    "changed definition",
    "wrong child backlink",
  ]) {
    test(`resume rejects ${corruption} without admitting replacement work`, async () => {
      const child = gateChild();
      const parent = createPipeline(executionPipeline([childStep(child.id)]));
      const run = await runPipeline(parent.id, {
        params: { item: "original" },
      });
      await waitForPipeline(() => childIds(child.id).length === 1);
      const childId = childIds(child.id)[0]!;
      await pauseParent(run.id);
      const state = snapshot(run.id);
      const receipt = state["subPipelines"]['["child"]']!;
      if (corruption === "missing receipt") state["subPipelines"] = {};
      else if (corruption === "wrong invocation")
        receipt.invocationKey = '["another"]';
      else if (corruption === "changed inputs")
        receipt.inputs.value = "replacement";
      else if (corruption === "changed workspace")
        sqlite
          .query(
            "UPDATE pipeline_runs SET context = json_set(context, '$.workspaceId', 'other-workspace') WHERE id = ?",
          )
          .run(childId);
      else if (corruption === "changed definition")
        sqlite
          .query(
            "UPDATE pipeline_run_snapshots SET definition = json_set(definition, '$.steps[0].config.config.message', 'Changed after admission') WHERE run_id = ?",
          )
          .run(childId);
      else {
        const childState = snapshot(childId);
        childState["parentInvocation"].parentRunId = "another-parent";
        sqlite
          .query(
            "UPDATE pipeline_run_snapshots SET execution_state = ? WHERE run_id = ?",
          )
          .run(JSON.stringify(childState), childId);
      }
      sqlite
        .query(
          "UPDATE pipeline_run_snapshots SET execution_state = ? WHERE run_id = ?",
        )
        .run(JSON.stringify(state), run.id);
      _evictPipelineCacheForTesting();
      await expect(resumeRun(run.id)).rejects.toMatchObject({
        code: "UNSAFE_SUB_PIPELINE_RESUME",
      });
      expect(getRun(run.id)?.status).toBe("paused");
      expect(childIds(child.id)).toEqual([childId]);
    });
  }

  test("sequential-loop recovery attaches the current iteration's child and retains previous child results", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pipeline-loop-child-"));
    const markerPath = join(directory, "work.txt");
    const child = gateChild(markerPath);
    const parent = createPipeline(
      executionPipeline([
        recoverableLoop({
          mode: "for_each",
          collection: "items",
          steps: ["child"],
        }),
        childStep(child.id),
        markerStep("parent_finished"),
      ]),
    );
    const run = await runPipeline(parent.id, {
      params: { items: ["first", "second"], item: "outer" },
    });
    await waitForPipeline(
      () =>
        childIds(child.id).length === 1 &&
        getRun(childIds(child.id)[0]!)?.steps[1]?.approvals !== undefined,
    );
    approve(childIds(child.id)[0]!);
    await waitForPipeline(
      () =>
        childIds(child.id).length === 2 &&
        getRun(childIds(child.id)[1]!)?.steps[1]?.approvals !== undefined,
    );
    const ids = childIds(child.id);
    await pauseParent(run.id);
    _evictPipelineCacheForTesting();
    const resumed = (await resumeRun(run.id))!;
    await waitForPipeline(
      () => getRun(ids[1]!)?.steps[1]?.status === "running",
    );
    approve(ids[1]!);
    await waitForPipeline(() => resumed.status !== "running");
    expect(resumed.status).toBe("completed");
    expect(resumed.context["results"]).toMatchObject([
      { runId: ids[0] },
      { runId: ids[1] },
    ]);
    expect(resumed.context["item"]).toBe("outer");
    expect(readFileSync(markerPath, "utf8")).toBe("first|second|");
    expect(childIds(child.id)).toEqual(ids);
  });

  test("cancelling a recovered paused parent settles its recorded child even without a live parent executor", async () => {
    const child = gateChild();
    const parent = createPipeline(executionPipeline([childStep(child.id)]));
    const run = await runPipeline(parent.id);
    await waitForPipeline(() => childIds(child.id).length === 1);
    const childId = childIds(child.id)[0]!;
    await pauseParent(run.id);
    _evictPipelineCacheForTesting();
    expect(cancelRun(run.id)?.status).toBe("cancelled");
    await waitForPipeline(() => snapshot(run.id)["executionSettled"] === true);
    expect(getRun(run.id)?.status).toBe("cancelled");
    expect(getRun(childId)?.status).toBe("cancelled");
    expect(snapshot(childId)["executionSettled"]).toBe(true);
    expect(childIds(child.id)).toEqual([childId]);
  });

  for (const operation of ["cancel", "resume"] as const) {
    test(`${operation} retains a detached child whose handoff write never committed`, async () => {
      const child = gateChild();
      const step = childStep(child.id);
      if (step.config.type === "sub_pipeline")
        step.config.config.waitForCompletion = false;
      const parent = createPipeline(executionPipeline([step]));
      sqlite.exec(`CREATE TEMP TRIGGER reject_child_handoff BEFORE UPDATE ON pipeline_run_snapshots
        WHEN NEW.run_id IN (SELECT id FROM pipeline_runs WHERE pipeline_id = '${parent.id}')
          AND json_array_length(json_extract(NEW.execution_state, '$.detachedSubPipelines')) > 0
        BEGIN SELECT RAISE(ABORT, 'handoff unavailable'); END`);
      let runId = "";
      try {
        const run = await runPipeline(parent.id);
        runId = run.id;
        await waitForPipeline(
          () => run.status === "failed" && getRun(run.id)?.status === "running",
        );
        expect(childIds(child.id)).toHaveLength(1);
        expect(snapshot(run.id)["detachedSubPipelines"]).toBeUndefined();
      } finally {
        sqlite.exec("DROP TRIGGER reject_child_handoff");
      }
      const childId = childIds(child.id)[0]!;
      if (operation === "resume") {
        // A child recovered before activation also starts from a paused run;
        // handoff must resume the existing run instead of acknowledging it idle.
        pauseRun(childId);
        await waitForPipeline(
          () => snapshot(childId)["executionSettled"] === true,
        );
      }
      _evictPipelineCacheForTesting();
      expect(getRun(runId)?.status).toBe("paused");
      if (operation === "cancel") {
        cancelRun(runId);
        await waitForPipeline(
          () => snapshot(runId)["executionSettled"] === true,
        );
        expect(getRun(runId)?.status).toBe("cancelled");
        expect(getRun(childId)?.status).toBe("cancelled");
      } else {
        const resumed = (await resumeRun(runId))!;
        await waitForPipeline(() => resumed.status === "completed");
        expect(resumed.context["child_result"]).toMatchObject({
          runId: childId,
          status: "running",
        });
        expect(getRun(childId)?.status).toBe("running");
        expect(snapshot(runId)["detachedSubPipelines"]).toEqual(['["child"]']);
        cancelRun(childId);
        await waitForPipeline(
          () => snapshot(childId)["executionSettled"] === true,
        );
      }
      expect(childIds(child.id)).toEqual([childId]);
    });
  }

  test("a committed detached handoff survives cancellation of its recovered parent", async () => {
    const child = gateChild();
    const step = childStep(child.id);
    if (step.config.type === "sub_pipeline")
      step.config.config.waitForCompletion = false;
    const parent = createPipeline(executionPipeline([step, approvalStep()]));
    const run = await runPipeline(parent.id);
    await waitForPipeline(() => run.steps[1]?.approvals !== undefined);
    const childId = childIds(child.id)[0]!;
    await pauseParent(run.id);
    _evictPipelineCacheForTesting();
    cancelRun(run.id);
    expect(getRun(run.id)?.status).toBe("cancelled");
    expect(getRun(childId)?.status).toBe("running");
    expect(snapshot(run.id)["detachedSubPipelines"]).toEqual(['["child"]']);
    cancelRun(childId);
    await waitForPipeline(() => snapshot(childId)["executionSettled"] === true);
  });

  test("an unowned child cannot prevent cancellation of the parent's other owned children", async () => {
    const first = gateChild();
    const second = gateChild();
    const otherStep = {
      ...childStep(second.id),
      id: "other-child",
      name: "Other child",
    };
    if (otherStep.config.type === "sub_pipeline")
      otherStep.config.config.outputVariable = "other_result";
    const parent = createPipeline(
      executionPipeline([
        {
          id: "parallel",
          name: "Both children",
          type: "parallel",
          config: {
            type: "parallel",
            config: { steps: ["child", "other-child"] },
          },
        },
        childStep(first.id),
        otherStep,
      ]),
    );
    const run = await runPipeline(parent.id);
    await waitForPipeline(
      () => childIds(first.id).length === 1 && childIds(second.id).length === 1,
    );
    await pauseParent(run.id);
    const firstId = childIds(first.id)[0]!;
    const secondId = childIds(second.id)[0]!;
    sqlite
      .query(
        "UPDATE pipeline_run_snapshots SET execution_state = json_set(execution_state, '$.owner', json(?)) WHERE run_id = ?",
      )
      .run(
        JSON.stringify({
          id: "foreign-owner",
          pid: 1234,
          hostname: "remote-gateway",
        }),
        firstId,
      );
    _evictPipelineCacheForTesting();
    cancelRun(run.id);
    await waitForPipeline(() => snapshot(run.id)["executionSettled"] === true);
    expect(getRun(firstId)?.status).toBe("paused");
    expect(getRun(secondId)?.status).toBe("cancelled");
    expect(getRun(run.id)?.status).toBe("paused");
    expect(getRun(run.id)?.error?.code).toBe("RUN_CLEANUP_FAILED");
  });

  test("a killed gateway resumes the exact child after its durable external step", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pipeline-child-process-"));
    const databasePath = join(directory, "gateway.db");
    const markerPath = join(directory, "work.txt");
    const readyPath = join(directory, "ready.json");
    const modulePath = new URL(
      "../services/pipeline.service.ts",
      import.meta.url,
    ).pathname;
    const dbPath = new URL("../db/index.ts", import.meta.url).pathname;
    const prelude = `
      import * as p from ${JSON.stringify(modulePath)};
      import { sqlite } from ${JSON.stringify(dbPath)};
      const waitFor = async (check) => {
        const deadline = Date.now() + 10000;
        while (!check()) {
          if (Date.now() > deadline) throw new Error("Child recovery timed out");
          await Bun.sleep(2);
        }
      };
    `;
    const childDefinition = executionPipeline([
      {
        id: "write",
        name: "Write once",
        type: "script",
        config: {
          type: "script",
          config: {
            script: 'printf "once|" >> "$MARKER_PATH"',
            env: { MARKER_PATH: markerPath },
          },
        },
      },
      approvalStep(),
      markerStep("finished"),
    ]);
    const parentDefinition = executionPipeline([childStep("child-id")]);
    const environment = {
      ...process.env,
      DB_FILE_NAME: databasePath,
      LOG_LEVEL: "silent",
      NODE_ENV: "test",
    };
    const owner = Bun.spawn(
      [
        process.execPath,
        "-e",
        prelude +
          `
      const child = p.createPipeline(${JSON.stringify(childDefinition)});
      const definition = ${JSON.stringify(parentDefinition)};
      definition.steps[0].config.config.pipelineId = child.id;
      const parent = p.createPipeline(definition);
      const run = await p.runPipeline(parent.id);
      let childId;
      await waitFor(() => {
        childId = sqlite.query("SELECT id FROM pipeline_runs WHERE pipeline_id = ?").get(child.id)?.id;
        return childId && p.getRun(childId).steps[1].approvals !== undefined;
      });
      await Bun.write(${JSON.stringify(readyPath)}, JSON.stringify({parentId:run.id,childId,childPipelineId:child.id}));
      setInterval(() => {}, 1000);
      await new Promise(() => {});
    `,
      ],
      { env: environment, stdout: "ignore", stderr: "pipe" },
    );
    const ownerErrors = new Response(owner.stderr).text();
    let recovery: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
    try {
      const deadline = Date.now() + 10000;
      while (!existsSync(readyPath)) {
        if (owner.exitCode !== null) throw new Error(await ownerErrors);
        if (Date.now() >= deadline)
          throw new Error("Owner did not checkpoint its child");
        await Bun.sleep(5);
      }
      const saved = JSON.parse(readFileSync(readyPath, "utf8"));
      expect(readFileSync(markerPath, "utf8")).toBe("once|");
      owner.kill("SIGKILL");
      await owner.exited;
      recovery = Bun.spawn(
        [
          process.execPath,
          "-e",
          prelude +
            `
        const saved = ${JSON.stringify(saved)};
        const run = p.getRun(saved.parentId);
        if (run.status !== "paused" || p.getRun(saved.childId).status !== "paused") throw new Error("Both interrupted runs must await Resume");
        await p.resumeRun(run.id);
        await waitFor(() => p.getRun(saved.childId).steps[1].status === "running");
        for (const userId of ["alice", "bob"])
          if (!p.submitApproval(saved.childId, "gate", {userId,decision:"approved",timestamp:new Date()})) throw new Error("Vote rejected");
        await waitFor(() => run.status !== "running");
        console.log(JSON.stringify({status:run.status,child:run.context.child_result,count:sqlite.query("SELECT COUNT(*) AS n FROM pipeline_runs WHERE pipeline_id = ?").get(saved.childPipelineId).n,budget:sqlite.query("SELECT json_extract(value_json, '$.admittedRuns') AS count FROM gateway_kv_store WHERE namespace = 'pipeline_run_admission' AND key = ?").get(run.id).count}));
        process.exit(0);
      `,
        ],
        { env: environment, stdout: "pipe", stderr: "pipe" },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(recovery.stdout).text(),
        new Response(recovery.stderr).text(),
        recovery.exited,
      ]);
      if (exitCode !== 0) throw new Error(stderr || stdout);
      expect(JSON.parse(stdout.trim())).toMatchObject({
        status: "completed",
        child: {
          runId: saved.childId,
          status: "completed",
          context: { finished: true },
        },
        count: 1,
        budget: 2,
      });
      expect(readFileSync(markerPath, "utf8")).toBe("once|");
    } finally {
      if (owner.exitCode === null) owner.kill("SIGKILL");
      if (recovery?.exitCode === null) recovery.kill("SIGKILL");
      await owner.exited;
      await recovery?.exited;
      await ownerErrors;
    }
  }, 30000);
});

describe("Bounded sub-pipeline admission", () => {
  function invoke(
    pipelineId: string,
    id = "child",
    detached = false,
  ): CreatePipelineInput["steps"][number] {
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
          waitForCompletion: !detached,
        },
      },
    };
  }

  function guardFixtureRecursion(): void {
    // Keep the pre-fix regression finite; this trigger is only a fixture fuse,
    // not the production admission bound whose behavior these tests require.
    sqlite.exec(`CREATE TEMP TRIGGER bound_recursive_fixture BEFORE INSERT ON pipeline_runs
      WHEN (SELECT COUNT(*) FROM pipeline_runs) >= 4
      BEGIN SELECT RAISE(ABORT, 'recursive fixture limit'); END`);
  }

  function gate(): CreatePipelineInput["steps"][number] {
    return {
      id: "gate",
      name: "Continue?",
      type: "approval",
      config: {
        type: "approval",
        config: { approvers: ["operator"], message: "Continue?" },
      },
    };
  }

  function approve(runId: string): void {
    expect(
      submitApproval(runId, "gate", {
        userId: "operator",
        decision: "approved",
        timestamp: new Date(),
      }),
    ).toBe(true);
  }

  function childIds(pipelineId: string): string[] {
    return (
      sqlite
        .query("SELECT id FROM pipeline_runs WHERE pipeline_id = ?")
        .all(pipelineId) as Array<{ id: string }>
    ).map((row) => row.id);
  }

  function admittedRuns(runId: string): number {
    return (
      sqlite
        .query(
          "SELECT json_extract(value_json, '$.admittedRuns') AS count FROM gateway_kv_store WHERE namespace = 'pipeline_run_admission' AND key = ?",
        )
        .get(runId) as { count: number }
    ).count;
  }

  function remainingAdmission(runId: string): void {
    // Model an existing root whose earlier, completed descendants were deleted.
    // Its durable counter still has only one remaining admission.
    sqlite
      .query(
        "UPDATE gateway_kv_store SET value_json = json_set(value_json, '$.admittedRuns', 255) WHERE namespace = 'pipeline_run_admission' AND key = ?",
      )
      .run(runId);
  }

  test("rejects direct recursion before admitting a second run", async () => {
    const pipeline = createPipeline(
      executionPipeline([markerStep("placeholder")]),
    );
    updatePipeline(pipeline.id, { steps: [invoke(pipeline.id)] });
    guardFixtureRecursion();
    try {
      const run = await runPipeline(pipeline.id);
      await waitForPipeline(
        () => storedTaskState(run.id).executionSettled === true,
      );
      expect(
        sqlite.query("SELECT COUNT(*) AS count FROM pipeline_runs").get(),
      ).toEqual({ count: 1 });
      expect(run.status).toBe("failed");
      expect(run.error?.code).toBe("RECURSIVE_PIPELINE");
    } finally {
      sqlite.exec("DROP TRIGGER bound_recursive_fixture");
    }
  });

  test("rejects an indirect cycle even when its final invocation is detached", async () => {
    const first = createPipeline(
      executionPipeline([markerStep("placeholder")]),
    );
    const second = createPipeline(
      executionPipeline([invoke(first.id, "back", true)]),
    );
    updatePipeline(first.id, { steps: [invoke(second.id)] });
    guardFixtureRecursion();
    try {
      const run = await runPipeline(first.id);
      await waitForPipeline(
        () => storedTaskState(run.id).executionSettled === true,
      );
      const children = sqlite
        .query("SELECT id FROM pipeline_runs WHERE pipeline_id = ?")
        .all(second.id) as Array<{ id: string }>;
      expect(
        sqlite.query("SELECT COUNT(*) AS count FROM pipeline_runs").get(),
      ).toEqual({ count: 2 });
      expect(children).toHaveLength(1);
      expect(getRun(children[0]!.id)?.error?.code).toBe("RECURSIVE_PIPELINE");
      expect(run.status).toBe("failed");
    } finally {
      sqlite.exec("DROP TRIGGER bound_recursive_fixture");
    }
  });

  test("allows repeated sibling invocations while charging each admission once", async () => {
    const child = createPipeline(executionPipeline([markerStep("finished")]));
    const parent = createPipeline(
      executionPipeline([
        invoke(child.id, "first"),
        invoke(child.id, "second"),
      ]),
    );
    const run = await runPipeline(parent.id);
    await waitForPipeline(
      () => storedTaskState(run.id).executionSettled === true,
    );
    expect(run.status).toBe("completed");
    expect(childIds(child.id)).toHaveLength(2);
    expect(admittedRuns(run.id)).toBe(3);
  });

  test("caps a real nested workflow at 32 runs before launching its deepest child", async () => {
    const leaf = createPipeline(
      executionPipeline([markerStep("must_not_run")]),
    );
    let root = leaf;
    for (let index = 0; index < 32; index += 1) {
      root = createPipeline(executionPipeline([invoke(root.id)]));
    }
    const run = await runPipeline(root.id);
    const deadline = Date.now() + 8000;
    while (storedTaskState(run.id).executionSettled !== true) {
      if (Date.now() >= deadline)
        throw new Error("Nested workflow did not settle");
      await Bun.sleep(5);
    }
    expect(
      sqlite.query("SELECT COUNT(*) AS count FROM pipeline_runs").get(),
    ).toEqual({ count: 32 });
    expect(childIds(leaf.id)).toEqual([]);
    expect(
      sqlite
        .query(
          "SELECT COUNT(*) AS count FROM pipeline_runs WHERE error_code = 'PIPELINE_DEPTH_LIMIT'",
        )
        .get(),
    ).toEqual({ count: 1 });
    expect(admittedRuns(run.id)).toBe(32);
    expect(run.status).toBe("failed");
  }, 10000);

  test("shares the durable remaining admission across parallel branches after cache reload", async () => {
    const child = createPipeline(executionPipeline([markerStep("finished")]));
    const parent = createPipeline(
      executionPipeline([
        gate(),
        {
          id: "both",
          name: "Both children",
          type: "parallel",
          config: { type: "parallel", config: { steps: ["first", "second"] } },
        },
        invoke(child.id, "first"),
        invoke(child.id, "second"),
      ]),
    );
    const run = await runPipeline(parent.id);
    await waitForPipeline(() => run.steps[0]?.approvals !== undefined);
    expect(pauseRun(run.id)?.status).toBe("paused");
    await waitForPipeline(
      () => storedTaskState(run.id).executionSettled === true,
    );
    remainingAdmission(run.id);
    _evictPipelineCacheForTesting();
    const resumed = (await resumeRun(run.id))!;
    await waitForPipeline(() => resumed.steps[0]?.status === "running");
    approve(run.id);
    await waitForPipeline(
      () => storedTaskState(run.id).executionSettled === true,
    );
    expect(childIds(child.id)).toHaveLength(1);
    expect(admittedRuns(run.id)).toBe(256);
    expect(resumed.status).toBe("failed");
    expect(resumed.error?.code).toBe("PIPELINE_TREE_LIMIT");
  });

  test("retains the admission budget after a completed detached root is deleted", async () => {
    const grandchild = createPipeline(
      executionPipeline([markerStep("finished")]),
    );
    const child = createPipeline(
      executionPipeline([
        gate(),
        invoke(grandchild.id, "first"),
        invoke(grandchild.id, "second"),
      ]),
    );
    const root = createPipeline(
      executionPipeline([invoke(child.id, "detached", true)]),
    );
    const run = await runPipeline(root.id);
    await waitForPipeline(
      () =>
        storedTaskState(run.id).executionSettled === true &&
        childIds(child.id).length === 1,
    );
    const childId = childIds(child.id)[0]!;
    await waitForPipeline(
      () => getRun(childId)?.steps[0]?.approvals !== undefined,
    );
    remainingAdmission(run.id);
    const response = await app.request(`/pipelines/${root.id}`, {
      method: "DELETE",
    });
    expect(response.status).toBe(200);
    expect(getRun(run.id)).toBeUndefined();
    approve(childId);
    await waitForPipeline(
      () => storedTaskState(childId).executionSettled === true,
    );
    expect(childIds(grandchild.id)).toHaveLength(1);
    expect(admittedRuns(run.id)).toBe(256);
    expect(getRun(childId)?.error?.code).toBe("PIPELINE_TREE_LIMIT");
  });

  test("resumes an already admitted legacy child without fabricating a new budget", async () => {
    const child = createPipeline(
      executionPipeline([gate(), markerStep("finished")]),
    );
    const parent = createPipeline(executionPipeline([invoke(child.id)]));
    const run = await runPipeline(parent.id);
    await waitForPipeline(
      () =>
        childIds(child.id).length === 1 &&
        getRun(childIds(child.id)[0]!)?.steps[0]?.approvals !== undefined,
    );
    const childId = childIds(child.id)[0]!;
    expect(pauseRun(run.id)?.status).toBe("paused");
    await waitForPipeline(
      () => storedTaskState(run.id).executionSettled === true,
    );
    // This is the receipt shape written before admission ancestry existed.
    for (const id of [run.id, childId]) {
      const row = sqlite
        .query(
          "SELECT execution_state FROM pipeline_run_snapshots WHERE run_id = ?",
        )
        .get(id) as { execution_state: string };
      const state = JSON.parse(row.execution_state);
      delete state.tree;
      if (state.parentInvocation) delete state.parentInvocation.tree;
      for (const receipt of Object.values(state.subPipelines ?? {}))
        delete (receipt as { tree?: unknown }).tree;
      sqlite
        .query(
          "UPDATE pipeline_run_snapshots SET execution_state = ? WHERE run_id = ?",
        )
        .run(JSON.stringify(state), id);
    }
    sqlite
      .query(
        "DELETE FROM gateway_kv_store WHERE namespace = 'pipeline_run_admission' AND key = ?",
      )
      .run(run.id);
    _evictPipelineCacheForTesting();
    const resumed = (await resumeRun(run.id))!;
    await waitForPipeline(
      () => getRun(childId)?.steps[0]?.status === "running",
    );
    approve(childId);
    await waitForPipeline(
      () => storedTaskState(run.id).executionSettled === true,
    );
    expect(resumed.status).toBe("completed");
    expect(childIds(child.id)).toEqual([childId]);
    expect(
      sqlite
        .query(
          "SELECT key FROM gateway_kv_store WHERE namespace = 'pipeline_run_admission' AND key = ?",
        )
        .get(run.id),
    ).toBeNull();
  });

  for (const problem of [
    "missing",
    "malformed",
    "wrong root",
    "invalid ancestry",
    "missing ancestry",
  ] as const) {
    test(`refuses new child work with ${problem} admission evidence`, async () => {
      const child = createPipeline(
        executionPipeline([markerStep("must_not_run")]),
      );
      const parent = createPipeline(
        executionPipeline([gate(), invoke(child.id)]),
      );
      const run = await runPipeline(parent.id);
      await waitForPipeline(() => run.steps[0]?.approvals !== undefined);
      expect(pauseRun(run.id)?.status).toBe("paused");
      await waitForPipeline(
        () => storedTaskState(run.id).executionSettled === true,
      );
      if (problem === "missing") {
        sqlite
          .query(
            "DELETE FROM gateway_kv_store WHERE namespace = 'pipeline_run_admission' AND key = ?",
          )
          .run(run.id);
      } else if (problem === "malformed") {
        sqlite
          .query(
            "UPDATE gateway_kv_store SET value_json = '{invalid' WHERE namespace = 'pipeline_run_admission' AND key = ?",
          )
          .run(run.id);
      } else if (problem === "wrong root") {
        sqlite
          .query(
            "UPDATE gateway_kv_store SET value_json = json_set(value_json, '$.rootPipelineId', 'another-root') WHERE namespace = 'pipeline_run_admission' AND key = ?",
          )
          .run(run.id);
      } else if (problem === "invalid ancestry") {
        sqlite
          .query(
            "UPDATE pipeline_run_snapshots SET execution_state = json_set(execution_state, '$.tree.ancestry', 'corrupt') WHERE run_id = ?",
          )
          .run(run.id);
      } else {
        sqlite
          .query(
            "UPDATE pipeline_run_snapshots SET execution_state = json_remove(execution_state, '$.tree') WHERE run_id = ?",
          )
          .run(run.id);
      }
      _evictPipelineCacheForTesting();
      const resumed = (await resumeRun(run.id))!;
      await waitForPipeline(() => resumed.steps[0]?.status === "running");
      approve(run.id);
      await waitForPipeline(
        () => storedTaskState(run.id).executionSettled === true,
      );
      expect(childIds(child.id)).toEqual([]);
      expect(resumed.status).toBe("failed");
      expect(resumed.error?.code).toBe("PIPELINE_TREE_UNAVAILABLE");
    });
  }
});

describe("Owned sub-pipeline cancellation", () => {
  function childIds(pipelineId: string): string[] {
    return (
      sqlite
        .query("SELECT id FROM pipeline_runs WHERE pipeline_id = ?")
        .all(pipelineId) as Array<{ id: string }>
    ).map((row) => row.id);
  }

  function isSettled(runId: string): boolean {
    const row = sqlite
      .query(
        "SELECT json_extract(execution_state, '$.executionSettled') AS settled FROM pipeline_run_snapshots WHERE run_id = ?",
      )
      .get(runId) as { settled: number | null } | null;
    return row?.settled === 1;
  }

  function invokeChild(
    pipelineId: string,
    options: { timeout?: number; waitForCompletion?: boolean } = {},
  ): CreatePipelineInput["steps"][number] {
    return {
      id: "child",
      name: "Owned child",
      type: "sub_pipeline",
      config: {
        type: "sub_pipeline",
        config: {
          pipelineId,
          inputs: {},
          outputVariable: "child_result",
          ...options,
        },
      },
    };
  }

  function slowChild(): ReturnType<typeof createPipeline> {
    return createPipeline(
      executionPipeline([
        {
          id: "wait",
          name: "Wait",
          type: "wait",
          config: {
            type: "wait",
            config: { mode: "duration", duration: 30_000, timeout: 30_000 },
          },
        },
        markerStep("after_child"),
      ]),
    );
  }

  test("parent cancellation settles its waited child before releasing execution", async () => {
    const child = slowChild();
    const parent = createPipeline(executionPipeline([invokeChild(child.id)]));
    const run = await runPipeline(parent.id);
    await waitForPipeline(() => childIds(child.id).length === 1);
    const childId = childIds(child.id)[0]!;
    cancelRun(run.id);
    await waitForPipeline(() => isSettled(run.id));
    expect(run.status).toBe("cancelled");
    expect(getRun(childId)?.status).toBe("cancelled");
    expect(isSettled(childId)).toBe(true);
    expect(getRun(childId)?.context["after_child"]).toBeUndefined();
  });

  test("timeout stops the child and does not repeat it through parent retries", async () => {
    const child = slowChild();
    const input = executionPipeline([invokeChild(child.id, { timeout: 25 })]);
    input.retryPolicy = { maxRetries: 3, initialDelay: 1, maxDelay: 1 };
    const run = await runPipeline(createPipeline(input).id);
    await waitForPipeline(() => isSettled(run.id));
    expect(run.status).toBe("failed");
    expect(run.error?.message).toContain("Sub-pipeline timeout after 25ms");
    const ids = childIds(child.id);
    expect(ids).toHaveLength(1);
    expect(getRun(ids[0]!)?.status).toBe("cancelled");
    expect(isSettled(ids[0]!)).toBe(true);
  });

  test("a step deadline settles its owned sub-pipeline before recording failure", async () => {
    const child = slowChild();
    const input = executionPipeline([
      { ...invokeChild(child.id), timeout: 25 },
      markerStep("after_parent"),
    ]);
    input.retryPolicy = { maxRetries: 3, initialDelay: 1, maxDelay: 1 };
    const run = await runPipeline(createPipeline(input).id);
    await waitForPipeline(() => isSettled(run.id));
    expect(run.status).toBe("failed");
    expect(run.error?.code).toBe("STEP_TIMEOUT");
    expect(run.context["after_parent"]).toBeUndefined();
    const ids = childIds(child.id);
    expect(ids).toHaveLength(1);
    expect(getRun(ids[0]!)?.status).toBe("cancelled");
    expect(getRun(ids[0]!)?.context["after_child"]).toBeUndefined();
    expect(isSettled(ids[0]!)).toBe(true);
  });

  test("parallel failure stops a sibling sub-pipeline's live subprocess", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pipeline-owned-child-"));
    const pidPath = join(directory, "child.pid");
    const child = createPipeline(
      executionPipeline([
        {
          id: "long_script",
          name: "Live subprocess",
          type: "script",
          config: {
            type: "script",
            config: {
              script:
                'printf "%s" "$$" > "$CHILD_PID_PATH"\nwhile :; do sleep 0.01; done',
              env: { CHILD_PID_PATH: pidPath },
              timeout: 30_000,
            },
          },
        },
        markerStep("after_child"),
      ]),
    );
    const parent = createPipeline(
      executionPipeline([
        {
          id: "parallel",
          name: "Concurrent branches",
          type: "parallel",
          config: {
            type: "parallel",
            config: { steps: ["child", "fail"], failFast: true },
          },
        },
        invokeChild(child.id),
        {
          id: "fail",
          name: "Fail after child starts",
          type: "script",
          config: {
            type: "script",
            config: {
              script:
                'while [ ! -s "$CHILD_PID_PATH" ]; do sleep 0.01; done\nexit 1',
              env: { CHILD_PID_PATH: pidPath },
              timeout: 2000,
            },
          },
        },
      ]),
    );
    const run = await runPipeline(parent.id);
    await waitForPipeline(() => isSettled(run.id));
    expect(run.status).toBe("failed");
    expect(existsSync(pidPath)).toBe(true);
    const pid = Number(readFileSync(pidPath, "utf8"));
    expect(() => process.kill(pid, 0)).toThrow();
    const ids = childIds(child.id);
    expect(ids).toHaveLength(1);
    expect(getRun(ids[0]!)?.status).toBe("cancelled");
    expect(isSettled(ids[0]!)).toBe(true);
    expect(getRun(ids[0]!)?.context["after_child"]).toBeUndefined();
  });

  test("explicitly detached child continues after the parent completes", async () => {
    const child = slowChild();
    const parent = createPipeline(
      executionPipeline([invokeChild(child.id, { waitForCompletion: false })]),
    );
    const run = await runPipeline(parent.id);
    await waitForPipeline(() => isSettled(run.id));
    expect(run.status).toBe("completed");
    const childId = childIds(child.id)[0]!;
    expect(getRun(childId)?.status).toBe("running");
    expect(isSettled(childId)).toBe(false);
    cancelRun(childId);
    await waitForPipeline(() => isSettled(childId));
  });

  test("uncertain child cleanup pauses its parent without acknowledging or retrying the child", async () => {
    const agentId = "sub_pipeline_cleanup_agent";
    const spawn = spyOn(agentService, "spawnAgent").mockResolvedValue({
      agentId,
      state: "ready",
      createdAt: new Date().toISOString(),
      driver: "sdk",
      provider: "claude",
      model: "test-model",
    });
    const send = spyOn(agentService, "sendMessage").mockResolvedValue({
      messageId: "sub_pipeline_message",
      receivedAt: new Date().toISOString(),
      state: "processing",
    });
    const subscribe = spyOn(
      agentService,
      "subscribeAgentEvents",
    ).mockImplementation(async function* () {
      yield {
        type: "state_change",
        agentId,
        timestamp: new Date(),
        previousState: "idle",
        newState: "working",
      } as AgentEvent;
      yield {
        type: "state_change",
        agentId,
        timestamp: new Date(),
        previousState: "working",
        newState: "idle",
      } as AgentEvent;
    });
    const terminate = spyOn(agentService, "terminateAgent").mockRejectedValue(
      new Error("Cannot confirm remote termination"),
    );
    try {
      const child = createPipeline(
        executionPipeline([
          {
            id: "agent",
            name: "Agent work",
            type: "agent_task",
            config: {
              type: "agent_task",
              config: { prompt: "Work", timeout: 1000 },
            },
          },
        ]),
      );
      const input = executionPipeline([
        invokeChild(child.id, { timeout: 500 }),
      ]);
      input.retryPolicy = { maxRetries: 3, initialDelay: 1, maxDelay: 1 };
      const run = await runPipeline(createPipeline(input).id);
      await waitForPipeline(() => isSettled(run.id));
      expect(run.status).toBe("paused");
      expect(run.error?.code).toBe("RUN_CLEANUP_FAILED");
      const ids = childIds(child.id);
      expect(ids).toHaveLength(1);
      expect(getRun(ids[0]!)?.status).toBe("paused");
      expect(getRun(ids[0]!)?.error?.code).toBe("RUN_CLEANUP_FAILED");
      expect(terminate).toHaveBeenCalledTimes(1);
    } finally {
      await clearAll();
      spawn.mockRestore();
      send.mockRestore();
      subscribe.mockRestore();
      terminate.mockRestore();
    }
  });
});
