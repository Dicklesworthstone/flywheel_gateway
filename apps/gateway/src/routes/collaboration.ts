/**
 * Collaboration Graph Routes - REST API endpoints for real-time agent coordination visualization.
 *
 * Aggregates live agent states, file reservations, conflict records, and
 * coordination events into the graph structure consumed by CollaborationGraph.tsx.
 */

import { createHash } from "node:crypto";
import { createCursor, decodeCursor } from "@flywheel/shared/api/pagination";
import type { HandoffDeliveryReceipt, HandoffPhase, ReservationWaitEvidence } from "@flywheel/shared/types";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { sqlite } from "../db";
import { type AuthContext, requireAdminMiddleware } from "../middleware/auth";
import { getLogger } from "../middleware/correlation";
import { getAgent, listAgents } from "../services/agent";
import {
  type Conflict,
  getActiveConflicts,
} from "../services/conflict.service";
import { getBranchAssignments } from "../services/git.service";
import { getGraphBridgeService } from "../services/graph-bridge";
import { getGraphEventsService } from "../services/graph-events";
import {
  getReservationStats,
  listReservations,
  reconcileReservationConflicts,
  releaseDeadlockedReservation,
} from "../services/reservation.service";
import { reservationDeadlocks, reservationWaits } from "../services/reservation-waits.service";
import {
  sendConflict,
  sendInternalError,
  sendResource,
  sendValidationError,
} from "../utils/response";
import { transformZodError } from "../utils/validation";
import { getHub } from "../ws/hub";

const collaboration = new Hono<{ Variables: { auth: AuthContext | undefined } }>();

// Graphs include actual Agent Mail sender/recipient metadata. Preserve the
// same authorization boundary as /mail instead of exposing a second inbox.
collaboration.use("*", requireAdminMiddleware());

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

export interface AgentNode {
  id: string;
  agentId: string;
  projectId: string;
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
  projectId: string;
  resourcePath: string;
  patterns: string[];
  resourceType: ResourceType;
  holderId: string;
  waiters: string[];
  acquiredAt: string;
  expiresAt: string;
  mode: "exclusive" | "shared";
}

export interface ConflictNode {
  id: string;
  projectId: string;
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
  projectId: string;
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
  pendingHandoffs: number;
  transferringHandoffs: number;
  handoffsNeedingReview: number;
}

export interface GraphHandoff {
  id: string;
  projectId: string;
  sourceAgentId: string;
  targetAgentId: string | null;
  phase: HandoffPhase;
  state: "needs_review" | "transferring" | "pending";
  expiresAt: string;
  updatedAt: string;
  deliveryStatus?: HandoffDeliveryReceipt["status"];
}

export interface CollabGraphData {
  projectIds: string[];
  agents: AgentNode[];
  reservations: ReservationNode[];
  conflicts: ConflictNode[];
  recentMessages: MessageEvent[];
  handoffs: GraphHandoff[];
  handoffNextCursor?: string;
  edges: GraphEdge[];
  stats: GraphStats;
  lastUpdated: string;
}

const MessagesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

const ProjectQuerySchema = z.object({
  projectId: z.string().min(1).max(4096).optional(),
});

const MailEventSchema = z.object({
  messageId: z.string().min(1),
  projectId: z.string().min(1),
  from: z.object({ agentId: z.string().min(1) }),
  to: z.object({ agentId: z.string().min(1) }),
  subject: z.string(),
  receivedAt: z.string(),
  threadId: z.string().optional(),
});

type LiveAgent = Extract<
  Awaited<ReturnType<typeof getAgent>>,
  { runtimeAvailable: true }
>;

function agentKey(projectId: string, agentId: string): string {
  return JSON.stringify([projectId, agentId]);
}

function agentNodeId(projectId: string, agentId: string): string {
  return `agent-node-${encodeURIComponent(projectId)}:${encodeURIComponent(agentId)}`;
}

function mapLifecycleStatus(state: string): AgentStatus {
  const normalized = state.toLowerCase();
  if (
    normalized === "working" ||
    normalized === "thinking" ||
    normalized === "tool_calling" ||
    normalized === "running" ||
    normalized === "executing" ||
    normalized === "active"
  ) {
    return "active";
  }
  if (
    normalized === "paused" ||
    normalized === "waiting" ||
    normalized === "waiting_input"
  ) {
    return "waiting";
  }
  if (
    normalized === "error" ||
    normalized === "failed" ||
    normalized === "stalled" ||
    normalized === "blocked"
  ) {
    return "blocked";
  }
  return "idle";
}

async function gatherReservations(
  projectIds: string[],
): Promise<ReservationNode[]> {
  const nodes: ReservationNode[] = [];
  for (const projectId of projectIds) {
    let cursor: string | undefined;
    do {
      const page = await listReservations({
        projectId,
        limit: 100,
        ...(cursor && { startingAfter: cursor }),
      });
      for (const reservation of page.reservations) {
        const primaryPattern = reservation.patterns[0] ?? "*";
        nodes.push({
          id: reservation.id,
          projectId,
          resourcePath: primaryPattern,
          patterns: reservation.patterns,
          resourceType:
            primaryPattern.includes("*") || primaryPattern.endsWith("/")
              ? "directory"
              : "file",
          holderId: reservation.agentId,
          waiters: [],
          acquiredAt: reservation.createdAt.toISOString(),
          expiresAt: reservation.expiresAt.toISOString(),
          mode: reservation.mode,
        });
      }
      cursor = page.hasMore ? page.nextCursor : undefined;
    } while (cursor);
  }
  return nodes;
}

async function gatherConflicts(
  reservations: ReservationNode[],
  projectIds: string[],
  observations: Conflict[],
): Promise<ConflictNode[]> {
  const conflicts: ConflictNode[] = [];
  const reservationById = new Map(reservations.map((r) => [r.id, r]));
  const waitsByProject = reservationWaits(observations, reservations);

  for (const projectId of projectIds) {
    const waits = waitsByProject.get(projectId) ?? [];
    for (const wait of waits) {
      const lease = reservationById.get(wait.reservationId)!;
      if (!lease.waiters.includes(wait.waiterId)) {
        lease.waiters.push(wait.waiterId);
      }
      conflicts.push({
        id: wait.conflictId, projectId, conflictType: "contention",
        involvedAgents: [wait.holderId, wait.waiterId],
        involvedResources: [wait.overlappingPattern], severity: "warning",
        detectedAt: wait.detectedAt,
      });
    }
    conflicts.push(...reservationDeadlocks(projectId, waits));

    const assignments = await getBranchAssignments(projectId);
    const owners = new Map(assignments.map((a) => [a.branchName, a.agentId]));
    const predRows = sqlite
      .query(
        `SELECT * FROM conflict_predictions
         WHERE repository_id = ? AND has_conflicts = 1 AND expires_at > ?
         ORDER BY predicted_at DESC`,
      )
      .all(projectId, Date.now()) as Array<Record<string, unknown>>;
    for (const row of predRows) {
      const id = String(row["id"]);
      const involvedAgents = [row["branch_a"], row["branch_b"]].flatMap(
        (branch) => {
          const owner = owners.get(String(branch));
          return owner ? [owner] : [];
        },
      );
      let files: string[] = [];
      try {
        files = z
          .array(z.string())
          .parse(JSON.parse(String(row["conflicting_files"] ?? "[]")));
      } catch {}
      conflicts.push({
        id,
        projectId,
        conflictType: "contention",
        involvedAgents,
        involvedResources: files,
        severity: row["severity"] === "high" ? "critical" : "warning",
        detectedAt: new Date(Number(row["predicted_at"])).toISOString(),
        ...(typeof row["recommendation"] === "string" && {
          resolution: row["recommendation"],
        }),
      });
    }
  }

  return conflicts;
}

async function gatherAgents(
  liveAgents: LiveAgent[],
  reservations: ReservationNode[],
  conflicts: ConflictNode[],
  messages: MessageEvent[],
  handoffs: GraphHandoff[],
): Promise<AgentNode[]> {
  const nodes = new Map<string, AgentNode>();
  const ensureAgent = (
    projectId: string,
    agentId: string,
    timestamp: string,
  ) => {
    const key = agentKey(projectId, agentId);
    let node = nodes.get(key);
    if (!node) {
      node = {
        id: agentNodeId(projectId, agentId),
        projectId,
        agentId,
        name: agentId,
        status: "unknown",
        reservationCount: 0,
        messagesSent: 0,
        messagesReceived: 0,
        lastActiveAt: timestamp,
      };
      nodes.set(key, node);
    }
    if (timestamp > node.lastActiveAt) node.lastActiveAt = timestamp;
    return node;
  };

  for (const agent of liveAgents) {
    const node = ensureAgent(
      agent.config.workspaceId,
      agent.agentId,
      agent.lastActivityAt,
    );
    node.name = `${agent.driver}:${agent.agentId}`;
    node.status = mapLifecycleStatus(agent.state);
  }
  for (const reservation of reservations) {
    ensureAgent(
      reservation.projectId,
      reservation.holderId,
      reservation.acquiredAt,
    ).reservationCount++;
    for (const waiter of reservation.waiters) {
      const node = ensureAgent(
        reservation.projectId,
        waiter,
        reservation.acquiredAt,
      );
      node.status = "waiting";
      node.currentTask = `Waiting for ${reservation.resourcePath}`;
    }
  }
  for (const conflict of conflicts) {
    for (const agentId of conflict.involvedAgents) {
      const node = ensureAgent(
        conflict.projectId,
        agentId,
        conflict.detectedAt,
      );
      if (conflict.severity === "critical") node.status = "blocked";
    }
  }
  for (const message of messages) {
    ensureAgent(message.projectId, message.fromAgentId, message.timestamp)
      .messagesSent++;
    ensureAgent(message.projectId, message.toAgentId, message.timestamp)
      .messagesReceived++;
  }
  for (const handoff of handoffs) {
    ensureAgent(handoff.projectId, handoff.sourceAgentId, handoff.updatedAt);
    if (handoff.targetAgentId) {
      ensureAgent(handoff.projectId, handoff.targetAgentId, handoff.updatedAt);
    }
  }
  return [...nodes.values()];
}

function gatherMessages(projectId?: string): MessageEvent[] {
  const messages: MessageEvent[] = [];
  const seen = new Set<string>();
  // The durable log is already retention-bounded. Read actual delivery receipts,
  // never reinterpret audit actions or reservation changes as conversations.
  const rows = sqlite
    .query(
      `SELECT id, payload FROM ws_event_log
     WHERE message_type = 'mail.received'
       AND (expires_at IS NULL OR expires_at > ?)
       AND json_valid(payload)
       AND (? IS NULL OR json_extract(payload, '$.projectId') = ?)
     ORDER BY created_at DESC, rowid DESC`,
    )
    .all(
      Math.floor(Date.now() / 1000),
      projectId ?? null,
      projectId ?? null,
    ) as Array<{ id: string; payload: string }>;
  for (const row of rows) {
    const parsed = MailEventSchema.safeParse(JSON.parse(row.payload));
    if (!parsed.success) continue;
    const delivery = parsed.data;
    const timestamp = new Date(delivery.receivedAt);
    if (!Number.isFinite(timestamp.getTime())) continue;
    const key = JSON.stringify([
      delivery.projectId,
      delivery.messageId,
      delivery.from.agentId,
      delivery.to.agentId,
    ]);
    if (seen.has(key)) continue;
    seen.add(key);
    messages.push({
      id: row.id,
      projectId: delivery.projectId,
      fromAgentId: delivery.from.agentId,
      toAgentId: delivery.to.agentId,
      subject: delivery.subject,
      timestamp: timestamp.toISOString(),
      ...(delivery.threadId && { threadId: delivery.threadId }),
    });
  }
  return messages.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
}

const handoffStates = ["needs_review", "transferring", "pending"] as const;
const visibleHandoffLimit = 100;
type HandoffPriority = 0 | 1 | 2;
type HandoffRow = Omit<GraphHandoff, "state" | "updatedAt" | "deliveryStatus"> & {
  priority: HandoffPriority;
  updatedAt: number;
  deliveryStatus: HandoffDeliveryReceipt["status"] | null;
};
type HandoffPosition = Pick<HandoffRow, "id" | "priority" | "updatedAt">;

const HandoffPageQuerySchema = ProjectQuerySchema.extend({
  cursor: z.string().min(1).max(1024).regex(/^[a-zA-Z0-9_-]+$/).optional(),
  limit: z.coerce.number().int().min(1).max(visibleHandoffLimit).default(visibleHandoffLimit),
});

function handoffCursorScope(projectId?: string): string {
  // A workspace path may be thousands of characters long.
  return createHash("sha256").update(projectId ?? "").digest("base64url");
}

function handoffPosition(cursor: string, projectId?: string): HandoffPosition | undefined {
  const decoded = decodeCursor(cursor);
  if (!decoded || typeof decoded.sortValue !== "string") return;
  const match = /^handoffs:([\w-]{43}):([012]):(-?\d{1,16})$/.exec(decoded.sortValue);
  if (!match || match[1] !== handoffCursorScope(projectId)) return;
  const updatedAt = Number(match[3]);
  if (!Number.isSafeInteger(updatedAt)) return;
  return { id: decoded.id, priority: Number(match[2]) as HandoffPriority, updatedAt };
}

const visibleHandoffs = "(priority != 2 OR expires_at > $now)";

function readHandoffPage(
  projectId: string | undefined,
  now: string,
  limit: number,
  after?: HandoffPosition,
) {
  const scope = projectId ? " AND project_id = $project" : "";
  const select = `SELECT handoff_id AS id, project_id AS projectId, source_agent_id AS sourceAgentId,
      target_agent_id AS targetAgentId, phase, priority, expires_at AS expiresAt,
      updated_at AS updatedAt, delivery_status AS deliveryStatus
    FROM handoff_graph_entries WHERE ${visibleHandoffs}${scope}`;
  // Each range seeks into the index, even inside a group of equal timestamps.
  // Paging still works if the last seen row disappears between requests.
  const ranges = after
    ? `${select} AND priority = $priority AND updated_at = $time AND handoff_id > $id
       UNION ALL ${select} AND priority = $priority AND updated_at < $time
       UNION ALL ${select} AND priority > $priority`
    : select;
  const rows = sqlite.query<HandoffRow, Record<string, string | number>>(
    `${ranges} ORDER BY priority, updatedAt DESC, id LIMIT $limit`,
  ).all({
    $now: now,
    $limit: limit + 1,
    ...(projectId && { $project: projectId }),
    ...(after && { $priority: after.priority, $time: after.updatedAt, $id: after.id }),
  });
  const last = rows.length > limit ? rows[limit - 1] : undefined;
  const handoffs: GraphHandoff[] = rows.slice(0, limit).map(
    ({ priority, updatedAt, deliveryStatus, ...row }) => ({
      ...row,
      state: handoffStates[priority],
      updatedAt: new Date(updatedAt).toISOString(),
      ...(deliveryStatus && { deliveryStatus }),
    }),
  );
  return {
    handoffs,
    ...(last && {
      nextCursor: createCursor(
        last.id,
        `handoffs:${handoffCursorScope(projectId)}:${last.priority}:${last.updatedAt}`,
      ),
    }),
  };
}

function gatherHandoffs(projectId?: string) {
  const now = new Date().toISOString();
  // Expired offers disappear even if the cleanup job has not yet run. The
  // counts and visible rows use the same timestamp and SQLite read snapshot.
  return sqlite.transaction(() => {
    const totals = sqlite.query<
      { project_id: string; priority: HandoffPriority; count: number },
      { $now: string }
    >(`SELECT project_id, priority, count(*) AS count FROM handoff_graph_entries
       WHERE ${visibleHandoffs} GROUP BY project_id, priority`).all({ $now: now });
    const counts = { pendingHandoffs: 0, transferringHandoffs: 0, handoffsNeedingReview: 0 };
    for (const row of totals) {
      if (projectId && row.project_id !== projectId) continue;
      if (row.priority === 0) counts.handoffsNeedingReview += row.count;
      else if (row.priority === 1) counts.transferringHandoffs += row.count;
      else counts.pendingHandoffs += row.count;
    }
    const page = readHandoffPage(projectId, now, visibleHandoffLimit);
    return { ...page, counts, projectIds: totals.map((row) => row.project_id) };
  })();
}

function buildEdges(
  agents: AgentNode[],
  reservations: ReservationNode[],
  conflicts: ConflictNode[],
  messages: MessageEvent[],
  handoffs: GraphHandoff[],
): GraphEdge[] {
  const edges: GraphEdge[] = [];
  const nodeByAgentId = new Map(
    agents.map((a) => [agentKey(a.projectId, a.agentId), a.id]),
  );

  for (const handoff of handoffs) {
    if (!handoff.targetAgentId) continue;
    edges.push({
      id: `handoff:${handoff.id}`,
      type: "handoff",
      source: agentNodeId(handoff.projectId, handoff.sourceAgentId),
      target: agentNodeId(handoff.projectId, handoff.targetAgentId),
      animated: handoff.state === "transferring",
      label: handoff.state,
      data: { handoffId: handoff.id, phase: handoff.phase, state: handoff.state },
    });
  }

  for (const msg of messages) {
    if (msg.toAgentId !== "all") {
      const source = nodeByAgentId.get(
        agentKey(msg.projectId, msg.fromAgentId),
      );
      const target = nodeByAgentId.get(agentKey(msg.projectId, msg.toAgentId));
      if (source && target) {
        edges.push({
          id: `edge-msg-${msg.id}`,
          source,
          target,
          type: "message",
          animated: true,
          label: msg.subject,
        });
      }
    }
  }

  for (const res of reservations) {
    const holderNodeId = nodeByAgentId.get(
      agentKey(res.projectId, res.holderId),
    );
    if (holderNodeId) {
      edges.push({
        id: `edge-res-${res.id}`,
        source: holderNodeId,
        target: res.id,
        type: "reservation",
        animated: false,
      });
    }
    for (const waiter of res.waiters) {
      const waiterNodeId = nodeByAgentId.get(agentKey(res.projectId, waiter));
      if (waiterNodeId) {
        edges.push({
          id: `edge-wait-${res.id}-${waiter}`,
          source: waiterNodeId,
          target: res.id,
          type: "waiting",
          animated: true,
        });
      }
    }
  }

  for (const conflict of conflicts) {
    const firstAgent = conflict.involvedAgents[0];
    if (!firstAgent) continue;
    const srcNodeId = nodeByAgentId.get(
      agentKey(conflict.projectId, firstAgent),
    );
    if (!srcNodeId) continue;

    for (let i = 1; i < conflict.involvedAgents.length; i++) {
      const otherAgent = conflict.involvedAgents[i];
      if (!otherAgent) continue;
      const tgtNodeId = nodeByAgentId.get(
        agentKey(conflict.projectId, otherAgent),
      );
      if (tgtNodeId) {
        edges.push({
          id: `edge-dep-${conflict.id}-${i}`,
          source: srcNodeId,
          target: tgtNodeId,
          type: "dependency",
          animated: true,
          data: { conflictId: conflict.id, severity: conflict.severity },
        });
      }
    }
  }

  return edges;
}

async function buildCollabGraphData(
  projectId?: string,
): Promise<CollabGraphData> {
  const liveAgents: LiveAgent[] = [];
  let agentCursor: string | undefined;
  do {
    const page = await listAgents({
      limit: 1000,
      runtimeAvailable: true,
      ...(agentCursor && { cursor: agentCursor }),
    });
    const details = await Promise.allSettled(
      page.agents.map((agent) => getAgent(agent.agentId)),
    );
    for (const detail of details) {
      // Agents can terminate between discovery and detail reads.
      if (detail.status === "fulfilled" && detail.value.runtimeAvailable)
        liveAgents.push(detail.value);
    }
    agentCursor = page.pagination.hasMore
      ? page.pagination.nextCursor
      : undefined;
  } while (agentCursor);

  // Reconcile durable lease conflicts before taking the graph snapshot. The
  // reservation list already omits expired leases; their conflict records must
  // not reintroduce blocked agents through the general conflict projection.
  reconcileReservationConflicts(projectId);
  const activeConflicts: Conflict[] = [];
  let conflictCursor: string | undefined;
  do {
    const page = getActiveConflicts({
      limit: 100,
      ...(conflictCursor && { startingAfter: conflictCursor }),
    });
    activeConflicts.push(...page.conflicts);
    conflictCursor = page.hasMore ? page.nextCursor : undefined;
  } while (conflictCursor);

  const allMessages = gatherMessages();
  const handoffSnapshot = gatherHandoffs(projectId);
  const predictionProjects = sqlite
    .query(
      "SELECT DISTINCT repository_id FROM conflict_predictions WHERE has_conflicts = 1 AND expires_at > ?",
    )
    .all(Date.now()) as Array<{ repository_id: string }>;
  const projectIds = [
    ...new Set([
      ...Object.keys(getReservationStats().byProject),
      ...liveAgents.map((agent) => agent.config.workspaceId),
      ...allMessages.map((message) => message.projectId),
      ...activeConflicts.map((conflict) => conflict.projectId),
      ...handoffSnapshot.projectIds,
      ...predictionProjects.map((prediction) => prediction.repository_id),
      ...(projectId ? [projectId] : []),
    ]),
  ].sort();
  const selectedProjects = projectId ? [projectId] : projectIds;
  const reservations = await gatherReservations(selectedProjects);
  const conflicts = await gatherConflicts(reservations, selectedProjects, activeConflicts);
  const conflictIds = new Set(conflicts.map((conflict) => conflict.id));
  for (const conflict of activeConflicts) {
    if (
      (projectId && conflict.projectId !== projectId) ||
      (conflict.type === "reservation_overlap" && conflict.metadata["reservationConflict"] !== undefined) ||
      conflictIds.has(conflict.id)
    )
      continue;
    conflictIds.add(conflict.id);
    conflicts.push({
      id: conflict.id,
      projectId: conflict.projectId,
      conflictType:
        conflict.type === "deadlock_detected" ? "deadlock" : "contention",
      involvedAgents: conflict.involvedAgents,
      involvedResources: conflict.affectedResources,
      severity:
        conflict.severity === "critical" || conflict.severity === "error"
          ? "critical"
          : "warning",
      detectedAt: conflict.detectedAt.toISOString(),
    });
  }
  const messages = allMessages.filter(
    (message) => !projectId || message.projectId === projectId,
  );
  const agents = await gatherAgents(
    liveAgents.filter(
      (agent) => !projectId || agent.config.workspaceId === projectId,
    ),
    reservations,
    conflicts,
    messages,
    handoffSnapshot.handoffs,
  );
  const recentMessages = messages.slice(0, 20);
  const edges = buildEdges(agents, reservations, conflicts, recentMessages, handoffSnapshot.handoffs);

  const fiveMinAgo = Date.now() - 5 * 60 * 1000;
  const messagesLast5m = messages.filter(
    (m) => new Date(m.timestamp).getTime() >= fiveMinAgo,
  ).length;

  const stats: GraphStats = {
    totalAgents: agents.length,
    activeAgents: agents.filter((a) => a.status === "active").length,
    blockedAgents: agents.filter((a) => a.status === "blocked").length,
    totalReservations: reservations.length,
    activeConflicts: conflicts.length,
    messagesLast5m,
    ...handoffSnapshot.counts,
  };

  return {
    projectIds,
    agents,
    reservations,
    conflicts,
    recentMessages,
    handoffs: handoffSnapshot.handoffs,
    ...(handoffSnapshot.nextCursor && { handoffNextCursor: handoffSnapshot.nextCursor }),
    edges,
    stats,
    lastUpdated: new Date().toISOString(),
  };
}

function handleError(error: unknown, c: Context) {
  const log = getLogger();
  if (error instanceof z.ZodError) {
    return sendValidationError(c, transformZodError(error));
  }
  log.error({ error }, "Unexpected error in collaboration route");
  return sendInternalError(c);
}

/**
 * GET /collaboration/graph - Full collaboration graph state
 */
collaboration.get("/graph", async (c) => {
  try {
    const { projectId } = ProjectQuerySchema.parse(c.req.query());
    const graphData = await buildCollabGraphData(projectId);
    return sendResource(c, "collaboration_graph", graphData);
  } catch (error) {
    return handleError(error, c);
  }
});

collaboration.post("/graph/deadlocks/:id/release", async (c) => {
  try {
    const id = z
      .string()
      .regex(/^reservation-cycle-[a-f0-9]{64}$/)
      .parse(c.req.param("id"));
    const input = z
      .object({
        projectId: z.string().min(1).max(4096),
        reservationId: z.string().min(1),
        holderId: z.string().min(1),
      })
      .strict()
      .parse(await c.req.json().catch(() => null));
    const auth = c.get("auth");
    const receipt = releaseDeadlockedReservation(
      id,
      input.projectId,
      input.reservationId,
      input.holderId,
      auth?.userId ?? auth?.apiKeyId ?? "local-admin",
    );
    if (!receipt)
      return sendConflict(
        c,
        "DEADLOCK_CHANGED",
        "The reviewed circular wait or reservation changed. Refresh before releasing a lease.",
      );
    return sendResource(c, "reservation_release", receipt);
  } catch (error) {
    return handleError(error, c);
  }
});

collaboration.get("/graph/handoffs", (c) => {
  try {
    const { projectId, cursor, limit } = HandoffPageQuerySchema.parse(c.req.query());
    const after = cursor ? handoffPosition(cursor, projectId) : undefined;
    if (cursor && !after) {
      return sendValidationError(c, [{
        path: "cursor",
        message: "Invalid handoff cursor for this workspace selection",
      }]);
    }
    const page = readHandoffPage(projectId, new Date().toISOString(), limit, after);
    return sendResource(c, "collaboration_handoffs", page);
  } catch (error) {
    return handleError(error, c);
  }
});

/**
 * GET /collaboration/graph/stats - Graph summary statistics
 */
collaboration.get("/graph/stats", async (c) => {
  try {
    const { projectId } = ProjectQuerySchema.parse(c.req.query());
    const graphData = await buildCollabGraphData(projectId);
    return sendResource(c, "collaboration_graph_stats", graphData.stats);
  } catch (error) {
    return handleError(error, c);
  }
});

/**
 * GET /collaboration/agents - Agent nodes in collaboration graph
 */
collaboration.get("/agents", async (c) => {
  try {
    const { projectId } = ProjectQuerySchema.parse(c.req.query());
    const graphData = await buildCollabGraphData(projectId);
    return sendResource(c, "collaboration_agents", graphData.agents);
  } catch (error) {
    return handleError(error, c);
  }
});

/**
 * GET /collaboration/reservations - Active file/directory reservation nodes
 */
collaboration.get("/reservations", async (c) => {
  try {
    const { projectId } = ProjectQuerySchema.parse(c.req.query());
    const graph = await buildCollabGraphData(projectId);
    return sendResource(c, "collaboration_reservations", graph.reservations);
  } catch (error) {
    return handleError(error, c);
  }
});

/**
 * GET /collaboration/conflicts - Active conflict nodes
 */
collaboration.get("/conflicts", async (c) => {
  try {
    const { projectId } = ProjectQuerySchema.parse(c.req.query());
    const graph = await buildCollabGraphData(projectId);
    return sendResource(c, "collaboration_conflicts", graph.conflicts);
  } catch (error) {
    return handleError(error, c);
  }
});

/**
 * GET /collaboration/messages - Recent coordination messages
 */
collaboration.get("/messages", async (c) => {
  try {
    const parsed = MessagesQuerySchema.safeParse({
      limit: c.req.query("limit"),
    });
    if (!parsed.success) {
      return sendValidationError(c, transformZodError(parsed.error));
    }
    const { projectId } = ProjectQuerySchema.parse(c.req.query());
    const messages = gatherMessages(projectId).slice(0, parsed.data.limit);
    return sendResource(c, "collaboration_messages", messages);
  } catch (error) {
    return handleError(error, c);
  }
});

let bridgeRunning = false;

/**
 * GET /collaboration/bridge/status - Get Collaboration Graph Bridge status
 */
collaboration.get("/bridge/status", (c) => {
  const bridge = getGraphBridgeService({
    controlPlaneUrl:
      process.env["CONTROL_PLANE_URL"] ?? "http://localhost:8787",
    apiKey: process.env["CONTROL_PLANE_API_KEY"] ?? "local-dev-key",
    defaultWorkspaceId: "default",
    useSSE: false,
  });
  return sendResource(c, "collaboration_bridge_status", {
    initialized: Boolean(bridge),
    running: bridgeRunning,
    defaultWorkspaceId: "default",
    checkedAt: new Date().toISOString(),
  });
});

/**
 * POST /collaboration/bridge/control - Start or stop the Collaboration Graph Bridge
 */
collaboration.post("/bridge/control", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const action = body.action === "start" ? "start" : "stop";
    const bridge = getGraphBridgeService({
      controlPlaneUrl:
        process.env["CONTROL_PLANE_URL"] ?? "http://localhost:8787",
      apiKey: process.env["CONTROL_PLANE_API_KEY"] ?? "local-dev-key",
      defaultWorkspaceId: "default",
      useSSE: false,
    });

    if (action === "start" && !bridgeRunning) {
      const graphEvents = getGraphEventsService(getHub());
      await bridge.start(graphEvents);
      // Immediately stop background polling if no external control_plane URL is configured
      if (!process.env["CONTROL_PLANE_URL"]) {
        bridge.stop();
        bridgeRunning = false;
      } else {
        bridgeRunning = true;
      }
    } else if (action === "stop") {
      bridge.stop();
      bridgeRunning = false;
    }

    return sendResource(c, "collaboration_bridge_status", {
      action,
      running: bridgeRunning,
      updatedAt: new Date().toISOString(),
    });
  } catch (error) {
    return handleError(error, c);
  }
});

export { collaboration };
