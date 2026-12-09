import { useEffect, useState } from "react";
import {
  fetchCollaborationHandoffs,
  type GraphHandoff,
  type GraphStats,
} from "../hooks/useCollabGraph";
import { handoffReviewHref } from "../hooks/useHandoffs";
import { StatusPill } from "./ui/StatusPill";

const stateLabels = {
  pending: "Awaiting acceptance",
  transferring: "Transferring",
  needs_review: "Needs review",
} as const;

interface QueuePage {
  handoffs: GraphHandoff[];
  nextCursor?: string;
}

export function CollaborationHandoffs({
  projectId,
  snapshot,
  firstCursor,
  stats,
}: {
  projectId: string;
  snapshot: GraphHandoff[];
  firstCursor: string | undefined;
  stats: GraphStats;
}) {
  const [history, setHistory] = useState<string[]>([]);
  const cursor = history.at(-1);
  const [page, setPage] = useState<(QueuePage & { cursor: string }) | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);

  // Re-read the displayed page whenever a live graph snapshot arrives.
  useEffect(() => {
    setError(null);
    if (!cursor) return;
    const controller = new AbortController();
    fetchCollaborationHandoffs(projectId, cursor, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) setPage({ ...result, cursor });
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        setPage(null);
        setError(
          cause instanceof Error
            ? cause.message
            : "Handoffs could not be loaded.",
        );
      });
    return () => controller.abort();
  }, [cursor, projectId, snapshot, retry]);

  const current = cursor
    ? page?.cursor === cursor
      ? page
      : null
    : { handoffs: snapshot, nextCursor: firstCursor };
  const next = current?.nextCursor;
  const total =
    (stats.pendingHandoffs ?? 0) +
    (stats.transferringHandoffs ?? 0) +
    (stats.handoffsNeedingReview ?? 0);
  return (
    <section className="card" aria-labelledby="collaboration-handoffs-title">
      <div className="card__header">
        <h2 id="collaboration-handoffs-title">Handoffs</h2>
        {current && total > current.handoffs.length && (
          <span className="muted">
            Showing {current.handoffs.length} of {total}
          </span>
        )}
      </div>
      {error ? (
        <div role="alert">
          {error}{" "}
          <button type="button" onClick={() => setRetry((value) => value + 1)}>
            Retry handoff page
          </button>
        </div>
      ) : !current ? (
        <p>Loading handoffs…</p>
      ) : current.handoffs.length === 0 ? (
        <p className="muted">
          {cursor
            ? "No handoffs remain on this page."
            : "No open handoffs or transfers needing review."}
        </p>
      ) : (
        <div className="data-table__container">
          <table
            className="data-table__table"
            aria-label="Open handoffs and recovery"
          >
            <thead>
              <tr>
                <th scope="col">Status</th>
                <th scope="col">Project</th>
                <th scope="col">From</th>
                <th scope="col">To</th>
                <th scope="col">Handoff</th>
              </tr>
            </thead>
            <tbody>
              {current.handoffs.map((handoff) => {
                const agentId =
                  handoff.state === "needs_review"
                    ? handoff.sourceAgentId
                    : (handoff.targetAgentId ?? handoff.sourceAgentId);
                return (
                  <tr key={handoff.id}>
                    <td>
                      <StatusPill
                        tone={
                          handoff.state === "needs_review" ? "warning" : "info"
                        }
                      >
                        {stateLabels[handoff.state]}
                      </StatusPill>
                      {handoff.deliveryStatus === "uncertain" && (
                        <div className="muted">Context delivery uncertain</div>
                      )}
                    </td>
                    <td>{handoff.projectId}</td>
                    <td>{handoff.sourceAgentId}</td>
                    <td>{handoff.targetAgentId ?? "Open to workspace"}</td>
                    <td>
                      <a href={handoffReviewHref(agentId, handoff.id)}>
                        {handoff.id}
                      </a>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {(cursor || next) && (
        <nav aria-label="Handoff pages">
          {cursor && (
            <button
              type="button"
              onClick={() => setHistory((stack) => stack.slice(0, -1))}
            >
              Previous handoffs
            </button>
          )}
          {next && (
            <button
              type="button"
              onClick={() => setHistory((stack) => [...stack, next])}
            >
              Next handoffs
            </button>
          )}
        </nav>
      )}
    </section>
  );
}
