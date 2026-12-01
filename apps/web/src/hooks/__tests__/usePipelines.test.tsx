import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { createRequire } from "node:module";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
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
  updatePipeline,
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
const {
  act,
  cleanup,
  fireEvent,
  render: renderWithoutProviders,
  renderHook,
  waitFor,
  within,
} = await import("@testing-library/react");

const originalFetch = globalThis.fetch;
let actor = "alice";
let queryClient: QueryClient;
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
  queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Number.POSITIVE_INFINITY },
    },
  });
  useUiStore.getState().setMockMode(false);
  await clearAll();
});

afterEach(async () => {
  cleanup();
  queryClient.clear();
  globalThis.fetch = originalFetch;
  await clearAll();
});

function render(ui: ReactElement) {
  return renderWithoutProviders(
    <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>,
  );
}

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
  test("round-trips a bead project selector through both editors and can explicitly return to all projects", async () => {
    const input = definition([gate("review", "Review bead work")]);
    input.trigger = {
      type: "bead_event",
      config: {
        type: "bead_event",
        config: {
          events: ["created", "closed"],
          projectRoot: "/projects/original",
          beadLabels: ["backend"],
        },
      },
    };
    const saved = createPipeline(input);
    const fetch = connectToRoutes();
    const view = render(<PipelinesPage />);
    fireEvent.click(
      await view.findByRole("button", { name: /Review release/ }),
    );
    fireEvent.click(view.getByRole("button", { name: "Edit" }));
    const project = view.getByLabelText(
      /Project directory/,
    ) as HTMLInputElement;
    expect(project.value).toBe("/projects/original");
    fireEvent.change(project, { target: { value: "/projects/selected" } });
    fireEvent.click(view.getByRole("button", { name: "Definition JSON" }));
    const json = view.getByLabelText(
      "Pipeline definition JSON",
    ) as HTMLTextAreaElement;
    const edited = JSON.parse(json.value);
    expect(edited.trigger.config.config.projectRoot).toBe("/projects/selected");
    edited.description = "Scope this workflow to one project";
    fireEvent.change(json, { target: { value: JSON.stringify(edited) } });
    fireEvent.click(view.getByRole("button", { name: "Use form editor" }));
    expect(
      (view.getByLabelText(/Project directory/) as HTMLInputElement).value,
    ).toBe("/projects/selected");
    fireEvent.click(view.getByRole("button", { name: "Save Pipeline" }));
    await waitFor(() => expect(getPipeline(saved.id)?.version).toBe(2));
    expect(getPipeline(saved.id)?.trigger.config).toEqual({
      type: "bead_event",
      config: {
        events: ["created", "closed"],
        projectRoot: "/projects/selected",
        beadLabels: ["backend"],
      },
    });
    expect(getPipeline(saved.id)?.description).toBe(
      "Scope this workflow to one project",
    );
    await waitFor(() =>
      expect(view.queryByRole("button", { name: "Save Pipeline" })).toBeNull(),
    );
    fireEvent.click(view.getByRole("button", { name: "Edit" }));
    fireEvent.change(view.getByLabelText(/Project directory/), {
      target: { value: "" },
    });
    fireEvent.click(view.getByRole("button", { name: "Save Pipeline" }));
    await waitFor(() => expect(getPipeline(saved.id)?.version).toBe(3));
    expect(getPipeline(saved.id)?.trigger.config).toEqual({
      type: "bead_event",
      config: { events: ["created", "closed"], beadLabels: ["backend"] },
    });
    const updates = fetch.mock.calls.filter(
      ([, init]) => init?.method === "PUT",
    );
    expect(updates).toHaveLength(2);
    expect(
      JSON.parse(String(updates[1]?.[1]?.body)).trigger.config.config
        .projectRoot,
    ).toBeUndefined();
  });

  test("edits rich definitions without dropping complex steps, retry policies or hidden webhook credentials", async () => {
    const input: CreatePipelineInput = {
      ...definition([
        {
          id: "parallel",
          name: "Review lanes",
          type: "parallel",
          config: {
            type: "parallel",
            config: {
              steps: ["wait", "transform"],
              failFast: true,
              maxConcurrency: 2,
            },
          },
          timeout: 45_000,
        },
        {
          id: "wait",
          name: "External approval",
          type: "wait",
          config: {
            type: "wait",
            config: {
              mode: "webhook",
              webhookToken: "private-callback",
              timeout: 30_000,
            },
          },
          retryPolicy: {
            maxRetries: 1,
            initialDelay: 20,
            maxDelay: 50,
            multiplier: 2,
          },
        },
        {
          id: "transform",
          name: "Release context",
          type: "transform",
          config: {
            type: "transform",
            config: {
              operations: [{ op: "set", path: "release.ready", value: true }],
              outputVariable: "contextCopy",
            },
          },
          condition: "true",
          continueOnFailure: true,
        },
      ]),
      trigger: {
        type: "webhook",
        config: {
          type: "webhook",
          config: {
            secret: "private-trigger",
            expectedHeaders: { "X-Release-Key": "private-header" },
            payloadMapping: { release: "release.name" },
          },
        },
        enabled: false,
      },
      contextDefaults: { workspaceId: "release", nested: { preserved: true } },
      tags: ["release", "review"],
    };
    const saved = createPipeline(input);
    const before = structuredClone(saved);
    const fetch = connectToRoutes();
    const view = render(<PipelinesPage />);
    fireEvent.click(
      await view.findByRole("button", { name: /Review release/ }),
    );
    fireEvent.click(view.getByRole("button", { name: "Edit" }));
    fireEvent.click(view.getByRole("button", { name: "Definition JSON" }));
    const textarea = view.getByLabelText(
      "Pipeline definition JSON",
    ) as HTMLTextAreaElement;
    expect(textarea.value).not.toContain("private-callback");
    expect(textarea.value).not.toContain("private-trigger");
    expect(textarea.value).not.toContain("private-header");
    const edited = JSON.parse(textarea.value);
    edited.description = "Ready for the next release";
    fireEvent.change(textarea, { target: { value: JSON.stringify(edited) } });
    fireEvent.click(view.getByRole("button", { name: "Use form editor" }));
    fireEvent.change(view.getByLabelText("Pipeline name"), {
      target: { value: "Release checks v2" },
    });
    fireEvent.click(view.getByRole("button", { name: "Save Pipeline" }));
    await view.findByRole("button", { name: /Release checks v2/ });
    const after = getPipeline(saved.id)!;
    expect(after.version).toBe(2);
    expect(after.description).toBe("Ready for the next release");
    expect(after.steps).toEqual(before.steps);
    expect(after.trigger.config).toEqual(before.trigger.config);
    expect(after.contextDefaults).toEqual(before.contextDefaults);
    expect(after.retryPolicy).toEqual(before.retryPolicy);
    expect(after.tags).toEqual(before.tags);
    const payload = JSON.parse(
      String(
        fetch.mock.calls.find(([, init]) => init?.method === "PUT")?.[1]?.body,
      ),
    );
    expect(payload.expectedVersion).toBe(1);
    expect(payload.steps[1].config.config.webhookToken).toBeUndefined();
    expect(payload.trigger.config.config.secret).toBeUndefined();
  });

  test("reports malformed definitions locally and exact field errors from the API without creating a pipeline", async () => {
    const fetch = connectToRoutes();
    const view = render(<PipelinesPage />);
    await view.findByText("No pipelines yet");
    fireEvent.click(view.getByRole("button", { name: "New Pipeline" }));
    fireEvent.click(view.getByRole("button", { name: "Definition JSON" }));
    fireEvent.change(view.getByLabelText("Pipeline definition JSON"), {
      target: { value: "{" },
    });
    fireEvent.click(view.getByRole("button", { name: "Create Pipeline" }));
    await view.findByRole("alert");
    expect(
      fetch.mock.calls.filter(([, init]) => init?.method === "POST"),
    ).toHaveLength(0);
    const invalid = definition([
      gate("duplicate", "First"),
      gate("duplicate", "Second"),
    ]);
    fireEvent.change(view.getByLabelText("Pipeline definition JSON"), {
      target: { value: JSON.stringify(invalid) },
    });
    fireEvent.click(view.getByRole("button", { name: "Create Pipeline" }));
    await view.findByText('Step ID "duplicate" is duplicated.');
    expect(
      fetch.mock.calls.filter(([, init]) => init?.method === "POST"),
    ).toHaveLength(0);
    const apiInvalid = definition([gate("review", "Review")]);
    apiInvalid.retryPolicy = { maxRetries: -1, initialDelay: 1, maxDelay: 1 };
    fireEvent.change(view.getByLabelText("Pipeline definition JSON"), {
      target: { value: JSON.stringify(apiInvalid) },
    });
    fireEvent.click(view.getByRole("button", { name: "Create Pipeline" }));
    await waitFor(() =>
      expect(view.getByRole("alert").textContent).toContain(
        "retryPolicy.maxRetries",
      ),
    );
    expect(listPipelines().total).toBe(0);
  });

  test("runs with parameters entered on the pipeline card and rejects non-object JSON", async () => {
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
    const fetch = connectToRoutes();
    const view = render(<PipelinesPage />);
    fireEvent.click(
      await view.findByRole("button", { name: /Review release/ }),
    );
    fireEvent.change(view.getByLabelText("Run parameters for Review release"), {
      target: { value: "[]" },
    });
    fireEvent.click(view.getByRole("button", { name: "Run" }));
    await view.findByText("Run parameters must be a JSON object.");
    expect(
      fetch.mock.calls.filter(([, init]) => init?.method === "POST"),
    ).toHaveLength(0);
    fireEvent.change(view.getByLabelText("Run parameters for Review release"), {
      target: { value: '{"release":"v9","workspaceId":"release"}' },
    });
    fireEvent.click(view.getByRole("button", { name: "Run" }));
    await waitFor(() =>
      expect(
        fetch.mock.calls.filter(([, init]) => init?.method === "POST"),
      ).toHaveLength(1),
    );
    const request = fetch.mock.calls.find(
      ([, init]) => init?.method === "POST",
    )!;
    expect(JSON.parse(String(request[1]?.body))).toEqual({
      params: { release: "v9", workspaceId: "release" },
    });
    await waitFor(() => expect(getPipeline(saved.id)?.stats.totalRuns).toBe(1));
  });

  test("creates ordered agent, approval, script and wait steps with a real scheduled trigger", async () => {
    connectToRoutes();
    const view = render(<PipelinesPage />);
    await view.findByText("No pipelines yet");
    fireEvent.click(view.getByRole("button", { name: "New Pipeline" }));
    fireEvent.change(view.getByLabelText("New pipeline name"), {
      target: { value: "Daily release checks" },
    });
    fireEvent.change(view.getByLabelText("Working directory"), {
      target: { value: "/projects/release" },
    });
    fireEvent.change(view.getByLabelText("Trigger type"), {
      target: { value: "schedule" },
    });
    fireEvent.change(view.getByLabelText("Cron schedule"), {
      target: { value: "15 10 * * 1-5" },
    });
    fireEvent.change(view.getByLabelText("Schedule timezone"), {
      target: { value: "America/New_York" },
    });
    fireEvent.click(view.getByLabelText("Trigger enabled"));
    fireEvent.change(view.getByLabelText("New step type"), {
      target: { value: "approval" },
    });
    fireEvent.click(view.getByRole("button", { name: "Add step" }));
    fireEvent.change(view.getByLabelText("Approver user IDs"), {
      target: { value: "alice, bob" },
    });
    fireEvent.change(view.getByLabelText("Required approvals"), {
      target: { value: "2" },
    });
    fireEvent.change(view.getByLabelText("New step type"), {
      target: { value: "wait" },
    });
    fireEvent.click(view.getByRole("button", { name: "Add step" }));
    fireEvent.change(view.getByLabelText("Wait duration (ms)"), {
      target: { value: "1500" },
    });
    fireEvent.change(view.getByLabelText("New step type"), {
      target: { value: "script" },
    });
    fireEvent.click(view.getByRole("button", { name: "Add step" }));
    fireEvent.change(view.getByLabelText("Script content or path"), {
      target: { value: "bun run verify" },
    });
    fireEvent.change(view.getByLabelText("Script working directory"), {
      target: { value: "/projects/release" },
    });
    fireEvent.click(view.getByRole("button", { name: "Move Script up" }));
    fireEvent.change(
      within(
        view.getByRole("group", { name: "Step 3: Script" }),
      ).getByLabelText("Depends on (step IDs)"),
      { target: { value: "step-2" } },
    );
    fireEvent.click(view.getByRole("button", { name: "Create Pipeline" }));
    await view.findByRole("button", { name: /Daily release checks/ });
    const saved = listPipelines().pipelines[0]!;
    expect(saved.steps.map((step) => [step.id, step.type])).toEqual([
      ["step-1", "agent_task"],
      ["step-2", "approval"],
      ["step-4", "script"],
      ["step-3", "wait"],
    ]);
    expect(saved.trigger.config).toEqual({
      type: "schedule",
      config: { cron: "15 10 * * 1-5", timezone: "America/New_York" },
    });
    expect(saved.trigger.enabled).toBe(false);
    expect(saved.steps[1]?.config).toEqual({
      type: "approval",
      config: {
        message: "Review the results before continuing.",
        approvers: ["alice", "bob"],
        minApprovals: 2,
        onTimeout: "reject",
      },
    });
    expect(saved.steps[2]?.dependsOn).toEqual(["step-2"]);
    expect(saved.steps[2]?.config).toEqual({
      type: "script",
      config: {
        script: "bun run verify",
        workingDirectory: "/projects/release",
        isPath: false,
      },
    });
    expect(saved.steps[3]?.config).toEqual({
      type: "wait",
      config: { mode: "duration", duration: 1500, timeout: 60_000 },
    });
  });

  test("keeps unsaved edits visible when the server rejects a stale version", async () => {
    const saved = createPipeline(
      definition([gate("review-gate", "Security review")]),
    );
    connectToRoutes();
    const view = render(<PipelinesPage />);
    fireEvent.click(
      await view.findByRole("button", { name: /Review release/ }),
    );
    fireEvent.click(view.getByRole("button", { name: "Edit" }));
    fireEvent.change(view.getByLabelText("Pipeline name"), {
      target: { value: "My unsaved changes" },
    });
    updatePipeline(saved.id, { description: "Saved by another operator" });
    fireEvent.click(view.getByRole("button", { name: "Save Pipeline" }));
    await view.findByRole("alert");
    expect(
      (view.getByLabelText("Pipeline name") as HTMLInputElement).value,
    ).toBe("My unsaved changes");
    expect(getPipeline(saved.id)?.name).toBe("Review release");
    expect(getPipeline(saved.id)?.description).toBe(
      "Saved by another operator",
    );
    expect(getPipeline(saved.id)?.version).toBe(2);
  });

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
