/**
 * Velocity Dashboard hooks for API integration.
 *
 * Provides hooks for fetching Flywheel velocity scores, stage metrics,
 * learning rates, trend analysis, and historical data. The velocity score
 * measures how well the Flywheel ecosystem is accelerating over time.
 */

import type {
  LearningMetrics,
  StageMetrics,
  TrendAnalysis,
  VelocityHistory,
  VelocityHistoryPeriod,
  VelocityPeriod,
  VelocityScore,
} from "@flywheel/shared";
import { useQuery as useGatewayQuery } from "@tanstack/react-query";

// ============================================================================
// Types
// ============================================================================

export type {
  LearningMetrics,
  StageMetrics,
  TrendAnalysis,
  TrendRecommendation,
  VelocityComponents,
  VelocityCoverage,
  VelocityHistory,
  VelocityHistoryPeriod,
  VelocityHistoryPoint,
  VelocityPeriod,
  VelocityScore,
  VelocityTrend,
} from "@flywheel/shared";

// ============================================================================
// API Client
// ============================================================================

const API_BASE = "/api/velocity";

async function fetchAPI<T>(endpoint: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(`${API_BASE}${endpoint}`, {
    headers: { Accept: "application/json" },
    signal,
  });

  if (!response.ok) {
    const error = await response
      .json()
      .catch(() => ({ message: "Request failed" }));
    throw new Error(
      error?.error?.message || error?.message || `HTTP ${response.status}`,
    );
  }

  const json = await response.json();
  const data = json && Object.hasOwn(json, "data") ? json.data : json;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("Gateway returned no velocity measurements");
  }
  return data as T;
}

// ============================================================================
// Query Hooks
// ============================================================================

interface UseQueryResult<T> {
  data: T | null;
  isLoading: boolean;
  error: Error | null;
  refetch: () => void;
}

function useQuery<T>(endpoint: string): UseQueryResult<T> {
  const query = useGatewayQuery({
    queryKey: ["velocity", endpoint],
    queryFn: ({ signal }) => fetchAPI<T>(endpoint, signal),
    staleTime: 30_000,
    retry: false,
  });

  return {
    // A refresh failure is visible even if React Query retains cached data.
    data: query.error ? null : (query.data ?? null),
    isLoading: query.isPending || (query.isFetching && !query.data),
    error: query.error,
    refetch: () => {
      void query.refetch();
    },
  };
}

/**
 * Hook to fetch the current velocity score.
 */
export function useVelocityScore(
  period: VelocityPeriod = "24h",
): UseQueryResult<VelocityScore> {
  return useQuery(`/score?period=${period}`);
}

/**
 * Hook to fetch per-stage metrics.
 */
export function useStageMetrics(
  period: VelocityPeriod = "24h",
): UseQueryResult<StageMetrics> {
  return useQuery(`/stages?period=${period}`);
}

/**
 * Hook to fetch learning metrics.
 */
export function useLearningMetrics(
  period: VelocityPeriod = "7d",
): UseQueryResult<LearningMetrics> {
  return useQuery(`/learning?period=${period}`);
}

/**
 * Hook to fetch trend analysis.
 */
export function useTrendAnalysis(
  period: VelocityPeriod = "24h",
): UseQueryResult<TrendAnalysis> {
  return useQuery(`/trends?period=${period}`);
}

/**
 * Hook to fetch velocity history.
 */
export function useVelocityHistory(
  period: VelocityHistoryPeriod = "30d",
): UseQueryResult<VelocityHistory> {
  return useQuery(`/history?period=${period}`);
}
