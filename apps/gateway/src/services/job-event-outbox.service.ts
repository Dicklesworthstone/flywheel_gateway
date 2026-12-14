/** Job transitions and their notifications share a commit; delivery is retried separately. */
import { sqlite } from "../db/connection";
import type { Job, JobEventType } from "../types/job.types";
import { getHub, type WebSocketHub } from "../ws/hub";
import { logger } from "./logger";

interface PendingJobEvent {
  sequence: number;
  id: string;
  job_id: string;
  session_id: string | null;
  event_type: JobEventType;
  payload_json: string;
  correlation_id: string | null;
  jobs_delivered_at: number | null;
  session_delivered_at: number | null;
  attempts: number;
}

const DELIVERY_LEASE_MS = 30_000;
const MAX_DELIVERIES_PER_DRAIN = 100;
let draining = false;

/** Must run inside the transaction that changed the job. Never publishes inline. */
export function appendJobEvent(
  type: JobEventType,
  job: Job,
  data: Record<string, unknown>,
): void {
  if (!sqlite.inTransaction)
    throw new Error("Job events require a job state transaction");
  const id = crypto.randomUUID();
  const createdAt = Date.now();
  const payload = JSON.stringify({
    ...data,
    eventId: id,
    jobId: job.id,
    jobType: job.type,
    status: job.status,
    timestamp: new Date(createdAt).toISOString(),
  });
  sqlite
    .query(`INSERT INTO job_event_outbox
      (id, job_id, session_id, event_type, payload_json, correlation_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(
      id,
      job.id,
      job.sessionId ?? null,
      type,
      payload,
      job.correlationId ?? null,
      createdAt,
    );
}

function claimEvent(now: number, owner: string): PendingJobEvent | undefined {
  return sqlite
    .transaction(() => {
      // A retrying predecessor blocks only its own job, not unrelated work.
      const event = sqlite
        .query(`SELECT candidate.* FROM job_event_outbox AS candidate
          WHERE candidate.delivered_at IS NULL AND candidate.next_attempt_at <= ?
            AND (candidate.lease_owner IS NULL OR candidate.lease_until <= ?)
            AND NOT EXISTS (
              SELECT 1 FROM job_event_outbox AS prior
              WHERE prior.job_id = candidate.job_id AND prior.sequence < candidate.sequence
                AND prior.delivered_at IS NULL
            )
          ORDER BY candidate.sequence LIMIT 1`)
        .get(now, now) as PendingJobEvent | null;
      if (!event) return undefined;
      sqlite
        .query(`UPDATE job_event_outbox SET lease_owner = ?, lease_until = ?,
          attempts = attempts + 1 WHERE sequence = ?`)
        .run(owner, now + DELIVERY_LEASE_MS, event.sequence);
      event.attempts += 1;
      return event;
    })
    .immediate();
}

function acknowledge(
  event: PendingJobEvent,
  owner: string,
  destination: "jobs" | "session",
  now: number,
): void {
  const result =
    destination === "jobs"
      ? sqlite
          .query(`UPDATE job_event_outbox SET jobs_delivered_at = ?, last_error = NULL,
            delivered_at = CASE WHEN session_id IS NULL THEN ? ELSE delivered_at END,
            lease_owner = CASE WHEN session_id IS NULL THEN NULL ELSE lease_owner END,
            lease_until = CASE WHEN session_id IS NULL THEN NULL ELSE lease_until END
            WHERE sequence = ? AND lease_owner = ? AND lease_until > ?
              AND jobs_delivered_at IS NULL`)
          .run(now, now, event.sequence, owner, now)
      : sqlite
          .query(`UPDATE job_event_outbox SET session_delivered_at = ?, delivered_at = ?,
            last_error = NULL, lease_owner = NULL, lease_until = NULL
            WHERE sequence = ? AND lease_owner = ? AND lease_until > ? AND jobs_delivered_at IS NOT NULL
              AND session_delivered_at IS NULL`)
          .run(now, now, event.sequence, owner, now);
  // This callback is in the hub's persistence transaction. A lost lease rolls
  // back replay/capture too, so another dispatcher cannot duplicate the event.
  if (result.changes !== 1)
    throw new Error("Job event delivery lease was lost");
}

/** Bounded work, capped backoff, and durable destination receipts survive restart. */
export function drainJobEvents(
  options: { hub?: WebSocketHub; now?: () => number } = {},
): number {
  if (draining) return 0;
  if (sqlite.inTransaction)
    throw new Error("Job event delivery requires a committed job transition");
  draining = true;
  const now = options.now ?? Date.now;
  let delivered = 0;
  try {
    for (let count = 0; count < MAX_DELIVERIES_PER_DRAIN; count++) {
      const owner = crypto.randomUUID();
      const event = claimEvent(now(), owner);
      if (!event) break;
      try {
        const payload: unknown = JSON.parse(event.payload_json);
        const metadata = event.correlation_id
          ? { correlationId: event.correlation_id }
          : {};
        const hub = options.hub ?? getHub();
        if (event.jobs_delivered_at === null) {
          hub.publish(
            { type: "system:jobs" },
            event.event_type,
            payload,
            metadata,
            {
              durable: {
                id: `job-event:${event.id}:jobs`,
                acknowledge: () => acknowledge(event, owner, "jobs", now()),
              },
            },
          );
        }
        if (event.session_id !== null && event.session_delivered_at === null) {
          hub.publish(
            { type: "session:job", id: event.session_id },
            event.event_type,
            payload,
            metadata,
            {
              captureToStream: false,
              durable: {
                id: `job-event:${event.id}:session`,
                acknowledge: () => acknowledge(event, owner, "session", now()),
              },
            },
          );
        }
        delivered++;
      } catch (error) {
        const delay = Math.min(
          30_000,
          250 * 2 ** Math.min(event.attempts - 1, 7),
        );
        sqlite
          .query(`UPDATE job_event_outbox SET lease_owner = NULL, lease_until = NULL,
            next_attempt_at = ?, last_error = ?
            WHERE sequence = ? AND lease_owner = ? AND delivered_at IS NULL`)
          .run(
            now() + delay,
            (error instanceof Error ? error.message : String(error)).slice(
              0,
              2_000,
            ),
            event.sequence,
            owner,
          );
        logger.warn(
          {
            jobId: event.job_id,
            eventId: event.id,
            attempts: event.attempts,
            error,
          },
          "Job notification retained for delivery retry",
        );
      }
    }
    return delivered;
  } finally {
    draining = false;
  }
}

/** Only acknowledged snapshots are eligible for retention cleanup. */
export function cleanupDeliveredJobEvents(before: number): void {
  sqlite
    .query(
      "DELETE FROM job_event_outbox WHERE delivered_at IS NOT NULL AND delivered_at < ?",
    )
    .run(before);
}
