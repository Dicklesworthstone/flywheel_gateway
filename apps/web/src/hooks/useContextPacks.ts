import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useUiStore } from "../stores/ui";

export type ContextSource = "triage" | "memory" | "search" | "history";

export interface ContextSourceStatus {
  status: "available" | "empty" | "unavailable" | "error" | "disabled";
  message?: string;
}

export interface ContextPackSummary {
  id: string;
  sessionId: string;
  createdAt: string;
  expiresAt: string;
  renderedTokens: number;
  budget: { total: number; used: number; remaining: number };
  binding: {
    workspaceId: string;
    workingDirectory: string;
    model: string;
    provider: string;
    maxTokens: number;
    contextTokens: number | null;
    contextEstimated: boolean;
  };
  metadata: {
    sources: Record<ContextSource, ContextSourceStatus>;
    truncations: Array<{ section: string; reason: string }>;
  };
}

export interface SavedContextPack extends ContextPackSummary {
  rendered: string;
  digest: string;
}

export interface ContextPackBuildInput {
  taskContext?: string;
  searchQuery?: string;
  maxTokens?: number;
}

async function request<T>(
  agentId: string,
  suffix: string,
  init?: RequestInit,
): Promise<T> {
  const response = await fetch(
    `/api/sessions/${encodeURIComponent(agentId)}/context/${suffix}`,
    init,
  );
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      body.error?.message ??
        body.message ??
        `Context pack request failed (${response.status})`,
    );
  }
  if (body.data === undefined) {
    throw new Error("The gateway returned an invalid context pack response.");
  }
  return body.data as T;
}

function checkSummary(value: ContextPackSummary, agentId: string) {
  if (
    !value ||
    typeof value.id !== "string" ||
    !value.id ||
    value.sessionId !== agentId ||
    !Number.isFinite(Date.parse(value.expiresAt)) ||
    !Number.isSafeInteger(value.renderedTokens) ||
    value.renderedTokens < 0 ||
    typeof value.binding?.workingDirectory !== "string" ||
    !value.metadata?.sources
  ) {
    throw new Error("The gateway returned incomplete context pack details.");
  }
  return value;
}

function checkPack(value: SavedContextPack, agentId: string) {
  checkSummary(value, agentId);
  if (
    typeof value.rendered !== "string" ||
    typeof value.digest !== "string" ||
    !/^[a-f0-9]{64}$/.test(value.digest)
  ) {
    throw new Error("The saved context pack has no verified preview.");
  }
  return value;
}

export function useContextPacks(agentId: string, inspectedId: string | null) {
  const queryClient = useQueryClient();
  const mockMode = useUiStore((state) => state.mockMode);
  const enabled = Boolean(agentId) && !mockMode;
  const prefix = ["agents", "context-packs", agentId] as const;
  const list = useQuery({
    queryKey: [...prefix, "list"],
    enabled,
    retry: false,
    staleTime: 5_000,
    refetchInterval: enabled ? 15_000 : false,
    queryFn: async ({ signal }) => {
      const values = await request<ContextPackSummary[]>(agentId, "packs", {
        signal,
      });
      if (!Array.isArray(values)) {
        throw new Error("The gateway returned an invalid context pack list.");
      }
      return values.map((value) => checkSummary(value, agentId));
    },
  });
  const detail = useQuery({
    queryKey: [...prefix, "detail", inspectedId],
    enabled: enabled && Boolean(inspectedId),
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: async ({ signal }) =>
      checkPack(
        await request<SavedContextPack>(
          agentId,
          `packs/${encodeURIComponent(inspectedId!)}`,
          { signal },
        ),
        agentId,
      ),
  });
  const build = useMutation({
    retry: false,
    mutationFn: async (input: ContextPackBuildInput) => {
      if (!enabled) {
        throw new Error("Select a live agent to build a context pack.");
      }
      return checkPack(
        await request<SavedContextPack>(agentId, "build", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(input),
        }),
        agentId,
      );
    },
    onSuccess: (pack) => {
      queryClient.setQueryData([...prefix, "detail", pack.id], pack);
      queryClient.setQueryData<ContextPackSummary[]>(
        [...prefix, "list"],
        (previous) => [
          pack,
          ...(previous ?? []).filter((item) => item.id !== pack.id),
        ],
      );
      void queryClient.invalidateQueries({
        queryKey: [...prefix, "list"],
      });
    },
  });
  return { list, detail, build, enabled };
}
