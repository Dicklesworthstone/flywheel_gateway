/** Connect driver usage to durable accounting and enforce limits before execution. */
import type {
  AgentConfig,
  ModelProvider,
  UsageEvent,
} from "@flywheel/agent-drivers";
import { sqlite } from "../db/connection";
import type { ProviderId } from "../models/cost";
import {
  checkBudgetThresholds,
  getApplicableBudgets,
  shouldBlockOperation,
  shouldThrottleOperation,
} from "./budget.service";
import { evaluateWorkspaceCostCap, getCostCapPolicy } from "./cost-cap.service";
import { getRateCard, recordCost } from "./cost-tracker.service";
import { kvDelete, kvGet, kvGetAll, kvSet } from "./kv-persistence.service";

const PENDING_USAGE_NAMESPACE = "agent_usage_pending";
const REQUIRED = { required: true } as const;

const costProviders: Record<ModelProvider, ProviderId> = {
  claude: "anthropic",
  codex: "openai",
  gemini: "google",
};

interface PendingUsage {
  workspaceId: string;
  event: Omit<UsageEvent, "timestamp"> & { timestamp: string };
}

// A failed disk write must block subsequent work too. Keep its receipt until
// persistence succeeds; never turn an accounting outage into free execution.
const unpersistedUsage = new Map<string, PendingUsage>();
const processingUsage = new Map<string, Promise<void>>();

export class CostControlError extends Error {
  constructor(
    public readonly code:
      | "COST_ACCOUNTING_UNAVAILABLE"
      | "COST_RATE_CARD_MISSING"
      | "QUOTA_EXCEEDED"
      | "RATE_LIMITED",
    message: string,
  ) {
    super(message);
    this.name = "CostControlError";
  }
}

function persistReceipt(receipt: PendingUsage): void {
  const eventId = receipt.event.eventId;
  const existing = kvGet<PendingUsage>(
    PENDING_USAGE_NAMESPACE,
    eventId,
    REQUIRED,
  );
  if (existing && JSON.stringify(existing) !== JSON.stringify(receipt)) {
    throw new Error(
      `Usage event ${eventId} was replayed with different contents`,
    );
  }
  kvSet(PENDING_USAGE_NAMESPACE, eventId, receipt, REQUIRED);
  unpersistedUsage.delete(eventId);
}

async function settleReceipt(receipt: PendingUsage): Promise<void> {
  const event = receipt.event;
  const existing = processingUsage.get(event.eventId);
  if (existing) return existing;

  const work = (async () => {
    await recordCost({
      eventId: event.eventId,
      timestamp: new Date(event.timestamp),
      agentId: event.agentId,
      sessionId: event.agentId,
      projectId: receipt.workspaceId,
      provider: costProviders[event.provider],
      model: event.model,
      promptTokens: event.usage.promptTokens,
      completionTokens: event.usage.completionTokens,
      cachedTokens: event.usage.cachedTokens ?? 0,
      cacheCreationTokens: event.usage.cacheCreationTokens ?? 0,
      cacheCreation1hTokens: event.usage.cacheCreation1hTokens ?? 0,
      success: event.success,
    });

    // The same persisted records drive dashboards, forecasts, budgets and
    // workspace caps. No separately incremented live-spend counter can drift.
    for (const budget of await getApplicableBudgets({
      projectId: receipt.workspaceId,
    })) {
      await checkBudgetThresholds(budget.id);
    }
    kvDelete(PENDING_USAGE_NAMESPACE, event.eventId, REQUIRED);
  })();
  processingUsage.set(event.eventId, work);
  try {
    await work;
  } finally {
    if (processingUsage.get(event.eventId) === work)
      processingUsage.delete(event.eventId);
  }
}

/** Journal synchronously before any pricing/notification work can yield. */
export async function recordAgentUsage(
  event: UsageEvent,
  config: AgentConfig,
): Promise<void> {
  if (event.agentId !== config.id)
    throw new Error("Usage event belongs to a different agent");
  const receipt: PendingUsage = {
    workspaceId: config.workspaceId ?? config.workingDirectory,
    event: {
      ...structuredClone(event),
      timestamp: event.timestamp.toISOString(),
    },
  };
  unpersistedUsage.set(event.eventId, receipt);
  persistReceipt(receipt);
  await settleReceipt(receipt);
}

/** Recover after restarts or rate-card changes without charging a source twice. */
export async function reconcileAgentUsage(workspaceId?: string): Promise<void> {
  try {
    for (const receipt of unpersistedUsage.values()) {
      if (workspaceId === undefined || receipt.workspaceId === workspaceId)
        persistReceipt(receipt);
    }
    let firstError: unknown;
    for (const { value: receipt } of kvGetAll<PendingUsage>(
      PENDING_USAGE_NAMESPACE,
      REQUIRED,
    )) {
      if (workspaceId !== undefined && receipt.workspaceId !== workspaceId)
        continue;
      try {
        await settleReceipt(receipt);
      } catch (error) {
        firstError ??= error;
      }
    }
    if (firstError) throw firstError;
  } catch (error) {
    throw new CostControlError(
      "COST_ACCOUNTING_UNAVAILABLE",
      `Cannot authorize more work until recorded usage is accounted for: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function reserveThrottles(
  limits: Array<{ key: string; delayMs: number }>,
  nowMs: number,
): void {
  // Initialize/read the KV table before beginning the synchronous transaction.
  kvGet<number>("agent_cost_throttle", limits[0]!.key, REQUIRED);
  sqlite.transaction(() => {
    for (const { key } of limits) {
      const nextAllowedAt =
        kvGet<number>("agent_cost_throttle", key, REQUIRED) ?? 0;
      if (nowMs < nextAllowedAt) {
        throw new CostControlError(
          "RATE_LIMITED",
          `Cost controls throttle this workspace; retry in ${Math.ceil((nextAllowedAt - nowMs) / 1000)} seconds`,
        );
      }
    }
    for (const { key, delayMs } of limits)
      kvSet("agent_cost_throttle", key, nowMs + delayMs, REQUIRED);
  })();
}

/**
 * Read-only routing eligibility. This does not reconcile usage, reserve a
 * throttle slot, or authorize execution; authorizeAgentCost rechecks admission.
 */
export async function requiresAgentUsageAccounting(
  workspaceId: string,
): Promise<boolean> {
  const budgets = await getApplicableBudgets({ projectId: workspaceId });
  return budgets.length > 0 || getCostCapPolicy(workspaceId) !== undefined;
}

/**
 * Gate the service layer, so REST, jobs and pipelines share the same limits.
 * Existing sessions cannot silently switch provider/model; require a new
 * session when a downgrade policy changes their effective configuration.
 */
export async function authorizeAgentCost(
  config: AgentConfig,
  operation: "spawn" | "send",
): Promise<{
  provider: ModelProvider;
  model: string;
  requiresUsageAccounting: boolean;
}> {
  const workspaceId = config.workspaceId ?? config.workingDirectory;
  const applicableBudgets = await getApplicableBudgets({
    projectId: workspaceId,
  });
  // A global budget must include pending usage from every contributing workspace.
  await reconcileAgentUsage(
    applicableBudgets.some((budget) => budget.projectId === null)
      ? undefined
      : workspaceId,
  );

  const blocked = await shouldBlockOperation({ projectId: workspaceId });
  if (blocked.blocked)
    throw new CostControlError(
      "QUOTA_EXCEEDED",
      blocked.reason ?? "Budget exceeded",
    );

  const cap = await evaluateWorkspaceCostCap({ workspaceId });
  if (!cap.allowed) {
    throw new CostControlError(
      "QUOTA_EXCEEDED",
      `${cap.reason}. Execution is deferred until the period resets or a budget override is granted.`,
    );
  }

  let provider = config.provider;
  let model = config.model;
  if (cap.action === "downgrade" && cap.downgradedTo) {
    const targetProviders: Record<string, ModelProvider> = {
      anthropic: "claude",
      openai: "codex",
      google: "gemini",
    };
    const targetProvider = targetProviders[cap.downgradedTo.provider];
    if (!targetProvider) {
      throw new CostControlError(
        "QUOTA_EXCEEDED",
        `Cost policy selected unsupported provider ${cap.downgradedTo.provider}`,
      );
    }
    provider = targetProvider;
    model = cap.downgradedTo.model;
    if (
      operation === "send" &&
      (config.provider !== provider || config.model !== model)
    ) {
      throw new CostControlError(
        "QUOTA_EXCEEDED",
        `${cap.reason}. Start a new ${provider}/${model} session to continue under the cost policy.`,
      );
    }
  }

  // With configured controls, unknown pricing cannot bypass admission. Without
  // a policy, any newly observed unknown usage remains journaled and blocks the
  // next operation until the operator supplies its model's rate card.
  const requiresUsageAccounting =
    applicableBudgets.length > 0 || getCostCapPolicy(workspaceId) !== undefined;
  if (
    requiresUsageAccounting &&
    !(await getRateCard(model, costProviders[provider]))
  ) {
    throw new CostControlError(
      "COST_RATE_CARD_MISSING",
      `Configure a rate card for ${costProviders[provider]}/${model} before running work with cost controls`,
    );
  }

  const throttled = await shouldThrottleOperation({ projectId: workspaceId });
  // Reserve every matching limit together. A stricter project limit must not
  // suppress the shared global cooldown or consume it on a rejected request.
  const limits = (throttled.limits ?? []).map(({ budgetId, delayMs }) => ({
    key: `budget:${budgetId}`,
    delayMs,
  }));
  if (operation === "spawn" && cap.action === "throttle")
    limits.push({ key: `workspace:${workspaceId}:spawn`, delayMs: 1000 });
  if (limits.length > 0) reserveThrottles(limits, Date.now());
  return { provider, model, requiresUsageAccounting };
}
