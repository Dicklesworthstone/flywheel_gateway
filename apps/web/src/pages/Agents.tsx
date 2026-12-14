import {
  type InfiniteData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { AgentOutputSearch } from "../components/AgentOutputSearch";
import { AgentContextPanel } from "../components/agents/AgentContextPanel";
import { ApprovalQueue } from "../components/agents/ApprovalQueue";
import { ContextPackPanel } from "../components/agents/ContextPackPanel";
import { HandoffPanel } from "../components/agents/HandoffPanel";
import {
  buildNewSessionConfig,
  createNewSessionOptions,
  NewSessionFields,
} from "../components/agents/NewSessionFields";
import { AgentPerformancePanel } from "../components/analytics/AgentPerformancePanel";
import {
  type AgentInfo,
  MobileAgentCard,
} from "../components/mobile/MobileAgentCard";
import { SessionCheckpointPanel } from "../components/SessionCheckpointExport";
import { StatusPill } from "../components/ui/StatusPill";
import { toast } from "../components/ui/Toaster";
import {
  type OutputLine,
  VirtualizedOutput,
} from "../components/VirtualizedOutput";
import type { ContextPackSummary } from "../hooks/useContextPacks";
import { useLogParser } from "../hooks/useLogParser";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { useAllowMockFallback } from "../hooks/useMockFallback";
import { mockAgents } from "../lib/mock-data";
import { useWebSocket } from "../lib/websocket-context";
import { useUiStore } from "../stores/ui";

interface LiveAgentItem {
  agentId: string;
  state: string;
  driver: string | null;
  createdAt: string;
  lastActivityAt: string;
  model?: string;
  name?: string;
  runtimeAvailable?: boolean;
  metadataSource?: "live" | "saved" | "legacy";
}

interface AgentInventoryPage {
  agents: LiveAgentItem[];
  hasMore: boolean;
  nextCursor?: string;
  total?: number;
}

interface AgentIncident {
  id: string;
  agentId: string;
  kind: "failed" | "stalled";
  active: boolean;
  createdAt: string;
  resolvedAt?: string;
  resolution?: "operator_acknowledged" | "operator_stop" | "recovered";
  recoveryCheckpointId?: string;
}

interface AgentHealthScoreItem {
  agentId: string;
  overallScore?: number;
  score?: number;
  status?: string;
  trend?: string;
}

interface DetectedCliSummary {
  agents?: Array<{
    name: string;
    available: boolean;
    version?: string;
    authenticated?: boolean;
  }>;
  summary?: {
    agentsAvailable?: number;
    agentsTotal?: number;
    toolsAvailable?: number;
    toolsTotal?: number;
  };
}

const statusTone: Record<string, "positive" | "warning" | "danger" | "muted"> =
  {
    ready: "positive",
    idle: "positive",
    working: "warning",
    executing: "warning",
    paused: "muted",
    failed: "danger",
    error: "danger",
    terminated: "muted",
  };

const MAX_OUTPUT_LINES = 1000;
const OUTPUT_BATCH_MS = 50;

interface AgentOutputChunk {
  id?: string;
  sequence?: number;
  seq?: number;
  cursor?: string;
  content?: unknown;
  text?: string;
  data?: unknown;
  timestamp?: string | number;
  type?: string;
  stream?: string;
  streamType?: string;
  metadata?: OutputLine["metadata"];
}

interface RetainedOutputPage {
  lines: OutputLine[];
  hasMore: boolean;
  nextCursor: string;
}

const INVALID_RETAINED_OUTPUT =
  "The gateway returned an invalid retained output page. Refresh Output to restart.";

function retainedOutputPosition(cursor: unknown, agentId: string): number {
  try {
    if (
      typeof cursor !== "string" ||
      cursor.length > 4096 ||
      !/^retained:[A-Za-z0-9_-]+$/.test(cursor)
    ) {
      throw new Error(INVALID_RETAINED_OUTPUT);
    }
    const encoded = cursor.slice("retained:".length);
    const bytes = Uint8Array.from(
      atob(encoded.replace(/-/g, "+").replace(/_/g, "/")),
      (character) => character.charCodeAt(0),
    );
    const decoded: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded))
      throw new Error(INVALID_RETAINED_OUTPUT);
    const payload = decoded as Record<string, unknown>;
    const position = payload["sortValue"];
    if (
      payload["id"] !== agentId ||
      typeof position !== "number" ||
      !Number.isSafeInteger(position) ||
      position < 0 ||
      typeof payload["createdAt"] !== "number" ||
      !Number.isFinite(payload["createdAt"])
    ) {
      throw new Error(INVALID_RETAINED_OUTPUT);
    }
    return position;
  } catch {
    throw new Error(INVALID_RETAINED_OUTPUT);
  }
}

async function fetchRetainedOutputPage(
  agentId: string,
  cursor: string,
  signal: AbortSignal,
): Promise<RetainedOutputPage> {
  const after = cursor ? retainedOutputPosition(cursor, agentId) : 0;
  const params = new URLSearchParams({ limit: String(MAX_OUTPUT_LINES) });
  if (cursor) params.set("cursor", cursor);
  const res = await fetch(
    `/api/agents/${encodeURIComponent(agentId)}/output?${params}`,
    { signal },
  );
  if (!res.ok)
    throw new Error(`Failed to load retained output (${res.status}).`);
  const body: unknown = await res.json();
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw new Error(INVALID_RETAINED_OUTPUT);
  const { data, chunks, hasMore, nextCursor } = body as Record<string, unknown>;
  const raw = data ?? chunks;
  if (
    !Array.isArray(raw) ||
    raw.length > MAX_OUTPUT_LINES ||
    typeof hasMore !== "boolean" ||
    typeof nextCursor !== "string"
  ) {
    throw new Error(INVALID_RETAINED_OUTPUT);
  }
  const nextPosition = retainedOutputPosition(nextCursor, agentId);
  let lastPosition = after;
  const lines = raw.map((value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error(INVALID_RETAINED_OUTPUT);
    const chunk = value as AgentOutputChunk;
    const position = retainedOutputPosition(chunk.cursor, agentId);
    if (
      position === 0 ||
      typeof chunk.type !== "string" ||
      (typeof chunk.content !== "string" &&
        (!chunk.content ||
          typeof chunk.content !== "object" ||
          Array.isArray(chunk.content)))
    ) {
      throw new Error(INVALID_RETAINED_OUTPUT);
    }
    lastPosition = Math.max(lastPosition, position);
    // Retained positions survive restarts. Live sequence numbers can repeat,
    // and a cursor's encoded creation time can change when a page is retried.
    return { ...toOutputLine(chunk, String(position)), id: String(position) };
  });
  if (nextPosition !== lastPosition || (hasMore && nextPosition <= after)) {
    throw new Error(INVALID_RETAINED_OUTPUT);
  }
  return { lines, hasMore, nextCursor };
}

function toOutputLine(chunk: AgentOutputChunk, fallbackId: string): OutputLine {
  const content = chunk.content ?? chunk.text ?? chunk.data ?? "";
  const timestamp =
    typeof chunk.timestamp === "number"
      ? chunk.timestamp
      : Date.parse(chunk.timestamp ?? "");
  const stream = chunk.streamType ?? chunk.stream ?? chunk.type;

  return {
    // REST snapshots and WebSocket chunks use the same server sequence.
    id: String(
      chunk.sequence ?? chunk.seq ?? chunk.cursor ?? chunk.id ?? fallbackId,
    ),
    content: typeof content === "string" ? content : JSON.stringify(content),
    timestamp: Number.isFinite(timestamp) ? timestamp : Date.now(),
    type:
      stream === "stderr" || chunk.type === "error"
        ? "stderr"
        : stream === "system"
          ? "system"
          : chunk.type?.startsWith("tool")
            ? "tool"
            : chunk.type === "thinking"
              ? "thinking"
              : "stdout",
    ...(chunk.metadata && { metadata: chunk.metadata }),
  };
}

function mergeOutputLines(
  previous: OutputLine[],
  incoming: OutputLine[],
): OutputLine[] {
  const byId = new Map(previous.map((line) => [line.id, line]));
  for (const line of incoming) byId.set(line.id, line);

  return [...byId.values()]
    .sort((a, b) => {
      const sequenceA = Number(a.id);
      const sequenceB = Number(b.id);
      return Number.isFinite(sequenceA) && Number.isFinite(sequenceB)
        ? sequenceA - sequenceB
        : a.timestamp - b.timestamp;
    })
    .slice(-MAX_OUTPUT_LINES);
}

function coalesceOutputLines(lines: OutputLine[]): OutputLine[] {
  const result: OutputLine[] = [];
  for (const line of lines) {
    const previous = result[result.length - 1];
    if (
      line.metadata?.partial &&
      line.metadata.messageId &&
      previous?.metadata?.partial &&
      previous.metadata.messageId === line.metadata.messageId &&
      previous.metadata.blockIndex === line.metadata.blockIndex &&
      previous.type === line.type
    ) {
      result[result.length - 1] = {
        ...previous,
        content: previous.content + line.content,
      };
    } else {
      result.push(line);
    }
  }
  return result;
}

function linkedAgent() {
  const search = new URLSearchParams(
    typeof window === "undefined" ? "" : window.location.search,
  );
  return {
    agentId: search.get("agentId") || null,
    handoffId: search.get("handoffId") || null,
  };
}

export function AgentsPage() {
  const queryClient = useQueryClient();
  const { status: connectionStatus, subscribe } = useWebSocket();
  const mockMode = useUiStore((state) => state.mockMode);
  const addToast = useUiStore((state) => state.addToast);
  const allowMockFallback = useAllowMockFallback();
  const { parse: parseRawLogs } = useLogParser({
    maxLogs: MAX_OUTPUT_LINES,
    autoParse: false,
  });

  const [newSessionOptions, setNewSessionOptions] = useState(() =>
    createNewSessionOptions(),
  );
  const { driver, workingDirectory } = newSessionOptions;
  const [linked, setLinked] = useState(linkedAgent);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(
    mockMode ? null : linked.agentId,
  );
  const [contextAgentId, setContextAgentId] = useState("");
  const [promptInput, setPromptInput] = useState("");
  const [selectedContextPack, setSelectedContextPack] =
    useState<ContextPackSummary | null>(null);
  const [inspectorStatus, setInspectorStatus] = useState<string | null>(null);
  const [inventoryFilter, setInventoryFilter] = useState<
    "all" | "live" | "saved"
  >("all");

  useEffect(() => {
    if (mockMode || typeof window === "undefined") return;
    const followLocation = () => {
      const destination = linkedAgent();
      setInventoryFilter("all");
      setLinked(destination);
      setSelectedAgentId(destination.agentId);
    };
    window.addEventListener("popstate", followLocation);
    return () => window.removeEventListener("popstate", followLocation);
  }, [mockMode]);

  const {
    data: inventory,
    isLoading,
    error,
    hasNextPage,
    fetchNextPage,
    isFetchingNextPage,
  } = useInfiniteQuery({
    queryKey: ["agents", "list", mockMode, inventoryFilter],
    initialPageParam: "",
    queryFn: async ({ pageParam, signal }): Promise<AgentInventoryPage> => {
      if (mockMode) {
        return {
          agents: mockAgents.map((a) => ({
            agentId: a.id,
            name: a.name,
            state: a.status,
            driver: "sdk",
            model: a.model,
            createdAt: new Date().toISOString(),
            lastActivityAt: new Date().toISOString(),
          })),
          hasMore: false,
        };
      }
      const params = new URLSearchParams();
      if (pageParam) params.set("cursor", pageParam);
      if (inventoryFilter !== "all")
        params.set("runtimeAvailable", String(inventoryFilter === "live"));
      const query = params.size > 0 ? `?${params}` : "";
      const res = await fetch(`/api/agents${query}`, { signal });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const json = await res.json();
      const list = json.data ?? json.agents ?? [];
      if (
        !Array.isArray(list) ||
        (json.hasMore === true &&
          (typeof json.nextCursor !== "string" ||
            !json.nextCursor ||
            json.nextCursor === pageParam))
      ) {
        throw new Error("The gateway returned an invalid agent inventory.");
      }
      return {
        agents: list,
        hasMore: json.hasMore === true,
        ...(typeof json.nextCursor === "string" && {
          nextCursor: json.nextCursor,
        }),
        ...(typeof json.total === "number" && { total: json.total }),
      };
    },
    getNextPageParam: (page) => (page.hasMore ? page.nextCursor : undefined),
    staleTime: 10_000,
    // Discovery still needs polling: a newly spawned agent does not yet have
    // a per-agent subscription in this browser.
    refetchInterval: mockMode ? false : 10_000,
  });

  const { data: detectedClis } = useQuery({
    queryKey: ["agents", "detected", mockMode],
    queryFn: async (): Promise<DetectedCliSummary | null> => {
      if (mockMode) return null;
      const res = await fetch("/api/agents/detected");
      if (!res.ok) return null;
      const json = await res.json();
      return (json.data ?? json) as DetectedCliSummary;
    },
    staleTime: 30_000,
  });

  const { data: healthScores } = useQuery({
    queryKey: ["agents", "health-scores", mockMode],
    queryFn: async (): Promise<AgentHealthScoreItem[]> => {
      if (mockMode) return [];
      const res = await fetch("/api/agents/health-scores");
      if (!res.ok) return [];
      const json = await res.json();
      const list = json.data ?? json.scores ?? [];
      return Array.isArray(list) ? list : [];
    },
    staleTime: 15_000,
    refetchInterval: mockMode ? false : 15_000,
  });

  const { data: agentTemplates } = useQuery({
    queryKey: ["agents", "templates", mockMode],
    queryFn: async (): Promise<
      Array<{
        id: string;
        name: string;
        category?: string;
        model?: string;
      }>
    > => {
      if (mockMode) return [];
      const res = await fetch("/api/templates/agents");
      if (!res.ok) return [];
      const json = await res.json();
      const list = json.data ?? [];
      return Array.isArray(list) ? list : [];
    },
    staleTime: 30_000,
  });

  const instantiateTemplateMutation = useMutation({
    retry: false,
    networkMode: "always",
    mutationFn: async (templateId: string) => {
      const directory = workingDirectory.trim();
      if (mockMode) throw new Error("Turn off demo mode to create an agent.");
      if (!directory)
        throw new Error("A working directory is required to create an agent.");
      const workspaceId = newSessionOptions.workspaceId.trim();
      const res = await fetch(
        `/api/templates/agents/${encodeURIComponent(templateId)}/instantiate`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": crypto.randomUUID(),
          },
          body: JSON.stringify({
            workingDirectory: directory,
            ...(workspaceId && { workspaceId }),
            ...(newSessionOptions.accountId && {
              accountId: newSessionOptions.accountId,
            }),
            ...(driver && { driver }),
          }),
        },
      );
      const body = await res.json();
      if (!res.ok) throw new Error(body.error?.message ?? `HTTP ${res.status}`);
      if (
        typeof body.data?.agentId !== "string" ||
        !body.data.agentId ||
        typeof body.data.state !== "string"
      ) {
        throw new Error(
          "The gateway did not confirm a managed agent. Refresh the agent list before trying again.",
        );
      }
      return {
        agentId: body.data.agentId as string,
        state: body.data.state as string,
      };
    },
    onSuccess: (data) => {
      setInventoryFilter("all");
      setSelectedAgentId(data.agentId);
      toast.success(`Created agent ${data.agentId} from the preset.`);
    },
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey: ["agents", "list"] });
    },
  });

  const apiAgents = inventory
    ? [
        ...new Map(
          inventory.pages.flatMap((page) =>
            page.agents.map((agent) => [agent.agentId, agent] as const),
          ),
        ).values(),
      ]
    : undefined;
  const inventoryAgents: LiveAgentItem[] =
    apiAgents ??
    (allowMockFallback
      ? mockAgents.map((a) => ({
          agentId: a.id,
          name: a.name,
          state: a.status,
          driver: "sdk",
          model: a.model,
          createdAt: new Date().toISOString(),
          lastActivityAt: new Date().toISOString(),
        }))
      : []);

  // Notification links may target a saved session outside the current page.
  // Read that exact record instead of walking the entire inventory or silently
  // selecting a different live agent while the requested one is unavailable.
  const selectedAgentQuery = useQuery({
    queryKey: ["agents", "selected", selectedAgentId, mockMode],
    enabled:
      !mockMode &&
      Boolean(selectedAgentId) &&
      !inventoryAgents.some((agent) => agent.agentId === selectedAgentId),
    retry: false,
    staleTime: 5_000,
    refetchInterval: mockMode ? false : 10_000,
    queryFn: async ({ signal }): Promise<LiveAgentItem> => {
      const res = await fetch(
        `/api/agents/${encodeURIComponent(selectedAgentId!)}`,
        {
          signal,
        },
      );
      const body = await res.json();
      if (!res.ok) throw new Error(body.error?.message ?? `HTTP ${res.status}`);
      const data = body.data ?? body;
      if (
        data.agentId !== selectedAgentId ||
        typeof data.state !== "string" ||
        typeof data.createdAt !== "string" ||
        typeof data.lastActivityAt !== "string"
      )
        throw new Error("The gateway returned an invalid selected session.");
      return {
        agentId: data.agentId,
        state: data.state,
        driver: typeof data.driver === "string" ? data.driver : null,
        createdAt: data.createdAt,
        lastActivityAt: data.lastActivityAt,
        runtimeAvailable: data.runtimeAvailable === true,
        ...(typeof data.name === "string" && { name: data.name }),
        ...(typeof data.model === "string" && { model: data.model }),
      };
    },
  });
  const selectedRecord = selectedAgentQuery.data;
  const agentsList =
    !mockMode &&
    selectedRecord?.agentId === selectedAgentId &&
    !inventoryAgents.some((agent) => agent.agentId === selectedAgentId)
      ? [selectedRecord, ...inventoryAgents]
      : inventoryAgents;
  const activeAgentId =
    (!mockMode ? selectedAgentId : null) ??
    agentsList.find((agent) => agent.agentId === selectedAgentId)?.agentId ??
    agentsList[0]?.agentId ??
    "";
  const activeAgent = agentsList.find(
    (agent) => agent.agentId === activeAgentId,
  );
  const runtimeAvailable =
    Boolean(activeAgent) && activeAgent?.runtimeAvailable !== false;

  const incidentQuery = useQuery({
    queryKey: ["agents", "incident", activeAgentId, mockMode],
    enabled: !mockMode && Boolean(activeAgentId),
    retry: false,
    refetchInterval: 5_000,
    queryFn: async ({ signal }): Promise<AgentIncident | null> => {
      const res = await fetch(
        `/api/agents/${encodeURIComponent(activeAgentId)}/incidents/current`,
        { signal },
      );
      if (res.status === 404) return null;
      const body = await res.json();
      if (!res.ok) throw new Error(body.error?.message ?? `HTTP ${res.status}`);
      const incident = (body.data ?? body).incident ?? null;
      if (incident === null) return null;
      if (
        incident.agentId !== activeAgentId ||
        typeof incident.id !== "string" ||
        !["failed", "stalled"].includes(incident.kind) ||
        typeof incident.active !== "boolean" ||
        typeof incident.createdAt !== "string"
      )
        throw new Error("The gateway returned an invalid agent incident.");
      return incident as AgentIncident;
    },
  });
  const acknowledgeIncidentMutation = useMutation({
    retry: false,
    mutationFn: async (target: { agentId: string; incidentId: string }) => {
      const res = await fetch(
        `/api/agents/${encodeURIComponent(target.agentId)}/incidents/${encodeURIComponent(target.incidentId)}/acknowledge`,
        { method: "POST" },
      );
      const body = await res.json();
      if (!res.ok) throw new Error(body.error?.message ?? `HTTP ${res.status}`);
      return body;
    },
    onSuccess: () => toast.success("Incident marked reviewed."),
    onSettled: async (_data, _error, target) => {
      await queryClient.invalidateQueries({
        queryKey: ["agents", "incident", target.agentId],
      });
    },
  });
  const currentIncident = incidentQuery.data?.active
    ? incidentQuery.data
    : null;
  const inventoryTotal = inventory?.pages[0]?.total;
  const attachedContextPack =
    selectedContextPack?.sessionId === activeAgentId && !mockMode
      ? selectedContextPack
      : null;
  useEffect(() => {
    setSelectedContextPack((current) =>
      current?.sessionId === activeAgentId && !mockMode ? current : null,
    );
  }, [activeAgentId, mockMode]);
  // Keep the context source available after automatic replacement removes it
  // from live discovery. Only an explicit selection switches its history.
  useEffect(() => {
    if (selectedAgentId) setContextAgentId(selectedAgentId);
    else if (!contextAgentId && activeAgentId) setContextAgentId(activeAgentId);
  }, [selectedAgentId, activeAgentId, contextAgentId]);
  const agentIds = JSON.stringify(
    agentsList
      .filter((agent) => agent.runtimeAvailable !== false)
      .map((agent) => agent.agentId),
  );

  useEffect(() => {
    if (mockMode) return;
    const unsubscribers = (JSON.parse(agentIds) as string[]).map((agentId) =>
      subscribe(
        `agent:state:${agentId}`,
        (payload) => {
          if (!payload || typeof payload !== "object") return;
          const event = payload as {
            currentState?: string;
            timestamp?: string;
          };
          if (typeof event.currentState !== "string") return;
          const state = event.currentState;
          void queryClient.invalidateQueries({
            queryKey: ["agents", "incident", agentId],
          });
          void queryClient.invalidateQueries({
            queryKey: ["agents", "selected", agentId],
          });
          queryClient.setQueriesData<InfiniteData<AgentInventoryPage>>(
            { queryKey: ["agents", "list", false] },
            (previous) =>
              previous && {
                ...previous,
                pages: previous.pages.map((page) => ({
                  ...page,
                  agents: page.agents.map((agent) =>
                    agent.agentId === agentId
                      ? {
                          ...agent,
                          state,
                          lastActivityAt:
                            event.timestamp ?? agent.lastActivityAt,
                        }
                      : agent,
                  ),
                })),
              },
          );
        },
        () => {
          void queryClient.invalidateQueries({
            queryKey: ["agents", "list", false],
          });
          void queryClient.invalidateQueries({
            queryKey: ["agents", "selected", agentId],
          });
          void queryClient.invalidateQueries({
            queryKey: ["agents", "incident", agentId],
          });
        },
      ),
    );
    return () => {
      for (const unsubscribe of unsubscribers) unsubscribe();
    };
  }, [mockMode, agentIds, queryClient, subscribe]);

  useEffect(() => {
    if (mockMode || connectionStatus.lastConnectedAt === null) return;
    // Reconcile missed output and state after the shared connection recovers.
    void queryClient.invalidateQueries({ queryKey: ["agents"] });
  }, [mockMode, connectionStatus.lastConnectedAt, queryClient]);
  const { isMobile } = useMediaQuery();
  const [touchCardMode, setTouchCardMode] = useState(false);

  const { data: autoCheckpointStatus, refetch: refetchAutoCheckpoint } =
    useQuery({
      queryKey: ["agents", "auto-checkpoint", activeAgentId, mockMode],
      queryFn: async (): Promise<{
        active: boolean;
        checkpointCount?: number;
      }> => {
        if (mockMode) return { active: false };
        const res = await fetch(
          `/api/sessions/${encodeURIComponent(activeAgentId)}/checkpoints/auto`,
        );
        if (!res.ok) return { active: false };
        const json = await res.json();
        const data = json.data ?? json;
        return {
          active: Boolean(data?.active),
          checkpointCount: data?.state?.checkpointCount ?? 0,
        };
      },
      staleTime: 10_000,
      enabled: runtimeAvailable,
      refetchInterval: mockMode ? false : 15_000,
    });

  const toggleAutoCheckpointMutation = useMutation({
    mutationFn: async (params: { agentId: string; enable: boolean }) => {
      if (params.enable) {
        const res = await fetch(
          `/api/sessions/${encodeURIComponent(params.agentId)}/checkpoints/auto`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              enabled: true,
              intervalMinutes: 5,
              triggerNow: true,
            }),
          },
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      }
      const res = await fetch(
        `/api/sessions/${encodeURIComponent(params.agentId)}/checkpoints/auto`,
        { method: "DELETE" },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    },
    onSuccess: (_body, vars) => {
      setInspectorStatus(
        vars.enable
          ? `Enabled Auto-Checkpoint for ${vars.agentId}`
          : `Stopped Auto-Checkpoint for ${vars.agentId}`,
      );
      void refetchAutoCheckpoint();
    },
  });
  const healthScoreMap = new Map(
    (healthScores ?? []).map((s) => [
      s.agentId,
      s.overallScore ?? s.score ?? 100,
    ]),
  );

  const {
    data: agentOutputChunks,
    error: liveOutputError,
    refetch: refetchLiveAgentOutput,
  } = useQuery({
    queryKey: ["agents", "output", activeAgentId, mockMode],
    queryFn: async ({ signal }): Promise<OutputLine[]> => {
      if (mockMode) {
        return [
          {
            id: "mock-1",
            content: `[${activeAgentId}] Session initialized with driver ${driver}`,
            timestamp: Date.now() - 5000,
            type: "system",
          },
          {
            id: "mock-2",
            content: "Ready for instructions.",
            timestamp: Date.now() - 1000,
            type: "stdout",
          },
        ];
      }
      const res = await fetch(
        `/api/agents/${encodeURIComponent(activeAgentId)}/output?limit=${MAX_OUTPUT_LINES}`,
        { signal },
      );
      if (!res.ok) throw new Error(`Failed to load output (${res.status})`);
      const json = await res.json();
      const raw = json.data ?? json.chunks ?? [];
      if (!Array.isArray(raw)) throw new Error("Invalid output response");
      const snapshot = raw.map((chunk: AgentOutputChunk, index: number) =>
        toOutputLine(chunk, `snapshot-${index}`),
      );
      // A stream chunk may arrive while this HTTP snapshot is in flight.
      // Preserve it, and deduplicate chunks present in both sources.
      return mergeOutputLines(
        snapshot,
        queryClient.getQueryData<OutputLine[]>([
          "agents",
          "output",
          activeAgentId,
          mockMode,
        ]) ?? [],
      );
    },
    staleTime: 5_000,
    enabled: Boolean(activeAgentId) && (mockMode || runtimeAvailable),
    refetchInterval:
      mockMode || !runtimeAvailable
        ? false
        : connectionStatus.state === "connected"
          ? 10_000
          : 2_000,
  });

  const savedOutputAgentId =
    !mockMode && activeAgent?.runtimeAvailable === false ? activeAgentId : "";
  const retainedOutputKey = useMemo(
    () =>
      ["retained-agent-output", savedOutputAgentId, inventoryFilter] as const,
    [savedOutputAgentId, inventoryFilter],
  );
  const {
    data: retainedOutput,
    error: retainedOutputError,
    hasNextPage: hasMoreRetainedOutput,
    fetchNextPage: fetchMoreRetainedOutput,
    refetch: retryRetainedOutput,
    isFetching: isFetchingRetainedOutput,
    isLoading: isLoadingRetainedOutput,
    isFetchNextPageError: retainedPageFailed,
  } = useInfiniteQuery({
    queryKey: retainedOutputKey,
    initialPageParam: "",
    queryFn: async ({ pageParam, signal }): Promise<RetainedOutputPage> => {
      const page = await fetchRetainedOutputPage(
        savedOutputAgentId,
        pageParam,
        signal,
      );
      if (signal.aborted) throw new DOMException("Cancelled", "AbortError");
      const previous =
        queryClient.getQueryData<InfiniteData<RetainedOutputPage, string>>(
          retainedOutputKey,
        )?.pages[0];
      if (
        pageParam &&
        previous &&
        retainedOutputPosition(page.nextCursor, savedOutputAgentId) <
          retainedOutputPosition(previous.nextCursor, savedOutputAgentId)
      ) {
        throw new Error(INVALID_RETAINED_OUTPUT);
      }
      return {
        ...page,
        lines: mergeOutputLines(
          pageParam ? (previous?.lines ?? []) : [],
          page.lines,
        ),
      };
    },
    getNextPageParam: (page) => (page.hasMore ? page.nextCursor : undefined),
    // Keep one rolling window, not a growing array of every historical page.
    // A separate key also excludes saved history from live reconnect refreshes.
    maxPages: 1,
    gcTime: 0,
    staleTime: Number.POSITIVE_INFINITY,
    enabled: Boolean(savedOutputAgentId),
    retry: false,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchInterval: false,
  });
  const outputError = savedOutputAgentId
    ? retainedOutputError
    : liveOutputError;
  const visibleOutputChunks = savedOutputAgentId
    ? retainedOutput?.pages[0]?.lines
    : agentOutputChunks;
  const refetchAgentOutput = () =>
    savedOutputAgentId
      ? queryClient.resetQueries({ queryKey: retainedOutputKey, exact: true })
      : refetchLiveAgentOutput();

  useEffect(() => {
    if (mockMode || !activeAgentId || !runtimeAvailable) return;
    let pending: OutputLine[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flushOutput = () => {
      timer = undefined;
      if (pending.length === 0) return;
      const batch = pending;
      pending = [];
      queryClient.setQueryData<OutputLine[]>(
        ["agents", "output", activeAgentId, false],
        (previous) => mergeOutputLines(previous ?? [], batch),
      );
    };
    const unsubscribe = subscribe(
      `agent:output:${activeAgentId}`,
      (payload) => {
        if (!payload || typeof payload !== "object") return;
        pending.push(
          toOutputLine(payload as AgentOutputChunk, crypto.randomUUID()),
        );
        if (pending.length > MAX_OUTPUT_LINES) {
          pending = pending.slice(-MAX_OUTPUT_LINES);
        }
        if (timer !== undefined) return;
        // Batch token bursts into a single cache update without issuing an HTTP
        // request for every chunk or rendering once per token.
        timer = setTimeout(flushOutput, OUTPUT_BATCH_MS);
      },
      () => {
        // Retained fragments no longer describe a complete stream. Discard
        // both the queued batch and old cache before loading its replacement;
        // chunks received during that fetch are still merged by queryFn.
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
        pending = [];
        void queryClient.resetQueries({
          queryKey: ["agents", "output", activeAgentId, false],
          exact: true,
        });
      },
    );
    return () => {
      unsubscribe();
      if (timer !== undefined) clearTimeout(timer);
      flushOutput();
    };
  }, [mockMode, activeAgentId, runtimeAvailable, queryClient, subscribe]);

  const coalescedOutput = useMemo(
    () => coalesceOutputLines(visibleOutputChunks ?? []),
    [visibleOutputChunks],
  );
  const [parsedOutput, setParsedOutput] = useState<{
    source: OutputLine[];
    lines: OutputLine[];
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    void parseRawLogs(coalescedOutput)
      .then((lines) => {
        if (!cancelled) setParsedOutput({ source: coalescedOutput, lines });
      })
      .catch(() => {
        // Raw lines remain available if the worker fails or is unmounted.
      });
    return () => {
      cancelled = true;
    };
  }, [coalescedOutput, parseRawLogs]);

  const spawnMutation = useMutation({
    mutationFn: async () => {
      if (mockMode) throw new Error("Turn off demo mode to create an agent.");
      const res = await fetch("/api/agents", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          buildNewSessionConfig(newSessionOptions, {
            requireWorkingDirectory: true,
          }),
        ),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error?.message ?? `Failed (${res.status})`);
      }
      return res.json();
    },
    onSuccess: (body) => {
      const agentId = body.data?.agentId ?? body.agentId;
      setInventoryFilter("all");
      if (typeof agentId === "string") setSelectedAgentId(agentId);
      queryClient.invalidateQueries({ queryKey: ["agents"] });
    },
  });

  const terminateMutation = useMutation({
    mutationFn: async (agentId: string) => {
      const res = await fetch(`/api/agents/${encodeURIComponent(agentId)}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        throw new Error(`Failed to terminate agent (${res.status})`);
      }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["agents"] });
    },
  });

  const sendMessageMutation = useMutation({
    mutationFn: async (params: {
      agentId: string;
      content: string;
      contextPackId?: string;
    }) => {
      if (mockMode) throw new Error("Turn off demo mode to send a prompt.");
      const res = await fetch(
        `/api/agents/${encodeURIComponent(params.agentId)}/send`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            type: "user",
            content: params.content,
            ...(params.contextPackId && {
              contextPackId: params.contextPackId,
            }),
          }),
        },
      );
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error?.message ?? `Prompt failed (${res.status})`);
      }
      return res.json();
    },
    onSuccess: (_body, vars) => {
      if (activeAgentId === vars.agentId) {
        setPromptInput((current) =>
          current.trim() === vars.content ? "" : current,
        );
        setSelectedContextPack((current) =>
          current?.sessionId === vars.agentId &&
          current.id === vars.contextPackId
            ? null
            : current,
        );
      }
      setInspectorStatus(`Sent prompt to ${vars.agentId}`);
      void queryClient.invalidateQueries({
        queryKey: ["agents", "context-packs", vars.agentId],
      });
      void refetchAgentOutput();
    },
  });

  const interruptMutation = useMutation({
    mutationFn: async (agentId: string) => {
      const res = await fetch(
        `/api/agents/${encodeURIComponent(agentId)}/interrupt`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ signal: "SIGINT" }),
        },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    },
    onSuccess: (_body, agentId) => {
      setInspectorStatus(`Sent SIGINT interrupt to ${agentId}`);
      queryClient.invalidateQueries({ queryKey: ["agents"] });
    },
  });

  const compactCheckpointsMutation = useMutation({
    mutationFn: async (agentId: string) => {
      const res = await fetch(
        `/api/sessions/${encodeURIComponent(agentId)}/checkpoints/compact`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ dryRun: false }),
        },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    },
    onSuccess: (body, agentId) => {
      const data = body?.data ?? body;
      setInspectorStatus(
        `Compacted checkpoints for ${agentId}: retained ${data?.retainedCount ?? 0}, pruned ${data?.deletedCount ?? 0}`,
      );
      addToast({
        type: "success",
        title: "Checkpoints Compacted",
        message: `Agent ${agentId} checkpoints compacted`,
      });
    },
  });

  const outputLines: OutputLine[] =
    parsedOutput?.source === coalescedOutput
      ? parsedOutput.lines
      : coalescedOutput;

  return (
    <div className="page">
      <div className="card" style={{ marginBottom: 16 }}>
        <div className="card__header">
          <h3>Spawn Agent</h3>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            {agentTemplates && agentTemplates.length > 0 && (
              <StatusPill tone="info">
                {agentTemplates.length} presets
              </StatusPill>
            )}
            <StatusPill tone="muted">Multi-Driver</StatusPill>
          </div>
        </div>
        <div
          style={{
            display: "flex",
            gap: 12,
            flexWrap: "wrap",
            alignItems: "center",
          }}
        >
          <NewSessionFields
            value={newSessionOptions}
            onChange={setNewSessionOptions}
            disabled={spawnMutation.isPending || mockMode}
          />
          <button
            type="button"
            className="primary-button"
            disabled={spawnMutation.isPending || mockMode}
            onClick={() => spawnMutation.mutate()}
          >
            {spawnMutation.isPending ? "Spawning..." : "Spawn Agent"}
          </button>
        </div>
        {agentTemplates && agentTemplates.length > 0 && (
          <div
            style={{
              display: "flex",
              gap: 8,
              flexWrap: "wrap",
              marginTop: 10,
              alignItems: "center",
            }}
          >
            <span className="muted" style={{ fontSize: 12 }}>
              Presets:
            </span>
            {agentTemplates.slice(0, 4).map((tpl) => (
              <button
                key={tpl.id}
                type="button"
                className="btn btn--sm btn--secondary"
                disabled={instantiateTemplateMutation.isPending || mockMode}
                onClick={() => instantiateTemplateMutation.mutate(tpl.id)}
              >
                {tpl.name}
              </button>
            ))}
          </div>
        )}
        {instantiateTemplateMutation.error && (
          <p className="error-text" role="alert">
            {instantiateTemplateMutation.error.message}
          </p>
        )}
        {instantiateTemplateMutation.data && (
          <output style={{ display: "block", marginTop: 10 }}>
            Created agent {instantiateTemplateMutation.data.agentId} (
            {instantiateTemplateMutation.data.state}) from the preset.
          </output>
        )}
        {spawnMutation.error && (
          <p className="error-text" role="alert">
            {(spawnMutation.error as Error).message}
          </p>
        )}
      </div>

      <div className="card">
        <div className="card__header">
          <h3>Agents</h3>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            {detectedClis?.summary && (
              <StatusPill tone="positive">
                {detectedClis.summary.agentsAvailable ?? 0}/
                {detectedClis.summary.agentsTotal ?? 0} CLIs detected
              </StatusPill>
            )}
            <StatusPill tone="muted">
              {inventoryTotal ?? agentsList.length} total
            </StatusPill>
            <label>
              Sessions{" "}
              <select
                aria-label="Agent inventory"
                value={inventoryFilter}
                disabled={mockMode}
                onChange={(event) => {
                  setInventoryFilter(
                    event.target.value as typeof inventoryFilter,
                  );
                  setSelectedAgentId(null);
                }}
              >
                <option value="all">All sessions</option>
                <option value="live">Live sessions</option>
                <option value="saved">Saved sessions</option>
              </select>
            </label>
            <button
              type="button"
              className="btn btn--sm btn--ghost"
              onClick={() => setTouchCardMode((v) => !v)}
            >
              {touchCardMode || isMobile ? "Table View" : "Touch Cards"}
            </button>
          </div>
        </div>
        {isLoading && <p className="muted">Loading agents...</p>}
        {!mockMode && selectedAgentQuery.isFetching && (
          <p className="muted">Loading selected session…</p>
        )}
        {!mockMode && selectedAgentQuery.error && (
          <div role="alert" className="error-text">
            <p>
              Could not load session {selectedAgentId}:{" "}
              {selectedAgentQuery.error.message}
            </p>
            <button type="button" onClick={() => setSelectedAgentId(null)}>
              Show loaded sessions
            </button>
          </div>
        )}
        {error && !allowMockFallback && (
          <p className="error-text">{(error as Error).message}</p>
        )}
        {touchCardMode || isMobile ? (
          <div style={{ display: "grid", gap: 10 }}>
            {agentsList.map((agent) => {
              const rawState = agent.state.toLowerCase();
              const mappedStatus: AgentInfo["status"] =
                rawState === "ready" ||
                rawState === "running" ||
                rawState === "executing"
                  ? "running"
                  : rawState === "failed" || rawState === "error"
                    ? "error"
                    : rawState === "starting" || rawState === "spawning"
                      ? "starting"
                      : rawState === "terminating"
                        ? "terminating"
                        : "stopped";
              const rawModel = (
                agent.model ??
                agent.driver ??
                "unknown"
              ).toLowerCase();
              const mappedModel: AgentInfo["model"] = rawModel.includes(
                "claude",
              )
                ? "claude"
                : rawModel.includes("codex") || rawModel.includes("gpt")
                  ? "codex"
                  : rawModel.includes("gemini")
                    ? "gemini"
                    : "unknown";
              return (
                <MobileAgentCard
                  key={agent.agentId}
                  agent={{
                    id: agent.agentId,
                    name:
                      agent.name ?? `${agent.driver ?? "Unknown driver"} agent`,
                    status: mappedStatus,
                    model: mappedModel,
                    ...(agent.runtimeAvailable === false && {
                      currentTask: "Saved session · runtime unavailable",
                    }),
                    lastActivity:
                      Date.parse(agent.lastActivityAt) || Date.now(),
                  }}
                  onSelect={(id) => setSelectedAgentId(id)}
                  {...(!mockMode &&
                    agent.runtimeAvailable !== false && {
                      onStop: (id: string) => interruptMutation.mutate(id),
                      onDelete: (id: string) => terminateMutation.mutate(id),
                    })}
                />
              );
            })}
          </div>
        ) : (
          <div className="table">
            <div className="table__row table__row--header">
              <span>Name / Driver</span>
              <span>Status</span>
              <span>Model</span>
              <span>ID / Health</span>
              <span>Actions</span>
            </div>
            {agentsList.map((agent) => {
              const score = healthScoreMap.get(agent.agentId);
              return (
                <div key={agent.agentId} className="table__row">
                  <span>
                    {agent.name ?? `${agent.driver ?? "Unknown driver"} agent`}
                  </span>
                  <StatusPill
                    tone={statusTone[agent.state.toLowerCase()] ?? "muted"}
                  >
                    {agent.state}
                    {agent.runtimeAvailable === false ? " · saved" : ""}
                  </StatusPill>
                  <span>{agent.model ?? agent.driver ?? "Not recorded"}</span>
                  <span className="mono">
                    {agent.agentId}
                    {score !== undefined ? ` (${score}%)` : ""}
                  </span>
                  <span style={{ display: "flex", gap: 8 }}>
                    <button
                      type="button"
                      onClick={() => setSelectedAgentId(agent.agentId)}
                    >
                      Inspect
                    </button>
                    {!mockMode && (
                      <button
                        type="button"
                        onClick={() => terminateMutation.mutate(agent.agentId)}
                        disabled={
                          terminateMutation.isPending ||
                          agent.runtimeAvailable === false
                        }
                      >
                        Terminate
                      </button>
                    )}
                  </span>
                </div>
              );
            })}
          </div>
        )}
        {hasNextPage && (
          <button
            type="button"
            disabled={isFetchingNextPage}
            onClick={() => void fetchNextPage()}
          >
            {isFetchingNextPage ? "Loading sessions…" : "Load older sessions"}
          </button>
        )}
      </div>

      {currentIncident && (
        <section
          className="card"
          aria-label="Agent incident"
          style={{ marginTop: 16 }}
        >
          <div className="card__header">
            <h3>
              {currentIncident.kind === "failed"
                ? "Agent failure needs review"
                : "Agent stall needs review"}
            </h3>
            <StatusPill
              tone={currentIncident.kind === "failed" ? "danger" : "warning"}
            >
              {currentIncident.agentId}
            </StatusPill>
          </div>
          <p>
            Review the session output and recovery checkpoints below, then mark
            this incident reviewed.
          </p>
          <p className="muted">
            Detected{" "}
            <time dateTime={currentIncident.createdAt}>
              {new Date(currentIncident.createdAt).toLocaleString()}
            </time>
          </p>
          {currentIncident.recoveryCheckpointId && (
            <p>
              Recovery checkpoint:{" "}
              <code>{currentIncident.recoveryCheckpointId}</code>
            </p>
          )}
          <button
            type="button"
            disabled={acknowledgeIncidentMutation.isPending}
            onClick={() =>
              acknowledgeIncidentMutation.mutate({
                agentId: currentIncident.agentId,
                incidentId: currentIncident.id,
              })
            }
          >
            {acknowledgeIncidentMutation.isPending
              ? "Marking reviewed…"
              : "Mark incident reviewed"}
          </button>
          {acknowledgeIncidentMutation.variables?.agentId === activeAgentId &&
            acknowledgeIncidentMutation.error && (
              <p role="alert" className="error-text">
                {acknowledgeIncidentMutation.error.message}
              </p>
            )}
        </section>
      )}
      {incidentQuery.error && (
        <p role="alert" className="error-text">
          Could not load the current incident: {incidentQuery.error.message}
        </p>
      )}

      <div className="card" style={{ marginTop: 16 }}>
        <div className="card__header">
          <h3>Search across agents</h3>
        </div>
        <AgentOutputSearch />
      </div>

      {/* Wave 9 Live Agent Output Stream (VirtualizedOutput + useLogParser) & Interactive Controls */}
      <div className="card" style={{ marginTop: 16 }}>
        <div className="card__header">
          <h3>
            {runtimeAvailable
              ? "Live Agent Console & Output Stream"
              : activeAgentId
                ? "Saved Agent Output"
                : "Agent Output"}
          </h3>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <StatusPill tone="positive">
              {activeAgentId || "No agent selected"}
            </StatusPill>
            <StatusPill
              tone={
                connectionStatus.state === "connected" ? "positive" : "muted"
              }
            >
              {mockMode
                ? "Demo"
                : !runtimeAvailable
                  ? "Saved session"
                  : connectionStatus.state === "connected"
                    ? "Live"
                    : "Polling"}
            </StatusPill>
            <button
              type="button"
              onClick={() => void refetchAgentOutput()}
              disabled={!activeAgentId}
              style={{ fontSize: 12 }}
            >
              Refresh Output
            </button>
            <button
              type="button"
              onClick={() => interruptMutation.mutate(activeAgentId)}
              disabled={
                !runtimeAvailable || interruptMutation.isPending || mockMode
              }
              style={{ fontSize: 12 }}
            >
              Interrupt (SIGINT)
            </button>
          </div>
        </div>
        {activeAgent?.runtimeAvailable === false && (
          <p aria-live="polite">
            The gateway no longer controls this session. Retained output,
            checkpoint history, and recovery remain available. Restore a
            checkpoint into a new session to continue work. An external process
            may still be running; review it before starting replacement work.
          </p>
        )}
        {outputError && !mockMode && (
          <p className="error-text" role="alert">
            {outputError.message}
          </p>
        )}
        {savedOutputAgentId && isLoadingRetainedOutput && (
          <output className="muted">Loading retained output…</output>
        )}
        <div
          style={{
            border: "1px solid var(--border, #2a2f3a)",
            borderRadius: 8,
            overflow: "hidden",
            marginBottom: 12,
            background: "#0d1117",
          }}
        >
          <VirtualizedOutput
            lines={outputLines}
            height={200}
            autoScroll={true}
          />
        </div>
        {savedOutputAgentId && (
          <div style={{ marginBottom: 12 }}>
            {(hasMoreRetainedOutput || retainedOutputError) && (
              <button
                type="button"
                disabled={isFetchingRetainedOutput}
                onClick={() =>
                  void (retainedOutputError && !retainedPageFailed
                    ? retryRetainedOutput({ cancelRefetch: false })
                    : fetchMoreRetainedOutput({ cancelRefetch: false }))
                }
              >
                {isFetchingRetainedOutput
                  ? "Loading retained output…"
                  : retainedOutputError
                    ? "Retry retained output"
                    : "Load more retained output"}
              </button>
            )}
            <p className="muted">
              The console keeps up to {MAX_OUTPUT_LINES.toLocaleString()}{" "}
              recently loaded chunks. Refresh Output starts again at the
              earliest retained output.
            </p>
          </div>
        )}
        {runtimeAvailable && (
          <ContextPackPanel
            key={activeAgentId}
            agentId={activeAgentId}
            instructionDraft={promptInput}
            selectedPack={attachedContextPack}
            onSelect={setSelectedContextPack}
            sending={sendMessageMutation.isPending}
          />
        )}
        {sendMessageMutation.error &&
          sendMessageMutation.variables?.agentId === activeAgentId && (
            <p role="alert" className="error-text">
              {sendMessageMutation.error.message}
            </p>
          )}
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <input
            type="text"
            value={promptInput}
            disabled={
              !runtimeAvailable || sendMessageMutation.isPending || mockMode
            }
            onChange={(e) => setPromptInput(e.target.value)}
            placeholder={`Send prompt or instruction to ${activeAgentId}...`}
            aria-label="Send prompt to agent"
            style={{ flex: 1 }}
          />
          <button
            type="button"
            className="primary-button"
            disabled={
              !runtimeAvailable ||
              !promptInput.trim() ||
              sendMessageMutation.isPending ||
              mockMode
            }
            onClick={() =>
              sendMessageMutation.mutate({
                agentId: activeAgentId,
                content: promptInput.trim(),
                ...(attachedContextPack && {
                  contextPackId: attachedContextPack.id,
                }),
              })
            }
          >
            {sendMessageMutation.isPending ? "Sending..." : "Send Prompt"}
          </button>
        </div>
      </div>

      <AgentContextPanel
        key={`context-automation:${contextAgentId}`}
        agentId={contextAgentId}
        isLive={agentsList.some(
          (agent) =>
            agent.agentId === contextAgentId &&
            agent.runtimeAvailable !== false,
        )}
        onInspectAgent={(agentId) => {
          setInventoryFilter("all");
          setSelectedAgentId(agentId);
          void queryClient.invalidateQueries({ queryKey: ["agents", "list"] });
        }}
      />

      <HandoffPanel
        agentId={activeAgentId}
        initialHandoffId={
          !mockMode && activeAgentId === linked.agentId
            ? linked.handoffId
            : null
        }
        agents={agentsList}
        onInspectAgent={(agentId) => {
          setInventoryFilter("all");
          setSelectedAgentId(agentId);
          void queryClient.invalidateQueries({ queryKey: ["agents", "list"] });
        }}
      />

      <AgentPerformancePanel agentId={activeAgentId} />

      {/* Wave 7 Session Lifecycle Inspector: Checkpoints, Output Search & Approvals */}
      <div className="grid grid--2" style={{ marginTop: 16 }}>
        <div className="card">
          <div className="card__header">
            <h3>Session Lifecycle & Compaction</h3>
            <StatusPill tone="positive">{activeAgentId}</StatusPill>
          </div>
          <p className="muted">
            Save and recover agent conversations, manage periodic checkpoints,
            and search retained output.
          </p>
          <div
            style={{
              display: "flex",
              gap: 8,
              flexWrap: "wrap",
              marginBottom: 12,
            }}
          >
            <button
              type="button"
              onClick={() => compactCheckpointsMutation.mutate(activeAgentId)}
              disabled={
                !activeAgentId ||
                compactCheckpointsMutation.isPending ||
                mockMode
              }
            >
              Compact Checkpoints
            </button>
            <button
              type="button"
              onClick={() =>
                toggleAutoCheckpointMutation.mutate({
                  agentId: activeAgentId,
                  enable: !autoCheckpointStatus?.active,
                })
              }
              disabled={
                !runtimeAvailable ||
                toggleAutoCheckpointMutation.isPending ||
                mockMode
              }
            >
              {autoCheckpointStatus?.active
                ? `Stop Auto-Checkpoint (${autoCheckpointStatus.checkpointCount ?? 0})`
                : "Enable Auto-Checkpoint"}
            </button>
          </div>
          {inspectorStatus && <p className="mono">{inspectorStatus}</p>}
          <SessionCheckpointPanel
            agentId={activeAgentId}
            disabled={mockMode}
            runtimeAvailable={runtimeAvailable}
            onInspectAgent={(agentId) => {
              setInventoryFilter("all");
              setSelectedAgentId(agentId);
              void queryClient.invalidateQueries({
                queryKey: ["agents", "list"],
              });
            }}
          />
          {!mockMode && (
            <AgentOutputSearch key={activeAgentId} agentId={activeAgentId} />
          )}
        </div>

        <ApprovalQueue />
      </div>
    </div>
  );
}
