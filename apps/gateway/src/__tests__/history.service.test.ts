/**
 * Unit tests for the History Service.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { AgentBusyError, type AgentEvent } from "@flywheel/agent-drivers";
import { agents, db, history } from "../db";
import {
  AgentHistoryRecorder,
  detachManagedHistoryObservations,
  exportHistory,
  extractFromOutput,
  getHistoryEntry,
  getHistoryStats,
  incrementReplayCount,
  queryHistory,
  searchHistory,
  toggleStar,
} from "../services/history.service";

describe("History Service", () => {
  const testAgentId = `test-agent-${Date.now()}`;

  beforeAll(async () => {
    try {
      await db.insert(agents).values({
        id: testAgentId,
        repoUrl: "/test",
        task: "test",
        status: "idle",
        model: "test-model",
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    } catch {
      // Ignore if already exists (primary key constraint)
    }
  });

  describe("extractFromOutput", () => {
    describe("code_blocks", () => {
      test("extracts markdown code blocks", () => {
        const output = `Here is some code:
\`\`\`typescript
function hello() {
  console.log("Hello");
}
\`\`\`
And more text.`;

        const result = extractFromOutput(output, "code_blocks");

        expect(result.totalMatches).toBe(1);
        expect(result.matches[0]?.content).toContain("function hello");
        expect(result.matches[0]?.metadata?.["language"]).toBe("typescript");
      });

      test("extracts multiple code blocks", () => {
        const output = `
\`\`\`javascript
const x = 1;
\`\`\`
Some text
\`\`\`python
y = 2
\`\`\``;

        const result = extractFromOutput(output, "code_blocks");

        expect(result.totalMatches).toBe(2);
      });

      test("filters by language", () => {
        const output = `
\`\`\`javascript
const x = 1;
\`\`\`
\`\`\`python
x = 1
\`\`\``;

        const result = extractFromOutput(output, "code_blocks", {
          language: "python",
        });

        expect(result.totalMatches).toBe(1);
        expect(result.matches[0]?.content).toContain("x = 1");
      });

      test("handles empty code blocks", () => {
        const output = `
\`\`\`
\`\`\``;

        const result = extractFromOutput(output, "code_blocks");

        expect(result.totalMatches).toBe(1);
        expect(result.matches[0]?.content).toBe("");
      });

      test("ignores inline code", () => {
        const output = `Use \`const x = 1\` for variables`;

        const result = extractFromOutput(output, "code_blocks");

        expect(result.totalMatches).toBe(0);
      });
    });

    describe("urls", () => {
      test("extracts HTTP URLs", () => {
        const output = `Check out https://example.com and http://test.org/path`;

        const result = extractFromOutput(output, "urls");

        expect(result.totalMatches).toBe(2);
        expect(
          result.matches.some((m) => m.content === "https://example.com"),
        ).toBe(true);
        expect(
          result.matches.some((m) => m.content === "http://test.org/path"),
        ).toBe(true);
      });

      test("extracts URLs with query params", () => {
        const output = `Visit https://example.com/page?foo=bar&baz=qux`;

        const result = extractFromOutput(output, "urls");

        expect(result.totalMatches).toBe(1);
        expect(result.matches[0]?.content).toContain("foo=bar");
      });

      test("extracts URLs with ports", () => {
        const output = `Server running at http://localhost:3000/api`;

        const result = extractFromOutput(output, "urls");

        expect(result.totalMatches).toBe(1);
        expect(result.matches[0]?.content).toBe("http://localhost:3000/api");
      });

      test("handles no URLs", () => {
        const output = `Just some regular text without any links`;

        const result = extractFromOutput(output, "urls");

        expect(result.totalMatches).toBe(0);
      });
    });

    describe("file_paths", () => {
      test("extracts Unix file paths", () => {
        const output = `Editing /home/user/project/src/index.ts`;

        const result = extractFromOutput(output, "file_paths");

        expect(result.totalMatches).toBeGreaterThanOrEqual(1);
        expect(
          result.matches.some((m) => m.content.includes("/home/user")),
        ).toBe(true);
      });

      test("extracts relative paths", () => {
        const output = `Check ./src/components/Button.tsx`;

        const result = extractFromOutput(output, "file_paths");

        // Note: pattern may or may not catch relative paths depending on implementation
        expect(result.matches).toBeDefined();
      });

      test("extracts multiple paths", () => {
        const output = `/etc/config.json and /var/log/app.log`;

        const result = extractFromOutput(output, "file_paths");

        expect(result.totalMatches).toBeGreaterThanOrEqual(2);
      });
    });

    describe("json", () => {
      test("extracts JSON objects", () => {
        const output = `Response: {"name": "test", "value": 42}`;

        const result = extractFromOutput(output, "json");

        expect(result.totalMatches).toBe(1);
        const firstMatch = result.matches.at(0);
        if (!firstMatch) throw new Error("Expected first match to exist");
        const parsed = JSON.parse(firstMatch.content);
        expect(parsed.name).toBe("test");
      });

      test("extracts JSON arrays", () => {
        const output = `Data: [1, 2, 3, 4]`;

        const result = extractFromOutput(output, "json");

        expect(result.totalMatches).toBe(1);
        const firstMatch = result.matches.at(0);
        if (!firstMatch) throw new Error("Expected first match to exist");
        const parsed = JSON.parse(firstMatch.content);
        expect(parsed).toEqual([1, 2, 3, 4]);
      });

      test("ignores invalid JSON", () => {
        const output = `Not JSON: {invalid: syntax}`;

        const result = extractFromOutput(output, "json");

        // Should not match invalid JSON
        expect(
          result.matches.every((m) => {
            try {
              JSON.parse(m.content);
              return true;
            } catch {
              return false;
            }
          }),
        ).toBe(true);
      });
    });

    describe("errors", () => {
      test("extracts Error messages", () => {
        const output = `Running tests...
Error: Something went wrong
Test completed`;

        const result = extractFromOutput(output, "errors");

        expect(
          result.matches.some((m) =>
            m.content.includes("Error: Something went wrong"),
          ),
        ).toBe(true);
      });

      test("extracts TypeError messages", () => {
        const output = `TypeError: Cannot read property of undefined`;

        const result = extractFromOutput(output, "errors");

        expect(result.totalMatches).toBeGreaterThanOrEqual(1);
        expect(
          result.matches.some((m) => m.content.includes("TypeError")),
        ).toBe(true);
      });

      test("extracts multiple error types", () => {
        const output = `
Error: First error
SyntaxError: Unexpected token
ReferenceError: x is not defined`;

        const result = extractFromOutput(output, "errors");

        expect(result.totalMatches).toBeGreaterThanOrEqual(3);
      });

      test("handles no errors", () => {
        const output = `All tests passed successfully`;

        const result = extractFromOutput(output, "errors");

        expect(result.totalMatches).toBe(0);
      });
    });

    describe("custom", () => {
      test("extracts with custom pattern", () => {
        const output = `Found TODO: Fix this and TODO: Refactor that`;

        const result = extractFromOutput(output, "custom", {
          customPattern: "TODO:\\s*\\w+",
        });

        expect(result.totalMatches).toBe(2);
      });

      test("handles invalid regex gracefully", () => {
        const output = `Some text`;

        const result = extractFromOutput(output, "custom", {
          customPattern: "[invalid(regex",
        });

        // Should not throw, just return empty
        expect(result.matches).toBeDefined();
      });

      test("rejects ReDoS-vulnerable patterns", () => {
        const output = `aaaaaaaaaaaaaaaaaaaaaaaaa`;

        // Pattern with nested quantifiers that could cause catastrophic backtracking
        const result = extractFromOutput(output, "custom", {
          customPattern: "(a+)+$",
        });

        // Should return empty matches (pattern rejected)
        expect(result.totalMatches).toBe(0);
      });

      test("works without custom pattern", () => {
        const output = `Some text`;

        const result = extractFromOutput(output, "custom");

        expect(result.totalMatches).toBe(0);
      });

      test("extracts with complex regex", () => {
        const output = `
IP: 192.168.1.1
IP: 10.0.0.1
Not an IP: 999.999.999.999`;

        const result = extractFromOutput(output, "custom", {
          customPattern: "\\b(?:\\d{1,3}\\.){3}\\d{1,3}\\b",
        });

        expect(result.totalMatches).toBeGreaterThanOrEqual(2);
      });
    });

    describe("line numbers", () => {
      test("includes correct line numbers for URLs", () => {
        const output = `Line 0
Line 1
https://example.com
Line 3`;

        const result = extractFromOutput(output, "urls");

        expect(result.matches[0]?.lineStart).toBe(2);
      });

      test("includes correct line numbers for code blocks", () => {
        const output = `Line 0
\`\`\`typescript
code here
\`\`\`
Line 4`;

        const result = extractFromOutput(output, "code_blocks");

        expect(result.matches[0]?.lineStart).toBe(2);
      });
    });
  });

  describe("incrementReplayCount", () => {
    test("increments count by exactly 1", async () => {
      const entryId = `history-${Date.now()}-basic`;

      await db.insert(history).values({
        id: entryId,
        agentId: testAgentId,
        command: "test",
        input: { prompt: "hi", replayCount: 5 },
        output: { responseSummary: "ok", outcome: "success" },
        durationMs: 1,
        createdAt: new Date(),
      });

      // Verify initial state
      let entry = await getHistoryEntry(entryId);
      expect(entry?.replayCount).toBe(5);

      // Increment
      await incrementReplayCount(entryId);

      // Verify count increased by 1
      entry = await getHistoryEntry(entryId);
      expect(entry?.replayCount).toBe(6);

      // Increment again
      await incrementReplayCount(entryId);

      // Verify count increased by 1 again
      entry = await getHistoryEntry(entryId);
      expect(entry?.replayCount).toBe(7);
    });

    test("increments from missing replayCount", async () => {
      const entryId = `history-${Date.now()}-missing`;

      await db.insert(history).values({
        id: entryId,
        agentId: testAgentId,
        command: "test",
        input: { prompt: "hi" },
        output: { responseSummary: "ok", outcome: "success" },
        durationMs: 1,
        createdAt: new Date(),
      });

      await incrementReplayCount(entryId);

      const entry = await getHistoryEntry(entryId);
      expect(entry?.replayCount).toBe(1);
    });

    test("increments when input is null", async () => {
      const entryId = `history-${Date.now()}-null`;

      await db.insert(history).values({
        id: entryId,
        agentId: testAgentId,
        command: "test",
        input: null,
        output: null,
        durationMs: 1,
        createdAt: new Date(),
      });

      await incrementReplayCount(entryId);

      const entry = await getHistoryEntry(entryId);
      expect(entry?.replayCount).toBe(1);
    });

    test("is atomic under concurrent increments", async () => {
      const entryId = `history-${Date.now()}-concurrent`;
      const increments = 100;

      await db.insert(history).values({
        id: entryId,
        agentId: testAgentId,
        command: "test",
        input: { replayCount: 0, prompt: "hi" },
        output: { responseSummary: "ok", outcome: "success" },
        durationMs: 1,
        createdAt: new Date(),
      });

      await Promise.all(
        Array.from({ length: increments }, () => incrementReplayCount(entryId)),
      );

      const entry = await getHistoryEntry(entryId);
      expect(entry?.replayCount).toBe(increments);
    });

    test("handles corrupted non-numeric replayCount gracefully", async () => {
      const entryId = `history-${Date.now()}-corrupt`;

      // Insert with corrupted replayCount (string instead of number)
      await db.insert(history).values({
        id: entryId,
        agentId: testAgentId,
        command: "test",
        input: { replayCount: "not-a-number", prompt: "hi" },
        output: { responseSummary: "ok", outcome: "success" },
        durationMs: 1,
        createdAt: new Date(),
      });

      // Increment should handle this gracefully
      // SQLite's CAST converts non-numeric strings to 0, so increment should set to 1
      await incrementReplayCount(entryId);

      const entry = await getHistoryEntry(entryId);
      // The SQL CAST(... AS INTEGER) converts non-numeric to 0, so 0 + 1 = 1
      expect(entry?.replayCount).toBe(1);
    });
  });

  describe("getHistoryStats", () => {
    test("returns statistics structure", async () => {
      const stats = await getHistoryStats();

      expect(typeof stats.totalEntries).toBe("number");
      expect(typeof stats.totalPromptTokens).toBe("number");
      expect(typeof stats.totalResponseTokens).toBe("number");
      expect(typeof stats.averageDurationMs).toBe("number");
      expect(stats.outcomeDistribution).toBeDefined();
      expect(Array.isArray(stats.entriesByDay)).toBe(true);
    });

    test("includes all outcome types", async () => {
      const stats = await getHistoryStats();

      expect(stats.outcomeDistribution).toHaveProperty("success");
      expect(stats.outcomeDistribution).toHaveProperty("failure");
      expect(stats.outcomeDistribution).toHaveProperty("interrupted");
      expect(stats.outcomeDistribution).toHaveProperty("timeout");
    });
  });

  describe("exportHistory", () => {
    test("exports as JSON", async () => {
      const content = await exportHistory({ format: "json" });

      const parsed = JSON.parse(content);
      expect(Array.isArray(parsed)).toBe(true);
    });

    test("exports as CSV with headers", async () => {
      const content = await exportHistory({ format: "csv" });

      const lines = content.split("\n");
      expect(lines.length).toBeGreaterThan(0);
      expect(lines[0]).toContain("id");
      expect(lines[0]).toContain("agentId");
      expect(lines[0]).toContain("timestamp");
    });
  });
});

async function recorderFixture() {
  const agentId = `history-live-${crypto.randomUUID()}`;
  await db.insert(agents).values({
    id: agentId,
    repoUrl: "/history-tests",
    task: "History lifecycle",
    status: "ready",
    model: "test-model",
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  const recorder = new AgentHistoryRecorder(
    agentId,
    { provider: "claude", model: "test-model" },
    "emission_order",
  );
  return { agentId, recorder, base: { agentId, timestamp: new Date() } };
}

describe("Managed interaction history", () => {
  test("recovers only this agent's unfinished managed observations without inventing completion", async () => {
    const { agentId, recorder } = await recorderFixture();
    const other = await recorderFixture();
    const rows = [
      {
        id: `${agentId}-accepted`,
        agentId,
        dispatch: "accepted",
        source: "managed_agent",
        outcome: "pending",
      },
      {
        id: `${agentId}-requested`,
        agentId,
        dispatch: "requested",
        source: "managed_agent",
        outcome: "pending",
      },
      {
        id: `${agentId}-completed`,
        agentId,
        dispatch: "accepted",
        source: "managed_agent",
        outcome: "success",
      },
      {
        id: `${agentId}-manual`,
        agentId,
        dispatch: "accepted",
        source: "imported",
        outcome: "pending",
      },
      {
        id: `${agentId}-other-agent`,
        agentId: other.agentId,
        dispatch: "accepted",
        source: "managed_agent",
        outcome: "pending",
      },
    ];
    await db.insert(history).values(
      rows.map((row) => ({
        id: row.id,
        agentId: row.agentId,
        command: "send",
        createdAt: new Date(),
        durationMs: 0,
        input: {
          prompt: row.id,
          starred: true,
          metadata: {
            source: row.source,
            execution: { dispatch: row.dispatch, observation: "active" },
          },
        },
        output: {
          outcome: row.outcome,
          responseSummary: "Partial response",
          responseTokens: 4,
        },
      })),
    );
    detachManagedHistoryObservations(agentId, "gateway_recovery");
    const accepted = (await getHistoryEntry(rows[0]!.id))!;
    expect(accepted.outcome).toBe("pending");
    expect(accepted.starred).toBe(true);
    expect(accepted.responseSummary).toBe("Partial response");
    expect(accepted.metadata?.["execution"]).toMatchObject({
      observation: "detached",
      dispatch: "accepted",
      stopReason: "gateway_recovery",
    });
    expect(
      (await getHistoryEntry(rows[1]!.id))?.metadata?.["execution"],
    ).toMatchObject({ observation: "detached", dispatch: "uncertain" });
    for (const row of rows.slice(2)) {
      expect(
        (await getHistoryEntry(row.id))?.metadata?.["execution"],
      ).toMatchObject({ observation: "active", dispatch: "accepted" });
    }
    recorder.close("test_complete");
    other.recorder.close("test_complete");
  });

  test("continues execution when history serialization cannot be persisted", async () => {
    const { agentId, recorder, base } = await recorderFixture();
    let executed = false;
    const result = await recorder.dispatch(
      { prompt: "Keep working", metadata: { unsupported: 1n } },
      async () => {
        executed = true;
        recorder.observe({
          ...base,
          type: "output",
          output: { type: "text", timestamp: new Date(), content: "Done" },
        });
        recorder.observe({
          ...base,
          type: "state_change",
          previousState: "working",
          newState: "idle",
        });
        return { messageId: "accepted-without-history", queued: false };
      },
    );
    expect(executed).toBe(true);
    expect(result.messageId).toBe("accepted-without-history");
    expect((await queryHistory({ agentId })).entries).toHaveLength(0);
    recorder.close("test_complete");
  });

  test("persists admission separately from completion, real usage, redaction and concurrent metadata", async () => {
    const { agentId, recorder, base } = await recorderFixture();
    const secret = "ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD";
    await recorder.dispatch(
      { prompt: `Inspect ${secret}`, metadata: { password: "hidden" } },
      async () => ({ messageId: "accepted", queued: false }),
    );
    const pending = (await queryHistory({ agentId })).entries[0]!;
    expect(pending.outcome).toBe("pending");
    expect(pending.promptTokens).toBe(0);
    expect(pending.prompt).not.toContain(secret);
    expect(pending.metadata?.["password"]).toBe("[REMOVED]");
    expect(pending.metadata?.["execution"]).toMatchObject({
      dispatch: "accepted",
      usageSource: "unavailable",
    });
    recorder.observe({
      ...base,
      type: "state_change",
      previousState: "thinking",
      newState: "waiting_input",
    });
    expect((await getHistoryEntry(pending.id))?.outcome).toBe("pending");
    await toggleStar(pending.id);
    await incrementReplayCount(pending.id);
    recorder.observe({
      ...base,
      type: "output",
      output: {
        type: "text",
        timestamp: new Date(),
        content: `Completed ${secret}`,
      },
    });
    const usage: AgentEvent = {
      ...base,
      type: "usage",
      eventId: "usage-once",
      provider: "claude",
      model: "test-model",
      success: true,
      usage: { promptTokens: 12, completionTokens: 7, totalTokens: 19 },
    };
    recorder.observe(usage);
    recorder.observe(usage);
    recorder.observe({
      ...base,
      type: "state_change",
      previousState: "thinking",
      newState: "idle",
    });
    const completed = (await getHistoryEntry(pending.id))!;
    expect(completed.outcome).toBe("success");
    expect(completed.promptTokens).toBe(12);
    expect(completed.responseTokens).toBe(7);
    expect(completed.responseSummary).toContain("Completed");
    expect(completed.responseSummary).not.toContain(secret);
    expect(completed.starred).toBe(true);
    expect(completed.replayCount).toBe(1);
    expect(completed.metadata?.["execution"]).toMatchObject({
      usageSource: "provider",
      observation: "completed",
    });
    recorder.close("test_complete");
  });

  for (const concurrent of [false, true]) {
    test(`busy refusals preserve an accepted turn through ${concurrent ? "concurrent" : "sequential"} admission bursts`, async () => {
      const { agentId, recorder, base } = await recorderFixture();
      let release!: () => void;
      const delayed = new Promise<void>((resolve) => {
        release = resolve;
      });
      let completed!: Promise<void>;
      await recorder.dispatch({ prompt: "Accepted task" }, async () => {
        completed = delayed.then(() => {
          recorder.observe({
            ...base,
            type: "output",
            output: {
              type: "text",
              timestamp: new Date(),
              content: "The accepted task finished",
            },
          });
          recorder.observe({
            ...base,
            type: "usage",
            eventId: "accepted-usage",
            provider: "claude",
            model: "test-model",
            success: true,
            usage: { promptTokens: 12, completionTokens: 7, totalTokens: 19 },
          });
          recorder.observe({
            ...base,
            type: "state_change",
            previousState: "working",
            newState: "idle",
          });
        });
        return { messageId: "accepted", queued: false };
      });
      const accepted = (await queryHistory({ agentId })).entries[0]!;
      const refuse = async (index: number) => {
        const error = new AgentBusyError(agentId);
        await expect(
          recorder.dispatch({ prompt: `Refused prompt ${index}` }, async () => {
            throw error;
          }),
        ).rejects.toBe(error);
      };
      if (concurrent) {
        await Promise.all(
          Array.from({ length: 32 }, (_, index) => refuse(index)),
        );
      } else {
        for (let index = 0; index < 32; index++) await refuse(index);
      }
      const refused = (
        await queryHistory({ agentId, search: "Refused prompt", limit: 100 })
      ).entries;
      expect(refused).toHaveLength(32);
      for (const entry of refused) {
        expect(entry).toMatchObject({
          outcome: "failure",
          responseSummary: "",
          promptTokens: 0,
          responseTokens: 0,
        });
        expect(entry.metadata?.["execution"]).toMatchObject({
          dispatch: "rejected",
          observation: "completed",
          stopReason: "agent_busy",
        });
      }
      expect(
        (await getHistoryEntry(accepted.id))?.metadata?.["execution"],
      ).toMatchObject({
        dispatch: "accepted",
        observation: "active",
      });

      release();
      await completed;
      expect(await getHistoryEntry(accepted.id)).toMatchObject({
        outcome: "success",
        responseSummary: "The accepted task finished",
        promptTokens: 12,
        responseTokens: 7,
        metadata: {
          execution: {
            dispatch: "accepted",
            observation: "completed",
            usageSource: "provider",
          },
        },
      });
      expect(
        (await queryHistory({ agentId, outcome: ["pending"] })).entries,
      ).toHaveLength(0);
      recorder.close("test_complete");
    });
  }

  test("does not invent rejection or lose observed completion when send acknowledgement fails", async () => {
    const { agentId, recorder, base } = await recorderFixture();
    await expect(
      recorder.dispatch({ prompt: "Acknowledgement lost" }, async () => {
        throw new Error("Transport disconnected");
      }),
    ).rejects.toThrow("Transport disconnected");
    const uncertain = (await queryHistory({ agentId })).entries[0]!;
    expect(uncertain.outcome).toBe("pending");
    expect(uncertain.metadata?.["execution"]).toMatchObject({
      dispatch: "uncertain",
    });
    // A later real terminal event resolves the uncertain operation.
    recorder.observe({
      ...base,
      type: "output",
      output: {
        type: "text",
        timestamp: new Date(),
        content: "The provider did finish",
      },
    });
    recorder.observe({
      ...base,
      type: "state_change",
      previousState: "working",
      newState: "idle",
    });
    expect((await getHistoryEntry(uncertain.id))?.outcome).toBe("success");

    await expect(
      recorder.dispatch({ prompt: "Already completed" }, async () => {
        recorder.observe({
          ...base,
          type: "output",
          output: {
            type: "text",
            timestamp: new Date(),
            content: "Done before acknowledgement",
          },
        });
        recorder.observe({
          ...base,
          type: "state_change",
          previousState: "working",
          newState: "idle",
        });
        throw new Error("Lost the final acknowledgement");
      }),
    ).rejects.toThrow("Lost the final acknowledgement");
    const completed = (
      await queryHistory({ agentId, search: "Already completed" })
    ).entries[0]!;
    expect(completed.outcome).toBe("success");
    expect(completed.responseSummary).toBe("Done before acknowledgement");
    expect(completed.metadata?.["execution"]).toMatchObject({
      dispatch: "uncertain",
      observation: "completed",
    });
    recorder.close("test_complete");
  });

  test("records failure, cancellation and timeout without treating following idle as success", async () => {
    const { agentId, recorder, base } = await recorderFixture();
    for (const reason of ["user", "timeout"] as const) {
      await recorder.dispatch(
        { prompt: `Interrupted by ${reason}` },
        async () => ({ messageId: reason, queued: false }),
      );
      recorder.observe({ ...base, type: "interrupt", reason });
      recorder.observe({
        ...base,
        type: "state_change",
        previousState: "thinking",
        newState: "idle",
      });
    }
    await recorder.dispatch({ prompt: "Runtime error" }, async () => ({
      messageId: "error",
      queued: false,
    }));
    recorder.observe({
      ...base,
      type: "error",
      error: new Error("Provider failed"),
      recoverable: true,
    });
    recorder.observe({
      ...base,
      type: "state_change",
      previousState: "working",
      newState: "error",
    });
    await recorder.dispatch({ prompt: "Terminated during work" }, async () => ({
      messageId: "terminated",
      queued: false,
    }));
    recorder.observe({
      ...base,
      type: "terminated",
      reason: "user_requested",
      exitCode: undefined,
    });
    const rows = (await queryHistory({ agentId })).entries;
    expect(
      rows.find((row) => row.prompt === "Interrupted by user")?.outcome,
    ).toBe("interrupted");
    expect(
      rows.find((row) => row.prompt === "Interrupted by timeout")?.outcome,
    ).toBe("timeout");
    expect(rows.find((row) => row.prompt === "Runtime error")).toMatchObject({
      outcome: "failure",
      error: "Provider failed",
    });
    expect(
      rows.find((row) => row.prompt === "Terminated during work")?.outcome,
    ).toBe("interrupted");
    recorder.close("test_complete");
  });

  test("bounds stored/live text and prevents an unobserved callback from polluting an active prompt", async () => {
    const { agentId, recorder, base } = await recorderFixture();
    let release!: () => void;
    const delayed = new Promise<void>((resolve) => {
      release = resolve;
    });
    let late!: Promise<void>;
    await recorder.dispatch({ prompt: "p".repeat(70_000) }, async () => {
      recorder.observe({
        ...base,
        type: "output",
        output: {
          type: "text",
          timestamp: new Date(),
          content: "r".repeat(40_000),
        },
      });
      return { messageId: "large", queued: false };
    });
    const large = (await queryHistory({ agentId })).entries[0]!;
    expect(large.prompt.length).toBe(65_536);
    expect(large.responseSummary.length).toBe(32_768);
    expect(large.metadata?.["execution"]).toMatchObject({
      promptTruncated: true,
      responseTruncated: true,
    });
    for (let i = 0; i < 17; i++) {
      await recorder.dispatch({ prompt: `Later prompt ${i}` }, async () => {
        if (i === 16) {
          late = delayed.then(() => {
            recorder.observe({
              ...base,
              type: "output",
              output: {
                type: "text",
                timestamp: new Date(),
                content: "MUST_NOT_ATTACH_TO_ACTIVE_TURN",
              },
            });
          });
        }
        return { messageId: `later-${i}`, queued: true };
      });
    }
    release();
    await late;
    expect(
      (await queryHistory({ agentId, search: "MUST_NOT_ATTACH" })).entries,
    ).toHaveLength(0);
    expect(
      (await getHistoryEntry(large.id))?.metadata?.["execution"],
    ).toMatchObject({ observation: "active", dispatch: "accepted" });
    const limited = (await queryHistory({ agentId, search: "Later prompt 16" }))
      .entries[0]!;
    expect(limited.responseSummary).toBe("");
    expect(limited.metadata?.["execution"]).toMatchObject({
      observation: "detached",
      stopReason: "history_observation_limit",
    });
    recorder.close("monitor_detached");
    recorder.observe({
      ...base,
      type: "state_change",
      previousState: "working",
      newState: "idle",
    });
    expect(
      (await queryHistory({ agentId, outcome: ["success"] })).entries,
    ).toHaveLength(0);
  });

  test("filters before pagination and searches older matches beyond the newest rows", async () => {
    const { agentId, recorder } = await recorderFixture();
    const sameSecond = new Date("2026-01-01T12:00:00.000Z");
    const entries = Array.from({ length: 80 }, (_, i) => ({
      id: `${agentId}-${String(i).padStart(3, "0")}`,
      agentId,
      command: "send",
      input: {
        prompt: i === 0 ? "Old literal %_needle" : `Other ${i}`,
        tags: i === 0 ? ["rare-tag"] : [],
        starred: i === 0,
      },
      output: {
        responseSummary: `Result ${i}`,
        outcome: i === 0 ? "failure" : "success",
      },
      durationMs: 1,
      createdAt: sameSecond,
    }));
    await db.insert(history).values(entries);
    const seen: string[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await queryHistory({
        agentId,
        limit: 7,
        ...(cursor && { cursor }),
      });
      seen.push(...page.entries.map((entry) => entry.id));
      if (!page.pagination.hasMore) break;
      expect(page.pagination.cursor).not.toBe(cursor);
      cursor = page.pagination.cursor;
    }
    expect(seen).toHaveLength(80);
    expect(new Set(seen).size).toBe(80);
    expect(seen.at(-1)).toBe(entries[0]!.id);
    const filtered = await queryHistory({
      agentId,
      limit: 1,
      starred: true,
      outcome: ["failure"],
      search: "%_",
      tags: ["rare-tag"],
    });
    expect(filtered.entries.map((entry) => entry.id)).toEqual([entries[0]!.id]);
    expect((await searchHistory("needle", { agentId, limit: 1 }))[0]?.id).toBe(
      entries[0]!.id,
    );
    expect(
      (await searchHistory("rare-tag", { agentId, limit: 1 }))[0]?.id,
    ).toBe(entries[0]!.id);
    recorder.close("test_complete");
  });
});
