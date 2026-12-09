import { createHash } from "node:crypto";
import type { ReservationWaitEvidence } from "@flywheel/shared/types";
import type { Conflict } from "./conflict.service";

interface Lease {
  id: string;
  projectId: string;
  holderId: string;
  patterns: string[];
  expiresAt: string;
}

export interface ReservationWait extends ReservationWaitEvidence {
  conflictId: string;
  overlappingPattern: string;
  detectedAt: string;
}

/** The owner in an observation is historical. A handoff may have moved its lease. */
export function reservationWaits(
  observations: Conflict[],
  leases: Lease[],
  now = Date.now(),
): Map<string, ReservationWait[]> {
  const active = new Map(
    leases
      .filter((lease) => Date.parse(lease.expiresAt) > now)
      .map((lease) => [lease.id, lease]),
  );
  const projects = new Map<string, ReservationWait[]>();
  for (const conflict of observations) {
    if (conflict.type !== "reservation_overlap" || conflict.resolvedAt)
      continue;
    const { existingReservationId, requesterId, overlappingPattern } =
      conflict.metadata;
    if (
      typeof existingReservationId !== "string" ||
      typeof requesterId !== "string" ||
      typeof overlappingPattern !== "string"
    )
      continue;
    const lease = active.get(existingReservationId);
    if (
      !lease ||
      lease.projectId !== conflict.projectId ||
      lease.holderId === requesterId
    )
      continue;
    const waits = projects.get(lease.projectId) ?? [];
    waits.push({
      conflictId: conflict.id,
      detectedAt: conflict.detectedAt.toISOString(),
      overlappingPattern,
      reservationId: lease.id,
      holderId: lease.holderId,
      waiterId: requesterId,
      patterns: lease.patterns,
      expiresAt: lease.expiresAt,
    });
    projects.set(lease.projectId, waits);
  }
  return projects;
}

/** Find strongly connected groups without enumerating every possible cycle. */
export function reservationDeadlocks(
  projectId: string,
  observations: ReservationWait[],
) {
  const distinct = new Map<string, ReservationWait>();
  const forward = new Map<string, string[]>();
  const reverse = new Map<string, string[]>();
  for (const wait of observations) {
    const key = JSON.stringify([wait.waiterId, wait.reservationId]);
    const prior = distinct.get(key);
    if (prior) {
      if (wait.detectedAt < prior.detectedAt) distinct.set(key, wait);
      continue;
    }
    distinct.set(key, wait);
    const outgoing = forward.get(wait.waiterId) ?? [];
    outgoing.push(wait.holderId);
    forward.set(wait.waiterId, outgoing);
    const incoming = reverse.get(wait.holderId) ?? [];
    incoming.push(wait.waiterId);
    reverse.set(wait.holderId, incoming);
  }
  // Both passes use explicit stacks, including on a very long acyclic chain.
  const visited = new Set<string>();
  const finished: string[] = [];
  for (const start of forward.keys()) {
    if (visited.has(start)) continue;
    const stack = [{ id: start, next: 0 }];
    visited.add(start);
    while (stack.length) {
      const top = stack[stack.length - 1]!;
      const neighbor = forward.get(top.id)?.[top.next++];
      if (neighbor === undefined) {
        finished.push(top.id);
        stack.pop();
      } else if (!visited.has(neighbor)) {
        visited.add(neighbor);
        stack.push({ id: neighbor, next: 0 });
      }
    }
  }
  const groups = new Map<string, ReservationWait[]>();
  const membership = new Map<string, string>();
  for (const start of finished.reverse()) {
    if (membership.has(start)) continue;
    const stack = [start];
    membership.set(start, start);
    while (stack.length) {
      for (const neighbor of reverse.get(stack.pop()!) ?? []) {
        if (membership.has(neighbor)) continue;
        membership.set(neighbor, start);
        stack.push(neighbor);
      }
    }
  }
  for (const key of [...distinct.keys()].sort()) {
    const wait = distinct.get(key)!;
    const group = membership.get(wait.waiterId)!;
    if (group !== membership.get(wait.holderId)) continue;
    const waits = groups.get(group) ?? [];
    waits.push(wait);
    groups.set(group, waits);
  }
  return Array.from(groups.values(), (waits) => {
    const evidence: ReservationWaitEvidence[] = waits.map(
      ({ reservationId, waiterId, holderId, patterns, expiresAt }) => ({
        reservationId,
        waiterId,
        holderId,
        patterns,
        expiresAt,
      }),
    );
    // The review ID changes if the owner, lease extent, expiry, or participants change.
    const digest = createHash("sha256")
      .update(JSON.stringify([projectId, evidence]))
      .digest("hex");
    return {
      id: `reservation-cycle-${digest}`,
      projectId,
      conflictType: "deadlock" as const,
      severity: "critical" as const,
      involvedAgents: [...new Set(waits.map((wait) => wait.waiterId))].sort(),
      involvedResources: [
        ...new Set(waits.map((wait) => wait.overlappingPattern)),
      ].sort(),
      detectedAt: waits.reduce(
        (last, wait) => (wait.detectedAt > last ? wait.detectedAt : last),
        "",
      ),
      waits: evidence,
    };
  });
}
