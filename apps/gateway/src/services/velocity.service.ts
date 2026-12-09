/**
 * Velocity derived from durable observations. No samples or fallback scores.
 * Prefer the recorder's explicit completion timestamp; legacy rows use start
 * time plus duration. A successful prompt is not a completed bead.
 */
import type {
  LearningMetrics,
  StageMetrics,
  TrendAnalysis,
  VelocityComponents,
  VelocityHistory,
  VelocityHistoryPeriod,
  VelocityPeriod,
  VelocityScore,
  VelocityTrend,
} from "@flywheel/shared";
import { sqlite } from "../db";

const DAY = 86_400_000;
const MIN_COMPARISON_SAMPLES = 5;
const WEIGHTS: Record<keyof VelocityComponents, number> = {
  throughput_score: 0.25,
  cycle_time_score: 0.25,
  success_rate_score: 0.2,
  learning_rate_score: 0.2,
  collaboration_score: 0.1,
};
const COMPONENTS = Object.keys(WEIGHTS) as Array<keyof VelocityComponents>;
const NOTES = [
  "Execution observations are completed send interactions, not completed beads or individual tool calls. Recorder completion timestamps are used when present; legacy rows infer completion from start time plus duration.",
  "Throughput and duration use the first 30 UTC calendar days starting with the first recorded interaction completion as a baseline, only for windows after that baseline. Success duration excludes zero or invalid durations.",
  "A partial score renormalizes only measured component weights. Trends compare only components available in both equal-length windows.",
  "Learning measures changes in successful interaction duration and failure rate, with at least five samples in each window. Workload differences can affect this comparison; it does not establish causation.",
  "Handoffs, scans, and context packs reflect retained records. Missing instrumentation and expired records cannot be reconstructed.",
];

// JSON columns are BLOBs in the original schema. Cast explicitly and guard
// malformed legacy records instead of allowing one bad payload to hide a fleet.
const TASKS = `WITH raw_tasks AS (
  SELECT agent_id, created_at, duration_ms,
    CASE WHEN json_valid(CAST(output AS TEXT))
      THEN json_extract(CAST(output AS TEXT), '$.outcome') END AS outcome,
    CASE WHEN json_valid(CAST(input AS TEXT))
      THEN json_extract(CAST(input AS TEXT), '$.metadata.taskType') END AS task_type,
    CASE WHEN json_valid(CAST(input AS TEXT))
      THEN json_extract(CAST(input AS TEXT), '$.metadata.execution.completedAt') END AS recorded_completion,
    CASE WHEN json_valid(CAST(input AS TEXT))
      THEN json_type(CAST(input AS TEXT), '$.metadata.execution.completedAt') END AS recorded_completion_type,
    CASE WHEN json_valid(CAST(input AS TEXT))
      THEN json_extract(CAST(input AS TEXT), '$.contextPackId') END AS context_pack_id
  FROM history WHERE command = 'send'
), completed_tasks AS (
  SELECT *, CASE
    WHEN recorded_completion_type IS NULL THEN created_at * 1000 + duration_ms
    WHEN recorded_completion_type = 'text' THEN
      ROUND((julianday(recorded_completion) - 2440587.5) * 86400000)
    END AS completed_at FROM raw_tasks
  WHERE outcome IN ('success', 'failure', 'timeout', 'interrupted')
    AND typeof(duration_ms) IN ('integer', 'real') AND duration_ms >= 0
    AND duration_ms <= 9007199254740991
), tasks AS (
  SELECT * FROM completed_tasks
  WHERE typeof(created_at) IN ('integer', 'real')
    AND created_at BETWEEN -8640000000000 AND 8640000000000
    AND completed_at >= created_at * 1000
)`;
const TASK_AGGREGATES = `COUNT(*) AS count,
  COALESCE(SUM(outcome = 'success'), 0) AS successes,
  COUNT(CASE WHEN outcome = 'success' AND duration_ms > 0 THEN 1 END) AS duration_count,
  COALESCE(SUM(CASE WHEN outcome = 'success' AND duration_ms > 0 THEN duration_ms ELSE 0 END), 0) AS duration_ms,
  COALESCE(SUM(typeof(context_pack_id) = 'text' AND length(context_pack_id) > 0), 0) AS context_count`;
const HANDOFFS = `WITH handoffs AS (
  SELECT phase, created_at,
    COALESCE(CASE WHEN json_valid(record_json) THEN
      ROUND((julianday(json_extract(record_json, '$.completedAt')) - 2440587.5) * 86400000)
    END, updated_at) AS completed_at
  FROM handoff_records WHERE phase IN ('complete', 'failed', 'rejected', 'cancelled')
)`;
const HANDOFF_AGGREGATES = `COUNT(*) AS count,
  COALESCE(SUM(phase = 'complete'), 0) AS successes,
  COALESCE(SUM(completed_at - created_at), 0) AS duration_ms`;

interface TaskStats {
  count: number;
  successes: number;
  duration_count: number;
  duration_ms: number;
  context_count: number;
}
interface HandoffStats {
  count: number;
  successes: number;
  duration_ms: number;
}
interface Baseline {
  start: number;
  end: number;
  tasks: TaskStats;
}
const EMPTY_TASKS: TaskStats = {
  count: 0,
  successes: 0,
  duration_count: 0,
  duration_ms: 0,
  context_count: 0,
};
const EMPTY_HANDOFFS: HandoffStats = { count: 0, successes: 0, duration_ms: 0 };

function days(period: VelocityPeriod | VelocityHistoryPeriod): number {
  return period === "24h" ? 1 : Number.parseInt(period, 10);
}
function iso(time: number): string {
  return new Date(time).toISOString();
}
function round(value: number): number {
  return Math.round(value * 100) / 100;
}
function fraction(numerator: number, denominator: number): number | null {
  return denominator > 0 ? numerator / denominator : null;
}
function clamp(value: number): number {
  return round(Math.min(100, Math.max(0, value)));
}
function averageDuration(tasks: TaskStats): number | null {
  return fraction(tasks.duration_ms, tasks.duration_count);
}
function readTasks(start: number, end: number): TaskStats {
  return (
    sqlite
      .query<TaskStats, [number, number]>(`${TASKS}
      SELECT ${TASK_AGGREGATES} FROM tasks WHERE completed_at >= ? AND completed_at < ?`)
      .get(start, end) ?? EMPTY_TASKS
  );
}
function readHandoffs(start: number, end: number): HandoffStats {
  return (
    sqlite
      .query<HandoffStats, [number, number]>(`${HANDOFFS}
      SELECT ${HANDOFF_AGGREGATES} FROM handoffs
      WHERE completed_at >= ? AND completed_at < ? AND completed_at >= created_at`)
      .get(start, end) ?? EMPTY_HANDOFFS
  );
}
function readBaseline(now: number): Baseline | null {
  const first = sqlite
    .query<{ first: number | null }, [number]>(`${TASKS}
      SELECT MIN(completed_at) AS first FROM tasks WHERE completed_at < ?`)
    .get(now)?.first;
  if (first === null || first === undefined) return null;
  const start = Math.floor(first / DAY) * DAY;
  const end = start + 30 * DAY;
  return { start, end, tasks: readTasks(start, Math.min(end, now)) };
}
function durationImprovement(
  current: TaskStats,
  previous: TaskStats,
): number | null {
  if (
    Math.min(current.duration_count, previous.duration_count) <
    MIN_COMPARISON_SAMPLES
  )
    return null;
  const currentAverage = averageDuration(current);
  const previousAverage = averageDuration(previous);
  return currentAverage !== null &&
    previousAverage !== null &&
    previousAverage > 0
    ? round(((previousAverage - currentAverage) / previousAverage) * 100)
    : null;
}
function errorChange(current: TaskStats, previous: TaskStats): number | null {
  return Math.min(current.count, previous.count) >= MIN_COMPARISON_SAMPLES
    ? (current.count - current.successes) / current.count -
        (previous.count - previous.successes) / previous.count
    : null;
}

function componentsFor(
  start: number,
  end: number,
  current: TaskStats,
  previous: TaskStats,
  handoffs: HandoffStats,
  baseline: Baseline | null,
): VelocityComponents {
  const usableBaseline = baseline && baseline.end <= start ? baseline : null;
  const baselineRate = usableBaseline ? usableBaseline.tasks.successes / 30 : 0;
  const baselineDuration = usableBaseline
    ? averageDuration(usableBaseline.tasks)
    : null;
  const currentDuration = averageDuration(current);
  const improvement = durationImprovement(current, previous);
  const errors = errorChange(current, previous);
  const learningSignals = [
    improvement,
    errors === null ? null : -errors * 100,
  ].filter((value): value is number => value !== null);
  return {
    throughput_score:
      baselineRate > 0
        ? clamp((current.successes / ((end - start) / DAY) / baselineRate) * 50)
        : null,
    cycle_time_score:
      baselineDuration !== null &&
      currentDuration !== null &&
      currentDuration > 0
        ? clamp((baselineDuration / currentDuration) * 50)
        : null,
    success_rate_score:
      current.count > 0
        ? clamp((current.successes / current.count) * 100)
        : null,
    learning_rate_score:
      learningSignals.length > 0
        ? clamp(
            50 +
              learningSignals.reduce((sum, value) => sum + value, 0) /
                learningSignals.length,
          )
        : null,
    collaboration_score:
      handoffs.count > 0
        ? clamp((handoffs.successes / handoffs.count) * 100)
        : null,
  };
}

function weighted(
  components: VelocityComponents,
  keys = COMPONENTS,
): { score: number | null; weight: number } {
  let weight = 0;
  let total = 0;
  for (const key of keys) {
    const value = components[key];
    if (value === null) continue;
    weight += WEIGHTS[key];
    total += WEIGHTS[key] * value;
  }
  return {
    score: weight > 0 ? round(total / weight) : null,
    weight: round(weight),
  };
}
function compare(
  current: VelocityComponents,
  previous: VelocityComponents,
): {
  trend: VelocityTrend;
  magnitude: number | null;
  weight: number;
} {
  const common = COMPONENTS.filter(
    (key) => current[key] !== null && previous[key] !== null,
  );
  const currentScore = weighted(current, common);
  const previousScore = weighted(previous, common);
  if (
    currentScore.score === null ||
    previousScore.score === null ||
    (previousScore.score === 0 && currentScore.score !== 0)
  ) {
    return {
      trend: "insufficient_data",
      magnitude: null,
      weight: currentScore.weight,
    };
  }
  const magnitude =
    previousScore.score === 0
      ? 0
      : round(
          ((currentScore.score - previousScore.score) / previousScore.score) *
            100,
        );
  return {
    trend:
      magnitude > 5
        ? "accelerating"
        : magnitude < -2
          ? "decelerating"
          : "stable",
    magnitude,
    weight: currentScore.weight,
  };
}

function scoreInSnapshot(period: VelocityPeriod, now: number): VelocityScore {
  const length = days(period) * DAY;
  const start = now - length;
  const current = readTasks(start, now);
  const previous = readTasks(start - length, start);
  const earlier = readTasks(start - 2 * length, start - length);
  const baseline = readBaseline(now);
  const handoffs = readHandoffs(start, now);
  const components = componentsFor(
    start,
    now,
    current,
    previous,
    handoffs,
    baseline,
  );
  const previousComponents = componentsFor(
    start - length,
    start,
    previous,
    earlier,
    readHandoffs(start - length, start),
    baseline,
  );
  const value = weighted(components);
  const comparison = compare(components, previousComponents);
  const average = averageDuration(current);
  return {
    overall_score: value.score,
    timestamp: iso(now),
    period,
    components,
    trend: comparison.trend,
    trend_magnitude: comparison.magnitude,
    evidence: {
      window_start: iso(start),
      window_end: iso(now),
      completed_interactions: current.count,
      successful_interactions: current.successes,
      failed_interactions: current.count - current.successes,
      duration_samples: current.duration_count,
      completed_handoffs: handoffs.count,
      throughput_per_day: round(current.successes / days(period)),
      average_success_duration_seconds:
        average === null ? null : round(average / 1000),
      success_rate: fraction(current.successes, current.count),
      handoff_success_rate: fraction(handoffs.successes, handoffs.count),
    },
    coverage: {
      status:
        value.weight === 0
          ? "unavailable"
          : value.weight < 1
            ? "partial"
            : "measured",
      available_weight: value.weight,
      comparison_weight: comparison.weight,
      missing_components: COMPONENTS.filter((key) => components[key] === null),
      baseline: baseline
        ? {
            start: iso(baseline.start),
            end: iso(baseline.end),
            mature: baseline.end <= now,
          }
        : null,
      notes: NOTES,
    },
  };
}

export function getVelocityScore(
  period: VelocityPeriod = "24h",
  now = Date.now(),
): VelocityScore {
  return sqlite.transaction(() => scoreInSnapshot(period, now)).deferred();
}

export function getVelocityStages(
  period: VelocityPeriod = "24h",
  now = Date.now(),
): StageMetrics {
  return sqlite
    .transaction((): StageMetrics => {
      const start = now - days(period) * DAY;
      const tasks = readTasks(start, now);
      const handoffs = readHandoffs(start, now);
      const changes = sqlite
        .query<
          { total: number; created: number; closed: number },
          [number, number]
        >(`
      SELECT COUNT(*) AS total, COALESCE(SUM(event_type = 'created'), 0) AS created,
        COALESCE(SUM(event_type = 'closed'), 0) AS closed FROM br_mutation_events
      WHERE captured_at >= ? AND captured_at < ?`)
        .get(start, now)!;
      const scans = sqlite
        .query<
          {
            count: number;
            duration: number | null;
            files: number;
            findings: number;
            speed: number | null;
          },
          [number, number]
        >(`WITH scans AS (
      SELECT json_extract(result_json, '$.durationMs') AS duration,
        json_extract(result_json, '$.filesScanned') AS files,
        json_extract(result_json, '$.summary.total') AS findings,
        ROUND((julianday(json_extract(result_json, '$.completedAt')) - 2440587.5) * 86400000) AS completed_at
      FROM scanner_scans WHERE json_valid(result_json)
    ) SELECT COUNT(*) AS count,
      AVG(CASE WHEN typeof(duration) IN ('integer', 'real') AND duration >= 0 THEN duration END) AS duration,
      COALESCE(SUM(CASE WHEN typeof(files) = 'integer' AND files >= 0 THEN files ELSE 0 END), 0) AS files,
      COALESCE(SUM(CASE WHEN typeof(findings) = 'integer' AND findings >= 0 THEN findings ELSE 0 END), 0) AS findings,
      SUM(CASE WHEN typeof(files) = 'integer' AND files >= 0 AND typeof(duration) IN ('integer', 'real') AND duration > 0 THEN files * 1000.0 END) /
        SUM(CASE WHEN typeof(files) = 'integer' AND files >= 0 AND typeof(duration) IN ('integer', 'real') AND duration > 0 THEN duration END) AS speed
      FROM scans WHERE completed_at >= ? AND completed_at < ?`)
        .get(start, now)!;
      const packs = sqlite
        .query<
          { count: number; duration: number | null; memory: number },
          [number, number]
        >(`
      WITH packs AS (
        SELECT value_json, ROUND((julianday(json_extract(value_json, '$.createdAt')) - 2440587.5) * 86400000) AS created_at
        FROM gateway_kv_store WHERE namespace LIKE 'context-packs:%' AND json_valid(value_json)
      ) SELECT COUNT(*) AS count,
        AVG(CASE WHEN typeof(json_extract(value_json, '$.metadata.buildTimeMs')) IN ('integer', 'real')
          AND json_extract(value_json, '$.metadata.buildTimeMs') >= 0 THEN json_extract(value_json, '$.metadata.buildTimeMs') END) AS duration,
        COALESCE(SUM(CASE WHEN json_array_length(value_json, '$.sections.memory.rules') > 0 THEN 1 ELSE 0 END), 0) AS memory
      FROM packs WHERE created_at >= ? AND created_at < ?`)
        .get(start, now)!;
      const duration = averageDuration(tasks);
      return {
        period,
        window_start: iso(start),
        window_end: iso(now),
        notes: [
          ...NOTES,
          "Plan counts are captured bead mutations; planning quality and estimation accuracy are not instrumented.",
          "Remember counts saved context packs, not newly learned rules. Context pack references count completed send attempts whose history records a pack ID; this does not prove provider delivery, a cache hit, or improved performance.",
          "Scan totals cover retained scanner runs, not unique files or measured detection recall. Coverage and false-positive rates need labeled ground truth.",
        ],
        plan: {
          avg_planning_duration_seconds: null,
          plan_quality_score: null,
          plan_revision_rate: null,
          estimation_accuracy: null,
          complexity_assessment_accuracy: null,
          recorded_changes: changes.total,
          beads_created: changes.created,
          beads_closed: changes.closed,
        },
        coordinate: {
          avg_coordination_duration_seconds:
            handoffs.count > 0
              ? round(handoffs.duration_ms / handoffs.count / 1000)
              : null,
          agent_assignment_efficiency: null,
          resource_contention_rate: null,
          parallel_execution_ratio: null,
          coordination_overhead_percent: null,
          completed_handoffs: handoffs.count,
          handoff_success_rate: fraction(handoffs.successes, handoffs.count),
        },
        execute: {
          avg_execution_duration_seconds:
            duration === null ? null : round(duration / 1000),
          tool_call_success_rate: null,
          retry_rate: null,
          context_switch_frequency: null,
          execution_efficiency: null,
          completed_interactions: tasks.count,
          interaction_success_rate: fraction(tasks.successes, tasks.count),
        },
        scan: {
          avg_scan_duration_seconds:
            scans.duration === null ? null : round(scans.duration / 1000),
          files_scanned_per_second:
            scans.speed === null ? null : round(scans.speed),
          issue_detection_rate: null,
          false_positive_rate: null,
          scan_coverage_percent: null,
          completed_scans: scans.count,
          files_scanned: scans.files,
          findings_reported: scans.findings,
        },
        remember: {
          avg_remember_duration_seconds: null,
          knowledge_entries_created: null,
          knowledge_retrieval_hit_rate: null,
          knowledge_freshness_score: null,
          cross_agent_sharing_rate: null,
          context_packs_created: packs.count,
          context_pack_build_seconds:
            packs.duration === null ? null : round(packs.duration / 1000),
          memory_pack_rate: fraction(packs.memory, packs.count),
          context_attachment_rate: fraction(tasks.context_count, tasks.count),
        },
      };
    })
    .deferred();
}

function groupImprovements(
  start: number,
  end: number,
  group: "agent_id" | "task_type",
): Record<string, number> {
  const rows = sqlite
    .query<
      TaskStats & { group_id: string; window: number },
      [number, number, number]
    >(`${TASKS}
    SELECT ${group} AS group_id, completed_at >= ? AS window, ${TASK_AGGREGATES}
    FROM tasks WHERE completed_at >= ? AND completed_at < ?
      AND typeof(${group}) = 'text' AND length(${group}) > 0
    GROUP BY ${group}, window`)
    .all(start, 2 * start - end, end);
  const groups = new Map<string, { current: TaskStats; previous: TaskStats }>();
  for (const row of rows) {
    const pair = groups.get(row.group_id) ?? {
      current: EMPTY_TASKS,
      previous: EMPTY_TASKS,
    };
    if (row.window) pair.current = row;
    else pair.previous = row;
    groups.set(row.group_id, pair);
  }
  const output: Record<string, number> = Object.create(null);
  const ranked = [...groups].sort(
    (a, b) =>
      b[1].current.count - a[1].current.count || a[0].localeCompare(b[0]),
  );
  for (const [id, pair] of ranked) {
    const improvement = durationImprovement(pair.current, pair.previous);
    if (improvement === null) continue;
    output[id] = improvement;
    if (Object.keys(output).length === 100) break;
  }
  return output;
}

export function getVelocityLearning(
  period: VelocityPeriod = "24h",
  now = Date.now(),
): LearningMetrics {
  return sqlite
    .transaction((): LearningMetrics => {
      const start = now - days(period) * DAY;
      const current = readTasks(start, now);
      const previous = readTasks(2 * start - now, start);
      return {
        period: { start: iso(start), end: iso(now) },
        comparison_period: { start: iso(2 * start - now), end: iso(start) },
        sample_size: {
          current: current.count,
          previous: previous.count,
          minimum: MIN_COMPARISON_SAMPLES,
        },
        notes: [
          ...NOTES,
          "Agent and task-type breakdowns show at most 100 qualifying groups by current volume. Only recorded task-type metadata is used; absent labels are not inferred.",
        ],
        improvement_rate: {
          overall: durationImprovement(current, previous),
          by_task_type: groupImprovements(start, now, "task_type"),
          by_agent: groupImprovements(start, now, "agent_id"),
        },
        knowledge_reuse: {
          cache_hit_rate: null,
          similar_task_acceleration: null,
          pattern_recognition_improvement: null,
          context_attachment_rate: fraction(
            current.context_count,
            current.count,
          ),
        },
        error_reduction: {
          overall_error_rate_trend: errorChange(current, previous),
          recurring_error_elimination: null,
          novel_error_rate: null,
        },
      };
    })
    .deferred();
}

export function getVelocityTrends(
  period: VelocityPeriod = "24h",
  now = Date.now(),
): TrendAnalysis {
  return sqlite
    .transaction((): TrendAnalysis => {
      const score = scoreInSnapshot(period, now);
      const start = now - days(period) * DAY;
      const current = readTasks(start, now);
      const previous = readTasks(2 * start - now, start);
      const improvement = durationImprovement(current, previous);
      const errors = errorChange(current, previous);
      const acceleration: string[] = [];
      const deceleration: string[] = [];
      const recommendations: TrendAnalysis["recommendations"] = [];
      if (improvement !== null && improvement !== 0) {
        (improvement > 0 ? acceleration : deceleration).push(
          `Mean successful interaction duration ${improvement > 0 ? "fell" : "rose"} ${Math.abs(improvement)}% versus the previous ${period}.`,
        );
      }
      if (errors !== null && errors !== 0) {
        (errors < 0 ? acceleration : deceleration).push(
          `Interaction failure rate ${errors < 0 ? "fell" : "rose"} ${round(Math.abs(errors) * 100)} percentage points.`,
        );
      }
      if (
        current.count >= MIN_COMPARISON_SAMPLES &&
        current.successes / current.count < 0.8
      ) {
        recommendations.push({
          id: "interaction-failures",
          type: "warning",
          impact: "high",
          stage: "Execute",
          title: "Investigate unsuccessful interactions",
          description: `${current.count - current.successes} of ${current.count} completed interactions failed, timed out, or were interrupted. Inspect their recorded histories before increasing concurrency.`,
        });
      }
      if (
        score.evidence.completed_handoffs >= MIN_COMPARISON_SAMPLES &&
        (score.evidence.handoff_success_rate ?? 1) < 0.8
      ) {
        recommendations.push({
          id: "handoff-failures",
          type: "warning",
          impact: "high",
          stage: "Coordinate",
          title: "Review unsuccessful handoffs",
          description: `${score.evidence.completed_handoffs} terminal handoffs were recorded and fewer than 80% completed successfully. Inspect receiver acceptance, transfer errors, and cancellations.`,
        });
      }
      if (improvement !== null && improvement < -20) {
        recommendations.push({
          id: "slower-interactions",
          type: "optimization",
          impact: "medium",
          stage: "Execute",
          title: "Compare workload and execution duration",
          description: `Successful interactions took ${Math.abs(improvement)}% longer on average. Compare the measured agent and task-type groups to distinguish workload changes from regressions.`,
        });
      }
      if (score.coverage.available_weight < 1) {
        recommendations.push({
          id: "measurement-coverage",
          type: "insight",
          impact: "low",
          title: "Interpret this score with its coverage",
          description: `${round(score.coverage.available_weight * 100)}% of composite weight has observations. Missing measurements are excluded; more recorded activity and a complete baseline are required for the remaining components.`,
        });
      }
      return {
        period,
        velocity_trend: score.trend,
        trend_magnitude: score.trend_magnitude,
        confidence: null,
        acceleration_factors: acceleration,
        deceleration_factors: deceleration,
        forecast_7d: null,
        forecast_unavailable_reason:
          "A calibrated velocity forecasting model is not available. Historical observations and measured comparisons are shown instead.",
        recommendations,
        coverage: score.coverage,
      };
    })
    .deferred();
}

export function getVelocityHistory(
  period: VelocityHistoryPeriod = "30d",
  now = Date.now(),
): VelocityHistory {
  return sqlite
    .transaction((): VelocityHistory => {
      // Complete UTC days only. The in-progress day belongs to the live score.
      const end = Math.floor(now / DAY) * DAY;
      const start = end - days(period) * DAY;
      const taskRows = sqlite
        .query<TaskStats & { day: number }, [number, number]>(`${TASKS}
      SELECT CAST(completed_at / ${DAY} AS INTEGER) * ${DAY} AS day, ${TASK_AGGREGATES}
      FROM tasks WHERE completed_at >= ? AND completed_at < ? GROUP BY day`)
        .all(start - 2 * DAY, end);
      const handoffRows = sqlite
        .query<HandoffStats & { day: number }, [number, number]>(`${HANDOFFS}
      SELECT CAST(completed_at / ${DAY} AS INTEGER) * ${DAY} AS day, ${HANDOFF_AGGREGATES}
      FROM handoffs WHERE completed_at >= ? AND completed_at < ? AND completed_at >= created_at GROUP BY day`)
        .all(start - DAY, end);
      const tasks = new Map(taskRows.map((row) => [row.day, row]));
      const handoffs = new Map(handoffRows.map((row) => [row.day, row]));
      const baseline = readBaseline(end);
      const points: VelocityHistory["points"] = [];
      for (let day = start; day < end; day += DAY) {
        const current = tasks.get(day) ?? EMPTY_TASKS;
        const previous = tasks.get(day - DAY) ?? EMPTY_TASKS;
        const components = componentsFor(
          day,
          day + DAY,
          current,
          previous,
          handoffs.get(day) ?? EMPTY_HANDOFFS,
          baseline,
        );
        const previousComponents = componentsFor(
          day - DAY,
          day,
          previous,
          tasks.get(day - 2 * DAY) ?? EMPTY_TASKS,
          handoffs.get(day - DAY) ?? EMPTY_HANDOFFS,
          baseline,
        );
        const value = weighted(components);
        points.push({
          timestamp: iso(day),
          score: value.score,
          trend: compare(components, previousComponents).trend,
          available_weight: value.weight,
          completed_interactions: current.count,
          successful_interactions: current.successes,
        });
      }
      // Comparisons of different component coverage are misleading; summarize
      // only complete scores, leaving partial observations visible in the series.
      const complete = points.filter(
        (point): point is typeof point & { score: number } =>
          point.score !== null && point.available_weight === 1,
      );
      const ordered = [...complete].sort((a, b) => a.score - b.score);
      const best = ordered.at(-1);
      const worst = ordered[0];
      return {
        period,
        points,
        average:
          complete.length > 0
            ? round(
                complete.reduce((sum, point) => sum + point.score, 0) /
                  complete.length,
              )
            : null,
        best: best ? { timestamp: best.timestamp, score: best.score } : null,
        worst: worst
          ? { timestamp: worst.timestamp, score: worst.score }
          : null,
        notes: [
          ...NOTES,
          "History contains complete UTC days. Summary averages, best, and worst include only fully measured scores so changing coverage cannot manufacture progress. Zero throughput after the baseline is a measured zero; unavailable scores remain null.",
        ],
      };
    })
    .deferred();
}
