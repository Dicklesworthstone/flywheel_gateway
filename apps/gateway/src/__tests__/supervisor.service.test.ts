/**
 * Tests for Supervisor Service.
 *
 * Tests for daemon management, restart policies, and status tracking.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  _clearSupervisor,
  DaemonNotFoundError,
  type DaemonSpec,
  initializeSupervisor,
  type SupervisorService,
} from "../services/supervisor.service";

// ============================================================================
// Test Fixtures
// ============================================================================

const TEST_SPECS: DaemonSpec[] = [
  {
    name: "test-daemon",
    command: ["echo", "test"],
    port: 9999,
    restartPolicy: "always",
    maxRestarts: 3,
    restartDelayMs: 100,
  },
  {
    name: "no-restart-daemon",
    command: ["echo", "no-restart"],
    restartPolicy: "never",
    maxRestarts: 0,
    restartDelayMs: 100,
  },
  {
    name: "on-failure-daemon",
    command: ["echo", "on-failure"],
    restartPolicy: "on-failure",
    maxRestarts: 2,
    restartDelayMs: 100,
  },
];

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline)
      throw new Error("Timed out waiting for daemon state");
    await Bun.sleep(5);
  }
}

// ============================================================================
// Test Setup
// ============================================================================

describe("SupervisorService", () => {
  let service: SupervisorService;
  const healthServers: Array<ReturnType<typeof Bun.serve>> = [];

  function manageDaemon(overrides: Partial<DaemonSpec> = {}): void {
    service = initializeSupervisor([
      {
        name: "managed-daemon",
        command: [
          process.execPath,
          "-e",
          'console.log("booted"); setInterval(() => {}, 1000);',
        ],
        restartPolicy: "on-failure",
        maxRestarts: 2,
        restartDelayMs: 10,
        maxRestartDelayMs: 20,
        stopTimeoutMs: 200,
        healthCheckIntervalMs: 10,
        healthCheckTimeoutMs: 100,
        healthStartupGraceMs: 0,
        healthFailureThreshold: 2,
        ...overrides,
      },
    ]);
  }

  function healthEndpoint(fetch: () => Response | Promise<Response>): number {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
    healthServers.push(server);
    return server.port!;
  }

  beforeEach(() => {
    _clearSupervisor();
    service = initializeSupervisor(TEST_SPECS);
  });

  afterEach(async () => {
    // Stop all daemons after each test
    try {
      await service.stopAll();
    } catch {
      // Ignore errors during cleanup
    }
    await Promise.all(
      healthServers.splice(0).map((server) => server.stop(true)),
    );
    _clearSupervisor();
  });

  // ==========================================================================
  // Initialization Tests
  // ==========================================================================

  describe("initialization", () => {
    test("initializes with provided specs", () => {
      const names = service.getDaemonNames();
      expect(names).toHaveLength(3);
      expect(names).toContain("test-daemon");
      expect(names).toContain("no-restart-daemon");
      expect(names).toContain("on-failure-daemon");
    });

    test("starts with all daemons stopped", () => {
      const statuses = service.getStatus();
      expect(statuses).toHaveLength(3);
      for (const status of statuses) {
        expect(status.status).toBe("stopped");
        expect(status.restartCount).toBe(0);
      }
    });

    test("reports isStarted as false initially", () => {
      expect(service.isStarted()).toBe(false);
    });
  });

  // ==========================================================================
  // Status Tests
  // ==========================================================================

  describe("getStatus", () => {
    test("returns status for all daemons", () => {
      const statuses = service.getStatus();
      expect(statuses).toHaveLength(3);

      const names = statuses.map((s) => s.name);
      expect(names).toContain("test-daemon");
      expect(names).toContain("no-restart-daemon");
      expect(names).toContain("on-failure-daemon");
    });

    test("includes port from spec", () => {
      const statuses = service.getStatus();
      const testDaemon = statuses.find((s) => s.name === "test-daemon");
      expect(testDaemon?.port).toBe(9999);
    });
  });

  describe("getDaemonStatus", () => {
    test("returns status for specific daemon", () => {
      const status = service.getDaemonStatus("test-daemon");
      expect(status.name).toBe("test-daemon");
      expect(status.status).toBe("stopped");
      expect(status.port).toBe(9999);
    });

    test("throws DaemonNotFoundError for unknown daemon", () => {
      expect(() => service.getDaemonStatus("unknown")).toThrow(
        DaemonNotFoundError,
      );
    });
  });

  // ==========================================================================
  // Start/Stop Tests
  // ==========================================================================

  describe("startDaemon", () => {
    test("starts daemon and updates status", async () => {
      const state = await service.startDaemon("test-daemon");

      expect(state.name).toBe("test-daemon");
      expect(state.status).toBe("starting");
      expect(state.pid).toBeDefined();
      expect(state.startedAt).toBeDefined();
    });

    test("throws DaemonNotFoundError for unknown daemon", async () => {
      await expect(service.startDaemon("unknown")).rejects.toThrow(
        DaemonNotFoundError,
      );
    });

    test("returns existing state if daemon already running", async () => {
      // Start daemon
      await service.startDaemon("test-daemon");

      // Try to start again
      const state = await service.startDaemon("test-daemon");

      // Should return existing state without error
      expect(state.name).toBe("test-daemon");
    });
  });

  describe("stopDaemon", () => {
    test("stops running daemon", async () => {
      await service.startDaemon("test-daemon");
      const state = await service.stopDaemon("test-daemon");

      expect(state.status).toBe("stopped");
      expect(state.stoppedAt).toBeDefined();
      expect(state.pid).toBeUndefined();
    });

    test("returns stopped state if daemon not running", async () => {
      const state = await service.stopDaemon("test-daemon");
      expect(state.status).toBe("stopped");
    });

    test("throws DaemonNotFoundError for unknown daemon", async () => {
      await expect(service.stopDaemon("unknown")).rejects.toThrow(
        DaemonNotFoundError,
      );
    });
  });

  describe("restartDaemon", () => {
    test("restarts daemon and resets restart count", async () => {
      // Use no-restart-daemon to avoid auto-restart incrementing the count
      await service.startDaemon("no-restart-daemon");

      // Restart
      const state = await service.restartDaemon("no-restart-daemon");

      expect(state.status).toBe("starting");
      expect(state.restartCount).toBe(0);
    });

    test("throws DaemonNotFoundError for unknown daemon", async () => {
      await expect(service.restartDaemon("unknown")).rejects.toThrow(
        DaemonNotFoundError,
      );
    });
  });

  // ==========================================================================
  // Bulk Operations Tests
  // ==========================================================================

  describe("startAll", () => {
    test("starts all daemons", async () => {
      await service.startAll();

      expect(service.isStarted()).toBe(true);

      const statuses = service.getStatus();
      for (const status of statuses) {
        expect(["starting", "running"]).toContain(status.status);
      }
    });
  });

  describe("stopAll", () => {
    test("stops all running daemons", async () => {
      await service.startAll();
      await service.stopAll();

      expect(service.isStarted()).toBe(false);

      const statuses = service.getStatus();
      for (const status of statuses) {
        expect(status.status).toBe("stopped");
      }
    });
  });

  // ==========================================================================
  // Logs Tests
  // ==========================================================================

  describe("getLogs", () => {
    test("returns empty array for daemon with no logs", () => {
      const logs = service.getLogs("test-daemon");
      expect(logs).toEqual([]);
    });

    test("throws DaemonNotFoundError for unknown daemon", () => {
      expect(() => service.getLogs("unknown")).toThrow(DaemonNotFoundError);
    });

    test("respects limit parameter", async () => {
      // Start daemon to generate some logs
      await service.startDaemon("test-daemon");
      await Bun.sleep(200);

      const logs = service.getLogs("test-daemon", 5);
      expect(logs.length).toBeLessThanOrEqual(5);
    });
  });

  // ==========================================================================
  // Restart Policy Tests
  // ==========================================================================

  describe("restart policies", () => {
    test("'never' policy does not restart on exit", async () => {
      await service.startDaemon("no-restart-daemon");

      // Wait for process to exit (echo exits immediately)
      await Bun.sleep(200);

      const status = service.getDaemonStatus("no-restart-daemon");
      // Should be stopped, not restarting
      expect(status.restartCount).toBe(0);
    });

    test("'always' policy actually respawns clean exits and stops at its budget", async () => {
      await service.startDaemon("test-daemon");
      await waitUntil(
        () => service.getDaemonStatus("test-daemon").status === "failed",
      );
      await waitUntil(() => service.getLogs("test-daemon").length === 4);

      const state = service.getDaemonStatus("test-daemon");
      expect(state.restartCount).toBe(3);
      expect(state.pid).toBeUndefined();
      expect(state.lastError).toContain("Max restarts (3) exceeded");
    });

    test("'on-failure' respawns crashes but leaves successful exits stopped", async () => {
      manageDaemon({
        command: [
          process.execPath,
          "-e",
          'console.log("crash"); process.exit(1);',
        ],
      });
      await service.startDaemon("managed-daemon");
      await waitUntil(
        () => service.getDaemonStatus("managed-daemon").status === "failed",
      );
      await waitUntil(() => service.getLogs("managed-daemon").length === 3);
      expect(service.getDaemonStatus("managed-daemon").restartCount).toBe(2);

      await service.stopAll();
      manageDaemon({
        command: [process.execPath, "-e", 'console.log("done");'],
      });
      await service.startDaemon("managed-daemon");
      await waitUntil(
        () => service.getDaemonStatus("managed-daemon").status === "stopped",
      );
      await Bun.sleep(60);
      expect(service.getDaemonStatus("managed-daemon").restartCount).toBe(0);
      expect(service.getLogs("managed-daemon")).toHaveLength(1);
    });

    test("manual stop cannot be undone by a delayed process exit callback", async () => {
      manageDaemon({ restartPolicy: "always" });
      await service.startDaemon("managed-daemon");
      await waitUntil(() => service.getLogs("managed-daemon").length > 0);
      await service.stopDaemon("managed-daemon");
      await Bun.sleep(80);

      const state = service.getDaemonStatus("managed-daemon");
      expect(state.status).toBe("stopped");
      expect(state.pid).toBeUndefined();
      expect(state.restartCount).toBe(0);
      expect(service.getLogs("managed-daemon")).toHaveLength(1);
    });

    test("manual stop cancels a queued automatic restart", async () => {
      manageDaemon({
        command: [
          process.execPath,
          "-e",
          'console.log("crash"); process.exit(1);',
        ],
        restartDelayMs: 150,
        maxRestartDelayMs: 150,
      });
      await service.startDaemon("managed-daemon");
      await waitUntil(
        () => service.getDaemonStatus("managed-daemon").restartCount === 1,
      );
      await service.stopDaemon("managed-daemon");
      await Bun.sleep(200);
      expect(service.getDaemonStatus("managed-daemon").status).toBe("stopped");
      expect(service.getLogs("managed-daemon")).toHaveLength(1);
    });

    test("manual restart waits for the previous process and a later stop wins", async () => {
      manageDaemon({
        restartPolicy: "always",
        command: [
          process.execPath,
          "-e",
          'process.on("SIGTERM", () => setTimeout(() => process.exit(0), 70)); console.log("booted"); setInterval(() => {}, 1000);',
        ],
      });
      await service.startDaemon("managed-daemon");
      await waitUntil(() => service.getLogs("managed-daemon").length > 0);
      const restarting = service.restartDaemon("managed-daemon");
      expect(service.getDaemonStatus("managed-daemon").status).toBe("stopping");
      const stopping = service.stopDaemon("managed-daemon");
      await Promise.all([restarting, stopping]);
      await Bun.sleep(80);
      expect(service.getDaemonStatus("managed-daemon").status).toBe("stopped");
      expect(service.getDaemonStatus("managed-daemon").pid).toBeUndefined();
      expect(service.getLogs("managed-daemon")).toHaveLength(1);
    });

    test("termination escalates when a daemon ignores SIGTERM", async () => {
      manageDaemon({
        restartPolicy: "always",
        stopTimeoutMs: 40,
        command: [
          process.execPath,
          "-e",
          'process.on("SIGTERM", () => {}); console.log("booted"); setInterval(() => {}, 1000);',
        ],
      });
      await service.startDaemon("managed-daemon");
      await waitUntil(() => service.getLogs("managed-daemon").length > 0);
      const pid = service.getDaemonStatus("managed-daemon").pid!;
      await service.stopDaemon("managed-daemon");
      expect(service.getDaemonStatus("managed-daemon").status).toBe("stopped");
      expect(() => process.kill(pid, 0)).toThrow();
    });
  });

  describe("health-driven recovery", () => {
    test("persistent unhealthy responses restart the real process within the configured budget", async () => {
      const port = healthEndpoint(
        () => new Response("unhealthy", { status: 503 }),
      );
      manageDaemon({ port, healthEndpoint: "/health" });
      await service.startDaemon("managed-daemon");
      await waitUntil(
        () => service.getDaemonStatus("managed-daemon").status === "failed",
      );

      const state = service.getDaemonStatus("managed-daemon");
      expect(state.restartCount).toBe(2);
      expect(state.health).toBe("unhealthy");
      expect(state.lastError).toContain("HTTP 503");
      expect(state.lastHealthCheck).toBeInstanceOf(Date);
      expect(state.pid).toBeUndefined();
    });

    test("startup grace and transient failures do not consume restart attempts", async () => {
      let healthy = false;
      const port = healthEndpoint(
        () => new Response(null, { status: healthy ? 200 : 503 }),
      );
      manageDaemon({
        port,
        healthEndpoint: "/health",
        healthStartupGraceMs: 200,
        healthFailureThreshold: 5,
      });
      await service.startDaemon("managed-daemon");
      await waitUntil(
        () =>
          service.getDaemonStatus("managed-daemon").lastHealthCheck !==
          undefined,
      );
      expect(
        service.getDaemonStatus("managed-daemon").consecutiveHealthFailures,
      ).toBe(0);
      expect(service.getDaemonStatus("managed-daemon").health).toBe("unknown");
      healthy = true;
      await waitUntil(
        () => service.getDaemonStatus("managed-daemon").status === "running",
      );
      const originalPid = service.getDaemonStatus("managed-daemon").pid;

      healthy = false;
      await waitUntil(
        () =>
          (service.getDaemonStatus("managed-daemon")
            .consecutiveHealthFailures ?? 0) > 0,
      );
      healthy = true;
      await waitUntil(
        () =>
          service.getDaemonStatus("managed-daemon")
            .consecutiveHealthFailures === 0,
      );
      expect(service.getDaemonStatus("managed-daemon").pid).toBe(originalPid);
      expect(service.getDaemonStatus("managed-daemon").restartCount).toBe(0);
      expect(
        service.getDaemonStatus("managed-daemon").lastError,
      ).toBeUndefined();
    });

    test("never policy exposes unhealthy status and recovers without killing the process", async () => {
      let healthy = false;
      const port = healthEndpoint(
        () => new Response(null, { status: healthy ? 200 : 503 }),
      );
      manageDaemon({ port, healthEndpoint: "/health", restartPolicy: "never" });
      await service.startDaemon("managed-daemon");
      const pid = service.getDaemonStatus("managed-daemon").pid;
      await waitUntil(
        () => service.getDaemonStatus("managed-daemon").health === "unhealthy",
      );
      healthy = true;
      await waitUntil(
        () => service.getDaemonStatus("managed-daemon").health === "healthy",
      );
      expect(service.getDaemonStatus("managed-daemon").status).toBe("running");
      expect(service.getDaemonStatus("managed-daemon").pid).toBe(pid);
      expect(service.getDaemonStatus("managed-daemon").restartCount).toBe(0);
    });

    test("slow health probes never overlap and their late responses cannot revive a stopped daemon", async () => {
      let active = 0;
      let maximumActive = 0;
      let requests = 0;
      const port = healthEndpoint(async () => {
        active++;
        requests++;
        maximumActive = Math.max(maximumActive, active);
        await Bun.sleep(60);
        active--;
        return new Response("ok");
      });
      manageDaemon({
        port,
        healthEndpoint: "/health",
        healthCheckTimeoutMs: 200,
      });
      await service.startDaemon("managed-daemon");
      await waitUntil(() => requests >= 2);
      expect(maximumActive).toBe(1);
      await service.stopDaemon("managed-daemon");
      await Bun.sleep(100);
      expect(service.getDaemonStatus("managed-daemon").status).toBe("stopped");
      expect(service.getDaemonStatus("managed-daemon").pid).toBeUndefined();
      expect(service.getDaemonStatus("managed-daemon").restartCount).toBe(0);
    });
  });

  // ==========================================================================
  // Error Handling Tests
  // ==========================================================================

  describe("error handling", () => {
    test("DaemonNotFoundError includes daemon name", () => {
      try {
        service.getDaemonStatus("nonexistent");
      } catch (error) {
        expect(error).toBeInstanceOf(DaemonNotFoundError);
        expect((error as DaemonNotFoundError).daemonName).toBe("nonexistent");
      }
    });
  });
});
