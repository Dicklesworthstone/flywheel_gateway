import type { ValidationFieldError } from "@flywheel/shared/errors";
import {
  createGatewayError,
  createValidationError,
  toGatewayError,
} from "@flywheel/shared/errors";
import { z } from "zod";

export type AgentMailPriority = "low" | "normal" | "high" | "urgent";

export interface AgentMailClientErrorDetails {
  tool?: string;
  issues?: z.ZodIssue[];
  cause?: unknown;
  /** A failed transport response is not proof that a mutation did not commit. */
  outcome?: "not_started" | "unknown";
  remoteCode?: string;
}

export class AgentMailClientError extends Error {
  readonly kind:
    | "input_validation"
    | "response_validation"
    | "transport"
    | "tool_error";
  readonly details?: AgentMailClientErrorDetails;

  constructor(
    kind: AgentMailClientError["kind"],
    message: string,
    details?: AgentMailClientErrorDetails,
  ) {
    super(message);
    this.name = "AgentMailClientError";
    this.kind = kind;
    if (details) {
      this.details = details;
    }
  }
}

export interface AgentMailToolCallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  correlationId?: string;
  requestId?: string;
}

export type AgentMailToolCaller = (
  toolName: string,
  input: unknown,
  options?: AgentMailToolCallOptions,
) => Promise<unknown>;

export type AgentMailResourceReader = (
  uri: string,
  options?: AgentMailToolCallOptions,
) => Promise<unknown>;

export interface AgentMailClientOptions {
  callTool: AgentMailToolCaller;
  readResource?: AgentMailResourceReader;
  toolPrefix?: string;
  /** Default lease duration. Messages do not have a native TTL argument. */
  defaultTtlSeconds?: number;
}

const PrioritySchema = z.enum(["low", "normal", "high", "urgent"]);

const IdentifierSchema = z.number().int().positive().safe();
const NameSchema = z.string().trim().min(1);
const IdempotencyKeySchema = z.string().min(1).max(255).optional();
const TimestampSchema = z.string().min(1);

const MessageSchema = z
  .object({
    id: IdentifierSchema,
    project_id: IdentifierSchema.optional(),
    sender_id: IdentifierSchema.optional(),
    from: NameSchema,
    subject: z.string(),
    importance: PrioritySchema,
    ack_required: z.boolean(),
    created_ts: TimestampSchema.nullable(),
    thread_id: z.string().nullable().optional(),
    body_md: z.string().optional(),
    read_at: z.string().nullable().optional(),
    read_ts: z.string().nullable().optional(),
    ack_ts: z.string().nullable().optional(),
  })
  .passthrough();

const EnsureProjectInputSchema = z.object({
  human_key: NameSchema,
  identity_mode: z.string().optional(),
  project_token: z.string().optional(),
  registration_token: z.string().optional(),
});

const EnsureProjectOutputSchema = z
  .object({
    id: IdentifierSchema,
    slug: NameSchema,
    human_key: NameSchema,
    project_token: z.string().optional(),
  })
  .passthrough();

const RegisterAgentInputSchema = z.object({
  project_key: NameSchema,
  program: NameSchema,
  model: NameSchema,
  name: NameSchema.optional(),
  task_description: z.string().optional(),
  attachments_policy: z.enum(["auto", "inline", "file"]).optional(),
  project_token: z.string().optional(),
  registration_token: z.string().optional(),
});

const RegisterAgentOutputSchema = z
  .object({
    id: IdentifierSchema,
    name: NameSchema,
    program: NameSchema,
    model: NameSchema,
    registration_token: z.string().optional(),
  })
  .passthrough();

const SendMessageInputSchema = z.object({
  project_key: NameSchema,
  sender_name: NameSchema,
  to: z.array(NameSchema),
  subject: NameSchema,
  body_md: z.string(),
  cc: z.array(NameSchema).optional(),
  bcc: z.array(NameSchema).optional(),
  importance: PrioritySchema.optional(),
  ack_required: z.boolean().optional(),
  thread_id: NameSchema.optional(),
  topic: NameSchema.optional(),
  attachment_paths: z.array(z.string()).optional(),
  convert_images: z.boolean().optional(),
  broadcast: z.boolean().optional(),
  auto_contact_if_blocked: z.boolean().optional(),
  sender_token: z.string().optional(),
  idempotency_key: IdempotencyKeySchema,
});

const DeliverySchema = z.object({
  project: NameSchema,
  payload: MessageSchema.extend({
    body_md: z.string(),
    to: z.array(NameSchema),
    cc: z.array(NameSchema).optional(),
    bcc: z.array(NameSchema).optional(),
  }),
});

const DeliveryOutputSchema = z
  .object({
    deliveries: z.array(DeliverySchema),
    count: z.number().int().nonnegative(),
    delivery_errors: z.array(z.unknown()).optional(),
  })
  .passthrough()
  .refine((value) => value.count === value.deliveries.length, {
    message: "Delivery count must match the actual delivery receipts",
    path: ["count"],
  });

const RedactedDeliverySchema = z
  .object({
    receipt_mode: z.literal("redacted"),
    project: NameSchema,
    message_id: IdentifierSchema,
    target_outcomes: z
      .array(
        z.object({
          recipient: NameSchema,
          kind: z.enum(["to", "cc", "bcc"]),
          outcome: z.literal("delivered"),
        }),
      )
      .min(1),
  })
  .passthrough();

const SendMessageOutputSchema = z.union([
  DeliveryOutputSchema,
  RedactedDeliverySchema,
]);

const ReplyInputSchema = z.object({
  project_key: NameSchema,
  message_id: IdentifierSchema,
  sender_name: NameSchema,
  body_md: z.string(),
  to: z.array(NameSchema).optional(),
  cc: z.array(NameSchema).optional(),
  bcc: z.array(NameSchema).optional(),
  subject_prefix: z.string().optional(),
  importance: PrioritySchema.optional(),
  ack_required: z.boolean().optional(),
  sender_token: z.string().optional(),
  idempotency_key: IdempotencyKeySchema,
});

const ReplyOutputSchema = z.union([
  DeliveryOutputSchema,
  RedactedDeliverySchema.extend({ reply_to: IdentifierSchema }),
]);

const MarkReadInputSchema = z.object({
  project_key: z.string().min(1),
  agent_name: z.string().min(1),
  message_id: IdentifierSchema,
  registration_token: z.string().optional(),
});

const MarkReadOutputSchema = z
  .object({
    message_id: z.number(),
    read: z.boolean(),
    read_at: z.string().nullable(),
  })
  .passthrough();

const AcknowledgeInputSchema = z.object({
  project_key: z.string().min(1),
  agent_name: z.string().min(1),
  message_id: IdentifierSchema,
  registration_token: z.string().optional(),
  idempotency_key: IdempotencyKeySchema,
});

const AcknowledgeOutputSchema = z
  .object({
    message_id: z.number(),
    acknowledged: z.boolean(),
    acknowledged_at: z.string().nullable(),
    read_at: z.string().nullable(),
  })
  .passthrough();

const SearchMessagesInputSchema = z.object({
  project_key: z.string().min(1),
  query: z.string().min(1),
  limit: z.number().int().positive().optional(),
  agent_name: NameSchema.optional(),
  registration_token: z.string().optional(),
});

const SearchMessagesOutputSchema = z.array(
  z
    .object({
      id: z.number(),
      subject: z.string(),
      importance: z.string(),
      ack_required: z.boolean(),
      created_ts: z.string(),
      thread_id: z.string().nullable().optional(),
      from: z.string(),
    })
    .passthrough(),
);

const SummarizeThreadInputSchema = z.object({
  project_key: z.string().min(1),
  thread_id: z.string().min(1),
  include_examples: z.boolean().optional(),
  llm_mode: z.boolean().optional(),
});

const SummarizeThreadOutputSchema = z
  .object({
    thread_id: z.string(),
    summary: z
      .object({
        participants: z.array(z.string()),
        key_points: z.array(z.string()),
        action_items: z.array(z.string()),
      })
      .passthrough(),
  })
  .passthrough();

const ReleaseReservationsInputSchema = z.object({
  project_key: z.string().min(1),
  agent_name: z.string().min(1),
  paths: z.array(z.string()).optional(),
  file_reservation_ids: z.array(IdentifierSchema).optional(),
  registration_token: z.string().optional(),
  idempotency_key: IdempotencyKeySchema,
});

const ReleaseReservationsOutputSchema = z
  .object({
    released: z.number(),
    released_at: z.string(),
  })
  .passthrough();

const RenewReservationsInputSchema = z.object({
  project_key: z.string().min(1),
  agent_name: z.string().min(1),
  extend_seconds: z.number().int().min(60).optional(),
  paths: z.array(z.string()).optional(),
  file_reservation_ids: z.array(IdentifierSchema).optional(),
  registration_token: z.string().optional(),
});

const RenewReservationsOutputSchema = z
  .object({
    renewed: z.number(),
    file_reservations: z.array(
      z
        .object({
          id: z.number(),
          path_pattern: z.string(),
          old_expires_ts: z.string(),
          new_expires_ts: z.string(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

const WhoisInputSchema = z.object({
  project_key: z.string().min(1),
  agent_name: z.string().min(1),
  include_recent_commits: z.boolean().optional(),
  commit_limit: z.number().int().optional(),
});

const WhoisOutputSchema = z
  .object({
    id: z.number(),
    name: z.string(),
    program: z.string(),
    model: z.string(),
    task_description: z.string().optional(),
  })
  .passthrough();

const HealthInputSchema = z.object({});

const HealthOutputSchema = z
  .object({
    status: z.string(),
    environment: z.string().optional(),
  })
  .passthrough();

const FetchInboxInputSchema = z.object({
  project_key: NameSchema,
  agent_name: NameSchema,
  limit: z.number().int().min(1).max(1000).optional(),
  since_ts: z.string().optional(),
  urgent_only: z.boolean().optional(),
  unread_only: z.boolean().optional(),
  include_bodies: z.boolean().optional(),
  topic: z.string().optional(),
  registration_token: z.string().optional(),
});

const FetchInboxOutputSchema = z.array(MessageSchema);

const RequestFileReservationInputSchema = z.object({
  project_key: NameSchema,
  agent_name: NameSchema,
  paths: z.array(NameSchema).min(1),
  exclusive: z.boolean().optional(),
  ttl_seconds: z.number().int().min(60).optional(),
  reason: z.string().optional(),
  registration_token: z.string().optional(),
  idempotency_key: IdempotencyKeySchema,
});

const ReservationSchema = z
  .object({
    id: IdentifierSchema,
    path_pattern: NameSchema,
    exclusive: z.boolean(),
    reason: z.string().optional(),
    expires_ts: TimestampSchema,
    created_ts: TimestampSchema.optional(),
    released_ts: TimestampSchema.nullable().optional(),
    agent: NameSchema.nullable().optional(),
  })
  .passthrough();

const ReservationResourceSchema = ReservationSchema.extend({
  agent: NameSchema.nullable(),
  agent_id: IdentifierSchema.nullable().optional(),
  created_ts: TimestampSchema,
});

const RequestFileReservationOutputSchema = z
  .object({
    granted: z.array(ReservationSchema),
    conflicts: z.array(
      z
        .object({
          path: z.string(),
          holders: z.array(z.record(z.string(), z.unknown())),
        })
        .passthrough(),
    ),
  })
  .passthrough();

const ListFileReservationsInputSchema = z.object({
  project_key: NameSchema,
  active_only: z.boolean().optional(),
});

const AgentDirectorySchema = z
  .object({
    agents: z.array(
      z
        .object({ name: NameSchema, program: NameSchema, model: NameSchema })
        .passthrough(),
    ),
  })
  .passthrough();

const ReadMessageInputSchema = z.object({
  project_key: NameSchema,
  message_id: IdentifierSchema,
  agent: NameSchema.optional(),
  agent_token: z.string().optional(),
});

export interface AgentMailClient {
  ensureProject: (
    input: EnsureProjectInput,
    options?: AgentMailToolCallOptions,
  ) => Promise<z.infer<typeof EnsureProjectOutputSchema>>;
  registerAgent: (
    input: RegisterAgentInput,
    options?: AgentMailToolCallOptions,
  ) => Promise<z.infer<typeof RegisterAgentOutputSchema>>;
  sendMessage: (
    input: SendMessageInput,
    options?: AgentMailToolCallOptions,
  ) => Promise<z.infer<typeof SendMessageOutputSchema>>;
  reply: (
    input: ReplyInput,
    options?: AgentMailToolCallOptions,
  ) => Promise<z.infer<typeof ReplyOutputSchema>>;
  fetchInbox: (
    input: FetchInboxInput,
    options?: AgentMailToolCallOptions,
  ) => Promise<z.infer<typeof FetchInboxOutputSchema>>;
  requestFileReservation: (
    input: RequestFileReservationInput,
    options?: AgentMailToolCallOptions,
  ) => Promise<z.infer<typeof RequestFileReservationOutputSchema>>;
  listFileReservations: (
    input: ListFileReservationsInput,
    options?: AgentMailToolCallOptions,
  ) => Promise<Array<z.infer<typeof ReservationResourceSchema>>>;
  listAgents: (
    input: { project_key: string },
    options?: AgentMailToolCallOptions,
  ) => Promise<z.infer<typeof AgentDirectorySchema>>;
  readMessage: (
    input: z.infer<typeof ReadMessageInputSchema>,
    options?: AgentMailToolCallOptions,
  ) => Promise<AgentMailMessage>;
  healthCheck: (
    input?: HealthCheckInput,
    options?: AgentMailToolCallOptions,
  ) => Promise<HealthCheckOutput>;
  startSession: (
    input: StartSessionInput,
    options?: AgentMailToolCallOptions,
  ) => Promise<StartSessionOutput>;
  markMessageRead: (
    input: MarkReadInput,
    options?: AgentMailToolCallOptions,
  ) => Promise<MarkReadOutput>;
  acknowledgeMessage: (
    input: AcknowledgeInput,
    options?: AgentMailToolCallOptions,
  ) => Promise<AcknowledgeOutput>;
  searchMessages: (
    input: SearchMessagesInput,
    options?: AgentMailToolCallOptions,
  ) => Promise<SearchMessagesOutput>;
  summarizeThread: (
    input: SummarizeThreadInput,
    options?: AgentMailToolCallOptions,
  ) => Promise<SummarizeThreadOutput>;
  releaseFileReservations: (
    input: ReleaseReservationsInput,
    options?: AgentMailToolCallOptions,
  ) => Promise<ReleaseReservationsOutput>;
  renewFileReservations: (
    input: RenewReservationsInput,
    options?: AgentMailToolCallOptions,
  ) => Promise<RenewReservationsOutput>;
  whois: (
    input: WhoisInput,
    options?: AgentMailToolCallOptions,
  ) => Promise<WhoisOutput>;
}

export type EnsureProjectInput = z.infer<typeof EnsureProjectInputSchema>;
export type RegisterAgentInput = z.infer<typeof RegisterAgentInputSchema>;
export type SendMessageInput = z.infer<typeof SendMessageInputSchema>;
export type ReplyInput = z.infer<typeof ReplyInputSchema>;
export type FetchInboxInput = z.infer<typeof FetchInboxInputSchema>;
export type RequestFileReservationInput = z.infer<
  typeof RequestFileReservationInputSchema
>;
export type AgentMailMessage = z.infer<typeof MessageSchema>;
export type ListFileReservationsInput = z.infer<
  typeof ListFileReservationsInputSchema
>;
export type HealthCheckInput = z.infer<typeof HealthInputSchema>;
export type HealthCheckOutput = z.infer<typeof HealthOutputSchema>;
export type StartSessionInput = Omit<RegisterAgentInput, "project_key"> & {
  human_key: string;
};
export type StartSessionOutput = {
  project: z.infer<typeof EnsureProjectOutputSchema>;
  registration: z.infer<typeof RegisterAgentOutputSchema>;
};
export type MarkReadInput = z.infer<typeof MarkReadInputSchema>;
export type MarkReadOutput = z.infer<typeof MarkReadOutputSchema>;
export type AcknowledgeInput = z.infer<typeof AcknowledgeInputSchema>;
export type AcknowledgeOutput = z.infer<typeof AcknowledgeOutputSchema>;
export type SearchMessagesInput = z.infer<typeof SearchMessagesInputSchema>;
export type SearchMessagesOutput = z.infer<typeof SearchMessagesOutputSchema>;
export type SummarizeThreadInput = z.infer<typeof SummarizeThreadInputSchema>;
export type SummarizeThreadOutput = z.infer<typeof SummarizeThreadOutputSchema>;
export type ReleaseReservationsInput = z.infer<
  typeof ReleaseReservationsInputSchema
>;
export type ReleaseReservationsOutput = z.infer<
  typeof ReleaseReservationsOutputSchema
>;
export type RenewReservationsInput = z.infer<
  typeof RenewReservationsInputSchema
>;
export type RenewReservationsOutput = z.infer<
  typeof RenewReservationsOutputSchema
>;
export type WhoisInput = z.infer<typeof WhoisInputSchema>;
export type WhoisOutput = z.infer<typeof WhoisOutputSchema>;

function zodIssuesToFields(issues: z.ZodIssue[]): ValidationFieldError[] {
  return issues.map((issue) => ({
    path: issue.path.join("."),
    message: issue.message,
    code: issue.code,
  }));
}

export function mapAgentMailError(error: unknown) {
  if (error instanceof AgentMailClientError) {
    const details = {
      ...(error.details?.tool && { tool: error.details.tool }),
      ...(error.details?.outcome && { outcome: error.details.outcome }),
      ...(error.details?.remoteCode && {
        remoteCode: error.details.remoteCode,
      }),
    };
    if (error.kind === "input_validation") {
      const fields = error.details?.issues
        ? zodIssuesToFields(error.details.issues)
        : [];
      return createValidationError("INVALID_REQUEST", fields, {
        ...(details && { details }),
      });
    }

    if (error.kind === "transport" || error.kind === "tool_error") {
      return createGatewayError("SYSTEM_UNAVAILABLE", error.message, {
        ...(details && { details }),
        cause: error.details?.cause ?? error,
      });
    }

    return createGatewayError(
      "SYSTEM_INTERNAL_ERROR",
      "Agent Mail response validation failed",
      {
        ...(details && { details }),
        cause: error,
      },
    );
  }

  return toGatewayError(error, "SYSTEM_INTERNAL_ERROR");
}

function toolName(prefix: string, suffix: string): string {
  return `${prefix}${suffix}`;
}

const MUTATING_TOOLS = [
  "send_message",
  "reply_message",
  "ensure_project",
  "register_agent",
  "file_reservation_paths",
  "release_file_reservations",
  "renew_file_reservations",
  "mark_message_read",
  "acknowledge_message",
];

function uncertainOutcome(
  tool: string,
): Pick<AgentMailClientErrorDetails, "outcome"> {
  return MUTATING_TOOLS.some((name) => tool.endsWith(name))
    ? { outcome: "unknown" }
    : {};
}

async function callToolWithSchema<TInput, TOutput>(
  callTool: AgentMailToolCaller,
  tool: string,
  input: TInput,
  inputSchema: z.ZodType<TInput>,
  outputSchema: z.ZodType<TOutput>,
  options?: AgentMailToolCallOptions,
): Promise<TOutput> {
  const parsedInputResult = inputSchema.safeParse(input);
  if (!parsedInputResult.success) {
    throw new AgentMailClientError(
      "input_validation",
      `Invalid input for ${tool}`,
      {
        tool,
        issues: parsedInputResult.error.issues,
      },
    );
  }

  let rawResult: unknown;
  try {
    rawResult = await callTool(tool, parsedInputResult.data, options);
  } catch (error) {
    if (error instanceof AgentMailClientError) throw error;
    throw new AgentMailClientError("transport", `Tool call failed: ${tool}`, {
      tool,
      cause: error,
      ...uncertainOutcome(tool),
    });
  }

  if (
    rawResult &&
    typeof rawResult === "object" &&
    "error" in rawResult &&
    rawResult.error
  ) {
    const remote = rawResult.error;
    const object =
      typeof remote === "object" ? (remote as Record<string, unknown>) : {};
    const code = object["type"] ?? object["code"];
    const message = typeof remote === "string" ? remote : object["message"];
    throw new AgentMailClientError(
      "tool_error",
      typeof message === "string" ? message : `Agent Mail rejected ${tool}`,
      {
        tool,
        ...uncertainOutcome(tool),
        ...(typeof code === "string" && { remoteCode: code }),
      },
    );
  }

  const parsedOutputResult = outputSchema.safeParse(rawResult);
  if (!parsedOutputResult.success) {
    throw new AgentMailClientError(
      "response_validation",
      `Invalid response from ${tool}`,
      {
        tool,
        issues: parsedOutputResult.error.issues,
        ...uncertainOutcome(tool),
      },
    );
  }

  return parsedOutputResult.data;
}

export function createAgentMailClient(
  options: AgentMailClientOptions,
): AgentMailClient {
  const prefix = options.toolPrefix ?? "";
  const defaultTtl = options.defaultTtlSeconds ?? 3600;

  const read = <I, O>(
    input: I,
    inputSchema: z.ZodType<I>,
    uri: (parsed: I) => string,
    outputSchema: z.ZodType<O>,
    callOptions?: AgentMailToolCallOptions,
  ): Promise<O> =>
    callToolWithSchema(
      async (_tool, parsed, requestOptions) => {
        if (!options.readResource) {
          throw new AgentMailClientError(
            "transport",
            "Agent Mail resource reader is not configured",
            {
              tool: "resources/read",
              outcome: "not_started",
            },
          );
        }
        return options.readResource(uri(parsed as I), requestOptions);
      },
      "resources/read",
      input,
      inputSchema,
      outputSchema,
      callOptions,
    );

  return {
    ensureProject: (input, callOptions) =>
      callToolWithSchema(
        options.callTool,
        toolName(prefix, "ensure_project"),
        input,
        EnsureProjectInputSchema,
        EnsureProjectOutputSchema,
        callOptions,
      ),
    registerAgent: (input, callOptions) =>
      callToolWithSchema(
        options.callTool,
        toolName(prefix, "register_agent"),
        input,
        RegisterAgentInputSchema,
        RegisterAgentOutputSchema,
        callOptions,
      ),
    sendMessage: (input, callOptions) =>
      callToolWithSchema(
        options.callTool,
        toolName(prefix, "send_message"),
        input,
        SendMessageInputSchema,
        SendMessageOutputSchema,
        callOptions,
      ),
    reply: (input, callOptions) =>
      callToolWithSchema(
        options.callTool,
        toolName(prefix, "reply_message"),
        input,
        ReplyInputSchema,
        ReplyOutputSchema,
        callOptions,
      ),
    fetchInbox: (input, callOptions) =>
      callToolWithSchema(
        options.callTool,
        toolName(prefix, "fetch_inbox"),
        input,
        FetchInboxInputSchema,
        FetchInboxOutputSchema,
        callOptions,
      ),
    requestFileReservation: (input, callOptions) => {
      const payload = {
        ...input,
        ttl_seconds: input.ttl_seconds ?? defaultTtl,
      };
      return callToolWithSchema(
        options.callTool,
        toolName(prefix, "file_reservation_paths"),
        payload,
        RequestFileReservationInputSchema,
        RequestFileReservationOutputSchema,
        callOptions,
      );
    },
    listFileReservations: (input, callOptions) =>
      read(
        input,
        ListFileReservationsInputSchema,
        (value) =>
          `resource://file_reservations/${encodeURIComponent(value.project_key)}?active_only=${value.active_only ?? true}`,
        z.array(ReservationResourceSchema),
        callOptions,
      ),
    listAgents: (input, callOptions) =>
      read(
        input,
        z.object({ project_key: NameSchema }),
        (value) => `resource://agents/${encodeURIComponent(value.project_key)}`,
        AgentDirectorySchema,
        callOptions,
      ),
    readMessage: (input, callOptions) =>
      read(
        input,
        ReadMessageInputSchema,
        (value) => {
          const query = new URLSearchParams({ project: value.project_key });
          if (value.agent !== undefined) query.set("agent", value.agent);
          if (value.agent_token !== undefined)
            query.set("agent_token", value.agent_token);
          return `resource://message/${value.message_id}?${query}`;
        },
        MessageSchema,
        callOptions,
      ),
    healthCheck: (input, callOptions) =>
      callToolWithSchema(
        options.callTool,
        toolName(prefix, "health_check"),
        input ?? {},
        HealthInputSchema,
        HealthOutputSchema,
        callOptions,
      ),
    startSession: async (input, callOptions) => {
      const project = await callToolWithSchema(
        options.callTool,
        toolName(prefix, "ensure_project"),
        {
          human_key: input.human_key,
          project_token: input.project_token,
          registration_token: input.registration_token,
        },
        EnsureProjectInputSchema,
        EnsureProjectOutputSchema,
        callOptions,
      );

      const registration = await callToolWithSchema(
        options.callTool,
        toolName(prefix, "register_agent"),
        {
          ...input,
          project_key: input.human_key,
          project_token: input.project_token ?? project.project_token,
        },
        RegisterAgentInputSchema,
        RegisterAgentOutputSchema,
        callOptions,
      );

      return { project, registration };
    },
    markMessageRead: (input, callOptions) =>
      callToolWithSchema(
        options.callTool,
        toolName(prefix, "mark_message_read"),
        input,
        MarkReadInputSchema,
        MarkReadOutputSchema,
        callOptions,
      ),
    acknowledgeMessage: (input, callOptions) =>
      callToolWithSchema(
        options.callTool,
        toolName(prefix, "acknowledge_message"),
        input,
        AcknowledgeInputSchema,
        AcknowledgeOutputSchema,
        callOptions,
      ),
    searchMessages: (input, callOptions) =>
      callToolWithSchema(
        options.callTool,
        toolName(prefix, "search_messages"),
        input,
        SearchMessagesInputSchema,
        SearchMessagesOutputSchema,
        callOptions,
      ),
    summarizeThread: (input, callOptions) =>
      callToolWithSchema(
        options.callTool,
        toolName(prefix, "summarize_thread"),
        input,
        SummarizeThreadInputSchema,
        SummarizeThreadOutputSchema,
        callOptions,
      ),
    releaseFileReservations: (input, callOptions) =>
      callToolWithSchema(
        options.callTool,
        toolName(prefix, "release_file_reservations"),
        input,
        ReleaseReservationsInputSchema,
        ReleaseReservationsOutputSchema,
        callOptions,
      ),
    renewFileReservations: (input, callOptions) =>
      callToolWithSchema(
        options.callTool,
        toolName(prefix, "renew_file_reservations"),
        input,
        RenewReservationsInputSchema,
        RenewReservationsOutputSchema,
        callOptions,
      ),
    whois: (input, callOptions) =>
      callToolWithSchema(
        options.callTool,
        toolName(prefix, "whois"),
        input,
        WhoisInputSchema,
        WhoisOutputSchema,
        callOptions,
      ),
  };
}

export const AgentMailSchemas = {
  PrioritySchema,
  MessageSchema,
  EnsureProjectInputSchema,
  EnsureProjectOutputSchema,
  RegisterAgentInputSchema,
  RegisterAgentOutputSchema,
  SendMessageInputSchema,
  SendMessageOutputSchema,
  DeliveryOutputSchema,
  ReplyInputSchema,
  ReplyOutputSchema,
  HealthInputSchema,
  HealthOutputSchema,
  FetchInboxInputSchema,
  FetchInboxOutputSchema,
  RequestFileReservationInputSchema,
  RequestFileReservationOutputSchema,
  ListFileReservationsInputSchema,
  ReservationSchema,
  ReservationResourceSchema,
  AgentDirectorySchema,
  ReadMessageInputSchema,
  MarkReadInputSchema,
  MarkReadOutputSchema,
  AcknowledgeInputSchema,
  AcknowledgeOutputSchema,
  SearchMessagesInputSchema,
  SearchMessagesOutputSchema,
  SummarizeThreadInputSchema,
  SummarizeThreadOutputSchema,
  ReleaseReservationsInputSchema,
  ReleaseReservationsOutputSchema,
  RenewReservationsInputSchema,
  RenewReservationsOutputSchema,
  WhoisInputSchema,
  WhoisOutputSchema,
};
