import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect } from "react";
import { useWebSocket } from "../lib/websocket-context";
import { useUiStore } from "../stores/ui";

export interface AgentContextHealth {
  sessionId: string;
  status: string;
  currentTokens: number | null;
  maxTokens: number;
  percentUsed: number | null;
  usageKnown: boolean;
  tokenEstimate: boolean;
  suggestion?: string;
  checkedAt: string;
}

export interface ContextAutomationPolicy {
  agentId: string;
  subjectId: string;
  enabled: boolean;
  revision: number;
  thresholds: { warning: number; critical: number; emergency: number };
  targetReduction: number;
  cooldownMs: number;
  maxActionsPerHour: number;
  strategy: string;
  updatedAt: string;
}

export interface ContextAutomationSample {
  id: string;
  agentId: string;
  timestamp: string;
  currentTokens: number | null;
  maxTokens: number;
  usagePercent: number | null;
  usageKnown: boolean;
  tokenEstimate: boolean;
  level: string;
  state: string;
}

export interface ContextAutomationAttempt {
  id: string;
  agentId: string;
  subjectId: string;
  action: "prepare" | "compact" | "rotate";
  status:
    | "running"
    | "prepared"
    | "applied"
    | "no_change"
    | "deferred"
    | "failed"
    | "interrupted";
  startedAt: string;
  completedAt: string | null;
  reason: string | null;
  policyRevision: number;
  acknowledgedAt: string | null;
  acknowledgedBy: string | null;
  result?: ContextActionEvidence;
  preparation?: ContextActionEvidence;
}

export interface ContextActionEvidence {
  beforeTokens?: number;
  afterTokens?: number;
  tokenEstimate?: boolean;
  reduction?: number;
  reductionPercent?: number;
  changed?: boolean;
  compacted?: boolean;
  targetMet?: boolean;
  method?: string;
  safetyCheckpointId?: string;
  checkpointId?: string;
  replacementAgentId?: string;
  replacementRetained?: boolean;
  uncertain?: boolean;
  preparationId?: string;
  preparedAt?: string;
}

export interface ContextAutomationStatus {
  agentId: string;
  policy: ContextAutomationPolicy;
  state: string;
  reason: string | null;
  lastSample: ContextAutomationSample | null;
  lastAttempt: ContextAutomationAttempt | null;
  prepared: ContextActionEvidence | null;
  nextEligibleAt: string | null;
  capabilities: {
    prepare: boolean;
    compact: boolean;
    rotate: boolean;
    reason: string | null;
  };
}

export interface ContextAutomationHistory {
  samples: ContextAutomationSample[];
  attempts: ContextAutomationAttempt[];
}

export interface ContextCompactionResult {
  sessionId: string;
  compacted: boolean;
  targetMet: boolean;
  tokenEstimate: boolean;
  method: string;
  safetyCheckpointId?: string;
  beforeTokens: number;
  afterTokens: number;
  reduction: number;
  reductionPercent: number;
  appliedAt: string;
}

export interface ContextRotationResult {
  sessionId: string;
  sourceSessionId: string;
  rotated: true;
  newSessionId: string;
  checkpointId?: string;
  strategy: string;
  rotatedAt: string;
}

const POLL_INTERVAL_MS = 5_000;

function queryPrefix(agentId: string) {
  return ["agents", "context", agentId] as const;
}

function endpoint(agentId: string, suffix: string) {
  return `/api/sessions/${encodeURIComponent(agentId)}/context/${suffix}`;
}

async function request<T>(
  agentId: string,
  suffix: string,
  init?: RequestInit,
): Promise<T> {
  const response = await fetch(endpoint(agentId, suffix), init);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      body.error?.message ??
        body.message ??
        `Context request failed (${response.status})`,
    );
  }
  return (body.data ?? body) as T;
}

function checkAutomationStatus(
  value: ContextAutomationStatus,
): ContextAutomationStatus {
  if (
    !value ||
    typeof value.agentId !== "string" ||
    typeof value.policy?.enabled !== "boolean" ||
    !Number.isSafeInteger(value.policy.revision) ||
    !value.policy.thresholds ||
    typeof value.state !== "string" ||
    !value.capabilities
  ) {
    throw new Error(
      "The gateway returned an invalid context automation status.",
    );
  }
  return value;
}

export function useAgentContext(agentId: string) {
  const queryClient = useQueryClient();
  const mockMode = useUiStore((state) => state.mockMode);
  const { subscribe, status: connection } = useWebSocket();
  const enabled = Boolean(agentId) && !mockMode;
  const health = useQuery({
    queryKey: [...queryPrefix(agentId), "health"],
    enabled,
    retry: false,
    staleTime: 2_000,
    queryFn: async ({ signal }) => {
      const value = await request<AgentContextHealth>(agentId, "health", {
        signal,
      });
      if (!value || typeof value.usageKnown !== "boolean") {
        throw new Error("The gateway returned invalid context usage evidence.");
      }
      return value;
    },
  });
  const automation = useQuery({
    queryKey: [...queryPrefix(agentId), "automation"],
    enabled,
    retry: false,
    staleTime: 2_000,
    queryFn: async ({ signal }) =>
      checkAutomationStatus(
        await request<ContextAutomationStatus>(agentId, "automation", {
          signal,
        }),
      ),
  });
  const history = useQuery({
    queryKey: [...queryPrefix(agentId), "history"],
    enabled,
    retry: false,
    staleTime: 2_000,
    queryFn: async ({ signal }) => {
      const value = await request<ContextAutomationHistory>(
        agentId,
        "automation/history?limit=20",
        { signal },
      );
      if (
        !value ||
        !Array.isArray(value.attempts) ||
        !Array.isArray(value.samples)
      ) {
        throw new Error("The gateway returned invalid context action history.");
      }
      return value;
    },
  });

  const refreshAgent = useCallback(
    async (targetAgentId: string) => {
      await queryClient.invalidateQueries(
        { queryKey: queryPrefix(targetAgentId) },
        { cancelRefetch: false },
      );
    },
    [queryClient],
  );
  const refresh = useCallback(
    () => refreshAgent(agentId),
    [agentId, refreshAgent],
  );

  useEffect(() => {
    if (!enabled) return;
    const timer = setInterval(() => {
      void refresh();
    }, POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [enabled, refresh]);

  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = subscribe(
      `session:health:${agentId}`,
      () => {
        if (timer !== undefined) return;
        timer = setTimeout(() => {
          timer = undefined;
          void refresh();
        }, 150);
      },
      () => {
        // A pre-gap snapshot may already be in flight. Replace it with a fresh
        // request instead of coalescing recovery into the ordinary event refresh.
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
        void queryClient.invalidateQueries({ queryKey: queryPrefix(agentId) });
      },
    );
    return () => {
      unsubscribe();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [agentId, enabled, queryClient, refresh, subscribe]);

  useEffect(() => {
    if (enabled && connection.lastConnectedAt !== null) void refresh();
  }, [connection.lastConnectedAt, enabled, refresh]);

  const updatePolicy = useMutation({
    retry: false,
    mutationFn: async (input: {
      agentId: string;
      enabled: boolean;
      expectedRevision: number;
    }) => {
      if (mockMode)
        throw new Error("Turn off demo mode to change context automation.");
      return checkAutomationStatus(
        await request<ContextAutomationStatus>(input.agentId, "automation", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            enabled: input.enabled,
            expectedRevision: input.expectedRevision,
          }),
        }),
      );
    },
    onSuccess: (value, input) => {
      queryClient.setQueryData(
        [...queryPrefix(input.agentId), "automation"],
        value,
      );
      void refreshAgent(input.agentId);
    },
    onError: (_error, input) => {
      void refreshAgent(input.agentId);
    },
  });

  const compact = useMutation({
    retry: false,
    mutationFn: async (targetAgentId: string) => {
      if (mockMode)
        throw new Error("Turn off demo mode to compact live context.");
      const result = await request<ContextCompactionResult>(
        targetAgentId,
        "compact",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        },
      );
      if (
        typeof result.compacted !== "boolean" ||
        !Number.isFinite(result.beforeTokens) ||
        !Number.isFinite(result.afterTokens)
      ) {
        throw new Error(
          "The gateway did not confirm a context compaction result.",
        );
      }
      return result;
    },
    onSettled: (_result, _error, targetAgentId) => {
      void refreshAgent(targetAgentId);
    },
  });

  const rotate = useMutation({
    retry: false,
    mutationFn: async (targetAgentId: string) => {
      if (mockMode)
        throw new Error("Turn off demo mode to rotate live context.");
      const result = await request<ContextRotationResult>(
        targetAgentId,
        "rotate",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ reason: "manual" }),
        },
      );
      if (
        result.rotated !== true ||
        typeof result.newSessionId !== "string" ||
        !result.newSessionId
      ) {
        throw new Error("The gateway did not confirm a replacement agent.");
      }
      return result;
    },
    onSettled: (_result, _error, targetAgentId) => {
      void refreshAgent(targetAgentId);
    },
  });

  const acknowledge = useMutation({
    retry: false,
    mutationFn: async (input: { agentId: string; attemptId: string }) => {
      if (mockMode)
        throw new Error("Turn off demo mode to acknowledge a context attempt.");
      return request<unknown>(
        input.agentId,
        `automation/attempts/${encodeURIComponent(input.attemptId)}/acknowledge`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ acknowledge: true }),
        },
      );
    },
    onSuccess: async (_result, input) => {
      await refreshAgent(input.agentId);
    },
  });

  return {
    health,
    automation,
    history,
    updatePolicy,
    compact,
    rotate,
    acknowledge,
    refresh,
    mockMode,
  };
}
