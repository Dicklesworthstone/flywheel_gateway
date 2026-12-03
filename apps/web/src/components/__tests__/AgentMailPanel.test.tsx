import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import type { AgentMailToolCaller } from "@flywheel/flywheel-clients";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fixtureProject,
  fixtureRecipient,
  fixtureSender,
  NativeAgentMailFixture,
} from "../../../../gateway/src/__tests__/fixtures/agentmail-mcp.fixture";
import { createMailRoutes } from "../../../../gateway/src/routes/mail";
import { createAgentMailService } from "../../../../gateway/src/services/agentmail";
import { useUiStore } from "../../stores/ui";
import { AgentMailPanel } from "../AgentMailPanel";

if (typeof document === "undefined") GlobalRegistrator.register();
const { cleanup, fireEvent, render, waitFor } = await import(
  "@testing-library/react"
);
const originalFetch = globalThis.fetch;
const gatewayRequire = createRequire(
  new URL("../../../../gateway/package.json", import.meta.url),
);
const { Hono } = gatewayRequire("hono") as {
  Hono: new () => ReturnType<typeof createMailRoutes>;
};
let client: QueryClient;
const savedAuth = new Map<string, string | undefined>();

beforeEach(() => {
  for (const key of ["GATEWAY_ADMIN_KEY", "JWT_SECRET"]) {
    savedAuth.set(key, process.env[key]);
    delete process.env[key];
  }
  client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  });
  useUiStore.getState().setMockMode(false);
});

afterEach(() => {
  cleanup();
  client.clear();
  globalThis.fetch = originalFetch;
  useUiStore.getState().setMockMode(false);
  for (const [key, value] of savedAuth) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedAuth.clear();
});

function connect(
  fixture = new NativeAgentMailFixture(),
  callTool: AgentMailToolCaller = fixture.callTool,
) {
  const app = new Hono();
  app.route(
    "/api/mail",
    createMailRoutes(
      createAgentMailService({
        callTool,
        readResource: fixture.readResource,
      }),
    ),
  );
  const requests: Array<{
    url: URL;
    method: string;
    headers: Headers;
    body: Record<string, unknown>;
  }> = [];
  let dropNextSend = false;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        input instanceof Request ? input.url : String(input),
        "http://gateway.test",
      );
      requests.push({
        url,
        method: init?.method ?? "GET",
        headers: new Headers(init?.headers),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : {},
      });
      if (
        dropNextSend &&
        url.pathname === "/api/mail/messages" &&
        init?.method === "POST"
      ) {
        dropNextSend = false;
        throw new Error(
          "Connection interrupted before a delivery receipt arrived.",
        );
      }
      return app.request(url.toString(), init);
    },
    { preconnect: originalFetch.preconnect },
  );
  const view = render(
    <QueryClientProvider client={client}>
      <AgentMailPanel />
    </QueryClientProvider>,
  );
  return {
    fixture,
    requests,
    view,
    dropSend: () => {
      dropNextSend = true;
    },
  };
}

async function openProject(
  view: ReturnType<typeof render>,
  project = fixtureProject,
) {
  fireEvent.change(view.getByLabelText("Agent Mail project path or key"), {
    target: { value: project },
  });
  fireEvent.click(view.getByRole("button", { name: "Open project" }));
  await waitFor(() =>
    expect(
      view.getByRole("option", { name: new RegExp(fixtureSender) }),
    ).toBeDefined(),
  );
}

async function openMailbox(
  view: ReturnType<typeof render>,
  agent = fixtureSender,
  // ubs:ignore[js.security.hardcoded-secrets] NativeAgentMailFixture's in-memory test credential.
  token = "red-token",
) {
  fireEvent.change(view.getByLabelText("Acting agent identity"), {
    target: { value: agent },
  });
  fireEvent.change(view.getByLabelText("Identity token (if required)"), {
    target: { value: token },
  });
  fireEvent.click(view.getByRole("button", { name: "Open inbox" }));
  await waitFor(() =>
    expect(
      view.getByRole("form", { name: "Compose agent message" }),
    ).toBeDefined(),
  );
}

function draft(
  view: ReturnType<typeof render>,
  body = "Please take the authentication review.",
) {
  fireEvent.change(view.getByLabelText("Message recipient"), {
    target: { value: fixtureRecipient },
  });
  fireEvent.change(view.getByLabelText("Message subject"), {
    target: { value: "Review assignment" },
  });
  fireEvent.change(view.getByLabelText("Message body"), {
    target: { value: body },
  });
}

async function seedMessage(fixture: NativeAgentMailFixture) {
  const result = (await fixture.callTool("send_message", {
    project_key: fixtureProject,
    sender_name: fixtureSender,
    to: [fixtureRecipient],
    subject: "Checkpoint ready",
    body_md: "Please continue bead bd-42.",
    thread_id: "bd-42",
    ack_required: true,
  })) as { deliveries: Array<{ payload: { id: number } }> };
  return result.deliveries[0]!.payload.id;
}

describe("native Agent Mail coordination UI", () => {
  test("uses the selected project, native identities and protected inbox before composing", async () => {
    const { view, requests, fixture } = connect();
    expect(requests).toHaveLength(0);
    await openProject(view);
    expect(
      requests.every(
        (request) =>
          request.url.searchParams.get("project_key") === fixtureProject,
      ),
    ).toBe(true);
    expect(
      view.queryByRole("form", { name: "Compose agent message" }),
    ).toBeNull();
    await openMailbox(view);
    const inbox = requests.find((request) =>
      request.url.pathname.endsWith("/messages/inbox"),
    )!;
    expect(inbox.url.searchParams.get("agent_name")).toBe(fixtureSender);
    expect(inbox.headers.get("X-Agent-Mail-Registration-Token")).toBe(
      "red-token",
    );
    expect(inbox.url.toString()).not.toContain("red-token");
    expect(
      JSON.stringify(
        client
          .getQueryCache()
          .getAll()
          .map((query) => query.queryKey),
      ),
    ).not.toContain("red-token");
    draft(view);
    fireEvent.change(view.getByLabelText("Thread ID (optional)"), {
      target: { value: "bd-42" },
    });
    fireEvent.click(view.getByLabelText("Request acknowledgment"));
    fireEvent.click(view.getByRole("button", { name: "Send message" }));
    await waitFor(() =>
      expect(view.getByText(/Delivery confirmed:/)).toBeDefined(),
    );
    const sent = fixture.calls.find((call) => call.tool === "send_message")!;
    expect(sent.input).toMatchObject({
      project_key: fixtureProject,
      sender_name: fixtureSender,
      to: [fixtureRecipient],
      subject: "Review assignment",
      body_md: "Please take the authentication review.",
      thread_id: "bd-42",
      ack_required: true,
      sender_token: "red-token", // ubs:ignore[js.security.hardcoded-secrets] In-memory fixture; exact forwarding asserted.
    });
    expect(typeof sent.input["idempotency_key"]).toBe("string");
    expect(
      (view.getByLabelText("Message body") as HTMLTextAreaElement).value,
    ).toBe("");
  });

  test("retries an interrupted unchanged draft with its original idempotency key", async () => {
    const api = connect();
    await openProject(api.view);
    await openMailbox(api.view);
    draft(api.view);
    api.dropSend();
    fireEvent.click(api.view.getByRole("button", { name: "Send message" }));
    await waitFor(() =>
      expect(api.view.getByRole("alert").textContent).toContain(
        "Connection interrupted",
      ),
    );
    expect(
      (api.view.getByLabelText("Message body") as HTMLTextAreaElement).value,
    ).toContain("authentication review");
    fireEvent.click(api.view.getByRole("button", { name: "Send message" }));
    await waitFor(() =>
      expect(api.view.getByText(/Delivery confirmed:/)).toBeDefined(),
    );
    const sends = api.requests.filter(
      (request) => request.url.pathname === "/api/mail/messages",
    );
    expect(sends).toHaveLength(2);
    expect(sends[1]!.body["idempotency_key"]).toBe(
      sends[0]!.body["idempotency_key"],
    );
  });

  test("reads, acknowledges and replies through the real route contracts", async () => {
    const fixture = new NativeAgentMailFixture();
    const id = await seedMessage(fixture);
    const { view } = connect(fixture);
    await openProject(view);
    await openMailbox(view, fixtureRecipient, "blue-token");
    fireEvent.click(view.getByRole("button", { name: /Checkpoint ready/ }));
    expect(view.getByText("Please continue bead bd-42.")).toBeDefined();
    fireEvent.click(view.getByRole("button", { name: "Mark as read" }));
    await waitFor(() =>
      expect(view.getByText(`Message ${id} marked as read.`)).toBeDefined(),
    );
    fireEvent.click(view.getByRole("button", { name: "Acknowledge message" }));
    await waitFor(() =>
      expect(view.getByText(`Message ${id} acknowledged.`)).toBeDefined(),
    );
    fireEvent.click(
      view.getByRole("button", { name: `Reply to ${fixtureSender}` }),
    );
    expect(
      (view.getByLabelText("Message recipient") as HTMLSelectElement).value,
    ).toBe(fixtureSender);
    expect(
      (view.getByLabelText("Message recipient") as HTMLSelectElement).disabled,
    ).toBe(true);
    fireEvent.change(view.getByLabelText("Message body"), {
      target: { value: "Taking over the review now." },
    });
    fireEvent.click(view.getByRole("button", { name: "Send reply" }));
    await waitFor(() =>
      expect(view.getByText(/Delivery confirmed:/)).toBeDefined(),
    );
    const replied = fixture.calls.find(
      (call) => call.tool === "reply_message",
    )!;
    expect(replied.input).toMatchObject({
      project_key: fixtureProject,
      message_id: id,
      sender_name: fixtureRecipient,
      to: [fixtureSender],
      body_md: "Taking over the review now.",
      sender_token: "blue-token", // ubs:ignore[js.security.hardcoded-secrets] In-memory fixture; exact forwarding asserted.
    });
    expect(replied.input).not.toHaveProperty("thread_id");
    expect(
      fixture.calls.find((call) => call.tool === "acknowledge_message")?.input,
    ).toMatchObject({
      project_key: fixtureProject,
      agent_name: fixtureRecipient,
      message_id: id,
      registration_token: "blue-token", // ubs:ignore[js.security.hardcoded-secrets] In-memory fixture; exact forwarding asserted.
    });
  });

  test("releases only the explicitly confirmed native lease belonging to the acting agent", async () => {
    const fixture = new NativeAgentMailFixture();
    await fixture.callTool("file_reservation_paths", {
      project_key: fixtureProject,
      agent_name: fixtureSender,
      paths: ["src/auth.ts", "src/session.ts"],
      ttl_seconds: 3600,
    });
    await fixture.callTool("file_reservation_paths", {
      project_key: fixtureProject,
      agent_name: fixtureRecipient,
      paths: ["src/review.ts"],
      ttl_seconds: 3600,
    });
    const { view } = connect(fixture);
    await openProject(view);
    await openMailbox(view);
    expect(
      view.queryByRole("button", { name: "Release src/review.ts" }),
    ).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "Release src/auth.ts" }));
    expect(
      fixture.calls.some((call) => call.tool === "release_file_reservations"),
    ).toBe(false);
    fireEvent.click(view.getByRole("button", { name: "Cancel release" }));
    expect(
      fixture.reservations.every((reservation) => !reservation.released_ts),
    ).toBe(true);
    fireEvent.click(view.getByRole("button", { name: "Release src/auth.ts" }));
    fireEvent.click(view.getByRole("button", { name: "Confirm release" }));
    await waitFor(() =>
      expect(
        view.getByText(
          "The selected native Agent Mail reservation was released.",
        ),
      ).toBeDefined(),
    );
    await waitFor(() =>
      expect(
        view.queryByRole("button", { name: "Release src/auth.ts" }),
      ).toBeNull(),
    );
    expect(
      view.getByRole("button", { name: "Release src/session.ts" }),
    ).toBeDefined();
    const released = fixture.calls.find(
      (call) => call.tool === "release_file_reservations",
    )!;
    expect(released.input).toEqual({
      project_key: fixtureProject,
      agent_name: fixtureSender,
      file_reservation_ids: [fixture.reservations[0]!.id],
      registration_token: "red-token", // ubs:ignore[js.security.hardcoded-secrets] In-memory fixture; exact forwarding asserted.
    });
    expect(fixture.reservations[1]!.released_ts).toBeNull();
    expect(fixture.reservations[2]!.released_ts).toBeNull();
  });

  test("keeps an unconfirmed acknowledgment and a zero-release receipt truthful", async () => {
    const fixture = new NativeAgentMailFixture();
    const id = await seedMessage(fixture);
    await fixture.callTool("file_reservation_paths", {
      project_key: fixtureProject,
      agent_name: fixtureRecipient,
      paths: ["src/active.ts"],
      ttl_seconds: 3600,
    });
    const { view } = connect(fixture, async (tool, input) => {
      if (tool === "acknowledge_message") {
        return {
          message_id: id,
          acknowledged: false,
          acknowledged_at: null,
          read_at: null,
        };
      }
      if (tool === "release_file_reservations") {
        return { released: 0, released_at: new Date().toISOString() };
      }
      return fixture.callTool(tool, input);
    });
    await openProject(view);
    await openMailbox(view, fixtureRecipient, "blue-token");
    fireEvent.click(view.getByRole("button", { name: /Checkpoint ready/ }));
    fireEvent.click(view.getByRole("button", { name: "Acknowledge message" }));
    await waitFor(() =>
      expect(
        view.getByText(/acknowledgment is not yet confirmed/),
      ).toBeDefined(),
    );
    expect(view.queryByRole("button", { name: "Acknowledged" })).toBeNull();
    expect(fixture.ackTimes.size).toBe(0);
    fireEvent.click(
      view.getByRole("button", { name: "Release src/active.ts" }),
    );
    fireEvent.click(view.getByRole("button", { name: "Confirm release" }));
    await waitFor(() =>
      expect(
        view.getByText(/server reported 0 released reservations/),
      ).toBeDefined(),
    );
    expect(
      view.getByRole("button", { name: "Release src/active.ts" }),
    ).toBeDefined();
    expect(fixture.reservations[0]!.released_ts).toBeNull();
  });

  test("shows partial and redacted delivery receipts without inventing a full delivery", async () => {
    const fixture = new NativeAgentMailFixture();
    let redacted = false;
    const { view } = connect(fixture, async (tool, input) => {
      if (tool === "send_message" && redacted) {
        return {
          receipt_mode: "redacted",
          project: fixtureProject,
          message_id: 99,
          target_outcomes: [
            { recipient: fixtureRecipient, kind: "to", outcome: "delivered" },
          ],
        };
      }
      const result = await fixture.callTool(tool, input);
      return tool === "send_message"
        ? {
            ...(result as Record<string, unknown>),
            delivery_errors: [{ recipient: "UnavailableAgent" }],
          }
        : result;
    });
    await openProject(view);
    await openMailbox(view);
    draft(view);
    fireEvent.click(view.getByRole("button", { name: "Send message" }));
    await waitFor(() =>
      expect(view.getByText(/Partial delivery:/)).toBeDefined(),
    );
    expect(
      (view.getByLabelText("Message body") as HTMLTextAreaElement).value,
    ).toContain("authentication review");
    expect(view.queryByText(/Delivery confirmed:/)).toBeNull();
    redacted = true;
    fireEvent.change(view.getByLabelText("Message body"), {
      target: { value: "A new confirmed delivery." },
    });
    fireEvent.click(view.getByRole("button", { name: "Send message" }));
    await waitFor(() =>
      expect(
        view.getByText(/Message 99 delivered.*redacted receipt/),
      ).toBeDefined(),
    );
    expect(
      (view.getByLabelText("Message body") as HTMLTextAreaElement).value,
    ).toBe("");
  });

  test("does not expose the previous inbox while changed credentials are rejected", async () => {
    const fixture = new NativeAgentMailFixture();
    await seedMessage(fixture);
    const { view } = connect(fixture, async (tool, input) => {
      if (
        tool === "fetch_inbox" &&
        (input as Record<string, unknown>)["registration_token"] === "bad-token"
      ) {
        return {
          error: {
            type: "FORBIDDEN",
            message: "The selected identity token is invalid.",
          },
        };
      }
      return fixture.callTool(tool, input);
    });
    await openProject(view);
    await openMailbox(view, fixtureRecipient, "blue-token");
    fireEvent.click(view.getByRole("button", { name: /Checkpoint ready/ }));
    expect(view.getByText("Please continue bead bd-42.")).toBeDefined();
    fireEvent.change(view.getByLabelText("Identity token (if required)"), {
      target: { value: "bad-token" },
    });
    fireEvent.click(view.getByRole("button", { name: "Open inbox" }));
    await waitFor(() => expect(view.getByRole("alert")).toBeDefined());
    expect(view.queryByText("Please continue bead bd-42.")).toBeNull();
    expect(
      view.queryByRole("form", { name: "Compose agent message" }),
    ).toBeNull();
  });

  test("keeps failed release visible and retries only that lease", async () => {
    const fixture = new NativeAgentMailFixture();
    await fixture.callTool("file_reservation_paths", {
      project_key: fixtureProject,
      agent_name: fixtureSender,
      paths: ["src/retry.ts"],
      ttl_seconds: 3600,
    });
    fixture.failRelease = true;
    const { view } = connect(fixture);
    await openProject(view);
    await openMailbox(view);
    fireEvent.click(view.getByRole("button", { name: "Release src/retry.ts" }));
    fireEvent.click(view.getByRole("button", { name: "Confirm release" }));
    await waitFor(() => expect(view.getByRole("alert")).toBeDefined());
    expect(fixture.reservations[0]!.released_ts).toBeNull();
    expect(view.getByRole("button", { name: "Confirm release" })).toBeDefined();
    fixture.failRelease = false;
    fireEvent.click(view.getByRole("button", { name: "Confirm release" }));
    await waitFor(() =>
      expect(
        view.getByText(
          "The selected native Agent Mail reservation was released.",
        ),
      ).toBeDefined(),
    );
    expect(
      fixture.calls
        .filter((call) => call.tool === "release_file_reservations")
        .map((call) => call.input["file_reservation_ids"]),
    ).toEqual([[1], [1]]);
  });

  test("disables mutation and project controls while a delivery is pending", async () => {
    const fixture = new NativeAgentMailFixture();
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const { view } = connect(fixture, async (tool, input) => {
      if (tool === "send_message") await gate;
      return fixture.callTool(tool, input);
    });
    await openProject(view);
    await openMailbox(view);
    draft(view);
    fireEvent.click(view.getByRole("button", { name: "Send message" }));
    try {
      await waitFor(() =>
        expect(
          (view.getByRole("button", { name: "Sending…" }) as HTMLButtonElement)
            .disabled,
        ).toBe(true),
      );
      expect(
        (view.getByLabelText("Acting agent identity") as HTMLSelectElement)
          .disabled,
      ).toBe(true);
      expect(
        (
          view.getByLabelText(
            "Agent Mail project path or key",
          ) as HTMLInputElement
        ).disabled,
      ).toBe(true);
    } finally {
      finish();
    }
    await waitFor(() =>
      expect(view.getByText(/Delivery confirmed:/)).toBeDefined(),
    );
  });

  test("does not contact live services in demo mode", () => {
    useUiStore.getState().setMockMode(true);
    const { view, requests } = connect();
    expect(
      view.getByText("Turn off demo mode to coordinate with live agents."),
    ).toBeDefined();
    expect(requests).toHaveLength(0);
    expect(view.queryByLabelText("Acting agent identity")).toBeNull();
  });

  test("clears credentials, inbox and drafts on identity and project changes", async () => {
    const { view, requests } = connect();
    await openProject(view);
    await openMailbox(view);
    draft(view, "Private draft for the first identity.");
    fireEvent.change(view.getByLabelText("Acting agent identity"), {
      target: { value: fixtureRecipient },
    });
    expect(
      (view.getByLabelText("Identity token (if required)") as HTMLInputElement)
        .value,
    ).toBe("");
    expect(
      view.queryByRole("form", { name: "Compose agent message" }),
    ).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "Open inbox" }));
    await waitFor(() =>
      expect(
        view.getByRole("form", { name: "Compose agent message" }),
      ).toBeDefined(),
    );
    expect(
      (view.getByLabelText("Message body") as HTMLTextAreaElement).value,
    ).toBe("");
    const lastInbox = requests
      .filter((request) => request.url.pathname.endsWith("/messages/inbox"))
      .at(-1)!;
    expect(lastInbox.url.searchParams.get("agent_name")).toBe(fixtureRecipient);
    expect(lastInbox.headers.has("X-Agent-Mail-Registration-Token")).toBe(
      false,
    );
    await openProject(view, "/workspace/other-project");
    expect(view.queryByLabelText("Identity token (if required)")).toBeNull();
    expect(
      view.queryByRole("form", { name: "Compose agent message" }),
    ).toBeNull();
    expect(
      (view.getByLabelText("Acting agent identity") as HTMLSelectElement).value,
    ).toBe("");
    const directoryRequests = requests.filter((request) =>
      request.url.pathname.endsWith("/agents"),
    );
    expect(directoryRequests.at(-1)!.url.searchParams.get("project_key")).toBe(
      "/workspace/other-project",
    );
  });
});
