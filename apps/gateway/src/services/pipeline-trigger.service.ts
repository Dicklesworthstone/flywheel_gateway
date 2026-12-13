/** Authenticated, durable entry points into the existing pipeline run engine. */
import { createHash, timingSafeEqual } from "node:crypto";
import type { BrIssue } from "@flywheel/flywheel-clients";
import type {
  BeadEventTriggerConfig,
  Pipeline,
  PipelineRun,
} from "../models/pipeline";
import { type BrMutationEvent, onBrMutation } from "./br.service";
import {
  admitBeadDelivery,
  existingBeadAdmission,
  journalBrMutationEvent,
  matchesBeadEvent,
  pendingBeadDeliveries,
  retryBeadDelivery,
  skipBeadDelivery,
} from "./br-event-outbox.service";
import { logger } from "./logger";
import { getMaintenanceState } from "./maintenance.service";
import {
  admitTriggeredPipelineRun,
  getPipeline,
  getRun,
  PipelineTriggerError,
  parsePipelinePayloadPath,
  validatePipelineTrigger,
} from "./pipeline.service";

export {
  PipelineTriggerError,
  validatePipelineTrigger,
} from "./pipeline.service";

export interface PipelineTriggerResult {
  run: PipelineRun;
  duplicate: boolean;
}

function requireAdmission(): void {
  if (getMaintenanceState().mode !== "running") {
    throw new PipelineTriggerError(
      "GATEWAY_UNAVAILABLE",
      "Pipeline triggers are suspended during maintenance or shutdown",
      503,
    );
  }
}

function validateDeliveryId(id: string): void {
  if (
    !id.trim() ||
    id.length > 256 ||
    [...id].some((character) => {
      const code = character.charCodeAt(0);
      return code < 32 || code === 127;
    })
  ) {
    throw new PipelineTriggerError(
      "INVALID_DELIVERY_ID",
      "A stable delivery ID of 1–256 characters is required",
    );
  }
}

/** Stable object ordering distinguishes changed deliveries from harmless JSON key order. */
function canonicalJson(value: unknown, depth = 0): string {
  if (depth > 64)
    throw new PipelineTriggerError(
      "INVALID_TRIGGER_PAYLOAD",
      "Trigger payload exceeds the maximum nesting depth",
    );
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value))
    return JSON.stringify(value);
  if (Array.isArray(value))
    return `[${value.map((item) => canonicalJson(item, depth + 1)).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    if (![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
      throw new PipelineTriggerError(
        "INVALID_TRIGGER_PAYLOAD",
        "Trigger payload must contain JSON values",
      );
    }
    return `{${Object.keys(value)
      .sort()
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key], depth + 1)}`,
      )
      .join(",")}}`;
  }
  throw new PipelineTriggerError(
    "INVALID_TRIGGER_PAYLOAD",
    "Trigger payload must contain JSON values",
  );
}

function payloadHash(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function secretMatches(actual: string | null, expected: string): boolean {
  // Fixed-size digests avoid revealing secret length through the comparison.
  return (
    actual !== null &&
    timingSafeEqual(
      createHash("sha256").update(actual).digest(),
      createHash("sha256").update(expected).digest(),
    )
  );
}

function authorizeWebhook(pipeline: Pipeline, headers: Headers): void {
  requireAdmission();
  if (pipeline.trigger.config.type !== "webhook")
    throw new PipelineTriggerError(
      "INVALID_TRIGGER",
      "Webhook configuration is missing",
    );
  const config = pipeline.trigger.config.config;
  if (
    config.secret &&
    !secretMatches(headers.get("X-Pipeline-Webhook-Token"), config.secret)
  ) {
    throw new PipelineTriggerError(
      "INVALID_WEBHOOK_CREDENTIALS",
      "Webhook credentials did not match",
      403,
    );
  }
  new Headers(config.expectedHeaders).forEach((expected, key) => {
    if (!secretMatches(headers.get(key), expected)) {
      throw new PipelineTriggerError(
        "INVALID_WEBHOOK_CREDENTIALS",
        "Webhook credentials did not match",
        403,
      );
    }
  });
}

/** Read the current durable policy before HTTP replay can disclose a receipt.
 * The transactional admission repeats these checks immediately before work. */
export function authorizeWebhookPipelineReplay(
  pipelineId: string,
  headers: Headers,
): void {
  requireAdmission();
  const pipeline = getPipeline(pipelineId);
  if (!pipeline)
    throw new PipelineTriggerError(
      "PIPELINE_NOT_FOUND",
      "Pipeline not found",
      404,
    );
  if (!pipeline.enabled || !pipeline.trigger.enabled)
    throw new PipelineTriggerError(
      "TRIGGER_DISABLED",
      "This pipeline trigger is disabled",
      409,
    );
  if (pipeline.trigger.type !== "webhook")
    throw new PipelineTriggerError(
      "TRIGGER_TYPE_MISMATCH",
      "This pipeline does not accept this trigger type",
      409,
    );
  validatePipelineTrigger(pipeline.trigger);
  authorizeWebhook(pipeline, headers);
}

function extractPayloadPath(payload: unknown, path: string): unknown {
  let value = payload;
  for (const part of parsePipelinePayloadPath(path)) {
    if (
      value === null ||
      typeof value !== "object" ||
      !Object.hasOwn(value, part)
    ) {
      throw new PipelineTriggerError(
        "MISSING_TRIGGER_PAYLOAD_FIELD",
        `The webhook payload is missing mapped field ${path}`,
      );
    }
    value = (value as Record<string, unknown>)[part];
  }
  return value;
}

export async function triggerWebhookPipeline(
  pipelineId: string,
  input: { deliveryId: string; payload: unknown; headers: Headers },
): Promise<PipelineTriggerResult> {
  requireAdmission();
  validateDeliveryId(input.deliveryId);
  const hash = payloadHash(input.payload);
  const result = admitTriggeredPipelineRun(pipelineId, {
    type: "webhook",
    deliveryId: input.deliveryId,
    payloadHash: hash,
    authorize: (pipeline) => authorizeWebhook(pipeline, input.headers),
    prepare: (pipeline) => {
      if (pipeline.trigger.config.type !== "webhook")
        throw new PipelineTriggerError(
          "INVALID_TRIGGER",
          "Webhook configuration is missing",
        );
      const config = pipeline.trigger.config.config;
      const params: Record<string, unknown> = {
        webhook: structuredClone(input.payload),
      };
      for (const [key, path] of Object.entries(config.payloadMapping ?? {})) {
        params[key] = structuredClone(extractPayloadPath(input.payload, path));
      }
      return { params };
    },
  });
  if (!result)
    throw new PipelineTriggerError(
      "TRIGGER_NOT_ACCEPTED",
      "Webhook trigger was not admitted",
      409,
    );
  return result;
}

export function matchesPipelineBeadEvent(
  config: BeadEventTriggerConfig,
  event: { type: BrMutationEvent["type"]; bead: BrIssue; projectRoot?: string },
): boolean {
  return matchesBeadEvent(config, event);
}

/** Capture before admission. A maintenance pause retains this delivery for later. */
export async function dispatchPipelineBeadEvent(
  event: BrMutationEvent,
): Promise<PipelineTriggerResult[]> {
  validateDeliveryId(event.id);
  journalBrMutationEvent(event);
  return drainPendingBeadDeliveries({ eventId: event.id });
}

/** Durable receipts make competing drains and a crash after admission safe to retry. */
export async function drainPendingBeadDeliveries(
  options: {
    eventId?: string;
    limit?: number;
    canContinue?: () => boolean;
  } = {},
): Promise<PipelineTriggerResult[]> {
  if (getMaintenanceState().mode !== "running") return [];
  const results: PipelineTriggerResult[] = [];
  for (const delivery of pendingBeadDeliveries(options)) {
    if (
      getMaintenanceState().mode !== "running" ||
      options.canContinue?.() === false
    )
      break;
    const event = delivery.event;
    try {
      // Reconcile an admission that committed before the outbox acknowledgment,
      // including after the operator changed or disabled its definition.
      const existingRunId = existingBeadAdmission(delivery);
      if (existingRunId) {
        const run = getRun(existingRunId);
        if (!run)
          throw new Error("The admitted bead pipeline run is unavailable");
        admitBeadDelivery(delivery, existingRunId);
        results.push({ run, duplicate: true });
        continue;
      }
      const result = admitTriggeredPipelineRun(delivery.pipelineId, {
        type: "bead_event",
        deliveryId: event.id,
        payloadHash: delivery.payloadHash,
        prepare: (current) => {
          requireAdmission();
          if (
            current.version !== delivery.pipelineVersion ||
            current.trigger.config.type !== "bead_event" ||
            !matchesPipelineBeadEvent(current.trigger.config.config, event)
          ) {
            throw new PipelineTriggerError(
              "BEAD_TRIGGER_CHANGED",
              "The pipeline definition changed after this bead mutation was prepared; the old delivery was skipped",
              409,
            );
          }
          return {
            params: {
              bead: structuredClone(event.bead),
              beadEvent: event.type,
              projectRoot: event.projectRoot,
            },
          };
        },
      });
      if (result) {
        admitBeadDelivery(delivery, result.run.id);
        results.push(result);
      }
    } catch (error) {
      if (
        error instanceof PipelineTriggerError &&
        [
          "PIPELINE_NOT_FOUND",
          "TRIGGER_DISABLED",
          "TRIGGER_TYPE_MISMATCH",
          "BEAD_TRIGGER_CHANGED",
        ].includes(error.code)
      ) {
        skipBeadDelivery(delivery, error.message);
        continue;
      }
      try {
        retryBeadDelivery(delivery, error);
      } catch (captureError) {
        logger.error(
          {
            error: captureError,
            eventId: event.id,
            pipelineId: delivery.pipelineId,
          },
          "Could not record bead delivery retry; its durable pending entry is retained",
        );
      }
      logger.warn(
        { error, pipelineId: delivery.pipelineId, eventId: event.id },
        "Pipeline bead trigger remains pending for retry",
      );
    }
  }
  return results;
}

let generation = 0;
let running = false;
let unsubscribeBeads: (() => void) | undefined;
const beadDeliveries = new Set<Promise<unknown>>();
let drainTimer: ReturnType<typeof setInterval> | undefined;
let currentDrain: Promise<void> | undefined;

function wakeBeadDrain(): Promise<void> {
  if (!running) return Promise.resolve();
  if (currentDrain) return currentDrain.then(() => wakeBeadDrain());
  const currentGeneration = generation;
  const work = drainPendingBeadDeliveries({
    canContinue: () => running && generation === currentGeneration,
  }).then(() => undefined);
  const tracked = work.finally(() => {
    if (currentDrain === tracked) currentDrain = undefined;
  });
  currentDrain = tracked;
  return tracked;
}

/** Replay pending bead deliveries at startup and retry independently of scheduled runs. */
export function startPipelineTriggers(): void {
  if (running) return;
  running = true;
  const currentGeneration = ++generation;
  unsubscribeBeads = onBrMutation(() => {
    if (!running || generation !== currentGeneration) return Promise.resolve();
    const delivery = wakeBeadDrain().finally(() =>
      beadDeliveries.delete(delivery),
    );
    beadDeliveries.add(delivery);
    return delivery.then(() => undefined);
  });
  const drain = () => {
    void wakeBeadDrain().catch((error) =>
      logger.error({ error }, "Durable bead delivery drain failed"),
    );
  };
  drainTimer = setInterval(drain, 1000);
  drainTimer.unref();
  drain();
}

export async function stopPipelineTriggers(): Promise<void> {
  running = false;
  generation++;
  if (drainTimer) clearInterval(drainTimer);
  drainTimer = undefined;
  unsubscribeBeads?.();
  unsubscribeBeads = undefined;
  await Promise.allSettled([...beadDeliveries]);
  if (currentDrain) await Promise.allSettled([currentDrain]);
}
