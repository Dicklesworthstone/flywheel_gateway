import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useUiStore } from "../stores/ui";
import { StatusPill } from "./ui/StatusPill";

interface InstanceSnapshot {
  id: string;
  scope: "instance";
  label: string;
  integrityCheck: "ok" | "corrupt";
  checksumSha256: string;
  createdAt: string;
  snapshotBytes: number;
  storage: "protected_local";
  encryption: "none";
  containsPrivateData: true;
}

interface StagedRecovery {
  stageId: string;
  backupId: string;
  status: "staged";
  activated: false;
  integrityVerified: true;
  databasePath: string;
  quarantine: {
    quarantined: Record<string, number>;
    instructions: string[];
  };
  startup: {
    environment: Record<string, string> & { DB_FILE_NAME: string };
    instructions: string[];
  };
}

async function readResponse<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      body.error?.message ?? body.message ?? `HTTP ${response.status}`,
    );
  }
  return (body.data ?? body) as T;
}

function shellValue(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

interface BackupSchedule {
  enabled: boolean;
  intervalMinutes: number;
  keepLastScheduled?: number | null;
  lastRetention?: {
    checkedAt: string;
    removedCount: number;
    error: string | null;
  } | null;
  nextRunAt: string | null;
  lastSuccessfulBackupId: string | null;
  lastAttempt: {
    startedAt: string;
    finishedAt: string | null;
    status: "running" | "ready" | "failed" | "interrupted";
    error: string | null;
  } | null;
}

const scheduleKey = ["settings", "instance-backup-schedule"] as const;
const scheduleUrl = "/api/instance-backups/schedule";
const stageListKey = ["settings", "staged-instance-recoveries"] as const;

interface StageSummary {
  stageId: string;
  backupId: string;
  createdAt: string;
}

function StagedRecoveryHistory({
  busy,
  onVerify,
}: {
  busy: boolean;
  onVerify: (stage: StageSummary) => void;
}) {
  const history = useInfiniteQuery({
    queryKey: stageListKey,
    initialPageParam: "",
    queryFn: async ({ pageParam, signal }) => {
      const search = new URLSearchParams({ limit: "50" });
      if (pageParam) search.set("startingAfter", pageParam);
      const response = await fetch(`/api/instance-backups/staged?${search}`, {
        signal,
      });
      if (!response.ok) await readResponse(response);
      const page = (await response.json()) as {
        data: StageSummary[];
        hasMore: boolean;
        nextCursor?: string;
      };
      if (
        !Array.isArray(page.data) ||
        page.data.some(
          (item) => !item?.stageId || !item.backupId || !item.createdAt,
        ) ||
        (page.hasMore && (!page.nextCursor || page.nextCursor === pageParam))
      ) {
        throw new Error("Invalid staged recovery inventory");
      }
      return page;
    },
    getNextPageParam: (page) => (page.hasMore ? page.nextCursor : undefined),
  });
  const stages = history.data?.pages.flatMap((page) => page.data) ?? [];
  return (
    <section aria-label="Staged recovery copies">
      <h4>Staged recovery copies</h4>
      <button
        type="button"
        disabled={history.isFetching}
        onClick={() => void history.refetch()}
      >
        Refresh staged copies
      </button>
      {history.isLoading && <p>Loading staged copies…</p>}
      {history.error && (
        <p role="alert">
          Could not load staged copies. {history.error.message}
        </p>
      )}
      {history.isSuccess && stages.length === 0 && (
        <p>No staged recovery copies.</p>
      )}
      {stages.length > 0 && (
        <ul>
          {stages.map((stage) => (
            <li key={stage.stageId}>
              <code>{stage.stageId}</code> ·{" "}
              {new Date(stage.createdAt).toLocaleString()} · snapshot{" "}
              <code>{stage.backupId}</code>{" "}
              <button
                type="button"
                aria-label={`Verify staged copy ${stage.stageId}`}
                disabled={busy}
                onClick={() => onVerify(stage)}
              >
                Verify and view instructions
              </button>
            </li>
          ))}
        </ul>
      )}
      {history.hasNextPage && (
        <button
          type="button"
          disabled={history.isFetching}
          onClick={() => void history.fetchNextPage()}
        >
          Load more staged copies
        </button>
      )}
    </section>
  );
}

async function readSchedule(response: Response): Promise<BackupSchedule> {
  const policy = await readResponse<BackupSchedule>(response);
  if (
    typeof policy?.enabled !== "boolean" ||
    !Number.isInteger(policy.intervalMinutes)
  ) {
    throw new Error("Invalid snapshot schedule response");
  }
  return policy;
}

function BackupScheduleSettings() {
  const client = useQueryClient();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [intervalValue, setIntervalValue] = useState<string | null>(null);
  const [keepValue, setKeepValue] = useState<string | null>(null);
  const schedule = useQuery({
    queryKey: scheduleKey,
    queryFn: async ({ signal }) =>
      readSchedule(await fetch(scheduleUrl, { signal })),
    refetchInterval: 30_000,
  });
  const update = useMutation({
    mutationFn: async (
      policy: Pick<
        BackupSchedule,
        "enabled" | "intervalMinutes" | "keepLastScheduled"
      >,
    ) =>
      readSchedule(
        await fetch(scheduleUrl, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(policy),
        }),
      ),
    onSuccess: async (saved) => {
      await client.cancelQueries({ queryKey: scheduleKey });
      client.setQueryData(scheduleKey, saved);
      setEnabled(null);
      setIntervalValue(null);
      setKeepValue(null);
    },
  });
  const policy = schedule.data;
  const latest = policy?.lastSuccessfulBackupId;
  const lastCleanup = policy?.lastRetention?.checkedAt;
  useEffect(() => {
    if (latest || lastCleanup)
      void client.invalidateQueries({
        queryKey: ["settings", "instance-backups", false],
      });
  }, [client, latest, lastCleanup]);

  if (!policy) {
    if (schedule.error)
      return (
        <p role="alert">
          Could not load snapshot schedule. {schedule.error.message}{" "}
          <button type="button" onClick={() => void schedule.refetch()}>
            Retry schedule
          </button>
        </p>
      );
    return <p>Loading snapshot schedule…</p>;
  }
  const selected = enabled ?? policy.enabled;
  const minutes = intervalValue ?? String(policy.intervalMinutes);
  const intervalMinutes = Number(minutes);
  const supportsRetention = policy.keepLastScheduled !== undefined;
  const keepInput = keepValue ?? String(policy.keepLastScheduled ?? "");
  const keepLastScheduled = keepInput === "" ? null : Number(keepInput);
  const retentionChanged =
    supportsRetention && keepLastScheduled !== policy.keepLastScheduled;
  const valid =
    Number.isInteger(intervalMinutes) &&
    intervalMinutes >= 15 &&
    intervalMinutes <= 10080 &&
    (keepLastScheduled === null ||
      (Number.isInteger(keepLastScheduled) &&
        keepLastScheduled >= 1 &&
        keepLastScheduled <= 1000));
  const changed =
    selected !== policy.enabled ||
    intervalMinutes !== policy.intervalMinutes ||
    retentionChanged;

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (changed && valid && !update.isPending)
          update.mutate({
            enabled: selected,
            intervalMinutes,
            ...(retentionChanged && { keepLastScheduled }),
          });
      }}
    >
      <fieldset disabled={update.isPending}>
        <legend>Scheduled instance snapshots</legend>
        <label>
          <input
            type="checkbox"
            checked={selected}
            onChange={(event) => setEnabled(event.target.checked)}
          />
          Enable scheduled snapshots
        </label>
        <label>
          Interval in minutes
          <input
            type="number"
            min={15}
            max={10080}
            step={1}
            required
            value={minutes}
            onChange={(event) => setIntervalValue(event.target.value)}
          />
        </label>
        {supportsRetention && (
          <>
            <label>
              Scheduled snapshots to keep
              <input
                type="number"
                min={1}
                max={1000}
                step={1}
                value={keepInput}
                placeholder="Keep all"
                aria-describedby="scheduled-snapshot-retention-help"
                onChange={(event) => setKeepValue(event.target.value)}
              />
            </label>
            <p id="scheduled-snapshot-retention-help" className="muted">
              Leave blank to keep all snapshots. With a limit, each verified
              scheduled snapshot can remove older scheduled snapshots. Manual
              snapshots and staged recoveries are kept.
            </p>
          </>
        )}
        <button type="submit" disabled={!changed || !valid}>
          Save snapshot schedule
        </button>
        {policy.lastRetention && (
          <p role={policy.lastRetention.error ? "alert" : "status"}>
            Last snapshot cleanup ·{" "}
            {new Date(policy.lastRetention.checkedAt).toLocaleString()} ·{" "}
            {policy.lastRetention.removedCount} removed
            {policy.lastRetention.error && ` · ${policy.lastRetention.error}`}
          </p>
        )}
        <p>
          {policy.enabled && policy.nextRunAt
            ? "Next snapshot " + new Date(policy.nextRunAt).toLocaleString()
            : "Schedule disabled"}
        </p>
        {policy.lastAttempt && (
          <p role="status">
            Last scheduled snapshot {policy.lastAttempt.status} ·{" "}
            {new Date(
              policy.lastAttempt.finishedAt ?? policy.lastAttempt.startedAt,
            ).toLocaleString()}
            {policy.lastAttempt.error && " · " + policy.lastAttempt.error}
          </p>
        )}
        {latest && (
          <p>
            Last successful snapshot <code>{latest}</code>
          </p>
        )}
        {schedule.error && (
          <p role="alert">
            Could not refresh snapshot schedule. {schedule.error.message}
          </p>
        )}
        {update.error && (
          <p role="alert">
            Could not save snapshot schedule. {update.error.message}
          </p>
        )}
      </fieldset>
    </form>
  );
}

export function InstanceBackupPanel() {
  const queryClient = useQueryClient();
  const mockMode = useUiStore((state) => state.mockMode);
  const addToast = useUiStore((state) => state.addToast);
  const [label, setLabel] = useState("manual-snapshot");
  const [stagedRecovery, setStagedRecovery] = useState<StagedRecovery | null>(
    null,
  );
  const snapshots = useQuery({
    queryKey: ["settings", "instance-backups", mockMode],
    queryFn: async (): Promise<InstanceSnapshot[]> => {
      if (mockMode)
        return [
          {
            id: "bkp_mock_01",
            scope: "instance",
            label: "Demo snapshot (not stored)",
            integrityCheck: "ok",
            checksumSha256: "e3b0c44298fc1c149afbf4c8996fb924",
            createdAt: new Date().toISOString(),
            snapshotBytes: 1048576,
            storage: "protected_local",
            encryption: "none",
            containsPrivateData: true,
          },
        ];
      const response = await fetch("/api/instance-backups");
      const result = await readResponse<InstanceSnapshot[]>(response);
      if (!Array.isArray(result))
        throw new Error("Invalid snapshot list response");
      return result;
    },
    staleTime: 15_000,
  });

  const create = useMutation({
    mutationFn: async () => {
      if (mockMode)
        throw new Error("Turn off demo mode to create an instance snapshot.");
      const response = await fetch("/api/instance-backups", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          scope: "instance",
          label: label.trim() || "manual-snapshot",
        }),
      });
      return readResponse<InstanceSnapshot>(response);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: ["settings", "instance-backups"],
      });
      addToast({
        type: "success",
        title: "Instance snapshot created",
        message:
          "Verified database snapshot saved locally, including all workspaces and private data.",
      });
    },
  });

  const stage = useMutation({
    onMutate: () => setStagedRecovery(null),
    mutationFn: async ({
      backupId,
      stageId,
    }: {
      backupId: string;
      stageId?: string;
    }) => {
      if (mockMode) throw new Error("Turn off demo mode to stage recovery.");
      const response = await fetch(
        stageId
          ? `/api/instance-backups/staged/${encodeURIComponent(stageId)}/verify`
          : `/api/instance-backups/${encodeURIComponent(backupId)}/restore`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        },
      );
      const result = await readResponse<StagedRecovery>(response);
      const environment = result?.startup?.environment;
      if (
        result?.status !== "staged" ||
        !result.stageId ||
        (stageId !== undefined && stageId !== result.stageId) ||
        result.activated !== false ||
        result.integrityVerified !== true ||
        result.backupId !== backupId ||
        !result.databasePath ||
        environment?.DB_FILE_NAME !== result.databasePath ||
        environment["DB_AUTO_MIGRATE"] !== "false" ||
        environment["NTM_ENABLED"] !== "false" ||
        environment["RUNBOOK_AUTO_RECOVERY_ENABLED"] !== "false" ||
        Object.keys(environment).length !== 4 ||
        !Array.isArray(result.startup.instructions) ||
        !Array.isArray(result.quarantine?.instructions) ||
        !result.quarantine.quarantined
      ) {
        throw new Error(
          "The gateway did not confirm a verified, inactive recovery copy.",
        );
      }
      return result;
    },
    onSuccess: (result, request) => {
      setStagedRecovery(result);
      if (!request.stageId)
        void queryClient.invalidateQueries({ queryKey: stageListKey });
      addToast({
        type: "info",
        title: request.stageId
          ? "Recovery copy verified"
          : "Recovery copy staged",
        message:
          "The active database is unchanged. Follow the startup instructions to activate the staged copy.",
      });
    },
  });

  const items = snapshots.data ?? [];
  return (
    <div className="card card--wide" style={{ marginTop: 16 }}>
      <div className="card__header">
        <h3>Instance Snapshots & Recovery</h3>
        <StatusPill tone="positive">{items.length} snapshots</StatusPill>
      </div>
      <p className="muted">
        Snapshots contain the whole gateway database, including all workspaces
        and private data. Files are stored locally with restricted filesystem
        permissions and are not encrypted. SQLite integrity and SHA-256 checks
        verify each snapshot; staging a recovery does not replace the running
        database.
      </p>
      {mockMode && (
        <p role="status">
          Demo data. Snapshot creation and recovery staging are disabled.
        </p>
      )}
      {snapshots.error && (
        <p role="alert">Could not load snapshots: {snapshots.error.message}</p>
      )}
      {create.error && (
        <p role="alert">Snapshot creation failed: {create.error.message}</p>
      )}
      {stage.error && (
        <p role="alert">
          {stage.variables?.stageId
            ? "Recovery verification failed"
            : "Recovery staging failed"}
          : {stage.error.message}
        </p>
      )}
      <div
        style={{
          display: "flex",
          gap: 8,
          flexWrap: "wrap",
          marginBottom: 12,
          alignItems: "center",
        }}
      >
        <input
          type="text"
          value={label}
          maxLength={120}
          onChange={(event) => setLabel(event.target.value)}
          placeholder="Snapshot label"
          aria-label="Backup snapshot label"
        />
        <button
          type="button"
          className="primary-button"
          disabled={create.isPending || mockMode}
          onClick={() => create.mutate()}
        >
          {create.isPending
            ? "Creating Snapshot..."
            : "Create Instance Snapshot"}
        </button>
        <button
          type="button"
          disabled={snapshots.isLoading}
          onClick={() => void snapshots.refetch()}
        >
          Refresh snapshots
        </button>
      </div>
      {!mockMode && <BackupScheduleSettings />}
      {snapshots.isLoading && <p>Loading snapshots…</p>}
      {!snapshots.isLoading && !snapshots.error && items.length === 0 && (
        <p className="muted">No instance snapshots have been created.</p>
      )}
      {items.length > 0 && (
        <div className="table">
          <div
            className="table__row table__row--header"
            style={{ gridTemplateColumns: "2fr 1fr 1fr 1fr" }}
          >
            <span>ID / Label</span>
            <span>Integrity / Size</span>
            <span>SHA-256</span>
            <span>Recovery</span>
          </div>
          {items.map((snapshot) => (
            <div
              key={snapshot.id}
              className="table__row"
              style={{ gridTemplateColumns: "2fr 1fr 1fr 1fr" }}
            >
              <span className="mono">
                {snapshot.label} ({snapshot.id.slice(0, 10)})
              </span>
              <span>
                <StatusPill
                  tone={
                    snapshot.integrityCheck === "ok" ? "positive" : "danger"
                  }
                >
                  {snapshot.integrityCheck}
                </StatusPill>
                <span className="muted">
                  {" "}
                  {(snapshot.snapshotBytes / 1024 / 1024).toFixed(2)} MiB
                </span>
              </span>
              <span className="mono muted">
                {snapshot.checksumSha256.slice(0, 16)}...
              </span>
              <button
                type="button"
                aria-label={`Stage recovery from ${snapshot.label}`}
                disabled={
                  mockMode ||
                  stage.isPending ||
                  snapshot.integrityCheck !== "ok"
                }
                onClick={() => stage.mutate({ backupId: snapshot.id })}
              >
                {stage.isPending &&
                !stage.variables.stageId &&
                stage.variables.backupId === snapshot.id
                  ? "Staging…"
                  : "Stage recovery"}
              </button>
            </div>
          ))}
        </div>
      )}
      {!mockMode && (
        <StagedRecoveryHistory
          busy={stage.isPending}
          onVerify={({ stageId, backupId }) =>
            stage.mutate({ stageId, backupId })
          }
        />
      )}
      {stagedRecovery && !mockMode && (
        <section
          aria-labelledby="staged-recovery-heading"
          style={{ marginTop: 20 }}
        >
          <h4 id="staged-recovery-heading">Recovery staged — not activated</h4>
          <p role="status">
            Integrity verified. This gateway still uses its active database.
          </p>
          <p>
            Snapshot: <code>{stagedRecovery.backupId}</code>
          </p>
          <p>
            Staged database: <code>{stagedRecovery.databasePath}</code>
          </p>
          <ol>
            {stagedRecovery.startup.instructions.map((instruction, index) => (
              <li key={String(index) + ":" + instruction}>{instruction}</li>
            ))}
          </ol>
          <p>
            Use this environment when restarting the gateway, or configure it in
            your service manager:
          </p>
          <pre>
            {Object.entries(stagedRecovery.startup.environment)
              .map(([key, value]) => "export " + key + "=" + shellValue(value))
              .join("\n")}
          </pre>
          <h4>Staged recovery safeguards</h4>
          <ul>
            {stagedRecovery.quarantine.instructions.map(
              (instruction, index) => (
                <li key={String(index) + ":" + instruction}>{instruction}</li>
              ),
            )}
            {Object.entries(stagedRecovery.quarantine.quarantined).map(
              ([kind, count]) => (
                <li key={kind}>
                  {kind}: {count}
                </li>
              ),
            )}
          </ul>
        </section>
      )}
    </div>
  );
}
