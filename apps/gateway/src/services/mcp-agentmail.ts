import {
  AgentMailClientError,
  type AgentMailResourceReader,
  type AgentMailToolCaller,
  type AgentMailToolCallOptions,
} from "@flywheel/flywheel-clients";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  recordFailure,
  recordSuccess,
  shouldCheck,
} from "./circuit-breaker.service";
import { createChildLogger } from "./logger";

export interface McpAgentMailConfig {
  command?: string;
  args?: string[];
  url?: string;
  bearerToken?: string;
  clientName: string;
  clientVersion: string;
}

export interface McpAgentMailTransport {
  callTool: AgentMailToolCaller;
  readResource: AgentMailResourceReader;
  close: () => Promise<void>;
}

/**
 * A failed send may already have committed on the server. Never queue or replay
 * it implicitly, and never turn an unavailable inbox into a successful empty one.
 */
export function withAgentMailCircuitBreaker(
  rawCaller: AgentMailToolCaller,
): AgentMailToolCaller {
  return async (toolName, input, options) => {
    if (!shouldCheck("agentmail")) {
      throw new AgentMailClientError(
        "transport",
        "Agent Mail is temporarily unavailable; the request was not sent",
        { tool: toolName, outcome: "not_started" },
      );
    }

    try {
      const result = await rawCaller(toolName, input, options);
      recordSuccess("agentmail");

      return result;
    } catch (error) {
      // A tool-level rejection still proves that the transport is reachable.
      if (
        error instanceof AgentMailClientError &&
        error.kind === "tool_error"
      ) {
        recordSuccess("agentmail");
      } else recordFailure("agentmail");
      throw error;
    }
  };
}

function parseArgs(value: string): string[] {
  const trimmed = value.trim();
  if (trimmed.length === 0) return [];
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (
        !Array.isArray(parsed) ||
        parsed.some((entry) => typeof entry !== "string")
      )
        throw new Error("Invalid argument array");
      return parsed;
    } catch {
      // Command arguments may contain credentials. Never include them in logs.
      throw new Error(
        "AGENT_MAIL_MCP_ARGS must be a valid JSON array of strings",
      );
    }
  }
  return trimmed.split(/\s+/).filter(Boolean);
}

export function getAgentMailConfigFromEnv(): McpAgentMailConfig | undefined {
  const url = process.env["AGENT_MAIL_MCP_URL"]?.trim();
  const command = process.env["AGENT_MAIL_MCP_COMMAND"]?.trim();
  if (!url && !command) {
    if (process.env["AGENT_MAIL_MCP_ENABLED"] === "true") {
      throw new Error(
        "AGENT_MAIL_MCP_ENABLED requires an explicit AGENT_MAIL_MCP_URL or AGENT_MAIL_MCP_COMMAND with AGENT_MAIL_MCP_ARGS",
      );
    }
    return undefined;
  }
  const argsRaw = process.env["AGENT_MAIL_MCP_ARGS"];
  if (command && argsRaw === undefined) {
    throw new Error(
      "AGENT_MAIL_MCP_COMMAND requires explicit AGENT_MAIL_MCP_ARGS; use [] for a command that needs no arguments",
    );
  }
  const args = command ? parseArgs(argsRaw!) : [];
  const clientName =
    process.env["AGENT_MAIL_MCP_CLIENT_NAME"] ?? "flywheel-gateway";

  const envVersion =
    process.env["AGENT_MAIL_MCP_CLIENT_VERSION"] ??
    process.env["GATEWAY_VERSION"];

  const clientVersion = envVersion ?? "0.1.0";

  const config: McpAgentMailConfig = {
    clientName,
    clientVersion,
    ...(command && { command, args }),
    ...(url && { url }),
    ...(process.env["AGENT_MAIL_MCP_TOKEN"] && {
      bearerToken: process.env["AGENT_MAIL_MCP_TOKEN"],
    }),
  };
  validateTransportConfig(config);
  return config;
}

function validateTransportConfig(config: McpAgentMailConfig): URL | undefined {
  if (Boolean(config.url) === Boolean(config.command?.trim())) {
    throw new Error(
      "Configure exactly one Agent Mail MCP URL or subprocess command",
    );
  }
  if (!config.url) return undefined;
  let url: URL;
  try {
    url = new URL(config.url);
  } catch {
    throw new Error(
      "Agent Mail MCP URL must be a valid HTTP(S) URL without URL credentials",
    );
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password
  ) {
    throw new Error(
      "Agent Mail MCP URL must use HTTP(S) without URL credentials",
    );
  }
  return url;
}

function normalizeToolResult(result: unknown, tool: string): unknown {
  if (!result || typeof result !== "object") {
    return result;
  }

  const envelope = result as {
    content?: unknown;
    structuredContent?: unknown;
    isError?: boolean;
  };
  const content = Array.isArray(envelope.content) ? envelope.content : [];
  const text = content
    .filter(
      (item) =>
        item &&
        typeof item === "object" &&
        item.type === "text" &&
        typeof item.text === "string",
    )
    .map((item) => item.text as string)
    .join("\n");
  let payload = envelope.structuredContent;
  if (payload === undefined && text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = text;
    }
  }
  if (envelope.isError) {
    const body =
      payload && typeof payload === "object"
        ? (payload as Record<string, unknown>)
        : {};
    const error =
      body["error"] && typeof body["error"] === "object"
        ? (body["error"] as Record<string, unknown>)
        : body;
    const message =
      typeof error["message"] === "string" ? error["message"] : text;
    const code = error["type"] ?? error["code"];
    throw new AgentMailClientError(
      "tool_error",
      message || `Agent Mail rejected ${tool}`,
      {
        tool,
        outcome: "unknown",
        ...(typeof code === "string" && { remoteCode: code }),
      },
    );
  }
  // FastMCP wraps typed non-object outputs in structuredContent.result.
  // Agent Mail's list tools return arrays; unwrap only that documented shape,
  // never an arbitrary object or a mutation receipt with a "result" field.
  if (
    ["fetch_inbox", "search_messages"].some((name) => tool.endsWith(name)) &&
    payload &&
    typeof payload === "object" &&
    Object.keys(payload).length === 1 &&
    "result" in payload &&
    Array.isArray(payload.result)
  )
    return payload.result;
  return payload ?? result;
}

export function createMcpAgentMailTransport(
  config: McpAgentMailConfig,
): McpAgentMailTransport {
  const url = validateTransportConfig(config);

  const log = createChildLogger({
    component: "agentmail-mcp",
    transport: url ? "http" : "stdio",
  });
  let clientPromise: Promise<Client> | null = null;
  let closed = false;

  const getClient = async () => {
    if (closed) throw new Error("Agent Mail transport is closed");
    if (!clientPromise) {
      clientPromise = (async () => {
        const transport = url
          ? new StreamableHTTPClientTransport(url, {
              ...(config.bearerToken && {
                requestInit: {
                  headers: { Authorization: `Bearer ${config.bearerToken}` },
                },
              }),
              reconnectionOptions: {
                maxRetries: 0,
                maxReconnectionDelay: 1000,
                initialReconnectionDelay: 1000,
                reconnectionDelayGrowFactor: 1,
              },
            })
          : new StdioClientTransport({
              command: config.command!,
              args: config.args ?? [],
            });
        const client = new Client({
          name: config.clientName,
          version: config.clientVersion,
        });
        try {
          // SDK 1.26's HTTP sessionId getter includes undefined while Transport
          // declares an optional string; both are the SDK's own transports.
          await client.connect(transport as Transport, { timeout: 10000 });
        } catch (error) {
          await client.close().catch(() => undefined);
          throw error;
        }
        client.onclose = () => {
          clientPromise = null;
        };
        log.info("Agent Mail MCP client connected");
        return client;
      })().catch((error) => {
        clientPromise = null;
        log.error("Failed to connect Agent Mail MCP client");
        throw error;
      });
    }
    return clientPromise;
  };

  const requestOptions = (options?: AgentMailToolCallOptions) => ({
    ...(options?.signal && { signal: options.signal }),
    timeout: options?.timeoutMs ?? 30000,
  });

  const invoke = async (
    toolName: string,
    options: AgentMailToolCallOptions | undefined,
    operation: (client: Client) => Promise<unknown>,
  ) => {
    if (options?.signal?.aborted) {
      throw new AgentMailClientError("transport", "Tool call aborted", {
        tool: toolName,
        outcome: "not_started",
      });
    }

    const start = performance.now();
    let attempted = false;
    try {
      const client = await getClient();
      if (options?.signal?.aborted) throw new Error("Tool call aborted");
      attempted = true;
      return await operation(client);
    } catch (error) {
      if (error instanceof AgentMailClientError) throw error;
      throw new AgentMailClientError(
        "transport",
        `Agent Mail ${toolName} failed; ${attempted ? "the remote outcome is unknown" : "the request was not sent"}`,
        {
          tool: toolName,
          outcome: attempted ? "unknown" : "not_started",
          cause: error,
        },
      );
    } finally {
      log.debug(
        {
          toolName,
          correlationId: options?.correlationId,
          latencyMs: Math.round(performance.now() - start),
        },
        "Agent Mail MCP tool call completed",
      );
    }
  };

  const callTool = withAgentMailCircuitBreaker((tool, input, options) =>
    invoke(tool, options, async (client) => {
      const result = await client.callTool(
        { name: tool, arguments: input as Record<string, unknown> },
        undefined,
        requestOptions(options),
      );
      return normalizeToolResult(result, tool);
    }),
  );
  const resourceCall = withAgentMailCircuitBreaker((_tool, input, options) =>
    invoke("resources/read", options, async (client) => {
      const result = await client.readResource(
        { uri: String(input) },
        requestOptions(options),
      );
      const contents = result.contents;
      if (contents.length !== 1 || !contents[0] || !("text" in contents[0])) {
        throw new AgentMailClientError(
          "response_validation",
          "Agent Mail returned an invalid resource response",
          { tool: "resources/read" },
        );
      }
      try {
        return JSON.parse(contents[0].text);
      } catch {
        throw new AgentMailClientError(
          "response_validation",
          "Agent Mail resource is not valid JSON",
          { tool: "resources/read" },
        );
      }
    }),
  );
  return {
    callTool,
    readResource: (uri, options) =>
      resourceCall("resources/read", uri, options),
    close: async () => {
      closed = true;
      const client = await clientPromise?.catch(() => null);
      clientPromise = null;
      await client?.close();
    },
  };
}

export function registerAgentMailToolCallerFromEnv(): boolean {
  const config = getAgentMailConfigFromEnv();
  if (!config) {
    return false;
  }

  const transport = createMcpAgentMailTransport(config);
  registerGlobalToolCaller(
    "agentMailCallTool",
    transport.callTool,
    transport.readResource,
  );

  return true;
}

export function registerGlobalToolCaller(
  _key: "agentMailCallTool",
  caller: AgentMailToolCaller,
  readResource?: AgentMailResourceReader,
): void {
  const globalAny = globalThis as {
    agentMailCallTool?: AgentMailToolCaller;
    agentMailReadResource?: AgentMailResourceReader;
  };

  if (!globalAny.agentMailCallTool) {
    globalAny.agentMailCallTool = caller;
    if (readResource) globalAny.agentMailReadResource = readResource;
  }
}
