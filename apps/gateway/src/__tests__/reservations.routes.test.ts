import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

// Mock the logger with child method
const mockLogger = {
  info: () => {},
  error: () => {},
  warn: () => {},
  debug: () => {},
  child: () => mockLogger,
};

mock.module("../services/logger", () => ({
  logger: mockLogger,
}));

afterAll(() => {
  mock.restore();
});

import { Hono } from "hono";
import { sqlite } from "../db";
import type { AuthContext } from "../middleware/auth";
import { conflicts } from "../routes/conflicts";
import { reservations } from "../routes/reservations";
import { _evictConflictCacheForTesting } from "../services/conflict.service";
import { clearResolutionState } from "../services/conflict-resolution.service";
import {
  _clearAllReservations,
  _evictReservationCacheForTesting,
  stopCleanupJob,
} from "../services/reservation.service";

function createTestApp() {
  const app = new Hono();
  app.route("/reservations", reservations);
  app.route("/conflicts", conflicts);
  return app;
}

beforeEach(() => {
  _clearAllReservations();
  clearResolutionState();
  stopCleanupJob();
});

afterEach(() => {
  _clearAllReservations();
  clearResolutionState();
  stopCleanupJob();
});

describe("reservations routes", () => {
  test("GET /reservations/conflicts lists conflicts", async () => {
    const app = createTestApp();

    const first = await app.request("/reservations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["src/**/*.ts"],
        mode: "exclusive",
      }),
    });
    expect(first.status).toBe(201);

    const second = await app.request("/reservations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        projectId: "project-1",
        agentId: "agent-2",
        patterns: ["src/index.ts"],
        mode: "exclusive",
      }),
    });
    expect(second.status).toBe(409);

    const res = await app.request(
      "/reservations/conflicts?projectId=project-1&status=open",
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    // Canonical envelope format - list response
    expect(data.object).toBe("list");
    expect(data.data).toHaveLength(1);
    expect(data.data[0]?.status).toBe("open");
    expect(data.requestId).toBeDefined();
  });

  test("POST /reservations/conflicts/:id/resolve resolves conflict", async () => {
    const app = createTestApp();

    await app.request("/reservations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        projectId: "project-1",
        agentId: "agent-1",
        patterns: ["src/**/*.ts"],
        mode: "exclusive",
      }),
    });

    await app.request("/reservations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        projectId: "project-1",
        agentId: "agent-2",
        patterns: ["src/index.ts"],
        mode: "exclusive",
      }),
    });

    const listRes = await app.request(
      "/reservations/conflicts?projectId=project-1",
    );
    const listData = await listRes.json();
    // Canonical envelope format - list response
    const conflictId = listData.data[0]?.conflictId;
    expect(conflictId).toBeDefined();
    if (!conflictId) {
      throw new Error("Expected conflict id");
    }

    const resolveRes = await app.request(
      `/reservations/conflicts/${conflictId}/resolve`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ resolvedBy: "agent-2", reason: "manual" }),
      },
    );
    expect(resolveRes.status).toBe(200);

    const resolvedList = await app.request(
      "/reservations/conflicts?projectId=project-1&status=resolved",
    );
    const resolvedData = await resolvedList.json();
    // Canonical envelope format - list response
    expect(resolvedData.object).toBe("list");
    expect(resolvedData.data).toHaveLength(1);
    expect(resolvedData.data[0]?.status).toBe("resolved");
  });

  test("POST /reservations/conflicts/:id/resolve returns 404 for unknown id", async () => {
    const app = createTestApp();
    const res = await app.request("/reservations/conflicts/unknown/resolve", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ resolvedBy: "agent-1", reason: "manual" }),
    });
    expect(res.status).toBe(404);
  });

  test("GET /reservations/conflicts validates query", async () => {
    const app = createTestApp();
    const res = await app.request("/reservations/conflicts");
    expect(res.status).toBe(400);
  });

  describe("durable coordination API", () => {
    async function seed(app: Pick<Hono, "request">, projectId = "project-1") {
      const post = (agentId: string) =>
        app.request("/reservations", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            projectId,
            agentId,
            patterns: ["src/**"],
            mode: "exclusive",
          }),
        });
      const created = await post("holder");
      expect(created.status).toBe(201);
      const reservationId = (await created.json()).data.reservation
        .id as string;
      expect((await post("waiting")).status).toBe(409);
      const listed = await app.request(
        `/reservations/conflicts?projectId=${projectId}`,
      );
      const conflictId = (await listed.json()).data[0].conflictId as string;
      return { reservationId, conflictId };
    }

    test("blocked lease requests appear in the conflict API and survive restart and release", async () => {
      const app = createTestApp();
      const { reservationId, conflictId } = await seed(app);
      _evictReservationCacheForTesting();
      _evictConflictCacheForTesting();
      const active = await app.request("/conflicts?projectId=project-1");
      expect(
        (await active.json()).data.map((row: { id: string }) => row.id),
      ).toEqual([conflictId]);
      const detail = await app.request(`/conflicts/${conflictId}`);
      expect(detail.status).toBe(200);
      expect((await detail.json()).data.involvedAgents).toEqual([
        "waiting",
        "holder",
      ]);
      const released = await app.request(`/reservations/${reservationId}`, {
        method: "DELETE",
        headers: { "X-Agent-Id": "holder" },
      });
      expect(released.status).toBe(204);
      _evictConflictCacheForTesting();
      const history = await app.request(
        "/conflicts/history?projectId=project-1&agentId=waiting",
      );
      expect((await history.json()).data).toMatchObject([
        {
          id: conflictId,
          resolution: {
            description: "reservation_released",
            resolvedBy: "holder",
          },
        },
      ]);
      const leaseHistory = await app.request(
        "/reservations/conflicts?projectId=project-1&status=resolved",
      );
      expect((await leaseHistory.json()).data[0].conflictId).toBe(conflictId);
    });

    test("preflight checks use actual persisted leases after cache eviction", async () => {
      const app = createTestApp();
      const { reservationId } = await seed(app);
      _evictReservationCacheForTesting();
      const check = () =>
        app.request("/conflicts/check/reservation", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            projectId: "project-1",
            requesterId: "third-agent",
            patterns: ["src/main.ts"],
            exclusive: true,
          }),
        });
      const blocked = await check();
      expect(blocked.status).toBe(200);
      const result = (await blocked.json()).data;
      expect(result.canProceed).toBe(false);
      expect(result.conflicts).toHaveLength(1);
      const detail = await app.request(`/conflicts/${result.conflicts[0].id}`);
      expect((await detail.json()).data.metadata.existingReservationId).toBe(
        reservationId,
      );
      const released = await app.request(`/reservations/${reservationId}`, {
        method: "DELETE",
        headers: { "X-Agent-Id": "holder" },
      });
      expect(released.status).toBe(204);
      const allowed = (await (await check()).json()).data;
      expect(allowed.canProceed).toBe(true);
      expect(allowed.conflicts).toEqual([]);
    });

    test("canonical conflict reads reconcile leases that expired while the gateway was offline", async () => {
      const app = createTestApp();
      const { reservationId, conflictId } = await seed(app);
      sqlite
        .query("UPDATE file_reservations SET expires_at = ? WHERE id = ?")
        .run(Date.now() - 1000, reservationId);
      _evictReservationCacheForTesting();
      _evictConflictCacheForTesting();
      const active = await app.request("/conflicts?projectId=project-1");
      expect((await active.json()).data).toEqual([]);
      const detail = await app.request(`/conflicts/${conflictId}`);
      expect((await detail.json()).data.resolution.description).toBe(
        "reservation_expired",
      );
    });

    test("suggestions reject mismatched conflict scope and expose a durable project-scoped audit", async () => {
      const app = createTestApp();
      const { conflictId } = await seed(app);
      const body = {
        projectId: "project-1",
        requestingAgentId: "waiting",
        holdingAgentId: "holder",
        contestedResources: [{ type: "pattern", path: "src/**" }],
      };
      const suggest = (input: object) =>
        app.request(`/conflicts/${conflictId}/suggest`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(input),
        });
      for (const forged of [
        { ...body, projectId: "other-project" },
        { ...body, requestingAgentId: "outsider" },
      ]) {
        const rejected = await suggest(forged);
        expect(rejected.status).toBe(400);
        expect((await rejected.json()).error.code).toBe(
          "CONFLICT_SCOPE_MISMATCH",
        );
      }
      const accepted = await suggest(body);
      expect(accepted.status).toBe(201);
      const suggestion = (await accepted.json()).data;
      expect(suggestion.autoResolutionEligible).toBe(false);
      expect(
        suggestion.recommendedStrategy.expectedOutcome.successProbability,
      ).toBeNull();
      const audit = await app.request(
        "/conflicts/resolution/audit?projectId=project-1",
      );
      expect(
        (await audit.json()).data.map(
          (row: { conflictId: string }) => row.conflictId,
        ),
      ).toEqual([conflictId]);
      const otherAudit = await app.request(
        "/conflicts/resolution/audit?projectId=other-project",
      );
      expect((await otherAudit.json()).data).toEqual([]);
      expect(
        (await app.request("/conflicts/resolution/audit?limit=-1")).status,
      ).toBe(400);
    });

    test("history is project and participant scoped and rejects invalid filters", async () => {
      const app = createTestApp();
      const first = await seed(app, "first-project");
      await seed(app, "second-project");
      const history = await app.request(
        "/conflicts/history?projectId=first-project&agentId=waiting",
      );
      expect(
        (await history.json()).data.map((row: { id: string }) => row.id),
      ).toEqual([first.conflictId]);
      const unrelated = await app.request(
        "/conflicts/history?projectId=first-project&agentId=outsider",
      );
      expect((await unrelated.json()).data).toEqual([]);
      for (const path of [
        "/conflicts?limit=-1",
        "/conflicts?limit=1abc",
        "/conflicts?severity=imaginary",
        "/conflicts/history?limit=0",
        "/conflicts/history?projectId=",
        "/conflicts/stats?projectId=",
      ]) {
        expect((await app.request(path)).status).toBe(400);
      }
    });

    test("manual decisions retain authenticated attribution and reject replacement", async () => {
      const app = new Hono<{ Variables: { auth: AuthContext } }>();
      app.use("*", async (c, next) => {
        c.set("auth", { userId: "operator", workspaceIds: [], isAdmin: true });
        await next();
      });
      app.route("/reservations", reservations);
      app.route("/conflicts", conflicts);
      const { conflictId } = await seed(app);
      const path = `/conflicts/${conflictId}/resolve`;
      const malformed = await app.request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{",
      });
      expect(malformed.status).toBe(400);
      const resolve = (description: string) =>
        app.request(path, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            type: "manual",
            description,
            resolvedBy: "spoofed-actor",
          }),
        });
      expect((await resolve(" ")).status).toBe(400);
      const accepted = await resolve("Agents agreed to work in sequence");
      expect(accepted.status).toBe(200);
      const receipt = (await accepted.json()).data.resolution;
      expect(receipt.resolvedBy).toBe("operator");
      expect((await resolve("Replace prior decision")).status).toBe(409);
      _evictConflictCacheForTesting();
      const recovered = await app.request(`/conflicts/${conflictId}`);
      expect((await recovered.json()).data.resolution).toEqual(receipt);
    });
  });

  // ==========================================================================
  // DELETE /reservations/:id Tests
  // ==========================================================================

  describe("DELETE /reservations/:id", () => {
    test("releases reservation with X-Agent-Id header", async () => {
      const app = createTestApp();

      // Create a reservation
      const createRes = await app.request("/reservations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectId: "project-1",
          agentId: "agent-1",
          patterns: ["src/**/*.ts"],
          mode: "exclusive",
        }),
      });
      expect(createRes.status).toBe(201);
      const createData = await createRes.json();
      const reservationId = createData.data.reservation.id;

      // Release with X-Agent-Id header
      const deleteRes = await app.request(`/reservations/${reservationId}`, {
        method: "DELETE",
        headers: { "X-Agent-Id": "agent-1" },
      });
      expect(deleteRes.status).toBe(204);
    });

    test("releases reservation with body (deprecated)", async () => {
      const app = createTestApp();

      // Create a reservation
      const createRes = await app.request("/reservations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectId: "project-1",
          agentId: "agent-1",
          patterns: ["src/**/*.ts"],
          mode: "exclusive",
        }),
      });
      expect(createRes.status).toBe(201);
      const createData = await createRes.json();
      const reservationId = createData.data.reservation.id;

      // Release with body (deprecated but still supported)
      const deleteRes = await app.request(`/reservations/${reservationId}`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agentId: "agent-1" }),
      });
      expect(deleteRes.status).toBe(204);
    });

    test("returns 400 without X-Agent-Id header or body", async () => {
      const app = createTestApp();

      // Create a reservation
      const createRes = await app.request("/reservations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectId: "project-1",
          agentId: "agent-1",
          patterns: ["src/**/*.ts"],
          mode: "exclusive",
        }),
      });
      expect(createRes.status).toBe(201);
      const createData = await createRes.json();
      const reservationId = createData.data.reservation.id;

      // Try to release without agent ID
      const deleteRes = await app.request(`/reservations/${reservationId}`, {
        method: "DELETE",
      });
      expect(deleteRes.status).toBe(400);
      const deleteData = await deleteRes.json();
      expect(deleteData.error.code).toBe("MISSING_AGENT_ID");
      expect(deleteData.error.hint).toBeDefined();
      expect(deleteData.error.example).toBeDefined();
    });

    test("returns 404 for non-existent reservation", async () => {
      const app = createTestApp();

      const deleteRes = await app.request("/reservations/rsv_nonexistent", {
        method: "DELETE",
        headers: { "X-Agent-Id": "agent-1" },
      });
      expect(deleteRes.status).toBe(404);
    });

    test("returns 403 when non-holder tries to release", async () => {
      const app = createTestApp();

      // Create a reservation
      const createRes = await app.request("/reservations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectId: "project-1",
          agentId: "agent-1",
          patterns: ["src/**/*.ts"],
          mode: "exclusive",
        }),
      });
      expect(createRes.status).toBe(201);
      const createData = await createRes.json();
      const reservationId = createData.data.reservation.id;

      // Try to release as different agent
      const deleteRes = await app.request(`/reservations/${reservationId}`, {
        method: "DELETE",
        headers: { "X-Agent-Id": "agent-2" },
      });
      expect(deleteRes.status).toBe(403);
    });
  });
});
