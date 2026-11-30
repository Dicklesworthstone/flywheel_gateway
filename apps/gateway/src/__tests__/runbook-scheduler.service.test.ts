import { afterEach, describe, expect, test } from "bun:test";
import {
  clearConfigCache,
  flywheelConfigSchema,
  loadConfig,
  type RunbookConfig,
} from "../services/config.service";
import type { MaintenanceMode } from "../services/maintenance.service";
import type { AgentRecoveryTelemetry } from "../services/runbook.service";
import {
  RunbookScheduler,
  type RunbookSchedulerDependencies,
} from "../services/runbook-scheduler.service";

const schedulers = new Set<RunbookScheduler>();
const releaseDeferred = new Set<() => void>();
const originalEnv = new Map<string, string | undefined>();

function deferred<T>(fallback: T) {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  releaseDeferred.add(() => resolve(fallback));
  return { promise, resolve };
}

function setEnv(key: string, value: string | undefined) {
  if (!originalEnv.has(key)) originalEnv.set(key, process.env[key]);
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function harness() {
  const settings: RunbookConfig = {
    autoRecoveryEnabled: true,
    pollIntervalMs: 10_000,
  };
  const gateway: { mode: MaintenanceMode } = { mode: "running" };
  const events: string[] = [];
  const recoveries: Array<{ agentId: string; source: string }> = [];
  const errors: Array<{ error: unknown; agentId?: string }> = [];
  const tasks: Array<{
    run: () => Promise<void>;
    delayMs: number;
    cancelled: boolean;
    fired: boolean;
  }> = [];
  const dependencies: RunbookSchedulerDependencies = {
    getConfig: () => settings,
    getMaintenanceMode: () => gateway.mode,
    listAgents: async () => {
      events.push("list");
      return {
        agents: [{ agentId: "agent-a", state: "stalled" }],
        pagination: { hasMore: false },
      };
    },
    collectTelemetry: async (agentId) => {
      events.push(`collect:${agentId}`);
      return { agentId, stuckDurationSeconds: 120 };
    },
    triggerRecovery: async (telemetry, options) => {
      events.push(`recover:${telemetry.agentId}`);
      recoveries.push({ agentId: telemetry.agentId, source: options.source });
    },
    schedule: (run, delayMs) => {
      const task = { run, delayMs, cancelled: false, fired: false };
      tasks.push(task);
      return () => {
        task.cancelled = true;
      };
    },
    onError: (error, agentId) => {
      errors.push({ error, ...(agentId !== undefined && { agentId }) });
    },
  };
  const scheduler = new RunbookScheduler(dependencies);
  schedulers.add(scheduler);
  const pendingTasks = () =>
    tasks.filter((task) => !task.cancelled && !task.fired);
  const runNext = () => {
    const task = pendingTasks()[0];
    if (!task) throw new Error("No scheduled runbook evaluation");
    task.fired = true;
    return task.run();
  };
  return {
    settings,
    gateway,
    events,
    recoveries,
    errors,
    dependencies,
    scheduler,
    tasks,
    pendingTasks,
    runNext,
  };
}

afterEach(async () => {
  const stopped = Array.from(schedulers, (scheduler) => scheduler.stop());
  for (const release of releaseDeferred) release();
  await Promise.all(stopped);
  schedulers.clear();
  releaseDeferred.clear();
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  originalEnv.clear();
  clearConfigCache();
});

describe("Automatic runbook configuration", () => {
  test("keeps automatic recovery off by default and bounds its polling interval", () => {
    expect(flywheelConfigSchema.parse({}).runbooks).toEqual({
      autoRecoveryEnabled: false,
      pollIntervalMs: 10_000,
    });
    for (const pollIntervalMs of [0, 999, 300_001, 1000.5]) {
      expect(
        flywheelConfigSchema.safeParse({ runbooks: { pollIntervalMs } })
          .success,
      ).toBe(false);
    }
  });

  test("environment activation requires explicit true and supports a bounded interval", async () => {
    setEnv("LOG_LEVEL", "error");
    setEnv("RUNBOOK_POLL_INTERVAL_MS", "2500");
    for (const value of ["false", "1", "TRUE", "true"]) {
      setEnv("RUNBOOK_AUTO_RECOVERY_ENABLED", value);
      const config = await loadConfig({ cwd: "/tmp", forceReload: true });
      expect(config.runbooks).toEqual({
        autoRecoveryEnabled: value === "true",
        pollIntervalMs: 2500,
      });
    }
    setEnv("RUNBOOK_POLL_INTERVAL_MS", "0");
    await expect(
      loadConfig({ cwd: "/tmp", forceReload: true }),
    ).rejects.toThrow("runbooks.pollIntervalMs");
  });
});

describe("Automatic runbook scheduler", () => {
  test("does no agent work while disabled and observes configuration on later passes", async () => {
    const h = harness();
    h.settings.autoRecoveryEnabled = false;
    h.scheduler.start();
    await h.runNext();
    expect(h.events).toEqual([]);
    expect(h.recoveries).toEqual([]);
    expect(h.pendingTasks()).toHaveLength(1);

    h.settings.autoRecoveryEnabled = true;
    h.settings.pollIntervalMs = 2500;
    await h.runNext();
    expect(h.events).toEqual(["list", "collect:agent-a", "recover:agent-a"]);
    expect(h.recoveries).toEqual([{ agentId: "agent-a", source: "automatic" }]);
    expect(h.pendingTasks()[0]?.delayMs).toBe(2500);
  });

  test("freezes paginated candidates before actions and skips paused agents", async () => {
    const h = harness();
    let replacementCreated = false;
    h.dependencies.listAgents = async ({ cursor, limit }) => {
      expect(limit).toBe(100);
      h.events.push(`list:${cursor ?? "first"}`);
      if (!cursor) {
        return {
          agents: [
            { agentId: "agent-a", state: "stalled" },
            { agentId: "paused", state: "paused" },
          ],
          pagination: { hasMore: true, nextCursor: "second" },
        };
      }
      return {
        agents: [
          { agentId: "agent-a", state: "stalled" },
          { agentId: "agent-b", state: "error" },
          ...(replacementCreated
            ? [{ agentId: "replacement", state: "idle" }]
            : []),
        ],
        pagination: { hasMore: false },
      };
    };
    const trigger = h.dependencies.triggerRecovery;
    h.dependencies.triggerRecovery = async (telemetry, options) => {
      replacementCreated = true;
      return trigger(telemetry, options);
    };
    h.scheduler.start();
    await h.runNext();

    expect(h.events).toEqual([
      "list:first",
      "list:second",
      "collect:agent-a",
      "recover:agent-a",
      "collect:agent-b",
      "recover:agent-b",
    ]);
    expect(h.recoveries.map((item) => item.agentId)).toEqual([
      "agent-a",
      "agent-b",
    ]);
    expect(replacementCreated).toBe(true);
  });

  test("does not overlap slow passes or create duplicate timers on repeated start", async () => {
    const h = harness();
    const entered = deferred(undefined);
    const actionDone = deferred(undefined);
    h.dependencies.triggerRecovery = async (telemetry, options) => {
      h.recoveries.push({ agentId: telemetry.agentId, source: options.source });
      entered.resolve(undefined);
      await actionDone.promise;
    };
    h.scheduler.start();
    h.scheduler.start();
    expect(h.pendingTasks()).toHaveLength(1);
    const pass = h.runNext();
    await entered.promise;
    h.scheduler.start();
    expect(h.pendingTasks()).toEqual([]);
    expect(h.recoveries).toHaveLength(1);
    actionDone.resolve(undefined);
    await pass;
    expect(h.pendingTasks()).toHaveLength(1);
  });

  test("maintenance gates both the initial scan and work after an awaited page", async () => {
    const h = harness();
    h.gateway.mode = "maintenance";
    h.scheduler.start();
    await h.runNext();
    expect(h.events).toEqual([]);

    h.gateway.mode = "running";
    const entered = deferred(undefined);
    const page = deferred({
      agents: [{ agentId: "agent-a", state: "stalled" }],
      pagination: { hasMore: false },
    });
    h.dependencies.listAgents = async () => {
      entered.resolve(undefined);
      return page.promise;
    };
    const pass = h.runNext();
    await entered.promise;
    h.gateway.mode = "draining";
    page.resolve({
      agents: [{ agentId: "agent-a", state: "stalled" }],
      pagination: { hasMore: false },
    });
    await pass;
    expect(h.events).toEqual([]);
    expect(h.recoveries).toEqual([]);
  });

  for (const gate of ["configuration", "maintenance"] as const) {
    test(`rechecks ${gate} after telemetry before invoking recovery`, async () => {
      const h = harness();
      const entered = deferred(undefined);
      const telemetry = deferred<AgentRecoveryTelemetry>({
        agentId: "agent-a",
      });
      h.dependencies.collectTelemetry = async () => {
        entered.resolve(undefined);
        return telemetry.promise;
      };
      h.scheduler.start();
      const pass = h.runNext();
      await entered.promise;
      if (gate === "configuration") h.settings.autoRecoveryEnabled = false;
      else h.gateway.mode = "maintenance";
      telemetry.resolve({ agentId: "agent-a", stuckDurationSeconds: 120 });
      await pass;
      expect(h.recoveries).toEqual([]);
      expect(h.pendingTasks()).toHaveLength(1);
    });
  }

  test("one unavailable agent does not suppress recovery for the rest of the fleet", async () => {
    const h = harness();
    h.dependencies.listAgents = async () => ({
      agents: [
        { agentId: "gone", state: "error" },
        { agentId: "agent-b", state: "stalled" },
      ],
      pagination: { hasMore: false },
    });
    h.dependencies.collectTelemetry = async (agentId) => {
      if (agentId === "gone") throw new Error("Owner no longer available");
      return { agentId, stuckDurationSeconds: 120 };
    };
    h.scheduler.start();
    await h.runNext();
    expect(h.recoveries).toEqual([{ agentId: "agent-b", source: "automatic" }]);
    expect(h.errors).toHaveLength(1);
    expect(h.errors[0]?.agentId).toBe("gone");
    expect(h.pendingTasks()).toHaveLength(1);
  });

  test("stop invalidates collected telemetry and a restart waits for the old pass", async () => {
    const h = harness();
    const entered = deferred(undefined);
    const telemetry = deferred<AgentRecoveryTelemetry>({ agentId: "agent-a" });
    h.dependencies.collectTelemetry = async () => {
      entered.resolve(undefined);
      return telemetry.promise;
    };
    h.scheduler.start();
    const pass = h.runNext();
    await entered.promise;
    let stopped = false;
    const stopping = h.scheduler.stop().then(() => {
      stopped = true;
    });
    h.scheduler.start();
    await Promise.resolve();
    expect(stopped).toBe(false);
    expect(h.pendingTasks()).toEqual([]);
    telemetry.resolve({ agentId: "agent-a" });
    await Promise.all([pass, stopping]);
    expect(h.recoveries).toEqual([]);
    expect(stopped).toBe(true);
    expect(h.pendingTasks()).toHaveLength(1);

    await h.scheduler.stop();
    expect(h.pendingTasks()).toEqual([]);
    await h.tasks[h.tasks.length - 1]?.run();
    expect(h.recoveries).toEqual([]);
    expect(h.pendingTasks()).toEqual([]);
  });

  test("shutdown waits for an admitted action and never starts the next agent", async () => {
    const h = harness();
    const entered = deferred(undefined);
    const actionDone = deferred(undefined);
    h.dependencies.listAgents = async () => ({
      agents: [
        { agentId: "agent-a", state: "stalled" },
        { agentId: "agent-b", state: "stalled" },
      ],
      pagination: { hasMore: false },
    });
    h.dependencies.triggerRecovery = async (telemetry, options) => {
      h.recoveries.push({ agentId: telemetry.agentId, source: options.source });
      entered.resolve(undefined);
      await actionDone.promise;
    };
    h.scheduler.start();
    const pass = h.runNext();
    await entered.promise;
    let stopped = false;
    const stopping = h.scheduler.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    actionDone.resolve(undefined);
    await Promise.all([pass, stopping]);
    expect(stopped).toBe(true);
    expect(h.recoveries).toEqual([{ agentId: "agent-a", source: "automatic" }]);
    expect(h.pendingTasks()).toEqual([]);
  });

  test("rejects repeated pagination cursors without executing an incomplete fleet scan", async () => {
    const h = harness();
    let pages = 0;
    h.dependencies.listAgents = async () => {
      pages++;
      return {
        agents: [{ agentId: "agent-a", state: "stalled" }],
        pagination: { hasMore: true, nextCursor: "unchanged" },
      };
    };
    h.scheduler.start();
    await h.runNext();
    expect(pages).toBe(2);
    expect(h.recoveries).toEqual([]);
    expect(h.errors).toHaveLength(1);
    expect(h.pendingTasks()).toHaveLength(1);
  });
});
