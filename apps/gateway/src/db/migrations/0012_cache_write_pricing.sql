ALTER TABLE `cost_records` ADD `cache_creation_tokens` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `cost_records` ADD `cache_creation_1h_tokens` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `cost_records` ADD `cache_creation_cost_units` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `model_rate_cards` ADD `cache_creation_cost_per_1k_tokens` integer;
--> statement-breakpoint
ALTER TABLE `model_rate_cards` ADD `cache_creation_1h_cost_per_1k_tokens` integer;
