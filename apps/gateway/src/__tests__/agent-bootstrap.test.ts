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
        const { initializeAgentService, getAgent, getManagedAgent, _clearAgentsForTest } =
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
    await initializeAgentService();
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
