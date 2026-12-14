import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { z } from "zod";
import { useUiStore } from "../../stores/ui";
import { StatusPill } from "../ui/StatusPill";

const PeriodSchema = z.enum(["1h", "24h", "7d", "30d"]);
const count = z.number().int().nonnegative();
const value = z.number().nonnegative();
const identity = { agentId: z.string(), period: PeriodSchema };
const SummarySchema = z.object({
  ...identity,
  productivity: z.object({
    ...identity,
    tasksCompleted: count,
    successfulTasks: count,
    failedTasks: count,
    pendingTasks: count,
    interruptedTasks: count,
    measuredTokenTasks: count,
    totalTokens: value,
  }),
  successRate: z.object({ ...identity, successRate: value.max(100) }),
  duration: z.object({
    ...identity,
    measuredTasks: count,
    avgDuration: value,
    median: value,
    p95: value,
  }),
  efficiency: z.object({
    ...identity,
    completedTasks: count,
    measuredTasks: count,
    unmeasuredTasks: count,
    fleetMeasuredTasks: count,
    avgTokensPerTask: value.nullable(),
    avgPromptTokens: value.nullable(),
    avgCompletionTokens: value.nullable(),
    vsFleetAverage: z.number().nullable(),
  }),
  quality: z.object({
    ...identity,
    errorsByCategory: z.record(z.string(), count),
  }),
  recommendations: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      description: z.string(),
      actions: z.array(z.string()),
    }),
  ),
});
const EnvelopeSchema = z.object({ data: SummarySchema });
type Period = z.infer<typeof PeriodSchema>;

function number(value: number | null): string {
  return value === null
    ? "Not measured"
    : value.toLocaleString(undefined, { maximumFractionDigits: 1 });
}

function duration(value: number, measured: number): string {
  if (measured === 0) return "Not measured";
  return value < 1000 ? `${number(value)} ms` : `${number(value / 1000)} s`;
}

export function AgentPerformancePanel({ agentId }: { agentId: string }) {
  const mockMode = useUiStore((state) => state.mockMode);
  const [period, setPeriod] = useState<Period>("24h");
  const periodId = useId();
  const query = useQuery({
    queryKey: ["analytics", "agent-performance", agentId, period],
    enabled: !mockMode && Boolean(agentId),
    retry: false,
    staleTime: 30_000,
    refetchInterval: mockMode ? false : 30_000,
    queryFn: async ({ signal }) => {
      const response = await fetch(
        `/api/analytics/agents/${encodeURIComponent(agentId)}?period=${period}`,
        { signal },
      );
      if (!response.ok) {
        const body: unknown = await response.json().catch(() => null);
        const error = z
          .object({ error: z.object({ message: z.string() }) })
          .safeParse(body);
        throw new Error(
          error.success
            ? error.data.error.message
            : `Performance request failed (${response.status}).`,
        );
      }
      const parsed = EnvelopeSchema.safeParse(await response.json());
      if (!parsed.success)
        throw new Error("Performance response could not be verified.");
      const result = parsed.data.data;
      for (const metric of [
        result,
        result.productivity,
        result.successRate,
        result.duration,
        result.efficiency,
        result.quality,
      ]) {
        if (metric.agentId !== agentId || metric.period !== period) {
          throw new Error(
            "Performance response does not match the selected agent and period.",
          );
        }
      }
      return result;
    },
  });
  const data = query.data;

  return (
    <section
      className="card"
      aria-label="Agent performance"
      style={{ marginTop: 16 }}
    >
      <div className="card__header">
        <h3>Performance</h3>
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <label htmlFor={periodId}>Performance period</label>
          <select
            id={periodId}
            value={period}
            disabled={mockMode || !agentId}
            onChange={(event) => {
              const selected = PeriodSchema.safeParse(event.target.value);
              if (selected.success) setPeriod(selected.data);
            }}
          >
            <option value="1h">Last hour</option>
            <option value="24h">Last 24 hours</option>
            <option value="7d">Last 7 days</option>
            <option value="30d">Last 30 days</option>
          </select>
          <button
            type="button"
            className="button button--ghost"
            disabled={mockMode || !agentId || query.isFetching}
            onClick={() => void query.refetch()}
          >
            Refresh performance
          </button>
        </div>
      </div>
      {mockMode ? (
        <p>Turn off demo mode to view measured agent performance.</p>
      ) : !agentId ? (
        <p>Select an agent to inspect recorded performance.</p>
      ) : query.isPending ? (
        <output>Loading performance…</output>
      ) : query.isError ? (
        <div role="alert">
          <p>Could not load performance: {query.error.message}</p>
          <button
            type="button"
            className="button button--ghost"
            onClick={() => void query.refetch()}
          >
            Retry performance
          </button>
        </div>
      ) : data ? (
        <>
          <p className="muted">
            Recorded turns started in this period. A successful turn means the
            driver returned to idle; it does not verify that the requested work
            was correct.
          </p>
          {data.productivity.tasksCompleted === 0 && (
            <p>No completed turns in this period.</p>
          )}
          <div className="grid grid--2">
            <div>
              <h4>Turn outcomes</h4>
              <dl>
                <dt>Completed turns</dt>
                <dd>{number(data.productivity.tasksCompleted)}</dd>
                <dt>Returned to idle</dt>
                <dd>
                  {number(data.productivity.successfulTasks)}
                  {data.productivity.tasksCompleted > 0 &&
                    ` (${number(data.successRate.successRate)}%)`}
                </dd>
                <dt>Failures and timeouts</dt>
                <dd>{number(data.productivity.failedTasks)}</dd>
                <dt>Pending</dt>
                <dd>{number(data.productivity.pendingTasks)}</dd>
                <dt>Interrupted</dt>
                <dd>{number(data.productivity.interruptedTasks)}</dd>
              </dl>
              <p className="muted">
                Pending and interrupted turns are excluded from completion rates
                and duration averages.
              </p>
            </div>
            <div>
              <h4>Duration</h4>
              <dl>
                <dt>Average duration</dt>
                <dd>
                  {duration(
                    data.duration.avgDuration,
                    data.duration.measuredTasks,
                  )}
                </dd>
                <dt>Median duration</dt>
                <dd>
                  {duration(data.duration.median, data.duration.measuredTasks)}
                </dd>
                <dt>95th percentile</dt>
                <dd>
                  {duration(data.duration.p95, data.duration.measuredTasks)}
                </dd>
              </dl>
              <p className="muted">
                Based on {number(data.duration.measuredTasks)} completed turns,
                including failures and timeouts.
              </p>
            </div>
            <div>
              <h4>Provider token usage</h4>
              <StatusPill
                tone={data.efficiency.measuredTasks > 0 ? "info" : "muted"}
              >
                {data.efficiency.measuredTasks} of{" "}
                {data.efficiency.completedTasks} completed turns measured
              </StatusPill>
              <dl>
                <dt>Tokens per measured turn</dt>
                <dd>{number(data.efficiency.avgTokensPerTask)}</dd>
                <dt>Prompt tokens per measured turn</dt>
                <dd>{number(data.efficiency.avgPromptTokens)}</dd>
                <dt>Completion tokens per measured turn</dt>
                <dd>{number(data.efficiency.avgCompletionTokens)}</dd>
                <dt>Total measured tokens</dt>
                <dd>
                  {number(
                    data.productivity.measuredTokenTasks > 0
                      ? data.productivity.totalTokens
                      : null,
                  )}
                </dd>
              </dl>
              <p className="muted">
                {data.efficiency.unmeasuredTasks} completed turns have no
                complete provider usage. Unknown usage is excluded, never
                treated as zero.
              </p>
              {data.efficiency.vsFleetAverage !== null && (
                <p className="muted">
                  {number(Math.abs(data.efficiency.vsFleetAverage))}%{" "}
                  {data.efficiency.vsFleetAverage < 0 ? "below" : "above"} the
                  fleet average for this period (
                  {data.efficiency.fleetMeasuredTasks} measured turns).
                  Workloads may differ.
                </p>
              )}
            </div>
            <div>
              <h4>Recorded errors</h4>
              {Object.keys(data.quality.errorsByCategory).length === 0 ? (
                <p>No recorded errors in this period.</p>
              ) : (
                <ul>
                  {Object.entries(data.quality.errorsByCategory).map(
                    ([category, total]) => (
                      <li key={category}>
                        {category.replaceAll("_", " ")}: {number(total)}
                      </li>
                    ),
                  )}
                </ul>
              )}
            </div>
          </div>
          {data.recommendations.length > 0 && (
            <div>
              <h4>Suggested follow-up</h4>
              <p className="muted">
                Threshold-based suggestions. Improvements have not been
                measured.
              </p>
              <ul>
                {data.recommendations.map((recommendation) => (
                  <li key={recommendation.id}>
                    <strong>{recommendation.title}</strong>
                    <p>{recommendation.description}</p>
                    <p>{recommendation.actions.join(" · ")}</p>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      ) : null}
    </section>
  );
}
