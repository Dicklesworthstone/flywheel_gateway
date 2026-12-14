import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useUiStore } from "../../stores/ui";
import { SettingsPage } from "../Settings";

try {
  GlobalRegistrator.register();
} catch {
  // Another web test may already have registered the DOM.
}
const { cleanup, fireEvent, render, waitFor } = await import(
  "@testing-library/react"
);

const originalFetch = globalThis.fetch;
const clients = new Set<QueryClient>();
const retentionPolicy = {
  sessionTtlDays: 30,
  eventLogTtlDays: 14,
  jobLogTtlDays: 30,
  auditEventTtlDays: 365,
  allowAuditPurge: false,
};
const retentionPreview = {
  id: "ret_01J00000000000000000000000",
  expiresAt: "2026-12-10T00:15:00.000Z",
  markedCount: 2,
  markedCounts: { job_logs: 1, event_logs: 1, audit_events: 0 },
  eligibleCounts: { job_logs: 1, event_logs: 1, audit_events: 0 },
  protectedCounts: { job_logs: 1, event_logs: 3, audit_events: 12 },
  batchLimit: 500,
  moreAvailable: false,
  protectedStores: ["Cost accounting"],
};
const snapshot = {
  id: "bkp_01J00000000000000000000000",
  scope: "instance",
  label: "Before upgrade",
  integrityCheck: "ok",
  checksumSha256: "a".repeat(64),
  createdAt: "2026-11-30T00:00:00.000Z",
  snapshotBytes: 1048576,
  storage: "protected_local",
  encryption: "none",
  containsPrivateData: true,
};
const backupSchedule = {
  enabled: false,
  intervalMinutes: 1440,
  nextRunAt: null,
  lastAttempt: null,
  lastSuccessfulBackupId: null,
};
const staged = {
  stageId: "stage_01J00000000000000000000000",
  backupId: snapshot.id,
  status: "staged",
  activated: false,
  integrityVerified: true,
  databasePath: "/var/lib/flywheel/recovery/stage.db",
  checksumSha256: "b".repeat(64),
  createdAt: "2026-11-30T00:10:00.000Z",
  quarantine: {
    quarantined: { jobs: 2, pipelineRuns: 1 },
    instructions: ["Persisted work is quarantined. Review it before resuming."],
  },
  startup: {
    environment: {
      DB_FILE_NAME: "/var/lib/flywheel/recovery/stage.db",
      DB_AUTO_MIGRATE: "false",
      NTM_ENABLED: "false",
      RUNBOOK_AUTO_RECOVERY_ENABLED: "false",
    },
    instructions: [
      "Stop every gateway process using the original database.",
      "Start the same gateway version with the environment below.",
      "Inspect the staged data before resuming work.",
    ],
  },
};

function response(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ data }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function errorResponse(message: string, status = 409): Response {
  return new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

type CapturedRequest = { url: string; init: RequestInit | undefined };

function connect(
  handle: (
    request: CapturedRequest,
  ) => Response | undefined | Promise<Response | undefined>,
): CapturedRequest[] {
  const requests: CapturedRequest[] = [];
  globalThis.fetch = mock(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = { url: String(input), init };
      requests.push(request);
      const handled = await handle(request);
      if (handled) return handled;
      if (request.url === "/api/notifications/preferences")
        return response({ userId: "settings-operator" });
      if (request.url === "/api/instance-backups/schedule")
        return response(backupSchedule);
      if (request.url === "/api/instance-backups") return response([snapshot]);
      if (request.url === "/api/backups/retention/policy")
        return response(retentionPolicy);
      return response([]);
    },
  ) as unknown as typeof fetch;
  return requests;
}

function renderSettings() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  });
  clients.add(client);
  return render(
    <QueryClientProvider client={client}>
      <SettingsPage />
    </QueryClientProvider>,
  );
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

describe("Settings notification recipient", () => {
  test("sends the self-test to the resolved current user", async () => {
    const recipient = "signed-in&workspace=own";
    const requests = connect(({ url }) => {
      if (url === "/api/notifications/preferences")
        return response({ userId: recipient });
      if (url.startsWith("/api/notifications/test?"))
        return response({ id: "test-notification", recipientId: recipient });
      return undefined;
    });
    const view = renderSettings();
    const button = view.getByRole("button", {
      name: "Send Test Notification",
    }) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    await waitFor(() =>
      expect(
        requests.some(
          ({ url, init }) =>
            url.startsWith("/api/notifications/test?") &&
            init?.method === "POST",
        ),
      ).toBe(true),
    );
    const delivery = requests.find(({ url }) =>
      url.startsWith("/api/notifications/test?"),
    )!;
    expect(
      new URL(delivery.url, "http://gateway.test").searchParams.get(
        "recipient_id",
      ),
    ).toBe(recipient);
    expect(JSON.parse(String(delivery.init?.body))).toEqual({
      channel: "in_app",
    });
  });

  test("disables sending until failed identity discovery is retried successfully", async () => {
    let denied = true;
    const requests = connect(({ url }) =>
      url === "/api/notifications/preferences"
        ? denied
          ? errorResponse("Notification identity unavailable", 401)
          : response({ userId: "verified-user" })
        : undefined,
    );
    const view = renderSettings();
    const button = view.getByRole("button", {
      name: "Send Test Notification",
    }) as HTMLButtonElement;
    await view.findByText("Notification identity unavailable");
    expect(button.disabled).toBe(true);
    expect(
      requests.some(({ url }) => url.startsWith("/api/notifications/test")),
    ).toBe(false);
    denied = false;
    fireEvent.click(
      view.getByRole("button", { name: "Retry notification access" }),
    );
    await waitFor(() => expect(button.disabled).toBe(false));
  });
});

describe("Settings instance snapshots and workspace archives", () => {
  test("finds an existing staged copy after reload and verifies it before showing startup instructions", async () => {
    const firstStage = "stage_01J00000000000000000000001";
    let changed = false;
    const requests = connect(({ url, init }) => {
      if (url.startsWith("/api/instance-backups/staged?")) {
        const next = new URL(url, "http://gateway.test").searchParams.get(
          "startingAfter",
        );
        return Response.json(
          next
            ? {
                data: [
                  {
                    stageId: staged.stageId,
                    backupId: staged.backupId,
                    createdAt: staged.createdAt,
                  },
                ],
                hasMore: false,
              }
            : {
                data: [
                  {
                    stageId: firstStage,
                    backupId: staged.backupId,
                    createdAt: staged.createdAt,
                  },
                ],
                hasMore: true,
                nextCursor: firstStage,
              },
        );
      }
      if (
        url === "/api/instance-backups/staged/" + staged.stageId + "/verify" &&
        init?.method === "POST"
      ) {
        return response(changed ? { ...staged, stageId: firstStage } : staged);
      }
      return undefined;
    });
    const view = renderSettings();
    fireEvent.click(
      await view.findByRole("button", { name: "Load more staged copies" }),
    );
    const verify = await view.findByRole("button", {
      name: "Verify staged copy " + staged.stageId,
    });
    expect(requests.some((request) => request.init?.method === "POST")).toBe(
      false,
    );
    expect(view.container.querySelector("pre")).toBeNull();
    fireEvent.click(verify);
    await view.findByText(staged.databasePath);
    expect(view.container.querySelector("pre")?.textContent).toContain(
      "export DB_FILE_NAME=",
    );
    expect(
      requests.filter((request) => request.url.endsWith("/verify")),
    ).toHaveLength(1);
    expect(requests.some((request) => request.url.endsWith("/restore"))).toBe(
      false,
    );
    changed = true;
    fireEvent.click(verify);
    await view.findByText(/Recovery verification failed/);
    expect(view.container.querySelector("pre")).toBeNull();
  });

  test("sets and clears scheduled retention and reports the confirmed cleanup", async () => {
    let keep: number | null = null;
    const writes: unknown[] = [];
    connect(({ url, init }) => {
      if (url !== "/api/instance-backups/schedule") return undefined;
      if (init?.method === "PUT") {
        const body = JSON.parse(String(init.body));
        writes.push(body);
        keep = body.keepLastScheduled;
      }
      return response({
        ...backupSchedule,
        enabled: true,
        keepLastScheduled: keep,
        lastRetention: {
          checkedAt: "2026-12-09T01:00:00Z",
          removedCount: 2,
          error: "One snapshot could not be verified",
        },
      });
    });
    const view = renderSettings();
    const field = (await view.findByLabelText(
      "Scheduled snapshots to keep",
    )) as HTMLInputElement;
    const save = view.getByRole("button", {
      name: "Save snapshot schedule",
    }) as HTMLButtonElement;
    expect(field.value).toBe("");
    expect(
      (await view.findByText(/One snapshot could not be verified/)).textContent,
    ).toContain("2 removed");
    fireEvent.change(field, { target: { value: "0" } });
    expect(save.disabled).toBe(true);
    fireEvent.change(field, { target: { value: "1001" } });
    expect(save.disabled).toBe(true);
    fireEvent.change(field, { target: { value: "5" } });
    fireEvent.click(save);
    await waitFor(() => expect(save.disabled).toBe(true));
    expect(field.value).toBe("5");
    fireEvent.change(field, { target: { value: "" } });
    fireEvent.click(save);
    await waitFor(() => expect(save.disabled).toBe(true));
    expect(writes).toEqual([
      { enabled: true, intervalMinutes: 1440, keepLastScheduled: 5 },
      { enabled: true, intervalMinutes: 1440, keepLastScheduled: null },
    ]);
  });

  test("saves a recurring snapshot interval and shows the confirmed backup receipt", async () => {
    const ready = {
      ...backupSchedule,
      enabled: true,
      intervalMinutes: 60,
      nextRunAt: "2026-12-10T01:00:00.000Z",
      lastAttempt: {
        backupId: snapshot.id,
        status: "ready",
        startedAt: "2026-12-10T00:00:00.000Z",
        finishedAt: "2026-12-10T00:00:03.000Z",
        error: null,
      },
      lastSuccessfulBackupId: snapshot.id,
    };
    const requests = connect(({ url, init }) => {
      if (url !== "/api/instance-backups/schedule") return undefined;
      return response(init?.method === "PUT" ? ready : backupSchedule);
    });
    const view = renderSettings();
    const checkbox = await view.findByLabelText("Enable scheduled snapshots");
    const save = view.getByRole("button", {
      name: "Save snapshot schedule",
    }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(checkbox);
    fireEvent.change(view.getByLabelText("Interval in minutes"), {
      target: { value: "14" },
    });
    expect(save.disabled).toBe(true);
    fireEvent.change(view.getByLabelText("Interval in minutes"), {
      target: { value: "60" },
    });
    fireEvent.click(save);
    await view.findByText(/Last scheduled snapshot ready/);
    expect(view.getByText(/Next snapshot/)).toBeDefined();
    expect(view.getByText(snapshot.id)).toBeDefined();
    const writes = requests.filter(
      ({ url, init }) =>
        url === "/api/instance-backups/schedule" && init?.method === "PUT",
    );
    expect(writes).toHaveLength(1);
    expect(JSON.parse(String(writes[0]?.init?.body))).toEqual({
      enabled: true,
      intervalMinutes: 60,
    });
  });

  test("creates an explicit instance snapshot without a workspace claim", async () => {
    let created = false;
    const requests = connect(({ url, init }) => {
      if (url !== "/api/instance-backups") return undefined;
      if (init?.method === "POST") {
        created = true;
        return response({ ...snapshot, label: "Pre-deploy" }, 201);
      }
      return response(created ? [{ ...snapshot, label: "Pre-deploy" }] : []);
    });
    const view = renderSettings();
    await view.findByText("No instance snapshots have been created.");
    fireEvent.change(view.getByLabelText("Backup snapshot label"), {
      target: { value: "Pre-deploy" },
    });
    fireEvent.click(
      view.getByRole("button", { name: "Create Instance Snapshot" }),
    );
    await view.findByRole("button", { name: "Stage recovery from Pre-deploy" });

    const post = requests.find(
      (request) =>
        request.url === "/api/instance-backups" &&
        request.init?.method === "POST",
    );
    expect(post).toBeDefined();
    expect(JSON.parse(String(post?.init?.body))).toEqual({
      scope: "instance",
      label: "Pre-deploy",
    });
    expect(
      requests
        .filter((request) => request.url.startsWith("/api/instance-backups"))
        .every((request) => !request.url.includes("workspaceId")),
    ).toBe(true);
    expect(
      view.getByText(/Snapshots contain the whole gateway database/)
        .textContent,
    ).toContain("all workspaces and private data");
    expect(
      view.getByText(/Snapshots contain the whole gateway database/)
        .textContent,
    ).toContain("not encrypted");
    expect(view.queryByText(/SHA-256 signed/)).toBeNull();
  });

  test("preserves upstream workspace archive creation and download controls separately", async () => {
    const archive = {
      id: "bkp_01J00000000000000000000001",
      workspaceId: "project-a",
      label: "Safety policy",
      integrityCheck: "ok",
      checksumSha256: "c".repeat(64),
      createdAt: "2026-11-30T00:00:00.000Z",
    };
    let created = false;
    const requests = connect(({ url, init }) => {
      if (url === "/api/backups" && init?.method === "POST") {
        created = true;
        return response(archive, 201);
      }
      if (url.startsWith("/api/backups?workspaceId=")) {
        return response(created && url.endsWith("project-a") ? [archive] : []);
      }
      return undefined;
    });
    const view = renderSettings();
    fireEvent.change(view.getByLabelText("Workspace"), {
      target: { value: "project-a" },
    });
    fireEvent.change(view.getByLabelText("Backup label"), {
      target: { value: "Safety policy" },
    });
    fireEvent.click(view.getByRole("button", { name: "Create backup" }));

    await view.findByRole("button", { name: "Download" });
    expect(view.getByRole("button", { name: "Restore" })).toBeTruthy();
    const post = requests.find(
      (request) =>
        request.url === "/api/backups" && request.init?.method === "POST",
    );
    expect(JSON.parse(String(post?.init?.body))).toEqual({
      workspaceId: "project-a",
      label: "Safety policy",
    });
    expect(
      requests.some(
        (request) =>
          request.url === "/api/instance-backups" &&
          request.init?.method === "POST",
      ),
    ).toBe(false);
  });

  test("stages a verified inactive copy and displays all concrete startup gates", async () => {
    const requests = connect(({ url, init }) => {
      if (url.endsWith("/restore") && init?.method === "POST")
        return response(staged);
      return undefined;
    });
    const view = renderSettings();
    fireEvent.click(
      await view.findByRole("button", {
        name: "Stage recovery from Before upgrade",
      }),
    );
    await view.findByRole("heading", {
      name: "Recovery staged — not activated",
    });

    const post = requests.find(
      (request) =>
        request.init?.method === "POST" && request.url.endsWith("/restore"),
    );
    expect(post?.url).toBe("/api/instance-backups/" + snapshot.id + "/restore");
    expect(JSON.parse(String(post?.init?.body))).toEqual({});
    expect(
      view.getByText(
        "Integrity verified. This gateway still uses its active database.",
      ),
    ).toBeTruthy();
    expect(
      view.getByText("Stop every gateway process using the original database."),
    ).toBeTruthy();
    const exports = view.container.querySelector("pre")?.textContent ?? "";
    expect(exports).toContain(
      "export DB_FILE_NAME='/var/lib/flywheel/recovery/stage.db'",
    );
    expect(exports).toContain("export DB_AUTO_MIGRATE='false'");
    expect(exports).toContain("export NTM_ENABLED='false'");
    expect(exports).toContain("export RUNBOOK_AUTO_RECOVERY_ENABLED='false'");
    expect(view.getByText("jobs: 2")).toBeTruthy();
    expect(view.getByText("pipelineRuns: 1")).toBeTruthy();
    expect(view.queryByText(/restored successfully/i)).toBeNull();
  });

  test("shows server validation errors without claiming recovery", async () => {
    connect(({ url }) =>
      url.endsWith("/restore")
        ? errorResponse("Snapshot checksum mismatch")
        : undefined,
    );
    const view = renderSettings();
    fireEvent.click(
      await view.findByRole("button", {
        name: "Stage recovery from Before upgrade",
      }),
    );
    await view.findByText(
      "Recovery staging failed: Snapshot checksum mismatch",
    );
    expect(
      view.queryByRole("heading", { name: "Recovery staged — not activated" }),
    ).toBeNull();
  });

  test("rejects a response that claims the recovery is already activated", async () => {
    connect(({ url }) =>
      url.endsWith("/restore")
        ? response({ ...staged, activated: true })
        : undefined,
    );
    const view = renderSettings();
    fireEvent.click(
      await view.findByRole("button", {
        name: "Stage recovery from Before upgrade",
      }),
    );
    await view.findByText(
      "Recovery staging failed: The gateway did not confirm a verified, inactive recovery copy.",
    );
    expect(
      view.queryByRole("heading", { name: "Recovery staged — not activated" }),
    ).toBeNull();
  });

  test("clears prior startup instructions when a new staging attempt fails", async () => {
    let stageCalls = 0;
    connect(({ url }) => {
      if (!url.endsWith("/restore")) return undefined;
      stageCalls++;
      return stageCalls === 1
        ? response(staged)
        : errorResponse("Snapshot is no longer available");
    });
    const view = renderSettings();
    fireEvent.click(
      await view.findByRole("button", {
        name: "Stage recovery from Before upgrade",
      }),
    );
    await view.findByRole("heading", {
      name: "Recovery staged — not activated",
    });
    await waitFor(() =>
      expect(
        (
          view.getByRole("button", {
            name: "Stage recovery from Before upgrade",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );
    fireEvent.click(
      view.getByRole("button", { name: "Stage recovery from Before upgrade" }),
    );
    await view.findByText(
      "Recovery staging failed: Snapshot is no longer available",
    );
    expect(
      view.queryByRole("heading", { name: "Recovery staged — not activated" }),
    ).toBeNull();
    expect(view.container.querySelector("pre")).toBeNull();
  });

  test("surfaces snapshot-list failure instead of presenting an empty archive", async () => {
    connect(({ url }) =>
      url === "/api/instance-backups"
        ? errorResponse("Storage is unavailable", 503)
        : undefined,
    );
    const view = renderSettings();
    await view.findByText("Could not load snapshots: Storage is unavailable");
    expect(
      view.queryByText("No instance snapshots have been created."),
    ).toBeNull();
  });

  test("previews real retention and requires explicit review before sending the exact purge plan", async () => {
    const requests = connect(({ url }) => {
      if (url === "/api/backups/retention/preview")
        return response(retentionPreview);
      if (url === "/api/backups/retention/purge")
        return response({
          planId: retentionPreview.id,
          purgedCount: 2,
          auditReceiptId: "audit-retention-1",
        });
      return undefined;
    });
    const view = renderSettings();
    const previewButton = view.getByRole("button", {
      name: "Preview database retention",
    }) as HTMLButtonElement;
    await waitFor(() => expect(previewButton.disabled).toBe(false));
    fireEvent.click(previewButton);
    await view.findByText(/Preview: 2 database records selected/);
    expect(
      requests.some(
        (request) => request.url === "/api/backups/retention/purge",
      ),
    ).toBe(false);
    const purgeButton = view.getByRole("button", {
      name: "Purge reviewed batch",
    }) as HTMLButtonElement;
    expect(purgeButton.disabled).toBe(true);
    fireEvent.click(
      view.getByLabelText(
        "I reviewed this batch and want to permanently delete these records.",
      ),
    );
    expect(purgeButton.disabled).toBe(false);
    fireEvent.click(purgeButton);
    await view.findByText(
      /Purged 2 database records. Audit receipt: audit-retention-1/,
    );
    const purges = requests.filter(
      (request) => request.url === "/api/backups/retention/purge",
    );
    expect(purges).toHaveLength(1);
    expect(JSON.parse(String(purges[0]?.init?.body))).toEqual({
      planId: retentionPreview.id,
      confirmation: "purge",
    });
    expect(purgeButton.disabled).toBe(true);
  });

  test("saves the audit opt-in and discards a preview when policy fields change", async () => {
    const requests = connect(({ url, init }) => {
      if (url === "/api/backups/retention/preview")
        return response(retentionPreview);
      if (url === "/api/backups/retention/policy" && init?.method === "PUT")
        return response(JSON.parse(String(init.body)));
      return undefined;
    });
    const view = renderSettings();
    const previewButton = view.getByRole("button", {
      name: "Preview database retention",
    }) as HTMLButtonElement;
    await waitFor(() => expect(previewButton.disabled).toBe(false));
    fireEvent.click(previewButton);
    await view.findByText(/Preview: 2 database records selected/);
    fireEvent.change(view.getByLabelText("Job log retention (days)"), {
      target: { value: "60" },
    });
    fireEvent.click(
      view.getByLabelText(
        "Allow deletion of expired audit records, including security events",
      ),
    );
    expect(
      view.queryByRole("button", { name: "Purge reviewed batch" }),
    ).toBeNull();
    expect(previewButton.disabled).toBe(true);
    fireEvent.click(
      view.getByRole("button", { name: "Save retention policy" }),
    );
    await waitFor(() => expect(previewButton.disabled).toBe(false));
    const saved = requests.find(
      (request) =>
        request.url === "/api/backups/retention/policy" &&
        request.init?.method === "PUT",
    );
    expect(JSON.parse(String(saved?.init?.body))).toEqual({
      ...retentionPolicy,
      jobLogTtlDays: 60,
      allowAuditPurge: true,
    });
    expect(
      requests.some(
        (request) => request.url === "/api/backups/retention/purge",
      ),
    ).toBe(false);
  });

  test("shows a rejected stale purge without claiming data was removed", async () => {
    connect(({ url }) => {
      if (url === "/api/backups/retention/preview")
        return response(retentionPreview);
      if (url === "/api/backups/retention/purge")
        return errorResponse(
          "Retention candidates changed; create a new preview. No records were purged",
        );
      return undefined;
    });
    const view = renderSettings();
    const previewButton = view.getByRole("button", {
      name: "Preview database retention",
    }) as HTMLButtonElement;
    await waitFor(() => expect(previewButton.disabled).toBe(false));
    fireEvent.click(previewButton);
    await view.findByText(/Preview: 2 database records selected/);
    fireEvent.click(
      view.getByLabelText(
        "I reviewed this batch and want to permanently delete these records.",
      ),
    );
    fireEvent.click(view.getByRole("button", { name: "Purge reviewed batch" }));
    await view.findByText(
      /Retention purge failed: Retention candidates changed/,
    );
    expect(view.queryByText(/Purged 2 database records/)).toBeNull();
  });

  test("disables retention writes when the saved policy cannot be loaded", async () => {
    connect(({ url }) =>
      url === "/api/backups/retention/policy"
        ? errorResponse("Database unavailable", 503)
        : undefined,
    );
    const view = renderSettings();
    await view.findByText(
      "Could not load retention policy: Database unavailable",
    );
    expect(
      (
        view.getByRole("button", {
          name: "Preview database retention",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });

  test("disables instance and workspace writes in demo mode", async () => {
    useUiStore.getState().setMockMode(true);
    const requests = connect(() => undefined);
    const view = renderSettings();
    const stageButton = await view.findByRole("button", {
      name: "Stage recovery from Demo snapshot (not stored)",
    });
    for (const name of [
      "Create Instance Snapshot",
      "Create backup",
      "Preview database retention",
    ]) {
      expect(
        (view.getByRole("button", { name }) as HTMLButtonElement).disabled,
      ).toBe(true);
    }
    expect((stageButton as HTMLButtonElement).disabled).toBe(true);
    expect(requests.some((request) => request.url.includes("backups"))).toBe(
      false,
    );
  });
});

describe("Settings routing preview", () => {
  test("displays the selected preview without claiming a session was started", async () => {
    connect(({ url }) =>
      url === "/api/routing/evaluate"
        ? response({
            provider: "openai",
            model: "gpt-4.1",
            purpose: "preview",
            status: "preview",
          })
        : undefined,
    );
    const view = renderSettings();
    fireEvent.click(
      view.getByRole("button", { name: "Preview model routing" }),
    );
    await view.findByText("Preview: openai/gpt-4.1. No session was started.");
  });

  test("shows routing exhaustion and clears a previous successful preview", async () => {
    let calls = 0;
    connect(({ url }) => {
      if (url !== "/api/routing/evaluate") return undefined;
      calls++;
      return calls === 1
        ? response({
            provider: "openai",
            model: "gpt-4.1",
            purpose: "preview",
            status: "preview",
          })
        : errorResponse("No eligible model; decision route_123");
    });
    const view = renderSettings();
    fireEvent.click(
      view.getByRole("button", { name: "Preview model routing" }),
    );
    await view.findByText("Preview: openai/gpt-4.1. No session was started.");
    await waitFor(() =>
      expect(
        (
          view.getByRole("button", {
            name: "Preview model routing",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );
    fireEvent.click(
      view.getByRole("button", { name: "Preview model routing" }),
    );
    await view.findByText(
      "Routing preview failed: No eligible model; decision route_123",
    );
    expect(
      view.queryByText("Preview: openai/gpt-4.1. No session was started."),
    ).toBeNull();
    expect(view.queryByText(/Selected anthropic/)).toBeNull();
  });

  test("does not fabricate a default provider or model for a nullable decision", async () => {
    connect(({ url }) =>
      url === "/api/routing/evaluate"
        ? response({
            provider: null,
            model: null,
            purpose: "preview",
            status: "no_eligible_model",
          })
        : undefined,
    );
    const view = renderSettings();
    fireEvent.click(
      view.getByRole("button", { name: "Preview model routing" }),
    );
    await view.findByText("Routing preview found no eligible model.");
    expect(view.queryByText(/Selected anthropic/)).toBeNull();
  });
});
