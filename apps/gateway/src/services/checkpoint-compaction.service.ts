/**
 * Checkpoint Compaction Service - Delta chain management and cleanup.
 *
 * Features:
 * - Merge old delta chains into single full checkpoints
 * - Delete expired checkpoints based on retention policy
 * - Schedule periodic compaction runs
 * - Report storage metrics
 *
 * Compaction algorithm:
 * 1. Find checkpoints older than compactAfterHours
 * 2. For each delta chain, merge into a single full checkpoint
 * 3. Delete checkpoints older than deleteAfterDays (keeping minimumRetained)
 */

import { desc, eq, sql } from "drizzle-orm";
import { checkpoints as checkpointsTable, db, sqlite } from "../db";
import { getLogger } from "../middleware/correlation";
import type { Channel } from "../ws/channels";
import { getHub } from "../ws/hub";
import { compactCheckpoint } from "./checkpoint";

// ============================================================================
// Types
// ============================================================================

/**
 * Compaction policy configuration.
 */
export interface CompactionPolicy {
  /** Keep last N full checkpoints per agent */
  retainFullCheckpoints: number;
  /** Compact deltas older than this many hours */
  compactAfterHours: number;
  /** Delete checkpoints older than this many days */
  deleteAfterDays: number;
  /** Minimum checkpoints to retain regardless of age */
  minimumRetained: number;
  /** Enable compression when merging delta chains */
  compressOnCompact: boolean;
}

/**
 * Default compaction policy.
 */
export const DEFAULT_COMPACTION_POLICY: CompactionPolicy = {
  retainFullCheckpoints: 5,
  compactAfterHours: 24,
  deleteAfterDays: 30,
  minimumRetained: 3,
  compressOnCompact: true,
};

/**
 * Result of a compaction operation.
 */
export interface CompactionResult {
  agentId: string;
  deleted: number;
  compacted: number;
  freedBytes: number;
  mergedCheckpoints: string[];
  deletedCheckpoints: string[];
  durationMs: number;
}

/**
 * Storage statistics for an agent's checkpoints.
 */
export interface CheckpointStorageStats {
  agentId: string;
  totalCheckpoints: number;
  fullCheckpoints: number;
  deltaCheckpoints: number;
  compressedCheckpoints: number;
  totalSizeEstimate: number;
  oldestCheckpoint: Date | null;
  newestCheckpoint: Date | null;
}

// ============================================================================
// Compaction Service
// ============================================================================

/**
 * Service for managing checkpoint compaction.
 */
export class CheckpointCompactionService {
  private policy: CompactionPolicy;
  private initialTimeout: ReturnType<typeof setTimeout> | null = null;
  private scheduledTimer: ReturnType<typeof setInterval> | null = null;
  private isRunning = false;

  constructor(policy: Partial<CompactionPolicy> = {}) {
    this.policy = { ...DEFAULT_COMPACTION_POLICY, ...policy };
  }

  /**
   * Start scheduled compaction.
   * @param scheduleHour - Hour of day (0-23) to run compaction
   */
  startScheduled(scheduleHour: number): void {
    const log = getLogger();

    // Calculate ms until next scheduled run
    const now = new Date();
    const nextRun = new Date(now);
    nextRun.setHours(scheduleHour, 0, 0, 0);
    if (nextRun <= now) {
      nextRun.setDate(nextRun.getDate() + 1);
    }
    const msUntilNextRun = nextRun.getTime() - now.getTime();

    log.info(
      {
        scheduleHour,
        nextRun: nextRun.toISOString(),
        msUntilNextRun,
      },
      `[COMPACTION] Scheduled compaction for ${scheduleHour}:00 daily`,
    );

    // Set up initial delayed run, then daily interval
    this.initialTimeout = setTimeout(() => {
      this.initialTimeout = null;
      this.runAllAgents();
      // Then run every 24 hours
      this.scheduledTimer = setInterval(
        () => this.runAllAgents(),
        24 * 60 * 60 * 1000,
      );

      // Ensure the interval doesn't prevent process exit
      if (this.scheduledTimer.unref) {
        this.scheduledTimer.unref();
      }
    }, msUntilNextRun);

    // Ensure the timeout doesn't prevent process exit
    if (this.initialTimeout.unref) {
      this.initialTimeout.unref();
    }
  }

  /**
   * Stop scheduled compaction.
   */
  stopScheduled(): void {
    if (this.initialTimeout) {
      clearTimeout(this.initialTimeout);
      this.initialTimeout = null;
    }
    if (this.scheduledTimer) {
      clearInterval(this.scheduledTimer);
      this.scheduledTimer = null;
    }
  }

  /**
   * Run compaction for all agents.
   */
  async runAllAgents(): Promise<CompactionResult[]> {
    const log = getLogger();
    const startTime = Date.now();

    if (this.isRunning) {
      log.warn("[COMPACTION] Compaction already running, skipping");
      return [];
    }

    this.isRunning = true;

    try {
      // Get all unique agent IDs with checkpoints
      const agentIds = await this.getAgentIdsWithCheckpoints();

      log.info(
        { agentCount: agentIds.length },
        "[COMPACTION] Starting compaction for all agents",
      );

      const results: CompactionResult[] = [];

      for (const agentId of agentIds) {
        try {
          const result = await this.compactAgent(agentId);
          results.push(result);
        } catch (error) {
          log.error({ error, agentId }, "[COMPACTION] Failed to compact agent");
        }
      }

      const totalDuration = Date.now() - startTime;
      const totalDeleted = results.reduce((sum, r) => sum + r.deleted, 0);
      const totalCompacted = results.reduce((sum, r) => sum + r.compacted, 0);
      const totalFreed = results.reduce((sum, r) => sum + r.freedBytes, 0);

      log.info(
        {
          agentCount: agentIds.length,
          totalDeleted,
          totalCompacted,
          totalFreedBytes: totalFreed,
          durationMs: totalDuration,
        },
        `[COMPACTION] Completed: ${totalDeleted} deleted, ${totalCompacted} compacted, ${totalFreed} bytes freed`,
      );

      // Publish WebSocket event
      this.publishCompactionEvent({
        agents: agentIds.length,
        totalDeleted,
        totalCompacted,
        totalFreedBytes: totalFreed,
        durationMs: totalDuration,
      });

      return results;
    } finally {
      this.isRunning = false;
    }
  }

  /**
   * Run compaction for a specific agent.
   */
  async compactAgent(agentId: string): Promise<CompactionResult> {
    const log = getLogger();
    const startTime = Date.now();

    const result: CompactionResult = {
      agentId,
      deleted: 0,
      compacted: 0,
      freedBytes: 0,
      mergedCheckpoints: [],
      deletedCheckpoints: [],
      durationMs: 0,
    };

    const deleteBefore = startTime - this.policy.deleteAfterDays * 86_400_000;
    const compactBefore = startTime - this.policy.compactAfterHours * 3_600_000;
    sqlite
      .transaction(() => {
        const rows = db
          .select({
            id: checkpointsTable.id,
            createdAt: checkpointsTable.createdAt,
            bytes: sql<number>`length(cast(${checkpointsTable.state} as blob))`,
            parent: sql<
              string | null
            >`json_extract(${checkpointsTable.state}, '$.parentCheckpointId')`,
            delta: sql<number>`json_extract(${checkpointsTable.state}, '$.isDelta')`,
          })
          .from(checkpointsTable)
          .where(eq(checkpointsTable.agentId, agentId))
          .orderBy(desc(checkpointsTable.createdAt), desc(sql`rowid`))
          .all();

        // Retain the latest checkpoints and an independent set of full recovery points.
        let fullCount = 0;
        const expiring = new Set<string>();
        for (const [index, row] of rows.entries()) {
          const keepFull =
            !row.delta && ++fullCount <= this.policy.retainFullCheckpoints;
          if (
            index >= this.policy.minimumRetained &&
            !keepFull &&
            row.createdAt.getTime() < deleteBefore
          ) {
            expiring.add(row.id);
          }
        }
        const references = new Map<string, number>();
        for (const row of rows) {
          if (row.parent)
            references.set(row.parent, (references.get(row.parent) ?? 0) + 1);
        }
        // Historical transfers could leave a full snapshot labeled as dependent
        // on a different agent. Read external references once per retention pass.
        if (expiring.size) {
          const external = db
            .select({
              parent: sql<string>`json_extract(${checkpointsTable.state}, '$.parentCheckpointId')`,
              count: sql<number>`count(*)`,
            })
            .from(checkpointsTable)
            .where(sql`${checkpointsTable.agentId} <> ${agentId}
          AND json_extract(${checkpointsTable.state}, '$.parentCheckpointId') IN
          (SELECT id FROM checkpoints WHERE agent_id = ${agentId})`)
            .groupBy(
              sql`json_extract(${checkpointsTable.state}, '$.parentCheckpointId')`,
            )
            .all();
          for (const row of external)
            references.set(
              row.parent,
              (references.get(row.parent) ?? 0) + row.count,
            );
        }
        let byteSavings = 0;
        for (const row of rows) {
          if (
            expiring.has(row.id) ||
            !row.parent ||
            row.createdAt.getTime() >= compactBefore
          )
            continue;
          const savings = compactCheckpoint(
            row.id,
            this.policy.compressOnCompact,
            row.bytes,
            expiring.has(row.parent),
          );
          if (savings === undefined) continue;
          result.mergedCheckpoints.push(row.id);
          byteSavings += savings;
          references.set(row.parent, (references.get(row.parent) ?? 1) - 1);
        }

        // Under the same write lock, release each leaf before its parent.
        for (const row of rows) {
          if (!expiring.has(row.id) || references.get(row.id)) continue;
          db.delete(checkpointsTable)
            .where(eq(checkpointsTable.id, row.id))
            .run();
          result.deletedCheckpoints.push(row.id);
          byteSavings += row.bytes;
          if (row.parent)
            references.set(row.parent, (references.get(row.parent) ?? 1) - 1);
        }
        result.freedBytes = Math.max(0, byteSavings);
      })
      .immediate();
    result.compacted = result.mergedCheckpoints.length;
    result.deleted = result.deletedCheckpoints.length;
    result.durationMs = Date.now() - startTime;
    if (result.deleted || result.compacted) {
      log.info(
        {
          agentId,
          compacted: result.compacted,
          deleted: result.deleted,
          freedBytes: result.freedBytes,
        },
        "[COMPACTION] Checkpoint maintenance complete",
      );
    }
    return result;
  }

  /**
   * Get storage statistics for an agent.
   */
  async getStorageStats(agentId: string): Promise<CheckpointStorageStats> {
    const counts = db
      .select({
        total: sql<number>`count(*)`,
        deltas: sql<number>`count(*) filter (where json_extract(${checkpointsTable.state}, '$.isDelta') = 1)`,
        compressed: sql<number>`count(*) filter (where json_extract(${checkpointsTable.state}, '$.compression.enabled') = 1)`,
        bytes: sql<number>`coalesce(sum(length(cast(${checkpointsTable.state} as blob))), 0)`,
        oldest: sql<number | null>`min(${checkpointsTable.createdAt})`,
        newest: sql<number | null>`max(${checkpointsTable.createdAt})`,
      })
      .from(checkpointsTable)
      .where(eq(checkpointsTable.agentId, agentId))
      .get()!;
    return {
      agentId,
      totalCheckpoints: counts.total,
      fullCheckpoints: counts.total - counts.deltas,
      deltaCheckpoints: counts.deltas,
      compressedCheckpoints: counts.compressed,
      totalSizeEstimate: counts.bytes,
      oldestCheckpoint:
        counts.oldest === null ? null : new Date(counts.oldest * 1000),
      newestCheckpoint:
        counts.newest === null ? null : new Date(counts.newest * 1000),
    };
  }

  /**
   * Get current policy.
   */
  getPolicy(): Readonly<CompactionPolicy> {
    return { ...this.policy };
  }

  /**
   * Update policy.
   */
  updatePolicy(updates: Partial<CompactionPolicy>): void {
    this.policy = { ...this.policy, ...updates };
  }

  // ============================================================================
  // Private Methods
  // ============================================================================

  /**
   * Get all agent IDs that have checkpoints.
   */
  private async getAgentIdsWithCheckpoints(): Promise<string[]> {
    const results = await db
      .selectDistinct({ agentId: checkpointsTable.agentId })
      .from(checkpointsTable);

    return results.map((r) => r.agentId);
  }

  /**
   * Publish compaction event to WebSocket.
   */
  private publishCompactionEvent(payload: {
    agents: number;
    totalDeleted: number;
    totalCompacted: number;
    totalFreedBytes: number;
    durationMs: number;
  }): void {
    try {
      const hub = getHub();
      const channel: Channel = { type: "system:health" };
      hub.publish(channel, "checkpoint.compacted", payload, {});
    } catch {
      // Hub may not be initialized in all contexts
    }
  }
}

// ============================================================================
// Singleton Instance
// ============================================================================

let compactionService: CheckpointCompactionService | null = null;

/**
 * Get the global compaction service instance.
 */
export function getCompactionService(): CheckpointCompactionService {
  if (!compactionService) {
    compactionService = new CheckpointCompactionService();
  }
  return compactionService;
}

/**
 * Initialize compaction service with custom policy.
 */
export function initCompactionService(
  policy: Partial<CompactionPolicy> = {},
): CheckpointCompactionService {
  compactionService = new CheckpointCompactionService(policy);
  return compactionService;
}
