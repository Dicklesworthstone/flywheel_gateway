/**
 * Pipeline Templates, Agent Preset Templates, Cost Tags, and Reservation
 * Negotiation Routes (bd-2hv7t, bd-fpdig, bd-1hnyy, bd-2befy)
 */

import { type ErrorCode, getHttpStatus } from "@flywheel/shared";
import { type Context, Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { AccountOperationError } from "../caam/account.service";
import { requireAdminMiddleware } from "../middleware/auth";
import { AgentError } from "../services/agent";
import {
  aggregateCostsByTagKey,
  applyRetroactiveCostTags,
  assignScopedCostTags,
  listTagDefinitions,
  RecordTaggedCostSchema,
  recordTaggedCost,
  TagDefinitionSchema,
  TagScopeAssignmentSchema,
  upsertTagDefinition,
} from "../services/cost-tags.service";
import {
  CreateNegotiationPolicySchema,
  createNegotiationPolicy,
  InitiateNegotiationSchema,
  initiateReservationNegotiation,
  listNegotiationPolicies,
  listReservationNegotiations,
  RespondNegotiationSchema,
  respondToReservationNegotiation,
} from "../services/reservation-negotiation.service";
import {
  AgentTemplateError,
  CreateAgentTemplateSchema,
  CreatePipelineTemplateSchema,
  createAgentTemplate,
  createPipelineTemplate,
  exportPipelineTemplate,
  getAgentTemplate,
  getPipelineTemplate,
  InstantiateAgentTemplateSchema,
  InstantiatePipelineTemplateSchema,
  importPipelineTemplate,
  instantiateAgentFromTemplate,
  instantiatePipelineTemplate,
  listAgentTemplates,
  listPipelineTemplates,
  PipelineTemplateError,
  PreparePipelineTemplateSchema,
  preparePipelineTemplate,
} from "../services/templates-library.service";
import {
  sendCreated,
  sendError,
  sendList,
  sendNotFound,
  sendResource,
  sendValidationError,
} from "../utils/response";
import { transformZodError } from "../utils/validation";

const templates = new Hono();
templates.use("*", requireAdminMiddleware());

function handleAgentTemplateError(c: Context, error: unknown) {
  if (error instanceof z.ZodError)
    return sendValidationError(c, transformZodError(error));
  if (error instanceof AgentTemplateError)
    return sendError(c, error.code, error.message, error.status);
  if (error instanceof AccountOperationError)
    return sendError(c, error.code, error.message, error.status);
  if (error instanceof AgentError) {
    let status: ContentfulStatusCode = 500;
    try {
      status = getHttpStatus(error.code as ErrorCode) as ContentfulStatusCode;
    } catch {
      /* Keep unknown driver failures as server errors. */
    }
    return sendError(c, error.code, error.message, status);
  }
  return sendError(c, "INTERNAL_ERROR", "Agent template operation failed", 500);
}

function handlePipelineTemplateError(c: Context, error: unknown) {
  if (error instanceof z.ZodError)
    return sendValidationError(c, transformZodError(error));
  if (error instanceof PipelineTemplateError)
    return sendError(c, error.code, error.message, error.status);
  return sendError(
    c,
    "INTERNAL_ERROR",
    "Pipeline template operation failed",
    500,
  );
}

// ============================================================================
// Pipeline Templates Library (bd-2hv7t)
// ============================================================================

templates.get("/pipelines", (c) => {
  try {
    const category = c.req.query("category");
    const items = listPipelineTemplates(category);
    return sendList(c, items, { total: items.length });
  } catch (error) {
    return handlePipelineTemplateError(c, error);
  }
});

templates.get("/pipelines/:id", (c) => {
  try {
    const id = c.req.param("id");
    const template = getPipelineTemplate(id);
    return template
      ? sendResource(c, "pipeline_template", template)
      : sendNotFound(c, "pipeline_template", id);
  } catch (error) {
    return handlePipelineTemplateError(c, error);
  }
});

templates.post("/pipelines", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = CreatePipelineTemplateSchema.safeParse(body);
  if (!parsed.success) {
    return sendValidationError(c, transformZodError(parsed.error));
  }
  try {
    const created = createPipelineTemplate(parsed.data);
    const location = `/templates/pipelines/${encodeURIComponent(created.id)}`;
    c.header("Location", location);
    return sendCreated(c, "pipeline_template", created, location);
  } catch (error) {
    return handlePipelineTemplateError(c, error);
  }
});

templates.post("/pipelines/:id/instantiate", async (c) => {
  const id = c.req.param("id");
  try {
    const body = InstantiatePipelineTemplateSchema.parse(
      await c.req.json().catch(() => null),
    );
    const instantiated = instantiatePipelineTemplate(id, body.variables);
    return sendResource(c, "pipeline_instance", instantiated);
  } catch (error) {
    return handlePipelineTemplateError(c, error);
  }
});

templates.post("/pipelines/:id/prepare", async (c) => {
  try {
    const body = PreparePipelineTemplateSchema.parse(
      await c.req.json().catch(() => null),
    );
    const prepared = await preparePipelineTemplate(c.req.param("id"), body);
    return sendResource(c, "pipeline_template_preparation", prepared);
  } catch (error) {
    return handlePipelineTemplateError(c, error);
  }
});

templates.get("/pipelines/:id/export", (c) => {
  try {
    const id = c.req.param("id");
    const exported = exportPipelineTemplate(id);
    if (!exported) return sendNotFound(c, "pipeline_template", id);
    return sendResource(c, "pipeline_template_export", exported);
  } catch (error) {
    return handlePipelineTemplateError(c, error);
  }
});

templates.post("/pipelines/import", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = CreatePipelineTemplateSchema.safeParse(body);
  if (!parsed.success) {
    return sendValidationError(c, transformZodError(parsed.error));
  }
  try {
    const imported = importPipelineTemplate(parsed.data);
    const location = `/templates/pipelines/${encodeURIComponent(imported.id)}`;
    c.header("Location", location);
    return sendCreated(c, "pipeline_template", imported, location);
  } catch (error) {
    return handlePipelineTemplateError(c, error);
  }
});

// ============================================================================
// Agent Preset Templates (bd-fpdig)
// ============================================================================

templates.get("/agents", (c) => {
  try {
    const category = c.req.query("category");
    const items = listAgentTemplates(category);
    return sendList(c, items, { total: items.length });
  } catch (error) {
    return handleAgentTemplateError(c, error);
  }
});

templates.get("/agents/:id", (c) => {
  try {
    const id = c.req.param("id");
    const template = getAgentTemplate(id);
    return template
      ? sendResource(c, "agent_template", template)
      : sendNotFound(c, "agent_template", id);
  } catch (error) {
    return handleAgentTemplateError(c, error);
  }
});

templates.post("/agents", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = CreateAgentTemplateSchema.safeParse(body);
  if (!parsed.success) {
    return sendValidationError(c, transformZodError(parsed.error));
  }
  try {
    const created = createAgentTemplate(parsed.data);
    const location = `/templates/agents/${encodeURIComponent(created.id)}`;
    c.header("Location", location);
    return sendCreated(c, "agent_template", created, location);
  } catch (error) {
    return handleAgentTemplateError(c, error);
  }
});

templates.post("/agents/:id/instantiate", async (c) => {
  const id = c.req.param("id");
  try {
    const body = InstantiateAgentTemplateSchema.parse(
      await c.req.json().catch(() => null),
    );
    const instance = await instantiateAgentFromTemplate(id, body);
    const location = `/agents/${instance.agentId}`;
    c.header("Location", location);
    return sendCreated(c, "agent", instance, location);
  } catch (err) {
    return handleAgentTemplateError(c, err);
  }
});

// ============================================================================
// Cost Attribution Custom Tags (bd-1hnyy)
// ============================================================================

templates.get("/cost-tags/definitions", (c) => {
  const defs = listTagDefinitions();
  return sendList(c, defs, { total: defs.length });
});

templates.post("/cost-tags/definitions", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = TagDefinitionSchema.safeParse(body);
  if (!parsed.success) {
    return sendValidationError(c, transformZodError(parsed.error));
  }
  const def = upsertTagDefinition(parsed.data);
  return sendCreated(
    c,
    "cost_tag_definition",
    def,
    `/templates/cost-tags/definitions`,
  );
});

templates.post("/cost-tags/assign", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = TagScopeAssignmentSchema.safeParse(body);
  if (!parsed.success) {
    return sendValidationError(c, transformZodError(parsed.error));
  }
  try {
    const tags = assignScopedCostTags(parsed.data);
    return sendResource(c, "scoped_cost_tags", {
      scope: parsed.data.scope,
      targetId: parsed.data.targetId,
      tags,
    });
  } catch (err) {
    return sendError(
      c,
      "INVALID_REQUEST",
      err instanceof Error ? err.message : "Invalid tags",
      400,
    );
  }
});

templates.post("/cost-tags/records", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = RecordTaggedCostSchema.safeParse(body);
  if (!parsed.success) {
    return sendValidationError(c, transformZodError(parsed.error));
  }
  try {
    const record = recordTaggedCost(parsed.data);
    return sendCreated(
      c,
      "tagged_cost_record",
      record,
      `/templates/cost-tags/records`,
    );
  } catch (err) {
    return sendError(
      c,
      "INVALID_REQUEST",
      err instanceof Error ? err.message : "Invalid cost record tags",
      400,
    );
  }
});

templates.post("/cost-tags/retroactive", async (c) => {
  const body = await c.req.json().catch(() => null);
  const schema = z.object({
    recordIds: z.array(z.string().min(1)).min(1),
    tags: z.record(z.string(), z.string()),
  });
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return sendValidationError(c, transformZodError(parsed.error));
  }
  try {
    const updatedCount = applyRetroactiveCostTags(
      parsed.data.recordIds,
      parsed.data.tags,
    );
    return sendResource(c, "retroactive_cost_tags", { updatedCount });
  } catch (err) {
    return sendError(
      c,
      "INVALID_REQUEST",
      err instanceof Error ? err.message : "Invalid retroactive tags",
      400,
    );
  }
});

templates.get("/cost-tags/slice/:tagKey", (c) => {
  const tagKey = c.req.param("tagKey");
  const agg = aggregateCostsByTagKey(tagKey);
  return sendResource(c, "cost_tag_slice", agg);
});

// ============================================================================
// Reservation Negotiation Protocol (bd-2befy)
// ============================================================================

templates.get("/negotiations/policies", (c) => {
  const items = listNegotiationPolicies();
  return sendList(c, items, { total: items.length });
});

templates.post("/negotiations/policies", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = CreateNegotiationPolicySchema.safeParse(body);
  if (!parsed.success) {
    return sendValidationError(c, transformZodError(parsed.error));
  }
  const policy = createNegotiationPolicy(parsed.data);
  return sendCreated(
    c,
    "negotiation_policy",
    policy,
    `/templates/negotiations/policies`,
  );
});

templates.get("/negotiations", (c) => {
  const items = listReservationNegotiations();
  return sendList(c, items, { total: items.length });
});

templates.post("/negotiations", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = InitiateNegotiationSchema.safeParse(body);
  if (!parsed.success) {
    return sendValidationError(c, transformZodError(parsed.error));
  }
  const record = initiateReservationNegotiation(parsed.data);
  return sendCreated(
    c,
    "reservation_negotiation",
    record,
    `/templates/negotiations/${record.id}`,
  );
});

templates.post("/negotiations/:id/respond", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json().catch(() => null);
  const parsed = RespondNegotiationSchema.safeParse(body);
  if (!parsed.success) {
    return sendValidationError(c, transformZodError(parsed.error));
  }
  const updated = respondToReservationNegotiation(id, parsed.data);
  if (!updated) return sendNotFound(c, "reservation_negotiation", id);
  return sendResource(c, "reservation_negotiation", updated);
});

export { templates };
