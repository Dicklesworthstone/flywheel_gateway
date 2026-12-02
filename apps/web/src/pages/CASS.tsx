/**
 * CASS Page - Search prior agent sessions and inspect the original conversation.
 */

import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { type FormEvent, useRef, useState } from "react";
import { StatusPill } from "../components/ui/StatusPill";

type SearchMode = "lexical" | "semantic" | "hybrid";

interface CassSearchResult {
  file?: string;
  source_path?: string;
  line?: number;
  line_number?: number;
  content?: string;
  snippet?: string;
  agent?: string;
  workspace?: string;
  score?: number;
}

interface CassSearchResponse {
  data: {
    results?: CassSearchResult[];
    hits?: CassSearchResult[];
    total?: number;
    totalMatches?: number;
    count: number;
    query: string;
    mode?: string;
    limit: number;
    offset: number;
    hitsClamped?: boolean;
  };
}

interface CassHealthResponse {
  data: {
    available: boolean;
    healthy: boolean;
    latencyMs?: number;
    error?: string;
    timestamp?: string;
  };
}

interface CassViewResponse {
  data: {
    file?: string;
    path?: string;
    lineNumber?: number;
    content?: string;
    contextBefore?: string[];
    contextAfter?: string[];
    lines?: Array<{ line: number; content: string }>;
  };
}

interface CassExpandResponse {
  data: {
    path: string;
    targetLine: number;
    messages: Array<{
      lineNumber: number;
      role: string;
      content: string;
      timestamp?: number;
    }>;
    totalMessages?: number;
  };
}

interface SearchCriteria {
  query: string;
  mode: SearchMode;
  limit: number;
  agent?: string;
  workspace?: string;
  days?: number;
  since?: string;
  until?: string;
}

interface SubmittedSearch extends SearchCriteria {
  id: number;
}

interface SelectedMatch {
  searchId: number;
  kind: "view" | "expand";
  file: string;
  line: number;
}

type ViewerResult =
  | {
      kind: "view";
      file: string;
      targetLine: number;
      lines: Array<{ line: number; content: string }>;
    }
  | { kind: "expand"; data: CassExpandResponse["data"] };

function responseError(body: unknown, status: number): Error {
  if (body && typeof body === "object" && "error" in body) {
    const error = body.error;
    if (typeof error === "string") return new Error(error);
    if (
      error &&
      typeof error === "object" &&
      "message" in error &&
      typeof error.message === "string"
    )
      return new Error(error.message);
  }
  return new Error(`HTTP ${status}`);
}

async function fetchJson<T>(url: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(`/api${url}`, { signal });
  const body: unknown = await response.json();
  if (!response.ok) throw responseError(body, response.status);
  return body as T;
}

async function fetchHealth(signal: AbortSignal): Promise<CassHealthResponse> {
  const response = await fetch("/api/cass/health", { signal });
  const body = (await response.json()) as CassHealthResponse;
  // A degraded health response is useful status data, not a failed search.
  if (
    response.ok ||
    (response.status === 503 &&
      typeof body.data?.available === "boolean" &&
      typeof body.data?.healthy === "boolean")
  )
    return body;
  throw responseError(body, response.status);
}

function pageResults(page: CassSearchResponse): CassSearchResult[] {
  return page.data.results ?? page.data.hits ?? [];
}

function resultLocation(result: CassSearchResult) {
  return {
    file: result.file ?? result.source_path ?? "",
    line: result.line ?? result.line_number ?? 0,
  };
}

function viewLines(data: CassViewResponse["data"]) {
  if (Array.isArray(data.lines)) return data.lines;
  const line = data.lineNumber ?? 1;
  const before = data.contextBefore ?? [];
  const start = Math.max(1, line - before.length);
  return [
    ...before.map((content, index) => ({ line: start + index, content })),
    { line, content: data.content ?? "" },
    ...(data.contextAfter ?? []).map((content, index) => ({
      line: line + index + 1,
      content,
    })),
  ];
}

function SearchResultRow({
  result,
  onOpen,
}: {
  result: CassSearchResult;
  onOpen: (kind: SelectedMatch["kind"], file: string, line: number) => void;
}) {
  const { file, line } = resultLocation(result);
  const canOpen = Boolean(file) && Number.isInteger(line) && line > 0;
  return (
    <div className="table__row">
      <span>
        <button
          className="ghost-button mono"
          type="button"
          aria-label={`View ${file}:${line}`}
          title={file}
          disabled={!canOpen}
          onClick={() => onOpen("view", file, line)}
        >
          {file.split("/").slice(-2).join("/") || "Unknown session"}:{line}
        </button>
        <button
          className="ghost-button"
          type="button"
          aria-label={`Expand ${file}:${line}`}
          disabled={!canOpen}
          onClick={() => onOpen("expand", file, line)}
        >
          Expand
        </button>
        {result.workspace && (
          <small className="muted" style={{ display: "block" }}>
            {result.workspace}
          </small>
        )}
      </span>
      <span>{result.agent ?? "—"}</span>
      <span className="result-text">
        {(result.content ?? result.snippet ?? "").slice(0, 300)}
      </span>
      <span className="muted">{result.score?.toFixed(2) ?? "—"}</span>
    </div>
  );
}

function SessionContent({ result }: { result: ViewerResult }) {
  if (result.kind === "expand") {
    const data = result.data;
    return (
      <>
        <h3>Conversation around line {data.targetLine}</h3>
        <p className="mono">{data.path}</p>
        <p className="muted">{data.messages.length} messages shown</p>
        {data.messages.length === 0 && (
          <p className="muted">No surrounding messages were returned.</p>
        )}
        <div className="result-list">
          {data.messages.map((message) => (
            <div
              key={`${message.lineNumber}:${message.role}`}
              className="result-item"
            >
              <StatusPill
                tone={
                  message.lineNumber === data.targetLine ? "positive" : "info"
                }
              >
                L{message.lineNumber} · {message.role}
              </StatusPill>
              <pre className="result-text" style={{ whiteSpace: "pre-wrap" }}>
                {message.content}
              </pre>
            </div>
          ))}
        </div>
      </>
    );
  }
  return (
    <>
      <h3>Session at line {result.targetLine}</h3>
      <p className="mono">{result.file}</p>
      <div className="code-block">
        {result.lines.map((line) => (
          <div
            key={line.line}
            className="code-line"
            aria-current={line.line === result.targetLine ? "true" : undefined}
          >
            <span className="code-line__number">{line.line}</span>
            <pre style={{ display: "inline", whiteSpace: "pre-wrap" }}>
              {line.content}
            </pre>
          </div>
        ))}
      </div>
    </>
  );
}

export function CASSPage() {
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<SearchMode>("lexical");
  const [agent, setAgent] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [limit, setLimit] = useState(20);
  const [timeRange, setTimeRange] = useState("all");
  const [sinceDate, setSinceDate] = useState("");
  const [untilDate, setUntilDate] = useState("");
  const [submitted, setSubmitted] = useState<SubmittedSearch | null>(null);
  const [selected, setSelected] = useState<SelectedMatch | null>(null);
  const nextSearchId = useRef(0);
  const invalidDates =
    timeRange === "custom" && sinceDate && untilDate && sinceDate > untilDate;
  const validForm =
    query.trim().length > 0 &&
    Number.isInteger(limit) &&
    limit >= 1 &&
    limit <= 100 &&
    !invalidDates;

  const health = useQuery({
    queryKey: ["cass", "health"],
    queryFn: ({ signal }) => fetchHealth(signal),
    staleTime: 30_000,
    retry: false,
  });

  const search = useInfiniteQuery({
    queryKey: ["cass", "search", submitted],
    enabled: submitted !== null,
    initialPageParam: 0,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: async ({ pageParam, signal }) => {
      if (!submitted) throw new Error("Submit a search first");
      const params = new URLSearchParams({
        q: submitted.query,
        mode: submitted.mode,
        limit: String(submitted.limit),
        offset: String(pageParam),
      });
      for (const key of [
        "agent",
        "workspace",
        "days",
        "since",
        "until",
      ] as const) {
        const value = submitted[key];
        if (value !== undefined) params.set(key, String(value));
      }
      const page = await fetchJson<CassSearchResponse>(
        `/cass/search?${params}`,
        signal,
      );
      if (page.data.offset !== pageParam) {
        throw new Error(
          "CASS returned a different page than requested. Run the search again.",
        );
      }
      return page;
    },
    getNextPageParam: (lastPage) => {
      const count = pageResults(lastPage).length;
      const nextOffset = lastPage.data.offset + count;
      const total =
        lastPage.data.totalMatches ??
        lastPage.data.total ??
        lastPage.data.count;
      return count > 0 && nextOffset < total ? nextOffset : undefined;
    },
  });

  const viewer = useQuery({
    queryKey: ["cass", "session", selected],
    enabled: selected !== null,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }): Promise<ViewerResult> => {
      if (!selected) throw new Error("Choose a session first");
      const path = encodeURIComponent(selected.file);
      if (selected.kind === "expand") {
        const response = await fetchJson<CassExpandResponse>(
          `/cass/expand/${path}?line=${selected.line}&context=3`,
          signal,
        );
        return { kind: "expand", data: response.data };
      }
      const response = await fetchJson<CassViewResponse>(
        `/cass/view/${path}?line=${selected.line}&context=10`,
        signal,
      );
      return {
        kind: "view",
        file: response.data.file ?? response.data.path ?? selected.file,
        targetLine: response.data.lineNumber ?? selected.line,
        lines: viewLines(response.data),
      };
    },
  });

  function submitSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!validForm || (search.isFetching && !search.isFetchingNextPage)) return;
    setSelected(null);
    setSubmitted({
      id: ++nextSearchId.current,
      query: query.trim(),
      mode,
      limit,
      ...(agent.trim() && { agent: agent.trim() }),
      ...(workspace.trim() && { workspace: workspace.trim() }),
      ...(timeRange !== "all" &&
        timeRange !== "custom" && { days: Number(timeRange) }),
      ...(timeRange === "custom" &&
        sinceDate && { since: `${sinceDate}T00:00:00.000Z` }),
      ...(timeRange === "custom" &&
        untilDate && { until: `${untilDate}T23:59:59.999Z` }),
    });
  }

  const pages = search.data?.pages ?? [];
  // An index can change between pages; avoid rendering the same match twice.
  const matches = new Map<string, CassSearchResult>();
  for (const page of pages) {
    for (const result of pageResults(page)) {
      const { file, line } = resultLocation(result);
      matches.set(`${file}:${line}:${result.agent ?? ""}`, result);
    }
  }
  const lastPage = pages.at(-1)?.data;
  const total =
    lastPage?.totalMatches ?? lastPage?.total ?? lastPage?.count ?? 0;
  const status = health.data?.data;
  const healthLabel = health.isPending
    ? "Checking CASS"
    : health.isError
      ? "Status unknown"
      : !status?.available
        ? "Unavailable"
        : status.healthy
          ? "Ready"
          : "Degraded";

  return (
    <div className="page">
      <div className="page__header">
        <h2>Session Search</h2>
        <StatusPill tone={status?.healthy ? "positive" : "warning"}>
          {healthLabel}
        </StatusPill>
      </div>
      {health.isError && (
        <p className="error-text" role="alert">
          CASS health: {health.error.message}
        </p>
      )}
      {status?.error && (
        <p className="error-text" role="alert">
          {status.error}
        </p>
      )}
      {status?.latencyMs !== undefined && (
        <p className="muted">Health check latency: {status.latencyMs} ms</p>
      )}

      <form
        className="card"
        style={{ marginBottom: 16 }}
        onSubmit={submitSearch}
      >
        <h3>Search prior sessions</h3>
        <div className="form-row">
          <label htmlFor="cass-query">
            Search query
            <input
              id="cass-query"
              className="text-input"
              type="text"
              value={query}
              placeholder="Search sessions, code, and conversations"
              required
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          <label htmlFor="cass-mode">
            Search mode
            <select
              id="cass-mode"
              className="select-input"
              value={mode}
              onChange={(event) => setMode(event.target.value as SearchMode)}
            >
              <option value="lexical">Lexical</option>
              <option value="semantic">Semantic</option>
              <option value="hybrid">Hybrid</option>
            </select>
          </label>
          <label htmlFor="cass-limit">
            Results per page
            <input
              id="cass-limit"
              className="text-input text-input--small"
              type="number"
              min={1}
              max={100}
              required
              value={limit}
              onChange={(event) => setLimit(Number(event.target.value))}
            />
          </label>
        </div>
        <div className="form-row">
          <label htmlFor="cass-agent">
            Agent filter
            <input
              id="cass-agent"
              className="text-input"
              type="text"
              value={agent}
              placeholder="All agents"
              onChange={(event) => setAgent(event.target.value)}
            />
          </label>
          <label htmlFor="cass-workspace">
            Project directory
            <input
              id="cass-workspace"
              className="text-input"
              type="text"
              value={workspace}
              placeholder="All projects"
              onChange={(event) => setWorkspace(event.target.value)}
            />
          </label>
          <label htmlFor="cass-time">
            Date range
            <select
              id="cass-time"
              className="select-input"
              value={timeRange}
              onChange={(event) => setTimeRange(event.target.value)}
            >
              <option value="all">All dates</option>
              <option value="7">Last 7 days</option>
              <option value="30">Last 30 days</option>
              <option value="90">Last 90 days</option>
              <option value="custom">Custom dates</option>
            </select>
          </label>
          {timeRange === "custom" && (
            <>
              <label htmlFor="cass-since">
                From date (UTC)
                <input
                  id="cass-since"
                  className="text-input"
                  type="date"
                  value={sinceDate}
                  onChange={(event) => setSinceDate(event.target.value)}
                />
              </label>
              <label htmlFor="cass-until">
                Through date (UTC)
                <input
                  id="cass-until"
                  className="text-input"
                  type="date"
                  value={untilDate}
                  onChange={(event) => setUntilDate(event.target.value)}
                />
              </label>
            </>
          )}
        </div>
        {invalidDates && (
          <p className="error-text" role="alert">
            The end date must be on or after the start date.
          </p>
        )}
        <button
          className="primary-button"
          type="submit"
          disabled={
            !validForm || (search.isFetching && !search.isFetchingNextPage)
          }
        >
          {search.isFetching && !search.isFetchingNextPage
            ? "Searching..."
            : "Search"}
        </button>
      </form>

      {submitted && search.isPending && (
        <output>Searching prior sessions...</output>
      )}
      {submitted && search.isError && !search.data && (
        <div role="alert" className="error-text">
          <p>Search failed: {search.error.message}</p>
          <button
            type="button"
            className="ghost-button"
            onClick={() => void search.refetch()}
          >
            Retry search
          </button>
        </div>
      )}
      {submitted && search.data && (
        <section className="card" aria-label="Search results">
          <div className="card__header">
            <h3>Results for: {submitted.query}</h3>
            <StatusPill tone="muted">
              {matches.size} of {total} matches ({submitted.mode})
            </StatusPill>
          </div>
          <p className="muted">
            {submitted.workspace
              ? `Project: ${submitted.workspace}`
              : "All projects"}
            {submitted.agent ? ` · Agent: ${submitted.agent}` : ""}
            {submitted.days ? ` · Last ${submitted.days} days` : ""}
            {submitted.since
              ? ` · From ${submitted.since.slice(0, 10)} UTC`
              : ""}
            {submitted.until
              ? ` · Through ${submitted.until.slice(0, 10)} UTC`
              : ""}
          </p>
          {matches.size === 0 && (
            <p className="muted">
              No matching sessions found. Try a broader query or date range.
            </p>
          )}
          {matches.size > 0 && (
            <div className="table">
              <div className="table__row table__row--header">
                <span>Location / project</span>
                <span>Agent</span>
                <span>Content</span>
                <span>Score</span>
              </div>
              {[...matches.entries()].map(([key, result]) => (
                <SearchResultRow
                  key={key}
                  result={result}
                  onOpen={(kind, file, line) =>
                    setSelected({ searchId: submitted.id, kind, file, line })
                  }
                />
              ))}
            </div>
          )}
          {pages.some((page) => page.data.hitsClamped) && (
            <p className="muted">
              CASS limited this response size. Load more to continue.
            </p>
          )}
          {search.isFetchNextPageError && (
            <p role="alert" className="error-text">
              More results could not be loaded: {search.error?.message}
            </p>
          )}
          {search.hasNextPage && (
            <button
              type="button"
              className="ghost-button"
              disabled={search.isFetching}
              onClick={() =>
                void search.fetchNextPage({ cancelRefetch: false })
              }
            >
              {search.isFetchingNextPage
                ? "Loading more..."
                : search.isFetchNextPageError
                  ? "Retry loading more"
                  : "Load more"}
            </button>
          )}
        </section>
      )}

      {selected && (
        <section
          className="card"
          aria-label="Session details"
          style={{ marginTop: 16 }}
        >
          <div className="card__header">
            <p className="mono">
              {selected.file}:{selected.line}
            </p>
            <button
              className="ghost-button"
              type="button"
              onClick={() => setSelected(null)}
            >
              Close session
            </button>
          </div>
          {viewer.isPending && (
            <output>
              Loading{" "}
              {selected.kind === "expand"
                ? "conversation context"
                : "session content"}
              ...
            </output>
          )}
          {viewer.isError && (
            <div role="alert" className="error-text">
              <p>
                Unable to {selected.kind === "expand" ? "expand" : "view"}{" "}
                session: {viewer.error.message}
              </p>
              <button
                className="ghost-button"
                type="button"
                onClick={() => void viewer.refetch()}
              >
                Retry session
              </button>
            </div>
          )}
          {viewer.data && <SessionContent result={viewer.data} />}
        </section>
      )}
    </div>
  );
}
