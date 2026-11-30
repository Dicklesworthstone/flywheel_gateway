import { resolve } from "node:path";
import {
  type ClaudeToolRequest,
  createAcpDriver,
  createClaudeDriver,
  createNtmDriver,
  createTmuxDriver,
  type DriverRegistryEntry,
  getDriverRegistry,
} from "@flywheel/agent-drivers";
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

/** Bind native SDK permission prompts to the gateway's durable approval queue. */
export async function authorizeClaudeTool(request: ClaudeToolRequest): Promise<{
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
  const operations = [primaryOperation];
  if (command) {
    // Shell wrappers and chained commands can contain git operations anywhere.
    // Run git policies as well as execution policies without parsing the shell.
    operations.push({ type: "git", fields: { command, tool: toolName } });
  }
  const checks = [];
  for (const operation of operations) {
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
    id: "claude-sdk-permission",
    name: "Claude SDK tool permission",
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
      reason: "Tool permission expired or the SDK request was cancelled",
    };
  } finally {
    // A cancelled request never leaves a live approval capable of executing later.
    if (signal.aborted || Date.now() >= approval.expiresAt.getTime()) {
      await cancelApproval(
        approval.id,
        agent.id,
        "SDK request cancelled or permission expired",
      );
    }
  }
}

export function registerDrivers() {
  const registry = getDriverRegistry();

  const sdkDriverEntry: DriverRegistryEntry = {
    type: "sdk",
    factory: (options) =>
      createClaudeDriver({ ...options, authorizeTool: authorizeClaudeTool }),
    description: "Claude SDK Driver",
    supportedProviders: ["claude"],
    defaultCapabilities: {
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

  const acpDriverEntry: DriverRegistryEntry = {
    type: "acp",
    factory: createAcpDriver,
    description: "ACP (Agent Client Protocol) Driver",
    // The registered ACP factory uses the Claude adapter. Other providers
    // require their own configured adapter, not just a different model name.
    supportedProviders: ["claude"],
    defaultCapabilities: {
      usageAccounting: false,
      streaming: true,
      interrupt: true,
      checkpoint: true,
      fileOperations: true,
      terminalAttach: false,
      structuredEvents: true,
      toolCalls: true,
      diffRendering: true,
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
    acpDriverEntry,
    tmuxDriverEntry,
    ntmDriverEntry,
  ]) {
    if (!registry.has(entry.type)) {
      registry.register(entry);
    }
  }
}
