CREATE TABLE IF NOT EXISTS `handoff_records` (
  `id` text PRIMARY KEY NOT NULL,
  `phase` text NOT NULL,
  `source_agent_id` text NOT NULL,
  `target_agent_id` text,
  `project_id` text NOT NULL,
  `record_json` text NOT NULL,
  `revision` integer DEFAULT 1 NOT NULL,
  `owner_id` text,
  `owner_pid` integer,
  `owner_hostname` text,
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `handoff_records_source_idx` ON `handoff_records` (`source_agent_id`, `phase`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `handoff_records_target_idx` ON `handoff_records` (`target_agent_id`, `phase`);
