/**
 * Job Orchestration Service
 *
 * Provides infrastructure for managing long-running operations that cannot
 * complete within typical HTTP request timeouts. Includes:
 * - Priority-based job queue
 * - Concurrency management
 * - Progress tracking with WebSocket events
 * - Cancellation and retry support
 * - Checkpointing for resume
 */

import { hostname } from "node:os";
import { createCursor, decodeCursor } from "@flywheel/shared/api/pagination";
import {
  and,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { db, sqlite } from "../db/connection";
import { jobLogs, jobs } from "../db/schema";
import { getCorrelationId, getLogger } from "../middleware/correlation";
import type {
  CreateJobInput,
  Job,
  JobContext,
  JobError,
  JobEventType,
  JobHandler,
  JobLogEntry,
  JobLogLevel,
  JobPriority,
  JobProgress,
  JobQueueConfig,
  JobStatus,
  JobType,
  ListJobsQuery,
} from "../types/job.types";
import { DEFAULT_JOB_QUEUE_CONFIG } from "../types/job.types";
import {
  appendJobEvent,
  cleanupDeliveredJobEvents,
  drainJobEvents,
} from "./job-event-outbox.service";
import { logger as baseLogger, createChildLogger } from "./logger";
import { getMaintenanceState } from "./maintenance.service";
import { withDbSpan, withJobSpan } from "./otel.service";

const JOB_LIST_CURSOR_SHIFT = 10_000_000_000_000;
const MAX_JOB_RECOVERIES_PER_POLL = 100;

const jobExecutor = {
  processId: crypto.randomUUID(),
  pid: process.pid,
  hostname: hostname(),
};

interface JobExecutionOwner {
  processId: string;
  pid: number;
  hostname: string;
  attemptId: string;
}

type JobAdmission =
  | { owner: string; startedAt: Date }
  | { blocked: "global" | "type" | "session" | "unavailable" };

/** A stale timestamp cannot prove work stopped; only reclaim a dead local owner. */
function isJobOwnerGone(saved: string | null): boolean {
  // Legacy attempts can be quarantined for explicit operator review, never replayed.
  if (saved === null) return true;
  let owner: Partial<JobExecutionOwner>;
  try {
    owner = JSON.parse(saved);
  } catch {
    return false;
  }
  if (
    !owner ||
    typeof owner !== "object" ||
    typeof owner.processId !== "string" ||
    owner.processId.length === 0 ||
    typeof owner.attemptId !== "string" ||
    owner.attemptId.length === 0 ||
    !Number.isSafeInteger(owner.pid) ||
    (owner.pid ?? 0) <= 0 ||
    owner.hostname !== jobExecutor.hostname
  )
    return false;
  if (owner.pid === jobExecutor.pid) {
    return owner.processId !== jobExecutor.processId;
  }
  try {
    process.kill(owner.pid!, 0);
    return false;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ESRCH";
  }
}

// ============================================================================
// Error Classes
// ============================================================================

export class JobNotFoundError extends Error {
  public override name = "JobNotFoundError";
  public jobId: string;

  constructor(jobId: string) {
    super(`Job not found: ${jobId}`);
    this.jobId = jobId;
  }
}

export class JobCancelledException extends Error {
  public override name = "JobCancelledException";
  public jobId: string;

  constructor(jobId: string) {
    super(`Job cancelled: ${jobId}`);
    this.jobId = jobId;
  }
}

export class JobTimeoutError extends Error {
  public override name = "JobTimeoutError";

  constructor(jobId: string, timeoutMs: number) {
    super(`Job ${jobId} exceeded its ${timeoutMs}ms timeout`);
  }
}

export class NoHandlerError extends Error {
  public override name = "NoHandlerError";
  public jobType: string;

  constructor(jobType: string) {
    super(`No handler registered for job type: ${jobType}`);
    this.jobType = jobType;
  }
}

export class JobControlUnsupportedError extends Error {
  public override name = "JobControlUnsupportedError";

  constructor(jobId: string, operation: "pause" | "resume") {
    super(
      `Cannot ${operation} job ${jobId}: no live execution supports both pause and resume`,
    );
  }
}

export class JobOwnershipError extends Error {
  public override name = "JobOwnershipError";

  constructor(jobId: string) {
    super(
      `Job ${jobId} still belongs to another live or unverifiable execution`,
    );
  }
}

export class JobValidationError extends Error {
  public override name = "JobValidationError";
  public errors: string[];

  constructor(errors: string[]) {
    super(`Job validation failed: ${errors.join(", ")}`);
    this.errors = errors;
  }
}

// ============================================================================
// Job Execution Context
// ============================================================================

class JobExecutionContext implements JobContext {
  private cancelled = false;
  private closed = false;

  constructor(
    public readonly job: Job,
    public readonly input: unknown,
    private readonly service: JobService,
    private readonly owner: string,
  ) {}

  async updateProgress(
    current: number,
    total: number,
    message?: string,
  ): Promise<void> {
    this.throwIfCancelled();
    // Guard against division by zero - if total is 0, percentage is 0
    const percentage = total > 0 ? Math.round((current / total) * 100) : 0;
    const previousProgress = this.job.progress;
    const previousStage = previousProgress.stage;
    this.job.progress = {
      current,
      total,
      percentage,
      message: message ?? previousProgress.message,
      ...(previousStage !== null &&
        previousStage !== undefined && {
          stage: previousStage,
        }),
    };

    await this.service.updateJobProgress(
      this.job.id,
      this.job.progress,
      this.owner,
    );
  }

  async setStage(stage: string): Promise<void> {
    this.throwIfCancelled();
    const progress = this.job.progress;
    progress.stage = stage;
    await this.service.updateJobProgress(this.job.id, progress, this.owner);
  }

  async checkpoint(state: unknown): Promise<void> {
    this.throwIfCancelled();
    await this.service.saveCheckpoint(this.job.id, state, this.owner);
  }

  async getCheckpoint(): Promise<unknown | null> {
    return this.service.getCheckpoint(this.job.id);
  }

  isCancelled(): boolean {
    return (
      this.cancelled ||
      this.closed ||
      !!this.job.cancellation ||
      !this.service.isExecutionCurrent(this.job.id, this.owner)
    );
  }

  throwIfCancelled(): void {
    if (this.isCancelled()) {
      throw new JobCancelledException(this.job.id);
    }
  }

  setCancelled(): void {
    this.cancelled = true;
  }

  close(): void {
    this.closed = true;
  }

  log(
    level: JobLogLevel,
    message: string,
    data?: Record<string, unknown>,
  ): void {
    this.service.addJobLog(this.job.id, level, message, data);
  }
}

// ============================================================================
// Job Execution Wrapper
// ============================================================================

class JobExecution {
  private timeout: ReturnType<typeof setTimeout> | null = null;
  private context: JobExecutionContext;
  private stopError: Error | undefined;
  private rejectStop: ((error: Error) => void) | undefined;
  private finished = false;
  private ownershipInterval: ReturnType<typeof setInterval> | undefined;
  private operation: Promise<unknown> | undefined;
  private cleanup: Promise<void> | undefined;

  constructor(
    public readonly job: Job,
    private readonly handler: JobHandler,
    readonly service: JobService,
    private readonly timeoutMs: number,
    readonly owner: string,
  ) {
    this.context = new JobExecutionContext(job, job.input, service, owner);
  }

  async run(): Promise<void> {
    const stopped = new Promise<never>((_resolve, reject) => {
      this.rejectStop = reject;
    });
    this.timeout = setTimeout(() => {
      this.stop(new JobTimeoutError(this.job.id, this.timeoutMs));
    }, this.timeoutMs);
    // Observe cancellation accepted by another gateway even if the handler is
    // waiting on an upstream call and is not reporting progress.
    this.ownershipInterval = setInterval(() => {
      try {
        if (!this.service.isExecutionCurrent(this.job.id, this.owner)) {
          this.stop(new JobCancelledException(this.job.id));
        }
      } catch (error) {
        // Losing access to durable ownership must stop this attempt, not grant it
        // permission to continue or schedule another copy.
        this.stop(error instanceof Error ? error : new Error(String(error)));
      }
    }, 100);
    this.ownershipInterval.unref();

    this.operation = Promise.resolve().then(async () => {
      this.context.throwIfCancelled();
      const validation = await this.handler.validate(this.job.input);
      this.context.throwIfCancelled();
      if (!validation.valid) {
        throw new JobValidationError(validation.errors);
      }
      return this.handler.execute(this.context);
    });
    try {
      const output = await withJobSpan(this.job.type, this.job.id, () =>
        Promise.race([this.operation!, stopped]),
      );
      this.context.throwIfCancelled();
      this.job.output = output as Record<string, unknown>;
    } catch (error) {
      // A cooperative handler may observe a remote cancellation before the
      // ownership poll. Its cancellation cleanup still belongs to this attempt.
      if (error instanceof JobCancelledException) this.stop(error);
      throw error;
    } finally {
      this.finished = true;
      this.context.close();
      this.rejectStop = undefined;
      clearInterval(this.ownershipInterval);
      if (this.timeout) {
        clearTimeout(this.timeout);
        this.timeout = null;
      }
    }
  }

  cancel(reason?: string): void {
    if (this.finished || this.stopError) return;
    this.job.cancellation = {
      requestedAt: new Date(),
      requestedBy: "user",
      ...(reason !== null && reason !== undefined && { reason }),
    };
    this.job.status = "cancelled";
    this.stop(new JobCancelledException(this.job.id));
  }

  private stop(error: Error): void {
    if (this.finished || this.stopError) return;
    this.stopError = error;
    this.context.setCancelled();
    this.rejectStop?.(error);

    if (this.handler.onCancel) {
      // Keep this attempt's worker capacity until operation and cleanup settle.
      // Durable ownership is released only after cleanup succeeds.
      this.cleanup = Promise.resolve().then(() =>
        this.handler.onCancel?.(this.context),
      );
      void this.cleanup.catch((err) => {
        baseLogger.error(
          { jobId: this.job.id, error: err },
          "Job cancel handler error",
        );
      });
    }
  }

  wasStopped(): boolean {
    return this.stopError !== undefined;
  }

  canRetryInterruption(): boolean {
    return this.handler.recovery === "retry";
  }

  async settled(): Promise<void> {
    const [, cleanup] = await Promise.allSettled([
      this.operation,
      this.cleanup,
    ]);
    if (cleanup.status === "rejected") throw cleanup.reason;
  }

  supportsPause(): boolean {
    return !!(this.handler.onPause && this.handler.onResume);
  }

  async pause(): Promise<void> {
    if (!this.handler.onPause || !this.handler.onResume) {
      throw new JobControlUnsupportedError(this.job.id, "pause");
    }
    await this.handler.onPause(this.context);
  }

  async resume(): Promise<void> {
    if (!this.handler.onPause || !this.handler.onResume) {
      throw new JobControlUnsupportedError(this.job.id, "resume");
    }
    await this.handler.onResume(this.context);
  }
}

// ============================================================================
// Job Service
// ============================================================================

interface PendingJobFinalization {
  execution: JobExecution;
  persist: () => Promise<void>;
  done: Promise<void>;
  resolve: () => void;
  inFlight: boolean;
  attempts: number;
  nextAttemptAt: number;
}

export class JobService {
  private handlers = new Map<JobType, JobHandler>();
  private running = new Map<string, JobExecution>();
  private attemptOwners = new WeakMap<Job, string>();
  /** Track jobs that are starting but not yet in `running` with their type/session for concurrency checks */
  private starting = new Map<
    string,
    { type: JobType; sessionId: string | undefined }
  >();
  private started = false;
  private pollInterval: ReturnType<typeof setInterval> | null = null;
  private eventInterval: ReturnType<typeof setInterval> | null = null;
  private finalizationRetry: ReturnType<typeof setTimeout> | null = null;
  // At most one captured outcome per occupied worker slot. A storage retry
  // must never execute the handler again or discard its ownership evidence.
  private pendingFinalizations = new Map<string, PendingJobFinalization>();
  private recoveryCursor: string | undefined;

  constructor(
    private readonly config: JobQueueConfig = DEFAULT_JOB_QUEUE_CONFIG,
  ) {}

  // ==========================================================================
  // Lifecycle Methods
  // ==========================================================================

  /**
   * Start the job service worker.
   */
  start(): void {
    if (this.started) return;

    baseLogger.info("Starting job service");
    // Inspect a bounded batch before admission, then keep checking while this
    // worker is alive so a later peer crash does not strand its jobs forever.
    this.recoveryCursor = undefined;
    this.recoverStaleJobs();
    this.started = true;

    this.flushJobEvents();
    this.eventInterval = setInterval(
      () => this.flushJobEvents(),
      Math.max(250, Math.min(this.config.worker.pollIntervalMs, 5_000)),
    );
    this.eventInterval.unref();

    const workerConfig = this.config.worker;

    // Start polling for pending jobs
    this.pollInterval = setInterval(() => {
      this.pollQueue().catch((err) => {
        baseLogger.error({ error: err }, "Error processing job queue");
      });
    }, workerConfig.pollIntervalMs);
    // Ensure interval doesn't prevent process exit
    if (this.pollInterval.unref) {
      this.pollInterval.unref();
    }

    // Process immediately
    this.processQueue().catch((err) => {
      baseLogger.error({ error: err }, "Error processing job queue");
    });
  }

  /**
   * Stop the job service worker and wait for running jobs.
   */
  async stop(): Promise<void> {
    if (!this.started && !this.eventInterval && this.running.size === 0) return;

    baseLogger.info("Stopping job service");
    // Completion callbacks must not start more work while shutdown drains jobs.
    this.started = false;

    // Stop polling
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }

    try {
      const deadline = Date.now() + this.config.worker.shutdownTimeoutMs;
      while (this.running.size > 0 && Date.now() < deadline) {
        await Bun.sleep(100);
      }

      for (const jobId of this.running.keys()) {
        // An operation already finished. Preserve its captured outcome rather
        // than overwriting it with a cancellation because storage is unavailable.
        if (this.pendingFinalizations.has(jobId)) continue;
        baseLogger.warn({ jobId }, "Forcefully cancelling job on shutdown");
        await this.cancelJob(jobId, "Service shutdown");
      }
      if (this.pendingFinalizations.size > 0) {
        throw new Error(
          "Job outcomes are awaiting persistence; ownership and captured results are retained for retry",
        );
      }
    } finally {
      // A failing shutdown must not leave the delivery worker running. Pending
      // outcome retries are separately bounded and never admit new executions.
      if (this.eventInterval) clearInterval(this.eventInterval);
      this.eventInterval = null;
      this.flushJobEvents();
    }
  }

  // ==========================================================================
  // Handler Registration
  // ==========================================================================

  /**
   * Register a handler for a job type.
   */
  registerHandler(type: JobType, handler: JobHandler): void {
    this.handlers.set(type, handler);
    baseLogger.info({ jobType: type }, "Registered job handler");
  }

  /**
   * Unregister a handler for a job type.
   */
  unregisterHandler(type: JobType): void {
    this.handlers.delete(type);
  }

  private commitJobTransition(
    type: JobEventType,
    change: () => typeof jobs.$inferSelect | undefined,
    data: (job: Job) => Record<string, unknown>,
  ): Job | undefined {
    const committed = sqlite
      .transaction(() => {
        const row = change();
        if (!row) return undefined;
        const snapshot = this.rowToJob(row);
        appendJobEvent(type, snapshot, data(snapshot));
        return snapshot;
      })
      .immediate();
    if (!sqlite.inTransaction) this.flushJobEvents();
    return committed;
  }

  private flushJobEvents(): void {
    try {
      drainJobEvents();
    } catch (error) {
      // Delivery is independent of execution. Its failure cannot change a
      // committed result into an execution failure or trigger another handler.
      baseLogger.warn({ error }, "Job events remain queued for delivery");
    }
  }

  private persistJobOutcome(
    execution: JobExecution,
    persist: () => Promise<void>,
  ): Promise<void> {
    const previous = this.pendingFinalizations.get(execution.job.id);
    if (previous) {
      if (previous.execution !== execution)
        throw new JobOwnershipError(execution.job.id);
      return previous.done;
    }
    const deferred = Promise.withResolvers<void>();
    const pending: PendingJobFinalization = {
      execution,
      persist,
      done: deferred.promise,
      resolve: () => deferred.resolve(),
      inFlight: false,
      attempts: 0,
      nextAttemptAt: 0,
    };
    this.pendingFinalizations.set(execution.job.id, pending);
    void this.retryJobOutcome(pending);
    return pending.done;
  }

  private async retryJobOutcome(
    pending: PendingJobFinalization,
  ): Promise<void> {
    const id = pending.execution.job.id;
    if (pending.inFlight || this.pendingFinalizations.get(id) !== pending)
      return;
    pending.inFlight = true;
    try {
      await pending.persist();
      if (this.pendingFinalizations.get(id) === pending)
        this.pendingFinalizations.delete(id);
      pending.resolve();
    } catch (error) {
      pending.attempts++;
      pending.nextAttemptAt =
        Date.now() +
        Math.min(30_000, 250 * 2 ** Math.min(pending.attempts - 1, 7));
      baseLogger.error(
        { jobId: id, attempts: pending.attempts, error },
        "Captured job outcome retained; retrying persistence without executing work",
      );
    } finally {
      pending.inFlight = false;
      this.scheduleOutcomeRetry();
    }
  }

  private scheduleOutcomeRetry(): void {
    if (this.finalizationRetry) clearTimeout(this.finalizationRetry);
    this.finalizationRetry = null;
    const pending = [...this.pendingFinalizations.values()].filter(
      (outcome) => !outcome.inFlight,
    );
    if (pending.length === 0) return;
    const next = Math.min(...pending.map((outcome) => outcome.nextAttemptAt));
    this.finalizationRetry = setTimeout(
      () => {
        this.finalizationRetry = null;
        for (const outcome of this.pendingFinalizations.values()) {
          if (outcome.nextAttemptAt <= Date.now())
            void this.retryJobOutcome(outcome);
        }
      },
      Math.max(1, next - Date.now()),
    );
    this.finalizationRetry.unref();
  }

  /** Discover executable job types from this worker's registered handlers. */
  getHandlerCapabilities(): { type: JobType; supportsPause: boolean }[] {
    return Array.from(this.handlers, ([type, handler]) => ({
      type,
      supportsPause: !!(handler.onPause && handler.onResume),
    })).sort((a, b) => a.type.localeCompare(b.type));
  }

  // ==========================================================================
  // Job Management
  // ==========================================================================

  /**
   * Create and enqueue a new job.
   */
  async createJob(input: CreateJobInput): Promise<Job> {
    if (!this.handlers.has(input.type)) {
      throw new NoHandlerError(input.type);
    }

    const correlationId = getCorrelationId();
    const log = getLogger();

    const id = crypto.randomUUID();
    const now = new Date();
    const retryConfig = this.config.retry;

    const job: Job = {
      id,
      type: input.type,
      status: "pending",
      priority: input.priority ?? 1,
      input: input.input,
      progress: {
        current: 0,
        total: 100,
        percentage: 0,
        message: "Queued",
      },
      createdAt: now,
      retry: {
        attempts: 0,
        maxAttempts: retryConfig.maxAttempts,
        backoffMs: retryConfig.initialBackoffMs,
      },
      metadata: input.metadata ?? {},
      correlationId,
      ...(input.name && { name: input.name }),
      ...(input.sessionId && { sessionId: input.sessionId }),
      ...(input.agentId && { agentId: input.agentId }),
    };

    // Admission and its lifecycle event either both commit or neither does.
    await withDbSpan("INSERT", "jobs", () =>
      this.commitJobTransition(
        "job.created",
        () =>
          db
            .insert(jobs)
            .values({
              id: job.id,
              type: job.type,
              name: job.name,
              status: job.status,
              priority: job.priority,
              sessionId: job.sessionId,
              agentId: job.agentId,
              input: job.input,
              progressCurrent: job.progress.current,
              progressTotal: job.progress.total,
              progressMessage: job.progress.message,
              createdAt: job.createdAt,
              retryAttempts: job.retry.attempts,
              retryMaxAttempts: job.retry.maxAttempts,
              retryBackoffMs: job.retry.backoffMs,
              metadata: job.metadata,
              correlationId: job.correlationId,
            })
            .returning()
            .get(),
        (saved) => ({
          sessionId: saved.sessionId,
          priority: saved.priority,
        }),
      ),
    );

    log.info({ jobId: id, type: input.type, correlationId }, "Job created");

    // Trigger queue processing
    this.processQueue().catch((err) => {
      log.error({ error: err }, "Error processing job queue");
    });

    return job;
  }

  /**
   * Get a job by ID.
   */
  async getJob(jobId: string): Promise<Job | null> {
    const rows = await withDbSpan("SELECT", "jobs", () =>
      db.select().from(jobs).where(eq(jobs.id, jobId)).limit(1),
    );

    const [row] = rows;
    if (!row) return null;

    return this.rowToJob(row);
  }

  /**
   * List jobs with optional filtering.
   */
  async listJobs(query: ListJobsQuery): Promise<{
    jobs: Job[];
    total: number;
    hasMore: boolean;
    nextCursor?: string;
  }> {
    const conditions = [];

    if (query.type) {
      conditions.push(eq(jobs.type, query.type));
    }
    if (query.status) {
      conditions.push(eq(jobs.status, query.status));
    }
    if (query.sessionId) {
      conditions.push(eq(jobs.sessionId, query.sessionId));
    }
    if (query.agentId) {
      conditions.push(eq(jobs.agentId, query.agentId));
    }

    const limit = Math.min(query.limit ?? 20, 100);

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    let cursorData:
      | {
          id: string;
          sortValue: number;
        }
      | undefined;

    if (query.cursor) {
      const decoded = decodeCursor(query.cursor);
      if (decoded) {
        const cursorId = decoded.id;
        if (typeof decoded.sortValue === "number") {
          cursorData = { id: cursorId, sortValue: decoded.sortValue };
        } else {
          const [cursorRow] = await db
            .select({
              id: jobs.id,
              priority: jobs.priority,
              createdAt: jobs.createdAt,
            })
            .from(jobs)
            .where(
              whereClause
                ? and(whereClause, eq(jobs.id, cursorId))
                : eq(jobs.id, cursorId),
            )
            .limit(1);
          if (cursorRow) {
            cursorData = {
              id: cursorId,
              sortValue:
                cursorRow.priority * JOB_LIST_CURSOR_SHIFT +
                cursorRow.createdAt.getTime(),
            };
          }
        }
      }
    }

    const combinedSortValue = sql<number>`(${jobs.priority} * ${JOB_LIST_CURSOR_SHIFT} + ${jobs.createdAt} * 1000)`;
    const pageConditions = [...conditions];
    if (cursorData) {
      const cursorCondition = or(
        lt(combinedSortValue, cursorData.sortValue),
        and(
          eq(combinedSortValue, cursorData.sortValue),
          lt(jobs.id, cursorData.id),
        ),
      );
      if (cursorCondition) pageConditions.push(cursorCondition);
    }

    const pageWhereClause =
      pageConditions.length > 0 ? and(...pageConditions) : undefined;

    let pageQuery = db
      .select()
      .from(jobs)
      .orderBy(desc(jobs.priority), desc(jobs.createdAt), desc(jobs.id))
      .limit(limit + 1);

    if (pageWhereClause) {
      pageQuery = pageQuery.where(pageWhereClause) as typeof pageQuery;
    }

    let countQuery = db.select({ count: sql<number>`count(*)` }).from(jobs);
    if (whereClause) {
      countQuery = countQuery.where(whereClause) as typeof countQuery;
    }

    const rows = await pageQuery;
    const countResult = await countQuery;

    const hasMore = rows.length > limit;
    const resultRows = hasMore ? rows.slice(0, limit) : rows;

    let nextCursor: string | undefined;
    if (hasMore && resultRows.length > 0) {
      const lastRow = resultRows[resultRows.length - 1]!;
      const sortValue =
        lastRow.priority * JOB_LIST_CURSOR_SHIFT + lastRow.createdAt.getTime();
      nextCursor = createCursor(lastRow.id, sortValue);
    }

    return {
      jobs: resultRows.map((row) => this.rowToJob(row)),
      total: countResult[0]?.count ?? 0,
      hasMore,
      ...(nextCursor ? { nextCursor } : {}),
    };
  }

  /**
   * Cancel a running or pending job.
   */
  async cancelJob(jobId: string, reason?: string): Promise<Job> {
    const correlationId = getCorrelationId();
    const log = getLogger();

    const job = await this.getJob(jobId);
    if (!job) {
      throw new JobNotFoundError(jobId);
    }

    const retainedOwner = this.readExecutionOwner(jobId);
    if (
      job.status === "completed" ||
      job.status === "cancelled" ||
      ((job.status === "failed" || job.status === "timeout") &&
        retainedOwner === null)
    ) {
      log.warn(
        { jobId, status: job.status },
        "Cannot cancel job in terminal state",
      );
      return job;
    }

    // Persist the terminal state before signalling the attempt. The conditional
    // update prevents a late cancellation from replacing a completed result.
    const now = new Date();
    const cancelled = this.commitJobTransition(
      "job.cancelled",
      () =>
        db
          .update(jobs)
          .set({
            status: "cancelled",
            cancelRequestedAt: now,
            cancelRequestedBy: "user",
            cancelReason: reason,
            completedAt: now,
            errorRetryable: false,
          })
          .where(
            and(
              eq(jobs.id, jobId),
              or(
                eq(jobs.status, "pending"),
                eq(jobs.status, "running"),
                eq(jobs.status, "paused"),
                and(
                  inArray(jobs.status, ["timeout", "failed"]),
                  isNotNull(jobs.executionOwner),
                ),
              ),
            ),
          )
          .returning()
          .get(),
      (saved) => ({
        reason: saved.cancellation?.reason,
        requestedBy: saved.cancellation?.requestedBy,
      }),
    );

    if (!cancelled) return (await this.getJob(jobId)) ?? job;
    this.running.get(jobId)?.cancel(reason);

    log.info({ jobId, correlationId }, "Job cancelled");

    return cancelled;
  }

  /**
   * Retry a failed job.
   */
  async retryJob(jobId: string): Promise<Job> {
    const log = getLogger();

    const job = await this.getJob(jobId);
    if (!job) {
      throw new JobNotFoundError(jobId);
    }

    if (
      job.status !== "failed" &&
      job.status !== "cancelled" &&
      job.status !== "timeout"
    ) {
      throw new Error(`Cannot retry job in status: ${job.status}`);
    }

    if (!this.handlers.has(job.type)) {
      throw new NoHandlerError(job.type);
    }

    const owner = this.readExecutionOwner(jobId);
    if (!isJobOwnerGone(owner)) throw new JobOwnershipError(jobId);

    // Reset job state
    const retried = this.commitJobTransition(
      "job.retrying",
      () =>
        db
          .update(jobs)
          .set({
            status: "pending",
            errorCode: null,
            errorMessage: null,
            errorStack: null,
            errorRetryable: null,
            startedAt: null,
            completedAt: null,
            cancelRequestedAt: null,
            cancelRequestedBy: null,
            cancelReason: null,
            retryNextAt: null,
            executionOwner: null,
            progressCurrent: 0,
            progressMessage: "Queued (retry)",
          })
          .where(
            and(
              eq(jobs.id, jobId),
              eq(jobs.status, job.status),
              owner === null
                ? isNull(jobs.executionOwner)
                : eq(jobs.executionOwner, owner),
            ),
          )
          .returning()
          .get(),
      () => ({ requestedBy: "user" }),
    );
    if (!retried) return (await this.getJob(jobId)) ?? job;

    log.info({ jobId }, "Job queued for retry");

    // Trigger queue processing
    this.processQueue().catch((err) => {
      log.error({ error: err }, "Error processing job queue");
    });

    return retried;
  }

  /**
   * Pause a running job (if handler supports it).
   */
  async pauseJob(jobId: string): Promise<Job> {
    const job = await this.getJob(jobId);
    if (!job) {
      throw new JobNotFoundError(jobId);
    }

    if (job.status !== "running") {
      throw new Error(`Cannot pause job in status: ${job.status}`);
    }

    const execution = this.running.get(jobId);
    if (!execution?.supportsPause()) {
      throw new JobControlUnsupportedError(jobId, "pause");
    }
    if (this.readExecutionOwner(jobId) !== execution.owner) {
      throw new JobOwnershipError(jobId);
    }
    await execution.pause();

    if (execution && this.running.get(jobId) !== execution) {
      return (await this.getJob(jobId)) ?? job;
    }

    const paused = this.commitJobTransition(
      "job.paused",
      () =>
        db
          .update(jobs)
          .set({ status: "paused" })
          .where(
            and(
              eq(jobs.id, jobId),
              eq(jobs.status, "running"),
              eq(jobs.executionOwner, execution.owner),
            ),
          )
          .returning()
          .get(),
      () => ({}),
    );
    if (!paused) return (await this.getJob(jobId)) ?? job;

    if (execution) execution.job.status = "paused";
    return paused;
  }

  /**
   * Resume a paused job.
   */
  async resumeJob(jobId: string): Promise<Job> {
    const job = await this.getJob(jobId);
    if (!job) {
      throw new JobNotFoundError(jobId);
    }

    if (job.status !== "paused") {
      throw new Error(`Cannot resume job in status: ${job.status}`);
    }

    const execution = this.running.get(jobId);
    const owner = this.readExecutionOwner(jobId);
    if (execution) {
      if (owner !== execution.owner) throw new JobOwnershipError(jobId);
      await execution.resume();
    } else if (!this.handlers.has(job.type)) {
      // A recovered paused job can be requeued, but only to a usable worker.
      throw new NoHandlerError(job.type);
    } else if (!isJobOwnerGone(owner)) {
      throw new JobOwnershipError(jobId);
    }
    if (execution && this.running.get(jobId) !== execution) {
      return (await this.getJob(jobId)) ?? job;
    }

    // A paused handler still owns its worker slot. Requeue only recovered jobs
    // that have no live execution, otherwise completion could start them twice.
    const status = execution ? "running" : "pending";
    const resumed = this.commitJobTransition(
      "job.resumed",
      () =>
        db
          .update(jobs)
          .set({
            status,
            executionOwner: execution ? execution.owner : null,
            errorCode: null,
            errorMessage: null,
            errorStack: null,
            errorRetryable: null,
            retryNextAt: null,
          })
          .where(
            and(
              eq(jobs.id, jobId),
              eq(jobs.status, "paused"),
              owner === null
                ? isNull(jobs.executionOwner)
                : eq(jobs.executionOwner, owner),
            ),
          )
          .returning()
          .get(),
      () => ({}),
    );
    if (!resumed) return (await this.getJob(jobId)) ?? job;

    if (execution) execution.job.status = status;

    // Trigger queue processing
    this.processQueue().catch((err) => {
      baseLogger.error({ error: err }, "Error processing job queue");
    });

    return resumed;
  }

  /**
   * Get job output.
   */
  async getJobOutput(jobId: string): Promise<Record<string, unknown> | null> {
    const job = await this.getJob(jobId);
    if (!job) {
      throw new JobNotFoundError(jobId);
    }

    return job.output ?? null;
  }

  /**
   * Get job logs.
   */
  async getJobLogs(jobId: string, limit = 100): Promise<JobLogEntry[]> {
    const rows = await db
      .select()
      .from(jobLogs)
      .where(eq(jobLogs.jobId, jobId))
      .orderBy(desc(jobLogs.timestamp))
      .limit(limit);

    return rows.map((row) => {
      const entry: JobLogEntry = {
        id: row.id,
        jobId: row.jobId,
        level: row.level as JobLogLevel,
        message: row.message,
        timestamp: row.timestamp,
      };
      if (row.data) entry.data = row.data as Record<string, unknown>;
      if (row.durationMs !== null) entry.durationMs = row.durationMs;
      return entry;
    });
  }

  // ==========================================================================
  // Internal Methods
  // ==========================================================================

  private readExecutionOwner(jobId: string): string | null {
    return (
      db
        .select({ owner: jobs.executionOwner })
        .from(jobs)
        .where(eq(jobs.id, jobId))
        .get()?.owner ?? null
    );
  }

  /** Fence every callback by the attempt that produced it, not just job status. */
  private ownsAttempt(job: Job) {
    const owner = this.attemptOwners.get(job);
    return owner === undefined
      ? isNull(jobs.executionOwner)
      : eq(jobs.executionOwner, owner);
  }

  isExecutionCurrent(jobId: string, owner: string): boolean {
    return (
      db
        .select({ id: jobs.id })
        .from(jobs)
        .where(
          and(
            eq(jobs.id, jobId),
            eq(jobs.executionOwner, owner),
            or(eq(jobs.status, "running"), eq(jobs.status, "paused")),
          ),
        )
        .get() !== undefined
    );
  }

  /**
   * Update job progress in database and emit event.
   */
  async updateJobProgress(
    jobId: string,
    progress: JobProgress,
    owner: string,
  ): Promise<void> {
    this.commitJobTransition(
      "job.progress",
      () =>
        db
          .update(jobs)
          .set({
            progressCurrent: progress.current,
            progressTotal: progress.total,
            progressMessage: progress.message,
            progressStage: progress.stage,
          })
          .where(
            and(
              eq(jobs.id, jobId),
              eq(jobs.executionOwner, owner),
              or(eq(jobs.status, "running"), eq(jobs.status, "paused")),
            ),
          )
          .returning()
          .get(),
      (saved) => ({ progress: saved.progress }),
    );
  }

  /**
   * Save checkpoint state.
   */
  async saveCheckpoint(
    jobId: string,
    state: unknown,
    owner: string,
  ): Promise<void> {
    db.update(jobs)
      .set({
        checkpointState: state,
        checkpointAt: new Date(),
      })
      .where(
        and(
          eq(jobs.id, jobId),
          eq(jobs.executionOwner, owner),
          or(eq(jobs.status, "running"), eq(jobs.status, "paused")),
        ),
      )
      .run();
  }

  /**
   * Get checkpoint state.
   */
  async getCheckpoint(jobId: string): Promise<unknown | null> {
    const rows = await db
      .select({ checkpointState: jobs.checkpointState })
      .from(jobs)
      .where(eq(jobs.id, jobId))
      .limit(1);

    return rows[0]?.checkpointState ?? null;
  }

  /**
   * Add a log entry for a job.
   */
  async addJobLog(
    jobId: string,
    level: JobLogLevel,
    message: string,
    data?: Record<string, unknown>,
  ): Promise<void> {
    const id = crypto.randomUUID();

    await db.insert(jobLogs).values({
      id,
      jobId,
      level,
      message,
      data,
      timestamp: new Date(),
    });

    // Also log to service logger
    const logMethod =
      level === "error" ? "error" : level === "warn" ? "warn" : "info";
    baseLogger[logMethod]({ jobId, ...data }, message);
  }

  /**
   * Process pending jobs from the queue.
   */
  private async pollQueue(): Promise<void> {
    if (!this.started) return;
    this.recoverStaleJobs();
    await this.processQueue();
  }

  private async processQueue(): Promise<void> {
    if (
      !this.started ||
      getMaintenanceState().mode !== "running" ||
      this.handlers.size === 0
    )
      return;

    const globalLimit = this.config.concurrency.global;
    const blockedTypes = new Set<JobType>();
    const blockedSessions = new Set<string>();

    while (this.started && getMaintenanceState().mode === "running") {
      const free = globalLimit - this.running.size - this.starting.size;
      if (free <= 0) return;

      // Fetch at most one batch of runnable slots. Once a group reaches its
      // cap, skip its entire backlog in SQLite on the next pass.
      const rows = await db
        .select()
        .from(jobs)
        .where(
          and(
            eq(jobs.status, "pending"),
            isNull(jobs.executionOwner),
            inArray(jobs.type, [...this.handlers.keys()]),
            or(isNull(jobs.retryNextAt), lte(jobs.retryNextAt, new Date())),
            notInArray(jobs.type, [...blockedTypes]),
            or(
              isNull(jobs.sessionId),
              this.config.concurrency.perSession <= 0
                ? eq(jobs.sessionId, "")
                : notInArray(jobs.sessionId, [...blockedSessions]),
            ),
            notInArray(jobs.id, [
              ...this.starting.keys(),
              ...this.running.keys(),
            ]),
          ),
        )
        .orderBy(desc(jobs.priority), jobs.createdAt, sql`rowid`)
        .limit(free);

      if (rows.length === 0) return;
      for (const row of rows) {
        // Other queue polls can reserve slots while this select is pending.
        if (
          !this.started ||
          getMaintenanceState().mode !== "running" ||
          this.running.size + this.starting.size >= globalLimit
        )
          return;
        if (this.starting.has(row.id) || this.running.has(row.id)) continue;
        const job = this.rowToJob(row);
        const handler = this.handlers.get(job.type);
        if (!handler) continue;
        const admission = this.claimJob(job);
        if ("blocked" in admission) {
          if (admission.blocked === "global") return;
          if (admission.blocked === "type") blockedTypes.add(job.type);
          if (admission.blocked === "session" && job.sessionId)
            blockedSessions.add(job.sessionId);
          continue;
        }

        this.starting.set(job.id, { type: job.type, sessionId: job.sessionId });
        this.startJob(job, handler, admission)
          .catch((err) => {
            baseLogger.error(
              { jobId: job.id, error: err },
              "Failed to start job",
            );
          })
          .finally(() => {
            this.starting.delete(job.id);
            this.processQueue().catch((err) => {
              baseLogger.error({ error: err }, "Error processing job queue");
            });
          });
      }
    }
  }

  /** Count shared ownership and claim under the same SQLite write lock. */
  private claimJob(job: Job): JobAdmission {
    const admission = sqlite
      .transaction((): JobAdmission => {
        const { concurrency } = this.config;
        // Paused work and terminal jobs still settling cancellation retain their
        // capacity. A stale timestamp is never sufficient to free a slot.
        const counts = db
          .select({
            total: sql<number>`count(*)`,
            type: sql<number>`coalesce(sum(case when ${jobs.type} = ${job.type} then 1 else 0 end), 0)`,
            session: sql<number>`coalesce(sum(case when ${jobs.sessionId} = ${job.sessionId ?? null} then 1 else 0 end), 0)`,
          })
          .from(jobs)
          .where(or(isNotNull(jobs.executionOwner), eq(jobs.status, "running")))
          .get();
        if ((counts?.total ?? 0) >= concurrency.global)
          return { blocked: "global" };
        if (
          (counts?.type ?? 0) >=
          (concurrency.perType[job.type] ?? concurrency.global)
        )
          return { blocked: "type" };
        if (job.sessionId && (counts?.session ?? 0) >= concurrency.perSession)
          return { blocked: "session" };

        const startedAt = new Date();
        const owner = JSON.stringify({
          ...jobExecutor,
          attemptId: crypto.randomUUID(),
        });
        const claimed = db
          .update(jobs)
          .set({
            status: "running",
            startedAt,
            progressMessage: "Starting",
            executionOwner: owner,
          })
          .where(
            and(
              eq(jobs.id, job.id),
              eq(jobs.status, "pending"),
              isNull(jobs.executionOwner),
              or(isNull(jobs.retryNextAt), lte(jobs.retryNextAt, startedAt)),
            ),
          )
          .returning()
          .get();
        if (!claimed) return { blocked: "unavailable" };
        const snapshot = this.rowToJob(claimed);
        appendJobEvent("job.started", snapshot, {
          estimatedDurationMs: snapshot.estimatedDurationMs,
        });
        return { owner, startedAt };
      })
      .immediate();
    this.flushJobEvents();
    return admission;
  }

  /**
   * Recover jobs that were left running when the service stopped.
   */
  private recoverStaleJobs(): void {
    const staleJobs = db
      .select({
        id: jobs.id,
        type: jobs.type,
        status: jobs.status,
        executionOwner: jobs.executionOwner,
        retryAttempts: jobs.retryAttempts,
        retryMaxAttempts: jobs.retryMaxAttempts,
        retryBackoffMs: jobs.retryBackoffMs,
      })
      .from(jobs)
      .where(
        and(
          or(isNotNull(jobs.executionOwner), eq(jobs.status, "running")),
          this.recoveryCursor ? gt(jobs.id, this.recoveryCursor) : undefined,
        ),
      )
      .orderBy(jobs.id)
      .limit(MAX_JOB_RECOVERIES_PER_POLL)
      .all();

    for (const row of staleJobs) {
      if (!isJobOwnerGone(row.executionOwner)) continue;
      if (
        row.executionOwner !== null &&
        ["completed", "failed", "cancelled", "timeout"].includes(row.status)
      ) {
        // A peer can die after recording a terminal state but before its
        // cancellation cleanup releases ownership. Preserve all result/error
        // evidence and never replay this operation just to reclaim capacity.
        db.update(jobs)
          .set({ executionOwner: null })
          .where(
            and(
              eq(jobs.id, row.id),
              eq(jobs.status, row.status),
              eq(jobs.executionOwner, row.executionOwner),
            ),
          )
          .run();
        continue;
      }
      if (row.status !== "running" && row.status !== "paused") continue;
      // Only a worker with this handler can classify interrupted work as safe
      // to replay. An incapable observer must not quarantine it ahead of the
      // capable worker and silently suppress that worker's recovery policy.
      if (!this.handlers.has(row.type as JobType)) continue;
      // A previously recovered or deliberately paused job remains paused across
      // restarts. An ownerless legacy running row is never automatically replayed.
      if (row.status === "paused" && row.executionOwner === null) continue;
      const replaySafe =
        row.executionOwner !== null &&
        this.handlers.get(row.type as JobType)?.recovery === "retry";
      const retry =
        row.status === "running" &&
        replaySafe &&
        row.retryAttempts < row.retryMaxAttempts;
      const exhausted = row.status === "running" && replaySafe && !retry;
      const status = retry ? "pending" : exhausted ? "failed" : "paused";
      const backoffMs = Math.min(
        row.retryBackoffMs *
          this.config.retry.backoffMultiplier ** row.retryAttempts,
        this.config.retry.maxBackoffMs,
      );
      const nextRetryAt = retry
        ? new Date(Math.ceil((Date.now() + backoffMs) / 1000) * 1000)
        : null;
      const message = retry
        ? "Interrupted worker; replay-safe job queued for retry"
        : exhausted
          ? "Worker stopped during execution; automatic recovery retry budget exhausted"
          : "Worker stopped during execution. Review saved progress and external effects before explicitly resuming or cancelling.";
      const recovered = this.commitJobTransition(
        retry
          ? "job.retrying"
          : status === "paused"
            ? "job.paused"
            : "job.failed",
        () =>
          db
            .update(jobs)
            .set({
              status,
              executionOwner: null,
              progressMessage: message,
              completedAt: exhausted ? new Date() : null,
              retryAttempts: row.retryAttempts + (retry ? 1 : 0),
              retryBackoffMs: retry ? backoffMs : row.retryBackoffMs,
              retryNextAt: nextRetryAt,
              errorCode: "JOB_INTERRUPTED",
              errorMessage: message,
              errorRetryable: retry,
            })
            .where(
              and(
                eq(jobs.id, row.id),
                eq(jobs.status, row.status),
                row.executionOwner === null
                  ? isNull(jobs.executionOwner)
                  : eq(jobs.executionOwner, row.executionOwner),
              ),
            )
            .returning()
            .get(),
        (saved) => ({
          error: saved.error,
          willRetry: retry,
          ...(nextRetryAt && { nextRetryAt }),
        }),
      );
      if (!recovered) continue;
      baseLogger.warn({ jobId: row.id, status, willRetry: retry }, message);
    }
    // Rotate past live owners too, so a busy first batch cannot hide dead
    // attempts indefinitely. The next poll wraps after reaching the end.
    this.recoveryCursor =
      staleJobs.length === MAX_JOB_RECOVERIES_PER_POLL
        ? staleJobs[staleJobs.length - 1]!.id
        : undefined;
  }

  /**
   * Start executing a job.
   */
  private async startJob(
    job: Job,
    handler: JobHandler,
    admission: { owner: string; startedAt: Date },
  ): Promise<void> {
    const log = createChildLogger({
      jobId: job.id,
      jobType: job.type,
      correlationId: job.correlationId,
    });

    // claimJob and registration run without an intervening await, so a local
    // cancellation cannot fall between durable admission and its handler.
    const { owner, startedAt } = admission;
    this.attemptOwners.set(job, owner);

    job.status = "running";
    job.startedAt = startedAt;
    job.progress.message = "Starting";

    log.info("Job started");

    // Create execution
    const { timeouts } = this.config;
    const timeoutMs = timeouts.perType[job.type] ?? timeouts.default;
    const execution = new JobExecution(job, handler, this, timeoutMs, owner);
    this.running.set(job.id, execution);
    this.starting.delete(job.id);

    // Capture the execution outcome before touching storage. A failure to save
    // a completed result must never be treated as a handler failure or replay.
    let executionFailed = false;
    let executionError: unknown;
    try {
      await execution.run();
    } catch (error) {
      executionFailed = true;
      executionError = error;
    }
    const finishedAt = new Date();
    let interruptedError: unknown;
    if (!executionFailed) {
      if (!job.cancellation) {
        let captureError: JobError | undefined;
        try {
          // Detach the JSON result once. A handler retaining and mutating its
          // return value cannot change an outcome waiting for durable storage.
          const serialized = JSON.stringify(job.output);
          if (serialized === undefined) delete job.output;
          else job.output = JSON.parse(serialized) as Record<string, unknown>;
        } catch {
          // The external work already happened. An unserializable result is
          // never permission to repeat its effects through execution retries.
          captureError = {
            code: "JOB_RESULT_INVALID",
            message:
              "The completed handler returned a result that cannot be stored as JSON. Review its effects before explicitly retrying.",
            retryable: false,
          };
        }
        if (captureError) {
          const error = captureError;
          await this.persistJobOutcome(execution, () =>
            this.failJob(job, error, "failed", false, finishedAt),
          );
        } else {
          await this.persistJobOutcome(execution, () =>
            this.completeJob(job, finishedAt),
          );
        }
      }
    } else if (!(executionError instanceof JobCancelledException)) {
      if (execution.wasStopped()) {
        const retryable =
          execution.canRetryInterruption() &&
          job.retry.attempts < job.retry.maxAttempts;
        const error = executionError;
        await this.persistJobOutcome(execution, () =>
          this.failJob(
            job,
            {
              code:
                error instanceof JobTimeoutError
                  ? "JOB_TIMEOUT"
                  : "JOB_INTERRUPTED",
              message:
                (error instanceof Error ? error.message : String(error)) +
                ". Waiting for the original operation and cleanup to settle before releasing ownership.",
              retryable,
            },
            error instanceof JobTimeoutError ? "timeout" : "failed",
            true,
            finishedAt,
          ),
        );
        if (retryable) interruptedError = error;
      } else {
        await this.persistJobOutcome(execution, () =>
          this.handleJobError(job, executionError, false, finishedAt),
        );
      }
    }

    // Timeout and cancellation bound the worker wait, not the external
    // operation's lifetime. Retain its slot until cleanup and all captured
    // state changes have settled. Every callback is fenced by this owner.
    void execution
      .settled()
      .then(async () => {
        const settledAt = new Date();
        await this.persistJobOutcome(execution, async () => {
          if (interruptedError !== undefined) {
            await this.handleJobError(job, interruptedError, true, settledAt);
          }
          // Also release cancellations accepted by another gateway.
          db.update(jobs)
            .set({ executionOwner: null })
            .where(
              and(
                eq(jobs.id, job.id),
                eq(jobs.executionOwner, owner),
                inArray(jobs.status, [
                  "completed",
                  "failed",
                  "cancelled",
                  "timeout",
                ]),
              ),
            )
            .run();
        });
      })
      .catch(async (error) => {
        // Failed cleanup cannot certify stopped external effects. Preserve the
        // owner and require review rather than quietly enabling another copy.
        baseLogger.error(
          { jobId: job.id, error },
          "Job settlement failed; ownership retained",
        );
        await this.persistJobOutcome(execution, async () => {
          this.commitJobTransition(
            "job.failed",
            () =>
              db
                .update(jobs)
                .set({
                  errorCode: "JOB_CLEANUP_FAILED",
                  errorMessage:
                    "The original execution or cancellation cleanup could not be settled safely. Review external effects before recovery.",
                  errorRetryable: false,
                })
                .where(and(eq(jobs.id, job.id), eq(jobs.executionOwner, owner)))
                .returning()
                .get(),
            (saved) => ({
              error: saved.error,
              willRetry: false,
              requiresReview: true,
            }),
          );
        });
      })
      .finally(() => {
        if (this.running.get(job.id) === execution) {
          this.running.delete(job.id);
        }
        void this.processQueue().catch((error) => {
          baseLogger.error(
            { error },
            "Error processing job queue after settlement",
          );
        });
      });
  }

  /**
   * Complete a job successfully.
   */
  private async completeJob(job: Job, now: Date): Promise<void> {
    const durationMs = job.startedAt
      ? now.getTime() - job.startedAt.getTime()
      : 0;

    const completed = this.commitJobTransition(
      "job.completed",
      () =>
        db
          .update(jobs)
          .set({
            status: "completed",
            completedAt: now,
            actualDurationMs: durationMs,
            output: job.output,
            progressCurrent: job.progress.total,
            progressMessage: "Completed",
            errorCode: null,
            errorMessage: null,
            errorStack: null,
            errorRetryable: null,
            retryNextAt: null,
            executionOwner: null,
          })
          .where(
            and(
              eq(jobs.id, job.id),
              this.ownsAttempt(job),
              or(eq(jobs.status, "running"), eq(jobs.status, "paused")),
            ),
          )
          .returning()
          .get(),
      (saved) => ({
        durationMs: saved.actualDurationMs,
        // Session archives belong on the authorized result endpoint, not in
        // event logs that may be routed to external notification destinations.
        ...(saved.type === "session_export"
          ? { outputUrl: `/jobs/${saved.id}/output` }
          : { output: saved.output }),
      }),
    );
    if (!completed) return;

    job.status = "completed";
    job.completedAt = now;
    job.actualDurationMs = durationMs;
    job.progress.current = job.progress.total;
    job.progress.percentage = 100;
    job.progress.message = "Completed";
    delete job.error;
    delete job.retry.nextRetryAt;

    baseLogger.info({ jobId: job.id, durationMs }, "Job completed");
  }

  /**
   * Fail a job with an error.
   */
  private async failJob(
    job: Job,
    error: JobError,
    status: "failed" | "timeout" = "failed",
    retainOwner = false,
    now = new Date(),
  ): Promise<void> {
    const durationMs = job.startedAt
      ? now.getTime() - job.startedAt.getTime()
      : 0;

    const failed = this.commitJobTransition(
      "job.failed",
      () =>
        db
          .update(jobs)
          .set({
            status,
            completedAt: now,
            actualDurationMs: durationMs,
            errorCode: error.code,
            errorMessage: error.message,
            errorStack: error.stack,
            errorRetryable: error.retryable,
            retryNextAt: null,
            ...(!retainOwner && { executionOwner: null }),
          })
          .where(
            and(
              eq(jobs.id, job.id),
              this.ownsAttempt(job),
              or(
                eq(jobs.status, "pending"),
                eq(jobs.status, "running"),
                eq(jobs.status, "paused"),
              ),
            ),
          )
          .returning()
          .get(),
      (saved) => ({
        error: saved.error,
        willRetry: false,
      }),
    );
    if (!failed) return;

    job.status = status;
    job.completedAt = now;
    job.actualDurationMs = durationMs;
    job.error = error;
    delete job.retry.nextRetryAt;

    baseLogger.error({ jobId: job.id, error }, "Job failed");
  }

  /**
   * Handle a job execution error with potential retry.
   */
  private async handleJobError(
    job: Job,
    error: unknown,
    settledInterruption = false,
    finishedAt = new Date(),
  ): Promise<void> {
    if (job.cancellation) return;
    const isRetryable =
      error instanceof Error &&
      !(error instanceof JobValidationError) &&
      !error.message.includes("validation") &&
      job.retry.attempts < job.retry.maxAttempts;

    const stack = error instanceof Error ? error.stack : undefined;
    const jobError: JobError = {
      code:
        error instanceof JobValidationError
          ? "VALIDATION_ERROR"
          : error instanceof JobTimeoutError
            ? "JOB_TIMEOUT"
            : error instanceof Error
              ? error.name
              : "UNKNOWN_ERROR",
      message: error instanceof Error ? error.message : String(error),
      retryable: isRetryable,
      ...(stack && { stack }),
    };

    if (isRetryable) {
      const retryConfig = this.config.retry;

      // Schedule retry
      const backoffMs = Math.min(
        job.retry.backoffMs *
          retryConfig.backoffMultiplier ** job.retry.attempts,
        retryConfig.maxBackoffMs,
      );
      const desiredRetryAtMs = finishedAt.getTime() + backoffMs;
      // Drizzle SQLite `timestamp` columns store epoch seconds (floor). Round up
      // so we never make the job eligible *before* the intended retry time.
      const nextRetryAtSeconds =
        backoffMs > 0
          ? Math.ceil(desiredRetryAtMs / 1000)
          : Math.floor(desiredRetryAtMs / 1000);
      const nextRetryAt = new Date(nextRetryAtSeconds * 1000);

      const retried = this.commitJobTransition(
        "job.retrying",
        () =>
          db
            .update(jobs)
            .set({
              status: "pending",
              retryAttempts: job.retry.attempts + 1,
              retryBackoffMs: backoffMs,
              retryNextAt: nextRetryAt,
              errorCode: jobError.code,
              errorMessage: jobError.message,
              errorStack: jobError.stack,
              errorRetryable: jobError.retryable,
              executionOwner: null,
              progressMessage: `Retry scheduled (${job.retry.attempts + 1}/${job.retry.maxAttempts})`,
            })
            .where(
              and(
                eq(jobs.id, job.id),
                this.ownsAttempt(job),
                or(
                  eq(jobs.status, "running"),
                  eq(jobs.status, "paused"),
                  ...(settledInterruption
                    ? [eq(jobs.status, "timeout"), eq(jobs.status, "failed")]
                    : []),
                ),
              ),
            )
            .returning()
            .get(),
        (saved) => ({
          error: saved.error,
          willRetry: true,
          nextRetryAt: saved.retry.nextRetryAt,
        }),
      );
      if (!retried) return;

      job.status = "pending";
      job.retry.attempts += 1;
      job.retry.backoffMs = backoffMs;
      job.retry.nextRetryAt = nextRetryAt;
      job.error = jobError;

      baseLogger.warn(
        { jobId: job.id, attempt: job.retry.attempts, nextRetryAt },
        "Job scheduled for retry",
      );
    } else {
      await this.failJob(
        job,
        jobError,
        error instanceof JobTimeoutError ? "timeout" : "failed",
        false,
        finishedAt,
      );
    }
  }

  /**
   * Convert database row to Job object.
   */
  private rowToJob(row: typeof jobs.$inferSelect): Job {
    // Guard against division by zero - if progressTotal is 0, percentage is 0
    const percentage =
      row.progressTotal > 0
        ? Math.round((row.progressCurrent / row.progressTotal) * 100)
        : 0;
    const progress: Job["progress"] = {
      current: row.progressCurrent,
      total: row.progressTotal,
      percentage,
      message: row.progressMessage ?? "Unknown",
      ...(row.progressStage && { stage: row.progressStage }),
    };

    const retry: Job["retry"] = {
      attempts: row.retryAttempts,
      maxAttempts: row.retryMaxAttempts,
      backoffMs: row.retryBackoffMs,
      ...(row.retryNextAt && { nextRetryAt: row.retryNextAt }),
    };

    const error: Job["error"] = row.errorCode
      ? {
          code: row.errorCode,
          message: row.errorMessage ?? "Unknown error",
          retryable: row.errorRetryable ?? false,
          ...(row.errorStack && { stack: row.errorStack }),
        }
      : undefined;

    const cancellation: Job["cancellation"] = row.cancelRequestedAt
      ? {
          requestedAt: row.cancelRequestedAt,
          requestedBy: row.cancelRequestedBy ?? "unknown",
          ...(row.cancelReason && { reason: row.cancelReason }),
        }
      : undefined;

    const job: Job = {
      id: row.id,
      type: row.type as JobType,
      status: row.status as JobStatus,
      priority: row.priority as JobPriority,
      input: (row.input as Record<string, unknown>) ?? {},
      progress,
      createdAt: row.createdAt,
      retry,
      metadata: (row.metadata as Record<string, unknown>) ?? {},
    };
    if (row.name) job.name = row.name;
    if (row.sessionId) job.sessionId = row.sessionId;
    if (row.agentId) job.agentId = row.agentId;
    if (row.userId) job.userId = row.userId;
    if (row.output) job.output = row.output as Record<string, unknown>;
    if (row.startedAt) job.startedAt = row.startedAt;
    if (row.completedAt) job.completedAt = row.completedAt;
    if (row.estimatedDurationMs !== null)
      job.estimatedDurationMs = row.estimatedDurationMs;
    if (row.actualDurationMs !== null)
      job.actualDurationMs = row.actualDurationMs;
    if (error) job.error = error;
    if (cancellation) job.cancellation = cancellation;
    if (row.correlationId) job.correlationId = row.correlationId;
    return job;
  }

  /**
   * Clean up old completed/failed jobs.
   */
  async cleanup(): Promise<number> {
    const cleanupConfig = this.config.cleanup;
    const completedCutoff = new Date(
      Date.now() - cleanupConfig.completedRetentionHours * 60 * 60 * 1000,
    );
    const failedCutoff = new Date(
      Date.now() - cleanupConfig.failedRetentionHours * 60 * 60 * 1000,
    );

    const deletedRows = await db
      .delete(jobs)
      .where(
        sql`execution_owner IS NULL AND ((status = 'completed' AND completed_at < ${completedCutoff}) OR (status = 'failed' AND completed_at < ${failedCutoff}))`,
      )
      .returning({ id: jobs.id });

    const deleted = deletedRows.length;
    cleanupDeliveredJobEvents(
      Math.min(completedCutoff.getTime(), failedCutoff.getTime()),
    );
    if (deleted > 0) {
      baseLogger.info({ deleted }, "Cleaned up old jobs");
    }

    return deleted;
  }
}

// ============================================================================
// Singleton Instance
// ============================================================================

let jobServiceInstance: JobService | null = null;

/**
 * Get the job service singleton.
 */
export function getJobService(): JobService {
  if (!jobServiceInstance) {
    jobServiceInstance = new JobService();
  }
  return jobServiceInstance;
}

/**
 * Initialize job service with custom config (for testing).
 */
export function initializeJobService(config?: JobQueueConfig): JobService {
  jobServiceInstance = new JobService(config);
  return jobServiceInstance;
}

/**
 * Clear the job service singleton (for testing).
 */
export function _clearJobService(): void {
  jobServiceInstance = null;
}
