import { afterEach, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { useUiStore } from "../stores/ui";
import { WorkspacePolicyBackups } from "./WorkspacePolicyBackups";

if (typeof document === "undefined") GlobalRegistrator.register();
const originalFetch = globalThis.fetch;
const originalMockMode = useUiStore.getState().mockMode;
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  useUiStore.setState({ mockMode: originalMockMode });
});

test("restores a selected archive only after workspace-specific confirmation", async () => {
  useUiStore.setState({ mockMode: false });
  const requests: { path: string; body: unknown }[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (init?.method === "POST") {
        requests.push({ path, body: JSON.parse(String(init.body)) });
        return Response.json({ data: { restored: true } });
      }
      return Response.json({
        data: [
          {
            id: "bkp_saved",
            workspaceId: "default",
            label: "Before rollout",
            createdAt: "2026-01-01T00:00:00Z",
            integrityCheck: "ok",
          },
        ],
      });
    },
    originalFetch,
  );
  const ui = render(
    <QueryClientProvider client={new QueryClient()}>
      <WorkspacePolicyBackups />
    </QueryClientProvider>,
  );
  fireEvent.click(await ui.findByRole("button", { name: "Restore" }));
  expect(requests).toHaveLength(0);
  fireEvent.click(ui.getByRole("button", { name: "Cancel" }));
  expect(ui.queryByRole("button", { name: "Confirm restore" })).toBeNull();
  fireEvent.click(ui.getByRole("button", { name: "Restore" }));
  fireEvent.click(ui.getByRole("button", { name: "Confirm restore" }));
  await waitFor(() =>
    expect(requests).toEqual([
      {
        path: "/api/backups/bkp_saved/restore",
        body: { workspaceId: "default" },
      },
    ]),
  );
  expect(await ui.findByText("Workspace policies restored")).toBeTruthy();
});
