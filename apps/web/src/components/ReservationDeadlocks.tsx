import type { DeadlockReleaseReceipt } from "@flywheel/shared/types";
import { useEffect, useRef, useState } from "react";
import {
  type ConflictNode,
  type DeadlockRelease,
  GraphHttpError,
  releaseDeadlockLease,
} from "../hooks/useCollabGraph";

export function ReservationDeadlocks({
  conflicts,
  onRefresh,
}: {
  conflicts: ConflictNode[];
  onRefresh: () => void;
}) {
  const [selected, setSelected] = useState<DeadlockRelease | null>(null);
  const [unconfirmed, setUnconfirmed] = useState<DeadlockRelease | null>(null);
  const [staleCycleId, setStaleCycleId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<DeadlockReleaseReceipt | null>(null);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  const cycles = conflicts.filter(
    (conflict) =>
      conflict.conflictType === "deadlock" &&
      conflict.projectId &&
      conflict.waits?.length,
  );
  if (!cycles.length && !error && !receipt && !busy) return null;

  async function confirm(action: DeadlockRelease) {
    if (pending.current) return;
    const request = new AbortController();
    pending.current = request;
    setBusy(true);
    setUnconfirmed(null);
    setError(null);
    try {
      const result = await releaseDeadlockLease(action, request.signal);
      if (request.signal.aborted) return;
      setReceipt(result);
      setSelected(null);
    } catch (cause) {
      if (request.signal.aborted) return;
      setSelected(null);
      if (cause instanceof GraphHttpError && cause.status === 409) {
        setStaleCycleId(action.cycleId);
      }
      if (!(cause instanceof GraphHttpError) || cause.status >= 500) {
        setUnconfirmed(action);
      }
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not confirm reservation release.",
      );
    } finally {
      pending.current = null;
      if (!request.signal.aborted) {
        setBusy(false);
        onRefresh();
      }
    }
  }

  return (
    <section
      className="card"
      id="reservation-deadlocks"
      aria-label="Circular reservation waits"
    >
      <h2>Circular reservation waits</h2>
      {receipt && (
        <p role="status">
          Released <code>{receipt.reservationId}</code> held by{" "}
          {receipt.holderId} in {receipt.projectId}. Confirmed for{" "}
          {receipt.releasedBy} at{" "}
          {new Date(receipt.releasedAt).toLocaleString()}. Waiting agents can
          retry acquisition.
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      {unconfirmed && (
        <button
          type="button"
          disabled={busy}
          onClick={() => void confirm(unconfirmed)}
        >
          Retry confirmed release of {unconfirmed.reservationId}
        </button>
      )}
      {cycles.map((cycle) => {
        if (cycle.id === staleCycleId) return null;
        const leases = new Map<
          string,
          {
            holderId: string;
            patterns: string[];
            expiresAt: string;
            waiters: string[];
          }
        >();
        for (const wait of cycle.waits!) {
          const lease = leases.get(wait.reservationId);
          if (lease) lease.waiters.push(wait.waiterId);
          else
            leases.set(wait.reservationId, {
              ...wait,
              waiters: [wait.waiterId],
            });
        }
        return (
          <article key={cycle.id}>
            <h3>{cycle.projectId}</h3>
            <p>
              These agents have outstanding requests for reservations held by
              one another.
            </p>
            <ul>
              {Array.from(leases, ([id, lease]) => {
                const reviewing =
                  selected?.cycleId === cycle.id &&
                  selected.reservationId === id;
                return (
                  <li key={id}>
                    <strong>{lease.holderId}</strong> holds <code>{id}</code>.
                    Waiting: {lease.waiters.join(", ")}.
                    <p>
                      Reserved paths:{" "}
                      {lease.patterns.map((pattern) => (
                        <code key={pattern} style={{ marginRight: 8 }}>
                          {pattern}
                        </code>
                      ))}{" "}
                      · Expires {new Date(lease.expiresAt).toLocaleString()}
                    </p>
                    {reviewing ? (
                      <div
                        role="group"
                        aria-label="Confirm reservation release"
                      >
                        <p>
                          Release all listed paths held by {lease.holderId}{" "}
                          under this lease?
                        </p>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void confirm(selected)}
                        >
                          Confirm release
                        </button>{" "}
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => setSelected(null)}
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        disabled={busy}
                        aria-label={`Review release of ${id}`}
                        onClick={() => {
                          setError(null);
                          setReceipt(null);
                          setUnconfirmed(null);
                          setSelected({
                            cycleId: cycle.id,
                            projectId: cycle.projectId!,
                            reservationId: id,
                            holderId: lease.holderId,
                          });
                        }}
                      >
                        Review release
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          </article>
        );
      })}
    </section>
  );
}
