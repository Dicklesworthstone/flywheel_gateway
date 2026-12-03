import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, open, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ContextBuildHandler,
  type ContextBuildInput,
} from "../jobs/handlers/context-build.handler";
import { JobService, JobValidationError } from "../services/job.service";
import { countTokens } from "../services/tokenizer.service";
import type { JobContext } from "../types/job.types";

function makeContext(
  input: ContextBuildInput,
  checkCancellation: () => void = () => {},
): JobContext<ContextBuildInput> {
  return {
    input,
    job: {
      id: crypto.randomUUID(),
      type: "context_build",
      status: "running",
      priority: 1,
      input: { ...input },
      createdAt: new Date(),
      metadata: {},
      progress: { current: 0, total: 1, percentage: 0, message: "Starting" },
      retry: { attempts: 0, maxAttempts: 0, backoffMs: 0 },
    },
    async updateProgress() {},
    async setStage() {},
    async checkpoint() {},
    async getCheckpoint() {
      return null;
    },
    isCancelled: () => false,
    throwIfCancelled: checkCancellation,
    log() {},
  };
}

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "flywheel-context-job-"));
  const source =
    'export const sample = "quotes \\" and Unicode 🐙";\n```\n<![CDATA[end ]]> <tag>&value</tag>\n';
  const path = join(directory, 'source&".ts');
  await writeFile(path, source);
  return { directory, path, source };
}

describe("Context build job content and budgets", () => {
  test.each([
    "markdown",
    "xml",
    "json",
  ] as const)("preserves source and accounts for the complete %s representation", async (format) => {
    const { path, source } = await fixture();
    const result = await new ContextBuildHandler().execute(
      makeContext({
        files: [path],
        format,
        includeMetadata: true,
        maxTokens: 2000,
      }),
    );
    expect(result.filesIncluded).toBe(1);
    expect(result.filesSkipped).toBe(0);
    expect(result.filesTruncated).toBe(0);
    expect(result.truncated).toBe(false);
    expect(result.tokenCountMethod).toBe("gateway_estimate");
    expect(result.totalTokens).toBe(countTokens(result.context));
    expect(result.totalTokens).toBeGreaterThan(countTokens(source));
    expect(result.totalTokens).toBeLessThanOrEqual(2000);
    if (format === "json") {
      const parsed = JSON.parse(result.context);
      expect(parsed.files[0].content).toBe(source);
      expect(parsed.metadata.generated).toBe(result.builtAt);
      expect(parsed.files[0].truncated).toBe(false);
    } else if (format === "xml") {
      expect(result.context).toContain("source&amp;&quot;.ts");
      expect(
        Array.from(
          result.context.matchAll(/<!\[CDATA\[([\s\S]*?)\]\]>/g),
          (match) => match[1],
        ).join(""),
      ).toBe(source);
      expect(result.context).toContain("</file>\n  </files>\n</context>");
    } else {
      expect(result.context).toContain("````ts\n");
      expect(result.context).toContain(source);
      expect(result.context.endsWith("````\n\n")).toBe(true);
    }
  });

  test.each([
    "markdown",
    "xml",
    "json",
  ] as const)("fits escaped and truncated %s source within a hard rendered estimate", async (format) => {
    const { path } = await fixture();
    const source = 'const x = "\\"🐙";\n]]> ``` '.repeat(2500);
    await writeFile(path, source);
    const result = await new ContextBuildHandler().execute(
      makeContext({
        files: [path],
        maxTokens: 350,
        includeMetadata: true,
        format,
      }),
    );
    expect(result.totalTokens).toBe(countTokens(result.context));
    expect(result.totalTokens).toBeLessThanOrEqual(350);
    expect(result.filesIncluded).toBe(1);
    expect(result.filesTruncated).toBe(1);
    expect(result.truncated).toBe(true);
    expect(result.context).not.toContain("�");
    if (format === "json") {
      const parsed = JSON.parse(result.context);
      expect(parsed.files[0].truncated).toBe(true);
      expect(parsed.files[0].content.length).toBeGreaterThan(0);
      expect(source.startsWith(parsed.files[0].content)).toBe(true);
    } else if (format === "xml") {
      expect(result.context).toContain('truncated="true"');
      expect(result.context.endsWith("</context>\n")).toBe(true);
    } else {
      expect(result.context).toContain(
        "[Source truncated to fit the context budget.]",
      );
    }
  });

  test("reads only a bounded text prefix of a huge file instead of skipping all context", async () => {
    const { directory } = await fixture();
    const path = join(directory, "huge.txt");
    const handle = await open(path, "w");
    try {
      await handle.write("Usable source prefix. ".repeat(5000));
      await handle.truncate(64 * 1024 * 1024);
      await handle.write("TAIL_MUST_NOT_BE_READ", 64 * 1024 * 1024 - 100);
    } finally {
      await handle.close();
    }
    const result = await new ContextBuildHandler().execute(
      makeContext({
        files: [path],
        format: "json",
        maxTokens: 300,
      }),
    );
    expect(result.filesIncluded).toBe(1);
    expect(result.filesTruncated).toBe(1);
    expect(result.context).toContain("Usable source prefix");
    expect(result.context).not.toContain("TAIL_MUST_NOT_BE_READ");
    expect(result.totalTokens).toBeLessThanOrEqual(300);
  });

  test("reports omitted files and rejects traversal, symlink escape, directories and binary inputs", async () => {
    const { directory, source } = await fixture();
    const root = join(directory, "project");
    await mkdir(root);
    await writeFile(join(root, "good.ts"), source);
    await writeFile(join(directory, "outside.ts"), "outside secret");
    await symlink(join(directory, "outside.ts"), join(root, "escape.ts"));
    await writeFile(join(root, "binary.dat"), Buffer.from([0, 1, 2, 255]));
    const result = await new ContextBuildHandler().execute(
      makeContext({
        workingDirectory: root,
        files: [
          "good.ts",
          "missing.ts",
          "../outside.ts",
          "escape.ts",
          ".",
          "binary.dat",
        ],
        format: "json",
        maxTokens: 2000,
      }),
    );
    expect(result.filesIncluded).toBe(1);
    expect(result.filesSkipped).toBe(5);
    expect(result.skippedFiles.map((file) => file.reason)).toEqual([
      "unreadable",
      "outside_working_directory",
      "outside_working_directory",
      "not_regular_file",
      "invalid_text",
    ]);
    expect(JSON.parse(result.context).files[0].content).toBe(source);
    expect(result.context).not.toContain("outside secret");
    expect(result.truncated).toBe(true);
  });

  test("missing or unrepresentable sources fail with actionable errors instead of empty success", async () => {
    const { path, directory } = await fixture();
    const handler = new ContextBuildHandler();
    await expect(
      handler.execute(makeContext({ files: [join(directory, "missing")] })),
    ).rejects.toThrow("File is missing or inaccessible");
    // At a small budget, a long path and XML metadata can consume the entire
    // representation before any source fits; returning empty XML is not success.
    await expect(
      handler.execute(
        makeContext({
          files: [path],
          maxTokens: 100,
          format: "xml",
          includeMetadata: true,
        }),
      ),
    ).rejects.toBeInstanceOf(JobValidationError);
  });

  test("validates finite budgets and typed file input before reading", async () => {
    const handler = new ContextBuildHandler();
    for (const input of [
      null,
      {},
      { files: "abc" },
      { files: [] },
      { files: ["\0"] },
      { files: [42] },
      { files: [" "] },
      { files: ["file"], maxTokens: Number.NaN },
      { files: ["file"], maxTokens: Infinity },
      { files: ["file"], maxTokens: 100.5 },
      { files: ["file"], maxTokens: 1_000_001 },
      { files: ["file"], includeMetadata: "true" },
      { files: ["file"], workingDirectory: 4 },
      { files: ["file"], format: "html" },
    ]) {
      expect((await handler.validate(input)).valid).toBe(false);
    }
  });

  test("propagates cancellation while a file is being processed", async () => {
    const { path } = await fixture();
    await writeFile(path, "chunk ".repeat(200_000));
    const cancelled = new Error("Context job was cancelled");
    let checks = 0;
    const context = makeContext({ files: [path] }, () => {
      if (++checks >= 5) throw cancelled;
    });
    await expect(new ContextBuildHandler().execute(context)).rejects.toBe(
      cancelled,
    );
  });
});

test("real job execution persists usable context and permanent failures without publishing empty success", async () => {
  const { path, directory } = await fixture();
  const worker = new JobService();
  worker.registerHandler("context_build", new ContextBuildHandler());
  const wait = async (id: string) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const job = await worker.getJob(id);
      if (job && ["completed", "failed", "cancelled"].includes(job.status))
        return job;
      await Bun.sleep(10);
    }
    throw new Error("Context job did not settle");
  };
  try {
    const cancelled = await worker.createJob({
      type: "context_build",
      input: { files: [path] },
    });
    await worker.cancelJob(cancelled.id);
    worker.start();
    const created = await worker.createJob({
      type: "context_build",
      input: {
        files: [path],
        maxTokens: 2000,
        format: "json",
        includeMetadata: true,
      },
    });
    const completed = await wait(created.id);
    expect(completed.status).toBe("completed");
    const output = (await worker.getJobOutput(created.id))!;
    expect(output["filesIncluded"]).toBe(1);
    expect(output["totalTokens"]).toBe(countTokens(String(output["context"])));
    expect(JSON.parse(String(output["context"])).files).toHaveLength(1);
    for (const input of [
      { files: [join(directory, "absent.ts")] },
      { files: "wrong type" },
    ]) {
      const rejected = await wait(
        (await worker.createJob({ type: "context_build", input })).id,
      );
      expect(rejected.status).toBe("failed");
      expect(rejected.error?.code).toBe("VALIDATION_ERROR");
      expect(rejected.error?.retryable).toBe(false);
      expect(rejected.retry.attempts).toBe(0);
      expect(rejected.output).toBeUndefined();
    }
    expect((await worker.getJob(cancelled.id))?.status).toBe("cancelled");
    expect(await worker.getJobOutput(cancelled.id)).toBeNull();
  } finally {
    await worker.stop();
  }
}, 30000);
