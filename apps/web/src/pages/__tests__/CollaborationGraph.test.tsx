import { afterEach, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { GraphHandoff } from "../../hooks/useCollabGraph";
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
