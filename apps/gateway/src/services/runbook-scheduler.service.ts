import { listAgents } from "./agent";
import { getConfig, type RunbookConfig } from "./config.service";
import { logger } from "./logger";
import {
  getMaintenanceState,
  type MaintenanceMode,
} from "./maintenance.service";
import {
  type AgentRecoveryTelemetry,
  collectAgentRecoveryTelemetry,
  triggerAgentRecovery,
} from "./runbook.service";

interface ManagedAgentPage {
  agents: Array<{ agentId: string; state: string }>;
  pagination: { hasMore: boolean; nextCursor?: string };
}

/** Injectable boundary keeps scheduler tests independent of external agents. */
export interface RunbookSchedulerDependencies {
  getConfig(): RunbookConfig;
  getMaintenanceMode(): MaintenanceMode;
  listAgents(options: {
    limit: number;
    cursor?: string;
  }): Promise<ManagedAgentPage>;
  collectTelemetry(agentId: string): Promise<AgentRecoveryTelemetry>;
  triggerRecovery(
    telemetry: AgentRecoveryTelemetry,
    options: { source: "automatic" },
  ): Promise<unknown>;
  schedule(task: () => Promise<void>, delayMs: number): () => void;
  onError(error: unknown, agentId?: string): void;
}

const DEFAULT_POLL_INTERVAL_MS = 10_000;
const PAGE_SIZE = 100;

const productionDependencies: RunbookSchedulerDependencies = {
  // Older persisted config snapshots may predate runbook settings. They must
  // remain disabled until an operator explicitly opts in.
  getConfig: () =>
    getConfig().runbooks ?? {
      autoRecoveryEnabled: false,
      pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
    },
  getMaintenanceMode: () => getMaintenanceState().mode,
  listAgents: (options) => listAgents({ ...options, runtimeAvailable: true }),
  collectTelemetry: collectAgentRecoveryTelemetry,
  triggerRecovery: triggerAgentRecovery,
  schedule: (task, delayMs) => {
    const timer = setTimeout(() => {
      void task();
    }, delayMs);
    timer.unref();
    return () => clearTimeout(timer);
  },
  onError: (error, agentId) => {
    if (agentId) {
      logger.debug({ error, agentId }, "Automatic runbook evaluation skipped");
    } else {
      logger.warn({ error }, "Automatic runbook evaluation pass failed");
    }
  },
};

/**
 * Opt-in recovery for locally managed agents. The next pass is scheduled only
 * after the current pass settles; admission and approval stay in the service.
 */
export class RunbookScheduler {
  private running = false;
  private generation = 0;
  private cancelScheduled: (() => void) | undefined;
  private inFlight: Promise<void> | undefined;

  constructor(
    private readonly dependencies: RunbookSchedulerDependencies = productionDependencies,
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    const generation = ++this.generation;
    // A stop followed by a start must not overlap an already admitted action.
    if (this.inFlight) {
      void this.inFlight.then(() => this.scheduleNext(generation));
    } else {
      this.scheduleNext(generation);
    }
  }

  /** Stop future effects immediately and let the caller bound the current pass. */
  stop(): Promise<void> {
    this.running = false;
    this.generation++;
    this.cancelScheduled?.();
    this.cancelScheduled = undefined;
    return this.inFlight ?? Promise.resolve();
  }

  private isCurrent(generation: number): boolean {
    return this.running && this.generation === generation;
  }

  private canRecover(generation: number): boolean {
    return (
      this.isCurrent(generation) &&
      this.dependencies.getConfig().autoRecoveryEnabled === true &&
      this.dependencies.getMaintenanceMode() === "running"
    );
  }

  private scheduleNext(generation: number): void {
    if (!this.isCurrent(generation)) return;
    let delayMs = DEFAULT_POLL_INTERVAL_MS;
    try {
      delayMs = this.dependencies.getConfig().pollIntervalMs;
    } catch (error) {
      this.dependencies.onError(error);
    }
    this.cancelScheduled = this.dependencies.schedule(
      () => this.beginPass(generation),
      delayMs,
    );
  }

  private beginPass(generation: number): Promise<void> {
    if (!this.isCurrent(generation) || this.inFlight) return Promise.resolve();
    this.cancelScheduled = undefined;
    const pass = this.evaluatePass(generation)
      .catch((error) => this.dependencies.onError(error))
      .finally(() => {
        if (this.inFlight === pass) this.inFlight = undefined;
        this.scheduleNext(generation);
      });
    this.inFlight = pass;
    return pass;
  }

  private async evaluatePass(generation: number): Promise<void> {
    if (!this.canRecover(generation)) return;
    const candidates = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | undefined;

    // Freeze the entire candidate set before executing anything. A replacement
    // agent created by recovery is evaluated on a later pass with new telemetry.
    while (this.canRecover(generation)) {
      const page = await this.dependencies.listAgents({
        limit: PAGE_SIZE,
        ...(cursor !== undefined && { cursor }),
      });
      if (!this.canRecover(generation)) return;
      for (const agent of page.agents) {
        if (!["paused", "terminating", "terminated"].includes(agent.state)) {
          candidates.add(agent.agentId);
        }
      }
      if (!page.pagination.hasMore) break;
      const nextCursor = page.pagination.nextCursor;
      if (!nextCursor || cursors.has(nextCursor)) {
        throw new Error("Managed agent pagination did not advance");
      }
      cursors.add(nextCursor);
      cursor = nextCursor;
    }

    for (const agentId of candidates) {
      if (!this.canRecover(generation)) return;
      try {
        const telemetry = await this.dependencies.collectTelemetry(agentId);
        // Disabling recovery, entering maintenance, or stopping while telemetry
        // is being collected must prevent a new lifecycle action.
        if (!this.canRecover(generation)) return;
        await this.dependencies.triggerRecovery(telemetry, {
          source: "automatic",
        });
      } catch (error) {
        this.dependencies.onError(error, agentId);
      }
    }
  }
}

let scheduler: RunbookScheduler | undefined;

export function startRunbookScheduler(): void {
  scheduler ??= new RunbookScheduler();
  scheduler.start();
}

export function stopRunbookScheduler(): Promise<void> {
  return scheduler?.stop() ?? Promise.resolve();
}
