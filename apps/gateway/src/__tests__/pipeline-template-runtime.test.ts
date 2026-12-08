import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Separate processes exercise the real routes, SQLite and execution boundaries. */
async function runScenario(
  scenario: string,
  databasePath = ":memory:",
): Promise<void> {
  const source = new URL("../", import.meta.url);
  const moduleUrl = (path: string) => new URL(path, source).href;
  const directory = mkdtempSync(
    join(tmpdir(), "flywheel-pipeline-template-run-"),
  );
  const child = Bun.spawn(
    [
      process.execPath,
      "--smol",
      "--eval",
      `
      import assert from "node:assert/strict";
      import { existsSync, readFileSync } from "node:fs";
      import { join } from "node:path";
      const { Hono } = await import(${JSON.stringify(import.meta.resolve("hono"))});
      import { ClaudeSDKDriver, createDriverOptions, DriverRegistry, setDriverRegistry } from "@flywheel/agent-drivers";
      const t = await import(${JSON.stringify(moduleUrl("services/templates-library.service.ts"))});
      const p = await import(${JSON.stringify(moduleUrl("services/pipeline.service.ts"))});
      const { _clearAgentsForTest } = await import(${JSON.stringify(moduleUrl("services/agent.ts"))});
      const { sqlite } = await import(${JSON.stringify(moduleUrl("db/index.ts"))});
      const { templates } = await import(${JSON.stringify(moduleUrl("routes/templates.ts"))});
      const { pipelines } = await import(${JSON.stringify(moduleUrl("routes/pipelines.ts"))});
      const { authMiddleware } = await import(${JSON.stringify(moduleUrl("middleware/auth.ts"))});
      const { kvSet } = await import(${JSON.stringify(moduleUrl("services/kv-persistence.service.ts"))});
      const directory = ${JSON.stringify(directory)};
      const driver = new ClaudeSDKDriver({ ...createDriverOptions("sdk", { driverId: "pipeline-template-fixture" }), stallThresholdMs: 0 }, { simulation: true });
      const registry = new DriverRegistry();
      registry.register({ type: "sdk", description: "Pipeline template fixture", supportedProviders: ["claude"],
        defaultCapabilities: driver.getCapabilities(), factory: async () => driver });
      await registry.getDriver("sdk", { driverId: driver.driverId });
      registry.selectDriver = async () => ({ driver, type: "sdk", reason: "Pipeline template fixture", warnings: [] });
      setDriverRegistry(registry);
      const originalSend = driver.send.bind(driver);
      const sent = [];
      driver.send = async (agentId, message) => { sent.push(message); return originalSend(agentId, message); };
      const app = new Hono().use("*", authMiddleware()).route("/templates", templates).route("/pipelines", pipelines);
      const headers = { "content-type": "application/json", authorization: "Bearer pipeline-template-test-key" };
      const post = (path, body, authenticated = true) => app.request(path, {
        method: "POST", headers: authenticated ? headers : { "content-type": "application/json" }, body: JSON.stringify(body),
      });
      const read = async (response, status) => {
        const body = await response.json();
        assert.equal(response.status, status, JSON.stringify(body));
        return body.data;
      };
      const prepare = (id, overrides = {}) => post("/templates/pipelines/" + id + "/prepare", { workingDirectory: directory, ...overrides });
      const finish = async (id) => {
        const deadline = Date.now() + 5000;
        while (p.getRun(id)?.status === "running") {
          if (Date.now() > deadline) throw new Error("Pipeline execution did not finish");
          await Bun.sleep(5);
        }
        const run = p.getRun(id);
        assert.equal(run.status, "completed", JSON.stringify(run));
        return run;
      };
      const simple = { name: "Template fixture", category: "custom", steps: [{ id: "script", name: "Verify", type: "script", commandOrPrompt: "printf ready" }] };
      try {
        ${scenario}
        console.log("pipeline-template-ok");
      } finally { await p.clearAll(); _clearAgentsForTest(); }
    `,
    ],
    {
      cwd: fileURLToPath(new URL("../../../../", import.meta.url)),
      env: {
        ...process.env,
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        DB_FILE_NAME: databasePath,
        GATEWAY_ADMIN_KEY: "pipeline-template-test-key",
        JWT_SECRET: "",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const watchdog = setTimeout(() => child.kill(), 15_000);
  try {
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect({ code, stdout, stderr }).toEqual({
      code: 0,
      stdout: "pipeline-template-ok\n",
      stderr: "",
    });
  } finally {
    clearTimeout(watchdog);
  }
}

test("pipeline templates prepare, save, and explicitly run scripts with literal values in the selected directory", async () => {
  await runScenario(String.raw`
    const value = 'line one\n"; $(touch injected); ' + String.fromCharCode(96) + 'touch injected' + String.fromCharCode(96) + ' $& {{OTHER}} ' + '$' + '{context.hidden}';
    const created = await read(await post("/templates/pipelines", {
      ...simple, id: "literal-script", variables: [{ name: "VALUE" }],
      steps: [{ id: "write", name: "Write literal value", type: "script", commandOrPrompt: 'printf "%s" "$FLYWHEEL_TEMPLATE_VALUE" > result.txt\npwd > cwd.txt' },
        { id: "verify", name: "Read previous result", type: "script", commandOrPrompt: "cat result.txt" }],
    }), 201);
    const prepared = await read(await prepare(created.id, { name: "Prepared script", variables: { VALUE: value } }), 200);
    assert.equal(prepared.templateId, created.id);
    assert.equal(prepared.templateVersion, "1.0.0");
    assert.equal(p.listPipelines({}).total, 0);
    assert.equal(sqlite.query("SELECT COUNT(*) AS count FROM agents").get().count, 0);
    assert.equal(existsSync(join(directory, "result.txt")), false);
    const saved = await read(await post("/pipelines", prepared.definition), 201);
    assert.equal(saved.name, "Prepared script");
    assert.equal(existsSync(join(directory, "result.txt")), false);
    const started = await read(await post("/pipelines/" + saved.id + "/run", {}), 201);
    const run = await finish(started.id);
    assert.equal(readFileSync(join(directory, "result.txt"), "utf8"), value);
    assert.equal(readFileSync(join(directory, "cwd.txt"), "utf8").trim(), directory);
    assert.equal(existsSync(join(directory, "injected")), false);
    assert.equal(run.context.step_verify_output.stdout, value);
    assert.equal(sent.length, 0);
  `);
}, 20_000);

test("prepared agent prompts preserve supplied placeholder text through real managed-agent dispatch", async () => {
  await runScenario(String.raw`
    const value = '$& {{OTHER}} ' + '$' + '{context.hidden}\nKeep this literal.';
    const created = t.createPipelineTemplate({ ...simple, id: "literal-agent", variables: [{ name: "VALUE" }, { name: "OTHER", defaultValue: "must not expand" }],
      steps: [{ id: "task", name: "Prompt", type: "agent", commandOrPrompt: "Review {{VALUE}} carefully." }] });
    const preview = t.instantiatePipelineTemplate(created.id, { VALUE: value });
    assert.equal(preview.resolvedSteps[0].commandOrPrompt, "Review " + value + " carefully.");
    const { definition } = await read(await prepare(created.id, { variables: { VALUE: value }, workspaceId: "template-workspace" }), 200);
    assert.equal(definition.steps[0].config.config.workspaceId, "template-workspace");
    assert.equal(definition.steps[0].config.config.waitForCompletion, true);
    assert.equal(sent.length, 0);
    const saved = await read(await post("/pipelines", definition), 201);
    const started = await read(await post("/pipelines/" + saved.id + "/run", { params: { hidden: "MUST NOT EXPAND" } }), 201);
    await finish(started.id);
    assert.deepEqual(sent, ["Review " + value + " carefully."]);
  `);
}, 20_000);

test("custom template import and export survive fresh gateway processes", async () => {
  const directory = mkdtempSync(
    join(tmpdir(), "flywheel-pipeline-template-db-"),
  );
  const database = join(directory, "templates.db");
  await runScenario(
    `
    const created = await post("/templates/pipelines", { ...simple, id: "shared-template", version: "2.3.0" });
    await read(created, 201);
    assert.equal(created.headers.get("location"), "/templates/pipelines/shared-template");
  `,
    database,
  );
  await runScenario(
    `
    const shared = await read(await app.request("/templates/pipelines/shared-template", { headers }), 200);
    assert.equal(shared.version, "2.3.0");
    assert.equal(shared.builtIn, false);
    const exported = await read(await app.request("/templates/pipelines/shared-template/export", { headers }), 200);
    const imported = await read(await post("/templates/pipelines/import", { ...exported, id: "shared-copy" }), 201);
    assert.deepEqual(imported.steps, shared.steps);
    assert.equal(imported.version, shared.version);
    assert.equal(t.listPipelineTemplates("custom").length, 2);
  `,
    database,
  );
  await runScenario(
    `
    assert.equal(t.getPipelineTemplate("shared-copy").version, "2.3.0");
    assert.equal(t.listPipelineTemplates("custom").length, 2);
  `,
    database,
  );
}, 30_000);

test("template catalog reads stay isolated and duplicate writes cannot overwrite shared or built-in definitions", async () => {
  await runScenario(`
    const created = t.createPipelineTemplate({ ...simple, id: "immutable-template" });
    created.steps[0].commandOrPrompt = "changed";
    t.listPipelineTemplates("custom")[0].name = "changed";
    assert.equal(t.getPipelineTemplate(created.id).steps[0].commandOrPrompt, "printf ready");
    assert.equal(t.getPipelineTemplate(created.id).name, simple.name);
    await read(await post("/templates/pipelines", { ...simple, id: created.id }), 409);
    await read(await post("/templates/pipelines/import", { ...simple, id: "tpl_pipe_build_test_deploy" }), 409);
    const fresh = { ...t.getPipelineTemplate(created.id), name: "Peer update" };
    kvSet("pipeline_templates", created.id, fresh, { required: true });
    assert.equal(t.getPipelineTemplate(created.id).name, "Peer update");
    assert.equal(t.listPipelineTemplates("custom")[0].name, "Peer update");
    assert.equal(t.getPipelineTemplate("tpl_pipe_build_test_deploy").builtIn, true);
  `);
}, 20_000);

test("preparation rejects missing variables, unsupported execution descriptions, unsafe legacy scripts and invalid directories", async () => {
  await runScenario(String.raw`
    t.createPipelineTemplate({ ...simple, id: "required", variables: [{ name: "VALUE" }] });
    for (const variables of [{}, { VALUE: "" }, { VALUE: "ok", UNKNOWN: "x" }, { VALUE: 42 }, { VALUE: "bad\0value" }]) {
      await read(await prepare("required", { variables }), 400);
    }
    for (const workingDirectory of ["relative", directory + "/missing", process.cwd() + "/package.json"]) {
      await read(await prepare("required", { workingDirectory, variables: { VALUE: "ok" } }), 400);
    }
    await read(await prepare("required", { variables: { VALUE: "ok" }, extra: true }), 400);
    await read(await prepare("missing-template"), 404);
    for (const type of ["conditional", "approval", "parallel"]) {
      const template = t.createPipelineTemplate({ ...simple, steps: [{ id: "legacy", name: "Legacy", type, commandOrPrompt: "Description only" }] });
      await read(await prepare(template.id), 422);
    }
    const unsafe = t.createPipelineTemplate({ ...simple, variables: [{ name: "VALUE" }], steps: [{ id: "legacy", name: "Legacy", type: "script", commandOrPrompt: "echo {{VALUE}}" }] });
    await read(await prepare(unsafe.id, { variables: { VALUE: "hello" } }), 422);
    const undeclared = t.createPipelineTemplate({ ...simple, steps: [{ id: "unknown", name: "Unknown", type: "script", commandOrPrompt: 'printf "%s" "$FLYWHEEL_TEMPLATE_MISSING"' }] });
    await read(await prepare(undeclared.id), 400);
    assert.equal(p.listPipelines({}).total, 0);
    assert.equal(sent.length, 0);
  `);
}, 20_000);

test("template HTTP boundaries reject malformed definitions and authentication without creating work", async () => {
  await runScenario(`
    for (const variables of [[{ name: "VALUE" }, { name: "value" }], [{ name: "__proto__" }], [{ name: "BAD-NAME" }]]) {
      await read(await post("/templates/pipelines", { ...simple, variables }), 400);
    }
    await read(await post("/templates/pipelines", { ...simple, steps: [simple.steps[0], simple.steps[0]] }), 400);
    await read(await post("/templates/pipelines", simple, false), 401);
    await read(await post("/templates/pipelines/tpl_pipe_test_and_typecheck/prepare", { workingDirectory: directory }, false), 401);
    for (const action of ["prepare", "instantiate"]) {
      await read(await app.request("/templates/pipelines/tpl_pipe_test_and_typecheck/" + action, { method: "POST", headers, body: "{" }), 400);
    }
    await read(await post("/templates/pipelines/missing/instantiate", {}), 404);
    assert.equal(t.listPipelineTemplates("custom").length, 0);
    assert.equal(p.listPipelines({}).total, 0);
    assert.equal(sent.length, 0);
  `);
}, 20_000);

test("template persistence failures never report a successful create or import", async () => {
  await runScenario(`
    t.listPipelineTemplates();
    sqlite.exec("CREATE TEMP TRIGGER reject_template_write BEFORE INSERT ON gateway_kv_store WHEN NEW.namespace = 'pipeline_templates' BEGIN SELECT RAISE(FAIL, 'fixture storage unavailable'); END");
    for (const path of ["/templates/pipelines", "/templates/pipelines/import"]) {
      await read(await post(path, { ...simple, id: "failed-write" }), 500);
      assert.equal(t.getPipelineTemplate("failed-write"), undefined);
    }
  `);
}, 20_000);
