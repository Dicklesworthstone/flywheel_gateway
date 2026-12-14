import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { hostname } from "node:os";
import { sqlite } from "../db/connection";
import { JobOwnershipError, JobService } from "../services/job.service";
import { exitMaintenance } from "../services/maintenance.service";
import type {
  JobContext,
  JobHandler,
  JobQueueConfig,
} from "../types/job.types";
import { resetHub } from "../ws/hub";

const services: JobService[] = [];
const releaseHandlers: (() => void)[] = [];

function worker(options: { timeoutMs?: number; maxAttempts?: number } = {}) {
  const config: JobQueueConfig = {
    concurrency: { global: 1, perType: {}, perSession: 1 },
    timeouts: {
      default: options.timeoutMs ?? 4_000,
      perType: { codebase_scan: 4_000 },
    },
    retry: {
      maxAttempts: options.maxAttempts ?? 1,
      backoffMultiplier: 1,
      initialBackoffMs: 0,
      maxBackoffMs: 0,
    },
    cleanup: { completedRetentionHours: 1, failedRetentionHours: 1 },
    worker: { pollIntervalMs: 20, shutdownTimeoutMs: 50 },
  };
  const service = new JobService(config);
  services.push(service);
  return service;
}

function deferred<T>(fallback: T) {
  const result = Promise.withResolvers<T>();
  releaseHandlers.push(() => result.resolve(fallback));
  return result;
}

async function until(
  description: string,
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 4_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline)
      throw new Error(`Timed out waiting for ${description}`);
    await Bun.sleep(10);
  }
}

async function status(service: JobService, id: string, expected: string) {
  await until(
    `${id} to become ${expected}`,
    async () => (await service.getJob(id))?.status === expected,
  );
}

function owner(id: string) {
  return sqlite
    .query<{ owner: string | null }, [string]>(
      "SELECT execution_owner AS owner FROM jobs WHERE id = ?",
    )
    .get(id)?.owner;
}

function occupiedSlots() {
  return sqlite
    .query<{ count: number }, []>(
      "SELECT count(*) AS count FROM jobs WHERE execution_owner IS NOT NULL",
    )
    .get()!.count;
}

function events(id: string) {
  return sqlite
    .query<
      {
        event_type: string;
        payload_json: string;
        attempts: number;
        delivered_at: number | null;
      },
      [string]
    >(
      "SELECT event_type, payload_json, attempts, delivered_at FROM job_event_outbox WHERE job_id = ? ORDER BY sequence",
    )
    .all(id);
}

function eventTypes(id: string) {
  return events(id).map((event) => event.event_type);
}

function fault(
  type: string,
  enabled: boolean,
  errorCode: string | null = null,
) {
  if (!enabled) {
    sqlite
      .query("DELETE FROM lifecycle_test_fault WHERE event_type = ?")
      .run(type);
    return;
  }
  sqlite
    .query(
      "INSERT INTO lifecycle_test_fault (event_type, error_code) VALUES (?, ?) ON CONFLICT(event_type) DO UPDATE SET error_code = excluded.error_code",
    )
    .run(type, errorCode);
}

function receiptFault(enabled: boolean) {
  sqlite
    .query("UPDATE lifecycle_test_delivery_fault SET enabled = ?")
    .run(enabled ? 1 : 0);
}

beforeEach(() => {
  exitMaintenance();
  resetHub();
  sqlite.exec(`CREATE TEMP TABLE IF NOT EXISTS lifecycle_test_fault (event_type TEXT PRIMARY KEY, error_code TEXT);
    CREATE TEMP TABLE IF NOT EXISTS lifecycle_test_delivery_fault (enabled INTEGER NOT NULL);
    DELETE FROM lifecycle_test_fault;
    DELETE FROM lifecycle_test_delivery_fault;
    INSERT INTO lifecycle_test_delivery_fault VALUES (0);
    CREATE TEMP TRIGGER IF NOT EXISTS fail_lifecycle_test_admission
      BEFORE INSERT ON job_event_outbox
      WHEN EXISTS (SELECT 1 FROM lifecycle_test_fault WHERE event_type = NEW.event_type
        AND (error_code IS NULL OR error_code = json_extract(NEW.payload_json, '$.error.code')))
      BEGIN SELECT RAISE(ABORT, 'injected lifecycle event admission failure'); END;
    CREATE TEMP TRIGGER IF NOT EXISTS fail_lifecycle_test_receipt
      BEFORE UPDATE OF jobs_delivered_at ON job_event_outbox
      WHEN (SELECT enabled FROM lifecycle_test_delivery_fault) = 1
      BEGIN SELECT RAISE(ABORT, 'injected lifecycle delivery receipt failure'); END;
    DELETE FROM job_event_outbox;
    DELETE FROM job_logs;
    DELETE FROM jobs;
    DELETE FROM ws_event_log;`);
});

afterEach(async () => {
  // Release faults and real handler barriers before asking workers to drain.
  sqlite.exec(
    "DELETE FROM lifecycle_test_fault; UPDATE lifecycle_test_delivery_fault SET enabled = 0;",
  );
  for (const release of releaseHandlers.splice(0)) release();
  for (const service of services.splice(0)) {
    const deadline = Date.now() + 4_000;
    for (;;) {
      try {
        await service.stop();
        break;
      } catch (error) {
        if (Date.now() >= deadline) throw error;
        await Bun.sleep(20);
      }
    }
  }
  exitMaintenance();
  resetHub();
});

describe("job lifecycle transaction integration", () => {
  test("rolls back creation and ownership admission before invoking the handler", async () => {
    const service = worker();
    let validations = 0;
    let executions = 0;
    service.registerHandler("codebase_scan", {
      validate: async () => {
        validations++;
        return { valid: true, errors: [] };
      },
      execute: async () => {
        executions++;
        return { saved: true };
      },
    });
    fault("job.created", true);
    await expect(
      service.createJob({ type: "codebase_scan", input: {} }),
    ).rejects.toThrow("injected lifecycle event admission failure");
    expect(sqlite.query("SELECT id FROM jobs").all()).toHaveLength(0);
    expect(sqlite.query("SELECT id FROM job_event_outbox").all()).toHaveLength(
      0,
    );
    fault("job.created", false);
    const job = await service.createJob({ type: "codebase_scan", input: {} });
    fault("job.started", true);
    service.start();
    await Bun.sleep(70);
    expect((await service.getJob(job.id))?.status).toBe("pending");
    expect(owner(job.id)).toBeNull();
    expect(validations).toBe(0);
    expect(executions).toBe(0);
    expect(eventTypes(job.id)).toEqual(["job.created"]);
    fault("job.started", false);
    await status(service, job.id, "completed");
    expect(validations).toBe(1);
    expect(executions).toBe(1);
    expect(eventTypes(job.id)).toEqual([
      "job.created",
      "job.started",
      "job.completed",
    ]);
  });

  test("rolls back cancellation and manual retry without signalling or replaying work", async () => {
    const service = worker();
    const operation = deferred<Record<string, unknown>>({ settled: true });
    let context: JobContext | undefined;
    let executions = 0;
    let cleanups = 0;
    service.registerHandler("codebase_scan", {
      validate: async () => ({ valid: true, errors: [] }),
      execute: async (value) => {
        executions++;
        context = value;
        return executions === 1 ? operation.promise : { attempt: executions };
      },
      onCancel: async () => {
        cleanups++;
      },
    });
    const job = await service.createJob({ type: "codebase_scan", input: {} });
    service.start();
    await until("the live handler", () => context !== undefined);
    const originalOwner = owner(job.id);
    fault("job.cancelled", true);
    await expect(
      service.cancelJob(job.id, "Operator cancellation"),
    ).rejects.toThrow("injected lifecycle event admission failure");
    expect((await service.getJob(job.id))?.status).toBe("running");
    expect(owner(job.id)).toBe(originalOwner);
    expect(context!.isCancelled()).toBe(false);
    expect(cleanups).toBe(0);
    expect(eventTypes(job.id)).toEqual(["job.created", "job.started"]);
    fault("job.cancelled", false);
    expect(
      (await service.cancelJob(job.id, "Operator cancellation")).status,
    ).toBe("cancelled");
    await until("cancellation cleanup", () => cleanups === 1);
    operation.resolve({ lateSuccess: true });
    await until("cancelled ownership to settle", () => owner(job.id) === null);
    fault("job.retrying", true);
    await expect(service.retryJob(job.id)).rejects.toThrow(
      "injected lifecycle event admission failure",
    );
    expect((await service.getJob(job.id))?.status).toBe("cancelled");
    expect(executions).toBe(1);
    expect(eventTypes(job.id)).toEqual([
      "job.created",
      "job.started",
      "job.cancelled",
    ]);
    fault("job.retrying", false);
    await service.retryJob(job.id);
    await status(service, job.id, "completed");
    expect(executions).toBe(2);
    expect((await service.getJob(job.id))?.output).toEqual({ attempt: 2 });
    expect(eventTypes(job.id)).toEqual([
      "job.created",
      "job.started",
      "job.cancelled",
      "job.retrying",
      "job.started",
      "job.completed",
    ]);
  });

  for (const recovery of ["manual", "retry", "exhausted"] as const) {
    test(`rolls back ${recovery} recovery with its lifecycle event and preserves the checkpoint`, async () => {
      const service = worker({ maxAttempts: recovery === "exhausted" ? 0 : 1 });
      let executions = 0;
      service.registerHandler("codebase_scan", {
        ...(recovery !== "manual" && { recovery: "retry" as const }),
        validate: async () => ({ valid: true, errors: [] }),
        execute: async () => {
          executions++;
          return { recovered: true };
        },
      });
      const job = await service.createJob({ type: "codebase_scan", input: {} });
      const deadOwner = JSON.stringify({
        processId: "previous-lifecycle-test-process",
        pid: process.pid,
        hostname: hostname(),
        attemptId: crypto.randomUUID(),
      });
      sqlite
        .query(
          "UPDATE jobs SET status = 'running', execution_owner = ?, checkpoint_state = ? WHERE id = ?",
        )
        .run(deadOwner, JSON.stringify({ cursor: 31 }), job.id);
      const type =
        recovery === "manual"
          ? "job.paused"
          : recovery === "retry"
            ? "job.retrying"
            : "job.failed";
      fault(type, true);
      expect(() => service.start()).toThrow(
        "injected lifecycle event admission failure",
      );
      expect((await service.getJob(job.id))?.status).toBe("running");
      expect(owner(job.id)).toBe(deadOwner);
      expect((await service.getJob(job.id))?.retry.attempts).toBe(0);
      expect(eventTypes(job.id)).toEqual(["job.created"]);
      fault(type, false);
      service.start();
      await status(
        service,
        job.id,
        recovery === "manual"
          ? "paused"
          : recovery === "retry"
            ? "completed"
            : "failed",
      );
      expect(owner(job.id)).toBeNull();
      expect(await service.getCheckpoint(job.id)).toEqual({ cursor: 31 });
      expect(executions).toBe(recovery === "retry" ? 1 : 0);
      expect(eventTypes(job.id).filter((event) => event === type)).toHaveLength(
        1,
      );
    });
  }

  test("retains a completed outcome through repeated admission failures without repeating side effects", async () => {
    const service = worker();
    const calls: string[] = [];
    let handlerFinishedAt = 0;
    service.registerHandler("codebase_scan", {
      validate: async () => ({ valid: true, errors: [] }),
      execute: async (context) => {
        const label = String((context.input as { label: string }).label);
        calls.push(label);
        if (label === "first") handlerFinishedAt = Date.now();
        return { saved: label };
      },
    });
    const first = await service.createJob({
      type: "codebase_scan",
      input: { label: "first" },
      priority: 3,
    });
    const queued = await service.createJob({
      type: "codebase_scan",
      input: { label: "queued" },
    });
    fault("job.completed", true);
    const workerStartedAt = Date.now();
    service.start();
    await until("completed handler side effect", () => handlerFinishedAt > 0);
    await Bun.sleep(20);
    const observedFinishedBy = Date.now();
    const originalOwner = owner(first.id);
    // The initial admission and retries at 250ms and 750ms all fail.
    await Bun.sleep(800);
    expect(calls).toEqual(["first"]);
    expect((await service.getJob(first.id))?.status).toBe("running");
    expect((await service.getJob(first.id))?.retry.attempts).toBe(0);
    expect((await service.getJob(queued.id))?.status).toBe("pending");
    expect(owner(first.id)).toBe(originalOwner);
    expect(occupiedSlots()).toBe(1);
    expect(eventTypes(first.id)).toEqual(["job.created", "job.started"]);
    fault("job.completed", false);
    await status(service, first.id, "completed");
    await status(service, queued.id, "completed");
    const saved = await service.getJob(first.id);
    expect(saved?.output).toEqual({ saved: "first" });
    expect(saved?.error).toBeUndefined();
    expect(saved!.actualDurationMs).toBeLessThanOrEqual(
      observedFinishedBy - workerStartedAt,
    );
    expect(saved!.completedAt!.getTime()).toBeGreaterThanOrEqual(
      Math.floor(handlerFinishedAt / 1_000) * 1_000,
    );
    expect(saved!.completedAt!.getTime()).toBeLessThanOrEqual(
      Math.floor(observedFinishedBy / 1_000) * 1_000,
    );
    expect(calls).toEqual(["first", "queued"]);
    expect(eventTypes(first.id)).toEqual([
      "job.created",
      "job.started",
      "job.completed",
    ]);
    expect(occupiedSlots()).toBe(0);
  }, 10_000);

  test("freezes the captured result while its completion transaction is retried", async () => {
    const service = worker();
    const output = { saved: { value: "original" } };
    let executions = 0;
    service.registerHandler("codebase_scan", {
      validate: async () => ({ valid: true, errors: [] }),
      execute: async () => {
        executions++;
        return output;
      },
    });
    const job = await service.createJob({ type: "codebase_scan", input: {} });
    fault("job.completed", true);
    service.start();
    await until("handler return", () => executions === 1);
    await Bun.sleep(20);
    output.saved.value = "mutated after completion";
    fault("job.completed", false);
    await status(service, job.id, "completed");
    expect(executions).toBe(1);
    expect((await service.getJob(job.id))?.output).toEqual({
      saved: { value: "original" },
    });
    const completed = events(job.id).find(
      (event) => event.event_type === "job.completed",
    )!;
    expect(JSON.parse(completed.payload_json).output).toEqual({
      saved: { value: "original" },
    });
  });

  test("records unserializable completed results as non-retryable without repeating external effects", async () => {
    const service = worker({ maxAttempts: 2 });
    let executions = 0;
    const output: Record<string, unknown> = {};
    output["self"] = output;
    service.registerHandler("codebase_scan", {
      validate: async () => ({ valid: true, errors: [] }),
      execute: async () => {
        executions++;
        return output;
      },
    });
    const job = await service.createJob({ type: "codebase_scan", input: {} });
    service.start();
    await status(service, job.id, "failed");
    await Bun.sleep(100);
    const saved = await service.getJob(job.id);
    expect(executions).toBe(1);
    expect(saved?.retry.attempts).toBe(0);
    expect(saved?.output).toBeUndefined();
    expect(saved?.error).toMatchObject({
      code: "JOB_RESULT_INVALID",
      retryable: false,
    });
    expect(owner(job.id)).toBeNull();
    expect(eventTypes(job.id)).toEqual([
      "job.created",
      "job.started",
      "job.failed",
    ]);
  });

  test("waits for timeout persistence, operation cleanup and retry persistence before another attempt", async () => {
    const service = worker({ timeoutMs: 60 });
    const other = worker({ timeoutMs: 60 });
    const operation = deferred<Record<string, unknown>>({ old: true });
    const cleanup = deferred<void>(undefined);
    let attempts = 0;
    let cleanups = 0;
    let queuedCalls = 0;
    let originalContext: JobContext | undefined;
    const handler: JobHandler = {
      recovery: "retry",
      validate: async () => ({ valid: true, errors: [] }),
      execute: async (context) => {
        attempts++;
        if (attempts === 1) {
          originalContext = context;
          return operation.promise;
        }
        return { attempt: attempts };
      },
      onCancel: async () => {
        cleanups++;
        return cleanup.promise;
      },
    };
    for (const candidate of [service, other]) {
      candidate.registerHandler("context_build", handler);
      candidate.registerHandler("codebase_scan", {
        validate: async () => ({ valid: true, errors: [] }),
        execute: async () => {
          queuedCalls++;
          return { queued: true };
        },
      });
    }
    const job = await service.createJob({
      type: "context_build",
      input: {},
      priority: 3,
    });
    const queued = await service.createJob({
      type: "codebase_scan",
      input: {},
    });
    fault("job.failed", true);
    service.start();
    await until("timeout cleanup to start", () => cleanups === 1);
    await Bun.sleep(280);
    expect((await service.getJob(job.id))?.status).toBe("running");
    expect(attempts).toBe(1);
    expect(occupiedSlots()).toBe(1);
    expect(eventTypes(job.id)).toEqual(["job.created", "job.started"]);
    fault("job.failed", false);
    await status(service, job.id, "timeout");
    other.start();
    operation.resolve({ ignoredLateSuccess: true });
    await Bun.sleep(30);
    expect(attempts).toBe(1);
    expect(queuedCalls).toBe(0);
    await expect(other.retryJob(job.id)).rejects.toThrow(JobOwnershipError);
    fault("job.retrying", true);
    cleanup.resolve();
    await Bun.sleep(300);
    expect((await service.getJob(job.id))?.status).toBe("timeout");
    expect((await service.getJob(job.id))?.retry.attempts).toBe(0);
    expect((await service.getJob(queued.id))?.status).toBe("pending");
    expect(attempts).toBe(1);
    expect(occupiedSlots()).toBe(1);
    fault("job.retrying", false);
    await status(service, job.id, "completed");
    await status(service, queued.id, "completed");
    expect(attempts).toBe(2);
    expect(cleanups).toBe(1);
    expect(queuedCalls).toBe(1);
    expect((await service.getJob(job.id))?.retry.attempts).toBe(1);
    expect((await service.getJob(job.id))?.output).toEqual({ attempt: 2 });
    expect(eventTypes(job.id)).toEqual([
      "job.created",
      "job.started",
      "job.failed",
      "job.retrying",
      "job.started",
      "job.completed",
    ]);
    await expect(
      originalContext!.updateProgress(99, 100, "stale callback"),
    ).rejects.toThrow("Job cancelled");
  }, 10_000);

  test("a remote cancellation wins over retained completion and an old callback cannot clear a newer owner", async () => {
    const service = worker();
    const other = worker();
    const replacement = deferred<Record<string, unknown>>({
      replacement: true,
    });
    let attempts = 0;
    const handler: JobHandler = {
      validate: async () => ({ valid: true, errors: [] }),
      execute: async () =>
        ++attempts === 1 ? { oldResult: true } : replacement.promise,
    };
    service.registerHandler("codebase_scan", handler);
    other.registerHandler("codebase_scan", handler);
    const job = await service.createJob({ type: "codebase_scan", input: {} });
    fault("job.completed", true);
    service.start();
    await until("the original completed operation", () => attempts === 1);
    await Bun.sleep(20);
    const originalOwner = owner(job.id);
    other.start();
    expect((await other.cancelJob(job.id, "Cancellation wins")).status).toBe(
      "cancelled",
    );
    await until(
      "fenced old finalization to release its owner",
      () => owner(job.id) === null,
    );
    expect(eventTypes(job.id)).toEqual([
      "job.created",
      "job.started",
      "job.cancelled",
    ]);
    await other.retryJob(job.id);
    await until("the replacement execution", () => attempts === 2);
    const replacementOwner = owner(job.id);
    expect(replacementOwner).not.toBe(originalOwner);
    expect(replacementOwner).not.toBeNull();
    await Bun.sleep(550);
    expect(owner(job.id)).toBe(replacementOwner);
    expect((await other.getJob(job.id))?.status).toBe("running");
    expect(eventTypes(job.id)).not.toContain("job.completed");
    fault("job.completed", false);
    replacement.resolve({ replacement: true });
    await status(other, job.id, "completed");
    expect((await other.getJob(job.id))?.output).toEqual({ replacement: true });
    expect(attempts).toBe(2);
    expect(eventTypes(job.id)).toEqual([
      "job.created",
      "job.started",
      "job.cancelled",
      "job.retrying",
      "job.started",
      "job.completed",
    ]);
  });

  test("failing shutdown stops event delivery without discarding a captured outcome or admitting queued work", async () => {
    const service = worker();
    const calls: string[] = [];
    service.registerHandler("codebase_scan", {
      validate: async () => ({ valid: true, errors: [] }),
      execute: async (context) => {
        const name = String((context.input as { name: string }).name);
        calls.push(name);
        return { saved: name };
      },
    });
    receiptFault(true);
    const job = await service.createJob({
      type: "codebase_scan",
      input: { name: "first" },
      priority: 3,
    });
    const queued = await service.createJob({
      type: "codebase_scan",
      input: { name: "queued" },
    });
    fault("job.completed", true);
    service.start();
    await until(
      "completed operation waiting for storage",
      () => calls.length === 1,
    );
    await Bun.sleep(20);
    const originalOwner = owner(job.id);
    await expect(service.stop()).rejects.toThrow(
      "outcomes are awaiting persistence",
    );
    const attemptsAfterStop = events(job.id).reduce(
      (sum, event) => sum + event.attempts,
      0,
    );
    await Bun.sleep(700);
    expect(events(job.id).reduce((sum, event) => sum + event.attempts, 0)).toBe(
      attemptsAfterStop,
    );
    expect(owner(job.id)).toBe(originalOwner);
    expect((await service.getJob(queued.id))?.status).toBe("pending");
    expect(calls).toEqual(["first"]);
    expect(eventTypes(job.id)).not.toContain("job.cancelled");
    receiptFault(false);
    fault("job.completed", false);
    await status(service, job.id, "completed");
    expect((await service.getJob(job.id))?.output).toEqual({ saved: "first" });
    expect((await service.getJob(queued.id))?.status).toBe("pending");
    expect(calls).toEqual(["first"]);
    service.start();
    service.start();
    await status(service, queued.id, "completed");
    expect(calls).toEqual(["first", "queued"]);
    expect(eventTypes(job.id)).toEqual([
      "job.created",
      "job.started",
      "job.completed",
    ]);
  }, 10_000);

  test("cleanup failure evidence and its notification commit together while capacity remains owned", async () => {
    const service = worker({ timeoutMs: 60 });
    const operation = deferred<Record<string, unknown>>({ settled: true });
    let executions = 0;
    service.registerHandler("context_build", {
      recovery: "retry",
      validate: async () => ({ valid: true, errors: [] }),
      execute: async () => {
        executions++;
        return operation.promise;
      },
      onCancel: async () => {
        throw new Error("Upstream termination failed");
      },
    });
    service.registerHandler("codebase_scan", {
      validate: async () => ({ valid: true, errors: [] }),
      execute: async () => ({ queued: true }),
    });
    const job = await service.createJob({
      type: "context_build",
      input: {},
      priority: 3,
    });
    const queued = await service.createJob({
      type: "codebase_scan",
      input: {},
    });
    fault("job.failed", true, "JOB_CLEANUP_FAILED");
    service.start();
    await status(service, job.id, "timeout");
    const originalOwner = owner(job.id);
    operation.resolve({ ignored: true });
    await Bun.sleep(300);
    expect((await service.getJob(job.id))?.error?.code).toBe("JOB_TIMEOUT");
    expect(eventTypes(job.id)).toEqual([
      "job.created",
      "job.started",
      "job.failed",
    ]);
    expect(owner(job.id)).toBe(originalOwner);
    expect((await service.getJob(queued.id))?.status).toBe("pending");
    fault("job.failed", false);
    await until(
      "durable cleanup failure evidence",
      async () =>
        (await service.getJob(job.id))?.error?.code === "JOB_CLEANUP_FAILED",
    );
    expect(owner(job.id)).toBe(originalOwner);
    expect(occupiedSlots()).toBe(1);
    expect((await service.getJob(queued.id))?.status).toBe("pending");
    expect(executions).toBe(1);
    expect((await service.getJob(job.id))?.error?.retryable).toBe(false);
    await expect(service.retryJob(job.id)).rejects.toThrow(JobOwnershipError);
    const failures = events(job.id).filter(
      (event) => event.event_type === "job.failed",
    );
    expect(failures).toHaveLength(2);
    expect(JSON.parse(failures[1]!.payload_json)).toMatchObject({
      requiresReview: true,
      willRetry: false,
      error: { code: "JOB_CLEANUP_FAILED", retryable: false },
    });
  });
});
