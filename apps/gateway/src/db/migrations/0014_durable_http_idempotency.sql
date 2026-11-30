CREATE TABLE `http_idempotency` (
  `key_hash` text PRIMARY KEY NOT NULL,
  `fingerprint` text NOT NULL,
  `owner` text,
  `created_at` integer NOT NULL,
  `expires_at` integer,
  `response` blob
);
--> statement-breakpoint
CREATE INDEX `http_idempotency_expiry_idx` ON `http_idempotency` (`expires_at`);
