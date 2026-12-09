import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync } from "node:fs";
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
    ...process.env, NODE_ENV: "production", BUN_TEST: "0",
    DB_AUTO_MIGRATE: "false", DB_FILE_NAME: file,
    GATEWAY_BACKUP_DIR: directory, LOG_LEVEL: "silent",
  };
  return { db, backups, env, directory };
}

async function run(args: string[], env: Record<string, string | undefined>) {
  const child = Bun.spawn([process.execPath, ...args], { env, stderr: "pipe", stdout: "ignore" });
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (code !== 0) throw new Error("Snapshot process failed: " + stderr);
}

test("competing gateways coalesce missed windows into one verified snapshot and recovery disables the copied schedule", async () => {
  const { db, backups, env } = fixture();
  expect(getBackupSchedule(db)).toMatchObject({ enabled: false, nextRunAt: null, lastAttempt: null });
  expect(backupScheduleNeedsWorker(db)).toBe(false);
  const policy = { enabled: true, intervalMinutes: 15 };
  const overdue = updateBackupSchedule(db, policy, Date.now() - 4 * 86_400_000);
  expect(updateBackupSchedule(db, policy).nextRunAt).toBe(overdue.nextRunAt);
  const scheduler = new URL("../services/instance-backup-scheduler.service.ts", import.meta.url).pathname;
  const start = `import { startInstanceBackupScheduler, stopInstanceBackupScheduler } from ${JSON.stringify(scheduler)};
    startInstanceBackupScheduler(); await stopInstanceBackupScheduler();`;
  await Promise.all([run(["--eval", start], env), run(["--eval", start], env)]);
  const state = getBackupSchedule(db);
  const manifests = backups.list();
  expect(manifests).toHaveLength(1);
  const backup = manifests[0]!;
  expect(state).toMatchObject({
    enabled: true, lastSuccessfulBackupId: backup.id,
    lastAttempt: { status: "ready", backupId: backup.id, error: null },
  });
  expect(Date.parse(state.nextRunAt!)).toBeGreaterThan(Date.now());
  const staged = backups.stage(backup.id);
  expect(staged.quarantine.quarantined["instance_backup_schedule"]).toBe(1);
  const restored = new Database(staged.databasePath);
  open.push(restored);
  expect(getBackupSchedule(restored)).toMatchObject({
    enabled: false, nextRunAt: null, lastAttempt: { status: "interrupted", backupId: backup.id },
  });
  expect(backupScheduleNeedsWorker(restored)).toBe(false);
  expect(restored.query("SELECT id FROM receipts").get()).toEqual({ id: "persisted" });
  expect(getBackupSchedule(db)).toEqual(state);
}, 30_000);

test("an administrator can disable future runs while the live worker finishes", () => {
  const { db, backups } = fixture();
  updateBackupSchedule(db, { enabled: true, intervalMinutes: 15 }, 0);
  const peer = new Database(db.filename);
  open.push(peer);
  runDueBackupSchedule(db, {
    get: (id) => backups.get(id),
    create: (input, id) => {
      expect(getBackupSchedule(peer).lastAttempt?.status).toBe("running");
      expect(backupScheduleNeedsWorker(peer, 3_600_000)).toBe(false);
      runDueBackupSchedule(peer, backups, 3_600_000);
      updateBackupSchedule(peer, { enabled: false, intervalMinutes: 15 });
      return backups.create(input, id);
    },
  }, 900_000);
  const result = getBackupSchedule(peer);
  expect(result).toMatchObject({
    enabled: false, nextRunAt: null, lastAttempt: { status: "ready" },
  });
  expect(backups.list().map(item => item.id)).toEqual([result.lastSuccessfulBackupId!]);
});

test("interrupted workers reconcile their reserved IDs on either side of manifest publication", () => {
  const { db, backups, directory } = fixture();
  updateBackupSchedule(db, { enabled: true, intervalMinutes: 15 }, 0);
  const now = 900_000;
  runDueBackupSchedule(db, backups, now);
  const successful = getBackupSchedule(db).lastSuccessfulBackupId!;
  expect(successful).toBeTruthy();
  const missing = successful.slice(0, -1) + (successful.endsWith("0") ? "1" : "0");
  for (const id of [successful, missing]) {
    db.query(`UPDATE gateway_kv_store SET value_json = json_set(value_json,
      '$.lastAttempt.backupId', ?, '$.lastAttempt.status', 'running', '$.lastAttempt.finishedAt', NULL,
      '$.owner', json_object('hostname', ?, 'pid', 2147483647))`).run(id, hostname());
    expect(backupScheduleNeedsWorker(db, now + 1)).toBe(true);
    runDueBackupSchedule(db, backups, now + 1);
    expect(getBackupSchedule(db)).toMatchObject({
      lastSuccessfulBackupId: successful,
      lastAttempt: { backupId: id, status: id === successful ? "ready" : "interrupted" },
    });
    expect(backups.list()).toHaveLength(1);
    expect(backupScheduleNeedsWorker(db, now + 2)).toBe(false);
  }
  chmodSync(directory, 0o755);
  runDueBackupSchedule(db, backups, now * 2);
  expect(getBackupSchedule(db)).toMatchObject({
    lastAttempt: { status: "failed" }, lastSuccessfulBackupId: successful,
  });
  chmodSync(directory, 0o700);
  runDueBackupSchedule(db, backups, now * 3);
  expect(getBackupSchedule(db).lastAttempt?.status).toBe("ready");
  expect(backups.list()).toHaveLength(2);
});

test("the administrator schedule endpoint enforces interval bounds and persists disabling", async () => {
  const app = new Hono<{ Variables: { auth: AuthContext } }>();
  app.use("*", async (c, next) => {
    c.set("auth", { isAdmin: c.req.header("authorized") === "yes", userId: "operator", workspaceIds: [] });
    await next();
  });
  app.route("/instance-backups", instanceBackups);
  const path = "/instance-backups/schedule";
  const put = (enabled: boolean, intervalMinutes: number, admin = true) => app.request(path, {
    method: "PUT", headers: { authorized: admin ? "yes" : "no", "Content-Type": "application/json" },
    body: JSON.stringify({ enabled, intervalMinutes }),
  });
  const previous = process.env["GATEWAY_ADMIN_KEY"];
  process.env["GATEWAY_ADMIN_KEY"] = "schedule-test";
  try {
    expect((await put(true, 60, false)).status).toBe(403);
    expect((await app.request(path)).status).toBe(403);
    expect((await put(true, 14)).status).toBe(400);
    expect((await put(true, 10081)).status).toBe(400);
    const saved = await put(true, 10080);
    expect(saved.status).toBe(200);
    const { data } = await saved.json();
    expect(data).toMatchObject({ enabled: true, intervalMinutes: 10080 });
    expect("owner" in data).toBe(false);
    expect((await (await app.request(path, { headers: { authorized: "yes" } })).json()).data).toEqual(data);
    expect((await (await put(false, 1440)).json()).data).toMatchObject({ enabled: false, nextRunAt: null });
  } finally {
    if (previous === undefined) delete process.env["GATEWAY_ADMIN_KEY"];
    else process.env["GATEWAY_ADMIN_KEY"] = previous;
  }
});
