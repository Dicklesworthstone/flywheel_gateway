import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

/** Use the real SDK checkpoint/CAS implementation and real durable SQLite. */
async function runContextScenario(scenario: string): Promise<void> {
  const agentUrl = new URL("../services/agent.ts", import.meta.url).href;
  const checkpointUrl = new URL("../services/checkpoint.ts", import.meta.url)
    .href;
  const dbUrl = new URL("../db/index.ts", import.meta.url).href;
  const child = Bun.spawn(
    [
      process.execPath,
      "--smol",
      "--eval",
      `
      import assert from "node:assert/strict";
      import { ClaudeSDKDriver, createDriverOptions, DriverRegistry, setDriverRegistry } from "@flywheel/agent-drivers";
      const lifecycle = await import(${JSON.stringify(agentUrl)});
      const { initializeAgentService, prepareAgentContext, compactAgentContext,
        captureAgentCheckpointState, getManagedAgent, getAgent, getAgentDriver,
        recoverAgent, resumeAgent, sendMessage, withAgentContextMutation,
        _clearAgentsForTest } = lifecycle;
      const { restoreCheckpoint } = await import(${JSON.stringify(checkpointUrl)});
      const { db, agents, checkpoints, sqlite } = await import(${JSON.stringify(dbUrl)});
      const driver = new ClaudeSDKDriver({
        ...createDriverOptions("sdk", { driverId: "context-owner" }), stallThresholdMs: 0,
      }, { simulation: true });
      const registry = new DriverRegistry();
      registry.register({ type: "sdk", description: "Real SDK context fixture", supportedProviders: ["claude"],
        defaultCapabilities: driver.getCapabilities(), factory: async () => driver });
      await registry.getDriver("sdk", { driverId: driver.driverId });
      registry.selectDriver = async () => { throw new Error("Context maintenance must retain the exact owner"); };
      setDriverRegistry(registry);
      const timestamp = new Date("2026-01-01T00:00:00Z");
      const history = Array.from({ length: 14 }, (_, index) => ({
        role: index % 2 ? "assistant" : "user",
        content: index % 2
          ? "Decision: preserve the database and retain pending work.\\n" + "Detailed earlier analysis. ".repeat(180) + "\\nNext: verify the migration."
          : "User requirement " + index + ": never discard my instructions.",
        timestamp,
      }));
      const config = { id: "source", provider: "claude", model: "test-model", workingDirectory: "/tmp",
        workspaceId: "context-workspace", systemPrompt: "Keep all system constraints.", maxTokens: 10000,
        providerOptions: { conversationHistory: history } };
      await driver.spawn(config);
      const initial = await driver.getCheckpoint("source", (await driver.createCheckpoint("source")).id);
      const billing = { promptTokens: 70000, completionTokens: 30000, totalTokens: 100000,
        cachedTokens: 600, cacheCreationTokens: 200, cacheCreation1hTokens: 100 };
      const tools = { openFiles: ["src/database.ts"], pendingPlan: { step: 2 } };
      await driver.applyCheckpoint("source", { ...initial, tokenUsage: billing, toolState: tools });
      let billableEvents = 0;
      driver.onUsage("source", () => { billableEvents++; });
      let promptExecutions = 0;
      driver.send = async () => { promptExecutions++; throw new Error("Maintenance must never execute a prompt"); };
      await db.insert(agents).values({ id: "source", status: "ready", repoUrl: "/tmp", task: "context test",
        model: "test-model", createdAt: timestamp, updatedAt: timestamp });
      await initializeAgentService();
      const capture = () => captureAgentCheckpointState("source", { requireDriverCheckpoint: true });
      const importSnapshot = async snapshot => driver.applyCheckpoint("source", {
        ...initial, ...snapshot,
      });
      const checkpointCount = () => sqlite.query("SELECT COUNT(*) AS count FROM checkpoints WHERE agent_id = ?").get("source").count;
      try {
        ${scenario}
        assert.equal(promptExecutions, 0);
        assert.equal(billableEvents, 0);
        console.log("context-ok");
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
  const watchdog = setTimeout(() => child.kill(), 7000);
  try {
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect({ code, stdout, stderr }).toEqual({
      code: 0,
      stdout: "context-ok\n",
      stderr: "",
    });
  } finally {
    clearTimeout(watchdog);
  }
}

test("warning preparation is read-only and returns metadata bound to the live SDK state", async () => {
  await runContextScenario(`
    const before = await capture();
    const count = checkpointCount();
    const prepared = await prepareAgentContext("source");
    assert.match(prepared.sourceFingerprint, /^[a-f0-9]{64}$/);
    assert.ok(prepared.preparationId);
    assert.ok(prepared.compacted);
    assert.ok(prepared.afterTokens < prepared.beforeTokens);
    assert.equal(prepared.method, "extractive");
    assert.equal(prepared.tokenEstimate, true);
    assert.equal(prepared.conversationHistory, undefined);
    assert.equal(prepared.summaries, undefined);
    assert.deepEqual(await capture(), before);
    assert.equal(checkpointCount(), count);
  `);
});

test("critical compaction reuses an unchanged prefix and preserves appended turns, tools, and billed usage", async () => {
  await runContextScenario(`
    const prepared = await prepareAgentContext("source");
    const original = await capture();
    const appended = [
      { role: "user", content: "New requirement after preparation: preserve all indexes.", timestamp },
      { role: "assistant", content: "New answer must remain verbatim.", timestamp },
    ];
    await importSnapshot({ ...original, conversationHistory: [...original.conversationHistory, ...appended],
      toolState: { ...original.toolState, newestTool: "inspect-indexes" },
      tokenUsage: { ...billing, promptTokens: 70020, totalTokens: 100020 } });
    const current = await capture();
    const result = await compactAgentContext("source", { preparationId: prepared.preparationId, respectPause: true });
    assert.equal(result.changed, true);
    assert.equal(result.preparedReused, true);
    assert.ok(result.afterTokens < result.beforeTokens);
    const after = await capture();
    assert.deepEqual(after.toolState, current.toolState);
    assert.deepEqual(after.tokenUsage, current.tokenUsage);
    assert.deepEqual(after.conversationHistory.slice(-5), current.conversationHistory.slice(-5));
    assert.deepEqual(after.conversationHistory.filter(message => message.role === "user"),
      current.conversationHistory.filter(message => message.role === "user"));
    const saved = await restoreCheckpoint(result.safetyCheckpointId, { verify: true });
    assert.deepEqual(saved.conversationHistory, JSON.parse(JSON.stringify(current.conversationHistory)));
    assert.deepEqual(saved.toolState, current.toolState);
    assert.deepEqual(saved.tokenUsage, current.tokenUsage);
  `);
});

test("stale preparations replan instead of restoring superseded instructions", async () => {
  await runContextScenario(`
    const prepared = await prepareAgentContext("source");
    const before = await capture();
    before.conversationHistory[0].content = "The operator replaced the original requirement.";
    await importSnapshot(before);
    const result = await compactAgentContext("source", { preparationId: prepared.preparationId, respectPause: true });
    assert.equal(result.changed, true);
    assert.equal(result.preparedReused, false);
    assert.equal((await capture()).conversationHistory[0].content, before.conversationHistory[0].content);
  `);
});

test("busy and paused agents are deferred while manual compaction preserves its explicit pause", async () => {
  await runContextScenario(`
    const originalGetState = driver.getState.bind(driver);
    driver.getState = async id => ({ ...await originalGetState(id), activityState: "tool_calling" });
    await assert.rejects(prepareAgentContext("source"), error => error.code === "AGENT_BUSY");
    await assert.rejects(compactAgentContext("source", { respectPause: true }), error => error.code === "AGENT_BUSY");
    driver.getState = originalGetState;
    await recoverAgent("source", "pause");
    await assert.rejects(prepareAgentContext("source"), error => error.code === "AGENT_PAUSED");
    await assert.rejects(compactAgentContext("source", { respectPause: true }), error => error.code === "AGENT_PAUSED");
    assert.equal(checkpointCount(), 0);
    assert.equal((await compactAgentContext("source")).changed, true);
    assert.equal((await getAgent("source")).state, "paused");
  `);
});

test("policy revocation after the durable checkpoint prevents live import", async () => {
  await runContextScenario(`
    const before = await capture();
    let imports = 0;
    const originalImport = driver.applyCheckpoint.bind(driver);
    driver.applyCheckpoint = async (...args) => { imports++; return originalImport(...args); };
    await assert.rejects(compactAgentContext("source", {
      respectPause: true, canProceed: () => checkpointCount() === 0,
    }), error => error.code === "CONTEXT_MAINTENANCE_CANCELLED" && !!error.contextMaintenanceResult.safetyCheckpointId);
    assert.equal(imports, 0);
    assert.deepEqual(await capture(), before);
    assert.equal((await getAgent("source")).state, "idle");
  `);
});

test("SDK compare-and-swap rejects a concurrent tool mutation and closes automatic admission", async () => {
  await runContextScenario(`
    const before = await capture();
    const originalImport = driver.applyCheckpoint.bind(driver);
    driver.applyCheckpoint = async (id, checkpoint, options) => {
      await originalImport(id, { ...initial, ...before, toolState: { concurrent: "must survive" } });
      return originalImport(id, checkpoint, options);
    };
    await assert.rejects(compactAgentContext("source", { respectPause: true }), error =>
      error.code === "CONTEXT_COMPACTION_FAILED" && error.contextMaintenanceResult.uncertain === true);
    assert.deepEqual((await capture()).toolState, { concurrent: "must survive" });
    assert.deepEqual((await capture()).conversationHistory, before.conversationHistory);
    assert.equal((await getAgent("source")).state, "paused");
    await assert.rejects(sendMessage("source", "user", "must remain blocked"), error => error.code === "AGENT_PAUSED");
  `);
});

test("manual rotation and automatic maintenance share prompt and recovery exclusion", async () => {
  await runContextScenario(`
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const rotation = withAgentContextMutation("source", async check => {
      await gate;
      check();
      return "complete";
    });
    await assert.rejects(compactAgentContext("source"), error => error.code === "CONTEXT_COMPACTION_BUSY");
    await assert.rejects(recoverAgent("source", "restart"), error => error.code === "CONTEXT_COMPACTION_BUSY");
    await assert.rejects(sendMessage("source", "user", "racing send"), error => error.code === "CONTEXT_COMPACTION_BUSY");
    release();
    assert.equal(await rotation, "complete");
    assert.equal((await getAgent("source")).state, "idle");
  `);
});
