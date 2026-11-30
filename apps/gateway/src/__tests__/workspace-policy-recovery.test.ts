import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { sqlite } from "../db";
import { backups } from "../routes/backups";
import { safety } from "../routes/safety";
import { clearBackupRestoreForTesting } from "../services/backup-restore.service";

const app = new Hono().route("/backups", backups).route("/safety", safety);

const json = (method: string, value: unknown) => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(value),
});

async function request(path: string, init?: RequestInit, status = 200) {
  const res = await app.request(path, init);
  expect(res.status).toBe(status);
  return res.json();
}

test("an exported policy recovers live settings and removed rules without changing other workspaces or replaying history", async () => {
  const workspaceId = "policy-recovery";
  const path = `/safety/config?workspaceId=${workspaceId}`;
  const other = "/safety/config?workspaceId=independent-workspace";
  const original = (
    await request(path, json("PUT", { name: "Initial policy" }))
  ).data;
  await request(other); // Materialize the other workspace before reading its persisted timestamps.
  const unaffected = (await request(other)).data;
  const newRule = async (name: string) =>
    (
      await request(
        "/safety/rules",
        json("POST", {
          workspaceId,
          name,
          category: "filesystem",
          conditions: [
            { field: "path", patternType: "exact", pattern: "private.txt" },
          ],
          message: "Read requires approval",
          action: "approve",
        }),
        201,
      )
    ).data;
  const originalRule = await newRule("Review reads");
  const manifest = (
    await request(
      "/backups",
      json("POST", {
        workspaceId,
        label: "Before rollout",
        configSnapshot: { token: "client input" },
        eventLogCount: 37,
        secretsSnapshot: { arbitraryProviderName: "raw-secret" },
      }),
      201,
    )
  ).data;
  const archive = await request(`/backups/${manifest.id}/export`);
  expect(archive).toEqual(manifest);
  expect(JSON.stringify(archive)).not.toContain("raw-secret");
  expect(JSON.stringify(archive)).not.toContain("client input");
  expect(archive.payload.configSnapshot.rules.length).toBeGreaterThan(1);
  expect(archive.payload.eventLogCount).toBe(0);

  await request(path, json("PUT", { name: "Changed policy" }));
  await request(`/safety/rules/${originalRule.id}?workspaceId=${workspaceId}`, {
    method: "DELETE",
  });
  const laterRule = await newRule("Temporary restriction");
  clearBackupRestoreForTesting();
  const importPath = `/backups/import?workspaceId=${workspaceId}`;
  await request(
    "/backups/import?workspaceId=independent-workspace",
    json("POST", archive),
    400,
  );
  await request(
    importPath,
    json("POST", { ...archive, label: "Tampered archive" }),
    400,
  );
  await request(importPath, json("POST", archive), 201);
  await request(importPath, json("POST", archive), 201);
  expect((await request(path)).data.name).toBe("Changed policy");
  const restore = (target: string) =>
    app.request(
      `/backups/${manifest.id}/restore`,
      json("POST", { workspaceId: target }),
    );
  expect((await restore("independent-workspace")).status).toBe(400);

  // A later rule already cited by a violation cannot be removed. Verify that
  // the name and every rule survive the aborted restore.
  sqlite
    .query(`INSERT INTO safety_violations (id,workspace_id,rule_id,rule_name,rule_category,rule_severity,operation_type,action_taken,timestamp)
    VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(
      "recovery-test-violation",
      workspaceId,
      laterRule.id,
      laterRule.name,
      "filesystem",
      "high",
      "filesystem",
      "blocked",
      10,
    );
  expect((await restore(workspaceId)).status).toBe(400);
  const unchanged = (await request(path)).data;
  expect(unchanged.name).toBe("Changed policy");
  expect(
    unchanged.categories.filesystem.rules.some(
      (r: { id: string }) => r.id === laterRule.id,
    ),
  ).toBe(true);
  sqlite
    .query("DELETE FROM safety_violations WHERE id = ?")
    .run("recovery-test-violation");

  expect((await restore(workspaceId)).status).toBe(200);
  expect((await restore(workspaceId)).status).toBe(200);
  const recovered = (await request(path)).data;
  expect(recovered.name).toBe(original.name);
  expect(
    recovered.categories.filesystem.rules.some(
      (r: { id: string }) => r.id === originalRule.id,
    ),
  ).toBe(true);
  expect(
    recovered.categories.filesystem.rules.some(
      (r: { id: string }) => r.id === laterRule.id,
    ),
  ).toBe(false);
  expect((await request(other)).data).toEqual(unaffected);
  const actions = sqlite
    .query<{ action: string }, [string]>(
      "SELECT action FROM audit_logs WHERE resource = ? ORDER BY rowid",
    )
    .all(manifest.id);
  expect(actions.map((row) => row.action)).toEqual([
    "backup.create",
    "backup.import",
    "backup.restore",
    "backup.restore",
  ]);
}, 30_000);

test("archives and recovery survive a fresh gateway process and restore into a fresh database", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gateway-policy-recovery-"));
  const workspaceId = "restart-workspace";
  async function run(db: string, operation: string) {
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
      const {getConfig,updateConfig} = await import("./safety.service.ts");
      const {createWorkspaceBackup,exportWorkspaceBackup,importWorkspaceBackup,listWorkspaceBackups,restoreWorkspaceBackup} = await import("./backup-restore.service.ts");
      const workspaceId = ${JSON.stringify(workspaceId)};
      ${operation}
      process.exit(0);
    `,
      ],
      {
        cwd: join(import.meta.dir, "../services"),
        stdout: "ignore",
        stderr: "pipe",
        env: {
          ...process.env,
          DB_FILE_NAME: join(dir, db),
          DB_AUTO_MIGRATE: "1",
          NODE_ENV: "test",
          LOG_LEVEL: "silent",
        },
        timeout: 60_000,
      },
    );
    const [status, diagnostics] = await Promise.all([
      child.exited,
      new Response(child.stderr).text(),
    ]);
    if (status !== 0)
      throw new Error(
        `Recovery process exited with status ${status}: ${diagnostics}`,
      );
  }
  try {
    const archiveFile = JSON.stringify(join(dir, "archive.json"));
    await run(
      "a.db",
      `
      await updateConfig(workspaceId,{name:"Saved policy"});
      createWorkspaceBackup({workspaceId});
      await updateConfig(workspaceId,{name:"Changed policy"});
    `,
    );
    await run(
      "a.db",
      `
      const {id} = listWorkspaceBackups(workspaceId)[0];
      const archive = exportWorkspaceBackup(id);
      const restored = restoreWorkspaceBackup(id);
      if (!restored.restored || (await getConfig(workspaceId)).name !== "Saved policy") throw new Error(restored.reason);
      await Bun.write(${archiveFile}, JSON.stringify(archive));
    `,
    );
    await run(
      "b.db",
      `
      const backup = importWorkspaceBackup(workspaceId, await Bun.file(${archiveFile}).json());
      const restored = restoreWorkspaceBackup(backup.id);
      if (!restored.restored || (await getConfig(workspaceId)).name !== "Saved policy") throw new Error(restored.reason);
    `,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 200_000);
