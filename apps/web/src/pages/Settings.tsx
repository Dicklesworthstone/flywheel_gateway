import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { InstanceBackupPanel } from "../components/InstanceBackupPanel";
import { SupervisorPanel } from "../components/SupervisorPanel";
import { StatusPill } from "../components/ui/StatusPill";
import { WorkspacePolicyBackups } from "../components/WorkspacePolicyBackups";
import {
  useNotificationRecipient,
  useSendTestNotification,
} from "../hooks/useNotifications";
import { useUiStore } from "../stores/ui";

interface DetailedHealthResponse {
  status?: string;
  components?: Record<
    string,
    {
      status: string;
      message?: string;
    }
  >;
}

interface FeatureFlagItem {
  key: string;
  description?: string;
  enabled: boolean;
  killSwitchEngaged?: boolean;
  rolloutPercentage?: number;
}

interface CostCapPolicyItem {
  workspaceId: string;
  dailySoftCapUsd: number;
  dailyHardCapUsd: number;
  monthlyHardCapUsd: number;
  fallbackModel: string;
}

interface RetentionPolicy {
  sessionTtlDays: number;
  eventLogTtlDays: number;
  jobLogTtlDays: number;
  auditEventTtlDays: number;
  allowAuditPurge: boolean;
}

type RetentionCounts = Record<
  "job_logs" | "event_logs" | "audit_events",
  number
>;

interface RetentionPreview {
  id: string;
  expiresAt: string;
  markedCount: number;
  markedCounts: RetentionCounts;
  eligibleCounts: RetentionCounts;
  protectedCounts: RetentionCounts;
  batchLimit: number;
  moreAvailable: boolean;
  protectedStores: string[];
}

const defaultRetentionPolicy: RetentionPolicy = {
  sessionTtlDays: 30,
  eventLogTtlDays: 14,
  jobLogTtlDays: 30,
  auditEventTtlDays: 365,
  allowAuditPurge: false,
};

export function SettingsPage() {
  const queryClient = useQueryClient();
  const theme = useUiStore((state) => state.theme);
  const mockMode = useUiStore((state) => state.mockMode);
  const toggleTheme = useUiStore((state) => state.toggleTheme);
  const toggleMockMode = useUiStore((state) => state.toggleMockMode);
  const addToast = useUiStore((state) => state.addToast);
  const { sendTest: sendTestNotification, loading: sendingTestNotif } =
    useSendTestNotification();
  const notificationRecipient = useNotificationRecipient();

  const [newFlagKey, setNewFlagKey] = useState("");
  const [routingResult, setRoutingResult] = useState<string | null>(null);
  const [supportBundleInfo, setSupportBundleInfo] = useState<string | null>(
    null,
  );
  const [retentionDraft, setRetentionDraft] = useState<RetentionPolicy | null>(
    null,
  );
  const [retentionConfirmed, setRetentionConfirmed] = useState(false);

  const { data: healthData } = useQuery({
    queryKey: ["settings", "health-detailed", mockMode],
    queryFn: async (): Promise<DetailedHealthResponse | null> => {
      if (mockMode) return null;
      const res = await fetch("/api/health/detailed");
      if (!res.ok) return null;
      const json = await res.json();
      return json.data ?? json;
    },
    staleTime: 30_000,
  });

  const { data: flagsData } = useQuery({
    queryKey: ["settings", "feature-flags", mockMode],
    queryFn: async (): Promise<FeatureFlagItem[]> => {
      if (mockMode) {
        return [
          {
            key: "fast-ws-compression",
            description: "Enable zstd WebSocket frame compression",
            enabled: true,
            killSwitchEngaged: false,
            rolloutPercentage: 100,
          },
          {
            key: "adaptive-context-rotation",
            description: "Auto-rotate agent context at 80% token headroom",
            enabled: true,
            killSwitchEngaged: false,
            rolloutPercentage: 100,
          },
        ];
      }
      const res = await fetch("/api/feature-flags");
      if (!res.ok) return [];
      const json = await res.json();
      const list = json.data ?? json.flags ?? [];
      return Array.isArray(list) ? list : [];
    },
    staleTime: 15_000,
  });

  const { data: costCapsData } = useQuery({
    queryKey: ["settings", "cost-caps", mockMode],
    queryFn: async (): Promise<CostCapPolicyItem[]> => {
      if (mockMode) {
        return [
          {
            workspaceId: "default",
            dailySoftCapUsd: 25,
            dailyHardCapUsd: 50,
            monthlyHardCapUsd: 500,
            fallbackModel: "claude-3-5-haiku",
          },
        ];
      }
      const res = await fetch("/api/cost-caps");
      if (!res.ok) return [];
      const json = await res.json();
      const list = json.data ?? json.policies ?? [];
      return Array.isArray(list) ? list : [];
    },
    staleTime: 15_000,
  });

  const { data: maintenanceData } = useQuery({
    queryKey: ["settings", "maintenance", mockMode],
    queryFn: async (): Promise<{ mode: string; reason?: string }> => {
      if (mockMode) return { mode: "normal" };
      const res = await fetch("/api/system/maintenance");
      if (!res.ok) return { mode: "normal" };
      const json = await res.json();
      const data = json.data ?? json;
      return {
        mode: data?.mode ?? "normal",
        reason: data?.reason,
      };
    },
    staleTime: 10_000,
  });

  const { data: governanceData } = useQuery({
    queryKey: ["settings", "governance-summary", mockMode],
    queryFn: async () => {
      if (mockMode) {
        return {
          configVersionCount: 1,
          rbacRolesCount: 4,
          secretProvidersCount: 2,
          retryProfilesCount: 4,
          alertChannelsCount: 2,
        };
      }
      const [
        configHistRes,
        rbacRes,
        secretsRes,
        retryRes,
        alertChanRes,
        alertsChanAliasRes,
      ] = await Promise.all([
        fetch("/api/config/history").catch(() => null),
        fetch("/api/rbac/roles").catch(() => null),
        fetch("/api/secrets/providers").catch(() => null),
        fetch("/api/retry-profiles").catch(() => null),
        fetch("/api/alert-channels").catch(() => null),
        fetch("/api/alerts/channels").catch(() => null),
      ]);
      const configHistJson = configHistRes?.ok
        ? await configHistRes.json()
        : null;
      const rbacJson = rbacRes?.ok ? await rbacRes.json() : null;
      const secretsJson = secretsRes?.ok ? await secretsRes.json() : null;
      const retryJson = retryRes?.ok ? await retryRes.json() : null;
      const alertChanJson = alertChanRes?.ok
        ? await alertChanRes.json()
        : alertsChanAliasRes?.ok
          ? await alertsChanAliasRes.json()
          : null;

      return {
        configVersionCount: Array.isArray(configHistJson?.data)
          ? configHistJson.data.length
          : 1,
        rbacRolesCount: Array.isArray(rbacJson?.data)
          ? rbacJson.data.length
          : 0,
        secretProvidersCount: Array.isArray(secretsJson?.data)
          ? secretsJson.data.length
          : 0,
        retryProfilesCount: Array.isArray(retryJson?.data)
          ? retryJson.data.length
          : 0,
        alertChannelsCount: Array.isArray(alertChanJson?.data)
          ? alertChanJson.data.length
          : 0,
      };
    },
    staleTime: 30_000,
  });

  const retentionPolicyQuery = useQuery({
    queryKey: ["settings", "retention-policy", mockMode],
    enabled: !mockMode,
    queryFn: async (): Promise<RetentionPolicy> => {
      const res = await fetch("/api/backups/retention/policy");
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error?.message ?? `HTTP ${res.status}`);
      return body.data ?? body;
    },
  });
  const retentionPolicy =
    retentionDraft ?? retentionPolicyQuery.data ?? defaultRetentionPolicy;
  const retentionDirty = retentionDraft !== null;

  const previewRetentionMutation = useMutation({
    mutationFn: async (): Promise<RetentionPreview> => {
      if (mockMode) throw new Error("Turn off demo mode to preview retention.");
      const res = await fetch("/api/backups/retention/preview", {
        method: "POST",
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error?.message ?? `HTTP ${res.status}`);
      return body.data ?? body;
    },
  });

  const saveRetentionMutation = useMutation({
    mutationFn: async (policy: RetentionPolicy): Promise<RetentionPolicy> => {
      if (mockMode)
        throw new Error("Turn off demo mode to save retention policy.");
      const res = await fetch("/api/backups/retention/policy", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(policy),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error?.message ?? `HTTP ${res.status}`);
      return body.data ?? body;
    },
    onSuccess: (policy) => {
      queryClient.setQueryData(
        ["settings", "retention-policy", mockMode],
        policy,
      );
      setRetentionDraft(null);
      addToast({
        type: "success",
        title: "Retention policy saved",
        message:
          "Create a new preview to review the eligible database records.",
      });
    },
  });

  const purgeRetentionMutation = useMutation({
    mutationFn: async (planId: string) => {
      if (mockMode)
        throw new Error("Turn off demo mode to purge retention records.");
      const res = await fetch("/api/backups/retention/purge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ planId, confirmation: "purge" }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error?.message ?? `HTTP ${res.status}`);
      return (body.data ?? body) as {
        planId: string;
        purgedCount: number;
        auditReceiptId: string;
      };
    },
    onSuccess: (result) => {
      setRetentionConfirmed(false);
      addToast({
        type: "success",
        title: "Retention batch purged",
        message: `${result.purgedCount} database records removed; audit receipt retained.`,
      });
    },
  });

  const retentionBusy =
    previewRetentionMutation.isPending ||
    saveRetentionMutation.isPending ||
    purgeRetentionMutation.isPending;
  function updateRetentionDraft(patch: Partial<RetentionPolicy>) {
    setRetentionDraft({ ...retentionPolicy, ...patch });
    setRetentionConfirmed(false);
    previewRetentionMutation.reset();
    purgeRetentionMutation.reset();
  }

  const rotateSecretMutation = useMutation({
    mutationFn: async (secretName: string) => {
      const res = await fetch("/api/secrets/rotate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: secretName,
          rotatedBy: "admin",
          reason: "Manual rotation via Settings UI",
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    },
    onSuccess: () => {
      addToast({
        type: "success",
        title: "Secret Reference Rotated",
        message: "Audit rotation record persisted via /api/secrets/rotate",
      });
    },
  });

  const createFlagMutation = useMutation({
    mutationFn: async (key: string) => {
      const res = await fetch("/api/feature-flags", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          key,
          description: `Managed via Gateway Settings (${key})`,
          enabled: true,
          rolloutPercentage: 100,
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    },
    onSuccess: () => {
      setNewFlagKey("");
      queryClient.invalidateQueries({
        queryKey: ["settings", "feature-flags"],
      });
      addToast({
        type: "success",
        title: "Feature Flag Saved",
        message: "Persisted to SQLite gateway_kv_store",
      });
    },
  });

  const toggleKillSwitchMutation = useMutation({
    mutationFn: async (params: { key: string; engaged: boolean }) => {
      const res = await fetch(
        `/api/feature-flags/${encodeURIComponent(params.key)}/kill-switch`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            engaged: params.engaged,
            reason: "Toggled from Settings UI",
          }),
        },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: ["settings", "feature-flags"],
      });
    },
  });

  const maintenanceMutation = useMutation({
    mutationFn: async (params: {
      enabled: boolean;
      deadlineSeconds?: number;
      reason?: string;
    }) => {
      const res = await fetch("/api/system/maintenance", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(params),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["settings", "maintenance"] });
      addToast({
        type: "info",
        title: "Maintenance Mode Updated",
        message: "Gateway lifecycle state updated",
      });
    },
  });

  const evaluateRoutingMutation = useMutation({
    onMutate: () => setRoutingResult(null),
    mutationFn: async () => {
      const res = await fetch("/api/routing/evaluate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          taskType: "coding",
          contextHeadroomPercent: 55,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok)
        throw new Error(
          body.error?.message ?? `Routing preview failed (${res.status})`,
        );
      return body;
    },
    onSuccess: (body) => {
      const data = body?.data ?? body;
      if (
        data?.status === "no_eligible_model" ||
        typeof data?.provider !== "string" ||
        typeof data?.model !== "string"
      ) {
        setRoutingResult("Routing preview found no eligible model.");
        return;
      }
      setRoutingResult(
        `Preview: ${data.provider}/${data.model}. No session was started.`,
      );
    },
  });

  const supportBundleMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch("/api/support/bundle", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ redactSecrets: true }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    },
    onSuccess: (body) => {
      const data = body?.data ?? body;
      setSupportBundleInfo(
        `Bundle ${data?.bundleId ?? "generated"} ready (redacted: true)`,
      );
      addToast({
        type: "success",
        title: "Support Bundle Generated",
        message: "Redacted diagnostic snapshot created",
      });
    },
  });

  const handleSendTestNotification = async () => {
    if (!notificationRecipient.userId) return;
    try {
      await sendTestNotification(notificationRecipient.userId, "in_app");
      addToast({
        type: "success",
        title: "Test Notification Sent",
        message: `Dispatched to recipient '${notificationRecipient.userId}'`,
      });
    } catch {
      addToast({
        type: "error",
        title: "Notification Failed",
        message: "Could not send test notification",
      });
    }
  };

  const components = healthData?.components
    ? Object.entries(healthData.components)
    : [];
  const flagsList = flagsData ?? [];
  const costCapsList = costCapsData ?? [];
  const currentMode = maintenanceData?.mode ?? "normal";

  return (
    <div className="page">
      <div className="grid grid--2">
        <div className="card">
          <div className="card__header">
            <h3>Theme & Notifications</h3>
            <StatusPill tone="muted">{theme}</StatusPill>
          </div>
          <p className="muted">
            Switch between dawn and dusk palettes or verify notification
            delivery.
          </p>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button
              className="primary-button"
              type="button"
              onClick={toggleTheme}
            >
              Toggle theme
            </button>
            <button
              type="button"
              onClick={handleSendTestNotification}
              disabled={sendingTestNotif || !notificationRecipient.userId}
            >
              {sendingTestNotif ? "Sending..." : "Send Test Notification"}
            </button>
          </div>
          {notificationRecipient.error && (
            <p role="alert" className="muted">
              {notificationRecipient.error.message}{" "}
              <button
                type="button"
                onClick={() => void notificationRecipient.refetch()}
              >
                Retry notification access
              </button>
            </p>
          )}
        </div>
        <div className="card">
          <div className="card__header">
            <h3>Mock data mode</h3>
            <StatusPill tone={mockMode ? "positive" : "muted"}>
              {mockMode ? "enabled" : "disabled"}
            </StatusPill>
          </div>
          <p className="muted">
            Keep the UI interactive when the backend is offline.
          </p>
          <button
            className="primary-button"
            type="button"
            onClick={toggleMockMode}
          >
            Toggle mock mode
          </button>
        </div>
      </div>

      {/* Wave 7 Governance Controls: Feature Flags & Maintenance/Drain Mode */}
      <div className="grid grid--2" style={{ marginTop: 16 }}>
        <div className="card">
          <div className="card__header">
            <h3>Feature Flags & Kill Switches</h3>
            <StatusPill tone="positive">{flagsList.length} flags</StatusPill>
          </div>
          <p className="muted">
            Durable SQLite-backed feature flags with instant kill-switch
            override.
          </p>
          <div
            style={{
              display: "flex",
              gap: 8,
              marginBottom: 12,
              alignItems: "center",
            }}
          >
            <input
              type="text"
              value={newFlagKey}
              onChange={(e) => setNewFlagKey(e.target.value)}
              placeholder="flag-key (e.g. fast-ws-compression)"
              aria-label="New feature flag key"
            />
            <button
              type="button"
              className="primary-button"
              disabled={!newFlagKey.trim() || createFlagMutation.isPending}
              onClick={() => createFlagMutation.mutate(newFlagKey.trim())}
            >
              Upsert Flag
            </button>
          </div>
          {flagsList.length > 0 && (
            <div className="table">
              <div className="table__row table__row--header">
                <span>Key</span>
                <span>State</span>
                <span>Kill Switch</span>
              </div>
              {flagsList.map((flag) => (
                <div key={flag.key} className="table__row">
                  <span className="mono">{flag.key}</span>
                  <span>
                    <StatusPill
                      tone={
                        flag.killSwitchEngaged
                          ? "danger"
                          : flag.enabled
                            ? "positive"
                            : "muted"
                      }
                    >
                      {flag.killSwitchEngaged
                        ? "killed"
                        : flag.enabled
                          ? "enabled"
                          : "disabled"}
                    </StatusPill>
                  </span>
                  <span>
                    <button
                      type="button"
                      onClick={() =>
                        toggleKillSwitchMutation.mutate({
                          key: flag.key,
                          engaged: !flag.killSwitchEngaged,
                        })
                      }
                    >
                      {flag.killSwitchEngaged
                        ? "Restore"
                        : "Engage Kill Switch"}
                    </button>
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="card">
          <div className="card__header">
            <h3>Maintenance, Routing & Support Bundle</h3>
            <StatusPill
              tone={currentMode === "normal" ? "positive" : "warning"}
            >
              {currentMode}
            </StatusPill>
          </div>
          <p className="muted">
            Control Gateway drain/maintenance mode, preview model routing for a
            coding task, and export redacted diagnostic bundles.
          </p>
          <div
            style={{
              display: "flex",
              gap: 8,
              flexWrap: "wrap",
              marginBottom: 12,
            }}
          >
            <button
              type="button"
              onClick={() =>
                maintenanceMutation.mutate({
                  enabled: currentMode === "normal",
                  deadlineSeconds: 30,
                  reason: "Operator drain toggle via Settings UI",
                })
              }
            >
              {currentMode === "normal"
                ? "Enter Drain Mode"
                : "Resume Normal Mode"}
            </button>
            <button
              type="button"
              disabled={evaluateRoutingMutation.isPending}
              onClick={() => evaluateRoutingMutation.mutate()}
            >
              Preview model routing
            </button>
            <button
              type="button"
              onClick={() => supportBundleMutation.mutate()}
            >
              Export Support Bundle
            </button>
          </div>
          {routingResult && (
            <p className="mono" role="status">
              {routingResult}
            </p>
          )}
          {evaluateRoutingMutation.error && (
            <p role="alert">
              Routing preview failed: {evaluateRoutingMutation.error.message}
            </p>
          )}
          {supportBundleInfo && <p className="mono">{supportBundleInfo}</p>}
          {costCapsList.length > 0 && (
            <p className="muted">
              Active Cost Caps: {costCapsList.length} workspace policy
              (fallback: {costCapsList[0]?.fallbackModel ?? "haiku"})
            </p>
          )}
        </div>
      </div>

      <SupervisorPanel />
      <WorkspacePolicyBackups />
      <InstanceBackupPanel />
      <div className="card card--wide" style={{ marginTop: 16 }}>
        <div className="card__header">
          <h3>Data retention</h3>
        </div>
        <p className="muted">
          Review real database records in batches before permanently deleting
          them. Policies apply to this gateway instance. Event retention covers
          settled WebSocket replay logs. Sessions, agents, checkpoints, job
          execution records, cost accounting, SSE events and webhook receipts
          stay protected. Retention audit receipts are always preserved.
        </p>
        {retentionPolicyQuery.error && (
          <p role="alert">
            Could not load retention policy:{" "}
            {retentionPolicyQuery.error.message}
          </p>
        )}
        <form
          onSubmit={(event) => {
            event.preventDefault();
            saveRetentionMutation.mutate(retentionPolicy);
          }}
        >
          <fieldset
            disabled={mockMode || retentionBusy || !retentionPolicyQuery.data}
          >
            <legend>Retention policy</legend>
            <label>
              Job log retention (days)
              <input
                type="number"
                min={1}
                max={3650}
                required
                value={retentionPolicy.jobLogTtlDays}
                onChange={(event) =>
                  updateRetentionDraft({
                    jobLogTtlDays: Number(event.target.value),
                  })
                }
              />
            </label>
            <label>
              WebSocket replay retention (days)
              <input
                type="number"
                min={1}
                max={3650}
                required
                value={retentionPolicy.eventLogTtlDays}
                onChange={(event) =>
                  updateRetentionDraft({
                    eventLogTtlDays: Number(event.target.value),
                  })
                }
              />
            </label>
            <label>
              Audit log retention (days)
              <input
                type="number"
                min={30}
                max={3650}
                required
                value={retentionPolicy.auditEventTtlDays}
                onChange={(event) =>
                  updateRetentionDraft({
                    auditEventTtlDays: Number(event.target.value),
                  })
                }
              />
            </label>
            <label>
              <input
                type="checkbox"
                checked={retentionPolicy.allowAuditPurge}
                onChange={(event) =>
                  updateRetentionDraft({
                    allowAuditPurge: event.target.checked,
                  })
                }
              />
              Allow deletion of expired audit records, including security events
            </label>
            <button type="submit" disabled={!retentionDirty}>
              Save retention policy
            </button>
          </fieldset>
        </form>
        {saveRetentionMutation.error && (
          <p role="alert">
            Retention policy could not be saved:{" "}
            {saveRetentionMutation.error.message}
          </p>
        )}
        {retentionDirty && (
          <p>Save policy changes before previewing a purge.</p>
        )}
        {previewRetentionMutation.error && (
          <p role="alert">
            Retention preview failed: {previewRetentionMutation.error.message}
          </p>
        )}
        <button
          type="button"
          disabled={
            retentionBusy ||
            mockMode ||
            retentionDirty ||
            !retentionPolicyQuery.data
          }
          onClick={() => {
            setRetentionConfirmed(false);
            previewRetentionMutation.reset();
            purgeRetentionMutation.reset();
            previewRetentionMutation.mutate();
          }}
        >
          {previewRetentionMutation.isPending
            ? "Reading database..."
            : "Preview database retention"}
        </button>
        {previewRetentionMutation.data && (
          <div>
            <output>
              Preview: {previewRetentionMutation.data.markedCount} database
              records selected. This preview expires at{" "}
              {new Date(
                previewRetentionMutation.data.expiresAt,
              ).toLocaleString()}
              .
            </output>
            <table>
              <thead>
                <tr>
                  <th>Record type</th>
                  <th>Selected</th>
                  <th>Eligible</th>
                  <th>Expired but protected</th>
                </tr>
              </thead>
              <tbody>
                {(
                  [
                    ["job_logs", "Job logs"],
                    ["event_logs", "Settled WebSocket replay logs"],
                    ["audit_events", "Audit logs"],
                  ] as const
                ).map(([category, label]) => (
                  <tr key={category}>
                    <th scope="row">{label}</th>
                    <td>
                      {previewRetentionMutation.data.markedCounts[category]}
                    </td>
                    <td>
                      {previewRetentionMutation.data.eligibleCounts[category]}
                    </td>
                    <td>
                      {previewRetentionMutation.data.protectedCounts[category]}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {previewRetentionMutation.data.moreAvailable && (
              <p>
                More records are eligible. Each preview selects at most{" "}
                {previewRetentionMutation.data.batchLimit} records; review
                another batch after this one.
              </p>
            )}
            <p>
              Active jobs and unfinished captures are protected. If the policy
              or selected records change, the purge is rejected and a new
              preview is required.
            </p>
            <label>
              <input
                type="checkbox"
                checked={retentionConfirmed}
                disabled={
                  mockMode ||
                  retentionBusy ||
                  !!purgeRetentionMutation.data ||
                  previewRetentionMutation.data.markedCount === 0
                }
                onChange={(event) =>
                  setRetentionConfirmed(event.target.checked)
                }
              />
              I reviewed this batch and want to permanently delete these
              records.
            </label>
            <button
              type="button"
              disabled={
                mockMode ||
                retentionBusy ||
                !retentionConfirmed ||
                !!purgeRetentionMutation.data ||
                previewRetentionMutation.data.markedCount === 0
              }
              onClick={() => {
                const preview = previewRetentionMutation.data;
                if (preview && retentionConfirmed)
                  purgeRetentionMutation.mutate(preview.id);
              }}
            >
              {purgeRetentionMutation.isPending
                ? "Purging reviewed records..."
                : "Purge reviewed batch"}
            </button>
          </div>
        )}
        {purgeRetentionMutation.error && (
          <p role="alert">
            Retention purge failed: {purgeRetentionMutation.error.message}
          </p>
        )}
        {purgeRetentionMutation.data && (
          <output>
            Purged {purgeRetentionMutation.data.purgedCount} database records.
            Audit receipt: {purgeRetentionMutation.data.auditReceiptId}.
          </output>
        )}
      </div>

      {/* Wave 10 Security, RBAC, Secrets, Retry Profiles & Alert Channels */}
      {governanceData && (
        <div className="card card--wide" style={{ marginTop: 16 }}>
          <div className="card__header">
            <h3>Config, RBAC, Secrets, Retry Profiles & Alert Channels</h3>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <StatusPill tone="info">
                Config Versions: {governanceData.configVersionCount}
              </StatusPill>
              <StatusPill tone="positive">
                RBAC Roles: {governanceData.rbacRolesCount}
              </StatusPill>
              <StatusPill tone="positive">
                Secrets Providers: {governanceData.secretProvidersCount}
              </StatusPill>
              <StatusPill tone="info">
                Retry Profiles: {governanceData.retryProfilesCount}
              </StatusPill>
              <StatusPill tone="info">
                Alert Channels: {governanceData.alertChannelsCount}
              </StatusPill>
            </div>
          </div>
          <p className="muted">
            Connected to runtime config (/api/config), role-based access control
            (/api/rbac/roles), secret references (/api/secrets/providers), smart
            retry profiles (/api/retry-profiles), and external alert channels
            (/api/alert-channels).
          </p>
          <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
            <button
              type="button"
              disabled={rotateSecretMutation.isPending}
              onClick={() => rotateSecretMutation.mutate("GATEWAY_ADMIN_KEY")}
            >
              {rotateSecretMutation.isPending
                ? "Rotating..."
                : "Rotate GATEWAY_ADMIN_KEY Audit Ref"}
            </button>
          </div>
        </div>
      )}

      <div className="card card--wide" style={{ marginTop: 16 }}>
        <div className="card__header">
          <h3>Workspace signals & Subsystem Health</h3>
          <StatusPill
            tone={
              healthData?.status === "healthy"
                ? "positive"
                : mockMode
                  ? "muted"
                  : "warning"
            }
          >
            {healthData?.status ?? (mockMode ? "mock mode" : "checking")}
          </StatusPill>
        </div>
        {components.length > 0 ? (
          <div className="table">
            <div className="table__row table__row--header">
              <span>Subsystem</span>
              <span>Status</span>
              <span>Details</span>
            </div>
            {components.map(([name, info]) => (
              <div key={name} className="table__row">
                <span className="mono">{name}</span>
                <span>
                  <StatusPill
                    tone={
                      info.status === "healthy"
                        ? "positive"
                        : info.status === "degraded"
                          ? "warning"
                          : "danger"
                    }
                  >
                    {info.status}
                  </StatusPill>
                </span>
                <span className="muted">{info.message ?? "Operational"}</span>
              </div>
            ))}
          </div>
        ) : (
          <p className="muted">
            Connected to Flywheel Gateway telemetry (SQLite WAL, WebSocket Hub,
            SDK/ACP/Tmux/NTM drivers, and Dicklesworthstone tool suite).
          </p>
        )}
      </div>
    </div>
  );
}
