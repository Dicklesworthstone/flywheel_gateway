import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useUiStore } from "../stores/ui";
import { StatusPill } from "./ui/StatusPill";

interface BackupSummary {
  id: string;
  label: string;
  workspaceId: string;
  createdAt: string;
  integrityCheck: "ok" | "corrupt";
}

type Action =
  | { kind: "create"; label: string }
  | { kind: "import"; file: File }
  | { kind: "export" | "restore"; backup: BackupSummary };

async function gateway(path: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(`/api/backups${path}`, init);
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(
      body?.error?.message ?? `Gateway returned HTTP ${res.status}`,
    );
  }
  return res;
}

function download(blob: Blob, id: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${id}.json`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function WorkspacePolicyBackups() {
  const [workspace, setWorkspace] = useState("default");
  const [label, setLabel] = useState("manual-snapshot");
  const [selected, setSelected] = useState<BackupSummary | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const mockMode = useUiStore((state) => state.mockMode);
  const queryClient = useQueryClient();
  const workspaceId = workspace.trim();
  const workspaceQuery = `?workspaceId=${encodeURIComponent(workspaceId)}`;
  const history = useQuery({
    queryKey: ["settings", "backups", workspaceId, mockMode],
    enabled: !!workspaceId,
    queryFn: async (): Promise<BackupSummary[]> => {
      if (mockMode) return [];
      const res = await gateway(workspaceQuery);
      return (await res.json()).data;
    },
  });
  const action = useMutation({
    mutationFn: async (item: Action) => {
      const headers = { "Content-Type": "application/json" };
      switch (item.kind) {
        case "create":
          await gateway("", {
            method: "POST",
            headers,
            body: JSON.stringify({
              workspaceId,
              label: item.label || "manual-snapshot",
            }),
          });
          return "Backup created";
        case "import":
          if (item.file.size > 4 * 1024 * 1024)
            throw new Error("Select a JSON archive up to 4 MiB.");
          await gateway(`/import${workspaceQuery}`, {
            method: "POST",
            headers,
            body: item.file,
          });
          return "Archive imported and ready to restore";
        case "export": {
          const res = await gateway(
            `/${encodeURIComponent(item.backup.id)}/export`,
          );
          download(await res.blob(), item.backup.id);
          return "Archive downloaded";
        }
        case "restore":
          await gateway(`/${encodeURIComponent(item.backup.id)}/restore`, {
            method: "POST",
            headers,
            body: JSON.stringify({ workspaceId }),
          });
          return "Workspace policies restored";
      }
    },
    onSuccess: () => {
      setSelected(null);
      void queryClient.invalidateQueries({ queryKey: ["settings", "backups"] });
    },
  });
  const disabled = !workspaceId || mockMode || action.isPending;
  return (
    <section
      className="card card--wide"
      style={{ marginTop: 16 }}
      aria-labelledby="workspace-policy-backups"
    >
      <div className="card__header">
        <h3 id="workspace-policy-backups">Workspace policy backups</h3>
      </div>
      <p className="muted">
        Back up safety rules, rate limits, budgets and approval settings.
        Download an archive to recover these policies on another gateway.
      </p>
      <div
        style={{
          display: "flex",
          gap: 8,
          flexWrap: "wrap",
          alignItems: "center",
        }}
      >
        <label>
          Workspace{" "}
          <input
            value={workspace}
            disabled={action.isPending}
            onChange={(e) => {
              setWorkspace(e.target.value);
              setSelected(null);
            }}
          />
        </label>
        <label>
          Backup label{" "}
          <input
            value={label}
            maxLength={120}
            onChange={(e) => setLabel(e.target.value)}
          />
        </label>
        <button
          type="button"
          className="primary-button"
          disabled={disabled}
          onClick={() => action.mutate({ kind: "create", label: label.trim() })}
        >
          Create backup
        </button>
        <input
          type="file"
          accept=".json,application/json"
          hidden
          ref={input}
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) action.mutate({ kind: "import", file });
          }}
        />
        <button
          type="button"
          disabled={disabled}
          onClick={() => input.current?.click()}
        >
          Import archive
        </button>
      </div>
      {action.isError && <p role="alert">{action.error.message}</p>}
      {action.isSuccess && <p role="status">{action.data}</p>}
      {mockMode ? (
        <p className="muted">
          Switch off mock mode to manage workspace backups.
        </p>
      ) : history.isError ? (
        <p role="alert">Could not load backups. {history.error.message}</p>
      ) : history.isFetching ? (
        <p>Loading backups…</p>
      ) : workspaceId && !history.data?.length ? (
        <p className="muted">No backups for this workspace.</p>
      ) : null}
      {!!history.data?.length && (
        <ul>
          {history.data.map((backup) => (
            <li
              key={backup.id}
              style={{
                display: "flex",
                gap: 12,
                alignItems: "center",
                flexWrap: "wrap",
                marginTop: 8,
              }}
            >
              <strong>{backup.label}</strong>
              <time dateTime={backup.createdAt}>
                {new Date(backup.createdAt).toLocaleString()}
              </time>
              <StatusPill
                tone={backup.integrityCheck === "ok" ? "positive" : "danger"}
              >
                {backup.integrityCheck === "ok"
                  ? "Integrity verified"
                  : "Integrity failed"}
              </StatusPill>
              <button
                type="button"
                disabled={disabled || backup.integrityCheck !== "ok"}
                onClick={() => action.mutate({ kind: "export", backup })}
              >
                Download
              </button>
              <button
                type="button"
                disabled={disabled || backup.integrityCheck !== "ok"}
                onClick={() => setSelected(backup)}
              >
                Restore
              </button>
            </li>
          ))}
        </ul>
      )}
      {selected && (
        <fieldset aria-label="Confirm policy restore">
          <p>
            Replace the current safety policies in{" "}
            <strong>{workspaceId}</strong> with{" "}
            <strong>{selected.label}</strong> from{" "}
            {new Date(selected.createdAt).toLocaleString()}?
          </p>
          <button
            type="button"
            disabled={disabled}
            onClick={() => action.mutate({ kind: "restore", backup: selected })}
          >
            Confirm restore
          </button>{" "}
          <button
            type="button"
            disabled={action.isPending}
            onClick={() => setSelected(null)}
          >
            Cancel
          </button>
        </fieldset>
      )}
    </section>
  );
}
