import { useEffect, useRef, useState } from "react";
import {
  type ContextAutomationAttempt,
  useAgentContext,
} from "../../hooks/useAgentContext";
import { useUiStore } from "../../stores/ui";
import { StatusPill, type Tone } from "../ui/StatusPill";

const tones: Record<string, Tone> = {
  healthy: "positive",
  warning: "warning",
  critical: "danger",
  emergency: "critical",
  prepared: "info",
  running: "info",
  deferred: "warning",
  needs_review: "danger",
  applied: "positive",
  failed: "danger",
  interrupted: "danger",
};

function number(value: number) {
  return value.toLocaleString(undefined, { maximumFractionDigits: 1 });
}

function time(value: string | null | undefined) {
  if (!value) return "Not yet recorded";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function AttemptRow({
  attempt,
  onInspectAgent,
}: {
  attempt: ContextAutomationAttempt;
  onInspectAgent: (agentId: string) => void;
}) {
  const evidence =
    attempt.action === "prepare" ? attempt.preparation : attempt.result;
  const hasTokens =
    typeof evidence?.beforeTokens === "number" &&
    Number.isFinite(evidence.beforeTokens) &&
    typeof evidence.afterTokens === "number" &&
    Number.isFinite(evidence.afterTokens);
  const checkpointId = evidence?.checkpointId ?? evidence?.safetyCheckpointId;
  const replacementId = attempt.result?.replacementAgentId;
  const applied =
    attempt.status === "applied" &&
    attempt.completedAt !== null &&
    attempt.result?.changed === true &&
    attempt.result.uncertain !== true;
  return (
    <li style={{ padding: "12px 0", borderTop: "1px solid var(--border)" }}>
      <div
        style={{
          display: "flex",
          gap: 8,
          flexWrap: "wrap",
          alignItems: "center",
        }}
      >
        <strong>
          {attempt.action === "prepare"
            ? "Prepare summary"
            : attempt.action === "compact"
              ? "Compact context"
              : "Rotate agent"}
        </strong>
        <StatusPill tone={tones[attempt.status] ?? "muted"}>
          {attempt.status.replaceAll("_", " ")}
        </StatusPill>
        <time dateTime={attempt.startedAt}>{time(attempt.startedAt)}</time>
      </div>
      <p className="muted">
        Attempt <code>{attempt.id}</code> · Source{" "}
        <code>{attempt.agentId}</code>
      </p>
      {attempt.reason && <p>{attempt.reason}</p>}
      {attempt.status === "no_change" && <p>No context change was applied.</p>}
      {hasTokens && (
        <p>
          {applied
            ? evidence?.tokenEstimate
              ? "Applied context estimate"
              : "Applied context"
            : "Planned context estimate"}
          : {number(evidence!.beforeTokens!)} → {number(evidence!.afterTokens!)}{" "}
          tokens.
          {!applied &&
            " These planned values do not confirm an applied change."}
        </p>
      )}
      {checkpointId && (
        <p>
          Safety checkpoint: <code>{checkpointId}</code>
        </p>
      )}
      {attempt.acknowledgedAt && (
        <p>
          Reviewed {time(attempt.acknowledgedAt)}
          {attempt.acknowledgedBy ? ` by ${attempt.acknowledgedBy}` : ""}.
        </p>
      )}
      {replacementId && (
        <button type="button" onClick={() => onInspectAgent(replacementId)}>
          {applied ? "Inspect replacement" : "Inspect reported replacement"}{" "}
          {replacementId}
        </button>
      )}
    </li>
  );
}

export function AgentContextPanel({
  agentId,
  isLive = true,
  onInspectAgent,
}: {
  agentId: string;
  isLive?: boolean;
  onInspectAgent: (agentId: string) => void;
}) {
  const context = useAgentContext(agentId);
  const addToast = useUiStore((state) => state.addToast);
  const [outcome, setOutcome] = useState<{
    agentId: string;
    message: string;
  } | null>(null);
  const [actionError, setActionError] = useState<{
    agentId: string;
    message: string;
  } | null>(null);
  const currentAgent = useRef(agentId);
  currentAgent.current = agentId;
  const mounted = useRef(true);
  const actionGeneration = useRef(0);
  const observedAttempt = useRef<{ agentId: string; signature: string } | null>(
    null,
  );
  const automation = context.automation.data;
  const health = context.health.data;
  const history = context.history.data;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!automation) return;
    const attempt = automation.lastAttempt;
    const signature = attempt ? `${attempt.id}:${attempt.status}` : "none";
    const previous = observedAttempt.current;
    observedAttempt.current = { agentId, signature };
    if (
      !previous ||
      previous.agentId !== agentId ||
      previous.signature === signature ||
      attempt?.status !== "applied" ||
      !attempt.completedAt ||
      attempt.result?.changed !== true ||
      attempt.result.uncertain === true
    )
      return;
    addToast({
      type: "info",
      title:
        attempt.action === "rotate"
          ? "Automatic context rotation applied"
          : "Automatic context compaction applied",
      message: attempt.result?.replacementAgentId
        ? `Agent ${agentId} was replaced by ${attempt.result.replacementAgentId}. Inspect the replacement in context history.`
        : `Context maintenance applied to ${agentId}. Verified results are available in context history.`,
    });
  }, [agentId, automation, addToast]);

  async function perform(
    action: () => Promise<{ message: string; replacementAgentId?: string }>,
  ) {
    const requestedAgentId = agentId;
    const generation = ++actionGeneration.current;
    setOutcome(null);
    setActionError(null);
    try {
      const result = await action();
      if (
        !mounted.current ||
        currentAgent.current !== requestedAgentId ||
        generation !== actionGeneration.current
      )
        return;
      setOutcome({ agentId: requestedAgentId, message: result.message });
      if (result.replacementAgentId) {
        addToast({
          type: "info",
          title: "Context rotation completed",
          message: result.message,
        });
        onInspectAgent(result.replacementAgentId);
      }
    } catch (error) {
      if (
        !mounted.current ||
        currentAgent.current !== requestedAgentId ||
        generation !== actionGeneration.current
      )
        return;
      setActionError({
        agentId: requestedAgentId,
        message:
          error instanceof Error ? error.message : "Context action failed",
      });
    }
  }

  if (!agentId || context.mockMode)
    return (
      <section className="card" style={{ marginTop: 16 }}>
        <h3>Context management</h3>
        <p className="muted">
          {context.mockMode
            ? "Live context management is unavailable in demo mode."
            : "Select an agent to inspect its context and automation policy."}
        </p>
      </section>
    );

  const needsReview = automation?.state === "needs_review";
  const unresolved = needsReview ? automation?.lastAttempt : undefined;
  const mutationPending =
    context.updatePolicy.isPending ||
    context.compact.isPending ||
    context.rotate.isPending ||
    context.acknowledge.isPending;
  const blocked =
    !isLive ||
    !automation ||
    Boolean(context.automation.error) ||
    needsReview ||
    automation.state === "running";
  const usageKnown =
    health?.usageKnown &&
    typeof health.currentTokens === "number" &&
    Number.isFinite(health.currentTokens) &&
    typeof health.percentUsed === "number" &&
    Number.isFinite(health.percentUsed);
  const historyAttempts = history?.attempts ?? [];
  const attempts =
    automation?.lastAttempt &&
    !historyAttempts.some(
      (attempt) => attempt.id === automation.lastAttempt?.id,
    )
      ? [automation.lastAttempt, ...historyAttempts]
      : historyAttempts;

  return (
    <section
      className="card card--wide"
      style={{ marginTop: 16 }}
      aria-label={`Context management for ${agentId}`}
    >
      <div className="card__header">
        <h3>Context management</h3>
        <code>{agentId}</code>
      </div>
      {!isLive && (
        <p className="muted">
          This source is not in the current live agent list. Its context history
          remains available; inspect a recorded replacement to continue.
        </p>
      )}
      {context.automation.isLoading && <p>Loading context automation…</p>}
      {context.automation.error && (
        <p role="alert">
          Could not load automation status: {context.automation.error.message}
        </p>
      )}
      {context.health.error && (
        <p role="alert">
          Could not load live context usage: {context.health.error.message}
          {health ? " Displayed usage is the last received reading." : ""}
        </p>
      )}
      {context.history.error && (
        <p role="alert">
          Could not load context history: {context.history.error.message}
        </p>
      )}
      {actionError?.agentId === agentId && (
        <p role="alert">Context action failed: {actionError.message}</p>
      )}
      {outcome?.agentId === agentId && <p role="status">{outcome.message}</p>}

      <div style={{ marginBottom: 12 }}>
        {usageKnown ? (
          <>
            <p>
              {health!.tokenEstimate
                ? "Estimated active context"
                : "Active context"}
              : {number(health!.currentTokens!)} / {number(health!.maxTokens)}{" "}
              tokens ({number(health!.percentUsed!)}%).
            </p>
            <progress
              aria-label="Context window used"
              max={100}
              value={Math.max(0, Math.min(100, health!.percentUsed!))}
              style={{ width: "100%" }}
            />
            <p className="muted">Usage checked {time(health!.checkedAt)}.</p>
          </>
        ) : (
          <p className="muted">
            {context.health.isLoading
              ? "Checking context usage…"
              : "Context usage unavailable. Automatic actions require usable context evidence."}
          </p>
        )}
        {health?.suggestion && <p className="muted">{health.suggestion}</p>}
      </div>

      {automation && (
        <>
          <div
            style={{
              display: "flex",
              gap: 8,
              flexWrap: "wrap",
              alignItems: "center",
              marginBottom: 12,
            }}
          >
            <StatusPill tone={automation.policy.enabled ? "info" : "muted"}>
              Policy {automation.policy.enabled ? "enabled" : "disabled"}
            </StatusPill>
            <StatusPill tone={tones[automation.state] ?? "muted"}>
              State: {automation.state.replaceAll("_", " ")}
            </StatusPill>
            <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <input
                type="checkbox"
                aria-label="Enable automatic context management"
                checked={automation.policy.enabled}
                disabled={
                  context.updatePolicy.isPending ||
                  context.acknowledge.isPending ||
                  Boolean(context.automation.error) ||
                  ((!isLive || needsReview) && !automation.policy.enabled)
                }
                onChange={(event) => {
                  const enabled = event.target.checked;
                  void perform(async () => {
                    const saved = await context.updatePolicy.mutateAsync({
                      agentId,
                      enabled,
                      expectedRevision: automation.policy.revision,
                    });
                    return {
                      message: `Automatic context policy ${saved.policy.enabled ? "enabled" : "disabled"}. ${saved.reason ?? "The runtime state below shows when actions can run."}`,
                    };
                  });
                }}
              />
              Enable automatic context management
            </label>
          </div>
          {automation.reason && <p>{automation.reason}</p>}
          {automation.capabilities.reason &&
            automation.capabilities.reason !== automation.reason && (
              <p className="muted">{automation.capabilities.reason}</p>
            )}
          <p className="muted">
            Prepare at {automation.policy.thresholds.warning}%; compact at{" "}
            {automation.policy.thresholds.critical}%; rotate at{" "}
            {automation.policy.thresholds.emergency}%. Target reduction{" "}
            {number(automation.policy.targetReduction * 100)}%; cooldown{" "}
            {number(automation.policy.cooldownMs / 1000)} seconds; maximum{" "}
            {automation.policy.maxActionsPerHour} actions per hour.
          </p>
          <p className="muted">
            Last automatic check: {time(automation.lastSample?.timestamp)}
            {automation.nextEligibleAt
              ? ` · Next eligible: ${time(automation.nextEligibleAt)}`
              : ""}
            .
          </p>
          {automation.prepared && (
            <p className="muted">
              Prepared plan {automation.prepared.preparationId ?? "available"}.
              It has not yet been applied to the live context.
            </p>
          )}
        </>
      )}

      {needsReview && (
        <div style={{ marginBottom: 12 }}>
          <h4>Review interrupted maintenance</h4>
          <p>
            Inspect the source agent, checkpoint, and any retained replacement
            before acknowledging this attempt. Acknowledgement keeps automation
            disabled; re-enable it separately after review.
          </p>
          {unresolved ? (
            <button
              type="button"
              disabled={mutationPending}
              onClick={() =>
                void perform(async () => {
                  await context.acknowledge.mutateAsync({
                    agentId,
                    attemptId: unresolved.id,
                  });
                  return {
                    message:
                      "Review recorded. Automation remains disabled until you explicitly enable it again.",
                  };
                })
              }
            >
              Mark attempt reviewed and keep automation disabled
            </button>
          ) : (
            <p role="alert">
              The unresolved attempt could not be identified. Refresh before
              acknowledging.
            </p>
          )}
        </div>
      )}

      <div
        style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 16 }}
      >
        <button
          type="button"
          disabled={
            blocked || mutationPending || !automation?.capabilities.compact
          }
          onClick={() =>
            void perform(async () => {
              const result = await context.compact.mutateAsync(agentId);
              if (!result.compacted)
                return {
                  message:
                    "No context change was applied. The gateway found no safe reduction for this request.",
                };
              return {
                message: `Context compacted: ${number(result.beforeTokens)} → ${number(result.afterTokens)} ${result.tokenEstimate ? "estimated " : ""}tokens.${result.targetMet ? "" : " The requested reduction target was not reached."}${result.safetyCheckpointId ? ` Safety checkpoint: ${result.safetyCheckpointId}.` : ""}`,
              };
            })
          }
        >
          {context.compact.isPending
            ? "Compacting context…"
            : "Compact context now"}
        </button>
        <button
          type="button"
          disabled={
            blocked || mutationPending || !automation?.capabilities.rotate
          }
          onClick={() =>
            void perform(async () => {
              const result = await context.rotate.mutateAsync(agentId);
              return {
                message: `Replaced ${agentId} with ${result.newSessionId}.${result.checkpointId ? ` Source checkpoint: ${result.checkpointId}.` : ""}`,
                replacementAgentId: result.newSessionId,
              };
            })
          }
        >
          {context.rotate.isPending
            ? "Rotating context…"
            : "Rotate context now"}
        </button>
        <button
          type="button"
          disabled={
            context.automation.isFetching ||
            context.health.isFetching ||
            context.history.isFetching
          }
          onClick={() => void context.refresh()}
        >
          Refresh context
        </button>
      </div>

      <h4>Automatic context action history</h4>
      {context.history.isLoading && <p>Loading context action history…</p>}
      {!context.history.isLoading &&
        !context.history.error &&
        attempts.length === 0 && (
          <p className="muted">
            No context actions have been recorded for this agent.
          </p>
        )}
      {attempts.length > 0 && (
        <ul style={{ listStyle: "none", padding: 0 }}>
          {attempts.map((attempt) => (
            <AttemptRow
              key={attempt.id}
              attempt={attempt}
              onInspectAgent={onInspectAgent}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
