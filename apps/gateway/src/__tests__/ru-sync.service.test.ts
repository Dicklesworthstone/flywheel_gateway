import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const scenarios = [
  "successful-checkout",
  "noisy-process",
  "cancel-isolation",
  "cancel-force",
  "deadline",
  "ownership",
  "dry-run",
  "partial-failure",
  "malformed-report",
  "wrong-repository",
  "skipped-report",
  "validation",
  "shutdown",
  "unknown-owner",
  "maintenance-admission",
  "maintenance-before-spawn",
  "request-validation",
  "shutdown-journal-failure",
  "cross-worker-alias",
  "default-layouts",
  "default-preview",
  "invalid-config",
  "default-path-collision",
  "cross-worker-default-alias",
  "config-shutdown",
  "session-history",
  "unresolved-path-owner",
] as const;
type Scenario = (typeof scenarios)[number];

async function exerciseSync(scenario: Scenario): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "flywheel-ru-sync-"));
  if (["cross-worker-alias", "cross-worker-default-alias"].includes(scenario))
    process.env["DB_FILE_NAME"] = join(directory, "gateway.sqlite");
  const { db, sqlite, fleetRepos, fleetSyncOps } = await import("../db");
  const { eq } = await import("drizzle-orm");
  const sync = await import("../services/ru-sync.service");
  const callsFile = join(directory, "calls.jsonl");
  await Bun.write(callsFile, "");
  process.env["PATH"] = `${directory}:${process.env["PATH"] ?? ""}`;
  process.env["RU_SYNC_TEST_DIRECTORY"] = directory;
  process.env["RU_SYNC_TEST_CALLS"] = callsFile;
  process.env["RU_SYNC_TEST_MODE"] = scenario;
  process.env["FLYWHEEL_RU_STATE_DIR"] = join(directory, "state");
  process.env["GIT_DIR"] = join(directory, "unrelated-repository");
  process.env["GIT_SSH_COMMAND"] = "gateway-sync-test-ssh";
  process.env["RU_LAYOUT"] = "owner";
  process.env["RU_UPDATE_STRATEGY"] = "rebase";
  process.env["RU_AUTOSTASH"] = "true";
  process.env["RU_SYNC_TEST_PROJECTS_DIR"] = join(directory, "native projects");
  process.env["RU_SYNC_TEST_LAYOUT"] = "flat";
  const gitEnv = { ...process.env };
  delete gitEnv["GIT_DIR"];

  async function git(path: string, ...args: string[]): Promise<string> {
    const child = Bun.spawn(["git", "-C", path, ...args], {
      env: gitEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    assert.equal(code, 0, stderr);
    return stdout.trim();
  }

  const paths = new Map<string, string>();
  for (const name of ["first", "second", "third"]) {
    const localPath = join(directory, "checkouts", `local-${name}`);
    paths.set(name, localPath);
    mkdirSync(localPath, { recursive: true });
    await git(localPath, "init", "-q", "-b", "main");
    await git(
      localPath,
      "-c",
      "user.name=Sync Test",
      "-c",
      "user.email=sync@example.invalid",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "initial",
    );
    await git(localPath, "branch", "baseline");
    await git(localPath, "branch", "--set-upstream-to=baseline", "main");
    db.insert(fleetRepos)
      .values({
        id: name,
        owner: "test",
        name,
        fullName: `test/${name}`,
        url: `https://example.invalid/test/${name}`,
        localPath,
        isCloned: true,
        status: "unknown",
        addedAt: new Date(),
      })
      .run();
  }

  // The fixture follows repo_updater's real sync envelope and argument surface.
  // Processes and git checkouts are real; no global module mocks hide lifecycle.
  const executable = join(directory, "ru");
  const descendantCode = [
    'process.on("SIGTERM", () => { if (process.env.RU_SYNC_TEST_MODE !== "cancel-force") process.exit(0); });',
    "await Bun.sleep(2800);",
    'await Bun.write(process.env.RU_SYNC_TEST_LATE, "late");',
    "await Bun.sleep(30000);",
  ].join("\n");
  await Bun.write(
    executable,
    [
      `#!${process.execPath}`,
      'import assert from "node:assert/strict";',
      'import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      "const args = process.argv.slice(2);",
      'if (args[0] === "config") {',
      '  assert.deepEqual(args, ["config", "--json", "--non-interactive"]);',
      '  appendFileSync(process.env.RU_SYNC_TEST_CALLS, JSON.stringify({ command: "config", configPid: process.pid }) + "\\n");',
      '  if (process.env.RU_SYNC_TEST_MODE === "config-shutdown") await Bun.sleep(30000);',
      '  console.log(JSON.stringify({ command: "config", data: { resolved: { PROJECTS_DIR: process.env.RU_SYNC_TEST_PROJECTS_DIR, LAYOUT: process.env.RU_SYNC_TEST_MODE === "invalid-config" ? "invalid" : process.env.RU_SYNC_TEST_LAYOUT } }, _meta: { exit_code: 0 } }));',
      "  process.exit(0);",
      "}",
      'assert.deepEqual(args.slice(0, 5), ["sync", "--json", "--non-interactive", "--parallel", "1"]);',
      'const dryRun = args.includes("--dry-run");',
      "assert.equal(args.length, dryRun ? 7 : 6);",
      "assert.equal(process.env.GIT_DIR, undefined);",
      'assert.equal(process.env.GIT_SSH_COMMAND, "gateway-sync-test-ssh");',
      'assert.equal(process.env.RU_LAYOUT, "flat");',
      'assert.equal(process.env.RU_UPDATE_STRATEGY, "ff-only");',
      'assert.equal(process.env.RU_AUTOSTASH, "false");',
      "const spec = args.at(-1);",
      'const [repo, name] = spec.split(" as ");',
      'assert.ok(name, "Registered checkout must use a custom RU name");',
      'const config = readFileSync(join(process.env.RU_CONFIG_DIR, "config"), "utf8");',
      'assert.ok(config.includes("LAYOUT=flat\\n"));',
      'assert.ok(config.includes("AUTOSTASH=false\\n"));',
      'const parent = config.split("\\n").find(line => line.startsWith("PROJECTS_DIR=")).slice(13);',
      "const path = join(parent, name);",
      "const directory = process.env.RU_SYNC_TEST_DIRECTORY;",
      'const record = value => appendFileSync(process.env.RU_SYNC_TEST_CALLS, JSON.stringify(value) + "\\n");',
      "const mode = process.env.RU_SYNC_TEST_MODE;",
      "record({ repo, spec, path, pid: process.pid, args });",
      'if (["cancel-isolation", "cancel-force", "deadline", "ownership", "shutdown", "maintenance-admission", "shutdown-journal-failure", "cross-worker-alias", "cross-worker-default-alias"].includes(mode)) {',
      '  const ignoreTerm = mode === "cancel-force" || (mode === "shutdown-journal-failure" && repo === "test/second");',
      '  process.on("SIGTERM", () => { if (ignoreTerm) return; writeFileSync(join(directory, name + "-cleanup"), "settled"); process.exit(0); });',
      '  const descendant = Bun.spawn([process.execPath, "--eval", ' +
        JSON.stringify(descendantCode) +
        '], { env: { ...process.env, RU_SYNC_TEST_MODE: ignoreTerm ? "cancel-force" : mode, RU_SYNC_TEST_LATE: join(directory, name + "-late") }, stdout: "inherit", stderr: "inherit" });',
      "  record({ repo, descendant: descendant.pid });",
      '  while (!existsSync(join(directory, name + "-release"))) await Bun.sleep(10);',
      '  descendant.kill("SIGKILL"); await descendant.exited;',
      "}",
      'if (mode === "noisy-process") await new Promise((resolve, reject) => process.stderr.write("x".repeat(6 * 1024 * 1024), error => error ? reject(error) : resolve()));',
      'if (mode === "malformed-report") { console.log("{}"); process.exit(0); }',
      'const dirty = mode === "partial-failure" && repo === "test/first";',
      'const skipped = mode === "skipped-report";',
      'if (dirty) writeFileSync(join(path, "uncommitted"), "work");',
      'const status = dirty ? "dirty" : skipped ? "skipped" : dryRun ? "dry_run" : "current";',
      "const exitCode = dirty ? 2 : 0;",
      'console.log(JSON.stringify({ generated_at: new Date().toISOString(), version: "1.7.1", output_format: "json", command: "sync", data: { config: { projects_dir: parent, layout: "flat" }, summary: { total: 1, cloned: 0, updated: 0, current: dirty || skipped ? 0 : 1, skipped: skipped ? 1 : 0, conflicts: dirty ? 1 : 0, failed: 0 }, repos: [{ name: mode === "wrong-repository" ? "other/repository" : spec, action: dryRun ? "clone" : skipped ? "skip" : "pull", status, path, message: dirty ? "Uncommitted changes" : skipped ? "Checkout was skipped" : "", duration: 0 }] }, _meta: { exit_code: exitCode } }));',
      "process.exit(exitCode);",
    ].join("\n"),
  );
  chmodSync(executable, 0o755);

  type Call = {
    repo: string;
    command?: string;
    configPid?: number;
    pid?: number;
    descendant?: number;
    path?: string;
    args?: string[];
  };
  const calls = async (): Promise<Call[]> =>
    (await Bun.file(callsFile).text())
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  async function waitFor(
    predicate: () => Promise<boolean> | boolean,
    description: string,
    timeout = 6_000,
  ) {
    const deadline = Date.now() + timeout;
    while (!(await predicate())) {
      assert.ok(Date.now() < deadline, `Timed out: ${description}`);
      await Bun.sleep(10);
    }
  }
  async function finished(sessionId: string) {
    await waitFor(
      () => !sync.isSyncSessionActive(sessionId),
      "sync settlement",
    );
    const result = await sync.getSyncHistory({ sessionId });
    assert.ok(
      result.operations.every(
        (op) => op.completedAt !== null && op.durationMs !== null,
      ),
    );
    return result.operations;
  }
  const first = () =>
    db.select().from(fleetRepos).where(eq(fleetRepos.id, "first")).get()!;

  try {
    if (scenario === "successful-checkout" || scenario === "noisy-process") {
      if (scenario === "noisy-process")
        await git(
          paths.get("first")!,
          "-c",
          "user.name=Sync Test",
          "-c",
          "user.email=sync@example.invalid",
          "commit",
          "-q",
          "--allow-empty",
          "-m",
          "ahead",
        );
      const created = await sync.syncSingleRepo("first", "operator");
      const [operation] = await finished(created.sessionId);
      assert.ok(operation);
      assert.equal(operation?.status, "success", JSON.stringify(operation));
      assert.equal(
        operation.toCommit,
        await git(paths.get("first")!, "rev-parse", "HEAD"),
      );
      assert.equal(
        first().status,
        scenario === "noisy-process" ? "ahead" : "healthy",
      );
      assert.equal(first().aheadBy, scenario === "noisy-process" ? 1 : 0);
      assert.equal(first().currentBranch, "main");
      assert.ok(first().lastSyncAt);
      assert.equal((await calls())[0]?.path, paths.get("first"));
    } else if (scenario === "cancel-isolation") {
      const cancelled = await sync.startFleetSync("operator", {
        parallelism: 1,
        filter: { repos: ["first", "third"] },
      });
      const unrelated = await sync.syncSingleRepo("second", "operator");
      await waitFor(
        async () =>
          (await calls()).filter((call) => call.descendant).length === 2,
        "both owned processes",
      );
      await sync.cancelSync(cancelled.sessionId);
      assert.equal(sync.isSyncSessionActive(cancelled.sessionId), false);
      assert.equal(sync.isSyncSessionActive(unrelated.sessionId), true);
      const unrelatedPid = (await calls()).find(
        (call) => call.repo === "test/second" && call.pid,
      )?.pid;
      assert.ok(unrelatedPid);
      process.kill(unrelatedPid, 0);
      const operations = await finished(cancelled.sessionId);
      assert.equal(operations.length, 2);
      assert.ok(operations.every((op) => op.status === "cancelled"));
      assert.equal(
        (await calls()).some((call) => call.repo === "test/third"),
        false,
      );
      await Bun.write(join(directory, "local-second-release"), "release");
      assert.equal((await finished(unrelated.sessionId))[0]?.status, "success");
      assert.ok(
        await Bun.file(join(directory, "local-first-cleanup")).exists(),
      );
      await sync.cancelSync(cancelled.sessionId);
      assert.ok(
        (await finished(cancelled.sessionId)).every(
          (op) => op.status === "cancelled",
        ),
      );
    } else if (scenario === "cancel-force" || scenario === "deadline") {
      const created = await sync.syncSingleRepo("first", "operator", {
        timeoutSeconds: scenario === "deadline" ? 0.2 : 10,
      });
      if (scenario === "cancel-force") {
        await waitFor(
          async () => (await calls()).some((call) => call.descendant),
          "descendant startup",
        );
        await sync.cancelSync(created.sessionId);
      }
      const [operation] = await finished(created.sessionId);
      assert.ok(operation);
      assert.equal(
        operation?.status,
        scenario === "deadline" ? "failed" : "cancelled",
      );
      assert.equal(
        operation.errorCode,
        scenario === "deadline" ? "SYNC_TIMEOUT" : "SYNC_CANCELLED",
      );
      const ownedPid = (await calls()).find((call) => call.pid)?.pid;
      assert.ok(ownedPid);
      assert.throws(() => process.kill(ownedPid, 0));
      await Bun.sleep(scenario === "cancel-force" ? 900 : 100);
      assert.equal(
        await Bun.file(join(directory, "local-first-late")).exists(),
        false,
      );
      process.env["RU_SYNC_TEST_MODE"] = "successful-checkout";
      const retry = await sync.syncSingleRepo("first", "operator");
      assert.equal((await finished(retry.sessionId))[0]?.status, "success");
    } else if (scenario === "ownership") {
      const created = await sync.startFleetSync("operator", {
        parallelism: 1,
        filter: { repos: ["first", "second"] },
      });
      await waitFor(
        async () => (await calls()).some((call) => call.descendant),
        "first worker",
      );
      await assert.rejects(
        sync.syncSingleRepo("first", "other"),
        sync.SyncStateError,
      );
      await assert.rejects(
        sync.syncSingleRepo("second", "other"),
        sync.SyncStateError,
      );
      const alias = join(directory, "aliased-first");
      symlinkSync(paths.get("first")!, alias, "dir");
      db.update(fleetRepos)
        .set({ localPath: alias })
        .where(eq(fleetRepos.id, "third"))
        .run();
      await assert.rejects(
        sync.syncSingleRepo("third", "other"),
        sync.SyncStateError,
      );
      assert.equal(
        (await sync.getSyncHistory()).total,
        2,
        "Rejected starts create no work records",
      );
      await sync.cancelSync(created.sessionId);
      assert.ok(
        (await finished(created.sessionId)).every(
          (op) => op.status === "cancelled",
        ),
      );
      process.env["RU_SYNC_TEST_MODE"] = "successful-checkout";
      const starts = await Promise.allSettled([
        sync.syncSingleRepo("first", "one"),
        sync.syncSingleRepo("first", "two"),
      ]);
      assert.equal(
        starts.filter((result) => result.status === "fulfilled").length,
        1,
      );
      assert.equal(
        starts.filter((result) => result.status === "rejected").length,
        1,
      );
      for (const result of starts)
        if (result.status === "fulfilled")
          await finished(result.value.sessionId);
    } else if (scenario === "dry-run") {
      const absentPath = join(directory, "checkouts", "missing-first");
      db.update(fleetRepos)
        .set({ localPath: absentPath, isCloned: false, status: "unknown" })
        .where(eq(fleetRepos.id, "first"))
        .run();
      const before = first();
      const created = await sync.syncSingleRepo("first", "operator", {
        dryRun: true,
      });
      const [operation] = await finished(created.sessionId);
      assert.ok(operation);
      assert.equal(operation?.status, "success");
      assert.equal(operation.operation, "preview");
      assert.deepEqual(
        first(),
        before,
        "A preview must not claim a clone or sync occurred",
      );
      assert.equal(
        await Bun.file(join(absentPath, ".git", "HEAD")).exists(),
        false,
      );
    } else if (scenario === "partial-failure") {
      const created = await sync.startFleetSync("operator", {
        parallelism: 2,
        filter: { repos: ["first", "second"] },
      });
      const operations = await finished(created.sessionId);
      assert.equal(
        operations.find((op) => op.repoId === "first")?.status,
        "failed",
      );
      assert.equal(
        operations.find((op) => op.repoId === "first")?.errorCode,
        "RU_DIRTY",
      );
      assert.equal(
        operations.find((op) => op.repoId === "second")?.status,
        "success",
      );
      assert.equal(first().status, "dirty");
      assert.equal(first().hasUncommittedChanges, true);
      assert.equal(first().lastSyncAt, null);
    } else if (
      ["malformed-report", "wrong-repository", "skipped-report"].includes(
        scenario,
      )
    ) {
      const created = await sync.syncSingleRepo("first", "operator");
      const [operation] = await finished(created.sessionId);
      assert.ok(operation);
      assert.equal(operation?.status, "failed");
      assert.equal(
        operation.errorCode,
        scenario === "skipped-report" ? "RU_SKIPPED" : "RU_INVALID_RESPONSE",
      );
      assert.equal(first().lastSyncAt, null);
      assert.equal(first().status, "unknown");
    } else if (scenario === "unknown-owner") {
      db.insert(fleetSyncOps)
        .values({
          id: "interrupted-operation",
          repoId: "first",
          repoFullName: "test/first",
          operation: "pull",
          status: "running",
          correlationId: "interrupted-session",
          createdAt: new Date(),
          startedAt: new Date(),
        })
        .run();
      await assert.rejects(
        sync.syncSingleRepo("first", "operator"),
        sync.SyncStateError,
      );
      await assert.rejects(
        sync.cancelSync("interrupted-session"),
        sync.SyncStateError,
      );
      const operation = await sync.getSyncOperation("interrupted-operation");
      assert.equal(operation?.status, "running");
      assert.equal(operation?.completedAt, null);
      assert.equal((await sync.getSyncHistory()).total, 1);
      assert.deepEqual(await calls(), []);
    } else if (scenario === "shutdown") {
      const maintenance = await import("../services/maintenance.service");
      const firstSession = await sync.startFleetSync("operator", {
        parallelism: 1,
        filter: { repos: ["first", "third"] },
      });
      const secondSession = await sync.syncSingleRepo("second", "operator");
      await waitFor(
        async () =>
          (await calls()).filter((call) => call.descendant).length === 2,
        "shutdown candidates",
      );
      maintenance.enterMaintenance();
      await assert.rejects(
        sync.syncSingleRepo("first", "operator"),
        sync.SyncUnavailableError,
      );
      await sync.stopFleetSyncs();
      assert.deepEqual(sync.getActiveSyncSessions(), []);
      assert.ok(
        (await finished(firstSession.sessionId)).every(
          (op) => op.status === "cancelled",
        ),
      );
      assert.ok(
        (await finished(secondSession.sessionId)).every(
          (op) => op.status === "cancelled",
        ),
      );
      assert.equal(
        (await calls()).some((call) => call.repo === "test/third"),
        false,
      );
      maintenance.exitMaintenance();
    } else if (scenario === "maintenance-admission") {
      const maintenance = await import("../services/maintenance.service");
      const created = await sync.startFleetSync("operator", {
        parallelism: 1,
        filter: { repos: ["first", "third"] },
      });
      await waitFor(
        async () => (await calls()).some((call) => call.descendant),
        "first repository command",
      );
      maintenance.enterMaintenance();
      try {
        // The command already running may settle. Its status inspection and the
        // queued repository must not launch new processes after the fence.
        await Bun.write(join(directory, "local-first-release"), "release");
        const operations = await finished(created.sessionId);
        assert.ok(
          operations.every((operation) => operation.status === "cancelled"),
        );
        assert.ok(
          operations.every(
            (operation) => operation.errorCode === "SYNC_CANCELLED",
          ),
        );
        assert.equal(
          (await calls()).some((call) => call.repo === "test/third"),
          false,
        );
        assert.equal(first().lastSyncAt, null);
        assert.deepEqual(sync.getActiveSyncSessions(), []);
      } finally {
        maintenance.exitMaintenance();
      }
    } else if (scenario === "maintenance-before-spawn") {
      const maintenance = await import("../services/maintenance.service");
      const created = await sync.syncSingleRepo("first", "operator");
      // startFleetSync schedules workers before returning, but their config
      // preparation yields. Recheck immediately at spawn, not only at admission.
      maintenance.enterMaintenance();
      try {
        const operations = await finished(created.sessionId);
        assert.equal(operations[0]?.status, "cancelled");
        assert.deepEqual(await calls(), []);
        assert.equal(first().lastSyncAt, null);
      } finally {
        maintenance.exitMaintenance();
      }
    } else if (scenario === "request-validation") {
      const { ru } = await import("../routes/ru");
      for (const route of ["/sync", "/sync/repo/first"]) {
        for (const body of ['{"filter":', "not-json", '"not an object"']) {
          const response = await ru.request(route, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body,
          });
          assert.equal(response.status, 400, await response.text());
        }
      }
      for (const filter of [
        { group: "" },
        { owner: "  " },
        {},
        { ownre: "test" },
      ]) {
        const response = await ru.request("/sync", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ filter }),
        });
        assert.equal(response.status, 400, await response.text());
      }
      assert.equal((await sync.getSyncHistory()).total, 0);
      assert.deepEqual(await calls(), []);
      // An omitted body remains supported for the explicitly addressed repo.
      const response = await ru.request("/sync/repo/first", { method: "POST" });
      assert.equal(response.status, 201, await response.clone().text());
      await waitFor(
        () => sync.getActiveSyncSessions().length === 0,
        "default single-repo request",
      );
      const history = await sync.getSyncHistory();
      assert.equal(history.total, 1);
      assert.equal(history.operations[0]?.repoId, "first");
      assert.equal(history.operations[0]?.status, "success");
    } else if (scenario === "shutdown-journal-failure") {
      const firstSession = await sync.syncSingleRepo("first", "operator");
      const secondSession = await sync.syncSingleRepo("second", "operator");
      await waitFor(
        async () =>
          (await calls()).filter((call) => call.descendant).length === 2,
        "shutdown journal failure candidates",
      );
      sqlite.exec(`CREATE TRIGGER fail_first_sync_cancellation BEFORE UPDATE OF status ON fleet_sync_ops
        WHEN NEW.repo_id = 'first' AND NEW.status = 'cancelled'
        BEGIN SELECT RAISE(FAIL, 'simulated journal write failure'); END;`);
      try {
        await assert.rejects(sync.stopFleetSyncs(), AggregateError);
        assert.deepEqual(
          sync.getActiveSyncSessions(),
          [],
          "Every process owner must settle before shutdown rejects",
        );
        assert.equal(
          (await sync.getSyncHistory({ sessionId: firstSession.sessionId }))
            .operations[0]?.status,
          "running",
          "An unrecordable outcome must remain uncertain",
        );
        assert.equal(
          (await finished(secondSession.sessionId))[0]?.status,
          "cancelled",
        );
        for (const call of await calls()) {
          if (call.pid) assert.throws(() => process.kill(call.pid!, 0));
        }
      } finally {
        sqlite.exec("DROP TRIGGER fail_first_sync_cancellation");
      }
    } else if (
      ["cross-worker-alias", "cross-worker-default-alias"].includes(scenario)
    ) {
      const defaultAlias = scenario === "cross-worker-default-alias";
      const alias = defaultAlias
        ? join(process.env["RU_SYNC_TEST_PROJECTS_DIR"]!, "third")
        : join(directory, "remote-alias");
      if (defaultAlias)
        mkdirSync(process.env["RU_SYNC_TEST_PROJECTS_DIR"]!, {
          recursive: true,
        });
      symlinkSync(paths.get("first")!, alias, "dir");
      db.update(fleetRepos)
        .set({ localPath: defaultAlias ? null : alias })
        .where(eq(fleetRepos.id, "third"))
        .run();
      const owned = await sync.syncSingleRepo("first", "local-worker");
      await waitFor(
        async () => (await calls()).some((call) => call.descendant),
        "locally owned checkout",
      );
      const remote = Bun.spawn(
        [
          process.execPath,
          "--eval",
          [
            'import assert from "node:assert/strict";',
            `const sync = await import(${JSON.stringify(new URL("../services/ru-sync.service.ts", import.meta.url).href)});`,
            `const { updateFleetRepo } = await import(${JSON.stringify(new URL("../services/ru-fleet.service.ts", import.meta.url).href)});`,
            "try {",
            "  assert.deepEqual(sync.getActiveSyncSessions(), []);",
            '  await assert.rejects(sync.syncSingleRepo("third", "remote-worker"), sync.SyncStateError);',
            `  await assert.rejects(updateFleetRepo("first", { localPath: ${JSON.stringify(paths.get("second"))} }), sync.SyncStateError);`,
            "  assert.equal((await sync.getSyncHistory()).total, 1);",
            '  process.stdout.write("remote ownership blocked\\n");',
            "} finally { await sync.stopFleetSyncs(); }",
          ].join("\n"),
        ],
        { env: process.env, stdout: "pipe", stderr: "pipe" },
      );
      const remoteTimer = setTimeout(() => remote.kill("SIGKILL"), 6000);
      try {
        const [code, stdout, stderr] = await Promise.all([
          remote.exited,
          new Response(remote.stdout).text(),
          new Response(remote.stderr).text(),
        ]);
        assert.equal(code, 0, stderr);
        assert.equal(stdout, "remote ownership blocked\n");
      } finally {
        clearTimeout(remoteTimer);
        if (remote.exitCode === null) remote.kill("SIGKILL");
        await remote.exited;
      }
      assert.equal((await calls()).filter((call) => call.pid).length, 1);
      assert.equal(sync.isSyncSessionActive(owned.sessionId), true);
      assert.equal(first().localPath, paths.get("first"));
      await sync.cancelSync(owned.sessionId);
    } else if (scenario === "unresolved-path-owner") {
      for (const id of ["first", "third"])
        db.update(fleetRepos)
          .set({ localPath: null })
          .where(eq(fleetRepos.id, id))
          .run();
      db.insert(fleetSyncOps)
        .values({
          id: "unknown-checkout-operation",
          repoId: "third",
          repoFullName: "test/third",
          operation: "preview",
          status: "running",
          correlationId: "other-gateway-unknown-path",
          createdAt: new Date(),
        })
        .run();
      // The current native defaults resolve first and third to distinct paths.
      // They cannot establish which path a previous process actually owns.
      await assert.rejects(
        sync.syncSingleRepo("first", "operator"),
        /without a recorded checkout path/,
      );
      await assert.rejects(
        sync.syncSingleRepo("second", "operator"),
        sync.SyncStateError,
      );
      assert.equal(
        first().localPath,
        null,
        "Rejected admission must not persist a guessed path",
      );
      assert.equal((await sync.getSyncHistory()).total, 1);
      assert.equal(
        (await calls()).some((call) => call.pid),
        false,
      );
      // A terminal journal outcome, rather than a guessed PID or timeout,
      // releases the guard. This test supplies that recorded outcome directly.
      db.update(fleetSyncOps)
        .set({ status: "failed", completedAt: new Date() })
        .where(eq(fleetSyncOps.id, "unknown-checkout-operation"))
        .run();
      const admitted = await sync.syncSingleRepo("second", "operator");
      assert.equal((await finished(admitted.sessionId))[0]?.status, "success");
    } else if (scenario === "default-layouts") {
      const root = process.env["RU_SYNC_TEST_PROJECTS_DIR"]!;
      for (const layout of ["flat", "owner-repo", "full"]) {
        process.env["RU_SYNC_TEST_LAYOUT"] = layout;
        const expectedPath =
          layout === "flat"
            ? join(root, "first")
            : layout === "owner-repo"
              ? join(root, "test", "first")
              : join(root, "github.com", "test", "first");
        mkdirSync(expectedPath, { recursive: true });
        await git(expectedPath, "init", "-q", "-b", "main");
        await git(
          expectedPath,
          "-c",
          "user.name=Sync Test",
          "-c",
          "user.email=sync@example.invalid",
          "commit",
          "-q",
          "--allow-empty",
          "-m",
          "native layout",
        );
        await git(expectedPath, "branch", "baseline");
        await git(expectedPath, "branch", "--set-upstream-to=baseline", "main");
        db.update(fleetRepos)
          .set({ localPath: null })
          .where(eq(fleetRepos.id, "first"))
          .run();
        const admitted = await sync.syncSingleRepo("first", "operator");
        assert.equal(
          first().localPath,
          expectedPath,
          "Path ownership is persisted at admission, before process completion",
        );
        assert.deepEqual(admitted.targets, [
          { repoId: "first", fullName: "test/first", path: expectedPath },
        ]);
        assert.equal(
          (await finished(admitted.sessionId))[0]?.status,
          "success",
        );
        assert.equal(
          (await calls()).filter((call) => call.pid).at(-1)?.path,
          expectedPath,
        );
      }
      assert.equal(
        (await calls()).filter((call) => call.command === "config").length,
        3,
      );
    } else if (scenario === "default-preview") {
      db.update(fleetRepos)
        .set({ localPath: null, isCloned: false })
        .where(eq(fleetRepos.id, "first"))
        .run();
      const before = first();
      const admitted = await sync.syncSingleRepo("first", "operator", {
        dryRun: true,
      });
      const path = join(process.env["RU_SYNC_TEST_PROJECTS_DIR"]!, "first");
      assert.deepEqual(admitted.targets, [
        { repoId: "first", fullName: "test/first", path },
      ]);
      assert.deepEqual(first(), before);
      const [operation] = await finished(admitted.sessionId);
      assert.equal(operation?.operation, "preview");
      assert.equal(operation?.status, "success");
      assert.deepEqual(
        first(),
        before,
        "Preview must not persist a path or checkout metadata",
      );
      assert.equal(await Bun.file(join(path, ".git", "HEAD")).exists(), false);
    } else if (scenario === "invalid-config") {
      db.update(fleetRepos)
        .set({ localPath: null })
        .where(eq(fleetRepos.id, "first"))
        .run();
      await assert.rejects(
        sync.syncSingleRepo("first", "operator"),
        sync.SyncUnavailableError,
      );
      assert.equal((await sync.getSyncHistory()).total, 0);
      assert.equal(first().localPath, null);
      assert.equal(
        (await calls()).some((call) => call.pid),
        false,
      );
    } else if (scenario === "default-path-collision") {
      const root = process.env["RU_SYNC_TEST_PROJECTS_DIR"]!;
      mkdirSync(root, { recursive: true });
      symlinkSync(paths.get("second")!, join(root, "first"), "dir");
      db.update(fleetRepos)
        .set({ localPath: null })
        .where(eq(fleetRepos.id, "first"))
        .run();
      await assert.rejects(
        sync.startFleetSync("operator", {
          filter: { repos: ["first", "second"] },
        }),
        sync.SyncValidationError,
      );
      assert.equal(first().localPath, null);
      assert.equal((await sync.getSyncHistory()).total, 0);
      assert.equal(
        (await calls()).some((call) => call.pid),
        false,
      );
    } else if (scenario === "config-shutdown") {
      db.update(fleetRepos)
        .set({ localPath: null })
        .where(eq(fleetRepos.id, "first"))
        .run();
      const pending = assert.rejects(
        sync.syncSingleRepo("first", "operator"),
        sync.SyncUnavailableError,
      );
      await waitFor(
        async () => (await calls()).some((call) => call.configPid),
        "configuration preparation process",
      );
      await sync.stopFleetSyncs();
      await pending;
      assert.equal((await sync.getSyncHistory()).total, 0);
      assert.equal(first().localPath, null);
      for (const call of await calls())
        if (call.configPid)
          assert.throws(() => process.kill(call.configPid!, 0));
    } else if (scenario === "session-history") {
      const { ru } = await import("../routes/ru");
      const preview = await sync.startFleetSync("preview-operator", {
        dryRun: true,
        filter: { repos: ["first", "second"] },
      });
      await finished(preview.sessionId);
      const old = new Date(Date.now() - 86_400_000);
      db.insert(fleetSyncOps)
        .values({
          id: "unresolved-operation",
          repoId: "third",
          repoFullName: "test/third",
          operation: "pull",
          status: "running",
          correlationId: "other-gateway",
          triggeredBy: "remote",
          createdAt: old,
        })
        .run();
      const summaries = sync.getSyncSessions({ limit: 1 });
      assert.equal(summaries.total, 2);
      assert.equal(summaries.sessions.length, 1);
      assert.equal(summaries.sessions[0]?.sessionId, preview.sessionId);
      assert.equal(summaries.sessions[0]?.completed, 2);
      assert.equal(summaries.sessions[0]?.preview, true);
      assert.equal(summaries.sessions[0]?.localOwner, false);
      assert.ok(summaries.sessions[0]?.completedAt);
      const unresolved = sync.getSyncSessions({ sessionId: "other-gateway" })
        .sessions[0];
      assert.equal(unresolved?.running, 1);
      assert.equal(unresolved?.localOwner, false);
      assert.equal(unresolved?.completedAt, null);
      assert.equal(
        (await sync.getSyncStats(new Date(Date.now() - 60_000))).total,
        2,
      );
      const response = await ru.request("/sync/sessions?limit=1");
      assert.equal(response.status, 200);
      const page = await response.json();
      assert.equal(page.total, 2);
      assert.equal(page.hasMore, true);
      const operationPage = await (
        await ru.request(`/sync/history?sessionId=${preview.sessionId}&limit=1`)
      ).json();
      assert.equal(operationPage.total, 2);
      assert.equal(operationPage.hasMore, true);
      for (const query of [
        "limit=0",
        "limit=1junk",
        "offset=-1",
        "status=unsupported",
      ]) {
        assert.equal((await ru.request(`/sync/history?${query}`)).status, 400);
      }
      assert.equal((await ru.request("/sync/sessions?limit=101")).status, 400);
      assert.equal(
        (await ru.request("/sync/stats?since=invalid-date")).status,
        400,
      );
      const cancel = await ru.request("/sync/other-gateway/cancel", {
        method: "POST",
      });
      assert.equal(cancel.status, 409);
      assert.equal(
        sync.getSyncSessions({ sessionId: "other-gateway" }).sessions[0]
          ?.status,
        "running",
      );
    } else if (scenario === "validation") {
      const invalidOptions: NonNullable<
        Parameters<typeof sync.startFleetSync>[1]
      >[] = [
        { force: true },
        { parallelism: 0 },
        { parallelism: 1.5 },
        { timeoutSeconds: 0 },
        { timeoutSeconds: Number.NaN },
        { filter: { repos: [] } },
        { filter: { owner: "test", group: "team" } },
        { filter: { owner: "" } },
        { filter: { group: "  " } },
        { filter: {} },
      ];
      for (const options of invalidOptions) {
        await assert.rejects(
          sync.startFleetSync("operator", options),
          sync.SyncValidationError,
        );
      }
      await assert.rejects(
        sync.syncSingleRepo("missing", "operator"),
        /not found/,
      );
      await assert.rejects(
        sync.startFleetSync("operator", {
          filter: { repos: ["first", "missing"] },
        }),
        /not found/,
      );
      assert.equal((await sync.getSyncHistory()).total, 0);
      assert.deepEqual(await calls(), []);
    }
  } finally {
    await Promise.all(
      sync
        .getActiveSyncSessions()
        .map((session) => sync.cancelSync(session.sessionId)),
    );
  }
}

const childScenario = process.env["FLYWHEEL_RU_SYNC_TEST_SCENARIO"];
if (import.meta.main && childScenario) {
  assert.ok(scenarios.includes(childScenario as Scenario));
  await exerciseSync(childScenario as Scenario);
  process.stdout.write("passed\n");
} else {
  test.each(scenarios)("RU sync lifecycle: %s", async (scenario) => {
    const child = Bun.spawn([process.execPath, import.meta.path], {
      cwd: resolve(import.meta.dir, "../../../.."),
      env: {
        ...process.env,
        FLYWHEEL_RU_SYNC_TEST_SCENARIO: scenario,
        DB_FILE_NAME: ":memory:",
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        JWT_SECRET: "",
        GATEWAY_ADMIN_KEY: "",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 12_000);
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
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
    }
  }, 14_000);
}
