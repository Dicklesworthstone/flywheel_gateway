/**
 * Agent Session Replay and Timeline Service (bd-67lwz)
 *
 * Provides normalized, redacted, chronological session timeline storage and replay
 * for AI agents, supporting cursor-based pagination (forward/backward), full-text
 * search and filtering, retention pruning, and JSON/CSV export.
 */

import type { Database } from "bun:sqlite";
import type { AgentEvent } from "@flywheel/agent-drivers";
import { ulid } from "ulid";
import { z } from "zod";
import { sqlite } from "../db";
import { redactSensitiveData } from "./audit-redaction.service";
import { logger } from "./logger";

// ============================================================================
// Schemas & Types
// ============================================================================

export const TimelineEventTypeSchema = z.enum([
  "agent.input",
  "agent.state",
  "agent.interrupt",
  "agent.terminated",
  "agent.usage",
  "tool.call",
  "tool.result",
  "text.delta",
  "file.operation",
  "checkpoint.created",
  "context.warning",
  "mail.sent",
  "mail.received",
  "reservation.acquired",
  "reservation.conflict",
  "error",
  "recovery.triggered",
]);

export const TimelineSeveritySchema = z.enum([
  "debug",
  "info",
  "warning",
  "error",
  "critical",
]);

export const AppendTimelineEventSchema = z.object({
  type: TimelineEventTypeSchema,
  severity: TimelineSeveritySchema.default("info"),
  summary: z.string().min(1).max(500),
  correlationId: z.string().optional(),
  traceId: z.string().optional(),
  durationMs: z.number().min(0).optional(),
  timestamp: z
    .string()
    .refine((value) => Number.isFinite(Date.parse(value)), "Invalid timestamp")
    .optional(),
  payload: z.record(z.string(), z.unknown()).default({}),
});

export type TimelineEventType = z.infer<typeof TimelineEventTypeSchema>;
export type TimelineSeverity = z.infer<typeof TimelineSeveritySchema>;
export type AppendTimelineEventInput = z.input<
  typeof AppendTimelineEventSchema
>;

export interface AgentTimelineEvent {
  id: string;
  seq: number;
  agentId: string;
  type: TimelineEventType;
  severity: TimelineSeverity;
  summary: string;
  correlationId?: string;
  traceId?: string;
  durationMs?: number;
  timestamp: string;
  payload: Record<string, unknown>;
}

export interface TimelineQueryOptions {
  cursor?: number;
  direction?: "forward" | "backward";
  limit?: number;
  from?: string;
  to?: string;
  types?: TimelineEventType[];
  severities?: TimelineSeverity[];
  correlationId?: string;
  search?: string;
}

export interface TimelineQueryResult {
  events: AgentTimelineEvent[];
  nextCursor?: string;
  prevCursor?: string;
  hasMore: boolean;
  totalMatching: number;
}

// ============================================================================
// Storage & Initialization
// ============================================================================

interface TimelineRow {
  id: string;
  seq: number;
  agent_id: string;
  type: TimelineEventType;
  severity: TimelineSeverity;
  summary: string;
  correlation_id: string | null;
  trace_id: string | null;
  duration_ms: number | null;
  timestamp: string;
  payload_json: string;
}

function decodeEvent(row: TimelineRow): AgentTimelineEvent {
  return {
    id: row.id,
    seq: row.seq,
    agentId: row.agent_id,
    type: row.type,
    severity: row.severity,
    summary: row.summary,
    ...(row.correlation_id !== null && { correlationId: row.correlation_id }),
    ...(row.trace_id !== null && { traceId: row.trace_id }),
    ...(row.duration_ms !== null && { durationMs: row.duration_ms }),
    timestamp: row.timestamp,
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
  };
}

/** SQLite is the authority, including for readers that never saw an event live. */
export interface AgentTimelineRetention {
  maxEvents: number;
  maxAgeDays: number;
  /** Prune once per this many global sequence allocations, across all workers. */
  cleanupEvery: number;
  maxPayloadBytes: number;
}

export class AgentTimelineStore {
  private initialized = false;
  private readonly retention: AgentTimelineRetention;

  constructor(
    private readonly database: Database,
    retention: Partial<AgentTimelineRetention> = {},
  ) {
    this.retention = {
      maxEvents: 100_000,
      maxAgeDays: 7,
      cleanupEvery: 128,
      maxPayloadBytes: 64 * 1024,
      ...retention,
    };
    if (
      !Number.isSafeInteger(this.retention.maxEvents) ||
      this.retention.maxEvents < 1 ||
      !Number.isSafeInteger(this.retention.cleanupEvery) ||
      this.retention.cleanupEvery < 1 ||
      this.retention.cleanupEvery > 1000 ||
      !Number.isFinite(this.retention.maxAgeDays) ||
      this.retention.maxAgeDays <= 0 ||
      !Number.isSafeInteger(this.retention.maxPayloadBytes) ||
      this.retention.maxPayloadBytes < 1024
    ) {
      throw new Error("Invalid agent timeline retention policy");
    }
  }

  private initialize(): void {
    if (this.initialized) return;
    this.database
      .transaction(() => {
        this.database.exec(`
      CREATE TABLE IF NOT EXISTS agent_timeline_events (
        id TEXT PRIMARY KEY,
        seq INTEGER NOT NULL,
        agent_id TEXT NOT NULL,
        type TEXT NOT NULL,
        severity TEXT NOT NULL,
        summary TEXT NOT NULL,
        correlation_id TEXT,
        trace_id TEXT,
        duration_ms INTEGER,
        timestamp TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_timeline_agent_seq
        ON agent_timeline_events(agent_id, seq);
      CREATE INDEX IF NOT EXISTS idx_timeline_agent_ts
        ON agent_timeline_events(agent_id, timestamp);
      CREATE INDEX IF NOT EXISTS idx_timeline_seq
        ON agent_timeline_events(seq);
      CREATE INDEX IF NOT EXISTS idx_timeline_event_age
        ON agent_timeline_events(julianday(timestamp));
      CREATE TABLE IF NOT EXISTS agent_timeline_sequence (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        last_seq INTEGER NOT NULL
      );
    `);
        const initialized = this.database
          .query("SELECT 1 FROM agent_timeline_sequence WHERE id = 1")
          .get();
        if (!initialized) {
          // Older gateway versions restarted their in-memory sequence at one.
          // Repair collisions in insertion order without discarding any event.
          const legacy = this.database
            .query<
              { total: number; unique_sequences: number; maximum: number },
              []
            >(
              `SELECT COUNT(*) AS total, COUNT(DISTINCT seq) AS unique_sequences,
                    COALESCE(MAX(seq), 0) AS maximum FROM agent_timeline_events`,
            )
            .get()!;
          if (!Number.isSafeInteger(legacy.maximum + legacy.total + 1)) {
            throw new Error(
              "Agent timeline sequence exceeds safe integer range",
            );
          }
          if (legacy.total !== legacy.unique_sequences) {
            this.database
              .query(
                `WITH numbered AS MATERIALIZED (
                 SELECT id, ? + ROW_NUMBER() OVER (ORDER BY rowid) AS new_seq
                 FROM agent_timeline_events
               )
               UPDATE agent_timeline_events SET seq = (
                 SELECT new_seq FROM numbered WHERE numbered.id = agent_timeline_events.id
               )`,
              )
              .run(legacy.maximum);
          }
          this.database.exec(`
          INSERT INTO agent_timeline_sequence (id, last_seq)
          SELECT 1, COALESCE(MAX(seq), 0) FROM agent_timeline_events;
        `);
        }
      })
      .immediate();
    // A failed schema initialization must remain retryable.
    this.initialized = true;
  }

  append(agentId: string, input: AppendTimelineEventInput): AgentTimelineEvent {
    const parsed = AppendTimelineEventSchema.parse(input);
    if (!agentId) throw new Error("Agent timeline requires an agent ID");
    let payload = JSON.stringify(redactSensitiveData(parsed.payload));
    const payloadBytes = Buffer.byteLength(payload);
    if (payloadBytes > this.retention.maxPayloadBytes) {
      // Truncation is explicit and happens after redaction; do not retain an
      // unbounded tool result or cut a secret before its redaction pattern matches.
      payload = JSON.stringify({
        truncated: true,
        originalBytes: payloadBytes,
        preview: Buffer.from(payload)
          .subarray(0, Math.floor(this.retention.maxPayloadBytes / 8))
          .toString("utf8"),
      });
    }
    const summary = String(redactSensitiveData(parsed.summary));
    const timestamp = new Date(parsed.timestamp ?? Date.now()).toISOString();
    this.initialize();
    return this.database
      .transaction(() => {
        const sequence = this.database
          .query<{ last_seq: number }, []>(
            `UPDATE agent_timeline_sequence SET last_seq = last_seq + 1
           WHERE id = 1 AND last_seq < 9007199254740991 RETURNING last_seq`,
          )
          .get();
        if (!sequence) throw new Error("Agent timeline sequence is exhausted");
        const row = this.database
          .query<
            TimelineRow,
            [
              string,
              number,
              string,
              string,
              string,
              string,
              string | null,
              string | null,
              number | null,
              string,
              string,
            ]
          >(
            `INSERT INTO agent_timeline_events
           (id, seq, agent_id, type, severity, summary, correlation_id, trace_id, duration_ms, timestamp, payload_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
          )
          .get(
            `ate_${ulid()}`,
            sequence.last_seq,
            agentId,
            parsed.type,
            parsed.severity,
            summary,
            parsed.correlationId ?? null,
            parsed.traceId ?? null,
            parsed.durationMs ?? null,
            timestamp,
            payload,
          )!;
        if (sequence.last_seq % this.retention.cleanupEvery === 0) {
          this.prune(this.retention.maxAgeDays);
          if (sequence.last_seq > this.retention.maxEvents) {
            this.database
              .query(
                `DELETE FROM agent_timeline_events WHERE seq < (
               SELECT seq FROM agent_timeline_events ORDER BY seq DESC LIMIT 1 OFFSET ?
             )`,
              )
              .run(this.retention.maxEvents - 1);
          }
        }
        return decodeEvent(row);
      })
      .immediate();
  }

  get(agentId: string, eventId: string): AgentTimelineEvent | undefined {
    this.initialize();
    const row = this.database
      .query<TimelineRow, [string, string]>(
        "SELECT * FROM agent_timeline_events WHERE agent_id = ? AND id = ?",
      )
      .get(agentId, eventId);
    return row ? decodeEvent(row) : undefined;
  }

  query(
    agentId: string,
    options: TimelineQueryOptions = {},
  ): TimelineQueryResult {
    this.initialize();
    const backward = options.direction === "backward";
    const limit = Number.isFinite(options.limit)
      ? Math.min(Math.max(Math.trunc(options.limit!), 1), 500)
      : 50;
    const clauses = ["agent_id = ?"];
    const params: Array<string | number> = [agentId];
    for (const [column, values] of [
      ["type", options.types],
      ["severity", options.severities],
    ] as const) {
      if (values?.length) {
        clauses.push(`${column} IN (${values.map(() => "?").join(", ")})`);
        params.push(...values);
      }
    }
    if (options.correlationId) {
      clauses.push("correlation_id = ?");
      params.push(options.correlationId);
    }
    for (const [operator, value] of [
      [">=", options.from],
      ["<=", options.to],
    ] as const) {
      if (value && Number.isFinite(Date.parse(value))) {
        clauses.push(`julianday(timestamp) ${operator} julianday(?)`);
        params.push(new Date(value).toISOString());
      }
    }
    const search = options.search?.trim().toLowerCase();
    if (search) {
      // instr preserves literal %, _ and quotes instead of interpreting LIKE patterns.
      clauses.push(
        "(instr(lower(summary), ?) > 0 OR instr(lower(payload_json), ?) > 0)",
      );
      params.push(search, search);
    }
    return this.database.transaction(() => {
      const totalMatching = this.database
        .query<{ total: number }, Array<string | number>>(
          `SELECT COUNT(*) AS total FROM agent_timeline_events WHERE ${clauses.join(" AND ")}`,
        )
        .get(...params)!.total;
      if (
        options.cursor !== undefined &&
        Number.isSafeInteger(options.cursor)
      ) {
        clauses.push(`seq ${backward ? "<" : ">"} ?`);
        params.push(options.cursor);
      }
      const rows = this.database
        .query<TimelineRow, Array<string | number>>(
          `SELECT * FROM agent_timeline_events WHERE ${clauses.join(" AND ")}
           ORDER BY seq ${backward ? "DESC" : "ASC"} LIMIT ?`,
        )
        .all(...params, limit + 1);
      const events = rows.slice(0, limit).map(decodeEvent);
      const hasMore = rows.length > limit;
      const first = events[0];
      const last = events.at(-1);
      return {
        events,
        totalMatching,
        hasMore,
        ...(hasMore && last && { nextCursor: String(last.seq) }),
        ...(first && { prevCursor: String(first.seq) }),
      };
    })();
  }

  /** Export all matches under one SQLite snapshot, not only the first API page. */
  exportEvents(
    agentId: string,
    options: TimelineQueryOptions = {},
  ): AgentTimelineEvent[] {
    this.initialize();
    return this.database.transaction(() => {
      const events: AgentTimelineEvent[] = [];
      let cursor = options.cursor;
      for (;;) {
        const page = this.query(agentId, {
          ...options,
          limit: 500,
          ...(cursor !== undefined && { cursor }),
        });
        events.push(...page.events);
        if (!page.hasMore) return events;
        cursor = Number(page.nextCursor);
      }
    })();
  }

  prune(maxAgeDays: number, nowMs = Date.now()): number {
    if (
      !Number.isFinite(maxAgeDays) ||
      maxAgeDays < 0 ||
      !Number.isFinite(nowMs)
    ) {
      throw new Error(
        "Timeline retention requires a nonnegative age and valid time",
      );
    }
    const cutoff = new Date(nowMs - maxAgeDays * 86_400_000).toISOString();
    this.initialize();
    return this.database
      .query(
        "DELETE FROM agent_timeline_events WHERE julianday(timestamp) < julianday(?)",
      )
      .run(cutoff).changes;
  }

  clearForTesting(): void {
    this.initialize();
    this.database
      .transaction(() => {
        this.database.exec("DELETE FROM agent_timeline_events WHERE seq >= 0");
        this.database.exec(
          "UPDATE agent_timeline_sequence SET last_seq = 0 WHERE id = 1",
        );
      })
      .immediate();
  }
}

const timelineStore = new AgentTimelineStore(sqlite, {
  maxEvents: Number(process.env["AGENT_TIMELINE_MAX_EVENTS"] ?? 100_000),
  maxAgeDays: Number(process.env["AGENT_TIMELINE_RETENTION_DAYS"] ?? 7),
});

export function appendAgentTimelineEvent(
  agentId: string,
  input: AppendTimelineEventInput,
): AgentTimelineEvent {
  return timelineStore.append(agentId, input);
}

export function getAgentTimelineEvent(
  agentId: string,
  eventId: string,
): AgentTimelineEvent | undefined {
  return timelineStore.get(agentId, eventId);
}

export function queryAgentTimeline(
  agentId: string,
  options: TimelineQueryOptions = {},
): TimelineQueryResult {
  return timelineStore.query(agentId, options);
}

/** Recording must not turn an already accepted operation into a retryable failure. */
export function recordManagedAgentTimeline(
  agentId: string,
  input: AppendTimelineEventInput,
): void {
  try {
    appendAgentTimelineEvent(agentId, {
      ...input,
      summary:
        String(redactSensitiveData(input.summary)).slice(0, 500) ||
        `Agent ${input.type} event`,
    });
  } catch (err) {
    logger.error(
      { err, agentId, eventType: input.type },
      "Agent timeline recording failed",
    );
  }
}

/** Record the actual driver feed, including events that outlive its live output buffer. */
export function recordDriverTimelineEvent(event: AgentEvent): void {
  try {
    const timestamp = event.timestamp.toISOString();
    let input: AppendTimelineEventInput;
    switch (event.type) {
      case "state_change":
        input = {
          type: "agent.state",
          summary: `Agent state: ${event.previousState} → ${event.newState}`,
          payload: {
            previousState: event.previousState,
            state: event.newState,
            reason: event.reason,
          },
        };
        break;
      case "output":
        input = {
          type: "text.delta",
          severity: event.output.type === "error" ? "error" : "info",
          summary: `Agent ${event.output.type} output`,
          payload: {
            type: event.output.type,
            content: event.output.content,
            metadata: event.output.metadata,
          },
        };
        break;
      case "tool_call_start":
        input = {
          type: "tool.call",
          summary: `Tool started: ${event.toolName}`,
          payload: {
            toolId: event.toolId,
            toolName: event.toolName,
            input: event.input,
          },
        };
        break;
      case "tool_call_end":
        input = {
          type: "tool.result",
          severity: event.success ? "info" : "error",
          summary: `Tool ${event.success ? "completed" : "failed"}: ${event.toolName}`,
          durationMs: event.durationMs,
          payload: {
            toolId: event.toolId,
            toolName: event.toolName,
            output: event.output,
            success: event.success,
          },
        };
        break;
      case "file_read":
      case "file_write":
      case "file_edit":
        input = {
          type: "file.operation",
          severity: event.success ? "info" : "warning",
          summary: `File ${event.operation}: ${event.path}`,
          payload: {
            path: event.path,
            operation: event.operation,
            success: event.success,
          },
        };
        break;
      case "error":
        input = {
          type: "error",
          severity: "error",
          summary: event.error.message,
          payload: {
            error: {
              name: event.error.name,
              message: event.error.message,
              stack: event.error.stack,
            },
            recoverable: event.recoverable,
          },
        };
        break;
      case "interrupt":
        input = {
          type: "agent.interrupt",
          severity: "warning",
          summary: `Agent interrupted: ${event.reason}`,
          payload: { reason: event.reason },
        };
        break;
      case "terminated":
        input = {
          type: "agent.terminated",
          severity: event.reason === "error" ? "error" : "info",
          summary: `Agent terminated: ${event.reason}`,
          payload: { reason: event.reason, exitCode: event.exitCode },
        };
        break;
      case "context_warning":
        input = {
          type: "context.warning",
          severity: event.level === "warning" ? "warning" : "critical",
          summary: event.suggestion,
          payload: { level: event.level, usagePercent: event.usagePercent },
        };
        break;
      case "checkpoint_created":
        input = {
          type: "checkpoint.created",
          summary: "Agent checkpoint created",
          payload: { checkpointId: event.checkpointId },
        };
        break;
      case "usage":
        input = {
          type: "agent.usage",
          summary: "Provider usage reported",
          payload: {
            eventId: event.eventId,
            provider: event.provider,
            model: event.model,
            usage: event.usage,
            success: event.success,
          },
        };
        break;
    }
    recordManagedAgentTimeline(event.agentId, { ...input, timestamp });
  } catch (err) {
    logger.error(
      { err, agentId: event.agentId, eventType: event.type },
      "Agent timeline event normalization failed",
    );
  }
}

/**
 * Export an agent's timeline in JSON or CSV format (already redacted).
 */
export function exportAgentTimeline(
  agentId: string,
  format: "json" | "csv" = "json",
  options: TimelineQueryOptions = {},
): { contentType: string; filename: string; body: string } {
  const events = timelineStore.exportEvents(agentId, options);
  const safeAgentId = agentId.replace(/[^a-zA-Z0-9_-]/g, "_");

  if (format === "csv") {
    const header = [
      "id",
      "seq",
      "agentId",
      "type",
      "severity",
      "timestamp",
      "correlationId",
      "durationMs",
      "summary",
    ].join(",");
    const rows = events.map((ev) =>
      [
        ev.id,
        ev.seq,
        ev.agentId,
        ev.type,
        ev.severity,
        ev.timestamp,
        ev.correlationId ?? "",
        ev.durationMs ?? "",
        ev.summary,
      ]
        .map((value) => `"${String(value).replace(/"/g, '""')}"`)
        .join(","),
    );
    return {
      contentType: "text/csv; charset=utf-8",
      filename: `timeline-${safeAgentId}.csv`,
      body: [header, ...rows].join("\n"),
    };
  }

  return {
    contentType: "application/json; charset=utf-8",
    filename: `timeline-${safeAgentId}.json`,
    body: JSON.stringify(
      {
        agentId,
        exportedAt: new Date().toISOString(),
        totalEvents: events.length,
        events,
      },
      null,
      2,
    ),
  };
}

/**
 * Prune timeline events older than maxAgeDays.
 */
export function pruneAgentTimelineEvents(
  maxAgeDays: number,
  nowMs: number = Date.now(),
): number {
  return timelineStore.prune(maxAgeDays, nowMs);
}

export function clearAgentTimelineForTesting(): void {
  timelineStore.clearForTesting();
}
