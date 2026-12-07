/**
 * CAAM CLI Runner Service
 *
 * Invokes the `caam` CLI tool in workspace containers and parses JSON output.
 * This integrates the standalone CAAM CLI with Flywheel Gateway, allowing
 * the gateway to orchestrate account management across multiple workspaces.
 *
 * @see flywheel_gateway-vp0 for the integration bead
 * @see /data/projects/coding_agent_account_manager for the CAAM CLI source
 */

import { isAbsolute } from "node:path";
import { z } from "zod";
import { getLogger } from "../middleware/correlation";
import type {
  CaamCliCooldown,
  CaamCliProfile,
  CaamCliProfileHealth,
  CaamCliProfileValidation,
  CaamCliRotationResult,
  CaamCliStatus,
  CaamIsolatedProfileVerification,
  IsolatedProfileEnvironment,
  ProviderId,
} from "./types";

// ============================================================================
// Types
// ============================================================================

/**
 * Result of a caam CLI command execution.
 */
interface CaamExecResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
  exitCode: number;
  stderr?: string;
}

/**
 * Full ls output from `caam ls --json`.
 */
interface CaamLsOutput {
  profiles: CaamLsProfile[];
  count: number;
}

/**
 * Profile as returned by `caam ls --json` (more detailed than CaamCliProfile).
 */
interface CaamLsProfile {
  tool: string;
  name: string;
  active: boolean;
  system: boolean;
  health: {
    status: string;
    expires_at?: string;
    error_count: number;
  };
  identity?: {
    email?: string;
    plan_type?: string;
  };
}

/**
 * Full status output from `caam status --json`.
 */
interface CaamStatusOutput {
  tools: CaamStatusTool[];
  warnings?: string[];
  recommendations?: string[];
}

interface CaamStatusTool {
  tool: string;
  logged_in: boolean;
  active_profile?: string;
  error?: string;
  health?: {
    status: string;
    reason?: string;
    expires_at?: string;
    error_count: number;
    cooldown_remaining?: string;
  };
  identity?: {
    email?: string;
    plan_type?: string;
  };
}

/**
 * Full activate output from `caam activate --json`.
 * @see coding_agent_account_manager/cmd/caam/cmd/activate.go activateOutput
 */
interface CaamActivateOutput {
  success: boolean;
  tool: string;
  profile: string;
  previous_profile?: string;
  source?: string;
  auto_backup?: string; // Path to auto-backup if created
  refreshed?: boolean; // Whether token was refreshed
  rotation?: CaamActivateRotation; // Rotation details if --auto was used
  error?: string;
}

/**
 * Rotation result details from activate --auto.
 */
interface CaamActivateRotation {
  algorithm: string; // "smart", "round_robin", "random"
  selected: string; // Selected profile name
  alternatives?: CaamRotationAlternative[];
}

interface CaamRotationAlternative {
  profile: string;
  score: number;
}

const ActivationOutputSchema = z.object({
  success: z.literal(true),
  tool: z.enum(["claude", "codex", "gemini"]),
  profile: z
    .string()
    .min(1)
    .refine((value) => value.trim().length > 0),
  previous_profile: z.string().optional(),
  source: z.string().optional(),
  auto_backup: z.string().optional(),
  refreshed: z.boolean().optional(),
  rotation: z
    .object({
      algorithm: z.string(),
      selected: z.string(),
      alternatives: z
        .array(
          z.object({
            profile: z.string(),
            score: z.number(),
          }),
        )
        .optional(),
    })
    .optional(),
  error: z.literal("").optional(),
});

function activationFailure(result: CaamExecResult<unknown>): string {
  if (result.error) return result.error;
  if (result.data && typeof result.data === "object") {
    const error = (result.data as Record<string, unknown>)["error"];
    if (typeof error === "string" && error.length > 0) return error;
  }
  return "CAAM did not confirm activation of the requested profile";
}

function assertIsolatedProfileName(profile: string): void {
  if (
    !/^[a-zA-Z0-9_.@+][a-zA-Z0-9_.@+-]{0,99}$/.test(profile) ||
    profile === "." ||
    profile === ".."
  ) {
    throw new Error("Select a registered isolated CAAM profile name");
  }
}

/** Validate even injected runner implementations at the private boundary. */
export function parseIsolatedProfileEnvironment(
  value: unknown,
  provider: ProviderId,
): IsolatedProfileEnvironment {
  const key = z
    .string()
    .regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/)
    .max(200)
    .refine(
      (name) => !["__proto__", "constructor", "prototype"].includes(name),
    );
  const parsed = z
    .object({
      set: z.record(
        key,
        z
          .string()
          .max(65536)
          .refine((item) => !item.includes("\0")),
      ),
      unset: z.array(key).max(200),
    })
    .strict()
    .safeParse(value);
  if (!parsed.success || Object.keys(parsed.data.set).length > 200) {
    throw new Error("CAAM returned an invalid isolated environment");
  }
  const environment = parsed.data;
  const profilePathKey =
    provider === "claude"
      ? "CLAUDE_CONFIG_DIR"
      : provider === "codex"
        ? "CODEX_HOME"
        : "HOME";
  if (
    !environment.set["HOME"] ||
    !isAbsolute(environment.set["HOME"]) ||
    !environment.set[profilePathKey] ||
    !isAbsolute(environment.set[profilePathKey]) ||
    (provider === "claude" &&
      (!environment.set["XDG_CONFIG_HOME"] ||
        !isAbsolute(environment.set["XDG_CONFIG_HOME"]))) ||
    JSON.stringify(environment).length > 262144
  ) {
    throw new Error("CAAM did not supply isolated credential paths");
  }
  return {
    set: { ...environment.set },
    unset: [...new Set(environment.unset)],
  };
}

/**
 * Options for workspace execution.
 */
interface WorkspaceExecOptions {
  /** Workspace ID to execute in */
  workspaceId: string;
  /** Command arguments (after 'caam') */
  args: string[];
  /** Timeout in milliseconds */
  timeout?: number;
  /** Working directory override */
  cwd?: string;
}

// ============================================================================
// CaamRunner Interface
// ============================================================================

/**
 * Interface for CAAM CLI operations.
 * This is the main abstraction that gateway services use to interact with CAAM.
 */
export interface ICaamRunner {
  // Core profile operations
  listProfiles(
    workspaceId: string,
    provider?: ProviderId,
  ): Promise<CaamCliProfile[]>;
  getStatus(workspaceId: string, provider?: ProviderId): Promise<CaamCliStatus>;
  validateProfile(
    workspaceId: string,
    provider: ProviderId,
    profile: string,
  ): Promise<CaamCliProfileValidation>;

  /** These capabilities are required for isolated execution; no fallback. */
  isLocalWorkspace?(workspaceId: string): boolean;
  verifyIsolatedProfile?(
    workspaceId: string,
    provider: ProviderId,
    profile: string,
  ): Promise<CaamIsolatedProfileVerification>;
  getIsolatedProfileEnvironment?(
    workspaceId: string,
    provider: ProviderId,
    profile: string,
  ): Promise<IsolatedProfileEnvironment>;

  // Activation
  activate(
    workspaceId: string,
    provider: ProviderId,
    profile: string,
  ): Promise<CaamActivateOutput>;
  activateAuto(
    workspaceId: string,
    provider: ProviderId,
  ): Promise<CaamCliRotationResult>;

  // Cooldown management
  setCooldown(
    workspaceId: string,
    provider: ProviderId,
    profile: string,
    minutes: number,
    reason?: string,
  ): Promise<void>;
  clearCooldown(
    workspaceId: string,
    provider: ProviderId,
    profile: string,
  ): Promise<void>;
  listCooldowns(workspaceId: string): Promise<CaamCliCooldown[]>;

  // Auth file management
  backup(
    workspaceId: string,
    provider: ProviderId,
    name: string,
  ): Promise<void>;
  clear(workspaceId: string, provider: ProviderId): Promise<void>;

  // Health & diagnostics
  isAvailable(workspaceId: string): Promise<boolean>;
}

// ============================================================================
// Implementation
// ============================================================================

/**
 * CaamRunner implementation that executes caam commands in workspace containers.
 *
 * Local execution is bound to one explicitly named workspace. Containerized
 * execution uses Docker and never falls back to the gateway host's credentials.
 */
export class CaamRunner implements ICaamRunner {
  private executor: WorkspaceExecutor;

  constructor(executor?: WorkspaceExecutor) {
    this.executor = executor ?? new LocalExecutor();
  }

  isLocalWorkspace(workspaceId: string): boolean {
    return this.executor.isLocalWorkspace?.(workspaceId) === true;
  }

  /** Verify the isolated registration, never the same-named vault snapshot. */
  async verifyIsolatedProfile(
    workspaceId: string,
    provider: ProviderId,
    profile: string,
  ): Promise<CaamIsolatedProfileVerification> {
    assertIsolatedProfileName(profile);
    const value = await this.execPrivateJson(workspaceId, [
      "profile",
      "verify",
      provider,
      profile,
      "--json",
      "--timeout",
      "15s",
    ]);
    const parsed = z
      .array(
        z.object({
          provider: z.literal(provider),
          profile: z.literal(profile),
          valid: z.literal(true),
          source: z.literal("isolated"),
          method: z.literal("active"),
          outcome: z.literal("accepted"),
          error: z.literal("").optional(),
          checked_at: z.string().datetime({ offset: true }).optional(),
        }),
      )
      .length(1)
      .safeParse(value);
    if (!parsed.success) {
      throw new Error("CAAM did not verify the exact isolated profile");
    }
    const verified = parsed.data[0]!;
    return {
      provider: verified.provider,
      profile: verified.profile,
      valid: verified.valid,
      method: verified.method,
      source: verified.source,
      outcome: verified.outcome,
      ...(verified.checked_at !== undefined && {
        checked_at: verified.checked_at,
      }),
    };
  }

  /** Resolve private process input without changing Gateway's environment. */
  async getIsolatedProfileEnvironment(
    workspaceId: string,
    provider: ProviderId,
    profile: string,
  ): Promise<IsolatedProfileEnvironment> {
    if (!this.isLocalWorkspace(workspaceId)) {
      throw new Error(
        "Isolated execution requires the configured local CAAM workspace",
      );
    }
    assertIsolatedProfileName(profile);
    return parseIsolatedProfileEnvironment(
      await this.execPrivateJson(workspaceId, [
        "env",
        provider,
        profile,
        "--json",
      ]),
      provider,
    );
  }

  /** stdout can contain credentials. Never pass it or stderr to the logger,
   * error messages, generic CLI result wrappers, or persistence. */
  private async execPrivateJson(
    workspaceId: string,
    args: string[],
  ): Promise<unknown> {
    try {
      const result = await this.executor.exec({
        workspaceId,
        args,
        timeout: 30000,
      });
      if (result.exitCode !== 0 || result.stdout.length > 262144) {
        throw new Error("CAAM isolated profile operation failed");
      }
      return JSON.parse(result.stdout);
    } catch {
      throw new Error(
        "CAAM could not read or verify the selected isolated profile; inspect it in the workspace terminal",
      );
    }
  }

  /**
   * List profiles from caam vault.
   */
  async listProfiles(
    workspaceId: string,
    provider?: ProviderId,
  ): Promise<CaamCliProfile[]> {
    const log = getLogger();
    const args = ["ls", "--json"];
    if (provider) {
      args.push(provider);
    }

    const result = await this.exec<CaamLsOutput>(workspaceId, args);

    if (!result.success || !result.data) {
      log.warn(
        { workspaceId, provider, error: result.error },
        "caam ls failed",
      );
      return [];
    }

    // Map to simplified profile format
    // Note: `logged_in` is derived from health status since `caam ls` doesn't expose
    // a direct logged_in field. Critical health indicates expired/invalid tokens.
    return result.data.profiles.map((p): CaamCliProfile => {
      const profile: CaamCliProfile = {
        provider: p.tool,
        name: p.name,
        active: p.active,
        logged_in: p.health.status !== "critical",
      };
      if (p.identity?.email) profile.account_id = p.identity.email;
      if (p.health.expires_at) profile.expires_at = p.health.expires_at;
      if (p.health.status === "critical") profile.error = "critical health";
      return profile;
    });
  }

  /**
   * Get status for a provider.
   */
  async getStatus(
    workspaceId: string,
    provider?: ProviderId,
  ): Promise<CaamCliStatus> {
    const log = getLogger();
    const args = ["status", "--json"];
    if (provider) {
      args.push(provider);
    }

    const result = await this.exec<CaamStatusOutput>(workspaceId, args);

    if (!result.success || !result.data) {
      log.warn(
        { workspaceId, provider, error: result.error },
        "caam status failed",
      );
      const status: CaamCliStatus = {
        provider: provider ?? "unknown",
        profile: "",
        logged_in: false,
      };
      if (result.error) status.error = result.error;
      return status;
    }

    // Find the matching tool status
    const toolStatus = provider
      ? result.data.tools.find((t) => t.tool === provider)
      : result.data.tools[0];

    if (!toolStatus) {
      const status: CaamCliStatus = {
        provider: provider ?? "unknown",
        profile: "",
        logged_in: false,
        error: "No status found",
      };
      return status;
    }

    const status: CaamCliStatus = {
      provider: toolStatus.tool,
      profile: toolStatus.active_profile ?? "",
      logged_in: toolStatus.logged_in,
    };

    if (toolStatus.identity?.email)
      status.account_id = toolStatus.identity.email;
    if (toolStatus.health?.expires_at)
      status.expires_at = toolStatus.health.expires_at;
    if (toolStatus.error) status.error = toolStatus.error;

    if (toolStatus.health) {
      const health: CaamCliProfileHealth = {
        error_count_1h: toolStatus.health.error_count,
        penalty: 0, // Not exposed in status output
      };
      if (toolStatus.health.expires_at)
        health.token_expires_at = toolStatus.health.expires_at;
      if (toolStatus.identity?.plan_type)
        health.plan_type = toolStatus.identity.plan_type;
      status.health = health;
    }

    return status;
  }

  /**
   * Check the exact saved credential, without activating a profile, copying the
   * ambient login, refreshing a token, or contacting the provider.
   */
  async validateProfile(
    workspaceId: string,
    provider: ProviderId,
    profile: string,
  ): Promise<CaamCliProfileValidation> {
    const invalid = (error: string): CaamCliProfileValidation => ({
      provider,
      profile,
      valid: false,
      method: "passive",
      error,
    });
    if (profile.trim().length === 0 || profile.startsWith("-")) {
      return invalid(
        "A saved profile name is required; CLI flags are not profile names",
      );
    }
    const result = await this.exec<unknown>(workspaceId, [
      "validate",
      provider,
      profile,
      "--json",
    ]);
    if (!result.success) {
      return invalid(result.error ?? "CAAM profile validation failed");
    }

    // A successful exit alone is insufficient: old CLIs, malformed output, or
    // a result for another profile must not make this account ready.
    if (!Array.isArray(result.data) || result.data.length !== 1) {
      return invalid("CAAM did not return validation for the saved profile");
    }
    const entry: unknown = result.data[0];
    if (!entry || typeof entry !== "object") {
      return invalid("Invalid CAAM validation response");
    }
    const validation = entry as Record<string, unknown>;
    if (
      validation["provider"] !== provider ||
      validation["profile"] !== profile ||
      validation["method"] !== "passive" ||
      (validation["source"] !== undefined && validation["source"] !== "vault")
    ) {
      return invalid("CAAM validation did not match the saved profile");
    }
    if (validation["valid"] !== true || validation["error"]) {
      return invalid(
        typeof validation["error"] === "string"
          ? validation["error"]
          : "Saved profile credentials failed validation",
      );
    }

    return {
      provider,
      profile,
      valid: true,
      method: "passive",
      ...(typeof validation["checked_at"] === "string" && {
        checked_at: validation["checked_at"],
      }),
    };
  }

  /**
   * Activate a specific profile.
   */
  async activate(
    workspaceId: string,
    provider: ProviderId,
    profile: string,
  ): Promise<CaamActivateOutput> {
    const log = getLogger();
    if (profile.trim().length === 0 || profile.startsWith("-")) {
      return {
        success: false,
        tool: provider,
        profile,
        error:
          "A saved profile name is required; CLI flags are not profile names",
      };
    }
    const args = ["activate", provider, profile, "--json"];

    const result = await this.exec<unknown>(workspaceId, args);
    const parsed = ActivationOutputSchema.safeParse(result.data);

    if (
      !result.success ||
      !parsed.success ||
      parsed.data.tool !== provider ||
      parsed.data.profile !== profile
    ) {
      const error = activationFailure(result);
      log.error(
        { workspaceId, provider, profile, error },
        "caam activate failed",
      );
      return {
        success: false,
        tool: provider,
        profile,
        error,
      };
    }

    return {
      success: true,
      tool: provider,
      profile,
      ...(parsed.data.previous_profile !== undefined && {
        previous_profile: parsed.data.previous_profile,
      }),
      ...(parsed.data.source !== undefined && { source: parsed.data.source }),
      ...(parsed.data.auto_backup !== undefined && {
        auto_backup: parsed.data.auto_backup,
      }),
      ...(parsed.data.refreshed !== undefined && {
        refreshed: parsed.data.refreshed,
      }),
      ...(parsed.data.rotation && {
        rotation: {
          algorithm: parsed.data.rotation.algorithm,
          selected: parsed.data.rotation.selected,
          ...(parsed.data.rotation.alternatives !== undefined && {
            alternatives: parsed.data.rotation.alternatives,
          }),
        },
      }),
    };
  }

  /**
   * Activate using smart rotation (--auto flag).
   */
  async activateAuto(
    workspaceId: string,
    provider: ProviderId,
  ): Promise<CaamCliRotationResult> {
    const log = getLogger();
    const args = ["activate", provider, "--auto", "--json"];

    const result = await this.exec<unknown>(workspaceId, args);
    const parsed = ActivationOutputSchema.safeParse(result.data);

    if (
      !result.success ||
      !parsed.success ||
      parsed.data.tool !== provider ||
      (parsed.data.rotation &&
        parsed.data.rotation.selected !== parsed.data.profile)
    ) {
      const error = activationFailure(result);
      log.error(
        { workspaceId, provider, error },
        "caam activate --auto failed",
      );
      return {
        success: false,
        provider,
        new_profile: "",
        reason: error,
      };
    }

    const rotationResult: CaamCliRotationResult = {
      success: true,
      provider,
      new_profile: parsed.data.profile,
      reason: parsed.data.source ?? "smart rotation",
    };
    if (parsed.data.previous_profile) {
      rotationResult.previous_profile = parsed.data.previous_profile;
    }
    return rotationResult;
  }

  /**
   * Set a profile into cooldown.
   */
  async setCooldown(
    workspaceId: string,
    provider: ProviderId,
    profile: string,
    minutes: number,
    reason?: string,
  ): Promise<void> {
    const log = getLogger();
    if (!Number.isSafeInteger(minutes) || minutes <= 0) {
      throw new Error(
        "Cooldown duration must be a positive integer number of minutes",
      );
    }
    const args = [
      "cooldown",
      "set",
      `${provider}/${profile}`,
      "--minutes",
      String(minutes),
    ];
    if (reason) {
      args.push("--notes", reason);
    }

    const result = await this.exec(workspaceId, args);

    if (!result.success) {
      log.error(
        { workspaceId, provider, profile, minutes, error: result.error },
        "caam cooldown set failed",
      );
      throw new Error(`Failed to set cooldown: ${result.error}`);
    }

    log.info({ workspaceId, provider, profile, minutes }, "Set cooldown");
  }

  /**
   * Clear cooldown for a profile.
   */
  async clearCooldown(
    workspaceId: string,
    provider: ProviderId,
    profile: string,
  ): Promise<void> {
    const log = getLogger();
    const args = ["cooldown", "clear", `${provider}/${profile}`];

    const result = await this.exec(workspaceId, args);

    if (!result.success) {
      log.error(
        { workspaceId, provider, profile, error: result.error },
        "caam cooldown clear failed",
      );
      throw new Error(`Failed to clear cooldown: ${result.error}`);
    }

    log.info({ workspaceId, provider, profile }, "Cleared cooldown");
  }

  /**
   * List all active cooldowns.
   */
  async listCooldowns(workspaceId: string): Promise<CaamCliCooldown[]> {
    const log = getLogger();
    const args = ["cooldown", "list", "--json"];

    // CLI may return either { cooldowns: [...] } or [...] directly
    const result = await this.exec<
      { cooldowns: CaamCliCooldown[] } | CaamCliCooldown[]
    >(workspaceId, args);

    if (!result.success || !result.data) {
      log.warn(
        { workspaceId, error: result.error },
        "caam cooldown list failed",
      );
      return [];
    }

    // Handle both array and wrapped object formats
    if (Array.isArray(result.data)) {
      return result.data;
    }
    return result.data.cooldowns ?? [];
  }

  /**
   * Backup current auth files to vault.
   */
  async backup(
    workspaceId: string,
    provider: ProviderId,
    name: string,
  ): Promise<void> {
    const log = getLogger();
    const args = ["backup", provider, name, "--json"];

    const result = await this.exec<{ success: boolean; error?: string }>(
      workspaceId,
      args,
    );

    if (!result.success || !result.data?.success) {
      log.error(
        { workspaceId, provider, name, error: result.error },
        "caam backup failed",
      );
      throw new Error(
        `Failed to backup: ${result.error ?? result.data?.error}`,
      );
    }

    log.info({ workspaceId, provider, name }, "Backed up auth files");
  }

  /**
   * Clear auth files for a provider.
   */
  async clear(workspaceId: string, provider: ProviderId): Promise<void> {
    const log = getLogger();
    const args = ["clear", provider, "--force"];

    const result = await this.exec(workspaceId, args);

    if (!result.success) {
      log.error(
        { workspaceId, provider, error: result.error },
        "caam clear failed",
      );
      throw new Error(`Failed to clear: ${result.error}`);
    }

    log.info({ workspaceId, provider }, "Cleared auth files");
  }

  /**
   * Check if caam is available in the workspace.
   */
  async isAvailable(workspaceId: string): Promise<boolean> {
    const result = await this.exec(workspaceId, ["version"]);
    return result.success && result.exitCode === 0;
  }

  /**
   * Execute a caam command and parse JSON output.
   */
  private async exec<T = unknown>(
    workspaceId: string,
    args: string[],
  ): Promise<CaamExecResult<T>> {
    const log = getLogger();

    try {
      const rawResult = await this.executor.exec({
        workspaceId,
        args,
        timeout: 30000,
      });

      if (rawResult.exitCode !== 0) {
        return {
          success: false,
          error: rawResult.stderr || rawResult.stdout || "Command failed",
          exitCode: rawResult.exitCode,
          stderr: rawResult.stderr,
        };
      }

      // Try to parse JSON output
      try {
        const data = JSON.parse(rawResult.stdout) as T;
        return {
          success: true,
          data,
          exitCode: 0,
        };
      } catch {
        // Not JSON output, return raw stdout
        return {
          success: true,
          exitCode: 0,
        };
      }
    } catch (err) {
      log.error({ workspaceId, args, error: err }, "caam exec failed");
      return {
        success: false,
        error: err instanceof Error ? err.message : "Unknown error",
        exitCode: -1,
      };
    }
  }
}

// ============================================================================
// Workspace Executors
// ============================================================================

/**
 * Interface for workspace command execution.
 */
export interface WorkspaceExecutor {
  /** Only a local executor can supply paths to a host-native agent process. */
  isLocalWorkspace?(workspaceId: string): boolean;
  exec(options: WorkspaceExecOptions): Promise<{
    stdout: string;
    stderr: string;
    exitCode: number;
  }>;
}

/**
 * Local executor for development/testing.
 * Executes caam commands on the local machine.
 */
export class LocalExecutor implements WorkspaceExecutor {
  constructor(
    private readonly workspaceId = "default",
    private readonly binary = "caam",
  ) {
    if (workspaceId.trim().length === 0) {
      throw new Error("A local CAAM workspace ID is required");
    }
  }

  isLocalWorkspace(workspaceId: string): boolean {
    return workspaceId === this.workspaceId;
  }

  async exec(options: WorkspaceExecOptions): Promise<{
    stdout: string;
    stderr: string;
    exitCode: number;
  }> {
    const { workspaceId, args, timeout = 30000, cwd } = options;
    if (workspaceId !== this.workspaceId) {
      throw new Error(
        `Local CAAM execution is bound to workspace '${this.workspaceId}', not '${workspaceId}'. Configure the workspace executor before using this account.`,
      );
    }

    // Use Bun's subprocess API
    const proc = Bun.spawn([this.binary, ...args], {
      cwd: cwd ?? process.cwd(),
      stdout: "pipe",
      stderr: "pipe",
    });

    // Set up timeout with cleanup
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(
        () => reject(new Error("Command timed out")),
        timeout,
      );
    });

    try {
      // Drain both pipes while the process runs; waiting for exit first can
      // deadlock when a large profile/status response fills a pipe buffer.
      const [exitCode, stdout, stderr] = await Promise.race([
        Promise.all([
          proc.exited,
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ]),
        timeoutPromise,
      ]);

      return {
        stdout,
        stderr,
        exitCode,
      };
    } catch (err) {
      proc.kill();
      throw err;
    } finally {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
      }
    }
  }
}

/**
 * Docker executor for containerized workspaces.
 * Executes caam commands inside a Docker container.
 */
export class DockerExecutor implements WorkspaceExecutor {
  async exec(options: WorkspaceExecOptions): Promise<{
    stdout: string;
    stderr: string;
    exitCode: number;
  }> {
    const { workspaceId, args, timeout = 30000 } = options;
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(workspaceId)) {
      throw new Error("Invalid CAAM workspace ID for Docker execution");
    }

    // Container name derived from workspace ID
    const containerName = `flywheel-workspace-${workspaceId}`;

    const proc = Bun.spawn(["docker", "exec", containerName, "caam", ...args], {
      stdout: "pipe",
      stderr: "pipe",
    });

    // Set up timeout with cleanup
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(
        () => reject(new Error("Command timed out")),
        timeout,
      );
    });

    try {
      const [exitCode, stdout, stderr] = await Promise.race([
        Promise.all([
          proc.exited,
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ]),
        timeoutPromise,
      ]);

      return {
        stdout,
        stderr,
        exitCode,
      };
    } catch (err) {
      proc.kill();
      throw err;
    } finally {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
      }
    }
  }
}

// ============================================================================
// Factory
// ============================================================================

/**
 * Create a CaamRunner for the given environment.
 */
export function createCaamRunner(
  mode: "local" | "docker" = "local",
  localWorkspaceId = "default",
): CaamRunner {
  const executor =
    mode === "docker"
      ? new DockerExecutor()
      : new LocalExecutor(localWorkspaceId);
  return new CaamRunner(executor);
}

// Default singleton instance
let _defaultRunner: ICaamRunner | null = null;

/**
 * Get the default CaamRunner instance.
 */
export function getCaamRunner(): ICaamRunner {
  if (!_defaultRunner) {
    const mode = process.env["CAAM_EXECUTION_MODE"] ?? "local";
    if (mode !== "local" && mode !== "docker") {
      throw new Error("CAAM_EXECUTION_MODE must be 'local' or 'docker'");
    }
    _defaultRunner = createCaamRunner(
      mode,
      process.env["CAAM_LOCAL_WORKSPACE_ID"] ?? "default",
    );
  }
  return _defaultRunner;
}

/**
 * Override the default CaamRunner instance (for testing).
 */
export function setCaamRunnerForTesting(runner: ICaamRunner | null): void {
  _defaultRunner = runner;
}
