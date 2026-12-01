/**
 * Tests for Job Service.
 *
 * Tests job creation, execution, progress tracking, cancellation, and retry logic.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { sqlite } from "../db/connection";
import {
  _clearJobService,
  initializeJobService,
  JobControlUnsupportedError,
  JobNotFoundError,
  type JobService,
  NoHandlerError,
} from "../services/job.service";
import type {
  JobContext,
  JobHandler,
  ValidationResult,
} from "../types/job.types";

// ============================================================================
// Test Fixtures
// ============================================================================

class TestHandler implements JobHandler<{ value: number }, { result: number }> {
  async validate(input: { value: number }): Promise<ValidationResult> {
    if (typeof input.value !== "number") {
      return { valid: false, errors: ["value must be a number"] };
    }
    return { valid: true, errors: [] };
  }

  async execute(
    context: JobContext<{ value: number }>,
  ): Promise<{ result: number }> {
    await context.setStage("processing");
    await context.updateProgress(50, 100, "Processing");

    context.log("info", "Processing job", { value: context.input.value });

    await context.updateProgress(100, 100, "Done");
    return { result: context.input.value * 2 };
  }
}

class SlowHandler
  implements JobHandler<{ delayMs: number }, { completed: boolean }>
{
  async validate(): Promise<ValidationResult> {
    return { valid: true, errors: [] };
  }

  async execute(
    context: JobContext<{ delayMs: number }>,
  ): Promise<{ completed: boolean }> {
    const delayMs = context.input.delayMs;

    for (let i = 0; i < 10; i++) {
      context.throwIfCancelled();
      await context.updateProgress(i * 10, 100, `Step ${i + 1}`);
      await Bun.sleep(delayMs / 10);
    }

    return { completed: true };
  }

  async onCancel(context: JobContext<{ delayMs: number }>): Promise<void> {
    context.log("info", "Slow job cancelled");
  }
}

class FailingHandler implements JobHandler<{ shouldFail: boolean }, void> {
  async validate(): Promise<ValidationResult> {
    return { valid: true, errors: [] };
  }

  async execute(context: JobContext<{ shouldFail: boolean }>): Promise<void> {
    if (context.input.shouldFail) {
      throw new Error("Intentional failure");
    }
  }
}

// ============================================================================
// Test Helpers
// ============================================================================

async function waitForJobStatus(
  service: JobService,
  jobId: string,
  expectedStatus: string,
  timeoutMs = 5000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const job = await service.getJob(jobId);
    if (job?.status === expectedStatus) {
      return;
    }
    await Bun.sleep(50);
  }
  throw new Error(
    `Job ${jobId} did not reach status ${expectedStatus} within ${timeoutMs}ms`,
  );
}

async function waitForRetryAttempts(
  service: JobService,
  jobId: string,
  expectedAttempts: number,
  timeoutMs = 5000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const job = await service.getJob(jobId);
    if (job?.retry.attempts === expectedAttempts) {
      return;
    }
    await Bun.sleep(50);
  }
  throw new Error(
    `Job ${jobId} did not reach retry attempts ${expectedAttempts} within ${timeoutMs}ms`,
  );
}

// ============================================================================
// Test Setup
// ============================================================================

describe("JobService", () => {
  let service: JobService;

  beforeEach(() => {
    _clearJobService();
    // Clean database tables
    sqlite.run("DELETE FROM job_logs");
    sqlite.run("DELETE FROM jobs");

    service = initializeJobService({
      concurrency: { global: 3, perType: {}, perSession: 2 },
      timeouts: { default: 5000, perType: {} },
      retry: {
        maxAttempts: 2,
        backoffMultiplier: 2,
        initialBackoffMs: 100,
        maxBackoffMs: 1000,
      },
      cleanup: { completedRetentionHours: 1, failedRetentionHours: 2 },
      worker: { pollIntervalMs: 100, shutdownTimeoutMs: 1000 },
    });

    // Register test handlers
    service.registerHandler("codebase_scan", new TestHandler());
    service.registerHandler("context_build", new SlowHandler());
    service.registerHandler("context_compact", new FailingHandler());
  });

  afterEach(async () => {
    await service.stop();
    _clearJobService();
  });

  // ==========================================================================
  // Job Creation Tests
  // ==========================================================================

  describe("createJob", () => {
    test("rejects unregistered types without enqueuing a doomed job", async () => {
      await expect(
        service.createJob({ type: "embedding_generate", input: {} }),
      ).rejects.toThrow(NoHandlerError);
      expect((await service.listJobs({})).total).toBe(0);
    });

    test("creates a job with pending status", async () => {
      const job = await service.createJob({
        type: "codebase_scan",
        input: { value: 42 },
      });

      expect(job.id).toBeDefined();
      expect(job.type).toBe("codebase_scan");
      expect(job.status).toBe("pending");
      expect(job.priority).toBe(1);
      expect(job.input).toEqual({ value: 42 });
      expect(job.progress.current).toBe(0);
      expect(job.progress.total).toBe(100);
    });

    test("creates a job with custom priority", async () => {
      const job = await service.createJob({
        type: "codebase_scan",
        input: { value: 1 },
        priority: 3,
      });

      expect(job.priority).toBe(3);
    });

    test("creates a job with metadata", async () => {
      const job = await service.createJob({
        type: "codebase_scan",
        input: { value: 1 },
        metadata: { source: "test" },
      });

      expect(job.metadata).toEqual({ source: "test" });
    });

    test("persists job to database", async () => {
      const job = await service.createJob({
        type: "codebase_scan",
        input: { value: 42 },
      });

      const retrieved = await service.getJob(job.id);
      expect(retrieved).not.toBeNull();
      expect(retrieved?.id).toBe(job.id);
      expect(retrieved?.type).toBe("codebase_scan");
    });
  });

  // ==========================================================================
  // Job Retrieval Tests
  // ==========================================================================

  describe("getJob", () => {
    test("returns null for non-existent job", async () => {
      const job = await service.getJob("non-existent-id");
      expect(job).toBeNull();
    });

    test("returns job by ID", async () => {
      const created = await service.createJob({
        type: "codebase_scan",
        input: { value: 1 },
      });

      const retrieved = await service.getJob(created.id);
      expect(retrieved?.id).toBe(created.id);
    });
  });

  // ==========================================================================
  // Job Listing Tests
  // ==========================================================================

  describe("listJobs", () => {
    test("returns empty list when no jobs", async () => {
      const result = await service.listJobs({});
      expect(result.jobs).toHaveLength(0);
      expect(result.total).toBe(0);
    });

    test("returns all jobs", async () => {
      await service.createJob({ type: "codebase_scan", input: { value: 1 } });
      await service.createJob({ type: "codebase_scan", input: { value: 2 } });

      const result = await service.listJobs({});
      expect(result.jobs).toHaveLength(2);
      expect(result.total).toBe(2);
    });

    test("filters by type", async () => {
      await service.createJob({ type: "codebase_scan", input: { value: 1 } });
      await service.createJob({
        type: "context_build",
        input: { delayMs: 100 },
      });

      const result = await service.listJobs({ type: "codebase_scan" });
      expect(result.jobs).toHaveLength(1);
      expect(result.jobs[0]?.type).toBe("codebase_scan");
    });

    test("filters by status", async () => {
      const job1 = await service.createJob({
        type: "codebase_scan",
        input: { value: 1 },
      });

      // Start service to run jobs
      service.start();
      await waitForJobStatus(service, job1.id, "completed");

      const _job2 = await service.createJob({
        type: "codebase_scan",
        input: { value: 2 },
      });

      const pendingResult = await service.listJobs({ status: "pending" });
      expect(pendingResult.jobs.length).toBeGreaterThanOrEqual(0);

      const completedResult = await service.listJobs({ status: "completed" });
      expect(completedResult.jobs.length).toBeGreaterThanOrEqual(1);
    });

    test("respects limit", async () => {
      await service.createJob({ type: "codebase_scan", input: { value: 1 } });
      await service.createJob({ type: "codebase_scan", input: { value: 2 } });
      await service.createJob({ type: "codebase_scan", input: { value: 3 } });

      const result = await service.listJobs({ limit: 2 });
      expect(result.jobs).toHaveLength(2);
      expect(result.hasMore).toBe(true);
      expect(result.nextCursor).toBeDefined();
    });

    test("paginates via cursor without skipping or duplicating", async () => {
      const created = [
        await service.createJob({
          type: "codebase_scan",
          input: { value: 1 },
          priority: 3,
        }),
        await service.createJob({
          type: "codebase_scan",
          input: { value: 2 },
          priority: 2,
        }),
        await service.createJob({
          type: "codebase_scan",
          input: { value: 3 },
          priority: 3,
        }),
        await service.createJob({
          type: "codebase_scan",
          input: { value: 4 },
          priority: 1,
        }),
        await service.createJob({
          type: "codebase_scan",
          input: { value: 5 },
          priority: 2,
        }),
      ];

      // Force deterministic created_at ordering to make the cursor test stable.
      const base = Date.now() - 10_000;
      for (let index = 0; index < created.length; index++) {
        const job = created[index]!;
        sqlite.run("UPDATE jobs SET created_at = ? WHERE id = ?", [
          base + index * 1000,
          job.id,
        ]);
      }

      const all = await service.listJobs({ limit: 100 });
      expect(all.jobs).toHaveLength(5);
      expect(all.hasMore).toBe(false);

      const collected: string[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 10; page++) {
        const result = await service.listJobs({
          limit: 2,
          ...(cursor ? { cursor } : {}),
        });
        for (const job of result.jobs) {
          collected.push(job.id);
        }
        cursor = result.nextCursor;
        if (!cursor) break;
      }

      // No duplicates and no missing.
      expect(new Set(collected).size).toBe(collected.length);
      expect(collected).toEqual(all.jobs.map((job) => job.id));
    });
  });

  // ==========================================================================
  // Job Execution Tests
  // ==========================================================================

  describe("job execution", () => {
    test("executes job and updates status to completed", async () => {
      const job = await service.createJob({
        type: "codebase_scan",
        input: { value: 21 },
      });

      service.start();
      await waitForJobStatus(service, job.id, "completed");

      const completed = await service.getJob(job.id);
      expect(completed?.status).toBe("completed");
      expect(completed?.output).toEqual({ result: 42 });
      expect(completed?.progress.percentage).toBe(100);
      expect(completed?.actualDurationMs).toBeGreaterThan(0);
    });

    test("handles validation failure", async () => {
      const job = await service.createJob({
        type: "codebase_scan",
        input: { value: "not a number" as unknown as number },
      });

      service.start();
      await waitForJobStatus(service, job.id, "failed");

      const failed = await service.getJob(job.id);
      expect(failed?.status).toBe("failed");
      expect(failed?.error?.code).toBe("VALIDATION_ERROR");
    });

    test("fails job when handler throws", async () => {
      const job = await service.createJob({
        type: "context_compact",
        input: { shouldFail: true },
      });

      service.start();
      await waitForJobStatus(service, job.id, "failed", 10000);

      const failed = await service.getJob(job.id);
      expect(failed?.status).toBe("failed");
      expect(failed?.error?.message).toContain("Intentional failure");
    });
  });

  // ==========================================================================
  // Job Cancellation Tests
  // ==========================================================================

  describe("cancelJob", () => {
    test("cancels a pending job", async () => {
      const job = await service.createJob({
        type: "codebase_scan",
        input: { value: 1 },
      });

      const cancelled = await service.cancelJob(job.id, "Test cancellation");

      expect(cancelled.status).toBe("cancelled");
      expect(cancelled.cancellation?.reason).toBe("Test cancellation");
      expect(cancelled.cancellation?.requestedBy).toBe("user");
    });

    test("throws for non-existent job", async () => {
      await expect(service.cancelJob("non-existent")).rejects.toThrow(
        JobNotFoundError,
      );
    });

    test("returns job unchanged for already cancelled job", async () => {
      const job = await service.createJob({
        type: "codebase_scan",
        input: { value: 1 },
      });

      await service.cancelJob(job.id);
      const result = await service.cancelJob(job.id);

      expect(result.status).toBe("cancelled");
    });
  });

  test("free workers skip blocked types and sessions in priority and FIFO order", async () => {
    service = initializeJobService({
      concurrency: { global: 2, perType: { context_build: 1 }, perSession: 1 },
      timeouts: { default: 20000, perType: {} },
      retry: {
        maxAttempts: 0,
        backoffMultiplier: 1,
        initialBackoffMs: 0,
        maxBackoffMs: 0,
      },
      cleanup: { completedRetentionHours: 1, failedRetentionHours: 2 },
      // Eligible jobs must dispatch in the initial pass or when a slot opens.
      worker: { pollIntervalMs: 60000, shutdownTimeoutMs: 100 },
    });
    const release = Promise.withResolvers<void>();
    const started: string[] = [];
    const handler: JobHandler = {
      validate: async () => ({ valid: true, errors: [] }),
      execute: async (context) => {
        const name = String((context.input as { name: string }).name);
        started.push(name);
        if (name === "owner") await release.promise;
        return {};
      },
    };
    service.registerHandler("codebase_scan", handler);
    service.registerHandler("context_build", handler);
    await service.createJob({
      type: "context_build",
      sessionId: "busy",
      input: { name: "owner" },
      priority: 3,
    });
    const blocked: string[] = [];
    for (let i = 0; i < 4; i++) {
      blocked.push(
        (
          await service.createJob({
            type: "context_build",
            sessionId: "other",
            input: { name: "type-blocked" },
            priority: 3,
          })
        ).id,
      );
      blocked.push(
        (
          await service.createJob({
            type: "codebase_scan",
            sessionId: "busy",
            input: { name: "session-blocked" },
            priority: 3,
          })
        ).id,
      );
    }
    const last = await service.createJob({
      type: "codebase_scan",
      input: { name: "normal" },
      priority: 1,
    });
    await service.createJob({
      type: "codebase_scan",
      sessionId: "available",
      input: { name: "high-first" },
      priority: 2,
    });
    await service.createJob({
      type: "codebase_scan",
      input: { name: "high-second" },
      priority: 2,
    });
    service.start();
    try {
      await waitForJobStatus(service, last.id, "completed");
      expect(started).toEqual(["owner", "high-first", "high-second", "normal"]);
      for (const id of blocked)
        expect((await service.getJob(id))?.status).toBe("pending");
    } finally {
      release.resolve();
    }
    await waitForJobStatus(service, blocked.at(-1)!, "completed");
    expect(started.filter((name) => name === "type-blocked")).toHaveLength(4);
    expect(started.filter((name) => name === "session-blocked")).toHaveLength(
      4,
    );
  });

  describe("bounded execution", () => {
    beforeEach(() => {
      service = initializeJobService({
        concurrency: { global: 1, perType: {}, perSession: 1 },
        timeouts: { default: 50, perType: { codebase_scan: 2000 } },
        retry: {
          maxAttempts: 0,
          backoffMultiplier: 2,
          initialBackoffMs: 0,
          maxBackoffMs: 1000,
        },
        cleanup: { completedRetentionHours: 1, failedRetentionHours: 2 },
        // Follow-up work must start when a slot is released, without waiting
        // for the next periodic poll.
        worker: { pollIntervalMs: 60000, shutdownTimeoutMs: 100 },
      });
      service.registerHandler("codebase_scan", new TestHandler());
    });

    test("times out a noncooperative handler and releases its worker slot", async () => {
      let context: JobContext | undefined;
      let cleanupCalls = 0;
      service.registerHandler("context_build", {
        validate: async () => ({ valid: true, errors: [] }),
        execute: async (value) => {
          context = value;
          await value.updateProgress(25, 100, "Waiting on upstream");
          await value.checkpoint({ saved: true });
          return new Promise(() => {});
        },
        onCancel: async () => {
          cleanupCalls++;
          // Cleanup itself is also allowed to be noncooperative.
          return new Promise(() => {});
        },
      });
      const blocked = await service.createJob({
        type: "context_build",
        input: {},
        priority: 3,
      });
      const queued = await service.createJob({
        type: "codebase_scan",
        input: { value: 6 },
      });
      service.start();

      await waitForJobStatus(service, blocked.id, "timeout", 2000);
      await waitForJobStatus(service, queued.id, "completed", 2000);
      const timedOut = await service.getJob(blocked.id);
      expect(timedOut?.error?.code).toBe("JOB_TIMEOUT");
      expect(timedOut?.completedAt).toBeDefined();
      expect(timedOut?.progress.current).toBe(25);
      expect(timedOut?.output).toBeUndefined();
      expect((await service.getJob(queued.id))?.output).toEqual({ result: 12 });
      expect(cleanupCalls).toBe(1);
      expect(context?.isCancelled()).toBe(true);

      await expect(
        context!.updateProgress(99, 100, "Late progress"),
      ).rejects.toThrow("Job cancelled");
      await expect(context!.setStage("late stage")).rejects.toThrow(
        "Job cancelled",
      );
      await expect(context!.checkpoint({ saved: false })).rejects.toThrow(
        "Job cancelled",
      );
      expect(await service.getCheckpoint(blocked.id)).toEqual({ saved: true });
      expect((await service.getJob(blocked.id))?.progress.current).toBe(25);
    });

    test("includes input validation in the timeout boundary", async () => {
      let executeCalls = 0;
      service.registerHandler("context_build", {
        validate: async () => new Promise<ValidationResult>(() => {}),
        execute: async () => {
          executeCalls++;
          return {};
        },
      });
      const blocked = await service.createJob({
        type: "context_build",
        input: {},
        priority: 3,
      });
      const queued = await service.createJob({
        type: "codebase_scan",
        input: { value: 2 },
      });
      service.start();
      await waitForJobStatus(service, blocked.id, "timeout", 2000);
      await waitForJobStatus(service, queued.id, "completed", 2000);
      expect(executeCalls).toBe(0);
    });

    test("cancellation frees the slot and late success cannot replace the cancelled state", async () => {
      let resolve!: (value: Record<string, unknown>) => void;
      const pending = new Promise<Record<string, unknown>>((done) => {
        resolve = done;
      });
      let context: JobContext | undefined;
      service.registerHandler("codebase_scan", {
        validate: async () => ({ valid: true, errors: [] }),
        execute: async (value) => {
          if ((value.input as { blocked?: boolean }).blocked) {
            context = value;
            await value.updateProgress(10, 100, "In progress");
            return pending;
          }
          return { nextJobCompleted: true };
        },
      });
      const blocked = await service.createJob({
        type: "codebase_scan",
        input: { blocked: true },
        priority: 3,
      });
      const queued = await service.createJob({
        type: "codebase_scan",
        input: {},
      });
      service.start();
      await waitForJobStatus(service, blocked.id, "running", 2000);
      const cancelled = await service.cancelJob(blocked.id, "No longer needed");
      await waitForJobStatus(service, queued.id, "completed", 2000);

      resolve({ lateSuccess: true });
      await Bun.sleep(10);
      const result = await service.getJob(blocked.id);
      expect(result?.status).toBe("cancelled");
      expect(result?.output).toBeUndefined();
      expect(result?.completedAt?.getTime()).toBe(
        Math.floor(cancelled.completedAt!.getTime() / 1000) * 1000,
      );
      expect(result?.progress.current).toBe(10);
      await expect(
        context!.updateProgress(100, 100, "Late done"),
      ).rejects.toThrow("Job cancelled");
      expect((await service.getJob(queued.id))?.output).toEqual({
        nextJobCompleted: true,
      });
    });

    test("retries timeouts and isolates a successful retry from the old attempt", async () => {
      let resolveOld!: (value: Record<string, unknown>) => void;
      const oldResult = new Promise<Record<string, unknown>>((resolve) => {
        resolveOld = resolve;
      });
      const contexts: JobContext[] = [];
      service.registerHandler("context_build", {
        validate: async () => ({ valid: true, errors: [] }),
        execute: async (context) => {
          contexts.push(context);
          if (contexts.length === 1) return oldResult;
          await context.checkpoint({ attempt: 2 });
          return { attempt: 2 };
        },
      });
      const job = await service.createJob({ type: "context_build", input: {} });
      sqlite.run("UPDATE jobs SET retry_max_attempts = 1 WHERE id = ?", [
        job.id,
      ]);
      service.start();
      await waitForJobStatus(service, job.id, "completed", 2000);
      expect(contexts).toHaveLength(2);
      expect((await service.getJob(job.id))?.retry.attempts).toBe(1);

      resolveOld({ attempt: 1 });
      await Bun.sleep(10);
      await expect(
        contexts[0]!.updateProgress(0, 100, "Stale attempt"),
      ).rejects.toThrow("Job cancelled");
      await expect(contexts[0]!.checkpoint({ attempt: 1 })).rejects.toThrow(
        "Job cancelled",
      );
      const completed = await service.getJob(job.id);
      expect(completed?.status).toBe("completed");
      expect(completed?.output).toEqual({ attempt: 2 });
      expect(completed?.error).toBeUndefined();
      expect(completed?.progress.percentage).toBe(100);
      expect(await service.getCheckpoint(job.id)).toEqual({ attempt: 2 });
    });

    test("resumes a live paused execution without requeuing its work", async () => {
      let finish!: (value: Record<string, unknown>) => void;
      const result = new Promise<Record<string, unknown>>((resolve) => {
        finish = resolve;
      });
      let executions = 0;
      let pauses = 0;
      let resumes = 0;
      service.registerHandler("codebase_scan", {
        validate: async () => ({ valid: true, errors: [] }),
        execute: async () => {
          executions++;
          return result;
        },
        onPause: async () => {
          pauses++;
        },
        onResume: async () => {
          resumes++;
        },
      });
      const job = await service.createJob({ type: "codebase_scan", input: {} });
      service.start();
      await waitForJobStatus(service, job.id, "running", 2000);
      expect((await service.pauseJob(job.id)).status).toBe("paused");
      expect(pauses).toBe(1);
      // The live execution owns its original hooks even if future jobs use a
      // replacement handler or the type is disabled for new admissions.
      service.unregisterHandler("codebase_scan");
      expect((await service.resumeJob(job.id)).status).toBe("running");
      expect(resumes).toBe(1);

      finish({ originalExecution: true });
      await waitForJobStatus(service, job.id, "completed", 2000);
      expect(executions).toBe(1);
      expect((await service.getJob(job.id))?.output).toEqual({
        originalExecution: true,
      });
    });

    test("a late pause callback cannot overwrite cancellation", async () => {
      let finishPause!: () => void;
      const paused = new Promise<void>((resolve) => {
        finishPause = resolve;
      });
      let enteredPause!: () => void;
      const pausing = new Promise<void>((resolve) => {
        enteredPause = resolve;
      });
      service.registerHandler("codebase_scan", {
        validate: async () => ({ valid: true, errors: [] }),
        execute: async () => new Promise(() => {}),
        onPause: async () => {
          enteredPause();
          return paused;
        },
        onResume: async () => {},
      });
      const job = await service.createJob({ type: "codebase_scan", input: {} });
      service.start();
      await waitForJobStatus(service, job.id, "running", 2000);
      const pause = service.pauseJob(job.id);
      await pausing;
      await service.cancelJob(job.id);
      finishPause();
      expect((await pause).status).toBe("cancelled");
      expect((await service.getJob(job.id))?.status).toBe("cancelled");
    });

    test("unsupported live controls preserve execution state", async () => {
      service.registerHandler("codebase_scan", {
        validate: async () => ({ valid: true, errors: [] }),
        execute: async () => new Promise(() => {}),
      });
      const job = await service.createJob({ type: "codebase_scan", input: {} });
      service.start();
      await waitForJobStatus(service, job.id, "running", 2000);

      await expect(service.pauseJob(job.id)).rejects.toThrow(
        JobControlUnsupportedError,
      );
      expect((await service.getJob(job.id))?.status).toBe("running");

      // Older workers could persist a paused status for a handler that never
      // paused. Do not report a successful resume for that live execution.
      sqlite.run("UPDATE jobs SET status = 'paused' WHERE id = ?", [job.id]);
      await expect(service.resumeJob(job.id)).rejects.toThrow(
        JobControlUnsupportedError,
      );
      expect((await service.getJob(job.id))?.status).toBe("paused");
      await service.cancelJob(job.id);
    });

    test("does not strand an execution with a pause hook but no resume hook", async () => {
      let pauseCalls = 0;
      service.registerHandler("codebase_scan", {
        validate: async () => ({ valid: true, errors: [] }),
        execute: async () => new Promise(() => {}),
        onPause: async () => {
          pauseCalls++;
        },
      });
      const job = await service.createJob({ type: "codebase_scan", input: {} });
      service.start();
      await waitForJobStatus(service, job.id, "running", 2000);

      await expect(service.pauseJob(job.id)).rejects.toThrow(
        JobControlUnsupportedError,
      );
      expect(pauseCalls).toBe(0);
      expect((await service.getJob(job.id))?.status).toBe("running");
      await service.cancelJob(job.id);
    });

    test("keeps recovered paused jobs paused when their handler is unavailable", async () => {
      const job = await service.createJob({
        type: "codebase_scan",
        input: { value: 3 },
      });
      sqlite.run("UPDATE jobs SET status = 'paused' WHERE id = ?", [job.id]);
      service.unregisterHandler("codebase_scan");
      await expect(service.resumeJob(job.id)).rejects.toThrow(NoHandlerError);
      expect((await service.getJob(job.id))?.status).toBe("paused");
    });

    test("requeues a paused job with no live execution", async () => {
      const job = await service.createJob({
        type: "codebase_scan",
        input: { value: 3 },
      });
      sqlite.run("UPDATE jobs SET status = 'paused' WHERE id = ?", [job.id]);
      expect((await service.resumeJob(job.id)).status).toBe("pending");
      service.start();
      await waitForJobStatus(service, job.id, "completed", 2000);
      expect((await service.getJob(job.id))?.output).toEqual({ result: 6 });
    });

    test("stops retrying timeouts when the retry budget is exhausted", async () => {
      let attempts = 0;
      service.registerHandler("context_build", {
        validate: async () => ({ valid: true, errors: [] }),
        execute: async () => {
          attempts++;
          return new Promise(() => {});
        },
      });
      const job = await service.createJob({ type: "context_build", input: {} });
      sqlite.run("UPDATE jobs SET retry_max_attempts = 1 WHERE id = ?", [
        job.id,
      ]);
      service.start();
      await waitForJobStatus(service, job.id, "timeout", 2000);
      const result = await service.getJob(job.id);
      expect(attempts).toBe(2);
      expect(result?.retry.attempts).toBe(1);
      expect(result?.error).toMatchObject({
        code: "JOB_TIMEOUT",
        retryable: false,
      });
    });

    test("shutdown persists cancellation and does not start queued work", async () => {
      service.registerHandler("codebase_scan", {
        validate: async () => ({ valid: true, errors: [] }),
        execute: async () => new Promise(() => {}),
      });
      const running = await service.createJob({
        type: "codebase_scan",
        input: {},
        priority: 3,
      });
      const queued = await service.createJob({
        type: "codebase_scan",
        input: {},
      });
      service.start();
      await waitForJobStatus(service, running.id, "running", 2000);
      await service.stop();
      expect((await service.getJob(running.id))?.status).toBe("cancelled");
      expect((await service.getJob(queued.id))?.status).toBe("pending");
    });
  });

  // ==========================================================================
  // Job Retry Tests
  // ==========================================================================

  describe("automatic retry backoff", () => {
    test("does not start retry before retryNextAt", async () => {
      await service.stop();
      _clearJobService();
      service = initializeJobService({
        concurrency: { global: 3, perType: {}, perSession: 2 },
        timeouts: { default: 5000, perType: {} },
        retry: {
          maxAttempts: 2,
          backoffMultiplier: 2,
          initialBackoffMs: 1000,
          maxBackoffMs: 2000,
        },
        cleanup: { completedRetentionHours: 1, failedRetentionHours: 2 },
        worker: { pollIntervalMs: 50, shutdownTimeoutMs: 1000 },
      });
      service.registerHandler("codebase_scan", new TestHandler());
      service.registerHandler("context_build", new SlowHandler());
      service.registerHandler("context_compact", new FailingHandler());

      const job = await service.createJob({
        type: "context_compact",
        input: { shouldFail: true },
      });

      service.start();
      await waitForRetryAttempts(service, job.id, 1, 5000);

      const first = await service.getJob(job.id);
      expect(first?.status).toBe("pending");
      expect(first?.retry.nextRetryAt).toBeDefined();

      await Bun.sleep(200);
      const mid = await service.getJob(job.id);
      expect(mid?.retry.attempts).toBe(1);
      expect(mid?.status).toBe("pending");
    });
  });

  describe("retryJob", () => {
    test("preserves a cancelled job when its handler was unregistered", async () => {
      const job = await service.createJob({
        type: "codebase_scan",
        input: { value: 7 },
      });
      await service.cancelJob(job.id, "Operator cancelled");
      service.unregisterHandler("codebase_scan");
      await expect(service.retryJob(job.id)).rejects.toThrow(NoHandlerError);
      const unchanged = await service.getJob(job.id);
      expect(unchanged?.status).toBe("cancelled");
      expect(unchanged?.cancellation?.reason).toBe("Operator cancelled");
    });

    test("retries a failed job", async () => {
      const job = await service.createJob({
        type: "context_compact",
        input: { shouldFail: true },
      });

      service.start();
      await waitForJobStatus(service, job.id, "failed", 10000);

      // Now retry it
      const retried = await service.retryJob(job.id);
      expect(retried.status).toBe("pending");
      expect(retried.error).toBeUndefined();
    });

    test("throws for non-existent job", async () => {
      await expect(service.retryJob("non-existent")).rejects.toThrow(
        JobNotFoundError,
      );
    });

    test("throws for job in non-terminal state", async () => {
      const job = await service.createJob({
        type: "codebase_scan",
        input: { value: 1 },
      });

      await expect(service.retryJob(job.id)).rejects.toThrow(/Cannot retry/);
    });
  });

  // ==========================================================================
  // Job Output Tests
  // ==========================================================================

  describe("getJobOutput", () => {
    test("returns output for completed job", async () => {
      const job = await service.createJob({
        type: "codebase_scan",
        input: { value: 10 },
      });

      service.start();
      await waitForJobStatus(service, job.id, "completed");

      const output = await service.getJobOutput(job.id);
      expect(output).toEqual({ result: 20 });
    });

    test("returns null for job without output", async () => {
      const job = await service.createJob({
        type: "codebase_scan",
        input: { value: 1 },
      });

      const output = await service.getJobOutput(job.id);
      expect(output).toBeNull();
    });

    test("throws for non-existent job", async () => {
      await expect(service.getJobOutput("non-existent")).rejects.toThrow(
        JobNotFoundError,
      );
    });
  });

  // ==========================================================================
  // Job Logs Tests
  // ==========================================================================

  describe("getJobLogs", () => {
    test("returns logs for job", async () => {
      const job = await service.createJob({
        type: "codebase_scan",
        input: { value: 5 },
      });

      service.start();
      await waitForJobStatus(service, job.id, "completed");

      const logs = await service.getJobLogs(job.id);
      expect(logs.length).toBeGreaterThan(0);
      expect(logs.some((l) => l.level === "info")).toBe(true);
    });

    test("returns empty array for job with no logs", async () => {
      const job = await service.createJob({
        type: "codebase_scan",
        input: { value: 1 },
      });

      const logs = await service.getJobLogs(job.id);
      expect(logs).toEqual([]);
    });
  });

  // ==========================================================================
  // Concurrency Tests
  // ==========================================================================

  describe("concurrency limits", () => {
    test("respects global concurrency limit", async () => {
      // Create more jobs than the concurrency limit
      const jobIds: string[] = [];
      for (let i = 0; i < 5; i++) {
        const job = await service.createJob({
          type: "context_build",
          input: { delayMs: 200 },
        });
        jobIds.push(job.id);
      }

      service.start();

      // Wait a bit for processing to start
      await Bun.sleep(100);

      // Check that not all jobs are running at once
      const result = await service.listJobs({ status: "running" });
      expect(result.jobs.length).toBeLessThanOrEqual(3); // global limit is 3
    });
  });
});
