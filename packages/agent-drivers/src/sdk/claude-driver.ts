/**
 * Claude SDK Driver - Primary driver using the Claude Agent SDK.
 *
 * This driver provides direct integration with Anthropic's Claude API,
 * supporting all agent capabilities including:
 * - Structured events (tool calls, file operations)
 * - Real-time streaming
 * - Interruption
 * - Checkpointing
 */

import {
  BaseDriver,
  type BaseDriverConfig,
  createDriverOptions,
  generateSecureId,
  logDriver,
} from "../base-driver";
import type { DriverOptions } from "../interface";
import type {
  Agent,
  AgentConfig,
  Checkpoint,
  CheckpointMetadata,
  ContextUsage,
  SendResult,
  TokenUsage,
} from "../types";

/**
 * Configuration specific to Claude SDK driver.
 */
export interface ClaudeDriverOptions extends DriverOptions {
  /** API key for Claude (or use ANTHROPIC_API_KEY env var) */
  apiKey?: string;
  /** Base URL for API (optional, for proxies) */
  baseUrl?: string;
  /** Default max tokens per request */
  defaultMaxTokens?: number;
  /** Enable streaming by default */
  streaming?: boolean;
  /** Maximum number of messages to retain in conversation history (default: 100) */
  maxHistoryMessages?: number;
  /** Deadline for an aborted transport to settle before termination fails. */
  terminationTimeoutMs?: number;
}

/**
 * Internal state for a Claude agent session.
 */
interface ClaudeAgentSession {
  config: AgentConfig;
  conversationHistory: ConversationMessage[];
  toolState: Record<string, unknown>;
  currentRequestController: AbortController | undefined;
  pendingRequests: Set<Promise<void>>;
  checkpoints: Map<string, Checkpoint>;
}

interface ConversationMessage {
  role: "user" | "assistant";
  content: string;
  timestamp: Date;
  tokenUsage?: TokenUsage;
}

interface ClaudeResponse {
  content: string;
  tokenUsage: TokenUsage;
}

// Bound malformed streams even when the upstream ignores max_tokens.
const MAX_STREAM_EVENT_CHARS = 1024 * 1024;
const MAX_RESPONSE_CHARS = 16 * 1024 * 1024;

/**
 * Claude SDK Driver implementation.
 */
export class ClaudeSDKDriver extends BaseDriver {
  private apiKey: string;
  private baseUrl: string;
  private defaultMaxTokens: number;
  private streaming: boolean;
  private maxHistoryMessages: number;
  private terminationTimeoutMs: number;
  private sessions = new Map<string, ClaudeAgentSession>();

  constructor(config: BaseDriverConfig, options: ClaudeDriverOptions = {}) {
    super(config);
    this.apiKey = options.apiKey ?? process.env["ANTHROPIC_API_KEY"] ?? "";
    this.baseUrl = options.baseUrl ?? "https://api.anthropic.com";
    this.defaultMaxTokens = options.defaultMaxTokens ?? 4096;
    this.streaming = options.streaming ?? true;
    this.maxHistoryMessages = options.maxHistoryMessages ?? 100;
    this.terminationTimeoutMs = options.terminationTimeoutMs ?? 5000;
    if (
      !Number.isFinite(this.terminationTimeoutMs) ||
      this.terminationTimeoutMs <= 0
    ) {
      throw new Error("terminationTimeoutMs must be a positive finite number");
    }
  }

  // ============================================================================
  // Abstract method implementations
  // ============================================================================

  protected async doHealthCheck(): Promise<boolean> {
    // Health checks represent real API availability; simulation fallback does not count as "healthy".
    if (!this.apiKey) return false;

    // Avoid expensive `/v1/messages` calls; `/v1/models` is lightweight and
    // validates auth + basic API reachability.
    const controller = new AbortController();
    const timeoutMs = 5000;
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(`${this.baseUrl}/v1/models`, {
        method: "GET",
        headers: {
          "x-api-key": this.apiKey,
          "anthropic-version": "2023-06-01",
        },
        signal: controller.signal,
      });

      if (!response.ok) {
        logDriver("warn", this.driverType, "health_check_failed", {
          status: response.status,
        });
        return false;
      }

      logDriver("debug", this.driverType, "health_check_passed");
      return true;
    } catch (err) {
      logDriver("warn", this.driverType, "health_check_failed", {
        error: String(err),
      });
      return false;
    } finally {
      clearTimeout(timeout);
    }
  }

  protected async doSpawn(config: AgentConfig): Promise<Agent> {
    // Validate configuration
    if (config.provider !== "claude") {
      throw new Error(
        `ClaudeSDKDriver only supports 'claude' provider, got: ${config.provider}`,
      );
    }

    const history = this.readConversationHistory(
      config.providerOptions?.["conversationHistory"],
    );

    // Create session
    const session: ClaudeAgentSession = {
      config,
      conversationHistory: history,
      toolState: {},
      currentRequestController: undefined,
      pendingRequests: new Set(),
      checkpoints: new Map(),
    };

    this.sessions.set(config.id, session);

    // Log spawn
    logDriver("info", this.driverType, "action=spawn", {
      agentId: config.id,
      model: config.model,
      workingDirectory: config.workingDirectory,
    });

    // Return agent state
    const now = new Date();
    return {
      id: config.id,
      config,
      driverId: this.driverId,
      driverType: this.driverType,
      activityState: "idle",
      tokenUsage: {
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
      },
      contextUsage: this.estimateContextUsage(session),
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

    const messageId = generateSecureId("msg");

    // Add user message to history
    session.conversationHistory.push({
      role: "user",
      content: message,
      timestamp: new Date(),
    });

    // Prune history to prevent unbounded growth. Until the provider measures
    // this prompt, report an explicit estimate of the retained conversation.
    this.pruneConversationHistory(session);
    this.setContextUsage(agentId, this.estimateContextUsage(session));

    // Create abort controller for interruption
    const controller = new AbortController();
    session.currentRequestController = controller;

    // Start async response processing
    const request = this.processRequest(
      agentId,
      session,
      controller.signal,
    ).catch((err) => {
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
        });
        this.updateState(agentId, { activityState: "error" });
      }
    });
    session.pendingRequests.add(request);
    void request.finally(() => {
      session.pendingRequests.delete(request);
    });

    return { messageId, queued: false };
  }

  protected async doTerminate(
    agentId: string,
    graceful: boolean,
  ): Promise<void> {
    const session = this.sessions.get(agentId);
    if (!session) return;

    // Cancel any pending request
    if (session.currentRequestController) {
      session.currentRequestController.abort();
    }
    // Settle the aborted stream (including its final usage) before BaseDriver
    // removes the state and event subscribers.
    if (session.pendingRequests.size > 0) {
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

    // Log termination
    logDriver("info", this.driverType, "action=terminate", {
      agentId,
      graceful,
      historyLength: session.conversationHistory.length,
    });

    // Clean up session
    this.sessions.delete(agentId);
  }

  protected async doInterrupt(agentId: string): Promise<void> {
    const session = this.sessions.get(agentId);
    if (!session) {
      throw new Error(`Session not found for agent: ${agentId}`);
    }

    // Abort current request
    if (session.currentRequestController) {
      session.currentRequestController.abort();
      session.currentRequestController = undefined;
    }
    logDriver("info", this.driverType, "action=interrupt", { agentId });
  }

  // ============================================================================
  // Checkpointing (optional methods)
  // ============================================================================

  async createCheckpoint(
    agentId: string,
    description?: string,
  ): Promise<CheckpointMetadata> {
    const session = this.sessions.get(agentId);
    if (!session) {
      throw new Error(`Session not found for agent: ${agentId}`);
    }

    const state = this.agents.get(agentId);
    if (!state) {
      throw new Error(`Agent state not found: ${agentId}`);
    }

    const checkpointId = generateSecureId("chk");
    const now = new Date();

    const checkpoint: Checkpoint = {
      id: checkpointId,
      agentId,
      createdAt: now,
      tokenUsage: { ...state.tokenUsage },
      description,
      tags: undefined,
      conversationHistory: structuredClone(session.conversationHistory),
      toolState: structuredClone(session.toolState),
    };

    session.checkpoints.set(checkpointId, checkpoint);

    logDriver("info", this.driverType, "action=checkpoint_create", {
      agentId,
      checkpointId,
      historyLength: session.conversationHistory.length,
    });

    this.emitEvent(agentId, {
      type: "checkpoint_created",
      agentId,
      timestamp: now,
      checkpointId,
    });

    return {
      id: checkpointId,
      agentId,
      createdAt: now,
      tokenUsage: checkpoint.tokenUsage,
      description,
      tags: undefined,
    };
  }

  async listCheckpoints(agentId: string): Promise<CheckpointMetadata[]> {
    const session = this.sessions.get(agentId);
    if (!session) {
      throw new Error(`Session not found for agent: ${agentId}`);
    }

    return Array.from(session.checkpoints.values()).map((cp) => ({
      id: cp.id,
      agentId: cp.agentId,
      createdAt: cp.createdAt,
      tokenUsage: cp.tokenUsage,
      description: cp.description,
      tags: cp.tags,
    }));
  }

  async getCheckpoint(
    agentId: string,
    checkpointId: string,
  ): Promise<Checkpoint> {
    const session = this.sessions.get(agentId);
    if (!session) {
      throw new Error(`Session not found for agent: ${agentId}`);
    }

    const checkpoint = session.checkpoints.get(checkpointId);
    if (!checkpoint) {
      throw new Error(`Checkpoint not found: ${checkpointId}`);
    }

    return structuredClone(checkpoint);
  }

  async restoreCheckpoint(
    agentId: string,
    checkpointId: string,
  ): Promise<Agent> {
    const session = this.sessions.get(agentId);
    if (!session) {
      throw new Error(`Session not found for agent: ${agentId}`);
    }

    const checkpoint = session.checkpoints.get(checkpointId);
    if (!checkpoint) {
      throw new Error(`Checkpoint not found: ${checkpointId}`);
    }

    return this.applyCheckpoint(agentId, checkpoint);
  }

  async applyCheckpoint(
    agentId: string,
    checkpoint: Checkpoint,
    options: {
      expectedState?: Pick<Checkpoint, "conversationHistory" | "tokenUsage">;
    } = {},
  ): Promise<Agent> {
    const session = this.sessions.get(agentId);
    const state = this.agents.get(agentId);
    if (!session || !state) {
      throw new Error(`Agent not found: ${agentId}`);
    }
    if (
      session.currentRequestController ||
      !["idle", "waiting_input"].includes(state.activityState)
    ) {
      throw new Error("Agent must be idle before applying a checkpoint");
    }

    // Prepare owned copies and validate every field before touching the live
    // session. There is no await between the guard and the atomic state swap.
    if (!Array.isArray(checkpoint.conversationHistory)) {
      throw new Error("Checkpoint contains invalid conversation history");
    }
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
      const expectedUsage = options.expectedState.tokenUsage;
      if (
        JSON.stringify(session.conversationHistory) !==
          JSON.stringify(expectedHistory) ||
        state.tokenUsage.promptTokens !== expectedUsage.promptTokens ||
        state.tokenUsage.completionTokens !== expectedUsage.completionTokens ||
        state.tokenUsage.totalTokens !== expectedUsage.totalTokens
      ) {
        throw new Error("Agent changed while preparing checkpoint restoration");
      }
    }

    session.conversationHistory = history;
    session.toolState = toolState;
    this.setTokenUsage(agentId, { ...usage });
    this.setContextUsage(agentId, this.estimateContextUsage(session));
    state.lastActivityAt = new Date();

    logDriver("info", this.driverType, "action=checkpoint_restore", {
      agentId,
      checkpointId: checkpoint.id,
      historyLength: session.conversationHistory.length,
    });

    // Return current state
    const restoredState = await this.getState(agentId);
    return {
      ...restoredState,
      driverId: this.driverId,
      driverType: this.driverType,
    };
  }

  // ============================================================================
  // Private methods
  // ============================================================================

  /**
   * Process a request to the Claude API.
   * This is where the actual API call happens.
   */
  private async processRequest(
    agentId: string,
    session: ClaudeAgentSession,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      // Build messages for API
      const messages = session.conversationHistory.map((msg) => ({
        role: msg.role,
        content: msg.content,
      }));

      this.updateState(agentId, { activityState: "thinking" });

      if (this.apiKey) {
        // Real API Call
        const response = await fetch(`${this.baseUrl}/v1/messages`, {
          method: "POST",
          headers: {
            "x-api-key": this.apiKey,
            "anthropic-version": "2023-06-01",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model: session.config.model,
            max_tokens: this.defaultMaxTokens,
            system: session.config.systemPrompt,
            temperature: session.config.temperature,
            stream: this.streaming,
            messages,
          }),
          signal,
        });

        if (!response.ok) {
          throw new Error(
            `Anthropic API error: ${response.status} ${await response.text()}`,
          );
        }

        const { content, tokenUsage } = this.streaming
          ? await this.readStreamingResponse(agentId, response, signal)
          : await this.readMessageResponse(agentId, response, signal);
        signal.throwIfAborted();

        // Add assistant message to history
        session.conversationHistory.push({
          role: "assistant",
          content,
          timestamp: new Date(),
          tokenUsage,
        });

        // Input (including cached input) plus output measures this request's
        // active window, not the sum of every request billed to the session.
        // Pruning changes the next prompt, so that snapshot must be estimated.
        const pruned = this.pruneConversationHistory(session);
        this.setContextUsage(
          agentId,
          pruned || tokenUsage.totalTokens === 0
            ? this.estimateContextUsage(session)
            : { tokens: tokenUsage.totalTokens, estimated: false },
        );
      } else {
        // Fallback: Simulation for testing/dev without API key
        await this.delay(100, signal);
        this.updateState(agentId, { activityState: "working" });

        const lastMessage = messages[messages.length - 1];
        const messagePreview =
          lastMessage?.content?.slice(0, 50) ?? "(no message)";
        const responseText = `[Simulated Claude response to: "${messagePreview}..."]`;

        this.addOutput(agentId, {
          timestamp: new Date(),
          type: "text",
          content: responseText,
        });

        session.conversationHistory.push({
          role: "assistant",
          content: responseText,
          timestamp: new Date(),
          tokenUsage: {
            promptTokens: 100,
            completionTokens: 50,
            totalTokens: 150,
          },
        });

        // Simulated billing counts are not measurements of retained context.
        this.pruneConversationHistory(session);
        this.setContextUsage(agentId, this.estimateContextUsage(session));

        this.updateTokenUsage(
          agentId,
          { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
          { billable: false },
        );
      }

      // Return to idle
      this.updateState(agentId, { activityState: "idle" });
    } finally {
      // An interrupted request can finish after the next request starts.
      // It must not clear the new request's cancellation controller.
      if (session.currentRequestController?.signal === signal) {
        session.currentRequestController = undefined;
      }
    }
  }

  private async readMessageResponse(
    agentId: string,
    response: Response,
    signal: AbortSignal,
  ): Promise<ClaudeResponse> {
    const data = await response.json();
    const tokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    this.readUsage(tokenUsage, data.usage);
    let success = false;
    try {
      signal.throwIfAborted();
      if (!Array.isArray(data.content)) {
        throw new Error("Anthropic API returned an invalid message");
      }
      const content = data.content
        .filter(
          (block: { type?: string; text?: unknown }) =>
            block?.type === "text" && typeof block.text === "string",
        )
        .map((block: { text: string }) => block.text)
        .join("");
      this.updateState(agentId, { activityState: "working" });
      this.addOutput(agentId, { timestamp: new Date(), type: "text", content });
      success = true;
      return { content, tokenUsage };
    } finally {
      this.updateTokenUsage(agentId, tokenUsage, {
        success,
        ...(typeof data.model === "string" && { model: data.model }),
      });
    }
  }

  /**
   * Decode Anthropic SSE without buffering the complete response. Only a
   * message_stop commits assistant history; truncated/error streams stay errors.
   */
  private async readStreamingResponse(
    agentId: string,
    response: Response,
    signal: AbortSignal,
  ): Promise<ClaudeResponse> {
    if (
      !response.body ||
      response.headers
        .get("content-type")
        ?.split(";")[0]
        ?.trim()
        .toLowerCase() !== "text/event-stream"
    ) {
      await response.body?.cancel();
      throw new Error(
        "Anthropic API did not return a server-sent event stream",
      );
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const tokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    let content = "";
    let buffer = "";
    let scanOffset = 0;
    let dataLines: string[] = [];
    let eventLength = 0;
    let started = false;
    let complete = false;
    let responseModel: string | undefined;

    const appendText = (text: unknown) => {
      if (typeof text !== "string") {
        throw new Error("Anthropic stream contained an invalid text delta");
      }
      if (content.length + text.length > MAX_RESPONSE_CHARS) {
        throw new Error("Anthropic stream exceeded the response size limit");
      }
      if (!text) return;
      content += text;
      this.addOutput(agentId, {
        timestamp: new Date(),
        type: "text",
        content: text,
      });
    };

    const dispatchEvent = (data: string) => {
      signal.throwIfAborted();
      const event = JSON.parse(data);
      if (
        !event ||
        typeof event !== "object" ||
        typeof event.type !== "string"
      ) {
        throw new Error("Anthropic stream contained an invalid event");
      }
      switch (event.type) {
        case "error":
          throw new Error(
            `Anthropic stream error: ${event.error?.message ?? event.error?.type ?? "Unknown error"}`,
          );
        case "message_start":
          if (started)
            throw new Error("Anthropic stream repeated message_start");
          started = true;
          if (typeof event.message?.model === "string")
            responseModel = event.message.model;
          this.readUsage(tokenUsage, event.message?.usage);
          this.updateState(agentId, { activityState: "working" });
          break;
        case "content_block_start":
          if (!started)
            throw new Error("Anthropic stream omitted message_start");
          if (event.content_block?.type === "text") {
            appendText(event.content_block.text);
          }
          break;
        case "content_block_delta":
          if (!started)
            throw new Error("Anthropic stream omitted message_start");
          if (event.delta?.type === "text_delta") appendText(event.delta.text);
          break;
        case "message_delta":
          if (!started)
            throw new Error("Anthropic stream omitted message_start");
          // Usage values in message_delta are cumulative, not increments.
          this.readUsage(tokenUsage, event.usage);
          break;
        case "message_stop":
          if (!started)
            throw new Error("Anthropic stream omitted message_start");
          complete = true;
          break;
        // Ping, non-text deltas and future event types carry no visible text.
      }
    };

    const acceptLine = (line: string) => {
      if (line.length + eventLength > MAX_STREAM_EVENT_CHARS) {
        throw new Error("Anthropic stream exceeded the event size limit");
      }
      if (line === "") {
        if (dataLines.length > 0) dispatchEvent(dataLines.join("\n"));
        dataLines = [];
        eventLength = 0;
      } else if (line === "data" || line.startsWith("data:")) {
        const value = line.slice(5).replace(/^ /, "");
        dataLines.push(value);
        eventLength += value.length + 1;
      }
    };

    const consume = (chunk: string, atEnd = false) => {
      buffer += chunk;
      while (scanOffset < buffer.length && !complete) {
        const char = buffer[scanOffset];
        if (char !== "\r" && char !== "\n") {
          scanOffset++;
          continue;
        }
        // A CRLF delimiter can be split between network chunks.
        if (char === "\r" && scanOffset === buffer.length - 1 && !atEnd) break;
        const width = char === "\r" && buffer[scanOffset + 1] === "\n" ? 2 : 1;
        const line = buffer.slice(0, scanOffset);
        buffer = buffer.slice(scanOffset + width);
        scanOffset = 0;
        acceptLine(line);
      }
      if (!complete && buffer.length + eventLength > MAX_STREAM_EVENT_CHARS) {
        throw new Error("Anthropic stream exceeded the event size limit");
      }
    };

    const cancelOnAbort = () => {
      void reader.cancel(signal.reason).catch(() => {});
    };
    signal.addEventListener("abort", cancelOnAbort, { once: true });
    try {
      while (!complete) {
        signal.throwIfAborted();
        const { value, done } = await reader.read();
        signal.throwIfAborted();
        consume(decoder.decode(value, { stream: !done }), done);
        if (done) break;
      }
      if (!complete)
        throw new Error("Anthropic stream ended before message_stop");
      return { content, tokenUsage };
    } finally {
      // Provider usage is cumulative within a response. Charge the last
      // reported totals once, including truncated, failed and cancelled work.
      this.updateTokenUsage(agentId, tokenUsage, {
        success: complete && !signal.aborted,
        ...(responseModel !== undefined && { model: responseModel }),
      });
      signal.removeEventListener("abort", cancelOnAbort);
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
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
      ) {
        throw new Error(`Anthropic API returned invalid ${key}`);
      }
      return value;
    };
    // Anthropic reports these as disjoint input categories, not a cached
    // subset of input_tokens. Preserve them across output-only stream deltas.
    // https://platform.claude.com/docs/en/build-with-claude/prompt-caching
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
    ) {
      throw new Error("Anthropic API returned invalid cache_creation usage");
    }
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
    ) {
      throw new Error(
        "Anthropic API returned inconsistent cache creation token counts",
      );
    }
    const completionTokens = readCount(
      "output_tokens",
      target.completionTokens,
    );
    const promptTokens = inputTokens + cachedTokens + cacheCreationTokens;
    if (!Number.isSafeInteger(promptTokens + completionTokens)) {
      throw new Error("Anthropic API returned an invalid total token count");
    }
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
    if (!Array.isArray(history)) {
      throw new Error("conversationHistory must be an array of messages");
    }

    return history.map((message, index) => {
      if (
        message === null ||
        typeof message !== "object" ||
        (message.role !== "user" && message.role !== "assistant") ||
        typeof message.content !== "string"
      ) {
        throw new Error(
          `Invalid conversationHistory message at index ${index}`,
        );
      }

      const timestamp = new Date(message.timestamp ?? Date.now());
      if (Number.isNaN(timestamp.getTime())) {
        throw new Error(
          `Invalid conversationHistory timestamp at index ${index}`,
        );
      }

      // Checkpoints may have been serialized to JSON. Own the restored data so
      // continuing one session cannot mutate its checkpoint or another agent.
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

  /**
   * Delay helper that respects abort signal.
   */
  private delay(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }

      const abortHandler = () => {
        clearTimeout(timeout);
        signal.removeEventListener("abort", abortHandler);
        reject(new DOMException("Aborted", "AbortError"));
      };

      const timeout = setTimeout(() => {
        signal.removeEventListener("abort", abortHandler);
        resolve();
      }, ms);

      signal.addEventListener("abort", abortHandler);
    });
  }

  /**
   * Estimate the next text-only prompt after spawn, sends, or history changes.
   * This includes system instructions and per-message overhead, and is always
   * labeled as an estimate rather than a provider token count.
   */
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

  /**
   * Prune conversation history to prevent unbounded memory growth.
   * Preserves the first message and keeps the most recent messages up to
   * maxHistoryMessages. Returns whether the provider's prompt was changed.
   */
  private pruneConversationHistory(session: ClaudeAgentSession): boolean {
    const history = session.conversationHistory;
    const max = this.maxHistoryMessages;

    if (history.length <= max) {
      return false;
    }

    // Keep first message (system prompt) + most recent (max - 1) messages
    const firstMessage = history[0];
    if (!firstMessage) {
      // Edge case: empty history, nothing to prune
      return false;
    }
    const recentMessages = history.slice(-(max - 1));
    session.conversationHistory = [firstMessage, ...recentMessages];

    logDriver("debug", this.driverType, "history_pruned", {
      previousLength: history.length,
      newLength: session.conversationHistory.length,
      maxHistoryMessages: max,
    });
    return true;
  }
}

/**
 * Factory function to create a Claude SDK driver.
 */
export async function createClaudeDriver(
  options?: ClaudeDriverOptions,
): Promise<ClaudeSDKDriver> {
  const config = createDriverOptions("sdk", options);
  const driver = new ClaudeSDKDriver(config, options);

  // Verify health
  if (!(await driver.isHealthy())) {
    logDriver("warn", "sdk", "driver_unhealthy", { reason: "missing_api_key" });
  }

  return driver;
}
