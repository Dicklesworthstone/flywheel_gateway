/**
 * Handoff Transfer Service - Resource transfer orchestration.
 *
 * Transfers gateway-owned resources with compensating rollback:
 * - File reservations
 * - Checkpoint ownership
 * Unsupported Agent Mail and subscription transfers are reported as failures.
 */

import type {
  HandoffRecord,
  PartialTransferDetails,
  ResourceManifest,
  ResourceTransferReceipt,
  TransferResult,
} from "@flywheel/shared/types";
import { sqlite } from "../db";
import { getCorrelationId, getLogger } from "../middleware/correlation";
import type { Channel } from "../ws/channels";
import { getHub } from "../ws/hub";
import type { MessageType } from "../ws/messages";
import * as checkpointService from "./checkpoint";
import * as reservationService from "./reservation.service";

// ============================================================================
// Types
// ============================================================================

/**
 * Progress callback for transfer operations.
 */
export type TransferProgressCallback = (progress: {
  totalResources: number;
  transferredResources: number;
  currentResource: string;
  phase: "reservations" | "checkpoints" | "messages" | "subscriptions";
}) => void;

/**
 * Options for transfer operations.
 */
export interface TransferOptions {
  /** Callback for progress updates */
  onProgress?: TransferProgressCallback;
  /** Whether to continue on partial failures */
  allowPartial?: boolean;
  /** Timeout for individual transfers in ms */
  timeoutMs?: number;
  /** Synchronously persist intent and outcomes separately from progress notifications. */
  onJournal?: () => void;
  /** Recheck live agent ownership and handoff authorization before each move. */
  assertCurrent?: () => void;
}

type ReceiptStatus = NonNullable<ResourceTransferReceipt["status"]>;
type ResourcePhase = Parameters<TransferProgressCallback>[0]["phase"];

function setStatus(receipt: ResourceTransferReceipt, status: ReceiptStatus, error?: string): void {
  receipt.status = status;
  receipt.success = status === "transferred" || status === "rolling_back" || status === "rolled_back";
  if (status === "rolled_back") receipt.rolledBack = true;
  else delete receipt.rolledBack;
  if (error) receipt.error = error;
  else delete receipt.error;
}

function receiverCount(receipts: ResourceTransferReceipt[]): number {
  return receipts.filter((item) => item.success && !item.rolledBack).length;
}

async function resourceOwner(receipt: ResourceTransferReceipt, projectId: string): Promise<string | undefined> {
  if (receipt.resourceType === "checkpoint") {
    return (await checkpointService.getCheckpoint(receipt.resourceId))?.agentId;
  }
  const reservation = await reservationService.getReservation(receipt.resourceId);
  return reservation?.projectId === projectId ? reservation.agentId : undefined;
}

/** The reservation service moves its whole group in one SQLite transaction.
 * Checkpoints use the expected-owner check in their own write transaction. */
async function moveGroup(group: ResourceTransferReceipt[], projectId: string, from: string, to: string): Promise<string | undefined> {
  const first = group[0]!;
  if (first.resourceType === "reservation") {
    const result = await reservationService.transferReservations({
      reservationIds: group.map((item) => item.resourceId),
      projectId,
      sourceAgentId: from,
      targetAgentId: to,
    });
    return result.transferred ? undefined : result.error ?? "Reservation transfer failed";
  }
  const checkpoint = await checkpointService.getCheckpoint(first.resourceId);
  if (!checkpoint || checkpoint.agentId !== from) return "Checkpoint not found or its owner changed";
  await checkpointService.transferCheckpoint(first.resourceId, to, from);
  return undefined;
}

/** Verify the committed owner even when a provider throws after committing.
 * A different or unreadable owner cannot be counted as a successful transfer. */
async function recordOwners(
  group: ResourceTransferReceipt[],
  handoff: HandoffRecord,
  rollingBack: boolean,
  moveError?: string,
): Promise<void> {
  const source = handoff.request.sourceAgentId;
  const target = handoff.acknowledgment!.receivingAgentId;
  for (const receipt of group) {
    try {
      const owner = await resourceOwner(receipt, handoff.request.projectId);
      if (owner === source) {
        setStatus(receipt, rollingBack ? "rolled_back" : "failed",
          rollingBack ? undefined : moveError ?? "Resource remained with source");
      } else if (owner === target && (rollingBack || !moveError)) {
        setStatus(receipt, "transferred",
          rollingBack ? moveError ?? "Resource remained with receiver after rollback" : undefined);
      } else {
        setStatus(receipt, "uncertain", moveError ?? "Resource ownership changed during handoff");
      }
    } catch (error) {
      setStatus(receipt, "uncertain", String(error));
    }
  }
}

/** Verify every declared item against its durable owner. The completion
 * caller holds a SQLite write transaction across this read and its phase change. */
export function verifyResourceDisposition(
  handoff: HandoffRecord,
): PartialTransferDetails | undefined {
  const receiver = handoff.acknowledgment?.receivingAgentId;
  if (!receiver) return;
  const manifest = handoff.request.resourceManifest;
  const expected = new Map<string, string>([
    ...manifest.fileReservations.map((item) => [item.reservationId, "reservation"] as const),
    ...manifest.checkpoints.map((item) => [item.checkpointId, "checkpoint"] as const),
    ...manifest.pendingMessages.map((item) => [item.messageId, "message"] as const),
    ...manifest.activeSubscriptions.map((item) => [item.subscriptionId, "subscription"] as const),
  ]);
  const receipts = handoff.transferReceipts ?? [];
  const declared = manifest.fileReservations.length + manifest.checkpoints.length +
    manifest.pendingMessages.length + manifest.activeSubscriptions.length;
  if (expected.size !== declared || expected.size !== receipts.length) return;
  const accepted: string[] = [];
  const skipped: Array<[string, string]> = [];
  const leases: Array<{ receipt: ResourceTransferReceipt; expiresAt: number }> = [];
  const markUnverified = (item: ResourceTransferReceipt, reason: string) => {
    setStatus(item, "uncertain", reason);
    if (handoff.transferProgress) {
      handoff.transferProgress.transferredResources = receiverCount(receipts);
    }
  };
  for (const item of receipts) {
    if (expected.get(item.resourceId) !== item.resourceType || item.rolledBack) return;
    expected.delete(item.resourceId);
    if (item.status === "transferred" && item.success && !item.error) {
      if (item.resourceType !== "checkpoint" && item.resourceType !== "reservation") return;
      accepted.push(item.resourceId);
    } else {
      if (!handoff.request.preferences.allowPartialTransfer || item.resourceType === "reservation") return;
      if (item.status !== "failed" || item.success || !item.error) return;
      skipped.push([item.resourceId, item.error]);
    }
    try {
      if (item.resourceType === "reservation") {
        const row = sqlite.query<{ agent_id: string; expires_at: number }, [string, string]>(
          "SELECT agent_id, expires_at FROM file_reservations WHERE id = ? AND project_id = ?",
        ).get(item.resourceId, handoff.request.projectId);
        if (row?.agent_id !== receiver) {
          markUnverified(item, "Reservation ownership or workspace changed during handoff");
          return;
        }
        leases.push({ receipt: item, expiresAt: row.expires_at });
      } else if (item.resourceType === "checkpoint") {
        const row = sqlite.query<{ agent_id: string }, [string]>(
          "SELECT agent_id FROM checkpoints WHERE id = ?",
        ).get(item.resourceId);
        if (row?.agent_id !== (item.success ? receiver : handoff.request.sourceAgentId)) {
          markUnverified(item, "Checkpoint ownership changed during handoff");
          return;
        }
      }
    } catch (error) {
      markUnverified(item, String(error));
      return;
    }
  }
  const expired = leases.filter((lease) => !(lease.expiresAt > Date.now()));
  if (expired.length) {
    for (const lease of expired) markUnverified(lease.receipt, "Reservation expired during handoff");
    return;
  }
  if (expected.size || (skipped.length && !accepted.length)) return;
  return {
    accepted,
    rejected: skipped.map(([id]) => id),
    reasons: Object.fromEntries(skipped),
  };
}

function publishTransferEvent(workspaceId: string, eventType: MessageType, payload: Record<string, unknown>): void {
  try {
    const channel: Channel = { type: "workspace:handoffs", workspaceId };
    getHub().publish(channel, eventType, payload, { workspaceId });
  } catch (error) {
    getLogger().warn({ eventType, error }, "Could not publish handoff progress");
  }
}

export async function transferResources(handoff: HandoffRecord, options?: TransferOptions): Promise<TransferResult> {
  const source = handoff.request.sourceAgentId;
  const target = handoff.acknowledgment?.receivingAgentId;
  const projectId = handoff.request.projectId;
  const receipts = handoff.transferReceipts ?? [];
  const outcome = (error?: string, additionalFailures: string[] = []): TransferResult => {
    const failedResources = [...new Set([
      ...receipts.filter((receipt) => !receipt.success || receipt.error).map((receipt) => receipt.resourceId),
      ...additionalFailures,
    ])];
    return {
      success: !error && !failedResources.length,
      transferredResources: receiverCount(receipts),
      failedResources,
      transfers: receipts,
      ...(error && { error }),
    };
  };
  if (!target || target === source) return outcome("A different receiving agent is required");
  if (receipts.length > 0) return outcome("This handoff already has a resource transfer journal");
  handoff.transferReceipts = receipts;
  const manifest = handoff.request.resourceManifest;
  const allowPartial = options?.allowPartial ?? handoff.request.preferences.allowPartialTransfer;
  const unsupported: ResourceTransferReceipt[] = [
    ...manifest.pendingMessages.map(({ messageId }) => ({
      resourceId: messageId, resourceType: "message", success: false,
    })),
    ...manifest.activeSubscriptions.map(({ subscriptionId }) => ({
      resourceId: subscriptionId, resourceType: "subscription", success: false,
    })),
  ];
  for (const item of unsupported) setStatus(item, "failed", "Agent Mail message and subscription transfers are not supported");
  receipts.push(...unsupported);
  const startedAt = new Date();
  const totalResources = manifest.fileReservations.length + manifest.checkpoints.length + unsupported.length;
  handoff.transferProgress = { totalResources, transferredResources: 0, startedAt };
  const deadline = Math.min(handoff.request.expiresAt.getTime(),
    options?.timeoutMs === undefined ? Infinity : startedAt.getTime() + options.timeoutMs);
  const assertActive = () => {
    options?.assertCurrent?.();
    if (handoff.phase !== "transfer") throw new Error("Handoff is no longer transferring (" + handoff.phase + ")");
    if (Date.now() >= deadline) throw new Error("Resource transfer timed out");
  };
  const journal = () => {
    handoff.transferProgress!.transferredResources = receiverCount(receipts);
    options?.onJournal?.();
  };
  const transferGroup = async (ids: string[], resourceType: string, phase: ResourcePhase) => {
    if (!ids.length) return;
    assertActive();
    const group: ResourceTransferReceipt[] = ids.map((resourceId) => ({
      resourceId, resourceType, success: false, status: "transferring",
    }));
    receipts.push(...group);
    // Persist every ID in the atomic reservation group before its first write.
    try {
      journal();
      assertActive();
    } catch (error) {
      for (const item of group) setStatus(item, "failed", String(error));
      throw error;
    }
    let rejected: string | undefined;
    let thrown: string | undefined;
    try {
      rejected = await moveGroup(group, projectId, source, target);
    } catch (error) {
      thrown = String(error);
    }
    if (rejected) {
      // An explicit rejection from the conditional write moved no resource.
      for (const item of group) setStatus(item, "failed", rejected);
    } else {
      await recordOwners(group, handoff, false, thrown);
    }
    journal();
    const failed = group.find((item) => !item.success);
    if (failed && (!allowPartial || group.some((item) => item.status === "uncertain"))) {
      throw new Error(failed.error ?? "Resource transfer failed");
    }
    for (const item of group) {
      assertActive();
      handoff.transferProgress!.currentResource = item.resourceId;
      options?.onProgress?.({
        totalResources, transferredResources: receiverCount(receipts), currentResource: item.resourceId, phase,
      });
    }
    assertActive();
  };
  let partialDetails: PartialTransferDetails | undefined;
  try {
    assertActive();
    if (unsupported.length) {
      journal();
      if (!allowPartial) return outcome(unsupported[0]!.error);
    }
    publishTransferEvent(projectId, "handoff.transfer_started", {
      handoffId: handoff.id, totalResources, startedAt: startedAt.toISOString(),
    });
    await transferGroup(manifest.fileReservations.map((item) => item.reservationId), "reservation", "reservations");
    for (const item of manifest.checkpoints) await transferGroup([item.checkpointId], "checkpoint", "checkpoints");
    assertActive();
    if (allowPartial && receipts.some((item) => !item.success)) {
      partialDetails = verifyResourceDisposition(handoff);
      assertActive();
    }
  } catch (error) {
    const rollbackFailures = await rollbackTransfer(handoff, receipts, options);
    handoff.transferProgress.transferredResources = receiverCount(receipts);
    const message = rollbackFailures.length
      ? String(error) + "; rollback failed for: " + rollbackFailures.join(", ")
      : String(error);
    const failed = outcome(message, rollbackFailures);
    handoff.auditTrail.push({
      timestamp: new Date(), event: "handoff_transfer_rolled_back",
      details: { failedResources: failed.failedResources, rollbackFailures, remainingTransferredResources: failed.transferredResources },
    });
    return failed;
  }
  const result = outcome();
  if (partialDetails) result.partialDetails = partialDetails;
  if (!result.success) result.error = result.failedResources.length + " resources failed to transfer";
  publishTransferEvent(projectId, "handoff.transfer_completed", {
    handoffId: handoff.id, success: result.success, transferredResources: result.transferredResources,
    failedResources: result.failedResources.length, completedAt: new Date().toISOString(),
  });
  return result;
}

/** Restore only confirmed transfers, in reverse order. An interrupted move
 * does not authorize a new write based only on the resource's current owner. */
export async function rollbackTransfer(
  handoff: HandoffRecord,
  completedTransfers: ResourceTransferReceipt[],
  options?: Pick<TransferOptions, "onJournal">,
): Promise<string[]> {
  const failures = new Set<string>();
  const target = handoff.acknowledgment?.receivingAgentId;
  const unknown = (item: ResourceTransferReceipt) =>
    item.status === "uncertain" || item.status === "transferring" || item.status === "rolling_back";
  const acquired = (item: ResourceTransferReceipt) => item.success && !item.rolledBack && !unknown(item);
  for (const item of completedTransfers) {
    if (unknown(item) || (!target && acquired(item))) failures.add(item.resourceId);
  }
  if (!target) return [...failures];

  const journal = () => {
    if (handoff.transferProgress) handoff.transferProgress.transferredResources = receiverCount(completedTransfers);
    options?.onJournal?.();
  };
  const restore = async (group: ResourceTransferReceipt[]) => {
    for (const item of group) setStatus(item, "rolling_back");
    // If the active record no longer accepts our journal, never issue a write
    // using stale ownership. The remaining receiver-owned resources need review.
    journal();
    let error: string | undefined;
    try {
      error = await moveGroup(group, handoff.request.projectId, target, handoff.request.sourceAgentId);
    } catch (cause) {
      error = String(cause);
    }
    await recordOwners(group, handoff, true, error);
    for (const item of group) if (!item.rolledBack) failures.add(item.resourceId);
    journal();
  };

  for (const item of [...completedTransfers].reverse()) {
    if (!acquired(item) || item.resourceType === "reservation") continue;
    if (item.resourceType === "checkpoint") await restore([item]);
    else failures.add(item.resourceId);
  }
  const reservations = completedTransfers.filter((item) => item.resourceType === "reservation");
  const confirmed = reservations.filter(acquired);
  if (confirmed.length) {
    // Overlapping leases move together. Do not retry a subset after a group
    // member became missing or acquired a third owner.
    if (reservations.some(unknown)) {
      for (const item of confirmed) failures.add(item.resourceId);
    } else {
      await restore(confirmed);
    }
  }
  return [...failures];
}

// ============================================================================
// Resource Manifest Building
// ============================================================================

/**
 * Build a resource manifest for an agent.
 */
export async function buildResourceManifest(
  projectId: string,
  agentId: string,
): Promise<ResourceManifest> {
  const log = getLogger().child({
    projectId,
    agentId,
    correlationId: getCorrelationId(),
  });

  // Get file reservations for this agent
  const fileReservations: ResourceManifest["fileReservations"] = [];
  let cursor: string | undefined;
  do {
    const page = await reservationService.listReservations({
      projectId,
      agentId,
      limit: 100,
      ...(cursor && { startingAfter: cursor }),
    });
    fileReservations.push(
      ...page.reservations.map((reservation) => ({
        reservationId: reservation.id,
        patterns: [...reservation.patterns],
        mode: reservation.mode,
        expiresAt: new Date(reservation.expiresAt),
      })),
    );
    if (!page.hasMore) break;
    if (!page.nextCursor || page.nextCursor === cursor) {
      throw new Error(
        "Reservation pagination did not advance while building handoff manifest",
      );
    }
    cursor = page.nextCursor;
  } while (cursor);

  const checkpoints = await checkpointService.getAgentCheckpoints(agentId);

  const manifest: ResourceManifest = {
    fileReservations,
    checkpoints: checkpoints.map((checkpoint) => ({
      checkpointId: checkpoint.id,
      description: checkpoint.description ?? "",
      createdAt: checkpoint.createdAt,
    })),
    pendingMessages: [],
    activeSubscriptions: [],
  };

  log.debug(
    {
      reservations: fileReservations.length,
    },
    "Built resource manifest",
  );

  return manifest;
}
