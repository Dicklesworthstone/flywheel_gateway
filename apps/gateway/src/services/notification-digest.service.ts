import { sqlite } from "../db/connection";
import {
  type CreateNotificationRequest,
  type DigestConfig,
  type Notification,
  type NotificationCategory,
  type NotificationChannel,
  type NotificationPreferences,
  type NotificationPriority,
  PRIORITY_ORDER,
} from "../models/notification";
import { logger } from "./logger";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const MAX_DIGEST_PREVIEW_ITEMS = 12;
const formatters = new Map<string, Intl.DateTimeFormat>();
const priorities: NotificationPriority[] = ["low", "normal", "high", "urgent"];
let recipientCursor = "";

function zonedCalendarTimestamp(now: Date, timezone: string): number {
  let formatter = formatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    formatters.set(timezone, formatter);
  }
  const parts = formatter.formatToParts(now);
  const part = (name: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((value) => value.type === name)?.value);
  return Date.UTC(
    part("year"),
    part("month") - 1,
    part("day"),
    part("hour"),
    part("minute"),
  );
}

/** Resolve wall-clock time, choosing the first repeated minute or first valid
 * minute after a spring-forward gap. Receipt keys prevent DST duplicates. */
function scheduledInstant(
  calendarDay: number,
  minutes: number,
  timezone: string,
): number {
  const target = calendarDay + minutes * MINUTE_MS;
  const offsets = new Set(
    [-36, 0, 36].map((hours) => {
      const instant = target + hours * 60 * MINUTE_MS;
      return zonedCalendarTimestamp(new Date(instant), timezone) - instant;
    }),
  );
  const candidates = [...offsets].map((offset) => target - offset);
  const exact = candidates.filter(
    (instant) => zonedCalendarTimestamp(new Date(instant), timezone) === target,
  );
  if (exact.length > 0) return Math.min(...exact);
  const later = candidates.filter(
    (instant) => zonedCalendarTimestamp(new Date(instant), timezone) > target,
  );
  let instant = Math.min(...later);
  if (!Number.isFinite(instant))
    throw new Error("Unable to resolve digest schedule");
  // Offset jumps are rare. Walk back only across the gap, not a whole day.
  for (let minute = 0; minute < 180; minute++) {
    const previous = instant - MINUTE_MS;
    if (zonedCalendarTimestamp(new Date(previous), timezone) < target) break;
    instant = previous;
  }
  return instant;
}

export interface DueDigestPeriod {
  frequency: "daily" | "weekly";
  periodKey: string;
  scheduledAt: Date;
}

/** Latest due period, including a missed period after downtime. UTC is the
 * deterministic default when the user has not selected a timezone. */
export function getDueDigestPeriod(
  config: DigestConfig,
  now: Date,
): DueDigestPeriod {
  const timezone = config.timezone ?? "UTC";
  const local = new Date(zonedCalendarTimestamp(now, timezone));
  let calendarDay = Date.UTC(
    local.getUTCFullYear(),
    local.getUTCMonth(),
    local.getUTCDate(),
  );
  const [hour, minute] = config.timeOfDay.split(":").map(Number);
  const minutes = (hour ?? 0) * 60 + (minute ?? 0);
  if (config.frequency === "weekly") {
    const weekday = config.dayOfWeek ?? 1;
    const daysSince = (local.getUTCDay() - weekday + 7) % 7;
    calendarDay -= daysSince * DAY_MS;
  }
  let scheduledAt = scheduledInstant(calendarDay, minutes, timezone);
  if (scheduledAt > now.getTime()) {
    calendarDay -= (config.frequency === "weekly" ? 7 : 1) * DAY_MS;
    scheduledAt = scheduledInstant(calendarDay, minutes, timezone);
  }
  return {
    frequency: config.frequency,
    periodKey: new Date(calendarDay).toISOString().slice(0, 10),
    scheduledAt: new Date(scheduledAt),
  };
}

export function queueNotificationDigestItem(
  notification: Notification,
  prefs: NotificationPreferences,
): void {
  if (
    !prefs.enabled ||
    !prefs.digest?.enabled ||
    notification.type === "notification.digest"
  )
    return;
  const category = prefs.categories[notification.category];
  if (
    !category?.enabled ||
    PRIORITY_ORDER[notification.priority] < PRIORITY_ORDER[category.minPriority]
  )
    return;
  sqlite
    .query(
      `INSERT INTO gateway_notification_digest_items
       (notification_id, recipient_id, category, priority, created_at)
     VALUES (?, ?, ?, ?, ?)`,
    )
    .run(
      notification.id,
      notification.recipientId,
      notification.category,
      PRIORITY_ORDER[notification.priority],
      notification.createdAt.getTime(),
    );
}

function eligibleCategories(prefs: NotificationPreferences): {
  sql: string;
  bindings: Array<string | number>;
} {
  const clauses: string[] = [];
  const bindings: Array<string | number> = [];
  for (const [category, preference] of Object.entries(prefs.categories)) {
    if (!preference.enabled) continue;
    clauses.push("(i.category = ? AND i.priority >= ?)");
    bindings.push(category, PRIORITY_ORDER[preference.minPriority]);
  }
  return {
    sql: clauses.length > 0 ? `(${clauses.join(" OR ")})` : "0",
    bindings,
  };
}

/** Preference changes discard disabled pending input instead of reviving it
 * unexpectedly when notifications are enabled again. */
export function discardDisabledDigestItems(
  prefs: NotificationPreferences,
): void {
  const eligible = eligibleCategories(prefs);
  sqlite
    .query(
      `DELETE FROM gateway_notification_digest_items AS i
     WHERE i.recipient_id = ? AND i.digest_notification_id IS NULL
       AND ${prefs.enabled && prefs.digest?.enabled ? `NOT ${eligible.sql}` : "1"}`,
    )
    .run(
      prefs.userId,
      ...(prefs.enabled && prefs.digest?.enabled ? eligible.bindings : []),
    );
}

/** Explicit cancellation/deletion must also cancel a queued summary containing
 * this event. The caller owns authorization and updates those delivery receipts. */
export function removeNotificationDigestInput(
  notificationId: string,
): string[] {
  const row = sqlite
    .query(
      "SELECT digest_notification_id FROM gateway_notification_digest_items WHERE notification_id = ?",
    )
    .get(notificationId) as { digest_notification_id: string | null } | null;
  sqlite
    .query(
      "DELETE FROM gateway_notification_digest_items WHERE notification_id = ?",
    )
    .run(notificationId);
  return row?.digest_notification_id ? [row.digest_notification_id] : [];
}

interface DigestGroup {
  category: NotificationCategory;
  priority: number;
  count: number;
}

export function digestMatchesPreferences(
  notification: Notification,
  prefs: NotificationPreferences,
): boolean {
  const digest = notification.metadata?.["digest"] as
    | {
        groups?: Array<{
          category: NotificationCategory;
          priority: NotificationPriority;
        }>;
      }
    | undefined;
  return Boolean(
    digest?.groups?.every((group) => {
      const preference = prefs.categories[group.category];
      return (
        preference?.enabled &&
        PRIORITY_ORDER[group.priority] >= PRIORITY_ORDER[preference.minPriority]
      );
    }),
  );
}

interface DigestSchedulerOptions {
  now: Date;
  getPreferences: (recipientId: string) => NotificationPreferences;
  isActionable: (notificationId: string, now: Date) => boolean;
  /** Synchronous callback inserts the inbox and external outbox inside the
   * scheduler's transaction. Publishing must happen only after it commits. */
  persist: (
    request: CreateNotificationRequest,
    channels: NotificationChannel[],
    now: Date,
    frequency: "daily" | "weekly",
  ) => Notification;
  prune: (recipientId: string) => void;
  limit?: number;
}

/** Claim a period and materialize its user-scoped content atomically. No network
 * I/O or asynchronous callback is allowed while the SQLite write lock is held. */
export function generateScheduledNotificationDigests(
  options: DigestSchedulerOptions,
): Notification[] {
  const limit = Math.min(1000, Math.max(1, options.limit ?? 100));
  const selectRecipients = (after: string) =>
    sqlite
      .query(
        `SELECT DISTINCT recipient_id FROM gateway_notification_digest_items
     WHERE digest_notification_id IS NULL AND recipient_id > ? ORDER BY recipient_id LIMIT ?`,
      )
      .all(after, limit) as Array<{ recipient_id: string }>;
  let recipients = selectRecipients(recipientCursor);
  if (recipients.length === 0) recipients = selectRecipients("");
  const generated: Notification[] = [];
  for (const { recipient_id: recipientId } of recipients) {
    recipientCursor = recipientId;
    try {
      const notification = sqlite
        .transaction(() => {
          const prefs = options.getPreferences(recipientId);
          if (!prefs.enabled || !prefs.digest?.enabled) {
            discardDisabledDigestItems(prefs);
            options.prune(recipientId);
            return undefined;
          }
          const period = getDueDigestPeriod(prefs.digest, options.now);
          const claimed = sqlite
            .query(
              `INSERT OR IGNORE INTO gateway_notification_digest_receipts
             (recipient_id, frequency, period_key, scheduled_at, created_at)
           VALUES (?, ?, ?, ?, ?)`,
            )
            .run(
              recipientId,
              period.frequency,
              period.periodKey,
              period.scheduledAt.getTime(),
              options.now.getTime(),
            ).changes;
          if (!claimed) return undefined;
          discardDisabledDigestItems(prefs);
          // A resolved alert must not return as a fresh call to action in the
          // next digest. Recheck durable sources under this same write lock.
          const pendingItems = sqlite
            .query<{ notification_id: string }, [string, number]>(
              `SELECT notification_id FROM gateway_notification_digest_items
               WHERE recipient_id = ? AND digest_notification_id IS NULL AND created_at <= ?`,
            )
            .all(recipientId, period.scheduledAt.getTime());
          const removeItem = sqlite.query(
            "DELETE FROM gateway_notification_digest_items WHERE notification_id = ? AND digest_notification_id IS NULL",
          );
          for (const item of pendingItems) {
            if (!options.isActionable(item.notification_id, options.now))
              removeItem.run(item.notification_id);
          }
          const eligible = eligibleCategories(prefs);
          const groups = sqlite
            .query(
              `SELECT i.category, i.priority, COUNT(*) AS count
           FROM gateway_notification_digest_items i
           WHERE i.recipient_id = ? AND i.digest_notification_id IS NULL AND i.created_at <= ?
             AND ${eligible.sql} GROUP BY i.category, i.priority`,
            )
            .all(
              recipientId,
              period.scheduledAt.getTime(),
              ...eligible.bindings,
            ) as DigestGroup[];
          const count = groups.reduce((total, group) => total + group.count, 0);
          if (count === 0) {
            options.prune(recipientId);
            return undefined;
          }
          // Persist provenance on the summary itself. Consumed source rows and
          // membership are eligible for retention before a queued digest sends.
          const operatorScoped = Boolean(
            sqlite
              .query(
                `SELECT 1 FROM gateway_notification_digest_items i
                 WHERE i.recipient_id = ? AND i.digest_notification_id IS NULL AND i.created_at <= ?
                   AND (EXISTS (SELECT 1 FROM gateway_notification_source_receipts r WHERE r.notification_id = i.notification_id)
                     OR EXISTS (SELECT 1 FROM gateway_slo_notification_receipts r WHERE r.notification_id = i.notification_id)
                     OR EXISTS (SELECT 1 FROM gateway_operational_notification_receipts r WHERE r.notification_id = i.notification_id))
                   AND ${eligible.sql} LIMIT 1`,
              )
              .get(
                recipientId,
                period.scheduledAt.getTime(),
                ...eligible.bindings,
              ),
          );
          const rows = sqlite
            .query(
              `SELECT n.payload FROM gateway_notification_digest_items i
           JOIN gateway_notifications n ON n.id = i.notification_id
           WHERE i.recipient_id = ? AND i.digest_notification_id IS NULL AND i.created_at <= ?
             AND ${eligible.sql} ORDER BY i.priority DESC, i.created_at DESC, i.notification_id DESC LIMIT ?`,
            )
            .all(
              recipientId,
              period.scheduledAt.getTime(),
              ...eligible.bindings,
              MAX_DIGEST_PREVIEW_ITEMS,
            ) as Array<{ payload: string }>;
          const previews = rows.map(
            (row) =>
              JSON.parse(row.payload) as Pick<
                Notification,
                "title" | "priority"
              >,
          );
          const categoryCounts: Partial<Record<NotificationCategory, number>> =
            {};
          for (const group of groups)
            categoryCounts[group.category] =
              (categoryCounts[group.category] ?? 0) + group.count;
          const label = period.frequency === "daily" ? "Daily" : "Weekly";
          const body = [
            `${count} notification${count === 1 ? "" : "s"} through ${period.scheduledAt.toISOString()}.`,
            Object.entries(categoryCounts)
              .map(([category, total]) => `${category}: ${total}`)
              .join(" · "),
            "",
            ...previews.map(
              (preview) =>
                `- [${preview.priority.toUpperCase()}] ${preview.title.replace(/[\r\n]+/g, " ").slice(0, 160)}`,
            ),
            ...(count > previews.length
              ? [
                  `…and ${count - previews.length} more. Open your notification inbox for details.`,
                ]
              : []),
          ].join("\n");
          const digest = options.persist(
            {
              type: "notification.digest",
              category: "system",
              priority: "normal",
              title: `${label} notification digest: ${count} update${count === 1 ? "" : "s"}`,
              body,
              recipientId,
              source: { type: "scheduler", name: "notification-digest" },
              metadata: {
                digest: {
                  operatorScoped,
                  frequency: period.frequency,
                  periodKey: period.periodKey,
                  scheduledAt: period.scheduledAt.toISOString(),
                  count,
                  categoryCounts,
                  groups: groups.map((group) => ({
                    category: group.category,
                    priority: priorities[group.priority]!,
                    count: group.count,
                  })),
                },
              },
            },
            [...new Set(prefs.defaultChannels)],
            options.now,
            period.frequency,
          );
          sqlite
            .query(
              `UPDATE gateway_notification_digest_items AS i SET digest_notification_id = ?
           WHERE i.recipient_id = ? AND i.digest_notification_id IS NULL AND i.created_at <= ? AND ${eligible.sql}`,
            )
            .run(
              digest.id,
              recipientId,
              period.scheduledAt.getTime(),
              ...eligible.bindings,
            );
          sqlite
            .query(
              `UPDATE gateway_notification_digest_receipts SET notification_id = ?, item_count = ?
           WHERE recipient_id = ? AND frequency = ? AND period_key = ?`,
            )
            .run(
              digest.id,
              count,
              recipientId,
              period.frequency,
              period.periodKey,
            );
          options.prune(recipientId);
          return digest;
        })
        .immediate();
      if (notification) generated.push(notification);
    } catch {
      // Leave the period and inputs unclaimed on any transaction/configuration
      // failure. A later pass can recover without losing or duplicating content.
      logger.error(
        { recipientId },
        "[NOTIFY] Scheduled digest generation failed",
      );
    }
  }
  return generated;
}
