import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { ulid } from "ulid";
import { sqlite } from "../db";
import type { MessageMetadata } from "../ws/messages";
import { redactSensitiveData } from "./audit-redaction.service";
import type {
  StreamEventEnvelope,
  WebhookSubscription,
} from "./event-stream.service";

export interface DeliveryRow {
  id: string;
  subscription_id: string;
  event_sequence: number;
  status: string;
  attempts: number;
  next_attempt_at: number;
  owner: string | null;
  lease_until: number | null;
  retry_delays_json: string;
  receipt_json: string | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

interface EventRow {
  sequence: number;
  id: string;
  source_event_id: string | null;
  event_type: string;
  source: string;
  payload_json: string;
  created_at: number;
}

const MAX_EVENTS = 10_000;
export const MAX_PENDING_GATEWAY_CAPTURES = 10_000;
const memoryKey = randomBytes(32);

export class EventStreamCapacityError extends Error {}
class GatewayCaptureValidationError extends Error {}

type InitialDeliveryStatus =
  | "pending"
  | "skipped_disabled"
  | "skipped_unverified"
  | "suppressed_maintenance";

interface CaptureRecipient {
  id: string;
  status: InitialDeliveryStatus;
}

interface GatewayCaptureSnapshot {
  timestamp: number;
  recipients: CaptureRecipient[];
  metadata?: MessageMetadata;
}

function captureRecipients(type: string, now: number): CaptureRecipient[] {
  return readSubscriptions().flatMap((sub): CaptureRecipient[] => {
    if (!sub.eventTypes.includes("*") && !sub.eventTypes.includes(type))
      return [];
    return [
      {
        id: sub.id,
        status: !sub.enabled
          ? "skipped_disabled"
          : !sub.verified
            ? "skipped_unverified"
            : (sub.maintenanceUntilMs ?? 0) > now
              ? "suppressed_maintenance"
              : "pending",
      },
    ];
  });
}

/** Called within the source insert transaction: eligibility is fixed at publication. */
export function prepareGatewayCapture(input: {
  type: string;
  payload: unknown;
  metadata?: MessageMetadata;
  timestamp: number;
}): string {
  if (!Number.isFinite(input.timestamp) || Math.abs(input.timestamp) > 8.64e15)
    throw new Error("Invalid gateway capture timestamp");
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(input.type))
    throw new Error("Invalid gateway capture event type");
  const payload = JSON.stringify({
    data: input.payload,
    ...(input.metadata && { metadata: input.metadata }),
  });
  if (Buffer.byteLength(payload) > 262_144)
    throw new Error("Gateway capture payload exceeds 256 KiB");
  const count =
    sqlite
      .query<{ count: number }, []>(
        "SELECT count(*) AS count FROM ws_event_log WHERE stream_capture_state IN ('pending', 'blocked', 'quarantined')",
      )
      .get()?.count ?? 0;
  if (count >= MAX_PENDING_GATEWAY_CAPTURES)
    throw new Error(
      "Gateway capture backlog is full; resolve pending or quarantined captures before publishing more control events",
    );
  const snapshot: GatewayCaptureSnapshot = {
    timestamp: input.timestamp,
    recipients: captureRecipients(input.type, Date.now()),
    ...(input.metadata && { metadata: input.metadata }),
  };
  return JSON.stringify(snapshot);
}

/** A database-local key survives restarts without a shared, predictable default. */
function signingKey(create: boolean): Buffer {
  const configured = process.env["FLYWHEEL_SECRET_KEY"];
  if (configured)
    return createHash("sha256")
      .update("flywheel:webhooks:v1\0")
      .update(configured)
      .digest();
  if (!sqlite.filename || sqlite.filename === ":memory:") return memoryKey;
  const file = `${sqlite.filename}.webhooks.key`;
  try {
    const key = readFileSync(file);
    if (key.length !== 32) throw new Error("Invalid webhook encryption key");
    return key;
  } catch (error) {
    if (!create || (error as NodeJS.ErrnoException).code !== "ENOENT")
      throw error;
    if (sqlite.query("SELECT 1 FROM webhook_subscriptions LIMIT 1").get()) {
      throw new Error(
        "Restore the webhook encryption key before changing subscriptions",
      );
    }
    const key = randomBytes(32);
    writeFileSync(file, key, { flag: "wx", mode: 0o600, flush: true });
    return key;
  }
}

function encryptSecret(id: string, secret: string): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", signingKey(true), iv);
  cipher.setAAD(Buffer.from(id));
  const value = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), value]);
}

export function subscriptionSecret(id: string): string {
  const row = sqlite
    .query<{ secret_ciphertext: Uint8Array }, [string]>(
      "SELECT secret_ciphertext FROM webhook_subscriptions WHERE id = ?",
    )
    .get(id);
  if (!row) throw new Error("Webhook subscription no longer exists");
  try {
    const bytes = row.secret_ciphertext;
    const cipher = createDecipheriv(
      "aes-256-gcm",
      signingKey(false),
      bytes.subarray(0, 12),
    );
    cipher.setAAD(Buffer.from(id));
    cipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([
      cipher.update(bytes.subarray(28)),
      cipher.final(),
    ]).toString("utf8");
  } catch {
    throw new Error(
      "Webhook signing credentials unavailable; restore the database encryption key",
    );
  }
}

export function saveSubscription(
  sub: WebhookSubscription,
  secret: string,
): void {
  sqlite
    .transaction(() => {
      const count =
        sqlite
          .query<{ count: number }, []>(
            "SELECT count(*) AS count FROM webhook_subscriptions",
          )
          .get()?.count ?? 0;
      if (count >= 1_000)
        throw new Error("Webhook subscription capacity reached");
      const encrypted = encryptSecret(sub.id, secret);
      sqlite
        .query(
          "INSERT INTO webhook_subscriptions (id, config_json, secret_ciphertext, created_at) VALUES (?, ?, ?, ?)",
        )
        .run(sub.id, JSON.stringify(sub), encrypted, Date.parse(sub.createdAt));
    })
    .immediate();
}

export function readSubscription(id: string): WebhookSubscription | undefined {
  const row = sqlite
    .query<{ config_json: string }, [string]>(
      "SELECT config_json FROM webhook_subscriptions WHERE id = ?",
    )
    .get(id);
  return row ? (JSON.parse(row.config_json) as WebhookSubscription) : undefined;
}

export function readSubscriptions(): WebhookSubscription[] {
  return sqlite
    .query<{ config_json: string }, []>(
      "SELECT config_json FROM webhook_subscriptions ORDER BY created_at, id",
    )
    .all()
    .map((row) => JSON.parse(row.config_json) as WebhookSubscription);
}

export function updateSubscription(
  id: string,
  update: (sub: WebhookSubscription) => void,
): WebhookSubscription | undefined {
  return sqlite
    .transaction(() => {
      const sub = readSubscription(id);
      if (!sub) return undefined;
      update(sub);
      sqlite
        .query("UPDATE webhook_subscriptions SET config_json = ? WHERE id = ?")
        .run(JSON.stringify(sub), id);
      return sub;
    })
    .immediate();
}

export function removeSubscription(id: string): boolean {
  return (
    sqlite.query("DELETE FROM webhook_subscriptions WHERE id = ?").run(id)
      .changes > 0
  );
}

function envelope(row: EventRow): StreamEventEnvelope {
  return {
    id: row.id,
    seq: row.sequence,
    version: "1.0",
    type: row.event_type,
    source: row.source,
    timestamp: new Date(row.created_at).toISOString(),
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    ...(row.source_event_id && { sourceEventId: row.source_event_id }),
  };
}

export function eventBySequence(
  sequence: number,
): StreamEventEnvelope | undefined {
  const row = sqlite
    .query<EventRow, [number]>("SELECT * FROM stream_events WHERE sequence = ?")
    .get(sequence);
  return row ? envelope(row) : undefined;
}

/** Event and matching deliveries become visible atomically to every worker. */
export function appendEvent(input: {
  type: string;
  source: string;
  payload: Record<string, unknown>;
  now: number;
  sourceEventId?: string;
  recipients?: CaptureRecipient[];
}): StreamEventEnvelope {
  return sqlite
    .transaction(() => {
      if (input.sourceEventId) {
        const existing = sqlite
          .query<EventRow, [string]>(
            "SELECT * FROM stream_events WHERE source_event_id = ?",
          )
          .get(input.sourceEventId);
        if (existing) return envelope(existing);
      }
      // Retire only settled history; pending deliveries and the DLQ remain recoverable.
      const count =
        sqlite
          .query<{ count: number }, []>(
            "SELECT count(*) AS count FROM stream_events",
          )
          .get()?.count ?? 0;
      if (count >= MAX_EVENTS) {
        const pruned = sqlite
          .query<
            { sequence: number },
            [number]
          >(`DELETE FROM stream_events WHERE sequence IN (
        SELECT e.sequence FROM stream_events e WHERE NOT EXISTS (
          SELECT 1 FROM webhook_deliveries d WHERE d.event_sequence <= e.sequence AND d.status IN ('pending', 'delivering', 'dlq')
        ) ORDER BY e.sequence LIMIT ?
      ) RETURNING sequence`)
          .all(Math.max(1, count - MAX_EVENTS + 1));
        if (pruned.length)
          sqlite
            .query(
              "UPDATE stream_event_state SET pruned_through = max(pruned_through, ?) WHERE id = 1",
            )
            .run(Math.max(...pruned.map((row) => row.sequence)));
        if (
          (sqlite
            .query<{ count: number }, []>(
              "SELECT count(*) AS count FROM stream_events",
            )
            .get()?.count ?? 0) >= MAX_EVENTS
        ) {
          throw new EventStreamCapacityError(
            "Event history is full of pending deliveries; resolve or remove subscriptions before publishing more events",
          );
        }
      }
      const id = `evt_${ulid()}`;
      const row = sqlite
        .query<
          EventRow,
          [string, string, string, string, number, string | null]
        >(
          "INSERT INTO stream_events (id, event_type, source, payload_json, created_at, source_event_id) VALUES (?, ?, ?, ?, ?, ?) RETURNING *",
        )
        .get(
          id,
          input.type,
          input.source,
          JSON.stringify(input.payload),
          input.now,
          input.sourceEventId ?? null,
        )!;
      for (const recipient of input.recipients ??
        captureRecipients(input.type, input.now)) {
        // A deleted subscription revokes even an earlier durable capture.
        if (!readSubscription(recipient.id)) continue;
        sqlite
          .query(`INSERT INTO webhook_deliveries
        (id, subscription_id, event_sequence, status, next_attempt_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .run(
            `dlv_${ulid()}`,
            recipient.id,
            row.sequence,
            recipient.status,
            input.now,
            input.now,
            input.now,
          );
      }
      return envelope(row);
    })
    .immediate();
}

interface GatewayCaptureRow {
  id: string;
  channel: string;
  message_type: string;
  payload: string;
  stream_capture_state: string;
  stream_capture_json: string | null;
  stream_capture_error: string | null;
  created_at: number;
}

function parseGatewayCapture(row: GatewayCaptureRow): {
  snapshot: GatewayCaptureSnapshot;
  payload: Record<string, unknown>;
} {
  try {
    const snapshot = JSON.parse(
      row.stream_capture_json ?? "null",
    ) as GatewayCaptureSnapshot;
    if (
      !snapshot ||
      !Number.isFinite(snapshot.timestamp) ||
      Math.abs(snapshot.timestamp) > 8.64e15 ||
      !Array.isArray(snapshot.recipients) ||
      snapshot.recipients.length > 1000 ||
      snapshot.recipients.some(
        (recipient) =>
          !recipient ||
          typeof recipient.id !== "string" ||
          recipient.id.length === 0 ||
          recipient.id.length > 128 ||
          ![
            "pending",
            "skipped_disabled",
            "skipped_unverified",
            "suppressed_maintenance",
          ].includes(recipient.status),
      ) ||
      !/^[A-Za-z0-9_.:-]{1,128}$/.test(row.message_type)
    ) {
      throw new Error("Invalid capture snapshot");
    }
    if (
      new Set(snapshot.recipients.map((recipient) => recipient.id)).size !==
      snapshot.recipients.length
    )
      throw new Error("Duplicate capture recipients");
    const payload = {
      data: JSON.parse(row.payload),
      ...(snapshot.metadata && { metadata: snapshot.metadata }),
    };
    if (Buffer.byteLength(JSON.stringify(payload)) > 262_144)
      throw new Error("Capture payload exceeds 256 KiB");
    return { snapshot, payload };
  } catch {
    throw new GatewayCaptureValidationError(
      "Stored gateway capture is invalid; inspect the source before retrying or discarding it",
    );
  }
}

/** Source acknowledgement, stream admission and recipient creation commit together. */
export function drainGatewayCaptures(limit = 64, sourceId?: string): number {
  const ids =
    sourceId === undefined
      ? sqlite
          .query<{ id: string }, [number]>(
            "SELECT id FROM ws_event_log WHERE stream_capture_state = 'pending' ORDER BY rowid LIMIT ?",
          )
          .all(Math.max(1, Math.min(limit, 256)))
      : [{ id: sourceId }];
  let captured = 0;
  for (const { id } of ids) {
    try {
      captured += sqlite
        .transaction(() => {
          const row = sqlite
            .query<GatewayCaptureRow, [string]>(
              "SELECT * FROM ws_event_log WHERE id = ? AND stream_capture_state = 'pending'",
            )
            .get(id);
          if (!row) return 0;
          const { snapshot, payload } = parseGatewayCapture(row);
          appendEvent({
            type: row.message_type,
            source: row.channel,
            sourceEventId: row.id,
            payload,
            now: snapshot.timestamp,
            recipients: snapshot.recipients,
          });
          sqlite
            .query(
              "UPDATE ws_event_log SET stream_capture_state = 'captured', stream_capture_error = NULL WHERE id = ? AND stream_capture_state = 'pending'",
            )
            .run(id);
          return 1;
        })
        .immediate();
    } catch (error) {
      if (error instanceof EventStreamCapacityError) break;
      if (!(error instanceof GatewayCaptureValidationError)) throw error;
      sqlite
        .query(
          "UPDATE ws_event_log SET stream_capture_state = 'blocked', stream_capture_error = ? WHERE id = ? AND stream_capture_state = 'pending'",
        )
        .run(error.message, id);
    }
  }
  return captured;
}

export function getGatewayCaptureStatus() {
  const rows = sqlite
    .query<{ state: string; count: number }, []>(
      "SELECT stream_capture_state AS state, count(*) AS count FROM ws_event_log WHERE stream_capture_state IN ('pending', 'blocked', 'quarantined') GROUP BY stream_capture_state",
    )
    .all();
  const counts = { pending: 0, blocked: 0, quarantined: 0 };
  for (const row of rows) counts[row.state as keyof typeof counts] = row.count;
  const entries = sqlite
    .query<GatewayCaptureRow, []>(
      "SELECT * FROM ws_event_log WHERE stream_capture_state IN ('pending', 'blocked', 'quarantined') ORDER BY rowid LIMIT 100",
    )
    .all()
    .map((row) => ({
      id: row.id,
      type: row.message_type,
      source: row.channel,
      state: row.stream_capture_state,
      recordedAt: new Date(row.created_at * 1000).toISOString(),
      error: row.stream_capture_error,
    }));
  return { ...counts, limit: MAX_PENDING_GATEWAY_CAPTURES, entries };
}

/** Review actions and their audit evidence are inseparable, even if storage fails. */
export function reviewGatewayCapture(input: {
  id: string;
  action: "retry" | "discard";
  reason: string;
  actor: string;
  correlationId?: string;
}): boolean {
  const reason = input.reason.trim();
  if (!reason || reason.length > 1000)
    throw new Error("A review reason of 1–1000 characters is required");
  return sqlite
    .transaction(() => {
      const row = sqlite
        .query<GatewayCaptureRow, [string]>(
          "SELECT * FROM ws_event_log WHERE id = ? AND stream_capture_state IN ('pending', 'blocked', 'quarantined')",
        )
        .get(input.id);
      if (
        !row ||
        (input.action === "retry" && row.stream_capture_state === "pending")
      )
        return false;
      sqlite
        .query(
          "INSERT INTO audit_logs (id, action, resource, resource_type, outcome, correlation_id, metadata, created_at) VALUES (?, ?, ?, 'event_capture', 'success', ?, ?, ?)",
        )
        .run(
          `aud_${ulid()}`,
          `events.capture.${input.action}`,
          input.id,
          input.correlationId ?? null,
          Buffer.from(
            JSON.stringify(
              redactSensitiveData({
                actor: input.actor,
                reason,
                previousState: row.stream_capture_state,
                eventType: row.message_type,
                source: row.channel,
              }),
            ),
          ),
          Math.floor(Date.now() / 1000),
        );
      sqlite
        .query(
          "UPDATE ws_event_log SET stream_capture_state = ?, stream_capture_error = NULL WHERE id = ?",
        )
        .run(input.action === "retry" ? "pending" : "discarded", input.id);
      return true;
    })
    .immediate();
}

export function readEvents(
  since: number,
  types: string[] | undefined,
  limit: number,
): StreamEventEnvelope[] {
  const filtered = types?.length && !types.includes("*") ? types : undefined;
  const query = filtered
    ? `SELECT * FROM stream_events WHERE sequence > ? AND event_type IN (${filtered.map(() => "?").join(",")}) ORDER BY sequence LIMIT ?`
    : "SELECT * FROM stream_events WHERE sequence > ? ORDER BY sequence LIMIT ?";
  return (
    sqlite.query(query).all(since, ...(filtered ?? []), limit) as EventRow[]
  ).map(envelope);
}

export function eventBounds(): {
  oldest: number;
  newest: number;
  prunedThrough: number;
} {
  const row = sqlite
    .query<{ oldest: number | null; newest: number | null }, []>(
      "SELECT min(sequence) AS oldest, max(sequence) AS newest FROM stream_events",
    )
    .get();
  const state = sqlite
    .query<{ pruned_through: number }, []>(
      "SELECT pruned_through FROM stream_event_state WHERE id = 1",
    )
    .get();
  return {
    oldest: row?.oldest ?? 0,
    newest: row?.newest ?? 0,
    prunedThrough: state?.pruned_through ?? 0,
  };
}

/** Retention metadata and filtered rows must come from one SQLite read snapshot. */
export function readEventPage(
  since: number,
  types: string[] | undefined,
  limit: number,
) {
  return sqlite.transaction(() => ({
    ...eventBounds(),
    events: readEvents(since, types, limit),
  }))();
}

export function readDeliveries(
  eventSequence?: number,
  status?: string,
): DeliveryRow[] {
  if (status !== undefined)
    return sqlite
      .query<DeliveryRow, [string]>(
        "SELECT * FROM webhook_deliveries WHERE status = ? ORDER BY created_at, id LIMIT 1000",
      )
      .all(status);
  return eventSequence === undefined
    ? sqlite
        .query<DeliveryRow, []>(
          "SELECT * FROM webhook_deliveries ORDER BY created_at DESC, id DESC LIMIT 1000",
        )
        .all()
    : sqlite
        .query<DeliveryRow, [number]>(
          "SELECT * FROM webhook_deliveries WHERE event_sequence = ? ORDER BY id",
        )
        .all(eventSequence);
}

export function dueDeliveries(
  now: number,
  limit: number,
  eventSequence?: number,
): DeliveryRow[] {
  const query = `SELECT * FROM webhook_deliveries WHERE
    ((status = 'pending' AND next_attempt_at <= ?) OR (status = 'delivering' AND lease_until <= ?))
    ${eventSequence === undefined ? "" : "AND event_sequence = ?"} ORDER BY next_attempt_at, id LIMIT ?`;
  return sqlite
    .query(query)
    .all(
      now,
      now,
      ...(eventSequence === undefined ? [] : [eventSequence]),
      limit,
    ) as DeliveryRow[];
}

export function claimDelivery(
  row: DeliveryRow,
  owner: string,
  now: number,
  leaseMs: number,
): DeliveryRow | undefined {
  return (
    sqlite
      .query<
        DeliveryRow,
        [string, number, number, string, number, number]
      >(`UPDATE webhook_deliveries SET
    owner = ?, lease_until = ?, status = 'delivering', updated_at = ?
    WHERE id = ? AND ((status = 'pending' AND next_attempt_at <= ?) OR (status = 'delivering' AND lease_until <= ?)) RETURNING *`)
      .get(owner, now + leaseMs, now, row.id, now, now) ?? undefined
  );
}

export function updateDelivery(
  row: DeliveryRow,
  patch: {
    status: string;
    attempts: number;
    nextAttemptAt?: number;
    retryDelays: number[];
    receipt?: unknown;
    error?: string;
  },
): boolean {
  return (
    sqlite
      .query(`UPDATE webhook_deliveries SET status = ?, attempts = ?, next_attempt_at = ?,
    owner = NULL, lease_until = NULL, retry_delays_json = ?, receipt_json = ?, last_error = ?, updated_at = ?
    WHERE id = ? AND owner = ? AND status = 'delivering'`)
      .run(
        patch.status,
        patch.attempts,
        patch.nextAttemptAt ?? 0,
        JSON.stringify(patch.retryDelays),
        patch.receipt === undefined ? null : JSON.stringify(patch.receipt),
        patch.error ?? null,
        Date.now(),
        row.id,
        row.owner,
      ).changes > 0
  );
}

export function beginAttempt(row: DeliveryRow, leaseMs: number): boolean {
  const now = Date.now();
  return (
    sqlite
      .query(
        "UPDATE webhook_deliveries SET attempts = attempts + 1, lease_until = ? WHERE id = ? AND owner = ? AND status = 'delivering' AND lease_until > ?",
      )
      .run(now + leaseMs, row.id, row.owner, now).changes > 0
  );
}

export function redriveDelivery(id: string): boolean {
  return (
    sqlite
      .query(`UPDATE webhook_deliveries SET status = 'pending', attempts = 0, next_attempt_at = ?,
    retry_delays_json = '[]', receipt_json = NULL, last_error = NULL, owner = NULL, lease_until = NULL, updated_at = ?
    WHERE id = ? AND status = 'dlq'`)
      .run(Date.now(), Date.now(), id).changes > 0
  );
}

export function clearEventStoreForTesting(): void {
  sqlite
    .transaction(() => {
      sqlite.exec(
        "DELETE FROM webhook_deliveries; DELETE FROM webhook_subscriptions; DELETE FROM stream_events; DELETE FROM ws_event_log WHERE stream_capture_state <> 'not_requested';",
      );
      sqlite
        .query("DELETE FROM sqlite_sequence WHERE name = 'stream_events'")
        .run();
      sqlite
        .query("UPDATE stream_event_state SET pruned_through = 0 WHERE id = 1")
        .run();
    })
    .immediate();
}
