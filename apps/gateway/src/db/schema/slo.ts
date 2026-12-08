import {
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

export const gatewaySloDefinitions = sqliteTable(
  "gateway_slo_definitions",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    target: text("target").notNull(),
    source: text("source").notNull(),
    objectiveMs: real("objective_ms").notNull(),
    errorBudgetPercent: real("error_budget_percent").notNull(),
    window: text("window").notNull(),
    revision: integer("revision").notNull().default(1),
    alertState: text("alert_state").notNull().default("healthy"),
    episodeId: text("episode_id"),
    evaluatedAt: integer("evaluated_at").notNull().default(0),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    measurementStartedAt: integer("measurement_started_at").notNull(),
  },
  (table) => [
    index("gateway_slo_definitions_target_idx").on(table.source, table.target),
  ],
);

export const gatewaySloMeasurements = sqliteTable(
  "gateway_slo_measurements",
  {
    sloId: text("slo_id")
      .notNull()
      .references(() => gatewaySloDefinitions.id, { onDelete: "cascade" }),
    minuteMs: integer("minute_ms").notNull(),
    bucket: integer("bucket").notNull(),
    sampleCount: integer("sample_count").notNull(),
    violationCount: integer("violation_count").notNull(),
    errorCount: integer("error_count").notNull(),
    maxLatencyMs: real("max_latency_ms").notNull(),
    lastSampleAt: integer("last_sample_at").notNull(),
    heat0: integer("heat_0").notNull(),
    heat1: integer("heat_1").notNull(),
    heat2: integer("heat_2").notNull(),
    heat3: integer("heat_3").notNull(),
    heat4: integer("heat_4").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.sloId, table.minuteMs, table.bucket] }),
    index("gateway_slo_measurements_retention_idx").on(table.minuteMs),
  ],
);

export const gatewaySloTargets = sqliteTable(
  "gateway_slo_targets",
  {
    source: text("source").notNull(),
    target: text("target").notNull(),
    firstSeenAt: integer("first_seen_at").notNull(),
    lastSeenAt: integer("last_seen_at").notNull(),
    sampleCount: integer("sample_count").notNull(),
  },
  (table) => [primaryKey({ columns: [table.source, table.target] })],
);

export const gatewaySloAnnotations = sqliteTable(
  "gateway_slo_annotations",
  {
    id: text("id").primaryKey(),
    sloId: text("slo_id"),
    createdAt: integer("created_at").notNull(),
    payload: text("payload").notNull(),
  },
  (table) => [index("gateway_slo_annotations_created_idx").on(table.createdAt)],
);

export const gatewaySloProbes = sqliteTable(
  "gateway_slo_probes",
  {
    id: text("id").primaryKey(),
    createdAt: integer("created_at").notNull(),
    payload: text("payload").notNull(),
  },
  (table) => [index("gateway_slo_probes_created_idx").on(table.createdAt)],
);

export const gatewaySloEvents = sqliteTable(
  "gateway_slo_events",
  {
    id: text("id").primaryKey(),
    sloId: text("slo_id").notNull(),
    revision: integer("revision").notNull(),
    episodeId: text("episode_id").notNull(),
    state: text("state").notNull(),
    createdAt: integer("created_at").notNull(),
    payload: text("payload").notNull(),
  },
  (table) => [
    uniqueIndex("gateway_slo_events_episode_state_idx").on(
      table.episodeId,
      table.state,
    ),
    index("gateway_slo_events_created_idx").on(table.createdAt),
  ],
);

/** Kept after inbox deletion, so a monitor restart cannot republish an episode. */
export const gatewaySloNotificationReceipts = sqliteTable(
  "gateway_slo_notification_receipts",
  {
    eventId: text("event_id").notNull(),
    recipientId: text("recipient_id").notNull(),
    notificationId: text("notification_id").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.eventId, table.recipientId] }),
    uniqueIndex("gateway_slo_notification_receipts_notification_idx").on(
      table.notificationId,
    ),
  ],
);
