import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import type {
  ContextPackSummary,
  SavedContextPack,
} from "../../../hooks/useContextPacks";
import { useUiStore } from "../../../stores/ui";
import { ContextPackPanel } from "../ContextPackPanel";

if (typeof document === "undefined") GlobalRegistrator.register();
const { cleanup, fireEvent, render, waitFor } = await import(
  "@testing-library/react"
);
const originalFetch = globalThis.fetch;
const clients = new Set<QueryClient>();

function savedPack(
  overrides: Partial<SavedContextPack> = {},
): SavedContextPack {
  return {
    id: "pack-1",
    sessionId: "agent-one",
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
    renderedTokens: 1200,
    budget: { total: 12000, used: 1200, remaining: 10800 },
    binding: {
      workspaceId: "project-a",
      workingDirectory: "/work/project-a",
      model: "claude-sonnet",
      provider: "claude",
      maxTokens: 100000,
      contextTokens: 3000,
      contextEstimated: true,
    },
    metadata: {
      sources: {
        triage: { status: "available" },
        memory: {
          status: "unavailable",
          message: "Memory service is not configured.",
        },
        search: { status: "empty" },
        history: { status: "available" },
      },
      truncations: [],
    },
    rendered:
      "# Project context\nKeep the public API stable.\nPrioritize bead bd-7.",
    digest: "a".repeat(64),
    ...overrides,
  };
}

function server(
  options: {
    pack?: SavedContextPack;
    buildError?: string;
    sendError?: string;
    existing?: boolean;
  } = {},
) {
  const pack = options.pack ?? savedPack();
  let saved = options.existing ?? false;
  const requests: Array<{
    path: string;
    method: string;
    body: Record<string, unknown>;
  }> = [];
  globalThis.fetch = Object.assign(
    async (...[input, init]: Parameters<typeof fetch>) => {
      const url = new URL(
        input instanceof Request ? input.url : String(input),
        "http://localhost",
      );
      const method = init?.method ?? "GET";
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
      requests.push({ path: url.pathname, method, body });
      if (url.pathname.endsWith("/context/build")) {
        if (options.buildError)
          return Response.json(
            { error: { message: options.buildError } },
            { status: 503 },
          );
        saved = true;
        return Response.json({ data: pack }, { status: 201 });
      }
      if (url.pathname.endsWith("/context/packs")) {
        return Response.json({ data: saved ? [pack] : [] });
      }
      if (url.pathname.endsWith(`/context/packs/${pack.id}`)) {
        return Response.json({ data: pack });
      }
      if (url.pathname === "/api/agents/agent-one/send") {
        return options.sendError
          ? Response.json(
              { error: { message: options.sendError } },
              { status: 409 },
            )
          : Response.json({
              data: { sent: true, contextPackId: body["contextPackId"] },
            });
      }
      if (url.pathname === "/api/agents") {
        return Response.json({
          data: [
            {
              agentId: "agent-one",
              state: "idle",
              driver: "sdk",
              name: "Agent One",
              createdAt: new Date().toISOString(),
              lastActivityAt: new Date().toISOString(),
            },
          ],
        });
      }
      if (url.pathname === "/api/agents/agent-one") {
        return Response.json({
          data: {
            agentId: "agent-one",
            state: "idle",
            driver: "sdk",
            config: {
              workspaceId: "project-a",
              workingDirectory: "/work/project-a",
            },
            handoffCapabilities: {
              capture: true,
              receive: true,
              ready: true,
              reason: null,
            },
          },
        });
      }
      if (url.pathname.endsWith("/context/health")) {
        return Response.json({
          data: {
            sessionId: "agent-one",
            status: "healthy",
            currentTokens: 3000,
            maxTokens: 100000,
            percentUsed: 3,
            usageKnown: true,
            tokenEstimate: true,
            checkedAt: new Date().toISOString(),
          },
        });
      }
      if (url.pathname.endsWith("/context/automation/history")) {
        return Response.json({ data: { samples: [], attempts: [] } });
      }
      if (url.pathname.endsWith("/context/automation")) {
        return Response.json({
          data: {
            agentId: "agent-one",
            state: "disabled",
            reason: null,
            policy: {
              agentId: "agent-one",
              subjectId: "admin",
              enabled: false,
              revision: 1,
              thresholds: { warning: 0.7, critical: 0.85, emergency: 0.95 },
              targetReduction: 0.3,
              cooldownMs: 1000,
              maxActionsPerHour: 3,
              strategy: "summarize_and_continue",
              updatedAt: new Date().toISOString(),
            },
            capabilities: {
              prepare: true,
              compact: true,
              rotate: true,
              reason: null,
            },
            lastAttempt: null,
            lastSample: null,
            prepared: null,
            nextEligibleAt: null,
          },
        });
      }
      if (url.pathname.endsWith("/checkpoints/auto"))
        return Response.json({ data: { active: false } });
      return Response.json({ data: [] });
    },
    { preconnect: originalFetch.preconnect },
  );
  return { requests, pack };
}

function Harness() {
  const [selectedPack, setSelectedPack] = useState<ContextPackSummary | null>(
    null,
  );
  return (
    <ContextPackPanel
      agentId="agent-one"
      instructionDraft="Finish the release checks"
      selectedPack={selectedPack}
      onSelect={setSelectedPack}
    />
  );
}

function renderWithClient(element: React.ReactNode) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  clients.add(client);
  return render(
    <QueryClientProvider client={client}>{element}</QueryClientProvider>,
  );
}

beforeEach(() => useUiStore.getState().setMockMode(false));
afterEach(() => {
  cleanup();
  for (const client of clients) client.clear();
  clients.clear();
  globalThis.fetch = originalFetch;
  useUiStore.getState().setMockMode(false);
});

describe("Context pack workflow", () => {
  test("builds a saved preview from the task and shows unavailable sources before explicit attachment", async () => {
    const api = server();
    const view = renderWithClient(<Harness />);
    fireEvent.click(view.getByText("Build a context pack"));
    fireEvent.change(view.getByLabelText("Context pack search"), {
      target: { value: "release regression" },
    });
    fireEvent.click(view.getByRole("button", { name: "Build and preview" }));
    await waitFor(() =>
      expect(view.getByText("Memory service is not configured.")).toBeDefined(),
    );
    expect(view.getByText("/work/project-a")).toBeDefined();
    expect(view.getByText(/Keep the public API stable/)).toBeDefined();
    expect(
      api.requests.find((request) => request.method === "POST")?.body,
    ).toEqual({
      taskContext: "Finish the release checks",
      searchQuery: "release regression",
      maxTokens: 12000,
    });
    expect(view.queryByText("Pack attached")).toBeNull();
    expect(api.requests.some((request) => request.path.endsWith("/send"))).toBe(
      false,
    );
    fireEvent.click(
      view.getByRole("button", { name: "Attach to next prompt" }),
    );
    expect(view.getByText("Pack attached")).toBeDefined();
    fireEvent.click(view.getByRole("button", { name: "Detach context pack" }));
    expect(view.queryByText("Pack attached")).toBeNull();
  });

  test("preserves the task and search draft when the build fails", async () => {
    server({ buildError: "Agent became busy; wait for its current turn." });
    const view = renderWithClient(<Harness />);
    fireEvent.click(view.getByText("Build a context pack"));
    fireEvent.change(view.getByLabelText("Context pack task"), {
      target: { value: "Keep this task" },
    });
    fireEvent.change(view.getByLabelText("Context pack search"), {
      target: { value: "Keep this search" },
    });
    fireEvent.click(view.getByRole("button", { name: "Build and preview" }));
    await waitFor(() =>
      expect(
        view.getByText("Agent became busy; wait for its current turn."),
      ).toBeDefined(),
    );
    expect(
      (view.getByLabelText("Context pack task") as HTMLTextAreaElement).value,
    ).toBe("Keep this task");
    expect(
      (view.getByLabelText("Context pack search") as HTMLInputElement).value,
    ).toBe("Keep this search");
  });

  test.each([
    "expired",
    "unsupported",
  ])("allows review but prevents attaching an %s pack", async (condition) => {
    const pack = savedPack();
    if (condition === "expired")
      pack.expiresAt = new Date(Date.now() - 1000).toISOString();
    else pack.binding.contextTokens = null;
    server({ pack, existing: true });
    const view = renderWithClient(<Harness />);
    await waitFor(() => expect(view.getAllByRole("option").length).toBe(2));
    fireEvent.change(view.getByLabelText("Saved context packs"), {
      target: { value: pack.id },
    });
    await waitFor(() =>
      expect(
        view.getByRole("button", { name: "Attach to next prompt" }),
      ).toBeDefined(),
    );
    expect(
      (
        view.getByRole("button", {
          name: "Attach to next prompt",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(view.getByText(/Keep the public API stable/)).toBeDefined();
  });

  test("demo mode performs no live context requests", async () => {
    const api = server();
    useUiStore.getState().setMockMode(true);
    const view = renderWithClient(<Harness />);
    expect(view.getByText(/Turn off demo mode/)).toBeDefined();
    await Promise.resolve();
    expect(api.requests).toHaveLength(0);
  });

  test.each([
    false,
    true,
  ])("Agents page sends the selected pack ID and preserves a rejected prompt: rejected=%s", async (rejected) => {
    const api = server({
      ...(rejected && {
        sendError: "This context pack is stale. Build a new pack.",
      }),
    });
    const { AgentsPage } = await import("../../../pages/Agents");
    const view = renderWithClient(<AgentsPage />);
    await waitFor(() =>
      expect(
        (view.getByLabelText("Send prompt to agent") as HTMLInputElement)
          .disabled,
      ).toBe(false),
    );
    fireEvent.change(view.getByLabelText("Send prompt to agent"), {
      target: { value: "Finish the release checks" },
    });
    fireEvent.click(view.getByText("Build a context pack"));
    fireEvent.click(view.getByRole("button", { name: "Build and preview" }));
    await waitFor(() =>
      expect(
        view.getByRole("button", { name: "Attach to next prompt" }),
      ).toBeDefined(),
    );
    fireEvent.click(
      view.getByRole("button", { name: "Attach to next prompt" }),
    );
    fireEvent.click(view.getByRole("button", { name: "Send Prompt" }));
    await waitFor(() =>
      expect(
        api.requests.some((request) => request.path.endsWith("/send")),
      ).toBe(true),
    );
    const sent = api.requests.find((request) => request.path.endsWith("/send"));
    expect(sent?.body).toEqual({
      type: "user",
      content: "Finish the release checks",
      contextPackId: "pack-1",
    });
    if (rejected) {
      await waitFor(() =>
        expect(
          view.getByText("This context pack is stale. Build a new pack."),
        ).toBeDefined(),
      );
      expect(
        (view.getByLabelText("Send prompt to agent") as HTMLInputElement).value,
      ).toBe("Finish the release checks");
      expect(view.getByText("Pack attached")).toBeDefined();
    } else {
      await waitFor(() =>
        expect(
          (view.getByLabelText("Send prompt to agent") as HTMLInputElement)
            .value,
        ).toBe(""),
      );
      expect(view.queryByText("Pack attached")).toBeNull();
    }
    expect(
      api.requests.filter((request) => request.path.endsWith("/send")),
    ).toHaveLength(1);
  });
});
