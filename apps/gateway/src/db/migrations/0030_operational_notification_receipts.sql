-- Attention states are delivered once to each explicitly configured operator.
-- Receipts outlive inbox retention and never cascade-delete with a source.
CREATE TABLE `gateway_operational_notification_receipts` (
  `source_kind` text NOT NULL CHECK (`source_kind` IN ('conflict', 'handoff', 'agent')),
  `source_id` text NOT NULL,
  `source_state` text NOT NULL,
  `recipient_id` text NOT NULL,
  `notification_id` text NOT NULL,
  `created_at` integer NOT NULL,
  PRIMARY KEY (`source_kind`, `source_id`, `source_state`, `recipient_id`)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `gateway_operational_notification_receipts_notification_idx`
  ON `gateway_operational_notification_receipts` (`notification_id`);
