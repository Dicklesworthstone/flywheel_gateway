/**
 * Context Build Job Handler
 *
 * Builds a context pack from specified files for AI agent consumption.
 * Includes token counting and budgeting.
 */

import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import {
  basename,
  extname,
  isAbsolute,
  relative,
  resolve,
  sep,
} from "node:path";
import { z } from "zod";
import { JobValidationError } from "../../services/job.service";
import { countTokens } from "../../services/tokenizer.service";
import type {
  JobContext,
  JobHandler,
  ValidationResult,
} from "../../types/job.types";

export interface ContextBuildInput {
  files: string[];
  /** Resolve relative paths here and reject files/symlinks outside this root. */
  workingDirectory?: string;
  maxTokens?: number;
  includeMetadata?: boolean;
  format?: "markdown" | "xml" | "json";
}

export interface ContextBuildOutput {
  context: string;
  totalTokens: number;
  filesIncluded: number;
  filesSkipped: number;
  filesTruncated: number;
  skippedFiles: ContextFileIssue[];
  /** Counts use the same estimator as the live context-pack builder. */
  tokenCountMethod: "gateway_estimate";
  truncated: boolean;
  builtAt: string;
}

interface FileContent {
  path: string;
  name: string;
  extension: string;
  content: string;
  tokens: number;
  truncated: boolean;
}

export interface ContextFileIssue {
  path: string;
  reason:
    | "unreadable"
    | "not_regular_file"
    | "outside_working_directory"
    | "invalid_text"
    | "changed_during_read"
    | "token_budget";
  message: string;
}

const DEFAULT_MAX_TOKENS = 100_000;
const MAX_TOKENS = 1_000_000;
const READ_CHUNK_BYTES = 64 * 1024;
const pathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Reject NUL and control characters in input paths.
    (path) => path.trim().length > 0 && !/[\u0000-\u001f\u007f]/.test(path),
    "File paths must be nonempty and contain no control characters",
  );
const inputSchema = z
  .object({
    files: z.array(pathSchema).min(1).max(1000),
    workingDirectory: pathSchema.optional(),
    maxTokens: z.number().int().min(100).max(MAX_TOKENS).optional(),
    includeMetadata: z.boolean().optional(),
    format: z.enum(["markdown", "xml", "json"]).optional(),
  })
  .strict();

class ContextFileError extends Error {
  constructor(
    readonly reason: ContextFileIssue["reason"],
    message: string,
  ) {
    super(message);
  }
}

export class ContextBuildHandler
  implements JobHandler<ContextBuildInput, ContextBuildOutput>
{
  readonly recovery = "retry" as const;

  async validate(input: unknown): Promise<ValidationResult> {
    const parsed = inputSchema.safeParse(input);
    return parsed.success
      ? { valid: true, errors: [] }
      : {
          valid: false,
          errors: parsed.error.issues.map(
            (issue) => `${issue.path.join(".") || "input"}: ${issue.message}`,
          ),
        };
  }

  async execute(
    context: JobContext<ContextBuildInput>,
  ): Promise<ContextBuildOutput> {
    const parsed = inputSchema.safeParse(context.input);
    if (!parsed.success) {
      throw new JobValidationError(
        parsed.error.issues.map(
          (issue) => `${issue.path.join(".") || "input"}: ${issue.message}`,
        ),
      );
    }
    const input = parsed.data;
    const maxTokens = input.maxTokens ?? DEFAULT_MAX_TOKENS;
    const format = input.format ?? "markdown";
    const includeMetadata = input.includeMetadata ?? false;
    const builtAt = new Date().toISOString();
    let root: string | undefined;
    if (input.workingDirectory !== undefined) {
      try {
        root = await realpath(input.workingDirectory);
        if (!(await stat(root)).isDirectory())
          throw new Error("Not a directory");
      } catch {
        throw new JobValidationError([
          "workingDirectory must be an accessible directory",
        ]);
      }
    }
    context.throwIfCancelled();

    context.log("info", "Starting context build", {
      fileCount: input.files.length,
      maxTokens,
      format,
    });

    await context.setStage("reading files");

    const fileContents: FileContent[] = [];
    const skippedFiles: ContextFileIssue[] = [];
    const render = (files: FileContent[]) =>
      this.buildContext(files, format, includeMetadata, builtAt);
    let contextStr = render(fileContents);
    const skip = (
      path: string,
      reason: ContextFileIssue["reason"],
      message: string,
    ) => {
      skippedFiles.push({ path, reason, message });
      context.log("warn", "Context file omitted", { path, reason });
    };

    for (let i = 0; i < input.files.length; i++) {
      context.throwIfCancelled();

      const filePath = input.files[i]!;
      await context.updateProgress(
        i,
        input.files.length,
        `Reading ${basename(filePath)}`,
      );

      const candidate: FileContent = {
        path: filePath,
        name: basename(filePath),
        extension: extname(filePath).slice(1),
        content: "",
        tokens: 0,
        truncated: false,
      };
      if (countTokens(render([...fileContents, candidate])) > maxTokens) {
        skip(
          filePath,
          "token_budget",
          "The file's formatting does not fit the remaining token budget",
        );
        continue;
      }

      let source: { content: string; truncated: boolean };
      try {
        // UTF-8 can require up to four bytes per character. This bounds the
        // source read even for a huge file, before any allocation for its body.
        const readLimit = Math.max(
          16,
          (maxTokens - countTokens(contextStr)) * 16,
        );
        source = await this.readFilePrefix(filePath, root, readLimit, context);
      } catch (error) {
        // A cancellation from a chunk boundary must never become a skipped file.
        context.throwIfCancelled();
        if (!(error instanceof ContextFileError)) throw error;
        skip(filePath, error.reason, error.message);
        continue;
      }
      candidate.content = source.content;
      candidate.tokens = countTokens(source.content);
      candidate.truncated = source.truncated;
      let rendered = render([...fileContents, candidate]);
      if (countTokens(rendered) > maxTokens) {
        candidate.truncated = true;
        let low = 0;
        let high = source.content.length;
        let fitted: FileContent | undefined;
        // Fit the final representation, including JSON escaping, CDATA splits,
        // Markdown fences, metadata and the explicit truncation marker.
        while (low <= high) {
          context.throwIfCancelled();
          const middle = Math.floor((low + high) / 2);
          const content = this.prefix(source.content, middle);
          const partial = {
            ...candidate,
            content,
            tokens: countTokens(content),
          };
          const encoded = render([...fileContents, partial]);
          if (countTokens(encoded) <= maxTokens) {
            fitted = partial;
            rendered = encoded;
            low = middle + 1;
          } else {
            high = middle - 1;
          }
        }
        if (
          !fitted ||
          (source.content.length > 0 && fitted.content.length === 0)
        ) {
          skip(
            filePath,
            "token_budget",
            "No source content fits after formatting; increase maxTokens or shorten file paths",
          );
          continue;
        }
        Object.assign(candidate, fitted);
      }
      fileContents.push(candidate);
      contextStr = rendered;
    }

    await context.setStage("building context");
    await context.updateProgress(
      input.files.length,
      input.files.length + 1,
      "Building context pack",
    );

    if (fileContents.length === 0) {
      const reasons = skippedFiles
        .slice(0, 5)
        .map((file) => `${file.path}: ${file.message}`);
      throw new JobValidationError([
        "No readable source content fits the context pack. Check paths, access, workingDirectory and maxTokens.",
        ...reasons,
      ]);
    }
    const totalTokens = countTokens(contextStr);
    if (totalTokens > maxTokens)
      throw new Error("Rendered context exceeded its token budget");
    context.throwIfCancelled();
    const filesTruncated = fileContents.filter((file) => file.truncated).length;

    await context.updateProgress(
      input.files.length + 1,
      input.files.length + 1,
      "Context build complete",
    );

    context.log("info", "Context build complete", {
      filesIncluded: fileContents.length,
      filesSkipped: skippedFiles.length,
      filesTruncated,
      totalTokens,
    });

    return {
      context: contextStr,
      totalTokens,
      filesIncluded: fileContents.length,
      filesSkipped: skippedFiles.length,
      filesTruncated,
      skippedFiles,
      tokenCountMethod: "gateway_estimate",
      truncated: skippedFiles.length > 0 || filesTruncated > 0,
      builtAt,
    };
  }

  private prefix(content: string, length: number): string {
    // Do not split a UTF-16 surrogate pair while fitting a Unicode source.
    if (
      length > 0 &&
      length < content.length &&
      /[\uD800-\uDBFF]/.test(content[length - 1]!)
    )
      length--;
    return content.slice(0, length);
  }

  private async readFilePrefix(
    path: string,
    root: string | undefined,
    limit: number,
    context: JobContext<ContextBuildInput>,
  ): Promise<{ content: string; truncated: boolean }> {
    let canonical: string;
    try {
      canonical = await realpath(resolve(root ?? process.cwd(), path));
    } catch {
      throw new ContextFileError(
        "unreadable",
        "File is missing or inaccessible",
      );
    }
    if (root) {
      const within = relative(root, canonical);
      if (
        within === ".." ||
        within.startsWith(`..${sep}`) ||
        isAbsolute(within)
      ) {
        throw new ContextFileError(
          "outside_working_directory",
          "File resolves outside workingDirectory",
        );
      }
    }
    context.throwIfCancelled();
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      // Nonblocking open prevents a FIFO/device path from occupying a worker
      // forever before we can inspect the descriptor and reject non-files.
      handle = await open(
        canonical,
        constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
      );
    } catch {
      throw new ContextFileError(
        "unreadable",
        "File could not be opened for reading",
      );
    }
    try {
      const before = await handle.stat();
      if (!before.isFile())
        throw new ContextFileError(
          "not_regular_file",
          "Only regular files can be included",
        );
      const decoder = new TextDecoder("utf-8", { fatal: true });
      const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, limit));
      let position = 0;
      let content = "";
      while (position < limit) {
        context.throwIfCancelled();
        const { bytesRead } = await handle.read(
          buffer,
          0,
          Math.min(buffer.length, limit - position),
          position,
        );
        context.throwIfCancelled();
        if (bytesRead === 0) break;
        position += bytesRead;
        try {
          content += decoder.decode(buffer.subarray(0, bytesRead), {
            stream: true,
          });
        } catch {
          throw new ContextFileError(
            "invalid_text",
            "File is not valid UTF-8 text",
          );
        }
      }
      context.throwIfCancelled();
      const truncated =
        position === limit &&
        (await handle.read(buffer, 0, 1, position)).bytesRead > 0;
      if (!truncated) {
        try {
          content += decoder.decode();
        } catch {
          throw new ContextFileError(
            "invalid_text",
            "File is not valid UTF-8 text",
          );
        }
      }
      // biome-ignore lint/suspicious/noControlCharactersInRegex: Binary controls are invalid source text; preserve tabs and newlines.
      if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(content)) {
        throw new ContextFileError(
          "invalid_text",
          "File contains binary control characters",
        );
      }
      const after = await handle.stat();
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
        throw new ContextFileError(
          "changed_during_read",
          "File changed during the read; retry with a stable source",
        );
      }
      context.throwIfCancelled();
      return { content, truncated };
    } catch (error) {
      context.throwIfCancelled();
      if (error instanceof ContextFileError) throw error;
      if (error instanceof Error && "code" in error) {
        throw new ContextFileError(
          "unreadable",
          "File could not be read completely",
        );
      }
      throw error;
    } finally {
      await handle.close();
    }
  }

  private buildContext(
    files: FileContent[],
    format: "markdown" | "xml" | "json",
    includeMetadata: boolean,
    builtAt: string,
  ): string {
    switch (format) {
      case "markdown":
        return this.buildMarkdownContext(files, includeMetadata, builtAt);
      case "xml":
        return this.buildXmlContext(files, includeMetadata, builtAt);
      case "json":
        return this.buildJsonContext(files, includeMetadata, builtAt);
      default:
        return this.buildMarkdownContext(files, includeMetadata, builtAt);
    }
  }

  private buildMarkdownContext(
    files: FileContent[],
    includeMetadata: boolean,
    builtAt: string,
  ): string {
    const parts: string[] = [];

    if (includeMetadata) {
      parts.push("# Context Pack\n");
      parts.push(`Generated: ${builtAt}\n`);
      parts.push(`Files: ${files.length}\n`);
      parts.push(
        `Estimated content tokens: ${files.reduce((sum, f) => sum + f.tokens, 0)}\n\n`,
      );
      parts.push("---\n\n");
    }

    for (const file of files) {
      parts.push(`## ${file.path}\n\n`);
      let longestFence = 2;
      for (const match of file.content.matchAll(/`+/g)) {
        longestFence = Math.max(longestFence, match[0].length);
      }
      const fence = "`".repeat(longestFence + 1);
      const language = file.extension.replace(/[^a-zA-Z0-9_+-]/g, "");
      parts.push(`${fence}${language}\n`);
      parts.push(file.content);
      if (!file.content.endsWith("\n")) {
        parts.push("\n");
      }
      parts.push(`${fence}\n\n`);
      if (file.truncated)
        parts.push("[Source truncated to fit the context budget.]\n\n");
    }

    return parts.join("");
  }

  private buildXmlContext(
    files: FileContent[],
    includeMetadata: boolean,
    builtAt: string,
  ): string {
    const parts: string[] = [];

    parts.push('<?xml version="1.0" encoding="UTF-8"?>\n');
    parts.push("<context>\n");

    if (includeMetadata) {
      parts.push("  <metadata>\n");
      parts.push(`    <generated>${builtAt}</generated>\n`);
      parts.push(`    <file_count>${files.length}</file_count>\n`);
      parts.push(
        `    <estimated_content_tokens>${files.reduce((sum, f) => sum + f.tokens, 0)}</estimated_content_tokens>\n`,
      );
      parts.push("  </metadata>\n");
    }

    parts.push("  <files>\n");
    for (const file of files) {
      parts.push(
        `    <file path="${this.escapeXml(file.path)}" language="${this.escapeXml(file.extension)}" truncated="${file.truncated}">\n`,
      );
      parts.push(`      <![CDATA[${this.escapeCdata(file.content)}]]>\n`);
      parts.push("    </file>\n");
    }
    parts.push("  </files>\n");
    parts.push("</context>\n");

    return parts.join("");
  }

  private buildJsonContext(
    files: FileContent[],
    includeMetadata: boolean,
    builtAt: string,
  ): string {
    const result: Record<string, unknown> = {};

    if (includeMetadata) {
      result["metadata"] = {
        generated: builtAt,
        fileCount: files.length,
        estimatedContentTokens: files.reduce((sum, f) => sum + f.tokens, 0),
      };
    }

    result["files"] = files.map((file) => ({
      path: file.path,
      name: file.name,
      language: file.extension,
      tokens: file.tokens,
      truncated: file.truncated,
      content: file.content,
    }));

    return JSON.stringify(result, null, 2);
  }

  private escapeXml(str: string): string {
    return str
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;");
  }

  private escapeCdata(content: string): string {
    return content.replace(/]]>/g, "]]]]><![CDATA[>");
  }
}
