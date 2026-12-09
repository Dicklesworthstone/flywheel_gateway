/**
 * Pipelines Page - Pipeline orchestration dashboard.
 *
 * Provides a UI for managing multi-step workflow pipelines including:
 * - Pipeline list with status and stats
 * - Run history and monitoring
 * - Pipeline enable/disable controls
 * - Run execution controls (run, pause, resume, cancel)
 */

import { useQuery } from "@tanstack/react-query";
import {
  AlertCircle,
  Calendar,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Loader2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Settings,
  Square,
  Trash2,
  Webhook,
  XCircle,
  Zap,
} from "lucide-react";
import { useState } from "react";

import {
  PipelineEditor,
  parsePipelineParameters,
} from "../components/pipelines/PipelineEditor";
import { PipelineTemplates } from "../components/pipelines/PipelineTemplates";
import { MockDataBanner } from "../components/ui/MockDataBanner";
import { StatusPill } from "../components/ui/StatusPill";
import {
  type CreatePipelineInput,
  type Pipeline,
  type PipelineAgentAttempt,
  type PipelineRun,
  type PipelineStatus,
  type PipelineStep,
  type StepStatus,
  type TriggerType,
  useCancelPipeline,
  useCreatePipeline,
  useDeletePipeline,
  usePausePipeline,
  usePipelineRuns,
  usePipelines,
  useResumePipeline,
  useRunPipeline,
  useSubmitApproval,
  useTogglePipeline,
  useUpdatePipeline,
} from "../hooks/usePipelines";
import { useUiStore } from "../stores/ui";

// ============================================================================
// Helpers
// ============================================================================

const statusTone: Record<
  PipelineStatus | StepStatus,
  "positive" | "warning" | "danger" | "muted"
> = {
  idle: "muted",
  running: "warning",
  paused: "muted",
  completed: "positive",
  failed: "danger",
  cancelled: "muted",
  pending: "muted",
  skipped: "muted",
};

const triggerIcons: Record<TriggerType, typeof Play> = {
  manual: Play,
  schedule: Calendar,
  webhook: Webhook,
  bead_event: Zap,
};

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 3600000)
    return `${Math.floor(ms / 60000)}m ${Math.floor((ms % 60000) / 1000)}s`;
  return `${Math.floor(ms / 3600000)}h ${Math.floor((ms % 3600000) / 60000)}m`;
}

function formatRelativeTime(dateString: string, isFuture = false): string {
  const date = new Date(dateString);
  const now = new Date();
  const diff = isFuture
    ? date.getTime() - now.getTime()
    : now.getTime() - date.getTime();

  // Handle edge case where diff is negative
  if (diff < 0) {
    return isFuture ? "now" : "just now";
  }

  const suffix = isFuture ? "" : " ago";
  const prefix = isFuture ? "in " : "";

  if (diff < 60000) return isFuture ? "in <1m" : "just now";
  if (diff < 3600000) return `${prefix}${Math.floor(diff / 60000)}m${suffix}`;
  if (diff < 86400000)
    return `${prefix}${Math.floor(diff / 3600000)}h${suffix}`;
  return `${prefix}${Math.floor(diff / 86400000)}d${suffix}`;
}

function getSuccessRate(stats: Pipeline["stats"]): number {
  if (stats.totalRuns === 0) return 0;
  return Math.round((stats.successfulRuns / stats.totalRuns) * 100);
}

// ============================================================================
// Components
// ============================================================================

interface BeadDeliveryStatus {
  summary: {
    pending: number;
    admitted: number;
    skipped: number;
    unconfirmedMutations: number;
  };
  deliveries: Array<{
    eventId: string;
    pipelineId: string;
    pipelineVersion: number;
    status: "pending" | "admitted" | "skipped";
    beadId: string;
    eventType: string;
    lastError: string | null;
    attempts: number;
    runId: string | null;
  }>;
  mutations: Array<{
    mutationId: string;
    operation: string;
    projectRoot: string;
    phase: "prepared" | "recorded" | "uncertain";
    error: string | null;
  }>;
}

function BeadDeliveryOverview({ enabled }: { enabled: boolean }) {
  const query = useQuery({
    queryKey: ["pipelines", "bead-deliveries"],
    enabled,
    retry: false,
    staleTime: 5_000,
    refetchInterval: enabled ? 10_000 : false,
    queryFn: async ({ signal }): Promise<BeadDeliveryStatus> => {
      const response = await fetch("/api/pipelines/bead-deliveries?limit=30", {
        signal,
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok)
        throw new Error(
          body.error?.message ?? "Could not load bead deliveries.",
        );
      const value = body.data as BeadDeliveryStatus;
      if (
        !value?.summary ||
        !Array.isArray(value.deliveries) ||
        !Array.isArray(value.mutations)
      ) {
        throw new Error("The gateway returned invalid bead delivery status.");
      }
      return value;
    },
  });
  if (!enabled) return null;
  const data = query.data;
  return (
    <section
      id="bead-deliveries"
      aria-label="Bead event delivery"
      className="card"
      style={{ marginBottom: 16 }}
    >
      <div className="card__header">
        <h3>Bead event delivery</h3>
        <button
          type="button"
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
        >
          Refresh deliveries
        </button>
      </div>
      {query.isLoading && <p role="status">Loading bead deliveries…</p>}
      {query.error && (
        <p role="alert" className="error-text">
          {query.error.message}
        </p>
      )}
      {data && (
        <>
          <p>
            {data.summary.pending} pending · {data.summary.admitted} admitted ·{" "}
            {data.summary.skipped} skipped
          </p>
          {data.summary.unconfirmedMutations > 0 && (
            <p role="alert">
              {data.summary.unconfirmedMutations} bead mutations need review. A
              command may still be running, or may have completed before its
              event was saved. Check the bead and run history before repeating a
              command or starting work manually.
            </p>
          )}
          <details>
            <summary>Recent delivery details</summary>
            {data.deliveries.length === 0 && (
              <p>No captured bead events have targeted a pipeline yet.</p>
            )}
            <ul>
              {data.deliveries.map((delivery) => (
                <li key={`${delivery.eventId}:${delivery.pipelineId}`}>
                  <strong>
                    {delivery.beadId} · {delivery.eventType}
                  </strong>{" "}
                  → <code>{delivery.pipelineId}</code> version{" "}
                  {delivery.pipelineVersion}: {delivery.status}.
                  {delivery.runId && (
                    <>
                      {" "}
                      Run <code>{delivery.runId}</code>.
                    </>
                  )}
                  {delivery.lastError && <p>{delivery.lastError}</p>}
                </li>
              ))}
            </ul>
            <ul>
              {data.mutations
                .filter((mutation) => mutation.phase !== "recorded")
                .map((mutation) => (
                  <li key={mutation.mutationId}>
                    <code>{mutation.mutationId}</code> · {mutation.operation} ·{" "}
                    {mutation.phase}
                    <p>
                      Project: <code>{mutation.projectRoot}</code>
                    </p>
                    {mutation.error && <p>{mutation.error}</p>}
                  </li>
                ))}
            </ul>
          </details>
        </>
      )}
    </section>
  );
}

interface PipelineCardProps {
  pipeline: Pipeline;
  isExpanded: boolean;
  onToggleExpand: () => void;
  onRun: (parameters: string) => void;
  onEdit: () => void;
  onToggleEnabled: () => void;
  onDelete: () => void;
  isRunning: boolean;
  isToggling: boolean;
  isDeleting: boolean;
  readOnly: boolean;
}

function PipelineCard({
  pipeline,
  isExpanded,
  onToggleExpand,
  onRun,
  onEdit,
  onToggleEnabled,
  onDelete,
  isRunning,
  isToggling,
  isDeleting,
  readOnly,
}: PipelineCardProps) {
  const [runParameters, setRunParameters] = useState("{}");
  const TriggerIcon = triggerIcons[pipeline.trigger.type];
  const successRate = getSuccessRate(pipeline.stats);

  return (
    <div className={`card ${!pipeline.enabled ? "card--muted" : ""}`}>
      <button
        type="button"
        className="card__header"
        style={{
          cursor: "pointer",
          background: "transparent",
          border: "none",
          padding: 0,
          width: "100%",
          textAlign: "left",
        }}
        onClick={onToggleExpand}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
          {isExpanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
          <h4 style={{ margin: 0 }}>{pipeline.name}</h4>
          {!pipeline.enabled && <StatusPill tone="muted">disabled</StatusPill>}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: "0.75rem" }}>
          <span
            className="muted"
            style={{ display: "flex", alignItems: "center", gap: "0.25rem" }}
          >
            <TriggerIcon size={14} />
            {pipeline.trigger.type}
          </span>
          <span className="muted">v{pipeline.version}</span>
          <StatusPill
            tone={
              successRate >= 80
                ? "positive"
                : successRate >= 50
                  ? "warning"
                  : "danger"
            }
          >
            {successRate}% success
          </StatusPill>
        </div>
      </button>

      {isExpanded && (
        <div className="card__body">
          {pipeline.description && (
            <p className="muted" style={{ marginBottom: "1rem" }}>
              {pipeline.description}
            </p>
          )}

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(120px, 1fr))",
              gap: "1rem",
              marginBottom: "1rem",
            }}
          >
            <div>
              <div className="muted" style={{ fontSize: "0.75rem" }}>
                Total Runs
              </div>
              <div style={{ fontSize: "1.25rem", fontWeight: 600 }}>
                {pipeline.stats.totalRuns}
              </div>
            </div>
            <div>
              <div className="muted" style={{ fontSize: "0.75rem" }}>
                Successful
              </div>
              <div
                style={{
                  fontSize: "1.25rem",
                  fontWeight: 600,
                  color: "var(--color-positive)",
                }}
              >
                {pipeline.stats.successfulRuns}
              </div>
            </div>
            <div>
              <div className="muted" style={{ fontSize: "0.75rem" }}>
                Failed
              </div>
              <div
                style={{
                  fontSize: "1.25rem",
                  fontWeight: 600,
                  color: "var(--color-danger)",
                }}
              >
                {pipeline.stats.failedRuns}
              </div>
            </div>
            <div>
              <div className="muted" style={{ fontSize: "0.75rem" }}>
                Avg Duration
              </div>
              <div style={{ fontSize: "1.25rem", fontWeight: 600 }}>
                {formatDuration(pipeline.stats.averageDurationMs)}
              </div>
            </div>
          </div>

          <div style={{ marginBottom: "1rem" }}>
            <div
              className="muted"
              style={{ fontSize: "0.75rem", marginBottom: "0.5rem" }}
            >
              Steps ({pipeline.steps.length})
            </div>
            <div style={{ display: "flex", gap: "0.25rem", flexWrap: "wrap" }}>
              {pipeline.steps.map((step, i) => (
                <div
                  key={step.id}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "0.25rem",
                    padding: "0.25rem 0.5rem",
                    background: "var(--color-surface-elevated)",
                    borderRadius: "var(--radius-sm)",
                    fontSize: "0.75rem",
                  }}
                >
                  <span className="mono">{i + 1}.</span>
                  <span>{step.name}</span>
                  <span style={{ fontSize: "0.625rem" }}>
                    <StatusPill tone={statusTone[step.status]}>
                      {step.type}
                    </StatusPill>
                  </span>
                </div>
              ))}
            </div>
          </div>

          {pipeline.tags && pipeline.tags.length > 0 && (
            <div style={{ marginBottom: "1rem" }}>
              <div
                className="muted"
                style={{ fontSize: "0.75rem", marginBottom: "0.25rem" }}
              >
                Tags
              </div>
              <div style={{ display: "flex", gap: "0.25rem" }}>
                {pipeline.tags.map((tag) => (
                  <span
                    key={tag}
                    style={{
                      padding: "0.125rem 0.5rem",
                      background: "var(--color-accent-subtle)",
                      borderRadius: "var(--radius-full)",
                      fontSize: "0.75rem",
                    }}
                  >
                    {tag}
                  </span>
                ))}
              </div>
            </div>
          )}

          <details style={{ marginBottom: "1rem" }}>
            <summary>Run parameters</summary>
            <p className="muted">
              Supply a JSON object for this run. Values override the pipeline's
              context defaults and are available to step prompts and
              expressions.
            </p>
            <textarea
              className="mono"
              aria-label={`Run parameters for ${pipeline.name}`}
              rows={4}
              value={runParameters}
              disabled={readOnly || isRunning}
              onChange={(event) => setRunParameters(event.target.value)}
            />
          </details>

          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
            }}
          >
            <div className="muted" style={{ fontSize: "0.75rem" }}>
              {pipeline.lastRunAt &&
                `Last run ${formatRelativeTime(pipeline.lastRunAt)}`}
              {pipeline.trigger.nextTriggerAt &&
                ` · Next: ${formatRelativeTime(pipeline.trigger.nextTriggerAt, true)}`}
            </div>
            <div style={{ display: "flex", gap: "0.5rem" }}>
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={onEdit}
                disabled={readOnly}
              >
                Edit
              </button>
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={(e) => {
                  e.stopPropagation();
                  onDelete();
                }}
                disabled={isDeleting || readOnly}
                title="Delete pipeline"
              >
                {isDeleting ? (
                  <Loader2 size={14} className="spin" />
                ) : (
                  <Trash2 size={14} />
                )}
                Delete
              </button>
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleEnabled();
                }}
                disabled={isToggling || readOnly}
              >
                {isToggling ? (
                  <Loader2 size={14} className="spin" />
                ) : (
                  <Settings size={14} />
                )}
                {pipeline.enabled ? "Disable" : "Enable"}
              </button>
              <button
                type="button"
                className="btn btn--primary btn--sm"
                onClick={(e) => {
                  e.stopPropagation();
                  onRun(runParameters);
                }}
                disabled={!pipeline.enabled || isRunning || readOnly}
              >
                {isRunning ? (
                  <Loader2 size={14} className="spin" />
                ) : (
                  <Play size={14} />
                )}
                Run
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

interface RunRowProps {
  run: PipelineRun;
  onPause: () => void;
  onResume: () => void;
  onCancel: () => void;
  onDecision: (
    stepId: string,
    decision: "approved" | "rejected",
    gateId?: string,
  ) => void;
  isLoading: boolean;
}

const attemptLabels: Record<PipelineAgentAttempt["status"], string> = {
  spawning: "Starting agent",
  preparing: "Preparing task",
  dispatching: "Sending task",
  submitted: "Task submitted",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Cancelled",
  skipped: "Skipped",
  cleanup_failed: "Cleanup failed",
};

function AgentAttempts({ step }: { step: PipelineStep }) {
  const output = step.result?.output;
  const trace =
    step.result?.error?.details?.["agentAttempts"] ??
    (output && typeof output === "object" && "agentAttempts" in output
      ? output.agentAttempts
      : undefined);
  if (!Array.isArray(trace) || trace.length === 0) return null;
  const attempts = trace
    .slice(0, 64)
    .filter(
      (entry): entry is PipelineAgentAttempt =>
        entry !== null &&
        typeof entry === "object" &&
        typeof entry.status === "string" &&
        Object.hasOwn(attemptLabels, entry.status) &&
        typeof entry.dispatched === "boolean" &&
        typeof entry.stopped === "boolean",
    );
  if (attempts.length === 0) return null;
  const needsReview =
    (step.status === "failed" || step.status === "cancelled") &&
    attempts.some((attempt) => attempt.dispatched);
  return (
    <details style={{ marginTop: "0.5rem" }}>
      <summary>Account attempts ({attempts.length})</summary>
      <ol aria-label={`Account attempts for ${step.name}`}>
        {attempts.map((attempt, index) => (
          <li
            key={`${index}:${attempt.agentId ?? attempt.accountId ?? "attempt"}`}
          >
            <strong>{attemptLabels[attempt.status]}</strong>
            {typeof attempt.accountId === "string" && (
              <>
                {" "}
                · Account <code>{attempt.accountId.slice(0, 160)}</code>
              </>
            )}
            {typeof attempt.agentId === "string" && (
              <>
                {" "}
                · Agent <code>{attempt.agentId.slice(0, 160)}</code>
              </>
            )}
            {typeof attempt.code === "string" &&
              /^[A-Z][A-Z0-9_]{0,79}$/.test(attempt.code) && (
                <>
                  {" "}
                  · <code>{attempt.code}</code>
                </>
              )}
            {attempt.dispatched && " · Dispatch started"}
            {attempt.agentId &&
              !attempt.stopped &&
              " · Agent not confirmed stopped"}
            {typeof attempt.recoveryCheckpointId === "string" && (
              <>
                {" "}
                · Recovery checkpoint{" "}
                <code>{attempt.recoveryCheckpointId.slice(0, 160)}</code>
              </>
            )}
          </li>
        ))}
      </ol>
      {trace.length > 64 && (
        <p className="muted">Showing the first 64 attempts.</p>
      )}
      {needsReview && (
        <p className="muted">
          Dispatch started. Review this attempt before retrying; account
          fallback does not replay a task after dispatch.
        </p>
      )}
    </details>
  );
}

function RunRow({
  run,
  onPause,
  onResume,
  onCancel,
  onDecision,
  isLoading,
}: RunRowProps) {
  const [expanded, setExpanded] = useState(false);
  const awaitingApproval =
    run.status === "running" &&
    run.steps.some(
      (step) => step.type === "approval" && step.status === "running",
    );
  const StatusIcon = {
    idle: Clock,
    running: Loader2,
    paused: Pause,
    completed: CheckCircle2,
    failed: XCircle,
    cancelled: Square,
  }[run.status];

  return (
    <div>
      <div
        className="table__row"
        style={{ gridTemplateColumns: "2fr 1fr 1fr 1fr 1fr 1fr" }}
      >
        <button
          type="button"
          className="btn btn--ghost btn--sm mono"
          onClick={() => setExpanded((value) => !value)}
          aria-expanded={expanded || awaitingApproval}
          aria-label={`View run ${run.id}`}
        >
          {expanded || awaitingApproval ? (
            <ChevronDown size={14} />
          ) : (
            <ChevronRight size={14} />
          )}
          {run.id}
        </button>
        <span style={{ display: "flex", alignItems: "center", gap: "0.25rem" }}>
          <StatusIcon
            size={14}
            className={run.status === "running" ? "spin" : ""}
          />
          <StatusPill tone={statusTone[run.status]}>
            {awaitingApproval ? "awaiting approval" : run.status}
          </StatusPill>
        </span>
        <span>{formatRelativeTime(run.startedAt)}</span>
        <span>
          {run.durationMs !== undefined ? formatDuration(run.durationMs) : "—"}
        </span>
        <span>{run.triggeredBy.type}</span>
        <span style={{ display: "flex", gap: "0.25rem" }}>
          {run.status === "running" && (
            <button
              type="button"
              className="btn btn--ghost btn--xs"
              onClick={onPause}
              disabled={isLoading}
              aria-label={`Pause run ${run.id}`}
            >
              <Pause size={12} />
            </button>
          )}
          {run.status === "paused" && (
            <button
              type="button"
              className="btn btn--ghost btn--xs"
              onClick={onResume}
              disabled={isLoading}
              aria-label={`Resume run ${run.id}`}
            >
              <Play size={12} />
            </button>
          )}
          {(run.status === "running" || run.status === "paused") && (
            <button
              type="button"
              className="btn btn--ghost btn--xs"
              onClick={onCancel}
              disabled={isLoading}
              aria-label={`Cancel run ${run.id}`}
            >
              <Square size={12} />
            </button>
          )}
        </span>
      </div>
      {run.error && (
        <p className="error-text" role="alert">
          <code>{run.error.code}</code>: {run.error.message}
        </p>
      )}
      {(expanded || awaitingApproval) && (
        <div
          style={{
            padding: "0.75rem",
            background: "var(--color-surface-elevated)",
            borderRadius: "var(--radius-sm)",
          }}
        >
          <p className="muted">
            Run uses pipeline version {run.pipelineVersion}.{" "}
            {run.executedStepIds.length}/{run.steps.length} steps finished.
          </p>
          {run.steps.map((step) => {
            const approval =
              step.config?.type === "approval" ? step.config.config : undefined;
            const canDecide =
              run.status === "running" &&
              step.status === "running" &&
              approval !== undefined;
            return (
              <div key={step.id} style={{ marginTop: "0.75rem" }}>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "0.5rem",
                  }}
                >
                  <strong>{step.name}</strong>
                  <StatusPill tone={statusTone[step.status]}>
                    {step.status}
                  </StatusPill>
                </div>
                {step.result?.error && (
                  <p className="error-text">
                    <code>{step.result.error.code}</code>:{" "}
                    {step.result.error.message}
                  </p>
                )}
                <AgentAttempts step={step} />
                {approval && (
                  <>
                    <p>{approval.message}</p>
                    <p className="muted">
                      Approvers: {approval.approvers.join(", ")}.{" "}
                      {step.approvals?.filter(
                        (record) => record.decision === "approved",
                      ).length ?? 0}
                      /{approval.minApprovals ?? 1} approvals received.
                    </p>
                    {step.approvals?.map((record) => (
                      <p key={record.userId}>
                        {record.userId}: {record.decision}
                        {record.comment ? ` — ${record.comment}` : ""}
                      </p>
                    ))}
                    {canDecide && (
                      <div style={{ display: "flex", gap: "0.5rem" }}>
                        <button
                          type="button"
                          className="btn btn--primary btn--sm"
                          disabled={isLoading}
                          onClick={() =>
                            onDecision(step.id, "approved", step.approvalGateId)
                          }
                          aria-label={`Approve ${step.name}`}
                        >
                          <CheckCircle2 size={14} />
                          Approve
                        </button>
                        <button
                          type="button"
                          className="btn btn--ghost btn--sm"
                          disabled={isLoading}
                          onClick={() =>
                            onDecision(step.id, "rejected", step.approvalGateId)
                          }
                          aria-label={`Reject ${step.name}`}
                        >
                          <XCircle size={14} />
                          Reject
                        </button>
                      </div>
                    )}
                    {run.status === "paused" && step.status !== "completed" && (
                      <p className="muted">
                        Resume this run before submitting an approval.
                      </p>
                    )}
                  </>
                )}
                {step.webhookWait && run.status === "running" && (
                  <p className="muted">
                    Waiting for an external callback until{" "}
                    {new Date(step.webhookWait.expiresAt).toLocaleString()}.
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

interface PipelineRunsProps {
  pipelineId: string;
  refreshKey: number;
}

function PipelineRuns({ pipelineId, refreshKey }: PipelineRunsProps) {
  const {
    data: runs,
    isLoading,
    error,
    usingMockData,
    refetch,
  } = usePipelineRuns(pipelineId, { limit: 10, refreshKey });
  const { mutate: pause, isLoading: isPausing } = usePausePipeline();
  const { mutate: resume, isLoading: isResuming } = useResumePipeline();
  const { mutate: cancel, isLoading: isCancelling } = useCancelPipeline();
  const { mutate: submitApproval, isLoading: isDeciding } = useSubmitApproval();
  const [actionError, setActionError] = useState<string | null>(null);
  const [decisionNotice, setDecisionNotice] = useState<string | null>(null);

  const performAction = async (action: () => Promise<unknown>) => {
    setActionError(null);
    setDecisionNotice(null);
    try {
      await action();
      await refetch();
    } catch (error) {
      setActionError(
        error instanceof Error ? error.message : "The run could not be updated",
      );
    }
  };

  if (isLoading) {
    return (
      <div style={{ padding: "1rem", textAlign: "center" }}>
        <Loader2 size={24} className="spin" />
      </div>
    );
  }

  if (error && !usingMockData) {
    return (
      <p className="error-text" role="alert">
        {error.message}
      </p>
    );
  }

  if (!runs || runs.length === 0) {
    return (
      <div style={{ padding: "1rem", textAlign: "center" }} className="muted">
        No runs yet
      </div>
    );
  }

  const isActionLoading =
    isPausing || isResuming || isCancelling || isDeciding || usingMockData;

  return (
    <div className="table" style={{ marginTop: "0.5rem" }}>
      {usingMockData && (
        <MockDataBanner message="Showing example runs. Run controls are disabled." />
      )}
      {actionError && (
        <p className="error-text" role="alert">
          {actionError}
        </p>
      )}
      {decisionNotice && <output>{decisionNotice}</output>}
      <div
        className="table__row table__row--header"
        style={{ gridTemplateColumns: "2fr 1fr 1fr 1fr 1fr 1fr" }}
      >
        <span>Run ID</span>
        <span>Status</span>
        <span>Started</span>
        <span>Duration</span>
        <span>Trigger</span>
        <span>Actions</span>
      </div>
      {runs.map((run) => (
        <RunRow
          key={run.id}
          run={run}
          onPause={() => void performAction(() => pause(pipelineId, run.id))}
          onResume={() => void performAction(() => resume(pipelineId, run.id))}
          onCancel={() => void performAction(() => cancel(pipelineId, run.id))}
          onDecision={(stepId, decision, gateId) =>
            void performAction(async () => {
              const result = await submitApproval(
                pipelineId,
                run.id,
                stepId,
                decision,
                undefined,
                gateId,
              );
              setDecisionNotice(
                `Decision ${result.decision} recorded for ${result.stepId} by ${result.submittedBy}.`,
              );
            })
          }
          isLoading={isActionLoading}
        />
      ))}
    </div>
  );
}

// ============================================================================
// Page Component
// ============================================================================

export function PipelinesPage() {
  const mockMode = useUiStore((state) => state.mockMode);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [showRuns, setShowRuns] = useState<string | null>(null);
  const [filter, setFilter] = useState<"all" | "enabled" | "disabled">("all");
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [showTemplates, setShowTemplates] = useState(false);
  const [preparedDefinition, setPreparedDefinition] = useState<
    CreatePipelineInput | undefined
  >();
  const [draftVersion, setDraftVersion] = useState(0);
  const [editingPipeline, setEditingPipeline] = useState<Pipeline | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [runRefreshKey, setRunRefreshKey] = useState(0);

  const {
    data: pipelines,
    isLoading,
    error,
    usingMockData,
    refetch,
  } = usePipelines(
    filter === "all" ? undefined : { enabled: filter === "enabled" },
  );

  const { mutate: runPipeline, isLoading: isRunning } = useRunPipeline();
  const { mutate: togglePipeline, isLoading: isToggling } = useTogglePipeline();
  const { mutate: createPipeline, isLoading: isCreating } = useCreatePipeline();
  const { mutate: updatePipeline, isLoading: isUpdating } = useUpdatePipeline();
  const { mutate: deletePipeline, isLoading: isDeleting } = useDeletePipeline();
  const readOnly = mockMode || usingMockData;

  const performAction = async (action: () => Promise<void>) => {
    setActionError(null);
    try {
      await action();
    } catch (error) {
      setActionError(
        error instanceof Error
          ? error.message
          : "The pipeline could not be updated",
      );
    }
  };

  const handleRun = async (pipelineId: string, parameters: string) => {
    await performAction(async () => {
      await runPipeline(pipelineId, parsePipelineParameters(parameters));
      setExpandedId(pipelineId);
      setShowRuns(pipelineId);
      setRunRefreshKey((value) => value + 1);
      await refetch();
    });
  };

  const handleToggle = async (pipeline: Pipeline) => {
    await performAction(async () => {
      await togglePipeline(pipeline.id, !pipeline.enabled);
      await refetch();
    });
  };

  const handleDelete = async (pipelineId: string) => {
    await performAction(async () => {
      await deletePipeline(pipelineId);
      await refetch();
    });
  };

  const handleSave = async (
    definition: CreatePipelineInput & { enabled?: boolean },
    expectedVersion?: number,
  ) => {
    if (readOnly) throw new Error("Turn off demo mode to save a pipeline.");
    const saved = editingPipeline
      ? await updatePipeline(editingPipeline.id, {
          ...definition,
          ...(expectedVersion !== undefined && { expectedVersion }),
        })
      : await createPipeline(definition);
    setShowCreateForm(false);
    setShowTemplates(false);
    setPreparedDefinition(undefined);
    setEditingPipeline(null);
    setExpandedId(saved.id);
    setShowRuns(saved.id);
    await refetch();
  };

  return (
    <div className="page">
      <header className="page__header">
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          <div>
            <h1>Pipelines</h1>
            <p className="muted">
              Orchestrate multi-step agent workflows with triggers, conditions,
              and approvals.
            </p>
          </div>
          <div style={{ display: "flex", gap: "0.5rem" }}>
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => {
                setEditingPipeline(null);
                setShowTemplates(false);
                setPreparedDefinition(undefined);
                setDraftVersion((value) => value + 1);
                setShowCreateForm(true);
              }}
              disabled={readOnly || isCreating || isUpdating}
            >
              <Plus size={16} />
              New Pipeline
            </button>
            <button
              type="button"
              className="btn btn--ghost"
              disabled={readOnly || isCreating || isUpdating}
              onClick={() => {
                setShowCreateForm(false);
                setEditingPipeline(null);
                setPreparedDefinition(undefined);
                setShowTemplates(true);
              }}
            >
              From Template
            </button>
            <button
              type="button"
              className="btn btn--ghost"
              onClick={() => void refetch()}
            >
              <RefreshCw size={16} />
              Refresh
            </button>
          </div>
        </div>
      </header>

      {usingMockData && (
        <MockDataBanner message="Showing example pipelines. Changes and executions are disabled." />
      )}
      <BeadDeliveryOverview enabled={!readOnly} />
      {actionError && (
        <p className="error-text" role="alert">
          {actionError}
        </p>
      )}

      {showTemplates && (
        <PipelineTemplates
          disabled={readOnly || isCreating || isUpdating}
          onPrepared={({ definition }) => {
            setPreparedDefinition(definition);
            setEditingPipeline(null);
            setDraftVersion((value) => value + 1);
            setShowTemplates(false);
            setShowCreateForm(true);
          }}
          onCancel={() => setShowTemplates(false)}
        />
      )}
      {showCreateForm && (
        <PipelineEditor
          key={
            editingPipeline
              ? `${editingPipeline.id}:${editingPipeline.version}`
              : `new:${draftVersion}`
          }
          pipeline={editingPipeline ?? undefined}
          initialDefinition={preparedDefinition}
          disabled={readOnly || isCreating || isUpdating}
          onSave={handleSave}
          onCancel={() => {
            setShowCreateForm(false);
            setPreparedDefinition(undefined);
          }}
        />
      )}

      <div style={{ marginBottom: "1rem", display: "flex", gap: "0.5rem" }}>
        <button
          type="button"
          className={`btn btn--sm ${filter === "all" ? "btn--primary" : "btn--ghost"}`}
          onClick={() => setFilter("all")}
        >
          All
        </button>
        <button
          type="button"
          className={`btn btn--sm ${filter === "enabled" ? "btn--primary" : "btn--ghost"}`}
          onClick={() => setFilter("enabled")}
        >
          Enabled
        </button>
        <button
          type="button"
          className={`btn btn--sm ${filter === "disabled" ? "btn--primary" : "btn--ghost"}`}
          onClick={() => setFilter("disabled")}
        >
          Disabled
        </button>
      </div>

      {isLoading && (
        <div style={{ padding: "2rem", textAlign: "center" }}>
          <Loader2 size={32} className="spin" />
          <p className="muted">Loading pipelines...</p>
        </div>
      )}

      {error && (
        <div className="card" style={{ borderColor: "var(--color-danger)" }}>
          <div className="card__header">
            <AlertCircle size={18} color="var(--color-danger)" />
            <span>Error loading pipelines</span>
          </div>
          <div className="card__body">
            <p className="muted" role="alert">
              {error.message}
            </p>
            <button
              type="button"
              className="btn btn--primary btn--sm"
              onClick={() => void refetch()}
            >
              Retry
            </button>
          </div>
        </div>
      )}

      {!isLoading && pipelines && pipelines.length === 0 && (
        <div className="card">
          <div
            className="card__body"
            style={{ textAlign: "center", padding: "2rem" }}
          >
            <Zap size={48} className="muted" style={{ marginBottom: "1rem" }} />
            <h3>No pipelines yet</h3>
            <p className="muted">
              Create your first pipeline to automate multi-step agent workflows.
            </p>
          </div>
        </div>
      )}

      {pipelines && pipelines.length > 0 && (
        <div
          style={{ display: "flex", flexDirection: "column", gap: "0.75rem" }}
        >
          {pipelines.map((pipeline) => (
            <div key={pipeline.id}>
              <PipelineCard
                pipeline={pipeline}
                isExpanded={expandedId === pipeline.id}
                onToggleExpand={() => {
                  setExpandedId(
                    expandedId === pipeline.id ? null : pipeline.id,
                  );
                  if (expandedId !== pipeline.id) setShowRuns(pipeline.id);
                }}
                onRun={(parameters) => void handleRun(pipeline.id, parameters)}
                onEdit={() => {
                  setShowTemplates(false);
                  setPreparedDefinition(undefined);
                  setEditingPipeline(pipeline);
                  setShowCreateForm(true);
                }}
                onToggleEnabled={() => void handleToggle(pipeline)}
                onDelete={() => void handleDelete(pipeline.id)}
                isRunning={isRunning}
                isToggling={isToggling}
                isDeleting={isDeleting}
                readOnly={readOnly || isCreating || isUpdating}
              />
              {showRuns === pipeline.id && expandedId === pipeline.id && (
                <div style={{ marginLeft: "1.5rem", marginTop: "0.5rem" }}>
                  <div className="card">
                    <div className="card__header">
                      <h4 style={{ margin: 0 }}>Recent Runs</h4>
                    </div>
                    <PipelineRuns
                      pipelineId={pipeline.id}
                      refreshKey={runRefreshKey}
                    />
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
