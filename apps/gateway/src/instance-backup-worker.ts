import { sqlite } from "./db";
import { productionBackupService } from "./services/instance-backup.service";
import { runDueBackupSchedule } from "./services/instance-backup-schedule";
import {
  backupWorkerFailure,
  executeManualBackup,
} from "./services/instance-backup-worker-client";

if (process.argv[2] === undefined) {
  runDueBackupSchedule(sqlite, productionBackupService());
} else if (process.argv[2] === "manual") {
  try {
    const result = executeManualBackup(JSON.parse(await Bun.stdin.text()));
    process.stdout.write(JSON.stringify(result));
  } catch (error) {
    process.stdout.write(JSON.stringify(backupWorkerFailure(error)));
  }
} else {
  throw new Error("Unknown instance backup worker operation");
}
