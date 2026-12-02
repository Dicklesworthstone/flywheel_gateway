/**
 * Scanner Routes - REST API for UBS (Ultimate Bug Scanner) integration.
 *
 * Provides endpoints for:
 * - Running scans on files or projects
 * - Retrieving and filtering findings
 * - Dismissing findings
 * - Viewing scan history
 * - Creating beads from findings
 */

import { type Context, Hono } from "hono";
import { z } from "zod";
import { requireAdminMiddleware } from "../middleware/auth";
import { getLogger } from "../middleware/correlation";
import {
  type Finding,
  FindingBeadError,
  type FindingFilter,
  getUBSService,
  type ScanOptions,
} from "../services/ubs.service";
import {
  sendCreated,
  sendError,
  sendInternalError,
  sendList,
  sendNotFound,
  sendResource,
  sendValidationError,
} from "../utils/response";
import { transformZodError } from "../utils/validation";

const scanner = new Hono();
scanner.use("*", requireAdminMiddleware());

// ============================================================================
// Validation Schemas
// ============================================================================

const RunScanSchema = z.object({
  paths: z.array(z.string().min(1)).optional(),
  staged: z.boolean().optional(),
  diff: z.boolean().optional(),
  languages: z.array(z.string()).optional(),
  categories: z.array(z.number().int()).optional(),
  skipCategories: z.array(z.number().int()).optional(),
  profile: z.enum(["strict", "loose"]).optional(),
  failOnWarning: z.boolean().optional(),
  exclude: z.array(z.string()).optional(),
  rulesDir: z.string().optional(),
});

const DismissFindingSchema = z.object({
  dismissedBy: z.string().trim().min(1),
  reason: z.string().trim().min(1).max(500),
});

const FindingsQuerySchema = z.object({
  severity: z.enum(["critical", "high", "medium", "low"]).optional(),
  type: z.enum(["bug", "security", "performance", "style"]).optional(),
  status: z.enum(["open", "dismissed", "fixed"]).optional(),
  file: z.string().optional(),
  category: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

const CreateBeadSchema = z.object({
  agentId: z.string().min(1).optional(),
  priority: z.number().int().min(0).max(4).optional(),
});

const LinkBeadSchema = z.object({ beadId: z.string().trim().min(1).max(200) });

// ============================================================================
// Error Handler
// ============================================================================

class InvalidScannerRequestBody extends Error {}

function handleError(error: unknown, c: Context) {
  const log = getLogger();

  if (error instanceof z.ZodError) {
    return sendValidationError(c, transformZodError(error));
  }

  if (error instanceof InvalidScannerRequestBody) {
    return sendError(
      c,
      "INVALID_JSON",
      "Request body must contain valid JSON",
      400,
    );
  }

  if (error instanceof FindingBeadError) {
    return sendError(
      c,
      error.code,
      error.message,
      error.code === "FINDING_NOT_FOUND" ? 404 : 409,
    );
  }

  log.error({ error }, "Unexpected error in scanner route");
  return sendInternalError(c);
}

function serializeFinding(finding: Finding) {
  return { ...finding, dismissedAt: finding.dismissedAt?.toISOString() };
}

async function readOptionalJson(c: Context): Promise<unknown> {
  const body = await c.req.text();
  try {
    return body.trim() ? JSON.parse(body) : {};
  } catch {
    throw new InvalidScannerRequestBody();
  }
}

// ============================================================================
// Routes
// ============================================================================

/**
 * POST /scanner/run - Run a scan
 *
 * Starts a new UBS scan with the specified options. Returns the scan result
 * including all findings.
 */
scanner.post("/run", async (c) => {
  try {
    const body = await readOptionalJson(c);
    const validated = RunScanSchema.parse(body);
    const log = getLogger();

    log.info({ options: validated }, "Starting scanner run");

    const service = getUBSService();

    // Build scan options conditionally
    const options: ScanOptions = {};
    if (validated.paths !== undefined) options.paths = validated.paths;
    if (validated.staged !== undefined) options.staged = validated.staged;
    if (validated.diff !== undefined) options.diff = validated.diff;
    if (validated.languages !== undefined)
      options.languages = validated.languages;
    if (validated.categories !== undefined)
      options.categories = validated.categories;
    if (validated.skipCategories !== undefined)
      options.skipCategories = validated.skipCategories;
    if (validated.profile !== undefined) options.profile = validated.profile;
    if (validated.failOnWarning !== undefined)
      options.failOnWarning = validated.failOnWarning;
    if (validated.exclude !== undefined) options.exclude = validated.exclude;
    if (validated.rulesDir !== undefined) options.rulesDir = validated.rulesDir;

    const result = await service.runScan(
      Object.keys(options).length > 0 ? options : undefined,
    );

    return sendCreated(
      c,
      "scan",
      {
        scanId: result.scanId,
        status: result.status,
        exitCode: result.exitCode,
        startedAt: result.startedAt.toISOString(),
        completedAt: result.completedAt.toISOString(),
        durationMs: result.durationMs,
        filesScanned: result.filesScanned,
        findingsCount: result.findings.length,
        summary: result.summary,
        findings: result.findings.map(serializeFinding),
        error: result.error,
      },
      `/scanner/scans/${result.scanId}`,
    );
  } catch (error) {
    return handleError(error, c);
  }
});

/**
 * GET /scanner/findings - Get findings with optional filters
 */
scanner.get("/findings", async (c) => {
  try {
    const query = FindingsQuerySchema.parse({
      severity: c.req.query("severity"),
      type: c.req.query("type"),
      status: c.req.query("status"),
      file: c.req.query("file"),
      category: c.req.query("category"),
      limit: c.req.query("limit"),
      offset: c.req.query("offset"),
    });

    const service = getUBSService();

    // Build filter conditionally
    const filter: FindingFilter = {};
    if (query.severity !== undefined) filter.severity = query.severity;
    if (query.type !== undefined) filter.type = query.type;
    if (query.status !== undefined) filter.status = query.status;
    if (query.file !== undefined) filter.file = query.file;
    if (query.category !== undefined) filter.category = query.category;
    if (query.limit !== undefined) filter.limit = query.limit;
    if (query.offset !== undefined) filter.offset = query.offset;

    // Request one extra item to determine if there are more results
    const requestedLimit = query.limit ?? 100;
    const filterWithExtra: FindingFilter = {
      ...filter,
      limit: requestedLimit + 1,
    };

    const findings = service.getFindings(
      Object.keys(filter).length > 0
        ? filterWithExtra
        : { limit: requestedLimit + 1 },
    );

    // Check if we got more than requested (indicates more results exist)
    const hasMore = findings.length > requestedLimit;
    const resultFindings = hasMore
      ? findings.slice(0, requestedLimit)
      : findings;

    return sendList(c, resultFindings.map(serializeFinding), {
      hasMore,
    });
  } catch (error) {
    return handleError(error, c);
  }
});

/**
 * GET /scanner/findings/:id - Get a specific finding
 */
scanner.get("/findings/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const service = getUBSService();
    const finding = service.getFinding(id);

    if (!finding) {
      return sendNotFound(c, "finding", id);
    }

    return sendResource(c, "finding", serializeFinding(finding));
  } catch (error) {
    return handleError(error, c);
  }
});

/**
 * POST /scanner/findings/:id/dismiss - Dismiss a finding
 */
scanner.post("/findings/:id/dismiss", async (c) => {
  try {
    const id = c.req.param("id");
    const body = await readOptionalJson(c);
    const validated = DismissFindingSchema.parse(body);

    const service = getUBSService();
    const success = service.dismissFinding(
      id,
      validated.dismissedBy,
      validated.reason,
    );

    if (!success) {
      return sendNotFound(c, "finding", id);
    }

    const finding = service.getFinding(id);
    if (!finding) {
      // Should not happen since dismissFinding succeeded, but handle gracefully
      return sendNotFound(c, "finding", id);
    }

    return sendResource(c, "finding", serializeFinding(finding));
  } catch (error) {
    return handleError(error, c);
  }
});

/**
 * POST /scanner/findings/:id/create-bead - Create a bead from a finding
 *
 * Creates a new bead (issue) in the beads system from the finding.
 */
scanner.post("/findings/:id/create-bead", async (c) => {
  try {
    const id = c.req.param("id");
    const body = await readOptionalJson(c);
    const validated = CreateBeadSchema.parse(body);

    const service = getUBSService();
    const result = await service.createBead(id, {
      ...(validated.priority !== undefined && { priority: validated.priority }),
      ...(validated.agentId !== undefined && { agentId: validated.agentId }),
    });
    return sendCreated(
      c,
      "bead",
      result,
      `/beads/${encodeURIComponent(result.beadId)}`,
    );
  } catch (error) {
    return handleError(error, c);
  }
});

/** Verify an existing bead after an interrupted creation; this never runs br create. */
scanner.post("/findings/:id/link-bead", async (c) => {
  try {
    const { beadId } = LinkBeadSchema.parse(await readOptionalJson(c));
    const result = await getUBSService().linkBead(c.req.param("id"), beadId);
    return sendResource(c, "bead", result);
  } catch (error) {
    return handleError(error, c);
  }
});

/**
 * GET /scanner/history - Get scan history
 */
scanner.get("/history", async (c) => {
  try {
    const limitParam = c.req.query("limit");
    const parsedLimit = limitParam ? parseInt(limitParam, 10) : 50;
    const limit = Number.isNaN(parsedLimit) ? 50 : Math.min(parsedLimit, 100);

    const service = getUBSService();
    const history = service.getScanHistory(limit);

    return sendList(
      c,
      history.map((entry) => ({
        scanId: entry.scanId,
        startedAt: entry.startedAt.toISOString(),
        completedAt: entry.completedAt.toISOString(),
        durationMs: entry.durationMs,
        exitCode: entry.exitCode,
        filesScanned: entry.filesScanned,
        totalFindings: entry.totalFindings,
        criticalFindings: entry.criticalFindings,
      })),
    );
  } catch (error) {
    return handleError(error, c);
  }
});

/**
 * GET /scanner/scans/:id - Get a specific scan result
 */
scanner.get("/scans/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const service = getUBSService();
    const scan = service.getScan(id);

    if (!scan) {
      return sendNotFound(c, "scan", id);
    }

    return sendResource(c, "scan", {
      scanId: scan.scanId,
      status: scan.status,
      exitCode: scan.exitCode,
      startedAt: scan.startedAt.toISOString(),
      completedAt: scan.completedAt.toISOString(),
      durationMs: scan.durationMs,
      filesScanned: scan.filesScanned,
      findingsCount: scan.findings.length,
      summary: scan.summary,
      findings: scan.findings.map(serializeFinding),
      error: scan.error,
    });
  } catch (error) {
    return handleError(error, c);
  }
});

/**
 * GET /scanner/stats - Get scanner statistics
 */
scanner.get("/stats", async (c) => {
  try {
    const service = getUBSService();
    const stats = service.getStats();
    return sendResource(c, "scanner_stats", stats);
  } catch (error) {
    return handleError(error, c);
  }
});

/**
 * GET /scanner/health - Check scanner health
 */
scanner.get("/health", async (c) => {
  try {
    const service = getUBSService();
    const health = await service.checkHealth();
    return sendResource(c, "scanner_health", health);
  } catch (error) {
    return handleError(error, c);
  }
});

export { scanner };
