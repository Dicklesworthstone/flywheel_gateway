import type {
  HandoffContext,
  HandoffFallbackBehavior,
  HandoffFallbackOutcome,
  HandoffPhase,
  HandoffReason,
  HandoffUrgency,
  PartialTransferDetails,
  ResourceManifest,
  ResourceTransferReceipt,
  TaskPhase,
} from "@flywheel/shared/types";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect } from "react";
import { useWebSocket } from "../lib/websocket-context";
import { useUiStore } from "../stores/ui";

export function handoffReviewHref(agentId: string, handoffId: string): string {
  return `/agents?${new URLSearchParams({ agentId, handoffId })}#handoffs`;
}

export interface HandoffAgentSummary {
  agentId: string;
  state: string;
  driver: string | null;
  runtimeAvailable?: boolean;
}

export interface HandoffAgent extends HandoffAgentSummary {
  config: { workspaceId?: string; workingDirectory: string };
  handoffCapabilities: {
    capture: boolean;
    receive: boolean;
    ready: boolean;
    reason: string | null;
  };
}

export interface HandoffDeliveryReceipt {
  handoffId: string;
  sourceAgentId: string;
  targetAgentId: string;
  status: "not_applied" | "uncertain" | "verified";
  contextDigest: string;
  safetyCheckpointId?: string;
  deliveredAt?: string;
  sourcePaused: boolean;
  targetPaused: boolean;
}

export interface HandoffSummary {
  id: string;
  phase: HandoffPhase;
  sourceAgentId: string;
  targetAgentId: string | null;
  projectId: string;
  reason: HandoffReason;
  urgency: HandoffUrgency;
  createdAt: string;
  expiresAt: string;
  taskDescription?: string;
  fallbackOf?: string;
  fallback?: HandoffFallbackOutcome;
}

/** Date fields arrive as ISO strings in the context response. */
export interface HandoffResourceManifest
  extends Pick<ResourceManifest, "pendingMessages" | "activeSubscriptions"> {
  fileReservations: Array<
    Omit<ResourceManifest["fileReservations"][number], "expiresAt"> & {
      expiresAt: string;
    }
  >;
  checkpoints: Array<
    Omit<ResourceManifest["checkpoints"][number], "createdAt"> & {
      createdAt: string;
    }
  >;
}

export interface HandoffDetail extends HandoffSummary {
  allowPartialTransfer?: boolean;
  transferReceipts?: ResourceTransferReceipt[];
  beadId?: string;
  updatedAt: string;
  completedAt?: string;
  acknowledgment?: {
    receivingAgentId: string;
    status: string;
    rejectionReason?: string;
    partialDetails?: PartialTransferDetails;
    receiverNotes?: string;
  };
  transferProgress?: {
    totalResources: number;
    transferredResources: number;
    currentResource?: string;
  };
  error?: { code: string; message: string; recoverable: boolean };
  deliveryReceipt?: HandoffDeliveryReceipt;
}

export interface CreateHandoffInput {
  reservationsToTransfer?: string[];
  checkpointsToTransfer?: string[];
  sourceAgentId: string;
  targetAgentId: string;
  projectId: string;
  beadId?: string;
  reason: HandoffReason;
  urgency: HandoffUrgency;
  context: {
    taskDescription: string;
    conversationSummary: string;
    currentPhase: TaskPhase;
    progressPercentage: number;
    todoItems: Array<{ task: string; priority: number; status: "pending" }>;
    constraints: string[];
    environmentSnapshot: HandoffContext["environmentSnapshot"];
  };
  preferences: {
    requireAcknowledgment: true;
    allowPartialTransfer: boolean;
    timeoutMs: number;
    fallbackBehavior: HandoffFallbackBehavior;
  };
}

type HandoffAction =
  | { action: "create"; input: CreateHandoffInput }
  | {
      action: "accept";
      handoffId: string;
      receivingAgentId: string;
      receiverNotes: string;
    }
  | {
      action: "reject";
      handoffId: string;
      receivingAgentId: string;
      reason: string;
    }
  | { action: "cancel"; handoffId: string; agentId: string; reason: string };

export interface HandoffActionResult {
  partialDetails?: PartialTransferDetails;
  handoffId: string;
  phase: HandoffPhase;
  deliveryReceipt?: HandoffDeliveryReceipt;
  fallback?: HandoffFallbackOutcome;
}

export class HandoffRequestError extends Error {
  constructor(
    message: string,
    public readonly deliveryReceipt?: HandoffDeliveryReceipt,
  ) {
    super(message);
    this.name = "HandoffRequestError";
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/api/${path}`, init);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new HandoffRequestError(
      body.error?.message ??
        body.message ??
        `Request failed (${response.status})`,
      body.error?.details?.deliveryReceipt,
    );
  }
  if (body.data === undefined) {
    throw new Error("The gateway returned an invalid handoff response.");
  }
  return body.data as T;
}

function checkList(value: HandoffSummary[]): HandoffSummary[] {
  if (
    !Array.isArray(value) ||
    value.some((item) => typeof item?.id !== "string")
  ) {
    throw new Error("The gateway returned an invalid handoff list.");
  }
  return value;
}

export function useHandoffs(
  agentId: string,
  agents: HandoffAgentSummary[],
  selectedHandoffId: string | null,
  previewResources = false,
) {
  const queryClient = useQueryClient();
  const mockMode = useUiStore((state) => state.mockMode);
  const { subscribe, status: connection } = useWebSocket();
  const enabled = Boolean(agentId) && !mockMode;
  const participantIds = JSON.stringify(
    [
      ...new Set([
        agentId,
        ...agents
          .filter(
            (agent) =>
              agent.runtimeAvailable !== false &&
              (agent.state === "idle" || agent.state === "paused"),
          )
          .map((agent) => agent.agentId),
      ]),
    ]
      .filter(Boolean)
      .sort(),
  );
  const participants = useQuery({
    queryKey: ["handoffs", "participants", participantIds],
    enabled,
    retry: false,
    staleTime: 2_000,
    refetchInterval: enabled ? 10_000 : false,
    queryFn: async ({ signal }) => {
      const ids = JSON.parse(participantIds) as string[];
      const results = await Promise.allSettled(
        ids.map(async (id) => {
          const value = await request<HandoffAgent>(
            `agents/${encodeURIComponent(id)}`,
            { signal },
          );
          const directory = value.config?.workingDirectory;
          const workspaceId = value.config?.workspaceId ?? directory;
          if (
            value.agentId !== id ||
            typeof directory !== "string" ||
            !directory.trim() ||
            typeof workspaceId !== "string" ||
            !workspaceId.trim()
          ) {
            throw new Error(
              "The gateway returned incomplete agent workspace details.",
            );
          }
          return { ...value, config: { ...value.config, workspaceId } };
        }),
      );
      return {
        agents: results.flatMap((result) =>
          result.status === "fulfilled" ? [result.value] : [],
        ),
        errors: results.flatMap((result, index) =>
          result.status === "rejected"
            ? [
                {
                  agentId: ids[index]!,
                  message:
                    result.reason instanceof Error
                      ? result.reason.message
                      : "Agent details could not be loaded.",
                },
              ]
            : [],
        ),
      };
    },
  });
  const source = participants.data?.agents.find(
    (agent) => agent.agentId === agentId,
  );
  const workspaceId = source?.config.workspaceId;
  const resources = useQuery({
    queryKey: ["handoffs", "resources", agentId, workspaceId],
    enabled: enabled && previewResources && Boolean(workspaceId),
    retry: false,
    queryFn: async ({ signal }) => {
      if (!workspaceId) throw new Error("The source workspace is unavailable.");
      const query = new URLSearchParams({
        sourceAgentId: agentId,
        projectId: workspaceId,
      });
      const manifest = await request<
        Pick<HandoffResourceManifest, "fileReservations" | "checkpoints">
      >(`handoffs/resources?${query}`, { signal });
      if (
        !Array.isArray(manifest?.fileReservations) ||
        !Array.isArray(manifest?.checkpoints)
      ) {
        throw new Error("The gateway returned an incomplete resource preview.");
      }
      return manifest;
    },
  });
  const history = useQuery({
    queryKey: ["handoffs", "history", agentId, workspaceId ?? ""],
    enabled,
    retry: false,
    refetchInterval: enabled ? 10_000 : false,
    queryFn: async ({ signal }) => {
      const id = encodeURIComponent(agentId);
      const [outgoing, incoming, broadcast] = await Promise.all([
        request<HandoffSummary[]>(`handoffs/source/${id}?limit=25`, { signal }),
        request<HandoffSummary[]>(`handoffs/target/${id}?limit=25`, { signal }),
        workspaceId
          ? request<HandoffSummary[]>(
              `handoffs/broadcast/${encodeURIComponent(workspaceId)}`,
              { signal },
            )
          : Promise.resolve([] as HandoffSummary[]),
      ]);
      const combined = new Map<string, HandoffSummary>();
      for (const record of checkList(outgoing)) {
        combined.set(record.id, { ...record, sourceAgentId: agentId });
      }
      for (const record of checkList(incoming)) {
        combined.set(record.id, { ...record, targetAgentId: agentId });
      }
      for (const record of checkList(broadcast)) {
        if (!combined.has(record.id)) {
          combined.set(record.id, {
            ...record,
            targetAgentId: null,
            projectId: workspaceId!,
          });
        }
      }
      return [...combined.values()].sort((a, b) =>
        b.createdAt.localeCompare(a.createdAt),
      );
    },
  });
  const detail = useQuery({
    queryKey: ["handoffs", "detail", selectedHandoffId],
    enabled: enabled && Boolean(selectedHandoffId),
    retry: false,
    refetchInterval: enabled && selectedHandoffId ? 5_000 : false,
    queryFn: ({ signal }) =>
      request<HandoffDetail>(
        `handoffs/${encodeURIComponent(selectedHandoffId!)}`,
        { signal },
      ),
  });
  const context = useQuery({
    queryKey: ["handoffs", "context", selectedHandoffId],
    enabled: enabled && Boolean(selectedHandoffId),
    retry: false,
    staleTime: Infinity,
    queryFn: ({ signal }) =>
      request<{
        context: HandoffContext;
        sizeBytes: number;
        resourceManifest?: HandoffResourceManifest;
      }>(`handoffs/${encodeURIComponent(selectedHandoffId!)}/context`, {
        signal,
      }),
  });

  const refresh = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: ["handoffs"] });
  }, [queryClient]);
  useEffect(() => {
    if (!enabled || !workspaceId) return;
    return subscribe(
      `workspace:handoffs:${workspaceId}`,
      () => {
        void refresh();
      },
      () => {
        void refresh();
      },
    );
  }, [enabled, workspaceId, subscribe, refresh]);
  useEffect(() => {
    if (enabled && connection.lastConnectedAt !== null) void refresh();
  }, [enabled, connection.lastConnectedAt, refresh]);

  const action = useMutation({
    retry: false,
    mutationFn: async (input: HandoffAction): Promise<HandoffActionResult> => {
      if (mockMode)
        throw new Error("Turn off demo mode to change live handoffs.");
      let path = "handoffs";
      let body: unknown;
      if (input.action === "create") body = input.input;
      else {
        path += `/${encodeURIComponent(input.handoffId)}/${input.action}`;
        if (input.action === "accept")
          body = {
            receivingAgentId: input.receivingAgentId,
            receiverNotes: input.receiverNotes,
          };
        else if (input.action === "reject")
          body = {
            receivingAgentId: input.receivingAgentId,
            reason: input.reason,
          };
        else body = { agentId: input.agentId, reason: input.reason };
      }
      const result = await request<HandoffActionResult>(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (
        typeof result.handoffId !== "string" ||
        typeof result.phase !== "string"
      ) {
        throw new Error("The gateway did not confirm the handoff action.");
      }
      return result;
    },
    onSettled: async () => {
      await Promise.all([
        refresh(),
        queryClient.invalidateQueries({ queryKey: ["agents", "list"] }),
      ]);
    },
  });

  return {
    mockMode,
    participants,
    resources,
    source,
    history,
    detail,
    context,
    action,
    refresh,
  };
}
