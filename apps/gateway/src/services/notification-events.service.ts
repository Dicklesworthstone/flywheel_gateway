/** Recover operator notifications from authoritative, durable attention states. */
import { sqlite } from "../db/connection";
import { isAuthEnabled } from "../middleware/auth";
import type {
  CreateNotificationRequest,
  Notification,
} from "../models/notification";
import {
  agentNotificationIsActionable,
  listPendingAgentNotifications,
} from "./agent-incidents.service";
import { logger } from "./logger";
import type { SloEvaluationStatus } from "./slo.service";

type OperationalSourceKind = "conflict" | "handoff" | "agent";
type SourceKind = "approval" | "budget" | "slo" | OperationalSourceKind;

interface SloEventRow {
  id: string;
  episode_id: string;
  state: "healthy" | "breached";
  payload: string;
}

function sloNotification(
  row: SloEventRow,
  recipientId: string,
): CreateNotificationRequest {
  const status = JSON.parse(row.payload) as SloEvaluationStatus;
  const breached = row.state === "breached";
  return {
    type: breached ? "slo.breached" : "slo.recovered",
    category: "system",
    priority: breached
      ? (status.burnRate ?? 0) >= 2
        ? "urgent"
        : "high"
      : "normal",
    title: `${breached ? "SLO breached" : "SLO recovered"}: ${status.slo.name}`,
    body: `${status.slo.target} (${status.source}): ${status.violationCount} of ${status.sampleCount} requests failed or exceeded ${status.slo.objectiveMs}ms in the ${status.slo.window} window. Error-budget burn is ${(status.burnRate ?? 0).toFixed(2)}x.`,
    recipientId,
    source: { type: "system", id: status.slo.id, name: "slo" },
    link: "/",
    metadata: {
      sloId: status.slo.id,
      episodeId: row.episode_id,
      state: row.state,
      sampleCount: status.sampleCount,
      violationCount: status.violationCount,
      burnRate: status.burnRate,
      windowStart: status.windowStart,
    },
  };
}

interface ApprovalRow {
  id: string;
  agent_id: string | null;
  workspace_id: string;
  operation_type: string;
  priority: string;
  expires_at: number;
}

interface BudgetRow {
  id: string;
  budget_id: string;
  project_id: string | null;
  threshold: number;
  used_percent: number;
  used_units: number;
  budget_units: number;
  period_end: number;
}

interface ConflictRow {
  id: string;
  conflict_type:
    | "reservation_overlap"
    | "git_merge_conflict"
    | "git_potential_conflict"
    | "resource_contention"
    | "deadlock_detected";
  severity: "info" | "warning" | "error" | "critical";
  severity_rank: number;
  project_id: string;
  agent_count: number;
  resource_count: number;
  detected_at: string;
  previously_notified?: number;
}

interface HandoffRow {
  id: string;
  phase: "pending" | "failed" | "rejected" | "cancelled";
  source_state: "pending" | "failed" | "escalated";
  source_agent_id: string;
  target_agent_id: string | null;
  project_id: string;
  urgency: "low" | "normal" | "high" | "critical";
  expires_at: string;
  delivery_status: string | null;
  created_at: number;
}

// The same source predicates serve discovery and delayed delivery. JSON is
// projected defensively so one malformed record cannot poison the whole pass.
const CONFLICT_SOURCES = `
  WITH conflicts AS (
    SELECT key, CASE WHEN json_valid(value_json) THEN value_json ELSE '{}' END AS payload
    FROM gateway_kv_store WHERE namespace = 'coordination_conflicts'
  ), sources AS (
    SELECT key AS id, json_extract(payload, '$.id') AS stored_id,
      json_extract(payload, '$.type') AS conflict_type,
      json_extract(payload, '$.severity') AS severity,
      CASE json_extract(payload, '$.severity')
        WHEN 'info' THEN 0 WHEN 'warning' THEN 1 WHEN 'error' THEN 2 WHEN 'critical' THEN 3
        ELSE -1 END AS severity_rank,
      json_extract(payload, '$.projectId') AS project_id,
      CASE WHEN json_type(payload, '$.involvedAgents') = 'array'
        THEN json_array_length(payload, '$.involvedAgents') ELSE 0 END AS agent_count,
      CASE WHEN json_type(payload, '$.affectedResources') = 'array'
        THEN json_array_length(payload, '$.affectedResources') ELSE 0 END AS resource_count,
      json_extract(payload, '$.detectedAt') AS detected_at,
      json_extract(payload, '$.resolvedAt') AS resolved_at
    FROM conflicts
  )
  SELECT * FROM sources
  WHERE stored_id = id AND severity_rank >= 0 AND resolved_at IS NULL
    AND conflict_type IN ('reservation_overlap', 'git_merge_conflict', 'git_potential_conflict',
      'resource_contention', 'deadlock_detected')
    AND typeof(project_id) = 'text' AND julianday(detected_at) IS NOT NULL`;

const HANDOFF_SOURCES = `
  WITH handoffs AS (
    SELECT id, phase, source_agent_id, target_agent_id, project_id, created_at,
      CASE WHEN json_valid(record_json) THEN record_json ELSE '{}' END AS payload
    FROM handoff_records WHERE phase IN ('pending', 'failed', 'rejected', 'cancelled')
  ), sources AS (
  SELECT id, phase, source_agent_id, target_agent_id, project_id, created_at,
    CASE WHEN phase IN ('rejected', 'cancelled') THEN 'escalated' ELSE phase END AS source_state,
    json_extract(payload, '$.fallback.status') AS fallback_status,
    json_extract(payload, '$.fallback.decidedAt') AS fallback_at,
    json_extract(payload, '$.request.urgency') AS urgency,
    json_extract(payload, '$.request.expiresAt') AS expires_at,
    json_extract(payload, '$.deliveryReceipt.status') AS delivery_status
  FROM handoffs
  WHERE json_extract(payload, '$.id') = id AND json_extract(payload, '$.phase') = phase
    AND json_extract(payload, '$.request.urgency') IN ('low', 'normal', 'high', 'critical')
  ) SELECT * FROM sources WHERE
    (phase = 'pending' OR (phase = 'failed' AND COALESCE(fallback_status, '') NOT IN ('offered', 'resolved', 'aborted')))
    OR (phase IN ('rejected', 'cancelled') AND fallback_status = 'escalated' AND julianday(fallback_at) IS NOT NULL)`;

function conflictMinimumSeverity(): number {
  const configuration = sqlite
    .query<{ severity: string | null }, []>(
      `SELECT CASE WHEN json_valid(value_json) THEN json_extract(value_json, '$.minSeverity') END AS severity
       FROM gateway_kv_store WHERE namespace = 'coordination_conflict_config' AND key = 'alerts'`,
    )
    .get();
  switch (configuration?.severity) {
    case "info":
      return 0;
    case "error":
      return 2;
    case "critical":
      return 3;
    default:
      return 1;
  }
}

function conflictNotification(
  row: ConflictRow,
  recipientId: string,
): CreateNotificationRequest {
  const labels: Record<ConflictRow["conflict_type"], string> = {
    reservation_overlap: "File reservation conflict",
    git_merge_conflict: "Git merge conflict",
    git_potential_conflict: "Potential Git conflict",
    resource_contention: "Agents are contending for a resource",
    deadlock_detected: "Agent coordination deadlock",
  };
  return {
    type: row.previously_notified ? "conflict.escalated" : "conflict.detected",
    category: "coordination",
    priority: (
      {
        info: "low",
        warning: "normal",
        error: "high",
        critical: "urgent",
      } as const
    )[row.severity],
    title: labels[row.conflict_type],
    // File paths, diffs, commands and arbitrary source metadata stay in the
    // authenticated coordination view rather than external delivery payloads.
    body: `${row.agent_count} agents have an unresolved ${row.severity} conflict affecting ${row.resource_count} resources. Review the conflict before continuing overlapping work.`,
    recipientId,
    source: { type: "system", id: row.id, name: "coordination" },
    link: "/collaboration",
    metadata: {
      conflictId: row.id,
      conflictType: row.conflict_type,
      severity: row.severity,
      projectId: row.project_id,
      detectedAt: row.detected_at,
    },
  };
}

function handoffNotification(
  row: HandoffRow,
  recipientId: string,
): CreateNotificationRequest {
  const failed = row.phase === "failed";
  const escalated = row.source_state === "escalated";
  const attention = failed || escalated;
  return {
    type: failed
      ? "handoff.failed"
      : escalated
        ? "handoff.escalated"
        : "handoff.requested",
    category: "coordination",
    priority: attention
      ? row.delivery_status === "uncertain" || row.urgency === "critical"
        ? "urgent"
        : "high"
      : row.urgency === "critical"
        ? "urgent"
        : row.urgency,
    title: escalated
      ? "A handoff needs operator review"
      : failed
        ? "A handoff needs recovery"
        : "A handoff is awaiting acceptance",
    body: escalated
      ? "A work handoff could not continue through its configured fallback. Review the original offer and its replacement history before deciding how to continue."
      : failed
        ? "A work handoff did not complete. Review its delivery receipt and both agents before retrying; the previous transfer may already have applied changes."
        : `A work handoff is waiting for acceptance. Review it before ${row.expires_at}.`,
    recipientId,
    source: { type: "agent", id: row.source_agent_id },
    link: `/agents?agentId=${encodeURIComponent(row.source_agent_id)}`,
    metadata: {
      handoffId: row.id,
      phase: row.phase,
      projectId: row.project_id,
      sourceAgentId: row.source_agent_id,
      ...(row.target_agent_id && { targetAgentId: row.target_agent_id }),
      ...(!attention && { expiresAt: row.expires_at }),
    },
  };
}

function operationalSourceIsActionable(
  kind: OperationalSourceKind,
  sourceId: string,
  sourceState: string,
  now: Date,
): boolean {
  if (kind === "conflict") {
    return Boolean(
      sqlite
        .query(`SELECT 1 FROM (${CONFLICT_SOURCES}) c
          WHERE c.id = ? AND c.severity = ? AND c.severity_rank >= ?
            AND julianday(c.detected_at) <= julianday(?)`)
        .get(
          sourceId,
          sourceState,
          conflictMinimumSeverity(),
          now.toISOString(),
        ),
    );
  }
  if (kind === "handoff") {
    return Boolean(
      sqlite
        .query(`SELECT 1 FROM (${HANDOFF_SOURCES}) h
          WHERE h.id = ? AND h.source_state = ? AND (h.source_state IN ('failed', 'escalated') OR
            (typeof(h.expires_at) = 'text' AND julianday(h.expires_at) > julianday(?)))`)
        .get(sourceId, sourceState, now.toISOString()),
    );
  }
  return agentNotificationIsActionable(sourceId, sourceState, now);
}

let invalidConfiguration: string | undefined;

/** This is an explicit server-controlled operator audience, never all users
 * who happen to have saved notification preferences. Authenticated deployments
 * must select their operators; only local, unauthenticated mode uses default. */
export function getOperatorNotificationRecipients(): string[] {
  const configured = process.env["GATEWAY_NOTIFICATION_RECIPIENTS"];
  if (configured === undefined) {
    invalidConfiguration = undefined;
    return isAuthEnabled() ? [] : ["default"];
  }
  const recipients = [
    ...new Set(configured.split(",").map((id) => id.trim())),
  ].filter(Boolean);
  if (
    recipients.length > 50 ||
    recipients.some(
      (id) =>
        id.length > 256 ||
        Array.from(id).some((character) => {
          const code = character.charCodeAt(0);
          return code < 32 || code === 127;
        }),
    )
  ) {
    if (invalidConfiguration !== configured) {
      logger.error(
        "[NOTIFY] GATEWAY_NOTIFICATION_RECIPIENTS must contain at most 50 comma-separated recipient IDs, each at most 256 characters without control characters; operator notifications are disabled",
      );
      invalidConfiguration = configured;
    }
    return [];
  }
  invalidConfiguration = undefined;
  return recipients;
}

function approvalNotification(
  row: ApprovalRow,
  recipientId: string,
): CreateNotificationRequest {
  return {
    type: "agent.needs_approval",
    category: "security",
    priority: row.priority === "urgent" ? "urgent" : "high",
    title: "An operation needs your approval",
    // Commands, parameters, task text and rule descriptions can contain secrets.
    // Keep those in the authenticated review UI, not email or webhook payloads.
    body: `An operation is waiting for operator review. Review request ${row.id} before ${new Date(row.expires_at * 1000).toISOString()}.`,
    recipientId,
    source: row.agent_id
      ? { type: "agent", id: row.agent_id }
      : { type: "system", name: "safety" },
    link: "/agents",
    metadata: {
      approvalId: row.id,
      workspaceId: row.workspace_id,
      operationType: row.operation_type,
      expiresAt: new Date(row.expires_at * 1000).toISOString(),
    },
  };
}

function budgetNotification(
  row: BudgetRow,
  recipientId: string,
): CreateNotificationRequest {
  const exceeded = row.used_percent >= 100;
  return {
    type: exceeded ? "cost.budget_exceeded" : "cost.budget_warning",
    category: "costs",
    priority: exceeded ? "urgent" : "high",
    title: exceeded ? "A cost budget has been exceeded" : "Cost budget warning",
    body: `Budget ${row.budget_id} has used ${row.used_percent.toFixed(1)}% of its allowance and crossed the ${row.threshold}% threshold. Review spending and budget controls.`,
    recipientId,
    source: { type: "system", id: row.budget_id, name: "budgets" },
    link: "/cost-analytics",
    metadata: {
      budgetId: row.budget_id,
      budgetAlertId: row.id,
      ...(row.project_id && { projectId: row.project_id }),
      threshold: row.threshold,
      usedPercent: row.used_percent,
      usedUnits: row.used_units,
      budgetUnits: row.budget_units,
      periodEnd: new Date(row.period_end * 1000).toISOString(),
    },
  };
}

/** Select and persist each notification together with its source receipt under
 * the same write lock. A crash, second worker, inbox deletion or restart cannot
 * lose the event between an in-memory callback and outbox creation, or send a
 * second copy. Current approvals, budgets, coordination and agent incidents
 * are recovered even when their producers ran while delivery was down. */
export function generateOperatorNotifications(options: {
  now: Date;
  persist: (request: CreateNotificationRequest, now: Date) => Notification;
  limitPerSource?: number;
}): Notification[] {
  const recipients = getOperatorNotificationRecipients();
  // Revoking the operator audience also removes its pending digest input.
  // Generated summaries carry their own durable operator provenance.
  sqlite
    .query(
      `DELETE FROM gateway_notification_digest_items
       WHERE digest_notification_id IS NULL AND notification_id IN (
         SELECT notification_id FROM gateway_notification_source_receipts
         WHERE recipient_id NOT IN (SELECT value FROM json_each(?1))
         UNION ALL SELECT notification_id FROM gateway_slo_notification_receipts
         WHERE recipient_id NOT IN (SELECT value FROM json_each(?1))
         UNION ALL SELECT notification_id FROM gateway_operational_notification_receipts
         WHERE recipient_id NOT IN (SELECT value FROM json_each(?1))
       )`,
    )
    .run(JSON.stringify(recipients));
  if (recipients.length === 0) return [];
  const nowSeconds = Math.floor(options.now.getTime() / 1000);
  const limit = Math.min(100, Math.max(1, options.limitPerSource ?? 20));
  const generated: Notification[] = [];
  for (const recipientId of recipients) {
    try {
      const notifications = sqlite
        .transaction(() => {
          const result: Notification[] = [];
          const approvals = sqlite
            .query<ApprovalRow, [number, string, number]>(
              `SELECT a.id, a.agent_id, a.workspace_id, a.operation_type,
                  a.priority, a.expires_at
           FROM approval_requests a
           WHERE a.status = 'pending' AND a.expires_at > ?
             AND NOT EXISTS (
               SELECT 1 FROM gateway_notification_source_receipts r
               WHERE r.source_kind = 'approval' AND r.source_id = a.id
                 AND r.recipient_id = ?
             )
           ORDER BY a.requested_at, a.id LIMIT ?`,
            )
            .all(nowSeconds, recipientId, limit);
          const budgets = sqlite
            .query<BudgetRow, [number, number, number, string, number]>(
              `SELECT a.*, b.project_id FROM budget_alerts a
           JOIN budgets b ON b.id = a.budget_id
           WHERE a.acknowledged = 0 AND a.period_start <= ? AND a.period_end > ?
             AND b.enabled = 1 AND (b.expires_at IS NULL OR b.expires_at > ?)
             AND NOT EXISTS (
               SELECT 1 FROM gateway_notification_source_receipts r
               WHERE r.source_kind = 'budget' AND r.source_id = a.id
                 AND r.recipient_id = ?
             )
             AND NOT EXISTS (
               SELECT 1 FROM budget_alerts higher
               WHERE higher.budget_id = a.budget_id
                 AND higher.period_start = a.period_start
                 AND higher.period_end = a.period_end
                 AND higher.threshold > a.threshold
             )
           ORDER BY a.created_at, a.id LIMIT ?`,
            )
            .all(nowSeconds, nowSeconds, nowSeconds, recipientId, limit);
          const record = (
            kind: "approval" | "budget" | "slo",
            id: string,
            request: CreateNotificationRequest,
          ) => {
            const notification = options.persist(request, options.now);
            if (kind === "slo") {
              sqlite
                .query(`INSERT INTO gateway_slo_notification_receipts
                (event_id, recipient_id, notification_id, created_at) VALUES (?, ?, ?, ?)`)
                .run(id, recipientId, notification.id, options.now.getTime());
              result.push(notification);
              return;
            }
            sqlite
              .query(
                `INSERT INTO gateway_notification_source_receipts
             (source_kind, source_id, recipient_id, notification_id, created_at)
             VALUES (?, ?, ?, ?, ?)`,
              )
              .run(
                kind,
                id,
                recipientId,
                notification.id,
                options.now.getTime(),
              );
            result.push(notification);
          };
          for (const row of approvals)
            record("approval", row.id, approvalNotification(row, recipientId));
          for (const row of budgets)
            record("budget", row.id, budgetNotification(row, recipientId));
          const sloEvents = sqlite
            .query<SloEventRow, [string, number]>(
              `SELECT e.id, e.episode_id, e.state, e.payload FROM gateway_slo_events e
             JOIN gateway_slo_definitions d ON d.id = e.slo_id
             WHERE d.revision = e.revision AND d.episode_id = e.episode_id AND d.alert_state = e.state
               AND NOT EXISTS (SELECT 1 FROM gateway_slo_notification_receipts r
                 WHERE r.event_id = e.id AND r.recipient_id = ?)
             ORDER BY e.created_at, e.id LIMIT ?`,
            )
            .all(recipientId, limit);
          for (const row of sloEvents)
            record("slo", row.id, sloNotification(row, recipientId));
          const recordOperational = (
            kind: OperationalSourceKind,
            id: string,
            state: string,
            request: CreateNotificationRequest,
          ) => {
            const notification = options.persist(request, options.now);
            sqlite
              .query(`INSERT INTO gateway_operational_notification_receipts
                (source_kind, source_id, source_state, recipient_id, notification_id, created_at)
                VALUES (?, ?, ?, ?, ?, ?)`)
              .run(
                kind,
                id,
                state,
                recipientId,
                notification.id,
                options.now.getTime(),
              );
            result.push(notification);
          };
          const conflicts = sqlite
            .query<ConflictRow, [string, number, string, string, number]>(
              `SELECT c.*, EXISTS (
                SELECT 1 FROM gateway_operational_notification_receipts previous
                WHERE previous.source_kind = 'conflict' AND previous.source_id = c.id
                  AND previous.recipient_id = ?
              ) AS previously_notified
              FROM (${CONFLICT_SOURCES}) c
              WHERE c.severity_rank >= ? AND julianday(c.detected_at) <= julianday(?)
                AND NOT EXISTS (
                  SELECT 1 FROM gateway_operational_notification_receipts r
                  WHERE r.source_kind = 'conflict' AND r.source_id = c.id AND r.recipient_id = ?
                    AND CASE r.source_state WHEN 'info' THEN 0 WHEN 'warning' THEN 1
                      WHEN 'error' THEN 2 WHEN 'critical' THEN 3 ELSE -1 END >= c.severity_rank
                )
              ORDER BY c.detected_at, c.id LIMIT ?`,
            )
            .all(
              recipientId,
              conflictMinimumSeverity(),
              options.now.toISOString(),
              recipientId,
              limit,
            );
          for (const row of conflicts)
            recordOperational(
              "conflict",
              row.id,
              row.severity,
              conflictNotification(row, recipientId),
            );
          const handoffs = sqlite
            .query<HandoffRow, [string, string, number]>(
              `SELECT h.* FROM (${HANDOFF_SOURCES}) h
              WHERE (h.source_state IN ('failed', 'escalated') OR
                  (typeof(h.expires_at) = 'text' AND julianday(h.expires_at) > julianday(?)))
                AND NOT EXISTS (
                  SELECT 1 FROM gateway_operational_notification_receipts r
                  WHERE r.source_kind = 'handoff' AND r.source_id = h.id
                    AND r.source_state = h.source_state AND r.recipient_id = ?
                )
              ORDER BY h.created_at, h.id LIMIT ?`,
            )
            .all(options.now.toISOString(), recipientId, limit);
          for (const row of handoffs)
            recordOperational(
              "handoff",
              row.id,
              row.source_state,
              handoffNotification(row, recipientId),
            );
          for (const incident of listPendingAgentNotifications(
            recipientId,
            options.now,
            limit,
          )) {
            recordOperational(
              "agent",
              incident.sourceId,
              incident.sourceState,
              incident.request,
            );
          }
          return result;
        })
        .immediate();
      generated.push(...notifications);
    } catch {
      // A recipient's unreadable encrypted preferences or failed persistence
      // must not starve healthy operators or the already durable delivery queue.
      // Their transaction remains unclaimed and is retried by a later pass.
      logger.error(
        { recipientId },
        "[NOTIFY] Operator notification creation failed; this recipient will retry",
      );
    }
  }
  return generated;
}

/** Recheck before external delivery, including after a quiet period or retry.
 * Resolved, expired and superseded sources must not ask an operator to act on
 * an issue which no longer needs attention. */
export function operatorNotificationIsActionable(
  notificationId: string,
  now: Date,
): boolean {
  const receipt = sqlite
    .query<
      {
        source_kind: SourceKind;
        source_id: string;
        source_state: string | null;
        recipient_id: string;
      },
      [string]
    >(
      `SELECT source_kind, source_id, NULL AS source_state, recipient_id
       FROM gateway_notification_source_receipts WHERE notification_id = ?1
       UNION ALL SELECT 'slo', event_id, NULL, recipient_id
       FROM gateway_slo_notification_receipts WHERE notification_id = ?1
       UNION ALL SELECT source_kind, source_id, source_state, recipient_id
       FROM gateway_operational_notification_receipts WHERE notification_id = ?1 LIMIT 1`,
    )
    .get(notificationId);
  if (!receipt) {
    const digestSource = sqlite
      .query<{ recipient_id: string }, [string]>(
        `SELECT recipient_id FROM gateway_notifications
         WHERE id = ? AND json_extract(payload, '$.metadata.digest.operatorScoped') = 1`,
      )
      .get(notificationId);
    return (
      !digestSource ||
      getOperatorNotificationRecipients().includes(digestSource.recipient_id)
    );
  }
  if (!getOperatorNotificationRecipients().includes(receipt.recipient_id))
    return false;
  if (
    receipt.source_kind === "conflict" ||
    receipt.source_kind === "handoff" ||
    receipt.source_kind === "agent"
  ) {
    return operationalSourceIsActionable(
      receipt.source_kind,
      receipt.source_id,
      receipt.source_state ?? "",
      now,
    );
  }
  if (receipt.source_kind === "slo") {
    return Boolean(
      sqlite
        .query(`SELECT 1 FROM gateway_slo_events e
      JOIN gateway_slo_definitions d ON d.id = e.slo_id
      WHERE e.id = ? AND d.revision = e.revision
        AND d.episode_id = e.episode_id AND d.alert_state = e.state`)
        .get(receipt.source_id),
    );
  }
  const seconds = Math.floor(now.getTime() / 1000);
  if (receipt.source_kind === "approval") {
    return Boolean(
      sqlite
        .query(
          `SELECT 1 FROM approval_requests
           WHERE id = ? AND status = 'pending' AND expires_at > ?`,
        )
        .get(receipt.source_id, seconds),
    );
  }
  return Boolean(
    sqlite
      .query(
        `SELECT 1 FROM budget_alerts a JOIN budgets b ON b.id = a.budget_id
         WHERE a.id = ? AND a.acknowledged = 0 AND a.period_end > ?
           AND b.enabled = 1 AND (b.expires_at IS NULL OR b.expires_at > ?)
           AND NOT EXISTS (
             SELECT 1 FROM budget_alerts higher
             WHERE higher.budget_id = a.budget_id
               AND higher.period_start = a.period_start
               AND higher.period_end = a.period_end
               AND higher.threshold > a.threshold
           )`,
      )
      .get(receipt.source_id, seconds, seconds),
  );
}
