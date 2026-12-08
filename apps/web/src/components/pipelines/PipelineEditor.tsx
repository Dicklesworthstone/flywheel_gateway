import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { useProfiles } from "../../hooks/useCAAM";
import type {
  AgentTaskConfig,
  CreatePipelineInput,
  Pipeline,
  PipelineStepConfig,
  StepType,
  TriggerType,
} from "../../hooks/usePipelines";
import {
  buildNewSessionConfig,
  createNewSessionOptions,
  NewSessionFields,
  type NewSessionOptions,
} from "../agents/NewSessionFields";

type Definition = CreatePipelineInput & { enabled?: boolean };
type Step = CreatePipelineInput["steps"][number];

const STEP_NAMES: Record<StepType, string> = {
  agent_task: "Agent task",
  approval: "Approval",
  wait: "Wait",
  script: "Script",
  conditional: "Conditional",
  parallel: "Parallel",
  loop: "Loop",
  transform: "Transform",
  webhook: "HTTP request",
  sub_pipeline: "Sub-pipeline",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parsePipelineParameters(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text || "{}");
  if (!isRecord(value))
    throw new Error("Run parameters must be a JSON object.");
  return value;
}

function requireText(value: unknown, label: string): void {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${label} is required.`);
  }
}

function checkStringList(value: unknown, label: string): void {
  if (
    value !== undefined &&
    (!Array.isArray(value) || value.some((item) => typeof item !== "string"))
  ) {
    throw new Error(`${label} must be an array of strings.`);
  }
}

function checkAccountFailover(
  config: Record<string, unknown>,
  label: string,
): void {
  const policy = config["accountFailover"];
  if (policy === undefined) return;
  if (
    !isRecord(policy) ||
    Object.keys(policy).some((key) => key !== "accountIds") ||
    !Array.isArray(policy["accountIds"]) ||
    policy["accountIds"].length < 1 ||
    policy["accountIds"].length > 5 ||
    policy["accountIds"].some((id) => typeof id !== "string" || !id.trim())
  ) {
    throw new Error(`${label} needs one to five fallback account IDs.`);
  }
  requireText(config["accountId"], `${label} primary account`);
  const ids = (policy["accountIds"] as string[]).map((id) => id.trim());
  if (
    new Set(ids).size !== ids.length ||
    ids.includes(String(config["accountId"]).trim())
  ) {
    throw new Error(
      `${label} fallback accounts must be distinct and exclude the primary account.`,
    );
  }
  if (
    (config["provider"] !== undefined && config["provider"] !== "claude") ||
    (config["driver"] !== undefined && config["driver"] !== "sdk") ||
    config["waitForCompletion"] === false
  ) {
    throw new Error(
      `${label} account fallback requires Claude SDK and waiting for completion.`,
    );
  }
}

/** Validate structure locally; the gateway validates expressions and execution rules. */
export function parsePipelineDefinition(text: string): Definition {
  const value: unknown = JSON.parse(text);
  if (!isRecord(value))
    throw new Error("The pipeline definition must be an object.");
  requireText(value["name"], "Pipeline name");
  checkStringList(value["tags"], "Pipeline tags");
  const trigger = value["trigger"];
  if (
    !isRecord(trigger) ||
    !["manual", "schedule", "webhook", "bead_event"].includes(
      String(trigger["type"]),
    ) ||
    !isRecord(trigger["config"]) ||
    trigger["config"]["type"] !== trigger["type"] ||
    !isRecord(trigger["config"]["config"])
  ) {
    throw new Error("Trigger type and nested configuration must match.");
  }
  const triggerConfig = trigger["config"]["config"];
  for (const [field, label] of [
    ["requiredParams", "Required run parameters"],
    ["beadType", "Bead types"],
    ["beadLabels", "Bead labels"],
  ] as const) {
    checkStringList(triggerConfig[field], label);
  }
  if (trigger["type"] === "schedule") {
    requireText(triggerConfig["cron"], "Schedule cron expression");
    if (String(triggerConfig["cron"]).trim().split(/\s+/).length !== 5) {
      throw new Error(
        "Use a five-field cron schedule: minute hour day month weekday.",
      );
    }
    if (triggerConfig["timezone"]) {
      try {
        new Intl.DateTimeFormat("en", {
          timeZone: String(triggerConfig["timezone"]),
        });
      } catch {
        throw new Error(
          "Enter a valid schedule timezone, such as UTC or America/New_York.",
        );
      }
    }
  }
  if (
    trigger["type"] === "bead_event" &&
    (!Array.isArray(triggerConfig["events"]) ||
      triggerConfig["events"].length === 0)
  ) {
    throw new Error("Choose at least one bead event.");
  }
  const steps = value["steps"];
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new Error("Add at least one pipeline step.");
  }
  const ids = new Set<string>();
  for (const [index, step] of steps.entries()) {
    const label = `Step ${index + 1}`;
    if (!isRecord(step)) throw new Error(`${label} must be an object.`);
    requireText(step["id"], `${label} ID`);
    requireText(step["name"], `${label} name`);
    const id = String(step["id"]);
    if (ids.has(id)) throw new Error(`Step ID "${id}" is duplicated.`);
    ids.add(id);
    const type = String(step["type"]);
    const envelope = step["config"];
    if (
      !Object.hasOwn(STEP_NAMES, type) ||
      !isRecord(envelope) ||
      envelope["type"] !== type ||
      !isRecord(envelope["config"])
    ) {
      throw new Error(`${label} type and nested configuration must match.`);
    }
    const config = envelope["config"];
    if (type === "agent_task") {
      requireText(config["prompt"], `${label} prompt`);
      if (config["model"] !== undefined)
        requireText(config["model"], `${label} model pin`);
      checkAccountFailover(config, label);
    }
    if (type === "script") requireText(config["script"], `${label} script`);
    if (type === "approval") {
      requireText(config["message"], `${label} approval message`);
      const approvers = config["approvers"];
      if (
        !Array.isArray(approvers) ||
        !approvers.length ||
        approvers.some((id) => typeof id !== "string" || !id.trim())
      ) {
        throw new Error(`${label} needs at least one approver user ID.`);
      }
      const quorum = config["minApprovals"] ?? 1;
      if (
        typeof quorum !== "number" ||
        !Number.isInteger(quorum) ||
        quorum < 1 ||
        quorum > new Set(approvers).size
      ) {
        throw new Error(
          `${label} approval count must fit the distinct approvers.`,
        );
      }
    }
    if (type === "wait") {
      if (!["duration", "until", "webhook"].includes(String(config["mode"]))) {
        throw new Error(`${label} needs a wait mode.`);
      }
      if (
        config["mode"] === "duration" &&
        !(typeof config["duration"] === "number" && config["duration"] > 0)
      ) {
        throw new Error(`${label} wait duration must be positive.`);
      }
      if (config["mode"] === "until")
        requireText(config["until"], `${label} wait-until time`);
      if (!(typeof config["timeout"] === "number" && config["timeout"] > 0)) {
        throw new Error(`${label} wait timeout must be positive.`);
      }
    }
    for (const source of [step, config]) {
      for (const field of ["timeout", "maxTokens", "duration"]) {
        const number = source[field];
        if (
          number !== undefined &&
          (typeof number !== "number" ||
            !Number.isFinite(number) ||
            number <= 0)
        ) {
          throw new Error(`${label} ${field} must be a positive number.`);
        }
      }
    }
  }
  for (const step of steps) {
    if (
      step.dependsOn !== undefined &&
      (!Array.isArray(step.dependsOn) ||
        step.dependsOn.some(
          (id: unknown) =>
            typeof id !== "string" || !ids.has(id) || id === step.id,
        ))
    ) {
      throw new Error(`Step "${step.id}" has an unknown or self dependency.`);
    }
  }
  // Keep every definition field: rich configurations survive form/JSON round trips.
  return value as unknown as Definition;
}

function createStep(type: StepType, id: string): Step {
  const configs: Record<StepType, Record<string, unknown>> = {
    agent_task: { prompt: "Run verification suite and summarize results" },
    approval: {
      approvers: [],
      message: "Review the results before continuing.",
      minApprovals: 1,
      onTimeout: "reject",
    },
    wait: { mode: "duration", duration: 1000, timeout: 60_000 },
    script: { script: "", workingDirectory: "", isPath: false },
    conditional: { condition: "true", thenSteps: [] },
    parallel: { steps: [], failFast: true },
    loop: {
      mode: "times",
      count: 1,
      maxIterations: 10,
      itemVariable: "item",
      indexVariable: "index",
      steps: [],
      outputVariable: "iterations",
    },
    transform: {
      operations: [{ op: "set", path: "verified", value: true }],
      outputVariable: "transformed",
    },
    webhook: { url: "", method: "POST", outputVariable: "response" },
    sub_pipeline: {
      pipelineId: "",
      inputs: {},
      waitForCompletion: true,
      outputVariable: "child",
    },
  };
  return {
    id,
    name: STEP_NAMES[type],
    type,
    config: { type, config: configs[type] } as PipelineStepConfig,
  };
}

function createInitialDefinition(pipeline?: Pipeline): Definition {
  if (!pipeline) {
    return {
      name: "",
      description: "",
      trigger: {
        type: "manual",
        config: { type: "manual", config: {} },
        enabled: true,
      },
      steps: [
        { ...createStep("agent_task", "step-1"), name: "Agent Execution Step" },
      ],
    };
  }
  const {
    id: _id,
    version: _version,
    createdAt: _createdAt,
    updatedAt: _updatedAt,
    lastRunAt: _lastRunAt,
    stats: _stats,
    trigger,
    steps,
    ...definition
  } = pipeline;
  return structuredClone({
    ...definition,
    trigger: {
      type: trigger.type,
      config: trigger.config ?? { type: trigger.type, config: {} },
      enabled: trigger.enabled,
    },
    steps: steps.map((step) => {
      const {
        status: _status,
        result: _result,
        approvals: _approvals,
        webhookWait: _wait,
        startedAt: _startedAt,
        completedAt: _completedAt,
        ...definition
      } = step;
      if (!definition.config)
        throw new Error(
          `Step ${step.id} is missing its definition. Refresh before editing.`,
        );
      return { ...definition, config: definition.config };
    }),
  });
}

function ListField({
  label,
  values,
  onChange,
}: {
  label: string;
  values: string[];
  onChange: (values: string[]) => void;
}) {
  const [text, setText] = useState(values.join(", "));
  return (
    <label>
      {label}
      <input
        aria-label={label}
        value={text}
        onChange={(event) => {
          setText(event.target.value);
          onChange(
            event.target.value
              .split(",")
              .map((item) => item.trim())
              .filter(Boolean),
          );
        }}
        placeholder="Comma-separated values"
      />
    </label>
  );
}

function AgentTaskFields({
  config,
  onChange,
  first,
  accountProfiles,
}: {
  config: AgentTaskConfig;
  onChange: (config: Record<string, unknown>) => void;
  first: boolean;
  accountProfiles: ReturnType<typeof useProfiles>;
}) {
  const [session, setSession] = useState<NewSessionOptions>(() => ({
    ...createNewSessionOptions({
      driver:
        config.driver === "mock"
          ? ""
          : (config.driver ?? (config.accountId ? "sdk" : "")),
      provider: config.provider ?? (config.accountId ? "claude" : ""),
      model: config.model ?? "",
      workingDirectory: config.workingDirectory ?? "",
    }),
    workspaceId: config.workspaceId ?? "",
    accountId: config.accountId ?? "",
    routingEnabled: config.routing?.enabled ?? false,
    taskType: config.routing?.taskType ?? "",
    pinDriver: Boolean(config.driver),
    pinProvider: Boolean(config.provider),
    pinModel: Boolean(config.model),
  }));
  const fallbackIds = config.accountFailover?.accountIds ?? [];
  const candidates =
    accountProfiles.data?.filter(
      (profile) =>
        profile.credentialSource === "isolated" &&
        profile.provider === "claude" &&
        profile.workspaceId === config.workspaceId,
    ) ?? [];
  const canEnableFallback =
    Boolean(config.accountId && config.workspaceId) &&
    (config.provider === undefined || config.provider === "claude") &&
    (config.driver === undefined || config.driver === "sdk") &&
    config.waitForCompletion !== false;
  const setFallbacks = (accountIds: string[]) =>
    onChange({ ...config, accountFailover: { accountIds } });
  const moveFallback = (index: number, direction: number) => {
    const ids = [...fallbackIds];
    const [id] = ids.splice(index, 1);
    if (id !== undefined) ids.splice(index + direction, 0, id);
    setFallbacks(ids);
  };
  return (
    <>
      <label>
        Prompt
        <textarea
          aria-label={first ? "Initial step prompt" : "Agent prompt"}
          rows={3}
          value={config.prompt}
          onChange={(event) =>
            onChange({ ...config, prompt: event.target.value })
          }
        />
      </label>
      {config.driver === "mock" && (
        <p className="muted">
          This task uses the mock driver. It is retained until you explicitly
          choose a different driver.
        </p>
      )}
      <NewSessionFields
        value={session}
        allowGatewayDefaults
        workspacePlaceholder="Workspace ID (inherits the run workspace)"
        onChange={(next) => {
          setSession(next);
          const updated: Record<string, unknown> = { ...config };
          for (const field of [
            "driver",
            "provider",
            "model",
            "workingDirectory",
            "workspaceId",
            "accountId",
            "routing",
          ])
            delete updated[field];
          Object.assign(
            updated,
            buildNewSessionConfig({
              ...next,
              pinModel: next.pinModel && Boolean(next.model.trim()),
            }),
          );
          if (
            config.driver === "mock" &&
            next.driver === "" &&
            next.pinDriver
          ) {
            updated["driver"] = "mock";
          }
          if (next.routingEnabled && next.pinModel && !next.model.trim())
            updated["model"] = "";
          onChange(updated);
        }}
      />
      <fieldset style={{ display: "grid", gap: 8 }}>
        <legend>Account fallback</legend>
        <label>
          <input
            type="checkbox"
            checked={config.accountFailover !== undefined}
            disabled={!config.accountFailover && !canEnableFallback}
            onChange={(event) => {
              if (event.target.checked) setFallbacks([""]);
              else {
                const updated = { ...config };
                delete updated.accountFailover;
                onChange(updated);
              }
            }}
          />{" "}
          Fallback accounts before task starts
        </label>
        <p className="muted">
          Try selected accounts in order only before the task is sent. Once the
          task is sent, a failure requires review; fallback never replays it.
          Choose a primary isolated Claude account to enable fallback.
        </p>
        {config.accountFailover && (
          <>
            <p className="muted">
              Select up to five isolated Claude accounts in the primary
              account&apos;s workspace. Availability is checked when the task
              starts. Changing the primary account keeps this list for you to
              review; replace or remove any unavailable selection.
            </p>
            {!canEnableFallback && (
              <p className="error-text" role="alert">
                Select a primary isolated Claude account and use the SDK with
                completion waiting, or turn off account fallback.
              </p>
            )}
            {accountProfiles.isLoading && (
              <p className="muted">Loading fallback accounts…</p>
            )}
            {accountProfiles.error && (
              <>
                <p className="error-text" role="alert">
                  Account profiles could not be loaded. Your selections are
                  retained; retry loading before saving fallback accounts.
                </p>
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  onClick={() => void accountProfiles.refetch()}
                >
                  Retry loading fallback accounts
                </button>
              </>
            )}
            {fallbackIds.map((id, index) => {
              const profile = candidates.find((entry) => entry.id === id);
              const unavailable =
                Boolean(id) &&
                (!profile ||
                  id === config.accountId ||
                  fallbackIds.indexOf(id) !== index);
              return (
                <div key={`${index}:${id}`} style={{ display: "grid", gap: 6 }}>
                  <label>
                    Fallback account {index + 1}
                    <select
                      aria-label={`Fallback account ${index + 1}`}
                      value={id}
                      onChange={(event) =>
                        setFallbacks(
                          fallbackIds.map((value, position) =>
                            position === index ? event.target.value : value,
                          ),
                        )
                      }
                    >
                      <option value="">Choose an isolated account</option>
                      {id && !profile && (
                        <option value={id}>
                          {id} (unavailable in this workspace)
                        </option>
                      )}
                      {candidates.map((candidate) => (
                        <option
                          key={candidate.id}
                          value={candidate.id}
                          disabled={
                            candidate.id === config.accountId ||
                            (candidate.id !== id &&
                              fallbackIds.includes(candidate.id))
                          }
                        >
                          {candidate.name} · {candidate.id} ({candidate.status})
                        </option>
                      ))}
                    </select>
                  </label>
                  {unavailable && !accountProfiles.isLoading && (
                    <p className="error-text" role="alert">
                      Fallback {id} is unavailable, duplicated, or is the
                      primary account. Choose a distinct account in this
                      workspace or remove this selection.
                    </p>
                  )}
                  <div style={{ display: "flex", gap: 8 }}>
                    <button
                      type="button"
                      className="btn btn--ghost btn--sm"
                      disabled={index === 0}
                      onClick={() => moveFallback(index, -1)}
                      aria-label={`Move fallback account ${index + 1} up`}
                    >
                      <ArrowUp size={14} /> Up
                    </button>
                    <button
                      type="button"
                      className="btn btn--ghost btn--sm"
                      disabled={index === fallbackIds.length - 1}
                      onClick={() => moveFallback(index, 1)}
                      aria-label={`Move fallback account ${index + 1} down`}
                    >
                      <ArrowDown size={14} /> Down
                    </button>
                    <button
                      type="button"
                      className="btn btn--ghost btn--sm"
                      onClick={() =>
                        setFallbacks(fallbackIds.filter((_, i) => i !== index))
                      }
                      aria-label={`Remove fallback account ${index + 1}`}
                    >
                      <Trash2 size={14} /> Remove
                    </button>
                  </div>
                </div>
              );
            })}
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              disabled={fallbackIds.length >= 5}
              onClick={() => setFallbacks([...fallbackIds, ""])}
            >
              <Plus size={14} /> Add fallback account
            </button>
          </>
        )}
      </fieldset>
    </>
  );
}

function StepFields({
  step,
  onChange,
  first,
  accountProfiles,
}: {
  step: Step;
  onChange: (step: Step) => void;
  first: boolean;
  accountProfiles: ReturnType<typeof useProfiles>;
}) {
  const config = step.config.config as unknown as Record<string, unknown>;
  const setConfig = (next: Record<string, unknown>) =>
    onChange({
      ...step,
      config: { type: step.type, config: next } as PipelineStepConfig,
    });
  const set = (key: string, value: unknown) =>
    setConfig({ ...config, [key]: value });
  const text = (
    key: string,
    label: string,
    multiline = false,
    password = false,
  ) => (
    <label key={key} htmlFor={`pipeline-${step.id}-${key}`}>
      {label}
      {multiline ? (
        <textarea
          id={`pipeline-${step.id}-${key}`}
          aria-label={label}
          rows={3}
          value={String(config[key] ?? "")}
          onChange={(event) => set(key, event.target.value)}
        />
      ) : (
        <input
          id={`pipeline-${step.id}-${key}`}
          aria-label={label}
          type={password ? "password" : "text"}
          autoComplete={password ? "new-password" : undefined}
          value={String(config[key] ?? "")}
          onChange={(event) => {
            if (password && !event.target.value) {
              const updated = { ...config };
              delete updated[key];
              setConfig(updated);
            } else set(key, event.target.value);
          }}
        />
      )}
    </label>
  );
  const number = (key: string, label: string, fallback?: number) => (
    <label key={key}>
      {label}
      <input
        aria-label={label}
        type="number"
        min={1}
        value={typeof config[key] === "number" ? config[key] : (fallback ?? "")}
        placeholder="Gateway default"
        onChange={(event) => {
          if (!event.target.value) {
            const updated = { ...config };
            delete updated[key];
            setConfig(updated);
          } else set(key, Number(event.target.value));
        }}
      />
    </label>
  );
  return (
    <>
      {step.config.type === "agent_task" && (
        <AgentTaskFields
          config={step.config.config}
          onChange={setConfig}
          first={first}
          accountProfiles={accountProfiles}
        />
      )}
      {step.type === "script" && (
        <>
          {text("script", "Script content or path", true)}
          {text("workingDirectory", "Script working directory")}
          {isRecord(config["env"]) &&
            Object.entries(config["env"]).map(([key, value]) => (
              <label key={key}>
                Environment value: {key}
                <textarea
                  aria-label={`Environment value ${key}`}
                  rows={2}
                  value={String(value)}
                  onChange={(event) =>
                    set("env", {
                      ...(config["env"] as Record<string, string>),
                      [key]: event.target.value,
                    })
                  }
                />
              </label>
            ))}
          <label>
            <input
              type="checkbox"
              checked={config["isPath"] === true}
              onChange={(event) => set("isPath", event.target.checked)}
            />{" "}
            Execute a script file
          </label>
        </>
      )}
      {step.type === "approval" && (
        <>
          {text("message", "Approval message", true)}
          <ListField
            label="Approver user IDs"
            values={(config["approvers"] as string[]) ?? []}
            onChange={(values) => set("approvers", values)}
          />
          {number("minApprovals", "Required approvals", 1)}
          <label>
            On approval timeout
            <select
              aria-label="On approval timeout"
              value={String(config["onTimeout"] ?? "reject")}
              onChange={(event) => set("onTimeout", event.target.value)}
            >
              <option value="reject">Reject</option>
              <option value="fail">Fail the run</option>
              <option value="approve">Approve</option>
            </select>
          </label>
        </>
      )}
      {step.type === "wait" && (
        <>
          <label>
            Wait mode
            <select
              aria-label="Wait mode"
              value={String(config["mode"])}
              onChange={(event) => set("mode", event.target.value)}
            >
              <option value="duration">Duration</option>
              <option value="until">Until a time</option>
              <option value="webhook">External callback</option>
            </select>
          </label>
          {config["mode"] === "duration" &&
            number("duration", "Wait duration (ms)", 1000)}
          {config["mode"] === "until" &&
            text("until", "Wait until (ISO time or variable)")}
          {config["mode"] === "webhook" && (
            <>
              {text(
                "webhookToken",
                "Callback token (optional replacement)",
                false,
                true,
              )}
              {config["webhookTokenConfigured"] === true && (
                <p className="muted">
                  A callback token is saved. Leave the replacement empty to keep
                  it.
                </p>
              )}
            </>
          )}
        </>
      )}
      {["agent_task", "script", "approval", "wait"].includes(step.type) &&
        number("timeout", "Step timeout (ms)")}
      {!["agent_task", "script", "approval", "wait"].includes(step.type) && (
        <p className="muted">
          Use Definition JSON to configure {STEP_NAMES[step.type].toLowerCase()}{" "}
          steps. Existing configuration is preserved.
        </p>
      )}
    </>
  );
}

function TriggerFields({
  trigger,
  pipelineId,
  onChange,
}: {
  trigger: Definition["trigger"];
  pipelineId?: string | undefined;
  onChange: (trigger: Definition["trigger"]) => void;
}) {
  const config = trigger.config.config;
  const set = (key: string, value: unknown) =>
    onChange({
      ...trigger,
      config: { type: trigger.type, config: { ...config, [key]: value } },
    });
  const changeType = (type: TriggerType) => {
    const defaults: Record<TriggerType, Record<string, unknown>> = {
      manual: {},
      schedule: { cron: "0 9 * * 1-5", timezone: "UTC" },
      webhook: {},
      bead_event: { events: ["closed"] },
    };
    onChange({
      type,
      config: { type, config: defaults[type] },
      enabled: trigger.enabled ?? true,
    });
  };
  return (
    <fieldset style={{ display: "grid", gap: 12 }}>
      <legend>Trigger</legend>
      <label>
        Trigger type
        <select
          aria-label="Trigger type"
          value={trigger.type}
          onChange={(event) => changeType(event.target.value as TriggerType)}
        >
          <option value="manual">Manual</option>
          <option value="schedule">Schedule</option>
          <option value="webhook">Webhook</option>
          <option value="bead_event">Bead event</option>
        </select>
      </label>
      <label>
        <input
          type="checkbox"
          checked={trigger.enabled ?? true}
          onChange={(event) =>
            onChange({ ...trigger, enabled: event.target.checked })
          }
        />{" "}
        Trigger enabled
      </label>
      {trigger.type === "manual" && (
        <ListField
          key="manual-params"
          label="Required run parameters"
          values={(config["requiredParams"] as string[]) ?? []}
          onChange={(values) => set("requiredParams", values)}
        />
      )}
      {trigger.type === "schedule" && (
        <>
          <label>
            Cron schedule
            <input
              aria-label="Cron schedule"
              value={String(config["cron"] ?? "")}
              onChange={(event) => set("cron", event.target.value)}
            />
          </label>
          <p className="muted">
            Minute, hour, day of month, month, weekday. For example, 0 9 * * 1-5
            runs at 09:00 on weekdays.
          </p>
          <label>
            Schedule timezone
            <input
              aria-label="Schedule timezone"
              value={String(config["timezone"] ?? "UTC")}
              onChange={(event) => set("timezone", event.target.value)}
            />
          </label>
        </>
      )}
      {trigger.type === "webhook" && (
        <>
          <label>
            Webhook token (optional replacement)
            <input
              aria-label="Webhook token (optional replacement)"
              type="password"
              autoComplete="new-password"
              value={String(config["secret"] ?? "")}
              onChange={(event) => {
                const updated = { ...config };
                if (event.target.value) updated["secret"] = event.target.value;
                else delete updated["secret"];
                onChange({
                  ...trigger,
                  config: { type: trigger.type, config: updated },
                });
              }}
            />
          </label>
          {config["secretConfigured"] === true && (
            <p className="muted">
              A webhook token is saved. Leave the replacement empty to keep it.
            </p>
          )}
          {config["expectedHeadersConfigured"] === true && (
            <p className="muted">
              Saved request header checks are retained. Use Definition JSON to
              replace them.
            </p>
          )}
          <p className="muted">
            POST JSON to{" "}
            <code>
              {pipelineId
                ? `/api/pipelines/${pipelineId}/trigger/webhook`
                : "/api/pipelines/{id}/trigger/webhook"}
            </code>{" "}
            using gateway authentication and a stable X-Pipeline-Delivery-Id.
            Supply X-Pipeline-Webhook-Token when a token is configured.
          </p>
        </>
      )}
      {trigger.type === "bead_event" && (
        <>
          <label>
            Project directory (optional)
            <input
              value={(config["projectRoot"] as string) ?? ""}
              placeholder="/work/my-project"
              onChange={(event) =>
                set("projectRoot", event.target.value || undefined)
              }
            />
            <span className="muted">
              Use an absolute directory to watch one project. Leave empty to
              accept matching events from every project.
            </span>
          </label>
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
            {["created", "updated", "closed", "assigned"].map((event) => (
              <label key={event}>
                <input
                  type="checkbox"
                  checked={
                    Array.isArray(config["events"]) &&
                    config["events"].includes(event)
                  }
                  onChange={(input) => {
                    const events = (config["events"] as string[]) ?? [];
                    set(
                      "events",
                      input.target.checked
                        ? [...events, event]
                        : events.filter((name) => name !== event),
                    );
                  }}
                />{" "}
                {event}
              </label>
            ))}
          </div>
          <ListField
            label="Bead types"
            values={(config["beadType"] as string[]) ?? []}
            onChange={(values) => set("beadType", values)}
          />
          <ListField
            label="Bead labels"
            values={(config["beadLabels"] as string[]) ?? []}
            onChange={(values) => set("beadLabels", values)}
          />
        </>
      )}
    </fieldset>
  );
}

export function PipelineEditor({
  pipeline,
  initialDefinition,
  disabled,
  onSave,
  onCancel,
}: {
  pipeline?: Pipeline | undefined;
  initialDefinition?: CreatePipelineInput | undefined;
  disabled: boolean;
  onSave: (definition: Definition, expectedVersion?: number) => Promise<void>;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(() =>
    pipeline
      ? createInitialDefinition(pipeline)
      : initialDefinition
        ? structuredClone(initialDefinition)
        : createInitialDefinition(),
  );
  const [json, setJson] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [newType, setNewType] = useState<StepType>("agent_task");
  const [saving, setSaving] = useState(false);
  const accountProfiles = useProfiles({
    provider: "claude",
    credentialSource: "isolated",
  });
  const busy = disabled || saving;
  const changeStep = (index: number, step: Step) =>
    setDraft({
      ...draft,
      steps: draft.steps.map((value, i) => (i === index ? step : value)),
    });
  const moveStep = (index: number, direction: number) => {
    const steps = [...draft.steps];
    const [step] = steps.splice(index, 1);
    if (step) steps.splice(index + direction, 0, step);
    setDraft({ ...draft, steps });
  };
  const switchMode = () => {
    setError(null);
    if (json === null) setJson(JSON.stringify(draft, null, 2));
    else {
      try {
        setDraft(parsePipelineDefinition(json));
        setRevision((value) => value + 1);
        setJson(null);
      } catch (cause) {
        setError(
          cause instanceof Error
            ? cause.message
            : "Invalid pipeline definition.",
        );
      }
    }
  };
  const save = async () => {
    setError(null);
    try {
      const definition = parsePipelineDefinition(json ?? JSON.stringify(draft));
      if (json === null) {
        for (const step of definition.steps) {
          if (step.config.type !== "agent_task") continue;
          const config = step.config.config;
          if (!config.accountFailover) continue;
          if (accountProfiles.isLoading || accountProfiles.error) {
            throw new Error(
              "Load account profiles before saving fallback accounts.",
            );
          }
          for (const id of config.accountFailover.accountIds) {
            if (
              !accountProfiles.data?.some(
                (profile) =>
                  profile.id === id &&
                  profile.provider === "claude" &&
                  profile.credentialSource === "isolated" &&
                  profile.workspaceId === config.workspaceId,
              )
            ) {
              throw new Error(
                `Fallback account ${id} is unavailable in this workspace. Replace or remove it before saving.`,
              );
            }
          }
        }
      }
      if (pipeline && definition.ownerId !== pipeline.ownerId) {
        throw new Error("Pipeline ownership cannot be changed in this editor.");
      }
      setSaving(true);
      await onSave(definition, pipeline?.version);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Unable to save the pipeline.",
      );
    } finally {
      setSaving(false);
    }
  };
  const missingNewDirectory =
    !pipeline &&
    json === null &&
    draft.steps.some(
      (step) =>
        step.config.type === "agent_task" &&
        !step.config.config.workingDirectory?.trim() &&
        !draft.contextDefaults?.["workingDirectory"],
    );
  return (
    <section
      className="card"
      style={{ marginBottom: "1rem" }}
      aria-label="Pipeline editor"
    >
      <div className="card__header">
        <h3>
          {pipeline
            ? `Edit ${pipeline.name} (version ${pipeline.version})`
            : "Create Pipeline"}
        </h3>
      </div>
      <div className="card__body">
        {pipeline && (
          <p className="muted">
            Saving creates a new definition version. Existing runs keep their
            original steps. Refresh and reopen this editor if someone else saves
            first.
          </p>
        )}
        {error && (
          <p role="alert" className="error-text">
            {error}
          </p>
        )}
        <fieldset
          disabled={busy}
          style={{ border: 0, padding: 0, display: "grid", gap: 16 }}
        >
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={switchMode}
          >
            {json === null ? "Definition JSON" : "Use form editor"}
          </button>
          {json !== null ? (
            <>
              <p className="muted">
                Edit the complete definition, including branching, parallel
                steps, loops, transforms, retry policies and context defaults.
                Reference other steps by ID. Saved secrets omitted from this
                response stay unchanged when their step IDs and types are kept.
              </p>
              <textarea
                className="mono"
                aria-label="Pipeline definition JSON"
                rows={24}
                spellCheck={false}
                value={json}
                onChange={(event) => setJson(event.target.value)}
              />
            </>
          ) : (
            <div key={revision} style={{ display: "grid", gap: 16 }}>
              <label>
                Pipeline name
                <input
                  aria-label={pipeline ? "Pipeline name" : "New pipeline name"}
                  value={draft.name}
                  onChange={(event) =>
                    setDraft({ ...draft, name: event.target.value })
                  }
                />
              </label>
              <label>
                Description
                <input
                  aria-label={
                    pipeline
                      ? "Pipeline description"
                      : "New pipeline description"
                  }
                  value={draft.description ?? ""}
                  onChange={(event) =>
                    setDraft({ ...draft, description: event.target.value })
                  }
                />
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={draft.enabled ?? true}
                  onChange={(event) =>
                    setDraft({ ...draft, enabled: event.target.checked })
                  }
                />{" "}
                Pipeline enabled
              </label>
              <TriggerFields
                trigger={draft.trigger}
                pipelineId={pipeline?.id}
                onChange={(trigger) => setDraft({ ...draft, trigger })}
              />
              {Object.entries(draft.contextDefaults ?? {})
                .filter(
                  ([key, value]) =>
                    key.startsWith("FLYWHEEL_TEMPLATE_") &&
                    typeof value === "string" &&
                    draft.steps.some(
                      (step) =>
                        step.config.type === "agent_task" &&
                        step.config.config.prompt.includes(
                          `\${context.${key}}`,
                        ),
                    ),
                )
                .map(([key, value]) => (
                  <label key={key}>
                    Agent template value: {key}
                    <textarea
                      aria-label={`Agent template value ${key}`}
                      rows={2}
                      value={String(value)}
                      onChange={(event) =>
                        setDraft({
                          ...draft,
                          contextDefaults: {
                            ...draft.contextDefaults,
                            [key]: event.target.value,
                          },
                        })
                      }
                    />
                  </label>
                ))}
              <h4>Steps</h4>
              <p className="muted">
                Steps run in this order unless dependencies or control steps
                select another path. Use step IDs in references. Outputs are
                available as context.step_ID_output in later prompts.
              </p>
              {draft.steps.map((step, index) => (
                <fieldset
                  key={step.id}
                  aria-label={`Step ${index + 1}: ${step.name}`}
                  style={{ display: "grid", gap: 12 }}
                >
                  <legend>
                    {index + 1}. {STEP_NAMES[step.type]}
                  </legend>
                  <label>
                    Step name
                    <input
                      aria-label="Step name"
                      value={step.name}
                      onChange={(event) =>
                        changeStep(index, { ...step, name: event.target.value })
                      }
                    />
                  </label>
                  <div className="muted">
                    Step ID: <code>{step.id}</code>
                  </div>
                  <StepFields
                    step={step}
                    first={index === 0}
                    accountProfiles={accountProfiles}
                    onChange={(updated) => changeStep(index, updated)}
                  />
                  <ListField
                    label="Depends on (step IDs)"
                    values={step.dependsOn ?? []}
                    onChange={(values) =>
                      changeStep(index, { ...step, dependsOn: values })
                    }
                  />
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    <button
                      className="btn btn--ghost btn--sm"
                      type="button"
                      disabled={index === 0}
                      onClick={() => moveStep(index, -1)}
                      aria-label={`Move ${step.name} up`}
                    >
                      <ArrowUp size={14} /> Up
                    </button>
                    <button
                      className="btn btn--ghost btn--sm"
                      type="button"
                      disabled={index === draft.steps.length - 1}
                      onClick={() => moveStep(index, 1)}
                      aria-label={`Move ${step.name} down`}
                    >
                      <ArrowDown size={14} /> Down
                    </button>
                    <button
                      className="btn btn--ghost btn--sm"
                      type="button"
                      onClick={() =>
                        setDraft({
                          ...draft,
                          steps: draft.steps.filter((_, i) => i !== index),
                        })
                      }
                      aria-label={`Remove ${step.name}`}
                    >
                      <Trash2 size={14} /> Remove step
                    </button>
                  </div>
                </fieldset>
              ))}
              <div style={{ display: "flex", gap: 8 }}>
                <select
                  aria-label="New step type"
                  value={newType}
                  onChange={(event) =>
                    setNewType(event.target.value as StepType)
                  }
                >
                  {Object.entries(STEP_NAMES).map(([type, name]) => (
                    <option value={type} key={type}>
                      {name}
                    </option>
                  ))}
                </select>
                <button
                  className="btn btn--ghost"
                  type="button"
                  onClick={() => {
                    let ordinal = draft.steps.length + 1;
                    while (
                      draft.steps.some((step) => step.id === `step-${ordinal}`)
                    )
                      ordinal++;
                    setDraft({
                      ...draft,
                      steps: [
                        ...draft.steps,
                        createStep(newType, `step-${ordinal}`),
                      ],
                    });
                  }}
                >
                  <Plus size={16} /> Add step
                </button>
              </div>
              <ListField
                label="Pipeline tags"
                values={draft.tags ?? []}
                onChange={(tags) => setDraft({ ...draft, tags })}
              />
            </div>
          )}
          {missingNewDirectory && (
            <p className="muted">
              Choose a working directory for each agent task before creating
              this pipeline.
            </p>
          )}
          <div style={{ display: "flex", gap: 8 }}>
            <button
              type="button"
              className="btn btn--primary"
              disabled={missingNewDirectory}
              onClick={() => void save()}
            >
              {saving
                ? "Saving..."
                : pipeline
                  ? "Save Pipeline"
                  : "Create Pipeline"}
            </button>
            <button type="button" className="btn btn--ghost" onClick={onCancel}>
              Cancel
            </button>
          </div>
        </fieldset>
      </div>
    </section>
  );
}
