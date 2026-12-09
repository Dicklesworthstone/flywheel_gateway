import { sqlite } from "../db";
import type { ApprovalRecord } from "../models/pipeline";

interface GateRow {
  step_id: string;
  gate_id: string;
  invocation_key: string;
  requires_id: number;
  approvers: string;
  quorum: number;
  deadline: number | null;
  active: number;
  votes: string;
}

export type ApprovalSubmission =
  | "accepted"
  | "duplicate"
  | "forbidden"
  | "not_pending"
  | "stale_gate"
  | "gate_required";

export function ensurePipelineApprovalGates(): void {
  sqlite.exec(`CREATE TABLE IF NOT EXISTS pipeline_approval_gates (
    run_id TEXT NOT NULL REFERENCES pipeline_runs(id) ON DELETE CASCADE,
    step_id TEXT NOT NULL, gate_id TEXT NOT NULL, invocation_key TEXT NOT NULL,
    requires_id INTEGER NOT NULL, approvers TEXT NOT NULL, quorum INTEGER NOT NULL,
    deadline INTEGER, active INTEGER NOT NULL, votes TEXT NOT NULL,
    PRIMARY KEY (run_id, step_id)
  )`);
}

export function gateVotes(row: Pick<GateRow, "votes">): ApprovalRecord[] {
  const votes: Array<
    Omit<ApprovalRecord, "timestamp"> & { timestamp: string }
  > = JSON.parse(row.votes);
  return votes.map((vote) => ({
    ...vote,
    timestamp: new Date(vote.timestamp),
  }));
}

/** The executor alone admits a gate. Reopening the same invocation preserves votes
 * committed by any gateway, including votes not yet folded into its run snapshot. */
export function openApprovalGate(
  runId: string,
  stepId: string,
  invocationKey: string,
  approvers: string[],
  quorum: number,
  deadline: number | undefined,
  repeated: boolean,
  votes: ApprovalRecord[],
) {
  return sqlite
    .query<GateRow, (string | number | null)[]>(`
    INSERT INTO pipeline_approval_gates
      (run_id, step_id, gate_id, invocation_key, requires_id, approvers, quorum, deadline, active, votes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
    ON CONFLICT(run_id, step_id) DO UPDATE SET gate_id = excluded.gate_id,
      votes = CASE WHEN invocation_key = excluded.invocation_key THEN votes ELSE excluded.votes END,
      deadline = CASE WHEN invocation_key != excluded.invocation_key OR deadline IS NULL THEN excluded.deadline
          WHEN excluded.deadline IS NULL THEN deadline ELSE min(deadline, excluded.deadline) END,
      invocation_key = excluded.invocation_key, requires_id = excluded.requires_id,
      approvers = excluded.approvers, quorum = excluded.quorum, active = 1
    RETURNING *`)
    .get(
      runId,
      stepId,
      crypto.randomUUID(),
      invocationKey,
      Number(repeated),
      JSON.stringify(approvers),
      quorum,
      deadline ?? null,
      JSON.stringify(votes),
    )!;
}

export function readRunApprovalGates(runId: string) {
  return sqlite
    .query<GateRow, [string]>(
      "SELECT * FROM pipeline_approval_gates WHERE run_id = ?",
    )
    .all(runId);
}

export function closeApprovalGate(
  runId: string,
  stepId: string,
  gateId: string,
): void {
  sqlite
    .query(
      "UPDATE pipeline_approval_gates SET active = 0 WHERE run_id = ? AND step_id = ? AND gate_id = ? AND active = 1",
    )
    .run(runId, stepId, gateId);
}

export function suspendApprovalGates(runId: string): void {
  sqlite
    .query(
      "UPDATE pipeline_approval_gates SET active = 0 WHERE run_id = ? AND active = 1",
    )
    .run(runId);
}

export function observeApprovalGate(
  runId: string,
  stepId: string,
  gateId: string,
  deadline: number | null,
  now: number,
): GateRow {
  // Acquire the SQLite writer lock at expiry before reading the final quorum:
  // a timely vote may have been admitted but not yet committed by another gateway.
  if (deadline !== null && now >= deadline)
    closeApprovalGate(runId, stepId, gateId);
  const row = sqlite
    .query<GateRow, [string, string, string]>(
      "SELECT * FROM pipeline_approval_gates WHERE run_id = ? AND step_id = ? AND gate_id = ?",
    )
    .get(runId, stepId, gateId);
  if (!row) throw new Error("Approval gate is no longer active");
  return row;
}

export function recordApprovalVote(
  runId: string,
  stepId: string,
  decision: ApprovalRecord,
  gateId?: string,
): ApprovalSubmission {
  return sqlite
    .transaction((): ApprovalSubmission => {
      const row = sqlite
        .query<GateRow & { status: string }, [string, string]>(`
      SELECT g.*, r.status FROM pipeline_approval_gates g JOIN pipeline_runs r ON r.id = g.run_id
      WHERE g.run_id = ? AND g.step_id = ?`)
        .get(runId, stepId);
      if (!row) return "not_pending";
      if (!(JSON.parse(row.approvers) as string[]).includes(decision.userId))
        return "forbidden";
      if (gateId !== undefined && gateId !== row.gate_id) return "stale_gate";
      if (gateId === undefined && row.requires_id) return "gate_required";
      const votes = gateVotes(row);
      if (votes.some((vote) => vote.userId === decision.userId))
        return "duplicate";
      if (
        row.status !== "running" ||
        !row.active ||
        (row.deadline !== null && Date.now() >= row.deadline)
      )
        return "not_pending";
      if (
        votes.some((vote) => vote.decision === "rejected") ||
        votes.length >= row.quorum
      )
        return "not_pending";
      votes.push(decision);
      const closed =
        votes.some((vote) => vote.decision === "rejected") ||
        votes.length >= row.quorum;
      sqlite
        .query(
          "UPDATE pipeline_approval_gates SET votes = ?, active = ? WHERE run_id = ? AND step_id = ?",
        )
        .run(JSON.stringify(votes), Number(!closed), runId, stepId);
      return "accepted";
    })
    .immediate();
}
