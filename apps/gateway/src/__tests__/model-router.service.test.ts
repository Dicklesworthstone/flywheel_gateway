/**
 * Durable routing selection, isolation, and admission tests (bd-3gwij).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { sqlite } from "../db";
import type { AuthContext } from "../middleware/auth";
import { routing } from "../routes/routing";
import {
  clearModelRouterForTesting,
  createRoutingPolicy,
  evaluateModelRouting,
  getRoutingPolicy,
  isModelInCooldown,
  lintRoutingPolicy,
  listRoutingDecisions,
  listRoutingPolicies,
  listRoutingPolicyVersions,
  type ProductionRoutingRequest,
  RoutingSelectionError,
  recordModelCooldown,
  recordRoutingOutcome,
  revertRoutingPolicy,
  selectModelForNewAgent,
  simulateRoutingPolicyWhatIf,
  updateRoutingPolicy,
} from "../services/model-router.service";

const app = new Hono<{ Variables: { auth?: AuthContext } }>();
app.use("*", async (context, next) => {
  context.set("auth", {
    isAdmin: true,
    userId: "routing-reviewer",
    workspaceIds: [],
  });
  await next();
});
app.route("/routing", routing);

const request: ProductionRoutingRequest = {
  agentId: "agent-routing",
  workspaceId: "workspace-a",
  defaultProvider: "anthropic",
  defaultModel: "default-model",
};
const available = async () => ({ available: true });

describe("Durable model routing", () => {
  beforeEach(() => clearModelRouterForTesting());
  afterEach(() => clearModelRouterForTesting());

  test("uses priority, authoritative workspace/task/tags, and explicit bypass", async () => {
    createRoutingPolicy({
      name: "general",
      priority: 200,
      route: { preferred: [{ provider: "openai", model: "general-model" }] },
    });
    createRoutingPolicy({
      name: "workspace-code",
      priority: 10,
      match: {
        workspaceId: "workspace-a",
        taskType: "code_edit",
        agentTags: { team: "platform" },
        bypassAgentIds: ["bypassed"],
      },
      route: { preferred: [{ provider: "anthropic", model: "code-model" }] },
    });
    const selected = await selectModelForNewAgent(
      {
        ...request,
        taskType: "code_edit",
        agentTags: { team: "platform" },
      },
      available,
    );
    expect(selected.policyName).toBe("workspace-code");
    expect(selected.model).toBe("code-model");
    expect(selected.request.workspaceId).toBe("workspace-a");
    for (const override of [
      { workspaceId: "another-workspace" },
      { taskType: "triage" },
      { agentTags: { team: "another-team" } },
      { agentId: "bypassed" },
    ]) {
      const fallback = await selectModelForNewAgent(
        {
          ...request,
          taskType: "code_edit",
          agentTags: { team: "platform" },
          ...override,
        },
        available,
      );
      expect(fallback.policyName).toBe("general");
    }
  });

  test("unknown headroom does not satisfy a headroom predicate", async () => {
    createRoutingPolicy({
      name: "needs-headroom",
      match: { minContextHeadroom: 80 },
      route: { preferred: [{ provider: "anthropic", model: "large-context" }] },
    });
    expect(
      (await selectModelForNewAgent(request, available)).policyId,
    ).toBeNull();
    expect(
      (
        await selectModelForNewAgent(
          {
            ...request,
            contextHeadroomPercent: 90,
          },
          available,
        )
      ).model,
    ).toBe("large-context");
  });

  test("skips unknown and excessive constraints, zero weight, pins, and unavailable backends", async () => {
    createRoutingPolicy({
      name: "eligible-only",
      route: {
        preferred: [
          {
            provider: "anthropic",
            model: "unknown-cost",
            estimatedP95LatencyMs: 10,
          },
          {
            provider: "anthropic",
            model: "unknown-latency",
            estimatedCostPer1kTokens: 0.001,
          },
          {
            provider: "anthropic",
            model: "too-costly",
            estimatedCostPer1kTokens: 1,
            estimatedP95LatencyMs: 10,
          },
          {
            provider: "anthropic",
            model: "zero-weight",
            weight: 0,
            estimatedCostPer1kTokens: 0.001,
            estimatedP95LatencyMs: 10,
          },
          {
            provider: "openai",
            model: "wrong-provider",
            estimatedCostPer1kTokens: 0.001,
            estimatedP95LatencyMs: 10,
          },
          {
            provider: "anthropic",
            model: "unavailable",
            estimatedCostPer1kTokens: 0.001,
            estimatedP95LatencyMs: 10,
          },
          {
            provider: "anthropic",
            model: "eligible",
            estimatedCostPer1kTokens: 0.001,
            estimatedP95LatencyMs: 10,
          },
        ],
        maxCostPer1kTokens: 0.01,
        maxP95LatencyMs: 100,
      },
    });
    const checked: string[] = [];
    const decision = await selectModelForNewAgent(
      {
        ...request,
        pins: { provider: "anthropic" },
      },
      async (candidate) => {
        checked.push(candidate.model);
        return {
          available: candidate.model === "eligible",
          reason: "fixture backend is offline",
        };
      },
    );
    expect(checked).toEqual(["unavailable", "eligible"]);
    expect(decision.model).toBe("eligible");
    expect(decision.failoverCount).toBe(0);
    expect(decision.steps.map((step) => step.outcome)).toEqual([
      "skipped_constraint",
      "skipped_constraint",
      "skipped_constraint",
      "skipped_constraint",
      "skipped_pin",
      "skipped_unavailable",
      "selected",
    ]);
  });

  test("a matched exhausted policy fails before execution and durably records no selection", async () => {
    createRoutingPolicy({
      name: "unknown-price",
      route: {
        preferred: [{ provider: "anthropic", model: "unknown" }],
        maxCostPer1kTokens: 0.01,
      },
    });
    let checks = 0;
    await expect(
      selectModelForNewAgent(request, async () => {
        checks++;
        return { available: true };
      }),
    ).rejects.toBeInstanceOf(RoutingSelectionError);
    expect(checks).toBe(0);
    const decision = listRoutingDecisions({ purpose: "execution" })[0]!;
    expect(decision.status).toBe("no_eligible_model");
    expect(decision.provider).toBeNull();
    expect(decision.model).toBeNull();
    expect(decision.steps.some((step) => step.outcome === "selected")).toBe(
      false,
    );
    expect(decision.error).toContain("unknown-price");
  });

  test("does not fall back to a default model when all compatible backends fail", async () => {
    createRoutingPolicy({
      name: "unavailable",
      route: {
        preferred: [
          { provider: "anthropic", model: "first" },
          { provider: "openai", model: "second" },
        ],
      },
    });
    await expect(
      selectModelForNewAgent(request, async () => {
        throw new Error("health transport unavailable");
      }),
    ).rejects.toBeInstanceOf(RoutingSelectionError);
    expect(
      listRoutingDecisions()[0]?.steps.every(
        (step) => step.outcome === "skipped_unavailable",
      ),
    ).toBe(true);
  });

  test("previews do not change live cooldowns and production rejects simulation inputs", async () => {
    createRoutingPolicy({
      name: "preview-only",
      route: {
        preferred: [
          { provider: "anthropic", model: "primary" },
          { provider: "openai", model: "secondary" },
        ],
      },
    });
    const now = Date.now();
    const preview = await evaluateModelRouting(
      {
        ...request,
        simulatedErrors: [
          { provider: "anthropic", model: "primary", errorType: "rate_limit" },
        ],
      },
      now,
    );
    expect(preview.purpose).toBe("preview");
    expect(preview.status).toBe("preview");
    expect(preview.model).toBe("secondary");
    expect(preview.failoverCount).toBe(1);
    expect(isModelInCooldown("anthropic", "primary", now)).toBe(false);
    expect((await selectModelForNewAgent(request, available, now)).model).toBe(
      "primary",
    );
    await expect(
      selectModelForNewAgent(
        {
          ...request,
          simulatedErrors: [],
        } as ProductionRoutingRequest,
        available,
      ),
    ).rejects.toThrow();
    expect(listRoutingDecisions({ purpose: "execution" })).toHaveLength(1);
    expect(listRoutingDecisions({ purpose: "preview" })).toHaveLength(1);
    recordModelCooldown("anthropic", "primary", 5, now);
    expect(
      (await selectModelForNewAgent(request, available, now + 60_000)).model,
    ).toBe("secondary");
    expect(
      (await selectModelForNewAgent(request, available, now + 301_000)).model,
    ).toBe("primary");
  });

  test("preserves the recommendation separately from durable cost-approved execution", async () => {
    createRoutingPolicy({
      name: "cost-adjustable",
      route: {
        preferred: [
          { provider: "anthropic", model: "large" },
          { provider: "anthropic", model: "small" },
        ],
      },
    });
    const decision = await selectModelForNewAgent(request, available);
    expect(decision.model).toBe("large");
    expect(() =>
      recordRoutingOutcome(decision.id, { status: "spawned" }),
    ).toThrow("admission must be durable");
    recordRoutingOutcome(decision.id, {
      status: "admitted",
      effective: { provider: "anthropic", model: "small", driver: "sdk" },
    });
    recordRoutingOutcome(decision.id, { status: "spawned" });
    const saved = listRoutingDecisions({ agentId: request.agentId })[0]!;
    expect(saved.model).toBe("large");
    expect(saved.effective).toEqual({
      provider: "anthropic",
      model: "small",
      driver: "sdk",
    });
    expect(saved.status).toBe("spawned");
    expect(() =>
      recordRoutingOutcome(decision.id, {
        status: "failed",
        error: "late overwrite",
      }),
    ).toThrow("already terminal");
  });

  test("rejects a policy disabled while backend availability is awaiting", async () => {
    const policy = createRoutingPolicy({
      name: "concurrent-policy",
      route: { preferred: [{ provider: "anthropic", model: "chosen" }] },
    });
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const selecting = selectModelForNewAgent(request, async () => {
      entered();
      await gate;
      return { available: true };
    });
    await started;
    updateRoutingPolicy(policy.id, { enabled: false });
    release();
    const decision = await selecting;
    expect(decision.policyVersion).toBe(1);
    expect(() =>
      recordRoutingOutcome(decision.id, {
        status: "admitted",
        effective: { provider: "anthropic", model: "chosen", driver: "sdk" },
      }),
    ).toThrow("Routing policy changed during admission");
    recordRoutingOutcome(decision.id, {
      status: "failed",
      error: "policy changed before execution",
    });
    expect(listRoutingDecisions()[0]?.status).toBe("failed");
  });

  test("rejects an old default selection when a policy starts matching before admission", async () => {
    const decision = await selectModelForNewAgent(request, available);
    expect(decision.policyId).toBeNull();
    createRoutingPolicy({
      name: "new-policy",
      match: { workspaceId: request.workspaceId },
      route: {
        preferred: [{ provider: "anthropic", model: "policy-required" }],
      },
    });
    expect(() =>
      recordRoutingOutcome(decision.id, {
        status: "admitted",
        effective: {
          provider: "anthropic",
          model: "default-model",
          driver: "sdk",
        },
      }),
    ).toThrow("Routing policy changed during admission");
    expect(listRoutingDecisions()[0]?.status).toBe("selected");
  });

  test("cost adjustment cannot override pins or leave the matched policy", async () => {
    createRoutingPolicy({
      name: "pinned",
      route: {
        preferred: [
          { provider: "anthropic", model: "large" },
          { provider: "anthropic", model: "small" },
        ],
      },
    });
    const pinned = await selectModelForNewAgent(
      {
        ...request,
        pins: { provider: "anthropic", model: "large", driver: "sdk" },
      },
      available,
    );
    expect(() =>
      recordRoutingOutcome(pinned.id, {
        status: "admitted",
        effective: { provider: "anthropic", model: "small", driver: "sdk" },
      }),
    ).toThrow("explicit routing pin");
    recordRoutingOutcome(pinned.id, {
      status: "failed",
      error: "cost policy requires unpinning",
    });
    expect(listRoutingDecisions({ agentId: request.agentId })[0]?.status).toBe(
      "failed",
    );
    const unpinned = await selectModelForNewAgent(
      { ...request, agentId: "unpinned" },
      available,
    );
    expect(() =>
      recordRoutingOutcome(unpinned.id, {
        status: "admitted",
        effective: {
          provider: "google",
          model: "outside-policy",
          driver: "ntm",
        },
      }),
    ).toThrow("does not satisfy");
  });

  test("policy versions are durable snapshots and history failure rolls back the current policy", () => {
    const created = createRoutingPolicy({
      name: "versions",
      priority: 100,
      route: { preferred: [{ provider: "anthropic", model: "first" }] },
    });
    created.route.preferred[0]!.model = "mutated-return-value";
    expect(getRoutingPolicy(created.id)?.route.preferred[0]?.model).toBe(
      "first",
    );
    expect(updateRoutingPolicy(created.id, { priority: 10 })?.version).toBe(2);
    expect(revertRoutingPolicy(created.id, 1)?.version).toBe(3);
    expect(
      listRoutingPolicyVersions(created.id).map((policy) => policy.priority),
    ).toEqual([100, 10, 100]);
    sqlite.exec(
      "CREATE TEMP TRIGGER IF NOT EXISTS reject_routing_test_history " +
        "BEFORE INSERT ON model_routing_policy_versions " +
        "WHEN json_extract(NEW.policy_json, '$.name') = 'reject-history' " +
        "BEGIN SELECT RAISE(ABORT, 'history write unavailable'); END;",
    );
    expect(() =>
      createRoutingPolicy({
        name: "reject-history",
        route: { preferred: [{ provider: "anthropic", model: "test" }] },
      }),
    ).toThrow("history write unavailable");
    expect(listRoutingPolicies().map((policy) => policy.name)).toEqual([
      "versions",
    ]);
  });

  test("lints unknown constraints and reports unroutable what-if samples", () => {
    const policy = {
      name: "unknown-latency",
      route: {
        preferred: [{ provider: "anthropic" as const, model: "unknown" }],
        maxP95LatencyMs: 100,
      },
    };
    expect(lintRoutingPolicy(policy).valid).toBe(false);
    const simulation = simulateRoutingPolicyWhatIf(policy, [{}, {}]);
    expect(simulation.matchedRequests).toBe(2);
    expect(simulation.unroutableRequests).toBe(2);
    expect(simulation.modelDistribution).toEqual({});
    const routed = simulateRoutingPolicyWhatIf(
      {
        name: "triage",
        match: { taskType: "triage" },
        route: {
          preferred: [
            {
              provider: "google",
              model: "fast",
              estimatedCostPer1kTokens: 0.001,
              estimatedP95LatencyMs: 250,
            },
          ],
        },
      },
      [{ taskType: "triage" }, { taskType: "triage" }, { taskType: "other" }],
    );
    expect(routed.totalRequests).toBe(3);
    expect(routed.matchedRequests).toBe(2);
    expect(routed.modelDistribution["google:fast"]).toBe(2);
  });

  test("REST exposes version history, explicit preview traces, and exhausted-policy conflicts", async () => {
    const created = await app.request("/routing/policies", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "rest-policy",
        match: { workspaceId: "workspace-a" },
        route: { preferred: [{ provider: "anthropic", model: "rest-model" }] },
      }),
    });
    expect(created.status).toBe(201);
    const body = (await created.json()) as { data: { id: string } };
    const updated = await app.request("/routing/policies/" + body.data.id, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ priority: 20 }),
    });
    expect(updated.status).toBe(200);
    expect(getRoutingPolicy(body.data.id)).toMatchObject({
      name: "rest-policy",
      priority: 20,
      enabled: true,
      match: { workspaceId: "workspace-a" },
      route: { preferred: [{ provider: "anthropic", model: "rest-model" }] },
    });
    expect(
      (await app.request("/routing/policies/" + body.data.id + "/versions"))
        .status,
    ).toBe(200);
    const preview = await app.request("/routing/evaluate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
    });
    expect(preview.status).toBe(200);
    expect(
      ((await preview.json()) as { data: { purpose: string } }).data.purpose,
    ).toBe("preview");
    expect(
      listRoutingDecisions({ agentId: request.agentId, purpose: "execution" }),
    ).toHaveLength(0);
    recordModelCooldown("anthropic", "rest-model", 5);
    const blocked = await app.request("/routing/evaluate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
    });
    expect(blocked.status).toBe(409);
    const invalid = await app.request("/routing/policies/" + body.data.id, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: "yes" }),
    });
    expect(invalid.status).toBe(400);
    expect(getRoutingPolicy(body.data.id)?.version).toBe(2);
    const replacement = {
      name: "rest-updated",
      priority: 0,
      enabled: false,
      match: { taskType: "triage" },
      route: { preferred: [{ provider: "anthropic", model: "replacement" }] },
      failover: { maxAttempts: 1, onErrors: ["timeout"], cooldownMinutes: 1 },
    };
    const replaced = await app.request("/routing/policies/" + body.data.id, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(replacement),
    });
    expect(replaced.status).toBe(200);
    expect(getRoutingPolicy(body.data.id)).toMatchObject({
      ...replacement,
      version: 3,
    });
  });
});

test("policies, history, cooldowns, and execution outcomes survive an actual process restart", async () => {
  const directory = mkdtempSync(join(tmpdir(), "flywheel-routing-durable-"));
  const database = join(directory, "gateway.db");
  const moduleUrl = new URL(
    "../services/model-router.service.ts",
    import.meta.url,
  ).href;
  const run = async (scenario: string) => {
    const child = Bun.spawn(
      [
        process.execPath,
        "--smol",
        "--eval",
        "import assert from 'node:assert/strict'; " +
          "const router = await import(" +
          JSON.stringify(moduleUrl) +
          "); " +
          scenario,
      ],
      {
        cwd: fileURLToPath(new URL("../../../../", import.meta.url)),
        env: {
          ...process.env,
          NODE_ENV: "test",
          LOG_LEVEL: "silent",
          DB_FILE_NAME: database,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(code).toBe(0);
    expect(stderr).toBe("");
    return stdout.trim();
  };
  const policyId = await run(
    "const policy = router.createRoutingPolicy({name:'persisted',priority:100," +
      "route:{preferred:[{provider:'anthropic',model:'persisted-model'}]}});" +
      "router.updateRoutingPolicy(policy.id,{priority:5});" +
      "const decision = await router.selectModelForNewAgent({" +
      "agentId:'persistent-agent',workspaceId:'workspace',defaultProvider:'anthropic'," +
      "defaultModel:'fallback'},async()=>({available:true}));" +
      "router.recordRoutingOutcome(decision.id,{status:'admitted'," +
      "effective:{provider:'anthropic',model:'persisted-model',driver:'sdk'}});" +
      "router.recordRoutingOutcome(decision.id,{status:'spawned'});" +
      "router.recordModelCooldown('anthropic','persisted-model',10);" +
      "console.log(policy.id);",
  );
  expect(policyId).toStartWith("mrp_");
  const restored = await run(
    "const id = " +
      JSON.stringify(policyId) +
      ";" +
      "assert.equal(router.getRoutingPolicy(id).priority,5);" +
      "assert.deepEqual(router.listRoutingPolicyVersions(id).map(p=>p.version),[1,2]);" +
      "assert.equal(router.listRoutingDecisions({agentId:'persistent-agent'})[0].status,'spawned');" +
      "assert.equal(router.isModelInCooldown('anthropic','persisted-model'),true);" +
      "const reverted=router.revertRoutingPolicy(id,1);" +
      "assert.equal(reverted.version,3);assert.equal(reverted.priority,100);" +
      "console.log('restored');",
  );
  expect(restored).toBe("restored");
});
