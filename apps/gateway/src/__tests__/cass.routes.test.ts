import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { type CassClient, CassClientError } from "@flywheel/flywheel-clients";
import { Hono } from "hono";
import { cass } from "../routes/cass";
import { getCassClient, initCassService } from "../services/cass.service";
import { resetBreaker } from "../services/circuit-breaker.service";

const originalAdminKey = process.env["GATEWAY_ADMIN_KEY"];
const originalJwtSecret = process.env["JWT_SECRET"];

const search = mock<CassClient["search"]>(async (query, options) => ({
  query,
  count: 1,
  total_matches: 8,
  offset: options?.offset ?? 0,
  limit: options?.limit ?? 20,
  hits_clamped: true,
  hits: [
    {
      agent: "claude_code",
      source_path: "/sessions/task.jsonl",
      line_number: 12,
      snippet: "A prior solution",
      workspace: "/work/project",
    },
  ],
}));

const view = mock<CassClient["view"]>(async (path, options) => ({
  path,
  line_number: options.line,
  content: "Matched session line",
  context_before: ["Previous line"],
  context_after: ["Following line"],
  role: "assistant",
  agent: "claude_code",
}));

const expand = mock<CassClient["expand"]>(async (path, options) => ({
  path,
  target_line: options.line,
  messages: [
    {
      line_number: options.line - 1,
      role: "user",
      content: "Earlier question",
    },
    {
      line_number: options.line,
      role: "assistant",
      content: "Complete answer",
      timestamp: 1234,
    },
  ],
  total_messages: 12,
}));

function app(admin = true) {
  const router = new Hono();
  router.use("*", async (context, next) => {
    context.set("auth", { isAdmin: admin });
    await next();
  });
  return router.route("/api/cass", cass);
}

beforeEach(() => {
  process.env["GATEWAY_ADMIN_KEY"] = "cass-test-admin-key";
  delete process.env["JWT_SECRET"];
  initCassService();
  resetBreaker("cass");
  const client = getCassClient();
  if (!client) throw new Error("CASS client was not initialized");
  client.search = search;
  client.view = view;
  client.expand = expand;
  client.health = async () => ({ healthy: true, latency_ms: 5 });
  search.mockClear();
  view.mockClear();
  expand.mockClear();
});

afterAll(() => {
  initCassService({ enabled: false });
  resetBreaker("cass");
  if (originalAdminKey === undefined) delete process.env["GATEWAY_ADMIN_KEY"];
  else process.env["GATEWAY_ADMIN_KEY"] = originalAdminKey;
  if (originalJwtSecret === undefined) delete process.env["JWT_SECRET"];
  else process.env["JWT_SECRET"] = originalJwtSecret;
});

describe("CASS mounted search and session routes", () => {
  test.each([
    "/home/operator/session.jsonl",
    "/sessions/a project/你好 #1.jsonl",
    "/sessions/100% complete/literal%2Fname.jsonl",
  ])("views an encoded source path exactly once: %s", async (path) => {
    const response = await app().request(
      `/api/cass/view/${encodeURIComponent(path)}?line=12&context=10`,
    );
    expect(response.status).toBe(200);
    expect(view).toHaveBeenCalledWith(path, { line: 12, context: 10 });
    const body = await response.json();
    expect(body.data).toMatchObject({
      path,
      file: path,
      lineNumber: 12,
      startLine: 11,
      endLine: 13,
      lines: [
        { line: 11, content: "Previous line" },
        { line: 12, content: "Matched session line" },
        { line: 13, content: "Following line" },
      ],
    });
  });

  test("expands the original source path and preserves conversation metadata", async () => {
    const path = "/sessions/literal%2Fvalue and spaces.jsonl";
    const response = await app().request(
      `/api/cass/expand/${encodeURIComponent(path)}?line=12&context=0`,
    );
    expect(response.status).toBe(200);
    expect(expand).toHaveBeenCalledWith(path, { line: 12, context: 0 });
    const body = await response.json();
    expect(body.data).toMatchObject({
      path,
      targetLine: 12,
      totalMessages: 12,
      messages: [
        { lineNumber: 11, role: "user", content: "Earlier question" },
        {
          lineNumber: 12,
          role: "assistant",
          content: "Complete answer",
          timestamp: 1234,
        },
      ],
    });
  });

  test.each([
    "line=0",
    "line=-1",
    "line=1.5",
    "line=2&context=-1",
    "context=3",
  ])("rejects invalid line/context before invoking CASS: %s", async (query) => {
    for (const endpoint of ["view", "expand"]) {
      const response = await app().request(
        `/api/cass/${endpoint}/%2Fsessions%2Ftest.jsonl?${query}`,
      );
      expect(response.status).toBe(400);
    }
    expect(view).not.toHaveBeenCalled();
    expect(expand).not.toHaveBeenCalled();
  });

  test("rejects embedded nulls without invoking a command", async () => {
    const response = await app().request(
      "/api/cass/view/%2Fsessions%2Fa%00b?line=1",
    );
    expect(response.status).toBe(400);
    expect(view).not.toHaveBeenCalled();
  });

  test("preserves admin authorization on session contents and search", async () => {
    for (const path of [
      "/api/cass/search?q=private",
      "/api/cass/view/%2Fsessions%2Fprivate.jsonl?line=1",
      "/api/cass/expand/%2Fsessions%2Fprivate.jsonl?line=1",
    ]) {
      const unauthenticated = new Hono().route("/api/cass", cass);
      expect((await unauthenticated.request(path)).status).toBe(401);
      expect((await app(false).request(path)).status).toBe(403);
    }
    expect(search).not.toHaveBeenCalled();
    expect(view).not.toHaveBeenCalled();
    expect(expand).not.toHaveBeenCalled();
  });

  test("forwards the exact submitted filters and returns page metadata", async () => {
    const params = new URLSearchParams({
      q: "  migration lock  ",
      mode: "hybrid",
      limit: "2",
      offset: "4",
      agent: " claude_code ",
      workspace: " /work/project ",
      since: "2026-10-01T00:00:00.000Z",
      until: "2026-10-31T23:59:59.999Z",
      highlight: "false",
    });
    const response = await app().request(`/api/cass/search?${params}`);
    expect(response.status).toBe(200);
    expect(search).toHaveBeenCalledWith("migration lock", {
      mode: "hybrid",
      limit: 2,
      offset: 4,
      agent: "claude_code",
      workspace: "/work/project",
      since: "2026-10-01T00:00:00.000Z",
      until: "2026-10-31T23:59:59.999Z",
      highlight: false,
    });
    const body = await response.json();
    expect(body.data).toMatchObject({
      offset: 4,
      limit: 2,
      totalMatches: 8,
      hitsClamped: true,
      results: [
        {
          file: "/sessions/task.jsonl",
          line: 12,
          content: "A prior solution",
          workspace: "/work/project",
        },
      ],
    });
  });

  test.each([
    { q: " " },
    { q: "task", offset: "-1" },
    { q: "task", limit: "101" },
    { q: "task", since: "not-a-date" },
    { q: "task", since: "2026-02-30" },
    { q: "task", since: "2026-11-02", until: "2026-11-01" },
  ])("rejects invalid search criteria before invoking CASS: %j", async (query) => {
    const response = await app().request(
      `/api/cass/search?${new URLSearchParams(Object.entries(query))}`,
    );
    expect(response.status).toBe(400);
    expect(search).not.toHaveBeenCalled();
  });

  test("accepts date-only bounds and a relative day filter", async () => {
    const response = await app().request(
      "/api/cass/search?q=task&since=2026-11-01&until=2026-11-02&days=30&offset=0",
    );
    expect(response.status).toBe(200);
    expect(search).toHaveBeenCalledWith("task", {
      since: "2026-11-01",
      until: "2026-11-02",
      days: 30,
      offset: 0,
    });
  });

  test("reports unavailable session reads as failures", async () => {
    expand.mockRejectedValueOnce(
      new CassClientError("unavailable", "CASS is not installed"),
    );
    const response = await app().request(
      "/api/cass/expand/%2Fsessions%2Ftest.jsonl?line=12",
    );
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body.error.message).toBe("CASS is not available");
  });

  test("preserves degraded health data with its 503 status", async () => {
    const client = getCassClient();
    if (!client) throw new Error("Missing CASS client");
    client.health = async () => ({ healthy: false, latency_ms: 8 });
    const response = await app().request("/api/cass/health");
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body.data).toMatchObject({
      available: true,
      healthy: false,
      latencyMs: 8,
    });
  });
});
