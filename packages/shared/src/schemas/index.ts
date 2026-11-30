import { z } from "zod";

/**
 * Opt-in policy selection for a brand-new agent. Explicit provider/model/driver
 * fields on the creation request remain pins. Existing sessions and recovery
 * imports never use this option.
 */
export const AgentRoutingOptionsSchema = z
  .object({
    enabled: z.boolean(),
    taskType: z.string().trim().min(1).max(120).optional(),
    agentTags: z
      .record(z.string().min(1).max(80), z.string().max(300))
      .refine(
        (tags) => Object.keys(tags).length <= 32,
        "At most 32 agent tags are allowed",
      )
      .optional(),
  })
  .strict();

export type AgentRoutingOptions = z.infer<typeof AgentRoutingOptionsSchema>;
