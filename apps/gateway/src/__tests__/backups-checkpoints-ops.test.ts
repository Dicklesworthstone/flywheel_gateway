/**
 * Backups, Restore & Retention (bd-96zfn, bd-2qmrc, bd-4gn6m),
 * Incremental Checkpoints & Diffs (bd-1qxhc, bd-qby4w),
 * Safety Policy Simulator (bd-1b6lz), Bead Dependency Graph (bd-1ouud),
 * and Audit Log Query Builder (bd-1jv2y) Tests
 */

import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sqlite } from "../db";
import app from "../index";
import {
  clearBackupRestoreForTesting,
  configureRetentionPolicy,
  createWorkspaceBackup,
  getRetentionPolicy,
  previewRetentionPurge,
  restoreWorkspaceBackup,
  runRetentionPurgeJob,
} from "../services/backup-restore.service";
import {
  clearCheckpointDeltasForTesting,
  computeCheckpointDiff,
  createIncrementalCheckpoint,
  reconstructCheckpointState,
} from "../services/checkpoint-delta.service";
import {
  buildBeadDependencyGraph,
  clearOpsAnalyticsForTesting,
  executeAuditQuery,
  seedAuditEntry,
  simulateSafetyPolicy,
} from "../services/ops-analytics.service";
import { readEventReplay } from "../services/ws-event-log.service";
import { createCursor } from "../ws/cursor";

const retentionNow = Date.now();
const retentionOld = Math.floor((retentionNow - 40 * 86_400_000) / 1000);

function retentionJob(
  id: string,
  status = "completed",
  owner: string | null = null,
  retryAt: number | null = null,
) {
  const key = `ret-test-${id}`;
  sqlite
    .query(
      "INSERT INTO jobs (id, type, status, created_at, completed_at, execution_owner, retry_next_at) VALUES (?, 'context_build', ?, ?, ?, ?, ?)",
    )
    .run(key, status, retentionOld, retentionOld, owner, retryAt);
  sqlite
    .query(
      "INSERT INTO job_logs (id, job_id, level, message, timestamp) VALUES (?, ?, 'info', 'retained work history', ?)",
    )
    .run(key, key, retentionOld);
  return key;
}

function retentionEvent(id: string, captureState = "captured") {
  const key = `ret-test-${id}`;
  sqlite
    .query(
      "INSERT INTO ws_event_log (id, channel, cursor, sequence, message_type, payload, created_at, stream_capture_state) VALUES (?, 'agents', ?, 1, 'agent.status', '{}', ?, ?)",
    )
    .run(key, key, retentionOld, captureState);
  return key;
}

function retentionAudit(id: string, action = "agent.update") {
  const key = `ret-test-${id}`;
  sqlite
    .query(
      "INSERT INTO audit_logs (id, action, resource, resource_type, outcome, created_at) VALUES (?, ?, 'agent', 'agent', 'success', ?)",
    )
    .run(key, action, retentionOld);
  return key;
}

describe("P3 Operational Resilience & Developer Experience Suite", () => {
  beforeEach(() => {
    delete process.env["GATEWAY_ADMIN_KEY"];
    clearBackupRestoreForTesting();
    clearCheckpointDeltasForTesting();
    clearOpsAnalyticsForTesting();
    sqlite.exec("DELETE FROM job_logs WHERE id LIKE 'ret-test-%'");
    sqlite.exec("DELETE FROM jobs WHERE id LIKE 'ret-test-%'");
    sqlite.exec("DELETE FROM ws_event_log WHERE id LIKE 'ret-test-%'");
    sqlite.exec(
      "DELETE FROM audit_logs WHERE id LIKE 'ret-test-%' OR action LIKE 'retention.%'",
    );
  });

  test("Workspace Backups & Restore: runs SQLite integrity_check, redacts secrets, and fails closed on corrupt or tampered backups (bd-96zfn, bd-4gn6m)", () => {
    const validBackup = createWorkspaceBackup({
      workspaceId: "ws-prod",
      label: "pre-migration",
      configSnapshot: { maxAgents: 25 },
      secretsSnapshot: { password: "my-secret-password" },
      eventLogCount: 150,
    });
    expect(validBackup.integrityCheck).toBe("ok");
    expect(validBackup.payload.redactedSecrets["password"]).toBe("[REMOVED]");

    const okRestore = restoreWorkspaceBackup(validBackup.id);
    expect(okRestore.restored).toBe(true);
    expect(okRestore.integrityVerified).toBe(true);

    // Tampered payload fails closed
    const tamperedRestore = restoreWorkspaceBackup(validBackup.id, {
      tamperPayloadForTest: true,
    });
    expect(tamperedRestore.restored).toBe(false);
    expect(tamperedRestore.reason).toContain("checksum mismatch");

    // Corrupt backup fails closed
    const corruptBackup = createWorkspaceBackup({
      workspaceId: "ws-prod",
      simulateCorruptIntegrity: true,
    });
    expect(corruptBackup.integrityCheck).toBe("corrupt");
    const corruptRestore = restoreWorkspaceBackup(corruptBackup.id);
    expect(corruptRestore.restored).toBe(false);
    expect(corruptRestore.reason).toContain("failed SQLite integrity check");
  });

  test("retention previews real rows and preserves live work, capture receipts and audit records", () => {
    configureRetentionPolicy({ auditEventTtlDays: 30 });
    const terminal = retentionJob("terminal");
    retentionJob("running", "running");
    retentionJob("owned", "completed", "worker-attempt");
    retentionJob("retry", "failed", null, Math.floor(retentionNow / 1000));
    retentionJob("recently-completed");
    sqlite
      .query(
        "UPDATE jobs SET completed_at = ? WHERE id = 'ret-test-recently-completed'",
      )
      .run(Math.floor(retentionNow / 1000));
    retentionEvent("settled");
    for (const state of ["pending", "blocked", "quarantined", "future_state"])
      retentionEvent(state, state);
    retentionAudit("audit");
    const preview = previewRetentionPurge({ nowMs: retentionNow });
    expect(preview.markedCounts).toEqual({
      job_logs: 1,
      event_logs: 1,
      audit_events: 0,
    });
    expect(preview.protectedCounts).toEqual({
      job_logs: 4,
      event_logs: 4,
      audit_events: 1,
    });
    expect(preview.sessionPurgeSupported).toBe(false);
    expect(preview.eventLogScope).toBe("settled_websocket_replay");
    expect(
      sqlite.query("SELECT id FROM job_logs WHERE id = ?").get(terminal),
    ).not.toBeNull();

    // A new eligible row after preview must not join the approved batch.
    const later = retentionJob("inserted-after-preview");
    const result = runRetentionPurgeJob({
      planId: preview.id,
      confirmation: "purge",
      nowMs: retentionNow,
    });
    expect(result.purgedCount).toBe(2);
    expect(
      sqlite.query("SELECT id FROM job_logs WHERE id = ?").get(terminal),
    ).toBeNull();
    expect(
      sqlite.query("SELECT id FROM jobs WHERE id = ?").get(terminal),
    ).not.toBeNull();
    expect(
      sqlite.query("SELECT id FROM job_logs WHERE id = ?").get(later),
    ).not.toBeNull();
    expect(
      sqlite
        .query("SELECT id FROM ws_event_log WHERE id = 'ret-test-pending'")
        .get(),
    ).not.toBeNull();
    expect(
      sqlite
        .query("SELECT id FROM audit_logs WHERE id = 'ret-test-audit'")
        .get(),
    ).not.toBeNull();
    expect(
      runRetentionPurgeJob({
        planId: preview.id,
        confirmation: "purge",
        nowMs: retentionNow,
      }),
    ).toEqual(result);
    expect(
      sqlite
        .query(
          "SELECT count(*) AS count FROM audit_logs WHERE action = 'retention.purge'",
        )
        .get(),
    ).toEqual({ count: 1 });
  });

  test("retention refuses a stale batch without partially deleting other candidates", () => {
    const jobId = retentionJob("reactivated");
    const eventId = retentionEvent("still-eligible");
    const preview = previewRetentionPurge({ nowMs: retentionNow });
    sqlite
      .query(
        "UPDATE jobs SET status = 'running', execution_owner = 'new-attempt' WHERE id = ?",
      )
      .run(jobId);
    expect(() =>
      runRetentionPurgeJob({
        planId: preview.id,
        confirmation: "purge",
        nowMs: retentionNow,
      }),
    ).toThrow("candidates changed");
    expect(
      sqlite.query("SELECT id FROM job_logs WHERE id = ?").get(jobId),
    ).not.toBeNull();
    expect(
      sqlite.query("SELECT id FROM ws_event_log WHERE id = ?").get(eventId),
    ).not.toBeNull();

    const newPreview = previewRetentionPurge({ nowMs: retentionNow });
    sqlite
      .query(
        "UPDATE ws_event_log SET payload = '{\"changed\":true}' WHERE id = ?",
      )
      .run(eventId);
    expect(() =>
      runRetentionPurgeJob({
        planId: newPreview.id,
        confirmation: "purge",
        nowMs: retentionNow,
      }),
    ).toThrow("candidates changed");
  });

  test("purged WebSocket cursors require resync even when the last stored event is removed", () => {
    const oldId = retentionEvent("replay-old");
    const freshId = retentionEvent("replay-fresh");
    const oldCursor = createCursor(1, retentionOld * 1000);
    const freshCursor = createCursor(2, retentionNow);
    sqlite
      .query(
        "UPDATE ws_event_log SET channel = 'retention-replay', cursor = ? WHERE id = ?",
      )
      .run(oldCursor, oldId);
    sqlite
      .query(
        "UPDATE ws_event_log SET channel = 'retention-replay', cursor = ?, created_at = ? WHERE id = ?",
      )
      .run(freshCursor, Math.floor(retentionNow / 1000), freshId);
    const request = {
      connectionId: "retention-replay-test",
      channel: "retention-replay",
      fromCursor: oldCursor,
    };
    expect(readEventReplay(request).cursorExpired).toBe(false);
    const preview = previewRetentionPurge({ nowMs: retentionNow });
    expect(preview.markedCount).toBe(1);
    runRetentionPurgeJob({
      planId: preview.id,
      confirmation: "purge",
      nowMs: retentionNow,
    });
    const afterPurge = readEventReplay(request);
    expect(afterPurge.cursorExpired).toBe(true);
    expect(afterPurge.messages.map((message) => message.id)).toEqual([freshId]);

    sqlite
      .query("UPDATE ws_event_log SET created_at = ? WHERE id = ?")
      .run(retentionOld, freshId);
    const lastPreview = previewRetentionPurge({ nowMs: retentionNow });
    runRetentionPurgeJob({
      planId: lastPreview.id,
      confirmation: "purge",
      nowMs: retentionNow,
    });
    const empty = readEventReplay({ ...request, fromCursor: freshCursor });
    expect(empty.messages).toEqual([]);
    expect(empty.cursorExpired).toBe(true);
  });

  test("retention policy and plans survive service reload, reject stale policy, expire and bind the operator", async () => {
    configureRetentionPolicy({ jobLogTtlDays: 31 });
    retentionJob("durable");
    const preview = previewRetentionPurge({
      nowMs: retentionNow,
      actor: "operator-a",
    });
    const reloaded = await import(
      new URL(
        "../services/backup-restore.service.ts?retention-reload",
        import.meta.url,
      ).href
    );
    expect(reloaded.getRetentionPolicy().jobLogTtlDays).toBe(31);
    expect(() =>
      runRetentionPurgeJob({
        planId: preview.id,
        confirmation: "purge",
        nowMs: retentionNow,
        actor: "operator-b",
      }),
    ).toThrow("current operator");
    expect(() =>
      runRetentionPurgeJob({
        planId: preview.id,
        confirmation: "purge",
        nowMs: retentionNow + 15 * 60_000,
        actor: "operator-a",
      }),
    ).toThrow("expired");
    expect(
      reloaded.runRetentionPurgeJob({
        planId: preview.id,
        confirmation: "purge",
        nowMs: retentionNow,
        actor: "operator-a",
      }).purgedCount,
    ).toBe(1);
    const changed = previewRetentionPurge({ nowMs: retentionNow });
    configureRetentionPolicy({ jobLogTtlDays: 32 });
    expect(getRetentionPolicy().jobLogTtlDays).toBe(32);
    expect(() =>
      runRetentionPurgeJob({
        planId: changed.id,
        confirmation: "purge",
        nowMs: retentionNow,
      }),
    ).toThrow("policy changed");
  });

  test("audit deletion requires saved opt-in and never removes retention receipts", () => {
    retentionAudit("ordinary");
    retentionAudit("receipt", "retention.purge");
    configureRetentionPolicy({ auditEventTtlDays: 30 });
    expect(previewRetentionPurge({ nowMs: retentionNow }).markedCount).toBe(0);
    configureRetentionPolicy({ auditEventTtlDays: 30, allowAuditPurge: true });
    const preview = previewRetentionPurge({ nowMs: retentionNow });
    expect(preview.markedCounts.audit_events).toBe(1);
    expect(preview.protectedCounts.audit_events).toBe(1);
    const result = runRetentionPurgeJob({
      planId: preview.id,
      confirmation: "purge",
      nowMs: retentionNow,
    });
    expect(result.purgedCounts.audit_events).toBe(1);
    expect(
      sqlite
        .query("SELECT id FROM audit_logs WHERE id = 'ret-test-ordinary'")
        .get(),
    ).toBeNull();
    expect(
      sqlite
        .query("SELECT id FROM audit_logs WHERE id = 'ret-test-receipt'")
        .get(),
    ).not.toBeNull();
    expect(
      sqlite
        .query("SELECT action FROM audit_logs WHERE id = ?")
        .get(result.auditReceiptId),
    ).toEqual({ action: "retention.purge" });
  });

  test("retention bounds batches and uses strict cutoff timestamps", () => {
    sqlite.transaction(() => {
      for (let index = 0; index < 501; index++)
        retentionEvent(`batch-${index}`);
      retentionEvent("boundary");
      sqlite
        .query(
          "UPDATE ws_event_log SET created_at = ? WHERE id = 'ret-test-boundary'",
        )
        .run((retentionNow - 14 * 86_400_000) / 1000);
    })();
    const preview = previewRetentionPurge({ nowMs: retentionNow });
    expect(preview.markedCount).toBe(500);
    expect(preview.eligibleCounts.event_logs).toBe(501);
    expect(preview.moreAvailable).toBe(true);
    expect(
      runRetentionPurgeJob({
        planId: preview.id,
        confirmation: "purge",
        nowMs: retentionNow,
      }).purgedCount,
    ).toBe(500);
    expect(previewRetentionPurge({ nowMs: retentionNow }).markedCount).toBe(1);
    expect(
      sqlite
        .query("SELECT id FROM ws_event_log WHERE id = 'ret-test-boundary'")
        .get(),
    ).not.toBeNull();
  });

  test("retention rolls back every deletion when its durable audit receipt cannot be written", () => {
    const id = retentionJob("audit-failure");
    const preview = previewRetentionPurge({ nowMs: retentionNow });
    sqlite.exec(
      "CREATE TEMP TRIGGER retention_audit_failure BEFORE INSERT ON audit_logs WHEN NEW.action = 'retention.purge' BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END",
    );
    try {
      expect(() =>
        runRetentionPurgeJob({
          planId: preview.id,
          confirmation: "purge",
          nowMs: retentionNow,
        }),
      ).toThrow("audit unavailable");
      expect(
        sqlite.query("SELECT id FROM job_logs WHERE id = ?").get(id),
      ).not.toBeNull();
    } finally {
      sqlite.exec("DROP TRIGGER retention_audit_failure");
    }
    expect(
      runRetentionPurgeJob({
        planId: preview.id,
        confirmation: "purge",
        nowMs: retentionNow,
      }).purgedCount,
    ).toBe(1);
  });

  test("retention routes require an exact reviewed plan and explicit confirmation", async () => {
    const id = retentionJob("route");
    const missing = await app.request("/backups/retention/purge", {
      method: "POST",
    });
    expect(missing.status).toBe(400);
    const policy = await app.request("/backups/retention/policy");
    expect((await policy.json()).data.allowAuditPurge).toBe(false);
    const previewResponse = await app.request("/backups/retention/preview", {
      method: "POST",
    });
    expect(previewResponse.status).toBe(200);
    const preview = (await previewResponse.json()).data;
    const missingConfirmation = await app.request("/backups/retention/purge", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ planId: preview.id }),
    });
    expect(missingConfirmation.status).toBe(400);
    expect(
      sqlite.query("SELECT id FROM job_logs WHERE id = ?").get(id),
    ).not.toBeNull();
    const purged = await app.request("/backups/retention/purge", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ planId: preview.id, confirmation: "purge" }),
    });
    expect(purged.status).toBe(200);
    expect((await purged.json()).data.purgedCount).toBe(1);
  });

  test("Incremental Checkpoint Streaming & Checkpoint Diff Viewer: computes deltas, reconstructs chains, and diffs checkpoints (bd-1qxhc, bd-qby4w)", () => {
    const c1 = createIncrementalCheckpoint({
      sessionId: "sess-chk",
      files: {
        "src/index.ts": "console.log('v1');",
        "src/old.ts": "export const old = 1;",
      },
      contextTokens: 5000,
      toolCalls: ["view_file"],
      decisions: ["Initial architecture"],
    });
    expect(c1.isFullSnapshot).toBe(true);

    const c2 = createIncrementalCheckpoint({
      sessionId: "sess-chk",
      files: {
        "src/index.ts": "console.log('v2');",
        "src/new.ts": "export const fresh = 2;",
      },
      contextTokens: 8200,
      toolCalls: ["view_file", "replace_file_content"],
      decisions: ["Initial architecture", "Added new.ts and removed old.ts"],
    });
    expect(c2.isFullSnapshot).toBe(false);
    expect(c2.delta?.additions.map((a) => a.key)).toEqual(["src/new.ts"]);
    expect(c2.delta?.modifications.map((m) => m.key)).toEqual(["src/index.ts"]);
    expect(c2.delta?.deletions).toEqual(["src/old.ts"]);

    const reconstructed = reconstructCheckpointState(c2.id);
    expect(reconstructed?.files["src/new.ts"]).toBe("export const fresh = 2;");
    expect(reconstructed?.files["src/old.ts"]).toBeUndefined();
    expect(reconstructed?.contextTokens).toBe(8200);

    const diff = computeCheckpointDiff(c1.id, c2.id);
    expect(diff?.fileChanges.added).toEqual(["src/new.ts"]);
    expect(diff?.fileChanges.modified).toEqual(["src/index.ts"]);
    expect(diff?.fileChanges.deleted).toEqual(["src/old.ts"]);
    expect(diff?.contextDelta.deltaTokens).toBe(3200);
    expect(diff?.toolCallDelta.added).toEqual(["replace_file_content"]);
  });

  test("REST checkpoints retain rewritten history and reject duplicate IDs across sessions", async () => {
    const create = (body: unknown) =>
      app.request("/backups/checkpoints", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const unchanged = "unchanged file content ".repeat(1000);
    const base = {
      sessionId: "rest-session",
      id: "base",
      files: { unchanged, constructor: "regular file" },
      toolCalls: ["read", "read", "write"],
      decisions: ["start", "undo"],
      contextTokens: 23,
      metadata: { old: true },
    };
    expect((await create(base)).status).toBe(201);
    const next = {
      ...base,
      id: "edited",
      files: { unchanged, ["__proto__"]: "also a regular file" },
      toolCalls: ["read", "inspect"],
      decisions: [],
      metadata: {},
    };
    const result = await create(next);
    expect(result.status).toBe(201);
    const { data: checkpoint } = await result.json();
    const row = sqlite
      .query(
        "SELECT value_json FROM gateway_kv_store WHERE namespace = 'incremental_checkpoints_v1' AND key = ?",
      )
      .get(next.id) as { value_json: string };
    expect(row.value_json).not.toContain(unchanged);
    expect(checkpoint.storedSizeBytes).toBe(Buffer.byteLength(row.value_json));
    expect(checkpoint.storedSizeBytes).toBeLessThan(checkpoint.fullSizeBytes);

    for (const sessionId of [next.sessionId, "another-session"]) {
      const conflict = await create({ ...base, sessionId, id: next.id });
      expect(conflict.status).toBe(409);
      expect((await conflict.json()).error.code).toBe(
        "CHECKPOINT_ALREADY_EXISTS",
      );
    }
    const restored = await app.request("/backups/checkpoints/edited");
    expect((await restored.json()).data).toEqual(next);
    const diff = await app.request("/backups/checkpoints/base/diff/edited");
    expect((await diff.json()).data).toMatchObject({
      fileChanges: {
        added: ["__proto__"],
        deleted: ["constructor"],
        modified: [],
      },
      toolCallDelta: { added: ["inspect"], removed: ["read", "write"] },
    });
    const third = await create({ ...next, id: "third" });
    expect((await third.json()).data).toMatchObject({
      baseCheckpointId: next.id,
      sequence: 3,
    });
    const separate = await create({
      ...next,
      id: "separate",
      sessionId: "another-session",
    });
    expect((await separate.json()).data).toMatchObject({
      isFullSnapshot: true,
      sequence: 1,
    });
  });

  test("independent gateway writers extend a checkpoint chain that survives restart and full-snapshot rollover", async () => {
    const filename = join(
      mkdtempSync(join(tmpdir(), "flywheel-checkpoint-writers-")),
      "gateway.db",
    );
    const service = new URL(
      "../services/checkpoint-delta.service.ts",
      import.meta.url,
    ).href;
    async function child(expression: string) {
      const proc = Bun.spawn(
        [
          process.execPath,
          "-e",
          `
        import {createIncrementalCheckpoint as create, reconstructCheckpointState as restore} from ${JSON.stringify(service)};
        console.log(JSON.stringify(${expression}));
      `,
        ],
        {
          env: {
            ...process.env,
            DB_FILE_NAME: filename,
            NODE_ENV: "test",
            LOG_LEVEL: "silent",
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [status, output, errors] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      if (status !== 0) throw new Error(errors || output);
      return JSON.parse(output);
    }
    const create = (id: string) =>
      child(
        `create(${JSON.stringify({
          sessionId: "shared",
          id,
          files: { entry: id },
          decisions: [id],
          toolCalls: ["read", id],
        })}, {maxChainLength: 3})`,
      );
    expect((await create("first")).sequence).toBe(1);
    const siblings = (
      await Promise.all([create("second"), create("third")])
    ).sort((a, b) => a.sequence - b.sequence);
    expect(siblings[0]).toMatchObject({
      baseCheckpointId: "first",
      sequence: 2,
      isFullSnapshot: false,
    });
    expect(siblings[1]).toMatchObject({
      baseCheckpointId: siblings[0].id,
      sequence: 3,
      isFullSnapshot: false,
    });
    expect(await create("fourth")).toMatchObject({
      sequence: 4,
      isFullSnapshot: true,
    });
    const states = await child(
      '["first","second","third","fourth"].map(id => restore(id))',
    );
    for (const [index, id] of [
      "first",
      "second",
      "third",
      "fourth",
    ].entries()) {
      expect(states[index]).toMatchObject({
        id,
        files: { entry: id },
        toolCalls: ["read", id],
        decisions: [id],
      });
    }
  }, 20000);

  test("Safety Policy Simulator, Bead Dependency Graph, and Audit Log Query Builder work end-to-end (bd-1b6lz, bd-1ouud, bd-1jv2y)", async () => {
    // 1. Safety Policy Simulator (bd-1b6lz)
    const simBlock = simulateSafetyPolicy({
      command: "git reset --hard HEAD~1",
    });
    expect(simBlock.allowed).toBe(false);
    expect(simBlock.outcome).toBe("blocked");

    const simSlb = simulateSafetyPolicy({ command: "deploy --env production" });
    expect(simSlb.allowed).toBe(false);
    expect(simSlb.outcome).toBe("require_approval");

    // 2. Bead Dependency Graph Visualization (bd-1ouud)
    const graph = buildBeadDependencyGraph([
      { id: "bd-1", title: "Foundation", status: "open", blockedBy: [] },
      {
        id: "bd-2",
        title: "Service Layer",
        status: "open",
        blockedBy: ["bd-1"],
      },
      { id: "bd-3", title: "API Routes", status: "open", blockedBy: ["bd-2"] },
      { id: "bd-4", title: "Docs", status: "open", blockedBy: ["bd-1"] },
    ]);
    expect(graph.metrics.cycleDetected).toBe(false);
    expect(graph.metrics.criticalPath).toEqual(["bd-1", "bd-2", "bd-3"]);
    expect(graph.metrics.topBottlenecks[0]?.id).toBe("bd-1");
    expect(graph.metrics.topBottlenecks[0]?.unblocksCount).toBe(2);

    // 3. Audit Log Query Builder (bd-1jv2y)
    seedAuditEntry({
      actor: "admin-1",
      action: "agent.terminate",
      resource: "agent:a1",
      outcome: "success",
      workspaceId: "ws-1",
    });
    seedAuditEntry({
      actor: "viewer-1",
      action: "agent.terminate",
      resource: "agent:a2",
      outcome: "denied",
      workspaceId: "ws-1",
    });

    const queryResult = executeAuditQuery(
      {
        name: "Denied Actions",
        filters: [{ field: "outcome", operator: "eq", value: "denied" }],
        groupBy: "actor",
      },
      "csv",
    );
    expect(queryResult.totalMatched).toBe(1);
    expect(queryResult.groups?.["viewer-1"]).toBe(1);
    expect(queryResult.csv).toContain("viewer-1,agent.terminate");

    // Verify HTTP route
    const httpRes = await app.request("/backups/safety-simulator/simulate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ command: "rm -rf /tmp/foo" }),
    });
    expect(httpRes.status).toBe(200);
    const httpBody = (await httpRes.json()) as {
      data: { outcome: string };
    };
    expect(httpBody.data.outcome).toBe("blocked");
  });
});
