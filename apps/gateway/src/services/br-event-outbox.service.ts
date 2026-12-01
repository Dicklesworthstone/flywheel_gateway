/** Durable evidence of Gateway bead mutations and their frozen pipeline subscribers. */
import { createHash } from "node:crypto";
import path from "node:path";
import type { BrIssue } from "@flywheel/flywheel-clients";
import { sqlite } from "../db";
import type { BeadEventTriggerConfig } from "../models/pipeline";
import type { BrMutationEvent } from "./br.service";

interface FrozenTarget {
  id: string;
  version: number;
  config?: BeadEventTriggerConfig;
  error?: string;
}

export interface BrMutationIntent {
  id: string;
  projectRoot: string;
  dbPath: string | null;
  sourceKey: string;
  targets: FrozenTarget[];
}

export interface BrMutationCaptureReceipt {
  mutationId: string;
  status: "recorded" | "uncertain";
  eventIds: string[];
  error?: string;
}

export interface PendingBeadDelivery {
  eventId: string;
  pipelineId: string;
  pipelineVersion: number;
  attempts: number;
  payloadHash: string;
  event: BrMutationEvent;
}

export interface BrEventDeliveryStatus {
  summary: {
    pending: number;
    admitted: number;
    skipped: number;
    unconfirmedMutations: number;
  };
  deliveries: Array<{
    eventId: string;
    pipelineId: string;
    pipelineVersion: number;
    status: "pending" | "admitted" | "skipped";
    attempts: number;
    nextAttemptAt: string | null;
    lastError: string | null;
    runId: string | null;
    projectRoot: string;
    beadId: string;
    eventType: BrMutationEvent["type"];
    createdAt: string;
    updatedAt: string;
  }>;
  mutations: Array<{
    mutationId: string;
    operation: string;
    projectRoot: string;
    dbPath: string | null;
    phase: "prepared" | "recorded" | "uncertain";
    error: string | null;
    createdAt: string;
    updatedAt: string;
  }>;
}

let storageReady = false;

export function ensureBrEventStorage(): void {
  if (storageReady) return;
  sqlite.exec(`CREATE TABLE IF NOT EXISTS br_mutation_intents (
    id TEXT PRIMARY KEY, operation TEXT NOT NULL, source_key TEXT NOT NULL,
    project_root TEXT NOT NULL, db_path TEXT, input_json TEXT NOT NULL,
    targets_json TEXT NOT NULL, phase TEXT NOT NULL, error TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS br_mutation_intents_phase_idx ON br_mutation_intents(phase, created_at);
  CREATE TABLE IF NOT EXISTS br_mutation_events (
    id TEXT PRIMARY KEY, mutation_id TEXT NOT NULL, source_key TEXT NOT NULL,
    project_root TEXT NOT NULL, bead_id TEXT NOT NULL, event_type TEXT NOT NULL,
    payload_json TEXT NOT NULL, payload_hash TEXT NOT NULL, captured_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS pipeline_bead_deliveries (
    event_id TEXT NOT NULL, pipeline_id TEXT NOT NULL, pipeline_version INTEGER NOT NULL,
    status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER,
    last_error TEXT, run_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    PRIMARY KEY(event_id, pipeline_id)
  );
  CREATE INDEX IF NOT EXISTS pipeline_bead_deliveries_pending_idx ON pipeline_bead_deliveries(status, next_attempt_at);
  CREATE INDEX IF NOT EXISTS pipeline_bead_deliveries_pipeline_idx ON pipeline_bead_deliveries(pipeline_id, created_at);`);
  storageReady = true;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalJson(value: unknown, depth = 0): string {
  if (depth > 64)
    throw new Error("Bead event exceeds the maximum nesting depth");
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value))
    return JSON.stringify(value);
  if (Array.isArray(value))
    return `[${value.map((item) => canonicalJson(item, depth + 1)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    if (![Object.prototype, null].includes(Object.getPrototypeOf(value)))
      throw new Error("Bead events must contain JSON values");
    return `{${Object.keys(value)
      .sort()
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key], depth + 1)}`,
      )
      .join(",")}}`;
  }
  throw new Error("Bead events must contain JSON values");
}

export function beadEventPayloadHash(event: BrMutationEvent): string {
  return digest(
    canonicalJson({
      type: event.type,
      bead: event.bead,
      projectRoot: event.projectRoot,
    }),
  );
}

export function matchesBeadEvent(
  config: BeadEventTriggerConfig,
  event: { type: BrMutationEvent["type"]; bead: BrIssue; projectRoot?: string },
): boolean {
  return (
    (!config.projectRoot ||
      (event.projectRoot !== undefined &&
        path.resolve(config.projectRoot) ===
          path.resolve(event.projectRoot))) &&
    config.events.includes(event.type) &&
    (!config.beadType?.length ||
      (event.bead.issue_type !== undefined &&
        config.beadType.includes(event.bead.issue_type))) &&
    (!config.beadPriority?.length ||
      (event.bead.priority !== undefined &&
        config.beadPriority.includes(event.bead.priority))) &&
    (!config.beadLabels?.length ||
      config.beadLabels.every((label) => event.bead.labels?.includes(label)))
  );
}

function frozenTargets(): FrozenTarget[] {
  if (
    !sqlite
      .query(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pipelines'",
      )
      .get()
  )
    return [];
  const rows = sqlite
    .query(`SELECT id, version, trigger_config FROM pipelines
    WHERE enabled = 1 AND trigger_enabled = 1 AND trigger_type = 'bead_event'`)
    .all() as Array<{
    id: string;
    version: number;
    trigger_config: string;
  }>;
  return rows.map((row): FrozenTarget => {
    try {
      const trigger = JSON.parse(row.trigger_config) as {
        type?: string;
        config?: BeadEventTriggerConfig;
      };
      const config = trigger.config;
      if (
        trigger.type !== "bead_event" ||
        !config ||
        !Array.isArray(config.events) ||
        !config.events.length
      )
        throw new Error("Invalid saved bead trigger configuration");
      return { id: row.id, version: row.version, config };
    } catch {
      return {
        id: row.id,
        version: row.version,
        error: "Invalid saved bead trigger configuration",
      };
    }
  });
}

/** A failed intent write prevents the CLI mutation from starting. */
export function beginBrMutationIntent(input: {
  operation: string;
  projectRoot: string;
  db?: string;
  noDb?: boolean;
  command: unknown;
}): BrMutationIntent {
  ensureBrEventStorage();
  const projectRoot = path.resolve(input.projectRoot);
  const dbPath = input.db ? path.resolve(projectRoot, input.db) : null;
  const sourceKey = digest(
    JSON.stringify([projectRoot, dbPath, input.noDb ?? false]),
  );
  return sqlite
    .transaction(() => {
      const intent: BrMutationIntent = {
        id: crypto.randomUUID(),
        projectRoot,
        dbPath,
        sourceKey,
        targets: frozenTargets(),
      };
      const now = Date.now();
      sqlite
        .query(`INSERT INTO br_mutation_intents
      (id, operation, source_key, project_root, db_path, input_json, targets_json, phase, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'prepared', ?, ?)`)
        .run(
          intent.id,
          input.operation,
          sourceKey,
          projectRoot,
          dbPath,
          JSON.stringify(input.command),
          JSON.stringify(intent.targets),
          now,
          now,
        );
      return intent;
    })
    .immediate();
}

export function makeBrMutationEvent(
  intent: BrMutationIntent,
  type: BrMutationEvent["type"],
  bead: BrIssue,
): BrMutationEvent {
  const revision =
    bead.updated_at ??
    (type === "closed"
      ? bead.closed_at
      : type === "created"
        ? bead.created_at
        : undefined) ??
    intent.id;
  return {
    id: digest(
      JSON.stringify([
        intent.projectRoot,
        intent.dbPath,
        type,
        bead.id,
        revision,
      ]),
    ),
    type,
    bead: structuredClone(bead),
    projectRoot: intent.projectRoot,
  };
}

/** Event capture and every subscriber are atomic within Gateway's database. */
export function recordBrMutationEvents(
  intent: BrMutationIntent,
  events: BrMutationEvent[],
): BrMutationCaptureReceipt {
  ensureBrEventStorage();
  sqlite
    .transaction(() => {
      const saved = sqlite
        .query(
          "SELECT targets_json, phase FROM br_mutation_intents WHERE id = ?",
        )
        .get(intent.id) as { targets_json: string; phase: string } | null;
      if (!saved) throw new Error("Bead mutation intent is missing");
      const targets = JSON.parse(saved.targets_json) as FrozenTarget[];
      const now = Date.now();
      for (const event of events) {
        const hash = beadEventPayloadHash(event);
        const existing = sqlite
          .query("SELECT payload_hash FROM br_mutation_events WHERE id = ?")
          .get(event.id) as { payload_hash: string } | null;
        if (existing) {
          if (existing.payload_hash !== hash)
            throw new Error(
              "Bead mutation identity was reused with different content",
            );
          continue;
        }
        sqlite
          .query(`INSERT INTO br_mutation_events
        (id, mutation_id, source_key, project_root, bead_id, event_type, payload_json, payload_hash, captured_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(
            event.id,
            intent.id,
            intent.sourceKey,
            event.projectRoot ?? intent.projectRoot,
            event.bead.id,
            event.type,
            JSON.stringify(event),
            hash,
            now,
          );
        for (const target of targets) {
          if (
            !target.error &&
            target.config &&
            !matchesBeadEvent(target.config, event)
          )
            continue;
          sqlite
            .query(`INSERT INTO pipeline_bead_deliveries
          (event_id, pipeline_id, pipeline_version, status, next_attempt_at, last_error, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(
              event.id,
              target.id,
              target.version,
              target.error ? "skipped" : "pending",
              target.error ? null : now,
              target.error ?? null,
              now,
              now,
            );
        }
      }
      sqlite
        .query(
          "UPDATE br_mutation_intents SET phase = 'recorded', error = NULL, updated_at = ? WHERE id = ?",
        )
        .run(now, intent.id);
    })
    .immediate();
  return {
    mutationId: intent.id,
    status: "recorded",
    eventIds: events.map((event) => event.id),
  };
}

/** Preserve the command's uncertain outcome; never automatically repeat it. */
export function markBrMutationUncertain(
  intent: BrMutationIntent,
  error: unknown,
): BrMutationCaptureReceipt {
  const message = (
    error instanceof Error ? error.message : String(error)
  ).slice(0, 1000);
  try {
    sqlite
      .query(
        "UPDATE br_mutation_intents SET phase = 'uncertain', error = ?, updated_at = ? WHERE id = ? AND phase <> 'recorded'",
      )
      .run(message, Date.now(), intent.id);
  } catch {
    // Even if storage remains unavailable, the pre-command intent is durable.
    // Its prepared phase explicitly means that the command outcome is unknown.
  }
  return {
    mutationId: intent.id,
    status: "uncertain",
    eventIds: [],
    error: message,
  };
}

export function journalBrMutationEvent(event: BrMutationEvent): void {
  ensureBrEventStorage();
  const saved = sqlite
    .query("SELECT payload_hash FROM br_mutation_events WHERE id = ?")
    .get(event.id) as { payload_hash: string } | null;
  if (saved) {
    if (saved.payload_hash !== beadEventPayloadHash(event))
      throw new Error(
        "Bead mutation identity was reused with different content",
      );
    return;
  }
  const intent = beginBrMutationIntent({
    operation: "notification",
    projectRoot: event.projectRoot ?? process.cwd(),
    command: { eventId: event.id },
  });
  recordBrMutationEvents(intent, [event]);
}

export function pendingBeadDeliveries(
  options: { limit?: number; eventId?: string; now?: number } = {},
): PendingBeadDelivery[] {
  ensureBrEventStorage();
  const rows = sqlite
    .query(`SELECT d.event_id, d.pipeline_id, d.pipeline_version, d.attempts, e.payload_hash, e.payload_json
    FROM pipeline_bead_deliveries d JOIN br_mutation_events e ON e.id = d.event_id
    WHERE d.status = 'pending' AND d.next_attempt_at <= ? AND (? IS NULL OR d.event_id = ?)
    ORDER BY d.next_attempt_at, d.created_at, d.event_id, d.pipeline_id LIMIT ?`)
    .all(
      options.now ?? Date.now(),
      options.eventId ?? null,
      options.eventId ?? null,
      Math.max(1, Math.min(options.limit ?? 100, 500)),
    ) as Array<{
    event_id: string;
    pipeline_id: string;
    pipeline_version: number;
    attempts: number;
    payload_hash: string;
    payload_json: string;
  }>;
  return rows.map((row) => ({
    eventId: row.event_id,
    pipelineId: row.pipeline_id,
    pipelineVersion: row.pipeline_version,
    attempts: row.attempts,
    payloadHash: row.payload_hash,
    event: JSON.parse(row.payload_json) as BrMutationEvent,
  }));
}

export function existingBeadAdmission(
  delivery: Pick<PendingBeadDelivery, "eventId" | "pipelineId" | "payloadHash">,
): string | undefined {
  const row = sqlite
    .query(`SELECT run_id, payload_hash FROM pipeline_trigger_receipts
    WHERE pipeline_id = ? AND trigger_type = 'bead_event' AND delivery_id = ?`)
    .get(delivery.pipelineId, delivery.eventId) as {
    run_id: string;
    payload_hash: string;
  } | null;
  if (!row) return undefined;
  if (row.payload_hash !== delivery.payloadHash)
    throw new Error(
      "Durable bead admission payload does not match the captured event",
    );
  return row.run_id;
}

export function admitBeadDelivery(
  delivery: PendingBeadDelivery,
  runId: string,
): void {
  sqlite
    .query(`UPDATE pipeline_bead_deliveries SET status = 'admitted', run_id = ?, attempts = attempts + 1,
    next_attempt_at = NULL, last_error = NULL, updated_at = ? WHERE event_id = ? AND pipeline_id = ? AND status = 'pending'`)
    .run(runId, Date.now(), delivery.eventId, delivery.pipelineId);
}

export function skipBeadDelivery(
  delivery: PendingBeadDelivery,
  reason: string,
): void {
  sqlite
    .transaction(() => {
      const admittedRun = existingBeadAdmission(delivery);
      if (admittedRun) {
        admitBeadDelivery(delivery, admittedRun);
        return;
      }
      sqlite
        .query(`UPDATE pipeline_bead_deliveries SET status = 'skipped', next_attempt_at = NULL,
      last_error = ?, updated_at = ? WHERE event_id = ? AND pipeline_id = ? AND status = 'pending'`)
        .run(
          reason.slice(0, 1000),
          Date.now(),
          delivery.eventId,
          delivery.pipelineId,
        );
    })
    .immediate();
}

export function retryBeadDelivery(
  delivery: PendingBeadDelivery,
  error: unknown,
): void {
  const message = (
    error instanceof Error ? error.message : String(error)
  ).slice(0, 1000);
  const now = Date.now();
  const delay = Math.min(60_000, 1000 * 2 ** Math.min(delivery.attempts, 6));
  sqlite
    .query(`UPDATE pipeline_bead_deliveries SET attempts = attempts + 1, next_attempt_at = ?,
    last_error = ?, updated_at = ? WHERE event_id = ? AND pipeline_id = ? AND status = 'pending'`)
    .run(now + delay, message, now, delivery.eventId, delivery.pipelineId);
}

export function getBrEventDeliveryStatus(
  options: { limit?: number; pipelineId?: string } = {},
): BrEventDeliveryStatus {
  ensureBrEventStorage();
  const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
  const pipelineId = options.pipelineId ?? null;
  const counts = sqlite
    .query(`SELECT status, COUNT(*) AS count FROM pipeline_bead_deliveries
    WHERE (? IS NULL OR pipeline_id = ?) GROUP BY status`)
    .all(pipelineId, pipelineId) as Array<{
    status: "pending" | "admitted" | "skipped";
    count: number;
  }>;
  const summary: BrEventDeliveryStatus["summary"] = {
    pending: 0,
    admitted: 0,
    skipped: 0,
    unconfirmedMutations: 0,
  };
  for (const row of counts) summary[row.status] = row.count;
  summary.unconfirmedMutations = (
    sqlite
      .query(`SELECT COUNT(*) AS count FROM br_mutation_intents m
    WHERE phase <> 'recorded' AND (? IS NULL OR EXISTS (SELECT 1 FROM json_each(m.targets_json) t WHERE json_extract(t.value, '$.id') = ?))`)
      .get(pipelineId, pipelineId) as { count: number }
  ).count;
  const rows = sqlite
    .query(`SELECT d.*, e.project_root, e.bead_id, e.event_type FROM pipeline_bead_deliveries d
    JOIN br_mutation_events e ON e.id = d.event_id WHERE (? IS NULL OR d.pipeline_id = ?)
    ORDER BY d.updated_at DESC, d.event_id, d.pipeline_id LIMIT ?`)
    .all(pipelineId, pipelineId, limit) as Array<{
    event_id: string;
    pipeline_id: string;
    pipeline_version: number;
    status: "pending" | "admitted" | "skipped";
    attempts: number;
    next_attempt_at: number | null;
    last_error: string | null;
    run_id: string | null;
    project_root: string;
    bead_id: string;
    event_type: BrMutationEvent["type"];
    created_at: number;
    updated_at: number;
  }>;
  const mutations = sqlite
    .query(`SELECT * FROM br_mutation_intents m
    WHERE (? IS NULL OR EXISTS (SELECT 1 FROM json_each(m.targets_json) t WHERE json_extract(t.value, '$.id') = ?))
    ORDER BY CASE WHEN phase = 'recorded' THEN 1 ELSE 0 END, updated_at DESC, id LIMIT ?`)
    .all(pipelineId, pipelineId, limit) as Array<{
    id: string;
    operation: string;
    project_root: string;
    db_path: string | null;
    phase: "prepared" | "recorded" | "uncertain";
    error: string | null;
    created_at: number;
    updated_at: number;
  }>;
  return {
    summary,
    deliveries: rows.map((row) => ({
      eventId: row.event_id,
      pipelineId: row.pipeline_id,
      pipelineVersion: row.pipeline_version,
      status: row.status,
      attempts: row.attempts,
      nextAttemptAt:
        row.next_attempt_at === null
          ? null
          : new Date(row.next_attempt_at).toISOString(),
      lastError: row.last_error,
      runId: row.run_id,
      projectRoot: row.project_root,
      beadId: row.bead_id,
      eventType: row.event_type,
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    })),
    mutations: mutations.map((row) => ({
      mutationId: row.id,
      operation: row.operation,
      projectRoot: row.project_root,
      dbPath: row.db_path,
      phase: row.phase,
      error: row.error,
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    })),
  };
}
