import { afterEach, beforeEach, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useUiStore } from "../stores/ui";
import { AgentOutputSearch } from "./AgentOutputSearch";

if (typeof document === "undefined") GlobalRegistrator.register();
const { act, cleanup, fireEvent, render, waitFor } = await import(
  "@testing-library/react"
);
const originalFetch = globalThis.fetch;
const clients: QueryClient[] = [];
beforeEach(() => useUiStore.setState({ mockMode: false }));
afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
  globalThis.fetch = originalFetch;
  useUiStore.setState({ mockMode: false });
});

function renderSearch(
  agentId: string | undefined = "chosen/agent",
  global = false,
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  clients.push(client);
  return render(
    <QueryClientProvider client={client}>
      <AgentOutputSearch {...(!global && { agentId })} />
    </QueryClientProvider>,
  );
}

test("searches the active agent and shows older excerpts using the server cursor", async () => {
  const urls: URL[] = [];
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://local");
    urls.push(url);
    const older = url.searchParams.has("cursor");
    return Response.json({
      data: [
        {
          id: older ? "a" : "b",
          agentId: "chosen/agent",
          snippet: older ? "earlier output" : "<script>literal</script>",
          timestamp: "2026-01-01T12:34:00Z",
          isError: false,
        },
      ],
      hasMore: !older,
      ...(older ? {} : { nextCursor: "next/page" }),
    });
  }, originalFetch);
  const ui = renderSearch();
  fireEvent.input(ui.getByRole("searchbox"), { target: { value: "literal" } });
  fireEvent.submit(
    ui.getByRole("button", { name: "Search Output" }).closest("form")!,
  );
  await ui.findByText("<script>literal</script>", {}, { timeout: 5000 });
  fireEvent.click(ui.getByRole("button", { name: "Show older matches" }));
  await ui.findByText("earlier output", {}, { timeout: 5000 });
  expect(
    urls.map((url) => [
      url.pathname,
      url.searchParams.get("agentId"),
      url.searchParams.get("q"),
      url.searchParams.get("cursor"),
    ]),
  ).toEqual([
    ["/api/search/outputs/stream", "chosen/agent", "literal", null],
    ["/api/search/outputs/stream", "chosen/agent", "literal", "next/page"],
  ]);
});

test("shows access failures separately from empty search results", async () => {
  globalThis.fetch = Object.assign(
    async () => new Response(null, { status: 403 }),
    originalFetch,
  );
  const ui = renderSearch();
  fireEvent.input(ui.getByRole("searchbox"), { target: { value: "problem" } });
  fireEvent.submit(
    ui.getByRole("button", { name: "Search Output" }).closest("form")!,
  );
  expect((await ui.findByRole("alert")).textContent).toContain("403");
  expect(ui.queryByText(/No retained output/)).toBeNull();
});

test("global search finds agents outside the inventory and sends exact error and date filters", async () => {
  const urls: URL[] = [];
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://local");
    urls.push(url);
    return Response.json({
      data: [
        {
          id: "older-agent-output",
          agentId: "retired/agent",
          snippet: "<img src=x onerror=alert(1)> failed build",
          timestamp: "2026-01-02T12:00:00Z",
          isError: true,
        },
      ],
      hasMore: false,
    });
  }, originalFetch);
  const ui = renderSearch(undefined, true);
  fireEvent.input(
    ui.getByRole("searchbox", { name: "Search all agent output" }),
    { target: { value: "failed build" } },
  );
  fireEvent.submit(
    ui.getByRole("button", { name: "Search All Output" }).closest("form")!,
  );
  await ui.findByText("retired/agent");
  expect(ui.container.querySelector("img")).toBeNull();
  expect(urls[0]?.searchParams.has("agentId")).toBe(false);
  fireEvent.input(ui.getByLabelText("Agent ID (optional)"), {
    target: { value: "retired/agent" },
  });
  fireEvent.click(ui.getByLabelText("Errors only"));
  fireEvent.input(ui.getByLabelText("From"), {
    target: { value: "2026-01-01T10:00" },
  });
  fireEvent.input(ui.getByLabelText("To"), {
    target: { value: "2026-01-03T10:00" },
  });
  fireEvent.submit(
    ui.getByRole("button", { name: "Search All Output" }).closest("form")!,
  );
  await waitFor(() => expect(urls.length).toBe(2));
  expect(urls[1]?.searchParams.get("agentId")).toBe("retired/agent");
  expect(urls[1]?.searchParams.get("errorsOnly")).toBe("true");
  expect(urls[1]?.searchParams.get("from")).toBe(
    new Date("2026-01-01T10:00").toISOString(),
  );
  expect(urls[1]?.searchParams.get("to")).toBe(
    new Date("2026-01-03T10:00").toISOString(),
  );
  expect(urls[1]?.searchParams.has("cursor")).toBe(false);
});

test("invalid time ranges do not search or replace accepted results", async () => {
  let requests = 0;
  globalThis.fetch = Object.assign(async () => {
    requests += 1;
    return Response.json({ data: [], hasMore: false });
  }, originalFetch);
  const ui = renderSearch(undefined, true);
  fireEvent.input(ui.getByRole("searchbox"), { target: { value: "problem" } });
  fireEvent.input(ui.getByLabelText("From"), {
    target: { value: "2026-01-03T10:00" },
  });
  fireEvent.input(ui.getByLabelText("To"), {
    target: { value: "2026-01-01T10:00" },
  });
  fireEvent.submit(
    ui.getByRole("button", { name: "Search All Output" }).closest("form")!,
  );
  expect((await ui.findByRole("alert")).textContent).toContain(
    "valid time range",
  );
  expect(requests).toBe(0);
});

test("older-page errors retain results, retry the cursor, and refresh starts a new snapshot", async () => {
  const cursors: Array<string | null> = [];
  let failOlder = true;
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL) => {
    const cursor = new URL(String(input), "http://local").searchParams.get(
      "cursor",
    );
    cursors.push(cursor);
    if (cursor && failOlder) {
      failOlder = false;
      return new Response(null, { status: 503 });
    }
    return Response.json({
      data: [
        {
          id: cursor ? "old" : "new",
          agentId: "chosen/agent",
          snippet: cursor ? "older result" : "accepted result",
          timestamp: "2026-01-01T12:34:00Z",
          isError: false,
        },
      ],
      hasMore: !cursor,
      ...(!cursor && { nextCursor: "snapshot-page-2" }),
    });
  }, originalFetch);
  const ui = renderSearch();
  fireEvent.input(ui.getByRole("searchbox"), { target: { value: "result" } });
  fireEvent.submit(
    ui.getByRole("button", { name: "Search Output" }).closest("form")!,
  );
  await ui.findByText("accepted result");
  fireEvent.click(ui.getByRole("button", { name: "Show older matches" }));
  expect((await ui.findByRole("alert")).textContent).toContain("503");
  expect(ui.getByText("accepted result")).toBeTruthy();
  fireEvent.click(ui.getByRole("button", { name: "Retry older matches" }));
  await ui.findByText("older result");
  fireEvent.click(ui.getByRole("button", { name: "Refresh search" }));
  await waitFor(() => expect(cursors.length).toBe(4));
  await waitFor(() => expect(ui.queryByText("older result")).toBeNull());
  expect(cursors).toEqual([null, "snapshot-page-2", "snapshot-page-2", null]);
});

test.each([
  { data: [], hasMore: true },
  {
    data: [
      {
        id: "spoof",
        agentId: "wrong-agent",
        snippet: "wrong scope",
        timestamp: "2026-01-01T12:34:00Z",
        isError: false,
      },
    ],
    hasMore: false,
  },
  { data: [], nextCursor: "missing-page-contract" },
])("rejects malformed or incorrectly scoped search pages", async (page) => {
  globalThis.fetch = Object.assign(
    async () => Response.json(page),
    originalFetch,
  );
  const ui = renderSearch();
  fireEvent.input(ui.getByRole("searchbox"), { target: { value: "problem" } });
  fireEvent.submit(
    ui.getByRole("button", { name: "Search Output" }).closest("form")!,
  );
  expect((await ui.findByRole("alert")).textContent).toContain(
    "invalid search page",
  );
  expect(ui.queryByText(/No retained output/)).toBeNull();
  expect(ui.queryByText("wrong scope")).toBeNull();
});

test("a repeated cursor cannot fetch an unbounded set of duplicate pages", async () => {
  const cursors: Array<string | null> = [];
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL) => {
    const cursor = new URL(String(input), "http://local").searchParams.get(
      "cursor",
    );
    cursors.push(cursor);
    return Response.json({
      data: [],
      hasMore: true,
      nextCursor: "same-cursor",
    });
  }, originalFetch);
  const ui = renderSearch();
  fireEvent.input(ui.getByRole("searchbox"), { target: { value: "problem" } });
  fireEvent.submit(
    ui.getByRole("button", { name: "Search Output" }).closest("form")!,
  );
  fireEvent.click(
    await ui.findByRole("button", { name: "Show older matches" }),
  );
  expect((await ui.findByRole("alert")).textContent).toContain(
    "invalid search page",
  );
  expect(cursors).toEqual([null, "same-cursor"]);
});

test("changing queries isolates results and switching to demo mode hides retained output", async () => {
  const queries: string[] = [];
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL) => {
    const query = new URL(String(input), "http://local").searchParams.get("q")!;
    queries.push(query);
    return Response.json({
      data: [
        {
          id: query,
          agentId: "chosen/agent",
          snippet: `output for ${query}`,
          timestamp: "2026-01-01T12:34:00Z",
          isError: false,
        },
      ],
      hasMore: false,
    });
  }, originalFetch);
  const ui = renderSearch();
  const submit = () =>
    fireEvent.submit(
      ui.getByRole("button", { name: "Search Output" }).closest("form")!,
    );
  fireEvent.input(ui.getByRole("searchbox"), { target: { value: "first" } });
  submit();
  await ui.findByText("output for first");
  fireEvent.input(ui.getByRole("searchbox"), { target: { value: "second" } });
  submit();
  await ui.findByText("output for second");
  expect(ui.queryByText("output for first")).toBeNull();
  act(() => useUiStore.setState({ mockMode: true }));
  expect(ui.queryByText("output for second")).toBeNull();
  fireEvent.input(ui.getByRole("searchbox"), { target: { value: "demo" } });
  submit();
  expect(queries).toEqual(["first", "second"]);
  expect(
    ui.getByText("Connect to the live gateway to search retained output."),
  ).toBeTruthy();
});
