/**
 * CM (Cass-Memory) Client
 *
 * Provides typed access to the cm CLI for procedural memory operations.
 * Used for retrieving contextual rules and history for agent tasks.
 * Always uses --json flags to get machine-parseable output.
 */

import {
  CliClientError,
  type CliErrorDetails,
  type CliErrorKind,
} from "@flywheel/shared";
import { z } from "zod";
import {
  CliCommandError,
  createBunCliRunner as createSharedBunCliRunner,
} from "../cli-runner";

// ============================================================================
// Command Runner Interface
// ============================================================================

export interface CMCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface CMCommandRunner {
  run: (
    command: string,
    args: string[],
    options?: { cwd?: string; timeout?: number },
  ) => Promise<CMCommandResult>;
}

export interface CMClientOptions {
  runner: CMCommandRunner;
  cwd?: string;
  /** Default timeout in milliseconds (default: 30000) */
  timeout?: number;
}

// ============================================================================
// Error Types
// ============================================================================

export class CMClientError extends CliClientError {
  constructor(kind: CliErrorKind, message: string, details?: CliErrorDetails) {
    super(kind, message, details);
    this.name = "CMClientError";
  }
}

// ============================================================================
// Zod Schemas
// ============================================================================

// History snippet from CASS search results
const HistorySnippetSchema = z.object({
  source_path: z.string(),
  line_number: z.number(),
  agent: z.string(),
  workspace: z.string().optional(),
  title: z.string().optional(),
  snippet: z.string().optional(),
  score: z.number().optional(),
  created_at: z.union([z.number(), z.string()]).nullable().optional(),
  sessionPath: z.string().optional(),
  timestamp: z.string().optional(),
  origin: z
    .object({
      kind: z.enum(["local", "remote"]),
      host: z.string().optional(),
    })
    .optional(),
});

const kindAliases: Record<string, string> = {
  project_convention: "rule",
  stack_pattern: "rule",
  workflow_rule: "procedure",
  anti_pattern: "anti-pattern",
};
const stateAliases: Record<string, string> = {
  draft: "pending",
  retired: "deprecated",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Keep the Gateway contract stable across CM's flat and enveloped outputs. */
function normalizeBullet(value: unknown): unknown {
  if (!isRecord(value)) return value;
  const kind =
    value["type"] === "anti-pattern" || value["isNegative"] === true
      ? "anti-pattern"
      : value["kind"];
  const state =
    value["deprecated"] === true || value["maturity"] === "deprecated"
      ? "deprecated"
      : value["state"];
  return {
    ...value,
    text: value["text"] ?? value["content"],
    kind: typeof kind === "string" ? (kindAliases[kind] ?? kind) : kind,
    state: typeof state === "string" ? (stateAliases[state] ?? state) : state,
    score: value["score"] ?? value["effectiveScore"],
  };
}

function normalizeCounts(
  counts: Record<string, number>,
  aliases: Record<string, string>,
): Record<string, number> {
  const result: Record<string, number> = {};
  for (const [key, count] of Object.entries(counts)) {
    const name = aliases[key] ?? key;
    result[name] = (result[name] ?? 0) + count;
  }
  return result;
}

// CM calls rule text `content`, and uses draft/retired plus more specific kinds.
const PlaybookBulletSchema = z.preprocess(
  normalizeBullet,
  z.object({
    id: z.string(),
    text: z.string(),
    category: z.string().optional(),
    scope: z.string().optional(),
    workspace: z.string().optional(),
    maturity: z.string().optional(),
    state: z.enum(["active", "deprecated", "pending"]).optional(),
    kind: z.enum(["rule", "anti-pattern", "procedure"]).optional(),
    confidence: z.number().optional(),
    sourceCount: z.number().optional(),
    lastApplied: z.string().optional(),
    helpfulCount: z.number().optional(),
    harmfulCount: z.number().optional(),
    score: z.number().optional(),
  }),
);

// Context response
const CMContextResultSchema = z.object({
  success: z.boolean(),
  task: z.string(),
  relevantBullets: z.array(PlaybookBulletSchema),
  antiPatterns: z.array(PlaybookBulletSchema),
  historySnippets: z.array(HistorySnippetSchema),
  deprecatedWarnings: z.array(z.string()).optional(),
  suggestedCassQueries: z.array(z.string()).optional(),
  semanticMode: z.enum(["semantic", "keyword"]).optional(),
  semanticError: z.string().optional(),
  semanticNotice: z.string().optional(),
  degraded: z
    .object({
      cass: z
        .object({
          available: z.boolean(),
          reason: z.string(),
          message: z.string().optional(),
        })
        .optional(),
    })
    .optional(),
});

// Quickstart response
const CMQuickstartResultSchema = z.object({
  success: z.boolean(),
  summary: z.string(),
  oneCommand: z.string(),
  expectations: z.record(z.string(), z.string()),
  whatItReturns: z.array(z.string()),
  doNotDo: z.array(z.string()),
  protocol: z.record(z.string(), z.string()),
  examples: z.array(z.string()),
  operatorNote: z
    .object({
      automation: z.string().optional(),
      health: z.string().optional(),
    })
    .optional(),
  soloUser: z
    .object({
      description: z.string().optional(),
      manualReflection: z.array(z.string()).optional(),
      onboarding: z.array(z.string()).optional(),
    })
    .optional(),
  inlineFeedbackFormat: z
    .object({
      helpful: z.string().optional(),
      harmful: z.string().optional(),
    })
    .optional(),
});

// Stats response
const CMStatsResultSchema = z.object({
  success: z.boolean(),
  total: z.number(),
  byScope: z.record(z.string(), z.number()),
  byState: z
    .record(z.string(), z.number())
    .transform((counts) => normalizeCounts(counts, stateAliases)),
  byKind: z
    .record(z.string(), z.number())
    .transform((counts) => normalizeCounts(counts, kindAliases)),
  scoreDistribution: z.object({
    excellent: z.number(),
    good: z.number(),
    neutral: z.number(),
    atRisk: z.number(),
  }),
  topPerformers: z.array(PlaybookBulletSchema),
  mostHelpful: z.array(PlaybookBulletSchema),
  atRiskCount: z.number(),
  staleCount: z.number(),
  mergeCandidates: z.array(z.unknown()).optional(),
  semanticMergeCandidates: z.array(z.unknown()).optional(),
});

// Playbook list response
const CMPlaybookListResultSchema = z.object({
  success: z.boolean(),
  bullets: z.array(PlaybookBulletSchema),
});

// Doctor check item
const DoctorCheckSchema = z.object({
  category: z.string(),
  item: z.string(),
  status: z.enum(["pass", "warn", "fail"]),
  message: z.string(),
  details: z.unknown().optional(),
  fix: z.string().optional(),
});

// Doctor response
const CMDoctorResultSchema = z.object({
  success: z.boolean(),
  version: z.string().optional(),
  generatedAt: z.string().optional(),
  overallStatus: z.enum(["healthy", "degraded", "unhealthy"]),
  checks: z.array(DoctorCheckSchema),
});

// Outcome response
const CMOutcomeResultSchema = z.preprocess(
  (value) => {
    if (!isRecord(value)) return value;
    return {
      ...value,
      recorded:
        value["recorded"] ??
        value["applied"] ??
        (value["feedbackRecorded"] === false ? 0 : undefined),
      ...(value["feedbackRecorded"] === false && { effect: false }),
    };
  },
  z.object({
    success: z.boolean(),
    message: z.string().optional(),
    recorded: z.number().int().nonnegative().optional(),
    outcomeId: z.string().optional(),
    missing: z.array(z.string()).optional(),
    effect: z.boolean().optional(),
    reason: z.string().optional(),
  }),
);

// ============================================================================
// Exported Types
// ============================================================================

export type CMHistorySnippet = z.infer<typeof HistorySnippetSchema>;
export type CMPlaybookBullet = z.infer<typeof PlaybookBulletSchema>;
export type CMContextResult = z.infer<typeof CMContextResultSchema>;
export type CMQuickstartResult = z.infer<typeof CMQuickstartResultSchema>;
export type CMStatsResult = z.infer<typeof CMStatsResultSchema>;
export type CMPlaybookListResult = z.infer<typeof CMPlaybookListResultSchema>;
export type CMDoctorCheck = z.infer<typeof DoctorCheckSchema>;
export type CMDoctorResult = z.infer<typeof CMDoctorResultSchema>;
export type CMOutcomeResult = z.infer<typeof CMOutcomeResultSchema>;

// ============================================================================
// Options Types
// ============================================================================

export interface CMContextOptions {
  /** Filter by workspace */
  workspace?: string;
  /** Number of rules to show */
  top?: number;
  /** Number of history snippets */
  history?: number;
  /** Lookback days for history */
  days?: number;
  /** Optional session id for logging */
  session?: string;
  /** Log context usage for implicit feedback */
  logContext?: boolean;
}

export interface CMPlaybookListOptions {
  /** Filter by category */
  category?: string;
  /** Filter by scope */
  scope?: string;
  /** Filter by state */
  state?: "active" | "deprecated" | "pending";
  /** Filter by kind */
  kind?: "rule" | "anti-pattern" | "procedure";
  /** Limit results */
  limit?: number;
}

export interface CMDoctorOptions {
  /** Apply automatic fixes */
  fix?: boolean;
}

export interface CMOutcomeOptions {
  /** Session ID for the outcome */
  session?: string;
  /** Same workspace used to retrieve the rules. */
  workspace?: string;
  /** Stable submission ID; reuse when retrying after a lost response. */
  requestId?: string;
}

// ============================================================================
// Client Interface
// ============================================================================

export interface CMClient {
  /** Get context (rules and history) for a task */
  context: (
    task: string,
    options?: CMContextOptions,
  ) => Promise<CMContextResult>;

  /** Get quickstart/self-documentation */
  quickstart: () => Promise<CMQuickstartResult>;

  /** Get playbook statistics */
  stats: () => Promise<CMStatsResult>;

  /** List playbook bullets/rules */
  listPlaybook: (
    options?: CMPlaybookListOptions,
  ) => Promise<CMPlaybookListResult>;

  /** Run health diagnostics */
  doctor: (options?: CMDoctorOptions) => Promise<CMDoctorResult>;

  /** Record session outcome for implicit feedback */
  outcome: (
    status: "success" | "failure" | "partial",
    ruleIds: string[],
    options?: CMOutcomeOptions,
  ) => Promise<CMOutcomeResult>;

  /** Check if cm is available (fast check) */
  isAvailable: () => Promise<boolean>;
}

// ============================================================================
// Implementation
// ============================================================================

async function runCMCommand(
  runner: CMCommandRunner,
  args: string[],
  options?: { cwd?: string; timeout?: number },
): Promise<string> {
  const result = await runner.run("cm", args, options);
  if (result.exitCode !== 0) {
    let message = "CM command failed";
    try {
      const payload: unknown = JSON.parse(result.stdout);
      if (
        isRecord(payload) &&
        isRecord(payload["error"]) &&
        typeof payload["error"]["message"] === "string"
      ) {
        message = payload["error"]["message"];
      }
    } catch {
      // Non-JSON failures must not expose raw tasks, snippets, or CLI arguments.
    }
    throw new CMClientError("command_failed", message, {
      exitCode: result.exitCode,
    });
  }
  return result.stdout;
}

function parseJson<T>(
  stdout: string,
  schema: z.ZodSchema<T>,
  context: string,
): T {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (error) {
    throw new CMClientError("parse_error", `Failed to parse CM ${context}`, {
      cause: error instanceof Error ? error.message : String(error),
    });
  }

  if (isRecord(parsed) && parsed["success"] === false) {
    const error = parsed["error"];
    throw new CMClientError(
      "command_failed",
      isRecord(error) && typeof error["message"] === "string"
        ? error["message"]
        : `CM ${context} did not succeed`,
    );
  }
  if (isRecord(parsed) && isRecord(parsed["data"])) {
    parsed = {
      ...parsed["data"],
      success: parsed["success"],
      ...(parsed["effect"] !== undefined && { effect: parsed["effect"] }),
      ...(parsed["reason"] !== undefined && { reason: parsed["reason"] }),
    };
  }

  const result = schema.safeParse(parsed);
  if (!result.success) {
    throw new CMClientError(
      "validation_error",
      `Invalid CM ${context} response`,
      {
        issues: result.error.issues,
      },
    );
  }

  return result.data;
}

export function createCMClient(options: CMClientOptions): CMClient {
  const baseCwd = options.cwd;
  const defaultTimeout = options.timeout ?? 30000;

  const buildRunOptions = (
    timeout: number,
  ): { cwd?: string; timeout: number } => {
    const opts: { cwd?: string; timeout: number } = { timeout };
    if (baseCwd !== undefined) opts.cwd = baseCwd;
    return opts;
  };

  return {
    context: async (task, contextOpts) => {
      const args = ["context", task, "--json"];

      if (contextOpts?.workspace) {
        args.push("--workspace", contextOpts.workspace);
      }
      if (contextOpts?.top !== undefined) {
        args.push("--top", String(contextOpts.top));
      }
      if (contextOpts?.history !== undefined) {
        args.push("--history", String(contextOpts.history));
      }
      if (contextOpts?.days !== undefined) {
        args.push("--days", String(contextOpts.days));
      }
      if (contextOpts?.session) {
        args.push("--session", contextOpts.session);
      }
      if (contextOpts?.logContext) {
        args.push("--log-context");
      }

      const stdout = await runCMCommand(
        options.runner,
        args,
        buildRunOptions(defaultTimeout),
      );
      return parseJson(stdout, CMContextResultSchema, "context");
    },

    quickstart: async () => {
      const args = ["quickstart", "--json"];
      const stdout = await runCMCommand(
        options.runner,
        args,
        buildRunOptions(10000),
      );
      return parseJson(stdout, CMQuickstartResultSchema, "quickstart");
    },

    stats: async () => {
      const args = ["stats", "--json"];
      const stdout = await runCMCommand(
        options.runner,
        args,
        buildRunOptions(15000),
      );
      return parseJson(stdout, CMStatsResultSchema, "stats");
    },

    listPlaybook: async (listOpts) => {
      const includeRetired = listOpts?.state === "deprecated";
      const args = includeRetired
        ? ["playbook", "export", "--all", "--json"]
        : ["playbook", "list", "--json"];

      if (listOpts?.category && !includeRetired) {
        args.push("--category", listOpts.category);
      }

      const stdout = await runCMCommand(
        options.runner,
        args,
        buildRunOptions(15000),
      );
      const result = parseJson(
        stdout,
        CMPlaybookListResultSchema,
        "playbook list",
      );
      // These are Gateway filters; CM's list command only accepts --category.
      const bullets = result.bullets.filter(
        (bullet) =>
          (!listOpts?.category || bullet.category === listOpts.category) &&
          (!listOpts?.scope || bullet.scope === listOpts.scope) &&
          (!listOpts?.state || bullet.state === listOpts.state) &&
          (!listOpts?.kind || bullet.kind === listOpts.kind),
      );
      return { ...result, bullets: bullets.slice(0, listOpts?.limit ?? 100) };
    },

    doctor: async (doctorOpts) => {
      const args = ["doctor", "--json"];

      if (doctorOpts?.fix) {
        args.push("--fix");
      }

      const stdout = await runCMCommand(
        options.runner,
        args,
        buildRunOptions(60000), // Doctor can take longer
      );
      return parseJson(stdout, CMDoctorResultSchema, "doctor");
    },

    outcome: async (status, ruleIds, outcomeOpts) => {
      const args = ["outcome", status, ruleIds.join(","), "--json"];

      if (outcomeOpts?.session) {
        args.push("--session", outcomeOpts.session);
      }
      if (outcomeOpts?.workspace) {
        args.push("--workspace", outcomeOpts.workspace);
      }
      if (outcomeOpts?.requestId) {
        args.push("--request-id", outcomeOpts.requestId);
      }

      const stdout = await runCMCommand(
        options.runner,
        args,
        buildRunOptions(10000),
      );
      return parseJson(stdout, CMOutcomeResultSchema, "outcome");
    },

    isAvailable: async () => {
      try {
        const runOpts = buildRunOptions(5000);
        const result = await options.runner.run("cm", ["--version"], runOpts);
        return result.exitCode === 0;
      } catch {
        return false;
      }
    },
  };
}

// ============================================================================
// Default Command Runner (Bun subprocess)
// ============================================================================

/**
 * Create a command runner that uses Bun.spawn for subprocess execution.
 */
export function createBunCMCommandRunner(): CMCommandRunner {
  const runner = createSharedBunCliRunner({ timeoutMs: 30000 });
  return {
    run: async (command, args, options) => {
      try {
        const cliOpts: { cwd?: string; timeoutMs?: number } = {};
        if (options?.cwd) cliOpts.cwd = options.cwd;
        if (options?.timeout) cliOpts.timeoutMs = options.timeout;
        const result = await runner.run(command, args, cliOpts);
        return {
          stdout: result.stdout,
          stderr: result.stderr,
          exitCode: result.exitCode,
        };
      } catch (error) {
        if (error instanceof CliCommandError) {
          if (error.kind === "timeout") {
            throw new CMClientError("timeout", "Command timed out", {
              timeout: options?.timeout ?? 30000,
            });
          }
          if (error.kind === "spawn_failed") {
            throw new CMClientError(
              "unavailable",
              "CM command failed to start",
              {
                command,
                args,
                details: error.details,
              },
            );
          }
        }
        throw error;
      }
    },
  };
}
