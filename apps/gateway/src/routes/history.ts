/**
 * History Routes - REST API endpoints for history tracking.
 *
 * Provides endpoints for querying, searching, and managing agent history.
 */

import { parseListQuery } from "@flywheel/shared/api/pagination";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { requireAdminMiddleware } from "../middleware/auth";
import { getLogger } from "../middleware/correlation";
import { AgentError, sendMessage } from "../services/agent";
import {
  type ExportOptions,
  type ExtractionType,
  exportHistory,
  extractFromOutput,
  getHistoryEntry,
  getHistoryStats,
  type HistoryOutcome,
  type HistoryQueryOptions,
  incrementReplayCount,
  pruneHistory,
  queryHistory,
  searchHistory,
  toggleStar,
} from "../services/history.service";
import {
  sendError,
  sendInternalError,
  sendList,
  sendNotFound,
  sendResource,
  sendValidationError,
} from "../utils/response";
import { transformZodError } from "../utils/validation";

const history = new Hono();

// Recorded prompts and responses carry the same operator-only access boundary
// as the agents that produced them, including export, replay and retention.
history.use("*", requireAdminMiddleware());

// ============================================================================
// Constants
// ============================================================================

/** Maximum items allowed in comma-separated list parameters */
const MAX_CSV_ITEMS = 50;

/** Maximum output string length for extraction (10MB) */
const MAX_EXTRACT_OUTPUT_LENGTH = 10_000_000;

/** Maximum custom regex pattern length */
const MAX_CUSTOM_PATTERN_LENGTH = 1000;

// ============================================================================
// Validation Schemas
// ============================================================================

const QueryParamsSchema = z.object({
  agentId: z.string().optional(),
  outcome: z.string().optional(),
  starred: z.string().optional(),
  startDate: z.string().datetime().optional(),
  endDate: z.string().datetime().optional(),
  search: z.string().optional(),
  tags: z.string().optional(),
});

const ExportSchema = z.object({
  format: z.enum(["json", "csv"]).default("json"),
  agentId: z.string().optional(),
  startDate: z.string().datetime().optional(),
  endDate: z.string().datetime().optional(),
});

const PruneSchema = z.object({
  olderThanDays: z.number().min(1).max(365),
});

const ReplaySchema = z.object({
  targetAgentId: z.string().trim().min(1),
  // The saved text may have been redacted. Only dispatch what was reviewed.
  expectedPrompt: z.string().min(1),
});

const replayAdmissionStatuses: Record<string, 400 | 404 | 409 | 429 | 503> = {
  AGENT_NOT_FOUND: 404,
  AGENT_ERROR_STATE: 409,
  AGENT_PAUSED: 409,
  AGENT_RECOVERY_BUSY: 409,
  CONTEXT_COMPACTION_BUSY: 409,
  QUOTA_EXCEEDED: 429,
  RATE_LIMITED: 429,
  COST_ACCOUNTING_UNAVAILABLE: 503,
  COST_RATE_CARD_MISSING: 409,
};

const ExtractSchema = z.object({
  type: z.enum([
    "code_blocks",
    "json",
    "file_paths",
    "urls",
    "errors",
    "custom",
  ]),
  output: z.string().max(MAX_EXTRACT_OUTPUT_LENGTH),
  language: z.string().max(50).optional(),
  customPattern: z.string().max(MAX_CUSTOM_PATTERN_LENGTH).optional(),
});

// ============================================================================
// Error Handler
// ============================================================================

function handleError(error: unknown, c: Context) {
  const log = getLogger();

  if (error instanceof z.ZodError) {
    return sendValidationError(c, transformZodError(error));
  }

  log.error({ error }, "Unexpected error in history route");
  return sendInternalError(c);
}

// ============================================================================
// List and Query Routes
// ============================================================================

/**
 * GET /history - List history entries with filters
 */
history.get("/", async (c) => {
  try {
    const params = QueryParamsSchema.parse({
      agentId: c.req.query("agentId"),
      outcome: c.req.query("outcome"),
      starred: c.req.query("starred"),
      startDate: c.req.query("startDate"),
      endDate: c.req.query("endDate"),
      search: c.req.query("search"),
      tags: c.req.query("tags"),
    });

    const listQuery = parseListQuery(
      {
        limit: c.req.query("limit"),
        cursor: c.req.query("cursor"),
      },
      { maxLimit: 200 },
    );

    // Build options conditionally (for exactOptionalPropertyTypes)
    const options: HistoryQueryOptions = {};
    if (params.agentId !== undefined) options.agentId = params.agentId;
    if (params.outcome !== undefined) {
      const outcomes = params.outcome.split(",").slice(0, MAX_CSV_ITEMS);
      options.outcome = outcomes as HistoryOutcome[];
    }
    if (params.starred === "true") options.starred = true;
    else if (params.starred === "false") options.starred = false;
    if (params.startDate !== undefined)
      options.startDate = new Date(params.startDate);
    if (params.endDate !== undefined)
      options.endDate = new Date(params.endDate);
    if (params.search !== undefined) options.search = params.search;
    if (params.tags !== undefined) {
      options.tags = params.tags.split(",").slice(0, MAX_CSV_ITEMS);
    }
    options.limit = listQuery.limit;
    if (listQuery.cursor !== undefined) options.cursor = listQuery.cursor;

    const result = await queryHistory(options);

    const listOptions: Parameters<typeof sendList>[2] = {
      hasMore: result.pagination.hasMore,
    };
    if (result.pagination.cursor) {
      listOptions.nextCursor = result.pagination.cursor;
    }
    return sendList(c, result.entries, listOptions);
  } catch (error) {
    return handleError(error, c);
  }
});

/**
 * GET /history/search - Full-text search history
 */
history.get("/search", async (c) => {
  try {
    const query = c.req.query("q");
    const agentId = c.req.query("agentId");
    const limitParam = c.req.query("limit");

    if (!query) {
      return sendValidationError(c, [
        {
          path: "q",
          message: "Query parameter 'q' is required",
        },
      ]);
    }

    // Build options conditionally (for exactOptionalPropertyTypes)
    const searchOptions: Parameters<typeof searchHistory>[1] = {};
    if (agentId !== undefined) searchOptions.agentId = agentId;
    if (limitParam) {
      const parsed = parseInt(limitParam, 10);
      if (!Number.isNaN(parsed)) searchOptions.limit = parsed;
    }

    const entries = await searchHistory(query, searchOptions);

    return sendList(c, entries);
  } catch (error) {
    return handleError(error, c);
  }
});

/**
 * GET /history/stats - Get usage statistics
 */
history.get("/stats", async (c) => {
  try {
    const agentId = c.req.query("agentId");
    const startDate = c.req.query("startDate");
    const endDate = c.req.query("endDate");

    // Build options conditionally (for exactOptionalPropertyTypes)
    const statsOptions: Parameters<typeof getHistoryStats>[0] = {};
    if (agentId !== undefined) statsOptions.agentId = agentId;
    if (startDate && !Number.isNaN(new Date(startDate).getTime()))
      statsOptions.startDate = new Date(startDate);
    if (endDate && !Number.isNaN(new Date(endDate).getTime()))
      statsOptions.endDate = new Date(endDate);

    const stats = await getHistoryStats(statsOptions);

    return sendResource(c, "history_stats", stats);
  } catch (error) {
    return handleError(error, c);
  }
});

/**
 * GET /history/:id - Get entry details
 */
history.get("/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const entry = await getHistoryEntry(id);

    if (!entry) {
      return sendNotFound(c, "history_entry", id);
    }

    return sendResource(c, "history_entry", entry);
  } catch (error) {
    return handleError(error, c);
  }
});

// ============================================================================
// Actions
// ============================================================================

/**
 * POST /history/:id/star - Star/unstar entry
 */
history.post("/:id/star", async (c) => {
  try {
    const id = c.req.param("id");
    const entry = await toggleStar(id);

    if (!entry) {
      return sendNotFound(c, "history_entry", id);
    }

    return sendResource(c, "history_entry", entry);
  } catch (error) {
    return handleError(error, c);
  }
});

/**
 * POST /history/:id/replay - Replay prompt to agent
 */
history.post("/:id/replay", async (c) => {
  try {
    const id = c.req.param("id");
    const input = ReplaySchema.parse(await c.req.json().catch(() => null));
    const key = c.req.header("Idempotency-Key");
    if (!key || key.length < 8 || key.length > 256) {
      return sendValidationError(c, [
        {
          path: "Idempotency-Key",
          message:
            "A stable Idempotency-Key between 8 and 256 characters is required for replay",
        },
      ]);
    }
    const entry = await getHistoryEntry(id);

    if (!entry) {
      return sendNotFound(c, "history_entry", id);
    }

    if (entry.outcome === "pending") {
      return sendError(
        c,
        "HISTORY_ENTRY_PENDING",
        "This recorded turn is still pending. Wait for its completion or interrupt the original operation before replaying it.",
        409,
        {
          details: { delivery: "not_sent" },
        },
      );
    }
    if (entry.prompt !== input.expectedPrompt) {
      return sendError(
        c,
        "HISTORY_PROMPT_CHANGED",
        "The recorded prompt changed. Refresh and review the saved text before replaying it.",
        409,
        {
          details: { delivery: "not_sent" },
        },
      );
    }

    let receipt: Awaited<ReturnType<typeof sendMessage>>;
    try {
      // Ordinary agent admission applies: pause/recovery, cost controls and
      // history recording. Old system privileges/context packs are not replayed.
      receipt = await sendMessage(input.targetAgentId, "user", entry.prompt);
    } catch (error) {
      const status =
        error instanceof AgentError
          ? replayAdmissionStatuses[error.code]
          : undefined;
      if (status && error instanceof AgentError) {
        return sendError(c, error.code, error.message, status, {
          details: {
            delivery: "not_sent",
            historyEntryId: id,
            targetAgentId: input.targetAgentId,
          },
        });
      }
      getLogger().warn(
        { error, historyEntryId: id, targetAgentId: input.targetAgentId },
        "History replay dispatch could not be confirmed",
      );
      // 409 is retained by the durable idempotency middleware. A provider may
      // have accepted a send whose response was lost; do not invite re-dispatch.
      return sendError(
        c,
        "HISTORY_REPLAY_UNCERTAIN",
        "The gateway could not confirm whether the target agent accepted this prompt. Inspect that agent's history and output before starting another replay.",
        409,
        {
          severity: "terminal",
          recoverable: false,
          details: {
            delivery: "uncertain",
            historyEntryId: id,
            targetAgentId: input.targetAgentId,
          },
        },
      );
    }

    let replayCount: number | null = null;
    try {
      replayCount = await incrementReplayCount(id);
    } catch (error) {
      getLogger().warn(
        { error, historyEntryId: id, messageId: receipt.messageId },
        "Replay accepted but its history counter could not be saved",
      );
    }
    // Once admitted, a pruned source or a statistics write failure cannot turn
    // the accepted send into a failed response and cause duplicate work.
    return sendResource(
      c,
      "history_replay",
      {
        historyEntryId: id,
        originalAgentId: entry.agentId,
        targetAgentId: input.targetAgentId,
        ...receipt,
        replayCount,
        replayCountRecorded: replayCount !== null,
      },
      202,
    );
  } catch (error) {
    return handleError(error, c);
  }
});

/**
 * POST /history/export - Export history
 */
history.post("/export", async (c) => {
  try {
    const body = await c.req.json();
    const validated = ExportSchema.parse(body);

    // Build options conditionally (for exactOptionalPropertyTypes)
    const exportOptions: ExportOptions = {
      format: validated.format,
    };
    if (validated.agentId !== undefined)
      exportOptions.agentId = validated.agentId;
    if (validated.startDate)
      exportOptions.startDate = new Date(validated.startDate);
    if (validated.endDate) exportOptions.endDate = new Date(validated.endDate);

    const content = await exportHistory(exportOptions);

    const contentType =
      validated.format === "json" ? "application/json" : "text/csv";
    const filename = `history-export-${Date.now()}.${validated.format}`;

    return new Response(content, {
      headers: {
        "Content-Type": contentType,
        "Content-Disposition": `attachment; filename="${filename}"`,
      },
    });
  } catch (error) {
    return handleError(error, c);
  }
});

/**
 * DELETE /history/prune - Prune old entries
 */
history.delete("/prune", async (c) => {
  try {
    const body = await c.req.json();
    const validated = PruneSchema.parse(body);

    const olderThan = new Date();
    olderThan.setDate(olderThan.getDate() - validated.olderThanDays);

    const deletedCount = await pruneHistory(olderThan);

    return sendResource(c, "prune_result", {
      deletedCount,
      olderThan: olderThan.toISOString(),
    });
  } catch (error) {
    return handleError(error, c);
  }
});

// ============================================================================
// Output Extraction
// ============================================================================

/**
 * POST /history/extract - Extract structured content from output
 */
history.post("/extract", async (c) => {
  try {
    const body = await c.req.json();
    const validated = ExtractSchema.parse(body);

    // Build options conditionally (for exactOptionalPropertyTypes)
    const extractOptions: Parameters<typeof extractFromOutput>[2] = {};
    if (validated.language !== undefined)
      extractOptions.language = validated.language;
    if (validated.customPattern !== undefined)
      extractOptions.customPattern = validated.customPattern;

    const result = extractFromOutput(
      validated.output,
      validated.type as ExtractionType,
      extractOptions,
    );

    return sendResource(c, "extraction_result", {
      ...result,
      type: validated.type,
    });
  } catch (error) {
    return handleError(error, c);
  }
});

export { history };
