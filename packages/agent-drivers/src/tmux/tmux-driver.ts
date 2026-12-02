/**
 * Tmux Driver - Visual terminal access for power users.
 *
 * This driver creates and manages tmux sessions, allowing users to:
 * - Attach to see live terminal output
 * - Interact with agents visually
 * - Debug complex operations
 *
 * Unlike SDK and ACP drivers, Tmux driver does NOT provide:
 * - Structured events (tool calls, file operations)
 * - Checkpointing
 * - Programmatic tool interception
 *
 * It DOES provide:
 * - Terminal attach capability
 * - Interruption (Ctrl+C)
 * - Streaming text output
 * - Visual debugging
 */

import { isAbsolute } from "node:path";
import {
  CliCommandError,
  type CliCommandResult,
  type CliCommandRunner,
  createBunCliRunner,
} from "@flywheel/flywheel-clients";
import {
  BaseDriver,
  type BaseDriverConfig,
  createDriverOptions,
  generateSecureId,
  logDriver,
} from "../base-driver";
import type { DriverOptions } from "../interface";
import {
  type Agent,
  type AgentConfig,
  PartialAgentSpawnError,
  type SendResult,
  type SpawnResult,
} from "../types";
import { detectWorkState } from "../work-detection";

// ============================================================================
// Tmux Configuration
// ============================================================================

/**
 * Configuration specific to Tmux driver.
 */
export interface TmuxDriverOptions extends DriverOptions {
  /** Path to tmux binary */
  tmuxBinary?: string;
  /** Tmux socket name (for isolated sessions) */
  socketName?: string;
  /** Override the provider CLI executable; it must support --model. */
  agentBinary?: string;
  /** Arguments for the agent binary */
  agentArgs?: string[];
  /** Environment variables for the agent */
  agentEnv?: Record<string, string>;
  /** Pane history limit */
  historyLimit?: number;
  /** Capture interval for output polling (ms) */
  captureIntervalMs?: number;
  /** Bounded native command runner, injectable for contract tests. */
  runner?: CliCommandRunner;
  commandTimeoutMs?: number;
  maxOutputBytes?: number;
  maxConsecutivePollErrors?: number;
}

/**
 * Internal state for a Tmux agent session.
 */
interface TmuxAgentSession {
  config: AgentConfig;
  sessionName: string;
  serverPid: string;
  sessionId: string;
  windowId: string;
  paneId: string;
  panePid: string;
  owner: string;
  ownershipInstalled: boolean;
  captureInterval: ReturnType<typeof setInterval> | undefined;
  previousLines: string[];
  initialOutput?: string;
  polling: boolean;
  generation: number;
  inFlight?: Promise<unknown>;
  termination?: Promise<void>;
  terminating: boolean;
  monitorFailed: boolean;
  consecutiveErrors: number;
}

const PROVIDER_COMMANDS = {
  claude: "claude",
  codex: "codex",
  gemini: "gemini",
};
const IDENTITY_FORMAT =
  "#{pid}\t#{session_id}\t#{window_id}\t#{pane_id}\t#{pane_pid}";

// ============================================================================
// Tmux Driver Implementation
// ============================================================================

/**
 * Tmux Driver implementation for visual terminal access.
 */
export class TmuxDriver extends BaseDriver {
  private tmuxBinary: string;
  private socketName: string;
  private agentBinary: string | undefined;
  private agentArgs: string[];
  private agentEnv: Record<string, string>;
  private historyLimit: number;
  private captureIntervalMs: number;
  private runner: CliCommandRunner;
  private commandTimeoutMs: number;
  private maxOutputBytes: number;
  private maxConsecutivePollErrors: number;
  private sessions = new Map<string, TmuxAgentSession>();
  private spawning = new Set<string>();

  constructor(config: BaseDriverConfig, options: TmuxDriverOptions = {}) {
    super({
      ...config,
      capabilities: { ...config.capabilities, usageAccounting: false },
    });
    const tmuxBinary = options.tmuxBinary ?? "tmux";
    this.tmuxBinary = Bun.which(tmuxBinary) ?? tmuxBinary;
    this.socketName = options.socketName ?? "flywheel";
    this.agentBinary = options.agentBinary;
    this.agentArgs = [...(options.agentArgs ?? [])];
    this.agentEnv = { ...options.agentEnv };
    this.historyLimit = options.historyLimit ?? 10000;
    this.captureIntervalMs = options.captureIntervalMs ?? 500;
    this.runner = options.runner ?? createBunCliRunner();
    this.commandTimeoutMs = options.commandTimeoutMs ?? 10000;
    this.maxOutputBytes = options.maxOutputBytes ?? 2 * 1024 * 1024;
    this.maxConsecutivePollErrors = options.maxConsecutivePollErrors ?? 5;
    for (const [name, value] of Object.entries({
      historyLimit: this.historyLimit,
      captureIntervalMs: this.captureIntervalMs,
      commandTimeoutMs: this.commandTimeoutMs,
      maxOutputBytes: this.maxOutputBytes,
      maxConsecutivePollErrors: this.maxConsecutivePollErrors,
    })) {
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new Error(`${name} must be a positive safe integer`);
      }
    }
  }

  override async spawn(config: AgentConfig): Promise<SpawnResult> {
    if (this.spawning.has(config.id) || this.sessions.has(config.id)) {
      throw new Error(
        `Agent with ID ${config.id} already exists or is spawning`,
      );
    }
    if (
      this.agents.size + this.spawning.size >=
      this.config.maxConcurrentAgents
    ) {
      throw new Error(`Driver ${this.driverId} is at capacity`);
    }
    this.spawning.add(config.id);
    try {
      const result = await super.spawn(structuredClone(config));
      const session = this.sessions.get(config.id);
      if (session?.initialOutput !== undefined) {
        this.processOutput(config.id, session, session.initialOutput);
        delete session.initialOutput;
      }
      this.startOutputPolling(config.id);
      return result;
    } finally {
      this.spawning.delete(config.id);
    }
  }

  override async interrupt(agentId: string): Promise<void> {
    if (!this.agents.has(agentId))
      throw new Error(`Agent not found: ${agentId}`);
    await this.doInterrupt(agentId);
    this.emitEvent(agentId, {
      type: "interrupt",
      agentId,
      timestamp: new Date(),
      reason: "user",
    });
    // A terminal acknowledgement proves only that Ctrl+C was delivered. The
    // next fresh terminal output must establish that the provider is idle.
  }

  // ============================================================================
  // Abstract method implementations
  // ============================================================================

  protected async doHealthCheck(): Promise<boolean> {
    try {
      this.checkResult(await this.runTmux(["-V"]));
      return true;
    } catch {
      return false;
    }
  }

  protected async doSpawn(config: AgentConfig): Promise<Agent> {
    this.validateConfig(config);
    const owner = generateSecureId("tmux");
    const sessionName = `flywheel-${owner}`;
    const marker = `spawn_${owner}`;
    // All supported interactive CLIs accept --model. The working directory is
    // a tmux option, not an invented common provider flag. A custom executable
    // is explicitly a provider-compatible wrapper, with the same CLI contract.
    const command = [
      "env",
      ...Object.entries(this.agentEnv).map(([key, value]) => `${key}=${value}`),
      this.agentBinary ?? PROVIDER_COMMANDS[config.provider],
      ...this.agentArgs,
      "--model",
      config.model,
    ];
    // Keep the initial shell alive until its physical receipt has been bound
    // and remain-on-exit installed. Otherwise a missing provider executable can
    // disappear before its exit status is observable. exec preserves pane_pid.
    const startupGate = [
      this.tmuxBinary,
      "-L",
      this.socketName,
      "wait-for",
      owner,
    ]
      .map((part) => this.shellQuote(part))
      .join(" ");
    const fullCommand = `${startupGate} && exec ${command.map((part) => this.shellQuote(part)).join(" ")}`;
    let session: TmuxAgentSession | undefined;
    try {
      const result = await this.runTmux([
        "new-session",
        "-d",
        "-P",
        "-F",
        `${marker}\t${IDENTITY_FORMAT}`,
        "-s",
        sessionName,
        "-n",
        "agent",
        "-c",
        // tmux also parses trailing semicolons in argv as command separators.
        config.workingDirectory.replace(/;$/, "\\;"),
        "-x",
        "200",
        "-y",
        "50",
        fullCommand,
      ]);
      // Keep the exact receipt even when a later command in the queue failed.
      // Never discover/adopt a same-name session after a lost spawn receipt.
      const receipt = result.stdout
        .split("\n")
        .find((line) => line.startsWith(`${marker}\t`));
      session = this.bindSpawnReceipt(config, sessionName, owner, receipt);
      if (session) this.sessions.set(config.id, session);
      this.checkResult(result);
      if (!session) {
        throw new Error(
          "tmux did not return a complete physical spawn receipt",
        );
      }
      // Pane indices, active panes and names may be changed by user settings or
      // hooks. Only the identity returned by creation may receive setup/control.
      await this.runOwned(
        session,
        `set-option -p -t ${session.paneId} @flywheel_owner ${owner}`,
        true,
      );
      session.ownershipInstalled = true;
      for (const setup of [
        `set-option -p -t ${session.paneId} remain-on-exit on`,
        `set-option -t '${session.sessionId}' history-limit ${this.historyLimit}`,
        `wait-for -S ${owner}`,
      ]) {
        await this.runOwned(session, setup, true);
      }
      const snapshot = await this.readSnapshot(session);
      if (snapshot.dead) {
        throw new Error(
          `Provider exited during tmux startup (status ${snapshot.exitCode ?? "unknown"})`,
        );
      }
      session.initialOutput = snapshot.output;
      logDriver("info", this.driverType, "action=spawn", {
        agentId: config.id,
        sessionName,
        paneId: session.paneId,
        provider: config.provider,
        workingDirectory: config.workingDirectory,
      });
      return this.newAgent(config, "idle");
    } catch (error) {
      if (session) {
        const retained = this.newAgent(config, "error");
        this.agents.set(config.id, {
          ...retained,
          outputBuffer: [],
          eventSubscribers: new Set(),
        });
        try {
          await this.doTerminate(config.id, false);
          this.agents.delete(config.id);
        } catch {
          throw new PartialAgentSpawnError(retained, error);
        }
      } else if (
        !(error instanceof CliCommandError && error.kind === "spawn_failed")
      ) {
        throw new Error(
          `tmux creation outcome is unconfirmed for session ${sessionName}; inspect that session before retrying: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
      throw error;
    }
  }

  private validateConfig(config: AgentConfig): void {
    if (
      !Object.hasOwn(PROVIDER_COMMANDS, config.provider) ||
      !config.model.trim() ||
      config.model.includes("\0")
    ) {
      throw new Error(
        "tmux requires a supported provider and a nonempty model",
      );
    }
    if (
      !isAbsolute(config.workingDirectory) ||
      config.workingDirectory.includes("\0")
    ) {
      throw new Error("tmux requires an absolute working directory");
    }
    if (
      config.systemPrompt !== undefined ||
      config.temperature !== undefined ||
      config.accountId !== undefined ||
      Object.values(config.providerOptions ?? {}).some(
        (value) => value !== undefined,
      )
    ) {
      throw new Error(
        "tmux cannot apply system prompts, temperature, account overrides, or imported provider state; choose a driver supporting those options",
      );
    }
    for (const [key, value] of Object.entries(this.agentEnv)) {
      if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key) || value.includes("\0")) {
        throw new Error("Invalid tmux agent environment entry");
      }
    }
    if (
      [
        this.agentBinary ?? PROVIDER_COMMANDS[config.provider],
        ...this.agentArgs,
      ].some((part) => part.includes("\0"))
    ) {
      throw new Error("Invalid tmux provider command");
    }
  }

  private bindSpawnReceipt(
    config: AgentConfig,
    sessionName: string,
    owner: string,
    receipt?: string,
  ): TmuxAgentSession | undefined {
    const fields = receipt?.split("\t");
    if (!fields || fields.length !== 6) return;
    const [, serverPid, sessionId, windowId, paneId, panePid] = fields;
    if (
      !serverPid ||
      !/^[1-9]\d*$/.test(serverPid) ||
      !sessionId ||
      !/^\$\d+$/.test(sessionId) ||
      !windowId ||
      !/^@\d+$/.test(windowId) ||
      !paneId ||
      !/^%\d+$/.test(paneId) ||
      !panePid ||
      !/^[1-9]\d*$/.test(panePid)
    )
      return;
    return {
      config,
      sessionName,
      serverPid,
      sessionId,
      windowId,
      paneId,
      panePid,
      owner,
      ownershipInstalled: false,
      captureInterval: undefined,
      previousLines: [],
      polling: false,
      generation: 0,
      terminating: false,
      monitorFailed: false,
      consecutiveErrors: 0,
    };
  }

  private newAgent(
    config: AgentConfig,
    activityState: "idle" | "error",
  ): Agent {
    const now = new Date();
    return {
      id: config.id,
      config,
      driverId: this.driverId,
      driverType: this.driverType,
      activityState,
      tokenUsage: {
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
      },
      // No contextUsage is reported: terminal text is not token accounting.
      contextHealth: "healthy",
      startedAt: now,
      lastActivityAt: now,
    };
  }

  protected async doSend(
    agentId: string,
    message: string,
  ): Promise<SendResult> {
    const session = this.sessions.get(agentId);
    if (!session) {
      throw new Error(`Session not found for agent: ${agentId}`);
    }
    if (session.terminating || session.monitorFailed) {
      throw new Error(
        "tmux agent admission is closed; interrupt or terminate the original agent before sending again",
      );
    }
    if (message.includes("\0"))
      throw new Error("tmux messages cannot contain NUL");
    const messageId = generateSecureId("msg");
    const buffer = `flywheel_${messageId}`;
    try {
      await this.runControl(session, async () => {
        try {
          // The prompt stays on stdin, never in a shell/tmux command string or
          // a process argument. Bracketed paste preserves multiline input.
          this.checkResult(
            await this.runTmux(["load-buffer", "-b", buffer, "-"], message),
          );
          await this.runOwned(
            session,
            `paste-buffer -p -r -d -b ${buffer} -t ${session.paneId}`,
            true,
          );
          // A user hook after paste can move/respawn a pane. Recheck identity
          // before Enter rather than sending it to a replacement process.
          await this.runOwned(
            session,
            `send-keys -t ${session.paneId} Enter`,
            true,
          );
        } finally {
          await this.runTmux(["delete-buffer", "-b", buffer]).catch(
            () => undefined,
          );
        }
      });
    } catch (error) {
      // Delivery may have succeeded before its receipt was lost. Never replay.
      this.failMonitor(agentId, session, error);
      throw error;
    }
    return { messageId, queued: false };
  }

  protected async doTerminate(
    agentId: string,
    graceful: boolean,
  ): Promise<void> {
    const session = this.sessions.get(agentId);
    if (!session) throw new Error(`Session not found for agent: ${agentId}`);
    if (session.termination) return session.termination;
    session.terminating = true;
    session.generation++;
    this.stopOutputPolling(session);
    const termination = (async () => {
      if (session.inFlight) await session.inFlight.catch(() => undefined);
      try {
        if (graceful) {
          await this.runOwned(
            session,
            `send-keys -t ${session.paneId} C-c`,
            true,
          ).catch(() => undefined);
          await Bun.sleep(250);
        }
        // Only remove our pane, even if a user has added others to its session.
        await this.runOwned(session, `kill-pane -t ${session.paneId}`);
      } catch (error) {
        // A failed command/telemetry request is not proof of exit. Only a
        // successful inventory from the original server can reconcile absence.
        if (!(await this.isPaneAbsent(session).catch(() => false))) throw error;
      }
      this.sessions.delete(agentId);
      logDriver("info", this.driverType, "action=terminate", {
        agentId,
        sessionName: session.sessionName,
        paneId: session.paneId,
        graceful,
      });
    })();
    session.termination = termination;
    try {
      await termination;
    } catch (error) {
      this.failMonitor(agentId, session, error);
      throw error;
    } finally {
      delete session.termination;
      session.terminating = false;
      session.generation++;
    }
  }

  protected async doInterrupt(agentId: string): Promise<void> {
    const session = this.sessions.get(agentId);
    if (!session || session.terminating) {
      throw new Error(`tmux agent is unavailable for interruption: ${agentId}`);
    }
    try {
      await this.runControl(session, () =>
        this.runOwned(session, `send-keys -t ${session.paneId} C-c`, true),
      );
    } catch (error) {
      this.failMonitor(agentId, session, error);
      throw error;
    }
    session.monitorFailed = false;
    session.consecutiveErrors = 0;
    this.updateState(agentId, { activityState: "thinking" });
    this.startOutputPolling(agentId);
    logDriver("info", this.driverType, "action=interrupt", {
      agentId,
      sessionName: session.sessionName,
    });
  }

  // ============================================================================
  // Tmux-specific methods
  // ============================================================================

  /**
   * Get the attach command for a session.
   * Users can run this command to visually attach to the terminal.
   */
  getAttachCommand(agentId: string): string {
    const session = this.sessions.get(agentId);
    if (!session) {
      throw new Error(`Session not found for agent: ${agentId}`);
    }

    return [
      this.tmuxBinary,
      "-L",
      this.socketName,
      "attach-session",
      "-t",
      `=${session.sessionName}`,
    ]
      .map((part) => this.shellQuote(part))
      .join(" ");
  }

  /**
   * Check if a session is still running.
   */
  async isSessionRunning(agentId: string): Promise<boolean> {
    const session = this.sessions.get(agentId);
    if (!session) return false;

    if (await this.isPaneAbsent(session)) return false;
    return !(await this.readSnapshot(session)).dead;
  }

  /**
   * Capture current pane contents.
   */
  async capturePaneContents(agentId: string, lines?: number): Promise<string> {
    const session = this.sessions.get(agentId);
    if (!session) {
      throw new Error(`Session not found for agent: ${agentId}`);
    }

    if (
      lines !== undefined &&
      (!Number.isSafeInteger(lines) || lines < 0 || lines > this.historyLimit)
    ) {
      throw new Error(
        `Capture lines must be between 0 and ${this.historyLimit}`,
      );
    }
    return (await this.readSnapshot(session, lines ?? this.historyLimit))
      .output;
  }

  // ============================================================================
  // Private methods
  // ============================================================================

  /**
   * Run a tmux command.
   */
  private async runTmux(
    args: string[],
    stdin?: string,
  ): Promise<CliCommandResult> {
    return this.runner.run(this.tmuxBinary, ["-L", this.socketName, ...args], {
      timeoutMs: this.commandTimeoutMs,
      maxOutputBytes: this.maxOutputBytes,
      ...(stdin !== undefined && { stdin }),
    });
  }

  private checkResult(result: CliCommandResult): void {
    if (
      result.exitCode !== 0 ||
      result.timedOut ||
      result.stdoutTruncated ||
      result.stderrTruncated
    ) {
      throw new Error(
        `tmux command did not complete: ${result.stderr.trim() || "failed, timed out, or truncated response"}`,
      );
    }
  }

  private ownershipCondition(session: TmuxAgentSession, live: boolean): string {
    const identity = [
      ["pid", session.serverPid],
      ["session_id", session.sessionId],
      ["window_id", session.windowId],
      ["pane_id", session.paneId],
      ["pane_pid", session.panePid],
      ...(session.ownershipInstalled
        ? [["@flywheel_owner", session.owner]]
        : []),
      ...(live ? [["pane_dead", "0"]] : []),
    ];
    return identity
      .map(([key, value]) => `#{==:#{${key}},${value}}`)
      .reduce((left, right) => `#{&&:${left},${right}}`);
  }

  /** Check identity immediately before one native operation, without a shell. */
  private async runOwned(
    session: TmuxAgentSession,
    command: string,
    live = false,
  ): Promise<string> {
    const missingSession = generateSecureId("flywheel_guard_rejected", 24);
    const result = await this.runTmux([
      "if-shell",
      "-F",
      "-t",
      session.paneId,
      this.ownershipCondition(session, live),
      command,
      `has-session -t =${missingSession}`,
    ]);
    // A complete zero exit status acknowledges the selected native operation.
    // if-shell itself succeeds when false, so its alternate branch performs a
    // read-only has-session lookup of a fresh unguessable name we never created.
    // That branch exits nonzero even if stderr is lost. No success display is
    // allowed between the identity check and the action (user hooks may run),
    // or after kill-pane removes the server's final pane/context.
    if (result.exitCode !== 0 && result.stderr.includes(missingSession)) {
      throw new Error(
        "tmux pane identity changed; native operation was withheld",
      );
    }
    this.checkResult(result);
    return result.stdout;
  }

  private async readSnapshot(
    session: TmuxAgentSession,
    lines = Math.min(this.historyLimit, 1000),
  ) {
    const metadata = await this.runOwned(
      session,
      `display-message -p -t ${session.paneId} '#{pane_dead}\t#{pane_dead_status}\t#{pane_dead_signal}'`,
    );
    const status = metadata.replace(/\n$/, "").split("\t");
    if (status.length !== 3 || !["0", "1"].includes(status[0] ?? "")) {
      throw new Error("tmux returned invalid pane lifecycle metadata");
    }
    const exitCode =
      status[1] && /^\d+$/.test(status[1]) ? Number(status[1]) : undefined;
    const output = await this.runOwned(
      session,
      `capture-pane -p -J -S -${lines} -t ${session.paneId}`,
    );
    return {
      dead: status[0] === "1",
      exitCode,
      output,
    };
  }

  private async isPaneAbsent(session: TmuxAgentSession): Promise<boolean> {
    const result = await this.runTmux([
      "display-message",
      "-p",
      "#{pid}",
      ";",
      "list-panes",
      "-a",
      "-F",
      IDENTITY_FORMAT,
    ]);
    this.checkResult(result);
    const [serverPid, ...panes] = result.stdout.trimEnd().split("\n");
    if (serverPid !== session.serverPid) {
      throw new Error(
        "tmux server identity changed; original pane exit is unconfirmed",
      );
    }
    for (const pane of panes) {
      const fields = pane.split("\t");
      if (
        fields.length !== 5 ||
        fields[0] !== serverPid ||
        !/^%\d+$/.test(fields[3] ?? "")
      ) {
        throw new Error("tmux returned an incomplete pane inventory");
      }
      // A moved or respawned pane is not permission to control its replacement.
      // Preserve the binding for operator reconciliation in either case.
      if (fields[3] === session.paneId) return false;
    }
    return true;
  }

  private async runControl<T>(
    session: TmuxAgentSession,
    operation: () => Promise<T>,
  ): Promise<T> {
    if (session.inFlight)
      throw new Error("A tmux control operation is already in progress");
    session.generation++;
    const promise = Promise.resolve().then(operation);
    session.inFlight = promise;
    try {
      return await promise;
    } finally {
      if (session.inFlight === promise) delete session.inFlight;
      session.generation++;
    }
  }

  private startOutputPolling(agentId: string): void {
    const session = this.sessions.get(agentId);
    if (
      !session ||
      session.captureInterval ||
      session.terminating ||
      session.monitorFailed
    )
      return;
    session.captureInterval = setInterval(() => {
      void this.captureOutput(agentId, session);
    }, this.captureIntervalMs);
  }

  private stopOutputPolling(session: TmuxAgentSession): void {
    if (session.captureInterval) clearInterval(session.captureInterval);
    session.captureInterval = undefined;
  }

  private failMonitor(
    agentId: string,
    session: TmuxAgentSession,
    error: unknown,
  ): void {
    this.stopOutputPolling(session);
    session.monitorFailed = true;
    session.generation++;
    this.updateState(agentId, { activityState: "error" });
    this.emitEvent(agentId, {
      type: "error",
      agentId,
      timestamp: new Date(),
      error: error instanceof Error ? error : new Error(String(error)),
      recoverable: true,
    });
  }

  /**
   * Quote a string for safe use in shell commands.
   * Uses single quotes and escapes any embedded single quotes.
   */
  private shellQuote(str: string): string {
    // Always quote, including a single empty argument and a trailing semicolon.
    return `'${str.replace(/'/g, "'\\''")}'`;
  }

  /**
   * Capture output from tmux session and emit events for new content.
   */
  private async captureOutput(
    agentId: string,
    session: TmuxAgentSession,
  ): Promise<void> {
    if (
      session.polling ||
      session.inFlight ||
      session.terminating ||
      session.monitorFailed ||
      this.sessions.get(agentId) !== session
    )
      return;
    session.polling = true;
    const generation = session.generation;
    const isCurrent = () =>
      session.generation === generation &&
      this.sessions.get(agentId) === session;
    try {
      const snapshot = await this.readSnapshot(session);
      if (!isCurrent()) return;
      session.consecutiveErrors = 0;
      this.processOutput(agentId, session, snapshot.output);
      if (snapshot.dead) {
        await this.doTerminate(agentId, false);
        this.finishExitedAgent(agentId, snapshot.exitCode);
      }
    } catch (error) {
      if (!isCurrent()) return;
      // A healthy server inventory can prove an externally removed pane gone.
      const absent = await this.isPaneAbsent(session).catch(() => false);
      if (!isCurrent()) return;
      if (absent) {
        this.stopOutputPolling(session);
        this.sessions.delete(agentId);
        this.finishExitedAgent(agentId);
        return;
      }
      session.consecutiveErrors++;
      if (session.consecutiveErrors >= this.maxConsecutivePollErrors)
        this.failMonitor(agentId, session, error);
    } finally {
      session.polling = false;
    }
  }

  private processOutput(
    agentId: string,
    session: TmuxAgentSession,
    output: string,
  ): void {
    const lines = output.split("\n");
    while (lines.length > 0 && !lines.at(-1)?.trim()) lines.pop();
    const previous = session.previousLines;
    if (
      lines.length === previous.length &&
      lines.every((line, index) => line === previous[index])
    )
      return;
    // Find suffix/prefix overlap, including equal-sized windows that scrolled.
    // A prefix-function computes it in linear time even for repeated lines.
    const combined: (string | undefined)[] = [...lines, undefined, ...previous];
    const prefix = new Array<number>(combined.length).fill(0);
    for (let index = 1; index < combined.length; index++) {
      let length = prefix[index - 1] ?? 0;
      while (length > 0 && combined[index] !== combined[length])
        length = prefix[length - 1] ?? 0;
      if (combined[index] === combined[length]) length++;
      prefix[index] = length;
    }
    const overlap = Math.min(lines.length, prefix.at(-1) ?? 0);
    for (const line of lines.slice(overlap)) {
      if (line.trim())
        this.addOutput(agentId, {
          timestamp: new Date(),
          type: "text",
          content: line,
        });
    }
    session.previousLines = lines;
    this.detectActivityState(agentId, lines.join("\n"));
  }

  private finishExitedAgent(agentId: string, exitCode?: number): void {
    this.emitEvent(agentId, {
      type: "terminated",
      agentId,
      timestamp: new Date(),
      reason: exitCode === 0 ? "normal" : "error",
      exitCode,
    });
    const state = this.agents.get(agentId);
    if (state?.stallCheckInterval) clearInterval(state.stallCheckInterval);
    state?.eventSubscribers.clear();
    this.agents.delete(agentId);
  }

  /**
   * Detect activity state from terminal output using NTM-based pattern matching.
   * This uses comprehensive patterns to accurately detect agent work state.
   *
   * Key principle: NEVER interrupt agents doing useful work.
   */
  private detectActivityState(agentId: string, output: string): void {
    const session = this.sessions.get(agentId);
    if (!session) return;

    // Use the last 50 lines for analysis (more context than before)
    const lines = output.split("\n");
    const recentOutput = lines.slice(-50).join("\n");

    // Detect agent type from config or binary
    const agentType = session.config.provider || this.agentBinary;

    // Use NTM-based work detection patterns
    const detection = detectWorkState(recentOutput, agentType);

    // Only update state if we have reasonable confidence
    if (detection.confidence > 0.3) {
      const currentState = this.agents.get(agentId)?.activityState;

      // Avoid unnecessary state updates
      if (currentState !== detection.activityState) {
        this.updateState(agentId, { activityState: detection.activityState });

        // Log state change with detection details for debugging
        logDriver("debug", this.driverType, "activity_state_detected", {
          agentId,
          previousState: currentState,
          newState: detection.activityState,
          confidence: detection.confidence,
          isWorking: detection.isWorking,
          isIdle: detection.isIdle,
          matchedPatterns: detection.matchedPatterns,
        });
      }
    }

    // Emit context warning if context is running low
    if (
      detection.isContextLow &&
      detection.contextRemainingPercent !== undefined
    ) {
      const level =
        detection.contextRemainingPercent < 10
          ? "emergency"
          : detection.contextRemainingPercent < 20
            ? "critical"
            : "warning";

      this.emitEvent(agentId, {
        type: "context_warning",
        agentId,
        timestamp: new Date(),
        level,
        usagePercent: 100 - detection.contextRemainingPercent,
        suggestion:
          level === "emergency"
            ? "Context nearly exhausted. Start new conversation."
            : "Consider summarizing context soon.",
      });
    }
  }
}

/**
 * Factory function to create a Tmux driver.
 */
export async function createTmuxDriver(
  options?: TmuxDriverOptions,
): Promise<TmuxDriver> {
  const config = createDriverOptions("tmux", options);
  const driver = new TmuxDriver(config, options);

  // Verify health
  if (!(await driver.isHealthy())) {
    logDriver("warn", "tmux", "driver_unhealthy", {
      reason: "tmux_binary_unavailable",
    });
  }

  return driver;
}
