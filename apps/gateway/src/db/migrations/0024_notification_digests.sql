-- Digest membership remains durable until the scheduled summary is created.
-- Pending membership protects source inbox rows from ordinary retention.
CREATE TABLE `gateway_notification_digest_items` (
  `notification_id` text PRIMARY KEY NOT NULL REFERENCES `gateway_notifications`(`id`) ON DELETE CASCADE,
  `recipient_id` text NOT NULL,
  `category` text NOT NULL,
  `priority` integer NOT NULL,
  `created_at` integer NOT NULL,
  `digest_notification_id` text REFERENCES `gateway_notifications`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX `gateway_notification_digest_items_due_idx`
  ON `gateway_notification_digest_items` (`recipient_id`, `digest_notification_id`, `created_at`);
--> statement-breakpoint
-- Receipts deliberately survive inbox deletion: deleting a digest must never
-- cause a second copy of that same daily or weekly period to be generated.
CREATE TABLE `gateway_notification_digest_receipts` (
  `recipient_id` text NOT NULL,
  `frequency` text NOT NULL CHECK (`frequency` IN ('daily', 'weekly')),
  `period_key` text NOT NULL,
  `scheduled_at` integer NOT NULL,
  `notification_id` text,
  `item_count` integer NOT NULL DEFAULT 0,
  `created_at` integer NOT NULL,
  PRIMARY KEY (`recipient_id`, `frequency`, `period_key`)
);
--> statement-breakpoint
ALTER TABLE `gateway_notification_deliveries` ADD COLUMN `digest_frequency` text;
--> statement-breakpoint
-- Existing users who already opted into digests retain their saved inbox as
-- initial input. The scheduler rechecks category and priority preferences.
INSERT INTO `gateway_notification_digest_items` (
  notification_id, recipient_id, category, priority, created_at
)
SELECT n.id, n.recipient_id, json_extract(n.payload, '$.category'),
  CASE json_extract(n.payload, '$.priority')
    WHEN 'urgent' THEN 3 WHEN 'high' THEN 2 WHEN 'normal' THEN 1 ELSE 0 END,
  n.created_at
FROM gateway_notifications n
JOIN gateway_kv_store p
  ON p.namespace = 'notification_preferences' AND p.key = n.recipient_id
WHERE json_extract(p.value_json, '$.enabled') = 1
  AND json_extract(p.value_json, '$.digest.enabled') = 1
  AND json_extract(n.payload, '$.type') <> 'notification.digest'
  AND NOT EXISTS (
    SELECT 1 FROM gateway_notification_deliveries d
    WHERE d.notification_id = n.id AND d.status = 'cancelled'
  );
