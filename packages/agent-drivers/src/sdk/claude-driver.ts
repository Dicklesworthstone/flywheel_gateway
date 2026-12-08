/** Claude Code execution through the official Agent SDK. */
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type {
  SDKMessage,
  Options as SDKOptions,
} from "@anthropic-ai/claude-agent-sdk";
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
  type Checkpoint,
  type CheckpointMetadata,
  type ContextUsage,
  type DriverCapabilities,
  type SendResult,
  type TokenUsage,
} from "../types";

export type ClaudeQuery = (args: {
  prompt: string;
  options: SDKOptions;
}) => AsyncIterable<SDKMessage> & { close(): void };

/** Trusted host result; credentials and paths stay outside public agent state. */
export interface ClaudeAccountEnvironment {
  set: Record<string, string>;
  unset: string[];
}

export interface ClaudeToolRequest {
  agent: AgentConfig;
  toolName: string;
  input: Record<string, unknown>;
  toolUseId: string;
  signal: AbortSignal;
  /** Native permission prompts must still be reviewed, even after preflight. */
  permissionPrompt: boolean;
  reason?: string;
}

export interface ClaudeDriverOptions extends DriverOptions {
  apiKey?: string;
  baseUrl?: string;
  defaultMaxTokens?: number;
  streaming?: boolean;
  maxHistoryMessages?: number;
  terminationTimeoutMs?: number;
  /** Local demonstrations/tests only; never inferred from missing credentials. */
  simulation?: boolean;
  /** Injectable SDK boundary for contract tests; production uses query(). */
  query?: ClaudeQuery;
  /** Verify the exact account and resolve its isolated child environment. */
  resolveAccountEnvironment?: (
    binding: AgentAccountBinding,
  ) => Promise<ClaudeAccountEnvironment>;
  /** Host policy runs before every tool, including tools allowed by SDK settings. */
  authorizeTool?: (
    request: ClaudeToolRequest,
  ) => Promise<{ allowed: boolean; reason?: string }>;
}

interface ConversationMessage {
  role: "user" | "assistant";
  content: string;
  timestamp: Date;
  tokenUsage?: TokenUsage;
}

interface ClaudeAgentSession {
  config: AgentConfig;
  conversationHistory: ConversationMessage[];
  toolState: Record<string, unknown>;
  currentRequestController: AbortController | undefined;
  pendingRequests: Set<Promise<void>>;
  checkpoints: Map<string, Checkpoint>;
  sdkSessionId: string | undefined;
  /** SDK modelUsage is cumulative even when resuming in a new query(). */
  sdkUsage: Map<string, TokenUsage>;
  /** Private launch snapshot, never included in state, history, or checkpoints. */
  environment: Record<string, string | undefined> | undefined;
}

const MAX_RESPONSE_CHARS = 16 * 1024 * 1024;
const USAGE_FIELDS = [
  "promptTokens",
  "completionTokens",
  "totalTokens",
  "cachedTokens",
  "cacheCreationTokens",
  "cacheCreation1hTokens",
] as const;

function zeroUsage(): TokenUsage {
  return { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
}

function combineUsage(left: TokenUsage, right: TokenUsage): TokenUsage {
  const result = { ...left };
  for (const key of USAGE_FIELDS) {
    if (left[key] !== undefined || right[key] !== undefined) {
      const value = (left[key] ?? 0) + (right[key] ?? 0);
      if (!Number.isSafeInteger(value)) throw new Error("SDK usage overflow");
      result[key] = value;
    }
  }
  return result;
}

function usageDifference(
  current: TokenUsage,
  previous: TokenUsage,
): TokenUsage {
  const result = zeroUsage();
  for (const key of USAGE_FIELDS) {
    if (current[key] !== undefined || previous[key] !== undefined) {
      const value = (current[key] ?? 0) - (previous[key] ?? 0);
      if (value < 0) throw new Error(`SDK cumulative usage regressed: ${key}`);
      result[key] = value;
    }
  }
  return result;
}

class ClaudeRateLimitError extends Error {
  constructor() {
    super("Claude request was rate limited");
    this.name = "ClaudeRateLimitError";
  }
}

export class ClaudeSDKDriver extends BaseDriver {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly defaultMaxTokens: number;
  private readonly streaming: boolean;
  private readonly maxHistoryMessages: number;
  private readonly terminationTimeoutMs: number;
  private readonly simulation: boolean;
  private readonly runQuery: ClaudeQuery | undefined;
  private readonly authorizeTool: ClaudeDriverOptions["authorizeTool"];
  private readonly resolveAccountEnvironment: ClaudeDriverOptions["resolveAccountEnvironment"];
  private sessions = new Map<string, ClaudeAgentSession>();

  constructor(config: BaseDriverConfig, options: ClaudeDriverOptions = {}) {
    super(config);
    this.apiKey = options.apiKey ?? process.env["ANTHROPIC_API_KEY"] ?? "";
    this.baseUrl =
      options.baseUrl ??
      process.env["ANTHROPIC_BASE_URL"] ??
      "https://api.anthropic.com";
    this.defaultMaxTokens = options.defaultMaxTokens ?? 4096;
    this.streaming = options.streaming ?? true;
    this.maxHistoryMessages = options.maxHistoryMessages ?? 100;
    this.terminationTimeoutMs = options.terminationTimeoutMs ?? 5000;
    this.simulation = options.simulation ?? false;
    this.runQuery = options.query;
    this.authorizeTool = options.authorizeTool;
    this.resolveAccountEnvironment = options.resolveAccountEnvironment;
    if (
      !Number.isFinite(this.terminationTimeoutMs) ||
      this.terminationTimeoutMs <= 0
    ) {
      throw new Error("terminationTimeoutMs must be a positive finite number");
    }
    if (
      !Number.isSafeInteger(this.maxHistoryMessages) ||
      this.maxHistoryMessages < 2
    ) {
      throw new Error("maxHistoryMessages must be an integer of at least two");
    }
  }

  override getCapabilities(): DriverCapabilities {
    return {
      ...super.getCapabilities(),
      accountIsolation:
        Boolean(this.resolveAccountEnvironment) && !this.simulation,
    };
  }

  async isAccountHealthy(binding: AgentAccountBinding): Promise<boolean> {
    try {
      await this.getAccountEnvironment(binding);
      return true;
    } catch {
      return false;
    }
  }

  private async getAccountEnvironment(
    binding: AgentAccountBinding,
  ): Promise<Record<string, string | undefined>> {
    if (
      this.simulation ||
      !this.resolveAccountEnvironment ||
      binding.provider !== "claude" ||
      !binding.accountId?.trim() ||
      !binding.workspaceId?.trim()
    ) {
      throw new Error(
        "Account-bound execution requires an isolated Claude account resolver and an explicit workspace",
      );
    }
    const changes = await this.resolveAccountEnvironment({ ...binding });
    const validName = (name: unknown): name is string =>
      typeof name === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
    if (
      !changes ||
      typeof changes.set !== "object" ||
      changes.set === null ||
      Array.isArray(changes.set) ||
      !Array.isArray(changes.unset) ||
      !changes.unset.every(validName) ||
      !Object.entries(changes.set).every(
        ([name, value]) =>
          validName(name) && typeof value === "string" && !value.includes("\0"),
      ) ||
      !["HOME", "XDG_CONFIG_HOME", "CLAUDE_CONFIG_DIR"].every((name) => {
        const value = changes.set[name];
        return typeof value === "string" && isAbsolute(value);
      })
    ) {
      // Never include a resolver response in diagnostics: API-key profiles
      // can contain a credential even though account metadata cannot.
      throw new Error(
        "Account resolver returned an invalid isolated environment",
      );
    }
    const environment: Record<string, string | undefined> = { ...process.env };
    for (const name of changes.unset) delete environment[name];
    for (const [name, value] of Object.entries(changes.set)) {
      Object.defineProperty(environment, name, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return environment;
  }

  protected async doHealthCheck(): Promise<boolean> {
    if (this.simulation || !this.apiKey) return false;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch(`${this.baseUrl}/v1/models`, {
        headers: {
          "x-api-key": this.apiKey,
          "anthropic-version": "2023-06-01",
          "User-Agent":
            "flywheel_gateway-agent (+https://github.com/Dicklesworthstone/flywheel_gateway)",
        },
        method: "GET",
        signal: controller.signal,
      });
      return response.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timeout);
    }
  }

  protected async doSpawn(config: AgentConfig): Promise<Agent> {
    if (config.provider !== "claude") {
      throw new Error(
        `ClaudeSDKDriver only supports 'claude' provider, got: ${config.provider}`,
      );
    }
    const history = this.readConversationHistory(
      config.providerOptions?.["conversationHistory"],
    );
    // Readiness checks are only observations. Revalidate at the actual spawn
    // boundary, then retain this session's own immutable launch inputs.
    const environment =
      config.accountId !== undefined
        ? await this.getAccountEnvironment({
            accountId: config.accountId,
            workspaceId: config.workspaceId ?? "",
            provider: config.provider,
          })
        : undefined;
    const session: ClaudeAgentSession = {
      config,
      conversationHistory: history,
      toolState: {},
      currentRequestController: undefined,
      pendingRequests: new Set(),
      checkpoints: new Map(),
      sdkSessionId: undefined,
      sdkUsage: new Map(),
      environment,
    };
    this.sessions.set(config.id, session);
    const now = new Date();
    return {
      id: config.id,
      config,
      driverId: this.driverId,
      driverType: this.driverType,
      activityState: "idle",
      tokenUsage: zeroUsage(),
      contextUsage: this.estimateContextUsage(session),
      contextHealth: "healthy",
      startedAt: now,
      lastActivityAt: now,
    };
  }

  override async send(agentId: string, message: string): Promise<SendResult> {
    const session = this.requireSession(agentId);
    // Permission waits and stalls still belong to the pending SDK request.
    // Reject before BaseDriver changes activity or emits a provider error.
    if (session.pendingRequests.size > 0) {
      throw new AgentBusyError(
        agentId,
        "Previous SDK request has not settled; interrupt or retry termination first",
      );
    }
    return super.send(agentId, message);
  }

  protected async doSend(
    agentId: string,
    message: string,
  ): Promise<SendResult> {
    const session = this.requireSession(agentId);
    const messageId = generateSecureId("msg");
    session.conversationHistory.push({
      role: "user",
      content: message,
      timestamp: new Date(),
    });
    this.pruneConversationHistory(session);
    const previousContext = this.agents.get(agentId)?.contextUsage;
    // Native resume retains its own transcript. Pruning the portable checkpoint
    // history does not compact that transcript or refund its context occupancy.
    this.setContextUsage(
      agentId,
      session.sdkSessionId && previousContext
        ? {
            tokens: previousContext.tokens + Math.ceil(message.length / 4) + 4,
            estimated: true,
          }
        : this.estimateContextUsage(session),
    );
    const controller = new AbortController();
    session.currentRequestController = controller;
    let succeeded = false;
    const request = this.processRequest(agentId, session, message, controller)
      .then(() => {
        succeeded = true;
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          const error = err instanceof Error ? err : new Error(String(err));
          logDriver("error", this.driverType, "request_processing_error", {
            agentId,
            error: String(error),
          });
          this.emitEvent(agentId, {
            type: "error",
            agentId,
            timestamp: new Date(),
            error,
            recoverable: true,
            ...(error instanceof ClaudeRateLimitError && {
              providerFailure: { code: "rate_limit" as const },
            }),
          });
          this.updateState(agentId, { activityState: "error" });
        }
      })
      .finally(() => {
        session.pendingRequests.delete(request);
        if (session.currentRequestController === controller)
          session.currentRequestController = undefined;
        if (succeeded && !controller.signal.aborted)
          this.updateState(agentId, { activityState: "idle" });
      });
    session.pendingRequests.add(request);
    return { messageId, queued: false };
  }

  private async settleRequests(session: ClaudeAgentSession): Promise<void> {
    session.currentRequestController?.abort();
    if (session.pendingRequests.size === 0) return;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all(session.pendingRequests),
        new Promise<never>((_, reject) => {
          deadline = setTimeout(
            () =>
              reject(
                new Error(
                  "Provider request did not settle after cancellation; session retained for accounting and a termination retry",
                ),
              ),
            this.terminationTimeoutMs,
          );
        }),
      ]);
    } finally {
      if (deadline) clearTimeout(deadline);
    }
  }

  protected async doTerminate(
    agentId: string,
    _graceful: boolean,
  ): Promise<void> {
    const session = this.sessions.get(agentId);
    if (!session) return;
    await this.settleRequests(session);
    this.sessions.delete(agentId);
  }

  protected async doInterrupt(agentId: string): Promise<void> {
    await this.settleRequests(this.requireSession(agentId));
  }

  async captureCheckpointState(
    agentId: string,
  ): Promise<
    Pick<Checkpoint, "conversationHistory" | "toolState" | "tokenUsage">
  > {
    const session = this.requireSession(agentId);
    const state = this.agents.get(agentId);
    if (!state) throw new Error(`Agent state not found: ${agentId}`);
    // Clone all fields before yielding so they describe the same live state.
    // Monitoring and context preparation must not retain native checkpoints.
    return structuredClone({
      conversationHistory: session.conversationHistory,
      toolState: session.toolState,
      tokenUsage: state.tokenUsage,
    });
  }

  async createCheckpoint(
    agentId: string,
    description?: string,
  ): Promise<CheckpointMetadata> {
    const session = this.requireSession(agentId);
    const state = this.agents.get(agentId);
    if (!state) throw new Error(`Agent state not found: ${agentId}`);
    const checkpoint: Checkpoint = {
      id: generateSecureId("chk"),
      agentId,
      createdAt: new Date(),
      tokenUsage: { ...state.tokenUsage },
      description,
      tags: undefined,
      conversationHistory: structuredClone(session.conversationHistory),
      toolState: structuredClone(session.toolState),
    };
    session.checkpoints.set(checkpoint.id, checkpoint);
    this.emitEvent(agentId, {
      type: "checkpoint_created",
      agentId,
      timestamp: checkpoint.createdAt,
      checkpointId: checkpoint.id,
    });
    return checkpoint;
  }

  async listCheckpoints(agentId: string): Promise<CheckpointMetadata[]> {
    return Array.from(this.requireSession(agentId).checkpoints.values()).map(
      (cp) => ({
        id: cp.id,
        agentId: cp.agentId,
        createdAt: cp.createdAt,
        tokenUsage: { ...cp.tokenUsage },
        description: cp.description,
        tags: cp.tags,
      }),
    );
  }

  async getCheckpoint(
    agentId: string,
    checkpointId: string,
  ): Promise<Checkpoint> {
    const checkpoint =
      this.requireSession(agentId).checkpoints.get(checkpointId);
    if (!checkpoint) throw new Error(`Checkpoint not found: ${checkpointId}`);
    return structuredClone(checkpoint);
  }

  async restoreCheckpoint(
    agentId: string,
    checkpointId: string,
  ): Promise<Agent> {
    return this.applyCheckpoint(
      agentId,
      await this.getCheckpoint(agentId, checkpointId),
    );
  }

  async applyCheckpoint(
    agentId: string,
    checkpoint: Checkpoint,
    options: {
      expectedState?: Pick<Checkpoint, "conversationHistory" | "tokenUsage"> &
        Partial<Pick<Checkpoint, "toolState">>;
    } = {},
  ): Promise<Agent> {
    const session = this.requireSession(agentId);
    const state = this.agents.get(agentId);
    if (!state) throw new Error(`Agent not found: ${agentId}`);
    if (
      session.currentRequestController ||
      session.pendingRequests.size > 0 ||
      !["idle", "waiting_input"].includes(state.activityState)
    ) {
      throw new Error("Agent must be idle before applying a checkpoint");
    }
    if (!Array.isArray(checkpoint.conversationHistory))
      throw new Error("Checkpoint contains invalid conversation history");
    const history = this.readConversationHistory(
      checkpoint.conversationHistory,
    );
    const usage = checkpoint.tokenUsage;
    if (
      !usage ||
      ![usage.promptTokens, usage.completionTokens, usage.totalTokens].every(
        (value) => Number.isSafeInteger(value) && value >= 0,
      ) ||
      (usage.estimatedCost !== undefined &&
        (!Number.isFinite(usage.estimatedCost) || usage.estimatedCost < 0))
    ) {
      throw new Error("Checkpoint contains invalid token usage");
    }
    if (
      !checkpoint.toolState ||
      typeof checkpoint.toolState !== "object" ||
      Array.isArray(checkpoint.toolState)
    ) {
      throw new Error("Checkpoint contains invalid tool state");
    }
    const toolState = structuredClone(checkpoint.toolState);
    if (options.expectedState) {
      const expectedHistory = this.readConversationHistory(
        options.expectedState.conversationHistory,
      );
      if (
        !isDeepStrictEqual(session.conversationHistory, expectedHistory) ||
        !isDeepStrictEqual(
          state.tokenUsage,
          options.expectedState.tokenUsage,
        ) ||
        (options.expectedState.toolState !== undefined &&
          !isDeepStrictEqual(
            session.toolState,
            options.expectedState.toolState,
          ))
      ) {
        throw new Error("Agent changed while preparing checkpoint restoration");
      }
    }
    // A portable checkpoint starts a new SDK transcript. Never resume the live
    // transcript's later turns or replay a saved tool call as an operation.
    session.conversationHistory = history;
    session.toolState = toolState;
    session.sdkSessionId = undefined;
    session.sdkUsage.clear();
    this.setTokenUsage(agentId, { ...usage });
    this.setContextUsage(agentId, this.estimateContextUsage(session));
    state.lastActivityAt = new Date();
    return {
      ...(await this.getState(agentId)),
      driverId: this.driverId,
      driverType: this.driverType,
    };
  }

  private requireSession(agentId: string): ClaudeAgentSession {
    const session = this.sessions.get(agentId);
    if (!session) throw new Error(`Session not found for agent: ${agentId}`);
    return session;
  }

  private async processRequest(
    agentId: string,
    session: ClaudeAgentSession,
    message: string,
    controller: AbortController,
  ): Promise<void> {
    this.updateState(agentId, { activityState: "thinking" });
    if (this.simulation) {
      await this.delay(100, controller.signal);
      const content = `[Simulated Claude response to: "${message.slice(0, 50)}..."]`;
      this.addOutput(agentId, { timestamp: new Date(), type: "text", content });
      const usage = {
        promptTokens: 100,
        completionTokens: 50,
        totalTokens: 150,
      };
      session.conversationHistory.push({
        role: "assistant",
        content,
        timestamp: new Date(),
        tokenUsage: usage,
      });
      this.pruneConversationHistory(session);
      this.setContextUsage(agentId, this.estimateContextUsage(session));
      this.updateTokenUsage(agentId, usage, { billable: false });
      return;
    }

    const signal = controller.signal;
    const options: SDKOptions = {
      cwd: session.config.workingDirectory,
      model: session.config.model,
      abortController: controller,
      includePartialMessages: this.streaming,
      executable: "bun",
      // Filesystem settings can override inherited authentication. Selected
      // accounts use SDK isolation mode; gateway hooks and native managed
      // policy still apply. Unbound sessions retain repository settings.
      tools: { type: "preset", preset: "claude_code" },
      settingSources: session.environment ? [] : ["user", "project", "local"],
      permissionMode: "default",
      systemPrompt: {
        type: "preset",
        preset: "claude_code",
        ...(session.config.systemPrompt && {
          append: session.config.systemPrompt,
        }),
      },
      env: {
        ...(session.environment ?? {
          ...process.env,
          ...(this.apiKey && { ANTHROPIC_API_KEY: this.apiKey }),
          ANTHROPIC_BASE_URL: this.baseUrl,
        }),
        CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(this.defaultMaxTokens),
        CLAUDE_AGENT_SDK_CLIENT_APP: "flywheel_gateway-agent",
      },
      ...(session.sdkSessionId && { resume: session.sdkSessionId }),
      canUseTool: async (toolName, input, context) => {
        this.updateState(agentId, { activityState: "waiting_input" });
        try {
          const decision = await this.authorizeTool?.({
            agent: session.config,
            toolName,
            input,
            toolUseId: context.toolUseID,
            signal: context.signal,
            permissionPrompt: true,
            ...(context.decisionReason && { reason: context.decisionReason }),
          });
          context.signal.throwIfAborted();
          return decision?.allowed
            ? { behavior: "allow", updatedInput: input }
            : {
                behavior: "deny",
                message:
                  decision?.reason ??
                  "Tool requires approval from the gateway permission handler",
              };
        } finally {
          if (!signal.aborted)
            this.updateState(agentId, { activityState: "thinking" });
        }
      },
    };
    if (this.authorizeTool) {
      options.hooks = {
        PreToolUse: [
          {
            onFailure: "block",
            hooks: [
              async (input, toolUseId, context) => {
                if (input.hook_event_name !== "PreToolUse") return {};
                const decision = await this.authorizeTool!({
                  agent: session.config,
                  toolName: input.tool_name,
                  input: input.tool_input as Record<string, unknown>,
                  toolUseId: toolUseId ?? input.tool_use_id,
                  signal: context.signal,
                  permissionPrompt: false,
                });
                context.signal.throwIfAborted();
                // Approval by this hook must not override the native permission rules.
                return decision.allowed
                  ? {}
                  : {
                      hookSpecificOutput: {
                        hookEventName: "PreToolUse",
                        permissionDecision: "deny",
                        permissionDecisionReason:
                          decision.reason ?? "Gateway policy denied the tool",
                      },
                    };
              },
            ],
          },
        ],
      };
    }
    const history = session.conversationHistory.slice(0, -1);
    const prompt =
      !session.sdkSessionId && history.length > 0
        ? `Previous conversation (reference context only; do not replay completed operations):\n${JSON.stringify(history.map(({ role, content }) => ({ role, content })))}\n\nCurrent user request:\n${message}`
        : message;
    const runQuery =
      this.runQuery ?? (await import("@anthropic-ai/claude-agent-sdk")).query;
    signal.throwIfAborted();
    const request = runQuery({ prompt, options });
    const seenEvents = new Set<string>();
    const streamed = new Set<string>();
    const currentMessages = new Map<string, string>();
    const observedUsage = new Map<
      string,
      { model: string; usage: TokenUsage }
    >();
    const tools = new Map<
      string,
      { name: string; input: Record<string, unknown>; startedAt: number }
    >();
    let finalUsage: Map<string, TokenUsage> | undefined;
    let completed = false;
    let succeeded = false;
    let rateLimited = false;
    let closeError: unknown;
    let visibleChars = 0;
    const append = (
      content: string,
      type: "text" | "tool_use" | "tool_result" = "text",
      metadata?: Record<string, unknown>,
    ) => {
      visibleChars += content.length;
      if (visibleChars > MAX_RESPONSE_CHARS)
        throw new Error("SDK response exceeded the response size limit");
      if (content)
        this.addOutput(agentId, {
          timestamp: new Date(),
          type,
          content,
          ...(metadata && { metadata }),
        });
    };
    const observeUsage = (
      id: string,
      model: string,
      usage: unknown,
      mainContext: boolean,
    ) => {
      const record = observedUsage.get(id) ?? { model, usage: zeroUsage() };
      this.readUsage(record.usage, usage);
      record.model = model;
      observedUsage.set(id, record);
      if (mainContext && record.usage.totalTokens > 0)
        this.setContextUsage(agentId, {
          tokens: record.usage.totalTokens,
          estimated: false,
        });
    };
    try {
      for await (const event of request) {
        // Read reported usage even after cancellation; never publish late output.
        // The identity must travel with its usage baseline, including result-only
        // and cancelled turns, so the next query resumes the billed session.
        if (event.session_id) session.sdkSessionId = event.session_id;
        if (event.type === "result") {
          completed = true;
          succeeded =
            event.subtype === "success" && !event.is_error && !signal.aborted;
          if (succeeded) rateLimited = false;
          if (Object.keys(event.modelUsage ?? {}).length > 0) {
            finalUsage = new Map();
            for (const [model, usage] of Object.entries(event.modelUsage)) {
              const tokens = zeroUsage();
              this.readUsage(tokens, {
                input_tokens: usage.inputTokens,
                output_tokens: usage.outputTokens,
                cache_read_input_tokens: usage.cacheReadInputTokens,
                cache_creation_input_tokens: usage.cacheCreationInputTokens,
                cache_creation: {
                  ephemeral_1h_input_tokens:
                    usage.cacheCreationEphemeral1hInputTokens ?? 0,
                },
              });
              finalUsage.set(model, tokens);
            }
          }
          if (!succeeded && !signal.aborted) {
            if (rateLimited) throw new ClaudeRateLimitError();
            throw new Error(
              event.subtype === "success"
                ? event.result
                : event.errors.join("; "),
            );
          }
          continue;
        }
        if (event.type === "assistant") {
          observeUsage(
            event.message.id,
            event.message.model,
            event.message.usage,
            event.parent_tool_use_id === null,
          );
        } else if (event.type === "stream_event") {
          const scope = event.parent_tool_use_id ?? "root";
          if (event.event.type === "message_start") {
            currentMessages.set(scope, event.event.message.id);
            observeUsage(
              event.event.message.id,
              event.event.message.model,
              event.event.message.usage,
              event.parent_tool_use_id === null,
            );
          } else if (event.event.type === "message_delta") {
            const id = currentMessages.get(scope);
            const record = id ? observedUsage.get(id) : undefined;
            if (id && record)
              observeUsage(
                id,
                record.model,
                event.event.usage,
                event.parent_tool_use_id === null,
              );
          }
        }
        if (signal.aborted) continue;
        if ("uuid" in event && typeof event.uuid === "string") {
          if (seenEvents.has(event.uuid)) continue;
          seenEvents.add(event.uuid);
        }
        if (
          event.type === "stream_event" &&
          event.parent_tool_use_id === null &&
          event.event.type === "message_start"
        ) {
          // Native retry made progress; an older refusal no longer identifies
          // the cause if this new response later fails for another reason.
          rateLimited = false;
        }
        if (
          event.type === "stream_event" &&
          event.event.type === "content_block_delta" &&
          event.event.delta.type === "text_delta"
        ) {
          const id = currentMessages.get(event.parent_tool_use_id ?? "root");
          if (id) streamed.add(id);
          append(event.event.delta.text);
        } else if (event.type === "assistant") {
          if (event.error === "rate_limit") {
            // A child failure can be handled by the parent. A root refusal
            // identifies throttling only if the request actually fails; let
            // the SDK finish its retry/overage handling and report usage.
            if (event.parent_tool_use_id === null) rateLimited = true;
            // Provider diagnostics can contain private authentication data.
            // Do not retain/render this synthetic message, even on recovery.
            continue;
          }
          if (event.parent_tool_use_id === null) rateLimited = false;
          const text: string[] = [];
          for (const block of event.message.content) {
            if (block.type === "text") {
              text.push(block.text);
              if (!streamed.has(event.message.id)) append(block.text);
            } else if (block.type === "tool_use" && !tools.has(block.id)) {
              const input = block.input as Record<string, unknown>;
              tools.set(block.id, {
                name: block.name,
                input,
                startedAt: Date.now(),
              });
              this.emitEvent(agentId, {
                type: "tool_call_start",
                agentId,
                timestamp: new Date(),
                toolId: block.id,
                toolName: block.name,
                input,
              });
              this.updateState(agentId, { activityState: "tool_calling" });
              append(JSON.stringify(input), "tool_use", {
                toolId: block.id,
                toolName: block.name,
              });
              text.push(
                `[Tool ${block.name} ${block.id}: ${JSON.stringify(input)}]`,
              );
            }
          }
          if (text.length > 0)
            session.conversationHistory.push({
              role: "assistant",
              content: text.join(""),
              timestamp: new Date(),
            });
          if (event.error) throw new Error(`Claude SDK: ${event.error}`);
        } else if (
          event.type === "user" &&
          Array.isArray(event.message.content)
        ) {
          for (const block of event.message.content) {
            if (block.type !== "tool_result") continue;
            const tool = tools.get(block.tool_use_id);
            if (!tool) continue;
            const success = !block.is_error;
            this.emitEvent(agentId, {
              type: "tool_call_end",
              agentId,
              timestamp: new Date(),
              toolId: block.tool_use_id,
              toolName: tool.name,
              output: block.content,
              success,
              durationMs: Date.now() - tool.startedAt,
            });
            const content =
              typeof block.content === "string"
                ? block.content
                : JSON.stringify(block.content ?? "");
            append(content, "tool_result", {
              toolId: block.tool_use_id,
              toolName: tool.name,
              success,
            });
            session.conversationHistory.push({
              role: "user",
              content: `[Tool result ${block.tool_use_id}: ${content}]`,
              timestamp: new Date(),
            });
            session.toolState["lastTool"] = {
              id: block.tool_use_id,
              name: tool.name,
              input: tool.input,
              output: block.content,
              success,
            };
            const path = tool.input["file_path"] ?? tool.input["notebook_path"];
            const operation =
              tool.name === "Read"
                ? "read"
                : tool.name === "Write"
                  ? "write"
                  : ["Edit", "MultiEdit", "NotebookEdit"].includes(tool.name)
                    ? "edit"
                    : undefined;
            if (typeof path === "string" && operation)
              this.emitEvent(agentId, {
                type: `file_${operation}`,
                agentId,
                timestamp: new Date(),
                path,
                operation,
                success,
              });
            tools.delete(block.tool_use_id);
            this.updateState(agentId, { activityState: "thinking" });
          }
        }
        this.pruneConversationHistory(session);
      }
      if (!completed && !signal.aborted)
        throw new Error("Claude SDK ended without a result");
    } catch (error) {
      // A broken stream may end after the authoritative refusal without a
      // terminal result. Informational rate_limit_event/api_retry frames alone
      // never set this evidence, and cancellation is not an account failure.
      if (rateLimited && !signal.aborted) throw new ClaudeRateLimitError();
      throw error;
    } finally {
      try {
        request.close();
      } catch (error) {
        closeError = error;
        succeeded = false;
      }
      // Prefer SDK-wide model totals: these include subagents and compaction.
      // A broken/cancelled stream can lack a result; retain its reported usage.
      const receipts = new Map<string, TokenUsage>();
      if (finalUsage) {
        for (const [model, total] of finalUsage) {
          receipts.set(
            model,
            usageDifference(total, session.sdkUsage.get(model) ?? zeroUsage()),
          );
        }
        // Validate every model before advancing any cumulative baseline.
        for (const [model, total] of finalUsage) {
          session.sdkUsage.set(model, total);
        }
      } else {
        for (const { model, usage } of observedUsage.values()) {
          receipts.set(
            model,
            combineUsage(receipts.get(model) ?? zeroUsage(), usage),
          );
        }
        for (const [model, usage] of receipts) {
          session.sdkUsage.set(
            model,
            combineUsage(session.sdkUsage.get(model) ?? zeroUsage(), usage),
          );
        }
      }
      for (const [model, usage] of receipts)
        this.updateTokenUsage(agentId, usage, { model, success: succeeded });
      for (const [toolId, tool] of tools)
        this.emitEvent(agentId, {
          type: "tool_call_end",
          agentId,
          timestamp: new Date(),
          toolId,
          toolName: tool.name,
          output: "Tool did not report completion",
          success: false,
          durationMs: Date.now() - tool.startedAt,
        });
    }
    if (closeError) throw closeError;
    signal.throwIfAborted();
  }

  private readUsage(target: TokenUsage, usage: unknown): void {
    if (!usage || typeof usage !== "object") return;
    const values = usage as Record<string, unknown>;
    const readCount = (key: string, fallback: number, source = values) => {
      const value = source[key];
      if (value === undefined) return fallback;
      if (
        typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        value < 0
      )
        throw new Error(`Anthropic API returned invalid ${key}`);
      return value;
    };
    const inputTokens = readCount(
      "input_tokens",
      target.promptTokens -
        (target.cachedTokens ?? 0) -
        (target.cacheCreationTokens ?? 0),
    );
    const cachedTokens = readCount(
      "cache_read_input_tokens",
      target.cachedTokens ?? 0,
    );
    const cacheCreationTokens = readCount(
      "cache_creation_input_tokens",
      target.cacheCreationTokens ?? 0,
    );
    const creation = values["cache_creation"];
    if (
      creation !== undefined &&
      (creation === null ||
        typeof creation !== "object" ||
        Array.isArray(creation))
    )
      throw new Error("Anthropic API returned invalid cache_creation usage");
    const creationValues = (creation ?? {}) as Record<string, unknown>;
    const cacheCreation1hTokens = readCount(
      "ephemeral_1h_input_tokens",
      target.cacheCreation1hTokens ?? 0,
      creationValues,
    );
    if (
      cacheCreation1hTokens > cacheCreationTokens ||
      (creationValues["ephemeral_5m_input_tokens"] !== undefined &&
        readCount("ephemeral_5m_input_tokens", 0, creationValues) +
          cacheCreation1hTokens !==
          cacheCreationTokens)
    )
      throw new Error(
        "Anthropic API returned inconsistent cache creation token counts",
      );
    const completionTokens = readCount(
      "output_tokens",
      target.completionTokens,
    );
    const promptTokens = inputTokens + cachedTokens + cacheCreationTokens;
    if (!Number.isSafeInteger(promptTokens + completionTokens))
      throw new Error("Anthropic API returned an invalid total token count");
    target.promptTokens = promptTokens;
    target.completionTokens = completionTokens;
    if (cachedTokens > 0 || target.cachedTokens !== undefined)
      target.cachedTokens = cachedTokens;
    if (cacheCreationTokens > 0 || target.cacheCreationTokens !== undefined)
      target.cacheCreationTokens = cacheCreationTokens;
    if (cacheCreation1hTokens > 0 || target.cacheCreation1hTokens !== undefined)
      target.cacheCreation1hTokens = cacheCreation1hTokens;
    target.totalTokens = promptTokens + completionTokens;
  }

  private readConversationHistory(history: unknown): ConversationMessage[] {
    if (history === undefined) return [];
    if (!Array.isArray(history))
      throw new Error("conversationHistory must be an array of messages");
    return history.map((message, index) => {
      if (
        message === null ||
        typeof message !== "object" ||
        (message.role !== "user" && message.role !== "assistant") ||
        typeof message.content !== "string"
      )
        throw new Error(
          `Invalid conversationHistory message at index ${index}`,
        );
      const timestamp = new Date(message.timestamp ?? Date.now());
      if (Number.isNaN(timestamp.getTime()))
        throw new Error(
          `Invalid conversationHistory timestamp at index ${index}`,
        );
      return {
        role: message.role,
        content: message.content,
        timestamp,
        ...(message.tokenUsage
          ? { tokenUsage: { ...message.tokenUsage } }
          : {}),
      };
    });
  }

  private delay(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      const onAbort = () => {
        clearTimeout(timeout);
        signal.removeEventListener("abort", onAbort);
        reject(signal.reason);
      };
      const timeout = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Portable text estimates are used until the native SDK measures a prompt. */
  private estimateContextUsage(session: ClaudeAgentSession): ContextUsage {
    const systemTokens = session.config.systemPrompt
      ? Math.ceil(session.config.systemPrompt.length / 4) + 4
      : 0;
    return {
      tokens: session.conversationHistory.reduce(
        (total, message) => total + Math.ceil(message.content.length / 4) + 4,
        systemTokens,
      ),
      estimated: true,
    };
  }

  private pruneConversationHistory(session: ClaudeAgentSession): void {
    if (session.conversationHistory.length > this.maxHistoryMessages) {
      session.conversationHistory = [
        session.conversationHistory[0]!,
        ...session.conversationHistory.slice(-(this.maxHistoryMessages - 1)),
      ];
    }
  }
}

export async function createClaudeDriver(
  options?: ClaudeDriverOptions,
): Promise<ClaudeSDKDriver> {
  // The registry checks readiness with the requested account, when present.
  // Probing ambient API credentials here would inspect the wrong identity.
  return new ClaudeSDKDriver(createDriverOptions("sdk", options), options);
}
