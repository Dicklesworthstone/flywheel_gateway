/**
 * Agent Session Replay and Timeline Tests (bd-67lwz)
 */

import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AgentTimelineStore,
  appendAgentTimelineEvent,
  clearAgentTimelineForTesting,
  exportAgentTimeline,
  getAgentTimelineEvent,
  pruneAgentTimelineEvents,
  queryAgentTimeline,
} from "../services/agent-timeline.service";

describe("Agent Session Replay and Timeline (bd-67lwz)", () => {
  beforeEach(() => {
    clearAgentTimelineForTesting();
  });

  test("normalizes and redacts sensitive secrets from summary and payload on append", () => {
    const ev = appendAgentTimelineEvent("agent-replay-1", {
      type: "tool.call",
      severity: "info",
      summary:
        "Executed curl with token ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD",
      correlationId: "corr-101",
      durationMs: 42,
      payload: {
        command:
          "curl -H 'Authorization: Bearer sk-ant-api03-secret12345678901234567890'",
        apiKey: "super-secret-value",
        password: "my-secret-password",
      },
    });

    expect(ev.summary).not.toContain(
      "ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD",
    );
    expect(JSON.stringify(ev.payload)).not.toContain("super-secret-value");
    expect(ev.payload["apiKey"]).toBe("super***lue");
    expect(ev.payload["password"]).toBe("[REMOVED]");

    const fetched = getAgentTimelineEvent("agent-replay-1", ev.id);
    expect(fetched?.id).toBe(ev.id);
  });

  test("supports cursor pagination (forward & backward) and filtering by type, severity, search, and time", () => {
    const t0 = 1_700_000_000_000;
    appendAgentTimelineEvent("agent-replay-2", {
      type: "agent.state",
      severity: "info",
      summary: "Agent spawned",
      timestamp: new Date(t0).toISOString(),
    });
    appendAgentTimelineEvent("agent-replay-2", {
      type: "tool.call",
      severity: "info",
      summary: "Running bun test",
      correlationId: "corr-xyz",
      timestamp: new Date(t0 + 1000).toISOString(),
    });
    appendAgentTimelineEvent("agent-replay-2", {
      type: "error",
      severity: "error",
      summary: "SQLite busy timeout",
      correlationId: "corr-xyz",
      timestamp: new Date(t0 + 2000).toISOString(),
    });
    appendAgentTimelineEvent("agent-replay-2", {
      type: "recovery.triggered",
      severity: "warning",
      summary: "Auto-recovery restarted agent",
      timestamp: new Date(t0 + 3000).toISOString(),
    });

    // Forward pagination page 1 (limit 2)
    const page1 = queryAgentTimeline("agent-replay-2", {
      limit: 2,
      direction: "forward",
    });
    expect(page1.events.length).toBe(2);
    expect(page1.hasMore).toBe(true);
    expect(page1.events[0]?.type).toBe("agent.state");
    expect(page1.events[1]?.type).toBe("tool.call");

    // Forward pagination page 2
    const page2 = queryAgentTimeline("agent-replay-2", {
      limit: 2,
      direction: "forward",
      cursor: Number(page1.nextCursor),
    });
    expect(page2.events.length).toBe(2);
    expect(page2.hasMore).toBe(false);
    expect(page2.events[0]?.type).toBe("error");
    expect(page2.events[1]?.type).toBe("recovery.triggered");

    // Backward pagination
    const backward = queryAgentTimeline("agent-replay-2", {
      limit: 2,
      direction: "backward",
    });
    expect(backward.events[0]?.type).toBe("recovery.triggered");
    expect(backward.events[1]?.type).toBe("error");

    // Filter by correlationId and search
    const filtered = queryAgentTimeline("agent-replay-2", {
      correlationId: "corr-xyz",
      search: "sqlite",
    });
    expect(filtered.events.length).toBe(1);
    expect(filtered.events[0]?.type).toBe("error");
  });

  test("prunes expired events by retention policy and exports JSON/CSV", () => {
    const now = Date.now();
    const tenDaysAgo = new Date(now - 10 * 24 * 60 * 60 * 1000).toISOString();
    const oneHourAgo = new Date(now - 60 * 60 * 1000).toISOString();

    appendAgentTimelineEvent("agent-replay-3", {
      type: "agent.state",
      severity: "info",
      summary: "Old session start",
      timestamp: tenDaysAgo,
    });
    appendAgentTimelineEvent("agent-replay-3", {
      type: "tool.result",
      severity: "info",
      summary: "Recent tool result",
      timestamp: oneHourAgo,
    });

    const pruned = pruneAgentTimelineEvents(7, now);
    expect(pruned).toBe(1);

    const remaining = queryAgentTimeline("agent-replay-3");
    expect(remaining.events.length).toBe(1);
    expect(remaining.events[0]?.summary).toBe("Recent tool result");

    const csvExport = exportAgentTimeline("agent-replay-3", "csv");
    expect(csvExport.contentType).toContain("text/csv");
    expect(csvExport.body).toContain("Recent tool result");
  });

  test("REST endpoints /agents/:agentId/timeline, /events/:eventId, and /timeline/export work end-to-end", async () => {
    const { default: app } = await import("../index");
    const postRes = await app.request("/agents/agent-rest-tl/timeline", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "mail.sent",
        severity: "info",
        summary: "Sent coordination message to peer agent",
        correlationId: "thread-42",
        payload: { recipient: "BlueLake" },
      }),
    });
    expect(postRes.status).toBe(201);
    const postBody = (await postRes.json()) as { data: { id: string } };
    const eventId = postBody.data.id;

    const listRes = await app.request(
      "/agents/agent-rest-tl/timeline?types=mail.sent",
    );
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      data: Array<{ id: string; summary: string }>;
    };
    expect(listBody.data.length).toBe(1);
    expect(listBody.data[0]?.id).toBe(eventId);

    const singleRes = await app.request(
      `/agents/agent-rest-tl/events/${eventId}`,
    );
    expect(singleRes.status).toBe(200);

    const exportRes = await app.request(
      "/agents/agent-rest-tl/timeline/export?format=json",
    );
    expect(exportRes.status).toBe(200);
    const exportedJson = (await exportRes.json()) as { totalEvents: number };
    expect(exportedJson.totalEvents).toBe(1);
  });

  test("exports the complete timeline beyond the API page limit and quotes every CSV field", () => {
    for (let i = 0; i < 513; i++) {
      appendAgentTimelineEvent("large-agent", {
        type: "text.delta",
        summary: `Output ${i}`,
        correlationId: 'request,"quoted"',
        payload: { chunk: i },
      });
    }
    const exported = JSON.parse(exportAgentTimeline("large-agent").body) as {
      totalEvents: number;
      events: Array<{ summary: string }>;
    };
    expect(exported.totalEvents).toBe(513);
    expect(exported.events.at(-1)?.summary).toBe("Output 512");
    const csv = exportAgentTimeline("large-agent", "csv").body;
    expect(csv.split("\n")).toHaveLength(514);
    expect(csv).toContain('"request,""quoted"""');
  });
});

describe("Durable agent timeline", () => {
  test("automatically bounds retained events and age without resetting sequence ownership", () => {
    const database = new Database(":memory:");
    try {
      const store = new AgentTimelineStore(database, {
        maxEvents: 3,
        maxAgeDays: 7,
        cleanupEvery: 2,
      });
      const peer = new AgentTimelineStore(database);
      const old = store.append("bounded", {
        type: "agent.state",
        summary: "Expired",
        timestamp: "2000-01-01T00:00:00Z",
      });
      const latest = [];
      for (let i = 0; i < 7; i++) {
        latest.push(
          store.append("bounded", {
            type: "text.delta",
            summary: `Recent ${i}`,
          }),
        );
      }
      expect(peer.get("bounded", old.id)).toBeUndefined();
      expect(peer.query("bounded").events.map((event) => event.id)).toEqual(
        latest.slice(-3).map((event) => event.id),
      );
      expect(
        store.append("bounded", { type: "agent.state", summary: "Next event" })
          .seq,
      ).toBeGreaterThan(latest.at(-1)!.seq);
    } finally {
      database.close();
    }
  });

  test("bounds large payloads explicitly after redaction", () => {
    const database = new Database(":memory:");
    try {
      const store = new AgentTimelineStore(database, { maxPayloadBytes: 1024 });
      const event = store.append("large-output", {
        type: "tool.result",
        summary: "Large response",
        payload: { password: "do-not-keep-this", output: "x".repeat(10_000) },
      });
      expect(event.payload["truncated"]).toBe(true);
      expect(event.payload["originalBytes"]).toBeGreaterThan(10_000);
      expect(
        Buffer.byteLength(JSON.stringify(event.payload)),
      ).toBeLessThanOrEqual(1024);
      expect(JSON.stringify(event)).not.toContain("do-not-keep-this");
    } finally {
      database.close();
    }
  });

  test("reopens existing history, shares writes across connections, and never reuses pruned cursors", () => {
    const path = join(
      mkdtempSync(join(tmpdir(), "flywheel-timeline-")),
      "timeline.db",
    );
    const firstDatabase = new Database(path);
    const first = new AgentTimelineStore(firstDatabase);
    const original = first.append("durable", {
      type: "tool.call",
      summary: "Original call",
      payload: { toolId: "stable-call", input: { path: "src/service.ts" } },
      timestamp: "2026-01-01T00:00:00Z",
    });
    firstDatabase.close();

    const database = new Database(path);
    const otherDatabase = new Database(path);
    try {
      const restarted = new AgentTimelineStore(database);
      const other = new AgentTimelineStore(otherDatabase);
      expect(restarted.get("durable", original.id)).toEqual(original);
      expect(restarted.get("different-agent", original.id)).toBeUndefined();
      expect(restarted.query("durable").events).toEqual([original]);
      const next = other.append("durable", {
        type: "tool.result",
        summary: "Call completed",
      });
      expect(next.seq).toBe(original.seq + 1);
      expect(
        restarted.query("durable", { cursor: original.seq }).events,
      ).toEqual([next]);
      const returned = restarted.get("durable", original.id)!;
      returned.payload["toolId"] = "mutated-by-reader";
      expect(other.get("durable", original.id)?.payload["toolId"]).toBe(
        "stable-call",
      );

      expect(restarted.prune(0, Date.now() + 60_000)).toBe(2);
      expect(other.query("durable").events).toHaveLength(0);
      const afterRetention = other.append("durable", {
        type: "agent.state",
        summary: "New work",
      });
      expect(afterRetention.seq).toBeGreaterThan(next.seq);
      expect(restarted.query("durable", { cursor: next.seq }).events).toEqual([
        afterRetention,
      ]);
    } finally {
      database.close();
      otherDatabase.close();
    }
  });

  test("repairs legacy sequence collisions without hiding events behind pagination cursors", () => {
    const database = new Database(":memory:");
    try {
      const initial = new AgentTimelineStore(database);
      const a = initial.append("legacy", {
        type: "agent.state",
        summary: "Before restart",
      });
      const b = initial.append("legacy", {
        type: "error",
        summary: "After old restart",
      });
      // Simulate rows persisted by the old implementation, whose counter restarted at one.
      database
        .query("UPDATE agent_timeline_events SET seq = ? WHERE id = ?")
        .run(a.seq, b.id);
      database.exec("DELETE FROM agent_timeline_sequence WHERE id = 1");
      const restarted = new AgentTimelineStore(database);
      const first = restarted.query("legacy", { limit: 1 });
      const second = restarted.query("legacy", {
        limit: 1,
        cursor: Number(first.nextCursor),
      });
      expect(first.events[0]?.id).toBe(a.id);
      expect(second.events[0]?.id).toBe(b.id);
      expect(second.events[0]!.seq).toBeGreaterThan(first.events[0]!.seq);
      expect(
        restarted.append("legacy", { type: "agent.state", summary: "Latest" })
          .seq,
      ).toBeGreaterThan(second.events[0]!.seq);
    } finally {
      database.close();
    }
  });

  test("filters persisted data with literal searches, canonical timestamps, and bounded pages", () => {
    const database = new Database(":memory:");
    try {
      const store = new AgentTimelineStore(database);
      const id = "agent' OR 1=1 --";
      const expected = store.append(id, {
        type: "error",
        severity: "warning",
        summary: "Literal 100%_match",
        correlationId: "request-one",
        timestamp: "2026-01-02T00:30:00+01:00",
      });
      store.append(id, { type: "tool.result", summary: "Literal 100 match" });
      store.append("another-agent", {
        type: "error",
        severity: "warning",
        summary: "Literal 100%_match",
      });
      expect(expected.timestamp).toBe("2026-01-01T23:30:00.000Z");
      expect(
        store.query(id, {
          types: ["error"],
          severities: ["warning"],
          correlationId: "request-one",
          search: "%_",
          from: "2026-01-01T23:00:00Z",
          to: "2026-01-02T00:00:00Z",
        }).events,
      ).toEqual([expected]);
      expect(store.query(id, { limit: 0 }).events).toHaveLength(1);
      expect(store.query(id, { limit: Number.NaN }).events).toHaveLength(2);
      expect(() =>
        store.append(id, {
          type: "error",
          summary: "Invalid time",
          timestamp: "not-a-date",
        }),
      ).toThrow();
      expect(() => store.prune(-1)).toThrow();
    } finally {
      database.close();
    }
  });
});

test("managed driver events are recorded automatically and survive termination", async () => {
  const moduleUrl = (path: string) => new URL(path, import.meta.url).href;
  const child = Bun.spawn(
    [
      process.execPath,
      "--eval",
      `
      import assert from "node:assert/strict";
      import { BaseDriver, createDriverOptions, DriverRegistry, setDriverRegistry } from "@flywheel/agent-drivers";
      const { db, agents, history } = await import(${JSON.stringify(moduleUrl("../db/index.ts"))});
      const { initializeAgentService, sendMessage, terminateAgent, _clearAgentsForTest } =
        await import(${JSON.stringify(moduleUrl("../services/agent.ts"))});
      const { queryAgentTimeline, getAgentTimelineEvent } =
        await import(${JSON.stringify(moduleUrl("../services/agent-timeline.service.ts"))});
      const { getActiveConflicts } =
        await import(${JSON.stringify(moduleUrl("../services/conflict.service.ts"))});
      const { queryHistory, getHistoryEntry, getHistoryStats } =
        await import(${JSON.stringify(moduleUrl("../services/history.service.ts"))});
      const { buildContextPack } =
        await import(${JSON.stringify(moduleUrl("../services/context.service.ts"))});
      class TimelineDriver extends BaseDriver {
        constructor() {
          super({ ...createDriverOptions("mock", { driverId: "timeline-driver" }), stallThresholdMs: 0 });
          this.messageCount = 0;
          this.streamGate = new Promise(resolve => { this.releaseStream = resolve; });
        }
        async *subscribe(id) {
          for await (const event of super.subscribe(id)) {
            await this.streamGate;
            yield event;
          }
        }
        async doHealthCheck() { return true; }
        async doSpawn(config) {
          return { id: config.id, config, driverId: this.driverId, driverType: this.driverType,
            activityState: "idle", tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
            contextHealth: "healthy", startedAt: new Date(), lastActivityAt: new Date() };
        }
        async doSend(id, content) {
          if (this.messageCount === 0) {
            await initializeAgentService();
            const liveHistory = (await queryHistory({ agentId: id, outcome: ["pending"] })).entries;
            assert.equal(liveHistory.filter(entry => entry.metadata?.execution?.observation === "active").length, 1,
              "A service reload must preserve the existing owner's live prompt");
          }
          this.emitEvent(id, { type: "checkpoint_created", agentId: id,
            timestamp: new Date(Number.NaN), checkpointId: "malformed-driver-timestamp" });
          this.emitEvent(id, { type: "context_warning", agentId: id, timestamp: new Date(),
            level: "warning", usagePercent: 75, suggestion: "" });
          this.emitEvent(id, { type: "tool_call_start", agentId: id, timestamp: new Date(),
            toolName: "Edit", toolId: "tool-" + id, input: { file_path: "src/shared.ts", password: "never-show-this" } });
          this.emitEvent(id, { type: "file_edit", agentId: id, timestamp: new Date(),
            path: "src/./shared.ts", operation: "edit", success: true });
          this.addOutput(id, { type: "text", timestamp: new Date(), content: "Updated the shared module: " + content });
          this.emitEvent(id, { type: "usage", agentId: id, timestamp: new Date(),
            eventId: "usage-" + ++this.messageCount, provider: "claude", model: "claude-sonnet-4", success: true,
            usage: { promptTokens: 13, completionTokens: 7, totalTokens: 20 } });
          this.emitEvent(id, { type: "tool_call_end", agentId: id, timestamp: new Date(),
            toolName: "Edit", toolId: "tool-" + id, output: { updated: true }, success: true, durationMs: 25 });
          this.updateState(id, { activityState: "idle" });
          return { messageId: "message-" + id, queued: false };
        }
        async doInterrupt() {}
        async doTerminate() {}
      }
      const driver = new TimelineDriver();
      const registry = new DriverRegistry();
      registry.register({ type: "mock", description: "Timeline integration", supportedProviders: ["claude"],
        defaultCapabilities: driver.getCapabilities(), factory: async () => driver });
      await registry.getDriver("mock", { driverId: driver.driverId });
      setDriverRegistry(registry);
      for (const id of ["timeline-a", "timeline-b"]) {
        await driver.spawn({ id, provider: "claude", model: "claude-sonnet-4", workingDirectory: "/tmp/timeline-project" });
        await db.insert(agents).values({ id, status: "ready", repoUrl: "/tmp/timeline-project", task: "timeline task",
          model: "claude-sonnet-4", createdAt: new Date(), updatedAt: new Date() });
      }
      await db.insert(history).values({ id: "previous-gateway-turn", agentId: "timeline-a", command: "send",
        input: { prompt: "Unfinished before gateway restart", promptTokens: 0,
          metadata: { source: "managed_agent", execution: { dispatch: "accepted", observation: "active" } } },
        output: { responseSummary: "", responseTokens: 0, outcome: "pending" },
        durationMs: 0, createdAt: new Date(Date.now() - 60000) });
      try {
        await initializeAgentService();
        const recovered = await getHistoryEntry("previous-gateway-turn");
        assert.equal(recovered.outcome, "pending", "Recovery is not proof of completion or termination");
        assert.equal(recovered.metadata.execution.observation, "detached");
        assert.equal(recovered.metadata.execution.dispatch, "accepted");
        assert.equal(recovered.metadata.execution.stopReason, "gateway_recovery");
        await sendMessage("timeline-a", "user", "Inspect token ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD");
        // The first response remains in the async monitor's queue while a new
        // send begins. Emission observers must retain each actual turn boundary.
        await sendMessage("timeline-a", "user", "Second turn before stream drain");
        const recorded = (await queryHistory({ agentId: "timeline-a", outcome: ["success"] })).entries;
        assert.equal(recorded.length, 2);
        const firstTurn = recorded.find(entry => entry.prompt.startsWith("Inspect token"));
        const secondTurn = recorded.find(entry => entry.prompt === "Second turn before stream drain");
        assert.equal(firstTurn.outcome, "success");
        assert.equal(secondTurn.outcome, "success");
        assert.ok(firstTurn.responseSummary.startsWith("Updated the shared module: Inspect token"));
        assert.equal(secondTurn.responseSummary, "Updated the shared module: Second turn before stream drain");
        assert.ok(!firstTurn.responseSummary.includes("Second turn"));
        assert.ok(!JSON.stringify(recorded).includes("ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD"));
        assert.equal(firstTurn.promptTokens, 13);
        assert.equal(secondTurn.responseTokens, 7);
        assert.equal(secondTurn.metadata.execution.eventMode, "emission_order");
        const stats = await getHistoryStats({ agentId: "timeline-a" });
        assert.equal(stats.outcomeDistribution.success, 2);
        assert.equal(stats.outcomeDistribution.pending, 1);
        assert.equal(stats.totalPromptTokens, 26);
        const pack = await buildContextPack({ sessionId: "timeline-a", maxTokens: 5000,
          strategy: { fixed: { system: 500, reserved: 500 },
            proportional: { triage: 0, memory: 0, search: 0, history: 1 },
            minimums: { triage: 0, memory: 0, search: 0, history: 0 } } });
        assert.equal(pack.sections.history.entries.length, 5);
        assert.ok(pack.sections.history.entries.some(entry => entry.content === secondTurn.responseSummary));
        await sendMessage("timeline-b", "user", "Continue the same task");
        driver.releaseStream();
        await terminateAgent("timeline-a");
        await terminateAgent("timeline-b");
        const afterDrain = (await queryHistory({ agentId: "timeline-a" })).entries;
        assert.equal(afterDrain.length, 3, "Draining the monitor must not duplicate history");
        assert.ok(afterDrain.filter(entry => entry.id !== "previous-gateway-turn")
          .every(entry => entry.outcome === "success" && entry.responseTokens === 7));
        const conflicts = getActiveConflicts({ projectId: "/tmp/timeline-project" }).conflicts;
        assert.ok(conflicts.some(conflict =>
          conflict.affectedResources.includes("/tmp/timeline-project/src/shared.ts") &&
          conflict.involvedAgents.includes("timeline-a") && conflict.involvedAgents.includes("timeline-b")),
          "Real file writes from both managed agents must feed conflict detection");
        const events = queryAgentTimeline("timeline-a").events;
        for (const type of ["agent.input", "agent.state", "context.warning", "tool.call", "file.operation", "text.delta", "tool.result", "agent.terminated"])
          assert.ok(events.some(event => event.type === type), "Missing real event: " + type);
        const input = events.find(event => event.type === "agent.input");
        const output = events.find(event => event.type === "text.delta");
        assert.ok(input.seq < output.seq, "Dispatch intent must precede synchronous output");
        const result = events.find(event => event.type === "tool.result");
        assert.equal(result.payload.toolId, "tool-timeline-a");
        assert.equal(result.durationMs, 25);
        assert.equal(getAgentTimelineEvent("timeline-a", result.id).id, result.id);
        const encoded = JSON.stringify(events);
        assert.ok(!encoded.includes("never-show-this"));
        assert.ok(!encoded.includes("ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD"));
        assert.equal(events.at(-1).type, "agent.terminated");
        console.log("timeline-ok");
      } finally { driver.releaseStream(); _clearAgentsForTest(); }
    `,
    ],
    {
      cwd: fileURLToPath(new URL("../../../../", import.meta.url)),
      env: {
        ...process.env,
        NODE_ENV: "test",
        DB_FILE_NAME: ":memory:",
        LOG_LEVEL: "silent",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const deadline = setTimeout(() => child.kill(), 8_000);
  try {
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect({ code, stdout, stderr }).toEqual({
      code: 0,
      stdout: "timeline-ok\n",
      stderr: "",
    });
  } finally {
    clearTimeout(deadline);
  }
});
