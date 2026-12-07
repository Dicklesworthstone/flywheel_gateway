/**
 * CAAM Rotation Logic
 *
 * Handles account pool rotation for failover and rate limit recovery.
 */

import { eq } from "drizzle-orm";
import { db } from "../db";
import { accountPools } from "../db/schema";
import { getLogger } from "../middleware/correlation";
import { audit } from "../services/audit";
import {
  type AccountPoolMutation,
  getPool,
  getPoolProfiles,
  getProfile,
  isProfileAvailable,
  withAccountPoolMutation,
} from "./account.service";
import type {
  AccountProfile,
  ProviderId,
  RotationResult,
  RotationStrategy,
} from "./types";
import { RATE_LIMIT_SIGNATURES } from "./types";

// ============================================================================
// Rotation Strategies
// ============================================================================

/**
 * Select next profile using round-robin strategy.
 */
function selectRoundRobin(
  profiles: AccountProfile[],
  currentProfileId?: string,
): AccountProfile | null {
  if (profiles.length === 0) return null;
  // Keep the original pool order even when the current profile is cooling.
  const currentIndex = profiles.findIndex((p) => p.id === currentProfileId);
  for (let offset = 1; offset <= profiles.length; offset++) {
    const profile = profiles[(currentIndex + offset) % profiles.length]!;
    if (profile.id !== currentProfileId && isProfileAvailable(profile)) {
      return profile;
    }
  }
  return null;
}

/**
 * Select next profile using least-recent strategy (oldest lastUsedAt).
 */
function selectLeastRecent(profiles: AccountProfile[]): AccountProfile | null {
  const available = profiles.filter(isProfileAvailable);
  if (available.length === 0) return null;

  return available.sort((a, b) => {
    const aTime = a.lastUsedAt?.getTime() ?? 0;
    const bTime = b.lastUsedAt?.getTime() ?? 0;
    return aTime - bTime;
  })[0]!;
}

/**
 * Select next profile using random strategy.
 */
function selectRandom(profiles: AccountProfile[]): AccountProfile | null {
  const available = profiles.filter(isProfileAvailable);
  if (available.length === 0) return null;

  // Use cryptographically secure random for consistent security practices
  const randomBytes = new Uint8Array(4);
  crypto.getRandomValues(randomBytes);
  const randomValue =
    (randomBytes[0]! << 24) |
    (randomBytes[1]! << 16) |
    (randomBytes[2]! << 8) |
    randomBytes[3]!;
  const index = Math.abs(randomValue) % available.length;
  return available[index]!;
}

/**
 * Select next profile using smart strategy.
 * Considers health score, cooldown status, and recent usage.
 */
function selectSmart(profiles: AccountProfile[]): AccountProfile | null {
  const available = profiles.filter(isProfileAvailable);
  if (available.length === 0) return null;

  // Score each profile
  const scored = available.map((p) => {
    let score = 0;

    // Health score (0-100) contributes up to 40 points
    score += (p.healthScore ?? 50) * 0.4;

    // Recency penalty (prefer less recently used)
    const hoursSinceUse = p.lastUsedAt
      ? (Date.now() - p.lastUsedAt.getTime()) / (1000 * 60 * 60)
      : 24;
    score += Math.min(hoursSinceUse, 24) * 1.25; // Up to 30 points

    // Verification recency (prefer recently verified)
    if (p.lastVerifiedAt) {
      const daysSinceVerified =
        (Date.now() - p.lastVerifiedAt.getTime()) / (1000 * 60 * 60 * 24);
      score += Math.max(0, 30 - daysSinceVerified); // Up to 30 points
    }

    return { profile: p, score };
  });

  // Sort by score descending
  scored.sort((a, b) => b.score - a.score);

  return scored[0]?.profile ?? null;
}

// ============================================================================
// Rotation Operations
// ============================================================================

/**
 * Rotate to the next available profile in a pool.
 */
export function rotate(
  workspaceId: string,
  provider: ProviderId,
  reason?: string,
): Promise<RotationResult> {
  return withAccountPoolMutation(workspaceId, provider, (mutation) =>
    rotatePool(workspaceId, provider, mutation, reason),
  );
}

async function rotatePool(
  workspaceId: string,
  provider: ProviderId,
  mutation: AccountPoolMutation,
  reason?: string,
): Promise<RotationResult> {
  const log = getLogger();

  // Get pool
  const pool = await getPool(workspaceId, provider);
  if (!pool) {
    return {
      success: false,
      newProfileId: "",
      reason: `No pool found for provider ${provider}`,
      retriesRemaining: 0,
    };
  }

  // Get profiles
  const profiles = await getPoolProfiles(pool.id);
  if (profiles.length === 0) {
    return {
      success: false,
      newProfileId: "",
      reason: "No profiles in pool",
      retriesRemaining: 0,
    };
  }

  // Select next profile based on strategy
  const currentProfileId = pool.activeProfileId;
  const nextProfile = selectByStrategy(
    pool.rotationStrategy,
    profiles,
    currentProfileId,
  );

  if (!nextProfile) {
    const failResult: RotationResult = {
      success: false,
      newProfileId: "",
      reason:
        "No available profiles other than the current account (unverified, expired, or in cooldown)",
      retriesRemaining: 0,
    };
    if (currentProfileId) failResult.previousProfileId = currentProfileId;
    return failResult;
  }

  // Activate first. A failed external switch must not publish a new active
  // profile or successful rotation timestamp in Gateway's metadata.
  const activated = await mutation.activateProfile(nextProfile.id);
  if (!activated) {
    return {
      success: false,
      newProfileId: "",
      reason: "Selected profile no longer exists",
      retriesRemaining: 0,
      ...(currentProfileId && { previousProfileId: currentProfileId }),
    };
  }
  const now = new Date();
  await db
    .update(accountPools)
    .set({
      lastRotatedAt: now,
      updatedAt: now,
    })
    .where(eq(accountPools.id, pool.id));

  // Log audit
  audit({
    action: "pool.rotate",
    resourceType: "account_pool",
    resource: pool.id,
    outcome: "success",
    metadata: {
      provider,
      previousProfileId: currentProfileId,
      newProfileId: nextProfile.id,
      reason,
    },
  });

  log.info(
    {
      poolId: pool.id,
      provider,
      previousProfileId: currentProfileId,
      newProfileId: nextProfile.id,
      reason,
    },
    "Rotated to next profile",
  );

  // Calculate retries remaining
  const availableCount = profiles.filter(isProfileAvailable).length;

  const successResult: RotationResult = {
    success: true,
    newProfileId: nextProfile.id,
    reason: reason ?? "Manual rotation",
    retriesRemaining: Math.max(0, availableCount - 1),
  };
  if (currentProfileId) successResult.previousProfileId = currentProfileId;

  return successResult;
}

/**
 * Handle a rate limit by putting current profile in cooldown and rotating.
 */
export function handleRateLimit(
  workspaceId: string,
  provider: ProviderId,
  errorMessage?: string,
): Promise<RotationResult> {
  return withAccountPoolMutation(workspaceId, provider, (mutation) =>
    handleRateLimitPool(workspaceId, provider, mutation, errorMessage),
  );
}

async function handleRateLimitPool(
  workspaceId: string,
  provider: ProviderId,
  mutation: AccountPoolMutation,
  errorMessage?: string,
): Promise<RotationResult> {
  const log = getLogger();

  // Get current pool
  const pool = await getPool(workspaceId, provider);
  if (!pool || !pool.activeProfileId) {
    return {
      success: false,
      newProfileId: "",
      reason: "No active profile to cooldown",
      retriesRemaining: 0,
    };
  }

  const active = await getProfile(pool.activeProfileId);
  if (
    !active ||
    active.credentialSource !== "vault" ||
    active.workspaceId !== workspaceId ||
    active.provider !== provider
  ) {
    return {
      success: false,
      newProfileId: "",
      reason: "The active pool entry is not a vault profile in this workspace",
      retriesRemaining: 0,
    };
  }

  // Put current profile in cooldown
  const cooled = await mutation.setCooldown(
    pool.activeProfileId,
    pool.cooldownMinutesDefault,
    `Rate limit: ${errorMessage ?? "API rate limit exceeded"}`,
  );
  if (!cooled) {
    return {
      success: false,
      newProfileId: "",
      reason: "Active profile no longer exists",
      retriesRemaining: 0,
    };
  }

  log.warn(
    {
      profileId: pool.activeProfileId,
      provider,
      cooldownMinutes: pool.cooldownMinutesDefault,
    },
    "Profile rate limited, rotating",
  );

  // Rotate to next profile
  return rotatePool(workspaceId, provider, mutation, "Rate limit recovery");
}

/**
 * Check if an error message indicates a rate limit.
 */
export function isRateLimitError(
  provider: ProviderId,
  errorMessage: string,
): boolean {
  const signatures = RATE_LIMIT_SIGNATURES[provider];
  const lowerMessage = errorMessage.toLowerCase();
  return signatures.some((sig) => lowerMessage.includes(sig.toLowerCase()));
}

/**
 * Get the next profile that would be selected by rotation.
 * Does not actually rotate - useful for preview.
 */
export async function peekNextProfile(
  workspaceId: string,
  provider: ProviderId,
): Promise<AccountProfile | null> {
  const pool = await getPool(workspaceId, provider);
  if (!pool) return null;

  const profiles = await getPoolProfiles(pool.id);
  if (profiles.length === 0) return null;

  return selectByStrategy(
    pool.rotationStrategy,
    profiles,
    pool.activeProfileId,
  );
}

// ============================================================================
// Helpers
// ============================================================================

function selectByStrategy(
  strategy: RotationStrategy,
  profiles: AccountProfile[],
  currentProfileId?: string,
): AccountProfile | null {
  const alternatives = profiles.filter(
    (profile) => profile.id !== currentProfileId,
  );
  switch (strategy) {
    case "round_robin":
      return selectRoundRobin(profiles, currentProfileId);
    case "least_recent":
      return selectLeastRecent(alternatives);
    case "random":
      return selectRandom(alternatives);
    case "smart":
      return selectSmart(alternatives);
    default:
      // Default to smart strategy for unknown values
      return selectSmart(alternatives);
  }
}
