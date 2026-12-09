import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { ulid } from "ulid";
import { z } from "zod";
import type {
  InstanceBackupManifest,
  InstanceBackupService,
  ScheduledSnapshotReceipt,
} from "./instance-backup.service";

const keepCount = z.number().int().min(1).max(1000).nullable();
const receiptSchema = z.object({
  id: z.string().regex(/^bkp_[0-9A-HJKMNP-TV-Z]{26}$/),
  checksumSha256: z.string().regex(/^[a-f0-9]{64}$/),
  snapshotBytes: z.number().int().positive().safe(),
});

export const BackupSchedulePolicy = z
  .object({
    enabled: z.boolean(),
    intervalMinutes: z.number().int().min(15).max(10080),
    keepLastScheduled: keepCount.optional(),
  })
  .strict();

const stateSchema = BackupSchedulePolicy.extend({
  keepLastScheduled: keepCount.default(null),
  retentionPendingFor: z.string().nullable().default(null),
  lastRetention: z
    .object({
      checkedAt: z.string().datetime(),
      removedCount: z.number().int().nonnegative(),
      error: z.string().nullable(),
    })
    .nullable()
    .default(null),
  nextRunAt: z.string().datetime().nullable(),
  lastAttempt: z
    .object({
      backupId: z.string().regex(/^bkp_[0-9A-HJKMNP-TV-Z]{26}$/),
      startedAt: z.string().datetime(),
      finishedAt: z.string().datetime().nullable(),
      status: z.enum(["running", "ready", "failed", "interrupted"]),
      error: z.string().nullable(),
    })
    .nullable(),
  lastSuccessfulBackupId: z.string().nullable(),
  owner: z
    .object({
      hostname: z.string(),
      pid: z.number().int().positive(),
      processStart: z.string().nullable().optional(),
    })
    .nullable(),
});
type State = z.infer<typeof stateSchema>;
type BackupStore = Pick<
  InstanceBackupService,
  "get" | "create" | "scheduledSnapshotState" | "retireScheduledSnapshot"
>;

function read(db: Database): State {
  const row = db
    .query<{ value_json: string }, []>(
      "SELECT value_json FROM gateway_kv_store WHERE namespace = 'instance_backups' AND key = 'schedule'",
    )
    .get();
  if (row) return stateSchema.parse(JSON.parse(row.value_json));
  return {
    enabled: false,
    intervalMinutes: 1440,
    keepLastScheduled: null,
    retentionPendingFor: null,
    lastRetention: null,
    nextRunAt: null,
    lastAttempt: null,
    lastSuccessfulBackupId: null,
    owner: null,
  };
}

function save(db: Database, state: State): void {
  db.query(`INSERT INTO gateway_kv_store (namespace, key, value_json, updated_at)
    VALUES ('instance_backups', 'schedule', ?, ?)
    ON CONFLICT(namespace, key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at`).run(
    JSON.stringify(state),
    Date.now(),
  );
}

function publicState({
  owner: _owner,
  retentionPendingFor: _pending,
  ...state
}: State) {
  return state;
}

export function getBackupSchedule(db: Database) {
  return publicState(read(db));
}

export function updateBackupSchedule(
  db: Database,
  input: z.input<typeof BackupSchedulePolicy>,
  now = Date.now(),
) {
  const policy = BackupSchedulePolicy.parse(input);
  return db
    .transaction(() => {
      const state = read(db);
      const timingChanged =
        state.enabled !== policy.enabled ||
        state.intervalMinutes !== policy.intervalMinutes;
      const retentionChanged =
        policy.keepLastScheduled !== undefined &&
        policy.keepLastScheduled !== state.keepLastScheduled;
      if (timingChanged || retentionChanged) {
        state.enabled = policy.enabled;
        state.intervalMinutes = policy.intervalMinutes;
        if (policy.keepLastScheduled !== undefined)
          state.keepLastScheduled = policy.keepLastScheduled;
        if (!policy.enabled || retentionChanged)
          state.retentionPendingFor = null;
        if (timingChanged) {
          state.nextRunAt = policy.enabled
            ? new Date(now + policy.intervalMinutes * 60_000).toISOString()
            : null;
        }
        save(db, state);
      }
      return publicState(state);
    })
    .immediate();
}

// The staging transaction operates on a copy. Keep its historical receipts,
// but the original worker and pending clock do not belong to this instance.
export function quarantineBackupSchedule(db: Database): number {
  const state = read(db);
  // A recovered instance may point at the same snapshot root. Its copy of the
  // original writer's receipts must never authorize deletion there.
  db.query(
    "DELETE FROM gateway_kv_store WHERE namespace = 'scheduled_snapshot_receipts'",
  ).run();
  db.query(
    "DELETE FROM gateway_kv_store WHERE namespace = 'scheduled_snapshot_readers'",
  ).run();
  if (
    !state.enabled &&
    !state.owner &&
    !state.retentionPendingFor &&
    state.keepLastScheduled === null
  )
    return 0;
  state.enabled = false;
  state.nextRunAt = null;
  state.keepLastScheduled = null;
  state.retentionPendingFor = null;
  if (state.lastAttempt?.status === "running") {
    state.lastAttempt.status = "interrupted";
    state.lastAttempt.error =
      "Recovered from snapshot. Review the original worker and snapshot directory.";
    state.lastAttempt.finishedAt = new Date().toISOString();
  }
  state.owner = null;
  save(db, state);
  return 1;
}

function processStart(pid: number): string | null {
  if (process.platform !== "linux") return null;
  try {
    // The command name inside parentheses can contain spaces or parentheses.
    const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
    const startTicks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return startTicks && boot ? boot + "/" + startTicks : null;
  } catch {
    return null;
  }
}

function workerIsRunning(state: State, now: number): boolean {
  if (!state.owner || state.lastAttempt?.status !== "running") return false;
  return processIsRunning(
    state.owner,
    Date.parse(state.lastAttempt.startedAt),
    now,
  );
}

function processIsRunning(
  owner: NonNullable<State["owner"]>,
  startedAt: number,
  now: number,
): boolean {
  const recent = now - startedAt < 86_400_000;
  if (owner.hostname !== hostname()) return recent;
  try {
    process.kill(owner.pid, 0);
    const start = owner.processStart ? processStart(owner.pid) : null;
    return start ? start === owner.processStart : recent;
  } catch (error) {
    return !(
      error instanceof Error &&
      "code" in error &&
      error.code === "ESRCH"
    );
  }
}

export function withScheduledSnapshotReader<T>(
  db: Database,
  id: string,
  stage: () => T,
): T {
  const lease = db
    .transaction(() => {
      // A caller can observe a newly published manifest just before its worker
      // commits the provenance receipt. Register the reader in either order.
      const key = id + "/" + ulid();
      const owner = {
        hostname: hostname(),
        pid: process.pid,
        processStart: processStart(process.pid),
      };
      db.query(
        "INSERT INTO gateway_kv_store (namespace, key, value_json, updated_at) VALUES ('scheduled_snapshot_readers', ?, ?, ?)",
      ).run(key, JSON.stringify(owner), Date.now());
      return key;
    })
    .immediate();
  try {
    return stage();
  } finally {
    db.query(
      "DELETE FROM gateway_kv_store WHERE namespace = 'scheduled_snapshot_readers' AND key = ?",
    ).run(lease);
  }
}

function isStaging(db: Database, id: string): boolean {
  const rows = db
    .query<
      { key: string; value_json: string; updated_at: number },
      [string, string]
    >(
      "SELECT key, value_json, updated_at FROM gateway_kv_store WHERE namespace = 'scheduled_snapshot_readers' AND key >= ? AND key < ?",
    )
    .all(id + "/", id + "0");
  for (const row of rows) {
    const owner = stateSchema.shape.owner
      .unwrap()
      .parse(JSON.parse(row.value_json));
    if (processIsRunning(owner, row.updated_at, Date.now())) return true;
    db.query(
      "DELETE FROM gateway_kv_store WHERE namespace = 'scheduled_snapshot_readers' AND key = ?",
    ).run(row.key);
  }
  return false;
}

function due(state: State, now: number): boolean {
  return (
    state.enabled &&
    state.nextRunAt !== null &&
    Date.parse(state.nextRunAt) <= now
  );
}

function recordVerified(
  db: Database,
  state: State,
  manifest: InstanceBackupManifest,
): void {
  const proof: ScheduledSnapshotReceipt = {
    id: manifest.id,
    checksumSha256: manifest.checksumSha256,
    snapshotBytes: manifest.snapshotBytes,
  };
  db.query(`INSERT INTO gateway_kv_store (namespace, key, value_json, updated_at)
    VALUES ('scheduled_snapshot_receipts', ?, ?, ?) ON CONFLICT(namespace, key) DO NOTHING`).run(
    proof.id,
    JSON.stringify(proof),
    Date.parse(manifest.createdAt),
  );
  state.lastSuccessfulBackupId = proof.id;
  state.retentionPendingFor =
    state.enabled && state.keepLastScheduled !== null ? proof.id : null;
  if (state.retentionPendingFor) state.lastRetention = null;
}

function retentionDue(state: State, now: number): boolean {
  return Boolean(
    state.retentionPendingFor &&
      state.enabled &&
      state.keepLastScheduled !== null &&
      state.lastAttempt?.status === "ready" &&
      (!state.lastRetention?.error ||
        now - Date.parse(state.lastRetention.checkedAt) >= 300_000),
  );
}

function pruneVerifiedSnapshots(
  db: Database,
  backups: BackupStore,
  now: number,
): void {
  const policy = read(db);
  const anchor = policy.retentionPendingFor;
  const keep = policy.keepLastScheduled;
  if (!anchor || keep === null || !retentionDue(policy, now)) return;
  const currentPolicy = () => {
    const current = read(db);
    return current.enabled &&
      current.keepLastScheduled === keep &&
      current.retentionPendingFor === anchor &&
      current.lastSuccessfulBackupId === anchor &&
      current.lastAttempt?.status === "ready"
      ? current
      : null;
  };
  let failure: string | null = null;
  let deferred = false;
  try {
    const rows = db
      .query<{ key: string; value_json: string }, []>(
        "SELECT key, value_json FROM gateway_kv_store WHERE namespace = 'scheduled_snapshot_receipts' ORDER BY updated_at DESC, key DESC",
      )
      .all();
    const receipts = rows.map((row) => {
      const proof = receiptSchema.parse(JSON.parse(row.value_json));
      if (proof.id !== row.key)
        throw new Error("Scheduled snapshot receipt ID mismatch");
      return proof;
    });
    const latest = receipts.find((proof) => proof.id === anchor);
    if (!latest) {
      throw new Error(
        "Latest verified scheduled recovery point is unavailable",
      );
    }
    let anchorChecked = false;
    let kept = 1;
    for (const proof of receipts) {
      if (proof.id === anchor) continue;
      const status = backups.scheduledSnapshotState(proof);
      if (status === "ready" && kept < keep) {
        kept++;
        continue;
      }
      if (!anchorChecked) {
        if (backups.scheduledSnapshotState(latest, true) !== "ready") {
          throw new Error(
            "Latest verified scheduled recovery point is unavailable",
          );
        }
        anchorChecked = true;
      }
      // An operator may have replaced the archived bytes without changing
      // their size. Only retire the bytes recorded by the scheduler.
      if (status !== "missing") backups.scheduledSnapshotState(proof, true);
      // Fence the filesystem change against a policy edit, a newer recovery
      // point, and competing workers. No database write lock is held while
      // hashing either recovery point or scanning the retained set.
      const active = db
        .transaction(() => {
          const current = currentPolicy();
          if (!current) return false;
          if (isStaging(db, proof.id)) {
            deferred = true;
            return true;
          }
          const removed = backups.retireScheduledSnapshot(proof);
          db.query(
            "DELETE FROM gateway_kv_store WHERE namespace = 'scheduled_snapshot_receipts' AND key = ?",
          ).run(proof.id);
          if (removed) {
            current.lastRetention = {
              checkedAt: new Date(now).toISOString(),
              removedCount: (current.lastRetention?.removedCount ?? 0) + 1,
              error: null,
            };
            save(db, current);
          }
          return true;
        })
        .immediate();
      if (!active) return;
    }
  } catch (error) {
    failure =
      error instanceof Error
        ? error.message
        : "Scheduled snapshot retention failed";
  }
  db.transaction(() => {
    const current = currentPolicy();
    if (!current) return;
    current.lastRetention = {
      checkedAt: new Date(now).toISOString(),
      removedCount: current.lastRetention?.removedCount ?? 0,
      error: failure,
    };
    if (failure === null && !deferred) current.retentionPendingFor = null;
    save(db, current);
  }).immediate();
}

export function backupScheduleNeedsWorker(
  db: Database,
  now = Date.now(),
): boolean {
  const state = read(db);
  if (state.lastAttempt?.status === "running")
    return !workerIsRunning(state, now);
  return due(state, now) || retentionDue(state, now);
}

/** Claim an occurrence before touching storage. Missed intervals coalesce.
 * A dead worker's reserved ID is never reused, including after a partial write. */
export function runDueBackupSchedule(
  db: Database,
  backups: BackupStore,
  now = Date.now(),
): void {
  if (retentionDue(read(db), now)) pruneVerifiedSnapshots(db, backups, now);
  let reconciled = false;
  const claim = db
    .transaction(() => {
      const state = read(db);
      if (state.lastAttempt?.status === "running") {
        if (workerIsRunning(state, now)) return;
        const attempt = state.lastAttempt;
        try {
          // A ready manifest is published only after snapshot verification.
          const manifest = backups.get(attempt.backupId);
          attempt.status = "ready";
          recordVerified(db, state, manifest);
          reconciled = true;
        } catch (error) {
          attempt.status = "interrupted";
          attempt.error =
            error instanceof Error &&
            "code" in error &&
            error.code === "BACKUP_NOT_FOUND"
              ? "Snapshot worker stopped before publishing a ready manifest."
              : "The interrupted snapshot's manifest could not be verified.";
        }
        attempt.finishedAt = new Date(now).toISOString();
        state.owner = null;
        save(db, state);
      }
      if (!due(state, now)) return;
      const backupId = "bkp_" + ulid();
      state.lastAttempt = {
        backupId,
        startedAt: new Date(now).toISOString(),
        finishedAt: null,
        status: "running",
        error: null,
      };
      state.owner = {
        hostname: hostname(),
        pid: process.pid,
        processStart: processStart(process.pid),
      };
      state.nextRunAt = new Date(
        now + state.intervalMinutes * 60_000,
      ).toISOString();
      save(db, state);
      return backupId;
    })
    .immediate();
  if (!claim) {
    if (reconciled) pruneVerifiedSnapshots(db, backups, now);
    return;
  }
  let errorMessage: string | null = null;
  let manifest: InstanceBackupManifest | undefined;
  try {
    manifest = backups.create(
      { scope: "instance", label: "Scheduled instance snapshot" },
      claim,
    );
  } catch (error) {
    errorMessage =
      error instanceof Error ? error.message : "Snapshot creation failed";
  }
  db.transaction(() => {
    const state = read(db);
    if (
      state.lastAttempt?.backupId !== claim ||
      state.lastAttempt.status !== "running"
    )
      return;
    state.lastAttempt.status = errorMessage === null ? "ready" : "failed";
    state.lastAttempt.error = errorMessage;
    state.lastAttempt.finishedAt = new Date().toISOString();
    if (manifest) recordVerified(db, state, manifest);
    state.owner = null;
    save(db, state);
  }).immediate();
  if (manifest) pruneVerifiedSnapshots(db, backups, now);
}
