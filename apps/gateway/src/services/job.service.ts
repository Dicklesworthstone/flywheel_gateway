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

import { createCursor, decodeCursor } from "@flywheel/shared/api/pagination";
import {
  and,
  desc,
  eq,
  isNull,
  lt,
  lte,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { db } from "../db/connection";
import { jobLogs, jobs } from "../db/schema";
import { getCorrelationId, getLogger } from "../middleware/correlation";
import type {
  CreateJobInput,
  Job,
  JobContext,
  JobError,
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
import type { Channel } from "../ws/channels";
import { getHub } from "../ws/hub";
import type { MessageType } from "../ws/messages";
import { logger as baseLogger, createChildLogger } from "./logger";
import { withDbSpan, withJobSpan } from "./otel.service";

const JOB_LIST_CURSOR_SHIFT = 10_000_000_000_000;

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

    await this.service.updateJobProgress(this.job.id, this.job.progress);
  }

  async setStage(stage: string): Promise<void> {
    this.throwIfCancelled();
    const progress = this.job.progress;
    progress.stage = stage;
    await this.service.updateJobProgress(this.job.id, progress);
  }

  async checkpoint(state: unknown): Promise<void> {
    this.throwIfCancelled();
    await this.service.saveCheckpoint(this.job.id, state);
  }

  async getCheckpoint(): Promise<unknown | null> {
    return this.service.getCheckpoint(this.job.id);
  }

  isCancelled(): boolean {
    return this.cancelled || this.closed || !!this.job.cancellation;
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

  constructor(
    public readonly job: Job,
    private readonly handler: JobHandler,
    readonly service: JobService,
    private readonly timeoutMs: number,
  ) {
    this.context = new JobExecutionContext(job, job.input, service);
  }

  async run(): Promise<void> {
    const stopped = new Promise<never>((_resolve, reject) => {
      this.rejectStop = reject;
    });
    this.timeout = setTimeout(() => {
      this.stop(new JobTimeoutError(this.job.id, this.timeoutMs));
    }, this.timeoutMs);

    try {
      const output = await withJobSpan(this.job.type, this.job.id, () =>
        Promise.race([
          Promise.resolve().then(async () => {
            this.context.throwIfCancelled();
            const validation = await this.handler.validate(this.job.input);
            this.context.throwIfCancelled();
            if (!validation.valid) {
              throw new JobValidationError(validation.errors);
            }
            return this.handler.execute(this.context);
          }),
          stopped,
        ]),
      );
      this.context.throwIfCancelled();
      this.job.output = output as Record<string, unknown>;
    } finally {
      this.finished = true;
      this.context.close();
      this.rejectStop = undefined;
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
      // Cleanup must not keep the worker slot occupied. Promise.resolve also
      // observes synchronous throws from handlers that violate their contract.
      Promise.resolve()
        .then(() => this.handler.onCancel?.(this.context))
        .catch((err) => {
          baseLogger.error(
            { jobId: this.job.id, error: err },
            "Job cancel handler error",
          );
        });
    }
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

export class JobService {
  private handlers = new Map<JobType, JobHandler>();
  private running = new Map<string, JobExecution>();
  /** Track jobs that are starting but not yet in `running` with their type/session for concurrency checks */
  private starting = new Map<
    string,
    { type: JobType; sessionId: string | undefined }
  >();
  private started = false;
  private pollInterval: ReturnType<typeof setInterval> | null = null;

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
    this.started = true;

    // Reset stuck jobs from previous run
    this.recoverStaleJobs().catch((err) => {
      baseLogger.error({ error: err }, "Error recovering stale jobs");
    });

    const workerConfig = this.config.worker;

    // Start polling for pending jobs
    this.pollInterval = setInterval(() => {
      this.processQueue().catch((err) => {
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
    if (!this.started) return;

    baseLogger.info("Stopping job service");
    // Completion callbacks must not start more work while shutdown drains jobs.
    this.started = false;

    // Stop polling
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }

    // Wait for running jobs with timeout
    const workerConfig = this.config.worker;
    const deadline = Date.now() + workerConfig.shutdownTimeoutMs;

    while (this.running.size > 0 && Date.now() < deadline) {
      await Bun.sleep(100);
    }

    // Cancel remaining jobs
    for (const jobId of this.running.keys()) {
      baseLogger.warn({ jobId }, "Forcefully cancelling job on shutdown");
      await this.cancelJob(jobId, "Service shutdown");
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

    // Persist to database
    await withDbSpan("INSERT", "jobs", () =>
      db.insert(jobs).values({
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
      }),
    );

    log.info({ jobId: id, type: input.type, correlationId }, "Job created");

    this.emitEvent("job.created", job, {
      sessionId: job.sessionId,
      priority: job.priority,
    });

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

    if (
      job.status === "completed" ||
      job.status === "cancelled" ||
      job.status === "failed" ||
      job.status === "timeout"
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
    const cancelled = db
      .update(jobs)
      .set({
        status: "cancelled",
        cancelRequestedAt: now,
        cancelRequestedBy: "user",
        cancelReason: reason,
        completedAt: now,
      })
      .where(
        and(
          eq(jobs.id, jobId),
          or(
            eq(jobs.status, "pending"),
            eq(jobs.status, "running"),
            eq(jobs.status, "paused"),
          ),
        ),
      )
      .returning({ id: jobs.id })
      .all();

    if (cancelled.length === 0) return (await this.getJob(jobId)) ?? job;
    this.running.get(jobId)?.cancel(reason);

    job.status = "cancelled";
    job.cancellation = {
      requestedAt: now,
      requestedBy: "user",
      ...(reason !== null && reason !== undefined && { reason }),
    };
    job.completedAt = now;

    log.info({ jobId, correlationId }, "Job cancelled");

    this.emitEvent("job.cancelled", job, {
      reason,
      requestedBy: "user",
    });

    return job;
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

    // Reset job state
    await db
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
        progressCurrent: 0,
        progressMessage: "Queued (retry)",
      })
      .where(eq(jobs.id, jobId));

    job.status = "pending";
    delete job.error;
    delete job.startedAt;
    delete job.completedAt;
    delete job.cancellation;
    delete job.retry.nextRetryAt;
    job.progress = {
      current: 0,
      total: job.progress.total,
      percentage: 0,
      message: "Queued (retry)",
    };

    log.info({ jobId }, "Job queued for retry");

    // Trigger queue processing
    this.processQueue().catch((err) => {
      log.error({ error: err }, "Error processing job queue");
    });

    return job;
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
    await execution.pause();

    if (execution && this.running.get(jobId) !== execution) {
      return (await this.getJob(jobId)) ?? job;
    }

    const paused = db
      .update(jobs)
      .set({ status: "paused" })
      .where(and(eq(jobs.id, jobId), eq(jobs.status, "running")))
      .returning({ id: jobs.id })
      .all();
    if (paused.length === 0) return (await this.getJob(jobId)) ?? job;

    job.status = "paused";
    if (execution) execution.job.status = "paused";

    this.emitEvent("job.paused", job, {});

    return job;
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
    if (execution) {
      await execution.resume();
    } else if (!this.handlers.has(job.type)) {
      // A recovered paused job can be requeued, but only to a usable worker.
      throw new NoHandlerError(job.type);
    }
    if (execution && this.running.get(jobId) !== execution) {
      return (await this.getJob(jobId)) ?? job;
    }

    // A paused handler still owns its worker slot. Requeue only recovered jobs
    // that have no live execution, otherwise completion could start them twice.
    const status = execution ? "running" : "pending";
    const resumed = db
      .update(jobs)
      .set({ status })
      .where(and(eq(jobs.id, jobId), eq(jobs.status, "paused")))
      .returning({ id: jobs.id })
      .all();
    if (resumed.length === 0) return (await this.getJob(jobId)) ?? job;

    job.status = status;
    if (execution) execution.job.status = status;

    this.emitEvent("job.resumed", job, {});

    // Trigger queue processing
    this.processQueue().catch((err) => {
      baseLogger.error({ error: err }, "Error processing job queue");
    });

    return job;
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

  /**
   * Update job progress in database and emit event.
   */
  async updateJobProgress(jobId: string, progress: JobProgress): Promise<void> {
    const updated = db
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
          or(eq(jobs.status, "running"), eq(jobs.status, "paused")),
        ),
      )
      .returning({ id: jobs.id })
      .all();

    if (updated.length === 0) return;

    const job = await this.getJob(jobId);
    if (job && (job.status === "running" || job.status === "paused")) {
      this.emitEvent("job.progress", job, { progress });
    }
  }

  /**
   * Save checkpoint state.
   */
  async saveCheckpoint(jobId: string, state: unknown): Promise<void> {
    db.update(jobs)
      .set({
        checkpointState: state,
        checkpointAt: new Date(),
      })
      .where(
        and(
          eq(jobs.id, jobId),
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
  private async processQueue(): Promise<void> {
    if (!this.started) return;

    const globalLimit = this.config.concurrency.global;
    const blockedTypes = new Set<JobType>();
    const blockedSessions = new Set<string>();

    while (this.started) {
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
          this.running.size + this.starting.size >= globalLimit
        )
          return;
        if (this.starting.has(row.id) || this.running.has(row.id)) continue;
        const job = this.rowToJob(row);
        const blocked = this.blockedByConcurrency(job);
        if (blocked === "type") {
          blockedTypes.add(job.type);
          continue;
        }
        if (blocked === "session" && job.sessionId) {
          blockedSessions.add(job.sessionId);
          continue;
        }

        this.starting.set(job.id, { type: job.type, sessionId: job.sessionId });
        this.startJob(job)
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

  private blockedByConcurrency(job: Job): "type" | "session" | undefined {
    const { concurrency } = this.config;

    // Check per-type limit
    const typeLimit = concurrency.perType[job.type] ?? concurrency.global;

    // Count running jobs of this type
    let typeCount = 0;
    for (const execution of this.running.values()) {
      if (execution.job.type === job.type) typeCount++;
    }
    // Count starting jobs of this type
    for (const startingJob of this.starting.values()) {
      if (startingJob.type === job.type) typeCount++;
    }

    if (typeCount >= typeLimit) {
      return "type";
    }

    // Check per-session limit
    if (job.sessionId) {
      // Count running jobs for this session
      let sessionCount = Array.from(this.running.values()).filter(
        (e) => e.job.sessionId === job.sessionId,
      ).length;
      // Count starting jobs for this session
      for (const startingJob of this.starting.values()) {
        if (startingJob.sessionId === job.sessionId) sessionCount++;
      }
      if (sessionCount >= concurrency.perSession) {
        return "session";
      }
    }

    return undefined;
  }

  /**
   * Recover jobs that were left running when the service stopped.
   */
  private async recoverStaleJobs(): Promise<void> {
    const staleJobs = await db
      .select()
      .from(jobs)
      .where(eq(jobs.status, "running"));

    if (staleJobs.length === 0) return;

    baseLogger.info(
      { count: staleJobs.length },
      "Recovering stale jobs from previous run",
    );

    // Reset them to pending so they can be picked up again
    // OR mark them failed if we want manual intervention.
    // "pending" is safer for auto-recovery of crashed pod.
    for (const row of staleJobs) {
      await db
        .update(jobs)
        .set({
          status: "pending",
          progressMessage: "Recovered from crash",
          startedAt: null,
          // Don't increment retry count, treat as fresh attempt or maybe increment?
          // Let's increment retry to avoid infinite crash loops if the job ITSELF caused the crash.
          retryAttempts: row.retryAttempts + 1,
          errorMessage: "System crash/restart during execution",
        })
        .where(eq(jobs.id, row.id));

      baseLogger.info({ jobId: row.id }, "Reset stale job to pending");
    }
  }

  /**
   * Start executing a job.
   */
  private async startJob(job: Job): Promise<void> {
    if (!this.started) return;
    const log = createChildLogger({
      jobId: job.id,
      jobType: job.type,
      correlationId: job.correlationId,
    });

    // Get handler
    const handler = this.handlers.get(job.type);
    if (!handler) {
      await this.failJob(job, {
        code: "NO_HANDLER",
        message: `No handler registered for job type: ${job.type}`,
        retryable: false,
      });
      return;
    }

    // Claim synchronously so cancellation cannot fall between the database
    // transition and registration of the execution's cancellation handler.
    const now = new Date();
    const claimed = db
      .update(jobs)
      .set({
        status: "running",
        startedAt: now,
        progressMessage: "Starting",
      })
      .where(
        and(
          eq(jobs.id, job.id),
          eq(jobs.status, "pending"),
          or(isNull(jobs.retryNextAt), lte(jobs.retryNextAt, now)),
        ),
      )
      .returning({ id: jobs.id })
      .all();
    if (claimed.length === 0) return;

    job.status = "running";
    job.startedAt = now;
    job.progress.message = "Starting";

    log.info("Job started");

    this.emitEvent("job.started", job, {
      estimatedDurationMs: job.estimatedDurationMs,
    });

    // Create execution
    const { timeouts } = this.config;
    const timeoutMs = timeouts.perType[job.type] ?? timeouts.default;
    const execution = new JobExecution(job, handler, this, timeoutMs);
    this.running.set(job.id, execution);
    this.starting.delete(job.id);

    // Run the job
    try {
      await execution.run();
      if (!job.cancellation) await this.completeJob(job);
    } catch (error) {
      if (error instanceof JobCancelledException) {
        // Already handled
      } else {
        await this.handleJobError(job, error);
      }
    } finally {
      this.running.delete(job.id);
    }
  }

  /**
   * Complete a job successfully.
   */
  private async completeJob(job: Job): Promise<void> {
    const now = new Date();
    const durationMs = job.startedAt
      ? now.getTime() - job.startedAt.getTime()
      : 0;

    const completed = db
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
      })
      .where(
        and(
          eq(jobs.id, job.id),
          or(eq(jobs.status, "running"), eq(jobs.status, "paused")),
        ),
      )
      .returning({ id: jobs.id })
      .all();
    if (completed.length === 0) return;

    job.status = "completed";
    job.completedAt = now;
    job.actualDurationMs = durationMs;
    job.progress.current = job.progress.total;
    job.progress.percentage = 100;
    job.progress.message = "Completed";
    delete job.error;
    delete job.retry.nextRetryAt;

    baseLogger.info({ jobId: job.id, durationMs }, "Job completed");

    this.emitEvent("job.completed", job, {
      durationMs,
      // The portable archive can contain an entire session transcript. Keep it
      // on the authorized result endpoint instead of copying it into event logs.
      ...(job.type === "session_export"
        ? { outputUrl: `/jobs/${job.id}/output` }
        : { output: job.output }),
    });
  }

  /**
   * Fail a job with an error.
   */
  private async failJob(
    job: Job,
    error: JobError,
    status: "failed" | "timeout" = "failed",
  ): Promise<void> {
    const now = new Date();
    const durationMs = job.startedAt
      ? now.getTime() - job.startedAt.getTime()
      : 0;

    const failed = db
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
      })
      .where(
        and(
          eq(jobs.id, job.id),
          or(
            eq(jobs.status, "pending"),
            eq(jobs.status, "running"),
            eq(jobs.status, "paused"),
          ),
        ),
      )
      .returning({ id: jobs.id })
      .all();
    if (failed.length === 0) return;

    job.status = status;
    job.completedAt = now;
    job.actualDurationMs = durationMs;
    job.error = error;
    delete job.retry.nextRetryAt;

    baseLogger.error({ jobId: job.id, error }, "Job failed");

    this.emitEvent("job.failed", job, {
      error,
      willRetry: false,
      nextRetryAt: undefined,
    });
  }

  /**
   * Handle a job execution error with potential retry.
   */
  private async handleJobError(job: Job, error: unknown): Promise<void> {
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
      const desiredRetryAtMs = Date.now() + backoffMs;
      // Drizzle SQLite `timestamp` columns store epoch seconds (floor). Round up
      // so we never make the job eligible *before* the intended retry time.
      const nextRetryAtSeconds =
        backoffMs > 0
          ? Math.ceil(desiredRetryAtMs / 1000)
          : Math.floor(desiredRetryAtMs / 1000);
      const nextRetryAt = new Date(nextRetryAtSeconds * 1000);

      const retried = db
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
          progressMessage: `Retry scheduled (${job.retry.attempts + 1}/${job.retry.maxAttempts})`,
        })
        .where(
          and(
            eq(jobs.id, job.id),
            or(eq(jobs.status, "running"), eq(jobs.status, "paused")),
          ),
        )
        .returning({ id: jobs.id })
        .all();
      if (retried.length === 0) return;

      job.status = "pending";
      job.retry.attempts += 1;
      job.retry.backoffMs = backoffMs;
      job.retry.nextRetryAt = nextRetryAt;
      job.error = jobError;

      baseLogger.warn(
        { jobId: job.id, attempt: job.retry.attempts, nextRetryAt },
        "Job scheduled for retry",
      );

      this.emitEvent("job.failed", job, {
        error: jobError,
        willRetry: true,
        nextRetryAt,
      });
    } else {
      await this.failJob(
        job,
        jobError,
        error instanceof JobTimeoutError ? "timeout" : "failed",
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
   * Emit a job event via WebSocket.
   */
  private emitEvent(
    type: MessageType,
    job: Job,
    data: Record<string, unknown>,
  ): void {
    try {
      const channel: Channel = { type: "system:jobs" };
      const metadata = job.correlationId
        ? { correlationId: job.correlationId }
        : {};
      getHub().publish(
        channel,
        type,
        {
          jobId: job.id,
          jobType: job.type,
          timestamp: new Date().toISOString(),
          ...data,
        },
        metadata,
      );

      // Also publish to session-specific channel if applicable
      if (job.sessionId) {
        const sessionChannel: Channel = {
          type: "session:job",
          id: job.sessionId,
        };
        getHub().publish(
          sessionChannel,
          type,
          {
            jobId: job.id,
            jobType: job.type,
            timestamp: new Date().toISOString(),
            ...data,
          },
          metadata,
        );
      }
    } catch {
      // Hub may not be initialized yet
    }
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
        sql`(status = 'completed' AND completed_at < ${completedCutoff}) OR (status = 'failed' AND completed_at < ${failedCutoff})`,
      )
      .returning({ id: jobs.id });

    const deleted = deletedRows.length;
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
