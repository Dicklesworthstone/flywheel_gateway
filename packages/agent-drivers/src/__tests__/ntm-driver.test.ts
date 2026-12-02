/**
 * Tests for the NTM Driver.
 *
 * Focus areas:
 * - Zombie agent detection via poll error tracking
 * - Threshold-based failure transitions
 * - Poll interval cleanup on failure
 */

import { afterEach, describe, expect, it, mock } from "bun:test";
import {
  type NtmClient,
  NtmClientError,
  type NtmSpawnOptions,
  type NtmTailOutput,
} from "@flywheel/flywheel-clients";
import { createDriverOptions } from "../base-driver";
import { generateNtmSessionName } from "../naming";
import { NtmDriver, type NtmDriverOptions } from "../ntm/ntm-driver";
import {
  type AgentConfig,
  type AgentEvent,
  PartialAgentSpawnError,
} from "../types";

const timestamp = "2026-02-01T00:00:00Z";
function spawnReceipt(session: string, options: NtmSpawnOptions) {
  return {
    success: true,
    timestamp,
    session,
    created_at: timestamp,
    working_dir: options.workingDirectory,
    layout: "tiled",
    total_startup_ms: 100,
    agents: [
      {
        pane: "0.0",
        pane_id: "%10",
        type: "user",
        title: session,
        ready: true,
        startup_ms: 0,
      },
      {
        pane: "0.1",
        pane_id: "%17",
        type: options.provider,
        variant: options.model,
        title: `${session}__cc_1`,
        ready: true,
        startup_ms: 100,
      },
    ],
  };
}

function tailReceipt(session: string, lines: string[] = []): NtmTailOutput {
  return {
    success: true,
    timestamp,
    session,
    captured_at: timestamp,
    panes: {
      "1": {
        type: "claude",
        state: "idle",
        lines,
        truncated: false,
        observation_freshness: "fresh",
        safe_to_dispatch: true,
        capture_provenance: "live",
      },
    },
  };
}

// Mock NTM client factory
function createMockNtmClient(overrides: Partial<NtmClient> = {}): NtmClient {
  return {
    spawn: mock(async (session: string, opts: NtmSpawnOptions) =>
      spawnReceipt(session, opts),
    ),
    send: mock(async (session: string) => ({
      success: true,
      timestamp,
      session,
      sent_at: timestamp,
      blocked: false,
      targets: ["1"],
      successful: ["1"],
      failed: [],
    })),
    interrupt: mock(async (session: string) => ({
      success: true,
      timestamp,
      session,
      interrupted: ["1"],
      ready_for_input: ["1"],
      failed: [],
      timed_out: false,
      message_sent: false,
    })),
    stop: mock(async (session: string) => ({
      success: true,
      timestamp,
      session,
      results: [
        {
          pane: "1",
          target: "%17",
          agent_type: "claude",
          pane_state: "present",
          process_state: "exited",
          exited: true,
          shell_preserved: true,
        },
      ],
    })),
    removePane: mock(async (session: string) => ({
      success: true,
      timestamp,
      session,
      removed: [{ pane: "1", target: "%17", agent_type: "claude" }],
      remaining_panes: 1,
    })),
    paneAddresses: mock(async (session: string) => ({
      success: true,
      timestamp,
      session,
      multi_window: false,
      panes: [
        { selector: "0", pane_id: "%10", type: "user" },
        { selector: "1", pane_id: "%17", type: "claude" },
      ],
    })),
    isAvailable: mock(() => Promise.resolve(true)),
    status: mock(() =>
      Promise.resolve({
        sessions: [],
        summary: { total_agents: 0, total_sessions: 0 },
      }),
    ),
    tail: mock(async (session: string) => tailReceipt(session)),
    snapshot: mock(() =>
      Promise.resolve({
        ts: new Date().toISOString(),
        sessions: [],
      }),
    ),
    context: mock(() =>
      Promise.resolve({
        agents: [],
      }),
    ),
    health: mock(() =>
      Promise.resolve({
        agents: [],
      }),
    ),
    ...overrides,
  } as unknown as NtmClient;
}

// Create a testable NTM driver subclass that exposes internals
class TestableNtmDriver extends NtmDriver {
  readonly events: AgentEvent[] = [];
  constructor(mockClient: NtmClient, options: Partial<NtmDriverOptions> = {}) {
    const config = createDriverOptions("ntm", options);
    super(config, {
      ...options,
      // Override the runner to prevent actual NTM commands
      runner: {
        run: mock(() =>
          Promise.resolve({ stdout: "{}", stderr: "", exitCode: 0 }),
        ),
      },
    });
    // Replace the client with our mock
    // @ts-expect-error - accessing private field for testing
    this.client = mockClient;
    testDrivers.push(this);
  }

  protected override emitEvent(agentId: string, event: AgentEvent) {
    this.events.push(event);
    super.emitEvent(agentId, event);
  }

  dispose() {
    for (const session of this.getSessions().values()) {
      if (session.pollInterval) clearInterval(session.pollInterval);
    }
    for (const agent of this.agents.values()) {
      if (agent.stallCheckInterval) clearInterval(agent.stallCheckInterval);
    }
  }

  // Expose sessions for testing
  getSessions() {
    // @ts-expect-error - accessing private field for testing
    return this.sessions;
  }

  // Expose pollOutput for testing
  async testPollOutput(agentId: string) {
    // @ts-expect-error - accessing private method for testing
    return this.pollOutput(agentId);
  }

  // Expose markAgentFailed for testing
  async testMarkAgentFailed(agentId: string, reason: string) {
    // @ts-expect-error - accessing private method for testing
    return this.markAgentFailed(agentId, reason);
  }

  // Get max consecutive poll errors setting
  getMaxConsecutivePollErrors() {
    // @ts-expect-error - accessing private field for testing
    return this.maxConsecutivePollErrors;
  }

  // Get max poll stale ms setting
  getMaxPollStaleMs() {
    // @ts-expect-error - accessing private field for testing
    return this.maxPollStaleMs;
  }

  // Set lastSuccessfulPoll for testing staleness detection
  setLastSuccessfulPoll(agentId: string, date: Date) {
    const session = this.getSessions().get(agentId);
    if (session) {
      session.lastSuccessfulPoll = date;
    }
  }
}

const testDrivers: TestableNtmDriver[] = [];
afterEach(() => {
  for (const driver of testDrivers.splice(0)) driver.dispose();
});

describe("NtmDriver", () => {
  const createTestConfig = (
    overrides: Partial<AgentConfig> = {},
  ): AgentConfig => ({
    id: `test-agent-${Date.now()}`,
    provider: "claude",
    model: "claude-opus-4",
    workingDirectory: "/tmp/test-workspace",
    ...overrides,
  });

  describe("configuration", () => {
    it("should use default poll error thresholds", () => {
      const mockClient = createMockNtmClient();
      const driver = new TestableNtmDriver(mockClient);

      expect(driver.getMaxConsecutivePollErrors()).toBe(5);
      expect(driver.getMaxPollStaleMs()).toBe(60000);
    });

    it("should accept custom poll error thresholds", () => {
      const mockClient = createMockNtmClient();
      const driver = new TestableNtmDriver(mockClient, {
        maxConsecutivePollErrors: 10,
        maxPollStaleMs: 120000,
      });

      expect(driver.getMaxConsecutivePollErrors()).toBe(10);
      expect(driver.getMaxPollStaleMs()).toBe(120000);
    });
  });

  describe("zombie detection - error counting", () => {
    it("should track consecutive poll errors", async () => {
      const mockClient = createMockNtmClient({
        tail: mock(() => Promise.reject(new Error("NTM unavailable"))),
      });
      const driver = new TestableNtmDriver(mockClient, {
        maxConsecutivePollErrors: 5,
      });

      // Spawn an agent
      const config = createTestConfig();
      await driver.spawn(config);

      // Clear the auto-started poll interval to control timing
      const sessions = driver.getSessions();
      const session = sessions.get(config.id);
      if (session?.pollInterval) {
        clearInterval(session.pollInterval);
        delete session.pollInterval;
      }

      // Simulate poll errors
      await driver.testPollOutput(config.id);
      expect(sessions.get(config.id)?.consecutiveErrors).toBe(1);

      await driver.testPollOutput(config.id);
      expect(sessions.get(config.id)?.consecutiveErrors).toBe(2);

      await driver.testPollOutput(config.id);
      expect(sessions.get(config.id)?.consecutiveErrors).toBe(3);
    });

    it("should reset error count on successful poll", async () => {
      let shouldFail = true;
      const mockClient = createMockNtmClient({
        tail: mock((session: string) => {
          if (shouldFail) {
            return Promise.reject(new Error("NTM unavailable"));
          }
          return Promise.resolve(tailReceipt(session));
        }),
      });
      const driver = new TestableNtmDriver(mockClient, {
        maxConsecutivePollErrors: 5,
      });

      const config = createTestConfig();
      await driver.spawn(config);

      // Clear auto-started poll interval
      const sessions = driver.getSessions();
      const session = sessions.get(config.id);
      if (session?.pollInterval) {
        clearInterval(session.pollInterval);
        delete session.pollInterval;
      }

      // Accumulate some errors
      await driver.testPollOutput(config.id);
      await driver.testPollOutput(config.id);
      expect(sessions.get(config.id)?.consecutiveErrors).toBe(2);

      // Now succeed
      shouldFail = false;
      await driver.testPollOutput(config.id);
      expect(sessions.get(config.id)?.consecutiveErrors).toBe(0);
    });

    it("should mark agent as failed when error threshold exceeded", async () => {
      const mockClient = createMockNtmClient({
        tail: mock(() => Promise.reject(new Error("NTM unavailable"))),
      });
      const driver = new TestableNtmDriver(mockClient, {
        maxConsecutivePollErrors: 3, // Low threshold for testing
      });

      const config = createTestConfig();
      await driver.spawn(config);

      // Clear auto-started poll interval
      const sessions = driver.getSessions();
      const session = sessions.get(config.id);
      if (session?.pollInterval) {
        clearInterval(session.pollInterval);
        delete session.pollInterval;
      }

      // Verify agent exists
      expect(sessions.has(config.id)).toBe(true);

      // Trigger enough errors to exceed threshold
      await driver.testPollOutput(config.id); // error 1
      expect(sessions.has(config.id)).toBe(true);

      await driver.testPollOutput(config.id); // error 2
      expect(sessions.has(config.id)).toBe(true);

      await driver.testPollOutput(config.id); // error 3 - threshold exceeded
      // A failed monitor does not prove the external process has exited.
      expect(sessions.has(config.id)).toBe(true);
      expect(sessions.get(config.id)?.monitorFailed).toBe(true);
      expect((await driver.getState(config.id)).activityState).toBe("error");
    });
  });

  describe("zombie detection - event emission", () => {
    it("emits an error and retains ownership until termination is confirmed", async () => {
      const mockClient = createMockNtmClient();
      const driver = new TestableNtmDriver(mockClient);

      const config = createTestConfig();
      await driver.spawn(config);

      // Clear auto-started poll interval
      const sessions = driver.getSessions();
      const session = sessions.get(config.id);
      if (session?.pollInterval) {
        clearInterval(session.pollInterval);
        delete session.pollInterval;
      }

      // Mark agent as failed
      await driver.testMarkAgentFailed(config.id, "Test failure reason");
      const eventTypes = driver.events.map((e) => e.type);
      expect(eventTypes).toContain("error");
      expect(eventTypes).not.toContain("terminated");
      expect(mockClient.stop).not.toHaveBeenCalled();
      await driver.terminate(config.id, false);
      expect(driver.events.map((e) => e.type)).toContain("terminated");
    });
  });

  describe("zombie detection - staleness detection", () => {
    it("should mark agent as failed when lastSuccessfulPoll exceeds maxPollStaleMs", async () => {
      const mockClient = createMockNtmClient({
        tail: mock(() => Promise.reject(new Error("NTM unavailable"))),
      });
      const driver = new TestableNtmDriver(mockClient, {
        maxConsecutivePollErrors: 10, // High threshold so we don't hit error count limit
        maxPollStaleMs: 5000, // 5 seconds for testing
      });

      const config = createTestConfig();
      await driver.spawn(config);

      // Clear auto-started poll interval
      const sessions = driver.getSessions();
      const session = sessions.get(config.id);
      if (session?.pollInterval) {
        clearInterval(session.pollInterval);
        delete session.pollInterval;
      }

      // Verify agent exists
      expect(sessions.has(config.id)).toBe(true);

      // Set lastSuccessfulPoll to 10 seconds ago (exceeds maxPollStaleMs of 5s)
      const tenSecondsAgo = new Date(Date.now() - 10000);
      driver.setLastSuccessfulPoll(config.id, tenSecondsAgo);

      // Trigger a poll error (won't hit consecutive error threshold but will check staleness)
      await driver.testPollOutput(config.id);

      expect(sessions.has(config.id)).toBe(true);
      expect(sessions.get(config.id)?.monitorFailed).toBe(true);
    });

    it("should not mark agent as stale when poll succeeds within threshold", async () => {
      let shouldFail = true;
      const mockClient = createMockNtmClient({
        tail: mock((session: string) => {
          if (shouldFail) {
            return Promise.reject(new Error("NTM unavailable"));
          }
          return Promise.resolve(tailReceipt(session));
        }),
      });
      const driver = new TestableNtmDriver(mockClient, {
        maxConsecutivePollErrors: 10,
        maxPollStaleMs: 60000, // 60 seconds
      });

      const config = createTestConfig();
      await driver.spawn(config);

      // Clear auto-started poll interval
      const sessions = driver.getSessions();
      const session = sessions.get(config.id);
      if (session?.pollInterval) {
        clearInterval(session.pollInterval);
        delete session.pollInterval;
      }

      // Set lastSuccessfulPoll to 30 seconds ago (within 60s threshold)
      const thirtySecondsAgo = new Date(Date.now() - 30000);
      driver.setLastSuccessfulPoll(config.id, thirtySecondsAgo);

      // Trigger a poll error - should NOT mark as stale yet
      await driver.testPollOutput(config.id);
      expect(sessions.has(config.id)).toBe(true);
      expect(sessions.get(config.id)?.consecutiveErrors).toBe(1);

      // Now succeed - this should reset lastSuccessfulPoll
      shouldFail = false;
      await driver.testPollOutput(config.id);
      expect(sessions.has(config.id)).toBe(true);
      expect(sessions.get(config.id)?.consecutiveErrors).toBe(0);

      // lastSuccessfulPoll should be recent (within last second)
      const timeSinceSuccess =
        Date.now() -
        (sessions.get(config.id)?.lastSuccessfulPoll.getTime() ?? 0);
      expect(timeSinceSuccess).toBeLessThan(1000);
    });
  });

  describe("zombie detection - poll interval cleanup", () => {
    it("should clear poll interval when agent is marked as failed", async () => {
      const mockClient = createMockNtmClient({
        tail: mock(() => Promise.reject(new Error("NTM unavailable"))),
      });
      const driver = new TestableNtmDriver(mockClient, {
        maxConsecutivePollErrors: 2,
      });

      const config = createTestConfig();
      await driver.spawn(config);

      const sessions = driver.getSessions();
      const session = sessions.get(config.id);

      // Verify poll interval exists
      expect(session?.pollInterval).toBeDefined();

      // Trigger failure
      await driver.testPollOutput(config.id); // error 1
      await driver.testPollOutput(config.id); // error 2 - threshold exceeded

      expect(sessions.has(config.id)).toBe(true);
      expect(session?.pollInterval).toBeUndefined();
      expect(session?.monitorFailed).toBe(true);
    });
  });

  describe("mutations - send, interrupt, terminate", () => {
    it("sends through the native client using only the owned physical pane", async () => {
      const mockClient = createMockNtmClient();
      const driver = new TestableNtmDriver(mockClient);
      const config = createTestConfig({ id: "agent-ntm-send-1" });
      await driver.spawn(config);
      const result = await driver.send(config.id, "echo hello world");
      expect(result.queued).toBe(false);
      expect(mockClient.send).toHaveBeenCalledWith(
        generateNtmSessionName({ config }),
        "echo hello world",
        {
          pane: "%17",
          provider: "claude",
          timeoutMs: 30000,
          operationId: result.messageId,
        },
      );
      expect((await driver.getState(config.id)).activityState).toBe("working");
      await driver.terminate(config.id, false);
    });

    it("confirms native interruption and removes only its agent pane after graceful exit", async () => {
      const mockClient = createMockNtmClient();
      const driver = new TestableNtmDriver(mockClient);
      const config = createTestConfig({ id: "agent-ntm-term-1" });
      await driver.spawn(config);
      await driver.interrupt(config.id);
      expect(mockClient.interrupt).toHaveBeenCalledTimes(1);
      expect((await driver.getState(config.id)).activityState).toBe("idle");
      await driver.terminate(config.id, true);
      expect(mockClient.stop).toHaveBeenCalledWith(
        generateNtmSessionName({ config }),
        { pane: "%17", timeoutMs: 30000, graceful: true },
      );
      expect(mockClient.removePane).toHaveBeenCalledWith(
        generateNtmSessionName({ config }),
        { pane: "%17", timeoutMs: 30000 },
      );
      expect(driver.getSessions().has(config.id)).toBe(false);
    });
  });

  describe("execution ownership", () => {
    it("waits for real readiness, reserves capacity, and binds the returned agent instead of the operator pane", async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const client = createMockNtmClient({
        spawn: mock(async (session, options) => {
          await gate;
          return spawnReceipt(session, options);
        }),
      });
      const driver = new TestableNtmDriver(client, { maxConcurrentAgents: 1 });
      const config = createTestConfig({
        id: "real-launch",
        name: "Agent with spaces",
      });
      const pending = driver.spawn(config);
      await expect(driver.getState(config.id)).rejects.toThrow(
        "Agent not found",
      );
      await expect(driver.spawn(config)).rejects.toThrow("already exists");
      await expect(
        driver.spawn({ ...config, id: "over-capacity" }),
      ).rejects.toThrow("capacity");
      release();
      const result = await pending;
      expect(result.agent.activityState).toBe("idle");
      expect(client.spawn).toHaveBeenCalledTimes(1);
      expect(client.status).not.toHaveBeenCalled();
      expect(driver.getSessions().get(config.id)?.paneId).toBe("%17");
      expect(driver.getSessions().get(config.id)?.sessionName).not.toContain(
        " ",
      );
    });

    it("does not adopt or terminate a preexisting same-name session after native safety refusal", async () => {
      const client = createMockNtmClient({
        spawn: mock(async () => {
          throw new NtmClientError(
            "command_failed",
            "session already exists (--spawn-safety)",
          );
        }),
      });
      const driver = new TestableNtmDriver(client);
      await expect(driver.spawn(createTestConfig())).rejects.toThrow(
        "already exists",
      );
      expect(client.status).not.toHaveBeenCalled();
      expect(client.stop).not.toHaveBeenCalled();
      expect(client.removePane).not.toHaveBeenCalled();
      expect(driver.getSessions().size).toBe(0);
    });

    it("keeps a preexisting same-ID agent untouched when another spawn fails", async () => {
      const client = createMockNtmClient();
      const driver = new TestableNtmDriver(client);
      const config = createTestConfig({ id: "duplicate-owner" });
      await driver.spawn(config);
      await expect(driver.spawn(config)).rejects.toThrow("already exists");
      expect(client.spawn).toHaveBeenCalledTimes(1);
      expect(client.stop).not.toHaveBeenCalled();
      expect((await driver.getState(config.id)).activityState).toBe("idle");
    });

    it("cleans up only a confirmed newly-created pane when readiness fails", async () => {
      const client = createMockNtmClient({
        spawn: mock(async (session, options) => {
          const receipt = spawnReceipt(session, options);
          receipt.agents[1]!.ready = false;
          throw new NtmClientError("command_failed", "readiness timed out", {
            receipt,
          });
        }),
      });
      const driver = new TestableNtmDriver(client);
      const config = createTestConfig();
      await expect(driver.spawn(config)).rejects.toThrow("readiness timed out");
      expect(client.stop).toHaveBeenCalledWith(
        generateNtmSessionName({ config }),
        { pane: "%17", timeoutMs: 30000, graceful: false },
      );
      expect(driver.getSessions().size).toBe(0);
      await expect(driver.getState(config.id)).rejects.toThrow(
        "Agent not found",
      );
    });

    it("retains a matching partial-spawn ownership receipt when cleanup is uncertain", async () => {
      const original = new Error("not ready");
      const client = createMockNtmClient({
        spawn: mock(async (session, options) => {
          const receipt = spawnReceipt(session, options);
          receipt.agents[1]!.ready = false;
          throw new NtmClientError("command_failed", original.message, {
            receipt,
          });
        }),
        stop: mock(async () => {
          throw new Error("stop unconfirmed");
        }),
      });
      const driver = new TestableNtmDriver(client);
      const config = createTestConfig();
      let failure: unknown;
      try {
        await driver.spawn(config);
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(PartialAgentSpawnError);
      const partial = failure as PartialAgentSpawnError;
      expect(partial.agentId).toBe(config.id);
      expect(partial.driverId).toBe(driver.driverId);
      expect(partial.cause).toBeInstanceOf(NtmClientError);
      expect(partial.getRetainedAgent().id).toBe(config.id);
      expect(JSON.stringify(partial)).not.toContain("workingDirectory");
      expect(driver.getSessions().has(config.id)).toBe(true);
      await expect(driver.send(config.id, "must stay closed")).rejects.toThrow(
        "admission is closed",
      );
    });

    it("rejects unsupported execution settings before spawning", async () => {
      const client = createMockNtmClient();
      const driver = new TestableNtmDriver(client);
      for (const extra of [
        { systemPrompt: "system" },
        { temperature: 0 },
        { accountId: "account" },
        { providerOptions: { conversationHistory: [] } },
      ]) {
        await expect(driver.spawn(createTestConfig(extra))).rejects.toThrow(
          "NTM cannot apply",
        );
      }
      expect(client.spawn).not.toHaveBeenCalled();
    });

    it("does not guess an ownership target from a missing physical ID", async () => {
      const client = createMockNtmClient({
        spawn: mock(async (session, options) => {
          const receipt = spawnReceipt(session, options);
          receipt.agents[1]!.pane_id = "";
          return receipt;
        }),
      });
      const driver = new TestableNtmDriver(client);
      await expect(driver.spawn(createTestConfig())).rejects.toThrow(
        "did not verify",
      );
      expect(client.stop).not.toHaveBeenCalled();
      expect(driver.getSessions().size).toBe(0);
    });

    it("keeps failed termination owned and retryable without fabricating a terminated event", async () => {
      let fail = true;
      const client = createMockNtmClient({
        stop: mock(async (session) => {
          if (fail) throw new Error("process still running");
          return {
            success: true,
            timestamp,
            session,
            results: [
              {
                pane: "1",
                target: "%17",
                agent_type: "claude",
                pane_state: "present",
                process_state: "exited",
                exited: true,
                shell_preserved: true,
              },
            ],
          };
        }),
      });
      const driver = new TestableNtmDriver(client);
      const config = createTestConfig();
      await driver.spawn(config);
      await expect(driver.terminate(config.id)).rejects.toThrow(
        "process still running",
      );
      expect(driver.events.some((event) => event.type === "terminated")).toBe(
        false,
      );
      expect(client.removePane).not.toHaveBeenCalled();
      await expect(driver.send(config.id, "unsafe")).rejects.toThrow(
        "admission is closed",
      );
      fail = false;
      await driver.terminate(config.id, false);
      expect(driver.getSessions().size).toBe(0);
    });

    it("reconciles a lost removal receipt without touching the replacement pane", async () => {
      const client = createMockNtmClient({
        removePane: mock(async () => {
          throw new Error("lost receipt");
        }),
        paneAddresses: mock(async (session) => ({
          success: true,
          timestamp,
          session,
          multi_window: false,
          panes: [
            { selector: "0", pane_id: "%10", type: "user" },
            { selector: "1", pane_id: "%99", type: "claude" },
          ],
        })),
      });
      const driver = new TestableNtmDriver(client);
      const config = createTestConfig();
      await driver.spawn(config);
      await driver.terminate(config.id, false);
      expect(client.stop).toHaveBeenCalledTimes(1);
      expect(client.removePane).toHaveBeenCalledTimes(1);
      expect(driver.getSessions().size).toBe(0);
    });

    it("waits for in-flight delivery before stopping and fences new prompts during termination", async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const client = createMockNtmClient({
        send: mock(async (session) => {
          await gate;
          return {
            success: true,
            timestamp,
            session,
            sent_at: timestamp,
            blocked: false,
            targets: ["1"],
            successful: ["1"],
            failed: [],
          };
        }),
      });
      const driver = new TestableNtmDriver(client);
      const config = createTestConfig();
      await driver.spawn(config);
      const sending = driver.send(config.id, "first");
      const stopping = driver.terminate(config.id, false);
      await Promise.resolve();
      expect(client.stop).not.toHaveBeenCalled();
      await expect(driver.send(config.id, "second")).rejects.toThrow();
      release();
      await sending;
      await stopping;
      expect(client.send).toHaveBeenCalledTimes(1);
      expect(client.stop).toHaveBeenCalledTimes(1);
    });

    it("filters by physical ID, reads canonical tail keys, and emits only new lines", async () => {
      let lines = ["one", "two"];
      const client = createMockNtmClient({
        tail: mock(async (session) => tailReceipt(session, lines)),
      });
      const driver = new TestableNtmDriver(client);
      const config = createTestConfig();
      await driver.spawn(config);
      await driver.testPollOutput(config.id);
      const lastActivity = (await driver.getState(config.id)).lastActivityAt;
      await Bun.sleep(2);
      await driver.testPollOutput(config.id);
      expect((await driver.getState(config.id)).lastActivityAt).toEqual(
        lastActivity,
      );
      lines = ["two", "three"];
      await driver.testPollOutput(config.id);
      expect(client.tail).toHaveBeenLastCalledWith(
        generateNtmSessionName({ config }),
        { lines: 50, panes: ["%17"] },
      );
      const output = driver.events.filter((event) => event.type === "output");
      expect(output).toHaveLength(3);
    });

    it("ignores stale poll completion across a send and does not overlap polls", async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const client = createMockNtmClient({
        tail: mock(async (session) => {
          await gate;
          return tailReceipt(session);
        }),
      });
      const driver = new TestableNtmDriver(client);
      const config = createTestConfig();
      await driver.spawn(config);
      const polling = driver.testPollOutput(config.id);
      await driver.testPollOutput(config.id);
      expect(client.tail).toHaveBeenCalledTimes(1);
      await driver.send(config.id, "new work");
      release();
      await polling;
      expect((await driver.getState(config.id)).activityState).toBe("working");
    });

    it("requires confirmed interruption before reopening an uncertain send", async () => {
      const client = createMockNtmClient({
        send: mock(async () => {
          throw new Error("lost delivery receipt");
        }),
      });
      const driver = new TestableNtmDriver(client);
      const config = createTestConfig();
      await driver.spawn(config);
      await expect(driver.send(config.id, "work")).rejects.toThrow(
        "lost delivery receipt",
      );
      await expect(driver.send(config.id, "work")).rejects.toThrow(
        "admission is closed",
      );
      expect(client.send).toHaveBeenCalledTimes(1);
      await driver.interrupt(config.id);
      expect(driver.getSessions().get(config.id)?.monitorFailed).toBe(false);
      expect((await driver.getState(config.id)).activityState).toBe("idle");
    });

    it("does not mistake stale or unknown observations for a healthy idle agent", async () => {
      for (const observation of [
        { observation_freshness: "stale" },
        { capture_provenance: "unavailable" },
        { state: "unknown" },
      ]) {
        const client = createMockNtmClient({
          tail: mock(async (session) => {
            const receipt = tailReceipt(session);
            Object.assign(receipt.panes["1"] ?? {}, observation);
            return receipt;
          }),
        });
        const driver = new TestableNtmDriver(client, {
          maxConsecutivePollErrors: 1,
        });
        const config = createTestConfig();
        await driver.spawn(config);
        await driver.testPollOutput(config.id);
        expect((await driver.getState(config.id)).activityState).toBe("error");
        expect(driver.events.some((event) => event.type === "terminated")).toBe(
          false,
        );
      }
    });

    it("reports unavailable context and health honestly when no owned pane is observed", async () => {
      const driver = new TestableNtmDriver(createMockNtmClient());
      const config = createTestConfig();
      await driver.spawn(config);
      await expect(driver.getContext(config.id)).rejects.toThrow(
        "did not report context",
      );
      expect((await driver.getHealth(config.id)).healthy).toBe(false);
    });
  });
});
