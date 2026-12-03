/**
 * Conflict Resolution Service - Core resolution engine for intelligent conflict handling.
 *
 * This service synthesizes data from multiple sources to generate resolution suggestions:
 * - Verified task assignments and priorities in the recorded project
 * - Current reservations (lock duration, scope)
 *
 * Features:
 * - Strategy scoring and selection
 * - Confidence scoring with evidence breakdown
 * - Human-readable rationale generation
 * - Advisory suggestions with explicit unavailable evidence
 * - Durable audit trail for generated suggestions
 */

import { isAbsolute } from "node:path";
import type {
  AutoResolutionCheck,
  AutoResolutionCriteria,
  BvPriorityInfo,
  CassHistoryInfo,
  CheckpointProgressInfo,
  ConflictResolutionRequest,
  CoordinateParams,
  EscalateParams,
  EscalationContext,
  ResolutionAuditRecord,
  ResolutionStrategy,
  ResolutionStrategyType,
  ResolutionSuggestion,
  ResourceIdentifier,
  RiskAssessment,
  SplitParams,
  TransferParams,
  WaitParams,
} from "@flywheel/shared/types";
import { ulid } from "ulid";
import { sqlite } from "../db";
import { getCorrelationId, getLogger } from "../middleware/correlation";
import type { Channel } from "../ws/channels";
import { getHub } from "../ws/hub";
import type { MessageType } from "../ws/messages";
import * as brService from "./br.service";
import {
  type ConfidenceScoringInput,
  calculateConfidence,
} from "./confidence-scorer";
import { type Conflict, getConflict } from "./conflict.service";
import {
  kvClearNamespace,
  kvGet,
  kvGetAll,
  kvSet,
} from "./kv-persistence.service";
import { generateRationale, type RationaleInput } from "./rationale-generator";
import * as reservationService from "./reservation.service";
import { patternsOverlap } from "./reservation-conflicts";

// ============================================================================
// Types
// ============================================================================

/**
 * Result of requesting a resolution.
 */
export interface RequestResolutionResult {
  success: boolean;
  suggestion?: ResolutionSuggestion;
  error?: string;
  errorCode?:
    | "CONFLICT_NOT_FOUND"
    | "CONFLICT_ALREADY_RESOLVED"
    | "CONFLICT_SCOPE_MISMATCH"
    | "CONFLICT_RESOLUTION_UNAVAILABLE";
}

/**
 * Options for resolution request.
 */
export interface ResolutionOptions {
  /** Force recalculation even if cached suggestion exists */
  forceRecalculate?: boolean;
  /** Timeout for data fetching in ms */
  timeoutMs?: number;
}

/**
 * Cached suggestion with expiry.
 */
interface CachedSuggestion {
  suggestion: ResolutionSuggestion;
  fetchedAt: number;
  fingerprint: string;
}

// ============================================================================
// Constants
// ============================================================================

/** Default suggestion TTL in ms */
const SUGGESTION_TTL_MS = 30000; // 30 seconds

/** Default timeout for data fetching */
const DEFAULT_TIMEOUT_MS = 10000;

/** Default auto-resolution criteria */
const DEFAULT_AUTO_RESOLUTION_CRITERIA: AutoResolutionCriteria = {
  minConfidence: 90,
  maxWaitTimeMs: 300000, // 5 minutes
  disabledForCritical: true,
  requireBothAgentsEnabled: true,
  maxPriorFailedAttempts: 2,
};

/** Strategy scoring weights */
const STRATEGY_WEIGHTS = {
  wait: { base: 70, progressBonus: 20, timeBonus: 10 },
  split: { base: 50, compatibilityBonus: 30, complexityPenalty: 20 },
  transfer: { base: 60, priorityBonus: 30, progressPenalty: 10 },
  coordinate: { base: 40, collaborationBonus: 35, complexityPenalty: 25 },
  escalate: { base: 30, uncertaintyBonus: 50, fallbackBonus: 20 },
};

// ============================================================================
// State
// ============================================================================

/** Cached suggestions by conflict ID */
const suggestionCache = new Map<string, CachedSuggestion>();

const AUDIT_NAMESPACE = "coordination_resolution_audit";
const CONFIG_NAMESPACE = "coordination_resolution_config";
const MAX_CACHED_SUGGESTIONS = 500;

/** Auto-resolution criteria (configurable) */
let autoResolutionCriteria = { ...DEFAULT_AUTO_RESOLUTION_CRITERIA };

class ResolutionRequestError extends Error {
  constructor(
    readonly code: NonNullable<RequestResolutionResult["errorCode"]>,
    message: string,
  ) {
    super(message);
    this.name = "ResolutionRequestError";
  }
}

/** Bind every request to the observed conflict before accepting cached advice. */
function validateRequest(request: ConflictResolutionRequest): Conflict {
  const conflict = getConflict(request.conflictId);
  if (!conflict) {
    throw new ResolutionRequestError(
      "CONFLICT_NOT_FOUND",
      "Conflict does not exist",
    );
  }
  if (conflict.resolvedAt) {
    throw new ResolutionRequestError(
      "CONFLICT_ALREADY_RESOLVED",
      "Conflict has already been resolved",
    );
  }
  if (
    conflict.projectId !== request.projectId ||
    !conflict.involvedAgents.includes(request.requestingAgentId) ||
    (request.holdingAgentId !== undefined &&
      (!conflict.involvedAgents.includes(request.holdingAgentId) ||
        request.holdingAgentId === request.requestingAgentId))
  ) {
    throw new ResolutionRequestError(
      "CONFLICT_SCOPE_MISMATCH",
      "Project and participants must match the recorded conflict; conflicts without recorded participants require manual review",
    );
  }
  const requestedPaths = new Set(
    request.contestedResources.map((resource) => resource.path),
  );
  const recordedPaths = new Set(conflict.affectedResources);
  if (
    requestedPaths.size !== request.contestedResources.length ||
    requestedPaths.size !== recordedPaths.size ||
    [...requestedPaths].some((path) => !recordedPaths.has(path))
  ) {
    throw new ResolutionRequestError(
      "CONFLICT_SCOPE_MISMATCH",
      "Contested resources must exactly match the recorded conflict",
    );
  }
  if (conflict.type === "reservation_overlap") {
    const requester =
      conflict.metadata["requesterId"] ?? conflict.involvedAgents[0];
    const holder = conflict.involvedAgents.find(
      (agentId) => agentId !== requester,
    );
    if (
      request.requestingAgentId !== requester ||
      (request.holdingAgentId !== undefined &&
        request.holdingAgentId !== holder)
    ) {
      throw new ResolutionRequestError(
        "CONFLICT_SCOPE_MISMATCH",
        "Requester and holder must match the observed reservation roles",
      );
    }
  }
  return conflict;
}

// ============================================================================
// Main Resolution Function
// ============================================================================

/**
 * Request a resolution suggestion for a conflict.
 */
export async function requestResolution(
  input: ConflictResolutionRequest,
  options: ResolutionOptions = {},
): Promise<RequestResolutionResult> {
  const log = getLogger().child({
    service: "conflict-resolution",
    conflictId: input.conflictId,
    requestingAgentId: input.requestingAgentId,
    correlationId: getCorrelationId(),
  });

  const startTime = performance.now();

  try {
    const conflict = validateRequest(input);
    const holder =
      input.holdingAgentId ??
      (conflict.involvedAgents.length === 2
        ? conflict.involvedAgents.find(
            (agentId) => agentId !== input.requestingAgentId,
          )
        : undefined);
    const request: ConflictResolutionRequest = {
      ...input,
      ...(holder && { holdingAgentId: holder }),
      // Callers may increase caution, but cannot downgrade an observed critical conflict.
      contestedResources: input.contestedResources.map((resource) => ({
        ...resource,
        type:
          conflict.type === "reservation_overlap"
            ? /[*?[\]{}]/.test(resource.path)
              ? ("pattern" as const)
              : ("file" as const)
            : resource.type,
        critical: resource.critical || conflict.severity === "critical",
      })),
    };
    const inputData = await gatherInputData(request, options);
    inputData.conflict = validateRequest(request);
    const fingerprint = JSON.stringify({
      request,
      conflict: inputData.conflict,
      reservation: inputData.reservationInfo,
      requestingPriority: inputData.requestingPriority,
      holdingPriority: inputData.holdingPriority,
    });
    if (!options.forceRecalculate) {
      const cached = getCachedSuggestion(request.conflictId, fingerprint);
      if (cached) {
        log.debug("Returning cached suggestion");
        return { success: true, suggestion: cached };
      }
    }

    // Score and select strategies
    const strategies = await scoreStrategies(request, inputData);

    if (strategies.length === 0) {
      return {
        success: false,
        error: "No viable resolution strategies found",
      };
    }

    // Select best strategy
    const recommendedStrategy = strategies[0]!;
    const alternativeStrategies = strategies.slice(1, 4); // Top 3 alternatives

    // Calculate confidence
    const confidenceInput: ConfidenceScoringInput = {
      strategy: recommendedStrategy.type,
      contestedResources: request.contestedResources,
      hasDeadlinePressure: hasDeadlinePressure(inputData.requestingPriority),
      strategySpecificScore: recommendedStrategy.score,
      ...(inputData.requestingPriority && {
        requestingAgentPriority: inputData.requestingPriority,
      }),
      ...(inputData.holdingPriority && {
        holdingAgentPriority: inputData.holdingPriority,
      }),
      ...(inputData.holdingProgress && {
        holdingAgentProgress: inputData.holdingProgress,
      }),
      ...(inputData.cassHistory && { cassHistory: inputData.cassHistory }),
    };

    const confidenceResult = calculateConfidence(confidenceInput);

    // Assess risks
    const risks = assessRisks(recommendedStrategy, request.contestedResources);

    // Check auto-resolution eligibility
    const autoCheck = checkAutoResolutionEligibility();

    // Generate rationale
    const historicalSuccessRate = getHistoricalSuccessRate(
      recommendedStrategy.type,
      inputData.cassHistory,
    );
    const historicalSampleSize = getHistoricalSampleSize(
      recommendedStrategy.type,
      inputData.cassHistory,
    );
    const rationaleInput: RationaleInput = {
      strategy: recommendedStrategy,
      confidence: confidenceResult.score,
      confidenceBreakdown: confidenceResult.breakdown,
      requestingAgentId: request.requestingAgentId,
      contestedResources: request.contestedResources,
      risks,
      autoResolutionEligible: autoCheck.eligible,
      ...(request.holdingAgentId && { holdingAgentId: request.holdingAgentId }),
      ...(inputData.requestingPriority && {
        requestingPriority: inputData.requestingPriority,
      }),
      ...(inputData.holdingPriority && {
        holdingPriority: inputData.holdingPriority,
      }),
      ...(inputData.holdingProgress && {
        holdingProgress: inputData.holdingProgress,
      }),
      ...(historicalSuccessRate !== undefined && { historicalSuccessRate }),
      ...(historicalSampleSize !== undefined && { historicalSampleSize }),
    };

    const rationale = generateRationale(rationaleInput);

    // Calculate estimated resolution time
    const estimatedResolutionTime = estimateResolutionTime(recommendedStrategy);

    // Build suggestion
    const suggestion: ResolutionSuggestion = {
      suggestionId: `sug_${ulid()}`,
      conflictId: request.conflictId,
      recommendedStrategy,
      alternativeStrategies,
      confidence: confidenceResult.score,
      confidenceBreakdown: confidenceResult.breakdown,
      rationale: `${rationale.fullText}\n\nScores are heuristic suitability estimates. Task completion and historical strategy outcomes are unavailable. Suggestions require operator or agent confirmation; no action has been executed.`,
      autoResolutionEligible: autoCheck.eligible,
      estimatedResolutionTime,
      risks,
      createdAt: new Date(),
      expiresAt: new Date(
        Math.min(
          Date.now() + SUGGESTION_TTL_MS,
          inputData.reservationInfo?.expiresAt.getTime() ??
            Number.POSITIVE_INFINITY,
        ),
      ),
    };

    // Create audit record
    const processingTimeMs = Math.round(performance.now() - startTime);
    sqlite
      .transaction(() => {
        validateRequest(request);
        createAuditRecord(request, suggestion, inputData, processingTimeMs);
      })
      .immediate();
    cacheSuggestion(request.conflictId, suggestion, fingerprint);

    // Publish event
    publishResolutionEvent(request.projectId, "resolution.suggested", {
      conflictId: request.conflictId,
      suggestionId: suggestion.suggestionId,
      strategy: recommendedStrategy.type,
      confidence: confidenceResult.score,
      autoResolutionEligible: autoCheck.eligible,
    });

    log.info(
      {
        suggestionId: suggestion.suggestionId,
        strategy: recommendedStrategy.type,
        confidence: confidenceResult.score,
        autoResolutionEligible: autoCheck.eligible,
        processingTimeMs,
      },
      "Resolution suggestion generated",
    );

    return { success: true, suggestion: structuredClone(suggestion) };
  } catch (error) {
    const processingTimeMs = Math.round(performance.now() - startTime);
    log.error(
      {
        error: error instanceof Error ? error.message : String(error),
        processingTimeMs,
      },
      "Resolution request failed",
    );

    return {
      success: false,
      errorCode:
        error instanceof ResolutionRequestError
          ? error.code
          : "CONFLICT_RESOLUTION_UNAVAILABLE",
      error:
        error instanceof ResolutionRequestError
          ? error.message
          : "Conflict resolution evidence is unavailable; retry after checking the gateway services",
    };
  }
}

// ============================================================================
// Data Gathering
// ============================================================================

/**
 * Input data gathered from various sources.
 */
interface InputData {
  requestingPriority?: BvPriorityInfo;
  holdingPriority?: BvPriorityInfo;
  holdingProgress?: CheckpointProgressInfo;
  cassHistory?: CassHistoryInfo;
  reservationInfo?: {
    id: string;
    expiresAt: Date;
    patterns: string[];
    taskId?: string;
  };
  conflict?: Conflict;
}

/**
 * Gather input data from all sources.
 */
async function gatherInputData(
  request: ConflictResolutionRequest,
  options: ResolutionOptions,
): Promise<InputData> {
  const log = getLogger().child({
    service: "conflict-resolution",
    correlationId: getCorrelationId(),
  });

  const data: InputData = {};

  data.conflict = validateRequest(request);
  const timeoutMs = Number.isFinite(options.timeoutMs)
    ? Math.max(
        100,
        Math.min(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
      )
    : DEFAULT_TIMEOUT_MS;
  const reservation = await fetchReservationInfo(request, data.conflict);
  const results = await Promise.allSettled([
    fetchBvPriority(
      request.projectId,
      request.requestingAgentId,
      request.requestingBvId,
      timeoutMs,
    ),
    fetchBvPriority(
      request.projectId,
      request.holdingAgentId,
      request.holdingBvId ?? reservation?.taskId,
      timeoutMs,
    ),
  ]);

  // Process results
  if (results[0]?.status === "fulfilled" && results[0].value) {
    data.requestingPriority = results[0].value;
  }
  if (results[1]?.status === "fulfilled" && results[1].value) {
    data.holdingPriority = results[1].value;
  }
  // Recheck after potentially slow task reads. A transferred or expired lease
  // cannot reuse a stale suggestion or wait estimate.
  const currentReservation = await fetchReservationInfo(request, data.conflict);
  if (currentReservation) {
    data.reservationInfo = currentReservation;
  }

  log.debug(
    {
      hasRequestingPriority: !!data.requestingPriority,
      hasHoldingPriority: !!data.holdingPriority,
      hasCassHistory: !!data.cassHistory,
      hasReservationInfo: !!data.reservationInfo,
    },
    "Input data gathered",
  );

  return data;
}

/**
 * Read the assigned task in the recorded project, never the gateway's default repository.
 */
async function fetchBvPriority(
  projectId: string,
  agentId: string | undefined,
  bvId: string | undefined,
  timeoutMs: number,
): Promise<BvPriorityInfo | undefined> {
  if (
    !agentId ||
    !bvId ||
    !isAbsolute(projectId) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(bvId)
  ) {
    return undefined;
  }

  try {
    const tasks = await brService.getBrShow(bvId, {
      cwd: projectId,
      timeout: timeoutMs,
      autoImport: false,
      autoFlush: false,
      noDb: true,
    });
    const task = tasks.find(
      (candidate) => candidate.id === bvId && candidate.assignee === agentId,
    );
    if (
      !task ||
      !["open", "in_progress", "blocked"].includes(task.status ?? "") ||
      task.priority === undefined ||
      !Number.isInteger(task.priority) ||
      task.priority < 0 ||
      task.priority > 4
    ) {
      return undefined;
    }
    const deadline = task.due_at ? new Date(task.due_at) : undefined;
    return {
      bvId: task.id,
      priority: `P${task.priority}` as BvPriorityInfo["priority"],
      urgency: null,
      ...(deadline && Number.isFinite(deadline.getTime()) && { deadline }),
    };
  } catch {
    return undefined;
  }
}

/**
 * Fetch reservation information.
 */
async function fetchReservationInfo(
  request: ConflictResolutionRequest,
  conflict: Conflict,
): Promise<InputData["reservationInfo"]> {
  if (conflict.type !== "reservation_overlap") return undefined;
  const id = conflict.metadata["existingReservationId"];
  const reservation =
    typeof id === "string" ? await reservationService.getReservation(id) : null;
  if (
    !reservation ||
    reservation.projectId !== request.projectId ||
    reservation.agentId !== request.holdingAgentId ||
    !request.contestedResources.every((resource) =>
      reservation.patterns.some((pattern) =>
        patternsOverlap(resource.path, pattern),
      ),
    )
  ) {
    throw new ResolutionRequestError(
      "CONFLICT_RESOLUTION_UNAVAILABLE",
      "The recorded reservation is no longer active for this holder and resource set; refresh the conflict before requesting advice",
    );
  }
  return {
    id: reservation.id,
    expiresAt: new Date(reservation.expiresAt),
    patterns: [...reservation.patterns],
    ...(reservation.metadata.taskId && { taskId: reservation.metadata.taskId }),
  };
}

// ============================================================================
// Strategy Scoring
// ============================================================================

/**
 * Score and rank all viable strategies.
 */
async function scoreStrategies(
  request: ConflictResolutionRequest,
  inputData: InputData,
): Promise<ResolutionStrategy[]> {
  const strategies: ResolutionStrategy[] = [];

  // Score each strategy type
  const waitStrategy = scoreWaitStrategy(request, inputData);
  if (waitStrategy) strategies.push(waitStrategy);

  const splitStrategy = scoreSplitStrategy(request, inputData);
  if (splitStrategy) strategies.push(splitStrategy);

  const transferStrategy = scoreTransferStrategy(request, inputData);
  if (transferStrategy) strategies.push(transferStrategy);

  const coordinateStrategy = scoreCoordinateStrategy(request, inputData);
  if (coordinateStrategy) strategies.push(coordinateStrategy);

  const escalateStrategy = scoreEscalateStrategy(request, inputData);
  if (escalateStrategy) strategies.push(escalateStrategy);

  // Apply preference boost if requested
  if (request.preferredStrategies?.length) {
    for (const strategy of strategies) {
      const prefIndex = request.preferredStrategies.indexOf(strategy.type);
      if (prefIndex !== -1) {
        // Boost preferred strategies (10 points for first preference, decreasing)
        strategy.score += Math.max(0, 10 - prefIndex * 3);
      }
    }
  }

  // Sort by score (highest first)
  strategies.sort((a, b) => b.score - a.score);

  return strategies;
}

/**
 * Score the WAIT strategy.
 */
function scoreWaitStrategy(
  request: ConflictResolutionRequest,
  inputData: InputData,
): ResolutionStrategy | null {
  if (!inputData.reservationInfo || !request.holdingAgentId) return null;
  const weights = STRATEGY_WEIGHTS.wait;
  let score = weights.base;

  // Progress bonus - high progress means wait is good
  if (inputData.holdingProgress) {
    const progress = inputData.holdingProgress.progressPercentage;
    if (progress >= 80) {
      score += weights.progressBonus;
    } else if (progress >= 50) {
      score += weights.progressBonus * 0.5;
    }
  }

  // Time bonus - short wait time is good
  const estimatedWaitMs = estimateWaitTime(inputData);
  if (estimatedWaitMs === null || estimatedWaitMs <= 0) return null;
  if (estimatedWaitMs < 300000) {
    // Less than 5 minutes
    score += weights.timeBonus;
  } else if (estimatedWaitMs > 1800000) {
    // More than 30 minutes
    score -= 20;
  }

  // Priority penalty - if requester has much higher priority, don't wait
  const priorityDiff = getPriorityDifference(
    inputData.requestingPriority,
    inputData.holdingPriority,
  );
  if (priorityDiff > 1) {
    score -= 15;
  }

  const params: WaitParams = {
    type: "wait",
    estimatedWaitMs,
    // Minimum 1s polling to prevent tight loops when estimatedWaitMs is small/zero
    pollingIntervalMs: Math.max(1000, Math.min(estimatedWaitMs / 10, 30000)),
    timeoutMs: Math.max(estimatedWaitMs * 2, 600000),
    notifyOnProgress: true,
  };

  return {
    type: "wait",
    score: Math.max(0, Math.min(100, score)),
    params,
    prerequisites: [
      {
        description:
          "The recorded holder still has the overlapping reservation",
        satisfied: true,
      },
    ],
    expectedOutcome: {
      successProbability: null,
      estimatedTimeMs: estimatedWaitMs,
      agentImpact: {
        [request.requestingAgentId]: "moderate",
        [request.holdingAgentId ?? "holder"]: "none",
      },
      sideEffects: ["Requester task delayed"],
    },
  };
}

/**
 * Score the SPLIT strategy.
 */
function scoreSplitStrategy(
  request: ConflictResolutionRequest,
  inputData: InputData,
): ResolutionStrategy | null {
  if (
    !request.holdingAgentId ||
    inputData.conflict?.involvedAgents.length !== 2
  )
    return null;
  const weights = STRATEGY_WEIGHTS.split;
  let score = weights.base;

  // Check if resources can be split
  const canSplit =
    request.contestedResources.length > 1 &&
    request.contestedResources.every((resource, index) =>
      request.contestedResources
        .slice(index + 1)
        .every((other) => !patternsOverlap(resource.path, other.path)),
    );

  if (!canSplit) {
    return null; // Can't split a single file
  }

  score += weights.compatibilityBonus * 0.5;

  // Complexity penalty for many resources
  if (request.contestedResources.length > 5) {
    score -= weights.complexityPenalty;
  }

  // Generate proposed partitions
  const partitions = generatePartitions(
    request.contestedResources,
    request.requestingAgentId,
    request.holdingAgentId ?? "holder",
  );

  const params: SplitParams = {
    type: "split",
    proposedPartitions: partitions,
    mergeStrategy: "review",
  };

  return {
    type: "split",
    score: Math.max(0, Math.min(100, score)),
    params,
    prerequisites: [
      {
        description: "Resources can be logically partitioned",
        satisfied: canSplit,
      },
      {
        description: "Both agents agree to the proposed partition",
        satisfied: false,
        satisfactionHint:
          "Confirm the partition with both agents before changing reservations",
      },
    ],
    expectedOutcome: {
      successProbability: null,
      estimatedTimeMs: null,
      agentImpact: {
        [request.requestingAgentId]: "minimal",
        [request.holdingAgentId ?? "holder"]: "minimal",
      },
      sideEffects: ["Requires merge after completion"],
    },
  };
}

/**
 * Score the TRANSFER strategy.
 */
function scoreTransferStrategy(
  request: ConflictResolutionRequest,
  inputData: InputData,
): ResolutionStrategy | null {
  if (
    !inputData.reservationInfo ||
    !request.holdingAgentId ||
    !inputData.requestingPriority ||
    !inputData.holdingPriority
  )
    return null;
  const weights = STRATEGY_WEIGHTS.transfer;
  let score = weights.base;

  // Priority bonus
  const priorityDiff = getPriorityDifference(
    inputData.requestingPriority,
    inputData.holdingPriority,
  );
  if (priorityDiff <= 0) return null;
  if (priorityDiff > 0) {
    score += weights.priorityBonus * Math.min(1, priorityDiff / 2);
  } else if (priorityDiff < 0) {
    score -= 25; // Don't transfer to lower priority
  }

  // Progress penalty - don't transfer if holder is almost done
  if (inputData.holdingProgress) {
    const progress = inputData.holdingProgress.progressPercentage;
    if (progress >= 80) {
      score -= weights.progressPenalty * 2;
    } else if (progress >= 50) {
      score -= weights.progressPenalty;
    }
  }

  const params: TransferParams = {
    type: "transfer",
    fromAgentId: request.holdingAgentId ?? "holder",
    toAgentId: request.requestingAgentId,
    checkpointRequired: true,
    gracePeriodMs: 30000,
  };

  return {
    type: "transfer",
    score: Math.max(0, Math.min(100, score)),
    params,
    prerequisites: [
      {
        description: "Holder has confirmed a checkpoint before yielding",
        satisfied: false,
        satisfactionHint:
          "Ask the holder to checkpoint and explicitly agree to transfer",
      },
      {
        description: "Priority difference justifies transfer",
        satisfied: priorityDiff > 0,
        ...(priorityDiff <= 0 && {
          satisfactionHint: "Requester priority is not higher than holder",
        }),
      },
    ],
    expectedOutcome: {
      successProbability: null,
      estimatedTimeMs: null,
      agentImpact: {
        [request.requestingAgentId]: "minimal",
        [request.holdingAgentId ?? "holder"]: "significant",
      },
      sideEffects: ["Holder's work interrupted", "Checkpoint created"],
    },
  };
}

/**
 * Score the COORDINATE strategy.
 */
function scoreCoordinateStrategy(
  request: ConflictResolutionRequest,
  inputData: InputData,
): ResolutionStrategy | null {
  const weights = STRATEGY_WEIGHTS.coordinate;
  let score = weights.base;

  // Complexity penalty for coordination overhead
  if (request.contestedResources.length > 3) {
    score -= weights.complexityPenalty;
  }

  const params: CoordinateParams = {
    type: "coordinate",
    coordinationProtocol: "turn-based",
    communicationChannel: `conflict:${request.conflictId}`,
    syncIntervalMs: 60000,
  };

  return {
    type: "coordinate",
    score: Math.max(0, Math.min(100, score)),
    params,
    prerequisites: [
      {
        description:
          "All participants agree to an order for accessing the resource",
        satisfied: false,
        satisfactionHint:
          "Contact the recorded participants and confirm the coordination plan",
      },
      {
        description: "Resource access can proceed under the agreed plan",
        satisfied: false,
        satisfactionHint:
          "Verify exclusive reservations and current edits before proceeding",
      },
    ],
    expectedOutcome: {
      successProbability: null,
      estimatedTimeMs: null,
      agentImpact: Object.fromEntries(
        (inputData.conflict?.involvedAgents ?? []).map((agentId) => [
          agentId,
          "moderate" as const,
        ]),
      ),
      sideEffects: ["Coordination overhead", "Potential merge conflicts"],
    },
  };
}

/**
 * Score the ESCALATE strategy.
 */
function scoreEscalateStrategy(
  request: ConflictResolutionRequest,
  inputData: InputData,
): ResolutionStrategy | null {
  const weights = STRATEGY_WEIGHTS.escalate;
  let score = weights.base;

  // Uncertainty bonus - escalate when other strategies have low confidence
  const hasCriticalResources = request.contestedResources.some(
    (r) => r.critical,
  );
  if (hasCriticalResources) {
    score += weights.uncertaintyBonus * 0.5;
  }

  // Check urgency override
  if (request.urgencyOverride === "critical") {
    score += 15;
  }

  // Fallback bonus - always viable
  score += weights.fallbackBonus;

  const context: EscalationContext = {
    conflictSummary: `Conflict over ${request.contestedResources.length} resource(s)`,
    involvedAgents: (inputData.conflict?.involvedAgents ?? []).map(
      (agentId) => {
        const task =
          agentId === request.requestingAgentId
            ? inputData.requestingPriority
            : agentId === request.holdingAgentId
              ? inputData.holdingPriority
              : undefined;
        return {
          agentId,
          currentTask: task?.bvId ?? "unknown",
          progress: null,
          priority: task?.priority ?? "unknown",
        };
      },
    ),
    attemptedResolutions: [],
    escalationReason: hasCriticalResources
      ? "Critical resources involved"
      : "Unable to determine clear resolution",
    suggestedAction: "Review conflict and assign priority",
  };

  const params: EscalateParams = {
    type: "escalate",
    escalationTarget: "project-lead",
    urgency: request.urgencyOverride ?? "normal",
    contextPackage: context,
  };

  return {
    type: "escalate",
    score: Math.max(0, Math.min(100, score)),
    params,
    prerequisites: [], // Escalation is always possible
    expectedOutcome: {
      successProbability: null,
      estimatedTimeMs: null,
      agentImpact: Object.fromEntries(
        (inputData.conflict?.involvedAgents ?? []).map((agentId) => [
          agentId,
          "moderate" as const,
        ]),
      ),
      sideEffects: ["Requires human intervention", "May delay both agents"],
    },
  };
}

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Estimate wait time based on available data.
 */
function estimateWaitTime(inputData: InputData): number | null {
  const expiresAt = inputData.reservationInfo?.expiresAt;
  return expiresAt ? Math.max(0, expiresAt.getTime() - Date.now()) : null;
}

/**
 * Get priority difference (positive means requester has higher priority).
 */
function getPriorityDifference(
  requesting?: BvPriorityInfo,
  holding?: BvPriorityInfo,
): number {
  const priorityValues: Record<string, number> = {
    P0: 4,
    P1: 3,
    P2: 2,
    P3: 1,
    P4: 0,
  };

  const reqValue = requesting ? (priorityValues[requesting.priority] ?? 2) : 2;
  const holdValue = holding ? (priorityValues[holding.priority] ?? 2) : 2;

  return reqValue - holdValue;
}

/**
 * Generate resource partitions for split strategy.
 */
function generatePartitions(
  resources: ResourceIdentifier[],
  requestingAgentId: string,
  holdingAgentId: string,
): Array<{
  resources: ResourceIdentifier[];
  assignedAgentId: string;
  scope: string;
}> {
  // Simple partition: split by index
  const mid = Math.ceil(resources.length / 2);

  return [
    {
      resources: resources.slice(0, mid),
      assignedAgentId: holdingAgentId,
      scope: "First half of resources",
    },
    {
      resources: resources.slice(mid),
      assignedAgentId: requestingAgentId,
      scope: "Second half of resources",
    },
  ];
}

/**
 * Check if there's deadline pressure.
 */
function hasDeadlinePressure(priority?: BvPriorityInfo): boolean {
  if (!priority) return false;
  if (priority.deadline) {
    // Handle both Date objects and ISO strings from JSON deserialization
    const deadlineTime =
      priority.deadline instanceof Date
        ? priority.deadline.getTime()
        : new Date(priority.deadline).getTime();
    const msUntil = deadlineTime - Date.now();
    return msUntil < 86400000; // Less than 24 hours
  }
  return priority.priority === "P0" || priority.priority === "P1";
}

/**
 * Get historical success rate for a strategy.
 */
function getHistoricalSuccessRate(
  strategy: ResolutionStrategyType,
  history?: CassHistoryInfo,
): number | undefined {
  if (!history) return undefined;

  const outcome = history.strategyOutcomes.find((o) => o.strategy === strategy);
  if (!outcome) return undefined;

  const total = outcome.successCount + outcome.failureCount;
  return total > 0 ? outcome.successCount / total : undefined;
}

/**
 * Get historical sample size for a strategy.
 */
function getHistoricalSampleSize(
  strategy: ResolutionStrategyType,
  history?: CassHistoryInfo,
): number | undefined {
  if (!history) return undefined;

  const outcome = history.strategyOutcomes.find((o) => o.strategy === strategy);
  if (!outcome) return undefined;

  return outcome.successCount + outcome.failureCount;
}

/**
 * Estimate resolution time for a strategy.
 */
function estimateResolutionTime(strategy: ResolutionStrategy): number | null {
  return strategy.expectedOutcome.estimatedTimeMs;
}

// ============================================================================
// Risk Assessment
// ============================================================================

/**
 * Assess risks for a resolution strategy.
 */
function assessRisks(
  strategy: ResolutionStrategy,
  resources: ResourceIdentifier[],
): RiskAssessment[] {
  const risks: RiskAssessment[] = [];

  // Critical resource risk
  if (resources.some((r) => r.critical)) {
    risks.push({
      category: "data_loss",
      severity: "high",
      description: "Critical resources are involved",
      probability: null,
      mitigation: "Create checkpoint before resolution",
    });
  }

  // Strategy-specific risks
  switch (strategy.type) {
    case "wait":
      risks.push({
        category: "performance",
        severity: "low",
        description: "Requester task will be delayed",
        probability: 100,
        mitigation: "Monitor holder progress",
      });
      break;

    case "transfer":
      risks.push({
        category: "user_impact",
        severity: "medium",
        description: "Holder's work will be interrupted",
        probability: null,
        mitigation: "Ensure checkpoint is created",
      });
      break;

    case "split":
      risks.push({
        category: "other",
        severity: "medium",
        description: "Merge conflicts may occur after parallel work",
        probability: null,
        mitigation: "Review changes before merging",
      });
      break;

    case "coordinate":
      risks.push({
        category: "deadlock",
        severity: "medium",
        description: "Coordination may lead to deadlock",
        probability: null,
        mitigation: "Set coordination timeout",
      });
      break;

    case "escalate":
      risks.push({
        category: "performance",
        severity: "medium",
        description: "Both agents may be blocked waiting for human response",
        probability: null,
        mitigation: "Set escalation timeout",
      });
      break;
  }

  return risks;
}

// ============================================================================
// Auto-Resolution
// ============================================================================

/**
 * Check if a conflict qualifies for auto-resolution.
 */
function checkAutoResolutionEligibility(): AutoResolutionCheck {
  return {
    eligible: false,
    reasons: [
      "Suggestions are advisory; no automatic resolution executor is configured",
    ],
    criteria: getAutoResolutionCriteria(),
  };
}

/**
 * Update auto-resolution criteria.
 */
export function updateAutoResolutionCriteria(
  criteria: Partial<AutoResolutionCriteria>,
): AutoResolutionCriteria {
  autoResolutionCriteria = { ...getAutoResolutionCriteria(), ...criteria };
  kvSet(CONFIG_NAMESPACE, "criteria", autoResolutionCriteria, {
    required: true,
  });
  return { ...autoResolutionCriteria };
}

/**
 * Get current auto-resolution criteria.
 */
export function getAutoResolutionCriteria(): AutoResolutionCriteria {
  autoResolutionCriteria = {
    ...DEFAULT_AUTO_RESOLUTION_CRITERIA,
    ...kvGet<AutoResolutionCriteria>(CONFIG_NAMESPACE, "criteria", {
      required: true,
    }),
  };
  return { ...autoResolutionCriteria };
}

// ============================================================================
// Caching
// ============================================================================

/**
 * Get cached suggestion if valid.
 */
function getCachedSuggestion(
  conflictId: string,
  fingerprint: string,
): ResolutionSuggestion | null {
  const cached = suggestionCache.get(conflictId);
  if (!cached) return null;

  const age = Date.now() - cached.fetchedAt;
  if (
    age >= SUGGESTION_TTL_MS ||
    cached.fingerprint !== fingerprint ||
    cached.suggestion.expiresAt.getTime() <= Date.now()
  ) {
    suggestionCache.delete(conflictId);
    return null;
  }

  return structuredClone(cached.suggestion);
}

/**
 * Cache a suggestion.
 */
function cacheSuggestion(
  conflictId: string,
  suggestion: ResolutionSuggestion,
  fingerprint: string,
): void {
  if (
    suggestionCache.size >= MAX_CACHED_SUGGESTIONS &&
    !suggestionCache.has(conflictId)
  ) {
    const oldest = suggestionCache.keys().next().value;
    if (oldest) suggestionCache.delete(oldest);
  }
  suggestionCache.set(conflictId, {
    suggestion: structuredClone(suggestion),
    fetchedAt: Date.now(),
    fingerprint,
  });
}

/**
 * Invalidate cached suggestion.
 */
export function invalidateSuggestion(conflictId: string): void {
  suggestionCache.delete(conflictId);
}

/**
 * Clear all cached suggestions.
 */
export function clearSuggestionCache(): void {
  suggestionCache.clear();
}

// ============================================================================
// Audit Trail
// ============================================================================

/**
 * Create an audit record for a resolution decision.
 */
function createAuditRecord(
  request: ConflictResolutionRequest,
  suggestion: ResolutionSuggestion,
  inputData: InputData,
  processingTimeMs: number,
): void {
  const record: ResolutionAuditRecord = {
    id: `aud_${ulid()}`,
    projectId: request.projectId,
    correlationId: getCorrelationId() ?? "unknown",
    conflictId: request.conflictId,
    suggestionId: suggestion.suggestionId,
    recommendedStrategy: suggestion.recommendedStrategy.type,
    confidence: suggestion.confidence,
    autoResolved: false,
    inputSources: {
      bvPriorityAvailable:
        !!inputData.requestingPriority || !!inputData.holdingPriority,
      checkpointProgressAvailable: !!inputData.holdingProgress,
      cassHistoryRecords: inputData.cassHistory?.similarConflictCount ?? 0,
      activeReservations: inputData.reservationInfo ? 1 : 0,
    },
    processingTimeMs,
    timestamp: new Date(),
  };

  kvSet(AUDIT_NAMESPACE, record.id, record, { required: true });

  const log = getLogger().child({
    service: "conflict-resolution",
    correlationId: getCorrelationId(),
  });

  log.info(
    {
      auditId: record.id,
      conflictId: record.conflictId,
      recommendedStrategy: record.recommendedStrategy,
      confidence: record.confidence,
      autoResolutionEligible: suggestion.autoResolutionEligible,
      inputSources: record.inputSources,
      processingTimeMs: record.processingTimeMs,
    },
    "Resolution suggestion generated",
  );
}

/**
 * Get recent audit records.
 */
export function getAuditRecords(
  limit = 50,
  projectId?: string,
): ResolutionAuditRecord[] {
  type StoredAudit = Omit<ResolutionAuditRecord, "timestamp"> & {
    timestamp: string;
  };
  const records = kvGetAll<StoredAudit>(AUDIT_NAMESPACE, { required: true })
    .filter(({ value }) => !projectId || value.projectId === projectId)
    .map(({ value }) => ({ ...value, timestamp: new Date(value.timestamp) }));
  records.sort(
    (a, b) =>
      b.timestamp.getTime() - a.timestamp.getTime() || b.id.localeCompare(a.id),
  );
  return records.slice(
    0,
    Math.max(
      0,
      Math.min(Number.isFinite(limit) ? Math.floor(limit) : 50, 1000),
    ),
  );
}

// ============================================================================
// Events
// ============================================================================

/**
 * Publish resolution event via WebSocket.
 */
function publishResolutionEvent(
  projectId: string,
  eventType: MessageType,
  payload: Record<string, unknown>,
): void {
  const hub = getHub();
  const channel: Channel = {
    type: "workspace:conflicts",
    workspaceId: projectId,
  };
  hub.publish(channel, eventType, payload, { workspaceId: projectId });
}

// ============================================================================
// Cleanup
// ============================================================================

/**
 * Clear all state (for testing).
 */
export function clearResolutionState(): void {
  kvClearNamespace(AUDIT_NAMESPACE);
  kvClearNamespace(CONFIG_NAMESPACE);
  _evictResolutionCacheForTesting();
}

/** Audit records and configuration survive process loss; advice is recomputed. */
export function _evictResolutionCacheForTesting(): void {
  suggestionCache.clear();
  autoResolutionCriteria = { ...DEFAULT_AUTO_RESOLUTION_CRITERIA };
}
