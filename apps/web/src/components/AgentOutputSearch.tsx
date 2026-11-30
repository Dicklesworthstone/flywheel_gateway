import { useInfiniteQuery } from "@tanstack/react-query";
import { useState } from "react";

interface SearchPage {
  data: { id: string; snippet: string; timestamp: string; isError: boolean }[];
  nextCursor?: string;
}

export function AgentOutputSearch({ agentId }: { agentId: string }) {
  const [query, setQuery] = useState("");
  const search = useInfiniteQuery({
    queryKey: ["agents", "retained-output-search", agentId, query],
    enabled: Boolean(agentId && query),
    initialPageParam: "",
    queryFn: async ({ pageParam, signal }): Promise<SearchPage> => {
      const params = new URLSearchParams({ agentId, q: query, limit: "20" });
      if (pageParam) params.set("cursor", pageParam);
      const response = await fetch(`/api/search/outputs/stream?${params}`, {
        signal,
      });
      if (!response.ok)
        throw new Error(`Output search failed (HTTP ${response.status}).`);
      return response.json();
    },
    getNextPageParam: (page) => page.nextCursor,
    retry: false,
  });
  const hits = search.data?.pages.flatMap((page) => page.data) ?? [];
  return (
    <section aria-label="Agent output search">
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const term = String(new FormData(event.currentTarget).get("query") ?? "").trim();
          if (!agentId || !term) return;
          if (term === query) void search.refetch();
          else setQuery(term);
        }}
      >
        <input
          name="query"
          required
          type="search"
          maxLength={160}
          aria-label="Search agent output"
          placeholder="Search retained output"
        />
        <button type="submit" disabled={!agentId}>
          Search Output
        </button>
      </form>
      {query && search.isLoading && <p role="status">Searching output…</p>}
      {search.error && <p role="alert">{search.error.message}</p>}
      {query && search.isSuccess && hits.length === 0 && (
        <p role="status">No retained output matches “{query}”.</p>
      )}
      {hits.length > 0 && (
        <ul aria-label="Matching output">
          {hits.map((hit) => (
            <li key={hit.id}>
              <time dateTime={hit.timestamp}>
                {new Date(hit.timestamp).toLocaleTimeString()}
              </time>
              {hit.isError && " · Error"}
              <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                {hit.snippet}
              </pre>
            </li>
          ))}
        </ul>
      )}
      {search.hasNextPage && (
        <button
          type="button"
          disabled={search.isFetchingNextPage}
          onClick={() => void search.fetchNextPage()}
        >
          Show older matches
        </button>
      )}
    </section>
  );
}
