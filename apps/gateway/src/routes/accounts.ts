/**
 * Account Routes - REST API endpoints for CAAM account management.
 *
 * Manages BYOA (Bring Your Own Account) profiles for AI providers.
 */

import { type Context, Hono } from "hono";
import { z } from "zod";
import {
  AccountOperationError,
  activateProfile,
  createProfile,
  deleteProfile,
  getByoaStatus,
  getPool,
  getProfile,
  listProfiles,
  setCooldown,
  updateProfile,
  verifyProfile,
} from "../caam/account.service";
import { handleRateLimit, peekNextProfile, rotate } from "../caam/rotation";
import { getCaamRunner } from "../caam/runner";
import { type AccountProfile, gatewayAuthModeToCaam } from "../caam/types";
import { requireAdminMiddleware } from "../middleware/auth";
import { getLogger } from "../middleware/correlation";
import {
  sendError,
  sendInternalError,
  sendList,
  sendNotFound,
  sendResource,
  sendValidationError,
} from "../utils/response";
import { transformZodError } from "../utils/validation";

const accounts = new Hono();
accounts.use("*", requireAdminMiddleware());

// ============================================================================
// Validation Schemas
// ============================================================================

const ProviderSchema = z.enum(["claude", "codex", "gemini"]);
const CredentialSourceSchema = z.enum(["vault", "isolated"]);
const AuthModeSchema = z.enum([
  "oauth_browser",
  "device_code",
  "api_key",
  "vertex_adc",
]);
const ProfileStatusSchema = z.enum([
  "unlinked",
  "linked",
  "verified",
  "expired",
  "cooldown",
  "error",
]);

const CreateProfileSchema = z.object({
  workspaceId: z.string().min(1),
  provider: ProviderSchema,
  name: z.string().min(1).max(100),
  authMode: AuthModeSchema,
  credentialSource: CredentialSourceSchema.optional(),
  labels: z.array(z.string()).optional(),
});

const UpdateProfileSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  labels: z.array(z.string()).optional(),
});

const CooldownSchema = z.object({
  minutes: z.number().int().min(1).max(1440).default(15),
  reason: z.string().max(500).optional(),
});

const StartLoginSchema = z.object({
  workspaceId: z.string().min(1),
  profileId: z.string().min(1).optional(),
  mode: AuthModeSchema.optional(),
  name: z.string().min(1).max(100).optional(),
  credentialSource: CredentialSourceSchema.optional(),
});

const CompleteLoginSchema = z.object({ profileId: z.string().min(1) }).strict();

/** Quote a displayed terminal argument; profile names are user-provided. */
function quoteProfileName(name: string): string {
  return `'${name.replaceAll("'", "'\\''")}'`;
}

function loginInstructions(profile: AccountProfile): {
  command: string;
  instructions: string;
} {
  const { provider, authMode } = profile;
  const name = quoteProfileName(profile.name);
  if (profile.credentialSource === "isolated") {
    const command = `caam profile add ${provider} ${name} --auth-mode ${gatewayAuthModeToCaam(authMode)}`;
    const verification = `caam profile verify ${provider} ${name} --json`;
    const login =
      authMode === "api_key" || authMode === "vertex_adc"
        ? `Configure the intended ${provider} account using its supported ${authMode === "api_key" ? "API key" : "Vertex ADC"} setup inside this isolated profile. Keep credentials in the workspace.`
        : provider === "claude"
          ? `Run \`caam exec claude ${name}\`, complete /login inside Claude Code, then /exit.`
          : `Run \`caam login ${provider} ${name}${authMode === "device_code" ? " --device-code" : ""}\` and follow the provider's instructions.`;
    return {
      command,
      instructions: `In your workspace terminal:\n1. Create the isolated profile with \`${command}\` if it does not already exist.\n2. ${login}\n3. Stop the login session and run \`${verification}\`.\n4. Click "I completed login" to verify this isolated profile, then select it when creating an agent.`,
    };
  }
  const verification = `caam validate ${provider} ${name} --json`;
  const finish = `Run \`${verification}\`, then click "I completed login" to verify this saved profile.`;

  if (provider === "claude" && authMode === "oauth_browser") {
    const command = `caam profile add claude ${name}`;
    return {
      command,
      instructions: `In your workspace terminal:\n1. Create an isolated profile with \`${command}\` if it does not already exist.\n2. Run \`caam exec claude ${name}\`, complete /login inside Claude Code, then /exit.\n3. Save it with \`caam profile backup claude ${name}\`. Keep that isolated session stopped while using the vault copy; both share the same OAuth grant. If the vault entry already exists, use CAAM to update that intended entry first.\n4. ${finish}`,
    };
  }

  if (authMode === "oauth_browser" || authMode === "device_code") {
    const command = `caam add ${provider} ${name}${authMode === "device_code" ? " --device-code" : ""}`;
    return {
      command,
      instructions: `In your workspace terminal:\n1. For a new vault profile, run \`${command}\`. CAAM asks before replacing an existing live login; finish other sessions using that login first. For an existing saved profile, authenticate and update that exact entry through CAAM.\n2. Follow the provider instructions in the terminal. Any login URL or device code is supplied by the provider there.\n3. ${finish}`,
    };
  }

  const command = `caam backup ${provider} ${name}`;
  return {
    command,
    instructions: `In your workspace terminal:\n1. Configure the intended ${provider} account using its supported ${authMode === "api_key" ? "API key" : "Vertex ADC"} setup. Keep credentials in the workspace; do not paste them into Gateway.\n2. Save that authentication to the CAAM vault with \`${command}\`.\n3. ${finish}`,
  };
}

// ============================================================================
// Error Handler
// ============================================================================

function handleError(error: unknown, c: Context) {
  const log = getLogger();

  if (error instanceof AccountOperationError) {
    return sendError(c, error.code, error.message, error.status);
  }

  if (error instanceof z.ZodError) {
    return sendValidationError(c, transformZodError(error));
  }

  if (error instanceof SyntaxError && error.message.includes("JSON")) {
    return sendError(c, "INVALID_REQUEST", "Invalid JSON in request body", 400);
  }

  log.error({ error }, "Unexpected error in accounts route");
  return sendInternalError(c);
}

// ============================================================================
// BYOA Status Routes
// ============================================================================

/**
 * GET /accounts/byoa-status - Get workspace BYOA readiness
 */
accounts.get("/byoa-status", async (c) => {
  try {
    const workspaceId = c.req.query("workspaceId") ?? "default";
    const status = await getByoaStatus(workspaceId);
    return sendResource(c, "byoa_status", status);
  } catch (error) {
    return handleError(error, c);
  }
});

// ============================================================================
// Profile Routes
// ============================================================================

/**
 * GET /accounts/profiles - List profiles
 */
accounts.get("/profiles", async (c) => {
  try {
    const workspaceId = c.req.query("workspaceId");
    const providerParam = c.req.query("provider");
    const statusParam = c.req.query("status");
    const limitParam = c.req.query("limit");
    const credentialSource = c.req.query("credentialSource");

    // Build options object conditionally (for exactOptionalPropertyTypes)
    const options: Parameters<typeof listProfiles>[0] = {};
    if (workspaceId) options.workspaceId = workspaceId;
    if (credentialSource)
      options.credentialSource = CredentialSourceSchema.parse(credentialSource);
    // Validate provider parameter - only include if valid
    if (providerParam) {
      const providerResult = ProviderSchema.safeParse(providerParam);
      if (providerResult.success) {
        options.provider = providerResult.data;
      }
      // Invalid provider values are silently ignored (filtered out)
    }
    if (statusParam) {
      // Validate each status value, filtering out any invalid ones
      const validStatuses = statusParam
        .split(",")
        .map((s) => ProfileStatusSchema.safeParse(s.trim()))
        .filter((r) => r.success)
        .map((r) => r.data!);
      if (validStatuses.length > 0) {
        options.status = validStatuses;
      }
    }
    if (limitParam) {
      const parsedLimit = parseInt(limitParam, 10);
      if (!Number.isNaN(parsedLimit) && parsedLimit > 0) {
        options.limit = parsedLimit;
      }
    }

    const result = await listProfiles(options);

    return sendList(c, result.profiles, {
      hasMore: result.pagination?.hasMore ?? false,
      total: result.pagination?.total,
    });
  } catch (error) {
    return handleError(error, c);
  }
});

/**
 * POST /accounts/profiles - Create a profile
 */
accounts.post("/profiles", async (c) => {
  try {
    const body = await c.req.json();
    const validated = CreateProfileSchema.parse(body);

    // Build options object conditionally (for exactOptionalPropertyTypes)
    const options: Parameters<typeof createProfile>[0] = {
      workspaceId: validated.workspaceId,
      provider: validated.provider,
      name: validated.name,
      authMode: validated.authMode,
      ...(validated.credentialSource && {
        credentialSource: validated.credentialSource,
      }),
    };
    if (validated.labels) options.labels = validated.labels;

    const profile = await createProfile(options);
    return sendResource(c, "profile", profile, 201);
  } catch (error) {
    return handleError(error, c);
  }
});

/**
 * GET /accounts/profiles/:id - Get profile details
 */
accounts.get("/profiles/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const profile = await getProfile(id);

    if (!profile) {
      return sendNotFound(c, "profile", id);
    }

    return sendResource(c, "profile", profile);
  } catch (error) {
    return handleError(error, c);
  }
});

/**
 * PATCH /accounts/profiles/:id - Update a profile
 */
accounts.patch("/profiles/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const body = await c.req.json();
    const validated = UpdateProfileSchema.parse(body);

    // Build options object conditionally (for exactOptionalPropertyTypes)
    const options: Parameters<typeof updateProfile>[1] = {};
    if (validated.name !== undefined) options.name = validated.name;
    if (validated.labels !== undefined) options.labels = validated.labels;

    const profile = await updateProfile(id, options);

    if (!profile) {
      return sendNotFound(c, "profile", id);
    }

    return sendResource(c, "profile", profile);
  } catch (error) {
    return handleError(error, c);
  }
});

/**
 * DELETE /accounts/profiles/:id - Delete a profile
 */
accounts.delete("/profiles/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const deleted = await deleteProfile(id);

    if (!deleted) {
      return sendNotFound(c, "profile", id);
    }

    return sendResource(c, "profile_deletion", { deleted: true, id });
  } catch (error) {
    return handleError(error, c);
  }
});

/**
 * POST /accounts/profiles/:id/activate - Activate a profile
 */
accounts.post("/profiles/:id/activate", async (c) => {
  try {
    const id = c.req.param("id");
    const profile = await activateProfile(id);

    if (!profile) {
      return sendNotFound(c, "profile", id);
    }

    return sendResource(c, "profile_activation", { profile, activated: true });
  } catch (error) {
    return handleError(error, c);
  }
});

/** Verify the stored identity in its own CAAM credential namespace. */
accounts.post("/profiles/:id/verify", async (c) => {
  try {
    const id = c.req.param("id");
    const profile = await verifyProfile(id);
    if (!profile) return sendNotFound(c, "profile", id);
    return sendResource(c, "profile_verification", { profile });
  } catch (error) {
    return handleError(error, c);
  }
});

/**
 * POST /accounts/profiles/:id/cooldown - Set profile cooldown
 */
accounts.post("/profiles/:id/cooldown", async (c) => {
  try {
    const id = c.req.param("id");
    const body = await c.req.json();
    const validated = CooldownSchema.parse(body);
    const profile = await setCooldown(id, validated.minutes, validated.reason);

    if (!profile) {
      return sendNotFound(c, "profile", id);
    }

    return sendResource(c, "profile_cooldown", { profile, cooldownSet: true });
  } catch (error) {
    return handleError(error, c);
  }
});

// ============================================================================
// Login Flow Routes
// ============================================================================

/**
 * POST /accounts/providers/:provider/login/start - Start login flow
 */
accounts.post("/providers/:provider/login/start", async (c) => {
  try {
    const provider = ProviderSchema.parse(c.req.param("provider"));
    const body = await c.req.json();
    const validated = StartLoginSchema.parse(body);
    const existing = validated.profileId
      ? await getProfile(validated.profileId)
      : null;
    if (validated.profileId && !existing) {
      return sendNotFound(c, "profile", validated.profileId);
    }
    if (
      existing &&
      (existing.provider !== provider ||
        existing.workspaceId !== validated.workspaceId ||
        (validated.mode !== undefined &&
          validated.mode !== existing.authMode) ||
        (validated.credentialSource !== undefined &&
          validated.credentialSource !== existing.credentialSource) ||
        (validated.name !== undefined && validated.name !== existing.name))
    ) {
      return sendError(
        c,
        "INVALID_REQUEST",
        "The login request must match the saved profile's workspace, provider, name, and authentication mode",
        400,
      );
    }
    const mode =
      existing?.authMode ??
      validated.mode ??
      (provider === "codex" ? "device_code" : "oauth_browser");
    if (
      (mode === "device_code" && provider !== "codex") ||
      (mode === "vertex_adc" && provider !== "gemini")
    ) {
      return sendError(
        c,
        "INVALID_REQUEST",
        `Authentication mode '${mode}' is not supported for ${provider}`,
        400,
      );
    }

    // The wizard and retries reuse one identity instead of leaving an unlinked
    // profile behind and authenticating an unrelated generated name.
    const profile =
      existing ??
      (await createProfile({
        workspaceId: validated.workspaceId,
        provider,
        name: validated.name ?? `${provider}-${Date.now()}`,
        authMode: mode,
        ...(validated.credentialSource && {
          credentialSource: validated.credentialSource,
        }),
      }));

    const runner = getCaamRunner();
    const caamAvailable = await runner
      .isAvailable(validated.workspaceId)
      .catch(() => false);
    const { command, instructions } = loginInstructions(profile);
    const challenge = {
      provider,
      profileId: profile.id,
      mode,
      caamAvailable,
      command,
      // This endpoint prepares a local login; it does not invent a provider
      // challenge, start an OAuth process, or claim that a code will expire.
      instructions: caamAvailable
        ? instructions
        : `CAAM is unavailable in this workspace. Install or configure CAAM before verifying the account.\n\n${instructions}`,
    };

    return sendResource(c, "login_challenge", { challenge, profile }, 201);
  } catch (error) {
    return handleError(error, c);
  }
});

/**
 * POST /accounts/providers/:provider/login/complete - Complete login flow
 */
accounts.post("/providers/:provider/login/complete", async (c) => {
  try {
    const provider = ProviderSchema.parse(c.req.param("provider"));
    const body = await c.req.json();
    const validated = CompleteLoginSchema.parse(body);
    const { profileId } = validated;

    // Verify the profile exists and belongs to the correct provider
    const existingProfile = await getProfile(profileId);
    if (!existingProfile) {
      return sendNotFound(c, "profile", profileId);
    }

    // Validate provider matches
    if (existingProfile.provider !== provider) {
      return sendError(
        c,
        "INVALID_REQUEST",
        `Profile ${profileId} belongs to provider '${existingProfile.provider}', not '${provider}'`,
        400,
      );
    }

    // Verify the selected CAAM namespace under the mutation lock. Neither
    // verification result supplies a content hash; never store account labels
    // or caller-supplied strings as authentication file hashes.
    const profile = await verifyProfile(profileId);
    if (!profile) return sendNotFound(c, "profile", profileId);

    return sendResource(c, "login_complete", {
      profile,
      status: "linked",
      verifiedVia:
        profile.credentialSource === "isolated"
          ? "caam_isolated_active"
          : "caam_passive",
    });
  } catch (error) {
    return handleError(error, c);
  }
});

// ============================================================================
// Pool Routes
// ============================================================================

/**
 * GET /accounts/pools/:provider - Get pool status
 */
accounts.get("/pools/:provider", async (c) => {
  try {
    const provider = ProviderSchema.parse(c.req.param("provider"));
    const workspaceId = c.req.query("workspaceId") ?? "default";

    const pool = await getPool(workspaceId, provider);
    if (!pool) {
      return sendNotFound(c, "pool", provider);
    }

    const nextProfile = await peekNextProfile(workspaceId, provider);

    return sendResource(c, "pool", {
      pool,
      nextProfile: nextProfile
        ? { id: nextProfile.id, name: nextProfile.name }
        : null,
    });
  } catch (error) {
    return handleError(error, c);
  }
});

/**
 * POST /accounts/pools/:provider/rotate - Force rotation
 */
accounts.post("/pools/:provider/rotate", async (c) => {
  try {
    const provider = ProviderSchema.parse(c.req.param("provider"));
    const workspaceId = c.req.query("workspaceId") ?? "default";
    const reason = c.req.query("reason");

    const result = await rotate(
      workspaceId,
      provider,
      reason ?? "Manual rotation",
    );

    if (!result.success) {
      return sendError(
        c,
        "ROTATION_FAILED",
        result.reason ?? "Rotation failed",
        400,
      );
    }

    return sendResource(c, "rotation_result", result);
  } catch (error) {
    return handleError(error, c);
  }
});

/**
 * POST /accounts/pools/:provider/rate-limit - Handle rate limit
 */
accounts.post("/pools/:provider/rate-limit", async (c) => {
  try {
    const provider = ProviderSchema.parse(c.req.param("provider"));
    const workspaceId = c.req.query("workspaceId") ?? "default";
    const body = await c.req.json().catch(() => ({}));
    const errorMessage = (body as { errorMessage?: string }).errorMessage;

    const result = await handleRateLimit(workspaceId, provider, errorMessage);

    if (!result.success) {
      return sendError(
        c,
        "ROTATION_FAILED",
        result.reason ?? "Rate limit handling failed",
        503,
        {
          hint: "All accounts may be exhausted. Wait for cooldown or add more accounts.",
        },
      );
    }

    return sendResource(c, "rate_limit_result", result);
  } catch (error) {
    return handleError(error, c);
  }
});

export { accounts };
