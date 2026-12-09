/** Measured velocity analytics. Null means unobserved, never a synthetic zero. */
export type VelocityPeriod = "24h" | "7d" | "30d";
export type VelocityHistoryPeriod = "30d" | "60d" | "90d";
export type VelocityTrend =
  | "accelerating"
  | "stable"
  | "decelerating"
  | "insufficient_data";

export interface VelocityComponents {
  throughput_score: number | null;
  cycle_time_score: number | null;
  success_rate_score: number | null;
  learning_rate_score: number | null;
  collaboration_score: number | null;
}

export interface VelocityEvidence {
  window_start: string;
  window_end: string;
  completed_interactions: number;
  successful_interactions: number;
  failed_interactions: number;
  duration_samples: number;
  completed_handoffs: number;
  throughput_per_day: number;
  average_success_duration_seconds: number | null;
  success_rate: number | null;
  handoff_success_rate: number | null;
}

export interface VelocityCoverage {
  status: "measured" | "partial" | "unavailable";
  /** Fraction of the planned composite weight actually measured, from 0 to 1. */
  available_weight: number;
  /** Weight shared by both comparison windows, so new signals cannot invent a trend. */
  comparison_weight: number;
  missing_components: Array<keyof VelocityComponents>;
  baseline: { start: string; end: string; mature: boolean } | null;
  notes: string[];
}

export interface VelocityScore {
  overall_score: number | null;
  timestamp: string;
  period: VelocityPeriod;
  components: VelocityComponents;
  trend: VelocityTrend;
  /** Signed percentage change over the same measured components in both windows. */
  trend_magnitude: number | null;
  evidence: VelocityEvidence;
  coverage: VelocityCoverage;
}

export interface StageMetrics {
  period: VelocityPeriod;
  window_start: string;
  window_end: string;
  notes: string[];
  plan: {
    avg_planning_duration_seconds: number | null;
    plan_quality_score: number | null;
    plan_revision_rate: number | null;
    estimation_accuracy: number | null;
    complexity_assessment_accuracy: number | null;
    recorded_changes: number;
    beads_created: number;
    beads_closed: number;
  };
  coordinate: {
    avg_coordination_duration_seconds: number | null;
    agent_assignment_efficiency: number | null;
    resource_contention_rate: number | null;
    parallel_execution_ratio: number | null;
    coordination_overhead_percent: number | null;
    completed_handoffs: number;
    handoff_success_rate: number | null;
  };
  execute: {
    avg_execution_duration_seconds: number | null;
    tool_call_success_rate: number | null;
    retry_rate: number | null;
    context_switch_frequency: number | null;
    execution_efficiency: number | null;
    completed_interactions: number;
    interaction_success_rate: number | null;
  };
  scan: {
    avg_scan_duration_seconds: number | null;
    files_scanned_per_second: number | null;
    issue_detection_rate: number | null;
    false_positive_rate: number | null;
    scan_coverage_percent: number | null;
    completed_scans: number;
    files_scanned: number;
    findings_reported: number;
  };
  remember: {
    avg_remember_duration_seconds: number | null;
    knowledge_entries_created: number | null;
    knowledge_retrieval_hit_rate: number | null;
    knowledge_freshness_score: number | null;
    cross_agent_sharing_rate: number | null;
    context_packs_created: number;
    context_pack_build_seconds: number | null;
    memory_pack_rate: number | null;
    context_attachment_rate: number | null;
  };
}

export interface LearningMetrics {
  period: { start: string; end: string };
  comparison_period: { start: string; end: string };
  sample_size: { current: number; previous: number; minimum: number };
  notes: string[];
  improvement_rate: {
    /** Percent decrease in mean successful interaction duration. */
    overall: number | null;
    by_task_type: Record<string, number>;
    by_agent: Record<string, number>;
  };
  knowledge_reuse: {
    cache_hit_rate: number | null;
    similar_task_acceleration: number | null;
    pattern_recognition_improvement: number | null;
    context_attachment_rate: number | null;
  };
  error_reduction: {
    /** Current minus previous failure fraction; negative means improvement. */
    overall_error_rate_trend: number | null;
    recurring_error_elimination: number | null;
    novel_error_rate: number | null;
  };
}

export interface TrendRecommendation {
  id: string;
  type: "optimization" | "warning" | "insight";
  title: string;
  description: string;
  impact: "high" | "medium" | "low";
  stage?: string;
}

export interface TrendAnalysis {
  period: VelocityPeriod;
  velocity_trend: VelocityTrend;
  trend_magnitude: number | null;
  confidence: number | null;
  acceleration_factors: string[];
  deceleration_factors: string[];
  forecast_7d: {
    expected_velocity: number;
    confidence_interval: [number, number];
  } | null;
  forecast_unavailable_reason: string;
  recommendations: TrendRecommendation[];
  coverage: VelocityCoverage;
}

export interface VelocityHistoryPoint {
  timestamp: string;
  score: number | null;
  trend: VelocityTrend;
  available_weight: number;
  completed_interactions: number;
  successful_interactions: number;
}

export interface VelocityHistory {
  points: VelocityHistoryPoint[];
  period: VelocityHistoryPeriod;
  average: number | null;
  best: { timestamp: string; score: number } | null;
  worst: { timestamp: string; score: number } | null;
  notes: string[];
}
