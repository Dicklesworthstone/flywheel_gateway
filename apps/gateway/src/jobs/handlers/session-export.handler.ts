import { z } from "zod";
import {
  createCheckpointArchive,
  getCheckpoint,
  getLatestCheckpoint,
} from "../../services/checkpoint";
import { JobValidationError } from "../../services/job.service";
import type { JobContext, JobHandler } from "../../types/job.types";

const inputSchema = z
  .object({
    sessionId: z.string().min(1).optional(),
    checkpointId: z.string().min(1).optional(),
  })
  .strict();

type ExportInput = z.infer<typeof inputSchema>;

/** Produce the same self-contained recovery archive accepted by checkpoint import. */
export class SessionExportHandler implements JobHandler<ExportInput> {
  readonly recovery = "retry" as const;

  async validate(input: unknown) {
    const parsed = inputSchema.safeParse(input);
    return parsed.success
      ? { valid: true, errors: [] }
      : {
          valid: false,
          errors: parsed.error.issues.map((issue) => issue.message),
        };
  }

  async execute(context: JobContext<ExportInput>) {
    const { job, input } = context;
    const sessionId = job.sessionId ?? input.sessionId ?? job.agentId;
    if (
      !sessionId ||
      [input.sessionId, job.agentId].some((id) => id && id !== sessionId)
    ) {
      throw new JobValidationError([
        "Specify one consistent sessionId for the export",
      ]);
    }
    await context.setStage("exporting checkpoint");
    const checkpoint = input.checkpointId
      ? await getCheckpoint(input.checkpointId)
      : await getLatestCheckpoint(sessionId);
    if (!checkpoint || checkpoint.agentId !== sessionId) {
      throw new JobValidationError([
        "No matching saved checkpoint for this session",
      ]);
    }
    context.throwIfCancelled();
    const archive = await createCheckpointArchive(checkpoint);
    await context.updateProgress(1, 1, "Recovery archive ready");
    return archive;
  }
}
