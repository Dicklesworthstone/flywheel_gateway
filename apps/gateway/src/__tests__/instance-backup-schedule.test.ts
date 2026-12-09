import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import type { AuthContext } from "../middleware/auth";
import { instanceBackups } from "../routes/instance-backups";
import { InstanceBackupService } from "../services/instance-backup.service";
import {
  backupScheduleNeedsWorker,
  getBackupSchedule,
  runDueBackupSchedule,
  updateBackupSchedule,
  withScheduledSnapshotReader,
} from "../services/instance-backup-schedule";

const open: Database[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "flywheel-scheduled-snapshots-"));
  const file = join(root, "source.sqlite");
  const directory = join(root, "snapshots");
  const db = new Database(file);
  open.push(db);
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE gateway_kv_store (namespace TEXT, key TEXT, value_json TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(namespace, key));
    CREATE TABLE receipts (id TEXT PRIMARY KEY);
    INSERT INTO receipts VALUES ('persisted')`);
  const backups = new InstanceBackupService({ database: db, directory });
  const env = {
    ...process.env,
    NODE_ENV: "production",
    BUN_TEST: "0",
    DB_AUTO_MIGRATE: "false",
    DB_FILE_NAME: file,
    GATEWAY_BACKUP_DIR: directory,
    LOG_LEVEL: "silent",
  };
  return { db, backups, env, directory };
}

async function run(args: string[], env: Record<string, string | undefined>) {
  const child = Bun.spawn([process.execPath, ...args], {
    env,
    stderr: "pipe",
    stdout: "ignore",
  });
  const [code, stderr] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) throw new Error("Snapshot process failed: " + stderr);
}

test("competing gateways coalesce missed windows into one verified snapshot and recovery disables the copied schedule", async () => {
  const { db, backups, env } = fixture();
  expect(getBackupSchedule(db)).toMatchObject({
    enabled: false,
    nextRunAt: null,
    lastAttempt: null,
  });
  expect(backupScheduleNeedsWorker(db)).toBe(false);
  const policy = { enabled: true, intervalMinutes: 15 };
  const overdue = updateBackupSchedule(db, policy, Date.now() - 4 * 86_400_000);
  expect(updateBackupSchedule(db, policy).nextRunAt).toBe(overdue.nextRunAt);
  const scheduler = new URL(
    "../services/instance-backup-scheduler.service.ts",
    import.meta.url,
  ).pathname;
  const start = `import { startInstanceBackupScheduler, stopInstanceBackupScheduler } from ${JSON.stringify(scheduler)};
    startInstanceBackupScheduler(); await stopInstanceBackupScheduler();`;
  await Promise.all([run(["--eval", start], env), run(["--eval", start], env)]);
  const state = getBackupSchedule(db);
  const manifests = backups.list();
  expect(manifests).toHaveLength(1);
  const backup = manifests[0]!;
  expect(state).toMatchObject({
    enabled: true,
    lastSuccessfulBackupId: backup.id,
    lastAttempt: { status: "ready", backupId: backup.id, error: null },
  });
  expect(Date.parse(state.nextRunAt!)).toBeGreaterThan(Date.now());
  const staged = backups.stage(backup.id);
  expect(staged.quarantine.quarantined["instance_backup_schedule"]).toBe(1);
  const restored = new Database(staged.databasePath);
  open.push(restored);
  expect(getBackupSchedule(restored)).toMatchObject({
    enabled: false,
    nextRunAt: null,
    lastAttempt: { status: "interrupted", backupId: backup.id },
  });
  expect(backupScheduleNeedsWorker(restored)).toBe(false);
  expect(restored.query("SELECT id FROM receipts").get()).toEqual({
    id: "persisted",
  });
  expect(getBackupSchedule(db)).toEqual(state);
}, 30_000);

test("an administrator can disable future runs while the live worker finishes", () => {
  const { db, backups } = fixture();
  updateBackupSchedule(db, { enabled: true, intervalMinutes: 15 }, 0);
  const peer = new Database(db.filename);
  open.push(peer);
  runDueBackupSchedule(
    db,
    {
      get: (id) => backups.get(id),
      scheduledSnapshotState: backups.scheduledSnapshotState.bind(backups),
      retireScheduledSnapshot: backups.retireScheduledSnapshot.bind(backups),
      create: (input, id) => {
        expect(getBackupSchedule(peer).lastAttempt?.status).toBe("running");
        expect(backupScheduleNeedsWorker(peer, 3_600_000)).toBe(false);
        runDueBackupSchedule(peer, backups, 3_600_000);
        updateBackupSchedule(peer, { enabled: false, intervalMinutes: 15 });
        return backups.create(input, id);
      },
    },
    900_000,
  );
  const result = getBackupSchedule(peer);
  expect(result).toMatchObject({
    enabled: false,
    nextRunAt: null,
    lastAttempt: { status: "ready" },
  });
  expect(backups.list().map((item) => item.id)).toEqual([
    result.lastSuccessfulBackupId!,
  ]);
});

test("interrupted workers reconcile their reserved IDs on either side of manifest publication", () => {
  const { db, backups, directory } = fixture();
  updateBackupSchedule(db, { enabled: true, intervalMinutes: 15 }, 0);
  const now = 900_000;
  runDueBackupSchedule(db, backups, now);
  const successful = getBackupSchedule(db).lastSuccessfulBackupId!;
  expect(successful).toBeTruthy();
  const missing =
    successful.slice(0, -1) + (successful.endsWith("0") ? "1" : "0");
  for (const id of [successful, missing]) {
    db.query(`UPDATE gateway_kv_store SET value_json = json_set(value_json,
      '$.lastAttempt.backupId', ?, '$.lastAttempt.status', 'running', '$.lastAttempt.finishedAt', NULL,
      '$.owner', json_object('hostname', ?, 'pid', 2147483647)) WHERE namespace = 'instance_backups' AND key = 'schedule'`).run(
      id,
      hostname(),
    );
    expect(backupScheduleNeedsWorker(db, now + 1)).toBe(true);
    runDueBackupSchedule(db, backups, now + 1);
    expect(getBackupSchedule(db)).toMatchObject({
      lastSuccessfulBackupId: successful,
      lastAttempt: {
        backupId: id,
        status: id === successful ? "ready" : "interrupted",
      },
    });
    expect(backups.list()).toHaveLength(1);
    expect(backupScheduleNeedsWorker(db, now + 2)).toBe(false);
  }
  chmodSync(directory, 0o755);
  runDueBackupSchedule(db, backups, now * 2);
  expect(getBackupSchedule(db)).toMatchObject({
    lastAttempt: { status: "failed" },
    lastSuccessfulBackupId: successful,
  });
  chmodSync(directory, 0o700);
  runDueBackupSchedule(db, backups, now * 3);
  expect(getBackupSchedule(db).lastAttempt?.status).toBe("ready");
  expect(backups.list()).toHaveLength(2);
});

test("retention is opt-in and preserves manual, legacy, staged and newest scheduled recovery points", () => {
  const { db, backups, directory } = fixture();
  const policy = { enabled: true, intervalMinutes: 15 };
  const manual = backups.create({
    scope: "instance",
    label: "Scheduled instance snapshot",
  });
  const legacy = backups.create({
    scope: "instance",
    label: "Previous gateway scheduler",
  });
  updateBackupSchedule(db, policy, 0);
  const runAt = (i: number) => {
    runDueBackupSchedule(db, backups, i * 900_000);
    return getBackupSchedule(db).lastSuccessfulBackupId!;
  };
  const first = runAt(1);
  const second = runAt(2);
  const staged = backups.stage(first);
  expect(getBackupSchedule(db).keepLastScheduled).toBeNull();
  expect(backups.list()).toHaveLength(4);
  const next = getBackupSchedule(db).nextRunAt;
  expect(
    updateBackupSchedule(db, { ...policy, keepLastScheduled: 2 }).nextRunAt,
  ).toBe(next);
  expect(updateBackupSchedule(db, policy).keepLastScheduled).toBe(2);
  expect(existsSync(join(directory, first))).toBe(true);
  const third = runAt(3);
  expect(new Set(backups.list().map((item) => item.id))).toEqual(
    new Set([manual.id, legacy.id, second, third]),
  );
  expect(existsSync(staged.databasePath)).toBe(true);
  expect(getBackupSchedule(db).lastRetention).toMatchObject({
    removedCount: 1,
    error: null,
  });
  const copied = new Database(staged.databasePath);
  open.push(copied);
  expect(
    copied
      .query(
        "SELECT count(*) AS n FROM gateway_kv_store WHERE namespace = 'scheduled_snapshot_receipts'",
      )
      .get(),
  ).toEqual({ n: 0 });
  expect(getBackupSchedule(copied).keepLastScheduled).toBeNull();
  updateBackupSchedule(db, { ...policy, keepLastScheduled: null });
  runAt(4);
  expect(backups.list()).toHaveLength(5);
});

test("a failed creation cannot prune, and an active staging reader fences retirement across connections", () => {
  const { db, backups, directory } = fixture();
  const policy = { enabled: true, intervalMinutes: 15, keepLastScheduled: 1 };
  updateBackupSchedule(db, policy, 0);
  runDueBackupSchedule(db, backups, 900_000);
  const first = getBackupSchedule(db).lastSuccessfulBackupId!;
  const peer = new Database(db.filename);
  open.push(peer);
  chmodSync(directory, 0o755);
  runDueBackupSchedule(db, backups, 1_800_000);
  expect(getBackupSchedule(db).lastAttempt?.status).toBe("failed");
  expect(existsSync(join(directory, first, "database.sqlite"))).toBe(true);
  chmodSync(directory, 0o700);
  withScheduledSnapshotReader(peer, first, () => {
    runDueBackupSchedule(db, backups, 2_700_000);
    expect(backups.list()).toHaveLength(2);
    expect(backupScheduleNeedsWorker(db, 2_700_001)).toBe(true);
    expect(backups.stage(first).status).toBe("staged");
  });
  runDueBackupSchedule(db, backups, 2_700_001);
  expect(backups.list().map((item) => item.id)).toEqual([
    getBackupSchedule(db).lastSuccessfulBackupId!,
  ]);
  expect(getBackupSchedule(db).lastRetention).toMatchObject({
    removedCount: 1,
    error: null,
  });
});

test("retention preserves an older scheduled snapshot whose bytes changed without changing its size", () => {
  const { db, backups, directory } = fixture();
  updateBackupSchedule(db, { enabled: true, intervalMinutes: 15, keepLastScheduled: 1 }, 0);
  runDueBackupSchedule(db, backups, 900_000);
  const previous = getBackupSchedule(db).lastSuccessfulBackupId!;
  const file = join(directory, previous, "database.sqlite");
  const bytes = readFileSync(file);
  bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
  writeFileSync(file, bytes);

  runDueBackupSchedule(db, backups, 1_800_000);
  const state = getBackupSchedule(db);
  expect(state.lastAttempt?.status).toBe("ready");
  expect(state.lastSuccessfulBackupId).not.toBe(previous);
  expect(state.lastRetention?.removedCount).toBe(0);
  expect(state.lastRetention?.error).toContain("checksum");
  expect(readFileSync(file)).toEqual(bytes);
  expect(existsSync(join(directory, state.lastSuccessfulBackupId!, "database.sqlite"))).toBe(true);
});

test("retention checks the newest bytes and resumes an interrupted directory retirement", () => {
  const { db, backups, directory } = fixture();
  updateBackupSchedule(db, { enabled: true, intervalMinutes: 15 }, 0);
  runDueBackupSchedule(db, backups, 900_000);
  const first = getBackupSchedule(db).lastSuccessfulBackupId!;
  updateBackupSchedule(db, {
    enabled: true,
    intervalMinutes: 15,
    keepLastScheduled: 1,
  });
  runDueBackupSchedule(
    db,
    {
      get: backups.get.bind(backups),
      scheduledSnapshotState: backups.scheduledSnapshotState.bind(backups),
      retireScheduledSnapshot: backups.retireScheduledSnapshot.bind(backups),
      create: (input, id) => {
        const manifest = backups.create(input, id);
        const path = join(directory, manifest.id, "database.sqlite");
        const bytes = readFileSync(path);
        bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
        writeFileSync(path, bytes);
        return manifest;
      },
    },
    1_800_000,
  );
  expect(getBackupSchedule(db).lastRetention?.error).toContain("checksum");
  expect(existsSync(join(directory, first, "database.sqlite"))).toBe(true);
  // A filesystem interruption after moving an old directory and unlinking its
  // data leaves its verified manifest available for the next worker.
  const latest = getBackupSchedule(db).lastSuccessfulBackupId!;
  const data = join(directory, latest, "database.sqlite");
  const bytes = readFileSync(data);
  bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
  writeFileSync(data, bytes);
  const hidden = join(directory, ".retiring-" + first);
  renameSync(join(directory, first), hidden);
  unlinkSync(join(hidden, "database.sqlite"));
  runDueBackupSchedule(db, backups, 2_100_001);
  expect(existsSync(hidden)).toBe(false);
  expect(backups.list().map((item) => item.id)).toEqual([latest]);
  expect(getBackupSchedule(db).lastRetention).toMatchObject({
    removedCount: 1,
    error: null,
  });
});

test("retention leaves unexpected files and linked data untouched", () => {
  const { db, backups, directory } = fixture();
  updateBackupSchedule(
    db,
    { enabled: true, intervalMinutes: 15, keepLastScheduled: 1 },
    0,
  );
  runDueBackupSchedule(db, backups, 900_000);
  const first = getBackupSchedule(db).lastSuccessfulBackupId!;
  const path = join(directory, first);
  const evidence = join(path, "operator-notes");
  writeFileSync(evidence, "retain", { mode: 0o600 });
  runDueBackupSchedule(db, backups, 1_800_000);
  expect(getBackupSchedule(db).lastRetention?.error).toContain(
    "outside the verified backup",
  );
  expect(readFileSync(evidence, "utf8")).toBe("retain");
  unlinkSync(evidence);
  const databaseFile = join(path, "database.sqlite");
  const external = join(directory, "operator-database.sqlite");
  renameSync(databaseFile, external);
  symlinkSync(external, databaseFile);
  runDueBackupSchedule(db, backups, 2_100_001);
  expect(getBackupSchedule(db).lastRetention?.error).toContain(
    "symbolic links",
  );
  expect(existsSync(external)).toBe(true);
  expect(existsSync(join(path, "manifest.json"))).toBe(true);
});

test("a policy withdrawal during verification fences the subsequent filesystem operation", () => {
  const { db, backups } = fixture();
  const peer = new Database(db.filename);
  open.push(peer);
  const policy = { enabled: true, intervalMinutes: 15 };
  updateBackupSchedule(db, { ...policy, keepLastScheduled: 1 }, 0);
  runDueBackupSchedule(db, backups, 900_000);
  runDueBackupSchedule(db, {
    create: backups.create.bind(backups), get: backups.get.bind(backups),
    retireScheduledSnapshot: backups.retireScheduledSnapshot.bind(backups),
    scheduledSnapshotState: (receipt, verify) => {
      if (verify) updateBackupSchedule(peer, { ...policy, keepLastScheduled: null });
      return backups.scheduledSnapshotState(receipt, verify);
    },
  }, 1_800_000);
  expect(getBackupSchedule(db).keepLastScheduled).toBeNull();
  expect(backups.list()).toHaveLength(2);
  expect(backupScheduleNeedsWorker(db, 1_800_001)).toBe(false);
});

test("the administrator schedule endpoint enforces interval and retention bounds and persists disabling", async () => {
  const app = new Hono<{ Variables: { auth: AuthContext } }>();
  app.use("*", async (c, next) => {
    c.set("auth", {
      isAdmin: c.req.header("authorized") === "yes",
      userId: "operator",
      workspaceIds: [],
    });
    await next();
  });
  app.route("/instance-backups", instanceBackups);
  const path = "/instance-backups/schedule";
  const put = (enabled: boolean, intervalMinutes: number, admin = true, keepLastScheduled?: number | null) =>
    app.request(path, {
      method: "PUT",
      headers: {
        authorized: admin ? "yes" : "no",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ enabled, intervalMinutes, keepLastScheduled }),
    });
  const previous = process.env["GATEWAY_ADMIN_KEY"];
  process.env["GATEWAY_ADMIN_KEY"] = "schedule-test";
  try {
    expect((await put(true, 60, false)).status).toBe(403);
    expect((await app.request(path)).status).toBe(403);
    expect((await put(true, 14)).status).toBe(400);
    expect((await put(true, 10081)).status).toBe(400);
    expect((await put(true, 60, true, 0)).status).toBe(400);
    expect((await put(true, 60, true, 1001)).status).toBe(400);
    const saved = await put(true, 10080, true, 4);
    expect(saved.status).toBe(200);
    const { data } = await saved.json();
    expect(data).toMatchObject({ enabled: true, intervalMinutes: 10080, keepLastScheduled: 4 });
    expect("retentionPendingFor" in data).toBe(false);
    expect("owner" in data).toBe(false);
    expect(
      (
        await (
          await app.request(path, { headers: { authorized: "yes" } })
        ).json()
      ).data,
    ).toEqual(data);
    expect((await (await put(false, 1440)).json()).data).toMatchObject({
      enabled: false,
      nextRunAt: null,
      keepLastScheduled: 4,
    });
  } finally {
    if (previous === undefined) delete process.env["GATEWAY_ADMIN_KEY"];
    else process.env["GATEWAY_ADMIN_KEY"] = previous;
  }
});
