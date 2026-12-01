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
  ResourceManifest,
  ResourceTransferReceipt,
  TransferResult,
} from "@flywheel/shared/types";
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
  /** Recheck live agent ownership and handoff authorization before each move. */
  assertCurrent?: () => void;
}

/**
 * Result of transferring a single resource.
 */
// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Publish transfer event to WebSocket.
 */
function publishTransferEvent(
  workspaceId: string,
  eventType: MessageType,
  payload: Record<string, unknown>,
): void {
  const hub = getHub();
  const channel: Channel = { type: "workspace:handoffs", workspaceId };
  hub.publish(channel, eventType, payload, { workspaceId });
}

// ============================================================================
// Resource Transfer
// ============================================================================

/**
 * Transfer all resources from source to target agent.
 */
export async function transferResources(
  handoff: HandoffRecord,
  options?: TransferOptions,
): Promise<TransferResult> {
  const log = getLogger().child({
    handoffId: handoff.id,
    sourceAgentId: handoff.request.sourceAgentId,
    targetAgentId: handoff.acknowledgment?.receivingAgentId,
    correlationId: getCorrelationId(),
  });

  const targetAgentId = handoff.acknowledgment?.receivingAgentId;
  if (!targetAgentId) {
    return {
      success: false,
      transferredResources: 0,
      failedResources: [],
      error: "No receiving agent for transfer",
    };
  }

  if (targetAgentId === handoff.request.sourceAgentId) {
    return {
      success: false,
      transferredResources: 0,
      failedResources: [],
      error: "Source and receiving agents must be different",
    };
  }

  const manifest = handoff.request.resourceManifest;
  const results: ResourceTransferReceipt[] = [];
  handoff.transferReceipts = results;
  const allowPartial =
    options?.allowPartial ?? handoff.request.preferences.allowPartialTransfer;

  const totalResources =
    manifest.fileReservations.length +
    manifest.checkpoints.length +
    manifest.pendingMessages.length +
    manifest.activeSubscriptions.length;

  let transferredCount = 0;

  // Do not move owned resources when the manifest includes a resource we cannot
  // transfer. Never turn these entries into successful no-ops.
  const unsupported = [
    ...manifest.pendingMessages.map((message) => message.messageId),
    ...manifest.activeSubscriptions.map(
      (subscription) => subscription.subscriptionId,
    ),
  ];
  if (!allowPartial && unsupported.length > 0) {
    return {
      success: false,
      transferredResources: 0,
      failedResources: unsupported,
      error: "Agent Mail message and subscription transfers are not supported",
    };
  }

  const startedAt = new Date();
  handoff.transferProgress = {
    totalResources,
    transferredResources: 0,
    startedAt,
  };
  const deadline = Math.min(
    handoff.request.expiresAt.getTime(),
    options?.timeoutMs === undefined
      ? Number.POSITIVE_INFINITY
      : startedAt.getTime() + options.timeoutMs,
  );
  const ensureTransferActive = () => {
    options?.assertCurrent?.();
    if (handoff.phase !== "transfer") {
      throw new Error(`Handoff is no longer transferring (${handoff.phase})`);
    }
    if (Date.now() >= deadline) {
      throw new Error("Resource transfer timed out");
    }
  };
  const reportProgress = (
    currentResource: string,
    phase: "reservations" | "checkpoints" | "messages" | "subscriptions",
  ) => {
    if (handoff.transferProgress) {
      handoff.transferProgress.transferredResources = transferredCount;
      handoff.transferProgress.currentResource = currentResource;
    }
    options?.onProgress?.({
      totalResources,
      transferredResources: transferredCount,
      currentResource,
      phase,
    });
  };
  const failTransfer = async (error: string): Promise<TransferResult> => {
    const rollbackFailures = await rollbackTransfer(handoff, results);
    const failure = buildFailureResult(results, error);
    if (rollbackFailures.length > 0) {
      failure.failedResources = [
        ...new Set([...failure.failedResources, ...rollbackFailures]),
      ];
      failure.error = `${error}; rollback failed for: ${rollbackFailures.join(", ")}`;
    }
    if (handoff.transferProgress) {
      handoff.transferProgress.transferredResources =
        failure.transferredResources;
    }
    handoff.auditTrail.push({
      timestamp: new Date(),
      event: "handoff_transfer_rolled_back",
      details: {
        failedResources: failure.failedResources,
        rollbackFailures,
        remainingTransferredResources: failure.transferredResources,
      },
    });
    return failure;
  };

  try {
    ensureTransferActive();
  } catch (error) {
    return failTransfer(String(error));
  }

  log.info(
    {
      totalResources,
      reservations: manifest.fileReservations.length,
      checkpoints: manifest.checkpoints.length,
      messages: manifest.pendingMessages.length,
      subscriptions: manifest.activeSubscriptions.length,
    },
    "Starting resource transfer",
  );

  // Publish transfer started event
  publishTransferEvent(handoff.request.projectId, "handoff.transfer_started", {
    handoffId: handoff.id,
    totalResources,
    startedAt: new Date().toISOString(),
  });

  // 1. Move the complete reservation group together. Individual moves can
  // otherwise split overlapping exclusive leases across source and receiver.
  if (manifest.fileReservations.length > 0) {
    try {
      ensureTransferActive();
      const result = await reservationService.transferReservations({
        reservationIds: manifest.fileReservations.map(
          (reservation) => reservation.reservationId,
        ),
        sourceAgentId: handoff.request.sourceAgentId,
        targetAgentId,
        projectId: handoff.request.projectId,
      });
      // Journal the complete batch before invoking callbacks or yielding again.
      for (const reservation of manifest.fileReservations) {
        results.push({
          resourceId: reservation.reservationId,
          resourceType: "reservation",
          success: result.transferred,
          ...(result.error && { error: result.error }),
        });
      }
      if (!result.transferred && !allowPartial) {
        return failTransfer(result.error ?? "Reservation transfer failed");
      }

      if (result.transferred) {
        transferredCount += manifest.fileReservations.length;
      }

      for (const reservation of manifest.fileReservations) {
        reportProgress(reservation.reservationId, "reservations");
      }
      ensureTransferActive();
    } catch (error) {
      for (const reservation of manifest.fileReservations) {
        results.push({
          resourceId: reservation.reservationId,
          resourceType: "reservation",
          success: false,
          error: String(error),
        });
      }

      if (
        !allowPartial ||
        handoff.phase !== "transfer" ||
        Date.now() >= deadline
      ) {
        return failTransfer(`Reservation transfer failed: ${String(error)}`);
      }
    }
  }

  // 2. Transfer checkpoint ownership
  for (const checkpoint of manifest.checkpoints) {
    try {
      ensureTransferActive();
      const result = await transferCheckpointOwnership(
        checkpoint.checkpointId,
        handoff.request.sourceAgentId,
        targetAgentId,
      );

      const transferResult: ResourceTransferReceipt = {
        resourceId: checkpoint.checkpointId,
        resourceType: "checkpoint",
        success: result.success,
      };
      if (result.error) transferResult.error = result.error;
      results.push(transferResult);
      if (!result.success && !allowPartial) {
        return failTransfer(result.error ?? "Checkpoint transfer failed");
      }

      if (result.success) {
        transferredCount++;
      }

      reportProgress(checkpoint.checkpointId, "checkpoints");
      ensureTransferActive();
    } catch (error) {
      results.push({
        resourceId: checkpoint.checkpointId,
        resourceType: "checkpoint",
        success: false,
        error: String(error),
      });

      if (
        !allowPartial ||
        handoff.phase !== "transfer" ||
        Date.now() >= deadline
      ) {
        return failTransfer(`Checkpoint transfer failed: ${String(error)}`);
      }
    }
  }

  // 3. Forward pending messages
  for (const message of manifest.pendingMessages) {
    try {
      ensureTransferActive();
      const result = await forwardMessage(message.messageId, targetAgentId);

      const transferResult: ResourceTransferReceipt = {
        resourceId: message.messageId,
        resourceType: "message",
        success: result.success,
      };
      if (result.error) transferResult.error = result.error;
      results.push(transferResult);
      if (!result.success && !allowPartial) {
        return failTransfer(result.error ?? "Message forwarding failed");
      }

      if (result.success) {
        transferredCount++;
      }

      reportProgress(message.messageId, "messages");
      ensureTransferActive();
    } catch (error) {
      results.push({
        resourceId: message.messageId,
        resourceType: "message",
        success: false,
        error: String(error),
      });

      if (
        !allowPartial ||
        handoff.phase !== "transfer" ||
        Date.now() >= deadline
      ) {
        return failTransfer(`Message forwarding failed: ${String(error)}`);
      }
    }
  }

  // 4. Transfer subscriptions
  for (const subscription of manifest.activeSubscriptions) {
    try {
      ensureTransferActive();
      const result = await transferSubscription(
        subscription.subscriptionId,
        handoff.request.sourceAgentId,
        targetAgentId,
      );

      const transferResult: ResourceTransferReceipt = {
        resourceId: subscription.subscriptionId,
        resourceType: "subscription",
        success: result.success,
      };
      if (result.error) transferResult.error = result.error;
      results.push(transferResult);
      if (!result.success && !allowPartial) {
        return failTransfer(result.error ?? "Subscription transfer failed");
      }

      if (result.success) {
        transferredCount++;
      }

      reportProgress(subscription.subscriptionId, "subscriptions");
      ensureTransferActive();
    } catch (error) {
      results.push({
        resourceId: subscription.subscriptionId,
        resourceType: "subscription",
        success: false,
        error: String(error),
      });

      if (
        !allowPartial ||
        handoff.phase !== "transfer" ||
        Date.now() >= deadline
      ) {
        return failTransfer(`Subscription transfer failed: ${String(error)}`);
      }
    }
  }

  // Partial resource failures may be allowed; a cancelled or expired handoff
  // must always stop and restore ownership, including after the last callback.
  try {
    ensureTransferActive();
  } catch (error) {
    return failTransfer(String(error));
  }

  const failedResources = results
    .filter((r) => !r.success)
    .map((r) => r.resourceId);

  const success = failedResources.length === 0;

  log.info(
    {
      success,
      transferredCount,
      failedCount: failedResources.length,
    },
    "Resource transfer completed",
  );

  // Publish transfer completed event
  publishTransferEvent(
    handoff.request.projectId,
    "handoff.transfer_completed",
    {
      handoffId: handoff.id,
      success,
      transferredResources: transferredCount,
      failedResources: failedResources.length,
      completedAt: new Date().toISOString(),
    },
  );

  const result: TransferResult = {
    success,
    transferredResources: transferredCount,
    failedResources,
    transfers: results,
  };
  if (!success) {
    result.error = `${failedResources.length} resources failed to transfer`;
  }
  return result;
}

/**
 * Build failure result from partial results.
 */
function buildFailureResult(
  results: ResourceTransferReceipt[],
  error: string,
): TransferResult {
  const transferred = results.filter((r) => r.success && !r.rolledBack).length;
  const failed = [
    ...new Set(results.filter((r) => !r.success).map((r) => r.resourceId)),
  ];

  return {
    success: false,
    transferredResources: transferred,
    failedResources: failed,
    transfers: results,
    error,
  };
}

// ============================================================================
// Individual Resource Transfers
// ============================================================================

/**
 * Transfer checkpoint ownership to target agent.
 */
async function transferCheckpointOwnership(
  checkpointId: string,
  sourceAgentId: string,
  targetAgentId: string,
): Promise<{ success: boolean; error?: string }> {
  const log = getLogger().child({
    checkpointId,
    sourceAgentId,
    targetAgentId,
    correlationId: getCorrelationId(),
  });

  try {
    const checkpoint = await checkpointService.getCheckpoint(checkpointId);
    if (!checkpoint) {
      return { success: false, error: "Checkpoint not found" };
    }

    if (checkpoint.agentId !== sourceAgentId) {
      return {
        success: false,
        error: `Source agent does not own checkpoint (owned by ${checkpoint.agentId})`,
      };
    }

    await checkpointService.transferCheckpoint(
      checkpointId,
      targetAgentId,
      sourceAgentId,
    );

    log.info("Checkpoint ownership transferred");
    return { success: true };
  } catch (error) {
    log.error({ error }, "Failed to transfer checkpoint");
    return { success: false, error: String(error) };
  }
}

/**
 * Forward a pending message to target agent.
 */
async function forwardMessage(
  messageId: string,
  targetAgentId: string,
): Promise<{ success: boolean; error?: string }> {
  const log = getLogger().child({
    messageId,
    targetAgentId,
    correlationId: getCorrelationId(),
  });

  log.warn("Agent Mail message forwarding is not supported");
  return {
    success: false,
    error: "Agent Mail message forwarding is not supported",
  };
}

/**
 * Transfer a subscription to target agent.
 */
async function transferSubscription(
  subscriptionId: string,
  sourceAgentId: string,
  targetAgentId: string,
): Promise<{ success: boolean; error?: string }> {
  const log = getLogger().child({
    subscriptionId,
    sourceAgentId,
    targetAgentId,
    correlationId: getCorrelationId(),
  });

  log.warn("Subscription transfer is not supported");
  return { success: false, error: "Subscription transfer is not supported" };
}

// ============================================================================
// Rollback Operations
// ============================================================================

/**
 * Rollback a failed transfer.
 */
export async function rollbackTransfer(
  handoff: HandoffRecord,
  completedTransfers: ResourceTransferReceipt[],
): Promise<string[]> {
  const log = getLogger().child({
    handoffId: handoff.id,
    correlationId: getCorrelationId(),
  });

  log.warn(
    { completedCount: completedTransfers.length },
    "Rolling back transfer",
  );

  const targetAgentId = handoff.acknowledgment?.receivingAgentId;
  if (!targetAgentId) {
    log.warn("No target agent for rollback");
    return completedTransfers
      .filter((transfer) => transfer.success && !transfer.rolledBack)
      .map((transfer) => transfer.resourceId);
  }

  const failedResources: string[] = [];
  const reservationTransfers = completedTransfers.filter(
    (transfer) =>
      transfer.resourceType === "reservation" &&
      transfer.success &&
      !transfer.rolledBack,
  );

  // Rollback in reverse order (use spread to avoid mutating caller's array)
  for (const transfer of [...completedTransfers].reverse()) {
    if (!transfer.success || transfer.rolledBack) continue;
    if (transfer.resourceType === "reservation") continue;

    try {
      let result: { success: boolean; error?: string };
      switch (transfer.resourceType) {
        case "checkpoint":
          // Transfer ownership back
          result = await transferCheckpointOwnership(
            transfer.resourceId,
            targetAgentId,
            handoff.request.sourceAgentId,
          );
          break;

        default:
          result = {
            success: false,
            error: "Resource does not support rollback",
          };
      }
      if (!result.success) {
        failedResources.push(transfer.resourceId);
        log.error(
          { resourceId: transfer.resourceId, error: result.error },
          "Failed to rollback resource",
        );
      } else {
        transfer.rolledBack = true;
      }
    } catch (error) {
      failedResources.push(transfer.resourceId);
      log.error(
        {
          resourceId: transfer.resourceId,
          resourceType: transfer.resourceType,
          error,
        },
        "Failed to rollback resource",
      );
    }
  }

  if (reservationTransfers.length > 0) {
    try {
      const result = await reservationService.transferReservations({
        reservationIds: reservationTransfers.map(
          (transfer) => transfer.resourceId,
        ),
        projectId: handoff.request.projectId,
        sourceAgentId: targetAgentId,
        targetAgentId: handoff.request.sourceAgentId,
      });
      if (result.transferred) {
        for (const transfer of reservationTransfers) transfer.rolledBack = true;
      } else {
        failedResources.push(
          ...reservationTransfers.map((transfer) => transfer.resourceId),
        );
        log.error(
          { error: result.error, reservationIds: result.failedReservationIds },
          "Failed to rollback reservation group",
        );
      }
    } catch (error) {
      failedResources.push(
        ...reservationTransfers.map((transfer) => transfer.resourceId),
      );
      log.error({ error }, "Failed to rollback reservation group");
    }
  }

  log.info({ failedResources }, "Rollback completed");
  return failedResources;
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
