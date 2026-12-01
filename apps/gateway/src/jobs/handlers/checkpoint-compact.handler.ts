/**
 * Queued checkpoint maintenance for one agent.
 *
 * Reuses the checkpoint service's transactional retention and delta-chain
 * compaction. Cancellation is checked before the atomic maintenance operation;
 * it cannot interrupt or roll back a SQLite transaction already in progress.
 */

import { z } from "zod";
import { getCompactionService } from "../../services/checkpoint-compaction.service";
import { JobValidationError } from "../../services/job.service";
import type { JobContext, JobHandler } from "../../types/job.types";

const inputSchema = z
  .object({
    agentId: z.string().min(1).optional(),
  })
  .strict();

type CheckpointCompactInput = z.infer<typeof inputSchema>;

export class CheckpointCompactHandler
  implements JobHandler<CheckpointCompactInput>
{
  async validate(input: unknown) {
    const parsed = inputSchema.safeParse(input);
    return parsed.success
      ? { valid: true, errors: [] }
      : {
          valid: false,
          errors: parsed.error.issues.map((issue) => issue.message),
        };
  }

  async execute(context: JobContext<CheckpointCompactInput>) {
    const { job, input } = context;
    const agentId = job.agentId ?? job.sessionId ?? input.agentId;
    if (
      !agentId ||
      [job.agentId, job.sessionId, input.agentId].some(
        (id) => id !== undefined && id !== agentId,
      )
    ) {
      throw new JobValidationError([
        "Specify one consistent agentId or sessionId for checkpoint compaction",
      ]);
    }

    await context.setStage("inspecting checkpoints");
    const compaction = getCompactionService();
    const before = await compaction.getStorageStats(agentId);
    if (before.totalCheckpoints === 0) {
      throw new JobValidationError([
        "No saved checkpoints exist for the requested agent",
      ]);
    }

    await context.updateProgress(0, 1, "Compacting checkpoint chains");
    context.throwIfCancelled();
    // compactAgent performs its writes synchronously under one SQLite write
    // transaction. A cancellation never leaves a partially compacted chain.
    const result = await compaction.compactAgent(agentId);
    context.throwIfCancelled();
    const after = await compaction.getStorageStats(agentId);
    await context.updateProgress(1, 1, "Checkpoint maintenance complete");

    return {
      ...result,
      storageBefore: {
        totalCheckpoints: before.totalCheckpoints,
        deltaCheckpoints: before.deltaCheckpoints,
        totalSizeEstimate: before.totalSizeEstimate,
      },
      storageAfter: {
        totalCheckpoints: after.totalCheckpoints,
        deltaCheckpoints: after.deltaCheckpoints,
        totalSizeEstimate: after.totalSizeEstimate,
      },
    };
  }
}
