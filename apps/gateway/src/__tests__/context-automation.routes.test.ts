import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

/** Isolate singleton services and exercise the real HTTP, SQLite and SDK paths. */
async function runScenario(scenario: string): Promise<void> {
  const moduleUrl = (path: string) => new URL(path, import.meta.url).href;
  const child = Bun.spawn(
    [
      process.execPath,
      "--smol",
      "--eval",
      `
      import assert from "node:assert/strict";
      const { Hono } = await import(${JSON.stringify(import.meta.resolve("hono"))});
      import { ClaudeSDKDriver, createDriverOptions, DriverRegistry, setDriverRegistry } from "@flywheel/agent-drivers";
      const lifecycle = await import(${JSON.stringify(moduleUrl("../services/agent.ts"))});
      const automation = await import(${JSON.stringify(moduleUrl("../services/context-automation.service.ts"))});
      const { context } = await import(${JSON.stringify(moduleUrl("../routes/context.ts"))});
      const { restoreCheckpoint } = await import(${JSON.stringify(moduleUrl("../services/checkpoint.ts"))});
      const maintenance = await import(${JSON.stringify(moduleUrl("../services/maintenance.service.ts"))});
      const { db, agents, sqlite } = await import(${JSON.stringify(moduleUrl("../db/index.ts"))});
      const driver = new ClaudeSDKDriver({
        ...createDriverOptions("sdk", { driverId: "automation-route-owner" }), stallThresholdMs: 0,
      }, { simulation: true });
      const registry = new DriverRegistry();
      registry.register({ type: "sdk", description: "Real context automation fixture", supportedProviders: ["claude"],
        defaultCapabilities: driver.getCapabilities(), factory: async () => driver });
      await registry.getDriver("sdk", { driverId: driver.driverId });
      registry.selectDriver = async () => { throw new Error("Context replacement must keep its actual owner"); };
      setDriverRegistry(registry);
      const timestamp = new Date("2026-01-01T00:00:00Z");
      const history = Array.from({ length: 14 }, (_, index) => ({
        role: index % 2 ? "assistant" : "user",
        content: index % 2
          ? "Decision: preserve all source requirements.\\n" + "Prior implementation analysis. ".repeat(150) + "\\nNext: finish the pending migration."
          : "Requirement " + index + ": retain the user's data and unfinished work.",
        timestamp,
      }));
      const systemPrompt = "Keep every user instruction and tool result.";
      const initialTokens = history.reduce((n, m) => n + Math.ceil(m.content.length / 4) + 4, Math.ceil(systemPrompt.length / 4) + 4);
      const maxTokens = Math.ceil(initialTokens / 0.78);
      await driver.spawn({ id: "source", provider: "claude", model: "context-test-model", workingDirectory: "/tmp",
        systemPrompt, maxTokens, providerOptions: { conversationHistory: history } });
      const native = await driver.getCheckpoint("source", (await driver.createCheckpoint("source")).id);
      const billing = { promptTokens: 70000, completionTokens: 30000, totalTokens: 100000, cachedTokens: 1200 };
      const tools = { pendingMigration: { step: 3 }, files: ["src/database.ts"] };
      await driver.applyCheckpoint("source", { ...native, tokenUsage: billing, toolState: tools });
      await db.insert(agents).values({ id: "source", status: "ready", repoUrl: "/tmp", task: "automation integration",
        model: "context-test-model", createdAt: timestamp, updatedAt: timestamp });
      await lifecycle.initializeAgentService();
      let executions = 0;
      let usageEvents = 0;
      driver.send = async () => { executions++; throw new Error("Context maintenance must never execute a prompt"); };
      driver.onUsage("source", () => { usageEvents++; });
      const app = new Hono().use("*", async (c, next) => {
        c.set("auth", { isAdmin: true, userId: "reviewing-operator", workspaceIds: [] });
        await next();
      }).route("/sessions", context);
      const route = async (suffix, method = "GET", body, agentId = "source") => {
        const response = await app.request("/sessions/" + agentId + "/context/" + suffix, {
          method, ...(body !== undefined && { body: typeof body === "string" ? body : JSON.stringify(body), headers: { "Content-Type": "application/json" } }),
        });
        return { status: response.status, body: await response.json() };
      };
      const capture = (id = "source") => lifecycle.captureAgentCheckpointState(id, { requireDriverCheckpoint: true });
      const enable = async (patch = {}) => {
        const response = await route("automation", "PUT", { enabled: true, expectedRevision: 0, ...patch });
        assert.equal(response.status, 200, JSON.stringify(response.body));
        return response.body.data;
      };
      try {
        ${scenario}
        assert.equal(executions, 0);
        assert.equal(usageEvents, 0);
        console.log("automation-route-ok");
      } finally {
        await automation.stopContextAutomationScheduler();
        lifecycle._clearAgentsForTest();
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
        GATEWAY_ADMIN_KEY: "",
        JWT_SECRET: "",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const watchdog = setTimeout(() => child.kill(), 8000);
  try {
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect({ code, stdout, stderr }).toEqual({
      code: 0,
      stdout: "automation-route-ok\n",
      stderr: "",
    });
  } finally {
    clearTimeout(watchdog);
  }
}

test("HTTP policy opt-in shares durable legacy configuration and rejects stale or invented updates", async () => {
  await runScenario(`
    const initial = await route("automation");
    assert.equal(initial.status, 200);
    assert.equal(initial.body.data.state, "disabled");
    assert.equal(initial.body.data.policy.enabled, false);
    assert.equal(initial.body.data.capabilities.compact, true);
    assert.equal((await route("rotation/config")).body.data.autoRotate, false);
    const enabled = await enable();
    assert.equal(enabled.policy.revision, 1);
    assert.equal((await route("rotation/config")).body.data.autoRotate, true);
    const stale = await route("automation", "PUT", { enabled: false, expectedRevision: 0 });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error.code, "CONTEXT_POLICY_CONFLICT");
    assert.equal((await route("automation", "PUT", { thresholds: { warning: 90, critical: 80 } })).status, 400);
    assert.equal((await route("automation", "PUT", { unknownOption: true })).status, 400);
    assert.equal((await route("automation", "PUT", "{broken")).status, 400);
    assert.equal((await route("automation", "PUT", { enabled: true }, "invented-agent")).status, 404);
    assert.equal((await route("rotation/config", "PUT", { autoRotate: true }, "invented-agent")).status, 404);
    assert.equal((await route("rotation/config", "PUT", { autoRotate: false, thresholds: { warning: 70 } })).status, 200);
    const disabled = (await route("automation")).body.data;
    assert.equal(disabled.policy.enabled, false);
    assert.equal(disabled.policy.thresholds.warning, 70);
    assert.equal(disabled.policy.revision, 2);
    assert.deepEqual(automation.listContextAutomationAttempts("source"), []);
  `);
});

test("warning preparation is reused at critical occupancy without losing appended turns or billing again", async () => {
  await runScenario(`
    await enable();
    const before = await capture();
    const warning = await automation.evaluateContextAutomation("source");
    assert.equal(warning.state, "prepared");
    assert.equal(warning.lastAttempt.action, "prepare");
    assert.equal(warning.lastAttempt.status, "prepared");
    assert.deepEqual((await capture()).conversationHistory, before.conversationHistory);
    const appended = [
      { role: "user", content: "New instruction: preserve this exact appended request.", timestamp },
      { role: "assistant", content: "x".repeat(Math.ceil(maxTokens * 0.10) * 4), timestamp },
    ];
    await driver.applyCheckpoint("source", { ...native, ...before, conversationHistory: [...before.conversationHistory, ...appended],
      toolState: { ...tools, latestStep: 4 } });
    const critical = await automation.evaluateContextAutomation("source");
    assert.equal(critical.lastAttempt.action, "compact");
    assert.equal(critical.lastAttempt.status, "applied", JSON.stringify(critical.lastAttempt));
    const receipt = critical.lastAttempt.result;
    assert.equal(receipt.preparedReused, true);
    assert.equal(receipt.changed, true);
    assert.ok(receipt.afterTokens < receipt.beforeTokens);
    const after = await capture();
    assert.equal(JSON.stringify(after.conversationHistory.slice(-2)), JSON.stringify(appended));
    assert.equal(JSON.stringify(after.conversationHistory.filter(m => m.role === "user")), JSON.stringify([...history, ...appended].filter(m => m.role === "user")));
    assert.deepEqual(after.toolState, { ...tools, latestStep: 4 });
    assert.deepEqual(after.tokenUsage, billing);
    const safety = await restoreCheckpoint(receipt.safetyCheckpointId, { verify: true });
    assert.equal(safety.conversationHistory.length, history.length + 2);
    const read = await route("automation/history?limit=20");
    assert.equal(read.status, 200);
    assert.equal(read.body.object, "context_automation_history");
    assert.equal(read.body.data.attempts[0].result.safetyCheckpointId, safety.id);
    assert.ok(read.body.data.samples.some(s => s.usageKnown && s.currentTokens > 0));
    assert.equal((await route("health")).body.data.lastCompaction, critical.lastAttempt.completedAt);
    const repeated = await automation.evaluateContextAutomation("source");
    assert.equal(repeated.lastAttempt.id, critical.lastAttempt.id);
    assert.equal(automation.listContextAutomationAttempts("source").length, 2);
  `);
});

test("emergency automation creates a verified smaller replacement and retains its source receipt and lineage limits", async () => {
  await runScenario(`
    await enable({ thresholds: { warning: 50, critical: 60, emergency: 70 } });
    const before = await capture();
    const outcome = await automation.evaluateContextAutomation("source");
    assert.equal(outcome.lastAttempt.action, "rotate");
    assert.equal(outcome.lastAttempt.status, "applied", JSON.stringify(outcome.lastAttempt));
    const receipt = outcome.lastAttempt.result;
    assert.ok(receipt.replacementAgentId && receipt.replacementAgentId !== "source");
    assert.equal(receipt.changed, true);
    assert.ok(receipt.afterTokens < receipt.beforeTokens);
    await assert.rejects(lifecycle.getManagedAgent("source"), /not found/);
    const replacement = await lifecycle.getManagedAgent(receipt.replacementAgentId);
    assert.equal(replacement.driverId, driver.driverId);
    assert.equal(replacement.config.model, "context-test-model");
    const restored = await capture(replacement.id);
    assert.equal(JSON.stringify(restored.conversationHistory.filter(m => m.role === "user")), JSON.stringify(before.conversationHistory.filter(m => m.role === "user")));
    assert.deepEqual(restored.toolState, tools);
    assert.deepEqual(restored.tokenUsage, billing);
    const safety = await restoreCheckpoint(receipt.safetyCheckpointId ?? receipt.checkpointId, { verify: true });
    assert.equal(JSON.stringify(safety.conversationHistory), JSON.stringify(before.conversationHistory));
    const retired = (await route("automation")).body.data;
    assert.equal(retired.policy.enabled, false);
    assert.equal(retired.lastAttempt.result.replacementAgentId, replacement.id);
    const successor = (await route("automation", "GET", undefined, replacement.id)).body.data;
    assert.equal(successor.policy.enabled, true);
    assert.equal(successor.policy.subjectId, "source");
    assert.ok(successor.nextEligibleAt);
    assert.equal((await route("automation/history", "GET", undefined, replacement.id)).body.data.attempts[0].id, retired.lastAttempt.id);
  `);
});

test("operator pauses and maintenance prevent real automatic mutations", async () => {
  await runScenario(`
    await enable({ thresholds: { warning: 50, critical: 70, emergency: 95 } });
    const before = await capture();
    await lifecycle.recoverAgent("source", "pause");
    const paused = await automation.evaluateContextAutomation("source");
    assert.equal(paused.state, "deferred");
    assert.equal(paused.lastAttempt, null);
    await lifecycle.resumeAgent("source");
    maintenance.enterMaintenance({ reason: "operator maintenance" });
    const maintained = await automation.evaluateContextAutomation("source");
    assert.equal(maintained.state, "deferred");
    assert.equal(maintained.lastAttempt, null);
    assert.deepEqual((await capture()).conversationHistory, before.conversationHistory);
    assert.deepEqual(automation.listContextAutomationAttempts("source"), []);
  `);
});

test("active job bindings block both manual and automatic replacement and expose the actual capability", async () => {
  await runScenario(`
    await enable({ thresholds: { warning: 50, critical: 60, emergency: 70 } });
    const before = await capture();
    sqlite.query("INSERT INTO jobs (id,type,status,created_at,agent_id) VALUES (?,?,?,?,?)")
      .run("active-context-job", "agent_task", "paused", Math.floor(Date.now() / 1000), "source");
    const status = (await route("automation")).body.data;
    assert.equal(status.capabilities.prepare, true);
    assert.equal(status.capabilities.compact, true);
    assert.equal(status.capabilities.rotate, false);
    assert.match(status.capabilities.reason, /active-context-job/);
    const manual = await route("rotate", "POST", {});
    assert.equal(manual.status, 409);
    assert.equal(manual.body.error.code, "CONTEXT_ROTATION_IN_USE");
    const automatic = await automation.evaluateContextAutomation("source");
    assert.equal(automatic.state, "deferred");
    assert.equal(automatic.lastAttempt, null);
    assert.deepEqual((await capture()).conversationHistory, before.conversationHistory);
    sqlite.query("UPDATE jobs SET status='completed' WHERE id='active-context-job'").run();
    assert.equal((await route("automation")).body.data.capabilities.rotate, true);
  `);
});

test("an uncertain real import preserves checkpoint evidence, blocks retries, and requires explicit disabled review", async () => {
  await runScenario(`
    await enable({ thresholds: { warning: 50, critical: 70, emergency: 95 } });
    const apply = driver.applyCheckpoint;
    driver.applyCheckpoint = async (...args) => {
      await apply.apply(driver, args);
      throw new Error("Import acknowledgement was lost after applying history");
    };
    const outcome = await automation.evaluateContextAutomation("source");
    driver.applyCheckpoint = apply;
    assert.equal(outcome.state, "needs_review");
    assert.equal(outcome.lastAttempt.status, "interrupted");
    assert.ok(outcome.lastAttempt.result.safetyCheckpointId);
    await restoreCheckpoint(outcome.lastAttempt.result.safetyCheckpointId, { verify: true });
    assert.equal((await automation.evaluateContextAutomation("source")).lastAttempt.id, outcome.lastAttempt.id);
    const path = "automation/attempts/" + outcome.lastAttempt.id + "/acknowledge";
    assert.equal((await route(path, "POST", {})).status, 400);
    assert.equal((await route(path, "POST", { acknowledge: true }, "another-agent")).status, 404);
    const reviewed = await route(path, "POST", { acknowledge: true });
    assert.equal(reviewed.status, 200);
    assert.equal(reviewed.body.data.acknowledgedBy, "reviewing-operator");
    assert.ok(reviewed.body.data.acknowledgedAt);
    assert.equal((await route("automation")).body.data.policy.enabled, false);
    assert.equal((await lifecycle.getAgent("source")).state, "paused");
  `);
});

test("context history validates bounds, reports unknown evidence honestly, and enforces admin access", async () => {
  await runScenario(`
    await route("automation");
    const historyResponse = await route("history?limit=1");
    assert.equal(historyResponse.status, 200);
    assert.equal(historyResponse.body.data.length, 1);
    assert.equal(historyResponse.body.data[0].usageKnown, true);
    for (const suffix of ["history?limit=0", "history?limit=501", "history?limit=2x", "automation/history?since=not-a-date", "automation/history?unknown=1"]) {
      assert.equal((await route(suffix)).status, 400, suffix);
    }
    const getState = driver.getState;
    driver.getState = async id => ({ ...(await getState.call(driver, id)), contextUsage: undefined });
    const unknown = (await route("automation")).body.data.lastSample;
    assert.equal(unknown.usageKnown, false);
    assert.equal(unknown.currentTokens, null);
    assert.equal(unknown.usagePercent, null);
    driver.getState = getState;
    process.env.GATEWAY_ADMIN_KEY = "test-admin-setting";
    const unauthenticated = new Hono().route("/sessions", context);
    assert.equal((await unauthenticated.request("/sessions/source/context/automation")).status, 401);
    const viewer = new Hono().use("*", async (c, next) => { c.set("auth", { isAdmin: false, workspaceIds: [] }); await next(); }).route("/sessions", context);
    assert.equal((await viewer.request("/sessions/source/context/automation", { method: "PUT", body: JSON.stringify({ enabled: true }) })).status, 403);
    assert.equal((await route("automation")).status, 200);
    assert.equal(automation.getContextAutomationPolicy("source").enabled, false);
  `);
});

test("the scheduled production runtime performs opt-in maintenance without a request or provider prompt", async () => {
  await runScenario(`
    await enable({ thresholds: { warning: 50, critical: 70, emergency: 95 } });
    const scheduler = new automation.ContextAutomationService({ database: sqlite, pollIntervalMs: 5 });
    scheduler.start();
    try {
      const deadline = Date.now() + 2000;
      while (!automation.listContextAutomationAttempts("source").some(a => a.status === "applied")) {
        assert.ok(Date.now() < deadline, "Automatic maintenance did not run");
        await Bun.sleep(5);
      }
    } finally {
      await scheduler.stop();
    }
    const attempts = automation.listContextAutomationAttempts("source");
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].action, "compact");
    assert.equal(attempts[0].status, "applied");
    assert.equal(attempts[0].result.changed, true);
    assert.ok(attempts[0].result.safetyCheckpointId);
  `);
});
