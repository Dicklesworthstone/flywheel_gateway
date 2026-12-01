import { useEffect, useState } from "react";
import {
  type ContextPackSummary,
  type ContextSource,
  type ContextSourceStatus,
  useContextPacks,
} from "../../hooks/useContextPacks";
import { useUiStore } from "../../stores/ui";
import { StatusPill } from "../ui/StatusPill";

const sources: Array<[ContextSource, string]> = [
  ["triage", "Bead priorities"],
  ["memory", "Memory rules"],
  ["search", "Session search"],
  ["history", "Conversation"],
];

const sourceLabels: Record<ContextSourceStatus["status"], string> = {
  available: "Available",
  empty: "No matching content",
  unavailable: "Unavailable",
  error: "Could not load",
  disabled: "Not requested",
};

export function ContextPackPanel({
  agentId,
  instructionDraft,
  selectedPack,
  onSelect,
  sending = false,
}: {
  agentId: string;
  instructionDraft: string;
  selectedPack: ContextPackSummary | null;
  onSelect: (pack: ContextPackSummary | null) => void;
  sending?: boolean;
}) {
  const mockMode = useUiStore((state) => state.mockMode);
  const [taskContext, setTaskContext] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [maxTokens, setMaxTokens] = useState("12000");
  const [inspectedId, setInspectedId] = useState<string | null>(
    selectedPack?.id ?? null,
  );
  const [formError, setFormError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now);
  const { list, detail, build, enabled } = useContextPacks(
    agentId,
    inspectedId,
  );

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, []);

  const pack = detail.data;
  const expired = Boolean(pack && Date.parse(pack.expiresAt) <= now);
  const unsupported = Boolean(pack && pack.binding.contextTokens === null);
  const isAttached = Boolean(pack && selectedPack?.id === pack.id);

  async function buildPack() {
    setFormError(null);
    const tokenLimit = maxTokens.trim() ? Number(maxTokens) : undefined;
    if (
      tokenLimit !== undefined &&
      (!Number.isSafeInteger(tokenLimit) ||
        tokenLimit < 1000 ||
        tokenLimit > 500000)
    ) {
      setFormError(
        "Use a token limit between 1,000 and 500,000, or leave it empty.",
      );
      return;
    }
    const task = taskContext.trim() || instructionDraft.trim();
    try {
      const saved = await build.mutateAsync({
        ...(task && { taskContext: task }),
        ...(searchQuery.trim() && { searchQuery: searchQuery.trim() }),
        ...(tokenLimit !== undefined && { maxTokens: tokenLimit }),
      });
      setInspectedId(saved.id);
      setNow(Date.now());
    } catch {
      // Keep the complete draft visible; the mutation exposes the API error.
    }
  }

  if (mockMode) {
    return (
      <section aria-label="Context packs" style={{ marginBottom: 16 }}>
        <h4>Context packs</h4>
        <p className="muted">
          Turn off demo mode to prepare context for a live agent.
        </p>
      </section>
    );
  }

  return (
    <section
      aria-label="Context packs"
      style={{
        borderTop: "1px solid var(--border)",
        paddingTop: 12,
        marginBottom: 16,
      }}
    >
      <div className="card__header">
        <h4>Prepare context for the next prompt</h4>
        {selectedPack && <StatusPill tone="info">Pack attached</StatusPill>}
      </div>
      <p className="muted">
        Gather relevant beads, memory, prior sessions, and conversation from
        this agent’s project. Inspect the saved pack, attach it, then send your
        instruction. Building a pack does not start agent work.
      </p>
      {!agentId && <p>Select a live agent to prepare context.</p>}
      <details>
        <summary>Build a context pack</summary>
        <div style={{ display: "grid", gap: 10, margin: "12px 0" }}>
          <label>
            Task context (optional)
            <textarea
              aria-label="Context pack task"
              value={taskContext}
              onChange={(event) => setTaskContext(event.target.value)}
              placeholder="Leave empty to use your current prompt"
              rows={3}
              disabled={!enabled || build.isPending || sending}
              style={{ width: "100%" }}
            />
          </label>
          <label>
            Search previous sessions (optional)
            <input
              aria-label="Context pack search"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder="A problem, API, or implementation to look up"
              disabled={!enabled || build.isPending || sending}
              style={{ width: "100%" }}
            />
          </label>
          <label>
            Context pack token limit
            <input
              aria-label="Context pack token limit"
              type="number"
              min={1000}
              max={500000}
              step={1000}
              value={maxTokens}
              onChange={(event) => setMaxTokens(event.target.value)}
              placeholder="Use available capacity"
              disabled={!enabled || build.isPending || sending}
            />
          </label>
          <button
            type="button"
            disabled={!enabled || build.isPending || sending}
            onClick={() => void buildPack()}
          >
            {build.isPending ? "Building context…" : "Build and preview"}
          </button>
        </div>
      </details>
      {(formError || build.error) && (
        <p role="alert" className="error-text">
          {formError ?? build.error?.message}
        </p>
      )}
      <div
        style={{ display: "flex", flexWrap: "wrap", gap: 8, margin: "12px 0" }}
      >
        <label>
          Saved context packs{" "}
          <select
            aria-label="Saved context packs"
            value={inspectedId ?? ""}
            disabled={!enabled || sending}
            onChange={(event) => setInspectedId(event.target.value || null)}
          >
            <option value="">Choose a saved pack</option>
            {(list.data ?? []).map((item) => (
              <option key={item.id} value={item.id}>
                {new Date(item.createdAt).toLocaleString()} ·{" "}
                {item.renderedTokens.toLocaleString()} tokens
                {Date.parse(item.expiresAt) <= now ? " · expired" : ""}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          onClick={() => void list.refetch()}
          disabled={!enabled || list.isFetching}
        >
          Refresh packs
        </button>
        {selectedPack && (
          <button
            type="button"
            disabled={sending}
            onClick={() => onSelect(null)}
          >
            Detach context pack
          </button>
        )}
      </div>
      {list.isLoading && enabled && (
        <p role="status">Loading saved context packs…</p>
      )}
      {list.error && (
        <p role="alert" className="error-text">
          {list.error.message}
        </p>
      )}
      {inspectedId && detail.isLoading && (
        <p role="status">Loading context preview…</p>
      )}
      {detail.error && (
        <p role="alert" className="error-text">
          {detail.error.message}
        </p>
      )}
      {pack && (
        <div
          style={{
            border: "1px solid var(--border)",
            borderRadius: 8,
            padding: 12,
          }}
        >
          <p>
            <strong>
              {pack.renderedTokens.toLocaleString()} estimated tokens
            </strong>{" "}
            · {pack.binding.model} · Expires{" "}
            {new Date(pack.expiresAt).toLocaleTimeString()}
          </p>
          <p>
            Project: <code>{pack.binding.workingDirectory}</code>
          </p>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 16 }}>
            {sources.map(([key, label]) => {
              const source = pack.metadata.sources[key];
              const status = source?.status ?? "unavailable";
              return (
                <div key={key}>
                  <strong>{label}</strong>
                  <p>{sourceLabels[status]}</p>
                  {source?.message && <p className="muted">{source.message}</p>}
                </div>
              );
            })}
          </div>
          {pack.metadata.truncations.length > 0 && (
            <p className="muted">
              Some source content was shortened to fit the token budget. Review
              the preview before attaching.
            </p>
          )}
          <details>
            <summary>Read saved context</summary>
            <pre
              style={{
                whiteSpace: "pre-wrap",
                overflowWrap: "anywhere",
                maxHeight: 320,
                overflowY: "auto",
              }}
            >
              {pack.rendered}
            </pre>
          </details>
          {expired && (
            <p role="alert">
              This pack has expired. Build a new pack before attaching it.
            </p>
          )}
          {unsupported && (
            <p role="alert">
              This driver cannot verify remaining context capacity. The pack can
              be inspected, but cannot be attached to this agent.
            </p>
          )}
          <p className="muted">
            Rebuild after the agent’s conversation or configuration changes. The
            Gateway checks the pack again when you send.
          </p>
          <button
            type="button"
            disabled={
              !enabled ||
              expired ||
              unsupported ||
              sending ||
              Boolean(detail.error) ||
              isAttached
            }
            onClick={() => onSelect(pack)}
          >
            {isAttached ? "Attached to next prompt" : "Attach to next prompt"}
          </button>
        </div>
      )}
      {selectedPack && (
        <p role="status">
          The next prompt will include pack <code>{selectedPack.id}</code>. Your
          instruction is sent only when you choose Send Prompt.
        </p>
      )}
    </section>
  );
}
