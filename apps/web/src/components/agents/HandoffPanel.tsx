import type {
  HandoffFallbackBehavior,
  HandoffReason,
  HandoffUrgency,
  ResourceTransferReceipt,
  TaskPhase,
} from "@flywheel/shared/types";
import { useEffect, useRef, useState } from "react";
import {
  type HandoffAgent,
  type HandoffAgentSummary,
  type HandoffDeliveryReceipt,
  HandoffRequestError,
  type HandoffResourceManifest,
  handoffReviewHref,
  useHandoffs,
} from "../../hooks/useHandoffs";
import { StatusPill, type Tone } from "../ui/StatusPill";

const reasons: Record<HandoffReason, string> = {
  user_requested: "Manual transfer",
  session_limit: "Context limit",
  specialization_needed: "Different expertise needed",
  agent_unavailable: "Source becoming unavailable",
  load_balancing: "Balance work",
  error_recovery: "Recover interrupted work",
};
const phases: TaskPhase[] = [
  "not_started",
  "planning",
  "implementing",
  "testing",
  "reviewing",
  "completing",
];
const tones: Record<string, Tone> = {
  pending: "warning",
  transfer: "info",
  complete: "positive",
  failed: "danger",
  rejected: "muted",
  cancelled: "muted",
};
const fieldStyle = { display: "grid", gap: 6 };

function time(value: string | undefined): string {
  if (!value) return "Not recorded";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function lines(value: string): string[] {
  return value
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function sameWorkspace(source: HandoffAgent, target: HandoffAgent): boolean {
  return (
    source.config.workspaceId === target.config.workspaceId &&
    source.config.workingDirectory === target.config.workingDirectory
  );
}

function transferOutcome(receipt: ResourceTransferReceipt): string {
  // Older gateway records contain only success and rolledBack.
  switch ("status" in receipt ? receipt.status : undefined) {
    case "transferring":
      return "Transfer started (ownership unconfirmed)";
    case "transferred":
      return "Transfer recorded";
    case "failed":
      return "Transfer failed";
    case "rolling_back":
      return "Rollback started (ownership unconfirmed)";
    case "rolled_back":
      return "Returned to source";
    case "uncertain":
      return "Ownership uncertain";
    case undefined:
      if (receipt.rolledBack) return "Returned to source";
      return receipt.success ? "Transfer recorded" : "Transfer failed";
    default:
      return "Unrecognized outcome";
  }
}

function RequestedResources({
  manifest,
}: {
  manifest: HandoffResourceManifest;
}) {
  const {
    fileReservations,
    checkpoints,
    pendingMessages,
    activeSubscriptions,
  } = manifest;
  const total =
    fileReservations.length +
    checkpoints.length +
    pendingMessages.length +
    activeSubscriptions.length;
  if (!total) return <p>No resources requested for this handoff.</p>;

  return (
    <details>
      <summary>Requested resources ({total})</summary>
      <ul>
        {fileReservations.map((item) => (
          <li key={`reservation:${item.reservationId}`}>
            File reservation <code>{item.reservationId}</code> · {item.mode} ·{" "}
            {item.patterns.join(", ")} · expires {time(item.expiresAt)}
          </li>
        ))}
        {checkpoints.map((item) => (
          <li key={`checkpoint:${item.checkpointId}`}>
            Checkpoint <code>{item.checkpointId}</code> · {item.description}
          </li>
        ))}
        {pendingMessages.map((item) => (
          <li key={`message:${item.messageId}`}>
            Message <code>{item.messageId}</code> · {item.subject}
          </li>
        ))}
        {activeSubscriptions.map((item) => (
          <li key={`subscription:${item.subscriptionId}`}>
            Subscription <code>{item.subscriptionId}</code> · {item.channel}
          </li>
        ))}
      </ul>
    </details>
  );
}

function DeliveryReceipt({
  receipt,
  completed,
}: {
  receipt: HandoffDeliveryReceipt;
  completed: boolean;
}) {
  return (
    <div
      style={{
        padding: 12,
        border: "1px solid var(--border)",
        borderRadius: 8,
      }}
    >
      <output style={{ fontWeight: 600 }}>
        {receipt.status === "verified"
          ? "Context delivery verified"
          : receipt.status === "uncertain"
            ? "Context delivery is uncertain"
            : "Context was not applied"}
      </output>
      {receipt.status === "uncertain" && (
        <p>
          Inspect the receiving agent and recovery checkpoint before continuing.
          Retrying may duplicate context that was already imported.
        </p>
      )}
      {receipt.status === "verified" && (
        <p>
          {completed
            ? "The receiving agent has the handoff context. Send its next prompt when ready to continue."
            : "The receiving agent has the context. Inspect the resource outcomes and both agents before resuming work."}
        </p>
      )}
      <p className="muted">
        When recorded: source {receipt.sourcePaused ? "paused" : "not paused"} ·
        Receiver {receipt.targetPaused ? "paused" : "not paused"}
        {receipt.deliveredAt ? ` · Verified ${time(receipt.deliveredAt)}` : ""}
      </p>
      {receipt.safetyCheckpointId && (
        <p>
          Receiver recovery checkpoint:{" "}
          <code>{receipt.safetyCheckpointId}</code>
        </p>
      )}
      <details>
        <summary>Delivery evidence</summary>
        <pre
          style={{
            overflow: "auto",
            whiteSpace: "pre-wrap",
            overflowWrap: "anywhere",
          }}
        >
          {JSON.stringify(receipt, null, 2)}
        </pre>
      </details>
    </div>
  );
}

interface HandoffPanelProps {
  agentId: string;
  initialHandoffId?: string | null;
  agents: HandoffAgentSummary[];
  onInspectAgent: (agentId: string) => void;
}

export function HandoffPanel(props: HandoffPanelProps) {
  return (
    <AgentHandoffs
      key={JSON.stringify([props.agentId, props.initialHandoffId])}
      {...props}
    />
  );
}

type ResourceMode = "all" | "selected" | "none";

function AgentHandoffs({
  agentId,
  agents,
  initialHandoffId,
  onInspectAgent,
}: HandoffPanelProps) {
  const [resourceMode, setResourceMode] = useState<ResourceMode>("all");
  const [reservationIds, setReservationIds] = useState<string[]>([]);
  const [checkpointIds, setCheckpointIds] = useState<string[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(
    initialHandoffId ?? null,
  );
  useEffect(() => {
    if (initialHandoffId && window.location.hash === "#handoffs") {
      document.getElementById("handoffs")?.scrollIntoView?.({ block: "start" });
    }
  }, [initialHandoffId]);
  const handoffs = useHandoffs(
    agentId,
    agents,
    selectedId,
    resourceMode === "selected",
  );
  const available = handoffs.resources.data;
  const availableReservationIds = new Set(
    available?.fileReservations.map((item) => item.reservationId),
  );
  const availableCheckpointIds = new Set(
    available?.checkpoints.map((item) => item.checkpointId),
  );
  const staleReservationIds = reservationIds.filter(
    (id) => !availableReservationIds.has(id),
  );
  const staleCheckpointIds = checkpointIds.filter(
    (id) => !availableCheckpointIds.has(id),
  );
  const selectionReady =
    resourceMode !== "selected" ||
    Boolean(
      available &&
        !handoffs.resources.isError &&
        !handoffs.resources.isFetching &&
        (reservationIds.length || checkpointIds.length) &&
        !staleReservationIds.length &&
        !staleCheckpointIds.length,
    );
  const [receiverId, setReceiverId] = useState("");
  const [task, setTask] = useState("");
  const [summary, setSummary] = useState("");
  const [todos, setTodos] = useState("");
  const [constraints, setConstraints] = useState("");
  const [beadId, setBeadId] = useState("");
  const [reason, setReason] = useState<HandoffReason>("user_requested");
  const [urgency, setUrgency] = useState<HandoffUrgency>("normal");
  const [phase, setPhase] = useState<TaskPhase>("implementing");
  const [progress, setProgress] = useState("0");
  const [expiresMinutes, setExpiresMinutes] = useState("5");
  const [allowPartialTransfer, setAllowPartialTransfer] = useState(false);
  const [fallbackBehavior, setFallbackBehavior] =
    useState<HandoffFallbackBehavior>("escalate");
  const [responseNote, setResponseNote] = useState("");
  const [actionError, setActionError] = useState<Error | null>(null);
  const [outcome, setOutcome] = useState<string | null>(null);
  const [actionReceipt, setActionReceipt] = useState<
    HandoffDeliveryReceipt | undefined
  >();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const history = handoffs.history.data ?? [];
  useEffect(() => {
    if (!selectedId && history[0]) setSelectedId(history[0].id);
  }, [history, selectedId]);
  const source = handoffs.source;
  const participants = handoffs.participants.data?.agents ?? [];
  const availableReceivers = source
    ? participants.filter(
        (agent) =>
          agent.agentId !== agentId &&
          agent.handoffCapabilities?.receive &&
          agent.handoffCapabilities.ready &&
          sameWorkspace(source, agent),
      )
    : [];
  const receiver = availableReceivers.find(
    (agent) => agent.agentId === receiverId,
  );
  const sourceReady = Boolean(
    source?.handoffCapabilities?.capture && source.handoffCapabilities.ready,
  );
  const busy = handoffs.action.isPending;
  const detail = handoffs.detail.data;
  const partial =
    detail?.acknowledgment?.status === "partial"
      ? detail.acknowledgment.partialDetails
      : undefined;
  const detailSource = participants.find(
    (agent) => agent.agentId === detail?.sourceAgentId,
  );
  const receiving = Boolean(
    detail &&
      detail.sourceAgentId !== agentId &&
      (detail.targetAgentId === agentId ||
        (detail.targetAgentId === null &&
          source?.config.workspaceId === detail.projectId)),
  );
  const expired = detail ? Date.parse(detail.expiresAt) <= Date.now() : false;
  const canAccept = Boolean(
    receiving &&
      handoffs.context.data?.context &&
      !handoffs.context.isError &&
      source?.handoffCapabilities?.receive &&
      source.handoffCapabilities.ready &&
      detailSource?.handoffCapabilities?.capture &&
      detailSource.handoffCapabilities.ready &&
      sameWorkspace(source, detailSource) &&
      detail?.projectId === source.config.workspaceId &&
      !expired,
  );
  const receipt =
    actionReceipt?.handoffId === selectedId
      ? actionReceipt
      : detail?.deliveryReceipt;
  const context = handoffs.context.data?.context;
  const sourceError = handoffs.participants.data?.errors.find(
    (error) => error.agentId === agentId,
  )?.message;

  function selectHandoff(id: string) {
    setSelectedId(id);
    setResponseNote("");
    setActionError(null);
    setOutcome(null);
    setActionReceipt(undefined);
  }

  async function perform(
    input: Parameters<typeof handoffs.action.mutateAsync>[0],
  ) {
    setActionError(null);
    setOutcome(null);
    setActionReceipt(undefined);
    try {
      const result = await handoffs.action.mutateAsync(input);
      if (!mounted.current) return;
      setActionReceipt(result.deliveryReceipt);
      if (input.action === "create") {
        setSelectedId(result.handoffId);
        setOutcome(
          "Handoff requested. The receiving agent must accept before context and resources transfer.",
        );
      } else if (input.action === "accept") {
        setOutcome(
          result.phase === "complete" &&
            result.deliveryReceipt?.status === "verified"
            ? result.partialDetails
              ? "Context delivery verified. Some requested resources were skipped."
              : "Handoff completed with verified context delivery."
            : "Acceptance returned without confirmed completion. Review the current handoff and delivery evidence.",
        );
      } else {
        setOutcome(
          result.fallback?.status === "offered"
            ? "A replacement offer was created. Its receiver must accept before context or resources transfer."
            : result.fallback?.status === "escalated"
              ? "Automatic fallback has stopped. This handoff needs operator review."
              : result.fallback?.status === "resolved"
                ? "Escalation marked reviewed. Check the agents before continuing their work."
                : input.action === "reject"
                  ? "Handoff rejected."
                  : "Handoff cancelled.",
        );
      }
    } catch (error) {
      if (!mounted.current) return;
      setActionError(
        error instanceof Error ? error : new Error("Handoff action failed."),
      );
      if (error instanceof HandoffRequestError)
        setActionReceipt(error.deliveryReceipt);
    }
  }

  function createHandoff() {
    if (!source || !sourceReady || !receiver) {
      setActionError(
        new Error(
          "Choose an available receiving agent in the same workspace. Both agents must be ready for handoff.",
        ),
      );
      return;
    }
    if (!selectionReady) {
      setActionError(
        new Error(
          "Review the selected resources before requesting the handoff.",
        ),
      );
      return;
    }
    if (!task.trim()) {
      setActionError(
        new Error(
          "Describe the task that the receiving agent should continue.",
        ),
      );
      return;
    }
    const progressPercentage = Number(progress);
    const minutes = Number(expiresMinutes);
    if (
      !progress.trim() ||
      !Number.isFinite(progressPercentage) ||
      progressPercentage < 0 ||
      progressPercentage > 100
    ) {
      setActionError(new Error("Progress must be a number from 0 to 100."));
      return;
    }
    if (
      !expiresMinutes.trim() ||
      !Number.isFinite(minutes) ||
      minutes < 1 ||
      minutes > 30
    ) {
      setActionError(
        new Error("Choose an expiration between 1 and 30 minutes."),
      );
      return;
    }
    void perform({
      action: "create",
      input: {
        sourceAgentId: agentId,
        targetAgentId: receiver.agentId,
        projectId: source.config.workspaceId,
        ...(beadId.trim() && { beadId: beadId.trim() }),
        ...(resourceMode !== "all" && {
          reservationsToTransfer: resourceMode === "none" ? [] : reservationIds,
          checkpointsToTransfer: resourceMode === "none" ? [] : checkpointIds,
        }),
        reason,
        urgency,
        context: {
          taskDescription: task.trim(),
          conversationSummary: summary.trim(),
          currentPhase: phase,
          progressPercentage,
          todoItems: lines(todos).map((item) => ({
            task: item,
            priority: 5,
            status: "pending",
          })),
          constraints: lines(constraints),
          environmentSnapshot: {
            workingDirectory: source.config.workingDirectory,
            gitBranch: "",
            gitCommit: "",
            uncommittedFiles: [],
            envVars: {},
          },
        },
        preferences: {
          requireAcknowledgment: true,
          allowPartialTransfer: resourceMode !== "none" && allowPartialTransfer,
          timeoutMs: Math.round(minutes * 60_000),
          fallbackBehavior,
        },
      },
    });
  }

  return (
    <section
      id="handoffs"
      className="card"
      style={{ marginTop: 16 }}
      aria-label="Agent handoffs"
    >
      <div className="card__header">
        <h3>Agent handoffs</h3>
        <button
          type="button"
          disabled={busy || handoffs.mockMode || !agentId}
          onClick={() => {
            void handoffs.refresh();
          }}
        >
          Refresh handoffs
        </button>
      </div>
      <p className="muted">
        Transfer a task, its context, and owned resources to another agent.
        Acceptance imports the context; send the next prompt when you are ready
        to continue.
      </p>
      {!agentId && <p>Select an agent to view handoffs.</p>}
      {handoffs.mockMode && (
        <p>Turn off demo mode to create or respond to live handoffs.</p>
      )}
      {source && (
        <p className="muted">
          Source <code>{agentId}</code> · Workspace{" "}
          <code>{source.config.workspaceId}</code> ·{" "}
          <code>{source.config.workingDirectory}</code>
        </p>
      )}
      {sourceError && <p role="alert">Agent details: {sourceError}</p>}
      {handoffs.history.error && (
        <p role="alert">
          Could not load handoffs: {handoffs.history.error.message}
        </p>
      )}
      {actionError && <p role="alert">{actionError.message}</p>}
      {outcome && (
        <output style={{ display: "block", marginBottom: 12 }}>
          {outcome}
        </output>
      )}

      <details open={history.length === 0}>
        <summary>Request a handoff</summary>
        {!sourceReady && !handoffs.mockMode && agentId && (
          <p className="muted">
            {source?.handoffCapabilities?.reason ??
              (handoffs.participants.isLoading
                ? "Checking agent handoff support…"
                : "This agent does not report ready, verified handoff support.")}
          </p>
        )}
        {sourceReady && availableReceivers.length === 0 && (
          <p>
            No compatible receiving agents are ready in this workspace. Start an
            agent in the same working directory, then refresh.
          </p>
        )}
        <form
          onSubmit={(event) => {
            event.preventDefault();
            createHandoff();
          }}
        >
          <fieldset
            disabled={busy || handoffs.mockMode || !sourceReady}
            style={{ border: 0, padding: 0, display: "grid", gap: 12 }}
          >
            <label style={fieldStyle}>
              Receiving agent
              <select
                value={receiverId}
                onChange={(event) => setReceiverId(event.target.value)}
                required
              >
                <option value="">Choose a receiving agent</option>
                {availableReceivers.map((agent) => (
                  <option key={agent.agentId} value={agent.agentId}>
                    {agent.agentId} ({agent.driver}, {agent.state})
                  </option>
                ))}
              </select>
            </label>
            {receiverId && !receiver && (
              <output>
                The selected receiver is no longer ready. Choose another agent
                or refresh.
              </output>
            )}
            <label style={fieldStyle}>
              Task to continue
              <textarea
                value={task}
                onChange={(event) => setTask(event.target.value)}
                rows={3}
                required
                placeholder="Describe the work and the intended outcome."
              />
            </label>
            <label style={fieldStyle}>
              Conversation summary
              <textarea
                value={summary}
                onChange={(event) => setSummary(event.target.value)}
                rows={3}
                placeholder="Preserve the decisions and context the receiver needs."
              />
            </label>
            <div className="grid grid--2">
              <label style={fieldStyle}>
                Next steps (one per line)
                <textarea
                  value={todos}
                  onChange={(event) => setTodos(event.target.value)}
                  rows={3}
                />
              </label>
              <label style={fieldStyle}>
                Constraints (one per line)
                <textarea
                  value={constraints}
                  onChange={(event) => setConstraints(event.target.value)}
                  rows={3}
                />
              </label>
              <label style={fieldStyle}>
                Reason
                <select
                  value={reason}
                  onChange={(event) =>
                    setReason(event.target.value as HandoffReason)
                  }
                >
                  {Object.entries(reasons).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <label style={fieldStyle}>
                Urgency
                <select
                  value={urgency}
                  onChange={(event) =>
                    setUrgency(event.target.value as HandoffUrgency)
                  }
                >
                  {["low", "normal", "high", "critical"].map((value) => (
                    <option key={value} value={value}>
                      {value}
                    </option>
                  ))}
                </select>
              </label>
              <label style={fieldStyle}>
                Current task phase
                <select
                  value={phase}
                  onChange={(event) =>
                    setPhase(event.target.value as TaskPhase)
                  }
                >
                  {phases.map((value) => (
                    <option key={value} value={value}>
                      {value.replaceAll("_", " ")}
                    </option>
                  ))}
                </select>
              </label>
              <label style={fieldStyle}>
                Progress (%)
                <input
                  type="number"
                  value={progress}
                  min={0}
                  max={100}
                  step="any"
                  onChange={(event) => setProgress(event.target.value)}
                  required
                />
              </label>
              <label style={fieldStyle}>
                Bead ID (optional)
                <input
                  value={beadId}
                  onChange={(event) => setBeadId(event.target.value)}
                />
              </label>
              <label style={fieldStyle}>
                Expires in minutes
                <input
                  type="number"
                  value={expiresMinutes}
                  min={1}
                  max={30}
                  step="any"
                  onChange={(event) => setExpiresMinutes(event.target.value)}
                  required
                />
              </label>
              <label style={fieldStyle}>
                If the handoff cannot continue
                <select
                  value={fallbackBehavior}
                  onChange={(event) =>
                    setFallbackBehavior(
                      event.target.value as HandoffFallbackBehavior,
                    )
                  }
                  aria-describedby="handoff-fallback-explanation"
                >
                  <option value="escalate">Ask for operator review</option>
                  <option value="retry">Offer to the same receiver once</option>
                  <option value="broadcast">
                    Offer to available workspace agents once
                  </option>
                </select>
              </label>
            </div>
            <p id="handoff-fallback-explanation" className="muted">
              {fallbackBehavior === "escalate"
                ? "A rejected, expired, or failed handoff will ask for operator review."
                : "Allow one replacement offer after rejection, expiry, or a fully reversed failed transfer. A receiver must accept the new offer. If it cannot complete, the gateway asks for operator review."}{" "}
              Uncertain delivery always requires review before continuing.
            </p>
            <label style={fieldStyle}>
              Resources to offer
              <select
                value={resourceMode}
                onChange={(event) =>
                  setResourceMode(event.target.value as ResourceMode)
                }
              >
                <option value="all">All source resources</option>
                <option value="selected">
                  Choose reservations and checkpoints
                </option>
                <option value="none">Context only</option>
              </select>
            </label>
            {resourceMode === "selected" && (
              <fieldset>
                <legend>Source resources</legend>
                {handoffs.resources.isFetching && (
                  <p role="status">Loading source resources…</p>
                )}
                {handoffs.resources.error && (
                  <p role="alert">{handoffs.resources.error.message}</p>
                )}
                <button
                  type="button"
                  disabled={handoffs.resources.isFetching}
                  onClick={() => void handoffs.resources.refetch()}
                >
                  Reload source resources
                </button>
                {available && !handoffs.resources.isError && (
                  <>
                    {available.fileReservations.map((item) => (
                      <label
                        key={item.reservationId}
                        style={{ display: "block" }}
                      >
                        <input
                          type="checkbox"
                          checked={reservationIds.includes(item.reservationId)}
                          onChange={(event) =>
                            setReservationIds(
                              event.target.checked
                                ? [...reservationIds, item.reservationId]
                                : reservationIds.filter(
                                    (id) => id !== item.reservationId,
                                  ),
                            )
                          }
                        />{" "}
                        Reservation <code>{item.reservationId}</code> ·{" "}
                        {item.patterns.join(", ")} · {item.mode}
                      </label>
                    ))}
                    {available.checkpoints.map((item) => (
                      <label
                        key={item.checkpointId}
                        style={{ display: "block" }}
                      >
                        <input
                          type="checkbox"
                          checked={checkpointIds.includes(item.checkpointId)}
                          onChange={(event) =>
                            setCheckpointIds(
                              event.target.checked
                                ? [...checkpointIds, item.checkpointId]
                                : checkpointIds.filter(
                                    (id) => id !== item.checkpointId,
                                  ),
                            )
                          }
                        />{" "}
                        Checkpoint <code>{item.checkpointId}</code> ·{" "}
                        {item.description}
                      </label>
                    ))}
                    {!available.fileReservations.length &&
                      !available.checkpoints.length && (
                        <p>
                          This agent has no reservations or checkpoints
                          available. Choose Context only to hand off the task.
                        </p>
                      )}
                    {(staleReservationIds.length > 0 ||
                      staleCheckpointIds.length > 0) && (
                      <div>
                        <p role="alert">
                          Selected resources are no longer available:{" "}
                          {[...staleReservationIds, ...staleCheckpointIds].join(
                            ", ",
                          )}
                          .
                        </p>
                        <button
                          type="button"
                          onClick={() => {
                            setReservationIds(
                              reservationIds.filter((id) =>
                                availableReservationIds.has(id),
                              ),
                            );
                            setCheckpointIds(
                              checkpointIds.filter((id) =>
                                availableCheckpointIds.has(id),
                              ),
                            );
                          }}
                        >
                          Remove unavailable selections
                        </button>
                      </div>
                    )}
                  </>
                )}
              </fieldset>
            )}
            {resourceMode === "none" ? (
              <p>Only the task context will be offered to the receiver.</p>
            ) : (
              <>
                <label>
                  <input
                    type="checkbox"
                    checked={allowPartialTransfer}
                    onChange={(event) =>
                      setAllowPartialTransfer(event.target.checked)
                    }
                    aria-describedby="handoff-resource-policy"
                  />{" "}
                  Allow partial resource transfer
                </label>
                <p id="handoff-resource-policy" className="muted">
                  {allowPartialTransfer
                    ? "All file reservations must transfer together. The gateway may skip a checkpoint that remains with the source or an unsupported message or subscription. At least one requested resource must transfer for a partial handoff."
                    : "Every requested reservation and checkpoint must transfer before this handoff can complete."}
                </p>
              </>
            )}
            <button
              type="submit"
              className="primary-button"
              disabled={!receiver || !task.trim() || !selectionReady}
            >
              {busy ? "Submitting…" : "Request handoff"}
            </button>
          </fieldset>
        </form>
      </details>

      <div className="grid grid--2" style={{ marginTop: 16 }}>
        <div>
          <h4>Recent handoffs</h4>
          {handoffs.history.isLoading && <p>Loading handoffs…</p>}
          {!handoffs.history.isLoading && history.length === 0 && (
            <p className="muted">No handoffs found for this agent.</p>
          )}
          <ul
            style={{ listStyle: "none", padding: 0, display: "grid", gap: 8 }}
          >
            {history.map((handoff) => (
              <li key={handoff.id}>
                <button
                  type="button"
                  disabled={busy}
                  aria-pressed={selectedId === handoff.id}
                  onClick={() => selectHandoff(handoff.id)}
                  style={{
                    width: "100%",
                    textAlign: "left",
                    display: "grid",
                    gap: 6,
                  }}
                >
                  <span>
                    {handoff.sourceAgentId === agentId
                      ? "Outgoing"
                      : handoff.targetAgentId === null
                        ? "Workspace request"
                        : "Incoming"}
                    : <code>{handoff.id}</code>
                  </span>
                  <span>
                    {handoff.sourceAgentId} →{" "}
                    {handoff.targetAgentId ?? "Any available agent"}
                  </span>
                  <span>
                    <StatusPill tone={tones[handoff.phase] ?? "muted"}>
                      {handoff.phase}
                    </StatusPill>{" "}
                    {reasons[handoff.reason]} · {time(handoff.createdAt)}
                  </span>
                  {handoff.fallback?.status === "escalated" && (
                    <span>Operator review needed</span>
                  )}
                  {handoff.fallbackOf && <span>Replacement offer</span>}
                </button>
              </li>
            ))}
          </ul>
        </div>
        {selectedId && (
          <section aria-label="Selected handoff">
            <h4>Handoff details</h4>
            {handoffs.detail.isLoading && <p>Loading handoff details…</p>}
            {handoffs.detail.error && (
              <p role="alert">{handoffs.detail.error.message}</p>
            )}
            {detail && (
              <>
                <p>
                  <code>{detail.id}</code> ·{" "}
                  <StatusPill tone={tones[detail.phase] ?? "muted"}>
                    {detail.phase}
                  </StatusPill>{" "}
                  · {detail.urgency} urgency
                </p>
                <p>
                  {detail.sourceAgentId} →{" "}
                  {detail.acknowledgment?.receivingAgentId ??
                    detail.targetAgentId ??
                    "Any available agent"}
                </p>
                <p className="muted">
                  Requested {time(detail.createdAt)} ·{" "}
                  {expired ? "Expired" : "Expires"} {time(detail.expiresAt)}
                </p>
                {detail.phase === "pending" &&
                  detail.targetAgentId === null &&
                  detail.sourceAgentId === agentId &&
                  !expired &&
                  !handoffs.mockMode && (
                    <details>
                      <summary>Review as a receiving agent</summary>
                      {availableReceivers.length > 0 ? (
                        <ul>
                          {availableReceivers.map((candidate) => (
                            <li key={candidate.agentId}>
                              <a
                                href={handoffReviewHref(
                                  candidate.agentId,
                                  detail.id,
                                )}
                              >
                                Review as {candidate.agentId}
                              </a>
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <p>
                          No compatible receiver is ready in the loaded agent
                          inventory.
                        </p>
                      )}
                    </details>
                  )}
                {(detail.fallbackOf || detail.fallback) && (
                  <section
                    aria-label="Handoff fallback history"
                    style={{
                      padding: 12,
                      border: "1px solid var(--border)",
                      borderRadius: 8,
                    }}
                  >
                    <h5>Fallback history</h5>
                    {detail.fallbackOf && (
                      <p>
                        This is the sole automatic replacement for{" "}
                        <code>{detail.fallbackOf}</code>.{" "}
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => selectHandoff(detail.fallbackOf!)}
                        >
                          View original handoff
                        </button>
                      </p>
                    )}
                    {detail.fallback?.status === "offered" && (
                      <>
                        <p>
                          One replacement was offered{" "}
                          {time(detail.fallback.decidedAt)}. The replacement
                          requires receiver acceptance before work transfers.
                        </p>
                        {detail.fallback.handoffId && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              selectHandoff(detail.fallback!.handoffId!)
                            }
                          >
                            View replacement offer
                          </button>
                        )}
                      </>
                    )}
                    {detail.fallback?.status === "escalated" && (
                      <>
                        <output style={{ display: "block" }}>
                          Operator review needed. Automatic fallback has
                          stopped.
                        </output>
                        {detail.fallback.reason && (
                          <p>{detail.fallback.reason}</p>
                        )}
                        <p>
                          Review the delivery evidence and both agents before
                          deciding how to continue.
                        </p>
                        {detail.sourceAgentId === agentId && (
                          <button
                            type="button"
                            disabled={busy || handoffs.mockMode}
                            onClick={() => {
                              void perform({
                                action: "cancel",
                                handoffId: detail.id,
                                agentId,
                                reason:
                                  "Escalation reviewed by the source agent's operator",
                              });
                            }}
                          >
                            Mark escalation reviewed
                          </button>
                        )}
                        <p className="muted">
                          Marking this reviewed dismisses the escalation. Paused
                          agents still need an explicit decision to resume.
                        </p>
                      </>
                    )}
                    {detail.fallback?.status === "resolved" && (
                      <p>
                        Escalation marked reviewed. The delivery evidence below
                        remains available.
                      </p>
                    )}
                    {detail.fallback?.status === "aborted" && (
                      <p>
                        The configured fallback cancelled this handoff without a
                        replacement.
                      </p>
                    )}
                  </section>
                )}
                {context && (
                  <>
                    <strong>{context.taskDescription}</strong>
                    {context.conversationSummary && (
                      <p style={{ whiteSpace: "pre-wrap" }}>
                        {context.conversationSummary}
                      </p>
                    )}
                    <p>
                      {context.currentPhase.replaceAll("_", " ")} ·{" "}
                      {context.progressPercentage}% complete
                      {detail.beadId ? ` · Bead ${detail.beadId}` : ""}
                    </p>
                    {context.todoItems.length > 0 && (
                      <ul>
                        {context.todoItems.map((item, index) => (
                          <li key={`${index}:${item.task}`}>
                            {item.task} ({item.status.replaceAll("_", " ")})
                          </li>
                        ))}
                      </ul>
                    )}
                    <details>
                      <summary>Full handoff context</summary>
                      <pre
                        style={{
                          overflow: "auto",
                          whiteSpace: "pre-wrap",
                          overflowWrap: "anywhere",
                        }}
                      >
                        {JSON.stringify(context, null, 2)}
                      </pre>
                    </details>
                  </>
                )}
                {detail.phase === "pending" && (
                  <p>
                    {detail.allowPartialTransfer
                      ? "The source allows partial resource transfer. Acceptance can leave some requested resources behind."
                      : detail.allowPartialTransfer === false
                        ? "The source requires all requested resources to transfer."
                        : "Resource transfer policy unavailable."}
                  </p>
                )}
                {handoffs.context.data?.resourceManifest ? (
                  <RequestedResources
                    manifest={handoffs.context.data.resourceManifest}
                  />
                ) : context && detail.phase === "pending" ? (
                  <p className="muted">Resource manifest unavailable.</p>
                ) : null}
                {handoffs.context.error && (
                  <p role="alert">
                    Could not load context: {handoffs.context.error.message}
                  </p>
                )}
                {detail.transferProgress && (
                  <p>
                    Transferred {detail.transferProgress.transferredResources}{" "}
                    of {detail.transferProgress.totalResources} resources
                    {detail.transferProgress.currentResource
                      ? ` · ${detail.transferProgress.currentResource}`
                      : ""}
                    .
                  </p>
                )}
                {detail.transferReceipts &&
                  detail.transferReceipts.length > 0 && (
                    <section aria-label="Resource outcomes">
                      <h5>Resource outcomes</h5>
                      <ul>
                        {detail.transferReceipts.map((entry, index) => (
                          <li
                            key={`${entry.resourceType}:${entry.resourceId}:${index}`}
                          >
                            {entry.resourceType} <code>{entry.resourceId}</code>{" "}
                            · {transferOutcome(entry)}
                            {entry.error && <div>{entry.error}</div>}
                          </li>
                        ))}
                      </ul>
                    </section>
                  )}
                {detail.error && (
                  <p role="alert">
                    {detail.error.code}: {detail.error.message}
                  </p>
                )}
                {partial && (
                  <section aria-label="Partial resource transfer">
                    <h5>Partial resource transfer</h5>
                    <p>
                      Transferred {partial.accepted.length} · Skipped{" "}
                      {partial.rejected.length}
                    </p>
                    <ul>
                      {partial.accepted.map((id) => (
                        <li key={id}>
                          Transferred <code>{id}</code>
                        </li>
                      ))}
                      {partial.rejected.map((id) => (
                        <li key={id}>
                          Skipped <code>{id}</code>
                          {partial.reasons[id] && <> · {partial.reasons[id]}</>}
                        </li>
                      ))}
                    </ul>
                  </section>
                )}
                {detail.acknowledgment?.rejectionReason && (
                  <p>
                    Rejection reason: {detail.acknowledgment.rejectionReason}
                  </p>
                )}
                {detail.acknowledgment?.receiverNotes && (
                  <p>Receiver notes: {detail.acknowledgment.receiverNotes}</p>
                )}
                {receipt ? (
                  <DeliveryReceipt
                    receipt={receipt}
                    completed={detail.phase === "complete"}
                  />
                ) : (
                  detail.phase === "complete" && (
                    <output>
                      This record has no verified context delivery receipt.
                      Inspect the receiving agent before continuing.
                    </output>
                  )
                )}
                {detail.phase === "pending" && receiving && (
                  <div style={{ display: "grid", gap: 8, marginTop: 12 }}>
                    {!canAccept && (
                      <p className="muted">
                        {expired
                          ? "This request has expired."
                          : !context || handoffs.context.isError
                            ? "Review the handoff context before accepting."
                            : "Both agents must be ready for verified context transfer in this workspace. Refresh their status before accepting."}
                      </p>
                    )}
                    <label style={fieldStyle}>
                      Response note (required to reject)
                      <textarea
                        value={responseNote}
                        rows={2}
                        disabled={busy}
                        onChange={(event) =>
                          setResponseNote(event.target.value)
                        }
                      />
                    </label>
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                      <button
                        type="button"
                        className="primary-button"
                        disabled={busy || handoffs.mockMode || !canAccept}
                        onClick={() => {
                          void perform({
                            action: "accept",
                            handoffId: detail.id,
                            receivingAgentId: agentId,
                            receiverNotes: responseNote.trim(),
                          });
                        }}
                      >
                        Accept handoff
                      </button>
                      <button
                        type="button"
                        disabled={
                          busy ||
                          handoffs.mockMode ||
                          !responseNote.trim() ||
                          expired
                        }
                        onClick={() => {
                          void perform({
                            action: "reject",
                            handoffId: detail.id,
                            receivingAgentId: agentId,
                            reason: responseNote.trim(),
                          });
                        }}
                      >
                        Reject handoff
                      </button>
                    </div>
                  </div>
                )}
                {detail.sourceAgentId === agentId &&
                  ["initiate", "pending", "transfer"].includes(
                    detail.phase,
                  ) && (
                    <button
                      type="button"
                      disabled={busy || handoffs.mockMode}
                      onClick={() => {
                        void perform({
                          action: "cancel",
                          handoffId: detail.id,
                          agentId,
                          reason: "Cancelled by the source agent's operator",
                        });
                      }}
                      style={{ marginTop: 12 }}
                    >
                      Cancel handoff
                    </button>
                  )}
                <div
                  style={{
                    display: "flex",
                    gap: 8,
                    flexWrap: "wrap",
                    marginTop: 12,
                  }}
                >
                  {detail.sourceAgentId !== agentId && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onInspectAgent(detail.sourceAgentId)}
                    >
                      Inspect source
                    </button>
                  )}
                  {(detail.acknowledgment?.receivingAgentId ??
                    detail.targetAgentId) &&
                    (detail.acknowledgment?.receivingAgentId ??
                      detail.targetAgentId) !== agentId && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          onInspectAgent(
                            (detail.acknowledgment?.receivingAgentId ??
                              detail.targetAgentId)!,
                          )
                        }
                      >
                        Inspect receiver
                      </button>
                    )}
                </div>
              </>
            )}
          </section>
        )}
      </div>
    </section>
  );
}
