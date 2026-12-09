import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Hono } from "hono";
import { sqlite } from "../db";
import type { AuthContext } from "../middleware/auth";
import { instanceBackups } from "../routes/instance-backups";
import { createMinimalContext } from "../services/handoff-context.service";
import { getHandoff, initiateHandoff } from "../services/handoff.service";
import {
  type InstanceBackupManifest,
  InstanceBackupService,
  type StagedDatabaseRecovery,
} from "../services/instance-backup.service";

const opened: Database[] = [];
let previousBackupDirectory: string | undefined;
let previousAdminKey: string | undefined;

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "flywheel-instance-backup-"));
  const database = new Database(join(directory, "source.sqlite"), {
    strict: true,
  });
  opened.push(database);
  database.exec("PRAGMA journal_mode = WAL");
  database.exec("PRAGMA foreign_keys = ON");
  database.exec(
    "CREATE TABLE documents (id TEXT PRIMARY KEY, body TEXT NOT NULL)",
  );
  database.exec(
    "CREATE TABLE revisions (id TEXT PRIMARY KEY, document_id TEXT NOT NULL REFERENCES documents(id), body TEXT NOT NULL)",
  );
  database.exec(
    "CREATE TABLE ws_event_log (id TEXT PRIMARY KEY, workspace_id TEXT, payload TEXT NOT NULL)",
  );
  database.exec(
    "CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash TEXT NOT NULL, created_at NUMERIC)",
  );
  database
    .query("INSERT INTO documents VALUES (?, ?)")
    .run("document", "original document");
  database
    .query("INSERT INTO revisions VALUES (?, ?, ?)")
    .run("revision", "document", "original revision");
  database
    .query("INSERT INTO ws_event_log VALUES (?, ?, ?)")
    .run("event", "workspace-a", JSON.stringify({ event: "persisted" }));
  database
    .query("INSERT INTO __drizzle_migrations VALUES (?, ?, ?)")
    .run(1, "migration-one", 1234);
  const backupDirectory = join(directory, "snapshots");
  const service = new InstanceBackupService({
    database,
    directory: backupDirectory,
  });
  return { directory, database, backupDirectory, service };
}

function privateMode(path: string): number {
  return statSync(path).mode & 0o777;
}

function snapshotPath(directory: string, id: string): string {
  return join(directory, id, "database.sqlite");
}

function manifestPath(directory: string, id: string): string {
  return join(directory, id, "manifest.json");
}

function createApp(isAdmin = true) {
  const app = new Hono<{ Variables: { auth: AuthContext } }>();
  app.use("*", async (c, next) => {
    c.set("auth", {
      isAdmin,
      userId: "backup-test-reviewer",
      workspaceIds: [],
    });
    await next();
  });
  app.route("/instance-backups", instanceBackups);
  return app;
}

beforeEach(() => {
  previousBackupDirectory = process.env["GATEWAY_BACKUP_DIR"];
  previousAdminKey = process.env["GATEWAY_ADMIN_KEY"];
});

afterEach(() => {
  for (const database of opened.splice(0)) database.close();
  if (previousBackupDirectory === undefined)
    delete process.env["GATEWAY_BACKUP_DIR"];
  else process.env["GATEWAY_BACKUP_DIR"] = previousBackupDirectory;
  if (previousAdminKey === undefined) delete process.env["GATEWAY_ADMIN_KEY"];
  else process.env["GATEWAY_ADMIN_KEY"] = previousAdminKey;
  // Fixtures remain in the system temporary directory; no recovery file is deleted.
});

describe("Protected instance database snapshots and staged recovery", () => {
  test("keeps the gateway responsive while a file-backed snapshot is created and staged", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flywheel-worker-roundtrip-"));
    const route = new URL("../routes/instance-backups.ts", import.meta.url)
      .pathname;
    const db = new URL("../db/index.ts", import.meta.url).pathname;
    const program = `
      import { instanceBackups } from ${JSON.stringify(route)};
      import { sqlite } from ${JSON.stringify(db)};
      import { Database } from "bun:sqlite";
      import { Hono } from "hono";
      const app = new Hono();
      app.use("*", async (c, next) => { c.set("auth", { isAdmin: true }); await next(); });
      app.route("/instance-backups", instanceBackups);
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
      let ticks = 0;
      const timer = setInterval(() => ticks++, 1);
      async function post(path, body) {
        const previous = ticks;
        const response = await fetch(new URL(path, server.url), {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
        });
        return { status: response.status, body: await response.json(), responsive: ticks > previous };
      }
      try {
        sqlite.exec("CREATE TABLE worker_probe AS SELECT 'before' AS value");
        const failed = await post("/instance-backups/bkp_01ARZ3NDEKTSV4RRFFQ69G5FAV/restore", {});
        const backup = await post("/instance-backups", {scope:"instance", label:"Operator snapshot"});
        if (backup.status !== 201) throw new Error(JSON.stringify(backup));
        sqlite.exec("UPDATE worker_probe SET value = 'after'");
        const stage = await post("/instance-backups/" + backup.body.data.id + "/restore", {});
        if (stage.status !== 200) throw new Error(JSON.stringify(stage));
        const listing = await (await fetch(new URL("/instance-backups/staged?limit=1", server.url))).json();
        const checked = await post("/instance-backups/staged/" + listing.data[0].stageId + "/verify", {});
        if (checked.status !== 200) throw new Error(JSON.stringify(checked));
        const restored = new Database(stage.body.data.databasePath, { readonly: true });
        console.log(JSON.stringify({
          failed: [failed.status, failed.body.error.details.code], createResponsive: backup.responsive,
          stageResponsive: stage.responsive, original: sqlite.query("SELECT value FROM worker_probe").get().value,
          copy: restored.query("SELECT value FROM worker_probe").get().value,
          staged: stage.body.data.integrityVerified, activated: stage.body.data.activated,
          summaryOnly: Object.keys(listing.data[0]).sort(), checkResponsive: checked.responsive,
          recoveredInstructions: checked.body.data.startup.environment.DB_FILE_NAME === stage.body.data.databasePath,
        }));
        restored.close();
      } finally { clearInterval(timer); await server.stop(true); }
    `;
    const child = Bun.spawn([process.execPath, "--eval", program], {
      cwd: new URL("../..", import.meta.url).pathname,
      env: {
        ...process.env,
        DB_FILE_NAME: join(directory, "gateway.db"),
        GATEWAY_BACKUP_DIR: join(directory, "snapshots"),
        DB_AUTO_MIGRATE: "true",
        NODE_ENV: "production",
        BUN_TEST: "0",
        LOG_LEVEL: "silent",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [status, output, errors] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect({ status, errors }).toEqual({ status: 0, errors: "" });
    expect(JSON.parse(output)).toEqual({
      failed: [404, "BACKUP_NOT_FOUND"],
      createResponsive: true,
      stageResponsive: true,
      original: "after",
      copy: "before",
      staged: true,
      activated: false,
      summaryOnly: ["backupId", "createdAt", "stageId"],
      checkResponsive: true,
      recoveredInstructions: true,
    });
  }, 20_000);

  test("reopens stages after restart, pages past interrupted copies, and verifies after original backup retirement", () => {
    const { service, database, backupDirectory } = fixture();
    expect(service.listStages(1)).toEqual({ items: [], hasMore: false });
    const backup = service.create({ scope: "instance" });
    const first = service.stage(backup.id);
    const second = service.stage(backup.id);
    const ids = [first.stageId, second.stageId].sort().reverse();
    const root = join(backupDirectory, "staged");
    mkdirSync(join(root, "stage_7ZZZZZZZZZZZZZZZZZZZZZZZZZ"), { mode: 0o700 });
    const restarted = new InstanceBackupService({
      database,
      directory: backupDirectory,
    });
    const page = restarted.listStages(1);
    expect(page.items.map((item) => item.stageId)).toEqual([ids[0]!]);
    expect(page.hasMore).toBe(true);
    // A keyset cursor remains valid after its boundary directory disappears.
    renameSync(join(root, ids[0]!), join(root, "offline-copy"));
    const next = restarted.listStages(1, page.nextCursor);
    expect(next).toEqual({
      items: [
        {
          stageId: ids[1],
          backupId: backup.id,
          createdAt: (first.stageId === ids[1] ? first : second).createdAt,
        },
      ],
      hasMore: false,
    });
    renameSync(
      join(backupDirectory, backup.id),
      join(backupDirectory, "retired-original"),
    );
    const expected = first.stageId === ids[1] ? first : second;
    expect(restarted.verifyStage(expected.stageId)).toEqual(expected);
    // Older manifests have fewer instructions. Never execute or return
    // arbitrary instructions read from a writable filesystem.
    const manifest = join(dirname(expected.databasePath), "manifest.json");
    const old = JSON.parse(readFileSync(manifest, "utf8"));
    old.quarantine.instructions = [
      old.quarantine.instructions[0],
      "untrusted instruction",
    ];
    old.startup.instructions = ["untrusted startup instruction"];
    writeFileSync(manifest, JSON.stringify(old));
    const verified = restarted.verifyStage(expected.stageId);
    expect(verified.quarantine.instructions).toEqual([
      expected.quarantine.instructions[0]!,
    ]);
    expect(verified.startup.instructions.join(" ")).not.toContain("untrusted");
    expect(verified.startup.environment).toEqual(expected.startup.environment);
  });

  test("stage verification rejects active databases, altered copies, unsafe paths and unsafe startup configuration", () => {
    const { service, backupDirectory } = fixture();
    const backup = service.create({ scope: "instance" });
    const stage = service.stage(backup.id);
    const path = stage.databasePath;
    const fd = new Database(path, { readonly: true });
    const active = new InstanceBackupService({
      database: fd,
      directory: backupDirectory,
    });
    expect(() => active.verifyStage(stage.stageId)).toThrow(/running database/);
    fd.close();
    const manifest = join(dirname(path), "manifest.json");
    const saved = readFileSync(manifest, "utf8");
    const invalid = JSON.parse(saved);
    invalid.startup.environment.DB_FILE_NAME = "/tmp/untrusted";
    writeFileSync(manifest, JSON.stringify(invalid));
    expect(() => service.verifyStage(stage.stageId)).toThrow(
      /manifest or startup/,
    );
    writeFileSync(manifest, saved);
    const edit = new Database(path);
    edit.exec("UPDATE documents SET body = 'modified'");
    edit.close();
    expect(() => service.verifyStage(stage.stageId)).toThrow(
      /published checksum/,
    );
    const wal = new Database(path);
    wal.exec(
      "PRAGMA journal_mode = WAL; BEGIN IMMEDIATE; UPDATE documents SET body = 'in progress'",
    );
    try {
      expect(() => service.verifyStage(stage.stageId)).toThrow(
        /WAL or journal/,
      );
    } finally {
      wal.exec("ROLLBACK");
      wal.close();
    }
    expect(() => service.verifyStage(stage.stageId)).toThrow(/WAL mode/);
    renameSync(path, path + ".saved");
    symlinkSync(path + ".saved", path);
    expect(() => service.verifyStage(stage.stageId)).toThrow(/symbolic links/);
    expect(() => service.verifyStage("../" + stage.stageId)).toThrow(
      /Invalid staged recovery ID/,
    );
  });

  test("stage inventory and verification enforce administrator access, cursor validation, and request shape", async () => {
    process.env["GATEWAY_ADMIN_KEY"] = "stage-admin";
    const path = "/instance-backups/staged";
    const verify = path + "/stage_01ARZ3NDEKTSV4RRFFQ69G5FAV/verify";
    const reader = createApp(false);
    const admin = createApp(true);
    expect((await reader.request(path)).status).toBe(403);
    expect((await reader.request(verify, { method: "POST" })).status).toBe(403);
    expect((await admin.request(path + "?limit=0")).status).toBe(400);
    expect((await admin.request(path + "?startingAfter=foreign")).status).toBe(
      400,
    );
    expect(
      (
        await admin.request(verify, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ databasePath: "/tmp/other" }),
        })
      ).status,
    ).toBe(400);
  });

  test("reverification refuses incompatible schema and foreign-key corruption even with a matching staged checksum", () => {
    const { service, database } = fixture();
    const backup = service.create({ scope: "instance" });
    const stage = service.stage(backup.id);
    database.exec("CREATE TABLE schema_drift(id INTEGER PRIMARY KEY)");
    expect(() => service.verifyStage(stage.stageId)).toThrow(
      /schema or migration history/,
    );
    const copy = new Database(stage.databasePath);
    copy.exec(
      "PRAGMA foreign_keys = OFF; INSERT INTO revisions VALUES ('broken', 'absent', 'orphan')",
    );
    copy.close();
    const file = join(dirname(stage.databasePath), "manifest.json");
    const manifest = JSON.parse(readFileSync(file, "utf8"));
    manifest.checksumSha256 = createHash("sha256")
      .update(readFileSync(stage.databasePath))
      .digest("hex");
    writeFileSync(file, JSON.stringify(manifest));
    expect(() => service.verifyStage(stage.stageId)).toThrow(
      /foreign_key_check/,
    );
  });

  test.each([
    false,
    true,
  ])("staging revokes pre-snapshot pipeline votes and preserves hard execution budgets (durable gates: %p)", (withGates) => {
    const { database, service, backupDirectory } = fixture();
    database.exec(`
      CREATE TABLE pipeline_runs (id TEXT PRIMARY KEY, status TEXT, error_code TEXT, error_message TEXT);
      CREATE TABLE pipeline_run_snapshots (run_id TEXT PRIMARY KEY, definition TEXT, execution_state TEXT);
      INSERT INTO pipeline_runs (id,status) VALUES ('waiting','running'),('suspended','paused'),('finished','completed');
    `);
    const records = [
      {
        userId: "first-reviewer",
        decision: "approved",
        timestamp: new Date().toISOString(),
      },
    ];
    const invocationKey = '["review"]';
    const admission = {
      records,
      invocationKey,
      deadline: 9_000,
      stepDeadline: 12_000,
    };
    const saved = {
      approvals: { review: admission },
      tree: { rootRunId: "retained" },
    };
    const legacySaved = {
      ...saved,
      approvals: { review: { records, deadline: 9_000 } },
    };
    const original = (id: string) =>
      id === "suspended" && withGates ? legacySaved : saved;
    const definition = {
      steps: [
        {
          id: "review",
          timeout: 12_000,
          config: { type: "approval", config: { timeout: 9_000 } },
        },
      ],
    };
    for (const id of ["waiting", "suspended", "finished"]) {
      database
        .query("INSERT INTO pipeline_run_snapshots VALUES (?, ?, ?)")
        .run(id, JSON.stringify(definition), JSON.stringify(original(id)));
    }
    const gates = (db: Database) =>
      db.query("SELECT * FROM pipeline_approval_gates ORDER BY run_id").all();
    if (withGates) {
      database.exec(
        readFileSync(
          new URL(
            "../db/migrations/0035_pipeline_approval_gates.sql",
            import.meta.url,
          ),
          "utf8",
        ),
      );
      for (const id of ["waiting", "suspended", "finished"]) {
        database
          .query(
            "INSERT INTO pipeline_approval_gates VALUES (?, 'review', ?, ?, 0, ?, 2, 9000, ?, ?)",
          )
          .run(
            id,
            id + "-gate",
            invocationKey,
            '["first-reviewer","second-reviewer"]',
            Number(id === "waiting"),
            JSON.stringify(records),
          );
      }
    }
    const originalGates = withGates ? gates(database) : [];
    const approvals = (db: Database, id: string) =>
      JSON.parse(
        db
          .query<{ execution_state: string }, [string]>(
            "SELECT execution_state FROM pipeline_run_snapshots WHERE run_id = ?",
          )
          .get(id)!.execution_state,
      );
    const backup = service.create({ scope: "instance" });
    const stage = service.stage(backup.id);
    const staged = new Database(stage.databasePath);
    const archived = new Database(snapshotPath(backupDirectory, backup.id), {
      readonly: true,
    });
    opened.push(staged, archived);
    expect(service.verifyStage(stage.stageId).integrityVerified).toBe(true);
    for (const id of ["waiting", "suspended"]) {
      expect(approvals(staged, id)).toEqual({
        approvals: {
          review: { records: [], invocationKey, stepDeadline: 12_000 },
        },
        tree: saved.tree,
      });
      expect(approvals(database, id)).toEqual(original(id));
      expect(approvals(archived, id)).toEqual(original(id));
    }
    expect(approvals(staged, "finished")).toEqual(saved);
    if (withGates) {
      expect(stage.quarantine.quarantined["pipeline_approval_gates"]).toBe(2);
      expect(gates(staged)).toEqual(
        originalGates.filter(
          (row) => (row as { run_id: string }).run_id === "finished",
        ),
      );
      expect(gates(database)).toEqual(originalGates);
      expect(gates(archived)).toEqual(originalGates);
      // An already-published stage from before this fix can have a correct
      // checksum and still carry reusable consent. Reverification must fail.
      staged.exec(
        "INSERT INTO pipeline_approval_gates SELECT 'waiting',step_id,gate_id,invocation_key,requires_id,approvers,quorum,deadline,active,votes FROM pipeline_approval_gates WHERE run_id = 'finished'",
      );
      const path = join(dirname(stage.databasePath), "manifest.json");
      const manifest = JSON.parse(readFileSync(path, "utf8"));
      manifest.checksumSha256 = createHash("sha256")
        .update(readFileSync(stage.databasePath))
        .digest("hex");
      writeFileSync(path, JSON.stringify(manifest));
      expect(() => service.verifyStage(stage.stageId)).toThrow(
        /stage a fresh copy/i,
      );
    } else {
      expect(
        stage.quarantine.quarantined["pipeline_approval_gates"],
      ).toBeUndefined();
    }
  });

  test("staging rotates pending pipeline webhook IDs while preserving deadlines and accepted receipts", () => {
    const { database, service, backupDirectory } = fixture();
    database.exec(`
      CREATE TABLE pipeline_runs (id TEXT PRIMARY KEY, status TEXT, error_code TEXT, error_message TEXT);
      INSERT INTO pipeline_runs (id,status) VALUES ('live','running'),('paused','paused'),('terminal','completed');
    `);
    database.exec(
      readFileSync(
        new URL(
          "../db/migrations/0034_pipeline_webhook_waits.sql",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    const put = database.query(
      "INSERT INTO pipeline_webhook_waits VALUES (?, ?, 'hook', ?, 100, 20000, ?, ?, ?, ?)",
    );
    const tokenHash = createHash("sha256").update("saved-token").digest("hex");
    put.run("live", "pending", crypto.randomUUID(), tokenHash, 1, null, null);
    put.run(
      "paused",
      "inactive",
      crypto.randomUUID(),
      tokenHash,
      0,
      null,
      null,
    );
    put.run(
      "live",
      "accepted",
      crypto.randomUUID(),
      tokenHash,
      1,
      150,
      '{"received":true}',
    );
    put.run(
      "terminal",
      "completed",
      crypto.randomUUID(),
      tokenHash,
      0,
      140,
      '{"ok":true}',
    );
    const rows = (db: Database) =>
      db
        .query<{ invocation_key: string; wait_id: string; active: number }, []>(
          "SELECT * FROM pipeline_webhook_waits ORDER BY invocation_key",
        )
        .all();
    const original = rows(database);
    const backup = service.create({ scope: "instance" });
    const archived = new Database(snapshotPath(backupDirectory, backup.id), {
      readonly: true,
    });
    opened.push(archived);
    const seen = new Set(original.map((wait) => wait.wait_id));
    for (let i = 0; i < 2; i++) {
      const stage = service.stage(backup.id);
      const staged = new Database(stage.databasePath, { readonly: true });
      opened.push(staged);
      expect(stage.quarantine.quarantined["pipeline_webhook_waits"]).toBe(2);
      for (const wait of rows(staged)) {
        const previous = original.find(
          (row) => row.invocation_key === wait.invocation_key,
        )!;
        if (["pending", "inactive"].includes(wait.invocation_key)) {
          expect(wait.wait_id).toMatch(/^[0-9a-f-]{36}$/);
          expect(seen.has(wait.wait_id)).toBe(false);
          seen.add(wait.wait_id);
          expect(wait).toEqual({
            ...previous,
            wait_id: wait.wait_id,
            active: 0,
          });
        } else {
          expect(wait).toEqual(previous);
        }
      }
      expect(service.verifyStage(stage.stageId).stageId).toBe(stage.stageId);
      // Earlier stages can include paused callbacks that are already inactive,
      // but still retain the callback ID known to the original sender.
      const path = join(dirname(stage.databasePath), "manifest.json");
      const manifest = JSON.parse(readFileSync(path, "utf8"));
      delete manifest.quarantine.quarantined.pipeline_webhook_waits;
      writeFileSync(path, JSON.stringify(manifest));
      expect(() => service.verifyStage(stage.stageId)).toThrow(
        /stage a fresh copy/i,
      );
    }
    expect(rows(archived)).toEqual(original);
    expect(rows(database)).toEqual(original);
  });

  test("a restored gateway cannot accept a copied offer or broadcast replacement offers on startup", async () => {
    const { service, database, backupDirectory } = fixture();
    const initiated = await initiateHandoff({
      sourceAgentId: "restore-source-" + crypto.randomUUID(),
      targetAgentId: "receiver",
      projectId: "recovery",
      reason: "session_limit",
      context: createMinimalContext("Save work", "Verified progress"),
      resourceManifest: {
        fileReservations: [],
        checkpoints: [],
        pendingMessages: [],
        activeSubscriptions: [],
      },
      preferences: { fallbackBehavior: "broadcast" },
    });
    expect(initiated.success).toBe(true);
    const base = getHandoff(initiated.handoffId!)!;
    const { sql } = sqlite
      .query<{ sql: string }, []>(
        "SELECT sql FROM sqlite_schema WHERE name = 'handoff_records'",
      )
      .get()!;
    database.exec(sql);
    const insert = database.query(`INSERT INTO handoff_records
      (id, phase, source_agent_id, target_agent_id, project_id, record_json,
       revision, owner_id, owner_pid, owner_hostname, created_at, updated_at)
      VALUES (?, ?, ?, 'receiver', 'recovery', ?, 3, 'original-owner', ?, 'remote-host', 100, 100)`);
    const receipt = {
      handoffId: "transfer",
      sourceAgentId: base.request.sourceAgentId,
      targetAgentId: "receiver",
      status: "uncertain",
      contextDigest: "digest",
      safetyCheckpointId: "safety-copy",
      sourcePaused: true,
      targetPaused: true,
    };
    for (const phase of [
      "initiate",
      "pending",
      "transfer",
      "failed",
      "rejected",
      "cancelled",
      "complete",
    ] as const) {
      const record = {
        ...base,
        id: phase,
        phase,
        request: { ...base.request, handoffId: phase },
      };
      if (phase === "cancelled")
        record.auditTrail = [
          ...base.auditTrail,
          {
            event: "phase_transition",
            timestamp: new Date(),
            details: { from: "pending", reason: "timeout" },
          },
        ];
      if (phase === "transfer")
        Object.assign(record, {
          deliveryReceipt: receipt,
          transferReceipts: [
            { resourceId: "reservation", status: "uncertain" },
          ],
        });
      insert.run(
        phase,
        phase,
        base.request.sourceAgentId,
        JSON.stringify(record),
        process.pid,
      );
    }
    const completed = database
      .query("SELECT * FROM handoff_records WHERE id = 'complete'")
      .get();
    const backup = service.create({ scope: "instance" });
    const stage = service.stage(backup.id);
    expect(stage.quarantine.quarantined["handoff_records"]).toBe(6);
    const archived = new Database(snapshotPath(backupDirectory, backup.id), {
      readonly: true,
    });
    opened.push(archived);
    for (const original of [database, archived]) {
      expect(
        original
          .query(
            "SELECT phase, revision, owner_id FROM handoff_records WHERE id = 'transfer'",
          )
          .get(),
      ).toEqual({ phase: "transfer", revision: 3, owner_id: "original-owner" });
    }
    const serviceUrl = new URL(
      "../services/handoff.service.ts",
      import.meta.url,
    );
    const dbUrl = new URL("../db/index.ts", import.meta.url);
    const child = Bun.spawn(
      [
        process.execPath,
        "--eval",
        `
      import { acceptAndDeliverHandoff, getHandoff, reconcileHandoffFallbacks } from ${JSON.stringify(serviceUrl.pathname)};
      import { sqlite } from ${JSON.stringify(dbUrl.pathname)};
      await reconcileHandoffFallbacks();
      const accepted = await acceptAndDeliverHandoff({ handoffId: "pending", receivingAgentId: "receiver" });
      console.log(JSON.stringify({
        accepted: accepted.success,
        count: sqlite.query("SELECT count(*) AS n FROM handoff_records").get().n,
        restored: getHandoff("transfer"),
        owner: sqlite.query("SELECT owner_id, owner_pid, owner_hostname, revision FROM handoff_records WHERE id = 'transfer'").get(),
        completed: sqlite.query("SELECT * FROM handoff_records WHERE id = 'complete'").get(),
        decisions: ["initiate","pending","transfer","failed","rejected","cancelled"].map(id => getHandoff(id).fallback.status)
      }));
    `,
      ],
      {
        env: {
          ...process.env,
          ...stage.startup.environment,
          NODE_ENV: "production",
          BUN_TEST: "0",
          LOG_LEVEL: "silent",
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
    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({
      accepted: false,
      count: 7,
      completed,
      restored: {
        phase: "failed",
        deliveryReceipt: receipt,
        transferReceipts: [{ resourceId: "reservation", status: "uncertain" }],
        error: { code: "SNAPSHOT_RECOVERY_REVIEW_REQUIRED" },
      },
      owner: {
        owner_id: null,
        owner_pid: null,
        owner_hostname: null,
        revision: 4,
      },
      decisions: Array(6).fill("escalated"),
    });
  });

  test("captures committed WAL data, reloads manifests, and restores original rows into a new database", () => {
    const { database, backupDirectory, service } = fixture();
    const backup = service.create({ scope: "instance", label: "before edits" });
    expect(backup.scope).toBe("instance");
    expect(backup.storage).toBe("protected_local");
    expect(backup.encryption).toBe("none");
    expect(backup.containsPrivateData).toBe(true);
    expect(backup.integrityCheck).toBe("ok");
    expect(backup.eventLogCount).toBe(1);
    expect(backup.snapshotBytes).toBeGreaterThan(0);
    expect(backup.tableCount).toBe(4);
    expect(privateMode(backupDirectory)).toBe(0o700);
    expect(privateMode(join(backupDirectory, backup.id))).toBe(0o700);
    expect(privateMode(snapshotPath(backupDirectory, backup.id))).toBe(0o600);
    expect(privateMode(manifestPath(backupDirectory, backup.id))).toBe(0o600);

    database
      .query("UPDATE documents SET body = ? WHERE id = ?")
      .run("later document", "document");
    database
      .query("UPDATE revisions SET body = ? WHERE id = ?")
      .run("later revision", "revision");
    database
      .query("INSERT INTO ws_event_log VALUES (?, ?, ?)")
      .run("later-event", "workspace-b", "{}");

    const reloaded = new InstanceBackupService({
      database,
      directory: backupDirectory,
    });
    expect(reloaded.list()).toEqual([backup]);
    const result = reloaded.stage(backup.id);
    expect(result.status).toBe("staged");
    expect(result.activated).toBe(false);
    expect(result.integrityVerified).toBe(true);
    expect("restored" in result).toBe(false);
    expect(result.startup.environment).toEqual({
      DB_FILE_NAME: result.databasePath,
      DB_AUTO_MIGRATE: "false",
      RUNBOOK_AUTO_RECOVERY_ENABLED: "false",
      NTM_ENABLED: "false",
    });
    expect(result.databasePath).not.toBe(database.filename);
    expect(privateMode(result.databasePath)).toBe(0o600);
    const restored = new Database(result.databasePath, { readonly: true });
    opened.push(restored);
    expect(
      restored.query("SELECT body FROM documents WHERE id = ?").get("document"),
    ).toEqual({ body: "original document" });
    expect(
      restored.query("SELECT body FROM revisions WHERE id = ?").get("revision"),
    ).toEqual({ body: "original revision" });
    expect(
      restored.query("SELECT count(*) AS count FROM ws_event_log").get(),
    ).toEqual({ count: 1 });
    expect(restored.query("PRAGMA integrity_check").get()).toEqual({
      integrity_check: "ok",
    });
    expect(restored.query("PRAGMA foreign_key_check").get()).toBe(null);
    expect(
      database.query("SELECT body FROM documents WHERE id = ?").get("document"),
    ).toEqual({ body: "later document" });
    expect(
      database.query("SELECT count(*) AS count FROM ws_event_log").get(),
    ).toEqual({ count: 2 });
    expect(
      createHash("sha256")
        .update(readFileSync(result.databasePath))
        .digest("hex"),
    ).toBe(result.checksumSha256);
    expect(
      JSON.parse(
        readFileSync(
          join(dirname(result.databasePath), "manifest.json"),
          "utf8",
        ),
      ).activated,
    ).toBe(false);
    expect(reloaded.list()).toEqual([backup]);
  });

  test("creates independent staged files on repeated requests without overwriting either source", () => {
    const { service, database } = fixture();
    const backup = service.create({ scope: "instance" });
    const first = service.stage(backup.id);
    const second = service.stage(backup.id);
    expect(second.stageId).not.toBe(first.stageId);
    expect(second.databasePath).not.toBe(first.databasePath);
    expect(existsSync(first.databasePath)).toBe(true);
    expect(existsSync(second.databasePath)).toBe(true);
    expect(database.query("SELECT body FROM documents").get()).toEqual({
      body: "original document",
    });
  });

  test("rejects tampered snapshot bytes before creating a staged database", () => {
    const { service, database, backupDirectory } = fixture();
    const backup = service.create({ scope: "instance" });
    const path = snapshotPath(backupDirectory, backup.id);
    const bytes = readFileSync(path);
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 1;
    writeFileSync(path, bytes);
    expect(() => service.stage(backup.id)).toThrow(/checksum or size/);
    expect(existsSync(join(backupDirectory, "staged"))).toBe(false);
    expect(database.query("SELECT body FROM documents").get()).toEqual({
      body: "original document",
    });
  });

  test("checks SQLite integrity even when a corrupted file has a recomputed manifest checksum", () => {
    const { service, database, backupDirectory } = fixture();
    const backup = service.create({ scope: "instance" });
    const path = snapshotPath(backupDirectory, backup.id);
    const bytes = readFileSync(path);
    bytes.fill(0, 0, 16);
    writeFileSync(path, bytes);
    backup.checksumSha256 = createHash("sha256").update(bytes).digest("hex");
    writeFileSync(
      manifestPath(backupDirectory, backup.id),
      JSON.stringify(backup),
    );
    expect(() => service.stage(backup.id)).toThrow();
    expect(existsSync(join(backupDirectory, "staged"))).toBe(false);
    expect(database.query("SELECT body FROM documents").get()).toEqual({
      body: "original document",
    });
  });

  test("refuses schema and migration drift without changing the running database", () => {
    const { service, database, backupDirectory } = fixture();
    const original = service.create({ scope: "instance" });
    database
      .query("UPDATE __drizzle_migrations SET hash = ? WHERE id = ?")
      .run("different-migration", 1);
    expect(() => service.stage(original.id)).toThrow(
      /same database schema and migration history/,
    );
    database
      .query("UPDATE __drizzle_migrations SET hash = ? WHERE id = ?")
      .run("migration-one", 1);
    database.exec("CREATE TABLE newer_feature (id TEXT PRIMARY KEY)");
    expect(() => service.stage(original.id)).toThrow(
      /same database schema and migration history/,
    );
    expect(existsSync(join(backupDirectory, "staged"))).toBe(false);
    expect(database.query("SELECT body FROM documents").get()).toEqual({
      body: "original document",
    });
    expect(
      database
        .query("SELECT name FROM sqlite_schema WHERE name = 'newer_feature'")
        .get(),
    ).toEqual({ name: "newer_feature" });
  });

  test("rejects foreign-key corruption and never publishes a ready backup", () => {
    const { service, database, backupDirectory } = fixture();
    database.exec("PRAGMA foreign_keys = OFF");
    database
      .query("INSERT INTO revisions VALUES (?, ?, ?)")
      .run("orphan", "missing", "invalid relation");
    expect(() => service.create({ scope: "instance" })).toThrow(
      /foreign_key_check/,
    );
    expect(service.list()).toEqual([]);
    expect(readdirSync(backupDirectory)).toEqual([]);
  });

  test("rejects unprotected storage, path traversal, symlinked directories, and malformed manifests", () => {
    const { service, database, backupDirectory, directory } = fixture();
    const backup = service.create({ scope: "instance" });
    expect(() => service.get("../../outside")).toThrow(
      /Invalid instance backup ID/,
    );
    const link = join(directory, "linked-backups");
    symlinkSync(backupDirectory, link, "dir");
    const linked = new InstanceBackupService({ database, directory: link });
    expect(() => linked.list()).toThrow(/not be symlinks/);
    chmodSync(backupDirectory, 0o755);
    expect(() => service.list()).toThrow(/mode 0700/);
    chmodSync(backupDirectory, 0o700);
    writeFileSync(
      manifestPath(backupDirectory, backup.id),
      '{"formatVersion":999}',
    );
    expect(() => service.stage(backup.id)).toThrow(/incompatible or malformed/);
  });

  test("REST requires instance scope, rejects simulation controls, and restricts configured access to admins", async () => {
    const directory = mkdtempSync(
      join(tmpdir(), "flywheel-backup-api-validation-"),
    );
    process.env["GATEWAY_BACKUP_DIR"] = directory;
    process.env["GATEWAY_ADMIN_KEY"] = "test-admin-key";
    const app = createApp();
    for (const body of [
      {},
      { scope: "workspace", workspaceId: "workspace-a" },
      { scope: "instance", workspaceId: "workspace-a" },
      { scope: "instance", configSnapshot: { provided: true } },
      { scope: "instance", secretsSnapshot: { password: "not a backup" } },
      { scope: "instance", eventLogCount: 123 },
      { scope: "instance", simulateCorruptIntegrity: true },
    ]) {
      const response = await app.request("/instance-backups", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(400);
    }
    const malformed = await app.request("/instance-backups", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{",
    });
    expect(malformed.status).toBe(400);
    const tamperControl = await app.request(
      "/instance-backups/bkp_01ARZ3NDEKTSV4RRFFQ69G5FAV/restore",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tamperPayloadForTest: true }),
      },
    );
    expect(tamperControl.status).toBe(400);
    expect(
      (await app.request("/instance-backups?workspaceId=workspace-a")).status,
    ).toBe(400);
    expect((await createApp(false).request("/instance-backups")).status).toBe(
      403,
    );
    expect(readdirSync(directory)).toEqual([]);
  });

  test("REST produces a real staged database with quarantined agents and auditable outcomes", async () => {
    process.env["GATEWAY_BACKUP_DIR"] = mkdtempSync(
      join(tmpdir(), "flywheel-backup-api-roundtrip-"),
    );
    process.env["GATEWAY_ADMIN_KEY"] = "test-admin-key";
    const agentId = "backup-agent-" + crypto.randomUUID();
    const now = Date.now();
    sqlite
      .query(
        "INSERT INTO agents (id, repo_url, task, status, model, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        agentId,
        "/test/repository",
        "original task",
        "ready",
        "test-model",
        now,
        now,
      );
    const app = createApp();
    const created = await app.request("/instance-backups", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        scope: "instance",
        label: "verified API roundtrip",
      }),
    });
    expect(created.status).toBe(201);
    const backup = ((await created.json()) as { data: InstanceBackupManifest })
      .data;
    expect(created.headers.get("Location")).toBe(
      "/instance-backups/" + backup.id,
    );
    sqlite
      .query("UPDATE agents SET task = ? WHERE id = ?")
      .run("later task", agentId);
    const listed = (
      (await (await app.request("/instance-backups")).json()) as {
        data: InstanceBackupManifest[];
      }
    ).data;
    expect(listed.some((entry) => entry.id === backup.id)).toBe(true);
    expect((await app.request("/instance-backups/" + backup.id)).status).toBe(
      200,
    );
    const staged = await app.request(
      "/instance-backups/" + backup.id + "/restore",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      },
    );
    expect(staged.status).toBe(200);
    const recovery = ((await staged.json()) as { data: StagedDatabaseRecovery })
      .data;
    expect(recovery.status).toBe("staged");
    expect(recovery.activated).toBe(false);
    expect(recovery.integrityVerified).toBe(true);
    const restored = new Database(recovery.databasePath, { readonly: true });
    opened.push(restored);
    expect(
      restored
        .query("SELECT task, status FROM agents WHERE id = ?")
        .get(agentId),
    ).toEqual({ task: "original task", status: "failed" });
    expect(
      sqlite.query("SELECT task, status FROM agents WHERE id = ?").get(agentId),
    ).toEqual({ task: "later task", status: "ready" });
    expect(recovery.quarantine.quarantined["agents"]).toBeGreaterThanOrEqual(1);
    const auditRows = sqlite
      .query("SELECT action FROM audit_logs WHERE resource = ?")
      .all(backup.id) as { action: string }[];
    expect(auditRows.map((entry) => entry.action)).toContain("backup.create");
    expect(auditRows.map((entry) => entry.action)).toContain("backup.stage");
  });
});
