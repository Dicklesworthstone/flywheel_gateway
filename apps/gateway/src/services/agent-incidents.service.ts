/** Durable attention episodes for an exact managed agent runtime. */
import { sqlite } from "../db/connection";
import { getCorrelationId } from "../middleware/correlation";
import type { CreateNotificationRequest } from "../models/notification";

export type AgentIncidentKind = "failed" | "stalled";

interface IncidentRow {
  agent_id: string;
  runtime_id: string;
  episode_id: string | null;
  kind: AgentIncidentKind | null;
  active: number;
  recovery_checkpoint_id: string | null;
  created_at: number;
  resolved_at: number | null;
  resolution: "operator_acknowledged" | "operator_stop" | "recovered" | null;
}

export interface AgentIncident {
  id: string;
  agentId: string;
  kind: AgentIncidentKind;
  active: boolean;
  createdAt: string;
  resolvedAt?: string;
  resolution?: "operator_acknowledged" | "operator_stop" | "recovered";
  recoveryCheckpointId?: string;
}

function describeIncident(row: IncidentRow): AgentIncident | undefined {
  if (!row.episode_id || !row.kind) return undefined;
  return {
    id: row.episode_id,
    agentId: row.agent_id,
    kind: row.kind,
    active: row.active === 1,
    createdAt: new Date(row.created_at).toISOString(),
    ...(row.resolved_at !== null && {
      resolvedAt: new Date(row.resolved_at).toISOString(),
    }),
    ...(row.resolution && { resolution: row.resolution }),
    ...(row.recovery_checkpoint_id && {
      recoveryCheckpointId: row.recovery_checkpoint_id,
    }),
  };
}

export function getCurrentAgentIncident(
  agentId: string,
): AgentIncident | undefined {
  const row = sqlite
    .query<IncidentRow, [string]>(
      "SELECT * FROM gateway_agent_incidents WHERE agent_id = ?",
    )
    .get(agentId);
  return row ? describeIncident(row) : undefined;
}

/** A global operator decision, never a side effect of reading one inbox.
 * Episode identity fences both newer incidents and replacement runtimes. */
export function acknowledgeAgentIncident(
  agentId: string,
  episodeId: string,
  actorId: string,
): AgentIncident | undefined {
  return sqlite
    .transaction(() => {
      const row = sqlite
        .query<IncidentRow, [string, string]>(
          "SELECT * FROM gateway_agent_incidents WHERE agent_id = ? AND episode_id = ?",
        )
        .get(agentId, episodeId);
      if (!row) return undefined;
      if (!row.active) {
        return row.resolution === "operator_acknowledged"
          ? describeIncident(row)
          : undefined;
      }
      const now = Date.now();
      sqlite
        .query(`UPDATE gateway_agent_incidents SET active = 0,
      resolved_at = ?, updated_at = ?, resolution = 'operator_acknowledged'
      WHERE agent_id = ? AND runtime_id = ? AND episode_id = ? AND active = 1`)
        .run(now, now, agentId, row.runtime_id, episodeId);
      // Commit actor evidence with the resolution. Authentication identities need
      // not correspond to an API-account row, so retain the actor in metadata.
      sqlite
        .query(`INSERT INTO audit_logs
      (id, action, resource, resource_type, outcome, metadata, created_at, correlation_id)
      VALUES (?, 'agent.incident.acknowledge', ?, 'agent', 'success', CAST(? AS BLOB), ?, ?)`)
        .run(
          crypto.randomUUID(),
          agentId,
          JSON.stringify({
            incidentId: episodeId,
            kind: row.kind,
            actorId,
          }),
          Math.floor(now / 1000),
          getCorrelationId(),
        );
      return describeIncident({
        ...row,
        active: 0,
        resolved_at: now,
        resolution: "operator_acknowledged",
      });
    })
    .immediate();
}

/** Only a successfully admitted new runtime may supersede its predecessor.
 * Reattaching the same runtime after service recovery retains its episode. */
export function beginAgentIncidentRuntime(
  agentId: string,
  runtimeId: string,
  now = new Date(),
): void {
  sqlite
    .query(`INSERT INTO gateway_agent_incidents
      (agent_id, runtime_id, active, created_at, updated_at)
      VALUES (?, ?, 0, ?, ?)
      ON CONFLICT(agent_id) DO UPDATE SET
        runtime_id = excluded.runtime_id, episode_id = NULL, kind = NULL,
        active = 0, recovery_checkpoint_id = NULL,
        created_at = excluded.created_at, updated_at = excluded.updated_at,
        resolved_at = NULL, resolution = NULL
      WHERE gateway_agent_incidents.runtime_id <> excluded.runtime_id`)
    .run(agentId, runtimeId, now.getTime(), now.getTime());
}

/** Duplicate error/state/exit events share an episode. A failure supersedes a
 * stall, and late stalled events can never downgrade an unresolved failure. */
export function recordAgentIncident(
  agentId: string,
  runtimeId: string,
  kind: AgentIncidentKind,
  options: { recoveryCheckpointId?: string; now?: Date } = {},
): string | undefined {
  return sqlite
    .transaction(() => {
      const current = sqlite
        .query<IncidentRow, [string, string]>(
          `SELECT * FROM gateway_agent_incidents
           WHERE agent_id = ? AND runtime_id = ?`,
        )
        .get(agentId, runtimeId);
      if (!current) return undefined;
      if (
        current.resolution === "operator_stop" ||
        (current.kind === "failed" && current.resolution === "recovered")
      )
        return undefined;
      if (current.kind === "failed" && kind === "stalled")
        return current.episode_id ?? undefined;
      if (
        current.kind === kind &&
        current.resolution === "operator_acknowledged"
      )
        return current.episode_id ?? undefined;
      const sameEpisode = current.active && current.kind === kind;
      const episodeId = sameEpisode ? current.episode_id! : crypto.randomUUID();
      const now = (options.now ?? new Date()).getTime();
      sqlite
        .query(`UPDATE gateway_agent_incidents SET
          episode_id = ?, kind = ?, active = 1,
          recovery_checkpoint_id = ?, created_at = ?, updated_at = ?,
          resolved_at = NULL, resolution = NULL
          WHERE agent_id = ? AND runtime_id = ?`)
        .run(
          episodeId,
          kind,
          options.recoveryCheckpointId ?? current.recovery_checkpoint_id,
          sameEpisode ? current.created_at : now,
          now,
          agentId,
          runtimeId,
        );
      return episodeId;
    })
    .immediate();
}

/** Backend cleanup is not resolution. Call only after confirmed recovery or
 * an explicit operator stop, with the original runtime's private identity. */
export function resolveAgentIncident(
  agentId: string,
  runtimeId: string,
  reason: "operator_stop" | "recovered",
  onlyKind?: AgentIncidentKind,
): void {
  const now = Date.now();
  sqlite
    .query(`UPDATE gateway_agent_incidents SET
      active = 0, resolved_at = ?, updated_at = ?, resolution = ?
      WHERE agent_id = ? AND runtime_id = ? AND episode_id IS NOT NULL
        AND (? IS NULL OR kind = ?)`)
    .run(
      now,
      now,
      reason,
      agentId,
      runtimeId,
      onlyKind ?? null,
      onlyKind ?? null,
    );
}

export interface PendingAgentNotification {
  sourceId: string;
  sourceState: AgentIncidentKind;
  request: CreateNotificationRequest;
}

/** Called inside the notification worker's transaction with its source receipt
 * write, so concurrent workers cannot enqueue the same operator episode twice. */
export function listPendingAgentNotifications(
  recipientId: string,
  now: Date,
  limit: number,
): PendingAgentNotification[] {
  const rows = sqlite
    .query<IncidentRow, [number, string, number]>(
      `SELECT i.* FROM gateway_agent_incidents i
       WHERE i.active = 1 AND i.episode_id IS NOT NULL AND i.created_at <= ?
         AND NOT EXISTS (
           SELECT 1 FROM gateway_operational_notification_receipts r
           WHERE r.source_kind = 'agent' AND r.source_id = i.episode_id
             AND r.source_state = i.kind AND r.recipient_id = ?
         )
       ORDER BY i.created_at, i.agent_id LIMIT ?`,
    )
    .all(now.getTime(), recipientId, limit);
  return rows.map((row) => {
    const failed = row.kind === "failed";
    return {
      sourceId: row.episode_id!,
      sourceState: row.kind!,
      request: {
        type: failed ? "agent.failed" : "agent.stalled",
        category: "agents",
        priority: "high",
        title: failed
          ? "An agent needs recovery"
          : "An agent stopped making progress",
        // Provider errors, prompts, paths and credentials stay in the review UI.
        body: failed
          ? "A managed agent failed. Review its retained output and recovery options before starting more work."
          : "A managed agent stalled. Inspect its progress before interrupting, resuming, or recovering it.",
        recipientId,
        source: { type: "agent", id: row.agent_id },
        link: `/agents?agentId=${encodeURIComponent(row.agent_id)}`,
        metadata: {
          agentId: row.agent_id,
          incidentId: row.episode_id,
          incidentKind: row.kind,
          ...(row.recovery_checkpoint_id && {
            recoveryCheckpointId: row.recovery_checkpoint_id,
          }),
        },
      },
    };
  });
}

export function agentNotificationIsActionable(
  sourceId: string,
  sourceState: string,
  now: Date,
): boolean {
  return Boolean(
    sqlite
      .query(`SELECT 1 FROM gateway_agent_incidents
        WHERE episode_id = ? AND kind = ? AND active = 1 AND created_at <= ?`)
      .get(sourceId, sourceState, now.getTime()),
  );
}
