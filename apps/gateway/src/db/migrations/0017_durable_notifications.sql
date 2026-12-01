CREATE TABLE `gateway_notifications` (
  `id` text PRIMARY KEY NOT NULL,
  `recipient_id` text NOT NULL,
  `created_at` integer NOT NULL,
  `payload` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `gateway_notifications_recipient_created_idx`
  ON `gateway_notifications` (`recipient_id`, `created_at`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `gateway_kv_store` (
  `namespace` text NOT NULL,
  `key` text NOT NULL,
  `value_json` text NOT NULL,
  `updated_at` integer NOT NULL,
  PRIMARY KEY (`namespace`, `key`)
);
