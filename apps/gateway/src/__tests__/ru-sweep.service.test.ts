import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const scenarios = [
  "review",
  "apply",
  "skipped",
  "cancel-analysis",
  "cancel-execution",
  "cancel-force",
  "deadline",
  "malformed-plan",
  "execution-failure",
  "noisy-process",
  "dry-run",
  "auth",
  "dcg-boundary",
] as const;
type Scenario = (typeof scenarios)[number];

async function exerciseDcgBoundary(): Promise<void> {
  const integration = await import("../services/dcg-ru-integration.service");
  const pending = await import("../services/dcg-pending.service");
  const directory = mkdtempSync(join(tmpdir(), "flywheel-dcg-boundary-"));
  const executable = join(directory, "dcg");
  await Bun.write(
    executable,
    [
      "#!" + process.execPath,
      'import assert from "node:assert/strict";',
      "const args = process.argv.slice(2);",
      'assert.deepEqual(args.slice(0, 4), ["test", "--format", "json", "--"]);',
      'const mode = process.env.FLYWHEEL_DCG_TEST_MODE;',
      'if (mode === "invalid") { process.stdout.write("{"); process.exit(0); }',
      'const decision = mode === "allow" ? "allow" : "deny";',
      'console.log(JSON.stringify({ schema_version: 1, command: args[4], decision }));',
      'process.exit(decision === "allow" ? 0 : 1);',
    ].join("\n"),
  );
  chmodSync(executable, 0o755);
  process.env["PATH"] = directory;

  for (const mode of ["allow", "deny", "invalid"]) {
    process.env["FLYWHEEL_DCG_TEST_MODE"] = mode;
    const result = await integration.executeActionWithDCG(
      "session", "plan", 0, { type: "shell", command: "echo guarded" },
    );
    assert.equal(result.success, false);
    assert.equal(result.blockedByDCG, mode !== "allow");
    if (mode === "allow") assert.match(result.error ?? "", /no command was executed/);
  }

  const exception = await pending.createPendingException({
    command: "echo approved",
    pack: "core.git",
    ruleId: "core.git:example",
    reason: "Reviewable test command",
    severity: "high",
  });
  await pending.approvePendingException(exception.shortCode, "reviewer");
  const approvedResult = await integration.executeActionWithDCG(
    "session", "plan", 1, { type: "shell", command: "echo approved" },
  );
  assert.equal(approvedResult.success, false);
  assert.equal(approvedResult.blockedByDCG, false);
  const unchanged = await pending.getPendingException(exception.shortCode);
  assert.equal(unchanged?.status, "approved");
  assert.equal(unchanged?.executedAt, undefined);

  process.env["PATH"] = mkdtempSync(join(tmpdir(), "flywheel-no-dcg-"));
  const unavailable = await integration.executeActionWithDCG(
    "session", "plan", 2, { type: "shell", command: "echo unchecked" },
  );
  assert.equal(unavailable.success, false);
  assert.equal(unavailable.blockedByDCG, true);
  assert.match(unavailable.blockDetails?.reason ?? "", /could not complete/);
}

async function exerciseSweep(scenario: Scenario): Promise<void> {
  if (scenario === "dcg-boundary") return exerciseDcgBoundary();

  // Real migrations and service instances run in a separate process, isolated
  // from the module mocks used by the rest of the gateway test suite.
  const { db, fleetRepos } = await import("../db");
  const sweep = await import("../services/ru-sweep.service");
  const directory = mkdtempSync(join(tmpdir(), "flywheel-ru-test-"));
  const callsFile = join(directory, "calls.jsonl");
  const lateMarker = join(directory, "late-write");
  const cleanupMarker = join(directory, "term-cleanup");
  await Bun.write(callsFile, "");
  process.env["PATH"] = `${directory}:${process.env["PATH"] ?? ""}`;
  process.env["RU_TEST_CALLS"] = callsFile;
  process.env["RU_TEST_LATE_MARKER"] = lateMarker;
  process.env["RU_TEST_CLEANUP_MARKER"] = cleanupMarker;
  process.env["FLYWHEEL_RU_STATE_DIR"] = join(directory, "state");
  process.env["GIT_DIR"] = join(directory, "unrelated-git-dir");
  process.env["GIT_SSH_COMMAND"] = "gateway-test-ssh";

  const executable = join(directory, "ru");
  await Bun.write(
    executable,
    [
      `#!${process.execPath}`,
      'import assert from "node:assert/strict";',
      'import { appendFileSync, mkdirSync, readdirSync, readFileSync, existsSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      "const args = process.argv.slice(2);",
      'assert.equal(args.shift(), "agent-sweep");',
      'assert.ok(args.every(arg => arg === "--json" || /^--execution-mode=(plan|apply)$/.test(arg) || /^--parallel=1$/.test(arg) || /^--phase[123]-timeout=[1-9][0-9]*$/.test(arg)), "Unsupported RU argument: " + args.join(" "));',
      'const mode = args.find(arg => arg.startsWith("--execution-mode="))?.split("=")[1];',
      'assert.ok(mode === "plan" || mode === "apply");',
      "const configDir = process.env.RU_CONFIG_DIR;",
      'assert.deepEqual(readdirSync(join(configDir, "repos.d")), ["gateway.txt"]);',
      'const spec = readFileSync(join(configDir, "repos.d", "gateway.txt"), "utf8").trim();',
      'const parts = spec.split(" as ");',
      "assert.equal(parts.length, 2);",
      "const [repo, name] = parts;",
      'assert.ok(existsSync(join(process.env.RU_PROJECTS_DIR, name, ".git")));',
      'assert.equal(process.env.RU_LAYOUT, "flat");',
      "assert.equal(process.env.GIT_DIR, undefined);",
      'assert.equal(process.env.GIT_SSH_COMMAND, "gateway-test-ssh");',
      'const record = (value) => appendFileSync(process.env.RU_TEST_CALLS, JSON.stringify(value) + "\\n");',
      "record({ mode, repo, args, configDir, stateDir: process.env.RU_STATE_DIR });",
      'if (process.env.RU_TEST_STDERR === "1") await new Promise((resolve, reject) => process.stderr.write("x".repeat(1024 * 1024), (error) => error ? reject(error) : resolve()));',
      "if (mode === process.env.RU_TEST_HANG_MODE) {",
      '  process.on("SIGTERM", () => { if (process.env.RU_TEST_IGNORE_TERM === "1") return; writeFileSync(process.env.RU_TEST_CLEANUP_MARKER, "cleaned"); process.exit(0); });',
      "  const child = Bun.spawn([process.execPath, \"--eval\", \"if (process.env.RU_TEST_IGNORE_TERM === '1') process.on('SIGTERM', () => {}); await Bun.sleep(process.env.RU_TEST_IGNORE_TERM === '1' ? 4000 : 300); await Bun.write(process.env.RU_TEST_LATE_MARKER, 'late');\"], { env: process.env, stdout: \"inherit\", stderr: \"inherit\" });",
      "  record({ descendant: child.pid });",
      "  await Bun.sleep(10000);",
      "}",
      'if (process.env.RU_TEST_NO_CHANGES === "1") { console.log(JSON.stringify({status:"success",message:"No repositories with uncommitted changes",repos_processed:0})); process.exit(0); }',
      "const runId = `${Date.now()}-${process.pid}`;",
      'const artifacts = join(process.env.RU_STATE_DIR, "agent-sweep", "runs", runId);',
      "mkdirSync(join(artifacts, name), { recursive: true });",
      'const plan = { commits: [{ message: "Commit reviewed changes", files: ["source.ts"], source: "worktree" }], push: false };',
      'writeFileSync(join(artifacts, name, "commit_plan.json"), process.env.RU_TEST_BAD_PLAN === "1" ? "invalid plan" : JSON.stringify(plan));',
      'const failed = process.env.RU_TEST_FAIL_EXECUTION === "1";',
      'console.log(JSON.stringify({run_id:runId,artifacts_dir:artifacts,summary:{total:1,succeeded:failed?0:1,failed:failed?1:0,skipped:0},repos:[{name:spec,status:failed?"failed":"success",error:failed?"Commit execution failed":""}]}));',
      "if (failed) process.exit(1);",
    ].join("\n"),
  );
  chmodSync(executable, 0o755);

  for (const name of ["first", "second"]) {
    const localPath = join(directory, "checkouts", name);
    mkdirSync(join(localPath, ".git"), { recursive: true });
    await db.insert(fleetRepos).values({
      id: name,
      owner: "test",
      name,
      fullName: `test/${name}`,
      url: `https://example.invalid/test/${name}`,
      localPath,
      isCloned: true,
      addedAt: new Date(),
    });
  }

  const calls = async (): Promise<
    Array<{
      mode?: string;
      repo?: string;
      descendant?: number;
      args?: string[];
      configDir?: string;
      stateDir?: string;
    }>
  > =>
    (await Bun.file(callsFile).text())
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));

  async function waitFor(
    predicate: () => Promise<boolean>,
    description: string,
  ): Promise<void> {
    const deadline = Date.now() + 6_000;
    while (!(await predicate())) {
      assert.ok(Date.now() < deadline, `Timed out: ${description}`);
      await Bun.sleep(5);
    }
  }

  async function waitForStatus(id: string, status: string) {
    try {
      await waitFor(
        async () => (await sweep.getSweepSession(id))?.status === status,
        `sweep ${id} to become ${status}`,
      );
    } catch (error) {
      const snapshot = await sweep.getSweepSession(id);
      if (
        snapshot &&
        ["pending", "running", "paused"].includes(snapshot.status)
      ) {
        await sweep.cancelSweepSession(id);
      }
      throw new Error(
        `Sweep did not reach ${status}: ${JSON.stringify({
          status: snapshot?.status,
          currentPhase: snapshot?.currentPhase,
          failed: snapshot?.reposFailed,
          planned: snapshot?.reposPlanned,
          executed: snapshot?.reposExecuted,
          logs: snapshot?.logs.slice(0, 8).map((log) => ({
            message: log.message,
            data: JSON.stringify(log.data).slice(0, 2_000),
          })),
          calls: await calls(),
        })}`,
        { cause: error },
      );
    }
    const session = await sweep.getSweepSession(id);
    assert.ok(session);
    return session;
  }

  if (scenario === "review") {
    const created = await sweep.startAgentSweep("operator", {
      targetRepos: ["first", "second"],
      phase1Timeout: 2,
    });
    assert.equal(created.status, "pending");
    assert.deepEqual(await calls(), []);

    const approvals = await Promise.allSettled([
      sweep.approveSweepSession(created.id, "reviewer"),
      sweep.approveSweepSession(created.id, "duplicate"),
    ]);
    assert.equal(
      approvals.filter((result) => result.status === "fulfilled").length,
      1,
    );
    const paused = await waitForStatus(created.id, "paused");
    assert.equal(paused.slbApprovedBy, "reviewer");
    assert.equal(paused.config?.phase1Timeout, 2);
    assert.equal(paused.plans.length, 2);
    assert.equal(paused.completedAt, null);
    const [approved, rejected] = paused.plans;
    assert.ok(approved && rejected);
    assert.match(paused.notes ?? "", /cannot apply a saved/);
    assert.equal(
      JSON.parse(approved.planJson).ru.commitPlan.commits[0].files[0],
      "source.ts",
    );
    await assert.rejects(
      sweep.approveSweepPlan(approved.id, "reviewer"),
      sweep.SweepCapabilityError,
    );
    assert.equal((await sweep.getSweepSession(created.id))?.status, "paused");
    assert.equal(
      (await calls()).filter((call) => call.mode === "apply").length,
      0,
    );
    assert.equal(
      (await sweep.getSweepPlan(approved.id))?.approvalStatus,
      "pending",
    );
    assert.equal((await sweep.getSweepPlan(approved.id))?.approvedBy, null);
    await sweep.rejectSweepPlan(rejected.id, "reviewer", "Do not execute");
    assert.equal((await sweep.getSweepSession(created.id))?.status, "paused");
    await sweep.rejectSweepPlan(approved.id, "reviewer", "Close preview");

    const complete = await waitForStatus(created.id, "completed");
    assert.equal(complete.reposAnalyzed, 2);
    assert.equal(complete.reposPlanned, 2);
    assert.equal(complete.reposExecuted, 0);
    assert.equal(complete.reposSkipped, 2);
    assert.equal(complete.reposFailed, 0);
    assert.equal(
      complete.plans.find((plan) => plan.id === rejected.id)?.executionStatus,
      "skipped",
    );
    const recorded = await calls();
    assert.equal(recorded.filter((call) => call.mode === "plan").length, 2);
    assert.equal(recorded.filter((call) => call.mode === "apply").length, 0);
    await assert.rejects(
      sweep.cancelSweepSession(created.id),
      sweep.SweepStateError,
    );
    await assert.rejects(
      sweep.approveSweepPlan(rejected.id, "late"),
      sweep.SweepStateError,
    );
    assert.equal(
      (await sweep.getSweepSession(created.id))?.status,
      "completed",
    );

    const pending = await sweep.startAgentSweep("operator", {
      targetRepos: ["first"],
    });
    await sweep.cancelSweepSession(pending.id);
    await sweep.cancelSweepSession(pending.id);
    await assert.rejects(
      sweep.approveSweepSession(pending.id, "late"),
      sweep.SweepStateError,
    );
    assert.deepEqual(await calls(), recorded);
  } else if (scenario === "apply") {
    const created = await sweep.startAgentSweep("operator", {
      targetRepos: ["first", "second"],
      autoApprove: true,
      parallelism: 2,
    });
    const complete = await waitForStatus(created.id, "completed");
    assert.equal(complete.reposAnalyzed, 2);
    assert.equal(complete.reposPlanned, 2);
    assert.equal(complete.reposExecuted, 2);
    assert.ok(
      complete.plans.every(
        (plan) =>
          plan.executionStatus === "completed" &&
          plan.approvalStatus === "auto_approved",
      ),
    );
    const firstRun = (await calls()).find((call) => call.repo === "test/first");
    assert.ok(firstRun);
    assert.equal(firstRun.mode, "apply");
    const second = await sweep.startAgentSweep("operator", {
      targetRepos: ["first"],
      autoApprove: true,
    });
    await waitForStatus(second.id, "completed");
    const secondRun = (await calls()).filter(
      (call) => call.repo === "test/first",
    )[1];
    assert.ok(secondRun);
    assert.equal(
      secondRun.stateDir,
      firstRun.stateDir,
      "RU lock and artifact state persist for each checkout",
    );
    assert.notEqual(
      secondRun.configDir,
      firstRun.configDir,
      "Each gateway session retains its exact configuration",
    );
    assert.equal(
      (await calls()).some((call) => call.args?.includes("--resume")),
      false,
    );
  } else if (scenario === "skipped") {
    process.env["RU_TEST_NO_CHANGES"] = "1";
    const created = await sweep.startAgentSweep("operator", {
      targetRepos: ["first"],
      autoApprove: true,
    });
    const complete = await waitForStatus(created.id, "completed");
    assert.equal(complete.reposSkipped, 1);
    assert.equal(complete.reposExecuted, 0);
    assert.equal(complete.plans.length, 0);
  } else if (
    scenario === "cancel-analysis" ||
    scenario === "cancel-execution" ||
    scenario === "cancel-force"
  ) {
    process.env["RU_TEST_HANG_MODE"] =
      scenario === "cancel-analysis" ? "plan" : "apply";
    process.env["RU_TEST_IGNORE_TERM"] = scenario === "cancel-force" ? "1" : "";
    const created = await sweep.startAgentSweep("operator", {
      targetRepos: ["first", "second"],
      autoApprove: true,
      dryRun: scenario === "cancel-analysis",
    });
    await waitFor(
      async () => (await calls()).some((call) => call.descendant !== undefined),
      "RU descendant",
    );
    await sweep.cancelSweepSession(created.id);
    const recorded = await calls();
    await Bun.sleep(scenario === "cancel-force" ? 2_500 : 400);
    const cancelled = await sweep.getSweepSession(created.id);
    assert.equal(cancelled?.status, "cancelled");
    assert.ok(cancelled?.completedAt);
    assert.deepEqual(
      await calls(),
      recorded,
      "No phases may start after cancellation",
    );
    assert.equal(
      await Bun.file(lateMarker).exists(),
      false,
      "Cancelled descendants must not keep working",
    );
    assert.equal(recorded.filter((call) => call.mode !== undefined).length, 1);
    assert.equal(
      await Bun.file(cleanupMarker).exists(),
      scenario !== "cancel-force",
      "Give RU's TERM trap a chance to clean up tmux sessions",
    );
  } else if (scenario === "deadline") {
    process.env["RU_TEST_HANG_MODE"] = "apply";
    const created = await sweep.startAgentSweep("operator", {
      targetRepos: ["first"],
      autoApprove: true,
      phase1Timeout: 0.05,
      phase2Timeout: 0.05,
      phase3Timeout: 0.05,
    });
    const failed = await waitForStatus(created.id, "failed");
    assert.equal(failed.reposFailed, 1);
    assert.equal(failed.reposPlanned, 0);
    assert.ok(
      failed.logs.some((log) => JSON.stringify(log.data).includes("timed out")),
    );
    await Bun.sleep(400);
    assert.equal(await Bun.file(lateMarker).exists(), false);
  } else if (
    scenario === "malformed-plan" ||
    scenario === "execution-failure"
  ) {
    process.env[
      scenario === "malformed-plan"
        ? "RU_TEST_BAD_PLAN"
        : "RU_TEST_FAIL_EXECUTION"
    ] = "1";
    const created = await sweep.startAgentSweep("operator", {
      targetRepos: ["first"],
      autoApprove: true,
    });
    const failed = await waitForStatus(created.id, "failed");
    assert.equal(failed.reposFailed, 1);
    assert.equal(failed.reposExecuted, 0);
    if (scenario === "malformed-plan") {
      assert.equal(failed.plans.length, 0);
      assert.equal(
        (await calls()).filter((call) => call.mode === "apply").length,
        1,
      );
    } else {
      assert.equal(failed.plans[0]?.executionStatus, "failed");
    }
  } else if (scenario === "noisy-process" || scenario === "dry-run") {
    if (scenario === "noisy-process") process.env["RU_TEST_STDERR"] = "1";
    const created = await sweep.startAgentSweep("operator", {
      targetRepos: ["first"],
      autoApprove: true,
      dryRun: scenario === "dry-run",
    });
    const complete = await waitForStatus(created.id, "completed");
    assert.equal(complete.reposFailed, 0);
    assert.equal(complete.reposExecuted, scenario === "dry-run" ? 0 : 1);
    assert.equal(
      (await calls()).filter((call) => call.mode === "apply").length,
      scenario === "dry-run" ? 0 : 1,
    );
    if (scenario === "dry-run") {
      const plan = complete.plans[0];
      assert.ok(plan);
      await assert.rejects(
        sweep.approveSweepPlan(plan.id, "late"),
        sweep.SweepStateError,
      );
    }
  } else if (scenario === "auth") {
    const secret = "sweep-test-jwt-secret";
    process.env["JWT_SECRET"] = secret;
    const { Hono } = await import("hono");
    const { authMiddleware } = await import("../middleware/auth");
    const { ru } = await import("../routes/ru");
    const app = new Hono();
    app.use("*", authMiddleware());
    app.route("/ru", ru);
    const header = Buffer.from(
      JSON.stringify({ alg: "HS256", typ: "JWT" }),
    ).toString("base64url");
    const payload = Buffer.from(
      JSON.stringify({ sub: "verified-admin", isAdmin: true }),
    ).toString("base64url");
    const tokenData = `${header}.${payload}`;
    const token = `${tokenData}.${createHmac("sha256", secret).update(tokenData).digest("base64url")}`;
    const headers = {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "X-Triggered-By": "forged",
    };
    const request = (path: string, body: unknown) =>
      app.request(`/ru${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });

    const response = await request("/sweeps", {
      targetRepos: ["first", "second"],
      triggeredBy: "forged",
    });
    assert.equal(response.status, 201);
    const { data: created } = (await response.json()) as {
      data: { id: string; triggeredBy: string };
    };
    assert.equal(created.triggeredBy, "verified-admin");
    assert.equal(
      (
        await request(`/sweeps/${created.id}/approve`, {
          approvedBy: "forged",
        })
      ).status,
      200,
    );
    const paused = await waitForStatus(created.id, "paused");
    assert.equal(paused.slbApprovedBy, "verified-admin");
    const [approved, rejected] = paused.plans;
    assert.ok(approved && rejected);
    const unsupported = await request(`/plans/${approved.id}/approve`, {
      approvedBy: "forged",
    });
    assert.equal(unsupported.status, 409);
    assert.match(await unsupported.text(), /RU_SWEEP_REVIEW_UNSUPPORTED/);
    assert.equal(
      (await sweep.getSweepPlan(approved.id))?.approvalStatus,
      "pending",
    );
    const rejection = await request(`/plans/${rejected.id}/reject`, {
      rejectedBy: "forged",
      reason: "Review rejected",
    });
    assert.equal(rejection.status, 200);
    const { data: rejectionData } = (await rejection.json()) as {
      data: { rejectedBy: string };
    };
    assert.equal(rejectionData.rejectedBy, "verified-admin");
    assert.equal(
      (
        await request(`/plans/${approved.id}/reject`, {
          reason: "Close preview",
        })
      ).status,
      200,
    );
    const complete = await waitForStatus(created.id, "completed");
    assert.equal(
      complete.plans.find((plan) => plan.id === approved.id)?.approvedBy,
      null,
    );
    assert.equal(
      (await request(`/plans/${approved.id}/approve`, {})).status,
      409,
    );
    assert.equal((await request("/plans/missing/approve", {})).status, 404);
    assert.equal(
      (await app.request("/ru/sweeps", { method: "POST" })).status,
      401,
    );
  }
}

const childScenario = process.env["FLYWHEEL_RU_TEST_SCENARIO"];
if (import.meta.main && childScenario) {
  assert.ok(scenarios.includes(childScenario as Scenario));
  await exerciseSweep(childScenario as Scenario);
  process.stdout.write("passed\n");
} else {
  test.each(scenarios)("RU sweep lifecycle: %s", async (scenario) => {
    const child = Bun.spawn([process.execPath, import.meta.path], {
      cwd: resolve(import.meta.dir, "../../../.."),
      env: {
        ...process.env,
        FLYWHEEL_RU_TEST_SCENARIO: scenario,
        DB_FILE_NAME: ":memory:",
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        JWT_SECRET: "",
        GATEWAY_ADMIN_KEY: "",
        RU_TEST_HANG_MODE: "",
        RU_TEST_IGNORE_TERM: "",
        RU_TEST_NO_CHANGES: "",
        RU_TEST_BAD_PLAN: "",
        RU_TEST_FAIL_EXECUTION: "",
        RU_TEST_STDERR: "",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const timer = setTimeout(() => child.kill(9), 10_000);
    try {
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      assert.equal(exitCode, 0, stdout + stderr);
      expect(stdout).toBe("passed\n");
    } finally {
      clearTimeout(timer);
      if (child.exitCode === null) child.kill(9);
      await child.exited;
    }
  }, 12_000);
}
