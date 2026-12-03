CREATE TABLE `gateway_notification_deliveries` (
  `notification_id` text NOT NULL REFERENCES `gateway_notifications`(`id`) ON DELETE CASCADE,
  `channel` text NOT NULL CHECK (`channel` IN ('email', 'slack', 'webhook')),
  `status` text NOT NULL DEFAULT 'pending' CHECK (`status` IN ('pending', 'sending', 'sent', 'failed', 'cancelled')),
  `attempts` integer NOT NULL DEFAULT 0,
  `max_attempts` integer NOT NULL DEFAULT 3,
  `available_at` integer NOT NULL,
  `lease_token` text,
  `lease_expires_at` integer,
  `last_attempt_at` integer,
  `last_error` text,
  `provider_message_id` text,
  `forced` integer NOT NULL DEFAULT 0,
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL,
  PRIMARY KEY (`notification_id`, `channel`)
);
--> statement-breakpoint
CREATE INDEX `gateway_notification_deliveries_due_idx` ON `gateway_notification_deliveries` (`status`, `available_at`);
--> statement-breakpoint
CREATE INDEX `gateway_notification_deliveries_lease_idx` ON `gateway_notification_deliveries` (`status`, `lease_expires_at`);
--> statement-breakpoint
-- Recover only unfinished legacy deliveries. Completed or failed receipts are
-- deliberately not resent; an acknowledgement can coexist with pending work.
INSERT INTO `gateway_notification_deliveries` (
  notification_id, channel, available_at, created_at, updated_at
)
SELECT DISTINCT n.id, c.value, n.created_at, n.created_at, n.created_at
FROM gateway_notifications n, json_each(n.payload, '$.channels') c
WHERE c.value IN ('email', 'slack', 'webhook')
  AND json_extract(n.payload, '$.status') IN ('pending', 'read', 'actioned')
  AND COALESCE(json_extract(n.payload, '$.channelStatus.' || c.value), 'pending') = 'pending';
