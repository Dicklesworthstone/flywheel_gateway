/**
 * Velocity Routes - REST API endpoints for Flywheel velocity metrics.
 *
 * Reads measured, durable activity for every dashboard view.
 */

import { type Context, Hono } from "hono";
import { z } from "zod";
import { getLogger } from "../middleware/correlation";
import {
  getVelocityHistory,
  getVelocityLearning,
  getVelocityScore,
  getVelocityStages,
  getVelocityTrends,
} from "../services/velocity.service";
import {
  sendInternalError,
  sendResource,
  sendValidationError,
} from "../utils/response";
import { transformZodError } from "../utils/validation";

const velocity = new Hono();

const VelocityPeriodSchema = z.enum(["24h", "7d", "30d"]).default("24h");
const HistoryPeriodSchema = z.enum(["30d", "60d", "90d"]).default("30d");

export type { VelocityPeriod, VelocityTrend } from "@flywheel/shared";

function handleError(error: unknown, c: Context) {
  const log = getLogger();
  if (error instanceof z.ZodError) {
    return sendValidationError(c, transformZodError(error));
  }
  log.error({ error }, "Unexpected error in velocity route");
  return sendInternalError(c);
}

/**
 * GET /velocity/score - Current velocity score and component breakdown
 */
velocity.get("/score", async (c) => {
  try {
    const parsed = VelocityPeriodSchema.safeParse(c.req.query("period"));
    if (!parsed.success) {
      return sendValidationError(c, transformZodError(parsed.error));
    }
    const score = getVelocityScore(parsed.data);
    return sendResource(c, "velocity_score", score);
  } catch (error) {
    return handleError(error, c);
  }
});

/**
 * GET /velocity/stages - Per-stage Flywheel metrics (Plan, Coordinate, Execute, Scan, Remember)
 */
velocity.get("/stages", async (c) => {
  try {
    const period = VelocityPeriodSchema.parse(c.req.query("period"));
    return sendResource(c, "velocity_stages", getVelocityStages(period));
  } catch (error) {
    return handleError(error, c);
  }
});

/**
 * GET /velocity/learning - Learning rate and error reduction metrics
 */
velocity.get("/learning", async (c) => {
  try {
    const period = VelocityPeriodSchema.parse(c.req.query("period"));
    return sendResource(c, "velocity_learning", getVelocityLearning(period));
  } catch (error) {
    return handleError(error, c);
  }
});

/**
 * GET /velocity/trends - Velocity trend analysis, forecast, and recommendations
 */
velocity.get("/trends", async (c) => {
  try {
    const period = VelocityPeriodSchema.parse(c.req.query("period"));
    return sendResource(c, "velocity_trends", getVelocityTrends(period));
  } catch (error) {
    return handleError(error, c);
  }
});

/**
 * GET /velocity/history - Historical velocity score time series
 */
velocity.get("/history", async (c) => {
  try {
    const parsed = HistoryPeriodSchema.safeParse(c.req.query("period"));
    if (!parsed.success) {
      return sendValidationError(c, transformZodError(parsed.error));
    }

    return sendResource(c, "velocity_history", getVelocityHistory(parsed.data));
  } catch (error) {
    return handleError(error, c);
  }
});

export { velocity };
