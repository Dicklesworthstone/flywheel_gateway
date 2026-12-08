CREATE TABLE IF NOT EXISTS `pipeline_event_projections` (
  `run_id` text PRIMARY KEY NOT NULL REFERENCES `pipeline_runs`(`id`) ON DELETE CASCADE,
  `projection_json` text NOT NULL
);
--> statement-breakpoint
-- Preserve accepted events even if the user later removes the pipeline/run.
CREATE TABLE IF NOT EXISTS `pipeline_event_outbox` (
  `sequence` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `event_id` text NOT NULL UNIQUE,
  `pipeline_id` text NOT NULL,
  `run_id` text NOT NULL,
  `message_type` text NOT NULL,
  `payload_json` text NOT NULL,
  `all_message_id` text,
  `run_message_id` text,
  `attempts` integer NOT NULL DEFAULT 0,
  `available_at` integer NOT NULL,
  `lease_token` text,
  `lease_until` integer,
  `created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `pipeline_event_outbox_run_sequence_idx`
  ON `pipeline_event_outbox` (`run_id`, `sequence`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `pipeline_event_outbox_available_idx`
  ON `pipeline_event_outbox` (`available_at`, `sequence`);
