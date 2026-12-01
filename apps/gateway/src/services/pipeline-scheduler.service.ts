import { CronExpressionParser } from "cron-parser";
import type {
  PipelineTrigger,
  ScheduleTriggerConfig,
} from "../models/pipeline";
import { logger } from "./logger";
import { getMaintenanceState } from "./maintenance.service";

export class PipelineScheduleError extends Error {
  readonly code = "INVALID_PIPELINE_SCHEDULE";
}

function scheduleDate(
  value: string | undefined,
  field: string,
): number | undefined {
  if (value === undefined) return undefined;
  // A boundary is an instant, while the cron expression uses the schedule's
  // timezone. Never interpret a timezone-less date in the gateway host's zone.
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(
      value,
    )
  ) {
    throw new PipelineScheduleError(
      `${field} must be an ISO timestamp with a timezone`,
    );
  }
  const result = Date.parse(value);
  if (!Number.isFinite(result)) {
    throw new PipelineScheduleError(`${field} must be a valid timestamp`);
  }
  return result;
}

/** Validate before persisting a trigger, including updates that change its type. */
export function validatePipelineTrigger(
  trigger: Pick<PipelineTrigger, "type" | "config">,
): void {
  if (trigger.type !== trigger.config.type) {
    throw new PipelineScheduleError(
      "Trigger type must match its configuration type",
    );
  }
  if (trigger.config.type !== "schedule") return;
  const config = trigger.config.config;
  if (
    config.cron.trim().split(/\s+/).length !== 5 ||
    /\bH(?:\b|\/|\()/i.test(config.cron)
  ) {
    throw new PipelineScheduleError(
      "Use a deterministic five-field cron expression (minute hour day month weekday)",
    );
  }
  const start = scheduleDate(config.startDate, "startDate");
  const end = scheduleDate(config.endDate, "endDate");
  if (start !== undefined && end !== undefined && start > end) {
    throw new PipelineScheduleError("startDate must not be after endDate");
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: config.timezone ?? "UTC" });
    CronExpressionParser.parse(config.cron, { tz: config.timezone ?? "UTC" });
  } catch (error) {
    throw new PipelineScheduleError(
      error instanceof Error ? error.message : "Invalid schedule",
    );
  }
}

/** Next occurrence strictly after `after`; start/end boundaries are inclusive. */
export function nextPipelineSchedule(
  config: ScheduleTriggerConfig,
  after: Date,
): Date | undefined {
  validatePipelineTrigger({
    type: "schedule",
    config: { type: "schedule", config },
  });
  const start = scheduleDate(config.startDate, "startDate");
  const end = scheduleDate(config.endDate, "endDate");
  const cursor = Math.max(
    after.getTime(),
    start === undefined ? after.getTime() : start - 1,
  );
  if (!Number.isFinite(cursor))
    throw new PipelineScheduleError("Invalid schedule cursor");
  if (end !== undefined && cursor >= end) return undefined;
  const expression = CronExpressionParser.parse(config.cron, {
    // Five-field schedules have whole-second precision. Preserve an inclusive
    // start instant without carrying .999 milliseconds into the end-date test.
    currentDate: new Date(Math.floor(cursor / 1_000) * 1_000),
    tz: config.timezone ?? "UTC",
    ...(end !== undefined && { endDate: new Date(end) }),
  });
  return expression.hasNext() ? expression.next().toDate() : undefined;
}

export interface PipelineSchedulerDependencies {
  dispatch(now: Date): Promise<unknown>;
  now(): Date;
  canDispatch(): boolean;
  schedule(callback: () => void, delayMs: number): () => void;
  onError(error: unknown): void;
}

/** One bounded pass at a time; stopping/maintenance prevent future admissions. */
export class PipelineScheduler {
  private running = false;
  private generation = 0;
  private cancelTimer: (() => void) | undefined;
  private inFlight: Promise<void> | undefined;

  constructor(private readonly dependencies: PipelineSchedulerDependencies) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    const generation = ++this.generation;
    if (this.inFlight) {
      void this.inFlight.then(() => this.scheduleNext(generation));
    } else {
      this.scheduleNext(generation);
    }
  }

  stop(): Promise<void> {
    this.running = false;
    this.generation++;
    this.cancelTimer?.();
    this.cancelTimer = undefined;
    return this.inFlight ?? Promise.resolve();
  }

  private scheduleNext(generation: number): void {
    if (!this.running || generation !== this.generation) return;
    this.cancelTimer = this.dependencies.schedule(() => {
      this.cancelTimer = undefined;
      if (!this.running || generation !== this.generation || this.inFlight)
        return;
      const pass = this.tick()
        .catch(this.dependencies.onError)
        .finally(() => {
          if (this.inFlight === pass) this.inFlight = undefined;
          this.scheduleNext(generation);
        });
      this.inFlight = pass;
    }, 1_000);
  }

  private async tick(): Promise<void> {
    if (this.dependencies.canDispatch()) {
      await this.dependencies.dispatch(this.dependencies.now());
    }
  }
}

let scheduler: PipelineScheduler | undefined;

export function startPipelineScheduler(
  dispatch: (now: Date) => Promise<unknown>,
): void {
  scheduler ??= new PipelineScheduler({
    dispatch,
    now: () => new Date(),
    canDispatch: () => getMaintenanceState().mode === "running",
    schedule: (callback, delayMs) => {
      const timer = setTimeout(callback, delayMs);
      timer.unref();
      return () => clearTimeout(timer);
    },
    onError: (error) =>
      logger.error({ error }, "Scheduled pipeline dispatch failed"),
  });
  scheduler.start();
}

export function stopPipelineScheduler(): Promise<void> {
  return scheduler?.stop() ?? Promise.resolve();
}
