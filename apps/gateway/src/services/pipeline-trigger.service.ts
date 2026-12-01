/** Authenticated, durable entry points into the existing pipeline run engine. */
import { createHash, timingSafeEqual } from "node:crypto";
import type { BrIssue } from "@flywheel/flywheel-clients";
import type { BeadEventTriggerConfig, PipelineRun } from "../models/pipeline";
import { type BrMutationEvent, onBrMutation } from "./br.service";
import { logger } from "./logger";
import { getMaintenanceState } from "./maintenance.service";
import {
  admitTriggeredPipelineRun,
  listPipelineTriggerDefinitions,
  PipelineTriggerError,
  parsePipelinePayloadPath,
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
    authorize: (pipeline) => {
      requireAdmission();
      if (pipeline.trigger.config.type !== "webhook")
        throw new PipelineTriggerError(
          "INVALID_TRIGGER",
          "Webhook configuration is missing",
        );
      const config = pipeline.trigger.config.config;
      if (
        config.secret &&
        !secretMatches(
          input.headers.get("X-Pipeline-Webhook-Token"),
          config.secret,
        )
      ) {
        throw new PipelineTriggerError(
          "INVALID_WEBHOOK_CREDENTIALS",
          "Webhook credentials did not match",
          403,
        );
      }
      new Headers(config.expectedHeaders).forEach((expected, key) => {
        if (!secretMatches(input.headers.get(key), expected)) {
          throw new PipelineTriggerError(
            "INVALID_WEBHOOK_CREDENTIALS",
            "Webhook credentials did not match",
            403,
          );
        }
      });
    },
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
  event: { type: BrMutationEvent["type"]; bead: BrIssue },
): boolean {
  return (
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

/** Gateway BR mutations are delivered live; CLI changes outside Gateway are not observed. */
export async function dispatchPipelineBeadEvent(
  event: BrMutationEvent,
): Promise<PipelineTriggerResult[]> {
  requireAdmission();
  validateDeliveryId(event.id);
  const hash = payloadHash({
    type: event.type,
    bead: event.bead,
    projectRoot: event.projectRoot,
  });
  const results: PipelineTriggerResult[] = [];
  for (const pipeline of listPipelineTriggerDefinitions()) {
    if (
      pipeline.trigger.config.type !== "bead_event" ||
      !matchesPipelineBeadEvent(pipeline.trigger.config.config, event)
    )
      continue;
    try {
      const result = admitTriggeredPipelineRun(pipeline.id, {
        type: "bead_event",
        deliveryId: event.id,
        payloadHash: hash,
        prepare: (current) => {
          requireAdmission();
          if (
            current.trigger.config.type !== "bead_event" ||
            !matchesPipelineBeadEvent(current.trigger.config.config, event)
          )
            return { skip: true };
          return {
            params: {
              bead: structuredClone(event.bead),
              beadEvent: event.type,
              projectRoot: event.projectRoot,
            },
          };
        },
      });
      if (result) results.push(result);
    } catch (error) {
      // One disabled or invalid workflow must not suppress other subscribers.
      logger.warn(
        { error, pipelineId: pipeline.id, eventId: event.id },
        "Pipeline bead trigger was not admitted",
      );
    }
  }
  return results;
}

let generation = 0;
let running = false;
let unsubscribeBeads: (() => void) | undefined;
const beadDeliveries = new Set<Promise<unknown>>();

/** Register event-driven bead delivery; the pipeline scheduler owns all timers. */
export function startPipelineTriggers(): void {
  if (running) return;
  running = true;
  const currentGeneration = ++generation;
  unsubscribeBeads = onBrMutation((event) => {
    if (!running || generation !== currentGeneration) return Promise.resolve();
    const delivery = dispatchPipelineBeadEvent(event).finally(() =>
      beadDeliveries.delete(delivery),
    );
    beadDeliveries.add(delivery);
    return delivery.then(() => undefined);
  });
}

export async function stopPipelineTriggers(): Promise<void> {
  running = false;
  generation++;
  unsubscribeBeads?.();
  unsubscribeBeads = undefined;
  await Promise.allSettled([...beadDeliveries]);
}
