-- A source receipt survives inbox deletion and is written atomically with the
-- notification and its outbox. Never cascade-delete deduplication evidence.
CREATE TABLE `gateway_notification_source_receipts` (
  `source_kind` text NOT NULL CHECK (`source_kind` IN ('approval', 'budget')),
  `source_id` text NOT NULL,
  `recipient_id` text NOT NULL,
  `notification_id` text NOT NULL,
  `created_at` integer NOT NULL,
  PRIMARY KEY (`source_kind`, `source_id`, `recipient_id`)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `gateway_notification_source_receipts_notification_idx`
  ON `gateway_notification_source_receipts` (`notification_id`);
