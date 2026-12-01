import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  CodebaseScanHandler,
  type CodebaseScanInput,
} from "../jobs/handlers/codebase-scan.handler";
import type { JobContext } from "../types/job.types";

const sourceFiles = {
  "README.md": "A real repository fixture.\n",
  "src/main.ts": "export const main = 1;\n",
  "src/main.test.ts": "test('main', () => {});\n",
  "src/ui/view.tsx": "export const view = <div />;\n",
  "src/generated/schema.ts": "export type Schema = string;\n",
  "src/generated-old/keep.ts": "export const keep = true;\n",
  "tests/case.ts": "export const testCase = 'outside src';\n",
};

async function makeRepository(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "flywheel-codebase-scan-"));
  for (const [path, content] of Object.entries({
    ...sourceFiles,
    "node_modules/package/index.ts": "dependency",
    ".git/HEAD": "ref: refs/heads/main",
  })) {
    const fullPath = join(root, path);
    await mkdir(dirname(fullPath), { recursive: true });
    await writeFile(fullPath, content);
  }
  return root;
}

function makeContext(
  input: CodebaseScanInput,
  options: {
    savedCheckpoint?: unknown;
    checkCancellation?: () => void;
    onCheckpoint?: () => void;
  } = {},
): JobContext<CodebaseScanInput> & { savedCheckpoint: unknown } {
  return {
    input,
    savedCheckpoint: options.savedCheckpoint ?? null,
    job: {
      id: crypto.randomUUID(),
      type: "codebase_scan",
      status: "running",
      priority: 1,
      input: { ...input },
      progress: { current: 0, total: 100, percentage: 0, message: "Starting" },
      createdAt: new Date(),
      retry: { attempts: 0, maxAttempts: 0, backoffMs: 0 },
      metadata: {},
    },
    async updateProgress() {},
    async setStage() {},
    async checkpoint(state) {
      // Match the database serialization boundary: subsequent changes to the
      // live result array must not change the persisted checkpoint.
      this.savedCheckpoint = structuredClone(state);
      options.onCheckpoint?.();
    },
    async getCheckpoint() {
      return structuredClone(this.savedCheckpoint);
    },
    isCancelled: () => false,
    throwIfCancelled() {
      options.checkCancellation?.();
    },
    log() {},
  };
}

describe("real codebase scan handler", () => {
  test("default scanning returns root and nested sources with accurate metadata", async () => {
    const root = await makeRepository();
    const input = { path: root, includeStats: true };
    const handler = new CodebaseScanHandler();
    expect((await handler.validate(input)).valid).toBe(true);

    const result = await handler.execute(makeContext(input));
    expect(result.files.map((file) => file.relativePath).sort()).toEqual(
      Object.keys(sourceFiles).sort(),
    );
    expect(result.totalFiles).toBe(Object.keys(sourceFiles).length);
    expect(result.totalSize).toBe(
      Object.values(sourceFiles).reduce(
        (total, content) => total + Buffer.byteLength(content),
        0,
      ),
    );
    for (const file of result.files) {
      expect(file.path).toBe(join(root, file.relativePath));
      expect(Number.isFinite(Date.parse(file.modifiedAt!))).toBe(true);
    }
  });

  test("basename include and exclude globs work at every directory depth", async () => {
    const root = await makeRepository();
    const result = await new CodebaseScanHandler().execute(
      makeContext({
        path: root,
        patterns: ["*.ts"],
        excludePatterns: ["*.test.ts", "generated"],
      }),
    );
    expect(result.files.map((file) => file.relativePath).sort()).toEqual([
      "src/generated-old/keep.ts",
      "src/main.ts",
      "tests/case.ts",
    ]);
  });

  test("relative path globs select nested sources and prune exact excluded subtrees", async () => {
    const root = await makeRepository();
    const result = await new CodebaseScanHandler().execute(
      makeContext({
        path: root,
        patterns: ["./src/**/*.{ts,tsx}"],
        excludePatterns: ["src/generated/**", "**/*.test.ts"],
      }),
    );
    expect(result.files.map((file) => file.relativePath).sort()).toEqual([
      "src/generated-old/keep.ts",
      "src/main.ts",
      "src/ui/view.tsx",
    ]);
  });

  test("an empty exclude list excludes nothing while an explicit wildcard excludes everything", async () => {
    const root = await makeRepository();
    const handler = new CodebaseScanHandler();
    const included = await handler.execute(
      makeContext({ path: root, patterns: [], excludePatterns: [] }),
    );
    expect(included.totalFiles).toBe(Object.keys(sourceFiles).length);
    const excluded = await handler.execute(
      makeContext({ path: root, excludePatterns: ["*"] }),
    );
    expect(excluded.files).toEqual([]);
  });

  test("a file limit bounds results and preserves exact totals", async () => {
    const root = await makeRepository();
    const result = await new CodebaseScanHandler().execute(
      makeContext({ path: root, maxFiles: 2, includeStats: true }),
    );
    expect(result.totalFiles).toBe(2);
    expect(result.files).toHaveLength(2);
    expect(result.totalSize).toBe(
      result.files.reduce((total, file) => total + file.size!, 0),
    );
  });

  test("missing and non-directory roots fail instead of reporting empty success", async () => {
    const root = await makeRepository();
    const handler = new CodebaseScanHandler();
    for (const path of [join(root, "missing"), join(root, "README.md")]) {
      expect((await handler.validate({ path })).valid).toBe(false);
      await expect(handler.execute(makeContext({ path }))).rejects.toThrow();
    }
  });

  test("malformed job input is rejected before traversing", async () => {
    const root = await makeRepository();
    const handler = new CodebaseScanHandler();
    for (const input of [
      { path: 42 },
      { path: root, patterns: "*.ts" },
      { path: root, excludePatterns: [null] },
      { path: root, maxFiles: 1.5 },
      { path: root, maxFiles: Number.POSITIVE_INFINITY },
      { path: root, maxFiles: 0 },
      { path: root, includeStats: "true" },
    ]) {
      expect(
        (await handler.validate(input as unknown as CodebaseScanInput)).valid,
      ).toBe(false);
    }
  });

  test("cancellation is observed during directory discovery", async () => {
    const root = await makeRepository();
    let checks = 0;
    const cancelled = new Error("cancelled during discovery");
    const context = makeContext(
      { path: root },
      {
        checkCancellation() {
          if (++checks === 3) throw cancelled;
        },
      },
    );
    await expect(new CodebaseScanHandler().execute(context)).rejects.toBe(
      cancelled,
    );
    expect(context.savedCheckpoint).toBeNull();
  });

  test("a cancelled scan resumes its persisted checkpoint without duplicated files", async () => {
    const root = await makeRepository();
    const input = { path: root, includeStats: true };
    const handler = new CodebaseScanHandler();
    const cancelled = new Error("cancelled after checkpoint");
    let checkpointSaved = false;
    const context = makeContext(input, {
      onCheckpoint() {
        checkpointSaved = true;
      },
      checkCancellation() {
        if (checkpointSaved) throw cancelled;
      },
    });
    await expect(handler.execute(context)).rejects.toBe(cancelled);
    expect(context.savedCheckpoint).not.toBeNull();

    const resumed = await handler.execute(
      makeContext(input, { savedCheckpoint: context.savedCheckpoint }),
    );
    const fresh = await handler.execute(makeContext(input));
    expect(resumed.files).toEqual(fresh.files);
    expect(resumed.totalSize).toBe(fresh.totalSize);
  });
});
