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
  type NotificationFilter,
  type NotificationListResponse,
  type NotificationPreferences,
  type NotificationPriority,
  PRIORITY_ORDER,
  type PreferencesUpdateRequest,
} from "../models/notification";
import {
  fetchSafeExternalUrl,
  isPrivateNetworkUrl,
} from "../utils/url-security";
import type { Channel } from "../ws/channels";
import { getHub } from "../ws/hub";
import type { MessageType } from "../ws/messages";
import {
  decryptChannelConfig,
  encryptChannelConfig,
  listRules,
  routeAlert,
} from "./alert-channel.service";
import { kvClearNamespace, kvGet, kvSet } from "./kv-persistence.service";
import { logger } from "./logger";

// ============================================================================
// Durable storage
// ============================================================================

const PREFERENCES_NAMESPACE = "notification_preferences";

type StoredNotification = Omit<
  Notification,
  "createdAt" | "sentAt" | "deliveredAt" | "readAt" | "actionedAt"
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

function readUserNotifications(recipientId: string): Notification[] {
  const rows = sqlite
    .query(
      `SELECT payload FROM gateway_notifications WHERE recipient_id = ?
       ORDER BY created_at DESC, rowid DESC`,
    )
    .all(recipientId) as Array<{ payload: string }>;
  return rows.map((row) => restoreNotification(row.payload));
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
        .run(JSON.stringify(notification), notificationId, recipientId);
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
function getCurrentMinutes(): number {
  const now = new Date();
  return now.getHours() * 60 + now.getMinutes();
}

/**
 * Check if current time is within quiet hours.
 */
function isInQuietHours(prefs: NotificationPreferences): boolean {
  if (!prefs.quietHours?.enabled) return false;

  const start = parseTimeToMinutes(prefs.quietHours.start);
  const end = parseTimeToMinutes(prefs.quietHours.end);
  const current = getCurrentMinutes();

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

  // Check quiet hours (allow urgent to bypass if configured)
  if (isInQuietHours(prefs)) {
    if (request.priority !== "urgent" || !prefs.quietHours?.allowUrgent) {
      // During quiet hours, only allow in_app (silent)
      return categoryPref.channels.filter((c) => c === "in_app");
    }
  }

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
// Channel Delivery (stubs for external channels)
// ============================================================================

/**
 * Send notification via email channel.
 */
async function sendEmailNotification(
  notification: Notification,
  prefs: NotificationPreferences,
): Promise<boolean> {
  const log = getLogger();
  const email = prefs.channelConfig?.email?.address;

  if (!email) {
    log.debug(
      { notificationId: notification.id },
      "[NOTIFY] Email channel: no email configured",
    );
    return false;
  }

  log.warn(
    { notificationId: notification.id },
    "[NOTIFY] Email channel unavailable: provider not configured",
  );
  return false;
}

/** Slack header block max text length */
const SLACK_HEADER_MAX_LENGTH = 150;

/** Slack button text max length */
const SLACK_BUTTON_TEXT_MAX_LENGTH = 75;

/** Slack section text max length */
const SLACK_SECTION_TEXT_MAX_LENGTH = 3000;

/** Default fetch timeout for external webhook calls (10 seconds) */
const WEBHOOK_TIMEOUT_MS = 10_000;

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
function maskUrlForLogging(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}/***`;
  } catch {
    return "***invalid-url***";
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
): Promise<boolean> {
  const log = getLogger();
  const webhookUrl = prefs.channelConfig?.slack?.webhookUrl;

  if (!webhookUrl) {
    log.debug(
      { notificationId: notification.id },
      "[NOTIFY] Slack channel: no webhook configured",
    );
    return false;
  }

  // SECURITY: Prevent SSRF by blocking requests to internal network addresses
  if (isPrivateNetworkUrl(webhookUrl)) {
    log.warn(
      { notificationId: notification.id },
      "[NOTIFY] Slack webhook blocked: URL points to private/internal network",
    );
    return false;
  }

  const maskedUrl = maskUrlForLogging(webhookUrl);

  try {
    const payload = buildSlackPayload(notification);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS);

    try {
      const response = await fetchSafeExternalUrl(webhookUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      if (!response.ok) {
        const errorText = await response.text();
        log.error(
          {
            notificationId: notification.id,
            url: maskedUrl,
            status: response.status,
            error: errorText,
          },
          "[NOTIFY] Slack webhook request failed",
        );
        return false;
      }

      log.info(
        { notificationId: notification.id, title: notification.title },
        "[NOTIFY] Slack notification sent successfully",
      );
      return true;
    } finally {
      clearTimeout(timeoutId);
    }
  } catch (error) {
    const isTimeout = error instanceof Error && error.name === "AbortError";
    log.error(
      {
        notificationId: notification.id,
        url: maskedUrl,
        error: isTimeout ? "Request timed out" : String(error),
      },
      "[NOTIFY] Slack webhook request error",
    );
    return false;
  }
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
): Promise<boolean> {
  const log = getLogger();
  const webhookConfig = prefs.channelConfig?.webhook;
  const webhookUrl = webhookConfig?.url;

  if (!webhookUrl || !webhookConfig) {
    log.debug(
      { notificationId: notification.id },
      "[NOTIFY] Webhook channel: no URL configured",
    );
    return false;
  }

  // SECURITY: Prevent SSRF by blocking requests to internal network addresses
  if (isPrivateNetworkUrl(webhookUrl)) {
    log.warn(
      { notificationId: notification.id },
      "[NOTIFY] Webhook blocked: URL points to private/internal network",
    );
    return false;
  }

  const maskedUrl = maskUrlForLogging(webhookUrl);

  try {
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

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS);

    try {
      const response = await fetchSafeExternalUrl(webhookUrl, {
        method: "POST",
        headers,
        body: payloadJson,
        signal: controller.signal,
      });

      if (!response.ok) {
        const errorText = await response.text();
        log.error(
          {
            notificationId: notification.id,
            url: maskedUrl,
            status: response.status,
            error: errorText,
          },
          "[NOTIFY] Webhook request failed",
        );
        return false;
      }

      log.info(
        { notificationId: notification.id, url: maskedUrl },
        "[NOTIFY] Webhook notification sent successfully",
      );
      return true;
    } finally {
      clearTimeout(timeoutId);
    }
  } catch (error) {
    const isTimeout = error instanceof Error && error.name === "AbortError";
    log.error(
      {
        notificationId: notification.id,
        url: maskedUrl,
        error: isTimeout ? "Request timed out" : String(error),
      },
      "[NOTIFY] Webhook request error",
    );
    return false;
  }
}

/**
 * Deliver notification to specified channels.
 */
async function deliverToChannels(
  notification: Notification,
  channels: NotificationChannel[],
  prefs: NotificationPreferences,
): Promise<void> {
  const log = getLogger();
  const channelStatus: Record<NotificationChannel, "sent" | "failed"> =
    {} as Record<NotificationChannel, "sent" | "failed">;

  for (const channel of channels) {
    try {
      let success = false;

      switch (channel) {
        case "in_app":
          // In-app is already stored, mark as sent
          success = true;
          break;
        case "email":
          success = await sendEmailNotification(notification, prefs);
          break;
        case "slack":
          success = await sendSlackNotification(notification, prefs);
          break;
        case "webhook":
          success = await sendWebhookNotification(notification, prefs);
          break;
      }

      channelStatus[channel] = success ? "sent" : "failed";
    } catch (error) {
      log.error(
        { error, channel, notificationId: notification.id },
        "[NOTIFY] Channel delivery failed",
      );
      channelStatus[channel] = "failed";
    }
  }

  const allFailed = Object.values(channelStatus).every((s) => s === "failed");
  const updated = updateNotification(
    notification.recipientId,
    notification.id,
    (current) => {
      current.channelStatus = channelStatus;
      current.sentAt = new Date();
      // A reader may acknowledge the alert while an external channel is slow.
      // Delivery completion must not turn that acknowledgement back into unread.
      if (current.status !== "read" && current.status !== "actioned") {
        current.status = allFailed ? "failed" : "sent";
      }
    },
  );
  // A retained alert may have expired while delivery was in flight. Never
  // recreate it (or overwrite another worker's newer read/action receipt).
  if (updated) Object.assign(notification, updated);
}

// ============================================================================
// Core Service Functions
// ============================================================================

/**
 * Create and send a notification.
 */
export async function createNotification(
  request: CreateNotificationRequest,
): Promise<Notification> {
  const log = getLogger();
  const correlationId = getCorrelationId();

  // Get or create user preferences
  const prefs = getPreferences(request.recipientId);

  // Resolve which channels to use
  const channels = resolveChannels(request, prefs);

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
    status: channels.length > 0 ? "pending" : "sent",
    channels,
    createdAt: new Date(),
    correlationId,
  };

  // Add optional fields
  if (request.actions) notification.actions = request.actions;
  if (request.link) notification.link = request.link;
  if (request.metadata) notification.metadata = request.metadata;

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
          JSON.stringify(notification),
        );
      sqlite
        .query(
          `DELETE FROM gateway_notifications WHERE recipient_id = ? AND id IN (
         SELECT id FROM gateway_notifications WHERE recipient_id = ?
         ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?
       )`,
        )
        .run(
          request.recipientId,
          request.recipientId,
          MAX_NOTIFICATIONS_PER_USER,
        );
    })
    .immediate();

  publishNotificationEvent(notification);

  log.info(
    {
      type: "notification:created",
      notificationId: notification.id,
      recipientId: request.recipientId,
      category: request.category,
      priority: request.priority,
      channels,
      correlationId,
    },
    `[NOTIFY] Created notification: ${request.title}`,
  );

  // Deliver to channels (async, don't block)
  if (channels.length > 0) {
    deliverToChannels(notification, channels, prefs).catch((error) => {
      log.error(
        { error, notificationId: notification.id },
        "[NOTIFY] Delivery failed",
      );
    });
  }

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
  if (listRules({ enabled: true }).length > 0) {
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

  return notification;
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
  return row ? restoreNotification(row.payload) : undefined;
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
  sqlite.query("DELETE FROM gateway_notifications").run();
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
