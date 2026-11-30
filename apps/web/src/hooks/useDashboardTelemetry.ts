import { useQuery } from "@tanstack/react-query";

interface Envelope {
  data: unknown;
  total?: number;
  hasMore?: boolean;
}

function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function total(response: Envelope) {
  if (!Array.isArray(response.data)) return undefined;
  return (
    count(response.total) ??
    (response.hasMore ? undefined : response.data.length)
  );
}

function useMetric<T>(
  path: string,
  live: boolean,
  select: (envelope: Envelope) => T,
) {
  return useQuery({
    queryKey: ["dashboard", "telemetry", path],
    enabled: live,
    queryFn: async ({ signal }): Promise<Envelope> => {
      const response = await fetch(`/api/${path}`, { signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const envelope = await response.json();
      if (!envelope || !("data" in envelope))
        throw new Error("Missing gateway data");
      return envelope;
    },
    select,
    retry: false,
    staleTime: 15_000,
    refetchInterval: live ? 30_000 : false,
  });
}

export function summarizeSlos({ data }: Envelope) {
  if (!Array.isArray(data)) return undefined;
  const samples = data.map(object);
  if (samples.some((s) => count(s["sampleCount"]) === undefined))
    return undefined;
  const observed = samples.filter((s) => Number(s["sampleCount"]) > 0);
  if (
    observed.some(
      (s) =>
        typeof s["breached"] !== "boolean" ||
        count(s["burnRate"]) === undefined,
    )
  )
    return undefined;
  return {
    configured: samples.length,
    observed: observed.length,
    breached: observed.filter((s) => s["breached"]).length,
    maxBurnRate: observed.reduce(
      (max, s) => Math.max(max, Number(s["burnRate"])),
      0,
    ),
  };
}

export function useDashboardTelemetry(live: boolean) {
  const ready = useMetric("agents?state=idle&limit=1", live, total);
  const executing = useMetric(
    "agents?state=working,thinking,tool_calling&limit=1",
    live,
    total,
  );
  const slo = useMetric("slo/status", live, summarizeSlos);
  const maintenance = useMetric("system/maintenance", live, ({ data }) => {
    const mode = object(data)["mode"];
    return typeof mode === "string" ? mode : undefined;
  });
  const approvals = useMetric("safety/approvals/stats", live, ({ data }) =>
    count(object(data)["pending"]),
  );
  const runbooks = useMetric("runbooks", live, total);
  const alerts = useMetric("alerts?limit=1", live, total);
  const daemons = useMetric("supervisor/status", live, ({ data }) => {
    if (
      !Array.isArray(data) ||
      data.some((d) => typeof object(d)["status"] !== "string")
    )
      return undefined;
    return {
      total: data.length,
      running: data.filter((d) => d.status === "running").length,
    };
  });
  const jobs = useMetric("jobs?limit=1", live, total);
  const pendingJobs = useMetric("jobs?status=pending&limit=1", live, total);
  const runningJobs = useMetric("jobs?status=running&limit=1", live, total);
  const webhooks = useMetric("events/subscriptions", live, total);
  const pt = useMetric("processes/status", live, ({ data }) => {
    const available = object(data)["available"];
    return typeof available === "boolean" ? available : undefined;
  });
  const events = useMetric("ws-replay/stats", live, ({ data }) =>
    count(object(data)["totalEvents"]),
  );
  const metrics = useMetric("metrics", live, ({ data }) => {
    const perf = object(object(data)["performance"]);
    return {
      requests: count(perf["requestCount"]),
      p95: count(perf["p95ResponseMs"]),
    };
  });
  // React Query retains the last success after a failed background refresh.
  // A failed safety or approval check must not continue to read "Clear".
  const value = <T>(q: { isError: boolean; data: T | undefined }) =>
    q.isError ? undefined : q.data;
  const pending = value(pendingJobs);
  const running = value(runningJobs);
  return {
    ready: value(ready),
    executing: value(executing),
    slo: value(slo),
    maintenance: value(maintenance),
    approvals: value(approvals),
    runbooks: value(runbooks),
    alerts: value(alerts),
    daemons: value(daemons),
    jobs: value(jobs),
    activeJobs:
      pending !== undefined && running !== undefined
        ? pending + running
        : undefined,
    webhooks: value(webhooks),
    pt: value(pt),
    events: value(events),
    metrics: value(metrics),
    lastMetricsAt: metrics.isSuccess ? metrics.dataUpdatedAt : undefined,
    loading: metrics.isLoading,
  };
}
