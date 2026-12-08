import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useUiStore } from "../stores/ui";

interface SearchHit {
  id: string;
  agentId: string;
  snippet: string;
  timestamp: string;
  isError: boolean;
  type?: string;
  streamType?: string;
}

interface SearchPage {
  data: SearchHit[];
  hasMore: boolean;
  nextCursor?: string;
}

interface SearchInput {
  q: string;
  agentId?: string;
  errorsOnly: boolean;
  from?: string;
  to?: string;
}

const INVALID_PAGE =
  "The gateway returned an invalid search page. Refresh search to start again.";

function readSearchPage(
  value: unknown,
  input: SearchInput,
  cursor: string,
): SearchPage {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(INVALID_PAGE);
  const page = value as Record<string, unknown>;
  if (
    !Array.isArray(page["data"]) ||
    page["data"].length > 20 ||
    typeof page["hasMore"] !== "boolean"
  )
    throw new Error(INVALID_PAGE);
  const next = page["nextCursor"];
  if (
    page["hasMore"] &&
    (typeof next !== "string" || !next || next.length > 4096 || next === cursor)
  )
    throw new Error(INVALID_PAGE);
  const ids = new Set<string>();
  for (const value of page["data"]) {
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error(INVALID_PAGE);
    const hit = value as Record<string, unknown>;
    if (
      typeof hit["id"] !== "string" ||
      !hit["id"] ||
      ids.has(hit["id"]) ||
      typeof hit["agentId"] !== "string" ||
      !hit["agentId"] ||
      (input.agentId !== undefined && hit["agentId"] !== input.agentId) ||
      typeof hit["snippet"] !== "string" ||
      typeof hit["timestamp"] !== "string" ||
      !Number.isFinite(Date.parse(hit["timestamp"])) ||
      typeof hit["isError"] !== "boolean" ||
      (input.errorsOnly && !hit["isError"])
    )
      throw new Error(INVALID_PAGE);
    ids.add(hit["id"]);
  }
  return {
    data: page["data"] as SearchHit[],
    hasMore: page["hasMore"],
    ...(page["hasMore"] && { nextCursor: next as string }),
  };
}

export function AgentOutputSearch({ agentId }: { agentId?: string }) {
  const globalSearch = agentId === undefined;
  const mockMode = useUiStore((state) => state.mockMode);
  const client = useQueryClient();
  const [input, setInput] = useState<SearchInput | null>(null);
  const [validation, setValidation] = useState("");
  const queryKey = [
    "agents",
    "retained-output-search",
    agentId,
    input,
    mockMode,
  ] as const;
  const search = useInfiniteQuery({
    queryKey,
    enabled: !mockMode && Boolean(input && (globalSearch || agentId)),
    initialPageParam: "",
    queryFn: async ({ pageParam, signal }): Promise<SearchPage> => {
      if (!input) throw new Error("Enter a search query first.");
      const params = new URLSearchParams({ q: input.q, limit: "20" });
      const selectedAgent = globalSearch ? input.agentId : agentId;
      if (selectedAgent) params.set("agentId", selectedAgent);
      if (input.errorsOnly) params.set("errorsOnly", "true");
      if (input.from) params.set("from", input.from);
      if (input.to) params.set("to", input.to);
      if (pageParam) params.set("cursor", pageParam);
      const response = await fetch(`/api/search/outputs/stream?${params}`, {
        signal,
      });
      if (!response.ok)
        throw new Error(`Output search failed (HTTP ${response.status}).`);
      return readSearchPage(
        await response.json(),
        {
          ...input,
          ...(selectedAgent && { agentId: selectedAgent }),
        },
        pageParam,
      );
    },
    getNextPageParam: (page, _pages, _param, params) =>
      page.hasMore && page.nextCursor && !params.includes(page.nextCursor)
        ? page.nextCursor
        : undefined,
    maxPages: 10,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const hits = !mockMode
    ? (search.data?.pages.flatMap((page) => page.data) ?? [])
    : [];
  const lastPage = search.data?.pages.at(-1);
  const repeatedCursor = Boolean(
    lastPage?.hasMore &&
      lastPage.nextCursor &&
      search.data?.pageParams.includes(lastPage.nextCursor),
  );
  const refresh = () => void client.resetQueries({ queryKey, exact: true });
  return (
    <section
      aria-label={
        globalSearch ? "Global agent output search" : "Agent output search"
      }
    >
      {globalSearch && (
        <p className="muted">
          Find text across live and saved sessions, including agents outside the
          current inventory page. Results contain only output still retained by
          the gateway.
        </p>
      )}
      {mockMode && (
        <p>Connect to the live gateway to search retained output.</p>
      )}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (mockMode || (!globalSearch && !agentId)) return;
          const form = new FormData(event.currentTarget);
          const q = String(form.get("query") ?? "").trim();
          const selectedAgent = globalSearch
            ? String(form.get("agentId") ?? "").trim()
            : agentId;
          const from = String(form.get("from") ?? "");
          const to = String(form.get("to") ?? "");
          if (!q) {
            setValidation("Enter the text to find in retained output.");
            return;
          }
          if (
            (from && !Number.isFinite(Date.parse(from))) ||
            (to && !Number.isFinite(Date.parse(to))) ||
            (from && to && Date.parse(from) > Date.parse(to))
          ) {
            setValidation(
              "Choose a valid time range with the start before the end.",
            );
            return;
          }
          const submitted: SearchInput = {
            q,
            errorsOnly: form.get("errorsOnly") === "on",
            ...(selectedAgent && { agentId: selectedAgent }),
            ...(from && { from: new Date(from).toISOString() }),
            ...(to && { to: new Date(to).toISOString() }),
          };
          setValidation("");
          if (JSON.stringify(submitted) === JSON.stringify(input)) refresh();
          else setInput(submitted);
        }}
      >
        <fieldset
          disabled={mockMode || (!globalSearch && !agentId)}
          style={{ border: 0, padding: 0 }}
        >
          <input
            name="query"
            required
            type="search"
            maxLength={160}
            aria-label={
              globalSearch ? "Search all agent output" : "Search agent output"
            }
            placeholder="Search retained output"
          />
          {globalSearch && (
            <label>
              Agent ID (optional)
              <input name="agentId" maxLength={256} placeholder="All agents" />
            </label>
          )}
          <label>
            <input name="errorsOnly" type="checkbox" /> Errors only
          </label>
          <label>
            From <input name="from" type="datetime-local" />
          </label>
          <label>
            To <input name="to" type="datetime-local" />
          </label>
          <button type="submit">
            {globalSearch ? "Search All Output" : "Search Output"}
          </button>
        </fieldset>
      </form>
      {validation && <p role="alert">{validation}</p>}
      {input && !mockMode && (
        <div
          style={{
            display: "flex",
            gap: 8,
            alignItems: "center",
            marginTop: 8,
          }}
        >
          <span>
            Matches for “{input.q}”
            {input.agentId ? ` in ${input.agentId}` : " across all agents"},
            newest first.
          </span>
          <button type="button" disabled={search.isFetching} onClick={refresh}>
            Refresh search
          </button>
        </div>
      )}
      {input && search.isLoading && !mockMode && (
        <p role="status">Searching output…</p>
      )}
      {search.error && !mockMode && <p role="alert">{search.error.message}</p>}
      {repeatedCursor && !mockMode && (
        <p role="alert">
          The gateway repeated a search cursor. Refresh search to start again.
        </p>
      )}
      {input &&
        search.isSuccess &&
        hits.length === 0 &&
        !mockMode &&
        !search.hasNextPage &&
        !repeatedCursor && (
          <p role="status">No retained output matches “{input.q}”.</p>
        )}
      {hits.length > 0 && (
        <ul aria-label="Matching output">
          {hits.map((hit) => (
            <li key={hit.id}>
              <time dateTime={hit.timestamp}>
                {new Date(hit.timestamp).toLocaleString()}
              </time>
              {globalSearch && (
                <>
                  {" "}
                  · <code>{hit.agentId}</code>
                </>
              )}
              {hit.isError && " · Error"}
              <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                {hit.snippet}
              </pre>
            </li>
          ))}
        </ul>
      )}
      {search.hasNextPage && !mockMode && (
        <button
          type="button"
          disabled={search.isFetching}
          onClick={() => void search.fetchNextPage()}
        >
          {search.isFetchingNextPage
            ? "Loading older matches…"
            : search.isFetchNextPageError
              ? "Retry older matches"
              : "Show older matches"}
        </button>
      )}
      {input && !mockMode && (
        <p className="muted">
          Search keeps up to 200 loaded excerpts. Refresh starts a new search
          with the latest retained output.
        </p>
      )}
    </section>
  );
}
