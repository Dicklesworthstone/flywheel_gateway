import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import { Hono } from "hono";
import { sqlite } from "../db";
import { velocity } from "../routes/velocity";
import {
  getVelocityHistory,
  getVelocityLearning,
  getVelocityScore,
  getVelocityStages,
  getVelocityTrends,
} from "../services/velocity.service";

const DAY = 86_400_000;
const NOW = Date.parse("2026-04-15T12:00:00.000Z");
const BASE = Date.parse("2026-01-01T00:00:00.000Z");
let nextId = 0;
const id = () => `velocity-test-${++nextId}`;

function task(
  options: {
    completedAt?: number;
    startedAt?: number;
    duration?: number | string;
    outcome?: string;
    command?: string;
    agent?: string;
    taskType?: string;
    contextPack?: unknown;
    recordedCompletion?: unknown;
    rawInput?: string;
    rawOutput?: string;
  } = {},
) {
  const agent = options.agent ?? "velocity-test-agent";
  const duration = options.duration ?? 2_000;
  const start =
    options.startedAt ??
    (options.completedAt ?? NOW - 60_000) -
      (typeof duration === "number" ? duration : 0);
  sqlite
    .query(
      "INSERT OR IGNORE INTO agents (id, repo_url, task, created_at, updated_at) VALUES (?, '/velocity-test', 'test', ?, ?)",
    )
    .run(agent, Math.floor(start / 1000), Math.floor(start / 1000));
  const metadata = {
    ...(options.taskType === undefined ? {} : { taskType: options.taskType }),
    ...("recordedCompletion" in options
      ? { execution: { completedAt: options.recordedCompletion } }
      : {}),
  };
  sqlite
    .query(
      "INSERT INTO history (id, agent_id, command, input, output, duration_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      id(),
      agent,
      options.command ?? "send",
      options.rawInput ??
        JSON.stringify({ metadata, contextPackId: options.contextPack }),
      options.rawOutput ??
        JSON.stringify({ outcome: options.outcome ?? "success" }),
      duration,
      Math.floor(start / 1000),
    );
}

function samples(
  count: number,
  completedAt: number,
  duration: number,
  options: Parameters<typeof task>[0] = {},
) {
  for (let index = 0; index < count; index++)
    task({ ...options, completedAt: completedAt + index * 1000, duration });
}

function handoff(
  phase: string,
  completedAt: number,
  duration = 4_000,
  record?: Record<string, unknown>,
) {
  sqlite
    .query(
      "INSERT INTO handoff_records (id, phase, source_agent_id, project_id, record_json, created_at, updated_at) VALUES (?, ?, 'velocity-test-agent', '/velocity-test', ?, ?, ?)",
    )
    .run(
      id(),
      phase,
      JSON.stringify(
        record ?? { completedAt: new Date(completedAt).toISOString() },
      ),
      completedAt - duration,
      completedAt,
    );
}

function scan(result: unknown) {
  sqlite
    .query(
      "INSERT INTO scanner_scans (id, project_root, started_at, result_json) VALUES (?, '/velocity-test', ?, ?)",
    )
    .run(
      id(),
      NOW - 60_000,
      typeof result === "string" ? result : JSON.stringify(result),
    );
}

function pack(value: unknown, namespace = "context-packs:velocity-test") {
  sqlite
    .query(
      "INSERT INTO gateway_kv_store (namespace, key, value_json, updated_at) VALUES (?, ?, ?, ?)",
    )
    .run(
      namespace,
      id(),
      typeof value === "string" ? value : JSON.stringify(value),
      NOW,
    );
}

function baseline(dailyCount = 1) {
  for (let day = 0; day < 30; day++)
    samples(dailyCount, BASE + day * DAY + 3_600_000, 20_000);
}

beforeEach(() => {
  nextId = 0;
  sqlite.exec("SAVEPOINT velocity_test");
  sqlite.exec("DELETE FROM history");
  sqlite.exec("DELETE FROM handoff_records");
  sqlite.exec("DELETE FROM br_mutation_events");
  sqlite.exec("DELETE FROM scanner_scans");
  sqlite.exec(
    "DELETE FROM gateway_kv_store WHERE namespace LIKE 'context-packs:%'",
  );
});

afterEach(() => {
  setSystemTime();
  sqlite.exec("ROLLBACK TO velocity_test");
  sqlite.exec("RELEASE velocity_test");
});

describe("measured velocity from SQLite evidence", () => {
  test("empty stores produce unavailable measurements, null history gaps and no forecast", () => {
    const score = getVelocityScore("24h", NOW);
    expect(score.overall_score).toBeNull();
    expect(Object.values(score.components)).toEqual([
      null,
      null,
      null,
      null,
      null,
    ]);
    expect(score.coverage.status).toBe("unavailable");
    expect(score.coverage.available_weight).toBe(0);
    expect(score.coverage.comparison_weight).toBe(0);
    expect(score.coverage.baseline).toBeNull();
    expect(score.trend).toBe("insufficient_data");
    expect(score.trend_magnitude).toBeNull();
    expect(score.evidence.completed_interactions).toBe(0);
    const stages = getVelocityStages("24h", NOW);
    expect(stages.execute.completed_interactions).toBe(0);
    expect(stages.execute.avg_execution_duration_seconds).toBeNull();
    expect(stages.coordinate.handoff_success_rate).toBeNull();
    expect(stages.scan.files_scanned_per_second).toBeNull();
    expect(stages.remember.memory_pack_rate).toBeNull();
    const learning = getVelocityLearning("24h", NOW);
    expect(learning.improvement_rate.overall).toBeNull();
    expect(Object.keys(learning.improvement_rate.by_agent)).toEqual([]);
    const trends = getVelocityTrends("24h", NOW);
    expect(trends.forecast_7d).toBeNull();
    expect(trends.confidence).toBeNull();
    expect(trends.forecast_unavailable_reason).toContain("not available");
    const history = getVelocityHistory("30d", NOW);
    expect(history.points).toHaveLength(30);
    expect(
      history.points.every(
        (point) => point.score === null && point.available_weight === 0,
      ),
    ).toBe(true);
    expect(history.average).toBeNull();
    expect(history.best).toBeNull();
    expect(history.worst).toBeNull();
  });

  test("only completed send observations count; pending, malformed, invalid and future records do not", () => {
    task();
    task({ outcome: "failure" });
    task({ outcome: "timeout" });
    task({ outcome: "interrupted" });
    task({ duration: 0 });
    task({ rawInput: "{malformed" }); // Outcome evidence is still valid, labels are unknown.
    task({ outcome: "pending" });
    task({ rawOutput: "{malformed" });
    task({ rawOutput: "{}" });
    task({ command: "checkpoint" });
    task({ completedAt: NOW + 1000 });
    task({ duration: -1 });
    task({ duration: "invalid" });
    task({ duration: Number.MAX_SAFE_INTEGER + 1 });
    const score = getVelocityScore("24h", NOW);
    expect(score.evidence.completed_interactions).toBe(6);
    expect(score.evidence.successful_interactions).toBe(3);
    expect(score.evidence.failed_interactions).toBe(3);
    expect(score.evidence.duration_samples).toBe(2);
    expect(score.evidence.average_success_duration_seconds).toBe(2);
    expect(score.overall_score).toBe(50);
    expect(score.components.success_rate_score).toBe(50);
    expect(score.coverage.available_weight).toBe(0.2);
  });

  test("legacy Unix-second starts plus millisecond durations obey inclusive start and exclusive end", () => {
    task({ completedAt: NOW - DAY, duration: 2_000 });
    task({ completedAt: NOW - 1_000, duration: 1_000 });
    task({ completedAt: NOW - DAY - 1_000, duration: 2_000 });
    task({ completedAt: NOW, duration: 2_000 });
    const score = getVelocityScore("24h", NOW);
    expect(score.evidence.completed_interactions).toBe(2);
    expect(score.evidence.duration_samples).toBe(2);
    expect(score.evidence.average_success_duration_seconds).toBe(1.5);
    expect(score.evidence.window_start).toBe(new Date(NOW - DAY).toISOString());
    expect(score.evidence.window_end).toBe(new Date(NOW).toISOString());
  });

  test("recorder completion overrides rounded starts and invalid or future timestamps never fall back", () => {
    const midnight = Math.floor(NOW / DAY) * DAY;
    // Rounded start + duration falls before midnight; recorder completion is after it.
    task({
      startedAt: midnight - 1000,
      duration: 500,
      recordedCompletion: new Date(midnight + 100).toISOString(),
    });
    for (const recordedCompletion of [
      null,
      false,
      "not-a-time",
      new Date(NOW + DAY).toISOString(),
    ]) {
      task({ recordedCompletion });
    }
    task({
      startedAt: NOW + DAY,
      recordedCompletion: new Date(NOW - 1000).toISOString(),
    });
    const score = getVelocityScore("24h", midnight + DAY);
    expect(score.evidence.completed_interactions).toBe(1);
    expect(score.evidence.average_success_duration_seconds).toBe(0.5);
    const history = getVelocityHistory("30d", midnight + DAY + 1000);
    expect(history.points.at(-1)?.completed_interactions).toBe(1);
    expect(history.points.at(-2)?.completed_interactions).toBe(0);
  });

  test("the mature first 30 UTC-day baseline produces the documented weighted components", () => {
    baseline(2);
    const now = BASE + 40 * DAY;
    samples(5, now - 2 * DAY + 3_600_000, 20_000);
    samples(4, now - DAY + 3_600_000, 10_000);
    task({ completedAt: now - DAY + 7_200_000, outcome: "failure" });
    for (let index = 0; index < 3; index++)
      handoff("complete", now - 10_000 - index * 1000);
    handoff("failed", now - 20_000);
    const score = getVelocityScore("24h", now);
    expect(score.coverage.baseline).toEqual({
      start: new Date(BASE).toISOString(),
      end: new Date(BASE + 30 * DAY).toISOString(),
      mature: true,
    });
    expect(score.components).toEqual({
      throughput_score: 100,
      cycle_time_score: 100,
      success_rate_score: 80,
      learning_rate_score: 30,
      collaboration_score: 75,
    });
    expect(score.overall_score).toBe(79.5);
    expect(score.coverage.available_weight).toBe(1);
    expect(score.coverage.status).toBe("measured");
    expect(score.coverage.missing_components).toEqual([]);
  });

  test("baseline maturity alone does not permit scoring a window that overlaps the baseline", () => {
    task({ completedAt: BASE + 3_600_000, duration: 20_000 });
    task({ completedAt: BASE + 30 * DAY + 3_600_000, duration: 10_000 });
    const immature = getVelocityScore("24h", BASE + 29 * DAY);
    expect(immature.coverage.baseline?.mature).toBe(false);
    expect(immature.components.throughput_score).toBeNull();
    const overlapping = getVelocityScore(
      "24h",
      BASE + 30 * DAY + 12 * 3_600_000,
    );
    expect(overlapping.coverage.baseline?.mature).toBe(true);
    expect(overlapping.components.throughput_score).toBeNull();
    expect(overlapping.components.cycle_time_score).toBeNull();
    const complete = getVelocityScore("24h", BASE + 31 * DAY);
    expect(complete.components.throughput_score).toBe(100);
    expect(complete.components.cycle_time_score).toBe(100);
  });

  test("learning requires five valid successful durations in each group and reports measured task labels", () => {
    const previous = NOW - 2 * DAY + 3_600_000;
    const current = NOW - DAY + 3_600_000;
    samples(5, previous, 2_000, {
      agent: "velocity-agent-a",
      taskType: "build",
    });
    samples(4, current, 1_000, {
      agent: "velocity-agent-a",
      taskType: "build",
      contextPack: "pack-a",
    });
    expect(getVelocityLearning("24h", NOW).improvement_rate.overall).toBeNull();
    task({
      completedAt: current + 10_000,
      duration: 0,
      agent: "velocity-agent-a",
      taskType: "build",
    });
    const zero = getVelocityLearning("24h", NOW);
    expect(zero.sample_size.current).toBe(5);
    expect(zero.improvement_rate.overall).toBeNull();
    expect(Object.keys(zero.improvement_rate.by_agent)).toEqual([]);
    task({
      completedAt: current + 20_000,
      duration: 1_000,
      agent: "velocity-agent-a",
      taskType: "build",
      contextPack: "pack-a",
    });
    samples(5, previous, 4_000, {
      agent: "velocity-agent-b",
      taskType: "test",
    });
    samples(5, current, 8_000, { agent: "velocity-agent-b", taskType: "test" });
    const measured = getVelocityLearning("24h", NOW);
    expect(measured.sample_size).toEqual({
      current: 11,
      previous: 10,
      minimum: 5,
    });
    expect(measured.improvement_rate.overall).toBe(-50);
    expect(measured.improvement_rate.by_agent).toEqual({
      "velocity-agent-a": 50,
      "velocity-agent-b": -100,
    });
    expect(measured.improvement_rate.by_task_type).toEqual({
      build: 50,
      test: -100,
    });
    expect(measured.knowledge_reuse.context_attachment_rate).toBeCloseTo(
      5 / 11,
    );
    expect(measured.knowledge_reuse.cache_hit_rate).toBeNull();
    expect(measured.error_reduction.overall_error_rate_trend).toBe(0);
  });

  test("failure-rate comparisons require five total observations and remain distinct from duration learning", () => {
    samples(3, NOW - 2 * DAY + 3_600_000, 2_000);
    samples(2, NOW - 2 * DAY + 7_200_000, 2_000, { outcome: "failure" });
    samples(4, NOW - DAY + 3_600_000, 2_000);
    expect(
      getVelocityLearning("24h", NOW).error_reduction.overall_error_rate_trend,
    ).toBeNull();
    task({ completedAt: NOW - 1000, outcome: "failure" });
    const learning = getVelocityLearning("24h", NOW);
    expect(learning.error_reduction.overall_error_rate_trend).toBeCloseTo(-0.2);
    expect(learning.improvement_rate.overall).toBeNull();
    expect(getVelocityScore("24h", NOW).components.learning_rate_score).toBe(
      70,
    );
    expect(getVelocityTrends("24h", NOW).acceleration_factors).toContain(
      "Interaction failure rate fell 20 percentage points.",
    );
  });

  test("trends compare only common components, so newly observed collaboration cannot manufacture acceleration", () => {
    for (const completedAt of [
      NOW - 2 * DAY + 3_600_000,
      NOW - DAY + 3_600_000,
    ]) {
      task({ completedAt });
      task({ completedAt: completedAt + 1000, outcome: "failure" });
    }
    handoff("complete", NOW - 1000);
    const score = getVelocityScore("24h", NOW);
    expect(score.overall_score).toBe(66.67);
    expect(score.coverage.available_weight).toBe(0.3);
    expect(score.coverage.comparison_weight).toBe(0.2);
    expect(score.trend).toBe("stable");
    expect(score.trend_magnitude).toBe(0);
  });

  test("trend deltas preserve negative signs and avoid percent changes from a zero denominator", () => {
    samples(2, NOW - 2 * DAY + 3_600_000, 2_000);
    samples(2, NOW - DAY + 3_600_000, 2_000, { outcome: "failure" });
    expect(getVelocityScore("24h", NOW).trend).toBe("decelerating");
    expect(getVelocityScore("24h", NOW).trend_magnitude).toBe(-100);
    const next = NOW + DAY;
    samples(2, NOW + 3_600_000, 2_000);
    expect(getVelocityScore("24h", next).trend).toBe("insufficient_data");
    expect(getVelocityScore("24h", next).trend_magnitude).toBeNull();
  });

  test("stage metrics use retained handoffs, bead changes, scans and context packs without invented quality signals", () => {
    task({ duration: 2_000, contextPack: "pack-a" });
    task({ duration: 4_000, contextPack: 123 });
    task({ outcome: "failure" });
    handoff("complete", NOW - 6_000, 6_000);
    handoff("failed", NOW - 8_000, 2_000);
    handoff("rejected", NOW - 4_000, 4_000, {}); // Legacy completion falls back to updated_at.
    handoff("transferring", NOW - 2_000);
    handoff("complete", NOW + DAY);
    handoff("complete", NOW - 3_000, -1_000);
    for (const eventType of ["created", "closed", "updated"]) {
      sqlite
        .query(
          "INSERT INTO br_mutation_events (id, mutation_id, source_key, project_root, bead_id, event_type, payload_json, payload_hash, captured_at) VALUES (?, ?, ?, '/velocity-test', 'bead-a', ?, '{}', 'hash', ?)",
        )
        .run(id(), id(), id(), eventType, NOW - 1000);
    }
    for (const result of [
      { durationMs: 2_000, filesScanned: 10, summary: { total: 3 } },
      { durationMs: 8_000, filesScanned: 30, summary: { total: 2 } },
      { durationMs: "bad", filesScanned: 100, summary: { total: 4 } },
      { durationMs: -1, filesScanned: -2, summary: { total: -3 } },
    ])
      scan({ ...result, completedAt: new Date(NOW - 1000).toISOString() });
    scan("{malformed");
    scan({
      completedAt: new Date(NOW + DAY).toISOString(),
      durationMs: 1,
      filesScanned: 1000,
    });
    const saved = {
      createdAt: new Date(NOW - 1000).toISOString(),
      metadata: { buildTimeMs: 1_000 },
      sections: { memory: { rules: ["measured-rule"] } },
    };
    pack(saved);
    pack({
      ...saved,
      metadata: { buildTimeMs: 3_000 },
      sections: { memory: { rules: [] } },
    });
    pack("{malformed");
    pack({ ...saved, createdAt: new Date(NOW + DAY).toISOString() });
    pack(saved, "not-context-packs");
    const stages = getVelocityStages("24h", NOW);
    expect(stages.plan.recorded_changes).toBe(3);
    expect(stages.plan.beads_created).toBe(1);
    expect(stages.plan.beads_closed).toBe(1);
    expect(stages.plan.plan_quality_score).toBeNull();
    expect(stages.coordinate.completed_handoffs).toBe(3);
    expect(stages.coordinate.avg_coordination_duration_seconds).toBe(4);
    expect(stages.coordinate.handoff_success_rate).toBeCloseTo(1 / 3);
    expect(stages.execute.completed_interactions).toBe(3);
    expect(stages.execute.avg_execution_duration_seconds).toBe(3);
    expect(stages.execute.interaction_success_rate).toBeCloseTo(2 / 3);
    expect(stages.execute.tool_call_success_rate).toBeNull();
    expect(stages.scan.completed_scans).toBe(4);
    expect(stages.scan.avg_scan_duration_seconds).toBe(5);
    expect(stages.scan.files_scanned_per_second).toBe(4);
    expect(stages.scan.files_scanned).toBe(140);
    expect(stages.scan.findings_reported).toBe(9);
    expect(stages.scan.scan_coverage_percent).toBeNull();
    expect(stages.remember.context_packs_created).toBe(2);
    expect(stages.remember.context_pack_build_seconds).toBe(2);
    expect(stages.remember.memory_pack_rate).toBe(0.5);
    expect(stages.remember.context_attachment_rate).toBeCloseTo(1 / 3);
    expect(stages.remember.knowledge_entries_created).toBeNull();
  });

  test("daily history has exact UTC buckets, preserves null gaps and excludes the partial current day", () => {
    const end = Math.floor(NOW / DAY) * DAY;
    task({ completedAt: end - 30 * DAY });
    task({ completedAt: end - 2 * DAY + 1000 });
    task({ completedAt: end });
    task({ completedAt: NOW });
    const history = getVelocityHistory("30d", NOW);
    expect(history.points).toHaveLength(30);
    expect(history.points[0]?.timestamp).toBe(
      new Date(end - 30 * DAY).toISOString(),
    );
    expect(history.points.at(-1)?.timestamp).toBe(
      new Date(end - DAY).toISOString(),
    );
    expect(
      history.points.reduce(
        (sum, point) => sum + point.completed_interactions,
        0,
      ),
    ).toBe(2);
    expect(history.points[0]?.score).toBe(100);
    expect(history.points.at(-2)?.score).toBe(100);
    expect(history.points.at(-1)?.score).toBeNull();
    expect(history.points[1]?.score).toBeNull();
    expect(history.average).toBeNull();
    for (const period of ["60d", "90d"] as const) {
      const series = getVelocityHistory(period, NOW);
      expect(series.points).toHaveLength(Number.parseInt(period, 10));
      expect(
        series.points.every((point) =>
          point.timestamp.endsWith("T00:00:00.000Z"),
        ),
      ).toBe(true);
    }
  });

  test("history never backfills pre-baseline scores with future measurements and summarizes only full coverage", () => {
    baseline();
    const day = (date: string) => Date.parse(`${date}T00:00:00.000Z`);
    samples(5, day("2026-04-11") + 3_600_000, 20_000);
    samples(5, day("2026-04-12") + 3_600_000, 20_000);
    samples(5, day("2026-04-13") + 3_600_000, 10_000);
    handoff("complete", day("2026-04-12") + 7_200_000);
    handoff("failed", day("2026-04-13") + 7_200_000);
    const history = getVelocityHistory("90d", NOW);
    const point = (date: string) =>
      history.points.find(
        (entry) => entry.timestamp === new Date(day(date)).toISOString(),
      );
    expect(point("2026-01-30")?.available_weight).toBe(0.2);
    expect(point("2026-01-30")?.score).toBe(100);
    expect(point("2026-01-31")?.available_weight).toBe(0.25);
    expect(point("2026-01-31")?.score).toBe(0);
    expect(point("2026-04-12")?.score).toBe(77.5);
    expect(point("2026-04-13")?.score).toBe(85);
    expect(history.average).toBe(81.25);
    expect(history.best).toEqual({
      timestamp: new Date(day("2026-04-13")).toISOString(),
      score: 85,
    });
    expect(history.worst).toEqual({
      timestamp: new Date(day("2026-04-12")).toISOString(),
      score: 77.5,
    });
  });

  test("routes use actual data and reject invalid periods for every endpoint", async () => {
    setSystemTime(new Date(NOW));
    const app = new Hono().route("/velocity", velocity);
    task();
    const response = await app.request("/velocity/score");
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data.overall_score).toBe(100);
    expect(body.data.evidence.completed_interactions).toBe(1);
    expect(body.data.coverage.status).toBe("partial");
    for (const endpoint of [
      "score",
      "stages",
      "learning",
      "trends",
      "history",
    ]) {
      expect(
        (await app.request(`/velocity/${endpoint}?period=invalid`)).status,
      ).toBe(400);
    }
    expect((await app.request("/velocity/history?period=24h")).status).toBe(
      400,
    );
    expect((await app.request("/velocity/score?period=90d")).status).toBe(400);
    expect(
      (await (await app.request("/velocity/history?period=60d")).json()).data
        .points,
    ).toHaveLength(60);
  });

  test("database failures propagate as HTTP 500 instead of returning fabricated successful analytics", async () => {
    setSystemTime(new Date(NOW));
    const app = new Hono().route("/velocity", velocity);
    // The enclosing savepoint restores the schema after this isolated failure.
    sqlite.exec("ALTER TABLE history RENAME TO velocity_test_missing_history");
    for (const endpoint of [
      "score",
      "stages",
      "learning",
      "trends",
      "history",
    ]) {
      const response = await app.request(`/velocity/${endpoint}`);
      expect(response.status).toBe(500);
      const body = await response.json();
      expect(body.data).toBeUndefined();
      expect(body.error).toBeDefined();
    }
  });
});
