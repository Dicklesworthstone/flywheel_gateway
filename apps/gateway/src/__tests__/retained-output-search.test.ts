import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { db, sqlite, wsChannelConfig } from "../db";
import app from "../index";
import { cleanupOutputBuffer, pushOutput } from "../services/output.service";
import { getHub } from "../ws/hub";

interface SearchPage {
  data: Array<{
    id: string;
    agentId: string;
    snippet: string;
    timestamp: string;
    isError: boolean;
    type?: string;
    streamType?: string;
  }>;
  hasMore: boolean;
  nextCursor?: string;
}

function searchPath(params: Record<string, string>): string {
  return `/search/outputs/stream?${new URLSearchParams(params)}`;
}

async function search(params: Record<string, string>): Promise<SearchPage> {
  const response = await app.request(searchPath(params));
  expect(response.status).toBe(200);
  return response.json();
}

describe("global retained output search", () => {
  let previousEnv: Record<string, string | undefined>;
  beforeEach(() => {
    previousEnv = {};
    for (const name of [
      "GATEWAY_ADMIN_KEY",
      "JWT_SECRET",
      "WS_EVENT_LOG_ENABLED",
    ]) {
      previousEnv[name] = process.env[name];
      delete process.env[name];
    }
  });
  afterEach(() => {
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  test("searches real output across agents with authoritative identity, literal matching and stable snapshot pages", async () => {
    const q = `global_${crypto.randomUUID()}_%`;
    const firstAgent = `first-${crypto.randomUUID()}`;
    const secondAgent = `second-${crypto.randomUUID()}`;
    pushOutput(firstAgent, "text", `oldest ${q}`);
    pushOutput(secondAgent, "tool_result", { output: `middle ${q}` });
    getHub().publish(
      { type: "agent:output", agentId: firstAgent },
      "output.chunk",
      {
        agentId: "spoofed-agent",
        content: `${"x".repeat(600)} newest ${q}`,
        type: "error",
        streamType: "stderr",
      },
    );
    pushOutput(secondAgent, "text", q.replace("_%", "XX"));
    getHub().publish(
      { type: "agent:state", agentId: firstAgent },
      "state.change",
      { content: q },
    );
    const malformed = getHub().publish(
      { type: "agent:output", agentId: firstAgent },
      "output.chunk",
      { content: q },
    );
    sqlite.run("UPDATE ws_event_log SET payload = ? WHERE id = ?", [
      "{invalid JSON",
      malformed.id,
    ]);

    const first = await search({ q: q.toUpperCase(), limit: "1" });
    expect(first.data).toHaveLength(1);
    expect(first.data[0]).toMatchObject({
      agentId: firstAgent,
      type: "error",
      streamType: "stderr",
      isError: true,
    });
    expect(first.data[0]?.snippet).toContain(`newest ${q}`);
    expect(first.data[0]?.snippet.length).toBeLessThanOrEqual(240);
    expect(first.hasMore).toBe(true);

    pushOutput(secondAgent, "text", `inserted after snapshot ${q}`);
    cleanupOutputBuffer(firstAgent);
    cleanupOutputBuffer(secondAgent);
    const next = await search({ q, limit: "20", cursor: first.nextCursor! });
    expect(next.data.map((hit) => hit.agentId)).toEqual([
      secondAgent,
      firstAgent,
    ]);
    expect(next.data.map((hit) => hit.snippet)).toEqual([
      JSON.stringify({ output: `middle ${q}` }),
      `oldest ${q}`,
    ]);
    expect(next.hasMore).toBe(false);
    expect(
      new Set([...first.data, ...next.data].map((hit) => hit.id)).size,
    ).toBe(3);
  });

  test("rejects a cursor when retention deletes and SQLite reuses its snapshot boundary", async () => {
    const q = `reused-boundary-${crypto.randomUUID()}`;
    const agentId = `boundary-agent-${crypto.randomUUID()}`;
    pushOutput(agentId, "text", `older ${q}`);
    pushOutput(agentId, "text", `newer ${q}`);
    const first = await search({ q, limit: "1" });
    expect(first.hasMore).toBe(true);
    const boundary = sqlite
      .query<{ position: number; id: string }, []>(
        "SELECT rowid AS position, id FROM ws_event_log ORDER BY rowid DESC LIMIT 1",
      )
      .get()!;
    sqlite.run("DELETE FROM ws_event_log WHERE id = ?", [boundary.id]);
    pushOutput(agentId, "text", `replacement ${q}`);
    const replacement = sqlite
      .query<{ id: string }, [number]>(
        "SELECT id FROM ws_event_log WHERE rowid = ?",
      )
      .get(boundary.position)!;
    expect(replacement.id).not.toBe(boundary.id);
    expect(
      (
        await app.request(
          searchPath({ q, limit: "1", cursor: first.nextCursor! }),
        )
      ).status,
    ).toBe(400);
    expect((await search({ q })).data.map((hit) => hit.snippet)).toEqual([
      `replacement ${q}`,
      `older ${q}`,
    ]);
  });

  test("honors current wildcard privacy policies and retention without hiding older visible pages", async () => {
    const q = `privacy-${crypto.randomUUID()}`;
    const visible = `${q}-visible`;
    const disabled = `${q}-disabled`;
    const expired = `${q}-expired`;
    pushOutput(visible, "text", `oldest ${q}`);
    pushOutput(visible, "text", `second ${q}`);
    for (let index = 0; index < 125; index++) {
      pushOutput(disabled, "text", `private ${index} ${q}`);
    }
    pushOutput(expired, "text", `expired ${q}`);
    db.insert(wsChannelConfig)
      .values({
        id: crypto.randomUUID(),
        channelPattern: `agent:output:${q}*`,
        persistEvents: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .run();
    db.insert(wsChannelConfig)
      .values({
        id: crypto.randomUUID(),
        channelPattern: `agent:output:${visible}`,
        persistEvents: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .run();
    db.insert(wsChannelConfig)
      .values({
        id: crypto.randomUUID(),
        channelPattern: `agent:output:${expired}`,
        persistEvents: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .run();
    sqlite.run(
      "UPDATE ws_event_log SET expires_at = unixepoch() - 1 WHERE channel = ?",
      [`agent:output:${expired}`],
    );

    const first = await search({ q, limit: "1" });
    expect(first.data.map((hit) => hit.snippet)).toEqual([`second ${q}`]);
    expect(first.hasMore).toBe(true);
    const next = await search({ q, limit: "1", cursor: first.nextCursor! });
    expect(next.data.map((hit) => hit.snippet)).toEqual([`oldest ${q}`]);
    expect(next.hasMore).toBe(false);
    expect((await search({ q, agentId: disabled })).data).toEqual([]);

    process.env["WS_EVENT_LOG_ENABLED"] = "off";
    expect((await search({ q })).data).toEqual([]);
    process.env["WS_EVENT_LOG_ENABLED"] = "true";
    sqlite.run(
      "UPDATE ws_channel_config SET persist_events = 0 WHERE channel_pattern = ?",
      [`agent:output:${visible}`],
    );
    expect((await search({ q, cursor: first.nextCursor! })).data).toEqual([]);
  });

  test("filters by agent, errors and inclusive timestamps and rejects cursor reuse across filters", async () => {
    const q = `filters-${crypto.randomUUID()}`;
    const firstAgent = `${q}-first`;
    const secondAgent = `${q}-second`;
    const from = "2026-01-01T12:00:00Z";
    const to = "2026-01-01T13:00:00Z";
    const emit = (
      agentId: string,
      time: string,
      type: string,
      streamType: string,
    ) => {
      const message = getHub().publish(
        { type: "agent:output", agentId },
        "output.chunk",
        {
          content: `${time} ${q}`,
          type,
          streamType,
        },
      );
      sqlite.run(
        "UPDATE ws_event_log SET created_at = ?, expires_at = NULL WHERE id = ?",
        [Date.parse(time) / 1000, message.id],
      );
    };
    emit(firstAgent, "2026-01-01T11:59:59Z", "error", "stderr");
    emit(firstAgent, from, "error", "stdout");
    emit(firstAgent, to, "text", "stderr");
    emit(secondAgent, to, "error", "stderr");
    emit(firstAgent, to, "text", "stdout");
    emit(firstAgent, "2026-01-01T13:00:01Z", "error", "stderr");
    const params = {
      q,
      agentId: firstAgent,
      errorsOnly: "true",
      from,
      to,
      limit: "1",
    };
    const first = await search(params);
    expect(first.data.map((hit) => hit.timestamp)).toEqual([
      new Date(to).toISOString(),
    ]);
    expect(first.data[0]?.isError).toBe(true);
    const next = await search({ ...params, cursor: first.nextCursor! });
    expect(next.data.map((hit) => hit.timestamp)).toEqual([
      new Date(from).toISOString(),
    ]);
    expect(next.hasMore).toBe(false);

    for (const change of [
      { q: "different" },
      { agentId: secondAgent },
      { errorsOnly: "false" },
      { from: "2026-01-01T11:00:00Z" },
      { to: "2026-01-01T14:00:00Z" },
    ]) {
      expect(
        (
          await app.request(
            searchPath({ ...params, ...change, cursor: first.nextCursor! }),
          )
        ).status,
      ).toBe(400);
    }
    for (const invalid of [
      { q: " " },
      { errorsOnly: "yes" },
      { from: "not-a-date" },
      { from: to, to: from },
      { limit: "101" },
      { cursor: "bad-cursor" },
    ]) {
      expect(
        (await app.request(searchPath({ ...params, ...invalid }))).status,
      ).toBe(400);
    }

    pushOutput(firstAgent, "text", `Ä ${q}`);
    pushOutput(firstAgent, "text", `Ä ${q}`);
    const unicode = await search({ q: `Ä ${q}`, limit: "1" });
    expect(
      (
        await app.request(
          searchPath({ q: `ä ${q}`, cursor: unicode.nextCursor! }),
        )
      ).status,
    ).toBe(400);
  });

  test("keeps global search behind admin authentication", async () => {
    const q = `auth-${crypto.randomUUID()}`;
    pushOutput(q, "text", q);
    process.env["GATEWAY_ADMIN_KEY"] = "output-search-test-admin";
    process.env["JWT_SECRET"] = "output-search-test-secret";
    const path = searchPath({ q });
    expect((await app.request(path)).status).toBe(401);
    const payload = [
      Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString(
        "base64url",
      ),
      Buffer.from(
        JSON.stringify({
          sub: "regular-user",
          exp: Math.floor(Date.now() / 1000) + 60,
        }),
      ).toString("base64url"),
    ].join(".");
    const token = `${payload}.${createHmac("sha256", process.env["JWT_SECRET"]!).update(payload).digest("base64url")}`;
    expect(
      (
        await app.request(path, {
          headers: { Authorization: `Bearer ${token}` },
        })
      ).status,
    ).toBe(403);
    const authorized = await app.request(path, {
      headers: { Authorization: "Bearer output-search-test-admin" },
    });
    expect(authorized.status).toBe(200);
    expect(((await authorized.json()) as SearchPage).data[0]?.agentId).toBe(q);
  });
});

test("retained output and opaque pagination survive an actual gateway process restart", async () => {
  const database = join(
    mkdtempSync(join(tmpdir(), "flywheel-output-search-")),
    "gateway.db",
  );
  const moduleUrl = (path: string) => new URL(path, import.meta.url).href;
  const run = async (scenario: string) => {
    const child = Bun.spawn(
      [
        process.execPath,
        "--smol",
        "--eval",
        `
      import assert from "node:assert/strict";
      const { sqlite } = await import(${JSON.stringify(moduleUrl("../db/connection.ts"))});
      const { pushOutput } = await import(${JSON.stringify(moduleUrl("../services/output.service.ts"))});
      const { searchRetainedOutput, StreamSearchQuery } = await import(${JSON.stringify(moduleUrl("../services/retained-output-search.ts"))});
      const search = (input) => searchRetainedOutput(StreamSearchQuery.parse(input));
      ${scenario}
      sqlite.close();
    `,
      ],
      {
        cwd: fileURLToPath(new URL("../../../../", import.meta.url)),
        env: {
          ...process.env,
          NODE_ENV: "test",
          LOG_LEVEL: "silent",
          DB_FILE_NAME: database,
          WS_EVENT_LOG_ENABLED: "true",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    return stdout.trim();
  };
  const cursor = await run(`
    pushOutput("persisted-first", "text", "first durable-search");
    pushOutput("persisted-second", "error", "second durable-search", "stderr");
    const page = search({ q: "durable-search", limit: 1 });
    assert.equal(page.hits[0].agentId, "persisted-second");
    assert.equal(page.hasMore, true);
    console.log(page.nextCursor);
  `);
  await run(`
    pushOutput("persisted-third", "text", "new durable-search");
    const page = search({ q: "durable-search", cursor: ${JSON.stringify(cursor)} });
    assert.deepEqual(page.hits.map(hit => hit.agentId), ["persisted-first"]);
    assert.equal(page.hasMore, false);
    assert.equal(search({ q: "durable-search" }).hits.length, 3);
  `);
});
