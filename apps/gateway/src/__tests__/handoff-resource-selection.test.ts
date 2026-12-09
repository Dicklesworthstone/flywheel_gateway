import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { agents, db } from "../db";
import { handoffs } from "../routes/handoffs";
import { _clearAgentsForTest, _registerAgentForTest } from "../services/agent";
import { createCheckpoint, getCheckpoint } from "../services/checkpoint";
import { _clearAllHandoffs, acceptHandoff, getHandoff, listHandoffsForSource } from "../services/handoff.service";
import { transferResources } from "../services/handoff-transfer.service";
import { _clearAllReservations, createReservation, getReservation, releaseReservation } from "../services/reservation.service";

describe("handoff resource selection", () => {
  const projectId = "selection-project";
  let source: string;
  let receiver: string;

  beforeEach(async () => {
    source = `source-${crypto.randomUUID()}`;
    receiver = `receiver-${crypto.randomUUID()}`;
    for (const id of [source, receiver]) {
      _registerAgentForTest({ id, createdAt: new Date(), workingDirectory: projectId });
      await db.insert(agents).values({
        id, repoUrl: projectId, task: "handoff", status: "ready", model: "test",
        createdAt: new Date(), updatedAt: new Date(),
      }).onConflictDoNothing();
    }
  });
  afterEach(() => {
    _clearAllHandoffs();
    _clearAllReservations();
    _clearAgentsForTest();
  });

  const reserve = async (pattern: string, agentId = source, mode: "exclusive" | "shared" = "exclusive") => {
    const result = await createReservation({ projectId, agentId, patterns: [pattern], mode, ttl: 300 });
    expect(result.granted).toBe(true);
    return result.reservation!.id;
  };
  const checkpoint = async (agentId = source) => (await createCheckpoint(agentId, {
    conversationHistory: [{ role: "user", content: "Continue working" }],
    toolState: {}, tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  })).id;
  const offer = (selection: Record<string, unknown> = {}) => handoffs.request("/", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      sourceAgentId: source, targetAgentId: receiver, projectId, reason: "user_requested",
      context: { taskDescription: "Continue the selected work" }, ...selection,
    }),
  });
  const preview = (workspace = projectId) =>
    handoffs.request(`/resources?sourceAgentId=${source}&projectId=${workspace}`);

  test("previews only source-owned resources and moves only explicit IDs", async () => {
    const chosen = await reserve("chosen.ts");
    const retained = await reserve("retained.ts");
    const foreign = await reserve("foreign.ts", receiver);
    const chosenCheckpoint = await checkpoint();
    const retainedCheckpoint = await checkpoint();
    const foreignCheckpoint = await checkpoint(receiver);
    const inventory = await preview();
    expect(inventory.status).toBe(200);
    const metadata = (await inventory.json()).data;
    expect(metadata.fileReservations.map((item: { reservationId: string }) => item.reservationId).sort())
      .toEqual([chosen, retained].sort());
    expect(metadata.checkpoints.map((item: { checkpointId: string }) => item.checkpointId).sort())
      .toEqual([chosenCheckpoint, retainedCheckpoint].sort());
    const response = await offer({ reservationsToTransfer: [chosen], checkpointsToTransfer: [chosenCheckpoint] });
    expect(response.status).toBe(201);
    const id = (await response.json()).data.handoffId;
    expect((await acceptHandoff({ handoffId: id, receivingAgentId: receiver })).success).toBe(true);
    expect((await transferResources(getHandoff(id)!)).success).toBe(true);
    expect((await getReservation(chosen))?.agentId).toBe(receiver);
    expect((await getCheckpoint(chosenCheckpoint))?.agentId).toBe(receiver);
    expect((await getReservation(retained))?.agentId).toBe(source);
    expect((await getCheckpoint(retainedCheckpoint))?.agentId).toBe(source);
    expect((await getReservation(foreign))?.agentId).toBe(receiver);
    expect((await getCheckpoint(foreignCheckpoint))?.agentId).toBe(receiver);
  });

  test("omitted scope includes all resources, explicit empty scope includes none", async () => {
    await reserve("lease.ts");
    const id = await checkpoint();
    for (const [selection, reservations, checkpoints] of [
      [{}, 1, 1],
      [{ checkpointsToTransfer: [] }, 0, 0],
      [{ checkpointsToTransfer: [id] }, 0, 1],
    ] as const) {
      const response = await offer(selection);
      expect(response.status).toBe(201);
      expect((await response.json()).data.resourceManifest).toMatchObject({ reservations, checkpoints });
    }
  });

  test("rejects stale, duplicate, foreign and cross-workspace requests before creating an offer", async () => {
    const released = await reserve("expired.ts");
    const foreign = await checkpoint(receiver);
    await releaseReservation({ reservationId: released, agentId: source });
    const cases = [
      [{ reservationsToTransfer: [released] }, 409, "HANDOFF_RESOURCE_UNAVAILABLE"],
      [{ checkpointsToTransfer: [foreign] }, 409, "HANDOFF_RESOURCE_UNAVAILABLE"],
      [{ checkpointsToTransfer: [foreign, foreign] }, 400, "HANDOFF_DUPLICATE_RESOURCE"],
      [{ reservationsToTransfer: [], projectId: "other-project" }, 409, "HANDOFF_SOURCE_UNAVAILABLE"],
      [{ checkpointsToTransfer: [], sourceAgentId: "unknown-agent" }, 409, "HANDOFF_SOURCE_UNAVAILABLE"],
    ] as const;
    for (const [selection, status, code] of cases) {
      const response = await offer(selection);
      expect(response.status).toBe(status);
      expect((await response.json()).error.code).toBe(code);
    }
    // An unrecognized scope must never silently broaden an offer to all resources.
    expect((await offer({ resources: { reservationsToTransfer: [] } })).status).toBe(400);
    const wrongWorkspace = await preview("other-project");
    expect(wrongWorkspace.status).toBe(409);
    expect((await wrongWorkspace.json()).data).toBeUndefined();
    expect(listHandoffsForSource(source)).toHaveLength(0);
  });

  test("validates retained exclusive overlaps at creation and rechecks new overlaps at acceptance", async () => {
    const outer = await reserve("src/**");
    const inner = await reserve("src/file.ts");
    const split = await offer({ reservationsToTransfer: [outer] });
    expect(split.status).toBe(409);
    expect((await split.json()).error.code).toBe("HANDOFF_RESERVATION_CONFLICT");
    expect(listHandoffsForSource(source)).toHaveLength(0);
    const permitted = await offer({ reservationsToTransfer: [outer, inner] });
    expect(permitted.status).toBe(201);
    const id = (await permitted.json()).data.handoffId;
    await reserve("src/new.ts");
    await acceptHandoff({ handoffId: id, receivingAgentId: receiver });
    expect((await transferResources(getHandoff(id)!)).success).toBe(false);
    expect((await getReservation(outer))?.agentId).toBe(source);
    expect((await getReservation(inner))?.agentId).toBe(source);
  });
});
