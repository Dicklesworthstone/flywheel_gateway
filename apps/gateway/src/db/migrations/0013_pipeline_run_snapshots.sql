CREATE TABLE IF NOT EXISTS `pipeline_run_snapshots` (
  `run_id` text PRIMARY KEY NOT NULL,
  `definition` blob NOT NULL,
  `execution_state` blob NOT NULL,
  FOREIGN KEY (`run_id`) REFERENCES `pipeline_runs`(`id`) ON UPDATE no action ON DELETE cascade
);
