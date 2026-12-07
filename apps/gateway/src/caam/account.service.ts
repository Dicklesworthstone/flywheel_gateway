/**
 * CAAM Account Service
 *
 * Manages account profiles for BYOA (Bring Your Own Account).
 * Gateway stores only metadata - auth artifacts live in workspace containers.
 */

import { isDeepStrictEqual } from "node:util";
import {
  and,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
  type SQL,
} from "drizzle-orm";
import { db } from "../db";
import {
  accountPoolMembers,
  accountPools,
  accountProfiles,
} from "../db/schema";
import { getLogger } from "../middleware/correlation";
import { audit } from "../services/audit";
import {
  getCaamRunner,
  type ICaamRunner,
  parseIsolatedProfileEnvironment,
} from "./runner";
import type {
  AccountPool,
  AccountProfile,
  ByoaStatus,
  CaamCliProfileValidation,
  CreateProfileOptions,
  HealthStatus,
  IsolatedProfileEnvironment,
  ListProfilesOptions,
  ProfileStatus,
  ProviderId,
  StorageMode,
  UpdateProfileOptions,
} from "./types";
import { DEFAULT_COOLDOWN_MINUTES } from "./types";

export class AccountOperationError extends Error {
  public override name = "AccountOperationError";

  constructor(
    public readonly code:
      | "PROFILE_NOT_READY"
      | "PROFILE_NOT_FOUND"
      | "PROFILE_SOURCE_UNSUPPORTED"
      | "PROFILE_CHANGED"
      | "PROFILE_SCOPE_MISMATCH"
      | "VERIFICATION_FAILED"
      | "ACTIVATION_FAILED"
      | "COOLDOWN_FAILED"
      | "CAAM_UNAVAILABLE"
      | "INVALID_REQUEST",
    message: string,
    public readonly status: 400 | 404 | 409 | 502 | 503,
  ) {
    super(message);
  }
}

export interface AccountPoolMutation {
  activateProfile(profileId: string): Promise<AccountProfile | null>;
  setCooldown(
    profileId: string,
    minutes: number,
    reason?: string,
  ): Promise<AccountProfile | null>;
}

// CAAM switches workspace-local credential files. Keep the external operation
// and its metadata publication ordered across all profiles of that provider.
const poolMutations = new Map<string, Promise<void>>();

export async function withAccountPoolMutation<T>(
  workspaceId: string,
  provider: ProviderId,
  operation: (mutation: AccountPoolMutation) => Promise<T>,
): Promise<T> {
  const key = JSON.stringify([workspaceId, provider]);
  const previous = poolMutations.get(key) ?? Promise.resolve();
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  poolMutations.set(key, pending);
  await previous;
  const scopedProfile = async (profileId: string) => {
    const profile = await getProfile(profileId);
    if (
      profile &&
      (profile.workspaceId !== workspaceId || profile.provider !== provider)
    ) {
      throw new AccountOperationError(
        "PROFILE_SCOPE_MISMATCH",
        "Profile does not belong to this workspace and provider",
        409,
      );
    }
    return profile;
  };
  try {
    return await operation({
      activateProfile: async (profileId) => {
        const profile = await scopedProfile(profileId);
        return profile ? activateProfileUnlocked(profile) : null;
      },
      setCooldown: async (profileId, minutes, reason) => {
        const profile = await scopedProfile(profileId);
        return profile ? setCooldownUnlocked(profile, minutes, reason) : null;
      },
    });
  } finally {
    release();
    if (poolMutations.get(key) === pending) poolMutations.delete(key);
  }
}

async function withProfileMutation<T>(
  profileId: string,
  operation: (profile: AccountProfile) => Promise<T>,
): Promise<T | null> {
  const initial = await getProfile(profileId);
  if (!initial) return null;
  return withAccountPoolMutation(
    initial.workspaceId,
    initial.provider,
    async () => {
      const current = await getProfile(profileId);
      return current ? operation(current) : null;
    },
  );
}

/** Advance time-based metadata without treating an unverified account as ready. */
async function refreshProfileStatuses(scope?: SQL): Promise<void> {
  const now = new Date();
  await db
    .update(accountProfiles)
    .set({ status: "expired", updatedAt: now })
    .where(
      and(
        scope,
        inArray(accountProfiles.status, ["verified", "cooldown"]),
        or(
          lte(accountProfiles.expiresAt, now),
          lte(accountProfiles.tokenExpiresAt, now),
        ),
      ),
    );
  await db
    .update(accountProfiles)
    .set({
      status: "verified",
      cooldownUntil: null,
      statusMessage: null,
      updatedAt: now,
    })
    .where(
      and(
        scope,
        eq(accountProfiles.status, "cooldown"),
        lte(accountProfiles.cooldownUntil, now),
        isNotNull(accountProfiles.lastVerifiedAt),
        eq(accountProfiles.authFilesPresent, true),
        or(
          isNull(accountProfiles.expiresAt),
          gt(accountProfiles.expiresAt, now),
        ),
        or(
          isNull(accountProfiles.tokenExpiresAt),
          gt(accountProfiles.tokenExpiresAt, now),
        ),
      ),
    );
}

export function isProfileAvailable(profile: AccountProfile): boolean {
  const now = Date.now();
  return (
    profile.status === "verified" &&
    profile.artifacts.authFilesPresent &&
    profile.lastVerifiedAt !== undefined &&
    (!profile.cooldownUntil || profile.cooldownUntil.getTime() <= now) &&
    (!profile.expiresAt || profile.expiresAt.getTime() > now) &&
    (!profile.tokenExpiresAt || profile.tokenExpiresAt.getTime() > now)
  );
}

/** Metadata only. The profile name pins the admitted isolated namespace entry. */
export interface IsolatedAccountCandidate {
  accountId: string;
  profileName: string;
  available: boolean;
  unavailableReason?: "cooldown" | "expired" | "unverified";
}

function isValidCandidateId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 500 &&
    value === value.trim()
  );
}

function assertIsolatedCandidateScope(
  workspaceId: string,
  provider: ProviderId,
): void {
  if (
    typeof workspaceId !== "string" ||
    workspaceId.trim().length === 0 ||
    provider !== "claude"
  ) {
    throw new AccountOperationError(
      "INVALID_REQUEST",
      "Account fallback requires a workspace and the Claude provider",
      400,
    );
  }
  if (!getCaamRunner().isLocalWorkspace?.(workspaceId)) {
    throw new AccountOperationError(
      "PROFILE_SCOPE_MISMATCH",
      "Host-native agents can only use the configured local CAAM workspace",
      409,
    );
  }
}

/** A single read snapshot prevents mixed identities across concurrent edits.
 * Do not read credentials or mutate vault pools while considering candidates. */
function readIsolatedAccountCandidates(
  accountIds: readonly string[],
  workspaceId: string,
  provider: ProviderId,
): IsolatedAccountCandidate[] {
  return db.transaction((tx) => {
    const rows = tx
      .select()
      .from(accountProfiles)
      .where(inArray(accountProfiles.id, [...accountIds]))
      .all();
    const byId = new Map(rows.map((row) => [row.id, rowToProfile(row)]));
    const names = new Set<string>();
    const profiles = accountIds.map((accountId) => {
      const profile = byId.get(accountId);
      if (!profile) {
        throw new AccountOperationError(
          "PROFILE_NOT_FOUND",
          "A configured account profile no longer exists",
          404,
        );
      }
      if (
        profile.workspaceId !== workspaceId ||
        profile.provider !== provider
      ) {
        throw new AccountOperationError(
          "PROFILE_SCOPE_MISMATCH",
          "Every account must belong to the configured workspace and provider",
          409,
        );
      }
      if (profile.credentialSource !== "isolated") {
        throw new AccountOperationError(
          "PROFILE_SOURCE_UNSUPPORTED",
          "Account fallback requires isolated profiles, not vault snapshots",
          409,
        );
      }
      if (names.has(profile.name)) {
        throw new AccountOperationError(
          "INVALID_REQUEST",
          "Account fallback cannot repeat the same isolated CAAM profile name",
          400,
        );
      }
      names.add(profile.name);
      return profile;
    });

    // Validate the whole list before considering readiness. An unavailable
    // primary must not hide a missing or out-of-scope fallback account.
    const now = Date.now();
    return profiles.map((profile): IsolatedAccountCandidate => {
      const identity = { accountId: profile.id, profileName: profile.name };
      // Match the ordinary profile read's elapsed-cooldown behavior without
      // writing metadata during policy enumeration.
      const effectiveProfile =
        profile.status === "cooldown" &&
        profile.cooldownUntil &&
        profile.cooldownUntil.getTime() <= now
          ? { ...profile, status: "verified" as const }
          : profile;
      if (
        profile.lastVerifiedAt &&
        Number.isFinite(profile.lastVerifiedAt.getTime()) &&
        isProfileAvailable(effectiveProfile)
      ) {
        return { ...identity, available: true };
      }
      const expired =
        profile.status === "expired" ||
        (profile.expiresAt && !(profile.expiresAt.getTime() > now)) ||
        (profile.tokenExpiresAt && !(profile.tokenExpiresAt.getTime() > now));
      const cooling =
        (profile.status === "cooldown" && !profile.cooldownUntil) ||
        (profile.cooldownUntil && !(profile.cooldownUntil.getTime() <= now));
      return {
        ...identity,
        available: false,
        unavailableReason: expired
          ? "expired"
          : cooling
            ? "cooldown"
            : "unverified",
      };
    });
  });
}

/** Validate the explicit primary plus one to five ordered fallback accounts.
 * Availability is only admission metadata; each spawned session still verifies
 * its selected credential through the private isolated environment resolver. */
export async function resolveIsolatedAccountCandidates(
  accountIds: readonly string[],
  workspaceId: string,
  provider: ProviderId,
): Promise<IsolatedAccountCandidate[]> {
  if (
    !Array.isArray(accountIds) ||
    accountIds.length < 2 ||
    accountIds.length > 6 ||
    ![...accountIds].every(isValidCandidateId) ||
    new Set(accountIds).size !== accountIds.length
  ) {
    throw new AccountOperationError(
      "INVALID_REQUEST",
      "Account fallback requires two to six distinct, nonempty profile IDs",
      400,
    );
  }
  const ids = [...accountIds];
  assertIsolatedCandidateScope(workspaceId, provider);
  return withAccountPoolMutation(workspaceId, provider, async () =>
    readIsolatedAccountCandidates(ids, workspaceId, provider),
  );
}

/** Recheck a policy's admitted identity before and after spawning, before send.
 * A rename is a policy error even if the replacement has been verified. */
export async function revalidateIsolatedAccountCandidate(
  candidate: IsolatedAccountCandidate,
  workspaceId: string,
  provider: ProviderId,
): Promise<IsolatedAccountCandidate> {
  if (
    !candidate ||
    !isValidCandidateId(candidate.accountId) ||
    typeof candidate.profileName !== "string" ||
    candidate.profileName.length === 0
  ) {
    throw new AccountOperationError(
      "INVALID_REQUEST",
      "A saved isolated account identity is required for revalidation",
      400,
    );
  }
  const { accountId, profileName } = candidate;
  assertIsolatedCandidateScope(workspaceId, provider);
  return withAccountPoolMutation(workspaceId, provider, async () => {
    const current = readIsolatedAccountCandidates(
      [accountId],
      workspaceId,
      provider,
    )[0];
    if (!current || current.profileName !== profileName) {
      throw new AccountOperationError(
        "PROFILE_CHANGED",
        "The configured isolated account identity changed before dispatch",
        409,
      );
    }
    return current;
  });
}

// ============================================================================
// ID Generation
// ============================================================================

function generateId(prefix: string): string {
  // Use crypto.randomUUID for standard, collision-resistant IDs
  // Remove dashes to keep it compact and URL-safe
  const uuid = crypto.randomUUID().replace(/-/g, "");
  return `${prefix}_${uuid}`;
}

// ============================================================================
// Profile Management
// ============================================================================

/**
 * List account profiles with optional filters.
 */
export async function listProfiles(options: ListProfilesOptions = {}): Promise<{
  profiles: AccountProfile[];
  pagination: { total: number; hasMore: boolean; cursor?: string };
}> {
  const log = getLogger();
  const limit = options.limit ?? 50;

  const conditions = [];
  if (options.workspaceId) {
    conditions.push(eq(accountProfiles.workspaceId, options.workspaceId));
  }
  if (options.provider) {
    conditions.push(eq(accountProfiles.provider, options.provider));
  }
  if (options.credentialSource) {
    conditions.push(
      eq(accountProfiles.credentialSource, options.credentialSource),
    );
  }
  await refreshProfileStatuses(and(...conditions));
  if (options.status && options.status.length > 0) {
    conditions.push(inArray(accountProfiles.status, options.status));
  }

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  const rows = await db
    .select()
    .from(accountProfiles)
    .where(whereClause)
    .orderBy(desc(accountProfiles.createdAt))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const profiles = rows.slice(0, limit).map(rowToProfile);

  log.debug({ count: profiles.length, hasMore }, "Listed account profiles");

  // Build pagination object conditionally (for exactOptionalPropertyTypes)
  const pagination: { total: number; hasMore: boolean; cursor?: string } = {
    total: profiles.length,
    hasMore,
  };
  if (hasMore && profiles.length > 0) {
    const lastProfile = profiles.at(-1);
    if (lastProfile) {
      pagination.cursor = lastProfile.id;
    }
  }

  return { profiles, pagination };
}

/**
 * Get a profile by ID.
 */
export async function getProfile(
  profileId: string,
): Promise<AccountProfile | null> {
  await refreshProfileStatuses(eq(accountProfiles.id, profileId));
  const rows = await db
    .select()
    .from(accountProfiles)
    .where(eq(accountProfiles.id, profileId))
    .limit(1);

  return rows[0] ? rowToProfile(rows[0]) : null;
}

/**
 * Create a new profile.
 */
export function createProfile(
  options: CreateProfileOptions,
): Promise<AccountProfile> {
  return withAccountPoolMutation(options.workspaceId, options.provider, () =>
    createProfileUnlocked(options),
  );
}

async function createProfileUnlocked(
  options: CreateProfileOptions,
): Promise<AccountProfile> {
  const log = getLogger();
  const now = new Date();
  const id = generateId("prof");

  if (
    options.credentialSource !== undefined &&
    options.credentialSource !== "vault" &&
    options.credentialSource !== "isolated"
  ) {
    throw new AccountOperationError(
      "INVALID_REQUEST",
      "Invalid credential source",
      400,
    );
  }
  if (
    options.credentialSource === "isolated" &&
    (!/^[a-zA-Z0-9_.@+][a-zA-Z0-9_.@+-]{0,99}$/.test(options.name) ||
      options.name === "." ||
      options.name === "..")
  ) {
    throw new AccountOperationError(
      "INVALID_REQUEST",
      "Use the exact registered isolated CAAM profile name",
      400,
    );
  }

  const insertRow = {
    id,
    workspaceId: options.workspaceId,
    provider: options.provider,
    name: options.name,
    authMode: options.authMode,
    credentialSource: options.credentialSource ?? "vault",
    status: "unlinked" as const,
    authFilesPresent: false,
    labels: options.labels ?? null,
    createdAt: now,
    updatedAt: now,
  };

  await db.insert(accountProfiles).values(insertRow);

  // Vault pool rotation mutates the live login. Isolated identities are selected
  // per process and must never be considered by that switching mechanism.
  if (insertRow.credentialSource === "vault") {
    const pool = await ensurePool(options.workspaceId, options.provider);
    await addProfileToPool(pool.id, id, 0);
  }

  // Log audit event
  audit({
    action: "profile.create",
    resourceType: "account_profile",
    resource: id,
    outcome: "success",
    metadata: { provider: options.provider, workspaceId: options.workspaceId },
  });

  log.info(
    { profileId: id, provider: options.provider },
    "Created account profile",
  );

  // Fetch the complete profile from database to ensure all fields
  const created = await getProfile(id);
  if (!created) {
    throw new Error(`Failed to create profile: ${id}`);
  }
  return created;
}

/**
 * Update a profile.
 */
export function updateProfile(
  profileId: string,
  options: UpdateProfileOptions,
): Promise<AccountProfile | null> {
  return withProfileMutation(profileId, (profile) =>
    updateProfileUnlocked(profile, options),
  );
}

async function updateProfileUnlocked(
  profile: AccountProfile,
  options: UpdateProfileOptions,
): Promise<AccountProfile | null> {
  const log = getLogger();
  const now = new Date();
  const profileId = profile.id;

  if (
    profile.credentialSource === "isolated" &&
    options.name !== undefined &&
    (!/^[a-zA-Z0-9_.@+][a-zA-Z0-9_.@+-]{0,99}$/.test(options.name) ||
      options.name === "." ||
      options.name === "..")
  ) {
    throw new AccountOperationError(
      "INVALID_REQUEST",
      "Use the exact registered isolated CAAM profile name",
      400,
    );
  }

  const updateData: Record<string, unknown> = { updatedAt: now };

  if (options.name !== undefined) updateData["name"] = options.name;
  if (options.status !== undefined) updateData["status"] = options.status;
  if (options.statusMessage !== undefined)
    updateData["statusMessage"] = options.statusMessage;
  if (options.healthScore !== undefined)
    updateData["healthScore"] = options.healthScore;
  if (options.labels !== undefined) updateData["labels"] = options.labels;
  if (options.cooldownUntil !== undefined)
    updateData["cooldownUntil"] = options.cooldownUntil;

  // The name identifies an entry in the selected CAAM namespace. Editing it
  // does not rename that entry or transfer its credential verification.
  const changedIdentity =
    options.name !== undefined && options.name !== profile.name;
  if (changedIdentity) {
    Object.assign(updateData, {
      status: "unlinked",
      statusMessage: null,
      lastVerifiedAt: null,
      authFilesPresent: false,
      authFileHash: null,
      healthScore: null,
      cooldownUntil: null,
      expiresAt: null,
      tokenExpiresAt: null,
    });
  }

  db.transaction((tx) => {
    tx.update(accountProfiles)
      .set(updateData)
      .where(eq(accountProfiles.id, profileId))
      .run();
    if (changedIdentity) {
      tx.update(accountPools)
        .set({ activeProfileId: null, updatedAt: now })
        .where(eq(accountPools.activeProfileId, profileId))
        .run();
    }
  });

  const updated = await getProfile(profileId);

  if (updated) {
    audit({
      action: "profile.update",
      resourceType: "account_profile",
      resource: profileId,
      outcome: "success",
      metadata: { changes: Object.keys(options) },
    });

    log.info(
      { profileId, changes: Object.keys(options) },
      "Updated account profile",
    );
  }

  return updated;
}

/** Record a trusted runtime rejection without switching credentials or replaying
 * work. Stale events cannot make an unverified or repointed profile usable. */
export function recordIsolatedProfileRateLimit(
  profileId: string,
  workspaceId: string,
  provider: ProviderId,
  retryAt?: Date,
  expectedProfileName?: string,
): Promise<AccountProfile | null> {
  return withProfileMutation(profileId, async () => {
    // Re-read and extend the deadline atomically: another Gateway process may
    // have renamed the profile or applied a longer cooldown while we waited.
    const updated = db.transaction(
      (tx) => {
        const profile = tx
          .select()
          .from(accountProfiles)
          .where(eq(accountProfiles.id, profileId))
          .get();
        const now = new Date();
        const nowMs = now.getTime();
        if (
          !profile ||
          profile.workspaceId !== workspaceId ||
          profile.provider !== provider ||
          profile.credentialSource !== "isolated" ||
          (expectedProfileName !== undefined &&
            profile.name !== expectedProfileName) ||
          (profile.status !== "verified" && profile.status !== "cooldown") ||
          !profile.authFilesPresent ||
          !profile.lastVerifiedAt ||
          !Number.isFinite(profile.lastVerifiedAt.getTime()) ||
          (profile.expiresAt && !(profile.expiresAt.getTime() > nowMs)) ||
          (profile.tokenExpiresAt &&
            !(profile.tokenExpiresAt.getTime() > nowMs))
        ) {
          return null;
        }

        const retryMs = retryAt instanceof Date ? retryAt.getTime() : NaN;
        const deadlineMs =
          Number.isFinite(retryMs) &&
          retryMs > nowMs &&
          retryMs <= nowMs + 31 * 24 * 60 * 60 * 1000
            ? retryMs
            : nowMs + 15 * 60 * 1000;
        const cooldownUntil = new Date(
          Math.max(deadlineMs, profile.cooldownUntil?.getTime() || 0),
        );
        const saved = tx
          .update(accountProfiles)
          .set({
            status: "cooldown",
            statusMessage:
              "Provider reported a rate limit for this isolated account",
            cooldownUntil,
            updatedAt: now,
          })
          .where(eq(accountProfiles.id, profileId))
          .returning()
          .get();
        return saved ? rowToProfile(saved) : null;
      },
      { behavior: "immediate" },
    );

    if (updated) {
      audit({
        action: "profile.cooldown",
        resourceType: "account_profile",
        resource: profileId,
        outcome: "success",
        metadata: {
          workspaceId,
          provider,
          credentialSource: "isolated",
          reason: "runtime_rate_limit",
          cooldownUntil: updated.cooldownUntil?.toISOString(),
        },
      });
      getLogger().warn(
        {
          profileId,
          workspaceId,
          provider,
          cooldownUntil: updated.cooldownUntil,
        },
        "Isolated account entered cooldown after a provider rate limit",
      );
    }
    return updated;
  });
}

/**
 * Delete a profile.
 */
export async function deleteProfile(profileId: string): Promise<boolean> {
  return (
    (await withProfileMutation(profileId, (profile) =>
      deleteProfileUnlocked(profile.id),
    )) ?? false
  );
}

async function deleteProfileUnlocked(profileId: string): Promise<boolean> {
  const log = getLogger();

  // Check if profile exists
  const existing = await getProfile(profileId);
  if (!existing) {
    return false;
  }

  db.transaction((tx) => {
    tx.update(accountPools)
      .set({ activeProfileId: null, updatedAt: new Date() })
      .where(eq(accountPools.activeProfileId, profileId))
      .run();
    tx.delete(accountPoolMembers)
      .where(eq(accountPoolMembers.profileId, profileId))
      .run();
    tx.delete(accountProfiles).where(eq(accountProfiles.id, profileId)).run();
  });

  audit({
    action: "profile.delete",
    resourceType: "account_profile",
    resource: profileId,
    outcome: "success",
  });

  log.info({ profileId }, "Deleted account profile");

  return true;
}

/**
 * Set a profile into cooldown.
 */
export function setCooldown(
  profileId: string,
  minutes: number,
  reason?: string,
): Promise<AccountProfile | null> {
  return withProfileMutation(profileId, (profile) =>
    setCooldownUnlocked(profile, minutes, reason),
  );
}

async function setCooldownUnlocked(
  profile: AccountProfile,
  minutes: number,
  reason?: string,
): Promise<AccountProfile | null> {
  const log = getLogger();
  const profileId = profile.id;
  if (!Number.isSafeInteger(minutes) || minutes <= 0 || minutes > 1440) {
    throw new AccountOperationError(
      "INVALID_REQUEST",
      "Cooldown duration must be an integer from 1 to 1440 minutes",
      400,
    );
  }
  if (
    (profile.status !== "verified" && profile.status !== "cooldown") ||
    !profile.lastVerifiedAt ||
    !profile.artifacts.authFilesPresent
  ) {
    throw new AccountOperationError(
      "PROFILE_NOT_READY",
      "Verify the saved profile before setting its cooldown",
      409,
    );
  }
  if (profile.credentialSource === "vault") {
    try {
      await getCaamRunner().setCooldown(
        profile.workspaceId,
        profile.provider,
        profile.name,
        minutes,
        reason,
      );
    } catch (error) {
      throw new AccountOperationError(
        "COOLDOWN_FAILED",
        error instanceof Error
          ? error.message
          : "CAAM could not set the profile cooldown",
        503,
      );
    }
  }

  const now = new Date();
  const cooldownUntil = new Date(now.getTime() + minutes * 60 * 1000);
  await db
    .update(accountProfiles)
    .set({
      status: "cooldown",
      statusMessage: reason ?? `Cooldown for ${minutes} minutes`,
      cooldownUntil,
      updatedAt: now,
    })
    .where(eq(accountProfiles.id, profileId));
  const updated = await getProfile(profileId);

  if (updated) {
    audit({
      action: "profile.cooldown",
      resourceType: "account_profile",
      resource: profileId,
      outcome: "success",
      metadata: {
        workspaceId: profile.workspaceId,
        provider: profile.provider,
        minutes,
      },
    });
    log.warn({ profileId, minutes, cooldownUntil }, "Profile set to cooldown");
  }

  return updated;
}

/**
 * Activate a profile for use.
 */
export function activateProfile(
  profileId: string,
): Promise<AccountProfile | null> {
  return withProfileMutation(profileId, activateProfileUnlocked);
}

async function activateProfileUnlocked(
  profile: AccountProfile,
): Promise<AccountProfile> {
  const log = getLogger();
  const profileId = profile.id;
  if (profile.credentialSource !== "vault") {
    throw new AccountOperationError(
      "PROFILE_SOURCE_UNSUPPORTED",
      "Select this isolated profile when creating an agent; it cannot replace the global vault login",
      409,
    );
  }
  if (!isProfileAvailable(profile)) {
    throw new AccountOperationError(
      "PROFILE_NOT_READY",
      "Profile must be verified, unexpired, and out of cooldown before activation",
      409,
    );
  }

  let runner: ICaamRunner;
  let validation: CaamCliProfileValidation;
  try {
    runner = getCaamRunner();
    validation = await runner.validateProfile(
      profile.workspaceId,
      profile.provider,
      profile.name,
    );
  } catch (error) {
    throw new AccountOperationError(
      "CAAM_UNAVAILABLE",
      error instanceof Error
        ? error.message
        : "CAAM profile validation is unavailable",
      503,
    );
  }
  if (
    !validation.valid ||
    validation.provider !== profile.provider ||
    validation.profile !== profile.name ||
    validation.method !== "passive"
  ) {
    const message =
      validation.error ?? "CAAM could not verify the exact saved profile";
    await db
      .update(accountProfiles)
      .set({ status: "error", statusMessage: message, updatedAt: new Date() })
      .where(eq(accountProfiles.id, profileId));
    throw new AccountOperationError("VERIFICATION_FAILED", message, 409);
  }
  let activation: Awaited<ReturnType<typeof runner.activate>>;
  try {
    activation = await runner.activate(
      profile.workspaceId,
      profile.provider,
      profile.name,
    );
  } catch (error) {
    throw new AccountOperationError(
      "ACTIVATION_FAILED",
      error instanceof Error ? error.message : "CAAM profile activation failed",
      502,
    );
  }
  if (
    !activation.success ||
    activation.tool !== profile.provider ||
    activation.profile !== profile.name
  ) {
    throw new AccountOperationError(
      "ACTIVATION_FAILED",
      activation.error ?? "CAAM did not confirm profile activation",
      502,
    );
  }

  // Publish only a confirmed external switch, with both metadata writes in one
  // synchronous SQLite transaction. No provider call runs inside the transaction.
  const now = new Date();
  db.transaction((tx) => {
    tx.update(accountProfiles)
      .set({ lastUsedAt: now, lastVerifiedAt: now, updatedAt: now })
      .where(eq(accountProfiles.id, profileId))
      .run();
    tx.update(accountPools)
      .set({ activeProfileId: profileId, updatedAt: now })
      .where(
        and(
          eq(accountPools.workspaceId, profile.workspaceId),
          eq(accountPools.provider, profile.provider),
        ),
      )
      .run();
  });

  audit({
    action: "profile.activate",
    resourceType: "account_profile",
    resource: profileId,
    outcome: "success",
    metadata: { workspaceId: profile.workspaceId, provider: profile.provider },
  });

  log.info(
    { profileId, provider: profile.provider },
    "Activated account profile",
  );

  return { ...profile, lastUsedAt: now, lastVerifiedAt: now, updatedAt: now };
}

/** Verify the exact saved credential and publish its readiness together. */
export function verifyProfile(
  profileId: string,
): Promise<AccountProfile | null> {
  return withProfileMutation(profileId, async (profile) => {
    if (profile.credentialSource === "isolated") {
      try {
        await verifyIsolatedProfileIdentity(profile, getCaamRunner());
      } catch (error) {
        const failure =
          error instanceof AccountOperationError
            ? error
            : new AccountOperationError(
                "CAAM_UNAVAILABLE",
                "The selected isolated profile could not be verified",
                503,
              );
        await updateProfileUnlocked(profile, {
          status: "error",
          statusMessage: failure.message,
        });
        throw failure;
      }
      const current = await getProfile(profile.id);
      if (
        !current ||
        current.name !== profile.name ||
        current.workspaceId !== profile.workspaceId ||
        current.provider !== profile.provider ||
        current.credentialSource !== "isolated"
      ) {
        throw new AccountOperationError(
          "PROFILE_CHANGED",
          "The selected profile identity changed during verification",
          409,
        );
      }
      return markVerifiedUnlocked(current);
    }
    let validation: CaamCliProfileValidation;
    try {
      const runner = getCaamRunner();
      if (!(await runner.isAvailable(profile.workspaceId))) {
        throw new Error(
          "CAAM is unavailable; saved credentials could not be verified",
        );
      }
      validation = await runner.validateProfile(
        profile.workspaceId,
        profile.provider,
        profile.name,
      );
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "CAAM is unavailable; saved credentials could not be verified";
      await updateProfileUnlocked(profile, {
        status: "error",
        statusMessage: message,
      });
      throw new AccountOperationError("CAAM_UNAVAILABLE", message, 503);
    }
    if (
      !validation.valid ||
      validation.provider !== profile.provider ||
      validation.profile !== profile.name ||
      validation.method !== "passive"
    ) {
      const message =
        validation.error ?? "Saved profile credentials failed validation";
      await updateProfileUnlocked(profile, {
        status: "error",
        statusMessage: message,
      });
      throw new AccountOperationError("VERIFICATION_FAILED", message, 400);
    }
    // Verification and publication share the same lock as rename, activation,
    // cooldown and deletion, so evidence cannot be applied to a changed identity.
    return markVerifiedUnlocked(profile);
  });
}

async function verifyIsolatedProfileIdentity(
  profile: AccountProfile,
  runner: ICaamRunner,
): Promise<void> {
  if (!runner.verifyIsolatedProfile) {
    throw new AccountOperationError(
      "CAAM_UNAVAILABLE",
      "The configured CAAM runner cannot verify isolated profiles",
      503,
    );
  }
  try {
    const result = await runner.verifyIsolatedProfile(
      profile.workspaceId,
      profile.provider,
      profile.name,
    );
    if (
      result.provider !== profile.provider ||
      result.profile !== profile.name ||
      result.source !== "isolated" ||
      result.method !== "active" ||
      result.outcome !== "accepted" ||
      result.valid !== true
    ) {
      throw new Error("Unconfirmed isolated credential identity");
    }
  } catch {
    // A runner's output can contain credentials. Publish only our own text.
    throw new AccountOperationError(
      "VERIFICATION_FAILED",
      "CAAM could not verify the exact isolated profile; check its login in the workspace terminal",
      409,
    );
  }
}

/** Trusted driver input only. The result must never enter AgentConfig, a
 * checkpoint, database record, route response, or log payload. */
export async function resolveIsolatedProfileEnvironment(
  profileId: string,
  workspaceId: string,
  provider: ProviderId,
): Promise<IsolatedProfileEnvironment> {
  const environment = await withProfileMutation(profileId, async (profile) => {
    if (profile.workspaceId !== workspaceId || profile.provider !== provider) {
      throw new AccountOperationError(
        "PROFILE_SCOPE_MISMATCH",
        "The selected account belongs to a different workspace or provider",
        409,
      );
    }
    if (profile.credentialSource !== "isolated") {
      throw new AccountOperationError(
        "PROFILE_SOURCE_UNSUPPORTED",
        "Agent credential selection requires an isolated profile, not a vault snapshot",
        409,
      );
    }
    if (!isProfileAvailable(profile)) {
      throw new AccountOperationError(
        "PROFILE_NOT_READY",
        "Verify the isolated profile and wait for any cooldown before starting an agent",
        409,
      );
    }

    const runner = getCaamRunner();
    if (!runner.isLocalWorkspace?.(workspaceId)) {
      throw new AccountOperationError(
        "PROFILE_SCOPE_MISMATCH",
        "Host-native agents can only use the configured local CAAM workspace",
        409,
      );
    }
    if (!runner.getIsolatedProfileEnvironment) {
      throw new AccountOperationError(
        "CAAM_UNAVAILABLE",
        "The configured CAAM runner cannot resolve isolated credentials",
        503,
      );
    }
    const readEnvironment = async () => {
      try {
        return parseIsolatedProfileEnvironment(
          await runner.getIsolatedProfileEnvironment!(
            workspaceId,
            provider,
            profile.name,
          ),
          provider,
        );
      } catch {
        throw new AccountOperationError(
          "CAAM_UNAVAILABLE",
          "CAAM could not resolve the selected isolated profile environment",
          503,
        );
      }
    };
    // Detect a credential or registration change around the provider probe.
    // CAAM separately verifies that its inspected source is stable during it.
    const before = await readEnvironment();
    await verifyIsolatedProfileIdentity(profile, runner);
    const after = await readEnvironment();
    if (!isDeepStrictEqual(before, after)) {
      throw new AccountOperationError(
        "PROFILE_CHANGED",
        "The isolated profile changed during verification; verify and retry",
        409,
      );
    }
    const current = await getProfile(profileId);
    if (
      current &&
      (current.name !== profile.name ||
        current.workspaceId !== workspaceId ||
        current.provider !== provider ||
        current.credentialSource !== "isolated")
    ) {
      throw new AccountOperationError(
        "PROFILE_CHANGED",
        "The selected profile identity changed during verification",
        409,
      );
    }
    if (!current || !isProfileAvailable(current)) {
      throw new AccountOperationError(
        "PROFILE_NOT_READY",
        "The selected isolated profile is no longer available",
        409,
      );
    }
    await db
      .update(accountProfiles)
      .set({ lastVerifiedAt: new Date(), updatedAt: new Date() })
      .where(eq(accountProfiles.id, profileId));
    return after;
  });
  if (!environment) {
    throw new AccountOperationError(
      "PROFILE_NOT_FOUND",
      "Account profile not found",
      404,
    );
  }
  return environment;
}

export function markVerified(
  profileId: string,
  authFileHash?: string,
): Promise<AccountProfile | null> {
  return withProfileMutation(profileId, (profile) =>
    markVerifiedUnlocked(profile, authFileHash),
  );
}

async function markVerifiedUnlocked(
  profile: AccountProfile,
  authFileHash?: string,
): Promise<AccountProfile | null> {
  const log = getLogger();
  const now = new Date();
  const profileId = profile.id;
  const cooling = profile.cooldownUntil && profile.cooldownUntil > now;

  await db
    .update(accountProfiles)
    .set({
      status: cooling ? "cooldown" : "verified",
      statusMessage: cooling ? (profile.statusMessage ?? null) : null,
      cooldownUntil: cooling ? profile.cooldownUntil : null,
      // A new verification establishes current credentials, but CAAM
      // does not supply their expiry here. Retire the previous credential's dates.
      expiresAt: null,
      tokenExpiresAt: null,
      lastVerifiedAt: now,
      authFilesPresent: true,
      authFileHash: authFileHash ?? null,
      healthScore: 100,
      updatedAt: now,
    })
    .where(eq(accountProfiles.id, profileId));

  audit({
    action: "profile.verify",
    resourceType: "account_profile",
    resource: profileId,
    outcome: "success",
  });

  log.info({ profileId }, "Profile marked as verified");

  return getProfile(profileId);
}

// ============================================================================
// Pool Management
// ============================================================================

/**
 * Ensure a pool exists for a workspace/provider combination.
 */
async function ensurePool(
  workspaceId: string,
  provider: ProviderId,
): Promise<AccountPool> {
  const now = new Date();

  // Check if pool exists
  const existing = await db
    .select()
    .from(accountPools)
    .where(
      and(
        eq(accountPools.workspaceId, workspaceId),
        eq(accountPools.provider, provider),
      ),
    )
    .limit(1);

  if (existing[0]) {
    return rowToPool(existing[0]);
  }

  // Create new pool
  const id = generateId("pool");
  const row = {
    id,
    workspaceId,
    provider,
    rotationStrategy: "smart" as const,
    cooldownMinutesDefault: DEFAULT_COOLDOWN_MINUTES[provider],
    maxRetries: 3,
    createdAt: now,
    updatedAt: now,
  };

  await db.insert(accountPools).values(row);

  return rowToPool(row as typeof row);
}

/**
 * Get pool for a workspace/provider.
 */
export async function getPool(
  workspaceId: string,
  provider: ProviderId,
): Promise<AccountPool | null> {
  const rows = await db
    .select()
    .from(accountPools)
    .where(
      and(
        eq(accountPools.workspaceId, workspaceId),
        eq(accountPools.provider, provider),
      ),
    )
    .limit(1);

  return rows[0] ? rowToPool(rows[0]) : null;
}

/**
 * Get profiles in a pool, ordered by priority.
 */
export async function getPoolProfiles(
  poolId: string,
): Promise<AccountProfile[]> {
  const members = await db
    .select({
      profileId: accountPoolMembers.profileId,
      priority: accountPoolMembers.priority,
    })
    .from(accountPoolMembers)
    .where(eq(accountPoolMembers.poolId, poolId))
    .orderBy(accountPoolMembers.priority);

  if (members.length === 0) return [];

  const profileIds = members.map(
    (m: { profileId: string; priority: number }) => m.profileId,
  );
  await refreshProfileStatuses(inArray(accountProfiles.id, profileIds));
  const profiles = await db
    .select()
    .from(accountProfiles)
    .where(
      and(
        inArray(accountProfiles.id, profileIds),
        eq(accountProfiles.credentialSource, "vault"),
      ),
    );

  // Sort by priority
  const profileMap = new Map(
    profiles.map((p: (typeof profiles)[number]) => [p.id, p]),
  );
  return members
    .map((m: { profileId: string; priority: number }) =>
      profileMap.get(m.profileId),
    )
    .filter((p): p is NonNullable<typeof p> => p !== undefined)
    .map((p: (typeof profiles)[number]) => rowToProfile(p));
}

/**
 * Add a profile to a pool.
 */
export async function addProfileToPool(
  poolId: string,
  profileId: string,
  priority = 0,
): Promise<void> {
  const profile = await getProfile(profileId);
  if (profile?.credentialSource !== "vault") {
    throw new AccountOperationError(
      "PROFILE_SOURCE_UNSUPPORTED",
      "Only vault profiles can join a globally activated account pool",
      409,
    );
  }
  const now = new Date();
  const id = generateId("pmem");

  await db.insert(accountPoolMembers).values({
    id,
    poolId,
    profileId,
    priority,
    createdAt: now,
  });
}

// ============================================================================
// BYOA Status
// ============================================================================

/**
 * Get BYOA readiness status for a workspace.
 */
export async function getByoaStatus(workspaceId: string): Promise<ByoaStatus> {
  await refreshProfileStatuses(eq(accountProfiles.workspaceId, workspaceId));
  const profiles = await db
    .select()
    .from(accountProfiles)
    .where(eq(accountProfiles.workspaceId, workspaceId));

  const verifiedProviders = new Set<ProviderId>();
  const allProviders: ProviderId[] = ["claude", "codex", "gemini"];

  let verified = 0;
  let inCooldown = 0;
  let error = 0;

  for (const row of profiles) {
    const profile = rowToProfile(row);
    if (isProfileAvailable(profile)) {
      verifiedProviders.add(profile.provider);
      verified++;
    } else if (
      profile.status === "cooldown" ||
      (profile.cooldownUntil && profile.cooldownUntil > new Date())
    ) {
      inCooldown++;
    } else if (profile.status === "error") {
      error++;
    }
  }

  const verifiedList = [...verifiedProviders];
  const missingProviders = allProviders.filter(
    (p) => !verifiedProviders.has(p),
  );
  const ready = verifiedList.length >= 1;

  // Build base status
  const status: ByoaStatus = {
    workspaceId,
    ready,
    verifiedProviders: verifiedList,
    missingProviders,
    profileSummary: {
      total: profiles.length,
      verified,
      inCooldown,
      error,
    },
  };

  // Conditionally add recommendedAction (for exactOptionalPropertyTypes)
  if (!ready) {
    status.recommendedAction =
      "Link at least one provider account to enable agent execution";
  } else if (verifiedList.length === 1) {
    status.recommendedAction = `Consider adding a second provider (${missingProviders[0]}) for failover`;
  }

  return status;
}

// ============================================================================
// Helpers
// ============================================================================

function rowToProfile(row: {
  id: string;
  workspaceId: string;
  provider: string;
  name: string;
  authMode: string;
  credentialSource: "vault" | "isolated";
  status: string;
  statusMessage: string | null;
  healthScore: number | null;
  healthStatus: string | null;
  lastVerifiedAt: Date | null;
  expiresAt: Date | null;
  cooldownUntil: Date | null;
  lastUsedAt: Date | null;
  // Health penalty tracking
  tokenExpiresAt: Date | null;
  lastErrorAt: Date | null;
  errorCount1h: number | null;
  penaltyScore: number | null;
  penaltyUpdatedAt: Date | null;
  planType: string | null;
  // Auth artifacts
  authFilesPresent: boolean;
  authFileHash: string | null;
  storageMode: string | null;
  labels: string[] | null;
  createdAt: Date;
  updatedAt: Date;
}): AccountProfile {
  // Build base profile with required fields
  const profile: AccountProfile = {
    id: row.id,
    workspaceId: row.workspaceId,
    provider: row.provider as ProviderId,
    name: row.name,
    authMode: row.authMode as AccountProfile["authMode"],
    credentialSource: row.credentialSource,
    status: row.status as ProfileStatus,
    artifacts: {
      authFilesPresent: row.authFilesPresent,
    },
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };

  // Conditionally add optional fields (for exactOptionalPropertyTypes)
  if (row.statusMessage !== null) profile.statusMessage = row.statusMessage;
  if (row.healthScore !== null) profile.healthScore = row.healthScore;
  if (row.healthStatus !== null)
    profile.healthStatus = row.healthStatus as HealthStatus;
  if (row.lastVerifiedAt !== null) profile.lastVerifiedAt = row.lastVerifiedAt;
  if (row.expiresAt !== null) profile.expiresAt = row.expiresAt;
  if (row.cooldownUntil !== null) profile.cooldownUntil = row.cooldownUntil;
  if (row.lastUsedAt !== null) profile.lastUsedAt = row.lastUsedAt;

  // Health penalty tracking fields
  if (row.tokenExpiresAt !== null) profile.tokenExpiresAt = row.tokenExpiresAt;
  if (row.lastErrorAt !== null) profile.lastErrorAt = row.lastErrorAt;
  if (row.errorCount1h !== null) profile.errorCount1h = row.errorCount1h;
  if (row.penaltyScore !== null) profile.penaltyScore = row.penaltyScore;
  if (row.penaltyUpdatedAt !== null)
    profile.penaltyUpdatedAt = row.penaltyUpdatedAt;
  if (row.planType !== null) profile.planType = row.planType;

  // Auth artifacts
  if (row.authFileHash !== null)
    profile.artifacts.authFileHash = row.authFileHash;
  if (row.storageMode !== null)
    profile.artifacts.storageMode = row.storageMode as StorageMode;
  if (row.labels !== null) profile.labels = row.labels;

  return profile;
}

function rowToPool(row: {
  id: string;
  workspaceId: string;
  provider: string;
  rotationStrategy: string;
  cooldownMinutesDefault: number;
  maxRetries: number;
  activeProfileId?: string | null;
  lastRotatedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}): AccountPool {
  // Build base pool with required fields
  const pool: AccountPool = {
    id: row.id,
    workspaceId: row.workspaceId,
    provider: row.provider as ProviderId,
    rotationStrategy: row.rotationStrategy as AccountPool["rotationStrategy"],
    cooldownMinutesDefault: row.cooldownMinutesDefault,
    maxRetries: row.maxRetries,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };

  // Conditionally add optional fields (for exactOptionalPropertyTypes)
  if (row.activeProfileId !== null && row.activeProfileId !== undefined) {
    pool.activeProfileId = row.activeProfileId;
  }
  if (row.lastRotatedAt !== null && row.lastRotatedAt !== undefined) {
    pool.lastRotatedAt = row.lastRotatedAt;
  }

  return pool;
}
