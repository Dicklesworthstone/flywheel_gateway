CREATE TABLE IF NOT EXISTS `scanner_scans` (
  `id` text PRIMARY KEY,
  `project_root` text NOT NULL,
  `started_at` integer NOT NULL,
  `result_json` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `scanner_scans_project_started_idx` ON `scanner_scans` (`project_root`, `started_at`, `id`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `scanner_findings` (
  `id` text PRIMARY KEY,
  `project_root` text NOT NULL,
  `scan_id` text NOT NULL,
  `last_seen_at` integer NOT NULL,
  `finding_json` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `scanner_findings_project_idx` ON `scanner_findings` (`project_root`, `scan_id`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `scanner_triage` (
  `finding_id` text PRIMARY KEY,
  `project_root` text NOT NULL,
  `status` text DEFAULT 'open' NOT NULL,
  `dismissed_by` text,
  `dismissed_at` integer,
  `dismiss_reason` text,
  `bead_json` text,
  `bead_creation_status` text,
  `bead_creation_error` text
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `scanner_triage_project_idx` ON `scanner_triage` (`project_root`);
