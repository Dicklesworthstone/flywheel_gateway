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
import {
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
  getManagedAgent,
  spawnAgent,
  terminateAgent,
} from "../services/agent";
import { restoreCheckpoint } from "../services/checkpoint";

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

  describe("managed agent rotation", () => {
    let previousRegistry: DriverRegistry;
    let server: ReturnType<typeof Bun.serve>;
    const managedIds = new Set<string>();

    beforeEach(() => {
      previousRegistry = getDriverRegistry();
      server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () => Response.json({ data: [] }),
      });
      const registry = new DriverRegistry();
      registry.register({
        type: "sdk",
        description: "SDK against a local test provider",
        supportedProviders: ["claude"],
        defaultCapabilities: createDriverOptions("sdk").capabilities,
        factory: (options) =>
          createClaudeDriver({
            ...options,
            apiKey: "rotation-test-key",
            baseUrl: `http://127.0.0.1:${server.port}`,
            streaming: false,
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

    async function createSource() {
      const source = await spawnAgent({
        driver: "sdk",
        provider: "claude",
        model: "rotation-test-model",
        workingDirectory: "/tmp/rotation-workspace",
        maxTokens: 40000,
        systemPrompt: "Preserve the user's parser requirements",
        conversationHistory: structuredClone(sourceHistory),
      });
      managedIds.add(source.agentId);
      return source.agentId;
    }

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
      if (!driver?.createCheckpoint)
        throw new Error("Expected checkpoint-capable SDK driver");
      const originalCreateCheckpoint = driver.createCheckpoint;
      driver.createCheckpoint = async () => {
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
        driver.createCheckpoint = originalCreateCheckpoint;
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
