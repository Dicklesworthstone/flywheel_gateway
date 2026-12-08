-- The current runtime owns its incident episode. Replacing a runtime fences
-- late callbacks; notification receipts independently retain delivery evidence.
CREATE TABLE `gateway_agent_incidents` (
  `agent_id` text PRIMARY KEY NOT NULL REFERENCES `agents` (`id`) ON DELETE CASCADE,
  `runtime_id` text NOT NULL,
  `episode_id` text,
  `kind` text CHECK (`kind` IN ('failed', 'stalled')),
  `active` integer NOT NULL DEFAULT 0 CHECK (`active` IN (0, 1)),
  `recovery_checkpoint_id` text,
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL,
  `resolved_at` integer,
  `resolution` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `gateway_agent_incidents_episode_idx`
  ON `gateway_agent_incidents` (`episode_id`);
--> statement-breakpoint
CREATE INDEX `gateway_agent_incidents_active_idx`
  ON `gateway_agent_incidents` (`active`, `created_at`);
