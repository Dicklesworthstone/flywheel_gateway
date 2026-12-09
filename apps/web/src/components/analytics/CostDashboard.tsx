/**
 * CostDashboard - Main cost analytics dashboard component.
 *
 * Provides comprehensive cost visibility with:
 * - Summary metrics cards
 * - Budget gauges
 * - Cost trends
 * - Breakdown by dimension
 * - 30-day forecasts
 * - Optimization recommendations
 */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useUiStore } from "../../stores/ui";
import { StatusPill } from "../ui/StatusPill";
import { BudgetGauge } from "./BudgetGauge";
import { CostBreakdownChart } from "./CostBreakdownChart";
import { CostForecastChart } from "./CostForecastChart";
import { CostTrendChart } from "./CostTrendChart";
import { OptimizationRecommendations } from "./OptimizationRecommendations";
import "./CostDashboard.css";

// API types matching backend responses
interface CostSummary {
  totalCostUnits: number;
  formattedTotalCost: string;
  formattedAvgCost: string;
  totalTokens: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  requestCount: number;
  successCount: number;
  failureCount: number;
  avgCostPerRequest: number;
}

interface BudgetStatus {
  budgetId: string;
  budgetName: string;
  period?: "daily" | "weekly" | "monthly" | "yearly";
  amountUnits?: number;
  baseAmountUnits?: number;
  rolloverUnits?: number;
  effectiveAmountUnits?: number;
  rollover?: boolean;
  formattedBase?: string;
  formattedRollover?: string;
  formattedBudget?: string;
  periodStart: string;
  periodEnd: string;
  usedUnits: number;
  usedPercent: number;
  remainingUnits: number;
  formattedUsed: string;
  formattedRemaining: string;
  burnRateUnitsPerDay: number;
  projectedExceed: boolean;
  daysUntilExhausted?: number;
  status: string;
}

interface CostCapEntry {
  workspaceId: string;
  period: "daily" | "weekly" | "monthly";
  softCapUsd: number;
  hardCapUsd: number;
  currentSpendUsd: number;
  safetyFloorEssentialAgents: number;
  anomalySpikeMultiplier: number;
  baselineHourlyUsd: number;
  suppressKnownEventTypes: string[];
  downgradeModel?: {
    provider: "anthropic" | "openai" | "google" | "local";
    model: string;
  };
  actions: {
    onSoftCap: "notify" | "downgrade" | "throttle";
    onHardCap: "pause" | "queue" | "downgrade";
  };
}

interface EditableBudget {
  id: string;
  name: string;
  projectId?: string;
  organizationId?: string;
  period: "daily" | "weekly" | "monthly" | "yearly";
  amountUnits: number;
  alertThresholds: number[];
  actionOnExceed: "alert" | "throttle" | "block";
  rollover: boolean;
  enabled: boolean;
  effectiveDate: string;
  expiresAt?: string;
}

interface CostCapReport {
  workspaceId: string;
  currentSpendUsd: number;
  policy: CostCapEntry | null;
  activeOverride: {
    id: string;
    additionalBudgetUsd: number;
    expiresAt: string;
    reason: string;
    actor: string;
  } | null;
}

interface TrendDataPoint {
  date: string;
  costUnits: number;
  formattedCost: string;
  requestCount: number;
}

interface BreakdownItem {
  key: string;
  label: string;
  totalCostUnits: number;
  percentageOfTotal: number;
  formattedCost: string;
  requestCount: number;
  trend?: "up" | "down" | "stable";
  trendPercent?: number;
}

interface CostBreakdown {
  dimension: string;
  totalCostUnits: number;
  formattedTotalCost: string;
  items: BreakdownItem[];
}

interface DailyForecast {
  date: string;
  predictedCostUnits: number;
  formattedPredicted: string;
  lowerBoundUnits: number;
  upperBoundUnits: number;
  confidence: number;
}

interface Forecast {
  id: string;
  forecastDate: string;
  horizonDays: number;
  totalForecastUnits: number;
  formattedForecast: string;
  confidence95: { lower: number; upper: number };
  methodology: string;
  trendDirection: "up" | "down" | "stable";
  trendStrength: number;
  seasonalityDetected?: boolean;
  accuracyMetrics?: { mape?: number; rmse?: number };
  dailyForecasts: DailyForecast[];
}

interface Recommendation {
  id: string;
  category:
    | "model_optimization"
    | "caching"
    | "batching"
    | "context_optimization"
    | "consolidation"
    | "scheduling"
    | "rate_limiting";
  title: string;
  description: string;
  estimatedSavingsUnits: number;
  formattedSavings: string;
  savingsPercent: number;
  confidence: number;
  risk: "low" | "medium" | "high";
  status: "pending" | "in_progress" | "implemented" | "rejected" | "failed";
  priority: number;
  implementation?: string;
}

interface OptimizationSummary {
  totalRecommendations: number;
  totalPotentialSavingsUnits: number;
  formattedPotentialSavings: string;
  implementedSavingsUnits: number;
  formattedImplementedSavings: string;
  topRecommendations: Recommendation[];
}

type BreakdownDimension = "model" | "agent" | "provider" | "project";

// API helper
const API_BASE = "/api/cost-analytics";

async function fetchJSON<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const data = await response.json();
  if (!response.ok) {
    throw new Error(
      data.error?.message ?? `Request failed (${response.status})`,
    );
  }
  return data && typeof data === "object" && Object.hasOwn(data, "data")
    ? data.data
    : data;
}

function extractList<T>(val: T[] | { items?: T[]; caps?: T[] } | null): T[] {
  if (!val) return [];
  if (Array.isArray(val)) return val;
  if (Array.isArray(val.items)) return val.items;
  if (Array.isArray(val.caps)) return val.caps;
  return [];
}

/** Convert decimal dollars without rounding away the accounting precision. */
function dollarUnits(value: string): number {
  const text = value.trim();
  if (text.length > 40 || !/^\d+(?:\.\d{1,5})?$/.test(text)) {
    throw new Error(
      "Enter a positive USD amount with at most five decimal places.",
    );
  }
  const [whole = "0", fraction = ""] = text.split(".");
  const units = BigInt(whole) * 100_000n + BigInt(fraction.padEnd(5, "0"));
  if (units <= 0n || units > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(
      "The USD amount must be positive and within the supported accounting range.",
    );
  }
  return Number(units);
}

function dollarInput(units: number): string {
  const value = BigInt(units);
  const fraction = String(value % 100_000n)
    .padStart(5, "0")
    .replace(/0+$/, "");
  return `${value / 100_000n}${fraction ? `.${fraction}` : ""}`;
}

function dollarAmount(value: string): number {
  const units = dollarUnits(value);
  const amount = units / 100_000;
  if (dollarUnits(amount.toFixed(5)) !== units) {
    throw new Error(
      "This USD amount is too large to preserve its accounting precision.",
    );
  }
  return amount;
}

function money(value: number): string {
  return value.toLocaleString(undefined, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 5,
  });
}

function newBudgetDraft() {
  return {
    name: "",
    projectId: "",
    amount: "",
    period: "monthly" as EditableBudget["period"],
    thresholds: "50, 75, 90, 100",
    action: "alert" as EditableBudget["actionOnExceed"],
    rollover: false,
    enabled: true,
  };
}

function newCapDraft() {
  return {
    workspaceId: "",
    period: "daily" as CostCapEntry["period"],
    soft: "",
    hard: "",
    softAction: "notify" as CostCapEntry["actions"]["onSoftCap"],
    hardAction: "pause" as CostCapEntry["actions"]["onHardCap"],
    provider: "openai" as NonNullable<
      CostCapEntry["downgradeModel"]
    >["provider"],
    model: "gpt-4.1-mini",
  };
}

async function readBudgets(signal?: AbortSignal): Promise<EditableBudget[]> {
  const rows = await fetchJSON<EditableBudget[]>(
    `${API_BASE}/budgets`,
    signal ? { signal } : undefined,
  );
  if (
    !Array.isArray(rows) ||
    rows.some(
      (row) =>
        typeof row.id !== "string" ||
        typeof row.name !== "string" ||
        !Number.isSafeInteger(row.amountUnits) ||
        row.amountUnits <= 0 ||
        !Array.isArray(row.alertThresholds),
    )
  )
    throw new Error("The gateway returned invalid budget settings.");
  return rows;
}

async function readCaps(signal?: AbortSignal): Promise<CostCapEntry[]> {
  const rows = await fetchJSON<CostCapEntry[]>(
    "/api/cost-caps",
    signal ? { signal } : undefined,
  );
  if (
    !Array.isArray(rows) ||
    rows.some(
      (row) =>
        typeof row.workspaceId !== "string" ||
        !Number.isFinite(row.softCapUsd) ||
        !Number.isFinite(row.hardCapUsd) ||
        !Number.isFinite(row.currentSpendUsd) ||
        !row.actions ||
        !Array.isArray(row.suppressKnownEventTypes),
    )
  )
    throw new Error("The gateway returned invalid workspace cost caps.");
  return rows;
}

function jsonRequest(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

/** Controls use the same persisted policies that gate actual agent admission. */
export function CostControls({ onChange }: { onChange?: () => void }) {
  const queryClient = useQueryClient();
  const mockMode = useUiStore((state) => state.mockMode);
  const [budgetId, setBudgetId] = useState("");
  const [budgetDraft, setBudgetDraft] = useState(newBudgetDraft);
  const [capWorkspace, setCapWorkspace] = useState("");
  const [capDraft, setCapDraft] = useState(newCapDraft);
  const [overrideDraft, setOverrideDraft] = useState({
    amount: "",
    minutes: "60",
    reason: "",
  });
  const [savedMessage, setSavedMessage] = useState("");
  const budgetsQuery = useQuery({
    queryKey: ["cost-controls", "budgets", mockMode],
    enabled: !mockMode,
    retry: false,
    queryFn: ({ signal }) => readBudgets(signal),
  });
  const capsQuery = useQuery({
    queryKey: ["cost-controls", "caps", mockMode],
    enabled: !mockMode,
    retry: false,
    queryFn: ({ signal }) => readCaps(signal),
  });
  const reportQuery = useQuery({
    queryKey: ["cost-controls", "report", capWorkspace, mockMode],
    enabled: !mockMode && Boolean(capWorkspace),
    retry: false,
    refetchInterval: 10_000,
    queryFn: ({ signal }) =>
      fetchJSON<CostCapReport>(
        `/api/cost-caps/${encodeURIComponent(capWorkspace)}/report`,
        { signal },
      ),
  });
  const budgets = budgetsQuery.data ?? [];
  const caps = capsQuery.data ?? [];
  const selectedBudget = budgets.find((row) => row.id === budgetId);
  const report =
    reportQuery.data?.workspaceId === capWorkspace
      ? reportQuery.data
      : undefined;

  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: ["cost-controls"] });
    await queryClient.invalidateQueries({
      queryKey: ["settings", "cost-caps"],
    });
    onChange?.();
  };
  const saveBudget = useMutation({
    retry: false,
    mutationFn: async () => {
      if (mockMode)
        throw new Error("Turn off demo mode to change cost controls.");
      const name = budgetDraft.name.trim();
      if (!name || name.length > 100)
        throw new Error("Enter a budget name of 1–100 characters.");
      const thresholds = budgetDraft.thresholds
        .split(",")
        .map((value) => Number(value.trim()));
      if (
        !budgetDraft.thresholds.trim() ||
        budgetDraft.thresholds.split(",").some((value) => !value.trim()) ||
        thresholds.some(
          (value) => !Number.isFinite(value) || value < 0 || value > 100,
        )
      ) {
        throw new Error(
          "Alert thresholds must be comma-separated percentages from 0 through 100.",
        );
      }
      const body = {
        name,
        period: budgetDraft.period,
        amountUnits: dollarUnits(budgetDraft.amount),
        alertThresholds: [...new Set(thresholds)].sort((a, b) => a - b),
        actionOnExceed: budgetDraft.action,
        rollover: budgetDraft.rollover,
        enabled: budgetDraft.enabled,
        ...(!budgetId &&
          budgetDraft.projectId.trim() && {
            projectId: budgetDraft.projectId.trim(),
          }),
      };
      return fetchJSON<{ id: string }>(
        `${API_BASE}/budgets${budgetId ? `/${encodeURIComponent(budgetId)}` : ""}`,
        jsonRequest(budgetId ? "PUT" : "POST", body),
      );
    },
    onSuccess: async (saved) => {
      setBudgetId(saved.id);
      setSavedMessage("Budget saved.");
      await refresh();
    },
  });
  const saveCap = useMutation({
    retry: false,
    mutationFn: async () => {
      if (mockMode)
        throw new Error("Turn off demo mode to change cost controls.");
      const workspaceId = capDraft.workspaceId.trim();
      if (!workspaceId)
        throw new Error(
          "Enter the exact workspace ID used by your agent sessions.",
        );
      const softCapUsd = dollarAmount(capDraft.soft);
      const hardCapUsd = dollarAmount(capDraft.hard);
      if (hardCapUsd < softCapUsd)
        throw new Error("The hard cap must be at least the soft cap.");
      // Reload advanced fields before saving; this editor never resets settings it does not expose.
      const existing = (await readCaps()).find(
        (row) => row.workspaceId === workspaceId,
      );
      if (!capWorkspace && existing)
        throw new Error(
          "This workspace already has a cap. Select it to edit its existing policy.",
        );
      const needsModel =
        capDraft.softAction === "downgrade" ||
        capDraft.hardAction === "downgrade";
      if (needsModel && !capDraft.model.trim())
        throw new Error("Choose a downgrade model for this policy.");
      if (needsModel && capDraft.provider === "local")
        throw new Error(
          "Choose Anthropic, OpenAI, or Google for agent admission. Local downgrade targets are not supported.",
        );
      return fetchJSON<CostCapEntry>(
        "/api/cost-caps",
        jsonRequest("PUT", {
          workspaceId,
          period: capDraft.period,
          softCapUsd,
          hardCapUsd,
          actions: {
            onSoftCap: capDraft.softAction,
            onHardCap: capDraft.hardAction,
          },
          safetyFloorEssentialAgents: existing?.safetyFloorEssentialAgents ?? 1,
          anomalySpikeMultiplier: existing?.anomalySpikeMultiplier ?? 2.5,
          baselineHourlyUsd: existing?.baselineHourlyUsd ?? 5,
          suppressKnownEventTypes: existing?.suppressKnownEventTypes ?? [],
          ...(needsModel
            ? {
                downgradeModel: {
                  provider: capDraft.provider,
                  model: capDraft.model.trim(),
                },
              }
            : existing?.downgradeModel
              ? { downgradeModel: existing.downgradeModel }
              : {}),
        }),
      );
    },
    onSuccess: async (saved) => {
      setCapWorkspace(saved.workspaceId);
      setSavedMessage(`Cost cap saved for ${saved.workspaceId}.`);
      await refresh();
    },
  });
  const grantOverride = useMutation({
    retry: false,
    mutationFn: async () => {
      if (mockMode)
        throw new Error("Turn off demo mode to change cost controls.");
      if (!capWorkspace || !report?.policy)
        throw new Error(
          "Select a saved workspace policy before granting an override.",
        );
      const minutes = Number(overrideDraft.minutes);
      if (
        !/^\d+$/.test(overrideDraft.minutes) ||
        !Number.isSafeInteger(minutes) ||
        minutes < 1 ||
        minutes > 10_080
      )
        throw new Error("Override duration must be 1–10,080 whole minutes.");
      const reason = overrideDraft.reason.trim();
      if (!reason || reason.length > 500)
        throw new Error("Explain the override in 1–500 characters.");
      return fetchJSON(
        "/api/cost-caps/override",
        jsonRequest("POST", {
          workspaceId: capWorkspace,
          additionalBudgetUsd: dollarAmount(overrideDraft.amount),
          expiresInMinutes: minutes,
          reason,
        }),
      );
    },
    onSuccess: async () => {
      setSavedMessage(
        "Temporary allowance granted. Other budgets and cost policies still apply.",
      );
      setOverrideDraft({ amount: "", minutes: "60", reason: "" });
      await refresh();
    },
  });
  const writing =
    saveBudget.isPending || saveCap.isPending || grantOverride.isPending;

  function selectBudget(id: string) {
    setBudgetId(id);
    saveBudget.reset();
    setSavedMessage("");
    const budget = budgets.find((row) => row.id === id);
    setBudgetDraft(
      budget
        ? {
            name: budget.name,
            projectId: budget.projectId ?? "",
            amount: dollarInput(budget.amountUnits),
            period: budget.period,
            thresholds: budget.alertThresholds.join(", "),
            action: budget.actionOnExceed,
            rollover: budget.rollover,
            enabled: budget.enabled,
          }
        : newBudgetDraft(),
    );
  }
  function selectCap(workspaceId: string) {
    setCapWorkspace(workspaceId);
    saveCap.reset();
    grantOverride.reset();
    setSavedMessage("");
    setOverrideDraft({ amount: "", minutes: "60", reason: "" });
    const cap = caps.find((row) => row.workspaceId === workspaceId);
    setCapDraft(
      cap
        ? {
            workspaceId,
            period: cap.period,
            soft: String(cap.softCapUsd),
            hard: String(cap.hardCapUsd),
            softAction: cap.actions.onSoftCap,
            hardAction: cap.actions.onHardCap,
            provider: cap.downgradeModel?.provider ?? "openai",
            model: cap.downgradeModel?.model ?? "gpt-4.1-mini",
          }
        : newCapDraft(),
    );
  }

  return (
    <section className="card cost-controls" aria-label="Cost controls">
      <div className="card__header">
        <h2>Cost controls</h2>
        <button
          type="button"
          disabled={
            mockMode ||
            writing ||
            budgetsQuery.isFetching ||
            capsQuery.isFetching
          }
          onClick={() => void refresh()}
        >
          Refresh controls
        </button>
      </div>
      <p>
        Set budgets and workspace caps for new agent work. Use the same
        workspace ID as your sessions; leaving a budget workspace blank creates
        a global budget.
      </p>
      {mockMode && (
        <output>
          Turn off demo mode to load and change live cost controls.
        </output>
      )}
      {savedMessage && <output>{savedMessage}</output>}
      {(budgetsQuery.isFetching || capsQuery.isFetching) && !mockMode && (
        <output>Loading cost controls…</output>
      )}
      <div className="cost-controls__grid">
        <form
          aria-label="Budget settings"
          onSubmit={(event) => {
            event.preventDefault();
            setSavedMessage("");
            saveBudget.mutate();
          }}
        >
          <h3>Budgets</h3>
          {budgetsQuery.error && (
            <p role="alert">
              Could not load budgets: {budgetsQuery.error.message}
            </p>
          )}
          <fieldset
            disabled={
              mockMode ||
              writing ||
              budgetsQuery.isPending ||
              budgetsQuery.isError
            }
          >
            <label>
              Budget to edit
              <select
                value={budgetId}
                onChange={(event) => selectBudget(event.target.value)}
              >
                <option value="">Create new budget</option>
                {budgets.map((budget) => (
                  <option key={budget.id} value={budget.id}>
                    {budget.name} · {money(budget.amountUnits / 100_000)} /{" "}
                    {budget.period}
                    {budget.enabled ? "" : " · disabled"}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Budget name
              <input
                value={budgetDraft.name}
                maxLength={100}
                onChange={(event) =>
                  setBudgetDraft({ ...budgetDraft, name: event.target.value })
                }
              />
            </label>
            <label>
              Budget workspace ID
              <input
                value={budgetDraft.projectId}
                disabled={Boolean(budgetId)}
                placeholder="Blank for all workspaces"
                onChange={(event) =>
                  setBudgetDraft({
                    ...budgetDraft,
                    projectId: event.target.value,
                  })
                }
              />
            </label>
            {selectedBudget?.organizationId && (
              <p>Organization scope: {selectedBudget.organizationId}</p>
            )}
            {budgetId && (
              <p className="muted">
                The existing scope and effective dates are preserved. Create a
                new budget for a different scope.
              </p>
            )}
            <label>
              Budget amount (USD)
              <input
                inputMode="decimal"
                value={budgetDraft.amount}
                onChange={(event) =>
                  setBudgetDraft({ ...budgetDraft, amount: event.target.value })
                }
              />
            </label>
            <label>
              Budget period
              <select
                value={budgetDraft.period}
                onChange={(event) =>
                  setBudgetDraft({
                    ...budgetDraft,
                    period: event.target.value as EditableBudget["period"],
                  })
                }
              >
                {(["daily", "weekly", "monthly", "yearly"] as const).map(
                  (period) => (
                    <option key={period} value={period}>
                      {period}
                    </option>
                  ),
                )}
              </select>
            </label>
            <label>
              Budget alert thresholds (%)
              <input
                value={budgetDraft.thresholds}
                onChange={(event) =>
                  setBudgetDraft({
                    ...budgetDraft,
                    thresholds: event.target.value,
                  })
                }
              />
            </label>
            <label>
              Budget action at limit
              <select
                value={budgetDraft.action}
                onChange={(event) =>
                  setBudgetDraft({
                    ...budgetDraft,
                    action: event.target
                      .value as EditableBudget["actionOnExceed"],
                  })
                }
              >
                <option value="alert">Alert</option>
                <option value="throttle">Throttle new work</option>
                <option value="block">Block new work</option>
              </select>
            </label>
            <label className="cost-controls__check">
              <input
                type="checkbox"
                checked={budgetDraft.rollover}
                aria-describedby="budget-rollover-help"
                onChange={(event) =>
                  setBudgetDraft({
                    ...budgetDraft,
                    rollover: event.target.checked,
                  })
                }
              />
              Carry unused allowance forward
            </label>
            <p id="budget-rollover-help" className="muted">
              Unused allowance accumulates at each UTC period boundary. Excess
              spending uses available carry without borrowing from future
              periods. Changing the amount, period, scope, dates, enabled state,
              or this option resets carry; spending in the current period still
              counts.
            </p>
            <label className="cost-controls__check">
              <input
                type="checkbox"
                checked={budgetDraft.enabled}
                onChange={(event) =>
                  setBudgetDraft({
                    ...budgetDraft,
                    enabled: event.target.checked,
                  })
                }
              />
              Budget enabled
            </label>
            <button type="submit">
              {saveBudget.isPending ? "Saving budget…" : "Save budget"}
            </button>
          </fieldset>
          {saveBudget.error && (
            <p role="alert">Budget was not saved: {saveBudget.error.message}</p>
          )}
        </form>
        <div>
          <form
            aria-label="Workspace cap settings"
            onSubmit={(event) => {
              event.preventDefault();
              setSavedMessage("");
              saveCap.mutate();
            }}
          >
            <h3>Workspace spending caps</h3>
            {capsQuery.error && (
              <p role="alert">
                Could not load workspace caps: {capsQuery.error.message}
              </p>
            )}
            <fieldset
              disabled={
                mockMode || writing || capsQuery.isPending || capsQuery.isError
              }
            >
              <label>
                Workspace cap to edit
                <select
                  value={capWorkspace}
                  onChange={(event) => selectCap(event.target.value)}
                >
                  <option value="">Create workspace cap</option>
                  {caps.map((cap) => (
                    <option key={cap.workspaceId} value={cap.workspaceId}>
                      {cap.workspaceId} · {money(cap.currentSpendUsd)} /{" "}
                      {money(cap.hardCapUsd)} {cap.period}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Cap workspace ID
                <input
                  value={capDraft.workspaceId}
                  disabled={Boolean(capWorkspace)}
                  onChange={(event) =>
                    setCapDraft({
                      ...capDraft,
                      workspaceId: event.target.value,
                    })
                  }
                />
              </label>
              <label>
                Cap period
                <select
                  value={capDraft.period}
                  onChange={(event) =>
                    setCapDraft({
                      ...capDraft,
                      period: event.target.value as CostCapEntry["period"],
                    })
                  }
                >
                  {(["daily", "weekly", "monthly"] as const).map((period) => (
                    <option key={period} value={period}>
                      {period}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Soft cap (USD)
                <input
                  inputMode="decimal"
                  value={capDraft.soft}
                  onChange={(event) =>
                    setCapDraft({ ...capDraft, soft: event.target.value })
                  }
                />
              </label>
              <label>
                Hard cap (USD)
                <input
                  inputMode="decimal"
                  value={capDraft.hard}
                  onChange={(event) =>
                    setCapDraft({ ...capDraft, hard: event.target.value })
                  }
                />
              </label>
              <label>
                At soft cap
                <select
                  value={capDraft.softAction}
                  onChange={(event) =>
                    setCapDraft({
                      ...capDraft,
                      softAction: event.target
                        .value as CostCapEntry["actions"]["onSoftCap"],
                    })
                  }
                >
                  <option value="notify">Notify</option>
                  <option value="throttle">Throttle admission</option>
                  <option value="downgrade">Use a cheaper model</option>
                </select>
              </label>
              <label>
                At hard cap
                <select
                  value={capDraft.hardAction}
                  onChange={(event) =>
                    setCapDraft({
                      ...capDraft,
                      hardAction: event.target
                        .value as CostCapEntry["actions"]["onHardCap"],
                    })
                  }
                >
                  <option value="pause">Pause admission</option>
                  <option value="queue">Defer admission</option>
                  <option value="downgrade">Use a cheaper model</option>
                </select>
              </label>
              {(capDraft.softAction === "downgrade" ||
                capDraft.hardAction === "downgrade") && (
                <>
                  <label>
                    Downgrade provider
                    <select
                      value={capDraft.provider}
                      onChange={(event) =>
                        setCapDraft({
                          ...capDraft,
                          provider: event.target
                            .value as typeof capDraft.provider,
                        })
                      }
                    >
                      <option value="anthropic">Anthropic</option>
                      <option value="openai">OpenAI</option>
                      <option value="google">Google</option>
                      {capDraft.provider === "local" && (
                        <option value="local" disabled>
                          Local (unsupported)
                        </option>
                      )}
                    </select>
                  </label>
                  <label>
                    Downgrade model
                    <input
                      value={capDraft.model}
                      onChange={(event) =>
                        setCapDraft({ ...capDraft, model: event.target.value })
                      }
                    />
                  </label>
                  <p className="muted">
                    The selected model needs a rate card and an available
                    driver. Existing sessions may require a new session to use
                    it.
                  </p>
                </>
              )}
              <button type="submit">
                {saveCap.isPending ? "Saving cap…" : "Save workspace cap"}
              </button>
            </fieldset>
            {saveCap.error && (
              <p role="alert">
                Workspace cap was not saved: {saveCap.error.message}
              </p>
            )}
          </form>
          {capWorkspace && (
            <form
              aria-label="Temporary cost allowance"
              onSubmit={(event) => {
                event.preventDefault();
                setSavedMessage("");
                grantOverride.mutate();
              }}
            >
              <h3>Temporary allowance for {capWorkspace}</h3>
              {reportQuery.error && (
                <p role="alert">
                  Could not load the current allowance:{" "}
                  {reportQuery.error.message}
                </p>
              )}
              {report?.policy && (
                <p>
                  Current period: {money(report.currentSpendUsd)} spent; hard
                  cap {money(report.policy.hardCapUsd)}.
                </p>
              )}
              {report?.activeOverride && (
                <output>
                  Active allowance: +
                  {money(report.activeOverride.additionalBudgetUsd)}, expires{" "}
                  {new Date(report.activeOverride.expiresAt).toLocaleString()}.
                  Reason: {report.activeOverride.reason}. Granted by{" "}
                  {report.activeOverride.actor}.
                </output>
              )}
              <p>
                A new allowance replaces any active allowance for this
                workspace. It increases the hard cap until expiry; other budgets
                and model policies continue to apply.
              </p>
              <fieldset
                disabled={
                  mockMode || writing || !report?.policy || reportQuery.isError
                }
              >
                <label>
                  Additional allowance (USD)
                  <input
                    inputMode="decimal"
                    value={overrideDraft.amount}
                    onChange={(event) =>
                      setOverrideDraft({
                        ...overrideDraft,
                        amount: event.target.value,
                      })
                    }
                  />
                </label>
                <label>
                  Allowance duration (minutes)
                  <input
                    inputMode="numeric"
                    value={overrideDraft.minutes}
                    onChange={(event) =>
                      setOverrideDraft({
                        ...overrideDraft,
                        minutes: event.target.value,
                      })
                    }
                  />
                </label>
                <label>
                  Allowance reason
                  <textarea
                    value={overrideDraft.reason}
                    maxLength={500}
                    onChange={(event) =>
                      setOverrideDraft({
                        ...overrideDraft,
                        reason: event.target.value,
                      })
                    }
                  />
                </label>
                <button type="submit">
                  {grantOverride.isPending
                    ? "Granting allowance…"
                    : "Grant temporary allowance"}
                </button>
              </fieldset>
              {grantOverride.error && (
                <p role="alert">
                  Allowance was not granted: {grantOverride.error.message}
                </p>
              )}
            </form>
          )}
        </div>
      </div>
    </section>
  );
}

export function CostDashboard() {
  const [revision, setRevision] = useState(0);
  return (
    <div className="cost-dashboard">
      <CostControls onChange={() => setRevision((current) => current + 1)} />
      <CostAnalyticsOverview key={revision} />
    </div>
  );
}

function CostAnalyticsOverview() {
  // State for all data
  const [summary, setSummary] = useState<CostSummary | null>(null);
  const [budgetStatuses, setBudgetStatuses] = useState<BudgetStatus[]>([]);
  const [trendData, setTrendData] = useState<TrendDataPoint[]>([]);
  const [dimension, setDimension] = useState<BreakdownDimension>("model");
  const [breakdown, setBreakdown] = useState<CostBreakdown | null>(null);
  const [forecast, setForecast] = useState<Forecast | null>(null);
  const [recommendations, setRecommendations] = useState<Recommendation[]>([]);
  const [optimizationSummary, setOptimizationSummary] =
    useState<OptimizationSummary | null>(null);

  // Loading and error states
  const [loading, setLoading] = useState(true);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Fetch all data
  useEffect(() => {
    async function fetchData() {
      setLoading(true);
      setError(null);

      // Fetch all data in parallel; settle each request so we can show partial data when possible.
      const results = await Promise.allSettled([
        fetchJSON<CostSummary>(`${API_BASE}/summary`),
        fetchJSON<BudgetStatus[] | { items: BudgetStatus[] }>(
          `${API_BASE}/budget-statuses`,
        ),
        fetchJSON<TrendDataPoint[] | { items: TrendDataPoint[] }>(
          `${API_BASE}/trends/daily?days=30`,
        ),
        fetchJSON<CostBreakdown>(`${API_BASE}/breakdown/model`),
        fetchJSON<Forecast>(`${API_BASE}/forecasts/latest`),
        fetchJSON<Recommendation[] | { items: Recommendation[] }>(
          `${API_BASE}/recommendations`,
        ),
        fetchJSON<OptimizationSummary>(`${API_BASE}/recommendations/summary`),
      ]);

      const [
        summaryRes,
        budgetsRes,
        trendRes,
        breakdownRes,
        forecastRes,
        recsRes,
        optSummaryRes,
      ] = results;

      const coreResults = [
        summaryRes,
        budgetsRes,
        trendRes,
        breakdownRes,
        forecastRes,
        recsRes,
        optSummaryRes,
      ];

      if (coreResults.every((result) => result.status === "rejected")) {
        const detail = coreResults
          .map((result) =>
            result.status === "rejected"
              ? result.reason instanceof Error
                ? result.reason.message
                : String(result.reason)
              : null,
          )
          .filter((msg): msg is string => Boolean(msg))
          .join("; ");

        setError(detail || "Failed to load cost data");
        setLoading(false);
        return;
      }

      if (summaryRes.status === "fulfilled") {
        setSummary(summaryRes.value);
      }

      if (budgetsRes.status === "fulfilled") {
        setBudgetStatuses(extractList(budgetsRes.value));
      }

      if (trendRes.status === "fulfilled") {
        setTrendData(extractList(trendRes.value));
      }

      if (breakdownRes.status === "fulfilled") {
        setBreakdown(breakdownRes.value);
      }

      if (forecastRes.status === "fulfilled" && forecastRes.value) {
        setForecast(forecastRes.value);
      }

      if (recsRes.status === "fulfilled") {
        setRecommendations(extractList(recsRes.value));
      }

      if (optSummaryRes.status === "fulfilled") {
        setOptimizationSummary(optSummaryRes.value);
      }

      setLoading(false);
    }

    fetchData();
  }, []);

  // Switch breakdown dimension
  const handleDimensionChange = async (nextDim: BreakdownDimension) => {
    setDimension(nextDim);
    const res = await fetchJSON<CostBreakdown>(
      `${API_BASE}/breakdown/${nextDim}`,
    ).catch(() => null);
    if (res) {
      setBreakdown(res);
    }
  };

  // Generate a new 30-day forecast on demand
  const handleGenerateForecast = async () => {
    setActionBusy("forecast");
    try {
      await fetchJSON(`${API_BASE}/forecasts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ horizonDays: 30, methodology: "ensemble" }),
      });
      const latest = await fetchJSON<Forecast>(
        `${API_BASE}/forecasts/latest`,
      ).catch(() => null);
      if (latest) {
        setForecast(latest);
      }
    } catch {
      // Ignore error
    } finally {
      setActionBusy(null);
    }
  };

  // Generate optimization recommendations on demand
  const handleGenerateRecommendations = async () => {
    setActionBusy("recommendations");
    try {
      await fetchJSON(`${API_BASE}/recommendations/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ daysBack: 30 }),
      });
      const [recsRes, optRes] = await Promise.all([
        fetchJSON<Recommendation[] | { items: Recommendation[] }>(
          `${API_BASE}/recommendations`,
        ).catch(() => null),
        fetchJSON<OptimizationSummary>(
          `${API_BASE}/recommendations/summary`,
        ).catch(() => null),
      ]);
      if (recsRes) setRecommendations(extractList(recsRes));
      if (optRes) setOptimizationSummary(optRes);
    } catch {
      // Ignore error
    } finally {
      setActionBusy(null);
    }
  };

  // Handle recommendation status update
  const handleRecommendationStatusUpdate = async (
    id: string,
    status: string,
  ) => {
    const updateResponse = await fetch(
      `${API_BASE}/recommendations/${id}/status`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status }),
      },
    ).catch((err) => {
      console.error("[CostDashboard] Failed to update recommendation status", {
        id,
        status,
        err,
      });
      return null;
    });

    if (!updateResponse?.ok) return;

    // Refresh recommendations
    const recsRes = await fetchJSON<
      Recommendation[] | { items: Recommendation[] }
    >(`${API_BASE}/recommendations`).catch((err) => {
      console.error("[CostDashboard] Failed to refresh recommendations", {
        err,
      });
      return null;
    });

    if (!recsRes) return;

    setRecommendations(extractList(recsRes));
  };

  if (loading) {
    return (
      <div className="cost-dashboard cost-dashboard--loading">
        <div className="cost-dashboard__loading-message">
          Loading cost analytics...
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="cost-dashboard cost-dashboard--error">
        <div className="cost-dashboard__error-message">
          <h3>Failed to load cost data</h3>
          <p>{error}</p>
          <button type="button" onClick={() => window.location.reload()}>
            Retry
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="cost-dashboard">
      {/* Summary Cards */}
      <section className="cost-dashboard__summary">
        <div className="card card--metric">
          <div className="card__header">
            <h3>Total Cost (30d)</h3>
            <StatusPill tone="muted">All models</StatusPill>
          </div>
          <p className="metric">{summary?.formattedTotalCost ?? "$0.00"}</p>
          <p className="muted">
            {(summary?.requestCount ?? 0).toLocaleString()} requests
          </p>
        </div>

        <div className="card card--metric">
          <div className="card__header">
            <h3>Avg Cost/Request</h3>
            <StatusPill tone="muted">30d avg</StatusPill>
          </div>
          <p className="metric">{summary?.formattedAvgCost ?? "$0.00"}</p>
          <p className="muted">
            {Math.round(
              ((summary?.successCount ?? 0) /
                Math.max(summary?.requestCount ?? 1, 1)) *
                100,
            )}
            % success rate
          </p>
        </div>

        <div className="card card--metric">
          <div className="card__header">
            <h3>Token Usage</h3>
            <StatusPill tone="muted">30d total</StatusPill>
          </div>
          <p className="metric">
            {((summary?.totalTokens ?? 0) / 1000000).toFixed(2)}M
          </p>
          <p className="muted">
            {((summary?.cachedTokens ?? 0) / 1000000).toFixed(2)}M cached (
            {summary?.totalTokens
              ? Math.round((summary.cachedTokens / summary.totalTokens) * 100)
              : 0}
            %)
          </p>
        </div>

        <div className="card card--metric">
          <div className="card__header">
            <h3>Potential Savings</h3>
            <StatusPill tone="positive">
              {recommendations.length} suggestions
            </StatusPill>
          </div>
          <p className="metric">
            {optimizationSummary?.formattedPotentialSavings ?? "$0.00"}
          </p>
          <p className="muted">
            {optimizationSummary?.formattedImplementedSavings ?? "$0.00"}{" "}
            already saved
          </p>
        </div>
      </section>

      {/* Toolbar Actions */}
      <section
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: "12px",
          flexWrap: "wrap",
          marginBottom: "16px",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          <span className="muted" style={{ fontSize: "13px" }}>
            Breakdown by:
          </span>
          {(
            ["model", "agent", "provider", "project"] as BreakdownDimension[]
          ).map((dim) => (
            <button
              key={dim}
              type="button"
              className={`btn btn--sm ${dimension === dim ? "btn--primary" : "btn--secondary"}`}
              onClick={() => handleDimensionChange(dim)}
            >
              {dim.charAt(0).toUpperCase() + dim.slice(1)}
            </button>
          ))}
        </div>
        <div style={{ display: "flex", gap: "8px" }}>
          <button
            type="button"
            className="btn btn--sm btn--secondary"
            onClick={handleGenerateForecast}
            disabled={actionBusy === "forecast"}
          >
            {actionBusy === "forecast"
              ? "Generating..."
              : "Generate 30d Forecast"}
          </button>
          <button
            type="button"
            className="btn btn--sm btn--secondary"
            onClick={handleGenerateRecommendations}
            disabled={actionBusy === "recommendations"}
          >
            {actionBusy === "recommendations"
              ? "Scanning..."
              : "Scan for Optimizations"}
          </button>
        </div>
      </section>

      {/* Budget Gauges */}
      {budgetStatuses.length > 0 && (
        <section className="cost-dashboard__budgets">
          <h2>Budget Status</h2>
          <div className="cost-dashboard__budget-grid">
            {budgetStatuses.slice(0, 4).map((budget) => {
              const fallbackBudgetUsd =
                budget.usedPercent > 0
                  ? ((budget.usedUnits / budget.usedPercent) * 100) / 100000
                  : (budget.effectiveAmountUnits ?? budget.amountUnits ?? 0) /
                    100000;
              return (
                <div key={budget.budgetId} className="cost-dashboard__budget">
                  <BudgetGauge
                    name={budget.budgetName}
                    period={budget.period ?? "monthly"}
                    usedPercent={budget.usedPercent}
                    formattedBudget={
                      budget.formattedBudget ??
                      `$${fallbackBudgetUsd.toFixed(2)}`
                    }
                    formattedUsed={budget.formattedUsed ?? "$0.00"}
                    formattedRemaining={budget.formattedRemaining ?? "$0.00"}
                    {...(budget.daysUntilExhausted !== undefined && {
                      daysUntilExhausted: budget.daysUntilExhausted,
                    })}
                    projectedExceed={budget.projectedExceed}
                    burnRateFormatted={`$${((budget.burnRateUnitsPerDay ?? 0) / 100000).toFixed(2)}`}
                  />
                  {budget.rollover && (
                    <p className="cost-dashboard__budget-allowance">
                      Base{" "}
                      {budget.formattedBase ??
                        money(
                          (budget.baseAmountUnits ?? budget.amountUnits ?? 0) /
                            100000,
                        )}
                      {" + "}carried{" "}
                      {budget.formattedRollover ??
                        money((budget.rolloverUnits ?? 0) / 100000)}
                      {" = "}allowance{" "}
                      {budget.formattedBudget ?? money(fallbackBudgetUsd)}
                      <span>
                        UTC periods · unused allowance carries forward
                      </span>
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Charts Section */}
      <section className="cost-dashboard__charts">
        <div className="cost-dashboard__chart-row">
          <CostTrendChart data={trendData} title="Cost Trend" />
          {breakdown && (
            <CostBreakdownChart
              items={breakdown.items}
              dimension={
                (breakdown.dimension as BreakdownDimension) || dimension
              }
              formattedTotalCost={breakdown.formattedTotalCost}
              title={`Cost by ${dimension.charAt(0).toUpperCase() + dimension.slice(1)}`}
            />
          )}
        </div>
      </section>

      {/* Forecast Section */}
      {forecast && (
        <section className="cost-dashboard__forecast">
          <CostForecastChart
            dailyForecasts={forecast.dailyForecasts}
            formattedForecast={forecast.formattedForecast}
            totalForecastUnits={forecast.totalForecastUnits}
            confidence95={forecast.confidence95}
            trendDirection={forecast.trendDirection}
            trendStrength={forecast.trendStrength}
            methodology={forecast.methodology}
            {...(forecast.seasonalityDetected !== undefined && {
              seasonalityDetected: forecast.seasonalityDetected,
            })}
            {...(forecast.accuracyMetrics !== undefined && {
              accuracyMetrics: forecast.accuracyMetrics,
            })}
          />
        </section>
      )}

      {/* Recommendations Section */}
      <section className="cost-dashboard__recommendations">
        <OptimizationRecommendations
          recommendations={recommendations}
          formattedPotentialSavings={
            optimizationSummary?.formattedPotentialSavings ?? "$0.00"
          }
          formattedImplementedSavings={
            optimizationSummary?.formattedImplementedSavings ?? "$0.00"
          }
          onStatusUpdate={handleRecommendationStatusUpdate}
        />
      </section>
    </div>
  );
}
