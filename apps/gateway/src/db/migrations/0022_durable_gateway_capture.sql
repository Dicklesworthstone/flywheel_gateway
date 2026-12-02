ALTER TABLE `ws_event_log` ADD COLUMN `stream_capture_state` text NOT NULL DEFAULT 'not_requested';
--> statement-breakpoint
ALTER TABLE `ws_event_log` ADD COLUMN `stream_capture_json` text;
--> statement-breakpoint
ALTER TABLE `ws_event_log` ADD COLUMN `stream_capture_error` text;
--> statement-breakpoint
CREATE INDEX `ws_event_log_stream_capture_idx` ON `ws_event_log` (`stream_capture_state`, `created_at`);
--> statement-breakpoint
ALTER TABLE `stream_events` ADD COLUMN `source_event_id` text;
--> statement-breakpoint
CREATE UNIQUE INDEX `stream_events_source_event_idx` ON `stream_events` (`source_event_id`);
