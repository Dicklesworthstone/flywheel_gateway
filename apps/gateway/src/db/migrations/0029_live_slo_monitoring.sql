CREATE TABLE `gateway_slo_definitions` (
  `id` text PRIMARY KEY NOT NULL,
  `name` text NOT NULL,
  `target` text NOT NULL,
  `source` text NOT NULL CHECK (`source` IN ('http', 'synthetic')),
  `objective_ms` real NOT NULL,
  `error_budget_percent` real NOT NULL,
  `window` text NOT NULL CHECK (`window` IN ('1h', '6h', '24h')),
  `revision` integer NOT NULL DEFAULT 1,
  `alert_state` text NOT NULL DEFAULT 'healthy',
  `episode_id` text,
  `evaluated_at` integer NOT NULL DEFAULT 0,
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL,
  `measurement_started_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `gateway_slo_definitions_target_idx` ON `gateway_slo_definitions` (`source`, `target`);
--> statement-breakpoint
-- One counter per occupied logarithmic latency bucket and minute, independent
-- of request volume. Exact violations/heatmaps do not depend on the estimates.
CREATE TABLE `gateway_slo_measurements` (
  `slo_id` text NOT NULL REFERENCES `gateway_slo_definitions` (`id`) ON DELETE CASCADE,
  `minute_ms` integer NOT NULL,
  `bucket` integer NOT NULL,
  `sample_count` integer NOT NULL,
  `violation_count` integer NOT NULL,
  `error_count` integer NOT NULL,
  `max_latency_ms` real NOT NULL,
  `last_sample_at` integer NOT NULL,
  `heat_0` integer NOT NULL,
  `heat_1` integer NOT NULL,
  `heat_2` integer NOT NULL,
  `heat_3` integer NOT NULL,
  `heat_4` integer NOT NULL,
  PRIMARY KEY (`slo_id`, `minute_ms`, `bucket`)
);
--> statement-breakpoint
CREATE INDEX `gateway_slo_measurements_retention_idx` ON `gateway_slo_measurements` (`minute_ms`);
--> statement-breakpoint
CREATE TABLE `gateway_slo_targets` (
  `source` text NOT NULL,
  `target` text NOT NULL,
  `first_seen_at` integer NOT NULL,
  `last_seen_at` integer NOT NULL,
  `sample_count` integer NOT NULL,
  PRIMARY KEY (`source`, `target`)
);
--> statement-breakpoint
CREATE TABLE `gateway_slo_annotations` (
  `id` text PRIMARY KEY NOT NULL,
  `slo_id` text,
  `created_at` integer NOT NULL,
  `payload` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `gateway_slo_annotations_created_idx` ON `gateway_slo_annotations` (`created_at`);
--> statement-breakpoint
CREATE TABLE `gateway_slo_probes` (
  `id` text PRIMARY KEY NOT NULL,
  `created_at` integer NOT NULL,
  `payload` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `gateway_slo_probes_created_idx` ON `gateway_slo_probes` (`created_at`);
--> statement-breakpoint
-- Events are the durable outbox of the evaluator. Notification receipts and
-- each recipient's inbox/channel outbox are then committed atomically.
CREATE TABLE `gateway_slo_events` (
  `id` text PRIMARY KEY NOT NULL,
  `slo_id` text NOT NULL,
  `revision` integer NOT NULL,
  `episode_id` text NOT NULL,
  `state` text NOT NULL CHECK (`state` IN ('breached', 'healthy')),
  `created_at` integer NOT NULL,
  `payload` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `gateway_slo_events_episode_state_idx` ON `gateway_slo_events` (`episode_id`, `state`);
--> statement-breakpoint
CREATE INDEX `gateway_slo_events_created_idx` ON `gateway_slo_events` (`created_at`);
--> statement-breakpoint
CREATE TABLE `gateway_slo_notification_receipts` (
  `event_id` text NOT NULL,
  `recipient_id` text NOT NULL,
  `notification_id` text NOT NULL,
  `created_at` integer NOT NULL,
  PRIMARY KEY (`event_id`, `recipient_id`)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `gateway_slo_notification_receipts_notification_idx` ON `gateway_slo_notification_receipts` (`notification_id`);
