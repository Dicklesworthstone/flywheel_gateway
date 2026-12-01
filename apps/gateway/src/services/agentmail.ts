import {
  type AgentMailClient,
  AgentMailClientError,
  type AgentMailResourceReader,
  type AgentMailToolCaller,
  createAgentMailClient,
  mapAgentMailError,
} from "@flywheel/flywheel-clients";

export interface AgentMailServiceConfig {
  callTool: AgentMailToolCaller;
  readResource?: AgentMailResourceReader;
  toolPrefix?: string;
  defaultTtlSeconds?: number;
}

export interface AgentMailService {
  client: AgentMailClient;
  mapError: typeof mapAgentMailError;
}

function getAgentMailToolCaller(): AgentMailToolCaller | undefined {
  const globalAny = globalThis as {
    agentMailCallTool?: AgentMailToolCaller;
  };
  return globalAny.agentMailCallTool;
}

function getAgentMailResourceReader(): AgentMailResourceReader | undefined {
  return (globalThis as { agentMailReadResource?: AgentMailResourceReader })
    .agentMailReadResource;
}

function createFallbackCaller(): AgentMailToolCaller {
  return async (toolName: string) => {
    throw new AgentMailClientError(
      "transport",
      "Agent Mail MCP tool caller not configured",
      {
        tool: toolName,
        outcome: "not_started",
      },
    );
  };
}

export function createAgentMailService(
  config: AgentMailServiceConfig,
): AgentMailService {
  return {
    client: createAgentMailClient(config),
    mapError: mapAgentMailError,
  };
}

export function createAgentMailServiceFromEnv(): AgentMailService {
  const callTool = getAgentMailToolCaller() ?? createFallbackCaller();
  const readResource = getAgentMailResourceReader();
  const toolPrefix = process.env["AGENT_MAIL_TOOL_PREFIX"];
  const defaultTtlRaw = process.env["AGENT_MAIL_DEFAULT_TTL_SECONDS"];
  const parsedDefaultTtlSeconds =
    defaultTtlRaw && /^\d+$/.test(defaultTtlRaw)
      ? Number(defaultTtlRaw)
      : undefined;
  const defaultTtlSeconds =
    parsedDefaultTtlSeconds !== undefined &&
    Number.isSafeInteger(parsedDefaultTtlSeconds) &&
    parsedDefaultTtlSeconds >= 60
      ? parsedDefaultTtlSeconds
      : undefined;

  // Build config conditionally (for exactOptionalPropertyTypes)
  const config: AgentMailServiceConfig = { callTool };
  if (readResource) config.readResource = readResource;
  if (toolPrefix !== undefined) config.toolPrefix = toolPrefix;
  if (defaultTtlSeconds !== undefined)
    config.defaultTtlSeconds = defaultTtlSeconds;

  return createAgentMailService(config);
}
