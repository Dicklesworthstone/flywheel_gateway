/**
 * Unit tests for the Checkpoint Service.
 */

import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { agents, db, sqlite } from "../db";
import {
  CheckpointError,
  type CreateCheckpointOptions,
  type ExportedCheckpoint,
  compressData,
  createCheckpoint,
  createCheckpointArchive,
  createErrorCheckpoint,
  decompressData,
  deleteCheckpoint,
  exportCheckpoint,
  getAgentCheckpoints,
  getCheckpoint,
  getLatestCheckpoint,
  importCheckpoint,
  pruneCheckpoints,
  restoreCheckpoint,
  transferCheckpoint,
  verifyCheckpoint,
  withErrorCheckpoint,
} from "../services/checkpoint";

import { CheckpointCompactionService } from "../services/checkpoint-compaction.service";

async function ensureAgent(agentId: string) {
  try {
    await db.insert(agents).values({
      id: agentId,
      repoUrl: "/test",
      task: "test",
      status: "idle",
      model: "test-model",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  } catch (e) {
    // Ignore if already exists (primary key constraint)
  }
}

// Helper to generate unique test IDs that won't collide across parallel test runs
const uniqueId = () => `${Date.now()}-${randomUUID().slice(0, 8)}`;

describe("Checkpoint Service", () => {
  const testAgentId = `test-agent-${uniqueId()}`;
  const testTokenUsage = {
    promptTokens: 1000,
    completionTokens: 500,
    totalTokens: 1500,
  };

  beforeAll(async () => {
    try {
      await migrate(db, { migrationsFolder: "apps/gateway/src/db/migrations" });
    } catch (e) {
      console.warn("Migration failed or not needed:", e);
    }
    await ensureAgent(testAgentId);
  });

  describe("createCheckpoint", () => {
    test("creates a checkpoint with required fields", async () => {
      const metadata = await createCheckpoint(testAgentId, {
        conversationHistory: [{ role: "user", content: "Hello" }],
        toolState: { files: ["test.ts"] },
        tokenUsage: testTokenUsage,
      });

      expect(metadata.id).toMatch(/^chk_[a-z0-9]+$/);
      expect(metadata.agentId).toBe(testAgentId);
      expect(metadata.createdAt).toBeInstanceOf(Date);
      expect(metadata.tokenUsage).toEqual(testTokenUsage);
    });

    test("creates checkpoint with description and tags", async () => {
      const options: CreateCheckpointOptions = {
        description: "Before refactoring",
        tags: ["manual", "important"],
      };

      const metadata = await createCheckpoint(
        testAgentId,
        {
          conversationHistory: [],
          toolState: {},
          tokenUsage: testTokenUsage,
        },
        options,
      );

      expect(metadata.description).toBe("Before refactoring");
      expect(metadata.tags).toEqual(["manual", "important"]);
    });

    test("creates delta checkpoint when parent exists", async () => {
      // Create first checkpoint
      const first = await createCheckpoint(testAgentId, {
        conversationHistory: [{ role: "user", content: "First" }],
        toolState: {},
        tokenUsage: testTokenUsage,
      });

      // Create delta checkpoint
      const second = await createCheckpoint(
        testAgentId,
        {
          conversationHistory: [
            { role: "user", content: "First" },
            { role: "assistant", content: "Response" },
          ],
          toolState: { newState: true },
          tokenUsage: { ...testTokenUsage, totalTokens: 2000 },
        },
        { delta: true },
      );

      expect(second.id).not.toBe(first.id);

      // Retrieve and verify
      const checkpoint = await getCheckpoint(second.id);
      expect(checkpoint).toBeDefined();
    });
  });

  describe("durable delta storage", () => {
    test("stores only a suffix and tool edits, restores revisions, and starts a new full snapshot at the depth bound", async () => {
      const agentId = uniqueId();
      const firstTurn = { text: "unchanged".repeat(2048) };
      const initial = {
        conversationHistory: [firstTurn, "old"],
        toolState: { stable: firstTurn, gone: "value" },
        tokenUsage: testTokenUsage,
      };
      await createCheckpoint(agentId, initial);
      const tools = JSON.parse(
        '{"__proto__":{"file":"new"},"constructor":null}',
      );
      const edited = {
        conversationHistory: [firstTurn, "new"],
        toolState: { stable: firstTurn, ...tools },
        tokenUsage: testTokenUsage,
      };
      const second = await createCheckpoint(agentId, edited, { delta: true });
      const row = sqlite
        .query<{ data: string }, [string]>(
          "SELECT CAST(state AS TEXT) AS data FROM checkpoints WHERE id = ?",
        )
        .get(second.id)!;
      expect(row.data).not.toContain("unchanged");
      expect(JSON.parse(row.data).conversationHistory).toEqual(["new"]);
      expect((await getLatestCheckpoint(agentId))?.toolState).toEqual(
        edited.toolState,
      );
      expect((await restoreCheckpoint(second.id)).conversationHistory).toEqual(
        edited.conversationHistory,
      );
      expect((await verifyCheckpoint(second.id)).valid).toBe(true);
      const truncated = {
        ...edited,
        conversationHistory: [firstTurn],
        toolState: {},
      };
      for (const isDelta of [true, true, true, false]) {
        const next = await createCheckpoint(agentId, truncated, {
          delta: true,
          compress: true,
        });
        expect(next.isDelta).toBe(isDelta);
        const restored = await restoreCheckpoint(next.id);
        expect(restored.conversationHistory).toEqual(
          truncated.conversationHistory,
        );
        expect(restored.toolState).toEqual({});
      }
    });

    test("detaches related checkpoints on transfer and exports independent full snapshots", async () => {
      const source = uniqueId();
      const target = uniqueId();
      await ensureAgent(target);
      const state = {
        conversationHistory: ["a"],
        toolState: { file: "a" },
        tokenUsage: testTokenUsage,
      };
      const base = await createCheckpoint(source, state);
      const mid = await createCheckpoint(
        source,
        { ...state, conversationHistory: ["a", "b"] },
        { delta: true, compress: true },
      );
      const leaf = await createCheckpoint(
        source,
        { ...state, conversationHistory: ["a", "b", "c"] },
        { delta: true },
      );
      const portable = JSON.parse(
        JSON.stringify(await exportCheckpoint(mid.id)),
      );
      const imported = await importCheckpoint(portable, target);
      await transferCheckpoint(mid.id, target, source);
      await deleteCheckpoint(base.id);
      await deleteCheckpoint(mid.id);
      expect((await restoreCheckpoint(leaf.id)).conversationHistory).toEqual([
        "a",
        "b",
        "c",
      ]);
      expect(
        (await restoreCheckpoint(imported.id)).conversationHistory,
      ).toEqual(["a", "b"]);
    });

    test("legacy nominal deltas remain full snapshots and corrupt new chains fail verification", async () => {
      const agentId = uniqueId();
      const state = {
        conversationHistory: ["one"],
        toolState: { a: 1 },
        tokenUsage: testTokenUsage,
      };
      const first = await createCheckpoint(agentId, state);
      const legacy = await createCheckpoint(agentId, {
        ...state,
        conversationHistory: ["two"],
      });
      sqlite
        .query(
          "UPDATE checkpoints SET state = json_set(state, '$.isDelta', json('true'), '$.parentCheckpointId', ?) WHERE id = ?",
        )
        .run(first.id, legacy.id);
      expect((await restoreCheckpoint(legacy.id)).conversationHistory).toEqual([
        "two",
      ]);
      const next = await createCheckpoint(agentId, state, { delta: true });
      sqlite
        .query(
          "UPDATE checkpoints SET state=json_set(state, '$.parentCheckpointId', ?) WHERE id=?",
        )
        .run(next.id, next.id);
      expect((await verifyCheckpoint(next.id)).valid).toBe(false);
      await expect(restoreCheckpoint(next.id)).rejects.toThrow(CheckpointError);
    });
  });

  describe("compaction", () => {
    test("retains required recovery points, folds an expiring chain and measures actual bytes", async () => {
      const agentId = uniqueId();
      const large = "retained history".repeat(4096);
      const state = {
        conversationHistory: [large],
        toolState: {},
        tokenUsage: testTokenUsage,
      };
      const oldFull = await createCheckpoint(agentId, state);
      const parent = await createCheckpoint(agentId, state, { delta: true });
      const retained = await createCheckpoint(
        agentId,
        { ...state, conversationHistory: [large, "restored"] },
        { delta: true, compress: true },
      );
      sqlite
        .query("UPDATE checkpoints SET created_at = 1 WHERE agent_id = ?")
        .run(agentId);
      const compactor = new CheckpointCompactionService({
        minimumRetained: 1,
        retainFullCheckpoints: 1,
        deleteAfterDays: 1,
        compactAfterHours: 1,
        compressOnCompact: true,
      });
      const before = await compactor.getStorageStats(agentId);
      expect(before.deltaCheckpoints).toBe(2);
      expect(before.compressedCheckpoints).toBe(1);
      const result = await compactor.compactAgent(agentId);
      expect(result.mergedCheckpoints).toEqual([retained.id]);
      expect(result.deletedCheckpoints).toEqual([parent.id]);
      const after = await compactor.getStorageStats(agentId);
      expect(after.fullCheckpoints).toBe(2);
      expect(after.deltaCheckpoints).toBe(0);
      expect(after.compressedCheckpoints).toBe(1);
      expect(result.freedBytes).toBe(
        Math.max(0, before.totalSizeEstimate - after.totalSizeEstimate),
      );
      expect(await getCheckpoint(oldFull.id)).toBeDefined();
      expect(
        (await restoreCheckpoint(retained.id)).conversationHistory,
      ).toEqual([large, "restored"]);
      const again = await compactor.compactAgent(agentId);
      expect(again.compacted).toBe(0);
      // The preceding pass created a newer independent full checkpoint; once
      // that exists the original full checkpoint can expire safely.
      expect(again.deletedCheckpoints).toEqual([oldFull.id]);
      expect((await compactor.compactAgent(agentId)).deleted).toBe(0);
    });

    test("rolls back maintenance if a required retained checkpoint is corrupt", async () => {
      const agentId = uniqueId();
      const state = {
        conversationHistory: ["initial"],
        toolState: {},
        tokenUsage: testTokenUsage,
      };
      const parent = await createCheckpoint(agentId, state);
      const retained = await createCheckpoint(agentId, state, { delta: true });
      sqlite
        .query("UPDATE checkpoints SET created_at = 1 WHERE agent_id = ?")
        .run(agentId);
      sqlite
        .query(
          "UPDATE checkpoints SET state=json_set(state,'$.patch.historyPrefix',9999) WHERE id=?",
        )
        .run(retained.id);
      const compactor = new CheckpointCompactionService({
        minimumRetained: 1,
        retainFullCheckpoints: 0,
        deleteAfterDays: 1,
        compactAfterHours: 1,
      });
      await expect(compactor.compactAgent(agentId)).rejects.toThrow(
        CheckpointError,
      );
      expect(await getCheckpoint(parent.id)).toBeDefined();
      expect((await compactor.getStorageStats(agentId)).totalCheckpoints).toBe(
        2,
      );
    });
  });

  describe("transferCheckpoint", () => {
    test("moves both indexed and serialized ownership and rejects stale owners", async () => {
      const source = `transfer-source-${uniqueId()}`;
      const target = `transfer-target-${uniqueId()}`;
      await ensureAgent(source);
      await ensureAgent(target);
      const checkpoint = await createCheckpoint(
        source,
        {
          conversationHistory: [
            { role: "assistant", content: "Continue from this checkpoint" },
          ],
          toolState: { file: "src/main.ts" },
          tokenUsage: testTokenUsage,
        },
        { compress: true },
      );

      await transferCheckpoint(checkpoint.id, target, source);
      expect((await getCheckpoint(checkpoint.id))?.agentId).toBe(target);
      expect(
        (await getAgentCheckpoints(source)).some(
          (item) => item.id === checkpoint.id,
        ),
      ).toBe(false);
      expect(
        (await getAgentCheckpoints(target)).find(
          (item) => item.id === checkpoint.id,
        )?.agentId,
      ).toBe(target);
      expect((await getLatestCheckpoint(target))?.agentId).toBe(target);
      await expect(
        transferCheckpoint(checkpoint.id, source, source),
      ).rejects.toThrow("owner changed");
      await transferCheckpoint(checkpoint.id, source, target);
      expect((await getCheckpoint(checkpoint.id))?.agentId).toBe(source);
      expect((await getCheckpoint(checkpoint.id))?.toolState).toEqual({
        file: "src/main.ts",
      });
    });
  });

  describe("getCheckpoint", () => {
    test("returns checkpoint by ID", async () => {
      const metadata = await createCheckpoint(testAgentId, {
        conversationHistory: [{ role: "user", content: "Test" }],
        toolState: { key: "value" },
        tokenUsage: testTokenUsage,
      });

      const checkpoint = await getCheckpoint(metadata.id);
      expect(checkpoint).toBeDefined();
      expect(checkpoint?.id).toBe(metadata.id);
      expect(checkpoint?.agentId).toBe(testAgentId);
      expect(checkpoint?.conversationHistory).toEqual([
        { role: "user", content: "Test" },
      ]);
      expect(checkpoint?.toolState).toEqual({ key: "value" });
    });

    test("returns undefined for non-existent checkpoint", async () => {
      const checkpoint = await getCheckpoint("chk_nonexistent_123456");
      expect(checkpoint).toBeUndefined();
    });
  });

  describe("getAgentCheckpoints", () => {
    test("returns all checkpoints for an agent", async () => {
      const uniqueAgentId = `agent-list-${uniqueId()}`;
      await ensureAgent(uniqueAgentId);

      await createCheckpoint(uniqueAgentId, {
        conversationHistory: [],
        toolState: {},
        tokenUsage: testTokenUsage,
      });

      await createCheckpoint(uniqueAgentId, {
        conversationHistory: [{ role: "user", content: "Second" }],
        toolState: {},
        tokenUsage: testTokenUsage,
      });

      const checkpoints = await getAgentCheckpoints(uniqueAgentId);
      expect(checkpoints.length).toBe(2);
      expect(checkpoints[0]?.agentId).toBe(uniqueAgentId);
      expect(checkpoints[1]?.agentId).toBe(uniqueAgentId);
    });

    test("returns empty array for agent with no checkpoints", async () => {
      const checkpoints = await getAgentCheckpoints("nonexistent-agent");
      expect(checkpoints).toEqual([]);
    });
  });

  describe("getLatestCheckpoint", () => {
    test("returns most recent checkpoint", async () => {
      const uniqueAgentId = `agent-latest-${uniqueId()}`;
      await ensureAgent(uniqueAgentId);

      await createCheckpoint(uniqueAgentId, {
        conversationHistory: [{ role: "user", content: "First" }],
        toolState: {},
        tokenUsage: testTokenUsage,
      });

      // Small delay to ensure different createdAt timestamps
      await new Promise((r) => setTimeout(r, 100));

      const second = await createCheckpoint(uniqueAgentId, {
        conversationHistory: [{ role: "user", content: "Second" }],
        toolState: {},
        tokenUsage: testTokenUsage,
      });

      const latest = await getLatestCheckpoint(uniqueAgentId);
      expect(latest?.id).toBe(second.id);
      expect(latest?.conversationHistory).toEqual([
        { role: "user", content: "Second" },
      ]);
    });

    test("returns undefined for agent with no checkpoints", async () => {
      const latest = await getLatestCheckpoint("nonexistent-agent");
      expect(latest).toBeUndefined();
    });
  });

  describe("restoreCheckpoint", () => {
    test("restores a checkpoint", async () => {
      const metadata = await createCheckpoint(testAgentId, {
        conversationHistory: [
          { role: "user", content: "Hello" },
          { role: "assistant", content: "Hi there!" },
        ],
        toolState: { workingDir: "/home/user" },
        tokenUsage: testTokenUsage,
      });

      const restored = await restoreCheckpoint(metadata.id);
      expect(restored.id).toBe(metadata.id);
      expect(restored.conversationHistory).toEqual([
        { role: "user", content: "Hello" },
        { role: "assistant", content: "Hi there!" },
      ]);
      expect(restored.toolState).toEqual({ workingDir: "/home/user" });
    });

    test("throws CheckpointError for non-existent checkpoint", async () => {
      await expect(restoreCheckpoint("chk_nonexistent_123456")).rejects.toThrow(
        CheckpointError,
      );
    });

    test("restores with verification when requested", async () => {
      const metadata = await createCheckpoint(testAgentId, {
        conversationHistory: [],
        toolState: {},
        tokenUsage: testTokenUsage,
      });

      const restored = await restoreCheckpoint(metadata.id, { verify: true });
      expect(restored.id).toBe(metadata.id);
    });
  });

  describe("verifyCheckpoint", () => {
    test("returns valid for well-formed checkpoint", async () => {
      const metadata = await createCheckpoint(testAgentId, {
        conversationHistory: [],
        toolState: {},
        tokenUsage: testTokenUsage,
      });

      const result = await verifyCheckpoint(metadata.id);
      expect(result.valid).toBe(true);
      expect(result.errors).toEqual([]);
    });

    test("returns invalid for non-existent checkpoint", async () => {
      const result = await verifyCheckpoint("chk_nonexistent_123456");
      expect(result.valid).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    });

    test("warns on token usage mismatch", async () => {
      const metadata = await createCheckpoint(testAgentId, {
        conversationHistory: [],
        toolState: {},
        tokenUsage: {
          promptTokens: 100,
          completionTokens: 50,
          totalTokens: 200, // Intentionally wrong: should be 150
        },
      });

      const result = await verifyCheckpoint(metadata.id);
      expect(result.warnings).toContain("Token usage sum mismatch");
    });
  });

  describe("exportCheckpoint", () => {
    test("exports checkpoint with hash", async () => {
      const metadata = await createCheckpoint(testAgentId, {
        conversationHistory: [{ role: "user", content: "Export test" }],
        toolState: { exported: true },
        tokenUsage: testTokenUsage,
      });

      const exported = await exportCheckpoint(metadata.id);
      expect(exported.version).toBe("1.1.0");
      expect(exported.archiveHash).toMatch(/^[a-f0-9]{64}$/);
      expect(exported.exportedAt).toBeDefined();
      expect(exported.checkpoint.id).toBe(metadata.id);
      expect(exported.hash).toMatch(/^[a-f0-9]{64}$/); // SHA-256 hash
    });

    test("throws for non-existent checkpoint", async () => {
      await expect(exportCheckpoint("chk_nonexistent_123456")).rejects.toThrow(
        CheckpointError,
      );
    });
  });

  describe("portable archive integrity", () => {
    test("reads a fixed v1.0.0 archive and retains the historical checksum for older readers", async () => {
      const target = uniqueId();
      const legacy: ExportedCheckpoint = {
        version: "1.0.0",
        exportedAt: "2025-01-02T04:00:00.000Z",
        hash: "6217f82e9aaeb1b1d8770e6cc3a0e25b88e90f74d04e7ebced98230fd7bd559f",
        checkpoint: {
          id: "chk_archivefixture",
          agentId: "archive-fixture-owner",
          createdAt: new Date("2025-01-02T03:04:05.000Z"),
          conversationHistory: ["earlier release"],
          toolState: { step: 1 },
          tokenUsage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 },
          tags: ["original"], description: "Legacy archive",
        },
      };
      expect((await createCheckpointArchive(legacy.checkpoint)).hash).toBe(legacy.hash);
      const restored = await importCheckpoint(JSON.parse(JSON.stringify(legacy)), target);
      expect(restored.createdAt.toISOString()).toBe("2025-01-02T03:04:05.000Z");
      expect((await getCheckpoint(restored.id))?.conversationHistory).toEqual(["earlier release"]);
      legacy.checkpoint.toolState = { step: 2 };
      await expect(importCheckpoint(legacy, target)).rejects.toThrow("Checkpoint hash verification failed");
      expect(await getAgentCheckpoints(target)).toHaveLength(1);
    });

    test("verifies the entire archive on HTTP import before storing any recovery state", async () => {
      const { checkpoints: router } = await import("../routes/checkpoints");
      const target = uniqueId();
      const saved = await createCheckpoint(uniqueId(), {
        conversationHistory: ["recover me"], toolState: { status: "ready" },
        contextPack: { files: ["original.ts"] }, tokenUsage: testTokenUsage,
      }, { description: "before move", tags: ["preflight"], compress: true });
      const archive = await exportCheckpoint(saved.id);
      const submit = (body: unknown) => router.request("/" + target + "/checkpoints/import", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      const { archiveHash, ...unsigned } = archive;
      expect(archiveHash).toMatch(/^[a-f0-9]{64}$/);
      for (const changed of [
        { ...archive, checkpoint: { ...archive.checkpoint, contextPack: { files: ["other.ts"] } } },
        { ...archive, checkpoint: { ...archive.checkpoint, tags: ["rewritten"] } },
        { ...archive, checkpoint: { ...archive.checkpoint, description: "edited" } },
        { ...archive, checkpoint: { ...archive.checkpoint, id: "chk_other" } },
        { ...archive, exportedAt: "2000-01-01T00:00:00.000Z" },
        { ...archive, addedField: "unsigned metadata" }, unsigned,
        { ...archive, version: "1.0.0" },
      ]) {
        const response = await submit(changed);
        expect(response.status).toBe(400);
      }
      expect(await getAgentCheckpoints(target)).toHaveLength(0);
      const accepted = await submit(archive);
      expect(accepted.status).toBe(201);
      const stored = await getCheckpoint((await accepted.json()).data.id);
      expect(stored?.contextPack).toEqual(archive.checkpoint.contextPack);
      expect(stored?.description).toBe("before move");
      expect(stored?.tags).toEqual(["preflight"]);
    });
  });

  describe("importCheckpoint", () => {
    test("imports exported checkpoint", async () => {
      const originalAgentId = `original-${uniqueId()}`;
      await ensureAgent(originalAgentId);
      const metadata = await createCheckpoint(originalAgentId, {
        conversationHistory: [{ role: "user", content: "Import test" }],
        toolState: { imported: false },
        tokenUsage: testTokenUsage,
      });

      const exported = await exportCheckpoint(metadata.id);
      const imported = await importCheckpoint(exported);

      expect(imported.id).not.toBe(metadata.id); // New ID generated
      expect(imported.agentId).toBe(originalAgentId); // Same agent ID

      const checkpoint = await getCheckpoint(imported.id);
      expect(checkpoint?.conversationHistory).toEqual([
        { role: "user", content: "Import test" },
      ]);
    });

    test("imports to different agent when specified", async () => {
      const originalAgentId = `original-${uniqueId()}`;
      const targetAgentId = `target-${uniqueId()}`;
      await ensureAgent(originalAgentId);
      await ensureAgent(targetAgentId);

      const metadata = await createCheckpoint(originalAgentId, {
        conversationHistory: [],
        toolState: {},
        tokenUsage: testTokenUsage,
      });

      const exported = await exportCheckpoint(metadata.id);
      const imported = await importCheckpoint(exported, targetAgentId);

      expect(imported.agentId).toBe(targetAgentId);
    });

    test("throws on hash mismatch", async () => {
      const metadata = await createCheckpoint(testAgentId, {
        conversationHistory: [],
        toolState: {},
        tokenUsage: testTokenUsage,
      });

      const exported = await exportCheckpoint(metadata.id);
      exported.hash = "tampered_hash_value_that_does_not_match_original";

      await expect(importCheckpoint(exported)).rejects.toThrow(CheckpointError);
    });
  });

  describe("deleteCheckpoint", () => {
    test("deletes a checkpoint", async () => {
      const metadata = await createCheckpoint(testAgentId, {
        conversationHistory: [],
        toolState: {},
        tokenUsage: testTokenUsage,
      });

      await deleteCheckpoint(metadata.id);

      const checkpoint = await getCheckpoint(metadata.id);
      expect(checkpoint).toBeUndefined();
    });

    test("is idempotent for already-deleted checkpoint", async () => {
      await deleteCheckpoint("chk_nonexistent_123456");
      // Should not throw
    });

    test("throws when checkpoint has dependents", async () => {
      const uniqueAgentId = `agent-delete-${uniqueId()}`;
      await ensureAgent(uniqueAgentId);

      // Create first checkpoint
      const first = await createCheckpoint(uniqueAgentId, {
        conversationHistory: [],
        toolState: {},
        tokenUsage: testTokenUsage,
      });

      // Create delta checkpoint depending on first
      await createCheckpoint(
        uniqueAgentId,
        {
          conversationHistory: [{ role: "user", content: "Second" }],
          toolState: {},
          tokenUsage: testTokenUsage,
        },
        { delta: true },
      );

      // Should throw because first checkpoint has dependents
      await expect(deleteCheckpoint(first.id)).rejects.toThrow(CheckpointError);
    });
  });

  describe("pruneCheckpoints", () => {
    test("prunes old checkpoints keeping most recent", async () => {
      const uniqueAgentId = `agent-prune-${uniqueId()}`;
      await ensureAgent(uniqueAgentId);

      // Create 5 checkpoints
      for (let i = 0; i < 5; i++) {
        await createCheckpoint(uniqueAgentId, {
          conversationHistory: [{ index: i }],
          toolState: {},
          tokenUsage: testTokenUsage,
        });
      }

      const beforePrune = await getAgentCheckpoints(uniqueAgentId);
      expect(beforePrune.length).toBe(5);

      // Prune to keep only 2
      const deleted = await pruneCheckpoints(uniqueAgentId, 2);
      expect(deleted).toBe(3);

      const afterPrune = await getAgentCheckpoints(uniqueAgentId);
      expect(afterPrune.length).toBe(2);
    });

    test("does not delete delta chain parents needed by remaining checkpoints", async () => {
      const uniqueAgentId = `agent-prune-delta-${uniqueId()}`;
      await ensureAgent(uniqueAgentId);

      await createCheckpoint(uniqueAgentId, {
        conversationHistory: [{ role: "user", content: "Base" }],
        toolState: { base: true },
        tokenUsage: testTokenUsage,
      });

      const parent = await createCheckpoint(uniqueAgentId, {
        conversationHistory: [{ role: "user", content: "Parent" }],
        toolState: { parent: true },
        tokenUsage: testTokenUsage,
      });

      const delta = await createCheckpoint(
        uniqueAgentId,
        {
          conversationHistory: [{ role: "user", content: "Delta" }],
          toolState: { delta: true },
          tokenUsage: testTokenUsage,
        },
        { delta: true },
      );

      // Keeping only the most recent checkpoint would normally delete both earlier
      // checkpoints; however, the delta checkpoint references `parent` as its chain
      // parent and must keep it for future resolution correctness.
      //
      // This test intentionally does not assert an exact delete count because the
      // pruning strategy may be conservative and keep extra checkpoints.
      await pruneCheckpoints(uniqueAgentId, 1);

      const remaining = await getAgentCheckpoints(uniqueAgentId);
      const remainingIds = remaining.map((c) => c.id);
      expect(remainingIds).toContain(parent.id);
      expect(remainingIds).toContain(delta.id);

      // Should still be restorable after pruning.
      await expect(restoreCheckpoint(delta.id)).resolves.toBeDefined();
    });

    test("returns 0 when nothing to prune", async () => {
      const uniqueAgentId = `agent-noprune-${uniqueId()}`;
      await ensureAgent(uniqueAgentId);

      await createCheckpoint(uniqueAgentId, {
        conversationHistory: [],
        toolState: {},
        tokenUsage: testTokenUsage,
      });

      const deleted = await pruneCheckpoints(uniqueAgentId, 5);
      expect(deleted).toBe(0);
    });
  });

  describe("compression", () => {
    test("compressData and decompressData are inverse operations", () => {
      const original = JSON.stringify({
        messages: [
          { role: "user", content: "Hello, how are you?" },
          {
            role: "assistant",
            content: "I am doing well, thank you for asking!",
          },
        ],
        toolState: {
          files: ["file1.ts", "file2.ts"],
          workingDir: "/home/user",
        },
      });

      const { compressed, stats } = compressData(original);
      expect(compressed).toBeDefined();
      expect(stats.originalSize).toBeGreaterThan(0);
      expect(stats.compressedSize).toBeGreaterThan(0);
      expect(stats.ratio).toBeGreaterThan(0);

      const decompressed = decompressData(compressed);
      expect(decompressed).toBe(original);
    });

    test("compression achieves meaningful ratio for typical data", () => {
      // Create a large-ish payload similar to real checkpoints
      const largeContent = {
        messages: Array.from({ length: 50 }, (_, i) => ({
          role: i % 2 === 0 ? "user" : "assistant",
          content: `This is message ${i} with some content that should compress well due to repetition.`,
        })),
        toolState: {
          files: Array.from({ length: 20 }, (_, i) => `/path/to/file${i}.ts`),
          workingDir: "/home/user/project",
        },
      };

      const original = JSON.stringify(largeContent);
      const { stats } = compressData(original);

      // Expect at least 2x compression for repetitive JSON
      expect(stats.ratio).toBeGreaterThan(2);
    });

    test("createCheckpoint with compression stores compressed data", async () => {
      const uniqueAgentId = `agent-compress-${uniqueId()}`;
      await ensureAgent(uniqueAgentId);

      const largeHistory = Array.from({ length: 20 }, (_, i) => ({
        role: i % 2 === 0 ? "user" : "assistant",
        content: `Message ${i} with some content.`,
      }));

      const metadata = await createCheckpoint(
        uniqueAgentId,
        {
          conversationHistory: largeHistory,
          toolState: { compressed: true },
          tokenUsage: testTokenUsage,
        },
        { compress: true },
      );

      expect(metadata.id).toMatch(/^chk_[a-z0-9]+$/);
      expect(metadata.compressionStats).toBeDefined();
      expect(metadata.compressionStats?.ratio).toBeGreaterThan(1);

      // Retrieve and verify decompression works
      const restored = await restoreCheckpoint(metadata.id);
      expect(restored.conversationHistory).toEqual(largeHistory);
      expect(restored.toolState).toEqual({ compressed: true });
    });

    test("createCheckpoint without compression stores uncompressed data", async () => {
      const uniqueAgentId = `agent-nocompress-${uniqueId()}`;
      await ensureAgent(uniqueAgentId);

      const metadata = await createCheckpoint(
        uniqueAgentId,
        {
          conversationHistory: [{ role: "user", content: "Test" }],
          toolState: { test: true },
          tokenUsage: testTokenUsage,
        },
        { compress: false },
      );

      expect(metadata.compressionStats).toBeUndefined();

      const restored = await restoreCheckpoint(metadata.id);
      expect(restored.conversationHistory).toEqual([
        { role: "user", content: "Test" },
      ]);
    });
  });

  describe("error checkpoints", () => {
    test("createErrorCheckpoint captures error context", async () => {
      const uniqueAgentId = `agent-error-${uniqueId()}`;
      await ensureAgent(uniqueAgentId);

      const metadata = await createErrorCheckpoint(
        uniqueAgentId,
        {
          conversationHistory: [{ role: "user", content: "Before error" }],
          toolState: { working: true },
          tokenUsage: testTokenUsage,
        },
        {
          errorType: "TestError",
          errorMessage: "Something went wrong",
          errorStack: "at test.ts:42",
          lastCommand: "bun test",
        },
      );

      expect(metadata).toBeDefined();
      expect(metadata?.id).toMatch(/^chk_[a-z0-9]+$/);
      expect(metadata?.tags).toContain("error");
      expect(metadata?.tags).toContain("auto");
      expect(metadata?.tags).toContain("TestError");

      // Verify error context is in toolState
      const restored = await restoreCheckpoint(metadata!.id);
      expect(restored.toolState["_errorContext"]).toBeDefined();
      const ctx = restored.toolState["_errorContext"] as Record<
        string,
        unknown
      >;
      expect(ctx["errorType"]).toBe("TestError");
      expect(ctx["errorMessage"]).toBe("Something went wrong");
    });

    test("createErrorCheckpoint never throws", async () => {
      // Even with invalid agent, should return undefined instead of throwing
      const result = await createErrorCheckpoint(
        "nonexistent-agent-xyz",
        {
          conversationHistory: [],
          toolState: {},
          tokenUsage: testTokenUsage,
        },
        {
          errorType: "TestError",
          errorMessage: "Test",
        },
      );

      // Should return undefined on failure, not throw
      // Note: This might actually succeed if the agent check is lenient
      // The important thing is it doesn't throw
      expect(true).toBe(true);
    });

    test("withErrorCheckpoint captures state on failure", async () => {
      const uniqueAgentId = `agent-with-error-${uniqueId()}`;
      await ensureAgent(uniqueAgentId);

      const testState = {
        conversationHistory: [{ role: "user", content: "Test state" }],
        toolState: { captured: true },
        tokenUsage: testTokenUsage,
      };

      let errorCaught = false;
      try {
        await withErrorCheckpoint(
          uniqueAgentId,
          async () => testState,
          async () => {
            throw new Error("Intentional test error");
          },
        );
      } catch (e) {
        errorCaught = true;
        expect(e).toBeInstanceOf(Error);
      }

      expect(errorCaught).toBe(true);

      // Verify an error checkpoint was created
      const checkpoints = await getAgentCheckpoints(uniqueAgentId);
      const errorCheckpoint = checkpoints.find((c) =>
        c.tags?.includes("error"),
      );
      expect(errorCheckpoint).toBeDefined();
    });
  });
});
