import { useEffect, useState } from "react";
import { type ApprovalDecision, useApprovals } from "../../hooks/useApprovals";
import { Modal } from "../ui/Modal";
import { StatusPill } from "../ui/StatusPill";

const codeStyle = {
  overflow: "auto",
  maxHeight: 300,
  whiteSpace: "pre-wrap",
  overflowWrap: "anywhere",
} as const;

export function ApprovalQueue() {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [outcome, setOutcome] = useState<string | null>(null);
  const [, tickDeadline] = useState(0);
  const { pending, detail, decide, mockMode } = useApprovals(selectedId);
  const approval = detail.data;
  const requests = pending.data ?? [];
  const expired = approval
    ? Date.parse(approval.expiresAt) <= Date.now()
    : false;
  const canDecide = Boolean(
    approval &&
      approval.status === "pending" &&
      !expired &&
      !detail.isFetching &&
      !detail.error &&
      !decide.isPending &&
      !mockMode,
  );

  useEffect(() => {
    if (!approval || approval.status !== "pending") return;
    const remaining = Date.parse(approval.expiresAt) - Date.now();
    if (remaining <= 0) return;
    const timer = setTimeout(
      () => tickDeadline((value) => value + 1),
      Math.min(remaining + 1, 2_147_483_647),
    );
    return () => clearTimeout(timer);
  }, [approval]);

  const open = (id: string) => {
    decide.reset();
    setReason("");
    setOutcome(null);
    setSelectedId(id);
  };
  const close = () => {
    if (!decide.isPending) setSelectedId(null);
  };
  const submit = async (decision: ApprovalDecision) => {
    if (!canDecide || !approval) return;
    try {
      const receipt = await decide.mutateAsync({ approval, decision, reason });
      setOutcome(
        `Operation for ${receipt.agentId} ${receipt.status}${receipt.decidedBy ? ` by ${receipt.decidedBy}` : ""}.`,
      );
      setSelectedId(null);
    } catch {
      // The mutation's error and authoritative refreshed request stay visible.
    }
  };

  return (
    <section className="card" aria-labelledby="native-approval-title">
      <div className="card__header">
        <h3 id="native-approval-title">Pending Safety Approvals</h3>
        <StatusPill
          tone={
            pending.error ? "danger" : requests.length > 0 ? "warning" : "muted"
          }
        >
          {mockMode
            ? "Demo mode"
            : pending.error
              ? "Unavailable"
              : pending.isLoading
                ? "Loading"
                : `${requests.length} pending`}
        </StatusPill>
      </div>
      <p className="muted">
        Review the exact operation and its parameters before allowing an agent
        to continue.
      </p>
      {outcome && <output style={{ display: "block" }}>{outcome}</output>}
      {mockMode ? (
        <p>Turn off demo mode to review live agent approval requests.</p>
      ) : (
        <>
          {pending.error && (
            <p role="alert">
              Could not load approval requests: {pending.error.message}
            </p>
          )}
          <button
            type="button"
            disabled={pending.isFetching || decide.isPending}
            onClick={() => void pending.refetch()}
          >
            {pending.isFetching ? "Refreshing approvals…" : "Refresh approvals"}
          </button>
          {pending.isLoading && <p>Loading approval requests…</p>}
          {!pending.isLoading && !pending.error && requests.length === 0 && (
            <p className="muted">No pending approval requests in queue.</p>
          )}
          {requests.map((request) => (
            <article
              key={request.id}
              style={{
                marginTop: 16,
                borderTop: "1px solid var(--border)",
                paddingTop: 12,
              }}
            >
              <h4>
                {request.operation.description ||
                  `${request.operation.type} operation`}
              </h4>
              <p>
                Agent <code>{request.agentId}</code> · Workspace{" "}
                <code>{request.workspaceId}</code> · {request.priority} priority
              </p>
              {(request.operation.command || request.operation.path) && (
                <pre style={codeStyle}>
                  {request.operation.command ?? request.operation.path}
                </pre>
              )}
              <p className="muted">
                Expires {new Date(request.expiresAt).toLocaleString()}
              </p>
              <button
                type="button"
                disabled={decide.isPending || Boolean(pending.error)}
                onClick={() => open(request.id)}
                aria-label={`Review operation ${request.id}`}
              >
                Review operation
              </button>
            </article>
          ))}
        </>
      )}
      <Modal
        open={Boolean(selectedId) && !mockMode}
        onClose={close}
        title="Review agent operation"
        id="native-approval-review"
        maxWidth="780px"
        showCloseButton={!decide.isPending}
        closeOnEscape={!decide.isPending}
        closeOnBackdropClick={!decide.isPending}
        footer={
          <>
            <button type="button" disabled={decide.isPending} onClick={close}>
              Close review
            </button>
            <button
              type="button"
              disabled={!canDecide}
              onClick={() => void submit("denied")}
            >
              Deny operation
            </button>
            <button
              type="button"
              className="primary-button"
              disabled={!canDecide}
              onClick={() => void submit("approved")}
            >
              {decide.isPending ? "Recording decision…" : "Approve operation"}
            </button>
          </>
        }
      >
        {detail.isLoading && <p>Loading current operation details…</p>}
        {detail.error && (
          <p role="alert">
            Could not load current approval details: {detail.error.message}
          </p>
        )}
        {decide.error && <p role="alert">{decide.error.message}</p>}
        <button
          type="button"
          disabled={detail.isFetching || decide.isPending}
          onClick={() => void detail.refetch()}
        >
          Refresh operation details
        </button>
        {approval && (
          <>
            <p>
              Agent <code>{approval.agentId}</code> · Session{" "}
              <code>{approval.sessionId}</code>
            </p>
            <p>
              Workspace: <code>{approval.workspaceId}</code>
            </p>
            <p>{approval.operation.description}</p>
            <p>Approval rule: {approval.rule.name}</p>
            {approval.rule.message && <p>{approval.rule.message}</p>}
            <p>
              Requested {new Date(approval.requestedAt).toLocaleString()} ·
              Expires {new Date(approval.expiresAt).toLocaleString()}
            </p>
            {(approval.status !== "pending" || expired) && (
              <output style={{ display: "block" }}>
                This request is{" "}
                {expired && approval.status === "pending"
                  ? "expired"
                  : approval.status}
                {approval.decidedBy ? ` (${approval.decidedBy})` : ""}.
                {approval.decisionReason ? ` ${approval.decisionReason}` : ""}
              </output>
            )}
            {approval.operation.command && (
              <>
                <h4>Command</h4>
                <pre style={codeStyle}>{approval.operation.command}</pre>
              </>
            )}
            {approval.operation.path && (
              <>
                <h4>Path</h4>
                <pre style={codeStyle}>{approval.operation.path}</pre>
              </>
            )}
            <h4>Operation parameters</h4>
            <pre style={codeStyle}>
              {JSON.stringify(approval.operation.details, null, 2)}
            </pre>
            {approval.context.taskDescription && (
              <>
                <h4>Current task</h4>
                <p>{approval.context.taskDescription}</p>
              </>
            )}
            {approval.context.recentActions.length > 0 && (
              <>
                <h4>Recent actions</h4>
                <pre style={codeStyle}>
                  {approval.context.recentActions.join("\n")}
                </pre>
              </>
            )}
            <label style={{ display: "grid", gap: 6 }}>
              Decision reason (optional)
              <textarea
                value={reason}
                onChange={(event) => setReason(event.target.value)}
                disabled={!canDecide}
                rows={3}
              />
            </label>
          </>
        )}
      </Modal>
    </section>
  );
}
