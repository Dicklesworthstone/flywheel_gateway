/**
 * SLB Page - Simultaneous Launch Button (Two-Person Authorization).
 *
 * Provides session management, pending request approval,
 * command tier checking, and request history.
 */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { StatusPill } from "../components/ui/StatusPill";

// ============================================================================
// Types
// ============================================================================

interface SlbStatus {
  available: boolean;
  version?: string;
}

interface SlbSession {
  id: string;
  agent: string;
  program: string;
  startedAt?: string;
  started_at?: string;
  lastHeartbeat?: string;
  last_active_at?: string;
  model: string;
  project_path: string;
}

interface ReviewerSession {
  session: SlbSession;
  key: string;
}

interface SlbRequest {
  id: string;
  command: string;
  tier: string;
  status: string;
  requestedBy?: string;
  requestor_agent?: string;
  requestor_session_id?: string;
  requestedAt?: string;
  created_at?: string;
  reviewedBy?: string;
  reviewedAt?: string;
  resolved_at?: string;
  reason?: string;
  safety?: string;
  goal?: string;
  expected_effect?: string;
  project_path: string;
  approval_policy?: string;
  approval_policy_label?: string;
  required_approvals?: number;
}

interface SlbCheckResult {
  command: string;
  tier: string;
  pattern?: string;
  matched_pattern?: string;
  requiresApproval?: boolean;
  requires_approval?: boolean;
}

interface SlbPatternItem {
  pattern: string;
  tier: string;
  reason?: string;
  builtin?: boolean;
}

// ============================================================================
// API
// ============================================================================

const API_BASE = "/api";

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE}${url}`, init);
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: res.statusText }));
    const message = body.error?.message ?? body.error ?? `HTTP ${res.status}`;
    throw new Error(
      body.error?.hint ? `${message}. ${body.error.hint}` : String(message),
    );
  }
  return res.json();
}

// ============================================================================
// Components
// ============================================================================

const tierTone: Record<string, "positive" | "warning" | "danger" | "muted"> = {
  safe: "positive",
  caution: "warning",
  dangerous: "danger",
  critical: "danger",
};

const statusTone: Record<string, "positive" | "warning" | "danger" | "muted"> =
  {
    pending: "warning",
    approved: "positive",
    rejected: "danger",
    cancelled: "muted",
    timeout: "muted",
    executed: "positive",
    escalated: "warning",
    executing: "warning",
    failed: "danger",
  };

type TabId = "pending" | "history" | "sessions" | "check" | "patterns";

// ============================================================================
// Page
// ============================================================================

export function SLBPage() {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<TabId>("pending");
  const [checkCommand, setCheckCommand] = useState("");
  const [newPattern, setNewPattern] = useState("");
  const [newPatternTier, setNewPatternTier] = useState<
    "safe" | "caution" | "dangerous" | "critical"
  >("dangerous");
  const [newPatternReason, setNewPatternReason] = useState("");
  const [project, setProject] = useState("");
  const [reviewerName, setReviewerName] = useState("");
  const [resumeSessionId, setResumeSessionId] = useState("");
  const [resumeSessionKey, setResumeSessionKey] = useState("");
  const [resumeMode, setResumeMode] = useState(false);
  // Credentials stay in this mounted page, never in storage or query caches.
  const [reviewer, setReviewer] = useState<ReviewerSession | null>(null);
  const [heartbeatError, setHeartbeatError] = useState<string | null>(null);
  const [review, setReview] = useState<{
    request: SlbRequest;
    decision: "approve" | "reject";
  } | null>(null);
  const [reviewReason, setReviewReason] = useState("");
  const selectedProject = reviewer?.session.project_path ?? project.trim();
  const projectOptions = selectedProject ? { project: selectedProject } : {};
  const scopedUrl = (url: string) =>
    selectedProject
      ? `${url}?${new URLSearchParams({ project: selectedProject })}`
      : url;

  const { data: status, error: statusError } = useQuery({
    queryKey: ["slb", "status"],
    queryFn: () => fetchJson<{ data: SlbStatus }>("/slb/status"),
    staleTime: 30_000,
  });

  const { data: sessions, error: sessionsError } = useQuery({
    queryKey: ["slb", "sessions", selectedProject],
    queryFn: () =>
      fetchJson<{ data: SlbSession[] }>(scopedUrl("/slb/sessions")),
    staleTime: 10_000,
    enabled: tab === "sessions",
  });

  const {
    data: pending,
    error: pendingError,
    isPending: pendingLoading,
  } = useQuery({
    queryKey: ["slb", "pending", selectedProject],
    queryFn: () =>
      fetchJson<{ data: SlbRequest[] }>(scopedUrl("/slb/requests/pending")),
    staleTime: 5_000,
    refetchInterval: 5_000,
    enabled: tab === "pending",
  });

  const { data: history, error: historyError } = useQuery({
    queryKey: ["slb", "history", selectedProject],
    queryFn: () =>
      fetchJson<{ data: SlbRequest[] }>(scopedUrl("/slb/requests/history")),
    staleTime: 15_000,
    enabled: tab === "history",
  });

  const { data: patternsData, error: patternsError } = useQuery({
    queryKey: ["slb", "patterns", selectedProject],
    queryFn: () =>
      fetchJson<{
        data: Record<string, SlbPatternItem[]> | SlbPatternItem[];
      }>(scopedUrl("/slb/patterns")),
    staleTime: 30_000,
    enabled: tab === "patterns",
  });

  const startReviewer = useMutation({
    retry: false,
    mutationFn: async () => {
      const result = await fetchJson<{ data: ReviewerSession }>(
        resumeMode ? "/slb/sessions/resume" : "/slb/sessions",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            agent: reviewerName.trim(),
            program: "flywheel-web",
            model: "human",
            ...projectOptions,
            ...(resumeMode && {
              sessionId: resumeSessionId.trim(),
              sessionKey: resumeSessionKey.trim(),
            }),
          }),
        },
      );
      const credentials = result.data;
      if (
        !credentials?.session?.id ||
        !credentials.session.agent ||
        !credentials.session.project_path ||
        !credentials.key
      ) {
        throw new Error("SLB returned incomplete reviewer credentials.");
      }
      setReviewer(credentials);
      setProject(credentials.session.project_path);
      setResumeSessionId("");
      setResumeSessionKey("");
      setHeartbeatError(null);
      // Do not return the secret-bearing response to the mutation cache.
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["slb", "sessions"] });
    },
  });

  useEffect(() => {
    if (!reviewer) return;
    let active = true;
    let inFlight = false;
    const controller = new AbortController();
    const heartbeat = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        await fetchJson(
          `/slb/sessions/${encodeURIComponent(reviewer.session.id)}/heartbeat?${new URLSearchParams({ project: reviewer.session.project_path })}`,
          { method: "POST", signal: controller.signal },
        );
        if (active) setHeartbeatError(null);
      } catch (error) {
        if (active)
          setHeartbeatError(
            error instanceof Error
              ? error.message
              : "Reviewer heartbeat failed.",
          );
      } finally {
        inFlight = false;
      }
    };
    void heartbeat();
    const timer = setInterval(() => {
      void heartbeat();
    }, 30_000);
    return () => {
      active = false;
      controller.abort();
      clearInterval(timer);
    };
  }, [reviewer]);

  const endReviewer = useMutation({
    retry: false,
    mutationFn: async () => {
      if (!reviewer) return;
      await fetchJson(
        scopedUrl(
          `/slb/sessions/${encodeURIComponent(reviewer.session.id)}/end`,
        ),
        { method: "POST" },
      );
      setReviewer(null);
      setReview(null);
      setHeartbeatError(null);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["slb", "sessions"] });
    },
  });

  const reviewDetails = useQuery({
    queryKey: ["slb", "request", selectedProject, review?.request.id],
    enabled: Boolean(review),
    retry: false,
    staleTime: 0,
    queryFn: async () => {
      const result = await fetchJson<{ data: SlbRequest }>(
        scopedUrl(`/slb/requests/${encodeURIComponent(review!.request.id)}`),
      );
      if (result.data?.id !== review!.request.id || !result.data.project_path) {
        throw new Error("SLB returned incomplete request details.");
      }
      return result.data;
    },
  });

  const reviewMutation = useMutation({
    retry: false,
    mutationFn: async () => {
      const request = reviewDetails.data;
      if (!reviewer || heartbeatError || !review || !request) {
        throw new Error(
          "Connect an active reviewer session and load the request before reviewing.",
        );
      }
      if (
        request.project_path !== reviewer.session.project_path ||
        request.requestor_session_id === reviewer.session.id ||
        request.requestor_agent === reviewer.session.agent
      ) {
        throw new Error("Use a different reviewer in the request's project.");
      }
      if (request.status !== "pending" && request.status !== "escalated") {
        throw new Error(
          "This request is no longer awaiting review. Refresh the queue.",
        );
      }
      if (review.decision === "reject" && !reviewReason.trim()) {
        throw new Error("Explain why you are rejecting this request.");
      }
      return fetchJson(
        `/slb/requests/${encodeURIComponent(request.id)}/${review.decision}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sessionId: reviewer.session.id,
            sessionKey: reviewer.key,
            project: reviewer.session.project_path,
            ...(review.decision === "reject"
              ? { reason: reviewReason.trim() }
              : { comments: reviewReason.trim() }),
          }),
        },
      );
    },
    onSuccess: () => {
      setReview(null);
      setReviewReason("");
      void queryClient.invalidateQueries({ queryKey: ["slb", "pending"] });
      void queryClient.invalidateQueries({ queryKey: ["slb", "history"] });
    },
  });

  const checkMutation = useMutation({
    mutationFn: () =>
      fetchJson<{ data: SlbCheckResult }>("/slb/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ command: checkCommand, ...projectOptions }),
      }),
  });

  const addPatternMutation = useMutation({
    mutationFn: () =>
      fetchJson("/slb/patterns", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pattern: newPattern,
          tier: newPatternTier,
          ...projectOptions,
          ...(newPatternReason.trim()
            ? { reason: newPatternReason.trim() }
            : {}),
        }),
      }),
    onSuccess: () => {
      setNewPattern("");
      setNewPatternReason("");
      queryClient.invalidateQueries({ queryKey: ["slb", "patterns"] });
    },
  });

  const available = status?.data?.available ?? false;
  const pendingList = Array.isArray(pending?.data) ? pending.data : [];
  const historyList = Array.isArray(history?.data) ? history.data : [];
  const sessionList = Array.isArray(sessions?.data) ? sessions.data : [];

  const flatPatterns: SlbPatternItem[] = (() => {
    const raw = patternsData?.data;
    if (!raw) return [];
    if (Array.isArray(raw)) return raw;
    const out: SlbPatternItem[] = [];
    for (const [tierKey, items] of Object.entries(raw)) {
      if (Array.isArray(items)) {
        for (const item of items) {
          out.push({ ...item, tier: item.tier ?? tierKey });
        }
      }
    }
    return out;
  })();

  const tabs: Array<{ id: TabId; label: string; badge?: number }> = [
    pendingList.length > 0
      ? { id: "pending" as const, label: "Pending", badge: pendingList.length }
      : { id: "pending" as const, label: "Pending" },
    { id: "history", label: "History" },
    sessionList.length > 0
      ? {
          id: "sessions" as const,
          label: "Sessions",
          badge: sessionList.length,
        }
      : { id: "sessions" as const, label: "Sessions" },
    { id: "check", label: "Check Command" },
    { id: "patterns", label: "Patterns" },
  ];

  return (
    <div className="page">
      <div className="page__header">
        <h2>Simultaneous Launch Button</h2>
        <StatusPill tone={available ? "positive" : "warning"}>
          {available ? `SLB v${status?.data?.version ?? "?"}` : "unavailable"}
        </StatusPill>
      </div>

      {statusError && (
        <p role="alert" className="error-text">
          {statusError.message}
        </p>
      )}
      <section className="card" aria-label="Reviewer session">
        <h3>Reviewer session</h3>
        <p className="muted">
          Reviews use an active SLB session in the selected project. SLB
          enforces the request's approval policy; local sessions do not satisfy
          an independent-review policy.
        </p>
        {reviewer ? (
          <>
            <p>
              Reviewing as <strong>{reviewer.session.agent}</strong> in{" "}
              <code>{reviewer.session.project_path}</code>
            </p>
            <p>
              Session: <code>{reviewer.session.id}</code>
            </p>
            <details>
              <summary>Recovery credentials</summary>
              <p className="muted">
                Keep these credentials privately if you need to resume after
                leaving this page. They are not saved in your browser.
              </p>
              <label>
                Active reviewer session key
                <input
                  className="text-input"
                  type="password"
                  readOnly
                  autoComplete="off"
                  value={reviewer.key}
                />
              </label>
            </details>
            <button
              type="button"
              className="ghost-button"
              onClick={() => endReviewer.mutate()}
              disabled={endReviewer.isPending || reviewMutation.isPending}
            >
              {endReviewer.isPending
                ? "Ending session..."
                : "End reviewer session"}
            </button>
            {heartbeatError && (
              <p role="alert" className="error-text">
                Reviewer connection interrupted: {heartbeatError} Reviews are
                paused until the next successful heartbeat.
              </p>
            )}
            {endReviewer.error && (
              <p role="alert" className="error-text">
                {endReviewer.error.message}
              </p>
            )}
          </>
        ) : (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              startReviewer.mutate();
            }}
          >
            <fieldset disabled={startReviewer.isPending}>
              <label>
                Project directory
                <input
                  className="text-input"
                  value={project}
                  onChange={(event) => {
                    setProject(event.target.value);
                    setReview(null);
                  }}
                  placeholder="Gateway working directory"
                />
              </label>
              <label>
                Reviewer name
                <input
                  className="text-input"
                  value={reviewerName}
                  onChange={(event) => setReviewerName(event.target.value)}
                  required
                  maxLength={100}
                />
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={resumeMode}
                  onChange={(event) => {
                    setResumeMode(event.target.checked);
                    startReviewer.reset();
                  }}
                />
                Resume an existing web reviewer session
              </label>
              {resumeMode && (
                <>
                  <label>
                    Reviewer session ID
                    <input
                      className="text-input"
                      value={resumeSessionId}
                      onChange={(event) =>
                        setResumeSessionId(event.target.value)
                      }
                      required
                      autoComplete="off"
                    />
                  </label>
                  <label>
                    Reviewer session key
                    <input
                      className="text-input"
                      type="password"
                      value={resumeSessionKey}
                      onChange={(event) =>
                        setResumeSessionKey(event.target.value)
                      }
                      required
                      autoComplete="off"
                    />
                  </label>
                </>
              )}
              <button
                className="primary-button"
                type="submit"
                disabled={
                  !available ||
                  !reviewerName.trim() ||
                  (resumeMode &&
                    (!resumeSessionId.trim() || !resumeSessionKey.trim()))
                }
              >
                {startReviewer.isPending
                  ? "Connecting reviewer..."
                  : resumeMode
                    ? "Resume reviewer session"
                    : "Start reviewer session"}
              </button>
            </fieldset>
            {startReviewer.error && (
              <p role="alert" className="error-text">
                {startReviewer.error.message}
              </p>
            )}
          </form>
        )}
      </section>

      {review && (
        <section className="card" role="dialog" aria-label="Review SLB request">
          <h3>
            {review.decision === "approve"
              ? "Approve request"
              : "Reject request"}
          </h3>
          {reviewDetails.isFetching && (
            <p>Loading current request details...</p>
          )}
          {reviewDetails.error && (
            <p role="alert" className="error-text">
              {reviewDetails.error.message}
            </p>
          )}
          {reviewDetails.data && (
            <>
              <pre>{reviewDetails.data.command}</pre>
              <p>
                Requester: {reviewDetails.data.requestor_agent ?? "Unknown"}
              </p>
              <p>
                Policy:{" "}
                {reviewDetails.data.approval_policy_label ??
                  reviewDetails.data.approval_policy ??
                  "Enforced by SLB"}
              </p>
              {reviewDetails.data.required_approvals !== undefined && (
                <p>
                  Required approvals: {reviewDetails.data.required_approvals}
                </p>
              )}
              <dl>
                <dt>Reason</dt>
                <dd>{reviewDetails.data.reason ?? "Not supplied"}</dd>
                <dt>Expected effect</dt>
                <dd>{reviewDetails.data.expected_effect ?? "Not supplied"}</dd>
                <dt>Goal</dt>
                <dd>{reviewDetails.data.goal ?? "Not supplied"}</dd>
                <dt>Safety argument</dt>
                <dd>{reviewDetails.data.safety ?? "Not supplied"}</dd>
              </dl>
              <label>
                {review.decision === "reject"
                  ? "Rejection reason"
                  : "Review comments"}
                <textarea
                  className="text-input"
                  value={reviewReason}
                  onChange={(event) => setReviewReason(event.target.value)}
                  maxLength={5000}
                  disabled={reviewMutation.isPending}
                />
              </label>
              <button
                type="button"
                className="primary-button"
                onClick={() => reviewMutation.mutate()}
                disabled={
                  !reviewer ||
                  Boolean(heartbeatError) ||
                  endReviewer.isPending ||
                  reviewDetails.isFetching ||
                  Boolean(reviewDetails.error) ||
                  reviewMutation.isPending ||
                  (review.decision === "reject" && !reviewReason.trim())
                }
              >
                {reviewMutation.isPending
                  ? "Submitting review..."
                  : review.decision === "approve"
                    ? "Confirm approval"
                    : "Confirm rejection"}
              </button>
            </>
          )}
          <button
            type="button"
            className="ghost-button"
            onClick={() => setReview(null)}
            disabled={reviewMutation.isPending}
          >
            Cancel review
          </button>
          {reviewMutation.error && (
            <p role="alert" className="error-text">
              {reviewMutation.error.message}
            </p>
          )}
        </section>
      )}

      {/* Tabs */}
      <div style={{ display: "flex", gap: 8, marginBottom: 16 }}>
        {tabs.map((t) => (
          <button
            key={t.id}
            className={
              tab === t.id ? "tab-button tab-button--active" : "tab-button"
            }
            type="button"
            onClick={() => setTab(t.id)}
          >
            {t.label}
            {t.badge !== null && t.badge !== undefined && (
              <span className="nav-badge">{t.badge}</span>
            )}
          </button>
        ))}
      </div>

      {/* Pending requests */}
      {tab === "pending" && (
        <div className="card">
          <div className="card__header">
            <h3>Pending Approval</h3>
          </div>
          {pendingError && (
            <p role="alert" className="error-text">
              {pendingError.message}
            </p>
          )}
          {pendingLoading && <p>Loading pending requests...</p>}
          {!pendingError && !pendingLoading && pendingList.length === 0 && (
            <p className="muted">No pending requests.</p>
          )}
          {pendingList.length > 0 && (
            <div className="table">
              <div className="table__row table__row--header">
                <span>Command</span>
                <span>Tier</span>
                <span>Requested By</span>
                <span>Time</span>
                <span>Actions</span>
              </div>
              {pendingList.map((r) => {
                const requestedBy =
                  r.requestedBy ??
                  r.requestor_agent ??
                  r.requestor_session_id ??
                  "—";
                const requestedAt = r.requestedAt ?? r.created_at;
                const canReview =
                  Boolean(reviewer) &&
                  !heartbeatError &&
                  !pendingError &&
                  !endReviewer.isPending &&
                  !reviewMutation.isPending &&
                  r.project_path === reviewer?.session.project_path &&
                  r.requestor_session_id !== reviewer?.session.id &&
                  r.requestor_agent !== reviewer?.session.agent;
                return (
                  <div key={r.id} className="table__row">
                    <span className="mono">{r.command}</span>
                    <span>
                      <StatusPill tone={tierTone[r.tier] ?? "muted"}>
                        {r.tier}
                      </StatusPill>
                    </span>
                    <span>{requestedBy}</span>
                    <span className="muted">
                      {requestedAt
                        ? new Date(requestedAt).toLocaleString()
                        : "—"}
                    </span>
                    <span style={{ display: "flex", gap: 4 }}>
                      <button
                        className="primary-button"
                        type="button"
                        onClick={() => {
                          setReview({ request: r, decision: "approve" });
                          setReviewReason("");
                          reviewMutation.reset();
                        }}
                        disabled={!canReview}
                      >
                        Approve
                      </button>
                      <button
                        className="ghost-button"
                        type="button"
                        onClick={() => {
                          setReview({ request: r, decision: "reject" });
                          setReviewReason("");
                          reviewMutation.reset();
                        }}
                        disabled={!canReview}
                      >
                        Reject
                      </button>
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* History */}
      {tab === "history" && (
        <div className="card">
          <div className="card__header">
            <h3>Request History</h3>
          </div>
          {historyError && (
            <p role="alert" className="error-text">
              {historyError.message}
            </p>
          )}
          {!historyError && historyList.length === 0 && (
            <p className="muted">No request history.</p>
          )}
          {historyList.length > 0 && (
            <div className="table">
              <div className="table__row table__row--header">
                <span>Command</span>
                <span>Tier</span>
                <span>Status</span>
                <span>Requested By</span>
                <span>Reviewed By</span>
                <span>Time</span>
              </div>
              {historyList.map((r) => {
                const requestedBy =
                  r.requestedBy ??
                  r.requestor_agent ??
                  r.requestor_session_id ??
                  "—";
                const requestedAt = r.requestedAt ?? r.created_at;
                return (
                  <div key={r.id} className="table__row">
                    <span className="mono">{r.command}</span>
                    <span>
                      <StatusPill tone={tierTone[r.tier] ?? "muted"}>
                        {r.tier}
                      </StatusPill>
                    </span>
                    <span>
                      <StatusPill tone={statusTone[r.status] ?? "muted"}>
                        {r.status}
                      </StatusPill>
                    </span>
                    <span>{requestedBy}</span>
                    <span>{r.reviewedBy ?? "—"}</span>
                    <span className="muted">
                      {requestedAt
                        ? new Date(requestedAt).toLocaleString()
                        : "—"}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Sessions */}
      {tab === "sessions" && (
        <div className="card">
          <div className="card__header">
            <h3>Active Sessions</h3>
          </div>
          {sessionsError && (
            <p role="alert" className="error-text">
              {sessionsError.message}
            </p>
          )}
          {!sessionsError && sessionList.length === 0 && (
            <p className="muted">No active sessions.</p>
          )}
          {sessionList.length > 0 && (
            <div className="table">
              <div className="table__row table__row--header">
                <span>ID</span>
                <span>Agent</span>
                <span>Program</span>
                <span>Started</span>
                <span>Last Heartbeat</span>
              </div>
              {sessionList.map((s) => {
                const startedAt = s.startedAt ?? s.started_at;
                const lastHeartbeat =
                  s.lastHeartbeat ?? s.last_active_at ?? startedAt;
                return (
                  <div key={s.id} className="table__row">
                    <span className="mono">{s.id}</span>
                    <span>{s.agent}</span>
                    <span>{s.program}</span>
                    <span className="muted">
                      {startedAt ? new Date(startedAt).toLocaleString() : "—"}
                    </span>
                    <span className="muted">
                      {lastHeartbeat
                        ? new Date(lastHeartbeat).toLocaleString()
                        : "—"}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Command check */}
      {tab === "check" && (
        <div className="card">
          <h3>Check Command Tier</h3>
          <p className="muted">
            Test which risk tier a command matches against SLB patterns.
          </p>
          <div className="form-row">
            <input
              type="text"
              className="text-input"
              placeholder="rm -rf /important/data"
              value={checkCommand}
              onChange={(e) => setCheckCommand(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && checkCommand) checkMutation.mutate();
              }}
            />
            <button
              className="primary-button"
              type="button"
              onClick={() => checkMutation.mutate()}
              disabled={checkMutation.isPending || !checkCommand}
            >
              {checkMutation.isPending ? "Checking..." : "Check"}
            </button>
          </div>
          {checkMutation.isSuccess && (
            <div className="result-box" style={{ marginTop: 12 }}>
              <p>
                Tier:{" "}
                <StatusPill
                  tone={tierTone[checkMutation.data.data.tier] ?? "muted"}
                >
                  {checkMutation.data.data.tier}
                </StatusPill>
              </p>
              <p>
                Requires approval:{" "}
                {(checkMutation.data.data.requiresApproval ??
                checkMutation.data.data.requires_approval)
                  ? "Yes"
                  : "No"}
              </p>
              {(checkMutation.data.data.pattern ??
                checkMutation.data.data.matched_pattern) && (
                <p className="muted">
                  Matched pattern:{" "}
                  <code>
                    {checkMutation.data.data.pattern ??
                      checkMutation.data.data.matched_pattern}
                  </code>
                </p>
              )}
            </div>
          )}
          {checkMutation.isError && (
            <p className="error-text">
              {(checkMutation.error as Error).message}
            </p>
          )}
        </div>
      )}

      {/* Patterns inspector */}
      {tab === "patterns" && (
        <div className="card">
          <div className="card__header">
            <h3>SLB Risk Tier Patterns</h3>
          </div>
          <div className="form-row" style={{ marginBottom: 16 }}>
            <input
              type="text"
              className="text-input"
              placeholder="Regex pattern (e.g., ^kubectl delete)"
              value={newPattern}
              onChange={(e) => setNewPattern(e.target.value)}
            />
            <select
              className="select-input"
              value={newPatternTier}
              onChange={(e) =>
                setNewPatternTier(
                  e.target.value as
                    | "safe"
                    | "caution"
                    | "dangerous"
                    | "critical",
                )
              }
            >
              <option value="safe">Safe</option>
              <option value="caution">Caution</option>
              <option value="dangerous">Dangerous</option>
              <option value="critical">Critical</option>
            </select>
            <input
              type="text"
              className="text-input"
              placeholder="Reason (optional)"
              value={newPatternReason}
              onChange={(e) => setNewPatternReason(e.target.value)}
            />
            <button
              className="primary-button"
              type="button"
              onClick={() => addPatternMutation.mutate()}
              disabled={addPatternMutation.isPending || !newPattern.trim()}
            >
              {addPatternMutation.isPending ? "Adding..." : "Add Pattern"}
            </button>
          </div>
          {patternsError && (
            <p role="alert" className="error-text">
              {patternsError.message}
            </p>
          )}
          {addPatternMutation.error && (
            <p role="alert" className="error-text">
              {addPatternMutation.error.message}
            </p>
          )}
          {!patternsError && flatPatterns.length === 0 ? (
            <p className="muted">No patterns loaded or SLB unavailable.</p>
          ) : (
            <div className="table">
              <div className="table__row table__row--header">
                <span>Pattern</span>
                <span>Tier</span>
                <span>Reason</span>
              </div>
              {flatPatterns.map((p, idx) => (
                <div
                  key={`${p.tier}:${p.pattern}:${idx}`}
                  className="table__row"
                >
                  <span className="mono">{p.pattern}</span>
                  <span>
                    <StatusPill tone={tierTone[p.tier] ?? "muted"}>
                      {p.tier}
                    </StatusPill>
                  </span>
                  <span className="muted">{p.reason ?? "—"}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
