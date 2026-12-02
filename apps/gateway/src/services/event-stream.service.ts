/**
 * Event Streaming Service — Webhooks & Server-Sent Events (bd-2d0a3)
 *
 * Provides durable event streaming with:
 * - Webhook subscription management + challenge/response verification handshake
 * - Per-subscription enable/disable and maintenance window suppression
 * - HMAC-SHA256 payload signing + signed delivery receipts
 * - Retry backoff with jitter + dead-letter queue (DLQ) after maxRetries
 * - SSE event stream formatting with ordered backfill support
 */

import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { ulid } from "ulid";
import { z } from "zod";
import type { HubMessage } from "../ws/messages";
import {
  appendEvent,
  beginAttempt,
  claimDelivery,
  clearEventStoreForTesting,
  type DeliveryRow,
  drainGatewayCaptures,
  dueDeliveries,
  eventBounds,
  eventBySequence,
  readDeliveries,
  readEventPage,
  readSubscription,
  readSubscriptions,
  redriveDelivery,
  removeSubscription,
  saveSubscription,
  subscriptionSecret,
  updateDelivery,
  updateSubscription,
} from "./event-stream.store";
import { logger } from "./logger";
import { getMaintenanceState } from "./maintenance.service";

export {
  getGatewayCaptureStatus,
  reviewGatewayCapture,
} from "./event-stream.store";

// ============================================================================
// Schemas & Types
// ============================================================================

export const CreateWebhookSubscriptionSchema = z.object({
  name: z.string().min(1).max(120),
  url: z
    .string()
    .url()
    .refine((value) => {
      try {
        const url = new URL(value);
        return (
          ["http:", "https:"].includes(url.protocol) &&
          !url.username &&
          !url.password &&
          !url.hash
        );
      } catch {
        return false;
      }
    }, "Use an HTTP(S) webhook URL without embedded credentials or a fragment"),
  secret: z.string().min(8).max(256),
  eventTypes: z
    .array(z.string().regex(/^(?:\*|[A-Za-z0-9_.:-]{1,128})$/))
    .min(1)
    .max(100),
  maxRetries: z.number().int().min(1).max(10).default(3),
  baseDelayMs: z.number().int().min(50).max(60_000).default(500),
  requireVerification: z.boolean().default(true),
  timeoutMs: z.number().int().min(100).max(30_000).default(10_000),
});

export type CreateWebhookSubscriptionInput = z.input<
  typeof CreateWebhookSubscriptionSchema
>;

export interface WebhookSubscription {
  id: string;
  name: string;
  url: string;
  eventTypes: string[];
  maxRetries: number;
  baseDelayMs: number;
  timeoutMs: number;
  enabled: boolean;
  verified: boolean;
  challengeToken: string;
  maintenanceUntilMs?: number;
  createdAt: string;
  updatedAt: string;
}

export interface StreamEventEnvelope {
  id: string;
  seq: number;
  version: "1.0";
  type: string;
  source: string;
  timestamp: string;
  payload: Record<string, unknown>;
  sourceEventId?: string;
}

export interface WebhookDeliveryReceipt {
  receiptId: string;
  subscriptionId: string;
  eventId: string;
  status:
    | "pending"
    | "delivered"
    | "suppressed_maintenance"
    | "skipped_unverified"
    | "skipped_disabled"
    | "dlq";
  attempts: number;
  signature: string;
  receiptSignature: string;
  retryDelaysMs: number[];
  timestamp: string;
  error?: string;
}

export interface DeadLetterEntry {
  id: string;
  subscriptionId: string;
  event: StreamEventEnvelope;
  attempts: number;
  lastError: string;
  failedAt: string;
}

export type WebhookTransportFn = (params: {
  url: string;
  body: string;
  headers: Record<string, string>;
  attempt: number;
  signal: AbortSignal;
}) => Promise<{ ok: boolean; status: number; error?: string; body?: string }>;

// ============================================================================
// State Stores
// ============================================================================

let customTransport: WebhookTransportFn | null = null;
let workerTimer: ReturnType<typeof setInterval> | undefined;
let captureGatewayEvents = false;
let dispatching = false;
const activeDeliveries = new Map<
  string,
  { controller: AbortController; promise: Promise<void> }
>();
const liveStreams = new Set<() => void>();

export function setWebhookTransportForTesting(
  fn: WebhookTransportFn | null,
): void {
  customTransport = fn;
}

// ============================================================================
// Cryptography & Backoff Helpers
// ============================================================================

export function signWebhookPayload(secret: string, body: string): string {
  const digest = createHmac("sha256", secret).update(body).digest("hex");
  return `sha256=${digest}`;
}

export function verifyWebhookSignature(
  secret: string,
  body: string,
  signatureHeader: string,
): boolean {
  const expected = signWebhookPayload(secret, body);
  const actual = Buffer.from(signatureHeader);
  const expectedBytes = Buffer.from(expected);
  return (
    actual.length === expectedBytes.length &&
    timingSafeEqual(actual, expectedBytes)
  );
}

export function computeWebhookRetryDelayMs(
  attempt: number,
  baseDelayMs: number = 500,
  maxDelayMs: number = 30_000,
  jitterSeed: number = 0.5,
): number {
  const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempt - 1));
  const jitter = Math.round(exp * 0.2 * Math.max(0, Math.min(1, jitterSeed)));
  return Math.min(maxDelayMs, exp + jitter);
}

// ============================================================================
// Subscription Management
// ============================================================================

export function createWebhookSubscription(
  input: CreateWebhookSubscriptionInput,
): WebhookSubscription {
  const parsed = CreateWebhookSubscriptionSchema.parse(input);
  const nowIso = new Date().toISOString();
  const sub: WebhookSubscription = {
    id: `whs_${ulid()}`,
    name: parsed.name,
    url: parsed.url,
    eventTypes: parsed.eventTypes,
    maxRetries: parsed.maxRetries,
    baseDelayMs: parsed.baseDelayMs,
    timeoutMs: parsed.timeoutMs,
    enabled: true,
    verified: !parsed.requireVerification,
    challengeToken: `chk_${ulid()}`,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  saveSubscription(sub, parsed.secret);
  return sub;
}

export async function verifyWebhookSubscription(
  id: string,
  challengeToken: string,
): Promise<WebhookSubscription | undefined> {
  const sub = readSubscription(id);
  if (!sub) return undefined;
  if (
    !verifyWebhookSignature(
      sub.challengeToken,
      "challenge",
      signWebhookPayload(challengeToken, "challenge"),
    )
  ) {
    throw new Error("Invalid challenge token");
  }
  const body = JSON.stringify({
    type: "webhook.challenge",
    subscriptionId: id,
    challenge: sub.challengeToken,
  });
  const secret = subscriptionSecret(id);
  const response = await sendHttpWebhook(
    {
      url: sub.url,
      body,
      attempt: 0,
      signal: AbortSignal.timeout(sub.timeoutMs),
      headers: {
        "Content-Type": "application/json",
        "X-Flywheel-Event": "webhook.challenge",
        "X-Flywheel-Signature": signWebhookPayload(secret, body),
      },
    },
    true,
  );
  let echoed = response.body?.trim();
  try {
    echoed = (JSON.parse(response.body ?? "") as { challenge?: string })
      .challenge;
  } catch {
    /* Plain-text challenges are also supported. */
  }
  if (!response.ok || echoed !== sub.challengeToken)
    throw new Error(
      "Webhook receiver did not acknowledge the verification challenge",
    );
  return updateSubscription(id, (current) => {
    if (
      current.challengeToken !== sub.challengeToken ||
      current.url !== sub.url ||
      subscriptionSecret(id) !== secret
    )
      throw new Error("Webhook verification configuration changed");
    current.verified = true;
    current.updatedAt = new Date().toISOString();
  });
}

export function setWebhookSubscriptionEnabled(
  id: string,
  enabled: boolean,
): WebhookSubscription | undefined {
  return updateSubscription(id, (sub) => {
    sub.enabled = enabled;
    sub.updatedAt = new Date().toISOString();
  });
}

export function setWebhookMaintenanceWindow(
  id: string,
  durationMinutes: number,
  nowMs: number = Date.now(),
): WebhookSubscription | undefined {
  if (
    !Number.isFinite(durationMinutes) ||
    durationMinutes <= 0 ||
    durationMinutes > 10_080
  )
    throw new Error("Invalid maintenance duration");
  return updateSubscription(id, (sub) => {
    sub.maintenanceUntilMs = nowMs + durationMinutes * 60_000;
    sub.updatedAt = new Date(nowMs).toISOString();
  });
}

export function deleteWebhookSubscription(id: string): boolean {
  return removeSubscription(id);
}

export function listWebhookSubscriptions(): WebhookSubscription[] {
  return readSubscriptions();
}

// ============================================================================
// Event Publishing, Webhook Delivery, and SSE Formatting
// ============================================================================

export async function publishStreamEvent(params: {
  type: string;
  source?: string | undefined;
  payload: Record<string, unknown>;
  nowMs?: number | undefined;
  waitForDelivery?: boolean;
}): Promise<{
  event: StreamEventEnvelope;
  receipts: WebhookDeliveryReceipt[];
}> {
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(params.type))
    throw new Error("Invalid event type");
  const payloadJson = JSON.stringify(params.payload);
  if (Buffer.byteLength(payloadJson) > 262_144)
    throw new Error("Event payload exceeds 256 KiB");
  const event = appendEvent({
    type: params.type,
    source: params.source ?? "gateway",
    payload: JSON.parse(payloadJson),
    now: params.nowMs ?? Date.now(),
  });
  // HTTP publishers return after durable admission. Direct callers can wait for
  // completion, but a slow receiver never holds them indefinitely.
  if (params.waitForDelivery !== false) {
    const deadline = Date.now() + 30_000;
    while (
      Date.now() < deadline &&
      readDeliveries(event.seq).some((row) =>
        ["pending", "delivering"].includes(row.status),
      )
    ) {
      if (getMaintenanceState().mode !== "running") break;
      await dispatchWebhookDeliveries(event.seq);
      if (
        readDeliveries(event.seq).some((row) =>
          ["pending", "delivering"].includes(row.status),
        )
      )
        await Bun.sleep(25);
    }
  }
  return { event, receipts: listWebhookReceipts(event.seq) };
}

function buildReceipt(
  sub: WebhookSubscription,
  secret: string,
  receiptId: string,
  eventId: string,
  status: WebhookDeliveryReceipt["status"],
  attempts: number,
  signature: string,
  retryDelaysMs: number[],
  error?: string,
): WebhookDeliveryReceipt {
  const timestamp = new Date().toISOString();
  const receiptSignature = secret
    ? signWebhookPayload(
        secret,
        `${receiptId}:${sub.id}:${eventId}:${status}:${attempts}`,
      )
    : "";
  return {
    receiptId,
    subscriptionId: sub.id,
    eventId,
    status,
    attempts,
    signature,
    receiptSignature,
    retryDelaysMs,
    timestamp,
    ...(error !== undefined && { error }),
  };
}

export function getSseStreamBackfill(options?: {
  sinceSeq?: number;
  eventTypes?: string[];
  limit?: number;
}): {
  events: StreamEventEnvelope[];
  sseBody: string;
  cursorExpired: boolean;
  cursorAhead: boolean;
} {
  const sinceSeq = options?.sinceSeq ?? 0;
  const limit = options?.limit ?? 100;
  if (
    !Number.isSafeInteger(sinceSeq) ||
    sinceSeq < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 1
  )
    throw new Error("Invalid event cursor or page limit");
  const page = readEventPage(
    sinceSeq,
    options?.eventTypes,
    Math.min(1000, limit),
  );
  const filtered = page.events;

  const frames = filtered.map(
    (ev) => `id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`,
  );

  return {
    events: filtered,
    sseBody: frames.join(""),
    cursorExpired: sinceSeq > 0 && sinceSeq < page.prunedThrough,
    cursorAhead: sinceSeq > page.newest,
  };
}

export function listDeadLetterQueue(): DeadLetterEntry[] {
  return readDeliveries(undefined, "dlq").flatMap((row) => {
    const event = eventBySequence(row.event_sequence);
    return event
      ? [
          {
            id: row.id,
            subscriptionId: row.subscription_id,
            event,
            attempts: row.attempts,
            lastError: row.last_error ?? "Delivery failed",
            failedAt: new Date(row.updated_at).toISOString(),
          },
        ]
      : [];
  });
}

export function clearEventStreamForTesting(): void {
  if (activeDeliveries.size)
    throw new Error("Settle webhook deliveries before clearing test state");
  if (workerTimer) clearInterval(workerTimer);
  workerTimer = undefined;
  captureGatewayEvents = false;
  for (const stop of [...liveStreams]) stop();
  clearEventStoreForTesting();
  customTransport = null;
}

export function listWebhookReceipts(
  eventSequence?: number,
): WebhookDeliveryReceipt[] {
  return readDeliveries(eventSequence).flatMap((row) => {
    if (row.receipt_json)
      return [JSON.parse(row.receipt_json) as WebhookDeliveryReceipt];
    const event = eventBySequence(row.event_sequence);
    if (!event) return [];
    return [
      {
        receiptId: row.id,
        subscriptionId: row.subscription_id,
        eventId: event.id,
        status: (row.status === "delivering"
          ? "pending"
          : row.status) as WebhookDeliveryReceipt["status"],
        attempts: row.attempts,
        signature: "",
        receiptSignature: "",
        retryDelaysMs: JSON.parse(row.retry_delays_json) as number[],
        timestamp: new Date(row.updated_at).toISOString(),
        ...(row.last_error && { error: row.last_error }),
      },
    ];
  });
}

export function retryWebhookDelivery(id: string): boolean {
  return redriveDelivery(id);
}

/** Real HTTP transport; redirects and unbounded receiver response bodies are rejected. */
async function sendHttpWebhook(
  params: Parameters<WebhookTransportFn>[0],
  readChallenge = false,
): ReturnType<WebhookTransportFn> {
  try {
    params.signal.throwIfAborted();
    const operation = (async () => {
      if (customTransport) return customTransport(params);
      const response = await fetch(params.url, {
        method: "POST",
        redirect: "error",
        signal: params.signal,
        headers: {
          ...params.headers,
          "User-Agent":
            "flywheel_gateway/1.0 (+https://github.com/Dicklesworthstone/flywheel_gateway)",
        },
        body: params.body,
      });
      if (!readChallenge) {
        await response.body?.cancel();
        return { ok: response.ok, status: response.status };
      }
      const reader = response.body?.getReader();
      let body = "";
      let bytes = 0;
      const decoder = new TextDecoder();
      try {
        while (reader) {
          const chunk = await reader.read();
          if (chunk.done) break;
          bytes += chunk.value.byteLength;
          if (bytes > 4096) throw new Error("Challenge response exceeds 4 KiB");
          body += decoder.decode(chunk.value, { stream: true });
        }
        body += decoder.decode();
      } finally {
        await reader?.cancel().catch(() => {});
      }
      return { ok: response.ok, status: response.status, body };
    })();
    // Native fetch and body cancellation observe the deadline signal. Keep the
    // worker slot and lease until that underlying operation actually settles.
    return await operation;
  } catch {
    return {
      ok: false,
      status: 0,
      error: params.signal.aborted
        ? "Webhook request timed out or was stopped"
        : "Webhook network request failed",
    };
  }
}

async function deliverClaim(
  row: DeliveryRow,
  controller: AbortController,
): Promise<void> {
  const sub = readSubscription(row.subscription_id);
  const event = eventBySequence(row.event_sequence);
  if (!sub || !event) return;
  const delays = JSON.parse(row.retry_delays_json) as number[];
  let secret = "";
  let signature = "";
  const finish = (status: WebhookDeliveryReceipt["status"], error?: string) => {
    const receipt = buildReceipt(
      sub,
      secret,
      row.id,
      event.id,
      status,
      row.attempts,
      signature,
      delays,
      error,
    );
    updateDelivery(row, {
      status,
      attempts: row.attempts,
      retryDelays: delays,
      receipt,
      ...(error && { error }),
    });
  };
  try {
    secret = subscriptionSecret(sub.id);
  } catch {
    finish(
      "dlq",
      "Webhook signing credentials unavailable; restore the database encryption key",
    );
    return;
  }
  const body = JSON.stringify(event);
  signature = signWebhookPayload(secret, body);
  if (!sub.enabled) {
    finish("skipped_disabled");
    return;
  }
  if (!sub.verified) {
    finish("skipped_unverified");
    return;
  }
  if ((sub.maintenanceUntilMs ?? 0) > Date.now()) {
    finish("suppressed_maintenance");
    return;
  }
  if (row.attempts >= sub.maxRetries) {
    finish(
      "dlq",
      "Interrupted delivery has exhausted its attempt budget; receiver may have accepted it",
    );
    return;
  }
  if (!beginAttempt(row, sub.timeoutMs + 5_000)) return;
  row.attempts++;
  const response = await sendHttpWebhook({
    url: sub.url,
    body,
    attempt: row.attempts,
    signal: AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(sub.timeoutMs),
    ]),
    headers: {
      "Content-Type": "application/json",
      "X-Flywheel-Event": event.type,
      "X-Flywheel-Delivery": row.id,
      "X-Flywheel-Event-Id": event.id,
      "X-Flywheel-Version": event.version,
      "X-Flywheel-Signature": signature,
    },
  });
  if (response.ok) {
    finish("delivered");
    return;
  }
  const error = (response.error ?? `HTTP ${response.status}`)
    .replaceAll(secret, "[redacted]")
    .slice(0, 500);
  if (row.attempts >= sub.maxRetries) {
    finish("dlq", error);
    return;
  }
  const delay = computeWebhookRetryDelayMs(
    row.attempts,
    sub.baseDelayMs,
    30_000,
    Math.random(),
  );
  delays.push(delay);
  updateDelivery(row, {
    status: "pending",
    attempts: row.attempts,
    retryDelays: delays,
    nextAttemptAt: Date.now() + delay,
    error,
  });
}

/** Atomic leases allow several gateways to share one durable outbox. */
export async function dispatchWebhookDeliveries(
  eventSequence?: number,
): Promise<number> {
  if (dispatching || getMaintenanceState().mode !== "running") return 0;
  dispatching = true;
  const work: Promise<void>[] = [];
  try {
    for (const candidate of dueDeliveries(Date.now(), 4, eventSequence)) {
      if (getMaintenanceState().mode !== "running") break;
      const sub = readSubscription(candidate.subscription_id);
      if (!sub) continue;
      const row = claimDelivery(
        candidate,
        randomUUID(),
        Date.now(),
        sub.timeoutMs + 5_000,
      );
      if (!row) continue;
      const controller = new AbortController();
      const promise = deliverClaim(row, controller)
        .catch((error) => {
          logger.error(
            { deliveryId: row.id, error },
            "Webhook delivery interrupted; durable lease retained for recovery",
          );
        })
        .finally(() => {
          activeDeliveries.delete(row.id);
        });
      activeDeliveries.set(row.id, { controller, promise });
      work.push(promise);
    }
    await Promise.all(work);
    return work.length;
  } finally {
    dispatching = false;
  }
}

export function startEventDeliveryWorker(): void {
  if (workerTimer) return;
  captureGatewayEvents = true;
  const tick = () => {
    try {
      drainGatewayCaptures();
    } catch (error) {
      logger.error(
        { error },
        "Gateway control capture retry failed; durable sources retained",
      );
    }
    void dispatchWebhookDeliveries().catch((error) =>
      logger.error({ error }, "Webhook outbox dispatch failed"),
    );
  };
  workerTimer = setInterval(tick, 250);
  workerTimer.unref();
  tick();
}

export function stopGatewayEventCapture(): void {
  captureGatewayEvents = false;
}

export async function stopEventDeliveryWorker(
  options: { preserveGatewayCapture?: boolean } = {},
): Promise<void> {
  if (workerTimer) clearInterval(workerTimer);
  workerTimer = undefined;
  // During production shutdown, final job/fleet events still need durable
  // admission even though outbound requests and live streams have stopped.
  if (!options.preserveGatewayCapture) stopGatewayEventCapture();
  for (const stop of [...liveStreams]) stop();
  const active = [...activeDeliveries.values()];
  for (const item of active) item.controller.abort();
  await Promise.allSettled(active.map((item) => item.promise));
}

export function shouldCaptureGatewayStreamEvent(message: HubMessage): boolean {
  return (
    captureGatewayEvents &&
    !message.channel.startsWith("agent:output:") &&
    message.channel !== "system:metrics"
  );
}

/** Fast path after the hub durably recorded the source and its recipients. */
export function captureGatewayStreamEvent(message: HubMessage): void {
  if (!shouldCaptureGatewayStreamEvent(message)) return;
  try {
    drainGatewayCaptures(1, message.id);
  } catch (error) {
    logger.error(
      { eventId: message.id, error },
      "Gateway event capture deferred; durable source retained for retry",
    );
  }
}

export function getEventStreamBounds(): {
  oldest: number;
  newest: number;
  prunedThrough: number;
} {
  return eventBounds();
}

/** Pull-based polling sees other workers' commits without unbounded per-client queues. */
export function createLiveEventStream(options: {
  sinceSeq: number;
  eventTypes?: string[];
  signal: AbortSignal;
}): ReadableStream<Uint8Array> {
  let cursor = options.sinceSeq;
  let closed = false;
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined;
  let lastHeartbeat = Date.now();
  const encoder = new TextEncoder();
  let wake: (() => void) | undefined;
  const stop = () => {
    if (closed) return;
    closed = true;
    wake?.();
    liveStreams.delete(stop);
    options.signal.removeEventListener("abort", stop);
    try {
      controllerRef?.close();
    } catch {
      /* Consumer may already have cancelled. */
    }
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      liveStreams.add(stop);
      options.signal.addEventListener("abort", stop, { once: true });
      if (options.signal.aborted) stop();
    },
    async pull(controller) {
      try {
        while (!closed) {
          const page = readEventPage(cursor, options.eventTypes, 1);
          if (
            cursor > 0 &&
            (cursor < page.prunedThrough || cursor > page.newest)
          ) {
            controller.enqueue(
              encoder.encode(
                `event: stream.reset\ndata: ${JSON.stringify({ reason: "cursor_expired", oldestSeq: page.oldest })}\n\n`,
              ),
            );
            stop();
            return;
          }
          const event = page.events[0];
          if (event) {
            cursor = event.seq;
            controller.enqueue(
              encoder.encode(
                `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
              ),
            );
            return;
          }
          // A filter can legitimately skip sequences. Advance only to the head
          // observed before this query so concurrent inserts cannot be missed.
          cursor = Math.max(cursor, page.newest);
          if (Date.now() - lastHeartbeat >= 15_000) {
            lastHeartbeat = Date.now();
            controller.enqueue(encoder.encode(": keepalive\n\n"));
            return;
          }
          await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              wake = undefined;
              resolve();
            }, 250);
            wake = () => {
              clearTimeout(timer);
              wake = undefined;
              resolve();
            };
          });
        }
      } catch (error) {
        if (!closed) controller.error(error);
        stop();
      }
    },
    cancel() {
      stop();
    },
  });
}
