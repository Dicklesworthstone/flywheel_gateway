import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { CreatePipelineInput } from "../../hooks/usePipelines";
import { useUiStore } from "../../stores/ui";
import { parsePipelineDefinition } from "./PipelineEditor";

interface PipelineTemplate {
  id: string;
  name: string;
  description: string;
  category: string;
  version: string;
  builtIn: boolean;
  variables: Array<{
    name: string;
    description: string;
    required: boolean;
    defaultValue?: string;
  }>;
  steps: Array<{
    id: string;
    name: string;
    type: string;
    commandOrPrompt: string;
  }>;
}

export interface PreparedPipelineTemplate {
  templateId: string;
  templateVersion: string;
  definition: CreatePipelineInput;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function readResponse(response: Response): Promise<unknown> {
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error =
      isRecord(body) && isRecord(body["error"]) ? body["error"] : body;
    const message =
      isRecord(error) && typeof error["message"] === "string"
        ? error["message"]
        : `Template request failed (HTTP ${response.status}).`;
    const details = isRecord(error) ? error["details"] : undefined;
    const fields = isRecord(details)
      ? (details["errors"] ?? details["fields"])
      : details;
    const issues = Array.isArray(fields)
      ? fields
          .filter(isRecord)
          .map((field) =>
            [field["field"] ?? field["path"], field["message"]]
              .filter((value) => typeof value === "string")
              .join(": "),
          )
      : [];
    throw new Error([message, ...issues.filter(Boolean)].join(" — "));
  }
  if (!isRecord(body) || !("data" in body)) {
    throw new Error("The gateway returned an invalid template response.");
  }
  return body["data"];
}

function parseTemplates(value: unknown): PipelineTemplate[] {
  if (
    !Array.isArray(value) ||
    value.some(
      (template) =>
        !isRecord(template) ||
        ["id", "name", "description", "category", "version"].some(
          (key) => typeof template[key] !== "string",
        ) ||
        typeof template["builtIn"] !== "boolean" ||
        !Array.isArray(template["variables"]) ||
        template["variables"].some(
          (variable) =>
            !isRecord(variable) ||
            typeof variable["name"] !== "string" ||
            typeof variable["description"] !== "string" ||
            typeof variable["required"] !== "boolean" ||
            (variable["defaultValue"] !== undefined &&
              typeof variable["defaultValue"] !== "string"),
        ) ||
        !Array.isArray(template["steps"]) ||
        template["steps"].length === 0 ||
        template["steps"].some(
          (step) =>
            !isRecord(step) ||
            ["id", "name", "type", "commandOrPrompt"].some(
              (key) => typeof step[key] !== "string",
            ),
        ),
    )
  ) {
    throw new Error("The gateway returned an invalid template catalog.");
  }
  return value as PipelineTemplate[];
}

export function PipelineTemplates({
  disabled,
  onPrepared,
  onCancel,
}: {
  disabled: boolean;
  onPrepared: (prepared: PreparedPipelineTemplate) => void;
  onCancel: () => void;
}) {
  const mockMode = useUiStore((state) => state.mockMode);
  const readOnly = disabled || mockMode;
  const [selectedId, setSelectedId] = useState("");
  const [name, setName] = useState("");
  const [workingDirectory, setWorkingDirectory] = useState("");
  const [workspaceId, setWorkspaceId] = useState("");
  const [variables, setVariables] = useState<Record<string, string>>({});
  const [preparation, setPreparation] = useState<AbortController | null>(null);
  const [error, setError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const preparing = preparation !== null && !preparation.signal.aborted;
  useEffect(() => {
    const cancelPending = () => {
      request.current?.abort();
      request.current = null;
    };
    if (readOnly) cancelPending();
    return cancelPending;
  }, [readOnly]);
  const templates = useQuery({
    queryKey: ["pipelines", "templates"],
    enabled: !readOnly,
    retry: false,
    queryFn: async ({ signal }) =>
      parseTemplates(
        await readResponse(await fetch("/api/templates/pipelines", { signal })),
      ),
  });
  const selected = templates.data?.find(
    (template) => template.id === selectedId,
  );
  const invalidatePreparation = () => {
    request.current?.abort();
    request.current = null;
    setPreparation(null);
    setError(null);
  };
  const chooseTemplate = (id: string) => {
    invalidatePreparation();
    const template = templates.data?.find((entry) => entry.id === id);
    setSelectedId(id);
    setName(template?.name ?? "");
    setVariables(
      Object.fromEntries(
        template?.variables.map((variable) => [
          variable.name,
          variable.defaultValue ?? "",
        ]) ?? [],
      ),
    );
  };
  const prepare = async () => {
    if (readOnly || useUiStore.getState().mockMode || !selected) return;
    invalidatePreparation();
    if (!name.trim() || !workingDirectory.trim()) {
      setError("Enter a pipeline name and working directory before reviewing.");
      return;
    }
    const missing = selected.variables.find(
      (variable) =>
        variable.required &&
        (variables[variable.name] === undefined ||
          variables[variable.name] === ""),
    );
    if (missing) {
      setError(`Enter a value for ${missing.name}.`);
      return;
    }
    const controller = new AbortController();
    request.current = controller;
    setPreparation(controller);
    try {
      const prepared = await readResponse(
        await fetch(
          `/api/templates/pipelines/${encodeURIComponent(selected.id)}/prepare`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            signal: controller.signal,
            body: JSON.stringify({
              name: name.trim(),
              workingDirectory: workingDirectory.trim(),
              ...(workspaceId.trim() && { workspaceId: workspaceId.trim() }),
              variables,
            }),
          },
        ),
      );
      if (
        controller.signal.aborted ||
        request.current !== controller ||
        useUiStore.getState().mockMode
      )
        return;
      if (
        !isRecord(prepared) ||
        prepared["templateId"] !== selected.id ||
        typeof prepared["templateVersion"] !== "string" ||
        !isRecord(prepared["definition"])
      ) {
        throw new Error("The gateway returned an invalid prepared pipeline.");
      }
      const definition = parsePipelineDefinition(
        JSON.stringify(prepared["definition"]),
      );
      onPrepared({
        templateId: selected.id,
        templateVersion: prepared["templateVersion"],
        definition,
      });
    } catch (cause) {
      if (!controller.signal.aborted)
        setError(
          cause instanceof Error
            ? cause.message
            : "Unable to prepare the pipeline.",
        );
    } finally {
      if (request.current === controller) {
        request.current = null;
        setPreparation(null);
      }
    }
  };
  return (
    <section
      className="card"
      style={{ marginBottom: "1rem" }}
      aria-label="Pipeline templates"
    >
      <div className="card__header">
        <h3>Create from a template</h3>
      </div>
      <div className="card__body" style={{ display: "grid", gap: 16 }}>
        <p className="muted">
          Choose a workflow, enter its variables, then review and edit its steps
          before creating a pipeline.
        </p>
        {templates.isLoading && <p className="muted">Loading templates...</p>}
        {templates.error && (
          <div role="alert">
            <p className="error-text">{templates.error.message}</p>
            <button
              type="button"
              className="btn btn--ghost"
              disabled={readOnly}
              onClick={() => void templates.refetch()}
            >
              Retry templates
            </button>
          </div>
        )}
        {templates.data?.length === 0 && (
          <p className="muted">No templates are available.</p>
        )}
        {error && (
          <p role="alert" className="error-text">
            {error}
          </p>
        )}
        <fieldset
          disabled={readOnly}
          style={{ border: 0, padding: 0, display: "grid", gap: 16 }}
        >
          <label>
            Pipeline template
            <select
              aria-label="Pipeline template"
              value={selectedId}
              onChange={(event) => chooseTemplate(event.target.value)}
            >
              <option value="">Choose a template</option>
              {templates.data?.map((template) => (
                <option key={template.id} value={template.id}>
                  {template.name}
                </option>
              ))}
            </select>
          </label>
          {selected && (
            <>
              <p>{selected.description}</p>
              <p className="muted">
                {selected.category.replaceAll("_", " ")} · Version{" "}
                {selected.version} · {selected.builtIn ? "Built-in" : "Custom"}
              </p>
              <label>
                Pipeline name
                <input
                  aria-label="Template pipeline name"
                  value={name}
                  onChange={(event) => {
                    invalidatePreparation();
                    setName(event.target.value);
                  }}
                />
              </label>
              <label>
                Working directory
                <input
                  aria-label="Template working directory"
                  placeholder="/absolute/path/to/project"
                  value={workingDirectory}
                  onChange={(event) => {
                    invalidatePreparation();
                    setWorkingDirectory(event.target.value);
                  }}
                />
              </label>
              <label>
                Workspace ID (optional)
                <input
                  aria-label="Template workspace ID"
                  placeholder="Defaults to working directory"
                  value={workspaceId}
                  onChange={(event) => {
                    invalidatePreparation();
                    setWorkspaceId(event.target.value);
                  }}
                />
              </label>
              {selected.variables.map((variable) => (
                <label key={variable.name}>
                  {variable.name}
                  {variable.required ? " (required)" : " (optional)"}
                  {variable.description && (
                    <span className="muted" style={{ display: "block" }}>
                      {variable.description}
                    </span>
                  )}
                  <textarea
                    aria-label={`Template variable ${variable.name}`}
                    rows={2}
                    value={variables[variable.name] ?? ""}
                    onChange={(event) => {
                      invalidatePreparation();
                      setVariables({
                        ...variables,
                        [variable.name]: event.target.value,
                      });
                    }}
                  />
                </label>
              ))}
              <section aria-label="Template step preview">
                <h4>Steps to review</h4>
                <ol>
                  {selected.steps.map((step) => (
                    <li key={step.id}>
                      <strong>{step.name}</strong>{" "}
                      <span className="muted">({step.type})</span>
                      <pre
                        style={{
                          whiteSpace: "pre-wrap",
                          overflowWrap: "anywhere",
                        }}
                      >
                        {step.commandOrPrompt}
                      </pre>
                    </li>
                  ))}
                </ol>
              </section>
              <button
                type="button"
                className="btn btn--primary"
                disabled={preparing}
                onClick={() => void prepare()}
              >
                {preparing ? "Preparing..." : "Review Pipeline"}
              </button>
            </>
          )}
        </fieldset>
        <button
          type="button"
          className="btn btn--ghost"
          onClick={() => {
            invalidatePreparation();
            onCancel();
          }}
        >
          Cancel template
        </button>
      </div>
    </section>
  );
}
