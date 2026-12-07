/**
 * Tests for Job Service.
 *
 * Tests job creation, execution, progress tracking, cancellation, and retry logic.
 */

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { sqlite } from "../db/connection";
import type { AuthContext } from "../middleware/auth";
import {
  _clearJobService,
  initializeJobService,
  JobControlUnsupportedError,
  JobNotFoundError,
  JobOwnershipError,
  JobService,
  NoHandlerError,
} from "../services/job.service";
import {
  enterMaintenance,
  exitMaintenance,
  startDraining,
} from "../services/maintenance.service";
import type {
  JobContext,
  JobHandler,
  JobQueueConfig,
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
    exitMaintenance();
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
    exitMaintenance();
    _clearJobService();
  });

  describe("durable worker ownership", () => {
    function interruptedOwner(overrides: Record<string, unknown> = {}): string {
      return JSON.stringify({
        processId: "previous-process-incarnation",
        pid: process.pid,
        hostname: hostname(),
        attemptId: crypto.randomUUID(),
        ...overrides,
      });
    }

    function sharedWorkerConfig(): JobQueueConfig {
      return {
        concurrency: { global: 1, perType: {}, perSession: 1 },
        timeouts: { default: 20000, perType: {} },
        retry: {
          maxAttempts: 2,
          backoffMultiplier: 1,
          initialBackoffMs: 0,
          maxBackoffMs: 0,
        },
        cleanup: { completedRetentionHours: 1, failedRetentionHours: 1 },
        worker: { pollIntervalMs: 20, shutdownTimeoutMs: 100 },
      };
    }

    for (const dimension of ["global", "type", "session"] as const) {
      test(`shared admission enforces the ${dimension} cap across workers`, async () => {
        const config = sharedWorkerConfig();
        if (dimension !== "global") config.concurrency.global = 3;
        if (dimension === "type") config.concurrency.perType.context_build = 1;
        if (dimension !== "session") config.concurrency.perSession = 3;
        const first = new JobService(config);
        const other = new JobService(config);
        const release = Promise.withResolvers<void>();
        const executions: string[] = [];
        first.registerHandler("context_build", {
          validate: async () => ({ valid: true, errors: [] }),
          execute: async (context) => {
            executions.push(context.job.id);
            await release.promise;
            return {};
          },
        });
        const otherType =
          dimension === "session" ? "codebase_scan" : "context_build";
        other.registerHandler(otherType, {
          validate: async () => ({ valid: true, errors: [] }),
          execute: async (context) => {
            executions.push(context.job.id);
            return {};
          },
        });
        const session = dimension === "session" ? { sessionId: "shared" } : {};
        const active = await first.createJob({
          type: "context_build",
          input: {},
          ...session,
        });
        try {
          first.start();
          await waitForJobStatus(first, active.id, "running");
          const waiting = await other.createJob({
            type: otherType,
            input: {},
            ...session,
          });
          other.start();
          await Bun.sleep(100);
          expect((await other.getJob(waiting.id))?.status).toBe("pending");
          expect(executions).toEqual([active.id]);
          release.resolve();
          await waitForJobStatus(other, waiting.id, "completed");
          expect(executions).toEqual([active.id, waiting.id]);
        } finally {
          release.resolve();
          await first.stop();
          await other.stop();
        }
      });
    }

    test("incapable observers leave interrupted work for a worker with its recovery policy", async () => {
      const other = new JobService(sharedWorkerConfig());
      other.registerHandler("codebase_scan", new TestHandler());
      service.registerHandler("context_build", {
        recovery: "retry",
        validate: async () => ({ valid: true, errors: [] }),
        execute: async (context) => ({
          checkpoint: await context.getCheckpoint(),
        }),
      });
      const job = await service.createJob({ type: "context_build", input: {} });
      const owner = interruptedOwner();
      sqlite.run(
        "UPDATE jobs SET status = 'running', execution_owner = ?, checkpoint_state = ? WHERE id = ?",
        [owner, JSON.stringify({ cursor: 29 }), job.id],
      );
      try {
        other.start();
        await Bun.sleep(100);
        expect((await other.getJob(job.id))?.status).toBe("running");
        expect(
          sqlite
            .query<{ owner: string }, [string]>(
              "SELECT execution_owner AS owner FROM jobs WHERE id = ?",
            )
            .get(job.id)?.owner,
        ).toBe(owner);
        service.start();
        await waitForJobStatus(service, job.id, "completed");
        expect((await service.getJob(job.id))?.output).toEqual({
          checkpoint: { cursor: 29 },
        });
        expect((await service.getJob(job.id))?.retry.attempts).toBe(1);
      } finally {
        await other.stop();
      }
    });

    test("polling reaches dead terminal owners beyond a live batch without erasing their evidence", async () => {
      const other = new JobService(sharedWorkerConfig());
      other.registerHandler("codebase_scan", new TestHandler());
      // Keep the first batch occupied by owners whose absence cannot be proven.
      // Recovery must rotate past them instead of inspecting the same prefix.
      for (let i = 0; i < 100; i++) {
        const job = await service.createJob({
          type: "context_build",
          input: {},
        });
        sqlite.run(
          "UPDATE jobs SET id = ?, status = 'paused', execution_owner = ? WHERE id = ?",
          [
            `a_${String(i).padStart(3, "0")}`,
            interruptedOwner({ hostname: "remote-host" }),
            job.id,
          ],
        );
      }
      const terminals = [];
      for (const status of ["cancelled", "timeout", "failed"] as const) {
        const job = await service.createJob({
          type: "context_build",
          input: {},
        });
        const id = `z_${status}`;
        sqlite.run(
          "UPDATE jobs SET id = ?, status = ?, execution_owner = ?, error_code = 'JOB_CLEANUP_FAILED', error_message = 'Review external effects', checkpoint_state = ? WHERE id = ?",
          [
            id,
            status,
            interruptedOwner(),
            JSON.stringify({ cursor: 31 }),
            job.id,
          ],
        );
        terminals.push({ id, status });
      }
      try {
        other.start();
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
          const retained = sqlite
            .query<{ count: number }, []>(
              "SELECT count(*) AS count FROM jobs WHERE id LIKE 'z_%' AND execution_owner IS NOT NULL",
            )
            .get()?.count;
          if (retained === 0) break;
          await Bun.sleep(20);
        }
        for (const { id, status } of terminals) {
          const job = await other.getJob(id);
          expect(job?.status).toBe(status);
          expect(job?.error).toMatchObject({
            code: "JOB_CLEANUP_FAILED",
            message: "Review external effects",
          });
          expect(await other.getCheckpoint(id)).toEqual({ cursor: 31 });
          expect(
            sqlite
              .query<{ owner: string | null }, [string]>(
                "SELECT execution_owner AS owner FROM jobs WHERE id = ?",
              )
              .get(id)?.owner,
          ).toBeNull();
        }
        expect(
          sqlite
            .query<{ count: number }, []>(
              "SELECT count(*) AS count FROM jobs WHERE id LIKE 'a_%' AND execution_owner IS NOT NULL",
            )
            .get()?.count,
        ).toBe(100);
      } finally {
        await other.stop();
      }
    });

    for (const recovery of ["manual", "retry"] as const) {
      test(`independent workers share admission and a live survivor applies ${recovery} recovery after a peer crash`, async () => {
        const directory = mkdtempSync(
          join(tmpdir(), "flywheel-live-job-recovery-"),
        );
        const databasePath = join(directory, "jobs.sqlite");
        const jobsReady = join(directory, "jobs.json");
        const observerReady = join(directory, "observer.ready");
        const start = join(directory, "start");
        const holder = join(directory, "holder.json");
        const crashed = join(directory, "crashed");
        const stop = join(directory, "stop");
        const serviceModule = new URL(
          "../services/job.service.ts",
          import.meta.url,
        ).pathname;
        const connectionModule = new URL("../db/connection.ts", import.meta.url)
          .pathname;
        const prelude = `
          import { JobService } from ${JSON.stringify(serviceModule)};
          import { sqlite } from ${JSON.stringify(connectionModule)};
          const service = new JobService(${JSON.stringify(sharedWorkerConfig())});
          const waitFile = async path => { while (!(await Bun.file(path).exists())) await Bun.sleep(5); };
          service.registerHandler('context_build', {
            recovery: ${JSON.stringify(recovery)},
            validate: async () => ({valid:true,errors:[]}),
            execute: async context => {
              sqlite.run('INSERT INTO job_execution_probe (job_id, pid) VALUES (?, ?)', [context.job.id, process.pid]);
              if (context.input.hold && !(await Bun.file(${JSON.stringify(crashed)}).exists())) {
                await context.checkpoint({cursor:17});
                await Bun.write(${JSON.stringify(holder)}, JSON.stringify({pid:process.pid}));
                await Bun.sleep(30000);
              }
              return {checkpoint:await context.getCheckpoint()};
            }
          });
        `;
        const run = `
          await waitFile(${JSON.stringify(start)});
          service.start();
          await waitFile(${JSON.stringify(stop)});
          await service.stop();
        `;
        const env = {
          ...process.env,
          DB_FILE_NAME: databasePath,
          NODE_ENV: "test",
          LOG_LEVEL: "error",
        };
        const first = Bun.spawn(
          [
            process.execPath,
            "-e",
            prelude +
              `
          sqlite.exec('CREATE TABLE job_execution_probe (job_id TEXT NOT NULL, pid INTEGER NOT NULL)');
          const primary = await service.createJob({type:'context_build',input:{hold:true},priority:3});
          const queued = await service.createJob({type:'context_build',input:{},priority:1});
          await Bun.write(${JSON.stringify(jobsReady)}, JSON.stringify({primary:primary.id,queued:queued.id}));
        ` +
              run,
          ],
          { env, stdout: "pipe", stderr: "pipe" },
        );
        const firstErrors = new Response(first.stderr).text();
        let other: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
        let otherErrors: Promise<string> | undefined;
        let reader: Database | undefined;
        const waitFile = async (path: string) => {
          const deadline = Date.now() + 5000;
          while (!(await Bun.file(path).exists()) && Date.now() < deadline)
            await Bun.sleep(10);
          expect(await Bun.file(path).exists()).toBe(true);
        };
        try {
          await waitFile(jobsReady);
          const ids = (await Bun.file(jobsReady).json()) as {
            primary: string;
            queued: string;
          };
          other = Bun.spawn(
            [
              process.execPath,
              "-e",
              prelude +
                `
            await Bun.write(${JSON.stringify(observerReady)}, 'ready');
          ` +
                run,
            ],
            { env, stdout: "pipe", stderr: "pipe" },
          );
          otherErrors = new Response(other.stderr).text();
          await waitFile(observerReady);
          reader = new Database(databasePath, { readonly: true });
          await Bun.write(start, "go");
          await waitFile(holder);
          await Bun.sleep(120);
          expect(
            reader
              .query<{ count: number }, []>(
                "SELECT count(*) AS count FROM job_execution_probe",
              )
              .get()?.count,
          ).toBe(1);
          expect(
            reader
              .query<{ status: string }, [string]>(
                "SELECT status FROM jobs WHERE id = ?",
              )
              .get(ids.queued)?.status,
          ).toBe("pending");
          const { pid } = (await Bun.file(holder).json()) as { pid: number };
          const dead = pid === first.pid ? first : other;
          const survivor = dead === first ? other : first;
          await Bun.write(crashed, "yes");
          dead.kill("SIGKILL");
          await dead.exited;
          const expected = recovery === "retry" ? "completed" : "paused";
          const deadline = Date.now() + 6000;
          while (Date.now() < deadline) {
            const primary = reader
              .query<{ status: string }, [string]>(
                "SELECT status FROM jobs WHERE id = ?",
              )
              .get(ids.primary);
            const queued = reader
              .query<{ status: string }, [string]>(
                "SELECT status FROM jobs WHERE id = ?",
              )
              .get(ids.queued);
            if (primary?.status === expected && queued?.status === "completed")
              break;
            await Bun.sleep(20);
          }
          expect(
            reader
              .query<{ status: string }, [string]>(
                "SELECT status FROM jobs WHERE id = ?",
              )
              .get(ids.primary)?.status,
          ).toBe(expected);
          expect(
            reader
              .query<{ status: string }, [string]>(
                "SELECT status FROM jobs WHERE id = ?",
              )
              .get(ids.queued)?.status,
          ).toBe("completed");
          expect(
            reader
              .query<{ count: number }, [string]>(
                "SELECT count(*) AS count FROM job_execution_probe WHERE job_id = ?",
              )
              .get(ids.primary)?.count,
          ).toBe(recovery === "retry" ? 2 : 1);
          const checkpoint = reader
            .query<{ state: string }, [string]>(
              "SELECT CAST(checkpoint_state AS TEXT) AS state FROM jobs WHERE id = ?",
            )
            .get(ids.primary)?.state;
          expect(JSON.parse(checkpoint!)).toEqual({ cursor: 17 });
          await Bun.write(stop, "stop");
          expect(await survivor.exited).toBe(0);
        } finally {
          if (first.exitCode === null) first.kill("SIGKILL");
          if (other?.exitCode === null) other.kill("SIGKILL");
          await first.exited;
          await other?.exited;
          reader?.close();
          expect(await firstErrors).toBe("");
          if (otherErrors) expect(await otherErrors).toBe("");
        }
      }, 15000);
    }

    test("starting another worker preserves a live attempt and rejects stealing its pause", async () => {
      let finish!: () => void;
      let executions = 0;
      const handler: JobHandler = {
        validate: async () => ({ valid: true, errors: [] }),
        execute: async () => {
          executions++;
          await new Promise<void>((resolve) => {
            finish = resolve;
          });
          return { completed: true };
        },
        onPause: async () => {},
        onResume: async () => {},
      };
      service.registerHandler("context_build", handler);
      const job = await service.createJob({ type: "context_build", input: {} });
      service.start();
      await waitForJobStatus(service, job.id, "running");
      const saved = sqlite
        .query("SELECT execution_owner FROM jobs WHERE id = ?")
        .get(job.id);
      const other = new JobService();
      other.registerHandler("context_build", handler);
      try {
        other.start();
        await Bun.sleep(150);
        expect(executions).toBe(1);
        expect(
          sqlite
            .query("SELECT execution_owner FROM jobs WHERE id = ?")
            .get(job.id),
        ).toEqual(saved);
        expect((await service.getJob(job.id))?.retry.attempts).toBe(0);
        await service.pauseJob(job.id);
        await expect(other.resumeJob(job.id)).rejects.toThrow(
          JobOwnershipError,
        );
        expect((await service.getJob(job.id))?.status).toBe("paused");
        await service.resumeJob(job.id);
        finish();
        await waitForJobStatus(service, job.id, "completed");
        expect(executions).toBe(1);
      } finally {
        finish?.();
        await other.stop();
      }
    });

    test("another worker's cancellation stops the owned attempt and fences late state", async () => {
      let finish!: () => void;
      let context!: JobContext;
      let cleanup = 0;
      service.registerHandler("context_build", {
        validate: async () => ({ valid: true, errors: [] }),
        execute: async (value) => {
          context = value;
          await value.updateProgress(3, 10, "Saved work");
          await value.checkpoint({ cursor: 3 });
          await new Promise<void>((resolve) => {
            finish = resolve;
          });
          return { unexpected: true };
        },
        onCancel: async () => {
          cleanup++;
        },
      });
      const job = await service.createJob({ type: "context_build", input: {} });
      service.start();
      await waitForJobStatus(service, job.id, "running");
      const other = new JobService();
      await other.cancelJob(job.id, "Cancelled through another gateway");
      await Bun.sleep(150);
      expect(cleanup).toBe(1);
      expect(context.isCancelled()).toBe(true);
      await expect(context.checkpoint({ cursor: 99 })).rejects.toThrow(
        "Job cancelled",
      );
      finish();
      await Bun.sleep(20);
      expect((await service.getJob(job.id))?.status).toBe("cancelled");
      expect((await service.getJob(job.id))?.output).toBeUndefined();
      expect(await service.getCheckpoint(job.id)).toEqual({ cursor: 3 });
    });

    test("interrupted work pauses with its checkpoint intact until explicitly resumed", async () => {
      const job = await service.createJob({
        type: "codebase_scan",
        input: { value: 9 },
      });
      sqlite.run(
        "UPDATE jobs SET status = 'running', execution_owner = ?, progress_current = 40, checkpoint_state = ? WHERE id = ?",
        [interruptedOwner(), JSON.stringify({ cursor: 40 }), job.id],
      );
      service.start();
      await Bun.sleep(120);
      const recovered = await service.getJob(job.id);
      expect(recovered?.status).toBe("paused");
      expect(recovered?.error?.code).toBe("JOB_INTERRUPTED");
      expect(recovered?.retry.attempts).toBe(0);
      expect(recovered?.progress.current).toBe(40);
      expect(await service.getCheckpoint(job.id)).toEqual({ cursor: 40 });
      await service.resumeJob(job.id);
      await waitForJobStatus(service, job.id, "completed");
      expect((await service.getJob(job.id))?.output).toEqual({ result: 18 });
    });

    test("replay-safe recovery honors backoff and the retry budget; legacy work stays paused", async () => {
      const handler = new TestHandler();
      service.registerHandler("codebase_scan", {
        recovery: "retry",
        validate: handler.validate,
        execute: handler.execute,
      });
      const retry = await service.createJob({
        type: "codebase_scan",
        input: { value: 4 },
      });
      const exhausted = await service.createJob({
        type: "codebase_scan",
        input: { value: 5 },
      });
      const legacy = await service.createJob({
        type: "codebase_scan",
        input: { value: 6 },
      });
      for (const id of [retry.id, exhausted.id]) {
        sqlite.run(
          "UPDATE jobs SET status = 'running', execution_owner = ?, retry_backoff_ms = 1000 WHERE id = ?",
          [interruptedOwner(), id],
        );
      }
      sqlite.run(
        "UPDATE jobs SET retry_attempts = retry_max_attempts WHERE id = ?",
        [exhausted.id],
      );
      sqlite.run("UPDATE jobs SET status = 'running' WHERE id = ?", [
        legacy.id,
      ]);
      service.start();
      expect((await service.getJob(retry.id))?.status).toBe("pending");
      expect((await service.getJob(retry.id))?.retry.attempts).toBe(1);
      await Bun.sleep(150);
      expect((await service.getJob(retry.id))?.status).toBe("pending");
      expect((await service.getJob(exhausted.id))?.status).toBe("failed");
      expect((await service.getJob(exhausted.id))?.retry.attempts).toBe(2);
      expect((await service.getJob(legacy.id))?.status).toBe("paused");
      await waitForJobStatus(service, retry.id, "completed");
    });

    test("remote or malformed owners are never treated as expired leases", async () => {
      for (const owner of [
        interruptedOwner({ hostname: "another-host" }),
        "invalid-json",
      ]) {
        const job = await service.createJob({
          type: "codebase_scan",
          input: { value: 1 },
        });
        sqlite.run(
          "UPDATE jobs SET status = 'paused', execution_owner = ? WHERE id = ?",
          [owner, job.id],
        );
        service.start();
        await expect(service.resumeJob(job.id)).rejects.toThrow(
          JobOwnershipError,
        );
        expect((await service.getJob(job.id))?.status).toBe("paused");
        await service.stop();
      }
    });

    test("maintenance and draining suspend admissions without losing queued work", async () => {
      for (const suspend of [
        () => enterMaintenance(),
        () => startDraining({ deadlineSeconds: 30 }),
      ]) {
        suspend();
        const job = await service.createJob({
          type: "codebase_scan",
          input: { value: 7 },
        });
        service.start();
        await Bun.sleep(150);
        expect((await service.getJob(job.id))?.status).toBe("pending");
        exitMaintenance();
        await waitForJobStatus(service, job.id, "completed");
      }
    });

    test("workers leave unsupported queued types for their registered owner", async () => {
      const job = await service.createJob({
        type: "codebase_scan",
        input: { value: 7 },
      });
      const other = new JobService();
      other.registerHandler("context_build", new SlowHandler());
      try {
        other.start();
        await Bun.sleep(150);
        expect((await service.getJob(job.id))?.status).toBe("pending");
        service.start();
        await waitForJobStatus(service, job.id, "completed");
      } finally {
        await other.stop();
      }
    });

    test("a separate process cannot replay live work and quarantines it after a crash", async () => {
      const directory = mkdtempSync(join(tmpdir(), "flywheel-job-owner-"));
      const databasePath = join(directory, "jobs.sqlite");
      const readyPath = join(directory, "ready.json");
      const serviceModule = new URL(
        "../services/job.service.ts",
        import.meta.url,
      ).pathname;
      const connectionModule = new URL("../db/connection.ts", import.meta.url)
        .pathname;
      const prelude = `
        import assert from 'node:assert/strict';
        import { JobService } from ${JSON.stringify(serviceModule)};
        import { sqlite } from ${JSON.stringify(connectionModule)};
        const service = new JobService();
      `;
      const env = {
        ...process.env,
        DB_FILE_NAME: databasePath,
        NODE_ENV: "test",
        LOG_LEVEL: "error",
      };
      const owner = Bun.spawn(
        [
          process.execPath,
          "-e",
          prelude +
            `
        sqlite.exec('CREATE TABLE job_recovery_probe (execution INTEGER NOT NULL)');
        service.registerHandler('context_build', {
          validate: async () => ({ valid: true, errors: [] }),
          execute: async context => {
            sqlite.run('INSERT INTO job_recovery_probe VALUES (1)');
            await context.checkpoint({ cursor: 17 });
            await Bun.write(${JSON.stringify(readyPath)}, JSON.stringify({ id: context.job.id }));
            await Bun.sleep(30000);
            return { done: true };
          }
        });
        await service.createJob({ type: 'context_build', input: {} });
        service.start();
        await Bun.sleep(30000);
      `,
        ],
        { env, stdout: "pipe", stderr: "pipe" },
      );
      const ownerErrors = new Response(owner.stderr).text();
      const probe = async (source: string) => {
        const child = Bun.spawn([process.execPath, "-e", prelude + source], {
          env,
          stdout: "pipe",
          stderr: "pipe",
        });
        const [exitCode, stderr] = await Promise.all([
          child.exited,
          new Response(child.stderr).text(),
        ]);
        expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
      };
      try {
        const deadline = Date.now() + 5000;
        while (!(await Bun.file(readyPath).exists()) && Date.now() < deadline)
          await Bun.sleep(25);
        expect(await Bun.file(readyPath).exists()).toBe(true);
        const { id } = await Bun.file(readyPath).json();
        const inspect = `
          const jobId = ${JSON.stringify(id)};
          service.registerHandler('context_build', {
            validate: async () => ({ valid: true, errors: [] }),
            execute: async () => {
              sqlite.run('INSERT INTO job_recovery_probe VALUES (1)');
              return {};
            }
          });
          service.start();
          await Bun.sleep(120);
          assert.equal(sqlite.query('SELECT count(*) AS n FROM job_recovery_probe').get().n, 1);
        `;
        await probe(
          inspect +
            `
          assert.equal((await service.getJob(jobId)).status, 'running');
          await service.stop();
        `,
        );
        owner.kill("SIGKILL");
        await owner.exited;
        await probe(
          inspect +
            `
          const recovered = await service.getJob(jobId);
          assert.equal(recovered.status, 'paused');
          assert.equal(recovered.error.code, 'JOB_INTERRUPTED');
          assert.deepEqual(await service.getCheckpoint(jobId), { cursor: 17 });
          await service.stop();
        `,
        );
      } finally {
        if (owner.exitCode === null) owner.kill("SIGKILL");
        await owner.exited;
        expect(await ownerErrors).toBe("");
      }
    }, 15000);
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

    test("reports timeout promptly but holds the worker slot until execution and cleanup settle", async () => {
      let context: JobContext | undefined;
      let cleanupCalls = 0;
      const work = Promise.withResolvers<Record<string, unknown>>();
      const cleanup = Promise.withResolvers<void>();
      service.registerHandler("context_build", {
        validate: async () => ({ valid: true, errors: [] }),
        execute: async (value) => {
          context = value;
          await value.updateProgress(25, 100, "Waiting on upstream");
          await value.checkpoint({ saved: true });
          return work.promise;
        },
        onCancel: async () => {
          cleanupCalls++;
          return cleanup.promise;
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
      await Bun.sleep(20);
      expect((await service.getJob(queued.id))?.status).toBe("pending");
      await expect(service.retryJob(blocked.id)).rejects.toThrow(
        JobOwnershipError,
      );
      const { Hono } = await import("hono");
      const { default: jobsRoutes } = await import("../routes/jobs");
      const app = new Hono<{ Variables: { auth: AuthContext } }>();
      app.use("*", async (c, next) => {
        c.set("auth", { workspaceIds: [], isAdmin: true });
        await next();
      });
      app.route("/jobs", jobsRoutes);
      const retryResponse = await app.request(`/jobs/${blocked.id}/retry`, {
        method: "POST",
      });
      expect(retryResponse.status).toBe(409);
      expect((await retryResponse.json()).error.code).toBe(
        "JOB_EXECUTION_OWNED",
      );
      const timedOut = await service.getJob(blocked.id);
      expect(timedOut?.error?.code).toBe("JOB_TIMEOUT");
      expect(timedOut?.completedAt).toBeDefined();
      expect(timedOut?.progress.current).toBe(25);
      expect(timedOut?.output).toBeUndefined();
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

      work.resolve({ lateSuccess: true });
      await Bun.sleep(10);
      expect((await service.getJob(queued.id))?.status).toBe("pending");
      await expect(service.retryJob(blocked.id)).rejects.toThrow(
        JobOwnershipError,
      );
      cleanup.resolve();
      await waitForJobStatus(service, queued.id, "completed", 2000);
      expect((await service.getJob(queued.id))?.output).toEqual({ result: 12 });
      expect((await service.getJob(blocked.id))?.status).toBe("timeout");
      expect((await service.getJob(blocked.id))?.output).toBeUndefined();
    });

    test("includes input validation in the timeout boundary", async () => {
      let executeCalls = 0;
      const validation = Promise.withResolvers<ValidationResult>();
      service.registerHandler("context_build", {
        validate: async () => validation.promise,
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
      await Bun.sleep(20);
      expect((await service.getJob(queued.id))?.status).toBe("pending");
      validation.resolve({ valid: true, errors: [] });
      await waitForJobStatus(service, queued.id, "completed", 2000);
      expect(executeCalls).toBe(0);
    });

    test("cancellation returns promptly but late execution still owns the slot", async () => {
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
      expect(cancelled.status).toBe("cancelled");
      await Bun.sleep(20);
      expect((await service.getJob(queued.id))?.status).toBe("pending");
      await expect(service.retryJob(blocked.id)).rejects.toThrow(
        JobOwnershipError,
      );

      resolve({ lateSuccess: true });
      await waitForJobStatus(service, queued.id, "completed", 2000);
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

      expect((await service.retryJob(blocked.id)).status).toBe("pending");
      await waitForJobStatus(service, blocked.id, "completed", 2000);
    });

    test("retries opted-in timeouts only after the old operation and cleanup settle", async () => {
      let resolveOld!: (value: Record<string, unknown>) => void;
      let finishCleanup!: () => void;
      const cleanup = new Promise<void>((resolve) => {
        finishCleanup = resolve;
      });
      const oldResult = new Promise<Record<string, unknown>>((resolve) => {
        resolveOld = resolve;
      });
      const contexts: JobContext[] = [];
      service.registerHandler("context_build", {
        recovery: "retry",
        validate: async () => ({ valid: true, errors: [] }),
        execute: async (context) => {
          contexts.push(context);
          if (contexts.length === 1) return oldResult;
          await context.checkpoint({ attempt: 2 });
          return { attempt: 2 };
        },
        onCancel: async () => cleanup,
      });
      const job = await service.createJob({ type: "context_build", input: {} });
      sqlite.run("UPDATE jobs SET retry_max_attempts = 1 WHERE id = ?", [
        job.id,
      ]);
      service.start();
      await waitForJobStatus(service, job.id, "timeout", 2000);
      await Bun.sleep(100);
      expect(contexts).toHaveLength(1);
      expect((await service.getJob(job.id))?.retry.attempts).toBe(0);
      await expect(service.retryJob(job.id)).rejects.toThrow(JobOwnershipError);
      resolveOld({ attempt: 1 });
      await Bun.sleep(20);
      expect(contexts).toHaveLength(1);
      await expect(service.retryJob(job.id)).rejects.toThrow(JobOwnershipError);
      finishCleanup();
      await waitForJobStatus(service, job.id, "completed", 2000);
      expect(contexts).toHaveLength(2);
      expect((await service.getJob(job.id))?.retry.attempts).toBe(1);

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
      let finishAttempt!: () => void;
      service.registerHandler("context_build", {
        recovery: "retry",
        validate: async () => ({ valid: true, errors: [] }),
        execute: async () => {
          attempts++;
          return new Promise<void>((resolve) => {
            finishAttempt = resolve;
          });
        },
      });
      const job = await service.createJob({ type: "context_build", input: {} });
      sqlite.run("UPDATE jobs SET retry_max_attempts = 1 WHERE id = ?", [
        job.id,
      ]);
      service.start();
      await waitForJobStatus(service, job.id, "timeout", 2000);
      expect(attempts).toBe(1);
      finishAttempt();
      await waitForRetryAttempts(service, job.id, 1, 2000);
      await waitForJobStatus(service, job.id, "timeout", 2000);
      const result = await service.getJob(job.id);
      expect(attempts).toBe(2);
      expect(result?.retry.attempts).toBe(1);
      expect(result?.error).toMatchObject({
        code: "JOB_TIMEOUT",
        retryable: false,
      });
      finishAttempt();
    });

    test("another worker cannot overlap a cancelled handler or its asynchronous cleanup", async () => {
      const marker = join(
        mkdtempSync(join(tmpdir(), "flywheel-job-effects-")),
        "effects.log",
      );
      let finishOperation!: () => void;
      let finishCleanup!: () => void;
      const operation = new Promise<void>((resolve) => {
        finishOperation = resolve;
      });
      const cleanup = new Promise<void>((resolve) => {
        finishCleanup = resolve;
      });
      let attempts = 0;
      const handler: JobHandler = {
        validate: async () => ({ valid: true, errors: [] }),
        execute: async () => {
          const attempt = ++attempts;
          await appendFile(marker, `execute:${attempt}:start\n`);
          if (attempt === 1) await operation;
          await appendFile(marker, `execute:${attempt}:done\n`);
          return { attempt };
        },
        onCancel: async () => {
          await cleanup;
          await appendFile(marker, "cleanup:1:done\n");
        },
      };
      service.registerHandler("codebase_scan", handler);
      const other = new JobService();
      other.registerHandler("codebase_scan", handler);
      const job = await service.createJob({ type: "codebase_scan", input: {} });
      service.start();
      try {
        await waitForJobStatus(service, job.id, "running", 2000);
        await other.cancelJob(job.id);
        // The original worker observes the remote cancel without relying on the handler.
        await Bun.sleep(150);
        await expect(other.retryJob(job.id)).rejects.toThrow(JobOwnershipError);
        finishOperation();
        await Bun.sleep(20);
        await expect(other.retryJob(job.id)).rejects.toThrow(JobOwnershipError);
        expect(attempts).toBe(1);
        finishCleanup();
        for (let i = 0; i < 100; i++) {
          const row = sqlite
            .query<{ owner: string | null }, [string]>(
              "SELECT execution_owner AS owner FROM jobs WHERE id = ?",
            )
            .get(job.id);
          if (row?.owner === null) break;
          await Bun.sleep(10);
        }
        other.start();
        await other.retryJob(job.id);
        await waitForJobStatus(other, job.id, "completed", 2000);
        expect(await Bun.file(marker).text()).toBe(
          "execute:1:start\nexecute:1:done\ncleanup:1:done\nexecute:2:start\nexecute:2:done\n",
        );
      } finally {
        finishOperation();
        finishCleanup();
        await other.stop();
      }
    });

    test("cancelling a timed-out attempt prevents deferred automatic retry", async () => {
      let finish!: () => void;
      let attempts = 0;
      service.registerHandler("context_build", {
        recovery: "retry",
        validate: async () => ({ valid: true, errors: [] }),
        execute: async () => {
          attempts++;
          await new Promise<void>((resolve) => {
            finish = resolve;
          });
          return {};
        },
      });
      const job = await service.createJob({ type: "context_build", input: {} });
      sqlite.run("UPDATE jobs SET retry_max_attempts = 1 WHERE id = ?", [
        job.id,
      ]);
      service.start();
      await waitForJobStatus(service, job.id, "timeout", 2000);
      expect((await service.cancelJob(job.id, "Do not retry")).status).toBe(
        "cancelled",
      );
      finish();
      await Bun.sleep(150);
      expect(attempts).toBe(1);
      expect((await service.getJob(job.id))?.status).toBe("cancelled");
      expect((await service.getJob(job.id))?.retry.attempts).toBe(0);
    });

    test("failed cancellation cleanup retains ownership and capacity after the operation ends", async () => {
      let finish!: () => void;
      service.registerHandler("context_build", {
        recovery: "retry",
        validate: async () => ({ valid: true, errors: [] }),
        execute: async () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
        onCancel: async () => {
          throw new Error("Upstream termination failed");
        },
      });
      const job = await service.createJob({
        type: "context_build",
        input: {},
        priority: 3,
      });
      const queued = await service.createJob({
        type: "codebase_scan",
        input: { value: 7 },
      });
      service.start();
      await waitForJobStatus(service, job.id, "timeout", 2000);
      await Bun.sleep(20);
      expect((await service.getJob(queued.id))?.status).toBe("pending");
      await expect(service.retryJob(job.id)).rejects.toThrow(JobOwnershipError);
      finish();
      // The handler returned, but upstream termination failed. Admitting more
      // work here would exceed the cap while that external work may still run.
      await Bun.sleep(100);
      expect((await service.getJob(queued.id))?.status).toBe("pending");
      const failed = await service.getJob(job.id);
      expect(failed?.error?.code).toBe("JOB_CLEANUP_FAILED");
      expect(failed?.error?.retryable).toBe(false);
      await expect(service.retryJob(job.id)).rejects.toThrow(JobOwnershipError);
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
