/**
 * ACP (Agent Client Protocol) Driver - JSON-RPC 2.0 over stdio.
 *
 * This driver spawns agent processes and communicates using the
 * Agent Client Protocol, which provides structured events compatible
 * with IDE integrations like VS Code and JetBrains.
 *
 * Features:
 * - Structured events (tool calls, file operations)
 * - Diff rendering for edits
 * - Process isolation
 * - Real-time streaming
 * - Interruption support
 * - Checkpointing
 */

import { type Subprocess, spawn } from "bun";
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
  SendResult,
  TokenUsage,
} from "../types";

// ============================================================================
// ACP Protocol Types (JSON-RPC 2.0)
// ============================================================================

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: number | string;
  method: string;
  params?: unknown;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: unknown;
  error?: JsonRpcError;
}

interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

type _JsonRpcMessage = JsonRpcRequest | JsonRpcResponse | JsonRpcNotification;

// ============================================================================
// ACP-Specific Event Types
// ============================================================================

/** ACP tool call event from agent */
interface AcpToolCall {
  tool_id: string;
  tool_name: string;
  input: Record<string, unknown>;
}

/** ACP tool result event to agent */
interface AcpToolResult {
  tool_id: string;
  output: unknown;
  is_error: boolean;
}

/** ACP file operation event */
interface _AcpFileOp {
  operation: "read" | "write" | "edit";
  path: string;
  content?: string;
  diff?: string;
}

/** ACP content block types */
type AcpContentBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string }
  | {
      type: "tool_use";
      id: string;
      name: string;
      input: Record<string, unknown>;
    }
  | {
      type: "tool_result";
      tool_use_id: string;
      content: string;
      is_error?: boolean;
    };

// ============================================================================
// Driver Configuration
// ============================================================================

/**
 * Configuration specific to ACP driver.
 */
export interface AcpDriverOptions extends DriverOptions {
  /** Path to the ACP-compatible agent binary (e.g., "claude-code", "codex") */
  agentBinary?: string;
  /** Arguments to pass to the agent binary */
  agentArgs?: string[];
  /** Environment variables for the agent process */
  agentEnv?: Record<string, string>;
  /** Timeout for JSON-RPC requests in milliseconds */
  rpcTimeoutMs?: number;
  /** Enable verbose logging of ACP protocol messages */
  verboseProtocol?: boolean;
  /** Maximum number of messages to retain in conversation history (default: 100) */
  maxHistoryMessages?: number;
  /** Enable only for a configured adapter emitting the supported raw usage events. */
  usageAccounting?: boolean;
  /** Deadline for output pipes to close after the process exits (default: 5 seconds). */
  outputDrainTimeoutMs?: number;
}

/**
 * Internal state for an ACP agent session.
 */
interface AcpAgentSession {
  config: AgentConfig;
  process: Subprocess;
  rpcId: number;
  pendingRequests: Map<
    number | string,
    {
      resolve: (result: unknown) => void;
      reject: (error: Error) => void;
      timeout: ReturnType<typeof setTimeout>;
    }
  >;
  /** Track pending tool calls by ID to correlate with results */
  pendingToolCalls: Map<string, { name: string; startTime: number }>;
  checkpoints: Map<string, Checkpoint>;
  conversationHistory: Array<{
    role: "user" | "assistant";
    content: AcpContentBlock[];
    timestamp: Date;
  }>;
  inputBuffer: string;
  tokenUsage: TokenUsage;
  messageUsage: TokenUsage;
  billedMessageUsage: TokenUsage;
  messageModel: string;
  messageInterrupted: boolean;
  outputDrained: Promise<void>;
}

// ============================================================================
// ACP Driver Implementation
// ============================================================================

/**
 * ACP Driver implementation using JSON-RPC 2.0 over stdio.
 */
export class AcpDriver extends BaseDriver {
  private agentBinary: string;
  private agentArgs: string[];
  private agentEnv: Record<string, string>;
  private rpcTimeoutMs: number;
  private verboseProtocol: boolean;
  private maxHistoryMessages: number;
  private outputDrainTimeoutMs: number;
  private sessions = new Map<string, AcpAgentSession>();

  constructor(config: BaseDriverConfig, options: AcpDriverOptions = {}) {
    // The default Claude CLI wrapper protocol is not a complete usage source.
    // Compatible custom adapters must opt in explicitly to metered execution.
    super({
      ...config,
      capabilities: {
        ...config.capabilities,
        usageAccounting: options.usageAccounting === true,
      },
    });
    this.agentBinary = options.agentBinary ?? "claude";
    this.agentArgs = options.agentArgs ?? [
      "--print",
      "--output-format",
      "stream-json",
    ];
    this.agentEnv = options.agentEnv ?? {};
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? 60000;
    this.verboseProtocol = options.verboseProtocol ?? false;
    this.maxHistoryMessages = options.maxHistoryMessages ?? 100;
    this.outputDrainTimeoutMs = options.outputDrainTimeoutMs ?? 5000;
    if (
      !Number.isFinite(this.outputDrainTimeoutMs) ||
      this.outputDrainTimeoutMs <= 0
    ) {
      throw new Error("outputDrainTimeoutMs must be a positive finite number");
    }
  }

  // ============================================================================
  // Abstract method implementations
  // ============================================================================

  protected async doHealthCheck(): Promise<boolean> {
    // Check if agent binary exists and is executable
    try {
      const result = await Bun.spawn([this.agentBinary, "--version"], {
        stdout: "pipe",
        stderr: "pipe",
      }).exited;
      return result === 0;
    } catch {
      // Binary not found or not executable
      return false;
    }
  }

  protected async doSpawn(config: AgentConfig): Promise<Agent> {
    // Build arguments for the agent process
    const args = [
      ...this.agentArgs,
      "--working-directory",
      config.workingDirectory,
    ];

    if (config.model) {
      args.push("--model", config.model);
    }

    if (config.systemPrompt) {
      args.push("--system-prompt", config.systemPrompt);
    }

    // Spawn the agent process
    const agentProcess = spawn([this.agentBinary, ...args], {
      cwd: config.workingDirectory,
      env: {
        ...Bun.env,
        ...this.agentEnv,
        // Pass CAAM account credentials if available
        ...(config.accountId ? { FLYWHEEL_ACCOUNT_ID: config.accountId } : {}),
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });

    // Create session
    const session: AcpAgentSession = {
      config,
      process: agentProcess,
      rpcId: 0,
      pendingRequests: new Map(),
      pendingToolCalls: new Map(),
      checkpoints: new Map(),
      conversationHistory: [],
      inputBuffer: "",
      tokenUsage: {
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
      },
      messageUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      billedMessageUsage: {
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
      },
      messageModel: config.model,
      messageInterrupted: false,
      outputDrained: Promise.resolve(),
    };

    this.sessions.set(config.id, session);

    // Start reading stdout/stderr
    this.readProcessOutput(config.id, session);

    // Log spawn
    logDriver("info", this.driverType, "action=spawn", {
      agentId: config.id,
      binary: this.agentBinary,
      workingDirectory: config.workingDirectory,
      pid: agentProcess.pid,
    });

    // Return agent state
    const now = new Date();
    return {
      id: config.id,
      config,
      driverId: this.driverId,
      driverType: this.driverType,
      activityState: "idle",
      tokenUsage: session.tokenUsage,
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
      content: [{ type: "text", text: message }],
      timestamp: new Date(),
    });

    // Prune history to prevent unbounded growth
    this.pruneConversationHistory(session);

    // Send message to agent process via stdin
    // The message format depends on the agent's protocol
    const stdinMessage = `${message}\n`;

    try {
      const stdin = session.process.stdin;
      if (stdin && typeof stdin !== "number") {
        stdin.write(stdinMessage);
        if (typeof stdin.flush === "function") {
          stdin.flush();
        }
      } else {
        throw new Error("stdin not available");
      }
    } catch (err) {
      throw new Error(`Failed to send message to agent: ${err}`);
    }

    // Note: State is already set to "thinking" by base driver's send() method

    return { messageId, queued: false };
  }

  protected async doTerminate(
    agentId: string,
    graceful: boolean,
  ): Promise<void> {
    const session = this.sessions.get(agentId);
    if (!session) return;

    // Cancel all pending requests
    for (const [, pending] of session.pendingRequests) {
      clearTimeout(pending.timeout);
      pending.reject(new Error("Agent terminated"));
    }
    session.pendingRequests.clear();

    // Log termination
    logDriver("info", this.driverType, "action=terminate", {
      agentId,
      graceful,
      pid: session.process.pid,
    });

    // Terminate the process. It may already have exited while a descendant
    // still holds an inherited stdout/stderr pipe open.
    if (session.process.exitCode === null && graceful) {
      // Send SIGTERM and wait for graceful shutdown
      session.process.kill("SIGTERM");
      // Wait up to 5 seconds for graceful shutdown
      const timeout = setTimeout(() => {
        session.process.kill("SIGKILL");
      }, 5000);
      await session.process.exited;
      clearTimeout(timeout);
    } else if (session.process.exitCode === null) {
      session.process.kill("SIGKILL");
      await session.process.exited;
    }
    await this.waitForOutputDrain(agentId, session);
    this.settleMessageUsage(agentId, session, false);

    // Clean up session
    this.sessions.delete(agentId);
  }

  protected async doInterrupt(agentId: string): Promise<void> {
    const session = this.sessions.get(agentId);
    if (!session) {
      throw new Error(`Session not found for agent: ${agentId}`);
    }

    // Send SIGINT to interrupt current operation
    session.messageInterrupted = true;
    session.process.kill("SIGINT");
    this.settleMessageUsage(agentId, session, false);

    logDriver("info", this.driverType, "action=interrupt", {
      agentId,
      pid: session.process.pid,
    });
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
      tokenUsage: { ...session.tokenUsage },
      description,
      tags: undefined,
      conversationHistory: [...session.conversationHistory],
      toolState: {},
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

    return checkpoint;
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

    // Restore conversation history
    session.conversationHistory = [
      ...checkpoint.conversationHistory,
    ] as typeof session.conversationHistory;
    session.tokenUsage = { ...checkpoint.tokenUsage };

    // Set token usage in base driver (replace, not accumulate)
    this.setTokenUsage(agentId, checkpoint.tokenUsage);

    logDriver("info", this.driverType, "action=checkpoint_restore", {
      agentId,
      checkpointId,
      historyLength: session.conversationHistory.length,
    });

    // Return current state
    const state = await this.getState(agentId);
    return {
      ...state,
      driverId: this.driverId,
      driverType: this.driverType,
    };
  }

  // ============================================================================
  // Private methods
  // ============================================================================

  /**
   * Read and process output from the agent process.
   */
  private async readProcessOutput(
    agentId: string,
    session: AcpAgentSession,
  ): Promise<void> {
    const stdout = session.process.stdout;
    const stderr = session.process.stderr;

    const readers: Promise<void>[] = [];
    // Read stdout for main output
    if (stdout && typeof stdout !== "number") {
      readers.push(this.readStream(agentId, session, stdout, "stdout"));
    }

    // Read stderr for errors/warnings
    if (stderr && typeof stderr !== "number") {
      readers.push(this.readStream(agentId, session, stderr, "stderr"));
    }
    session.outputDrained = Promise.all(readers).then(() => {});

    // Handle process exit
    void session.process.exited
      .then(async (exitCode) => {
        if (this.sessions.get(agentId) !== session) return;
        for (const pending of session.pendingRequests.values()) {
          clearTimeout(pending.timeout);
          pending.reject(new Error("Agent process exited"));
        }
        session.pendingRequests.clear();
        try {
          await this.waitForOutputDrain(agentId, session);
        } catch (error) {
          if (this.sessions.get(agentId) !== session) return;
          this.emitEvent(agentId, {
            type: "error",
            agentId,
            timestamp: new Date(),
            error: error instanceof Error ? error : new Error(String(error)),
            recoverable: true,
          });
          this.updateState(agentId, { activityState: "error" });
          // Leave the accounting observer attached for late data, but report
          // the failed exit immediately instead of showing a working agent.
          void session.outputDrained
            .then(() => {
              this.finishProcessExit(agentId, session, exitCode);
            })
            .catch((drainError) => {
              logDriver("error", this.driverType, "late_output_drain_error", {
                agentId,
                error: String(drainError),
              });
            });
          return;
        }
        this.finishProcessExit(agentId, session, exitCode);
      })
      .catch((error) => {
        logDriver("error", this.driverType, "process_exit_error", {
          agentId,
          error: String(error),
        });
      });
  }

  private async waitForOutputDrain(
    agentId: string,
    session: AcpAgentSession,
  ): Promise<void> {
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        session.outputDrained,
        new Promise<never>((_, reject) => {
          deadline = setTimeout(
            () =>
              reject(
                new Error(
                  "Agent output pipes did not close after process exit; session retained for accounting and a termination retry",
                ),
              ),
            this.outputDrainTimeoutMs,
          );
        }),
      ]);
    } catch (error) {
      this.settleMessageUsage(agentId, session, false);
      throw error;
    } finally {
      if (deadline) clearTimeout(deadline);
    }
  }

  private finishProcessExit(
    agentId: string,
    session: AcpAgentSession,
    exitCode: number,
  ): void {
    if (this.sessions.get(agentId) !== session) return;
    this.settleMessageUsage(agentId, session, false);
    this.emitEvent(agentId, {
      type: "terminated",
      agentId,
      timestamp: new Date(),
      reason: exitCode === 0 ? "normal" : "error",
      exitCode,
    });
    const state = this.agents.get(agentId);
    if (state) {
      if (state.stallCheckInterval) clearInterval(state.stallCheckInterval);
      state.eventSubscribers.clear();
      this.agents.delete(agentId);
    }
    this.sessions.delete(agentId);
  }

  /**
   * Read from a stream and process the output.
   */
  private readStream(
    agentId: string,
    session: AcpAgentSession,
    stream: ReadableStream<Uint8Array>,
    type: "stdout" | "stderr",
  ): Promise<void> {
    const decoder = new TextDecoder();
    const reader = stream.getReader();

    const read = async (): Promise<void> => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            // Flush any remaining bytes from the decoder
            const remaining = decoder.decode();
            if (remaining) {
              if (type === "stdout") {
                this.processStdout(agentId, session, remaining);
              } else {
                this.processStderr(agentId, session, remaining);
              }
            }
            if (type === "stdout" && session.inputBuffer.trim()) {
              this.processStdout(agentId, session, "\n");
            }
            break;
          }

          // Use stream: true to handle multi-byte UTF-8 characters split across chunks
          const text = decoder.decode(value, { stream: true });
          if (type === "stdout") {
            this.processStdout(agentId, session, text);
          } else {
            this.processStderr(agentId, session, text);
          }
        }
      } catch (err) {
        if (!this.sessions.has(agentId)) return; // Session was terminated
        logDriver("error", this.driverType, `${type}_read_error`, {
          agentId,
          error: String(err),
        });
      } finally {
        reader.releaseLock();
      }
    };

    return read();
  }

  /**
   * Process stdout output from the agent.
   * This handles both streaming JSON and plain text output.
   */
  private processStdout(
    agentId: string,
    session: AcpAgentSession,
    text: string,
  ): void {
    // Append to input buffer for line-based parsing
    session.inputBuffer += text;

    // Process complete lines
    const lines = session.inputBuffer.split("\n");
    session.inputBuffer = lines.pop() ?? ""; // Keep incomplete line in buffer

    for (const line of lines) {
      if (!line.trim()) continue;

      // Try to parse as JSON (stream-json format)
      try {
        const event = JSON.parse(line);
        if (this.handleJsonRpcResponse(session, event)) {
          continue;
        }
        this.handleAcpEvent(agentId, session, event);
      } catch {
        // Not JSON, treat as plain text output
        this.addOutput(agentId, {
          timestamp: new Date(),
          type: "text",
          content: line,
        });
      }
    }
  }

  /**
   * Process stderr output from the agent.
   */
  private processStderr(
    agentId: string,
    _session: AcpAgentSession,
    text: string,
  ): void {
    // Log stderr as system/error output
    this.addOutput(agentId, {
      timestamp: new Date(),
      type: "system",
      content: text.trim(),
      metadata: { source: "stderr" },
    });
  }

  /**
   * Handle an ACP event from the agent.
   */
  private handleAcpEvent(
    agentId: string,
    session: AcpAgentSession,
    event: Record<string, unknown>,
  ): void {
    if (this.verboseProtocol) {
      logDriver("debug", this.driverType, "acp_event", { event });
    }

    const eventType = event["type"] as string;

    switch (eventType) {
      case "message_start":
        this.settleMessageUsage(agentId, session, false);
        session.messageUsage = {
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
        };
        session.billedMessageUsage = {
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
        };
        session.messageInterrupted = false;
        session.messageModel = session.config.model;
        if (event["message"] && typeof event["message"] === "object") {
          const message = event["message"] as Record<string, unknown>;
          if (typeof message["model"] === "string")
            session.messageModel = message["model"];
          this.handleMessageDelta(agentId, session, message);
        }
        this.updateState(agentId, { activityState: "working" });
        break;

      case "content_block_start":
        this.handleContentBlockStart(agentId, session, event);
        break;

      case "content_block_delta":
        this.handleContentBlockDelta(agentId, session, event);
        break;

      case "content_block_stop":
        this.handleContentBlockStop(agentId, session, event);
        break;

      case "message_delta":
        this.handleMessageDelta(agentId, session, event);
        break;

      case "message_stop":
        this.settleMessageUsage(agentId, session, !session.messageInterrupted);
        this.updateState(agentId, { activityState: "idle" });
        break;

      case "tool_use":
        this.handleToolUse(agentId, session, event);
        break;

      case "tool_result":
        this.handleToolResult(agentId, session, event);
        break;

      case "error":
        this.settleMessageUsage(agentId, session, false);
        this.handleError(agentId, event);
        break;

      default:
        // Unknown event type, log for debugging
        if (this.verboseProtocol) {
          logDriver("debug", this.driverType, "unknown_acp_event", {
            eventType,
          });
        }
    }
  }

  private handleJsonRpcResponse(
    session: AcpAgentSession,
    event: Record<string, unknown>,
  ): boolean {
    if (event["jsonrpc"] !== "2.0" || !("id" in event)) {
      return false;
    }

    const id = event["id"] as number | string | null;
    if (id === null || id === undefined) {
      return true;
    }

    const pending = session.pendingRequests.get(id);
    if (!pending) {
      return true;
    }

    clearTimeout(pending.timeout);
    session.pendingRequests.delete(id);

    if ("error" in event && event["error"]) {
      const error = event["error"] as JsonRpcError;
      pending.reject(new Error(error.message));
      return true;
    }

    pending.resolve(event["result"]);
    return true;
  }

  private handleContentBlockStart(
    agentId: string,
    _session: AcpAgentSession,
    event: Record<string, unknown>,
  ): void {
    const contentBlock = event["content_block"] as Record<string, unknown>;
    if (!contentBlock) return;

    const blockType = contentBlock["type"] as string;

    if (blockType === "tool_use") {
      // Starting a tool call (tool_call_start emitted when tool_use event arrives)
      this.updateState(agentId, { activityState: "tool_calling" });
    }
  }

  private handleContentBlockDelta(
    agentId: string,
    _session: AcpAgentSession,
    event: Record<string, unknown>,
  ): void {
    const delta = event["delta"] as Record<string, unknown>;
    if (!delta) return;

    const deltaType = delta["type"] as string;

    if (deltaType === "text_delta") {
      const text = delta["text"] as string;
      if (text) {
        this.addOutput(agentId, {
          timestamp: new Date(),
          type: "text",
          content: text,
        });
      }
    } else if (deltaType === "thinking_delta") {
      const thinking = delta["thinking"] as string;
      if (thinking) {
        this.addOutput(agentId, {
          timestamp: new Date(),
          type: "thinking",
          content: thinking,
        });
      }
    } else if (deltaType === "input_json_delta") {
      // Tool input being streamed - we could accumulate this
      // For now, just log in verbose mode
      if (this.verboseProtocol) {
        logDriver("debug", this.driverType, "tool_input_delta", {
          partial: delta["partial_json"],
        });
      }
    }
  }

  private handleContentBlockStop(
    _agentId: string,
    _session: AcpAgentSession,
    event: Record<string, unknown>,
  ): void {
    // Content block completed
    const index = event["index"] as number;
    if (this.verboseProtocol) {
      logDriver("debug", this.driverType, "content_block_stop", { index });
    }
  }

  private handleMessageDelta(
    _agentId: string,
    session: AcpAgentSession,
    event: Record<string, unknown>,
  ): void {
    // Update token usage if provided
    const usage = event["usage"] as Record<string, unknown> | undefined;
    if (usage) {
      // Stream usage is cumulative within a message. Retain missing fields
      // and do not charge every cumulative output delta as a new request.
      const current = session.messageUsage;
      const readCount = (key: string, previous: number, source = usage) => {
        const value = source[key];
        if (value === undefined) return previous;
        if (
          typeof value !== "number" ||
          !Number.isSafeInteger(value) ||
          value < 0
        )
          throw new Error(`Invalid ACP ${key}`);
        return Math.max(previous, value);
      };
      const inputTokens = readCount(
        "input_tokens",
        current.promptTokens -
          (current.cachedTokens ?? 0) -
          (current.cacheCreationTokens ?? 0),
      );
      const cachedTokens = readCount(
        "cache_read_input_tokens",
        current.cachedTokens ?? 0,
      );
      const cacheCreationTokens = readCount(
        "cache_creation_input_tokens",
        current.cacheCreationTokens ?? 0,
      );
      const creation = usage["cache_creation"];
      if (
        creation !== undefined &&
        (creation === null ||
          typeof creation !== "object" ||
          Array.isArray(creation))
      ) {
        throw new Error("Invalid ACP cache_creation usage");
      }
      const creationValues = (creation ?? {}) as Record<string, unknown>;
      const cacheCreation1hTokens = readCount(
        "ephemeral_1h_input_tokens",
        current.cacheCreation1hTokens ?? 0,
        creationValues,
      );
      if (
        cacheCreation1hTokens > cacheCreationTokens ||
        (creationValues["ephemeral_5m_input_tokens"] !== undefined &&
          readCount("ephemeral_5m_input_tokens", 0, creationValues) +
            cacheCreation1hTokens !==
            cacheCreationTokens)
      ) {
        throw new Error("Inconsistent ACP cache creation token counts");
      }
      const completionTokens = readCount(
        "output_tokens",
        current.completionTokens,
      );
      const promptTokens = inputTokens + cachedTokens + cacheCreationTokens;
      if (!Number.isSafeInteger(promptTokens + completionTokens))
        throw new Error("Invalid ACP total token count");
      session.messageUsage = {
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
        ...(cachedTokens > 0 && { cachedTokens }),
        ...(cacheCreationTokens > 0 && { cacheCreationTokens }),
        ...(cacheCreation1hTokens > 0 && { cacheCreation1hTokens }),
      };
    }
  }

  private settleMessageUsage(
    agentId: string,
    session: AcpAgentSession,
    success: boolean,
  ): void {
    const promptTokens =
      session.messageUsage.promptTokens -
      session.billedMessageUsage.promptTokens;
    const completionTokens =
      session.messageUsage.completionTokens -
      session.billedMessageUsage.completionTokens;
    if (promptTokens === 0 && completionTokens === 0) return;
    const cachedTokens =
      (session.messageUsage.cachedTokens ?? 0) -
      (session.billedMessageUsage.cachedTokens ?? 0);
    const cacheCreationTokens =
      (session.messageUsage.cacheCreationTokens ?? 0) -
      (session.billedMessageUsage.cacheCreationTokens ?? 0);
    const cacheCreation1hTokens =
      (session.messageUsage.cacheCreation1hTokens ?? 0) -
      (session.billedMessageUsage.cacheCreation1hTokens ?? 0);
    const increment: TokenUsage = {
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
      ...(cachedTokens > 0 && { cachedTokens }),
      ...(cacheCreationTokens > 0 && { cacheCreationTokens }),
      ...(cacheCreation1hTokens > 0 && { cacheCreation1hTokens }),
    };
    session.billedMessageUsage = { ...session.messageUsage };
    session.tokenUsage = {
      promptTokens: session.tokenUsage.promptTokens + promptTokens,
      completionTokens: session.tokenUsage.completionTokens + completionTokens,
      totalTokens: session.tokenUsage.totalTokens + increment.totalTokens,
      ...((cachedTokens > 0 ||
        session.tokenUsage.cachedTokens !== undefined) && {
        cachedTokens: (session.tokenUsage.cachedTokens ?? 0) + cachedTokens,
      }),
      ...((cacheCreationTokens > 0 ||
        session.tokenUsage.cacheCreationTokens !== undefined) && {
        cacheCreationTokens:
          (session.tokenUsage.cacheCreationTokens ?? 0) + cacheCreationTokens,
      }),
      ...((cacheCreation1hTokens > 0 ||
        session.tokenUsage.cacheCreation1hTokens !== undefined) && {
        cacheCreation1hTokens:
          (session.tokenUsage.cacheCreation1hTokens ?? 0) +
          cacheCreation1hTokens,
      }),
    };
    this.updateTokenUsage(agentId, increment, {
      model: session.messageModel,
      success,
    });
  }

  private handleToolUse(
    agentId: string,
    session: AcpAgentSession,
    event: Record<string, unknown>,
  ): void {
    const toolCall: AcpToolCall = {
      tool_id: event["id"] as string,
      tool_name: event["name"] as string,
      input: event["input"] as Record<string, unknown>,
    };

    // Track this tool call for correlation with result
    session.pendingToolCalls.set(toolCall.tool_id, {
      name: toolCall.tool_name,
      startTime: Date.now(),
    });

    this.updateState(agentId, { activityState: "tool_calling" });

    this.emitEvent(agentId, {
      type: "tool_call_start",
      agentId,
      timestamp: new Date(),
      toolName: toolCall.tool_name,
      toolId: toolCall.tool_id,
      input: toolCall.input,
    });

    // Handle file operations specially
    if (this.isFileOperation(toolCall.tool_name)) {
      this.emitFileOperationEvent(agentId, toolCall);
    }

    // Add tool use to output
    this.addOutput(agentId, {
      timestamp: new Date(),
      type: "tool_use",
      content: JSON.stringify({
        tool: toolCall.tool_name,
        input: toolCall.input,
      }),
      metadata: { toolId: toolCall.tool_id },
    });
  }

  private handleToolResult(
    agentId: string,
    session: AcpAgentSession,
    event: Record<string, unknown>,
  ): void {
    const toolResult: AcpToolResult = {
      tool_id: event["tool_use_id"] as string,
      output: event["content"],
      is_error: (event["is_error"] as boolean) ?? false,
    };

    // Look up the tool call info for name and duration calculation
    const toolCallInfo = session.pendingToolCalls.get(toolResult.tool_id);
    const toolName = toolCallInfo?.name ?? "unknown";
    const durationMs = toolCallInfo ? Date.now() - toolCallInfo.startTime : 0;

    // Clean up the pending tool call
    session.pendingToolCalls.delete(toolResult.tool_id);

    this.emitEvent(agentId, {
      type: "tool_call_end",
      agentId,
      timestamp: new Date(),
      toolName,
      toolId: toolResult.tool_id,
      output: toolResult.output,
      success: !toolResult.is_error,
      durationMs,
    });

    this.updateState(agentId, { activityState: "working" });

    // Add tool result to output
    this.addOutput(agentId, {
      timestamp: new Date(),
      type: "tool_result",
      content:
        typeof toolResult.output === "string"
          ? toolResult.output
          : this.safeStringify(toolResult.output),
      metadata: { toolId: toolResult.tool_id, isError: toolResult.is_error },
    });
  }

  private handleError(agentId: string, event: Record<string, unknown>): void {
    const error = new Error(
      (event["message"] as string) ?? "Unknown ACP error",
    );

    this.emitEvent(agentId, {
      type: "error",
      agentId,
      timestamp: new Date(),
      error,
      recoverable: true,
    });

    this.updateState(agentId, { activityState: "error" });
  }

  private isFileOperation(toolName: string): boolean {
    const fileTools = ["Read", "Write", "Edit", "Glob", "Grep"];
    return fileTools.includes(toolName);
  }

  private emitFileOperationEvent(agentId: string, toolCall: AcpToolCall): void {
    let operation: "read" | "write" | "edit";
    let path: string;

    switch (toolCall.tool_name) {
      case "Read":
        operation = "read";
        path = (toolCall.input["file_path"] as string) ?? "";
        break;
      case "Write":
        operation = "write";
        path = (toolCall.input["file_path"] as string) ?? "";
        break;
      case "Edit":
        operation = "edit";
        path = (toolCall.input["file_path"] as string) ?? "";
        break;
      default:
        return; // Not a simple file operation
    }

    this.emitEvent(agentId, {
      type:
        operation === "read"
          ? "file_read"
          : operation === "write"
            ? "file_write"
            : "file_edit",
      agentId,
      timestamp: new Date(),
      path,
      operation,
      success: true, // We don't know yet; will update on tool result
    });
  }

  private safeStringify(value: unknown): string {
    try {
      return JSON.stringify(value);
    } catch {
      return "[unserializable output]";
    }
  }

  /**
   * Prune conversation history to prevent unbounded memory growth.
   * Preserves the first message (typically system prompt) and keeps
   * the most recent messages up to maxHistoryMessages.
   */
  private pruneConversationHistory(session: AcpAgentSession): void {
    const history = session.conversationHistory;
    const max = this.maxHistoryMessages;

    if (history.length <= max) {
      return;
    }

    // Keep first message (system prompt) + most recent (max - 1) messages
    const firstMessage = history[0];
    if (!firstMessage) {
      // Edge case: empty history, nothing to prune
      return;
    }
    const recentMessages = history.slice(-(max - 1));
    session.conversationHistory = [firstMessage, ...recentMessages];

    logDriver("debug", this.driverType, "history_pruned", {
      previousLength: history.length,
      newLength: session.conversationHistory.length,
      maxHistoryMessages: max,
    });
  }
}

/**
 * Factory function to create an ACP driver.
 */
export async function createAcpDriver(
  options?: AcpDriverOptions,
): Promise<AcpDriver> {
  const config = createDriverOptions("acp", options);
  const driver = new AcpDriver(config, options);

  // Verify health
  if (!(await driver.isHealthy())) {
    logDriver("warn", "acp", "driver_unhealthy", {
      reason: "agent_binary_unavailable",
    });
  }

  return driver;
}
