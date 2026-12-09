-- Keep graph polling independent of the size of agent conversations and audit trails.
-- Classify once on the writer's transaction, including writes by another gateway.
CREATE TABLE IF NOT EXISTS handoff_graph_entries (
  handoff_id TEXT PRIMARY KEY NOT NULL REFERENCES handoff_records(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL,
  source_agent_id TEXT NOT NULL,
  target_agent_id TEXT,
  phase TEXT NOT NULL,
  priority INTEGER NOT NULL CHECK (priority BETWEEN 0 AND 2),
  expires_at TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  delivery_status TEXT
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS handoff_graph_scope_idx
  ON handoff_graph_entries(project_id, priority, updated_at DESC, handoff_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS handoff_graph_order_idx
  ON handoff_graph_entries(priority, updated_at DESC, handoff_id);
--> statement-breakpoint
CREATE VIEW IF NOT EXISTS handoff_graph_evidence AS
WITH evidence AS (
  SELECT id, project_id, source_agent_id, target_agent_id, phase, updated_at,
    CASE WHEN json_valid(record_json) THEN record_json ELSE '{}' END AS doc
  FROM handoff_records
  WHERE phase IN ('pending','transfer','failed','cancelled','rejected','complete')
), classified AS (
  SELECT id, project_id, source_agent_id, target_agent_id, phase, updated_at,
    strftime('%Y-%m-%dT%H:%M:%fZ', json_extract(doc, '$.request.expiresAt')) AS expires_at,
    json_extract(doc, '$.deliveryReceipt.status') AS delivery_status,
    CASE
      WHEN phase = 'pending' THEN 2
      WHEN phase = 'transfer' THEN 1
      WHEN json_extract(doc, '$.fallback.status') = 'resolved' THEN NULL
      WHEN json_extract(doc, '$.fallback.status') = 'escalated' THEN 0
      -- A completed handoff normally retains its verified context, resources
      -- and paused source. Only a recorded *post-completion error* needs review.
      WHEN phase = 'complete' THEN CASE WHEN json_type(doc, '$.error') = 'object' THEN 0 END
      WHEN json_extract(doc, '$.error.code') = 'HANDOFF_INTERRUPTED'
        OR json_extract(doc, '$.deliveryReceipt.status') IN ('uncertain','verified')
        OR json_extract(doc, '$.deliveryReceipt.sourcePaused') = 1
        OR json_extract(doc, '$.deliveryReceipt.targetPaused') = 1
        OR json_extract(doc, '$.transferProgress.transferredResources') > 0
        OR EXISTS (
          SELECT 1 FROM json_each(doc, '$.transferReceipts') AS receipt
          WHERE CASE WHEN receipt.type = 'object' THEN
            json_extract(receipt.value, '$.status') IN ('transferring','rolling_back','uncertain')
            OR (json_extract(receipt.value, '$.success') = 1
                AND coalesce(json_extract(receipt.value, '$.rolledBack'), 0) = 0)
          END
        ) THEN 0
    END AS priority
  FROM evidence
)
SELECT id AS handoff_id, project_id, source_agent_id, target_agent_id, phase,
  priority, expires_at, updated_at,
  CASE WHEN delivery_status IN ('not_applied','uncertain','verified') THEN delivery_status END AS delivery_status
FROM classified
WHERE priority IS NOT NULL AND expires_at IS NOT NULL;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS handoff_graph_insert AFTER INSERT ON handoff_records BEGIN
  INSERT INTO handoff_graph_entries SELECT * FROM handoff_graph_evidence WHERE handoff_id = NEW.id;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS handoff_graph_update AFTER UPDATE ON handoff_records BEGIN
  DELETE FROM handoff_graph_entries WHERE handoff_id = OLD.id;
  INSERT INTO handoff_graph_entries SELECT * FROM handoff_graph_evidence WHERE handoff_id = NEW.id;
END;
--> statement-breakpoint
INSERT OR REPLACE INTO handoff_graph_entries SELECT * FROM handoff_graph_evidence;
