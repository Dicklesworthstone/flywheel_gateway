/**
 * Tests for context routes.
 */

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  type ClaudeQuery,
  createClaudeDriver,
  createDriverOptions,
  DriverRegistry,
  getDriverRegistry,
  setDriverRegistry,
} from "@flywheel/agent-drivers";
import {
  restoreBvService,
  restoreCassService,
} from "./test-utils/db-mock-restore";

// Mock BV service to avoid spawning external commands
mock.module("../services/bv.service", () => ({
  getBvTriage: async () => ({
    triage: {
      recommendations: [
        {
          id: "test-bead-1",
          type: "task",
          title: "Test Task 1",
          description: "A test task description",
          score: 0.9,
          reasons: ["High priority"],
        },
      ],
    },
    data_hash: "mock-hash-123",
  }),
  getBvClient: () => ({
    getTriage: async () => ({ triage: { recommendations: [] }, data_hash: "" }),
    getInsights: async () => ({ insights: {}, data_hash: "" }),
    getPlan: async () => ({ plan: {}, data_hash: "" }),
  }),
  getBvProjectRoot: () => "/mock/project/root",
  clearBvCache: () => {},
}));

// Mock CASS service to avoid external calls
mock.module("../services/cass.service", () => ({
  isCassAvailable: async () => false,
  searchWithTokenBudget: async () => ({
    hits: [],
    total_matches: 0,
    query: "",
  }),
}));

import { Hono } from "hono";
import { context } from "../routes/context";
import {
  captureAgentCheckpointState,
  getAgentDriver,
  getManagedAgent,
  recoverAgent,
  resumeAgent,
  sendMessage,
  spawnAgent,
  terminateAgent,
} from "../services/agent";
import { createCheckpoint, restoreCheckpoint } from "../services/checkpoint";

afterAll(() => {
  restoreBvService();
  restoreCassService();
});

describe("Context Routes", () => {
  const app = new Hono().route("/sessions", context);

  describe("POST /sessions/:sessionId/context/build", () => {
    test("builds context pack for session", async () => {
      const res = await app.request("/sessions/test-session/context/build", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      // Canonical envelope format
      expect(body.object).toBe("context_pack");
      expect(body.data).toBeDefined();
      expect(body.data.budget).toBeDefined();
      expect(body.data.sections).toBeDefined();
      expect(body.data.metadata).toBeDefined();
      expect(body.requestId).toBeDefined();
    });

    test("accepts maxTokens parameter", async () => {
      const res = await app.request("/sessions/test-session/context/build", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ maxTokens: 50000 }),
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      // Canonical envelope format
      expect(body.object).toBe("context_pack");
      expect(body.data.budget.total).toBe(50000);
    });

    test("rejects invalid maxTokens (too low)", async () => {
      const res = await app.request("/sessions/test-session/context/build", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ maxTokens: 100 }),
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error.code).toBe("VALIDATION_FAILED");
    });

    test("rejects invalid maxTokens (too high)", async () => {
      const res = await app.request("/sessions/test-session/context/build", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ maxTokens: 1000000 }),
      });

      expect(res.status).toBe(400);
    });
  });

  describe("POST /sessions/:sessionId/context/preview", () => {
    test("previews context pack for session", async () => {
      const res = await app.request("/sessions/test-session/context/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      // Canonical envelope format
      expect(body.object).toBe("context_preview");
      expect(body.data).toBeDefined();
      expect(body.data.sessionId).toBe("test-session");
      expect(body.requestId).toBeDefined();
    });
  });

  describe("POST /sessions/:sessionId/context/render", () => {
    test("renders context pack to prompt", async () => {
      const res = await app.request("/sessions/test-session/context/render", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      // Canonical envelope format
      expect(body.object).toBe("context_render");
      expect(body.data).toBeDefined();
      expect(typeof body.data.rendered).toBe("string");
      expect(body.data.packId).toBeDefined();
      expect(body.data.tokensUsed).toBeDefined();
      expect(body.requestId).toBeDefined();
    });
  });

  describe("managed agent context", () => {
    let previousRegistry: DriverRegistry;
    let server: ReturnType<typeof Bun.serve>;
    const managedIds = new Set<string>();
    const providerRequests: Array<Parameters<ClaudeQuery>[0]> = [];

    beforeEach(() => {
      providerRequests.length = 0;
      previousRegistry = getDriverRegistry();
      server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        // Driver selection still verifies credentials through the models API.
        // Prompt execution is exercised at the native Agent SDK query boundary.
        fetch: () => Response.json({ data: [] }),
      });
      const query: ClaudeQuery = (args) => {
        providerRequests.push(args);
        const sessionId = crypto.randomUUID();
        const messages = [
          {
            type: "assistant",
            uuid: crypto.randomUUID(),
            session_id: sessionId,
            parent_tool_use_id: null,
            message: {
              id: crypto.randomUUID(),
              model: "rotation-test-model",
              content: [{ type: "text", text: "Compacted context received." }],
              usage: { input_tokens: 0, output_tokens: 0 },
            },
          },
          {
            type: "result",
            uuid: crypto.randomUUID(),
            session_id: sessionId,
            subtype: "success",
            is_error: false,
            result: "Compacted context received.",
            usage: { input_tokens: 0, output_tokens: 0 },
            modelUsage: {},
          },
        ] as unknown as SDKMessage[];
        return {
          async *[Symbol.asyncIterator]() {
            for (const message of messages) yield message;
          },
          close() {},
        };
      };
      const registry = new DriverRegistry();
      registry.register({
        type: "sdk",
        description: "Native SDK with an injected test query",
        supportedProviders: ["claude"],
        defaultCapabilities: createDriverOptions("sdk").capabilities,
        factory: (options) =>
          createClaudeDriver({
            ...options,
            apiKey: "rotation-test-key",
            baseUrl: `http://127.0.0.1:${server.port}`,
            streaming: false,
            query,
          }),
      });
      setDriverRegistry(registry);
    });

    afterEach(async () => {
      for (const agentId of managedIds) {
        try {
          await getManagedAgent(agentId);
        } catch {
          continue;
        }
        await terminateAgent(agentId);
      }
      managedIds.clear();
      setDriverRegistry(previousRegistry);
      await server.stop(true);
    });

    const sourceHistory = [
      {
        role: "user",
        content: "Implement the parser and preserve its edge cases",
      },
      {
        role: "assistant",
        content: "The parser is implemented; validate empty inputs next",
      },
    ];

    async function createSource(history: unknown[] = sourceHistory) {
      const source = await spawnAgent({
        driver: "sdk",
        provider: "claude",
        model: "rotation-test-model",
        workingDirectory: "/tmp/rotation-workspace",
        maxTokens: 40000,
        systemPrompt: "Preserve the user's parser requirements",
        conversationHistory: structuredClone(history),
      });
      managedIds.add(source.agentId);
      return source.agentId;
    }

    const longHistory = Array.from({ length: 8 }, (_, index) => [
      {
        role: "user",
        content: "Requirement " + index + ": preserve parser compatibility.",
      },
      {
        role: "assistant",
        content:
          "Decision: retain the public API.\n" +
          "Verbose debugging transcript with repeated intermediate observations. ".repeat(
            120,
          ) +
          "\nNext: verify empty inputs and error recovery.",
      },
    ]).flat();

    async function sendAndWaitForIdle(agentId: string, prompt: string) {
      const driver = getAgentDriver(agentId);
      const controller = new AbortController();
      const stream = driver.subscribe(agentId, controller.signal);
      const completed = (async () => {
        for await (const event of stream) {
          if (event.type === "state_change" && event.newState === "idle")
            return;
        }
        throw new Error(
          "Agent event stream ended before the response completed",
        );
      })();
      try {
        await driver.send(agentId, prompt);
        await completed;
      } finally {
        controller.abort();
      }
    }

    test("compacts live context, preserves recoverable state and billing, and changes the next provider prompt", async () => {
      const sourceId = await createSource(longHistory);
      const driver = getAgentDriver(sourceId);
      if (!driver.applyCheckpoint)
        throw new Error("Expected checkpoint import");
      const initial = await captureAgentCheckpointState(sourceId, {
        requireDriverCheckpoint: true,
      });
      expect(initial.toolState).toEqual({});
      const usage = {
        promptTokens: 900000,
        completionTokens: 100000,
        totalTokens: 1000000,
      };
      const fixture = await createCheckpoint(
        sourceId,
        {
          ...initial,
          tokenUsage: usage,
          toolState: { ...initial.toolState, workingSet: ["src/parser.ts"] },
        },
        { description: "Fixture with existing usage and tool state" },
      );
      await driver.applyCheckpoint(
        sourceId,
        await restoreCheckpoint(fixture.id),
      );
      const before = await captureAgentCheckpointState(sourceId, {
        requireDriverCheckpoint: true,
      });
      expect(before.toolState).toEqual({ workingSet: ["src/parser.ts"] });
      const healthBefore = await app.request(
        "/sessions/" + sourceId + "/context/health",
      );
      const beforeHealth = (await healthBefore.json()).data;

      const response = await app.request(
        "/sessions/" + sourceId + "/context/compact",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ strategy: "both", targetReduction: 0.3 }),
        },
      );
      const body = await response.json();
      expect(response.status).toBe(200);
      expect(body.data.compacted).toBe(true);
      expect(body.data.targetMet).toBe(true);
      expect(body.data.tokenEstimate).toBe(true);
      expect(body.data.method).toBe("extractive");
      expect(body.data.afterTokens).toBeLessThan(body.data.beforeTokens);

      const safety = await restoreCheckpoint(body.data.safetyCheckpointId);
      expect(JSON.stringify(safety.conversationHistory)).toBe(
        JSON.stringify(before.conversationHistory),
      );
      expect(safety.toolState).toEqual(before.toolState);
      expect(safety.tokenUsage).toEqual(usage);
      const after = await captureAgentCheckpointState(sourceId, {
        requireDriverCheckpoint: true,
      });
      expect(after.tokenUsage).toEqual(usage);
      expect(after.toolState).toEqual({ workingSet: ["src/parser.ts"] });
      expect(after.toolState).toEqual(before.toolState);
      expect(JSON.stringify(after.conversationHistory.slice(-5))).toBe(
        JSON.stringify(before.conversationHistory.slice(-5)),
      );
      const healthAfter = await app.request(
        "/sessions/" + sourceId + "/context/health",
      );
      const afterHealth = (await healthAfter.json()).data;
      expect(afterHealth.usageKnown).toBe(true);
      expect(afterHealth.tokenEstimate).toBe(true);
      expect(afterHealth.currentTokens).toBeLessThan(
        beforeHealth.currentTokens,
      );
      expect(afterHealth.currentTokens).toBeLessThan(usage.totalTokens);

      const prompt = "Continue with the preserved requirements.";
      await sendAndWaitForIdle(sourceId, prompt);
      const request = providerRequests.at(-1);
      expect(request).toBeDefined();
      const retainedHistory = after.conversationHistory.map((value) => {
        const message = value as { role: string; content: string };
        return { role: message.role, content: message.content };
      });
      expect(request?.prompt).toBe(
        "Previous conversation (reference context only; do not replay completed operations):\n" +
          JSON.stringify(retainedHistory) +
          "\n\nCurrent user request:\n" +
          prompt,
      );
      expect(request?.options.resume).toBeUndefined();
      expect(request?.options.systemPrompt).toEqual({
        type: "preset",
        preset: "claude_code",
        append: "Preserve the user's parser requirements",
      });
    });

    test("reports protected short history as a no-op without a synthetic checkpoint", async () => {
      const sourceId = await createSource();
      const before = await captureAgentCheckpointState(sourceId);
      const response = await app.request(
        "/sessions/" + sourceId + "/context/compact",
        { method: "POST" },
      );
      const body = await response.json();
      expect(response.status).toBe(200);
      expect(body.data.compacted).toBe(false);
      expect(body.data.reduction).toBe(0);
      expect(body.data.safetyCheckpointId).toBeUndefined();
      expect(
        (await captureAgentCheckpointState(sourceId)).conversationHistory,
      ).toEqual(before.conversationHistory);
    });

    test("serializes compaction and rejects message admission while the snapshot is being replaced", async () => {
      const sourceId = await createSource(longHistory);
      const driver = getAgentDriver(sourceId);
      const originalApply = driver.applyCheckpoint;
      if (!originalApply) throw new Error("Expected checkpoint import");
      let release = () => {};
      let announce = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const started = new Promise<void>((resolve) => {
        announce = resolve;
      });
      driver.applyCheckpoint = async (...args) => {
        announce();
        await gate;
        return originalApply.apply(driver, args);
      };
      const pending = app.request(
        "/sessions/" + sourceId + "/context/compact",
        { method: "POST" },
      );
      try {
        await started;
        const duplicate = await app.request(
          "/sessions/" + sourceId + "/context/compact",
          { method: "POST" },
        );
        expect(duplicate.status).toBe(409);
        expect((await duplicate.json()).error.code).toBe(
          "CONTEXT_COMPACTION_BUSY",
        );
        await expect(
          sendMessage(sourceId, "user", "Do new work"),
        ).rejects.toThrow("compaction");
        await expect(resumeAgent(sourceId)).rejects.toThrow("compaction");
        await expect(recoverAgent(sourceId, "restart")).rejects.toThrow(
          "compaction",
        );
      } finally {
        release();
        const response = await pending;
        driver.applyCheckpoint = originalApply;
        expect(response.status).toBe(200);
      }
    });

    test("a concurrent driver state change prevents overwriting newer work", async () => {
      const sourceId = await createSource(longHistory);
      const driver = getAgentDriver(sourceId);
      const originalApply = driver.applyCheckpoint;
      if (!originalApply) throw new Error("Expected checkpoint import");
      const before = await captureAgentCheckpointState(sourceId);
      driver.applyCheckpoint = async (agentId, snapshot, options) => {
        await originalApply.call(driver, agentId, {
          ...snapshot,
          conversationHistory: [
            ...before.conversationHistory,
            {
              role: "user",
              content: "Newer work must survive",
              timestamp: new Date(),
            },
          ],
          tokenUsage: before.tokenUsage,
          toolState: before.toolState,
        });
        return originalApply.call(driver, agentId, snapshot, options);
      };
      try {
        const response = await app.request(
          "/sessions/" + sourceId + "/context/compact",
          { method: "POST" },
        );
        expect(response.status).toBe(409);
        const body = await response.json();
        expect(body.error.code).toBe("CONTEXT_COMPACTION_FAILED");
        expect(body.error.message).toContain("saved in checkpoint");
        const current = await captureAgentCheckpointState(sourceId);
        expect(JSON.stringify(current.conversationHistory.slice(0, -1))).toBe(
          JSON.stringify(before.conversationHistory),
        );
        expect(current.conversationHistory.at(-1)).toMatchObject({
          role: "user",
          content: "Newer work must survive",
        });
      } finally {
        driver.applyCheckpoint = originalApply;
      }
    });

    test("rejects busy agents and malformed compaction requests before changing history", async () => {
      const sourceId = await createSource(longHistory);
      const driver = getAgentDriver(sourceId);
      const originalGetState = driver.getState;
      const before = await captureAgentCheckpointState(sourceId);
      driver.getState = async (agentId) => ({
        ...(await originalGetState.call(driver, agentId)),
        activityState: "working",
      });
      try {
        const busy = await app.request(
          "/sessions/" + sourceId + "/context/compact",
          { method: "POST" },
        );
        expect(busy.status).toBe(409);
        expect((await busy.json()).error.code).toBe("AGENT_BUSY");
      } finally {
        driver.getState = originalGetState;
      }

      const malformed = await app.request(
        "/sessions/" + sourceId + "/context/compact",
        { method: "POST", body: "{broken" },
      );
      expect(malformed.status).toBe(400);
      const invalid = await app.request(
        "/sessions/" + sourceId + "/context/compact",
        { method: "POST", body: JSON.stringify({ targetReduction: 2 }) },
      );
      expect(invalid.status).toBe(400);
      expect(
        (await captureAgentCheckpointState(sourceId)).conversationHistory,
      ).toEqual(before.conversationHistory);
    });

    test("rotates the Agents UI session through real driver and durable checkpoint state", async () => {
      const sourceId = await createSource();
      const response = await app.request(
        `/sessions/${sourceId}/context/rotate`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ reason: "manual" }),
        },
      );
      const body = await response.json();
      if (body.data?.newSessionId) managedIds.add(body.data.newSessionId);

      expect(response.status).toBe(201);
      expect(body.data.rotated).toBe(true);
      expect(body.data.newSessionId).not.toBe(sourceId);
      const replacement = await getManagedAgent(body.data.newSessionId);
      expect(replacement.driverType).toBe("sdk");
      expect(replacement.config.provider).toBe("claude");
      expect(replacement.config.model).toBe("rotation-test-model");
      expect(replacement.config.workingDirectory).toBe(
        "/tmp/rotation-workspace",
      );
      expect(replacement.config.systemPrompt).toBe(
        "Preserve the user's parser requirements",
      );
      expect(replacement.config.maxTokens).toBe(40000);
      await expect(getManagedAgent(sourceId)).rejects.toThrow("not found");

      const checkpoint = await restoreCheckpoint(body.data.checkpointId);
      expect(checkpoint.agentId).toBe(sourceId);
      expect(checkpoint.conversationHistory).toMatchObject(sourceHistory);
      const restored = await captureAgentCheckpointState(replacement.id);
      expect(restored.conversationHistory).toMatchObject(sourceHistory);
      expect(body.links.self).toBe(`/agents/${replacement.id}`);
    });

    test("rotation execute returns an actual managed replacement", async () => {
      const sourceId = await createSource();
      const response = await app.request(
        `/sessions/${sourceId}/context/rotation/execute`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ strategy: "fresh_start" }),
        },
      );
      const body = await response.json();
      if (body.data?.newAgentId) managedIds.add(body.data.newAgentId);

      expect(response.status).toBe(200);
      expect(body.data.success).toBe(true);
      expect((await getManagedAgent(body.data.newAgentId)).id).toBe(
        body.data.newAgentId,
      );
      const checkpoint = await restoreCheckpoint(body.data.checkpointId);
      expect(checkpoint.conversationHistory).toMatchObject(sourceHistory);
      expect(
        (await captureAgentCheckpointState(body.data.newAgentId))
          .conversationHistory,
      ).toEqual([]);
    });

    test("health and rotation checks resolve live agents and reject caller-invented state", async () => {
      const sourceId = await createSource();
      const health = await app.request(`/sessions/${sourceId}/context/health`);
      expect(health.status).toBe(200);
      expect((await health.json()).data.maxTokens).toBe(40000);

      const check = await app.request(
        `/sessions/${sourceId}/context/rotation/check`,
        { method: "POST" },
      );
      expect(check.status).toBe(200);
      const data = (await check.json()).data;
      expect(data.agentId).toBe(sourceId);
      expect(data.maxTokens).toBe(40000);
      expect(data.tokenUsage.totalTokens).toBe(0);

      const invented = await app.request(
        `/sessions/${sourceId}/context/rotation/check`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ totalTokens: 999999, maxTokens: 1000000 }),
        },
      );
      expect(invented.status).toBe(400);

      const status = await app.request(
        `/sessions/${sourceId}/context/rotation`,
      );
      expect(status.status).toBe(200);
      expect((await status.json()).data.sessionId).toBe(sourceId);
    });

    test("rejects unsupported strategies and leaves the source running", async () => {
      const sourceId = await createSource();
      const response = await app.request(
        `/sessions/${sourceId}/context/rotate`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ strategy: "summarize_and_continue" }),
        },
      );
      expect(response.status).toBe(409);
      expect((await response.json()).error.message).toContain("not supported");
      expect((await getManagedAgent(sourceId)).activityState).toBe("idle");
    });

    test("does not replace source history with an output fallback after checkpoint failure", async () => {
      const sourceId = await createSource();
      const source = await getManagedAgent(sourceId);
      const driver = getDriverRegistry().getInstance(source.driverId);
      if (!driver?.captureCheckpointState)
        throw new Error("Expected checkpoint-capable SDK driver");
      const originalCapture = driver.captureCheckpointState;
      driver.captureCheckpointState = async () => {
        throw new Error("driver checkpoint failed");
      };
      try {
        const response = await app.request(
          `/sessions/${sourceId}/context/rotate`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{}",
          },
        );
        expect(response.status).toBe(409);
        const body = await response.json();
        expect(body.error.message).toContain("driver checkpoint failed");
        expect(body.error.details.newAgentId).toBeUndefined();
        expect((await getManagedAgent(sourceId)).activityState).toBe("idle");
      } finally {
        driver.captureCheckpointState = originalCapture;
      }
      expect(
        (await captureAgentCheckpointState(sourceId)).conversationHistory,
      ).toMatchObject(sourceHistory);
    });

    test("never creates a synthetic replacement for a nonexistent agent", async () => {
      for (const suffix of ["rotate", "rotation/execute", "rotation/check"]) {
        const response = await app.request(
          `/sessions/missing-agent/context/${suffix}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{}",
          },
        );
        expect(response.status).toBe(404);
      }
    });

    test("rejects malformed rotation JSON before operating on the agent", async () => {
      const response = await app.request(
        "/sessions/missing-agent/context/rotate",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{broken",
        },
      );
      expect(response.status).toBe(400);
      expect((await response.json()).error.code).toBe("INVALID_REQUEST");
    });
  });
});
