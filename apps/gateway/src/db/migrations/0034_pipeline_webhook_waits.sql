CREATE TABLE IF NOT EXISTS pipeline_webhook_waits (
  run_id TEXT NOT NULL REFERENCES pipeline_runs(id) ON DELETE CASCADE,
  invocation_key TEXT NOT NULL,
  step_id TEXT NOT NULL,
  wait_id TEXT NOT NULL UNIQUE,
  started_at INTEGER NOT NULL,
  deadline INTEGER NOT NULL,
  token_hash TEXT,
  active INTEGER NOT NULL,
  accepted_at INTEGER,
  payload_json TEXT,
  PRIMARY KEY (run_id, invocation_key)
);
