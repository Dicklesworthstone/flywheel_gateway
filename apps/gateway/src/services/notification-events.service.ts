/** Recover operator notifications from durable approval and budget state. */
import { sqlite } from "../db/connection";
import { isAuthEnabled } from "../middleware/auth";
import type {
  CreateNotificationRequest,
  Notification,
} from "../models/notification";
import { logger } from "./logger";
import type { SloEvaluationStatus } from "./slo.service";

type SourceKind = "approval" | "budget" | "slo";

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
 * second copy. Pending approvals and current unacknowledged budget alerts are
 * recovered even when they were created while notification delivery was down. */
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
            kind: SourceKind,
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
 * Resolved/expired approvals and acknowledged/obsolete budget warnings should
 * not ask an operator to act on an issue which no longer needs attention. */
export function operatorNotificationIsActionable(
  notificationId: string,
  now: Date,
): boolean {
  const receipt = sqlite
    .query<
      { source_kind: SourceKind; source_id: string; recipient_id: string },
      [string]
    >(
      `SELECT source_kind, source_id, recipient_id
       FROM gateway_notification_source_receipts WHERE notification_id = ?1
       UNION ALL SELECT 'slo', event_id, recipient_id
       FROM gateway_slo_notification_receipts WHERE notification_id = ?1 LIMIT 1`,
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
