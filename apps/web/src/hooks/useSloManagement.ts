import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { useUiStore } from "../stores/ui";

const sourceSchema = z.enum(["http", "synthetic"]);
const windowSchema = z.enum(["1h", "6h", "24h"]);
const timestamp = z.string().datetime({ offset: true });
const count = z.number().int().nonnegative();
const nullableNumber = z.number().nonnegative().nullable();
const definitionFields = {
  name: z.string().trim().min(1, "Enter a name for this objective.").max(120),
  target: z
    .string()
    .trim()
    .min(1, "Enter a target.")
    .max(512)
    .regex(
      /^[^\x00-\x1f\x7f]+$/,
      "The target cannot contain control characters.",
    ),
  source: sourceSchema,
  objectiveMs: z
    .number()
    .positive("Latency must be greater than zero.")
    .max(86_400_000),
  errorBudgetPercent: z
    .number()
    .min(0.01, "Error budget must be between 0.01% and 50%.")
    .max(50, "Error budget must be between 0.01% and 50%."),
  window: windowSchema,
};

export const SloDefinitionInputSchema = z
  .object({
    ...definitionFields,
    id: z.string().min(1).max(128).optional(),
  })
  .superRefine((value, context) => {
    if (
      value.source === "http" &&
      !/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) \/[^\s?#]*$/.test(
        value.target,
      )
    ) {
      context.addIssue({
        code: "custom",
        path: ["target"],
        message:
          "Use an HTTP method and route template, such as GET /agents/:id, without a query string.",
      });
    }
  });

const definitionSchema = z.object({
  ...definitionFields,
  id: z.string().min(1),
  revision: z.number().int().positive(),
  createdAt: timestamp,
  updatedAt: timestamp,
});
const evaluationSchema = z
  .object({
    slo: definitionSchema,
    source: sourceSchema,
    state: z.enum(["healthy", "breached", "no_data"]),
    sampleCount: count,
    violationCount: count,
    errorCount: count,
    p50Ms: nullableNumber,
    p95Ms: nullableNumber,
    p99Ms: nullableNumber,
    violationRatePercent: nullableNumber,
    burnRate: nullableNumber,
    breached: z.boolean(),
    percentileApproximate: z.literal(true),
    evaluatedAt: timestamp,
    windowStart: timestamp,
    lastSampleAt: timestamp.nullable(),
  })
  .refine(
    (value) =>
      value.source === value.slo.source &&
      value.violationCount <= value.sampleCount &&
      value.errorCount <= value.violationCount &&
      (value.state === "breached") === value.breached &&
      (value.sampleCount === 0
        ? value.state === "no_data" &&
          value.burnRate === null &&
          value.violationRatePercent === null
        : value.state !== "no_data" &&
          value.burnRate !== null &&
          value.violationRatePercent !== null),
  );
const observedTargetSchema = z.object({
  target: z.string().min(1),
  source: sourceSchema,
  firstSeenAt: timestamp,
  lastSeenAt: timestamp,
  sampleCount: count,
});

export type SloDefinition = z.infer<typeof definitionSchema>;
export type SloDefinitionInput = z.infer<typeof SloDefinitionInputSchema>;
export type SloEvaluation = z.infer<typeof evaluationSchema>;

const managementKey = ["dashboard", "slo-management"] as const;

async function request(path: string, init?: RequestInit): Promise<unknown> {
  if (useUiStore.getState().mockMode)
    throw new Error("Turn off mock mode to manage live objectives.");
  const response = await fetch(`/api/slo${path}`, init);
  if (response.status === 204) return undefined;
  const body = await response.json().catch(() => undefined);
  if (!response.ok) {
    const detail =
      typeof body?.error?.message === "string"
        ? body.error.message
        : "Request failed";
    const access =
      response.status === 403 ? "Administrator access required. " : "";
    throw new Error(`${access}${detail} (HTTP ${response.status}).`);
  }
  if (!body || typeof body !== "object" || !("data" in body))
    throw new Error("The gateway returned an invalid SLO response.");
  return body.data;
}

function parse<T>(schema: z.ZodType<T>, value: unknown, label: string): T {
  const result = schema.safeParse(value);
  if (!result.success)
    throw new Error(
      `The gateway returned invalid ${label}. Refresh to try again.`,
    );
  return result.data;
}

export function useSloManagement() {
  const mockMode = useUiStore((state) => state.mockMode);
  const client = useQueryClient();
  const options = {
    enabled: !mockMode,
    retry: false,
    staleTime: 15_000,
    refetchInterval: mockMode ? (false as const) : 30_000,
  };
  const definitions = useQuery({
    ...options,
    queryKey: [...managementKey, "definitions"],
    queryFn: async ({ signal }) =>
      parse(
        z.array(definitionSchema),
        await request("", { signal }),
        "SLO definitions",
      ),
  });
  const evaluations = useQuery({
    ...options,
    queryKey: [...managementKey, "evaluations"],
    queryFn: async ({ signal }) =>
      parse(
        z.array(evaluationSchema),
        await request("/status", { signal }),
        "SLO evaluations",
      ),
  });
  const targets = useQuery({
    ...options,
    queryKey: [...managementKey, "targets"],
    queryFn: async ({ signal }) =>
      parse(
        z.array(observedTargetSchema),
        await request("/targets", { signal }),
        "observed targets",
      ),
  });
  async function refresh() {
    if (useUiStore.getState().mockMode) return;
    await Promise.all([
      client.invalidateQueries({ queryKey: managementKey }),
      client.invalidateQueries({
        queryKey: ["dashboard", "telemetry", "slo/status"],
      }),
    ]);
  }
  const save = useMutation({
    retry: false,
    mutationFn: async (input: SloDefinitionInput) =>
      parse(
        definitionSchema,
        await request("", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(SloDefinitionInputSchema.parse(input)),
        }),
        "saved SLO definition",
      ),
    onSuccess: refresh,
  });
  const remove = useMutation({
    retry: false,
    mutationFn: async (id: string) =>
      request(`/${encodeURIComponent(id)}`, { method: "DELETE" }),
    onSuccess: refresh,
  });
  return { definitions, evaluations, targets, save, remove, refresh, mockMode };
}
