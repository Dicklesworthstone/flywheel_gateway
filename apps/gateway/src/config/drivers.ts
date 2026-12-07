import { resolve } from "node:path";
import {
  type AcpDriverOptions,
  type AcpPermissionRequest,
  type ClaudeToolRequest,
  createAcpDriver,
  createClaudeDriver,
  createNtmDriver,
  createTmuxDriver,
  type DriverRegistryEntry,
  getDriverRegistry,
  type ModelProvider,
} from "@flywheel/agent-drivers";
import { z } from "zod";
import { resolveIsolatedProfileEnvironment } from "../caam/account.service";
import {
  cancelApproval,
  createApprovalRequest,
  getApproval,
} from "../services/approval.service";
import {
  getConfig as getSafetyConfig,
  preFlightCheck,
} from "../services/safety.service";
import type {
  SafetyOperation,
  SafetyRule,
} from "../services/safety-rules.engine";

const ACP_PROVIDERS = ["claude", "codex", "gemini"] as const;
const processString = z.string().refine((value) => !value.includes("\0"), {
  message: "Process arguments and environment values cannot contain NUL",
});
const AcpAdapterSchema = z
  .object({
    binary: processString.refine((value) => value.trim().length > 0),
    args: z.array(processString).optional(),
    env: z
      .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), processString)
      .optional(),
    authMethodId: z.string().min(1).optional(),
    /** Operator confirms the adapter honors CAAM's isolated child environment. */
    accountIsolation: z.boolean().optional(),
    rpcTimeoutMs: z.number().int().positive().optional(),
    promptTimeoutMs: z.number().int().positive().optional(),
    cancellationTimeoutMs: z.number().int().positive().optional(),
  })
  .strict()
  .refine((adapter) => !adapter.accountIsolation || !adapter.authMethodId, {
    message: "Isolated ACP accounts cannot start an authentication flow",
  });
const AcpAdaptersSchema = z
  .object({
    claude: AcpAdapterSchema.optional(),
    codex: AcpAdapterSchema.optional(),
    gemini: AcpAdapterSchema.optional(),
  })
  .strict()
  .refine((adapters) => ACP_PROVIDERS.some((provider) => adapters[provider]));

/** Executables and process credentials come only from trusted server config. */
export function readAcpAdapters(
  environment: Record<string, string | undefined> = process.env,
): Partial<Record<ModelProvider, z.infer<typeof AcpAdapterSchema>>> {
  const configured = environment["FLYWHEEL_ACP_ADAPTERS"];
  let input: unknown;
  if (configured !== undefined) {
    try {
      input = JSON.parse(configured);
    } catch {
      throw new Error("FLYWHEEL_ACP_ADAPTERS must be valid JSON");
    }
  } else {
    input = {
      claude: {
        binary: environment["FLYWHEEL_ACP_BINARY"] ?? "claude-agent-acp",
      },
    };
  }
  const parsed = AcpAdaptersSchema.safeParse(input);
  if (!parsed.success) {
    // Do not include JSON, environment values, or argument contents in logs.
    throw new Error(
      "Invalid ACP adapter configuration: FLYWHEEL_ACP_ADAPTERS must map one or more of claude, codex, gemini to a non-empty binary, optional string args/env, authMethodId, boolean accountIsolation, and positive integer timeouts; accountIsolation cannot be combined with authMethodId; unknown fields are not allowed",
    );
  }
  const adapters: Partial<
    Record<ModelProvider, z.infer<typeof AcpAdapterSchema>>
  > = {};
  for (const provider of ACP_PROVIDERS) {
    const adapter = parsed.data[provider];
    if (adapter) adapters[provider] = adapter;
  }
  return adapters;
}

function createConfiguredAcpEntry(
  environment: Record<string, string | undefined>,
): DriverRegistryEntry {
  const adapters = readAcpAdapters(environment);
  const supportedProviders = ACP_PROVIDERS.filter(
    (provider) => adapters[provider] !== undefined,
  );
  // Preserve providerless consumers, with a deterministic default independent
  // of JSON key order. Explicit selection always uses the requested provider.
  const defaultProvider = supportedProviders[0]!;
  return {
    type: "acp",
    providerScoped: true,
    defaultProvider,
    supportedProviders,
    factory: (options) => {
      const provider = options?.provider ?? defaultProvider;
      const adapter = adapters[provider];
      if (!adapter) {
        throw new Error(
          `No ACP adapter is configured for provider ${provider}`,
        );
      }
      const configured: AcpDriverOptions = {
        ...options,
        provider,
        agentBinary: adapter.binary,
        ...(adapter.args && { agentArgs: [...adapter.args] }),
        ...(adapter.env && { agentEnv: { ...adapter.env } }),
        ...(adapter.authMethodId && { authMethodId: adapter.authMethodId }),
        ...(adapter.accountIsolation && {
          resolveAccountEnvironment: (binding) =>
            resolveIsolatedProfileEnvironment(
              binding.accountId,
              binding.workspaceId,
              binding.provider,
            ),
        }),
        ...(adapter.rpcTimeoutMs !== undefined && {
          rpcTimeoutMs: adapter.rpcTimeoutMs,
        }),
        ...(adapter.promptTimeoutMs !== undefined && {
          promptTimeoutMs: adapter.promptTimeoutMs,
        }),
        ...(adapter.cancellationTimeoutMs !== undefined && {
          cancellationTimeoutMs: adapter.cancellationTimeoutMs,
        }),
        authorizeTool: authorizeAcpTool,
      };
      return createAcpDriver(configured);
    },
    description: "ACP (Agent Client Protocol) Driver",
    defaultCapabilities: {
      accountIsolation: supportedProviders.some(
        (provider) => adapters[provider]?.accountIsolation === true,
      ),
      usageAccounting: false,
      streaming: true,
      interrupt: true,
      checkpoint: false,
      fileOperations: true,
      terminalAttach: false,
      structuredEvents: true,
      toolCalls: true,
      diffRendering: false,
    },
  };
}

/** Route ACP's explicit permission requests through the durable approval flow. */
export async function authorizeAcpTool(request: AcpPermissionRequest): Promise<{
  allowed: boolean;
  reason?: string;
}> {
  request.signal.throwIfAborted();
  const { toolCall } = request;
  const raw = toolCall["rawInput"];
  const input: Record<string, unknown> =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? { ...(raw as Record<string, unknown>) }
      : { value: raw };
  const kind = toolCall["kind"];
  const toolName =
    kind === "read"
      ? "Read"
      : kind === "edit"
        ? "Edit"
        : kind === "execute"
          ? "Bash"
          : kind === "fetch"
            ? "WebFetch"
            : "ACP tool";
  const operations: SafetyOperation[] = [];
  // ACP names/titles are display text, not a trusted policy category. Check
  // every independently described effect before creating a single approval.
  if (typeof input["command"] === "string") {
    operations.push({
      type: "execution",
      fields: { command: input["command"], tool: toolName },
    });
  }
  if (typeof input["url"] === "string") {
    operations.push({
      type: "network",
      fields: { url: input["url"], tool: toolName },
    });
  }
  // Location metadata can add a path policy check; it never grants permission.
  // Check every reported path, not merely the first file in a multi-file edit.
  const locations = Array.isArray(toolCall["locations"])
    ? toolCall["locations"]
    : [];
  for (const location of locations) {
    if (
      !location ||
      typeof location !== "object" ||
      !("path" in location) ||
      typeof location.path !== "string"
    )
      continue;
    operations.push({
      type: "filesystem",
      fields: {
        path: resolve(request.agent.workingDirectory, location.path),
        operation: kind === "read" ? "read" : "write",
        tool: toolName,
      },
    });
  }
  return authorizeGatewayTool(
    {
      agent: request.agent,
      toolName,
      toolUseId:
        typeof toolCall["toolCallId"] === "string"
          ? toolCall["toolCallId"]
          : "acp-tool",
      input: { ...input, acpToolCall: toolCall },
      signal: request.signal,
      permissionPrompt: true,
      reason:
        typeof toolCall["title"] === "string"
          ? toolCall["title"]
          : `${toolName} requires permission`,
    },
    "acp",
    operations,
  );
}

/** Bind native SDK permission prompts to the gateway's durable approval queue. */
export function authorizeClaudeTool(request: ClaudeToolRequest): Promise<{
  allowed: boolean;
  reason?: string;
}> {
  return authorizeGatewayTool(request, "sdk");
}

async function authorizeGatewayTool(
  request: ClaudeToolRequest,
  source: "sdk" | "acp",
  additionalOperations: SafetyOperation[] = [],
): Promise<{
  allowed: boolean;
  reason?: string;
}> {
  const { agent, input, toolName, toolUseId, signal } = request;
  signal.throwIfAborted();
  const workspaceId = agent.workspaceId ?? agent.workingDirectory;
  const filePath =
    input["file_path"] ??
    input["notebook_path"] ??
    (toolName === "Glob" || toolName === "Grep"
      ? (input["path"] ?? agent.workingDirectory)
      : undefined);
  const command =
    typeof input["command"] === "string" ? input["command"] : undefined;
  const url = typeof input["url"] === "string" ? input["url"] : undefined;
  const path =
    typeof filePath === "string"
      ? resolve(agent.workingDirectory, filePath)
      : undefined;
  const primaryOperation: SafetyOperation = path
    ? {
        type: "filesystem",
        fields: {
          path,
          operation: ["Read", "Glob", "Grep"].includes(toolName)
            ? "read"
            : "write",
          tool: toolName,
        },
      }
    : toolName === "WebFetch" && url
      ? { type: "network", fields: { url, tool: toolName } }
      : {
          type: "execution",
          fields: { command: command ?? toolName, tool: toolName },
        };
  const operations = [primaryOperation, ...additionalOperations];
  if (command) {
    // Shell wrappers and chained commands can contain git operations anywhere.
    // Run git policies as well as execution policies without parsing the shell.
    operations.push({ type: "git", fields: { command, tool: toolName } });
  }
  const checks = [];
  const uniqueOperations = new Map(
    operations.map((operation) => [JSON.stringify(operation), operation]),
  );
  for (const operation of uniqueOperations.values()) {
    const check = await preFlightCheck({
      agentId: agent.id,
      sessionId: agent.id,
      workspaceId,
      operation,
    });
    signal.throwIfAborted();
    if (!check.allowed && !check.requiresApproval) {
      return {
        allowed: false,
        reason: check.reason ?? "Gateway safety policy denied this operation",
      };
    }
    checks.push({ operation, check });
  }
  // Evaluate every applicable category before creating a single approval: a
  // denial from another category must never become an overridable prompt.
  const approvalCheck = checks.find(({ check }) => check.requiresApproval);
  if (!request.permissionPrompt && !approvalCheck) return { allowed: true };
  const operation = approvalCheck?.operation ?? primaryOperation;
  const config = await getSafetyConfig(workspaceId);
  signal.throwIfAborted();
  const reason =
    approvalCheck?.check.reason ??
    request.reason ??
    `${toolName} requires permission`;
  const rule: SafetyRule = checks
    .flatMap(({ check }) => check.violations)
    .find((violation) => violation.rule.action === "approve")?.rule ?? {
    id: source === "acp" ? "acp-permission" : "claude-sdk-permission",
    name:
      source === "acp" ? "ACP tool permission" : "Claude SDK tool permission",
    description: reason,
    category: operation.type,
    conditions: [],
    conditionLogic: "and",
    action: "approve",
    severity: "medium",
    message: reason,
    enabled: true,
  };
  const approval = await createApprovalRequest({
    agentId: agent.id,
    sessionId: agent.id,
    workspaceId,
    rule,
    timeoutMinutes: config.approvalWorkflow.timeoutMinutes,
    operation: {
      type: operation.type,
      description: reason,
      ...(command && { command }),
      ...(path && { path }),
      details: {
        toolName,
        toolUseId,
        input,
        source,
        nativePermissionPrompt: request.permissionPrompt,
      },
    },
  });
  try {
    while (!signal.aborted && Date.now() < approval.expiresAt.getTime()) {
      const current = await getApproval(approval.id);
      signal.throwIfAborted();
      if (!current || current.status !== "pending") {
        const allowed =
          current?.status === "approved" &&
          current.expiresAt.getTime() > Date.now();
        if (allowed) {
          // Policy may change while a human is reviewing a request. A prior
          // approval must never override a newly activated emergency stop or
          // another hard denial at the point where execution is released.
          for (const operation of uniqueOperations.values()) {
            const check = await preFlightCheck(
              {
                agentId: agent.id,
                sessionId: agent.id,
                workspaceId,
                operation,
              },
              { consumeRateLimit: false },
            );
            signal.throwIfAborted();
            if (!check.allowed && !check.requiresApproval) {
              return {
                allowed: false,
                reason:
                  check.reason ?? "Gateway safety policy denied this operation",
              };
            }
          }
          if (current.expiresAt.getTime() <= Date.now()) {
            return {
              allowed: false,
              reason: "Tool permission expired during policy recheck",
            };
          }
        }
        return {
          allowed,
          reason:
            current?.decisionReason ??
            (allowed
              ? "Tool permission approved"
              : "Tool permission was not approved"),
        };
      }
      await new Promise<void>((resolveWait, reject) => {
        const onAbort = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          reject(signal.reason);
        };
        const timer = setTimeout(() => {
          signal.removeEventListener("abort", onAbort);
          resolveWait();
        }, 250);
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
      });
    }
    return {
      allowed: false,
      reason: "Tool permission expired or the agent request was cancelled",
    };
  } finally {
    // A cancelled request never leaves a live approval capable of executing later.
    if (signal.aborted || Date.now() >= approval.expiresAt.getTime()) {
      await cancelApproval(
        approval.id,
        agent.id,
        "Agent request cancelled or permission expired",
      );
    }
  }
}

export function registerDrivers(
  registry = getDriverRegistry(),
  environment: Record<string, string | undefined> = process.env,
) {
  // Validate before mutating the registry. Keep already registered factories
  // stable so changing configuration cannot retarget a live provider's owner.
  const acpDriverEntry = registry.has("acp")
    ? undefined
    : createConfiguredAcpEntry(environment);

  const sdkDriverEntry: DriverRegistryEntry = {
    type: "sdk",
    factory: (options) =>
      createClaudeDriver({
        ...options,
        authorizeTool: authorizeClaudeTool,
        resolveAccountEnvironment: (binding) =>
          resolveIsolatedProfileEnvironment(
            binding.accountId,
            binding.workspaceId,
            binding.provider,
          ),
      }),
    description: "Claude SDK Driver",
    supportedProviders: ["claude"],
    defaultCapabilities: {
      accountIsolation: true,
      usageAccounting: true,
      streaming: true,
      interrupt: true,
      checkpoint: true,
      fileOperations: true,
      terminalAttach: false,
      structuredEvents: true,
      toolCalls: true,
      diffRendering: false,
    },
  };

  const tmuxDriverEntry: DriverRegistryEntry = {
    type: "tmux",
    factory: createTmuxDriver,
    description: "Tmux Visual Terminal Driver",
    supportedProviders: ["claude", "codex", "gemini"],
    defaultCapabilities: {
      streaming: true,
      interrupt: true,
      checkpoint: false,
      fileOperations: false,
      terminalAttach: true,
      structuredEvents: false,
      toolCalls: false,
      diffRendering: false,
    },
  };

  const ntmDriverEntry: DriverRegistryEntry = {
    type: "ntm",
    factory: createNtmDriver,
    description: "NTM (Named Tmux Manager) Multi-Agent Driver",
    supportedProviders: ["claude", "codex", "gemini"],
    defaultCapabilities: {
      streaming: true,
      interrupt: true,
      checkpoint: false,
      fileOperations: false,
      terminalAttach: true,
      structuredEvents: true,
      toolCalls: true,
      diffRendering: false,
    },
  };

  for (const entry of [
    sdkDriverEntry,
    ...(acpDriverEntry ? [acpDriverEntry] : []),
    tmuxDriverEntry,
    ntmDriverEntry,
  ]) {
    if (!registry.has(entry.type)) {
      registry.register(entry);
    }
  }
}
