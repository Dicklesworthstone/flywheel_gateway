import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

async function runScenario(
  scenario: string,
  options: { driverType?: string; databasePath?: string } = {},
): Promise<void> {
  const moduleUrl = (path: string) => new URL(path, import.meta.url).href;
  const child = Bun.spawn(
    [
      process.execPath,
      "--smol",
      "--eval",
      `
      import assert from "node:assert/strict";
      import { BaseDriver, createDriverOptions, DriverRegistry, setDriverRegistry } from "@flywheel/agent-drivers";
      import { Hono } from ${JSON.stringify(import.meta.resolve("hono"))};
      const a = await import(${JSON.stringify(moduleUrl("../services/agent.ts"))});
      const s = await import(${JSON.stringify(moduleUrl("../services/safety.service.ts"))});
      const { db, agents, sqlite } = await import(${JSON.stringify(moduleUrl("../db/index.ts"))});
      const { safety } = await import(${JSON.stringify(moduleUrl("../routes/safety.ts"))});
      const { agents: agentRoutes } = await import(${JSON.stringify(moduleUrl("../routes/agents.ts"))});
      const { authMiddleware } = await import(${JSON.stringify(moduleUrl("../middleware/auth.ts"))});
      const { getAgentState } = await import(${JSON.stringify(moduleUrl("../services/agent-state-machine.ts"))});
      const defer = () => {
        let resolve;
        const promise = new Promise(done => { resolve = done; });
        return { promise, resolve };
      };
      const waitUntil = async (predicate) => {
        const deadline = Date.now() + 3000;
        while (!predicate()) {
          assert(Date.now() < deadline, "condition did not settle");
          await new Promise(resolve => setTimeout(resolve, 5));
        }
      };
      const type = ${JSON.stringify(options.driverType ?? "sdk")};
      class SafetyDriver extends BaseDriver {
        calls = [];
        failInterrupt = new Set();
        failTerminate = false;
        interruptGates = new Map();
        spawnGate;
        constructor() {
          super({ ...createDriverOptions(type, { driverId: "emergency-owner" }), stallThresholdMs: 0 });
        }
        async doHealthCheck() { return true; }
        async doSpawn(config) {
          this.calls.push("spawn:" + config.id);
          await this.spawnGate;
          const now = new Date();
          return {
            id: config.id, config, driverId: this.driverId, driverType: this.driverType,
            activityState: "idle", startedAt: now, lastActivityAt: now,
            tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
            contextHealth: "healthy",
          };
        }
        async doSend(id, content) {
          this.calls.push("send:" + id + ":" + content);
          return { messageId: crypto.randomUUID(), queued: false };
        }
        async doInterrupt(id) {
          this.calls.push("interrupt:" + id);
          await this.interruptGates.get(id)?.promise;
          if (this.failInterrupt.has(id)) throw new Error("provider cancellation refused");
        }
        async doTerminate(id) {
          this.calls.push("terminate:" + id);
          if (this.failTerminate) throw new Error("termination unconfirmed");
        }
        lateIdle(id) {
          this.updateState(id, { activityState: "working" });
          this.updateState(id, { activityState: "idle" });
        }
      }
      const driver = new SafetyDriver();
      const registry = new DriverRegistry();
      registry.register({
        type, description: "Real emergency lifecycle fixture", supportedProviders: ["claude"],
        defaultCapabilities: driver.getCapabilities(), factory: async () => driver,
      });
      await registry.getDriver(type, { driverId: driver.driverId });
      let selectionGate;
      let selectionStarted = false;
      registry.selectDriver = async () => {
        selectionStarted = true;
        await selectionGate;
        return { driver, type, fallback: false };
      };
      setDriverRegistry(registry);
      const spawn = (agentId, workspaceId = "workspace-a") => a.spawnAgent({
        agentId, workspaceId, workingDirectory: "/tmp", provider: "claude", driver: type,
      });
      const app = new Hono();
      app.use("*", authMiddleware());
      app.route("/safety", safety);
      app.route("/agents", agentRoutes);
      const request = (path, method = "GET", body) => app.request("http://local" + path, {
        method,
        headers: { Authorization: "Bearer emergency-test-admin", "Content-Type": "application/json" },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
      const stop = (workspaceId = "workspace-a") => request("/safety/emergency-stop", "POST", {
        workspaceId, reason: "operator stop", initiatedBy: "must-not-trust-client-identity",
      });
      const clear = (workspaceId = "workspace-a") => request("/safety/emergency-stop?workspaceId=" + encodeURIComponent(workspaceId), "DELETE");
      try {
        ${scenario}
        console.log("emergency-ok");
      } finally {
        a._clearAgentsForTest();
      }
      `,
    ],
    {
      cwd: fileURLToPath(new URL("../../../../", import.meta.url)),
      env: {
        ...process.env,
        DB_FILE_NAME: options.databasePath ?? ":memory:",
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        GATEWAY_ADMIN_KEY: "emergency-test-admin",
        JWT_SECRET: "",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const watchdog = setTimeout(() => child.kill(), 20000);
  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect({ exitCode, stdout, stderr }).toEqual({
      exitCode: 0,
      stdout: "emergency-ok\n",
      stderr: "",
    });
  } finally {
    clearTimeout(watchdog);
  }
}

for (const driverType of ["sdk", "acp", "tmux", "ntm"]) {
  test(`${driverType}: stop interrupts its workspace, blocks execution, and requires explicit resume after clear`, async () => {
    await runScenario(
      `
      await spawn("owned");
      await spawn("peer", "workspace-b");
      const response = await stop();
      assert.equal(response.status, 200);
      const stopped = (await response.json()).data;
      assert.equal(stopped.active, true);
      assert.notEqual(stopped.initiatedBy, "must-not-trust-client-identity");
      assert.deepEqual(stopped.interruption.agents, [{ agentId: "owned", outcome: "paused" }]);
      assert.equal(stopped.interruption.pending, false);
      assert.deepEqual(driver.calls.filter(x => x.startsWith("interrupt:")), ["interrupt:owned"]);
      assert.equal((await request("/agents/owned/resume", "POST")).status, 409);
      const deniedSpawn = await request("/agents", "POST", { workingDirectory: "/tmp", workspaceId: "workspace-a", driver: type });
      assert.equal(deniedSpawn.status, 409);
      assert.equal((await deniedSpawn.json()).error.code, "WORKSPACE_EMERGENCY_STOP");
      await assert.rejects(a.sendMessage("owned", "user", "blocked"), error => error.code === "WORKSPACE_EMERGENCY_STOP");
      await a.sendMessage("peer", "user", "unaffected");
      const workspaces = (await (await request("/safety/workspaces")).json()).data;
      assert.equal(workspaces.find(x => x.workspaceId === "workspace-a").liveAgents, 1);
      assert.equal(workspaces.find(x => x.workspaceId === "workspace-b").emergencyStop.active, false);
      assert.equal((await clear()).status, 200);
      driver.lateIdle("owned");
      await new Promise(resolve => setTimeout(resolve, 0));
      assert.equal((await a.getAgent("owned")).state, "paused");
      await assert.rejects(a.sendMessage("owned", "user", "still blocked"), error => error.code === "AGENT_PAUSED");
      await a.resumeAgent("owned");
      assert.equal(getAgentState("owned").currentState, "ready");
      assert.equal(driver.calls.some(x => x.startsWith("send:owned:")), false);
      await a.sendMessage("owned", "user", "new explicit instruction");
      assert(driver.calls.includes("send:owned:new explicit instruction"));
      `,
      { driverType },
    );
  }, 25000);
}

test("a stop cleared during driver admission still cancels the old spawn", async () => {
  await runScenario(`
    const gate = defer();
    selectionGate = gate.promise;
    const spawning = spawn("crossing").then(() => null, error => error);
    await waitUntil(() => selectionStarted);
    await stop();
    await clear();
    gate.resolve();
    const error = await spawning;
    assert.equal(error.code, "WORKSPACE_EMERGENCY_STOP");
    assert.equal(driver.calls.some(x => x.startsWith("spawn:")), false);
    assert.equal((await a.listAgents({ runtimeAvailable: true })).agents.length, 0);
  `);
}, 25000);

test("a backend that finishes startup after stop and clear is terminated before publication", async () => {
  await runScenario(`
    const gate = defer();
    driver.spawnGate = gate.promise;
    const spawning = spawn("late").then(() => null, error => error);
    await waitUntil(() => driver.calls.includes("spawn:late"));
    await stop();
    await clear();
    gate.resolve();
    assert.equal((await spawning).code, "WORKSPACE_EMERGENCY_STOP");
    assert(driver.calls.includes("terminate:late"));
    assert.equal((await a.listAgents({ runtimeAvailable: true })).agents.length, 0);
    await assert.rejects(driver.getState("late"));
  `);
}, 25000);

test("failed cleanup of a late startup retains a paused owned session", async () => {
  await runScenario(`
    const gate = defer();
    driver.spawnGate = gate.promise;
    driver.failTerminate = true;
    const spawning = spawn("late").then(() => null, error => error);
    await waitUntil(() => driver.calls.includes("spawn:late"));
    await stop();
    await clear();
    gate.resolve();
    assert.equal((await spawning).code, "AGENT_SPAWN_CLEANUP_FAILED");
    assert.equal((await a.listAgents({ runtimeAvailable: true })).agents.length, 1);
    await assert.rejects(a.sendMessage("late", "user", "must not run"));
    assert.equal(driver.calls.some(x => x.startsWith("send:")), false);
  `);
}, 25000);

test("a prompt awaiting cost admission cannot cross a stop and clear", async () => {
  const costUrl = new URL("../services/agent-cost.service.ts", import.meta.url)
    .href;
  await runScenario(`
    await spawn("owned");
    const { spyOn } = await import("bun:test");
    const cost = await import(${JSON.stringify(costUrl)});
    const original = cost.authorizeAgentCost;
    const entered = defer();
    const gate = defer();
    spyOn(cost, "authorizeAgentCost").mockImplementation(async (...args) => {
      const admission = await original(...args);
      entered.resolve();
      await gate.promise;
      return admission;
    });
    const sending = a.sendMessage("owned", "user", "crossing").then(() => null, error => error);
    await entered.promise;
    await s.emergencyStop("workspace-a", "peer stop", "operator");
    await s.clearEmergencyStop("workspace-a", "operator");
    gate.resolve();
    assert.equal((await sending).code, "WORKSPACE_EMERGENCY_STOP");
    assert.equal(driver.calls.some(x => x.startsWith("send:")), false);
  `);
}, 25000);

test("a resume awaiting driver state cannot cross a stop and clear", async () => {
  await runScenario(`
    await spawn("owned");
    await a.recoverAgent("owned", "pause");
    const entered = defer();
    const gate = defer();
    const original = driver.getState.bind(driver);
    driver.getState = async id => { entered.resolve(); await gate.promise; return original(id); };
    const resuming = a.resumeAgent("owned").then(() => null, error => error);
    await entered.promise;
    await s.emergencyStop("workspace-a", "peer stop", "operator");
    await s.clearEmergencyStop("workspace-a", "operator");
    gate.resolve();
    assert.equal((await resuming).code, "WORKSPACE_EMERGENCY_STOP");
    assert.equal((await a.getAgent("owned")).state, "paused");
    assert.equal((await db.select().from(agents))[0].status, "paused");
  `);
}, 25000);

test("all local admission closes before interruption, and partial failures remain explicit", async () => {
  await runScenario(`
    await spawn("one");
    await spawn("two");
    driver.failInterrupt.add("two");
    const gate = defer();
    driver.interruptGates.set("one", gate);
    const stopping = stop();
    await waitUntil(() => driver.calls.includes("interrupt:one"));
    await s.clearEmergencyStop("workspace-a", "operator");
    await assert.rejects(a.sendMessage("two", "user", "must not run"), error => error.code === "AGENT_PAUSED");
    gate.resolve();
    const state = (await (await stopping).json()).data;
    assert.equal(state.active, false);
    assert.deepEqual(state.interruption.agents[0], { agentId: "one", outcome: "paused" });
    assert.equal(state.interruption.agents[1].outcome, "unconfirmed");
    assert.match(state.interruption.agents[1].error, /cancellation refused/);
    assert.equal(driver.calls.some(x => x.startsWith("send:")), false);
    assert.equal((await a.getAgent("two")).state, "paused");
  `);
}, 25000);

test("an unresponsive interrupt returns a pending receipt without releasing recovery ownership", async () => {
  await runScenario(`
    await spawn("owned");
    const gate = defer();
    driver.interruptGates.set("owned", gate);
    const before = Date.now();
    const response = await stop();
    assert.equal(response.status, 202);
    assert(Date.now() - before < 4000);
    const state = (await response.json()).data;
    assert.equal(state.active, true);
    assert.equal(state.interruption.pending, true);
    assert.equal(state.interruption.agents[0].outcome, "unconfirmed");
    await clear();
    await assert.rejects(a.resumeAgent("owned"), error => error.code === "AGENT_RECOVERY_BUSY");
    gate.resolve();
    await waitUntil(() => s.getEmergencyStopState("workspace-a").interruption.pending === false);
    const completed = s.getEmergencyStopState("workspace-a");
    assert.equal(completed.active, false);
    assert.equal(completed.interruption.agents[0].outcome, "paused");
    assert.equal((await a.getAgent("owned")).state, "paused");
    await a.resumeAgent("owned");
  `);
}, 25000);

test("old recovery and late interruption receipts cannot reopen or overwrite a newer stop", async () => {
  await runScenario(`
    await spawn("owned");
    const gate = defer();
    driver.interruptGates.set("owned", gate);
    const recovering = a.recoverAgent("owned", "interrupt").then(() => null, error => error);
    await waitUntil(() => driver.calls.includes("interrupt:owned"));
    const first = (await (await stop()).json()).data;
    assert.equal(first.interruption.agents[0].outcome, "unconfirmed");
    await clear();
    gate.resolve();
    assert((await recovering) instanceof Error);
    assert.equal((await a.getAgent("owned")).state, "paused");
    const newer = await s.emergencyStop("workspace-a", "new stop", "operator");
    s.recordEmergencyStopOutcomes("workspace-a", first.stopId, [{ agentId: "owned", outcome: "paused" }]);
    const current = s.getEmergencyStopState("workspace-a");
    assert.equal(current.stopId, newer.stopId);
    assert.equal(current.interruption, undefined);
    assert.equal(current.active, true);
  `);
}, 25000);

test("stop survives a new process and editable rules, while clear preserves ordinary configuration", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gateway-emergency-"));
  const databasePath = join(directory, "gateway.db");
  await runScenario(
    `
    await s.updateConfig("workspace-a", { enabled: false, name: "Operator policy" });
    const stopped = await s.emergencyStop("workspace-a", "persist this", "operator");
    const config = await s.getConfig("workspace-a");
    for (const category of Object.values(config.categories)) {
      for (const rule of category.rules.filter(rule => rule.name === "Emergency Stop")) {
        await s.toggleRule("workspace-a", rule.id, false);
        await s.removeRule("workspace-a", rule.id);
      }
    }
    assert.equal(s.getEmergencyStopState("workspace-a").stopId, stopped.stopId);
    `,
    { databasePath },
  );
  await runScenario(
    `
    assert.equal(s.getEmergencyStopState("workspace-a").active, true);
    await assert.rejects(spawn("after-restart"), error => error.code === "WORKSPACE_EMERGENCY_STOP");
    const preflight = await s.preFlightCheck({
      workspaceId: "workspace-a", agentId: "candidate", sessionId: "session",
      operation: { type: "execution", fields: { command: "echo test" } },
    });
    assert.equal(preflight.action, "deny");
    const generation = s.getEmergencyStopState("workspace-a").stopId;
    await s.clearEmergencyStop("workspace-a", "operator");
    assert.equal(s.getEmergencyStopState("workspace-a").stopId, generation);
    const config = await s.getConfig("workspace-a");
    assert.equal(config.enabled, false);
    assert.equal(config.name, "Operator policy");
    await spawn("fresh-request");
    `,
    { databasePath },
  );
}, 50000);

test("stop APIs require an explicit workspace and operator authentication", async () => {
  await runScenario(`
    assert.equal((await request("/safety/emergency-stop")).status, 400);
    assert.equal((await request("/safety/emergency-stop", "DELETE")).status, 400);
    assert.equal((await request("/safety/emergency-stop", "POST", { reason: "missing workspace" })).status, 400);
    assert.equal((await app.request("http://local/safety/emergency-stop", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ workspaceId: "workspace-a" }),
    })).status, 401);
    assert.equal(s.getEmergencyStopState("workspace-a").active, false);
    assert.equal(s.getEmergencyStopState("default").active, false);
  `);
}, 25000);

test("retry and clear retain violation history linked to the visible stop rules", async () => {
  await runScenario(`
    await spawn("owned");
    await stop();
    await s.preFlightCheck({
      workspaceId: "workspace-a", agentId: "owned", sessionId: "session",
      operation: { type: "execution", fields: { command: "echo blocked" } },
    });
    assert.equal((await s.getViolations("workspace-a")).length, 1);
    assert.equal((await stop()).status, 200);
    assert.equal((await clear()).status, 200);
    const history = await s.getViolations("workspace-a");
    assert.equal(history.length, 1);
    assert.equal(history[0].rule.name, "Emergency Stop");
    assert.equal(history[0].action, "blocked");
    assert.equal(history[0].operation.details.command, "echo blocked");
    assert.equal(s.getEmergencyStopState("workspace-a").active, false);
  `);
}, 25000);
