import { afterEach, expect, spyOn, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { useUiStore } from "../../stores/ui";
import { BeadsPage } from "../Beads";

if (typeof document === "undefined") GlobalRegistrator.register();
afterEach(cleanup);

test("switches between dependency-aware work lists and shows prerequisite IDs", async () => {
  const demoMode = useUiStore.getState().mockMode;
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const requests = new Map<string, unknown>([
    [
      "/api/beads?all=true&limit=0",
      { beads: [{ id: "bd-all", title: "All work" }] },
    ],
    ["/api/beads/triage?limit=5", { triage: {} }],
    [
      "/api/beads/list/ready?limit=0",
      { beads: [{ id: "bd-prereq", title: "Ready to do" }] },
    ],
    [
      "/api/beads/list/blocked?limit=0",
      {
        beads: [
          {
            id: "bd-dependent",
            title: "Waiting on work",
            blocked_by: ["bd-prereq"],
          },
        ],
      },
    ],
  ]);
  const fetch = spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const data = requests.get(String(input));
    return Response.json({ data }, { status: data ? 200 : 404 });
  });
  try {
    useUiStore.getState().setMockMode(false);
    const ui = render(
      <QueryClientProvider client={client}>
        <BeadsPage />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(ui.getByText("All work")).toBeDefined());
    fireEvent.click(ui.getByRole("button", { name: "Ready work" }));
    await waitFor(() => expect(ui.getByText("Ready to do")).toBeDefined());
    expect(ui.queryByText("All work")).toBeNull();
    fireEvent.click(ui.getByRole("button", { name: "Blocked work" }));
    await waitFor(() => expect(ui.getByText("Waiting on work")).toBeDefined());
    fireEvent.click(ui.getByRole("button", { name: "bd-dependent" }));
    expect(ui.getByText("Blocked by bd-prereq")).toBeDefined();
    ui.unmount();
  } finally {
    fetch.mockRestore();
    client.clear();
    useUiStore.getState().setMockMode(demoMode);
  }
});
