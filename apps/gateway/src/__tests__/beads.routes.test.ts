import { describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  BrIssue,
  BrSyncResult,
  BrSyncStatus,
  BvTriageResult,
} from "@flywheel/flywheel-clients";
import {
  BrClientError,
  BvClientError,
  createBrClient,
} from "@flywheel/flywheel-clients";
import { Hono } from "hono";
import { sqlite } from "../db";
import { createBeadsRoutes } from "../routes/beads";
import {
  type BeadsService,
  createBeadsService,
  scopeBeadsService,
} from "../services/beads.service";
import {
  clearBrCache,
  onBrMutation,
  setBrClientForTesting,
} from "../services/br.service";
import { clearBvCache, getBvClient, getBvTriage } from "../services/bv.service";
import { addRepoToFleet, updateFleetRepo } from "../services/ru-fleet.service";

const sampleTriage: BvTriageResult = {
  generated_at: "2026-01-10T00:00:00Z",
  data_hash: "hash",
  triage: {
    recommendations: [
      {
        id: "bead-1",
        title: "Test",
        type: "feature",
        score: 0.9,
      },
    ],
  },
};
const sampleInsights = {
  generated_at: "2026-01-10T00:00:00Z",
  data_hash: "hash",
  insights: [],
};
const samplePlan = {
  generated_at: "2026-01-10T00:00:00Z",
  data_hash: "hash",
  plan: [],
};
const sampleGraph = {
  format: "json" as const,
  nodes: 0,
  edges: 0,
  data_hash: "hash",
};
const sampleIssue: BrIssue = {
  id: "bd-1234",
  title: "Test issue",
  status: "open",
  priority: 1,
  type: "task",
  created_at: "2026-01-10T00:00:00Z",
  updated_at: "2026-01-10T00:00:00Z",
};
const sampleSyncResult: BrSyncResult = {
  imported: 0,
  exported: 0,
  errors: [],
};
const sampleSyncStatus: BrSyncStatus = {
  lastSync: "2026-01-10T00:00:00Z",
  pendingChanges: 0,
  status: "ok",
};

/**
 * Create a mock BeadsService with optional overrides.
 */
function createMockService(
  overrides: Partial<BeadsService> = {},
): BeadsService {
  return {
    getTriage: async () => sampleTriage,
    getInsights: async () => sampleInsights,
    getPlan: async () => samplePlan,
    getGraph: async () => sampleGraph,
    ready: async () => [],
    blocked: async () => ({ issues: [] }),
    list: async () => [],
    show: async () => [],
    create: async () => sampleIssue,
    update: async () => [sampleIssue],
    close: async () => [sampleIssue],
    addDependency: async (id, input) => ({
      issue_id: id,
      depends_on_id: input.dependsOnId,
      type: input.type ?? "blocks",
      status: "ok",
      action: "added",
    }),
    syncStatus: async () => sampleSyncStatus,
    sync: async () => sampleSyncResult,
    ...overrides,
  };
}

describe("fleet project selection", () => {
  test("keeps shared bead IDs, operations, and links in the selected repository", async () => {
    const root = await mkdtemp(join(tmpdir(), "gateway-bead-projects-"));
    const roots = [join(root, "alpha"), join(root, "beta")];
    const ids: string[] = [];
    try {
      for (const [index, localPath] of roots.entries()) {
        await mkdir(join(localPath, ".beads"), { recursive: true });
        const repo = await addRepoToFleet({
          owner: "beads-test",
          name: `${index}-${crypto.randomUUID()}`,
          url: "https://example.test/repo",
          localPath,
        });
        ids.push(repo.id);
        await updateFleetRepo(repo.id, { isCloned: true });
      }
      const calls: Array<{ operation: string; cwd?: string }> = [];
      const record = (operation: string, options?: { cwd?: string }) => {
        calls.push({ operation, ...options });
        return { ...sampleIssue, title: options?.cwd ?? "default project" };
      };
      const service = createMockService({
        list: async (options) => [record("list", options)],
        ready: async (options) => [record("ready", options)],
        blocked: async (options) => ({ issues: [record("blocked", options)] }),
        show: async (_id, options) => [record("show", options)],
        create: async (_input, options) => record("create", options),
        update: async (_id, _input, options) => [record("update", options)],
        close: async (_id, options) => [record("close", options)],
        addDependency: async (id, input, options) => {
          record("dependency", options);
          return {
            issue_id: id,
            depends_on_id: input.dependsOnId,
            type: "blocks",
            status: "ok",
            action: "added",
          };
        },
        sync: async (options) => {
          record("sync", options);
          return sampleSyncResult;
        },
        syncStatus: async (options) => {
          record("syncStatus", options);
          return sampleSyncStatus;
        },
        getTriage: async (options) => {
          record("triage", options);
          return sampleTriage;
        },
        getInsights: async (options) => {
          record("insights", options);
          return sampleInsights;
        },
        getPlan: async (options) => {
          record("plan", options);
          return samplePlan;
        },
        getGraph: async (options) => {
          record("graph", options);
          return sampleGraph;
        },
      });
      const app = new Hono().route("/beads", createBeadsRoutes(service));
      const projectsResponse = await app.request("/beads/projects");
      expect(projectsResponse.status).toBe(200);
      const projects = (await projectsResponse.json()).data.projects;
      expect(
        projects
          .filter((project: { repositoryId: string }) =>
            ids.includes(project.repositoryId),
          )
          .map((project: { path: string }) => project.path)
          .sort(),
      ).toEqual([...roots].sort());
      const results = await Promise.all(
        ids.map((id) => app.request(`/beads?repositoryId=${id}`)),
      );
      for (const [index, result] of results.entries()) {
        const bead = (await result.json()).data.beads[0];
        expect(bead.id).toBe(sampleIssue.id);
        expect(bead.title).toBe(roots[index]);
        for (const key of [
          "self",
          "update",
          "close",
          "claim",
          "add_dependency",
        ])
          expect(
            new URL(bead.links[key]).searchParams.get("repositoryId"),
          ).toBe(ids[index]!);
        expect(
          new URL(bead.links.mail_thread).searchParams.get("project_key"),
        ).toBe(roots[index]!);
      }
      for (const [method, suffix, body, operation] of [
        ["GET", "/list/ready", undefined, "ready"],
        ["GET", "/list/blocked", undefined, "blocked"],
        ["GET", "/bd-1234", undefined, "show"],
        ["POST", "", { title: "new" }, "create"],
        ["PATCH", "/bd-1234", { title: "changed" }, "update"],
        ["POST", "/bd-1234/claim", undefined, "update"],
        ["POST", "/bd-1234/close", {}, "close"],
        ["DELETE", "/bd-1234", undefined, "close"],
        [
          "POST",
          "/bd-1234/deps",
          { dependsOnId: "bd-prerequisite" },
          "dependency",
        ],
        ["POST", "/sync", undefined, "sync"],
        ["GET", "/sync/status", undefined, "syncStatus"],
        ["GET", "/triage", undefined, "triage"],
        ["GET", "/insights", undefined, "insights"],
        ["GET", "/plan", undefined, "plan"],
        ["GET", "/graph", undefined, "graph"],
      ] as const) {
        const response = await app.request(
          `/beads${suffix}?repositoryId=${ids[1]}`,
          { method, ...(body && { body: JSON.stringify(body) }) },
        );
        expect(response.status).toBeLessThan(300);
        expect(calls.at(-1)).toMatchObject({ operation, cwd: roots[1] });
      }
      const defaultResponse = await app.request("/beads");
      expect((await defaultResponse.json()).data.beads[0].title).toBe(
        "default project",
      );
      expect(calls.at(-1)?.cwd).toBeUndefined();
      const callCount = calls.length;
      for (const query of [
        "repositoryId=unknown",
        `repositoryId=${ids[0]}&repositoryId=${ids[1]}`,
        "repositoryId=",
      ])
        expect(
          (
            await app.request(`/beads/bd-1234/claim?${query}`, {
              method: "POST",
            })
          ).status,
        ).toBeGreaterThanOrEqual(400);
      await updateFleetRepo(ids[0]!, { localPath: root });
      expect(
        (
          await app.request(`/beads/bd-1234/claim?repositoryId=${ids[0]}`, {
            method: "POST",
          })
        ).status,
      ).toBe(404);
      await updateFleetRepo(ids[0]!, { localPath: "relative/path" });
      expect((await app.request(`/beads?repositoryId=${ids[0]}`)).status).toBe(
        404,
      );
      await updateFleetRepo(ids[1]!, { isCloned: false });
      expect((await app.request(`/beads?repositoryId=${ids[1]}`)).status).toBe(
        404,
      );
      expect(calls).toHaveLength(callCount);
    } finally {
      for (const id of ids)
        sqlite.query("DELETE FROM fleet_repos WHERE id = ?").run(id);
    }
  });

  test("journals the selected project and refreshes only its triage after mutation and sync", async () => {
    const alpha = "/beads-fixture/alpha";
    const beta = "/beads-fixture/beta";
    const fetches: string[] = [];
    const events: string[] = [];
    const triage = spyOn(getBvClient(), "getTriage").mockImplementation(
      async (options) => {
        fetches.push(options?.cwd ?? "");
        return sampleTriage;
      },
    );
    const stop = onBrMutation((event) => {
      events.push(event.projectRoot ?? "");
    });
    clearBvCache();
    setBrClientForTesting(
      createBrClient({
        runner: {
          run: async (_command, args, options) => ({
            stdout: JSON.stringify(
              args.includes("sync")
                ? {}
                : { ...sampleIssue, title: options?.cwd },
            ),
            stderr: "",
            exitCode: 0,
          }),
        },
      }),
    );
    try {
      await getBvTriage({ cwd: alpha });
      await getBvTriage({ cwd: beta });
      const scoped = scopeBeadsService(createBeadsService(), alpha);
      expect((await scoped.create({ title: "Scoped task" })).title).toBe(alpha);
      expect(events).toEqual([alpha]);
      await getBvTriage({ cwd: alpha });
      await getBvTriage({ cwd: beta });
      expect(fetches).toEqual([alpha, beta, alpha]);
      await scoped.sync({ mode: "flush-only" });
      await getBvTriage({ cwd: alpha });
      expect(fetches).toEqual([alpha, beta, alpha, alpha]);
    } finally {
      stop();
      triage.mockRestore();
      clearBrCache();
      clearBvCache();
    }
  });
});

describe("beads routes", () => {
  test("validates the dependency body before invoking BR", async () => {
    const app = new Hono();
    app.route("/beads", createBeadsRoutes(createMockService()));
    for (const body of [
      '{"dependsOnId":""}',
      '{"dependsOnId":"bd-2","type":"typo"}',
      "{",
    ]) {
      const res = await app.request("/beads/bd-1/deps", {
        method: "POST",
        body,
      });
      expect(res.status).toBe(400);
    }
  });
  test("GET /beads/triage returns BV output", async () => {
    const app = new Hono();
    app.route("/beads", createBeadsRoutes(createMockService()));

    const res = await app.request("/beads/triage");
    expect(res.status).toBe(200);
    const data = await res.json();
    // Canonical envelope format
    expect(data.object).toBe("triage");
    expect(data.data.triage.recommendations?.[0]?.id).toBe("bead-1");
    expect(data.requestId).toBeDefined();
  });

  test("GET /beads/triage supports limit and minScore", async () => {
    const app = new Hono();
    app.route(
      "/beads",
      createBeadsRoutes(
        createMockService({
          getTriage: async () => ({
            ...sampleTriage,
            triage: {
              ...sampleTriage.triage,
              recommendations: [
                { id: "bead-1", title: "Low", score: 0.2 },
                { id: "bead-2", title: "High", score: 0.9 },
                { id: "bead-3", title: "High2", score: 0.8 },
              ],
            },
          }),
        }),
      ),
    );

    const res = await app.request("/beads/triage?minScore=0.5&limit=1");
    expect(res.status).toBe(200);
    const data = await res.json();
    // Canonical envelope format
    expect(data.object).toBe("triage");
    expect(data.data.triage.recommendations).toHaveLength(1);
    expect(data.data.triage.recommendations[0].id).toBe("bead-2");
  });

  test("GET /beads/ready returns quick wins", async () => {
    const app = new Hono();
    app.route(
      "/beads",
      createBeadsRoutes(
        createMockService({
          getTriage: async () => ({
            ...sampleTriage,
            triage: {
              ...sampleTriage.triage,
              quick_wins: [{ id: "bead-2", title: "Quick", score: 0.8 }],
            },
          }),
        }),
      ),
    );

    const res = await app.request("/beads/ready");
    expect(res.status).toBe(200);
    const data = await res.json();
    // Canonical envelope format
    expect(data.object).toBe("quick_wins");
    expect(data.data.beads[0].id).toBe("bead-2");
    expect(data.requestId).toBeDefined();
  });

  test("GET /beads/ready respects limit", async () => {
    const app = new Hono();
    app.route(
      "/beads",
      createBeadsRoutes(
        createMockService({
          getTriage: async () => ({
            ...sampleTriage,
            triage: {
              ...sampleTriage.triage,
              quick_wins: [
                { id: "bead-2", title: "Quick", score: 0.8 },
                { id: "bead-4", title: "Quick2", score: 0.7 },
              ],
            },
          }),
        }),
      ),
    );

    const res = await app.request("/beads/ready?limit=1");
    expect(res.status).toBe(200);
    const data = await res.json();
    // Canonical envelope format
    expect(data.object).toBe("quick_wins");
    expect(data.data.beads).toHaveLength(1);
    expect(data.requestId).toBeDefined();
  });

  test("GET /beads/blocked returns blockers", async () => {
    const app = new Hono();
    app.route(
      "/beads",
      createBeadsRoutes(
        createMockService({
          getTriage: async () => ({
            ...sampleTriage,
            triage: {
              ...sampleTriage.triage,
              blockers_to_clear: [
                { id: "bead-3", title: "Blocker", score: 0.5 },
              ],
            },
          }),
        }),
      ),
    );

    const res = await app.request("/beads/blocked");
    expect(res.status).toBe(200);
    const data = await res.json();
    // Canonical envelope format
    expect(data.object).toBe("blockers");
    expect(data.data.beads[0].id).toBe("bead-3");
    expect(data.requestId).toBeDefined();
  });

  test("GET /beads/blocked respects limit", async () => {
    const app = new Hono();
    app.route(
      "/beads",
      createBeadsRoutes(
        createMockService({
          getTriage: async () => ({
            ...sampleTriage,
            triage: {
              ...sampleTriage.triage,
              blockers_to_clear: [
                { id: "bead-3", title: "Blocker", score: 0.5 },
                { id: "bead-5", title: "Blocker2", score: 0.4 },
              ],
            },
          }),
        }),
      ),
    );

    const res = await app.request("/beads/blocked?limit=1");
    expect(res.status).toBe(200);
    const data = await res.json();
    // Canonical envelope format
    expect(data.object).toBe("blockers");
    expect(data.data.beads).toHaveLength(1);
    expect(data.requestId).toBeDefined();
  });

  test("GET /beads/triage maps BV errors", async () => {
    const app = new Hono();
    app.route(
      "/beads",
      createBeadsRoutes(
        createMockService({
          getTriage: async () => {
            throw new BvClientError("command_failed", "boom", {
              exitCode: 1,
            });
          },
        }),
      ),
    );

    const res = await app.request("/beads/triage");
    expect(res.status).toBe(503);
    const data = await res.json();
    expect(data.error.code).toBe("SYSTEM_UNAVAILABLE");
  });

  test("GET /beads/insights returns insights", async () => {
    const app = new Hono();
    app.route("/beads", createBeadsRoutes(createMockService()));

    const res = await app.request("/beads/insights");
    expect(res.status).toBe(200);
    const data = await res.json();
    // Canonical envelope format
    expect(data.object).toBe("insights");
    expect(data.data.data_hash).toBe("hash");
    expect(data.requestId).toBeDefined();
  });

  test("GET /beads/plan returns plan", async () => {
    const app = new Hono();
    app.route("/beads", createBeadsRoutes(createMockService()));

    const res = await app.request("/beads/plan");
    expect(res.status).toBe(200);
    const data = await res.json();
    // Canonical envelope format
    expect(data.object).toBe("plan");
    expect(data.data.data_hash).toBe("hash");
    expect(data.requestId).toBeDefined();
  });

  test("POST /beads/sync returns ok on success", async () => {
    const app = new Hono();
    app.route("/beads", createBeadsRoutes(createMockService()));

    const res = await app.request("/beads/sync", { method: "POST" });
    expect(res.status).toBe(200);
    const data = await res.json();
    // Canonical envelope format
    expect(data.object).toBe("sync_result");
    expect(data.data.status).toBe("ok");
    expect(data.requestId).toBeDefined();
  });

  test("POST /beads/sync maps BR errors", async () => {
    const app = new Hono();
    app.route(
      "/beads",
      createBeadsRoutes(
        createMockService({
          sync: async () => {
            throw new BrClientError("command_failed", "sync failed", {
              exitCode: 1,
            });
          },
        }),
      ),
    );

    const res = await app.request("/beads/sync", { method: "POST" });
    expect(res.status).toBe(503);
    const data = await res.json();
    expect(data.error.code).toBe("SYSTEM_UNAVAILABLE");
  });

  // ==========================================================================
  // BR CRUD Endpoint Tests
  // ==========================================================================

  test("GET /beads returns list of beads", async () => {
    const app = new Hono();
    app.route(
      "/beads",
      createBeadsRoutes(
        createMockService({
          list: async () => [sampleIssue, { ...sampleIssue, id: "bd-5678" }],
        }),
      ),
    );

    const res = await app.request("/beads");
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.object).toBe("beads");
    expect(data.data.beads).toHaveLength(2);
    expect(data.data.count).toBe(2);
  });

  test("GET /beads/:id returns single bead", async () => {
    const app = new Hono();
    app.route(
      "/beads",
      createBeadsRoutes(
        createMockService({
          show: async (id) => (id === "bd-1234" ? [sampleIssue] : []),
        }),
      ),
    );

    const res = await app.request("/beads/bd-1234");
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.object).toBe("bead");
    expect(data.data.id).toBe("bd-1234");
  });

  test("GET /beads/:id returns 404 for missing bead", async () => {
    const app = new Hono();
    app.route(
      "/beads",
      createBeadsRoutes(
        createMockService({
          show: async () => [],
        }),
      ),
    );

    const res = await app.request("/beads/bd-missing");
    expect(res.status).toBe(404);
    const data = await res.json();
    expect(data.error.code).toBe("BEAD_NOT_FOUND");
  });

  test("POST /beads creates a new bead", async () => {
    const createdIssue = { ...sampleIssue, title: "New bead" };
    const app = new Hono();
    app.route(
      "/beads",
      createBeadsRoutes(
        createMockService({
          create: async () => createdIssue,
        }),
      ),
    );

    const res = await app.request("/beads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "New bead", type: "task" }),
    });
    expect(res.status).toBe(201);
    const data = await res.json();
    expect(data.object).toBe("bead");
    expect(data.data.title).toBe("New bead");
  });

  test("PATCH /beads/:id updates a bead", async () => {
    const updatedIssue = { ...sampleIssue, title: "Updated title" };
    const app = new Hono();
    app.route(
      "/beads",
      createBeadsRoutes(
        createMockService({
          update: async () => [updatedIssue],
        }),
      ),
    );

    const res = await app.request("/beads/bd-1234", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Updated title" }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.object).toBe("bead");
    expect(data.data.title).toBe("Updated title");
  });

  test("DELETE /beads/:id closes a bead", async () => {
    const closedIssue = { ...sampleIssue, status: "closed" };
    const app = new Hono();
    app.route(
      "/beads",
      createBeadsRoutes(
        createMockService({
          close: async () => [closedIssue],
        }),
      ),
    );

    const res = await app.request("/beads/bd-1234", { method: "DELETE" });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.object).toBe("bead");
    expect(data.data.status).toBe("closed");
  });

  test("POST /beads/:id/claim claims a bead", async () => {
    const claimedIssue = { ...sampleIssue, status: "in_progress" };
    const app = new Hono();
    app.route(
      "/beads",
      createBeadsRoutes(
        createMockService({
          update: async (_id, input) => (input.claim ? [claimedIssue] : []),
        }),
      ),
    );

    const res = await app.request("/beads/bd-1234/claim", { method: "POST" });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.object).toBe("bead");
    expect(data.data.status).toBe("in_progress");
  });

  test("GET /beads/sync/status returns sync status", async () => {
    const app = new Hono();
    app.route("/beads", createBeadsRoutes(createMockService()));

    const res = await app.request("/beads/sync/status");
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.object).toBe("sync_status");
    expect(data.data.status).toBe("ok");
  });

  test("GET /beads/list/ready returns ready beads", async () => {
    const readyIssue = { ...sampleIssue, status: "open" };
    const app = new Hono();
    app.route(
      "/beads",
      createBeadsRoutes(
        createMockService({
          ready: async () => [readyIssue],
        }),
      ),
    );

    const res = await app.request("/beads/list/ready");
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.object).toBe("beads");
    expect(data.data.beads).toHaveLength(1);
  });
});
