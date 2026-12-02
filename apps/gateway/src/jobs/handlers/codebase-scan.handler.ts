/**
 * Codebase Scan Job Handler
 *
 * Scans a codebase directory for files matching specified patterns.
 * Supports checkpointing for resume on large codebases.
 */

import { readdir, stat } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import { Glob } from "bun";
import type {
  JobContext,
  JobHandler,
  ValidationResult,
} from "../../types/job.types";

export interface CodebaseScanInput {
  path: string;
  patterns?: string[];
  excludePatterns?: string[];
  maxFiles?: number;
  includeStats?: boolean;
}

export interface CodebaseScanOutput {
  files: ScanResult[];
  totalFiles: number;
  totalSize: number;
  scannedAt: string;
}

export interface ScanResult {
  path: string;
  relativePath: string;
  size?: number;
  modifiedAt?: string;
}

interface ScanCheckpoint {
  scannedDirs: string[];
  files: ScanResult[];
  totalSize: number;
}

interface ScanPattern {
  glob: Glob;
  basenameOnly: boolean;
}

export class CodebaseScanHandler
  implements JobHandler<CodebaseScanInput, CodebaseScanOutput>
{
  readonly recovery = "retry" as const;

  async validate(input: CodebaseScanInput): Promise<ValidationResult> {
    const errors: string[] = [];

    if (
      typeof input?.path !== "string" ||
      input.path.trim().length === 0 ||
      input.path.includes("\0")
    ) {
      errors.push("path must be a non-empty directory path");
    } else {
      try {
        if (!(await stat(input.path)).isDirectory()) {
          errors.push("path must refer to a directory");
        }
      } catch {
        errors.push("path must refer to an accessible directory");
      }
    }

    if (
      input?.maxFiles !== undefined &&
      (!Number.isSafeInteger(input.maxFiles) || input.maxFiles < 1)
    ) {
      errors.push("maxFiles must be a positive safe integer");
    }

    for (const key of ["patterns", "excludePatterns"] as const) {
      const patterns = input?.[key];
      if (
        patterns !== undefined &&
        (!Array.isArray(patterns) ||
          patterns.some(
            (pattern) =>
              typeof pattern !== "string" ||
              pattern.length === 0 ||
              pattern.includes("\0"),
          ))
      ) {
        errors.push(`${key} must be an array of non-empty glob patterns`);
      }
    }

    if (
      input?.includeStats !== undefined &&
      typeof input.includeStats !== "boolean"
    ) {
      errors.push("includeStats must be a boolean");
    }

    return {
      valid: errors.length === 0,
      errors,
    };
  }

  async execute(
    context: JobContext<CodebaseScanInput>,
  ): Promise<CodebaseScanOutput> {
    const { input } = context;
    const maxFiles = input.maxFiles ?? 10000;
    const patterns = this.compilePatterns(
      input.patterns?.length ? input.patterns : ["*"],
    );
    const excludePatterns = this.compilePatterns(input.excludePatterns ?? []);

    context.log("info", "Starting codebase scan", { path: input.path });
    await context.setStage("initializing");

    // Check for existing checkpoint
    const checkpoint = (await context.getCheckpoint()) as ScanCheckpoint | null;
    const scannedDirs = new Set(checkpoint?.scannedDirs ?? []);
    const files: ScanResult[] = checkpoint?.files ?? [];
    let totalSize = checkpoint?.totalSize ?? 0;

    await context.setStage("scanning");

    // Get all directories to scan
    const dirsToScan = await this.getDirectories(
      input.path,
      excludePatterns,
      context,
    );

    for (let i = 0; i < dirsToScan.length; i++) {
      // Check for cancellation
      context.throwIfCancelled();
      if (files.length >= maxFiles) break;

      const dir = dirsToScan[i];
      if (!dir) continue;

      // Skip already scanned directories
      if (scannedDirs.has(dir)) {
        continue;
      }

      // Update progress
      await context.updateProgress(
        i,
        dirsToScan.length,
        `Scanning ${relative(input.path, dir) || "root"}`,
      );

      // Scan directory
      const dirFiles = await this.scanDirectory(
        dir,
        input.path,
        patterns,
        excludePatterns,
        input.includeStats ?? false,
        maxFiles - files.length,
        context,
      );

      for (const file of dirFiles) {
        if (files.length >= maxFiles) {
          break;
        }
        files.push(file);
        totalSize += file.size ?? 0;
      }

      scannedDirs.add(dir);

      // Checkpoint every 100 directories
      if (i % 100 === 0) {
        await context.checkpoint({
          scannedDirs: Array.from(scannedDirs),
          files,
          totalSize,
        });
      }

      if (files.length >= maxFiles) {
        context.log("warn", "Max files limit reached", {
          maxFiles,
          found: files.length,
        });
        break;
      }
    }

    await context.updateProgress(
      dirsToScan.length,
      dirsToScan.length,
      "Scan complete",
    );

    context.log("info", "Codebase scan complete", {
      totalFiles: files.length,
      totalSize,
    });

    return {
      files,
      totalFiles: files.length,
      totalSize,
      scannedAt: new Date().toISOString(),
    };
  }

  async onCancel(context: JobContext<CodebaseScanInput>): Promise<void> {
    context.log("info", "Scan cancelled, preserving checkpoint");
  }

  private async getDirectories(
    basePath: string,
    excludePatterns: ScanPattern[],
    context: JobContext<CodebaseScanInput>,
  ): Promise<string[]> {
    const dirs: string[] = [basePath];

    for (let index = 0; index < dirs.length; index++) {
      context.throwIfCancelled();
      const current = dirs[index]!;
      // Propagate inaccessible/missing paths instead of reporting a successful
      // empty or incomplete scan. Symlink directories are never traversed.
      const entries = await readdir(current, { withFileTypes: true });

      for (const entry of entries) {
        context.throwIfCancelled();
        if (entry.isDirectory()) {
          const dirPath = join(current, entry.name);
          const relativePath = relative(basePath, dirPath);

          if (
            this.isIgnoredDirectory(entry.name) ||
            this.matchesAny(relativePath, excludePatterns, true)
          ) {
            continue;
          }

          dirs.push(dirPath);
        }
      }
    }

    return dirs;
  }

  private async scanDirectory(
    dirPath: string,
    basePath: string,
    patterns: ScanPattern[],
    excludePatterns: ScanPattern[],
    includeStats: boolean,
    maxFiles: number,
    context: JobContext<CodebaseScanInput>,
  ): Promise<ScanResult[]> {
    const results: ScanResult[] = [];
    const entries = await readdir(dirPath, { withFileTypes: true });

    for (const entry of entries) {
      context.throwIfCancelled();
      if (results.length >= maxFiles) break;
      if (entry.isFile()) {
        const filePath = join(dirPath, entry.name);
        const relativePath = relative(basePath, filePath);

        if (
          !this.matchesAny(relativePath, patterns) ||
          this.matchesAny(relativePath, excludePatterns)
        ) {
          continue;
        }

        const result: ScanResult = {
          path: filePath,
          relativePath,
        };

        if (includeStats) {
          const stats = await stat(filePath);
          result.size = stats.size;
          result.modifiedAt = stats.mtime.toISOString();
        }

        results.push(result);
      }
    }

    return results;
  }

  private compilePatterns(patterns: string[]): ScanPattern[] {
    return patterns.map((pattern) => ({
      glob: new Glob(pattern.replace(/^\.\//, "")),
      basenameOnly: !pattern.replace(/^\.\//, "").includes("/"),
    }));
  }

  private matchesAny(
    path: string,
    patterns: ScanPattern[],
    directory = false,
  ): boolean {
    const normalizedPath = path.split(sep).join("/");
    return patterns.some(({ glob, basenameOnly }) => {
      const candidate = basenameOnly ? basename(path) : normalizedPath;
      // A directory subtree glob such as "src/generated/**" must also prune
      // the directory itself, before discovering its children.
      return (
        glob.match(candidate) || (directory && glob.match(`${candidate}/`))
      );
    });
  }

  private isIgnoredDirectory(name: string): boolean {
    const ignored = [
      "node_modules",
      ".git",
      ".svn",
      ".hg",
      "__pycache__",
      ".cache",
      "dist",
      "build",
      "coverage",
      ".next",
      ".nuxt",
      "vendor",
    ];
    return ignored.includes(name) || name.startsWith(".");
  }
}
