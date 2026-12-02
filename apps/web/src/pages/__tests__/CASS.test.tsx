import { afterEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { CASSPage } from "../CASS";

try {
  GlobalRegistrator.register();
} catch {
  /* Shared web test DOM. */
}
const { act, cleanup, fireEvent, render } = await import(
  "@testing-library/react"
);
const originalFetch = globalThis.fetch;
const clients = new Set<QueryClient>();

const sourcePath = "/sessions/a project/literal%2F你好.jsonl";
const hits = [
  {
    file: sourcePath,
    line: 12,
    content: "First prior solution",
    agent: "claude_code",
    workspace: "/work/project",
    score: 1.5,
  },
  {
    file: "/sessions/second.jsonl",
    line: 30,
    content: "Second prior solution",
    agent: "codex",
    workspace: "/work/project",
    score: 1.2,
  },
  {
    file: "/sessions/third.jsonl",
    line: 42,
    content: "Third prior solution",
    agent: "claude_code",
    workspace: "/work/project",
    score: 1.1,
  },
];

function response(data: unknown, status = 200) {
  return new Response(JSON.stringify({ data }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
function failure(message: string, status = 503) {
  return new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
function deferredResponse() {
  let resolve: (value: Response) => void = () => {};
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function settleDeferred(
  pending: ReturnType<typeof deferredResponse>,
  value: Response,
) {
  await act(async () => {
    pending.resolve(value);
    await pending.promise;
    // Drain the fetch/json and React Query notification work before asserting
    // that an obsolete response did not replace the currently selected data.
    await new Promise<void>((done) => setTimeout(done, 0));
  });
}

function connect(
  override?: (url: URL) => Response | undefined | Promise<Response | undefined>,
) {
  const requests: URL[] = [];
  globalThis.fetch = mock(async (input: string | URL | Request) => {
    const url = new URL(String(input), "http://localhost");
    requests.push(url);
    const overridden = await override?.(url);
    if (overridden) return overridden;
    if (url.pathname === "/api/cass/health")
      return response({ available: true, healthy: true, latencyMs: 5 });
    if (url.pathname === "/api/cass/search") {
      const offset = Number(url.searchParams.get("offset"));
      const limit = Number(url.searchParams.get("limit"));
      const results = hits.slice(offset, offset + limit);
      return response({
        results,
        count: results.length,
        totalMatches: hits.length,
        limit,
        offset,
        query: url.searchParams.get("q"),
      });
    }
    if (url.pathname.startsWith("/api/cass/view/")) {
      return response({
        path: decodeURIComponent(url.pathname.slice("/api/cass/view/".length)),
        lineNumber: Number(url.searchParams.get("line")),
        lines: [
          { line: 11, content: "Before the match" },
          { line: 12, content: "Full session content" },
        ],
      });
    }
    if (url.pathname.startsWith("/api/cass/expand/")) {
      return response({
        path: decodeURIComponent(
          url.pathname.slice("/api/cass/expand/".length),
        ),
        targetLine: Number(url.searchParams.get("line")),
        messages: [
          {
            lineNumber: 12,
            role: "assistant",
            content: "Surrounding conversation answer",
          },
        ],
        totalMessages: 15,
      });
    }
    throw new Error(`Unexpected request: ${url}`);
  }) as unknown as typeof fetch;
  return requests;
}

function renderSearch() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  });
  clients.add(client);
  return render(
    <QueryClientProvider client={client}>
      <CASSPage />
    </QueryClientProvider>,
  );
}
async function searchFor(
  view: ReturnType<typeof renderSearch>,
  query = "migration lock",
  limit = "2",
) {
  fireEvent.change(view.getByLabelText("Search query"), {
    target: { value: query },
  });
  fireEvent.change(view.getByLabelText("Results per page"), {
    target: { value: limit },
  });
  fireEvent.click(view.getByRole("button", { name: "Search" }));
  await view.findByRole("region", { name: "Search results" });
}
function searchRequests(requests: URL[]) {
  return requests.filter((url) => url.pathname === "/api/cass/search");
}

afterEach(() => {
  cleanup();
  for (const client of clients) client.clear();
  clients.clear();
  globalThis.fetch = originalFetch;
});

describe("CASS session search workflow", () => {
  test("loads more within the original query, mode, project, agent and date scope", async () => {
    const requests = connect();
    const view = renderSearch();
    fireEvent.change(view.getByLabelText("Project directory"), {
      target: { value: " /work/project " },
    });
    fireEvent.change(view.getByLabelText("Agent filter"), {
      target: { value: " claude_code " },
    });
    fireEvent.change(view.getByLabelText("Search mode"), {
      target: { value: "hybrid" },
    });
    fireEvent.change(view.getByLabelText("Date range"), {
      target: { value: "30" },
    });
    await searchFor(view, " migration lock ");
    await view.findByText("2 of 3 matches (hybrid)");

    // Edits describe the next search; they must never change this one's next page.
    fireEvent.change(view.getByLabelText("Search query"), {
      target: { value: "different work" },
    });
    fireEvent.change(view.getByLabelText("Project directory"), {
      target: { value: "/different" },
    });
    fireEvent.change(view.getByLabelText("Agent filter"), {
      target: { value: "codex" },
    });
    fireEvent.change(view.getByLabelText("Search mode"), {
      target: { value: "semantic" },
    });
    fireEvent.change(view.getByLabelText("Results per page"), {
      target: { value: "50" },
    });
    fireEvent.change(view.getByLabelText("Date range"), {
      target: { value: "7" },
    });
    fireEvent.click(view.getByRole("button", { name: "Load more" }));
    await view.findByText("Third prior solution");
    expect(view.getByText("First prior solution")).toBeTruthy();
    expect(view.getByText("3 of 3 matches (hybrid)")).toBeTruthy();
    expect(view.queryByRole("button", { name: "Load more" })).toBeNull();
    const sent = searchRequests(requests).map((url) =>
      Object.fromEntries(url.searchParams),
    );
    expect(sent).toEqual([
      {
        q: "migration lock",
        mode: "hybrid",
        limit: "2",
        offset: "0",
        agent: "claude_code",
        workspace: "/work/project",
        days: "30",
      },
      {
        q: "migration lock",
        mode: "hybrid",
        limit: "2",
        offset: "2",
        agent: "claude_code",
        workspace: "/work/project",
        days: "30",
      },
    ]);
  });

  test("validates custom date ordering and includes the whole selected UTC end date", async () => {
    const requests = connect();
    const view = renderSearch();
    fireEvent.change(view.getByLabelText("Search query"), {
      target: { value: "task" },
    });
    fireEvent.change(view.getByLabelText("Date range"), {
      target: { value: "custom" },
    });
    fireEvent.change(view.getByLabelText("From date (UTC)"), {
      target: { value: "2026-11-03" },
    });
    fireEvent.change(view.getByLabelText("Through date (UTC)"), {
      target: { value: "2026-11-02" },
    });
    expect(
      (view.getByRole("button", { name: "Search" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      view.getByText("The end date must be on or after the start date."),
    ).toBeTruthy();
    expect(searchRequests(requests)).toHaveLength(0);
    fireEvent.change(view.getByLabelText("From date (UTC)"), {
      target: { value: "2026-11-01" },
    });
    fireEvent.click(view.getByRole("button", { name: "Search" }));
    await view.findByText("First prior solution");
    expect(
      Object.fromEntries(searchRequests(requests)[0]!.searchParams),
    ).toMatchObject({
      since: "2026-11-01T00:00:00.000Z",
      until: "2026-11-02T23:59:59.999Z",
    });
    expect(searchRequests(requests)[0]!.searchParams.has("days")).toBe(false);
  });

  test("views and expands an exactly encoded source path in a single selected detail panel", async () => {
    const requests = connect();
    const view = renderSearch();
    await searchFor(view);
    fireEvent.click(
      view.getByRole("button", { name: `View ${sourcePath}:12` }),
    );
    await view.findByText("Full session content");
    expect(view.getByText("Before the match")).toBeTruthy();
    const request = requests.find((url) =>
      url.pathname.startsWith("/api/cass/view/"),
    );
    expect(request?.pathname).toBe(
      `/api/cass/view/${encodeURIComponent(sourcePath)}`,
    );
    expect(request?.searchParams.get("line")).toBe("12");
    fireEvent.click(
      view.getByRole("button", { name: `Expand ${sourcePath}:12` }),
    );
    await view.findByText("Surrounding conversation answer");
    expect(view.queryByText("Full session content")).toBeNull();
    expect(view.getByText("1 messages shown")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Close session" }));
    expect(view.queryByRole("region", { name: "Session details" })).toBeNull();
  });

  test("surfaces session errors, retries the selected operation, and hides prior content", async () => {
    let attempts = 0;
    connect((url) => {
      if (url.pathname.startsWith("/api/cass/expand/") && ++attempts === 1)
        return failure("Session file is unavailable");
      return undefined;
    });
    const view = renderSearch();
    await searchFor(view);
    fireEvent.click(
      view.getByRole("button", { name: `View ${sourcePath}:12` }),
    );
    await view.findByText("Full session content");
    fireEvent.click(
      view.getByRole("button", { name: `Expand ${sourcePath}:12` }),
    );
    await view.findByText(
      "Unable to expand session: Session file is unavailable",
    );
    expect(view.queryByText("Full session content")).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "Retry session" }));
    await view.findByText("Surrounding conversation answer");
    expect(attempts).toBe(2);
  });

  test("retains loaded matches and retries the same offset when loading more fails", async () => {
    let attempts = 0;
    const requests = connect((url) => {
      if (
        url.pathname === "/api/cass/search" &&
        url.searchParams.get("offset") === "2" &&
        ++attempts === 1
      ) {
        return failure("Search index is busy");
      }
      return undefined;
    });
    const view = renderSearch();
    await searchFor(view);
    fireEvent.click(view.getByRole("button", { name: "Load more" }));
    await view.findByText(
      "More results could not be loaded: Search index is busy",
    );
    expect(view.getByText("First prior solution")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Retry loading more" }));
    await view.findByText("Third prior solution");
    expect(
      searchRequests(requests).map((url) => url.searchParams.get("offset")),
    ).toEqual(["0", "2", "2"]);
  });

  test("ignores late session responses after choosing another match or starting a new search", async () => {
    const delayedView = deferredResponse();
    const delayedExpand = deferredResponse();
    connect((url) => {
      if (url.pathname.startsWith("/api/cass/view/"))
        return delayedView.promise;
      if (url.pathname.startsWith("/api/cass/expand/"))
        return delayedExpand.promise;
      return undefined;
    });
    const view = renderSearch();
    await searchFor(view);
    fireEvent.click(
      view.getByRole("button", { name: `View ${sourcePath}:12` }),
    );
    await view.findByText("Loading session content...");
    fireEvent.click(
      view.getByRole("button", { name: "Expand /sessions/second.jsonl:30" }),
    );
    await view.findByText("Loading conversation context...");
    await settleDeferred(
      delayedView,
      response({
        path: sourcePath,
        lineNumber: 12,
        content: "Old view must stay hidden",
      }),
    );
    expect(view.getByText("/sessions/second.jsonl:30")).toBeTruthy();
    expect(view.queryByText("Old view must stay hidden")).toBeNull();

    await searchFor(view, "another query");
    await settleDeferred(
      delayedExpand,
      response({
        path: "/sessions/second.jsonl",
        targetLine: 30,
        messages: [
          {
            lineNumber: 30,
            role: "assistant",
            content: "Old conversation must stay hidden",
          },
        ],
      }),
    );
    await view.findByText("Results for: another query");
    expect(view.queryByRole("region", { name: "Session details" })).toBeNull();
    expect(view.queryByText("Old conversation must stay hidden")).toBeNull();
  });

  test("does not append a late page from a previous search to a new search", async () => {
    const delayedPage = deferredResponse();
    connect((url) => {
      if (url.pathname !== "/api/cass/search") return undefined;
      if (
        url.searchParams.get("q") === "migration lock" &&
        url.searchParams.get("offset") === "2"
      )
        return delayedPage.promise;
      if (url.searchParams.get("q") === "fresh task")
        return response({
          query: "fresh task",
          count: 1,
          totalMatches: 1,
          limit: 2,
          offset: 0,
          results: [
            { file: "/fresh.jsonl", line: 1, content: "Only fresh result" },
          ],
        });
      return undefined;
    });
    const view = renderSearch();
    await searchFor(view);
    fireEvent.click(view.getByRole("button", { name: "Load more" }));
    await view.findByText("Loading more...");
    await searchFor(view, "fresh task");
    await view.findByText("Only fresh result");
    await settleDeferred(
      delayedPage,
      response({
        query: "migration lock",
        count: 1,
        totalMatches: 3,
        limit: 2,
        offset: 2,
        results: [hits[2]],
      }),
    );
    expect(view.getByText("Results for: fresh task")).toBeTruthy();
    expect(view.queryByText("Third prior solution")).toBeNull();
    expect(view.queryByText("First prior solution")).toBeNull();
  });

  test("shows degraded health truthfully and keeps search usable", async () => {
    connect((url) =>
      url.pathname === "/api/cass/health"
        ? response({ available: true, healthy: false, latencyMs: 20 }, 503)
        : undefined,
    );
    const view = renderSearch();
    await view.findByText("Degraded");
    expect(view.queryByText(/sessions indexed/)).toBeNull();
    await searchFor(view);
    await view.findByText("First prior solution");
  });

  test("reports search errors without fabricating an empty result and retries the original scope", async () => {
    let attempts = 0;
    const requests = connect((url) =>
      url.pathname === "/api/cass/search" && ++attempts === 1
        ? failure("CASS is not available")
        : undefined,
    );
    const view = renderSearch();
    await searchForError();
    async function searchForError() {
      fireEvent.change(view.getByLabelText("Search query"), {
        target: { value: "original query" },
      });
      fireEvent.click(view.getByRole("button", { name: "Search" }));
      await view.findByText("Search failed: CASS is not available");
    }
    expect(view.queryByText(/No matching sessions/)).toBeNull();
    fireEvent.change(view.getByLabelText("Search query"), {
      target: { value: "edited query" },
    });
    fireEvent.click(view.getByRole("button", { name: "Retry search" }));
    await view.findByText("First prior solution");
    expect(
      searchRequests(requests).map((url) => url.searchParams.get("q")),
    ).toEqual(["original query", "original query"]);
  });
});
