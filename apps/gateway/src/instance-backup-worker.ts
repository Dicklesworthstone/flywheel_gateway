import { sqlite } from "./db";
import { productionBackupService } from "./services/instance-backup.service";
import { runDueBackupSchedule } from "./services/instance-backup-schedule";

runDueBackupSchedule(sqlite, productionBackupService());
