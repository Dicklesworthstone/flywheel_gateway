import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Use the real SDK checkpoint/CAS implementation and real durable SQLite. */
async function runContextScenario(
  scenario: string,
  options: {
    databasePath?: string;
    afterExit?: string;
    accountBound?: boolean;
  } = {},
): Promise<void> {
  const agentUrl = new URL("../services/agent.ts", import.meta.url).href;
  const checkpointUrl = new URL("../services/checkpoint.ts", import.meta.url)
    .href;
  const dbUrl = new URL("../db/index.ts", import.meta.url).href;
  const contextRouteUrl = new URL("../routes/context.ts", import.meta.url).href;
  const handoffContextUrl = new URL(
    "../services/handoff-context.service.ts",
    import.meta.url,
  ).href;
  const handoffRouteUrl = new URL("../routes/handoffs.ts", import.meta.url)
    .href;
  const handoffServiceUrl = new URL(
    "../services/handoff.service.ts",
    import.meta.url,
  ).href;
  const reservationServiceUrl = new URL(
    "../services/reservation.service.ts",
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
        withManagedHandoff, getAgentHandoffCapabilities, _clearAgentsForTest } = lifecycle;
      const { createMinimalContext } = await import(${JSON.stringify(handoffContextUrl)});
      const { createCheckpoint, getCheckpoint, restoreCheckpoint } = await import(${JSON.stringify(checkpointUrl)});
      const contextRouteUrl = ${JSON.stringify(contextRouteUrl)};
      const handoffRouteUrl = ${JSON.stringify(handoffRouteUrl)};
      const { db, agents, accountProfiles, checkpoints, sqlite } = await import(${JSON.stringify(dbUrl)});
      const accountBound = ${Boolean(options.accountBound)};
      const accountResolutions = [];
      if (accountBound) await db.insert(accountProfiles).values({
        id: "isolated-context-account", workspaceId: "context-workspace", provider: "claude",
        name: "Rotation account", authMode: "device_code", credentialSource: "isolated",
        status: "verified", authFilesPresent: true, lastVerifiedAt: new Date(),
        createdAt: new Date(), updatedAt: new Date(),
      });
      const driver = new ClaudeSDKDriver({
        ...createDriverOptions("sdk", { driverId: "context-owner" }), stallThresholdMs: 0,
      }, { simulation: !accountBound, resolveAccountEnvironment: async binding => {
        accountResolutions.push(binding);
        return { set: { HOME: "/tmp/rotation-account", XDG_CONFIG_HOME: "/tmp/rotation-account/config",
          CLAUDE_CONFIG_DIR: "/tmp/rotation-account/claude" }, unset: [] };
      } });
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
        temperature: 0.2, ...(accountBound && { accountId: "isolated-context-account" }),
        providerOptions: { conversationHistory: history, toolPolicy: { mode: "review" } } };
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
      // The runtime can capture its own token-threshold backup while maintenance is idle.
      const maintenanceCheckpointCount = () => {
        const row = sqlite.query(
          "SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE " +
          "json_extract(CAST(state AS TEXT), '$.tags') = json_array('auto', 'token_threshold')) AS automatic " +
          "FROM checkpoints WHERE agent_id = ?"
        ).get("source");
        assert.ok(row.automatic <= 1, "The source must not acquire duplicate threshold backups");
        return row.total - row.automatic;
      };
      const assertOnlyAutomaticSourceCheckpoint = async () => {
        // Initialization samples the source's 100,000 billed tokens. That may
        // create its normal threshold backup, independently of handoff admission.
        const rows = sqlite.query("SELECT id FROM checkpoints").all();
        assert.ok(rows.length <= 1);
        for (const row of rows) {
          const saved = await getCheckpoint(row.id);
          assert.equal(saved.agentId, "source");
          assert.deepEqual(saved.tags, ["auto", "token_threshold"]);
          assert.deepEqual(saved.tokenUsage, billing);
        }
      };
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
      const createHttpHandoffFixture = async () => {
        const { handoffs } = await import(handoffRouteUrl);
        const { cancelHandoff, getHandoff } = await import(${JSON.stringify(handoffServiceUrl)});
        const { createReservation, getReservation } = await import(${JSON.stringify(reservationServiceUrl)});
        const reserved = await createReservation({ projectId: "context-workspace", agentId: "source",
          patterns: ["src/database.ts"], mode: "exclusive", ttl: 300, reason: "Continue the migration" });
        assert.equal(reserved.granted, true);
        const reservation = structuredClone(reserved.reservation);
        const checkpoint = await createCheckpoint("source", await capture(), { description: "Source handoff state" });
        const create = async (overrides = {}) => {
          const response = await handoffs.request("/", {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ sourceAgentId: "source", targetAgentId: "receiver", projectId: "context-workspace",
              reason: "session_limit", context: { taskDescription: "Finish the schema migration",
                userRequirements: ["Never delete production data"], keyPoints: ["Preserve all indexes"],
                todoItems: [{ task: "Verify the migration", priority: 0, status: "pending" }] }, ...overrides }),
          });
          const body = await response.json();
          assert.equal(response.status, 201, JSON.stringify(body));
          return body.data.handoffId;
        };
        // Fail the actual ownership write if its intent is absent in SQLite.
        // A later snapshot or an in-memory progress callback cannot satisfy it.
        const requireDurableOwnershipIntent = () => {
          for (const table of ["file_reservations", "checkpoints"]) {
            sqlite.exec("CREATE TEMP TRIGGER require_intent_" + table +
              " BEFORE UPDATE OF agent_id ON " + table + " WHEN OLD.agent_id != NEW.agent_id AND NOT EXISTS (" +
              "SELECT 1 FROM handoff_records AS h, json_each(h.record_json, '$.transferReceipts') AS j " +
              "WHERE json_extract(j.value, '$.resourceId') = NEW.id AND (" +
              "(h.source_agent_id = OLD.agent_id AND h.target_agent_id = NEW.agent_id AND json_extract(j.value, '$.status') = 'transferring') OR " +
              "(h.source_agent_id = NEW.agent_id AND h.target_agent_id = OLD.agent_id AND json_extract(j.value, '$.status') = 'rolling_back'))) " +
              "BEGIN SELECT RAISE(ABORT, 'Missing durable resource transfer intent'); END");
          }
        };
        const accept = (handoffId, receivingAgentId = "receiver") => handoffs.request("/" + handoffId + "/accept", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ receivingAgentId }),
        });
        const inspect = async handoffId => {
          const response = await handoffs.request("/" + handoffId);
          assert.equal(response.status, 200);
          return (await response.json()).data;
        };
        return { handoffs, create, accept, inspect, requireDurableOwnershipIntent, cancelHandoff, getHandoff, getReservation, reservation, checkpoint };
      };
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
        DB_FILE_NAME: options.databasePath ?? ":memory:",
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
  if (options.afterExit) {
    const restarted = Bun.spawn(
      [
        process.execPath,
        "--smol",
        "--eval",
        `
        import assert from "node:assert/strict";
        const { handoffs } = await import(${JSON.stringify(handoffRouteUrl)});
        const { sqlite } = await import(${JSON.stringify(dbUrl)});
        ${options.afterExit}
        console.log("restart-ok");
        process.exit(0);
        `,
      ],
      {
        cwd: fileURLToPath(new URL("../../../../", import.meta.url)),
        env: {
          ...process.env,
          NODE_ENV: "test",
          LOG_LEVEL: "silent",
          DB_FILE_NAME: options.databasePath ?? ":memory:",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const restartWatchdog = setTimeout(() => restarted.kill(), 7000);
    try {
      const [code, stdout, stderr] = await Promise.all([
        restarted.exited,
        new Response(restarted.stdout).text(),
        new Response(restarted.stderr).text(),
      ]);
      expect({ code, stdout, stderr }).toEqual({
        code: 0,
        stdout: "restart-ok\n",
        stderr: "",
      });
    } finally {
      clearTimeout(restartWatchdog);
    }
  }
}

test("warning preparation is read-only and returns metadata bound to the live SDK state", async () => {
  await runContextScenario(`
    const before = await capture();
    const count = maintenanceCheckpointCount();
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
    assert.equal(maintenanceCheckpointCount(), count);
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
    assert.equal(maintenanceCheckpointCount(), 0);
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
      respectPause: true, canProceed: () => maintenanceCheckpointCount() === 0,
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

test("manual rotation keeps the isolated account, owning backend, runtime policy, and billed history through paused cutover", async () => {
  await runContextScenario(
    `
    const { context } = await import(contextRouteUrl);
    const before = await capture();
    const sourceTimeout = (await getAgent("source")).config.timeout;
    let replacementId;
    const originalSpawn = driver.spawn.bind(driver);
    driver.spawn = async replacementConfig => {
      replacementId = replacementConfig.id;
      assert.equal(replacementConfig.accountId, config.accountId);
      assert.equal(replacementConfig.temperature, config.temperature);
      assert.deepEqual(replacementConfig.providerOptions.toolPolicy, config.providerOptions.toolPolicy);
      return originalSpawn(replacementConfig);
    };
    driver.interrupt = async () => { throw new Error("Idle context rotation must not interrupt"); };
    const originalTerminate = driver.terminate.bind(driver);
    driver.terminate = async (id, graceful) => {
      if (id === "source") {
        assert.ok(replacementId);
        assert.equal(sqlite.query("SELECT status FROM agents WHERE id = ?").get(replacementId).status, "paused");
        assert.equal(sqlite.query("SELECT status FROM agents WHERE id = 'source'").get().status, "paused");
        await assert.rejects(sendMessage(replacementId, { content: "not before cutover" }),
          error => ["AGENT_RECOVERY_BUSY", "AGENT_PAUSED"].includes(error.code));
      }
      return originalTerminate(id, graceful);
    };
    const response = await context.request("/source/context/rotate", { method: "POST", body: "{}" });
    const body = await response.json();
    assert.equal(response.status, 201, JSON.stringify(body));
    assert.equal(body.data.newSessionId, replacementId);
    assert.equal(body.data.phase, "replacement_activated");
    assert.equal(body.data.paused, false);
    const replacement = await getManagedAgent(replacementId);
    assert.equal(getAgentDriver(replacementId), driver);
    assert.equal(replacement.config.accountId, "isolated-context-account");
    assert.equal((await getAgent(replacementId)).config.timeout, sourceTimeout);
    assert.deepEqual(replacement.tokenUsage, billing);
    const imported = await captureAgentCheckpointState(replacementId, { requireDriverCheckpoint: true });
    assert.deepEqual(imported.conversationHistory, before.conversationHistory);
    assert.deepEqual(imported.toolState, tools);
    assert.deepEqual(accountResolutions, Array.from({ length: 2 }, () => ({
      accountId: "isolated-context-account", workspaceId: "context-workspace", provider: "claude",
    })));
    await assert.rejects(getManagedAgent("source"), error => error.code === "AGENT_NOT_FOUND");
  `,
    { accountBound: true },
  );
});

test("manual fresh start clears context while preserving billing and an explicit source pause", async () => {
  await runContextScenario(`
    const { context } = await import(contextRouteUrl);
    await recoverAgent("source", "pause");
    driver.interrupt = async () => { throw new Error("Paused context rotation must not interrupt"); };
    const response = await context.request("/source/context/rotation/execute", {
      method: "POST", body: JSON.stringify({ strategy: "fresh_start" }),
    });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.data.success, true);
    assert.equal(body.data.paused, true);
    assert.equal(body.data.phase, "source_retired");
    const replacementId = body.data.newAgentId;
    const replacement = await getManagedAgent(replacementId);
    assert.equal(getAgentDriver(replacementId), driver);
    assert.deepEqual(replacement.tokenUsage, billing);
    const imported = await captureAgentCheckpointState(replacementId, { requireDriverCheckpoint: true });
    assert.deepEqual(imported.conversationHistory, []);
    assert.deepEqual(imported.toolState, {});
    const safety = await restoreCheckpoint(body.data.checkpointId, { verify: true });
    assert.equal(safety.conversationHistory.length, history.length);
    assert.deepEqual(safety.toolState, tools);
    assert.equal(sqlite.query("SELECT status FROM agents WHERE id = ?").get(replacementId).status, "paused");
    await assert.rejects(sendMessage(replacementId, { content: "still paused" }), error => error.code === "AGENT_PAUSED");
    await resumeAgent(replacementId);
    assert.equal((await getAgent(replacementId)).state, "idle");
  `);
});

test("failed manual cutover reports retained resource IDs and keeps both live sessions closed", async () => {
  await runContextScenario(`
    const { context } = await import(contextRouteUrl);
    driver.terminate = async () => { throw new Error("Source retirement unavailable"); };
    const response = await context.request("/source/context/rotate", { method: "POST", body: "{}" });
    const body = await response.json();
    assert.equal(response.status, 409, JSON.stringify(body));
    assert.equal(body.error.code, "ROTATION_FAILED");
    const receipt = body.error.details;
    assert.equal(receipt.phase, "replacement_verified");
    assert.ok(receipt.checkpointId);
    assert.ok(receipt.newAgentId);
    assert.deepEqual((await getManagedAgent(receipt.newAgentId)).tokenUsage, billing);
    assert.equal(sqlite.query("SELECT status FROM agents WHERE id = ?").get(receipt.newAgentId).status, "paused");
    await assert.rejects(sendMessage(receipt.newAgentId, { content: "not after failed cutover" }), error => error.code === "AGENT_PAUSED");
    await assert.rejects(sendMessage("source", { content: "not after failed cutover" }));
    assert.deepEqual((await capture()).conversationHistory, history);
  `);
});

test("manual fresh start remains available without checkpoint import when the backend has no accumulated usage", async () => {
  await runContextScenario(`
    const { context } = await import(contextRouteUrl);
    const zeroUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    await importSnapshot({ ...(await capture()), tokenUsage: zeroUsage });
    driver.captureCheckpointState = undefined;
    driver.createCheckpoint = undefined;
    driver.getCheckpoint = undefined;
    driver.applyCheckpoint = undefined;
    const response = await context.request("/source/context/rotate", {
      method: "POST", body: JSON.stringify({ strategy: "fresh_start" }),
    });
    const body = await response.json();
    assert.equal(response.status, 201, JSON.stringify(body));
    assert.equal(getAgentDriver(body.data.newSessionId), driver);
    assert.deepEqual((await getManagedAgent(body.data.newSessionId)).tokenUsage, zeroUsage);
    assert.equal((await getAgent(body.data.newSessionId)).state, "idle");
  `);
});

test("manual rotation rejects unsupported usage preservation and busy agents before pausing or interruption", async () => {
  await runContextScenario(`
    const { context } = await import(contextRouteUrl);
    let interruptions = 0;
    driver.interrupt = async () => { interruptions++; };
    const getState = driver.getState.bind(driver);
    driver.getState = async id => ({ ...(await getState(id)), activityState: "working" });
    const busy = await context.request("/source/context/rotate", { method: "POST", body: "{}" });
    assert.equal(busy.status, 409);
    assert.equal(sqlite.query("SELECT status FROM agents WHERE id = 'source'").get().status, "ready");
    driver.getState = getState;
    driver.applyCheckpoint = undefined;
    const unsupported = await context.request("/source/context/rotate", {
      method: "POST", body: JSON.stringify({ strategy: "fresh_start" }),
    });
    const body = await unsupported.json();
    assert.equal(unsupported.status, 409, JSON.stringify(body));
    assert.match(body.error.message, /preserve accumulated usage/);
    assert.equal(body.error.details.newAgentId, undefined);
    assert.equal(sqlite.query("SELECT status FROM agents WHERE id = 'source'").get().status, "ready");
    assert.equal(interruptions, 0);
    assert.deepEqual((await capture()).tokenUsage, billing);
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
    assert.equal(maintenanceCheckpointCount(), 0);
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
    assert.equal(maintenanceCheckpointCount(), 0);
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
    await assertOnlyAutomaticSourceCheckpoint();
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
    await assertOnlyAutomaticSourceCheckpoint();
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

test("handoff HTTP acceptance verifies real context, transfers resources, and survives a process restart", async () => {
  const directory = mkdtempSync(join(tmpdir(), "flywheel-handoff-context-"));
  await runContextScenario(
    `
    const before = await createHandoffTarget();
    const sourceBefore = await capture();
    const targetConfig = (await getManagedAgent("receiver")).config;
    assert.deepEqual(await getAgentHandoffCapabilities("receiver"), {
      capture: true, receive: true, ready: true, reason: null,
    });
    const fixture = await createHttpHandoffFixture();
    const handoffId = await fixture.create();
    const response = await fixture.accept(handoffId);
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.data.accepted, true);
    assert.equal(body.data.phase, "complete");
    const receipt = body.data.deliveryReceipt;
    assert.equal(receipt.status, "verified");
    assert.equal(receipt.handoffId, handoffId);
    assert.equal(receipt.sourceAgentId, "source");
    assert.equal(receipt.targetAgentId, "receiver");
    assert.equal(receipt.sourcePaused, true);
    assert.equal(receipt.targetPaused, false);
    assert.match(receipt.contextDigest, /^[a-f0-9]{64}$/);
    assert.ok(Number.isFinite(Date.parse(receipt.deliveredAt)));
    const safety = await restoreCheckpoint(receipt.safetyCheckpointId, { verify: true });
    assert.deepEqual(safety.conversationHistory, JSON.parse(JSON.stringify(before.conversationHistory)));
    assert.deepEqual(safety.toolState, before.toolState);
    assert.deepEqual(safety.tokenUsage, before.tokenUsage);
    const after = await captureAgentCheckpointState("receiver", { requireDriverCheckpoint: true });
    assert.deepEqual(after.conversationHistory.slice(0, -1), before.conversationHistory);
    assert.ok(after.conversationHistory.at(-1).content.includes("Finish the schema migration"));
    assert.ok(after.conversationHistory.at(-1).content.includes("Never delete production data"));
    assert.ok(after.conversationHistory.at(-1).content.includes("Verify the migration"));
    assert.deepEqual(after.toolState, before.toolState);
    assert.deepEqual(after.tokenUsage, before.tokenUsage);
    assert.deepEqual((await getManagedAgent("receiver")).config, targetConfig);
    assert.deepEqual(await capture(), sourceBefore);
    assert.equal((await getAgent("source")).state, "paused");
    assert.equal((await getAgent("receiver")).state, "idle");
    assert.equal((await fixture.getReservation(fixture.reservation.id)).agentId, "receiver");
    assert.equal((await getCheckpoint(fixture.checkpoint.id)).agentId, "receiver");
    const current = await fixture.inspect(handoffId);
    assert.equal(current.phase, "complete");
    assert.deepEqual(current.deliveryReceipt, receipt);
  `,
    {
      databasePath: join(directory, "handoffs.db"),
      afterExit: `
        const rows = sqlite.query("SELECT id FROM handoff_records").all();
        assert.equal(rows.length, 1);
        const response = await handoffs.request("/" + rows[0].id);
        const body = await response.json();
        assert.equal(response.status, 200, JSON.stringify(body));
        assert.equal(body.data.phase, "complete");
        assert.equal(body.data.deliveryReceipt.status, "verified");
        assert.equal(body.data.deliveryReceipt.sourceAgentId, "source");
        assert.equal(body.data.deliveryReceipt.targetAgentId, "receiver");
        assert.equal(body.data.deliveryReceipt.sourcePaused, true);
        assert.equal(body.data.deliveryReceipt.targetPaused, false);
        assert.ok(body.data.deliveryReceipt.safetyCheckpointId);
        assert.ok(Number.isFinite(Date.parse(body.data.deliveryReceipt.deliveredAt)));
        assert.match(body.data.deliveryReceipt.contextDigest, /^[a-f0-9]{64}$/);
        assert.ok(body.data.auditTrailCount >= 4);
        const retry = await handoffs.request("/" + rows[0].id + "/accept", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ receivingAgentId: "receiver" }),
        });
        assert.equal(retry.status, 200);
        assert.deepEqual((await retry.json()).data.deliveryReceipt, body.data.deliveryReceipt);
        const afterRetry = await (await handoffs.request("/" + rows[0].id)).json();
        assert.equal(afterRetry.data.auditTrailCount, body.data.auditTrailCount);
        assert.equal(sqlite.query("SELECT agent_id FROM file_reservations").get().agent_id, "receiver");
        const persisted = JSON.parse(sqlite.query("SELECT record_json FROM handoff_records WHERE id = ?").get(rows[0].id).record_json);
        const expectedCheckpointIds = [...persisted.request.resourceManifest.checkpoints.map(item => item.checkpointId),
          body.data.deliveryReceipt.safetyCheckpointId].sort();
        assert.deepEqual(sqlite.query("SELECT id FROM checkpoints WHERE agent_id = 'receiver'").all().map(row => row.id).sort(), expectedCheckpointIds);
      `,
    },
  );
});

test("handoff HTTP rejection offers a broadcast replacement that delivers verified context only after a different receiver accepts", async () => {
  await runContextScenario(`
    const originalReceiver = await createHandoffTarget();
    const alternateConfig = { ...config, id: "alternate", systemPrompt: "Keep alternate receiving instructions.",
      providerOptions: { conversationHistory: [{ role: "user", content: "Alternate receiver instruction", timestamp }] } };
    await driver.spawn(alternateConfig);
    await db.insert(agents).values({ id: "alternate", status: "ready", repoUrl: "/tmp", task: "Alternate receiver",
      model: "test-model", createdAt: timestamp, updatedAt: timestamp });
    await initializeAgentService();
    driver.onUsage("alternate", () => { billableEvents++; });
    const before = await captureAgentCheckpointState("alternate", { requireDriverCheckpoint: true });
    const fixture = await createHttpHandoffFixture();
    const originalId = await fixture.create({ preferences: { fallbackBehavior: "broadcast" } });
    const rejected = await fixture.handoffs.request("/" + originalId + "/reject", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ receivingAgentId: "receiver", reason: "At capacity" }),
    });
    const rejection = await rejected.json();
    assert.equal(rejected.status, 200, JSON.stringify(rejection));
    assert.equal(rejection.data.fallback.status, "offered");
    const replacementId = rejection.data.fallback.handoffId;
    const pending = await fixture.inspect(replacementId);
    assert.equal(pending.phase, "pending");
    assert.equal(pending.targetAgentId, null);
    assert.equal(pending.fallbackOf, originalId);
    assert.equal((await fixture.getReservation(fixture.reservation.id)).agentId, "source");
    assert.equal((await getCheckpoint(fixture.checkpoint.id)).agentId, "source");
    assert.deepEqual(await captureAgentCheckpointState("alternate", { requireDriverCheckpoint: true }), before);
    assert.equal((await getAgent("source")).state, "idle");
    const invalid = await fixture.accept(replacementId, "unmanaged-agent");
    assert.equal(invalid.status, 409);
    const stillPending = await fixture.inspect(replacementId);
    assert.equal(stillPending.phase, "pending");
    assert.equal(stillPending.auditTrailCount, pending.auditTrailCount);
    assert.equal(fixture.getHandoff(replacementId).acknowledgment, undefined);
    assert.equal(fixture.getHandoff(replacementId).deliveryReceipt, undefined);
    assert.equal((await fixture.getReservation(fixture.reservation.id)).agentId, "source");
    const accepted = await fixture.accept(replacementId, "alternate");
    const body = await accepted.json();
    assert.equal(accepted.status, 200, JSON.stringify(body));
    assert.equal(body.data.phase, "complete");
    assert.equal(body.data.deliveryReceipt.status, "verified");
    assert.equal(body.data.deliveryReceipt.handoffId, replacementId);
    assert.equal(body.data.deliveryReceipt.targetAgentId, "alternate");
    const after = await captureAgentCheckpointState("alternate", { requireDriverCheckpoint: true });
    assert.deepEqual(after.conversationHistory.slice(0, -1), before.conversationHistory);
    assert.ok(after.conversationHistory.at(-1).content.includes("Finish the schema migration"));
    assert.ok(after.conversationHistory.at(-1).content.includes("Never delete production data"));
    assert.equal((await fixture.getReservation(fixture.reservation.id)).agentId, "alternate");
    assert.equal((await getCheckpoint(fixture.checkpoint.id)).agentId, "alternate");
    assert.deepEqual(await captureAgentCheckpointState("receiver", { requireDriverCheckpoint: true }), originalReceiver);
    assert.equal((await getManagedAgent("alternate")).config.systemPrompt, alternateConfig.systemPrompt);
    const original = await fixture.inspect(originalId);
    assert.equal(original.phase, "rejected");
    assert.equal(original.acknowledgment.rejectionReason, "At capacity");
    assert.equal(original.fallback.handoffId, replacementId);
    const duplicate = await fixture.accept(replacementId, "alternate");
    assert.equal(duplicate.status, 200);
    assert.deepEqual((await duplicate.json()).data.deliveryReceipt, body.data.deliveryReceipt);
    const wrongReceiver = await fixture.accept(replacementId, "receiver");
    assert.equal(wrongReceiver.status, 409);
    assert.equal((await wrongReceiver.json()).error.details.deliveryReceipt, undefined);
    assert.deepEqual(await captureAgentCheckpointState("alternate", { requireDriverCheckpoint: true }), after);
    assert.equal(sqlite.query("SELECT COUNT(*) AS count FROM handoff_records").get().count, 2);
  `);
});

test.each([
  "missing",
  "busy",
  "unsupported",
  "workspace",
])("handoff HTTP rejects receiver before import without moving resources: %s", async (failure) => {
  await runContextScenario(`
    const failure = ${JSON.stringify(failure)};
    const before = await createHandoffTarget(failure === "workspace" ? { workspaceId: "other-workspace" } : {});
    const sourceBefore = await capture();
    const fixture = await createHttpHandoffFixture();
    const originalGetState = driver.getState.bind(driver);
    const originalImport = driver.applyCheckpoint.bind(driver);
    let imports = 0;
    driver.getState = async id => {
      const state = await originalGetState(id);
      if (id === "receiver" && failure === "busy") return { ...state, activityState: "waiting_input" };
      return state;
    };
    driver.applyCheckpoint = failure === "unsupported" ? undefined : async (...args) => {
      imports++;
      return originalImport(...args);
    };
    const target = failure === "missing" ? "missing" : "receiver";
    const handoffId = await fixture.create({ targetAgentId: target });
    const checkpointsBefore = sqlite.query("SELECT id, agent_id FROM checkpoints ORDER BY id").all();
    const response = await fixture.accept(handoffId, target);
    const body = await response.json();
    assert.equal(response.status, 409, JSON.stringify({ failure, body }));
    assert.equal(body.error.details.deliveryReceipt.status, "not_applied", JSON.stringify({ failure, body }));
    assert.equal(body.error.details.deliveryReceipt.sourcePaused, false);
    assert.equal(body.error.details.deliveryReceipt.targetPaused, false);
    const saved = await fixture.inspect(handoffId);
    assert.notEqual(saved.phase, "complete");
    assert.equal(saved.deliveryReceipt.status, "not_applied");
    assert.equal((await fixture.getReservation(fixture.reservation.id)).agentId, "source");
    assert.equal((await getCheckpoint(fixture.checkpoint.id)).agentId, "source");
    driver.getState = originalGetState;
    driver.applyCheckpoint = originalImport;
    assert.equal(imports, 0);
    assert.deepEqual(sqlite.query("SELECT id, agent_id FROM checkpoints ORDER BY id").all(), checkpointsBefore);
    assert.deepEqual(await capture(), sourceBefore);
    assert.deepEqual(await captureAgentCheckpointState("receiver", { requireDriverCheckpoint: true }), before);
    assert.equal((await getAgent("source")).state, "idle");
    assert.equal((await getAgent("receiver")).state, "idle");
  `);
});

test("handoff HTTP rejects live driver configuration drift before moving resources", async () => {
  await runContextScenario(`
    const before = await createHandoffTarget();
    const sourceBefore = await capture();
    const fixture = await createHttpHandoffFixture();
    const handoffId = await fixture.create();
    const originalGetState = driver.getState.bind(driver);
    const originalImport = driver.applyCheckpoint.bind(driver);
    let imports = 0;
    driver.getState = async id => {
      const state = await originalGetState(id);
      return id === "receiver"
        ? { ...state, config: { ...state.config, workspaceId: "other-workspace" } }
        : state;
    };
    driver.applyCheckpoint = async (...args) => { imports++; return originalImport(...args); };
    const response = await fixture.accept(handoffId);
    const body = await response.json();
    assert.equal(response.status, 409, JSON.stringify(body));
    assert.equal(body.error.details.deliveryReceipt.status, "not_applied", JSON.stringify(body));
    assert.equal(imports, 0);
    assert.deepEqual(await fixture.getReservation(fixture.reservation.id), fixture.reservation);
    assert.equal((await getCheckpoint(fixture.checkpoint.id)).agentId, "source");
    driver.getState = originalGetState;
    driver.applyCheckpoint = originalImport;
    assert.deepEqual(await capture(), sourceBefore);
    assert.deepEqual(await captureAgentCheckpointState("receiver", { requireDriverCheckpoint: true }), before);
    assert.equal((await getAgent("source")).state, "idle");
    assert.equal((await getAgent("receiver")).state, "idle");
    const saved = await fixture.inspect(handoffId);
    assert.notEqual(saved.phase, "complete");
    assert.equal(saved.deliveryReceipt.status, "not_applied");
    assert.equal(saved.deliveryReceipt.sourcePaused, false);
    assert.equal(saved.deliveryReceipt.targetPaused, false);
  `);
});

test.each([
  "conflict",
  "cancelled",
])("handoff HTTP compensates transferred resources and restores original pauses before import: %s", async (failure) => {
  await runContextScenario(`
    const before = await createHandoffTarget();
    await recoverAgent("receiver", "pause");
    const fixture = await createHttpHandoffFixture();
    const handoffId = await fixture.create();
    fixture.requireDurableOwnershipIntent();
    const originalCapture = driver.captureCheckpointState.bind(driver);
    const originalImport = driver.applyCheckpoint.bind(driver);
    let injected = false;
    driver.captureCheckpointState = async id => {
      if (id === "source" && !injected && (await fixture.getReservation(fixture.reservation.id)).agentId === "receiver") {
        injected = true;
        if (${JSON.stringify(failure)} === "conflict") {
          await originalImport(id, { ...initial, ...await originalCapture(id), toolState: { concurrentChange: "must survive" } });
        } else {
          const cancelled = await fixture.cancelHandoff({ handoffId, agentId: "source", reason: "Operator cancelled before import" });
          assert.equal(cancelled.success, true);
        }
      }
      return originalCapture(id);
    };
    const response = await fixture.accept(handoffId);
    const body = await response.json();
    assert.equal(injected, true);
    assert.equal(response.status, 409, JSON.stringify(body));
    assert.equal(body.error.details.deliveryReceipt.status, "not_applied");
    assert.equal(body.error.details.deliveryReceipt.sourcePaused, false);
    assert.equal(body.error.details.deliveryReceipt.targetPaused, true);
    assert.deepEqual(await fixture.getReservation(fixture.reservation.id), fixture.reservation);
    assert.equal((await getCheckpoint(fixture.checkpoint.id)).agentId, "source");
    assert.deepEqual(await captureAgentCheckpointState("receiver", { requireDriverCheckpoint: true }), before);
    assert.equal((await getAgent("source")).state, "idle");
    assert.equal((await getAgent("receiver")).state, "paused");
    const saved = await fixture.inspect(handoffId);
    assert.notEqual(saved.phase, "complete");
    assert.equal(saved.deliveryReceipt.status, "not_applied");
    assert.equal(saved.deliveryReceipt.sourcePaused, false);
    assert.equal(saved.deliveryReceipt.targetPaused, true);
    assert.equal(saved.transferProgress.transferredResources, 0);
    assert.ok(fixture.getHandoff(handoffId).transferReceipts.every(item => item.status === "rolled_back"));
    if (${JSON.stringify(failure)} === "conflict") {
      assert.deepEqual((await capture()).toolState, { concurrentChange: "must survive" });
    }
  `);
});

test.each([
  "partial-import",
  "cancelled",
])("handoff HTTP retains both paused sessions and uncertain receipts after import: %s", async (failure) => {
  await runContextScenario(`
    const before = await createHandoffTarget();
    const sourceBefore = await capture();
    const fixture = await createHttpHandoffFixture();
    const handoffId = await fixture.create();
    const originalImport = driver.applyCheckpoint.bind(driver);
    let imports = 0;
    driver.applyCheckpoint = async (...args) => {
      imports++;
      await originalImport(...args);
      if (${JSON.stringify(failure)} === "partial-import") throw new Error("Connection lost after the receiver imported context");
      const cancelled = await fixture.cancelHandoff({ handoffId, agentId: "source", reason: "Operator cancelled after import" });
      assert.equal(cancelled.success, true);
    };
    const response = await fixture.accept(handoffId);
    const body = await response.json();
    assert.equal(response.status, 409, JSON.stringify(body));
    const receipt = body.error.details.deliveryReceipt;
    assert.equal(receipt.status, "uncertain");
    assert.equal(receipt.sourcePaused, true);
    assert.equal(receipt.targetPaused, true);
    assert.equal(imports, 1);
    assert.equal((await getAgent("source")).state, "paused");
    assert.equal((await getAgent("receiver")).state, "paused");
    const safety = await restoreCheckpoint(receipt.safetyCheckpointId, { verify: true });
    assert.deepEqual(safety.conversationHistory, JSON.parse(JSON.stringify(before.conversationHistory)));
    assert.deepEqual(safety.toolState, before.toolState);
    assert.deepEqual(safety.tokenUsage, before.tokenUsage);
    const after = await captureAgentCheckpointState("receiver", { requireDriverCheckpoint: true });
    assert.deepEqual(after.conversationHistory.slice(0, -1), before.conversationHistory);
    assert.deepEqual(after.toolState, before.toolState);
    assert.deepEqual(after.tokenUsage, before.tokenUsage);
    assert.deepEqual(await capture(), sourceBefore);
    const saved = await fixture.inspect(handoffId);
    assert.notEqual(saved.phase, "complete");
    assert.deepEqual(saved.deliveryReceipt, receipt);
    assert.equal((await fixture.getReservation(fixture.reservation.id)).agentId, "receiver");
    assert.equal((await getCheckpoint(fixture.checkpoint.id)).agentId, "receiver");
    await assert.rejects(sendMessage("receiver", "user", "Never replay uncertain import"), error => error.code === "AGENT_PAUSED");
  `);
});

test.each(["opt-in", "strict", "required-lease", "changed-owner"])(
  "handoff HTTP completes only a verified and explicitly permitted partial transfer: %s",
  async (mode) => {
    await runContextScenario(`
      const mode = ${JSON.stringify(mode)};
      const before = await createHandoffTarget();
      const fixture = await createHttpHandoffFixture();
      const handoffId = await fixture.create({ preferences: { allowPartialTransfer: mode !== "strict" } });
      assert.equal((await fixture.inspect(handoffId)).allowPartialTransfer, mode !== "strict");
      const table = mode === "required-lease" ? "file_reservations" : "checkpoints";
      sqlite.exec("CREATE TEMP TRIGGER keep_at_source BEFORE UPDATE OF agent_id ON " + table +
        " WHEN OLD.agent_id = 'source' AND NEW.agent_id = 'receiver'" +
        " BEGIN SELECT RAISE(ABORT, 'Resource is retained by the source'); END");
      if (mode === "changed-owner") {
        const originalImport = driver.applyCheckpoint.bind(driver);
        driver.applyCheckpoint = async (...args) => {
          await originalImport(...args);
          sqlite.query("UPDATE file_reservations SET agent_id = 'third-party' WHERE id = ?").run(fixture.reservation.id);
        };
      }
      const response = await fixture.accept(handoffId);
      const body = await response.json();
      const saved = await fixture.inspect(handoffId);
      const reservationId = fixture.reservation.id;
      const checkpointId = fixture.checkpoint.id;
      assert.equal((await getCheckpoint(checkpointId)).agentId, "source");
      if (mode === "opt-in") {
        assert.equal(response.status, 200, JSON.stringify(body));
        assert.equal(saved.phase, "complete");
        assert.equal(saved.deliveryReceipt.status, "verified");
        assert.equal(saved.acknowledgment.status, "partial");
        assert.equal(saved.acknowledgment.contextReceived.resourcesTransferred, 1);
        const details = body.data.partialDetails;
        assert.deepEqual(details, saved.acknowledgment.partialDetails);
        assert.deepEqual(details.accepted, [reservationId]);
        const skipped = fixture.getHandoff(handoffId).request.resourceManifest.checkpoints.map(item => item.checkpointId);
        assert.deepEqual(details.rejected.toSorted(), skipped.toSorted());
        assert.ok(skipped.includes(checkpointId));
        for (const id of skipped) assert.ok(details.reasons[id]);
        assert.equal((await fixture.getReservation(reservationId)).agentId, "receiver");
        const retry = await fixture.accept(handoffId);
        assert.equal(retry.status, 200);
        assert.deepEqual((await retry.json()).data.partialDetails, details);
      } else {
        assert.equal(response.status, 409, JSON.stringify(body));
        assert.equal(saved.phase, "failed");
        assert.equal(saved.acknowledgment.partialDetails, undefined);
        if (mode === "changed-owner") {
          assert.equal(saved.deliveryReceipt.status, "verified");
          assert.equal(saved.deliveryReceipt.sourcePaused, true);
          assert.equal(saved.deliveryReceipt.targetPaused, true);
          assert.equal((await fixture.getReservation(reservationId)).agentId, "third-party");
          assert.equal(saved.transferReceipts.find(item => item.resourceId === reservationId).status, "uncertain");
          assert.equal(saved.transferProgress.transferredResources, 0);
        } else {
          assert.equal(saved.deliveryReceipt.status, "not_applied");
          assert.equal((await fixture.getReservation(reservationId)).agentId, "source");
          assert.deepEqual(await captureAgentCheckpointState("receiver", { requireDriverCheckpoint: true }), before);
        }
      }
    `);
  },
);

test.each(["reservation-owner", "expired-lease", "checkpoint-owner"])(
  "strict handoff verifies the complete resource manifest after driver import: %s",
  async (change) => {
    await runContextScenario(`
      await createHandoffTarget();
      const fixture = await createHttpHandoffFixture();
      const handoffId = await fixture.create();
      const change = ${JSON.stringify(change)};
      const originalImport = driver.applyCheckpoint.bind(driver);
      driver.applyCheckpoint = async (...args) => {
        await originalImport(...args);
        if (change === "expired-lease") {
          sqlite.query("UPDATE file_reservations SET expires_at = ? WHERE id = ?")
            .run(Date.now() - 1, fixture.reservation.id);
        } else if (change === "reservation-owner") {
          sqlite.query("UPDATE file_reservations SET agent_id = 'third-party' WHERE id = ?")
            .run(fixture.reservation.id);
        } else {
          sqlite.query("UPDATE checkpoints SET agent_id = 'source' WHERE id = ?")
            .run(fixture.checkpoint.id);
        }
      };
      const response = await fixture.accept(handoffId);
      const body = await response.json();
      assert.equal(response.status, 409, JSON.stringify(body));
      const saved = await fixture.inspect(handoffId);
      assert.equal(saved.phase, "failed");
      assert.equal(saved.deliveryReceipt.status, "verified");
      assert.equal(saved.deliveryReceipt.sourcePaused, true);
      assert.equal(saved.deliveryReceipt.targetPaused, true);
      const affected = change === "checkpoint-owner" ? fixture.checkpoint.id : fixture.reservation.id;
      assert.equal(saved.transferReceipts.find(item => item.resourceId === affected).status, "uncertain");
      assert.equal(saved.transferProgress.transferredResources, saved.transferReceipts.length - 1);
      assert.equal(saved.acknowledgment.contextReceived, undefined);
      assert.equal((await fixture.accept(handoffId)).status, 409);
    `);
  },
);

test("handoff HTTP interrupted delivery retains uncertainty and refuses replay after restart", async () => {
  const directory = mkdtempSync(
    join(tmpdir(), "flywheel-handoff-interrupted-"),
  );
  await runContextScenario(
    `
    await createHandoffTarget();
    const fixture = await createHttpHandoffFixture();
    const handoffId = await fixture.create();
    driver.applyCheckpoint = async () => {
      const persisted = JSON.parse(sqlite.query("SELECT record_json FROM handoff_records WHERE id = ?").get(handoffId).record_json);
      assert.equal(persisted.phase, "transfer");
      assert.equal(persisted.deliveryReceipt.status, "uncertain");
      assert.equal(persisted.deliveryReceipt.sourcePaused, true);
      assert.equal(persisted.deliveryReceipt.targetPaused, true);
      assert.equal((await fixture.getReservation(fixture.reservation.id)).agentId, "receiver");
      assert.equal((await getCheckpoint(fixture.checkpoint.id)).agentId, "receiver");
      assert.equal(promptExecutions, 0);
      assert.equal(billableEvents, 0);
      console.log("context-ok");
      process.exit(0);
    };
    await fixture.accept(handoffId);
    assert.fail("The fixture must exit at the persisted import-intent boundary");
  `,
    {
      databasePath: join(directory, "handoffs.db"),
      afterExit: `
        const rows = sqlite.query("SELECT id, phase, owner_id FROM handoff_records").all();
        assert.equal(rows.length, 1);
        assert.equal(rows[0].phase, "transfer");
        assert.ok(rows[0].owner_id);
        const response = await handoffs.request("/" + rows[0].id);
        const body = await response.json();
        assert.equal(response.status, 200, JSON.stringify(body));
        assert.equal(body.data.phase, "failed");
        assert.equal(body.data.error.code, "HANDOFF_INTERRUPTED");
        assert.equal(body.data.deliveryReceipt.status, "uncertain");
        assert.equal(body.data.deliveryReceipt.sourcePaused, true);
        assert.equal(body.data.deliveryReceipt.targetPaused, true);
        assert.ok(body.data.deliveryReceipt.safetyCheckpointId);
        assert.equal(sqlite.query("SELECT agent_id FROM file_reservations").get().agent_id, "receiver");
        const persisted = JSON.parse(sqlite.query("SELECT record_json FROM handoff_records WHERE id = ?").get(rows[0].id).record_json);
        const expectedCheckpoints = [...persisted.request.resourceManifest.checkpoints.map(item => item.checkpointId),
          body.data.deliveryReceipt.safetyCheckpointId].sort();
        assert.deepEqual(sqlite.query("SELECT id FROM checkpoints WHERE agent_id = 'receiver' ORDER BY id").all().map(row => row.id), expectedCheckpoints);
        for (const id of ["source", "receiver"]) {
          assert.equal(sqlite.query("SELECT status FROM agents WHERE id = ?").get(id).status, "paused");
        }
        const repeated = await handoffs.request("/" + rows[0].id + "/accept", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ receivingAgentId: "receiver" }),
        });
        assert.equal(repeated.status, 409, JSON.stringify(await repeated.json()));
        const final = await (await handoffs.request("/" + rows[0].id)).json();
        assert.equal(final.data.phase, "failed");
        assert.deepEqual(final.data.deliveryReceipt, body.data.deliveryReceipt);
      `,
    },
  );
});

test.each(["selected lease", "context only"])(
  "handoff HTTP preserves source resources outside the requested scope: %s",
  async (scope) => {
    await runContextScenario(`
      await createHandoffTarget();
      const fixture = await createHttpHandoffFixture();
      const selected = ${JSON.stringify(scope)} === "selected lease";
      const reservationIds = selected ? [fixture.reservation.id] : [];
      const id = await fixture.create({
        reservationsToTransfer: reservationIds,
        checkpointsToTransfer: [],
      });
      const request = fixture.getHandoff(id).request;
      assert.deepEqual(request.resourceManifest.checkpoints, []);
      assert.deepEqual(
        request.resourceManifest.fileReservations.map((item) => item.reservationId),
        reservationIds,
      );
      const response = await fixture.accept(id);
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      const saved = fixture.getHandoff(id);
      assert.equal(saved.phase, "complete");
      assert.equal(saved.deliveryReceipt.status, "verified");
      assert.equal(saved.acknowledgment.receivingAgentId, "receiver");
      assert.equal(saved.acknowledgment.contextReceived.resourcesTransferred, reservationIds.length);
      assert.equal(
        (await fixture.getReservation(fixture.reservation.id)).agentId,
        selected ? "receiver" : request.sourceAgentId,
      );
      assert.equal((await getCheckpoint(fixture.checkpoint.id)).agentId, request.sourceAgentId);
    `);
  },
  30_000,
);
