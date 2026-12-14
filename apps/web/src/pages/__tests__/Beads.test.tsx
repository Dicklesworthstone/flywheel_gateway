import { afterEach, expect, spyOn, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

if (typeof document === "undefined") GlobalRegistrator.register();
const { cleanup, fireEvent, render, waitFor } = await import(
  "@testing-library/react"
);
const { useUiStore } = await import("../../stores/ui");
const { BeadsPage } = await import("../Beads");
afterEach(() => {
  cleanup();
  sessionStorage.removeItem("flywheel-beads-repository");
});

test("switches between dependency-aware work lists and shows prerequisite IDs", async () => {
  const demoMode = useUiStore.getState().mockMode;
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const requests = new Map<string, unknown>([
    ["/api/beads/projects", { projects: [] }],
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

test("switches repositories without mixing shared bead IDs, actions, or dependencies", async () => {
  const demoMode = useUiStore.getState().mockMode;
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const mutations: string[] = [];
  const requests: string[] = [];
  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    async (input, init) => {
      const url = new URL(String(input), "http://gateway.test");
      requests.push(`${url.pathname}${url.search}`);
      if (url.pathname === "/api/beads/projects")
        return Response.json({
          data: {
            projects: [
              {
                repositoryId: "repo_alpha",
                name: "team/alpha",
                path: "/work/alpha",
              },
              {
                repositoryId: "repo_beta",
                name: "team/beta",
                path: "/work/beta",
              },
            ],
          },
        });
      const project = url.searchParams.get("repositoryId") ?? "default";
      const title =
        project === "repo_alpha"
          ? "Alpha task"
          : project === "repo_beta"
            ? "Beta task"
            : "Default task";
      const bead = {
        id: "bd-shared",
        title,
        status: "open",
        dependencies: [
          {
            id: "bd-prerequisite",
            title: `${title} prerequisite`,
            dep_type: "blocks",
          },
        ],
      };
      if (init?.method === "POST") {
        mutations.push(`${url.pathname}${url.search}`);
        return Response.json({
          data: url.pathname.endsWith("/deps") ? { action: "added" } : bead,
        });
      }
      if (url.pathname.endsWith("/triage"))
        return Response.json({ data: { triage: {} } });
      if (url.pathname.endsWith("/bd-shared"))
        return Response.json({ data: bead });
      return Response.json({ data: { beads: [bead] } });
    },
  );
  try {
    useUiStore.getState().setMockMode(false);
    const mount = () =>
      render(
        <QueryClientProvider client={client}>
          <BeadsPage />
        </QueryClientProvider>,
      );
    const ui = mount();
    await waitFor(() => expect(ui.getByText("Default task")).toBeDefined());
    await waitFor(() =>
      expect(ui.getByRole("option", { name: /team\/alpha/ })).toBeDefined(),
    );
    fireEvent.change(ui.getByLabelText("Project"), {
      target: { value: "repo_alpha" },
    });
    await waitFor(() => expect(ui.getByText("Alpha task")).toBeDefined());
    expect(ui.queryByText("Default task")).toBeNull();
    fireEvent.click(ui.getByRole("button", { name: "bd-shared" }));
    await waitFor(() =>
      expect(ui.getByText(/Alpha task prerequisite/)).toBeDefined(),
    );
    fireEvent.change(ui.getByLabelText("Prerequisite bead ID"), {
      target: { value: "bd-new-prerequisite" },
    });
    fireEvent.click(ui.getByRole("button", { name: "Link prerequisite" }));
    await waitFor(() =>
      expect(mutations).toContain(
        "/api/beads/bd-shared/deps?repositoryId=repo_alpha",
      ),
    );
    fireEvent.change(ui.getByLabelText("Project"), {
      target: { value: "repo_beta" },
    });
    await waitFor(() => expect(ui.getByText("Beta task")).toBeDefined());
    expect(ui.queryByText(/Alpha task prerequisite/)).toBeNull();
    expect(ui.queryByLabelText("Prerequisite bead ID")).toBeNull();
    fireEvent.click(ui.getByRole("button", { name: "Claim" }));
    await waitFor(() =>
      expect(mutations).toContain(
        "/api/beads/bd-shared/claim?repositoryId=repo_beta",
      ),
    );
    fireEvent.click(ui.getByRole("button", { name: "Ready work" }));
    await waitFor(() =>
      expect(requests).toContain(
        "/api/beads/list/ready?limit=0&repositoryId=repo_beta",
      ),
    );
    fireEvent.click(ui.getByRole("button", { name: "bd-shared" }));
    await waitFor(() =>
      expect(ui.getByText(/Beta task prerequisite/)).toBeDefined(),
    );
    expect(ui.queryByText(/Alpha task prerequisite/)).toBeNull();
    ui.unmount();
    const returned = mount();
    await waitFor(() =>
      expect(
        (returned.getByLabelText("Project") as HTMLSelectElement).value,
      ).toBe("repo_beta"),
    );
    await waitFor(() => expect(returned.getByText("Beta task")).toBeDefined());
    expect(requests).toContain(
      "/api/beads/triage?limit=5&repositoryId=repo_alpha",
    );
    expect(requests).toContain(
      "/api/beads/triage?limit=5&repositoryId=repo_beta",
    );
    returned.unmount();
  } finally {
    fetch.mockRestore();
    client.clear();
    useUiStore.getState().setMockMode(demoMode);
  }
});
