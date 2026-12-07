import { Loader2, RefreshCw, Square } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  FLEET_SYNC_PAGE_SIZE,
  type FleetRepo,
  type FleetSyncAdmission,
  type FleetSyncStatus,
  useCancelFleetSync,
  useFleetSyncHistory,
  useFleetSyncRecovery,
  useFleetSyncSessions,
  useFleetSyncStats,
  useReconcileFleetSync,
  useStartFleetSync,
} from "../../hooks/useFleet";
import { useUiStore } from "../../stores/ui";
import { StatusPill, type Tone } from "../ui/StatusPill";

interface FleetSyncPanelProps {
  repos: FleetRepo[];
  totalRepos: number | undefined;
  loading: boolean;
  usingMockData: boolean;
  onSettled: () => void;
}

const statusTones: Record<FleetSyncStatus, Tone> = {
  pending: "muted",
  running: "info",
  success: "positive",
  failed: "danger",
  cancelled: "warning",
};

function formatTime(value: string): string {
  return new Date(value).toLocaleString();
}

function Pagination({
  offset,
  count,
  total,
  hasMore,
  loading,
  onChange,
  label,
}: {
  offset: number;
  count: number;
  total: number;
  hasMore: boolean;
  loading: boolean;
  onChange: (offset: number) => void;
  label: string;
}) {
  return (
    <nav
      aria-label={label}
      style={{
        display: "flex",
        gap: "12px",
        alignItems: "center",
        marginTop: "12px",
      }}
    >
      <button
        type="button"
        className="btn btn--sm btn--secondary"
        disabled={offset === 0 || loading}
        onClick={() => onChange(Math.max(0, offset - FLEET_SYNC_PAGE_SIZE))}
      >
        Previous
      </button>
      <span>
        {total ? `${offset + 1}–${offset + count} of ${total}` : "0 results"}
      </span>
      <button
        type="button"
        className="btn btn--sm btn--secondary"
        disabled={!hasMore || loading}
        onClick={() => onChange(offset + FLEET_SYNC_PAGE_SIZE)}
      >
        Next
      </button>
    </nav>
  );
}

function SyncRecoveryPanel({
  operationId,
  enabled,
  onClose,
}: {
  operationId: string;
  enabled: boolean;
  onClose: () => void;
}) {
  const inspection = useFleetSyncRecovery(operationId, enabled);
  const reconcile = useReconcileFleetSync(enabled);
  const [outcome, setOutcome] = useState<"" | "success" | "failed">("");
  const [notes, setNotes] = useState("");
  const [effectsReviewed, setEffectsReviewed] = useState(false);
  const [stopConfirmed, setStopConfirmed] = useState(false);
  const current = inspection.data;

  useEffect(() => {
    // New evidence requires a fresh acknowledgement. Keep the review notes.
    if (current?.expectedRevision) {
      setEffectsReviewed(false);
      setStopConfirmed(false);
    }
  }, [current?.expectedRevision]);

  const canResolve =
    enabled &&
    !inspection.isFetching &&
    !inspection.error &&
    !reconcile.isPending &&
    current &&
    (current.state === "eligible" || current.state === "review_required") &&
    outcome !== "" &&
    notes.trim().length >= 8 &&
    effectsReviewed &&
    (current.state !== "review_required" || stopConfirmed);

  return (
    <section
      className="card"
      aria-label="Sync recovery review"
      style={{ marginTop: "16px" }}
    >
      <div className="card__header">
        <h4>Resolve interrupted sync</h4>
        <button
          type="button"
          className="btn btn--sm btn--ghost"
          onClick={onClose}
          disabled={reconcile.isPending}
        >
          Close recovery review
        </button>
      </div>
      {inspection.isPending && (
        <p>Inspecting the operation’s recorded owner…</p>
      )}
      {inspection.error && (
        <p role="alert">
          Could not inspect recovery: {inspection.error.message}
        </p>
      )}
      {current && (
        <>
          <p>
            <strong>{current.repoFullName}</strong> · {current.operation} ·{" "}
            <code>{current.operationId}</code>
          </p>
          <p>
            Recorded checkout:{" "}
            {current.checkoutPath ? (
              <code>{current.checkoutPath}</code>
            ) : (
              "Unavailable for this older operation; identify the original checkout before resolving it."
            )}
          </p>
          <p aria-live="polite">{current.reason}</p>
          {current.resolution ? (
            <>
              <p>
                Recorded {current.resolution.outcome} by{" "}
                {current.resolution.reviewedBy} at{" "}
                {formatTime(current.resolution.reviewedAt)}.
              </p>
              <p>{current.resolution.notes}</p>
              <p>
                {current.resolution.verification === "operator_reviewed"
                  ? "An operator confirmed that untracked work had stopped. The gateway could not verify it."
                  : "The gateway verified that the recorded owner and process groups were absent."}
              </p>
            </>
          ) : (
            current.state !== "resolved" && (
              <>
                <p>
                  Inspect the checkout and Git changes before recording the
                  outcome. This releases the operation’s repository reservation.
                  It does not stop a process or rerun a command.
                </p>
                <fieldset
                  disabled={
                    current.state === "blocked" ||
                    inspection.isFetching ||
                    !!inspection.error ||
                    reconcile.isPending
                  }
                  style={{ display: "grid", gap: "12px" }}
                >
                  <legend>Reviewed outcome</legend>
                  <label>
                    Outcome
                    <select
                      aria-label="Recovery outcome"
                      value={outcome}
                      onChange={(event) =>
                        setOutcome(
                          event.target.value as "" | "success" | "failed",
                        )
                      }
                    >
                      <option value="">Choose an outcome</option>
                      <option value="success">Succeeded</option>
                      <option value="failed">Failed or incomplete</option>
                    </select>
                  </label>
                  <label>
                    Review notes
                    <textarea
                      aria-label="Recovery review notes"
                      rows={3}
                      maxLength={2000}
                      value={notes}
                      onChange={(event) => setNotes(event.target.value)}
                      placeholder="Describe the checkout, observed changes, and how stopped work was verified."
                    />
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      checked={effectsReviewed}
                      onChange={(event) =>
                        setEffectsReviewed(event.target.checked)
                      }
                    />{" "}
                    I reviewed this operation’s repository changes and outcome.
                  </label>
                  {current.state === "review_required" && (
                    <label>
                      <input
                        type="checkbox"
                        checked={stopConfirmed}
                        onChange={(event) =>
                          setStopConfirmed(event.target.checked)
                        }
                      />{" "}
                      I verified on the originating host that all RU, Git, and
                      child processes for this operation have stopped. The
                      gateway cannot verify their absence.
                    </label>
                  )}
                </fieldset>
                <button
                  type="button"
                  className="btn btn--primary btn--sm"
                  disabled={!canResolve}
                  onClick={() => {
                    if (!canResolve || !current || outcome === "") return;
                    void reconcile
                      .mutateAsync({
                        operationId,
                        expectedRevision: current.expectedRevision,
                        outcome,
                        notes: notes.trim(),
                        ...(current.state === "review_required" && {
                          acknowledgeUnverifiedStop: true as const,
                        }),
                      })
                      .catch(() => {});
                  }}
                >
                  {reconcile.isPending
                    ? "Recording outcome…"
                    : "Record reviewed outcome"}
                </button>
              </>
            )
          )}
        </>
      )}
      {reconcile.error && (
        <p role="alert">Recovery was not recorded: {reconcile.error.message}</p>
      )}
      <button
        type="button"
        className="btn btn--secondary btn--sm"
        disabled={inspection.isFetching || reconcile.isPending}
        onClick={() => {
          setEffectsReviewed(false);
          setStopConfirmed(false);
          void inspection.refetch();
        }}
      >
        Refresh recovery evidence
      </button>
    </section>
  );
}

export function FleetSyncPanel({
  repos,
  totalRepos,
  loading,
  usingMockData,
  onSettled,
}: FleetSyncPanelProps) {
  const mockMode = useUiStore((state) => state.mockMode);
  const live = !usingMockData && !mockMode;
  const [scope, setScope] = useState<"all" | "selected">("all");
  const [selectedRepos, setSelectedRepos] = useState<string[]>([]);
  const [parallelism, setParallelism] = useState(2);
  const [timeoutSeconds, setTimeoutSeconds] = useState(300);
  const [sessionOffset, setSessionOffset] = useState(0);
  const [operationOffset, setOperationOffset] = useState(0);
  const [selectedSession, setSelectedSession] = useState<string | null>(null);
  const [recoveryOperation, setRecoveryOperation] = useState<string | null>(
    null,
  );
  const [admission, setAdmission] = useState<FleetSyncAdmission | null>(null);
  const refreshedSession = useRef<string | null>(null);
  const sessions = useFleetSyncSessions({
    offset: sessionOffset,
    enabled: live,
  });
  const summary = useFleetSyncSessions({
    sessionId: selectedSession ?? "",
    enabled: live && !!selectedSession,
  });
  const current = summary.data?.items[0];
  const unfinished = !current || current.pending + current.running > 0;
  const operations = useFleetSyncHistory(
    selectedSession,
    operationOffset,
    live,
    unfinished,
  );
  const stats = useFleetSyncStats(live);
  const start = useStartFleetSync(live && !loading);
  const cancel = useCancelFleetSync(live);
  const selected = repos.filter((repo) => selectedRepos.includes(repo.id));
  const validOptions =
    Number.isInteger(parallelism) &&
    parallelism >= 1 &&
    parallelism <= 20 &&
    Number.isInteger(timeoutSeconds) &&
    timeoutSeconds >= 1 &&
    timeoutSeconds <= 3600;
  const canStart =
    live &&
    !loading &&
    !start.isPending &&
    validOptions &&
    (scope === "selected"
      ? selected.length > 0
      : (totalRepos ?? repos.length) > 0);

  useEffect(() => {
    const latest = sessions.data?.items[0]?.sessionId;
    if (!selectedSession && latest) setSelectedSession(latest);
  }, [sessions.data, selectedSession]);

  useEffect(() => {
    if (
      current &&
      current.pending + current.running === 0 &&
      refreshedSession.current !== current.sessionId
    ) {
      refreshedSession.current = current.sessionId;
      onSettled();
      void operations.refetch();
    }
  }, [current, onSettled, operations.refetch]);

  const selectSession = (id: string) => {
    setSelectedSession(id);
    setOperationOffset(0);
    setRecoveryOperation(null);
  };

  const startSession = async (dryRun: boolean) => {
    cancel.reset();
    try {
      const accepted = await start.mutateAsync({
        dryRun,
        parallelism,
        timeoutSeconds,
        ...(scope === "selected" && {
          filter: { repos: selected.map((repo) => repo.id) },
        }),
      });
      setAdmission(accepted);
      selectSession(accepted.sessionId);
      setSessionOffset(0);
      onSettled();
    } catch {
      // The mutation error remains visible. A request is never replayed automatically.
    }
  };

  const refresh = () => {
    void sessions.refetch();
    void stats.refetch();
    if (selectedSession) {
      void summary.refetch();
      void operations.refetch();
    }
  };

  return (
    <div style={{ display: "grid", gap: "20px" }}>
      <section className="card card--wide" aria-label="Start fleet sync">
        <div className="card__header">
          <h3>Synchronize repositories</h3>
        </div>
        <p>
          Preview resolves checkout locations and runs RU’s dry run. Sync clones
          or updates the chosen repositories.
        </p>
        {!live && (
          <p aria-live="polite">
            Showing sample fleet data. Connect to the live fleet to preview,
            sync, or cancel work.
          </p>
        )}
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: "16px",
            margin: "16px 0",
          }}
        >
          <label>
            Sync scope
            <select
              aria-label="Sync scope"
              className="data-table__page-size"
              value={scope}
              onChange={(event) =>
                setScope(event.target.value as "all" | "selected")
              }
            >
              <option value="all">
                Entire fleet ({totalRepos ?? repos.length})
              </option>
              <option value="selected">
                Selected repositories ({selected.length})
              </option>
            </select>
          </label>
          <label>
            Parallel repositories
            <input
              aria-label="Parallel repositories"
              type="number"
              min={1}
              max={20}
              className="data-table__search-input"
              style={{ width: "80px" }}
              value={parallelism}
              onChange={(event) => setParallelism(Number(event.target.value))}
            />
          </label>
          <label>
            Timeout per repository (seconds)
            <input
              aria-label="Timeout per repository (seconds)"
              type="number"
              min={1}
              max={3600}
              className="data-table__search-input"
              style={{ width: "100px" }}
              value={timeoutSeconds}
              onChange={(event) =>
                setTimeoutSeconds(Number(event.target.value))
              }
            />
          </label>
        </div>
        {scope === "selected" && (
          <fieldset
            style={{
              maxHeight: "240px",
              overflowY: "auto",
              marginBottom: "16px",
            }}
          >
            <legend>Choose repositories</legend>
            {loading ? (
              <p>Loading repositories…</p>
            ) : (
              repos.map((repo) => (
                <label
                  key={repo.id}
                  style={{ display: "flex", gap: "10px", padding: "8px" }}
                >
                  <input
                    type="checkbox"
                    aria-label={`Select ${repo.fullName}`}
                    checked={selectedRepos.includes(repo.id)}
                    onChange={(event) =>
                      setSelectedRepos((previous) =>
                        event.target.checked
                          ? [...previous, repo.id]
                          : previous.filter((id) => id !== repo.id),
                      )
                    }
                  />
                  <span>
                    {repo.fullName}
                    <small style={{ display: "block", color: "var(--muted)" }}>
                      {repo.localPath ||
                        "Checkout location will use RU configuration"}
                    </small>
                  </span>
                </label>
              ))
            )}
            {!loading && repos.length === 0 && (
              <p>No repositories are available.</p>
            )}
            {totalRepos !== undefined && repos.length < totalRepos && (
              <p>
                Showing {repos.length} of {totalRepos} repositories. Entire
                fleet includes all registered repositories.
              </p>
            )}
          </fieldset>
        )}
        {!validOptions && (
          <p role="alert">
            Use 1–20 parallel repositories and a timeout of 1–3600 seconds.
          </p>
        )}
        <div style={{ display: "flex", gap: "10px", flexWrap: "wrap" }}>
          <button
            type="button"
            className="btn btn--secondary"
            disabled={!canStart}
            onClick={() => {
              void startSession(true);
            }}
          >
            Preview {scope === "all" ? "fleet" : "selection"}
          </button>
          <button
            type="button"
            className="btn btn--primary"
            disabled={!canStart}
            onClick={() => {
              void startSession(false);
            }}
          >
            {start.isPending ? (
              <Loader2 size={14} className="spinner" />
            ) : (
              <RefreshCw size={14} />
            )}
            {start.isPending
              ? "Submitting…"
              : scope === "all"
                ? "Sync entire fleet"
                : "Sync selected"}
          </button>
        </div>
        {start.error && (
          <p role="alert">
            Sync request: {start.error.message}. Check recent sessions before
            retrying if the request outcome is uncertain.
          </p>
        )}
      </section>

      {live && (
        <>
          <section className="card card--wide" aria-label="Sync sessions">
            <div className="card__header">
              <h3>Recent sync sessions</h3>
              <button
                type="button"
                className="btn btn--sm btn--secondary"
                onClick={refresh}
              >
                <RefreshCw size={14} />
                Refresh sync status
              </button>
            </div>
            {stats.data && (
              <p>
                Recorded operations, including previews: {stats.data.total}{" "}
                total · {stats.data.success} successful · {stats.data.failed}{" "}
                failed
              </p>
            )}
            {stats.error && (
              <p role="alert">Operation statistics: {stats.error.message}</p>
            )}
            {sessions.error && (
              <p role="alert">Session history: {sessions.error.message}</p>
            )}
            {sessions.isPending && (
              <p aria-live="polite">Loading sync sessions…</p>
            )}
            {sessions.data?.items.length === 0 && (
              <p>
                No sync sessions on this page. Run a preview or sync to create a
                session.
              </p>
            )}
            {!!sessions.data?.items.length && (
              <div style={{ overflowX: "auto" }}>
                <table className="data-table__table" style={{ width: "100%" }}>
                  <thead>
                    <tr>
                      <th>Session</th>
                      <th>Status</th>
                      <th>Repositories</th>
                      <th>Started</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sessions.data.items.map((session) => (
                      <tr key={session.sessionId}>
                        <td>
                          <button
                            type="button"
                            className="btn btn--sm btn--ghost"
                            aria-pressed={selectedSession === session.sessionId}
                            onClick={() => selectSession(session.sessionId)}
                          >
                            {session.preview ? "Preview" : "Sync"}{" "}
                            {session.sessionId}
                          </button>
                        </td>
                        <td>
                          <StatusPill tone={statusTones[session.status]}>
                            {session.status}
                          </StatusPill>
                        </td>
                        <td>
                          {session.completed +
                            session.failed +
                            session.cancelled}
                          /{session.total} settled
                        </td>
                        <td>
                          <time dateTime={session.createdAt}>
                            {formatTime(session.createdAt)}
                          </time>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {sessions.data && (
              <Pagination
                label="Sync session pages"
                offset={sessionOffset}
                count={sessions.data.items.length}
                total={sessions.data.total}
                hasMore={sessions.data.hasMore}
                loading={sessions.isFetching}
                onChange={setSessionOffset}
              />
            )}
          </section>

          {selectedSession && (
            <section className="card card--wide" aria-label="Selected sync">
              <div className="card__header">
                <h3>
                  {current?.preview ? "Preview" : "Sync"} session{" "}
                  {selectedSession}
                </h3>
                {current && unfinished && (
                  <button
                    type="button"
                    className="btn btn--sm btn--secondary"
                    disabled={cancel.isPending || !current.localOwner}
                    onClick={() => {
                      void cancel.mutateAsync(selectedSession).catch(() => {});
                    }}
                  >
                    <Square size={14} />
                    {cancel.isPending ? "Cancelling…" : "Cancel session"}
                  </button>
                )}
              </div>
              {summary.error && (
                <p role="alert">
                  Session status: {summary.error.message}. The displayed status
                  may be out of date.
                </p>
              )}
              {summary.isPending && (
                <p aria-live="polite">Loading session status…</p>
              )}
              {summary.data?.items.length === 0 && (
                <p aria-live="polite">
                  Session details are not available yet. Refresh to check this
                  accepted session.
                </p>
              )}
              {current && (
                <>
                  <StatusPill tone={statusTones[current.status]}>
                    {current.preview && current.status === "success"
                      ? "Preview complete"
                      : current.status}
                  </StatusPill>
                  <p>
                    {current.completed} successful · {current.failed} failed ·{" "}
                    {current.cancelled} cancelled · {current.running} running ·{" "}
                    {current.pending} queued · {current.total} total
                  </p>
                  <progress
                    aria-label="Session progress"
                    value={
                      current.completed + current.failed + current.cancelled
                    }
                    max={current.total}
                    style={{ width: "100%" }}
                  />
                  {current.preview && (
                    <p>
                      Preview operations do not mark repositories as cloned or
                      update checkout metadata.
                    </p>
                  )}
                  {unfinished && !current.localOwner && (
                    <p aria-live="polite">
                      This session has no process owner on this gateway. It may
                      still be running on another gateway. Cancellation requires
                      the gateway that owns the process; unresolved work can
                      block new syncs until its outcome is recorded. Use the
                      repository’s recovery review below to inspect its
                      ownership evidence and record an outcome.
                    </p>
                  )}
                </>
              )}
              {cancel.error && cancel.variables === selectedSession && (
                <p role="alert">Cancellation failed: {cancel.error.message}</p>
              )}
              {admission?.sessionId === selectedSession && (
                <details open={current?.preview}>
                  <summary>Resolved checkout locations</summary>
                  <ul>
                    {admission.targets.map((target) => (
                      <li key={target.repoId}>
                        {target.fullName}: <code>{target.path}</code>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              {operations.error && (
                <p role="alert">
                  Repository results: {operations.error.message}
                </p>
              )}
              {operations.isPending && (
                <p aria-live="polite">Loading repository results…</p>
              )}
              {!!operations.data?.items.length && (
                <div style={{ overflowX: "auto", marginTop: "16px" }}>
                  <table
                    className="data-table__table"
                    style={{ width: "100%" }}
                  >
                    <thead>
                      <tr>
                        <th>Repository</th>
                        <th>Operation</th>
                        <th>Status</th>
                        <th>Result</th>
                      </tr>
                    </thead>
                    <tbody>
                      {operations.data.items.map((operation) => (
                        <tr key={operation.id}>
                          <td>{operation.repoFullName}</td>
                          <td>{operation.operation}</td>
                          <td>
                            <StatusPill tone={statusTones[operation.status]}>
                              {operation.status}
                            </StatusPill>
                          </td>
                          <td>
                            {operation.error ? (
                              <span>
                                {operation.errorCode && (
                                  <strong>{operation.errorCode}: </strong>
                                )}
                                {operation.error}
                              </span>
                            ) : operation.toCommit ? (
                              <code>{operation.toCommit.slice(0, 12)}</code>
                            ) : operation.operation === "preview" &&
                              operation.status === "success" ? (
                              "Dry run completed"
                            ) : (
                              "—"
                            )}
                            {operation.durationMs !== null && (
                              <small style={{ display: "block" }}>
                                {(operation.durationMs / 1000).toFixed(1)}s
                              </small>
                            )}
                            {!current?.localOwner && (
                              <button
                                type="button"
                                className="btn btn--sm btn--ghost"
                                aria-label={`Review ${operation.repoFullName} recovery`}
                                onClick={() =>
                                  setRecoveryOperation(operation.id)
                                }
                              >
                                Review recovery
                              </button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {recoveryOperation && (
                <SyncRecoveryPanel
                  key={recoveryOperation}
                  operationId={recoveryOperation}
                  enabled={live}
                  onClose={() => setRecoveryOperation(null)}
                />
              )}
              {operations.data && (
                <Pagination
                  label="Repository result pages"
                  offset={operationOffset}
                  count={operations.data.items.length}
                  total={operations.data.total}
                  hasMore={operations.data.hasMore}
                  loading={operations.isFetching}
                  onChange={setOperationOffset}
                />
              )}
            </section>
          )}
        </>
      )}
    </div>
  );
}
