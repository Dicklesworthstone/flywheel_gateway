import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WebSocketProvider } from "../../lib/websocket-context";
import { useUiStore } from "../../stores/ui";
import { AgentsPage } from "../Agents";

try {
  GlobalRegistrator.register();
} catch {
  // Another web test may already have registered the DOM.
}
const { act, cleanup, fireEvent, render, waitFor } = await import(
  "@testing-library/react"
);
const originalFetch = globalThis.fetch;
const originalPageUrl = window.location.href;
const clients = new Set<QueryClient>();

function setPageUrl(url: string) {
  (
    window as unknown as { happyDOM: { setURL(value: string): void } }
  ).happyDOM.setURL(url);
}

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
            ...(["codex", "gemini"] as const).map((provider) => ({
              id: `isolated-${provider}`,
              credentialSource: "isolated",
              provider,
              workspaceId: `${provider}-workspace`,
              name: `${provider} isolated`,
              status: "verified",
            })),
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

function renderAgents(createSocket?: (url: string) => WebSocket) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  });
  clients.add(client);
  const view = render(
    <QueryClientProvider client={client}>
      {createSocket ? (
        <WebSocketProvider
          url="ws://gateway.test/ws"
          __testCreateWebSocket={createSocket}
        >
          <AgentsPage />
        </WebSocketProvider>
      ) : (
        <AgentsPage />
      )}
    </QueryClientProvider>,
  );
  return { ...view, client };
}

function retainedCursor(
  agentId: string,
  position: number,
  createdAt = Date.now(),
) {
  return (
    "retained:" +
    Buffer.from(
      JSON.stringify({ id: agentId, sortValue: position, createdAt }),
    ).toString("base64url")
  );
}

function retainedChunk(
  agentId: string,
  position: number,
  content: string,
  sequence = position,
) {
  return {
    cursor: retainedCursor(agentId, position),
    sequence,
    timestamp: new Date(Date.UTC(2026, 11, 1) + position).toISOString(),
    type: "text",
    content,
  };
}

function historyAgent(agentId: string, runtimeAvailable = false) {
  return {
    agentId,
    name: agentId,
    state: runtimeAvailable ? "idle" : "terminated",
    driver: runtimeAvailable ? "sdk" : null,
    runtimeAvailable,
    metadataSource: runtimeAvailable ? "live" : "saved",
    createdAt: "2026-12-01T12:00:00.000Z",
    lastActivityAt: "2026-12-02T12:00:00.000Z",
  };
}

interface HistoryRequest {
  agentId: string;
  cursor: string | null;
  signal: AbortSignal | undefined;
}

function connectHistory(
  inventory: (url: URL) => ReturnType<typeof historyAgent>[],
  output: (request: HistoryRequest) => Response | Promise<Response>,
) {
  const requests: HistoryRequest[] = [];
  globalThis.fetch = mock(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input), "http://gateway.test");
      if (url.pathname === "/api/agents") {
        return Response.json({ data: inventory(url), hasMore: false });
      }
      if (/^\/api\/agents\/[^/]+\/output$/.test(url.pathname)) {
        expect(url.searchParams.get("limit")).toBe("1000");
        const request = {
          agentId: decodeURIComponent(url.pathname.split("/")[3]!),
          cursor: url.searchParams.get("cursor"),
          signal: init?.signal ?? undefined,
        };
        requests.push(request);
        return output(request);
      }
      if (/^\/api\/agents\/[^/]+$/.test(url.pathname)) {
        return Response.json({
          data: {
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
  return requests;
}

beforeEach(() => {
  useUiStore.getState().setMockMode(false);
});

afterEach(() => {
  cleanup();
  for (const client of clients) client.clear();
  clients.clear();
  globalThis.fetch = originalFetch;
  setPageUrl(originalPageUrl);
});

describe("Agent incident review", () => {
  test("opens the handoff from the review link when its agent and offer are outside the current inventory", async () => {
    setPageUrl(
      "http://gateway.test/agents?agentId=retired-source&handoffId=review-offer#handoffs",
    );
    connectHistory(
      () => [historyAgent("another-agent")],
      () => Response.json({ data: [] }),
    );
    const fallbackFetch = globalThis.fetch;
    const requests: string[] = [];
    globalThis.fetch = mock(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        requests.push(url);
        if (url === "/api/handoffs/review-offer") {
          return Response.json({
            data: {
              id: "review-offer",
              phase: "cancelled",
              sourceAgentId: "retired-source",
              targetAgentId: null,
              projectId: "work",
              urgency: "normal",
              reason: "user_requested",
              createdAt: "2026-12-01T12:00:00Z",
              updatedAt: "2026-12-01T12:01:00Z",
              expiresAt: "2026-12-01T12:05:00Z",
            },
          });
        }
        if (url === "/api/handoffs/review-offer/context")
          return Response.json({ data: { context: null } });
        return fallbackFetch(input, init);
      },
    ) as unknown as typeof fetch;
    const view = renderAgents();
    await view.findByText("review-offer");
    expect(requests).toContain("/api/handoffs/review-offer/context");
    expect(requests).toContain("/api/agents/retired-source");
  });

  test("refreshes the exact linked runtime after lifecycle events even when it is outside the inventory page", async () => {
    const agentId = "linked-runtime";
    setPageUrl(`http://gateway.test/agents?agentId=${agentId}`);
    let runtimeAvailable = true;
    let selectedReads = 0;
    connectHistory(
      () => [historyAgent("other-session")],
      ({ agentId: requested }) =>
        Response.json({
          data: [
            retainedChunk(
              requested,
              1,
              runtimeAvailable
                ? "Live work before exit"
                : "Retained work after exit",
            ),
          ],
          hasMore: false,
          nextCursor: retainedCursor(requested, 1),
        }),
    );
    const fallbackFetch = globalThis.fetch;
    globalThis.fetch = mock(
      async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input) === `/api/agents/${agentId}`) {
          selectedReads++;
          return Response.json({
            data: historyAgent(agentId, runtimeAvailable),
          });
        }
        return fallbackFetch(input, init);
      },
    ) as unknown as typeof fetch;
    const socket = {
      readyState: 0,
      send: mock((_message: string) => {}),
      close: () => {
        socket.readyState = 3;
      },
      onopen: null as (() => void) | null,
      onmessage: null as ((event: { data: string }) => void) | null,
      onclose: null as (() => void) | null,
      onerror: null as (() => void) | null,
    };
    const view = renderAgents(() => socket as unknown as WebSocket);
    await view.findByText("Live work before exit");
    await act(async () => {
      socket.readyState = 1;
      socket.onopen?.();
    });
    expect(
      (view.getByLabelText("Send prompt to agent") as HTMLInputElement)
        .disabled,
    ).toBe(false);
    const readsBeforeExit = selectedReads;
    runtimeAvailable = false;
    await act(async () => {
      socket.onmessage?.({
        data: JSON.stringify({
          type: "message",
          message: {
            id: "runtime-exited",
            channel: `agent:state:${agentId}`,
            payload: { currentState: "terminated" },
          },
        }),
      });
    });
    await view.findByText("Retained work after exit");
    expect(selectedReads).toBeGreaterThan(readsBeforeExit);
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
  });

  test("opens a notification's saved session outside the loaded page and reviews its exact incident without restarting work", async () => {
    const agentId = "saved-linked";
    setPageUrl(`http://gateway.test/agents?agentId=${agentId}`);
    const outputRequests = connectHistory(
      () => [historyAgent("unrelated-live-owner", true)],
      ({ agentId: requested }) =>
        Response.json({
          data: [retainedChunk(requested, 1, `Retained work for ${requested}`)],
          hasMore: false,
          nextCursor: retainedCursor(requested, 1),
        }),
    );
    const fallbackFetch = globalThis.fetch;
    const writes: string[] = [];
    let reviewed = false;
    globalThis.fetch = mock(
      async (input: string | URL | Request, init?: RequestInit) => {
        const path = String(input);
        if (init?.method && init.method !== "GET") writes.push(path);
        if (path === `/api/agents/${agentId}`) {
          return Response.json({ data: historyAgent(agentId) });
        }
        if (path === `/api/agents/${agentId}/incidents/current`) {
          return Response.json({
            data: {
              incident: {
                id: "failure-before-cleanup",
                agentId,
                kind: "failed",
                active: !reviewed,
                createdAt: "2026-12-01T12:00:00.000Z",
                recoveryCheckpointId: "checkpoint-retained",
              },
            },
          });
        }
        if (
          path ===
          `/api/agents/${agentId}/incidents/failure-before-cleanup/acknowledge`
        ) {
          expect(init?.method).toBe("POST");
          expect(init?.body).toBeUndefined();
          reviewed = true;
          return Response.json({ data: { incident: { active: false } } });
        }
        return fallbackFetch(input, init);
      },
    ) as unknown as typeof fetch;

    const view = renderAgents();
    await view.findByText(`Retained work for ${agentId}`);
    await view.findByRole("heading", { name: "Agent failure needs review" });
    expect(view.getByText("checkpoint-retained")).toBeDefined();
    expect(
      view.getByRole("heading", { name: "Saved Agent Output" }),
    ).toBeDefined();
    expect(
      (view.getByLabelText("Send prompt to agent") as HTMLInputElement)
        .disabled,
    ).toBe(true);
    for (const name of [
      "Interrupt (SIGINT)",
      "Save checkpoint now",
      "Enable Auto-Checkpoint",
    ]) {
      expect(
        (view.getByRole("button", { name }) as HTMLButtonElement).disabled,
      ).toBe(true);
    }
    expect(outputRequests.length).toBeGreaterThan(0);
    expect(outputRequests.every((request) => request.agentId === agentId)).toBe(
      true,
    );
    fireEvent.click(
      view.getByRole("button", { name: "Mark incident reviewed" }),
    );
    await waitFor(() =>
      expect(
        view.queryByRole("region", { name: "Agent incident" }) === null,
      ).toBe(true),
    );
    expect(writes).toEqual([
      `/api/agents/${agentId}/incidents/failure-before-cleanup/acknowledge`,
    ]);
    expect(view.getByText(`Retained work for ${agentId}`)).toBeDefined();
    expect(
      (view.getByLabelText("Send prompt to agent") as HTMLInputElement)
        .disabled,
    ).toBe(true);
  });

  test("keeps a missing notification target selected until the operator explicitly chooses loaded sessions", async () => {
    setPageUrl("http://gateway.test/agents?agentId=missing-session");
    const outputRequests = connectHistory(
      () => [historyAgent("live-owner", true)],
      ({ agentId }) =>
        Response.json({
          data: [
            {
              sequence: 1,
              timestamp: "2026-12-01T12:00:00.000Z",
              type: "text",
              content: `Output for ${agentId}`,
            },
          ],
        }),
    );
    const fallbackFetch = globalThis.fetch;
    globalThis.fetch = mock(
      async (input: string | URL | Request, init?: RequestInit) => {
        const path = String(input);
        if (path === "/api/agents/missing-session") {
          return Response.json(
            { error: { message: "Session is unavailable" } },
            { status: 404 },
          );
        }
        if (path === "/api/agents/missing-session/incidents/current") {
          return Response.json(
            { error: { message: "Session is unavailable" } },
            { status: 404 },
          );
        }
        return fallbackFetch(input, init);
      },
    ) as unknown as typeof fetch;

    const view = renderAgents();
    await view.findByText(
      /Could not load session missing-session: Session is unavailable/,
    );
    expect(outputRequests).toHaveLength(0);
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
      view.queryByRole("button", { name: "Mark incident reviewed" }),
    ).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "Show loaded sessions" }));
    await view.findByText("Output for live-owner");
    expect(
      outputRequests.every((request) => request.agentId === "live-owner"),
    ).toBe(true);
    expect(
      (view.getByLabelText("Send prompt to agent") as HTMLInputElement)
        .disabled,
    ).toBe(false);
  });

  test("refreshes a superseded incident after a conflict and requires a separate review of its replacement", async () => {
    const agentId = "changing-incident";
    connectHistory(
      () => [historyAgent(agentId)],
      () => Response.json({ data: [], hasMore: false }),
    );
    const fallbackFetch = globalThis.fetch;
    const acknowledgements: string[] = [];
    let episode = "initial-failure";
    let reviewed = false;
    globalThis.fetch = mock(
      async (input: string | URL | Request, init?: RequestInit) => {
        const path = String(input);
        if (path === `/api/agents/${agentId}/incidents/current`) {
          return Response.json({
            data: {
              incident: {
                id: episode,
                agentId,
                kind: episode === "initial-failure" ? "failed" : "stalled",
                active: !reviewed,
                createdAt: "2026-12-01T12:00:00.000Z",
              },
            },
          });
        }
        if (path.endsWith("/acknowledge")) {
          expect(init?.method).toBe("POST");
          acknowledgements.push(path);
          if (episode === "initial-failure") {
            episode = "new-stall";
            return Response.json(
              {
                error: {
                  code: "AGENT_RECOVERY_CONFLICT",
                  message: "This incident has been superseded",
                },
              },
              { status: 409 },
            );
          }
          reviewed = true;
          return Response.json({ data: { incident: { active: false } } });
        }
        return fallbackFetch(input, init);
      },
    ) as unknown as typeof fetch;

    const view = renderAgents();
    await view.findByRole("heading", { name: "Agent failure needs review" });
    fireEvent.click(
      view.getByRole("button", { name: "Mark incident reviewed" }),
    );
    await view.findByRole("heading", { name: "Agent stall needs review" });
    await view.findByText("This incident has been superseded");
    expect(acknowledgements).toEqual([
      `/api/agents/${agentId}/incidents/initial-failure/acknowledge`,
    ]);
    fireEvent.click(
      view.getByRole("button", { name: "Mark incident reviewed" }),
    );
    await waitFor(() =>
      expect(
        view.queryByRole("region", { name: "Agent incident" }) === null,
      ).toBe(true),
    );
    expect(acknowledgements).toEqual([
      `/api/agents/${agentId}/incidents/initial-failure/acknowledge`,
      `/api/agents/${agentId}/incidents/new-stall/acknowledge`,
    ]);
  });
});

describe("Agent inventory", () => {
  test("searches retained output globally when no sessions are loaded", async () => {
    const searchRequests: URL[] = [];
    globalThis.fetch = mock(async (input: string | URL | Request) => {
      const url = new URL(String(input), "http://gateway.test");
      if (url.pathname === "/api/search/outputs/stream") {
        searchRequests.push(url);
        return Response.json({
          data: [
            {
              id: "retained-outside-inventory",
              agentId: "retired-agent",
              snippet: "deployment failed",
              timestamp: "2026-01-01T12:34:00Z",
              isError: true,
            },
          ],
          hasMore: false,
        });
      }
      return Response.json({ data: [], hasMore: false, total: 0 });
    }) as unknown as typeof fetch;
    const view = renderAgents();
    fireEvent.input(
      view.getByRole("searchbox", { name: "Search all agent output" }),
      { target: { value: "deployment" } },
    );
    fireEvent.submit(
      view.getByRole("button", { name: "Search All Output" }).closest("form")!,
    );
    await view.findByText("deployment failed");
    expect(view.getByText("retired-agent")).toBeTruthy();
    expect(searchRequests).toHaveLength(1);
    expect(searchRequests[0]?.searchParams.has("agentId")).toBe(false);
  });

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
          const agentId = url.pathname.split("/")[3]!;
          return Response.json({
            data: [
              retainedChunk(agentId, 1, "Retained work from the saved session"),
            ],
            hasMore: false,
            nextCursor: retainedCursor(agentId, 1),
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

describe("Saved output pagination", () => {
  test("keeps retained positions distinct, retries the same page, and restarts history on refresh", async () => {
    const agentId = "saved-paged";
    const firstCursor = retainedCursor(agentId, 2);
    const secondCursor = retainedCursor(agentId, 3);
    let continuationAttempts = 0;
    const requests = connectHistory(
      () => [historyAgent(agentId)],
      ({ cursor }) => {
        if (cursor === null) {
          return Response.json({
            data: [
              retainedChunk(agentId, 1, "First retained line", 7),
              retainedChunk(agentId, 2, "Second retained line", 7),
            ],
            hasMore: true,
            nextCursor: firstCursor,
          });
        }
        if (cursor === firstCursor) {
          continuationAttempts++;
          if (continuationAttempts === 1) {
            return Response.json(
              { error: { message: "Temporary read failure" } },
              { status: 503 },
            );
          }
          return Response.json({
            data: [
              retainedChunk(agentId, 2, "Second retained line", 7),
              retainedChunk(agentId, 3, "Third retained line", 7),
            ],
            hasMore: true,
            nextCursor: secondCursor,
          });
        }
        return Response.json({
          data: [retainedChunk(agentId, 4, "Fourth retained line", 7)],
          hasMore: false,
          nextCursor: retainedCursor(agentId, 4),
        });
      },
    );
    const view = renderAgents();
    await view.findByText("First retained line");
    await view.findByText("Second retained line");
    fireEvent.click(
      view.getByRole("button", { name: "Load more retained output" }),
    );
    await view.findByText("Failed to load retained output (503).");
    expect(view.getByText("First retained line")).toBeDefined();
    expect(view.getByText("Second retained line")).toBeDefined();
    fireEvent.click(
      view.getByRole("button", { name: "Retry retained output" }),
    );
    await view.findByText("Third retained line");
    expect(view.getAllByText("Second retained line")).toHaveLength(1);
    expect(requests.map((request) => request.cursor)).toEqual([
      null,
      firstCursor,
      firstCursor,
    ]);
    fireEvent.click(
      view.getByRole("button", { name: "Load more retained output" }),
    );
    await view.findByText("Fourth retained line");
    expect(
      view.queryByRole("button", { name: "Load more retained output" }),
    ).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "Refresh Output" }));
    await waitFor(() =>
      expect(view.getByRole("log").textContent).not.toContain(
        "Fourth retained line",
      ),
    );
    await view.findByText("First retained line");
    expect(view.queryByText("Third retained line")).toBeNull();
    expect(requests.map((request) => request.cursor)).toEqual([
      null,
      firstCursor,
      firstCursor,
      secondCursor,
      null,
    ]);
  });

  test("rejects foreign, missing, repeated and regressing cursors without losing the accepted window", async () => {
    const agentId = "saved-invalid-page";
    const currentCursor = retainedCursor(agentId, 5);
    const invalidPages = [
      {
        data: [retainedChunk(agentId, 6, "Rejected retained fragment")],
        hasMore: true,
        nextCursor: retainedCursor("another-agent", 6),
      },
      {
        data: [retainedChunk(agentId, 6, "Rejected retained fragment")],
        hasMore: true,
      },
      {
        data: [retainedChunk(agentId, 5, "Rejected retained fragment")],
        hasMore: true,
        nextCursor: retainedCursor(agentId, 5, Date.now() + 1000),
      },
      {
        data: [retainedChunk(agentId, 4, "Rejected retained fragment")],
        hasMore: false,
        nextCursor: retainedCursor(agentId, 4),
      },
      {
        data: [retainedChunk("another-agent", 6, "Rejected retained fragment")],
        hasMore: false,
        nextCursor: retainedCursor(agentId, 6),
      },
    ];
    for (const invalidPage of invalidPages) {
      let repaired = false;
      const requests = connectHistory(
        () => [historyAgent(agentId)],
        ({ cursor }) =>
          Response.json(
            cursor === null
              ? {
                  data: [retainedChunk(agentId, 5, "Accepted history")],
                  hasMore: true,
                  nextCursor: currentCursor,
                }
              : repaired
                ? {
                    data: [retainedChunk(agentId, 6, "Recovered next page")],
                    hasMore: false,
                    nextCursor: retainedCursor(agentId, 6),
                  }
                : invalidPage,
          ),
      );
      const view = renderAgents();
      await view.findByText("Accepted history");
      fireEvent.click(
        view.getByRole("button", { name: "Load more retained output" }),
      );
      await view.findByText(
        "The gateway returned an invalid retained output page. Refresh Output to restart.",
      );
      expect(view.getByText("Accepted history")).toBeDefined();
      expect(view.queryByText("Rejected retained fragment")).toBeNull();
      repaired = true;
      fireEvent.click(
        view.getByRole("button", { name: "Retry retained output" }),
      );
      await view.findByText("Recovered next page");
      expect(requests.map((request) => request.cursor)).toEqual([
        null,
        currentCursor,
        currentCursor,
      ]);
      cleanup();
      view.client.clear();
      clients.delete(view.client);
    }
  });

  test("cancels an old session page and starts fresh when selection or inventory filters change", async () => {
    const firstId = "saved-first";
    const secondId = "saved-second";
    const liveId = "live-filtered";
    const firstCursor = retainedCursor(firstId, 1);
    let finishOldPage: ((response: Response) => void) | undefined;
    const requests = connectHistory(
      (url) => {
        const filter = url.searchParams.get("runtimeAvailable");
        if (filter === "true") return [historyAgent(liveId, true)];
        const saved = [historyAgent(firstId), historyAgent(secondId)];
        return filter === "false"
          ? saved
          : [...saved, historyAgent(liveId, true)];
      },
      ({ agentId, cursor }) => {
        if (agentId === liveId) {
          return Response.json({
            data: [
              { sequence: 1, type: "text", content: "Live console content" },
            ],
          });
        }
        if (agentId === firstId && cursor !== null) {
          return new Promise<Response>((resolve) => {
            finishOldPage = resolve;
          });
        }
        return Response.json({
          data: [
            retainedChunk(
              agentId,
              1,
              agentId === firstId
                ? "First session start"
                : "Second session start",
            ),
          ],
          hasMore: agentId === firstId,
          nextCursor:
            agentId === firstId ? firstCursor : retainedCursor(secondId, 1),
        });
      },
    );
    const view = renderAgents();
    await view.findByText("First session start");
    fireEvent.click(
      view.getByRole("button", { name: "Load more retained output" }),
    );
    await waitFor(() => expect(finishOldPage).toBeDefined());
    const pending = requests.find((request) => request.cursor === firstCursor)!;
    fireEvent.click(view.getAllByRole("button", { name: "Inspect" })[1]!);
    await view.findByText("Second session start");
    await waitFor(() => expect(pending.signal?.aborted).toBe(true));
    await act(async () => {
      finishOldPage?.(
        Response.json({
          data: [retainedChunk(firstId, 2, "Late first-session page")],
          hasMore: false,
          nextCursor: retainedCursor(firstId, 2),
        }),
      );
    });
    expect(view.queryByText("Late first-session page")).toBeNull();
    expect(view.queryByText("First session start")).toBeNull();
    expect(
      requests
        .filter((request) => request.agentId === secondId)
        .map((request) => request.cursor),
    ).toEqual([null]);
    await waitFor(() =>
      expect(
        view.client.getQueryCache().find({
          queryKey: ["retained-agent-output", firstId, "all"],
          exact: true,
        }),
      ).toBeUndefined(),
    );
    fireEvent.change(view.getByLabelText("Agent inventory"), {
      target: { value: "live" },
    });
    await view.findByText("Live console content");
    expect(
      view.queryByRole("button", { name: "Load more retained output" }),
    ).toBeNull();
    expect(
      (view.getByLabelText("Send prompt to agent") as HTMLInputElement)
        .disabled,
    ).toBe(false);
    fireEvent.change(view.getByLabelText("Agent inventory"), {
      target: { value: "saved" },
    });
    await view.findByText("First session start");
    expect(view.queryByText("Live console content")).toBeNull();
    expect(view.queryByText("Late first-session page")).toBeNull();
    expect(
      requests
        .filter((request) => request.agentId === firstId)
        .map((request) => request.cursor),
    ).toEqual([null, firstCursor, null]);
  });

  test("isolates pending retained pages when the same agent becomes live and later saved again", async () => {
    const agentId = "changing-owner";
    const firstCursor = retainedCursor(agentId, 1);
    let runtimeAvailable = false;
    let finishSavedPage: ((response: Response) => void) | undefined;
    const requests = connectHistory(
      () => [historyAgent(agentId, runtimeAvailable)],
      ({ cursor }) => {
        if (runtimeAvailable) {
          return Response.json({
            data: [
              { sequence: 1, type: "text", content: "Current live output" },
            ],
          });
        }
        if (cursor !== null) {
          return new Promise<Response>((resolve) => {
            finishSavedPage = resolve;
          });
        }
        return Response.json({
          data: [retainedChunk(agentId, 1, "Retained starting point")],
          hasMore: true,
          nextCursor: firstCursor,
        });
      },
    );
    const view = renderAgents();
    await view.findByText("Retained starting point");
    fireEvent.click(
      view.getByRole("button", { name: "Load more retained output" }),
    );
    await waitFor(() => expect(finishSavedPage).toBeDefined());
    const pending = requests.find((request) => request.cursor === firstCursor)!;
    runtimeAvailable = true;
    await act(async () => {
      await view.client.invalidateQueries({ queryKey: ["agents", "list"] });
    });
    await view.findByText("Current live output");
    expect(view.queryByText("Retained starting point")).toBeNull();
    await waitFor(() => expect(pending.signal?.aborted).toBe(true));
    await act(async () => {
      finishSavedPage?.(
        Response.json({
          data: [retainedChunk(agentId, 2, "Late saved output")],
          hasMore: false,
          nextCursor: retainedCursor(agentId, 2),
        }),
      );
    });
    expect(view.queryByText("Late saved output")).toBeNull();
    expect(
      view.queryByRole("button", { name: "Load more retained output" }),
    ).toBeNull();
    runtimeAvailable = false;
    await act(async () => {
      await view.client.invalidateQueries({ queryKey: ["agents", "list"] });
    });
    await view.findByText("Retained starting point");
    expect(view.queryByText("Current live output")).toBeNull();
    expect(view.queryByText("Late saved output")).toBeNull();
    expect(
      (view.getByLabelText("Send prompt to agent") as HTMLInputElement)
        .disabled,
    ).toBe(true);
    expect(requests.map((request) => request.cursor)).toEqual([
      null,
      firstCursor,
      null,
      null,
    ]);
  });

  test("bounds the cached history window while continuing beyond one thousand chunks", async () => {
    const agentId = "saved-long-history";
    const firstCursor = retainedCursor(agentId, 700);
    connectHistory(
      () => [historyAgent(agentId)],
      ({ cursor }) =>
        Response.json({
          data: Array.from(
            { length: cursor === null ? 700 : 701 },
            (_, index) => {
              const position = cursor === null ? index + 1 : index + 700;
              return retainedChunk(
                agentId,
                position,
                `Retained chunk ${position}`,
              );
            },
          ),
          hasMore: cursor === null,
          nextCursor:
            cursor === null ? firstCursor : retainedCursor(agentId, 1400),
        }),
    );
    const view = renderAgents();
    fireEvent.click(
      await view.findByRole("button", { name: "Load more retained output" }),
    );
    type CachedWindow = {
      pages: Array<{ lines: Array<{ id: string; content: string }> }>;
      pageParams: string[];
    };
    const cached = () =>
      view.client.getQueryData<CachedWindow>([
        "retained-agent-output",
        agentId,
        "all",
      ]);
    await waitFor(() => expect(cached()?.pages[0]?.lines).toHaveLength(1000));
    expect(cached()?.pages).toHaveLength(1);
    expect(cached()?.pageParams).toHaveLength(1);
    const lines = cached()!.pages[0]!.lines;
    expect(lines[0]?.content).toBe("Retained chunk 401");
    expect(lines.at(-1)?.content).toBe("Retained chunk 1400");
    expect(new Set(lines.map((line) => line.id)).size).toBe(1000);
    expect(
      view.queryByRole("button", { name: "Load more retained output" }),
    ).toBeNull();
  });
});

describe("Agent creation routing opt-in", () => {
  test("selecting an isolated account binds its workspace and SDK backend for direct and preset creation", async () => {
    const creations = connect({ account: true, preset: "success" });
    const view = renderAgents();
    await waitFor(() =>
      expect(
        view.getByText("Work isolated · claude · account-workspace (verified)"),
      ).toBeDefined(),
    );
    expect(view.queryByText("Same-name vault")).toBeNull();
    expect(
      (
        view.getByText(
          "Cooling account · claude · account-workspace (cooldown)",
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
    ).toBe(false);
    expect(
      (
        view.getByRole("option", {
          name: "Tmux Driver (pinned)",
        }) as HTMLOptionElement
      ).disabled,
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

  for (const provider of ["codex", "gemini"] as const) {
    test(`selecting an isolated ${provider} account preserves its provider and ACP driver through routing and presets`, async () => {
      const creations = connect({ account: true, preset: "success" });
      const view = renderAgents();
      await view.findByText(
        `${provider} isolated · ${provider} · ${provider}-workspace (verified)`,
      );
      fireEvent.change(view.getByLabelText("Agent account"), {
        target: { value: `isolated-${provider}` },
      });
      expect(
        (view.getByLabelText("Agent driver") as HTMLSelectElement).value,
      ).toBe("acp");
      expect(
        (view.getByLabelText("Model provider") as HTMLSelectElement).value,
      ).toBe(provider);
      expect(
        (view.getByLabelText("Model provider") as HTMLSelectElement).disabled,
      ).toBe(true);
      expect(
        (view.getByLabelText("New session workspace ID") as HTMLInputElement)
          .value,
      ).toBe(`${provider}-workspace`);
      expect(
        (
          view.getByRole("option", {
            name: "SDK Driver (pinned)",
          }) as HTMLOptionElement
        ).disabled,
      ).toBe(true);
      fireEvent.click(view.getByLabelText("Use routing for new sessions"));
      fireEvent.click(view.getByRole("button", { name: "Spawn Agent" }));
      await waitFor(() => expect(creations).toHaveLength(1));
      expect(creations[0]).toEqual({
        workingDirectory: "/data/projects",
        workspaceId: `${provider}-workspace`,
        accountId: `isolated-${provider}`,
        provider,
        driver: "acp",
        routing: { enabled: true },
      });
      fireEvent.click(view.getByRole("button", { name: /Coding preset/ }));
      await waitFor(() => expect(creations).toHaveLength(2));
      expect(creations[1]).toEqual({
        workingDirectory: "/data/projects",
        workspaceId: `${provider}-workspace`,
        accountId: `isolated-${provider}`,
        driver: "acp",
      });
    });
  }

  test("a Claude profile can select an isolated ACP adapter without changing its account or workspace", async () => {
    const creations = connect({ account: true });
    const view = renderAgents();
    await view.findByText(
      "Work isolated · claude · account-workspace (verified)",
    );
    fireEvent.change(view.getByLabelText("Agent account"), {
      target: { value: "isolated-work" },
    });
    fireEvent.change(view.getByLabelText("Agent driver"), {
      target: { value: "acp" },
    });
    fireEvent.click(view.getByRole("button", { name: "Spawn Agent" }));
    await waitFor(() => expect(creations).toHaveLength(1));
    expect(creations[0]).toMatchObject({
      provider: "claude",
      driver: "acp",
      accountId: "isolated-work",
      workspaceId: "account-workspace",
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
