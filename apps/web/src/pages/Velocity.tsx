/**
 * Flywheel Velocity Dashboard Page.
 *
 * Provides a comprehensive view of the Flywheel ecosystem's velocity:
 * - Overall velocity score (0-100)
 * - Per-stage metrics (Plan, Coordinate, Execute, Scan, Remember)
 * - Learning rate tracking
 * - Trend analysis and forecasting
 * - Historical velocity comparison
 */

import {
  Activity,
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Brain,
  CheckCircle2,
  Clock,
  GitBranch,
  Lightbulb,
  Minus,
  RefreshCw,
  Search,
  Target,
  TrendingDown,
  TrendingUp,
  Users,
  Zap,
} from "lucide-react";
import { useEffect, useState } from "react";
import {
  type TrendRecommendation,
  useLearningMetrics,
  useStageMetrics,
  useTrendAnalysis,
  useVelocityHistory,
  useVelocityScore,
  type VelocityCoverage,
  type VelocityPeriod,
  type VelocityTrend,
} from "../hooks/useVelocity";
import {
  getPerformanceMonitor,
  type PerformanceMetrics,
} from "../lib/performance/monitor";

// ============================================================================
// Tab Types
// ============================================================================

type TabId = "overview" | "stages" | "learning" | "trends" | "history";

interface Tab {
  id: TabId;
  label: string;
}

const tabs: Tab[] = [
  { id: "overview", label: "Overview" },
  { id: "stages", label: "Stages" },
  { id: "learning", label: "Learning" },
  { id: "trends", label: "Trends" },
  { id: "history", label: "History" },
];

// ============================================================================
// Helper Functions
// ============================================================================

function formatDate(dateString: string): string {
  const date = new Date(dateString);
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

function formatPercent(value: number | null): string {
  if (value === null) return "Not measured";
  return `${Math.round(value * 100)}%`;
}

function formatDuration(seconds: number | null): string {
  if (seconds === null) return "Not measured";
  if (seconds < 60) return `${Math.round(seconds)}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  return `${Math.round(seconds / 3600)}h`;
}

function getTrendIcon(trend: VelocityTrend) {
  switch (trend) {
    case "accelerating":
      return <TrendingUp size={16} style={{ color: "var(--positive)" }} />;
    case "decelerating":
      return <TrendingDown size={16} style={{ color: "var(--danger)" }} />;
    default:
      return <Minus size={16} style={{ color: "var(--muted)" }} />;
  }
}

function getTrendColor(trend: VelocityTrend): string {
  switch (trend) {
    case "accelerating":
      return "var(--positive)";
    case "decelerating":
      return "var(--danger)";
    default:
      return "var(--muted)";
  }
}

function getScoreColor(score: number | null): string {
  if (score === null) return "var(--muted)";
  if (score >= 80) return "var(--positive)";
  if (score >= 60) return "var(--warning)";
  return "var(--danger)";
}

function formatNumber(value: number | null): string {
  return value === null ? "Not measured" : value.toLocaleString();
}

function formatChange(value: number | null, unit = "%"): string {
  if (value === null) return "Insufficient data";
  return `${value > 0 ? "+" : ""}${value.toFixed(1)}${unit}`;
}

function formatTrend(trend: VelocityTrend): string {
  return trend === "insufficient_data" ? "Insufficient data" : trend;
}

function DataState({
  loading,
  error,
  label,
  retry,
}: {
  loading: boolean;
  error: Error | null;
  label: string;
  retry: () => void;
}) {
  if (loading && !error) {
    return (
      <output className="loading-state">
        <RefreshCw className="spin" size={24} />
        <span>Loading {label}...</span>
      </output>
    );
  }
  return (
    <div className="card" role="alert">
      <h3>Could not load {label}</h3>
      <p>{error?.message ?? "The gateway returned no measurements."}</p>
      <button type="button" className="btn btn--secondary" onClick={retry}>
        Retry
      </button>
    </div>
  );
}

function MeasurementNotes({ notes }: { notes: string[] }) {
  if (notes.length === 0) return null;
  return (
    <ul className="muted" style={{ margin: "8px 0", paddingLeft: "20px" }}>
      {notes.map((note) => (
        <li key={note}>{note}</li>
      ))}
    </ul>
  );
}

function CoverageSummary({ coverage }: { coverage: VelocityCoverage }) {
  return (
    <section className="card" aria-label="Measurement coverage">
      <h3>Measurement coverage: {formatPercent(coverage.available_weight)}</h3>
      <p className="muted">
        The composite uses available measurements with their weights
        renormalized. Missing components are shown as not measured. Trend
        comparisons use the same components in both periods (
        {formatPercent(coverage.comparison_weight)} of planned weight).
      </p>
      {coverage.baseline ? (
        <p className="muted">
          Baseline: {formatDate(coverage.baseline.start)}–
          {formatDate(coverage.baseline.end)} UTC
          {coverage.baseline.mature ? " (complete)" : " (still collecting)"}.
        </p>
      ) : (
        <p className="muted">A historical baseline is not yet available.</p>
      )}
      <MeasurementNotes notes={coverage.notes} />
    </section>
  );
}

function getRecommendationIcon(type: TrendRecommendation["type"]) {
  switch (type) {
    case "optimization":
      return <Zap size={16} style={{ color: "var(--primary)" }} />;
    case "warning":
      return <AlertTriangle size={16} style={{ color: "var(--warning)" }} />;
    case "insight":
      return <Lightbulb size={16} style={{ color: "var(--info)" }} />;
  }
}

// ============================================================================
// Velocity Gauge Component
// ============================================================================

interface VelocityGaugeProps {
  score: number | null;
  trend: VelocityTrend;
  trendMagnitude: number | null;
  period: VelocityPeriod;
}

function VelocityGauge({
  score,
  trend,
  trendMagnitude,
  period,
}: VelocityGaugeProps) {
  const circumference = 2 * Math.PI * 90;
  const strokeDashoffset = circumference - ((score ?? 0) / 100) * circumference;

  return (
    <div className="card" style={{ textAlign: "center", padding: "32px" }}>
      <div
        style={{
          position: "relative",
          width: "200px",
          height: "200px",
          margin: "0 auto",
        }}
      >
        <svg width="200" height="200" viewBox="0 0 200 200" aria-hidden="true">
          {/* Background circle */}
          <circle
            cx="100"
            cy="100"
            r="90"
            fill="none"
            stroke="var(--surface-elevated)"
            strokeWidth="12"
          />
          {/* Progress circle */}
          <circle
            cx="100"
            cy="100"
            r="90"
            fill="none"
            stroke={getScoreColor(score)}
            strokeWidth="12"
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={strokeDashoffset}
            transform="rotate(-90 100 100)"
            style={{ transition: "stroke-dashoffset 0.5s ease-out" }}
          />
        </svg>
        <div
          style={{
            position: "absolute",
            top: "50%",
            left: "50%",
            transform: "translate(-50%, -50%)",
            textAlign: "center",
          }}
        >
          <div
            style={{
              fontSize: score === null ? "24px" : "48px",
              fontWeight: 700,
              color: getScoreColor(score),
            }}
          >
            {score ?? "Not measured"}
          </div>
          <div className="muted">Velocity Score</div>
        </div>
      </div>

      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          gap: "8px",
          marginTop: "16px",
        }}
      >
        {getTrendIcon(trend)}
        <span style={{ color: getTrendColor(trend), fontWeight: 600 }}>
          {formatChange(trendMagnitude)}
        </span>
        <span className="muted">vs previous {period}</span>
      </div>
    </div>
  );
}

// ============================================================================
// Component Score Card
// ============================================================================

interface ComponentScoreCardProps {
  label: string;
  score: number | null;
  weight: string;
  icon: React.ReactNode;
}

function ComponentScoreCard({
  label,
  score,
  weight,
  icon,
}: ComponentScoreCardProps) {
  return (
    <div className="card card--compact">
      <div className="card__header">
        <span className="eyebrow">{label}</span>
        {icon}
      </div>
      <div style={{ display: "flex", alignItems: "baseline", gap: "8px" }}>
        <span className="metric">{score ?? "Not measured"}</span>
        {score !== null && <span className="muted">/ 100</span>}
      </div>
      <div
        style={{
          height: "4px",
          backgroundColor: "var(--surface-elevated)",
          borderRadius: "2px",
          marginTop: "8px",
        }}
      >
        <div
          style={{
            height: "100%",
            width: `${score ?? 0}%`,
            backgroundColor: getScoreColor(score),
            borderRadius: "2px",
            transition: "width 0.3s ease-out",
          }}
        />
      </div>
      <div className="muted" style={{ marginTop: "4px", fontSize: "12px" }}>
        Weight: {weight}
      </div>
    </div>
  );
}

// ============================================================================
// Overview Tab
// ============================================================================

function OverviewTab({ period }: { period: VelocityPeriod }) {
  const {
    data: velocityScore,
    isLoading,
    error,
    refetch,
  } = useVelocityScore(period);
  const trends = useTrendAnalysis(period);
  const trendData = trends.data;

  if (error || isLoading || !velocityScore) {
    return (
      <DataState
        loading={isLoading}
        error={error}
        label="velocity data"
        retry={refetch}
      />
    );
  }

  const { components } = velocityScore;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "24px" }}>
      <div
        style={{
          display: "grid",
          gridTemplateColumns:
            "repeat(auto-fit, minmax(min(100%, 280px), 1fr))",
          gap: "24px",
        }}
      >
        <VelocityGauge
          score={velocityScore.overall_score}
          trend={velocityScore.trend}
          trendMagnitude={velocityScore.trend_magnitude}
          period={period}
        />

        <div className="card">
          <div className="card__header">
            <h3>Component Scores</h3>
          </div>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))",
              gap: "16px",
              marginTop: "16px",
            }}
          >
            <ComponentScoreCard
              label="Throughput"
              score={components.throughput_score}
              weight="25%"
              icon={<Activity size={16} />}
            />
            <ComponentScoreCard
              label="Cycle Time"
              score={components.cycle_time_score}
              weight="25%"
              icon={<Clock size={16} />}
            />
            <ComponentScoreCard
              label="Success Rate"
              score={components.success_rate_score}
              weight="20%"
              icon={<CheckCircle2 size={16} />}
            />
            <ComponentScoreCard
              label="Learning Rate"
              score={components.learning_rate_score}
              weight="20%"
              icon={<Brain size={16} />}
            />
            <ComponentScoreCard
              label="Collaboration"
              score={components.collaboration_score}
              weight="10%"
              icon={<Users size={16} />}
            />
          </div>
        </div>
      </div>

      <CoverageSummary coverage={velocityScore.coverage} />
      <div className="card">
        <h3>Observed activity</h3>
        <p className="muted">
          {velocityScore.evidence.window_start} to{" "}
          {velocityScore.evidence.window_end} (UTC). Interaction results are
          counted when they complete.
        </p>
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
            gap: "16px",
          }}
        >
          <div>
            <div className="eyebrow">Completed interactions</div>
            <div className="metric">
              {formatNumber(velocityScore.evidence.completed_interactions)}
            </div>
          </div>
          <div>
            <div className="eyebrow">Successful interactions</div>
            <div className="metric">
              {formatNumber(velocityScore.evidence.successful_interactions)}
            </div>
          </div>
          <div>
            <div className="eyebrow">Success rate</div>
            <div className="metric">
              {formatPercent(velocityScore.evidence.success_rate)}
            </div>
          </div>
          <div>
            <div className="eyebrow">Completed handoffs</div>
            <div className="metric">
              {formatNumber(velocityScore.evidence.completed_handoffs)}
            </div>
          </div>
        </div>
      </div>
      {trends.error && (
        <DataState
          loading={false}
          error={trends.error}
          label="recommendations"
          retry={trends.refetch}
        />
      )}
      {trendData && trendData.recommendations.length > 0 && (
        <div className="card">
          <div className="card__header">
            <h3>Recommendations</h3>
          </div>
          <div
            style={{ display: "flex", flexDirection: "column", gap: "12px" }}
          >
            {trendData.recommendations.slice(0, 3).map((rec) => (
              <div
                key={rec.id}
                style={{
                  display: "flex",
                  alignItems: "flex-start",
                  gap: "12px",
                  padding: "12px",
                  backgroundColor: "var(--surface-elevated)",
                  borderRadius: "8px",
                }}
              >
                {getRecommendationIcon(rec.type)}
                <div style={{ flex: 1 }}>
                  <div style={{ fontWeight: 600 }}>{rec.title}</div>
                  <div className="muted" style={{ fontSize: "14px" }}>
                    {rec.description}
                  </div>
                </div>
                {rec.stage && (
                  <span
                    style={{
                      padding: "2px 8px",
                      backgroundColor: "var(--surface)",
                      borderRadius: "4px",
                      fontSize: "12px",
                    }}
                  >
                    {rec.stage}
                  </span>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ============================================================================
// Stage Performance Card
// ============================================================================

interface StageCardProps {
  name: string;
  icon: React.ReactNode;
  metrics: { label: string; value: string; score?: number | null }[];
  color: string;
}

function StageCard({ name, icon, metrics, color }: StageCardProps) {
  return (
    <div className="card">
      <div className="card__header">
        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          <span style={{ color }}>{icon}</span>
          <h3>{name}</h3>
        </div>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
        {metrics.map((m) => (
          <div
            key={m.label}
            style={{ display: "flex", justifyContent: "space-between" }}
          >
            <span className="muted">{m.label}</span>
            <span
              style={{
                fontWeight: 600,
                color:
                  m.score !== undefined && m.score !== null
                    ? getScoreColor(m.score * 100)
                    : undefined,
              }}
            >
              {m.value}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

// ============================================================================
// Stages Tab
// ============================================================================

function StagesTab({ period }: { period: VelocityPeriod }) {
  const {
    data: stageMetrics,
    isLoading,
    error,
    refetch,
  } = useStageMetrics(period);

  if (error || isLoading || !stageMetrics) {
    return (
      <DataState
        loading={isLoading}
        error={error}
        label="stage metrics"
        retry={refetch}
      />
    );
  }

  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 280px), 1fr))",
        gap: "16px",
      }}
    >
      <div className="card" style={{ gridColumn: "1 / -1" }}>
        <h3>Recorded stage activity</h3>
        <p className="muted">
          {stageMetrics.window_start} to {stageMetrics.window_end} (UTC).
        </p>
        <MeasurementNotes notes={stageMetrics.notes} />
      </div>
      <StageCard
        name="Plan"
        icon={<Target size={20} />}
        color="var(--primary)"
        metrics={[
          {
            label: "Recorded bead changes",
            value: formatNumber(stageMetrics.plan.recorded_changes),
          },
          {
            label: "Beads created",
            value: formatNumber(stageMetrics.plan.beads_created),
          },
          {
            label: "Beads closed",
            value: formatNumber(stageMetrics.plan.beads_closed),
          },
          {
            label: "Planning duration",
            value: formatDuration(
              stageMetrics.plan.avg_planning_duration_seconds,
            ),
          },
        ]}
      />
      <StageCard
        name="Coordinate"
        icon={<GitBranch size={20} />}
        color="var(--info)"
        metrics={[
          {
            label: "Completed handoffs",
            value: formatNumber(stageMetrics.coordinate.completed_handoffs),
          },
          {
            label: "Handoff success rate",
            value: formatPercent(stageMetrics.coordinate.handoff_success_rate),
            score: stageMetrics.coordinate.handoff_success_rate,
          },
          {
            label: "Avg handoff duration",
            value: formatDuration(
              stageMetrics.coordinate.avg_coordination_duration_seconds,
            ),
          },
        ]}
      />
      <StageCard
        name="Execute"
        icon={<Zap size={20} />}
        color="var(--warning)"
        metrics={[
          {
            label: "Completed interactions",
            value: formatNumber(stageMetrics.execute.completed_interactions),
          },
          {
            label: "Interaction success rate",
            value: formatPercent(stageMetrics.execute.interaction_success_rate),
            score: stageMetrics.execute.interaction_success_rate,
          },
          {
            label: "Avg successful duration",
            value: formatDuration(
              stageMetrics.execute.avg_execution_duration_seconds,
            ),
          },
          {
            label: "Retry Rate",
            value: formatPercent(stageMetrics.execute.retry_rate),
          },
        ]}
      />
      <StageCard
        name="Scan"
        icon={<Search size={20} />}
        color="var(--positive)"
        metrics={[
          {
            label: "Completed scans",
            value: formatNumber(stageMetrics.scan.completed_scans),
          },
          {
            label: "Files scanned",
            value: formatNumber(stageMetrics.scan.files_scanned),
          },
          {
            label: "Findings reported",
            value: formatNumber(stageMetrics.scan.findings_reported),
          },
          {
            label: "Avg scan duration",
            value: formatDuration(stageMetrics.scan.avg_scan_duration_seconds),
          },
          {
            label: "Files/Second",
            value: formatNumber(stageMetrics.scan.files_scanned_per_second),
          },
        ]}
      />
      <StageCard
        name="Remember"
        icon={<Brain size={20} />}
        color="var(--danger)"
        metrics={[
          {
            label: "Context packs created",
            value: formatNumber(stageMetrics.remember.context_packs_created),
          },
          {
            label: "Avg context pack build",
            value: formatDuration(
              stageMetrics.remember.context_pack_build_seconds,
            ),
          },
          {
            label: "Packs using memory",
            value: formatPercent(stageMetrics.remember.memory_pack_rate),
          },
          {
            label: "Context pack references",
            value: formatPercent(stageMetrics.remember.context_attachment_rate),
          },
        ]}
      />
    </div>
  );
}

// ============================================================================
// Learning Tab
// ============================================================================

function LearningTab({ period }: { period: VelocityPeriod }) {
  const {
    data: learningMetrics,
    isLoading,
    error,
    refetch,
  } = useLearningMetrics(period);

  if (error || isLoading || !learningMetrics) {
    return (
      <DataState
        loading={isLoading}
        error={error}
        label="learning metrics"
        retry={refetch}
      />
    );
  }

  const { improvement_rate, knowledge_reuse, error_reduction } =
    learningMetrics;
  const errorChange = error_reduction.overall_error_rate_trend;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "24px" }}>
      <div className="card">
        <h3>Comparison evidence</h3>
        <p className="muted">
          Current: {learningMetrics.period.start} to{" "}
          {learningMetrics.period.end} (UTC).
        </p>
        <p className="muted">
          Previous: {learningMetrics.comparison_period.start} to{" "}
          {learningMetrics.comparison_period.end} (UTC).
        </p>
        <p>
          Completed interactions: {learningMetrics.sample_size.current} current,{" "}
          {learningMetrics.sample_size.previous} previous. Each comparison
          requires at least {learningMetrics.sample_size.minimum} qualifying
          samples in each period.
        </p>
        <MeasurementNotes notes={learningMetrics.notes} />
      </div>
      <div
        style={{
          display: "grid",
          gridTemplateColumns:
            "repeat(auto-fit, minmax(min(100%, 220px), 1fr))",
          gap: "16px",
        }}
      >
        <div className="card" style={{ textAlign: "center", padding: "24px" }}>
          <div className="eyebrow">Successful duration improvement</div>
          <div
            className="metric"
            style={{
              color:
                improvement_rate.overall === null ||
                improvement_rate.overall === 0
                  ? "var(--muted)"
                  : improvement_rate.overall > 0
                    ? "var(--positive)"
                    : "var(--danger)",
            }}
          >
            {formatChange(improvement_rate.overall)}
          </div>
          <div className="muted">
            Reduction in mean duration vs previous {period}
          </div>
        </div>
        <div className="card" style={{ textAlign: "center", padding: "24px" }}>
          <div className="eyebrow">Context pack references</div>
          <div className="metric">
            {formatPercent(knowledge_reuse.context_attachment_rate)}
          </div>
          <div className="muted">
            Recorded references among completed attempts
          </div>
        </div>
        <div className="card" style={{ textAlign: "center", padding: "24px" }}>
          <div className="eyebrow">Failure rate change</div>
          <div
            className="metric"
            style={{
              color:
                errorChange === null || errorChange === 0
                  ? "var(--muted)"
                  : errorChange < 0
                    ? "var(--positive)"
                    : "var(--danger)",
            }}
          >
            {formatChange(
              errorChange === null ? null : errorChange * 100,
              " pp",
            )}
          </div>
          <div className="muted">
            Percentage points vs previous {period}; lower is better
          </div>
        </div>
      </div>

      <div
        style={{
          display: "grid",
          gridTemplateColumns:
            "repeat(auto-fit, minmax(min(100%, 260px), 1fr))",
          gap: "24px",
        }}
      >
        <div className="card">
          <div className="card__header">
            <h3>Improvement by Task Type</h3>
          </div>
          <div
            style={{ display: "flex", flexDirection: "column", gap: "12px" }}
          >
            {Object.keys(improvement_rate.by_task_type).length === 0 && (
              <p className="muted">
                No task types have enough comparable duration samples.
              </p>
            )}
            {Object.entries(improvement_rate.by_task_type).map(
              ([type, rate]) => (
                <div key={type}>
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      marginBottom: "4px",
                    }}
                  >
                    <span>{type}</span>
                    <span
                      style={{
                        color: rate > 0 ? "var(--positive)" : "var(--danger)",
                        fontWeight: 600,
                      }}
                    >
                      {rate > 0 ? "+" : ""}
                      {rate.toFixed(1)}%
                    </span>
                  </div>
                  <div
                    style={{
                      height: "4px",
                      backgroundColor: "var(--surface-elevated)",
                      borderRadius: "2px",
                    }}
                  >
                    <div
                      style={{
                        height: "100%",
                        width: `${Math.min(100, Math.abs(rate) * 3)}%`,
                        backgroundColor:
                          rate > 0 ? "var(--positive)" : "var(--danger)",
                        borderRadius: "2px",
                      }}
                    />
                  </div>
                </div>
              ),
            )}
          </div>
        </div>

        <div className="card">
          <div className="card__header">
            <h3>Improvement by Agent</h3>
          </div>
          <div
            style={{ display: "flex", flexDirection: "column", gap: "12px" }}
          >
            {Object.keys(improvement_rate.by_agent).length === 0 && (
              <p className="muted">
                No agents have enough comparable duration samples.
              </p>
            )}
            {Object.entries(improvement_rate.by_agent).map(([agent, rate]) => (
              <div key={agent}>
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    marginBottom: "4px",
                  }}
                >
                  <span>{agent}</span>
                  <span
                    style={{
                      color: rate > 0 ? "var(--positive)" : "var(--danger)",
                      fontWeight: 600,
                    }}
                  >
                    {rate > 0 ? "+" : ""}
                    {rate.toFixed(1)}%
                  </span>
                </div>
                <div
                  style={{
                    height: "4px",
                    backgroundColor: "var(--surface-elevated)",
                    borderRadius: "2px",
                  }}
                >
                  <div
                    style={{
                      height: "100%",
                      width: `${Math.min(100, Math.abs(rate) * 3)}%`,
                      backgroundColor:
                        rate > 0 ? "var(--positive)" : "var(--danger)",
                      borderRadius: "2px",
                    }}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="card">
        <div className="card__header">
          <h3>Knowledge & Error Metrics</h3>
        </div>
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
            gap: "16px",
          }}
        >
          <div style={{ textAlign: "center" }}>
            <div className="eyebrow">Similar Task Acceleration</div>
            <div className="metric">
              {formatPercent(knowledge_reuse.similar_task_acceleration)}
            </div>
          </div>
          <div style={{ textAlign: "center" }}>
            <div className="eyebrow">Pattern Recognition</div>
            <div className="metric">
              {formatPercent(knowledge_reuse.pattern_recognition_improvement)}
            </div>
          </div>
          <div style={{ textAlign: "center" }}>
            <div className="eyebrow">Recurring Error Elimination</div>
            <div className="metric" style={{ color: "var(--positive)" }}>
              {formatPercent(error_reduction.recurring_error_elimination)}
            </div>
          </div>
          <div style={{ textAlign: "center" }}>
            <div className="eyebrow">Novel Error Rate</div>
            <div className="metric">
              {formatPercent(error_reduction.novel_error_rate)}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

// ============================================================================
// Trends Tab
// ============================================================================

function TrendsTab({ period }: { period: VelocityPeriod }) {
  const {
    data: trendData,
    isLoading,
    error,
    refetch,
  } = useTrendAnalysis(period);

  if (error || isLoading || !trendData) {
    return (
      <DataState
        loading={isLoading}
        error={error}
        label="trend analysis"
        retry={refetch}
      />
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "24px" }}>
      <div
        style={{
          display: "grid",
          gridTemplateColumns:
            "repeat(auto-fit, minmax(min(100%, 220px), 1fr))",
          gap: "16px",
        }}
      >
        <div className="card" style={{ textAlign: "center", padding: "24px" }}>
          <div className="eyebrow">Current Trend</div>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              gap: "8px",
              marginTop: "8px",
            }}
          >
            {getTrendIcon(trendData.velocity_trend)}
            <span
              className="metric"
              style={{
                color: getTrendColor(trendData.velocity_trend),
                textTransform: "capitalize",
              }}
            >
              {formatTrend(trendData.velocity_trend)}
            </span>
          </div>
          <div className="muted" style={{ marginTop: "8px" }}>
            {trendData.confidence === null
              ? "Confidence not estimated"
              : `${formatPercent(trendData.confidence)} confidence`}
          </div>
        </div>

        <div className="card" style={{ textAlign: "center", padding: "24px" }}>
          <div className="eyebrow">7-Day Forecast</div>
          <div className="metric" style={{ marginTop: "8px" }}>
            {trendData.forecast_7d?.expected_velocity ?? "Unavailable"}
          </div>
          <div className="muted" style={{ marginTop: "8px" }}>
            {trendData.forecast_7d
              ? `Range: ${trendData.forecast_7d.confidence_interval[0]}–${trendData.forecast_7d.confidence_interval[1]}`
              : trendData.forecast_unavailable_reason}
          </div>
        </div>

        <div className="card" style={{ textAlign: "center", padding: "24px" }}>
          <div className="eyebrow">Contributing Factors</div>
          <div
            style={{
              display: "flex",
              justifyContent: "center",
              gap: "16px",
              marginTop: "12px",
            }}
          >
            <div>
              <span style={{ color: "var(--positive)", fontWeight: 600 }}>
                {trendData.acceleration_factors.length}
              </span>
              <div className="muted">Positive</div>
            </div>
            <div>
              <span style={{ color: "var(--danger)", fontWeight: 600 }}>
                {trendData.deceleration_factors.length}
              </span>
              <div className="muted">Negative</div>
            </div>
          </div>
        </div>
      </div>

      <CoverageSummary coverage={trendData.coverage} />
      <div
        style={{
          display: "grid",
          gridTemplateColumns:
            "repeat(auto-fit, minmax(min(100%, 260px), 1fr))",
          gap: "24px",
        }}
      >
        <div className="card">
          <div className="card__header">
            <h3 style={{ color: "var(--positive)" }}>Acceleration Factors</h3>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            {trendData.acceleration_factors.length === 0 && (
              <p className="muted">
                No measured acceleration factors for this period.
              </p>
            )}
            {trendData.acceleration_factors.map((factor) => (
              <div
                key={factor}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "8px",
                  padding: "8px",
                  backgroundColor: "var(--surface-elevated)",
                  borderRadius: "4px",
                }}
              >
                <ArrowUp size={14} style={{ color: "var(--positive)" }} />
                <span>{factor}</span>
              </div>
            ))}
          </div>
        </div>

        <div className="card">
          <div className="card__header">
            <h3 style={{ color: "var(--danger)" }}>Deceleration Factors</h3>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            {trendData.deceleration_factors.length === 0 && (
              <p className="muted">
                No measured deceleration factors for this period.
              </p>
            )}
            {trendData.deceleration_factors.map((factor) => (
              <div
                key={factor}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "8px",
                  padding: "8px",
                  backgroundColor: "var(--surface-elevated)",
                  borderRadius: "4px",
                }}
              >
                <ArrowDown size={14} style={{ color: "var(--danger)" }} />
                <span>{factor}</span>
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="card">
        <div className="card__header">
          <h3>Recommendations</h3>
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
          {trendData.recommendations.length === 0 && (
            <p className="muted">
              No evidence-based recommendations for this period.
            </p>
          )}
          {trendData.recommendations.map((rec) => (
            <div
              key={rec.id}
              style={{
                display: "flex",
                alignItems: "flex-start",
                gap: "12px",
                padding: "16px",
                backgroundColor: "var(--surface-elevated)",
                borderRadius: "8px",
                borderLeft: `3px solid ${
                  rec.impact === "high"
                    ? "var(--danger)"
                    : rec.impact === "medium"
                      ? "var(--warning)"
                      : "var(--muted)"
                }`,
              }}
            >
              {getRecommendationIcon(rec.type)}
              <div style={{ flex: 1 }}>
                <div
                  style={{ display: "flex", alignItems: "center", gap: "8px" }}
                >
                  <span style={{ fontWeight: 600 }}>{rec.title}</span>
                  <span
                    style={{
                      padding: "2px 6px",
                      backgroundColor: "var(--surface)",
                      borderRadius: "4px",
                      fontSize: "11px",
                      textTransform: "uppercase",
                    }}
                  >
                    {rec.impact}
                  </span>
                </div>
                <div className="muted" style={{ marginTop: "4px" }}>
                  {rec.description}
                </div>
              </div>
              {rec.stage && (
                <span
                  style={{
                    padding: "4px 8px",
                    backgroundColor: "var(--primary)",
                    color: "white",
                    borderRadius: "4px",
                    fontSize: "12px",
                  }}
                >
                  {rec.stage}
                </span>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

// ============================================================================
// History Tab
// ============================================================================

function HistoryTab() {
  const [period, setPeriod] = useState<"30d" | "60d" | "90d">("30d");
  const {
    data: history,
    isLoading,
    error,
    refetch,
  } = useVelocityHistory(period);

  if (error || isLoading || !history) {
    return (
      <DataState
        loading={isLoading}
        error={error}
        label="velocity history"
        retry={refetch}
      />
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "24px" }}>
      <div className="card">
        <div className="card__header">
          <h3>Velocity History</h3>
          <fieldset
            aria-label="History range"
            style={{
              display: "flex",
              gap: "8px",
              flexWrap: "wrap",
              border: 0,
              margin: 0,
              padding: 0,
            }}
          >
            {(["30d", "60d", "90d"] as const).map((p) => (
              <button
                type="button"
                key={p}
                aria-pressed={period === p}
                className={`btn btn--sm ${period === p ? "btn--primary" : "btn--secondary"}`}
                onClick={() => setPeriod(p)}
              >
                {p}
              </button>
            ))}
          </fieldset>
        </div>

        <p className="muted">
          Daily UTC measurements on a fixed 0–100 scale. Gaps are unmeasured
          days; a recorded score of zero remains zero. Compare coverage before
          interpreting a change in composite score.
        </p>
        <MeasurementNotes notes={history.notes} />
        <div
          style={{
            display: "flex",
            alignItems: "flex-end",
            gap: "2px",
            height: "200px",
            marginTop: "16px",
            padding: "16px 0",
            overflowX: "auto",
          }}
        >
          {history.points.map((point) => (
            <div
              key={point.timestamp}
              style={{
                flex: 1,
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                minWidth: "6px",
              }}
            >
              <div
                role="img"
                aria-label={`${formatDate(point.timestamp)} UTC: ${point.score === null ? "Not measured" : `score ${point.score}`}; ${formatPercent(point.available_weight)} coverage; ${point.completed_interactions} completed interactions`}
                style={{
                  width: "100%",
                  height:
                    point.score === null
                      ? "2px"
                      : `${Math.max(2, (point.score / 100) * 160)}px`,
                  backgroundColor:
                    point.score === null
                      ? "transparent"
                      : getTrendColor(point.trend),
                  borderBottom:
                    point.score === null
                      ? "2px dashed var(--muted)"
                      : undefined,
                  borderRadius: "2px 2px 0 0",
                  opacity: 0.8,
                  transition: "height 0.3s ease-out",
                }}
                title={`${formatDate(point.timestamp)} UTC: ${point.score ?? "Not measured"}; ${formatPercent(point.available_weight)} coverage; ${point.completed_interactions} completed interactions`}
              />
            </div>
          ))}
        </div>
        <div style={{ display: "flex", justifyContent: "space-between" }}>
          <span className="muted">
            {history.points[0]?.timestamp
              ? formatDate(history.points[0].timestamp)
              : ""}
          </span>
          <span className="muted">
            {(() => {
              const lastPoint = history.points[history.points.length - 1];
              return lastPoint?.timestamp
                ? formatDate(lastPoint.timestamp)
                : "";
            })()}
          </span>
        </div>
      </div>

      <div
        style={{
          display: "grid",
          gridTemplateColumns:
            "repeat(auto-fit, minmax(min(100%, 220px), 1fr))",
          gap: "16px",
        }}
      >
        <div className="card" style={{ textAlign: "center", padding: "24px" }}>
          <div className="eyebrow">Average</div>
          <div className="metric">{history.average ?? "Not measured"}</div>
          <div className="muted">of fully measured days over {period}</div>
        </div>
        <div className="card" style={{ textAlign: "center", padding: "24px" }}>
          <div className="eyebrow">Best Day</div>
          <div className="metric" style={{ color: "var(--positive)" }}>
            {history.best?.score ?? "Not measured"}
          </div>
          {history.best && (
            <div className="muted">
              {formatDate(history.best.timestamp)} UTC
            </div>
          )}
        </div>
        <div className="card" style={{ textAlign: "center", padding: "24px" }}>
          <div className="eyebrow">Worst Day</div>
          <div className="metric" style={{ color: "var(--danger)" }}>
            {history.worst?.score ?? "Not measured"}
          </div>
          {history.worst && (
            <div className="muted">
              {formatDate(history.worst.timestamp)} UTC
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ============================================================================
// Main Page Component
// ============================================================================

export function VelocityPage() {
  const [activeTab, setActiveTab] = useState<TabId>("overview");
  const [period, setPeriod] = useState<VelocityPeriod>("24h");
  const [perfMetrics, setPerfMetrics] = useState<PerformanceMetrics | null>(
    null,
  );

  useEffect(() => {
    const monitor = getPerformanceMonitor();
    monitor.updateRuntimeMetrics();
    setPerfMetrics(monitor.getMetrics());
    return monitor.subscribe((updated) => {
      setPerfMetrics(updated);
    });
  }, []);

  return (
    <div className="page">
      <header className="page__header">
        <div>
          <h1 className="page__title">Flywheel Velocity</h1>
          <p className="page__subtitle">
            Monitor ecosystem acceleration and identify optimization
            opportunities
          </p>
        </div>
        {perfMetrics && (
          <div
            style={{
              display: "flex",
              gap: "8px",
              flexWrap: "wrap",
              alignItems: "center",
            }}
          >
            <span className="pill pill--muted mono">
              FCP:{" "}
              {perfMetrics.fcp !== null
                ? `${Math.round(perfMetrics.fcp)}ms`
                : "n/a"}
            </span>
            <span className="pill pill--muted mono">
              LCP:{" "}
              {perfMetrics.lcp !== null
                ? `${Math.round(perfMetrics.lcp)}ms`
                : "n/a"}
            </span>
            <span className="pill pill--muted mono">
              DOM: {perfMetrics.domNodes ?? "n/a"} nodes
            </span>
            <span className="pill pill--muted mono">
              Long Tasks: {perfMetrics.longTasks}
            </span>
          </div>
        )}
      </header>

      <nav
        className="tabs"
        aria-label="Velocity sections"
        style={{ marginBottom: "16px", flexWrap: "wrap" }}
      >
        {tabs.map((tab) => (
          <button
            type="button"
            key={tab.id}
            aria-pressed={activeTab === tab.id}
            className={`tabs__tab ${activeTab === tab.id ? "tabs__tab--active" : ""}`}
            onClick={() => setActiveTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </nav>

      {activeTab !== "history" && (
        <fieldset
          aria-label="Measurement period"
          style={{
            display: "flex",
            gap: "8px",
            flexWrap: "wrap",
            margin: "0 0 24px",
            padding: 0,
            border: 0,
            alignItems: "center",
          }}
        >
          <span className="muted">Measurement period</span>
          {(["24h", "7d", "30d"] as const).map((value) => (
            <button
              type="button"
              key={value}
              aria-pressed={period === value}
              className={`btn btn--sm ${period === value ? "btn--primary" : "btn--secondary"}`}
              onClick={() => setPeriod(value)}
            >
              {value}
            </button>
          ))}
        </fieldset>
      )}
      <main className="page__content">
        {activeTab === "overview" && <OverviewTab period={period} />}
        {activeTab === "stages" && <StagesTab period={period} />}
        {activeTab === "learning" && <LearningTab period={period} />}
        {activeTab === "trends" && <TrendsTab period={period} />}
        {activeTab === "history" && <HistoryTab />}
      </main>
    </div>
  );
}
