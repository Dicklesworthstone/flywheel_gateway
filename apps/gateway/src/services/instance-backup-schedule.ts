import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { ulid } from "ulid";
import { z } from "zod";
import type { InstanceBackupService } from "./instance-backup.service";

export const BackupSchedulePolicy = z.object({
  enabled: z.boolean(),
  intervalMinutes: z.number().int().min(15).max(10080),
}).strict();

const stateSchema = BackupSchedulePolicy.extend({
  nextRunAt: z.string().datetime().nullable(),
  lastAttempt: z.object({
    backupId: z.string().regex(/^bkp_[0-9A-HJKMNP-TV-Z]{26}$/),
    startedAt: z.string().datetime(),
    finishedAt: z.string().datetime().nullable(),
    status: z.enum(["running", "ready", "failed", "interrupted"]),
    error: z.string().nullable(),
  }).nullable(),
  lastSuccessfulBackupId: z.string().nullable(),
  owner: z.object({
    hostname: z.string(),
    pid: z.number().int().positive(),
    processStart: z.string().nullable().optional(),
  }).nullable(),
});
type State = z.infer<typeof stateSchema>;

function read(db: Database): State {
  const row = db.query<{ value_json: string }, []>(
    "SELECT value_json FROM gateway_kv_store WHERE namespace = 'instance_backups' AND key = 'schedule'",
  ).get();
  if (row) return stateSchema.parse(JSON.parse(row.value_json));
  return {
    enabled: false,
    intervalMinutes: 1440,
    nextRunAt: null,
    lastAttempt: null,
    lastSuccessfulBackupId: null,
    owner: null,
  };
}

function save(db: Database, state: State): void {
  db.query(`INSERT INTO gateway_kv_store (namespace, key, value_json, updated_at)
    VALUES ('instance_backups', 'schedule', ?, ?)
    ON CONFLICT(namespace, key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at`)
    .run(JSON.stringify(state), Date.now());
}

function publicState({ owner: _owner, ...state }: State) {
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
  return db.transaction(() => {
    const state = read(db);
    if (state.enabled !== policy.enabled || state.intervalMinutes !== policy.intervalMinutes) {
      Object.assign(state, policy);
      state.nextRunAt = policy.enabled
        ? new Date(now + policy.intervalMinutes * 60_000).toISOString()
        : null;
      save(db, state);
    }
    return publicState(state);
  }).immediate();
}

// The staging transaction operates on a copy. Keep its historical receipts,
// but the original worker and pending clock do not belong to this instance.
export function quarantineBackupSchedule(db: Database): number {
  const state = read(db);
  if (!state.enabled && !state.owner) return 0;
  state.enabled = false;
  state.nextRunAt = null;
  if (state.lastAttempt?.status === "running") {
    state.lastAttempt.status = "interrupted";
    state.lastAttempt.error = "Recovered from snapshot. Review the original worker and snapshot directory.";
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
  const recent = now - Date.parse(state.lastAttempt.startedAt) < 86_400_000;
  if (state.owner.hostname !== hostname()) return recent;
  try {
    process.kill(state.owner.pid, 0);
    const start = state.owner.processStart ? processStart(state.owner.pid) : null;
    return start ? start === state.owner.processStart : recent;
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH");
  }
}

function due(state: State, now: number): boolean {
  return state.enabled && state.nextRunAt !== null && Date.parse(state.nextRunAt) <= now;
}

export function backupScheduleNeedsWorker(db: Database, now = Date.now()): boolean {
  const state = read(db);
  if (state.lastAttempt?.status === "running") return !workerIsRunning(state, now);
  return due(state, now);
}

/** Claim an occurrence before touching storage. Missed intervals coalesce.
 * A dead worker's reserved ID is never reused, including after a partial write. */
export function runDueBackupSchedule(
  db: Database,
  backups: Pick<InstanceBackupService, "get" | "create">,
  now = Date.now(),
): void {
  const claim = db.transaction(() => {
    const state = read(db);
    if (state.lastAttempt?.status === "running") {
      if (workerIsRunning(state, now)) return;
      const attempt = state.lastAttempt;
      try {
        // A ready manifest is published only after snapshot verification.
        backups.get(attempt.backupId);
        attempt.status = "ready";
        state.lastSuccessfulBackupId = attempt.backupId;
      } catch (error) {
        attempt.status = "interrupted";
        attempt.error = error instanceof Error && "code" in error && error.code === "BACKUP_NOT_FOUND"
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
      backupId, startedAt: new Date(now).toISOString(), finishedAt: null, status: "running", error: null,
    };
    state.owner = { hostname: hostname(), pid: process.pid, processStart: processStart(process.pid) };
    state.nextRunAt = new Date(now + state.intervalMinutes * 60_000).toISOString();
    save(db, state);
    return backupId;
  }).immediate();
  if (!claim) return;
  let errorMessage: string | null = null;
  try {
    backups.create({ scope: "instance", label: "Scheduled instance snapshot" }, claim);
  } catch (error) {
    errorMessage = error instanceof Error ? error.message : "Snapshot creation failed";
  }
  db.transaction(() => {
    const state = read(db);
    if (state.lastAttempt?.backupId !== claim || state.lastAttempt.status !== "running") return;
    state.lastAttempt.status = errorMessage === null ? "ready" : "failed";
    state.lastAttempt.error = errorMessage;
    state.lastAttempt.finishedAt = new Date().toISOString();
    if (errorMessage === null) state.lastSuccessfulBackupId = claim;
    state.owner = null;
    save(db, state);
  }).immediate();
}
