import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { createRequire } from "node:module";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { CreatePipelineInput } from "../../../../gateway/src/models/pipeline";
import { pipelines } from "../../../../gateway/src/routes/pipelines";
import {
  clearAll,
  createPipeline,
  getPipeline,
  getRun,
  listPipelines,
  pauseRun,
  runPipeline,
} from "../../../../gateway/src/services/pipeline.service";
import { PipelinesPage } from "../../pages/Pipelines";
import { useUiStore } from "../../stores/ui";
import { usePipelineRuns, usePipelines, useRunPipeline } from "../usePipelines";

try {
  GlobalRegistrator.register();
} catch {
  // Another DOM test may have registered the environment already.
}

// Register the DOM before initializing React's input event handling.
const { act, cleanup, fireEvent, render, renderHook, waitFor } = await import(
  "@testing-library/react"
);

const originalFetch = globalThis.fetch;
let actor = "alice";
// Use the gateway's declared Hono dependency for this cross-workspace test.
const gatewayRequire = createRequire(
  new URL("../../../../gateway/package.json", import.meta.url),
);
const { Hono } = gatewayRequire("hono") as {
  Hono: new () => typeof pipelines;
};
const app = new Hono();
app.use("*", async (context, next) => {
  context.set("auth", { userId: actor, isAdmin: false, workspaceIds: [] });
  await next();
});
app.route("/api/pipelines", pipelines);

beforeEach(async () => {
  actor = "alice";
  useUiStore.getState().setMockMode(false);
  await clearAll();
});

afterEach(async () => {
  cleanup();
  globalThis.fetch = originalFetch;
  await clearAll();
});

function replaceFetch(
  handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
) {
  const fetch = mock(handler);
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
  return fetch;
}

function connectToRoutes() {
  return replaceFetch(async (input, init) =>
    app.request(new URL(String(input), "http://gateway.test").toString(), init),
  );
}

function definition(steps: CreatePipelineInput["steps"]): CreatePipelineInput {
  return {
    name: "Review release",
    trigger: { type: "manual", config: { type: "manual", config: {} } },
    retryPolicy: { maxRetries: 0, initialDelay: 1, maxDelay: 1 },
    steps,
  };
}

function gate(id: string, name: string): CreatePipelineInput["steps"][number] {
  return {
    id,
    name,
    type: "approval",
    config: {
      type: "approval",
      config: {
        approvers: ["alice", "bob"],
        message: "Review the proposed changes before continuing.",
        minApprovals: 2,
      },
    },
  };
}

describe("pipeline query lifecycle", () => {
  test("inline filters and newly allocated fallback arrays do not cause fetch loops", async () => {
    const fetch = replaceFetch(async () => Response.json({ data: [] }));
    const { result, rerender } = renderHook(() => ({
      pipelines: usePipelines({ enabled: true }),
      runs: usePipelineRuns("release-pipeline", {
        status: ["running", "paused"],
        limit: 10,
      }),
    }));
    await act(async () => {});
    expect(result.current.pipelines.isLoading).toBe(false);
    expect(result.current.runs.isLoading).toBe(false);
    const refetch = result.current.runs.refetch;
    expect(fetch).toHaveBeenCalledTimes(2);
    await act(async () => rerender());
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(result.current.runs.refetch).toBe(refetch);
  });

  test("aborts obsolete requests and ignores their late responses", async () => {
    let resolveFirst!: (response: Response) => void;
    const signals: AbortSignal[] = [];
    const fetch = replaceFetch((input, init) => {
      if (init?.signal) signals.push(init.signal);
      if (String(input).includes("/old-pipeline/")) {
        return new Promise((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve(Response.json({ data: [{ id: "current-run" }] }));
    });
    const { result, rerender, unmount } = renderHook(
      ({ id }) => usePipelineRuns(id),
      { initialProps: { id: "old-pipeline" } },
    );
    const obsoleteRefetch = result.current.refetch;
    rerender({ id: "new-pipeline" });
    await waitFor(() =>
      expect(result.current.data?.[0]?.id).toBe("current-run"),
    );
    expect(signals[0]?.aborted).toBe(true);
    await act(async () => {
      resolveFirst(Response.json({ data: [{ id: "obsolete-run" }] }));
      await obsoleteRefetch();
    });
    expect(result.current.data?.[0]?.id).toBe("current-run");
    expect(fetch).toHaveBeenCalledTimes(2);
    const currentRefetch = result.current.refetch;
    unmount();
    expect(signals[1]?.aborted).toBe(true);
    await currentRefetch();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  test("polls run state at a bounded interval and preserves the loaded list while refreshing", async () => {
    let resolveRefresh!: (response: Response) => void;
    const fetch = replaceFetch(async () => {
      if (fetch.mock.calls.length === 1) {
        return Response.json({ data: [{ id: "live-run", status: "running" }] });
      }
      return new Promise((resolve) => {
        resolveRefresh = resolve;
      });
    });
    const { result } = renderHook(() => usePipelineRuns("pipeline"));
    await waitFor(() =>
      expect(result.current.data?.[0]?.status).toBe("running"),
    );
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2), {
      timeout: 3_000,
    });
    expect(result.current.isLoading).toBe(false);
    expect(result.current.data?.[0]?.id).toBe("live-run");
    await act(async () => {
      resolveRefresh(
        Response.json({ data: [{ id: "live-run", status: "completed" }] }),
      );
    });
    expect(result.current.data?.[0]?.status).toBe("completed");
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe("pipeline UI with real gateway routes", () => {
  test("creates a valid pipeline with an explicit repository, provider, driver and model", async () => {
    const fetch = connectToRoutes();
    const view = render(<PipelinesPage />);
    await view.findByText("No pipelines yet");
    fireEvent.click(view.getByRole("button", { name: "New Pipeline" }));
    fireEvent.change(view.getByLabelText("New pipeline name"), {
      target: { value: "Verify repository" },
    });
    fireEvent.change(view.getByLabelText("Initial step prompt"), {
      target: { value: "Check the selected repository" },
    });
    expect(
      (
        view.getByRole("button", {
          name: "Create Pipeline",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    fireEvent.change(view.getByLabelText("Working directory"), {
      target: { value: "/projects/example" },
    });
    fireEvent.change(view.getByLabelText("Model provider"), {
      target: { value: "codex" },
    });
    fireEvent.change(view.getByLabelText("Agent driver"), {
      target: { value: "acp" },
    });
    fireEvent.change(view.getByLabelText("Model name"), {
      target: { value: "chosen-model" },
    });
    fireEvent.click(view.getByRole("button", { name: "Create Pipeline" }));
    await view.findByText("Verify repository");

    const saved = listPipelines().pipelines[0]!;
    expect(saved.trigger.config).toEqual({ type: "manual", config: {} });
    expect(saved.steps[0]?.config).toEqual({
      type: "agent_task",
      config: {
        prompt: "Check the selected repository",
        workingDirectory: "/projects/example",
        provider: "codex",
        driver: "acp",
        model: "chosen-model",
      },
    });
    expect(
      fetch.mock.calls.filter(([, init]) => init?.method === "POST"),
    ).toHaveLength(1);
    expect(view.queryByRole("alert")).toBeNull();
  });

  test("persists new-session routing without converting defaults to pins", async () => {
    connectToRoutes();
    const view = render(<PipelinesPage />);
    await view.findByText("No pipelines yet");
    fireEvent.click(view.getByRole("button", { name: "New Pipeline" }));
    fireEvent.change(view.getByLabelText("New pipeline name"), {
      target: { value: "Policy-selected verification" },
    });
    fireEvent.change(view.getByLabelText("Working directory"), {
      target: { value: "/projects/routed" },
    });
    fireEvent.click(view.getByLabelText("Use routing for new sessions"));
    fireEvent.change(view.getByLabelText("New session workspace ID"), {
      target: { value: "workspace-routed" },
    });
    fireEvent.change(view.getByLabelText("Routing task type"), {
      target: { value: "coding" },
    });
    fireEvent.click(view.getByRole("button", { name: "Create Pipeline" }));
    await view.findByText("Policy-selected verification");
    const saved = listPipelines().pipelines[0]!;
    expect(saved.steps[0]?.config).toEqual({
      type: "agent_task",
      config: {
        prompt: "Run verification suite and summarize results",
        workingDirectory: "/projects/routed",
        workspaceId: "workspace-routed",
        routing: { enabled: true, taskType: "coding" },
      },
    });
    expect(view.queryByRole("alert")).toBeNull();
  });

  test("rejects malformed routing through the actual pipeline creation route", async () => {
    for (const routing of [
      { enabled: true, workspaceId: "hidden-workspace" },
      { enabled: true, taskType: "" },
      { taskType: "coding" },
    ]) {
      const result = await app.request("/api/pipelines", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Invalid route",
          trigger: { type: "manual", config: { type: "manual", config: {} } },
          steps: [
            {
              id: "task",
              name: "Task",
              type: "agent_task",
              config: {
                type: "agent_task",
                config: { prompt: "Check", routing },
              },
            },
          ],
        }),
      });
      expect(result.status).toBe(400);
    }
    expect(listPipelines().total).toBe(0);
  });

  test("one enable/disable click writes one pipeline version", async () => {
    const saved = createPipeline(
      definition([gate("review-gate", "Security review")]),
    );
    const fetch = connectToRoutes();
    const view = render(<PipelinesPage />);
    fireEvent.click(
      await view.findByRole("button", { name: /Review release/ }),
    );
    fireEvent.click(view.getByRole("button", { name: "Disable" }));
    await waitFor(() => expect(getPipeline(saved.id)?.enabled).toBe(false));
    await view.findByRole("button", { name: "Enable" });
    expect(getPipeline(saved.id)?.version).toBe(2);
    expect(
      fetch.mock.calls.filter(([, init]) => init?.method === "PUT"),
    ).toHaveLength(1);
  });

  test("run parameters reach the engine through the real request envelope", async () => {
    const saved = createPipeline(
      definition([
        {
          id: "mark",
          name: "Mark complete",
          type: "transform",
          config: {
            type: "transform",
            config: {
              operations: [{ op: "set", path: "done", value: true }],
              outputVariable: "result",
            },
          },
        },
      ]),
    );
    connectToRoutes();
    const { result } = renderHook(() => useRunPipeline());
    let runId = "";
    await act(async () => {
      runId = (await result.current.mutate(saved.id, { release: "v7" })).id;
    });
    expect(getRun(runId)?.triggerParams).toEqual({ release: "v7" });
    expect(getRun(runId)?.context["release"]).toBe("v7");
  });

  test("shows parallel approval gates from the run and records the authenticated operator's decision", async () => {
    const saved = createPipeline(
      definition([
        {
          id: "reviews",
          name: "Parallel reviews",
          type: "parallel",
          config: {
            type: "parallel",
            config: { steps: ["security:review", "release:review"] },
          },
        },
        gate("security:review", "Security review"),
        gate("release:review", "Release review"),
      ]),
    );
    const run = await runPipeline(saved.id);
    await waitFor(() => expect(run.steps[2]?.approvals).toBeDefined());
    const fetch = connectToRoutes();
    const view = render(<PipelinesPage />);
    fireEvent.click(
      await view.findByRole("button", { name: /Review release/ }),
    );
    const approve = await view.findByRole("button", {
      name: "Approve Security review",
    });
    expect(
      view.getByRole("button", { name: "Approve Release review" }),
    ).toBeDefined();
    fireEvent.click(approve);
    await view.findByText(
      "Decision approved recorded for security:review by alice.",
    );
    expect(run.steps[1]?.approvals?.map((record) => record.userId)).toEqual([
      "alice",
    ]);
    expect(run.steps[2]?.approvals).toEqual([]);
    const approvalRequest = fetch.mock.calls.find(([url]) =>
      String(url).includes("/approve?"),
    )!;
    const url = new URL(String(approvalRequest[0]), "http://gateway.test");
    expect(url.searchParams.get("step_id")).toBe("security:review");
    expect(url.searchParams.has("user_id")).toBe(false);
    expect(JSON.parse(String(approvalRequest[1]?.body))).toEqual({
      decision: "approved",
    });
  });

  test("shows authorization failures without recording a vote", async () => {
    const saved = createPipeline(
      definition([gate("security:review", "Security review")]),
    );
    const run = await runPipeline(saved.id);
    await waitFor(() => expect(run.steps[0]?.approvals).toBeDefined());
    actor = "unlisted-operator";
    connectToRoutes();
    const view = render(<PipelinesPage />);
    fireEvent.click(
      await view.findByRole("button", { name: /Review release/ }),
    );
    fireEvent.click(
      await view.findByRole("button", { name: "Approve Security review" }),
    );
    await view.findByText("You are not an approver for this step");
    expect(run.steps[0]?.approvals).toEqual([]);
    expect(run.status).toBe("running");
  });

  test("a paused approval run must resume before decisions can be submitted", async () => {
    const saved = createPipeline(
      definition([gate("security:review", "Security review")]),
    );
    const run = await runPipeline(saved.id);
    await waitFor(() => expect(run.steps[0]?.approvals).toBeDefined());
    pauseRun(run.id);
    connectToRoutes();
    const view = render(<PipelinesPage />);
    fireEvent.click(
      await view.findByRole("button", { name: /Review release/ }),
    );
    const resume = await view.findByRole("button", {
      name: `Resume run ${run.id}`,
    });
    expect(
      view.queryByRole("button", { name: "Approve Security review" }),
    ).toBeNull();
    fireEvent.click(resume);
    fireEvent.click(
      await view.findByRole("button", { name: "Reject Security review" }),
    );
    await view.findByText(
      "Decision rejected recorded for security:review by alice.",
    );
    await waitFor(() => expect(run.status).toBe("failed"));
    expect(run.steps[0]?.approvals?.[0]?.decision).toBe("rejected");
  });
});
