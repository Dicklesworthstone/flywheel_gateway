import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useUiStore } from "../../stores/ui";
import { AgentsPage } from "../Agents";

try {
  GlobalRegistrator.register();
} catch {
  // Another web test may already have registered the DOM.
}
const { cleanup, fireEvent, render, waitFor } = await import(
  "@testing-library/react"
);
const originalFetch = globalThis.fetch;
const clients = new Set<QueryClient>();

function connect(
  options: {
    reject?: boolean;
    preset?: "success" | "rejected" | "unconfirmed";
    account?: boolean;
  } = {},
) {
  const creations: Record<string, unknown>[] = [];
  globalThis.fetch = mock(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("/api/accounts/profiles") && options.account) {
        expect(url).toContain("credentialSource=isolated");
        return Response.json({
          data: [
            {
              id: "isolated-work",
              credentialSource: "isolated",
              provider: "claude",
              workspaceId: "account-workspace",
              name: "Work isolated",
              status: "verified",
            },
            {
              id: "vault-work",
              credentialSource: "vault",
              provider: "claude",
              workspaceId: "account-workspace",
              name: "Same-name vault",
              status: "verified",
            },
            {
              id: "cooling",
              credentialSource: "isolated",
              provider: "claude",
              workspaceId: "account-workspace",
              name: "Cooling account",
              status: "cooldown",
            },
          ],
        });
      }
      if (url === "/api/templates/agents" && options.preset) {
        return Response.json({
          data: [{ id: "coding-preset", name: "Coding preset" }],
        });
      }
      if (
        url === "/api/templates/agents/coding-preset/instantiate" &&
        init?.method === "POST"
      ) {
        creations.push(
          JSON.parse(String(init.body)) as Record<string, unknown>,
        );
        expect(
          new Headers(init.headers).get("Idempotency-Key")?.length,
        ).toBeGreaterThanOrEqual(8);
        if (options.preset === "rejected")
          return Response.json(
            {
              error: {
                message:
                  "Template protections cannot be applied by this driver",
              },
            },
            { status: 422 },
          );
        return Response.json(
          {
            data:
              options.preset === "unconfirmed"
                ? { instanceId: "fake-instance" }
                : {
                    agentId: "managed-preset-agent",
                    state: "idle",
                    provider: "claude",
                    model: "sonnet-4",
                  },
          },
          { status: 201 },
        );
      }
      if (url === "/api/agents" && init?.method === "POST") {
        creations.push(
          JSON.parse(String(init.body)) as Record<string, unknown>,
        );
        return new Response(
          JSON.stringify(
            options.reject
              ? {
                  error: {
                    code: "MODEL_ROUTING_UNAVAILABLE",
                    message:
                      "No eligible model for these pins; decision route_test",
                  },
                }
              : { data: { agentId: "created-agent" } },
          ),
          {
            status: options.reject ? 409 : 201,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      return new Response(JSON.stringify({ data: [] }), {
        headers: { "Content-Type": "application/json" },
      });
    },
  ) as unknown as typeof fetch;
  return creations;
}

function renderAgents() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  });
  clients.add(client);
  return render(
    <QueryClientProvider client={client}>
      <AgentsPage />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  useUiStore.getState().setMockMode(false);
});

afterEach(() => {
  cleanup();
  for (const client of clients) client.clear();
  clients.clear();
  globalThis.fetch = originalFetch;
});

describe("Agent inventory", () => {
  test("pages through saved sessions, inspects retained output, and enables runtime controls only for live owners", async () => {
    const requests: string[] = [];
    const mutations: string[] = [];
    const saved = (agentId: string) => ({
      agentId,
      name: agentId,
      state: "terminated",
      driver: null,
      runtimeAvailable: false,
      metadataSource: "legacy",
      createdAt: "2026-12-01T12:00:00.000Z",
      lastActivityAt: "2026-12-02T12:00:00.000Z",
    });
    const live = {
      ...saved("live-owner"),
      state: "idle",
      driver: "sdk",
      runtimeAvailable: true,
      metadataSource: "live",
    };
    globalThis.fetch = mock(
      async (input: string | URL | Request, init?: RequestInit) => {
        const path = String(input);
        requests.push(path);
        if (init?.method && init.method !== "GET") mutations.push(path);
        const url = new URL(path, "http://gateway.test");
        if (url.pathname === "/api/agents") {
          if (url.searchParams.get("runtimeAvailable") === "true")
            return Response.json({ data: [live], hasMore: false, total: 1 });
          if (url.searchParams.has("cursor"))
            return Response.json({
              data: [saved("saved-old")],
              hasMore: false,
              total: 2,
            });
          return Response.json({
            data: [saved("saved-recent")],
            hasMore: true,
            nextCursor: "inventory+/older",
            total: 2,
          });
        }
        if (url.pathname.endsWith("/output")) {
          return Response.json({
            data: [
              {
                id: "retained-output",
                content: "Retained work from the saved session",
                timestamp: "2026-12-02T12:00:00.000Z",
                type: "stdout",
              },
            ],
          });
        }
        if (
          /^\/api\/agents\/(saved-recent|saved-old|live-owner)$/.test(
            url.pathname,
          )
        ) {
          const agentId = url.pathname.split("/").at(-1)!;
          return Response.json({
            data: {
              ...(agentId === "live-owner" ? live : saved(agentId)),
              config: { workingDirectory: "/work", workspaceId: "work" },
              handoffCapabilities: {
                capture: false,
                receive: false,
                ready: false,
                reason: "Unavailable",
              },
            },
          });
        }
        return Response.json({ data: [] });
      },
    ) as unknown as typeof fetch;

    const view = renderAgents();
    await view.findByText("Retained work from the saved session");
    expect(
      view.getByRole("heading", { name: "Saved Agent Output" }),
    ).toBeDefined();
    expect(
      (view.getByLabelText("Send prompt to agent") as HTMLInputElement)
        .disabled,
    ).toBe(true);
    expect(
      (
        view.getByRole("button", {
          name: "Interrupt (SIGINT)",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(
      (view.getByRole("button", { name: "Terminate" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (
        view.getByRole("button", {
          name: "Save checkpoint now",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    fireEvent.click(view.getByRole("button", { name: "Terminate" }));
    expect(mutations).toHaveLength(0);
    expect(requests.some((path) => path.endsWith("/checkpoints/auto"))).toBe(
      false,
    );

    fireEvent.click(view.getByRole("button", { name: "Load older sessions" }));
    await view.findAllByText("saved-old");
    expect(requests).toContain("/api/agents?cursor=inventory%2B%2Folder");
    expect(
      view.queryByRole("button", { name: "Load older sessions" }),
    ).toBeNull();
    fireEvent.change(view.getByLabelText("Agent inventory"), {
      target: { value: "live" },
    });
    await view.findAllByText("live-owner");
    expect(requests).toContain("/api/agents?runtimeAvailable=true");
    expect(view.queryByText("saved-old")).toBeNull();
    expect(
      (view.getByLabelText("Send prompt to agent") as HTMLInputElement)
        .disabled,
    ).toBe(false);
    expect(
      (
        view.getByRole("button", {
          name: "Interrupt (SIGINT)",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(false);
    expect(
      (view.getByRole("button", { name: "Terminate" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
  });

  test("surfaces invalid pagination instead of repeatedly requesting the same inventory page", async () => {
    globalThis.fetch = mock(async (input: string | URL | Request) =>
      String(input) === "/api/agents"
        ? Response.json({ data: [], hasMore: true })
        : Response.json({ data: [] }),
    ) as unknown as typeof fetch;
    const view = renderAgents();
    await view.findByText("The gateway returned an invalid agent inventory.");
    expect(
      view.queryByRole("button", { name: "Load older sessions" }),
    ).toBeNull();
  });
});

describe("Agent creation routing opt-in", () => {
  test("selecting an isolated account binds its workspace and SDK backend for direct and preset creation", async () => {
    const creations = connect({ account: true, preset: "success" });
    const view = renderAgents();
    await waitFor(() =>
      expect(
        view.getByText("Work isolated · account-workspace (verified)"),
      ).toBeDefined(),
    );
    expect(view.queryByText("Same-name vault")).toBeNull();
    expect(
      (
        view.getByText(
          "Cooling account · account-workspace (cooldown)",
        ) as HTMLOptionElement
      ).disabled,
    ).toBe(true);
    fireEvent.change(view.getByLabelText("Agent account"), {
      target: { value: "isolated-work" },
    });
    expect(
      (view.getByLabelText("New session workspace ID") as HTMLInputElement)
        .value,
    ).toBe("account-workspace");
    expect(
      (view.getByLabelText("Agent driver") as HTMLSelectElement).disabled,
    ).toBe(true);
    expect(
      (view.getByLabelText("Model provider") as HTMLSelectElement).disabled,
    ).toBe(true);
    fireEvent.click(view.getByRole("button", { name: "Spawn Agent" }));
    await waitFor(() => expect(creations.length).toBe(1));
    expect(creations[0]).toMatchObject({
      accountId: "isolated-work",
      workspaceId: "account-workspace",
      driver: "sdk",
      provider: "claude",
    });
    fireEvent.click(view.getByRole("button", { name: /Coding preset/ }));
    await waitFor(() => expect(creations.length).toBe(2));
    expect(creations[1]).toMatchObject({
      accountId: "isolated-work",
      workspaceId: "account-workspace",
      driver: "sdk",
    });
  });

  test("preserves the existing creation defaults when routing is off", async () => {
    const creations = connect();
    const view = renderAgents();
    expect(
      (view.getByLabelText("Use routing for new sessions") as HTMLInputElement)
        .checked,
    ).toBe(false);
    fireEvent.click(view.getByRole("button", { name: "Spawn Agent" }));
    await waitFor(() => expect(creations.length).toBe(1));
    expect(creations[0]).toEqual({
      workingDirectory: "/data/projects",
      driver: "sdk",
      provider: "claude",
      model: "claude-sonnet-4-20250514",
    });
  });

  test("leaves untouched defaults unpinned when policy selection is enabled", async () => {
    const creations = connect();
    const view = renderAgents();
    fireEvent.click(view.getByLabelText("Use routing for new sessions"));
    expect(
      (view.getByLabelText("Agent driver") as HTMLSelectElement).value,
    ).toBe("");
    expect(
      (view.getByLabelText("Model provider") as HTMLSelectElement).value,
    ).toBe("");
    expect(
      (view.getByLabelText("Model name") as HTMLInputElement).disabled,
    ).toBe(true);
    fireEvent.change(view.getByLabelText("New session workspace ID"), {
      target: { value: " project-a " },
    });
    fireEvent.change(view.getByLabelText("Routing task type"), {
      target: { value: " coding " },
    });
    fireEvent.click(view.getByRole("button", { name: "Spawn Agent" }));
    await waitFor(() => expect(creations.length).toBe(1));
    expect(creations[0]).toEqual({
      workingDirectory: "/data/projects",
      workspaceId: "project-a",
      routing: { enabled: true, taskType: "coding" },
    });
  });

  test("keeps the operator's explicit provider, model, and driver pins", async () => {
    const creations = connect();
    const view = renderAgents();
    fireEvent.change(view.getByLabelText("Agent driver"), {
      target: { value: "acp" },
    });
    fireEvent.change(view.getByLabelText("Model provider"), {
      target: { value: "codex" },
    });
    fireEvent.change(view.getByLabelText("Model name"), {
      target: { value: "gpt-4.1" },
    });
    fireEvent.click(view.getByLabelText("Use routing for new sessions"));
    expect((view.getByLabelText("Pin model") as HTMLInputElement).checked).toBe(
      true,
    );
    fireEvent.click(view.getByRole("button", { name: "Spawn Agent" }));
    await waitFor(() => expect(creations.length).toBe(1));
    expect(creations[0]).toEqual({
      workingDirectory: "/data/projects",
      driver: "acp",
      provider: "codex",
      model: "gpt-4.1",
      routing: { enabled: true },
    });
  });

  test("supports removing pins and returning to normal creation without losing chosen values", async () => {
    const creations = connect();
    const view = renderAgents();
    fireEvent.change(view.getByLabelText("Agent driver"), {
      target: { value: "acp" },
    });
    fireEvent.change(view.getByLabelText("Model provider"), {
      target: { value: "codex" },
    });
    fireEvent.change(view.getByLabelText("Model name"), {
      target: { value: "gpt-4.1" },
    });
    fireEvent.click(view.getByLabelText("Use routing for new sessions"));
    fireEvent.change(view.getByLabelText("Agent driver"), {
      target: { value: "" },
    });
    fireEvent.change(view.getByLabelText("Model provider"), {
      target: { value: "" },
    });
    fireEvent.click(view.getByLabelText("Pin model"));
    fireEvent.click(view.getByRole("button", { name: "Spawn Agent" }));
    await waitFor(() => expect(creations.length).toBe(1));
    expect(creations[0]).toEqual({
      workingDirectory: "/data/projects",
      routing: { enabled: true },
    });
    await waitFor(() =>
      expect(
        (view.getByRole("button", { name: "Spawn Agent" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
    fireEvent.click(view.getByLabelText("Use routing for new sessions"));
    expect(
      (view.getByLabelText("Agent driver") as HTMLSelectElement).value,
    ).toBe("acp");
    expect(
      (view.getByLabelText("Model provider") as HTMLSelectElement).value,
    ).toBe("codex");
    expect((view.getByLabelText("Model name") as HTMLInputElement).value).toBe(
      "gpt-4.1",
    );
    fireEvent.click(view.getByRole("button", { name: "Spawn Agent" }));
    await waitFor(() => expect(creations.length).toBe(2));
    expect(creations[1]).toEqual({
      workingDirectory: "/data/projects",
      driver: "acp",
      provider: "codex",
      model: "gpt-4.1",
    });
  });

  test("shows admission rejection without retrying with silent fallback defaults", async () => {
    const creations = connect({ reject: true });
    const view = renderAgents();
    fireEvent.click(view.getByLabelText("Use routing for new sessions"));
    fireEvent.click(view.getByRole("button", { name: "Spawn Agent" }));
    await view.findByRole("alert");
    expect(view.getByRole("alert").textContent).toBe(
      "No eligible model for these pins; decision route_test",
    );
    expect(creations).toEqual([
      { workingDirectory: "/data/projects", routing: { enabled: true } },
    ]);
  });

  test("blocks a missing working directory and an empty explicit model pin", async () => {
    const creations = connect();
    const view = renderAgents();
    fireEvent.change(view.getByLabelText("Working directory"), {
      target: { value: " " },
    });
    fireEvent.click(view.getByRole("button", { name: "Spawn Agent" }));
    await view.findByText(
      "A working directory is required to create an agent.",
    );
    expect(creations.length).toBe(0);
    fireEvent.change(view.getByLabelText("Working directory"), {
      target: { value: "/data/project-a" },
    });
    fireEvent.click(view.getByLabelText("Use routing for new sessions"));
    fireEvent.click(view.getByLabelText("Pin model"));
    fireEvent.change(view.getByLabelText("Model name"), {
      target: { value: "" },
    });
    fireEvent.click(view.getByRole("button", { name: "Spawn Agent" }));
    await view.findByText("Enter a model name or turn off the model pin.");
    expect(creations.length).toBe(0);
  });

  test("creates a real preset agent in the chosen directory and workspace", async () => {
    const creations = connect({ preset: "success" });
    const view = renderAgents();
    fireEvent.change(view.getByLabelText("Working directory"), {
      target: { value: " /work/project " },
    });
    fireEvent.change(view.getByLabelText("New session workspace ID"), {
      target: { value: " workspace-project " },
    });
    fireEvent.change(view.getByLabelText("Agent driver"), {
      target: { value: "acp" },
    });
    fireEvent.click(await view.findByRole("button", { name: "Coding preset" }));
    await view.findByText(
      "Created agent managed-preset-agent (idle) from the preset.",
    );
    expect(creations).toEqual([
      {
        workingDirectory: "/work/project",
        workspaceId: "workspace-project",
        driver: "acp",
      },
    ]);
  });

  test("shows rejected template settings without claiming a successful spawn", async () => {
    const creations = connect({ preset: "rejected" });
    const view = renderAgents();
    fireEvent.click(await view.findByRole("button", { name: "Coding preset" }));
    expect((await view.findByRole("alert")).textContent).toBe(
      "Template protections cannot be applied by this driver",
    );
    expect(creations).toHaveLength(1);
    expect(view.queryByText(/Created agent/)).toBeNull();
  });

  test("does not report a fabricated preset instance as a managed agent", async () => {
    const creations = connect({ preset: "unconfirmed" });
    const view = renderAgents();
    fireEvent.click(await view.findByRole("button", { name: "Coding preset" }));
    expect((await view.findByRole("alert")).textContent).toContain(
      "did not confirm a managed agent",
    );
    expect(creations).toHaveLength(1);
    expect(view.queryByText(/Created agent/)).toBeNull();
  });

  test("rejects a blank preset working directory before making a spawn request", async () => {
    const creations = connect({ preset: "success" });
    const view = renderAgents();
    fireEvent.change(view.getByLabelText("Working directory"), {
      target: { value: " " },
    });
    fireEvent.click(await view.findByRole("button", { name: "Coding preset" }));
    expect((await view.findByRole("alert")).textContent).toContain(
      "A working directory is required",
    );
    expect(creations).toHaveLength(0);
  });
});
