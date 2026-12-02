/**
 * Event Streaming API Routes — Webhooks & SSE (bd-2d0a3)
 *
 * Endpoints:
 * - GET /events/subscriptions - List webhook subscriptions
 * - POST /events/subscriptions - Create webhook subscription
 * - POST /events/subscriptions/:id/verify - Verify subscription challenge token
 * - POST /events/subscriptions/:id/toggle - Enable/disable subscription
 * - POST /events/subscriptions/:id/maintenance - Set maintenance window suppression
 * - DELETE /events/subscriptions/:id - Delete subscription
 * - POST /events/publish - Publish event & trigger webhook delivery
 * - GET /events/dlq - List dead-letter queue entries
 * - GET /events/stream - Server-Sent Events (SSE) stream with backfill
 */

import { Hono } from "hono";
import { z } from "zod";
import { type AuthContext, requireAdminMiddleware } from "../middleware/auth";
import { getCorrelationId } from "../middleware/correlation";
import {
  CreateWebhookSubscriptionSchema,
  createLiveEventStream,
  createWebhookSubscription,
  deleteWebhookSubscription,
  getEventStreamBounds,
  getGatewayCaptureStatus,
  getSseStreamBackfill,
  listDeadLetterQueue,
  listWebhookReceipts,
  listWebhookSubscriptions,
  publishStreamEvent,
  retryWebhookDelivery,
  reviewGatewayCapture,
  setWebhookMaintenanceWindow,
  setWebhookSubscriptionEnabled,
  verifyWebhookSubscription,
} from "../services/event-stream.service";
import {
  sendCreated,
  sendError,
  sendList,
  sendNotFound,
  sendResource,
  sendValidationError,
} from "../utils/response";
import { transformZodError } from "../utils/validation";

const events = new Hono<{ Variables: { auth: AuthContext | undefined } }>();
events.use("*", requireAdminMiddleware());

const VerifySubscriptionSchema = z.object({
  challengeToken: z.string().min(1),
});

const ToggleSubscriptionSchema = z.object({
  enabled: z.boolean(),
});

const MaintenanceWindowSchema = z.object({
  durationMinutes: z.number().positive().max(10_080),
});

const PublishEventSchema = z.object({
  type: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/),
  source: z.string().min(1).max(256).optional(),
  payload: z.record(z.string(), z.unknown()).default({}),
});

const CaptureReviewSchema = z
  .object({
    action: z.enum(["retry", "discard"]),
    reason: z.string().trim().min(1).max(1000),
  })
  .strict();

events.get("/capture", (c) =>
  sendResource(c, "gateway_event_capture", getGatewayCaptureStatus()),
);

events.post("/capture/:id/review", async (c) => {
  const parsed = CaptureReviewSchema.safeParse(
    await c.req.json().catch(() => null),
  );
  if (!parsed.success)
    return sendValidationError(c, transformZodError(parsed.error));
  const id = c.req.param("id");
  const auth = c.get("auth");
  const reviewed = reviewGatewayCapture({
    id,
    ...parsed.data,
    actor: auth?.userId ?? auth?.apiKeyId ?? "local-admin",
    correlationId: getCorrelationId(),
  });
  if (!reviewed)
    return sendError(
      c,
      "CAPTURE_NOT_REVIEWABLE",
      "Capture is missing or does not support this review action",
      409,
    );
  return sendResource(c, "gateway_event_capture_review", {
    id,
    state: parsed.data.action === "retry" ? "pending" : "discarded",
  });
});

events.get("/subscriptions", (c) => {
  const subs = listWebhookSubscriptions();
  return sendList(c, subs, { total: subs.length });
});

events.post("/subscriptions", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = CreateWebhookSubscriptionSchema.safeParse(body);
  if (!parsed.success) {
    return sendValidationError(c, transformZodError(parsed.error));
  }

  const sub = createWebhookSubscription(parsed.data);
  return sendCreated(
    c,
    "webhook_subscription",
    sub,
    `/events/subscriptions/${sub.id}`,
  );
});

events.post("/subscriptions/:id/verify", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json().catch(() => null);
  const parsed = VerifySubscriptionSchema.safeParse(body);
  if (!parsed.success) {
    return sendValidationError(c, transformZodError(parsed.error));
  }

  try {
    const sub = await verifyWebhookSubscription(id, parsed.data.challengeToken);
    if (!sub) return sendNotFound(c, "webhook_subscription", id);
    return sendResource(c, "webhook_subscription", sub);
  } catch (err) {
    return sendError(
      c,
      "INVALID_REQUEST",
      err instanceof Error ? err.message : "Verification failed",
      400,
    );
  }
});

events.post("/subscriptions/:id/toggle", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json().catch(() => null);
  const parsed = ToggleSubscriptionSchema.safeParse(body);
  if (!parsed.success) {
    return sendValidationError(c, transformZodError(parsed.error));
  }

  const sub = setWebhookSubscriptionEnabled(id, parsed.data.enabled);
  if (!sub) return sendNotFound(c, "webhook_subscription", id);
  return sendResource(c, "webhook_subscription", sub);
});

events.post("/subscriptions/:id/maintenance", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json().catch(() => null);
  const parsed = MaintenanceWindowSchema.safeParse(body);
  if (!parsed.success) {
    return sendValidationError(c, transformZodError(parsed.error));
  }

  const sub = setWebhookMaintenanceWindow(id, parsed.data.durationMinutes);
  if (!sub) return sendNotFound(c, "webhook_subscription", id);
  return sendResource(c, "webhook_subscription", sub);
});

events.delete("/subscriptions/:id", (c) => {
  const id = c.req.param("id");
  const deleted = deleteWebhookSubscription(id);
  if (!deleted) return sendNotFound(c, "webhook_subscription", id);
  return sendResource(c, "webhook_subscription_deleted", { id, deleted: true });
});

events.post("/publish", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = PublishEventSchema.safeParse(body);
  if (!parsed.success) {
    return sendValidationError(c, transformZodError(parsed.error));
  }

  if (Buffer.byteLength(JSON.stringify(parsed.data.payload)) > 262_144)
    return sendError(
      c,
      "EVENT_TOO_LARGE",
      "Event payload exceeds 256 KiB",
      413,
    );
  const result = await publishStreamEvent({
    ...parsed.data,
    waitForDelivery: false,
  });
  return sendCreated(
    c,
    "stream_event_dispatch",
    result,
    `/events/stream?sinceSeq=${result.event.seq - 1}`,
  );
});

events.get("/dlq", (c) => {
  const items = listDeadLetterQueue();
  return sendList(c, items, { total: items.length });
});

events.post("/dlq/:id/retry", (c) => {
  const id = c.req.param("id");
  if (!retryWebhookDelivery(id))
    return sendError(
      c,
      "DELIVERY_NOT_RETRYABLE",
      "Delivery is missing or is not in the dead-letter queue",
      409,
    );
  return sendResource(c, "webhook_delivery", { id, status: "pending" });
});

events.get("/deliveries", (c) => {
  const raw = c.req.query("eventSeq");
  if (
    raw !== undefined &&
    (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw)))
  )
    return sendError(
      c,
      "INVALID_REQUEST",
      "eventSeq must be a positive safe integer",
      400,
    );
  const receipts = listWebhookReceipts(
    raw === undefined ? undefined : Number(raw),
  );
  return sendList(c, receipts, { total: receipts.length });
});

events.get("/stream", (c) => {
  const lastEventIdHeader = c.req.header("Last-Event-ID");
  const sinceSeqParam = c.req.query("sinceSeq") ?? lastEventIdHeader;
  if (
    sinceSeqParam !== undefined &&
    (!/^(0|[1-9]\d*)$/.test(sinceSeqParam) ||
      !Number.isSafeInteger(Number(sinceSeqParam)))
  )
    return sendError(
      c,
      "INVALID_CURSOR",
      "Event cursor must be a nonnegative safe integer",
      400,
    );
  const sinceSeq = Number(sinceSeqParam ?? 0);
  const bounds = getEventStreamBounds();
  if (sinceSeq > bounds.newest)
    return sendError(
      c,
      "EVENT_CURSOR_INVALID",
      "Event cursor is ahead of this gateway's history; reconnect without a cursor",
      409,
    );
  if (sinceSeq > 0 && sinceSeq < bounds.prunedThrough)
    return sendError(
      c,
      "EVENT_CURSOR_EXPIRED",
      "Event history was pruned; refresh state and reconnect without a cursor",
      410,
    );
  const typesParam = c.req.query("types");
  const eventTypes = typesParam
    ? typesParam
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean)
    : undefined;
  if (
    eventTypes &&
    (eventTypes.length > 100 ||
      eventTypes.some((type) => !/^(?:\*|[A-Za-z0-9_.:-]{1,128})$/.test(type)))
  )
    return sendError(c, "INVALID_REQUEST", "Invalid event type filter", 400);
  const live = c.req.query("live") ?? "true";
  if (live !== "true" && live !== "false")
    return sendError(c, "INVALID_REQUEST", "live must be true or false", 400);

  c.header("Content-Type", "text/event-stream; charset=utf-8");
  c.header("Cache-Control", "no-cache");
  c.header("Connection", "keep-alive");
  c.header("X-Accel-Buffering", "no");
  if (live === "false") {
    const {
      events: page,
      sseBody,
      cursorExpired,
      cursorAhead,
    } = getSseStreamBackfill({
      sinceSeq,
      ...(eventTypes && { eventTypes }),
      limit: 1000,
    });
    if (cursorExpired || cursorAhead)
      return sendError(
        c,
        "EVENT_CURSOR_EXPIRED",
        "Event history changed; refresh state and reconnect without a cursor",
        410,
      );
    c.header("X-Event-Next-Seq", String(page.at(-1)?.seq ?? sinceSeq));
    return c.body(sseBody, 200);
  }
  return c.body(
    createLiveEventStream({
      sinceSeq,
      ...(eventTypes && { eventTypes }),
      signal: c.req.raw.signal,
    }),
    200,
  );
});

export { events };
