import type { Database } from "bun:sqlite";
import { Buffer } from "node:buffer";
import type { HandoffRecord } from "@flywheel/shared/types";
import {
  legacyApprovalStepDeadline,
  type PipelineStep,
} from "../models/pipeline";
import { quarantineBackupSchedule } from "./instance-backup-schedule";

export interface StagedRecoveryQuarantine {
  quarantined: Record<string, number>;
  instructions: string[];
}

const REVIEW_CODE = "SNAPSHOT_RECOVERY_REVIEW_REQUIRED";
const REVIEW_REASON =
  "Recovered from a database snapshot. Review effects performed after the snapshot before explicitly restarting this work.";

const QUARANTINED_RUNS =
  "SELECT id FROM pipeline_runs WHERE status = 'paused' AND error_code = ?";
const PENDING_WEBHOOK_WAITS = `accepted_at IS NULL AND run_id IN (${QUARANTINED_RUNS})`;

export function stageHasCopiedApprovalGates(database: Database): boolean {
  return Boolean(
    database
      .query(
        `SELECT 1 FROM pipeline_approval_gates WHERE run_id IN (${QUARANTINED_RUNS}) LIMIT 1`,
      )
      .get(REVIEW_CODE),
  );
}

export function stageHasCopiedWebhookWaits(
  database: Database,
  rotatedCount: number,
): boolean {
  const row = database
    .query<{ total: number; active: number }, [string]>(
      `SELECT count(*) AS total, count(*) FILTER (WHERE active <> 0) AS active
     FROM pipeline_webhook_waits WHERE ${PENDING_WEBHOOK_WAITS}`,
    )
    .get(REVIEW_CODE)!;
  return row.total !== rotatedCount || row.active !== 0;
}

type SavedJson = string | Uint8Array;

function decodeSavedJson(value: SavedJson): string {
  return typeof value === "string"
    ? value
    : Buffer.from(value).toString("utf8");
}

function quarantineApprovalCheckpoints(
  database: Database,
  runId: string,
  approvals: object,
  definition: SavedJson | undefined,
  hasGates: boolean,
) {
  const gates = hasGates
    ? database
        .query<
          { step_id: string; invocation_key: string; deadline: number | null },
          [string]
        >(
          "SELECT step_id, invocation_key, deadline FROM pipeline_approval_gates WHERE run_id = ?",
        )
        .all(runId)
    : [];
  const retained = new Map<
    string,
    { records: never[]; invocationKey: string; stepDeadline: number }
  >();
  let steps: PipelineStep[] | undefined;
  type SavedApproval = {
    invocationKey?: string;
    stepDeadline?: number;
    deadline?: number;
  };
  for (const [stepId, checkpoint] of Object.entries(
    approvals as Record<string, SavedApproval>,
  )) {
    let invocationKey = checkpoint.invocationKey;
    let stepDeadline = checkpoint.stepDeadline;
    if (invocationKey === undefined) {
      const gate = gates.find((row) => row.step_id === stepId);
      if (!gate || gate.deadline === null) continue;
      // Older executor snapshots stored only the earlier of the policy and
      // execution deadlines in the durable gate. Use the frozen definition.
      steps ??= definition ? JSON.parse(decodeSavedJson(definition)).steps : [];
      const step = steps?.find((entry) => entry.id === stepId);
      if (step?.config.type !== "approval")
        throw new Error(
          "Cannot recover the execution deadline of a saved pipeline approval",
        );
      invocationKey = gate.invocation_key;
      stepDeadline = legacyApprovalStepDeadline(
        gate.deadline,
        checkpoint.deadline,
        step.config.config.timeout,
        step.timeout,
      );
    }
    if (stepDeadline === undefined) continue;
    if (
      typeof invocationKey !== "string" ||
      !Number.isSafeInteger(stepDeadline)
    )
      throw new Error(
        "Cannot quarantine an invalid pipeline approval deadline",
      );
    retained.set(stepId, { records: [], invocationKey, stepDeadline });
  }
  return Object.fromEntries(retained);
}

function quarantineHandoffs(database: Database): number {
  const now = new Date();
  const rows = database
    .query<{ id: string; phase: string; record_json: string }, []>(
      "SELECT id, phase, record_json FROM handoff_records",
    )
    .all();
  const save = database.query(
    `UPDATE handoff_records SET phase = ?, record_json = ?, updated_at = ?,
       owner_id = NULL, owner_pid = NULL, owner_hostname = NULL, revision = revision + 1
     WHERE id = ?`,
  );
  let count = 0;
  for (const row of rows) {
    const record = JSON.parse(row.record_json) as HandoffRecord;
    if (
      record.id !== row.id ||
      record.phase !== row.phase ||
      ![
        "initiate",
        "pending",
        "transfer",
        "complete",
        "cancelled",
        "failed",
        "rejected",
      ].includes(record.phase) ||
      !record.request ||
      !Array.isArray(record.auditTrail)
    ) {
      throw new Error("Cannot quarantine an invalid saved handoff");
    }
    const previousPhase = record.phase;
    const wasActive = ["initiate", "pending", "transfer"].includes(
      previousPhase,
    );
    // A terminal row may still be waiting for the startup fallback worker to
    // offer the work again. Preserve explicit cancellations and decided outcomes.
    const expired =
      previousPhase === "cancelled" &&
      record.auditTrail.some(
        ({ event, details }) =>
          event === "phase_transition" &&
          details["from"] === "pending" &&
          ["timeout", "expired"].includes(String(details["reason"])),
      );
    const fallbackPending =
      !record.fallback &&
      (previousPhase === "failed" || previousPhase === "rejected" || expired) &&
      !record.auditTrail.some(({ event }) => event === "handoff_cancelled");
    if (!wasActive && !fallbackPending) continue;
    if (wasActive) {
      record.phase = previousPhase === "transfer" ? "failed" : "cancelled";
      record.completedAt = now;
      record.error = {
        code: REVIEW_CODE,
        message: REVIEW_REASON,
        recoverable: false,
        occurredAt: now,
      };
    }
    record.fallback ??= {
      behavior: record.request.preferences.fallbackBehavior,
      status: "escalated",
      reason: REVIEW_REASON,
      decidedAt: now.toISOString(),
    };
    record.auditTrail.push({
      event: "handoff_snapshot_quarantined",
      timestamp: now,
      details: { from: previousPhase, to: record.phase, reason: REVIEW_CODE },
    });
    record.updatedAt = now;
    save.run(record.phase, JSON.stringify(record), now.getTime(), record.id);
    count++;
  }
  return count;
}

/**
 * Prepare a NEW, private restored database for a later operator-controlled
 * startup. The caller must never pass the running gateway's connection here.
 * All changes are transactional; unknown schemas fail staging rather than
 * leaving only some of the restored work eligible for execution.
 */
export function quarantineStagedDatabase(
  database: Database,
): StagedRecoveryQuarantine {
  const tables = new Set(
    (
      database
        .query("SELECT name FROM sqlite_schema WHERE type = 'table'")
        .all() as Array<{ name: string }>
    ).map((row) => row.name),
  );
  const quarantined: Record<string, number> = {};

  database.transaction(() => {
    const update = (
      table: string,
      statement: string,
      ...parameters: Array<string | number | null>
    ): void => {
      if (!tables.has(table)) return;
      quarantined[table] =
        (quarantined[table] ?? 0) +
        database.query(statement).run(...parameters).changes;
    };

    update(
      "jobs",
      "UPDATE jobs SET status = 'paused', progress_message = ?, error_code = ?, error_message = ?, retry_next_at = NULL WHERE status IN ('pending', 'running')",
      REVIEW_REASON,
      REVIEW_CODE,
      REVIEW_REASON,
    );
    // Saved provider IDs do not establish ownership of any currently running
    // external process. Keep checkpoints/history, but never attach implicitly.
    update(
      "agents",
      "UPDATE agents SET status = 'failed' WHERE status NOT IN ('terminated', 'failed')",
    );
    if (tables.has("gateway_kv_store")) {
      const count = quarantineBackupSchedule(database);
      if (count > 0) quarantined["instance_backup_schedule"] = count;
    }
    if (tables.has("handoff_records")) {
      quarantined["handoff_records"] = quarantineHandoffs(database);
    }
    update(
      "pipelines",
      "UPDATE pipelines SET enabled = 0, trigger_enabled = 0 WHERE enabled <> 0 OR trigger_enabled <> 0",
    );
    update(
      "pipeline_schedules",
      "UPDATE pipeline_schedules SET enabled = 0 WHERE enabled <> 0",
    );
    update(
      "pipeline_runs",
      "UPDATE pipeline_runs SET status = 'paused', error_code = ?, error_message = ? WHERE status IN ('pending', 'running') OR (status = 'paused' AND COALESCE(error_code, '') <> ?)",
      REVIEW_CODE,
      REVIEW_REASON,
      REVIEW_CODE,
    );
    if (tables.has("pipeline_runs")) {
      update(
        "pipeline_step_results",
        "UPDATE pipeline_step_results SET status = 'pending', success = NULL, error_code = ?, error_message = ? WHERE status = 'running' AND run_id IN (SELECT id FROM pipeline_runs WHERE status = 'paused' AND error_code = ?)",
        REVIEW_CODE,
        REVIEW_REASON,
        REVIEW_CODE,
      );
      update(
        "pipeline_approvals",
        "UPDATE pipeline_approvals SET status = 'expired' WHERE status IN ('pending', 'approved') AND run_id IN (SELECT id FROM pipeline_runs WHERE status = 'paused' AND error_code = ?)",
        REVIEW_CODE,
      );
      if (tables.has("pipeline_run_snapshots")) {
        const snapshots = database
          .query(
            `SELECT * FROM pipeline_run_snapshots WHERE run_id IN (${QUARANTINED_RUNS})`,
          )
          .all(REVIEW_CODE) as Array<{
          run_id: string;
          execution_state: SavedJson;
          definition?: SavedJson;
        }>;
        let changed = 0;
        for (const snapshot of snapshots) {
          const state: unknown = JSON.parse(
            decodeSavedJson(snapshot.execution_state),
          );
          if (
            !state ||
            typeof state !== "object" ||
            Array.isArray(state) ||
            !("approvals" in state) ||
            !state.approvals ||
            typeof state.approvals !== "object" ||
            Array.isArray(state.approvals)
          ) {
            throw new Error(
              "Cannot quarantine an invalid pipeline execution snapshot",
            );
          }
          // Reopening requires fresh consent and a fresh approval-policy clock.
          // The original hard execution budget continues to limit the step.
          if (Object.keys(state.approvals).length === 0) continue;
          const retained = quarantineApprovalCheckpoints(
            database,
            snapshot.run_id,
            state.approvals,
            snapshot.definition,
            tables.has("pipeline_approval_gates"),
          );
          if (JSON.stringify(retained) === JSON.stringify(state.approvals))
            continue;
          state.approvals = retained;
          changed += database
            .query(
              "UPDATE pipeline_run_snapshots SET execution_state = ? WHERE run_id = ?",
            )
            .run(JSON.stringify(state), snapshot.run_id).changes;
        }
        quarantined["pipeline_run_snapshots"] = changed;
      }
      // Reopening an existing invocation preserves even inactive or quorum-
      // reached gate rows. A staged run must create an entirely new gate.
      update(
        "pipeline_approval_gates",
        `DELETE FROM pipeline_approval_gates WHERE run_id IN (${QUARANTINED_RUNS})`,
        REVIEW_CODE,
      );
      if (tables.has("pipeline_webhook_waits")) {
        // The executor reopens a wait by invocation. Rotate even suspended IDs:
        // a sender may still hold the old callback when the run resumes.
        const pending = database
          .query<{ wait_id: string }, [string]>(
            `SELECT wait_id FROM pipeline_webhook_waits WHERE ${PENDING_WEBHOOK_WAITS}`,
          )
          .all(REVIEW_CODE);
        const rotate = database.query(
          "UPDATE pipeline_webhook_waits SET active = 0, wait_id = ? WHERE wait_id = ?",
        );
        for (const wait of pending)
          rotate.run(crypto.randomUUID(), wait.wait_id);
        quarantined["pipeline_webhook_waits"] = pending.length;
      }
    }
    update(
      "approval_requests",
      "UPDATE approval_requests SET status = 'cancelled', decision_reason = ? WHERE status IN ('pending', 'approved')",
      REVIEW_REASON,
    );
    update(
      "dcg_pending_exceptions",
      "UPDATE dcg_pending_exceptions SET status = 'expired' WHERE status IN ('pending', 'approved')",
    );
    update(
      "agent_runbooks",
      "UPDATE agent_runbooks SET enabled = 0 WHERE enabled <> 0",
    );
    update(
      "agent_context_policies",
      "UPDATE agent_context_policies SET enabled = 0, revision = revision + 1 WHERE enabled <> 0",
    );
    update(
      "agent_context_attempts",
      "UPDATE agent_context_attempts SET status = 'interrupted', error = ?, completed_at = ?, acknowledged_at = NULL, acknowledged_by = NULL WHERE status = 'running'",
      REVIEW_REASON,
      new Date().toISOString(),
    );
    update(
      "agent_recovery_history",
      "UPDATE agent_recovery_history SET status = 'interrupted', block_reason = 'recovery_unresolved', reason = ? WHERE status = 'running'",
      REVIEW_REASON,
    );
    update(
      "agent_recovery_history",
      "UPDATE agent_recovery_history SET status = 'denied', block_reason = NULL, reason = ? WHERE status = 'pending_approval'",
      REVIEW_REASON,
    );
    // Startup health events and a retry queue must not resend historical alerts.
    // Retain channel configuration and credentials for explicit re-enablement.
    update(
      "alert_channels",
      "UPDATE alert_channels SET enabled = 0 WHERE enabled <> 0",
    );
    update(
      "alert_routing_rules",
      "UPDATE alert_routing_rules SET enabled = 0 WHERE enabled <> 0",
    );
    update(
      "alert_deliveries",
      "UPDATE alert_deliveries SET status = 'failed', next_retry_at = NULL, attempts = max_attempts, last_error_code = ?, last_error = ? WHERE status IN ('pending', 'throttled') OR (status = 'failed' AND next_retry_at IS NOT NULL)",
      REVIEW_CODE,
      REVIEW_REASON,
    );
    // A snapshot cannot establish whether a receiver already handled a queued
    // webhook after the snapshot was taken. Keep identities and credentials,
    // but require explicit review before either new sends or historical replay.
    if (tables.has("webhook_subscriptions")) {
      const subscriptions = database
        .query("SELECT id, config_json FROM webhook_subscriptions")
        .all() as Array<{ id: string; config_json: string }>;
      let changed = 0;
      for (const subscription of subscriptions) {
        const config: unknown = JSON.parse(subscription.config_json);
        if (
          !config ||
          typeof config !== "object" ||
          Array.isArray(config) ||
          !("enabled" in config) ||
          typeof config.enabled !== "boolean"
        ) {
          throw new Error("Cannot quarantine an invalid webhook subscription");
        }
        if (!config.enabled) continue;
        changed += database
          .query(
            "UPDATE webhook_subscriptions SET config_json = ? WHERE id = ?",
          )
          .run(
            JSON.stringify({
              ...config,
              enabled: false,
              updatedAt: new Date().toISOString(),
            }),
            subscription.id,
          ).changes;
      }
      quarantined["webhook_subscriptions"] = changed;
    }
    update(
      "webhook_deliveries",
      "UPDATE webhook_deliveries SET status = 'dlq', next_attempt_at = 0, owner = NULL, lease_until = NULL, receipt_json = NULL, last_error = ?, updated_at = ? WHERE status IN ('pending', 'delivering')",
      `${REVIEW_CODE}: ${REVIEW_REASON}`,
      Date.now(),
    );
    // A pre-stream source can also represent an effect delivered after the
    // snapshot. Do not turn it into new outbound work during recovery.
    if (
      tables.has("ws_event_log") &&
      (
        database.query("PRAGMA table_info(ws_event_log)").all() as Array<{
          name: string;
        }>
      ).some((column) => column.name === "stream_capture_state")
    ) {
      update(
        "ws_event_log",
        "UPDATE ws_event_log SET stream_capture_state = 'quarantined', stream_capture_error = ? WHERE stream_capture_state IN ('pending', 'blocked')",
        `${REVIEW_CODE}: ${REVIEW_REASON}`,
      );
    }
  })();

  return {
    quarantined,
    instructions: recoveryQuarantineInstructions(),
  };
}

export function recoveryQuarantineInstructions(): string[] {
  return [
    "Stop the original gateway before starting a gateway with the staged DB_FILE_NAME.",
    "Use the same external configuration and secret-provider keys needed to read the recovered data.",
    "Start with RUNBOOK_AUTO_RECOVERY_ENABLED=false and NTM_ENABLED=false.",
    "Jobs and pipeline runs are paused; review completed external effects before explicitly resuming or creating replacement work.",
    "Restore agents explicitly from verified checkpoints; saved session IDs have been detached from external backends.",
    "Review historical handoff receipts and actual resource owners before creating a fresh offer. Open offers, interrupted transfers and outstanding fallback decisions have been quarantined.",
    "Review and re-enable pipeline triggers, schedules, runbooks, context automation, and alert channels individually.",
    "Review the snapshot directory and available space before re-enabling scheduled instance snapshots.",
    "Webhook subscriptions are disabled. Review receiver effects before re-enabling subscriptions or explicitly redriving quarantined dead-letter deliveries; delivery IDs are preserved for receiver deduplication.",
    "Pending gateway event captures are quarantined. Review them through /events/capture before explicitly retrying or discarding them with an audit reason.",
    "Pending authorizations have been invalidated. Obtain new approval for any operation that still needs to run.",
    "This database recovery does not rewind repository files, external processes, provider usage, or external secret stores.",
  ];
}
