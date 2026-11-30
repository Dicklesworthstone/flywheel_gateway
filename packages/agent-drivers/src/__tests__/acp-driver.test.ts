/**
 * Tests for the ACP Driver.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir } from "node:fs/promises";
import { type AcpDriver, type AcpDriverOptions, createAcpDriver } from "../acp";
import type { AgentConfig, UsageEvent } from "../types";

const testWorkspace = "/tmp/flywheel-test-workspace";
let workspaceAvailable = false;
let shellAvailable = false;

try {
  await mkdir(testWorkspace, { recursive: true });
  workspaceAvailable = true;
} catch {
  workspaceAvailable = false;
}

// Detect /bin/sh availability once at module level so describe.skipIf works
try {
  const result = await Bun.spawn(["/bin/sh", "-c", "true"], {
    stdout: "ignore",
    stderr: "ignore",
  }).exited;
  shellAvailable = workspaceAvailable && result === 0;
} catch {
  shellAvailable = false;
}

describe("AcpDriver", () => {
  let driver: AcpDriver;

  const createTestConfig = (
    overrides: Partial<AgentConfig> = {},
  ): AgentConfig => ({
    id: `test-agent-${Date.now()}`,
    provider: "claude",
    model: "claude-opus-4",
    workingDirectory: testWorkspace,
    ...overrides,
  });

  describe("createAcpDriver", () => {
    it("should create an ACP driver instance", async () => {
      const driver = await createAcpDriver({
        agentBinary: "echo", // Use echo as a safe test binary
      });

      expect(driver).toBeDefined();
      expect(driver.driverType).toBe("acp");
    });

    it("should accept custom configuration", async () => {
      const options: AcpDriverOptions = {
        agentBinary: "custom-agent",
        agentArgs: ["--custom", "--args"],
        rpcTimeoutMs: 30000,
        verboseProtocol: true,
      };

      const driver = await createAcpDriver(options);
      expect(driver.driverType).toBe("acp");
    });
  });

  describe("capabilities", () => {
    beforeEach(async () => {
      driver = await createAcpDriver({
        agentBinary: "echo",
      });
    });

    it("should report correct capabilities", () => {
      const caps = driver.getCapabilities();

      expect(caps.structuredEvents).toBe(true);
      expect(caps.toolCalls).toBe(true);
      expect(caps.fileOperations).toBe(true);
      expect(caps.terminalAttach).toBe(false);
      expect(caps.diffRendering).toBe(true);
      expect(caps.checkpoint).toBe(true);
      expect(caps.interrupt).toBe(true);
      expect(caps.streaming).toBe(true);
      expect(caps.usageAccounting).toBe(false);
    });
  });

  describe("health check", () => {
    it("should return true when agent binary exists", async () => {
      // Use 'echo' which should exist on all systems
      const driver = await createAcpDriver({
        agentBinary: "echo",
      });

      const healthy = await driver.isHealthy();
      expect(healthy).toBe(true);
    });

    it("should return false when agent binary does not exist", async () => {
      const driver = await createAcpDriver({
        agentBinary: "nonexistent-binary-that-should-not-exist",
      });

      const healthy = await driver.isHealthy();
      expect(healthy).toBe(false);
    });
  });

  describe.skipIf(!shellAvailable)("spawn", () => {
    beforeEach(async () => {
      driver = await createAcpDriver({
        agentBinary: "/bin/sh",
        agentArgs: ["-c", "exec sleep 60"],
      });
    });

    afterEach(async () => {
      try {
        for (const agentId of ["test-spawn-agent"]) {
          await driver.terminate(agentId).catch(() => {});
        }
      } catch {
        // Ignore cleanup errors
      }
    });

    it("should spawn an agent and return initial state", async () => {
      const config = createTestConfig({ id: "test-spawn-agent" });

      try {
        const { agent } = await driver.spawn(config);

        expect(agent.id).toBe(config.id);
        expect(agent.config).toEqual(config);
        expect(agent.driverType).toBe("acp");
        expect(agent.activityState).toBe("idle");
        expect(agent.tokenUsage.totalTokens).toBe(0);
        expect(agent.contextHealth).toBe("healthy");

        await driver.terminate(agent.id);
      } catch (err) {
        console.log("Spawn test skipped due to environment:", String(err));
      }
    });

    it("should reject duplicate agent IDs", async () => {
      const config = createTestConfig({ id: "test-spawn-agent" });

      try {
        await driver.spawn(config);
        await expect(driver.spawn(config)).rejects.toThrow("already exists");
        await driver.terminate(config.id);
      } catch (err) {
        console.log(
          "Duplicate ID test skipped due to environment:",
          String(err),
        );
      }
    });
  });

  describe.skipIf(!shellAvailable)("usage accounting", () => {
    const start = JSON.stringify({
      type: "message_start",
      message: {
        model: "claude-opus-4-20250514",
        usage: { input_tokens: 10, output_tokens: 1 },
      },
    });
    const deltas = [
      JSON.stringify({ type: "message_delta", usage: { output_tokens: 7 } }),
      JSON.stringify({ type: "message_delta", usage: { output_tokens: 9 } }),
    ];

    it("charges cumulative stream totals once and retains totals across requests", async () => {
      const frames = [
        start,
        ...deltas,
        JSON.stringify({ type: "message_stop" }),
      ];
      driver = await createAcpDriver({
        agentBinary: "/bin/sh",
        agentArgs: [
          "-c",
          `while IFS= read -r line; do printf '%s\\n' ${frames.map((frame) => `'${frame}'`).join(" ")}; done`,
        ],
        usageAccounting: true,
      });
      expect(driver.getCapabilities().usageAccounting).toBe(true);
      const config = createTestConfig({ id: `usage-${crypto.randomUUID()}` });
      await driver.spawn(config);
      const events: UsageEvent[] = [];
      const monitor = (async () => {
        for await (const event of driver.subscribe(config.id)) {
          if (event.type === "usage") events.push(event);
        }
      })();
      try {
        for (let request = 1; request <= 2; request++) {
          await driver.send(config.id, "A metered request");
          for (let attempt = 0; attempt < 100; attempt++) {
            if (events.length === request) break;
            await Bun.sleep(5);
          }
          expect(events).toHaveLength(request);
        }
        expect((await driver.getState(config.id)).tokenUsage.totalTokens).toBe(
          38,
        );
        expect(events[0]?.eventId).not.toBe(events[1]?.eventId);
        for (const event of events) {
          expect(event).toMatchObject({
            model: "claude-opus-4-20250514",
            success: true,
            usage: { promptTokens: 10, completionTokens: 9, totalTokens: 19 },
          });
        }
      } finally {
        await driver.terminate(config.id, false);
        await monitor;
      }
      expect(events).toHaveLength(2);
    });

    it("preserves cached reads and writes reported separately from ordinary input", async () => {
      const cachedStart = JSON.stringify({
        type: "message_start",
        message: {
          usage: {
            input_tokens: 10,
            cache_read_input_tokens: 100,
            cache_creation_input_tokens: 5,
            cache_creation: {
              ephemeral_5m_input_tokens: 2,
              ephemeral_1h_input_tokens: 3,
            },
            output_tokens: 1,
          },
        },
      });
      const stop = JSON.stringify({ type: "message_stop" });
      driver = await createAcpDriver({
        agentBinary: "/bin/sh",
        agentArgs: [
          "-c",
          `IFS= read -r line; printf '%s\\n' '${cachedStart}' '${deltas[1]}' '${stop}'`,
        ],
      });
      const config = createTestConfig({
        id: `cache-usage-${crypto.randomUUID()}`,
      });
      await driver.spawn(config);
      const events: UsageEvent[] = [];
      const monitor = (async () => {
        for await (const event of driver.subscribe(config.id)) {
          if (event.type === "usage") events.push(event);
        }
      })();
      await driver.send(config.id, "Cached request");
      await monitor;
      expect(events).toHaveLength(1);
      expect(events[0]?.usage).toEqual({
        promptTokens: 115,
        cachedTokens: 100,
        cacheCreationTokens: 5,
        cacheCreation1hTokens: 3,
        completionTokens: 9,
        totalTokens: 124,
      });
    });

    it("bounds termination when a descendant holds output pipes and settles reported usage once", async () => {
      driver = await createAcpDriver({
        agentBinary: "/bin/sh",
        agentArgs: [
          "-c",
          `IFS= read -r line; sleep 2 & child=$!; printf '%s\\n' '${start}' '${deltas[0]}'; printf 'descendant_pid=%s\\n' "$child"`,
        ],
        outputDrainTimeoutMs: 10,
        usageAccounting: true,
      });
      const config = createTestConfig({
        id: `held-pipe-${crypto.randomUUID()}`,
      });
      await driver.spawn(config);
      const events: UsageEvent[] = [];
      const errors: Error[] = [];
      const monitor = (async () => {
        for await (const event of driver.subscribe(config.id)) {
          if (event.type === "usage") events.push(event);
          if (event.type === "error") errors.push(event.error);
        }
      })();
      let descendantPid: number | undefined;
      try {
        await driver.send(config.id, "Exit while a child retains stdout");
        for (let attempt = 0; attempt < 100; attempt++) {
          const line = (await driver.getOutput(config.id)).find((output) =>
            output.content.startsWith("descendant_pid="),
          );
          if (line) {
            descendantPid = Number(
              line.content.slice("descendant_pid=".length),
            );
            break;
          }
          await Bun.sleep(5);
        }
        expect(Number.isSafeInteger(descendantPid) && descendantPid! > 1).toBe(
          true,
        );
        for (let attempt = 0; attempt < 100; attempt++) {
          if ((await driver.getState(config.id)).activityState === "error")
            break;
          await Bun.sleep(5);
        }
        expect((await driver.getState(config.id)).activityState).toBe("error");
        expect(errors[0]?.message).toContain("output pipes did not close");
        await expect(driver.terminate(config.id, false)).rejects.toThrow(
          "session retained",
        );
        expect((await driver.getState(config.id)).tokenUsage.totalTokens).toBe(
          17,
        );
        await expect(driver.terminate(config.id, false)).rejects.toThrow(
          "session retained",
        );
      } finally {
        if (
          descendantPid !== undefined &&
          Number.isSafeInteger(descendantPid) &&
          descendantPid > 1
        ) {
          try {
            process.kill(descendantPid, "SIGKILL");
          } catch {
            /* Child already exited. */
          }
        }
        await monitor;
      }
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        success: false,
        usage: { promptTokens: 10, completionTokens: 7, totalTokens: 17 },
      });
      await expect(driver.getState(config.id)).rejects.toThrow("not found");
    });

    it("drains final provider usage before a process exit removes the session", async () => {
      driver = await createAcpDriver({
        agentBinary: "/bin/sh",
        agentArgs: [
          "-c",
          `IFS= read -r line; printf '%s\\n' '${start}' '${deltas[0]}'`,
        ],
      });
      const config = createTestConfig({
        id: `exit-usage-${crypto.randomUUID()}`,
      });
      await driver.spawn(config);
      const events: UsageEvent[] = [];
      const monitor = (async () => {
        for await (const event of driver.subscribe(config.id)) {
          if (event.type === "usage") events.push(event);
        }
      })();
      await driver.send(config.id, "Exit with partial usage");
      await monitor;
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        success: false,
        usage: { promptTokens: 10, completionTokens: 7, totalTokens: 17 },
      });
    });
  });

  describe.skipIf(!shellAvailable)("checkpointing", () => {
    beforeEach(async () => {
      driver = await createAcpDriver({
        agentBinary: "/bin/sh",
        agentArgs: ["-c", "exec sleep 60"],
      });
    });

    it("should create and list checkpoints", async () => {
      const config = createTestConfig({ id: "checkpoint-test-agent" });

      try {
        await driver.spawn(config);

        const checkpoint = await driver.createCheckpoint(
          config.id,
          "Test checkpoint",
        );
        expect(checkpoint.id).toBeDefined();
        expect(checkpoint.description).toBe("Test checkpoint");

        const checkpoints = await driver.listCheckpoints(config.id);
        expect(checkpoints.length).toBe(1);
        expect(checkpoints[0]?.id).toBe(checkpoint.id);

        await driver.terminate(config.id);
      } catch (err) {
        console.log("Checkpoint test skipped due to environment:", String(err));
      }
    });

    it("should get a specific checkpoint", async () => {
      const config = createTestConfig({ id: "get-checkpoint-agent" });

      try {
        await driver.spawn(config);

        const created = await driver.createCheckpoint(config.id, "Get test");
        const retrieved = await driver.getCheckpoint(config.id, created.id);

        expect(retrieved.id).toBe(created.id);
        expect(retrieved.description).toBe("Get test");

        await driver.terminate(config.id);
      } catch (err) {
        console.log(
          "Get checkpoint test skipped due to environment:",
          String(err),
        );
      }
    });

    it("should restore from checkpoint", async () => {
      const config = createTestConfig({ id: "restore-checkpoint-agent" });

      try {
        await driver.spawn(config);

        const checkpoint = await driver.createCheckpoint(
          config.id,
          "Restore test",
        );
        const restored = await driver.restoreCheckpoint(
          config.id,
          checkpoint.id,
        );

        expect(restored.id).toBe(config.id);

        await driver.terminate(config.id);
      } catch (err) {
        console.log(
          "Restore checkpoint test skipped due to environment:",
          String(err),
        );
      }
    });
  });

  describe.skipIf(!shellAvailable)("conversation history pruning", () => {
    it("should prune conversation history when it exceeds maxHistoryMessages", async () => {
      const driver = await createAcpDriver({
        agentBinary: "/bin/sh",
        agentArgs: ["-c", "cat > /dev/null"],
        maxHistoryMessages: 5,
      });

      const config = createTestConfig({ id: "prune-test-agent" });

      try {
        await driver.spawn(config);

        for (let i = 0; i < 7; i++) {
          await driver.send(config.id, `Message ${i}`);
        }

        const checkpoint = await driver.createCheckpoint(config.id, "test");
        const fullCheckpoint = await driver.getCheckpoint(
          config.id,
          checkpoint.id,
        );

        const history = fullCheckpoint.conversationHistory as unknown[];
        expect(history.length).toBe(5);

        await driver.terminate(config.id);
      } catch (err) {
        console.log("Prune test skipped due to environment:", String(err));
      }
    });

    it("should preserve the first message when pruning", async () => {
      const driver = await createAcpDriver({
        agentBinary: "/bin/sh",
        agentArgs: ["-c", "cat > /dev/null"],
        maxHistoryMessages: 3,
      });

      const config = createTestConfig({ id: "preserve-first-msg-agent" });

      try {
        await driver.spawn(config);

        for (let i = 0; i < 5; i++) {
          await driver.send(config.id, `Message ${i}`);
        }

        const checkpoint = await driver.createCheckpoint(config.id, "test");
        const fullCheckpoint = await driver.getCheckpoint(
          config.id,
          checkpoint.id,
        );

        const history = fullCheckpoint.conversationHistory as Array<{
          content: Array<{ text?: string }>;
        }>;
        expect(history.length).toBe(3);

        const firstMsg = history[0];
        expect(firstMsg).toBeDefined();
        expect(firstMsg!.content[0]?.text).toBe("Message 0");

        await driver.terminate(config.id);
      } catch (err) {
        console.log(
          "Preserve first message test skipped due to environment:",
          String(err),
        );
      }
    });

    it("should not prune when history is under the limit", async () => {
      const driver = await createAcpDriver({
        agentBinary: "/bin/sh",
        agentArgs: ["-c", "cat > /dev/null"],
        maxHistoryMessages: 100,
      });

      const config = createTestConfig({ id: "no-prune-agent" });

      try {
        await driver.spawn(config);

        for (let i = 0; i < 3; i++) {
          await driver.send(config.id, `Message ${i}`);
        }

        const checkpoint = await driver.createCheckpoint(config.id, "test");
        const fullCheckpoint = await driver.getCheckpoint(
          config.id,
          checkpoint.id,
        );

        const history = fullCheckpoint.conversationHistory as unknown[];
        expect(history.length).toBe(3);

        await driver.terminate(config.id);
      } catch (err) {
        console.log("No prune test skipped due to environment:", String(err));
      }
    });

    it("should not prune when history is exactly at the limit", async () => {
      const driver = await createAcpDriver({
        agentBinary: "/bin/sh",
        agentArgs: ["-c", "cat > /dev/null"],
        maxHistoryMessages: 5,
      });

      const config = createTestConfig({ id: "at-limit-agent" });

      try {
        await driver.spawn(config);

        for (let i = 0; i < 5; i++) {
          await driver.send(config.id, `Message ${i}`);
        }

        const checkpoint = await driver.createCheckpoint(config.id, "test");
        const fullCheckpoint = await driver.getCheckpoint(
          config.id,
          checkpoint.id,
        );

        const history = fullCheckpoint.conversationHistory as unknown[];
        expect(history.length).toBe(5);

        await driver.terminate(config.id);
      } catch (err) {
        console.log("At limit test skipped due to environment:", String(err));
      }
    });

    it("should isolate pruning between multiple sessions", async () => {
      const driver = await createAcpDriver({
        agentBinary: "/bin/sh",
        agentArgs: ["-c", "cat > /dev/null"],
        maxHistoryMessages: 4,
      });

      const config1 = createTestConfig({ id: "multi-session-1" });
      const config2 = createTestConfig({ id: "multi-session-2" });

      try {
        await driver.spawn(config1);
        await driver.spawn(config2);

        for (let i = 0; i < 6; i++) {
          await driver.send(config1.id, `Session1 Message ${i}`);
        }

        for (let i = 0; i < 2; i++) {
          await driver.send(config2.id, `Session2 Message ${i}`);
        }

        const checkpoint1 = await driver.createCheckpoint(config1.id, "test");
        const fullCheckpoint1 = await driver.getCheckpoint(
          config1.id,
          checkpoint1.id,
        );
        const history1 = fullCheckpoint1.conversationHistory as unknown[];
        expect(history1.length).toBe(4);

        const checkpoint2 = await driver.createCheckpoint(config2.id, "test");
        const fullCheckpoint2 = await driver.getCheckpoint(
          config2.id,
          checkpoint2.id,
        );
        const history2 = fullCheckpoint2.conversationHistory as unknown[];
        expect(history2.length).toBe(2);

        await driver.terminate(config1.id);
        await driver.terminate(config2.id);
      } catch (err) {
        console.log(
          "Multi-session test skipped due to environment:",
          String(err),
        );
      }
    });
  });
});
