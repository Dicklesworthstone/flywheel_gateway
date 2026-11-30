import { afterEach, describe, expect, it, mock } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { readHealthReport } from "../../lib/health-report";
import { summarizeSlos, useDashboardTelemetry } from "../useDashboardTelemetry";

try {
  GlobalRegistrator.register();
} catch {
  // Shared DOM test environment.
}
const { act, cleanup, renderHook, waitFor } = await import("@testing-library/react");
const originalFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

describe("dashboard telemetry", () => {
  it("uses gateway envelopes and filtered totals, and isolates source failures", async () => {
    let approvalsAvailable = true;
    const fetch = mock(async (input: RequestInfo | URL) => {
      switch (String(input)) {
        case "/api/agents?state=working,thinking,tool_calling&limit=1":
          return Response.json({ data: [{ state: "working" }], total: 64, hasMore: true });
        case "/api/safety/approvals/stats":
          return approvalsAvailable ? Response.json({ data: { pending: 4 } }) : new Response(null, { status: 503 });
        case "/api/metrics":
          return Response.json({ data: { performance: { requestCount: 85, p95ResponseMs: 12 } } });
        case "/api/slo/status":
          return Response.json({ data: [{ sampleCount: 7, burnRate: 2.1, breached: true }, { sampleCount: 0, breached: false, burnRate: 0 }] });
        case "/api/runbooks":
          return Response.json({ data: [], total: 0 });
        case "/api/jobs?status=pending&limit=1":
          return Response.json({ data: [{}], total: 8, hasMore: true });
        case "/api/jobs?status=running&limit=1":
          return Response.json({ data: [{}], total: 5, hasMore: true });
        case "/api/alerts?limit=1":
          return new Response("bad upstream payload");
        default:
          return new Response(null, { status: 403 });
      }
    });
    globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
    const client = new QueryClient();
    const { result } = renderHook(() => useDashboardTelemetry(true), {
      wrapper: ({ children }: { children: ReactNode }) =>
        <QueryClientProvider client={client}>{children}</QueryClientProvider>,
    });
    await waitFor(() => expect(result.current.activeJobs).toBe(13));
    expect(result.current).toMatchObject({
      approvals: 4, executing: 64, alerts: undefined, runbooks: 0,
      metrics: { requests: 85, p95: 12 },
      slo: { configured: 2, observed: 1, breached: 1, maxBurnRate: 2.1 },
    });
    approvalsAvailable = false;
    await act(() => client.invalidateQueries({ queryKey: ["dashboard", "telemetry", "safety/approvals/stats"] }));
    await waitFor(() => expect(result.current.approvals).toBeUndefined());
    expect(result.current.metrics?.requests).toBe(85);
    client.clear();
  });

  it("distinguishes empty and unsampled SLOs from missing evaluations", () => {
    expect(summarizeSlos({ data: [] })?.configured).toBe(0);
    expect(summarizeSlos({ data: [{ sampleCount: 0 }] })?.observed).toBe(0);
    expect(summarizeSlos({ data: [{}] })).toBeUndefined();
  });

  it("preserves completed unhealthy reports and rejects service errors", async () => {
    for (const kind of ["system_snapshot", "safety_posture"] as const) {
      const data = kind === "system_snapshot" ? { summary: { status: "unhealthy" } } : { status: "unhealthy" };
      expect(await readHealthReport(Response.json({ object: kind, data }, { status: 503 }), kind)).toEqual(data);
      await expect(readHealthReport(Response.json({ error: { message: "Maintenance" } }, { status: 503 }), kind)).rejects.toThrow("Maintenance");
    }
  });
});
