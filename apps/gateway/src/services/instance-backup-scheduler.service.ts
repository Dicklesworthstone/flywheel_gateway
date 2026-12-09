import { sqlite } from "../db";
import { productionBackupService } from "./instance-backup.service";
import { backupScheduleNeedsWorker, runDueBackupSchedule } from "./instance-backup-schedule";
import { logger } from "./logger";
import { instanceBackupWorkerPath } from "./instance-backup-worker-client";

let timer: ReturnType<typeof setInterval> | undefined;
let activeWorker: Promise<void> | undefined;

async function dispatch(): Promise<void> {
  if (!backupScheduleNeedsWorker(sqlite)) return;
  if (sqlite.filename === ":memory:") {
    runDueBackupSchedule(sqlite, productionBackupService());
    return;
  }
  // The dedicated child performs integrity checks, VACUUM and SHA-256 away
  // from the HTTP event loop. Competing children claim the interval in SQLite.
  const child = Bun.spawn([process.execPath, instanceBackupWorkerPath()], {
    env: { ...process.env, DB_FILE_NAME: sqlite.filename, DB_AUTO_MIGRATE: "false" },
    stdout: "ignore",
    stderr: "inherit",
  });
  const code = await child.exited;
  if (code !== 0) throw new Error("Instance snapshot worker exited with code " + code);
}

export function startInstanceBackupScheduler(): void {
  if (timer) return;
  const tick = () => {
    if (activeWorker) return;
    activeWorker = dispatch()
      .catch((error) => logger.error({ error }, "Scheduled instance snapshot worker failed"))
      .finally(() => { activeWorker = undefined; });
  };
  timer = setInterval(tick, 30_000);
  timer.unref();
  tick();
}

export async function stopInstanceBackupScheduler(): Promise<void> {
  if (timer) clearInterval(timer);
  timer = undefined;
  await activeWorker;
}
