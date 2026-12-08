/**
 * Pipeline Templates Library & Agent Preset Templates Service (bd-2hv7t, bd-fpdig)
 *
 * Provides:
 * 1. Pipeline Templates Library (bd-2hv7t):
 *    - Built-in reusable pipeline patterns across CI/CD, Refactoring, and Quality categories
 *    - Variable substitution + instantiation into concrete pipeline configs
 *    - JSON import/export for team sharing
 * 2. Agent Template System with Preset Profiles (bd-fpdig):
 *    - Built-in preset agent profiles across refactoring, testing, documentation, and debugging
 *    - One-click preset instantiation with overrides + usage count tracking
 */

import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { ulid } from "ulid";
import { z } from "zod";
import { sqlite } from "../db";
import type { CreatePipelineInput } from "../models/pipeline";
import { spawnAgent } from "./agent";
import {
  kvClearNamespace,
  kvGet,
  kvGetAll,
  kvSet,
} from "./kv-persistence.service";
import { logger } from "./logger";
import { validatePipelineSteps } from "./pipeline.service";

// ============================================================================
// Pipeline Templates Library (bd-2hv7t)
// ============================================================================

export const PipelineTemplateCategorySchema = z.enum([
  "ci_cd",
  "refactoring",
  "quality",
  "custom",
]);

const TemplateValueSchema = z
  .string()
  .max(50_000)
  .refine(
    (value) => !value.includes("\0"),
    "Template values cannot contain null bytes",
  );
const TemplateVariableNameSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
  .refine(
    (value) => !["__proto__", "prototype", "constructor"].includes(value),
    "Reserved variable name",
  );
const TemplateValuesSchema = z.record(
  TemplateVariableNameSchema,
  TemplateValueSchema,
);

export const TemplateVariableSchema = z.object({
  name: TemplateVariableNameSchema,
  description: z.string().max(1000).default(""),
  required: z.boolean().default(true),
  defaultValue: TemplateValueSchema.optional(),
});

export const TemplateStepSchema = z.object({
  id: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[A-Za-z0-9_-]+$/),
  name: z.string().min(1).max(200),
  type: z.enum(["script", "agent", "conditional", "approval", "parallel"]),
  commandOrPrompt: z
    .string()
    .min(1)
    .max(100_000)
    .refine(
      (value) => !value.includes("\0"),
      "Step text cannot contain null bytes",
    ),
});

export const CreatePipelineTemplateSchema = z
  .object({
    id: z.string().min(1).max(200).optional(),
    name: z.string().min(1).max(120),
    description: z.string().max(500).default(""),
    category: PipelineTemplateCategorySchema.default("custom"),
    version: z.string().min(1).max(100).default("1.0.0"),
    author: z.string().min(1).max(200).default("flywheel"),
    variables: z.array(TemplateVariableSchema).max(100).default([]),
    steps: z.array(TemplateStepSchema).min(1).max(100),
  })
  .superRefine((template, context) => {
    const variables = new Set<string>();
    for (const [index, variable] of template.variables.entries()) {
      const key = variable.name.toUpperCase();
      if (variables.has(key))
        context.addIssue({
          code: "custom",
          path: ["variables", index, "name"],
          message:
            "Variable names must be unique, including their uppercase environment binding",
        });
      variables.add(key);
    }
    const steps = new Set<string>();
    for (const [index, step] of template.steps.entries()) {
      if (steps.has(step.id))
        context.addIssue({
          code: "custom",
          path: ["steps", index, "id"],
          message: "Step IDs must be unique",
        });
      steps.add(step.id);
    }
  });

export const PreparePipelineTemplateSchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    workingDirectory: z
      .string()
      .trim()
      .min(1)
      .max(4096)
      .refine(
        (value) => isAbsolute(value) && !value.includes("\0"),
        "workingDirectory must be an absolute directory path",
      ),
    workspaceId: z.string().trim().min(1).max(500).optional(),
    variables: TemplateValuesSchema.default({}),
  })
  .strict();

export const InstantiatePipelineTemplateSchema = z
  .object({
    variables: TemplateValuesSchema.default({}),
  })
  .strict();

export class PipelineTemplateError extends Error {
  constructor(
    public readonly code:
      | "TEMPLATE_NOT_FOUND"
      | "TEMPLATE_ALREADY_EXISTS"
      | "TEMPLATE_UNSUPPORTED"
      | "INVALID_REQUEST",
    message: string,
    public readonly status: 400 | 404 | 409 | 422,
  ) {
    super(message);
    this.name = "PipelineTemplateError";
  }
}

export type PipelineTemplate = z.infer<typeof CreatePipelineTemplateSchema> & {
  id: string;
  builtIn: boolean;
  createdAt: string;
};

const BUILT_IN_PIPELINE_TEMPLATES: PipelineTemplate[] = [
  {
    id: "tpl_pipe_build_test_deploy",
    name: "Build -> Test -> Deploy",
    description: "Standard CI/CD verification and deployment pipeline",
    category: "ci_cd",
    version: "1.0.0",
    author: "flywheel",
    builtIn: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    variables: [
      {
        name: "TARGET_ENV",
        description: "Deployment environment",
        required: true,
        defaultValue: "staging",
      },
    ],
    steps: [
      {
        id: "step_typecheck",
        name: "Typecheck & Lint",
        type: "script",
        commandOrPrompt: "bun typecheck && bun lint",
      },
      {
        id: "step_test",
        name: "Run Unit & Integration Tests",
        type: "script",
        commandOrPrompt: "bun test",
      },
      {
        id: "step_deploy",
        name: "Deploy to Environment",
        type: "script",
        commandOrPrompt: 'deploy --env "$FLYWHEEL_TEMPLATE_TARGET_ENV"',
      },
    ],
  },
  {
    id: "tpl_pipe_multifile_refactor",
    name: "Multi-file Refactor with Tests",
    description:
      "Agent-driven multi-file refactoring guarded by test verification",
    category: "refactoring",
    version: "1.0.0",
    author: "flywheel",
    builtIn: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    variables: [
      {
        name: "MODULE_PATH",
        description: "Target module directory",
        required: true,
      },
    ],
    steps: [
      {
        id: "step_refactor",
        name: "Refactor Target Module",
        type: "agent",
        commandOrPrompt:
          "Refactor {{MODULE_PATH}} while preserving public exports",
      },
      {
        id: "step_verify",
        name: "Verify Module Tests",
        type: "script",
        commandOrPrompt: 'bun test -- "$FLYWHEEL_TEMPLATE_MODULE_PATH"',
      },
    ],
  },
  {
    id: "tpl_pipe_coverage_boost",
    name: "Test Coverage Improvement",
    description: "Identify uncovered paths and generate unit tests",
    category: "quality",
    version: "1.0.0",
    author: "flywheel",
    builtIn: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    variables: [
      {
        name: "SERVICE_NAME",
        description: "Service to test",
        required: true,
      },
    ],
    steps: [
      {
        id: "step_gen_tests",
        name: "Generate Unit Tests",
        type: "agent",
        commandOrPrompt: "Write unit tests for {{SERVICE_NAME}} edge cases",
      },
    ],
  },
  {
    id: "tpl_pipe_documentation_sync",
    name: "Documentation Sync",
    description:
      "Update documentation for the selected module and check the resulting diff",
    category: "quality",
    version: "1.0.0",
    author: "flywheel",
    builtIn: true,
    createdAt: "2026-12-07T00:00:00.000Z",
    variables: [
      {
        name: "MODULE_PATH",
        description: "Module whose documentation needs updating",
        required: true,
      },
    ],
    steps: [
      {
        id: "document",
        name: "Update Documentation",
        type: "agent",
        commandOrPrompt:
          "Update the documentation for {{MODULE_PATH}} to reflect its current behavior. Verify the documented examples and avoid unrelated changes.",
      },
      {
        id: "check_diff",
        name: "Check Diff Formatting",
        type: "script",
        commandOrPrompt: "git diff --check",
      },
    ],
  },
  {
    id: "tpl_pipe_test_and_typecheck",
    name: "Test and Typecheck",
    description:
      "Run the project tests and TypeScript check before further work",
    category: "quality",
    version: "1.0.0",
    author: "flywheel",
    builtIn: true,
    createdAt: "2026-12-07T00:00:00.000Z",
    variables: [],
    steps: [
      {
        id: "test",
        name: "Run Tests",
        type: "script",
        commandOrPrompt: "bun test",
      },
      {
        id: "typecheck",
        name: "Typecheck",
        type: "script",
        commandOrPrompt: "bun run typecheck",
      },
    ],
  },
];

// ============================================================================
// Agent Template System with Preset Profiles (bd-fpdig)
// ============================================================================

export const AgentTemplateCategorySchema = z.enum([
  "refactoring",
  "testing",
  "documentation",
  "debugging",
  "general",
  "custom",
]);

export const CreateAgentTemplateSchema = z
  .object({
    id: z.string().min(1).max(200).optional(),
    name: z.string().min(1).max(120),
    description: z.string().max(500).default(""),
    category: AgentTemplateCategorySchema.default("custom"),
    agentType: z.enum(["claude", "codex", "gemini"]).default("claude"),
    modelConfig: z
      .object({
        model: z.string().min(1).max(200),
        // Retained for explicit capability errors when reading legacy profiles.
        temperature: z.number().min(0).max(2).optional(),
        maxTokens: z.number().int().positive().optional(),
      })
      .strict(),
    systemPrompt: z.string().min(1).max(50_000).optional(),
    contextConfig: z
      .object({
        maxContextTokens: z.number().int().min(1000).max(1_000_000).optional(),
        rotationStrategy: z
          .enum(["sliding", "checkpoint", "summarize"])
          .optional(),
      })
      .strict()
      .optional(),
    safetyConfig: z
      .object({
        ruleSet: z.string().min(1).optional(),
        budgetLimit: z.number().positive().optional(),
        maxCostPerSession: z.number().positive().optional(),
      })
      .strict()
      .optional(),
    toolPermissions: z.array(z.string()).optional(),
    environmentHints: z
      .object({
        recommendedFor: z.array(z.string()).optional(),
        notRecommendedFor: z.array(z.string()).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const InstantiateAgentTemplateSchema = z
  .object({
    workingDirectory: z
      .string()
      .trim()
      .min(1)
      .refine(
        (value) => isAbsolute(value) && !value.includes("\0"),
        "workingDirectory must be an absolute directory path",
      ),
    workspaceId: z.string().trim().min(1).max(500).optional(),
    accountId: z.string().trim().min(1).max(500).optional(),
    agentName: z.string().trim().min(1).max(120).optional(),
    driver: z.enum(["sdk", "acp", "tmux", "ntm", "mock"]).optional(),
    // Recognize the old override, but never silently discard a requested limit.
    maxCostPerSession: z.number().positive().optional(),
  })
  .strict();

export class AgentTemplateError extends Error {
  constructor(
    public readonly code:
      | "TEMPLATE_NOT_FOUND"
      | "TEMPLATE_ALREADY_EXISTS"
      | "TEMPLATE_UNSUPPORTED"
      | "INVALID_REQUEST",
    message: string,
    public readonly status: 400 | 404 | 409 | 422,
  ) {
    super(message);
    this.name = "AgentTemplateError";
  }
}

export type AgentTemplate = z.infer<typeof CreateAgentTemplateSchema> & {
  id: string;
  isBuiltIn: boolean;
  usageCount: number;
  createdAt: string;
};

const BUILT_IN_AGENT_TEMPLATES: AgentTemplate[] = [
  {
    id: "agt_tpl_refactor",
    name: "Deep TypeScript Refactorer",
    description:
      "Preset profile optimized for multi-file TypeScript/Bun refactoring",
    category: "refactoring",
    agentType: "claude",
    modelConfig: {
      model: "sonnet-4",
    },
    systemPrompt:
      "Refactor the requested code while preserving public behavior and existing instructions. Inspect the affected callers and verify the change with focused tests.",
    contextConfig: {
      maxContextTokens: 200_000,
    },
    environmentHints: {
      recommendedFor: ["typescript", "bun", "monorepo"],
    },
    isBuiltIn: true,
    usageCount: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
  },
  {
    id: "agt_tpl_testing",
    name: "Unit & Integration Test Specialist",
    description:
      "Preset profile for high-coverage unit and contract test authoring",
    category: "testing",
    agentType: "claude",
    modelConfig: {
      model: "sonnet-4",
    },
    systemPrompt:
      "Write focused tests for the requested behavior. Exercise meaningful failure cases and verify the real implementation without weakening assertions or changing unrelated behavior.",
    contextConfig: {
      maxContextTokens: 150_000,
    },
    isBuiltIn: true,
    usageCount: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
  },
  {
    id: "agt_tpl_debugger",
    name: "Root-Cause Debugger",
    description:
      "Preset profile for root-cause analysis and race condition debugging",
    category: "debugging",
    agentType: "claude",
    modelConfig: {
      model: "sonnet-4",
    },
    systemPrompt:
      "Investigate the reported problem, reproduce it when possible, and identify the root cause before changing code. Preserve existing instructions and verify the smallest complete fix.",
    contextConfig: {
      maxContextTokens: 200_000,
    },
    isBuiltIn: true,
    usageCount: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
  },
];

// ============================================================================
// State Stores & Operations
// ============================================================================

const PIPELINE_TEMPLATES_NAMESPACE = "pipeline_templates";
const AGENT_TEMPLATES_NAMESPACE = "agent_templates";
const AGENT_TEMPLATE_USAGE_NAMESPACE = "agent_template_usage";
const REQUIRED = { required: true } as const;

export function getPipelineTemplate(
  templateId: string,
): PipelineTemplate | undefined {
  const builtIn = BUILT_IN_PIPELINE_TEMPLATES.find(
    (template) => template.id === templateId,
  );
  const stored =
    builtIn ??
    kvGet<PipelineTemplate>(PIPELINE_TEMPLATES_NAMESPACE, templateId, REQUIRED);
  if (!stored) return undefined;
  const definition = CreatePipelineTemplateSchema.parse(stored);
  if (
    definition.id !== templateId ||
    typeof stored.createdAt !== "string" ||
    !Number.isFinite(Date.parse(stored.createdAt))
  ) {
    throw new Error("Invalid persisted pipeline template");
  }
  return structuredClone({
    ...definition,
    id: templateId,
    builtIn: builtIn !== undefined,
    createdAt: stored.createdAt,
  });
}

export function listPipelineTemplates(category?: string): PipelineTemplate[] {
  const ids = new Set(
    BUILT_IN_PIPELINE_TEMPLATES.map((template) => template.id),
  );
  for (const entry of kvGetAll<PipelineTemplate>(
    PIPELINE_TEMPLATES_NAMESPACE,
    REQUIRED,
  ))
    ids.add(entry.key);
  const templates: PipelineTemplate[] = [];
  for (const id of ids) {
    const template = getPipelineTemplate(id);
    if (template && (!category || template.category === category))
      templates.push(template);
  }
  return templates;
}

export function createPipelineTemplate(
  input: z.input<typeof CreatePipelineTemplateSchema>,
): PipelineTemplate {
  const parsed = CreatePipelineTemplateSchema.parse(input);
  const tpl: PipelineTemplate = {
    ...parsed,
    id: parsed.id ?? `tpl_pipe_${ulid()}`,
    builtIn: false,
    createdAt: new Date().toISOString(),
  };
  sqlite
    .transaction(() => {
      if (getPipelineTemplate(tpl.id))
        throw new PipelineTemplateError(
          "TEMPLATE_ALREADY_EXISTS",
          `Pipeline template ${tpl.id} already exists`,
          409,
        );
      kvSet(PIPELINE_TEMPLATES_NAMESPACE, tpl.id, tpl, REQUIRED);
    })
    .immediate();
  return structuredClone(tpl);
}

function resolveTemplateValues(
  template: PipelineTemplate,
  input: Record<string, string>,
): Record<string, string> {
  const supplied = TemplateValuesSchema.parse(input);
  const names = new Set(template.variables.map((variable) => variable.name));
  for (const name of Object.keys(supplied)) {
    if (!names.has(name))
      throw new PipelineTemplateError(
        "INVALID_REQUEST",
        `Unknown template variable: ${name}`,
        400,
      );
  }
  const resolved = Object.create(null) as Record<string, string>;
  for (const variable of template.variables) {
    const value = Object.hasOwn(supplied, variable.name)
      ? supplied[variable.name]
      : variable.defaultValue;
    if (variable.required && (value === undefined || value === "")) {
      throw new PipelineTemplateError(
        "INVALID_REQUEST",
        `Missing required template variable: ${variable.name}`,
        400,
      );
    }
    resolved[variable.name] = value ?? "";
  }
  return resolved;
}

/** One pass treats values as literal text, including dollar signs and braces. */
function resolveTemplateText(
  text: string,
  values: Record<string, string>,
): string {
  return text.replace(/\{\{([^{}]+)\}\}/g, (_match, name: string) => {
    if (!Object.hasOwn(values, name))
      throw new PipelineTemplateError(
        "INVALID_REQUEST",
        `Unknown template variable in step: ${name}`,
        400,
      );
    return values[name]!;
  });
}

export function instantiatePipelineTemplate(
  templateId: string,
  variableValues: Record<string, string>,
): {
  templateId: string;
  name: string;
  resolvedSteps: Array<z.infer<typeof TemplateStepSchema>>;
} {
  const tpl = getPipelineTemplate(templateId);
  if (!tpl) {
    throw new PipelineTemplateError(
      "TEMPLATE_NOT_FOUND",
      `Pipeline template not found: ${templateId}`,
      404,
    );
  }
  const resolvedVars = resolveTemplateValues(tpl, variableValues);
  const resolvedSteps = tpl.steps.map((step) => ({
    ...step,
    commandOrPrompt: resolveTemplateText(step.commandOrPrompt, resolvedVars),
  }));

  return {
    templateId: tpl.id,
    name: tpl.name,
    resolvedSteps,
  };
}

/** Prepare an editable definition. Saving and running use the existing pipeline APIs. */
export async function preparePipelineTemplate(
  templateId: string,
  input: z.input<typeof PreparePipelineTemplateSchema>,
): Promise<{
  templateId: string;
  templateVersion: string;
  definition: CreatePipelineInput;
}> {
  const request = PreparePipelineTemplateSchema.parse(input);
  const template = getPipelineTemplate(templateId);
  if (!template)
    throw new PipelineTemplateError(
      "TEMPLATE_NOT_FOUND",
      `Pipeline template not found: ${templateId}`,
      404,
    );
  const values = resolveTemplateValues(template, request.variables);
  let exists = false;
  try {
    exists = (await stat(request.workingDirectory)).isDirectory();
  } catch {
    /* Validate without executing any step. */
  }
  if (!exists)
    throw new PipelineTemplateError(
      "INVALID_REQUEST",
      "workingDirectory must name an existing directory",
      400,
    );
  const env = Object.fromEntries(
    Object.entries(values).map(([key, value]) => [
      `FLYWHEEL_TEMPLATE_${key.toUpperCase()}`,
      value,
    ]),
  );
  // The pipeline substitutes context once at execution. Keep supplied values as
  // data so a value containing ${context.foo} cannot become template source.
  const promptBindings = Object.fromEntries(
    Object.keys(values).map((key) => [
      key,
      `\${context.FLYWHEEL_TEMPLATE_${key.toUpperCase()}}`,
    ]),
  );
  const steps: CreatePipelineInput["steps"] = template.steps.map((step) => {
    if (step.type === "script") {
      if (
        step.commandOrPrompt.includes("{{") ||
        step.commandOrPrompt.includes("}}")
      )
        throw new PipelineTemplateError(
          "TEMPLATE_UNSUPPORTED",
          `Script ${step.id} contains text substitution. Use quoted $FLYWHEEL_TEMPLATE_<VARIABLE> environment bindings in script source.`,
          422,
        );
      for (const match of step.commandOrPrompt.matchAll(
        /\$\{?(FLYWHEEL_TEMPLATE_[A-Za-z0-9_]+)/g,
      )) {
        if (!Object.hasOwn(env, match[1]!))
          throw new PipelineTemplateError(
            "INVALID_REQUEST",
            `Script ${step.id} references undeclared template binding ${match[1]}`,
            400,
          );
      }
      return {
        id: step.id,
        name: step.name,
        type: "script",
        config: {
          type: "script",
          config: {
            script: step.commandOrPrompt,
            workingDirectory: request.workingDirectory,
            env: { ...env },
          },
        },
      };
    }
    if (step.type === "agent")
      return {
        id: step.id,
        name: step.name,
        type: "agent_task",
        config: {
          type: "agent_task",
          config: {
            prompt: resolveTemplateText(step.commandOrPrompt, promptBindings),
            workingDirectory: request.workingDirectory,
            workspaceId: request.workspaceId ?? request.workingDirectory,
            waitForCompletion: true,
          },
        },
      };
    throw new PipelineTemplateError(
      "TEMPLATE_UNSUPPORTED",
      `Template step ${step.id} (${step.type}) has no executable configuration. Prepare script and agent steps, then add control flow or approvals in the pipeline editor.`,
      422,
    );
  });
  validatePipelineSteps(steps);
  return {
    templateId: template.id,
    templateVersion: template.version,
    definition: {
      name: request.name ?? template.name,
      description: template.description,
      enabled: true,
      trigger: {
        type: "manual",
        config: { type: "manual", config: {} },
        enabled: true,
      },
      steps,
      contextDefaults: { ...env },
      tags: ["template", template.category],
    },
  };
}

export function exportPipelineTemplate(
  templateId: string,
): PipelineTemplate | undefined {
  return getPipelineTemplate(templateId);
}

export function importPipelineTemplate(
  bundle: z.input<typeof CreatePipelineTemplateSchema>,
): PipelineTemplate {
  return createPipelineTemplate(bundle);
}

export function listAgentTemplates(category?: string): AgentTemplate[] {
  const ids = new Set(BUILT_IN_AGENT_TEMPLATES.map((template) => template.id));
  for (const row of kvGetAll<AgentTemplate>(
    AGENT_TEMPLATES_NAMESPACE,
    REQUIRED,
  ))
    ids.add(row.key);
  const templates: AgentTemplate[] = [];
  for (const id of ids) {
    const template = getAgentTemplate(id);
    if (template && (!category || template.category === category))
      templates.push(template);
  }
  return templates;
}

export function getAgentTemplate(
  templateId: string,
): AgentTemplate | undefined {
  const template =
    BUILT_IN_AGENT_TEMPLATES.find((entry) => entry.id === templateId) ??
    kvGet<AgentTemplate>(AGENT_TEMPLATES_NAMESPACE, templateId, REQUIRED);
  if (!template) return undefined;
  const usageCount =
    kvGet<number>(AGENT_TEMPLATE_USAGE_NAMESPACE, templateId, REQUIRED) ?? 0;
  if (!Number.isSafeInteger(usageCount) || usageCount < 0)
    throw new Error("Invalid persisted agent template usage");
  return structuredClone({ ...template, usageCount });
}

/** Profiles cannot claim controls that the managed-agent path cannot apply. */
function assertSupportedAgentTemplate(
  template: z.infer<typeof CreateAgentTemplateSchema>,
): void {
  const unsupported = [
    template.modelConfig.temperature !== undefined && "modelConfig.temperature",
    template.modelConfig.maxTokens !== undefined &&
      "modelConfig.maxTokens (output limit)",
    template.contextConfig?.rotationStrategy !== undefined &&
      "contextConfig.rotationStrategy",
    template.safetyConfig?.ruleSet !== undefined && "safetyConfig.ruleSet",
    template.safetyConfig?.budgetLimit !== undefined &&
      "safetyConfig.budgetLimit",
    template.safetyConfig?.maxCostPerSession !== undefined &&
      "safetyConfig.maxCostPerSession",
    template.toolPermissions !== undefined && "toolPermissions",
  ].filter(Boolean);
  if (unsupported.length > 0) {
    throw new AgentTemplateError(
      "TEMPLATE_UNSUPPORTED",
      `The managed-agent runtime cannot apply these template settings: ${unsupported.join(", ")}. Configure cost controls, safety and context automation through their existing settings; unsupported template protections are never silently ignored.`,
      422,
    );
  }
}

export function createAgentTemplate(
  input: z.input<typeof CreateAgentTemplateSchema>,
): AgentTemplate {
  const parsed = CreateAgentTemplateSchema.parse(input);
  assertSupportedAgentTemplate(parsed);
  const tpl: AgentTemplate = {
    ...parsed,
    id: parsed.id ?? `agt_tpl_${ulid()}`,
    isBuiltIn: false,
    usageCount: 0,
    createdAt: new Date().toISOString(),
  };
  sqlite
    .transaction(() => {
      if (getAgentTemplate(tpl.id)) {
        throw new AgentTemplateError(
          "TEMPLATE_ALREADY_EXISTS",
          `Agent template ${tpl.id} already exists`,
          409,
        );
      }
      kvSet(AGENT_TEMPLATES_NAMESPACE, tpl.id, tpl, REQUIRED);
    })
    .immediate();
  return structuredClone(tpl);
}

export async function instantiateAgentFromTemplate(
  templateId: string,
  input: z.input<typeof InstantiateAgentTemplateSchema>,
) {
  const request = InstantiateAgentTemplateSchema.parse(input);
  const tpl = getAgentTemplate(templateId);
  if (!tpl) {
    throw new AgentTemplateError(
      "TEMPLATE_NOT_FOUND",
      `Agent template not found: ${templateId}`,
      404,
    );
  }
  assertSupportedAgentTemplate(tpl);
  if (request.maxCostPerSession !== undefined) {
    throw new AgentTemplateError(
      "TEMPLATE_UNSUPPORTED",
      "Per-session template cost limits are not supported. Configure the workspace cost controls before spawning.",
      422,
    );
  }
  let directoryExists = false;
  try {
    directoryExists = (await stat(request.workingDirectory)).isDirectory();
  } catch {
    // Report a validation error before invoking a driver or publishing a session.
  }
  if (!directoryExists)
    throw new AgentTemplateError(
      "INVALID_REQUEST",
      "workingDirectory must name an existing directory",
      400,
    );
  const name = request.agentName ?? tpl.name;
  const workspaceId = request.workspaceId ?? request.workingDirectory;
  const result = await spawnAgent({
    name,
    workingDirectory: request.workingDirectory,
    workspaceId,
    provider: tpl.agentType,
    ...(request.accountId !== undefined && { accountId: request.accountId }),
    model: tpl.modelConfig.model,
    ...(request.driver !== undefined && { driver: request.driver }),
    ...(tpl.systemPrompt !== undefined && { systemPrompt: tpl.systemPrompt }),
    ...(tpl.contextConfig?.maxContextTokens !== undefined && {
      maxTokens: tpl.contextConfig.maxContextTokens,
    }),
  });
  let templateUsageRecorded = true;
  try {
    sqlite
      .transaction(() => {
        const usage =
          kvGet<number>(AGENT_TEMPLATE_USAGE_NAMESPACE, tpl.id, REQUIRED) ?? 0;
        if (!Number.isSafeInteger(usage) || usage < 0)
          throw new Error("Invalid persisted agent template usage");
        kvSet(AGENT_TEMPLATE_USAGE_NAMESPACE, tpl.id, usage + 1, REQUIRED);
      })
      .immediate();
  } catch (error) {
    // The agent exists. Return its real identity even if this auxiliary counter
    // could not be saved, so retrying a statistics write cannot spawn a duplicate.
    templateUsageRecorded = false;
    logger.warn(
      { error, templateId, agentId: result.agentId },
      "Agent spawned but template usage could not be recorded",
    );
  }

  return {
    ...result,
    instanceId: result.agentId,
    templateId: tpl.id,
    agentName: name,
    workspaceId,
    agentType: result.provider,
    modelConfig: { model: result.model },
    ...(tpl.contextConfig !== undefined && {
      contextConfig: structuredClone(tpl.contextConfig),
    }),
    templateUsageRecorded,
  };
}

export function clearTemplatesForTesting(): void {
  kvClearNamespace(PIPELINE_TEMPLATES_NAMESPACE);
  kvClearNamespace(AGENT_TEMPLATES_NAMESPACE);
  kvClearNamespace(AGENT_TEMPLATE_USAGE_NAMESPACE);
}
