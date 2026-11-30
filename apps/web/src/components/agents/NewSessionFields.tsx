import type { AgentRoutingOptions } from "@flywheel/shared/schemas";

export type SessionDriver = "sdk" | "acp" | "tmux" | "ntm";
export type SessionProvider = "claude" | "codex" | "gemini";

export interface NewSessionOptions {
  driver: SessionDriver | "";
  provider: SessionProvider | "";
  model: string;
  workingDirectory: string;
  workspaceId: string;
  routingEnabled: boolean;
  taskType: string;
  pinDriver: boolean;
  pinProvider: boolean;
  pinModel: boolean;
}

export function createNewSessionOptions(
  defaults: Partial<
    Pick<
      NewSessionOptions,
      "driver" | "provider" | "model" | "workingDirectory"
    >
  > = {},
): NewSessionOptions {
  return {
    driver: "sdk",
    provider: "claude",
    model: "claude-sonnet-4-20250514",
    workingDirectory: "/data/projects",
    ...defaults,
    workspaceId: "",
    routingEnabled: false,
    taskType: "",
    pinDriver: false,
    pinProvider: false,
    pinModel: false,
  };
}

export function buildNewSessionConfig(
  value: NewSessionOptions,
  options: { requireWorkingDirectory?: boolean } = {},
): {
  workingDirectory?: string;
  workspaceId?: string;
  driver?: SessionDriver;
  provider?: SessionProvider;
  model?: string;
  routing?: AgentRoutingOptions;
} {
  const workingDirectory = value.workingDirectory.trim();
  const workspaceId = value.workspaceId.trim();
  const model = value.model.trim();
  const taskType = value.taskType.trim();
  if (options.requireWorkingDirectory && !workingDirectory) {
    throw new Error("A working directory is required to create an agent.");
  }
  if (value.routingEnabled && value.pinModel && !model) {
    throw new Error("Enter a model name or turn off the model pin.");
  }
  return {
    ...(workingDirectory && { workingDirectory }),
    ...(workspaceId && { workspaceId }),
    ...((!value.routingEnabled || value.pinDriver) &&
      value.driver && { driver: value.driver }),
    ...((!value.routingEnabled || value.pinProvider) &&
      value.provider && { provider: value.provider }),
    ...((!value.routingEnabled || value.pinModel) && model && { model }),
    ...(value.routingEnabled && {
      routing: {
        enabled: true,
        ...(taskType && { taskType }),
      },
    }),
  };
}

export function NewSessionFields({
  value,
  onChange,
  disabled = false,
  allowGatewayDefaults = false,
  workspacePlaceholder = "Workspace ID (defaults to working directory)",
}: {
  value: NewSessionOptions;
  onChange: (value: NewSessionOptions) => void;
  disabled?: boolean;
  allowGatewayDefaults?: boolean;
  workspacePlaceholder?: string;
}) {
  const driverSelection =
    value.routingEnabled && !value.pinDriver ? "" : value.driver;
  const providerSelection =
    value.routingEnabled && !value.pinProvider ? "" : value.provider;
  return (
    <fieldset
      disabled={disabled}
      style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}
    >
      <label
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          marginBottom: 12,
        }}
      >
        <input
          type="checkbox"
          checked={value.routingEnabled}
          onChange={(event) =>
            onChange({ ...value, routingEnabled: event.target.checked })
          }
        />
        Use routing for new sessions
      </label>
      {value.routingEnabled && (
        <p className="muted">
          Policy selection applies when a new session starts. Auto via policy
          leaves that choice to the router. Explicit provider, model, and driver
          pins constrain eligible choices; incompatible pins or budget limits
          can prevent creation. Existing sessions keep their current model.
        </p>
      )}
      <div
        style={{
          display: "flex",
          gap: 12,
          flexWrap: "wrap",
          alignItems: "center",
        }}
      >
        <select
          value={driverSelection}
          aria-label="Agent driver"
          onChange={(event) =>
            onChange({
              ...value,
              driver: (event.target.value ||
                (value.routingEnabled ? value.driver : "")) as
                | SessionDriver
                | "",
              pinDriver: event.target.value !== "",
            })
          }
        >
          {(value.routingEnabled || allowGatewayDefaults) && (
            <option value="">
              {value.routingEnabled
                ? "Auto via policy — driver"
                : "Gateway default driver"}
            </option>
          )}
          <option value="sdk">SDK Driver (pinned)</option>
          <option value="acp">ACP Driver (pinned)</option>
          <option value="tmux">Tmux Driver (pinned)</option>
          <option value="ntm">NTM Driver (pinned)</option>
        </select>
        <select
          value={providerSelection}
          aria-label="Model provider"
          onChange={(event) =>
            onChange({
              ...value,
              provider: (event.target.value ||
                (value.routingEnabled ? value.provider : "")) as
                | SessionProvider
                | "",
              pinProvider: event.target.value !== "",
            })
          }
        >
          {(value.routingEnabled || allowGatewayDefaults) && (
            <option value="">
              {value.routingEnabled
                ? "Auto via policy — provider"
                : "Gateway default provider"}
            </option>
          )}
          <option value="claude">Claude (pinned)</option>
          <option value="codex">Codex (pinned)</option>
          <option value="gemini">Gemini (pinned)</option>
        </select>
        {value.routingEnabled && (
          <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <input
              type="checkbox"
              checked={value.pinModel}
              onChange={(event) =>
                onChange({ ...value, pinModel: event.target.checked })
              }
            />
            Pin model
          </label>
        )}
        <input
          type="text"
          value={value.routingEnabled && !value.pinModel ? "" : value.model}
          disabled={value.routingEnabled && !value.pinModel}
          onChange={(event) =>
            onChange({ ...value, model: event.target.value, pinModel: true })
          }
          placeholder={
            value.routingEnabled && !value.pinModel
              ? "Auto via policy — model"
              : "Model name (optional)"
          }
          aria-label="Model name"
        />
        <input
          type="text"
          value={value.workingDirectory}
          onChange={(event) =>
            onChange({ ...value, workingDirectory: event.target.value })
          }
          placeholder="Working directory"
          aria-label="Working directory"
        />
        <input
          type="text"
          value={value.workspaceId}
          onChange={(event) =>
            onChange({ ...value, workspaceId: event.target.value })
          }
          placeholder={workspacePlaceholder}
          aria-label="New session workspace ID"
        />
        {value.routingEnabled && (
          <input
            type="text"
            value={value.taskType}
            maxLength={120}
            onChange={(event) =>
              onChange({ ...value, taskType: event.target.value })
            }
            placeholder="Task type (optional)"
            aria-label="Routing task type"
          />
        )}
      </div>
    </fieldset>
  );
}
