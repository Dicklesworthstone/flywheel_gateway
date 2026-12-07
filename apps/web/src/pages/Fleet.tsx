/**
 * Fleet Dashboard Page.
 *
 * Provides a comprehensive interface for RU (Repo Updater) fleet management:
 * - Fleet overview statistics
 * - Repository list with status indicators
 * - Active sweep session monitoring
 * - Plan approval workflow
 * - Repository management (add/remove)
 */

import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  GitBranch,
  GitCommit,
  GitPullRequest,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { FleetSyncPanel } from "../components/fleet/FleetSyncPanel";
import { StatusPill } from "../components/ui/StatusPill";
import {
  type FleetRepo,
  type RepoStatus,
  type SweepSession,
  useAddRepo,
  useApprovePlan,
  useApproveSweep,
  useCancelSweep,
  useFleetGroups,
  useFleetRepos,
  useFleetStats,
  useReconcileSweep,
  useRecoverAbandonedSweep,
  useRejectPlan,
  useRemoveRepo,
  useReposNeedingSync,
  useStartSweep,
  useSweepPlans,
  useSweepRecovery,
  useSweepSessions,
} from "../hooks/useFleet";

// ============================================================================
// Tab Types
// ============================================================================

type TabId = "repos" | "sync" | "sweeps" | "add";

interface Tab {
  id: TabId;
  label: string;
  badge?: number;
}

// ============================================================================
// Helper Functions
// ============================================================================

function formatRelativeTime(dateString: string | undefined): string {
  if (!dateString) return "never";
  const date = new Date(dateString);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMs / 3600000);
  const diffDays = Math.floor(diffMs / 86400000);

  if (diffMins < 1) return "just now";
  if (diffMins < 60) return `${diffMins}m ago`;
  if (diffHours < 24) return `${diffHours}h ago`;
  return `${diffDays}d ago`;
}

function getStatusTone(
  status: RepoStatus,
): "positive" | "warning" | "danger" | "muted" {
  switch (status) {
    case "healthy":
      return "positive";
    case "dirty":
    case "ahead":
      return "warning";
    case "behind":
    case "diverged":
      return "danger";
    default:
      return "muted";
  }
}

function getSweepStatusTone(
  status: string,
): "positive" | "warning" | "danger" | "muted" {
  switch (status) {
    case "completed":
      return "positive";
    case "running":
    case "paused":
      return "warning";
    case "failed":
    case "cancelled":
    case "interrupted":
      return "danger";
    default:
      return "muted";
  }
}

function getRiskLevelTone(
  risk: string,
): "positive" | "warning" | "danger" | "muted" {
  switch (risk) {
    case "low":
      return "positive";
    case "medium":
      return "warning";
    case "high":
    case "critical":
      return "danger";
    default:
      return "muted";
  }
}

// ============================================================================
// Quick Stat Card Component
// ============================================================================

interface QuickStatCardProps {
  title: string;
  value: string | number;
  icon: React.ReactNode;
  variant?: "default" | "warning" | "danger" | "positive";
}

function QuickStatCard({
  title,
  value,
  icon,
  variant = "default",
}: QuickStatCardProps) {
  return (
    <div
      className={`card card--compact ${variant !== "default" ? `card--${variant}` : ""}`}
    >
      <div className="card__header">
        <div className="eyebrow">{title}</div>
        <span className="card__icon">{icon}</span>
      </div>
      <div className="metric">{value}</div>
    </div>
  );
}

// ============================================================================
// Repository List Tab
// ============================================================================

interface RepoListProps {
  repos: FleetRepo[];
  groups: string[];
  onRemove: (id: string) => void;
  isRemoving: boolean;
}

function RepoList({ repos, groups, onRemove, isRemoving }: RepoListProps) {
  const [filterGroup, setFilterGroup] = useState<string | null>(null);
  const [filterStatus, setFilterStatus] = useState<RepoStatus | null>(null);
  const [expandedRepo, setExpandedRepo] = useState<string | null>(null);

  const filteredRepos = repos.filter((r) => {
    if (filterGroup && r.ruGroup !== filterGroup) return false;
    if (filterStatus && r.status !== filterStatus) return false;
    return true;
  });

  return (
    <div className="card card--wide">
      <div className="card__header">
        <h3>Repositories</h3>
        <span className="muted">{repos.length} total</span>
      </div>

      {/* Filters */}
      <div
        style={{
          display: "flex",
          gap: "12px",
          marginBottom: "16px",
          flexWrap: "wrap",
        }}
      >
        <div>
          <select
            className="data-table__page-size"
            value={filterGroup ?? ""}
            onChange={(e) => setFilterGroup(e.target.value || null)}
          >
            <option value="">All Groups</option>
            {groups.map((g) => (
              <option key={g} value={g}>
                {g}
              </option>
            ))}
          </select>
        </div>
        <div style={{ display: "flex", gap: "6px" }}>
          {(["healthy", "dirty", "behind", "ahead"] as RepoStatus[]).map(
            (status) => (
              <button
                type="button"
                key={status}
                className={`btn btn--sm ${filterStatus === status ? "btn--primary" : "btn--secondary"}`}
                onClick={() =>
                  setFilterStatus(filterStatus === status ? null : status)
                }
              >
                {status}
              </button>
            ),
          )}
        </div>
      </div>

      {/* Repository List */}
      <div className="table">
        {filteredRepos.map((repo) => (
          <div key={repo.id}>
            {/* biome-ignore lint/a11y/useSemanticElements: table row has complex layout */}
            <div
              className="table__row"
              style={{ cursor: "pointer", padding: "12px 0" }}
              onClick={() =>
                setExpandedRepo(expandedRepo === repo.id ? null : repo.id)
              }
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  setExpandedRepo(expandedRepo === repo.id ? null : repo.id);
                }
              }}
              role="button"
              tabIndex={0}
            >
              <div
                style={{ display: "flex", alignItems: "center", gap: "12px" }}
              >
                {expandedRepo === repo.id ? (
                  <ChevronDown size={16} />
                ) : (
                  <ChevronRight size={16} />
                )}
                <GitBranch size={18} />
                <div>
                  <div style={{ fontWeight: 500 }}>{repo.fullName}</div>
                  <div className="muted" style={{ fontSize: "0.85rem" }}>
                    {repo.description || "No description"}
                  </div>
                </div>
              </div>
              <div
                style={{ display: "flex", alignItems: "center", gap: "8px" }}
              >
                <StatusPill tone={getStatusTone(repo.status)}>
                  {repo.status}
                </StatusPill>
                {repo.ruGroup && (
                  <StatusPill tone="muted">{repo.ruGroup}</StatusPill>
                )}
              </div>
              <div className="muted">{repo.currentBranch || "-"}</div>
              <div className="muted">{formatRelativeTime(repo.lastSyncAt)}</div>
            </div>

            {/* Expanded Details */}
            {expandedRepo === repo.id && (
              <div
                style={{
                  padding: "16px",
                  marginBottom: "12px",
                  background: "var(--surface-muted)",
                  borderRadius: "8px",
                }}
              >
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(3, 1fr)",
                    gap: "16px",
                  }}
                >
                  <div>
                    <div className="eyebrow">Last Commit</div>
                    <div className="mono">{repo.lastCommit || "-"}</div>
                    <div className="muted">
                      {formatRelativeTime(repo.lastCommitDate)}
                    </div>
                  </div>
                  <div>
                    <div className="eyebrow">Sync Status</div>
                    <div
                      style={{
                        display: "flex",
                        gap: "8px",
                        alignItems: "center",
                      }}
                    >
                      {repo.aheadBy > 0 && (
                        <span style={{ color: "var(--warning)" }}>
                          +{repo.aheadBy} ahead
                        </span>
                      )}
                      {repo.behindBy > 0 && (
                        <span style={{ color: "var(--danger)" }}>
                          -{repo.behindBy} behind
                        </span>
                      )}
                      {repo.aheadBy === 0 && repo.behindBy === 0 && (
                        <span>In sync</span>
                      )}
                    </div>
                  </div>
                  <div>
                    <div className="eyebrow">Flags</div>
                    <div style={{ display: "flex", gap: "8px" }}>
                      {repo.hasUncommittedChanges && (
                        <StatusPill tone="warning">Uncommitted</StatusPill>
                      )}
                      {repo.hasUnpushedCommits && (
                        <StatusPill tone="warning">Unpushed</StatusPill>
                      )}
                      {repo.isArchived && (
                        <StatusPill tone="muted">Archived</StatusPill>
                      )}
                      {repo.isPrivate && (
                        <StatusPill tone="muted">Private</StatusPill>
                      )}
                    </div>
                  </div>
                </div>
                <div
                  style={{
                    marginTop: "16px",
                    display: "flex",
                    justifyContent: "flex-end",
                    gap: "8px",
                  }}
                >
                  <a
                    href={repo.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn btn--secondary btn--sm"
                  >
                    View on GitHub
                  </a>
                  <button
                    type="button"
                    className="btn btn--danger btn--sm"
                    onClick={(e) => {
                      e.stopPropagation();
                      onRemove(repo.id);
                    }}
                    disabled={isRemoving}
                  >
                    <Trash2 size={14} />
                    Remove
                  </button>
                </div>
              </div>
            )}
          </div>
        ))}

        {filteredRepos.length === 0 && (
          <div
            style={{
              padding: "48px",
              textAlign: "center",
              color: "var(--ink-muted)",
            }}
          >
            No repositories found
          </div>
        )}
      </div>
    </div>
  );
}

// ============================================================================
// Sweeps Tab
// ============================================================================

function SweepRecoveryPanel({
  sessionId,
  onRecovered,
  onRecorded,
}: {
  sessionId: string;
  onRecovered: () => void;
  onRecorded: () => void;
}) {
  const inspection = useSweepRecovery(sessionId, true);
  const recover = useRecoverAbandonedSweep();
  const reconcile = useReconcileSweep();
  const [notes, setNotes] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const evidence = inspection.data;
  useEffect(() => {
    if (evidence?.expectedRevision) setConfirmed(false);
  }, [evidence?.expectedRevision]);
  const canRecord =
    evidence?.state === "review_required" &&
    !inspection.isFetching &&
    !inspection.error &&
    !recover.isPending &&
    !reconcile.isPending &&
    notes.trim().length >= 8 &&
    confirmed;

  return (
    <section aria-label="Interrupted sweep review">
      <h4>Recover and review sweep</h4>
      {inspection.isPending && <p>Loading sweep recovery evidence…</p>}
      {inspection.error && (
        <p role="alert">Recovery evidence: {inspection.error.message}</p>
      )}
      {evidence && (
        <>
          <p>{evidence.reason}</p>
          {evidence.execution?.processes === "alive" && (
            <p>
              Recorded sweep processes are still running. Their checkout
              reservations remain held until the processes stop and their
              changes are reviewed.
            </p>
          )}
          <ul aria-label="Interrupted sweep checkouts">
            {evidence.repositoryPaths.map((path) => (
              <li key={path}>
                <code>{path}</code>
              </li>
            ))}
          </ul>
          {evidence.state === "recoverable" && (
            <div>
              <p>
                The original gateway owner is no longer running. Recovering this
                sweep marks it interrupted and keeps its checkouts reserved for
                review. No work will be restarted.
              </p>
              <button
                type="button"
                className="btn btn--primary btn--sm"
                disabled={
                  inspection.isFetching ||
                  !!inspection.error ||
                  recover.isPending ||
                  reconcile.isPending
                }
                onClick={() => {
                  if (
                    inspection.isFetching ||
                    inspection.error ||
                    recover.isPending ||
                    reconcile.isPending
                  )
                    return;
                  setConfirmed(false);
                  void recover
                    .mutateAsync({
                      sessionId,
                      expectedRevision: evidence.expectedRevision,
                    })
                    .then(onRecovered)
                    .catch(() => {});
                }}
              >
                {recover.isPending
                  ? "Recovering sweep…"
                  : "Recover interrupted sweep"}
              </button>
            </div>
          )}
          <p>
            Inspect RU’s tmux agents and the listed checkouts on the originating
            host. Recording this review marks the interrupted sweep failed and
            releases its repository reservations. It does not stop external
            processes, undo changes, or execute its plans.
          </p>
          <fieldset
            disabled={
              evidence.state !== "review_required" ||
              recover.isPending ||
              reconcile.isPending ||
              inspection.isFetching ||
              !!inspection.error
            }
          >
            <legend>Stopped work and repository review</legend>
            <label>
              Sweep review notes
              <textarea
                aria-label="Sweep review notes"
                rows={3}
                maxLength={2000}
                value={notes}
                onChange={(event) => setNotes(event.target.value)}
              />
            </label>
            <label>
              <input
                type="checkbox"
                checked={confirmed}
                onChange={(event) => setConfirmed(event.target.checked)}
              />{" "}
              I confirmed that this sweep’s RU, tmux agents, and child processes
              have stopped, and reviewed their repository changes.
            </label>
          </fieldset>
          <button
            type="button"
            className="btn btn--primary btn--sm"
            disabled={!canRecord}
            onClick={() => {
              if (!canRecord || !evidence) return;
              void reconcile
                .mutateAsync({
                  sessionId,
                  expectedRevision: evidence.expectedRevision,
                  notes: notes.trim(),
                  acknowledgeStopped: true,
                })
                .then(onRecorded)
                .catch(() => {});
            }}
          >
            {reconcile.isPending ? "Recording review…" : "Record sweep review"}
          </button>
        </>
      )}
      {recover.error && (
        <p role="alert">
          Sweep recovery was not recorded: {recover.error.message}
        </p>
      )}
      {reconcile.error && (
        <p role="alert">
          Sweep review was not recorded: {reconcile.error.message}
        </p>
      )}
      <button
        type="button"
        className="btn btn--secondary btn--sm"
        disabled={
          inspection.isFetching || recover.isPending || reconcile.isPending
        }
        onClick={() => {
          setConfirmed(false);
          void inspection.refetch();
        }}
      >
        Refresh sweep recovery evidence
      </button>
    </section>
  );
}

interface SweepsTabProps {
  sessions: SweepSession[];
  onStartSweep: () => void;
  onApproveSweep: (id: string) => void;
  onCancelSweep: (id: string) => void;
  isStarting: boolean;
  isApproving: boolean;
  isCancelling: boolean;
  error: Error | null;
  onRefresh: () => void;
}

function SweepsTab({
  sessions,
  onStartSweep,
  onApproveSweep,
  onCancelSweep,
  isStarting,
  isApproving,
  isCancelling,
  error,
  onRefresh,
}: SweepsTabProps) {
  const [expandedSession, setExpandedSession] = useState<string | null>(null);
  const [recoveryNotice, setRecoveryNotice] = useState<string | null>(null);

  const activeSession = sessions.find(
    (s) =>
      s.status === "running" ||
      s.status === "paused" ||
      s.status === "interrupted",
  );

  return (
    <div className="card card--wide">
      <div className="card__header">
        <h3>Sweep Sessions</h3>
        <button
          type="button"
          className="btn btn--primary btn--sm"
          onClick={onStartSweep}
          disabled={isStarting || !!activeSession}
        >
          {isStarting ? (
            <Loader2 size={14} className="spinner" />
          ) : (
            <Play size={14} />
          )}
          Start Sweep
        </button>
      </div>

      {error && <p role="alert">Sweep operation failed: {error.message}</p>}
      {recoveryNotice && <p aria-live="polite">{recoveryNotice}</p>}

      {activeSession && (
        <div
          className="card"
          style={{
            marginBottom: "16px",
            background: "rgba(193, 136, 45, 0.1)",
            border: "1px solid var(--warning)",
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              marginBottom: "12px",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
              <RefreshCw
                size={20}
                style={{
                  color: "var(--warning)",
                  animation: "spin 2s linear infinite",
                }}
              />
              <h4>Active Sweep: {activeSession.id}</h4>
              <StatusPill tone="warning">{activeSession.status}</StatusPill>
            </div>
            <button
              type="button"
              className="btn btn--danger btn--sm"
              onClick={() => onCancelSweep(activeSession.id)}
              disabled={
                isCancelling || activeSession.cancellationAvailable !== true
              }
            >
              <X size={14} />
              Cancel
            </button>
          </div>

          {activeSession.interruptionReason && (
            <p aria-live="polite">{activeSession.interruptionReason}</p>
          )}
          {activeSession.status === "running" && !activeSession.localOwner && (
            <p aria-live="polite">
              This gateway does not own the running sweep. Use the gateway that
              started it to cancel. If that gateway has stopped, the recovery
              evidence below determines whether this sweep can be recovered.
            </p>
          )}

          {(activeSession.status === "interrupted" ||
            (activeSession.status === "running" &&
              !activeSession.localOwner)) && (
            <SweepRecoveryPanel
              key={activeSession.id}
              sessionId={activeSession.id}
              onRecovered={() => {
                setRecoveryNotice(
                  "Sweep marked interrupted. Repository reservations remain held until the stopped work and checkout changes are reviewed.",
                );
                onRefresh();
              }}
              onRecorded={() => {
                setRecoveryNotice(
                  "Sweep review recorded. Repository reservations were released; no work was replayed.",
                );
                onRefresh();
              }}
            />
          )}

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(4, 1fr)",
              gap: "16px",
            }}
          >
            <div>
              <div className="eyebrow">Phase</div>
              <div style={{ fontSize: "1.25rem", fontWeight: 600 }}>
                {activeSession.currentPhase}/3
              </div>
            </div>
            <div>
              <div className="eyebrow">Repos</div>
              <div>
                {activeSession.reposAnalyzed}/{activeSession.repoCount} analyzed
              </div>
            </div>
            <div>
              <div className="eyebrow">Plans</div>
              <div>{activeSession.reposPlanned} generated</div>
            </div>
            <div>
              <div className="eyebrow">Executed</div>
              <div>
                {activeSession.reposExecuted} done, {activeSession.reposFailed}{" "}
                failed
              </div>
            </div>
          </div>

          {activeSession.status !== "interrupted" &&
            activeSession.slbApprovalRequired &&
            !activeSession.slbApprovedBy && (
              <div
                style={{
                  marginTop: "16px",
                  padding: "12px",
                  background: "var(--surface)",
                  borderRadius: "8px",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "8px",
                    }}
                  >
                    <Clock size={16} />
                    <span>Waiting for approval to proceed</span>
                  </div>
                  <button
                    type="button"
                    className="btn btn--primary btn--sm"
                    onClick={() => onApproveSweep(activeSession.id)}
                    disabled={isApproving}
                  >
                    <Check size={14} />
                    Approve Session
                  </button>
                </div>
              </div>
            )}
        </div>
      )}

      <div className="table">
        <div className="table__row table__row--header">
          <span>Session</span>
          <span>Status</span>
          <span>Progress</span>
          <span>Duration</span>
        </div>
        {sessions.map((session) => (
          <div key={session.id}>
            {/* biome-ignore lint/a11y/useSemanticElements: table row has complex layout */}
            <div
              className="table__row"
              style={{ cursor: "pointer" }}
              onClick={() =>
                setExpandedSession(
                  expandedSession === session.id ? null : session.id,
                )
              }
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  setExpandedSession(
                    expandedSession === session.id ? null : session.id,
                  );
                }
              }}
              role="button"
              tabIndex={0}
            >
              <span
                style={{ display: "flex", alignItems: "center", gap: "8px" }}
              >
                {expandedSession === session.id ? (
                  <ChevronDown size={14} />
                ) : (
                  <ChevronRight size={14} />
                )}
                <span className="mono">{session.id}</span>
              </span>
              <span>
                <StatusPill tone={getSweepStatusTone(session.status)}>
                  {session.status}
                </StatusPill>
              </span>
              <span>
                {session.reposExecuted}/{session.repoCount} repos
              </span>
              <span>
                {session.totalDurationMs
                  ? `${Math.round(session.totalDurationMs / 60000)}m`
                  : "-"}
              </span>
            </div>

            {/* Expanded Session Details */}
            {expandedSession === session.id && (
              <div
                style={{
                  padding: "16px",
                  marginBottom: "12px",
                  background: "var(--surface-muted)",
                  borderRadius: "8px",
                }}
              >
                {session.interruptionReason && (
                  <p aria-live="polite">{session.interruptionReason}</p>
                )}
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(4, 1fr)",
                    gap: "16px",
                  }}
                >
                  <div>
                    <div className="eyebrow">Phase</div>
                    <div>{session.currentPhase}/3</div>
                  </div>
                  <div>
                    <div className="eyebrow">Parallelism</div>
                    <div>{session.parallelism} workers</div>
                  </div>
                  <div>
                    <div className="eyebrow">Triggered By</div>
                    <div>{session.triggeredBy}</div>
                  </div>
                  <div>
                    <div className="eyebrow">Started</div>
                    <div>{formatRelativeTime(session.startedAt)}</div>
                  </div>
                </div>
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(5, 1fr)",
                    gap: "16px",
                    marginTop: "12px",
                  }}
                >
                  <div>
                    <div className="eyebrow">Analyzed</div>
                    <div>{session.reposAnalyzed}</div>
                  </div>
                  <div>
                    <div className="eyebrow">Planned</div>
                    <div>{session.reposPlanned}</div>
                  </div>
                  <div>
                    <div className="eyebrow">Executed</div>
                    <div>{session.reposExecuted}</div>
                  </div>
                  <div>
                    <div className="eyebrow">Failed</div>
                    <div
                      style={{
                        color:
                          session.reposFailed > 0 ? "var(--danger)" : "inherit",
                      }}
                    >
                      {session.reposFailed}
                    </div>
                  </div>
                  <div>
                    <div className="eyebrow">Skipped</div>
                    <div>{session.reposSkipped}</div>
                  </div>
                </div>
                {session.slbApprovedBy && (
                  <div
                    style={{
                      marginTop: "12px",
                      padding: "8px",
                      background: "var(--surface)",
                      borderRadius: "4px",
                    }}
                  >
                    <span className="muted">
                      Approved by {session.slbApprovedBy}
                    </span>
                  </div>
                )}
              </div>
            )}
          </div>
        ))}

        {sessions.length === 0 && (
          <div
            style={{
              padding: "48px",
              textAlign: "center",
              color: "var(--ink-muted)",
            }}
          >
            No sweep sessions yet. Start one to begin fleet maintenance.
          </div>
        )}
      </div>
    </div>
  );
}

// ============================================================================
// Plan Approval Component
// ============================================================================

interface PlanApprovalProps {
  sessionId: string;
}

function PlanApproval({ sessionId }: PlanApprovalProps) {
  const { data: plans, refetch } = useSweepPlans(sessionId);
  const { approve, isLoading: isApproving } = useApprovePlan();
  const { reject, isLoading: isRejecting } = useRejectPlan();
  const [rejectReasons, setRejectReasons] = useState<Record<string, string>>(
    {},
  );

  const pendingPlans =
    plans?.filter((p) => p.approvalStatus === "pending") ?? [];

  const handleApprove = async (planId: string) => {
    await approve(planId, "api-user");
    refetch();
  };

  const handleReject = async (planId: string) => {
    const reason = rejectReasons[planId];
    if (!reason) return;
    await reject(planId, "api-user", reason);
    setRejectReasons((prev) => {
      const next = { ...prev };
      delete next[planId];
      return next;
    });
    refetch();
  };

  const updateRejectReason = (planId: string, reason: string) => {
    setRejectReasons((prev) => ({ ...prev, [planId]: reason }));
  };

  if (pendingPlans.length === 0) {
    return (
      <div className="card" style={{ marginTop: "16px" }}>
        <div style={{ padding: "24px", textAlign: "center" }}>
          <Check
            size={32}
            style={{ color: "var(--positive)", marginBottom: "12px" }}
          />
          <p>All plans have been reviewed.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="card" style={{ marginTop: "16px" }}>
      <div className="card__header">
        <h4>Pending Plan Approvals</h4>
        <StatusPill tone="warning">{pendingPlans.length} pending</StatusPill>
      </div>

      {pendingPlans.map((plan) => (
        <div
          key={plan.id}
          className="card"
          style={{ marginBottom: "12px", background: "var(--surface-muted)" }}
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              marginBottom: "12px",
            }}
          >
            <div>
              <div style={{ fontWeight: 500 }}>{plan.repoFullName}</div>
              <div className="muted">{plan.actionCount} actions planned</div>
            </div>
            <StatusPill tone={getRiskLevelTone(plan.riskLevel)}>
              {plan.riskLevel} risk
            </StatusPill>
          </div>

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(5, 1fr)",
              gap: "8px",
              marginBottom: "12px",
            }}
          >
            <div className="eyebrow">
              <GitCommit size={14} /> Commits: {plan.commitActions}
            </div>
            <div className="eyebrow">
              <GitBranch size={14} /> Branches: {plan.branchActions}
            </div>
            <div className="eyebrow">
              <GitPullRequest size={14} /> PRs: {plan.prActions}
            </div>
            <div className="eyebrow">Releases: {plan.releaseActions}</div>
            <div className="eyebrow">Other: {plan.otherActions}</div>
          </div>

          <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
            <input
              type="text"
              className="data-table__search-input"
              placeholder="Rejection reason (required for reject)"
              value={rejectReasons[plan.id] ?? ""}
              onChange={(e) => updateRejectReason(plan.id, e.target.value)}
              style={{ flex: 1 }}
            />
            <button
              type="button"
              className="btn btn--danger btn--sm"
              onClick={() => handleReject(plan.id)}
              disabled={isRejecting || !rejectReasons[plan.id]}
            >
              <X size={14} />
              Reject
            </button>
            <button
              type="button"
              className="btn btn--primary btn--sm"
              onClick={() => handleApprove(plan.id)}
              disabled={isApproving}
            >
              <Check size={14} />
              Approve
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}

// ============================================================================
// Add Repository Tab
// ============================================================================

interface AddRepoTabProps {
  onAdd: (repo: {
    owner: string;
    name: string;
    url: string;
    group?: string;
    localPath?: string;
  }) => Promise<void>;
  isAdding: boolean;
  groups: string[];
  error: Error | null;
}

function AddRepoTab({ onAdd, isAdding, groups, error }: AddRepoTabProps) {
  const [owner, setOwner] = useState("");
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [group, setGroup] = useState("");
  const [localPath, setLocalPath] = useState("");

  const handleSubmit = async () => {
    if (!owner || !name || !url) return;
    try {
      await onAdd({
        owner,
        name,
        url,
        ...(group && { group }),
        ...(localPath.trim() && { localPath: localPath.trim() }),
      });
      setOwner("");
      setName("");
      setUrl("");
      setGroup("");
      setLocalPath("");
    } catch {
      // Keep the submitted values available to correct or retry the visible error.
    }
  };

  // Auto-generate URL from owner/name
  const handleOwnerNameChange = (newOwner: string, newName: string) => {
    if (newOwner && newName && !url) {
      setUrl(`https://github.com/${newOwner}/${newName}`);
    }
  };

  return (
    <div className="card card--wide">
      <div className="card__header">
        <h3>Add Repository to Fleet</h3>
      </div>

      <div style={{ display: "grid", gap: "16px", maxWidth: "500px" }}>
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "1fr 1fr",
            gap: "12px",
          }}
        >
          <div>
            <label htmlFor="fleet-repo-owner" className="eyebrow">
              Owner
            </label>
            <input
              id="fleet-repo-owner"
              type="text"
              className="data-table__search-input"
              style={{ width: "100%", marginTop: "4px" }}
              placeholder="organization"
              value={owner}
              onChange={(e) => {
                setOwner(e.target.value);
                handleOwnerNameChange(e.target.value, name);
              }}
            />
          </div>
          <div>
            <label htmlFor="fleet-repo-name" className="eyebrow">
              Name
            </label>
            <input
              id="fleet-repo-name"
              type="text"
              className="data-table__search-input"
              style={{ width: "100%", marginTop: "4px" }}
              placeholder="repository"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                handleOwnerNameChange(owner, e.target.value);
              }}
            />
          </div>
        </div>

        <div>
          <label htmlFor="fleet-repo-url" className="eyebrow">
            URL
          </label>
          <input
            id="fleet-repo-url"
            type="text"
            className="data-table__search-input"
            style={{ width: "100%", marginTop: "4px" }}
            placeholder="https://github.com/owner/repo"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
          />
        </div>

        <div>
          <label htmlFor="fleet-repo-group" className="eyebrow">
            Group (optional)
          </label>
          <select
            id="fleet-repo-group"
            className="data-table__page-size"
            style={{ width: "100%", marginTop: "4px", padding: "10px" }}
            value={group}
            onChange={(e) => setGroup(e.target.value)}
          >
            <option value="">No group</option>
            {groups.map((g) => (
              <option key={g} value={g}>
                {g}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label htmlFor="fleet-repo-path" className="eyebrow">
            Checkout path (optional)
          </label>
          <input
            id="fleet-repo-path"
            type="text"
            className="data-table__search-input"
            style={{ width: "100%", marginTop: "4px" }}
            placeholder="/data/projects/repository"
            value={localPath}
            onChange={(event) => setLocalPath(event.target.value)}
          />
          <p className="muted">
            Leave empty to use RU’s configured projects directory and layout.
            Preview a sync to see the resolved location.
          </p>
        </div>

        {error && <p role="alert">Could not add repository: {error.message}</p>}
        <button
          type="button"
          className="btn btn--primary"
          onClick={handleSubmit}
          disabled={isAdding || !owner || !name || !url}
        >
          {isAdding ? (
            <Loader2 size={14} className="spinner" />
          ) : (
            <Plus size={14} />
          )}
          Add to Fleet
        </button>
      </div>
    </div>
  );
}

// ============================================================================
// Main Fleet Page Component
// ============================================================================

export function FleetPage() {
  const [activeTab, setActiveTab] = useState<TabId>("repos");

  // Data hooks
  const { data: stats, refetch: refetchStats } = useFleetStats();
  const {
    data: repos,
    refetch: refetchRepos,
    isLoading: reposLoading,
    usingMockData,
    error: reposError,
  } = useFleetRepos({ limit: 1000 });
  const { data: reposNeedingSync } = useReposNeedingSync();
  const { data: groups } = useFleetGroups();
  const { data: sessions, refetch: refetchSessions } = useSweepSessions();

  // Mutation hooks
  const {
    start: startSweep,
    isLoading: isStarting,
    error: startSweepError,
  } = useStartSweep();
  const {
    approve: approveSweep,
    isLoading: isApprovingSweep,
    error: approveSweepError,
  } = useApproveSweep();
  const {
    cancel: cancelSweep,
    isLoading: isCancelling,
    error: cancelSweepError,
  } = useCancelSweep();
  const { add: addRepo, isLoading: isAdding, error: addError } = useAddRepo();
  const { remove: removeRepo, isLoading: isRemoving } = useRemoveRepo();

  const refreshFleet = useCallback(() => {
    refetchRepos();
    refetchStats();
  }, [refetchRepos, refetchStats]);

  // Handler functions
  const handleStartSweep = async () => {
    try {
      await startSweep({ targetRepos: "*", parallelism: 2 });
    } catch {
      // The hook retains the server's failure for the sweep panel.
    } finally {
      refetchSessions();
    }
  };

  const handleApproveSweep = async (id: string) => {
    try {
      await approveSweep(id, "api-user");
    } catch {
      // Keep ownership and capability failures visible after refreshing status.
    } finally {
      refetchSessions();
    }
  };

  const handleCancelSweep = async (id: string) => {
    try {
      await cancelSweep(id);
    } catch {
      // An unconfirmed stop remains interrupted; never render it as cancelled.
    } finally {
      refetchSessions();
    }
  };

  const handleAddRepo = async (repo: {
    owner: string;
    name: string;
    url: string;
    group?: string;
    localPath?: string;
  }) => {
    await addRepo(repo);
    refreshFleet();
  };

  const handleRemoveRepo = async (id: string) => {
    await removeRepo(id);
    refetchRepos();
  };

  // Tab configuration
  const activeSweeps =
    sessions?.filter((s) => s.status === "running" || s.status === "paused")
      .length ?? 0;
  const reposCount = repos?.length;
  const needsAttention =
    (stats?.dirty ?? 0) + (stats?.behind ?? 0) + (stats?.diverged ?? 0);
  const tabs: Tab[] = [
    {
      id: "repos",
      label: "Repositories",
      ...(reposCount !== null &&
        reposCount !== undefined && {
          badge: reposCount,
        }),
    },
    { id: "sync", label: "Sync & history" },
    {
      id: "sweeps",
      label: "Sweeps",
      ...(activeSweeps > 0 && { badge: activeSweeps }),
    },
    { id: "add", label: "Add Repo" },
  ];

  return (
    <div className="page">
      {/* Header */}
      <div className="card__header">
        <h2 style={{ display: "flex", alignItems: "center", gap: "12px" }}>
          <GitBranch size={28} />
          Fleet Dashboard
        </h2>
        <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
          {reposNeedingSync && reposNeedingSync.length > 0 && (
            <StatusPill tone="warning">
              {reposNeedingSync.length} need sync
            </StatusPill>
          )}
          <button
            type="button"
            className="btn btn--sm btn--primary"
            onClick={() => setActiveTab("sync")}
          >
            <RefreshCw size={14} />
            Sync Fleet
          </button>
          {activeSweeps > 0 && (
            <StatusPill tone="warning">{activeSweeps} sweep active</StatusPill>
          )}
        </div>
      </div>

      {/* Quick Stats */}
      <section
        className="grid grid--4"
        style={{ gridTemplateColumns: "repeat(4, 1fr)" }}
      >
        <QuickStatCard
          title="Total Repos"
          value={stats?.total ?? "-"}
          icon={<GitBranch size={18} />}
        />
        <QuickStatCard
          title="Healthy"
          value={stats?.healthy ?? "-"}
          icon={<Check size={18} />}
          variant="positive"
        />
        <QuickStatCard
          title="Needs Attention"
          value={needsAttention}
          icon={<AlertCircle size={18} />}
          variant={needsAttention > 0 ? "warning" : "default"}
        />
        <QuickStatCard
          title="Active Sweeps"
          value={activeSweeps}
          icon={<RefreshCw size={18} />}
          variant={activeSweeps > 0 ? "warning" : "default"}
        />
      </section>

      {/* Tabs */}
      <div
        style={{
          display: "flex",
          gap: "8px",
          borderBottom: "1px solid var(--border)",
          paddingBottom: "12px",
        }}
      >
        {tabs.map((tab) => (
          <button
            type="button"
            key={tab.id}
            className={`btn btn--sm ${activeTab === tab.id ? "btn--primary" : "btn--ghost"}`}
            onClick={() => setActiveTab(tab.id)}
          >
            {tab.label}
            {tab.badge !== undefined && tab.badge > 0 && (
              <span
                style={{
                  marginLeft: "6px",
                  background:
                    activeTab === tab.id
                      ? "rgba(255,255,255,0.2)"
                      : "var(--accent)",
                  color: "#fff",
                  padding: "2px 6px",
                  borderRadius: "999px",
                  fontSize: "0.75rem",
                }}
              >
                {tab.badge}
              </span>
            )}
          </button>
        ))}
      </div>

      {/* Tab Content */}
      <section>
        {reposError && (
          <p role="alert">Fleet repositories: {reposError.message}</p>
        )}
        {activeTab === "repos" && repos && groups && (
          <RepoList
            repos={repos}
            groups={groups}
            onRemove={handleRemoveRepo}
            isRemoving={isRemoving}
          />
        )}

        {activeTab === "sync" && (
          <FleetSyncPanel
            repos={repos ?? []}
            totalRepos={stats?.total}
            loading={reposLoading}
            usingMockData={usingMockData}
            onSettled={refreshFleet}
          />
        )}

        {activeTab === "sweeps" && sessions && (
          <>
            <SweepsTab
              sessions={sessions}
              onStartSweep={handleStartSweep}
              onApproveSweep={handleApproveSweep}
              onCancelSweep={handleCancelSweep}
              isStarting={isStarting}
              isApproving={isApprovingSweep}
              isCancelling={isCancelling}
              error={cancelSweepError ?? approveSweepError ?? startSweepError}
              onRefresh={refetchSessions}
            />
            {(() => {
              const pausedSession = sessions.find((s) => s.status === "paused");
              return pausedSession ? (
                <PlanApproval sessionId={pausedSession.id} />
              ) : null;
            })()}
          </>
        )}

        {activeTab === "add" && groups && (
          <AddRepoTab
            onAdd={handleAddRepo}
            isAdding={isAdding}
            groups={groups}
            error={addError}
          />
        )}
      </section>
    </div>
  );
}
