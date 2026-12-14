ALTER TABLE `cost_records` ADD `pricing_timestamp` integer;
--> statement-breakpoint
ALTER TABLE `cost_records` ADD `rate_card_id` text;
--> statement-breakpoint
ALTER TABLE `cost_records` ADD `rate_card_source` text;
--> statement-breakpoint
ALTER TABLE `cost_records` ADD `rate_card_snapshot` text;
--> statement-breakpoint
ALTER TABLE `model_rate_cards` ADD `source` text DEFAULT 'configured' NOT NULL;
--> statement-breakpoint
ALTER TABLE `model_rate_cards` ADD `builtin_id` text;
--> statement-breakpoint
-- Rate validity is now stored in milliseconds, matching usage receipt timestamps.
UPDATE `model_rate_cards`
SET `effective_date` = `effective_date` * 1000,
    `expires_at` = `expires_at` * 1000;
