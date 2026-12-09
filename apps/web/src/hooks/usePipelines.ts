/**
 * Pipeline hooks for API integration.
 *
 * Provides hooks for fetching pipelines, pipeline runs, and executing
 * pipeline operations like create, run, pause, resume, and cancel.
 */

import type { AgentRoutingOptions } from "@flywheel/shared/schemas";
import { useCallback, useEffect, useRef, useState } from "react";
import { useWebSocket } from "../lib/websocket-context";
import { useUiStore } from "../stores/ui";
import { useAllowMockFallback } from "./useMockFallback";

// ============================================================================
// Types (mirrors backend models)
// ============================================================================

export type PipelineStatus =
  | "idle"
  | "running"
  | "paused"
  | "completed"
  | "failed"
  | "cancelled";

export type StepStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "skipped"
  | "cancelled";

export type StepType =
  | "agent_task"
  | "conditional"
  | "parallel"
  | "approval"
  | "script"
  | "loop"
  | "wait"
  | "transform"
  | "webhook"
  | "sub_pipeline";

export type TriggerType = "manual" | "schedule" | "webhook" | "bead_event";

export interface PipelineRetryPolicy {
  maxRetries: number;
  initialDelay: number;
  maxDelay: number;
  multiplier?: number;
  retryableErrors?: string[];
}

export interface AgentTaskConfig {
  prompt: string;
  workingDirectory?: string;
  workspaceId?: string;
  accountId?: string;
  accountFailover?: { accountIds: string[] };
  routing?: AgentRoutingOptions;
  provider?: "claude" | "codex" | "gemini";
  driver?: "sdk" | "acp" | "tmux" | "ntm" | "mock";
  model?: string;
  systemPrompt?: string;
  timeout?: number;
  maxTokens?: number;
  waitForCompletion?: boolean;
}

export type PipelineStepConfig =
  | { type: "agent_task"; config: AgentTaskConfig }
  | {
      type: "approval";
      config: {
        approvers: string[];
        message: string;
        minApprovals?: number;
        timeout?: number;
        onTimeout?: "approve" | "reject" | "fail";
      };
    }
  | {
      type: Exclude<StepType, "agent_task" | "approval">;
      config: Record<string, unknown>;
    };

export interface PipelineAgentAttempt {
  recoveryCheckpointId?: string;
  accountId?: string;
  agentId?: string;
  messageId?: string;
  status:
    | "spawning"
    | "preparing"
    | "dispatching"
    | "submitted"
    | "completed"
    | "failed"
    | "cancelled"
    | "skipped"
    | "cleanup_failed";
  code?: string;
  dispatched: boolean;
  stopped: boolean;
}

export interface PipelineStep {
  id: string;
  name: string;
  description?: string;
  type: StepType;
  status: StepStatus;
  config?: PipelineStepConfig;
  dependsOn?: string[];
  retryPolicy?: PipelineRetryPolicy;
  condition?: string;
  continueOnFailure?: boolean;
  timeout?: number;
  approvals?: Array<{
    userId: string;
    decision: "approved" | "rejected";
    comment?: string;
    timestamp: string;
  }>;
  approvalGateId?: string;
  webhookWait?: { id: string; expiresAt: string; callbackPath: string };
  startedAt?: string;
  completedAt?: string;
  result?: {
    success: boolean;
    output?: unknown;
    error?: {
      code: string;
      message: string;
      details?: Record<string, unknown>;
    };
    durationMs: number;
  };
}

export interface PipelineTrigger {
  type: TriggerType;
  enabled: boolean;
  config?: { type: TriggerType; config: Record<string, unknown> };
  lastTriggeredAt?: string;
  nextTriggerAt?: string;
}

export interface Pipeline {
  id: string;
  name: string;
  description?: string;
  version: number;
  enabled: boolean;
  trigger: PipelineTrigger;
  steps: PipelineStep[];
  contextDefaults?: Record<string, unknown>;
  retryPolicy?: PipelineRetryPolicy;
  ownerId?: string;
  tags?: string[];
  createdAt: string;
  updatedAt: string;
  lastRunAt?: string;
  stats: {
    totalRuns: number;
    successfulRuns: number;
    failedRuns: number;
    averageDurationMs: number;
  };
}

export interface PipelineRun {
  id: string;
  pipelineId: string;
  pipelineVersion: number;
  status: PipelineStatus;
  steps: PipelineStep[];
  currentStepIndex: number;
  executedStepIds: string[];
  triggeredBy: {
    type: "user" | "schedule" | "webhook" | "bead_event" | "api";
    id?: string;
  };
  startedAt: string;
  completedAt?: string;
  durationMs?: number;
  error?: {
    code: string;
    message: string;
    stepId?: string;
  };
}

export interface CreatePipelineInput {
  name: string;
  enabled?: boolean;
  description?: string;
  trigger: {
    type: TriggerType;
    config: { type: TriggerType; config: Record<string, unknown> };
    enabled?: boolean;
  };
  steps: Array<{
    id: string;
    name: string;
    description?: string;
    type: StepType;
    config: PipelineStepConfig;
    dependsOn?: string[];
    retryPolicy?: PipelineRetryPolicy;
    condition?: string;
    continueOnFailure?: boolean;
    timeout?: number;
  }>;
  contextDefaults?: Record<string, unknown>;
  retryPolicy?: PipelineRetryPolicy;
  tags?: string[];
  ownerId?: string;
}

export type UpdatePipelineInput = Partial<CreatePipelineInput> & {
  enabled?: boolean;
  expectedVersion?: number;
};

export interface ApprovalResult {
  runId: string;
  stepId: string;
  decision: "approved" | "rejected";
  submittedBy: string;
  submittedAt: string;
}

// ============================================================================
// Mock Data
// ============================================================================

const mockPipelines: Pipeline[] = [
  {
    id: "pipe-001",
    name: "Code Review Pipeline",
    description: "Automated code review with multiple agents",
    version: 3,
    enabled: true,
    trigger: {
      type: "manual",
      enabled: true,
      lastTriggeredAt: new Date(Date.now() - 3600000).toISOString(),
    },
    steps: [
      {
        id: "step-1",
        name: "Static Analysis",
        type: "agent_task",
        status: "completed",
      },
      {
        id: "step-2",
        name: "Security Scan",
        type: "agent_task",
        status: "completed",
      },
      {
        id: "step-3",
        name: "Review Approval",
        type: "approval",
        status: "pending",
      },
    ],
    tags: ["review", "ci"],
    createdAt: new Date(Date.now() - 86400000 * 7).toISOString(),
    updatedAt: new Date(Date.now() - 86400000).toISOString(),
    lastRunAt: new Date(Date.now() - 3600000).toISOString(),
    stats: {
      totalRuns: 47,
      successfulRuns: 42,
      failedRuns: 5,
      averageDurationMs: 145000,
    },
  },
  {
    id: "pipe-002",
    name: "Nightly Build",
    description: "Scheduled nightly build and test pipeline",
    version: 12,
    enabled: true,
    trigger: {
      type: "schedule",
      enabled: true,
      lastTriggeredAt: new Date(Date.now() - 43200000).toISOString(),
      nextTriggerAt: new Date(Date.now() + 43200000).toISOString(),
    },
    steps: [
      {
        id: "step-1",
        name: "Clean Build",
        type: "script",
        status: "completed",
      },
      {
        id: "step-2",
        name: "Unit Tests",
        type: "script",
        status: "completed",
      },
      {
        id: "step-3",
        name: "Integration Tests",
        type: "parallel",
        status: "running",
      },
      {
        id: "step-4",
        name: "Deploy to Staging",
        type: "webhook",
        status: "pending",
      },
    ],
    tags: ["build", "nightly"],
    createdAt: new Date(Date.now() - 86400000 * 30).toISOString(),
    updatedAt: new Date(Date.now() - 86400000 * 2).toISOString(),
    lastRunAt: new Date(Date.now() - 43200000).toISOString(),
    stats: {
      totalRuns: 89,
      successfulRuns: 81,
      failedRuns: 8,
      averageDurationMs: 720000,
    },
  },
  {
    id: "pipe-003",
    name: "Bug Triage",
    description: "Automated bug classification and assignment",
    version: 5,
    enabled: false,
    trigger: {
      type: "bead_event",
      enabled: false,
    },
    steps: [
      {
        id: "step-1",
        name: "Classify Bug",
        type: "agent_task",
        status: "pending",
      },
      {
        id: "step-2",
        name: "Assign Priority",
        type: "transform",
        status: "pending",
      },
      {
        id: "step-3",
        name: "Notify Team",
        type: "webhook",
        status: "pending",
      },
    ],
    tags: ["triage", "bugs"],
    createdAt: new Date(Date.now() - 86400000 * 14).toISOString(),
    updatedAt: new Date(Date.now() - 86400000 * 3).toISOString(),
    stats: {
      totalRuns: 23,
      successfulRuns: 20,
      failedRuns: 3,
      averageDurationMs: 45000,
    },
  },
  {
    id: "pipe-004",
    name: "Documentation Generator",
    description: "Generate API docs from code",
    version: 2,
    enabled: true,
    trigger: {
      type: "webhook",
      enabled: true,
      lastTriggeredAt: new Date(Date.now() - 7200000).toISOString(),
    },
    steps: [
      {
        id: "step-1",
        name: "Parse Codebase",
        type: "agent_task",
        status: "completed",
      },
      {
        id: "step-2",
        name: "Generate Markdown",
        type: "agent_task",
        status: "completed",
      },
      {
        id: "step-3",
        name: "Publish to Wiki",
        type: "webhook",
        status: "failed",
        result: {
          success: false,
          error: { code: "WEBHOOK_TIMEOUT", message: "Wiki API timed out" },
          durationMs: 30000,
        },
      },
    ],
    tags: ["docs", "automation"],
    createdAt: new Date(Date.now() - 86400000 * 5).toISOString(),
    updatedAt: new Date(Date.now() - 7200000).toISOString(),
    lastRunAt: new Date(Date.now() - 7200000).toISOString(),
    stats: {
      totalRuns: 15,
      successfulRuns: 12,
      failedRuns: 3,
      averageDurationMs: 180000,
    },
  },
];

const mockRuns: PipelineRun[] = [
  {
    id: "run-001",
    pipelineId: "pipe-001",
    pipelineVersion: 3,
    steps: mockPipelines[0]!.steps,
    status: "completed",
    currentStepIndex: 2,
    executedStepIds: ["step-1", "step-2", "step-3"],
    triggeredBy: { type: "user", id: "user-123" },
    startedAt: new Date(Date.now() - 3600000).toISOString(),
    completedAt: new Date(Date.now() - 3500000).toISOString(),
    durationMs: 100000,
  },
  {
    id: "run-002",
    pipelineId: "pipe-002",
    pipelineVersion: 12,
    steps: mockPipelines[1]!.steps,
    status: "running",
    currentStepIndex: 2,
    executedStepIds: ["step-1", "step-2"],
    triggeredBy: { type: "schedule" },
    startedAt: new Date(Date.now() - 600000).toISOString(),
  },
  {
    id: "run-003",
    pipelineId: "pipe-004",
    pipelineVersion: 2,
    steps: mockPipelines[3]!.steps,
    status: "failed",
    currentStepIndex: 2,
    executedStepIds: ["step-1", "step-2", "step-3"],
    triggeredBy: { type: "webhook" },
    startedAt: new Date(Date.now() - 7200000).toISOString(),
    completedAt: new Date(Date.now() - 7170000).toISOString(),
    durationMs: 30000,
    error: {
      code: "WEBHOOK_TIMEOUT",
      message: "Wiki API timed out",
      stepId: "step-3",
    },
  },
];

// ============================================================================
// API Client
// ============================================================================

const API_BASE = "/api/pipelines";

async function fetchAPI<T>(
  endpoint: string,
  options?: RequestInit,
): Promise<T> {
  const response = await fetch(`${API_BASE}${endpoint}`, {
    headers: {
      "Content-Type": "application/json",
      ...options?.headers,
    },
    ...options,
  });

  if (!response.ok) {
    const error = await response
      .json()
      .catch(() => ({ message: "Request failed" }));
    const message =
      error.error?.message || error.message || `HTTP ${response.status}`;
    const details = error.error?.details;
    const fields = Array.isArray(details?.errors)
      ? details.errors
      : Array.isArray(details?.fields)
        ? details.fields
        : Array.isArray(details)
          ? details
          : [];
    const issues = fields
      .filter((field: unknown) => field && typeof field === "object")
      .map((field: { field?: string; path?: string; message?: string }) =>
        [field.field ?? field.path, field.message].filter(Boolean).join(": "),
      )
      .filter(Boolean);
    throw new Error([message, ...issues].join(" — "));
  }

  if (response.status === 204) return undefined as T;
  const json = await response.json();
  return json.data ?? json;
}

// ============================================================================
// Query Hooks
// ============================================================================

interface UseQueryResult<T> {
  data: T | null;
  isLoading: boolean;
  error: Error | null;
  usingMockData: boolean;
  refetch: () => Promise<void>;
}

function useQuery<T>(
  endpoint: string,
  mockData: T,
  options: {
    pollIntervalMs?: number;
    refreshKey?: number;
    pipelineId?: string;
    runId?: string;
  } = {},
): UseQueryResult<T> {
  "use no memo";

  const mockMode = useUiStore((state) => state.mockMode);
  const allowMockFallback = useAllowMockFallback();
  const { subscribe, status: connection } = useWebSocket();
  const queryKey = `${mockMode}:${endpoint}:${options.refreshKey ?? 0}`;
  const [state, setState] = useState<{
    queryKey: string;
    data: T | null;
    isLoading: boolean;
    error: Error | null;
    usingMockData: boolean;
  }>({
    queryKey,
    data: null,
    isLoading: true,
    error: null,
    usingMockData: false,
  });
  const mockDataRef = useRef(mockData);
  mockDataRef.current = mockData;
  const requestRef = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);
  const inFlightRef = useRef(false);
  const refreshQueuedRef = useRef(false);
  const activeRef = useRef(false);
  const currentKeyRef = useRef(queryKey);
  currentKeyRef.current = queryKey;

  const refetch = useCallback(
    async function fetchCurrent(): Promise<void> {
      if (!activeRef.current || currentKeyRef.current !== queryKey) return;
      refreshQueuedRef.current = false;
      const requestId = ++requestRef.current;
      controllerRef.current?.abort();
      const controller = new AbortController();
      controllerRef.current = controller;
      inFlightRef.current = true;
      setState((previous) => ({
        queryKey,
        data: previous.queryKey === queryKey ? previous.data : null,
        isLoading: previous.queryKey !== queryKey || previous.data === null,
        error: null,
        usingMockData: previous.queryKey === queryKey && previous.usingMockData,
      }));

      try {
        const data = mockMode
          ? mockDataRef.current
          : await fetchAPI<T>(endpoint, { signal: controller.signal });
        if (controller.signal.aborted || requestId !== requestRef.current)
          return;
        setState({
          queryKey,
          data,
          isLoading: false,
          error: null,
          usingMockData: mockMode,
        });
      } catch (e) {
        if (controller.signal.aborted || requestId !== requestRef.current)
          return;
        setState({
          queryKey,
          data: allowMockFallback ? mockDataRef.current : null,
          isLoading: false,
          error: e instanceof Error ? e : new Error("Unknown error"),
          usingMockData: allowMockFallback,
        });
      } finally {
        if (requestId === requestRef.current) {
          inFlightRef.current = false;
          // Events arriving during a read may describe newer state. Keep one
          // follow-up read instead of aborting the response for every event.
          if (refreshQueuedRef.current) void fetchCurrent();
        }
      }
    },
    [endpoint, queryKey, mockMode, allowMockFallback],
  );

  useEffect(() => {
    activeRef.current = true;
    void refetch();
    return () => {
      activeRef.current = false;
      requestRef.current++;
      controllerRef.current?.abort();
      inFlightRef.current = false;
      refreshQueuedRef.current = false;
    };
  }, [refetch]);

  const refreshFromEvent = useCallback(() => {
    if (mockMode || !activeRef.current || currentKeyRef.current !== queryKey)
      return;
    if (inFlightRef.current) refreshQueuedRef.current = true;
    else void refetch();
  }, [mockMode, queryKey, refetch]);

  const { pipelineId, runId } = options;
  useEffect(() => {
    if (mockMode) return;
    const channel =
      pipelineId && runId
        ? `pipeline:run:${pipelineId}:${runId}`
        : "pipeline:all";
    return subscribe(
      channel,
      (payload) => {
        if (!payload || typeof payload !== "object" || Array.isArray(payload))
          return;
        const event = payload as { pipelineId?: unknown; runId?: unknown };
        if (
          typeof event.pipelineId !== "string" ||
          typeof event.runId !== "string" ||
          (pipelineId !== undefined && event.pipelineId !== pipelineId) ||
          (runId !== undefined && event.runId !== runId)
        )
          return;
        refreshFromEvent();
      },
      refreshFromEvent,
    );
  }, [mockMode, pipelineId, runId, subscribe, refreshFromEvent]);

  const lastConnectionRef = useRef(connection.lastConnectedAt);
  useEffect(() => {
    const reconnected =
      connection.lastConnectedAt !== null &&
      connection.lastConnectedAt !== lastConnectionRef.current;
    lastConnectionRef.current = connection.lastConnectedAt;
    if (reconnected) refreshFromEvent();
  }, [connection.lastConnectedAt, refreshFromEvent]);

  // Live events give immediate updates. Periodic reads still reconcile missed
  // events, with faster polling when the shared connection is unavailable.
  const pollIntervalMs = options.pollIntervalMs
    ? connection.state === "connected"
      ? Math.max(options.pollIntervalMs, 15_000)
      : options.pollIntervalMs
    : undefined;
  useEffect(() => {
    const timer =
      !mockMode && pollIntervalMs
        ? setInterval(() => {
            if (!inFlightRef.current) void refetch();
          }, pollIntervalMs)
        : undefined;
    return () => {
      if (timer !== undefined) clearInterval(timer);
    };
  }, [refetch, mockMode, pollIntervalMs]);

  return state.queryKey === queryKey
    ? { ...state, refetch }
    : {
        data: null,
        isLoading: true,
        error: null,
        usingMockData: false,
        refetch,
      };
}

/**
 * Hook to fetch all pipelines.
 */
export function usePipelines(options?: {
  enabled?: boolean;
  tags?: string[];
  search?: string;
}): UseQueryResult<Pipeline[]> {
  const params = new URLSearchParams();
  if (options?.enabled !== undefined)
    params.set("enabled", String(options.enabled));
  if (options?.tags) params.set("tags", options.tags.join(","));
  if (options?.search) params.set("search", options.search);
  const query = params.toString() ? `?${params.toString()}` : "";

  let filtered = mockPipelines;
  if (options?.enabled !== undefined) {
    filtered = filtered.filter((p) => p.enabled === options.enabled);
  }
  if (options?.tags?.length) {
    filtered = filtered.filter((p) =>
      options.tags?.some((t) => p.tags?.includes(t)),
    );
  }
  if (options?.search) {
    const search = options.search.toLowerCase();
    filtered = filtered.filter(
      (p) =>
        p.name.toLowerCase().includes(search) ||
        p.description?.toLowerCase().includes(search),
    );
  }

  return useQuery(query, filtered, { pollIntervalMs: 10_000 });
}

/**
 * Hook to fetch a single pipeline by ID.
 */
export function usePipeline(pipelineId: string): UseQueryResult<Pipeline> {
  const found = mockPipelines.find((p) => p.id === pipelineId);
  const mock = found ?? mockPipelines[0]!;
  return useQuery(`/${encodeURIComponent(pipelineId)}`, mock, { pipelineId });
}

/**
 * Hook to fetch runs for a pipeline.
 */
export function usePipelineRuns(
  pipelineId: string,
  options?: {
    status?: PipelineStatus[];
    limit?: number;
    refreshKey?: number;
  },
): UseQueryResult<PipelineRun[]> {
  const params = new URLSearchParams();
  if (options?.status) params.set("status", options.status.join(","));
  if (options?.limit) params.set("limit", String(options.limit));
  const query = params.toString() ? `?${params.toString()}` : "";

  const filtered = mockRuns.filter((r) => {
    if (r.pipelineId !== pipelineId) return false;
    if (options?.status && !options.status.includes(r.status)) return false;
    return true;
  });

  return useQuery(`/${encodeURIComponent(pipelineId)}/runs${query}`, filtered, {
    pollIntervalMs: 2_000,
    pipelineId,
    ...(options?.refreshKey !== undefined && {
      refreshKey: options.refreshKey,
    }),
  });
}

/**
 * Hook to fetch a single run by ID.
 */
export function usePipelineRun(
  pipelineId: string,
  runId: string,
): UseQueryResult<PipelineRun> {
  const found = mockRuns.find((r) => r.id === runId);
  const mock = found ?? mockRuns[0]!;
  return useQuery(
    `/${encodeURIComponent(pipelineId)}/runs/${encodeURIComponent(runId)}`,
    mock,
    { pollIntervalMs: 2_000, pipelineId, runId },
  );
}

// ============================================================================
// Mutation Hooks
// ============================================================================

interface MutationResult<T, A extends unknown[]> {
  mutate: (...args: A) => Promise<T>;
  isLoading: boolean;
  error: Error | null;
}

/**
 * Hook to create a new pipeline.
 */
export function useCreatePipeline(): MutationResult<
  Pipeline,
  [CreatePipelineInput]
> {
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const mockMode = useUiStore((state) => state.mockMode);

  const mutate = useCallback(
    async (input: CreatePipelineInput): Promise<Pipeline> => {
      setIsLoading(true);
      setError(null);

      if (mockMode) {
        await new Promise((r) => setTimeout(r, 500));
        setIsLoading(false);
        return {
          ...input,
          id: `pipe-${Date.now()}`,
          version: 1,
          enabled: input.enabled ?? true,
          trigger: { ...input.trigger, enabled: input.trigger.enabled ?? true },
          steps: input.steps.map((step) => ({ ...step, status: "pending" })),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          stats: {
            totalRuns: 0,
            successfulRuns: 0,
            failedRuns: 0,
            averageDurationMs: 0,
          },
        };
      }

      try {
        const result = await fetchAPI<Pipeline>("", {
          method: "POST",
          body: JSON.stringify(input),
        });
        return result;
      } catch (e) {
        const err = e instanceof Error ? e : new Error("Unknown error");
        setError(err);
        throw err;
      } finally {
        setIsLoading(false);
      }
    },
    [mockMode],
  );

  return { mutate, isLoading, error };
}

/**
 * Hook to update a pipeline.
 */
export function useUpdatePipeline(): MutationResult<
  Pipeline,
  [string, UpdatePipelineInput]
> {
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const mockMode = useUiStore((state) => state.mockMode);

  const mutate = useCallback(
    async (
      pipelineId: string,
      input: UpdatePipelineInput,
    ): Promise<Pipeline> => {
      setIsLoading(true);
      setError(null);

      if (mockMode) {
        await new Promise((r) => setTimeout(r, 500));
        setIsLoading(false);
        const existing = mockPipelines.find((p) => p.id === pipelineId);
        return {
          ...existing,
          ...input,
          version: (existing?.version ?? 0) + 1,
          updatedAt: new Date().toISOString(),
        } as Pipeline;
      }

      try {
        const result = await fetchAPI<Pipeline>(
          `/${encodeURIComponent(pipelineId)}`,
          {
            method: "PUT",
            body: JSON.stringify(input),
          },
        );
        return result;
      } catch (e) {
        const err = e instanceof Error ? e : new Error("Unknown error");
        setError(err);
        throw err;
      } finally {
        setIsLoading(false);
      }
    },
    [mockMode],
  );

  return { mutate, isLoading, error };
}

/**
 * Hook to delete a pipeline.
 */
export function useDeletePipeline(): MutationResult<void, [string]> {
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const mockMode = useUiStore((state) => state.mockMode);

  const mutate = useCallback(
    async (pipelineId: string): Promise<void> => {
      setIsLoading(true);
      setError(null);

      if (mockMode) {
        await new Promise((r) => setTimeout(r, 300));
        setIsLoading(false);
        return;
      }

      try {
        await fetchAPI<void>(`/${encodeURIComponent(pipelineId)}`, {
          method: "DELETE",
        });
      } catch (e) {
        const err = e instanceof Error ? e : new Error("Unknown error");
        setError(err);
        throw err;
      } finally {
        setIsLoading(false);
      }
    },
    [mockMode],
  );

  return { mutate, isLoading, error };
}

/**
 * Hook to run a pipeline.
 */
export function useRunPipeline(): MutationResult<
  PipelineRun,
  [string, Record<string, unknown>?]
> {
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const mockMode = useUiStore((state) => state.mockMode);

  const mutate = useCallback(
    async (
      pipelineId: string,
      params?: Record<string, unknown>,
    ): Promise<PipelineRun> => {
      setIsLoading(true);
      setError(null);

      if (mockMode) {
        await new Promise((r) => setTimeout(r, 500));
        setIsLoading(false);
        return {
          id: `run-${Date.now()}`,
          pipelineId,
          pipelineVersion:
            mockPipelines.find((p) => p.id === pipelineId)?.version ?? 1,
          steps: (
            mockPipelines.find((p) => p.id === pipelineId)?.steps ?? []
          ).map((step) => ({ ...step, status: "pending" })),
          status: "running",
          currentStepIndex: 0,
          executedStepIds: [],
          triggeredBy: { type: "user", id: "mock-user" },
          startedAt: new Date().toISOString(),
        };
      }

      try {
        const result = await fetchAPI<PipelineRun>(
          `/${encodeURIComponent(pipelineId)}/run`,
          {
            method: "POST",
            ...(params && { body: JSON.stringify({ params }) }),
          },
        );
        return result;
      } catch (e) {
        const err = e instanceof Error ? e : new Error("Unknown error");
        setError(err);
        throw err;
      } finally {
        setIsLoading(false);
      }
    },
    [mockMode],
  );

  return { mutate, isLoading, error };
}

/**
 * Hook to pause a pipeline run.
 */
export function usePausePipeline(): MutationResult<
  PipelineRun,
  [string, string]
> {
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const mockMode = useUiStore((state) => state.mockMode);

  const mutate = useCallback(
    async (pipelineId: string, runId: string): Promise<PipelineRun> => {
      setIsLoading(true);
      setError(null);

      if (mockMode) {
        await new Promise((r) => setTimeout(r, 300));
        setIsLoading(false);
        const foundRun = mockRuns.find((r) => r.id === runId);
        const run = foundRun ?? mockRuns[0]!;
        return { ...run, status: "paused" };
      }

      try {
        const result = await fetchAPI<PipelineRun>(
          `/${encodeURIComponent(pipelineId)}/runs/${encodeURIComponent(runId)}/pause`,
          {
            method: "POST",
          },
        );
        return result;
      } catch (e) {
        const err = e instanceof Error ? e : new Error("Unknown error");
        setError(err);
        throw err;
      } finally {
        setIsLoading(false);
      }
    },
    [mockMode],
  );

  return { mutate, isLoading, error };
}

/**
 * Hook to resume a pipeline run.
 */
export function useResumePipeline(): MutationResult<
  PipelineRun,
  [string, string]
> {
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const mockMode = useUiStore((state) => state.mockMode);

  const mutate = useCallback(
    async (pipelineId: string, runId: string): Promise<PipelineRun> => {
      setIsLoading(true);
      setError(null);

      if (mockMode) {
        await new Promise((r) => setTimeout(r, 300));
        setIsLoading(false);
        const foundRun = mockRuns.find((r) => r.id === runId);
        const run = foundRun ?? mockRuns[0]!;
        return { ...run, status: "running" };
      }

      try {
        const result = await fetchAPI<PipelineRun>(
          `/${encodeURIComponent(pipelineId)}/runs/${encodeURIComponent(runId)}/resume`,
          {
            method: "POST",
          },
        );
        return result;
      } catch (e) {
        const err = e instanceof Error ? e : new Error("Unknown error");
        setError(err);
        throw err;
      } finally {
        setIsLoading(false);
      }
    },
    [mockMode],
  );

  return { mutate, isLoading, error };
}

/**
 * Hook to cancel a pipeline run.
 */
export function useCancelPipeline(): MutationResult<
  PipelineRun,
  [string, string]
> {
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const mockMode = useUiStore((state) => state.mockMode);

  const mutate = useCallback(
    async (pipelineId: string, runId: string): Promise<PipelineRun> => {
      setIsLoading(true);
      setError(null);

      if (mockMode) {
        await new Promise((r) => setTimeout(r, 300));
        setIsLoading(false);
        const foundRun = mockRuns.find((r) => r.id === runId);
        const run = foundRun ?? mockRuns[0]!;
        return { ...run, status: "cancelled" };
      }

      try {
        const result = await fetchAPI<PipelineRun>(
          `/${encodeURIComponent(pipelineId)}/runs/${encodeURIComponent(runId)}/cancel`,
          {
            method: "POST",
          },
        );
        return result;
      } catch (e) {
        const err = e instanceof Error ? e : new Error("Unknown error");
        setError(err);
        throw err;
      } finally {
        setIsLoading(false);
      }
    },
    [mockMode],
  );

  return { mutate, isLoading, error };
}

/**
 * Submit a decision using the authenticated gateway identity.
 */
export function useSubmitApproval(): MutationResult<
  ApprovalResult,
  [string, string, string, "approved" | "rejected", string?, string?]
> {
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const mockMode = useUiStore((state) => state.mockMode);

  const mutate = useCallback(
    async (
      pipelineId: string,
      runId: string,
      stepId: string,
      decision: "approved" | "rejected",
      comment?: string,
      gateId?: string,
    ): Promise<ApprovalResult> => {
      setIsLoading(true);
      setError(null);

      if (mockMode) {
        await new Promise((r) => setTimeout(r, 300));
        setIsLoading(false);
        return {
          runId,
          stepId,
          decision,
          submittedBy: "demo-user",
          submittedAt: new Date().toISOString(),
        };
      }

      try {
        return await fetchAPI<ApprovalResult>(
          `/${encodeURIComponent(pipelineId)}/runs/${encodeURIComponent(runId)}/approve?${new URLSearchParams({ step_id: stepId, ...(gateId && { gate_id: gateId }) })}`,
          {
            method: "POST",
            body: JSON.stringify({ decision, comment }),
          },
        );
      } catch (e) {
        const err = e instanceof Error ? e : new Error("Unknown error");
        setError(err);
        throw err;
      } finally {
        setIsLoading(false);
      }
    },
    [mockMode],
  );

  return { mutate, isLoading, error };
}

/**
 * Hook to toggle pipeline enabled state.
 */
export function useTogglePipeline(): MutationResult<
  Pipeline,
  [string, boolean]
> {
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const mockMode = useUiStore((state) => state.mockMode);

  const mutate = useCallback(
    async (pipelineId: string, enabled: boolean): Promise<Pipeline> => {
      setIsLoading(true);
      setError(null);

      if (mockMode) {
        await new Promise((r) => setTimeout(r, 300));
        setIsLoading(false);
        const found = mockPipelines.find((p) => p.id === pipelineId);
        const existing = found ?? mockPipelines[0]!;
        return { ...existing, enabled };
      }

      try {
        const result = await fetchAPI<Pipeline>(
          `/${encodeURIComponent(pipelineId)}`,
          {
            method: "PUT",
            body: JSON.stringify({ enabled }),
          },
        );
        return result;
      } catch (e) {
        const err = e instanceof Error ? e : new Error("Unknown error");
        setError(err);
        throw err;
      } finally {
        setIsLoading(false);
      }
    },
    [mockMode],
  );

  return { mutate, isLoading, error };
}
