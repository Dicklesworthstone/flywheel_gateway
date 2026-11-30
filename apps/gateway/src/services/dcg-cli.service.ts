/**
 * DCG CLI Service - Deep integration with DCG CLI commands.
 *
 * Provides:
 * - Command explanation (dcg explain)
 * - Pre-execution testing (dcg test)
 * - Script scanning (dcg scan)
 * - Pack management (dcg list-packs, dcg pack-info)
 */

import { mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { z } from "zod";
import { getCorrelationId, getLogger } from "../middleware/correlation";
import { createToolLogger } from "../utils/cli-logging";
import { logger } from "./logger";

// Create a scoped logger for dcg operations
const dcgLogger = createToolLogger("dcg");

// ============================================================================
// Types
// ============================================================================

export type DCGContextClassification = "executed" | "data" | "ambiguous";

export interface DCGMatchedRule {
  pack: string;
  ruleId: string;
  pattern: string;
  severity: string;
  reason: string;
}

export interface DCGExplainResult {
  command: string;
  wouldBlock: boolean;
  matchedRules: DCGMatchedRule[];
  contextClassification: DCGContextClassification;
  safeAlternatives?: string[];
  documentation?: string;
}

export interface DCGTestResult {
  command: string;
  blocked: boolean;
  decision: "allow" | "deny" | "ask" | "warn" | "log" | "indeterminate";
  reason?: string;
  matchedRule?: {
    pack: string;
    ruleId: string;
    reason: string;
    severity: "critical" | "high" | "medium" | "low";
  };
  allowlisted: boolean;
  allowlistReason?: string;
}

export interface DCGScanFinding {
  line: number;
  column: number;
  command: string;
  ruleId: string;
  severity: string;
  reason: string;
  suggestion?: string;
}

export interface DCGScanResult {
  file: string;
  lineCount: number;
  findings: DCGScanFinding[];
  summary: {
    critical: number;
    high: number;
    medium: number;
    low: number;
    total: number;
  };
}

export interface DCGPackRule {
  id: string;
  pattern: string;
  severity: string;
  description: string;
}

export interface DCGPackInfo {
  id: string;
  name: string;
  description: string;
  ruleCount: number;
  enabled: boolean;
  rules: DCGPackRule[];
}

// ============================================================================
// Error Classes
// ============================================================================

export class DCGNotAvailableError extends Error {
  constructor() {
    super("DCG CLI is not available");
    this.name = "DCGNotAvailableError";
  }
}

export class DCGCommandError extends Error {
  public exitCode: number;
  public stderr: string;

  constructor(command: string, exitCode: number, stderr: string) {
    super(
      `DCG command '${command}' failed with exit code ${exitCode}: ${stderr}`,
    );
    this.name = "DCGCommandError";
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

export class DCGPackNotFoundError extends Error {
  public packId: string;

  constructor(packId: string) {
    super(`Pack not found: ${packId}`);
    this.name = "DCGPackNotFoundError";
    this.packId = packId;
  }
}

// ============================================================================
// Helpers
// ============================================================================

/**
 * Safely parse JSON output from DCG CLI.
 */
function parseJSONOutput<T>(output: string, fallback: T): T {
  try {
    return JSON.parse(output) as T;
  } catch {
    logger.warn(
      { output: output.slice(0, 200) },
      "Failed to parse DCG JSON output",
    );
    return fallback;
  }
}

const MAX_DCG_OUTPUT_BYTES = 4 * 1024 * 1024;
const DEFAULT_DCG_TIMEOUT_MS = 10000;

export interface DCGCommandOptions {
  /** Maximum time to wait for both the process and its output pipes. */
  timeoutMs?: number;
}

/**
 * Drain both pipes concurrently and bound retained output. Cancelling readers
 * also releases callers when a descendant keeps a pipe open after dcg exits.
 */
async function readDcgOutput(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let output = "";
  let bytes = 0;
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) return output + decoder.decode();
      bytes += value.byteLength;
      if (bytes > MAX_DCG_OUTPUT_BYTES) {
        throw new Error("DCG output exceeded the size limit");
      }
      output += decoder.decode(value, { stream: true });
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

async function runDcg(
  args: string[],
  options: DCGCommandOptions = {},
): Promise<{ stdout: string; exitCode: number }> {
  const command = args[0] ?? "unknown";
  const timeoutMs = options.timeoutMs ?? DEFAULT_DCG_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new DCGCommandError(command, -1, "Invalid execution timeout");
  }
  const proc = (() => {
    try {
      return Bun.spawn(["dcg", ...args], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
    } catch {
      throw new DCGNotAvailableError();
    }
  })();

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const [stdout, stderr, exitCode] = await Promise.race([
      Promise.all([
        readDcgOutput(proc.stdout, controller.signal),
        readDcgOutput(proc.stderr, controller.signal),
        proc.exited,
      ]),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new DCGCommandError(command, -1, "DCG timed out")),
          timeoutMs,
        );
      }),
    ]);
    if (proc.signalCode || (exitCode !== 0 && exitCode !== 1)) {
      throw new DCGCommandError(
        command,
        exitCode,
        stderr || "DCG did not return a valid evaluation exit status",
      );
    }
    return { stdout, exitCode };
  } catch (error) {
    try {
      proc.kill("SIGKILL");
    } catch {
      // The direct child may already have exited.
    }
    if (error instanceof DCGCommandError) throw error;
    throw new DCGCommandError(
      command,
      -1,
      error instanceof Error ? error.message : "Failed to read DCG output",
    );
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    controller.abort();
  }
}

const decisionSchema = z.enum([
  "allow",
  "deny",
  "ask",
  "warn",
  "log",
  "indeterminate",
]);
const severitySchema = z.enum(["critical", "high", "medium", "low"]);
const countSchema = z.number().int().nonnegative().safe();
const allowedDecisions = new Set(["allow", "warn", "log"]);

// The CLI's test and explain surfaces have separate, versioned schemas.
// See destructive_command_guard/src/cli.rs TestOutput and src/trace.rs.
const testOutputSchema = z.object({
  schema_version: z.literal(1),
  command: z.string(),
  decision: decisionSchema,
  pack_id: z.string().optional(),
  rule_id: z.string().optional(),
  severity: severitySchema.optional(),
  reason: z.string().optional(),
  allowlist: z.object({ reason: z.string(), layer: z.string() }).optional(),
});

const explainOutputSchema = z.object({
  schema_version: z.literal(4),
  command: z.string(),
  decision: z.enum(["allow", "deny", "indeterminate"]),
  outcome: decisionSchema,
  mode: z.enum(["deny", "ask", "warn", "log"]).optional(),
  match: z
    .object({
      pack_id: z.string().optional(),
      rule_id: z.string().optional(),
      pattern_name: z.string().optional(),
      matched_text_preview: z.string().optional(),
      severity: severitySchema.optional(),
      reason: z.string(),
    })
    .optional(),
  suggestions: z
    .array(
      z.object({
        command: z.string().optional(),
        url: z.string().optional(),
      }),
    )
    .optional(),
});

const scanOutputSchema = z.object({
  schema_version: z.literal(1),
  summary: z.object({
    files_scanned: countSchema,
    files_skipped: countSchema,
    paths_skipped: z.array(z.unknown()).optional(),
    commands_extracted: countSchema,
    findings_total: countSchema,
    decisions: z.object({
      allow: countSchema,
      warn: countSchema,
      deny: countSchema,
    }),
    severities: z.object({
      info: countSchema,
      warning: countSchema,
      error: countSchema,
    }),
    max_findings_reached: z.boolean(),
  }),
  findings: z.array(
    z.object({
      file: z.string(),
      line: z.number().int().positive().safe(),
      col: z.number().int().positive().safe().optional(),
      extractor_id: z.string(),
      extracted_command: z.string(),
      decision: z.enum(["allow", "warn", "deny"]),
      severity: z.enum(["info", "warning", "error"]),
      rule_id: z.string().optional(),
      reason: z.string().optional(),
      suggestion: z.string().optional(),
    }),
  ),
});

function parseDcgOutput<T>(
  command: string,
  output: string,
  schema: z.ZodType<T>,
): T {
  try {
    const result = schema.safeParse(JSON.parse(output));
    if (result.success) return result.data;
  } catch {
    // Malformed JSON is an evaluation failure, never an allow decision.
  }
  throw new DCGCommandError(command, -1, "Invalid or unsupported DCG output");
}

function verifyDecisionExit(
  command: string,
  blocked: boolean,
  exitCode: number,
): void {
  if (exitCode !== (blocked ? 1 : 0)) {
    throw new DCGCommandError(
      command,
      exitCode,
      "DCG decision disagrees with its exit status",
    );
  }
}

// ============================================================================
// CLI Commands
// ============================================================================

/**
 * Explain the effective policy outcome, not just the pattern-match decision.
 */
export async function explainCommand(
  command: string,
  options: DCGCommandOptions = {},
): Promise<DCGExplainResult> {
  const startTime = performance.now();
  const { stdout, exitCode } = await runDcg(
    ["explain", "--format", "json", "--", command],
    options,
  );
  const output = parseDcgOutput("explain", stdout, explainOutputSchema);
  if (
    output.command !== command ||
    (output.decision !== "deny" && output.outcome !== output.decision) ||
    (output.decision === "deny" &&
      (output.outcome === "allow" ||
        output.outcome !== (output.mode ?? "deny")))
  ) {
    throw new DCGCommandError("explain", exitCode, "Inconsistent DCG explanation");
  }
  const wouldBlock = !allowedDecisions.has(output.outcome);
  // Unlike test, explain exits zero after emitting either an allow or deny trace.
  if (exitCode !== 0) {
    throw new DCGCommandError("explain", exitCode, "DCG explanation failed");
  }
  const match = output.match;
  const matchedRules: DCGMatchedRule[] = match
    ? [{
        pack: match.pack_id ?? "unknown",
        ruleId: match.rule_id ?? "unknown",
        pattern: match.pattern_name ?? match.matched_text_preview ?? "",
        severity: match.severity ?? "high",
        reason: match.reason,
      }]
    : [];
  const safeAlternatives = (output.suggestions ?? []).flatMap((suggestion) =>
    suggestion.command ? [suggestion.command] : [],
  );
  const documentation = output.suggestions?.find((suggestion) => suggestion.url)?.url;
  const result: DCGExplainResult = {
    command,
    wouldBlock,
    matchedRules,
    contextClassification: "ambiguous",
    ...(safeAlternatives.length > 0 && { safeAlternatives }),
    ...(documentation !== undefined && { documentation }),
  };
  dcgLogger.result(
    "dcg explain",
    Math.round(performance.now() - startTime),
    "dcg explain completed",
    { wouldBlock, matchedRuleCount: matchedRules.length },
  );
  return result;
}

/**
 * Evaluate using DCG's resolved policy decision. Unavailable, malformed,
 * contradictory, and unknown-version results cannot authorize execution.
 */
export async function testCommand(
  command: string,
  options: DCGCommandOptions = {},
): Promise<DCGTestResult> {
  const startTime = performance.now();
  const { stdout, exitCode } = await runDcg(
    ["test", "--format", "json", "--", command],
    options,
  );
  const output = parseDcgOutput("test", stdout, testOutputSchema);
  if (output.command !== command) {
    throw new DCGCommandError("test", exitCode, "DCG evaluated a different command");
  }
  const blocked = !allowedDecisions.has(output.decision);
  verifyDecisionExit("test", blocked, exitCode);
  const result: DCGTestResult = {
    command,
    blocked,
    decision: output.decision,
    allowlisted: !blocked && output.allowlist !== undefined,
    ...(output.reason !== undefined && { reason: output.reason }),
    ...(output.rule_id !== undefined && {
      matchedRule: {
        pack: output.pack_id ?? "unknown",
        ruleId: output.rule_id,
        severity: output.severity ?? "high",
        reason: output.reason ?? "Command withheld by DCG",
      },
    }),
    ...(!blocked && output.allowlist !== undefined && {
      allowlistReason: output.allowlist.reason,
    }),
  };
  dcgLogger.result(
    "dcg test",
    Math.round(performance.now() - startTime),
    "dcg test completed",
    { blocked, decision: output.decision, matchedRule: result.matchedRule?.ruleId },
  );
  return result;
}

/**
 * Scan exactly one file and refuse skipped, incomplete, or inconsistent scans.
 */
export async function scanFile(
  filePath: string,
  options: DCGCommandOptions = {},
): Promise<DCGScanResult> {
  const startTime = performance.now();
  const inputPath = resolve(filePath);
  const { stdout, exitCode } = await runDcg(
    ["scan", "--format", "json", "--fail-on", "error", "--paths", inputPath],
    options,
  );
  const output = parseDcgOutput("scan", stdout, scanOutputSchema);
  const summary = output.summary;
  if (
    summary.files_scanned !== 1 ||
    summary.files_skipped !== 0 ||
    (summary.paths_skipped?.length ?? 0) !== 0 ||
    summary.max_findings_reached ||
    summary.findings_total !== output.findings.length ||
    summary.commands_extracted < summary.findings_total ||
    output.findings.some((finding) => finding.file !== inputPath) ||
    (["info", "warning", "error"] as const).some(
      (severity) =>
        summary.severities[severity] !==
        output.findings.filter((finding) => finding.severity === severity).length,
    ) ||
    (["allow", "deny", "warn"] as const).some(
      (decision) =>
        summary.decisions[decision] !==
        output.findings.filter((finding) => finding.decision === decision).length,
    )
  ) {
    throw new DCGCommandError(
      "scan",
      exitCode,
      "DCG did not complete a consistent file scan",
    );
  }
  verifyDecisionExit("scan", summary.severities.error > 0, exitCode);
  const findings: DCGScanFinding[] = output.findings.map((finding) => ({
    line: finding.line,
    column: finding.col ?? 1,
    command: finding.extracted_command,
    ruleId: finding.rule_id ?? "unknown",
    // Every deny withholds execution, including a low-severity policy rule.
    severity:
      finding.decision === "deny" || finding.severity === "error"
        ? "high"
        : finding.severity === "warning" ? "medium" : "low",
    reason: finding.reason ?? "DCG scan finding",
    ...(finding.suggestion !== undefined && { suggestion: finding.suggestion }),
  }));
  const result: DCGScanResult = {
    file: filePath,
    // The versioned CLI scan report does not include a total line count.
    lineCount: 0,
    findings,
    summary: {
      critical: 0,
      high: findings.filter((finding) => finding.severity === "high").length,
      medium: findings.filter((finding) => finding.severity === "medium").length,
      low: findings.filter((finding) => finding.severity === "low").length,
      total: findings.length,
    },
  };
  dcgLogger.result(
    "dcg scan",
    Math.round(performance.now() - startTime),
    "dcg scan completed",
    { filePath, findingCount: findings.length, summary: result.summary },
  );
  return result;
}

/**
 * Preserve the input filename so DCG selects the right extractor. In particular,
 * a suffixless random temp file can otherwise be silently skipped as no_extractor.
 */
export async function scanContent(
  content: string,
  filename = "script.sh",
): Promise<DCGScanResult> {
  const directory = await mkdtemp(join(tmpdir(), "flywheel-dcg-scan-"));
  const name = basename(filename);
  const tempPath = join(
    directory,
    name && name !== "." && name !== ".." ? name : "script.sh",
  );
  try {
    await writeFile(tempPath, content, { flag: "wx", mode: 0o600 });
    const result = await scanFile(tempPath);
    result.file = filename;
    result.lineCount = content === "" ? 0 : content.split(/\r\n|\r|\n/).length;
    return result;
  } finally {
    await unlink(tempPath).catch(() => {});
    await rmdir(directory).catch(() => {});
  }
}

/**
 * List all available DCG packs.
 */
export async function listPacks(): Promise<DCGPackInfo[]> {
  const log = getLogger();
  const startTime = performance.now();
  const args = ["list-packs", "--json"];

  try {
    const proc = Bun.spawn(["dcg", ...args], {
      stdout: "pipe",
      stderr: "pipe",
    });

    const stdout = await new Response(proc.stdout).text();
    const stderr = await new Response(proc.stderr).text();
    const exitCode = await proc.exited;
    const latencyMs = Math.round(performance.now() - startTime);

    if (exitCode !== 0) {
      throw new DCGCommandError("list-packs", exitCode ?? -1, stderr);
    }

    const packs = parseJSONOutput<DCGPackInfo[]>(stdout, []);

    dcgLogger.result("dcg list-packs", latencyMs, "dcg list-packs completed", {
      packCount: packs.length,
    });

    return packs;
  } catch (error) {
    if (error instanceof DCGCommandError) {
      throw error;
    }
    // DCG not available - return empty list
    log.warn({ error }, "DCG list-packs failed, returning empty list");
    return [];
  }
}

/**
 * Get detailed information about a specific pack.
 */
export async function getPackInfo(packId: string): Promise<DCGPackInfo> {
  const log = getLogger();
  const startTime = performance.now();
  const args = ["pack-info", "--json", packId];

  try {
    const proc = Bun.spawn(["dcg", ...args], {
      stdout: "pipe",
      stderr: "pipe",
    });

    const stdout = await new Response(proc.stdout).text();
    const stderr = await new Response(proc.stderr).text();
    const exitCode = await proc.exited;
    const latencyMs = Math.round(performance.now() - startTime);

    if (exitCode !== 0) {
      // Check if pack not found
      if (stderr.toLowerCase().includes("not found") || exitCode === 1) {
        throw new DCGPackNotFoundError(packId);
      }
      throw new DCGCommandError("pack-info", exitCode ?? -1, stderr);
    }

    const pack = parseJSONOutput<DCGPackInfo | null>(stdout, null);
    if (!pack) {
      throw new DCGPackNotFoundError(packId);
    }

    dcgLogger.result("dcg pack-info", latencyMs, "dcg pack-info completed", {
      packId,
      ruleCount: pack.rules.length,
    });

    return pack;
  } catch (error) {
    if (
      error instanceof DCGPackNotFoundError ||
      error instanceof DCGCommandError
    ) {
      throw error;
    }
    // DCG not available
    log.warn({ error, packId }, "DCG pack-info failed");
    throw new DCGNotAvailableError();
  }
}

// ============================================================================
// Pack Cache
// ============================================================================

let packsCache: DCGPackInfo[] | null = null;
let packsCacheTime = 0;
const PACKS_CACHE_TTL = 60000; // 1 minute

/**
 * Get packs with caching.
 */
export async function getPacksCached(): Promise<DCGPackInfo[]> {
  if (packsCache && Date.now() - packsCacheTime < PACKS_CACHE_TTL) {
    return packsCache;
  }
  packsCache = await listPacks();
  packsCacheTime = Date.now();
  return packsCache;
}

/**
 * Invalidate the packs cache.
 */
export function invalidatePacksCache(): void {
  packsCache = null;
  packsCacheTime = 0;
}

// ============================================================================
// Agent Integration Helpers
// ============================================================================

export interface PreValidationResult {
  allowed: boolean;
  warning?: string;
  matchedRule?: {
    pack: string;
    ruleId: string;
    severity: string;
    reason: string;
  };
}

/**
 * Pre-validate a command before agent execution.
 */
export async function preValidateCommand(
  agentId: string,
  command: string,
): Promise<PreValidationResult> {
  const correlationId = getCorrelationId();
  const log = getLogger();
  try {
    const result = await testCommand(command);
    if (result.blocked) {
      log.warn(
        { correlationId, agentId, ruleId: result.matchedRule?.ruleId },
        "Command pre-validation failed",
      );
      return {
        allowed: false,
        warning: "Command blocked by DCG: " +
          (result.reason ?? result.matchedRule?.reason ?? result.decision),
        ...(result.matchedRule !== undefined && { matchedRule: result.matchedRule }),
      };
    }
    return { allowed: true };
  } catch (error) {
    log.warn(
      { error, correlationId, agentId },
      "DCG could not verify the command; execution withheld",
    );
    return {
      allowed: false,
      warning: "DCG could not complete safety validation; command must not execute",
    };
  }
}

export interface ScriptValidationResult {
  safe: boolean;
  findings: DCGScanFinding[];
  summary: DCGScanResult["summary"];
}

/**
 * Validate an agent-generated script before execution.
 */
export async function validateAgentScript(
  agentId: string,
  scriptContent: string,
  scriptName: string,
): Promise<ScriptValidationResult> {
  const correlationId = getCorrelationId();
  const log = getLogger();

  log.info({ correlationId, agentId, scriptName }, "Validating agent script");

  const scanResult = await scanContent(scriptContent, scriptName);

  const safe =
    scanResult.summary.critical === 0 && scanResult.summary.high === 0;

  if (!safe) {
    log.warn(
      {
        correlationId,
        agentId,
        scriptName,
        summary: scanResult.summary,
        criticalFindings: scanResult.findings.filter(
          (f) => f.severity === "critical",
        ),
      },
      "Agent script contains dangerous commands",
    );
  }

  return {
    safe,
    findings: scanResult.findings,
    summary: scanResult.summary,
  };
}
