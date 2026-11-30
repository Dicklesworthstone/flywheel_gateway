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
      if (request.url === "/api/instance-backups") return response([snapshot]);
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

describe("Settings instance snapshots and workspace archives", () => {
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

  test("labels the existing retention simulator as a preview", async () => {
    const requests = connect(({ url }) =>
      url === "/api/backups/retention/purge"
        ? response({
            markedCount: 2,
            purgedCount: 2,
            protectedAuditCount: 1,
            remainingCount: 1,
          })
        : undefined,
    );
    const view = renderSettings();
    fireEvent.click(
      view.getByRole("button", { name: "Evaluate retention preview" }),
    );
    await view.findByText(/Retention preview: 2 marked, 2 preview rows purged/);
    expect(view.getByText(/Retention preview: 2 marked/).textContent).toContain(
      "No database records or snapshot files were removed.",
    );
    expect(
      requests.some(
        (request) =>
          request.url === "/api/backups/retention/purge" &&
          request.init?.method === "POST",
      ),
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
      "Evaluate retention preview",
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
