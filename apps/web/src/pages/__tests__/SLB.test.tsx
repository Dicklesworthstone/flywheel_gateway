import { afterEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SLBPage } from "../SLB";

try {
  GlobalRegistrator.register();
} catch {
  /* Shared web test DOM. */
}
const { cleanup, fireEvent, render, waitFor } = await import(
  "@testing-library/react"
);
const originalFetch = globalThis.fetch;
const clients = new Set<QueryClient>();
const reviewer = {
  session: {
    id: "reviewer-1",
    agent: "HumanReviewer",
    program: "flywheel-web",
    model: "human",
    project_path: "/work/project",
    started_at: "2026-12-02T00:00:00Z",
  },
  key: "private-review-key",
};
const request = {
  id: "request-1",
  command: "git push",
  tier: "dangerous",
  status: "pending",
  requestor_agent: "Worker",
  project_path: "/work/project",
  required_approvals: 1,
  reason: "Publish reviewed changes",
  safety: "Tests passed",
  expected_effect: "Update remote branch",
  goal: "Ship the fix",
  approval_policy: "same_host",
  approval_policy_label: "Same-host peer review",
  created_at: "2026-12-02T00:00:00Z",
};

function response(data: unknown, status = 200) {
  return new Response(JSON.stringify({ data }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
type RequestRecord = { url: string; init: RequestInit | undefined };
function connect(override?: (request: RequestRecord) => Response | undefined) {
  const requests: RequestRecord[] = [];
  globalThis.fetch = mock(
    async (input: string | URL | Request, init?: RequestInit) => {
      const record = { url: String(input), init };
      requests.push(record);
      const overridden = override?.(record);
      if (overridden) return overridden;
      const path = record.url.split("?")[0];
      if (path === "/api/slb/status")
        return response({ available: true, version: "1.0.0" });
      if (path === "/api/slb/sessions" || path === "/api/slb/sessions/resume") {
        return response(
          init?.method === "POST" ? reviewer : [reviewer.session],
        );
      }
      if (path === "/api/slb/requests/pending") return response([request]);
      if (path === "/api/slb/requests/request-1") return response(request);
      if (path?.endsWith("/approve") || path?.endsWith("/reject")) {
        return response({
          review_id: "review-1",
          request_id: request.id,
          request_status: "approved",
        });
      }
      return response({});
    },
  ) as unknown as typeof fetch;
  return requests;
}

function renderSlb() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  });
  clients.add(client);
  const view = render(
    <QueryClientProvider client={client}>
      <SLBPage />
    </QueryClientProvider>,
  );
  return { view, client };
}

async function startReviewer(view: ReturnType<typeof renderSlb>["view"]) {
  await view.findByText("SLB v1.0.0");
  fireEvent.change(view.getByLabelText("Project directory"), {
    target: { value: "/work/project" },
  });
  fireEvent.change(view.getByLabelText("Reviewer name"), {
    target: { value: "HumanReviewer" },
  });
  fireEvent.click(view.getByRole("button", { name: "Start reviewer session" }));
  await view.findByRole("button", { name: "End reviewer session" });
}

afterEach(() => {
  cleanup();
  for (const client of clients) client.clear();
  clients.clear();
  globalThis.fetch = originalFetch;
});

describe("SLB reviewer workflow", () => {
  test("starts a real project-scoped reviewer, inspects the request, approves with its key, then ends it", async () => {
    const requests = connect();
    const { view, client } = renderSlb();
    const approve = await view.findByRole("button", {
      name: /^Approve$/,
    });
    expect((approve as HTMLButtonElement).disabled).toBe(true);
    await startReviewer(view);
    await waitFor(() =>
      expect(
        (
          view.getByRole("button", {
            name: /^Approve$/,
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );
    fireEvent.click(view.getByRole("button", { name: /^Approve$/ }));
    await view.findByText("Tests passed");
    await view.findByText("Same-host peer review", { exact: false });
    fireEvent.change(view.getByLabelText("Review comments"), {
      target: { value: "Verified the change" },
    });
    fireEvent.click(view.getByRole("button", { name: "Confirm approval" }));
    await waitFor(() =>
      expect(requests.some(({ url }) => url.endsWith("/approve"))).toBe(true),
    );
    const approval = requests.find(({ url }) => url.endsWith("/approve"));
    expect(JSON.parse(String(approval?.init?.body))).toEqual({
      sessionId: "reviewer-1",
      sessionKey: reviewer.key,
      project: "/work/project",
      comments: "Verified the change",
    });
    expect(requests.some(({ url }) => url.includes(reviewer.key))).toBe(false);
    expect(
      requests.some(({ url }) =>
        url.includes("/heartbeat?project=%2Fwork%2Fproject"),
      ),
    ).toBe(true);
    expect(
      JSON.stringify(
        client
          .getMutationCache()
          .getAll()
          .map((mutation) => mutation.state),
      ),
    ).not.toContain(reviewer.key);
    expect(
      JSON.stringify(
        client
          .getQueryCache()
          .getAll()
          .map((query) => query.state.data),
      ),
    ).not.toContain(reviewer.key);
    await waitFor(() => expect(view.queryByRole("dialog")).toBeNull());
    fireEvent.click(view.getByRole("button", { name: "End reviewer session" }));
    await view.findByRole("button", { name: "Start reviewer session" });
    expect(
      requests.some(
        ({ url }) =>
          url === "/api/slb/sessions/reviewer-1/end?project=%2Fwork%2Fproject",
      ),
    ).toBe(true);
  });

  test("resumes with the original credentials and requires a meaningful rejection reason", async () => {
    const requests = connect();
    const { view, client } = renderSlb();
    await view.findByText("SLB v1.0.0");
    fireEvent.change(view.getByLabelText("Project directory"), {
      target: { value: "/work/project" },
    });
    fireEvent.change(view.getByLabelText("Reviewer name"), {
      target: { value: "HumanReviewer" },
    });
    fireEvent.click(
      view.getByLabelText("Resume an existing web reviewer session"),
    );
    fireEvent.change(view.getByLabelText("Reviewer session ID"), {
      target: { value: "original-session" },
    });
    fireEvent.change(view.getByLabelText("Reviewer session key"), {
      target: { value: "original-private-key" },
    });
    fireEvent.click(
      view.getByRole("button", { name: "Resume reviewer session" }),
    );
    await view.findByRole("button", { name: "End reviewer session" });
    expect(
      JSON.parse(
        String(
          requests.find(({ url }) => url.endsWith("/sessions/resume"))?.init
            ?.body,
        ),
      ),
    ).toMatchObject({
      sessionId: "original-session",
      sessionKey: "original-private-key",
      project: "/work/project",
    });
    fireEvent.click(view.getByRole("button", { name: /^Reject$/ }));
    const confirm = await view.findByRole("button", {
      name: "Confirm rejection",
    });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(view.getByLabelText("Rejection reason"), {
      target: { value: "Resolve failing tests first" },
    });
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(requests.some(({ url }) => url.endsWith("/reject"))).toBe(true),
    );
    expect(
      JSON.parse(
        String(requests.find(({ url }) => url.endsWith("/reject"))?.init?.body),
      ),
    ).toMatchObject({
      sessionId: reviewer.session.id,
      sessionKey: reviewer.key,
      reason: "Resolve failing tests first",
    });
    expect(
      JSON.stringify(
        client
          .getMutationCache()
          .getAll()
          .map((mutation) => mutation.state),
      ),
    ).not.toContain("original-private-key");
  });

  test("prevents self-review in the queue", async () => {
    connect(({ url }) =>
      url.includes("/requests/pending")
        ? response([{ ...request, requestor_agent: "HumanReviewer" }])
        : undefined,
    );
    const { view } = renderSlb();
    await startReviewer(view);
    expect(
      (
        (await view.findByRole("button", {
          name: /^Approve$/,
        })) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(
      (
        view.getByRole("button", {
          name: /^Reject$/,
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });

  test("shows unavailable queues and failed reviews without claiming success", async () => {
    const requests = connect(({ url }) =>
      url.endsWith("/approve")
        ? new Response(
            JSON.stringify({
              error: {
                message: "Review refused",
                hint: "Independent reviewer required",
              },
            }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          )
        : undefined,
    );
    const { view } = renderSlb();
    await startReviewer(view);
    fireEvent.click(await view.findByRole("button", { name: /^Approve$/ }));
    fireEvent.click(
      await view.findByRole("button", { name: "Confirm approval" }),
    );
    await view.findByText("Review refused. Independent reviewer required");
    expect(view.queryByRole("dialog")).not.toBeNull();
    expect(requests.filter(({ url }) => url.endsWith("/approve"))).toHaveLength(
      1,
    );
  });

  test("does not report an empty safety queue when its fetch fails", async () => {
    connect(({ url }) =>
      url.includes("/requests/pending")
        ? new Response(
            JSON.stringify({ error: { message: "SLB database unavailable" } }),
            { status: 503, headers: { "Content-Type": "application/json" } },
          )
        : undefined,
    );
    const { view } = renderSlb();
    await view.findByText("SLB database unavailable");
    expect(view.queryByText("No pending requests.")).toBeNull();
  });
});
