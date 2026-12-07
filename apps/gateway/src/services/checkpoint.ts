/**
 * Checkpoint Service - Agent state persistence and recovery.
 *
 * Checkpoints capture agent state for:
 * - Rollback after mistakes
 * - Disaster recovery
 * - Session handoffs
 * - Context window refreshes
 *
 * Features:
 * - Delta-based progressive checkpointing
 * - Optional compression (gzip) for storage efficiency
 * - Auto-checkpointing triggers (interval, message count, token threshold)
 * - Compaction for delta chain management
 */

import type {
  Agent,
  Checkpoint,
  CheckpointMetadata,
  TokenUsage,
} from "@flywheel/agent-drivers";
import { getDriverRegistry } from "@flywheel/agent-drivers";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { registerDrivers } from "../config/drivers";
import { agents, checkpoints as checkpointsTable, db, sqlite } from "../db";
import { getCorrelationId, getLogger } from "../middleware/correlation";
import { incrementCounter, recordHistogram } from "./metrics";

// ============================================================================
// Compression Utilities
// ============================================================================

/**
 * Compression statistics for monitoring.
 */
export interface CompressionStats {
  originalSize: number;
  compressedSize: number;
  ratio: number;
  durationMs: number;
}

/**
 * Compress data using gzip.
 * Returns base64-encoded compressed data for JSON storage compatibility.
 */
export function compressData(data: string): {
  compressed: string;
  stats: CompressionStats;
} {
  const startTime = performance.now();
  const encoder = new TextEncoder();
  const inputBuffer = encoder.encode(data);
  const compressed = Bun.gzipSync(inputBuffer);
  const base64 = Buffer.from(compressed).toString("base64");
  const durationMs = performance.now() - startTime;

  return {
    compressed: base64,
    stats: {
      originalSize: inputBuffer.length,
      compressedSize: compressed.length,
      ratio: inputBuffer.length / compressed.length,
      durationMs,
    },
  };
}

/**
 * Decompress gzip data from base64.
 */
export function decompressData(base64Data: string): string {
  const compressed = Buffer.from(base64Data, "base64");
  const decompressed = Bun.gunzipSync(compressed);
  const decoder = new TextDecoder();
  return decoder.decode(decompressed);
}

// ============================================================================
// Types
// ============================================================================

/**
 * Extended checkpoint with delta and compression support.
 */
export interface DeltaCheckpoint extends Checkpoint {
  /** Parent checkpoint ID for delta chain */
  parentCheckpointId: string | undefined;
  /** Whether this is a full checkpoint or delta */
  isDelta: boolean;
  /** Delta entries since parent (if isDelta) */
  deltaEntries?: Array<{
    type: "message" | "tool_result" | "file_change";
    timestamp: Date;
    content: unknown;
  }>;
  /** Compression metadata */
  compression?: {
    enabled: boolean;
    algorithm: "gzip";
    originalSize: number;
    compressedSize: number;
    ratio: number;
  };
  /** Compressed conversation history (base64 gzip) */
  compressedConversationHistory?: string;
  /** Compressed tool state (base64 gzip) */
  compressedToolState?: string;
}

// Rows without a patch include legacy checkpoints marked as deltas which
// already contain an entire snapshot.
interface StoredCheckpoint extends DeltaCheckpoint {
  patch?: {
    historyPrefix: number;
    removedToolKeys: string[];
    depth: number;
  };
}

const MAX_DELTA_DEPTH = 4;

/**
 * Result of checkpoint verification.
 */
export interface VerifyResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

/**
 * Options for creating a checkpoint.
 */
export interface CreateCheckpointOptions {
  description?: string;
  tags?: string[];
  /** If true, create delta from last checkpoint instead of full */
  delta?: boolean;
  /** Include file snapshots in checkpoint */
  includeFileSnapshots?: boolean;
  /** Enable gzip compression for large checkpoints (recommended for >10KB) */
  compress?: boolean;
}

/**
 * Options for restoring a checkpoint.
 */
export interface RestoreCheckpointOptions {
  /** If true, verify checkpoint before restoring */
  verify?: boolean;
  /** If true, create a new agent instead of restoring to existing */
  createNew?: boolean;
}

/**
 * Export format for checkpoints.
 */
export interface ExportedCheckpoint {
  version: string;
  exportedAt: string;
  checkpoint: Checkpoint;
  /** Original 1.0.0 checksum, retained for readers of the first format. */
  hash: string;
  /** Since 1.1.0, covers the envelope and every portable checkpoint field. */
  archiveHash?: string;
}

export interface CurrentCheckpointArchive extends ExportedCheckpoint {
  version: "1.1.0";
  archiveHash: string;
}

// ============================================================================
// Storage
// ============================================================================

/**
 * Normalize checkpoint data, including decompression if needed.
 */
function normalizeCheckpoint(checkpoint: DeltaCheckpoint): DeltaCheckpoint {
  const createdAt =
    checkpoint.createdAt instanceof Date
      ? checkpoint.createdAt
      : new Date(checkpoint.createdAt);

  const deltaEntries = checkpoint.deltaEntries?.map((entry) => ({
    ...entry,
    timestamp:
      entry.timestamp instanceof Date
        ? entry.timestamp
        : new Date(entry.timestamp),
  }));

  // Handle decompression if checkpoint was compressed
  let conversationHistory = checkpoint.conversationHistory;
  let toolState = checkpoint.toolState;

  if (checkpoint.compression?.enabled) {
    try {
      if (checkpoint.compressedConversationHistory) {
        const decompressed = decompressData(
          checkpoint.compressedConversationHistory,
        );
        conversationHistory = JSON.parse(decompressed);
      }
      if (checkpoint.compressedToolState) {
        const decompressed = decompressData(checkpoint.compressedToolState);
        toolState = JSON.parse(decompressed);
      }
    } catch (error) {
      const log = getLogger();
      log.error(
        { error, checkpointId: checkpoint.id },
        "[CHECKPOINT] Failed to decompress checkpoint data",
      );
      // Re-throw as CheckpointError so callers know data is corrupted
      throw new CheckpointError(
        "DECOMPRESSION_FAILED",
        `Failed to decompress checkpoint ${checkpoint.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return {
    ...checkpoint,
    createdAt,
    conversationHistory,
    toolState,
    ...(deltaEntries ? { deltaEntries } : {}),
  };
}

// ============================================================================
// Checkpoint Creation
// ============================================================================

/**
 * Generate a unique checkpoint ID.
 */
function generateCheckpointId(): string {
  return `chk_${ulid().toLowerCase()}`;
}

/**
 * Create a checkpoint for an agent.
 *
 * @param agentId - The agent to checkpoint
 * @param state - Current agent state snapshot
 * @param options - Checkpoint options
 * @returns The created checkpoint metadata
 */
export async function createCheckpoint(
  agentId: string,
  state: {
    conversationHistory: unknown[];
    toolState: Record<string, unknown>;
    tokenUsage: TokenUsage;
    contextPack?: unknown;
    agentConfig?: Checkpoint["agentConfig"];
  },
  options: CreateCheckpointOptions = {},
): Promise<
  CheckpointMetadata & { isDelta: boolean; compressionStats?: CompressionStats }
> {
  const log = getLogger();
  const correlationId = getCorrelationId();
  const checkpointId = generateCheckpointId();
  const now = new Date();

  const createStartTime = performance.now();
  const { checkpoint, compressionStats: totalCompressionStats } = sqlite
    .transaction(() => {
      const checkpoint: StoredCheckpoint = {
        id: checkpointId,
        agentId,
        createdAt: now,
        tokenUsage: state.tokenUsage,
        description: options.description,
        tags: options.tags,
        conversationHistory: state.conversationHistory,
        toolState: state.toolState,
        isDelta: false,
        parentCheckpointId: undefined,
        ...(state.contextPack !== undefined && {
          contextPack: state.contextPack,
        }),
        ...(state.agentConfig && { agentConfig: state.agentConfig }),
      };

      const parent = options.delta
        ? readLatestStoredCheckpoint(agentId)
        : undefined;
      if (parent && (parent.patch?.depth ?? 0) < MAX_DELTA_DEPTH) {
        const base = materialize(parent);
        let historyPrefix = 0;
        while (
          historyPrefix < base.conversationHistory.length &&
          historyPrefix < state.conversationHistory.length &&
          JSON.stringify(base.conversationHistory[historyPrefix]) ===
            JSON.stringify(state.conversationHistory[historyPrefix])
        ) {
          historyPrefix++;
        }
        // Store the common prefix length so history rewrites and truncations
        // are just as lossless as the usual append-only case.
        checkpoint.conversationHistory =
          state.conversationHistory.slice(historyPrefix);
        checkpoint.toolState = Object.fromEntries(
          Object.entries(state.toolState).filter(
            ([key, value]) =>
              !Object.hasOwn(base.toolState, key) ||
              JSON.stringify(base.toolState[key]) !== JSON.stringify(value),
          ),
        );
        checkpoint.isDelta = true;
        checkpoint.parentCheckpointId = parent.id;
        checkpoint.patch = {
          depth: (parent.patch?.depth ?? 0) + 1,
          historyPrefix,
          removedToolKeys: Object.keys(base.toolState).filter(
            (key) =>
              state.toolState[key] === undefined ||
              !Object.hasOwn(state.toolState, key),
          ),
        };
      }
      const compressionStats = options.compress
        ? compressCheckpoint(checkpoint)
        : undefined;

      persistCheckpoint(checkpoint, now, "capture");
      return { checkpoint, compressionStats };
    })
    .immediate();
  const compressionMeta = checkpoint.compression;

  // Record metrics
  const createDurationMs = performance.now() - createStartTime;
  const checkpointType = checkpoint.isDelta ? "delta" : "full";
  const trigger = options.tags?.includes("error")
    ? "error"
    : options.tags?.includes("auto")
      ? "auto"
      : "manual";

  incrementCounter("flywheel_checkpoints_created_total", 1, {
    type: checkpointType,
    trigger,
    compressed: options.compress ? "true" : "false",
  });

  recordHistogram("flywheel_checkpoint_create_duration_ms", createDurationMs, {
    type: checkpointType,
  });

  if (compressionMeta) {
    recordHistogram(
      "flywheel_checkpoint_size_bytes",
      compressionMeta.compressedSize,
      {
        type: checkpointType,
        compressed: "true",
      },
    );
    recordHistogram(
      "flywheel_checkpoint_compression_ratio",
      compressionMeta.ratio,
      {},
    );
  }

  log.info(
    {
      type: "checkpoint",
      agentId,
      checkpointId,
      isDelta: checkpoint.isDelta,
      compressed: !!options.compress,
      compressionRatio: compressionMeta?.ratio,
      tokenUsage: state.tokenUsage.totalTokens,
      createDurationMs,
      correlationId,
    },
    `[CHECKPOINT] Created checkpoint ${checkpointId} for agent ${agentId}${options.compress ? ` (compressed ${compressionMeta?.ratio.toFixed(2)}x)` : ""}`,
  );

  // Build result (description and tags are required but can be undefined)
  const result: CheckpointMetadata & {
    isDelta: boolean;
    compressionStats?: CompressionStats;
  } = {
    isDelta: checkpoint.isDelta,
    id: checkpointId,
    agentId,
    createdAt: now,
    tokenUsage: state.tokenUsage,
    description: options.description,
    tags: options.tags,
  };
  // Add truly optional properties only if defined
  if (totalCompressionStats) result.compressionStats = totalCompressionStats;
  return result;
}

// ============================================================================
// Error Checkpoints
// ============================================================================

/**
 * Error context captured with an error checkpoint.
 */
export interface ErrorContext {
  errorType: string;
  errorMessage: string;
  errorStack?: string;
  lastCommand?: string;
  lastToolCall?: string;
  correlationId?: string;
}

/**
 * Create an error checkpoint before an error propagates.
 * This captures the agent state at the moment of failure for debugging.
 *
 * Error checkpoints are always compressed and tagged for easy identification.
 * They never fail - if checkpoint creation fails, the error is logged but not thrown.
 *
 * @param agentId - The agent that encountered the error
 * @param state - Current agent state
 * @param errorContext - Information about the error
 * @returns The checkpoint metadata, or undefined if creation failed
 */
export async function createErrorCheckpoint(
  agentId: string,
  state: {
    conversationHistory: unknown[];
    toolState: Record<string, unknown>;
    tokenUsage: TokenUsage;
    contextPack?: unknown;
  },
  errorContext: ErrorContext,
): Promise<CheckpointMetadata | undefined> {
  const log = getLogger();
  const correlationId = getCorrelationId();

  try {
    const description = `Error checkpoint: ${errorContext.errorType} - ${errorContext.errorMessage.slice(0, 100)}`;

    const metadata = await createCheckpoint(
      agentId,
      {
        ...state,
        toolState: {
          ...state.toolState,
          _errorContext: errorContext,
        },
      },
      {
        description,
        tags: ["error", "auto", errorContext.errorType],
        compress: true,
      },
    );

    log.info(
      {
        type: "checkpoint:error",
        agentId,
        checkpointId: metadata.id,
        errorType: errorContext.errorType,
        correlationId,
      },
      `[CHECKPOINT] Created error checkpoint ${metadata.id} for agent ${agentId}`,
    );

    return metadata;
  } catch (error) {
    // Error checkpoints must never fail - log and continue
    log.error(
      {
        type: "checkpoint:error_failed",
        agentId,
        originalError: errorContext,
        checkpointError: error,
        correlationId,
      },
      "[CHECKPOINT] Failed to create error checkpoint - continuing without checkpoint",
    );
    return undefined;
  }
}

/**
 * Wrapper to capture checkpoint on error.
 * Use this to wrap async operations that might fail.
 *
 * @example
 * ```typescript
 * const result = await withErrorCheckpoint(
 *   agentId,
 *   () => getAgentState(agentId),
 *   async () => riskyOperation(),
 * );
 * ```
 */
export async function withErrorCheckpoint<T>(
  agentId: string,
  getState: () => Promise<{
    conversationHistory: unknown[];
    toolState: Record<string, unknown>;
    tokenUsage: TokenUsage;
    contextPack?: unknown;
  }>,
  operation: () => Promise<T>,
  options?: { captureOnSuccess?: boolean },
): Promise<T> {
  try {
    const result = await operation();

    // Optionally capture on success (milestone checkpoint)
    if (options?.captureOnSuccess) {
      const state = await getState();
      await createCheckpoint(agentId, state, {
        description: "Milestone checkpoint after successful operation",
        tags: ["milestone", "auto"],
        compress: true,
      });
    }

    return result;
  } catch (error) {
    // Capture error checkpoint
    try {
      const state = await getState();
      // Build error context conditionally (for exactOptionalPropertyTypes)
      const errorContext: ErrorContext = {
        errorType:
          error instanceof Error ? error.constructor.name : "UnknownError",
        errorMessage: error instanceof Error ? error.message : String(error),
        correlationId: getCorrelationId(),
      };
      if (error instanceof Error && error.stack)
        errorContext.errorStack = error.stack;

      await createErrorCheckpoint(agentId, state, errorContext);
    } catch {
      // Ignore checkpoint errors - the original error is more important
    }

    throw error;
  }
}

// ============================================================================
// Checkpoint Retrieval
// ============================================================================

/**
 * Get a checkpoint by ID.
 */
export async function getCheckpoint(
  checkpointId: string,
): Promise<Checkpoint | undefined> {
  return sqlite.transaction(() => {
    const stored = readStoredCheckpoint(checkpointId);
    return stored && materialize(stored);
  })();
}

/**
 * Get all checkpoints for an agent.
 * Skips checkpoints that fail to normalize (e.g., corrupted compression).
 */
export async function getAgentCheckpoints(
  agentId: string,
): Promise<CheckpointMetadata[]> {
  const log = getLogger();
  const results = await db
    .select()
    .from(checkpointsTable)
    .where(eq(checkpointsTable.agentId, agentId))
    .orderBy(desc(checkpointsTable.id));

  const checkpoints: CheckpointMetadata[] = [];
  for (const row of results) {
    try {
      const chk = normalizeCheckpoint(row.state as DeltaCheckpoint);
      checkpoints.push({
        id: chk.id,
        agentId: chk.agentId,
        createdAt: chk.createdAt,
        tokenUsage: chk.tokenUsage,
        description: chk.description,
        tags: chk.tags,
      });
    } catch (error) {
      // Skip corrupted checkpoints but log for debugging
      log.warn(
        { checkpointId: row.id, agentId, error },
        "[CHECKPOINT] Skipping corrupted checkpoint in listing",
      );
    }
  }
  return checkpoints;
}

/**
 * Get the latest checkpoint for an agent.
 */
export async function getLatestCheckpoint(
  agentId: string,
): Promise<Checkpoint | undefined> {
  return sqlite.transaction(() => {
    const stored = readLatestStoredCheckpoint(agentId);
    return stored && materialize(stored);
  })();
}

/** Both writes run in the caller's transaction. An imported checkpoint can be
 * the first record on a new gateway. Its owner stays offline until explicitly
 * restored. An existing live or historical owner keeps its configuration. */
function persistCheckpoint(
  checkpoint: StoredCheckpoint,
  storedAt: Date,
  source: "capture" | "import",
): void {
  db.insert(agents)
    .values({
      id: checkpoint.agentId,
      repoUrl: checkpoint.agentConfig?.workingDirectory ?? process.cwd(),
      model: checkpoint.agentConfig?.model ?? "claude-sonnet-4-20250514",
      task:
        source === "import"
          ? "Imported session checkpoint"
          : "Auto/session checkpoint",
      status: source === "import" ? "terminated" : "ready",
      createdAt: storedAt,
      updatedAt: storedAt,
    })
    .onConflictDoNothing()
    .run();
  db.insert(checkpointsTable)
    .values({
      id: checkpoint.id,
      agentId: checkpoint.agentId,
      state: checkpoint,
      createdAt: storedAt,
    })
    .run();
}

function readStoredCheckpoint(id: string): StoredCheckpoint | undefined {
  return db
    .select({ state: checkpointsTable.state })
    .from(checkpointsTable)
    .where(eq(checkpointsTable.id, id))
    .get()?.state as StoredCheckpoint | undefined;
}

function readLatestStoredCheckpoint(
  agentId: string,
): StoredCheckpoint | undefined {
  return db
    .select({ state: checkpointsTable.state })
    .from(checkpointsTable)
    .where(eq(checkpointsTable.agentId, agentId))
    .orderBy(desc(checkpointsTable.createdAt), desc(sql`rowid`))
    .limit(1)
    .get()?.state as StoredCheckpoint | undefined;
}

// Call inside a SQLite transaction to read a consistent chain.
function materialize(
  stored: StoredCheckpoint,
  remaining = MAX_DELTA_DEPTH,
): DeltaCheckpoint {
  const { patch, ...row } = stored;
  const normalized = normalizeCheckpoint(row);
  if (!patch) return normalized;
  if (
    !remaining ||
    !row.isDelta ||
    !row.parentCheckpointId ||
    !Number.isInteger(patch.historyPrefix) ||
    patch.historyPrefix < 0 ||
    !Array.isArray(patch.removedToolKeys) ||
    !patch.removedToolKeys.every((key) => typeof key === "string") ||
    !Array.isArray(normalized.conversationHistory) ||
    !normalized.toolState ||
    typeof normalized.toolState !== "object"
  ) {
    throw new CheckpointError(
      "CHECKPOINT_INVALID",
      `Invalid delta in checkpoint ${row.id}`,
    );
  }
  const parent = readStoredCheckpoint(row.parentCheckpointId);
  if (!parent || parent.agentId !== row.agentId) {
    throw new CheckpointError(
      "PARENT_NOT_FOUND",
      `Missing parent for checkpoint ${row.id}`,
    );
  }
  const base = materialize(parent, remaining - 1);
  if (patch.historyPrefix > base.conversationHistory.length) {
    throw new CheckpointError(
      "CHECKPOINT_INVALID",
      `Invalid history prefix in checkpoint ${row.id}`,
    );
  }
  const toolState = { ...base.toolState, ...normalized.toolState };
  for (const key of patch.removedToolKeys) delete toolState[key];
  // The compressed fields describe only the patch, so exposing them with the
  // materialized state would let the next read decompress a partial snapshot.
  delete normalized.compression;
  delete normalized.compressedConversationHistory;
  delete normalized.compressedToolState;
  return {
    ...normalized,
    conversationHistory: base.conversationHistory
      .slice(0, patch.historyPrefix)
      .concat(normalized.conversationHistory),
    toolState,
  };
}

function compressCheckpoint(checkpoint: DeltaCheckpoint): CompressionStats {
  const history = compressData(JSON.stringify(checkpoint.conversationHistory));
  const tools = compressData(JSON.stringify(checkpoint.toolState));
  const originalSize = history.stats.originalSize + tools.stats.originalSize;
  const compressedSize =
    history.stats.compressedSize + tools.stats.compressedSize;
  const ratio = originalSize / compressedSize;
  checkpoint.compression = {
    enabled: true,
    algorithm: "gzip",
    originalSize,
    compressedSize,
    ratio,
  };
  checkpoint.compressedConversationHistory = history.compressed;
  checkpoint.compressedToolState = tools.compressed;
  checkpoint.conversationHistory = [];
  checkpoint.toolState = {};
  return {
    originalSize,
    compressedSize,
    ratio,
    durationMs: history.stats.durationMs + tools.stats.durationMs,
  };
}

/** Make a portable snapshot independent of any parent and storage encoding. */
function standalone(checkpoint: DeltaCheckpoint): DeltaCheckpoint {
  const full = { ...checkpoint, isDelta: false, parentCheckpointId: undefined };
  delete full.compression;
  delete full.compressedConversationHistory;
  delete full.compressedToolState;
  return full;
}

/**
 * Detach a retained delta during compaction. Without expiring parents, only
 * replace it if a standalone snapshot costs no more than the current row.
 * Caller holds the write transaction used for retention decisions.
 */
export function compactCheckpoint(
  id: string,
  compress: boolean,
  storedBytes: number,
  expiresParent: boolean,
): number | undefined {
  const stored = readStoredCheckpoint(id);
  if (!stored?.isDelta) return undefined;
  const full = standalone(materialize(stored));
  if (compress) compressCheckpoint(full);
  const bytes = Buffer.byteLength(JSON.stringify(full));
  if (!expiresParent && bytes > storedBytes) return undefined;
  db.update(checkpointsTable)
    .set({ state: full })
    .where(eq(checkpointsTable.id, id))
    .run();
  return storedBytes - bytes;
}

/**
 * Restore an agent from a checkpoint.
 *
 * @param checkpointId - The checkpoint to restore from
 * @param options - Restore options
 * @returns The full checkpoint state to apply
 */
export async function restoreCheckpoint(
  checkpointId: string,
  options: RestoreCheckpointOptions = {},
): Promise<Checkpoint> {
  const log = getLogger();
  const correlationId = getCorrelationId();
  const restoreStartTime = performance.now();

  const checkpoint = await getCheckpoint(checkpointId);
  if (!checkpoint) {
    incrementCounter("flywheel_checkpoint_restore_errors_total", 1, {
      error: "not_found",
    });
    throw new CheckpointError(
      "CHECKPOINT_NOT_FOUND",
      `Checkpoint ${checkpointId} not found`,
    );
  }

  // Verify if requested
  if (options.verify) {
    const verifyResult = await verifyCheckpoint(checkpointId);
    if (!verifyResult.valid) {
      incrementCounter("flywheel_checkpoint_restore_errors_total", 1, {
        error: "invalid",
      });
      throw new CheckpointError(
        "CHECKPOINT_INVALID",
        `Checkpoint verification failed: ${verifyResult.errors.join(", ")}`,
      );
    }
  }

  // Resolve delta chain if needed
  const deltaCheckpoint = checkpoint as DeltaCheckpoint;

  // Record metrics
  const restoreDurationMs = performance.now() - restoreStartTime;
  const checkpointType = deltaCheckpoint.isDelta ? "delta" : "full";

  incrementCounter("flywheel_checkpoint_restores_total", 1, {
    type: checkpointType,
  });

  recordHistogram(
    "flywheel_checkpoint_restore_duration_ms",
    restoreDurationMs,
    {
      type: checkpointType,
    },
  );

  log.info(
    {
      type: "checkpoint",
      action: "restore",
      checkpointId,
      agentId: checkpoint.agentId,
      restoreDurationMs,
      correlationId,
    },
    `[CHECKPOINT] Restored checkpoint ${checkpointId} for agent ${checkpoint.agentId}`,
  );

  return checkpoint;
}

/** Active restorations serialize competing restore requests for one source. */
const activeRestorations = new Set<string>();

export interface ManagedCheckpointRestoration {
  checkpoint: Checkpoint;
  sourceSessionId: string;
  sessionId: string;
  createdNew: boolean;
  safetyCheckpointId?: string;
}

/**
 * Restore persisted conversation state into an actual managed runtime. Loading
 * a checkpoint alone must never be presented as a successful live restoration.
 * A new copy keeps the source untouched, including when recovering an offline
 * session whose effective configuration was saved with the checkpoint.
 */
export async function restoreManagedCheckpoint(
  sessionId: string,
  checkpointId: string,
  options: RestoreCheckpointOptions = {},
): Promise<ManagedCheckpointRestoration> {
  // Resolve lazily: agent capture also uses this storage module.
  const lifecycle = await import("./agent");
  if (activeRestorations.has(sessionId)) {
    throw new CheckpointError(
      "CHECKPOINT_RESTORE_BUSY",
      "A checkpoint restoration is already in progress for this session",
    );
  }
  activeRestorations.add(sessionId);
  let safetyCheckpointId: string | undefined;
  let newAgentId: string | undefined;
  try {
    const checkpoint = await restoreCheckpoint(checkpointId, {
      verify: options.verify ?? true,
    });
    if (checkpoint.agentId !== sessionId) {
      throw new CheckpointError(
        "CHECKPOINT_NOT_FOUND",
        `Checkpoint ${checkpointId} does not belong to session ${sessionId}`,
      );
    }

    let source: Agent | undefined;
    // Durable configuration is sufficient for a new agent. Recovery must also
    // work when the original process is unreachable and its getState fails.
    if (!options.createNew || !checkpoint.agentConfig) {
      try {
        source = await lifecycle.getManagedAgent(sessionId);
      } catch (error) {
        if (
          !(error instanceof lifecycle.AgentError) ||
          error.code !== "AGENT_NOT_FOUND"
        ) {
          throw error;
        }
        if (!options.createNew) {
          throw new CheckpointError(
            "CHECKPOINT_AGENT_UNAVAILABLE",
            "The source agent is unavailable; use createNew to recover it from this checkpoint",
          );
        }
      }
    }

    if (options.createNew) {
      const config =
        checkpoint.agentConfig ??
        (source
          ? {
              provider: source.config.provider,
              model: source.config.model,
              workingDirectory: source.config.workingDirectory,
              driver: source.driverType,
              ...(source.config.systemPrompt !== undefined && {
                systemPrompt: source.config.systemPrompt,
              }),
              ...(source.config.maxTokens !== undefined && {
                maxTokens: source.config.maxTokens,
              }),
              ...(source.config.workspaceId !== undefined && {
                workspaceId: source.config.workspaceId,
              }),
              ...(source.config.accountId !== undefined && {
                accountId: source.config.accountId,
              }),
            }
          : undefined);
      if (!config) {
        throw new CheckpointError(
          "CHECKPOINT_CONFIG_MISSING",
          "This checkpoint has no saved runtime configuration and its source agent is unavailable",
        );
      }

      registerDrivers();
      const recoveryDriver = await getDriverRegistry().getDriver(config.driver);
      if (!recoveryDriver.applyCheckpoint) {
        throw new CheckpointError(
          "CHECKPOINT_RESTORE_UNSUPPORTED",
          `Driver ${config.driver} does not support importing durable checkpoints`,
        );
      }

      // Do not send a prompt or run restored work until the selected backend
      // has accepted the full snapshot. Driver fallback cannot silently turn a
      // checkpoint import into an empty, unrelated session.
      const created = await lifecycle.spawnAgent({
        ...config,
        initialCheckpoint: checkpoint,
      });
      newAgentId = created.agentId;
      const replacement = await lifecycle.getManagedAgent(newAgentId);
      const driver = lifecycle.getAgentDriver(newAgentId);
      if (
        replacement.driverType !== config.driver ||
        replacement.config.provider !== config.provider ||
        !driver.applyCheckpoint
      ) {
        throw new CheckpointError(
          "CHECKPOINT_RESTORE_UNSUPPORTED",
          `Driver ${replacement.driverType} cannot import this checkpoint`,
        );
      }
      return {
        checkpoint,
        sourceSessionId: sessionId,
        sessionId: newAgentId,
        createdNew: true,
      };
    }

    return await lifecycle.withAgentContextMutation(
      sessionId,
      async (assertCurrent) => {
        // Resolve the live owner again after acquiring the same lease used by
        // compaction and rotation. Snapshot inspection above never authorizes a
        // later mutation of a replacement or concurrently changed session.
        source = await lifecycle.getManagedAgent(sessionId);
        assertCurrent();
        if (!["idle", "waiting_input"].includes(source.activityState)) {
          throw new CheckpointError(
            "CHECKPOINT_AGENT_BUSY",
            "The agent must be idle before restoring in place; createNew leaves current work untouched",
          );
        }
        const driver = lifecycle.getAgentDriver(sessionId);
        if (!driver.applyCheckpoint) {
          throw new CheckpointError(
            "CHECKPOINT_RESTORE_UNSUPPORTED",
            `Driver ${source.driverType} does not support importing durable checkpoints`,
          );
        }
        if (
          (checkpoint.agentConfig &&
            (checkpoint.agentConfig.driver !== source.driverType ||
              checkpoint.agentConfig.provider !== source.config.provider)) ||
          checkpoint.agentConfig?.accountId !== source.config.accountId
        ) {
          throw new CheckpointError(
            "CHECKPOINT_RESTORE_UNSUPPORTED",
            "The checkpoint's driver, provider, or account does not match the live agent",
          );
        }

        const before = await lifecycle.captureAgentCheckpointState(sessionId, {
          requireDriverCheckpoint: true,
        });
        assertCurrent();
        const safety = await createCheckpoint(sessionId, before, {
          description: `Before restoring ${checkpointId}`,
          tags: ["pre_restore", checkpointId],
          compress: true,
        });
        safetyCheckpointId = safety.id;
        await restoreCheckpoint(safety.id, { verify: true });
        assertCurrent();
        await lifecycle.applyVerifiedAgentCheckpoint(sessionId, checkpoint, {
          expectedState: before,
        });
        assertCurrent();
        await lifecycle.getManagedAgent(sessionId);
        return {
          checkpoint,
          sourceSessionId: sessionId,
          sessionId,
          createdNew: false,
          safetyCheckpointId,
        };
      },
    );
  } catch (error) {
    if (newAgentId) {
      try {
        await lifecycle.terminateAgent(newAgentId, false);
        newAgentId = undefined;
      } catch (cleanupError) {
        getLogger().error(
          { cleanupError, newAgentId },
          "Failed to retire unsuccessful checkpoint recovery agent",
        );
      }
    }
    const failure =
      error instanceof CheckpointError
        ? error
        : new CheckpointError(
            "CHECKPOINT_RESTORE_FAILED",
            error instanceof Error ? error.message : String(error),
          );
    failure.details = {
      ...failure.details,
      ...(safetyCheckpointId && { safetyCheckpointId }),
      ...(newAgentId && { newAgentId }),
    };
    throw failure;
  } finally {
    activeRestorations.delete(sessionId);
  }
}

// ============================================================================
// Checkpoint Verification
// ============================================================================

/**
 * Verify checkpoint integrity.
 */
export async function verifyCheckpoint(
  checkpointId: string,
): Promise<VerifyResult> {
  let checkpoint: DeltaCheckpoint | undefined;
  try {
    checkpoint = (await getCheckpoint(checkpointId)) as
      | DeltaCheckpoint
      | undefined;
  } catch (error) {
    // Decompression or other errors mean the checkpoint is corrupted
    return {
      valid: false,
      errors: [
        `Checkpoint ${checkpointId} is corrupted: ${error instanceof Error ? error.message : String(error)}`,
      ],
      warnings: [],
    };
  }

  if (!checkpoint) {
    return {
      valid: false,
      errors: [`Checkpoint ${checkpointId} not found`],
      warnings: [],
    };
  }

  const errors: string[] = [];
  const warnings: string[] = [];

  // Check required fields
  if (!checkpoint.agentId) {
    errors.push("Missing agentId");
  }
  if (!checkpoint.createdAt) {
    errors.push("Missing createdAt");
  }
  if (!Array.isArray(checkpoint.conversationHistory)) {
    errors.push("Missing or invalid conversationHistory");
  }

  // Check delta chain integrity
  if (checkpoint.isDelta && checkpoint.parentCheckpointId) {
    const parent = await getCheckpoint(checkpoint.parentCheckpointId);
    if (!parent) {
      errors.push(
        `Parent checkpoint ${checkpoint.parentCheckpointId} not found`,
      );
    }
  }

  // Check token usage sanity
  if (checkpoint.tokenUsage) {
    const { promptTokens, completionTokens, totalTokens } =
      checkpoint.tokenUsage;
    if (promptTokens + completionTokens !== totalTokens) {
      warnings.push("Token usage sum mismatch");
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}

// ============================================================================
// Checkpoint Export/Import
// ============================================================================

/**
 * Export a checkpoint to a portable format.
 */
export async function exportCheckpoint(
  checkpointId: string,
): Promise<CurrentCheckpointArchive> {
  const checkpoint = await getCheckpoint(checkpointId);
  if (!checkpoint) {
    throw new CheckpointError(
      "CHECKPOINT_NOT_FOUND",
      `Checkpoint ${checkpointId} not found`,
    );
  }

  return createCheckpointArchive(checkpoint);
}

/** Encode an already materialized checkpoint without reopening its delta chain. */
export async function createCheckpointArchive(checkpoint: Checkpoint): Promise<CurrentCheckpointArchive> {
  // The input is already materialized. Export the portable checkpoint type;
  // delta ancestry and compression metadata describe local database rows.
  const portable: Checkpoint = structuredClone({
    id: checkpoint.id,
    agentId: checkpoint.agentId,
    createdAt: checkpoint.createdAt,
    conversationHistory: checkpoint.conversationHistory,
    toolState: checkpoint.toolState,
    tokenUsage: checkpoint.tokenUsage,
    description: checkpoint.description,
    tags: checkpoint.tags,
    ...(checkpoint.contextPack !== undefined && { contextPack: checkpoint.contextPack }),
    ...(checkpoint.agentConfig && { agentConfig: checkpoint.agentConfig }),
  });
  const archive = {
    version: "1.1.0" as const,
    exportedAt: new Date().toISOString(),
    checkpoint: portable,
    hash: await computeCheckpointHash(portable),
  };
  return { ...archive, archiveHash: await stableHash(archive) };
}

/**
 * Import a checkpoint from exported format.
 */
export async function importCheckpoint(
  exported: ExportedCheckpoint,
  targetAgentId?: string,
): Promise<CheckpointMetadata> {
  const log = getLogger();

  // Snapshot before any asynchronous digest. The exact state verified here is
  // the state persisted below, even for in-process callers with mutable data.
  exported = structuredClone(exported);
  const createdAt = new Date(exported.checkpoint.createdAt);
  if (!Number.isFinite(createdAt.getTime())) {
    throw new CheckpointError("CHECKPOINT_INVALID", "Invalid checkpoint creation time");
  }
  exported.checkpoint.createdAt = createdAt;
  const { archiveHash, ...payload } = exported;
  if (exported.version === "1.1.0") {
    if (typeof archiveHash !== "string" || archiveHash !== await stableHash(payload)) {
      throw new CheckpointError("IMPORT_HASH_MISMATCH", "Archive checksum verification failed");
    }
  } else if (exported.version !== "1.0.0" || archiveHash !== undefined) {
    throw new CheckpointError("CHECKPOINT_INVALID", "Unsupported checkpoint archive version or checksum");
  }

  // Verify hash
  const computedHash = await computeCheckpointHash(exported.checkpoint);
  if (computedHash !== exported.hash) {
    throw new CheckpointError(
      "IMPORT_HASH_MISMATCH",
      "Checkpoint hash verification failed",
    );
  }

  // Generate new ID for imported checkpoint
  const newId = generateCheckpointId();
  const agentId = targetAgentId ?? exported.checkpoint.agentId;

  const importedCheckpoint: DeltaCheckpoint = {
    createdAt: exported.checkpoint.createdAt,
    conversationHistory: exported.checkpoint.conversationHistory,
    toolState: exported.checkpoint.toolState,
    tokenUsage: exported.checkpoint.tokenUsage,
    description: exported.checkpoint.description,
    tags: exported.checkpoint.tags,
    ...(exported.checkpoint.contextPack !== undefined && {
      contextPack: exported.checkpoint.contextPack,
    }),
    ...(exported.checkpoint.agentConfig && {
      agentConfig: exported.checkpoint.agentConfig,
    }),
    id: newId,
    agentId,
    isDelta: false,
    parentCheckpointId: undefined,
  };

  sqlite
    .transaction(() => {
      persistCheckpoint(importedCheckpoint, new Date(), "import");
    })
    .immediate();

  log.info(
    {
      type: "checkpoint",
      action: "import",
      originalId: exported.checkpoint.id,
      newId,
      agentId,
    },
    `[CHECKPOINT] Imported checkpoint as ${newId}`,
  );

  return {
    id: newId,
    agentId,
    createdAt: importedCheckpoint.createdAt,
    tokenUsage: importedCheckpoint.tokenUsage,
    description: importedCheckpoint.description,
    tags: importedCheckpoint.tags,
  };
}

// ============================================================================
// Utility Functions
// ============================================================================

/**
 * Compute SHA-256 hash of checkpoint data.
 */
async function computeCheckpointHash(checkpoint: Checkpoint): Promise<string> {
  return stableHash({
    agentId: checkpoint.agentId,
    agentConfig: checkpoint.agentConfig,
    createdAt: checkpoint.createdAt,
    conversationHistory: checkpoint.conversationHistory,
    toolState: checkpoint.toolState,
    tokenUsage: checkpoint.tokenUsage,
  });
}

async function stableHash(value: unknown): Promise<string> {
  // Use a stable stringify function (sort keys)
  const stableStringify = (obj: unknown): string => {
    if (obj instanceof Date) {
      return JSON.stringify(obj.toISOString());
    }
    if (typeof obj !== "object" || obj === null) {
      return JSON.stringify(obj);
    }
    if (Array.isArray(obj)) {
      return `[${obj.map(stableStringify).join(",")}]`;
    }
    const keys = Object.keys(obj as Record<string, unknown>).sort();
    const parts: string[] = [];
    for (const key of keys) {
      const val = (obj as Record<string, unknown>)[key];
      if (val !== undefined) {
        parts.push(`${JSON.stringify(key)}:${stableStringify(val)}`);
      }
    }
    return `{${parts.join(",")}}`;
  };

  const data = stableStringify(value);
  const encoder = new TextEncoder();
  const buffer = encoder.encode(data);
  const hashBuffer = await crypto.subtle.digest("SHA-256", buffer);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Delete a checkpoint.
 */
export async function deleteCheckpoint(checkpointId: string): Promise<void> {
  const log = getLogger();
  const checkpoint = await getCheckpoint(checkpointId);

  if (!checkpoint) {
    return; // Already deleted
  }

  // Check if any other checkpoints depend on this one via delta chain
  sqlite
    .transaction(() => {
      const dependents = db
        .select({ id: checkpointsTable.id })
        .from(checkpointsTable)
        .where(
          sql`json_extract(${checkpointsTable.state}, '$.parentCheckpointId') = ${checkpointId}`,
        )
        .limit(1)
        .all();

      const firstDependent = dependents[0];
      if (firstDependent) {
        throw new CheckpointError(
          "HAS_DEPENDENTS",
          `Cannot delete checkpoint ${checkpointId}: it is referenced as parent by ${firstDependent.id}`,
        );
      }

      // Remove from storage
      db.delete(checkpointsTable)
        .where(eq(checkpointsTable.id, checkpointId))
        .run();
    })
    .immediate();

  incrementCounter("flywheel_checkpoints_deleted_total", 1, {});

  log.info(
    { type: "checkpoint", action: "delete", checkpointId },
    `[CHECKPOINT] Deleted checkpoint ${checkpointId}`,
  );
}

/**
 * Transfer a checkpoint to a new agent.
 */
export async function transferCheckpoint(
  checkpointId: string,
  targetAgentId: string,
  expectedSourceAgentId?: string,
): Promise<void> {
  const log = getLogger();

  sqlite
    .transaction(() => {
      const stored = readStoredCheckpoint(checkpointId);
      if (
        !stored ||
        (expectedSourceAgentId !== undefined &&
          stored.agentId !== expectedSourceAgentId)
      ) {
        throw new CheckpointError(
          "CHECKPOINT_NOT_FOUND",
          `Checkpoint ${checkpointId} not found or its owner changed`,
        );
      }
      if (stored.agentId === targetAgentId) return;
      // Ownership cannot span a chain. Detach immediate children before moving
      // the source so both agents retain independently recoverable snapshots.
      const children = db
        .select({ state: checkpointsTable.state })
        .from(checkpointsTable)
        .where(
          sql`json_extract(${checkpointsTable.state}, '$.parentCheckpointId') = ${checkpointId}`,
        )
        .all();
      for (const child of children) {
        const row = child.state as StoredCheckpoint;
        const full = standalone(materialize(row));
        if (row.compression?.enabled) compressCheckpoint(full);
        db.update(checkpointsTable)
          .set({ state: full })
          .where(eq(checkpointsTable.id, full.id))
          .run();
      }
      const full = standalone(materialize(stored));
      full.agentId = targetAgentId;
      if (stored.compression?.enabled) compressCheckpoint(full);
      db.update(checkpointsTable)
        .set({ agentId: targetAgentId, state: full })
        .where(eq(checkpointsTable.id, checkpointId))
        .run();
    })
    .immediate();

  log.info(
    { type: "checkpoint", action: "transfer", checkpointId, targetAgentId },
    `[CHECKPOINT] Transferred checkpoint ${checkpointId} to agent ${targetAgentId}`,
  );
}

/**
 * Clean up old checkpoints for an agent, keeping only the most recent N.
 * Respects delta chain dependencies - checkpoints that are parents of other
 * checkpoints will not be deleted to avoid corrupting delta chains.
 */
export async function pruneCheckpoints(
  agentId: string,
  keepCount: number,
): Promise<number> {
  const log = getLogger();

  // Get all checkpoints sorted by date (oldest first)
  const allCheckpoints = await db
    .select({ id: checkpointsTable.id })
    .from(checkpointsTable)
    .where(eq(checkpointsTable.agentId, agentId))
    .orderBy(checkpointsTable.createdAt);

  if (allCheckpoints.length <= keepCount) {
    return 0;
  }

  const toDelete = allCheckpoints.slice(0, allCheckpoints.length - keepCount);
  const candidateIds = toDelete.map((r) => r.id);

  if (candidateIds.length === 0) return 0;

  const deleted = await db
    .delete(checkpointsTable)
    .where(
      and(
        eq(checkpointsTable.agentId, agentId),
        inArray(checkpointsTable.id, candidateIds),
        sql`NOT EXISTS (SELECT 1 FROM checkpoints AS child WHERE
      json_extract(child.state, '$.parentCheckpointId') = ${checkpointsTable.id})`,
      ),
    )
    .returning({ id: checkpointsTable.id });
  const safeToDelete = deleted.map((row) => row.id);

  incrementCounter(
    "flywheel_checkpoints_pruned_total",
    safeToDelete.length,
    {},
  );

  const skipped = candidateIds.length - safeToDelete.length;
  log.info(
    {
      type: "checkpoint",
      action: "prune",
      agentId,
      deleted: safeToDelete.length,
      skippedDeltaParents: skipped,
    },
    `[CHECKPOINT] Pruned ${safeToDelete.length} old checkpoints for agent ${agentId}${skipped > 0 ? ` (skipped ${skipped} delta chain parents)` : ""}`,
  );

  return safeToDelete.length;
}

// ============================================================================
// Error Handling
// ============================================================================

/** Custom error class for checkpoint operations. */
export class CheckpointError extends Error {
  details?: Record<string, unknown>;

  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = "CheckpointError";
  }
}
