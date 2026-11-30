import { afterEach, expect, spyOn, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

if (typeof document === "undefined") GlobalRegistrator.register();
const { cleanup, fireEvent, render, waitFor } = await import(
  "@testing-library/react"
);
const { useUiStore } = await import("../../stores/ui");
const { BeadsPage } = await import("../Beads");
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
      "/api/beads/bd-dependent",
      {
        dependencies: [
          {
            id: "bd-prereq",
            title: "Prepare materials",
            dependency_type: "blocks",
            status: "open",
          },
        ],
      },
    ],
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
  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    async (input, init) => {
      if (
        String(input) === "/api/beads/bd-dependent/deps" &&
        init?.method === "POST"
      ) {
        const { dependsOnId } = JSON.parse(String(init.body));
        if (dependsOnId === "bd-cycle")
          return Response.json(
            { error: { message: "Circular dependency detected" } },
            { status: 422 },
          );
        requests.set("/api/beads/bd-dependent", {
          dependencies: [
            {
              id: dependsOnId,
              title: "Fresh prerequisite",
              dep_type: "blocks",
            },
          ],
        });
        return Response.json({ data: { action: "added" } }, { status: 201 });
      }
      const data = requests.get(String(input));
      return Response.json({ data }, { status: data ? 200 : 404 });
    },
  );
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
    await waitFor(() =>
      expect(ui.getByText(/Prepare materials · blocks · open/)).toBeDefined(),
    );
    const prerequisite = ui.getByLabelText("Prerequisite bead ID");
    fireEvent.change(prerequisite, { target: { value: "bd-cycle" } });
    fireEvent.click(ui.getByRole("button", { name: "Link prerequisite" }));
    await waitFor(() =>
      expect(ui.getByText("Circular dependency detected")).toBeDefined(),
    );
    fireEvent.change(prerequisite, { target: { value: "bd-other" } });
    fireEvent.click(ui.getByRole("button", { name: "Link prerequisite" }));
    await waitFor(() =>
      expect(ui.getByText(/Fresh prerequisite/)).toBeDefined(),
    );
    await waitFor(() => expect(ui.getByText("Linked bd-other.")).toBeDefined());
    ui.unmount();
  } finally {
    fetch.mockRestore();
    client.clear();
    useUiStore.getState().setMockMode(demoMode);
  }
});
