/**
 * Notification Service
 *
 * Comprehensive notification system with multi-channel delivery,
 * user preferences, quiet hours, and actionable notifications.
 */

import {
  createCursor,
  DEFAULT_PAGINATION,
  decodeCursor,
} from "@flywheel/shared/api/pagination";
import { sqlite } from "../db/connection";
import { getCorrelationId, getLogger } from "../middleware/correlation";
import {
  type CreateNotificationRequest,
  DEFAULT_PREFERENCES,
  type Notification,
  type NotificationAction,
  type NotificationCategory,
  type NotificationChannel,
  type NotificationDelivery,
  type NotificationDeliveryResult,
  type NotificationDeliveryStatus,
  type NotificationFilter,
  type NotificationListResponse,
  type NotificationPreferences,
  type NotificationPriority,
  PRIORITY_ORDER,
  type PreferencesUpdateRequest,
  WEBSOCKET_DELIVERY_FAILURE_TYPE,
} from "../models/notification";
import {
  fetchSafeExternalUrl,
  isPrivateNetworkUrl,
} from "../utils/url-security";
import type { Channel } from "../ws/channels";
import { type AckDeliveryFailure, getHub } from "../ws/hub";
import type { MessageType } from "../ws/messages";
import {
  decryptChannelConfig,
  encryptChannelConfig,
  listRules,
  routeAlert,
} from "./alert-channel.service";
import { kvClearNamespace, kvGet, kvSet } from "./kv-persistence.service";
import { logger } from "./logger";
import {
  digestMatchesPreferences,
  discardDisabledDigestItems,
  generateScheduledNotificationDigests,
  queueNotificationDigestItem,
  removeNotificationDigestInput,
} from "./notification-digest.service";
import { deliverNotificationEmail } from "./notification-email.service";
import {
  generateOperatorNotifications,
  operatorNotificationIsActionable,
} from "./notification-events.service";

// ============================================================================
// Durable storage
// ============================================================================

const PREFERENCES_NAMESPACE = "notification_preferences";

type StoredNotification = Omit<
  Notification,
  | "createdAt"
  | "sentAt"
  | "deliveredAt"
  | "readAt"
  | "actionedAt"
  | "deliveries"
> & {
  createdAt: string;
  sentAt?: string;
  deliveredAt?: string;
  readAt?: string;
  actionedAt?: string;
};

type StoredPreferences = Omit<
  NotificationPreferences,
  "updatedAt" | "channelConfig"
> & {
  updatedAt: string;
  encryptedChannelConfig?: string;
};

/** Maximum notifications per user */
const MAX_NOTIFICATIONS_PER_USER = 500;

type ExternalChannel = Exclude<NotificationChannel, "in_app">;

interface DeliveryRow {
  notification_id: string;
  channel: ExternalChannel;
  status: NotificationDeliveryStatus;
  attempts: number;
  max_attempts: number;
  available_at: number;
  lease_token: string | null;
  lease_expires_at: number | null;
  last_attempt_at: number | null;
  last_error: string | null;
  provider_message_id: string | null;
  forced: number;
  digest_frequency: "daily" | "weekly" | null;
  created_at: number;
  updated_at: number;
}

const DELIVERY_LEASE_MS = 60_000;
const DELIVERY_MAX_ATTEMPTS = 3;
const DELIVERY_CONCURRENCY = 4;
const MAX_RETRY_DELAY_MS = 60 * 60 * 1000;
const activeDeliveries = new Map<
  string,
  { notificationId: string; controller: AbortController }
>();

/** Notification event listeners */
type NotificationListener = (notification: Notification) => void;
const listeners: NotificationListener[] = [];

function storedDate(value: string): Date {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) {
    throw new Error("Invalid timestamp in persisted notification state");
  }
  return date;
}

function restoreNotification(payload: string): Notification {
  const { createdAt, sentAt, deliveredAt, readAt, actionedAt, ...rest } =
    JSON.parse(payload) as StoredNotification;
  return {
    ...rest,
    createdAt: storedDate(createdAt),
    ...(sentAt !== undefined && { sentAt: storedDate(sentAt) }),
    ...(deliveredAt !== undefined && { deliveredAt: storedDate(deliveredAt) }),
    ...(readAt !== undefined && { readAt: storedDate(readAt) }),
    ...(actionedAt !== undefined && { actionedAt: storedDate(actionedAt) }),
  };
}

function notificationPayload(notification: Notification): string {
  const { deliveries: _deliveries, ...receipt } = notification;
  return JSON.stringify(receipt);
}

function attachDeliveries(notification: Notification): Notification {
  const rows = sqlite
    .query(
      "SELECT * FROM gateway_notification_deliveries WHERE notification_id = ?",
    )
    .all(notification.id) as DeliveryRow[];
  if (rows.length === 0) return notification;
  notification.deliveries = {};
  for (const row of rows) {
    const delivery: NotificationDelivery = {
      channel: row.channel,
      status: row.status,
      attempts: row.attempts,
      maxAttempts: row.max_attempts,
      ...(row.status === "pending" && {
        nextAttemptAt: new Date(row.available_at),
      }),
      ...(row.last_attempt_at !== null && {
        lastAttemptAt: new Date(row.last_attempt_at),
      }),
      ...(row.last_error !== null && { lastError: row.last_error }),
      ...(row.provider_message_id !== null && {
        providerMessageId: row.provider_message_id,
      }),
    };
    notification.deliveries[row.channel] = delivery;
  }
  return notification;
}

function readUserNotifications(recipientId: string): Notification[] {
  const rows = sqlite
    .query(
      `SELECT payload FROM gateway_notifications WHERE recipient_id = ?
       ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    )
    .all(recipientId, MAX_NOTIFICATIONS_PER_USER) as Array<{
    payload: string;
  }>;
  return rows.map((row) => attachDeliveries(restoreNotification(row.payload)));
}

/** Read and update the latest receipt under the same cross-process write lock. */
function updateNotification(
  recipientId: string,
  notificationId: string,
  update: (notification: Notification) => void,
): Notification | undefined {
  return sqlite
    .transaction(() => {
      const notification = getNotification(recipientId, notificationId);
      if (!notification) return undefined;
      update(notification);
      sqlite
        .query(
          `UPDATE gateway_notifications SET payload = ?
         WHERE id = ? AND recipient_id = ?`,
        )
        .run(notificationPayload(notification), notificationId, recipientId);
      return notification;
    })
    .immediate();
}

function persistPreferences(prefs: NotificationPreferences): void {
  const { updatedAt, channelConfig, ...rest } = prefs;
  const hasChannelConfig =
    channelConfig && Object.keys(channelConfig).length > 0;
  // Match the encryption helper's nullish precedence exactly. An empty primary
  // key must not pass validation just because a fallback key is configured.
  const encryptionKey =
    process.env["ALERT_CHANNEL_ENCRYPTION_KEY"] ??
    process.env["FLYWHEEL_SECRET_KEY"];
  if (
    hasChannelConfig &&
    (!encryptionKey || encryptionKey.trim().length === 0)
  ) {
    throw new Error(
      "Configure ALERT_CHANNEL_ENCRYPTION_KEY or FLYWHEEL_SECRET_KEY before saving notification channel settings",
    );
  }
  kvSet<StoredPreferences>(
    PREFERENCES_NAMESPACE,
    prefs.userId,
    {
      ...rest,
      updatedAt: updatedAt.toISOString(),
      ...(hasChannelConfig && {
        encryptedChannelConfig: encryptChannelConfig(channelConfig),
      }),
    },
    { required: true },
  );
}

// ============================================================================
// Helpers
// ============================================================================

/**
 * Generate a unique notification ID.
 */
function generateNotificationId(): string {
  const randomBytes = new Uint8Array(6);
  crypto.getRandomValues(randomBytes);
  const random = Array.from(randomBytes)
    .map((b) => b.toString(36).padStart(2, "0"))
    .join("")
    .slice(0, 8);
  return `notif_${Date.now()}_${random}`;
}

/**
 * Parse HH:MM time string to minutes since midnight.
 */
function parseTimeToMinutes(time: string): number {
  const [hours, minutes] = time.split(":").map(Number);
  return (hours ?? 0) * 60 + (minutes ?? 0);
}

/**
 * Get current time as minutes since midnight.
 */
function getCurrentMinutes(now: Date, timezone = "UTC"): number {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const hour = Number(parts.find((part) => part.type === "hour")?.value);
  const minute = Number(parts.find((part) => part.type === "minute")?.value);
  return hour * 60 + minute;
}

/**
 * Check if current time is within quiet hours.
 */
function isInQuietHours(prefs: NotificationPreferences, now: Date): boolean {
  if (!prefs.quietHours?.enabled) return false;

  const start = parseTimeToMinutes(prefs.quietHours.start);
  const end = parseTimeToMinutes(prefs.quietHours.end);
  const current = getCurrentMinutes(now, prefs.quietHours.timezone);

  // Handle overnight quiet hours (e.g., 22:00 - 08:00)
  if (start > end) {
    return current >= start || current < end;
  }
  return current >= start && current < end;
}

/**
 * Determine which channels to use for a notification.
 */
function resolveChannels(
  request: CreateNotificationRequest,
  prefs: NotificationPreferences,
): NotificationChannel[] {
  // If channels are forced, use those
  if (request.forceChannels?.length) {
    return request.forceChannels;
  }

  // If notifications are disabled, return empty
  if (!prefs.enabled) {
    return [];
  }

  // Get category preferences
  const categoryPref = prefs.categories[request.category];
  if (!categoryPref?.enabled) {
    return [];
  }

  // Check minimum priority
  const requestPriorityValue = PRIORITY_ORDER[request.priority];
  const minPriorityValue = PRIORITY_ORDER[categoryPref.minPriority];
  if (requestPriorityValue < minPriorityValue) {
    return [];
  }

  // External channels are queued during quiet hours and deferred by the worker.
  // Dropping them here would permanently lose alerts created overnight.
  // Use category-specific channels, or fall back to defaults
  return categoryPref.channels.length > 0
    ? categoryPref.channels
    : prefs.defaultChannels;
}

function serializeNotification(
  notification: Notification,
): Record<string, unknown> {
  return {
    ...notification,
    createdAt: notification.createdAt.toISOString(),
    ...(notification.sentAt && { sentAt: notification.sentAt.toISOString() }),
    ...(notification.deliveredAt && {
      deliveredAt: notification.deliveredAt.toISOString(),
    }),
    ...(notification.readAt && { readAt: notification.readAt.toISOString() }),
    ...(notification.actionedAt && {
      actionedAt: notification.actionedAt.toISOString(),
    }),
  };
}

function publishNotificationEvent(notification: Notification): void {
  const hub = getHub();
  const channel: Channel = {
    type: "user:notifications",
    userId: notification.recipientId,
  };
  hub.publish(
    channel,
    "notification.created" as MessageType,
    serializeNotification(notification),
    {
      userId: notification.recipientId,
    },
  );
}

// ============================================================================
// Channel Delivery
// ============================================================================

/**
 * Send notification via email channel.
 */
async function sendEmailNotification(
  notification: Notification,
  prefs: NotificationPreferences,
  signal: AbortSignal,
): Promise<NotificationDeliveryResult> {
  const log = getLogger();
  const email = prefs.channelConfig?.email?.address;

  if (!email) {
    log.debug(
      { notificationId: notification.id },
      "[NOTIFY] Email channel: no email configured",
    );
    return {
      ok: false,
      retryable: false,
      error: "No email address configured",
    };
  }

  return deliverNotificationEmail({
    notificationId: notification.id,
    to: email,
    subject: notification.title,
    text: notification.link
      ? `${notification.body}\n\n${notification.link}`
      : notification.body,
    signal,
  });
}

/** Slack header block max text length */
const SLACK_HEADER_MAX_LENGTH = 150;

/** Slack button text max length */
const SLACK_BUTTON_TEXT_MAX_LENGTH = 75;

/** Slack section text max length */
const SLACK_SECTION_TEXT_MAX_LENGTH = 3000;

/** Default fetch timeout for external webhook calls (10 seconds) */
const WEBHOOK_TIMEOUT_MS = 10_000;
const EMAIL_TIMEOUT_MS = 30_000;

/**
 * Escape special characters for Slack mrkdwn format.
 * Slack mrkdwn requires escaping: & < >
 * @see https://api.slack.com/reference/surfaces/formatting#escaping
 */
function escapeSlackMrkdwn(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Escape a URL for use in Slack mrkdwn link format.
 * In addition to standard mrkdwn escaping, we must escape pipe characters
 * since Slack uses <URL|text> format where | is the delimiter.
 */
function escapeSlackUrl(url: string): string {
  return escapeSlackMrkdwn(url).replace(/\|/g, "%7C");
}

/**
 * Truncate text to max length, adding ellipsis if truncated.
 */
function truncateText(text: string, maxLength: number): string {
  if (maxLength <= 0) return "";

  const chars = Array.from(text);
  if (chars.length <= maxLength) return text;

  const truncated = chars.slice(0, Math.max(0, maxLength - 1)).join("");
  return `${truncated}…`;
}

/**
 * Mask a URL for safe logging (show only host, hide path/query).
 */
async function postNotification(
  url: string,
  body: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<NotificationDeliveryResult> {
  if (isPrivateNetworkUrl(url)) {
    return {
      ok: false,
      retryable: false,
      error: "External URL is not allowed",
    };
  }
  try {
    const response = await fetchSafeExternalUrl(url, {
      method: "POST",
      headers,
      body,
      signal,
    });
    await response.body?.cancel().catch(() => {});
    if (response.ok) return { ok: true };
    const retryable =
      response.status === 408 ||
      response.status === 429 ||
      response.status >= 500;
    const retryAfter = response.headers.get("Retry-After");
    const delay = retryAfter
      ? /^\d+$/.test(retryAfter.trim())
        ? Number(retryAfter) * 1000
        : Date.parse(retryAfter) - Date.now()
      : Number.NaN;
    return {
      ok: false,
      retryable,
      error: `Receiver returned HTTP ${response.status}`,
      ...(Number.isFinite(delay) && {
        retryAfterMs: Math.min(MAX_RETRY_DELAY_MS, Math.max(0, delay)),
      }),
    };
  } catch (error) {
    // Do not persist response bodies or raw errors: they can include tokens,
    // receiver URLs or notification content. URL-policy failures are permanent.
    const blocked =
      error instanceof Error && error.message.startsWith("External request");
    return {
      ok: false,
      retryable: !blocked,
      error: blocked
        ? "External request blocked by network safety policy"
        : signal.aborted
          ? "External request interrupted or timed out"
          : "External receiver could not be reached",
    };
  }
}

/**
 * Build Slack message payload with Block Kit formatting.
 */
function buildSlackPayload(notification: Notification): {
  text: string;
  blocks: Array<Record<string, unknown>>;
} {
  const priorityEmoji: Record<NotificationPriority, string> = {
    urgent: "🚨",
    high: "🔴",
    normal: "🟡",
    low: "🟢",
  };

  const emoji = priorityEmoji[notification.priority];
  const headerText = truncateText(
    `${emoji} ${notification.title}`,
    SLACK_HEADER_MAX_LENGTH,
  );
  const fallbackText = `${emoji} ${notification.title}: ${notification.body}`;
  const sourceLabel =
    notification.source.name ??
    notification.source.id ??
    notification.source.type;

  // Escape user-provided text for Slack mrkdwn to prevent injection
  const escapedBody = escapeSlackMrkdwn(notification.body);
  const bodyText = truncateText(escapedBody, SLACK_SECTION_TEXT_MAX_LENGTH);

  // Escape source label as it may contain user-provided content
  const escapedSourceLabel = escapeSlackMrkdwn(sourceLabel ?? "unknown");
  const escapedCategory = escapeSlackMrkdwn(notification.category);
  const escapedPriority = escapeSlackMrkdwn(notification.priority);

  const blocks: Array<Record<string, unknown>> = [
    {
      type: "header",
      text: {
        type: "plain_text",
        text: headerText,
        emoji: true,
      },
    },
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: bodyText,
      },
    },
    {
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: `*Category:* ${escapedCategory} | *Priority:* ${escapedPriority} | *Source:* ${escapedSourceLabel}`,
        },
      ],
    },
  ];

  // Add action buttons if present (Slack limits to 5 buttons per actions block)
  if (notification.actions?.length) {
    blocks.push({
      type: "actions",
      elements: notification.actions.slice(0, 5).map((action) => ({
        type: "button",
        text: {
          type: "plain_text",
          text: truncateText(action.label, SLACK_BUTTON_TEXT_MAX_LENGTH),
          emoji: true,
        },
        action_id: action.id,
        ...(action.style === "danger" ? { style: "danger" } : {}),
        ...(action.style === "primary" ? { style: "primary" } : {}),
      })),
    });
  }

  // Add link if present (escape URL to prevent Slack mrkdwn injection)
  if (notification.link) {
    const escapedLink = escapeSlackUrl(notification.link);
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `<${escapedLink}|View details →>`,
      },
    });
  }

  return { text: fallbackText, blocks };
}

/**
 * Send notification via Slack channel.
 */
async function sendSlackNotification(
  notification: Notification,
  prefs: NotificationPreferences,
  signal: AbortSignal,
): Promise<NotificationDeliveryResult> {
  const webhookUrl = prefs.channelConfig?.slack?.webhookUrl;
  if (!webhookUrl) {
    return {
      ok: false,
      retryable: false,
      error: "No Slack webhook configured",
    };
  }
  return postNotification(
    webhookUrl,
    JSON.stringify(buildSlackPayload(notification)),
    { "Content-Type": "application/json" },
    signal,
  );
}

/**
 * Compute HMAC-SHA256 signature for webhook payload.
 */
async function computeHmacSignature(
  payload: string,
  secret: string,
): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(payload),
  );
  return Array.from(new Uint8Array(signature))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Send notification via webhook channel.
 */
async function sendWebhookNotification(
  notification: Notification,
  prefs: NotificationPreferences,
  signal: AbortSignal,
): Promise<NotificationDeliveryResult> {
  const webhookConfig = prefs.channelConfig?.webhook;
  const webhookUrl = webhookConfig?.url;

  if (!webhookUrl || !webhookConfig) {
    return { ok: false, retryable: false, error: "No webhook URL configured" };
  }

  // SECURITY: Prevent SSRF by blocking requests to internal network addresses
  if (isPrivateNetworkUrl(webhookUrl)) {
    return {
      ok: false,
      retryable: false,
      error: "External URL is not allowed",
    };
  }
  const payload = {
    id: notification.id,
    type: notification.type,
    category: notification.category,
    priority: notification.priority,
    title: notification.title,
    body: notification.body,
    recipientId: notification.recipientId,
    source: notification.source,
    link: notification.link,
    actions: notification.actions,
    metadata: notification.metadata,
    createdAt: notification.createdAt.toISOString(),
    correlationId: notification.correlationId,
  };

  const payloadJson = JSON.stringify(payload);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Flywheel-Notification-Id": notification.id,
    "X-Flywheel-Event": "notification.created",
  };

  // Add HMAC signature if secret is configured
  if (webhookConfig.secret) {
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const signaturePayload = `${timestamp}.${payloadJson}`;
    const signature = await computeHmacSignature(
      signaturePayload,
      webhookConfig.secret,
    );
    headers["X-Flywheel-Timestamp"] = timestamp;
    headers["X-Flywheel-Signature"] = `sha256=${signature}`;
  }

  return postNotification(webhookUrl, payloadJson, headers, signal);
}

// ============================================================================
// Durable delivery worker
// ============================================================================

function pruneNotifications(recipientId: string): void {
  // Keep pending work even when it falls outside the visible inbox. Its payload
  // is required after a restart; terminal old receipts can be safely pruned.
  sqlite
    .query(
      `DELETE FROM gateway_notifications WHERE recipient_id = ? AND id IN (
         SELECT id FROM gateway_notifications WHERE recipient_id = ?
         ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?
       ) AND NOT EXISTS (
         SELECT 1 FROM gateway_notification_deliveries d
         WHERE d.notification_id = gateway_notifications.id
           AND d.status IN ('pending', 'sending')
       ) AND NOT EXISTS (
         SELECT 1 FROM gateway_notification_digest_items i
         WHERE i.notification_id = gateway_notifications.id AND i.digest_notification_id IS NULL
       )`,
    )
    .run(recipientId, recipientId, MAX_NOTIFICATIONS_PER_USER);
}

function refreshDeliveryReceipt(
  notificationId: string,
  now: Date,
): Notification | undefined {
  const stored = sqlite
    .query("SELECT payload FROM gateway_notifications WHERE id = ?")
    .get(notificationId) as { payload: string } | null;
  if (!stored) return;
  const notification = attachDeliveries(restoreNotification(stored.payload));
  const channelStatus =
    notification.channelStatus ??
    ({} as NonNullable<Notification["channelStatus"]>);
  for (const delivery of Object.values(notification.deliveries ?? {})) {
    channelStatus[delivery.channel] =
      delivery.status === "sent"
        ? "sent"
        : delivery.status === "failed" || delivery.status === "cancelled"
          ? "failed"
          : "pending";
  }
  notification.channelStatus = channelStatus;
  const statuses = Object.values(channelStatus);
  if (statuses.includes("sent")) notification.sentAt ??= now;
  if (notification.status !== "read" && notification.status !== "actioned") {
    notification.status = statuses.includes("pending")
      ? "pending"
      : statuses.includes("sent") || statuses.length === 0
        ? "sent"
        : "failed";
  }
  const failed = Object.values(notification.deliveries ?? {}).find(
    (delivery) =>
      delivery.status === "failed" || delivery.status === "cancelled",
  );
  if (failed?.lastError) notification.error = failed.lastError;
  else delete notification.error;
  sqlite
    .query("UPDATE gateway_notifications SET payload = ? WHERE id = ?")
    .run(notificationPayload(notification), notificationId);
  pruneNotifications(notification.recipientId);
  return notification;
}

/** Claims are serialized across gateway processes; the token fences late writes. */
function claimDelivery(now: Date): DeliveryRow | undefined {
  return sqlite
    .transaction(() => {
      const row = sqlite
        .query(
          `SELECT * FROM gateway_notification_deliveries
           WHERE (status = 'pending' AND available_at <= ?)
              OR (status = 'sending' AND lease_expires_at <= ?)
           ORDER BY available_at, created_at LIMIT 1`,
        )
        .get(now.getTime(), now.getTime()) as DeliveryRow | null;
      if (!row) return undefined;
      const uncertainEmail =
        row.channel === "email" && row.status === "sending" && row.attempts > 0;
      if (row.attempts >= row.max_attempts || uncertainEmail) {
        const error = uncertainEmail
          ? "Email delivery outcome unknown after worker interruption; automatic retry was suppressed"
          : "Delivery attempts exhausted after worker interruption";
        sqlite
          .query(
            `UPDATE gateway_notification_deliveries
             SET status = 'failed', lease_token = NULL, lease_expires_at = NULL,
                 last_error = ?, updated_at = ?
             WHERE notification_id = ? AND channel = ?`,
          )
          .run(error, now.getTime(), row.notification_id, row.channel);
        refreshDeliveryReceipt(row.notification_id, now);
        return { ...row, status: "failed" as const };
      }
      const token = crypto.randomUUID();
      sqlite
        .query(
          `UPDATE gateway_notification_deliveries
           SET status = 'sending', lease_token = ?, lease_expires_at = ?, updated_at = ?
           WHERE notification_id = ? AND channel = ?`,
        )
        .run(
          token,
          now.getTime() + DELIVERY_LEASE_MS,
          now.getTime(),
          row.notification_id,
          row.channel,
        );
      return {
        ...row,
        status: "sending" as const,
        lease_token: token,
        lease_expires_at: now.getTime() + DELIVERY_LEASE_MS,
      };
    })
    .immediate();
}

type DeliveryOutcome = "sent" | "retried" | "failed" | "cancelled" | "deferred";

function settleDelivery(
  row: DeliveryRow,
  result: NotificationDeliveryResult,
  now: Date,
): DeliveryOutcome {
  const retry =
    !result.ok && result.retryable && row.attempts < row.max_attempts;
  const status = result.ok ? "sent" : retry ? "pending" : "failed";
  const backoff = 1000 * 2 ** Math.max(0, row.attempts - 1);
  const retryDelay =
    !result.ok &&
    result.retryAfterMs !== undefined &&
    Number.isFinite(result.retryAfterMs)
      ? Math.max(backoff, result.retryAfterMs)
      : backoff;
  return sqlite
    .transaction(() => {
      const updated = sqlite
        .query(
          `UPDATE gateway_notification_deliveries
           SET status = ?, available_at = ?, lease_token = NULL, lease_expires_at = NULL,
               last_error = ?, provider_message_id = ?, updated_at = ?
           WHERE notification_id = ? AND channel = ? AND status = 'sending' AND lease_token = ?`,
        )
        .run(
          status,
          now.getTime() + Math.min(MAX_RETRY_DELAY_MS, retryDelay),
          result.ok ? null : result.error.slice(0, 500),
          result.ok ? (result.providerMessageId ?? null) : null,
          now.getTime(),
          row.notification_id,
          row.channel,
          row.lease_token,
        ).changes;
      if (!updated) return "cancelled";
      refreshDeliveryReceipt(row.notification_id, now);
      return result.ok ? "sent" : retry ? "retried" : "failed";
    })
    .immediate();
}

function releaseDelivery(
  row: DeliveryRow,
  status: "pending" | "cancelled",
  now: Date,
  error: string | null,
): DeliveryOutcome {
  return sqlite
    .transaction(() => {
      sqlite
        .query(
          `UPDATE gateway_notification_deliveries
           SET status = ?, available_at = ?, lease_token = NULL, lease_expires_at = NULL,
               last_error = ?, updated_at = ?
           WHERE notification_id = ? AND channel = ? AND lease_token = ?`,
        )
        .run(
          status,
          now.getTime() + 60_000,
          error,
          now.getTime(),
          row.notification_id,
          row.channel,
          row.lease_token,
        );
      refreshDeliveryReceipt(row.notification_id, now);
      return status === "pending" ? "deferred" : "cancelled";
    })
    .immediate();
}

async function deliverClaim(
  row: DeliveryRow,
  clock: () => Date,
  signal?: AbortSignal,
): Promise<DeliveryOutcome> {
  if (row.status === "failed" || row.attempts >= row.max_attempts)
    return "failed";
  if (signal?.aborted) return releaseDelivery(row, "pending", clock(), null);
  const stored = sqlite
    .query("SELECT payload FROM gateway_notifications WHERE id = ?")
    .get(row.notification_id) as { payload: string } | null;
  if (!stored) return "cancelled";
  const notification = restoreNotification(stored.payload);
  if (!operatorNotificationIsActionable(notification.id, clock())) {
    return releaseDelivery(
      row,
      "cancelled",
      clock(),
      "The source no longer needs attention or the recipient is no longer an operator",
    );
  }
  let prefs: NotificationPreferences;
  let quiet = false;
  try {
    prefs = getPreferences(notification.recipientId);
    quiet = !row.forced && isInQuietHours(prefs, clock());
  } catch {
    return settleDelivery(
      row,
      {
        ok: false,
        retryable: false,
        error: "Notification channel configuration could not be loaded",
      },
      clock(),
    );
  }
  if (!row.forced) {
    const permitted = row.digest_frequency
      ? prefs.enabled &&
        prefs.digest?.enabled &&
        prefs.digest.frequency === row.digest_frequency &&
        prefs.defaultChannels.includes(row.channel) &&
        digestMatchesPreferences(notification, prefs)
      : resolveChannels(notification, prefs).includes(row.channel);
    if (!permitted) {
      return releaseDelivery(
        row,
        "cancelled",
        clock(),
        "Disabled by current notification preferences",
      );
    }
    if (
      quiet &&
      (notification.priority !== "urgent" || !prefs.quietHours?.allowUrgent)
    ) {
      return releaseDelivery(row, "pending", clock(), null);
    }
  }
  const now = clock();
  const started = sqlite
    .query(
      `UPDATE gateway_notification_deliveries
       SET attempts = attempts + 1, last_attempt_at = ?, updated_at = ?
       WHERE notification_id = ? AND channel = ? AND status = 'sending' AND lease_token = ?`,
    )
    .run(
      now.getTime(),
      now.getTime(),
      row.notification_id,
      row.channel,
      row.lease_token,
    ).changes;
  if (!started) return "cancelled";
  row.attempts += 1;
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  const timeout = setTimeout(
    () => controller.abort(),
    row.channel === "email" ? EMAIL_TIMEOUT_MS : WEBHOOK_TIMEOUT_MS,
  );
  const token = row.lease_token!;
  activeDeliveries.set(token, { notificationId: notification.id, controller });
  try {
    const send = {
      email: sendEmailNotification,
      slack: sendSlackNotification,
      webhook: sendWebhookNotification,
    }[row.channel];
    const result = await send(notification, prefs, controller.signal);
    return settleDelivery(row, result, clock());
  } catch {
    return settleDelivery(
      row,
      {
        ok: false,
        retryable: row.channel !== "email",
        error:
          row.channel === "email"
            ? "Email delivery outcome unknown; automatic retry was suppressed"
            : "Notification transport failed",
      },
      clock(),
    );
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
    activeDeliveries.delete(token);
  }
}

export interface NotificationWorkResult {
  claimed: number;
  sent: number;
  retried: number;
  failed: number;
  cancelled: number;
  deferred: number;
  digestsGenerated: number;
  operatorNotificationsGenerated: number;
}

/** A bounded pass is also useful for deterministic recovery and operational tests. */
export async function processNotificationWork(
  options: { now?: Date; limit?: number; signal?: AbortSignal } = {},
): Promise<NotificationWorkResult> {
  const limit = Math.min(100, Math.max(1, options.limit ?? 20));
  const clock = options.now ? () => options.now! : () => new Date();
  const result: NotificationWorkResult = {
    claimed: 0,
    sent: 0,
    retried: 0,
    failed: 0,
    cancelled: 0,
    deferred: 0,
    operatorNotificationsGenerated: options.signal?.aborted
      ? 0
      : processOperatorNotifications(clock()).length,
    digestsGenerated: options.signal?.aborted
      ? 0
      : processNotificationDigests(clock()).length,
  };
  while (result.claimed < limit && !options.signal?.aborted) {
    const batch: DeliveryRow[] = [];
    for (
      let i = 0;
      i < Math.min(DELIVERY_CONCURRENCY, limit - result.claimed);
      i++
    ) {
      const row = claimDelivery(clock());
      if (!row) break;
      batch.push(row);
    }
    if (batch.length === 0) break;
    result.claimed += batch.length;
    const outcomes = await Promise.all(
      batch.map((row) => deliverClaim(row, clock, options.signal)),
    );
    for (const outcome of outcomes) result[outcome] += 1;
  }
  return result;
}

let workerTimer: ReturnType<typeof setInterval> | undefined;
let workerController: AbortController | undefined;
let workerPass: Promise<NotificationWorkResult | undefined> | undefined;

function wakeNotificationWorker(): void {
  if (!workerController || workerController.signal.aborted || workerPass)
    return;
  workerPass = processNotificationWork({ signal: workerController.signal })
    .catch(() => {
      logger.error(
        "[NOTIFY] Durable notification worker pass failed; pending jobs will retry",
      );
      return undefined;
    })
    .finally(() => {
      workerPass = undefined;
    });
}

export function startNotificationWorker(): void {
  if (workerTimer || workerPass) return;
  workerController = new AbortController();
  workerTimer = setInterval(wakeNotificationWorker, 1000);
  workerTimer.unref();
  wakeNotificationWorker();
}

export async function stopNotificationWorker(): Promise<void> {
  if (workerTimer) clearInterval(workerTimer);
  workerTimer = undefined;
  workerController?.abort();
  await workerPass;
  workerController = undefined;
}

// ============================================================================
// Core Service Functions
// ============================================================================

/**
 * Create and send a notification.
 */
function persistNotification(
  request: CreateNotificationRequest,
  channels: NotificationChannel[],
  now: Date,
  digestFrequency?: "daily" | "weekly",
): Notification {
  const correlationId = getCorrelationId();

  // Create notification object
  const notification: Notification = {
    id: generateNotificationId(),
    type: request.type,
    category: request.category,
    priority: request.priority,
    title: request.title,
    body: request.body,
    recipientId: request.recipientId,
    source: request.source,
    status: channels.some((channel) => channel !== "in_app")
      ? "pending"
      : "sent",
    channels,
    channelStatus: Object.fromEntries(
      channels.map((channel) => [
        channel,
        channel === "in_app" ? "sent" : "pending",
      ]),
    ) as NonNullable<Notification["channelStatus"]>,
    createdAt: now,
    correlationId,
  };

  // Add optional fields
  if (request.actions) notification.actions = request.actions;
  if (request.link) notification.link = request.link;
  if (request.metadata) notification.metadata = request.metadata;
  if (channels.includes("in_app")) notification.sentAt = notification.createdAt;

  // Persist before publishing or sending externally. Readers in every worker
  // see the same bounded inbox, including alerts created just before a restart.
  sqlite
    .transaction(() => {
      sqlite
        .query(
          `INSERT INTO gateway_notifications (id, recipient_id, created_at, payload)
       VALUES (?, ?, ?, ?)`,
        )
        .run(
          notification.id,
          notification.recipientId,
          notification.createdAt.getTime(),
          notificationPayload(notification),
        );
      const enqueue = sqlite.query(
        `INSERT INTO gateway_notification_deliveries
         (notification_id, channel, max_attempts, available_at, forced, created_at, updated_at, digest_frequency)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const channel of channels) {
        if (channel === "in_app") continue;
        enqueue.run(
          notification.id,
          channel,
          DELIVERY_MAX_ATTEMPTS,
          notification.createdAt.getTime(),
          request.forceChannels?.length ? 1 : 0,
          notification.createdAt.getTime(),
          notification.createdAt.getTime(),
          digestFrequency ?? null,
        );
      }
      if (!digestFrequency) {
        queueNotificationDigestItem(
          notification,
          getPreferences(request.recipientId),
        );
      }
      pruneNotifications(request.recipientId);
    })
    .immediate();

  attachDeliveries(notification);
  return notification;
}

function emitCreatedNotification(
  notification: Notification,
  routeExternal: boolean,
): void {
  if (notification.channels.includes("in_app"))
    publishNotificationEvent(notification);

  getLogger().info(
    {
      type: "notification:created",
      notificationId: notification.id,
      recipientId: notification.recipientId,
      category: notification.category,
      priority: notification.priority,
      channels: notification.channels,
      correlationId: notification.correlationId,
    },
    `[NOTIFY] Created notification: ${notification.title}`,
  );

  // Notify listeners
  for (const listener of listeners) {
    try {
      listener(notification);
    } catch (error) {
      logger.error(
        { error, notificationId: notification.id },
        "[NOTIFY] Listener threw error",
      );
    }
  }

  // Trigger external alert channels if routing rules are configured
  if (routeExternal && listRules({ enabled: true }).length > 0) {
    const priorityToSeverity: Record<
      NotificationPriority,
      "critical" | "error" | "warning" | "info" | "low"
    > = {
      urgent: "critical",
      high: "error",
      normal: "info",
      low: "low",
    };

    routeAlert({
      id: notification.id,
      type: notification.type,
      title: notification.title,
      body: notification.body,
      severity: priorityToSeverity[notification.priority],
      category: notification.category,
      source: {
        type: notification.source.type,
        ...(notification.source.id !== undefined && {
          id: notification.source.id,
        }),
        ...(notification.source.name !== undefined && {
          name: notification.source.name,
        }),
      },
      ...(notification.link !== undefined && { link: notification.link }),
      ...(notification.metadata !== undefined && {
        metadata: notification.metadata,
      }),
      timestamp: notification.createdAt.toISOString(),
      ...(notification.correlationId !== undefined && {
        correlationId: notification.correlationId,
      }),
    }).catch((error) => {
      logger.error(
        { error, notificationId: notification.id },
        "[NOTIFY] External alert channel routing failed",
      );
    });
  }
}

/** Create the inbox entry and all delivery work before publishing it. */
export async function createNotification(
  request: CreateNotificationRequest,
): Promise<Notification> {
  const prefs = getPreferences(request.recipientId);
  const notification = persistNotification(
    request,
    [...new Set(resolveChannels(request, prefs))],
    new Date(),
  );
  emitCreatedNotification(notification, true);
  wakeNotificationWorker();
  return notification;
}

/** Private fallback for an exhausted WebSocket delivery. The original event
 * payload never leaves its channel. The recipient's configured channels and
 * quiet hours apply, and global alert routing must not widen this audience. */
export function createWebSocketDeliveryFailureNotification(
  failure: AckDeliveryFailure,
): Notification | undefined {
  if (!failure.userId || !failure.notifyRecipient) return undefined;
  const recipientId = failure.userId;
  const result = sqlite
    .transaction(() => {
      // Reconnecting clients or multiple tabs can fail on the same event. Keep
      // one fallback per recipient while the bounded inbox retains its receipt.
      const existing = sqlite
        .query<{ payload: string }, [string, string, string]>(
          `SELECT payload FROM gateway_notifications WHERE recipient_id = ?
           AND json_extract(payload, '$.type') = ?
           AND json_extract(payload, '$.source.id') = ? LIMIT 1`,
        )
        .get(recipientId, WEBSOCKET_DELIVERY_FAILURE_TYPE, failure.messageId);
      if (existing)
        return {
          notification: restoreNotification(existing.payload),
          created: false,
        };
      const request: CreateNotificationRequest = {
        type: WEBSOCKET_DELIVERY_FAILURE_TYPE,
        category: "system",
        priority: "high",
        title: "Critical real-time updates were not acknowledged",
        body: `A connection did not acknowledge critical updates after ${failure.retryCount} retries and was closed. Reconnect and review current conflicts, reservations, and notifications.`,
        recipientId,
        source: { type: "system", id: failure.messageId, name: "websocket" },
        link: "/",
        metadata: {
          code: failure.code,
          connectionId: failure.connectionId,
          retryCount: failure.retryCount,
          pendingCount: failure.pendingCount,
        },
      };
      return {
        notification: persistNotification(
          request,
          [...new Set(resolveChannels(request, getPreferences(recipientId)))],
          new Date(),
        ),
        created: true,
      };
    })
    .immediate();
  if (result.created) {
    emitCreatedNotification(result.notification, false);
    wakeNotificationWorker();
  }
  return attachDeliveries(result.notification);
}

/** Publish only after source receipts and delivery work have committed. These
 * are recipient-specific; global routing would duplicate or widen the audience. */
export function processOperatorNotifications(now = new Date()): Notification[] {
  const generated = generateOperatorNotifications({
    now,
    persist: (request, createdAt) =>
      persistNotification(
        request,
        [
          ...new Set(
            resolveChannels(request, getPreferences(request.recipientId)),
          ),
        ],
        createdAt,
      ),
  });
  for (const notification of generated)
    emitCreatedNotification(notification, false);
  return generated;
}

/** Scheduled summaries are private to their recipient's chosen channels; they
 * are not forwarded through global alert-routing rules. */
export function processNotificationDigests(now = new Date()): Notification[] {
  const generated = generateScheduledNotificationDigests({
    now,
    getPreferences,
    isActionable: operatorNotificationIsActionable,
    persist: persistNotification,
    prune: pruneNotifications,
  });
  for (const notification of generated)
    emitCreatedNotification(notification, false);
  return generated;
}

/**
 * Get notifications for a user.
 */
export function getNotifications(
  filter: NotificationFilter,
): NotificationListResponse {
  const recipientId = filter.recipientId;
  if (!recipientId) {
    return {
      notifications: [],
      hasMore: false,
      total: 0,
      unreadCount: 0,
    };
  }

  let notifications = readUserNotifications(recipientId);

  // Apply filters
  if (filter.category?.length) {
    notifications = notifications.filter((n) =>
      filter.category?.includes(n.category),
    );
  }
  if (filter.priority?.length) {
    notifications = notifications.filter((n) =>
      filter.priority?.includes(n.priority),
    );
  }
  if (filter.status?.length) {
    notifications = notifications.filter((n) =>
      filter.status?.includes(n.status),
    );
  }
  if (filter.since) {
    notifications = notifications.filter((n) => n.createdAt >= filter.since!);
  }
  if (filter.until) {
    notifications = notifications.filter((n) => n.createdAt <= filter.until!);
  }

  // Count unread
  const unreadCount = notifications.filter(
    (n) => n.status !== "read" && n.status !== "actioned",
  ).length;

  const total = notifications.length;
  const limit = filter.limit ?? DEFAULT_PAGINATION.limit;
  let startIndex = 0;
  let endIndex: number | undefined;
  let isBackward = false;

  // Handle cursor-based pagination
  if (filter.startingAfter) {
    const decoded = decodeCursor(filter.startingAfter);
    if (decoded) {
      const cursorIndex = notifications.findIndex((n) => n.id === decoded.id);
      if (cursorIndex >= 0) {
        startIndex = cursorIndex + 1;
      }
    }
  } else if (filter.endingBefore) {
    isBackward = true;
    const decoded = decodeCursor(filter.endingBefore);
    if (decoded) {
      const cursorIndex = notifications.findIndex((n) => n.id === decoded.id);
      if (cursorIndex >= 0) {
        startIndex = Math.max(0, cursorIndex - limit);
        endIndex = cursorIndex; // End before the cursor item
      }
    }
  }

  const sliceEnd =
    isBackward && endIndex !== undefined ? endIndex : startIndex + limit + 1;
  const pageItems = notifications.slice(startIndex, sliceEnd);
  const hasMore = isBackward ? startIndex > 0 : pageItems.length > limit;
  const resultItems = isBackward
    ? pageItems
    : hasMore
      ? pageItems.slice(0, limit)
      : pageItems;

  const result: NotificationListResponse = {
    notifications: resultItems,
    hasMore,
    total,
    unreadCount,
  };

  // Add cursors if there are results
  if (resultItems.length > 0) {
    const lastItem = resultItems[resultItems.length - 1]!;
    const firstItem = resultItems[0]!;

    if (hasMore) {
      result.nextCursor = createCursor(lastItem.id);
    }
    if (startIndex > 0) {
      result.prevCursor = createCursor(firstItem.id);
    }
  }

  return result;
}

/**
 * Get a notification by ID.
 */
export function getNotification(
  recipientId: string,
  notificationId: string,
): Notification | undefined {
  const row = sqlite
    .query(
      "SELECT payload FROM gateway_notifications WHERE id = ? AND recipient_id = ?",
    )
    .get(notificationId, recipientId) as { payload: string } | null;
  return row ? attachDeliveries(restoreNotification(row.payload)) : undefined;
}

function abortNotificationDelivery(notificationId: string): void {
  for (const active of activeDeliveries.values()) {
    if (active.notificationId === notificationId) active.controller.abort();
  }
}

/** Cancel only this recipient's unsent jobs; a completed delivery is immutable. */
export function cancelNotificationDelivery(
  recipientId: string,
  notificationId: string,
): Notification | undefined {
  const notification = sqlite
    .transaction(() => {
      if (!getNotification(recipientId, notificationId)) return undefined;
      sqlite
        .query(
          `UPDATE gateway_notification_deliveries
           SET status = 'cancelled', lease_token = NULL, lease_expires_at = NULL,
               last_error = 'Delivery cancelled by recipient', updated_at = ?
           WHERE notification_id = ? AND status IN ('pending', 'sending')`,
        )
        .run(Date.now(), notificationId);
      for (const digestId of removeNotificationDigestInput(notificationId)) {
        cancelNotificationDelivery(recipientId, digestId);
      }
      return refreshDeliveryReceipt(notificationId, new Date());
    })
    .immediate();
  if (notification) abortNotificationDelivery(notificationId);
  return notification;
}

/** Foreign-key cascading removes jobs in the same transaction as the inbox row. */
export function deleteNotification(
  recipientId: string,
  notificationId: string,
): boolean {
  const deleted = sqlite
    .transaction(() => {
      if (!getNotification(recipientId, notificationId)) return false;
      for (const digestId of removeNotificationDigestInput(notificationId)) {
        cancelNotificationDelivery(recipientId, digestId);
      }
      return (
        sqlite
          .query(
            "DELETE FROM gateway_notifications WHERE id = ? AND recipient_id = ?",
          )
          .run(notificationId, recipientId).changes > 0
      );
    })
    .immediate();
  if (deleted) abortNotificationDelivery(notificationId);
  return deleted;
}

/**
 * Mark a notification as read.
 */
export function markAsRead(
  recipientId: string,
  notificationId: string,
): Notification | undefined {
  return updateNotification(recipientId, notificationId, (notification) => {
    if (notification.status !== "read" && notification.status !== "actioned") {
      notification.status = "read";
      notification.readAt = new Date();
      getLogger().debug(
        { notificationId, recipientId },
        "[NOTIFY] Marked as read",
      );
    }
  });
}

/**
 * Mark all notifications as read for a user.
 */
export function markAllAsRead(recipientId: string): number {
  const now = new Date();
  const count = sqlite
    .query(
      `UPDATE gateway_notifications
     SET payload = json_set(payload, '$.status', 'read', '$.readAt', ?)
     WHERE recipient_id = ? AND json_extract(payload, '$.status') NOT IN ('read', 'actioned')`,
    )
    .run(now.toISOString(), recipientId).changes;

  const log = getLogger();
  log.info({ recipientId, count }, "[NOTIFY] Marked all as read");

  return count;
}

/**
 * Execute an action on a notification.
 */
export function executeAction(
  recipientId: string,
  notificationId: string,
  actionId: string,
): { notification: Notification; action: NotificationAction } | undefined {
  let action: NotificationAction | undefined;
  const notification = updateNotification(
    recipientId,
    notificationId,
    (current) => {
      action = current.actions?.find((a) => a.id === actionId);
      if (!action) return;
      current.status = "actioned";
      current.actionedAt = new Date();
      current.actionId = actionId;
    },
  );
  if (!notification || !action) return undefined;

  const log = getLogger();
  log.info(
    { notificationId, recipientId, actionId, action: action.action },
    "[NOTIFY] Action executed",
  );

  return { notification, action };
}

// ============================================================================
// Preferences Management
// ============================================================================

function createDefaultPreferences(userId: string): NotificationPreferences {
  const categories = Object.fromEntries(
    Object.entries(DEFAULT_PREFERENCES.categories).map(([category, pref]) => [
      category,
      { ...pref, channels: [...pref.channels] },
    ]),
  ) as NotificationPreferences["categories"];

  const prefs: NotificationPreferences = {
    userId,
    enabled: DEFAULT_PREFERENCES.enabled,
    defaultChannels: [...DEFAULT_PREFERENCES.defaultChannels],
    categories,
    updatedAt: new Date(),
  };

  if (DEFAULT_PREFERENCES.quietHours) {
    prefs.quietHours = { ...DEFAULT_PREFERENCES.quietHours };
  }
  if (DEFAULT_PREFERENCES.digest) {
    prefs.digest = { ...DEFAULT_PREFERENCES.digest };
  }
  if (DEFAULT_PREFERENCES.channelConfig) {
    prefs.channelConfig = {
      ...DEFAULT_PREFERENCES.channelConfig,
      ...(DEFAULT_PREFERENCES.channelConfig.email
        ? { email: { ...DEFAULT_PREFERENCES.channelConfig.email } }
        : {}),
      ...(DEFAULT_PREFERENCES.channelConfig.slack
        ? { slack: { ...DEFAULT_PREFERENCES.channelConfig.slack } }
        : {}),
      ...(DEFAULT_PREFERENCES.channelConfig.webhook
        ? { webhook: { ...DEFAULT_PREFERENCES.channelConfig.webhook } }
        : {}),
    };
  }

  return prefs;
}

/**
 * Get user preferences, creating defaults if needed.
 */
export function getPreferences(userId: string): NotificationPreferences {
  return sqlite
    .transaction(() => {
      const stored = kvGet<StoredPreferences>(PREFERENCES_NAMESPACE, userId, {
        required: true,
      });
      if (stored) {
        const { updatedAt, encryptedChannelConfig, ...rest } = stored;
        return {
          ...rest,
          updatedAt: storedDate(updatedAt),
          ...(encryptedChannelConfig && {
            channelConfig: decryptChannelConfig(
              encryptedChannelConfig,
            ) as NotificationPreferences["channelConfig"],
          }),
        } as NotificationPreferences;
      }
      const prefs = createDefaultPreferences(userId);
      persistPreferences(prefs);
      return prefs;
    })
    .immediate();
}

/**
 * Update user preferences.
 */
export function updatePreferences(
  userId: string,
  update: PreferencesUpdateRequest,
): NotificationPreferences {
  return sqlite
    .transaction(() => {
      const prefs = getPreferences(userId);

      // Apply updates
      if (update.enabled !== undefined) {
        prefs.enabled = update.enabled;
      }
      if (update.defaultChannels) {
        prefs.defaultChannels = update.defaultChannels;
      }
      if (update.quietHours) {
        prefs.quietHours = {
          ...prefs.quietHours,
          enabled: prefs.quietHours?.enabled ?? false,
          start: prefs.quietHours?.start ?? "22:00",
          end: prefs.quietHours?.end ?? "08:00",
          allowUrgent: prefs.quietHours?.allowUrgent ?? true,
          ...update.quietHours,
        };
      }
      if (update.categories) {
        for (const [category, categoryUpdate] of Object.entries(
          update.categories,
        )) {
          const cat = category as NotificationCategory;
          if (prefs.categories[cat] && categoryUpdate) {
            prefs.categories[cat] = {
              ...prefs.categories[cat],
              ...categoryUpdate,
            };
          }
        }
      }
      if (update.digest) {
        prefs.digest = {
          ...prefs.digest,
          enabled: prefs.digest?.enabled ?? false,
          frequency: prefs.digest?.frequency ?? "daily",
          timeOfDay: prefs.digest?.timeOfDay ?? "09:00",
          ...update.digest,
        };
      }
      if (
        prefs.digest?.dayOfWeek !== undefined &&
        (!Number.isInteger(prefs.digest.dayOfWeek) ||
          prefs.digest.dayOfWeek < 0 ||
          prefs.digest.dayOfWeek > 6)
      ) {
        throw new Error("Digest dayOfWeek must be an integer from 0 to 6");
      }
      for (const schedule of [prefs.quietHours, prefs.digest]) {
        if (schedule?.timezone !== undefined) {
          // Invalid zones must be rejected before saving; otherwise one bad
          // preference could repeatedly prevent a worker pass from completing.
          new Intl.DateTimeFormat("en-GB", { timeZone: schedule.timezone });
        }
      }
      for (const time of [
        prefs.quietHours?.start,
        prefs.quietHours?.end,
        prefs.digest?.timeOfDay,
      ]) {
        if (time !== undefined && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
          throw new Error(
            "Notification schedule times must use HH:MM in 24-hour format",
          );
        }
      }
      if (update.channelConfig) {
        prefs.channelConfig = {
          ...prefs.channelConfig,
          ...(update.channelConfig.email && {
            email: {
              ...prefs.channelConfig?.email,
              ...update.channelConfig.email,
            },
          }),
          ...(update.channelConfig.slack && {
            slack: {
              ...prefs.channelConfig?.slack,
              ...update.channelConfig.slack,
            },
          }),
          ...(update.channelConfig.webhook && {
            webhook: {
              ...prefs.channelConfig?.webhook,
              ...update.channelConfig.webhook,
            },
          }),
        };
      }

      prefs.updatedAt = new Date();
      persistPreferences(prefs);
      discardDisabledDigestItems(prefs);
      pruneNotifications(userId);

      const log = getLogger();
      log.info(
        { userId, fields: Object.keys(update) },
        "[NOTIFY] Preferences updated",
      );

      return prefs;
    })
    .immediate();
}

// ============================================================================
// Event Listeners
// ============================================================================

/**
 * Register a notification listener.
 */
export function onNotification(listener: NotificationListener): () => void {
  listeners.push(listener);
  return () => {
    const index = listeners.indexOf(listener);
    if (index >= 0) {
      listeners.splice(index, 1);
    }
  };
}

// ============================================================================
// Testing Utilities
// ============================================================================

/**
 * Clear all notifications (for testing).
 */
export function clearNotifications(): void {
  for (const active of activeDeliveries.values()) active.controller.abort();
  sqlite.query("DELETE FROM gateway_notifications").run();
  sqlite.query("DELETE FROM gateway_notification_digest_receipts").run();
  sqlite.query("DELETE FROM gateway_notification_source_receipts").run();
  sqlite.query("DELETE FROM gateway_slo_notification_receipts").run();
  sqlite.query("DELETE FROM gateway_operational_notification_receipts").run();
}

/**
 * Clear all preferences (for testing).
 */
export function clearPreferences(): void {
  kvClearNamespace(PREFERENCES_NAMESPACE);
}

/**
 * Send a test notification.
 */
export async function sendTestNotification(
  recipientId: string,
  channel?: NotificationChannel,
): Promise<Notification> {
  const request: CreateNotificationRequest = {
    type: "test",
    category: "system",
    priority: "low",
    title: "Test Notification",
    body: "This is a test notification to verify your notification settings are working correctly.",
    recipientId,
    source: { type: "system", name: "notification-test" },
    actions: [
      {
        id: "dismiss",
        label: "Dismiss",
        style: "secondary",
        action: "dismiss",
      },
    ],
  };
  if (channel !== undefined) {
    request.forceChannels = [channel];
  }
  return createNotification(request);
}
