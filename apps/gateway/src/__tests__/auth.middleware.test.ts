import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHmac } from "node:crypto";
import { Hono } from "hono";
import { authMiddleware, requireAdminMiddleware } from "../middleware/auth";

const TEST_JWT_SECRET = "test-secret-please-change";
const TEST_ADMIN_KEY = "admin-test-key";

function createApp() {
  const app = new Hono();
  app.use("*", authMiddleware());
  app.get("/protected", (c) => c.text("ok"));
  return app;
}

function createAdminApp() {
  const app = new Hono();
  app.use("*", authMiddleware());
  app.use("*", requireAdminMiddleware());
  app.get("/admin", (c) => c.text("ok"));
  return app;
}

function createJwt(payload: Record<string, unknown>, secret: string) {
  const header = { alg: "HS256", typ: "JWT" };
  const headerB64 = Buffer.from(JSON.stringify(header)).toString("base64url");
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const data = `${headerB64}.${payloadB64}`;
  const signature = createHmac("sha256", secret)
    .update(data)
    .digest("base64url");
  return `${data}.${signature}`;
}

describe("authMiddleware", () => {
  beforeEach(() => {
    process.env["JWT_SECRET"] = TEST_JWT_SECRET;
    process.env["GATEWAY_ADMIN_KEY"] = TEST_ADMIN_KEY;
  });

  afterEach(() => {
    delete process.env["JWT_SECRET"];
    delete process.env["GATEWAY_ADMIN_KEY"];
  });

  it("allows requests when auth is disabled", async () => {
    delete process.env["JWT_SECRET"];
    delete process.env["GATEWAY_ADMIN_KEY"];
    const app = createApp();

    const res = await app.request("/protected");
    expect(res.status).toBe(200);
  });

  it("rejects missing auth when JWT secret is set", async () => {
    const app = createApp();
    const res = await app.request("/protected");
    expect(res.status).toBe(401);
  });

  it("accepts admin key bearer token", async () => {
    const app = createApp();
    const res = await app.request("/protected", {
      headers: { Authorization: `Bearer ${TEST_ADMIN_KEY}` },
    });
    expect(res.status).toBe(200);
  });

  it("accepts valid JWT bearer token", async () => {
    const app = createApp();
    const token = createJwt({ sub: "user-1" }, TEST_JWT_SECRET);
    const res = await app.request("/protected", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
  });


  it("does not exempt lookalike public route prefixes", async () => {
    const app = createApp();
    for (const path of ["/healthcheck", "/openapi-private", "/docs-secret", "/redocuments"]) {
      expect((await app.request(path)).status).toBe(401);
    }
    for (const path of ["/health", "/health/live", "/openapi", "/docs", "/redoc"]) {
      expect((await app.request(path)).status).not.toBe(401);
    }
  });

  it("rejects signed malformed payloads and invalid time claims", async () => {
    const app = createApp();
    for (const payload of [null, [], "hello", 123, { exp: "never" }, { nbf: "tomorrow" }, { iat: "yesterday" }, { exp: null }, { nbf: null }]) {
      const token = createJwt(payload as Record<string, unknown>, TEST_JWT_SECRET);
      const response = await app.request("/protected", {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(response.status).toBe(401);
    }
  });

  it("rejects expired JWT bearer token", async () => {
    const app = createApp();
    const now = Math.floor(Date.now() / 1000);
    const token = createJwt({ sub: "user-1", exp: now - 1 }, TEST_JWT_SECRET);
    const res = await app.request("/protected", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(401);
  });

  it("rejects non-admin JWT token for admin routes", async () => {
    const app = createAdminApp();
    const token = createJwt({ sub: "user-1" }, TEST_JWT_SECRET);
    const res = await app.request("/admin", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(403);
  });

  it("accepts admin JWT token for admin routes", async () => {
    const app = createAdminApp();
    const token = createJwt({ sub: "user-1", isAdmin: true }, TEST_JWT_SECRET);
    const res = await app.request("/admin", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
  });

  it("accepts admin key bearer token for admin routes", async () => {
    const app = createAdminApp();
    const res = await app.request("/admin", {
      headers: { Authorization: `Bearer ${TEST_ADMIN_KEY}` },
    });
    expect(res.status).toBe(200);
  });

  it("requires an agent operator to inspect or act on handoffs", async () => {
    const { handoffs } = await import("../routes/handoffs");
    const app = new Hono()
      .use("*", authMiddleware())
      .route("/handoffs", handoffs);
    const reader = createJwt(
      { sub: "reader", workspaceIds: ["workspace-a"] },
      TEST_JWT_SECRET,
    );

    for (const [method, path] of [
      ["GET", "/handoffs/example/context"],
      ["GET", "/handoffs/example"],
      ["GET", "/handoffs/example/audit"],
      ["GET", "/handoffs/broadcast/workspace-a"],
      ["POST", "/handoffs/example/accept"],
      ["POST", "/handoffs/example/cancel"],
      ["POST", "/handoffs"],
    ] as const) {
      const result = await app.request(path, {
        method,
        headers: { Authorization: `Bearer ${reader}` },
      });
      expect(result.status).toBe(403);
    }
    expect((await app.request("/handoffs/example/context")).status).toBe(401);
    const allowed = await app.request("/handoffs/stats", {
      headers: { Authorization: `Bearer ${TEST_ADMIN_KEY}` },
    });
    expect(allowed.status).toBe(200);
  });

  it("protects recorded prompts, exports and mutations with the agent operator boundary", async () => {
    const { history } = await import("../routes/history");
    const { agents, db, history: historyTable } = await import("../db");
    const { eq } = await import("drizzle-orm");
    const { createHistoryEntry, completeHistoryEntry, getHistoryEntry } =
      await import("../services/history.service");
    const agentId = `history-auth-${crypto.randomUUID()}`;
    await db.insert(agents).values({
      id: agentId,
      repoUrl: "/test/history-auth",
      task: "Verify prompt access",
      status: "idle",
      model: "test-model",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const entry = await createHistoryEntry(agentId, {
      prompt: "Operator-only execution prompt",
      promptTokens: 9,
    });
    await completeHistoryEntry(
      entry.id,
      {
        responseSummary: "Operator-only response",
        responseTokens: 4,
        outcome: "success",
      },
      25,
    );
    const historyApp = new Hono()
      .use("*", authMiddleware())
      .route("/history", history);
    const userToken = createJwt(
      {
        sub: "scoped-reader",
        workspaceIds: ["another-workspace"],
        exp: Math.floor(Date.now() / 1000) + 60,
      },
      TEST_JWT_SECRET,
    );

    try {
      const requests = [
        { method: "GET", path: `/history?agentId=${agentId}` },
        { method: "GET", path: `/history/${entry.id}` },
        { method: "GET", path: "/history/search?q=Operator-only" },
        { method: "GET", path: `/history/stats?agentId=${agentId}` },
        { method: "POST", path: `/history/${entry.id}/star` },
        { method: "POST", path: `/history/${entry.id}/replay` },
        {
          method: "POST",
          path: "/history/export",
          body: { format: "json", agentId },
        },
        {
          method: "DELETE",
          path: "/history/prune",
          body: { olderThanDays: 1 },
        },
      ];
      for (const request of requests) {
        const response = await historyApp.request(request.path, {
          method: request.method,
          headers: {
            Authorization: `Bearer ${userToken}`,
            "Content-Type": "application/json",
          },
          ...(request.body && { body: JSON.stringify(request.body) }),
        });
        expect(response.status).toBe(403);
        expect(await response.text()).not.toContain(entry.prompt);
      }
      const untouched = await getHistoryEntry(entry.id);
      expect(untouched?.starred).toBe(false);
      expect(untouched?.replayCount).toBe(0);
      expect((await historyApp.request(`/history/${entry.id}`)).status).toBe(
        401,
      );
      const bareRouter = new Hono().route("/history", history);
      expect(
        (
          await bareRouter.request(`/history/${entry.id}`, {
            headers: { Authorization: `Bearer ${TEST_ADMIN_KEY}` },
          })
        ).status,
      ).toBe(401);

      const headers = {
        Authorization: `Bearer ${TEST_ADMIN_KEY}`,
        "Content-Type": "application/json",
      };
      const visible = await historyApp.request(`/history/${entry.id}`, {
        headers,
      });
      expect(visible.status).toBe(200);
      expect((await visible.json()).data.prompt).toBe(entry.prompt);
      const exported = await historyApp.request("/history/export", {
        method: "POST",
        headers,
        body: JSON.stringify({ agentId, format: "json" }),
      });
      expect(exported.status).toBe(200);
      expect(await exported.text()).toContain(entry.prompt);
      const replay = await historyApp.request(`/history/${entry.id}/replay`, {
        method: "POST",
        headers,
      });
      // Operator access alone cannot dispatch a prompt without a confirmed target.
      expect(replay.status).toBe(400);
      expect((await replay.json()).data).toBeUndefined();
      expect((await getHistoryEntry(entry.id))?.replayCount).toBe(0);

      delete process.env["JWT_SECRET"];
      delete process.env["GATEWAY_ADMIN_KEY"];
      expect((await bareRouter.request(`/history/${entry.id}`)).status).toBe(
        200,
      );
    } finally {
      await db.delete(historyTable).where(eq(historyTable.agentId, agentId));
      await db.delete(agents).where(eq(agents.id, agentId));
    }
  });
});
