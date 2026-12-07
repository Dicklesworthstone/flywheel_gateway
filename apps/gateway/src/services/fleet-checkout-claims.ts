/**
 * Shared durable checkout claims for fleet syncs and agent sweeps.
 *
 * Call the conflict check inside the same immediate SQLite transaction that
 * writes the new claim. This module never starts processes or resolves paths;
 * callers provide canonical paths captured during their read-only preparation.
 */

import { readFileSync, readlinkSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { inArray } from "drizzle-orm";
import { z } from "zod";
import type { db } from "../db";
import {
  agentSweepSessions,
  type FleetSyncExecutionReceipt,
  fleetSyncOps,
} from "../db/schema";

export interface FleetProcessScope {
  bootId: string | null;
  pidNamespace: string | null;
}

export interface FleetProcessIdentity extends FleetProcessScope {
  pid: number;
  startTicks: string | null;
}

export type FleetProcessPresence = "alive" | "absent" | "unknown";

export function readFleetProcessScope(): FleetProcessScope {
  try {
    return {
      bootId: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
      pidNamespace: readlinkSync("/proc/self/ns/pid"),
    };
  } catch {
    // A foreign host, PID namespace, or platform cannot be inspected safely.
    return { bootId: null, pidNamespace: null };
  }
}

export function readFleetProcessStartTicks(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // comm (field 2) can itself contain whitespace and parentheses.
    const fields = stat
      .slice(stat.lastIndexOf(")") + 1)
      .trim()
      .split(/\s+/);
    const startTicks = fields[19]; // Field 22, with field 3 at index zero.
    return startTicks && /^\d+$/.test(startTicks) ? startTicks : null;
  } catch {
    return null;
  }
}

export function hasLocalFleetProcessScope(scope: FleetProcessScope): boolean {
  const current = readFleetProcessScope();
  return (
    scope.bootId !== null &&
    scope.pidNamespace !== null &&
    scope.bootId === current.bootId &&
    scope.pidNamespace === current.pidNamespace
  );
}

export function inspectFleetProcess(
  identity: FleetProcessIdentity,
): FleetProcessPresence {
  if (!hasLocalFleetProcessScope(identity)) return "unknown";
  try {
    process.kill(identity.pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH"
      ? "absent"
      : "unknown";
  }
  const startTicks = readFleetProcessStartTicks(identity.pid);
  if (startTicks === null || identity.startTicks === null) return "unknown";
  // A reused PID belongs to a different process; never signal that process.
  return startTicks === identity.startTicks ? "alive" : "absent";
}

export function inspectFleetProcessGroup(
  identity: FleetProcessIdentity & { processGroupId: number | null },
): FleetProcessPresence {
  if (
    identity.processGroupId === null ||
    !hasLocalFleetProcessScope(identity) ||
    process.platform === "win32"
  )
    return "unknown";
  try {
    // Probe only. Recovery never sends a termination signal to recorded PIDs.
    process.kill(-identity.processGroupId, 0);
    return "alive";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH"
      ? "absent"
      : "unknown";
  }
}

function isCanonicalCheckoutPath(path: unknown): path is string {
  return (
    typeof path === "string" &&
    path.length > 0 &&
    path.length <= 4096 &&
    !path.includes("\0") &&
    isAbsolute(path) &&
    resolve(path) === path
  );
}

const processScopeSchema = z.object({
  bootId: z.string().min(1).max(128).nullable(),
  startTicks: z.string().regex(/^\d+$/).nullable(),
  pidNamespace: z.string().min(1).max(128).nullable(),
});
const executionReceiptSchema = z
  .object({
    version: z.literal(1),
    checkoutPath: z.string().refine(isCanonicalCheckoutPath).nullable(),
    owner: processScopeSchema
      .extend({
        instanceId: z.string().min(1).max(128),
        hostname: z.string().min(1).max(255),
        pid: z.number().int().positive(),
      })
      .passthrough()
      .nullable(),
    dispatchStarted: z.boolean(),
    dispatchPending: z.boolean(),
    processes: z
      .array(
        processScopeSchema
          .extend({
            pid: z.number().int().positive(),
            processGroupId: z.number().int().min(2).nullable(),
          })
          .passthrough(),
      )
      .max(64),
    resolution: z
      .object({
        outcome: z.enum(["success", "failed"]),
        reviewedBy: z.string().min(1),
        reviewedAt: z.string().datetime(),
        notes: z.string().min(1),
        verification: z.enum(["processes_absent", "operator_reviewed"]),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

/** Admission and recovery must agree on whether a sync receipt is trustworthy. */
export function parseFleetSyncExecutionReceipt(
  value: unknown,
): FleetSyncExecutionReceipt | null {
  const parsed = executionReceiptSchema.safeParse(value);
  return parsed.success ? (parsed.data as FleetSyncExecutionReceipt) : null;
}

/** Read only the original saved targets; current registrations are not proof. */
export function parseFleetSweepRepositoryPaths(
  session: Pick<
    typeof agentSweepSessions.$inferSelect,
    "targetRepos" | "config"
  >,
): Record<string, string> | null {
  try {
    const ids: unknown = JSON.parse(session.targetRepos);
    const paths = (session.config as { repositoryPaths?: unknown } | null)
      ?.repositoryPaths;
    if (
      !Array.isArray(ids) ||
      ids.length === 0 ||
      new Set(ids).size !== ids.length ||
      paths === null ||
      typeof paths !== "object" ||
      Array.isArray(paths)
    )
      return null;
    const snapshots = paths as Record<string, unknown>;
    if (
      !ids.every(
        (id) =>
          typeof id === "string" &&
          id.length > 0 &&
          Object.hasOwn(snapshots, id) &&
          isCanonicalCheckoutPath(snapshots[id]),
      )
    )
      return null;
    return Object.fromEntries(
      ids.map((id: string) => [id, snapshots[id] as string]),
    );
  } catch {
    return null;
  }
}

export interface FleetCheckoutConflict {
  kind: "sync" | "sweep";
  id: string;
  sessionId: string | null;
  reason: "same_repository" | "same_checkout" | "unknown_checkout";
}

/** Must share the caller's immediate admission transaction and its claim write. */
export function findFleetCheckoutConflict(
  tx: Pick<typeof db, "select">,
  selected: Readonly<Record<string, string>>,
  options: { excludeSweepId?: string } = {},
): FleetCheckoutConflict | null {
  const ids = new Set(Object.keys(selected));
  const paths = new Set(Object.values(selected));
  if (
    ids.size === 0 ||
    [...paths].some((path) => !isCanonicalCheckoutPath(path))
  )
    throw new Error("Fleet admission requires canonical checkout snapshots");

  const syncs = tx
    .select({
      id: fleetSyncOps.id,
      repoId: fleetSyncOps.repoId,
      sessionId: fleetSyncOps.correlationId,
      executionReceipt: fleetSyncOps.executionReceipt,
    })
    .from(fleetSyncOps)
    .where(inArray(fleetSyncOps.status, ["pending", "running"]))
    .all();
  for (const operation of syncs) {
    const path = parseFleetSyncExecutionReceipt(
      operation.executionReceipt,
    )?.checkoutPath;
    const reason =
      operation.repoId && ids.has(operation.repoId)
        ? "same_repository"
        : !path
          ? "unknown_checkout"
          : paths.has(path)
            ? "same_checkout"
            : null;
    if (reason)
      return {
        kind: "sync",
        id: operation.id,
        sessionId: operation.sessionId,
        reason,
      };
  }

  const sweeps = tx
    .select({
      id: agentSweepSessions.id,
      targetRepos: agentSweepSessions.targetRepos,
      config: agentSweepSessions.config,
    })
    .from(agentSweepSessions)
    .where(
      inArray(agentSweepSessions.status, ["pending", "running", "interrupted"]),
    )
    .all();
  for (const session of sweeps) {
    if (session.id === options.excludeSweepId) continue;
    const reserved = parseFleetSweepRepositoryPaths(session);
    const reason = !reserved
      ? "unknown_checkout"
      : Object.keys(reserved).some((id) => ids.has(id))
        ? "same_repository"
        : Object.values(reserved).some((path) => paths.has(path))
          ? "same_checkout"
          : null;
    if (reason)
      return { kind: "sweep", id: session.id, sessionId: session.id, reason };
  }
  return null;
}
