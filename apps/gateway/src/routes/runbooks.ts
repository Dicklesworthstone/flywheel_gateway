/**
 * Agent Auto-Recovery & Runbooks Routes (bd-hrs1t, bd-1f4kb, bd-3gbt7)
 *
 * Endpoints:
 * - GET /runbooks - List runbooks (optional ?workspaceId=...)
 * - POST /runbooks - Create a validated runbook
 * - PUT /runbooks/:id - Update a runbook
 * - POST /runbooks/:id/simulate - Simulate runbook on historical telemetry traces (no side effects)
 * - POST /runbooks/agents/:agentId/recover - Trigger recovery evaluation for an agent
 * - GET /runbooks/agents/:agentId/history - Get recovery history for an agent
 */

import { Hono } from "hono";
import { z } from "zod";
import { type AuthContext, requireAdminMiddleware } from "../middleware/auth";
import { AgentError } from "../services/agent";
import {
  acknowledgeInterruptedRecovery,
  CreateRunbookSchema,
  collectAgentRecoveryTelemetry,
  createRunbook,
  getAgentRecoveryHistory,
  getRunbook,
  listRunbooks,
  RunbookRecoveryError,
  recoverInterruptedRunbookRecoveries,
  simulateRunbookSandbox,
  triggerAgentRecovery,
  updateRunbook,
} from "../services/runbook.service";
import {
  sendCreated,
  sendError,
  sendList,
  sendNotFound,
  sendResource,
  sendValidationError,
} from "../utils/response";
import { transformZodError } from "../utils/validation";

const TelemetrySampleSchema = z.object({
  agentId: z.string().min(1),
  workspaceId: z.string().optional(),
  stuckDurationSeconds: z.number().finite().min(0).optional(),
  healthScore: z.number().finite().min(0).max(100).optional(),
  errorRatePercent: z.number().finite().min(0).max(100).optional(),
  errorsPerMinute: z.number().finite().min(0).optional(),
  contextUsagePercent: z.number().finite().min(0).max(100).optional(),
  reservationConflictCount: z.number().int().min(0).optional(),
  timestamp: z.iso.datetime().optional(),
});

const SimulateBodySchema = z.object({
  samples: z.array(TelemetrySampleSchema).min(1).max(10_000),
});

const TriggerRecoveryBodySchema = z
  .object({
    runbookId: z.string().min(1).optional(),
    approvalId: z.string().min(1).optional(),
    reason: z.string().trim().min(1).max(2000).optional(),
  })
  .strict();

const AcknowledgeBodySchema = z
  .object({
    reason: z.string().trim().min(1).max(2000),
  })
  .strict();

const runbooks = new Hono<{ Variables: { auth?: AuthContext } }>();
runbooks.use("*", requireAdminMiddleware());

runbooks.onError((error, c) => {
  if (error instanceof RunbookRecoveryError) {
    if (error.code === "RUNBOOK_NOT_FOUND")
      return sendNotFound(c, "runbook", c.req.param("id") ?? "");
    if (error.code === "RECOVERY_NOT_FOUND")
      return sendNotFound(c, "recovery", c.req.param("id") ?? "");
    return sendError(c, "INVALID_REQUEST", error.message, 409);
  }
  if (error instanceof AgentError) {
    if (error.code === "AGENT_NOT_FOUND")
      return sendNotFound(c, "agent", c.req.param("agentId") ?? "");
    return sendError(c, "INVALID_REQUEST", error.message, 409);
  }
  throw error;
});

function operatorIdentity(auth: AuthContext | undefined): string {
  return (
    auth?.userId ??
    auth?.apiKeyId ??
    (auth?.isAdmin ? "admin-key" : "local-admin")
  );
}

runbooks.get("/", (c) => {
  const workspaceId = c.req.query("workspaceId")?.trim();
  const items = listRunbooks(workspaceId);
  return sendList(c, items, { total: items.length });
});

runbooks.post("/", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = CreateRunbookSchema.safeParse(body);
  if (!parsed.success) {
    return sendValidationError(c, transformZodError(parsed.error));
  }

  const created = createRunbook(parsed.data);
  return sendCreated(c, "runbook", created, `/runbooks/${created.id}`);
});

runbooks.put("/:id", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json().catch(() => null);
  const parsed = CreateRunbookSchema.partial().safeParse(body);
  if (!parsed.success) {
    return sendValidationError(c, transformZodError(parsed.error));
  }

  const updated = updateRunbook(id, parsed.data);
  if (!updated) {
    return sendNotFound(c, "runbook", id);
  }
  return sendResource(c, "runbook", updated);
});

runbooks.post("/:id/simulate", async (c) => {
  const id = c.req.param("id");
  const runbook = getRunbook(id);
  if (!runbook) {
    return sendNotFound(c, "runbook", id);
  }

  const body = await c.req.json().catch(() => null);
  const parsed = SimulateBodySchema.safeParse(body);
  if (!parsed.success) {
    return sendValidationError(c, transformZodError(parsed.error));
  }

  const simulation = simulateRunbookSandbox(runbook, parsed.data.samples);
  return sendResource(c, "runbook_simulation", simulation);
});

runbooks.post("/agents/:agentId/recover", async (c) => {
  const agentId = c.req.param("agentId");
  const body = await c.req.json().catch(() => null);
  const parsed = TriggerRecoveryBodySchema.safeParse(body);
  if (!parsed.success) {
    return sendValidationError(c, transformZodError(parsed.error));
  }

  const result = await triggerAgentRecovery(
    await collectAgentRecoveryTelemetry(agentId),
    {
      ...(parsed.data.runbookId !== undefined && {
        runbookId: parsed.data.runbookId,
      }),
      ...(parsed.data.approvalId !== undefined && {
        approvalId: parsed.data.approvalId,
      }),
      ...(parsed.data.reason !== undefined && { reason: parsed.data.reason }),
      actorId: operatorIdentity(c.get("auth") as AuthContext | undefined),
      source: "manual",
    },
  );

  return sendResource(c, "agent_recovery", result);
});

runbooks.get("/agents/:agentId/history", (c) => {
  recoverInterruptedRunbookRecoveries();
  const agentId = c.req.param("agentId");
  const history = getAgentRecoveryHistory(agentId);
  return sendList(c, history, { total: history.length });
});

runbooks.post("/recoveries/:id/acknowledge", async (c) => {
  const parsed = AcknowledgeBodySchema.safeParse(
    await c.req.json().catch(() => null),
  );
  if (!parsed.success)
    return sendValidationError(c, transformZodError(parsed.error));
  recoverInterruptedRunbookRecoveries();
  const result = acknowledgeInterruptedRecovery(
    c.req.param("id"),
    operatorIdentity(c.get("auth") as AuthContext | undefined),
    parsed.data.reason,
  );
  return sendResource(c, "agent_recovery", result);
});

export { runbooks };
