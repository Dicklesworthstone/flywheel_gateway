CREATE TABLE IF NOT EXISTS `pipeline_trigger_receipts` (
  `pipeline_id` text NOT NULL,
  `trigger_type` text NOT NULL,
  `delivery_id` text NOT NULL,
  `payload_hash` text NOT NULL,
  `run_id` text NOT NULL,
  `received_at` integer NOT NULL,
  PRIMARY KEY (`pipeline_id`, `trigger_type`, `delivery_id`),
  FOREIGN KEY (`pipeline_id`) REFERENCES `pipelines`(`id`) ON DELETE CASCADE,
  FOREIGN KEY (`run_id`) REFERENCES `pipeline_runs`(`id`) ON DELETE CASCADE
);
