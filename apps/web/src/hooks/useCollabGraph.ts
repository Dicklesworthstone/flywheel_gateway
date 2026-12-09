/**
 * Collaboration Graph hooks for real-time agent coordination visualization.
 *
 * Provides hooks for fetching graph data including agents, reservations,
 * conflicts, and messages. Supports WebSocket subscriptions for real-time
 * updates and view mode filtering.
 */

import type {
  DeadlockReleaseReceipt,
  HandoffPhase,
  ReservationWaitEvidence,
} from "@flywheel/shared/types";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useWebSocket } from "../lib/websocket-context";
import { useUiStore } from "../stores/ui";
import { useAllowMockFallback } from "./useMockFallback";

// ============================================================================
// Types
// ============================================================================

export type AgentStatus = "active" | "idle" | "waiting" | "blocked" | "unknown";
export type ConflictType = "deadlock" | "contention" | "timeout";
export type ConflictSeverity = "warning" | "critical";
export type ResourceType = "file" | "directory" | "lock";
export type EdgeType =
  | "message"
  | "handoff"
  | "dependency"
  | "reservation"
  | "waiting";
export type ViewMode = "agents" | "files" | "full";

export interface AgentNode {
  id: string;
  agentId: string;
  projectId?: string;
  name: string;
  status: AgentStatus;
  currentTask?: string;
  reservationCount: number;
  messagesSent: number;
  messagesReceived: number;
  lastActiveAt: string;
}

export interface ReservationNode {
  id: string;
  projectId?: string;
  resourcePath: string;
  patterns?: string[];
  resourceType: ResourceType;
  holderId: string;
  waiters: string[];
  acquiredAt: string;
  expiresAt: string;
  mode: "exclusive" | "shared";
}

export interface ConflictNode {
  id: string;
  projectId?: string;
  conflictType: ConflictType;
  involvedAgents: string[];
  involvedResources: string[];
  severity: ConflictSeverity;
  detectedAt: string;
  resolution?: string;
  waits?: ReservationWaitEvidence[];
}

export interface MessageEvent {
  id: string;
  projectId?: string;
  fromAgentId: string;
  toAgentId: string;
  subject: string;
  timestamp: string;
  threadId?: string;
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  type: EdgeType;
  animated?: boolean;
  label?: string;
  data?: Record<string, unknown>;
}

export interface GraphStats {
  totalAgents: number;
  activeAgents: number;
  blockedAgents: number;
  totalReservations: number;
  activeConflicts: number;
  messagesLast5m: number;
  pendingHandoffs?: number;
  transferringHandoffs?: number;
  handoffsNeedingReview?: number;
}

export interface GraphHandoff {
  id: string;
  projectId: string;
  sourceAgentId: string;
  targetAgentId: string | null;
  state: "pending" | "transferring" | "needs_review";
  phase: HandoffPhase;
  deliveryStatus?: "not_applied" | "uncertain" | "verified";
  expiresAt: string;
  updatedAt: string;
}

export interface CollabGraphData {
  projectIds?: string[];
  handoffs?: GraphHandoff[];
  handoffNextCursor?: string;
  agents: AgentNode[];
  reservations: ReservationNode[];
  conflicts: ConflictNode[];
  recentMessages: MessageEvent[];
  edges: GraphEdge[];
  stats: GraphStats;
  lastUpdated: string;
}

// ============================================================================
// Mock Data (used when mockMode is enabled or API unavailable)
// ============================================================================

const mockAgentNodes: AgentNode[] = [
  {
    id: "agent-node-1",
    agentId: "agent-ax7",
    name: "Claude Opus - Architect",
    status: "active",
    currentTask: "Implementing session handoff protocol",
    reservationCount: 3,
    messagesSent: 12,
    messagesReceived: 8,
    lastActiveAt: new Date(Date.now() - 30000).toISOString(),
  },
  {
    id: "agent-node-2",
    agentId: "agent-bp2",
    name: "Claude Sonnet - Coder",
    status: "waiting",
    currentTask: "Waiting for file reservation",
    reservationCount: 1,
    messagesSent: 5,
    messagesReceived: 4,
    lastActiveAt: new Date(Date.now() - 120000).toISOString(),
  },
  {
    id: "agent-node-3",
    agentId: "agent-km9",
    name: "Claude Haiku - Tester",
    status: "active",
    currentTask: "Running integration tests",
    reservationCount: 0,
    messagesSent: 3,
    messagesReceived: 6,
    lastActiveAt: new Date(Date.now() - 15000).toISOString(),
  },
  {
    id: "agent-node-4",
    agentId: "agent-qr3",
    name: "Codex - Reviewer",
    status: "idle",
    reservationCount: 0,
    messagesSent: 1,
    messagesReceived: 2,
    lastActiveAt: new Date(Date.now() - 300000).toISOString(),
  },
  {
    id: "agent-node-5",
    agentId: "agent-zx1",
    name: "Claude Opus - Planner",
    status: "blocked",
    currentTask: "Waiting for conflict resolution",
    reservationCount: 2,
    messagesSent: 7,
    messagesReceived: 9,
    lastActiveAt: new Date(Date.now() - 60000).toISOString(),
  },
];

const mockReservationNodes: ReservationNode[] = [
  {
    id: "res-node-1",
    resourcePath: "src/services/handoff.service.ts",
    resourceType: "file",
    holderId: "agent-ax7",
    waiters: ["agent-bp2"],
    acquiredAt: new Date(Date.now() - 600000).toISOString(),
    expiresAt: new Date(Date.now() + 1800000).toISOString(),
    mode: "exclusive",
  },
  {
    id: "res-node-2",
    resourcePath: "src/services/checkpoint.service.ts",
    resourceType: "file",
    holderId: "agent-ax7",
    waiters: [],
    acquiredAt: new Date(Date.now() - 300000).toISOString(),
    expiresAt: new Date(Date.now() + 2100000).toISOString(),
    mode: "exclusive",
  },
  {
    id: "res-node-3",
    resourcePath: "src/routes/**/*.ts",
    resourceType: "directory",
    holderId: "agent-ax7",
    waiters: ["agent-zx1"],
    acquiredAt: new Date(Date.now() - 900000).toISOString(),
    expiresAt: new Date(Date.now() + 900000).toISOString(),
    mode: "exclusive",
  },
  {
    id: "res-node-4",
    resourcePath: "src/utils/*.ts",
    resourceType: "directory",
    holderId: "agent-bp2",
    waiters: [],
    acquiredAt: new Date(Date.now() - 120000).toISOString(),
    expiresAt: new Date(Date.now() + 2400000).toISOString(),
    mode: "shared",
  },
  {
    id: "res-node-5",
    resourcePath: "tests/**/*.test.ts",
    resourceType: "directory",
    holderId: "agent-zx1",
    waiters: [],
    acquiredAt: new Date(Date.now() - 180000).toISOString(),
    expiresAt: new Date(Date.now() + 2220000).toISOString(),
    mode: "shared",
  },
];

const mockConflictNodes: ConflictNode[] = [
  {
    id: "conflict-1",
    conflictType: "contention",
    involvedAgents: ["agent-ax7", "agent-bp2"],
    involvedResources: ["src/services/handoff.service.ts"],
    severity: "warning",
    detectedAt: new Date(Date.now() - 60000).toISOString(),
  },
  {
    id: "conflict-2",
    conflictType: "deadlock",
    involvedAgents: ["agent-ax7", "agent-zx1"],
    involvedResources: ["src/routes/**/*.ts", "tests/**/*.test.ts"],
    severity: "critical",
    detectedAt: new Date(Date.now() - 30000).toISOString(),
  },
];

const mockRecentMessages: MessageEvent[] = [
  {
    id: "msg-1",
    fromAgentId: "agent-ax7",
    toAgentId: "agent-km9",
    subject: "Ready for testing",
    timestamp: new Date(Date.now() - 30000).toISOString(),
    threadId: "handoff-impl",
  },
  {
    id: "msg-2",
    fromAgentId: "agent-km9",
    toAgentId: "agent-ax7",
    subject: "Tests started",
    timestamp: new Date(Date.now() - 15000).toISOString(),
    threadId: "handoff-impl",
  },
  {
    id: "msg-3",
    fromAgentId: "agent-bp2",
    toAgentId: "agent-ax7",
    subject: "Requesting file access",
    timestamp: new Date(Date.now() - 60000).toISOString(),
    threadId: "file-access",
  },
  {
    id: "msg-4",
    fromAgentId: "agent-zx1",
    toAgentId: "all",
    subject: "Planning session complete",
    timestamp: new Date(Date.now() - 120000).toISOString(),
    threadId: "planning",
  },
];

function buildMockEdges(): GraphEdge[] {
  const edges: GraphEdge[] = [];

  // Message edges between agents
  for (const msg of mockRecentMessages) {
    if (msg.toAgentId !== "all") {
      const fromIdx = mockAgentNodes.findIndex(
        (a) => a.agentId === msg.fromAgentId,
      );
      const toIdx = mockAgentNodes.findIndex(
        (a) => a.agentId === msg.toAgentId,
      );
      // Skip edges with invalid agent references
      if (fromIdx < 0 || toIdx < 0) continue;
      edges.push({
        id: `edge-msg-${msg.id}`,
        source: `agent-node-${fromIdx + 1}`,
        target: `agent-node-${toIdx + 1}`,
        type: "message",
        animated: true,
        label: msg.subject,
      });
    }
  }

  // Reservation edges (agent owns resource)
  for (const res of mockReservationNodes) {
    const holderIdx = mockAgentNodes.findIndex(
      (a) => a.agentId === res.holderId,
    );
    if (holderIdx >= 0) {
      edges.push({
        id: `edge-res-${res.id}`,
        source: `agent-node-${holderIdx + 1}`,
        target: res.id,
        type: "reservation",
        animated: false,
      });
    }

    // Waiting edges
    for (const waiter of res.waiters) {
      const waiterIdx = mockAgentNodes.findIndex((a) => a.agentId === waiter);
      if (waiterIdx >= 0) {
        edges.push({
          id: `edge-wait-${res.id}-${waiter}`,
          source: `agent-node-${waiterIdx + 1}`,
          target: res.id,
          type: "waiting",
          animated: true,
        });
      }
    }
  }

  // Conflict dependency edges
  for (const conflict of mockConflictNodes) {
    for (let i = 1; i < conflict.involvedAgents.length; i++) {
      const srcIdx = mockAgentNodes.findIndex(
        (a) => a.agentId === conflict.involvedAgents[0],
      );
      const tgtIdx = mockAgentNodes.findIndex(
        (a) => a.agentId === conflict.involvedAgents[i],
      );
      if (srcIdx >= 0 && tgtIdx >= 0) {
        edges.push({
          id: `edge-dep-${conflict.id}-${i}`,
          source: `agent-node-${srcIdx + 1}`,
          target: `agent-node-${tgtIdx + 1}`,
          type: "dependency",
          animated: true,
          data: { conflictId: conflict.id, severity: conflict.severity },
        });
      }
    }
  }

  return edges;
}

const mockGraphData: CollabGraphData = {
  agents: mockAgentNodes,
  reservations: mockReservationNodes,
  conflicts: mockConflictNodes,
  recentMessages: mockRecentMessages,
  edges: buildMockEdges(),
  stats: {
    totalAgents: 5,
    activeAgents: 2,
    blockedAgents: 1,
    totalReservations: 5,
    activeConflicts: 2,
    messagesLast5m: 4,
  },
  lastUpdated: new Date().toISOString(),
};

// ============================================================================
// API Client
// ============================================================================

const API_BASE = "/api/collaboration";

export class GraphHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function fetchAPI<T>(
  endpoint: string,
  options?: RequestInit,
): Promise<T> {
  const token = import.meta.env["VITE_GATEWAY_TOKEN"]?.trim();
  const response = await fetch(`${API_BASE}${endpoint}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(token && { Authorization: `Bearer ${token}` }),
      ...options?.headers,
    },
  });

  if (!response.ok) {
    const error = await response
      .json()
      .catch(() => ({ message: "Request failed" }));
    throw new GraphHttpError(
      error.error?.message || error.message || `HTTP ${response.status}`,
      response.status,
    );
  }

  const json = await response.json();
  return json.data ?? json;
}

// ============================================================================
// Query Hooks
// ============================================================================

interface UseQueryResult<T> {
  data: T | null;
  isLoading: boolean;
  error: Error | null;
  refetch: () => void;
}

function useQuery<T>(endpoint: string, mockData: T): UseQueryResult<T> {
  const mockMode = useUiStore((state) => state.mockMode);
  const allowMockFallback = useAllowMockFallback();
  const [data, setData] = useState<T | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const requestRef = useRef<AbortController | null>(null);
  const pendingRefreshRef = useRef(false);

  const mockDataRef = useRef(mockData);
  useEffect(() => {
    mockDataRef.current = mockData;
  }, [mockData]);

  const fetch = useCallback(
    async function fetchData(): Promise<void> {
      // Event bursts must not continually cancel a slower graph snapshot. Finish
      // the current read and coalesce all intervening changes into one follow-up.
      if (requestRef.current && !requestRef.current.signal.aborted) {
        pendingRefreshRef.current = true;
        return;
      }
      const request = new AbortController();
      requestRef.current = request;
      setIsLoading(true);
      setError(null);

      try {
        const result = mockMode
          ? await new Promise<T>((resolve) =>
              setTimeout(() => resolve(mockDataRef.current), 300),
            )
          : await fetchAPI<T>(endpoint, { signal: request.signal });
        if (request.signal.aborted) return;
        setData(result);
      } catch (e) {
        if (request.signal.aborted) return;
        setError(e instanceof Error ? e : new Error("Unknown error"));
        if (allowMockFallback) {
          setData(mockDataRef.current);
        } else {
          setData(null);
        }
      } finally {
        if (requestRef.current === request) {
          requestRef.current = null;
          if (!request.signal.aborted) {
            setIsLoading(false);
            if (pendingRefreshRef.current) {
              pendingRefreshRef.current = false;
              void fetchData();
            }
          }
        }
      }
    },
    [endpoint, mockMode, allowMockFallback],
  );

  useEffect(() => {
    setData(null);
    void fetch();
    // Discover new agents/projects and reconcile expiry even if no event is
    // emitted, or the connection is temporarily unavailable.
    const timer = mockMode
      ? undefined
      : setInterval(() => void fetch(), 30_000);
    return () => {
      if (timer !== undefined) clearInterval(timer);
      requestRef.current?.abort();
      requestRef.current = null;
      pendingRefreshRef.current = false;
    };
  }, [fetch, mockMode]);

  return { data, isLoading, error, refetch: fetch };
}

/**
 * Hook to fetch full collaboration graph data.
 */
export function useCollabGraphData(
  projectId?: string,
): UseQueryResult<CollabGraphData> {
  return useQuery(
    projectId ? `/graph?projectId=${encodeURIComponent(projectId)}` : "/graph",
    mockGraphData,
  );
}

export function fetchCollaborationHandoffs(
  projectId: string,
  cursor: string,
  signal: AbortSignal,
) {
  const search = new URLSearchParams({ cursor });
  if (projectId) search.set("projectId", projectId);
  return fetchAPI<{ handoffs: GraphHandoff[]; nextCursor?: string }>(
    `/graph/handoffs?${search}`,
    { signal },
  );
}

export type DeadlockRelease = Pick<
  DeadlockReleaseReceipt,
  "cycleId" | "projectId" | "reservationId" | "holderId"
>;

export async function releaseDeadlockLease(
  action: DeadlockRelease,
  signal: AbortSignal,
) {
  const { cycleId, ...lease } = action;
  const receipt = await fetchAPI<DeadlockReleaseReceipt>(
    `/graph/deadlocks/${encodeURIComponent(cycleId)}/release`,
    {
      method: "POST",
      body: JSON.stringify(lease),
      signal,
    },
  );
  if (
    !receipt ||
    receipt.released !== true ||
    receipt.cycleId !== cycleId ||
    receipt.projectId !== lease.projectId ||
    receipt.reservationId !== lease.reservationId ||
    receipt.holderId !== lease.holderId ||
    !receipt.releasedBy ||
    !Number.isFinite(Date.parse(receipt.releasedAt))
  ) {
    throw new Error(
      "The gateway did not confirm the selected reservation release.",
    );
  }
  return receipt;
}

/**
 * Hook to fetch graph statistics only (lighter weight).
 */
export function useCollabGraphStats(): UseQueryResult<GraphStats> {
  return useQuery("/graph/stats", mockGraphData.stats);
}

/**
 * Hook to fetch active agents.
 */
export function useCollabAgents(): UseQueryResult<AgentNode[]> {
  return useQuery("/agents", mockAgentNodes);
}

/**
 * Hook to fetch active reservations.
 */
export function useCollabReservations(): UseQueryResult<ReservationNode[]> {
  return useQuery("/reservations", mockReservationNodes);
}

/**
 * Hook to fetch active conflicts.
 */
export function useCollabConflicts(): UseQueryResult<ConflictNode[]> {
  return useQuery("/conflicts", mockConflictNodes);
}

/**
 * Hook to fetch recent messages for message flow visualization.
 */
export function useCollabMessages(
  limit: number = 20,
): UseQueryResult<MessageEvent[]> {
  return useQuery(
    `/messages?limit=${limit}`,
    mockRecentMessages.slice(0, limit),
  );
}

// ============================================================================
// WebSocket Subscription Hook
// ============================================================================

interface GraphEvent {
  channel: string;
  payload: unknown;
  timestamp: string;
}

interface UseGraphSubscriptionOptions {
  workspaceIds: string[];
  agentIds: string[];
  onRefresh: () => void;
}

interface UseGraphSubscriptionResult {
  connected: boolean;
  lastEvent: GraphEvent | null;
  eventCount: number;
  reconnect: () => void;
}

/**
 * Hook to subscribe to real-time graph updates via WebSocket.
 * Updates are batched at 100ms intervals to prevent UI thrashing.
 */
export function useGraphSubscription(
  options: UseGraphSubscriptionOptions,
): UseGraphSubscriptionResult {
  const mockMode = useUiStore((state) => state.mockMode);
  const { status, subscribe, reconnect } = useWebSocket();
  const [lastEvent, setLastEvent] = useState<GraphEvent | null>(null);
  const [eventCount, setEventCount] = useState(0);
  const refreshRef = useRef(options.onRefresh);
  useEffect(() => {
    refreshRef.current = options.onRefresh;
  }, [options.onRefresh]);

  const channelKey = JSON.stringify(
    [
      ...new Set([
        ...options.workspaceIds.flatMap((workspaceId) => [
          `workspace:reservations:${workspaceId}`,
          `workspace:conflicts:${workspaceId}`,
          `workspace:graph:${workspaceId}`,
          `workspace:handoffs:${workspaceId}`,
        ]),
        ...options.agentIds.map((agentId) => `agent:state:${agentId}`),
      ]),
    ].sort(),
  );

  useEffect(() => {
    if (mockMode) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pendingCount = 0;
    let latest: GraphEvent | null = null;
    const refreshAfterGap = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      pendingCount = 0;
      refreshRef.current();
    };
    const unsubscribers = (JSON.parse(channelKey) as string[]).map((channel) =>
      subscribe(
        channel,
        (payload) => {
          pendingCount++;
          latest = { channel, payload, timestamp: new Date().toISOString() };
          if (timer !== undefined) return;
          timer = setTimeout(() => {
            timer = undefined;
            setEventCount((count) => count + pendingCount);
            setLastEvent(latest);
            pendingCount = 0;
            refreshRef.current();
          }, 100);
        },
        refreshAfterGap,
      ),
    );
    return () => {
      for (const unsubscribe of unsubscribers) unsubscribe();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [mockMode, channelKey, subscribe]);

  useEffect(() => {
    // The shared provider owns cursors, acknowledgments, replay and backoff.
    // Reconcile the snapshot as well: new projects/agents may have appeared
    // while no subscription existed for them.
    if (!mockMode && status.lastConnectedAt !== null) refreshRef.current();
  }, [mockMode, status.lastConnectedAt]);

  return {
    connected: !mockMode && status.state === "connected",
    lastEvent,
    eventCount,
    reconnect,
  };
}

// ============================================================================
// View Mode and Filtering
// ============================================================================

interface FilteredGraphData {
  nodes: Array<AgentNode | ReservationNode | ConflictNode>;
  edges: GraphEdge[];
}

/**
 * Hook to filter graph data based on view mode.
 */
export function useFilteredGraph(
  data: CollabGraphData | null,
  viewMode: ViewMode,
): FilteredGraphData {
  return useMemo(() => {
    if (!data) {
      return { nodes: [], edges: [] };
    }

    switch (viewMode) {
      case "agents":
        // Only show agent nodes and message/handoff edges
        return {
          nodes: data.agents,
          edges: data.edges.filter(
            (e) =>
              e.type === "message" ||
              e.type === "handoff" ||
              e.type === "dependency",
          ),
        };

      case "files":
        // Show agent nodes, reservation nodes, and ownership edges
        return {
          nodes: [...data.agents, ...data.reservations],
          edges: data.edges.filter(
            (e) => e.type === "reservation" || e.type === "waiting",
          ),
        };

      default:
        // Show everything (full mode)
        return {
          nodes: [...data.agents, ...data.reservations, ...data.conflicts],
          edges: data.edges,
        };
    }
  }, [data, viewMode]);
}

// ============================================================================
// Selection State
// ============================================================================

interface UseGraphSelectionResult {
  selectedNodeId: string | null;
  selectedEdgeId: string | null;
  selectNode: (nodeId: string | null) => void;
  selectEdge: (edgeId: string | null) => void;
  clearSelection: () => void;
}

/**
 * Hook to manage graph selection state.
 */
export function useGraphSelection(): UseGraphSelectionResult {
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);

  const selectNode = useCallback((nodeId: string | null) => {
    setSelectedNodeId(nodeId);
    setSelectedEdgeId(null);
  }, []);

  const selectEdge = useCallback((edgeId: string | null) => {
    setSelectedEdgeId(edgeId);
    setSelectedNodeId(null);
  }, []);

  const clearSelection = useCallback(() => {
    setSelectedNodeId(null);
    setSelectedEdgeId(null);
  }, []);

  return {
    selectedNodeId,
    selectedEdgeId,
    selectNode,
    selectEdge,
    clearSelection,
  };
}

// ============================================================================
// Utility Functions
// ============================================================================

/**
 * Get status color for an agent node.
 */
export function getAgentStatusColor(status: AgentStatus): string {
  switch (status) {
    case "active":
      return "var(--positive)";
    case "idle":
      return "var(--text-muted)";
    case "waiting":
      return "var(--warning)";
    case "blocked":
      return "var(--danger)";
    default:
      return "var(--text-muted)";
  }
}

/**
 * Get edge style based on type.
 */
export function getEdgeStyle(type: EdgeType): {
  stroke: string;
  strokeDasharray?: string;
  animated: boolean;
} {
  switch (type) {
    case "message":
      return {
        stroke: "var(--text-muted)",
        strokeDasharray: "5,5",
        animated: true,
      };
    case "handoff":
      return { stroke: "var(--primary)", animated: true };
    case "dependency":
      return {
        stroke: "var(--danger)",
        strokeDasharray: "3,3",
        animated: true,
      };
    case "reservation":
      return { stroke: "var(--positive)", animated: false };
    case "waiting":
      return {
        stroke: "var(--warning)",
        strokeDasharray: "5,5",
        animated: true,
      };
    default:
      return { stroke: "var(--border)", animated: false };
  }
}

/**
 * Get conflict severity color.
 */
export function getConflictSeverityColor(severity: ConflictSeverity): string {
  switch (severity) {
    case "critical":
      return "var(--danger)";
    case "warning":
      return "var(--warning)";
    default:
      return "var(--text-muted)";
  }
}

/**
 * Format time relative to now.
 */
export function formatRelativeTime(dateString: string): string {
  const date = new Date(dateString);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffSecs = Math.floor(diffMs / 1000);
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMs / 3600000);

  if (diffSecs < 60) return `${diffSecs}s ago`;
  if (diffMins < 60) return `${diffMins}m ago`;
  if (diffHours < 24) return `${diffHours}h ago`;
  return `${Math.floor(diffMs / 86400000)}d ago`;
}

/**
 * Calculate time remaining until expiry.
 */
export function formatTimeRemaining(dateString: string): string {
  const date = new Date(dateString);
  const now = new Date();
  const diffMs = date.getTime() - now.getTime();

  if (diffMs <= 0) return "expired";

  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMs / 3600000);

  if (diffMins < 60) return `${diffMins}m`;
  return `${diffHours}h ${diffMins % 60}m`;
}
