import { useEffect, useRef, useState } from "react";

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

async function readResource<T>(path: string, options: RequestInit): Promise<T> {
  // Same-origin /api requests go through the dashboard's authenticated fetch.
  const response = await fetch(path, options);
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(
      body?.error?.message ||
        `Export request failed (HTTP ${response.status}).`,
    );
  }
  const body = await response.json();
  if (!body.data)
    throw new Error("The gateway returned an empty export response.");
  return body.data as T;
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
        <p role="status">Starting checkpoint export…</p>
      )}
      {state.phase === "working" && <p role="status">{state.message}</p>}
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
