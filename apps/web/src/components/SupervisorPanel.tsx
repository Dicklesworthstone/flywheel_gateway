import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { useWebSocket } from "../lib/websocket-context";
import { useUiStore } from "../stores/ui";
import { StatusPill, type Tone } from "./ui/StatusPill";

const timestamp = z.string().datetime({ offset: true });
const count = z.number().int().nonnegative();
const DaemonSchema = z.object({
  name: z.string().min(1),
  status: z.enum(["starting", "running", "stopping", "stopped", "failed"]),
  restartCount: count,
  pid: z.number().int().positive().optional(),
  port: z.number().int().positive().max(65535).optional(),
  health: z.enum(["unknown", "healthy", "unhealthy"]).optional(),
  consecutiveHealthFailures: count.optional(),
  lastError: z.string().optional(),
  startedAt: timestamp.optional(),
  stoppedAt: timestamp.optional(),
  lastHealthCheck: timestamp.optional(),
});
const StatusSchema = z.object({ data: z.array(DaemonSchema) });
const LogsSchema = z.object({
  data: z
    .array(
      z.object({
        timestamp,
        level: z.enum(["stdout", "stderr"]),
        message: z.string(),
      }),
    )
    .max(100),
});
const ErrorSchema = z.object({ error: z.object({ message: z.string() }) });
type Daemon = z.infer<typeof DaemonSchema>;
type Action = "start" | "stop" | "restart";
const statusKey = ["supervisor", "status"] as const;
const actions: Action[] = ["start", "stop", "restart"];
const labels = { start: "Start", stop: "Stop", restart: "Restart" };
const stateLabels = {
  starting: "Starting",
  running: "Running",
  stopping: "Stopping",
  stopped: "Stopped",
  failed: "Failed",
};

async function request(path: string, init?: RequestInit): Promise<unknown> {
  const response = await fetch(`/api/supervisor${path}`, init);
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error = ErrorSchema.safeParse(body);
    throw new Error(
      error.success
        ? error.data.error.message
        : `Supervisor request failed (${response.status}).`,
    );
  }
  return body;
}

function canRun(daemon: Daemon, action: Action): boolean {
  if (action === "start") return daemon.status === "stopped";
  if (action === "restart")
    return daemon.status === "running" || daemon.status === "failed";
  return (
    daemon.status === "running" ||
    daemon.status === "starting" ||
    (daemon.status === "failed" && daemon.pid !== undefined)
  );
}

function stateTone(daemon: Daemon): Tone {
  if (daemon.status === "failed") return "danger";
  if (daemon.status === "running")
    return daemon.health === "healthy"
      ? "positive"
      : daemon.health === "unhealthy"
        ? "warning"
        : "info";
  return daemon.status === "stopped" ? "muted" : "info";
}

function DaemonLogs({ name, onClose }: { name: string; onClose: () => void }) {
  const logs = useQuery({
    queryKey: ["supervisor", "logs", name],
    retry: false,
    refetchInterval: 5_000,
    queryFn: async ({ signal }) => {
      const result = LogsSchema.safeParse(
        await request(`/${encodeURIComponent(name)}/logs?limit=100`, {
          signal,
        }),
      );
      if (!result.success)
        throw new Error("The gateway returned an invalid daemon log response.");
      return result.data.data;
    },
  });
  return (
    <section aria-label={`Logs for ${name}`} style={{ marginTop: 16 }}>
      <div className="card__header">
        <h4>{name} logs</h4>
        <div style={{ display: "flex", gap: 8 }}>
          <button
            type="button"
            aria-label={`Refresh logs for ${name}`}
            disabled={logs.isFetching}
            onClick={() => void logs.refetch()}
          >
            Refresh logs
          </button>
          <button type="button" onClick={onClose}>
            Close logs
          </button>
        </div>
      </div>
      <p className="muted">Latest 100 retained stdout and stderr lines.</p>
      {logs.isError ? (
        <p role="alert">Could not load logs: {logs.error.message}</p>
      ) : logs.isPending ? (
        <p>
          <output>Loading logs for {name}…</output>
        </p>
      ) : logs.data.length === 0 ? (
        <p className="muted">No retained log lines for {name}.</p>
      ) : (
        <pre
          style={{
            maxHeight: 320,
            overflow: "auto",
            whiteSpace: "pre-wrap",
            overflowWrap: "anywhere",
          }}
        >
          {logs.data
            .map(
              (entry) => `${entry.timestamp} [${entry.level}] ${entry.message}`,
            )
            .join("\n")}
        </pre>
      )}
    </section>
  );
}

function LiveSupervisor() {
  const queryClient = useQueryClient();
  const { subscribe, status: connection } = useWebSocket();
  const [logName, setLogName] = useState<string | null>(null);
  const commandLock = useRef(false);
  const command = useMutation({
    retry: false,
    onMutate: async () => {
      await queryClient.cancelQueries({ queryKey: statusKey });
    },
    mutationFn: async ({ name, action }: { name: string; action: Action }) => {
      const result = z.object({ data: DaemonSchema }).safeParse(
        await request(`/${encodeURIComponent(name)}/${action}`, {
          method: "POST",
          headers: { "Idempotency-Key": crypto.randomUUID() },
        }),
      );
      if (!result.success || result.data.data.name !== name)
        throw new Error(
          "The gateway did not confirm the selected daemon's state.",
        );
      return result.data.data;
    },
    onSuccess: (daemon) => {
      queryClient.setQueryData<Daemon[]>(statusKey, (previous) =>
        previous?.map((item) => (item.name === daemon.name ? daemon : item)),
      );
    },
    onSettled: async () => {
      // Refresh authoritative state even after a failed request: the server may
      // have started or stopped the process before its response was lost.
      try {
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ["supervisor"] }),
          queryClient.invalidateQueries({
            queryKey: ["dashboard", "telemetry", "supervisor/status"],
          }),
        ]);
      } finally {
        commandLock.current = false;
      }
    },
  });
  const status = useQuery({
    queryKey: statusKey,
    enabled: !command.isPending,
    retry: false,
    refetchInterval: 5_000,
    queryFn: async ({ signal }) => {
      const result = StatusSchema.safeParse(
        await request("/status", { signal }),
      );
      if (!result.success)
        throw new Error(
          "The gateway returned an invalid daemon status response.",
        );
      const daemons = result.data.data;
      if (new Set(daemons.map((daemon) => daemon.name)).size !== daemons.length)
        throw new Error("The gateway returned duplicate daemon identities.");
      return daemons;
    },
  });

  useEffect(() => {
    const refresh = () => {
      void queryClient.invalidateQueries({ queryKey: ["supervisor"] });
    };
    return subscribe("system:supervisor", refresh, refresh);
  }, [queryClient, subscribe]);
  useEffect(() => {
    if (connection.lastConnectedAt !== null)
      void queryClient.invalidateQueries({ queryKey: ["supervisor"] });
  }, [connection.lastConnectedAt, queryClient]);

  const daemons = status.isError ? undefined : status.data;
  const busy = command.isPending || status.isFetching;
  const run = (daemon: Daemon, action: Action) => {
    if (
      commandLock.current ||
      busy ||
      status.isError ||
      useUiStore.getState().mockMode ||
      !canRun(daemon, action)
    )
      return;
    commandLock.current = true;
    command.mutate({ name: daemon.name, action });
  };

  return (
    <>
      <div
        style={{
          display: "flex",
          gap: 12,
          alignItems: "center",
          flexWrap: "wrap",
        }}
      >
        <button
          type="button"
          disabled={busy}
          onClick={() => void status.refetch()}
        >
          {status.isFetching
            ? "Refreshing daemon status…"
            : "Refresh daemon status"}
        </button>
        {status.isSuccess && status.dataUpdatedAt > 0 && (
          <span className="muted">
            Last refreshed{" "}
            <time dateTime={new Date(status.dataUpdatedAt).toISOString()}>
              {new Date(status.dataUpdatedAt).toLocaleTimeString()}
            </time>
          </span>
        )}
      </div>
      {status.isError && (
        <p role="alert">Could not load daemon status: {status.error.message}</p>
      )}
      {status.isPending && (
        <p>
          <output>Loading managed daemons…</output>
        </p>
      )}
      {command.isPending && (
        <p>
          <output>
            Waiting for {command.variables.action} response from{" "}
            {command.variables.name}…
          </output>
        </p>
      )}
      {command.isError && (
        <p role="alert">
          Could not confirm {command.variables.action} for{" "}
          {command.variables.name}: {command.error.message}
        </p>
      )}
      {command.isSuccess && (
        <p role={command.data.status === "failed" ? "alert" : "status"}>
          {command.variables.name} reported {command.data.status} after the{" "}
          {command.variables.action} request.
          {command.data.status === "starting" &&
            daemons?.some(
              (daemon) =>
                daemon.name === command.variables.name &&
                daemon.status === "starting",
            ) &&
            " Waiting for a health check."}
        </p>
      )}
      {daemons?.length === 0 && (
        <p className="muted">
          No managed daemons are configured for this gateway.
        </p>
      )}
      <div className="grid grid--2" style={{ marginTop: 16 }}>
        {daemons?.map((daemon) => (
          <article
            key={daemon.name}
            className="card card--compact"
            aria-label={`Daemon ${daemon.name}`}
          >
            <div className="card__header">
              <h4>{daemon.name}</h4>
              <StatusPill tone={stateTone(daemon)}>
                {stateLabels[daemon.status]}
              </StatusPill>
            </div>
            <dl>
              <dt>Last health result</dt>
              <dd>{daemon.health ?? "Not checked"}</dd>
              <dt>Last health check</dt>
              <dd>
                {daemon.lastHealthCheck ? (
                  <time dateTime={daemon.lastHealthCheck}>
                    {new Date(daemon.lastHealthCheck).toLocaleString()}
                  </time>
                ) : (
                  "Not checked"
                )}
              </dd>
              <dt>Automatic restarts</dt>
              <dd>{daemon.restartCount}</dd>
              {daemon.consecutiveHealthFailures !== undefined && (
                <>
                  <dt>Consecutive failed checks</dt>
                  <dd>{daemon.consecutiveHealthFailures}</dd>
                </>
              )}
              {daemon.pid !== undefined && (
                <>
                  <dt>Process ID</dt>
                  <dd>{daemon.pid}</dd>
                </>
              )}
              {daemon.port !== undefined && (
                <>
                  <dt>Port</dt>
                  <dd>{daemon.port}</dd>
                </>
              )}
            </dl>
            {daemon.lastError && <p>Last reported error: {daemon.lastError}</p>}
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {actions.map((action) => (
                <button
                  key={action}
                  type="button"
                  aria-label={`${labels[action]} ${daemon.name}`}
                  disabled={busy || !canRun(daemon, action)}
                  onClick={() => run(daemon, action)}
                >
                  {labels[action]}
                </button>
              ))}
              <button
                type="button"
                aria-label={`View logs for ${daemon.name}`}
                onClick={() => setLogName(daemon.name)}
              >
                View logs
              </button>
            </div>
          </article>
        ))}
      </div>
      {logName && daemons?.some((daemon) => daemon.name === logName) && (
        <DaemonLogs
          key={logName}
          name={logName}
          onClose={() => setLogName(null)}
        />
      )}
    </>
  );
}

export function SupervisorPanel() {
  const mockMode = useUiStore((state) => state.mockMode);
  return (
    <section
      id="supervisor"
      className="card card--wide"
      aria-labelledby="supervisor-title"
      style={{ marginTop: 16, scrollMarginTop: 24 }}
    >
      <div className="card__header">
        <h3 id="supervisor-title">Background services</h3>
      </div>
      <p className="muted">
        Inspect and recover the services managed by this gateway, including
        Agent Mail and CM. Process state is separate from the last health check.
      </p>
      {mockMode ? (
        <p className="muted">
          Turn off mock mode to inspect and control live background services.
        </p>
      ) : (
        <LiveSupervisor />
      )}
    </section>
  );
}
