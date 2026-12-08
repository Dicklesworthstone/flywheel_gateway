/**
 * Safety Routes - Safety posture visibility endpoint.
 *
 * Provides comprehensive safety posture information for the readiness UI:
 * - DCG (Destructive Command Guard) installation status
 * - SLB (Simultaneous Launch Button) installation status
 * - UBS (Ultimate Bug Scanner) installation status
 * - ACFS checksum age for tool integrity verification
 */

import type { ToolDefinition } from "@flywheel/shared/types";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { type AuthContext, requireAdminMiddleware } from "../middleware/auth";
import { getLogger } from "../middleware/correlation";
import { listAgentWorkspaces, pauseWorkspaceAgents } from "../services/agent";
import {
  type ApprovalStatus,
  cancelApproval,
  createApprovalRequest,
  decideApproval,
  getApproval,
  getApprovalStats,
  listApprovals,
} from "../services/approval.service";
import * as dcgService from "../services/dcg.service";
import {
  addRule,
  clearEmergencyStop,
  emergencyStop,
  getEmergencyStopState,
  getConfig as getSafetyConfig,
  getSafetyStats,
  getViolationStats,
  getViolations,
  listSafetyWorkspaceIds,
  preFlightCheck,
  recordEmergencyStopOutcomes,
  recordUsage,
  removeRule,
  toggleRule,
  updateConfig as updateSafetyConfig,
} from "../services/safety.service";
import type {
  SafetyCategory,
  SafetyRule,
  SafetySeverity,
} from "../services/safety-rules.engine";
import * as slbService from "../services/slb.service";
import {
  getRequiredTools,
  getToolRegistryMetadata,
  loadToolRegistry,
} from "../services/tool-registry.service";
import { getUBSService } from "../services/ubs.service";
import {
  getChecksumAge,
  listToolsWithChecksums,
} from "../services/update-checker.service";
import {
  sendCreated,
  sendError,
  sendList,
  sendNotFound,
  sendResource,
  sendValidationError,
} from "../utils/response";
import { transformZodError } from "../utils/validation";

const safety = new Hono();

// These routes authorize actual tool execution and can disable workspace
// guardrails. Match the operator boundary used by agent control routes;
// workspace subscription access alone must never grant approval authority.
safety.use("*", requireAdminMiddleware());

function getSafetyActor(c: Context): string {
  const auth = c.get("auth") as AuthContext | undefined;
  if (auth?.userId) return auth.userId;
  if (auth?.apiKeyId) return `api-key:${auth.apiKeyId}`;
  return auth?.isAdmin ? "gateway-admin" : "local-operator";
}

// ============================================================================
// Types
// ============================================================================

interface ToolStatus {
  installed: boolean;
  version: string | null;
  healthy: boolean;
  latencyMs: number;
}

interface ChecksumStatus {
  toolId: string;
  hasChecksums: boolean;
  checksumCount: number;
  registryGeneratedAt: string | null;
  ageMs: number | null;
  stale: boolean;
}

interface ManifestMetadata {
  source: "manifest" | "fallback";
  schemaVersion: string | null;
  manifestPath: string | null;
  manifestHash: string | null;
  errorCategory: string | null;
}

interface SafetyPostureResponse {
  status: "healthy" | "degraded" | "unhealthy";
  timestamp: string;
  tools: {
    dcg: ToolStatus;
    slb: ToolStatus;
    ubs: ToolStatus;
  };
  checksums: {
    registryGeneratedAt: string | null;
    registryAgeMs: number | null;
    toolsWithChecksums: number;
    staleThresholdMs: number;
    isStale: boolean;
    tools: ChecksumStatus[];
  };
  manifest: ManifestMetadata;
  summary: {
    allToolsInstalled: boolean;
    allToolsHealthy: boolean;
    checksumsAvailable: boolean;
    checksumsStale: boolean;
    overallHealthy: boolean;
    issues: string[];
    recommendations: string[];
    requiredSafetyTools: string[];
  };
}

// ============================================================================
// Constants
// ============================================================================

const STALE_CHECKSUM_THRESHOLD_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

// Safety tool names that we check - manifest determines which are "required"
const SAFETY_TOOL_NAMES = ["dcg", "slb", "ubs"] as const;
type SafetyToolName = (typeof SAFETY_TOOL_NAMES)[number];

// Legacy constant for checksum lookups (uses safety.* prefix)
const SAFETY_TOOLS = ["safety.dcg", "safety.slb", "safety.ubs"] as const;

// ============================================================================
// Helpers
// ============================================================================

/**
 * Get safety tools that are marked as required in the manifest.
 * Returns manifest metadata for provenance tracking.
 */
async function getRequiredSafetyToolsFromManifest(): Promise<{
  requiredTools: Map<SafetyToolName, ToolDefinition>;
  manifestMetadata: ManifestMetadata;
}> {
  const requiredTools = await getRequiredTools();
  const metadata = getToolRegistryMetadata();

  // Filter for safety-relevant tools by name
  const safetyToolMap = new Map<SafetyToolName, ToolDefinition>();
  for (const tool of requiredTools) {
    if (SAFETY_TOOL_NAMES.includes(tool.name as SafetyToolName)) {
      safetyToolMap.set(tool.name as SafetyToolName, tool);
    }
  }

  return {
    requiredTools: safetyToolMap,
    manifestMetadata: {
      source: metadata?.registrySource ?? "fallback",
      schemaVersion: metadata?.schemaVersion ?? null,
      manifestPath: metadata?.manifestPath ?? null,
      manifestHash: metadata?.manifestHash ?? null,
      errorCategory: metadata?.errorCategory ?? null,
    },
  };
}

/**
 * Generate issue message for a missing required tool.
 * Uses manifest metadata if available, falls back to hardcoded strings.
 */
function getToolMissingIssue(
  toolName: SafetyToolName,
  toolDef: ToolDefinition | undefined,
): string {
  const displayName = toolDef?.displayName ?? toolName.toUpperCase();
  const description = toolDef?.description ?? "";
  return `${displayName} is not installed${description ? ` - ${description}` : ""}`;
}

/**
 * Generate recommendation for installing a missing tool.
 * Uses manifest metadata if available.
 */
function getToolInstallRecommendation(
  toolName: SafetyToolName,
  toolDef: ToolDefinition | undefined,
): string {
  const displayName = toolDef?.displayName ?? toolName.toUpperCase();
  const docsUrl = toolDef?.docsUrl;

  // Prefer verified installer when available
  if (toolDef?.verifiedInstaller) {
    const runner = toolDef.verifiedInstaller.runner;
    const args = toolDef.verifiedInstaller.args?.join(" ") ?? "";
    const cmd = `${runner} ${args}`.trim();
    return `Install ${displayName}: ${cmd}`;
  }

  // Use install command from manifest if available (legacy)
  if (toolDef?.install?.[0]) {
    const installSpec = toolDef.install[0];
    const args = Array.isArray(installSpec.args)
      ? installSpec.args.join(" ")
      : "";
    const cmd = `${installSpec.command} ${args}`.trim();
    return `Install ${displayName}: ${cmd}`;
  }

  // Fallback recommendations
  const fallbacks: Record<SafetyToolName, string> = {
    dcg: "Install DCG to prevent dangerous command execution: curl -fsSL https://raw.githubusercontent.com/Dicklesworthstone/destructive_command_guard/main/install.sh | bash",
    slb: "Install SLB for two-person authorization: go install github.com/Dicklesworthstone/slb@latest",
    ubs: "Install UBS for static analysis scanning: curl -fsSL https://raw.githubusercontent.com/Dicklesworthstone/ultimate_bug_scanner/main/install.sh | bash",
  };

  const recommendation = fallbacks[toolName];
  if (docsUrl) {
    return `${recommendation} (${docsUrl})`;
  }
  return recommendation;
}

async function checkDcgStatus(): Promise<ToolStatus> {
  const startTime = performance.now();
  try {
    const available = await dcgService.isDcgAvailable();
    const version = available ? await dcgService.getDcgVersion() : null;
    return {
      installed: available,
      version,
      healthy: available,
      latencyMs: Math.round(performance.now() - startTime),
    };
  } catch {
    return {
      installed: false,
      version: null,
      healthy: false,
      latencyMs: Math.round(performance.now() - startTime),
    };
  }
}

async function checkSlbStatus(): Promise<ToolStatus> {
  const startTime = performance.now();
  try {
    const available = await slbService.isSlbAvailable();
    const versionInfo = available ? await slbService.getSlbVersion() : null;
    return {
      installed: available,
      version: versionInfo?.version ?? null,
      healthy: available,
      latencyMs: Math.round(performance.now() - startTime),
    };
  } catch {
    return {
      installed: false,
      version: null,
      healthy: false,
      latencyMs: Math.round(performance.now() - startTime),
    };
  }
}

async function checkUbsStatus(): Promise<ToolStatus> {
  const startTime = performance.now();
  try {
    const ubsService = getUBSService();
    const health = await ubsService.checkHealth();
    return {
      installed: health.available,
      version: health.version ?? null,
      healthy: health.available,
      latencyMs: Math.round(performance.now() - startTime),
    };
  } catch {
    return {
      installed: false,
      version: null,
      healthy: false,
      latencyMs: Math.round(performance.now() - startTime),
    };
  }
}

async function getChecksumStatuses(): Promise<{
  registryGeneratedAt: string | null;
  registryAgeMs: number | null;
  toolsWithChecksums: number;
  isStale: boolean;
  tools: ChecksumStatus[];
}> {
  try {
    const registry = await loadToolRegistry();
    const toolsWithChecksums = await listToolsWithChecksums();

    const now = Date.now();
    const registryGeneratedAt = registry.generatedAt ?? null;
    const registryAgeMs = registryGeneratedAt
      ? now - new Date(registryGeneratedAt).getTime()
      : null;
    const isStale =
      registryAgeMs !== null && registryAgeMs > STALE_CHECKSUM_THRESHOLD_MS;

    const tools: ChecksumStatus[] = [];

    for (const toolId of SAFETY_TOOLS) {
      const checksumInfo = await getChecksumAge(toolId);
      if (checksumInfo) {
        const toolGenAt = checksumInfo.registryGeneratedAt ?? null;
        const toolAgeMs = toolGenAt
          ? now - new Date(toolGenAt).getTime()
          : null;
        tools.push({
          toolId,
          hasChecksums: checksumInfo.hasChecksums,
          checksumCount: checksumInfo.checksumCount,
          registryGeneratedAt: toolGenAt,
          ageMs: toolAgeMs,
          stale: toolAgeMs !== null && toolAgeMs > STALE_CHECKSUM_THRESHOLD_MS,
        });
      } else {
        tools.push({
          toolId,
          hasChecksums: false,
          checksumCount: 0,
          registryGeneratedAt: null,
          ageMs: null,
          stale: false,
        });
      }
    }

    return {
      registryGeneratedAt,
      registryAgeMs,
      toolsWithChecksums: toolsWithChecksums.length,
      isStale,
      tools,
    };
  } catch {
    return {
      registryGeneratedAt: null,
      registryAgeMs: null,
      toolsWithChecksums: 0,
      isStale: false,
      tools: SAFETY_TOOLS.map((toolId) => ({
        toolId,
        hasChecksums: false,
        checksumCount: 0,
        registryGeneratedAt: null,
        ageMs: null,
        stale: false,
      })),
    };
  }
}

// ============================================================================
// Routes
// ============================================================================

/**
 * GET /safety/posture - Get comprehensive safety posture
 *
 * Returns the installation status of DCG, SLB, and UBS safety tools,
 * along with ACFS checksum age for tool integrity verification.
 *
 * Now manifest-aware: uses ACFS manifest to determine which tools are required
 * and generates issues/recommendations based on manifest metadata.
 *
 * Used by the readiness UI to display safety visibility.
 */
safety.get("/posture", async (c) => {
  const log = getLogger();
  log.info("Checking safety posture");

  const startTime = performance.now();

  // Run all checks in parallel, including manifest query
  const [dcg, slb, ubs, checksumStatuses, manifestInfo] = await Promise.all([
    checkDcgStatus(),
    checkSlbStatus(),
    checkUbsStatus(),
    getChecksumStatuses(),
    getRequiredSafetyToolsFromManifest(),
  ]);

  const tools = { dcg, slb, ubs };
  const toolStatuses: Record<SafetyToolName, ToolStatus> = { dcg, slb, ubs };

  // Build summary using manifest-aware logic
  const allToolsInstalled = dcg.installed && slb.installed && ubs.installed;
  const allToolsHealthy = dcg.healthy && slb.healthy && ubs.healthy;
  const checksumsAvailable = checksumStatuses.toolsWithChecksums > 0;
  const checksumsStale = checksumStatuses.isStale;

  const issues: string[] = [];
  const recommendations: string[] = [];
  const requiredSafetyToolNames: string[] = [];

  // Check tool installation using manifest metadata
  for (const toolName of SAFETY_TOOL_NAMES) {
    const toolStatus = toolStatuses[toolName];
    const toolDef = manifestInfo.requiredTools.get(toolName);
    const isRequired = toolDef !== undefined;

    if (isRequired) {
      requiredSafetyToolNames.push(toolName);
    }

    // Only report missing tools that are required by the manifest
    if (!toolStatus.installed && isRequired) {
      issues.push(getToolMissingIssue(toolName, toolDef));
      recommendations.push(getToolInstallRecommendation(toolName, toolDef));
    }

    // Check tool health (installed but not healthy) - always report regardless of manifest
    if (toolStatus.installed && !toolStatus.healthy) {
      const displayName = toolDef?.displayName ?? toolName.toUpperCase();
      issues.push(`${displayName} is installed but not responding correctly`);
      recommendations.push(
        `Check ${displayName} configuration and try running: ${toolName} --version`,
      );
    }
  }

  // Check checksums
  if (!checksumsAvailable) {
    issues.push("No ACFS checksums available for tool verification");
    recommendations.push(
      "Ensure acfs.manifest.yaml is present and contains checksums",
    );
  }
  if (checksumsStale) {
    issues.push(
      `ACFS checksums are stale (older than ${Math.round(STALE_CHECKSUM_THRESHOLD_MS / (24 * 60 * 60 * 1000))} days)`,
    );
    recommendations.push("Refresh the ACFS manifest to get updated checksums");
  }

  // Add manifest-related issues
  if (manifestInfo.manifestMetadata.source === "fallback") {
    const errorCategory = manifestInfo.manifestMetadata.errorCategory;
    if (errorCategory === "manifest_missing") {
      issues.push("ACFS manifest not found - using fallback tool registry");
    } else if (errorCategory) {
      issues.push(`ACFS manifest error (${errorCategory}) - using fallback`);
    }
  }

  // Determine overall status
  let status: "healthy" | "degraded" | "unhealthy";
  if (allToolsInstalled && allToolsHealthy && !checksumsStale) {
    status = "healthy";
  } else if (allToolsInstalled) {
    status = "degraded";
  } else {
    status = "unhealthy";
  }

  const overallHealthy = status === "healthy";

  const response: SafetyPostureResponse = {
    status,
    timestamp: new Date().toISOString(),
    tools,
    checksums: {
      registryGeneratedAt: checksumStatuses.registryGeneratedAt,
      registryAgeMs: checksumStatuses.registryAgeMs,
      toolsWithChecksums: checksumStatuses.toolsWithChecksums,
      staleThresholdMs: STALE_CHECKSUM_THRESHOLD_MS,
      isStale: checksumStatuses.isStale,
      tools: checksumStatuses.tools,
    },
    manifest: manifestInfo.manifestMetadata,
    summary: {
      allToolsInstalled,
      allToolsHealthy,
      checksumsAvailable,
      checksumsStale,
      overallHealthy,
      issues,
      recommendations,
      requiredSafetyTools: requiredSafetyToolNames,
    },
  };

  const totalLatencyMs = Math.round(performance.now() - startTime);
  log.info(
    {
      status,
      dcgInstalled: dcg.installed,
      slbInstalled: slb.installed,
      ubsInstalled: ubs.installed,
      checksumsStale,
      manifestSource: manifestInfo.manifestMetadata.source,
      requiredSafetyTools: requiredSafetyToolNames,
      totalLatencyMs,
    },
    "Safety posture check complete",
  );

  const httpStatus = status === "unhealthy" ? 503 : 200;
  return sendResource(c, "safety_posture", response, httpStatus);
});

/**
 * GET /safety/tools - Get individual tool status
 *
 * Returns detailed status for a specific safety tool.
 */
safety.get("/tools", async (c) => {
  const log = getLogger();
  const tool = c.req.query("tool");
  const validTools = ["dcg", "slb", "ubs"] as const;

  if (tool) {
    // Validate tool name
    if (!validTools.includes(tool as (typeof validTools)[number])) {
      return sendValidationError(c, [
        {
          path: "query.tool",
          message: `Invalid tool name. Must be one of: ${validTools.join(", ")}`,
        },
      ]);
    }

    // Return specific tool status
    let status: ToolStatus;
    switch (tool) {
      case "dcg":
        status = await checkDcgStatus();
        break;
      case "slb":
        status = await checkSlbStatus();
        break;
      case "ubs":
        status = await checkUbsStatus();
        break;
      default:
        // TypeScript narrowing - should never reach here
        status = await checkDcgStatus();
    }
    log.debug({ tool, installed: status.installed }, "Tool status checked");
    return sendResource(c, "tool_status", { tool, ...status });
  }

  // Return all tool statuses
  const [dcg, slb, ubs] = await Promise.all([
    checkDcgStatus(),
    checkSlbStatus(),
    checkUbsStatus(),
  ]);

  log.debug("All tool statuses checked");
  return sendResource(c, "tool_statuses", {
    dcg,
    slb,
    ubs,
    summary: {
      total: 3,
      installed: [dcg, slb, ubs].filter((t) => t.installed).length,
      healthy: [dcg, slb, ubs].filter((t) => t.healthy).length,
    },
  });
});

/**
 * GET /safety/checksums - Get checksum status
 *
 * Returns ACFS checksum age and status for tool integrity verification.
 */
safety.get("/checksums", async (c) => {
  const log = getLogger();
  const checksumStatuses = await getChecksumStatuses();

  log.debug(
    {
      toolsWithChecksums: checksumStatuses.toolsWithChecksums,
      isStale: checksumStatuses.isStale,
    },
    "Checksum status checked",
  );

  return sendResource(c, "checksum_status", {
    ...checksumStatuses,
    staleThresholdMs: STALE_CHECKSUM_THRESHOLD_MS,
  });
});

// ============================================================================
// Human-in-the-Loop Approval Workflow Routes (approval.service.ts)
// ============================================================================

const CreateApprovalRequestSchema = z.object({
  agentId: z.string().min(1),
  sessionId: z.string().min(1),
  workspaceId: z.string().min(1),
  operation: z.object({
    type: z.enum([
      "filesystem",
      "git",
      "network",
      "execution",
      "resources",
      "content",
    ]),
    command: z.string().optional(),
    path: z.string().optional(),
    description: z.string().min(1),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
  rule: z
    .object({
      id: z.string().default("rule_default_approval"),
      name: z.string().default("Manual Approval Required"),
      description: z.string().default("Requires operator approval"),
      category: z
        .enum([
          "filesystem",
          "git",
          "network",
          "execution",
          "resources",
          "content",
        ])
        .default("execution"),
      conditions: z
        .array(
          z.object({
            field: z.string(),
            patternType: z.enum(["glob", "regex", "exact", "prefix", "suffix"]),
            pattern: z.string(),
            negate: z.boolean().optional(),
          }),
        )
        .default([]),
      conditionLogic: z.enum(["and", "or"]).default("and"),
      action: z.enum(["allow", "deny", "warn", "approve"]).default("approve"),
      severity: z.enum(["low", "medium", "high", "critical"]).default("high"),
      message: z.string().default("Operator approval required"),
      enabled: z.boolean().default(true),
    })
    .optional(),
  timeoutMinutes: z.number().min(1).max(1440).optional(),
  priority: z.enum(["low", "normal", "high", "urgent"]).optional(),
});

const DecideApprovalSchema = z.object({
  decision: z.enum(["approved", "denied"]),
  reason: z.string().optional(),
});

const CancelApprovalSchema = z.object({
  reason: z.string().optional(),
});

safety.get("/approvals", async (c) => {
  const status = c.req.query("status") as ApprovalStatus | undefined;
  const workspaceId = c.req.query("workspaceId");
  const agentId = c.req.query("agentId");
  const items = await listApprovals({
    ...(status !== undefined && { status }),
    ...(workspaceId !== undefined && { workspaceId }),
    ...(agentId !== undefined && { agentId }),
  });
  return sendList(c, items, { total: items.length });
});

safety.get("/approvals/stats", async (c) => {
  const workspaceId = c.req.query("workspaceId");
  const stats = await getApprovalStats(workspaceId);
  return sendResource(c, "approval_stats", stats);
});

safety.post("/approvals", async (c) => {
  try {
    const body = await c.req.json();
    const parsed = CreateApprovalRequestSchema.safeParse(body);
    if (!parsed.success) {
      return sendValidationError(c, transformZodError(parsed.error));
    }
    const data = parsed.data;
    const rule: SafetyRule = {
      id: data.rule?.id ?? "rule_default_approval",
      name: data.rule?.name ?? "Manual Approval Required",
      description: data.rule?.description ?? "Requires operator approval",
      category: (data.rule?.category ?? data.operation.type) as SafetyCategory,
      conditions: (data.rule?.conditions ?? []).map((cond) => ({
        field: cond.field,
        patternType: cond.patternType,
        pattern: cond.pattern,
        ...(cond.negate !== undefined && { negate: cond.negate }),
      })),
      conditionLogic: data.rule?.conditionLogic ?? "and",
      action: data.rule?.action ?? "approve",
      severity: data.rule?.severity ?? "high",
      message: data.rule?.message ?? "Operator approval required",
      enabled: data.rule?.enabled ?? true,
    };

    const created = await createApprovalRequest({
      agentId: data.agentId,
      sessionId: data.sessionId,
      workspaceId: data.workspaceId,
      operation: {
        type: data.operation.type,
        description: data.operation.description,
        ...(data.operation.command !== undefined && {
          command: data.operation.command,
        }),
        ...(data.operation.path !== undefined && { path: data.operation.path }),
        ...(data.operation.details !== undefined && {
          details: data.operation.details,
        }),
      },
      rule,
      ...(data.timeoutMinutes !== undefined && {
        timeoutMinutes: data.timeoutMinutes,
      }),
      ...(data.priority !== undefined && { priority: data.priority }),
    });
    return sendCreated(
      c,
      "approval_request",
      created,
      `/safety/approvals/${created.id}`,
    );
  } catch (error) {
    return sendError(
      c,
      "INVALID_REQUEST",
      error instanceof Error ? error.message : "Failed to create approval",
      400,
    );
  }
});

safety.get("/approvals/:id", async (c) => {
  const id = c.req.param("id");
  const item = await getApproval(id);
  if (!item) {
    return sendNotFound(c, "approval_request", id);
  }
  return sendResource(c, "approval_request", item);
});

safety.post("/approvals/:id/decide", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json().catch(() => ({}));
  const parsed = DecideApprovalSchema.safeParse(body);
  if (!parsed.success) {
    return sendValidationError(c, transformZodError(parsed.error));
  }
  const result = await decideApproval({
    requestId: id,
    decision: parsed.data.decision,
    decidedBy: getSafetyActor(c),
    ...(parsed.data.reason !== undefined && { reason: parsed.data.reason }),
  });
  if (!result.success) {
    if (result.error?.includes("not found")) {
      return sendNotFound(c, "approval_request", id);
    }
    return sendError(
      c,
      "APPROVAL_CONFLICT",
      result.error ?? "Cannot decide approval",
      409,
    );
  }
  return sendResource(c, "approval_decision", result);
});

safety.post("/approvals/:id/cancel", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json().catch(() => ({}));
  const parsed = CancelApprovalSchema.safeParse(body);
  if (!parsed.success) {
    return sendValidationError(c, transformZodError(parsed.error));
  }
  const result = await cancelApproval(
    id,
    getSafetyActor(c),
    parsed.data.reason,
  );
  if (!result.success) {
    if (result.error?.includes("not found")) {
      return sendNotFound(c, "approval_request", id);
    }
    return sendError(
      c,
      "APPROVAL_CONFLICT",
      result.error ?? "Cannot cancel approval",
      409,
    );
  }
  return sendResource(c, "approval_cancellation", result);
});

// ============================================================================
// Safety Guardrail Config, Rules, Pre-Flight, Violations & Emergency Stop
// (safety.service.ts)
// ============================================================================

const SafetyRuleCreateSchema = z.object({
  workspaceId: z.string().default("default"),
  name: z.string().min(1),
  description: z.string().default(""),
  category: z.enum([
    "filesystem",
    "git",
    "network",
    "execution",
    "resources",
    "content",
  ]),
  conditions: z
    .array(
      z.object({
        field: z.string().min(1),
        patternType: z.enum(["glob", "regex", "exact", "prefix", "suffix"]),
        pattern: z.string().min(1),
        negate: z.boolean().optional(),
      }),
    )
    .min(1),
  conditionLogic: z.enum(["and", "or"]).default("and"),
  action: z.enum(["allow", "deny", "warn", "approve"]).default("deny"),
  severity: z.enum(["low", "medium", "high", "critical"]).default("high"),
  message: z.string().min(1),
  enabled: z.boolean().default(true),
  alternatives: z.array(z.string()).optional(),
});

const PreFlightCheckSchema = z.object({
  workspaceId: z.string().default("default"),
  agentId: z.string().default("agent-default"),
  sessionId: z.string().default("session-default"),
  operation: z.object({
    type: z.enum([
      "filesystem",
      "git",
      "network",
      "execution",
      "resources",
      "content",
    ]),
    fields: z.record(z.string(), z.string()),
  }),
  context: z
    .object({
      taskDescription: z.string().optional(),
      recentHistory: z.array(z.string()).optional(),
    })
    .optional(),
  correlationId: z.string().optional(),
});

const RecordSafetyUsageSchema = z.object({
  workspaceId: z.string().default("default"),
  agentId: z.string().min(1),
  sessionId: z.string().min(1),
  tokens: z.number().min(0),
  dollars: z.number().min(0),
});

const EmergencyStopSchema = z.object({
  workspaceId: z.string().min(1),
  reason: z.string().min(1).default("Operator initiated emergency stop"),
});

safety.get("/config", async (c) => {
  const workspaceId = c.req.query("workspaceId") ?? "default";
  const config = await getSafetyConfig(workspaceId);
  return sendResource(c, "safety_config", config);
});

safety.put("/config", async (c) => {
  const workspaceId = c.req.query("workspaceId") ?? "default";
  const body = (await c.req.json().catch(() => ({}))) as Record<
    string,
    unknown
  >;
  const updated = await updateSafetyConfig(workspaceId, {
    ...(typeof body["name"] === "string" && { name: body["name"] }),
    ...(typeof body["description"] === "string" && {
      description: body["description"],
    }),
    ...(typeof body["enabled"] === "boolean" && { enabled: body["enabled"] }),
  });
  return sendResource(c, "safety_config", updated);
});

safety.post("/rules", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const parsed = SafetyRuleCreateSchema.safeParse(body);
    if (!parsed.success) {
      return sendValidationError(c, transformZodError(parsed.error));
    }
    const { workspaceId, ...ruleInput } = parsed.data;
    const created = await addRule(workspaceId, {
      name: ruleInput.name,
      description: ruleInput.description,
      category: ruleInput.category,
      conditions: ruleInput.conditions.map((cond) => ({
        field: cond.field,
        patternType: cond.patternType,
        pattern: cond.pattern,
        ...(cond.negate !== undefined && { negate: cond.negate }),
      })),
      conditionLogic: ruleInput.conditionLogic,
      action: ruleInput.action,
      severity: ruleInput.severity,
      message: ruleInput.message,
      enabled: ruleInput.enabled,
      ...(ruleInput.alternatives !== undefined && {
        alternatives: ruleInput.alternatives,
      }),
    });
    return sendCreated(
      c,
      "safety_rule",
      created,
      `/safety/rules/${created.id}`,
    );
  } catch (error) {
    return sendError(
      c,
      "INVALID_REQUEST",
      error instanceof Error ? error.message : "Failed to add safety rule",
      400,
    );
  }
});

safety.patch("/rules/:ruleId/toggle", async (c) => {
  const ruleId = c.req.param("ruleId");
  const body = (await c.req.json().catch(() => ({}))) as {
    workspaceId?: string;
    enabled?: boolean;
  };
  const workspaceId =
    body.workspaceId ?? c.req.query("workspaceId") ?? "default";
  const enabled = body.enabled ?? true;
  const updated = await toggleRule(workspaceId, ruleId, enabled);
  if (!updated) {
    return sendNotFound(c, "safety_rule", ruleId);
  }
  return sendResource(c, "safety_rule", updated);
});

safety.delete("/rules/:ruleId", async (c) => {
  const ruleId = c.req.param("ruleId");
  const workspaceId = c.req.query("workspaceId") ?? "default";
  const removed = await removeRule(workspaceId, ruleId);
  if (!removed) {
    return sendNotFound(c, "safety_rule", ruleId);
  }
  return sendResource(c, "safety_rule_deleted", {
    deleted: true,
    ruleId,
    workspaceId,
  });
});

safety.post("/preflight", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const parsed = PreFlightCheckSchema.safeParse(body);
  if (!parsed.success) {
    return sendValidationError(c, transformZodError(parsed.error));
  }
  const data = parsed.data;
  const result = await preFlightCheck({
    workspaceId: data.workspaceId,
    agentId: data.agentId,
    sessionId: data.sessionId,
    operation: {
      type: data.operation.type,
      fields: data.operation.fields,
    },
    ...(data.context !== undefined && {
      context: {
        ...(data.context.taskDescription !== undefined && {
          taskDescription: data.context.taskDescription,
        }),
        ...(data.context.recentHistory !== undefined && {
          recentHistory: data.context.recentHistory,
        }),
      },
    }),
    ...(data.correlationId !== undefined && {
      correlationId: data.correlationId,
    }),
  });
  return sendResource(c, "preflight_check_result", result);
});

safety.post("/usage", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const parsed = RecordSafetyUsageSchema.safeParse(body);
  if (!parsed.success) {
    return sendValidationError(c, transformZodError(parsed.error));
  }
  const { workspaceId, agentId, sessionId, tokens, dollars } = parsed.data;
  await recordUsage(workspaceId, agentId, sessionId, tokens, dollars);
  return sendResource(c, "safety_usage_recorded", {
    recorded: true,
    workspaceId,
    agentId,
    sessionId,
    tokens,
    dollars,
  });
});

safety.get("/violations", async (c) => {
  const workspaceId = c.req.query("workspaceId") ?? "default";
  const agentId = c.req.query("agentId");
  const sessionId = c.req.query("sessionId");
  const severity = c.req.query("severity") as SafetySeverity | undefined;
  const action = c.req.query("action") as
    | "blocked"
    | "warned"
    | "pending_approval"
    | undefined;
  const limitParam = c.req.query("limit");
  const limit = limitParam ? Number.parseInt(limitParam, 10) : 50;

  const items = await getViolations(workspaceId, {
    ...(agentId !== undefined && { agentId }),
    ...(sessionId !== undefined && { sessionId }),
    ...(severity !== undefined && { severity }),
    ...(action !== undefined && { action }),
    ...(!Number.isNaN(limit) && { limit }),
  });
  return sendList(c, items, { total: items.length });
});

safety.get("/violations/stats", async (c) => {
  const workspaceId = c.req.query("workspaceId") ?? "default";
  const stats = await getViolationStats(workspaceId);
  return sendResource(c, "safety_violation_stats", stats);
});

safety.get("/stats", async (c) => {
  const workspaceId = c.req.query("workspaceId") ?? "default";
  const stats = await getSafetyStats(workspaceId);
  return sendResource(c, "safety_stats", stats);
});

safety.get("/workspaces", (c) => {
  const workspaces = new Map(
    listAgentWorkspaces().map((workspace) => [
      workspace.workspaceId,
      workspace,
    ]),
  );
  for (const workspaceId of listSafetyWorkspaceIds()) {
    if (!workspaces.has(workspaceId))
      workspaces.set(workspaceId, {
        workspaceId,
        liveAgents: 0,
        savedAgents: 0,
      });
  }
  const items = [...workspaces.values()]
    .map((workspace) => ({
      ...workspace,
      emergencyStop: getEmergencyStopState(workspace.workspaceId),
    }))
    .sort(
      (a, b) =>
        b.liveAgents - a.liveAgents ||
        a.workspaceId.localeCompare(b.workspaceId),
    );
  return sendList(c, items, { total: items.length });
});

safety.get("/emergency-stop", (c) => {
  const workspaceId = c.req.query("workspaceId");
  if (!workspaceId)
    return sendError(c, "INVALID_REQUEST", "Select a workspace", 400);
  return sendResource(c, "emergency_stop", getEmergencyStopState(workspaceId));
});

safety.post("/emergency-stop", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = EmergencyStopSchema.safeParse(body);
  if (!parsed.success) {
    return sendValidationError(c, transformZodError(parsed.error));
  }
  const { workspaceId, reason } = parsed.data;
  const initiatedBy = getSafetyActor(c);
  // Persist the stop before closing and interrupting every locally owned agent.
  const activated = await emergencyStop(workspaceId, reason, initiatedBy);
  const attempt = pauseWorkspaceAgents(workspaceId);
  const saveProgress = () => {
    const progress = attempt.progress();
    return recordEmergencyStopOutcomes(
      workspaceId,
      activated.stopId!,
      progress.agents,
      progress.pending,
    );
  };
  saveProgress();
  const completed = attempt.settled.then(saveProgress);
  // The driver's cancellation contract remains owned until it actually settles.
  // A slow backend must not prevent the console from receiving the active stop.
  let timer: ReturnType<typeof setTimeout> | undefined;
  let state: ReturnType<typeof getEmergencyStopState>;
  try {
    state =
      (await Promise.race([
        completed,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), 1000);
        }),
      ])) ?? saveProgress();
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  // Promise.race retains the rejection handler for late receipt writes. Log a
  // failed late write while the durable admission stop remains in force.
  void completed.catch((error: unknown) =>
    getLogger().error(
      { error, workspaceId },
      "Unable to retain emergency interruption receipt",
    ),
  );
  return sendResource(
    c,
    "emergency_stop",
    {
      ...state,
      timestamp: new Date().toISOString(),
    },
    state.interruption?.pending ? 202 : 200,
  );
});

safety.delete("/emergency-stop", async (c) => {
  const workspaceId = c.req.query("workspaceId");
  if (!workspaceId)
    return sendError(c, "INVALID_REQUEST", "Select a workspace", 400);
  const clearedBy = getSafetyActor(c);
  const state = await clearEmergencyStop(workspaceId, clearedBy);
  return sendResource(c, "emergency_stop", {
    ...state,
    timestamp: new Date().toISOString(),
  });
});

export { safety };
