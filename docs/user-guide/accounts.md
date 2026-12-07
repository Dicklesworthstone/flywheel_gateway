# Account Management

Flywheel Gateway uses BYOA (Bring Your Own Account) for AI providers. CAAM
(Coding Agent Account Manager) manages saved credentials in each workspace;
Gateway tracks profiles, verification, active accounts, and cooldowns.

## Overview

BYOA means you connect your own AI provider accounts. You manage billing and
usage directly with each provider. Multiple saved accounts let you choose a
different account when one becomes unavailable.

Each Gateway profile identifies a credential source:

| Source | Purpose | Verification |
|--------|---------|--------------|
| `vault` | Saved credentials for global CLI activation and account rotation | `caam validate <provider> <name> --json` |
| `isolated` | Credentials in a profile's own home and configuration directories, selected for an individual Claude SDK agent | `caam profile verify claude <name> --json` |

The default source is `vault`, including existing profiles. Vault and isolated
profiles with the same name are separate identities. Gateway verifies the exact
name in the selected source; an unrelated active login does not establish
readiness.

## Supported Providers

| Provider | Authentication methods |
|----------|------------------------|
| Claude (Anthropic) | Browser OAuth, API key |
| Codex (OpenAI) | Browser OAuth, device code, API key |
| Gemini (Google) | Browser OAuth, API key, Vertex ADC |

## Using an Isolated Claude Account

Selecting an account for a managed agent currently supports **Claude through the
SDK driver on the Gateway host**. The account must belong to the local CAAM
workspace. Codex, Gemini, terminal drivers, ACP, and Docker credential paths
cannot be selected for this execution path.

1. Configure the Gateway service for local CAAM execution, then restart it:

   ```dotenv
   CAAM_EXECUTION_MODE=local
   CAAM_LOCAL_WORKSPACE_ID=default
   ```

   Use another workspace ID if needed, but use that same ID when registering the
   account and creating an agent.

2. In a terminal on the Gateway host, using the same operating-system user as
   Gateway, create an isolated profile once and start Claude Code inside it:

   ```bash
   caam profile add claude work --auth-mode oauth
   caam exec claude work
   ```

   Inside Claude Code, complete `/login` for the intended account, then `/exit`.
   An existing isolated profile can be reused without creating it again.

3. Verify that isolated account:

   ```bash
   caam profile verify claude work --json
   ```

   This contacts the provider to check the selected credential. Gateway requires
   a successful result identifying the exact provider and profile with
   `source: "isolated"`, `method: "active"`, and `outcome: "accepted"`.

4. Open **Accounts**, enter the matching workspace ID, and use **Use an isolated
   Claude account**. Enter `work`, choose **Claude subscription**, and click
   **Register and verify**. For an existing isolated API-key profile, choose
   **Saved API key**. Keys and tokens stay in the profile's workspace files.

5. When creating an agent or configuring a pipeline agent task, choose the
   profile in **Agent account**. Selection sets its workspace, Claude provider,
   and SDK driver. The profile must be verified, unexpired, and out of cooldown.
   Gateway verifies it again when starting the session.

The selected account does not switch other sessions or the Gateway process's
credentials. An unavailable selected profile fails the operation unless a
pipeline task explicitly permits fallback accounts as described below. Gateway
never substitutes its default account. Checkpoints retain the account ID and
recovery verifies the same binding.

### Project instructions and settings

For selected accounts, the SDK uses `settingSources: []` to prevent filesystem
credential settings from overriding the selected profile. User, project, and
local settings, automatically loaded `CLAUDE.md` instructions, rules, skills,
and filesystem hooks are therefore not loaded. Supply the intended project
instructions through explicit context packs or the agent's `systemPrompt`.
Gateway's programmatic tool approval still applies. Sessions using Gateway
credentials retain their existing filesystem settings sources.

### Registering and selecting an account through the API

Use your normal administrative Gateway authentication for these requests.
Register metadata:

```http
POST /accounts/profiles
Content-Type: application/json

{
  "workspaceId": "default",
  "provider": "claude",
  "name": "work",
  "authMode": "oauth_browser",
  "credentialSource": "isolated"
}
```

Read the created profile ID from `data.id`, then verify it:

```http
POST /accounts/profiles/{profileId}/verify
```

The response contains the updated profile in `data.profile`. Registration by
itself leaves the profile unverified. An active cooldown remains in effect
after successful verification.

Pass that profile ID as `accountId` when creating the agent:

```http
POST /agents
Content-Type: application/json

{
  "workingDirectory": "/data/projects/example",
  "workspaceId": "default",
  "provider": "claude",
  "driver": "sdk",
  "accountId": "prof_your_profile_id"
}
```

Pipeline agent-task configuration accepts the same `accountId`. API responses,
agent configuration, and checkpoints contain the non-sensitive profile ID;
the resolved credential environment is private to the running driver.

### Optional fallback accounts for pipeline tasks

A pipeline `agent_task` can permit an ordered list of alternate accounts before
its prompt is sent. Keep the primary in `accountId` and list one to five other
profile IDs in `accountFailover.accountIds`:

```json
{
  "type": "agent_task",
  "config": {
    "prompt": "Review the project and report the highest-priority fixes.",
    "workingDirectory": "/data/projects/example",
    "workspaceId": "default",
    "provider": "claude",
    "driver": "sdk",
    "accountId": "prof_primary",
    "accountFailover": {
      "accountIds": ["prof_secondary", "prof_third"]
    },
    "waitForCompletion": true
  }
}
```

Every listed profile must exist, use the isolated source, and belong to the same
local workspace and Claude provider. IDs must be distinct, and two IDs cannot
refer to the same isolated CAAM profile name. Gateway checks the whole list
before starting an agent, even when the primary is available. A missing profile
or invalid scope fails the task; it is not treated as an unavailable account to
skip.

Gateway considers the primary first, then the alternatives in their configured
order, skipping accounts that are unverified, expired, or cooling down. It
rechecks the selected identity and availability before and after starting each
session, and the SDK path verifies the selected credential privately. A renamed
profile fails that identity check even if its replacement has been verified.
Selection does not activate a vault profile or change another session's login.

A private account-readiness failure can also advance to the next account when
Gateway has an explicit preflight receipt proving that the driver was never
asked to start that attempt. A matching error code alone is not enough. Profile
identity changes, cost-policy failures, and model-routing failures stop the task;
they are not treated as reasons to switch credentials. With model routing enabled,
Gateway checks the selected account before evaluating model candidates and reuses
the verified driver for those checks. Readiness failures do not by themselves
establish provider throttling or put an account into cooldown.

Each configured account is considered at most once per task invocation. The
alternatives share the task's timeout, and the general step retry policy cannot
multiply the account list. The identity pins, attempted-account budget, and
deadline survive a pause or restart; Resume does not reset them. Run history
shows the ordered attempts, selected
account and agent IDs, stable outcome codes, and whether dispatch began and
cleanup was confirmed.

Fallback applies only before prompt dispatch and requires the task to wait for
completion; `waitForCompletion: false` is incompatible. Once Gateway starts
sending the prompt, it does not replay the task on another account, including
after rate limits, timeouts, or uncertain delivery. Inspect any partial work
before deciding to start another run. Omitting `accountFailover` preserves the
single selected account's behavior.

## Adding a Vault Account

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
| Verified | Saved credentials passed verification and are available for selection | Select an isolated account for a new agent, or activate a vault account |
| Cooldown | Account is temporarily excluded from selection | Wait for the cooldown to end |
| Expired | Gateway has a past credential-expiry timestamp | Update the exact saved credential and verify again |
| Error | Verification or another account operation failed | Check the error and workspace configuration |

When a cooldown ends, Gateway restores a previously verified, unexpired account
to the available set on the next profile, pool, or readiness read. An elapsed
timer cannot verify an unlinked account or revive expired credentials.
Reverification preserves an active cooldown.

## Vault Account Rotation

Only vault profiles participate in activation and rotation pools. Isolated
profiles are selected when creating agents and do not change the global login.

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
running agent may retain its existing credentials. Gateway does not switch a
running agent's selected account or automatically replay its command with
another account.

### Cooldowns and rate-limit recovery

Setting a vault profile's cooldown writes it through CAAM before publishing it
in Gateway. An isolated profile's cooldown applies to Gateway session admission
and does not modify a same-named vault account. A manually configured duration
must be a whole number from 1 to 1440 minutes.

If an account-bound Claude SDK request fails with a structured provider
rate-limit error, Gateway records the failure and puts that exact isolated
profile into a 15-minute cooldown. A longer existing cooldown is preserved.
Warnings, retry notices, and rate-limit text in ordinary output do not trigger
this change. The failed command is not replayed and credentials are not
switched; inspect the failed task before deciding how to continue. Expired,
unverified, removed, or repointed profiles are not made ready by a late event.

The administrative endpoint
`POST /accounts/pools/{provider}/rate-limit?workspaceId={workspaceId}`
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
if it referenced that profile. It does not delete CAAM credentials or
revoke access at the provider. Use CAAM and the provider's account controls for
those operations. Past session data is retained.

Renaming a Gateway profile changes the name it refers to within its credential
source. It clears the profile's verification and active pointer; verify the new
saved name before using it. It does not rename the entry in CAAM.

## Security Considerations

Gateway stores account metadata; credential files remain in the selected
workspace's CAAM vault or isolated profile. Protect the workspace's filesystem,
container access, and provider accounts. Use the provider dashboard to monitor
usage, revoke access, or rotate a compromised key. Deleting Gateway metadata
does not perform those provider operations.

## Troubleshooting

### Verification fails

For a vault profile, run `caam validate <provider> <profile> --json` in the
configured workspace. For an isolated Claude profile, run
`caam profile verify claude <profile> --json`. Check that the exact name exists
in that source and contains the intended credential. Update or reauthenticate
that entry, then verify it in Gateway again. Logging in to a different profile
does not verify this one.

### CAAM is unavailable or the workspace is rejected

Check the configured execution mode, the local workspace binding, or the
workspace container's CAAM installation. Local execution accepts only
`CAAM_LOCAL_WORKSPACE_ID`; Docker execution requires a working matching
container. Isolated accounts selected for native Claude SDK agents require
local execution on the Gateway host. Restart Gateway after changing execution
configuration.

### Activation or rotation fails

Read the returned error. An account must be verified, unexpired, and out of
cooldown, and CAAM must confirm activation. Add and verify another account or
wait for its cooldown if no alternative is available. Check the provider's usage
dashboard when an activated account still cannot make requests.
