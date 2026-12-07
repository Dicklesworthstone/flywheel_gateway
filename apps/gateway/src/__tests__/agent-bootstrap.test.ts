import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

async function runRecoveryScenario(scenario: string): Promise<void> {
  const agentModuleUrl = new URL("../services/agent.ts", import.meta.url).href;
  const dbModuleUrl = new URL("../db/index.ts", import.meta.url).href;
  const stateModuleUrl = new URL(
    "../services/agent-state-machine.ts",
    import.meta.url,
  ).href;
  const child = Bun.spawn(
    [
      process.execPath,
      "--eval",
      `
        import assert from "node:assert/strict";
        import { DriverRegistry, setDriverRegistry } from "@flywheel/agent-drivers";
        const { initializeAgentService, getAgent, getManagedAgent, listAgents, getAgentOutput,
          terminateAgent, interruptAgent, captureAgentCheckpointState, _clearAgentsForTest } =
          await import(${JSON.stringify(agentModuleUrl)});
        const { db, agents, checkpoints } = await import(${JSON.stringify(dbModuleUrl)});
        const { getAgentState } = await import(${JSON.stringify(stateModuleUrl)});
        const registry = new DriverRegistry();
        registry.selectDriver = async () => {
          throw new Error("Recovery must not select or health-check a backend");
        };
        setDriverRegistry(registry);
        const savedAt = new Date("2026-01-01T00:00:00Z");
        const save = (id, status = "ready") => db.insert(agents).values({
          id, status, repoUrl: "/saved/repo", task: "saved task", model: "saved-model",
          createdAt: savedAt, updatedAt: savedAt,
        });
        try {
          ${scenario}
          console.log("recovered");
        } finally {
          _clearAgentsForTest();
        }
      `,
    ],
    {
      cwd: fileURLToPath(new URL("../../../../", import.meta.url)),
      env: {
        ...process.env,
        DB_FILE_NAME: ":memory:",
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(stderr).toBe("");
  expect(exitCode).toBe(0);
  expect(stdout).toBe("recovered\n");
}

async function runLiveRecoveryScenario(scenario: string): Promise<void> {
  const agentModuleUrl = new URL("../services/agent.ts", import.meta.url).href;
  const accountModuleUrl = new URL(
    "../caam/account.service.ts",
    import.meta.url,
  ).href;
  await runRecoveryScenario(`
    const { BaseDriver, createDriverOptions, PartialAgentSpawnError } = await import("@flywheel/agent-drivers");
    const { recoverAgent, resumeAgent, sendMessage, getAgentDriver, spawnAgent, AgentSpawnCleanupError, AgentSpawnPreflightError } =
      await import(${JSON.stringify(agentModuleUrl)});
    const { createProfile, markVerified, AccountOperationError } = await import(${JSON.stringify(accountModuleUrl)});
    class RecoveryDriver extends BaseDriver {
      calls = [];
      histories = new Map();
      tools = new Map();
      failImport = false;
      failStop = false;
      failReplacementStop = false;
      changeSourceDuringImport = false;
      changeHistoryDuringImport = false;
      interruptGate;
      constructor() {
        super({ ...createDriverOptions("sdk", { driverId: "recovery-owner" }), stallThresholdMs: 0 });
      }
      async doHealthCheck() { return true; }
      async doSpawn(config) {
        this.calls.push("spawn:" + config.id);
        this.histories.set(config.id, []);
        this.tools.set(config.id, {});
        const now = new Date();
        return {
          id: config.id, config, driverId: this.driverId, driverType: this.driverType,
          activityState: "idle", startedAt: now, lastActivityAt: now,
          tokenUsage: { promptTokens: 12, completionTokens: 3, totalTokens: 15 },
          contextHealth: "healthy",
        };
      }
      async doSend(id, content) {
        this.calls.push("send:" + id);
        this.histories.get(id).push({ role: "user", content });
        return { messageId: crypto.randomUUID(), queued: false };
      }
      async doInterrupt(id) {
        this.calls.push("interrupt:" + id);
        await this.interruptGate;
      }
      async doTerminate(id) {
        this.calls.push("terminate:" + id);
        if (this.failStop && id === "source") throw new Error("source has not stopped");
        if (this.failReplacementStop && id !== "source") throw new Error("replacement has not stopped");
      }
      async createCheckpoint(id) {
        const state = await this.getState(id);
        return {
          id: "driver-" + id, agentId: id, createdAt: new Date(),
          tokenUsage: structuredClone(state.tokenUsage), description: undefined, tags: undefined,
        };
      }
      async getCheckpoint(id) {
        return {
          ...await this.createCheckpoint(id),
          conversationHistory: structuredClone(this.histories.get(id)),
          toolState: structuredClone(this.tools.get(id)),
        };
      }
      async applyCheckpoint(id, checkpoint) {
        this.calls.push("import:" + id);
        if (this.failImport) throw new Error("snapshot import refused");
        this.histories.set(id, structuredClone(checkpoint.conversationHistory));
        this.tools.set(id, structuredClone(checkpoint.toolState));
        this.setTokenUsage(id, checkpoint.tokenUsage);
        if (this.changeSourceDuringImport) {
          this.agents.get("source").lastActivityAt = new Date(Date.now() + 1000);
        }
        if (this.changeHistoryDuringImport) {
          this.histories.get("source").push({ role: "user", content: "concurrent checkpoint restoration" });
        }
        return await this.getState(id);
      }
      lateIdle(id) {
        this.updateState(id, { activityState: "working" });
        this.updateState(id, { activityState: "idle" });
      }
      stall(id) {
        this.updateState(id, { activityState: "working" });
        this.updateState(id, { activityState: "stalled" });
      }
    }
    const driver = new RecoveryDriver();
    registry.register({
      type: "sdk", description: "Recovery test owner", supportedProviders: ["claude"],
      defaultCapabilities: driver.getCapabilities(), factory: async () => driver,
    });
    await registry.getDriver("sdk", { driverId: driver.driverId });
    const sourceProfile = await createProfile({
      workspaceId: "workspace", provider: "claude", name: "saved-account",
      authMode: "oauth_browser", credentialSource: "isolated",
    });
    await markVerified(sourceProfile.id);
    const sourceConfig = {
      id: "source", provider: "claude", model: "large-model", workingDirectory: "/work/repo",
      workspaceId: "workspace", systemPrompt: "Preserve project instructions", maxTokens: 64000,
      temperature: 0.3, accountId: sourceProfile.id,
    };
    await driver.spawn(sourceConfig);
    driver.histories.set("source", [
      { role: "user", content: "Keep my unfinished task" },
      { role: "assistant", content: "I have inspected the first file" },
    ]);
    driver.tools.set("source", { inspectedFiles: ["src/main.ts"] });
    await save("source");
    await initializeAgentService();
    ${scenario}
  `);
}

test("pause survives idle events and service reload until an explicit resume", async () => {
  await runLiveRecoveryScenario(`
    const result = await recoverAgent("source", "pause");
    assert.deepEqual(result, { agentId: "source" });
    assert.equal((await getAgent("source")).state, "paused");
    assert.equal(getAgentState("source").currentState, "paused");
    await assert.rejects(sendMessage("source", "user", "must not run"),
      error => error.code === "AGENT_PAUSED");
    driver.lateIdle("source");
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(getAgentState("source").currentState, "paused");
    assert.equal((await db.select().from(agents))[0].status, "paused");
    _clearAgentsForTest();
    await initializeAgentService();
    assert.equal((await getAgent("source")).state, "paused");
    assert.equal(getAgentState("source").currentState, "paused");
    await assert.rejects(sendMessage("source", "user", "still blocked"),
      error => error.code === "AGENT_PAUSED");
    await resumeAgent("source");
    assert.equal((await getAgent("source")).state, "idle");
    assert.equal(getAgentState("source").currentState, "ready");
    assert.equal((await db.select().from(agents))[0].status, "ready");
    assert.equal(driver.calls.filter(call => call.startsWith("send:")).length, 0);
    await sendMessage("source", "user", "new explicit instruction");
    assert.equal(driver.calls.filter(call => call.startsWith("send:")).length, 1);
    assert.equal(driver.histories.get("source").at(-1).content, "new explicit instruction");
  `);
});

test("recovery closes admission before cancellation drains", async () => {
  await runLiveRecoveryScenario(`
    let release;
    driver.interruptGate = new Promise(resolve => { release = resolve; });
    const recovery = recoverAgent("source", "pause");
    await assert.rejects(sendMessage("source", "user", "racing instruction"),
      error => error.code === "AGENT_RECOVERY_BUSY");
    await assert.rejects(recoverAgent("source", "interrupt"),
      error => error.code === "AGENT_RECOVERY_BUSY");
    await assert.rejects(resumeAgent("source"),
      error => error.code === "AGENT_RECOVERY_BUSY");
    release();
    await recovery;
    assert.equal(driver.calls.filter(call => call.startsWith("send:")).length, 0);
    assert.equal((await getAgent("source")).state, "paused");
  `);
});

test("interrupt clears a timeout stall while preserving an explicit pause", async () => {
  await runLiveRecoveryScenario(`
    driver.stall("source");
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(getAgentState("source").currentState, "paused");
    assert.equal((await getAgent("source")).state, "stalled");
    await recoverAgent("source", "interrupt", { respectPause: true });
    assert.equal(getAgentState("source").currentState, "ready");
    assert.equal((await getAgent("source")).state, "idle");
    assert.equal((await db.select().from(agents))[0].status, "ready");
    await recoverAgent("source", "pause");
    await recoverAgent("source", "interrupt");
    assert.equal(getAgentState("source").currentState, "paused");
    assert.equal((await getAgent("source")).state, "paused");
    assert.equal(driver.calls.filter(call => call.startsWith("send:")).length, 0);
  `);
});

test("automatic recovery respects a late operator pause and manual recovery remains available", async () => {
  await runLiveRecoveryScenario(`
    await recoverAgent("source", "pause");
    const callsBefore = [...driver.calls];
    await assert.rejects(recoverAgent("source", "restart", { respectPause: true }),
      error => error.code === "AGENT_PAUSED");
    assert.deepEqual(driver.calls, callsBefore);
    assert.equal((await db.select().from(checkpoints)).length, 0);
    assert.equal((await getAgent("source")).state, "paused");
    const result = await recoverAgent("source", "restart");
    assert.ok(result.replacementAgentId);
    assert.equal(getAgentState("source").currentState, "terminated");
    assert.equal(getAgentState(result.replacementAgentId).currentState, "ready");
    assert.equal(driver.calls.filter(call => call.startsWith("send:")).length, 0);
  `);
});

for (const action of ["restart", "downgrade_model"] as const) {
  test(`${action} restores on the owning driver before retiring the source`, async () => {
    await runLiveRecoveryScenario(`
      const result = await recoverAgent("source", ${JSON.stringify(action)}, { targetModel: "small-model" });
      assert.ok(result.checkpointId);
      assert.ok(result.replacementAgentId);
      const replacement = await getManagedAgent(result.replacementAgentId);
      assert.equal(getAgentDriver(replacement.id), driver);
      assert.equal(replacement.config.provider, "claude");
      assert.equal(replacement.config.model, ${JSON.stringify(action === "restart" ? "large-model" : "small-model")});
      assert.equal(replacement.config.workingDirectory, sourceConfig.workingDirectory);
      assert.equal(replacement.config.workspaceId, sourceConfig.workspaceId);
      assert.equal(replacement.config.systemPrompt, sourceConfig.systemPrompt);
      assert.equal(replacement.config.maxTokens, sourceConfig.maxTokens);
      assert.equal(replacement.config.temperature, sourceConfig.temperature);
      assert.equal(replacement.config.accountId, sourceConfig.accountId);
      assert.deepEqual(replacement.tokenUsage, { promptTokens: 12, completionTokens: 3, totalTokens: 15 });
      assert.deepEqual(driver.histories.get(replacement.id), driver.histories.get("source"));
      assert.deepEqual(driver.tools.get(replacement.id), {
        inspectedFiles: ["src/main.ts"],
      });
      assert.equal(driver.calls.filter(call => call.startsWith("send:")).length, 0);
      assert.ok(driver.calls.indexOf("import:" + replacement.id) < driver.calls.indexOf("terminate:source"));
      assert.equal(getAgentState("source").currentState, "terminated");
      assert.equal(getAgentState(replacement.id).currentState, "ready");
      const byId = new Map((await db.select().from(agents)).map(row => [row.id, row]));
      assert.equal(byId.get("source").status, "terminated");
      assert.equal(byId.get(replacement.id).status, "ready");
      assert.equal((await db.select().from(checkpoints))[0].id, result.checkpointId);
    `);
  });
}

test("failed checkpoint import preserves the source and durable checkpoint", async () => {
  await runLiveRecoveryScenario(`
    driver.failImport = true;
    let failure;
    try { await recoverAgent("source", "restart"); } catch (error) { failure = error; }
    assert.match(failure.message, /snapshot import refused/);
    assert.ok(failure.recoveryResult.checkpointId);
    assert.equal(failure.recoveryResult.replacementAgentId, undefined);
    assert.equal(driver.calls.includes("terminate:source"), false);
    assert.equal((await getAgent("source")).state, "paused");
    assert.equal((await db.select().from(checkpoints))[0].id, failure.recoveryResult.checkpointId);
    await assert.rejects(sendMessage("source", "user", "unsafe retry"),
      error => error.code === "AGENT_PAUSED");
  `);
});

for (const failureMode of [
  "changeSourceDuringImport",
  "changeHistoryDuringImport",
  "failStop",
] as const) {
  test(`${failureMode} preserves both sessions and reports recovery artifacts`, async () => {
    await runLiveRecoveryScenario(`
      driver[${JSON.stringify(failureMode)}] = true;
      let failure;
      try { await recoverAgent("source", "restart"); } catch (error) { failure = error; }
      assert.ok(failure);
      assert.ok(failure.recoveryResult.checkpointId);
      const replacementId = failure.recoveryResult.replacementAgentId;
      assert.ok(replacementId);
      assert.equal((await getAgent("source")).state, "paused");
      assert.equal((await getAgent(replacementId)).state, "paused");
      await assert.rejects(sendMessage(replacementId, "user", "unsafe continuation"),
        error => error.code === "AGENT_PAUSED");
      assert.equal(driver.calls.filter(call => call.startsWith("send:")).length, 0);
      if (${JSON.stringify(failureMode)} !== "failStop") {
        assert.equal(failure.code, "AGENT_RECOVERY_CONFLICT");
        assert.equal(driver.calls.includes("terminate:source"), false);
      }
    `);
  });
}

test("invalid targets and unsupported restoration fail before interrupting work", async () => {
  await runLiveRecoveryScenario(`
    await assert.rejects(recoverAgent("source", "downgrade_model"),
      error => error.code === "INVALID_REQUEST");
    await assert.rejects(recoverAgent("source", "downgrade_model", { targetModel: "large-model" }),
      error => error.code === "INVALID_REQUEST");
    driver.applyCheckpoint = undefined;
    await assert.rejects(recoverAgent("source", "restart"),
      error => error.code === "AGENT_RECOVERY_UNSUPPORTED");
    assert.equal(driver.calls.includes("interrupt:source"), false);
    assert.equal((await getAgent("source")).state, "idle");
  `);
});

test("a replacement that cannot stop after failed import remains owned and closed", async () => {
  await runLiveRecoveryScenario(`
    driver.failImport = true;
    driver.failReplacementStop = true;
    let failure;
    try { await recoverAgent("source", "restart"); } catch (error) { failure = error; }
    const replacementId = failure.recoveryResult.replacementAgentId;
    assert.ok(replacementId);
    assert.ok(failure.recoveryResult.checkpointId);
    assert.equal(getAgentDriver(replacementId), driver);
    assert.equal((await getAgent(replacementId)).state, "paused");
    assert.equal(getAgentState(replacementId).currentState, "terminating");
    assert.equal(driver.calls.includes("terminate:source"), false);
    await assert.rejects(sendMessage(replacementId, "user", "unsafe continuation"),
      error => error.code === "AGENT_PAUSED");
    await assert.rejects(resumeAgent(replacementId), error => error.code === "AGENT_ERROR_STATE");
    _clearAgentsForTest();
    await initializeAgentService();
    assert.equal(getAgentState(replacementId).currentState, "terminating");
    await assert.rejects(resumeAgent(replacementId), error => error.code === "AGENT_ERROR_STATE");
  `);
});

test("partial native spawn failures retain their exact owner when cleanup is unconfirmed", async () => {
  await runLiveRecoveryScenario(`
    const spawn = driver.spawn.bind(driver);
    driver.spawn = async (config) => {
      const result = await spawn(config);
      if (config.id === "partial-native") {
        throw new PartialAgentSpawnError(result.agent, new Error("native readiness failed"));
      }
      return result;
    };
    driver.failReplacementStop = true;
    await assert.rejects(spawnAgent({
      agentId: "partial-native", workingDirectory: "/work/repo",
      provider: "claude", model: "large-model", recoveryDriver: driver,
    }), error => error instanceof AgentSpawnCleanupError &&
      error.code === "AGENT_SPAWN_CLEANUP_FAILED" && error.agentId === "partial-native" &&
      !error.message.includes("native readiness failed"));
    assert.equal(getAgentDriver("partial-native"), driver);
    assert.equal((await getAgent("partial-native")).state, "paused");
    assert.equal(getAgentState("partial-native").currentState, "terminating");
    assert.equal((await driver.getState("partial-native")).id, "partial-native");
    assert.equal(driver.calls.includes("terminate:source"), false);
    await assert.rejects(sendMessage("partial-native", "user", "unsafe continuation"),
      error => error.code === "AGENT_PAUSED");
    await assert.rejects(resumeAgent("partial-native"), error => error.code === "AGENT_ERROR_STATE");
  `);
});

test("ordinary duplicate-ID spawn failures never adopt or stop a preexisting driver session", async () => {
  await runLiveRecoveryScenario(`
    await driver.spawn({ ...sourceConfig, id: "unmanaged-existing" });
    driver.calls.length = 0;
    await assert.rejects(spawnAgent({
      agentId: "unmanaged-existing", workingDirectory: "/work/repo",
      provider: "claude", model: "large-model", recoveryDriver: driver,
    }), error => error.code === "SPAWN_FAILED" && !(error instanceof AgentSpawnCleanupError));
    assert.equal((await driver.getState("unmanaged-existing")).id, "unmanaged-existing");
    assert.equal(driver.calls.includes("terminate:unmanaged-existing"), false);
    assert.throws(() => getAgentDriver("unmanaged-existing"), error => error.code === "DRIVER_COMMUNICATION_ERROR");
    assert.equal(getAgentState("unmanaged-existing"), undefined);
  `);
});

test("partial native spawn failures with confirmed cleanup do not retain a live-agent receipt", async () => {
  await runLiveRecoveryScenario(`
    const spawn = driver.spawn.bind(driver);
    driver.spawn = async (config) => {
      const result = await spawn(config);
      if (config.id === "stopped-partial") {
        throw new PartialAgentSpawnError(result.agent, new Error("native readiness failed"));
      }
      return result;
    };
    await assert.rejects(spawnAgent({
      agentId: "stopped-partial", workingDirectory: "/work/repo",
      provider: "claude", model: "large-model", recoveryDriver: driver,
    }), error => error.code === "SPAWN_FAILED" && !(error instanceof AgentSpawnCleanupError));
    assert.equal(driver.calls.filter(call => call === "terminate:stopped-partial").length, 1);
    assert.equal(driver.calls.includes("terminate:source"), false);
    await assert.rejects(driver.getState("stopped-partial"));
    assert.throws(() => getAgentDriver("stopped-partial"), error => error.code === "DRIVER_COMMUNICATION_ERROR");
    assert.equal(getAgentState("stopped-partial"), undefined);
  `);
});

test("unavailable account admission has an explicit receipt before any driver spawn", async () => {
  await runLiveRecoveryScenario(`
    const unverified = await createProfile({
      workspaceId: "workspace", provider: "claude", name: "not-yet-verified",
      authMode: "oauth_browser", credentialSource: "isolated",
    });
    driver.calls.length = 0;
    await assert.rejects(spawnAgent({
      agentId: "unverified-attempt", workingDirectory: "/work/repo", workspaceId: "workspace",
      provider: "claude", accountId: unverified.id, recoveryDriver: driver,
    }), error => error instanceof AgentSpawnPreflightError &&
      error instanceof AccountOperationError && error.code === "PROFILE_NOT_READY" && error.status === 409);
    assert.deepEqual(driver.calls, []);
    assert.equal(getAgentState("unverified-attempt"), undefined);
  `);
});

test("private account selection failure is distinguished from an invoked driver spawn", async () => {
  await runLiveRecoveryScenario(`
    driver.calls.length = 0;
    registry.selectDriver = async () => { throw new Error("private credential rejected"); };
    await assert.rejects(spawnAgent({
      agentId: "preflight-refused", workingDirectory: "/work/repo", workspaceId: "workspace",
      provider: "claude", accountId: sourceProfile.id,
    }), error => error instanceof AgentSpawnPreflightError &&
      error.code === "PROFILE_NOT_READY" && error.status === 409 &&
      !error.message.includes("private credential rejected"));
    assert.deepEqual(driver.calls, []);
    assert.equal(getAgentState("preflight-refused"), undefined);
    assert.throws(() => getAgentDriver("preflight-refused"), error => error.code === "DRIVER_COMMUNICATION_ERROR");
  `);
});

test("an account error after driver spawn was invoked never gains a preflight receipt", async () => {
  await runLiveRecoveryScenario(`
    driver.calls.length = 0;
    driver.spawn = async () => {
      driver.calls.push("spawn:invoked-refusal");
      throw new AccountOperationError("PROFILE_NOT_READY", "private verification failed", 409);
    };
    await assert.rejects(spawnAgent({
      agentId: "invoked-refusal", workingDirectory: "/work/repo", workspaceId: "workspace",
      provider: "claude", accountId: sourceProfile.id, recoveryDriver: driver,
    }), error => error instanceof AccountOperationError &&
      !(error instanceof AgentSpawnPreflightError) && error.code === "PROFILE_NOT_READY");
    assert.deepEqual(driver.calls, ["spawn:invoked-refusal"]);
  `);
});

async function runRoutedAccountScenario(scenario: string): Promise<void> {
  const routingUrl = new URL(
    "../services/model-router.service.ts",
    import.meta.url,
  ).href;
  const costUrl = new URL(
    "../services/cost-tracker.service.ts",
    import.meta.url,
  ).href;
  const capsUrl = new URL("../services/cost-cap.service.ts", import.meta.url)
    .href;
  await runLiveRecoveryScenario(`
    const { createRoutingPolicy, listRoutingDecisions } = await import(${JSON.stringify(routingUrl)});
    const { upsertRateCard } = await import(${JSON.stringify(costUrl)});
    const { upsertCostCapPolicy, recordWorkspaceSpend } = await import(${JSON.stringify(capsUrl)});
    const accountBindings = [];
    let accountReady = true;
    let metered = true;
    const capabilities = driver.getCapabilities();
    driver.getCapabilities = () => ({ ...capabilities, accountIsolation: true, usageAccounting: metered });
    driver.isAccountHealthy = async binding => {
      accountBindings.push(structuredClone(binding));
      return accountReady;
    };
    driver.doHealthCheck = async () => { throw new Error("Bound accounts must not probe ambient credentials"); };
    registry.register({
      type: "sdk", description: "Routed account fixture", supportedProviders: ["claude"],
      defaultCapabilities: driver.getCapabilities(), factory: async () => driver,
    });
    registry.selectDriver = DriverRegistry.prototype.selectDriver.bind(registry);
    driver.calls.length = 0;
    const startRouted = (agentId, options = {}) => spawnAgent({
      agentId, workingDirectory: "/work/repo", workspaceId: "workspace",
      accountId: sourceProfile.id, routing: { enabled: true }, ...options,
    });
    const policy = (preferred = [{ provider: "anthropic", model: "account-model" }]) =>
      createRoutingPolicy({ name: "Account model selection", route: { preferred } });
    const requireMetering = async () => {
      await upsertRateCard({ model: "account-model", provider: "anthropic",
        promptCostPer1kTokens: 1, completionCostPer1kTokens: 2 });
      upsertCostCapPolicy({ workspaceId: "workspace", softCapUsd: 0.5, hardCapUsd: 2,
        safetyFloorEssentialAgents: 0, actions: { onSoftCap: "notify", onHardCap: "pause" } });
    };
    ${scenario}
  `);
}

test("routed account readiness failure keeps its preflight receipt before model selection", async () => {
  await runRoutedAccountScenario(`
    policy();
    accountReady = false;
    await assert.rejects(startRouted("routed-preflight-refused"), error =>
      error instanceof AgentSpawnPreflightError && error instanceof AccountOperationError &&
      error.code === "PROFILE_NOT_READY" && error.status === 409);
    assert.deepEqual(accountBindings, [{
      accountId: sourceProfile.id, workspaceId: "workspace", provider: "claude",
    }]);
    assert.deepEqual(driver.calls, []);
    assert.equal(listRoutingDecisions({ agentId: "routed-preflight-refused" }).length, 0);
    assert.equal(getAgentState("routed-preflight-refused"), undefined);
    assert.throws(() => getAgentDriver("routed-preflight-refused"), error => error.code === "DRIVER_COMMUNICATION_ERROR");
  `);
});

test("routed accounts reuse one readiness selection while preserving model eligibility and instructions", async () => {
  await runRoutedAccountScenario(`
    policy([
      { provider: "openai", model: "wrong-provider" },
      { provider: "anthropic", model: "unknown-price" },
      { provider: "anthropic", model: "account-model" },
    ]);
    await requireMetering();
    const result = await startRouted("routed-account", { systemPrompt: "Preserve project instructions" });
    assert.equal(result.accountId, sourceProfile.id);
    assert.equal(result.provider, "claude");
    assert.equal(result.driver, "sdk");
    assert.equal(result.model, "account-model");
    assert.equal(accountBindings.length, 1, "Model candidate checks must reuse the account preflight");
    assert.deepEqual(driver.calls, ["spawn:routed-account"]);
    const agent = await driver.getState(result.agentId);
    assert.equal(agent.config.systemPrompt, "Preserve project instructions");
    assert.equal(agent.config.accountId, sourceProfile.id);
    const decision = listRoutingDecisions({ agentId: result.agentId })[0];
    assert.equal(decision.status, "spawned");
    assert.ok(decision.steps.some(step => step.reason?.includes("rate card")));
  `);
});

test("routed account metering and hard-budget failures never become account preflight failures", async () => {
  await runRoutedAccountScenario(`
    policy();
    await requireMetering();
    metered = false;
    await assert.rejects(startRouted("unmetered-account"), error =>
      error.code === "MODEL_ROUTING_UNAVAILABLE" && !(error instanceof AgentSpawnPreflightError));
    assert.deepEqual(driver.calls, []);
    metered = true;
    await recordWorkspaceSpend({ workspaceId: "workspace", amountUsd: 3 });
    await assert.rejects(startRouted("over-budget-account"), error =>
      error.code === "QUOTA_EXCEEDED" && !(error instanceof AgentSpawnPreflightError));
    assert.deepEqual(driver.calls, []);
    assert.equal(accountBindings.length, 2);
    assert.equal(getAgentState("unmetered-account"), undefined);
    assert.equal(getAgentState("over-budget-account"), undefined);
    assert.equal(listRoutingDecisions({ agentId: "unmetered-account" })[0].status, "no_eligible_model");
    assert.equal(listRoutingDecisions({ agentId: "over-budget-account" })[0].status, "failed");
  `);
});

test("routed account pins retain their errors and do not authorize account fallback", async () => {
  await runRoutedAccountScenario(`
    policy();
    await assert.rejects(startRouted("wrong-model", { model: "outside-policy" }), error =>
      error.code === "MODEL_ROUTING_UNAVAILABLE" && !(error instanceof AgentSpawnPreflightError));
    await assert.rejects(startRouted("wrong-driver", { driver: "tmux" }), error =>
      error instanceof AccountOperationError && error.code === "PROFILE_NOT_READY" &&
      !(error instanceof AgentSpawnPreflightError));
    await assert.rejects(startRouted("wrong-provider", { provider: "codex" }), error =>
      error.code === "PROFILE_SCOPE_MISMATCH" && !(error instanceof AgentSpawnPreflightError));
    assert.deepEqual(driver.calls, []);
    assert.equal(accountBindings.length, 1);
  `);
});

test("a routed account error after driver invocation does not inherit readiness proof", async () => {
  await runRoutedAccountScenario(`
    policy();
    driver.spawn = async () => {
      driver.calls.push("spawn:routed-invoked-refusal");
      throw new AccountOperationError("PROFILE_NOT_READY", "Profile changed after selection", 409);
    };
    await assert.rejects(startRouted("routed-invoked-refusal"), error =>
      error instanceof AccountOperationError && !(error instanceof AgentSpawnPreflightError) &&
      error.code === "PROFILE_NOT_READY");
    assert.deepEqual(driver.calls, ["spawn:routed-invoked-refusal"]);
    assert.equal(accountBindings.length, 1);
    assert.equal(listRoutingDecisions({ agentId: "routed-invoked-refusal" })[0].status, "failed");
  `);
});

test("initializes an empty agent database without selecting a backend", async () => {
  // A separate process keeps the real empty database and driver registry
  // isolated from the agent sessions used by other gateway tests.
  const agentModuleUrl = new URL("../services/agent.ts", import.meta.url).href;
  const child = Bun.spawn(
    [
      process.execPath,
      "--eval",
      `
        import { DriverRegistry, setDriverRegistry } from "@flywheel/agent-drivers";
        const { initializeAgentService } = await import(${JSON.stringify(agentModuleUrl)});
        const registry = new DriverRegistry();
        registry.selectDriver = async () => {
          throw new Error("Empty database initialization attempted to select a backend");
        };
        setDriverRegistry(registry);
        await initializeAgentService();
        console.log("initialized");
      `,
    ],
    {
      cwd: fileURLToPath(new URL("../../../../", import.meta.url)),
      env: {
        ...process.env,
        DB_FILE_NAME: ":memory:",
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );

  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);

  expect(stderr).toBe("");
  expect(exitCode).toBe(0);
  expect(stdout).toBe("initialized\n");
});

test("unavailable saved sessions do not block startup or erase terminal history", async () => {
  await runRecoveryScenario(`
    await save("unreachable");
    await save("already-failed", "failed");
    await save("already-terminated", "terminated");
    await db.insert(checkpoints).values({
      id: "recoverable-checkpoint", agentId: "unreachable",
      state: { conversationHistory: [{ role: "user", content: "Keep this work" }] },
      createdAt: savedAt,
    });
    await initializeAgentService();
    const rows = await db.select().from(agents);
    const byId = new Map(rows.map(row => [row.id, row]));
    assert.equal(byId.get("unreachable").status, "failed");
    assert.equal(getAgentState("unreachable").currentState, "failed");
    assert.equal(byId.get("already-failed").status, "failed");
    assert.equal(byId.get("already-failed").updatedAt.getTime(), savedAt.getTime());
    assert.equal(byId.get("already-terminated").status, "terminated");
    assert.equal(byId.get("already-terminated").updatedAt.getTime(), savedAt.getTime());
    const stored = await db.select().from(checkpoints);
    assert.equal(stored.length, 1);
    assert.equal(stored[0].state.conversationHistory[0].content, "Keep this work");
    const inventory = await listAgents({});
    assert.equal(inventory.pagination.total, 3);
    assert.ok(inventory.agents.every(agent => !agent.runtimeAvailable && agent.metadataSource === "legacy"));
    const unavailable = await getAgent("unreachable");
    assert.equal(unavailable.state, "failed");
    assert.equal(unavailable.driver, null);
    assert.equal(unavailable.config.provider, undefined);
    assert.equal(unavailable.config.workingDirectory, null);
    assert.equal(unavailable.config.workspaceId, null);
    assert.equal(unavailable.stats.tokensUsed, null);
    assert.deepEqual((await listAgents({ runtimeAvailable: true })).agents, []);
    assert.equal((await listAgents({ state: ["terminated"] })).agents[0].agentId, "already-terminated");
    assert.deepEqual((await listAgents({ driver: ["sdk"] })).agents, []);
    await initializeAgentService();
  `);
});

test("saved inventory preserves safe runtime metadata without acquiring an old session", async () => {
  await runLiveRecoveryScenario(`
    const before = await getAgent("source");
    assert.equal(before.runtimeAvailable, true);
    assert.equal(before.metadataSource, "live");
    _clearAgentsForTest();
    const coldRegistry = new DriverRegistry();
    coldRegistry.selectDriver = async () => { throw new Error("Inventory must not select a driver"); };
    setDriverRegistry(coldRegistry);
    await initializeAgentService();
    const saved = await getAgent("source");
    assert.equal(saved.runtimeAvailable, false);
    assert.equal(saved.metadataSource, "saved");
    assert.equal(saved.state, "failed");
    assert.equal(saved.driver, "sdk");
    assert.deepEqual(saved.config, before.config);
    assert.deepEqual(saved.stats, before.stats);
    const serialized = JSON.stringify(saved);
    for (const privateField of ["systemPrompt", "providerOptions", "temperature", "Preserve project instructions"])
      assert.equal(serialized.includes(privateField), false);
    const callsBefore = [...driver.calls];
    for (const mutation of [
      () => getManagedAgent("source"),
      () => sendMessage("source", "user", "must not execute"),
      () => interruptAgent("source", "SIGINT"),
      () => terminateAgent("source"),
      () => resumeAgent("source"),
      () => recoverAgent("source", "restart"),
      () => captureAgentCheckpointState("source", { requireDriverCheckpoint: true }),
    ]) {
      await assert.rejects(mutation);
    }
    assert.deepEqual(driver.calls, callsBefore);
    assert.equal((await listAgents({ runtimeAvailable: false })).agents.length, 1);
    assert.equal((await getAgent("source")).runtimeAvailable, false);
  `);
});

test("saved inventory REST reads remain available while runtime actions reject the saved ID", async () => {
  const routesModuleUrl = new URL("../routes/agents.ts", import.meta.url).href;
  const honoModuleUrl = import.meta.resolve("hono");
  await runRecoveryScenario(`
    const { Hono } = await import(${JSON.stringify(honoModuleUrl)});
    const { agents: agentRoutes } = await import(${JSON.stringify(routesModuleUrl)});
    const app = new Hono().route("/agents", agentRoutes);
    await save("legacy-terminated", "terminated");
    const response = await app.request("/agents?runtimeAvailable=false");
    assert.equal(response.status, 200);
    const inventory = await response.json();
    assert.equal(inventory.object, "list");
    assert.equal(inventory.data.length, 1);
    assert.equal(inventory.data[0].agentId, "legacy-terminated");
    assert.equal(inventory.data[0].runtimeAvailable, false);
    assert.equal(inventory.data[0].driver, null);
    const detailResponse = await (await app.request("/agents/legacy-terminated")).json();
    assert.equal(detailResponse.object, "agent");
    const detail = detailResponse.data;
    assert.equal(detail.runtimeAvailable, false);
    assert.equal(detail.config.workingDirectory, null);
    assert.equal(detail.handoffCapabilities.capture, false);
    assert.equal(detail.handoffCapabilities.receive, false);
    const statusResponse = await app.request("/agents/legacy-terminated/status");
    assert.equal(statusResponse.status, 200);
    const statusEnvelope = await statusResponse.json();
    assert.equal(statusEnvelope.object, "agent_status");
    const status = statusEnvelope.data;
    assert.equal(status.lifecycleState, "terminated");
    assert.equal(status.runtimeAvailable, false);
    assert.equal(status.uptime, null);
    assert.equal(status.stateEnteredAt, null);
    assert.equal(status.healthChecks.process, "unhealthy");
    assert.equal(status.metrics.tokensUsed, null);
    assert.equal(getAgentState("legacy-terminated"), undefined);
    const liveInventory = await (await app.request("/agents?runtimeAvailable=true")).json();
    assert.deepEqual(liveInventory.data, []);
    assert.equal((await app.request("/agents?runtimeAvailable=unknown")).status, 400);
    assert.equal((await app.request("/agents/legacy-terminated/health-score")).status, 404);
    assert.equal((await app.request("/agents/legacy-terminated", { method: "DELETE" })).status, 404);
    assert.equal((await app.request("/agents/legacy-terminated/output")).status, 200);
    assert.equal((await getAgent("legacy-terminated")).runtimeAvailable, false);
  `);
});

test("native failure checkpoint references remain discoverable after termination and cold restart", async () => {
  const checkpointModuleUrl = new URL(
    "../services/checkpoint.ts",
    import.meta.url,
  ).href;
  await runLiveRecoveryScenario(`
    const { restoreCheckpoint } = await import(${JSON.stringify(checkpointModuleUrl)});
    const history = [{ role: "user", content: "Review the completed file change before retrying" }];
    driver.histories.set("source", history);
    driver.captureCheckpointState = async id => driver.getCheckpoint(id);
    driver.updateState("source", { activityState: "error" });
    const failed = await getAgent("source");
    assert.ok(failed.recoveryCheckpointId);
    const terminated = await terminateAgent("source", false);
    assert.equal(terminated.recoveryCheckpointId, failed.recoveryCheckpointId);
    assert.equal((await getAgent("source")).runtimeAvailable, false);
    _clearAgentsForTest();
    setDriverRegistry(new DriverRegistry());
    await initializeAgentService();
    const saved = await getAgent("source");
    assert.equal(saved.runtimeAvailable, false);
    assert.equal(saved.metadataSource, "saved");
    assert.equal(saved.recoveryCheckpointId, failed.recoveryCheckpointId);
    const checkpoint = await restoreCheckpoint(saved.recoveryCheckpointId, { verify: true });
    assert.deepEqual(checkpoint.conversationHistory, history);
    assert.equal(JSON.stringify(saved).includes(history[0].content), false);
    await assert.rejects(() => getManagedAgent("source"));
  `);
});

test("inventory merges live and saved sessions once and paginates ties consistently", async () => {
  await runLiveRecoveryScenario(`
    await save("z-saved", "terminated");
    await save("a-saved", "failed");
    const all = await listAgents({});
    assert.equal(all.pagination.total, 3);
    assert.equal(all.agents.filter(agent => agent.agentId === "source").length, 1);
    assert.equal(all.agents.find(agent => agent.agentId === "source").runtimeAvailable, true);
    const visited = [];
    let cursor;
    do {
      const page = await listAgents({ limit: 1, ...(cursor && { cursor }) });
      assert.equal(page.pagination.total, 3);
      visited.push(...page.agents.map(agent => agent.agentId));
      cursor = page.pagination.nextCursor;
    } while (cursor);
    assert.deepEqual(visited, all.agents.map(agent => agent.agentId));
    assert.equal(new Set(visited).size, 3);
    assert.equal((await listAgents({ runtimeAvailable: true })).pagination.total, 1);
    assert.equal((await listAgents({ runtimeAvailable: false })).pagination.total, 2);
    assert.equal((await listAgents({ driver: ["sdk"] })).pagination.total, 1);
    const recent = await listAgents({ createdAfter: "2026-01-02T00:00:00Z" });
    assert.equal(recent.pagination.total, 0);
  `);
});

test("saved output paginates retained chunks and respects expiry and disabled persistence", async () => {
  const dbModuleUrl = new URL("../db/index.ts", import.meta.url).href;
  await runRecoveryScenario(`
    const { wsEventLog, sqlite } = await import(${JSON.stringify(dbModuleUrl)});
    await save("saved-output", "terminated");
    const put = async (id, agentId, type, content, expiresAt, sequence) =>
      db.insert(wsEventLog).values({
        id, channel: "agent:output:" + agentId, cursor: id, sequence,
        messageType: "output.chunk", payload: JSON.stringify({ type, content, sequence, streamType: "stdout" }),
        createdAt: new Date(), expiresAt,
      });
    const future = new Date(Date.now() + 60_000);
    await put("old-output", "saved-output", "text", "expired", new Date(Date.now() - 1000), 1);
    await put("first-output", "saved-output", "text", "first", future, 2);
    await put("foreign-output", "someone-else", "text", "private-other", future, 1);
    await put("object-output", "saved-output", "tool_use", { name: "Read", path: "src/main.ts" }, future, 3);
    await put("last-output", "saved-output", "text", "last", future, 4);
    const first = await getAgentOutput("saved-output", { limit: 1 });
    assert.equal(first.chunks[0].content, "first");
    assert.equal(first.pagination.hasMore, true);
    assert.ok(first.pagination.cursor.startsWith("retained:"));
    const rest = await getAgentOutput("saved-output", { cursor: first.pagination.cursor, limit: 2 });
    assert.deepEqual(rest.chunks.map(chunk => chunk.content), [{ name: "Read", path: "src/main.ts" }, "last"]);
    assert.equal(rest.pagination.hasMore, false);
    const textOnly = await getAgentOutput("saved-output", { types: ["text"], limit: 100 });
    assert.deepEqual(textOnly.chunks.map(chunk => chunk.content), ["first", "last"]);
    await assert.rejects(() => getAgentOutput("saved-output", { cursor: "2" }), /retained cursor/);
    await save("other-saved", "terminated");
    await assert.rejects(() => getAgentOutput("other-saved", { cursor: first.pagination.cursor }));
    await assert.rejects(() => getAgentOutput("missing", {}));
    process.env.WS_EVENT_LOG_ENABLED = "false";
    assert.deepEqual((await getAgentOutput("saved-output", {})).chunks, []);
    assert.equal(sqlite.query("SELECT count(*) AS count FROM ws_event_log").get().count, 5);
  `);
});

test("recovers each session through its owner and preserves configuration and activity", async () => {
  await runRecoveryScenario(`
    const now = new Date();
    let subscriptions = 0;
    const configs = new Map();
    for (const [type, id, provider, activityState] of [
      ["sdk", "claude-live", "claude", "idle"],
      ["ntm", "codex-live", "codex", "working"],
    ]) {
      const config = {
        id, provider, model: provider + "-model", workingDirectory: "/work/" + id,
        systemPrompt: "Preserve instructions", maxTokens: 64000,
        providerOptions: { conversationHistory: [{ role: "user", content: "context" }] },
      };
      configs.set(id, config);
      registry.register({
        type, description: type, defaultCapabilities: {},
        factory: async options => ({
          driverId: options.driverId, driverType: type,
          getState: async agentId => {
            if (agentId !== id) throw new Error("Not this backend's session");
            return {
              id, config, activityState, startedAt: now, lastActivityAt: now,
              tokenUsage: { promptTokens: 12, completionTokens: 3, totalTokens: 15 },
              contextHealth: "healthy",
            };
          },
          subscribe: async function* () { subscriptions++; },
        }),
      });
      await registry.getDriver(type, { driverId: type + "-custom" });
      await save(id, "spawning");
    }
    await initializeAgentService();
    const claude = await getAgent("claude-live");
    const codex = await getAgent("codex-live");
    assert.equal(claude.driver, "sdk");
    assert.equal(codex.driver, "ntm");
    assert.equal(codex.config.provider, "codex");
    assert.equal(codex.config.model, "codex-model");
    assert.equal(codex.config.workingDirectory, "/work/codex-live");
    assert.equal(codex.config.maxTokens, 64000);
    assert.equal(codex.stats.tokensUsed, 15);
    const managed = await getManagedAgent("codex-live");
    assert.equal(managed.driverId, "ntm-custom");
    assert.deepEqual(managed.config, configs.get("codex-live"));
    assert.equal(getAgentState("claude-live").currentState, "ready");
    assert.equal(getAgentState("codex-live").currentState, "executing");
    assert.equal(subscriptions, 2);
    await initializeAgentService();
    assert.equal(subscriptions, 2);
    const snapshot = registry.getInstances();
    snapshot.length = 0;
    assert.equal(registry.getInstances().length, 2);
  `);
});
