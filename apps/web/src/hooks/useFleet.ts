/**
 * RU (Repo Updater) Fleet hooks for API integration.
 *
 * Provides hooks for fetching fleet stats, repos, sweeps, plans, and logs.
 * Also includes mutation hooks for sync, sweep, and plan operations.
 */

import {
  useMutation,
  useQueryClient,
  useQuery as useServerQuery,
} from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "../components/ui/Toaster";
import { useUiStore } from "../stores/ui";
import { useAllowMockFallback } from "./useMockFallback";

// ============================================================================
// Types
// ============================================================================

export type RepoStatus =
  | "healthy"
  | "dirty"
  | "behind"
  | "ahead"
  | "diverged"
  | "unknown";
export type SweepStatus =
  | "pending"
  | "running"
  | "paused"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";
export type PlanApprovalStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "auto_approved";
export type PlanExecutionStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "skipped";

export interface FleetStats {
  total: number;
  cloned: number;
  healthy: number;
  dirty: number;
  behind: number;
  ahead: number;
  diverged: number;
  unknown: number;
}

export interface FleetRepo {
  id: string;
  owner: string;
  name: string;
  fullName: string;
  url: string;
  sshUrl?: string;
  localPath?: string;
  isCloned: boolean;
  currentBranch?: string;
  defaultBranch?: string;
  lastCommit?: string;
  lastCommitDate?: string;
  lastCommitAuthor?: string;
  status: RepoStatus;
  hasUncommittedChanges: boolean;
  hasUnpushedCommits: boolean;
  aheadBy: number;
  behindBy: number;
  description?: string;
  language?: string;
  stars?: number;
  isPrivate: boolean;
  isArchived: boolean;
  ruGroup?: string;
  lastSyncAt?: string;
  addedAt: string;
  updatedAt: string;
}

export interface SweepSession {
  id: string;
  repoCount: number;
  parallelism: number;
  currentPhase: number;
  status: SweepStatus;
  localOwner?: boolean;
  cancellationAvailable?: boolean;
  interruptionReason?: string;
  reposAnalyzed: number;
  reposPlanned: number;
  reposExecuted: number;
  reposFailed: number;
  reposSkipped: number;
  startedAt?: string;
  completedAt?: string;
  totalDurationMs?: number;
  slbApprovalRequired: boolean;
  slbApprovedBy?: string;
  slbApprovedAt?: string;
  triggeredBy: string;
  createdAt: string;
  updatedAt: string;
  planCount?: number;
  logCount?: number;
}

export interface SweepPlan {
  id: string;
  sessionId: string;
  repoId: string;
  repoFullName: string;
  planVersion: number;
  actionCount: number;
  estimatedDurationMs?: number;
  riskLevel: "low" | "medium" | "high" | "critical";
  commitActions: number;
  releaseActions: number;
  branchActions: number;
  prActions: number;
  otherActions: number;
  approvalStatus: PlanApprovalStatus;
  approvedBy?: string;
  approvedAt?: string;
  rejectedReason?: string;
  executionStatus: PlanExecutionStatus;
  executedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SweepRecoveryInspection {
  sessionId: string;
  expectedRevision: string;
  state: "blocked" | "recoverable" | "review_required" | "resolved";
  reason: string;
  repositoryPaths: string[];
  execution?: {
    owner: "alive" | "absent" | "settled" | "unknown";
    processes: "alive" | "absent" | "unknown" | "not_dispatched";
    dispatchPending: boolean;
    recordedProcessCount: number;
  };
  resolution?: {
    actor: string;
    reviewedAt: string;
    notes: string;
    acknowledgeStopped: true;
    previousStatus: "interrupted";
  };
}

// ============================================================================
// Mock Data
// ============================================================================

const mockFleetStats: FleetStats = {
  total: 24,
  cloned: 20,
  healthy: 15,
  dirty: 3,
  behind: 2,
  ahead: 2,
  diverged: 1,
  unknown: 1,
};

const mockFleetRepos: FleetRepo[] = [
  {
    id: "repo-001",
    owner: "acme",
    name: "flywheel-gateway",
    fullName: "acme/flywheel-gateway",
    url: "https://github.com/acme/flywheel-gateway",
    localPath: "/repos/flywheel-gateway",
    isCloned: true,
    currentBranch: "main",
    defaultBranch: "main",
    lastCommit: "d6e0231",
    lastCommitDate: new Date(Date.now() - 3600000).toISOString(),
    lastCommitAuthor: "developer",
    status: "healthy",
    hasUncommittedChanges: false,
    hasUnpushedCommits: false,
    aheadBy: 0,
    behindBy: 0,
    description: "AI Agent Orchestration Platform",
    language: "TypeScript",
    stars: 128,
    isPrivate: false,
    isArchived: false,
    ruGroup: "core",
    lastSyncAt: new Date(Date.now() - 1800000).toISOString(),
    addedAt: new Date(Date.now() - 86400000 * 30).toISOString(),
    updatedAt: new Date(Date.now() - 3600000).toISOString(),
  },
  {
    id: "repo-002",
    owner: "acme",
    name: "flywheel-private",
    fullName: "acme/flywheel-private",
    url: "https://github.com/acme/flywheel-private",
    localPath: "/repos/flywheel-private",
    isCloned: true,
    currentBranch: "develop",
    defaultBranch: "main",
    lastCommit: "a1b2c3d",
    lastCommitDate: new Date(Date.now() - 7200000).toISOString(),
    lastCommitAuthor: "admin",
    status: "dirty",
    hasUncommittedChanges: true,
    hasUnpushedCommits: false,
    aheadBy: 0,
    behindBy: 0,
    description: "Private infrastructure components",
    language: "TypeScript",
    isPrivate: true,
    isArchived: false,
    ruGroup: "core",
    lastSyncAt: new Date(Date.now() - 3600000).toISOString(),
    addedAt: new Date(Date.now() - 86400000 * 25).toISOString(),
    updatedAt: new Date(Date.now() - 7200000).toISOString(),
  },
  {
    id: "repo-003",
    owner: "acme",
    name: "cass-memory",
    fullName: "acme/cass-memory",
    url: "https://github.com/acme/cass-memory",
    localPath: "/repos/cass-memory",
    isCloned: true,
    currentBranch: "main",
    defaultBranch: "main",
    lastCommit: "x9y8z7w",
    lastCommitDate: new Date(Date.now() - 86400000).toISOString(),
    lastCommitAuthor: "contributor",
    status: "behind",
    hasUncommittedChanges: false,
    hasUnpushedCommits: false,
    aheadBy: 0,
    behindBy: 5,
    description: "Context memory service",
    language: "TypeScript",
    isPrivate: false,
    isArchived: false,
    ruGroup: "services",
    lastSyncAt: new Date(Date.now() - 86400000).toISOString(),
    addedAt: new Date(Date.now() - 86400000 * 20).toISOString(),
    updatedAt: new Date(Date.now() - 86400000).toISOString(),
  },
  {
    id: "repo-004",
    owner: "acme",
    name: "agent-drivers",
    fullName: "acme/agent-drivers",
    url: "https://github.com/acme/agent-drivers",
    localPath: "/repos/agent-drivers",
    isCloned: true,
    currentBranch: "feature/tmux",
    defaultBranch: "main",
    lastCommit: "m2n3o4p",
    lastCommitDate: new Date(Date.now() - 10800000).toISOString(),
    lastCommitAuthor: "developer",
    status: "ahead",
    hasUncommittedChanges: false,
    hasUnpushedCommits: true,
    aheadBy: 3,
    behindBy: 0,
    description: "Agent driver implementations",
    language: "TypeScript",
    isPrivate: false,
    isArchived: false,
    ruGroup: "packages",
    lastSyncAt: new Date(Date.now() - 10800000).toISOString(),
    addedAt: new Date(Date.now() - 86400000 * 15).toISOString(),
    updatedAt: new Date(Date.now() - 10800000).toISOString(),
  },
  {
    id: "repo-005",
    owner: "acme",
    name: "legacy-api",
    fullName: "acme/legacy-api",
    url: "https://github.com/acme/legacy-api",
    isCloned: false,
    status: "unknown",
    hasUncommittedChanges: false,
    hasUnpushedCommits: false,
    aheadBy: 0,
    behindBy: 0,
    description: "Legacy API (deprecated)",
    language: "JavaScript",
    isPrivate: false,
    isArchived: true,
    ruGroup: "archived",
    addedAt: new Date(Date.now() - 86400000 * 60).toISOString(),
    updatedAt: new Date(Date.now() - 86400000 * 30).toISOString(),
  },
];

const mockSweepSessions: SweepSession[] = [
  {
    id: "sweep-001",
    repoCount: 5,
    parallelism: 2,
    currentPhase: 3,
    status: "completed",
    reposAnalyzed: 5,
    reposPlanned: 4,
    reposExecuted: 4,
    reposFailed: 0,
    reposSkipped: 1,
    startedAt: new Date(Date.now() - 7200000).toISOString(),
    completedAt: new Date(Date.now() - 3600000).toISOString(),
    totalDurationMs: 3600000,
    slbApprovalRequired: true,
    slbApprovedBy: "admin",
    slbApprovedAt: new Date(Date.now() - 5400000).toISOString(),
    triggeredBy: "cron",
    createdAt: new Date(Date.now() - 7200000).toISOString(),
    updatedAt: new Date(Date.now() - 3600000).toISOString(),
    planCount: 4,
    logCount: 156,
  },
  {
    id: "sweep-002",
    repoCount: 3,
    parallelism: 1,
    currentPhase: 2,
    status: "paused",
    reposAnalyzed: 3,
    reposPlanned: 2,
    reposExecuted: 0,
    reposFailed: 0,
    reposSkipped: 0,
    startedAt: new Date(Date.now() - 1800000).toISOString(),
    slbApprovalRequired: true,
    triggeredBy: "manual",
    createdAt: new Date(Date.now() - 1800000).toISOString(),
    updatedAt: new Date(Date.now() - 600000).toISOString(),
    planCount: 2,
    logCount: 42,
  },
];

const mockSweepPlans: SweepPlan[] = [
  {
    id: "plan-001",
    sessionId: "sweep-002",
    repoId: "repo-002",
    repoFullName: "acme/flywheel-private",
    planVersion: 1,
    actionCount: 5,
    estimatedDurationMs: 120000,
    riskLevel: "medium",
    commitActions: 3,
    releaseActions: 0,
    branchActions: 1,
    prActions: 1,
    otherActions: 0,
    approvalStatus: "pending",
    executionStatus: "pending",
    createdAt: new Date(Date.now() - 1200000).toISOString(),
    updatedAt: new Date(Date.now() - 1200000).toISOString(),
  },
  {
    id: "plan-002",
    sessionId: "sweep-002",
    repoId: "repo-003",
    repoFullName: "acme/cass-memory",
    planVersion: 1,
    actionCount: 2,
    estimatedDurationMs: 60000,
    riskLevel: "low",
    commitActions: 1,
    releaseActions: 0,
    branchActions: 0,
    prActions: 1,
    otherActions: 0,
    approvalStatus: "pending",
    executionStatus: "pending",
    createdAt: new Date(Date.now() - 1100000).toISOString(),
    updatedAt: new Date(Date.now() - 1100000).toISOString(),
  },
];

// ============================================================================
// API Client
// ============================================================================

const API_BASE = "/api/ru";

async function fetchAPI<T>(
  endpoint: string,
  options?: RequestInit,
  preserveEnvelope = false,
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
    throw new Error(
      error.error?.message || error.message || `HTTP ${response.status}`,
    );
  }

  const json = await response.json();
  return preserveEnvelope ? json : (json.data ?? json);
}

// ============================================================================
// Query Hooks
// ============================================================================

interface UseQueryResult<T> {
  data: T | null;
  isLoading: boolean;
  error: Error | null;
  /** True when displaying mock/fallback data instead of real API data */
  usingMockData: boolean;
  refetch: () => void;
}

function useQuery<T>(endpoint: string, mockData: T): UseQueryResult<T> {
  "use no memo";

  const mockMode = useUiStore((state) => state.mockMode);
  const allowMockFallback = useAllowMockFallback();
  const toastStateRef = useRef<"none" | "mock" | "error">("none");
  const mockDataRef = useRef(mockData);
  mockDataRef.current = mockData;
  const requestRef = useRef<AbortController | null>(null);
  const [data, setData] = useState<T | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const [usingMockData, setUsingMockData] = useState(false);

  const fetch = useCallback(async () => {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setIsLoading(true);
    setError(null);

    if (mockMode) {
      await new Promise((r) => setTimeout(r, 300));
      if (controller.signal.aborted) return;
      setData(mockDataRef.current);
      setUsingMockData(true);
      setIsLoading(false);
      return;
    }

    try {
      const result = await fetchAPI<T>(endpoint, { signal: controller.signal });
      if (controller.signal.aborted) return;
      setData(result);
      setUsingMockData(false);
      toastStateRef.current = "none";
    } catch (e) {
      if (controller.signal.aborted) return;
      const err = e instanceof Error ? e : new Error("Unknown error");
      setError(err);

      if (allowMockFallback) {
        // Development mode: fall back to mock data but indicate it
        setData(mockDataRef.current);
        setUsingMockData(true);
        if (toastStateRef.current !== "mock") {
          toast.warning("Using mock data - API unavailable");
          toastStateRef.current = "mock";
        }
      } else {
        // Production: show error, no mock data
        setData(null);
        setUsingMockData(false);
        if (toastStateRef.current !== "error") {
          toast.error(`Failed to load data: ${err.message}`);
          toastStateRef.current = "error";
        }
      }
    } finally {
      if (!controller.signal.aborted) setIsLoading(false);
    }
  }, [endpoint, mockMode, allowMockFallback]);

  useEffect(() => {
    void fetch();
    return () => requestRef.current?.abort();
  }, [fetch]);

  return { data, isLoading, error, usingMockData, refetch: fetch };
}

/**
 * Hook to fetch fleet statistics.
 */
export function useFleetStats(): UseQueryResult<FleetStats> {
  "use no memo";

  return useQuery("/fleet/stats", mockFleetStats);
}

/**
 * Hook to fetch fleet repositories.
 */
export function useFleetRepos(options?: {
  status?: RepoStatus;
  group?: string;
  limit?: number;
}): UseQueryResult<FleetRepo[]> {
  "use no memo";

  const params = new URLSearchParams();
  if (options?.status) params.set("status", options.status);
  if (options?.group) params.set("group", options.group);
  if (options?.limit) params.set("limit", String(options.limit));
  const query = params.toString() ? `?${params.toString()}` : "";
  return useQuery(`/fleet${query}`, mockFleetRepos);
}

/**
 * Hook to fetch fleet groups.
 */
export function useFleetGroups(): UseQueryResult<string[]> {
  "use no memo";

  return useQuery("/fleet/groups", [
    "core",
    "services",
    "packages",
    "archived",
  ]);
}

/**
 * Hook to fetch repos needing sync.
 */
export function useReposNeedingSync(): UseQueryResult<FleetRepo[]> {
  "use no memo";

  const needingSync = mockFleetRepos.filter(
    (r) => r.status === "behind" || r.status === "diverged" || !r.isCloned,
  );
  return useQuery("/fleet/needs-sync", needingSync);
}

/**
 * Hook to fetch sweep sessions.
 */
export function useSweepSessions(options?: {
  status?: SweepStatus;
  limit?: number;
}): UseQueryResult<SweepSession[]> {
  "use no memo";

  const params = new URLSearchParams();
  if (options?.status) params.set("status", options.status);
  if (options?.limit) params.set("limit", String(options.limit));
  const query = params.toString() ? `?${params.toString()}` : "";
  return useQuery(`/sweeps${query}`, mockSweepSessions);
}

/**
 * Hook to fetch a single sweep session.
 */
export function useSweepSession(
  sessionId: string,
): UseQueryResult<SweepSession | null> {
  "use no memo";

  const session = mockSweepSessions.find((s) => s.id === sessionId) ?? null;
  return useQuery(`/sweeps/${sessionId}`, session);
}

export function useSweepRecovery(sessionId: string, enabled: boolean) {
  const mockMode = useUiStore((state) => state.mockMode);
  return useServerQuery({
    queryKey: ["fleet-sweep-recovery", sessionId],
    queryFn: ({ signal }) =>
      fetchAPI<SweepRecoveryInspection>(
        `/sweeps/${encodeURIComponent(sessionId)}/recovery`,
        { signal },
      ),
    enabled: enabled && !mockMode,
    retry: false,
  });
}

export function useRecoverAbandonedSweep() {
  const mockMode = useUiStore((state) => state.mockMode);
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: { sessionId: string; expectedRevision: string }) => {
      if (mockMode)
        throw new Error("Connect to the live fleet before recovering a sweep");
      return fetchAPI<SweepRecoveryInspection>(
        `/sweeps/${encodeURIComponent(input.sessionId)}/recover`,
        {
          method: "POST",
          body: JSON.stringify({ expectedRevision: input.expectedRevision }),
        },
      );
    },
    retry: false,
    onSettled: (_data, _error, input) =>
      client.invalidateQueries({
        queryKey: ["fleet-sweep-recovery", input.sessionId],
      }),
  });
}

export function useReconcileSweep() {
  const mockMode = useUiStore((state) => state.mockMode);
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      sessionId: string;
      expectedRevision: string;
      notes: string;
      acknowledgeStopped: true;
    }) => {
      if (mockMode)
        throw new Error("Connect to the live fleet before resolving a sweep");
      const { sessionId, ...review } = input;
      return fetchAPI<SweepRecoveryInspection>(
        `/sweeps/${encodeURIComponent(sessionId)}/reconcile`,
        { method: "POST", body: JSON.stringify(review) },
      );
    },
    retry: false,
    onSettled: () => {
      void client.invalidateQueries({ queryKey: ["fleet-sweep-recovery"] });
    },
  });
}

/**
 * Hook to fetch sweep plans.
 */
export function useSweepPlans(
  sessionId: string,
  options?: {
    approvalStatus?: PlanApprovalStatus;
  },
): UseQueryResult<SweepPlan[]> {
  "use no memo";

  const params = new URLSearchParams();
  if (options?.approvalStatus)
    params.set("approvalStatus", options.approvalStatus);
  const query = params.toString() ? `?${params.toString()}` : "";
  const plans = mockSweepPlans.filter((p) => p.sessionId === sessionId);
  return useQuery(`/sweeps/${sessionId}/plans${query}`, plans);
}

// ============================================================================
// Mutation Hooks
// ============================================================================

/**
 * Hook to start a new sweep.
 */
export function useStartSweep() {
  "use no memo";

  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const mockMode = useUiStore((state) => state.mockMode);

  const start = useCallback(
    async (config: {
      targetRepos: string[] | "*";
      parallelism?: number;
      dryRun?: boolean;
      autoApprove?: boolean;
    }): Promise<SweepSession> => {
      setIsLoading(true);
      setError(null);

      if (mockMode) {
        await new Promise((r) => setTimeout(r, 500));
        setIsLoading(false);
        return {
          id: `sweep-${Date.now()}`,
          repoCount: config.targetRepos === "*" ? 5 : config.targetRepos.length,
          parallelism: config.parallelism ?? 2,
          currentPhase: 1,
          status: "running",
          reposAnalyzed: 0,
          reposPlanned: 0,
          reposExecuted: 0,
          reposFailed: 0,
          reposSkipped: 0,
          startedAt: new Date().toISOString(),
          slbApprovalRequired: !config.autoApprove,
          triggeredBy: "manual",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
      }

      try {
        const result = await fetchAPI<SweepSession>("/sweeps", {
          method: "POST",
          body: JSON.stringify(config),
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

  return { start, isLoading, error };
}

/**
 * Hook to approve a sweep session.
 */
export function useApproveSweep() {
  "use no memo";

  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const mockMode = useUiStore((state) => state.mockMode);

  const approve = useCallback(
    async (sessionId: string, approvedBy: string): Promise<void> => {
      setIsLoading(true);
      setError(null);

      if (mockMode) {
        await new Promise((r) => setTimeout(r, 500));
        setIsLoading(false);
        return;
      }

      try {
        await fetchAPI(`/sweeps/${sessionId}/approve`, {
          method: "POST",
          body: JSON.stringify({ approvedBy }),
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

  return { approve, isLoading, error };
}

/**
 * Hook to cancel a sweep session.
 */
export function useCancelSweep() {
  "use no memo";

  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const mockMode = useUiStore((state) => state.mockMode);

  const cancel = useCallback(
    async (sessionId: string): Promise<void> => {
      setIsLoading(true);
      setError(null);

      if (mockMode) {
        await new Promise((r) => setTimeout(r, 500));
        setIsLoading(false);
        return;
      }

      try {
        await fetchAPI(`/sweeps/${sessionId}/cancel`, {
          method: "POST",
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

  return { cancel, isLoading, error };
}

/**
 * Hook to approve a plan.
 */
export function useApprovePlan() {
  "use no memo";

  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const mockMode = useUiStore((state) => state.mockMode);

  const approve = useCallback(
    async (planId: string, approvedBy: string): Promise<void> => {
      setIsLoading(true);
      setError(null);

      if (mockMode) {
        await new Promise((r) => setTimeout(r, 500));
        setIsLoading(false);
        return;
      }

      try {
        await fetchAPI(`/plans/${planId}/approve`, {
          method: "POST",
          body: JSON.stringify({ approvedBy }),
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

  return { approve, isLoading, error };
}

/**
 * Hook to reject a plan.
 */
export function useRejectPlan() {
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const mockMode = useUiStore((state) => state.mockMode);

  const reject = useCallback(
    async (
      planId: string,
      rejectedBy: string,
      reason: string,
    ): Promise<void> => {
      setIsLoading(true);
      setError(null);

      if (mockMode) {
        await new Promise((r) => setTimeout(r, 500));
        setIsLoading(false);
        return;
      }

      try {
        await fetchAPI(`/plans/${planId}/reject`, {
          method: "POST",
          body: JSON.stringify({ rejectedBy, reason }),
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

  return { reject, isLoading, error };
}

/**
 * Hook to add a repo to the fleet.
 */
export function useAddRepo() {
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const mockMode = useUiStore((state) => state.mockMode);

  const add = useCallback(
    async (repo: {
      owner: string;
      name: string;
      url: string;
      group?: string;
      description?: string;
      localPath?: string;
    }): Promise<FleetRepo> => {
      setIsLoading(true);
      setError(null);

      if (mockMode) {
        await new Promise((r) => setTimeout(r, 500));
        setIsLoading(false);
        return {
          id: `repo-${Date.now()}`,
          owner: repo.owner,
          name: repo.name,
          fullName: `${repo.owner}/${repo.name}`,
          url: repo.url,
          ...(repo.localPath && { localPath: repo.localPath }),
          isCloned: false,
          status: "unknown",
          hasUncommittedChanges: false,
          hasUnpushedCommits: false,
          aheadBy: 0,
          behindBy: 0,
          description: repo.description ?? "",
          isPrivate: false,
          isArchived: false,
          ruGroup: repo.group ?? "",
          addedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
      }

      try {
        const result = await fetchAPI<FleetRepo>("/fleet", {
          method: "POST",
          body: JSON.stringify(repo),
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

  return { add, isLoading, error };
}

/**
 * Hook to remove a repo from the fleet.
 */
export function useRemoveRepo() {
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const mockMode = useUiStore((state) => state.mockMode);

  const remove = useCallback(
    async (repoId: string): Promise<void> => {
      setIsLoading(true);
      setError(null);

      if (mockMode) {
        await new Promise((r) => setTimeout(r, 300));
        setIsLoading(false);
        return;
      }

      try {
        await fetchAPI(`/fleet/${repoId}`, {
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

  return { remove, isLoading, error };
}

// ============================================================================
// Durable Fleet Sync Lifecycle
// ============================================================================

export type FleetSyncStatus =
  | "pending"
  | "running"
  | "success"
  | "failed"
  | "cancelled";

export interface FleetSyncSession {
  sessionId: string;
  status: FleetSyncStatus;
  total: number;
  pending: number;
  running: number;
  completed: number;
  failed: number;
  cancelled: number;
  preview: boolean;
  localOwner: boolean;
  triggeredBy: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface FleetSyncOperation {
  id: string;
  repoId: string | null;
  repoFullName: string;
  operation: "clone" | "pull" | "fetch" | "push" | "preview";
  status: FleetSyncStatus;
  startedAt: string | null;
  completedAt: string | null;
  durationMs: number | null;
  fromCommit: string | null;
  toCommit: string | null;
  error: string | null;
  errorCode: string | null;
  correlationId: string | null;
  createdAt: string;
}

export interface FleetSyncAdmission {
  sessionId: string;
  targets: Array<{ repoId: string; fullName: string; path: string }>;
}

export interface FleetSyncRecoveryInspection {
  operationId: string;
  sessionId: string | null;
  repoId: string | null;
  repoFullName: string;
  operation: FleetSyncOperation["operation"];
  status: FleetSyncStatus;
  checkoutPath: string | null;
  expectedRevision: string;
  state: "eligible" | "blocked" | "review_required" | "resolved";
  reason: string;
  verification: "processes_absent" | "operator_review_required";
  resolution?: {
    outcome: "success" | "failed";
    reviewedBy: string;
    reviewedAt: string;
    notes: string;
    verification: "processes_absent" | "operator_reviewed";
  };
}

export interface FleetSyncReconciliation {
  expectedRevision: string;
  outcome: "success" | "failed";
  notes: string;
  acknowledgeUnverifiedStop?: true;
}

export interface FleetSyncStartOptions {
  dryRun: boolean;
  parallelism: number;
  timeoutSeconds: number;
  filter?: { repos: string[] };
}

interface FleetSyncPage<T> {
  items: T[];
  total: number;
  hasMore: boolean;
}

export const FLEET_SYNC_PAGE_SIZE = 20;

async function fetchSyncPage<T>(
  endpoint: string,
  signal: AbortSignal,
): Promise<FleetSyncPage<T>> {
  const page = await fetchAPI<{ data: T[]; total: number; hasMore: boolean }>(
    endpoint,
    { signal },
    true,
  );
  return { items: page.data, total: page.total, hasMore: page.hasMore };
}

export function useFleetSyncSessions(options: {
  sessionId?: string;
  offset?: number;
  enabled: boolean;
}) {
  const mockMode = useUiStore((state) => state.mockMode);
  const offset = options.offset ?? 0;
  const params = new URLSearchParams({
    limit: String(FLEET_SYNC_PAGE_SIZE),
    offset: String(offset),
  });
  if (options.sessionId) params.set("sessionId", options.sessionId);
  return useServerQuery({
    queryKey: ["fleet-sync", "sessions", options.sessionId ?? null, offset],
    queryFn: ({ signal }) =>
      fetchSyncPage<FleetSyncSession>(`/sync/sessions?${params}`, signal),
    enabled: options.enabled && !mockMode,
    retry: false,
    refetchInterval: (query) => {
      const sessions = query.state.data?.items;
      if (sessions?.some((session) => session.pending + session.running > 0))
        return 1000;
      return options.sessionId && sessions?.length ? false : 5000;
    },
  });
}

export function useFleetSyncHistory(
  sessionId: string | null,
  offset: number,
  enabled: boolean,
  poll: boolean,
) {
  const mockMode = useUiStore((state) => state.mockMode);
  const params = new URLSearchParams({
    sessionId: sessionId ?? "",
    limit: String(FLEET_SYNC_PAGE_SIZE),
    offset: String(offset),
  });
  return useServerQuery({
    queryKey: ["fleet-sync", "operations", sessionId, offset],
    queryFn: ({ signal }) =>
      fetchSyncPage<FleetSyncOperation>(`/sync/history?${params}`, signal),
    enabled: enabled && !mockMode && !!sessionId,
    retry: false,
    refetchInterval: poll ? 1000 : false,
  });
}

export function useFleetSyncStats(enabled: boolean) {
  const mockMode = useUiStore((state) => state.mockMode);
  return useServerQuery({
    queryKey: ["fleet-sync", "stats"],
    queryFn: ({ signal }) =>
      fetchAPI<{
        total: number;
        success: number;
        failed: number;
        avgDurationMs: number;
      }>("/sync/stats", { signal }),
    enabled: enabled && !mockMode,
    retry: false,
    refetchInterval: 5000,
  });
}

export function useStartFleetSync(enabled: boolean) {
  const mockMode = useUiStore((state) => state.mockMode);
  const client = useQueryClient();
  return useMutation({
    mutationFn: (options: FleetSyncStartOptions) => {
      if (!enabled || mockMode)
        throw new Error("Connect to the live fleet before starting a sync");
      return fetchAPI<FleetSyncAdmission>("/sync", {
        method: "POST",
        body: JSON.stringify(options),
      });
    },
    retry: false,
    onSettled: () => {
      void client.invalidateQueries({ queryKey: ["fleet-sync"] });
    },
  });
}

export function useCancelFleetSync(enabled: boolean) {
  const mockMode = useUiStore((state) => state.mockMode);
  const client = useQueryClient();
  return useMutation({
    mutationFn: (sessionId: string) => {
      if (!enabled || mockMode)
        throw new Error("Connect to the live fleet before cancelling a sync");
      return fetchAPI<{ sessionId: string; cancelled: boolean }>(
        `/sync/${encodeURIComponent(sessionId)}/cancel`,
        { method: "POST" },
      );
    },
    retry: false,
    onSettled: () => {
      void client.invalidateQueries({ queryKey: ["fleet-sync"] });
    },
  });
}

export function useFleetSyncRecovery(operationId: string, enabled: boolean) {
  const mockMode = useUiStore((state) => state.mockMode);
  return useServerQuery({
    queryKey: ["fleet-sync", "recovery", operationId],
    queryFn: ({ signal }) =>
      fetchAPI<FleetSyncRecoveryInspection>(
        `/sync/operations/${encodeURIComponent(operationId)}/recovery`,
        { signal },
      ),
    enabled: enabled && !mockMode,
    retry: false,
    staleTime: 0,
  });
}

export function useReconcileFleetSync(enabled: boolean) {
  const mockMode = useUiStore((state) => state.mockMode);
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({
      operationId,
      ...input
    }: FleetSyncReconciliation & { operationId: string }) => {
      if (!enabled || mockMode)
        throw new Error("Connect to the live fleet before resolving a sync");
      return fetchAPI<FleetSyncRecoveryInspection>(
        `/sync/operations/${encodeURIComponent(operationId)}/reconcile`,
        { method: "POST", body: JSON.stringify(input) },
      );
    },
    retry: false,
    onSettled: () => {
      void client.invalidateQueries({ queryKey: ["fleet-sync"] });
    },
  });
}
