/**
 * Latency and SLO Monitoring Service (bd-17yyv)
 *
 * Tracks rolling latency percentiles (p50/p95/p99) and latency heatmap buckets
 * per endpoint/operation, evaluates Service Level Objectives (SLOs) and error
 * budget burn rate, emits real-time breach alerts, records deployment/incident
 * annotations, ingests synthetic probe results, and exports observability snapshots.
 */

import { Database } from "bun:sqlite";
import { ulid } from "ulid";
import { z } from "zod";
import { sqlite } from "../db/connection";
import { logger } from "./logger";

// ============================================================================
// Schemas & Types
// ============================================================================

export const SloWindowSchema = z.enum(["1h", "6h", "24h"]);
export const SloSourceSchema = z.enum(["http", "synthetic"]);

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60_000;
const HISTOGRAM_BASE = 1.1;
export const SLO_MAX_DEFINITIONS = 100;
export const SLO_MAX_TARGETS = 512;
const MAX_HISTORY_ITEMS = 1000;
const targetSchema = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .refine(
    (value) =>
      Array.from(value).every(
        (character) =>
          character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127,
      ),
    "Target cannot contain control characters",
  );
const timestampSchema = z.string().datetime({ offset: true });

export const CreateSloDefinitionSchema = z
  .object({
    id: z.string().min(1).max(128).optional(),
    name: z.string().trim().min(1).max(120),
    target: targetSchema,
    source: SloSourceSchema.default("http"),
    objectiveMs: z.number().positive().max(DAY_MS),
    errorBudgetPercent: z.number().min(0.01).max(50).default(1),
    window: SloWindowSchema.default("1h"),
  })
  .superRefine((value, context) => {
    if (
      value.source === "http" &&
      !/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) \/[^\s?#]*$/.test(
        value.target,
      )
    ) {
      context.addIssue({
        code: "custom",
        path: ["target"],
        message:
          "Use an HTTP method and registered route template, for example GET /agents/:id",
      });
    }
  });

export const SloAnnotationInputSchema = z.object({
  sloId: z.string().min(1).max(128).optional(),
  type: z.enum(["deployment", "incident", "config_change", "note"]),
  title: z.string().min(1).max(200),
  description: z.string().max(1000).optional(),
  actor: z.string().min(1).max(256).default("operator"),
  timestamp: timestampSchema.optional(),
});

export const SyntheticProbeResultSchema = z.object({
  probeName: z.string().trim().min(1).max(120),
  target: targetSchema,
  latencyMs: z.number().min(0).max(DAY_MS),
  success: z.boolean(),
  timestamp: timestampSchema.optional(),
});

export type SloWindow = z.infer<typeof SloWindowSchema>;
export type SloSource = z.infer<typeof SloSourceSchema>;
export type CreateSloDefinitionInput = z.input<
  typeof CreateSloDefinitionSchema
>;

export interface SloDefinition {
  id: string;
  name: string;
  target: string;
  source: SloSource;
  objectiveMs: number;
  errorBudgetPercent: number;
  window: SloWindow;
  createdAt: string;
  updatedAt: string;
  revision: number;
  measurementStartedAt: string;
}

export interface LatencySample {
  target: string;
  latencyMs: number;
  isError: boolean;
  timestampMs: number;
  isSynthetic?: boolean;
}

export interface SloEvaluationStatus {
  slo: SloDefinition;
  source: SloSource;
  state: "healthy" | "breached" | "no_data";
  sampleCount: number;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  percentileApproximate: true;
  violationCount: number;
  errorCount: number;
  violationRatePercent: number | null;
  burnRate: number | null;
  breached: boolean;
  heatmapBuckets: Record<string, number>;
  evaluatedAt: string;
  windowStart: string;
  lastSampleAt: string | null;
}

export interface SloAnnotation {
  id: string;
  sloId?: string;
  type: "deployment" | "incident" | "config_change" | "note";
  title: string;
  description?: string;
  actor: string;
  timestamp: string;
}

interface DefinitionRow {
  id: string;
  name: string;
  target: string;
  source: SloSource;
  objective_ms: number;
  error_budget_percent: number;
  window: SloWindow;
  revision: number;
  alert_state: "healthy" | "breached";
  episode_id: string | null;
  evaluated_at: number;
  created_at: number;
  updated_at: number;
  measurement_started_at: number;
}

interface HistogramRow {
  bucket: number;
  sample_count: number;
  violation_count: number;
  error_count: number;
  max_latency_ms: number;
  last_sample_at: number;
  heat_0: number;
  heat_1: number;
  heat_2: number;
  heat_3: number;
  heat_4: number;
}

export interface SloObservedTarget {
  source: SloSource;
  target: string;
  firstSeenAt: string;
  lastSeenAt: string;
  /** Cumulative since firstSeenAt; an evicted/expired catalog entry starts over. */
  sampleCount: number;
}

export class SloInputError extends Error {}

const WINDOW_DURATION_MS: Record<SloWindow, number> = {
  "1h": 60 * MINUTE_MS,
  "6h": 6 * 60 * MINUTE_MS,
  "24h": DAY_MS,
};

function definition(row: DefinitionRow): SloDefinition {
  return {
    id: row.id,
    name: row.name,
    target: row.target,
    source: row.source,
    objectiveMs: row.objective_ms,
    errorBudgetPercent: row.error_budget_percent,
    window: row.window,
    revision: row.revision,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    measurementStartedAt: new Date(row.measurement_started_at).toISOString(),
  };
}

/** Changing measurement semantics starts a new revision. Old counter values
 * cannot be reinterpreted as evidence for the new objective or source. */
export function createSloDefinition(
  input: CreateSloDefinitionInput,
): SloDefinition {
  const parsed = CreateSloDefinitionSchema.parse(input);
  const id = parsed.id ?? `slo_${ulid()}`;
  const now = Date.now();
  return sqlite
    .transaction(() => {
      const existing = sqlite
        .query<DefinitionRow, [string]>(
          "SELECT * FROM gateway_slo_definitions WHERE id = ?",
        )
        .get(id);
      if (!existing && listSloDefinitions().length >= SLO_MAX_DEFINITIONS)
        throw new SloInputError(
          `At most ${SLO_MAX_DEFINITIONS} SLO definitions are allowed`,
        );
      const reset =
        existing !== null &&
        (existing.target !== parsed.target ||
          existing.source !== parsed.source ||
          existing.objective_ms !== parsed.objectiveMs ||
          existing.window !== parsed.window ||
          existing.error_budget_percent !== parsed.errorBudgetPercent);
      const revision = (existing?.revision ?? 1) + (reset ? 1 : 0);
      sqlite
        .query(`INSERT INTO gateway_slo_definitions
      (id, name, target, source, objective_ms, error_budget_percent, window, revision, created_at, updated_at, measurement_started_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, target = excluded.target,
        source = excluded.source, objective_ms = excluded.objective_ms,
        error_budget_percent = excluded.error_budget_percent, window = excluded.window,
        revision = excluded.revision, updated_at = excluded.updated_at, measurement_started_at = excluded.measurement_started_at`)
        .run(
          id,
          parsed.name,
          parsed.target,
          parsed.source,
          parsed.objectiveMs,
          parsed.errorBudgetPercent,
          parsed.window,
          revision,
          existing?.created_at ?? now,
          now,
          reset ? now : (existing?.measurement_started_at ?? now),
        );
      if (reset) {
        sqlite
          .query("DELETE FROM gateway_slo_measurements WHERE slo_id = ?")
          .run(id);
        sqlite
          .query(
            "UPDATE gateway_slo_definitions SET alert_state = 'healthy', episode_id = NULL, evaluated_at = 0 WHERE id = ?",
          )
          .run(id);
      }
      return definition(
        sqlite
          .query<DefinitionRow, [string]>(
            "SELECT * FROM gateway_slo_definitions WHERE id = ?",
          )
          .get(id)!,
      );
    })
    .immediate();
}

export function listSloDefinitions(): SloDefinition[] {
  return sqlite
    .query<DefinitionRow, []>(
      "SELECT * FROM gateway_slo_definitions ORDER BY created_at, id",
    )
    .all()
    .map(definition);
}

export function deleteSloDefinition(id: string): boolean {
  return (
    sqlite.query("DELETE FROM gateway_slo_definitions WHERE id = ?").run(id)
      .changes > 0
  );
}

export function listSloTargets(): SloObservedTarget[] {
  return sqlite
    .query<
      {
        source: SloSource;
        target: string;
        first_seen_at: number;
        last_seen_at: number;
        sample_count: number;
      },
      []
    >("SELECT * FROM gateway_slo_targets ORDER BY last_seen_at DESC, target")
    .all()
    .map((row) => ({
      source: row.source,
      target: row.target,
      sampleCount: row.sample_count,
      firstSeenAt: new Date(row.first_seen_at).toISOString(),
      lastSeenAt: new Date(row.last_seen_at).toISOString(),
    }));
}

let nextRetentionAt = 0;
let httpMeasurementDatabase: Database | undefined;

/** Request telemetry cannot wait behind another process's SQLite writer. This
 * connection uses the existing WAL database, never changes journal mode, and
 * fails immediately under contention. The middleware reports dropped samples
 * without changing the response. Synthetic ingestion keeps the main connection
 * so its probe record and counters commit or roll back together. */
function getHttpMeasurementDatabase(): Database {
  if (!sqlite.filename || sqlite.filename === ":memory:") return sqlite;
  if (httpMeasurementDatabase) return httpMeasurementDatabase;
  const connection = new Database(sqlite.filename, {
    readwrite: true,
    create: false,
  });
  try {
    connection.exec("PRAGMA busy_timeout = 0");
    connection.exec("PRAGMA foreign_keys = ON");
    connection.exec("PRAGMA synchronous = NORMAL");
    httpMeasurementDatabase = connection;
    return connection;
  } catch (error) {
    connection.close();
    throw error;
  }
}

/** Call after HTTP drain completes, when no response can record another sample. */
export function closeSloMetrics(): void {
  httpMeasurementDatabase?.close();
  httpMeasurementDatabase = undefined;
}

function pruneSloHistory(nowMs: number, database: Database = sqlite): void {
  if (nowMs < nextRetentionAt) return;
  database
    .query("DELETE FROM gateway_slo_measurements WHERE minute_ms < ?")
    .run(Math.floor((nowMs - DAY_MS) / MINUTE_MS) * MINUTE_MS);
  database
    .query(`DELETE FROM gateway_slo_targets WHERE last_seen_at < ?
    AND NOT EXISTS (SELECT 1 FROM gateway_slo_definitions d
      WHERE d.source = gateway_slo_targets.source AND d.target = gateway_slo_targets.target)`)
    .run(nowMs - 30 * DAY_MS);
  database
    .query(`DELETE FROM gateway_slo_events WHERE created_at < ?
    AND NOT EXISTS (SELECT 1 FROM gateway_slo_definitions d WHERE d.id = gateway_slo_events.slo_id
      AND d.revision = gateway_slo_events.revision AND d.episode_id = gateway_slo_events.episode_id
      AND d.alert_state = gateway_slo_events.state)`)
    .run(nowMs - 30 * DAY_MS);
  database
    .query(`DELETE FROM gateway_slo_events WHERE id IN (
    SELECT e.id FROM gateway_slo_events e
    WHERE NOT EXISTS (SELECT 1 FROM gateway_slo_definitions d WHERE d.id = e.slo_id
      AND d.revision = e.revision AND d.episode_id = e.episode_id AND d.alert_state = e.state)
    ORDER BY e.created_at DESC, e.id DESC LIMIT -1 OFFSET ?)`)
    .run(MAX_HISTORY_ITEMS);
  database
    .query(`DELETE FROM gateway_slo_notification_receipts WHERE created_at < ?
    AND NOT EXISTS (SELECT 1 FROM gateway_slo_events e WHERE e.id = gateway_slo_notification_receipts.event_id)
    AND NOT EXISTS (SELECT 1 FROM gateway_notifications n WHERE n.id = gateway_slo_notification_receipts.notification_id)
    AND NOT EXISTS (SELECT 1 FROM gateway_notification_digest_items i WHERE i.notification_id = gateway_slo_notification_receipts.notification_id)`)
    .run(nowMs - 30 * DAY_MS);
  nextRetentionAt = nowMs + MINUTE_MS;
}

function observeTarget(
  target: string,
  source: SloSource,
  timestampMs: number,
  database: Database,
): void {
  const existing = database
    .query("SELECT 1 FROM gateway_slo_targets WHERE source = ? AND target = ?")
    .get(source, target);
  if (!existing) {
    const count = database
      .query<{ count: number }, []>(
        "SELECT COUNT(*) AS count FROM gateway_slo_targets",
      )
      .get()!.count;
    if (count >= SLO_MAX_TARGETS) {
      database
        .query(`DELETE FROM gateway_slo_targets WHERE (source, target) IN (
        SELECT t.source, t.target FROM gateway_slo_targets t
        WHERE NOT EXISTS (SELECT 1 FROM gateway_slo_definitions d WHERE d.source = t.source AND d.target = t.target)
        ORDER BY t.last_seen_at, t.target LIMIT 1)`)
        .run();
    }
  }
  database
    .query(`INSERT INTO gateway_slo_targets (source, target, first_seen_at, last_seen_at, sample_count)
    VALUES (?, ?, ?, ?, 1) ON CONFLICT(source, target) DO UPDATE SET
      first_seen_at = MIN(first_seen_at, excluded.first_seen_at),
      last_seen_at = MAX(last_seen_at, excluded.last_seen_at), sample_count = sample_count + 1`)
    .run(source, target, timestampMs, timestampMs);
}

/** Only configured definitions get measurement counters. The bounded target
 * catalog makes other observed route templates discoverable without retaining
 * raw requests, paths, bodies, or one row for every request. */
export function recordLatencySample(
  params: {
    target: string;
    latencyMs: number;
    isError?: boolean;
    timestampMs?: number;
    isSynthetic?: boolean;
  },
  nowMs = Date.now(),
): void {
  const timestampMs = params.timestampMs ?? nowMs;
  if (
    !Number.isFinite(params.latencyMs) ||
    params.latencyMs < 0 ||
    params.latencyMs > DAY_MS
  )
    throw new SloInputError(
      "Latency must be finite and between 0 and 86400000ms",
    );
  if (
    !Number.isFinite(timestampMs) ||
    timestampMs > nowMs ||
    timestampMs < nowMs - DAY_MS
  )
    throw new SloInputError(
      "Sample timestamp must be within the past 24 hours and cannot be in the future",
    );
  const target = targetSchema.parse(params.target);
  const source: SloSource = params.isSynthetic ? "synthetic" : "http";
  const bucket =
    params.latencyMs === 0
      ? -1
      : Math.max(
          0,
          Math.ceil(Math.log(params.latencyMs) / Math.log(HISTOGRAM_BASE)),
        );
  const minute = Math.floor(timestampMs / MINUTE_MS) * MINUTE_MS;
  const heat =
    params.latencyMs < 50
      ? 0
      : params.latencyMs < 200
        ? 1
        : params.latencyMs < 500
          ? 2
          : params.latencyMs < 1000
            ? 3
            : 4;
  const database =
    source === "synthetic" ? sqlite : getHttpMeasurementDatabase();
  database
    .transaction(() => {
      // The background monitor owns potentially large retention deletes. A real
      // HTTP response only pays for bounded catalog/counter upserts.
      if (source === "synthetic") pruneSloHistory(nowMs, database);
      observeTarget(target, source, timestampMs, database);
      const definitions = database
        .query<DefinitionRow, [string, string]>(
          "SELECT * FROM gateway_slo_definitions WHERE source = ? AND target = ?",
        )
        .all(source, target);
      const write = database.query(`INSERT INTO gateway_slo_measurements
      (slo_id, minute_ms, bucket, sample_count, violation_count, error_count, max_latency_ms,
        last_sample_at, heat_0, heat_1, heat_2, heat_3, heat_4)
      VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(slo_id, minute_ms, bucket) DO UPDATE SET
        sample_count = sample_count + 1, violation_count = violation_count + excluded.violation_count,
        error_count = error_count + excluded.error_count, max_latency_ms = MAX(max_latency_ms, excluded.max_latency_ms),
        last_sample_at = MAX(last_sample_at, excluded.last_sample_at),
        heat_0 = heat_0 + excluded.heat_0, heat_1 = heat_1 + excluded.heat_1,
        heat_2 = heat_2 + excluded.heat_2, heat_3 = heat_3 + excluded.heat_3, heat_4 = heat_4 + excluded.heat_4`);
      for (const row of definitions) {
        // A late probe cannot be retroactively attributed to a changed objective.
        if (timestampMs < row.measurement_started_at && source === "synthetic")
          continue;
        write.run(
          row.id,
          minute,
          bucket,
          params.isError || params.latencyMs > row.objective_ms ? 1 : 0,
          params.isError ? 1 : 0,
          params.latencyMs,
          timestampMs,
          heat === 0 ? 1 : 0,
          heat === 1 ? 1 : 0,
          heat === 2 ? 1 : 0,
          heat === 3 ? 1 : 0,
          heat === 4 ? 1 : 0,
        );
      }
    })
    .immediate();
}

export function ingestSyntheticProbeResult(
  input: z.input<typeof SyntheticProbeResultSchema>,
  nowMs = Date.now(),
): z.infer<typeof SyntheticProbeResultSchema> & { id: string } {
  const parsed = SyntheticProbeResultSchema.parse(input);
  const timestampMs = parsed.timestamp ? Date.parse(parsed.timestamp) : nowMs;
  const record = {
    ...parsed,
    id: `prb_${ulid()}`,
    timestamp: new Date(timestampMs).toISOString(),
  };
  return sqlite
    .transaction(() => {
      recordLatencySample(
        {
          target: parsed.target,
          latencyMs: parsed.latencyMs,
          isError: !parsed.success,
          timestampMs,
          isSynthetic: true,
        },
        nowMs,
      );
      sqlite
        .query(
          "INSERT INTO gateway_slo_probes (id, created_at, payload) VALUES (?, ?, ?)",
        )
        .run(record.id, nowMs, JSON.stringify(record));
      sqlite
        .query(`DELETE FROM gateway_slo_probes WHERE id IN (
      SELECT id FROM gateway_slo_probes ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET ?)`)
        .run(MAX_HISTORY_ITEMS);
      return record;
    })
    .immediate();
}

function evaluateDefinition(
  row: DefinitionRow,
  nowMs: number,
  database: Database = sqlite,
): SloEvaluationStatus {
  // Exclude the partial oldest minute: never include requests outside the
  // selected window. windowStart makes the <=59.999s shorter coverage explicit.
  const windowStart =
    Math.ceil((nowMs - WINDOW_DURATION_MS[row.window]) / MINUTE_MS) * MINUTE_MS;
  const buckets = database
    .query<HistogramRow, [string, number, number]>(`SELECT bucket,
    SUM(sample_count) AS sample_count, SUM(violation_count) AS violation_count,
    SUM(error_count) AS error_count, MAX(max_latency_ms) AS max_latency_ms,
    MAX(last_sample_at) AS last_sample_at, SUM(heat_0) AS heat_0,
    SUM(heat_1) AS heat_1, SUM(heat_2) AS heat_2, SUM(heat_3) AS heat_3, SUM(heat_4) AS heat_4
    FROM gateway_slo_measurements WHERE slo_id = ? AND minute_ms >= ? AND minute_ms <= ?
    GROUP BY bucket ORDER BY bucket`)
    .all(row.id, windowStart, nowMs);
  const sum = (key: keyof HistogramRow) =>
    buckets.reduce((total, bucket) => total + bucket[key], 0);
  const sampleCount = sum("sample_count");
  const violationCount = sum("violation_count");
  const percentile = (percent: number): number | null => {
    if (sampleCount === 0) return null;
    const rank = Math.ceil((sampleCount * percent) / 100);
    let count = 0;
    for (const bucket of buckets) {
      count += bucket.sample_count;
      if (count >= rank) return bucket.max_latency_ms;
    }
    return null;
  };
  const violationRatePercent = sampleCount
    ? (100 * violationCount) / sampleCount
    : null;
  const burnRate =
    violationRatePercent === null
      ? null
      : violationRatePercent / row.error_budget_percent;
  // No percentile or rounded display value is used for a decision. Requests
  // exactly at the objective pass; exactly exhausting the budget is not a breach.
  // Even the unrounded floating-point product can fall below an equal budget
  // (10000 * 0.57 = 5699.999999999999). Compare the configured decimal as a
  // rational number, preserving differences immediately above the boundary.
  const [budgetWhole = "0", budgetFraction = ""] = row.error_budget_percent
    .toString()
    .split(".");
  const budgetNumerator = BigInt(`${budgetWhole}${budgetFraction}`);
  const budgetDenominator = 10n ** BigInt(budgetFraction.length);
  const breached =
    sampleCount > 0 &&
    BigInt(violationCount) * 100n * budgetDenominator >
      BigInt(sampleCount) * budgetNumerator;
  const lastSampleAt = buckets.length
    ? Math.max(...buckets.map((bucket) => bucket.last_sample_at))
    : null;
  return {
    slo: definition(row),
    source: row.source,
    state: sampleCount === 0 ? "no_data" : breached ? "breached" : "healthy",
    sampleCount,
    p50Ms: percentile(50),
    p95Ms: percentile(95),
    p99Ms: percentile(99),
    percentileApproximate: true,
    violationCount,
    errorCount: sum("error_count"),
    violationRatePercent,
    burnRate,
    breached,
    heatmapBuckets: {
      "0-50ms": sum("heat_0"),
      "50-200ms": sum("heat_1"),
      "200-500ms": sum("heat_2"),
      "500-1000ms": sum("heat_3"),
      "1000ms+": sum("heat_4"),
    },
    evaluatedAt: new Date(nowMs).toISOString(),
    windowStart: new Date(windowStart).toISOString(),
    lastSampleAt:
      lastSampleAt === null ? null : new Date(lastSampleAt).toISOString(),
  };
}

/** Read-only status calculation: dashboards and exports cannot trigger alerts. */
export async function evaluateSloStatuses(
  nowMs = Date.now(),
): Promise<SloEvaluationStatus[]> {
  return sqlite
    .transaction(() =>
      sqlite
        .query<DefinitionRow, []>(
          "SELECT * FROM gateway_slo_definitions ORDER BY created_at, id",
        )
        .all()
        .map((row) => evaluateDefinition(row, nowMs)),
    )
    .deferred();
}

/** One durable event per transition, serialized with writers across gateway
 * workers. Empty windows preserve the open episode; missing traffic is never
 * evidence of recovery. Notification creation is drained from this outbox. */
export function processSloMonitor(nowMs = Date.now()): SloEvaluationStatus[] {
  const database = getHttpMeasurementDatabase();
  return database
    .transaction(() => {
      pruneSloHistory(nowMs, database);
      const definitions = database
        .query<DefinitionRow, []>("SELECT * FROM gateway_slo_definitions")
        .all();
      return definitions.map((row) => {
        const status = evaluateDefinition(row, nowMs, database);
        if (row.evaluated_at > nowMs) return status;
        if (status.state !== "no_data" && status.state !== row.alert_state) {
          const episodeId = status.breached
            ? `sloe_${ulid()}`
            : row.episode_id!;
          database
            .query(`INSERT INTO gateway_slo_events (id, slo_id, revision, episode_id, state, created_at, payload)
          VALUES (?, ?, ?, ?, ?, ?, ?)`)
            .run(
              `${episodeId}:${status.state}`,
              row.id,
              row.revision,
              episodeId,
              status.state,
              nowMs,
              JSON.stringify(status),
            );
          database
            .query(
              "UPDATE gateway_slo_definitions SET alert_state = ?, episode_id = ? WHERE id = ?",
            )
            .run(status.state, episodeId, row.id);
        }
        database
          .query(
            "UPDATE gateway_slo_definitions SET evaluated_at = ? WHERE id = ?",
          )
          .run(nowMs, row.id);
        return status;
      });
    })
    .immediate();
}

let monitorTimer: ReturnType<typeof setInterval> | undefined;

export function startSloMonitor(): void {
  if (monitorTimer) return;
  const run = () => {
    try {
      processSloMonitor();
    } catch (error) {
      logger.error(
        { error },
        "SLO evaluation failed; durable events will retry on the next pass",
      );
    }
  };
  monitorTimer = setInterval(run, 30_000);
  monitorTimer.unref();
  run();
}

export function stopSloMonitor(): void {
  if (monitorTimer) clearInterval(monitorTimer);
  monitorTimer = undefined;
}

export function addSloAnnotation(
  input: z.input<typeof SloAnnotationInputSchema>,
): SloAnnotation {
  const parsed = SloAnnotationInputSchema.parse(input);
  const now = Date.now();
  if (parsed.timestamp && Date.parse(parsed.timestamp) > now)
    throw new SloInputError("Annotation timestamp cannot be in the future");
  const annotation: SloAnnotation = {
    id: `sloa_${ulid()}`,
    type: parsed.type,
    title: parsed.title,
    actor: parsed.actor,
    ...(parsed.sloId !== undefined && { sloId: parsed.sloId }),
    ...(parsed.description !== undefined && {
      description: parsed.description,
    }),
    timestamp: parsed.timestamp ?? new Date(now).toISOString(),
  };
  return sqlite
    .transaction(() => {
      if (
        parsed.sloId &&
        !sqlite
          .query("SELECT 1 FROM gateway_slo_definitions WHERE id = ?")
          .get(parsed.sloId)
      )
        throw new SloInputError("SLO definition does not exist");
      sqlite
        .query(
          "INSERT INTO gateway_slo_annotations (id, slo_id, created_at, payload) VALUES (?, ?, ?, ?)",
        )
        .run(
          annotation.id,
          parsed.sloId ?? null,
          now,
          JSON.stringify(annotation),
        );
      sqlite
        .query(`DELETE FROM gateway_slo_annotations WHERE id IN (
      SELECT id FROM gateway_slo_annotations ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET ?)`)
        .run(MAX_HISTORY_ITEMS);
      return annotation;
    })
    .immediate();
}

export function listSloAnnotations(sloId?: string): SloAnnotation[] {
  return sqlite
    .query<{ payload: string }, [string | null, string | null]>(
      "SELECT payload FROM gateway_slo_annotations WHERE (? IS NULL OR slo_id = ?) ORDER BY created_at DESC, id DESC",
    )
    .all(sloId ?? null, sloId ?? null)
    .map((row) => JSON.parse(row.payload) as SloAnnotation);
}

export async function exportSloSnapshot(nowMs = Date.now()) {
  return {
    exportedAt: new Date(nowMs).toISOString(),
    slos: await evaluateSloStatuses(nowMs),
    annotations: listSloAnnotations(),
    syntheticProbes: sqlite
      .query<{ payload: string }, []>(
        "SELECT payload FROM gateway_slo_probes ORDER BY created_at DESC, id DESC",
      )
      .all()
      .map(
        (row) =>
          JSON.parse(row.payload) as z.infer<
            typeof SyntheticProbeResultSchema
          > & { id: string },
      ),
  };
}

export function clearSloForTesting(): void {
  sqlite
    .transaction(() => {
      sqlite.query("DELETE FROM gateway_slo_definitions").run();
      sqlite.query("DELETE FROM gateway_slo_targets").run();
      sqlite.query("DELETE FROM gateway_slo_annotations").run();
      sqlite.query("DELETE FROM gateway_slo_probes").run();
      sqlite.query("DELETE FROM gateway_slo_events").run();
      sqlite.query("DELETE FROM gateway_slo_notification_receipts").run();
    })
    .immediate();
  nextRetentionAt = 0;
}
