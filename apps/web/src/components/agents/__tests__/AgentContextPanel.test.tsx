import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  AgentContextHealth,
  ContextAutomationAttempt,
  ContextAutomationHistory,
  ContextAutomationStatus,
} from "../../../hooks/useAgentContext";
import { WebSocketProvider } from "../../../lib/websocket-context";
import { AgentsPage } from "../../../pages/Agents";
import { useUiStore } from "../../../stores/ui";
import { AgentContextPanel } from "../AgentContextPanel";

try {
  GlobalRegistrator.register();
} catch {
  // Another web test may already have registered the DOM.
}
const { act, cleanup, fireEvent, render, waitFor } = await import(
  "@testing-library/react"
);
const originalFetch = globalThis.fetch;
const clients = new Set<QueryClient>();
const recordedAt = "2026-11-30T10:00:00.000Z";

function health(agentId: string): AgentContextHealth {
  return {
    sessionId: agentId,
    status: "critical",
    currentTokens: 8500,
    maxTokens: 10000,
    percentUsed: 85,
    usageKnown: true,
    tokenEstimate: true,
    suggestion: "Context usage is elevated.",
    checkedAt: recordedAt,
  };
}

function status(agentId: string): ContextAutomationStatus {
  return {
    agentId,
    policy: {
      agentId,
      subjectId: `lineage:${agentId}`,
      enabled: false,
      revision: 7,
      thresholds: { warning: 75, critical: 85, emergency: 95 },
      targetReduction: 0.3,
      cooldownMs: 300000,
      maxActionsPerHour: 3,
      strategy: "checkpoint_and_restart",
      updatedAt: recordedAt,
    },
    state: "disabled",
    reason: "Automatic context policy is disabled.",
    lastSample: null,
    lastAttempt: null,
    prepared: null,
    nextEligibleAt: null,
    capabilities: { prepare: true, compact: true, rotate: true, reason: null },
  };
}

function attempt(
  agentId: string,
  overrides: Partial<ContextAutomationAttempt> = {},
): ContextAutomationAttempt {
  return {
    id: "attempt-1",
    agentId,
    subjectId: `lineage:${agentId}`,
    action: "rotate",
    status: "applied",
    startedAt: recordedAt,
    completedAt: "2026-11-30T10:00:01.000Z",
    reason: null,
    policyRevision: 7,
    acknowledgedAt: null,
    acknowledgedBy: null,
    result: {
      changed: true,
      beforeTokens: 9500,
      afterTokens: 5500,
      reduction: 4000,
      reductionPercent: 42.1,
      tokenEstimate: true,
      checkpointId: "checkpoint-real",
      replacementAgentId: "replacement-agent",
    },
    ...overrides,
  };
}

function response(data: unknown, code = 200) {
  return new Response(JSON.stringify({ data }), {
    status: code,
    headers: { "Content-Type": "application/json" },
  });
}

function failure(message: string, code = 409) {
  return new Response(JSON.stringify({ error: { message } }), {
    status: code,
    headers: { "Content-Type": "application/json" },
  });
}

interface RecordedRequest {
  url: string;
  init: RequestInit | undefined;
}

function server(
  handle: (
    request: RecordedRequest,
  ) => Response | undefined | Promise<Response | undefined> = () => undefined,
) {
  const requests: RecordedRequest[] = [];
  const statuses = new Map<string, ContextAutomationStatus>();
  const readings = new Map<string, AgentContextHealth>();
  const histories = new Map<string, ContextAutomationHistory>();
  globalThis.fetch = mock(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = { url: String(input), init };
      requests.push(request);
      const handled = await handle(request);
      if (handled) return handled;
      const parts = /^\/api\/sessions\/([^/]+)\/context\/(.*)$/.exec(
        request.url,
      );
      if (!parts) return response([]);
      const agentId = decodeURIComponent(parts[1]!);
      const suffix = parts[2];
      const current = statuses.get(agentId) ?? status(agentId);
      if (suffix === "automation" && init?.method === "PUT") {
        const body = JSON.parse(String(init.body)) as {
          enabled: boolean;
          expectedRevision: number;
        };
        if (body.expectedRevision !== current.policy.revision)
          return failure("Policy revision changed. Refresh and try again.");
        const updated = {
          ...current,
          policy: {
            ...current.policy,
            enabled: body.enabled,
            revision: current.policy.revision + 1,
          },
          state: body.enabled ? "deferred" : "disabled",
          reason: body.enabled
            ? "Waiting for an idle boundary."
            : "Automatic context policy is disabled.",
        };
        statuses.set(agentId, updated);
        return response(updated);
      }
      if (init?.method && init.method !== "GET")
        return failure("Unexpected context mutation", 500);
      if (suffix === "health")
        return response(readings.get(agentId) ?? health(agentId));
      if (suffix === "automation") return response(current);
      if (suffix === "automation/history?limit=20")
        return response(
          histories.get(agentId) ?? { samples: [], attempts: [] },
        );
      return failure("Unknown context endpoint", 404);
    },
  ) as unknown as typeof fetch;
  return { requests, statuses, readings, histories };
}

class Socket {
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  deliver(agentId: string) {
    this.onmessage?.({
      data: JSON.stringify({
        type: "message",
        message: {
          id: crypto.randomUUID(),
          channel: `session:health:${agentId}`,
          payload: { sessionId: agentId, timestamp: recordedAt },
        },
      }),
    });
  }
}

function renderPanel(
  options: { agentId?: string; isLive?: boolean; socket?: Socket } = {},
) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  });
  clients.add(client);
  const inspect = mock((_agentId: string) => {});
  const socket = options.socket;
  const createSocket = () => socket as unknown as WebSocket;
  function tree(agentId: string, isLive = options.isLive ?? true) {
    const panel = (
      <AgentContextPanel
        agentId={agentId}
        isLive={isLive}
        onInspectAgent={inspect}
      />
    );
    return (
      <QueryClientProvider client={client}>
        {socket ? (
          <WebSocketProvider __testCreateWebSocket={createSocket}>
            {panel}
          </WebSocketProvider>
        ) : (
          panel
        )}
      </QueryClientProvider>
    );
  }
  const view = render(tree(options.agentId ?? "source"));
  return {
    ...view,
    client,
    inspect,
    select: (id: string) => view.rerender(tree(id)),
  };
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

describe("live agent context management", () => {
  test("persists enable/disable with revisions and distinguishes policy from execution state", async () => {
    const api = server();
    const view = renderPanel();
    const toggle = (await view.findByLabelText(
      "Enable automatic context management",
    )) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    await view.findByText(
      /Estimated active context: 8,500 \/ 10,000 tokens \(85%\)/,
    );
    fireEvent.click(toggle);
    await view.findByText("State: deferred");
    expect(toggle.checked).toBe(true);
    expect(
      view.getAllByText(/Waiting for an idle boundary/).length,
    ).toBeGreaterThan(0);
    await waitFor(() => expect(toggle.disabled).toBe(false));
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.checked).toBe(false));
    const writes = api.requests.filter(
      (request) => request.init?.method === "PUT",
    );
    expect(
      writes.map((request) => JSON.parse(String(request.init?.body))),
    ).toEqual([
      { enabled: true, expectedRevision: 7 },
      { enabled: false, expectedRevision: 8 },
    ]);
    expect(api.statuses.get("source")?.policy.enabled).toBe(false);
  });

  test("keeps the saved policy on rejection and displays the real server error", async () => {
    const api = server(({ init }) =>
      init?.method === "PUT"
        ? failure("An administrator disabled this policy")
        : undefined,
    );
    const view = renderPanel();
    const toggle = (await view.findByLabelText(
      "Enable automatic context management",
    )) as HTMLInputElement;
    fireEvent.click(toggle);
    await view.findByText(
      "Context action failed: An administrator disabled this policy",
    );
    expect(toggle.checked).toBe(false);
    expect(
      api.requests.filter((request) => request.init?.method === "PUT"),
    ).toHaveLength(1);
  });

  test("shows unknown evidence and unsupported actions without inventing healthy zero usage", async () => {
    const api = server();
    api.readings.set("source", {
      ...health("source"),
      usageKnown: false,
      currentTokens: null,
      percentUsed: null,
      status: "unknown",
    });
    api.statuses.set("source", {
      ...status("source"),
      state: "unknown",
      capabilities: {
        prepare: false,
        compact: false,
        rotate: false,
        reason: "This driver cannot replace live history.",
      },
    });
    const view = renderPanel();
    await view.findByText(
      "Context usage unavailable. Automatic actions require usable context evidence.",
    );
    expect(view.queryByRole("progressbar")).toBeNull();
    expect(
      view.getByText("This driver cannot replace live history."),
    ).toBeTruthy();
    expect(
      (
        view.getByRole("button", {
          name: "Compact context now",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(
      (
        view.getByRole("button", {
          name: "Rotate context now",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(view.queryByText(/0 \/ 10,000 tokens/)).toBeNull();
  });

  test("distinguishes a no-op compaction from a verified applied reduction", async () => {
    let calls = 0;
    const api = server(({ url, init }) => {
      if (!url.endsWith("/compact") || init?.method !== "POST")
        return undefined;
      calls++;
      return response({
        sessionId: "source",
        compacted: calls > 1,
        targetMet: false,
        tokenEstimate: true,
        method: "extractive",
        beforeTokens: 8500,
        afterTokens: calls > 1 ? 6500 : 8500,
        reduction: calls > 1 ? 2000 : 0,
        reductionPercent: calls > 1 ? 23.5 : 0,
        safetyCheckpointId: calls > 1 ? "checkpoint-live" : undefined,
        appliedAt: recordedAt,
      });
    });
    const view = renderPanel();
    await view.findByLabelText("Enable automatic context management");
    fireEvent.click(view.getByRole("button", { name: "Compact context now" }));
    await view.findByText(
      "No context change was applied. The gateway found no safe reduction for this request.",
    );
    expect(view.queryByText(/Context compacted:/)).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "Compact context now" }));
    await view.findByText(/Context compacted: 8,500 → 6,500 estimated tokens/);
    expect(view.getByText(/Context compacted:/).textContent).toContain(
      "The requested reduction target was not reached.",
    );
    expect(view.getByText(/Context compacted:/).textContent).toContain(
      "checkpoint-live",
    );
    expect(
      api.requests
        .filter((request) => request.url.endsWith("/compact"))
        .map((request) => JSON.parse(String(request.init?.body))),
    ).toEqual([{}, {}]);
  });

  test("acknowledges an unresolved real attempt without re-enabling automation", async () => {
    const unresolved = attempt("source", {
      id: "attempt / interrupted",
      status: "interrupted",
      completedAt: null,
      reason: "The owner exited before recording an outcome.",
      result: {
        changed: true,
        uncertain: true,
        replacementRetained: true,
        replacementAgentId: "retained-agent",
        beforeTokens: 9500,
        afterTokens: 5500,
        checkpointId: "checkpoint-uncertain",
        tokenEstimate: true,
      },
    });
    const api = server(({ url, init }) => {
      if (!url.endsWith("/acknowledge") || init?.method !== "POST")
        return undefined;
      const reviewed = {
        ...unresolved,
        acknowledgedAt: recordedAt,
        acknowledgedBy: "operator",
      };
      api.statuses.set("source", {
        ...status("source"),
        lastAttempt: reviewed,
      });
      api.histories.set("source", { samples: [], attempts: [reviewed] });
      return response(reviewed);
    });
    api.statuses.set("source", {
      ...status("source"),
      state: "needs_review",
      lastAttempt: unresolved,
    });
    const view = renderPanel();
    await view.findByRole("heading", {
      name: "Review interrupted maintenance",
    });
    expect(
      view.getByText(/These planned values do not confirm an applied change/),
    ).toBeTruthy();
    fireEvent.click(
      view.getByRole("button", {
        name: "Inspect reported replacement retained-agent",
      }),
    );
    expect(view.inspect).toHaveBeenCalledWith("retained-agent");
    fireEvent.click(
      view.getByRole("button", {
        name: "Mark attempt reviewed and keep automation disabled",
      }),
    );
    await view.findByText(
      "Review recorded. Automation remains disabled until you explicitly enable it again.",
    );
    const write = api.requests.find((request) =>
      request.url.endsWith("/acknowledge"),
    );
    expect(write?.url).toBe(
      "/api/sessions/source/context/automation/attempts/attempt%20%2F%20interrupted/acknowledge",
    );
    expect(JSON.parse(String(write?.init?.body))).toEqual({
      acknowledge: true,
    });
    expect(
      (
        view.getByLabelText(
          "Enable automatic context management",
        ) as HTMLInputElement
      ).checked,
    ).toBe(false);
    expect(api.requests.some((request) => request.init?.method === "PUT")).toBe(
      false,
    );
  });

  test("offers replacement inspection from durable history without navigating historical receipts automatically", async () => {
    const api = server(({ url }) =>
      url.endsWith("/health") ? failure("Source agent ended", 404) : undefined,
    );
    api.histories.set("source", { samples: [], attempts: [attempt("source")] });
    const view = renderPanel({ isLive: false });
    await view.findByRole("button", {
      name: "Inspect replacement replacement-agent",
    });
    expect(view.inspect).not.toHaveBeenCalled();
    expect(
      view.getByText(/This source is not in the current live agent list/),
    ).toBeTruthy();
    expect(
      (
        view.getByRole("button", {
          name: "Rotate context now",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    fireEvent.click(
      view.getByRole("button", {
        name: "Inspect replacement replacement-agent",
      }),
    );
    expect(view.inspect).toHaveBeenCalledWith("replacement-agent");
  });

  test("selects only the replacement confirmed by a successful manual rotation", async () => {
    const api = server(({ url, init }) =>
      url.endsWith("/rotate") && init?.method === "POST"
        ? response({
            sessionId: "source",
            sourceSessionId: "source",
            rotated: true,
            newSessionId: "manual-replacement",
            checkpointId: "checkpoint-manual",
            strategy: "checkpoint_and_restart",
            rotatedAt: recordedAt,
          })
        : undefined,
    );
    const view = renderPanel();
    await view.findByLabelText("Enable automatic context management");
    fireEvent.click(view.getByRole("button", { name: "Rotate context now" }));
    await waitFor(() =>
      expect(view.inspect).toHaveBeenCalledWith("manual-replacement"),
    );
    const write = api.requests.find((request) =>
      request.url.endsWith("/rotate"),
    );
    expect(JSON.parse(String(write?.init?.body))).toEqual({ reason: "manual" });
  });

  test("a late rotation result cannot navigate away from a newly selected agent", async () => {
    let complete!: (value: Response) => void;
    server(({ url, init }) =>
      url.endsWith("/rotate") && init?.method === "POST"
        ? new Promise<Response>((resolve) => {
            complete = resolve;
          })
        : undefined,
    );
    const view = renderPanel();
    await view.findByLabelText("Enable automatic context management");
    fireEvent.click(view.getByRole("button", { name: "Rotate context now" }));
    await waitFor(() => expect(complete).toBeDefined());
    view.select("other-agent");
    await view.findByRole("region", {
      name: "Context management for other-agent",
    });
    await act(async () => {
      complete(
        response({
          rotated: true,
          newSessionId: "late-replacement",
          checkpointId: "checkpoint-late",
        }),
      );
    });
    expect(view.inspect).not.toHaveBeenCalled();
    expect(
      view.queryByText(/Replaced source with late-replacement/),
    ).toBeNull();
  });

  test("coalesces context events, avoids rerender fetch loops, and unsubscribes on unmount", async () => {
    const api = server();
    const socket = new Socket();
    const view = renderPanel({ socket });
    await view.findByLabelText("Enable automatic context management");
    await act(async () => {
      socket.open();
    });
    await waitFor(() =>
      expect(
        socket.sent.some((message) =>
          message.includes("session:health:source"),
        ),
      ).toBe(true),
    );
    await act(async () => {});
    const before = api.requests.length;
    api.statuses.set("source", {
      ...status("source"),
      policy: { ...status("source").policy, enabled: true },
    });
    await act(async () => {
      for (let i = 0; i < 20; i++) socket.deliver("source");
    });
    await waitFor(() =>
      expect(
        (
          view.getByLabelText(
            "Enable automatic context management",
          ) as HTMLInputElement
        ).checked,
      ).toBe(true),
    );
    expect(api.requests.length - before).toBe(3);
    const after = api.requests.length;
    view.select("source");
    await act(async () => {});
    expect(api.requests.length).toBe(after);
    view.unmount();
    socket.deliver("source");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(api.requests.length).toBe(after);
  });

  test("polls canonical context state at a bounded interval", async () => {
    const api = server();
    const view = renderPanel();
    await view.findByLabelText("Enable automatic context management");
    expect(api.requests).toHaveLength(3);
    await waitFor(() => expect(api.requests.length).toBe(6), { timeout: 6500 });
    view.unmount();
    expect(
      api.requests.filter(
        (request) => request.init?.method && request.init.method !== "GET",
      ),
    ).toHaveLength(0);
  }, 8000);

  test("retains the source panel after live discovery removes it and lets the operator inspect its replacement", async () => {
    const live = (agentId: string) => ({
      agentId,
      state: "ready",
      driver: "sdk",
      createdAt: recordedAt,
      lastActivityAt: recordedAt,
    });
    let liveAgents = [live("source"), live("unrelated")];
    const api = server(({ url }) =>
      url === "/api/agents" ? response(liveAgents) : undefined,
    );
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, gcTime: 0 },
        mutations: { retry: false },
      },
    });
    clients.add(client);
    const view = render(
      <QueryClientProvider client={client}>
        <AgentsPage />
      </QueryClientProvider>,
    );
    await view.findByRole("region", { name: "Context management for source" });
    liveAgents = [live("unrelated"), live("replacement-agent")];
    api.histories.set("source", { samples: [], attempts: [attempt("source")] });
    api.statuses.set("source", {
      ...status("source"),
      lastAttempt: attempt("source"),
    });
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["agents", "list"] });
      await client.invalidateQueries({
        queryKey: ["agents", "context", "source"],
      });
    });
    expect(
      view.getByRole("region", { name: "Context management for source" }),
    ).toBeTruthy();
    expect(
      view.getByText(/This source is not in the current live agent list/),
    ).toBeTruthy();
    fireEvent.click(
      await view.findByRole("button", {
        name: "Inspect replacement replacement-agent",
      }),
    );
    await view.findByRole("region", {
      name: "Context management for replacement-agent",
    });
  });
});
