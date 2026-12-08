import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { pipelines } from "../../../../gateway/src/routes/pipelines";
import { templates } from "../../../../gateway/src/routes/templates";
import {
  clearAll,
  listPipelines,
  listRuns,
} from "../../../../gateway/src/services/pipeline.service";
import {
  clearTemplatesForTesting,
  createPipelineTemplate,
} from "../../../../gateway/src/services/templates-library.service";
import { PipelinesPage } from "../../pages/Pipelines";
import { useUiStore } from "../../stores/ui";

try {
  GlobalRegistrator.register();
} catch {
  /* Another DOM test may own the environment. */
}
const { act, cleanup, fireEvent, render, waitFor, within } = await import(
  "@testing-library/react"
);
const gatewayRequire = createRequire(
  new URL("../../../../gateway/package.json", import.meta.url),
);
const { Hono } = gatewayRequire("hono") as { Hono: new () => typeof pipelines };
let isAdmin = true;
const app = new Hono();
app.use("*", async (context, next) => {
  context.set("auth", {
    userId: "template-operator",
    isAdmin,
    workspaceIds: [],
  });
  await next();
});
app.route("/api/pipelines", pipelines);
app.route("/api/templates", templates);
const originalFetch = globalThis.fetch;
const originalAdminKey = process.env["GATEWAY_ADMIN_KEY"];
let queryClient: QueryClient;
let directory: string;

beforeEach(async () => {
  isAdmin = true;
  process.env["GATEWAY_ADMIN_KEY"] = "pipeline-ui-test-key";
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  directory = mkdtempSync(join(tmpdir(), "flywheel-template-ui-"));
  useUiStore.getState().setMockMode(false);
  await clearAll();
  clearTemplatesForTesting();
});

afterEach(async () => {
  cleanup();
  queryClient.clear();
  globalThis.fetch = originalFetch;
  useUiStore.getState().setMockMode(false);
  await clearAll();
  clearTemplatesForTesting();
  if (originalAdminKey === undefined) delete process.env["GATEWAY_ADMIN_KEY"];
  else process.env["GATEWAY_ADMIN_KEY"] = originalAdminKey;
});

function showPage() {
  return render(
    <QueryClientProvider client={queryClient}>
      <PipelinesPage />
    </QueryClientProvider>,
  );
}

async function route(input: RequestInfo | URL, init?: RequestInit) {
  if (String(input).startsWith("/api/accounts/profiles"))
    return Response.json({ data: [] });
  return app.request(
    new URL(String(input), "http://gateway.test").toString(),
    init,
  );
}

function connect(handler = route) {
  const fetch = mock(handler);
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
  return fetch;
}

function fixture(id = "ui-script") {
  return createPipelineTemplate({
    id,
    name: "Literal script template",
    description: "Print a configured literal value",
    category: "custom",
    variables: [{ name: "VALUE", description: "Value to print" }],
    steps: [
      {
        id: "print",
        name: "Print value",
        type: "script",
        commandOrPrompt: 'printf "%s" "$FLYWHEEL_TEMPLATE_VALUE"',
      },
    ],
  });
}

async function selectTemplate(
  view: ReturnType<typeof showPage>,
  id: string,
  name: string,
) {
  await view.findByText("No pipelines yet");
  fireEvent.click(view.getByRole("button", { name: "From Template" }));
  await view.findByRole("option", { name });
  fireEvent.change(view.getByLabelText("Pipeline template"), {
    target: { value: id },
  });
  fireEvent.change(view.getByLabelText("Template working directory"), {
    target: { value: directory },
  });
}

describe("pipeline templates with real gateway routes", () => {
  test("prepares an editable draft, saves without executing, then runs literal script values explicitly", async () => {
    const template = fixture();
    const fetch = connect();
    const view = showPage();
    await selectTemplate(view, template.id, template.name);
    expect(view.getByLabelText("Template step preview").textContent).toContain(
      "Print value",
    );
    const literal =
      '$& {{OTHER}} ${context.hidden} " ; $(touch injected)\nsecond line';
    fireEvent.change(view.getByLabelText("Template variable VALUE"), {
      target: { value: literal },
    });
    fireEvent.click(view.getByRole("button", { name: "Review Pipeline" }));
    const binding = (await view.findByLabelText(
      "Environment value FLYWHEEL_TEMPLATE_VALUE",
    )) as HTMLTextAreaElement;
    expect(binding.value).toBe(literal);
    expect(listPipelines().total).toBe(0);
    expect(
      fetch.mock.calls.filter(([url]) => String(url).endsWith("/run")),
    ).toHaveLength(0);
    const edited = `${literal}\nedited`;
    fireEvent.change(binding, { target: { value: edited } });
    fireEvent.click(view.getByRole("button", { name: "Definition JSON" }));
    const json = JSON.parse(
      (view.getByLabelText("Pipeline definition JSON") as HTMLTextAreaElement)
        .value,
    );
    expect(json.steps[0].config.config.env.FLYWHEEL_TEMPLATE_VALUE).toBe(
      edited,
    );
    fireEvent.click(view.getByRole("button", { name: "Use form editor" }));
    fireEvent.click(view.getByRole("button", { name: "Create Pipeline" }));
    await waitFor(() => expect(listPipelines().total).toBe(1));
    const saved = listPipelines().pipelines[0]!;
    expect(listRuns(saved.id).total).toBe(0);
    expect(saved.steps[0]?.config.type).toBe("script");
    fireEvent.click(await view.findByRole("button", { name: "Run" }));
    await waitFor(() =>
      expect(listRuns(saved.id).runs[0]?.status).toBe("completed"),
    );
    const run = listRuns(saved.id).runs[0]!;
    expect(run.context["step_print_output"]).toMatchObject({
      exitCode: 0,
      stdout: edited,
    });
    expect(existsSync(join(directory, "injected"))).toBe(false);
    expect(
      fetch.mock.calls.filter(([url]) => String(url).endsWith("/run")),
    ).toHaveLength(1);
  });

  test("keeps literal agent bindings editable through both editors and save", async () => {
    const template = createPipelineTemplate({
      id: "ui-agent",
      name: "Agent template",
      variables: [{ name: "VALUE" }],
      steps: [
        {
          id: "task",
          name: "Review",
          type: "agent",
          commandOrPrompt: "Review {{VALUE}} carefully.",
        },
      ],
    });
    const fetch = connect();
    const view = showPage();
    await selectTemplate(view, template.id, template.name);
    const literal = "${context.secret} {{OTHER}} $&\noriginal";
    fireEvent.change(view.getByLabelText("Template variable VALUE"), {
      target: { value: literal },
    });
    fireEvent.click(view.getByRole("button", { name: "Review Pipeline" }));
    const binding = (await view.findByLabelText(
      "Agent template value FLYWHEEL_TEMPLATE_VALUE",
    )) as HTMLTextAreaElement;
    expect(binding.value).toBe(literal);
    fireEvent.change(binding, { target: { value: `${literal}\nedited` } });
    fireEvent.click(view.getByRole("button", { name: "Definition JSON" }));
    const json = JSON.parse(
      (view.getByLabelText("Pipeline definition JSON") as HTMLTextAreaElement)
        .value,
    );
    expect(json.steps[0].config.config.prompt).toBe(
      "Review ${context.FLYWHEEL_TEMPLATE_VALUE} carefully.",
    );
    expect(json.contextDefaults.FLYWHEEL_TEMPLATE_VALUE).toBe(
      `${literal}\nedited`,
    );
    fireEvent.click(view.getByRole("button", { name: "Use form editor" }));
    expect(
      (
        view.getByLabelText(
          "Agent template value FLYWHEEL_TEMPLATE_VALUE",
        ) as HTMLTextAreaElement
      ).value,
    ).toBe(`${literal}\nedited`);
    fireEvent.click(view.getByRole("button", { name: "Create Pipeline" }));
    await waitFor(() => expect(listPipelines().total).toBe(1));
    expect(
      listPipelines().pipelines[0]?.contextDefaults?.[
        "FLYWHEEL_TEMPLATE_VALUE"
      ],
    ).toBe(`${literal}\nedited`);
    expect(
      fetch.mock.calls.filter(([url]) => String(url).endsWith("/run")),
    ).toHaveLength(0);
  });

  test("keeps form input through required-field, gateway and malformed response failures", async () => {
    const template = fixture();
    let response: "gateway" | "malformed" = "gateway";
    const fetch = connect(async (input, init) =>
      String(input).endsWith("/prepare")
        ? response === "gateway"
          ? Response.json(
              { error: { message: "Directory is unavailable" } },
              { status: 400 },
            )
          : Response.json({
              data: {
                templateId: template.id,
                templateVersion: "1.0",
                definition: { name: "Missing steps" },
              },
            })
        : route(input, init),
    );
    const view = showPage();
    await selectTemplate(view, template.id, template.name);
    fireEvent.click(view.getByRole("button", { name: "Review Pipeline" }));
    await view.findByText("Enter a value for VALUE.");
    expect(
      fetch.mock.calls.filter(([, init]) => init?.method === "POST"),
    ).toHaveLength(0);
    fireEvent.change(view.getByLabelText("Template variable VALUE"), {
      target: { value: "preserve me" },
    });
    fireEvent.click(view.getByRole("button", { name: "Review Pipeline" }));
    await view.findByText("Directory is unavailable");
    expect(
      (view.getByLabelText("Template variable VALUE") as HTMLTextAreaElement)
        .value,
    ).toBe("preserve me");
    response = "malformed";
    fireEvent.click(view.getByRole("button", { name: "Review Pipeline" }));
    await view.findByText("Trigger type and nested configuration must match.");
    expect(
      (view.getByLabelText("Template variable VALUE") as HTMLTextAreaElement)
        .value,
    ).toBe("preserve me");
    expect(view.queryByLabelText("Pipeline editor")).toBeNull();
    expect(listPipelines().total).toBe(0);
  });

  for (const change of [
    "variable",
    "template",
    "cancel",
    "new draft",
    "demo",
  ] as const) {
    test(`ignores a late preparation after changing ${change}`, async () => {
      const template = fixture();
      let resolve!: (response: Response) => void;
      const pending: { signal?: AbortSignal | null; response?: Response } = {};
      connect(async (input, init) => {
        if (!String(input).endsWith("/prepare")) return route(input, init);
        pending.signal = init?.signal ?? null;
        pending.response = await route(input, init);
        return new Promise<Response>((accept) => {
          resolve = accept;
        });
      });
      const view = showPage();
      await selectTemplate(view, template.id, template.name);
      fireEvent.change(view.getByLabelText("Template variable VALUE"), {
        target: { value: "old value" },
      });
      fireEvent.click(view.getByRole("button", { name: "Review Pipeline" }));
      await waitFor(() => expect(pending.response).toBeDefined());
      if (change === "variable")
        fireEvent.change(view.getByLabelText("Template variable VALUE"), {
          target: { value: "new value" },
        });
      if (change === "template")
        fireEvent.change(view.getByLabelText("Pipeline template"), {
          target: { value: "tpl_pipe_test_and_typecheck" },
        });
      if (change === "cancel")
        fireEvent.click(view.getByRole("button", { name: "Cancel template" }));
      if (change === "new draft")
        fireEvent.click(view.getByRole("button", { name: "New Pipeline" }));
      if (change === "demo")
        await act(async () => useUiStore.getState().setMockMode(true));
      expect(pending.signal?.aborted).toBe(true);
      await act(async () => {
        resolve(pending.response!);
      });
      expect(
        view.queryByLabelText("Environment value FLYWHEEL_TEMPLATE_VALUE"),
      ).toBeNull();
      if (change === "new draft")
        expect(
          (view.getByLabelText("New pipeline name") as HTMLInputElement).value,
        ).toBe("");
      else expect(view.queryByLabelText("Pipeline editor")).toBeNull();
      expect(listPipelines().total).toBe(0);
    });
  }

  test("reports real administrator denial and makes no template mutations in demo mode", async () => {
    fixture();
    isAdmin = false;
    const fetch = connect();
    const view = showPage();
    await view.findByText("No pipelines yet");
    fireEvent.click(view.getByRole("button", { name: "From Template" }));
    await within(view.getByLabelText("Pipeline templates")).findByText(
      "Admin access required",
    );
    expect(
      fetch.mock.calls.filter(([, init]) => init?.method === "POST"),
    ).toHaveLength(0);
    cleanup();
    queryClient.clear();
    await act(async () => useUiStore.getState().setMockMode(true));
    const demo = showPage();
    expect(
      (demo.getByRole("button", { name: "From Template" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    fireEvent.click(demo.getByRole("button", { name: "From Template" }));
    expect(demo.queryByLabelText("Pipeline templates")).toBeNull();
    expect(
      fetch.mock.calls.filter(([, init]) => init?.method === "POST"),
    ).toHaveLength(0);
    expect(listPipelines().total).toBe(0);
  });
});
