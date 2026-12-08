import type { ReactNode } from "react";
import { SafetyPosturePanel } from "../components/dashboard/SafetyPosturePanel";
import { SloManagementPanel } from "../components/dashboard/SloManagementPanel";
import { SnapshotSummaryPanel } from "../components/dashboard/SnapshotSummaryPanel";
import { StatusPill, type Tone } from "../components/ui/StatusPill";
import { useDashboardTelemetry } from "../hooks/useDashboardTelemetry";
import { useSnapshot } from "../hooks/useSnapshot";
import { mockAgents, mockMetrics } from "../lib/mock-data";
import { useUiStore } from "../stores/ui";

const missing = "Unavailable";

function MetricCard({
  title,
  badge,
  tone = "muted",
  children,
  detail,
}: {
  title: string;
  badge?: string;
  tone?: Tone;
  children: ReactNode;
  detail: string;
}) {
  return (
    <div className="card card--compact">
      <div className="card__header">
        <div className="eyebrow">{title}</div>
        {badge && <StatusPill tone={tone}>{badge}</StatusPill>}
      </div>
      <h4>{children}</h4>
      <p className="muted">{detail}</p>
    </div>
  );
}

export function DashboardPage() {
  const mockMode = useUiStore((state) => state.mockMode);
  const snapshot = useSnapshot({ pollingInterval: 30_000 });
  const live = useDashboardTelemetry(!mockMode);
  const ready = mockMode
    ? mockAgents.filter((agent) => agent.status === "ready").length
    : live.ready;
  const executing = mockMode
    ? mockAgents.filter((agent) => agent.status === "executing").length
    : live.executing;
  const beads =
    snapshot.usingMockData === mockMode && snapshot.data?.beads.bvAvailable
      ? snapshot.data.beads.statusCounts
      : undefined;
  const approvals = mockMode ? 0 : live.approvals;
  const mode = mockMode ? "running" : live.maintenance;
  const runbooks = mockMode ? 6 : live.runbooks;
  const alerts = mockMode ? 0 : live.alerts;
  const daemons = mockMode ? { running: 3, total: 3 } : live.daemons;
  const activeJobs = mockMode ? 0 : live.activeJobs;
  const jobs = mockMode ? 4 : live.jobs;
  const slo = mockMode
    ? { configured: 2, observed: 2, breached: 0, maxBurnRate: 0.2 }
    : live.slo;
  const sloStatus = !slo
    ? missing
    : !slo.configured
      ? "No SLOs"
      : !slo.observed
        ? "No samples"
        : slo.breached
          ? "Burn alert"
          : slo.observed < slo.configured
            ? "Partial coverage"
            : "Within budget";
  const pt = mockMode ? true : live.pt;
  const metrics = mockMode
    ? { requests: 1024, p95: mockMetrics.wsLatencyMs }
    : live.metrics;
  const webhooks = mockMode ? 2 : live.webhooks;
  const replay = mockMode ? 128 : live.events;
  const sources = [
    ready,
    executing,
    approvals,
    mode,
    runbooks,
    alerts,
    daemons,
    jobs,
    activeJobs,
    slo,
    pt,
    metrics?.requests,
    webhooks,
    replay,
    beads,
  ];
  const available = sources.filter((source) => source !== undefined).length;

  return (
    <div className="page">
      <section style={{ marginBottom: "24px" }}>
        <SnapshotSummaryPanel snapshot={snapshot} />
      </section>

      <section className="grid grid--2">
        <div className="card">
          <div className="card__header">
            <h3>Live agents</h3>
            <StatusPill tone={executing === undefined ? "muted" : "positive"}>
              {executing ?? "—"} executing
            </StatusPill>
          </div>
          <p className="metric">
            {ready !== undefined && executing !== undefined
              ? ready + executing
              : missing}
          </p>
          <p className="muted">
            Idle, thinking, working and calling tools across all pools.
          </p>
        </div>
        <div className="card">
          <div className="card__header">
            <h3>Workstream</h3>
            <StatusPill tone={beads ? "info" : "muted"}>
              {beads?.total ?? "—"} tracked
            </StatusPill>
          </div>
          <p className="metric">{beads?.inProgress ?? missing}</p>
          <p className="muted">Beads currently in progress.</p>
        </div>
      </section>

      <section className="grid grid--3">
        <MetricCard
          title="API latency"
          detail="95th percentile of gateway HTTP request duration."
        >
          {metrics?.p95 === undefined
            ? missing
            : metrics.requests === 0
              ? "No requests"
              : `${metrics.p95} ms`}
        </MetricCard>
        <MetricCard
          title="Last metrics update"
          detail="Last successful HTTP metrics refresh."
        >
          {mockMode
            ? mockMetrics.lastAudit
            : live.lastMetricsAt
              ? new Date(live.lastMetricsAt).toLocaleTimeString()
              : missing}
        </MetricCard>
        <MetricCard
          title="Data Source"
          detail={
            mockMode
              ? "Example telemetry is enabled in settings."
              : `${available} of ${sources.length} operational readings available.`
          }
        >
          {mockMode
            ? "Mock-first"
            : available === sources.length
              ? "Live Gateway"
              : available
                ? "Partial telemetry"
                : live.loading
                  ? "Loading"
                  : missing}
        </MetricCard>
      </section>

      <section className="grid grid--3" style={{ marginTop: "24px" }}>
        <MetricCard
          title="SLO Error Budget"
          badge={sloStatus}
          tone={
            slo?.breached
              ? "danger"
              : sloStatus === "Within budget"
                ? "positive"
                : "muted"
          }
          detail={
            slo
              ? `${slo.observed} of ${slo.configured} configured SLOs have samples.`
              : "Latency SLO evaluations."
          }
        >
          {slo?.observed ? `${slo.maxBurnRate}× peak burn rate` : "—"}
        </MetricCard>
        <MetricCard
          title="Safety Approvals Queue"
          badge={approvals === undefined ? missing : `${approvals} pending`}
          tone={
            approvals === undefined
              ? "muted"
              : approvals
                ? "warning"
                : "positive"
          }
          detail="Requests awaiting a safety decision."
        >
          {approvals === undefined
            ? "—"
            : approvals === 0
              ? "Clear"
              : `${approvals} awaiting`}
        </MetricCard>
        <MetricCard
          title="Gateway Mode & Runbooks"
          badge={mode ?? missing}
          tone={
            mode === undefined
              ? "muted"
              : mode === "running"
                ? "positive"
                : "warning"
          }
          detail="Configured remediation runbooks."
        >
          {runbooks === undefined ? missing : `${runbooks} runbooks`}
        </MetricCard>
      </section>
      <section className="grid grid--3" style={{ marginTop: "24px" }}>
        <MetricCard
          title="System Alerts"
          badge={alerts === undefined ? missing : `${alerts} active`}
          tone={
            alerts === undefined ? "muted" : alerts ? "warning" : "positive"
          }
          detail="Active alerts across the gateway."
        >
          {alerts === undefined
            ? "—"
            : alerts
              ? `${alerts} firing`
              : "All Clear"}
        </MetricCard>
        <MetricCard
          title="Process Supervisor"
          badge={
            daemons ? `${daemons.running}/${daemons.total} daemons` : missing
          }
          tone={
            daemons?.total
              ? daemons.running === daemons.total
                ? "positive"
                : "warning"
              : "muted"
          }
          detail="Managed background daemons."
        >
          {daemons
            ? daemons.total
              ? `${daemons.running} running`
              : "Standby"
            : "—"}
        </MetricCard>
        <MetricCard
          title="Background Jobs"
          badge={activeJobs === undefined ? missing : `${activeJobs} active`}
          tone={activeJobs ? "info" : "muted"}
          detail="Pending and running jobs across all pages."
        >
          {jobs === undefined ? missing : `${jobs} jobs tracked`}
        </MetricCard>
      </section>
      <section className="grid grid--3" style={{ marginTop: "24px" }}>
        <MetricCard
          title="Metrics & Event Stream"
          badge={webhooks === undefined ? missing : `${webhooks} webhooks`}
          detail="Gateway HTTP requests and registered webhooks."
        >
          {metrics?.requests === undefined
            ? missing
            : `${metrics.requests} requests`}
        </MetricCard>
        <MetricCard
          title="Process Triage (pt)"
          badge={pt === undefined ? missing : pt ? "available" : "standby"}
          tone={pt ? "positive" : "muted"}
          detail="Process triage CLI availability."
        >
          {pt === undefined ? "—" : pt ? "Ready" : "CLI Optional"}
        </MetricCard>
        <MetricCard
          title="WS Event Replay Buffer"
          detail="Events retained in the gateway replay log."
        >
          {replay === undefined ? missing : `${replay} events`}
        </MetricCard>
      </section>
      <section style={{ marginTop: "24px" }}>
        <SloManagementPanel />
      </section>
      <section style={{ marginTop: "24px" }}>
        <SafetyPosturePanel />
      </section>
    </div>
  );
}
