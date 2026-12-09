/**
 * Workspace Backup, Restore, SQLite Integrity Gates, and Data Retention Service
 * (bd-96zfn, bd-2qmrc, bd-4gn6m)
 *
 * Provides:
 * - Pre-backup SQLite `PRAGMA integrity_check` verification and SHA-256 manifest checksums (bd-4gn6m)
 * - Workspace policy snapshots (safety settings, budgets, approval workflows and rules) (bd-96zfn)
 * - Fail-closed restore validation (refuses corrupt or tampered backups) (bd-4gn6m)
 * - Durable, reviewed retention batches for settled replay/job logs and opted-in
 *   audit records, while preserving session state and execution receipts (bd-2qmrc)
 */

import { createHash } from "node:crypto";
import { ulid } from "ulid";
import { z } from "zod";
import { auditLogs, db, sqlite } from "../db";
import { getCorrelationId } from "../middleware/correlation";
import {
  kvClearNamespace,
  kvDelete,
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
  actor?: string,
): RetentionPolicyConfig {
  const policy = RetentionPolicyConfigSchema.parse(input);
  return sqlite
    .transaction(() => {
      const revision = ulid();
      kvSet(retentionNamespace, "policy", { policy, revision }, required);
      auditRetention("policy", revision, { actor: actor ?? "local", policy });
      return policy;
    })
    .immediate();
}

const retentionNamespace = "data_retention_v1";
const retentionPlansNamespace = "data_retention_plans_v1";
const dayMs = 86_400_000;
export const retentionBatchLimit = 500;
const retentionPlanLifetimeMs = 15 * 60_000;
const retentionCategories = ["job_logs", "event_logs", "audit_events"] as const;
type RetentionCategory = (typeof retentionCategories)[number];
type RetentionCounts = Record<RetentionCategory, number>;

export const retentionProtectedStores = [
  "Session and agent records, checkpoints and dependency chains",
  "Job execution records, ownership receipts and cost accounting",
  "SSE events, webhook deliveries and event idempotency receipts",
  "Pending, blocked and quarantined WebSocket stream captures",
  "Retention policy changes and purge audit receipts",
];

export interface RetentionPreview {
  id: string;
  createdAt: string;
  expiresAt: string;
  policy: RetentionPolicyConfig;
  markedCount: number;
  markedCounts: RetentionCounts;
  eligibleCounts: RetentionCounts;
  protectedCounts: RetentionCounts;
  batchLimit: number;
  moreAvailable: boolean;
  protectedStores: string[];
  eventLogScope: "settled_websocket_replay";
  sessionPurgeSupported: false;
}

export interface RetentionPurgeResult {
  planId: string;
  purgedCount: number;
  purgedCounts: RetentionCounts;
  completedAt: string;
  auditReceiptId: string;
}

interface RetentionPlan {
  preview: RetentionPreview;
  revision: string;
  actor: string;
  candidates: Array<{ category: RetentionCategory; id: string; hash: string }>;
  result?: RetentionPurgeResult;
}

export class RetentionPlanError extends Error {}

function retentionState() {
  const stored = kvGet<unknown>(retentionNamespace, "policy", required);
  if (stored === undefined)
    return {
      policy: RetentionPolicyConfigSchema.parse({}),
      revision: "default",
    };
  return z
    .strictObject({
      policy: RetentionPolicyConfigSchema,
      revision: z.string().min(1),
    })
    .parse(stored);
}

export function getRetentionPolicy(): RetentionPolicyConfig {
  return retentionState().policy;
}

function auditRetention(
  action: "policy" | "purge",
  resource: string,
  metadata: Record<string, unknown>,
): string {
  const id = ulid();
  db.insert(auditLogs)
    .values({
      id,
      action: `retention.${action}`,
      resource,
      resourceType: "data_retention",
      outcome: "success",
      createdAt: new Date(),
      correlationId: getCorrelationId(),
      metadata,
    })
    .run();
  return id;
}

function emptyRetentionCounts(): RetentionCounts {
  return { job_logs: 0, event_logs: 0, audit_events: 0 };
}

function retentionSelection(
  category: RetentionCategory,
  policy: RetentionPolicyConfig,
  nowMs: number,
) {
  switch (category) {
    case "job_logs":
      return {
        table: "job_logs",
        from: "job_logs r JOIN jobs j ON j.id = r.job_id",
        time: "r.timestamp",
        cutoff: (nowMs - policy.jobLogTtlDays * dayMs) / 1000,
        guard:
          "j.status IN ('completed', 'failed', 'cancelled', 'timeout') AND j.completed_at < ? AND j.execution_owner IS NULL AND j.retry_next_at IS NULL",
      };
    case "event_logs":
      return {
        table: "ws_event_log",
        from: "ws_event_log r",
        time: "r.created_at",
        cutoff: (nowMs - policy.eventLogTtlDays * dayMs) / 1000,
        // Allow only known settled states; unknown future states remain protected.
        guard:
          "r.stream_capture_state IN ('not_requested', 'captured', 'discarded')",
      };
    case "audit_events":
      return {
        table: "audit_logs",
        from: "audit_logs r",
        time: "r.created_at",
        cutoff: (nowMs - policy.auditEventTtlDays * dayMs) / 1000,
        guard: policy.allowAuditPurge
          ? "r.action NOT LIKE 'retention.%'"
          : "0 = 1",
      };
  }
}

function selectionValues(
  category: RetentionCategory,
  cutoff: number,
): number[] {
  return category === "job_logs" ? [cutoff, cutoff] : [cutoff];
}

function retentionHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** Mark an exact, bounded candidate set. This never deletes application records. */
export function previewRetentionPurge(
  params: { nowMs?: number; actor?: string } = {},
): RetentionPreview {
  const nowMs = params.nowMs ?? Date.now();
  return sqlite
    .transaction(() => {
      const { policy, revision } = retentionState();
      const markedCounts = emptyRetentionCounts();
      const eligibleCounts = emptyRetentionCounts();
      const protectedCounts = emptyRetentionCounts();
      const candidates: RetentionPlan["candidates"] = [];
      for (const category of retentionCategories) {
        const { from, time, cutoff, guard } = retentionSelection(
          category,
          policy,
          nowMs,
        );
        const eligibleWhere = `${time} < ? AND ${guard}`;
        const values = selectionValues(category, cutoff);
        eligibleCounts[category] =
          sqlite
            .query<{ count: number }, number[]>(
              `SELECT count(*) AS count FROM ${from} WHERE ${eligibleWhere}`,
            )
            .get(...values)?.count ?? 0;
        const expiredCount =
          sqlite
            .query<{ count: number }, [number]>(
              `SELECT count(*) AS count FROM ${from} WHERE ${time} < ?`,
            )
            .get(cutoff)?.count ?? 0;
        protectedCounts[category] = expiredCount - eligibleCounts[category];
        const rows = sqlite
          .query<{ id: string }, Array<string | number>>(
            `SELECT r.* FROM ${from} WHERE ${eligibleWhere} ORDER BY ${time}, r.id LIMIT ?`,
          )
          .iterate(...values, retentionBatchLimit - candidates.length);
        for (const row of rows) {
          candidates.push({ category, id: row.id, hash: retentionHash(row) });
          markedCounts[category]++;
        }
      }
      const preview: RetentionPreview = {
        id: `ret_${ulid()}`,
        createdAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + retentionPlanLifetimeMs).toISOString(),
        policy,
        markedCount: candidates.length,
        markedCounts,
        eligibleCounts,
        protectedCounts,
        batchLimit: retentionBatchLimit,
        moreAvailable:
          Object.values(eligibleCounts).reduce((a, b) => a + b, 0) >
          candidates.length,
        protectedStores: [...retentionProtectedStores],
        eventLogScope: "settled_websocket_replay",
        sessionPurgeSupported: false,
      };
      // Plans contain bounded hashes, never log payloads. Keep at most 32 plans;
      // permanent purge receipts are independently retained in audit_logs.
      const previous = kvGetAll<RetentionPlan>(
        retentionPlansNamespace,
        required,
      );
      for (const entry of previous.slice(0, Math.max(0, previous.length - 31)))
        kvDelete(retentionPlansNamespace, entry.key, required);
      kvSet(
        retentionPlansNamespace,
        preview.id,
        {
          preview,
          revision,
          actor: params.actor ?? "local",
          candidates,
        } satisfies RetentionPlan,
        required,
      );
      return preview;
    })
    .immediate();
}

export function runRetentionPurgeJob(params: {
  planId: string;
  confirmation: "purge";
  nowMs?: number;
  actor?: string;
}): RetentionPurgeResult {
  return sqlite
    .transaction(() => {
      if (params.confirmation !== "purge")
        throw new RetentionPlanError("Explicit purge confirmation is required");
      const plan = kvGet<RetentionPlan>(
        retentionPlansNamespace,
        params.planId,
        required,
      );
      if (!plan)
        throw new RetentionPlanError(
          "Retention preview is unavailable; create a new preview",
        );
      if (plan.actor !== (params.actor ?? "local"))
        throw new RetentionPlanError(
          "Create a retention preview with the current operator account",
        );
      if (plan.result) return plan.result;
      const nowMs = params.nowMs ?? Date.now();
      const createdAtMs = Date.parse(plan.preview.createdAt);
      const expiresAtMs = Date.parse(plan.preview.expiresAt);
      if (
        !Number.isFinite(createdAtMs) ||
        !Number.isFinite(expiresAtMs) ||
        expiresAtMs - createdAtMs !== retentionPlanLifetimeMs ||
        plan.preview.id !== params.planId
      )
        throw new RetentionPlanError("Invalid stored retention preview");
      if (nowMs >= expiresAtMs)
        throw new RetentionPlanError(
          "Retention preview expired; create a new preview",
        );
      const state = retentionState();
      if (
        state.revision !== plan.revision ||
        retentionHash(state.policy) !== retentionHash(plan.preview.policy)
      )
        throw new RetentionPlanError(
          "Retention policy changed; create a new preview",
        );
      if (
        plan.candidates.length > retentionBatchLimit ||
        plan.candidates.length !== plan.preview.markedCount
      )
        throw new RetentionPlanError("Invalid stored retention preview");
      // SQLite's immediate transaction excludes writers between validation and deletion.
      // Reopening a job, changing a row, or changing capture state invalidates the batch.
      for (const candidate of plan.candidates) {
        if (!retentionCategories.includes(candidate.category))
          throw new RetentionPlanError("Invalid retention category");
        const { from, time, cutoff, guard } = retentionSelection(
          candidate.category,
          state.policy,
          createdAtMs,
        );
        const row = sqlite
          .query(
            `SELECT r.* FROM ${from} WHERE ${time} < ? AND ${guard} AND r.id = ?`,
          )
          .get(...selectionValues(candidate.category, cutoff), candidate.id);
        if (!row || retentionHash(row) !== candidate.hash)
          throw new RetentionPlanError(
            "Retention candidates changed; create a new preview. No records were purged",
          );
      }
      const purgedCounts = emptyRetentionCounts();
      for (const candidate of plan.candidates) {
        const { table } = retentionSelection(
          candidate.category,
          state.policy,
          nowMs,
        );
        const deleted = sqlite
          .query(`DELETE FROM ${table} WHERE id = ?`)
          .run(candidate.id);
        if (deleted.changes !== 1)
          throw new RetentionPlanError("Retention row changed during purge");
        purgedCounts[candidate.category]++;
      }
      const auditReceiptId = auditRetention("purge", plan.preview.id, {
        actor: params.actor ?? "local",
        policy: state.policy,
        revision: state.revision,
        candidateDigest: retentionHash(plan.candidates),
        purgedCounts,
      });
      const result: RetentionPurgeResult = {
        planId: plan.preview.id,
        purgedCount: plan.candidates.length,
        purgedCounts,
        completedAt: new Date(nowMs).toISOString(),
        auditReceiptId,
      };
      kvSet(
        retentionPlansNamespace,
        plan.preview.id,
        { ...plan, result },
        required,
      );
      return result;
    })
    .immediate();
}

export function clearBackupRestoreForTesting(): void {
  kvClearNamespace(backupNamespace);
  kvClearNamespace(retentionNamespace);
  kvClearNamespace(retentionPlansNamespace);
}
