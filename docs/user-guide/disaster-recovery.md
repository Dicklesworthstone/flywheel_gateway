# Instance database backup and recovery

The gateway can create a consistent SQLite snapshot and prepare a verified recovery database. A recovery is staged in a new file. The running gateway continues using its existing database until an operator stops it and changes its startup configuration.

The instance workflow uses `/instance-backups`. The separate `/backups` API manages portable workspace policy archives. A workspace policy archive and a complete instance database snapshot have different scopes and are not interchangeable.

## What an instance snapshot contains

An instance snapshot contains the complete gateway SQLite database, including all workspaces, agent checkpoints, policies, execution history, event records, and private data stored in database fields. It is not a redacted workspace export.

Snapshots do not include working tree files, external configuration files, environment variables, provider credential files, external secret stores, or external agent processes. Restoring SQLite does not rewind those resources or provider usage.

Snapshot files are stored locally with owner-only access: directories use mode `0700`, and files use mode `0600`. The manifest states `storage: "protected_local"`, `encryption: "none"`, and `containsPrivateData: true`. There is no raw instance snapshot download endpoint. Keep these files under the same access controls as the production database.

The default directory is `instance-backups` next to the database actually opened by the gateway. Set `GATEWAY_BACKUP_DIR` to use another private directory. Existing backup directories must already belong to the gateway user, have owner-only permissions, and not be symbolic links.

## Create and inspect a snapshot

Instance backup APIs require an authenticated administrator. Send:

```http
POST /instance-backups
Content-Type: application/json

{"scope":"instance","label":"before-maintenance"}
```

A successful response contains a ready manifest with the actual file size, SHA-256 checksum, schema and migration fingerprints, SQLite version, table count, and event count. These values come from the snapshot itself. Caller-supplied database payloads, synthetic counts, workspace-scoped requests, and test-only corruption controls are rejected.

`GET /instance-backups` lists ready snapshots from durable manifests. Restarting the gateway does not discard this list. Incomplete snapshot attempts are not reported as ready.

Creation uses SQLite's consistent snapshot operation, including committed WAL data, and validates both SQLite integrity and foreign keys before publishing the manifest. A failed integrity check or insufficient free space prevents a ready snapshot from being published.

## Schedule instance snapshots

Administrators can save a policy with `PUT /instance-backups/schedule` and a body such as `{"enabled":true,"intervalMinutes":1440}`. The schedule starts disabled. Intervals range from 15 minutes to 7 days. The first snapshot becomes due one interval after enabling the schedule. The gateway checks every 30 seconds while running. After downtime it captures one overdue snapshot and schedules the next interval from that attempt.

`GET /instance-backups/schedule` reports the next due time, latest attempt and last successful backup ID. Scheduled snapshots use the same protected directory and verification as manual snapshots. Disabling the schedule prevents future attempts and lets an already claimed snapshot finish. A staged recovery starts with automatic instance snapshots and scheduled snapshot retention disabled.

## Prepare a recovery

Send an empty object to the chosen snapshot's restore endpoint:

```http
POST /instance-backups/bkp_REPLACE_WITH_REAL_ID/restore
Content-Type: application/json

{}
```

The response is a staged recovery:

```json
{
  "status": "staged",
  "activated": false,
  "integrityVerified": true,
  "databasePath": "/private/backup-directory/staged/stage_ID/database.sqlite",
  "checksumSha256": "checksum-of-the-prepared-recovery-database"
}
```

After a lost response, browser reload or gateway restart, list staged recoveries with `GET /instance-backups/staged?limit=50`. The response contains stage IDs, source backup IDs and creation times, with `hasMore` and an optional `nextCursor`. Pass the cursor as `startingAfter` for the next page. This inventory reads the published stage manifests.

Use `POST /instance-backups/staged/:stageId/verify` to retrieve the startup instructions again. Verification checks the prepared database against its own staged checksum, SQLite integrity and foreign keys, and the running gateway's schema and migration history. This also works after retirement of the original backup. A running database, WAL or journal, modified bytes, or an unsafe manifest prevents verification. Keep all processes stopped on the copy you intend to activate.

Use the actual path and startup environment returned in `data.startup`. The example path above is illustrative.

Before staging, the gateway verifies the snapshot's bytes, schema, migration history, integrity, and foreign keys. It requires the current database schema and migration history to match; automatic schema migration during recovery is not supported. Even lazily created extension tables can change the schema, so a schema mismatch needs investigation using the matching gateway/database version.

The gateway then copies the snapshot into a newly created private file and verifies that copy independently. Recovery controls are applied only to this new file, followed by another integrity check and checksum. The live database and original snapshot are preserved.

## Start the recovered instance

1. Inspect the returned quarantine report and identify external effects performed after the snapshot. Keep the original database and immutable snapshot available for rollback.
2. Stop every gateway process using the original database. Review externally managed agents and working directories before restarting their work.
3. Use the same gateway version, external configuration, and secret-provider keys required by the recovered data.
4. Set the returned `DB_FILE_NAME` path in the gateway service environment. Keep `DB_AUTO_MIGRATE=false`, `RUNBOOK_AUTO_RECOVERY_ENABLED=false`, and `NTM_ENABLED=false` for the first recovery startup.
5. Start the gateway through its normal service entry point. Confirm the recovered data before enabling automated execution.

Staging deliberately changes operational state so a restart does not automatically repeat old work:

- Pending and running jobs are paused, and active pipeline runs require explicit review.
- Pipeline triggers, schedules, runbooks, automatic context management, and outbound alert delivery are disabled.
- Saved agent IDs are detached from external backends. Restore agents explicitly from verified checkpoints.
- Open handoff offers are cancelled, interrupted transfers are marked failed, and outstanding fallback offers require operator review. Review the preserved delivery receipt, safety checkpoint and current resource owners before issuing a fresh handoff.
- Resuming a quarantined pipeline requires fresh approval votes. Its approval-policy timeout starts again, and the original hard execution deadline still applies. Verification asks you to stage a fresh copy if a previously staged database still contains reusable approval gates.
- Pending pipeline webhook waits receive new callback IDs. After resuming a run, use the new wait ID and the existing token before the original deadline. Already accepted callback payloads remain available as execution receipts.
- Uncertain recovery attempts remain interrupted, requiring explicit acknowledgement.
- In-flight automatic context actions retain their checkpoint and replacement evidence and require review before automation can be enabled again.
- Completed execution results, checkpoints, and audit evidence remain available.

Review and re-enable these capabilities individually. Resuming an interrupted operation can repeat an external effect that happened after the snapshot; the restored database cannot establish what happened outside SQLite.

## Storage and retention

Snapshots and staged databases consume additional disk space. Creation and staging check available space before writing, and interrupted attempts never receive a ready manifest.

To keep a fixed number of verified scheduled snapshots, set **Keep scheduled snapshots** in Settings or include `"keepLastScheduled": 7` in the schedule policy. Choose 1 through 1000. The default is `null`, which keeps every snapshot. An omitted field preserves the current policy. Changing the count preserves the next scheduled run.

After a successful scheduled run, the gateway checks the newest recovery point against its SHA-256 receipt before pruning older eligible snapshots. Only ready snapshots recorded by this gateway's scheduler since retention support was installed are eligible. Manual snapshots, older untracked snapshots, staged recovery copies and incomplete attempts remain under your storage procedures. A staging operation holds its source until it finishes. Cleanup can resume after an interruption. Allow space for the next full snapshot before older ones are removed.

The schedule response includes `lastRetention.checkedAt`, `removedCount` and `error` after a cleanup. A cleanup error preserves the snapshot creation receipt. Check the backup directory and its permissions when an error is reported. The session and event retention preview in Settings applies to a separate database-record policy.

A SHA-256 checksum detects changed snapshot bytes relative to the manifest. It is not a cryptographic signature; protect the manifest and snapshot together from unauthorized modification.
