/**
 * Backups, Incremental Checkpoints, Checkpoint Diffs, Safety Simulator,
 * Bead Dependency Graph, and Audit Query Builder Routes
 * (bd-96zfn, bd-2qmrc, bd-4gn6m, bd-1qxhc, bd-qby4w, bd-1b6lz, bd-1ouud, bd-1jv2y)
 */

import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { requireAdminMiddleware } from "../middleware/auth";
import {
  backupArchiveMaxBytes,
  CreateBackupInputSchema,
  configureRetentionPolicy,
  createWorkspaceBackup,
  exportWorkspaceBackup,
  getRetentionPolicy,
  InvalidBackupError,
  importWorkspaceBackup,
  listWorkspaceBackups,
  previewRetentionPurge,
  RetentionPlanError,
  RetentionPolicyConfigSchema,
  restoreWorkspaceBackup,
  runRetentionPurgeJob,
} from "../services/backup-restore.service";
import {
  CheckpointIdConflictError,
  CheckpointStateInputSchema,
  computeCheckpointDiff,
  createIncrementalCheckpoint,
  reconstructCheckpointState,
} from "../services/checkpoint-delta.service";
import {
  AuditQuerySpecSchema,
  BeadGraphInputNodeSchema,
  buildBeadDependencyGraph,
  executeAuditQuery,
  getSafetySimulationMetrics,
  listSafetyPolicyRules,
  saveAuditQuery,
  simulateSafetyPolicy,
} from "../services/ops-analytics.service";
import {
  sendCreated,
  sendError,
  sendList,
  sendNotFound,
  sendResource,
  sendValidationError,
} from "../utils/response";
import { transformZodError } from "../utils/validation";

const backups = new Hono();
backups.use("*", requireAdminMiddleware());

// ============================================================================
// Backups, Restore & Retention (bd-96zfn, bd-2qmrc, bd-4gn6m)
// ============================================================================

backups.get("/", (c) => {
  const workspaceId = c.req.query("workspaceId");
  const items = listWorkspaceBackups(workspaceId);
  return sendList(c, items, { total: items.length });
});

backups.post("/", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = CreateBackupInputSchema.omit({
    simulateCorruptIntegrity: true,
  }).safeParse(body);
  if (!parsed.success) {
    return sendValidationError(c, transformZodError(parsed.error));
  }
  try {
    const manifest = createWorkspaceBackup(parsed.data, c.get("auth")?.userId);
    return sendCreated(
      c,
      "workspace_backup",
      manifest,
      `/backups/${manifest.id}/export`,
    );
  } catch (error) {
    if (error instanceof InvalidBackupError)
      return sendError(c, "INVALID_REQUEST", error.message, 400);
    throw error;
  }
});

backups.get("/:id/export", (c) => {
  try {
    const manifest = exportWorkspaceBackup(c.req.param("id"));
    if (!manifest)
      return sendNotFound(c, "workspace_backup", c.req.param("id"));
    c.header(
      "Content-Disposition",
      `attachment; filename="${manifest.id}.json"`,
    );
    c.header("Cache-Control", "no-store");
    return c.json(manifest);
  } catch (error) {
    if (error instanceof InvalidBackupError)
      return sendError(c, "INVALID_REQUEST", error.message, 400);
    throw error;
  }
});

backups.post(
  "/import",
  bodyLimit({ maxSize: backupArchiveMaxBytes }),
  async (c) => {
    const workspaceId = c.req.query("workspaceId");
    if (!workspaceId)
      return sendError(
        c,
        "INVALID_REQUEST",
        "Select the target workspaceId before importing",
        400,
      );
    const archive = await c.req.json().catch(() => null);
    try {
      const manifest = importWorkspaceBackup(
        workspaceId,
        archive,
        c.get("auth")?.userId,
      );
      return sendCreated(
        c,
        "workspace_backup",
        manifest,
        `/backups/${manifest.id}/export`,
      );
    } catch (error) {
      if (error instanceof InvalidBackupError)
        return sendError(c, "INVALID_REQUEST", error.message, 400);
      throw error;
    }
  },
);

backups.post("/:id/restore", async (c) => {
  const id = c.req.param("id");
  const text = await c.req.text();
  let body: unknown = {};
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      return sendError(c, "INVALID_REQUEST", "Invalid restore body", 400);
    }
  }
  const options = z
    .object({ workspaceId: z.string().min(1).optional() })
    .safeParse(body);
  if (!options.success)
    return sendValidationError(c, transformZodError(options.error));
  const res = restoreWorkspaceBackup(id, options.data, c.get("auth")?.userId);
  if (!res.restored) {
    return sendError(c, "INVALID_REQUEST", res.reason, 400);
  }
  return sendResource(c, "workspace_restore", res);
});

backups.get("/retention/policy", (c) => {
  return sendResource(c, "retention_policy", getRetentionPolicy());
});

backups.put("/retention/policy", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = RetentionPolicyConfigSchema.safeParse(body);
  if (!parsed.success) {
    return sendValidationError(c, transformZodError(parsed.error));
  }
  const policy = configureRetentionPolicy(parsed.data, c.get("auth")?.userId);
  return sendResource(c, "retention_policy", policy);
});

backups.post("/retention/preview", (c) => {
  return sendResource(
    c,
    "retention_preview",
    previewRetentionPurge({ actor: c.get("auth")?.userId }),
  );
});

backups.post("/retention/purge", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = z
    .strictObject({
      planId: z.string().regex(/^ret_[0-9A-HJKMNP-TV-Z]{26}$/),
      confirmation: z.literal("purge"),
    })
    .safeParse(body);
  if (!parsed.success)
    return sendValidationError(c, transformZodError(parsed.error));
  try {
    const result = runRetentionPurgeJob({
      ...parsed.data,
      actor: c.get("auth")?.userId,
    });
    return sendResource(c, "retention_purge_result", result);
  } catch (error) {
    if (error instanceof RetentionPlanError)
      return sendError(c, "RETENTION_PLAN_CONFLICT", error.message, 409);
    throw error;
  }
});

// ============================================================================
// Incremental Checkpoint Streaming & Checkpoint Diff Viewer (bd-1qxhc, bd-qby4w)
// ============================================================================

backups.post("/checkpoints", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = CheckpointStateInputSchema.safeParse(body);
  if (!parsed.success) {
    return sendValidationError(c, transformZodError(parsed.error));
  }
  try {
    const chk = createIncrementalCheckpoint(parsed.data);
    return sendCreated(
      c,
      "incremental_checkpoint",
      chk,
      `/backups/checkpoints/${encodeURIComponent(chk.id)}`,
    );
  } catch (error) {
    if (error instanceof CheckpointIdConflictError)
      return sendError(c, "CHECKPOINT_ALREADY_EXISTS", error.message, 409);
    throw error;
  }
});

backups.get("/checkpoints/:id", (c) => {
  const id = c.req.param("id");
  const state = reconstructCheckpointState(id);
  if (!state) return sendNotFound(c, "checkpoint", id);
  return sendResource(c, "checkpoint_state", state);
});

backups.get("/checkpoints/:id/diff/:otherId", (c) => {
  const id = c.req.param("id");
  const otherId = c.req.param("otherId");
  const diff = computeCheckpointDiff(id, otherId);
  if (!diff) return sendNotFound(c, "checkpoint_diff", `${id}..${otherId}`);
  return sendResource(c, "checkpoint_diff", diff);
});

// ============================================================================
// Safety Policy Simulator (bd-1b6lz)
// ============================================================================

backups.get("/safety-simulator/rules", (c) => {
  return sendResource(c, "safety_policy_rules", listSafetyPolicyRules());
});

backups.post("/safety-simulator/simulate", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    command?: string;
    codeSnippet?: string;
  };
  const result = simulateSafetyPolicy(body);
  return sendResource(c, "safety_simulation", result);
});

backups.get("/safety-simulator/metrics", (c) => {
  return sendResource(
    c,
    "safety_simulation_metrics",
    getSafetySimulationMetrics(),
  );
});

// ============================================================================
// Bead Dependency Graph Visualization (bd-1ouud)
// ============================================================================

backups.post("/bead-graph", async (c) => {
  const body = await c.req.json().catch(() => null);
  const schema = z.object({
    nodes: z.array(BeadGraphInputNodeSchema).min(1),
  });
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return sendValidationError(c, transformZodError(parsed.error));
  }
  const graph = buildBeadDependencyGraph(parsed.data.nodes);
  return sendResource(c, "bead_dependency_graph", graph);
});

// ============================================================================
// Audit Log Query Builder (bd-1jv2y)
// ============================================================================

backups.post("/audit-queries/save", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = AuditQuerySpecSchema.safeParse(body);
  if (!parsed.success) {
    return sendValidationError(c, transformZodError(parsed.error));
  }
  const saved = saveAuditQuery(parsed.data);
  return sendCreated(c, "saved_audit_query", saved, `/backups/audit-queries`);
});

backups.post("/audit-queries/execute", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const parsed = AuditQuerySpecSchema.safeParse(body);
  if (!parsed.success) {
    return sendValidationError(c, transformZodError(parsed.error));
  }
  const format = c.req.query("format") === "csv" ? "csv" : "json";
  const result = executeAuditQuery(parsed.data, format);
  return sendResource(c, "audit_query_result", result);
});

export { backups };
