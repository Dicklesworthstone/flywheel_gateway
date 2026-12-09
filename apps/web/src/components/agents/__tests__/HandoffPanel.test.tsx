import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type { HandoffContext } from "@flywheel/shared/types";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  HandoffAgent,
  HandoffDeliveryReceipt,
  HandoffDetail,
  HandoffResourceManifest,
} from "../../../hooks/useHandoffs";
import { useUiStore } from "../../../stores/ui";
import { HandoffPanel } from "../HandoffPanel";

try {
  GlobalRegistrator.register();
} catch {
  // Another DOM test may already have registered the environment.
}
const { cleanup, fireEvent, render, waitFor, within } = await import(
  "@testing-library/react"
);
const originalFetch = globalThis.fetch;
const clients = new Set<QueryClient>();

function participant(
  agentId: string,
  overrides: Partial<HandoffAgent> = {},
): HandoffAgent {
  return {
    agentId,
    driver: "sdk",
    state: "idle",
    config: {
      workspaceId: "workspace-a",
      workingDirectory: "/work/repository",
    },
    handoffCapabilities: {
      capture: true,
      receive: true,
      ready: true,
      reason: null,
    },
    ...overrides,
  };
}

function context(): HandoffContext {
  return {
    taskDescription: "Finish the release checks",
    currentPhase: "testing",
    progressPercentage: 60,
    startedAt: new Date(),
    filesModified: [],
    filesCreated: [],
    filesDeleted: [],
    uncommittedChanges: [],
    decisionsMade: [],
    conversationSummary: "Keep the stable public API.",
    keyPoints: [],
    userRequirements: [],
    constraints: ["Preserve compatibility"],
    workingMemory: {},
    hypotheses: [],
    todoItems: [{ task: "Run release checks", priority: 5, status: "pending" }],
    environmentSnapshot: {
      workingDirectory: "/work/repository",
      gitBranch: "main",
      gitCommit: "abc",
      uncommittedFiles: [],
      envVars: {},
    },
  };
}

function handoff(overrides: Partial<HandoffDetail> = {}): HandoffDetail {
  return {
    id: "handoff-1",
    phase: "pending",
    sourceAgentId: "source",
    targetAgentId: "receiver",
    projectId: "workspace-a",
    reason: "user_requested",
    urgency: "normal",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
    ...overrides,
  };
}

function receipt(
  status: HandoffDeliveryReceipt["status"] = "verified",
): HandoffDeliveryReceipt {
  return {
    handoffId: "handoff-1",
    sourceAgentId: "source",
    targetAgentId: "receiver",
    status,
    contextDigest: "verified-context-digest",
    safetyCheckpointId: "receiver-recovery-checkpoint",
    ...(status === "verified" && { deliveredAt: new Date().toISOString() }),
    sourcePaused: true,
    targetPaused: status !== "verified",
  };
}

function response(data: unknown, status = 200) {
  return Response.json({ data }, { status });
}

interface RecordedRequest {
  path: string;
  method: string;
  search?: string;
  body?: Record<string, unknown>;
}

/** Exercise the component's actual HTTP requests and authoritative refreshes. */
function server(
  options: {
    records?: HandoffDetail[];
    participants?: HandoffAgent[];
    uncertain?: boolean;
    createError?: string;
    manifest?: HandoffResourceManifest;
    preview?: () => HandoffResourceManifest | Error;
    contextError?: string;
  } = {},
) {
  const participants = options.participants ?? [
    participant("source"),
    participant("receiver"),
  ];
  const records = options.records ?? [];
  const contexts = new Map(records.map((record) => [record.id, context()]));
  const requests: RecordedRequest[] = [];
  const fetch = mock(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input), "http://gateway.test");
      const path = url.pathname;
      const method = init?.method ?? "GET";
      const body = init?.body
        ? (JSON.parse(String(init.body)) as Record<string, unknown>)
        : undefined;
      requests.push({
        path,
        method,
        ...(path === "/api/handoffs/resources" && { search: url.search }),
        ...(body && { body }),
      });
      if (path.startsWith("/api/agents/")) {
        const agent = participants.find(
          (item) =>
            item.agentId ===
            decodeURIComponent(path.slice("/api/agents/".length)),
        );
        return agent
          ? response(agent)
          : Response.json(
              { error: { message: "Agent unavailable" } },
              { status: 404 },
            );
      }
      if (method === "GET" && path === "/api/handoffs/resources") {
        const result = options.preview?.();
        if (!result || result instanceof Error)
          return Response.json(
            { error: { message: result?.message ?? "Preview unavailable" } },
            { status: 503 },
          );
        return response(result);
      }
      if (method === "GET" && path.startsWith("/api/handoffs/source/")) {
        const id = decodeURIComponent(
          path.slice("/api/handoffs/source/".length),
        );
        return response(
          records.filter((record) => record.sourceAgentId === id),
        );
      }
      if (method === "GET" && path.startsWith("/api/handoffs/target/")) {
        const id = decodeURIComponent(
          path.slice("/api/handoffs/target/".length),
        );
        return response(
          records.filter((record) => record.targetAgentId === id),
        );
      }
      if (method === "GET" && path.startsWith("/api/handoffs/broadcast/")) {
        return response(
          records.filter(
            (record) =>
              record.targetAgentId === null && record.phase === "pending",
          ),
        );
      }
      if (method === "POST" && path === "/api/handoffs") {
        if (options.createError)
          return Response.json(
            { error: { message: options.createError } },
            { status: 409 },
          );
        const record = handoff({
          id: "created-handoff",
          sourceAgentId: String(body?.["sourceAgentId"]),
          targetAgentId: String(body?.["targetAgentId"]),
          projectId: String(body?.["projectId"]),
        });
        records.push(record);
        contexts.set(record.id, {
          ...context(),
          ...(body?.["context"] as HandoffContext),
        });
        return response({ handoffId: record.id, phase: record.phase }, 201);
      }
      const match =
        /^\/api\/handoffs\/([^/]+)(?:\/(context|accept|reject|cancel))?$/.exec(
          path,
        );
      const record = records.find((item) => item.id === match?.[1]);
      if (!record)
        return Response.json(
          { error: { message: `Unknown endpoint: ${path}` } },
          { status: 404 },
        );
      if (method === "GET" && match?.[2] === "context" && options.contextError)
        return Response.json(
          { error: { message: options.contextError } },
          { status: 503 },
        );
      if (method === "GET")
        return response(
          match?.[2] === "context"
            ? {
                context: contexts.get(record.id),
                sizeBytes: 512,
                resourceManifest: options.manifest,
              }
            : record,
        );
      if (match?.[2] === "accept") {
        record.deliveryReceipt = {
          ...receipt(options.uncertain ? "uncertain" : "verified"),
          handoffId: record.id,
          sourceAgentId: record.sourceAgentId,
          targetAgentId: String(body?.["receivingAgentId"]),
        };
        record.phase = options.uncertain ? "failed" : "complete";
        if (options.uncertain) {
          record.error = {
            code: "HANDOFF_DELIVERY_FAILED",
            message:
              "Receiver verification failed; inspect recovery checkpoint.",
            recoverable: false,
          };
          return Response.json(
            {
              error: {
                message: record.error.message,
                details: { deliveryReceipt: record.deliveryReceipt },
              },
            },
            { status: 409 },
          );
        }
        return response({
          handoffId: record.id,
          phase: record.phase,
          deliveryReceipt: record.deliveryReceipt,
        });
      }
      if (match?.[2] === "reject") {
        record.phase = "rejected";
        record.acknowledgment = {
          receivingAgentId: String(body?.["receivingAgentId"]),
          status: "rejected",
          rejectionReason: String(body?.["reason"]),
        };
      } else if (match?.[2] === "cancel") {
        record.phase = "cancelled";
        if (record.fallback?.status === "escalated")
          record.fallback = { ...record.fallback, status: "resolved" };
      }
      return response({
        handoffId: record.id,
        phase: record.phase,
        fallback: record.fallback,
      });
    },
  );
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
  return { requests, records, contexts, participants, fetch };
}

function renderPanel(
  participants: HandoffAgent[],
  agentId = "source",
  initialHandoffId?: string,
) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  });
  clients.add(client);
  const panel = (id: string) => (
    <QueryClientProvider client={client}>
      <HandoffPanel
        agentId={id}
        initialHandoffId={initialHandoffId ?? null}
        agents={participants}
        onInspectAgent={() => {}}
      />
    </QueryClientProvider>
  );
  const view = render(panel(agentId));
  return { ...view, selectAgent: (id: string) => view.rerender(panel(id)) };
}

beforeEach(() => {
  useUiStore.getState().setMockMode(false);
});
afterEach(() => {
  cleanup();
  for (const client of clients) client.clear();
  clients.clear();
  globalThis.fetch = originalFetch;
  useUiStore.getState().setMockMode(false);
});

describe("Agent handoff workflow", () => {
  test("opens the linked handoff and its context even when a newer offer exists", async () => {
    const api = server({
      records: [
        handoff({ id: "latest", createdAt: new Date().toISOString() }),
        handoff({ id: "linked", createdAt: new Date(0).toISOString() }),
      ],
    });
    const view = renderPanel(api.participants, "receiver", "linked");
    const detail = within(
      view.getByRole("region", { name: "Selected handoff" }),
    );
    await detail.findByText("linked");
    await detail.findByText("Finish the release checks");
    expect(detail.queryByText("latest")).toBeNull();
    expect(api.requests.some((request) => request.method === "POST")).toBe(
      false,
    );
  });

  test("opens a broadcast for review as a compatible receiver without accepting it", async () => {
    const api = server({
      records: [handoff({ id: "open-offer", targetAgentId: null })],
      participants: [
        participant("source"),
        participant("ready & available"),
        participant("away", {
          config: {
            workspaceId: "elsewhere",
            workingDirectory: "/work/repository",
          },
        }),
        participant("busy", {
          handoffCapabilities: {
            capture: true,
            receive: true,
            ready: false,
            reason: "Busy",
          },
        }),
      ],
    });
    const view = renderPanel(api.participants, "source", "open-offer");
    fireEvent.click(await view.findByText("Review as a receiving agent"));
    const link = await view.findByRole("link", {
      name: "Review as ready & available",
    });
    expect(link.getAttribute("href")).toBe(
      "/agents?agentId=ready+%26+available&handoffId=open-offer#handoffs",
    );
    expect(view.queryByRole("link", { name: "Review as busy" })).toBeNull();
    expect(view.queryByRole("link", { name: "Review as away" })).toBeNull();
    view.selectAgent("away");
    await within(
      view.getByRole("region", { name: "Selected handoff" }),
    ).findByText("open-offer");
    expect(view.queryByRole("button", { name: "Reject handoff" })).toBeNull();
    view.selectAgent("ready & available");
    await waitFor(() =>
      expect(
        (
          view.getByRole("button", {
            name: "Accept handoff",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );
    expect(api.requests.some((request) => request.method === "POST")).toBe(
      false,
    );
  });

  test("creates a real request payload with preserved continuation context and only compatible receivers", async () => {
    const api = server({
      participants: [
        participant("source"),
        participant("receiver"),
        participant("other-workspace", {
          config: {
            workspaceId: "workspace-b",
            workingDirectory: "/work/repository",
          },
        }),
        participant("other-directory", {
          config: {
            workspaceId: "workspace-a",
            workingDirectory: "/work/other",
          },
        }),
        participant("unsupported", {
          handoffCapabilities: {
            capture: true,
            receive: false,
            ready: true,
            reason: "Context import unsupported",
          },
        }),
        participant("working", {
          state: "working",
          handoffCapabilities: {
            capture: true,
            receive: true,
            ready: false,
            reason: "Agent is busy",
          },
        }),
      ],
    });
    const view = renderPanel(api.participants);
    await waitFor(() =>
      expect(
        view.getByRole("option", { name: "receiver (sdk, idle)" }),
      ).toBeDefined(),
    );
    expect(
      view.queryByRole("option", {
        name: /other-workspace|other-directory|unsupported|working/,
      }),
    ).toBeNull();
    fireEvent.change(view.getByLabelText("Receiving agent"), {
      target: { value: "receiver" },
    });
    fireEvent.change(view.getByLabelText("Task to continue"), {
      target: { value: "Finish release verification" },
    });
    fireEvent.change(view.getByLabelText("Conversation summary"), {
      target: { value: "We chose a backwards-compatible migration." },
    });
    fireEvent.change(view.getByLabelText("Next steps (one per line)"), {
      target: { value: "Run integration checks\nReview release notes" },
    });
    fireEvent.change(view.getByLabelText("Constraints (one per line)"), {
      target: { value: "Preserve API compatibility" },
    });
    fireEvent.change(view.getByLabelText("Progress (%)"), {
      target: { value: "65" },
    });
    fireEvent.change(view.getByLabelText("Bead ID (optional)"), {
      target: { value: "bd-release" },
    });
    fireEvent.click(view.getByRole("button", { name: "Request handoff" }));
    await waitFor(() =>
      expect(view.getByText(/Handoff requested\./)).toBeDefined(),
    );
    const created = api.requests.find((request) => request.method === "POST");
    expect(created?.path).toBe("/api/handoffs");
    expect(created?.body).not.toHaveProperty("reservationsToTransfer");
    expect(created?.body).not.toHaveProperty("checkpointsToTransfer");
    expect(created?.body).toMatchObject({
      sourceAgentId: "source",
      targetAgentId: "receiver",
      projectId: "workspace-a",
      beadId: "bd-release",
      context: {
        taskDescription: "Finish release verification",
        conversationSummary: "We chose a backwards-compatible migration.",
        progressPercentage: 65,
        todoItems: [
          { task: "Run integration checks", priority: 5, status: "pending" },
          { task: "Review release notes", priority: 5, status: "pending" },
        ],
        constraints: ["Preserve API compatibility"],
        environmentSnapshot: { workingDirectory: "/work/repository" },
      },
      preferences: {
        requireAcknowledgment: true,
        allowPartialTransfer: false,
        timeoutMs: 300_000,
        fallbackBehavior: "escalate",
      },
    });
    expect(
      api.requests.filter((request) => request.method === "POST"),
    ).toHaveLength(1);
  });

  test.each([
    "retry",
    "broadcast",
  ] as const)("the operator can opt into one %s replacement with mandatory receiver acceptance", async (behavior) => {
    const api = server();
    const view = renderPanel(api.participants);
    await waitFor(() =>
      expect(
        view.getByRole("option", { name: "receiver (sdk, idle)" }),
      ).toBeDefined(),
    );
    fireEvent.change(view.getByLabelText("Receiving agent"), {
      target: { value: "receiver" },
    });
    fireEvent.change(view.getByLabelText("Task to continue"), {
      target: { value: "Continue the schema migration" },
    });
    fireEvent.change(view.getByLabelText("If the handoff cannot continue"), {
      target: { value: behavior },
    });
    expect(view.getByText(/Allow one replacement offer/)).toBeDefined();
    expect(
      view.getByText(/A receiver must accept the new offer/),
    ).toBeDefined();
    fireEvent.click(view.getByRole("button", { name: "Request handoff" }));
    await waitFor(() =>
      expect(view.getByText(/Handoff requested\./)).toBeDefined(),
    );
    const writes = api.requests.filter((request) => request.method === "POST");
    expect(writes).toHaveLength(1);
    expect(writes[0]?.body?.["preferences"]).toMatchObject({
      fallbackBehavior: behavior,
      requireAcknowledgment: true,
      allowPartialTransfer: false,
    });
  });

  test("replacement history links both offers and waits for an explicit acceptance", async () => {
    const parent = handoff({
      phase: "rejected",
      createdAt: "2026-01-01T00:00:00Z",
      fallback: {
        behavior: "broadcast",
        status: "offered",
        handoffId: "replacement-offer",
        decidedAt: "2026-01-01T00:01:00Z",
      },
      acknowledgment: {
        receivingAgentId: "receiver",
        status: "rejected",
        rejectionReason: "At capacity",
      },
    });
    const replacement = handoff({
      id: "replacement-offer",
      targetAgentId: null,
      fallbackOf: parent.id,
      createdAt: "2026-01-01T00:01:00Z",
    });
    const api = server({ records: [parent, replacement] });
    const view = renderPanel(api.participants, "receiver");
    await waitFor(() =>
      expect(
        view.getByRole("button", { name: "View original handoff" }),
      ).toBeDefined(),
    );
    expect(view.getByText(/sole automatic replacement/)).toBeDefined();
    expect(
      api.requests.filter((request) => request.method === "POST"),
    ).toHaveLength(0);
    fireEvent.click(
      view.getByRole("button", { name: "View original handoff" }),
    );
    await waitFor(() =>
      expect(
        view.getByRole("button", { name: "View replacement offer" }),
      ).toBeDefined(),
    );
    expect(view.getByText(/Rejection reason: At capacity/)).toBeDefined();
    fireEvent.click(
      view.getByRole("button", { name: "View replacement offer" }),
    );
    await waitFor(() =>
      expect(
        (
          view.getByRole("button", {
            name: "Accept handoff",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );
    expect(
      api.requests.filter((request) => request.method === "POST"),
    ).toHaveLength(0);
    fireEvent.click(view.getByRole("button", { name: "Accept handoff" }));
    await waitFor(() =>
      expect(view.getByText("Context delivery verified")).toBeDefined(),
    );
    expect(api.requests.filter((request) => request.method === "POST")).toEqual(
      [
        {
          path: "/api/handoffs/replacement-offer/accept",
          method: "POST",
          body: { receivingAgentId: "receiver", receiverNotes: "" },
        },
      ],
    );
    expect(parent.phase).toBe("rejected");
    expect(parent.fallback?.handoffId).toBe(replacement.id);
    expect(replacement.phase).toBe("complete");
  });

  test("the source can mark an expired escalation reviewed while uncertain delivery evidence remains visible", async () => {
    const delivery = receipt("uncertain");
    const record = handoff({
      phase: "cancelled",
      expiresAt: "2026-01-01T00:00:00Z",
      deliveryReceipt: delivery,
      fallback: {
        behavior: "retry",
        status: "escalated",
        reason:
          "Context delivery or retained runtime pauses require operator review",
        decidedAt: "2026-01-01T00:01:00Z",
      },
    });
    const api = server({
      records: [record],
      participants: [
        participant("source", {
          state: "paused",
          handoffCapabilities: {
            capture: true,
            receive: true,
            ready: false,
            reason: "Session is paused",
          },
        }),
        participant("receiver"),
      ],
    });
    const view = renderPanel(api.participants);
    await waitFor(() =>
      expect(
        view.getByRole("button", { name: "Mark escalation reviewed" }),
      ).toBeDefined(),
    );
    expect(view.getByText("Context delivery is uncertain")).toBeDefined();
    expect(view.queryByRole("button", { name: "Accept handoff" })).toBeNull();
    fireEvent.click(
      view.getByRole("button", { name: "Mark escalation reviewed" }),
    );
    await waitFor(() =>
      expect(
        view.queryByRole("button", { name: "Mark escalation reviewed" }) ===
          null,
      ).toBe(true),
    );
    expect(
      view.getByText(/Escalation marked reviewed\. Check the agents/),
    ).toBeDefined();
    expect(
      within(
        view.getByRole("region", { name: "Handoff fallback history" }),
      ).getByText(/Escalation marked reviewed/),
    ).toBeDefined();
    expect(view.getByText("Context delivery is uncertain")).toBeDefined();
    expect(record.deliveryReceipt).toEqual(delivery);
    expect(record.fallback?.status).toBe("resolved");
    expect(api.requests.filter((request) => request.method === "POST")).toEqual(
      [
        {
          path: "/api/handoffs/handoff-1/cancel",
          method: "POST",
          body: {
            agentId: "source",
            reason: "Escalation reviewed by the source agent's operator",
          },
        },
      ],
    );
  });

  test("a receiving agent can inspect escalation but cannot resolve it for the source", async () => {
    const api = server({
      records: [
        handoff({
          phase: "rejected",
          fallback: {
            behavior: "escalate",
            status: "escalated",
            decidedAt: new Date().toISOString(),
          },
        }),
      ],
    });
    const view = renderPanel(api.participants, "receiver");
    await waitFor(() =>
      expect(
        view.getByText(
          "Operator review needed. Automatic fallback has stopped.",
        ),
      ).toBeDefined(),
    );
    expect(
      view.queryByRole("button", { name: "Mark escalation reviewed" }),
    ).toBeNull();
    expect(view.getByRole("button", { name: "Inspect source" })).toBeDefined();
    expect(
      api.requests.filter((request) => request.method === "POST"),
    ).toHaveLength(0);
  });

  test("uses the working directory as the workspace for agent eligibility and handoff requests", async () => {
    const api = server({
      participants: [
        participant("source", {
          config: { workingDirectory: "/work/standalone" },
        }),
        participant("receiver", {
          config: { workingDirectory: "/work/standalone" },
        }),
        participant("different-directory", {
          config: { workingDirectory: "/work/different" },
        }),
      ],
    });
    const view = renderPanel(api.participants);
    await waitFor(() =>
      expect(
        view.getByRole("option", { name: "receiver (sdk, idle)" }),
      ).toBeDefined(),
    );
    expect(
      view.queryByRole("option", { name: /different-directory/ }),
    ).toBeNull();
    fireEvent.change(view.getByLabelText("Receiving agent"), {
      target: { value: "receiver" },
    });
    fireEvent.change(view.getByLabelText("Task to continue"), {
      target: { value: "Continue the directory-scoped task" },
    });
    fireEvent.click(view.getByRole("button", { name: "Request handoff" }));
    await waitFor(() =>
      expect(view.getByText(/Handoff requested\./)).toBeDefined(),
    );
    expect(
      api.requests.find((request) => request.method === "POST")?.body,
    ).toMatchObject({
      sourceAgentId: "source",
      targetAgentId: "receiver",
      projectId: "/work/standalone",
      context: {
        environmentSnapshot: { workingDirectory: "/work/standalone" },
      },
    });
  });

  test("retains the complete draft and API error after a failed request and refresh", async () => {
    const api = server({
      createError: "Source is already reserved by another handoff.",
    });
    const view = renderPanel(api.participants);
    await waitFor(() =>
      expect(
        view.getByRole("option", { name: "receiver (sdk, idle)" }),
      ).toBeDefined(),
    );
    fireEvent.change(view.getByLabelText("Receiving agent"), {
      target: { value: "receiver" },
    });
    fireEvent.change(view.getByLabelText("Task to continue"), {
      target: { value: "Do not lose this task" },
    });
    fireEvent.change(view.getByLabelText("Conversation summary"), {
      target: { value: "Keep this detailed summary" },
    });
    fireEvent.click(view.getByRole("button", { name: "Request handoff" }));
    await waitFor(() =>
      expect(
        view.getByText("Source is already reserved by another handoff."),
      ).toBeDefined(),
    );
    fireEvent.click(view.getByRole("button", { name: "Refresh handoffs" }));
    await waitFor(() =>
      expect(
        (view.getByLabelText("Task to continue") as HTMLTextAreaElement).value,
      ).toBe("Do not lose this task"),
    );
    expect(
      (view.getByLabelText("Conversation summary") as HTMLTextAreaElement)
        .value,
    ).toBe("Keep this detailed summary");
    expect(
      view.getByText("Source is already reserved by another handoff."),
    ).toBeDefined();
  });

  test("accepts as the selected receiver and shows verified delivery plus the recovery checkpoint", async () => {
    const api = server({ records: [handoff()] });
    const view = renderPanel(api.participants, "receiver");
    await waitFor(() =>
      expect(
        (
          view.getByRole("button", {
            name: "Accept handoff",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );
    fireEvent.change(
      view.getByLabelText("Response note (required to reject)"),
      { target: { value: "Ready to continue" } },
    );
    fireEvent.click(view.getByRole("button", { name: "Accept handoff" }));
    await waitFor(() =>
      expect(view.getByText("Context delivery verified")).toBeDefined(),
    );
    expect(
      view.getByText("Handoff completed with verified context delivery."),
    ).toBeDefined();
    expect(view.getByText("receiver-recovery-checkpoint")).toBeDefined();
    expect(api.requests.find((request) => request.method === "POST")).toEqual({
      path: "/api/handoffs/handoff-1/accept",
      method: "POST",
      body: {
        receivingAgentId: "receiver",
        receiverNotes: "Ready to continue",
      },
    });
  });

  test("preserves uncertain receipt evidence without presenting a successful transfer", async () => {
    const api = server({ records: [handoff()], uncertain: true });
    const view = renderPanel(api.participants, "receiver");
    await waitFor(() =>
      expect(
        (
          view.getByRole("button", {
            name: "Accept handoff",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );
    fireEvent.click(view.getByRole("button", { name: "Accept handoff" }));
    await waitFor(() =>
      expect(view.getByText("Context delivery is uncertain")).toBeDefined(),
    );
    expect(view.getByText("receiver-recovery-checkpoint")).toBeDefined();
    expect(view.queryByText("Context delivery verified")).toBeNull();
    expect(
      view.queryByText("Handoff completed with verified context delivery."),
    ).toBeNull();
    expect(view.queryByRole("button", { name: "Accept handoff" })).toBeNull();
    expect(
      api.requests.filter((request) => request.method === "POST"),
    ).toHaveLength(1);
  });

  test("offers only selected source reservations and checkpoints", async () => {
    const manifest: HandoffResourceManifest = {
      fileReservations: [
        {
          reservationId: "source-lock",
          patterns: ["api/**"],
          mode: "exclusive",
          expiresAt: new Date().toISOString(),
        },
        {
          reservationId: "other-lock",
          patterns: ["web/**"],
          mode: "shared",
          expiresAt: new Date().toISOString(),
        },
      ],
      checkpoints: [
        {
          checkpointId: "saved-context",
          description: "Recovered session",
          createdAt: new Date().toISOString(),
        },
      ],
      pendingMessages: [],
      activeSubscriptions: [],
    };
    const api = server({ preview: () => manifest });
    const view = renderPanel(api.participants);
    await view.findByRole("option", { name: "receiver (sdk, idle)" });
    fireEvent.change(view.getByLabelText("Receiving agent"), {
      target: { value: "receiver" },
    });
    fireEvent.change(view.getByLabelText("Task to continue"), {
      target: { value: "Continue selected work" },
    });
    expect(
      api.requests.some((item) => item.path === "/api/handoffs/resources"),
    ).toBe(false);
    fireEvent.change(view.getByLabelText("Resources to offer"), {
      target: { value: "selected" },
    });
    const submit = view.getByRole("button", {
      name: "Request handoff",
    }) as HTMLButtonElement;
    const chosen = await view.findByRole("checkbox", { name: /source-lock/ });
    const previewQuery = new URLSearchParams(
      api.requests.find((item) => item.path === "/api/handoffs/resources")
        ?.search,
    );
    expect(previewQuery.get("projectId")).toBe("workspace-a");
    expect(previewQuery.get("sourceAgentId")).toBe("source");
    expect(submit.disabled).toBe(true);
    fireEvent.click(chosen);
    fireEvent.click(view.getByRole("checkbox", { name: /saved-context/ }));
    expect(api.requests.some((item) => item.method === "POST")).toBe(false);
    fireEvent.click(submit);
    await view.findByText(/Handoff requested\./);
    expect(
      api.requests.find((item) => item.method === "POST")?.body,
    ).toMatchObject({
      reservationsToTransfer: ["source-lock"],
      checkpointsToTransfer: ["saved-context"],
    });
  });

  test("sends an explicit empty selection for a context-only request", async () => {
    const api = server();
    const view = renderPanel(api.participants);
    await view.findByRole("option", { name: "receiver (sdk, idle)" });
    fireEvent.change(view.getByLabelText("Receiving agent"), {
      target: { value: "receiver" },
    });
    fireEvent.change(view.getByLabelText("Task to continue"), {
      target: { value: "Share just the context" },
    });
    fireEvent.change(view.getByLabelText("Resources to offer"), {
      target: { value: "none" },
    });
    fireEvent.click(view.getByRole("button", { name: "Request handoff" }));
    await view.findByText(/Handoff requested\./);
    expect(
      api.requests.find((item) => item.method === "POST")?.body,
    ).toMatchObject({
      reservationsToTransfer: [],
      checkpointsToTransfer: [],
    });
    expect(
      api.requests.some((item) => item.path === "/api/handoffs/resources"),
    ).toBe(false);
  });

  test("drops the previous source's selections and receiver when changing agents", async () => {
    const api = server({
      preview: () => ({
        fileReservations: [],
        checkpoints: [
          {
            checkpointId: "first-only",
            description: "First agent",
            createdAt: new Date().toISOString(),
          },
        ],
        activeSubscriptions: [],
        pendingMessages: [],
      }),
    });
    const view = renderPanel(api.participants);
    await view.findByRole("option", { name: "receiver (sdk, idle)" });
    fireEvent.change(view.getByLabelText("Receiving agent"), {
      target: { value: "receiver" },
    });
    fireEvent.change(view.getByLabelText("Resources to offer"), {
      target: { value: "selected" },
    });
    fireEvent.click(await view.findByRole("checkbox", { name: /first-only/ }));
    view.selectAgent("receiver");
    await view.findByRole("option", { name: "source (sdk, idle)" });
    expect(
      (view.getByLabelText("Resources to offer") as HTMLSelectElement).value,
    ).toBe("all");
    expect(
      (view.getByLabelText("Receiving agent") as HTMLSelectElement).value,
    ).toBe("");
    expect(view.queryByRole("checkbox", { name: /first-only/ })).toBeNull();
    expect(api.requests.some((request) => request.method === "POST")).toBe(
      false,
    );
  });

  test("blocks stale selections after a failed preview and a change of ownership", async () => {
    const manifest: HandoffResourceManifest = {
      fileReservations: [],
      checkpoints: [
        {
          checkpointId: "old-checkpoint",
          description: "Original owner",
          createdAt: new Date().toISOString(),
        },
      ],
      pendingMessages: [],
      activeSubscriptions: [],
    };
    let unavailable = false;
    const api = server({
      preview: () => (unavailable ? Error("Preview disconnected") : manifest),
    });
    const view = renderPanel(api.participants);
    await view.findByRole("option", { name: "receiver (sdk, idle)" });
    fireEvent.change(view.getByLabelText("Receiving agent"), {
      target: { value: "receiver" },
    });
    fireEvent.change(view.getByLabelText("Task to continue"), {
      target: { value: "Retain chosen checkpoint" },
    });
    fireEvent.change(view.getByLabelText("Resources to offer"), {
      target: { value: "selected" },
    });
    fireEvent.click(
      await view.findByRole("checkbox", { name: /old-checkpoint/ }),
    );
    const submit = view.getByRole("button", {
      name: "Request handoff",
    }) as HTMLButtonElement;
    expect(submit.disabled).toBe(false);
    unavailable = true;
    fireEvent.click(
      view.getByRole("button", { name: "Reload source resources" }),
    );
    await view.findByText("Preview disconnected");
    expect(submit.disabled).toBe(true);
    unavailable = false;
    manifest.checkpoints = [];
    fireEvent.click(
      view.getByRole("button", { name: "Reload source resources" }),
    );
    await view.findByText(
      /Selected resources are no longer available: old-checkpoint/,
    );
    expect(submit.disabled).toBe(true);
    fireEvent.click(
      view.getByRole("button", { name: "Remove unavailable selections" }),
    );
    expect(
      view.queryByText(/Selected resources are no longer available/),
    ).toBeNull();
    expect(submit.disabled).toBe(true);
    expect(api.requests.some((request) => request.method === "POST")).toBe(
      false,
    );
  });

  test("sends partial resource transfer only after the source opts in", async () => {
    const api = server();
    const view = renderPanel(api.participants);
    await view.findByRole("option", { name: "receiver (sdk, idle)" });
    fireEvent.change(view.getByLabelText("Receiving agent"), {
      target: { value: "receiver" },
    });
    fireEvent.change(view.getByLabelText("Task to continue"), {
      target: { value: "Continue with available checkpoints" },
    });
    const partial = view.getByLabelText(
      "Allow partial resource transfer",
    ) as HTMLInputElement;
    expect(partial.checked).toBe(false);
    fireEvent.click(partial);
    fireEvent.click(view.getByRole("button", { name: "Request handoff" }));
    await view.findByText(/Handoff requested\./);
    const created = api.requests.find((request) => request.method === "POST");
    expect(created?.body?.["preferences"]).toMatchObject({
      requireAcknowledgment: true,
      allowPartialTransfer: true,
    });
  });

  test("exposes partial terms before accepting and names each skipped resource after acceptance", async () => {
    const offer = handoff({ allowPartialTransfer: true });
    const api = server({ records: [offer] });
    const view = renderPanel(api.participants, "receiver");
    await view.findByText(/The source allows partial resource transfer/);
    offer.phase = "complete";
    offer.deliveryReceipt = receipt();
    offer.acknowledgment = {
      status: "partial",
      receivingAgentId: "receiver",
      partialDetails: {
        accepted: ["file-lock"],
        rejected: ["checkpoint-skipped"],
        reasons: { "checkpoint-skipped": "Checkpoint retained by source" },
      },
    };
    fireEvent.click(view.getByRole("button", { name: "Refresh handoffs" }));
    const report = within(
      await view.findByRole("region", { name: "Partial resource transfer" }),
    );
    expect(report.getByText("file-lock").closest("li")?.textContent).toContain(
      "Transferred",
    );
    expect(
      report.getByText("checkpoint-skipped").closest("li")?.textContent,
    ).toContain("Checkpoint retained by source");
    expect(view.getByText("Context delivery verified")).toBeDefined();
  });

  test("shows requested reservations and checkpoints to the receiver before acceptance", async () => {
    const api = server({
      records: [handoff()],
      manifest: {
        fileReservations: [
          {
            reservationId: "reservation-a",
            mode: "exclusive",
            patterns: ["src/payment/**"],
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
        ],
        checkpoints: [
          {
            checkpointId: "checkpoint-a",
            description: "Before API refactor",
            createdAt: new Date().toISOString(),
          },
        ],
        pendingMessages: [],
        activeSubscriptions: [],
      },
    });
    const view = renderPanel(api.participants, "receiver");
    fireEvent.click(await view.findByText("Requested resources (2)"));
    expect(
      view.getByText("reservation-a").closest("li")?.textContent,
    ).toContain("exclusive");
    expect(
      view.getByText("reservation-a").closest("li")?.textContent,
    ).toContain("src/payment/**");
    expect(view.getByText("checkpoint-a").closest("li")?.textContent).toContain(
      "Before API refactor",
    );
    expect(api.requests.some((request) => request.method === "POST")).toBe(
      false,
    );
  });

  test("keeps acceptance unavailable when the request context cannot be read", async () => {
    const api = server({
      records: [handoff()],
      contextError: "Storage unavailable",
    });
    const view = renderPanel(api.participants, "receiver");
    await view.findByText(/Could not load context: Storage unavailable/);
    const accept = view.getByRole("button", {
      name: "Accept handoff",
    }) as HTMLButtonElement;
    expect(accept.disabled).toBe(true);
    expect(api.requests.some((request) => request.method === "POST")).toBe(
      false,
    );
  });

  test("shows individual outcomes for interrupted and legacy resource transfers", async () => {
    const interrupted = {
      resourceId: "checkpoint-b",
      resourceType: "checkpoint",
      success: true,
      status: "uncertain" as const,
      error: "Owner changed while returning the checkpoint",
    };
    const api = server({
      records: [
        handoff({
          phase: "failed",
          deliveryReceipt: receipt(),
          transferReceipts: [
            {
              resourceId: "reservation-a",
              resourceType: "reservation",
              success: true,
              rolledBack: true,
            },
            interrupted,
          ],
        }),
      ],
    });
    const view = renderPanel(api.participants, "receiver");
    const rows = within(
      await view.findByRole("region", { name: "Resource outcomes" }),
    );
    expect(
      rows.getByText("reservation-a").closest("li")?.textContent,
    ).toContain("Returned to source");
    const checkpoint = rows.getByText("checkpoint-b").closest("li");
    expect(checkpoint?.textContent).toContain("Ownership uncertain");
    expect(checkpoint?.textContent).toContain(interrupted.error);
    expect(view.queryByText(/Send its next prompt/)).toBeNull();
  });

  test("requires a rejection reason and sends the selected receiver identity", async () => {
    const api = server({ records: [handoff()] });
    const view = renderPanel(api.participants, "receiver");
    await waitFor(() =>
      expect(
        view.getByRole("button", { name: "Reject handoff" }),
      ).toBeDefined(),
    );
    expect(
      (
        view.getByRole("button", {
          name: "Reject handoff",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    fireEvent.change(
      view.getByLabelText("Response note (required to reject)"),
      { target: { value: "I am assigned to another task." } },
    );
    fireEvent.click(view.getByRole("button", { name: "Reject handoff" }));
    await waitFor(() =>
      expect(view.getByText("Handoff rejected.")).toBeDefined(),
    );
    expect(
      api.requests.find((request) => request.method === "POST")?.body,
    ).toEqual({
      receivingAgentId: "receiver",
      reason: "I am assigned to another task.",
    });
  });

  test("cancels an outgoing request using the source identity", async () => {
    const api = server({ records: [handoff()] });
    const view = renderPanel(api.participants);
    await waitFor(() =>
      expect(
        view.getByRole("button", { name: "Cancel handoff" }),
      ).toBeDefined(),
    );
    fireEvent.click(view.getByRole("button", { name: "Cancel handoff" }));
    await waitFor(() =>
      expect(view.getByText("Handoff cancelled.")).toBeDefined(),
    );
    expect(api.requests.find((request) => request.method === "POST")).toEqual({
      path: "/api/handoffs/handoff-1/cancel",
      method: "POST",
      body: {
        agentId: "source",
        reason: "Cancelled by the source agent's operator",
      },
    });
  });

  test("does not fetch or mutate live handoffs in demo mode", async () => {
    const api = server();
    useUiStore.getState().setMockMode(true);
    const view = renderPanel(api.participants);
    expect(
      view.getByText(
        "Turn off demo mode to create or respond to live handoffs.",
      ),
    ).toBeDefined();
    expect(
      (
        view.getByRole("button", {
          name: "Request handoff",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(api.fetch).not.toHaveBeenCalled();
  });
});
