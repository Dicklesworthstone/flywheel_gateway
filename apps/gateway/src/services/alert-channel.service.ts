/**
 * Alert Channel Service
 *
 * Manages external alert channels (webhook, Slack, Discord) with:
 * - Channel CRUD operations
 * - Routing rules engine
 * - Delivery tracking and health monitoring
 * - Throttling to prevent alert storms
 *
 * @see bd-3c0o3 Real-time Alert Channels bead
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { db, sqlite } from "../db/connection";
import {
  alertChannels as alertChannelsTable,
  alertDeliveries as alertDeliveriesTable,
  alertRoutingRules as alertRoutingRulesTable,
} from "../db/schema/alert-channels";
import { getLogger } from "../middleware/correlation";
import {
  type AlertPayload,
  type DeliveryResult,
  getAdapter,
  getSupportedChannelTypes,
} from "./alert-adapters";

// Re-export types needed by routes
export type { AlertPayload };

// ============================================================================
// Types
// ============================================================================

export interface AlertChannel {
  id: string;
  name: string;
  description?: string;
  type: "webhook" | "slack" | "discord";
  config: Record<string, unknown>;
  enabled: boolean;
  // Health tracking
  lastSuccessAt?: Date;
  lastErrorAt?: Date;
  lastError?: string;
  errorCount: number;
  successCount: number;
  // Rate limiting
  rateLimitPerMinute: number;
  currentMinuteCount: number;
  lastRateLimitResetAt?: Date;
  // Timestamps
  createdAt: Date;
  updatedAt: Date;
}

export interface AlertRoutingRule {
  id: string;
  name: string;
  description?: string;
  priority: number;
  condition: RoutingCondition;
  channelIds: string[];
  // Throttling
  throttleWindowSeconds: number;
  throttleMaxAlerts: number;
  currentThrottleCount: number;
  throttleWindowStart?: Date;
  // Aggregation
  aggregateEnabled: boolean;
  aggregateWindowSeconds: number;
  aggregateMaxAlerts: number;
  // Status
  enabled: boolean;
  matchCount: number;
  lastMatchAt?: Date;
  // Timestamps
  createdAt: Date;
  updatedAt: Date;
}

export interface RoutingCondition {
  alertTypes?: string[];
  categories?: string[];
  severities?: Array<"critical" | "error" | "warning" | "info" | "low">;
  minSeverity?: "critical" | "error" | "warning" | "info" | "low";
  metadataMatch?: Array<{
    field: string;
    operator: "eq" | "neq" | "contains" | "startsWith" | "matches";
    value: string;
  }>;
}

export interface CreateChannelRequest {
  name: string;
  description?: string;
  type: "webhook" | "slack" | "discord";
  config: Record<string, unknown>;
  enabled?: boolean;
  rateLimitPerMinute?: number;
}

export interface UpdateChannelRequest {
  name?: string;
  description?: string;
  config?: Record<string, unknown>;
  enabled?: boolean;
  rateLimitPerMinute?: number;
}

export interface CreateRuleRequest {
  name: string;
  description?: string;
  priority?: number;
  condition: RoutingCondition;
  channelIds: string[];
  throttleWindowSeconds?: number;
  throttleMaxAlerts?: number;
  aggregateEnabled?: boolean;
  aggregateWindowSeconds?: number;
  aggregateMaxAlerts?: number;
  enabled?: boolean;
}

export interface AlertDeliveryRecord {
  id: string;
  alertId: string;
  channelId: string;
  ruleId?: string;
  status: "pending" | "sent" | "failed" | "throttled";
  attempts: number;
  maxAttempts: number;
  nextRetryAt?: Date;
  lastError?: string;
  lastErrorCode?: string;
  createdAt: Date;
  sentAt?: Date;
  durationMs?: number;
  responseStatus?: number;
}

// ============================================================================
// Credential Encryption (AES-256-GCM at rest) & SQLite Storage
// ============================================================================

const ENCRYPTION_PREFIX = "enc:v1:";

function getEncryptionKey(): Buffer {
  const secret =
    process.env["ALERT_CHANNEL_ENCRYPTION_KEY"] ??
    process.env["FLYWHEEL_SECRET_KEY"] ??
    "flywheel-gateway-default-alert-channel-key";
  return createHash("sha256").update(secret).digest();
}

export function encryptChannelConfig(config: Record<string, unknown>): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", getEncryptionKey(), iv);
  const plaintext = JSON.stringify(config);
  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();
  return `${ENCRYPTION_PREFIX}${iv.toString("hex")}:${authTag.toString("hex")}:${encrypted.toString("hex")}`;
}

export function decryptChannelConfig(stored: string): Record<string, unknown> {
  if (!stored.startsWith(ENCRYPTION_PREFIX)) {
    return JSON.parse(stored) as Record<string, unknown>;
  }
  const rest = stored.slice(ENCRYPTION_PREFIX.length);
  const [ivHex, tagHex, dataHex] = rest.split(":");
  if (!ivHex || !tagHex || !dataHex) {
    throw new Error("Invalid encrypted channel config format");
  }
  const decipher = createDecipheriv(
    "aes-256-gcm",
    getEncryptionKey(),
    Buffer.from(ivHex, "hex"),
  );
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataHex, "hex")),
    decipher.final(),
  ]);
  return JSON.parse(decrypted.toString("utf8")) as Record<string, unknown>;
}

const channels = new Map<string, AlertChannel>();
const rules = new Map<string, AlertRoutingRule>();

let tablesEnsured = false;

function ensureAlertChannelTables(): void {
  if (tablesEnsured) return;
  sqlite
    .transaction(() => {
      sqlite.exec(`
      CREATE TABLE IF NOT EXISTS alert_channels (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        type TEXT NOT NULL,
        config TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_success_at INTEGER,
        last_error_at INTEGER,
        last_error TEXT,
        error_count INTEGER NOT NULL DEFAULT 0,
        success_count INTEGER NOT NULL DEFAULT 0,
        rate_limit_per_minute INTEGER DEFAULT 60,
        last_rate_limit_reset_at INTEGER,
        current_minute_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS alert_channels_name_idx ON alert_channels (name);
      CREATE TABLE IF NOT EXISTS alert_routing_rules (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        priority INTEGER NOT NULL DEFAULT 100,
        condition TEXT NOT NULL,
        channel_ids TEXT NOT NULL,
        throttle_window_seconds INTEGER DEFAULT 60,
        throttle_max_alerts INTEGER DEFAULT 10,
        current_throttle_count INTEGER NOT NULL DEFAULT 0,
        throttle_window_start INTEGER,
        aggregate_enabled INTEGER NOT NULL DEFAULT 0,
        aggregate_window_seconds INTEGER DEFAULT 60,
        aggregate_max_alerts INTEGER DEFAULT 5,
        enabled INTEGER NOT NULL DEFAULT 1,
        match_count INTEGER NOT NULL DEFAULT 0,
        last_match_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS alert_routing_rules_name_idx ON alert_routing_rules (name);
      CREATE TABLE IF NOT EXISTS alert_deliveries (
        id TEXT PRIMARY KEY NOT NULL,
        alert_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        rule_id TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        next_retry_at INTEGER,
        last_error TEXT,
        last_error_code TEXT,
        created_at INTEGER NOT NULL,
        sent_at INTEGER,
        duration_ms INTEGER,
        response_status INTEGER,
        response_body TEXT,
        payload TEXT,
        available_at INTEGER NOT NULL DEFAULT 0,
        lease_token TEXT,
        lease_expires_at INTEGER
      );
    `);
      const columns = new Set(
        sqlite
          .query<{ name: string }, []>("PRAGMA table_info(alert_deliveries)")
          .all()
          .map((column) => column.name),
      );
      if (!columns.has("payload"))
        sqlite.exec("ALTER TABLE alert_deliveries ADD COLUMN payload TEXT");
      if (!columns.has("available_at"))
        sqlite.exec(
          "ALTER TABLE alert_deliveries ADD COLUMN available_at INTEGER NOT NULL DEFAULT 0",
        );
      if (!columns.has("lease_token"))
        sqlite.exec("ALTER TABLE alert_deliveries ADD COLUMN lease_token TEXT");
      if (!columns.has("lease_expires_at"))
        sqlite.exec(
          "ALTER TABLE alert_deliveries ADD COLUMN lease_expires_at INTEGER",
        );
      sqlite.exec(
        "CREATE INDEX IF NOT EXISTS alert_deliveries_work_idx ON alert_deliveries (status, available_at, lease_expires_at)",
      );
    })
    .immediate();
  tablesEnsured = true;
}

function hydrateFromDbIfNeeded(): void {
  ensureAlertChannelTables();
  {
    const dbChannels = db.select().from(alertChannelsTable).all();
    channels.clear();
    for (const row of dbChannels) {
      const channel: AlertChannel = {
        id: row.id,
        name: row.name,
        ...(row.description !== null && { description: row.description }),
        type: row.type as AlertChannel["type"],
        config: decryptChannelConfig(row.config),
        enabled: row.enabled,
        ...(row.lastSuccessAt !== null && { lastSuccessAt: row.lastSuccessAt }),
        ...(row.lastErrorAt !== null && { lastErrorAt: row.lastErrorAt }),
        ...(row.lastError !== null && { lastError: row.lastError }),
        errorCount: row.errorCount,
        successCount: row.successCount,
        rateLimitPerMinute: row.rateLimitPerMinute ?? 60,
        currentMinuteCount: row.currentMinuteCount,
        ...(row.lastRateLimitResetAt !== null && {
          lastRateLimitResetAt: row.lastRateLimitResetAt,
        }),
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      };
      channels.set(channel.id, channel);
    }

    const dbRules = db.select().from(alertRoutingRulesTable).all();
    rules.clear();
    for (const row of dbRules) {
      const rule: AlertRoutingRule = {
        id: row.id,
        name: row.name,
        ...(row.description !== null && { description: row.description }),
        priority: row.priority,
        condition: JSON.parse(row.condition) as RoutingCondition,
        channelIds: JSON.parse(row.channelIds) as string[],
        throttleWindowSeconds: row.throttleWindowSeconds ?? 60,
        throttleMaxAlerts: row.throttleMaxAlerts ?? 10,
        currentThrottleCount: row.currentThrottleCount,
        ...(row.throttleWindowStart !== null && {
          throttleWindowStart: row.throttleWindowStart,
        }),
        aggregateEnabled: row.aggregateEnabled,
        aggregateWindowSeconds: row.aggregateWindowSeconds ?? 60,
        aggregateMaxAlerts: row.aggregateMaxAlerts ?? 5,
        enabled: row.enabled,
        matchCount: row.matchCount,
        ...(row.lastMatchAt !== null && { lastMatchAt: row.lastMatchAt }),
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      };
      rules.set(rule.id, rule);
    }
  }
}

function persistChannel(channel: AlertChannel): void {
  ensureAlertChannelTables();
  db.insert(alertChannelsTable)
    .values({
      id: channel.id,
      name: channel.name,
      description: channel.description ?? null,
      type: channel.type,
      config: encryptChannelConfig(channel.config),
      enabled: channel.enabled,
      lastSuccessAt: channel.lastSuccessAt ?? null,
      lastErrorAt: channel.lastErrorAt ?? null,
      lastError: channel.lastError ?? null,
      errorCount: channel.errorCount,
      successCount: channel.successCount,
      rateLimitPerMinute: channel.rateLimitPerMinute,
      lastRateLimitResetAt: channel.lastRateLimitResetAt ?? null,
      currentMinuteCount: channel.currentMinuteCount,
      createdAt: channel.createdAt,
      updatedAt: channel.updatedAt,
    })
    .onConflictDoUpdate({
      target: alertChannelsTable.id,
      set: {
        name: channel.name,
        description: channel.description ?? null,
        config: encryptChannelConfig(channel.config),
        enabled: channel.enabled,
        rateLimitPerMinute: channel.rateLimitPerMinute,
        updatedAt: channel.updatedAt,
      },
    })
    .run();
}

function persistRule(rule: AlertRoutingRule): void {
  ensureAlertChannelTables();
  db.insert(alertRoutingRulesTable)
    .values({
      id: rule.id,
      name: rule.name,
      description: rule.description ?? null,
      priority: rule.priority,
      condition: JSON.stringify(rule.condition),
      channelIds: JSON.stringify(rule.channelIds),
      throttleWindowSeconds: rule.throttleWindowSeconds,
      throttleMaxAlerts: rule.throttleMaxAlerts,
      currentThrottleCount: rule.currentThrottleCount,
      throttleWindowStart: rule.throttleWindowStart ?? null,
      aggregateEnabled: rule.aggregateEnabled,
      aggregateWindowSeconds: rule.aggregateWindowSeconds,
      aggregateMaxAlerts: rule.aggregateMaxAlerts,
      enabled: rule.enabled,
      matchCount: rule.matchCount,
      lastMatchAt: rule.lastMatchAt ?? null,
      createdAt: rule.createdAt,
      updatedAt: rule.updatedAt,
    })
    .onConflictDoUpdate({
      target: alertRoutingRulesTable.id,
      set: {
        name: rule.name,
        description: rule.description ?? null,
        priority: rule.priority,
        condition: JSON.stringify(rule.condition),
        channelIds: JSON.stringify(rule.channelIds),
        throttleWindowSeconds: rule.throttleWindowSeconds,
        throttleMaxAlerts: rule.throttleMaxAlerts,
        aggregateEnabled: rule.aggregateEnabled,
        aggregateWindowSeconds: rule.aggregateWindowSeconds,
        aggregateMaxAlerts: rule.aggregateMaxAlerts,
        enabled: rule.enabled,
        updatedAt: rule.updatedAt,
      },
    })
    .run();
}

function persistDelivery(
  record: AlertDeliveryRecord,
  alert: AlertPayload,
): void {
  ensureAlertChannelTables();
  db.insert(alertDeliveriesTable)
    .values({
      id: record.id,
      alertId: record.alertId,
      channelId: record.channelId,
      ruleId: record.ruleId ?? null,
      status: record.status,
      attempts: record.attempts,
      maxAttempts: record.maxAttempts,
      nextRetryAt: record.nextRetryAt ?? null,
      payload: JSON.stringify(alert),
      availableAt: Date.now(),
      lastError: record.lastError ?? null,
      lastErrorCode: record.lastErrorCode ?? null,
      createdAt: record.createdAt,
      sentAt: record.sentAt ?? null,
      durationMs: record.durationMs ?? null,
      responseStatus: record.responseStatus ?? null,
      responseBody: null,
    })
    .run();
}

// Severity order for comparison
const SEVERITY_ORDER: Record<string, number> = {
  low: 0,
  info: 1,
  warning: 2,
  error: 3,
  critical: 4,
};

// ============================================================================
// Helper Functions
// ============================================================================

function generateId(prefix: string): string {
  const randomBytes = new Uint8Array(6);
  crypto.getRandomValues(randomBytes);
  const random = Array.from(randomBytes)
    .map((b) => b.toString(36).padStart(2, "0"))
    .join("")
    .slice(0, 8);
  return `${prefix}_${Date.now()}_${random}`;
}

function matchesCondition(
  alert: AlertPayload,
  condition: RoutingCondition,
): boolean {
  // Check alert types
  if (
    condition.alertTypes?.length &&
    !condition.alertTypes.includes(alert.type)
  ) {
    return false;
  }

  // Check categories
  if (condition.categories?.length) {
    if (!alert.category || !condition.categories.includes(alert.category)) {
      return false;
    }
  }

  // Check specific severities
  if (
    condition.severities?.length &&
    !condition.severities.includes(alert.severity)
  ) {
    return false;
  }

  // Check minimum severity
  if (condition.minSeverity) {
    const alertLevel = SEVERITY_ORDER[alert.severity] ?? 0;
    const minLevel = SEVERITY_ORDER[condition.minSeverity] ?? 0;
    if (alertLevel < minLevel) {
      return false;
    }
  }

  // Check metadata matches
  if (condition.metadataMatch?.length && alert.metadata) {
    for (const match of condition.metadataMatch) {
      const value = alert.metadata[match.field];
      if (value === undefined) return false;

      const strValue = String(value);
      switch (match.operator) {
        case "eq":
          if (strValue !== match.value) return false;
          break;
        case "neq":
          if (strValue === match.value) return false;
          break;
        case "contains":
          if (!strValue.includes(match.value)) return false;
          break;
        case "startsWith":
          if (!strValue.startsWith(match.value)) return false;
          break;
        case "matches":
          try {
            if (!new RegExp(match.value).test(strValue)) return false;
          } catch {
            return false;
          }
          break;
      }
    }
  }

  return true;
}

function isThrottled(rule: AlertRoutingRule): boolean {
  if (!rule.throttleMaxAlerts || rule.throttleMaxAlerts <= 0) return false;

  const now = new Date();
  const windowStart = rule.throttleWindowStart;
  const windowMs = (rule.throttleWindowSeconds || 60) * 1000;

  // Reset window if expired
  if (!windowStart || now.getTime() - windowStart.getTime() > windowMs) {
    rule.throttleWindowStart = now;
    rule.currentThrottleCount = 0;
    return false;
  }

  return rule.currentThrottleCount >= rule.throttleMaxAlerts;
}

function isRateLimited(channel: AlertChannel): boolean {
  if (!channel.rateLimitPerMinute || channel.rateLimitPerMinute <= 0)
    return false;

  const now = new Date();
  const resetTime = channel.lastRateLimitResetAt;

  // Reset counter if more than a minute has passed
  if (!resetTime || now.getTime() - resetTime.getTime() > 60_000) {
    channel.lastRateLimitResetAt = now;
    channel.currentMinuteCount = 0;
    return false;
  }

  return channel.currentMinuteCount >= channel.rateLimitPerMinute;
}

// ============================================================================
// Channel Management
// ============================================================================

export function createChannel(request: CreateChannelRequest): AlertChannel {
  hydrateFromDbIfNeeded();
  const log = getLogger();

  // Validate channel type
  if (!getSupportedChannelTypes().includes(request.type)) {
    throw new Error(`Unsupported channel type: ${request.type}`);
  }

  // Validate config
  const adapter = getAdapter(request.type);
  if (!adapter?.validateConfig(request.config)) {
    throw new Error(`Invalid configuration for channel type: ${request.type}`);
  }

  // Check for duplicate name
  for (const channel of channels.values()) {
    if (channel.name === request.name) {
      throw new Error(`Channel with name "${request.name}" already exists`);
    }
  }

  const now = new Date();
  const channel: AlertChannel = {
    id: generateId("ch"),
    name: request.name,
    ...(request.description !== undefined && {
      description: request.description,
    }),
    type: request.type,
    config: request.config,
    enabled: request.enabled ?? true,
    errorCount: 0,
    successCount: 0,
    rateLimitPerMinute: request.rateLimitPerMinute ?? 60,
    currentMinuteCount: 0,
    createdAt: now,
    updatedAt: now,
  };

  channels.set(channel.id, channel);
  persistChannel(channel);

  log.info(
    { channelId: channel.id, name: channel.name, type: channel.type },
    "[ALERT_CHANNEL] Channel created",
  );

  return channel;
}

export function getChannel(id: string): AlertChannel | undefined {
  hydrateFromDbIfNeeded();
  return channels.get(id);
}

export function listChannels(filter?: {
  type?: string;
  enabled?: boolean;
}): AlertChannel[] {
  hydrateFromDbIfNeeded();
  let result = Array.from(channels.values());

  if (filter?.type) {
    result = result.filter((c) => c.type === filter.type);
  }
  if (filter?.enabled !== undefined) {
    result = result.filter((c) => c.enabled === filter.enabled);
  }

  return result.sort((a, b) => a.name.localeCompare(b.name));
}

export function updateChannel(
  id: string,
  update: UpdateChannelRequest,
): AlertChannel | undefined {
  ensureAlertChannelTables();
  return sqlite
    .transaction(() => {
      hydrateFromDbIfNeeded();
      const channel = channels.get(id);
      if (!channel) return undefined;

      const log = getLogger();

      if (update.name !== undefined) {
        // Check for duplicate name
        for (const c of channels.values()) {
          if (c.id !== id && c.name === update.name) {
            throw new Error(
              `Channel with name "${update.name}" already exists`,
            );
          }
        }
        channel.name = update.name;
      }

      if (update.description !== undefined) {
        channel.description = update.description;
      }

      if (update.config !== undefined) {
        const adapter = getAdapter(channel.type);
        if (!adapter?.validateConfig(update.config)) {
          throw new Error(
            `Invalid configuration for channel type: ${channel.type}`,
          );
        }
        channel.config = update.config;
      }

      if (update.enabled !== undefined) {
        channel.enabled = update.enabled;
      }

      if (update.rateLimitPerMinute !== undefined) {
        channel.rateLimitPerMinute = update.rateLimitPerMinute;
      }

      channel.updatedAt = new Date();
      persistChannel(channel);

      log.info({ channelId: id, update }, "[ALERT_CHANNEL] Channel updated");

      return channel;
    })
    .immediate();
}

export function deleteChannel(id: string): boolean {
  hydrateFromDbIfNeeded();
  const log = getLogger();
  const deleted = channels.delete(id);

  if (deleted) {
    try {
      db.delete(alertChannelsTable).where(eq(alertChannelsTable.id, id)).run();
    } catch {
      // Non-fatal
    }
    log.info({ channelId: id }, "[ALERT_CHANNEL] Channel deleted");
  }

  return deleted;
}

export async function testChannel(id: string): Promise<DeliveryResult> {
  hydrateFromDbIfNeeded();
  const channel = channels.get(id);
  if (!channel) {
    return {
      success: false,
      error: "Channel not found",
      errorCode: "NOT_FOUND",
      durationMs: 0,
    };
  }

  const adapter = getAdapter(channel.type);
  if (!adapter) {
    return {
      success: false,
      error: `No adapter found for channel type: ${channel.type}`,
      errorCode: "NO_ADAPTER",
      durationMs: 0,
    };
  }

  return adapter.testConnection(
    channel.config as Parameters<typeof adapter.testConnection>[0],
  );
}

// ============================================================================
// Routing Rules Management
// ============================================================================

export function createRule(request: CreateRuleRequest): AlertRoutingRule {
  hydrateFromDbIfNeeded();
  const log = getLogger();

  // Validate channel IDs
  for (const channelId of request.channelIds) {
    if (!channels.has(channelId)) {
      throw new Error(`Channel not found: ${channelId}`);
    }
  }

  // Check for duplicate name
  for (const rule of rules.values()) {
    if (rule.name === request.name) {
      throw new Error(`Rule with name "${request.name}" already exists`);
    }
  }

  const now = new Date();
  const rule: AlertRoutingRule = {
    id: generateId("rule"),
    name: request.name,
    ...(request.description !== undefined && {
      description: request.description,
    }),
    priority: request.priority ?? 100,
    condition: request.condition,
    channelIds: request.channelIds,
    throttleWindowSeconds: request.throttleWindowSeconds ?? 60,
    throttleMaxAlerts: request.throttleMaxAlerts ?? 10,
    currentThrottleCount: 0,
    aggregateEnabled: request.aggregateEnabled ?? false,
    aggregateWindowSeconds: request.aggregateWindowSeconds ?? 60,
    aggregateMaxAlerts: request.aggregateMaxAlerts ?? 5,
    enabled: request.enabled ?? true,
    matchCount: 0,
    createdAt: now,
    updatedAt: now,
  };

  rules.set(rule.id, rule);
  persistRule(rule);

  log.info(
    { ruleId: rule.id, name: rule.name },
    "[ALERT_CHANNEL] Routing rule created",
  );

  return rule;
}

export function getRule(id: string): AlertRoutingRule | undefined {
  hydrateFromDbIfNeeded();
  return rules.get(id);
}

export function listRules(filter?: { enabled?: boolean }): AlertRoutingRule[] {
  hydrateFromDbIfNeeded();
  let result = Array.from(rules.values());

  if (filter?.enabled !== undefined) {
    result = result.filter((r) => r.enabled === filter.enabled);
  }

  return result.sort((a, b) => a.priority - b.priority);
}

export function updateRule(
  id: string,
  update: Partial<Omit<CreateRuleRequest, "channelIds">> & {
    channelIds?: string[];
  },
): AlertRoutingRule | undefined {
  ensureAlertChannelTables();
  return sqlite
    .transaction(() => {
      hydrateFromDbIfNeeded();
      const rule = rules.get(id);
      if (!rule) return undefined;

      const log = getLogger();

      if (update.name !== undefined) {
        for (const r of rules.values()) {
          if (r.id !== id && r.name === update.name) {
            throw new Error(`Rule with name "${update.name}" already exists`);
          }
        }
        rule.name = update.name;
      }

      if (update.description !== undefined)
        rule.description = update.description;
      if (update.priority !== undefined) rule.priority = update.priority;
      if (update.condition !== undefined) rule.condition = update.condition;
      if (update.channelIds !== undefined) {
        for (const channelId of update.channelIds) {
          if (!channels.has(channelId)) {
            throw new Error(`Channel not found: ${channelId}`);
          }
        }
        rule.channelIds = update.channelIds;
      }
      if (update.throttleWindowSeconds !== undefined)
        rule.throttleWindowSeconds = update.throttleWindowSeconds;
      if (update.throttleMaxAlerts !== undefined)
        rule.throttleMaxAlerts = update.throttleMaxAlerts;
      if (update.aggregateEnabled !== undefined)
        rule.aggregateEnabled = update.aggregateEnabled;
      if (update.aggregateWindowSeconds !== undefined)
        rule.aggregateWindowSeconds = update.aggregateWindowSeconds;
      if (update.aggregateMaxAlerts !== undefined)
        rule.aggregateMaxAlerts = update.aggregateMaxAlerts;
      if (update.enabled !== undefined) rule.enabled = update.enabled;

      rule.updatedAt = new Date();
      persistRule(rule);

      log.info({ ruleId: id }, "[ALERT_CHANNEL] Routing rule updated");

      return rule;
    })
    .immediate();
}

export function deleteRule(id: string): boolean {
  hydrateFromDbIfNeeded();
  const log = getLogger();
  const deleted = rules.delete(id);

  if (deleted) {
    try {
      db.delete(alertRoutingRulesTable)
        .where(eq(alertRoutingRulesTable.id, id))
        .run();
    } catch {
      // Non-fatal
    }
    log.info({ ruleId: id }, "[ALERT_CHANNEL] Routing rule deleted");
  }

  return deleted;
}

// ============================================================================
// Alert Routing and Delivery
// ============================================================================

/**
 * Route an alert to matching channels based on configured rules.
 *
 * Returns the list of delivery records created.
 */
export async function routeAlert(
  alert: AlertPayload,
): Promise<AlertDeliveryRecord[]> {
  ensureAlertChannelTables();
  const records = sqlite
    .transaction(() =>
      enqueueAlert({
        ...alert,
        timestamp: alert.timestamp ?? new Date().toISOString(),
      }),
    )
    .immediate();
  await Promise.all(records.map((record) => waitForAlertDelivery(record.id)));
  return records.flatMap((record) => {
    const current = readDelivery(record.id);
    return current ? [deliveryReceipt(current)] : [];
  });
}

/** Commit every selected destination before beginning any transport. */
function enqueueAlert(alert: AlertPayload): AlertDeliveryRecord[] {
  hydrateFromDbIfNeeded();
  const log = getLogger();
  const records: AlertDeliveryRecord[] = [];

  // Get all enabled rules, sorted by priority
  const enabledRules = listRules({ enabled: true });

  // Find all matching rules
  const matchedRules: AlertRoutingRule[] = [];
  for (const rule of enabledRules) {
    if (matchesCondition(alert, rule.condition)) {
      matchedRules.push(rule);
    }
  }

  if (matchedRules.length === 0) {
    log.debug(
      { alertId: alert.id, type: alert.type },
      "[ALERT_CHANNEL] No matching routing rules",
    );
    return records;
  }

  // Collect all unique channel IDs from matched rules
  const channelIdsToDeliver = new Set<string>();
  const rulesByChannel = new Map<string, AlertRoutingRule>();

  for (const rule of matchedRules) {
    // Check throttling
    if (isThrottled(rule)) {
      log.debug(
        { alertId: alert.id, ruleId: rule.id },
        "[ALERT_CHANNEL] Rule throttled, skipping",
      );
      continue;
    }

    // Update rule stats
    rule.matchCount++;
    rule.lastMatchAt = new Date();
    rule.currentThrottleCount++;
    sqlite
      .query(`UPDATE alert_routing_rules SET match_count = match_count + 1,
      last_match_at = ?, current_throttle_count = ?, throttle_window_start = ? WHERE id = ?`)
      .run(
        Math.floor(rule.lastMatchAt.getTime() / 1000),
        rule.currentThrottleCount,
        rule.throttleWindowStart
          ? Math.floor(rule.throttleWindowStart.getTime() / 1000)
          : null,
        rule.id,
      );

    for (const channelId of rule.channelIds) {
      channelIdsToDeliver.add(channelId);
      if (!rulesByChannel.has(channelId)) {
        rulesByChannel.set(channelId, rule);
      }
    }
  }

  for (const channelId of channelIdsToDeliver) {
    const channel = channels.get(channelId);
    if (!channel || !channel.enabled) {
      log.debug(
        { channelId },
        "[ALERT_CHANNEL] Channel disabled or not found, skipping",
      );
      continue;
    }

    // Check rate limiting
    if (isRateLimited(channel)) {
      log.debug(
        { alertId: alert.id, channelId },
        "[ALERT_CHANNEL] Channel rate limited, throttling",
      );

      const ruleId = rulesByChannel.get(channelId)?.id;
      const record: AlertDeliveryRecord = {
        id: generateId("del"),
        alertId: alert.id,
        channelId,
        ...(ruleId !== undefined && { ruleId }),
        status: "throttled",
        attempts: 0,
        maxAttempts: 3,
        createdAt: new Date(),
      };
      persistDelivery(record, alert);
      records.push(record);
      continue;
    }

    // Create delivery record
    const ruleId = rulesByChannel.get(channelId)?.id;
    const record: AlertDeliveryRecord = {
      id: generateId("del"),
      alertId: alert.id,
      channelId,
      ...(ruleId !== undefined && { ruleId }),
      status: "pending",
      attempts: 0,
      maxAttempts: 3,
      createdAt: new Date(),
    };
    persistDelivery(record, alert);
    records.push(record);
    // Reserve quota atomically with enqueueing, including while transport waits.
    channel.currentMinuteCount++;
    sqlite
      .query(`UPDATE alert_channels SET current_minute_count = ?,
      last_rate_limit_reset_at = ? WHERE id = ?`)
      .run(
        channel.currentMinuteCount,
        channel.lastRateLimitResetAt
          ? Math.floor(channel.lastRateLimitResetAt.getTime() / 1000)
          : null,
        channel.id,
      );
  }

  log.info(
    {
      alertId: alert.id,
      matchedRules: matchedRules.length,
      deliveries: records.length,
    },
    "[ALERT_CHANNEL] Alert routed",
  );

  return records;
}

const isTestEnv =
  process.env["BUN_TEST"] === "1" || process.env["NODE_ENV"] === "test";

type DeliveryRow = typeof alertDeliveriesTable.$inferSelect;
interface ClaimedDelivery {
  row: DeliveryRow;
  token: string;
  exhausted: boolean;
}

const DELIVERY_LEASE_MS = 30_000;
const DELIVERY_CONCURRENCY = 4;
const activeDeliveryAttempts = new Map<
  string,
  {
    controller: AbortController;
    promise: Promise<void>;
  }
>();
let deliveryStopping = false;
let deliveryTimer: ReturnType<typeof setInterval> | undefined;
let deliveryPass: Promise<void> | undefined;

function readDelivery(id: string): DeliveryRow | undefined {
  return db
    .select()
    .from(alertDeliveriesTable)
    .where(eq(alertDeliveriesTable.id, id))
    .get();
}

/** Never expose stored payloads or ownership tokens through the history API. */
function deliveryReceipt(row: DeliveryRow): AlertDeliveryRecord {
  return {
    id: row.id,
    alertId: row.alertId,
    channelId: row.channelId,
    ...(row.ruleId !== null && { ruleId: row.ruleId }),
    status: row.status as AlertDeliveryRecord["status"],
    attempts: row.attempts,
    maxAttempts: row.maxAttempts,
    ...(row.nextRetryAt !== null && { nextRetryAt: row.nextRetryAt }),
    ...(row.lastError !== null && { lastError: row.lastError }),
    ...(row.lastErrorCode !== null && { lastErrorCode: row.lastErrorCode }),
    createdAt: row.createdAt,
    ...(row.sentAt !== null && { sentAt: row.sentAt }),
    ...(row.durationMs !== null && { durationMs: row.durationMs }),
    ...(row.responseStatus !== null && { responseStatus: row.responseStatus }),
  };
}

function claimDelivery(id: string, now: number): ClaimedDelivery | undefined {
  return sqlite
    .transaction(() => {
      // A pass may span several transport deadlines. Lease time always starts
      // at the actual claim, never at the beginning of the worker batch.
      const claimedAt = Date.now();
      const row = readDelivery(id);
      if (
        !row ||
        row.status !== "pending" ||
        row.availableAt > now ||
        (row.leaseExpiresAt !== null && row.leaseExpiresAt > claimedAt)
      )
        return;
      const token = crypto.randomUUID();
      const exhausted = row.attempts >= row.maxAttempts;
      sqlite
        .query(`UPDATE alert_deliveries SET attempts = attempts + ?,
      lease_token = ?, lease_expires_at = ? WHERE id = ?`)
        .run(exhausted ? 0 : 1, token, claimedAt + DELIVERY_LEASE_MS, id);
      return { row: readDelivery(id)!, token, exhausted };
    })
    .immediate();
}

function finishDelivery(
  claim: ClaimedDelivery,
  result: DeliveryResult,
  retryable = true,
): void {
  const now = Date.now();
  const status = result.success
    ? "sent"
    : retryable && claim.row.attempts < claim.row.maxAttempts
      ? "pending"
      : "failed";
  const availableAt =
    now + (isTestEnv ? 5 : 200) * 2 ** Math.max(0, claim.row.attempts - 1);
  const error = result.success
    ? null
    : (result.error ?? "Delivery failed").slice(0, 500);
  sqlite
    .transaction(() => {
      const changed = sqlite
        .query(`UPDATE alert_deliveries SET status = ?,
      available_at = ?, next_retry_at = ?, lease_token = NULL, lease_expires_at = NULL,
      last_error = ?, last_error_code = ?, sent_at = ?, duration_ms = ?, response_status = ?
      WHERE id = ? AND status = 'pending' AND lease_token = ?`)
        .run(
          status,
          availableAt,
          status === "pending" ? Math.floor(availableAt / 1000) : null,
          error,
          result.success
            ? null
            : (result.errorCode ?? "DELIVERY_FAILED").slice(0, 100),
          result.success ? Math.floor(now / 1000) : null,
          result.durationMs,
          result.responseStatus ?? null,
          claim.row.id,
          claim.token,
        );
      if (changed.changes !== 1) return;
      if (status === "sent") {
        sqlite
          .query(`UPDATE alert_channels SET success_count = success_count + 1,
        last_success_at = ? WHERE id = ?`)
          .run(Math.floor(now / 1000), claim.row.channelId);
      } else if (status === "failed") {
        sqlite
          .query(`UPDATE alert_channels SET error_count = error_count + 1,
        last_error_at = ?, last_error = ? WHERE id = ?`)
          .run(Math.floor(now / 1000), error, claim.row.channelId);
      }
    })
    .immediate();
}

function restoreAlert(row: DeliveryRow): AlertPayload | undefined {
  if (!row.payload) return;
  try {
    const value: unknown = JSON.parse(row.payload);
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const alert = value as Record<string, unknown>;
    if (
      alert["id"] !== row.alertId ||
      ["type", "title", "body"].some((key) => typeof alert[key] !== "string") ||
      !["critical", "error", "warning", "info", "low"].includes(
        String(alert["severity"]),
      )
    )
      return;
    return value as AlertPayload;
  } catch {
    return;
  }
}

async function sendClaimedDelivery(
  claim: ClaimedDelivery,
  controller: AbortController,
): Promise<void> {
  const heartbeat = setInterval(() => {
    try {
      const renewed = sqlite
        .query(`UPDATE alert_deliveries SET lease_expires_at = ?
        WHERE id = ? AND status = 'pending' AND lease_token = ?`)
        .run(Date.now() + DELIVERY_LEASE_MS, claim.row.id, claim.token);
      if (renewed.changes !== 1) controller.abort();
    } catch (error) {
      controller.abort();
      getLogger().error(
        { deliveryId: claim.row.id, error: String(error) },
        "[ALERT_CHANNEL] Delivery lease renewal failed",
      );
    }
  }, 5_000);
  heartbeat.unref();
  const failed = (error: string, errorCode: string): DeliveryResult => ({
    success: false,
    error,
    errorCode,
    durationMs: 0,
  });
  try {
    if (claim.exhausted) {
      finishDelivery(
        claim,
        failed(
          "The previous owner stopped before confirming its final delivery attempt",
          "DELIVERY_UNCONFIRMED",
        ),
        false,
      );
      return;
    }
    const alert = restoreAlert(claim.row);
    if (!alert) {
      finishDelivery(
        claim,
        failed(
          "The stored alert payload is missing or invalid; delivery requires review",
          "PAYLOAD_UNAVAILABLE",
        ),
        false,
      );
      return;
    }
    const channel = db
      .select()
      .from(alertChannelsTable)
      .where(eq(alertChannelsTable.id, claim.row.channelId))
      .get();
    if (!channel?.enabled) {
      finishDelivery(
        claim,
        failed(
          "The destination channel is disabled or no longer exists",
          "CHANNEL_UNAVAILABLE",
        ),
        false,
      );
      return;
    }
    const adapter = getAdapter(channel.type);
    if (!adapter) {
      finishDelivery(
        claim,
        failed("No adapter is available for this channel", "NO_ADAPTER"),
        false,
      );
      return;
    }
    let config: Record<string, unknown>;
    try {
      config = decryptChannelConfig(channel.config);
      if (!adapter.validateConfig(config))
        throw new Error("Invalid channel configuration");
    } catch {
      finishDelivery(
        claim,
        failed(
          "The destination configuration cannot be read or validated",
          "INVALID_CONFIG",
        ),
        false,
      );
      return;
    }
    if (controller.signal.aborted) {
      finishDelivery(
        claim,
        failed("Delivery stopped before transport began", "SHUTDOWN"),
      );
      return;
    }
    let result: DeliveryResult;
    try {
      result = await adapter.send(alert, config, { signal: controller.signal });
    } catch (error) {
      result = failed(
        String(error),
        controller.signal.aborted ? "SHUTDOWN" : "EXCEPTION",
      );
    }
    const permanent =
      ["SSRF_BLOCKED", "MISSING_CONFIG"].includes(result.errorCode ?? "") ||
      (result.responseStatus !== undefined &&
        result.responseStatus >= 400 &&
        result.responseStatus < 500 &&
        ![408, 429].includes(result.responseStatus));
    finishDelivery(claim, result, !permanent);
  } finally {
    // Ownership is retained until the real adapter settles, including on abort.
    clearInterval(heartbeat);
  }
}

async function executeDelivery(id: string, now = Date.now()): Promise<boolean> {
  if (
    deliveryStopping ||
    activeDeliveryAttempts.has(id) ||
    activeDeliveryAttempts.size >= DELIVERY_CONCURRENCY
  )
    return false;
  const claim = claimDelivery(id, now);
  if (!claim) return false;
  const controller = new AbortController();
  const promise = Promise.resolve().then(() =>
    sendClaimedDelivery(claim, controller),
  );
  activeDeliveryAttempts.set(id, { controller, promise });
  try {
    await promise;
    return true;
  } finally {
    activeDeliveryAttempts.delete(id);
  }
}

async function waitForAlertDelivery(id: string): Promise<void> {
  // Callers such as runbook recovery require a final receipt, including retries
  // queued behind other deliveries. Queue wait is not a delivery failure.
  while (!deliveryStopping) {
    const row = readDelivery(id);
    if (!row || row.status !== "pending") return;
    const active = activeDeliveryAttempts.get(id);
    if (active) await active.promise;
    else if (!(await executeDelivery(id))) {
      await Bun.sleep(
        Math.max(5, Math.min(200, row.availableAt - Date.now() || 25)),
      );
    }
  }
}

/** Process due work without repeating routing rules or consuming another quota. */
export async function processAlertDeliveryWork(
  options: { now?: number; limit?: number } = {},
): Promise<number> {
  ensureAlertChannelTables();
  if (deliveryStopping) return 0;
  const now = options.now ?? Date.now();
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 20)));
  const ids = sqlite
    .query<
      { id: string },
      [number, number, number]
    >(`SELECT id FROM alert_deliveries
    WHERE status = 'pending' AND available_at <= ? AND (lease_expires_at IS NULL OR lease_expires_at <= ?)
    ORDER BY available_at, created_at, id LIMIT ?`)
    .all(now, now, limit);
  let cursor = 0;
  let processed = 0;
  await Promise.all(
    Array.from(
      { length: Math.min(DELIVERY_CONCURRENCY, ids.length) },
      async () => {
        while (cursor < ids.length && !deliveryStopping) {
          const id = ids[cursor++]!.id;
          if (await executeDelivery(id, now)) processed++;
        }
      },
    ),
  );
  return processed;
}

function wakeAlertDeliveryWorker(): void {
  if (deliveryStopping || deliveryPass) return;
  deliveryPass = processAlertDeliveryWork()
    .then(() => undefined)
    .catch((error: unknown) => {
      getLogger().error(
        { error: String(error) },
        "[ALERT_CHANNEL] Delivery worker failed",
      );
    })
    .finally(() => {
      deliveryPass = undefined;
    });
}

export function startAlertDeliveryWorker(): void {
  if (deliveryTimer) return;
  ensureAlertChannelTables();
  deliveryStopping = false;
  deliveryTimer = setInterval(wakeAlertDeliveryWorker, 1_000);
  deliveryTimer.unref();
  wakeAlertDeliveryWorker();
}

export async function stopAlertDeliveryWorker(): Promise<void> {
  deliveryStopping = true;
  if (deliveryTimer) clearInterval(deliveryTimer);
  deliveryTimer = undefined;
  for (const active of activeDeliveryAttempts.values())
    active.controller.abort();
  await Promise.allSettled([
    ...(deliveryPass ? [deliveryPass] : []),
    ...Array.from(activeDeliveryAttempts.values(), (active) => active.promise),
  ]);
}

// ============================================================================
// Health and Statistics
// ============================================================================

export interface ChannelHealth {
  channelId: string;
  name: string;
  type: string;
  enabled: boolean;
  successCount: number;
  errorCount: number;
  successRate: number;
  lastSuccessAt?: Date;
  lastErrorAt?: Date;
  lastError?: string;
  currentRateLimit: number;
  rateLimitPerMinute: number;
}

export function getChannelHealth(id: string): ChannelHealth | undefined {
  hydrateFromDbIfNeeded();
  const channel = channels.get(id);
  if (!channel) return undefined;

  const total = channel.successCount + channel.errorCount;
  const successRate = total > 0 ? channel.successCount / total : 1;

  const health: ChannelHealth = {
    channelId: channel.id,
    name: channel.name,
    type: channel.type,
    enabled: channel.enabled,
    successCount: channel.successCount,
    errorCount: channel.errorCount,
    successRate,
    currentRateLimit: channel.currentMinuteCount,
    rateLimitPerMinute: channel.rateLimitPerMinute,
  };

  if (channel.lastSuccessAt !== undefined)
    health.lastSuccessAt = channel.lastSuccessAt;
  if (channel.lastErrorAt !== undefined)
    health.lastErrorAt = channel.lastErrorAt;
  if (channel.lastError !== undefined) health.lastError = channel.lastError;

  return health;
}

export function getAllChannelHealth(): ChannelHealth[] {
  hydrateFromDbIfNeeded();
  return Array.from(channels.keys())
    .map((id) => getChannelHealth(id))
    .filter((h): h is ChannelHealth => h !== undefined);
}

// ============================================================================
// Delivery History
// ============================================================================

export function getDeliveries(filter?: {
  alertId?: string;
  channelId?: string;
  status?: AlertDeliveryRecord["status"];
  limit?: number;
}): AlertDeliveryRecord[] {
  ensureAlertChannelTables();
  const limit = Math.max(0, Math.min(1000, Math.floor(filter?.limit ?? 100)));
  return db
    .select()
    .from(alertDeliveriesTable)
    .where(
      and(
        filter?.alertId
          ? eq(alertDeliveriesTable.alertId, filter.alertId)
          : undefined,
        filter?.channelId
          ? eq(alertDeliveriesTable.channelId, filter.channelId)
          : undefined,
        filter?.status
          ? eq(alertDeliveriesTable.status, filter.status)
          : undefined,
      ),
    )
    .orderBy(
      desc(alertDeliveriesTable.createdAt),
      desc(alertDeliveriesTable.id),
    )
    .limit(limit)
    .all()
    .map(deliveryReceipt);
}

// ============================================================================
// Testing Utilities
// ============================================================================

export function clearAllChannels(): void {
  channels.clear();
  try {
    ensureAlertChannelTables();
    db.delete(alertChannelsTable).run();
  } catch {
    // Non-fatal
  }
}

export function clearAllRules(): void {
  rules.clear();
  try {
    ensureAlertChannelTables();
    db.delete(alertRoutingRulesTable).run();
  } catch {
    // Non-fatal
  }
}

export function clearAllDeliveries(): void {
  try {
    ensureAlertChannelTables();
    db.delete(alertDeliveriesTable).run();
  } catch {
    // Non-fatal
  }
}
