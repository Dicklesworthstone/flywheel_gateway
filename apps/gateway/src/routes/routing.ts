/**
 * Durable routing policies, version history, and decision traces (bd-3gwij).
 * /evaluate and /simulate are previews; execution selection is only performed
 * by explicitly opted-in new agent creation.
 */

import { Hono } from "hono";
import { z } from "zod";
import { requireAdminMiddleware } from "../middleware/auth";
import {
  type CreateRoutingPolicyInput,
  CreateRoutingPolicySchema,
  createRoutingPolicy,
  disableRoutingPolicy,
  evaluateModelRouting,
  getRoutingPolicy,
  lintRoutingPolicy,
  listRoutingDecisions,
  listRoutingPolicies,
  listRoutingPolicyVersions,
  PreviewRoutingRequestSchema,
  RoutingSelectionError,
  revertRoutingPolicy,
  simulateRoutingPolicyWhatIf,
  UpdateRoutingPolicySchema,
  updateRoutingPolicy,
} from "../services/model-router.service";
import {
  sendCreated,
  sendError,
  sendList,
  sendNotFound,
  sendResource,
  sendValidationError,
} from "../utils/response";
import { transformZodError } from "../utils/validation";

const routing = new Hono();
routing.use("*", requireAdminMiddleware());

const SimulateRequestSchema = z.object({
  policy: CreateRoutingPolicySchema,
  samples: z.array(PreviewRoutingRequestSchema).min(1).max(1000),
});

const RevertPolicySchema = z.object({
  targetVersion: z.number().int().min(1),
});

routing.get("/policies", (c) => {
  const policies = listRoutingPolicies();
  return sendList(c, policies, { total: policies.length });
});

routing.get("/policies/:id/versions", (c) => {
  const id = c.req.param("id");
  if (!getRoutingPolicy(id)) return sendNotFound(c, "routing_policy", id);
  const versions = listRoutingPolicyVersions(id);
  return sendList(c, versions, { total: versions.length });
});

routing.post("/policies/lint", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object") {
    return sendError(c, "INVALID_REQUEST", "Request body is required", 400);
  }
  return sendResource(c, "routing_policy_lint", lintRoutingPolicy(body));
});

routing.post("/policies", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = CreateRoutingPolicySchema.safeParse(body);
  if (!parsed.success) {
    return sendValidationError(c, transformZodError(parsed.error));
  }
  const lint = lintRoutingPolicy(parsed.data);
  if (!lint.valid) {
    return sendError(
      c,
      "INVALID_REQUEST",
      lint.warnings.map((warning) => warning.message).join("; "),
      400,
    );
  }
  const policy = createRoutingPolicy(parsed.data);
  return sendCreated(
    c,
    "routing_policy",
    policy,
    "/routing/policies/" + policy.id,
  );
});

routing.put("/policies/:id", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json().catch(() => null);
  const parsed = UpdateRoutingPolicySchema.safeParse(body);
  if (!parsed.success) {
    return sendValidationError(c, transformZodError(parsed.error));
  }
  const existing = getRoutingPolicy(id);
  if (!existing) return sendNotFound(c, "routing_policy", id);
  // Optional schema fields include undefined in their output type. Preserve
  // omitted fields when constructing the exact partial update for the service.
  const update: Partial<CreateRoutingPolicyInput> = {
    ...(parsed.data.name !== undefined && { name: parsed.data.name }),
    ...(parsed.data.priority !== undefined && {
      priority: parsed.data.priority,
    }),
    ...(parsed.data.enabled !== undefined && { enabled: parsed.data.enabled }),
    ...(parsed.data.match !== undefined && { match: parsed.data.match }),
    ...(parsed.data.route !== undefined && { route: parsed.data.route }),
    ...(parsed.data.failover !== undefined && {
      failover: parsed.data.failover,
    }),
  };
  const lint = lintRoutingPolicy({ ...existing, ...update });
  if (!lint.valid) {
    return sendError(
      c,
      "INVALID_REQUEST",
      lint.warnings.map((warning) => warning.message).join("; "),
      400,
    );
  }
  const updated = updateRoutingPolicy(id, update);
  if (!updated) return sendNotFound(c, "routing_policy", id);
  return sendResource(c, "routing_policy", updated);
});

routing.post("/policies/:id/disable", (c) => {
  const id = c.req.param("id");
  const updated = disableRoutingPolicy(id);
  if (!updated) return sendNotFound(c, "routing_policy", id);
  return sendResource(c, "routing_policy", updated);
});

routing.post("/policies/:id/revert", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json().catch(() => null);
  const parsed = RevertPolicySchema.safeParse(body);
  if (!parsed.success) {
    return sendValidationError(c, transformZodError(parsed.error));
  }
  const reverted = revertRoutingPolicy(id, parsed.data.targetVersion);
  if (!reverted) {
    return sendNotFound(
      c,
      "routing_policy_version",
      id + "@v" + parsed.data.targetVersion,
    );
  }
  return sendResource(c, "routing_policy", reverted);
});

routing.post("/simulate", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = SimulateRequestSchema.safeParse(body);
  if (!parsed.success) {
    return sendValidationError(c, transformZodError(parsed.error));
  }
  return sendResource(
    c,
    "routing_simulation",
    simulateRoutingPolicyWhatIf(parsed.data.policy, parsed.data.samples),
  );
});

routing.post("/evaluate", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = PreviewRoutingRequestSchema.safeParse(body ?? {});
  if (!parsed.success) {
    return sendValidationError(c, transformZodError(parsed.error));
  }
  try {
    const decision = await evaluateModelRouting(parsed.data);
    return sendResource(c, "routing_decision", decision);
  } catch (error) {
    if (error instanceof RoutingSelectionError) {
      return sendError(
        c,
        error.code,
        error.message + " (decision " + error.decision.id + ")",
        409,
      );
    }
    throw error;
  }
});

routing.get("/decisions", (c) => {
  const agentId = c.req.query("agentId");
  const policyId = c.req.query("policyId");
  const purpose = c.req.query("purpose");
  if (purpose !== undefined && purpose !== "preview" && purpose !== "execution")
    return sendError(
      c,
      "INVALID_REQUEST",
      "purpose must be preview or execution",
      400,
    );
  const limitParam = c.req.query("limit");
  const limit = limitParam ? Number.parseInt(limitParam, 10) : 50;
  const decisions = listRoutingDecisions({
    ...(agentId !== undefined && { agentId }),
    ...(policyId !== undefined && { policyId }),
    ...(purpose !== undefined && { purpose }),
    ...(Number.isFinite(limit) && limit > 0 && { limit }),
  });
  return sendList(c, decisions, { total: decisions.length });
});

export { routing };
