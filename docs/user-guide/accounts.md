# Account Management

Flywheel Gateway uses BYOA (Bring Your Own Account) for AI providers. CAAM
(Coding Agent Account Manager) manages saved credentials in each workspace;
Gateway tracks profiles, verification, active accounts, and cooldowns.

## Overview

BYOA means you connect your own AI provider accounts. You manage billing and
usage directly with each provider. Multiple saved accounts let you choose a
different account when one becomes unavailable.

Gateway verifies the exact named entry in the workspace's CAAM vault before
marking it ready. A profile name alone, an unrelated active login, or completing
the wizard without saved credentials does not establish readiness.

## Supported Providers

| Provider | Authentication methods |
|----------|------------------------|
| Claude (Anthropic) | Browser OAuth, API key |
| Codex (OpenAI) | Browser OAuth, device code, API key |
| Gemini (Google) | Browser OAuth, API key, Vertex ADC |

## Adding an Account

1. Open **Accounts** and click **Add Account**.
2. Select the provider, authentication method, and saved profile name.
3. Follow the wizard's CAAM instructions in that workspace's terminal. For
   OAuth or device-code login, the provider supplies its URL or code there.
   For API keys or Vertex ADC, configure the provider in the workspace and
   save the intended credential to the named CAAM vault entry.
4. Run the displayed validation command, then click **I completed login**.
   Gateway performs passive validation of that exact saved profile before
   reporting it verified.

Claude OAuth uses CAAM's isolated profile workflow: create the profile, run
Claude Code inside it, complete `/login`, exit, and back up that profile to the
vault. The wizard provides the commands. Keep the isolated session stopped
while using its vault copy because both share the same OAuth grant.

Keep keys and tokens in the workspace. Gateway's wizard provides instructions;
it does not accept provider credentials pasted into a form. Passive verification
checks saved credential structure and expiry without making a provider request,
so a verified profile is not a guarantee of available quota or network access.

## Account Status

| Status | Description | Action |
|--------|-------------|--------|
| Unlinked / Linked | Saved credentials have not passed verification | Complete login and verification |
| Verified | Saved credentials passed verification and are available for selection | Activate or rotate to this account |
| Cooldown | Account is temporarily excluded from selection | Wait for the cooldown to end |
| Expired | Gateway has a past credential-expiry timestamp | Update the exact saved credential and verify again |
| Error | Verification or another account operation failed | Check the error and workspace configuration |

When a cooldown ends, Gateway restores a previously verified, unexpired account
to the available set on the next profile, pool, or readiness read. An elapsed
timer cannot verify an unlinked account or revive expired credentials.
Reverification preserves an active cooldown.

## Account Rotation

### Workspace execution

CAAM commands run in the environment that owns the saved credentials. The
default `CAAM_EXECUTION_MODE=local` binds execution to workspace `default`.
Set `CAAM_LOCAL_WORKSPACE_ID` when a local Gateway instance represents a
different workspace. Requests for any other workspace are rejected before
starting CAAM; changing a workspace ID never selects the host's credentials.

For containerized workspaces, set `CAAM_EXECUTION_MODE=docker`. Commands then
run through `docker exec flywheel-workspace-<workspaceId> caam ...`. Each
container needs its own CAAM installation and credential storage. A missing
or unavailable container produces an error; there is no fallback to local
execution. Restart Gateway after changing these environment variables.

The runner requires a valid JSON activation result for the requested provider
and saved profile. A zero process exit with missing, malformed, or mismatched
output is not treated as successful activation.

### Activating and rotating accounts

Use **Set as Active** on a verified profile, or **Rotate** on the provider card
to select another available account. Gateway validates the saved profile and
asks CAAM to activate it. The active-profile pointer and last-used timestamp
change only after CAAM confirms the requested provider and profile. A failed
activation leaves the previous active-profile pointer unchanged.

Rotation excludes the current account and profiles that are unverified, expired,
or cooling down. If no alternative is available, it returns an error instead of
reporting the current account as a successful rotation. Pool selection supports
`smart`, `round_robin`, `least_recent`, and `random`; the default is `smart`.
Concurrent account mutations are ordered per workspace and provider within the
Gateway process, so a second rotation selects from the first confirmed result.

Activation changes the credential files used by new CLI sessions. An already
running agent may retain its existing credentials. Gateway does not currently
detect a driver's rate-limit response and automatically replay its command with
another account.

### Cooldowns and rate-limit recovery

Setting a cooldown writes it through CAAM before publishing it in Gateway.
The duration must be a whole number from 1 to 1440 minutes.

The administrative endpoint
`POST /api/v1/accounts/pools/{provider}/rate-limit?workspaceId={workspaceId}`
puts the current account into its pool's configured cooldown, then attempts
rotation. It reports an error if cooldown or activation fails, or if no alternate
account is available. A successfully applied cooldown remains in effect even
when there is no account to rotate to; the previous active-profile pointer
continues to identify the last confirmed activation.

## Removing an Account

To remove a linked account:

1. Find the account in the Profiles list
2. Click the **Delete** button (trash icon)
3. Confirm removal

Removal deletes Gateway's profile metadata and clears the pool's active pointer
if it referenced that profile. It does not delete CAAM vault credentials or
revoke access at the provider. Use CAAM and the provider's account controls for
those operations. Past session data is retained.

Renaming a Gateway profile changes the vault entry it refers to. It clears the
profile's verification and active pointer; verify the new saved name before
using it. It does not rename the entry in CAAM.

## Security Considerations

Gateway stores account metadata; credential files remain in the selected
workspace and CAAM vault. Protect the workspace's filesystem, container access,
and provider accounts. Use the provider dashboard to monitor usage, revoke
access, or rotate a compromised key. Deleting Gateway metadata does not perform
those provider operations.

## Troubleshooting

### Verification fails

Run `caam validate <provider> <profile> --json` in the configured workspace.
Check that the exact profile exists in the vault and contains the intended
credential. Update or reauthenticate that saved entry, then complete Gateway's
verification again. Logging in to a different profile does not verify this one.

### CAAM is unavailable or the workspace is rejected

Check the configured execution mode, the local workspace binding, or the
workspace container's CAAM installation. Local execution accepts only
`CAAM_LOCAL_WORKSPACE_ID`; Docker execution requires a working matching
container. Restart Gateway after changing execution configuration.

### Activation or rotation fails

Read the returned error. An account must be verified, unexpired, and out of
cooldown, and CAAM must confirm activation. Add and verify another account or
wait for its cooldown if no alternative is available. Check the provider's usage
dashboard when an activated account still cannot make requests.
