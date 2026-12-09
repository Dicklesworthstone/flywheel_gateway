import { afterEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactNode } from "react";
import { VelocityPage } from "../../pages/Velocity";
import {
  type LearningMetrics,
  type StageMetrics,
  type TrendAnalysis,
  useLearningMetrics,
  useStageMetrics,
  useTrendAnalysis,
  useVelocityHistory,
  useVelocityScore,
  type VelocityCoverage,
  type VelocityHistory,
  type VelocityPeriod,
  type VelocityScore,
} from "../useVelocity";

try {
  GlobalRegistrator.register();
} catch {
  // Shared web test DOM.
}
const { act, cleanup, fireEvent, render, renderHook, waitFor } = await import(
  "@testing-library/react"
);
const originalFetch = globalThis.fetch;
const clients = new Set<QueryClient>();
const start = "2030-03-10T00:00:00.000Z";
const end = "2030-03-11T00:00:00.000Z";
const coverage: VelocityCoverage = {
  status: "partial",
  available_weight: 0.2,
  comparison_weight: 0,
  missing_components: [
    "throughput_score",
    "cycle_time_score",
    "learning_rate_score",
    "collaboration_score",
  ],
  baseline: null,
  notes: ["Only retained gateway interactions are included."],
};
const score: VelocityScore = {
  overall_score: 100,
  timestamp: end,
  period: "24h",
  components: {
    throughput_score: null,
    cycle_time_score: null,
    success_rate_score: 100,
    learning_rate_score: null,
    collaboration_score: null,
  },
  trend: "insufficient_data",
  trend_magnitude: null,
  evidence: {
    window_start: start,
    window_end: end,
    completed_interactions: 10,
    successful_interactions: 10,
    failed_interactions: 0,
    duration_samples: 0,
    completed_handoffs: 0,
    throughput_per_day: 10,
    average_success_duration_seconds: null,
    success_rate: 1,
    handoff_success_rate: null,
  },
  coverage,
};
const stages: StageMetrics = {
  period: "24h",
  window_start: start,
  window_end: end,
  notes: ["Planning quality is not instrumented."],
  plan: {
    avg_planning_duration_seconds: null,
    plan_quality_score: null,
    plan_revision_rate: null,
    estimation_accuracy: null,
    complexity_assessment_accuracy: null,
    recorded_changes: 7,
    beads_created: 3,
    beads_closed: 2,
  },
  coordinate: {
    avg_coordination_duration_seconds: 8,
    agent_assignment_efficiency: null,
    resource_contention_rate: null,
    parallel_execution_ratio: null,
    coordination_overhead_percent: null,
    completed_handoffs: 4,
    handoff_success_rate: 0.75,
  },
  execute: {
    avg_execution_duration_seconds: null,
    tool_call_success_rate: null,
    retry_rate: null,
    context_switch_frequency: null,
    execution_efficiency: null,
    completed_interactions: 10,
    interaction_success_rate: 1,
  },
  scan: {
    avg_scan_duration_seconds: null,
    files_scanned_per_second: null,
    issue_detection_rate: null,
    false_positive_rate: null,
    scan_coverage_percent: null,
    completed_scans: 0,
    files_scanned: 0,
    findings_reported: 0,
  },
  remember: {
    avg_remember_duration_seconds: null,
    knowledge_entries_created: null,
    knowledge_retrieval_hit_rate: null,
    knowledge_freshness_score: null,
    cross_agent_sharing_rate: null,
    context_packs_created: 5,
    context_pack_build_seconds: 2,
    memory_pack_rate: 0.4,
    context_attachment_rate: 0.3,
  },
};
const learning: LearningMetrics = {
  period: { start, end },
  comparison_period: { start: "2030-03-09T00:00:00.000Z", end: start },
  sample_size: { current: 10, previous: 0, minimum: 5 },
  notes: ["Matched samples are required for a comparison."],
  improvement_rate: { overall: null, by_agent: {}, by_task_type: {} },
  knowledge_reuse: {
    cache_hit_rate: null,
    similar_task_acceleration: null,
    pattern_recognition_improvement: null,
    context_attachment_rate: 0.3,
  },
  error_reduction: {
    overall_error_rate_trend: null,
    recurring_error_elimination: null,
    novel_error_rate: null,
  },
};
const trends: TrendAnalysis = {
  period: "24h",
  velocity_trend: "insufficient_data",
  trend_magnitude: null,
  confidence: null,
  acceleration_factors: [],
  deceleration_factors: [],
  forecast_7d: null,
  forecast_unavailable_reason:
    "A calibrated velocity forecasting model is not available.",
  recommendations: [],
  coverage,
};
const history: VelocityHistory = {
  period: "30d",
  average: null,
  best: null,
  worst: null,
  notes: ["Unobserved days are gaps, not interpolated scores."],
  points: [
    {
      timestamp: start,
      score: null,
      trend: "insufficient_data",
      available_weight: 0,
      completed_interactions: 0,
      successful_interactions: 0,
    },
    {
      timestamp: end,
      score: 0,
      trend: "insufficient_data",
      available_weight: 0.2,
      completed_interactions: 2,
      successful_interactions: 0,
    },
  ],
};

function gatewayResponse(
  input: RequestInfo | URL,
  overrides: Record<string, unknown> = {},
) {
  const url = new URL(String(input), "http://gateway");
  const route = url.pathname.split("/").at(-1) ?? "";
  const period = url.searchParams.get("period");
  const payloads: Record<string, unknown> = {
    score: { ...score, period },
    stages: { ...stages, period },
    learning,
    trends: { ...trends, period },
    history: { ...history, period },
    ...overrides,
  };
  return Response.json({ data: payloads[route] });
}

function wrapper() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Infinity, refetchOnWindowFocus: false },
    },
  });
  clients.add(client);
  return ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
}

afterEach(() => {
  cleanup();
  for (const client of clients) client.clear();
  clients.clear();
  globalThis.fetch = originalFetch;
});

describe("Live velocity hooks", () => {
  test("preserves unavailable measurements and does not refetch on ordinary rerenders", async () => {
    const fetch = mock(async (input: RequestInfo | URL) =>
      gatewayResponse(input),
    );
    globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
    const view = renderHook(() => useVelocityScore("24h"), {
      wrapper: wrapper(),
    });
    await waitFor(() =>
      expect(view.result.current.data?.overall_score).toBe(100),
    );
    expect(view.result.current.data?.components.cycle_time_score).toBeNull();
    expect(view.result.current.data?.trend).toBe("insufficient_data");
    view.rerender();
    view.rerender();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test("surfaces gateway errors without sample fallback and retries explicitly", async () => {
    let available = false;
    const fetch = mock(async (input: RequestInfo | URL) =>
      available
        ? gatewayResponse(input)
        : Response.json(
            { error: { message: "Usage storage unavailable" } },
            { status: 503 },
          ),
    );
    globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
    const view = renderHook(() => useVelocityScore(), { wrapper: wrapper() });
    await waitFor(() =>
      expect(view.result.current.error?.message).toBe(
        "Usage storage unavailable",
      ),
    );
    expect(view.result.current.data).toBeNull();
    expect(view.result.current.isLoading).toBe(false);
    available = true;
    act(() => view.result.current.refetch());
    await waitFor(() =>
      expect(view.result.current.data?.overall_score).toBe(100),
    );
    expect(view.result.current.error).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  test("rejects empty payloads as unavailable instead of leaving a permanent loading state", async () => {
    globalThis.fetch = mock(async () =>
      Response.json({ data: null }),
    ) as unknown as typeof globalThis.fetch;
    const view = renderHook(() => useVelocityScore(), { wrapper: wrapper() });
    await waitFor(() =>
      expect(view.result.current.error?.message).toBe(
        "Gateway returned no velocity measurements",
      ),
    );
    expect(view.result.current.isLoading).toBe(false);
    expect(view.result.current.data).toBeNull();
  });

  test("aborts superseded requests and ignores a late response from the old period", async () => {
    const pending = new Map<
      string,
      {
        resolve: (response: Response) => void;
        signal: AbortSignal | null | undefined;
      }
    >();
    globalThis.fetch = mock(
      (input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((resolve) => {
          pending.set(String(input), { resolve, signal: init?.signal });
        }),
    ) as unknown as typeof globalThis.fetch;
    const view = renderHook(
      ({ period }: { period: VelocityPeriod }) => useVelocityScore(period),
      {
        initialProps: { period: "24h" as VelocityPeriod },
        wrapper: wrapper(),
      },
    );
    await waitFor(() => expect(pending.size).toBe(1));
    view.rerender({ period: "7d" });
    await waitFor(() => expect(pending.size).toBe(2));
    expect(pending.get("/api/velocity/score?period=24h")?.signal?.aborted).toBe(
      true,
    );
    await act(async () => {
      pending
        .get("/api/velocity/score?period=7d")
        ?.resolve(gatewayResponse("/api/velocity/score?period=7d"));
    });
    await waitFor(() => expect(view.result.current.data?.period).toBe("7d"));
    await act(async () => {
      pending
        .get("/api/velocity/score?period=24h")
        ?.resolve(gatewayResponse("/api/velocity/score?period=24h"));
    });
    expect(view.result.current.data?.period).toBe("7d");
  });

  test("aborts an outstanding request when the consumer unmounts", async () => {
    let signal: AbortSignal | null | undefined;
    globalThis.fetch = mock((_input: RequestInfo | URL, init?: RequestInit) => {
      signal = init?.signal;
      return new Promise<Response>(() => {});
    }) as unknown as typeof globalThis.fetch;
    const view = renderHook(() => useVelocityHistory(), { wrapper: wrapper() });
    await waitFor(() => expect(Boolean(signal)).toBe(true));
    view.unmount();
    expect(signal?.aborted).toBe(true);
  });

  test("passes the requested period to every analytic endpoint", async () => {
    const requested: string[] = [];
    globalThis.fetch = mock(async (input: RequestInfo | URL) => {
      requested.push(String(input));
      return gatewayResponse(input);
    }) as unknown as typeof globalThis.fetch;
    const view = renderHook(
      () => ({
        stages: useStageMetrics("30d"),
        learning: useLearningMetrics("30d"),
        trends: useTrendAnalysis("30d"),
        history: useVelocityHistory("60d"),
      }),
      { wrapper: wrapper() },
    );
    await waitFor(() =>
      expect(Boolean(view.result.current.history.data)).toBe(true),
    );
    expect(requested.sort()).toEqual([
      "/api/velocity/history?period=60d",
      "/api/velocity/learning?period=30d",
      "/api/velocity/stages?period=30d",
      "/api/velocity/trends?period=30d",
    ]);
  });
});

describe("Measured velocity dashboard", () => {
  test("renders an empty score honestly without fabricated success or invalid numbers", async () => {
    globalThis.fetch = mock(async (input: RequestInfo | URL) =>
      gatewayResponse(input, {
        score: {
          ...score,
          overall_score: null,
          components: { ...score.components, success_rate_score: null },
          evidence: {
            ...score.evidence,
            completed_interactions: 0,
            successful_interactions: 0,
            success_rate: null,
          },
          coverage: { ...coverage, available_weight: 0, status: "unavailable" },
        },
      }),
    ) as unknown as typeof globalThis.fetch;
    const view = render(createElement(VelocityPage), { wrapper: wrapper() });
    await waitFor(() =>
      expect(
        view.container.textContent?.includes("Measurement coverage: 0%"),
      ).toBe(true),
    );
    expect(view.container.textContent).toContain("Not measured");
    expect(view.container.textContent).toContain("Insufficient data");
    expect(view.container.textContent).not.toContain("NaN");
    expect(view.container.textContent).not.toContain("Infinity");
  });

  test("keeps period selection across tabs and renders measured counts, missing comparisons, and forecast reasons", async () => {
    const requested: string[] = [];
    globalThis.fetch = mock(async (input: RequestInfo | URL) => {
      requested.push(String(input));
      return gatewayResponse(input);
    }) as unknown as typeof globalThis.fetch;
    const view = render(createElement(VelocityPage), { wrapper: wrapper() });
    await waitFor(() =>
      expect(
        view.container.textContent?.includes("Measurement coverage: 20%"),
      ).toBe(true),
    );
    fireEvent.click(view.getByRole("button", { name: "7d", exact: true }));
    fireEvent.click(view.getByRole("button", { name: "Stages", exact: true }));
    await waitFor(() =>
      expect(
        view.container.textContent?.includes("Recorded stage activity"),
      ).toBe(true),
    );
    expect(view.container.textContent).toContain("Beads created");
    expect(view.container.textContent).toContain("Context packs created");
    expect(view.container.textContent).toContain(
      "Planning quality is not instrumented.",
    );
    expect(requested).toContain("/api/velocity/stages?period=7d");

    fireEvent.click(
      view.getByRole("button", { name: "Learning", exact: true }),
    );
    await waitFor(() =>
      expect(view.container.textContent?.includes("Comparison evidence")).toBe(
        true,
      ),
    );
    expect(view.container.textContent).toContain(
      "No agents have enough comparable duration samples.",
    );
    expect(view.container.textContent).toContain("Insufficient data");
    expect(requested).toContain("/api/velocity/learning?period=7d");

    fireEvent.click(view.getByRole("button", { name: "Trends", exact: true }));
    await waitFor(() =>
      expect(
        view.container.textContent?.includes(
          trends.forecast_unavailable_reason,
        ),
      ).toBe(true),
    );
    expect(view.container.textContent).toContain("Unavailable");
    expect(view.container.textContent).not.toContain("NaN");
    expect(requested).toContain("/api/velocity/trends?period=7d");
    expect(
      view
        .getByRole("button", { name: "7d", exact: true })
        .getAttribute("aria-pressed"),
    ).toBe("true");
  });

  test("history distinguishes UTC gaps from a measured zero and includes coverage in accessible labels", async () => {
    globalThis.fetch = mock(async (input: RequestInfo | URL) =>
      gatewayResponse(input),
    ) as unknown as typeof globalThis.fetch;
    const view = render(createElement(VelocityPage), { wrapper: wrapper() });
    fireEvent.click(view.getByRole("button", { name: "History", exact: true }));
    await waitFor(() =>
      expect(
        view.container.textContent?.includes("Daily UTC measurements"),
      ).toBe(true),
    );
    const labels = view
      .getAllByRole("img")
      .map((node) => node.getAttribute("aria-label"));
    expect(labels).toEqual([
      "Mar 10 UTC: Not measured; 0% coverage; 0 completed interactions",
      "Mar 11 UTC: score 0; 20% coverage; 2 completed interactions",
    ]);
    expect(view.container.innerHTML).not.toContain("NaN");
    expect(view.container.innerHTML).not.toContain("Infinity");
  });

  test("history without any measured days renders nullable summaries safely", async () => {
    globalThis.fetch = mock(async (input: RequestInfo | URL) =>
      gatewayResponse(input, {
        history: {
          ...history,
          points: [history.points[0]],
          average: null,
          best: null,
          worst: null,
        },
      }),
    ) as unknown as typeof globalThis.fetch;
    const view = render(createElement(VelocityPage), { wrapper: wrapper() });
    fireEvent.click(view.getByRole("button", { name: "History", exact: true }));
    await waitFor(() =>
      expect(view.container.textContent?.includes("Best Day")).toBe(true),
    );
    expect(view.container.textContent?.match(/Not measured/g)?.length).toBe(3);
    expect(view.container.innerHTML).not.toContain("NaN");
  });

  test("shows a failed live request and a working retry action", async () => {
    let available = false;
    globalThis.fetch = mock(async (input: RequestInfo | URL) =>
      String(input).includes("/score?") && !available
        ? Response.json(
            { error: { message: "Storage is offline" } },
            { status: 503 },
          )
        : gatewayResponse(input),
    ) as unknown as typeof globalThis.fetch;
    const view = render(createElement(VelocityPage), { wrapper: wrapper() });
    await waitFor(() =>
      expect(view.container.textContent?.includes("Storage is offline")).toBe(
        true,
      ),
    );
    expect(view.container.textContent).toContain(
      "Could not load velocity data",
    );
    available = true;
    fireEvent.click(view.getByRole("button", { name: "Retry", exact: true }));
    await waitFor(() =>
      expect(view.container.textContent?.includes("Observed activity")).toBe(
        true,
      ),
    );
    expect(view.container.textContent).not.toContain("Storage is offline");
  });
});
