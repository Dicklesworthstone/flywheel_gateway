import type { ResourceManifest } from "@flywheel/shared/types";
import { AgentError, getAgent } from "./agent";
import { buildResourceManifest } from "./handoff-transfer.service";
import { patternsOverlap } from "./reservation-conflicts";

export interface HandoffResourceSelection {
  reservationsToTransfer?: string[] | undefined;
  checkpointsToTransfer?: string[] | undefined;
}

export class HandoffResourceSelectionError extends Error {
  constructor(
    readonly code: "HANDOFF_DUPLICATE_RESOURCE" | "HANDOFF_RESOURCE_UNAVAILABLE" | "HANDOFF_RESERVATION_CONFLICT" | "HANDOFF_SOURCE_UNAVAILABLE",
    message: string,
  ) {
    super(message);
  }
}

function selectedIds(ids: string[], kind: string): Set<string> {
  const selected = new Set(ids);
  if (selected.size !== ids.length) {
    throw new HandoffResourceSelectionError(
      "HANDOFF_DUPLICATE_RESOURCE",
      `Choose each ${kind} only once.`,
    );
  }
  return selected;
}

async function assertSelectionSource(projectId: string, sourceAgentId: string): Promise<void> {
  const unavailable = new HandoffResourceSelectionError(
    "HANDOFF_SOURCE_UNAVAILABLE",
    "The source agent is unavailable in the requested workspace.",
  );
  try {
    const source = await getAgent(sourceAgentId);
    if (!source.runtimeAvailable || source.config.workspaceId !== projectId) throw unavailable;
  } catch (error) {
    if (error instanceof AgentError && error.code === "AGENT_NOT_FOUND") throw unavailable;
    throw error;
  }
}

export async function previewHandoffResources(projectId: string, sourceAgentId: string): Promise<ResourceManifest> {
  await assertSelectionSource(projectId, sourceAgentId);
  const inventory = await buildResourceManifest(projectId, sourceAgentId);
  await assertSelectionSource(projectId, sourceAgentId);
  return inventory;
}

/** Omitted selection retains the historic all-resources behavior. With
 * explicit IDs, everything outside the selection stays with the source. */
export async function buildSelectedResourceManifest(
  projectId: string,
  sourceAgentId: string,
  selection: HandoffResourceSelection,
): Promise<ResourceManifest> {
  if (selection.reservationsToTransfer === undefined && selection.checkpointsToTransfer === undefined) {
    return buildResourceManifest(projectId, sourceAgentId);
  }

  const reservationIds = selectedIds(selection.reservationsToTransfer ?? [], "reservation");
  const checkpointIds = selectedIds(selection.checkpointsToTransfer ?? [], "checkpoint");
  const result: ResourceManifest = {
    fileReservations: [], checkpoints: [], pendingMessages: [], activeSubscriptions: [],
  };
  if (!reservationIds.size && !checkpointIds.size) {
    await assertSelectionSource(projectId, sourceAgentId);
    return result;
  }

  const inventory = await previewHandoffResources(projectId, sourceAgentId);
  const retained = inventory.fileReservations.filter((item) => !reservationIds.has(item.reservationId));
  result.fileReservations = inventory.fileReservations.filter((item) => reservationIds.has(item.reservationId));
  result.checkpoints = inventory.checkpoints.filter((item) => checkpointIds.has(item.checkpointId));
  if (result.fileReservations.length !== reservationIds.size || result.checkpoints.length !== checkpointIds.size) {
    throw new HandoffResourceSelectionError(
      "HANDOFF_RESOURCE_UNAVAILABLE",
      "A selected resource is no longer available to this source. Refresh the resource list and select again.",
    );
  }

  for (const chosen of result.fileReservations) {
    for (const kept of retained) {
      if (chosen.mode === "shared" && kept.mode === "shared") continue;
      if (chosen.patterns.some((a) => kept.patterns.some((b) => patternsOverlap(a, b)))) {
        throw new HandoffResourceSelectionError(
          "HANDOFF_RESERVATION_CONFLICT",
          `Reservation ${chosen.reservationId} overlaps retained reservation ${kept.reservationId}. Transfer them together or retain both.`,
        );
      }
    }
  }

  return result;
}
