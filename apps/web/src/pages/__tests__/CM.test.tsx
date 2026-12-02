import { afterEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { CMPage } from "../CM";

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

const guidance = {
  success: true,
  task: "Plan a database migration",
  relevantBullets: [
    {
      id: "b-rule",
      text: "Keep migrations reversible",
      kind: "procedure",
      state: "active",
      category: "database",
      score: 3,
    },
  ],
  antiPatterns: [
    {
      id: "b-warning",
      text: "Avoid unbounded locks",
      kind: "anti-pattern",
      state: "active",
      category: "database",
    },
  ],
  historySnippets: [
    {
      sourcePath: "/sessions/migration.jsonl",
      lineNumber: 42,
      agent: "claude",
      title: "Earlier migration",
      snippet: "A staged rollout kept locks short.",
      workspace: "/work/project",
    },
  ],
  deprecatedWarnings: ["An older migration rule was retired"],
  suggestedCassQueries: ["migration lock timeout"],
  semanticMode: "keyword",
  semanticNotice: "Semantic model is unavailable offline",
};

function response(data: unknown, status = 200) {
  return new Response(JSON.stringify({ data }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function failure(message: string, status = 503) {
  return new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

type RequestRecord = { url: string; init: RequestInit | undefined };
function connect(
  override?: (
    request: RequestRecord,
  ) => Response | undefined | Promise<Response | undefined>,
) {
  const requests: RequestRecord[] = [];
  globalThis.fetch = mock(
    async (input: string | URL | Request, init?: RequestInit) => {
      const record = { url: String(input), init };
      requests.push(record);
      const overridden = await override?.(record);
      if (overridden) return overridden;
      const path = record.url.split("?")[0];
      if (path === "/api/memory/health") {
        return response({
          available: true,
          healthy: true,
          overallStatus: "healthy",
          version: "0.3.0",
        });
      }
      if (path === "/api/memory/stats") {
        return response({
          success: true,
          total: 8,
          byState: { active: 5, pending: 2, deprecated: 1 },
          byKind: { rule: 5, "anti-pattern": 1, procedure: 2 },
          atRiskCount: 1,
          staleCount: 0,
        });
      }
      if (path === "/api/memory/rules") {
        return response([
          {
            id: "b-existing",
            text: "Existing playbook entry",
            kind: "rule",
            state: "active",
          },
        ]);
      }
      if (path === "/api/memory/context") {
        return response({
          ...guidance,
          task: JSON.parse(String(init?.body)).task,
        });
      }
      if (path === "/api/memory/outcome") {
        return response({
          success: true,
          recorded: JSON.parse(String(init?.body)).ruleIds.length,
          missing: [],
          outcomeId: "outcome-1",
        });
      }
      throw new Error(`Unexpected request: ${record.url}`);
    },
  ) as unknown as typeof fetch;
  return requests;
}

function renderMemory() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  });
  clients.add(client);
  return render(
    <QueryClientProvider client={client}>
      <CMPage />
    </QueryClientProvider>,
  );
}

async function retrieveGuidance(view: ReturnType<typeof renderMemory>) {
  fireEvent.change(view.getByLabelText("Task description"), {
    target: { value: "  Plan a database migration  " },
  });
  fireEvent.change(view.getByLabelText("Project directory"), {
    target: { value: "/work/project" },
  });
  fireEvent.change(view.getByLabelText("Session identifier"), {
    target: { value: "session-1" },
  });
  fireEvent.click(view.getByRole("button", { name: "Get task guidance" }));
  await view.findByText("Guidance for: Plan a database migration");
}

afterEach(() => {
  cleanup();
  for (const client of clients) client.clear();
  clients.clear();
  globalThis.fetch = originalFetch;
});

describe("Cass-Memory task workflow", () => {
  test("retrieves scoped guidance and applies selected rules to the original task's outcome", async () => {
    const requests = connect();
    const view = renderMemory();
    await retrieveGuidance(view);
    await view.findByText("A staged rollout kept locks short.");
    expect(view.getByText("/sessions/migration.jsonl:42")).toBeTruthy();
    expect(view.getByText("An older migration rule was retired")).toBeTruthy();
    expect(
      view.getByText("Semantic model is unavailable offline"),
    ).toBeTruthy();
    const contextRequest = requests.find(
      ({ url }) => url === "/api/memory/context",
    );
    expect(JSON.parse(String(contextRequest?.init?.body))).toEqual({
      task: "Plan a database migration",
      workspace: "/work/project",
      session: "session-1",
      top: 10,
      history: 3,
      days: 30,
    });

    const record = view.getByRole("button", {
      name: "Record outcome",
    }) as HTMLButtonElement;
    expect(record.disabled).toBe(true);
    fireEvent.click(view.getByRole("checkbox", { name: /Used b-rule:/ }));
    fireEvent.click(view.getByRole("checkbox", { name: /Used b-warning:/ }));
    fireEvent.change(view.getByLabelText("Task outcome"), {
      target: { value: "failure" },
    });

    // Editing the next task must not redirect feedback for this result.
    fireEvent.change(view.getByLabelText("Project directory"), {
      target: { value: "/different/project" },
    });
    fireEvent.change(view.getByLabelText("Session identifier"), {
      target: { value: "session-2" },
    });
    fireEvent.click(record);
    await view.findByText("Feedback applied to 2 rules.");
    const outcome = requests.find(({ url }) => url === "/api/memory/outcome");
    const body = JSON.parse(String(outcome?.init?.body));
    expect(body).toMatchObject({
      status: "failure",
      ruleIds: ["b-rule", "b-warning"],
      workspace: "/work/project",
      session: "session-1",
    });
    expect(typeof body.requestId).toBe("string");
    expect(body.requestId.length).toBeGreaterThan(0);
    expect(
      (
        view.getByRole("button", {
          name: "Record outcome",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    await waitFor(() =>
      expect(
        requests.filter(({ url }) => url === "/api/memory/stats").length,
      ).toBe(2),
    );
  });

  test("retries an uncertain outcome with exactly the same submission and locks its choices", async () => {
    let attempts = 0;
    const requests = connect(({ url }) => {
      if (url !== "/api/memory/outcome") return undefined;
      attempts++;
      return attempts === 1
        ? failure("Response was lost after recording")
        : undefined;
    });
    const view = renderMemory();
    await retrieveGuidance(view);
    fireEvent.click(view.getByRole("checkbox", { name: /Used b-rule:/ }));
    fireEvent.click(view.getByRole("button", { name: "Record outcome" }));
    await view.findByText("Response was lost after recording");
    expect(
      (view.getByLabelText("Task outcome") as HTMLSelectElement).disabled,
    ).toBe(true);
    expect(
      (
        view.getByRole("checkbox", {
          name: /Used b-warning:/,
        }) as HTMLInputElement
      ).disabled,
    ).toBe(true);
    fireEvent.click(view.getByRole("button", { name: "Retry outcome" }));
    await view.findByText("Feedback applied to 1 rule.");
    const sent = requests
      .filter(({ url }) => url === "/api/memory/outcome")
      .map(({ init }) => JSON.parse(String(init?.body)));
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
  });

  test("reports no-effect partial outcomes without claiming that feedback was applied", async () => {
    connect(({ url }) =>
      url === "/api/memory/outcome"
        ? response({
            success: true,
            effect: false,
            recorded: 0,
            reason: "No implicit signal strong enough to record feedback",
          })
        : undefined,
    );
    const view = renderMemory();
    await retrieveGuidance(view);
    fireEvent.click(view.getByRole("checkbox", { name: /Used b-rule:/ }));
    fireEvent.change(view.getByLabelText("Task outcome"), {
      target: { value: "partial" },
    });
    fireEvent.click(view.getByRole("button", { name: "Record outcome" }));
    await view.findByText(
      "No feedback was applied. No implicit signal strong enough to record feedback",
    );
    expect(view.queryByText(/Feedback applied to/)).toBeNull();
  });

  test("shows missing rule receipts and does not turn a zero update into a success count", async () => {
    connect(({ url }) =>
      url === "/api/memory/outcome"
        ? response({
            success: true,
            recorded: 0,
            missing: ["b-rule"],
            outcomeId: "outcome-2",
          })
        : undefined,
    );
    const view = renderMemory();
    await retrieveGuidance(view);
    fireEvent.click(view.getByRole("checkbox", { name: /Used b-rule:/ }));
    fireEvent.click(view.getByRole("button", { name: "Record outcome" }));
    await view.findByText("No matching rules were updated.");
    expect(view.getByText("Rules not found: b-rule")).toBeTruthy();
    expect(view.queryByText(/Feedback applied to/)).toBeNull();
  });

  test("clears prior selections and feedback when retrieving another task", async () => {
    connect();
    const view = renderMemory();
    await retrieveGuidance(view);
    fireEvent.click(view.getByRole("checkbox", { name: /Used b-rule:/ }));
    fireEvent.click(view.getByRole("button", { name: "Record outcome" }));
    await view.findByText("Feedback applied to 1 rule.");
    fireEvent.change(view.getByLabelText("Task description"), {
      target: { value: "Investigate lock contention" },
    });
    fireEvent.click(view.getByRole("button", { name: "Get task guidance" }));
    await view.findByText("Guidance for: Investigate lock contention");
    expect(
      (view.getByRole("checkbox", { name: /Used b-rule:/ }) as HTMLInputElement)
        .checked,
    ).toBe(false);
    expect(
      (
        view.getByRole("button", {
          name: "Record outcome",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(view.queryByText("Feedback applied to 1 rule.")).toBeNull();
  });

  test("keeps task guidance usable when health is degraded and allows rules-only requests", async () => {
    const requests = connect(({ url }) =>
      url === "/api/memory/health"
        ? response(
            {
              available: true,
              healthy: false,
              overallStatus: "degraded",
              version: "0.3.0",
            },
            503,
          )
        : url === "/api/memory/context"
          ? response({ ...guidance, historySnippets: [] })
          : undefined,
    );
    const view = renderMemory();
    await view.findByText(/degraded/);
    fireEvent.change(view.getByLabelText("History excerpts"), {
      target: { value: "0" },
    });
    await retrieveGuidance(view);
    await view.findByText("Session history was excluded from this request.");
    expect(
      JSON.parse(
        String(
          requests.find(({ url }) => url === "/api/memory/context")?.init?.body,
        ),
      ).history,
    ).toBe(0);
  });

  test("surfaces unavailable reads instead of showing an empty playbook", async () => {
    connect(({ url }) => {
      if (url.startsWith("/api/memory/rules"))
        return failure("Playbook cannot be read");
      if (url === "/api/memory/stats") return failure("Statistics unavailable");
      if (url === "/api/memory/context")
        return failure("Workspace is unavailable");
      return undefined;
    });
    const view = renderMemory();
    await view.findByText("Playbook rules: Playbook cannot be read");
    await view.findByText("Playbook statistics: Statistics unavailable");
    expect(view.queryByText("No playbook rules match this filter.")).toBeNull();
    fireEvent.change(view.getByLabelText("Task description"), {
      target: { value: "Investigate issue" },
    });
    fireEvent.click(view.getByRole("button", { name: "Get task guidance" }));
    await view.findByText("Workspace is unavailable");
    expect(
      view.queryByRole("region", { name: "Task guidance results" }),
    ).toBeNull();
  });

  test("treats an explicit unsuccessful outcome as a retryable failure", async () => {
    connect(({ url }) =>
      url === "/api/memory/outcome"
        ? response({ success: false, message: "Feedback was rejected" })
        : undefined,
    );
    const view = renderMemory();
    await retrieveGuidance(view);
    fireEvent.click(view.getByRole("checkbox", { name: /Used b-rule:/ }));
    fireEvent.click(view.getByRole("button", { name: "Record outcome" }));
    await view.findByText("Feedback was rejected");
    expect(view.getByRole("button", { name: "Retry outcome" })).toBeTruthy();
    expect(view.queryByText(/Feedback applied to/)).toBeNull();
  });
});
