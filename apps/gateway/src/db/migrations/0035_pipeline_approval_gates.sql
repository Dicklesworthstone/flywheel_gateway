CREATE TABLE IF NOT EXISTS pipeline_approval_gates (
  run_id TEXT NOT NULL REFERENCES pipeline_runs(id) ON DELETE CASCADE,
  step_id TEXT NOT NULL,
  gate_id TEXT NOT NULL,
  invocation_key TEXT NOT NULL,
  requires_id INTEGER NOT NULL,
  approvers TEXT NOT NULL,
  quorum INTEGER NOT NULL,
  deadline INTEGER,
  active INTEGER NOT NULL,
  votes TEXT NOT NULL,
  PRIMARY KEY (run_id, step_id)
);
