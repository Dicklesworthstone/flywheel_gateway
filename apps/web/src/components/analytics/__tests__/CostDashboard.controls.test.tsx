import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  test,
} from "bun:test";
import { createRequire } from "node:module";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { BudgetStatusSchema } from "../../../../../gateway/src/api/schemas";
import { sqlite } from "../../../../../gateway/src/db";
import { costAnalytics } from "../../../../../gateway/src/routes/cost-analytics";
import { costCaps } from "../../../../../gateway/src/routes/cost-caps";
import {
  clearBudgetData,
  createBudget,
  getBudget,
  getBudgetStatus,
  listBudgets,
  shouldBlockOperation,
} from "../../../../../gateway/src/services/budget.service";
import {
  clearCostCapsForTesting,
  evaluateWorkspaceCostCap,
  exportWorkspaceCostCapReport,
  recordWorkspaceSpend,
  upsertCostCapPolicy,
} from "../../../../../gateway/src/services/cost-cap.service";
import {
  clearCostData,
  recordCost,
  upsertRateCard,
} from "../../../../../gateway/src/services/cost-tracker.service";
import { useUiStore } from "../../../stores/ui";
import { CostControls, CostDashboard } from "../CostDashboard";

try {
  GlobalRegistrator.register();
} catch {
  // Another DOM test may have registered the environment already.
}

const {
  cleanup,
  fireEvent,
  render: renderWithoutProviders,
  waitFor,
} = await import("@testing-library/react");

const gatewayRequire = createRequire(
  new URL("../../../../../gateway/package.json", import.meta.url),
);
const { Hono } = gatewayRequire("hono") as {
  Hono: new () => typeof costCaps;
};
const app = new Hono();
let actorAdmin = true;
app.use("*", async (context, next) => {
  context.set("auth", {
    userId: "cost-operator",
    isAdmin: actorAdmin,
    workspaceIds: [],
  });
  await next();
});
app.route("/api/cost-analytics", costAnalytics);
app.route("/api/cost-caps", costCaps);

const originalFetch = globalThis.fetch;
const originalAdminKey = process.env["GATEWAY_ADMIN_KEY"];
let client: QueryClient;
let requests: Array<{ path: string; method: string; body: unknown }>;

beforeEach(async () => {
  if (sqlite.filename !== ":memory:") {
    throw new Error(
      "Cost controls tests require an isolated in-memory database.",
    );
  }
  process.env["GATEWAY_ADMIN_KEY"] = "cost-controls-test-admin-key";
  actorAdmin = true;
  client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Number.POSITIVE_INFINITY },
    },
  });
  useUiStore.getState().setMockMode(false);
  await clearBudgetData();
  await clearCostData();
  clearCostCapsForTesting();
  requests = [];
  globalThis.fetch = mock(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://gateway.test");
      requests.push({
        path: url.pathname,
        method: init?.method ?? "GET",
        body:
          typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      return app.request(url.toString(), init);
    },
  ) as unknown as typeof globalThis.fetch;
});

afterEach(async () => {
  setSystemTime();
  cleanup();
  client?.clear();
  globalThis.fetch = originalFetch;
  if (originalAdminKey === undefined) delete process.env["GATEWAY_ADMIN_KEY"];
  else process.env["GATEWAY_ADMIN_KEY"] = originalAdminKey;
  if (sqlite.filename === ":memory:") {
    await clearBudgetData();
    await clearCostData();
    clearCostCapsForTesting();
  }
});

function render(ui: ReactElement = <CostControls />) {
  return renderWithoutProviders(
    <QueryClientProvider client={client}>{ui}</QueryClientProvider>,
  );
}

type View = ReturnType<typeof render>;
function change(view: View, label: string, value: string) {
  fireEvent.change(view.getByLabelText(label), { target: { value } });
}
async function ready(view: View) {
  await waitFor(() =>
    expect(
      (
        view
          .getByLabelText("Budget name")
          .closest("fieldset") as HTMLFieldSetElement
      ).disabled,
    ).toBe(false),
  );
}
function submit(view: View, label: string) {
  fireEvent.submit(view.getByRole("form", { name: label }));
}
function writes(path: string) {
  return requests.filter((row) => row.path === path && row.method !== "GET");
}

describe("cost controls against the persisted gateway APIs", () => {
  test("creates an exact-precision budget, blocks actual recorded spend, and permits disabling it", async () => {
    const view = render();
    await ready(view);
    change(view, "Budget name", "Release workspace");
    change(view, "Budget workspace ID", "release");
    change(view, "Budget amount (USD)", "12.34567");
    change(view, "Budget action at limit", "block");
    fireEvent.click(view.getByLabelText("Carry unused allowance forward"));
    change(view, "Budget alert thresholds (%)", "100, 50, 50, 90");
    submit(view, "Budget settings");
    await waitFor(() =>
      expect(view.queryByText(/Budget saved\./) !== null).toBe(true),
    );

    const [budget] = await listBudgets();
    expect(budget).toMatchObject({
      name: "Release workspace",
      projectId: "release",
      amountUnits: 1_234_567,
      actionOnExceed: "block",
      enabled: true,
      rollover: true,
      alertThresholds: [50, 90, 100],
    });
    await upsertRateCard({
      model: "cost-controls-test-model",
      provider: "openai",
      promptCostPer1kTokens: 100_000,
      completionCostPer1kTokens: 100_000,
      effectiveDate: new Date("2020-01-01T00:00:00Z"),
    });
    await recordCost({
      projectId: "release",
      provider: "openai",
      model: "cost-controls-test-model",
      promptTokens: 20_000,
      completionTokens: 0,
      success: true,
    });
    expect(await shouldBlockOperation({ projectId: "release" })).toMatchObject({
      blocked: true,
      budgetId: budget!.id,
    });
    expect(
      await shouldBlockOperation({ projectId: "other-workspace" }),
    ).toEqual({ blocked: false });

    change(view, "Budget to edit", "");
    change(view, "Budget to edit", budget!.id);
    expect(
      (view.getByLabelText("Budget amount (USD)") as HTMLInputElement).value,
    ).toBe("12.34567");
    fireEvent.click(view.getByLabelText("Budget enabled"));
    submit(view, "Budget settings");
    await waitFor(async () =>
      expect((await getBudget(budget!.id))?.enabled).toBe(false),
    );
    expect(await shouldBlockOperation({ projectId: "release" })).toEqual({
      blocked: false,
    });
    expect(writes("/api/cost-analytics/budgets")).toHaveLength(1);
    expect(writes(`/api/cost-analytics/budgets/${budget!.id}`)).toHaveLength(1);
  });

  test("round-trips budget scope and dates without overwriting advanced settings", async () => {
    const effectiveDate = new Date("2020-01-02T03:04:05Z");
    const expiresAt = new Date("2099-12-31T23:59:59Z");
    const budget = await createBudget({
      name: "Scoped policy",
      projectId: "project-a",
      organizationId: "org-a",
      period: "yearly",
      amountUnits: 99_999,
      effectiveDate,
      expiresAt,
      rollover: true,
    });
    const view = render();
    await ready(view);
    change(view, "Budget to edit", budget.id);
    expect(
      (
        view.getByLabelText(
          "Carry unused allowance forward",
        ) as HTMLInputElement
      ).checked,
    ).toBe(true);
    expect(
      (view.getByLabelText("Budget workspace ID") as HTMLInputElement).disabled,
    ).toBe(true);
    expect(view.queryByText("Organization scope: org-a") !== null).toBe(true);
    change(view, "Budget amount (USD)", "4.00001");
    submit(view, "Budget settings");
    await waitFor(() =>
      expect(view.queryByText(/Budget saved\./) !== null).toBe(true),
    );
    const updated = await getBudget(budget.id);
    expect(updated).toMatchObject({
      projectId: "project-a",
      organizationId: "org-a",
      amountUnits: 400_001,
      rollover: true,
    });
    expect(updated?.effectiveDate.toISOString()).toBe(
      effectiveDate.toISOString(),
    );
    expect(updated?.expiresAt?.toISOString()).toBe(expiresAt.toISOString());
  });

  test("shows base plus carry from actual usage and resets it only for policy edits", async () => {
    setSystemTime(new Date("2026-01-01T12:00:00Z"));
    const budget = await createBudget({
      name: "Daily rollover",
      projectId: "carry-workspace",
      period: "daily",
      amountUnits: 1_000_000,
      rollover: true,
      actionOnExceed: "block",
    });
    await upsertRateCard({
      model: "rollover-ui-model",
      provider: "openai",
      promptCostPer1kTokens: 100_000,
      completionCostPer1kTokens: 100_000,
      effectiveDate: new Date("2020-01-01T00:00:00Z"),
    });
    await recordCost({
      projectId: "carry-workspace",
      provider: "openai",
      model: "rollover-ui-model",
      promptTokens: 4_000,
      completionTokens: 0,
      success: true,
    });
    setSystemTime(new Date("2026-01-02T23:00:00Z"));
    await recordCost({
      projectId: "carry-workspace",
      provider: "openai",
      model: "rollover-ui-model",
      promptTokens: 12_000,
      completionTokens: 0,
      success: true,
    });
    const response = await app.request(
      `/api/cost-analytics/budgets/${budget.id}/status`,
    );
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(BudgetStatusSchema.safeParse(payload.data).success).toBe(true);
    expect(payload.data).toMatchObject({
      amountUnits: 1_000_000,
      baseAmountUnits: 1_000_000,
      rolloverUnits: 600_000,
      effectiveAmountUnits: 1_600_000,
      formattedBase: "$10.00",
      formattedRollover: "$6.00",
      formattedBudget: "$16.00",
      usedPercent: 75,
      remainingUnits: 400_000,
      periodTimezone: "UTC",
    });
    expect(
      await shouldBlockOperation({ projectId: "carry-workspace" }),
    ).toEqual({ blocked: false });
    const view = render(<CostDashboard />);
    await ready(view);
    await waitFor(() =>
      expect(
        view.queryByText(
          /Base \$10\.00 \+ carried \$6\.00 = allowance \$16\.00/,
        ) !== null,
      ).toBe(true),
    );
    expect(view.queryByText("75%") !== null).toBe(true);
    change(view, "Budget to edit", budget.id);
    expect(
      view.queryByText(
        /Changing the amount, period, scope, dates, enabled state/,
      ) !== null,
    ).toBe(true);
    change(view, "Budget name", "Renamed rollover");
    submit(view, "Budget settings");
    await waitFor(() =>
      expect(view.queryByText(/Budget saved\./) !== null).toBe(true),
    );
    expect((await getBudgetStatus(budget.id))?.rolloverUnits).toBe(600_000);
    change(view, "Budget amount (USD)", "20");
    submit(view, "Budget settings");
    await waitFor(async () =>
      expect((await getBudgetStatus(budget.id))?.effectiveAmountUnits).toBe(
        2_000_000,
      ),
    );
    expect(await getBudgetStatus(budget.id)).toMatchObject({
      rolloverUnits: 0,
      usedUnits: 1_200_000,
      remainingUnits: 800_000,
    });
    await waitFor(() =>
      expect(
        view.queryByText(
          /Base \$20\.00 \+ carried \$0\.00 = allowance \$20\.00/,
        ) !== null,
      ).toBe(true),
    );
  });

  test("renders a real cap in the full dashboard and preserves the latest advanced policy on edit", async () => {
    const policy = upsertCostCapPolicy({
      workspaceId: "release",
      period: "weekly",
      softCapUsd: 5,
      hardCapUsd: 10,
      safetyFloorEssentialAgents: 3,
      baselineHourlyUsd: 2,
      anomalySpikeMultiplier: 4,
      suppressKnownEventTypes: ["nightly"],
      downgradeModel: { provider: "openai", model: "existing-cheap-model" },
      actions: { onSoftCap: "notify", onHardCap: "pause" },
    });
    const view = render(<CostDashboard />);
    await ready(view);
    await waitFor(() =>
      expect(view.queryByRole("option", { name: /release ·/ }) !== null).toBe(
        true,
      ),
    );
    change(view, "Workspace cap to edit", "release");
    expect(
      (view.getByLabelText("Hard cap (USD)") as HTMLInputElement).value,
    ).toBe("10");
    // An operator/API writer changes an advanced setting after the editor loads.
    upsertCostCapPolicy({
      ...policy,
      anomalySpikeMultiplier: 8,
      baselineHourlyUsd: 7,
    });
    change(view, "Soft cap (USD)", "2.12345");
    change(view, "Hard cap (USD)", "4.12345");
    change(view, "At hard cap", "queue");
    submit(view, "Workspace cap settings");
    await waitFor(() =>
      expect(view.queryByText("Cost cap saved for release.") !== null).toBe(
        true,
      ),
    );
    expect(exportWorkspaceCostCapReport("release").policy).toMatchObject({
      softCapUsd: 2.12345,
      hardCapUsd: 4.12345,
      period: "weekly",
      safetyFloorEssentialAgents: 3,
      baselineHourlyUsd: 7,
      anomalySpikeMultiplier: 8,
      suppressKnownEventTypes: ["nightly"],
      downgradeModel: { provider: "openai", model: "existing-cheap-model" },
      actions: { onSoftCap: "notify", onHardCap: "queue" },
    });
    await recordWorkspaceSpend({ workspaceId: "release", amountUsd: 5 });
    expect(
      await evaluateWorkspaceCostCap({ workspaceId: "release" }),
    ).toMatchObject({ allowed: false, action: "queue" });
  });

  test("creates a cap and grants a bounded allowance that restores admission with an authenticated audit actor", async () => {
    const view = render();
    await ready(view);
    change(view, "Cap workspace ID", "recovery");
    change(view, "Soft cap (USD)", "0.5");
    change(view, "Hard cap (USD)", "1");
    submit(view, "Workspace cap settings");
    await waitFor(() =>
      expect(view.queryByText("Cost cap saved for recovery.") !== null).toBe(
        true,
      ),
    );
    await recordWorkspaceSpend({ workspaceId: "recovery", amountUsd: 2 });
    expect(
      (await evaluateWorkspaceCostCap({ workspaceId: "recovery" })).allowed,
    ).toBe(false);
    await waitFor(() =>
      expect(
        (
          view
            .getByLabelText("Additional allowance (USD)")
            .closest("fieldset") as HTMLFieldSetElement
        ).disabled,
      ).toBe(false),
    );
    change(view, "Additional allowance (USD)", "3.12345");
    change(view, "Allowance duration (minutes)", "30");
    change(view, "Allowance reason", "Finish the release verification");
    const grantedAfter = Date.now();
    submit(view, "Temporary cost allowance");
    await waitFor(() =>
      expect(view.queryByText(/Temporary allowance granted\./) !== null).toBe(
        true,
      ),
    );
    const override = exportWorkspaceCostCapReport("recovery").activeOverride;
    expect(override).toMatchObject({
      additionalBudgetUsd: 3.12345,
      reason: "Finish the release verification",
      actor: "cost-operator",
    });
    expect(override!.expiresAtMs).toBeGreaterThanOrEqual(
      grantedAfter + 30 * 60_000,
    );
    expect(override!.expiresAtMs).toBeLessThanOrEqual(Date.now() + 30 * 60_000);
    expect(
      (await evaluateWorkspaceCostCap({ workspaceId: "recovery" })).allowed,
    ).toBe(true);
    expect(view.queryByText(/Granted by cost-operator\./) !== null).toBe(true);
    expect(writes("/api/cost-caps/override")[0]?.body).toEqual({
      workspaceId: "recovery",
      additionalBudgetUsd: 3.12345,
      expiresInMinutes: 30,
      reason: "Finish the release verification",
    });

    const forged = await app.request(
      "http://gateway.test/api/cost-caps/override",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspaceId: "recovery",
          additionalBudgetUsd: 1,
          expiresInMinutes: 10,
          reason: "Replace allowance",
          actor: "spoofed-admin",
        }),
      },
    );
    expect(forged.status).toBe(201);
    expect(
      exportWorkspaceCostCapReport("recovery").activeOverride,
    ).toMatchObject({ actor: "cost-operator", additionalBudgetUsd: 1 });
    // Replacement is not additive: spend now equals the raised hard cap.
    expect(
      (await evaluateWorkspaceCostCap({ workspaceId: "recovery" })).allowed,
    ).toBe(false);
  });

  test("rejects excess money precision and invalid bounds before mutating the API", async () => {
    upsertCostCapPolicy({
      workspaceId: "bounded",
      softCapUsd: 1,
      hardCapUsd: 2,
      actions: { onSoftCap: "notify", onHardCap: "pause" },
    });
    const view = render();
    await ready(view);
    change(view, "Budget name", "Precision test");
    for (const amount of ["1.000001", "0", "90071992547.40992"]) {
      change(view, "Budget amount (USD)", amount);
      submit(view, "Budget settings");
      await waitFor(() =>
        expect(view.queryByText(/Budget was not saved:/) !== null).toBe(true),
      );
    }
    expect(writes("/api/cost-analytics/budgets")).toHaveLength(0);
    change(view, "Workspace cap to edit", "bounded");
    change(view, "Soft cap (USD)", "3");
    submit(view, "Workspace cap settings");
    await waitFor(() =>
      expect(
        view.queryByText(/hard cap must be at least the soft cap/) !== null,
      ).toBe(true),
    );
    expect(writes("/api/cost-caps")).toHaveLength(0);
    change(view, "Soft cap (USD)", "1");
    change(view, "Hard cap (USD)", "90071992547.40989");
    submit(view, "Workspace cap settings");
    await waitFor(() =>
      expect(
        view.queryByText(/too large to preserve its accounting precision/) !==
          null,
      ).toBe(true),
    );
    expect(writes("/api/cost-caps")).toHaveLength(0);
    await waitFor(() =>
      expect(
        (
          view
            .getByLabelText("Additional allowance (USD)")
            .closest("fieldset") as HTMLFieldSetElement
        ).disabled,
      ).toBe(false),
    );
    change(view, "Additional allowance (USD)", "1");
    change(view, "Allowance duration (minutes)", "10081");
    change(view, "Allowance reason", "Out of bounds");
    submit(view, "Temporary cost allowance");
    await waitFor(() =>
      expect(view.queryByText(/Override duration must be/) !== null).toBe(true),
    );
    expect(writes("/api/cost-caps/override")).toHaveLength(0);
    expect(exportWorkspaceCostCapReport("bounded").activeOverride).toBeNull();
  });

  test("surfaces real permission failures and keeps the operator's unsaved draft", async () => {
    const view = render();
    await ready(view);
    change(view, "Cap workspace ID", "restricted");
    change(view, "Soft cap (USD)", "1");
    change(view, "Hard cap (USD)", "2");
    actorAdmin = false;
    submit(view, "Workspace cap settings");
    await waitFor(() =>
      expect(
        view.queryByText(
          /Workspace cap was not saved: Admin access required/,
        ) !== null,
      ).toBe(true),
    );
    expect(
      (view.getByLabelText("Cap workspace ID") as HTMLInputElement).value,
    ).toBe("restricted");
    expect(exportWorkspaceCostCapReport("restricted").policy).toBeNull();
    expect(view.queryByText(/Cost cap saved for/) === null).toBe(true);
    fireEvent.click(view.getByRole("button", { name: "Refresh controls" }));
    await waitFor(() =>
      expect(
        view.queryByText(
          /Could not load workspace caps: Admin access required/,
        ) !== null,
      ).toBe(true),
    );
  });

  test("demo mode does not load or mutate live cost controls", async () => {
    useUiStore.getState().setMockMode(true);
    const view = render();
    expect(view.queryByText(/Turn off demo mode/) !== null).toBe(true);
    expect(
      (
        view
          .getByLabelText("Budget name")
          .closest("fieldset") as HTMLFieldSetElement
      ).disabled,
    ).toBe(true);
    expect(
      (
        view
          .getByLabelText("Cap workspace ID")
          .closest("fieldset") as HTMLFieldSetElement
      ).disabled,
    ).toBe(true);
    submit(view, "Budget settings");
    await waitFor(() =>
      expect(
        view.queryByText(/Budget was not saved: Turn off demo mode/) !== null,
      ).toBe(true),
    );
    expect(requests).toHaveLength(0);
  });
});
