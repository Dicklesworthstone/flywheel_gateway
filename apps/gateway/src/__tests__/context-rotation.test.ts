/**
 * Unit tests for the Context Rotation Service.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import type { Agent, TokenUsage } from "@flywheel/agent-drivers";
import { agents, db, sqlite } from "../db";
import { restoreCheckpoint } from "../services/checkpoint";
import {
  ContextAutomationService,
  getContextAutomationPolicy,
} from "../services/context-automation.service";
import {
  calculateHealthLevel,
  executeRotation,
  getContextHealth,
  getRotationConfig,
  needsRotation,
  type RotationHandlers,
  setRotationConfig,
} from "../services/context-rotation";

const DEFAULT_MAX_TOKENS = 100000;

async function ensureAgent(agentId: string) {
  try {
    await db.insert(agents).values({
      id: agentId,
      repoUrl: "/test",
      task: "test",
      status: "idle",
      model: "test-model",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  } catch (_e) {
    // Ignore
  }
}

// Helper to create a mock agent
function createMockAgent(
  id: string,
  tokenUsage: TokenUsage,
  maxTokens = 100000,
): Agent {
  const safeMaxTokens = maxTokens > 0 ? maxTokens : DEFAULT_MAX_TOKENS;
  const usagePercent = (tokenUsage.totalTokens / safeMaxTokens) * 100;
  let contextHealth: "healthy" | "warning" | "critical" | "emergency" =
    "healthy";
  if (usagePercent >= 95) {
    contextHealth = "emergency";
  } else if (usagePercent >= 85) {
    contextHealth = "critical";
  } else if (usagePercent >= 75) {
    contextHealth = "warning";
  }

  return {
    id,
    config: {
      id,
      name: `Test Agent ${id}`,
      provider: "claude",
      model: "sonnet-4",
      workingDirectory: "/tmp",
      maxTokens,
    },
    driverId: `driver_${id}`,
    driverType: "sdk",
    activityState: "idle",
    startedAt: new Date(),
    lastActivityAt: new Date(),
    tokenUsage,
    contextUsage: { tokens: tokenUsage.totalTokens, estimated: false },
    contextHealth,
  };
}

describe("Context Rotation Service", () => {
  describe("calculateHealthLevel", () => {
    const maxTokens = 100000;

    test("returns 'healthy' below warning threshold", () => {
      const tokenUsage: TokenUsage = {
        promptTokens: 30000,
        completionTokens: 10000,
        totalTokens: 40000, // 40%
      };
      expect(calculateHealthLevel(tokenUsage, maxTokens)).toBe("healthy");
    });

    test("returns 'warning' at 75% threshold", () => {
      const tokenUsage: TokenUsage = {
        promptTokens: 50000,
        completionTokens: 25000,
        totalTokens: 75000, // 75%
      };
      expect(calculateHealthLevel(tokenUsage, maxTokens)).toBe("warning");
    });

    test("returns 'critical' at 85% threshold", () => {
      const tokenUsage: TokenUsage = {
        promptTokens: 60000,
        completionTokens: 25000,
        totalTokens: 85000, // 85%
      };
      expect(calculateHealthLevel(tokenUsage, maxTokens)).toBe("critical");
    });

    test("returns 'emergency' at 95% threshold", () => {
      const tokenUsage: TokenUsage = {
        promptTokens: 70000,
        completionTokens: 25000,
        totalTokens: 95000, // 95%
      };
      expect(calculateHealthLevel(tokenUsage, maxTokens)).toBe("emergency");
    });

    test("respects custom thresholds", () => {
      const tokenUsage: TokenUsage = {
        promptTokens: 40000,
        completionTokens: 10000,
        totalTokens: 50000, // 50%
      };
      const customThresholds = {
        warning: 40, // Lower threshold
        critical: 60,
        emergency: 80,
      };
      expect(
        calculateHealthLevel(tokenUsage, maxTokens, customThresholds),
      ).toBe("warning");
    });

    test("returns 'emergency' at 100%", () => {
      const tokenUsage: TokenUsage = {
        promptTokens: 70000,
        completionTokens: 30000,
        totalTokens: 100000, // 100%
      };
      expect(calculateHealthLevel(tokenUsage, maxTokens)).toBe("emergency");
    });

    test("falls back to default when maxTokens is non-positive", () => {
      const tokenUsage: TokenUsage = {
        promptTokens: 20000,
        completionTokens: 30000,
        totalTokens: 50000, // 50% of default
      };
      expect(calculateHealthLevel(tokenUsage, 0)).toBe("healthy");
    });
  });

  describe("getContextHealth", () => {
    test("returns correct health status for healthy agent", () => {
      const agent = createMockAgent("test-1", {
        promptTokens: 20000,
        completionTokens: 10000,
        totalTokens: 30000,
      });

      const health = getContextHealth(agent);
      expect(health.agentId).toBe("test-1");
      expect(health.level).toBe("healthy");
      expect(health.usagePercent).toBe(30);
      expect(health.maxTokens).toBe(100000);
      expect(health.suggestion).toBe("Context usage healthy.");
    });

    test("returns warning suggestion for elevated usage", () => {
      const agent = createMockAgent("test-2", {
        promptTokens: 50000,
        completionTokens: 28000,
        totalTokens: 78000,
      });

      const health = getContextHealth(agent);
      expect(health.level).toBe("warning");
      expect(health.suggestion).toBe(
        "Context usage elevated. Monitor closely.",
      );
    });

    test("returns critical suggestion near limit", () => {
      const agent = createMockAgent("test-3", {
        promptTokens: 60000,
        completionTokens: 30000,
        totalTokens: 90000,
      });

      const health = getContextHealth(agent);
      expect(health.level).toBe("critical");
      expect(health.suggestion).toBe(
        "Consider rotating soon. Context nearing limit.",
      );
    });

    test("returns emergency suggestion at capacity", () => {
      const agent = createMockAgent("test-4", {
        promptTokens: 70000,
        completionTokens: 26000,
        totalTokens: 96000,
      });

      const health = getContextHealth(agent);
      expect(health.level).toBe("emergency");
      expect(health.suggestion).toBe(
        "Immediate rotation required. Context at capacity.",
      );
    });

    test("does not rotate based on lifetime billed usage", () => {
      const agent = createMockAgent("billed-history", {
        promptTokens: 900000,
        completionTokens: 100000,
        totalTokens: 1000000,
      });
      agent.contextUsage = { tokens: 20000, estimated: true };
      setRotationConfig(agent.id, { autoRotate: true });
      const health = getContextHealth(agent);
      expect(health.level).toBe("healthy");
      expect(health.currentTokens).toBe(20000);
      expect(health.usagePercent).toBe(20);
      expect(health.tokenUsage.totalTokens).toBe(1000000);
      expect(health.tokenEstimate).toBe(true);
      expect(health.usageKnown).toBe(true);
      expect(needsRotation(agent)).toBe(false);
    });

    test("reports unknown context and disables automatic rotation without a measurement", () => {
      const agent = createMockAgent("unknown-context", {
        promptTokens: 900000,
        completionTokens: 100000,
        totalTokens: 1000000,
      });
      delete agent.contextUsage;
      setRotationConfig(agent.id, { autoRotate: true });
      const health = getContextHealth(agent);
      expect(health.level).toBe("unknown");
      expect(health.currentTokens).toBeNull();
      expect(health.usagePercent).toBeNull();
      expect(health.usageKnown).toBe(false);
      expect(needsRotation(agent)).toBe(false);

      agent.contextUsage = { tokens: Number.NaN, estimated: false };
      expect(getContextHealth(agent).usageKnown).toBe(false);
      expect(needsRotation(agent)).toBe(false);
    });

    test("uses default maxTokens when configured value is invalid", () => {
      const agent = createMockAgent(
        "test-invalid-max",
        {
          promptTokens: 20000,
          completionTokens: 30000,
          totalTokens: 50000,
        },
        0,
      );

      const health = getContextHealth(agent);
      expect(health.maxTokens).toBe(DEFAULT_MAX_TOKENS);
      expect(health.usagePercent).toBe(50);
    });
  });

  describe("needsRotation", () => {
    test("returns true when autoRotate enabled and emergency level", () => {
      const agent = createMockAgent("test-rotate", {
        promptTokens: 70000,
        completionTokens: 26000,
        totalTokens: 96000,
      });
      setRotationConfig(agent.id, { autoRotate: true });
      expect(needsRotation(agent)).toBe(true);
    });

    test("returns false when below emergency threshold", () => {
      const agent = createMockAgent("test-no-rotate", {
        promptTokens: 50000,
        completionTokens: 30000,
        totalTokens: 80000, // 80% - critical but not emergency
      });
      setRotationConfig(agent.id, { autoRotate: true });
      expect(needsRotation(agent)).toBe(false);
    });

    test("returns false when autoRotate disabled", () => {
      const agentId = `test-manual-${Date.now()}`;
      const agent = createMockAgent(agentId, {
        promptTokens: 70000,
        completionTokens: 26000,
        totalTokens: 96000,
      });

      setRotationConfig(agentId, { autoRotate: false });
      expect(needsRotation(agent)).toBe(false);
    });
  });

  describe("Rotation Configuration", () => {
    test("getRotationConfig returns defaults for unknown agent", () => {
      const config = getRotationConfig("unknown-agent");
      expect(config.strategy).toBe("checkpoint_and_restart");
      expect(config.autoRotate).toBe(false);
      expect(config.thresholds.warning).toBe(75);
      expect(config.thresholds.critical).toBe(85);
      expect(config.thresholds.emergency).toBe(95);
    });

    test("setRotationConfig overrides specific fields", () => {
      const agentId = `config-test-${Date.now()}`;

      setRotationConfig(agentId, {
        strategy: "graceful_handoff",
        autoRotate: false,
      });

      const config = getRotationConfig(agentId);
      expect(config.strategy).toBe("graceful_handoff");
      expect(config.autoRotate).toBe(false);
      // Defaults should still apply for unspecified fields
      expect(config.thresholds.warning).toBe(75);
    });

    test("setRotationConfig merges threshold overrides", () => {
      const agentId = `threshold-test-${Date.now()}`;

      setRotationConfig(agentId, {
        thresholds: { warning: 60 },
      });

      const config = getRotationConfig(agentId);
      expect(config.thresholds.warning).toBe(60);
      expect(config.thresholds.critical).toBe(85); // Default preserved
      expect(config.thresholds.emergency).toBe(95); // Default preserved
    });

    test("legacy rotation settings and automation use one durable policy", () => {
      const agentId = `single-policy-${crypto.randomUUID()}`;
      setRotationConfig(agentId, {
        autoRotate: true,
        thresholds: { warning: 70 },
        summarizationPrompt: "Preserve decisions and constraints",
      });
      const policy = getContextAutomationPolicy(agentId);
      expect(policy.enabled).toBe(true);
      expect(policy.revision).toBe(1);
      expect(policy.thresholds).toEqual({
        warning: 70,
        critical: 85,
        emergency: 95,
      });

      const reloadedStore = new ContextAutomationService({ database: sqlite });
      expect(reloadedStore.getPolicy(agentId)).toEqual(policy);
      reloadedStore.updatePolicy(agentId, {
        enabled: false,
        expectedRevision: policy.revision,
        thresholds: { emergency: 97 },
      });
      expect(getRotationConfig(agentId)).toEqual({
        autoRotate: false,
        strategy: "checkpoint_and_restart",
        thresholds: { warning: 70, critical: 85, emergency: 97 },
        summarizationPrompt: "Preserve decisions and constraints",
      });
      setRotationConfig(agentId, { strategy: "fresh_start" });
      expect(reloadedStore.getPolicy(agentId).strategy).toBe("fresh_start");
      expect(reloadedStore.getPolicy(agentId).revision).toBe(3);
      expect(reloadedStore.getPolicy(agentId).enabled).toBe(false);

      const view = getRotationConfig(agentId);
      view.thresholds.warning = 5;
      expect(getRotationConfig(agentId).thresholds.warning).toBe(70);
      expect(() =>
        setRotationConfig(agentId, { thresholds: { critical: 65 } }),
      ).toThrow(/warning < critical/);
      expect(reloadedStore.getPolicy(agentId).revision).toBe(3);
    });
  });

  describe("executeRotation", () => {
    const testAgent = createMockAgent("rotation-agent", {
      promptTokens: 60000,
      completionTokens: 30000,
      totalTokens: 90000,
    });

    beforeEach(async () => {
      await ensureAgent(testAgent.id);
    });

    test("rejects unsupported summarization before changing the agent", async () => {
      let messageSent = false;
      const handlers: RotationHandlers = {
        sendMessage: async (_agentId, _type, message) => {
          messageSent = true;
          expect(message).toContain("summary");
        },
        getConversationHistory: async () => [{ role: "user", content: "test" }],
        getToolState: async () => ({ files: [] }),
      };

      const result = await executeRotation(
        testAgent,
        "summarize_and_continue",
        handlers,
      );

      expect(result.success).toBe(false);
      expect(result.strategy).toBe("summarize_and_continue");
      expect(result.error).toContain("not supported");
      expect(result.checkpointId).toBeUndefined();
      expect(messageSent).toBe(false);
    });

    test("executes fresh_start strategy", async () => {
      let agentSpawned = false;
      let agentTerminated = false;

      const handlers: RotationHandlers = {
        spawnAgent: async (config) => {
          agentSpawned = true;
          expect(config.driver).toBe(testAgent.driverType);
          expect(config.provider).toBe(testAgent.config.provider);
          expect(config.model).toBe(testAgent.config.model);
          expect(config.workingDirectory).toBe(
            testAgent.config.workingDirectory,
          );
          expect(config.conversationHistory).toBeUndefined();
          return { agentId: "new-agent-123" };
        },
        terminateAgent: async (agentId) => {
          agentTerminated = true;
          expect(agentId).toBe(testAgent.id);
        },
        getConversationHistory: async () => [],
        getToolState: async () => ({}),
      };

      const result = await executeRotation(testAgent, "fresh_start", handlers);

      expect(result.success).toBe(true);
      expect(result.strategy).toBe("fresh_start");
      expect(result.newAgentId).toBe("new-agent-123");
      expect(result.checkpointId).toBeDefined();
      expect(agentSpawned).toBe(true);
      expect(agentTerminated).toBe(true);
    });

    test("executes checkpoint_and_restart strategy", async () => {
      const history = [{ role: "user", content: "important context" }];
      const tools = { session: "active" };
      const operations: string[] = [];
      const agent = {
        ...testAgent,
        config: {
          ...testAgent.config,
          systemPrompt: "Preserve these instructions",
        },
      };
      const handlers: RotationHandlers = {
        spawnAgent: async (config) => {
          operations.push("spawn");
          expect(config.conversationHistory).toEqual(history);
          expect(config.toolState).toEqual(tools);
          expect(config.systemPrompt).toBe(agent.config.systemPrompt);
          expect(config.driver).toBe(agent.driverType);
          return { agentId: "restarted-agent" };
        },
        validateReplacement: async () => {
          operations.push("ready");
        },
        terminateAgent: async () => {
          operations.push("terminate");
        },
        getConversationHistory: async () => history,
        getToolState: async () => tools,
      };

      const result = await executeRotation(
        agent,
        "checkpoint_and_restart",
        handlers,
      );

      expect(result.success).toBe(true);
      expect(result.strategy).toBe("checkpoint_and_restart");
      expect(result.newAgentId).toBe("restarted-agent");
      expect(operations).toEqual(["spawn", "ready", "terminate"]);
      expect(result.checkpointId).toBeDefined();
      const checkpoint = await restoreCheckpoint(result.checkpointId!);
      expect(checkpoint.agentId).toBe(agent.id);
      expect(checkpoint.conversationHistory).toEqual(history);
      expect(checkpoint.toolState).toEqual(tools);
    });

    test("rejects unsupported handoff rather than terminating without context", async () => {
      let handoffMessageSent = false;

      const handlers: RotationHandlers = {
        spawnAgent: async (config) => {
          // Verify handoff context is included
          const configObj = config as { systemPrompt?: string };
          expect(configObj.systemPrompt).toContain("HANDOFF CONTEXT");
          return { agentId: "handoff-agent" };
        },
        terminateAgent: async () => {},
        sendMessage: async (_agentId, _type, message) => {
          handoffMessageSent = true;
          expect(message).toContain("handoff");
        },
        getConversationHistory: async () => [],
        getToolState: async () => ({}),
      };

      const result = await executeRotation(
        testAgent,
        "graceful_handoff",
        handlers,
      );

      expect(result.success).toBe(false);
      expect(result.strategy).toBe("graceful_handoff");
      expect(result.error).toContain("not supported");
      expect(result.newAgentId).toBeUndefined();
      expect(handoffMessageSent).toBe(false);
    });

    test("uses agent's configured strategy when not specified", async () => {
      const agentId = `default-strategy-${Date.now()}`;
      await ensureAgent(agentId);
      const agent = createMockAgent(agentId, testAgent.tokenUsage);

      setRotationConfig(agentId, { strategy: "fresh_start" });

      const handlers: RotationHandlers = {
        spawnAgent: async () => ({ agentId: "spawned" }),
        terminateAgent: async () => {},
        getConversationHistory: async () => [],
        getToolState: async () => ({}),
      };

      const result = await executeRotation(agent, undefined, handlers);
      expect(result.strategy).toBe("fresh_start");
    });

    test("handles rotation failure gracefully", async () => {
      let terminated = false;
      const handlers: RotationHandlers = {
        spawnAgent: async () => {
          throw new Error("Failed to spawn agent");
        },
        terminateAgent: async () => {
          terminated = true;
        },
        getConversationHistory: async () => [],
        getToolState: async () => ({}),
      };

      const result = await executeRotation(testAgent, "fresh_start", handlers);

      expect(result.success).toBe(false);
      expect(result.error).toContain("Failed to spawn agent");
      expect(result.checkpointId).toBeDefined();
      expect(terminated).toBe(false);
    });

    test("requires real lifecycle and state capture handlers", async () => {
      const result = await executeRotation(testAgent, "checkpoint_and_restart");

      expect(result.success).toBe(false);
      expect(result.error).toContain("requires live");
      expect(result.checkpointId).toBeUndefined();
    });

    test("leaves the original agent untouched when state capture fails", async () => {
      let spawned = false;
      let terminated = false;
      const result = await executeRotation(testAgent, "fresh_start", {
        spawnAgent: async () => {
          spawned = true;
          return { agentId: "new" };
        },
        terminateAgent: async () => {
          terminated = true;
        },
        getConversationHistory: async () => {
          throw new Error("capture failed");
        },
        getToolState: async () => ({}),
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain("capture failed");
      expect(result.checkpointId).toBeUndefined();
      expect(spawned).toBe(false);
      expect(terminated).toBe(false);
    });

    test("does not terminate the source when replacement readiness fails", async () => {
      let terminated = false;
      const result = await executeRotation(testAgent, "fresh_start", {
        spawnAgent: async () => ({ agentId: "unhealthy-replacement" }),
        validateReplacement: async () => {
          throw new Error("replacement unavailable");
        },
        terminateAgent: async () => {
          terminated = true;
        },
        getConversationHistory: async () => [],
        getToolState: async () => ({}),
      });

      expect(result.success).toBe(false);
      expect(result.newAgentId).toBe("unhealthy-replacement");
      expect(result.checkpointId).toBeDefined();
      expect(result.error).toContain("replacement unavailable");
      expect(terminated).toBe(false);
    });

    test("returns real recovery IDs when retiring the source fails", async () => {
      const result = await executeRotation(testAgent, "fresh_start", {
        spawnAgent: async () => ({ agentId: "healthy-replacement" }),
        terminateAgent: async () => {
          throw new Error("source could not terminate");
        },
        getConversationHistory: async () => [],
        getToolState: async () => ({}),
      });

      expect(result.success).toBe(false);
      expect(result.newAgentId).toBe("healthy-replacement");
      expect(result.checkpointId).toBeDefined();
      expect(result.error).toContain("source could not terminate");
    });

    test("rejects rotation while the source has in-flight work", async () => {
      const result = await executeRotation(
        { ...testAgent, activityState: "thinking" },
        "fresh_start",
        {
          spawnAgent: async () => {
            throw new Error("must not spawn");
          },
          terminateAgent: async () => {
            throw new Error("must not terminate");
          },
          getConversationHistory: async () => {
            throw new Error("must not capture");
          },
          getToolState: async () => ({}),
        },
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain("must be idle");
      expect(result.checkpointId).toBeUndefined();
    });

    test("serializes concurrent rotations of the same source", async () => {
      let releaseCapture: () => void = () => {};
      const captureGate = new Promise<void>((resolve) => {
        releaseCapture = resolve;
      });
      let spawns = 0;
      const handlers: RotationHandlers = {
        spawnAgent: async () => {
          spawns++;
          return { agentId: "single-replacement" };
        },
        terminateAgent: async () => {},
        getConversationHistory: async () => {
          await captureGate;
          return [];
        },
        getToolState: async () => ({}),
      };

      const first = executeRotation(
        testAgent,
        "checkpoint_and_restart",
        handlers,
      );
      try {
        const second = await executeRotation(
          testAgent,
          "checkpoint_and_restart",
          handlers,
        );
        expect(second.success).toBe(false);
        expect(second.error).toContain("already in progress");
      } finally {
        releaseCapture();
      }
      expect((await first).success).toBe(true);
      expect(spawns).toBe(1);
    });

    test("never terminates the source if the spawn handler reuses its ID", async () => {
      let terminated = false;
      const result = await executeRotation(testAgent, "fresh_start", {
        spawnAgent: async () => ({ agentId: testAgent.id }),
        terminateAgent: async () => {
          terminated = true;
        },
        getConversationHistory: async () => [],
        getToolState: async () => ({}),
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain("distinct replacement");
      expect(terminated).toBe(false);
    });
  });

  describe("Integration: Health-based auto-rotation", () => {
    test("full cycle: detect emergency and trigger rotation", async () => {
      const agentId = `full-cycle-${Date.now()}`;
      await ensureAgent(agentId);
      const agent = createMockAgent(agentId, {
        promptTokens: 70000,
        completionTokens: 27000,
        totalTokens: 97000, // 97% - emergency
      });

      // Configure agent
      setRotationConfig(agentId, {
        autoRotate: true,
        strategy: "checkpoint_and_restart",
      });

      // Check health
      const health = getContextHealth(agent);
      expect(health.level).toBe("emergency");

      // Check if rotation needed
      expect(needsRotation(agent)).toBe(true);

      // Execute rotation
      const handlers: RotationHandlers = {
        spawnAgent: async () => ({ agentId: "new-agent" }),
        terminateAgent: async () => {},
        getConversationHistory: async () => [
          { role: "user", content: "Context preserved" },
        ],
        getToolState: async () => ({ state: "preserved" }),
      };

      const result = await executeRotation(agent, undefined, handlers);

      expect(result.success).toBe(true);
      expect(result.newAgentId).toBe("new-agent");
      expect(result.checkpointId).toBeDefined();
    });
  });
});
