CREATE TABLE IF NOT EXISTS `br_mutation_intents` (
  `id` text PRIMARY KEY NOT NULL,
  `operation` text NOT NULL,
  `source_key` text NOT NULL,
  `project_root` text NOT NULL,
  `db_path` text,
  `input_json` text NOT NULL,
  `targets_json` text NOT NULL,
  `phase` text NOT NULL,
  `error` text,
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `br_mutation_intents_phase_idx` ON `br_mutation_intents` (`phase`, `created_at`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `br_mutation_events` (
  `id` text PRIMARY KEY NOT NULL,
  `mutation_id` text NOT NULL,
  `source_key` text NOT NULL,
  `project_root` text NOT NULL,
  `bead_id` text NOT NULL,
  `event_type` text NOT NULL,
  `payload_json` text NOT NULL,
  `payload_hash` text NOT NULL,
  `captured_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `pipeline_bead_deliveries` (
  `event_id` text NOT NULL,
  `pipeline_id` text NOT NULL,
  `pipeline_version` integer NOT NULL,
  `status` text NOT NULL,
  `attempts` integer DEFAULT 0 NOT NULL,
  `next_attempt_at` integer,
  `last_error` text,
  `run_id` text,
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL,
  PRIMARY KEY (`event_id`, `pipeline_id`)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `pipeline_bead_deliveries_pending_idx` ON `pipeline_bead_deliveries` (`status`, `next_attempt_at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `pipeline_bead_deliveries_pipeline_idx` ON `pipeline_bead_deliveries` (`pipeline_id`, `created_at`);
