import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { FleetSyncPanel } from "../../components/fleet/FleetSyncPanel";
import type {
  FleetRepo,
  FleetSyncOperation,
  FleetSyncRecoveryInspection,
  FleetSyncSession,
  SweepRecoveryInspection,
  SweepSession,
} from "../../hooks/useFleet";
import { useUiStore } from "../../stores/ui";
import { FleetPage } from "../Fleet";

try {
  GlobalRegistrator.register();
} catch {
  /* Shared web test DOM. */
}
const { act, cleanup, fireEvent, render, within } = await import(
  "@testing-library/react"
);
const originalFetch = globalThis.fetch;
const clients = new Set<QueryClient>();
const timestamp = "2026-12-02T10:00:00.000Z";
const repos: FleetRepo[] = ["alpha", "beta"].map((name) => ({
  id: name,
  owner: "team",
  name,
  fullName: `team/${name}`,
  url: `https://github.com/team/${name}`,
  isCloned: false,
  status: "unknown",
  hasUncommittedChanges: false,
  hasUnpushedCommits: false,
  aheadBy: 0,
  behindBy: 0,
  isPrivate: false,
  isArchived: false,
  addedAt: timestamp,
  updatedAt: timestamp,
}));

function session(
  sessionId: string,
  patch: Partial<FleetSyncSession> = {},
): FleetSyncSession {
  return {
    sessionId,
    status: "running",
    total: 2,
    pending: 1,
    running: 1,
    completed: 0,
    failed: 0,
    cancelled: 0,
    preview: false,
    localOwner: true,
    triggeredBy: "operator",
    createdAt: timestamp,
    completedAt: null,
    ...patch,
  };
}

function sweepSession(
  id: string,
  patch: Partial<SweepSession> = {},
): SweepSession {
  return {
    id,
    repoCount: 1,
    parallelism: 1,
    currentPhase: 3,
    status: "running",
    localOwner: false,
    cancellationAvailable: false,
    reposAnalyzed: 1,
    reposPlanned: 1,
    reposExecuted: 0,
    reposFailed: 0,
    reposSkipped: 0,
    slbApprovalRequired: false,
    triggeredBy: "operator",
    createdAt: timestamp,
    updatedAt: timestamp,
    ...patch,
  };
}

function operation(
  sessionId: string,
  index: number,
  patch: Partial<FleetSyncOperation> = {},
): FleetSyncOperation {
  return {
    id: `${sessionId}-op-${index}`,
    repoId: `repo-${index}`,
    repoFullName: `team/${sessionId}-repo-${index}`,
    operation: "pull",
    status: "running",
    startedAt: timestamp,
    completedAt: null,
    durationMs: null,
    fromCommit: null,
    toCommit: null,
    error: null,
    errorCode: null,
    correlationId: sessionId,
    createdAt: timestamp,
    ...patch,
  };
}

interface Fixture {
  sessions: FleetSyncSession[];
  operations: Map<string, FleetSyncOperation[]>;
}

function resource(data: unknown, status = 200) {
  return Response.json({ data }, { status });
}

function list<T>(items: T[], offset: number, limit: number) {
  return Response.json({
    object: "list",
    data: items.slice(offset, offset + limit),
    total: items.length,
    hasMore: offset + limit < items.length,
  });
}

function failure(message: string, status = 409) {
  return Response.json({ error: { message } }, { status });
}

function deferredResponse() {
  let resolve: (response: Response) => void = () => {};
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function connect(
  state: Fixture,
  override?: (
    url: URL,
    options?: RequestInit,
  ) => Response | undefined | Promise<Response | undefined>,
) {
  const requests: Array<{ url: URL; method: string; body: unknown }> = [];
  globalThis.fetch = mock(
    async (input: string | URL | Request, options?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      requests.push({
        url,
        method: options?.method ?? "GET",
        body:
          typeof options?.body === "string"
            ? JSON.parse(options.body)
            : undefined,
      });
      const custom = await override?.(url, options);
      if (custom) return custom;
      if (url.pathname === "/api/ru/sync/stats")
        return resource({
          total: 31,
          success: 27,
          failed: 2,
          avgDurationMs: 100,
        });
      if (url.pathname === "/api/ru/sync/sessions") {
        const selected = url.searchParams.get("sessionId");
        return list(
          selected
            ? state.sessions.filter((entry) => entry.sessionId === selected)
            : state.sessions,
          Number(url.searchParams.get("offset") ?? 0),
          Number(url.searchParams.get("limit") ?? 20),
        );
      }
      if (url.pathname === "/api/ru/sync/history")
        return list(
          state.operations.get(url.searchParams.get("sessionId") ?? "") ?? [],
          Number(url.searchParams.get("offset") ?? 0),
          Number(url.searchParams.get("limit") ?? 20),
        );
      if (url.pathname === "/api/ru/fleet/stats")
        return resource({
          total: 2,
          cloned: 0,
          healthy: 1,
          dirty: 0,
          behind: 1,
          ahead: 0,
          diverged: 0,
          unknown: 0,
        });
      if (url.pathname === "/api/ru/fleet/groups") return resource(["core"]);
      if (url.pathname === "/api/ru/fleet/needs-sync") return resource(repos);
      if (url.pathname === "/api/ru/fleet" && !options?.method)
        return resource(repos);
      if (url.pathname === "/api/ru/sweeps") return resource([]);
      if (
        url.pathname.startsWith("/api/ru/sweeps/") &&
        url.pathname.endsWith("/recovery")
      )
        return resource({
          sessionId: url.pathname.split("/")[4],
          expectedRevision: "a".repeat(64),
          state: "blocked",
          reason: "Recovery requires the recorded checkout locations.",
          repositoryPaths: [],
        });
      throw new Error(`Unexpected request: ${options?.method ?? "GET"} ${url}`);
    },
  ) as unknown as typeof fetch;
  return requests;
}

function renderPanel(props: { usingMockData?: boolean; page?: boolean } = {}) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  });
  clients.add(client);
  const settled = mock(() => {});
  const view = render(
    <QueryClientProvider client={client}>
      {props.page ? (
        <FleetPage />
      ) : (
        <FleetSyncPanel
          repos={repos}
          totalRepos={2}
          loading={false}
          usingMockData={props.usingMockData ?? false}
          onSettled={settled}
        />
      )}
    </QueryClientProvider>,
  );
  return { ...view, settled };
}

beforeEach(() => {
  useUiStore.getState().setMockMode(false);
});
afterEach(() => {
  cleanup();
  for (const client of clients) client.clear();
  clients.clear();
  useUiStore.getState().setMockMode(false);
  globalThis.fetch = originalFetch;
});

describe("Fleet sync operator workflow", () => {
  for (const status of ["running", "interrupted"] as const) {
    test(`does not offer cancellation of an unowned ${status} sweep`, async () => {
      const requests = connect(
        { sessions: [], operations: new Map() },
        (url) =>
          url.pathname === "/api/ru/sweeps"
            ? resource([
                {
                  id: "unowned-sweep",
                  repoCount: 1,
                  parallelism: 1,
                  currentPhase: 3,
                  status,
                  localOwner: false,
                  cancellationAvailable: false,
                  interruptionReason:
                    status === "interrupted"
                      ? "RU cleanup is unconfirmed. Inspect external processes."
                      : undefined,
                  reposAnalyzed: 1,
                  reposPlanned: 1,
                  reposExecuted: 0,
                  reposFailed: 0,
                  reposSkipped: 0,
                  slbApprovalRequired: false,
                  triggeredBy: "operator",
                  createdAt: timestamp,
                  updatedAt: timestamp,
                },
              ])
            : undefined,
      );
      const view = renderPanel({ page: true });
      await view.findByText("team/alpha");
      fireEvent.click(view.getByRole("button", { name: /Sweeps/ }));
      await view.findByText("Active Sweep: unowned-sweep");
      const cancel = view.getByRole("button", { name: "Cancel" });
      expect((cancel as HTMLButtonElement).disabled).toBe(true);
      expect(
        (view.getByRole("button", { name: "Start Sweep" }) as HTMLButtonElement)
          .disabled,
      ).toBe(true);
      expect(
        view.getByText(
          status === "interrupted"
            ? /RU cleanup is unconfirmed/
            : /This gateway does not own the running sweep/,
        ),
      ).toBeTruthy();
      fireEvent.click(cancel);
      expect(requests.filter((request) => request.method === "POST")).toEqual(
        [],
      );
    });
  }

  test("shows an unconfirmed sweep stop and refreshes its interrupted state", async () => {
    let stopped = false;
    const requests = connect(
      { sessions: [], operations: new Map() },
      (url, options) => {
        if (url.pathname === "/api/ru/sweeps/owned-sweep/cancel") {
          expect(options?.method).toBe("POST");
          stopped = true;
          return failure(
            "Inspect RU and tmux processes before starting more work",
          );
        }
        if (url.pathname === "/api/ru/sweeps")
          return resource([
            {
              id: "owned-sweep",
              repoCount: 1,
              parallelism: 1,
              currentPhase: 3,
              status: stopped ? "interrupted" : "running",
              localOwner: !stopped,
              cancellationAvailable: !stopped,
              interruptionReason: stopped ? "Cleanup needs review" : undefined,
              reposAnalyzed: 1,
              reposPlanned: 1,
              reposExecuted: 0,
              reposFailed: 0,
              reposSkipped: 0,
              slbApprovalRequired: false,
              triggeredBy: "operator",
              createdAt: timestamp,
              updatedAt: timestamp,
            },
          ]);
        return undefined;
      },
    );
    const view = renderPanel({ page: true });
    await view.findByText("team/alpha");
    fireEvent.click(view.getByRole("button", { name: /Sweeps/ }));
    await view.findByText("Active Sweep: owned-sweep");
    fireEvent.click(view.getByRole("button", { name: "Cancel" }));
    await view.findByRole("alert");
    await view.findByText("Cleanup needs review");
    expect(view.getByRole("alert").textContent).toContain(
      "Inspect RU and tmux processes",
    );
    expect(
      (view.getByRole("button", { name: "Cancel" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      requests.filter((request) => request.method === "POST"),
    ).toHaveLength(1);
  });

  test("records an interrupted sweep review only after explicit stop and effect confirmation", async () => {
    let reviewed = false;
    const requests = connect(
      { sessions: [], operations: new Map() },
      (url, options) => {
        if (url.pathname === "/api/ru/sweeps")
          return resource([
            {
              id: "review-sweep",
              repoCount: 1,
              parallelism: 1,
              currentPhase: 3,
              status: reviewed ? "failed" : "interrupted",
              localOwner: false,
              cancellationAvailable: false,
              interruptionReason: reviewed
                ? undefined
                : "Interrupted RU execution",
              reposAnalyzed: 1,
              reposPlanned: 1,
              reposExecuted: 0,
              reposFailed: 0,
              reposSkipped: 0,
              slbApprovalRequired: false,
              triggeredBy: "operator",
              createdAt: timestamp,
              updatedAt: timestamp,
            },
          ]);
        if (url.pathname === "/api/ru/sweeps/review-sweep/recovery")
          return resource({
            sessionId: "review-sweep",
            expectedRevision: "a".repeat(64),
            state: reviewed ? "resolved" : "review_required",
            reason:
              "Inspect external RU and tmux work before recording this review.",
            repositoryPaths: ["/repos/original-sweep-checkout"],
          });
        if (url.pathname === "/api/ru/sweeps/review-sweep/reconcile") {
          expect(options?.method).toBe("POST");
          reviewed = true;
          return resource({ sessionId: "review-sweep", state: "resolved" });
        }
        return undefined;
      },
    );
    const view = renderPanel({ page: true });
    await view.findByText("team/alpha");
    fireEvent.click(view.getByRole("button", { name: /Sweeps/ }));
    const review = await view.findByRole("region", {
      name: "Interrupted sweep review",
    });
    await within(review).findByText("/repos/original-sweep-checkout");
    fireEvent.change(within(review).getByLabelText("Sweep review notes"), {
      target: {
        value:
          "Confirmed all sweep tmux agents exited and inspected the working tree.",
      },
    });
    const record = within(review).getByRole("button", {
      name: "Record sweep review",
    });
    expect((record as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(
      within(review).getByLabelText(/I confirmed that this sweep/),
    );
    fireEvent.click(record);
    await view.findByText(
      /Sweep review recorded. Repository reservations were released/,
    );
    expect(
      requests.filter((request) => request.method === "POST"),
    ).toHaveLength(1);
    expect(requests.find((request) => request.method === "POST")?.body).toEqual(
      {
        expectedRevision: "a".repeat(64),
        notes:
          "Confirmed all sweep tmux agents exited and inspected the working tree.",
        acknowledgeStopped: true,
      },
    );
  });

  test("recovers an abandoned sweep without releasing checkouts until its live work stops and is reviewed", async () => {
    let recovered = false;
    let reviewed = false;
    let processesRunning = true;
    const evidence = (): SweepRecoveryInspection => ({
      sessionId: "abandoned-sweep",
      expectedRevision: (recovered
        ? processesRunning
          ? "b"
          : "c"
        : "a"
      ).repeat(64),
      state: reviewed
        ? "resolved"
        : !recovered
          ? "recoverable"
          : processesRunning
            ? "blocked"
            : "review_required",
      reason: !recovered
        ? "The recorded gateway owner is absent."
        : processesRunning
          ? "Recorded RU processes are still alive."
          : "Recorded process groups are absent. Review the repository effects.",
      repositoryPaths: ["/repos/abandoned-checkout"],
      execution: {
        owner: "absent",
        processes: processesRunning ? "alive" : "absent",
        dispatchPending: false,
        recordedProcessCount: 1,
      },
    });
    const requests = connect({ sessions: [], operations: new Map() }, (url) => {
      if (url.pathname === "/api/ru/sweeps")
        return resource([
          sweepSession("abandoned-sweep", {
            status: reviewed ? "failed" : recovered ? "interrupted" : "running",
          }),
        ]);
      if (url.pathname === "/api/ru/sweeps/abandoned-sweep/recovery")
        return resource(evidence());
      if (url.pathname === "/api/ru/sweeps/abandoned-sweep/recover") {
        recovered = true;
        return resource(evidence());
      }
      if (url.pathname === "/api/ru/sweeps/abandoned-sweep/reconcile") {
        reviewed = true;
        return resource(evidence());
      }
      return undefined;
    });
    const view = renderPanel({ page: true });
    await view.findByText("team/alpha");
    fireEvent.click(view.getByRole("button", { name: /Sweeps/ }));
    const review = await view.findByRole("region", {
      name: "Interrupted sweep review",
    });
    const recover = await within(review).findByRole("button", {
      name: "Recover interrupted sweep",
    });
    expect(requests.filter((request) => request.method === "POST")).toEqual([]);
    fireEvent.click(recover);
    await view.findByText(
      /Sweep marked interrupted. Repository reservations remain held/,
    );
    await within(review).findByText("Recorded RU processes are still alive.");
    expect(
      (view.getByRole("button", { name: "Start Sweep" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (view.getByRole("button", { name: "Cancel" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    const record = within(review).getByRole("button", {
      name: "Record sweep review",
    });
    expect((record as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(record);
    expect(
      requests.filter((request) => request.method === "POST"),
    ).toHaveLength(1);

    processesRunning = false;
    fireEvent.click(
      within(review).getByRole("button", {
        name: "Refresh sweep recovery evidence",
      }),
    );
    await within(review).findByText(
      "Recorded process groups are absent. Review the repository effects.",
    );
    fireEvent.change(within(review).getByLabelText("Sweep review notes"), {
      target: {
        value: "Verified RU and tmux exited and inspected every checkout.",
      },
    });
    expect((record as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(
      within(review).getByLabelText(/I confirmed that this sweep/),
    );
    fireEvent.click(record);
    await view.findByText(
      /Sweep review recorded. Repository reservations were released/,
    );
    expect(
      requests
        .filter((request) => request.method === "POST")
        .map((request) => ({ path: request.url.pathname, body: request.body })),
    ).toEqual([
      {
        path: "/api/ru/sweeps/abandoned-sweep/recover",
        body: { expectedRevision: "a".repeat(64) },
      },
      {
        path: "/api/ru/sweeps/abandoned-sweep/reconcile",
        body: {
          expectedRevision: "c".repeat(64),
          notes: "Verified RU and tmux exited and inspected every checkout.",
          acknowledgeStopped: true,
        },
      },
    ]);
  });

  for (const owner of ["alive", "unknown"] as const) {
    test(`does not recover a sweep with an ${owner} owner`, async () => {
      const requests = connect(
        { sessions: [], operations: new Map() },
        (url) => {
          if (url.pathname === "/api/ru/sweeps")
            return resource([sweepSession("blocked-sweep")]);
          if (url.pathname === "/api/ru/sweeps/blocked-sweep/recovery")
            return resource({
              sessionId: "blocked-sweep",
              expectedRevision: "a".repeat(64),
              state: "blocked",
              reason: "The original gateway owner has not been proven absent.",
              repositoryPaths: ["/repos/blocked-checkout"],
              execution: {
                owner,
                processes: "unknown",
                dispatchPending: true,
                recordedProcessCount: 0,
              },
            });
          return undefined;
        },
      );
      const view = renderPanel({ page: true });
      await view.findByText("team/alpha");
      fireEvent.click(view.getByRole("button", { name: /Sweeps/ }));
      const review = await view.findByRole("region", {
        name: "Interrupted sweep review",
      });
      await within(review).findByText(
        "The original gateway owner has not been proven absent.",
      );
      expect(
        within(review).queryByRole("button", {
          name: "Recover interrupted sweep",
        }),
      ).toBeNull();
      expect(
        (
          within(review).getByRole("button", {
            name: "Record sweep review",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(true);
      expect(requests.filter((request) => request.method === "POST")).toEqual(
        [],
      );
    });
  }

  test("refreshes stale sweep recovery evidence without retrying the mutation", async () => {
    let attempted = false;
    const requests = connect({ sessions: [], operations: new Map() }, (url) => {
      if (url.pathname === "/api/ru/sweeps")
        return resource([sweepSession("stale-sweep")]);
      if (url.pathname === "/api/ru/sweeps/stale-sweep/recovery")
        return resource({
          sessionId: "stale-sweep",
          expectedRevision: (attempted ? "b" : "a").repeat(64),
          state: attempted ? "blocked" : "recoverable",
          reason: attempted
            ? "A current gateway owner prevents recovery."
            : "The original gateway owner is absent.",
          repositoryPaths: ["/repos/stale-checkout"],
        });
      if (url.pathname === "/api/ru/sweeps/stale-sweep/recover") {
        attempted = true;
        return failure("Sweep recovery evidence changed; inspect it again.");
      }
      return undefined;
    });
    const view = renderPanel({ page: true });
    await view.findByText("team/alpha");
    fireEvent.click(view.getByRole("button", { name: /Sweeps/ }));
    const review = await view.findByRole("region", {
      name: "Interrupted sweep review",
    });
    fireEvent.click(
      await within(review).findByRole("button", {
        name: "Recover interrupted sweep",
      }),
    );
    await within(review).findByText(
      /Sweep recovery was not recorded: Sweep recovery evidence changed/,
    );
    await within(review).findByText(
      "A current gateway owner prevents recovery.",
    );
    expect(
      within(review).queryByRole("button", {
        name: "Recover interrupted sweep",
      }),
    ).toBeNull();
    expect(
      (
        within(review).getByRole("button", {
          name: "Record sweep review",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(
      requests.filter((request) => request.method === "POST"),
    ).toHaveLength(1);
  });

  test("previews selected repositories and tracks the accepted session through completion", async () => {
    const state: Fixture = { sessions: [], operations: new Map() };
    const requests = connect(state, (url, options) => {
      if (url.pathname === "/api/ru/sync" && options?.method === "POST") {
        state.sessions = [
          session("preview-accepted", { preview: true, total: 1, pending: 0 }),
        ];
        state.operations.set("preview-accepted", [
          operation("preview-accepted", 1, {
            operation: "preview",
            repoFullName: "team/alpha",
          }),
        ]);
        return resource(
          {
            sessionId: "preview-accepted",
            targets: [
              {
                repoId: "alpha",
                fullName: "team/alpha",
                path: "/native/projects/team/alpha",
              },
            ],
          },
          201,
        );
      }
      return undefined;
    });
    const view = renderPanel();
    fireEvent.change(view.getByLabelText("Sync scope"), {
      target: { value: "selected" },
    });
    expect(
      (
        view.getByRole("button", {
          name: "Preview selection",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    fireEvent.click(view.getByLabelText("Select team/alpha"));
    fireEvent.click(view.getByRole("button", { name: "Preview selection" }));
    const detail = await view.findByRole("region", { name: "Selected sync" });
    await within(detail).findByText("/native/projects/team/alpha");
    expect(requests.find((request) => request.method === "POST")?.body).toEqual(
      {
        dryRun: true,
        parallelism: 2,
        timeoutSeconds: 300,
        filter: { repos: ["alpha"] },
      },
    );
    expect(
      within(detail).getByRole("button", { name: "Cancel session" }),
    ).toBeTruthy();
    expect(within(detail).getByRole("progressbar").getAttribute("value")).toBe(
      "0",
    );

    state.sessions = [
      session("preview-accepted", {
        preview: true,
        status: "success",
        total: 1,
        pending: 0,
        running: 0,
        completed: 1,
        completedAt: timestamp,
      }),
    ];
    state.operations.set("preview-accepted", [
      operation("preview-accepted", 1, {
        operation: "preview",
        repoFullName: "team/alpha",
        status: "success",
        completedAt: timestamp,
        durationMs: 42,
      }),
    ]);
    fireEvent.click(view.getByRole("button", { name: "Refresh sync status" }));
    await within(detail).findByText("Preview complete");
    await within(detail).findByText("Dry run completed");
    expect(
      within(detail).queryByRole("button", { name: "Cancel session" }),
    ).toBeNull();
    expect(within(detail).getByRole("progressbar").getAttribute("value")).toBe(
      "1",
    );
    expect(view.settled.mock.calls.length).toBeGreaterThan(0);
  });

  test("shows admission rejection without inventing an accepted session or retrying the mutation", async () => {
    const state: Fixture = { sessions: [], operations: new Map() };
    const requests = connect(state, (url, options) =>
      url.pathname === "/api/ru/sync" && options?.method === "POST"
        ? failure("team/alpha has unfinished sync existing-owner")
        : undefined,
    );
    const view = renderPanel();
    fireEvent.click(view.getByRole("button", { name: "Sync entire fleet" }));
    await view.findByText(/team\/alpha has unfinished sync existing-owner/);
    expect(view.queryByRole("region", { name: "Selected sync" })).toBeNull();
    expect(
      requests.filter((request) => request.method === "POST"),
    ).toHaveLength(1);
  });

  test("keeps unresolved cancellation truthful, then reflects a confirmed terminal outcome", async () => {
    const state: Fixture = {
      sessions: [session("owned-session")],
      operations: new Map([["owned-session", [operation("owned-session", 1)]]]),
    };
    let canCancel = false;
    connect(state, (url) => {
      if (url.pathname === "/api/ru/sync/owned-session/cancel") {
        if (!canCancel) {
          state.sessions[0] = session("owned-session", { localOwner: false });
          return failure(
            "Sync owned-session has no local process owner; its outcome must be reconciled",
          );
        }
        state.sessions[0] = session("owned-session", {
          status: "cancelled",
          pending: 0,
          running: 0,
          cancelled: 2,
          completedAt: timestamp,
        });
        state.operations.set("owned-session", [
          operation("owned-session", 1, {
            status: "cancelled",
            completedAt: timestamp,
            durationMs: 100,
            error: "Fleet sync cancelled",
            errorCode: "SYNC_CANCELLED",
          }),
        ]);
        return resource({ sessionId: "owned-session", cancelled: true });
      }
      return undefined;
    });
    const view = renderPanel();
    const detail = await view.findByRole("region", { name: "Selected sync" });
    fireEvent.click(
      await within(detail).findByRole("button", { name: "Cancel session" }),
    );
    await within(detail).findByText(
      /Cancellation failed: Sync owned-session has no local process owner/,
    );
    await within(detail).findByText(
      /This session has no process owner on this gateway/,
    );
    expect(within(detail).getByText(/1 running · 1 queued/)).toBeTruthy();
    expect(within(detail).queryByText("cancelled")).toBeNull();
    expect(
      (
        within(detail).getByRole("button", {
          name: "Cancel session",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    state.sessions[0] = session("owned-session", { localOwner: true });
    fireEvent.click(view.getByRole("button", { name: "Refresh sync status" }));
    await act(async () => {
      await new Promise<void>((done) => setTimeout(done, 0));
    });
    canCancel = true;
    fireEvent.click(
      within(detail).getByRole("button", { name: "Cancel session" }),
    );
    await within(detail).findByText(/2 cancelled · 0 running/);
    expect(
      within(detail).queryByRole("button", { name: "Cancel session" }),
    ).toBeNull();
  });

  test("requires an explicit stop confirmation before recording a legacy sync outcome", async () => {
    const state: Fixture = {
      sessions: [
        session("orphaned", { localOwner: false, pending: 0, total: 1 }),
      ],
      operations: new Map([["orphaned", [operation("orphaned", 1)]]]),
    };
    let evidence: FleetSyncRecoveryInspection = {
      operationId: "orphaned-op-1",
      sessionId: "orphaned",
      repoId: "repo-1",
      repoFullName: "team/orphaned-repo-1",
      operation: "pull",
      status: "running",
      checkoutPath: null,
      expectedRevision: "a".repeat(64),
      state: "review_required",
      reason: "This older operation has no process receipt.",
      verification: "operator_review_required",
    };
    const requests = connect(state, (url, options) => {
      if (url.pathname.endsWith("/recovery")) return resource(evidence);
      if (url.pathname.endsWith("/reconcile")) {
        const body = JSON.parse(String(options?.body));
        evidence = {
          ...evidence,
          expectedRevision: "b".repeat(64),
          state: "resolved",
          status: "failed",
          reason: "An administrator recorded the reviewed outcome.",
          resolution: {
            outcome: "failed",
            reviewedBy: "operator",
            reviewedAt: timestamp,
            notes: body.notes,
            verification: "operator_reviewed",
          },
        };
        state.sessions[0] = session("orphaned", {
          localOwner: false,
          pending: 0,
          running: 0,
          failed: 1,
          total: 1,
          status: "failed",
          completedAt: timestamp,
        });
        state.operations.set("orphaned", [
          operation("orphaned", 1, {
            status: "failed",
            completedAt: timestamp,
          }),
        ]);
        return resource(evidence);
      }
      return undefined;
    });
    const view = renderPanel();
    fireEvent.click(
      await view.findByRole("button", {
        name: "Review team/orphaned-repo-1 recovery",
      }),
    );
    const review = await view.findByRole("region", {
      name: "Sync recovery review",
    });
    await within(review).findByText(
      /This older operation has no process receipt/,
    );
    expect(
      within(review).getByText(/Unavailable for this older operation/),
    ).toBeTruthy();
    fireEvent.change(within(review).getByLabelText("Recovery outcome"), {
      target: { value: "failed" },
    });
    fireEvent.change(within(review).getByLabelText("Recovery review notes"), {
      target: {
        value:
          "RU and Git stopped; inspected the original checkout and retained local changes.",
      },
    });
    fireEvent.click(within(review).getByLabelText(/I reviewed this operation/));
    const record = within(review).getByRole("button", {
      name: "Record reviewed outcome",
    });
    expect((record as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(
      within(review).getByLabelText(/I verified on the originating host/),
    );
    fireEvent.click(record);
    await within(review).findByText(
      /An operator confirmed that untracked work had stopped/,
    );
    const writes = requests.filter((request) => request.method === "POST");
    expect(writes).toHaveLength(1);
    expect(writes[0]?.url.pathname).toBe(
      "/api/ru/sync/operations/orphaned-op-1/reconcile",
    );
    expect(writes[0]?.body).toEqual({
      expectedRevision: "a".repeat(64),
      outcome: "failed",
      notes:
        "RU and Git stopped; inspected the original checkout and retained local changes.",
      acknowledgeUnverifiedStop: true,
    });
    await view.findByText(/0 successful · 1 failed/);
  });

  test("blocks recovery while an owner is live and requires a fresh review after a conflict", async () => {
    const state: Fixture = {
      sessions: [session("uncertain", { localOwner: false })],
      operations: new Map([["uncertain", [operation("uncertain", 1)]]]),
    };
    let live = true;
    let revision = "a".repeat(64);
    const requests = connect(state, (url) => {
      if (url.pathname.endsWith("/recovery"))
        return resource({
          operationId: "uncertain-op-1",
          sessionId: "uncertain",
          repoId: "repo-1",
          repoFullName: "team/uncertain-repo-1",
          operation: "pull",
          status: "running",
          checkoutPath: "/repos/original-checkout",
          expectedRevision: revision,
          state: live ? "blocked" : "eligible",
          reason: live
            ? "A recorded process is still alive."
            : "Recorded process groups are absent.",
          verification: "processes_absent",
        });
      if (url.pathname.endsWith("/reconcile")) {
        revision = "b".repeat(64);
        return failure("Recovery evidence changed; inspect it again");
      }
      return undefined;
    });
    const view = renderPanel();
    fireEvent.click(
      await view.findByRole("button", {
        name: "Review team/uncertain-repo-1 recovery",
      }),
    );
    const review = await view.findByRole("region", {
      name: "Sync recovery review",
    });
    await within(review).findByText("A recorded process is still alive.");
    expect(
      (
        within(review).getByRole("button", {
          name: "Record reviewed outcome",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(
      requests.filter((request) => request.method === "POST"),
    ).toHaveLength(0);
    live = false;
    fireEvent.click(
      within(review).getByRole("button", { name: "Refresh recovery evidence" }),
    );
    await within(review).findByText("Recorded process groups are absent.");
    fireEvent.change(within(review).getByLabelText("Recovery outcome"), {
      target: { value: "success" },
    });
    fireEvent.change(within(review).getByLabelText("Recovery review notes"), {
      target: {
        value: "Verified checkout matches the intended upstream commit.",
      },
    });
    fireEvent.click(within(review).getByLabelText(/I reviewed this operation/));
    fireEvent.click(
      within(review).getByRole("button", { name: "Record reviewed outcome" }),
    );
    await within(review).findByText(
      /Recovery was not recorded: Recovery evidence changed/,
    );
    await act(async () => {
      await new Promise<void>((done) => setTimeout(done, 0));
    });
    expect(
      (
        within(review).getByLabelText(
          /I reviewed this operation/,
        ) as HTMLInputElement
      ).checked,
    ).toBe(false);
    expect(
      (
        within(review).getByRole("button", {
          name: "Record reviewed outcome",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(
      requests.filter((request) => request.method === "POST"),
    ).toHaveLength(1);
    expect(
      (
        within(review).getByLabelText(
          "Recovery review notes",
        ) as HTMLTextAreaElement
      ).value,
    ).toBe("Verified checkout matches the intended upstream commit.");
  });

  test("uses full session totals and pages repository results without accepting stale replies from another session", async () => {
    const state: Fixture = {
      sessions: [
        session("large-session", { total: 25, running: 1, pending: 24 }),
        session("second-session", {
          status: "failed",
          total: 1,
          running: 0,
          pending: 0,
          failed: 1,
          completedAt: timestamp,
        }),
      ],
      operations: new Map([
        [
          "large-session",
          Array.from({ length: 25 }, (_, index) =>
            operation("large-session", index),
          ),
        ],
        [
          "second-session",
          [
            operation("second-session", 1, {
              status: "failed",
              error: "Uncommitted changes",
              errorCode: "RU_DIRTY",
              completedAt: timestamp,
            }),
          ],
        ],
      ]),
    };
    const late = deferredResponse();
    let holdPage = false;
    const requests = connect(state, (url) =>
      holdPage &&
      url.pathname === "/api/ru/sync/history" &&
      url.searchParams.get("sessionId") === "large-session" &&
      url.searchParams.get("offset") === "20"
        ? late.promise
        : undefined,
    );
    const view = renderPanel();
    const detail = await view.findByRole("region", { name: "Selected sync" });
    await within(detail).findByText("team/large-session-repo-0");
    expect(within(detail).getByText(/25 total/)).toBeTruthy();
    expect(within(detail).getByRole("progressbar").getAttribute("max")).toBe(
      "25",
    );
    holdPage = true;
    fireEvent.click(
      within(
        within(detail).getByRole("navigation", {
          name: "Repository result pages",
        }),
      ).getByRole("button", { name: "Next" }),
    );
    await act(async () => {
      await new Promise<void>((done) => setTimeout(done, 0));
    });
    expect(
      requests.some(
        (request) => request.url.searchParams.get("offset") === "20",
      ),
    ).toBe(true);
    fireEvent.click(view.getByRole("button", { name: "Sync second-session" }));
    await within(detail).findByText("team/second-session-repo-1");
    expect(within(detail).getByText(/Uncommitted changes/)).toBeTruthy();
    await act(async () => {
      late.resolve(list([operation("large-session", 24)], 0, 20));
      await late.promise;
      await new Promise<void>((done) => setTimeout(done, 0));
    });
    expect(within(detail).queryByText("team/large-session-repo-24")).toBeNull();
    expect(within(detail).getByText("team/second-session-repo-1")).toBeTruthy();
  });

  test("never sends real sync requests while showing fallback fleet data", async () => {
    const requests = connect({ sessions: [], operations: new Map() });
    const view = renderPanel({ usingMockData: true });
    expect(view.getByText(/Showing sample fleet data/)).toBeTruthy();
    expect(
      (
        view.getByRole("button", {
          name: "Sync entire fleet",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(
      (view.getByRole("button", { name: "Preview fleet" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    fireEvent.click(view.getByRole("button", { name: "Sync entire fleet" }));
    await act(async () => {
      await new Promise<void>((done) => setTimeout(done, 0));
    });
    expect(requests).toHaveLength(0);
  });

  test("registers an explicit checkout through the Fleet page and keeps failed input available", async () => {
    let allowAdd = false;
    const requests = connect(
      { sessions: [], operations: new Map() },
      (url, options) => {
        if (url.pathname === "/api/ru/fleet" && options?.method === "POST")
          return allowAdd
            ? resource(repos[0], 201)
            : failure("Repository registration unavailable", 503);
        return undefined;
      },
    );
    const view = renderPanel({ page: true });
    await view.findByText("team/alpha");
    const totalCard = view.getByText("Total Repos").closest(".card");
    expect(totalCard?.textContent).toContain("2");
    const healthyCard = view.getByText("Healthy").closest(".card");
    expect(healthyCard?.textContent).toContain("1");
    fireEvent.click(view.getByRole("button", { name: "Add Repo" }));
    fireEvent.change(view.getByLabelText("Owner"), {
      target: { value: "team" },
    });
    fireEvent.change(view.getByLabelText("Name"), {
      target: { value: "new-repo" },
    });
    fireEvent.change(view.getByLabelText("Checkout path (optional)"), {
      target: { value: "/repos/new-repo" },
    });
    expect(
      requests.filter(
        (request) => request.url.pathname === "/api/ru/fleet/groups",
      ),
    ).toHaveLength(1);
    fireEvent.click(view.getByRole("button", { name: "Add to Fleet" }));
    await view.findByText(
      /Could not add repository: Repository registration unavailable/,
    );
    expect(
      (view.getByLabelText("Checkout path (optional)") as HTMLInputElement)
        .value,
    ).toBe("/repos/new-repo");
    allowAdd = true;
    fireEvent.click(view.getByRole("button", { name: "Add to Fleet" }));
    await act(async () => {
      await new Promise<void>((done) => setTimeout(done, 0));
    });
    expect(
      requests.filter((request) => request.method === "POST").at(-1)?.body,
    ).toEqual({
      owner: "team",
      name: "new-repo",
      url: "https://github.com/team/new-repo",
      localPath: "/repos/new-repo",
    });
    expect((view.getByLabelText("Owner") as HTMLInputElement).value).toBe("");
  });
});
