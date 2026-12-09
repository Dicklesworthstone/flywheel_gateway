import { afterEach, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { GraphHandoff } from "../../hooks/useCollabGraph";
import type { ConflictNode } from "../../hooks/useCollabGraph";
import { useUiStore } from "../../stores/ui";
import { CollaborationGraphPage } from "../CollaborationGraph";

try {
  GlobalRegistrator.register();
} catch {
  // The DOM can already be registered by a sibling suite.
}
const { cleanup, fireEvent, render, within } = await import(
  "@testing-library/react"
);
const originalFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

test("reviews all paths, requires fresh confirmation after a stale cycle, and recovers the receipt after an interrupted response", async () => {
  useUiStore.getState().setMockMode(false);
  const now = new Date().toISOString();
  const projectId = "/work/circular";
  const originalId = "reservation-cycle-" + "1".repeat(64);
  const currentId = "reservation-cycle-" + "2".repeat(64);
  const cycle: ConflictNode = {
    id: originalId,
    projectId,
    conflictType: "deadlock",
    involvedAgents: ["a", "b"],
    severity: "critical",
    involvedResources: ["one.ts", "two.ts"],
    detectedAt: now,
    waits: [
      {
        reservationId: "lease-a",
        holderId: "a",
        waiterId: "b",
        patterns: ["one.ts", "more.ts"],
        expiresAt: now,
      },
      {
        reservationId: "lease-b",
        holderId: "b",
        waiterId: "a",
        patterns: ["two.ts"],
        expiresAt: now,
      },
    ],
  };
  let current: ConflictNode | null = cycle;
  const writes: { path: string; body: unknown }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), "http://gateway.test").pathname;
    if (path === "/api/collaboration/graph")
      return Response.json({
        data: {
          projectIds: [projectId],
          agents: [],
          reservations: [],
          edges: [],
          conflicts: current ? [current] : [],
          recentMessages: [],
          stats: {
            totalAgents: 0,
            activeAgents: 0,
            blockedAgents: 0,
            totalReservations: 0,
            activeConflicts: current ? 1 : 0,
            messagesLast5m: 0,
          },
          lastUpdated: now,
        },
      });
    if (init?.method === "POST") {
      writes.push({ path, body: JSON.parse(String(init.body)) });
      if (path.includes(originalId)) {
        current = { ...cycle, id: currentId };
        return Response.json(
          { error: { message: "Reviewed leases have changed" } },
          { status: 409 },
        );
      }
      current = null;
      if (writes.length === 2)
        throw new TypeError("Connection lost before receipt");
      return Response.json({
        data: {
          cycleId: currentId,
          projectId,
          reservationId: "lease-a",
          holderId: "a",
          released: true,
          releasedAt: now,
          releasedBy: "operator",
        },
      });
    }
    return Response.json({ data: null });
  }) as typeof fetch;
  const view = render(<CollaborationGraphPage />);
  const panel = within(
    await view.findByRole("region", { name: "Circular reservation waits" }),
  );
  expect(panel.getByText("more.ts")).toBeDefined();
  fireEvent.click(
    panel.getByRole("button", { name: "Review release of lease-a" }),
  );
  fireEvent.click(panel.getByRole("button", { name: "Cancel" }));
  expect(writes).toEqual([]);
  fireEvent.click(
    panel.getByRole("button", { name: "Review release of lease-a" }),
  );
  fireEvent.click(panel.getByRole("button", { name: "Confirm release" }));
  await panel.findByText("Reviewed leases have changed");
  fireEvent.click(
    await panel.findByRole("button", { name: "Review release of lease-a" }),
  );
  expect(writes).toHaveLength(1);
  fireEvent.click(panel.getByRole("button", { name: "Confirm release" }));
  const retry = await panel.findByRole("button", {
    name: "Retry confirmed release of lease-a",
  });
  expect(writes).toHaveLength(2);
  fireEvent.click(retry);
  const status = await panel.findByRole("status");
  expect(status.textContent).toContain("operator");
  expect(status.textContent).toContain("lease-a");
  expect(writes).toEqual(
    [originalId, currentId, currentId].map((id) => ({
      path: `/api/collaboration/graph/deadlocks/${id}/release`,
      body: { projectId, reservationId: "lease-a", holderId: "a" },
    })),
  );
});

test("opens the right participant from the live queue and pages within the selected project", async () => {
  useUiStore.getState().setMockMode(false);
  const now = new Date().toISOString();
  const project = "/work/a b";
  const review: GraphHandoff = {
    id: "interrupted",
    projectId: project,
    sourceAgentId: "owner",
    targetAgentId: "receiver",
    state: "needs_review",
    phase: "failed",
    deliveryStatus: "uncertain",
    expiresAt: now,
    updatedAt: now,
  };
  const offer: GraphHandoff = {
    ...review,
    id: "named-offer",
    state: "pending",
    phase: "pending",
    deliveryStatus: "not_applied",
  };
  const broadcast: GraphHandoff = {
    ...offer,
    id: "open-offer",
    targetAgentId: null,
  };
  const requests: URL[] = [];
  let pages = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://gateway.test");
    requests.push(url);
    if (url.pathname === "/api/collaboration/graph/handoffs") {
      if (++pages === 1)
        return Response.json(
          { error: { message: "Read interrupted" } },
          { status: 503 },
        );
      return Response.json({ data: { handoffs: [broadcast] } });
    }
    if (url.pathname === "/api/collaboration/graph") {
      const scoped = url.searchParams.get("projectId") === project;
      return Response.json({
        data: {
          projectIds: [project, "other"],
          agents: ["owner", "receiver"].map((agentId) => ({
            id: agentId,
            agentId,
            name: agentId,
            projectId: project,
            status: "idle",
            reservationCount: 0,
            messagesSent: 0,
            messagesReceived: 0,
            lastActiveAt: now,
          })),
          reservations: [],
          conflicts: [],
          recentMessages: [],
          edges: [
            {
              id: "handoff:named-offer",
              source: "owner",
              target: "receiver",
              type: "handoff",
              label: "pending",
            },
          ],
          stats: {
            totalAgents: 2,
            activeAgents: 0,
            blockedAgents: 0,
            totalReservations: 0,
            activeConflicts: 0,
            messagesLast5m: 0,
            pendingHandoffs: scoped ? 2 : 3,
            transferringHandoffs: 0,
            handoffsNeedingReview: 1,
          },
          lastUpdated: now,
          handoffs: scoped
            ? [review, offer]
            : [
                { ...offer, id: "other-offer", projectId: "other" },
                review,
                offer,
              ],
          handoffNextCursor: scoped ? "cursor /2" : "all /2",
        },
      });
    }
    return Response.json({ data: null });
  }) as typeof fetch;
  const view = render(<CollaborationGraphPage />);
  await view.findByRole("link", { name: "other-offer" });
  expect(
    view.getByText("Handoff · pending").parentElement?.tagName.toLowerCase(),
  ).toBe("line");
  fireEvent.change(view.getByLabelText("Collaboration project"), {
    target: { value: project },
  });
  await view.findByText("Showing 2 of 3");
  const queue = within(view.getByRole("region", { name: "Handoffs" }));
  expect(queue.queryByText("other-offer")).toBeNull();
  expect(
    queue.getByRole("link", { name: "interrupted" }).getAttribute("href"),
  ).toBe("/agents?agentId=owner&handoffId=interrupted#handoffs");
  expect(
    queue.getByRole("link", { name: "named-offer" }).getAttribute("href"),
  ).toBe("/agents?agentId=receiver&handoffId=named-offer#handoffs");
  expect(queue.getByText("Context delivery uncertain")).toBeDefined();
  fireEvent.click(queue.getByRole("button", { name: "Next handoffs" }));
  await queue.findByRole("alert");
  fireEvent.click(queue.getByRole("button", { name: "Retry handoff page" }));
  const openLink = await queue.findByRole("link", { name: "open-offer" });
  expect(openLink.getAttribute("href")).toBe(
    "/agents?agentId=owner&handoffId=open-offer#handoffs",
  );
  const pagesRead = requests.filter((url) =>
    url.pathname.endsWith("/graph/handoffs"),
  );
  expect(
    pagesRead.map((url) => [
      url.searchParams.get("projectId"),
      url.searchParams.get("cursor"),
    ]),
  ).toEqual([
    [project, "cursor /2"],
    [project, "cursor /2"],
  ]);
  fireEvent.click(queue.getByRole("button", { name: "Previous handoffs" }));
  await queue.findByRole("link", { name: "interrupted" });
  expect(
    requests.some((url) => url.pathname.includes("/handoffs/broadcast/")),
  ).toBe(false);
});
