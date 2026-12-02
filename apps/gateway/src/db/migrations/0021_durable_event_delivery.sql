CREATE TABLE `stream_events` (
  `sequence` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `id` text NOT NULL UNIQUE,
  `event_type` text NOT NULL,
  `source` text NOT NULL,
  `payload_json` text NOT NULL,
  `created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `webhook_subscriptions` (
  `id` text PRIMARY KEY NOT NULL,
  `config_json` text NOT NULL,
  `secret_ciphertext` blob NOT NULL,
  `created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `webhook_deliveries` (
  `id` text PRIMARY KEY NOT NULL,
  `subscription_id` text NOT NULL REFERENCES `webhook_subscriptions`(`id`) ON DELETE CASCADE,
  `event_sequence` integer NOT NULL REFERENCES `stream_events`(`sequence`) ON DELETE CASCADE,
  `status` text NOT NULL,
  `attempts` integer NOT NULL DEFAULT 0,
  `next_attempt_at` integer NOT NULL,
  `owner` text,
  `lease_until` integer,
  `retry_delays_json` text NOT NULL DEFAULT '[]',
  `receipt_json` text,
  `last_error` text,
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `stream_events_type_sequence_idx` ON `stream_events` (`event_type`, `sequence`);
--> statement-breakpoint
CREATE INDEX `webhook_deliveries_pending_idx` ON `webhook_deliveries` (`status`, `next_attempt_at`, `lease_until`);
--> statement-breakpoint
CREATE UNIQUE INDEX `webhook_deliveries_subscription_event_idx` ON `webhook_deliveries` (`subscription_id`, `event_sequence`);
--> statement-breakpoint
CREATE INDEX `webhook_deliveries_event_idx` ON `webhook_deliveries` (`event_sequence`, `status`);
--> statement-breakpoint
CREATE TABLE `stream_event_state` (`id` integer PRIMARY KEY NOT NULL CHECK (`id` = 1), `pruned_through` integer NOT NULL DEFAULT 0);
--> statement-breakpoint
INSERT INTO `stream_event_state` (`id`, `pruned_through`) VALUES (1, 0);
