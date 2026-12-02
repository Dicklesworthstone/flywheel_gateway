/**
 * Cass-Memory: retrieve task guidance, inspect its sources, and record feedback.
 */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useRef, useState } from "react";
import { StatusPill } from "../components/ui/StatusPill";

interface MemoryHealth {
  available: boolean;
  healthy: boolean;
  version?: string;
  overallStatus?: string;
  error?: string;
}

interface MemoryStats {
  success: boolean;
  total: number;
  byState?: Record<string, number>;
  byKind?: Record<string, number>;
  atRiskCount?: number;
  staleCount?: number;
}

interface PlaybookRule {
  id: string;
  text: string;
  category?: string;
  scope?: string;
  workspace?: string;
  maturity?: string;
  state?: "active" | "deprecated" | "pending";
  kind?: "rule" | "anti-pattern" | "procedure";
  helpfulCount?: number;
  harmfulCount?: number;
  score?: number;
}

interface MemoryContext {
  success: boolean;
  task: string;
  relevantBullets: PlaybookRule[];
  antiPatterns: PlaybookRule[];
  historySnippets: Array<{
    sourcePath: string;
    lineNumber: number;
    agent: string;
    workspace?: string;
    title?: string;
    snippet?: string;
    origin?: { kind: "local" | "remote"; host?: string };
  }>;
  deprecatedWarnings?: string[];
  suggestedCassQueries?: string[];
  semanticMode?: "semantic" | "keyword";
  semanticError?: string;
  semanticNotice?: string;
  degraded?: {
    cass?: { available: boolean; reason: string; message?: string };
  };
}

interface ContextRequest {
  task: string;
  workspace?: string;
  session?: string;
  top: number;
  history: number;
  days: number;
}

type OutcomeStatus = "success" | "failure" | "partial";

interface OutcomeSubmission {
  status: OutcomeStatus;
  ruleIds: string[];
  workspace?: string;
  session?: string;
  requestId: string;
}

interface OutcomeReceipt {
  success: boolean;
  message?: string;
  recorded?: number;
  outcomeId?: string;
  missing?: string[];
  effect?: boolean;
  reason?: string;
}

async function fetchJson<T>(
  url: string,
  init?: RequestInit,
  acceptHealthStatus = false,
): Promise<T> {
  const res = await fetch(`/api${url}`, init);
  const body = await res.json().catch(() => null);
  if (
    !res.ok &&
    !(
      acceptHealthStatus &&
      res.status === 503 &&
      typeof body?.data?.healthy === "boolean"
    )
  ) {
    const error = body?.error;
    const message =
      typeof error === "string"
        ? error
        : typeof error?.message === "string"
          ? error.message
          : res.statusText || `HTTP ${res.status}`;
    throw new Error(
      message + (typeof error?.hint === "string" ? `. ${error.hint}` : ""),
    );
  }
  if (!body?.data) throw new Error("Cass-Memory returned an invalid response");
  if (body.data.success === false) {
    throw new Error(
      body.data.message ?? "Cass-Memory did not complete the operation",
    );
  }
  return body as T;
}

function uniqueRules(rules: PlaybookRule[]): PlaybookRule[] {
  return Array.from(new Map(rules.map((rule) => [rule.id, rule])).values());
}

function GuidanceRules({
  title,
  rules,
  selectedIds,
  locked,
  onToggle,
}: {
  title: string;
  rules: PlaybookRule[];
  selectedIds: string[];
  locked: boolean;
  onToggle: (id: string) => void;
}) {
  if (rules.length === 0) return null;
  return (
    <section>
      <h4>{title}</h4>
      <div className="result-list">
        {rules.map((rule) => (
          <label key={rule.id} className="result-item">
            <input
              type="checkbox"
              aria-label={`Used ${rule.id}: ${rule.text}`}
              checked={selectedIds.includes(rule.id)}
              disabled={locked}
              onChange={() => onToggle(rule.id)}
            />
            <span>
              <span className="mono">{rule.id}</span>{" "}
              <StatusPill
                tone={rule.kind === "anti-pattern" ? "warning" : "muted"}
              >
                {rule.kind ?? "rule"}
              </StatusPill>
              <p>{rule.text}</p>
              <span className="muted">
                {rule.category ?? rule.scope ?? "general"}
                {rule.workspace ? ` · ${rule.workspace}` : ""}
                {rule.maturity ? ` · ${rule.maturity}` : ""}
                {rule.score !== undefined
                  ? ` · score ${rule.score.toFixed(2)}`
                  : ""}
              </span>
            </span>
          </label>
        ))}
      </div>
    </section>
  );
}

function outcomeMessage(receipt: OutcomeReceipt): string {
  if (receipt.effect === false) {
    return (
      "No feedback was applied. " +
      (receipt.reason ?? receipt.message ?? "CM found no signal to record.")
    );
  }
  if (receipt.recorded === 0) return "No matching rules were updated.";
  if (receipt.recorded !== undefined) {
    return (
      "Feedback applied to " +
      receipt.recorded +
      (receipt.recorded === 1 ? " rule." : " rules.")
    );
  }
  return receipt.message ?? "Outcome recorded.";
}

export function CMPage() {
  const queryClient = useQueryClient();
  const [kindFilter, setKindFilter] = useState("");
  const [task, setTask] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [session, setSession] = useState("");
  const [ruleLimit, setRuleLimit] = useState(10);
  const [historyLimit, setHistoryLimit] = useState(3);
  const [days, setDays] = useState(30);
  const [briefing, setBriefing] = useState<{
    request: ContextRequest;
    data: MemoryContext;
  } | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [outcomeStatus, setOutcomeStatus] = useState<OutcomeStatus>("success");
  const [feedbackSubmitted, setFeedbackSubmitted] = useState(false);
  const submissionRef = useRef<OutcomeSubmission | null>(null);
  const contextBusy = useRef(false);
  const outcomeBusy = useRef(false);

  const healthQuery = useQuery({
    queryKey: ["cm", "memory-health"],
    queryFn: ({ signal }) =>
      fetchJson<{ data: MemoryHealth }>("/memory/health", { signal }, true),
    staleTime: 30_000,
  });
  const statsQuery = useQuery({
    queryKey: ["cm", "memory-stats"],
    queryFn: ({ signal }) =>
      fetchJson<{ data: MemoryStats }>("/memory/stats", { signal }),
    staleTime: 30_000,
  });
  const rulesQuery = useQuery({
    queryKey: ["cm", "memory-rules", kindFilter],
    queryFn: ({ signal }) => {
      const qs = kindFilter
        ? `?${new URLSearchParams({ kind: kindFilter })}`
        : "";
      return fetchJson<{ data: PlaybookRule[] }>(`/memory/rules${qs}`, {
        signal,
      });
    },
    staleTime: 15_000,
  });

  const contextMutation = useMutation({
    mutationFn: (request: ContextRequest) =>
      fetchJson<{ data: MemoryContext }>("/memory/context", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(request),
      }),
    onSuccess: (result, request) => setBriefing({ request, data: result.data }),
    onSettled: () => {
      contextBusy.current = false;
    },
  });
  const outcomeMutation = useMutation({
    mutationFn: (submission: OutcomeSubmission) =>
      fetchJson<{ data: OutcomeReceipt }>("/memory/outcome", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(submission),
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["cm", "memory-stats"] });
      void queryClient.invalidateQueries({ queryKey: ["cm", "memory-rules"] });
    },
    onSettled: () => {
      outcomeBusy.current = false;
    },
  });

  const validOptions =
    Number.isInteger(ruleLimit) &&
    ruleLimit >= 1 &&
    ruleLimit <= 50 &&
    Number.isInteger(historyLimit) &&
    historyLimit >= 0 &&
    historyLimit <= 20 &&
    Number.isInteger(days) &&
    days >= 1 &&
    days <= 365;

  function retrieveContext(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (
      !task.trim() ||
      !validOptions ||
      contextBusy.current ||
      outcomeBusy.current
    )
      return;
    contextBusy.current = true;
    setBriefing(null);
    setSelectedIds([]);
    setFeedbackSubmitted(false);
    submissionRef.current = null;
    outcomeMutation.reset();
    contextMutation.mutate({
      task: task.trim(),
      ...(workspace.trim() && { workspace: workspace.trim() }),
      ...(session.trim() && { session: session.trim() }),
      top: ruleLimit,
      history: historyLimit,
      days,
    });
  }

  function recordOutcome(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (
      !briefing ||
      selectedIds.length === 0 ||
      contextBusy.current ||
      outcomeBusy.current ||
      outcomeMutation.isSuccess
    )
      return;
    const submission = submissionRef.current ?? {
      status: outcomeStatus,
      ruleIds: [...new Set(selectedIds)].sort(),
      ...(briefing.request.workspace && {
        workspace: briefing.request.workspace,
      }),
      ...(briefing.request.session && { session: briefing.request.session }),
      requestId: crypto.randomUUID(),
    };
    // Keep the same payload and ID for retries, even if the task form was edited.
    submissionRef.current = submission;
    setFeedbackSubmitted(true);
    outcomeBusy.current = true;
    outcomeMutation.mutate(submission);
  }

  function toggleRule(id: string) {
    if (submissionRef.current) return;
    setSelectedIds((current) =>
      current.includes(id)
        ? current.filter((value) => value !== id)
        : [...current, id],
    );
  }

  const health = healthQuery.data?.data;
  const stats = statsQuery.data?.data;
  const rules = rulesQuery.data?.data ?? [];
  const relevantRules = uniqueRules(briefing?.data.relevantBullets ?? []);
  const relevantIds = new Set(relevantRules.map((rule) => rule.id));
  const antiPatterns = uniqueRules(briefing?.data.antiPatterns ?? []).filter(
    (rule) => !relevantIds.has(rule.id),
  );
  const notices = [
    ...(briefing?.data.deprecatedWarnings ?? []),
    ...(briefing?.data.semanticError ? [briefing.data.semanticError] : []),
    ...(briefing?.data.semanticNotice ? [briefing.data.semanticNotice] : []),
    ...(briefing?.data.degraded?.cass?.available === false
      ? [
          briefing.data.degraded.cass.message ??
            "Session history is unavailable; playbook guidance is still shown.",
        ]
      : []),
  ];
  const receipt = outcomeMutation.data?.data;
  const busy = contextMutation.isPending || outcomeMutation.isPending;

  return (
    <div className="page">
      <div className="page__header">
        <h2>Cass-Memory (CM) Procedural Memory</h2>
        <StatusPill tone={health?.healthy ? "positive" : "warning"}>
          {healthQuery.isLoading
            ? "Checking memory"
            : health
              ? (health.overallStatus ??
                (health.healthy ? "healthy" : "unavailable"))
              : "unavailable"}
          {health?.version ? ` · ${health.version}` : ""}
        </StatusPill>
      </div>
      {(healthQuery.error || health?.error) && (
        <p role="alert" className="error-text">
          Memory status: {healthQuery.error?.message ?? health?.error}
        </p>
      )}

      <section className="card" style={{ marginBottom: 16 }}>
        <h3>Task guidance</h3>
        <p className="muted">
          Find relevant rules, patterns to avoid, and lessons from previous
          sessions. After the task, select the guidance you used and record its
          outcome.
        </p>
        <form onSubmit={retrieveContext}>
          <label htmlFor="cm-task">Task description</label>
          <textarea
            id="cm-task"
            className="text-input"
            rows={3}
            required
            value={task}
            onChange={(event) => setTask(event.target.value)}
            placeholder="What are you working on?"
            disabled={busy}
          />
          <div className="form-row">
            <label>
              Project directory
              <input
                className="text-input"
                value={workspace}
                onChange={(event) => setWorkspace(event.target.value)}
                placeholder="Optional absolute project path"
                disabled={busy}
              />
            </label>
            <label>
              Session identifier
              <input
                className="text-input"
                value={session}
                onChange={(event) => setSession(event.target.value)}
                placeholder="Optional session ID or path"
                disabled={busy}
              />
            </label>
          </div>
          <div className="form-row">
            <label>
              Maximum rules
              <input
                className="text-input"
                type="number"
                min={1}
                max={50}
                value={ruleLimit}
                disabled={busy}
                onChange={(event) => setRuleLimit(Number(event.target.value))}
              />
            </label>
            <label>
              History excerpts
              <input
                className="text-input"
                type="number"
                min={0}
                max={20}
                value={historyLimit}
                disabled={busy}
                onChange={(event) =>
                  setHistoryLimit(Number(event.target.value))
                }
              />
            </label>
            <label>
              Lookback days
              <input
                className="text-input"
                type="number"
                min={1}
                max={365}
                value={days}
                disabled={busy}
                onChange={(event) => setDays(Number(event.target.value))}
              />
            </label>
            <button
              className="primary-button"
              type="submit"
              disabled={busy || !task.trim() || !validOptions}
            >
              {contextMutation.isPending
                ? "Retrieving guidance..."
                : "Get task guidance"}
            </button>
          </div>
        </form>
        {contextMutation.error && (
          <p role="alert" className="error-text">
            {contextMutation.error.message}
          </p>
        )}
      </section>

      {briefing && (
        <section
          className="card"
          aria-label="Task guidance results"
          style={{ marginBottom: 16 }}
        >
          <div className="card__header">
            <h3>Guidance for: {briefing.data.task}</h3>
            {briefing.data.semanticMode && (
              <StatusPill tone="muted">
                {briefing.data.semanticMode} retrieval
              </StatusPill>
            )}
          </div>
          <p className="muted">
            Project: {briefing.request.workspace ?? "Gateway workspace"}
            {briefing.request.session
              ? ` · Session: ${briefing.request.session}`
              : ""}
          </p>
          {notices.length > 0 && (
            <div aria-live="polite">
              {Array.from(new Set(notices)).map((notice) => (
                <p key={notice} className="muted">
                  {notice}
                </p>
              ))}
            </div>
          )}
          <GuidanceRules
            title="Relevant rules"
            rules={relevantRules}
            selectedIds={selectedIds}
            locked={feedbackSubmitted}
            onToggle={toggleRule}
          />
          <GuidanceRules
            title="Patterns to avoid"
            rules={antiPatterns}
            selectedIds={selectedIds}
            locked={feedbackSubmitted}
            onToggle={toggleRule}
          />
          {relevantRules.length + antiPatterns.length === 0 && (
            <p className="muted">
              No task-specific rules or patterns were found.
            </p>
          )}

          <h4>Related session history</h4>
          {briefing.data.historySnippets.length === 0 ? (
            <p className="muted">
              {briefing.request.history === 0
                ? "Session history was excluded from this request."
                : "No matching session excerpts were returned."}
            </p>
          ) : (
            <div className="result-list">
              {briefing.data.historySnippets.map((snippet) => (
                <article
                  className="result-item"
                  key={`${snippet.origin?.host ?? "local"}:${snippet.agent}:${snippet.sourcePath}:${snippet.lineNumber}`}
                >
                  <div>
                    <strong>{snippet.title ?? snippet.agent}</strong>
                    <p className="mono">
                      {snippet.sourcePath}:{snippet.lineNumber}
                    </p>
                    <p>{snippet.snippet ?? "No excerpt was provided."}</p>
                    <p className="muted">
                      {snippet.agent}
                      {snippet.workspace ? ` · ${snippet.workspace}` : ""}
                      {snippet.origin?.kind === "remote"
                        ? " · Remote: " +
                          (snippet.origin.host ?? "unknown host")
                        : ""}
                    </p>
                  </div>
                </article>
              ))}
            </div>
          )}
          {(briefing.data.suggestedCassQueries?.length ?? 0) > 0 && (
            <details>
              <summary>Suggested session searches</summary>
              {briefing.data.suggestedCassQueries?.map((query) => (
                <p key={query} className="mono">
                  {query}
                </p>
              ))}
            </details>
          )}

          {relevantRules.length + antiPatterns.length > 0 && (
            <form onSubmit={recordOutcome} style={{ marginTop: 16 }}>
              <h4>Record task outcome</h4>
              <p className="muted">
                Select only the rules and warnings you used. Feedback updates
                their usefulness for future tasks.
              </p>
              <div className="form-row">
                <label>
                  Task outcome
                  <select
                    className="select-input"
                    value={outcomeStatus}
                    disabled={feedbackSubmitted}
                    onChange={(event) =>
                      setOutcomeStatus(event.target.value as OutcomeStatus)
                    }
                  >
                    <option value="success">Success</option>
                    <option value="failure">Failure</option>
                    <option value="partial">Partial success</option>
                  </select>
                </label>
                <span>{selectedIds.length} selected</span>
                <button
                  className="primary-button"
                  type="submit"
                  disabled={
                    busy ||
                    selectedIds.length === 0 ||
                    outcomeMutation.isSuccess
                  }
                >
                  {outcomeMutation.isPending
                    ? "Recording outcome..."
                    : outcomeMutation.isError
                      ? "Retry outcome"
                      : "Record outcome"}
                </button>
              </div>
              {outcomeMutation.error && (
                <div role="alert" className="error-text">
                  <p>{outcomeMutation.error.message}</p>
                  <p>
                    Retry this outcome to finish recording it without counting
                    it twice.
                  </p>
                </div>
              )}
              {receipt && (
                <div aria-live="polite">
                  <p>{outcomeMessage(receipt)}</p>
                  {(receipt.missing?.length ?? 0) > 0 && (
                    <p className="muted">
                      Rules not found: {receipt.missing?.join(", ")}
                    </p>
                  )}
                </div>
              )}
            </form>
          )}
        </section>
      )}

      {statsQuery.error && (
        <p role="alert" className="error-text">
          Playbook statistics: {statsQuery.error.message}
        </p>
      )}
      <div className="grid grid--3" style={{ marginBottom: 16 }}>
        <div className="card">
          <div className="card__header">
            <h3>Total Playbook Rules</h3>
            <StatusPill tone={stats ? "positive" : "muted"}>
              {stats?.total ?? "—"}
            </StatusPill>
          </div>
          <p className="muted">
            Active: {stats?.byState?.["active"] ?? "—"} · Pending:{" "}
            {stats?.byState?.["pending"] ?? "—"}
            {" · "}Deprecated: {stats?.byState?.["deprecated"] ?? "—"}
          </p>
        </div>
        <div className="card">
          <h3>Breakdown by Kind</h3>
          <p className="muted">
            Rules: {stats?.byKind?.["rule"] ?? "—"} · Anti-patterns:{" "}
            {stats?.byKind?.["anti-pattern"] ?? "—"}
            {" · "}Procedures: {stats?.byKind?.["procedure"] ?? "—"}
          </p>
        </div>
        <div className="card">
          <div className="card__header">
            <h3>Rule Freshness</h3>
            <StatusPill
              tone={stats && stats.atRiskCount === 0 ? "positive" : "muted"}
            >
              {stats?.atRiskCount ?? "—"} at risk
            </StatusPill>
          </div>
          <p className="muted">Stale rules: {stats?.staleCount ?? "—"}</p>
        </div>
      </div>

      <section className="card">
        <div className="card__header">
          <h3>Playbook Rules</h3>
          <div className="form-row">
            <select
              value={kindFilter}
              onChange={(event) => setKindFilter(event.target.value)}
              aria-label="Filter rules by kind"
            >
              <option value="">All kinds</option>
              <option value="rule">Rules</option>
              <option value="anti-pattern">Anti-patterns</option>
              <option value="procedure">Procedures</option>
            </select>
            <StatusPill tone="muted">
              {rulesQuery.data ? `${rules.length} entries` : "—"}
            </StatusPill>
          </div>
        </div>
        {rulesQuery.isLoading ? (
          <p className="muted">Loading playbook rules...</p>
        ) : rulesQuery.error ? (
          <p role="alert" className="error-text">
            Playbook rules: {rulesQuery.error.message}
          </p>
        ) : rules.length > 0 ? (
          <div className="table">
            <div className="table__row table__row--header">
              <span>ID</span>
              <span>Kind</span>
              <span>Category</span>
              <span>Rule</span>
              <span>State</span>
              <span>Score</span>
            </div>
            {rules.map((rule) => (
              <div key={rule.id} className="table__row">
                <span className="mono">{rule.id}</span>
                <span>
                  <StatusPill
                    tone={rule.kind === "anti-pattern" ? "warning" : "muted"}
                  >
                    {rule.kind ?? "—"}
                  </StatusPill>
                </span>
                <span className="muted">
                  {rule.category ?? rule.scope ?? "general"}
                </span>
                <span>{rule.text}</span>
                <span>
                  <StatusPill
                    tone={rule.state === "active" ? "positive" : "muted"}
                  >
                    {rule.state ?? "—"}
                  </StatusPill>
                </span>
                <span className="mono">
                  {rule.score !== undefined
                    ? rule.score.toFixed(2)
                    : "+" +
                      (rule.helpfulCount ?? 0) +
                      "/-" +
                      (rule.harmfulCount ?? 0)}
                </span>
              </div>
            ))}
          </div>
        ) : (
          <p className="muted">No playbook rules match this filter.</p>
        )}
      </section>
    </div>
  );
}
