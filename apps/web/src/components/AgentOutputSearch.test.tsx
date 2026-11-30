import { afterEach, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { AgentOutputSearch } from "./AgentOutputSearch";

if (typeof document === "undefined") GlobalRegistrator.register();
const originalFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

function renderSearch() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <AgentOutputSearch agentId="chosen/agent" />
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
      data: [{ id: older ? "a" : "b", snippet: older ? "earlier output" : "<script>literal</script>", timestamp: "2026-01-01T12:34:00Z", isError: false }],
      ...(older ? {} : { nextCursor: "next/page" }),
    });
  }, originalFetch);
  const ui = renderSearch();
  fireEvent.input(ui.getByRole("searchbox"), { target: { value: "literal" } });
  fireEvent.submit(ui.getByRole("button", { name: "Search Output" }).closest("form")!);
  await ui.findByText("<script>literal</script>", {}, { timeout: 5000 });
  fireEvent.click(ui.getByRole("button", { name: "Show older matches" }));
  await ui.findByText("earlier output", {}, { timeout: 5000 });
  expect(urls.map(url => [url.pathname, url.searchParams.get("agentId"), url.searchParams.get("q"), url.searchParams.get("cursor")])).toEqual([
    ["/api/search/outputs/stream", "chosen/agent", "literal", null],
    ["/api/search/outputs/stream", "chosen/agent", "literal", "next/page"],
  ]);
});

test("shows access failures separately from empty search results", async () => {
  globalThis.fetch = Object.assign(async () => new Response(null, { status: 403 }), originalFetch);
  const ui = renderSearch();
  fireEvent.input(ui.getByRole("searchbox"), { target: { value: "problem" } });
  fireEvent.submit(ui.getByRole("button", { name: "Search Output" }).closest("form")!);
  expect((await ui.findByRole("alert")).textContent).toContain("403");
  expect(ui.queryByText(/No retained output/)).toBeNull();
});
