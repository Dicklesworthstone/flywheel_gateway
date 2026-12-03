-- Older summaries did not retain operator provenance independently of source
-- inbox rows. Their source membership may already have been pruned, so protect
-- existing summaries conservatively whenever the recipient has operator source
-- receipts. Future summaries record the provenance of their exact input set.
UPDATE gateway_notifications
SET payload = json_set(payload, '$.metadata.digest.operatorScoped', json('true'))
WHERE json_extract(payload, '$.type') = 'notification.digest'
  AND json_extract(payload, '$.metadata.digest.operatorScoped') IS NULL
  AND EXISTS (
    SELECT 1 FROM gateway_notification_source_receipts r
    WHERE r.recipient_id = gateway_notifications.recipient_id
  );
