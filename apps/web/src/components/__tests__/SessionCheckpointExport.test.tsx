import { afterEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  SessionCheckpointExport,
  SessionCheckpointPanel,
} from "../SessionCheckpointExport";

try {
  GlobalRegistrator.register();
} catch {
  /* The DOM may already be registered. */
}

// React's input-event support is detected at import time. Register the DOM
// first so this file cannot disable change events in later Agents tests.
const { act, cleanup, fireEvent, render, waitFor } = await import(
  "@testing-library/react"
);

const originalFetch = globalThis.fetch;
const originalCreate = URL.createObjectURL;
const originalRevoke = URL.revokeObjectURL;
const clients = new Set<QueryClient>();
afterEach(() => {
  cleanup();
  for (const client of clients) client.clear();
  clients.clear();
  globalThis.fetch = originalFetch;
  URL.createObjectURL = originalCreate;
  URL.revokeObjectURL = originalRevoke;
});

const resource = (data: unknown, status = 200) =>
  Response.json({ data }, { status });
function installFetch(
  handler: (path: string, init?: RequestInit) => Promise<Response>,
) {
  globalThis.fetch = Object.assign(
    (url: RequestInfo | URL, options?: RequestInit) =>
      handler(String(url), options),
    originalFetch,
  );
}

describe("session checkpoint export", () => {
  test("queues one job, reports progress, and downloads only the importable archive", async () => {
    const archive = {
      version: 1,
      checkpoint: { id: "cp-1", conversationHistory: ["hello"] },
    };
    const posts: RequestInit[] = [];
    let polls = 0;
    let blob: Blob | undefined;
    URL.createObjectURL = (value) => {
      blob = value as Blob;
      return "blob:checkpoint-download";
    };
    const revoke = mock(() => {});
    URL.revokeObjectURL = revoke;
    installFetch(async (path, init) => {
      if (path === "/api/jobs" && init?.method === "POST") {
        posts.push(init);
        return resource({ id: "job 1" }, 201);
      }
      if (path === "/api/jobs/job%201/output")
        return resource({ jobId: "job 1", output: archive });
      if (path === "/api/jobs/job%201")
        return resource(
          ++polls === 1
            ? {
                status: "running",
                progress: {
                  percentage: 60,
                  message: "Reading saved checkpoint",
                },
              }
            : { status: "completed" },
        );
      throw Error(`Unexpected request ${path}`);
    });
    const view = render(
      <SessionCheckpointExport agentId="session/a" disabled={false} />,
    );
    const start = view.getByRole("button", {
      name: "Export latest checkpoint",
    }) as HTMLButtonElement;
    fireEvent.click(start);
    fireEvent.click(start);
    await view.findByText(/60%.*Reading saved checkpoint/);
    expect(start.disabled).toBe(true);
    const link = (await view.findByRole(
      "link",
      { name: "Download checkpoint archive" },
      { timeout: 5000 },
    )) as HTMLAnchorElement;
    expect(posts).toHaveLength(1);
    expect(JSON.parse(String(posts[0]!.body))).toEqual({
      type: "session_export",
      sessionId: "session/a",
      input: {},
    });
    expect(link.download).toBe("checkpoint-session_a.json");
    expect(JSON.parse(await blob!.text())).toEqual(archive);
    view.unmount();
    expect(revoke).toHaveBeenCalledWith("blob:checkpoint-download");
  });

  test("retries status without resubmitting and surfaces a worker failure", async () => {
    let posts = 0;
    let reads = 0;
    installFetch(async (path) => {
      if (path === "/api/jobs") {
        posts++;
        return resource({ id: "job-2" }, 201);
      }
      if (++reads === 1)
        return Response.json(
          { error: { message: "Gateway busy" } },
          { status: 503 },
        );
      return resource({
        status: "failed",
        error: { message: "No matching saved checkpoint for this session" },
      });
    });
    const view = render(
      <SessionCheckpointExport agentId="a" disabled={false} />,
    );
    fireEvent.click(view.getByRole("button"));
    await view.findByText("Gateway busy");
    fireEvent.click(view.getByRole("button", { name: "Retry export status" }));
    await view.findByText("No matching saved checkpoint for this session");
    expect(posts).toBe(1);
    expect(reads).toBe(2);
    expect(view.queryByRole("link")).toBeNull();
  });

  test("disables mock exports and discards a late response when switching sessions", async () => {
    let requests = 0;
    let statusSignal: AbortSignal | null | undefined;
    let resolveStatus!: (response: Response) => void;
    const delayed = new Promise<Response>((resolve) => {
      resolveStatus = resolve;
    });
    installFetch(async (path, init) => {
      requests++;
      if (path === "/api/jobs") return resource({ id: "old-session-job" }, 201);
      statusSignal = init?.signal;
      return delayed;
    });
    const view = render(<SessionCheckpointExport agentId="old" disabled />);
    fireEvent.click(view.getByRole("button"));
    expect(requests).toBe(0);
    view.rerender(<SessionCheckpointExport agentId="old" disabled={false} />);
    fireEvent.click(view.getByRole("button"));
    await waitFor(() => expect(requests).toBe(2));
    view.rerender(<SessionCheckpointExport agentId="new" disabled={false} />);
    expect(statusSignal?.aborted).toBe(true);
    await act(async () => {
      resolveStatus(resource({ status: "completed" }));
    });
    expect(requests).toBe(2);
    expect(view.queryByRole("link")).toBeNull();
    expect((view.getByRole("button") as HTMLButtonElement).disabled).toBe(
      false,
    );
  });
});

function checkpoint(sessionId = "session/a", id = "cp/one") {
  return {
    id,
    sessionId,
    createdAt: "2026-12-03T12:00:00.000Z",
    description: "Before changing the agent workflow",
    tokenUsage: { totalTokens: 450 },
    conversationHistoryCount: 4,
    hasToolState: true,
    hasContextPack: false,
    verification: {
      valid: true,
      errors: [] as string[],
      warnings: [] as string[],
    },
  };
}

function checkpointList(
  items: ReturnType<typeof checkpoint>[],
  nextCursor?: string,
) {
  return Response.json({
    data: items,
    hasMore: Boolean(nextCursor),
    ...(nextCursor && { nextCursor }),
  });
}

function recoveryPanel(
  agentId = "session/a",
  disabled = false,
  runtimeAvailable = true,
) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  });
  clients.add(client);
  const onInspect = mock((_id: string) => {});
  const element = (id: string, off: boolean, live = runtimeAvailable) => (
    <QueryClientProvider client={client}>
      <SessionCheckpointPanel
        agentId={id}
        disabled={off}
        runtimeAvailable={live}
        onInspectAgent={onInspect}
      />
    </QueryClientProvider>
  );
  const view = render(element(agentId, disabled));
  return {
    ...view,
    onInspect,
    changeSession: (id: string, off = false, live = runtimeAvailable) =>
      view.rerender(element(id, off, live)),
  };
}

describe("session checkpoint recovery", () => {
  test("keeps saved checkpoints inspectable and restores unavailable sessions only into a new runtime", async () => {
    const posted: { path: string; body: unknown }[] = [];
    installFetch(async (path, init) => {
      if (init?.method === "POST") {
        posted.push({ path, body: JSON.parse(String(init.body)) });
        return resource({
          checkpointId: "cp/one",
          sourceSessionId: "session/a",
          sessionId: "new-runtime",
          createdNew: true,
          messageCount: 4,
        });
      }
      return path.includes("/checkpoints?")
        ? checkpointList([checkpoint()])
        : resource(checkpoint());
    });
    const view = recoveryPanel("session/a", false, false);
    const save = view.getByRole("button", {
      name: "Save checkpoint now",
    }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(
      (view.getByLabelText("Checkpoint description") as HTMLInputElement)
        .disabled,
    ).toBe(true);
    fireEvent.click(save);
    expect(posted).toHaveLength(0);
    fireEvent.click(
      await view.findByRole("button", { name: "Inspect cp/one" }),
    );
    await view.findByText(/Integrity: verified/);
    fireEvent.click(view.getByRole("button", { name: "Review restore" }));
    expect(
      (
        view.getByRole("radio", {
          name: "Restore this session in place",
        }) as HTMLInputElement
      ).disabled,
    ).toBe(true);
    expect(
      (
        view.getByRole("radio", {
          name: "Create a new session",
        }) as HTMLInputElement
      ).checked,
    ).toBe(true);
    fireEvent.click(view.getByRole("button", { name: "Confirm restore" }));
    await view.findByText("new-runtime");
    expect(posted).toEqual([
      {
        path: "/api/sessions/session%2Fa/checkpoints/cp%2Fone/restore",
        body: { verify: true, createNew: true },
      },
    ]);
  });

  test("cancels an in-place restore review when the source runtime becomes unavailable", async () => {
    let posts = 0;
    installFetch(async (path, init) => {
      if (init?.method === "POST") posts++;
      return path.includes("/checkpoints?")
        ? checkpointList([checkpoint()])
        : resource(checkpoint());
    });
    const view = recoveryPanel();
    fireEvent.click(
      await view.findByRole("button", { name: "Inspect cp/one" }),
    );
    fireEvent.click(
      await view.findByRole("button", { name: "Review restore" }),
    );
    fireEvent.click(
      view.getByRole("radio", { name: "Restore this session in place" }),
    );
    view.changeSession("session/a", false, false);
    expect(view.queryByRole("button", { name: "Confirm restore" })).toBeNull();
    expect(posts).toBe(0);
    fireEvent.click(view.getByRole("button", { name: "Review restore" }));
    expect(
      (
        view.getByRole("radio", {
          name: "Create a new session",
        }) as HTMLInputElement
      ).checked,
    ).toBe(true);
    expect(
      (
        view.getByRole("radio", {
          name: "Restore this session in place",
        }) as HTMLInputElement
      ).disabled,
    ).toBe(true);
  });

  test("loads older checkpoints and blocks restore when integrity verification fails", async () => {
    const requests: string[] = [];
    installFetch(async (path) => {
      requests.push(path);
      if (path.includes("/checkpoints?")) {
        const cursor = new URL(path, "http://gateway.test").searchParams.get(
          "starting_after",
        );
        return cursor
          ? checkpointList([checkpoint("session/a", "cp-old")])
          : checkpointList([checkpoint()], "cursor+/page");
      }
      return resource({
        ...checkpoint("session/a", "cp-old"),
        verification: {
          valid: false,
          errors: ["Checkpoint digest mismatch"],
          warnings: [],
        },
      });
    });
    const view = recoveryPanel();
    await view.findByRole("button", { name: "Inspect cp/one" });
    fireEvent.click(
      view.getByRole("button", { name: "Load older checkpoints" }),
    );
    fireEvent.click(
      await view.findByRole("button", { name: "Inspect cp-old" }),
    );
    await view.findByText("Checkpoint digest mismatch");
    expect(view.queryByRole("button", { name: "Review restore" })).toBeNull();
    expect(requests).toContain(
      "/api/sessions/session%2Fa/checkpoints?limit=20&starting_after=cursor%2B%2Fpage",
    );
    expect(requests).toContain("/api/sessions/session%2Fa/checkpoints/cp-old");
  });

  test("captures live state without supplying fabricated history and verifies the saved result", async () => {
    const posted: RequestInit[] = [];
    let saved = false;
    installFetch(async (path, init) => {
      if (init?.method === "POST") {
        posted.push(init);
        saved = true;
        return resource(checkpoint("session/a", "cp-manual"), 201);
      }
      if (path.includes("/checkpoints?"))
        return checkpointList(
          saved ? [checkpoint("session/a", "cp-manual")] : [],
        );
      return resource(checkpoint("session/a", "cp-manual"));
    });
    const view = recoveryPanel();
    await view.findByText("No saved checkpoints for this session.");
    fireEvent.change(view.getByLabelText("Checkpoint description"), {
      target: { value: "  Before replacing the parser  " },
    });
    const save = view.getByRole("button", { name: "Save checkpoint now" });
    fireEvent.click(save);
    fireEvent.click(save);
    await view.findByText("Saved checkpoint cp-manual.");
    await view.findByText(/Integrity: verified/);
    expect(posted).toHaveLength(1);
    expect(JSON.parse(String(posted[0]!.body))).toEqual({
      description: "Before replacing the parser",
    });
    expect(new Headers(posted[0]!.headers).get("Idempotency-Key")).toBeTruthy();
    expect(view.onInspect).not.toHaveBeenCalled();
  });

  test("requires review and confirmation, defaults to a new session, and exposes the actual restored agent", async () => {
    const posted: { path: string; init: RequestInit }[] = [];
    installFetch(async (path, init) => {
      if (init?.method === "POST") {
        posted.push({ path, init });
        return resource({
          checkpointId: "cp/one",
          sourceSessionId: "session/a",
          sessionId: "restored-agent",
          createdNew: true,
          messageCount: 4,
        });
      }
      return path.includes("/checkpoints?")
        ? checkpointList([checkpoint()])
        : resource(checkpoint());
    });
    const view = recoveryPanel();
    fireEvent.click(
      await view.findByRole("button", { name: "Inspect cp/one" }),
    );
    fireEvent.click(
      await view.findByRole("button", { name: "Review restore" }),
    );
    expect(posted).toHaveLength(0);
    expect(
      (
        view.getByRole("radio", {
          name: "Create a new session",
        }) as HTMLInputElement
      ).checked,
    ).toBe(true);
    const confirm = view.getByRole("button", { name: "Confirm restore" });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await view.findByText("restored-agent");
    expect(posted).toHaveLength(1);
    expect(posted[0]!.path).toBe(
      "/api/sessions/session%2Fa/checkpoints/cp%2Fone/restore",
    );
    expect(JSON.parse(String(posted[0]!.init.body))).toEqual({
      verify: true,
      createNew: true,
    });
    expect(view.onInspect).not.toHaveBeenCalled();
    fireEvent.click(
      view.getByRole("button", { name: "Inspect restored agent" }),
    );
    expect(view.onInspect).toHaveBeenCalledWith("restored-agent");
  });

  test("preserves recovery evidence after a failed in-place restore and can inspect its safety checkpoint", async () => {
    let posts = 0;
    installFetch(async (path, init) => {
      if (init?.method === "POST") {
        posts++;
        expect(JSON.parse(String(init.body))).toEqual({
          verify: true,
          createNew: false,
        });
        return Response.json(
          {
            error: {
              message: "Driver could not apply the checkpoint",
              details: {
                safetyCheckpointId: "cp-safety",
                newAgentId: "retained-recovery-agent",
              },
            },
          },
          { status: 409 },
        );
      }
      if (path.includes("/checkpoints?")) return checkpointList([checkpoint()]);
      return resource(
        checkpoint(
          "session/a",
          path.endsWith("/cp-safety") ? "cp-safety" : "cp/one",
        ),
      );
    });
    const view = recoveryPanel();
    fireEvent.click(
      await view.findByRole("button", { name: "Inspect cp/one" }),
    );
    fireEvent.click(
      await view.findByRole("button", { name: "Review restore" }),
    );
    fireEvent.click(
      view.getByRole("radio", { name: "Restore this session in place" }),
    );
    fireEvent.click(view.getByRole("button", { name: "Confirm restore" }));
    await view.findByText("Driver could not apply the checkpoint");
    expect(
      view.queryByRole("button", { name: "Inspect restored agent" }),
    ).toBeNull();
    fireEvent.click(
      view.getByRole("button", { name: "Inspect recovery agent" }),
    );
    expect(view.onInspect).toHaveBeenCalledWith("retained-recovery-agent");
    fireEvent.click(
      view.getByRole("button", { name: "Inspect recovery checkpoint" }),
    );
    await view.findByRole("heading", { name: "Checkpoint cp-safety" });
    await view.findByText(/Integrity: verified/);
    expect(posts).toBe(1);
  });

  test("can recover an offline session by ID and makes no demo-mode requests", async () => {
    const requests: string[] = [];
    installFetch(async (path) => {
      requests.push(path);
      return checkpointList([checkpoint("offline/source", "saved-offline")]);
    });
    const view = recoveryPanel("", true);
    expect(requests).toHaveLength(0);
    expect(
      (
        view.getByRole("button", {
          name: "Load saved checkpoints",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    view.changeSession("");
    expect(requests).toHaveLength(0);
    fireEvent.change(view.getByLabelText("Saved session ID"), {
      target: { value: "offline/source" },
    });
    fireEvent.click(
      view.getByRole("button", { name: "Load saved checkpoints" }),
    );
    await view.findByRole("button", { name: "Inspect saved-offline" });
    expect(requests).toEqual([
      "/api/sessions/offline%2Fsource/checkpoints?limit=20",
    ]);
  });

  test("uses a fresh request key after an explicit cached rejection", async () => {
    const keys: string[] = [];
    installFetch(async (path, init) => {
      if (init?.method === "POST") {
        keys.push(new Headers(init.headers).get("Idempotency-Key")!);
        if (keys.length === 1)
          return Response.json(
            { error: { message: "Agent must be idle" } },
            { status: 409 },
          );
        return resource({
          checkpointId: "cp/one",
          sourceSessionId: "session/a",
          sessionId: "session/a",
          createdNew: false,
          safetyCheckpointId: "cp-before-restore",
          messageCount: 4,
        });
      }
      return path.includes("/checkpoints?")
        ? checkpointList([checkpoint()])
        : resource(checkpoint());
    });
    const view = recoveryPanel();
    fireEvent.click(
      await view.findByRole("button", { name: "Inspect cp/one" }),
    );
    fireEvent.click(
      await view.findByRole("button", { name: "Review restore" }),
    );
    fireEvent.click(
      view.getByRole("radio", { name: "Restore this session in place" }),
    );
    fireEvent.click(view.getByRole("button", { name: "Confirm restore" }));
    await view.findByText("Agent must be idle");
    await waitFor(() =>
      expect(
        (
          view.getByRole("button", {
            name: "Confirm restore",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );
    fireEvent.click(view.getByRole("button", { name: "Confirm restore" }));
    await view.findByRole("button", { name: "Inspect restored agent" });
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
    await view.findByText("cp-before-restore");
  });

  test("keeps an unresolved restore key when returning to the source session", async () => {
    const keys: string[] = [];
    let finishRestore!: (response: Response) => void;
    const delayed = new Promise<Response>((resolve) => {
      finishRestore = resolve;
    });
    const receipt = {
      checkpointId: "cp/one",
      sourceSessionId: "session/a",
      sessionId: "one-recovery-agent",
      createdNew: true,
      messageCount: 4,
    };
    installFetch(async (path, init) => {
      if (init?.method === "POST") {
        keys.push(new Headers(init.headers).get("Idempotency-Key")!);
        return keys.length === 1 ? delayed : resource(receipt);
      }
      const source = path.includes("/other/") ? "other" : "session/a";
      return path.includes("/checkpoints?")
        ? checkpointList([checkpoint(source)])
        : resource(checkpoint(source));
    });
    const view = recoveryPanel();
    fireEvent.click(
      await view.findByRole("button", { name: "Inspect cp/one" }),
    );
    fireEvent.click(
      await view.findByRole("button", { name: "Review restore" }),
    );
    fireEvent.click(view.getByRole("button", { name: "Confirm restore" }));
    await waitFor(() => expect(keys).toHaveLength(1));
    view.changeSession("other");
    await view.findByRole("button", { name: "Inspect cp/one" });
    await act(async () => {
      finishRestore(resource(receipt));
    });
    view.changeSession("session/a");
    fireEvent.click(
      await view.findByRole("button", { name: "Inspect cp/one" }),
    );
    fireEvent.click(
      await view.findByRole("button", { name: "Review restore" }),
    );
    fireEvent.click(view.getByRole("button", { name: "Confirm restore" }));
    await view.findByText("one-recovery-agent");
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  test("aborts a restore on session switch and never applies its late receipt to the new selection", async () => {
    let restoreSignal: AbortSignal | null | undefined;
    let finishRestore!: (response: Response) => void;
    const delayed = new Promise<Response>((resolve) => {
      finishRestore = resolve;
    });
    installFetch(async (path, init) => {
      if (init?.method === "POST") {
        restoreSignal = init.signal;
        return delayed;
      }
      const source = path.includes("/other/") ? "other" : "session/a";
      return path.includes("/checkpoints?")
        ? checkpointList([checkpoint(source)])
        : resource(checkpoint(source));
    });
    const view = recoveryPanel();
    fireEvent.click(
      await view.findByRole("button", { name: "Inspect cp/one" }),
    );
    fireEvent.click(
      await view.findByRole("button", { name: "Review restore" }),
    );
    fireEvent.click(view.getByRole("button", { name: "Confirm restore" }));
    await waitFor(() => expect(restoreSignal).toBeDefined());
    view.changeSession("other");
    expect(restoreSignal?.aborted).toBe(true);
    await view.findByRole("button", { name: "Inspect cp/one" });
    await act(async () => {
      finishRestore(
        resource({
          checkpointId: "cp/one",
          sourceSessionId: "session/a",
          sessionId: "late-recovery",
          createdNew: true,
          messageCount: 4,
        }),
      );
    });
    expect(view.queryByText("late-recovery")).toBeNull();
    expect(view.queryByRole("button", { name: "Confirm restore" })).toBeNull();
    expect(view.onInspect).not.toHaveBeenCalled();
    expect(
      (view.getByLabelText("Saved session ID") as HTMLInputElement).value,
    ).toBe("other");
  });
});
