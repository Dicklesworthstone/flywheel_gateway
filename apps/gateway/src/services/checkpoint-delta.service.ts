/**
 * Incremental Checkpoint Streaming & Checkpoint Diff Viewer Service
 * (bd-1qxhc, bd-qby4w)
 *
 * Provides:
 * 1. Incremental Checkpoint Streaming (bd-1qxhc):
 *    - Delta calculation (`additions`, `modifications`, `deletions`) against base checkpoint
 *    - Delta chain reconstruction (`reconstructCheckpointState`)
 *    - Periodic full snapshot bounding (`maxChainLength`) + byte savings ratio
 * 2. Checkpoint Diff Viewer (bd-qby4w):
 *    - Side-by-side structural comparison between any two checkpoints (`computeCheckpointDiff`)
 *    - File changes (`added`, `modified`, `deleted`), context token deltas, tool call deltas, and decision notes
 */

import { ulid } from "ulid";
import { z } from "zod";
import { sqlite } from "../db";
import { kvClearNamespace, kvGet, kvSet } from "./kv-persistence.service";

// ============================================================================
// Schemas & Types
// ============================================================================

export const CheckpointStateInputSchema = z.object({
  id: z.string().min(1).optional(),
  sessionId: z.string().min(1),
  // Paths are data, including legal filenames such as "constructor".
  files: z
    .custom<Record<string, string>>(
      (value) =>
        isDictionary(value) &&
        Object.values(value).every((entry) => typeof entry === "string"),
      "Expected a map of file paths to string content",
    )
    .default({}),
  contextTokens: z.number().int().min(0).default(0),
  toolCalls: z.array(z.string()).default([]),
  decisions: z.array(z.string()).default([]),
  metadata: z.custom<Record<string, unknown>>(isDictionary).default({}),
});

function isDictionary(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}

export type CheckpointState = z.infer<typeof CheckpointStateInputSchema> & {
  id: string;
  sequence: number;
  isFullSnapshot: boolean;
  baseCheckpointId: string | null;
  delta?: CheckpointDelta;
  fullSizeBytes: number;
  storedSizeBytes: number;
  compressionRatio: number;
  createdAt: string;
};

export interface DeltaEntry {
  key: string;
  value: unknown;
}

export interface CheckpointDelta {
  id: string;
  baseCheckpointId: string;
  sequence: number;
  additions: DeltaEntry[];
  modifications: DeltaEntry[];
  deletions: string[];
  contextTokensDelta: number;
  toolCallsPrefix: number;
  addedToolCalls: string[];
  decisionsPrefix: number;
  addedDecisions: string[];
  timestamp: string;
}

export interface CheckpointDiffResult {
  fromCheckpointId: string;
  toCheckpointId: string;
  fileChanges: {
    added: string[];
    modified: string[];
    deleted: string[];
  };
  contextDelta: {
    beforeTokens: number;
    afterTokens: number;
    deltaTokens: number;
  };
  toolCallDelta: {
    added: string[];
    removed: string[];
  };
  decisionNotesDelta: {
    added: string[];
  };
}

// ============================================================================
// State Stores
// ============================================================================

type Snapshot = z.infer<typeof CheckpointStateInputSchema>;
type StoredCheckpoint = {
  sessionId: string;
  sequence: number;
  depth: number;
} & (
  | { snapshot: Snapshot }
  | { delta: CheckpointDelta; metadata: Snapshot["metadata"] }
);

const checkpointNamespace = "incremental_checkpoints_v1";
const headNamespace = "incremental_checkpoint_heads_v1";
const required = { required: true };

export class CheckpointIdConflictError extends Error {}

function readStored(id: string): StoredCheckpoint | undefined {
  return kvGet<StoredCheckpoint>(checkpointNamespace, id, required);
}

function commonPrefix(current: string[], previous: string[]): number {
  let length = 0;
  while (
    length < current.length &&
    length < previous.length &&
    current[length] === previous[length]
  )
    length++;
  return length;
}

const MAX_DELTA_CHAIN_LENGTH = 5;

function changedFiles(
  before: Snapshot["files"],
  after: Snapshot["files"],
): CheckpointDiffResult["fileChanges"] {
  const added: string[] = [];
  const modified: string[] = [];
  for (const [path, content] of Object.entries(after)) {
    if (!Object.hasOwn(before, path)) added.push(path);
    else if (before[path] !== content) modified.push(path);
  }
  return {
    added,
    modified,
    deleted: Object.keys(before).filter((path) => !Object.hasOwn(after, path)),
  };
}

function buildDelta(
  previousId: string,
  before: Snapshot,
  after: Snapshot,
  sequence: number,
  timestamp: string,
): CheckpointDelta {
  const changes = changedFiles(before.files, after.files);
  const entry = (key: string): DeltaEntry => ({ key, value: after.files[key] });
  const toolCallsPrefix = commonPrefix(after.toolCalls, before.toolCalls);
  const decisionsPrefix = commonPrefix(after.decisions, before.decisions);
  return {
    id: `chkd_${ulid()}`,
    baseCheckpointId: previousId,
    sequence,
    additions: changes.added.map(entry),
    modifications: changes.modified.map(entry),
    deletions: changes.deleted,
    contextTokensDelta: after.contextTokens - before.contextTokens,
    toolCallsPrefix,
    addedToolCalls: after.toolCalls.slice(toolCallsPrefix),
    decisionsPrefix,
    addedDecisions: after.decisions.slice(decisionsPrefix),
    timestamp,
  };
}

// ============================================================================
// Incremental Checkpoint Streaming (bd-1qxhc)
// ============================================================================

export function createIncrementalCheckpoint(
  input: z.input<typeof CheckpointStateInputSchema>,
  options?: { maxChainLength?: number },
): CheckpointState {
  const parsed = CheckpointStateInputSchema.parse(input);
  const id = parsed.id ?? `chk_${ulid()}`;
  const maxChain = options?.maxChainLength ?? MAX_DELTA_CHAIN_LENGTH;
  if (!Number.isSafeInteger(maxChain) || maxChain < 1)
    throw new RangeError("maxChainLength must be a positive integer");

  // Selecting the parent and publishing the new head are one SQLite write.
  // Independent gateways therefore agree on a single sequence per session.
  return sqlite
    .transaction(() => {
      if (readStored(id))
        throw new CheckpointIdConflictError(`Checkpoint ${id} already exists`);
      const previousId = kvGet<string>(
        headNamespace,
        parsed.sessionId,
        required,
      );
      const previous =
        previousId === undefined ? undefined : readStored(previousId);
      if (
        previousId !== undefined &&
        (!previous || previous.sessionId !== parsed.sessionId)
      )
        throw new Error("Invalid incremental checkpoint head");
      const sequence = (previous?.sequence ?? 0) + 1;
      const fullRow = {
        sessionId: parsed.sessionId,
        sequence,
        depth: 0,
        snapshot: parsed,
      };
      const fullSizeBytes = Buffer.byteLength(JSON.stringify(fullRow));
      let row: StoredCheckpoint = fullRow;
      let delta: CheckpointDelta | undefined;
      const createdAt = new Date().toISOString();

      if (
        previous &&
        previousId !== undefined &&
        previous.depth < maxChain - 1
      ) {
        delta = buildDelta(
          previousId,
          materialize(previousId, previous),
          parsed,
          sequence,
          createdAt,
        );
        row = {
          sessionId: parsed.sessionId,
          sequence,
          depth: previous.depth + 1,
          delta,
          metadata: parsed.metadata,
        };
      }

      const storedSizeBytes = delta
        ? Buffer.byteLength(JSON.stringify(row))
        : fullSizeBytes;
      const compressionRatio = Number(
        (storedSizeBytes / fullSizeBytes).toFixed(4),
      );

      const checkpoint: CheckpointState = {
        ...parsed,
        id,
        sequence,
        isFullSnapshot: !delta,
        baseCheckpointId: previousId ?? null,
        ...(delta !== undefined && { delta }),
        fullSizeBytes,
        storedSizeBytes,
        compressionRatio,
        createdAt,
      };

      kvSet(checkpointNamespace, id, row, required);
      kvSet(headNamespace, parsed.sessionId, id, required);
      return checkpoint;
    })
    .immediate();
}

export function reconstructCheckpointState(
  checkpointId: string,
): z.infer<typeof CheckpointStateInputSchema> | undefined {
  return sqlite.transaction(() => {
    const target = readStored(checkpointId);
    return target && materialize(checkpointId, target);
  })();
}

function materialize(checkpointId: string, target: StoredCheckpoint): Snapshot {
  const chain: CheckpointDelta[] = [];
  let cursor = target;
  while ("delta" in cursor) {
    chain.push(cursor.delta);
    const parent = readStored(cursor.delta.baseCheckpointId);
    if (
      !parent ||
      parent.sessionId !== target.sessionId ||
      parent.sequence !== cursor.sequence - 1 ||
      parent.depth !== cursor.depth - 1 ||
      parent.depth < 0
    )
      throw new Error(
        `Broken incremental checkpoint chain for ${checkpointId}`,
      );
    cursor = parent;
  }

  const base = cursor.snapshot;
  // A null prototype permits every legal filename to be applied as ordinary data.
  const files: Record<string, string> = Object.assign(
    Object.create(null),
    base.files,
  );
  let { contextTokens, toolCalls, decisions } = base;
  for (const delta of chain.reverse()) {
    for (const entry of delta.additions) files[entry.key] = String(entry.value);
    for (const entry of delta.modifications)
      files[entry.key] = String(entry.value);
    for (const path of delta.deletions) delete files[path];
    contextTokens += delta.contextTokensDelta;
    toolCalls = toolCalls
      .slice(0, delta.toolCallsPrefix)
      .concat(delta.addedToolCalls);
    decisions = decisions
      .slice(0, delta.decisionsPrefix)
      .concat(delta.addedDecisions);
  }

  return {
    id: checkpointId,
    sessionId: target.sessionId,
    files: { ...files },
    contextTokens,
    toolCalls,
    decisions,
    metadata: "delta" in target ? target.metadata : base.metadata,
  };
}

// ============================================================================
// Checkpoint Diff Viewer (bd-qby4w)
// ============================================================================

export function computeCheckpointDiff(
  fromId: string,
  toId: string,
): CheckpointDiffResult | undefined {
  const fromState = reconstructCheckpointState(fromId);
  const toState = reconstructCheckpointState(toId);
  if (!fromState || !toState) return undefined;

  const { added, modified, deleted } = changedFiles(
    fromState.files,
    toState.files,
  );

  return {
    fromCheckpointId: fromId,
    toCheckpointId: toId,
    fileChanges: {
      added: added.sort(),
      modified: modified.sort(),
      deleted: deleted.sort(),
    },
    contextDelta: {
      beforeTokens: fromState.contextTokens,
      afterTokens: toState.contextTokens,
      deltaTokens: toState.contextTokens - fromState.contextTokens,
    },
    toolCallDelta: {
      added: addedEntries(fromState.toolCalls, toState.toolCalls),
      removed: addedEntries(toState.toolCalls, fromState.toolCalls),
    },
    decisionNotesDelta: {
      added: addedEntries(fromState.decisions, toState.decisions),
    },
  };
}

/** Preserve duplicate calls and notes, matching each prior occurrence at most once. */
function addedEntries(before: string[], after: string[]): string[] {
  const counts = new Map<string, number>();
  for (const value of before) counts.set(value, (counts.get(value) ?? 0) + 1);
  return after.filter((value) => {
    const remaining = counts.get(value) ?? 0;
    if (remaining === 0) return true;
    counts.set(value, remaining - 1);
    return false;
  });
}

export function clearCheckpointDeltasForTesting(): void {
  kvClearNamespace(checkpointNamespace);
  kvClearNamespace(headNamespace);
}
