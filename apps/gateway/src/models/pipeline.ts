/**
 * Pipeline and Workflow Engine Models
 *
 * Defines types for orchestrating sequences of agent operations including:
 * - Step-by-step workflow definition
 * - Conditional branching
 * - Parallel execution
 * - Checkpoint and resume
 * - Error handling with retry
 */

import type { AgentDriverType, ModelProvider } from "@flywheel/agent-drivers";
import type { AgentRoutingOptions } from "@flywheel/shared/schemas";
import type { ContextPackOptions } from "../types/context.types";

// ============================================================================
// Pipeline Status Types
// ============================================================================

/**
 * Status of a pipeline execution.
 */
export type PipelineStatus =
  | "idle"
  | "running"
  | "paused"
  | "completed"
  | "failed"
  | "cancelled";

/**
 * Status of an individual pipeline step.
 */
export type StepStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "skipped"
  | "cancelled";

/**
 * Types of pipeline steps.
 */
export type StepType =
  | "agent_task"
  | "conditional"
  | "parallel"
  | "approval"
  | "script"
  | "loop"
  | "wait"
  | "transform"
  | "webhook"
  | "sub_pipeline";

/**
 * Types of pipeline triggers.
 */
export type TriggerType = "manual" | "schedule" | "webhook" | "bead_event";

// ============================================================================
// Step Configuration Types
// ============================================================================

/**
 * Configuration for an agent_task step.
 * Spawns an agent with a given prompt.
 */
export interface AgentTaskConfig {
  /** Prompt to send to the agent */
  prompt: string;
  /** Working directory for the agent */
  workingDirectory?: string;
  /** Workspace for routing and cost admission (otherwise inherited from run context) */
  workspaceId?: string;
  /** Verified isolated CAAM profile, resolved privately for the task's session */
  accountId?: string;
  /** Ordered fallback profiles, considered only before the task is dispatched. */
  accountFailover?: {
    /** Up to five distinct isolated Claude profiles, excluding accountId. */
    accountIds: string[];
  };
  /** Explicit opt-in to model selection when this step creates its session */
  routing?: AgentRoutingOptions;
  /** Provider and model to use for this task */
  provider?: ModelProvider;
  model?: string;
  /** Execution backend (defaults to the gateway's configured driver) */
  driver?: AgentDriverType;
  /** System prompt override */
  systemPrompt?: string;
  /** Build and attach scoped reference context before sending the task. */
  contextPack?: ContextPackOptions;
  /** Timeout for the task in milliseconds */
  timeout?: number;
  /** Maximum tokens for the agent */
  maxTokens?: number;
  /** Wait for agent to complete (default: true) */
  waitForCompletion?: boolean;
}

/**
 * Configuration for a conditional step.
 * Evaluates a condition and branches accordingly.
 */
export interface ConditionalConfig {
  /** Condition expression (supports ${context.variable} substitution) */
  condition: string;
  /** Step IDs to execute if condition is true */
  thenSteps: string[];
  /** Step IDs to execute if condition is false */
  elseSteps?: string[];
}

/**
 * Configuration for a parallel step.
 * Runs multiple steps concurrently.
 */
export interface ParallelConfig {
  /** Step IDs to run in parallel */
  steps: string[];
  /** Fail fast on first error (default: false) */
  failFast?: boolean;
  /** Maximum concurrent executions (default: unlimited) */
  maxConcurrency?: number;
}

/**
 * Configuration for an approval step.
 * Waits for human approval before continuing.
 */
export interface ApprovalConfig {
  /** Approvers who can approve this step (user IDs) */
  approvers: string[];
  /** Message to display to approvers */
  message: string;
  /** Timeout for approval in milliseconds (optional) */
  timeout?: number;
  /** Action to take on timeout: 'approve', 'reject', or 'fail' */
  onTimeout?: "approve" | "reject" | "fail";
  /** Minimum number of approvals required (default: 1) */
  minApprovals?: number;
}

/** Older approval receipts persisted the earlier of the policy and execution deadlines. */
export function legacyApprovalStepDeadline(
  gateDeadline: number | null,
  policyDeadline: number | undefined,
  policyTimeout: number | undefined,
  stepTimeout: number | undefined,
): number | undefined {
  if (stepTimeout === undefined || gateDeadline === null) return;
  if (policyDeadline === undefined || gateDeadline < policyDeadline)
    return gateDeadline;
  return policyTimeout === undefined
    ? gateDeadline
    : policyDeadline - policyTimeout + stepTimeout;
}

/**
 * Configuration for a script step.
 * Runs a shell script.
 */
export interface ScriptConfig {
  /** Script content or path */
  script: string;
  /** Whether script is a path (true) or inline content (false) */
  isPath?: boolean;
  /** Working directory for the script */
  workingDirectory?: string;
  /** Environment variables */
  env?: Record<string, string>;
  /** Timeout in milliseconds */
  timeout?: number;
  /** Shell to use (default: /bin/bash) */
  shell?: string;
}

/**
 * Configuration for a loop step.
 * Iterates over a collection or until a condition is met.
 */
export interface LoopConfig {
  /** Loop mode */
  mode: "for_each" | "while" | "until" | "times";
  /** Variable path for for_each mode (supports ${context.variable}) */
  collection?: string;
  /** Condition expression for while/until modes */
  condition?: string;
  /** Number of iterations for 'times' mode */
  count?: number;
  /** Maximum iterations (safety limit) */
  maxIterations: number;
  /** Whether to execute iterations in parallel */
  parallel?: boolean;
  /** Maximum parallel executions when parallel is true */
  parallelLimit?: number;
  /** Variable name for current item in iteration */
  itemVariable: string;
  /** Variable name for current index */
  indexVariable: string;
  /** Steps to execute in each iteration */
  steps: string[];
  /** Variable to store all iteration results */
  outputVariable: string;
}

/**
 * Configuration for a wait step.
 * Pauses execution for a specified duration or until a condition.
 */
export interface WaitConfig {
  /** Wait mode */
  mode: "duration" | "until" | "webhook";
  /** Duration in milliseconds (for 'duration' mode) */
  duration?: number;
  /** ISO date string or variable (for 'until' mode) */
  until?: string;
  /** Optional additional secret required in X-Pipeline-Webhook-Token */
  webhookToken?: string;
  /** Maximum wait time in milliseconds */
  timeout: number;
}

/**
 * Transform operation types for data manipulation.
 *
 * Notes on expressions (`map.expression`, `filter.condition`, `reduce.expression`):
 * - Uses a small, safe expression language (no `eval` / `new Function`)
 * - Allowed identifiers: `$item`, `$index` (and `$acc` for `reduce`)
 * - No function calls; blocks prototype/pollution keys like `__proto__`/`constructor`
 */
export type TransformOperation =
  | { op: "set"; path: string; value: unknown }
  | { op: "delete"; path: string }
  | { op: "merge"; source: string; target: string }
  | { op: "map"; source: string; expression: string; target: string }
  | { op: "filter"; source: string; condition: string; target: string }
  | {
      op: "reduce";
      source: string;
      expression: string;
      initial: unknown;
      target: string;
    }
  | { op: "extract"; source: string; query: string; target: string };

/**
 * Configuration for a transform step.
 * Performs data manipulation operations.
 */
export interface TransformConfig {
  /** Transform operations to apply in sequence */
  operations: TransformOperation[];
  /** Variable to store final result */
  outputVariable: string;
}

/**
 * Configuration for webhook authentication.
 */
export interface WebhookAuth {
  /** Auth type */
  type: "none" | "basic" | "bearer" | "api_key";
  /** Username for basic auth */
  username?: string;
  /** Password for basic auth (supports ${context.variable}) */
  password?: string;
  /** Bearer token (supports ${context.variable}) */
  token?: string;
  /** API key header name */
  headerName?: string;
  /** API key value (supports ${context.variable}) */
  apiKey?: string;
}

/**
 * Configuration for a webhook step.
 * Calls an external HTTP endpoint.
 */
export interface WebhookConfig {
  /** URL to call (supports ${context.variable}) */
  url: string;
  /** HTTP method */
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Request headers (supports ${context.variable} in values) */
  headers?: Record<string, string>;
  /** Request body (supports ${context.variable}) */
  body?: unknown;
  /** Authentication configuration */
  auth?: WebhookAuth;
  /** Expected success status codes (default: 200-299) */
  validateStatus?: number[];
  /** Timeout in milliseconds */
  timeout?: number;
  /** Variable to store response */
  outputVariable: string;
  /** Fields to extract from response (JSONPath expressions) */
  extractFields?: Record<string, string>;
}

/**
 * Configuration for a sub-pipeline step.
 * Invokes another pipeline as a step.
 */
export interface SubPipelineConfig {
  /** Pipeline ID to invoke */
  pipelineId: string;
  /** Specific version to use (default: latest) */
  version?: number;
  /** Input parameters to pass to the sub-pipeline */
  inputs: Record<string, unknown>;
  /** Wait for sub-pipeline to complete (default: true) */
  waitForCompletion?: boolean;
  /** Timeout for sub-pipeline execution */
  timeout?: number;
  /** Variable to store sub-pipeline result */
  outputVariable: string;
}

/**
 * Union type for all step configurations.
 */
export type StepConfig =
  | { type: "agent_task"; config: AgentTaskConfig }
  | { type: "conditional"; config: ConditionalConfig }
  | { type: "parallel"; config: ParallelConfig }
  | { type: "approval"; config: ApprovalConfig }
  | { type: "script"; config: ScriptConfig }
  | { type: "loop"; config: LoopConfig }
  | { type: "wait"; config: WaitConfig }
  | { type: "transform"; config: TransformConfig }
  | { type: "webhook"; config: WebhookConfig }
  | { type: "sub_pipeline"; config: SubPipelineConfig };

// ============================================================================
// Trigger Configuration Types
// ============================================================================

/**
 * Configuration for manual triggers.
 */
export interface ManualTriggerConfig {
  /** Optional description shown in UI */
  description?: string;
  /** Parameters that must be provided at trigger time */
  requiredParams?: string[];
}

/**
 * Configuration for scheduled triggers.
 */
export interface ScheduleTriggerConfig {
  /** Cron expression (e.g., "0 0 * * *" for daily at midnight) */
  cron: string;
  /** Timezone (e.g., "America/New_York") */
  timezone?: string;
  /** Start date for the schedule */
  startDate?: string;
  /** End date for the schedule */
  endDate?: string;
}

/**
 * Configuration for webhook triggers.
 */
export interface WebhookTriggerConfig {
  /** Secret for validating webhook requests */
  secret?: string;
  /** Expected headers for validation */
  expectedHeaders?: Record<string, string>;
  /** JSONPath to extract context from webhook payload */
  payloadMapping?: Record<string, string>;
}

/**
 * Configuration for bead event triggers.
 */
export interface BeadEventTriggerConfig {
  /** Bead event types to trigger on */
  events: Array<"created" | "updated" | "closed" | "assigned">;
  /** Absolute project directory; omitted means events from every project. */
  projectRoot?: string;
  /** Filter by bead type */
  beadType?: string[];
  /** Filter by bead priority */
  beadPriority?: number[];
  /** Filter by bead labels */
  beadLabels?: string[];
}

/**
 * Union type for all trigger configurations.
 */
export type TriggerConfig =
  | { type: "manual"; config: ManualTriggerConfig }
  | { type: "schedule"; config: ScheduleTriggerConfig }
  | { type: "webhook"; config: WebhookTriggerConfig }
  | { type: "bead_event"; config: BeadEventTriggerConfig };

// ============================================================================
// Retry Configuration
// ============================================================================

/**
 * Retry policy configuration.
 */
export interface RetryPolicy {
  /** Maximum number of retry attempts */
  maxRetries: number;
  /** Initial delay in milliseconds */
  initialDelay: number;
  /** Maximum delay in milliseconds */
  maxDelay: number;
  /** Backoff multiplier (default: 2) */
  multiplier?: number;
  /** Error codes that are retryable */
  retryableErrors?: string[];
}

/**
 * Default retry policy.
 */
export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxRetries: 3,
  initialDelay: 1000,
  maxDelay: 30000,
  multiplier: 2,
};

// ============================================================================
// Pipeline Step
// ============================================================================

/**
 * Result of a step execution.
 */
export interface StepResult {
  /** Whether the step succeeded */
  success: boolean;
  /** Output data from the step */
  output?: unknown;
  /** Error information if failed */
  error?: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
  /** Duration in milliseconds */
  durationMs: number;
  /** Retry count */
  retryCount: number;
}

/**
 * Approval record for approval steps.
 */
export interface ApprovalRecord {
  /** User who provided the approval/rejection */
  userId: string;
  /** Whether they approved or rejected */
  decision: "approved" | "rejected";
  /** Optional comment */
  comment?: string | undefined;
  /** When the decision was made */
  timestamp: Date;
}

/**
 * A single step in a pipeline.
 */
export interface PipelineStep {
  /** Unique step ID within the pipeline */
  id: string;
  /** Human-readable step name */
  name: string;
  /** Optional description */
  description?: string | undefined;
  /** Step type and configuration */
  type: StepType;
  /** Type-specific configuration */
  config: StepConfig;
  /** Current status */
  status: StepStatus;
  /** Step result after execution */
  result?: StepResult | undefined;
  /** Approval records (for approval steps) */
  approvals?: ApprovalRecord[] | undefined;
  /** Bound to the currently admitted execution of an approval step. */
  approvalGateId?: string | undefined;
  /** Current webhook wait. Each iteration and explicit pause/resume gets a new ID. */
  webhookWait?:
    | { id: string; expiresAt: string; callbackPath: string }
    | undefined;
  /** When the step started */
  startedAt?: Date | undefined;
  /** When the step completed */
  completedAt?: Date | undefined;
  /** Dependencies (step IDs that must complete first) */
  dependsOn?: string[] | undefined;
  /** Retry policy for this step */
  retryPolicy?: RetryPolicy | undefined;
  /** Condition for executing this step */
  condition?: string | undefined;
  /** Continue pipeline on failure (default: false) */
  continueOnFailure?: boolean | undefined;
  /** Hard execution budget in milliseconds, including retries and nested steps.
   * Expiry stops the run even with continueOnFailure; cleanup is awaited. */
  timeout?: number | undefined;
}

// ============================================================================
// Pipeline Trigger
// ============================================================================

/**
 * Pipeline trigger definition.
 */
export interface PipelineTrigger {
  /** Trigger type */
  type: TriggerType;
  /** Type-specific configuration */
  config: TriggerConfig;
  /** Whether the trigger is enabled */
  enabled: boolean;
  /** Last triggered timestamp */
  lastTriggeredAt?: Date;
  /** Next scheduled trigger (for schedule triggers) */
  nextTriggerAt?: Date;
}

// ============================================================================
// Pipeline Run
// ============================================================================

/**
 * A single execution of a pipeline.
 */
export interface PipelineRun {
  /** Unique run ID */
  id: string;
  /** Pipeline ID this run belongs to */
  pipelineId: string;
  /** Immutable version of the definition captured when this run started. */
  pipelineVersion: number;
  /** Current run status */
  status: PipelineStatus;
  /** Index of the current step being executed */
  currentStepIndex: number;
  /** IDs of steps that have been executed (for resume) */
  executedStepIds: string[];
  /** Shared context across steps */
  context: Record<string, unknown>;
  /** Initial trigger parameters */
  triggerParams?: Record<string, unknown> | undefined;
  /** Who/what triggered this run */
  triggeredBy: {
    type: "user" | "schedule" | "webhook" | "bead_event" | "api";
    id?: string | undefined;
  };
  /** When the run started */
  startedAt: Date;
  /** When the run completed */
  completedAt?: Date | undefined;
  /** Error if the run failed */
  error?:
    | {
        code: string;
        message: string;
        stepId?: string | undefined;
      }
    | undefined;
  /** Duration in milliseconds */
  durationMs?: number | undefined;
  /** Steps execution state for this run */
  steps: PipelineStep[];
}

// ============================================================================
// Pipeline
// ============================================================================

/**
 * A pipeline definition.
 */
export interface Pipeline {
  /** Unique pipeline ID */
  id: string;
  /** Pipeline name */
  name: string;
  /** Pipeline description */
  description?: string | undefined;
  /** Pipeline version (incremented on each update) */
  version: number;
  /** Whether the pipeline is enabled */
  enabled: boolean;
  /** Pipeline trigger configuration */
  trigger: PipelineTrigger;
  /** Pipeline steps */
  steps: PipelineStep[];
  /** Global context defaults */
  contextDefaults?: Record<string, unknown> | undefined;
  /** Global retry policy (can be overridden per step) */
  retryPolicy?: RetryPolicy | undefined;
  /** Tags for categorization */
  tags?: string[] | undefined;
  /** Owner user ID */
  ownerId?: string | undefined;
  /** When the pipeline was created */
  createdAt: Date;
  /** When the pipeline was last updated */
  updatedAt: Date;
  /** When the pipeline was last run */
  lastRunAt?: Date | undefined;
  /** Statistics about the pipeline */
  stats: {
    totalRuns: number;
    successfulRuns: number;
    failedRuns: number;
    averageDurationMs: number;
  };
}

// ============================================================================
// API Types
// ============================================================================

/**
 * Input for creating a new pipeline.
 */
export interface CreatePipelineInput {
  name: string;
  description?: string | undefined;
  enabled?: boolean | undefined;
  trigger: {
    type: TriggerType;
    config: TriggerConfig;
    enabled?: boolean | undefined;
  };
  steps: Array<{
    id: string;
    name: string;
    description?: string | undefined;
    type: StepType;
    config: StepConfig;
    dependsOn?: string[] | undefined;
    retryPolicy?: RetryPolicy | undefined;
    condition?: string | undefined;
    continueOnFailure?: boolean | undefined;
    timeout?: number | undefined;
  }>;
  contextDefaults?: Record<string, unknown> | undefined;
  retryPolicy?: RetryPolicy | undefined;
  tags?: string[] | undefined;
  ownerId?: string | undefined;
}

/**
 * Input for updating a pipeline.
 */
export interface UpdatePipelineInput {
  /** Reject an edit when another writer has changed this definition. */
  expectedVersion?: number | undefined;
  name?: string | undefined;
  description?: string | undefined;
  enabled?: boolean | undefined;
  trigger?:
    | {
        type?: TriggerType | undefined;
        config?: TriggerConfig | undefined;
        enabled?: boolean | undefined;
      }
    | undefined;
  steps?:
    | Array<{
        id: string;
        name: string;
        description?: string | undefined;
        type: StepType;
        config: StepConfig;
        dependsOn?: string[] | undefined;
        retryPolicy?: RetryPolicy | undefined;
        condition?: string | undefined;
        continueOnFailure?: boolean | undefined;
        timeout?: number | undefined;
      }>
    | undefined;
  contextDefaults?: Record<string, unknown> | undefined;
  retryPolicy?: RetryPolicy | undefined;
  tags?: string[] | undefined;
}

/**
 * Filter options for listing pipelines.
 */
export interface PipelineFilter {
  /** Filter by tags */
  tags?: string[] | undefined;
  /** Filter by enabled status */
  enabled?: boolean | undefined;
  /** Filter by owner */
  ownerId?: string | undefined;
  /** Search by name */
  search?: string | undefined;
  /** Pagination limit */
  limit?: number | undefined;
  /** Cursor for pagination */
  cursor?: string | undefined;
}

/**
 * Filter options for listing pipeline runs.
 */
export interface PipelineRunFilter {
  /** Filter by status */
  status?: PipelineStatus[] | undefined;
  /** Filter by triggered after date */
  since?: Date | undefined;
  /** Filter by triggered before date */
  until?: Date | undefined;
  /** Pagination limit */
  limit?: number | undefined;
  /** Cursor for pagination */
  cursor?: string | undefined;
}

// ============================================================================
// Serialization Helpers
// ============================================================================

/**
 * Serialize dates in a pipeline step for API responses.
 */
export function serializeStep(step: PipelineStep): Record<string, unknown> {
  const config =
    step.config.type === "wait"
      ? {
          ...step.config,
          config: {
            ...step.config.config,
            webhookToken: undefined,
            webhookTokenConfigured: Boolean(step.config.config.webhookToken),
          },
        }
      : step.config;
  return {
    ...step,
    config,
    ...(step.startedAt && { startedAt: step.startedAt.toISOString() }),
    ...(step.completedAt && { completedAt: step.completedAt.toISOString() }),
    ...(step.approvals && {
      approvals: step.approvals.map((a) => ({
        ...a,
        timestamp: a.timestamp.toISOString(),
      })),
    }),
  };
}

/**
 * Serialize dates in a pipeline for API responses.
 */
export function serializePipeline(pipeline: Pipeline): Record<string, unknown> {
  const triggerConfig =
    pipeline.trigger.config.type === "webhook"
      ? {
          ...pipeline.trigger.config,
          config: {
            ...pipeline.trigger.config.config,
            secret: undefined,
            expectedHeaders: undefined,
            secretConfigured: Boolean(pipeline.trigger.config.config.secret),
            expectedHeadersConfigured: Boolean(
              Object.keys(pipeline.trigger.config.config.expectedHeaders ?? {})
                .length,
            ),
          },
        }
      : pipeline.trigger.config;
  return {
    ...pipeline,
    createdAt: pipeline.createdAt.toISOString(),
    updatedAt: pipeline.updatedAt.toISOString(),
    ...(pipeline.lastRunAt && { lastRunAt: pipeline.lastRunAt.toISOString() }),
    trigger: {
      ...pipeline.trigger,
      config: triggerConfig,
      ...(pipeline.trigger.lastTriggeredAt && {
        lastTriggeredAt: pipeline.trigger.lastTriggeredAt.toISOString(),
      }),
      ...(pipeline.trigger.nextTriggerAt && {
        nextTriggerAt: pipeline.trigger.nextTriggerAt.toISOString(),
      }),
    },
    steps: pipeline.steps.map(serializeStep),
  };
}

/**
 * Serialize dates in a pipeline run for API responses.
 */
export function serializeRun(run: PipelineRun): Record<string, unknown> {
  return {
    ...run,
    startedAt: run.startedAt.toISOString(),
    ...(run.completedAt && { completedAt: run.completedAt.toISOString() }),
    steps: run.steps.map(serializeStep),
  };
}
