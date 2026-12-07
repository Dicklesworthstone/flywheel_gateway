import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useWebSocket } from "../lib/websocket-context";

interface ExportJob {
  id: string;
  status:
    | "pending"
    | "running"
    | "paused"
    | "completed"
    | "failed"
    | "cancelled"
    | "timeout";
  progress?: { percentage: number; message: string };
  error?: { message: string };
  cancellation?: { reason?: string };
}

type ExportState =
  | { phase: "idle" | "submitting" }
  | { phase: "working" | "failed" | "retry"; message: string }
  | { phase: "ready"; url: string };

class CheckpointRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly safetyCheckpointId?: string,
    readonly newAgentId?: string,
  ) {
    super(message);
    this.name = "CheckpointRequestError";
  }
}

interface ResourceEnvelope<T> {
  data: T;
  hasMore?: boolean;
  nextCursor?: string;
}

async function readEnvelope<T>(
  path: string,
  options: RequestInit = {},
): Promise<ResourceEnvelope<T>> {
  // Same-origin /api requests go through the dashboard's authenticated fetch.
  const response = await fetch(path, options);
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const details = body?.error?.details;
    throw new CheckpointRequestError(
      typeof body?.error?.message === "string"
        ? body.error.message
        : `Checkpoint request failed (HTTP ${response.status}).`,
      response.status,
      typeof details?.safetyCheckpointId === "string"
        ? details.safetyCheckpointId
        : undefined,
      typeof details?.newAgentId === "string" ? details.newAgentId : undefined,
    );
  }
  if (!body || typeof body !== "object" || body.data === undefined)
    throw new Error("The gateway returned an invalid checkpoint response.");
  return body as ResourceEnvelope<T>;
}

async function readResource<T>(path: string, options: RequestInit): Promise<T> {
  return (await readEnvelope<T>(path, options)).data;
}

function ExportJobControl({ agentId }: { agentId: string }) {
  const [state, setState] = useState<ExportState>({ phase: "idle" });
  const [request, setRequest] = useState<{ id: string } | null>(null);
  const submission = useRef<AbortController | null>(null);
  const submissionKey = useRef<string | null>(null);

  useEffect(() => () => submission.current?.abort(), []);

  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    const { signal } = controller;
    const path = `/api/jobs/${encodeURIComponent(request.id)}`;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let url: string | undefined;

    async function checkStatus() {
      try {
        const job = await readResource<ExportJob>(path, { signal });
        if (signal.aborted) return;
        switch (job.status) {
          case "pending":
          case "running":
          case "paused": {
            const percent = job.progress?.percentage;
            const progress =
              typeof percent === "number" ? ` (${Math.round(percent)}%)` : "";
            const detail = job.progress?.message;
            setState({
              phase: "working",
              message: `Export ${job.status}${progress}${detail ? ` · ${detail}` : ""}`,
            });
            timer = setTimeout(checkStatus, 1000);
            return;
          }
          case "completed": {
            setState({
              phase: "working",
              message: "Preparing checkpoint download…",
            });
            const { output } = await readResource<{
              output?: { checkpoint?: { id?: string } };
            }>(`${path}/output`, { signal });
            if (signal.aborted) return;
            if (!output?.checkpoint?.id)
              throw new Error(
                "The export result contains no checkpoint archive.",
              );
            url = URL.createObjectURL(
              new Blob([JSON.stringify(output)], { type: "application/json" }),
            );
            setState({ phase: "ready", url });
            return;
          }
          case "failed":
          case "cancelled":
          case "timeout":
            setState({
              phase: "failed",
              message:
                job.error?.message ||
                job.cancellation?.reason ||
                `Export ${job.status}.`,
            });
            return;
          default:
            throw new Error("The gateway returned an unknown export status.");
        }
      } catch (error) {
        if (!signal.aborted)
          setState({
            phase: "retry",
            message:
              error instanceof Error
                ? error.message
                : "Could not retrieve the export.",
          });
      }
    }
    void checkStatus();
    return () => {
      controller.abort();
      clearTimeout(timer);
      if (url) URL.revokeObjectURL(url);
    };
  }, [request]);

  async function start() {
    if (
      submission.current ||
      state.phase === "working" ||
      state.phase === "submitting"
    )
      return;
    setState({ phase: "submitting" });
    setRequest(null);
    const controller = new AbortController();
    submission.current = controller;
    try {
      submissionKey.current ??= crypto.randomUUID();
      const job = await readResource<ExportJob>("/api/jobs", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": submissionKey.current,
        },
        body: JSON.stringify({
          type: "session_export",
          sessionId: agentId,
          input: {},
        }),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (!job.id)
        throw new Error("The gateway did not return an export job ID.");
      submissionKey.current = null;
      setState({ phase: "working", message: "Export queued." });
      setRequest({ id: job.id });
    } catch (error) {
      if (!controller.signal.aborted)
        setState({
          phase: "failed",
          message:
            error instanceof Error
              ? error.message
              : "Could not start the export.",
        });
    } finally {
      submission.current = null;
    }
  }

  const busy = state.phase === "submitting" || state.phase === "working";
  return (
    <section aria-label="Session checkpoint export">
      {state.phase === "retry" && request ? (
        <button
          type="button"
          onClick={() => {
            setState({ phase: "working", message: "Checking export…" });
            setRequest({ id: request.id });
          }}
        >
          Retry export status
        </button>
      ) : (
        <button type="button" onClick={() => void start()} disabled={busy}>
          Export latest checkpoint
        </button>
      )}
      {state.phase === "submitting" && (
        <output style={{ display: "block" }}>
          Starting checkpoint export…
        </output>
      )}
      {state.phase === "working" && (
        <output style={{ display: "block" }}>{state.message}</output>
      )}
      {(state.phase === "failed" || state.phase === "retry") && (
        <p role="alert">{state.message}</p>
      )}
      {state.phase === "ready" && (
        <a
          href={state.url}
          download={`checkpoint-${agentId.replace(/[^a-zA-Z0-9_-]/g, "_")}.json`}
        >
          Download checkpoint archive
        </a>
      )}
    </section>
  );
}

export function SessionCheckpointExport({
  agentId,
  disabled,
}: {
  agentId: string;
  disabled: boolean;
}) {
  if (!agentId || disabled)
    return (
      <button type="button" disabled>
        Export latest checkpoint
      </button>
    );
  return <ExportJobControl key={agentId} agentId={agentId} />;
}

interface SavedCheckpoint {
  id: string;
  sessionId: string;
  createdAt: string;
  description?: string;
  tokenUsage: { totalTokens: number };
}

interface CheckpointDetails extends SavedCheckpoint {
  conversationHistoryCount: number;
  hasToolState: boolean;
  hasContextPack: boolean;
  verification: { valid: boolean; errors: string[]; warnings: string[] };
}

interface RestorationReceipt {
  checkpointId: string;
  sessionId: string;
  sourceSessionId: string;
  createdNew: boolean;
  safetyCheckpointId?: string;
  messageCount: number;
}

type CheckpointAction =
  | { kind: "create"; description: string }
  | { kind: "restore"; checkpointId: string; createNew: boolean };

function isSavedCheckpoint(value: unknown): value is SavedCheckpoint {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<SavedCheckpoint>;
  return (
    typeof item.id === "string" &&
    item.id.length > 0 &&
    typeof item.sessionId === "string" &&
    typeof item.createdAt === "string" &&
    Number.isFinite(Date.parse(item.createdAt)) &&
    (item.description === undefined || typeof item.description === "string") &&
    typeof item.tokenUsage?.totalTokens === "number" &&
    Number.isFinite(item.tokenUsage.totalTokens) &&
    item.tokenUsage.totalTokens >= 0
  );
}

function CheckpointHistory({
  agentId,
  onInspectAgent,
  runtimeAvailable,
}: {
  agentId: string;
  onInspectAgent: (agentId: string) => void;
  runtimeAvailable: boolean;
}) {
  const client = useQueryClient();
  const { subscribe, status } = useWebSocket();
  const base = `/api/sessions/${encodeURIComponent(agentId)}/checkpoints`;
  const queryKey = ["agents", "checkpoints", agentId];
  const [description, setDescription] = useState("");
  const [selectedId, setSelectedId] = useState("");
  const [createNew, setCreateNew] = useState(true);
  const [confirming, setConfirming] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<RestorationReceipt | null>(null);
  const operation = useRef<AbortController | null>(null);

  useEffect(() => () => operation.current?.abort(), []);
  useEffect(() => {
    setConfirming(false);
    if (!runtimeAvailable) setCreateNew(true);
  }, [runtimeAvailable]);
  useEffect(() => {
    const refresh = () => {
      void client.invalidateQueries({
        queryKey: ["agents", "checkpoints", agentId],
      });
    };
    return subscribe(`agent:checkpoints:${agentId}`, refresh, refresh);
  }, [agentId, client, subscribe]);
  useEffect(() => {
    if (status.lastConnectedAt !== null)
      void client.invalidateQueries({
        queryKey: ["agents", "checkpoints", agentId],
      });
  }, [agentId, client, status.lastConnectedAt]);

  const history = useInfiniteQuery({
    queryKey,
    initialPageParam: "",
    retry: false,
    queryFn: async ({ pageParam, signal }) => {
      const params = new URLSearchParams({ limit: "20" });
      if (pageParam) params.set("starting_after", pageParam);
      const result = await readEnvelope<SavedCheckpoint[]>(
        `${base}?${params}`,
        { signal },
      );
      if (
        !Array.isArray(result.data) ||
        !result.data.every(
          (item) => isSavedCheckpoint(item) && item.sessionId === agentId,
        ) ||
        typeof result.hasMore !== "boolean" ||
        (result.hasMore &&
          (typeof result.nextCursor !== "string" || !result.nextCursor))
      ) {
        throw new Error("The gateway returned an invalid checkpoint list.");
      }
      return result;
    },
    getNextPageParam: (page) => (page.hasMore ? page.nextCursor : undefined),
  });

  const detail = useQuery({
    queryKey: [...queryKey, "detail", selectedId],
    enabled: Boolean(selectedId),
    retry: false,
    queryFn: async ({ signal }): Promise<CheckpointDetails> => {
      const item = await readResource<CheckpointDetails>(
        `${base}/${encodeURIComponent(selectedId)}`,
        { signal },
      );
      if (
        !isSavedCheckpoint(item) ||
        item.id !== selectedId ||
        item.sessionId !== agentId ||
        !Number.isInteger(item.conversationHistoryCount) ||
        item.conversationHistoryCount < 0 ||
        typeof item.hasToolState !== "boolean" ||
        typeof item.hasContextPack !== "boolean" ||
        typeof item.verification?.valid !== "boolean" ||
        !Array.isArray(item.verification.errors) ||
        !item.verification.errors.every((error) => typeof error === "string") ||
        !Array.isArray(item.verification.warnings) ||
        !item.verification.warnings.every(
          (warning) => typeof warning === "string",
        )
      ) {
        throw new Error("The gateway returned invalid checkpoint details.");
      }
      return item;
    },
  });

  const action = useMutation({
    retry: false,
    networkMode: "always",
    mutationFn: async ({
      input,
      controller,
      idempotencyKey,
    }: {
      input: CheckpointAction;
      controller: AbortController;
      idempotencyKey: string;
      requestKey: string[];
    }) => {
      if (!runtimeAvailable && (input.kind === "create" || !input.createNew)) {
        throw new Error(
          "This session has no live runtime. Restore a saved checkpoint into a new session.",
        );
      }
      const result = await readResource<SavedCheckpoint | RestorationReceipt>(
        input.kind === "create"
          ? base
          : `${base}/${encodeURIComponent(input.checkpointId)}/restore`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": idempotencyKey,
          },
          signal: controller.signal,
          body: JSON.stringify(
            input.kind === "create"
              ? input.description
                ? { description: input.description }
                : {}
              : { verify: true, createNew: input.createNew },
          ),
        },
      );
      if (input.kind === "create") {
        if (!isSavedCheckpoint(result) || result.sessionId !== agentId)
          throw new Error("The gateway did not confirm the saved checkpoint.");
      } else {
        const restored = result as RestorationReceipt;
        if (
          restored.checkpointId !== input.checkpointId ||
          restored.sourceSessionId !== agentId ||
          restored.createdNew !== input.createNew ||
          typeof restored.sessionId !== "string" ||
          !restored.sessionId ||
          (input.createNew
            ? restored.sessionId === agentId
            : restored.sessionId !== agentId) ||
          !Number.isInteger(restored.messageCount) ||
          restored.messageCount < 0 ||
          (restored.safetyCheckpointId !== undefined &&
            typeof restored.safetyCheckpointId !== "string")
        ) {
          throw new Error(
            "The gateway did not confirm checkpoint restoration. Inspect the session before retrying.",
          );
        }
      }
      return result;
    },
    onSuccess: (result, { input, controller, requestKey }) => {
      if (controller.signal.aborted) return;
      client.removeQueries({ queryKey: requestKey, exact: true });
      setConfirming(false);
      if (input.kind === "create") {
        const checkpoint = result as SavedCheckpoint;
        setSelectedId(checkpoint.id);
        setNotice(`Saved checkpoint ${checkpoint.id}.`);
        setDescription("");
      } else {
        setReceipt(result as RestorationReceipt);
      }
      void client.invalidateQueries({ queryKey: ["agents"] });
    },
    onError: (error, { controller, requestKey }) => {
      // The gateway caches explicit 4xx responses. A new operator attempt
      // after a resolved conflict needs a fresh key; a lost response retains
      // its key so the original successful operation is not repeated.
      if (
        error instanceof CheckpointRequestError &&
        error.status >= 400 &&
        error.status < 500 &&
        ![408, 425, 429].includes(error.status)
      ) {
        client.removeQueries({ queryKey: requestKey, exact: true });
      }
      if (controller.signal.aborted) return;
      // A failed in-place restore can still have saved a recovery checkpoint.
      void client.invalidateQueries({ queryKey });
    },
    onSettled: (_data, _error, { controller }) => {
      if (operation.current === controller) operation.current = null;
    },
  });

  function submit(input: CheckpointAction) {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    // Aborting browser fetch does not cancel a running restore. Preserve the
    // unresolved request key across session switches, so returning to this
    // source and retrying cannot create a second recovery agent.
    const requestKey = [
      "checkpoint-recovery-request",
      agentId,
      JSON.stringify(input),
    ];
    let idempotencyKey = client.getQueryData<string>(requestKey);
    if (!idempotencyKey) {
      idempotencyKey = crypto.randomUUID();
      client.setQueryDefaults(["checkpoint-recovery-request"], {
        gcTime: Infinity,
      });
      client.setQueryData(requestKey, idempotencyKey);
    }
    setNotice(null);
    setReceipt(null);
    action.mutate({ input, controller, idempotencyKey, requestKey });
  }

  function inspect(checkpointId: string) {
    setSelectedId(checkpointId);
    setCreateNew(true);
    setConfirming(false);
    setNotice(null);
    setReceipt(null);
    action.reset();
  }

  const saved = [
    ...new Map(
      (history.data?.pages.flatMap((page) => page.data) ?? []).map((item) => [
        item.id,
        item,
      ]),
    ).values(),
  ];
  const busy = action.isPending;
  const inspected = detail.data;
  const canRestore =
    !busy &&
    !detail.isFetching &&
    !detail.error &&
    inspected?.verification.valid === true &&
    inspected.verification.errors.length === 0;
  const failure =
    action.error instanceof CheckpointRequestError ? action.error : null;

  return (
    <section aria-label={`Checkpoints for ${agentId}`}>
      <p>
        Saved session: <code>{agentId}</code>
      </p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          submit({ kind: "create", description: description.trim() });
        }}
      >
        <label>
          Checkpoint description
          <input
            value={description}
            maxLength={500}
            disabled={busy || !runtimeAvailable}
            onChange={(event) => setDescription(event.target.value)}
            placeholder="Optional milestone or recovery note"
          />
        </label>{" "}
        <button type="submit" disabled={busy || !runtimeAvailable}>
          Save checkpoint now
        </button>
      </form>
      <p className="muted">
        {runtimeAvailable
          ? "Saving captures the live agent’s conversation and runtime state."
          : "This saved session has no connected runtime. Recover its conversation in a new session."}{" "}
        Restoring a checkpoint does not roll back workspace files.
      </p>
      {busy && (
        <output style={{ display: "block" }}>
          Processing checkpoint request…
        </output>
      )}
      {notice && <output style={{ display: "block" }}>{notice}</output>}
      {action.error && (
        <div role="alert">
          <p>{action.error.message}</p>
          {failure?.safetyCheckpointId && (
            <p>
              Recovery checkpoint: <code>{failure.safetyCheckpointId}</code>{" "}
              <button
                type="button"
                onClick={() => inspect(failure.safetyCheckpointId!)}
              >
                Inspect recovery checkpoint
              </button>
            </p>
          )}
          {failure?.newAgentId && (
            <p>
              A recovery agent may still exist:{" "}
              <code>{failure.newAgentId}</code>.{" "}
              <button
                type="button"
                onClick={() => onInspectAgent(failure.newAgentId!)}
              >
                Inspect recovery agent
              </button>
            </p>
          )}
        </div>
      )}
      {receipt && (
        <div aria-live="polite">
          <p>
            Restored {receipt.messageCount} conversation entries from{" "}
            <code>{receipt.checkpointId}</code> into{" "}
            {receipt.createdNew ? "new session" : "session"}{" "}
            <code>{receipt.sessionId}</code>.
          </p>
          {receipt.safetyCheckpointId && (
            <p>
              Safety checkpoint: <code>{receipt.safetyCheckpointId}</code>.
            </p>
          )}
          <button
            type="button"
            onClick={() => onInspectAgent(receipt.sessionId)}
          >
            Inspect restored agent
          </button>
        </div>
      )}
      <div className="card__header" style={{ marginTop: 16 }}>
        <h4>Saved checkpoints</h4>
        <button
          type="button"
          disabled={history.isFetching || busy}
          onClick={() => void history.refetch()}
        >
          Refresh checkpoints
        </button>
      </div>
      {history.isPending && (
        <output style={{ display: "block" }}>Loading checkpoints…</output>
      )}
      {history.error && <p role="alert">{history.error.message}</p>}
      {history.isSuccess && saved.length === 0 && (
        <p>No saved checkpoints for this session.</p>
      )}
      {saved.length > 0 && (
        <ul aria-label="Saved checkpoints">
          {saved.map((checkpoint) => (
            <li key={checkpoint.id}>
              <button
                type="button"
                disabled={busy}
                aria-pressed={selectedId === checkpoint.id}
                onClick={() => inspect(checkpoint.id)}
              >
                Inspect {checkpoint.id}
              </button>{" "}
              <time dateTime={checkpoint.createdAt}>
                {new Date(checkpoint.createdAt).toLocaleString()}
              </time>
              {checkpoint.description && <p>{checkpoint.description}</p>}
            </li>
          ))}
        </ul>
      )}
      {history.hasNextPage && (
        <button
          type="button"
          disabled={history.isFetching || busy}
          onClick={() => void history.fetchNextPage()}
        >
          Load older checkpoints
        </button>
      )}
      {selectedId && (
        <section aria-label="Checkpoint inspection" style={{ marginTop: 16 }}>
          <h4>Checkpoint {selectedId}</h4>
          {detail.isFetching && (
            <output style={{ display: "block" }}>Verifying checkpoint…</output>
          )}
          {detail.error && <p role="alert">{detail.error.message}</p>}
          {inspected && !detail.error && (
            <>
              <p>
                Integrity:{" "}
                {inspected.verification.valid ? "verified" : "failed"} ·{" "}
                {inspected.conversationHistoryCount} conversation entries ·{" "}
                {inspected.tokenUsage.totalTokens.toLocaleString()} tokens
              </p>
              <p>
                Tool state: {inspected.hasToolState ? "included" : "empty"} ·
                Context pack: {inspected.hasContextPack ? "included" : "none"}
              </p>
              {inspected.verification.errors.map((error, index) => (
                <p role="alert" key={`error-${index}-${error}`}>
                  {error}
                </p>
              ))}
              {inspected.verification.warnings.map((warning, index) => (
                <p key={`warning-${index}-${warning}`}>{warning}</p>
              ))}
            </>
          )}
          <button
            type="button"
            disabled={detail.isFetching || busy}
            onClick={() => {
              setConfirming(false);
              void detail.refetch();
            }}
          >
            Verify again
          </button>
          {canRestore && !receipt && !confirming && (
            <button type="button" onClick={() => setConfirming(true)}>
              Review restore
            </button>
          )}
          {confirming && (
            <fieldset
              aria-label="Confirm checkpoint restoration"
              disabled={busy}
            >
              <legend>Restore checkpoint {selectedId}</legend>
              <label>
                <input
                  type="radio"
                  name="checkpoint-restore-target"
                  checked={createNew}
                  onChange={() => setCreateNew(true)}
                />
                Create a new session
              </label>
              <p>
                The source session keeps its current conversation and state.
              </p>
              <label>
                <input
                  type="radio"
                  name="checkpoint-restore-target"
                  checked={!createNew}
                  disabled={!runtimeAvailable}
                  onChange={() => setCreateNew(false)}
                />
                Restore this session in place
              </label>
              <p>
                In-place restoration replaces the conversation and runtime state
                of <code>{agentId}</code>. The agent must be idle; the gateway
                saves a safety checkpoint first.
              </p>
              <button
                type="button"
                disabled={!canRestore}
                onClick={() =>
                  submit({
                    kind: "restore",
                    checkpointId: selectedId,
                    createNew,
                  })
                }
              >
                Confirm restore
              </button>{" "}
              <button type="button" onClick={() => setConfirming(false)}>
                Cancel restore
              </button>
            </fieldset>
          )}
        </section>
      )}
      <SessionCheckpointExport agentId={agentId} disabled={false} />
    </section>
  );
}

function CheckpointWorkspace({
  agentId,
  disabled,
  runtimeAvailable,
  onInspectAgent,
}: {
  agentId: string;
  disabled: boolean;
  runtimeAvailable: boolean;
  onInspectAgent: (agentId: string) => void;
}) {
  const [sourceId, setSourceId] = useState(agentId);
  const [sourceInput, setSourceInput] = useState(agentId);
  return (
    <section aria-label="Checkpoint recovery">
      <h4>Checkpoint recovery</h4>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!disabled && sourceInput.trim()) setSourceId(sourceInput.trim());
        }}
      >
        <label>
          Saved session ID
          <input
            value={sourceInput}
            disabled={disabled}
            maxLength={200}
            onChange={(event) => setSourceInput(event.target.value)}
          />
        </label>{" "}
        <button type="submit" disabled={disabled || !sourceInput.trim()}>
          Load saved checkpoints
        </button>
      </form>
      <p className="muted">
        Select an agent, or enter a previous session ID to recover its saved
        conversation after a restart.
      </p>
      {disabled ? (
        <p>Turn off demo mode to manage checkpoints.</p>
      ) : sourceId ? (
        <CheckpointHistory
          key={sourceId}
          agentId={sourceId}
          runtimeAvailable={sourceId === agentId && runtimeAvailable}
          onInspectAgent={onInspectAgent}
        />
      ) : (
        <p>Select an agent or enter a saved session ID.</p>
      )}
    </section>
  );
}

export function SessionCheckpointPanel(props: {
  agentId: string;
  disabled: boolean;
  runtimeAvailable: boolean;
  onInspectAgent: (agentId: string) => void;
}) {
  // A source change unmounts all in-flight operations and confirmation state.
  return (
    <CheckpointWorkspace
      key={`${props.agentId}:${props.disabled}`}
      {...props}
    />
  );
}
