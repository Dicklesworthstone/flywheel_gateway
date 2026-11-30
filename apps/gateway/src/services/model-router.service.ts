/**
 * Durable model routing policies and new-session selection (bd-3gwij).
 * Selection happens before execution. Previews never mutate live cooldowns;
 * an execution error never causes prompt replay or session migration.
 */

import { ulid } from "ulid";
import { z } from "zod";
import { sqlite } from "../db";

export const ModelProviderSchema = z.enum(["openai", "anthropic", "google"]);
export const FailoverErrorTypeSchema = z.enum([
  "rate_limit",
  "timeout",
  "5xx",
  "tool_error",
]);

export const PreferredModelSchema = z.object({
  provider: ModelProviderSchema,
  model: z.string().min(1).max(200),
  weight: z.number().min(0).max(100).default(1),
  estimatedCostPer1kTokens: z.number().min(0).optional(),
  estimatedP95LatencyMs: z.number().min(0).optional(),
});

export const RoutingPolicyMatchSchema = z.object({
  workspaceId: z.string().min(1).optional(),
  agentTags: z.record(z.string(), z.string()).optional(),
  taskType: z.string().min(1).optional(),
  minContextHeadroom: z.number().min(0).max(100).optional(),
  bypassAgentIds: z.array(z.string()).optional(),
});

export const RoutingPolicyRouteSchema = z.object({
  preferred: z.array(PreferredModelSchema).min(1).max(25),
  maxCostPer1kTokens: z.number().min(0).optional(),
  maxP95LatencyMs: z.number().min(0).optional(),
});

export const RoutingPolicyFailoverSchema = z.object({
  maxAttempts: z.number().int().min(1).max(10).default(2),
  onErrors: z
    .array(FailoverErrorTypeSchema)
    .min(1)
    .default(["rate_limit", "timeout", "5xx"]),
  cooldownMinutes: z.number().min(0.1).max(1440).default(5),
});

export const CreateRoutingPolicySchema = z.object({
  name: z.string().min(1).max(120),
  priority: z.number().int().min(0).max(10_000).default(100),
  enabled: z.boolean().default(true),
  match: RoutingPolicyMatchSchema.optional().transform((value) => value ?? {}),
  route: RoutingPolicyRouteSchema,
  failover: RoutingPolicyFailoverSchema.optional().transform((value) =>
    RoutingPolicyFailoverSchema.parse(value ?? {}),
  ),
});

export const UpdateRoutingPolicySchema = z
  .object({
    name: z.string().min(1).max(120).optional(),
    priority: z.number().int().min(0).max(10_000).optional(),
    enabled: z.boolean().optional(),
    match: RoutingPolicyMatchSchema.optional(),
    route: RoutingPolicyRouteSchema.optional(),
    failover: RoutingPolicyFailoverSchema.optional(),
  })
  .strict();

const StoredPolicySchema = CreateRoutingPolicySchema.extend({
  id: z.string().min(1),
  version: z.number().int().min(1),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const RoutingRequestSchema = z.object({
  agentId: z.string().min(1).optional(),
  workspaceId: z.string().min(1).optional(),
  agentTags: z.record(z.string(), z.string()).optional(),
  taskType: z.string().min(1).optional(),
  contextHeadroomPercent: z.number().min(0).max(100).optional(),
  defaultProvider: ModelProviderSchema.optional(),
  defaultModel: z.string().min(1).max(200).optional(),
});

export const PreviewRoutingRequestSchema = RoutingRequestSchema.extend({
  simulatedErrors: z
    .array(
      z.object({
        provider: ModelProviderSchema,
        model: z.string().min(1),
        errorType: FailoverErrorTypeSchema,
      }),
    )
    .max(25)
    .optional(),
}).strict();

const RoutingPinsSchema = z.object({
  provider: ModelProviderSchema.optional(),
  model: z.string().min(1).max(200).optional(),
  driver: z.string().min(1).optional(),
});

const ProductionRoutingRequestSchema = RoutingRequestSchema.extend({
  agentId: z.string().min(1),
  workspaceId: z.string().min(1),
  defaultProvider: ModelProviderSchema,
  defaultModel: z.string().min(1).max(200),
  pins: RoutingPinsSchema.optional(),
}).strict();

export type ModelProvider = z.infer<typeof ModelProviderSchema>;
export type FailoverErrorType = z.infer<typeof FailoverErrorTypeSchema>;
export type PreferredModel = z.infer<typeof PreferredModelSchema>;
export type CreateRoutingPolicyInput = z.input<typeof CreateRoutingPolicySchema>;
export type RoutingPolicy = z.infer<typeof StoredPolicySchema>;
export type RoutingRequestInput = z.input<typeof PreviewRoutingRequestSchema>;
export type ProductionRoutingRequest = z.input<typeof ProductionRoutingRequestSchema>;

export interface PolicyLintWarning {
  code: string;
  severity: "warning" | "error";
  message: string;
}

export interface RoutingDecisionStep {
  candidate: string;
  outcome:
    | "selected"
    | "skipped_cooldown"
    | "skipped_constraint"
    | "skipped_pin"
    | "skipped_unavailable"
    | "failed_over";
  reason: string;
}

export interface RoutingDecision {
  id: string;
  agentId?: string;
  workspaceId?: string;
  policyId: string | null;
  policyName: string | null;
  policyVersion: number | null;
  /** Recommendation; null means no candidate was selected. */
  provider: ModelProvider | null;
  model: string | null;
  failoverCount: number;
  steps: RoutingDecisionStep[];
  createdAt: string;
  updatedAt: string;
  purpose: "preview" | "execution";
  status:
    | "preview"
    | "selected"
    | "admitted"
    | "spawned"
    | "failed"
    | "no_eligible_model";
  request: z.infer<typeof RoutingRequestSchema>;
  pins?: z.infer<typeof RoutingPinsSchema>;
  /** Actual cost-approved configuration, separate from the recommendation. */
  effective?: { provider: ModelProvider; model: string; driver: string };
  error?: string;
  agentRetained?: boolean;
}

export type SelectedRoutingDecision = RoutingDecision & {
  provider: ModelProvider;
  model: string;
};

export class RoutingSelectionError extends Error {
  readonly code = "MODEL_ROUTING_UNAVAILABLE";

  constructor(readonly decision: RoutingDecision) {
    super(decision.error ?? "No eligible model satisfies the routing policy");
    this.name = "RoutingSelectionError";
  }
}

export type RoutingCandidateEligibility = (
  candidate: Pick<PreferredModel, "provider" | "model">,
) => Promise<{ available: boolean; reason?: string }>;

export interface WhatIfSimulationResult {
  totalRequests: number;
  matchedRequests: number;
  unroutableRequests: number;
  estimatedAvgCostPer1kTokens: number;
  estimatedAvgLatencyMs: number;
  modelDistribution: Record<string, number>;
}

let tablesInitialized = false;

function ensureRoutingTables(): void {
  if (tablesInitialized) return;
  // Initialization and writes fail closed. A missing database must not silently
  // replace an operator's routing policies with process-local defaults.
  sqlite.exec(
    "CREATE TABLE IF NOT EXISTS model_routing_policies (" +
      "id TEXT PRIMARY KEY, name TEXT NOT NULL, priority INTEGER NOT NULL, " +
      "enabled INTEGER NOT NULL, version INTEGER NOT NULL DEFAULT 1, " +
      "policy_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS model_routing_decisions (" +
      "id TEXT PRIMARY KEY, agent_id TEXT, policy_id TEXT, provider TEXT NOT NULL, " +
      "model TEXT NOT NULL, decision_trace TEXT NOT NULL, created_at TEXT NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS model_routing_policy_versions (" +
      "policy_id TEXT NOT NULL, version INTEGER NOT NULL, policy_json TEXT NOT NULL, " +
      "PRIMARY KEY (policy_id, version));" +
      "CREATE TABLE IF NOT EXISTS model_routing_cooldowns (" +
      "provider TEXT NOT NULL, model TEXT NOT NULL, until_ms INTEGER NOT NULL, " +
      "PRIMARY KEY (provider, model));" +
      "CREATE INDEX IF NOT EXISTS model_routing_decisions_agent " +
      "ON model_routing_decisions (agent_id, created_at);",
  );
  // Earlier versions were never persisted; preserve the latest known version
  // without inventing history for policies created by older gateways.
  sqlite.exec(
    "INSERT OR IGNORE INTO model_routing_policy_versions " +
      "(policy_id, version, policy_json) " +
      "SELECT id, version, policy_json FROM model_routing_policies;",
  );
  tablesInitialized = true;
}

function modelKey(provider: ModelProvider, model: string): string {
  return provider + ":" + model;
}

function readPolicy(json: string): RoutingPolicy {
  return StoredPolicySchema.parse(JSON.parse(json));
}

function constraintFailure(
  candidate: PreferredModel,
  route: RoutingPolicy["route"],
): string | undefined {
  if (candidate.weight === 0) return "Candidate has zero routing weight";
  if (route.maxCostPer1kTokens !== undefined) {
    if (candidate.estimatedCostPer1kTokens === undefined)
      return "Cost is unknown for a policy with a cost limit";
    if (candidate.estimatedCostPer1kTokens > route.maxCostPer1kTokens)
      return "Estimated cost exceeds the policy limit";
  }
  if (route.maxP95LatencyMs !== undefined) {
    if (candidate.estimatedP95LatencyMs === undefined)
      return "Latency is unknown for a policy with a latency limit";
    if (candidate.estimatedP95LatencyMs > route.maxP95LatencyMs)
      return "Estimated latency exceeds the policy limit";
  }
  return undefined;
}

export function lintRoutingPolicy(input: CreateRoutingPolicyInput): {
  valid: boolean;
  warnings: PolicyLintWarning[];
} {
  const parsed = CreateRoutingPolicySchema.safeParse(input);
  if (!parsed.success) {
    return {
      valid: false,
      warnings: parsed.error.issues.map((issue) => ({
        code: "SCHEMA_INVALID",
        severity: "error",
        message: issue.path.join(".") + ": " + issue.message,
      })),
    };
  }
  const policy = parsed.data;
  const warnings: PolicyLintWarning[] = [];
  const seen = new Set<string>();
  for (const preferred of policy.route.preferred) {
    const key = modelKey(preferred.provider, preferred.model);
    if (seen.has(key)) {
      warnings.push({
        code: "DUPLICATE_MODEL",
        severity: "warning",
        message: "Duplicate preferred model entry: " + key,
      });
    }
    seen.add(key);
  }
  if (!policy.route.preferred.some((candidate) => !constraintFailure(candidate, policy.route))) {
    warnings.push({
      code: "IMPOSSIBLE_CONSTRAINTS",
      severity: "error",
      message:
        "No preferred model has a positive weight and known values within all configured constraints",
    });
  }
  if (policy.route.preferred.length === 1 && policy.failover.maxAttempts > 1) {
    warnings.push({
      code: "SINGLE_MODEL_FAILOVER",
      severity: "warning",
      message: "Failover maxAttempts > 1 configured with only one preferred model",
    });
  }
  return { valid: !warnings.some((warning) => warning.severity === "error"), warnings };
}

function persistPolicy(policy: RoutingPolicy): void {
  sqlite.query(
    "INSERT INTO model_routing_policies " +
      "(id, name, priority, enabled, version, policy_json, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET name = excluded.name, priority = excluded.priority, " +
      "enabled = excluded.enabled, version = excluded.version, " +
      "policy_json = excluded.policy_json, updated_at = excluded.updated_at",
  ).run(
    policy.id, policy.name, policy.priority, policy.enabled ? 1 : 0,
    policy.version, JSON.stringify(policy), policy.createdAt, policy.updatedAt,
  );
  sqlite.query(
    "INSERT INTO model_routing_policy_versions (policy_id, version, policy_json) VALUES (?, ?, ?)",
  ).run(policy.id, policy.version, JSON.stringify(policy));
}

export function createRoutingPolicy(input: CreateRoutingPolicyInput): RoutingPolicy {
  ensureRoutingTables();
  const parsed = CreateRoutingPolicySchema.parse(input);
  const now = new Date().toISOString();
  const policy: RoutingPolicy = {
    ...parsed, id: "mrp_" + ulid(), version: 1, createdAt: now, updatedAt: now,
  };
  sqlite.transaction(() => persistPolicy(policy)).immediate();
  return policy;
}

export function getRoutingPolicy(id: string): RoutingPolicy | undefined {
  ensureRoutingTables();
  const row = sqlite.query(
    "SELECT policy_json FROM model_routing_policies WHERE id = ?",
  ).get(id) as { policy_json: string } | null;
  return row ? readPolicy(row.policy_json) : undefined;
}

export function listRoutingPolicies(): RoutingPolicy[] {
  ensureRoutingTables();
  const rows = sqlite.query(
    "SELECT policy_json FROM model_routing_policies ORDER BY priority ASC, id ASC",
  ).all() as Array<{ policy_json: string }>;
  return rows.map((row) => readPolicy(row.policy_json));
}

export function listRoutingPolicyVersions(id: string): RoutingPolicy[] {
  ensureRoutingTables();
  const rows = sqlite.query(
    "SELECT policy_json FROM model_routing_policy_versions WHERE policy_id = ? ORDER BY version ASC",
  ).all(id) as Array<{ policy_json: string }>;
  return rows.map((row) => readPolicy(row.policy_json));
}

export function updateRoutingPolicy(
  id: string,
  input: Partial<CreateRoutingPolicyInput>,
): RoutingPolicy | undefined {
  ensureRoutingTables();
  const update = UpdateRoutingPolicySchema.parse(input);
  return sqlite.transaction(() => {
    const existing = getRoutingPolicy(id);
    if (!existing) return undefined;
    const parsed = CreateRoutingPolicySchema.parse({
      name: update.name ?? existing.name,
      priority: update.priority ?? existing.priority,
      enabled: update.enabled ?? existing.enabled,
      match: update.match ?? existing.match,
      route: update.route ?? existing.route,
      failover: update.failover ?? existing.failover,
    });
    const policy: RoutingPolicy = {
      ...existing, ...parsed, version: existing.version + 1,
      updatedAt: new Date().toISOString(),
    };
    persistPolicy(policy);
    return policy;
  }).immediate();
}

export function disableRoutingPolicy(id: string): RoutingPolicy | undefined {
  return updateRoutingPolicy(id, { enabled: false });
}

export function revertRoutingPolicy(
  id: string,
  targetVersion: number,
): RoutingPolicy | undefined {
  const target = listRoutingPolicyVersions(id).find((policy) => policy.version === targetVersion);
  if (!target) return undefined;
  return updateRoutingPolicy(id, {
    name: target.name, priority: target.priority, enabled: target.enabled,
    match: target.match, route: target.route, failover: target.failover,
  });
}

export function recordModelCooldown(
  provider: ModelProvider,
  model: string,
  cooldownMinutes: number,
  nowMs: number = Date.now(),
): void {
  ensureRoutingTables();
  if (!Number.isFinite(cooldownMinutes) || cooldownMinutes <= 0 || !Number.isFinite(nowMs))
    throw new Error("Cooldown duration and timestamp must be finite and the duration positive");
  sqlite.query(
    "INSERT INTO model_routing_cooldowns (provider, model, until_ms) VALUES (?, ?, ?) " +
      "ON CONFLICT(provider, model) DO UPDATE SET until_ms = MAX(until_ms, excluded.until_ms)",
  ).run(provider, model, nowMs + cooldownMinutes * 60_000);
}

export function isModelInCooldown(
  provider: ModelProvider,
  model: string,
  nowMs: number = Date.now(),
): boolean {
  ensureRoutingTables();
  const row = sqlite.query(
    "SELECT until_ms FROM model_routing_cooldowns WHERE provider = ? AND model = ?",
  ).get(provider, model) as { until_ms: number } | null;
  return row !== null && row.until_ms > nowMs;
}

function doesPolicyMatch(policy: RoutingPolicy, request: RoutingRequestInput): boolean {
  if (!policy.enabled) return false;
  if (request.agentId && policy.match.bypassAgentIds?.includes(request.agentId)) return false;
  if (policy.match.workspaceId && policy.match.workspaceId !== request.workspaceId) return false;
  if (policy.match.taskType && policy.match.taskType !== request.taskType) return false;
  if (
    policy.match.minContextHeadroom !== undefined &&
    (request.contextHeadroomPercent === undefined ||
      request.contextHeadroomPercent < policy.match.minContextHeadroom)
  ) return false;
  return Object.entries(policy.match.agentTags ?? {}).every(
    ([key, value]) => request.agentTags?.[key] === value,
  );
}

function persistDecision(decision: RoutingDecision): void {
  sqlite.query(
    "INSERT INTO model_routing_decisions " +
      "(id, agent_id, policy_id, provider, model, decision_trace, created_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET decision_trace = excluded.decision_trace",
  ).run(
    decision.id, decision.agentId ?? null, decision.policyId,
    decision.provider ?? "", decision.model ?? "", JSON.stringify(decision), decision.createdAt,
  );
}

/** Explain a choice without modifying live provider health or executing work. */
export async function evaluateModelRouting(
  request: RoutingRequestInput,
  nowMs: number = Date.now(),
): Promise<SelectedRoutingDecision> {
  return evaluateRouting(PreviewRoutingRequestSchema.parse(request), "preview", nowMs);
}

/** Availability checks may inspect backends, but must not spawn or send prompts. */
export async function selectModelForNewAgent(
  request: ProductionRoutingRequest,
  checkAvailability: RoutingCandidateEligibility,
  nowMs: number = Date.now(),
): Promise<SelectedRoutingDecision> {
  const parsed = ProductionRoutingRequestSchema.parse(request);
  return evaluateRouting(parsed, "execution", nowMs, checkAvailability, parsed.pins);
}

async function evaluateRouting(
  request: RoutingRequestInput,
  purpose: RoutingDecision["purpose"],
  nowMs: number,
  checkAvailability?: RoutingCandidateEligibility,
  pins?: z.infer<typeof RoutingPinsSchema>,
): Promise<SelectedRoutingDecision> {
  ensureRoutingTables();
  const policy = listRoutingPolicies().find((candidate) => doesPolicyMatch(candidate, request));
  const defaults: PreferredModel = {
    provider: request.defaultProvider ?? "anthropic",
    model: request.defaultModel ?? "claude-sonnet-4-20250514",
    weight: 1,
  };
  const steps: RoutingDecisionStep[] = [];
  let selected: PreferredModel | undefined;
  let failoverCount = 0;
  for (const candidate of policy?.route.preferred ?? [defaults]) {
    const key = modelKey(candidate.provider, candidate.model);
    if (
      (pins?.provider !== undefined && pins.provider !== candidate.provider) ||
      (pins?.model !== undefined && pins.model !== candidate.model)
    ) {
      steps.push({
        candidate: key, outcome: "skipped_pin",
        reason: "Candidate conflicts with an explicitly requested provider or model",
      });
      continue;
    }
    if (isModelInCooldown(candidate.provider, candidate.model, nowMs)) {
      steps.push({ candidate: key, outcome: "skipped_cooldown", reason: "Model is in cooldown" });
      continue;
    }
    const constraint = policy && constraintFailure(candidate, policy.route);
    if (constraint) {
      steps.push({ candidate: key, outcome: "skipped_constraint", reason: constraint });
      continue;
    }
    const simulated = purpose === "preview" && request.simulatedErrors?.find(
      (error) => error.provider === candidate.provider && error.model === candidate.model,
    );
    if (simulated) {
      steps.push({
        candidate: key, outcome: "failed_over",
        reason: "Simulated " + simulated.errorType + "; live cooldowns are unchanged",
      });
      failoverCount++;
      if (!policy?.failover.onErrors.includes(simulated.errorType) ||
        failoverCount >= policy.failover.maxAttempts) break;
      continue;
    }
    if (checkAvailability) {
      let availability: Awaited<ReturnType<RoutingCandidateEligibility>>;
      try {
        availability = await checkAvailability({
          provider: candidate.provider, model: candidate.model,
        });
      } catch (error) {
        availability = {
          available: false,
          reason: "Backend availability could not be verified: " +
            (error instanceof Error ? error.message : String(error)),
        };
      }
      if (!availability.available) {
        steps.push({
          candidate: key, outcome: "skipped_unavailable",
          reason: availability.reason ?? "No compatible healthy backend is available",
        });
        continue;
      }
    }
    selected = candidate;
    steps.push({
      candidate: key, outcome: "selected",
      reason: policy
        ? "Selected via policy '" + policy.name + "' (version " + policy.version + ")"
        : "No matching policy; using the requested default model",
    });
    break;
  }
  const timestamp = new Date(nowMs).toISOString();
  const decision: RoutingDecision = {
    id: "mrd_" + ulid(),
    ...(request.agentId !== undefined && { agentId: request.agentId }),
    ...(request.workspaceId !== undefined && { workspaceId: request.workspaceId }),
    policyId: policy?.id ?? null,
    policyName: policy?.name ?? null,
    policyVersion: policy?.version ?? null,
    provider: selected?.provider ?? null,
    model: selected?.model ?? null,
    failoverCount, steps, createdAt: timestamp, updatedAt: timestamp, purpose,
    status: selected ? purpose === "preview" ? "preview" : "selected" : "no_eligible_model",
    request: RoutingRequestSchema.parse(request),
    ...(pins && { pins }),
    ...(!selected && {
      error: policy
        ? "No eligible model satisfies routing policy '" + policy.name + "' and the requested pins"
        : "The requested default model has no compatible available backend",
    }),
  };
  persistDecision(decision);
  if (!selected) throw new RoutingSelectionError(decision);
  return { ...decision, provider: selected.provider, model: selected.model };
}

function validateEffectiveSelection(
  decision: RoutingDecision,
  effective: NonNullable<RoutingDecision["effective"]>,
): void {
  // Availability and cost admission can yield while policies are changed.
  // Recheck the authoritative winner inside the same transaction that admits
  // the session, including newly matching policies after a no-policy choice.
  const currentPolicy = listRoutingPolicies().find(
    (policy) => doesPolicyMatch(policy, decision.request),
  );
  if (
    (currentPolicy?.id ?? null) !== decision.policyId ||
    (currentPolicy?.version ?? null) !== decision.policyVersion
  ) throw new Error("Routing policy changed during admission; retry new-session creation");
  const pins = decision.pins;
  if (
    (pins?.provider !== undefined && pins.provider !== effective.provider) ||
    (pins?.model !== undefined && pins.model !== effective.model) ||
    (pins?.driver !== undefined && pins.driver !== effective.driver)
  ) throw new Error("Cost-approved selection conflicts with an explicit routing pin");
  if (isModelInCooldown(effective.provider, effective.model))
    throw new Error("Cost-approved model is in cooldown");
  if (decision.policyId === null) return;
  const policy = listRoutingPolicyVersions(decision.policyId).find(
    (version) => version.version === decision.policyVersion,
  );
  if (!policy) throw new Error("The selected routing policy version is unavailable");
  const candidate = policy.route.preferred.find(
    (preferred) => preferred.provider === effective.provider && preferred.model === effective.model,
  );
  if (!candidate || constraintFailure(candidate, policy.route))
    throw new Error("Cost-approved model does not satisfy the selected routing policy");
}

export function recordRoutingOutcome(
  decisionId: string,
  outcome: {
    status: "admitted" | "spawned" | "failed";
    effective?: NonNullable<RoutingDecision["effective"]>;
    error?: string;
    agentRetained?: boolean;
  },
): RoutingDecision {
  ensureRoutingTables();
  return sqlite.transaction(() => {
    const row = sqlite.query(
      "SELECT decision_trace FROM model_routing_decisions WHERE id = ?",
    ).get(decisionId) as { decision_trace: string } | null;
    if (!row) throw new Error("Routing decision does not exist: " + decisionId);
    const decision = JSON.parse(row.decision_trace) as RoutingDecision;
    if (decision.purpose !== "execution" || !["selected", "admitted"].includes(decision.status))
      throw new Error("Routing decision is already terminal or only a preview");
    if (outcome.status === "admitted") {
      if (decision.status !== "selected" || !outcome.effective)
        throw new Error("Admission requires a selected decision and effective configuration");
      validateEffectiveSelection(decision, outcome.effective);
    }
    if (outcome.status === "spawned" && decision.status !== "admitted")
      throw new Error("Routing admission must be durable before spawning");
    if (decision.status === "admitted" && outcome.effective &&
      JSON.stringify(decision.effective) !== JSON.stringify(outcome.effective))
      throw new Error("An admitted routing configuration cannot change");
    const updated: RoutingDecision = {
      ...decision, ...outcome, updatedAt: new Date().toISOString(),
    };
    persistDecision(updated);
    return updated;
  }).immediate();
}

export function listRoutingDecisions(filter?: {
  agentId?: string;
  policyId?: string;
  purpose?: RoutingDecision["purpose"];
  limit?: number;
}): RoutingDecision[] {
  ensureRoutingTables();
  const requestedLimit = filter?.limit ?? 50;
  const limit = Number.isFinite(requestedLimit)
    ? Math.min(1000, Math.max(1, Math.floor(requestedLimit)))
    : 50;
  const rows = sqlite.query(
    "SELECT decision_trace FROM model_routing_decisions " +
      "WHERE (? IS NULL OR agent_id = ?) AND (? IS NULL OR policy_id = ?) " +
      "AND (? IS NULL OR json_extract(decision_trace, '$.purpose') = ?) " +
      "ORDER BY created_at DESC, id DESC LIMIT ?",
  ).all(
    filter?.agentId ?? null, filter?.agentId ?? null,
    filter?.policyId ?? null, filter?.policyId ?? null,
    filter?.purpose ?? null, filter?.purpose ?? null, limit,
  ) as Array<{ decision_trace: string }>;
  return rows.map((row) => JSON.parse(row.decision_trace) as RoutingDecision);
}

/** Static estimates for a candidate policy; no execution or cooldown changes. */
export function simulateRoutingPolicyWhatIf(
  policyInput: CreateRoutingPolicyInput,
  samples: RoutingRequestInput[],
): WhatIfSimulationResult {
  const parsed = CreateRoutingPolicySchema.parse(policyInput);
  const policy: RoutingPolicy = {
    ...parsed, id: "simulation", version: 1,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  let matchedRequests = 0;
  let unroutableRequests = 0;
  let totalCost = 0;
  let totalLatency = 0;
  const modelDistribution: Record<string, number> = {};
  for (const sample of samples) {
    if (!doesPolicyMatch(policy, sample)) continue;
    matchedRequests++;
    const preferred = policy.route.preferred.find(
      (candidate) => !constraintFailure(candidate, policy.route),
    );
    if (!preferred) {
      unroutableRequests++;
      continue;
    }
    const key = modelKey(preferred.provider, preferred.model);
    modelDistribution[key] = (modelDistribution[key] ?? 0) + 1;
    totalCost += preferred.estimatedCostPer1kTokens ?? 0.003;
    totalLatency += preferred.estimatedP95LatencyMs ?? 500;
  }
  const routedRequests = matchedRequests - unroutableRequests;
  return {
    totalRequests: samples.length, matchedRequests, unroutableRequests,
    estimatedAvgCostPer1kTokens: routedRequests > 0
      ? Number((totalCost / routedRequests).toFixed(5)) : 0,
    estimatedAvgLatencyMs: routedRequests > 0 ? Math.round(totalLatency / routedRequests) : 0,
    modelDistribution,
  };
}

export function clearModelRouterForTesting(): void {
  if (process.env["NODE_ENV"] !== "test" && process.env["BUN_TEST"] !== "1")
    throw new Error("Model routing can only be cleared by tests");
  ensureRoutingTables();
  sqlite.transaction(() => {
    sqlite.query("DELETE FROM model_routing_policy_versions WHERE policy_id LIKE 'mrp_%'").run();
    sqlite.query("DELETE FROM model_routing_policies WHERE id LIKE 'mrp_%'").run();
    sqlite.query("DELETE FROM model_routing_decisions WHERE id LIKE 'mrd_%'").run();
    sqlite.query(
      "DELETE FROM model_routing_cooldowns WHERE provider IN ('anthropic', 'openai', 'google')",
    ).run();
  }).immediate();
}
