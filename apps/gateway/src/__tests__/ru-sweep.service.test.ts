import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { eq } from "drizzle-orm";

const scenarios = [
  "review",
  "apply",
  "skipped",
  "cancel-analysis",
  "cancel-execution",
  "cancel-force",
  "cancel-result",
  "unknown-owner",
  "cancel-approval-race",
  "maintenance",
  "maintenance-dispatch",
  "shutdown-admission",
  "shutdown-preparation",
  "shutdown-parallel",
  "overlap",
  "sync-claim-scope",
  "sync-pending-release",
  "sync-approval",
  "sync-legacy-claim",
  "recovery-review",
  "recovery-cas",
  "recovery-invalid",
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
      "const mode = process.env.FLYWHEEL_DCG_TEST_MODE;",
      'if (mode === "invalid") { process.stdout.write("{"); process.exit(0); }',
      'const decision = mode === "allow" ? "allow" : "deny";',
      "console.log(JSON.stringify({ schema_version: 1, command: args[4], decision }));",
      'process.exit(decision === "allow" ? 0 : 1);',
    ].join("\n"),
  );
  chmodSync(executable, 0o755);
  process.env["PATH"] = directory;

  for (const mode of ["allow", "deny", "invalid"]) {
    process.env["FLYWHEEL_DCG_TEST_MODE"] = mode;
    const result = await integration.executeActionWithDCG(
      "session",
      "plan",
      0,
      { type: "shell", command: "echo guarded" },
    );
    assert.equal(result.success, false);
    assert.equal(result.blockedByDCG, mode !== "allow");
    if (mode === "allow")
      assert.match(result.error ?? "", /no command was executed/);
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
    "session",
    "plan",
    1,
    { type: "shell", command: "echo approved" },
  );
  assert.equal(approvedResult.success, false);
  assert.equal(approvedResult.blockedByDCG, false);
  const unchanged = await pending.getPendingException(exception.shortCode);
  assert.equal(unchanged?.status, "approved");
  assert.equal(unchanged?.executedAt, undefined);

  process.env["PATH"] = mkdtempSync(join(tmpdir(), "flywheel-no-dcg-"));
  const unavailable = await integration.executeActionWithDCG(
    "session",
    "plan",
    2,
    { type: "shell", command: "echo unchecked" },
  );
  assert.equal(unavailable.success, false);
  assert.equal(unavailable.blockedByDCG, true);
  assert.match(unavailable.blockDetails?.reason ?? "", /could not complete/);
}

async function exerciseSweep(scenario: Scenario): Promise<void> {
  if (scenario === "dcg-boundary") return exerciseDcgBoundary();

  const recoveryDatabase =
    scenario === "recovery-review"
      ? join(
          mkdtempSync(join(tmpdir(), "flywheel-sweep-recovery-")),
          "gateway.db",
        )
      : undefined;
  if (recoveryDatabase) process.env["DB_FILE_NAME"] = recoveryDatabase;

  // Real migrations and service instances run in a separate process, isolated
  // from the module mocks used by the rest of the gateway test suite.
  const { db, fleetRepos, fleetSyncOps, agentSweepSessions, agentSweepPlans } =
    await import("../db");
  const sweep = await import("../services/ru-sweep.service");
  const maintenance = await import("../services/maintenance.service");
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
      '  process.on("SIGTERM", async () => { if (process.env.RU_TEST_IGNORE_TERM === "1") return; record({ term: repo }); if (repo === process.env.RU_TEST_SLOW_TERM_REPO) await Bun.sleep(400); writeFileSync(process.env.RU_TEST_CLEANUP_MARKER, "cleaned"); record({ exited: repo }); process.exit(0); });',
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
      term?: string;
      exited?: string;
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

  function pauseConfigurationWrite() {
    const original = Bun.write;
    let entered = false;
    let release!: () => void;
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate;
    });
    Object.defineProperty(Bun, "write", {
      value: async (...args: Parameters<typeof Bun.write>) => {
        if (
          !entered &&
          typeof args[0] === "string" &&
          args[0].endsWith("gateway.txt")
        ) {
          entered = true;
          await gate;
        }
        return original(...args);
      },
    });
    return {
      entered: () => entered,
      release,
      restore: () => Object.defineProperty(Bun, "write", { value: original }),
    };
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
    await assert.rejects(
      sweep.cancelSweepSession(created.id),
      sweep.SweepStopUnconfirmedError,
    );
    const recorded = await calls();
    await Bun.sleep(scenario === "cancel-force" ? 2_500 : 400);
    const cancelled = await sweep.getSweepSession(created.id);
    assert.equal(cancelled?.status, "interrupted");
    assert.equal(cancelled?.completedAt, null);
    assert.equal(sweep.getSweepExecutionState(created.id).localOwner, false);
    assert.equal(
      sweep.getSweepExecutionState(created.id).cancellationAvailable,
      false,
    );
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
  } else if (scenario === "cancel-result") {
    const original = Bun.file;
    let reading = false;
    let release!: () => void;
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate;
    });
    Object.defineProperty(Bun, "file", {
      value: (...args: Parameters<typeof Bun.file>) => {
        const file = original(...args);
        if (
          typeof args[0] !== "string" ||
          !args[0].endsWith("commit_plan.json")
        )
          return file;
        return new Proxy(file, {
          get(target, property) {
            if (property === "json")
              return async () => {
                reading = true;
                await gate;
                return file.json();
              };
            const value = Reflect.get(target, property, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      },
    });
    try {
      const created = await sweep.startAgentSweep("operator", {
        targetRepos: ["first", "second"],
        autoApprove: true,
      });
      await waitFor(async () => reading, "completed RU result read");
      const cancellation = assert.rejects(
        sweep.cancelSweepSession(created.id),
        sweep.SweepStopUnconfirmedError,
      );
      assert.equal(
        (await sweep.getSweepSession(created.id))?.status,
        "interrupted",
      );
      assert.equal(sweep.getSweepExecutionState(created.id).localOwner, true);
      release();
      await cancellation;
      assert.equal((await calls()).filter((call) => call.mode).length, 1);
      assert.equal(
        (await sweep.getSweepSession(created.id))?.completedAt,
        null,
      );
    } finally {
      release();
      Object.defineProperty(Bun, "file", { value: original });
    }
  } else if (scenario === "unknown-owner") {
    await db.insert(agentSweepSessions).values({
      id: "foreign",
      targetRepos: JSON.stringify(["first"]),
      repoCount: 1,
      status: "running",
      startedAt: new Date(),
      currentPhase: "phase3_execution",
      config: { targetRepos: ["first"], autoApprove: true },
      createdAt: new Date(),
    });
    await db.insert(agentSweepPlans).values({
      id: "foreign-plan",
      sessionId: "foreign",
      repoId: "first",
      repoFullName: "test/first",
      planJson: "{}",
      planVersion: 1,
      approvalStatus: "auto_approved",
      executionStatus: "running",
      createdAt: new Date(),
    });
    assert.deepEqual(sweep.getSweepExecutionState("foreign"), {
      localOwner: false,
      cancellationAvailable: false,
      interruptionReason: new sweep.SweepOwnershipError().message,
    });
    await assert.rejects(
      sweep.cancelSweepSession("foreign"),
      sweep.SweepOwnershipError,
    );
    assert.equal((await sweep.getSweepSession("foreign"))?.status, "running");
    assert.equal(
      (await sweep.getSweepPlan("foreign-plan"))?.executionStatus,
      "running",
    );
    await sweep.stopFleetSweeps();
    assert.equal((await sweep.getSweepSession("foreign"))?.completedAt, null);
    assert.deepEqual(await calls(), []);
  } else if (scenario === "cancel-approval-race") {
    const created = await sweep.startAgentSweep("operator", {
      targetRepos: ["first"],
    });
    const approval = assert.rejects(
      sweep.approveSweepSession(created.id, "reviewer"),
      sweep.SweepStateError,
    );
    await sweep.cancelSweepSession(created.id);
    await approval;
    assert.equal(
      (await sweep.getSweepSession(created.id))?.status,
      "cancelled",
    );
    assert.deepEqual(await calls(), []);
  } else if (scenario === "maintenance") {
    const pending = await sweep.startAgentSweep("operator", {
      targetRepos: ["first"],
    });
    maintenance.enterMaintenance();
    await assert.rejects(
      sweep.startAgentSweep("operator", {
        targetRepos: ["second"],
        autoApprove: true,
      }),
      sweep.SweepUnavailableError,
    );
    await assert.rejects(
      sweep.approveSweepSession(pending.id, "reviewer"),
      sweep.SweepUnavailableError,
    );
    assert.equal((await sweep.getSweepSession(pending.id))?.status, "pending");
    await sweep.cancelSweepSession(pending.id);
    assert.deepEqual(await calls(), []);
    maintenance.exitMaintenance();
    const resumed = await sweep.startAgentSweep("operator", {
      targetRepos: ["first"],
      autoApprove: true,
    });
    await waitForStatus(resumed.id, "completed");
  } else if (scenario === "shutdown-admission") {
    const starting = sweep.startAgentSweep("operator", {
      targetRepos: ["first"],
      autoApprove: true,
    });
    const rejected = assert.rejects(starting);
    await sweep.stopFleetSweeps();
    await rejected;
    assert.equal(db.select().from(agentSweepSessions).all().length, 0);
    maintenance.exitMaintenance();
    await assert.rejects(
      sweep.startAgentSweep("operator", { targetRepos: ["first"] }),
      sweep.SweepUnavailableError,
    );
    assert.deepEqual(await calls(), []);
  } else if (
    scenario === "shutdown-preparation" ||
    scenario === "maintenance-dispatch"
  ) {
    const preparation = pauseConfigurationWrite();
    try {
      const created = await sweep.startAgentSweep("operator", {
        targetRepos: ["first"],
        autoApprove: true,
      });
      await waitFor(
        async () => preparation.entered(),
        "repository preparation",
      );
      let settled = false;
      const stopping =
        scenario === "shutdown-preparation"
          ? sweep.stopFleetSweeps().then(() => {
              settled = true;
            })
          : Promise.resolve(maintenance.enterMaintenance());
      await Bun.sleep(20);
      assert.equal(sweep.getSweepExecutionState(created.id).localOwner, true);
      if (scenario === "shutdown-preparation")
        assert.equal(
          settled,
          false,
          "Shutdown must await admitted preparation",
        );
      preparation.release();
      await stopping;
      await waitForStatus(
        created.id,
        scenario === "shutdown-preparation" ? "cancelled" : "failed",
      );
      assert.deepEqual(await calls(), []);
    } finally {
      preparation.release();
      preparation.restore();
    }
  } else if (scenario === "shutdown-parallel") {
    process.env["RU_TEST_HANG_MODE"] = "apply";
    process.env["RU_TEST_SLOW_TERM_REPO"] = "test/second";
    const created = await sweep.startAgentSweep("operator", {
      targetRepos: ["first", "second"],
      autoApprove: true,
      parallelism: 2,
    });
    await waitFor(
      async () =>
        (await calls()).filter((call) => call.descendant).length === 2,
      "both RU workers",
    );
    let settled = false;
    const stopping = assert
      .rejects(sweep.stopFleetSweeps(), sweep.SweepStopUnconfirmedError)
      .then(() => {
        settled = true;
      });
    await waitFor(
      async () => (await calls()).some((call) => call.term === "test/second"),
      "slow worker stopping",
    );
    assert.equal(
      settled,
      false,
      "The first worker exit must not release the second worker",
    );
    assert.equal(sweep.getSweepExecutionState(created.id).localOwner, true);
    assert.equal(
      (await sweep.getSweepSession(created.id))?.status,
      "interrupted",
    );
    await stopping;
    assert.equal((await calls()).filter((call) => call.exited).length, 2);
    assert.equal(sweep.getSweepExecutionState(created.id).localOwner, false);
    assert.equal((await sweep.getSweepSession(created.id))?.completedAt, null);
    await assert.rejects(
      sweep.startAgentSweep("operator", { targetRepos: ["first"] }),
      sweep.SweepUnavailableError,
    );
  } else if (scenario === "overlap") {
    const aliasPath = join(directory, "checkouts", "alias");
    symlinkSync(join(directory, "checkouts", "first"), aliasPath, "dir");
    await db.insert(fleetRepos).values({
      id: "alias",
      owner: "test",
      name: "alias",
      fullName: "test/alias",
      url: "https://example.invalid/test/alias",
      localPath: aliasPath,
      isCloned: true,
      addedAt: new Date(),
    });
    const suppliedConfig = {
      targetRepos: ["first"],
      repositoryPaths: { first: join(directory, "checkouts", "second") },
      recoveryResolution: {
        actor: "forged",
        reviewedAt: new Date().toISOString(),
        notes: "Not a service review",
        acknowledgeStopped: true as const,
        previousStatus: "interrupted" as const,
      },
    };
    const first = await sweep.startAgentSweep("operator", suppliedConfig);
    assert.equal(sweep.inspectSweepRecovery(first.id).resolution, undefined);
    await assert.rejects(
      sweep.startAgentSweep("operator", { targetRepos: ["first"] }),
      sweep.SweepConflictError,
    );
    await assert.rejects(
      sweep.startAgentSweep("operator", { targetRepos: ["alias"] }),
      sweep.SweepConflictError,
    );
    await assert.rejects(
      sweep.startAgentSweep("operator", { targetRepos: ["first", "alias"] }),
      sweep.SweepConflictError,
    );
    const unrelated = await sweep.startAgentSweep("operator", {
      targetRepos: ["second"],
    });
    await sweep.cancelSweepSession(unrelated.id);
    await sweep.cancelSweepSession(first.id);
    const alias = await sweep.startAgentSweep("operator", {
      targetRepos: ["alias"],
    });
    await sweep.cancelSweepSession(alias.id);
    await db.insert(agentSweepSessions).values({
      id: "interrupted",
      targetRepos: JSON.stringify(["first"]),
      repoCount: 1,
      status: "interrupted",
      config: {
        targetRepos: ["first"],
        repositoryPaths: { first: join(directory, "checkouts", "first") },
      },
      createdAt: new Date(),
    });
    await db
      .update(fleetRepos)
      .set({ localPath: join(directory, "checkouts", "second") })
      .where(eq(fleetRepos.id, "first"));
    await assert.rejects(
      sweep.startAgentSweep("operator", { targetRepos: ["alias"] }),
      sweep.SweepConflictError,
    );
    await assert.rejects(
      sweep.cancelSweepSession("interrupted"),
      sweep.SweepStopUnconfirmedError,
    );
    await db.insert(agentSweepSessions).values({
      id: "legacy-unknown",
      targetRepos: JSON.stringify(["removed-repository"]),
      repoCount: 1,
      status: "running",
      createdAt: new Date(),
    });
    await assert.rejects(
      sweep.startAgentSweep("operator", { targetRepos: ["second"] }),
      sweep.SweepConflictError,
    );
    assert.deepEqual(await calls(), []);
  } else if (scenario === "sync-claim-scope") {
    const firstPath = join(directory, "checkouts", "first");
    const aliasPath = join(directory, "checkouts", "sync-alias");
    symlinkSync(firstPath, aliasPath, "dir");
    await db.insert(fleetRepos).values({
      id: "sync-alias",
      owner: "test",
      name: "sync-alias",
      fullName: "test/sync-alias",
      url: "https://example.invalid/test/sync-alias",
      localPath: aliasPath,
      isCloned: true,
      addedAt: new Date(),
    });
    await db.insert(fleetSyncOps).values({
      id: "sync-claim",
      repoId: "first",
      repoFullName: "test/first",
      operation: "pull",
      status: "running",
      correlationId: "other-gateway-sync",
      createdAt: new Date(),
      executionReceipt: {
        version: 1,
        checkoutPath: firstPath,
        owner: null,
        dispatchStarted: false,
        dispatchPending: false,
        processes: [],
      },
    });
    for (const id of ["first", "sync-alias"]) {
      await assert.rejects(
        sweep.startAgentSweep("operator", { targetRepos: [id] }),
        sweep.SweepConflictError,
      );
    }
    await db
      .update(fleetRepos)
      .set({ localPath: join(directory, "checkouts", "second") })
      .where(eq(fleetRepos.id, "first"));
    await assert.rejects(
      sweep.startAgentSweep("operator", { targetRepos: ["sync-alias"] }),
      sweep.SweepConflictError,
    );
    await assert.rejects(
      sweep.startAgentSweep("operator", { targetRepos: ["first"] }),
      sweep.SweepConflictError,
    );
    const unrelated = await sweep.startAgentSweep("operator", {
      targetRepos: ["second"],
    });
    await sweep.cancelSweepSession(unrelated.id);
    assert.equal(
      db
        .select()
        .from(fleetSyncOps)
        .where(eq(fleetSyncOps.id, "sync-claim"))
        .get()?.status,
      "running",
    );
    assert.deepEqual(await calls(), []);
  } else if (scenario === "sync-pending-release") {
    await db.insert(fleetSyncOps).values({
      id: "queued-sync",
      repoId: "first",
      repoFullName: "test/first",
      operation: "pull",
      status: "pending",
      correlationId: "other-gateway-sync",
      createdAt: new Date(),
      executionReceipt: {
        version: 1,
        checkoutPath: join(directory, "checkouts", "first"),
        owner: null,
        dispatchStarted: false,
        dispatchPending: false,
        processes: [],
      },
    });
    await assert.rejects(
      sweep.startAgentSweep("operator", {
        targetRepos: ["first"],
        autoApprove: true,
      }),
      sweep.SweepConflictError,
    );
    assert.equal(db.select().from(agentSweepSessions).all().length, 0);
    for (const status of ["success", "failed", "cancelled"]) {
      await db
        .update(fleetSyncOps)
        .set({ status, completedAt: new Date() })
        .where(eq(fleetSyncOps.id, "queued-sync"));
      const next = await sweep.startAgentSweep("operator", {
        targetRepos: ["first"],
      });
      await sweep.cancelSweepSession(next.id);
    }
    assert.deepEqual(await calls(), []);
  } else if (scenario === "sync-approval") {
    const pending = await sweep.startAgentSweep("operator", {
      targetRepos: ["first"],
      dryRun: true,
    });
    // Models a pre-existing claim made by another process before shared fencing.
    await db.insert(fleetSyncOps).values({
      id: "approval-sync",
      repoId: "first",
      repoFullName: "test/first",
      operation: "pull",
      status: "running",
      correlationId: "other-gateway-sync",
      createdAt: new Date(),
      executionReceipt: {
        version: 1,
        checkoutPath: join(directory, "checkouts", "first"),
        owner: null,
        dispatchStarted: false,
        dispatchPending: false,
        processes: [],
      },
    });
    await assert.rejects(
      sweep.approveSweepSession(pending.id, "reviewer"),
      sweep.SweepConflictError,
    );
    assert.equal((await sweep.getSweepSession(pending.id))?.status, "pending");
    assert.equal((await sweep.getSweepSession(pending.id))?.startedAt, null);
    assert.deepEqual(await calls(), []);
    await db
      .update(fleetSyncOps)
      .set({ status: "success", completedAt: new Date() })
      .where(eq(fleetSyncOps.id, "approval-sync"));
    await sweep.approveSweepSession(pending.id, "reviewer");
    await waitForStatus(pending.id, "completed");
    assert.equal(
      (await calls()).filter((call) => call.mode === "plan").length,
      1,
    );
  } else if (scenario === "sync-legacy-claim") {
    await db.insert(fleetSyncOps).values({
      id: "legacy-sync",
      repoId: "first",
      repoFullName: "test/first",
      operation: "pull",
      status: "running",
      correlationId: "old-gateway-sync",
      createdAt: new Date(),
    });
    await db
      .update(fleetRepos)
      .set({ localPath: join(directory, "checkouts", "second") })
      .where(eq(fleetRepos.id, "first"));
    const receipts = [
      null,
      {
        version: 1 as const,
        checkoutPath: null,
        owner: null,
        dispatchStarted: false,
        dispatchPending: false,
        processes: [],
      },
      {
        version: 1 as const,
        checkoutPath: "relative-checkout",
        owner: null,
        dispatchStarted: false,
        dispatchPending: false,
        processes: [],
      },
    ];
    for (const executionReceipt of receipts) {
      await db
        .update(fleetSyncOps)
        .set({ executionReceipt })
        .where(eq(fleetSyncOps.id, "legacy-sync"));
      await assert.rejects(
        sweep.startAgentSweep("operator", { targetRepos: ["second"] }),
        sweep.SweepConflictError,
      );
    }
    assert.equal(db.select().from(agentSweepSessions).all().length, 0);
    assert.equal(
      db
        .select()
        .from(fleetSyncOps)
        .where(eq(fleetSyncOps.id, "legacy-sync"))
        .get()?.status,
      "running",
    );
    assert.deepEqual(await calls(), []);
  } else if (scenario === "recovery-review") {
    process.env["RU_TEST_HANG_MODE"] = "apply";
    process.env["RU_TEST_SLOW_TERM_REPO"] = "test/first";
    const created = await sweep.startAgentSweep("operator", {
      targetRepos: ["first"],
      autoApprove: true,
    });
    await waitFor(
      async () => (await calls()).some((call) => call.descendant !== undefined),
      "owned RU worker",
    );
    const cancellation = assert.rejects(
      sweep.cancelSweepSession(created.id),
      sweep.SweepStopUnconfirmedError,
    );
    const blocked = sweep.inspectSweepRecovery(created.id);
    assert.equal(blocked.state, "blocked");
    await assert.rejects(
      sweep.reconcileSweepSession(
        created.id,
        {
          expectedRevision: blocked.expectedRevision,
          notes: "Worker has not yet exited",
          acknowledgeStopped: true,
        },
        "administrator",
      ),
      (error: unknown) =>
        error instanceof sweep.SweepRecoveryError &&
        error.code === "RU_SWEEP_RECOVERY_BLOCKED",
    );
    await cancellation;
    const inspection = sweep.inspectSweepRecovery(created.id);
    assert.equal(inspection.state, "review_required");
    assert.notEqual(inspection.expectedRevision, blocked.expectedRevision);
    assert.deepEqual(inspection.repositoryPaths, [
      join(directory, "checkouts", "first"),
    ]);
    await assert.rejects(
      sweep.startAgentSweep("operator", { targetRepos: ["first"] }),
      sweep.SweepConflictError,
    );
    const recorded = await calls();
    const resolved = await sweep.reconcileSweepSession(
      created.id,
      {
        expectedRevision: inspection.expectedRevision,
        notes:
          "Inspected RU worker exit and repository changes; no detached workers remain.",
        acknowledgeStopped: true,
      },
      "verified-administrator",
    );
    assert.equal(resolved.state, "resolved");
    assert.equal(resolved.resolution?.actor, "verified-administrator");
    assert.equal(resolved.resolution?.previousStatus, "interrupted");
    assert.equal(resolved.resolution?.acknowledgeStopped, true);
    assert.equal((await sweep.getSweepSession(created.id))?.status, "failed");
    assert.ok((await sweep.getSweepSession(created.id))?.completedAt);
    assert.ok(
      (await sweep.getSweepSession(created.id))?.logs.some(
        (log) =>
          log.phase === "recovery" &&
          JSON.stringify(log.data).includes("verified-administrator"),
      ),
    );
    assert.ok(recoveryDatabase);
    const reader = Bun.spawn(
      [
        process.execPath,
        "--eval",
        `const service = await import(${JSON.stringify(resolve(import.meta.dir, "../services/ru-sweep.service.ts"))}); process.stdout.write(JSON.stringify(service.inspectSweepRecovery(${JSON.stringify(created.id)})));`,
      ],
      {
        env: {
          ...process.env,
          DB_FILE_NAME: recoveryDatabase,
          LOG_LEVEL: "silent",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [readerExit, persisted, readerError] = await Promise.all([
      reader.exited,
      new Response(reader.stdout).text(),
      new Response(reader.stderr).text(),
    ]);
    assert.equal(readerExit, 0, readerError);
    assert.deepEqual(
      JSON.parse(persisted),
      resolved,
      "A fresh service process must read the durable review receipt",
    );
    const next = await sweep.startAgentSweep("operator", {
      targetRepos: ["first"],
    });
    await sweep.cancelSweepSession(next.id);
    assert.deepEqual(
      await calls(),
      recorded,
      "Recovery must not dispatch or replay RU work",
    );
  } else if (scenario === "recovery-cas") {
    await db.insert(agentSweepSessions).values({
      id: "review-cas",
      targetRepos: JSON.stringify(["first"]),
      repoCount: 1,
      status: "interrupted",
      reposExecuted: 1,
      config: {
        targetRepos: ["first"],
        repositoryPaths: { first: join(directory, "checkouts", "first") },
      },
      createdAt: new Date(),
    });
    await db.insert(agentSweepPlans).values({
      id: "review-plan",
      sessionId: "review-cas",
      repoId: "first",
      repoFullName: "test/first",
      planJson: "{}",
      planVersion: 1,
      approvalStatus: "auto_approved",
      executionStatus: "running",
      createdAt: new Date(),
    });
    const firstInspection = sweep.inspectSweepRecovery("review-cas");
    await db
      .update(agentSweepSessions)
      .set({ notes: "Additional execution evidence arrived" })
      .where(eq(agentSweepSessions.id, "review-cas"));
    await assert.rejects(
      sweep.reconcileSweepSession(
        "review-cas",
        {
          expectedRevision: firstInspection.expectedRevision,
          notes: "Reviewed older evidence",
          acknowledgeStopped: true,
        },
        "administrator",
      ),
      (error: unknown) =>
        error instanceof sweep.SweepRecoveryError &&
        error.code === "RU_SWEEP_RECOVERY_CONFLICT",
    );
    assert.equal(
      (await sweep.getSweepSession("review-cas"))?.status,
      "interrupted",
    );
    const current = sweep.inspectSweepRecovery("review-cas");
    const input = {
      expectedRevision: current.expectedRevision,
      notes: "Confirmed workers stopped and retained partial changes",
      acknowledgeStopped: true as const,
    };
    const results = await Promise.allSettled([
      sweep.reconcileSweepSession("review-cas", input, "first-reviewer"),
      sweep.reconcileSweepSession("review-cas", input, "second-reviewer"),
    ]);
    assert.equal(
      results.filter((result) => result.status === "fulfilled").length,
      1,
    );
    const rejected = results.find((result) => result.status === "rejected");
    assert.ok(
      rejected?.status === "rejected" &&
        rejected.reason instanceof sweep.SweepRecoveryError &&
        rejected.reason.code === "RU_SWEEP_RECOVERY_CONFLICT",
    );
    const session = await sweep.getSweepSession("review-cas");
    assert.equal(session?.status, "failed");
    assert.equal(session?.reposExecuted, 1);
    assert.equal(
      (await sweep.getSweepPlan("review-plan"))?.executionStatus,
      "running",
      "A review must not invent a successful or skipped plan result",
    );
    assert.equal(
      session?.logs.filter((log) => log.phase === "recovery").length,
      1,
    );
    assert.equal(
      sweep.inspectSweepRecovery("review-cas").resolution?.actor,
      "first-reviewer",
    );
    const next = await sweep.startAgentSweep("operator", {
      targetRepos: ["first"],
    });
    await sweep.cancelSweepSession(next.id);
    assert.deepEqual(await calls(), []);
  } else if (scenario === "recovery-invalid") {
    await db.insert(agentSweepSessions).values([
      {
        id: "unowned-running",
        targetRepos: JSON.stringify(["first"]),
        repoCount: 1,
        status: "running",
        createdAt: new Date(),
      },
      {
        id: "unknown-checkout",
        targetRepos: JSON.stringify(["first"]),
        repoCount: 1,
        status: "interrupted",
        createdAt: new Date(),
      },
      {
        id: "review-invalid",
        targetRepos: JSON.stringify(["first"]),
        repoCount: 1,
        status: "interrupted",
        createdAt: new Date(),
        config: {
          targetRepos: ["first"],
          repositoryPaths: { first: join(directory, "checkouts", "first") },
        },
      },
    ]);
    for (const id of ["unowned-running", "unknown-checkout"]) {
      const inspection = sweep.inspectSweepRecovery(id);
      assert.equal(inspection.state, "blocked");
      await assert.rejects(
        sweep.reconcileSweepSession(
          id,
          {
            expectedRevision: inspection.expectedRevision,
            notes: "Operator review",
            acknowledgeStopped: true,
          },
          "administrator",
        ),
        (error: unknown) =>
          error instanceof sweep.SweepRecoveryError &&
          error.code === "RU_SWEEP_RECOVERY_BLOCKED",
      );
    }
    const inspection = sweep.inspectSweepRecovery("review-invalid");
    const base = {
      expectedRevision: inspection.expectedRevision,
      notes: "Reviewed repository and workers",
      acknowledgeStopped: true as const,
    };
    for (const input of [
      { ...base, expectedRevision: "stale" },
      { ...base, notes: "   " },
      { ...base, notes: "x".repeat(2001) },
      { ...base, acknowledgeStopped: false },
    ]) {
      await assert.rejects(
        sweep.reconcileSweepSession(
          "review-invalid",
          input as Parameters<typeof sweep.reconcileSweepSession>[1],
          "administrator",
        ),
        (error: unknown) =>
          error instanceof sweep.SweepRecoveryError && error.status === 400,
      );
    }
    await assert.rejects(
      sweep.reconcileSweepSession("review-invalid", base, " "),
      (error: unknown) =>
        error instanceof sweep.SweepRecoveryError && error.status === 400,
    );
    assert.equal(
      (await sweep.getSweepSession("review-invalid"))?.status,
      "interrupted",
    );
    assert.deepEqual(await calls(), []);
  } else if (scenario === "deadline") {
    process.env["RU_TEST_HANG_MODE"] = "apply";
    const created = await sweep.startAgentSweep("operator", {
      targetRepos: ["first"],
      autoApprove: true,
      phase1Timeout: 0.05,
      phase2Timeout: 0.05,
      phase3Timeout: 0.05,
    });
    const failed = await waitForStatus(created.id, "interrupted");
    assert.equal(failed.reposPlanned, 0);
    assert.ok(
      failed.logs.some((log) =>
        JSON.stringify(log.data).includes("RU_SWEEP_STOP_UNCONFIRMED"),
      ),
    );
    await assert.rejects(
      sweep.cancelSweepSession(created.id),
      sweep.SweepStopUnconfirmedError,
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
        RU_TEST_SLOW_TERM_REPO: "",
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
