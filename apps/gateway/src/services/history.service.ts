/**
 * History Service - Tracks agent activity and prompt/response history.
 *
 * Provides comprehensive history tracking including:
 * - Prompt and response recording
 * - Token usage tracking
 * - Outcome recording
 * - Full-text search
 * - Export capabilities
 */

import { AsyncLocalStorage } from "node:async_hooks";
import {
  AgentBusyError,
  type AgentEvent,
  type SendResult,
} from "@flywheel/agent-drivers";
import { createCursor, decodeCursor } from "@flywheel/shared/api/pagination";
import { and, desc, eq, gte, inArray, lt, lte, or, sql } from "drizzle-orm";
import { db } from "../db";
import { history as historyTable } from "../db/schema";
import { getCorrelationId } from "../middleware/correlation";
import { redactSensitiveData } from "./audit-redaction.service";
import { logger } from "./logger";
import { invalidateAgentAnalytics } from "./query-cache";
import { isReDoSPattern } from "./safety-rules.engine";

// ============================================================================
// Types
// ============================================================================

export type HistoryOutcome =
  | "success"
  | "failure"
  | "interrupted"
  | "timeout"
  | "pending";

export interface HistoryEntry {
  id: string;
  agentId: string;
  timestamp: Date;
  prompt: string;
  promptTokens: number;
  responseSummary: string;
  responseTokens: number;
  durationMs: number;
  outcome: HistoryOutcome;
  error?: string;
  tags: string[];
  starred: boolean;
  replayCount: number;
  metadata?: Record<string, unknown>;
}

export interface HistoryInput {
  prompt: string;
  promptTokens?: number;
  contextPackId?: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
}

export interface HistoryOutput {
  responseSummary: string;
  responseTokens?: number;
  outcome: HistoryOutcome;
  error?: string;
}

export interface HistoryStats {
  totalEntries: number;
  totalPromptTokens: number;
  totalResponseTokens: number;
  averageDurationMs: number;
  outcomeDistribution: Record<HistoryOutcome, number>;
  entriesByDay: Array<{ date: string; count: number }>;
}

export interface HistoryQueryOptions {
  agentId?: string;
  outcome?: HistoryOutcome[];
  starred?: boolean;
  startDate?: Date;
  endDate?: Date;
  search?: string;
  tags?: string[];
  limit?: number;
  cursor?: string;
}

// ============================================================================
// ID Generation
// ============================================================================

function generateHistoryId(): string {
  const timestamp = Date.now().toString(36);
  const random = crypto.randomUUID().replace(/-/g, "");
  return `hist_${timestamp}_${random}`;
}

// ============================================================================
// History Entry Management
// ============================================================================

/**
 * Create a new history entry when an agent interaction starts.
 */
export async function createHistoryEntry(
  agentId: string,
  input: HistoryInput,
): Promise<HistoryEntry> {
  const correlationId = getCorrelationId();
  const log = logger.child({ correlationId, agentId });

  const entry = insertHistoryEntry(agentId, input);

  log.info(
    { entryId: entry.id, promptTokens: entry.promptTokens },
    "History entry created",
  );

  return entry;
}

/** Write before dispatch without introducing an asynchronous admission gap. */
function insertHistoryEntry(
  agentId: string,
  input: HistoryInput,
  id = generateHistoryId(),
  now = new Date(),
): HistoryEntry {
  input = redactSensitiveData(input);

  // Build entry conditionally (for exactOptionalPropertyTypes)
  const entry: HistoryEntry = {
    id,
    agentId,
    timestamp: now,
    prompt: input.prompt,
    promptTokens: input.promptTokens ?? estimateTokens(input.prompt),
    responseSummary: "",
    responseTokens: 0,
    durationMs: 0,
    outcome: "pending",
    tags: input.tags ?? [],
    starred: false,
    replayCount: 0,
  };
  if (input.metadata) entry.metadata = input.metadata;

  // Store in database
  db.insert(historyTable)
    .values({
      id,
      agentId,
      command: "send",
      input: {
        prompt: input.prompt,
        promptTokens: entry.promptTokens,
        contextPackId: input.contextPackId,
        tags: input.tags,
        metadata: input.metadata,
      },
      output: null,
      durationMs: 0,
      createdAt: now,
    })
    .run();

  // Invalidate analytics cache for this agent
  invalidateAgentAnalytics(agentId);

  return entry;
}

/**
 * Complete a history entry with the response.
 */
export async function completeHistoryEntry(
  entryId: string,
  output: HistoryOutput,
  durationMs: number,
): Promise<HistoryEntry | null> {
  output = redactSensitiveData(output);
  const correlationId = getCorrelationId();
  const log = logger.child({ correlationId, entryId });

  // Get existing entry
  const rows = await db
    .select()
    .from(historyTable)
    .where(eq(historyTable.id, entryId))
    .limit(1);

  const row = rows[0];
  if (!row) {
    return null;
  }
  const inputData = row.input as Record<string, unknown> | null;

  // Update with output
  await db
    .update(historyTable)
    .set({
      output: {
        responseSummary: output.responseSummary,
        responseTokens:
          output.responseTokens ?? estimateTokens(output.responseSummary),
        outcome: output.outcome,
        error: output.error,
      },
      durationMs,
    })
    .where(eq(historyTable.id, entryId));

  // Invalidate analytics cache for this agent
  invalidateAgentAnalytics(row.agentId);

  // Build entry conditionally (for exactOptionalPropertyTypes)
  // Use bracket notation for index signature access
  const entry: HistoryEntry = {
    id: entryId,
    agentId: row.agentId,
    timestamp: row.createdAt,
    prompt: (inputData?.["prompt"] as string) ?? "",
    promptTokens: (inputData?.["promptTokens"] as number) ?? 0,
    responseSummary: output.responseSummary,
    responseTokens:
      output.responseTokens ?? estimateTokens(output.responseSummary),
    durationMs,
    outcome: output.outcome,
    tags: (inputData?.["tags"] as string[]) ?? [],
    starred: false,
    replayCount: 0,
  };
  if (output.error) entry.error = output.error;
  const metadata = inputData?.["metadata"] as
    | Record<string, unknown>
    | undefined;
  if (metadata) entry.metadata = metadata;

  log.info(
    {
      entryId,
      outcome: output.outcome,
      responseTokens: entry.responseTokens,
      durationMs,
    },
    "History entry completed",
  );

  return entry;
}

interface ManagedHistoryTurn {
  id: string;
  input: HistoryInput;
  startedAt: number;
  completedAt: number | undefined;
  persisted: boolean;
  observed: boolean;
  response: string;
  promptTokens: number;
  responseTokens: number;
  usageIds: Set<string>;
  outcome: HistoryOutcome;
  error: string | undefined;
  execution: {
    dispatch: "requested" | "accepted" | "rejected" | "uncertain";
    observation: "active" | "completed" | "detached";
    eventMode: "emission_order" | "stream_order";
    startedAt: string;
    completedAt?: string;
    messageId?: string;
    queued?: boolean;
    dispatchError?: string;
    stopReason?: string;
    promptTruncated: boolean;
    responseTruncated: boolean;
    usageSource: "unavailable" | "provider";
    usageIncomplete: boolean;
  };
}

/**
 * A new gateway owner cannot infer what happened after the previous observer
 * disappeared. Call synchronously while this agent has no local live owner.
 * Preserve a confirmed admission and its pending outcome for operator recovery.
 */
export function detachManagedHistoryObservations(
  agentId: string,
  reason: string,
): void {
  try {
    db.update(historyTable)
      .set({
        input: sql`CAST(json_set(${historyTable.input},
          '$.metadata.execution.observation', 'detached',
          '$.metadata.execution.stopReason', ${reason},
          '$.metadata.execution.detachedAt', ${new Date().toISOString()},
          '$.metadata.execution.dispatch', CASE
            WHEN json_extract(${historyTable.input}, '$.metadata.execution.dispatch') = 'accepted'
            THEN 'accepted' ELSE 'uncertain' END) AS BLOB)`,
      })
      .where(
        and(
          eq(historyTable.agentId, agentId),
          sql`json_extract(${historyTable.input}, '$.metadata.source') = 'managed_agent'`,
          sql`json_extract(${historyTable.input}, '$.metadata.execution.observation') = 'active'`,
          sql`COALESCE(json_extract(${historyTable.output}, '$.outcome'), 'pending') = 'pending'`,
        ),
      )
      .run();
    invalidateAgentAnalytics(agentId);
  } catch (error) {
    try {
      logger.error({ error, agentId }, "History recovery recording failed");
    } catch {
      // History bookkeeping cannot prevent recovery of the underlying runtime.
    }
  }
}

/**
 * One recorder belongs to one exact managed runtime, never merely its agent ID.
 * Source observers preserve turn boundaries even when the output iterator is
 * backlogged. Async context also keeps late SDK callbacks with their own send.
 * Custom drivers without observers fall back to their stream's FIFO boundaries.
 */
export class AgentHistoryRecorder {
  private readonly dispatchContext =
    new AsyncLocalStorage<ManagedHistoryTurn>();
  private readonly turns = new Map<string, ManagedHistoryTurn>();
  private activeIds: string[] = [];
  private closed = false;
  private readonly maxTurns = 16;
  private readonly maxResponseChars = 32_768;
  private readonly maxPromptChars = 65_536;
  private readonly maxUsageIds = 2048;

  constructor(
    private readonly agentId: string,
    private readonly metadata: Record<string, unknown>,
    private readonly eventMode: "emission_order" | "stream_order",
  ) {}

  /** Persist intent first; a resolved send is admission, not task completion. */
  async dispatch(
    input: HistoryInput,
    send: () => Promise<SendResult>,
  ): Promise<SendResult> {
    if (this.closed) return send();
    const turn = this.begin(input);
    if (!turn) return send();
    try {
      const result = await this.dispatchContext.run(turn, send);
      turn.execution.dispatch = "accepted";
      turn.execution.messageId = result.messageId;
      turn.execution.queued = result.queued;
      this.persist(turn);
      return result;
    } catch (error) {
      if (
        error instanceof AgentBusyError &&
        error.agentId === this.agentId &&
        !turn.observed
      ) {
        // This typed refusal proves that dispatch did not begin. Retain its
        // terminal audit entry without occupying the live turn's observation
        // budget or attributing that turn's later output to a refused prompt.
        turn.execution.dispatch = "rejected";
        turn.execution.dispatchError = this.redactError(error);
        turn.error = turn.execution.dispatchError;
        this.finish(turn, "failure", "agent_busy");
        this.turns.delete(turn.id);
        throw error;
      }
      // A transport error may follow provider acceptance. Keep an unobserved
      // attempt pending, and preserve an already observed terminal outcome.
      turn.execution.dispatch = "uncertain";
      turn.execution.dispatchError = this.redactError(error);
      if (turn.outcome === "pending") turn.error = turn.execution.dispatchError;
      if (!turn.observed && this.activeIds[0] !== turn.id) {
        // A rejected concurrent send must not steal the live turn's events.
        this.activeIds = this.activeIds.filter((id) => id !== turn.id);
        turn.execution.observation = "detached";
      }
      this.persist(turn);
      throw error;
    }
  }

  observe(event: AgentEvent): void {
    if (this.closed) return;
    try {
      if (event.agentId !== this.agentId) return;
      if (event.type === "terminated") {
        for (const id of [...this.activeIds]) {
          const turn = this.turns.get(id);
          if (turn) {
            this.finish(
              turn,
              event.reason === "error" ? "failure" : "interrupted",
              `agent_terminated:${event.reason}`,
            );
          }
        }
        return;
      }

      const scoped = this.dispatchContext.getStore();
      // Never attribute a callback from an evicted/retired send to a newer one.
      if (scoped && this.turns.get(scoped.id) !== scoped) return;
      const turn = scoped ?? this.turns.get(this.activeIds[0] ?? "");
      if (!turn) return;
      turn.observed = true;

      if (event.type === "output") {
        if (event.output.type === "text" && !turn.execution.responseTruncated) {
          const combined = String(
            redactSensitiveData(turn.response + event.output.content),
          );
          turn.response = combined.slice(0, this.maxResponseChars);
          turn.execution.responseTruncated =
            combined.length > this.maxResponseChars;
          this.persist(turn);
        }
      } else if (event.type === "usage") {
        if (turn.usageIds.has(event.eventId)) return;
        const prompt = event.usage.promptTokens;
        const response = event.usage.completionTokens;
        if (
          turn.usageIds.size >= this.maxUsageIds ||
          !Number.isSafeInteger(prompt) ||
          prompt < 0 ||
          !Number.isSafeInteger(response) ||
          response < 0 ||
          !Number.isSafeInteger(turn.promptTokens + prompt) ||
          !Number.isSafeInteger(turn.responseTokens + response)
        ) {
          turn.execution.usageIncomplete = true;
        } else {
          turn.usageIds.add(event.eventId);
          turn.promptTokens += prompt;
          turn.responseTokens += response;
          turn.execution.usageSource = "provider";
        }
        this.persist(turn);
      } else if (event.type === "error") {
        turn.error = this.redactError(event.error);
        this.persist(turn);
      } else if (event.type === "interrupt") {
        this.finish(
          turn,
          event.reason === "timeout" ? "timeout" : "interrupted",
          `interrupt:${event.reason}`,
        );
      } else if (event.type === "state_change") {
        if (event.newState === "idle") {
          // waiting_input can be a permission prompt in a still-running turn.
          // Only the driver's actual idle boundary establishes completion.
          if (
            turn.outcome === "pending" ||
            (turn.outcome === "failure" &&
              turn.execution.dispatch === "uncertain")
          )
            this.finish(turn, "success", "driver_idle");
        } else if (event.newState === "error") {
          this.finish(turn, "failure", "driver_error");
        }
      }
    } catch (error) {
      this.reportFailure(error, "History event recording failed");
    }
  }

  /** Flush and release bounded buffers without inventing an execution result. */
  close(reason: string, terminated = false): void {
    if (this.closed) return;
    for (const id of [...this.activeIds]) {
      const turn = this.turns.get(id);
      if (!turn) continue;
      if (terminated) {
        this.finish(turn, "interrupted", reason);
      } else {
        turn.execution.observation = "detached";
        turn.execution.stopReason = reason;
        this.persist(turn);
      }
    }
    this.closed = true;
    this.activeIds = [];
    this.turns.clear();
    this.dispatchContext.disable();
  }

  private begin(input: HistoryInput): ManagedHistoryTurn | undefined {
    try {
      while (this.turns.size >= this.maxTurns) {
        // Concurrent candidates can fill the budget before their admission
        // promises settle. Never evict an active turn for a prompt that may be
        // refused; drop only a completed or already detached observation.
        const oldest = [...this.turns.values()].find(
          (turn) => turn.execution.observation !== "active",
        );
        if (!oldest) break;
        this.turns.delete(oldest.id);
        this.activeIds = this.activeIds.filter((id) => id !== oldest.id);
      }
      const observe = this.turns.size < this.maxTurns;
      const prompt = String(redactSensitiveData(input.prompt));
      const startedAt = Date.now();
      const execution: ManagedHistoryTurn["execution"] = {
        dispatch: "requested",
        observation: observe ? "active" : "detached",
        eventMode: this.eventMode,
        startedAt: new Date(startedAt).toISOString(),
        promptTruncated: prompt.length > this.maxPromptChars,
        responseTruncated: false,
        usageSource: "unavailable",
        usageIncomplete: false,
        ...(!observe && { stopReason: "history_observation_limit" }),
      };
      const turn: ManagedHistoryTurn = {
        id: generateHistoryId(),
        input: {
          ...input,
          prompt: prompt.slice(0, this.maxPromptChars),
          promptTokens: 0,
          metadata: {
            ...input.metadata,
            ...this.metadata,
            source: "managed_agent",
            correlationId: getCorrelationId(),
            execution,
          },
        },
        startedAt,
        completedAt: undefined,
        persisted: false,
        observed: false,
        response: "",
        promptTokens: 0,
        responseTokens: 0,
        usageIds: new Set(),
        outcome: "pending",
        error: undefined,
        execution,
      };
      if (observe) {
        this.turns.set(turn.id, turn);
        this.activeIds.push(turn.id);
      }
      this.persist(turn);
      return turn;
    } catch (error) {
      this.reportFailure(error, "History dispatch recording failed");
      return undefined;
    }
  }

  private finish(
    turn: ManagedHistoryTurn,
    outcome: Exclude<HistoryOutcome, "pending">,
    reason: string,
  ): void {
    if (
      turn.outcome !== "pending" &&
      !(outcome === "success" && turn.execution.dispatch === "uncertain")
    )
      return;
    turn.outcome = outcome;
    turn.completedAt = Date.now();
    turn.execution.completedAt = new Date(turn.completedAt).toISOString();
    turn.execution.observation = "completed";
    turn.execution.stopReason = reason;
    if (outcome === "success") turn.error = undefined;
    this.activeIds = this.activeIds.filter((id) => id !== turn.id);
    this.persist(turn);
  }

  private persist(turn: ManagedHistoryTurn): void {
    try {
      if (!turn.persisted) {
        insertHistoryEntry(
          this.agentId,
          turn.input,
          turn.id,
          new Date(turn.startedAt),
        );
        turn.persisted = true;
      }
      db.update(historyTable)
        .set({
          // Preserve concurrently changed tags, stars, replay counts and other metadata.
          input: sql`CAST(json_set(COALESCE(${historyTable.input}, '{}'),
            '$.promptTokens', ${turn.promptTokens},
            '$.metadata.execution', json(${JSON.stringify(turn.execution)})) AS BLOB)`,
          output: {
            responseSummary: turn.response,
            responseTokens: turn.responseTokens,
            outcome: turn.outcome,
            ...(turn.error && { error: turn.error }),
          },
          durationMs: Math.max(
            0,
            (turn.completedAt ?? Date.now()) - turn.startedAt,
          ),
        })
        .where(eq(historyTable.id, turn.id))
        .run();
      invalidateAgentAnalytics(this.agentId);
    } catch (error) {
      this.reportFailure(error, "History persistence failed", turn.id);
    }
  }

  private redactError(error: unknown): string {
    try {
      return String(
        redactSensitiveData(
          error instanceof Error ? error.message : String(error),
        ),
      ).slice(0, 2048);
    } catch {
      return "Unknown driver error";
    }
  }

  private reportFailure(
    error: unknown,
    message: string,
    historyId?: string,
  ): void {
    try {
      logger.error({ error, agentId: this.agentId, historyId }, message);
    } catch {
      // Logging and persistence are observers; neither can change execution.
    }
  }
}

/**
 * Get a history entry by ID.
 */
export async function getHistoryEntry(
  entryId: string,
): Promise<HistoryEntry | null> {
  const rows = await db
    .select()
    .from(historyTable)
    .where(eq(historyTable.id, entryId))
    .limit(1);

  const row = rows[0];
  if (!row) {
    return null;
  }

  return rowToEntry(row);
}

/**
 * Query history entries with filters.
 */
export async function queryHistory(options: HistoryQueryOptions = {}): Promise<{
  entries: HistoryEntry[];
  pagination: { cursor?: string; hasMore: boolean };
}> {
  const limit = Number.isFinite(options.limit)
    ? Math.min(10_000, Math.max(1, Math.trunc(options.limit!)))
    : 50;
  const conditions = [];

  // Build conditions
  if (options.agentId) {
    conditions.push(eq(historyTable.agentId, options.agentId));
  }

  if (options.startDate) {
    conditions.push(gte(historyTable.createdAt, options.startDate));
  }

  if (options.endDate) {
    conditions.push(lte(historyTable.createdAt, options.endDate));
  }

  if (options.outcome?.length) {
    conditions.push(
      inArray(
        sql<string>`COALESCE(json_extract(${historyTable.output}, '$.outcome'), 'pending')`,
        options.outcome,
      ),
    );
  }
  if (options.starred !== undefined) {
    conditions.push(
      sql`COALESCE(json_extract(${historyTable.input}, '$.starred'), 0) = ${options.starred ? 1 : 0}`,
    );
  }
  if (options.search) {
    conditions.push(sql`(
      instr(lower(COALESCE(json_extract(${historyTable.input}, '$.prompt'), '')), lower(${options.search})) > 0
      OR instr(lower(COALESCE(json_extract(${historyTable.output}, '$.responseSummary'), '')), lower(${options.search})) > 0
      OR EXISTS (SELECT 1 FROM json_each(${historyTable.input}, '$.tags')
        WHERE instr(lower(CAST(value AS TEXT)), lower(${options.search})) > 0)
    )`);
  }
  if (options.tags?.length) {
    conditions.push(sql`EXISTS (
      SELECT 1 FROM json_each(${historyTable.input}, '$.tags')
      WHERE ${inArray(sql<string>`value`, options.tags)}
    )`);
  }
  if (options.cursor) {
    const cursor = decodeCursor(options.cursor);
    if (
      cursor?.id &&
      typeof cursor.sortValue === "number" &&
      Number.isFinite(cursor.sortValue)
    ) {
      const timestamp = new Date(cursor.sortValue);
      conditions.push(
        or(
          lt(historyTable.createdAt, timestamp),
          and(
            eq(historyTable.createdAt, timestamp),
            lt(historyTable.id, cursor.id),
          ),
        )!,
      );
    }
  }

  // Execute query
  let query = db
    .select()
    .from(historyTable)
    .orderBy(desc(historyTable.createdAt), desc(historyTable.id))
    .limit(limit + 1);

  if (conditions.length > 0) {
    query = query.where(and(...conditions)) as typeof query;
  }

  const rows = await query;

  // Filtering and cursor bounds must precede LIMIT, including for older matches.
  const hasMore = rows.length > limit;
  const result = rows.slice(0, limit).map(rowToEntry);
  const lastEntry = result[result.length - 1];

  // Build pagination conditionally (for exactOptionalPropertyTypes)
  const pagination: { cursor?: string; hasMore: boolean } = { hasMore };
  if (lastEntry?.id) {
    pagination.cursor = createCursor(
      lastEntry.id,
      lastEntry.timestamp.getTime(),
    );
  }

  return { entries: result, pagination };
}

/**
 * Search history with full-text search.
 */
export async function searchHistory(
  query: string,
  options: { limit?: number; agentId?: string } = {},
): Promise<HistoryEntry[]> {
  const result = await queryHistory({
    ...options,
    limit: options.limit ?? 20,
    search: query,
  });
  return result.entries;
}

/**
 * Star or unstar a history entry.
 */
export async function toggleStar(
  entryId: string,
): Promise<HistoryEntry | null> {
  // Preserve concurrent recorder progress and other input fields atomically.
  const rows = await db
    .update(historyTable)
    .set({
      input: sql`CAST(json_set(COALESCE(${historyTable.input}, '{}'), '$.starred',
        json(CASE WHEN json_extract(${historyTable.input}, '$.starred') = 1 THEN 'false' ELSE 'true' END)) AS BLOB)`,
    })
    .where(eq(historyTable.id, entryId))
    .returning();
  const entry = rows[0] ? rowToEntry(rows[0]) : null;

  logger.info(
    { entryId, starred: entry?.starred },
    "History entry star toggled",
  );

  return entry;
}

/**
 * Increment replay count for an entry.
 */
export async function incrementReplayCount(
  entryId: string,
): Promise<number | null> {
  const rows = await db
    .update(historyTable)
    .set({
      // Atomic, single-statement increment to avoid read-modify-write races.
      // Cast to BLOB to keep Drizzle's `blob({ mode: "json" })` column happy.
      // If SQLite stores this as TEXT, Bun returns a string and Drizzle's blob-json
      // decoder throws. BLOB ensures we continue to read/write JSON as bytes.
      input: sql`CAST(json_set(
        COALESCE(${historyTable.input}, '{}'),
        '$.replayCount',
        CAST(COALESCE(json_extract(${historyTable.input}, '$.replayCount'), 0) AS INTEGER) + 1
      ) AS BLOB)`,
    })
    .where(eq(historyTable.id, entryId))
    .returning();

  logger.debug({ entryId }, "Replay count incremented");
  return rows[0] ? rowToEntry(rows[0]).replayCount : null;
}

/**
 * Delete history entries older than a given date.
 */
export async function pruneHistory(olderThan: Date): Promise<number> {
  const result = await db
    .delete(historyTable)
    .where(lte(historyTable.createdAt, olderThan))
    .returning({ id: historyTable.id });

  const deletedCount = result.length;

  logger.info({ olderThan, deletedCount }, "History pruned");

  return deletedCount;
}

// ============================================================================
// Statistics
// ============================================================================

/**
 * Get history statistics.
 */
export async function getHistoryStats(
  options: { agentId?: string; startDate?: Date; endDate?: Date } = {},
): Promise<HistoryStats> {
  const conditions = [];

  if (options.agentId) {
    conditions.push(eq(historyTable.agentId, options.agentId));
  }
  if (options.startDate) {
    conditions.push(gte(historyTable.createdAt, options.startDate));
  }
  if (options.endDate) {
    conditions.push(lte(historyTable.createdAt, options.endDate));
  }

  // Get all entries for stats
  let query = db.select().from(historyTable);
  if (conditions.length > 0) {
    query = query.where(and(...conditions)) as typeof query;
  }

  const rows = await query;
  const entries = rows.map(rowToEntry);

  // Calculate stats
  let totalPromptTokens = 0;
  let totalResponseTokens = 0;
  let totalDuration = 0;
  const outcomeDistribution: Record<HistoryOutcome, number> = {
    success: 0,
    failure: 0,
    interrupted: 0,
    timeout: 0,
    pending: 0,
  };
  const entriesByDayMap = new Map<string, number>();

  for (const entry of entries) {
    totalPromptTokens += entry.promptTokens;
    totalResponseTokens += entry.responseTokens;
    totalDuration += entry.durationMs;
    outcomeDistribution[entry.outcome]++;

    const dateKey = entry.timestamp.toISOString().split("T")[0] ?? "";
    entriesByDayMap.set(dateKey, (entriesByDayMap.get(dateKey) ?? 0) + 1);
  }

  const entriesByDay = Array.from(entriesByDayMap.entries())
    .map(([date, count]) => ({ date, count }))
    .sort((a, b) => a.date.localeCompare(b.date));

  return {
    totalEntries: entries.length,
    totalPromptTokens,
    totalResponseTokens,
    averageDurationMs: entries.length > 0 ? totalDuration / entries.length : 0,
    outcomeDistribution,
    entriesByDay,
  };
}

// ============================================================================
// Export
// ============================================================================

export interface ExportOptions {
  format: "json" | "csv";
  agentId?: string;
  startDate?: Date;
  endDate?: Date;
}

/**
 * Export history entries.
 */
export async function exportHistory(options: ExportOptions): Promise<string> {
  // Build query options conditionally (for exactOptionalPropertyTypes)
  const queryOptions: HistoryQueryOptions = { limit: 10000 }; // Max export size
  if (options.agentId !== undefined) queryOptions.agentId = options.agentId;
  if (options.startDate !== undefined)
    queryOptions.startDate = options.startDate;
  if (options.endDate !== undefined) queryOptions.endDate = options.endDate;

  const { entries } = await queryHistory(queryOptions);

  if (options.format === "json") {
    return JSON.stringify(entries, null, 2);
  }

  // CSV format
  const headers = [
    "id",
    "agentId",
    "timestamp",
    "prompt",
    "promptTokens",
    "responseSummary",
    "responseTokens",
    "durationMs",
    "outcome",
    "tags",
    "starred",
  ];

  const rows = entries.map((e) => [
    e.id,
    e.agentId,
    e.timestamp.toISOString(),
    escapeCSV(e.prompt),
    e.promptTokens,
    escapeCSV(e.responseSummary),
    e.responseTokens,
    e.durationMs,
    e.outcome,
    escapeCSV(e.tags.join(";")),
    e.starred ? "true" : "false",
  ]);

  return [headers.join(","), ...rows.map((r) => r.join(","))].join("\n");
}

// ============================================================================
// Output Extraction
// ============================================================================

export type ExtractionType =
  | "code_blocks"
  | "json"
  | "file_paths"
  | "urls"
  | "errors"
  | "custom";

export interface ExtractionMatch {
  content: string;
  lineStart: number;
  lineEnd: number;
  metadata?: Record<string, unknown>;
}

export interface ExtractionResult {
  matches: ExtractionMatch[];
  totalMatches: number;
}

/**
 * Extract structured content from output text.
 */
export function extractFromOutput(
  output: string,
  type: ExtractionType,
  options: { language?: string; customPattern?: string } = {},
): ExtractionResult {
  const lines = output.split("\n");
  const matches: ExtractionMatch[] = [];

  switch (type) {
    case "code_blocks": {
      // Extract markdown code blocks
      let inBlock = false;
      let blockStart = 0;
      let blockContent: string[] = [];
      let blockLang = "";

      for (const [i, line] of lines.entries()) {
        if (line.startsWith("```")) {
          if (!inBlock) {
            inBlock = true;
            blockStart = i;
            blockLang = line.slice(3).trim();
            blockContent = [];
          } else {
            if (!options.language || blockLang === options.language) {
              matches.push({
                content: blockContent.join("\n"),
                lineStart: blockStart + 1,
                // Ensure lineEnd is at least lineStart if block is empty
                lineEnd: Math.max(blockStart + 1, i - 1),
                metadata: { language: blockLang },
              });
            }
            inBlock = false;
          }
        } else if (inBlock) {
          blockContent.push(line);
        }
      }
      break;
    }

    case "json": {
      // Extract JSON objects/arrays
      const jsonPattern = /(\{[\s\S]*?\}|\[[\s\S]*?\])/g;
      for (const match of output.matchAll(jsonPattern)) {
        const captured = match[1];
        const matchIndex = match.index;
        if (!captured || matchIndex === undefined) continue;
        try {
          JSON.parse(captured);
          const startLine = output.slice(0, matchIndex).split("\n").length - 1;
          const endLine =
            output.slice(0, matchIndex + captured.length).split("\n").length -
            1;
          matches.push({
            content: captured,
            lineStart: startLine,
            lineEnd: endLine,
          });
        } catch {
          // Not valid JSON, skip
        }
      }
      break;
    }

    case "file_paths": {
      // Extract file paths (bounded quantifiers to prevent ReDoS)
      const pathPattern =
        /(?:^|\s)((?:\/[\w.-]+){1,100}\/?|(?:[A-Za-z]:)?\\(?:[\w.-]+\\){0,100}[\w.-]+)/gm;
      for (const match of output.matchAll(pathPattern)) {
        const captured = match[1];
        const matchIndex = match.index;
        if (!captured || matchIndex === undefined) continue;
        const lineNum = output.slice(0, matchIndex).split("\n").length - 1;
        matches.push({
          content: captured.trim(),
          lineStart: lineNum,
          lineEnd: lineNum,
        });
      }
      break;
    }

    case "urls": {
      // Extract URLs
      const urlPattern = /https?:\/\/[^\s<>"{}|\\^`[\]]+/gi;
      for (const match of output.matchAll(urlPattern)) {
        const matchIndex = match.index;
        if (matchIndex === undefined) continue;
        const lineNum = output.slice(0, matchIndex).split("\n").length - 1;
        matches.push({
          content: match[0],
          lineStart: lineNum,
          lineEnd: lineNum,
        });
      }
      break;
    }

    case "errors": {
      // Extract error patterns
      const errorPatterns = [
        /Error:\s*.+/gi,
        /Exception:\s*.+/gi,
        /FAILED:\s*.+/gi,
        /error\[\w+\]:\s*.+/gi,
        /TypeError:\s*.+/gi,
        /SyntaxError:\s*.+/gi,
        /ReferenceError:\s*.+/gi,
      ];

      for (const pattern of errorPatterns) {
        for (const match of output.matchAll(pattern)) {
          const matchIndex = match.index;
          if (matchIndex === undefined) continue;
          const lineNum = output.slice(0, matchIndex).split("\n").length - 1;
          matches.push({
            content: match[0],
            lineStart: lineNum,
            lineEnd: lineNum,
          });
        }
      }
      break;
    }

    case "custom": {
      if (options.customPattern) {
        // Prevent ReDoS attacks from user-controlled patterns
        if (isReDoSPattern(options.customPattern)) {
          logger.warn(
            { pattern: options.customPattern },
            "Potentially dangerous regex pattern rejected in extractFromOutput",
          );
          break;
        }
        try {
          const pattern = new RegExp(options.customPattern, "gi");
          for (const match of output.matchAll(pattern)) {
            const matchIndex = match.index;
            if (matchIndex === undefined) continue;
            const lineNum = output.slice(0, matchIndex).split("\n").length - 1;
            matches.push({
              content: match[0],
              lineStart: lineNum,
              lineEnd: lineNum,
            });
          }
        } catch {
          // Invalid regex
        }
      }
      break;
    }
  }

  return {
    matches,
    totalMatches: matches.length,
  };
}

// ============================================================================
// Helpers
// ============================================================================

/**
 * Convert a database row to a HistoryEntry.
 */
function rowToEntry(row: {
  id: string;
  agentId: string;
  command: string;
  input: unknown;
  output: unknown;
  durationMs: number;
  createdAt: Date;
}): HistoryEntry {
  const inputData = (row.input as Record<string, unknown>) ?? {};
  const outputData = (row.output as Record<string, unknown>) ?? {};

  // Build entry conditionally (for exactOptionalPropertyTypes)
  const entry: HistoryEntry = {
    id: row.id,
    agentId: row.agentId,
    timestamp: row.createdAt,
    prompt: (inputData["prompt"] as string) ?? "",
    promptTokens: (inputData["promptTokens"] as number) ?? 0,
    responseSummary: (outputData["responseSummary"] as string) ?? "",
    responseTokens: (outputData["responseTokens"] as number) ?? 0,
    durationMs: row.durationMs,
    outcome: (outputData["outcome"] as HistoryOutcome) ?? "pending",
    tags: (inputData["tags"] as string[]) ?? [],
    starred: (inputData["starred"] as boolean) ?? false,
    replayCount: (inputData["replayCount"] as number) ?? 0,
  };

  const errorValue = outputData["error"] as string | undefined;
  if (errorValue !== undefined) entry.error = errorValue;

  const metadataValue = inputData["metadata"] as
    | Record<string, unknown>
    | undefined;
  if (metadataValue !== undefined) entry.metadata = metadataValue;

  return entry;
}

/**
 * Estimate token count from text (rough approximation).
 */
function estimateTokens(text: string): number {
  // Rough estimate: ~4 characters per token
  return Math.ceil(text.length / 4);
}

/**
 * Escape a value for CSV.
 */
function escapeCSV(value: string): string {
  if (value.includes(",") || value.includes('"') || value.includes("\n")) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}
