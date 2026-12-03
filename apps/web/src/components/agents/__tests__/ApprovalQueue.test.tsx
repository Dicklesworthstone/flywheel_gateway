import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { SafetyApproval } from "../../../hooks/useApprovals";
import { AgentsPage } from "../../../pages/Agents";
import { useUiStore } from "../../../stores/ui";
import { ApprovalQueue } from "../ApprovalQueue";

try {
  GlobalRegistrator.register();
} catch {
  // Another web test may already have registered the DOM.
}
const { cleanup, fireEvent, render, waitFor, within } = await import(
  "@testing-library/react"
);
const originalFetch = globalThis.fetch;
const clients = new Set<QueryClient>();

function approval(overrides: Partial<SafetyApproval> = {}): SafetyApproval {
  return {
    id: "appr-native-1",
    agentId: "agent-coding",
    sessionId: "session-native",
    workspaceId: "workspace-app",
    operation: {
      type: "execution",
      command: "git push origin main",
      path: "/work/app",
      description: "Publish the reviewed changes",
      details: {
        toolName: "Bash",
        toolUseId: "tool-call-1",
        source: "sdk",
        input: { command: "git push origin main", timeout: 120000 },
        nativePermissionPrompt: true,
      },
    },
    rule: {
      id: "git-push",
      name: "Review remote writes",
      message: "Remote writes require operator approval",
    },
    context: {
      recentActions: ["git diff --check", "bun test"],
      taskDescription: "Publish the reviewed implementation",
    },
    status: "pending",
    priority: "high",
    requestedAt: new Date(Date.now() - 60_000).toISOString(),
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
    ...overrides,
  };
}

function response(data: unknown, status = 200) {
  return Response.json({ data }, { status });
}

function server(
  options: {
    initial?: SafetyApproval;
    invalidList?: boolean;
    listError?: boolean;
    detailError?: boolean;
    conflict?: boolean;
    ambiguous?: boolean;
    beforePost?: () => Promise<void>;
  } = {},
) {
  let current = options.initial ?? approval();
  let listError = options.listError ?? false;
  let detailError = options.detailError ?? false;
  let detailReads = 0;
  const decisions: Record<string, unknown>[] = [];
  const paths: string[] = [];
  globalThis.fetch = mock(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      paths.push(url);
      if (url === "/api/safety/approvals?status=pending") {
        if (listError)
          return Response.json(
            { error: { message: "Administrator access required" } },
            { status: 403 },
          );
        return response(
          options.invalidList
            ? [{ ...current, operation: "git push" }]
            : current.status === "pending"
              ? [current]
              : [],
        );
      }
      if (url === `/api/safety/approvals/${current.id}`) {
        detailReads += 1;
        if (detailError)
          return Response.json(
            { error: { message: "Approval storage unavailable" } },
            { status: 503 },
          );
        return response(current);
      }
      if (
        url === `/api/safety/approvals/${current.id}/decide` &&
        init?.method === "POST"
      ) {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        decisions.push(body);
        await options.beforePost?.();
        current = {
          ...current,
          status: options.conflict
            ? "denied"
            : (body["decision"] as "approved" | "denied"),
          decidedBy: "gateway-authenticated-operator",
          decidedAt: new Date().toISOString(),
        };
        if (options.conflict)
          return Response.json(
            {
              error: {
                code: "APPROVAL_CONFLICT",
                message: "Another operator already decided this request",
              },
            },
            { status: 409 },
          );
        if (options.ambiguous)
          throw new TypeError("Connection lost after submitting the decision");
        return response({ success: true, request: current });
      }
      return response([]);
    },
  ) as unknown as typeof fetch;
  return {
    decisions,
    paths,
    get detailReads() {
      return detailReads;
    },
    update(next: Partial<SafetyApproval>) {
      current = { ...current, ...next };
    },
    recoverList() {
      listError = false;
    },
    recoverDetail() {
      detailError = false;
    },
  };
}

function show(page = false) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      // Production enables mutation retries globally; approvals must override it.
      mutations: { retry: 1, retryDelay: 0 },
    },
  });
  clients.add(client);
  const view = render(
    <QueryClientProvider client={client}>
      {page ? <AgentsPage /> : <ApprovalQueue />}
    </QueryClientProvider>,
  );
  return { ...view, client };
}

async function review(view: ReturnType<typeof show>) {
  fireEvent.click(
    await view.findByRole("button", { name: "Review operation appr-native-1" }),
  );
  const dialog = await view.findByRole("dialog", {
    name: "Review agent operation",
  });
  await waitFor(() =>
    expect(
      (
        within(dialog).getByRole("button", {
          name: "Approve operation",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(false),
  );
  return within(dialog);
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

describe("Native agent approval review", () => {
  test("the complete Agents page renders a real structured operation and full review safely", async () => {
    const backend = server();
    const view = show(true);
    const dialog = await review(view);
    expect(view.getByRole("button", { name: "Spawn Agent" })).toBeTruthy();
    expect(dialog.getByText("git push origin main").textContent).toBe(
      "git push origin main",
    );
    expect(dialog.getByText("/work/app")).toBeTruthy();
    expect(dialog.getByText("workspace-app")).toBeTruthy();
    expect(dialog.getByText("session-native")).toBeTruthy();
    expect(
      dialog.getByText("Publish the reviewed implementation"),
    ).toBeTruthy();
    expect(
      dialog.getByText(/"nativePermissionPrompt": true/).textContent,
    ).toContain('"timeout": 120000');
    expect(dialog.getByText(/git diff --check/).textContent).toContain(
      "bun test",
    );
    expect(dialog.getByText(/Requested .* · Expires/)).toBeTruthy();
    expect(backend.decisions).toEqual([]);
  });

  test("records only the reviewed decision and reason, then refreshes the queue and agents", async () => {
    const backend = server();
    const view = show(true);
    const dialog = await review(view);
    const agentReads = backend.paths.filter(
      (path) => path === "/api/agents",
    ).length;
    fireEvent.change(dialog.getByLabelText("Decision reason (optional)"), {
      target: { value: "  Reviewed the diff and destination.  " },
    });
    fireEvent.click(dialog.getByRole("button", { name: "Approve operation" }));
    await view.findByText(
      "Operation for agent-coding approved by gateway-authenticated-operator.",
    );
    expect(backend.decisions).toEqual([
      { decision: "approved", reason: "Reviewed the diff and destination." },
    ]);
    expect(backend.detailReads).toBeGreaterThanOrEqual(2);
    expect(
      view.getByText("No pending approval requests in queue."),
    ).toBeTruthy();
    expect(
      backend.paths.filter((path) => path === "/api/agents").length,
    ).toBeGreaterThan(agentReads);
  });

  test("supports denial without inventing an operator identity or a reason", async () => {
    const backend = server();
    const view = show();
    const dialog = await review(view);
    fireEvent.click(dialog.getByRole("button", { name: "Deny operation" }));
    await view.findByText(
      "Operation for agent-coding denied by gateway-authenticated-operator.",
    );
    expect(backend.decisions).toEqual([{ decision: "denied" }]);
  });

  test("shows authorization failures and allows refresh instead of claiming an empty queue", async () => {
    const backend = server({ listError: true });
    const view = show();
    expect((await view.findByRole("alert")).textContent).toContain(
      "Administrator access required",
    );
    expect(
      view.queryByText("No pending approval requests in queue."),
    ).toBeNull();
    backend.recoverList();
    fireEvent.click(view.getByRole("button", { name: "Refresh approvals" }));
    await view.findByRole("button", { name: "Review operation appr-native-1" });
    expect(view.queryByRole("alert")).toBeNull();
  });

  test("rejects malformed operation contracts visibly instead of exposing an unsafe approval button", async () => {
    server({ invalidList: true });
    const view = show();
    expect((await view.findByRole("alert")).textContent).toContain(
      "invalid approval details",
    );
    expect(view.queryByRole("button", { name: /Review operation/ })).toBeNull();
  });

  test("keeps decision controls disabled when current details cannot be loaded", async () => {
    const backend = server({ detailError: true });
    const view = show();
    fireEvent.click(
      await view.findByRole("button", {
        name: "Review operation appr-native-1",
      }),
    );
    expect((await view.findByRole("alert")).textContent).toContain(
      "Approval storage unavailable",
    );
    expect(
      (
        view.getByRole("button", {
          name: "Approve operation",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    backend.recoverDetail();
    fireEvent.click(
      view.getByRole("button", { name: "Refresh operation details" }),
    );
    await waitFor(() =>
      expect(
        (
          view.getByRole("button", {
            name: "Approve operation",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );
    expect(backend.decisions).toEqual([]);
  });

  test("requires another review when the authoritative operation changed before submission", async () => {
    const initial = approval();
    const backend = server({ initial });
    const view = show();
    const dialog = await review(view);
    backend.update({
      operation: {
        ...initial.operation,
        command: "git push --force origin main",
      },
    });
    fireEvent.click(dialog.getByRole("button", { name: "Approve operation" }));
    expect((await view.findByRole("alert")).textContent).toContain(
      "operation changed",
    );
    expect(backend.decisions).toEqual([]);
    expect(dialog.getByText("git push --force origin main")).toBeTruthy();
  });

  test("checks the deadline immediately before submitting a decision", async () => {
    const backend = server();
    const view = show();
    const dialog = await review(view);
    backend.update({ expiresAt: new Date(Date.now() - 1000).toISOString() });
    fireEvent.click(dialog.getByRole("button", { name: "Approve operation" }));
    expect((await view.findByRole("alert")).textContent).toContain("expired");
    expect(backend.decisions).toEqual([]);
    expect(
      (
        dialog.getByRole("button", {
          name: "Approve operation",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });

  test("disables an open review when its displayed deadline passes", async () => {
    server({
      initial: approval({
        expiresAt: new Date(Date.now() + 350).toISOString(),
      }),
    });
    const view = show();
    const dialog = await review(view);
    await waitFor(() =>
      expect(
        (
          dialog.getByRole("button", {
            name: "Approve operation",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(true),
    );
    expect(dialog.getByText("This request is expired.")).toBeTruthy();
  });

  test("reconciles another operator's decision and never retries a conflicting submission", async () => {
    const backend = server({ conflict: true });
    const view = show();
    const dialog = await review(view);
    fireEvent.click(dialog.getByRole("button", { name: "Approve operation" }));
    expect((await view.findByRole("alert")).textContent).toContain(
      "Another operator already decided",
    );
    expect(backend.decisions).toHaveLength(1);
    expect(
      dialog.getByText(
        "This request is denied (gateway-authenticated-operator).",
      ),
    ).toBeTruthy();
    expect(
      (
        dialog.getByRole("button", {
          name: "Approve operation",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });

  test("reconciles a lost response without automatically resending an approval", async () => {
    const backend = server({ ambiguous: true });
    const view = show();
    const dialog = await review(view);
    fireEvent.click(dialog.getByRole("button", { name: "Approve operation" }));
    expect((await view.findByRole("alert")).textContent).toContain(
      "Connection lost",
    );
    expect(backend.decisions).toHaveLength(1);
    expect(
      dialog.getByText(
        "This request is approved (gateway-authenticated-operator).",
      ),
    ).toBeTruthy();
    expect(
      (
        dialog.getByRole("button", {
          name: "Approve operation",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });

  test("locks approval, denial, and dismiss controls while a decision is pending", async () => {
    let release!: () => void;
    const submitted = new Promise<void>((resolve) => {
      release = resolve;
    });
    const backend = server({ beforePost: () => submitted });
    const view = show();
    const dialog = await review(view);
    fireEvent.click(dialog.getByRole("button", { name: "Approve operation" }));
    await waitFor(() => expect(backend.decisions).toHaveLength(1));
    expect(
      (
        dialog.getByRole("button", {
          name: "Recording decision…",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(
      (
        dialog.getByRole("button", {
          name: "Deny operation",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(
      (
        dialog.getByRole("button", {
          name: "Close review",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    fireEvent.click(dialog.getByRole("button", { name: "Deny operation" }));
    release();
    await view.findByText(
      "Operation for agent-coding approved by gateway-authenticated-operator.",
    );
    expect(backend.decisions).toHaveLength(1);
  });

  test("does not fetch or decide live requests in demo mode", async () => {
    const backend = server();
    useUiStore.getState().setMockMode(true);
    const view = show();
    expect(
      view.getByText(
        "Turn off demo mode to review live agent approval requests.",
      ),
    ).toBeTruthy();
    expect(backend.paths).toEqual([]);
    expect(
      view.queryByRole("button", { name: /Approve operation/ }),
    ).toBeNull();
  });
});
