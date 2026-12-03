/**
 * Conflict Routes - REST API endpoints for conflict detection and management.
 *
 * Provides endpoints for:
 * - Listing active conflicts and history
 * - Getting conflict details
 * - Resolving conflicts
 * - Triggering conflict detection scans
 * - Configuration management
 */

import type { ResourceIdentifier } from "@flywheel/shared/types";
import { Hono } from "hono";
import { z } from "zod";
import type { AuthContext } from "../middleware/auth";
import { getLogger } from "../middleware/correlation";
import { globalErrorHandler } from "../middleware/error-handler";
import {
  type ConflictSeverity,
  detectGitConflicts,
  detectPotentialGitConflicts,
  detectResourceContention,
  getActiveConflicts,
  getAlertConfig,
  getConflict,
  getConflictHistory,
  getConflictStats,
  getRecommendedActions,
  type ListActiveConflictsParams,
  type ListConflictHistoryParams,
  resolveConflict,
  updateAlertConfig,
} from "../services/conflict.service";
import {
  getAuditRecords,
  getAutoResolutionCriteria,
  invalidateSuggestion,
  requestResolution,
  updateAutoResolutionCriteria,
} from "../services/conflict-resolution.service";
import {
  assignBranch,
  coordinateSync,
  GitAnalysisError,
  getAssignment,
  getBranchAssignments,
  getGitGraph,
  getGitStats,
  getMergeBase,
  getOverlappingFiles,
  predictConflicts,
  releaseBranch,
  renewAssignment,
} from "../services/git.service";
import {
  analyzeRepositoryConflicts,
  getAnalysisHistory,
  getBranchChanges,
  getConflictPatterns,
  getConflictStats as getGitConflictPredictionStats,
  registerBranchChanges,
} from "../services/git-conflict.service";
import {
  cancelSyncOperation,
  completeSyncOperation,
  failSyncOperation,
  getSyncStats as getGitSyncStats,
  getOperation,
  getOperationHistory,
  getQueuedOperations,
  getQueueStats,
  queueSyncOperation,
} from "../services/git-sync.service";
import {
  checkReservationConflictsForProject,
  reconcileReservationConflicts,
} from "../services/reservation.service";
import {
  sendConflict,
  sendCreated,
  sendError,
  sendList,
  sendNotFound,
  sendResource,
  sendValidationError,
} from "../utils/response";
import { transformZodError } from "../utils/validation";

const conflicts = new Hono<{ Variables: { auth: AuthContext | undefined } }>();

function getCurrentConflict(conflictId: string) {
  const conflict = getConflict(conflictId);
  if (conflict?.type === "reservation_overlap") {
    reconcileReservationConflicts(conflict.projectId);
    return getConflict(conflictId);
  }
  return conflict;
}

conflicts.onError((error, c) => {
  if (error instanceof GitAnalysisError) {
    return sendError(c, error.code, error.message, error.status);
  }
  if (error instanceof SyntaxError) {
    return sendError(
      c,
      "INVALID_REQUEST",
      "Request body must be valid JSON",
      400,
    );
  }
  return globalErrorHandler(error, c);
});

// ============================================================================
// Validation Schemas
// ============================================================================

const ConflictScopeSchema = z.object({
  projectId: z.string().trim().min(1).optional(),
  agentId: z.string().trim().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  starting_after: z.string().min(1).optional(),
  ending_before: z.string().min(1).optional(),
});

const ConflictFilterSchema = ConflictScopeSchema.extend({
  type: z
    .string()
    .transform((value) => value.split(","))
    .pipe(
      z.array(
        z.enum([
          "reservation_overlap",
          "git_merge_conflict",
          "git_potential_conflict",
          "resource_contention",
          "deadlock_detected",
        ]),
      ),
    )
    .optional(),
  severity: z
    .string()
    .transform((value) => value.split(","))
    .pipe(z.array(z.enum(["info", "warning", "error", "critical"])))
    .optional(),
});

const ResolveConflictSchema = z.object({
  type: z.enum(["wait", "manual", "auto", "override", "abort"]),
  description: z.string().trim().min(1).max(500),
  resolvedBy: z.string().optional(),
});

const CheckReservationSchema = z.object({
  projectId: z.string().min(1),
  requesterId: z.string().min(1),
  patterns: z.array(z.string()).min(1),
  exclusive: z.boolean().default(true),
});

const GitConflictScanSchema = z.object({
  projectId: z.string().min(1),
  workingDirectory: z.string().min(1),
  baseBranch: z.string().optional(),
  compareBranch: z.string().optional(),
});

const AlertConfigSchema = z.object({
  minSeverity: z.enum(["info", "warning", "error", "critical"]).optional(),
  cooldownMs: z.number().min(0).max(3600000).optional(),
  escalationTimeoutMs: z.number().min(0).max(86400000).optional(),
});

const ResolutionRequestSchema = z.object({
  requestingAgentId: z.string().min(1),
  requestingBvId: z.string().optional(),
  contestedResources: z
    .array(
      z.object({
        type: z.enum(["file", "directory", "pattern", "service", "lock"]),
        path: z.string(),
        critical: z.boolean().optional(),
        protected: z.boolean().optional(),
      }),
    )
    .min(1),
  urgencyOverride: z.enum(["normal", "high", "critical"]).optional(),
  preferredStrategies: z
    .array(z.enum(["wait", "split", "transfer", "coordinate", "escalate"]))
    .optional(),
  context: z.string().max(2000).optional(),
  projectId: z.string().min(1),
  holdingAgentId: z.string().optional(),
  holdingBvId: z.string().optional(),
});

const AutoResolutionCriteriaSchema = z.object({
  minConfidence: z.number().min(0).max(100).optional(),
  maxWaitTimeMs: z.number().min(0).max(86400000).optional(),
  disabledForCritical: z.boolean().optional(),
  requireBothAgentsEnabled: z.boolean().optional(),
  maxPriorFailedAttempts: z.number().min(0).max(10).optional(),
});

// ============================================================================
// Routes
// ============================================================================

/**
 * GET /conflicts - List active conflicts
 */
conflicts.get("/", async (c) => {
  const parsed = ConflictFilterSchema.safeParse(c.req.query());
  if (!parsed.success)
    return sendValidationError(c, transformZodError(parsed.error));
  const query = parsed.data;
  reconcileReservationConflicts(query.projectId);

  // Build params conditionally (for exactOptionalPropertyTypes)
  const params: ListActiveConflictsParams = {};

  if (query.type) {
    params.type = query.type;
  }
  if (query.severity) {
    params.severity = query.severity;
  }
  if (query["projectId"]) {
    params.projectId = query["projectId"];
  }
  if (query["agentId"]) {
    params.agentId = query["agentId"];
  }
  if (query.limit !== undefined) {
    params.limit = query.limit;
  }
  if (query["starting_after"]) {
    params.startingAfter = query["starting_after"];
  }
  if (query["ending_before"]) {
    params.endingBefore = query["ending_before"];
  }

  const result = getActiveConflicts(params);

  const transformedConflicts = result.conflicts.map((conflict) => ({
    id: conflict.id,
    type: conflict.type,
    severity: conflict.severity,
    projectId: conflict.projectId,
    involvedAgents: conflict.involvedAgents,
    affectedResources: conflict.affectedResources,
    detectedAt: conflict.detectedAt.toISOString(),
    recommendedActions: getRecommendedActions(conflict),
  }));

  // Build pagination meta conditionally (for exactOptionalPropertyTypes)
  const meta: { hasMore: boolean; nextCursor?: string; prevCursor?: string } = {
    hasMore: result.hasMore,
  };
  if (result.nextCursor) meta.nextCursor = result.nextCursor;
  if (result.prevCursor) meta.prevCursor = result.prevCursor;

  return sendList(c, transformedConflicts, meta);
});

/**
 * GET /conflicts/history - Get conflict history
 */
conflicts.get("/history", async (c) => {
  const parsed = ConflictScopeSchema.safeParse(c.req.query());
  if (!parsed.success)
    return sendValidationError(c, transformZodError(parsed.error));
  const query = parsed.data;
  reconcileReservationConflicts(query.projectId);
  // Build params conditionally (for exactOptionalPropertyTypes)
  const params: ListConflictHistoryParams = {};

  if (query.limit !== undefined) params.limit = query.limit;
  if (query.projectId !== undefined) params.projectId = query.projectId;
  if (query.agentId !== undefined) params.agentId = query.agentId;

  const startingAfter = c.req.query("starting_after");
  if (startingAfter) params.startingAfter = startingAfter;

  const endingBefore = c.req.query("ending_before");
  if (endingBefore) params.endingBefore = endingBefore;

  const result = getConflictHistory(params);

  const transformedConflicts = result.conflicts.map((conflict) => ({
    id: conflict.id,
    type: conflict.type,
    severity: conflict.severity,
    projectId: conflict.projectId,
    involvedAgents: conflict.involvedAgents,
    affectedResources: conflict.affectedResources,
    detectedAt: conflict.detectedAt.toISOString(),
    resolvedAt: conflict.resolvedAt?.toISOString(),
    resolution: conflict.resolution
      ? {
          type: conflict.resolution.type,
          description: conflict.resolution.description,
          resolvedBy: conflict.resolution.resolvedBy,
          resolvedAt: conflict.resolution.resolvedAt.toISOString(),
        }
      : undefined,
  }));

  // Build pagination meta conditionally (for exactOptionalPropertyTypes)
  const meta: {
    total: number;
    hasMore: boolean;
    nextCursor?: string;
    prevCursor?: string;
  } = {
    total: result.total,
    hasMore: result.hasMore,
  };
  if (result.nextCursor) meta.nextCursor = result.nextCursor;
  if (result.prevCursor) meta.prevCursor = result.prevCursor;

  return sendList(c, transformedConflicts, meta);
});

/**
 * GET /conflicts/stats - Get conflict statistics
 */
conflicts.get("/stats", async (c) => {
  const parsed = ConflictScopeSchema.pick({ projectId: true }).safeParse(
    c.req.query(),
  );
  if (!parsed.success)
    return sendValidationError(c, transformZodError(parsed.error));
  reconcileReservationConflicts(parsed.data.projectId);
  const stats = getConflictStats(parsed.data.projectId);

  return sendResource(c, "conflict_stats", stats);
});

/**
 * GET /conflicts/config - Get alert configuration
 * NOTE: Must be defined before /:conflictId to avoid route conflict
 */
conflicts.get("/config", async (c) => {
  const config = getAlertConfig();

  return sendResource(c, "alert_config", config);
});

/**
 * PATCH /conflicts/config - Update alert configuration
 * NOTE: Must be defined before /:conflictId to avoid route conflict
 */
conflicts.patch("/config", async (c) => {
  const log = getLogger();

  try {
    const body = await c.req.json();
    const validated = AlertConfigSchema.parse(body);

    // Build config update object, only including defined properties
    const configUpdate: Partial<{
      minSeverity: ConflictSeverity;
      cooldownMs: number;
      escalationTimeoutMs: number;
    }> = {};
    if (validated.minSeverity !== undefined) {
      configUpdate.minSeverity = validated.minSeverity;
    }
    if (validated.cooldownMs !== undefined) {
      configUpdate.cooldownMs = validated.cooldownMs;
    }
    if (validated.escalationTimeoutMs !== undefined) {
      configUpdate.escalationTimeoutMs = validated.escalationTimeoutMs;
    }

    const updated = updateAlertConfig(configUpdate);

    return sendResource(c, "alert_config", updated);
  } catch (error) {
    if (error instanceof z.ZodError) {
      return sendValidationError(c, transformZodError(error));
    }
    log.error({ error }, "Error updating alert configuration");
    throw error;
  }
});

// ============================================================================
// Resolution Routes (must be before /:conflictId to avoid route conflicts)
// ============================================================================

/**
 * GET /conflicts/resolution/audit - Get resolution audit records
 * NOTE: Must be defined before /:conflictId to avoid route conflict
 */
conflicts.get("/resolution/audit", async (c) => {
  const parsed = ConflictScopeSchema.pick({
    projectId: true,
    limit: true,
  }).safeParse(c.req.query());
  if (!parsed.success)
    return sendValidationError(c, transformZodError(parsed.error));
  const limit = parsed.data.limit ?? 50;
  const records = getAuditRecords(limit, parsed.data.projectId);

  const transformedRecords = records.map((r) => ({
    id: r.id,
    correlationId: r.correlationId,
    conflictId: r.conflictId,
    projectId: r.projectId,
    suggestionId: r.suggestionId,
    recommendedStrategy: r.recommendedStrategy,
    appliedStrategy: r.appliedStrategy,
    confidence: r.confidence,
    autoResolved: r.autoResolved,
    inputSources: r.inputSources,
    processingTimeMs: r.processingTimeMs,
    timestamp: r.timestamp.toISOString(),
  }));

  return sendList(c, transformedRecords, { hasMore: records.length >= limit });
});

/**
 * GET /conflicts/resolution/config - Get auto-resolution criteria
 * NOTE: Must be defined before /:conflictId to avoid route conflict
 */
conflicts.get("/resolution/config", async (c) => {
  const criteria = getAutoResolutionCriteria();
  return sendResource(c, "auto_resolution_criteria", criteria);
});

/**
 * PATCH /conflicts/resolution/config - Update auto-resolution criteria
 * NOTE: Must be defined before /:conflictId to avoid route conflict
 */
conflicts.patch("/resolution/config", async (c) => {
  const log = getLogger();

  try {
    const body = await c.req.json();
    const validated = AutoResolutionCriteriaSchema.parse(body);

    // Build update object with only defined properties
    const update: Partial<{
      minConfidence: number;
      maxWaitTimeMs: number;
      disabledForCritical: boolean;
      requireBothAgentsEnabled: boolean;
      maxPriorFailedAttempts: number;
    }> = {};

    if (validated.minConfidence !== undefined) {
      update.minConfidence = validated.minConfidence;
    }
    if (validated.maxWaitTimeMs !== undefined) {
      update.maxWaitTimeMs = validated.maxWaitTimeMs;
    }
    if (validated.disabledForCritical !== undefined) {
      update.disabledForCritical = validated.disabledForCritical;
    }
    if (validated.requireBothAgentsEnabled !== undefined) {
      update.requireBothAgentsEnabled = validated.requireBothAgentsEnabled;
    }
    if (validated.maxPriorFailedAttempts !== undefined) {
      update.maxPriorFailedAttempts = validated.maxPriorFailedAttempts;
    }

    const updated = updateAutoResolutionCriteria(update);
    return sendResource(c, "auto_resolution_criteria", updated);
  } catch (error) {
    if (error instanceof z.ZodError) {
      return sendValidationError(c, transformZodError(error));
    }
    log.error({ error }, "Error updating auto-resolution criteria");
    throw error;
  }
});

// ============================================================================
// Git Coordination, Sync Queue, and Predictive Conflict Analysis Routes
// ============================================================================

const AssignBranchBodySchema = z.object({
  repositoryId: z.string().min(1),
  agentId: z.string().min(1),
  branchName: z.string().min(1),
  baseBranch: z.string().optional(),
  ttlMs: z.number().int().positive().optional(),
  taskId: z.string().optional(),
  taskDescription: z.string().optional(),
  reservedPatterns: z.array(z.string()).optional(),
});

const ReleaseBranchBodySchema = z.object({
  repositoryId: z.string().min(1),
  agentId: z.string().min(1),
  branchName: z.string().optional(),
});

const RenewBranchBodySchema = z.object({
  agentId: z.string().min(1),
  additionalTtlMs: z.number().int().positive().optional(),
});

const PredictGitConflictsSchema = z.object({
  repositoryId: z.string().min(1),
  branchA: z.string().min(1),
  branchB: z.string().min(1),
});

const QueueGitSyncSchema = z.object({
  repositoryId: z.string().min(1),
  agentId: z.string().min(1),
  operation: z.enum(["pull", "push", "fetch", "rebase", "merge"]),
  branch: z.string().min(1),
  targetBranch: z.string().optional(),
  remote: z.string().optional(),
  force: z.boolean().optional(),
  priority: z.number().int().optional(),
});

const CompleteGitSyncSchema = z.object({
  success: z.boolean().default(true),
  fromCommit: z.string().optional(),
  toCommit: z.string().optional(),
  filesChanged: z.number().int().min(0).optional(),
  insertions: z.number().int().min(0).optional(),
  deletions: z.number().int().min(0).optional(),
  conflictsDetected: z.boolean().optional(),
  conflictFiles: z.array(z.string()).optional(),
  mergeCommit: z.string().optional(),
});

const RegisterBranchChangesSchema = z.object({
  repositoryId: z.string().min(1),
  branchName: z.string().min(1),
  baseBranch: z.string().default("main"),
  commitCount: z.number().int().min(0).default(1),
  files: z.array(
    z.object({
      path: z.string().min(1),
      changeType: z.enum(["added", "modified", "deleted", "renamed"]),
      oldPath: z.string().optional(),
      linesAdded: z.number().int().min(0).default(0),
      linesDeleted: z.number().int().min(0).default(0),
      isBinary: z.boolean().default(false),
    }),
  ),
});

/**
 * POST /conflicts/git/branches - Assign a git branch to an agent
 */
conflicts.post("/git/branches", async (c) => {
  try {
    const body = await c.req.json();
    const parsed = AssignBranchBodySchema.parse(body);
    const result = await assignBranch(
      parsed as Parameters<typeof assignBranch>[0],
    );
    if (!result.granted || !result.assignment) {
      return sendConflict(
        c,
        "BRANCH_ALREADY_ASSIGNED",
        result.error ?? "Branch could not be assigned",
        result.existingAssignment
          ? { details: { existingAssignmentId: result.existingAssignment.id } }
          : undefined,
      );
    }
    return sendCreated(
      c,
      "branch_assignment",
      {
        ...result.assignment,
        assignedAt: result.assignment.assignedAt.toISOString(),
        expiresAt: result.assignment.expiresAt.toISOString(),
        lastActivityAt: result.assignment.lastActivityAt.toISOString(),
      },
      `/conflicts/git/branches/assignment/${result.assignment.id}`,
    );
  } catch (error) {
    if (error instanceof z.ZodError) {
      return sendValidationError(c, transformZodError(error));
    }
    throw error;
  }
});

/**
 * GET /conflicts/git/branches/assignment/:assignmentId - Get single branch assignment
 */
conflicts.get("/git/branches/assignment/:assignmentId", async (c) => {
  const assignmentId = c.req.param("assignmentId");
  const assignment = await getAssignment(assignmentId);
  if (!assignment) {
    return sendNotFound(c, "branch_assignment", assignmentId);
  }
  return sendResource(c, "branch_assignment", {
    ...assignment,
    assignedAt: assignment.assignedAt.toISOString(),
    expiresAt: assignment.expiresAt.toISOString(),
    lastActivityAt: assignment.lastActivityAt.toISOString(),
  });
});

/**
 * POST /conflicts/git/branches/assignment/:assignmentId/renew - Renew branch assignment TTL
 */
conflicts.post("/git/branches/assignment/:assignmentId/renew", async (c) => {
  try {
    const assignmentId = c.req.param("assignmentId");
    const body = await c.req.json();
    const parsed = RenewBranchBodySchema.parse(body);
    const result = await renewAssignment({
      assignmentId,
      agentId: parsed.agentId,
      ...(parsed.additionalTtlMs !== undefined && {
        additionalTtlMs: parsed.additionalTtlMs,
      }),
    });
    if (!result.renewed) {
      return sendError(
        c,
        "RENEWAL_FAILED",
        result.error ?? "Failed to renew assignment",
        400,
      );
    }
    return sendResource(c, "branch_assignment_renewal", {
      assignmentId,
      renewed: true,
      newExpiresAt: result.newExpiresAt?.toISOString(),
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return sendValidationError(c, transformZodError(error));
    }
    throw error;
  }
});

/**
 * POST /conflicts/git/branches/release - Release branch assignment(s)
 */
conflicts.post("/git/branches/release", async (c) => {
  try {
    const body = await c.req.json();
    const parsed = ReleaseBranchBodySchema.parse(body);
    const result = await releaseBranch(
      parsed as Parameters<typeof releaseBranch>[0],
    );
    return sendResource(c, "branch_release_result", result);
  } catch (error) {
    if (error instanceof z.ZodError) {
      return sendValidationError(c, transformZodError(error));
    }
    throw error;
  }
});

/**
 * GET /conflicts/git/branches/:repositoryId - List branch assignments for a repository
 */
conflicts.get("/git/branches/:repositoryId", async (c) => {
  const repositoryId = c.req.param("repositoryId");
  const includeExpired = c.req.query("includeExpired") === "true";
  const agentId = c.req.query("agentId");
  const assignments = await getBranchAssignments(repositoryId, {
    includeExpired,
    ...(agentId && { agentId }),
  });
  return sendList(
    c,
    assignments.map((a) => ({
      ...a,
      assignedAt: a.assignedAt.toISOString(),
      expiresAt: a.expiresAt.toISOString(),
      lastActivityAt: a.lastActivityAt.toISOString(),
    })),
    { total: assignments.length },
  );
});

/**
 * POST /conflicts/git/predict - Predict conflicts between two branches
 */
conflicts.post("/git/predict", async (c) => {
  try {
    const body = await c.req.json();
    const parsed = PredictGitConflictsSchema.parse(body);
    const prediction = await predictConflicts(parsed);
    const overlapReport = await getOverlappingFiles({
      repositoryId: parsed.repositoryId,
      branches: [parsed.branchA, parsed.branchB],
    });
    return sendResource(c, "git_conflict_prediction", {
      ...prediction,
      predictedAt: prediction.predictedAt.toISOString(),
      overlappingFilesReport: {
        ...overlapReport,
        generatedAt: overlapReport.generatedAt.toISOString(),
      },
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return sendValidationError(c, transformZodError(error));
    }
    throw error;
  }
});

/**
 * GET /conflicts/git/graph/:repositoryId - Get git graph data for visualization
 */
conflicts.get("/git/graph/:repositoryId", async (c) => {
  const repositoryId = c.req.param("repositoryId");
  const maxCommits = z.coerce
    .number()
    .int()
    .min(1)
    .max(1000)
    .default(50)
    .parse(c.req.query("maxCommits"));
  const graph = await getGitGraph(repositoryId, {
    maxCommits,
  });
  return sendResource(c, "git_graph", {
    ...graph,
    nodes: graph.nodes.map((n) => ({
      ...n,
      date: n.date.toISOString(),
    })),
  });
});

/** GET /conflicts/git/merge-base/:repositoryId - Inspect branch divergence. */
conflicts.get("/git/merge-base/:repositoryId", async (c) => {
  const { branch, target } = z
    .object({
      branch: z.string().min(1),
      target: z.string().min(1).default("main"),
    })
    .parse(c.req.query());
  const info = await getMergeBase(c.req.param("repositoryId"), branch, target);
  return sendResource(c, "git_merge_base", {
    ...info,
    lastChecked: info.lastChecked.toISOString(),
  });
});

/**
 * POST /conflicts/git/sync - Coordinate and queue a git sync operation
 */
conflicts.post("/git/sync", async (c) => {
  try {
    const body = await c.req.json();
    const parsed = QueueGitSyncSchema.parse(body);
    if (parsed.operation !== "merge") {
      const coordination = await coordinateSync(
        parsed.repositoryId,
        parsed.agentId,
        {
          type: parsed.operation,
          branch: parsed.branch,
          ...(parsed.remote !== undefined && { remote: parsed.remote }),
          ...(parsed.force !== undefined && { force: parsed.force }),
        },
      );
      if (!coordination.approved) {
        return sendConflict(
          c,
          "SYNC_NOT_APPROVED",
          coordination.error ?? "Sync operation not approved",
          {
            details: {
              warnings: coordination.warnings,
              recommendations: coordination.recommendations,
            },
          },
        );
      }
    }
    const op = await queueSyncOperation(
      parsed as Parameters<typeof queueSyncOperation>[0],
    );
    return sendCreated(
      c,
      "git_sync_operation",
      {
        ...op,
        queuedAt: op.queuedAt.toISOString(),
        startedAt: op.startedAt?.toISOString(),
        completedAt: op.completedAt?.toISOString(),
      },
      `/conflicts/git/sync/${op.id}`,
    );
  } catch (error) {
    if (error instanceof z.ZodError) {
      return sendValidationError(c, transformZodError(error));
    }
    throw error;
  }
});

/**
 * GET /conflicts/git/sync-stats - Get global and repository git sync & conflict stats
 */
conflicts.get("/git/sync-stats", async (c) => {
  const repositoryId = c.req.query("repositoryId");
  const syncStats = getGitSyncStats();
  const gitStats = getGitStats();
  const predictionStats = getGitConflictPredictionStats();
  const repoQueueStats = repositoryId
    ? await getQueueStats(repositoryId)
    : undefined;
  const repoQueued = repositoryId
    ? await getQueuedOperations(repositoryId)
    : undefined;
  const repoHistory = repositoryId
    ? await getOperationHistory(repositoryId, { limit: 20 })
    : undefined;

  return sendResource(c, "git_sync_stats", {
    syncStats,
    gitStats,
    predictionStats,
    ...(repoQueueStats !== undefined && { repoQueueStats }),
    ...(repoQueued !== undefined && { repoQueuedCount: repoQueued.length }),
    ...(repoHistory !== undefined && { repoHistoryCount: repoHistory.length }),
  });
});

/**
 * GET /conflicts/git/sync/:operationId - Get a queued or completed git sync operation
 */
conflicts.get("/git/sync/:operationId", async (c) => {
  const operationId = c.req.param("operationId");
  const op = await getOperation(operationId);
  if (!op) {
    return sendNotFound(c, "git_sync_operation", operationId);
  }
  return sendResource(c, "git_sync_operation", {
    ...op,
    queuedAt: op.queuedAt.toISOString(),
    startedAt: op.startedAt?.toISOString(),
    completedAt: op.completedAt?.toISOString(),
  });
});

/**
 * POST /conflicts/git/sync/:operationId/complete - Mark a git sync operation completed
 */
conflicts.post("/git/sync/:operationId/complete", async (c) => {
  try {
    const operationId = c.req.param("operationId");
    const existing = await getOperation(operationId);
    if (!existing) {
      return sendNotFound(c, "git_sync_operation", operationId);
    }
    const body = await c.req.json().catch(() => ({}));
    const parsed = CompleteGitSyncSchema.parse(body);
    await completeSyncOperation(
      operationId,
      parsed as Parameters<typeof completeSyncOperation>[1],
    );
    const updated = await getOperation(operationId);
    return sendResource(c, "git_sync_operation", {
      ...(updated ?? existing),
      queuedAt: (updated ?? existing).queuedAt.toISOString(),
      startedAt: (updated ?? existing).startedAt?.toISOString(),
      completedAt: (updated ?? existing).completedAt?.toISOString(),
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return sendValidationError(c, transformZodError(error));
    }
    throw error;
  }
});

/**
 * POST /conflicts/git/sync/:operationId/fail - Mark a git sync operation failed
 */
conflicts.post("/git/sync/:operationId/fail", async (c) => {
  const operationId = c.req.param("operationId");
  const existing = await getOperation(operationId);
  if (!existing) {
    return sendNotFound(c, "git_sync_operation", operationId);
  }
  const body = await c.req.json().catch(() => ({}));
  const errorOutput =
    typeof body.error === "string" ? body.error : "Sync operation failed";
  const retryInfo = await failSyncOperation(operationId, errorOutput);
  return sendResource(c, "git_sync_failure", {
    operationId,
    willRetry: retryInfo.willRetry,
    nextAttemptAt: retryInfo.nextAttemptAt?.toISOString(),
  });
});

/**
 * POST /conflicts/git/sync/:operationId/cancel - Cancel a git sync operation
 */
conflicts.post("/git/sync/:operationId/cancel", async (c) => {
  const operationId = c.req.param("operationId");
  const body = await c.req.json().catch(() => ({}));
  const agentId = typeof body.agentId === "string" ? body.agentId : "";
  if (!agentId) {
    return sendError(c, "INVALID_REQUEST", "agentId is required", 400);
  }
  const cancelled = await cancelSyncOperation(operationId, agentId);
  if (!cancelled) {
    return sendNotFound(c, "git_sync_operation", operationId);
  }
  return sendResource(c, "git_sync_cancelled", {
    operationId,
    cancelled: true,
  });
});

/**
 * POST /conflicts/git/branch-changes - Register file changes on a branch for conflict prediction
 */
conflicts.post("/git/branch-changes", async (c) => {
  try {
    const body = await c.req.json();
    const parsed = RegisterBranchChangesSchema.parse(body);
    const changes = {
      branchName: parsed.branchName,
      baseBranch: parsed.baseBranch,
      commitCount: parsed.commitCount,
      files: parsed.files,
      lastUpdated: new Date(),
    };
    await registerBranchChanges(
      parsed.repositoryId,
      changes as Parameters<typeof registerBranchChanges>[1],
    );
    const stored = await getBranchChanges(
      parsed.repositoryId,
      parsed.branchName,
    );
    return sendCreated(
      c,
      "branch_changes",
      {
        repositoryId: parsed.repositoryId,
        ...(stored ?? changes),
        lastUpdated: (stored ?? changes).lastUpdated.toISOString(),
      },
      `/conflicts/git/analyze/${parsed.repositoryId}`,
    );
  } catch (error) {
    if (error instanceof z.ZodError) {
      return sendValidationError(c, transformZodError(error));
    }
    throw error;
  }
});

/**
 * POST /conflicts/git/analyze/:repositoryId - Analyze predictive conflicts across repository branches
 */
conflicts.post("/git/analyze/:repositoryId", async (c) => {
  const repositoryId = c.req.param("repositoryId");
  const body = await c.req.json().catch(() => ({}));
  const branches = Array.isArray(body.branches)
    ? body.branches.filter((b: unknown): b is string => typeof b === "string")
    : undefined;
  const analysis = await analyzeRepositoryConflicts(repositoryId, branches);
  return sendResource(c, "git_conflict_analysis", {
    ...analysis,
    analyzedAt: analysis.analyzedAt.toISOString(),
  });
});

/**
 * GET /conflicts/git/patterns/:repositoryId - Get historical conflict patterns and analysis history
 */
conflicts.get("/git/patterns/:repositoryId", async (c) => {
  const repositoryId = c.req.param("repositoryId");
  const patterns = await getConflictPatterns(repositoryId);
  const history = await getAnalysisHistory(repositoryId, 10);
  return sendResource(c, "git_conflict_patterns", {
    repositoryId,
    patterns: patterns.map((p) => ({
      ...p,
      lastSeen: p.lastSeen.toISOString(),
    })),
    recentAnalyses: history.map((h) => ({
      ...h,
      analyzedAt: h.analyzedAt.toISOString(),
    })),
  });
});

/**
 * GET /conflicts/:conflictId - Get conflict details
 */
conflicts.get("/:conflictId", async (c) => {
  const conflictId = c.req.param("conflictId");
  const conflict = getCurrentConflict(conflictId);

  if (!conflict) {
    return sendNotFound(c, "conflict", conflictId);
  }

  const transformedConflict = {
    id: conflict.id,
    type: conflict.type,
    severity: conflict.severity,
    projectId: conflict.projectId,
    involvedAgents: conflict.involvedAgents,
    affectedResources: conflict.affectedResources,
    detectedAt: conflict.detectedAt.toISOString(),
    resolvedAt: conflict.resolvedAt?.toISOString(),
    resolution: conflict.resolution
      ? {
          type: conflict.resolution.type,
          description: conflict.resolution.description,
          resolvedBy: conflict.resolution.resolvedBy,
          resolvedAt: conflict.resolution.resolvedAt.toISOString(),
        }
      : undefined,
    metadata: conflict.metadata,
    recommendedActions: getRecommendedActions(conflict),
  };

  return sendResource(c, "conflict", transformedConflict);
});

/**
 * POST /conflicts/:conflictId/resolve - Resolve a conflict
 */
conflicts.post("/:conflictId/resolve", async (c) => {
  const log = getLogger();
  const conflictId = c.req.param("conflictId");

  try {
    // First check if the conflict exists and its current state
    const existingConflict = getCurrentConflict(conflictId);
    if (!existingConflict) {
      return sendNotFound(c, "conflict", conflictId);
    }

    // Check if already resolved
    if (existingConflict.resolvedAt) {
      return sendError(
        c,
        "CONFLICT_ALREADY_RESOLVED",
        `Conflict ${conflictId} has already been resolved`,
        409,
        {
          hint: "This conflict was already resolved. Check the conflict history for details.",
          details: {
            resolvedAt: existingConflict.resolvedAt.toISOString(),
            resolution: existingConflict.resolution,
          },
        },
      );
    }

    const body = await c.req.json();
    const validated = ResolveConflictSchema.parse(body);

    // Build resolution object, only including resolvedBy if present
    const resolution: {
      type: typeof validated.type;
      description: string;
      resolvedBy?: string;
    } = {
      type: validated.type,
      description: validated.description,
    };
    const auth = c.get("auth");
    const actor =
      auth?.userId ??
      (auth?.apiKeyId
        ? `api-key:${auth.apiKeyId}`
        : auth?.isAdmin
          ? "gateway-admin"
          : validated.resolvedBy);
    if (actor) {
      resolution.resolvedBy = actor;
    }

    const resolved = resolveConflict(conflictId, resolution);

    if (!resolved) {
      if (getConflict(conflictId)?.resolvedAt) {
        return sendError(
          c,
          "CONFLICT_ALREADY_RESOLVED",
          "Another operator already resolved this conflict",
          409,
        );
      }
      return sendNotFound(c, "conflict", conflictId);
    }

    const transformedResolution = {
      id: resolved.id,
      type: resolved.type,
      resolvedAt: resolved.resolvedAt?.toISOString(),
      resolution: {
        type: resolved.resolution?.type,
        description: resolved.resolution?.description,
        resolvedBy: resolved.resolution?.resolvedBy,
        resolvedAt: resolved.resolution?.resolvedAt.toISOString(),
      },
    };

    return sendResource(c, "conflict", transformedResolution, 200);
  } catch (error) {
    if (error instanceof z.ZodError) {
      return sendValidationError(c, transformZodError(error));
    }
    log.error({ error, conflictId }, "Error resolving conflict");
    throw error;
  }
});

/**
 * POST /conflicts/check/reservation - Check for reservation conflicts
 */
conflicts.post("/check/reservation", async (c) => {
  const log = getLogger();

  try {
    const body = await c.req.json();
    const validated = CheckReservationSchema.parse(body);

    const result = checkReservationConflictsForProject(
      validated.projectId,
      validated.requesterId,
      validated.patterns,
      validated.exclusive,
    );

    const checkResult = {
      hasConflicts: result.hasConflicts,
      canProceed: result.canProceed,
      conflicts: result.conflicts.map((conflict) => ({
        id: conflict.id,
        type: conflict.type,
        severity: conflict.severity,
        affectedResources: conflict.affectedResources,
        recommendedActions: getRecommendedActions(conflict),
      })),
    };

    return sendResource(c, "reservation_check", checkResult);
  } catch (error) {
    if (error instanceof z.ZodError) {
      return sendValidationError(c, transformZodError(error));
    }
    log.error({ error }, "Error checking reservation conflicts");
    throw error;
  }
});

/**
 * POST /conflicts/scan/git - Scan for git conflicts
 */
conflicts.post("/scan/git", async (c) => {
  const log = getLogger();

  try {
    const body = await c.req.json();
    const validated = GitConflictScanSchema.parse(body);

    const conflicts: Array<{
      id: string;
      type: string;
      severity: string;
      affectedResources: string[];
    }> = [];

    // Check for actual merge conflicts
    const mergeConflicts = await detectGitConflicts(
      validated.projectId,
      validated.workingDirectory,
    );
    for (const conflict of mergeConflicts) {
      conflicts.push({
        id: conflict.id,
        type: conflict.type,
        severity: conflict.severity,
        affectedResources: conflict.affectedResources,
      });
    }

    // Check for potential conflicts if branches specified
    if (validated.baseBranch && validated.compareBranch) {
      const potentialConflicts = await detectPotentialGitConflicts(
        validated.projectId,
        validated.workingDirectory,
        validated.baseBranch,
        validated.compareBranch,
      );
      for (const conflict of potentialConflicts) {
        conflicts.push({
          id: conflict.id,
          type: conflict.type,
          severity: conflict.severity,
          affectedResources: conflict.affectedResources,
        });
      }
    }

    const scanResult = {
      scanned: true,
      projectId: validated.projectId,
      conflictsFound: conflicts.length,
      conflicts,
    };

    return sendResource(c, "git_scan_result", scanResult);
  } catch (error) {
    if (error instanceof z.ZodError) {
      return sendValidationError(c, transformZodError(error));
    }
    log.error({ error }, "Error scanning for git conflicts");
    throw error;
  }
});

/**
 * POST /conflicts/scan/contention - Check for resource contention
 */
conflicts.post("/scan/contention", async (c) => {
  const log = getLogger();

  try {
    const body = await c.req.json().catch(() => ({}));
    const projectId = body.projectId;
    const windowMs = body.windowMs ?? 5000;

    if (!projectId || typeof projectId !== "string") {
      return sendError(c, "INVALID_REQUEST", "projectId is required", 400);
    }

    const contentionConflicts = detectResourceContention(projectId, windowMs);

    const scanResult = {
      scanned: true,
      projectId,
      windowMs,
      conflictsFound: contentionConflicts.length,
      conflicts: contentionConflicts.map((conflict) => ({
        id: conflict.id,
        type: conflict.type,
        severity: conflict.severity,
        involvedAgents: conflict.involvedAgents,
        affectedResources: conflict.affectedResources,
      })),
    };

    return sendResource(c, "contention_scan_result", scanResult);
  } catch (error) {
    log.error({ error }, "Error scanning for resource contention");
    throw error;
  }
});

// ============================================================================
// Resolution Routes
// ============================================================================

/**
 * POST /conflicts/:conflictId/suggest - Request resolution suggestion
 */
conflicts.post("/:conflictId/suggest", async (c) => {
  const log = getLogger();
  const conflictId = c.req.param("conflictId");

  try {
    // Check if conflict exists
    const existingConflict = getCurrentConflict(conflictId);
    if (!existingConflict) {
      return sendNotFound(c, "conflict", conflictId);
    }

    // Check if already resolved
    if (existingConflict.resolvedAt) {
      return sendError(
        c,
        "CONFLICT_ALREADY_RESOLVED",
        `Conflict ${conflictId} has already been resolved`,
        409,
        {
          hint: "Cannot suggest resolution for an already resolved conflict.",
        },
      );
    }

    const body = await c.req.json();
    const validated = ResolutionRequestSchema.parse(body);

    const result = await requestResolution({
      conflictId,
      requestingAgentId: validated.requestingAgentId,
      projectId: validated.projectId,
      contestedResources: validated.contestedResources as ResourceIdentifier[],
      ...(validated.requestingBvId && {
        requestingBvId: validated.requestingBvId,
      }),
      ...(validated.urgencyOverride && {
        urgencyOverride: validated.urgencyOverride,
      }),
      ...(validated.preferredStrategies && {
        preferredStrategies: validated.preferredStrategies,
      }),
      ...(validated.context && { context: validated.context }),
      ...(validated.holdingAgentId && {
        holdingAgentId: validated.holdingAgentId,
      }),
      ...(validated.holdingBvId && { holdingBvId: validated.holdingBvId }),
    });

    if (!result.success) {
      const code = result.errorCode ?? "RESOLUTION_FAILED";
      const status =
        code === "CONFLICT_NOT_FOUND"
          ? 404
          : code === "CONFLICT_ALREADY_RESOLVED"
            ? 409
            : code === "CONFLICT_SCOPE_MISMATCH"
              ? 400
              : 503;
      return sendError(
        c,
        code,
        result.error ?? "Failed to generate resolution suggestion",
        status,
      );
    }

    const suggestion = result.suggestion!;

    // Transform dates to ISO strings
    const transformedSuggestion = {
      suggestionId: suggestion.suggestionId,
      conflictId: suggestion.conflictId,
      recommendedStrategy: {
        type: suggestion.recommendedStrategy.type,
        score: suggestion.recommendedStrategy.score,
        params: suggestion.recommendedStrategy.params,
        expectedOutcome: suggestion.recommendedStrategy.expectedOutcome,
      },
      alternativeStrategies: suggestion.alternativeStrategies.map((s) => ({
        type: s.type,
        score: s.score,
      })),
      confidence: suggestion.confidence,
      confidenceBreakdown: suggestion.confidenceBreakdown,
      rationale: suggestion.rationale,
      autoResolutionEligible: suggestion.autoResolutionEligible,
      estimatedResolutionTime: suggestion.estimatedResolutionTime,
      risks: suggestion.risks,
      createdAt: suggestion.createdAt.toISOString(),
      expiresAt: suggestion.expiresAt.toISOString(),
    };

    return sendResource(c, "resolution_suggestion", transformedSuggestion, 201);
  } catch (error) {
    if (error instanceof z.ZodError) {
      return sendValidationError(c, transformZodError(error));
    }
    log.error({ error, conflictId }, "Error requesting resolution suggestion");
    throw error;
  }
});

/**
 * DELETE /conflicts/:conflictId/suggestion - Invalidate cached suggestion
 */
conflicts.delete("/:conflictId/suggestion", async (c) => {
  const conflictId = c.req.param("conflictId");

  // Check if conflict exists
  const existingConflict = getConflict(conflictId);
  if (!existingConflict) {
    return sendNotFound(c, "conflict", conflictId);
  }

  invalidateSuggestion(conflictId);

  return c.json({ success: true, message: "Suggestion cache invalidated" });
});

export { conflicts };
