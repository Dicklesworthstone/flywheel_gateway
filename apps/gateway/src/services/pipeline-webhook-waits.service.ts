import { createHash, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { sqlite } from "../db";
import type { PipelineStep } from "../models/pipeline";

export type WebhookDeliveryResult =
  | "accepted"
  | "duplicate"
  | "not_pending"
  | "unauthorized";

interface WaitReceipt {
  step_id: string;
  wait_id: string;
  started_at: number;
  deadline: number;
  active: number;
  token_hash: string | null;
  accepted_at: number | null;
  payload_json: string | null;
}

export function ensurePipelineWebhookWaits(): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS pipeline_webhook_waits (
      run_id TEXT NOT NULL REFERENCES pipeline_runs(id) ON DELETE CASCADE,
      invocation_key TEXT NOT NULL,
      step_id TEXT NOT NULL,
      wait_id TEXT NOT NULL UNIQUE,
      started_at INTEGER NOT NULL,
      deadline INTEGER NOT NULL,
      token_hash TEXT,
      active INTEGER NOT NULL,
      accepted_at INTEGER,
      payload_json TEXT,
      PRIMARY KEY (run_id, invocation_key)
    );
  `);
}

function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Only the run executor opens a wait. Its first admission fixes the deadline. */
export function openWebhookWait(
  runId: string,
  stepId: string,
  invocationKey: string,
  startedAt: number,
  deadline: number,
  token: string | undefined,
): WaitReceipt {
  return sqlite
    .query<
      WaitReceipt,
      [string, string, string, string, number, number, string | null]
    >(`
    INSERT INTO pipeline_webhook_waits
      (run_id, invocation_key, step_id, wait_id, started_at, deadline, token_hash, active)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1)
    ON CONFLICT(run_id, invocation_key) DO UPDATE SET
      deadline = MIN(deadline, excluded.deadline), active = 1
    RETURNING *`)
    .get(
      runId,
      invocationKey,
      stepId,
      crypto.randomUUID(),
      startedAt,
      deadline,
      token ? tokenHash(token) : null,
    )!;
}

export function interruptWebhookWait(waitId: string): void {
  sqlite
    .query(
      "UPDATE pipeline_webhook_waits SET active = 0, wait_id = ? WHERE wait_id = ? AND accepted_at IS NULL",
    )
    .run(crypto.randomUUID(), waitId);
}

/** A new owner may only receive callbacks once it reaches the actual invocation. */
export function suspendPendingWebhookWaits(runId: string): void {
  sqlite
    .query(
      "UPDATE pipeline_webhook_waits SET active = 0 WHERE run_id = ? AND accepted_at IS NULL",
    )
    .run(runId);
}

export function readWebhookWait(
  waitId: string,
  now: number,
): WaitReceipt | null {
  const select = sqlite.query<WaitReceipt, [string]>(
    "SELECT * FROM pipeline_webhook_waits WHERE wait_id = ?",
  );
  const receipt = select.get(waitId);
  if (!receipt || receipt.accepted_at !== null || receipt.deadline > now)
    return receipt;
  // Serialize expiry with any writer which admitted a timely callback but has
  // not yet committed. A WAL reader alone would see the old, pending receipt.
  sqlite
    .query(
      "UPDATE pipeline_webhook_waits SET active = 0 WHERE wait_id = ? AND accepted_at IS NULL",
    )
    .run(waitId);
  return select.get(waitId);
}

export function describeWebhookWait(
  pipelineId: string,
  runId: string,
  stepId: string,
  receipt: Pick<WaitReceipt, "wait_id" | "deadline">,
): NonNullable<PipelineStep["webhookWait"]> {
  return {
    id: receipt.wait_id,
    expiresAt: new Date(receipt.deadline).toISOString(),
    callbackPath: `/pipelines/${encodeURIComponent(pipelineId)}/runs/${encodeURIComponent(runId)}/steps/${encodeURIComponent(stepId)}/webhook`,
  };
}

export function readOpenWebhookWaits(runId: string) {
  return sqlite
    .query<
      Pick<WaitReceipt, "wait_id" | "step_id" | "deadline">,
      [string, number]
    >(`
    SELECT wait_id, step_id, deadline FROM pipeline_webhook_waits
    WHERE run_id = ? AND active = 1 AND accepted_at IS NULL AND deadline > ?`)
    .all(runId, Date.now());
}

/** Write only the receipt. Accepting a callback never claims or dispatches a run. */
export function recordWebhookDelivery(
  runId: string,
  stepId: string,
  waitId: string,
  payload: unknown,
  token?: string,
): WebhookDeliveryResult {
  return sqlite
    .transaction((): WebhookDeliveryResult => {
      const row = sqlite
        .query<WaitReceipt & { status: string }, [string, string, string]>(`
      SELECT w.*, r.status FROM pipeline_webhook_waits w
      JOIN pipeline_runs r ON r.id = w.run_id
      WHERE w.run_id = ? AND w.step_id = ? AND w.wait_id = ?`)
        .get(runId, stepId, waitId);
      if (!row) return "not_pending";
      if (
        row.token_hash &&
        !timingSafeEqual(
          Buffer.from(row.token_hash, "hex"),
          Buffer.from(tokenHash(token ?? ""), "hex"),
        )
      )
        return "unauthorized";
      if (row.accepted_at !== null) {
        return isDeepStrictEqual(JSON.parse(row.payload_json!), payload)
          ? "duplicate"
          : "not_pending";
      }
      const now = Date.now();
      if (!row.active || row.status !== "running" || now >= row.deadline)
        return "not_pending";
      const encoded = JSON.stringify(payload);
      if (encoded === undefined)
        throw new TypeError("Webhook payload must be JSON");
      sqlite
        .query(
          "UPDATE pipeline_webhook_waits SET accepted_at = ?, payload_json = ? WHERE wait_id = ?",
        )
        .run(now, encoded, waitId);
      return "accepted";
    })
    .immediate();
}
