-- No job FK: removing historical jobs must not discard pending notifications.
CREATE TABLE IF NOT EXISTS `job_event_outbox` (
  `sequence` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `id` text NOT NULL UNIQUE,
  `job_id` text NOT NULL,
  `session_id` text,
  `event_type` text NOT NULL,
  `payload_json` text NOT NULL,
  `correlation_id` text,
  `created_at` integer NOT NULL,
  `jobs_delivered_at` integer,
  `session_delivered_at` integer,
  `delivered_at` integer,
  `attempts` integer NOT NULL DEFAULT 0,
  `next_attempt_at` integer NOT NULL DEFAULT 0,
  `last_error` text,
  `lease_owner` text,
  `lease_until` integer
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `job_event_outbox_pending_idx`
  ON `job_event_outbox` (`delivered_at`, `next_attempt_at`, `sequence`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `job_event_outbox_job_order_idx`
  ON `job_event_outbox` (`job_id`, `sequence`);
