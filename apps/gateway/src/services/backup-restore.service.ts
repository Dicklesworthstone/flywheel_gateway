/**
 * Workspace Backup, Restore, SQLite Integrity Gates, and Data Retention Service
 * (bd-96zfn, bd-2qmrc, bd-4gn6m)
 *
 * Provides:
 * - Pre-backup SQLite `PRAGMA integrity_check` verification and SHA-256 manifest checksums (bd-4gn6m)
 * - Workspace policy snapshots (safety settings, budgets, approval workflows and rules) (bd-96zfn)
 * - Fail-closed restore validation (refuses corrupt or tampered backups) (bd-4gn6m)
 * - Two-step mark-then-purge data retention policies for sessions, event logs, job logs,
 *   and protected audit records (bd-2qmrc)
 */

import { createHash } from "node:crypto";
import { ulid } from "ulid";
import { z } from "zod";
import { auditLogs, db, sqlite } from "../db";
import { getCorrelationId } from "../middleware/correlation";
import {
  kvClearNamespace,
  kvGet,
  kvGetAll,
  kvSet,
} from "./kv-persistence.service";
import {
  applyWorkspacePolicy,
  captureWorkspacePolicy,
  InvalidBackupError,
  validatePolicyForRecovery,
  WorkspacePolicySnapshotSchema,
} from "./workspace-policy-snapshot";

// ============================================================================
// Schemas & Types
// ============================================================================

export const CreateBackupInputSchema = z.object({
  workspaceId: z.string().min(1).default("default"),
  label: z.string().min(1).max(120).default("manual-backup"),
  configSnapshot: z.record(z.string(), z.unknown()).default({}),
  secretsSnapshot: z.record(z.string(), z.unknown()).default({}),
  eventLogCount: z.number().int().min(0).default(0),
  simulateCorruptIntegrity: z.boolean().default(false),
});

export const RetentionPolicyConfigSchema = z.object({
  sessionTtlDays: z.number().int().min(1).max(3650).default(30),
  eventLogTtlDays: z.number().int().min(1).max(3650).default(14),
  jobLogTtlDays: z.number().int().min(1).max(3650).default(30),
  auditEventTtlDays: z.number().int().min(30).max(3650).default(365),
  allowAuditPurge: z.boolean().default(false),
});

export type RetentionPolicyConfig = z.infer<typeof RetentionPolicyConfigSchema>;

const manifestFields = z.strictObject({
  formatVersion: z.literal(1),
  id: z.string().regex(/^bkp_[0-9A-HJKMNP-TV-Z]{26}$/),
  workspaceId: z.string().min(1),
  label: z.string().min(1).max(120),
  integrityCheck: z.enum(["ok", "corrupt"]),
  sqliteIntegrityDetail: z.string(),
  createdAt: z.iso.datetime(),
  payload: z.strictObject({
    configSnapshot: WorkspacePolicySnapshotSchema,
    redactedSecrets: z.record(z.string(), z.literal("[REMOVED]")),
    eventLogCount: z.literal(0),
  }),
});
export const BackupArchiveSchema = manifestFields.extend({
  checksumSha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type BackupManifest = z.infer<typeof BackupArchiveSchema>;

export const backupArchiveMaxBytes = 4 * 1024 * 1024;
const backupNamespace = "workspace_policy_backups_v1";
const required = { required: true };
export { InvalidBackupError };

function auditBackup(
  action: "create" | "import" | "restore",
  manifest: BackupManifest,
  actor?: string,
) {
  db.insert(auditLogs)
    .values({
      id: ulid(),
      action: `backup.${action}`,
      resource: manifest.id,
      resourceType: "workspace_backup",
      outcome: "success",
      createdAt: new Date(),
      correlationId: getCorrelationId(),
      metadata: { workspaceId: manifest.workspaceId, actor: actor ?? "local" },
    })
    .run();
}

export interface RetentionSubjectRow {
  id: string;
  category: "sessions" | "event_logs" | "job_logs" | "audit_events";
  createdAtMs: number;
  markedForDeletionAtMs?: number;
}

// ============================================================================
// State Stores
// ============================================================================

const retentionRowsStore = new Map<string, RetentionSubjectRow>();
let currentRetentionPolicy: RetentionPolicyConfig =
  RetentionPolicyConfigSchema.parse({});

// ============================================================================
// SQLite Integrity Check & Backup/Restore (bd-4gn6m, bd-96zfn)
// ============================================================================

export function runSqliteIntegrityCheck(simulateCorrupt: boolean = false): {
  status: "ok" | "corrupt";
  detail: string;
} {
  if (simulateCorrupt) {
    return {
      status: "corrupt",
      detail: "Simulated PRAGMA integrity_check corruption error",
    };
  }
  try {
    const row = sqlite.query("PRAGMA integrity_check").get() as
      | { integrity_check?: string }
      | undefined;
    const msg = row?.integrity_check ?? "No SQLite integrity result";
    return {
      status: msg.toLowerCase() === "ok" ? "ok" : "corrupt",
      detail: msg,
    };
  } catch (err) {
    return {
      status: "corrupt",
      detail: err instanceof Error ? err.message : "integrity_check failed",
    };
  }
}

function checksum(fields: z.infer<typeof manifestFields>): string {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

function verifyArchive(input: unknown, workspaceId?: string): BackupManifest {
  const parsed = BackupArchiveSchema.safeParse(input);
  if (!parsed.success)
    throw new InvalidBackupError(
      "Invalid or unsupported workspace backup format",
    );
  const { checksumSha256, ...fields } = parsed.data;
  if (fields.integrityCheck !== "ok" || fields.sqliteIntegrityDetail !== "ok") {
    throw new InvalidBackupError("Backup failed SQLite integrity check");
  }
  if (checksum(fields) !== checksumSha256)
    throw new InvalidBackupError("Backup manifest SHA-256 checksum mismatch");
  if (workspaceId !== undefined && workspaceId !== fields.workspaceId) {
    throw new InvalidBackupError("Backup belongs to a different workspace");
  }
  validatePolicyForRecovery(fields.payload.configSnapshot);
  return parsed.data;
}

export function createWorkspaceBackup(
  input: z.input<typeof CreateBackupInputSchema> = {},
  actor?: string,
): BackupManifest {
  const parsed = CreateBackupInputSchema.parse(input);
  return sqlite
    .transaction(() => {
      const integrity = runSqliteIntegrityCheck(
        parsed.simulateCorruptIntegrity,
      );
      const fields: z.infer<typeof manifestFields> = {
        formatVersion: 1,
        id: `bkp_${ulid()}`,
        workspaceId: parsed.workspaceId,
        label: parsed.label,
        integrityCheck: integrity.status,
        sqliteIntegrityDetail: integrity.detail,
        createdAt: new Date().toISOString(),
        payload: {
          configSnapshot: captureWorkspacePolicy(parsed.workspaceId),
          redactedSecrets: Object.fromEntries(
            Object.keys(parsed.secretsSnapshot).map((key) => [
              key,
              "[REMOVED]" as const,
            ]),
          ),
          eventLogCount: 0,
        },
      };
      const manifest = { ...fields, checksumSha256: checksum(fields) };
      if (Buffer.byteLength(JSON.stringify(manifest)) > backupArchiveMaxBytes) {
        throw new InvalidBackupError(
          "Workspace policy backup exceeds the 4 MiB archive limit",
        );
      }
      kvSet(backupNamespace, manifest.id, manifest, required);
      auditBackup("create", manifest, actor);
      return manifest;
    })
    .immediate();
}

export function listWorkspaceBackups(workspaceId?: string): BackupManifest[] {
  return kvGetAll<BackupManifest>(backupNamespace, required)
    .map((row) => row.value)
    .filter(
      (backup) =>
        workspaceId === undefined || backup.workspaceId === workspaceId,
    )
    .sort((a, b) => b.id.localeCompare(a.id));
}

export function exportWorkspaceBackup(id: string): BackupManifest | undefined {
  const manifest = kvGet<BackupManifest>(backupNamespace, id, required);
  if (!manifest) return undefined;
  if (manifest.id !== id)
    throw new InvalidBackupError("Backup identifier mismatch");
  return verifyArchive(manifest);
}

export function importWorkspaceBackup(
  workspaceId: string,
  archive: unknown,
  actor?: string,
): BackupManifest {
  const manifest = verifyArchive(archive, workspaceId);
  return sqlite
    .transaction(() => {
      const existing = kvGet<BackupManifest>(
        backupNamespace,
        manifest.id,
        required,
      );
      if (existing) {
        if (
          verifyArchive(existing, workspaceId).checksumSha256 !==
          manifest.checksumSha256
        ) {
          throw new InvalidBackupError(
            "A different backup already uses this identifier",
          );
        }
        return manifest;
      }
      kvSet(backupNamespace, manifest.id, manifest, required);
      auditBackup("import", manifest, actor);
      return manifest;
    })
    .immediate();
}

export function restoreWorkspaceBackup(
  backupId: string,
  options?: {
    workspaceId?: string | undefined;
    tamperPayloadForTest?: boolean | undefined;
  },
  actor?: string,
): {
  restored: boolean;
  backupId: string;
  integrityVerified: boolean;
  reason: string;
  restoredPayload?: BackupManifest["payload"];
} {
  try {
    return sqlite
      .transaction(() => {
        const manifest = kvGet<BackupManifest>(
          backupNamespace,
          backupId,
          required,
        );
        if (!manifest)
          throw new InvalidBackupError(`Backup not found: ${backupId}`);
        if (manifest.id !== backupId)
          throw new InvalidBackupError("Backup identifier mismatch");
        if (options?.tamperPayloadForTest) manifest.label += "!";
        const verified = verifyArchive(manifest, options?.workspaceId);
        applyWorkspacePolicy(
          verified.workspaceId,
          verified.payload.configSnapshot,
        );
        if (runSqliteIntegrityCheck().status !== "ok")
          throw new InvalidBackupError(
            "Restored database failed SQLite integrity check",
          );
        auditBackup("restore", verified, actor);
        return {
          restored: true,
          backupId,
          integrityVerified: true,
          reason: "Workspace safety policies restored",
          restoredPayload: verified.payload,
        };
      })
      .immediate();
  } catch (error) {
    return {
      restored: false,
      backupId,
      integrityVerified: false,
      reason:
        error instanceof Error
          ? error.message
          : "Workspace policy restore failed",
    };
  }
}

// ============================================================================
// Data Retention Policies & Two-Step Purge Job (bd-2qmrc)
// ============================================================================

export function configureRetentionPolicy(
  input: z.input<typeof RetentionPolicyConfigSchema>,
): RetentionPolicyConfig {
  currentRetentionPolicy = RetentionPolicyConfigSchema.parse(input);
  return currentRetentionPolicy;
}

export function seedRetentionRowForTesting(row: RetentionSubjectRow): void {
  retentionRowsStore.set(row.id, row);
}

export function runRetentionPurgeJob(params?: {
  nowMs?: number;
  twoStepFinalize?: boolean;
}): {
  markedCount: number;
  purgedCount: number;
  protectedAuditCount: number;
  remainingCount: number;
} {
  const nowMs = params?.nowMs ?? Date.now();
  const finalize = params?.twoStepFinalize ?? true;
  const dayMs = 24 * 60 * 60 * 1000;

  let markedCount = 0;
  let purgedCount = 0;
  let protectedAuditCount = 0;

  for (const [id, row] of retentionRowsStore.entries()) {
    const ttlDays =
      row.category === "sessions"
        ? currentRetentionPolicy.sessionTtlDays
        : row.category === "event_logs"
          ? currentRetentionPolicy.eventLogTtlDays
          : row.category === "job_logs"
            ? currentRetentionPolicy.jobLogTtlDays
            : currentRetentionPolicy.auditEventTtlDays;

    const expired = nowMs - row.createdAtMs > ttlDays * dayMs;
    if (!expired) continue;

    // Never delete critical audit/security records unless explicitly configured
    if (
      row.category === "audit_events" &&
      !currentRetentionPolicy.allowAuditPurge
    ) {
      protectedAuditCount++;
      continue;
    }

    if (row.markedForDeletionAtMs === undefined) {
      row.markedForDeletionAtMs = nowMs;
      markedCount++;
    }

    if (finalize && row.markedForDeletionAtMs !== undefined) {
      retentionRowsStore.delete(id);
      purgedCount++;
    }
  }

  return {
    markedCount,
    purgedCount,
    protectedAuditCount,
    remainingCount: retentionRowsStore.size,
  };
}

export function clearBackupRestoreForTesting(): void {
  kvClearNamespace(backupNamespace);
  retentionRowsStore.clear();
  currentRetentionPolicy = RetentionPolicyConfigSchema.parse({});
}
