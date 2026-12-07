/**
 * Tests for the Driver Registry.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import type {
  AgentDriver,
  AgentDriverType,
  DriverCapabilities,
} from "../interface";
import { DriverRegistry } from "../registry";
import type {
  AgentAccountBinding,
  AgentConfig,
  AgentEvent,
  AgentState,
  OutputLine,
  SendResult,
  SpawnResult,
} from "../types";

/**
 * Create a mock driver for testing.
 */
function createMockDriver(type: AgentDriverType, healthy = true): AgentDriver {
  const capabilities: DriverCapabilities = {
    accountIsolation: type === "sdk",
    structuredEvents:
      type === "sdk" || type === "acp" || type === "claude_code_ws",
    toolCalls: type === "sdk" || type === "acp" || type === "claude_code_ws",
    fileOperations:
      type === "sdk" || type === "acp" || type === "claude_code_ws",
    terminalAttach: type === "tmux",
    diffRendering: type === "acp",
    checkpoint: type !== "tmux" && type !== "claude_code_ws",
    interrupt: true,
    streaming: true,
  };

  return {
    driverId: `${type}-test`,
    driverType: type,
    getCapabilities: () => capabilities,
    isHealthy: async () => healthy,
    spawn: async (config: AgentConfig): Promise<SpawnResult> => {
      const now = new Date();
      return {
        agent: {
          id: config.id,
          config,
          driverId: `${type}-test`,
          driverType: type,
          activityState: "idle",
          tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          contextHealth: "healthy",
          startedAt: now,
          lastActivityAt: now,
        },
      };
    },
    getState: async (_agentId: string): Promise<AgentState> => {
      throw new Error("Not implemented in mock");
    },
    terminate: async (
      _agentId: string,
      _graceful?: boolean,
    ): Promise<void> => {},
    send: async (_agentId: string, _message: string): Promise<SendResult> => {
      return { messageId: "msg_123", queued: false };
    },
    interrupt: async (_agentId: string): Promise<void> => {},
    getOutput: async (
      _agentId: string,
      _since?: Date,
      _limit?: number,
    ): Promise<OutputLine[]> => {
      return [];
    },
    subscribe: async function* (_agentId: string): AsyncIterable<AgentEvent> {
      // Empty async generator
    },
  };
}

describe("DriverRegistry", () => {
  let registry: DriverRegistry;

  beforeEach(() => {
    registry = new DriverRegistry();
  });

  describe("register", () => {
    it("should register a driver", () => {
      registry.register({
        type: "sdk",
        factory: async () => createMockDriver("sdk"),
        description: "Mock SDK driver",
        defaultCapabilities: createMockDriver("sdk").getCapabilities(),
      });

      expect(registry.has("sdk")).toBe(true);
    });

    it("should unregister a driver", () => {
      registry.register({
        type: "sdk",
        factory: async () => createMockDriver("sdk"),
        description: "Mock SDK driver",
        defaultCapabilities: createMockDriver("sdk").getCapabilities(),
      });

      registry.unregister("sdk");
      expect(registry.has("sdk")).toBe(false);
    });
  });

  describe("getDriver", () => {
    it("should create and return a driver instance", async () => {
      registry.register({
        type: "sdk",
        factory: async () => createMockDriver("sdk"),
        description: "Mock SDK driver",
        defaultCapabilities: createMockDriver("sdk").getCapabilities(),
      });

      const driver = await registry.getDriver("sdk");
      expect(driver.driverType).toBe("sdk");
    });

    it("should cache driver instances", async () => {
      let factoryCallCount = 0;
      registry.register({
        type: "sdk",
        factory: async () => {
          factoryCallCount++;
          return createMockDriver("sdk");
        },
        description: "Mock SDK driver",
        defaultCapabilities: createMockDriver("sdk").getCapabilities(),
      });

      await registry.getDriver("sdk");
      await registry.getDriver("sdk");
      expect(factoryCallCount).toBe(1);
    });

    it("should throw for unregistered driver type", async () => {
      await expect(registry.getDriver("sdk")).rejects.toThrow(
        "Driver type not registered",
      );
    });

    it("shares one driver when concurrent spawns initialize the same backend", async () => {
      let calls = 0;
      registry.register({
        type: "sdk",
        factory: async () => {
          calls++;
          await Promise.resolve();
          return createMockDriver("sdk");
        },
        description: "SDK",
        defaultCapabilities: createMockDriver("sdk").getCapabilities(),
      });
      const drivers = await Promise.all([
        registry.getDriver("sdk"),
        registry.getDriver("sdk"),
        registry.getDriver("sdk"),
      ]);
      expect(calls).toBe(1);
      expect(drivers[0]).toBe(drivers[1]);
      expect(drivers[1]).toBe(drivers[2]);
    });

    it("allows retry after failed initialization", async () => {
      let calls = 0;
      registry.register({
        type: "sdk",
        factory: async () => {
          if (++calls === 1) throw new Error("temporary failure");
          return createMockDriver("sdk");
        },
        description: "SDK",
        defaultCapabilities: createMockDriver("sdk").getCapabilities(),
      });
      await expect(registry.getDriver("sdk")).rejects.toThrow(
        "temporary failure",
      );
      expect((await registry.getDriver("sdk")).driverType).toBe("sdk");
      expect(calls).toBe(2);
    });

    it("rejects sharing an instance ID between different backends", async () => {
      for (const type of ["sdk", "acp"] as const) {
        registry.register({
          type,
          factory: async () => createMockDriver(type),
          description: type,
          defaultCapabilities: createMockDriver(type).getCapabilities(),
        });
      }
      await registry.getDriver("sdk", { driverId: "shared" });
      await expect(
        registry.getDriver("acp", { driverId: "shared" }),
      ).rejects.toThrow("already belongs to sdk");
    });
  });

  describe("selectDriver", () => {
    beforeEach(() => {
      registry.register({
        type: "sdk",
        factory: async () => createMockDriver("sdk"),
        description: "Mock SDK driver",
        defaultCapabilities: createMockDriver("sdk").getCapabilities(),
      });
      registry.register({
        type: "claude_code_ws",
        factory: async () => createMockDriver("claude_code_ws"),
        description: "Mock Claude Code WS driver",
        defaultCapabilities:
          createMockDriver("claude_code_ws").getCapabilities(),
      });
      registry.register({
        type: "acp",
        factory: async () => createMockDriver("acp"),
        description: "Mock ACP driver",
        defaultCapabilities: createMockDriver("acp").getCapabilities(),
      });
      registry.register({
        type: "tmux",
        factory: async () => createMockDriver("tmux"),
        description: "Mock Tmux driver",
        defaultCapabilities: createMockDriver("tmux").getCapabilities(),
      });
    });

    it("should select preferred type when available and healthy", async () => {
      const result = await registry.selectDriver({ preferredType: "acp" });
      expect(result.type).toBe("acp");
    });

    it("should select Claude Code WS when explicitly preferred", async () => {
      const result = await registry.selectDriver({
        preferredType: "claude_code_ws",
      });
      expect(result.type).toBe("claude_code_ws");
    });

    it("should fall back to SDK when no preference given", async () => {
      const result = await registry.selectDriver();
      expect(result.type).toBe("sdk");
    });

    it("checks the selected account without probing ambient credentials", async () => {
      const account: AgentAccountBinding = {
        accountId: "profile-alice",
        workspaceId: "workspace-a",
        provider: "claude",
      };
      const checked: AgentAccountBinding[] = [];
      const driver = createMockDriver("sdk", false);
      let ambientChecks = 0;
      driver.isHealthy = async () => {
        ambientChecks++;
        return false;
      };
      driver.isAccountHealthy = async (binding) => {
        checked.push(binding);
        return true;
      };
      registry.register({
        type: "sdk",
        factory: async () => driver,
        description: "Account-aware SDK",
        supportedProviders: ["claude"],
        defaultCapabilities: driver.getCapabilities(),
      });
      expect((await registry.selectDriver({ account })).driver).toBe(driver);
      expect(checked).toEqual([account]);
      expect(ambientChecks).toBe(0);
    });

    it("never drops an account binding into ambient fallback or evicts another session's owner", async () => {
      const sdk = createMockDriver("sdk");
      sdk.isAccountHealthy = async () => false;
      let ambientChecks = 0;
      const initialized: AgentDriverType[] = [];
      for (const type of ["sdk", "claude_code_ws", "acp", "tmux"] as const) {
        const driver = type === "sdk" ? sdk : createMockDriver(type);
        driver.isHealthy = async () => {
          ambientChecks++;
          return true;
        };
        registry.register({
          type,
          factory: async () => {
            initialized.push(type);
            return driver;
          },
          description: type,
          defaultCapabilities: driver.getCapabilities(),
        });
      }
      await expect(
        registry.selectDriver({
          account: {
            accountId: "expired-profile",
            workspaceId: "workspace-a",
            provider: "claude",
          },
        }),
      ).rejects.toThrow("cannot isolate the selected account");
      expect(ambientChecks).toBe(0);
      expect(initialized).toEqual(["sdk"]);
      expect(registry.getInstances()).toContain(sdk);
    });

    it("rejects an account/provider mismatch before instantiating a backend", async () => {
      await expect(
        registry.selectDriver({
          provider: "codex",
          account: {
            accountId: "claude-profile",
            workspaceId: "workspace-a",
            provider: "claude",
          },
        }),
      ).rejects.toThrow("does not match the requested provider");
      expect(registry.getInstances()).toEqual([]);
    });

    it("should skip drivers that don't meet capability requirements", async () => {
      const result = await registry.selectDriver({
        requiredCapabilities: ["terminalAttach"],
      });
      expect(result.type).toBe("tmux");
    });

    it("should throw when no driver meets requirements", async () => {
      await expect(
        registry.selectDriver({
          requiredCapabilities: ["structuredEvents", "terminalAttach"],
        }),
      ).rejects.toThrow("No suitable driver found");
    });

    it("does not initialize or probe fallback backends when the preferred type is pinned", async () => {
      const initialized: string[] = [];
      for (const type of ["sdk", "claude_code_ws", "acp", "tmux"] as const) {
        registry.register({
          type,
          factory: async () => {
            initialized.push(type);
            return createMockDriver(type, type !== "sdk");
          },
          description: type,
          defaultCapabilities: createMockDriver(type).getCapabilities(),
        });
      }
      await expect(
        registry.selectDriver({ preferredType: "sdk", allowFallback: false }),
      ).rejects.toThrow("Driver sdk is unhealthy");
      expect(initialized).toEqual(["sdk"]);
    });

    it("rejects an incompatible provider pin before creating any backend", async () => {
      registry.register({
        type: "sdk",
        factory: async () => createMockDriver("sdk"),
        description: "Claude SDK",
        supportedProviders: ["claude"],
        defaultCapabilities: createMockDriver("sdk").getCapabilities(),
      });
      await expect(
        registry.selectDriver({
          preferredType: "sdk",
          allowFallback: false,
          provider: "codex",
        }),
      ).rejects.toThrow("Driver sdk does not support provider codex");
      expect(registry.getInstances()).toEqual([]);
    });

    it("requires an explicit type when fallback is disabled", async () => {
      await expect(
        registry.selectDriver({ allowFallback: false }),
      ).rejects.toThrow("A preferred driver type is required");
      expect(registry.getInstances()).toEqual([]);
    });

    it("checks runtime accounting capability instead of trusting registration metadata", async () => {
      const unmetered = createMockDriver("sdk");
      let probes = 0;
      unmetered.isHealthy = async () => {
        probes++;
        return true;
      };
      registry.register({
        type: "sdk",
        factory: async () => unmetered,
        description: "SDK configured without accounting",
        defaultCapabilities: {
          ...unmetered.getCapabilities(),
          usageAccounting: true,
        },
      });
      await expect(
        registry.selectDriver({
          preferredType: "sdk",
          allowFallback: false,
          requiredCapabilities: ["usageAccounting"],
        }),
      ).rejects.toThrow("Driver sdk lacks required runtime capabilities");
      expect(probes).toBe(0);
    });

    it("skips a healthy preferred driver that cannot execute the provider", async () => {
      for (const type of ["sdk", "claude_code_ws", "acp"] as const) {
        registry.register({
          type,
          factory: async () => createMockDriver(type),
          description: type,
          defaultCapabilities: createMockDriver(type).getCapabilities(),
          supportedProviders: ["claude"],
        });
      }
      const result = await registry.selectDriver({
        preferredType: "sdk",
        provider: "codex",
      });
      expect(result.type).toBe("tmux");
      expect(result.warnings).toContain(
        "Driver sdk does not support provider codex",
      );
    });

    it("falls back when preferred initialization throws", async () => {
      let calls = 0;
      registry.register({
        type: "sdk",
        factory: async () => {
          calls++;
          throw new Error("missing credentials");
        },
        description: "SDK",
        defaultCapabilities: createMockDriver("sdk").getCapabilities(),
      });
      const result = await registry.selectDriver({ preferredType: "sdk" });
      expect(result.type).toBe("claude_code_ws");
      expect(calls).toBe(1);
      expect(
        result.warnings?.some((warning) =>
          warning.includes("missing credentials"),
        ),
      ).toBe(true);
    });

    it("recreates an unavailable backend so later spawns can pick up repaired configuration", async () => {
      let available = false;
      registry.register({
        type: "sdk",
        factory: async () => createMockDriver("sdk", available),
        description: "SDK",
        defaultCapabilities: createMockDriver("sdk").getCapabilities(),
      });
      expect((await registry.selectDriver()).type).toBe("claude_code_ws");
      available = true;
      expect((await registry.selectDriver()).type).toBe("sdk");
    });
  });

  describe("checkHealth", () => {
    it("should check health of all instances", async () => {
      registry.register({
        type: "sdk",
        factory: async () => createMockDriver("sdk", true),
        description: "Mock SDK driver",
        defaultCapabilities: createMockDriver("sdk").getCapabilities(),
      });

      await registry.getDriver("sdk");
      const health = await registry.checkHealth();

      expect(health.get("sdk-default")).toBe(true);
    });
  });
});
