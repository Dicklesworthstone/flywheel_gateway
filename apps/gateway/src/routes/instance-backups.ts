/**
 * Administrator-only protected instance snapshots and staged database recovery.
 * Existing workspace policy archives remain under /backups.
 */
import { type Context, Hono } from "hono";
import { z } from "zod";
import { sqlite } from "../db";
import { type AuthContext, requireAdminMiddleware } from "../middleware/auth";
import { audit } from "../services/audit";
import {
  CreateInstanceBackupSchema,
  getInstanceBackup,
  InstanceBackupError,
  listInstanceBackups,
  listStagedRecoveries,
  StageIdSchema,
  StageInstanceBackupSchema,
} from "../services/instance-backup.service";
import { runManualBackup } from "../services/instance-backup-worker-client";
import {
  BackupSchedulePolicy,
  getBackupSchedule,
  updateBackupSchedule,
} from "../services/instance-backup-schedule";
import {
  sendCreated,
  sendError,
  sendList,
  sendResource,
  sendValidationError,
} from "../utils/response";
import { transformZodError } from "../utils/validation";

const instanceBackups = new Hono<{ Variables: { auth: AuthContext } }>();
instanceBackups.use("*", requireAdminMiddleware());
instanceBackups.onError((error, c) => {
  if (error instanceof InstanceBackupError) {
    return sendError(c, "INVALID_REQUEST", error.message, error.status, {
      details: { code: error.code },
    });
  }
  throw error;
});

function recordBackupAudit(
  c: Context<{ Variables: { auth: AuthContext } }>,
  action:
    | "backup.create"
    | "backup.stage"
    | "backup.schedule"
    | "backup.verify_stage",
  resource: string,
  outcome: "success" | "failure",
  metadata: Record<string, unknown>,
): void {
  const auth = c.get("auth");
  audit({
    action,
    resource,
    resourceType: "instance_backup",
    outcome,
    metadata: {
      actorId: auth?.userId ?? auth?.apiKeyId ?? "local-admin",
      scope: "instance",
      ...metadata,
    },
  });
}

instanceBackups.get("/", (c) => {
  const parsed = z
    .object({ scope: z.literal("instance").optional() })
    .strict()
    .safeParse(c.req.query());
  if (!parsed.success)
    return sendValidationError(c, transformZodError(parsed.error));
  const items = listInstanceBackups();
  return sendList(c, items, { total: items.length });
});

instanceBackups.get("/schedule", (c) =>
  sendResource(c, "instance_backup_schedule", getBackupSchedule(sqlite)),
);

instanceBackups.put("/schedule", async (c) => {
  const parsed = BackupSchedulePolicy.safeParse(
    await c.req.json().catch(() => null),
  );
  if (!parsed.success)
    return sendValidationError(c, transformZodError(parsed.error));
  const schedule = updateBackupSchedule(sqlite, parsed.data);
  recordBackupAudit(c, "backup.schedule", "instance", "success", parsed.data);
  return sendResource(c, "instance_backup_schedule", schedule);
});

instanceBackups.get("/staged", (c) => {
  const query = z
    .object({
      limit: z.coerce.number().int().min(1).max(100).default(50),
      startingAfter: StageIdSchema.optional(),
    })
    .strict()
    .safeParse(c.req.query());
  if (!query.success)
    return sendValidationError(c, transformZodError(query.error));
  const { items, ...pagination } = listStagedRecoveries(
    query.data.limit,
    query.data.startingAfter,
  );
  return sendList(c, items, pagination);
});

instanceBackups.post("/staged/:id/verify", async (c) => {
  const id = c.req.param("id");
  const checkedId = StageIdSchema.safeParse(id);
  if (!checkedId.success)
    return sendValidationError(c, transformZodError(checkedId.error));
  const input =
    c.req.raw.body === null ? {} : await c.req.json().catch(() => null);
  const parsed = StageInstanceBackupSchema.safeParse(input);
  if (!parsed.success)
    return sendValidationError(c, transformZodError(parsed.error));
  try {
    const result = await runManualBackup({ operation: "verify", stageId: id });
    recordBackupAudit(c, "backup.verify_stage", id, "success", {
      backupId: result.backupId,
      checksumSha256: result.checksumSha256,
    });
    return sendResource(c, "staged_database_recovery", result);
  } catch (error) {
    recordBackupAudit(c, "backup.verify_stage", id, "failure", {
      code:
        error instanceof InstanceBackupError
          ? error.code
          : "BACKUP_OPERATION_FAILED",
    });
    throw error;
  }
});

instanceBackups.get("/:id", (c) => {
  return sendResource(
    c,
    "instance_backup",
    getInstanceBackup(c.req.param("id")),
  );
});

instanceBackups.post("/", async (c) => {
  const parsed = CreateInstanceBackupSchema.safeParse(
    await c.req.json().catch(() => null),
  );
  if (!parsed.success)
    return sendValidationError(c, transformZodError(parsed.error));
  try {
    const manifest = await runManualBackup({
      operation: "create",
      input: parsed.data,
    });
    recordBackupAudit(c, "backup.create", manifest.id, "success", {
      snapshotBytes: manifest.snapshotBytes,
      checksumSha256: manifest.checksumSha256,
      storage: manifest.storage,
      containsPrivateData: true,
    });
    const location = "/instance-backups/" + manifest.id;
    c.header("Location", location);
    return sendCreated(c, "instance_backup", manifest, location);
  } catch (error) {
    recordBackupAudit(c, "backup.create", "instance", "failure", {
      code:
        error instanceof InstanceBackupError
          ? error.code
          : "BACKUP_OPERATION_FAILED",
    });
    throw error;
  }
});

instanceBackups.post("/:id/restore", async (c) => {
  const id = c.req.param("id");
  const parsed = StageInstanceBackupSchema.safeParse(
    await c.req.json().catch(() => null),
  );
  if (!parsed.success)
    return sendValidationError(c, transformZodError(parsed.error));
  try {
    const result = await runManualBackup({ operation: "stage", backupId: id });
    recordBackupAudit(c, "backup.stage", id, "success", {
      stageId: result.stageId,
      activated: false,
      checksumSha256: result.checksumSha256,
      quarantined: result.quarantine.quarantined,
    });
    return sendResource(c, "staged_database_recovery", result);
  } catch (error) {
    recordBackupAudit(c, "backup.stage", id, "failure", {
      activated: false,
      code:
        error instanceof InstanceBackupError
          ? error.code
          : "BACKUP_OPERATION_FAILED",
    });
    throw error;
  }
});

export { instanceBackups };
