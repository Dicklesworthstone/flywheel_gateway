import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

const routingAdapterSource = String.raw`
import { createInterface } from "node:readline";
const provider = process.env.FLYWHEEL_ROUTING_TEST_PROVIDER;
const sessionId = provider + "-session";
let model = provider + "-default";
let turns = 0;
const configOptions = () => [{id:"model", name:"Model", category:"model", type:"select", currentValue:model,
  options:[{value:provider + "-default", name:"Default"},{value:provider + "-selected", name:"Selected"}]}];
const send = value => process.stdout.write(JSON.stringify(value) + "\n");
const reply = (id, result) => send({jsonrpc:"2.0", id, result});
createInterface({input:process.stdin}).on("line", line => {
  const {id, method, params} = JSON.parse(line);
  if (method === "initialize") return reply(id, {protocolVersion:1, agentCapabilities:{}});
  if (method === "session/new") return reply(id, {sessionId, configOptions:configOptions()});
  if (method === "session/set_config_option") {
    model = params.value;
    return reply(id, {configOptions:configOptions()});
  }
  if (method === "session/prompt") {
    send({jsonrpc:"2.0", method:"session/update", params:{sessionId, update:{
      sessionUpdate:"agent_message_chunk", content:{type:"text", text:JSON.stringify({
        provider, model, turns:++turns, prompt:params.prompt,
        ...(process.env.FLYWHEEL_ROUTING_TEST_ISOLATED === "1" ? {accountEnvironment:{
          profile:process.env.FLYWHEEL_ROUTING_TEST_PROFILE,
          home:process.env.HOME, codexHome:process.env.CODEX_HOME,
          ambientCredential:process.env.OPENAI_FLYWHEEL_TEST_CREDENTIAL ?? null,
        }} : {})})}}}});
    return reply(id, {stopReason:"end_turn"});
  }
});
`;

async function runRoutingScenario(scenario: string): Promise<void> {
  const serviceUrl = new URL("../services/agent.ts", import.meta.url).href;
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
  const dbUrl = new URL("../db/index.ts", import.meta.url).href;
  const child = Bun.spawn(
    [
      process.execPath,
      "--smol",
      "--eval",
      `
      import assert from "node:assert/strict";
      import { BaseDriver, createDriverOptions, DriverRegistry, setDriverRegistry } from "@flywheel/agent-drivers";
      const { spawnAgent, sendMessage, getAgent, getManagedAgent, recoverAgent, captureAgentCheckpointState, getAgentRecoveryCheckpoint, terminateAgent, _clearAgentsForTest, _registerAgentForTest } =
        await import(${JSON.stringify(serviceUrl)});
      const { createProfile, getProfile, markVerified, setCooldown } = await import(${JSON.stringify(new URL("../caam/account.service.ts", import.meta.url).href)});
      const { getAgentState, onStateChange } = await import(${JSON.stringify(new URL("../services/agent-state-machine.ts", import.meta.url).href)});
      const { createRoutingPolicy, updateRoutingPolicy, listRoutingDecisions } =
        await import(${JSON.stringify(routingUrl)});
      const { upsertRateCard } = await import(${JSON.stringify(costUrl)});
      const { upsertCostCapPolicy, recordWorkspaceSpend } = await import(${JSON.stringify(capsUrl)});
      const { db, sqlite, agents, costRecords } = await import(${JSON.stringify(dbUrl)});
      class RoutingDriver extends BaseDriver {
        spawns = [];
        sends = [];
        history = new Map();
        metered = true;
        healthy = true;
        healthCalls = 0;
        accountHealthy = true;
        accountBindings = [];
        handledEvents = [];
        failSpawn = false;
        wrongModel = false;
        failStop = false;
        healthGate;
        healthEntered;
        constructor(type = "sdk") {
          super({ ...createDriverOptions(type, { driverId: "routing-" + type }), stallThresholdMs: 0 });
          this.metered = type === "sdk";
        }
        getCapabilities() { return { ...super.getCapabilities(), usageAccounting: this.metered, accountIsolation: this.driverType === "sdk" }; }
        async isAccountHealthy(binding) {
          this.accountBindings.push(structuredClone(binding));
          return this.accountHealthy;
        }
        async doHealthCheck() {
          this.healthCalls++;
          this.healthEntered?.();
          await this.healthGate;
          return this.healthy;
        }
        async doSpawn(config) {
          const decision = listRoutingDecisions({ agentId: config.id, purpose: "execution" })[0];
          if (decision) assert.equal(decision.status, "admitted", "journal must precede driver execution");
          this.spawns.push(structuredClone(config));
          if (this.failSpawn) throw new Error("fixture spawn failed");
          this.history.set(config.id, []);
          return {
            id: config.id,
            config: this.wrongModel ? { ...config, model: "unexpected-backend-model" } : config,
            driverId: this.driverId, driverType: this.driverType,
            activityState: "idle", startedAt: new Date(), lastActivityAt: new Date(),
            tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, contextHealth: "healthy",
          };
        }
        async doSend(id, message) {
          this.sends.push({ id, message });
          this.history.get(id).push({ role: "user", content: message });
          return { messageId: crypto.randomUUID(), queued: false };
        }
        async doInterrupt() {}
        async doTerminate() { if (this.failStop) throw new Error("fixture process still alive"); }
        async *subscribe(id, signal) {
          for await (const event of super.subscribe(id, signal)) {
            yield event;
            this.handledEvents.push(event);
          }
        }
        emitRuntimeFailure(id, providerFailure, message = "fixture runtime failure", eventAgentId = id) {
          const event = { type: "error", agentId: eventAgentId, timestamp: new Date(),
            error: new Error(message), recoverable: true,
            ...(providerFailure && { providerFailure }) };
          this.emitEvent(id, event);
          return event;
        }
        async waitForEvent(event) {
          const deadline = Date.now() + 1500;
          while (!this.handledEvents.includes(event) && Date.now() < deadline) await Bun.sleep(1);
          assert.ok(this.handledEvents.includes(event), "agent monitor must finish handling the event");
        }
        async createCheckpoint(id) {
          const state = await this.getState(id);
          return { id: "snapshot-" + id, agentId: id, createdAt: new Date(), tokenUsage: state.tokenUsage };
        }
        async getCheckpoint(id) {
          return { ...await this.createCheckpoint(id), conversationHistory: structuredClone(this.history.get(id)), toolState: {} };
        }
        async applyCheckpoint(id, checkpoint) {
          this.history.set(id, structuredClone(checkpoint.conversationHistory));
          this.setTokenUsage(id, checkpoint.tokenUsage);
          return this.getState(id);
        }
      }
      const driver = new RoutingDriver();
      const registry = new DriverRegistry();
      const register = (backend, supportedProviders = ["claude"]) => registry.register({
        type: backend.driverType, description: "Model routing fixture",
        supportedProviders, defaultCapabilities: backend.getCapabilities(), factory: async () => backend,
      });
      register(driver);
      setDriverRegistry(registry);
      const registerConfiguredAcp = async (providers, isolatedProviders = []) => {
        const { registerDrivers } = await import(${JSON.stringify(new URL("../config/drivers.ts", import.meta.url).href)});
        registerDrivers(registry, { FLYWHEEL_ACP_ADAPTERS: JSON.stringify(Object.fromEntries(providers.map(provider => [provider, {
          binary: process.execPath, args: ["-e", ${JSON.stringify(routingAdapterSource)}],
          env: { FLYWHEEL_ROUTING_TEST_PROVIDER: provider,
            FLYWHEEL_ROUTING_TEST_ISOLATED: isolatedProviders.includes(provider) ? "1" : "0",
            OPENAI_FLYWHEEL_TEST_CREDENTIAL: "configured-ambient-test-secret" },
          accountIsolation: isolatedProviders.includes(provider), rpcTimeoutMs: 1500, promptTimeoutMs: 1500,
        }]))) });
      };
      const start = (options = {}) => spawnAgent({
        workingDirectory: "/tmp", workspaceId: "routing-workspace", driver: "sdk", ...options,
      });
      const newAccount = async (options = {}) => {
        const profile = await createProfile({ workspaceId: "routing-workspace", provider: "claude",
          name: "isolated-work", authMode: "oauth_browser", credentialSource: "isolated", ...options });
        return await markVerified(profile.id);
      };
      const policy = (preferred = [{ provider: "anthropic", model: "selected-model" }], extra = {}) =>
        createRoutingPolicy({ name: "initial-model", route: { preferred }, ...extra });
      const price = async (model, provider = "anthropic") => upsertRateCard({
        model, provider, promptCostPer1kTokens: 1000, completionCostPer1kTokens: 2000,
      });
      const cap = (actions, extra = {}) => upsertCostCapPolicy({
        workspaceId: "routing-workspace", softCapUsd: 0.5, hardCapUsd: 2, actions, ...extra,
      });
      try {
        ${scenario}
        console.log("routing-ok");
      } finally {
        _clearAgentsForTest();
      }
    `,
    ],
    {
      cwd: fileURLToPath(new URL("../../../../", import.meta.url)),
      env: {
        ...process.env,
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        DB_FILE_NAME: ":memory:",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const watchdog = setTimeout(() => child.kill(), 6000);
  try {
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect({ code, stdout, stderr }).toEqual({
      code: 0,
      stdout: "routing-ok\n",
      stderr: "",
    });
  } finally {
    clearTimeout(watchdog);
  }
}

test("creation only routes when explicitly enabled and runtime defaults are not model pins", async () => {
  await runRoutingScenario(`
    policy();
    const direct = await start();
    assert.equal(direct.model, "sonnet-4");
    assert.equal(direct.routingDecisionId, undefined);
    assert.equal(listRoutingDecisions().length, 0);
    const routed = await start({ routing: { enabled: true } });
    assert.equal(routed.model, "selected-model");
    assert.equal(routed.provider, "claude");
    assert.equal(listRoutingDecisions()[0].id, routed.routingDecisionId);
    assert.equal(listRoutingDecisions()[0].status, "spawned");
    assert.equal(driver.sends.length, 0);
  `);
});

test("skips provider-incompatible pins and unavailable backends before executing work", async () => {
  await runRoutingScenario(`
    policy([{ provider: "openai", model: "external-model" }, { provider: "anthropic", model: "selected-model" }]);
    const result = await start({ routing: { enabled: true } });
    assert.equal(result.model, "selected-model");
    const decision = listRoutingDecisions()[0];
    assert.equal(decision.steps[0].outcome, "skipped_unavailable");
    assert.match(decision.steps[0].reason, /cannot enforce/);
    assert.equal(driver.spawns.length, 1);
    const unavailable = new RoutingDriver("ntm");
    unavailable.healthy = false;
    register(unavailable, ["claude", "codex", "gemini"]);
    await assert.rejects(start({ driver: "ntm", routing: { enabled: true } }), error => error.code === "MODEL_ROUTING_UNAVAILABLE");
    assert.equal(driver.spawns.length, 1);
    assert.equal(unavailable.spawns.length, 0);
  `);
});

test("routes Codex and Gemini through explicitly selected model-aware terminal backends", async () => {
  await runRoutingScenario(`
    const terminal = new RoutingDriver("tmux");
    const ntm = new RoutingDriver("ntm");
    register(terminal, ["claude", "codex", "gemini"]);
    register(ntm, ["claude", "codex", "gemini"]);
    const selected = policy([{ provider: "openai", model: "codex-target" }]);
    const codex = await start({ driver: "tmux", provider: "codex", routing: { enabled: true } });
    assert.equal(codex.driver, "tmux");
    assert.equal(codex.provider, "codex");
    assert.equal(codex.model, "codex-target");
    assert.equal(terminal.spawns[0].provider, "codex");
    assert.equal(terminal.spawns[0].model, "codex-target");
    assert.equal(terminal.spawns[0].workspaceId, "routing-workspace");
    updateRoutingPolicy(selected.id, { route: { preferred: [{ provider: "google", model: "gemini-target" }] } });
    const gemini = await start({ driver: "ntm", provider: "gemini", model: "gemini-target", routing: { enabled: true } });
    assert.equal(gemini.driver, "ntm");
    assert.equal(gemini.provider, "gemini");
    assert.equal(gemini.model, "gemini-target");
    assert.equal(ntm.spawns[0].provider, "gemini");
    assert.equal(ntm.spawns[0].model, "gemini-target");
    const decisions = listRoutingDecisions({ purpose: "execution" });
    assert.equal(decisions.length, 2);
    assert.equal(decisions.find(item => item.agentId === codex.agentId).effective.provider, "openai");
    assert.equal(decisions.find(item => item.agentId === gemini.agentId).effective.provider, "google");
    assert.ok(decisions.every(item => item.status === "spawned"));
    assert.equal(driver.healthCalls, 0);
    assert.equal(driver.spawns.length, 0);
    assert.equal(terminal.sends.length + ntm.sends.length, 0);
    assert.equal(db.select().from(costRecords).all().length, 0);
  `);
});

test("routes Codex and Gemini through their configured ACP processes and retains both session owners", async () => {
  await runRoutingScenario(`
    await registerConfiguredAcp(["codex", "gemini"]);
    const selected = policy([{ provider: "openai", model: "codex-selected" }]);
    const running = [];
    try {
      const codex = await start({ driver: "acp", provider: "codex", systemPrompt: "Preserve the task constraints", routing: { enabled: true } });
      running.push(codex.agentId);
      updateRoutingPolicy(selected.id, { route: { preferred: [{ provider: "google", model: "gemini-selected" }] } });
      const gemini = await start({ driver: "acp", provider: "gemini", routing: { enabled: true } });
      running.push(gemini.agentId);
      const owners = [];
      for (const [result, provider, routingProvider] of [[codex, "codex", "openai"], [gemini, "gemini", "google"]]) {
        assert.equal(result.driver, "acp");
        assert.equal(result.provider, provider);
        assert.equal(result.model, provider + "-selected");
        const managed = await getManagedAgent(result.agentId);
        assert.equal(managed.driverId, "acp-" + provider + "-default");
        const owner = registry.getInstance(managed.driverId);
        assert.ok(owner);
        owners.push(owner);
        const decision = listRoutingDecisions({ agentId: result.agentId, purpose: "execution" })[0];
        assert.equal(decision.id, result.routingDecisionId);
        assert.equal(decision.status, "spawned");
        assert.equal(decision.effective.provider, routingProvider);
        assert.equal(decision.effective.model, provider + "-selected");
        await sendMessage(result.agentId, "user", "Continue with " + provider);
        const deadline = Date.now() + 1500;
        while ((await owner.getState(result.agentId)).activityState !== "idle") {
          assert.ok(Date.now() < deadline, "ACP peer must finish the prompt");
          await Bun.sleep(5);
        }
        const output = JSON.parse((await owner.getOutput(result.agentId)).find(line => line.type === "text").content);
        assert.equal(output.provider, provider);
        assert.equal(output.model, provider + "-selected");
        assert.equal(output.turns, 1, "model routing must not submit a hidden prompt");
        assert.deepEqual(output.prompt.at(-1), { type: "text", text: "Continue with " + provider });
        if (provider === "codex") assert.match(output.prompt[0].text, /Preserve the task constraints/);
      }
      assert.notEqual(owners[0], owners[1]);
      assert.equal((await owners[0].getState(codex.agentId)).config.provider, "codex");
      assert.equal((await owners[1].getState(gemini.agentId)).config.provider, "gemini");
      assert.equal(driver.healthCalls, 0);
      assert.equal(driver.spawns.length, 0);
      assert.equal(db.select().from(costRecords).all().length, 0);
    } finally {
      for (const id of running) await terminateAgent(id, false);
    }
  `);
});

test("configured ACP routing skips absent providers and preserves accounting and account admission", async () => {
  await runRoutingScenario(`
    await registerConfiguredAcp(["codex"]);
    policy([{ provider: "google", model: "gemini-selected" }, { provider: "openai", model: "codex-selected" }]);
    const result = await start({ driver: "acp", routing: { enabled: true } });
    try {
      assert.equal(result.provider, "codex");
      assert.equal(result.model, "codex-selected");
      const decision = listRoutingDecisions({ agentId: result.agentId, purpose: "execution" })[0];
      assert.equal(decision.steps[0].outcome, "skipped_unavailable");
      assert.match(decision.steps[0].reason, /does not support provider gemini/);
      await assert.rejects(start({ driver: "acp", provider: "gemini", routing: { enabled: true } }), error => error.code === "MODEL_ROUTING_UNAVAILABLE");
      const isolated = await newAccount({ provider: "codex" });
      await assert.rejects(start({ driver: "acp", provider: "codex", accountId: isolated.id, routing: { enabled: true } }), error => error.code === "PROFILE_NOT_READY");
      await price("codex-selected", "openai");
      cap({ onSoftCap: "notify", onHardCap: "pause" });
      await assert.rejects(start({ driver: "acp", provider: "codex", routing: { enabled: true } }), error => error.code === "MODEL_ROUTING_UNAVAILABLE");
      assert.equal(db.select().from(agents).all().length, 1, "rejected candidates must not start an agent");
      assert.equal(driver.healthCalls, 0);
      assert.equal(driver.spawns.length, 0);
      assert.equal(db.select().from(costRecords).all().length, 0);
    } finally {
      await terminateAgent(result.agentId, false);
    }
  `);
});

test("unpinned provider routing falls back between compatible backends without probing Claude adapters", async () => {
  await runRoutingScenario(`
    const unavailable = new RoutingDriver("ntm");
    unavailable.healthy = false;
    const terminal = new RoutingDriver("tmux");
    register(unavailable, ["claude", "codex", "gemini"]);
    register(terminal, ["claude", "codex", "gemini"]);
    policy([{ provider: "openai", model: "codex-target" }, { provider: "anthropic", model: "claude-fallback" }]);
    const result = await start({ driver: undefined, routing: { enabled: true } });
    assert.equal(result.driver, "tmux");
    assert.equal(result.provider, "codex");
    assert.equal(result.model, "codex-target");
    assert.equal(terminal.spawns.length, 1);
    assert.equal(unavailable.healthCalls, 1);
    assert.equal(unavailable.spawns.length, 0);
    assert.equal(driver.healthCalls, 0);
    assert.equal(listRoutingDecisions({ agentId: result.agentId })[0].steps[0].outcome, "selected");
  `);
});

test("preserves required system instructions by rejecting incompatible candidates before spawn", async () => {
  await runRoutingScenario(`
    const terminal = new RoutingDriver("tmux");
    const ntm = new RoutingDriver("ntm");
    register(terminal, ["claude", "codex", "gemini"]);
    register(ntm, ["claude", "codex", "gemini"]);
    policy([{ provider: "openai", model: "codex-target" }, { provider: "anthropic", model: "claude-fallback" }]);
    const result = await start({ driver: undefined, systemPrompt: "Respect the project invariants", routing: { enabled: true } });
    assert.equal(result.provider, "claude");
    assert.equal(result.model, "claude-fallback");
    assert.equal(driver.spawns[0].systemPrompt, "Respect the project invariants");
    const decision = listRoutingDecisions({ agentId: result.agentId })[0];
    assert.equal(decision.steps[0].outcome, "skipped_unavailable");
    assert.match(decision.steps[0].reason, /system prompt/);
    await assert.rejects(start({ driver: "tmux", provider: "codex", systemPrompt: "Required instruction", routing: { enabled: true } }), error => error.code === "MODEL_ROUTING_UNAVAILABLE");
    assert.equal(terminal.healthCalls + ntm.healthCalls, 0);
    assert.equal(terminal.spawns.length + ntm.spawns.length, 0);
    assert.equal(driver.spawns.length, 1);
  `);
});

test("cost-controlled work cannot use unmetered terminal routing and can select a metered policy fallback", async () => {
  await runRoutingScenario(`
    const terminal = new RoutingDriver("tmux");
    const ntm = new RoutingDriver("ntm");
    register(terminal, ["claude", "codex", "gemini"]);
    register(ntm, ["claude", "codex", "gemini"]);
    await price("codex-target", "openai");
    await price("claude-fallback");
    policy([{ provider: "openai", model: "codex-target" }, { provider: "anthropic", model: "claude-fallback" }]);
    cap({ onSoftCap: "notify", onHardCap: "pause" });
    const result = await start({ driver: undefined, routing: { enabled: true } });
    assert.equal(result.driver, "sdk");
    assert.equal(result.model, "claude-fallback");
    const decision = listRoutingDecisions({ agentId: result.agentId })[0];
    assert.equal(decision.steps[0].outcome, "skipped_unavailable");
    assert.match(decision.steps[0].reason, /capabilit/);
    await assert.rejects(start({ driver: "tmux", provider: "codex", routing: { enabled: true } }), error => error.code === "MODEL_ROUTING_UNAVAILABLE");
    assert.equal(terminal.healthCalls + ntm.healthCalls, 0);
    assert.equal(terminal.spawns.length + ntm.spawns.length, 0);
    assert.equal(driver.spawns.length, 1);
    assert.equal(db.select().from(costRecords).all().length, 0);
  `);
});

test("provider and model pins cannot fall through to a different vendor's policy candidate", async () => {
  await runRoutingScenario(`
    const terminal = new RoutingDriver("tmux");
    register(terminal, ["claude", "codex", "gemini"]);
    policy([{ provider: "anthropic", model: "claude-first" }, { provider: "google", model: "gemini-pinned" }]);
    const result = await start({ driver: "tmux", provider: "gemini", model: "gemini-pinned", routing: { enabled: true } });
    assert.equal(result.provider, "gemini");
    assert.equal(result.model, "gemini-pinned");
    await assert.rejects(start({ driver: "tmux", provider: "codex", routing: { enabled: true } }), error => error.code === "MODEL_ROUTING_UNAVAILABLE");
    assert.equal(terminal.spawns.length, 1);
    assert.equal(driver.spawns.length, 0);
  `);
});

test("explicit model and driver pins are honored without accepting registry fallback", async () => {
  await runRoutingScenario(`
    policy([{ provider: "anthropic", model: "first" }, { provider: "anthropic", model: "pinned" }]);
    const result = await start({ model: "pinned", routing: { enabled: true } });
    assert.equal(result.model, "pinned");
    await assert.rejects(start({ model: "not-in-policy", routing: { enabled: true } }), error => error.code === "MODEL_ROUTING_UNAVAILABLE");
    const alternative = new RoutingDriver("acp");
    register(alternative);
    driver.healthy = false;
    await assert.rejects(start({ routing: { enabled: true } }), error => error.code === "MODEL_ROUTING_UNAVAILABLE");
    assert.equal(driver.spawns.length, 1);
    assert.equal(alternative.spawns.length, 0);
  `);
});

test("context import cannot opt into routing and checkpoint recovery never reroutes or replays", async () => {
  await runRoutingScenario(`
    const initial = policy();
    await assert.rejects(start({ conversationHistory: [], routing: { enabled: true } }), error => error.code === "MODEL_ROUTING_UNAVAILABLE");
    const source = await start({ routing: { enabled: true } });
    await sendMessage(source.agentId, "user", "An explicit instruction");
    await driver.interrupt(source.agentId);
    updateRoutingPolicy(initial.id, { route: { preferred: [{ provider: "anthropic", model: "must-not-migrate" }] } });
    const recovered = await recoverAgent(source.agentId, "restart");
    assert.equal((await getManagedAgent(recovered.replacementAgentId)).config.model, "selected-model");
    assert.equal(listRoutingDecisions({ purpose: "execution" }).length, 1);
    assert.equal(driver.sends.length, 1);
    assert.equal(driver.spawns.length, 2);
    assert.equal(db.select().from(costRecords).all().length, 0);
  `);
});

test("cost controls can adjust an unpinned model while preserving the recommendation", async () => {
  await runRoutingScenario(`
    await price("large"); await price("small");
    policy([{ provider: "anthropic", model: "large" }, { provider: "anthropic", model: "small" }]);
    cap({ onSoftCap: "downgrade", onHardCap: "pause" }, { downgradeModel: { provider: "anthropic", model: "small" } });
    await recordWorkspaceSpend({ workspaceId: "routing-workspace", amountUsd: 0.75 });
    const result = await start({ routing: { enabled: true } });
    assert.equal(result.model, "small");
    const decision = listRoutingDecisions({ agentId: result.agentId })[0];
    assert.equal(decision.model, "large");
    assert.equal(decision.effective.model, "small");
    assert.equal(decision.status, "spawned");
    await assert.rejects(start({ model: "large", routing: { enabled: true } }), error => error.code === "MODEL_ROUTING_UNAVAILABLE");
    assert.equal(driver.spawns.length, 1);
  `);
});

test("hard budgets still block routed creation before the driver spawns", async () => {
  await runRoutingScenario(`
    await price("selected-model"); policy();
    cap({ onSoftCap: "notify", onHardCap: "pause" });
    await recordWorkspaceSpend({ workspaceId: "routing-workspace", amountUsd: 3 });
    await assert.rejects(start({ routing: { enabled: true } }), error => error.code === "QUOTA_EXCEEDED");
    assert.equal(driver.spawns.length, 0);
    assert.equal(listRoutingDecisions()[0].status, "failed");
    assert.equal(db.select().from(agents).all().length, 0);
  `);
});

test("candidate checks do not reserve extra throttle slots", async () => {
  await runRoutingScenario(`
    await price("selected-model"); await price("unavailable", "openai");
    policy([{ provider: "openai", model: "unavailable" }, { provider: "anthropic", model: "selected-model" }]);
    cap({ onSoftCap: "throttle", onHardCap: "pause" });
    await recordWorkspaceSpend({ workspaceId: "routing-workspace", amountUsd: 0.75 });
    const result = await start({ routing: { enabled: true } });
    assert.equal(result.model, "selected-model");
    await assert.rejects(start({ routing: { enabled: true } }), error => error.code === "RATE_LIMITED");
    assert.equal(driver.spawns.length, 1);
  `);
});

test("known pricing and actual usage accounting remain eligibility requirements", async () => {
  await runRoutingScenario(`
    policy([{ provider: "anthropic", model: "unknown-price" }, { provider: "anthropic", model: "selected-model" }]);
    await price("selected-model");
    cap({ onSoftCap: "notify", onHardCap: "pause" });
    const result = await start({ routing: { enabled: true } });
    assert.equal(result.model, "selected-model");
    assert.match(listRoutingDecisions({ agentId: result.agentId })[0].steps[0].reason, /rate card/);
    driver.metered = false;
    register(driver);
    await assert.rejects(start({ routing: { enabled: true } }), error => error.code === "MODEL_ROUTING_UNAVAILABLE");
    assert.equal(driver.spawns.length, 1);
  `);
});

test("a policy disabled during backend inspection cannot reach execution", async () => {
  await runRoutingScenario(`
    const selected = policy();
    let release; let entered;
    driver.healthGate = new Promise(resolve => { release = resolve; });
    const inspecting = new Promise(resolve => { entered = resolve; });
    driver.healthEntered = entered;
    const starting = start({ routing: { enabled: true } });
    await inspecting;
    updateRoutingPolicy(selected.id, { enabled: false });
    release();
    await assert.rejects(starting, error => error.code === "MODEL_ROUTING_UNAVAILABLE");
    assert.equal(driver.spawns.length, 0);
    assert.equal(listRoutingDecisions()[0].status, "failed");
  `);
});

test("failure to persist routing admission prevents driver execution", async () => {
  await runRoutingScenario(`
    policy();
    sqlite.exec("CREATE TEMP TRIGGER reject_admission BEFORE UPDATE ON model_routing_decisions " +
      "WHEN json_extract(NEW.decision_trace, '$.status') = 'admitted' " +
      "BEGIN SELECT RAISE(ABORT, 'routing journal unavailable'); END;");
    await assert.rejects(start({ routing: { enabled: true } }), error => error.code === "MODEL_ROUTING_UNAVAILABLE");
    assert.equal(driver.spawns.length, 0);
    assert.equal(listRoutingDecisions()[0].status, "failed");
  `);
});

test("failed spawn and retained cleanup failures are journaled without prompt replay", async () => {
  await runRoutingScenario(`
    policy();
    driver.failSpawn = true;
    await assert.rejects(start({ agentId: "failed-start", routing: { enabled: true } }));
    assert.equal(listRoutingDecisions({ agentId: "failed-start" })[0].status, "failed");
    driver.failSpawn = false; driver.wrongModel = true; driver.failStop = true;
    await assert.rejects(start({ agentId: "retained-start", routing: { enabled: true } }));
    const decision = listRoutingDecisions({ agentId: "retained-start" })[0];
    assert.equal(decision.status, "failed");
    assert.equal(decision.agentRetained, true);
    assert.equal((await getAgent("retained-start")).state, "paused");
    await assert.rejects(sendMessage("retained-start", "user", "must not run"), error => error.code === "AGENT_PAUSED");
    assert.equal(driver.sends.length, 0);
  `);
});

test("REST creation forwards workspace/task/tags and returns the durable routing decision", async () => {
  await runRoutingScenario(`
    const { Hono } = await import(${JSON.stringify(import.meta.resolve("hono"))});
    const { agents: routes } = await import(${JSON.stringify(new URL("../routes/agents.ts", import.meta.url).href)});
    const app = new Hono();
    app.use("*", async (context, next) => { context.set("auth", { isAdmin: true, userId: "routing-test", workspaceIds: [] }); await next(); });
    app.route("/agents", routes);
    policy(undefined, { match: { workspaceId: "routing-workspace", taskType: "code_edit", agentTags: { team: "platform" } } });
    const response = await app.request("/agents", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workingDirectory: "/tmp", workspaceId: "routing-workspace", driver: "sdk",
        routing: { enabled: true, taskType: "code_edit", agentTags: { team: "platform" } } }),
    });
    assert.equal(response.status, 201);
    const envelope = await response.json();
    const result = envelope.data;
    assert.equal(result.model, "selected-model");
    assert.equal(listRoutingDecisions({ agentId: result.agentId })[0].id, result.routingDecisionId);
    const { spawnAgent: spawnCommand } = await import(${JSON.stringify(new URL("../../../../packages/shared/src/commands/commands/agent.ts", import.meta.url).href)});
    spawnCommand.outputSchema.parse({ ...result, links: envelope.links });
    const commandInput = spawnCommand.inputSchema.parse({ workingDirectory: "/tmp", routing: { enabled: true } });
    assert.equal(commandInput.provider, undefined);
    assert.equal(commandInput.model, undefined);
    assert.equal(commandInput.driver, undefined);
    const invalid = await app.request("/agents", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workingDirectory: "/tmp", routing: { enabled: true, simulatedErrors: [] } }),
    });
    assert.equal(invalid.status, 400);
    assert.equal(driver.spawns.length, 1);
  `);
});

test("isolated account selection uses account readiness and survives checkpoints and recovery", async () => {
  await runRoutingScenario(`
    const profile = await newAccount();
    driver.healthy = false;
    const source = await start({ accountId: profile.id });
    assert.equal(source.accountId, profile.id);
    assert.equal(driver.healthCalls, 0, "ambient API credentials must not gate a bound account");
    assert.deepEqual(driver.accountBindings, [{ accountId: profile.id, workspaceId: "routing-workspace", provider: "claude" }]);
    assert.equal((await getAgent(source.agentId)).config.accountId, profile.id);
    const snapshot = await captureAgentCheckpointState(source.agentId, { requireDriverCheckpoint: true });
    assert.equal(snapshot.agentConfig.accountId, profile.id);
    assert.equal(snapshot.agentConfig.workspaceId, "routing-workspace");
    const recovered = await recoverAgent(source.agentId, "restart");
    assert.equal((await getManagedAgent(recovered.replacementAgentId)).config.accountId, profile.id);
    assert.equal(driver.sends.length, 0, "account selection and recovery must not send a prompt");
  `);
});

test("account admission rejects wrong namespace, scope, provider, backend and cooldown before spawning", async () => {
  await runRoutingScenario(`
    const isolated = await newAccount();
    const vault = await newAccount({ credentialSource: "vault" });
    const unverified = await createProfile({ workspaceId: "routing-workspace", provider: "claude",
      name: "not-verified", authMode: "oauth_browser", credentialSource: "isolated" });
    for (const options of [
      { accountId: "missing" },
      { accountId: isolated.id, workspaceId: "other-workspace" },
      { accountId: isolated.id, provider: "codex" },
      { accountId: isolated.id, driver: "tmux" },
      { accountId: vault.id },
      { accountId: unverified.id },
    ]) await assert.rejects(start(options), error => error.code.startsWith("PROFILE_"));
    await setCooldown(isolated.id, 15);
    await assert.rejects(start({ accountId: isolated.id }), error => error.code === "PROFILE_NOT_READY");
    assert.equal(driver.spawns.length, 0);
    assert.equal(sqlite.query("SELECT COUNT(*) AS count FROM agents").get().count, 0);
  `);
});

test("routing keeps the selected account's provider and never falls back to ambient credentials", async () => {
  await runRoutingScenario(`
    const profile = await newAccount();
    policy([{ provider: "openai", model: "wrong-provider" }, { provider: "anthropic", model: "selected-model" }]);
    driver.healthy = false;
    const routed = await start({ accountId: profile.id, routing: { enabled: true } });
    assert.equal(routed.provider, "claude");
    assert.equal(routed.model, "selected-model");
    assert.equal(routed.accountId, profile.id);
    driver.healthy = true;
    driver.accountHealthy = false;
    const fallback = new RoutingDriver("tmux");
    register(fallback);
    await assert.rejects(start({ accountId: profile.id }));
    assert.equal(driver.spawns.length, 1);
    assert.equal(fallback.spawns.length, 0);
    assert.equal(driver.healthCalls, 0);
  `);
});

test("REST account creation preserves the binding and returns actionable scope errors", async () => {
  await runRoutingScenario(`
    const { Hono } = await import(${JSON.stringify(import.meta.resolve("hono"))});
    const { agents: routes } = await import(${JSON.stringify(new URL("../routes/agents.ts", import.meta.url).href)});
    const app = new Hono();
    app.use("*", async (context, next) => { context.set("auth", { isAdmin: true, userId: "account-test", workspaceIds: [] }); await next(); });
    app.route("/agents", routes);
    const profile = await newAccount();
    const request = (workspaceId) => app.request("/agents", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workingDirectory: "/tmp", workspaceId, accountId: profile.id }),
    });
    const rejected = await request("other-workspace");
    assert.equal(rejected.status, 409);
    assert.equal((await rejected.json()).error.code, "PROFILE_SCOPE_MISMATCH");
    driver.healthy = false;
    const response = await request("routing-workspace");
    assert.equal(response.status, 201, await response.clone().text());
    const result = (await response.json()).data;
    assert.equal(result.accountId, profile.id);
    assert.equal(result.driver, "sdk");
    assert.equal((await getManagedAgent(result.agentId)).config.accountId, profile.id);
    driver.accountHealthy = false;
    const unavailable = await request("routing-workspace");
    assert.equal(unavailable.status, 409);
    assert.equal((await unavailable.json()).error.code, "PROFILE_NOT_READY");
    assert.equal(driver.spawns.length, 1);
  `);
});

async function runIsolatedAcpRoutingScenario(scenario: string): Promise<void> {
  await runRoutingScenario(`
    const { CaamRunner, setCaamRunnerForTesting } = await import(${JSON.stringify(new URL("../caam/runner.ts", import.meta.url).href)});
    const caamCalls = [];
    const rejectedProfiles = new Set();
    setCaamRunnerForTesting(new CaamRunner({
      isLocalWorkspace: workspaceId => workspaceId === "routing-workspace",
      exec: async ({ workspaceId, args }) => {
        assert.equal(workspaceId, "routing-workspace");
        caamCalls.push([...args]);
        const provider = args[0] === "env" ? args[1] : args[2];
        const profile = args[0] === "env" ? args[2] : args[3];
        if (rejectedProfiles.has(profile))
          return { exitCode: 1, stdout: "synthetic-private-caam-error", stderr: "synthetic-private-caam-error" };
        const home = "/private/isolated/" + provider + "/" + profile;
        const result = args[0] === "env" ? { set: {
          HOME: home, XDG_CONFIG_HOME: home + "/config",
          ...(provider === "claude" && { CLAUDE_CONFIG_DIR: home + "/claude" }),
          ...(provider === "codex" && { CODEX_HOME: home + "/codex" }),
          FLYWHEEL_ROUTING_TEST_PROFILE: profile,
          FLYWHEEL_ROUTING_TEST_SECRET: "isolated-private-key-" + profile,
        }, unset: [] } : [{ provider, profile, valid: true, source: "isolated", method: "active", outcome: "accepted" }];
        return { exitCode: 0, stdout: JSON.stringify(result), stderr: "" };
      },
    }));
    const { Hono } = await import(${JSON.stringify(import.meta.resolve("hono"))});
    const { agents: routes } = await import(${JSON.stringify(new URL("../routes/agents.ts", import.meta.url).href)});
    const app = new Hono();
    app.use("*", async (context, next) => { context.set("auth", { isAdmin: true, userId: "isolated-acp-test", workspaceIds: [] }); await next(); });
    app.route("/agents", routes);
    const request = (profile, options = {}) => app.request("/agents", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workingDirectory: "/tmp", workspaceId: "routing-workspace",
        provider: profile.provider, accountId: profile.id, model: profile.provider + "-selected", ...options }),
    });
    const running = [];
    try {
      ${scenario}
    } finally {
      for (const id of running) await terminateAgent(id, false);
      setCaamRunnerForTesting(null);
    }
  `);
}

test("REST creates provider-scoped ACP sessions with the exact isolated account and model", async () => {
  await runIsolatedAcpRoutingScenario(`
    await registerConfiguredAcp(["claude", "codex", "gemini"], ["claude", "codex", "gemini"]);
    policy([{ provider: "openai", model: "codex-selected" },
      { provider: "google", model: "gemini-selected" }, { provider: "anthropic", model: "claude-selected" }]);
    const profiles = await Promise.all([
      newAccount({ provider: "codex", name: "codex-one" }),
      newAccount({ provider: "codex", name: "codex-two" }),
      newAccount({ provider: "gemini", name: "gemini-work" }),
      newAccount({ provider: "claude", name: "claude-work" }),
    ]);
    const owners = [];
    for (const profile of profiles) {
      const response = await request(profile, {
        ...(profile.provider !== "codex" && { driver: "acp" }), routing: { enabled: true },
      });
      assert.equal(response.status, 201, await response.clone().text());
      const result = (await response.json()).data;
      running.push(result.agentId);
      assert.equal(result.driver, "acp");
      assert.equal(result.provider, profile.provider);
      assert.equal(result.accountId, profile.id);
      assert.equal(result.model, profile.provider + "-selected");
      const managed = await getManagedAgent(result.agentId);
      assert.equal(managed.config.workspaceId, "routing-workspace");
      const owner = registry.getInstance(managed.driverId);
      owners.push(owner);
      assert.ok(owner.getCapabilities().accountIsolation);
      assert.equal(owner.getCapabilities().usageAccounting, false);
      const decision = listRoutingDecisions({ agentId: result.agentId })[0];
      assert.equal(decision.status, "spawned");
      assert.equal(decision.effective.provider, { claude:"anthropic", codex:"openai", gemini:"google" }[profile.provider]);
      await sendMessage(result.agentId, "user", "Run the selected account");
      const deadline = Date.now() + 1500;
      while ((await owner.getState(result.agentId)).activityState !== "idle") {
        assert.ok(Date.now() < deadline, "isolated ACP prompt must finish");
        await Bun.sleep(5);
      }
      const output = JSON.parse((await owner.getOutput(result.agentId)).find(line => line.type === "text").content);
      assert.equal(output.accountEnvironment.profile, profile.name);
      assert.equal(output.accountEnvironment.home, "/private/isolated/" + profile.provider + "/" + profile.name);
      assert.equal(output.accountEnvironment.ambientCredential, null);
      if (profile.provider === "codex") assert.equal(output.accountEnvironment.codexHome, output.accountEnvironment.home + "/codex");
      assert.equal(output.turns, 1, "health and identity verification must not submit a prompt");
      const publicState = JSON.stringify({ result, state: await owner.getState(result.agentId),
        stored: sqlite.query("SELECT * FROM agents WHERE id = ?").get(result.agentId) });
      for (const secret of ["/private/isolated/", "isolated-private-key-", "FLYWHEEL_ROUTING_TEST_SECRET"])
        assert.equal(publicState.includes(secret), false);
      assert.deepEqual(caamCalls.filter(args => args.includes(profile.name)).map(args => args.slice(0, 2)), [
        ["env", profile.provider], ["profile", "verify"], ["env", profile.provider],
        ["env", profile.provider], ["profile", "verify"], ["env", profile.provider],
      ]);
    }
    assert.equal(owners[0], owners[1], "same-provider sessions share a driver but never their profile environment");
    assert.equal(new Set(owners).size, 3);
    assert.equal(driver.spawns.length, 0);
    assert.equal(driver.healthCalls, 0);
    assert.equal(db.select().from(costRecords).all().length, 0);
  `);
});

test("REST isolated ACP admission rejects non-opted-in, unavailable and metered accounts without fallback", async () => {
  await runIsolatedAcpRoutingScenario(`
    await registerConfiguredAcp(["codex", "gemini"], ["codex"]);
    const codex = await newAccount({ provider: "codex", name: "codex-ready" });
    const rejected = await newAccount({ provider: "codex", name: "codex-rejected" });
    const gemini = await newAccount({ provider: "gemini", name: "gemini-ambient" });
    const ambient = await request(gemini, { driver: "acp" });
    assert.equal(ambient.status, 409);
    assert.equal((await ambient.json()).error.code, "PROFILE_NOT_READY");
    assert.equal(caamCalls.length, 0, "another provider's opt-in cannot authorize this adapter");
    const accepted = await request(codex);
    assert.equal(accepted.status, 201, await accepted.clone().text());
    running.push((await accepted.json()).data.agentId);
    rejectedProfiles.add(rejected.name);
    const unavailable = await request(rejected);
    assert.equal(unavailable.status, 409);
    const failure = await unavailable.json();
    assert.equal(failure.error.code, "PROFILE_NOT_READY");
    assert.equal(JSON.stringify(failure).includes("synthetic-private-caam-error"), false);
    assert.equal(sqlite.query("SELECT COUNT(*) AS count FROM agents").get().count, 1);
    await price("codex-selected", "openai");
    policy([{ provider: "openai", model: "codex-selected" }]);
    cap({ onSoftCap: "notify", onHardCap: "pause" });
    const metered = await request(codex, { routing: { enabled: true } });
    assert.equal(metered.status, 409);
    assert.equal((await metered.json()).error.code, "MODEL_ROUTING_UNAVAILABLE");
    assert.equal(sqlite.query("SELECT COUNT(*) AS count FROM agents").get().count, 1);
    assert.equal(driver.spawns.length, 0);
    assert.equal(driver.healthCalls, 0);
    assert.equal(db.select().from(costRecords).all().length, 0);
  `);
});

test("runtime rate limits cool only the session's exact isolated account and report its retry time", async () => {
  await runRoutingScenario(`
    const selected = await newAccount();
    const other = await newAccount({ name: "other-isolated" });
    const vault = await newAccount({ credentialSource: "vault" });
    const otherWorkspace = await newAccount({ workspaceId: "another-workspace" });
    const source = await start({ accountId: selected.id });
    const retryAt = new Date(Math.ceil(Date.now() / 1000) * 1000 + 30 * 60 * 1000);
    const event = driver.emitRuntimeFailure(source.agentId, { code: "rate_limit", retryAt });
    await driver.waitForEvent(event);
    const cooled = await getProfile(selected.id);
    assert.equal(cooled.status, "cooldown");
    assert.equal(cooled.cooldownUntil.getTime(), retryAt.getTime());
    for (const profile of [other, vault, otherWorkspace]) {
      const unchanged = await getProfile(profile.id);
      assert.equal(unchanged.status, "verified");
      assert.equal(unchanged.cooldownUntil, undefined);
    }
    const failure = getAgentState(source.agentId);
    assert.equal(failure.currentState, "failed");
    assert.equal(failure.history.at(-1).error.code, "ACCOUNT_RATE_LIMITED");
    assert.ok(failure.history.at(-1).error.message.includes(retryAt.toISOString()));
    assert.match(failure.history.at(-1).error.message, /another verified account/);
    await assert.rejects(start({ accountId: selected.id }), error => error.code === "PROFILE_NOT_READY");
    assert.equal(driver.spawns.length, 1, "rate limits must not rotate accounts or create a replacement");
    assert.equal(driver.sends.length, 0, "failed work must never replay");
    const snapshot = await captureAgentCheckpointState(source.agentId, { requireDriverCheckpoint: true });
    assert.equal("accountProfileName" in snapshot.agentConfig, false, "private identity snapshots must not enter checkpoints");
  `);
});

test("generic errors and unbound rate limits do not alter account metadata", async () => {
  await runRoutingScenario(`
    const profile = await newAccount();
    const bound = await start({ accountId: profile.id });
    const unbound = await start();
    const generic = driver.emitRuntimeFailure(bound.agentId, undefined, "text containing 429 rate limit is not authoritative");
    await driver.waitForEvent(generic);
    const limited = driver.emitRuntimeFailure(unbound.agentId, { code: "rate_limit" });
    await driver.waitForEvent(limited);
    const unchanged = await getProfile(profile.id);
    assert.equal(unchanged.status, "verified");
    assert.equal(unchanged.cooldownUntil, undefined);
    for (const source of [bound, unbound]) {
      const state = getAgentState(source.agentId);
      assert.equal(state.currentState, "failed");
      assert.equal(state.history.at(-1).error.code, "AGENT_RUNTIME_ERROR");
    }
    assert.equal(getAgentState(bound.agentId).history.at(-1).error.message, generic.error.message);
    assert.equal(driver.spawns.length, 2);
    assert.equal(driver.sends.length, 0);
  `);
});

test("account cooldown persistence failures never swallow the agent's runtime failure", async () => {
  await runRoutingScenario(`
    const profile = await newAccount();
    const source = await start({ accountId: profile.id });
    sqlite.exec("CREATE TEMP TRIGGER reject_profile_cooldown BEFORE UPDATE ON account_profiles " +
      "WHEN NEW.status = 'cooldown' BEGIN SELECT RAISE(ABORT, 'private-metadata-error'); END;");
    const event = driver.emitRuntimeFailure(source.agentId, { code: "rate_limit" });
    await driver.waitForEvent(event);
    assert.equal((await getProfile(profile.id)).status, "verified");
    const failure = getAgentState(source.agentId);
    assert.equal(failure.currentState, "failed");
    assert.equal(failure.history.at(-1).error.code, "ACCOUNT_RATE_LIMITED");
    assert.match(failure.history.at(-1).error.message, /selected account was rate limited/);
    assert.equal(failure.history.at(-1).error.message.includes("private-metadata-error"), false);
    assert.equal(driver.spawns.length, 1);
    assert.equal(driver.sends.length, 0);
  `);
});

test("stale monitor errors and mismatched event identities cannot cool or fail another owner", async () => {
  await runRoutingScenario(`
    const profile = await newAccount();
    const source = await start({ accountId: profile.id });
    const wrongIdentity = driver.emitRuntimeFailure(source.agentId, { code: "rate_limit" }, "stale failure", "different-agent");
    await driver.waitForEvent(wrongIdentity);
    assert.equal(getAgentState(source.agentId).currentState, "ready");
    assert.equal((await getProfile(profile.id)).status, "verified");
    _registerAgentForTest({ id: source.agentId, createdAt: new Date(), driver });
    const stale = driver.emitRuntimeFailure(source.agentId, { code: "rate_limit" });
    await driver.waitForEvent(stale);
    assert.equal(getAgentState(source.agentId).currentState, "ready");
    assert.equal((await getProfile(profile.id)).status, "verified");
    assert.equal(driver.spawns.length, 1);
    assert.equal(driver.sends.length, 0);
  `);
});

async function runNativeRecoveryScenario(scenario: string): Promise<void> {
  await runRoutingScenario(`
    const { ClaudeSDKDriver } = await import(${JSON.stringify(new URL("../../../../packages/agent-drivers/src/sdk/claude-driver.ts", import.meta.url).href)});
    const { getCheckpoint, getAgentCheckpoints, verifyCheckpoint, restoreManagedCheckpoint } =
      await import(${JSON.stringify(new URL("../services/checkpoint.ts", import.meta.url).href)});
    const model = "native-recovery-model";
    const calls = [];
    const bindings = [];
    const responses = [];
    const sdkEvent = (value) => ({ uuid: crypto.randomUUID(), session_id: "11111111-1111-4111-8111-111111111111",
      parent_tool_use_id: null, ...value });
    const assistant = (content) => sdkEvent({ type: "assistant", message: {
      id: "partial-response", model, content, usage: { input_tokens: 12, output_tokens: 8 } } });
    const toolResult = (failed = false) => sdkEvent({ type: "user", message: { content: [
      { type: "tool_result", tool_use_id: "write-one", content: "one change completed", is_error: failed } ] } });
    const success = () => sdkEvent({ type: "result", subtype: "success", is_error: false, result: "Done",
      usage: { input_tokens: 12, output_tokens: 8 }, modelUsage: { [model]: {
        inputTokens: 12, outputTokens: 8, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } } });
    const partial = () => [assistant([
      { type: "text", text: "Prepared a change." },
      { type: "tool_use", id: "write-one", name: "Write", input: { file_path: "/tmp/recovery-file", content: "changed" } },
    ]), toolResult(), new Error("private-provider-failure")];
    class NativeRecoveryDriver extends ClaudeSDKDriver {
      captures = [];
      snapshots = [];
      stops = [];
      captureGate;
      captureEntered;
      failCapture = false;
      silentTerminal = false;
      async doHealthCheck() { return true; }
      async captureCheckpointState(id) {
        const snapshot = super.captureCheckpointState(id);
        this.captures.push(id);
        this.captureEntered?.();
        await this.captureGate;
        if (this.failCapture) throw new Error("private-capture-failure");
        const value = await snapshot;
        this.snapshots.push(structuredClone(value));
        return value;
      }
      emitEvent(id, event) {
        if (this.silentTerminal && (event.type === "error" ||
          (event.type === "state_change" && event.newState === "error"))) return;
        super.emitEvent(id, event);
      }
      emitFailure(id, eventAgentId = id) {
        this.emitEvent(id, { type: "error", agentId: eventAgentId, timestamp: new Date(),
          error: new Error("stale-error"), recoverable: true });
      }
      async doTerminate(id) {
        this.stops.push(id);
        await super.doTerminate(id);
      }
    }
    const native = new NativeRecoveryDriver({ ...createDriverOptions("sdk", { driverId: "native-recovery" }),
      stallThresholdMs: 0 }, {
      apiKey: "ambient-private-key",
      resolveAccountEnvironment: async (binding) => {
        bindings.push(structuredClone(binding));
        return { set: { ANTHROPIC_API_KEY: "isolated-private-key", HOME: "/tmp/isolated-profile",
          XDG_CONFIG_HOME: "/tmp/isolated-profile/config", CLAUDE_CONFIG_DIR: "/tmp/isolated-profile/claude" }, unset: [] };
      },
      query: (args) => {
        calls.push(args);
        const messages = responses.shift() ?? partial();
        return { async *[Symbol.asyncIterator]() {
          for (const message of messages) {
            if (message instanceof Error) throw message;
            yield message;
          }
        }, close() {} };
      },
    });
    register(native);
    await price(model);
    const waitForState = async (id, expected) => {
      const until = Date.now() + 1500;
      while (Date.now() < until) {
        if ((await native.getState(id)).activityState === expected) return;
        await Bun.sleep(1);
      }
      assert.fail("native runtime did not reach " + expected);
    };
    const waitForFailure = async (id) => {
      const until = Date.now() + 1500;
      while (Date.now() < until) {
        if (getAgentState(id)?.currentState === "failed") return;
        await Bun.sleep(1);
      }
      assert.fail("monitor did not publish runtime failure");
    };
    ${scenario}
  `);
}

test("native runtime recovery is persisted before failure publication and immediate task cleanup", async () => {
  await runNativeRecoveryScenario(`
    const selected = await newAccount();
    await newAccount({ name: "unselected-account" });
    let releaseCapture;
    native.captureGate = new Promise(resolve => { releaseCapture = resolve; });
    const entered = new Promise(resolve => { native.captureEntered = resolve; });
    const failureEvents = [];
    const stopEvents = onStateChange(event => {
      if (event.currentState !== "failed") return;
      const checkpointId = event.error?.details?.recoveryCheckpointId;
      assert.ok(checkpointId);
      assert.ok(sqlite.query("SELECT id FROM checkpoints WHERE id = ?").get(checkpointId),
        "failure publication must follow durable checkpoint storage");
      failureEvents.push(event);
    });
    const source = await start({ accountId: selected.id, model });
    const accepted = await sendMessage(source.agentId, "user", "Perform one change");
    assert.ok(accepted.messageId, "native Send acknowledges before its request fails");
    await entered;
    await waitForState(source.agentId, "error");
    const cleanup = terminateAgent(source.agentId);
    await Bun.sleep(5);
    assert.equal(native.stops.length, 0, "cleanup must join the exact in-flight capture");
    assert.equal(getAgentState(source.agentId).currentState, "executing");
    releaseCapture();
    const receipt = await cleanup;
    stopEvents();
    assert.ok(receipt.recoveryCheckpointId);
    assert.equal(failureEvents.length, 1, "error and state-change events share one saved failure");
    assert.equal(failureEvents[0].error.details.recoveryCheckpointId, receipt.recoveryCheckpointId);
    assert.equal(native.captures.length, 1);
    assert.deepEqual(native.stops, [source.agentId]);
    assert.equal(calls.length, 1, "cleanup never replays the failed prompt");
    await assert.rejects(native.getState(source.agentId));
    const saved = await getCheckpoint(receipt.recoveryCheckpointId);
    assert.equal(saved.agentId, source.agentId);
    assert.deepEqual(saved.agentConfig, {
      provider: "claude", model, driver: "sdk", workingDirectory: "/tmp",
      workspaceId: "routing-workspace", accountId: selected.id,
    });
    assert.deepEqual(saved.conversationHistory, JSON.parse(JSON.stringify(native.snapshots[0].conversationHistory)));
    assert.deepEqual(saved.toolState, native.snapshots[0].toolState);
    assert.deepEqual(saved.tokenUsage, native.snapshots[0].tokenUsage);
    assert.equal(saved.toolState.lastTool.output, "one change completed");
    assert.equal(saved.tokenUsage.totalTokens, 20);
    assert.ok(saved.tags.includes("runtime-recovery"));
    for (const secret of ["ambient-private-key", "isolated-private-key", "private-provider-failure", "accountProfileName"])
      assert.equal(JSON.stringify(saved).includes(secret), false);
    assert.equal((await verifyCheckpoint(saved.id)).valid, true);
    assert.equal((await getAgentCheckpoints(source.agentId)).length, 1);
    const restored = await restoreManagedCheckpoint(source.agentId, saved.id, { createNew: true });
    assert.equal((await getAgent(restored.sessionId)).config.accountId, selected.id);
    assert.equal(calls.length, 1, "portable restore imports reference state without executing saved work");
    assert.ok(bindings.every(binding => binding.accountId === selected.id));
    await terminateAgent(restored.sessionId);
  `);
});

test("native runtime recovery covers driver-error polling before the monitor observes failure", async () => {
  await runNativeRecoveryScenario(`
    const selected = await newAccount();
    native.silentTerminal = true;
    const source = await start({ accountId: selected.id, model });
    await sendMessage(source.agentId, "user", "Perform one change");
    await waitForState(source.agentId, "error");
    assert.equal(native.captures.length, 0, "fixture withholds terminal events from the monitor");
    const receipt = await terminateAgent(source.agentId);
    assert.ok(receipt.recoveryCheckpointId);
    const saved = await getCheckpoint(receipt.recoveryCheckpointId);
    assert.equal(saved.agentConfig.accountId, selected.id);
    assert.equal(saved.toolState.lastTool.output, "one change completed");
    assert.equal(native.captures.length, 1);
    assert.equal(calls.length, 1);
  `);
});

test("native runtime recovery failures preserve the original failure and still release the session", async () => {
  for (const failure of ["storage", "capture"]) {
    await runNativeRecoveryScenario(`
      const failureMode = ${JSON.stringify(failure)};
      if (failureMode === "storage") sqlite.exec("CREATE TEMP TRIGGER reject_recovery_checkpoint BEFORE INSERT ON checkpoints " +
        "BEGIN SELECT RAISE(ABORT, 'private-storage-failure'); END;");
      else native.failCapture = true;
      const source = await start({ model });
      await sendMessage(source.agentId, "user", "Perform one change");
      await waitForState(source.agentId, "error");
      await waitForFailure(source.agentId);
      const failure = getAgentState(source.agentId).history.at(-1).error;
      assert.equal(failure.code, "AGENT_RUNTIME_ERROR");
      assert.equal(failure.details?.recoveryCheckpointId, undefined);
      assert.equal((await getAgent(source.agentId)).recoveryCheckpointId, undefined);
      assert.equal(await getAgentRecoveryCheckpoint(source.agentId), undefined);
      const receipt = await terminateAgent(source.agentId);
      assert.equal(receipt.recoveryCheckpointId, undefined);
      assert.equal((await getAgentCheckpoints(source.agentId)).length, 0);
      assert.equal(native.captures.length, 1, "duplicate terminal signals must not repeatedly retry capture");
      assert.deepEqual(native.stops, [source.agentId]);
      assert.equal(calls.length, 1);
    `);
  }
});

test("failed native tools followed by successful completion do not create terminal recovery checkpoints", async () => {
  await runNativeRecoveryScenario(`
    responses.push([partial()[0], toolResult(true), success()]);
    const source = await start({ model });
    await sendMessage(source.agentId, "user", "Inspect and handle a tool failure");
    await waitForState(source.agentId, "idle");
    assert.equal(await getAgentRecoveryCheckpoint(source.agentId), undefined);
    const receipt = await terminateAgent(source.agentId);
    assert.equal(receipt.recoveryCheckpointId, undefined);
    assert.equal(native.captures.length, 0);
    assert.equal((await getAgentCheckpoints(source.agentId)).length, 0);
    assert.equal(calls.length, 1);
  `);
});

test("native runtime recovery never invents an account binding for an unbound session", async () => {
  await runNativeRecoveryScenario(`
    await newAccount();
    const source = await start({ model });
    await sendMessage(source.agentId, "user", "Perform one change");
    await waitForState(source.agentId, "error");
    await waitForFailure(source.agentId);
    const details = await getAgent(source.agentId);
    assert.ok(details.recoveryCheckpointId);
    assert.equal(details.recoveryCheckpointId, await getAgentRecoveryCheckpoint(source.agentId));
    const receipt = await terminateAgent(source.agentId);
    const saved = await getCheckpoint(receipt.recoveryCheckpointId);
    assert.equal(Object.hasOwn(saved.agentConfig, "accountId"), false);
    assert.equal(bindings.length, 0);
    assert.equal(JSON.stringify(saved).includes("ambient-private-key"), false);
    assert.equal(calls.length, 1);
  `);
});

test("stale native errors cannot capture a replacement owner or a mismatched event identity", async () => {
  await runNativeRecoveryScenario(`
    const source = await start({ model });
    native.emitFailure(source.agentId, "another-agent");
    await Bun.sleep(5);
    assert.equal(native.captures.length, 0);
    _registerAgentForTest({ id: source.agentId, createdAt: new Date(), driver: native });
    native.emitFailure(source.agentId);
    await Bun.sleep(5);
    assert.equal(native.captures.length, 0);
    assert.equal((await getAgentCheckpoints(source.agentId)).length, 0);
    assert.equal(getAgentState(source.agentId).currentState, "ready");
    assert.equal(calls.length, 0);
  `);
});

test("native runtime recovery and termination cannot claim an owner replaced during capture", async () => {
  await runNativeRecoveryScenario(`
    let releaseCapture;
    native.captureGate = new Promise(resolve => { releaseCapture = resolve; });
    const entered = new Promise(resolve => { native.captureEntered = resolve; });
    const source = await start({ model });
    await sendMessage(source.agentId, "user", "Perform one change");
    await entered;
    await waitForState(source.agentId, "error");
    const stopping = terminateAgent(source.agentId);
    const reading = getAgent(source.agentId);
    const replacement = new RoutingDriver();
    await replacement.spawn({ id: source.agentId, provider: "claude", model, workingDirectory: "/tmp" });
    _registerAgentForTest({ id: source.agentId, createdAt: new Date(), driver: replacement });
    releaseCapture();
    await assert.rejects(stopping, error => error.code === "AGENT_NOT_FOUND");
    await assert.rejects(reading, error => error.code === "AGENT_NOT_FOUND");
    assert.equal(native.stops.length, 0, "the old termination must not reach either runtime");
    assert.equal((await replacement.getState(source.agentId)).activityState, "idle");
    assert.equal((await getAgentCheckpoints(source.agentId)).length, 0);
    assert.equal((await getAgent(source.agentId)).recoveryCheckpointId, undefined);
    assert.equal(getAgentState(source.agentId).currentState, "executing");
  `);
});
