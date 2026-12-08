import { sqlite } from "../db";
import type {
  ApprovalRecord,
  PipelineRun,
  PipelineStep,
} from "../models/pipeline";
import { getHub, type WebSocketHub } from "../ws/hub";
import type { MessageType } from "../ws/messages";
import { logger } from "./logger";

type PipelineEventType = Extract<MessageType, `pipeline.${string}`>;
type ApprovalState = Record<
  string,
  { records: ApprovalRecord[]; deadline?: number }
>;

interface ApprovalProjection {
  received: number;
  required: number;
  votes: number;
  pending: boolean;
  deadline?: string;
  decision?: "approved" | "rejected";
}

interface StepProjection {
  id: string;
  type: PipelineStep["type"];
  status: PipelineStep["status"];
  approval?: ApprovalProjection;
}

interface RunProjection {
  pipelineId: string;
  runId: string;
  pipelineVersion: number;
  status: PipelineRun["status"];
  currentStepIndex: number;
  completedStepCount: number;
  totalStepCount: number;
  startedAt: string;
  completedAt?: string;
  durationMs?: number;
  steps: StepProjection[];
}

/** Public invalidation events deliberately exclude execution input, output,
 * commands, approval messages/comments, identities and error descriptions. */
export interface PipelineEventPayload extends Omit<RunProjection, "steps"> {
  eventId: string;
  step?: Pick<StepProjection, "id" | "type" | "status">;
  approval?: Omit<ApprovalProjection, "pending" | "votes"> & { stepId: string };
}

const MAX_PENDING_EVENTS = 20_000;
const LEASE_MS = 30_000;
let worker: ReturnType<typeof setInterval> | undefined;

/** Also used by the pipeline store's legacy table initialization path. */
export function ensurePipelineEventTables(): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS pipeline_event_projections (
      run_id TEXT PRIMARY KEY REFERENCES pipeline_runs(id) ON DELETE CASCADE,
      projection_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS pipeline_event_outbox (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE,
      pipeline_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      message_type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      all_message_id TEXT,
      run_message_id TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      available_at INTEGER NOT NULL,
      lease_token TEXT,
      lease_until INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS pipeline_event_outbox_run_sequence_idx
      ON pipeline_event_outbox(run_id, sequence);
    CREATE INDEX IF NOT EXISTS pipeline_event_outbox_available_idx
      ON pipeline_event_outbox(available_at, sequence);
  `);
}

function projectRun(run: PipelineRun, approvals: ApprovalState): RunProjection {
  const steps = run.steps.map((step): StepProjection => {
    const checkpoint = Object.hasOwn(approvals, step.id)
      ? approvals[step.id]
      : undefined;
    let approval: ApprovalProjection | undefined;
    if (step.config.type === "approval" && checkpoint) {
      const received = checkpoint.records.filter(
        (record) => record.decision === "approved",
      ).length;
      const required = step.config.config.minApprovals ?? 1;
      const decision = checkpoint.records.at(-1)?.decision;
      approval = {
        received,
        required,
        votes: checkpoint.records.length,
        pending:
          run.status === "running" &&
          step.status === "running" &&
          received < required &&
          !checkpoint.records.some(
            (record) => record.decision === "rejected",
          ) &&
          (checkpoint.deadline === undefined ||
            checkpoint.deadline > Date.now()),
        ...(checkpoint.deadline !== undefined && {
          deadline: new Date(checkpoint.deadline).toISOString(),
        }),
        ...(decision && { decision }),
      };
    }
    return {
      id: step.id,
      type: step.type,
      status: step.status,
      ...(approval && { approval }),
    };
  });
  return {
    pipelineId: run.pipelineId,
    runId: run.id,
    pipelineVersion: run.pipelineVersion,
    status: run.status,
    currentStepIndex: run.currentStepIndex,
    completedStepCount: steps.filter((step) =>
      ["completed", "failed", "skipped", "cancelled"].includes(step.status),
    ).length,
    totalStepCount: steps.length,
    startedAt: run.startedAt.toISOString(),
    ...(run.completedAt && { completedAt: run.completedAt.toISOString() }),
    ...(run.durationMs !== undefined && { durationMs: run.durationMs }),
    steps,
  };
}

/** Called only inside the transaction saving the corresponding run checkpoint.
 * Pure DB writes here: nested admissions may still be rolled back by their
 * parent transaction. The worker alone publishes after the outer commit. */
export function recordPipelineEvents(
  run: PipelineRun,
  approvals: ApprovalState,
  previousStatus: PipelineRun["status"] | undefined,
): void {
  if (!sqlite.inTransaction)
    throw new Error("Pipeline events require a run transaction");
  const previousRow = sqlite
    .query<{ projection_json: string }, [string]>(
      "SELECT projection_json FROM pipeline_event_projections WHERE run_id = ?",
    )
    .get(run.id);
  const previous = previousRow
    ? (JSON.parse(previousRow.projection_json) as RunProjection)
    : undefined;
  const next = projectRun(run, approvals);
  const { steps, ...summary } = next;
  const events: Array<{
    type: PipelineEventType;
    payload: PipelineEventPayload;
  }> = [];
  const emit = (
    type: PipelineEventType,
    step?: StepProjection,
    includeApproval = false,
  ) => {
    const approval = includeApproval ? step?.approval : undefined;
    events.push({
      type,
      payload: {
        ...summary,
        eventId: crypto.randomUUID(),
        ...(step && {
          step: { id: step.id, type: step.type, status: step.status },
        }),
        ...(approval && {
          approval: {
            stepId: step!.id,
            received: approval.received,
            required: approval.required,
            ...(approval.deadline && { deadline: approval.deadline }),
            ...(approval.decision && { decision: approval.decision }),
          },
        }),
      },
    });
  };
  const oldStatus = previous?.status ?? previousStatus;
  const statusChanged = oldStatus !== run.status;
  if (statusChanged && run.status === "running") {
    emit(
      oldStatus === "paused" ? "pipeline.run_resumed" : "pipeline.run_started",
    );
  }
  const oldSteps = new Map(previous?.steps.map((step) => [step.id, step]));
  for (const step of steps) {
    // On upgrade, existing runs get one authoritative progress snapshot. Do
    // not invent historical step transitions or re-announce saved votes.
    if (!previous && previousStatus !== undefined) continue;
    const old = oldSteps.get(step.id);
    if (old?.status !== step.status) {
      const types = {
        running: "pipeline.step_started",
        completed: "pipeline.step_completed",
        failed: "pipeline.step_failed",
        skipped: "pipeline.step_skipped",
      } as const;
      if (step.status in types)
        emit(types[step.status as keyof typeof types], step);
    }
    if (step.approval?.pending && !old?.approval?.pending) {
      emit("pipeline.approval_pending", step, true);
    }
    if (step.approval && step.approval.votes > (old?.approval?.votes ?? 0)) {
      emit("pipeline.approval_received", step, true);
    }
  }
  if (statusChanged && run.status !== "running") {
    const types = {
      completed: "pipeline.run_completed",
      failed: "pipeline.run_failed",
      paused: "pipeline.run_paused",
      cancelled: "pipeline.run_cancelled",
    } as const;
    if (run.status in types) emit(types[run.status as keyof typeof types]);
  } else if (
    !statusChanged &&
    (!previous ||
      previous.currentStepIndex !== next.currentStepIndex ||
      previous.completedStepCount !== next.completedStepCount)
  ) {
    emit("pipeline.run_progress");
  }
  if (events.length) {
    const count = sqlite
      .query<{ count: number }, []>(
        "SELECT count(*) AS count FROM pipeline_event_outbox",
      )
      .get()!.count;
    // Backpressure new work before dispatch, but always preserve outcomes of
    // work already admitted and operator decisions/control actions.
    const admitsWork = events.some((event) =>
      [
        "pipeline.run_started",
        "pipeline.run_resumed",
        "pipeline.step_started",
      ].includes(event.type),
    );
    if (
      run.status === "running" &&
      count + events.length > MAX_PENDING_EVENTS &&
      admitsWork
    ) {
      throw new Error(
        "Pipeline event outbox is full; restore event delivery before continuing",
      );
    }
    const insert = sqlite.query(`INSERT INTO pipeline_event_outbox
      (event_id, pipeline_id, run_id, message_type, payload_json, available_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    const now = Date.now();
    for (const event of events) {
      insert.run(
        event.payload.eventId,
        run.pipelineId,
        run.id,
        event.type,
        JSON.stringify(event.payload),
        now,
        now,
      );
    }
  }
  sqlite
    .query(`INSERT INTO pipeline_event_projections (run_id, projection_json)
    VALUES (?, ?) ON CONFLICT(run_id) DO UPDATE SET projection_json = excluded.projection_json`)
    .run(run.id, JSON.stringify(next));
}

interface OutboxRow {
  sequence: number;
  event_id: string;
  pipeline_id: string;
  run_id: string;
  message_type: PipelineEventType;
  payload_json: string;
  all_message_id: string | null;
  run_message_id: string | null;
  attempts: number;
}

/** Per-run ordering, bounded passes, and expiring claims permit recovery by
 * another gateway. Each channel receipt commits with its durable WS message
 * and global-capture source, before any live WebSocket fanout. */
export function dispatchPipelineEvents(
  options: { hub?: WebSocketHub; limit?: number; now?: () => number } = {},
): number {
  if (sqlite.inTransaction)
    throw new Error("Cannot publish uncommitted pipeline events");
  const hub = options.hub ?? getHub();
  const now = options.now ?? Date.now;
  const limit = Math.min(100, Math.max(1, options.limit ?? 50));
  let delivered = 0;
  for (let index = 0; index < limit; index++) {
    const token = crypto.randomUUID();
    const claimedAt = now();
    const row = sqlite
      .transaction(() => {
        const candidate = sqlite
          .query<
            OutboxRow,
            [number, number]
          >(`SELECT e.* FROM pipeline_event_outbox e
        WHERE e.available_at <= ? AND (e.lease_until IS NULL OR e.lease_until <= ?)
          AND NOT EXISTS (SELECT 1 FROM pipeline_event_outbox earlier
            WHERE earlier.run_id = e.run_id AND earlier.sequence < e.sequence)
        ORDER BY e.sequence LIMIT 1`)
          .get(claimedAt, claimedAt);
        if (!candidate) return undefined;
        sqlite
          .query(`UPDATE pipeline_event_outbox SET lease_token = ?, lease_until = ?, attempts = attempts + 1
        WHERE sequence = ?`)
          .run(token, claimedAt + LEASE_MS, candidate.sequence);
        return candidate;
      })
      .immediate();
    if (!row) break;
    try {
      const payload = JSON.parse(row.payload_json) as PipelineEventPayload;
      for (const destination of ["all", "run"] as const) {
        const column =
          destination === "all" ? "all_message_id" : "run_message_id";
        if (row[column] !== null) continue;
        const messageId = `pipeline:${row.event_id}:${destination}`;
        hub.publish(
          destination === "all"
            ? { type: "pipeline:all" }
            : {
                type: "pipeline:run",
                pipelineId: row.pipeline_id,
                runId: row.run_id,
              },
          row.message_type,
          payload,
          undefined,
          {
            captureToStream: destination === "all",
            durable: {
              id: messageId,
              acknowledge: () => {
                const result = sqlite
                  .query(`UPDATE pipeline_event_outbox SET ${column} = ?
                  WHERE sequence = ? AND lease_token = ? AND lease_until > ? AND ${column} IS NULL`)
                  .run(messageId, row.sequence, token, now());
                if (result.changes !== 1)
                  throw new Error("Pipeline event delivery lease was lost");
              },
            },
          },
        );
      }
      const result = sqlite
        .query(`DELETE FROM pipeline_event_outbox
        WHERE sequence = ? AND lease_token = ? AND all_message_id IS NOT NULL AND run_message_id IS NOT NULL`)
        .run(row.sequence, token);
      if (result.changes === 1) delivered++;
    } catch (error) {
      sqlite
        .query(`UPDATE pipeline_event_outbox SET lease_token = NULL, lease_until = NULL, available_at = ?
        WHERE sequence = ? AND lease_token = ?`)
        .run(
          now() + Math.min(60_000, 1_000 * 2 ** Math.min(row.attempts, 6)),
          row.sequence,
          token,
        );
      logger.error(
        { eventId: row.event_id, error },
        "Pipeline event delivery deferred; durable source retained",
      );
    }
  }
  return delivered;
}

export function startPipelineEventWorker(): void {
  if (worker) return;
  ensurePipelineEventTables();
  const tick = () => {
    try {
      dispatchPipelineEvents();
    } catch (error) {
      logger.error({ error }, "Pipeline event outbox pass failed");
    }
  };
  worker = setInterval(tick, 250);
  worker.unref();
  tick();
}

export function stopPipelineEventWorker(): void {
  if (worker) clearInterval(worker);
  worker = undefined;
}
