import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useWebSocket } from "../lib/websocket-context";
import { useUiStore } from "../stores/ui";
import { StatusPill } from "./ui/StatusPill";

interface MailAgent {
  name: string;
  program: string;
  model: string;
}

interface MailMessage {
  id: number;
  from: string;
  subject: string;
  body_md?: string;
  thread_id?: string | null;
  importance: "low" | "normal" | "high" | "urgent";
  ack_required: boolean;
  created_ts: string | null;
  read_at?: string | null;
  read_ts?: string | null;
  ack_ts?: string | null;
}

interface MailReservation {
  id: number;
  agent: string | null;
  path_pattern: string;
  exclusive: boolean;
  expires_ts: string;
  reason?: string;
}

interface DeliveryReceipt {
  deliveries?: Array<{
    project: string;
    payload: { id: number; to: string[] };
  }>;
  count?: number;
  delivery_errors?: unknown[];
  receipt_mode?: "redacted";
  message_id?: number;
  target_outcomes?: Array<{ recipient: string; outcome: "delivered" }>;
}

interface Notice {
  message: string;
  warning: boolean;
}

async function requestMail<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/api/mail${path}`, init);
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(
      body?.error?.message ?? `Agent Mail request failed (${response.status}).`,
    );
  }
  if (!body || typeof body !== "object" || !("data" in body)) {
    throw new Error("Agent Mail returned an invalid response.");
  }
  return body.data as T;
}

async function requestMailList<T>(
  path: string,
  init?: RequestInit,
): Promise<T[]> {
  const data = await requestMail<T[]>(path, init);
  if (!Array.isArray(data))
    throw new Error("Agent Mail returned an invalid list.");
  return data;
}

function postMail<T>(path: string, body: Record<string, unknown>) {
  return requestMail<T>(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function deliveryNotice(receipt: DeliveryReceipt): Notice {
  if (
    receipt.receipt_mode === "redacted" &&
    Number.isSafeInteger(receipt.message_id) &&
    receipt.target_outcomes?.length
  ) {
    return {
      warning: false,
      message: `Message ${receipt.message_id} delivered to ${receipt.target_outcomes.map((outcome) => outcome.recipient).join(", ")}. The server returned a redacted receipt.`,
    };
  }
  if (
    !Array.isArray(receipt.deliveries) ||
    receipt.count !== receipt.deliveries.length
  ) {
    throw new Error("Delivery was not confirmed by a valid receipt.");
  }
  const delivered = receipt.deliveries
    .map(({ payload }) => `Message ${payload.id} to ${payload.to.join(", ")}`)
    .join("; ");
  if (receipt.delivery_errors?.length) {
    return {
      warning: true,
      message: `${delivered ? `Partial delivery: ${delivered}.` : "No delivery confirmed."} The server reported ${receipt.delivery_errors.length} delivery error(s). Review the recipients before retrying.`,
    };
  }
  return {
    warning: receipt.deliveries.length === 0,
    message: delivered
      ? `Delivery confirmed: ${delivered}.`
      : "No delivery confirmed. The server returned no delivery receipts.",
  };
}

function mailTime(timestamp: string | null): string {
  if (!timestamp) return "Time unavailable";
  // Native Agent Mail timestamps without offsets represent UTC.
  const date = new Date(
    /(?:Z|[+-]\d{2}:\d{2})$/i.test(timestamp) ? timestamp : `${timestamp}Z`,
  );
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : timestamp;
}

/** Native identities and leases are resolved independently of graph node IDs. */
export function AgentMailPanel() {
  const mockMode = useUiStore((state) => state.mockMode);
  const [projectDraft, setProjectDraft] = useState("");
  const [projectKey, setProjectKey] = useState("");
  const [busy, setBusy] = useState(false);

  return (
    <section className="card" aria-label="Agent Mail coordination">
      <div className="card__header">
        <div>
          <h2>Agent Mail coordination</h2>
          <p className="muted">
            Read an agent’s inbox, send task updates, acknowledge messages, and
            manage its native Agent Mail file reservations.
          </p>
        </div>
      </div>
      {mockMode ? (
        <p className="muted">
          Turn off demo mode to coordinate with live agents.
        </p>
      ) : (
        <>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (!busy && projectDraft.trim())
                setProjectKey(projectDraft.trim());
            }}
            style={{ display: "flex", flexWrap: "wrap", gap: 12 }}
          >
            <label style={{ flex: 1, minWidth: 240 }}>
              Agent Mail project path or key
              <input
                value={projectDraft}
                onChange={(event) => setProjectDraft(event.target.value)}
                placeholder="/path/registered/with/agent-mail"
                disabled={busy}
                style={{ width: "100%" }}
              />
            </label>
            <button
              type="submit"
              className="btn btn--secondary"
              disabled={busy || !projectDraft.trim()}
            >
              Open project
            </button>
          </form>
          {projectKey && (
            <ProjectMail
              key={projectKey}
              projectKey={projectKey}
              onBusyChange={setBusy}
            />
          )}
        </>
      )}
    </section>
  );
}

function ProjectMail({
  projectKey,
  onBusyChange,
}: {
  projectKey: string;
  onBusyChange: (busy: boolean) => void;
}) {
  const [agentName, setAgentName] = useState("");
  const [busy, setBusy] = useState(false);
  const params = new URLSearchParams({ project_key: projectKey });
  const agents = useQuery({
    queryKey: ["agent-mail", projectKey, "agents"],
    queryFn: ({ signal }) =>
      requestMailList<MailAgent>(`/agents?${params}`, { signal }),
    retry: false,
  });
  const reservations = useQuery({
    queryKey: ["agent-mail", projectKey, "reservations"],
    queryFn: ({ signal }) =>
      requestMailList<MailReservation>(
        `/reservations?${params}&active_only=true`,
        { signal },
      ),
    retry: false,
    refetchInterval: 15_000,
  });
  const directory = agents.error ? [] : (agents.data ?? []);
  const identityExists = directory.some((agent) => agent.name === agentName);

  useEffect(() => {
    onBusyChange(busy);
    return () => onBusyChange(false);
  }, [busy, onBusyChange]);

  return (
    <div style={{ display: "grid", gap: 16, marginTop: 16 }}>
      <p>
        Active Agent Mail project: <code>{projectKey}</code>
      </p>
      {agents.isLoading && <p role="status">Loading project identities…</p>}
      {agents.error && <p role="alert">{agents.error.message}</p>}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 12 }}>
        <label>
          Acting agent identity{" "}
          <select
            value={identityExists ? agentName : ""}
            disabled={busy || agents.isLoading || !!agents.error}
            onChange={(event) => setAgentName(event.target.value)}
          >
            <option value="">Select a registered agent</option>
            {directory.map((agent) => (
              <option key={agent.name} value={agent.name}>
                {agent.name} ({agent.program})
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="btn btn--secondary"
          disabled={busy || agents.isFetching || reservations.isFetching}
          onClick={() => {
            void agents.refetch();
            void reservations.refetch();
          }}
        >
          Refresh project
        </button>
      </div>
      {agents.isSuccess && directory.length === 0 && (
        <p>No agents are registered in this Agent Mail project.</p>
      )}
      {identityExists ? (
        <AgentMailbox
          key={agentName}
          projectKey={projectKey}
          agentName={agentName}
          agents={directory}
          reservations={reservations.data ?? []}
          reservationsLoading={reservations.isLoading}
          reservationsError={reservations.error?.message ?? null}
          onBusyChange={setBusy}
        />
      ) : (
        <ReservationList
          reservations={reservations.data ?? []}
          loading={reservations.isLoading}
          error={reservations.error?.message ?? null}
        />
      )}
    </div>
  );
}

type MailAction =
  | { kind: "send" }
  | { kind: "read" | "acknowledge"; messageId: number }
  | { kind: "release"; reservationId: number };

function AgentMailbox({
  projectKey,
  agentName,
  agents,
  reservations,
  reservationsLoading,
  reservationsError,
  onBusyChange,
}: {
  projectKey: string;
  agentName: string;
  agents: MailAgent[];
  reservations: MailReservation[];
  reservationsLoading: boolean;
  reservationsError: string | null;
  onBusyChange: (busy: boolean) => void;
}) {
  const client = useQueryClient();
  const { subscribe, status } = useWebSocket();
  const [tokenDraft, setTokenDraft] = useState("");
  const [credentials, setCredentials] = useState<{
    token: string;
    revision: number;
  } | null>(null);
  // Private responses cannot be reused after switching identity or credentials.
  // Neither identity tokens nor message bodies belong in a query key.
  const [mailboxId] = useState(() => crypto.randomUUID());
  const [limit, setLimit] = useState(50);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [reply, setReply] = useState<MailMessage | null>(null);
  const [recipient, setRecipient] = useState("");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [threadId, setThreadId] = useState("");
  const [importance, setImportance] =
    useState<MailMessage["importance"]>("normal");
  const [ackRequired, setAckRequired] = useState(false);
  const [releaseTarget, setReleaseTarget] = useState<MailReservation | null>(
    null,
  );
  const [notice, setNotice] = useState<Notice | null>(null);
  const sendAttempt = useRef<{ signature: string; key: string } | null>(null);

  const inbox = useQuery({
    queryKey: [
      "agent-mail",
      projectKey,
      "inbox",
      agentName,
      mailboxId,
      credentials?.revision,
      limit,
    ],
    queryFn: ({ signal }) => {
      const params = new URLSearchParams({
        project_key: projectKey,
        agent_name: agentName,
        include_bodies: "true",
        limit: String(limit),
      });
      return requestMailList<MailMessage>(`/messages/inbox?${params}`, {
        signal,
        headers: credentials?.token
          ? { "X-Agent-Mail-Registration-Token": credentials.token }
          : {},
      });
    },
    // ubs:ignore[javascript.ctcompare.unsafe_secret_compare] Checks credential presence, never a secret value.
    enabled: credentials !== null,
    retry: false,
    gcTime: 0,
    refetchInterval: credentials ? 15_000 : false,
  });
  const selectedMessage = inbox.data?.find(
    (message) => message.id === selectedId,
  );
  const canAct = inbox.isSuccess && !inbox.error;
  const recipientExists = agents.some((agent) => agent.name === recipient);

  const mutation = useMutation<Notice, Error, MailAction>({
    retry: false,
    mutationFn: async (action) => {
      if (!canAct) throw new Error("Open the selected agent’s inbox first.");
      if (action.kind === "send") {
        if (!recipientExists || !body.trim() || (!reply && !subject.trim())) {
          throw new Error(
            "Select a registered recipient and complete the message.",
          );
        }
        const path = reply ? `/messages/${reply.id}/reply` : "/messages";
        const payload = {
          project_key: projectKey,
          sender_name: agentName,
          to: [recipient],
          body_md: body,
          importance,
          ack_required: ackRequired,
          ...(reply ? {} : { subject: subject.trim() }),
          ...(!reply && threadId.trim() && { thread_id: threadId.trim() }),
        };
        const signature = JSON.stringify({ path, payload });
        // ubs:ignore[javascript.ctcompare.unsafe_secret_compare] Local draft equality for retry deduplication; credentials are excluded.
        if (sendAttempt.current?.signature !== signature) {
          sendAttempt.current = { signature, key: crypto.randomUUID() };
        }
        const receipt = await postMail<DeliveryReceipt>(path, {
          ...payload,
          ...(credentials?.token && { sender_token: credentials.token }),
          idempotency_key: sendAttempt.current.key,
        });
        return deliveryNotice(receipt);
      }

      const identity = {
        project_key: projectKey,
        agent_name: agentName,
        ...(credentials?.token && { registration_token: credentials.token }),
      };
      if (action.kind === "release") {
        if (
          reservationsError ||
          !reservations.some(
            (reservation) =>
              reservation.id === action.reservationId &&
              reservation.agent === agentName,
          )
        )
          throw new Error("Select an active reservation owned by this agent.");
        const result = await postMail<{ released: number }>(
          "/reservations/release",
          {
            ...identity,
            file_reservation_ids: [action.reservationId],
          },
        );
        if (!Number.isSafeInteger(result.released) || result.released < 0) {
          throw new Error("The server did not confirm a release count.");
        }
        return {
          warning: result.released !== 1,
          message:
            result.released === 1
              ? "The selected native Agent Mail reservation was released."
              : `The server reported ${result.released} released reservations. Review the refreshed list.`,
        };
      }

      if (!inbox.data?.some((message) => message.id === action.messageId)) {
        throw new Error("Select a message in this agent’s inbox first.");
      }
      const result = await postMail<{ read?: boolean; acknowledged?: boolean }>(
        `/messages/${action.messageId}/${action.kind}`,
        identity,
      );
      const confirmed =
        (action.kind === "read" ? result.read : result.acknowledged) === true;
      return {
        warning: !confirmed,
        message: confirmed
          ? `Message ${action.messageId} ${action.kind === "read" ? "marked as read" : "acknowledged"}.`
          : `Message ${action.messageId}: ${action.kind === "read" ? "read state" : "acknowledgment"} is not yet confirmed by the server.`,
      };
    },
    onMutate: () => setNotice(null),
    onSuccess: (result, action) => {
      setNotice(result);
      if (action.kind === "send" && !result.warning) {
        setBody("");
        setSubject("");
        setReply(null);
        setThreadId("");
        sendAttempt.current = null;
      }
      if (action.kind === "release") setReleaseTarget(null);
      void client.invalidateQueries({
        queryKey: ["agent-mail", projectKey, "inbox"],
      });
      void client.invalidateQueries({
        queryKey: ["agent-mail", projectKey, "reservations"],
      });
    },
  });
  const busy = mutation.isPending;

  useEffect(() => {
    onBusyChange(busy);
    return () => onBusyChange(false);
  }, [busy, onBusyChange]);

  useEffect(() => {
    if (!credentials) return;
    const refresh = () => {
      void client.invalidateQueries({
        queryKey: ["agent-mail", projectKey, "inbox"],
      });
      void client.invalidateQueries({
        queryKey: ["agent-mail", projectKey, "reservations"],
      });
    };
    const unsubscribeMail = subscribe(
      `user:mail:${agentName}`,
      refresh,
      refresh,
    );
    const unsubscribeLeases = subscribe(
      `workspace:reservations:${projectKey}`,
      refresh,
      refresh,
    );
    if (status.state === "connected") refresh();
    return () => {
      unsubscribeMail();
      unsubscribeLeases();
    };
  }, [agentName, client, credentials, projectKey, status.state, subscribe]);

  return (
    <div style={{ display: "grid", gap: 16 }}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (busy) return;
          setCredentials((previous) => ({
            token: tokenDraft.trim(),
            revision: (previous?.revision ?? 0) + 1,
          }));
          setSelectedId(null);
          setReleaseTarget(null);
          setNotice(null);
          mutation.reset();
        }}
        style={{ display: "flex", flexWrap: "wrap", gap: 12 }}
      >
        <label style={{ flex: 1, minWidth: 240 }}>
          Identity token (if required)
          <input
            type="password"
            autoComplete="off"
            value={tokenDraft}
            onChange={(event) => setTokenDraft(event.target.value)}
            disabled={busy}
            style={{ width: "100%" }}
          />
        </label>
        <button
          type="submit"
          className="btn btn--secondary"
          disabled={busy || inbox.isFetching}
        >
          Open inbox
        </button>
        <p className="muted">
          Acting as <strong>{agentName}</strong>. The token clears when you
          change identity or project.
        </p>
      </form>
      {credentials && inbox.isLoading && <p role="status">Loading inbox…</p>}
      {inbox.error && <p role="alert">{inbox.error.message}</p>}
      {notice && (
        <p role="status">
          {notice.warning && (
            <StatusPill tone="warning">Review needed</StatusPill>
          )}{" "}
          {notice.message}
        </p>
      )}
      {mutation.error && (
        <p role="alert">
          {mutation.error.message}
          {mutation.variables?.kind === "send" &&
            " The draft is preserved. Retrying an unchanged draft uses the same request."}
        </p>
      )}

      {canAct && (
        <div
          style={{
            display: "grid",
            gridTemplateColumns:
              "repeat(auto-fit, minmax(min(100%, 320px), 1fr))",
            gap: 20,
          }}
        >
          <section aria-label="Agent inbox">
            <div className="card__header">
              <h3>{agentName} inbox</h3>
              <button
                type="button"
                className="btn btn--secondary"
                disabled={busy || inbox.isFetching}
                onClick={() => void inbox.refetch()}
              >
                Refresh inbox
              </button>
            </div>
            {inbox.data?.length === 0 && <p>No messages in this inbox.</p>}
            <div
              style={{
                maxHeight: 320,
                overflowY: "auto",
                display: "grid",
                gap: 8,
              }}
            >
              {(inbox.data ?? []).map((message) => (
                <button
                  type="button"
                  key={message.id}
                  className="btn btn--secondary"
                  aria-pressed={message.id === selectedId}
                  onClick={() => setSelectedId(message.id)}
                  style={{
                    display: "grid",
                    textAlign: "left",
                    justifyContent: "start",
                    gap: 4,
                  }}
                >
                  <strong>{message.subject}</strong>
                  <span>
                    {message.from} · {mailTime(message.created_ts)}
                  </span>
                  <span>
                    {message.read_at || message.read_ts ? "Read" : "Unread"}
                    {message.ack_ts
                      ? " · Acknowledged"
                      : message.ack_required
                        ? " · Acknowledgment requested"
                        : ""}
                  </span>
                </button>
              ))}
            </div>
            {inbox.data?.length === limit && limit < 1000 && (
              <button
                type="button"
                className="btn btn--secondary"
                disabled={busy || inbox.isFetching}
                onClick={() => setLimit(Math.min(1000, limit + 100))}
              >
                Show older messages
              </button>
            )}
            {inbox.data?.length === 1000 && (
              <p className="muted">Showing the latest 1,000 messages.</p>
            )}
            {selectedMessage && (
              <article aria-label="Selected message" style={{ marginTop: 16 }}>
                <h4>{selectedMessage.subject}</h4>
                <p className="muted">
                  From {selectedMessage.from} · {selectedMessage.importance}
                  {selectedMessage.thread_id &&
                    ` · Thread ${selectedMessage.thread_id}`}
                </p>
                <div
                  style={{
                    whiteSpace: "pre-wrap",
                    overflowWrap: "anywhere",
                    maxHeight: 360,
                    overflowY: "auto",
                  }}
                >
                  {selectedMessage.body_md ??
                    "Message body was not returned by the server."}
                </div>
                <div
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    gap: 8,
                    marginTop: 12,
                  }}
                >
                  <button
                    type="button"
                    className="btn btn--secondary"
                    disabled={
                      busy ||
                      !agents.some(
                        (agent) => agent.name === selectedMessage.from,
                      )
                    }
                    onClick={() => {
                      setReply(selectedMessage);
                      setRecipient(selectedMessage.from);
                      setBody("");
                      setNotice(null);
                      mutation.reset();
                    }}
                  >
                    Reply to {selectedMessage.from}
                  </button>
                  <button
                    type="button"
                    className="btn btn--secondary"
                    disabled={
                      busy ||
                      !!(selectedMessage.read_at || selectedMessage.read_ts)
                    }
                    onClick={() =>
                      mutation.mutate({
                        kind: "read",
                        messageId: selectedMessage.id,
                      })
                    }
                  >
                    Mark as read
                  </button>
                  {selectedMessage.ack_required && (
                    <button
                      type="button"
                      className="btn btn--primary"
                      disabled={busy || !!selectedMessage.ack_ts}
                      onClick={() =>
                        mutation.mutate({
                          kind: "acknowledge",
                          messageId: selectedMessage.id,
                        })
                      }
                    >
                      {selectedMessage.ack_ts
                        ? "Acknowledged"
                        : "Acknowledge message"}
                    </button>
                  )}
                </div>
              </article>
            )}
          </section>
          <form
            aria-label="Compose agent message"
            onSubmit={(event) => {
              event.preventDefault();
              if (!busy) mutation.mutate({ kind: "send" });
            }}
            style={{ display: "grid", alignContent: "start", gap: 10 }}
          >
            <h3>
              {reply ? `Reply to message ${reply.id}` : "Compose a message"}
            </h3>
            {reply && (
              <p>
                {reply.subject}
                {reply.thread_id && ` · Thread ${reply.thread_id}`}
              </p>
            )}
            <label>
              Message recipient
              <select
                value={recipient}
                disabled={busy || !!reply}
                onChange={(event) => setRecipient(event.target.value)}
                style={{ width: "100%" }}
              >
                <option value="">Select a registered recipient</option>
                {agents.map((agent) => (
                  <option key={agent.name} value={agent.name}>
                    {agent.name}
                  </option>
                ))}
              </select>
            </label>
            {!reply && (
              <>
                <label>
                  Message subject
                  <input
                    value={subject}
                    disabled={busy}
                    onChange={(event) => setSubject(event.target.value)}
                    style={{ width: "100%" }}
                  />
                </label>
                <label>
                  Thread ID (optional)
                  <input
                    value={threadId}
                    disabled={busy}
                    onChange={(event) => setThreadId(event.target.value)}
                    placeholder="Task or bead ID"
                    style={{ width: "100%" }}
                  />
                </label>
              </>
            )}
            <label>
              Message body
              <textarea
                rows={6}
                value={body}
                disabled={busy}
                onChange={(event) => setBody(event.target.value)}
                style={{ width: "100%" }}
              />
            </label>
            <label>
              Message importance{" "}
              <select
                value={importance}
                disabled={busy}
                onChange={(event) =>
                  setImportance(event.target.value as MailMessage["importance"])
                }
              >
                {(["low", "normal", "high", "urgent"] as const).map((value) => (
                  <option key={value}>{value}</option>
                ))}
              </select>
            </label>
            <label>
              <input
                type="checkbox"
                checked={ackRequired}
                disabled={busy}
                onChange={(event) => setAckRequired(event.target.checked)}
              />{" "}
              Request acknowledgment
            </label>
            <p className="muted">
              {agentName} → {recipient || "Select a recipient"} · {projectKey}
            </p>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
              <button
                type="submit"
                className="btn btn--primary"
                disabled={
                  busy ||
                  !recipientExists ||
                  !body.trim() ||
                  (!reply && !subject.trim())
                }
              >
                {busy && mutation.variables?.kind === "send"
                  ? "Sending…"
                  : reply
                    ? "Send reply"
                    : "Send message"}
              </button>
              {reply && (
                <button
                  type="button"
                  className="btn btn--secondary"
                  disabled={busy}
                  onClick={() => {
                    setReply(null);
                    mutation.reset();
                  }}
                >
                  Compose new message
                </button>
              )}
            </div>
          </form>
        </div>
      )}

      <ReservationList
        reservations={reservations}
        loading={reservationsLoading}
        error={reservationsError}
        agentName={agentName}
        disabled={!canAct || busy}
        onRelease={(reservation) => {
          setReleaseTarget(reservation);
          mutation.reset();
        }}
      />
      {releaseTarget && (
        <section
          aria-label="Confirm reservation release"
          style={{
            border: "1px solid var(--border)",
            padding: 12,
            borderRadius: 8,
          }}
        >
          <p>
            Release <code>{releaseTarget.path_pattern}</code> held by{" "}
            <strong>{agentName}</strong> in <code>{projectKey}</code>?
          </p>
          <p className="muted">
            Other agents may reserve these paths once the lease is released.
          </p>
          <div style={{ display: "flex", gap: 8 }}>
            <button
              type="button"
              className="btn btn--primary"
              disabled={!canAct || busy}
              onClick={() =>
                mutation.mutate({
                  kind: "release",
                  reservationId: releaseTarget.id,
                })
              }
            >
              {busy && mutation.variables?.kind === "release"
                ? "Releasing…"
                : "Confirm release"}
            </button>
            <button
              type="button"
              className="btn btn--secondary"
              disabled={busy}
              onClick={() => setReleaseTarget(null)}
            >
              Cancel release
            </button>
          </div>
        </section>
      )}
    </div>
  );
}

function ReservationList({
  reservations,
  loading,
  error,
  agentName,
  disabled = true,
  onRelease,
}: {
  reservations: MailReservation[];
  loading: boolean;
  error: string | null;
  agentName?: string;
  disabled?: boolean;
  onRelease?: (reservation: MailReservation) => void;
}) {
  return (
    <section aria-label="Native Agent Mail file reservations">
      <h3>Native Agent Mail file reservations</h3>
      {loading && <p role="status">Loading file reservations…</p>}
      {error && <p role="alert">{error}</p>}
      {!loading && !error && reservations.length === 0 && (
        <p>No active native reservations in this project.</p>
      )}
      <div
        style={{ display: "grid", gap: 8, maxHeight: 320, overflowY: "auto" }}
      >
        {reservations.map((reservation) => (
          <div
            key={reservation.id}
            style={{
              border: "1px solid var(--border)",
              borderRadius: 8,
              padding: 12,
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 12,
            }}
          >
            <div style={{ overflowWrap: "anywhere" }}>
              <code>{reservation.path_pattern}</code>{" "}
              <StatusPill tone={reservation.exclusive ? "warning" : "muted"}>
                {reservation.exclusive ? "Exclusive" : "Shared"}
              </StatusPill>
              <p className="muted">
                {reservation.agent ?? "Unknown owner"} · Expires{" "}
                {mailTime(reservation.expires_ts)}
              </p>
              {reservation.reason && <p>{reservation.reason}</p>}
            </div>
            {agentName && reservation.agent === agentName && onRelease && (
              <button
                type="button"
                className="btn btn--secondary"
                disabled={disabled || !!error}
                onClick={() => onRelease(reservation)}
                aria-label={`Release ${reservation.path_pattern}`}
              >
                Release reservation
              </button>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}
