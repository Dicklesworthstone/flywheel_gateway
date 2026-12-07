import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Exercise the actual CLI adapters, SQLite store, HTTP routes, managed lease,
// and native SDK query boundary. Only the external programs/provider are fixtures.
const sourceProgram = `
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
const tool = basename(process.argv[1]);
const args = process.argv.slice(2);
const option = name => args[args.indexOf(name) + 1];
const workspace = args.includes("--workspace") ? option("--workspace") : process.cwd();
appendFileSync(process.env.CONTEXT_SOURCE_LOG, JSON.stringify({ tool, args, cwd: process.cwd() }) + "\\n");
if (tool === "bv" && process.env.CONTEXT_SOURCE_GATE) {
  while (!existsSync(process.env.CONTEXT_SOURCE_GATE)) await Bun.sleep(2);
  appendFileSync(process.env.CONTEXT_SOURCE_LOG, JSON.stringify({ tool, stage: "released", args, cwd: process.cwd() }) + "\\n");
}
if (tool === "cm" && args.includes("--version")) { console.log("cm fixture"); process.exit(0); }
if (tool === "cass" && args[0] === "health") process.exit(process.env.CONTEXT_CASS_UNAVAILABLE ? 1 : 0);
if (tool === "cm" && process.env.CONTEXT_CM_FAIL) process.exit(1);
if (tool === "cm" && process.env.CONTEXT_CM_FAIL_ONCE && !existsSync(process.env.CONTEXT_CM_FAIL_ONCE)) {
  writeFileSync(process.env.CONTEXT_CM_FAIL_ONCE, "failed");
  process.exit(1);
}
if (tool === "bv") {
  console.log(JSON.stringify({ generated_at: new Date().toISOString(), data_hash: workspace,
    triage: { recommendations: process.env.CONTEXT_BV_EMPTY ? [] : [{ id: basename(workspace),
      title: "Task for " + basename(workspace), type: "task", score: 0.9,
      description: "Preserve the public API in " + workspace, reasons: ["Ready to implement"] }] } }));
} else if (tool === "cm") {
  if (args[0] !== "context" || !args.includes("--workspace") || !args.includes("--session")) process.exit(2);
  console.log(JSON.stringify({ success: true, task: args[1], relevantBullets: [
    { id: "memory-" + basename(workspace), text: "Retain parser compatibility for " + workspace,
      category: "project", state: "active", confidence: 0.9 }], antiPatterns: [], historySnippets: [] }));
} else if (tool === "cass") {
  if (args[0] !== "search" || !args.includes("--workspace")) process.exit(2);
  const hits = [
    { agent: "claude", source_path: workspace + "/prior-session", line_number: 1, workspace,
      score: 0.95, snippet: "Earlier decision: handle empty parser inputs" },
    { agent: "claude", source_path: "/other-project/private-session", line_number: 1,
      workspace: "/other-project", score: 1, snippet: "OUTSIDE_WORKSPACE_DO_NOT_INCLUDE" },
  ];
  console.log(JSON.stringify({ count: hits.length, hits, limit: 5, offset: 0,
    query: args[1], total_matches: hits.length }));
} else process.exit(2);
`;

async function runPackScenario(
  scenario: string,
  afterRestart?: string,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "gateway-context-pack-"));
  const serviceUrl = new URL("../services/agent.ts", import.meta.url).href;
  const contextUrl = new URL("../routes/context.ts", import.meta.url).href;
  const agentsUrl = new URL("../routes/agents.ts", import.meta.url).href;
  const dbUrl = new URL("../db/index.ts", import.meta.url).href;
  const kvUrl = new URL(
    "../services/kv-persistence.service.ts",
    import.meta.url,
  ).href;
  const cmUrl = new URL("../services/cm.service.ts", import.meta.url).href;
  const cassUrl = new URL("../services/cass.service.ts", import.meta.url).href;
  const stateUrl = new URL(
    "../services/agent-state-machine.ts",
    import.meta.url,
  ).href;
  const setup = `
    import assert from "node:assert/strict";
    import { mkdirSync, writeFileSync, chmodSync, readFileSync } from "node:fs";
    import { join, dirname } from "node:path";
    const { Hono } = await import(${JSON.stringify(import.meta.resolve("hono"))});
    import { ClaudeSDKDriver, createDriverOptions, DriverRegistry, setDriverRegistry } from "@flywheel/agent-drivers";
    const root = ${JSON.stringify(root)};
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    process.env.PATH = bin + ":" + dirname(process.execPath) + ":" + process.env.PATH;
    process.env.CONTEXT_SOURCE_LOG = join(root, "source-calls.jsonl");
    for (const tool of ["bv", "cm", "cass"]) {
      const filename = join(bin, tool);
      writeFileSync(filename, "#!" + process.execPath + "\\n" + ${JSON.stringify(sourceProgram)});
      chmodSync(filename, 0o700);
    }
    const { initializeAgentService, getAgentContextPackBinding, sendMessage, _clearAgentsForTest } = await import(${JSON.stringify(serviceUrl)});
    const { context } = await import(${JSON.stringify(contextUrl)});
    const { agents: agentRoutes } = await import(${JSON.stringify(agentsUrl)});
    const { db, agents, sqlite } = await import(${JSON.stringify(dbUrl)});
    const { kvGet, kvSet } = await import(${JSON.stringify(kvUrl)});
    const { initCMService } = await import(${JSON.stringify(cmUrl)});
    const { initCassService } = await import(${JSON.stringify(cassUrl)});
    const { markAgentPaused } = await import(${JSON.stringify(stateUrl)});
    initCMService();
    initCassService();
    const providerRequests = [];
    const query = args => {
      providerRequests.push(args);
      const sessionId = crypto.randomUUID();
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: "assistant", uuid: crypto.randomUUID(), session_id: sessionId, parent_tool_use_id: null,
            message: { id: crypto.randomUUID(), model: "context-test-model",
              content: [{ type: "text", text: "Context received" }], usage: { input_tokens: 0, output_tokens: 0 } } };
          yield { type: "result", uuid: crypto.randomUUID(), session_id: sessionId, subtype: "success", is_error: false,
            result: "Context received", usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {} };
        },
        close() {},
      };
    };
    const driver = new ClaudeSDKDriver({ ...createDriverOptions("sdk", { driverId: "pack-owner" }), stallThresholdMs: 0 },
      { apiKey: "context-fixture", query, streaming: false });
    const registry = new DriverRegistry();
    registry.register({ type: "sdk", description: "Native SDK with local provider fixture", supportedProviders: ["claude"],
      defaultCapabilities: driver.getCapabilities(), factory: async () => driver });
    await registry.getDriver("sdk", { driverId: driver.driverId });
    setDriverRegistry(registry);
    const timestamp = new Date("2026-01-01T00:00:00Z");
    const createSource = async (id = "source", project = "project-a", overrides = {}) => {
      const workingDirectory = join(root, project);
      mkdirSync(workingDirectory, { recursive: true });
      const config = { id, provider: "claude", model: "context-test-model", workingDirectory,
        workspaceId: project, maxTokens: 12000, systemPrompt: "Follow the existing parser requirements.",
        providerOptions: { conversationHistory: [{ role: "user", content: "Keep the public API stable", timestamp }] }, ...overrides };
      await driver.spawn(config);
      await db.insert(agents).values({ id, status: "ready", repoUrl: workingDirectory, task: "Context integration",
        model: config.model, createdAt: timestamp, updatedAt: timestamp }).onConflictDoNothing();
      await initializeAgentService();
      return id;
    };
    await createSource();
    const app = new Hono().route("/sessions", context).route("/agents", agentRoutes);
    const post = (url, body) => app.request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const build = async (id = "source", options = {}) => {
      const response = await post("/sessions/" + id + "/context/build", { taskContext: "Finish the parser", searchQuery: "parser", maxTokens: 8000, ...options });
      const body = await response.json();
      assert.equal(response.status, 201, JSON.stringify(body));
      assert.equal(response.headers.get("Location"), "/sessions/" + id + "/context/packs/" + body.data.id);
      return body.data;
    };
    const send = (id, content, contextPackId, type = "user") => post("/agents/" + id + "/send",
      { type, content, ...(contextPackId && { contextPackId }) });
    const sendAndWait = async (content, contextPackId) => {
      const controller = new AbortController();
      const events = driver.subscribe("source", controller.signal);
      const settled = (async () => {
        for await (const event of events) if (event.type === "state_change" && event.newState === "idle") return;
        throw new Error("Native SDK did not complete the prompt");
      })();
      try {
        const response = await send("source", content, contextPackId);
        const body = await response.json();
        assert.equal(response.status, 202, JSON.stringify(body));
        await settled;
        return body.data;
      } finally { controller.abort(); }
    };
    const expectError = async (responsePromise, status, code) => {
      const response = await responsePromise;
      const body = await response.json();
      assert.equal(response.status, status, JSON.stringify(body));
      assert.equal(body.error.code, code);
    };
  `;
  for (const body of [scenario, ...(afterRestart ? [afterRestart] : [])]) {
    const child = Bun.spawn(
      [
        process.execPath,
        "--smol",
        "--eval",
        `${setup}
        try { ${body}\n console.log("context-pack-ok"); }
        finally { _clearAgentsForTest(); }
        process.exit(0);
      `,
      ],
      {
        cwd: fileURLToPath(new URL("../../../../", import.meta.url)),
        env: {
          ...process.env,
          NODE_ENV: "test",
          LOG_LEVEL: "silent",
          DB_FILE_NAME: join(root, "gateway.sqlite"),
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const watchdog = setTimeout(() => child.kill(), 15000);
    try {
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect({ code, stdout, stderr }).toEqual({
        code: 0,
        stdout: "context-pack-ok\n",
        stderr: "",
      });
    } finally {
      clearTimeout(watchdog);
    }
  }
}

async function runPipelinePackScenario(scenario: string): Promise<void> {
  await runPackScenario(`
    globalThis.fetch = async request => {
      const url = request instanceof Request ? request.url : String(request);
      assert.equal(url, "https://api.anthropic.com/v1/models", "Unexpected external HTTP request");
      return Response.json({ data: [] });
    };
    const pipeline = await import(${JSON.stringify(new URL("../services/pipeline.service.ts", import.meta.url).href)});
    const packs = await import(${JSON.stringify(new URL("../services/context.service.ts", import.meta.url).href)});
    const managed = await import(${JSON.stringify(new URL("../services/agent.ts", import.meta.url).href)});
    const { queryHistory } = await import(${JSON.stringify(new URL("../services/history.service.ts", import.meta.url).href)});
    const { countTokens } = await import(${JSON.stringify(new URL("../services/tokenizer.service.ts", import.meta.url).href)});
    const waitFor = async check => {
      const deadline = Date.now() + 5000;
      while (!(await check())) {
        if (Date.now() >= deadline) throw new Error("Pipeline context scenario timed out");
        await Bun.sleep(2);
      }
    };
    const sourceCalls = () => {
      try { return readFileSync(process.env.CONTEXT_SOURCE_LOG, "utf8").trim().split("\\n").map(JSON.parse); }
      catch { return []; }
    };
    const taskDefinition = (overrides = {}) => ({
      name: "Context-backed pipeline",
      trigger: { type: "manual", config: { type: "manual", config: {} } },
      retryPolicy: { maxRetries: 0, initialDelay: 0, maxDelay: 0 },
      steps: [{ id: "task", name: "Implement parser", type: "agent_task",
        config: { type: "agent_task", config: {
          prompt: "Implement parser for \${context.topic}", workingDirectory: join(root, "project-a"),
          workspaceId: "project-a", provider: "claude", model: "context-test-model", driver: "sdk",
          maxTokens: 12000, timeout: 5000, systemPrompt: "Preserve the parser API.",
          contextPack: { maxTokens: 8000 }, ...overrides,
        } } }],
    });
    const startTask = overrides => pipeline.runPipeline(pipeline.createPipeline(taskDefinition(overrides)).id,
      { params: { topic: "empty inputs", workspaceId: "untrusted-run-scope" } });
    const settle = async run => {
      await waitFor(() => run.steps[0].result !== undefined &&
        sqlite.query("SELECT json_extract(execution_state, '$.executionSettled') AS settled FROM pipeline_run_snapshots WHERE run_id = ?")
          .get(run.id)?.settled === 1);
    };
    try { ${scenario} }
    finally { await pipeline.clearAll(); }
  `);
}

test("pipeline tasks attach real scoped sources and preserve durable pack and history provenance", async () => {
  await runPipelinePackScenario(`
    const run = await startTask({});
    await settle(run);
    assert.equal(run.status, "completed", JSON.stringify(run.error));
    const receipt = run.steps[0].result.output;
    const pack = packs.getSavedContextPack(receipt.agentId, receipt.contextPackId);
    assert.ok(pack);
    assert.equal(receipt.contextPackDigest, pack.digest);
    assert.equal(receipt.contextPackTokens, pack.renderedTokens);
    assert.deepEqual(receipt.contextPackSources, pack.metadata.sources);
    assert.equal(pack.binding.workspaceId, "project-a");
    assert.equal(pack.binding.workingDirectory, join(root, "project-a"));
    assert.equal(pack.binding.model, "context-test-model");
    assert.equal(pack.budget.total, 8000);
    assert.equal(providerRequests.length, 1);
    const dispatched = providerRequests[0].prompt;
    assert.ok(dispatched.includes(pack.rendered));
    assert.ok(dispatched.includes("Current user task:\\nImplement parser for empty inputs"));
    assert.ok(dispatched.includes("Retain parser compatibility"));
    assert.ok(!dispatched.includes("OUTSIDE_WORKSPACE_DO_NOT_INCLUDE"));
    assert.ok(pack.binding.contextTokens + countTokens(dispatched) + pack.budget.breakdown.reserved <= pack.binding.maxTokens);
    const calls = sourceCalls();
    assert.ok(calls.some(call => call.tool === "cm" && call.args[1] === "Implement parser for empty inputs"));
    assert.ok(calls.some(call => call.tool === "cass" && call.args[1] === "Implement parser for empty inputs"));
    for (const call of calls.filter(call => (call.tool === "cm" && call.args[0] === "context") || (call.tool === "cass" && call.args[0] === "search"))) {
      assert.equal(call.args[call.args.indexOf("--workspace") + 1], join(root, "project-a"));
    }
    const history = await queryHistory({ agentId: receipt.agentId });
    assert.equal(history.entries.length, 1);
    assert.equal(history.entries[0].prompt, "Implement parser for empty inputs");
    const storedHistory = sqlite.query("SELECT json_extract(input, '$.contextPackId') AS packId FROM history WHERE id = ?")
      .get(history.entries[0].id);
    assert.equal(storedHistory.packId, pack.id);
    assert.equal(history.entries[0].metadata.contextPackDigest, pack.digest);
    pipeline._evictPipelineCacheForTesting();
    assert.equal(pipeline.getRun(run.id).steps[0].result.output.contextPackDigest, pack.digest);
    assert.equal((await managed.listAgents({ runtimeAvailable: true })).agents.filter(item => item.agentId === receipt.agentId).length, 0);

    const before = sourceCalls().length;
    const plain = await startTask({ contextPack: undefined });
    await settle(plain);
    assert.equal(plain.status, "completed");
    assert.equal(plain.steps[0].result.output.contextPackId, undefined);
    assert.equal(sourceCalls().length, before);
    assert.equal(providerRequests[1].prompt, "Implement parser for empty inputs");
  `);
}, 20000);

test("detached pipeline tasks retain attachment provenance and release their private context ownership", async () => {
  await runPipelinePackScenario(`
    const run = await startTask({ waitForCompletion: false, contextPack: {
      taskContext: "Remember parser decisions for \${context.topic}", searchQuery: "parser \${context.topic}",
    } });
    await settle(run);
    assert.equal(run.status, "completed", JSON.stringify(run.error));
    const receipt = run.steps[0].result.output;
    assert.equal(receipt.status, "submitted");
    assert.equal(receipt.contextPackSources.search.status, "available");
    assert.ok((await managed.listAgents({ runtimeAvailable: true })).agents.some(item => item.agentId === receipt.agentId));
    assert.equal(managed.getAgentContextRotationBlocker(receipt.agentId), undefined);
    await waitFor(async () => (await driver.getState(receipt.agentId)).activityState === "idle");
    const binding = await getAgentContextPackBinding(receipt.agentId);
    assert.equal(binding.sessionId, receipt.agentId);
    const pack = packs.getSavedContextPack(receipt.agentId, receipt.contextPackId);
    assert.ok(pack.budget.total < 12000);
    assert.equal(pack.budget.total, binding.maxTokens - pack.binding.contextTokens - packs.getContextPackPromptOverhead("Implement parser for empty inputs"));
    assert.ok(sourceCalls().some(call => call.tool === "cm" && call.args[1] === "Remember parser decisions for empty inputs"));
    assert.ok(sourceCalls().some(call => call.tool === "cass" && call.args[1] === "parser empty inputs"));
    await managed.terminateAgent(receipt.agentId, false);
  `);
}, 20000);

test("pipeline context failures never dispatch an uncontextualized task or leave its agent running", async () => {
  await runPipelinePackScenario(`
    process.env.CONTEXT_CM_FAIL = "1";
    const unavailable = await startTask({});
    await settle(unavailable);
    assert.equal(unavailable.status, "failed");
    assert.equal(unavailable.error.code, "CONTEXT_PACK_SOURCE_UNAVAILABLE");
    delete process.env.CONTEXT_CM_FAIL;

    const oversized = await startTask({ maxTokens: 4000, prompt: "Full instructions. ".repeat(4000),
      contextPack: { taskContext: "Small lookup", searchQuery: "parser" } });
    await settle(oversized);
    assert.equal(oversized.status, "failed");
    assert.equal(oversized.error.code, "CONTEXT_PACK_TOO_LARGE");

    const capture = driver.captureCheckpointState;
    const getState = driver.getState.bind(driver);
    driver.captureCheckpointState = undefined;
    driver.getState = async id => ({ ...await getState(id), contextUsage: undefined });
    const unsupported = await startTask({});
    await settle(unsupported);
    driver.captureCheckpointState = capture;
    driver.getState = getState;
    assert.equal(unsupported.status, "failed");
    assert.equal(unsupported.error.code, "CONTEXT_PACK_UNSUPPORTED");
    assert.equal(providerRequests.length, 0);
    assert.deepEqual((await managed.listAgents({ runtimeAvailable: true })).agents.map(item => item.agentId), ["source"]);
    assert.equal(sqlite.query("SELECT count(*) AS count FROM gateway_kv_store WHERE namespace LIKE 'context-packs:%'").get().count, 0);
  `);
}, 20000);

test("pipeline cancellation during source retrieval denies external attachment and never sends after retrieval settles", async () => {
  await runPipelinePackScenario(`
    process.env.CONTEXT_SOURCE_GATE = join(root, "release-source");
    const run = await startTask({});
    await waitFor(() => sourceCalls().some(call => call.tool === "bv"));
    const task = (await managed.listAgents({ runtimeAvailable: true })).agents.find(item => item.agentId !== "source");
    assert.ok(task);
    await assert.rejects(getAgentContextPackBinding(task.agentId), { code: "CONTEXT_PACK_IN_USE" });
    await assert.rejects(getAgentContextPackBinding(task.agentId, Symbol("forged-owner")), { code: "CONTEXT_PACK_IN_USE" });
    await expectError(post("/sessions/" + task.agentId + "/context/build", {}), 409, "CONTEXT_COMPACTION_BUSY");
    pipeline.cancelRun(run.id);
    await settle(run);
    assert.equal(run.status, "cancelled");
    assert.deepEqual((await managed.listAgents({ runtimeAvailable: true })).agents.map(item => item.agentId), ["source"]);
    writeFileSync(process.env.CONTEXT_SOURCE_GATE, "release");
    await waitFor(() => sourceCalls().some(call => call.stage === "released"));
    await Bun.sleep(25);
    assert.equal(providerRequests.length, 0);
    assert.equal(packs.listSavedContextPacks(task.agentId).length, 0);
    assert.deepEqual((await managed.listAgents({ runtimeAvailable: true })).agents.map(item => item.agentId), ["source"]);
  `);
}, 20000);

test("context timeouts release agents before stalled retrieval finishes and changed driver state prevents dispatch", async () => {
  await runPipelinePackScenario(`
    process.env.CONTEXT_SOURCE_GATE = join(root, "release-timeout");
    const timed = await startTask({ timeout: 1000 });
    await waitFor(() => sourceCalls().some(call => call.tool === "bv"));
    await settle(timed);
    assert.equal(timed.status, "failed");
    assert.equal(timed.error.code, "AGENT_TASK_TIMEOUT");
    assert.deepEqual((await managed.listAgents({ runtimeAvailable: true })).agents.map(item => item.agentId), ["source"]);
    writeFileSync(process.env.CONTEXT_SOURCE_GATE, "release");
    await waitFor(() => sourceCalls().some(call => call.stage === "released"));

    process.env.CONTEXT_SOURCE_GATE = join(root, "release-stale");
    mkdirSync(join(root, "project-stale"));
    const stale = await startTask({ workingDirectory: join(root, "project-stale"), workspaceId: "project-stale" });
    await waitFor(() => sourceCalls().some(call => call.tool === "bv" && call.cwd === join(root, "project-stale")));
    const task = (await managed.listAgents({ runtimeAvailable: true })).agents.find(item => item.agentId !== "source");
    const checkpoint = await driver.getCheckpoint(task.agentId, (await driver.createCheckpoint(task.agentId)).id);
    await driver.applyCheckpoint(task.agentId, { ...checkpoint, toolState: { changedDuringBuild: true } });
    writeFileSync(process.env.CONTEXT_SOURCE_GATE, "release");
    await settle(stale);
    assert.equal(stale.status, "failed");
    assert.equal(stale.error.code, "CONTEXT_PACK_STALE");
    assert.equal(providerRequests.length, 0);
    assert.deepEqual((await managed.listAgents({ runtimeAvailable: true })).agents.map(item => item.agentId), ["source"]);
  `);
}, 20000);

test("a transient context source failure retries with a fresh agent and dispatches the task exactly once", async () => {
  await runPipelinePackScenario(`
    process.env.CONTEXT_CM_FAIL_ONCE = join(root, "first-memory-attempt");
    const definition = taskDefinition({});
    definition.retryPolicy = { maxRetries: 1, initialDelay: 1, maxDelay: 1 };
    const run = await pipeline.runPipeline(pipeline.createPipeline(definition).id, { params: { topic: "empty inputs" } });
    await settle(run);
    assert.equal(run.status, "completed", JSON.stringify(run.error));
    assert.equal(run.steps[0].result.retryCount, 1);
    assert.equal(providerRequests.length, 1);
    const attempts = sourceCalls().filter(call => call.tool === "cm" && call.args[0] === "context")
      .map(call => call.args[call.args.indexOf("--session") + 1]);
    assert.equal(attempts.length, 2);
    assert.notEqual(attempts[0], attempts[1]);
    const receipt = run.steps[0].result.output;
    assert.equal(receipt.agentId, attempts[1]);
    assert.equal(packs.listSavedContextPacks(attempts[0]).length, 0);
    assert.equal(packs.listSavedContextPacks(attempts[1]).length, 1);
    assert.deepEqual((await managed.listAgents({ runtimeAvailable: true })).agents.map(item => item.agentId), ["source"]);

    const invalidDefinition = taskDefinition({ maxTokens: 4000, prompt: "Task instructions. ".repeat(4000),
      contextPack: { taskContext: "Small lookup", searchQuery: "parser" } });
    invalidDefinition.retryPolicy = { maxRetries: 3, initialDelay: 1, maxDelay: 1 };
    const invalid = await pipeline.runPipeline(pipeline.createPipeline(invalidDefinition).id);
    await settle(invalid);
    assert.equal(invalid.error.code, "CONTEXT_PACK_TOO_LARGE");
    assert.equal(invalid.steps[0].result.retryCount, 0);
    assert.equal(providerRequests.length, 1);
  `);
}, 20000);

test("pipeline validation rejects context scope overrides and invalid budgets before any execution", async () => {
  await runPipelinePackScenario(`
    const { pipelines: pipelineRoutes } = await import(${JSON.stringify(new URL("../routes/pipelines.ts", import.meta.url).href)});
    const api = new Hono().route("/pipelines", pipelineRoutes);
    for (const contextPack of [
      { workingDirectory: "/other-project" }, { sessionId: "source" }, { model: "invented-model" },
      { maxTokens: 999 }, { strategy: { priority: ["triage", "triage", "search", "history"] } },
      { strategy: { proportional: { triage: 1, memory: 1, search: 1, history: 1 } } },
    ]) {
      const definition = taskDefinition({ contextPack });
      const response = await api.request("/pipelines", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(definition) });
      assert.equal(response.status, 400, JSON.stringify(await response.json()));
      assert.throws(() => pipeline.validatePipelineSteps(definition.steps), { code: "INVALID_PIPELINE" });
    }
    assert.equal(pipeline.listPipelines().pipelines.length, 0);
    // Internal callers can persist drafts without the HTTP validator. Runtime
    // validation must still reject an unsafe saved definition before spawning.
    const invalid = pipeline.createPipeline(taskDefinition({ contextPack: { workingDirectory: "/other-project" } }));
    const run = await pipeline.runPipeline(invalid.id);
    await waitFor(() => run.status === "failed");
    assert.equal(run.error.code, "INVALID_PIPELINE");
    assert.deepEqual((await managed.listAgents({ runtimeAvailable: true })).agents.map(item => item.agentId), ["source"]);
    assert.equal(providerRequests.length, 0);
    assert.equal(sourceCalls().length, 0);
  `);
}, 20000);

test("cancelled prompt admission cannot reach the provider after its asynchronous cost check", async () => {
  await runPackScenario(`
    const pack = await build();
    const controller = new AbortController();
    const pending = sendMessage("source", "user", "Do not send after cancellation", { contextPackId: pack.id, signal: controller.signal });
    const rejected = assert.rejects(pending, { code: "AGENT_SEND_CANCELLED" });
    controller.abort();
    await rejected;
    assert.equal(providerRequests.length, 0);
    const rawController = new AbortController();
    const raw = sendMessage("source", "user", "Do not send a raw prompt either", { signal: rawController.signal });
    const rawRejected = assert.rejects(raw, { code: "AGENT_SEND_CANCELLED" });
    rawController.abort();
    await rawRejected;
    assert.equal(providerRequests.length, 0);
  `);
}, 20000);

test("saved workspace context reaches the native SDK only on explicit Send, with source isolation and real retrieval", async () => {
  await runPackScenario(`
    const pack = await build();
    assert.equal(providerRequests.length, 0);
    assert.equal(pack.binding.workspaceId, "project-a");
    assert.equal(pack.binding.workingDirectory, join(root, "project-a"));
    assert.equal(pack.binding.model, "context-test-model");
    assert.equal(pack.budget.total, 8000);
    assert.equal(pack.budget.used, pack.renderedTokens);
    assert.ok(pack.renderedTokens + pack.budget.breakdown.reserved <= 8000);
    assert.equal(pack.metadata.sources.triage.status, "available");
    assert.equal(pack.metadata.sources.memory.status, "available");
    assert.equal(pack.metadata.sources.search.status, "available");
    assert.equal(pack.sections.search.results.length, 1);
    assert.ok(pack.rendered.includes("Retain parser compatibility"));
    assert.ok(!pack.rendered.includes("OUTSIDE_WORKSPACE_DO_NOT_INCLUDE"));
    await createSource("other", "project-b");
    const other = await build("other");
    assert.equal(other.sections.triage.beads[0].id, "project-b");
    assert.equal(pack.sections.triage.beads[0].id, "project-a");
    assert.ok(!other.rendered.includes(join(root, "project-a")));
    const retrieved = await app.request("/sessions/source/context/packs/" + pack.id);
    assert.equal(retrieved.status, 200);
    assert.deepEqual((await retrieved.json()).data, pack);
    const listed = (await (await app.request("/sessions/source/context/packs")).json()).data;
    assert.equal(listed.length, 1);
    assert.equal(listed[0].digest, pack.digest);
    assert.equal(listed[0].rendered, undefined);
    const calls = readFileSync(process.env.CONTEXT_SOURCE_LOG, "utf8").trim().split("\\n").map(line => JSON.parse(line));
    assert.ok(calls.some(call => call.tool === "bv" && call.cwd === join(root, "project-b")));
    for (const call of calls.filter(call => (call.tool === "cm" && call.args[0] === "context") || (call.tool === "cass" && call.args[0] === "search"))) {
      assert.ok(call.args.includes("--workspace"));
      assert.ok([join(root, "project-a"), join(root, "project-b")].includes(call.args[call.args.indexOf("--workspace") + 1]));
    }
    const receipt = await sendAndWait("Implement empty-input handling now", pack.id);
    assert.equal(receipt.contextPackId, pack.id);
    assert.equal(receipt.contextPackDigest, pack.digest);
    assert.equal(providerRequests.length, 1);
    assert.ok(providerRequests[0].prompt.includes(pack.rendered));
    assert.ok(providerRequests[0].prompt.includes("Current user task:\\nImplement empty-input handling now"));
    assert.deepEqual(providerRequests[0].options.systemPrompt, {
      type: "preset", preset: "claude_code", append: "Follow the existing parser requirements.",
    });
    await expectError(send("source", "Repeat", pack.id), 409, "CONTEXT_PACK_STALE");
    assert.equal(providerRequests.length, 1);
  `);
}, 20000);

test("context endpoints reject invented sessions, models, budgets, and cross-agent attachment", async () => {
  await runPackScenario(`
    await expectError(post("/sessions/missing/context/build", {}), 404, "AGENT_NOT_FOUND");
    await expectError(post("/sessions/source/context/build", { model: "invented-model" }), 400, "CONTEXT_PACK_MODEL_MISMATCH");
    await expectError(post("/sessions/source/context/build", { workingDirectory: "/other-project" }), 400, "VALIDATION_FAILED");
    await expectError(post("/sessions/source/context/build", { strategy: { priority: ["triage", "triage", "search", "history"] } }), 400, "INVALID_CONTEXT_BUDGET");
    await expectError(post("/sessions/source/context/build", { maxTokens: 1000.5 }), 400, "VALIDATION_FAILED");
    const pack = await build();
    await createSource("other", "project-b");
    await expectError(send("other", "Use the wrong pack", pack.id), 404, "CONTEXT_PACK_NOT_FOUND");
    await expectError(app.request("/sessions/other/context/packs/" + pack.id), 404, "CONTEXT_PACK_NOT_FOUND");
    await expectError(send("source", "Do not replace system instructions", pack.id, "system"), 400, "INVALID_CONTEXT_PACK_MESSAGE");
    await createSource("bounded-model", "project-c", { model: "sonnet-4", maxTokens: 500000 });
    const bounded = await build("bounded-model", { maxTokens: 500000 });
    assert.equal(bounded.binding.maxTokens, 200000);
    assert.ok(bounded.budget.total <= 200000);
    await expectError(send("bounded-model", "long task ".repeat(90000), bounded.id), 409, "CONTEXT_PACK_TOO_LARGE");
    const preview = await post("/sessions/source/context/preview", { maxTokens: 6000 });
    assert.equal(preview.status, 200);
    assert.equal((await preview.json()).data.preview.sectionsAvailable.search, false);
    assert.equal((await (await app.request("/sessions/source/context/packs")).json()).data.length, 1);
    const rendered = await post("/sessions/source/context/render", { maxTokens: 6000 });
    assert.equal(rendered.status, 200);
    const renderedBody = (await rendered.json()).data;
    assert.ok(renderedBody.rendered.includes("Task for project-a"));
    assert.equal((await app.request("/sessions/source/context/packs/" + renderedBody.packId)).status, 200);
    assert.equal(providerRequests.length, 0);
  `);
}, 20000);

test("ordinary prompts, checkpoint changes, and a new runtime owner invalidate prior attachments", async () => {
  await runPackScenario(`
    const pack = await build();
    await sendAndWait("An ordinary prompt changes the conversation");
    await expectError(send("source", "Use stale references", pack.id), 409, "CONTEXT_PACK_STALE");
    const beforeImport = await build();
    const checkpoint = await driver.getCheckpoint("source", (await driver.createCheckpoint("source")).id);
    await driver.applyCheckpoint("source", { ...checkpoint, conversationHistory: [
      ...checkpoint.conversationHistory, { role: "user", content: "A newly imported constraint", timestamp },
    ] });
    await expectError(send("source", "Use pre-import context", beforeImport.id), 409, "CONTEXT_PACK_STALE");
    await createSource("reload", "project-b");
    const beforeReload = await build("reload");
    _clearAgentsForTest();
    await initializeAgentService();
    const current = await getAgentContextPackBinding("reload");
    assert.equal(current.configDigest, beforeReload.binding.configDigest);
    assert.equal(current.stateDigest, beforeReload.binding.stateDigest);
    assert.notEqual(current.generation, beforeReload.binding.generation);
    await expectError(send("reload", "Use old owner context", beforeReload.id), 409, "CONTEXT_PACK_STALE");
    assert.equal(providerRequests.length, 1);
  `);
}, 20000);

test("attachment admission rechecks pause and context after cost awaits and includes the entire user prompt in its budget", async () => {
  await runPackScenario(`
    const pack = await build();
    await expectError(send("source", "Oversized instruction. ".repeat(6000), pack.id), 409, "CONTEXT_PACK_TOO_LARGE");
    const checkpoint = await driver.getCheckpoint("source", (await driver.createCheckpoint("source")).id);
    const pending = sendMessage("source", "user", "Context changed while admission yielded", { contextPackId: pack.id });
    const rejected = assert.rejects(pending, { code: "CONTEXT_PACK_STALE" });
    await assert.rejects(sendMessage("source", "user", "Concurrent ordinary send"), { code: "CONTEXT_COMPACTION_BUSY" });
    await driver.applyCheckpoint("source", { ...checkpoint, toolState: { pendingPlan: "Changed during cost admission" } });
    await rejected;
    const fresh = await build();
    const paused = sendMessage("source", "user", "Must respect a late pause", { contextPackId: fresh.id });
    const pauseRejected = assert.rejects(paused, { code: "AGENT_PAUSED" });
    markAgentPaused("source");
    await pauseRejected;
    assert.equal(providerRequests.length, 0);
  `);
}, 20000);

test("expired or damaged packs never execute, and failed persistence never advertises a created pack", async () => {
  await runPackScenario(`
    const expired = await build();
    kvSet("context-packs:source", expired.id, { ...expired, expiresAt: "2000-01-01T00:00:00Z" }, { required: true });
    await expectError(send("source", "Expired references", expired.id), 409, "CONTEXT_PACK_EXPIRED");
    const damaged = await build();
    kvSet("context-packs:source", damaged.id, { ...damaged, rendered: "Changed after review" }, { required: true });
    await expectError(send("source", "Damaged references", damaged.id), 409, "CONTEXT_PACK_INVALID");
    const before = sqlite.query("SELECT count(*) AS count FROM gateway_kv_store WHERE namespace = ?").get("context-packs:source").count;
    sqlite.exec("PRAGMA query_only = ON");
    const failed = await post("/sessions/source/context/build", { maxTokens: 8000 });
    sqlite.exec("PRAGMA query_only = OFF");
    assert.ok(failed.status >= 500);
    assert.equal(failed.headers.get("Location"), null);
    assert.equal(sqlite.query("SELECT count(*) AS count FROM gateway_kv_store WHERE namespace = ?").get("context-packs:source").count, before);
    assert.equal(providerRequests.length, 0);
  `);
}, 20000);

test("saved packs survive an actual process restart for review and reject attachment to the recreated session", async () => {
  await runPackScenario(
    `
    const pack = await build();
    kvSet("pack-test", "receipt", { id: pack.id, digest: pack.digest, rendered: pack.rendered }, { required: true });
    assert.equal(providerRequests.length, 0);
  `,
    `
    const receipt = kvGet("pack-test", "receipt", { required: true });
    const response = await app.request("/sessions/source/context/packs/" + receipt.id);
    assert.equal(response.status, 200);
    const saved = (await response.json()).data;
    assert.equal(saved.digest, receipt.digest);
    assert.equal(saved.rendered, receipt.rendered);
    assert.equal((await (await app.request("/sessions/source/context/packs")).json()).data[0].id, receipt.id);
    await expectError(send("source", "References from the previous runtime", receipt.id), 409, "CONTEXT_PACK_STALE");
    const fresh = await build();
    await sendAndWait("Use a pack built for this runtime", fresh.id);
    assert.equal(providerRequests.length, 1);
  `,
  );
}, 30000);

test("empty, failed, and unavailable sources are reported honestly without executing the agent", async () => {
  await runPackScenario(`
    process.env.CONTEXT_BV_EMPTY = "1";
    process.env.CONTEXT_CM_FAIL = "1";
    process.env.CONTEXT_CASS_UNAVAILABLE = "1";
    const pack = await build();
    assert.equal(pack.metadata.sources.triage.status, "empty");
    assert.equal(pack.metadata.sources.memory.status, "error");
    assert.equal(pack.metadata.sources.search.status, "unavailable");
    assert.equal(pack.metadata.sources.history.status, "empty");
    assert.equal(pack.sections.memory.rules.length, 0);
    assert.equal(pack.sections.search.results.length, 0);
    assert.equal(providerRequests.length, 0);
  `);
}, 20000);
