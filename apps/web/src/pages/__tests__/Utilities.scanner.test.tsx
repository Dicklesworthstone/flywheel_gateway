import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useUiStore } from "../../stores/ui";
import { UbsScannerPanel } from "../Utilities";

if (typeof document === "undefined") GlobalRegistrator.register();
const { cleanup, fireEvent, render, waitFor, within } = await import(
  "@testing-library/react"
);
const originalFetch = globalThis.fetch;
const clients = new Set<QueryClient>();

interface Finding {
  id: string;
  language?: string;
  scope?: "project" | "project_aggregate";
  count?: number;
  type: string;
  severity: "critical" | "high" | "medium" | "low";
  file: string;
  line: number;
  column: number;
  message: string;
  suggestion: string;
  category: string;
  confidence?: number;
  confidenceLabel?: string;
  status: "open" | "dismissed" | "fixed";
  beadId?: string;
  beadCreationStatus?: "pending" | "created" | "uncertain";
  dismissedBy?: string;
  dismissReason?: string;
}

function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    id: "fnd-review",
    type: "security",
    severity: "critical",
    file: "src/query.ts",
    line: 42,
    column: 7,
    message: "Untrusted input reaches a SQL query",
    suggestion: "Bind query parameters instead of interpolating input.",
    category: "sql-injection",
    confidence: 0.95,
    status: "open",
    ...overrides,
  };
}

function scannerServer(
  options: {
    findings?: Finding[];
    createError?: string;
    uncertainOnCreate?: boolean;
    linkError?: string;
    linkErrorStatus?: number;
    dismissError?: string;
    listError?: string;
    scanError?: string;
    creationBarrier?: Promise<void>;
  } = {},
) {
  const findings = options.findings ?? [finding()];
  const requests: Array<{
    path: string;
    query: URLSearchParams;
    method: string;
    body: Record<string, unknown>;
  }> = [];
  globalThis.fetch = Object.assign(
    async (...[input, init]: Parameters<typeof fetch>) => {
      const url = new URL(
        input instanceof Request ? input.url : String(input),
        "http://localhost",
      );
      const method = init?.method ?? "GET";
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
      requests.push({
        path: url.pathname,
        query: url.searchParams,
        method,
        body,
      });
      if (url.pathname === "/api/scanner/stats") {
        return Response.json({
          data: {
            totalScans: 3,
            totalFindings: findings.length,
            openFindings: findings.filter((item) => item.status === "open")
              .length,
            dismissedFindings: findings.filter(
              (item) => item.status === "dismissed",
            ).length,
          },
        });
      }
      if (url.pathname === "/api/scanner/findings") {
        if (options.listError) {
          return Response.json(
            { error: { message: options.listError } },
            { status: 503 },
          );
        }
        const status = url.searchParams.get("status");
        const severity = url.searchParams.get("severity");
        const file = url.searchParams.get("file");
        const offset = Number(url.searchParams.get("offset") ?? 0);
        const limit = Number(url.searchParams.get("limit") ?? 100);
        const matching = findings.filter(
          (item) =>
            (!status || item.status === status) &&
            (!severity || item.severity === severity) &&
            (!file || item.file.includes(file)),
        );
        return Response.json({
          data: matching.slice(offset, offset + limit),
          hasMore: matching.length > offset + limit,
        });
      }
      if (url.pathname.endsWith("/create-bead")) {
        await options.creationBarrier;
        const item = findings.find((entry) =>
          url.pathname.includes(encodeURIComponent(entry.id)),
        );
        if (options.createError) {
          if (item && options.uncertainOnCreate)
            item.beadCreationStatus = "uncertain";
          return Response.json(
            { error: { message: options.createError } },
            { status: 409 },
          );
        }
        if (item) {
          item.beadId = "bd-scanner-42";
          item.beadCreationStatus = "created";
        }
        return Response.json(
          { data: { beadId: "bd-scanner-42" } },
          { status: 201 },
        );
      }
      if (url.pathname.endsWith("/link-bead")) {
        if (options.linkError) {
          return Response.json(
            { error: { message: options.linkError } },
            { status: options.linkErrorStatus ?? 409 },
          );
        }
        const item = findings.find((entry) =>
          url.pathname.includes(encodeURIComponent(entry.id)),
        );
        if (item) {
          item.beadId = String(body["beadId"]);
          item.beadCreationStatus = "created";
        }
        return Response.json({ data: { beadId: body["beadId"] } });
      }
      if (url.pathname.endsWith("/dismiss")) {
        if (options.dismissError) {
          return Response.json(
            { error: { message: options.dismissError } },
            { status: 503 },
          );
        }
        const item = findings.find((entry) =>
          url.pathname.includes(encodeURIComponent(entry.id)),
        );
        if (item) {
          item.status = "dismissed";
          item.dismissedBy = String(body["dismissedBy"]);
          item.dismissReason = String(body["reason"]);
        }
        return Response.json({ data: item });
      }
      if (url.pathname === "/api/scanner/run") {
        return Response.json(
          {
            data: {
              scanId: "scan-review",
              status: options.scanError ? "error" : "failed",
              filesScanned: 4,
              findingsCount: findings.length,
              ...(options.scanError && { error: options.scanError }),
            },
          },
          { status: 201 },
        );
      }
      return Response.json(
        { error: { message: "Unexpected request" } },
        { status: 404 },
      );
    },
    { preconnect: originalFetch.preconnect },
  );
  return { requests, findings };
}

function mountScanner() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  clients.add(client);
  return render(
    <QueryClientProvider client={client}>
      <UbsScannerPanel />
    </QueryClientProvider>,
  );
}

beforeEach(() => useUiStore.getState().setMockMode(false));
afterEach(() => {
  cleanup();
  for (const client of clients) client.clear();
  clients.clear();
  globalThis.fetch = originalFetch;
  useUiStore.getState().setMockMode(false);
});

describe("Scanner finding review", () => {
  test("loads all findings on a page, paginates, and resets pagination when filtering", async () => {
    const api = scannerServer({
      findings: Array.from({ length: 23 }, (_, index) =>
        finding({
          id: `fnd-${index}`,
          message: `Finding number ${index}`,
          severity: index === 22 ? "high" : "critical",
          file: index === 22 ? "src/selected.ts" : `src/file-${index}.ts`,
        }),
      ),
    });
    const view = mountScanner();
    await waitFor(() => expect(view.getAllByRole("article")).toHaveLength(20));
    expect(
      api.requests
        .find((request) => request.path.endsWith("/findings"))
        ?.query.get("status"),
    ).toBe("open");
    expect(view.getByText("Finding number 19")).toBeDefined();
    fireEvent.click(view.getByRole("button", { name: "Next findings" }));
    await waitFor(() =>
      expect(view.getByText("Finding number 22")).toBeDefined(),
    );
    expect(view.getAllByRole("article")).toHaveLength(3);
    expect(
      (view.getByRole("button", { name: "Next findings" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    fireEvent.change(view.getByLabelText("Finding severity"), {
      target: { value: "high" },
    });
    await waitFor(() => expect(view.getAllByRole("article")).toHaveLength(1));
    expect(view.getByText("Page 1")).toBeDefined();
    expect(view.getByText("Finding number 22")).toBeDefined();
    fireEvent.change(view.getByLabelText("File path contains"), {
      target: { value: "  selected.ts  " },
    });
    fireEvent.click(view.getByRole("button", { name: "Filter files" }));
    await waitFor(() =>
      expect(
        api.requests.some(
          (request) => request.query.get("file") === "selected.ts",
        ),
      ).toBe(true),
    );
    expect(
      api.requests
        .filter((request) => request.path.endsWith("/findings"))
        .at(-1)
        ?.query.get("offset"),
    ).toBe("0");
  });

  test("creates one prioritized bead and shows its durable link after refresh", async () => {
    let finishCreation: () => void = () => {};
    const creationBarrier = new Promise<void>((resolve) => {
      finishCreation = resolve;
    });
    const api = scannerServer({ creationBarrier });
    const view = mountScanner();
    await waitFor(() =>
      expect(
        view.getByText("Untrusted input reaches a SQL query"),
      ).toBeDefined(),
    );
    expect(
      (view.getByLabelText("Bead priority for fnd-review") as HTMLSelectElement)
        .value,
    ).toBe("0");
    expect(
      view.getByText("Bind query parameters instead of interpolating input."),
    ).toBeDefined();
    fireEvent.change(view.getByLabelText("Bead priority for fnd-review"), {
      target: { value: "1" },
    });
    fireEvent.click(view.getByRole("button", { name: "Create bead" }));
    await waitFor(() =>
      expect(
        api.requests.some((request) => request.path.endsWith("/create-bead")),
      ).toBe(true),
    );
    expect(
      (
        view.getByRole("button", {
          name: "Creating bead...",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    finishCreation();
    await waitFor(() => expect(view.getByText("bd-scanner-42")).toBeDefined());
    expect(
      api.requests.filter((request) => request.path.endsWith("/create-bead")),
    ).toHaveLength(1);
    expect(
      api.requests.find((request) => request.path.endsWith("/create-bead"))
        ?.body,
    ).toEqual({ priority: 1 });
    expect(view.queryByRole("button", { name: "Create bead" })).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "Refresh findings" }));
    await waitFor(() => expect(view.getByText("bd-scanner-42")).toBeDefined());
    expect(
      view.getByRole("link", { name: "View beads" }).getAttribute("href"),
    ).toBe("/beads");
  });

  test("requires a dismissal reason and reviewer, then shows the recorded decision in the dismissed filter", async () => {
    const api = scannerServer();
    const view = mountScanner();
    await waitFor(() =>
      expect(
        view.getByRole("button", { name: "Dismiss finding" }),
      ).toBeDefined(),
    );
    fireEvent.click(view.getByRole("button", { name: "Dismiss finding" }));
    const confirm = view.getByRole("button", {
      name: "Confirm dismissal",
    }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(view.getByLabelText("Reviewer"), {
      target: { value: "  reviewer-one  " },
    });
    fireEvent.change(view.getByLabelText("Dismissal reason"), {
      target: { value: "  " },
    });
    expect(confirm.disabled).toBe(true);
    fireEvent.change(view.getByLabelText("Dismissal reason"), {
      target: { value: "  Validated the parameter binding at the caller.  " },
    });
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(view.getByText("No findings match these filters.")).toBeDefined(),
    );
    expect(
      api.requests.find((request) => request.path.endsWith("/dismiss"))?.body,
    ).toEqual({
      dismissedBy: "reviewer-one",
      reason: "Validated the parameter binding at the caller.",
    });
    fireEvent.change(view.getByLabelText("Finding status"), {
      target: { value: "dismissed" },
    });
    await waitFor(() =>
      expect(view.getByText(/Dismissed by reviewer-one/)).toBeDefined(),
    );
    expect(view.queryByRole("button", { name: "Create bead" })).toBeNull();
    expect(view.queryByRole("button", { name: "Dismiss finding" })).toBeNull();
  });

  test("preserves dismissal drafts and displays rejected mutations without claiming success", async () => {
    scannerServer({
      dismissError: "The review store is unavailable. Retry after recovery.",
    });
    const view = mountScanner();
    await waitFor(() =>
      expect(
        view.getByRole("button", { name: "Dismiss finding" }),
      ).toBeDefined(),
    );
    fireEvent.click(view.getByRole("button", { name: "Dismiss finding" }));
    fireEvent.change(view.getByLabelText("Reviewer"), {
      target: { value: "reviewer-one" },
    });
    fireEvent.change(view.getByLabelText("Dismissal reason"), {
      target: { value: "Keep this review draft." },
    });
    fireEvent.click(view.getByRole("button", { name: "Confirm dismissal" }));
    await waitFor(() =>
      expect(view.getByRole("alert").textContent).toContain(
        "The review store is unavailable",
      ),
    );
    expect(
      (view.getByLabelText("Dismissal reason") as HTMLTextAreaElement).value,
    ).toBe("Keep this review draft.");
    expect(view.queryByText(/Dismissed finding in/)).toBeNull();
    expect(view.getAllByRole("article")).toHaveLength(1);
  });

  test.each([
    "pending",
    "uncertain",
  ] as const)("prevents a duplicate bead when creation is %s", async (state) => {
    const api = scannerServer({
      findings: [finding({ beadCreationStatus: state })],
    });
    const view = mountScanner();
    await waitFor(() =>
      expect(view.getByRole("button", { name: "Create bead" })).toBeDefined(),
    );
    expect(
      (view.getByRole("button", { name: "Create bead" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      api.requests.filter((request) => request.method === "POST"),
    ).toHaveLength(0);
    if (state === "uncertain")
      expect(view.getByRole("link", { name: "Inspect Beads" })).toBeDefined();
    else expect(view.getByText(/Bead creation is in progress/)).toBeDefined();
  });

  test("reloads an uncertain bead result after a failed request instead of allowing another creation", async () => {
    scannerServer({
      createError:
        "The command outcome is unknown; reconcile the existing bead.",
      uncertainOnCreate: true,
    });
    const view = mountScanner();
    await waitFor(() =>
      expect(view.getByRole("button", { name: "Create bead" })).toBeDefined(),
    );
    fireEvent.click(view.getByRole("button", { name: "Create bead" }));
    await waitFor(() =>
      expect(view.getByRole("link", { name: "Inspect Beads" })).toBeDefined(),
    );
    expect(
      (view.getByRole("button", { name: "Create bead" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      view.getByText(
        "The command outcome is unknown; reconcile the existing bead.",
      ),
    ).toBeDefined();
    expect(view.queryByText(/Linked finding to bead/)).toBeNull();
    fireEvent.change(view.getByLabelText("Existing bead ID"), {
      target: { value: "bd-recovered" },
    });
    fireEvent.click(view.getByRole("button", { name: "Link existing bead" }));
    await waitFor(() => expect(view.getByText("bd-recovered")).toBeDefined());
    expect(
      view.queryByText(
        "The command outcome is unknown; reconcile the existing bead.",
      ),
    ).toBeNull();
    expect(view.queryByLabelText("Existing bead ID")).toBeNull();
  });

  test.each([
    "pending",
    "uncertain",
  ] as const)("reconciles a %s receipt by linking an existing bead without creating another", async (state) => {
    const api = scannerServer({
      findings: [finding({ beadCreationStatus: state })],
    });
    const view = mountScanner();
    await waitFor(() =>
      expect(view.getByLabelText("Existing bead ID")).toBeDefined(),
    );
    const link = view.getByRole("button", {
      name: "Link existing bead",
    }) as HTMLButtonElement;
    expect(link.disabled).toBe(true);
    fireEvent.change(view.getByLabelText("Existing bead ID"), {
      target: { value: "  " },
    });
    expect(link.disabled).toBe(true);
    fireEvent.change(view.getByLabelText("Existing bead ID"), {
      target: { value: "  bd-existing-review  " },
    });
    fireEvent.click(link);
    await waitFor(() =>
      expect(view.getByText("bd-existing-review")).toBeDefined(),
    );
    expect(api.requests.filter((request) => request.method === "POST")).toEqual(
      [
        expect.objectContaining({
          path: "/api/scanner/findings/fnd-review/link-bead",
          body: { beadId: "bd-existing-review" },
        }),
      ],
    );
    expect(api.findings[0]?.beadCreationStatus).toBe("created");
    expect(view.queryByLabelText("Existing bead ID")).toBeNull();
    expect(view.queryByRole("button", { name: "Create bead" })).toBeNull();
    expect(
      api.requests.filter((request) => request.path === "/api/scanner/findings")
        .length,
    ).toBeGreaterThan(1);
  });

  test.each([
    [409, "This bead belongs to a different finding."],
    [404, "The bead was not found in this project."],
  ] as const)("preserves the uncertain receipt and recovery draft after a %s linking error", async (status, message) => {
    const api = scannerServer({
      findings: [finding({ beadCreationStatus: "uncertain" })],
      linkError: message,
      linkErrorStatus: status,
    });
    const view = mountScanner();
    await waitFor(() =>
      expect(view.getByLabelText("Existing bead ID")).toBeDefined(),
    );
    fireEvent.change(view.getByLabelText("Existing bead ID"), {
      target: { value: "  bd-check-this  " },
    });
    fireEvent.click(view.getByRole("button", { name: "Link existing bead" }));
    await waitFor(() => expect(view.getByText(message)).toBeDefined());
    expect(
      (view.getByLabelText("Existing bead ID") as HTMLInputElement).value,
    ).toBe("  bd-check-this  ");
    expect(api.findings[0]?.beadCreationStatus).toBe("uncertain");
    expect(api.findings[0]?.beadId).toBeUndefined();
    expect(
      (view.getByRole("button", { name: "Create bead" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(view.queryByText(/Linked finding to existing bead/)).toBeNull();
    expect(
      api.requests.filter((request) => request.path.endsWith("/create-bead")),
    ).toHaveLength(0);
  });

  test("preserves project aggregate scope, language, and occurrence counts without inventing a source location", async () => {
    scannerServer({
      findings: [
        finding({
          id: "fnd-project-aggregate",
          scope: "project_aggregate",
          language: "typescript",
          count: 7,
          file: "",
          line: 0,
          column: 0,
          message: "Project contains unparameterized queries",
        }),
      ],
    });
    const view = mountScanner();
    await waitFor(() =>
      expect(
        view.getByRole("article", { name: "Finding fnd-project-aggregate" }),
      ).toBeDefined(),
    );
    const card = view.getByRole("article", {
      name: "Finding fnd-project-aggregate",
    });
    expect(within(card).getByText("Project finding")).toBeDefined();
    expect(within(card).getByText("7 occurrences")).toBeDefined();
    expect(within(card).getByText(/typescript · sql-injection/)).toBeDefined();
    expect(card.querySelector("code")?.textContent).toBe("Project finding");
    expect(card.textContent).not.toContain(":0");
  });

  test("renders confidence labels, numeric zero, and missing confidence without inventing certainty", async () => {
    const missingConfidence = finding({ id: "fnd-no-confidence" });
    delete missingConfidence.confidence;
    scannerServer({
      findings: [
        finding({ id: "fnd-label", confidenceLabel: "high" }),
        finding({ id: "fnd-zero", confidence: 0 }),
        missingConfidence,
      ],
    });
    const view = mountScanner();
    await waitFor(() => expect(view.getAllByRole("article")).toHaveLength(3));
    expect(
      within(
        view.getByRole("article", { name: "Finding fnd-label" }),
      ).getByText(/Confidence: high/),
    ).toBeDefined();
    expect(
      within(view.getByRole("article", { name: "Finding fnd-zero" })).getByText(
        /Confidence: 0%/,
      ),
    ).toBeDefined();
    expect(
      within(
        view.getByRole("article", { name: "Finding fnd-no-confidence" }),
      ).getByText(/Confidence: Not reported/),
    ).toBeDefined();
  });

  test("shows scanner suppression without inventing a reviewer", async () => {
    scannerServer({
      findings: [
        finding({
          status: "dismissed",
          dismissReason: "Suppressed by UBS configuration",
        }),
      ],
    });
    const view = mountScanner();
    fireEvent.change(view.getByLabelText("Finding status"), {
      target: { value: "dismissed" },
    });
    await waitFor(() =>
      expect(
        view.getByText("Dismissed: Suppressed by UBS configuration"),
      ).toBeDefined(),
    );
    expect(view.queryByText(/unknown reviewer/)).toBeNull();
  });

  test("shows scanner and listing failures rather than a clean result", async () => {
    scannerServer({
      listError: "Scanner data cannot be loaded.",
      scanError: "ubs executable is unavailable.",
    });
    const view = mountScanner();
    await waitFor(() =>
      expect(
        view.getByText(/Could not load findings: Scanner data/),
      ).toBeDefined(),
    );
    expect(view.queryByText("No findings match these filters.")).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "Run UBS Scan" }));
    await waitFor(() =>
      expect(view.getByText("ubs executable is unavailable.")).toBeDefined(),
    );
    expect(
      within(
        view.getByRole("region", { name: "Scanner findings" }),
      ).getAllByRole("alert").length,
    ).toBeGreaterThan(0);
  });

  test("demo mode does not read or mutate the live scanner", async () => {
    const api = scannerServer();
    useUiStore.getState().setMockMode(true);
    const view = mountScanner();
    expect(view.getByText(/Turn off demo mode/)).toBeDefined();
    await Promise.resolve();
    expect(api.requests).toHaveLength(0);
    expect(view.queryByRole("button", { name: "Run UBS Scan" })).toBeNull();
  });
});
