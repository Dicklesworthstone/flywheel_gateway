import { useState } from "react";
import {
  type SloDefinition,
  SloDefinitionInputSchema,
  type SloEvaluation,
  useSloManagement,
} from "../../hooks/useSloManagement";
import { StatusPill } from "../ui/StatusPill";

interface Draft {
  name: string;
  target: string;
  source: SloDefinition["source"];
  objectiveMs: string;
  errorBudgetPercent: string;
  window: SloDefinition["window"];
}

const emptyDraft: Draft = {
  name: "",
  target: "",
  source: "http",
  objectiveMs: "500",
  errorBudgetPercent: "1",
  window: "1h",
};
const sourceLabel = { http: "HTTP requests", synthetic: "Synthetic probes" };
const windowLabel = { "1h": "1 hour", "6h": "6 hours", "24h": "24 hours" };

function metric(value: number | null | undefined, suffix: string) {
  return value === null || value === undefined
    ? "—"
    : `${value.toLocaleString(undefined, { maximumFractionDigits: 2 })}${suffix}`;
}

function Evaluation({ value }: { value: SloEvaluation | undefined }) {
  if (!value) return <p className="muted">Status unavailable.</p>;
  if (value.state === "no_data")
    return (
      <p className="muted">
        No matching {sourceLabel[value.source].toLowerCase()} in this window
        since the latest measurement settings were saved.
      </p>
    );
  return (
    <>
      <p>
        <strong>
          {value.violationCount.toLocaleString()} of{" "}
          {value.sampleCount.toLocaleString()} samples violated the objective
        </strong>
        {" · "}
        {metric(value.violationRatePercent, "%")}
        {" · "}
        {metric(value.burnRate, "× budget burn")}
      </p>
      <p className="muted">
        Approximate latency: p50 {metric(value.p50Ms, " ms")} · p95{" "}
        {metric(value.p95Ms, " ms")} · p99 {metric(value.p99Ms, " ms")}.{" "}
        {value.errorCount.toLocaleString()} failed samples.
      </p>
      {value.lastSampleAt && (
        <p className="muted">
          Last sample:{" "}
          <time dateTime={value.lastSampleAt}>
            {new Date(value.lastSampleAt).toLocaleString()}
          </time>
        </p>
      )}
    </>
  );
}

export function SloManagementPanel() {
  const api = useSloManagement();
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [editing, setEditing] = useState<SloDefinition | null>(null);
  const [deleting, setDeleting] = useState<SloDefinition | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const pending = api.save.isPending || api.remove.isPending;
  const definitions = api.definitions.isError
    ? undefined
    : api.definitions.data;
  const evaluations = api.evaluations.isError
    ? undefined
    : api.evaluations.data;
  const targets = api.targets.isError
    ? []
    : (api.targets.data ?? []).filter(
        (target) => target.source === draft.source,
      );
  const measurementChanged =
    editing &&
    (draft.target.trim() !== editing.target ||
      draft.source !== editing.source ||
      Number(draft.objectiveMs) !== editing.objectiveMs ||
      Number(draft.errorBudgetPercent) !== editing.errorBudgetPercent ||
      draft.window !== editing.window);

  function resetForm() {
    setEditing(null);
    setDraft(emptyDraft);
    setFormError(null);
    api.save.reset();
  }
  function edit(definition: SloDefinition) {
    setEditing(definition);
    setDeleting(null);
    setNotice(null);
    setFormError(null);
    api.save.reset();
    api.remove.reset();
    setDraft({
      name: definition.name,
      target: definition.target,
      source: definition.source,
      objectiveMs: String(definition.objectiveMs),
      errorBudgetPercent: String(definition.errorBudgetPercent),
      window: definition.window,
    });
  }
  async function save() {
    if (pending || api.mockMode) return;
    setFormError(null);
    setNotice(null);
    const parsed = SloDefinitionInputSchema.safeParse({
      ...draft,
      ...(editing && { id: editing.id }),
      objectiveMs: draft.objectiveMs.trim()
        ? Number(draft.objectiveMs)
        : Number.NaN,
      errorBudgetPercent: draft.errorBudgetPercent.trim()
        ? Number(draft.errorBudgetPercent)
        : Number.NaN,
    });
    if (!parsed.success) {
      setFormError(
        parsed.error.issues[0]?.message ?? "Check the objective settings.",
      );
      return;
    }
    try {
      const saved = await api.save.mutateAsync(parsed.data);
      setNotice(`Saved “${saved.name}”.`);
      resetForm();
    } catch {
      // Keep the complete draft and editing identity after a rejected write.
    }
  }
  async function remove() {
    if (!deleting || pending || api.mockMode) return;
    const resetEditing = editing?.id === deleting.id;
    setNotice(null);
    try {
      await api.remove.mutateAsync(deleting.id);
      setNotice(`Deleted “${deleting.name}”.`);
      if (resetEditing) resetForm();
      setDeleting(null);
    } catch {
      // Keep the selected objective available to retry or cancel.
    }
  }

  if (api.mockMode)
    return (
      <section
        className="card card--wide"
        aria-label="Service level objectives"
      >
        <h3>Service level objectives</h3>
        <p className="muted">
          Turn off mock mode to view and manage live service objectives.
        </p>
      </section>
    );

  return (
    <section className="card card--wide" aria-labelledby="slo-management-title">
      <div className="card__header">
        <h3 id="slo-management-title">Service level objectives</h3>
        <button
          type="button"
          disabled={
            pending ||
            api.definitions.isFetching ||
            api.evaluations.isFetching ||
            api.targets.isFetching
          }
          onClick={() => void api.refresh()}
        >
          Refresh objectives
        </button>
      </div>
      <p className="muted">
        Monitor gateway routes or synthetic probes against a latency limit and
        an allowed percentage of violations. HTTP server errors and failed
        probes also count as violations. Alerts use exact violation counts;
        displayed latency percentiles are approximate.
      </p>
      {api.definitions.error && (
        <p role="alert">
          Could not load objectives. {api.definitions.error.message}
        </p>
      )}
      {api.evaluations.error && (
        <p role="alert">
          Could not load current SLO status. {api.evaluations.error.message}
        </p>
      )}
      {api.definitions.isLoading && <p role="status">Loading objectives…</p>}
      {api.definitions.isSuccess && definitions?.length === 0 && (
        <p className="muted">No service objectives configured.</p>
      )}
      {definitions && definitions.length > 0 && (
        <ul
          aria-label="Configured service objectives"
          style={{ listStyle: "none", padding: 0, display: "grid", gap: 12 }}
        >
          {definitions.map((definition) => {
            const evaluation = evaluations?.find(
              (item) =>
                item.slo.id === definition.id &&
                item.slo.revision === definition.revision,
            );
            const state = evaluation?.state;
            return (
              <li
                key={definition.id}
                style={{
                  border: "1px solid var(--border)",
                  borderRadius: 8,
                  padding: 12,
                }}
              >
                <div className="card__header">
                  <h4>{definition.name}</h4>
                  <StatusPill
                    tone={
                      state === "breached"
                        ? "danger"
                        : state === "healthy"
                          ? "positive"
                          : "muted"
                    }
                  >
                    {state === "breached"
                      ? "Budget exceeded"
                      : state === "healthy"
                        ? "Within budget"
                        : state === "no_data"
                          ? "Awaiting samples"
                          : "Status unavailable"}
                  </StatusPill>
                </div>
                <p>
                  <code>{definition.target}</code> ·{" "}
                  {sourceLabel[definition.source]}
                </p>
                <p className="muted">
                  {definition.objectiveMs.toLocaleString()} ms latency limit ·{" "}
                  {definition.errorBudgetPercent}% error budget ·{" "}
                  {windowLabel[definition.window]} rolling window
                </p>
                <Evaluation value={evaluation} />
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    disabled={pending}
                    aria-label={`Edit ${definition.name}`}
                    onClick={() => edit(definition)}
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    disabled={pending}
                    aria-label={`Delete ${definition.name}`}
                    onClick={() => {
                      setDeleting(definition);
                      setNotice(null);
                      api.remove.reset();
                    }}
                  >
                    Delete
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {deleting && (
        <fieldset aria-label="Confirm objective deletion" disabled={pending}>
          <p>
            Delete <strong>{deleting.name}</strong> and its recorded
            measurements?
          </p>
          <button type="button" onClick={() => void remove()}>
            Confirm delete objective
          </button>{" "}
          <button
            type="button"
            onClick={() => {
              setDeleting(null);
              api.remove.reset();
            }}
          >
            Cancel deletion
          </button>
        </fieldset>
      )}
      {api.remove.error && (
        <p role="alert">
          Could not delete the objective. {api.remove.error.message}
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
      <form
        aria-label={
          editing ? "Edit service objective" : "Create service objective"
        }
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <h4>
          {editing ? `Edit ${editing.name}` : "Create a service objective"}
        </h4>
        <fieldset
          disabled={pending}
          style={{ border: 0, padding: 0, display: "grid", gap: 12 }}
        >
          <label>
            Name{" "}
            <input
              aria-label="Objective name"
              value={draft.name}
              maxLength={120}
              required
              onChange={(event) =>
                setDraft({ ...draft, name: event.target.value })
              }
            />
          </label>
          <label>
            Source{" "}
            <select
              aria-label="Objective source"
              value={draft.source}
              onChange={(event) =>
                setDraft({
                  ...draft,
                  source:
                    event.target.value === "synthetic" ? "synthetic" : "http",
                })
              }
            >
              <option value="http">HTTP requests</option>
              <option value="synthetic">Synthetic probes</option>
            </select>
          </label>
          <label>
            Observed targets{" "}
            <select
              aria-label="Observed targets"
              value=""
              onChange={(event) => {
                if (event.target.value)
                  setDraft({ ...draft, target: event.target.value });
              }}
            >
              <option value="">
                Choose an observed target or enter one below
              </option>
              {targets.map((target) => (
                <option key={target.target} value={target.target}>
                  {target.target} · {target.sampleCount.toLocaleString()}{" "}
                  observations
                </option>
              ))}
            </select>
          </label>
          {api.targets.error && (
            <p role="alert">
              Could not load observed targets. {api.targets.error.message}
            </p>
          )}
          {api.targets.isSuccess && targets.length === 0 && (
            <p className="muted">
              No observed {sourceLabel[draft.source].toLowerCase()} yet. You can
              enter a target before its first sample.
            </p>
          )}
          <p className="muted">
            Target observations are cumulative discovery counts, separate from
            each objective’s rolling samples.
          </p>
          <label>
            Target{" "}
            <input
              aria-label="Objective target"
              value={draft.target}
              maxLength={512}
              required
              placeholder={
                draft.source === "http" ? "GET /agents/:id" : "checkout-probe"
              }
              onChange={(event) =>
                setDraft({ ...draft, target: event.target.value })
              }
            />
          </label>
          <p className="muted">
            {draft.source === "http"
              ? "Use the registered route template, including the HTTP method, rather than a concrete agent ID or query string."
              : "Match the target label reported by your synthetic probe."}
          </p>
          <div style={{ display: "flex", gap: 16, flexWrap: "wrap" }}>
            <label>
              Latency limit (ms){" "}
              <input
                aria-label="Latency limit (ms)"
                type="number"
                min="0.001"
                max="86400000"
                step="any"
                required
                value={draft.objectiveMs}
                onChange={(event) =>
                  setDraft({ ...draft, objectiveMs: event.target.value })
                }
              />
            </label>
            <label>
              Error budget (%){" "}
              <input
                aria-label="Error budget (%)"
                type="number"
                min="0.01"
                max="50"
                step="0.01"
                required
                value={draft.errorBudgetPercent}
                onChange={(event) =>
                  setDraft({ ...draft, errorBudgetPercent: event.target.value })
                }
              />
            </label>
            <label>
              Rolling window{" "}
              <select
                aria-label="Rolling window"
                value={draft.window}
                onChange={(event) =>
                  setDraft({
                    ...draft,
                    window:
                      event.target.value === "6h"
                        ? "6h"
                        : event.target.value === "24h"
                          ? "24h"
                          : "1h",
                  })
                }
              >
                <option value="1h">1 hour</option>
                <option value="6h">6 hours</option>
                <option value="24h">24 hours</option>
              </select>
            </label>
          </div>
          <p className="muted">
            Measurements start after creation. Changing the target, source,
            latency limit, error budget or window clears previous measurements
            and starts a new observation period. Renaming preserves
            measurements.
          </p>
          {measurementChanged && (
            <p role="status">
              Saving these measurement changes will reset this objective’s
              history.
            </p>
          )}
          {(formError || api.save.error) && (
            <p role="alert">{formError ?? api.save.error?.message}</p>
          )}
          <div style={{ display: "flex", gap: 8 }}>
            <button type="submit" className="primary-button">
              {api.save.isPending
                ? "Saving objective…"
                : editing
                  ? "Save objective"
                  : "Create objective"}
            </button>
            {editing && (
              <button type="button" onClick={resetForm}>
                Cancel editing
              </button>
            )}
          </div>
        </fieldset>
      </form>
    </section>
  );
}
