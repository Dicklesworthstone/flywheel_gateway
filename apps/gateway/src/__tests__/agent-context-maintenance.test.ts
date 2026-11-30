import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

/** Use the real SDK checkpoint/CAS implementation and real durable SQLite. */
async function runContextScenario(scenario: string): Promise<void> {
  const agentUrl = new URL("../services/agent.ts", import.meta.url).href;
  const checkpointUrl = new URL("../services/checkpoint.ts", import.meta.url)
    .href;
  const dbUrl = new URL("../db/index.ts", import.meta.url).href;
  const handoffContextUrl = new URL(
    "../services/handoff-context.service.ts",
    import.meta.url,
  ).href;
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
        recoverAgent, resumeAgent, sendMessage, withAgentContextMutation, rotateAgentContext,
        spawnAgent, terminateAgent, getAgentContextRotationBlocker, releaseAgentContextRotationBlocker,
        withManagedHandoff, _clearAgentsForTest } = lifecycle;
      const { createMinimalContext } = await import(${JSON.stringify(handoffContextUrl)});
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
      const createHandoffTarget = async (overrides = {}) => {
        const targetConfig = { ...config, id: "receiver", model: "receiver-model",
          systemPrompt: "Keep receiving-agent instructions.",
          providerOptions: { conversationHistory: [
            { role: "user", content: "Existing receiver instruction", timestamp },
            { role: "assistant", content: "Existing receiver response", timestamp },
          ] }, ...overrides };
        await driver.spawn(targetConfig);
        const snapshot = await driver.captureCheckpointState("receiver");
        await driver.applyCheckpoint("receiver", { ...initial, ...snapshot,
          tokenUsage: { promptTokens: 20, completionTokens: 30, totalTokens: 50, cachedTokens: 5 },
          toolState: { receiverPlan: { step: 3 }, openFiles: ["src/receiver.ts"] } });
        await db.insert(agents).values({ id: "receiver", status: "ready", repoUrl: targetConfig.workingDirectory,
          task: "handoff receiver", model: targetConfig.model, createdAt: timestamp, updatedAt: timestamp });
        await initializeAgentService();
        driver.onUsage("receiver", () => { billableEvents++; });
        return captureAgentCheckpointState("receiver", { requireDriverCheckpoint: true });
      };
      const handoffParams = () => ({ handoffId: "handoff-verified", sourceAgentId: "source", targetAgentId: "receiver",
        projectId: "context-workspace", context: createMinimalContext("Finish the schema migration", "The API schema is complete; preserve all indexes.") });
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

test("automatic snapshots do not retain native checkpoints and oversized preparations are recomputed", async () => {
  await runContextScenario(`
    const nativeCount = (await driver.listCheckpoints("source")).length;
    for (let index = 0; index < 8; index++) await prepareAgentContext("source");
    assert.equal((await driver.listCheckpoints("source")).length, nativeCount);
    const snapshot = await capture();
    snapshot.conversationHistory[1].content = "Decision: retain all constraints.\\n" + "large older detail ".repeat(65000);
    await importSnapshot(snapshot);
    const prepared = await prepareAgentContext("source");
    const result = await compactAgentContext("source", { preparationId: prepared.preparationId, respectPause: true });
    assert.equal(result.changed, true);
    assert.equal(result.preparedReused, false);
    assert.equal((await driver.listCheckpoints("source")).length, nativeCount);
  `);
});

test("emergency rotation imports reduced real state before retiring source and preserves billing", async () => {
  await runContextScenario(`
    const before = await capture();
    const sourceUsage = (await getManagedAgent("source")).contextUsage.tokens;
    const prepared = await prepareAgentContext("source");
    const transitions = [];
    let journaled;
    const originalTerminate = driver.terminate.bind(driver);
    driver.terminate = async (id, graceful) => {
      if (id === "source") {
        assert.ok(journaled);
        assert.equal((await getAgent(journaled.replacementAgentId)).state, "paused");
        transitions.push("retired");
      }
      return originalTerminate(id, graceful);
    };
    const result = await rotateAgentContext("source", {
      preparationId: prepared.preparationId,
      onReplacementCreated: receipt => {
        journaled = receipt;
        assert.equal(receipt.changed, false);
        assert.ok(receipt.checkpointId);
        assert.equal(sqlite.query("SELECT status FROM agents WHERE id = ?").get(receipt.replacementAgentId).status, "paused");
        assert.equal(sqlite.query("SELECT status FROM agents WHERE id = 'source'").get().status, "paused");
        transitions.push("journaled");
      },
    });
    assert.deepEqual(transitions, ["journaled", "retired"]);
    assert.equal(result.changed, true);
    assert.equal(result.preparedReused, true);
    assert.ok(result.replacementAgentId);
    assert.equal(getAgentDriver(result.replacementAgentId), driver);
    const replacement = await getManagedAgent(result.replacementAgentId);
    assert.equal((await getAgent(result.replacementAgentId)).state, "idle");
    assert.ok(replacement.contextUsage.tokens < sourceUsage);
    assert.deepEqual(replacement.tokenUsage, billing);
    assert.equal(replacement.config.systemPrompt, config.systemPrompt);
    assert.equal(replacement.config.model, config.model);
    await assert.rejects(getManagedAgent("source"), error => error.code === "AGENT_NOT_FOUND");
    const imported = await captureAgentCheckpointState(result.replacementAgentId, { requireDriverCheckpoint: true });
    assert.deepEqual(imported.toolState, before.toolState);
    assert.deepEqual(imported.conversationHistory.filter(message => message.role === "user"),
      before.conversationHistory.filter(message => message.role === "user"));
    assert.deepEqual(imported.conversationHistory.slice(-5), before.conversationHistory.slice(-5));
    const safety = await restoreCheckpoint(result.checkpointId, { verify: true });
    assert.deepEqual(safety.conversationHistory, JSON.parse(JSON.stringify(before.conversationHistory)));
    assert.deepEqual(safety.tokenUsage, before.tokenUsage);
  `);
});

test("active pipeline and durable job bindings prevent automatic source replacement", async () => {
  await runContextScenario(`
    const task = await spawnAgent({
      agentId: "pipeline-source", workingDirectory: "/tmp", provider: "claude", model: "test-model",
      recoveryDriver: driver, contextRotationBlocker: "pipeline_task", conversationHistory: history, maxTokens: 10000,
    });
    assert.equal(getAgentContextRotationBlocker(task.agentId), "pipeline_task");
    await assert.rejects(rotateAgentContext(task.agentId), error => error.code === "CONTEXT_ROTATION_IN_USE");
    releaseAgentContextRotationBlocker(task.agentId);
    assert.equal(getAgentContextRotationBlocker(task.agentId), undefined);
    sqlite.query("INSERT INTO jobs (id,type,status,agent_id,created_at) VALUES (?,?,?,?,?)")
      .run("active-job", "session_export", "pending", "source", 1);
    for (const status of ["pending", "running", "paused"]) {
      sqlite.query("UPDATE jobs SET status = ? WHERE id = 'active-job'").run(status);
      await assert.rejects(rotateAgentContext("source"), error => error.code === "CONTEXT_ROTATION_IN_USE");
    }
    assert.equal(checkpointCount(), 0);
    assert.equal((await getAgent("source")).state, "idle");
    sqlite.query("UPDATE jobs SET status = 'completed' WHERE id = 'active-job'").run();
    assert.equal(getAgentContextRotationBlocker("source"), undefined);
  `);
});

test("protected short context is an honest no-op and active work is never interrupted", async () => {
  await runContextScenario(`
    const originalGetState = driver.getState.bind(driver);
    let interruptions = 0;
    driver.interrupt = async () => { interruptions++; };
    driver.getState = async id => ({ ...await originalGetState(id), activityState: "working" });
    await assert.rejects(rotateAgentContext("source"), error => error.code === "AGENT_BUSY");
    assert.equal(interruptions, 0);
    driver.getState = originalGetState;
    const before = await capture();
    await importSnapshot({ ...before, conversationHistory: before.conversationHistory.slice(-3) });
    const result = await rotateAgentContext("source");
    assert.equal(result.changed, false);
    assert.equal(result.compacted, false);
    assert.equal(result.replacementAgentId, undefined);
    assert.equal(checkpointCount(), 0);
    assert.equal((await getAgent("source")).state, "idle");
  `);
});

test("failed replacement import restores untouched source admission without replay", async () => {
  await runContextScenario(`
    const before = await capture();
    const originalImport = driver.applyCheckpoint.bind(driver);
    driver.applyCheckpoint = async (id, ...args) => {
      if (id !== "source") throw new Error("Replacement import is unavailable");
      return originalImport(id, ...args);
    };
    await assert.rejects(rotateAgentContext("source"), error => {
      assert.equal(error.contextMaintenanceResult.uncertain, false);
      assert.equal(error.contextMaintenanceResult.replacementAgentId, undefined);
      assert.ok(error.contextMaintenanceResult.checkpointId);
      return true;
    });
    assert.deepEqual(await capture(), before);
    assert.equal((await getAgent("source")).state, "idle");
  `);
});

test("failed durable replacement journaling preserves both sessions paused", async () => {
  await runContextScenario(`
    let candidate;
    await assert.rejects(rotateAgentContext("source", {
      onReplacementCreated: receipt => { candidate = receipt; throw new Error("Journal transaction failed"); },
    }), error => error.contextMaintenanceResult.uncertain === true &&
      error.contextMaintenanceResult.replacementRetained === true);
    assert.ok(candidate.replacementAgentId);
    assert.ok(candidate.checkpointId);
    assert.equal((await getAgent("source")).state, "paused");
    assert.equal((await getAgent(candidate.replacementAgentId)).state, "paused");
    await assert.rejects(sendMessage(candidate.replacementAgentId, "user", "must not activate"),
      error => error.code === "AGENT_PAUSED");
  `);
});

test("replacement loss during source verification never retires the surviving source", async () => {
  await runContextScenario(`
    let candidate;
    let removed = false;
    let sourceStops = 0;
    const originalTerminate = driver.terminate.bind(driver);
    driver.terminate = async (id, graceful) => {
      if (id === "source") sourceStops++;
      return originalTerminate(id, graceful);
    };
    const originalCapture = driver.captureCheckpointState.bind(driver);
    driver.captureCheckpointState = async id => {
      const snapshot = await originalCapture(id);
      if (id === "source" && candidate && !removed) {
        removed = true;
        await terminateAgent(candidate.replacementAgentId);
      }
      return snapshot;
    };
    await assert.rejects(rotateAgentContext("source", {
      onReplacementCreated: receipt => { candidate = receipt; },
    }), error => error.code === "CONTEXT_MAINTENANCE_CONFLICT" && error.contextMaintenanceResult.uncertain === false);
    assert.equal(sourceStops, 0);
    assert.equal((await getAgent("source")).state, "idle");
    await assert.rejects(getManagedAgent(candidate.replacementAgentId), error => error.code === "AGENT_NOT_FOUND");
  `);
});

test("failed source retirement reports every retained resource and keeps replacement closed", async () => {
  await runContextScenario(`
    const originalTerminate = driver.terminate.bind(driver);
    driver.terminate = async (id, graceful) => {
      if (id === "source") throw new Error("Source process has not stopped");
      return originalTerminate(id, graceful);
    };
    let receipt;
    await assert.rejects(rotateAgentContext("source"), error => {
      receipt = error.contextMaintenanceResult;
      return receipt.uncertain === true && receipt.replacementRetained === true;
    });
    assert.ok(receipt.checkpointId);
    assert.ok(receipt.replacementAgentId);
    assert.equal((await getAgent("source")).state, "paused");
    assert.equal((await getAgent(receipt.replacementAgentId)).state, "paused");
    assert.equal(getAgentDriver(receipt.replacementAgentId), driver);
  `);
});

test("policy revocation after source retirement leaves the known replacement paused", async () => {
  await runContextScenario(`
    let allowed = true;
    let journaled;
    const originalTerminate = driver.terminate.bind(driver);
    driver.terminate = async (id, graceful) => {
      const result = await originalTerminate(id, graceful);
      if (id === "source") allowed = false;
      return result;
    };
    await assert.rejects(rotateAgentContext("source", {
      canProceed: () => allowed, onReplacementCreated: receipt => { journaled = receipt; },
    }), error => error.code === "CONTEXT_MAINTENANCE_CANCELLED" &&
      error.contextMaintenanceResult.changed === true && error.contextMaintenanceResult.uncertain === true);
    assert.ok(journaled.checkpointId);
    assert.equal((await getAgent(journaled.replacementAgentId)).state, "paused");
    await assert.rejects(getManagedAgent("source"), error => error.code === "AGENT_NOT_FOUND");
  `);
});

test("handoff imports verified context without executing work or replacing receiver state", async () => {
  await runContextScenario(`
    const before = await createHandoffTarget();
    const sourceBefore = await capture();
    const targetConfig = (await getManagedAgent("receiver")).config;
    const params = handoffParams();
    params.context.userRequirements = ["Never delete production data"];
    params.context.todoItems = [{ task: "Verify the migration", priority: 0, status: "pending" }];
    params.context.environmentSnapshot.envVars = { API_KEY: "must-be-redacted", NODE_ENV: "test" };
    const receipt = await withManagedHandoff(params, async controls => {
      assert.equal((await getAgent("source")).state, "paused");
      assert.equal((await getAgent("receiver")).state, "paused");
      assert.equal(controls.deliveryReceipt.status, "not_applied");
      assert.ok(controls.safetyCheckpointId);
      const safety = await restoreCheckpoint(controls.safetyCheckpointId, { verify: true });
      assert.deepEqual(safety.conversationHistory, JSON.parse(JSON.stringify(before.conversationHistory)));
      for (const id of ["source", "receiver"]) {
        await assert.rejects(sendMessage(id, "user", "racing work"), error => error.code === "CONTEXT_COMPACTION_BUSY");
        await assert.rejects(compactAgentContext(id), error => error.code === "CONTEXT_COMPACTION_BUSY");
        await assert.rejects(resumeAgent(id), error => error.code === "CONTEXT_COMPACTION_BUSY");
      }
      const delivered = await controls.deliverContext();
      assert.equal(delivered.status, "verified");
      assert.equal(controls.deliveryReceipt.status, "verified");
      await assert.rejects(controls.deliverContext(), error => error.code === "HANDOFF_CONTEXT_ALREADY_ATTEMPTED");
      return delivered;
    });
    const after = await captureAgentCheckpointState("receiver", { requireDriverCheckpoint: true });
    assert.deepEqual(after.conversationHistory.slice(0, -1), before.conversationHistory);
    assert.deepEqual(after.toolState, before.toolState);
    assert.deepEqual(after.tokenUsage, before.tokenUsage);
    assert.deepEqual((await getManagedAgent("receiver")).config, targetConfig);
    const deliveredText = after.conversationHistory.at(-1).content;
    assert.ok(deliveredText.includes("The API schema is complete"));
    assert.ok(deliveredText.includes("Never delete production data"));
    assert.ok(deliveredText.includes("Verify the migration"));
    assert.ok(!deliveredText.includes("must-be-redacted"));
    assert.ok(deliveredText.includes("[REDACTED]"));
    assert.match(receipt.contextDigest, /^[a-f0-9]{64}$/);
    assert.ok(receipt.deliveredAt);
    assert.deepEqual(await capture(), sourceBefore);
    assert.equal((await getAgent("source")).state, "paused");
    assert.equal((await getAgent("receiver")).state, "idle");
  `);
});

test("handoff rejects unknown, mismatched, busy, and unsupported agents before transfer", async () => {
  await runContextScenario(`
    await createHandoffTarget({ workspaceId: "other-workspace" });
    let transfers = 0;
    const transfer = async () => { transfers++; };
    await assert.rejects(withManagedHandoff({ ...handoffParams(), targetAgentId: "missing" }, transfer),
      error => error.code === "AGENT_NOT_FOUND" && error.deliveryReceipt.status === "not_applied");
    await assert.rejects(withManagedHandoff(handoffParams(), transfer),
      error => error.code === "HANDOFF_WORKSPACE_MISMATCH");
    assert.equal(transfers, 0);
    assert.equal(sqlite.query("SELECT COUNT(*) AS count FROM checkpoints").get().count, 0);
    assert.equal((await getAgent("source")).state, "idle");
    assert.equal((await getAgent("receiver")).state, "idle");
  `);
  await runContextScenario(`
    await createHandoffTarget();
    let transfers = 0;
    const transfer = async () => { transfers++; };
    const originalGetState = driver.getState.bind(driver);
    driver.getState = async id => ({ ...await originalGetState(id), activityState: "waiting_input" });
    await assert.rejects(withManagedHandoff(handoffParams(), transfer), error => error.code === "AGENT_BUSY");
    driver.getState = originalGetState;
    driver.applyCheckpoint = undefined;
    await assert.rejects(withManagedHandoff(handoffParams(), transfer), error => error.code === "HANDOFF_CONTEXT_UNSUPPORTED");
    assert.equal(transfers, 0);
    assert.equal(sqlite.query("SELECT COUNT(*) AS count FROM checkpoints").get().count, 0);
  `);
});

test("handoff respects bound tasks and rejects an oversized context before transfer", async () => {
  await runContextScenario(`
    await createHandoffTarget();
    const now = Date.now();
    sqlite.query("INSERT INTO jobs (id, type, status, created_at, agent_id) VALUES (?, ?, ?, ?, ?)")
      .run("bound-job", "session:export", "running", now, "receiver");
    let transfers = 0;
    const transfer = async () => { transfers++; };
    await assert.rejects(withManagedHandoff(handoffParams(), transfer),
      error => error.code === "CONTEXT_ROTATION_IN_USE");
    sqlite.query("UPDATE jobs SET status = 'completed' WHERE id = ?").run("bound-job");
    const params = handoffParams();
    params.context.conversationSummary = "Protected original instructions ".repeat(3000);
    await assert.rejects(withManagedHandoff(params, transfer), error => error.code === "HANDOFF_CONTEXT_TOO_LARGE");
    assert.equal(transfers, 0);
  `);
});

test("failed handoff transfer restores prior pauses and preserves both histories", async () => {
  await runContextScenario(`
    const before = await createHandoffTarget();
    await recoverAgent("receiver", "pause");
    const sourceBefore = await capture();
    await assert.rejects(withManagedHandoff(handoffParams(), async () => {
      throw new Error("Resources failed before context import");
    }), error => error.deliveryReceipt.status === "not_applied" &&
      error.deliveryReceipt.sourcePaused === false && error.deliveryReceipt.targetPaused === true);
    assert.equal((await getAgent("source")).state, "idle");
    assert.equal((await getAgent("receiver")).state, "paused");
    assert.deepEqual(await capture(), sourceBefore);
    assert.deepEqual(await captureAgentCheckpointState("receiver", { requireDriverCheckpoint: true }), before);
    await assert.rejects(withManagedHandoff(handoffParams(), async controls => {
      controls.retainPauses();
      throw new Error("Resource rollback uncertain");
    }), error => error.deliveryReceipt.status === "not_applied" && error.deliveryReceipt.sourcePaused);
    assert.equal((await getAgent("source")).state, "paused");
  `);
});

test("handoff detects a source change before importing receiving context", async () => {
  await runContextScenario(`
    const before = await createHandoffTarget();
    await assert.rejects(withManagedHandoff(handoffParams(), async controls => {
      await importSnapshot({ ...await capture(), toolState: { changedWhileTransferring: true } });
      return controls.deliverContext();
    }), error => error.code === "HANDOFF_CONTEXT_CONFLICT" && error.deliveryReceipt.status === "not_applied");
    assert.deepEqual(await captureAgentCheckpointState("receiver", { requireDriverCheckpoint: true }), before);
    assert.deepEqual((await capture()).toolState, { changedWhileTransferring: true });
    assert.equal((await getAgent("source")).state, "idle");
    assert.equal((await getAgent("receiver")).state, "idle");
  `);
});

test("partial import failure retains both pauses and the verified receiver safety checkpoint", async () => {
  await runContextScenario(`
    const before = await createHandoffTarget();
    const originalImport = driver.applyCheckpoint.bind(driver);
    driver.applyCheckpoint = async (...args) => {
      await originalImport(...args);
      throw new Error("Driver disconnected after mutating live state");
    };
    let receipt;
    await assert.rejects(withManagedHandoff(handoffParams(), controls => controls.deliverContext()), error => {
      receipt = error.deliveryReceipt;
      return receipt.status === "uncertain";
    });
    assert.equal((await getAgent("source")).state, "paused");
    assert.equal((await getAgent("receiver")).state, "paused");
    const saved = await restoreCheckpoint(receipt.safetyCheckpointId, { verify: true });
    assert.deepEqual(saved.conversationHistory, JSON.parse(JSON.stringify(before.conversationHistory)));
    assert.deepEqual(saved.tokenUsage, before.tokenUsage);
    const after = await captureAgentCheckpointState("receiver", { requireDriverCheckpoint: true });
    assert.equal(after.conversationHistory.length, before.conversationHistory.length + 1);
    await assert.rejects(sendMessage("receiver", "user", "never replay"), error => error.code === "AGENT_PAUSED");
  `);
});

test("verified context followed by a journal failure leaves both sessions paused", async () => {
  await runContextScenario(`
    const before = await createHandoffTarget();
    await assert.rejects(withManagedHandoff(handoffParams(), async controls => {
      await controls.deliverContext();
      throw new Error("Completion journal unavailable");
    }), error => error.deliveryReceipt.status === "verified" && !!error.deliveryReceipt.deliveredAt);
    assert.equal((await getAgent("source")).state, "paused");
    assert.equal((await getAgent("receiver")).state, "paused");
    const after = await captureAgentCheckpointState("receiver", { requireDriverCheckpoint: true });
    assert.equal(after.conversationHistory.length, before.conversationHistory.length + 1);
  `);
});

test("handoff cancellation before import restores admission after compensation", async () => {
  await runContextScenario(`
    const before = await createHandoffTarget();
    let allowed = true;
    let compensated = false;
    await assert.rejects(withManagedHandoff({ ...handoffParams(), canProceed: () => allowed }, async controls => {
      allowed = false;
      try {
        await controls.deliverContext();
      } catch (error) {
        assert.equal(controls.deliveryReceipt.status, "not_applied");
        compensated = true;
        throw error;
      }
    }), error => error.code === "HANDOFF_DELIVERY_CANCELLED" && error.deliveryReceipt.status === "not_applied");
    assert.equal(compensated, true);
    assert.equal((await getAgent("source")).state, "idle");
    assert.equal((await getAgent("receiver")).state, "idle");
    assert.deepEqual(await captureAgentCheckpointState("receiver", { requireDriverCheckpoint: true }), before);
  `);
});

test("handoff cancellation after import exposes uncertainty inside the resource callback", async () => {
  await runContextScenario(`
    await createHandoffTarget();
    let allowed = true;
    let insideStatus;
    const originalImport = driver.applyCheckpoint.bind(driver);
    driver.applyCheckpoint = async (...args) => {
      const imported = await originalImport(...args);
      allowed = false;
      return imported;
    };
    await assert.rejects(withManagedHandoff({ ...handoffParams(), canProceed: () => allowed }, async controls => {
      try {
        return await controls.deliverContext();
      } catch (error) {
        insideStatus = controls.deliveryReceipt.status;
        throw error;
      }
    }), error => error.code === "HANDOFF_DELIVERY_CANCELLED" && error.deliveryReceipt.status === "uncertain");
    assert.equal(insideStatus, "uncertain");
    assert.equal((await getAgent("source")).state, "paused");
    assert.equal((await getAgent("receiver")).state, "paused");
  `);
});
