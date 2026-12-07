import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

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
      const { spawnAgent, sendMessage, getAgent, getManagedAgent, recoverAgent, captureAgentCheckpointState, _clearAgentsForTest, _registerAgentForTest } =
        await import(${JSON.stringify(serviceUrl)});
      const { createProfile, getProfile, markVerified, setCooldown } = await import(${JSON.stringify(new URL("../caam/account.service.ts", import.meta.url).href)});
      const { getAgentState } = await import(${JSON.stringify(new URL("../services/agent-state-machine.ts", import.meta.url).href)});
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
