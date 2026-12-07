import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Isolate global driver registration while exercising real lifecycle and SQLite writes. */
async function runTemplateScenario(
  scenario: string,
  databasePath = ":memory:",
): Promise<void> {
  const source = new URL("../", import.meta.url);
  const moduleUrl = (path: string) => new URL(path, source).href;
  const child = Bun.spawn(
    [
      process.execPath,
      "--smol",
      "--eval",
      `
      import assert from "node:assert/strict";
      const { Hono } = await import(${JSON.stringify(import.meta.resolve("hono"))});
      import { ClaudeSDKDriver, createDriverOptions, DriverRegistry, setDriverRegistry } from "@flywheel/agent-drivers";
      const { getManagedAgent, listAgents, _clearAgentsForTest } = await import(${JSON.stringify(moduleUrl("services/agent.ts"))});
      const { createAgentTemplate, getAgentTemplate, listAgentTemplates } = await import(${JSON.stringify(moduleUrl("services/templates-library.service.ts"))});
      const { sqlite } = await import(${JSON.stringify(moduleUrl("db/index.ts"))});
      const { templates } = await import(${JSON.stringify(moduleUrl("routes/templates.ts"))});
      const { agents } = await import(${JSON.stringify(moduleUrl("routes/agents.ts"))});
      const { authMiddleware } = await import(${JSON.stringify(moduleUrl("middleware/auth.ts"))});
      const { kvSet } = await import(${JSON.stringify(moduleUrl("services/kv-persistence.service.ts"))});
      const costCapUrl = ${JSON.stringify(moduleUrl("services/cost-cap.service.ts"))};
      const driver = new ClaudeSDKDriver({
        ...createDriverOptions("sdk", { driverId: "template-fixture" }), stallThresholdMs: 0,
      }, { simulation: true });
      const registry = new DriverRegistry();
      registry.register({ type: "sdk", description: "Real SDK template fixture", supportedProviders: ["claude"],
        defaultCapabilities: driver.getCapabilities(), factory: async () => driver });
      await registry.getDriver("sdk", { driverId: driver.driverId });
      registry.selectDriver = async () => ({ driver, type: "sdk", reason: "Template fixture", warnings: [] });
      setDriverRegistry(registry);
      const originalSpawn = driver.spawn.bind(driver);
      let spawnCalls = 0;
      let failSpawn = false;
      driver.spawn = async config => {
        spawnCalls++;
        if (failSpawn) throw new Error("Fixture driver unavailable");
        return originalSpawn(config);
      };
      let promptExecutions = 0;
      driver.send = async () => { promptExecutions++; throw new Error("Instantiation must not execute a prompt"); };
      const app = new Hono().use("*", authMiddleware()).route("/templates", templates).route("/agents", agents);
      const headers = { "content-type": "application/json", authorization: "Bearer template-test-key" };
      const post = (path, body, authenticated = true) => app.request(path, {
        method: "POST", headers: authenticated ? headers : { "content-type": "application/json" }, body: JSON.stringify(body),
      });
      const instantiate = (overrides = {}, id = "agt_tpl_refactor") => post("/templates/agents/" + id + "/instantiate", {
        workingDirectory: process.cwd(), driver: "sdk", ...overrides,
      });
      const readBody = async (response, status) => {
        const body = await response.json();
        assert.equal(response.status, status, JSON.stringify(body));
        return body;
      };
      const agentCount = () => sqlite.query("SELECT COUNT(*) AS count FROM agents").get().count;
      try {
        ${scenario}
        assert.equal(promptExecutions, 0);
        console.log("template-ok");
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
        DB_FILE_NAME: databasePath,
        GATEWAY_ADMIN_KEY: "template-test-key",
        JWT_SECRET: "",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const watchdog = setTimeout(() => child.kill(), 10_000);
  try {
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect({ code, stdout, stderr }).toEqual({
      code: 0,
      stdout: "template-ok\n",
      stderr: "",
    });
  } finally {
    clearTimeout(watchdog);
  }
}

test("agent preset HTTP instantiation creates a real queryable SDK agent with the requested configuration", async () => {
  await runTemplateScenario(`
    const preset = getAgentTemplate("agt_tpl_refactor");
    const response = await instantiate({ workspaceId: "template-workspace", agentName: "WS Refactor Bot" });
    const { data } = await readBody(response, 201);
    assert.match(data.agentId, /^agent_/);
    assert.equal(data.instanceId, data.agentId);
    assert.equal(data.state, "ready");
    assert.equal(data.driver, "sdk");
    assert.equal(data.provider, "claude");
    assert.equal(data.model, preset.modelConfig.model);
    assert.equal(data.templateUsageRecorded, true);
    assert.equal(response.headers.get("location"), "/agents/" + data.agentId);
    const detail = await readBody(await app.request(response.headers.get("location"), { headers }), 200);
    assert.equal(detail.data.agentId, data.agentId);
    const managed = await getManagedAgent(data.agentId);
    assert.equal(managed.config.name, "WS Refactor Bot");
    assert.equal(managed.config.workingDirectory, process.cwd());
    assert.equal(managed.config.workspaceId, "template-workspace");
    assert.equal(managed.config.systemPrompt, preset.systemPrompt);
    assert.equal(managed.config.maxTokens, preset.contextConfig.maxContextTokens);
    const runtime = await driver.getState(data.agentId);
    assert.equal(runtime.config.model, preset.modelConfig.model);
    assert.equal(runtime.config.systemPrompt, preset.systemPrompt);
    assert.equal(runtime.config.name, "WS Refactor Bot");
    assert.equal((await listAgents({})).agents[0].agentId, data.agentId);
    assert.equal(sqlite.query("SELECT status FROM agents WHERE id = ?").get(data.agentId).status, "ready");
    assert.equal(agentCount(), 1);
    assert.equal(spawnCalls, 1);
    assert.equal(getAgentTemplate("agt_tpl_refactor").usageCount, 1);
  `);
});

test("agent presets preserve account admission and never replace an unavailable selection with gateway credentials", async () => {
  await runTemplateScenario(`
    const { createProfile, markVerified } = await import(${JSON.stringify(new URL("../caam/account.service.ts", import.meta.url).href)});
    const profile = await createProfile({ workspaceId: "account-workspace", provider: "claude",
      name: "preset-account", authMode: "oauth_browser", credentialSource: "isolated" });
    await markVerified(profile.id);
    for (const accountId of ["missing-account", profile.id]) {
      const response = await instantiate({ accountId, workspaceId: "different-workspace" });
      const body = await readBody(response, 409);
      assert.equal(body.error.code, "PROFILE_SCOPE_MISMATCH");
    }
    assert.equal(spawnCalls, 0);
    assert.equal(agentCount(), 0);
    assert.equal(getAgentTemplate("agt_tpl_refactor").usageCount, 0);
  `);
});

test("custom agent templates are isolated from caller mutation and cannot overwrite another template", async () => {
  await runTemplateScenario(`
    const input = { id: "custom-agent", name: "Documentation helper", category: "documentation",
      agentType: "claude", modelConfig: { model: "sonnet-4" }, systemPrompt: "Preserve documented contracts." };
    const created = await post("/templates/agents", input);
    const { data } = await readBody(created, 201);
    assert.equal(data.id, input.id);
    assert.equal(created.headers.get("location"), "/templates/agents/custom-agent");
    assert.equal((await readBody(await app.request(created.headers.get("location"), { headers }), 200)).data.name, input.name);
    const returned = getAgentTemplate(input.id);
    returned.name = "Mutated";
    returned.modelConfig.model = "Mutated";
    const listed = listAgentTemplates("documentation");
    listed[0].name = "Also mutated";
    assert.equal(getAgentTemplate(input.id).name, input.name);
    assert.equal(getAgentTemplate(input.id).modelConfig.model, "sonnet-4");
    assert.equal((await readBody(await post("/templates/agents", { ...input, name: "Replacement" }), 409)).error.code, "TEMPLATE_ALREADY_EXISTS");
    await readBody(await post("/templates/agents", { ...input, id: "agt_tpl_refactor" }), 409);
    assert.equal(getAgentTemplate(input.id).name, input.name);
    assert.equal(getAgentTemplate("agt_tpl_refactor").isBuiltIn, true);
    assert.equal(spawnCalls, 0);
  `);
});

test("custom definitions and successful agent-template usage survive a process restart", async () => {
  const directory = mkdtempSync(join(tmpdir(), "flywheel-agent-template-"));
  const databasePath = join(directory, "templates.db");
  await runTemplateScenario(
    `
    createAgentTemplate({ id: "durable-profile", name: "Persistent tester", category: "testing",
      agentType: "claude", modelConfig: { model: "sonnet-4" }, systemPrompt: "Test observable behavior.",
      contextConfig: { maxContextTokens: 120000 } });
    const { data } = await readBody(await instantiate({}, "durable-profile"), 201);
    assert.equal(data.agentName, "Persistent tester");
    assert.equal((await getManagedAgent(data.agentId)).config.name, "Persistent tester");
    assert.equal(getAgentTemplate("durable-profile").usageCount, 1);
  `,
    databasePath,
  );
  await runTemplateScenario(
    `
    const profile = getAgentTemplate("durable-profile");
    assert.equal(profile.name, "Persistent tester");
    assert.equal(profile.systemPrompt, "Test observable behavior.");
    assert.equal(profile.contextConfig.maxContextTokens, 120000);
    assert.equal(profile.usageCount, 1);
    const { data } = await readBody(await app.request("/templates/agents/durable-profile", { headers }), 200);
    assert.equal(data.usageCount, 1);
    assert.ok(listAgentTemplates("testing").some(entry => entry.id === "durable-profile"));
    assert.equal(agentCount(), 1);
    assert.equal(spawnCalls, 0);
  `,
    databasePath,
  );
});

test("agent-template authentication and input failures do not create sessions or increment usage", async () => {
  await runTemplateScenario(`
    await readBody(await post("/templates/agents/agt_tpl_refactor/instantiate", { workingDirectory: process.cwd() }, false), 401);
    await readBody(await post("/templates/agents/agt_tpl_refactor/instantiate", {}), 400);
    await readBody(await instantiate({ workingDirectory: "relative/path" }), 400);
    await readBody(await instantiate({ workingDirectory: process.cwd() + "/README.md" }), 400);
    await readBody(await instantiate({ workingDirectory: "/tmp/missing-template-directory-" + crypto.randomUUID() }), 400);
    await readBody(await instantiate({ unknownSetting: true }), 400);
    await readBody(await instantiate({}, "missing-profile"), 404);
    const limit = await readBody(await instantiate({ maxCostPerSession: 25 }), 422);
    assert.equal(limit.error.code, "TEMPLATE_UNSUPPORTED");
    assert.equal(spawnCalls, 0);
    assert.equal(agentCount(), 0);
    assert.equal(getAgentTemplate("agt_tpl_refactor").usageCount, 0);
  `);
});

test("agent templates reject unimplemented policies instead of silently dropping requested protections", async () => {
  await runTemplateScenario(`
    const unsupported = [
      { modelConfig: { model: "sonnet-4", temperature: 0.1 } },
      { modelConfig: { model: "sonnet-4", maxTokens: 8192 } },
      { contextConfig: { rotationStrategy: "checkpoint" } },
      { safetyConfig: { ruleSet: "strict-dcg" } },
      { safetyConfig: { budgetLimit: 10 } },
      { safetyConfig: { maxCostPerSession: 10 } },
      { toolPermissions: [] },
      { toolPermissions: ["view_file"] },
    ];
    for (let index = 0; index < unsupported.length; index++) {
      const id = "unsupported-" + index;
      const { error } = await readBody(await post("/templates/agents", {
        id, name: "Unsupported policy", modelConfig: { model: "sonnet-4" }, ...unsupported[index],
      }), 422);
      assert.equal(error.code, "TEMPLATE_UNSUPPORTED");
      assert.equal(getAgentTemplate(id), undefined);
    }
    // A legacy persisted profile must receive the same explicit rejection at execution time.
    kvSet("agent_templates", "legacy-profile", { id: "legacy-profile", name: "Legacy", category: "custom",
      agentType: "claude", modelConfig: { model: "sonnet-4" }, toolPermissions: [],
      isBuiltIn: false, usageCount: 0, createdAt: new Date().toISOString() }, { required: true });
    assert.equal((await readBody(await instantiate({}, "legacy-profile"), 422)).error.code, "TEMPLATE_UNSUPPORTED");
    assert.equal(getAgentTemplate("legacy-profile").usageCount, 0);
    assert.equal(spawnCalls, 0);
    assert.equal(agentCount(), 0);
  `);
});

test("a real driver spawn failure is reported and does not count as a template use", async () => {
  await runTemplateScenario(`
    failSpawn = true;
    const response = await instantiate();
    const { error } = await readBody(response, 500);
    assert.equal(error.code, "SPAWN_FAILED");
    assert.equal(response.headers.get("location"), null);
    assert.equal(spawnCalls, 1);
    assert.equal((await listAgents({ runtimeAvailable: true })).agents.length, 0);
    const saved = await listAgents({ runtimeAvailable: false });
    assert.equal(saved.agents.length, 1);
    assert.equal(saved.agents[0].state, "failed");
    assert.equal(sqlite.query("SELECT status FROM agents").get().status, "failed");
    assert.equal(getAgentTemplate("agt_tpl_refactor").usageCount, 0);
  `);
});

test("agent-template spawning retains existing workspace cost admission", async () => {
  await runTemplateScenario(`
    const { upsertCostCapPolicy, recordWorkspaceSpend } = await import(costCapUrl);
    upsertCostCapPolicy({ workspaceId: "template-limited", softCapUsd: 0.5, hardCapUsd: 1,
      safetyFloorEssentialAgents: 0, baselineHourlyUsd: 0, actions: { onSoftCap: "notify", onHardCap: "pause" } });
    await recordWorkspaceSpend({ workspaceId: "template-limited", amountUsd: 1 });
    const { error } = await readBody(await instantiate({ workspaceId: "template-limited" }), 429);
    assert.equal(error.code, "QUOTA_EXCEEDED");
    assert.equal(spawnCalls, 0);
    assert.equal(agentCount(), 0);
    assert.equal(getAgentTemplate("agt_tpl_refactor").usageCount, 0);
  `);
});

test("a usage-counter write failure preserves the successful agent receipt", async () => {
  await runTemplateScenario(`
    getAgentTemplate("agt_tpl_refactor");
    sqlite.exec("CREATE TRIGGER reject_template_usage BEFORE INSERT ON gateway_kv_store WHEN NEW.namespace = 'agent_template_usage' BEGIN SELECT RAISE(FAIL, 'Fixture usage journal unavailable'); END");
    const response = await instantiate();
    const { data } = await readBody(response, 201);
    assert.equal(data.templateUsageRecorded, false);
    assert.equal(data.state, "ready");
    assert.equal(response.headers.get("location"), "/agents/" + data.agentId);
    assert.equal((await getManagedAgent(data.agentId)).config.id, data.agentId);
    await readBody(await app.request(response.headers.get("location"), { headers }), 200);
    assert.equal(agentCount(), 1);
    assert.equal(spawnCalls, 1);
    assert.equal(getAgentTemplate("agt_tpl_refactor").usageCount, 0);
  `);
});
