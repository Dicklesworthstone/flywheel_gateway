/** ACP v1 client: newline-delimited JSON-RPC over an adapter's stdio. */

import { isAbsolute } from "node:path";
import { type Subprocess, spawn } from "bun";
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
  type AgentAccountBinding,
  AgentBusyError,
  type AgentConfig,
  PartialAgentSpawnError,
  type SendResult,
  type SpawnResult,
} from "../types";

type JsonObject = Record<string, unknown>;
type RpcId = string | number;

export interface AcpPermissionRequest {
  agent: AgentConfig;
  toolCall: JsonObject;
  signal: AbortSignal;
}

export interface AcpDriverOptions extends DriverOptions {
  /** Installed ACP adapter, not a provider's ordinary terminal CLI. */
  agentBinary?: string;
  /** Arguments are passed literally; cwd/model are negotiated through ACP. */
  agentArgs?: string[];
  agentEnv?: Record<string, string>;
  /** Provider implemented by this configured adapter. */
  provider?: AgentConfig["provider"];
  /** Deadline for initialization and model selection (default: 30 seconds). */
  rpcTimeoutMs?: number;
  /** Deadline for a complete prompt, including approvals (default: 30 minutes). */
  promptTimeoutMs?: number;
  cancellationTimeoutMs?: number;
  outputDrainTimeoutMs?: number;
  maxFrameBytes?: number;
  /** Explicit advertised authentication method; no login flow is inferred. */
  authMethodId?: string;
  /**
   * Trusted host contract: this adapter reads existing credentials exclusively
   * from the isolated child environment. No protocol login flow is permitted.
   * The result is private launch data, never agent state or an ACP payload.
   */
  resolveAccountEnvironment?: (
    binding: AgentAccountBinding,
  ) => Promise<{ set: Record<string, string>; unset: string[] }>;
  authorizeTool?: (
    request: AcpPermissionRequest,
  ) => Promise<{ allowed: boolean; reason?: string }>;
}

interface PendingRequest {
  method: string;
  resolve: (value: JsonObject) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ToolState {
  details: JsonObject;
  startedAt: number;
  completed: boolean;
}

interface AcpSession {
  config: AgentConfig;
  process: Subprocess<"pipe", "pipe", "pipe">;
  sessionId?: string;
  nextId: number;
  pending: Map<RpcId, PendingRequest>;
  permissions: Map<RpcId, { cancel: () => void }>;
  tools: Map<string, ToolState>;
  turn: Promise<void> | undefined;
  turnController: AbortController | undefined;
  turnBytes: number;
  firstPrompt: boolean;
  ready: boolean;
  closing: boolean;
  termination: Promise<void> | undefined;
  failure: Error | undefined;
  outputDrained: Promise<void>;
  exited: Promise<void>;
}

function object(value: unknown, label: string): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Invalid ACP ${label}`);
  }
  return value as JsonObject;
}

function string(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Invalid ACP ${label}`);
  }
  return value;
}

function positive(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive safe integer`);
  }
  return value;
}

const STOP_REASONS = new Set([
  "end_turn",
  "max_tokens",
  "max_turn_requests",
  "refusal",
  "cancelled",
]);
const MAX_TURN_BYTES = 16 * 1024 * 1024;
const MAX_TOOLS = 1024;
const MAX_PERMISSIONS = 32;

// An adapter's configured env must not reintroduce ambient provider credentials
// or redirect the selected profile to another home/configuration directory.
const ACCOUNT_ENVIRONMENT_PREFIX =
  /^(?:ANTHROPIC_|CLAUDE_|CODEX_|OPENAI_|GEMINI_|GOOGLE_|CLOUDSDK_)/;
const ACCOUNT_HOME_VARIABLES = new Set([
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
]);

/**
 * The adapter owns tools and its transcript. ACP context occupancy is not
 * billable input/output usage, and session/load is not checkpoint rewind.
 */
export class AcpDriver extends BaseDriver {
  private readonly options: AcpDriverOptions;
  private readonly agentBinary: string;
  private readonly agentArgs: string[];
  private readonly provider: AgentConfig["provider"];
  private readonly rpcTimeoutMs: number;
  private readonly promptTimeoutMs: number;
  private readonly cancellationTimeoutMs: number;
  private readonly outputDrainTimeoutMs: number;
  private readonly maxFrameBytes: number;
  private readonly resolveAccountEnvironment: AcpDriverOptions["resolveAccountEnvironment"];
  private readonly sessions = new Map<string, AcpSession>();

  constructor(config: BaseDriverConfig, options: AcpDriverOptions = {}) {
    super({
      ...config,
      capabilities: {
        ...config.capabilities,
        accountIsolation:
          typeof options.resolveAccountEnvironment === "function",
        checkpoint: false,
        usageAccounting: false,
        diffRendering: false,
      },
    });
    if (options.resolveAccountEnvironment && options.authMethodId) {
      throw new Error(
        "Isolated ACP accounts require existing credentials without an authentication flow",
      );
    }
    this.options = {
      ...options,
      ...(options.agentEnv && { agentEnv: { ...options.agentEnv } }),
    };
    this.resolveAccountEnvironment = options.resolveAccountEnvironment;
    this.agentBinary = options.agentBinary ?? "claude-agent-acp";
    this.agentArgs = [...(options.agentArgs ?? [])];
    this.provider = options.provider ?? "claude";
    this.rpcTimeoutMs = positive(
      options.rpcTimeoutMs ?? 30_000,
      "rpcTimeoutMs",
    );
    this.promptTimeoutMs = positive(
      options.promptTimeoutMs ?? 1_800_000,
      "promptTimeoutMs",
    );
    this.cancellationTimeoutMs = positive(
      options.cancellationTimeoutMs ?? 5_000,
      "cancellationTimeoutMs",
    );
    this.outputDrainTimeoutMs = positive(
      options.outputDrainTimeoutMs ?? 5_000,
      "outputDrainTimeoutMs",
    );
    this.maxFrameBytes = positive(
      options.maxFrameBytes ?? 1024 * 1024,
      "maxFrameBytes",
    );
  }

  protected async doHealthCheck(): Promise<boolean> {
    let session: AcpSession | undefined;
    try {
      // A binary's --version does not establish ACP support. Negotiate the real
      // protocol without creating a conversation or issuing a paid prompt.
      session = this.open({
        id: generateSecureId("acp_probe"),
        provider: this.provider,
        model: "probe",
        workingDirectory: process.cwd(),
      });
      await this.initialize(session);
      return !session.failure;
    } catch {
      return false;
    } finally {
      if (session) await this.close(session, true).catch(() => {});
    }
  }

  /** Probe this account's adapter without using the ambient health cache. */
  async isAccountHealthy(binding: AgentAccountBinding): Promise<boolean> {
    let session: AcpSession | undefined;
    let healthy = false;
    try {
      const environment = await this.getAccountEnvironment(binding);
      session = this.open(
        {
          id: generateSecureId("acp_account_probe"),
          ...binding,
          model: "probe",
          workingDirectory: process.cwd(),
        },
        environment,
      );
      await this.initialize(session);
      healthy = !session.failure && session.process.exitCode === null;
    } catch {
      // Resolver/adapter errors may contain private paths or credentials.
      healthy = false;
    } finally {
      if (session) {
        try {
          await this.close(session, true);
        } catch {
          healthy = false;
        }
      }
    }
    return healthy;
  }

  private async getAccountEnvironment(
    binding: AgentAccountBinding,
  ): Promise<Record<string, string | undefined>> {
    if (
      typeof this.resolveAccountEnvironment !== "function" ||
      binding.provider !== this.provider ||
      typeof binding.accountId !== "string" ||
      !binding.accountId.trim() ||
      typeof binding.workspaceId !== "string" ||
      !binding.workspaceId.trim()
    ) {
      throw new Error(
        "Account-bound ACP execution requires an opted-in adapter and an explicit matching workspace and provider",
      );
    }
    let changes: Awaited<
      ReturnType<NonNullable<AcpDriverOptions["resolveAccountEnvironment"]>>
    >;
    try {
      changes = await this.resolveAccountEnvironment({ ...binding });
    } catch {
      throw new Error(
        "The selected isolated ACP account could not be verified",
      );
    }
    const validName = (name: unknown): name is string =>
      typeof name === "string" &&
      /^[A-Za-z_][A-Za-z0-9_]{0,199}$/.test(name) &&
      !["__proto__", "constructor", "prototype"].includes(name);
    const requiredPaths =
      this.provider === "claude"
        ? ["HOME", "XDG_CONFIG_HOME", "CLAUDE_CONFIG_DIR"]
        : this.provider === "codex"
          ? ["HOME", "CODEX_HOME"]
          : ["HOME"];
    if (
      !changes ||
      typeof changes.set !== "object" ||
      changes.set === null ||
      Array.isArray(changes.set) ||
      Object.keys(changes.set).length > 200 ||
      !Array.isArray(changes.unset) ||
      changes.unset.length > 200 ||
      !changes.unset.every(validName) ||
      !Object.entries(changes.set).every(
        ([name, value]) =>
          validName(name) &&
          typeof value === "string" &&
          value.length <= 65536 &&
          !value.includes("\0"),
      ) ||
      !requiredPaths.every((name) => {
        const value = changes.set[name];
        return typeof value === "string" && isAbsolute(value);
      }) ||
      JSON.stringify(changes).length > 262144
    ) {
      throw new Error(
        "ACP account resolver returned an invalid isolated environment",
      );
    }
    const environment: Record<string, string | undefined> = {
      ...Bun.env,
      ...this.options.agentEnv,
    };
    for (const name of Object.keys(environment)) {
      const normalized = name.toUpperCase();
      if (
        ACCOUNT_HOME_VARIABLES.has(normalized) ||
        ACCOUNT_ENVIRONMENT_PREFIX.test(normalized)
      )
        delete environment[name];
    }
    for (const name of changes.unset) delete environment[name];
    for (const [name, value] of Object.entries(changes.set))
      environment[name] = value;
    return environment;
  }

  override async spawn(config: AgentConfig): Promise<SpawnResult> {
    const result = await super.spawn(config);
    const session = this.sessions.get(result.agent.id);
    // The child can exit between doSpawn's final check and BaseDriver's
    // admission. Never publish that stale result or touch a replacement owner.
    if (!session || session.config !== result.agent.config) {
      throw new Error("ACP adapter exited during session setup");
    }
    if (session.failure || session.process.exitCode !== null) {
      const error =
        session.failure ?? new Error("ACP adapter exited during session setup");
      this.updateState(result.agent.id, { activityState: "error" });
      try {
        await this.terminate(result.agent.id, false);
      } catch {
        throw new PartialAgentSpawnError(
          { ...result.agent, activityState: "error" },
          error,
        );
      }
      throw error;
    }
    return result;
  }

  protected async doSpawn(config: AgentConfig): Promise<Agent> {
    if (config.provider !== this.provider) {
      throw new Error(`Configured ACP adapter only supports ${this.provider}`);
    }
    if (!isAbsolute(config.workingDirectory)) {
      throw new Error("ACP requires an absolute working directory");
    }
    if (this.sessions.has(config.id)) {
      throw new Error(`Agent with ID ${config.id} already exists`);
    }
    if (this.sessions.size >= this.config.maxConcurrentAgents) {
      throw new Error(`Driver ${this.driverId} at capacity`);
    }
    if (
      config.providerOptions?.["conversationHistory"] !== undefined ||
      config.providerOptions?.["toolState"] !== undefined
    ) {
      throw new Error("ACP cannot import or rewind portable checkpoints");
    }
    const environment =
      config.accountId !== undefined
        ? await this.getAccountEnvironment({
            accountId: config.accountId,
            workspaceId: config.workspaceId ?? "",
            provider: config.provider,
          })
        : undefined;
    const session = this.open(config, environment);
    this.sessions.set(config.id, session);
    try {
      const initialized = await this.initialize(session);
      if (this.options.authMethodId) {
        const methods = initialized["authMethods"];
        if (
          !Array.isArray(methods) ||
          !methods.some(
            (method) =>
              object(method, "auth method")["id"] === this.options.authMethodId,
          )
        ) {
          throw new Error(
            "Configured ACP authentication method is not advertised",
          );
        }
        await this.call(session, "authenticate", {
          methodId: this.options.authMethodId,
        });
      }
      const created = await this.call(session, "session/new", {
        cwd: config.workingDirectory,
        mcpServers: [],
      });
      session.sessionId = string(created["sessionId"], "session ID");
      await this.selectModel(session, created);
      if (session.failure || session.process.exitCode !== null) {
        throw (
          session.failure ??
          new Error("ACP adapter exited during session setup")
        );
      }
      session.ready = true;
      logDriver("info", "acp", "session_created", { agentId: config.id });
      return this.newAgent(config, "idle");
    } catch (error) {
      try {
        await this.close(session, false);
      } catch {
        // An exit/drain timeout is not proof that every owned resource closed.
        // Retain the exact process handle and its capacity for a stop retry.
        const retained = this.newAgent(config, "error");
        this.agents.set(config.id, {
          ...retained,
          outputBuffer: [],
          eventSubscribers: new Set(),
        });
        throw new PartialAgentSpawnError(retained, error);
      }
      this.sessions.delete(config.id);
      throw error;
    }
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
      tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      contextHealth: "healthy",
      startedAt: now,
      lastActivityAt: now,
    };
  }

  override async send(agentId: string, message: string): Promise<SendResult> {
    const session = this.requireSession(agentId);
    if (session.termination) throw new Error("ACP session is terminating");
    // BaseDriver also permits waiting_input/stalled. A live ACP turn owns the
    // session until its response, even while waiting for a human decision.
    if (session.turn) {
      throw new AgentBusyError(agentId, "Previous ACP prompt has not settled");
    }
    return super.send(agentId, message);
  }

  protected async doSend(
    agentId: string,
    message: string,
  ): Promise<SendResult> {
    const session = this.requireSession(agentId);
    if (session.turn) throw new Error("Previous ACP prompt has not settled");
    const prompt = [];
    if (session.firstPrompt && session.config.systemPrompt) {
      // ACP has no standard system-message injection. Send operator instructions
      // as explicit user context, preserving the adapter's own system policy.
      prompt.push({
        type: "text",
        text: `Session instructions supplied by the operator:\n${session.config.systemPrompt}`,
      });
    }
    prompt.push({ type: "text", text: message });
    const params = { sessionId: session.sessionId, prompt };
    this.checkFrameSize(JSON.stringify(params));
    session.tools.clear();
    session.turnBytes = 0;
    const controller = new AbortController();
    session.turnController = controller;
    let stopReason: string | undefined;
    const pending = this.call(
      session,
      "session/prompt",
      params,
      this.promptTimeoutMs,
    );
    session.firstPrompt = false;
    const turn = pending
      .then((result) => {
        stopReason = string(result["stopReason"], "prompt stop reason");
        if (!STOP_REASONS.has(stopReason)) {
          throw new Error("Unknown ACP prompt stop reason");
        }
      })
      .catch((error: unknown) => {
        if (!session.closing) this.fail(session, error);
      })
      .finally(() => {
        const interrupted = controller.signal.aborted;
        this.cancelPermissions(session);
        session.turnController = undefined;
        if (session.turn === turn) session.turn = undefined;
        if (session.closing || session.failure || interrupted || !stopReason) {
          // BaseDriver.interrupt publishes the interrupt before returning idle.
          // Publishing idle here first would let pipeline consumers report success.
          return;
        }
        if (stopReason !== "end_turn") {
          // A valid response can still be an unsuccessful task. Retain its
          // diagnostic and interrupt consumers without failing the live session.
          this.addOutput(agentId, {
            timestamp: new Date(),
            type: "error",
            content: `ACP prompt stopped before completing: ${stopReason}`,
            metadata: {
              code: `ACP_PROMPT_${stopReason.toUpperCase()}`,
              acpStopReason: stopReason,
            },
          });
          this.emitEvent(agentId, {
            type: "interrupt",
            agentId,
            timestamp: new Date(),
            reason: stopReason === "max_tokens" ? "context_limit" : "system",
          });
        }
        // The response, not an output chunk or cancellation request, ends a turn.
        this.updateState(agentId, { activityState: "idle" });
      });
    session.turn = turn;
    return { messageId: generateSecureId("msg"), queued: false };
  }

  protected async doInterrupt(agentId: string): Promise<void> {
    const session = this.requireSession(agentId);
    const turn = session.turn;
    if (!turn) return;
    this.cancelPermissions(session);
    try {
      await this.write(session, {
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: session.sessionId },
      });
      await this.withDeadline(
        turn,
        this.cancellationTimeoutMs,
        "ACP cancellation did not settle",
      );
    } catch (error) {
      this.fail(session, error);
      throw error;
    }
    if (session.failure) throw session.failure;
  }

  override terminate(agentId: string, graceful = true): Promise<void> {
    const session = this.sessions.get(agentId);
    if (!session || !this.agents.has(agentId)) {
      return Promise.reject(new Error(`Agent not found: ${agentId}`));
    }
    if (session.termination) return session.termination;
    // Reserve the stop before yielding. Every caller joins one cancellation,
    // teardown and terminal event; a rejected stop remains retryable.
    const termination = Promise.resolve()
      .then(async () => {
        await this.doTerminate(agentId, graceful);
        this.releaseSession(session, "user_requested");
      })
      .finally(() => {
        if (session.termination === termination)
          session.termination = undefined;
      });
    session.termination = termination;
    return termination;
  }

  protected async doTerminate(
    agentId: string,
    graceful: boolean,
  ): Promise<void> {
    const session = this.sessions.get(agentId);
    if (!session) return;
    if (
      graceful &&
      session.turn &&
      !session.failure &&
      session.process.exitCode === null
    ) {
      // Give the adapter a chance to cancel its own tools before stopping the
      // transport. A failed cancellation is followed by forced teardown below.
      await this.doInterrupt(agentId).catch(() => {});
    }
    await this.close(session, graceful);
  }

  private releaseSession(
    session: AcpSession,
    reason: "error" | "user_requested",
    exitCode?: number,
  ): void {
    const agentId = session.config.id;
    if (this.sessions.get(agentId) !== session) return;
    const state = this.agents.get(agentId);
    // A setup failure is settled by doSpawn or the admission check, before
    // any caller has received a managed agent that could be terminated.
    if (!state) return;
    session.closing = true;
    if (state.stallCheckInterval) clearInterval(state.stallCheckInterval);
    this.emitEvent(agentId, {
      type: "terminated",
      agentId,
      timestamp: new Date(),
      reason,
      exitCode,
    });
    state.eventSubscribers.clear();
    if (this.agents.get(agentId) === state) this.agents.delete(agentId);
    if (this.sessions.get(agentId) === session) this.sessions.delete(agentId);
  }

  private requireSession(agentId: string): AcpSession {
    const session = this.sessions.get(agentId);
    if (!session) throw new Error(`ACP session not found: ${agentId}`);
    if (session.failure) throw session.failure;
    if (session.closing || session.process.exitCode !== null) {
      throw new Error("ACP adapter is not running");
    }
    return session;
  }

  private open(
    config: AgentConfig,
    environment?: Record<string, string | undefined>,
  ): AcpSession {
    const process = spawn([this.agentBinary, ...this.agentArgs], {
      cwd: config.workingDirectory,
      env: environment ?? { ...Bun.env, ...this.options.agentEnv },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const session: AcpSession = {
      config,
      process,
      nextId: 0,
      pending: new Map(),
      permissions: new Map(),
      tools: new Map(),
      turn: undefined,
      turnController: undefined,
      turnBytes: 0,
      firstPrompt: true,
      ready: false,
      closing: false,
      termination: undefined,
      failure: undefined,
      outputDrained: Promise.resolve(),
      exited: Promise.resolve(),
    };
    const output = this.readOutput(session);
    const stderr = this.drain(process.stderr).catch((error: unknown) =>
      this.fail(session, error),
    );
    session.outputDrained = Promise.all([output, stderr]).then(() => {});
    session.exited = process.exited
      .then(async (exitCode) => {
        try {
          await this.withDeadline(
            session.outputDrained,
            this.outputDrainTimeoutMs,
            "ACP output pipes did not close after exit",
          );
        } catch (error) {
          this.fail(session, error);
          // A descendant can still own the pipes after the adapter exits.
          // Keep the failed session visible until drain or an explicit retry.
          await session.outputDrained;
        }
        if (!session.closing && !session.termination) {
          this.fail(
            session,
            new Error(`ACP adapter exited with code ${exitCode}`),
          );
          await session.turn;
          if (!session.closing && !session.termination) {
            this.releaseSession(session, "error", exitCode);
          }
        }
      })
      .catch((error: unknown) => this.fail(session, error));
    return session;
  }

  private async initialize(session: AcpSession): Promise<JsonObject> {
    const result = await this.call(session, "initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: "flywheel_gateway", version: "0.1.0" },
    });
    if (result["protocolVersion"] !== 1) {
      throw new Error(
        `Unsupported ACP protocol version: ${String(result["protocolVersion"])}`,
      );
    }
    return result;
  }

  private modelOption(result: JsonObject): JsonObject | undefined {
    const options = result["configOptions"];
    if (!Array.isArray(options)) return undefined;
    return options
      .map((entry) => object(entry, "config option"))
      .find(
        (entry) => entry["category"] === "model" && entry["type"] === "select",
      );
  }

  private async selectModel(
    session: AcpSession,
    created: JsonObject,
  ): Promise<void> {
    const model = session.config.model;
    const option = this.modelOption(created);
    if (!option) {
      throw new Error(
        "ACP adapter does not advertise a model configuration option",
      );
    }
    if (option["currentValue"] === model) return;
    const entries = option["options"];
    const values = Array.isArray(entries)
      ? entries.flatMap((entry) => {
          const item = object(entry, "model choice");
          return Array.isArray(item["options"]) ? item["options"] : [item];
        })
      : [];
    if (
      !values.some((entry) => object(entry, "model value")["value"] === model)
    ) {
      throw new Error(
        `Requested model is not advertised by the ACP adapter: ${model}`,
      );
    }
    const response = await this.call(session, "session/set_config_option", {
      sessionId: session.sessionId,
      configId: string(option["id"], "model config ID"),
      value: model,
    });
    if (this.modelOption(response)?.["currentValue"] !== model) {
      throw new Error("ACP adapter did not confirm the requested model");
    }
  }

  private call(
    session: AcpSession,
    method: string,
    params: JsonObject,
    timeoutMs = this.rpcTimeoutMs,
  ): Promise<JsonObject> {
    if (session.failure) return Promise.reject(session.failure);
    const id = ++session.nextId;
    return new Promise<JsonObject>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.fail(session, new Error(`ACP ${method} timed out`));
      }, timeoutMs);
      session.pending.set(id, { method, resolve, reject, timer });
      this.write(session, { jsonrpc: "2.0", id, method, params }).catch(
        (error: unknown) => this.fail(session, error),
      );
    });
  }

  private checkFrameSize(frame: string): void {
    if (Buffer.byteLength(frame) > this.maxFrameBytes) {
      throw new Error("ACP frame exceeds the configured size limit");
    }
  }

  private async write(session: AcpSession, frame: JsonObject): Promise<void> {
    if (session.failure) throw session.failure;
    if (session.process.exitCode !== null)
      throw new Error("ACP adapter has exited");
    const line = JSON.stringify(frame);
    this.checkFrameSize(line);
    session.process.stdin.write(`${line}\n`);
    await session.process.stdin.flush();
  }

  private async readOutput(session: AcpSession): Promise<void> {
    const reader = session.process.stdout.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let buffered = "";
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const parts = decoder.decode(value, { stream: true }).split("\n");
        for (let i = 0; i < parts.length; i++) {
          buffered += parts[i] ?? "";
          this.checkFrameSize(buffered);
          if (i < parts.length - 1) {
            if (buffered.trim()) this.receive(session, JSON.parse(buffered));
            buffered = "";
          }
        }
      }
      buffered += decoder.decode();
      if (buffered.trim()) throw new Error("Truncated ACP JSON-RPC frame");
      if (!session.closing)
        this.fail(session, new Error("ACP output stream closed"));
    } catch (error) {
      this.fail(session, error);
    } finally {
      reader.releaseLock();
    }
  }

  private async drain(stream: ReadableStream<Uint8Array>): Promise<void> {
    const reader = stream.getReader();
    try {
      while (!(await reader.read()).done) {
        /* Drain diagnostics without retaining credentials or unbounded logs. */
      }
    } finally {
      reader.releaseLock();
    }
  }

  private receive(session: AcpSession, value: unknown): void {
    const frame = object(value, "JSON-RPC message");
    if (frame["jsonrpc"] !== "2.0")
      throw new Error("Invalid ACP JSON-RPC version");
    const id = frame["id"];
    const hasId =
      typeof id === "string" ||
      (typeof id === "number" && Number.isSafeInteger(id));
    if (typeof frame["method"] === "string") {
      if ("id" in frame && !hasId) throw new Error("Invalid ACP request ID");
      if (hasId) {
        this.handleRequest(session, id, frame["method"], frame["params"]).catch(
          (error: unknown) => this.fail(session, error),
        );
      } else if (frame["method"] === "session/update") {
        this.update(session, object(frame["params"], "session update params"));
      }
      return;
    }
    if (!hasId) throw new Error("Invalid ACP response ID");
    const pending = session.pending.get(id);
    if (!pending)
      throw new Error("ACP response does not match a pending request");
    if ("result" in frame === "error" in frame) {
      throw new Error("ACP response must contain exactly one result or error");
    }
    if ("error" in frame) {
      const error = object(frame["error"], "JSON-RPC error");
      const message = string(error["message"], "error message");
      session.pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(
        new Error(`ACP request failed (${String(error["code"])}): ${message}`),
      );
    } else {
      const result = object(frame["result"], "result");
      // A notification can follow the response in the same pipe read, before
      // Promise continuations run. Bind its session ID before dispatching it.
      if (pending.method === "session/new") {
        session.sessionId = string(result["sessionId"], "session ID");
      }
      session.pending.delete(id);
      clearTimeout(pending.timer);
      pending.resolve(result);
    }
  }

  private async handleRequest(
    session: AcpSession,
    id: RpcId,
    method: string,
    params: unknown,
  ): Promise<void> {
    if (method !== "session/request_permission") {
      await this.write(session, {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: "Client method is not supported" },
      });
      return;
    }
    const data = object(params, "permission params");
    if (
      data["sessionId"] !== session.sessionId ||
      !session.turn ||
      session.closing ||
      session.turnController?.signal.aborted
    ) {
      await this.write(session, {
        jsonrpc: "2.0",
        id,
        result: { outcome: { outcome: "cancelled" } },
      });
      return;
    }
    if (
      session.permissions.has(id) ||
      session.permissions.size >= MAX_PERMISSIONS
    ) {
      throw new Error("Duplicate or excessive ACP permission requests");
    }
    const toolCall = object(data["toolCall"], "permission tool call");
    const toolId = string(toolCall["toolCallId"], "permission tool ID");
    const details = { ...session.tools.get(toolId)?.details, ...toolCall };
    const choices = data["options"];
    if (!Array.isArray(choices))
      throw new Error("Invalid ACP permission options");
    const options = choices.map((entry) => object(entry, "permission option"));
    const allowOnce = options.find((entry) => entry["kind"] === "allow_once");
    const rejectOnce = options.find((entry) => entry["kind"] === "reject_once");
    const controller = new AbortController();
    let resolveCancellation: ((value: { allowed: false }) => void) | undefined;
    const cancelled = new Promise<{ allowed: false }>((resolve) => {
      resolveCancellation = resolve;
    });
    session.permissions.set(id, {
      cancel: () => {
        controller.abort();
        resolveCancellation?.({ allowed: false });
      },
    });
    this.updateState(session.config.id, { activityState: "waiting_input" });
    try {
      const decision = await Promise.race([
        Promise.resolve()
          .then(
            () =>
              this.options.authorizeTool?.({
                agent: session.config,
                toolCall: details,
                signal: controller.signal,
              }) ?? { allowed: false },
          )
          .catch(() => ({ allowed: false })),
        cancelled,
      ]);
      const selected = decision.allowed ? allowOnce : rejectOnce;
      const outcome =
        !controller.signal.aborted && selected
          ? {
              outcome: "selected",
              optionId: string(selected["optionId"], "permission option ID"),
            }
          : { outcome: "cancelled" };
      if (
        !session.closing &&
        !session.failure &&
        session.process.exitCode === null
      ) {
        await this.write(session, { jsonrpc: "2.0", id, result: { outcome } });
      }
    } finally {
      session.permissions.delete(id);
      if (
        !session.closing &&
        !session.failure &&
        !controller.signal.aborted &&
        !session.turnController?.signal.aborted &&
        session.turn !== undefined &&
        session.permissions.size === 0
      ) {
        this.updateState(session.config.id, { activityState: "thinking" });
      }
    }
  }

  private update(session: AcpSession, params: JsonObject): void {
    if (params["sessionId"] !== session.sessionId) {
      throw new Error("ACP update belongs to another session");
    }
    const update = object(params["update"], "session update");
    const kind = string(update["sessionUpdate"], "session update type");
    const agentId = session.config.id;
    if (kind === "usage_update") {
      const used = update["used"];
      const size = update["size"];
      if (
        typeof used !== "number" ||
        !Number.isSafeInteger(used) ||
        used < 0 ||
        typeof size !== "number" ||
        !Number.isSafeInteger(size) ||
        size <= 0
      ) {
        throw new Error("Invalid ACP context usage");
      }
      this.updateState(agentId, {
        config: {
          ...session.config,
          maxTokens: session.config.maxTokens ?? size,
        },
      });
      this.setContextUsage(agentId, { tokens: used, estimated: false });
      return;
    }
    if (kind === "config_option_update") {
      const option = this.modelOption(update);
      if (
        session.ready &&
        option &&
        option["currentValue"] !== session.config.model
      ) {
        throw new Error("ACP adapter changed the pinned model unexpectedly");
      }
      return;
    }
    if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
      const content = object(update["content"], "content block");
      if (content["type"] !== "text") return;
      if (typeof content["text"] !== "string")
        throw new Error("Invalid ACP text content");
      this.publishOutput(
        session,
        content["text"],
        kind === "agent_thought_chunk" ? "thinking" : "text",
      );
    } else if (kind === "tool_call" || kind === "tool_call_update") {
      this.toolUpdate(session, update);
    } else if (kind === "plan") {
      this.publishOutput(
        session,
        JSON.stringify(update["entries"] ?? []),
        "system",
        { acpUpdate: "plan" },
      );
    }
  }

  private publishOutput(
    session: AcpSession,
    content: string,
    type: "text" | "thinking" | "tool_use" | "tool_result" | "system",
    metadata?: JsonObject,
  ): void {
    session.turnBytes += Buffer.byteLength(content);
    if (session.turnBytes > MAX_TURN_BYTES)
      throw new Error("ACP turn output exceeds the size limit");
    if (content)
      this.addOutput(session.config.id, {
        timestamp: new Date(),
        type,
        content,
        ...(metadata && { metadata }),
      });
  }

  private toolUpdate(session: AcpSession, update: JsonObject): void {
    const agentId = session.config.id;
    const toolId = string(update["toolCallId"], "tool ID");
    let tool = session.tools.get(toolId);
    if (!tool) {
      if (session.tools.size >= MAX_TOOLS)
        throw new Error("ACP turn has too many tool calls");
      tool = { details: {}, startedAt: Date.now(), completed: false };
      session.tools.set(toolId, tool);
    }
    const fresh = Object.keys(tool.details).length === 0;
    for (const [key, value] of Object.entries(update)) {
      if (value !== null && value !== undefined) tool.details[key] = value;
    }
    const name =
      typeof tool.details["name"] === "string"
        ? tool.details["name"]
        : typeof tool.details["title"] === "string"
          ? tool.details["title"]
          : "ACP tool";
    if (fresh) {
      const raw = tool.details["rawInput"];
      const input =
        raw && typeof raw === "object" && !Array.isArray(raw)
          ? (raw as JsonObject)
          : { value: raw };
      this.emitEvent(agentId, {
        type: "tool_call_start",
        agentId,
        timestamp: new Date(),
        toolName: name,
        toolId,
        input,
      });
      this.publishOutput(session, name, "tool_use", {
        toolId,
        ...tool.details,
      });
    }
    const status = tool.details["status"];
    if (!tool.completed && (status === "completed" || status === "failed")) {
      tool.completed = true;
      const output =
        tool.details["rawOutput"] ?? tool.details["content"] ?? null;
      this.emitEvent(agentId, {
        type: "tool_call_end",
        agentId,
        timestamp: new Date(),
        toolName: name,
        toolId,
        output,
        success: status === "completed",
        durationMs: Date.now() - tool.startedAt,
      });
      this.publishOutput(session, JSON.stringify(output), "tool_result", {
        toolId,
        success: status === "completed",
      });
      // File locations are descriptive metadata, never permission to read/write.
      if (status === "completed" && Array.isArray(tool.details["locations"])) {
        const kind = tool.details["kind"];
        const operation =
          kind === "read" ? "read" : kind === "edit" ? "edit" : undefined;
        if (operation)
          for (const entry of tool.details["locations"]) {
            const location = object(entry, "tool location");
            if (typeof location["path"] === "string")
              this.emitEvent(agentId, {
                type: operation === "read" ? "file_read" : "file_edit",
                agentId,
                timestamp: new Date(),
                path: location["path"],
                operation,
                success: true,
              });
          }
      }
    }
    if (session.permissions.size === 0)
      this.updateState(agentId, {
        activityState:
          status === "pending" || status === "in_progress"
            ? "tool_calling"
            : "thinking",
      });
  }

  private cancelPermissions(session: AcpSession): void {
    session.turnController?.abort();
    for (const permission of session.permissions.values()) permission.cancel();
  }

  private fail(session: AcpSession, cause: unknown): void {
    const error = cause instanceof Error ? cause : new Error(String(cause));
    if (!session.failure) {
      session.failure = error;
      if (
        !session.closing &&
        this.sessions.get(session.config.id) === session
      ) {
        this.updateState(session.config.id, { activityState: "error" });
        this.emitEvent(session.config.id, {
          type: "error",
          agentId: session.config.id,
          timestamp: new Date(),
          error,
          recoverable: false,
        });
      }
    }
    this.cancelPermissions(session);
    for (const pending of session.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    session.pending.clear();
    if (session.process.exitCode === null) session.process.kill("SIGKILL");
  }

  private async close(session: AcpSession, graceful: boolean): Promise<void> {
    session.closing = true;
    this.cancelPermissions(session);
    for (const pending of session.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("ACP session terminated"));
    }
    session.pending.clear();
    if (session.process.exitCode === null) {
      try {
        session.process.stdin.end();
      } catch {
        /* A failed adapter may have closed stdin already. */
      }
      session.process.kill(graceful ? "SIGTERM" : "SIGKILL");
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        timer = setTimeout(
          () => session.process.kill("SIGKILL"),
          this.cancellationTimeoutMs,
        );
        await this.withDeadline(
          session.process.exited,
          this.cancellationTimeoutMs * 2,
          "ACP process did not exit after termination",
        );
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    await this.withDeadline(
      session.outputDrained,
      this.outputDrainTimeoutMs,
      "ACP output pipes did not close after termination",
    );
    await session.turn;
  }

  private async withDeadline<T>(
    promise: Promise<T>,
    timeoutMs: number,
    message: string,
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(message)), timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

export async function createAcpDriver(
  options?: AcpDriverOptions,
): Promise<AcpDriver> {
  return new AcpDriver(createDriverOptions("acp", options), options);
}
