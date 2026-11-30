import { afterEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { SessionCheckpointExport } from "../SessionCheckpointExport";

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
afterEach(() => {
  cleanup();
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
