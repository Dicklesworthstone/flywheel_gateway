# Managing Agents

## Permanent CI and automation policy: DSR only

**Never use GitHub Actions for any purpose in this project.** This includes CI, tests, builds, releases, deployments, scheduled jobs, and other automation, on GitHub-hosted runners or self-hosted runners registered with Actions. Do not enable, dispatch, rerun, or wait for Actions, and do not treat Actions results as verification or release gates.

Use **DSR ([Dicklesworthstone/doodlestein_self_releaser](https://github.com/Dicklesworthstone/doodlestein_self_releaser))** directly on its configured hosts instead. DSR is the primary execution path, not a fallback after an Actions outage. If DSR configuration or capacity is missing, report or repair that path within the authorized scope; never fall back to Actions or change its budget to get work running.

Workflow YAML may be retained as input to local DSR/`act` execution where this project's existing rules allow it; that does not authorize execution by the GitHub Actions service. Preserve required checks, artifact/signing contracts, and unrelated instructions. This permanent policy supersedes any historical Actions, re-enable-after-billing, or Actions-first fallback guidance below.

Agents are AI assistants that execute coding tasks. This guide covers agent configuration and management.

## Agent Types

Flywheel Gateway supports multiple agent backends:

| Type | Description | Best For |
|------|-------------|----------|
| SDK | Direct API integration | Web-native workflows, structured events |
| ACP | JSON-RPC over stdio | IDE integration, multi-provider support |
| Tmux | Terminal-based | Visual debugging, power users |

## Viewing Agents

Navigate to **Fleet** to see all agents:

- **Name**: Agent identifier
- **Type**: Backend type (SDK, ACP, Tmux)
- **Status**: Current state
- **Sessions**: Active session count
- **Uptime**: Time since last restart

## Agent Lifecycle

```
Creating → Starting → Running → Stopping → Stopped
                ↓
              Error
```

| State | Description | Actions Available |
|-------|-------------|-------------------|
| Creating | Agent is being provisioned | Wait |
| Starting | Agent is initializing | Wait |
| Running | Agent is active | Stop, Restart |
| Stopping | Agent is shutting down | Wait |
| Stopped | Agent is inactive | Start, Delete |
| Error | Agent encountered an issue | Restart, View Logs |

## Agent Configuration

Each agent has configurable settings:

### General Settings

- **Name**: Display name for the agent
- **Description**: Brief description of purpose
- **Tags**: Labels for organization

### Execution Settings

- **Max Sessions**: Maximum concurrent sessions
- **Timeout**: Session timeout in seconds
- **Memory Limit**: Maximum memory usage

### Provider Settings

- **Primary Provider**: Default AI provider to use
- **Routing Candidates**: Preferred models considered before a new session starts
- **Model**: Specific model version

## Model Routing for New Sessions

Routing selects a model before an agent starts. It is **opt-in**: enable **Use routing for new sessions** in the agent creation or pipeline agent-task form, or send `routing.enabled: true` to `POST /agents`. Omitting `routing`, or setting `enabled` to `false`, keeps ordinary agent creation behavior.

### Configure a policy

The routing and agent creation endpoints require administrator access. The following paths are relative to the gateway API; the dashboard uses its `/api` proxy.

Create a policy with `POST /routing/policies`:

```json
{
  "name": "Workspace coding",
  "priority": 10,
  "match": {
    "workspaceId": "my-workspace",
    "taskType": "coding"
  },
  "route": {
    "preferred": [
      { "provider": "anthropic", "model": "YOUR_CLAUDE_MODEL_ID" }
    ]
  }
}
```

Replace `YOUR_CLAUDE_MODEL_ID` with a model supported by your account and backend. When cost controls require accounting, that model also needs a configured rate card.

Enabled policies match by workspace, task type, and optional agent tags. Lower priority numbers run first; the first matching policy supplies candidates in their declared order. Candidates with zero weight, unknown required cost or latency estimates, conflicting pins, active cooldowns, or unavailable backends are skipped. If a matching policy has no eligible candidate, creation fails with `MODEL_ROUTING_UNAVAILABLE` (HTTP 409). It does not silently use a default model. If no policy matches, the gateway checks the normal default selection against the same backend and admission requirements.

### Start an opted-in agent

Send this body to `POST /agents`:

```json
{
  "workingDirectory": "/path/to/project",
  "workspaceId": "my-workspace",
  "routing": {
    "enabled": true,
    "taskType": "coding",
    "agentTags": { "team": "platform" }
  }
}
```

Use the same workspace and task values as your policy. For direct agent creation, an omitted `workspaceId` defaults to `workingDirectory`. Pipeline tasks use their configured workspace, then the run's workspace, then the working directory. Task type and tags come from the creation request; preview requests do not configure later execution.

Omit `provider`, `model`, and `driver` to allow policy selection. Any of these fields explicitly included in the creation request becomes a **pin**. For example, `"driver": "sdk"` requires SDK execution; an unavailable SDK backend causes failure instead of a backend substitution. A model-only pin also pins its resolved provider, which defaults to `claude`. In the dashboard, leave the selectors on **Auto via policy** and leave **Pin model** unchecked unless you want those constraints.

### Supported execution backends

Routing policies use vendor names such as `anthropic`; agent creation uses runtime provider names such as `claude`. Current production routing can enforce Anthropic/Claude model selection through these drivers:

| Driver | New-session routing | With cost controls requiring usage accounting |
|--------|---------------------|----------------------------------------------|
| `sdk` | Supported | Supported with a known model rate card |
| `acp` | Supported | Excluded: usage accounting is not advertised |
| `tmux` | Supported for the configured Claude binary | Excluded: usage accounting is not advertised |
| `ntm` | Excluded: adopting a pane does not apply a model selection | Excluded |
| `mock` | Excluded from production routing | Excluded |

OpenAI/Codex and Google/Gemini candidates are currently excluded because the available adapters cannot enforce the routed model. Backend availability checks do not guarantee remote account access or model availability. Provider errors after execution starts are returned normally; routing does not retry a prompt or migrate a live session.

### Costs and decision history

Workspace budgets, caps, and throttling remain authoritative. Candidate checks do not reserve budget repeatedly. The gateway performs cost admission once for the selected candidate before spawning. A cost policy may adjust the effective model only if it still satisfies the original routing policy and explicit pins. Policy edits during admission can reject the request; submit a new creation request after reviewing the updated policy.

Successful creation returns the actual `provider`, `model`, `driver`, and `routingDecisionId` in `data`. Inspect `GET /routing/decisions?agentId=AGENT_ID&purpose=execution` for the durable trace. Its top-level `provider` and `model` describe the original recommendation; `effective` records the admitted configuration. Status distinguishes `selected`, `admitted`, `spawned`, `failed`, and `no_eligible_model`. Policy versions are available at `GET /routing/policies/POLICY_ID/versions`.

**Preview model routing** in Settings and `POST /routing/evaluate` produce preview decisions only. They do not start agents or change live cooldowns. New-session routing is not invoked when sending messages, restoring checkpoints, creating recovery replacements, or rotating context, and it does not replay prior work.

## Restarting Agents

To restart an agent:

1. Navigate to the agent detail page
2. Click **Restart**
3. Wait for the agent to return to "Running" status

Restarts preserve:
- Agent configuration
- Session history
- Linked accounts

Restarts reset:
- Current session state
- In-memory caches
- WebSocket connections

## Agent Logs

View agent logs for debugging:

1. Click the agent name in Fleet
2. Select the **Logs** tab
3. Use filters to narrow results:
   - **Level**: debug, info, warn, error
   - **Time Range**: Last hour, day, week
   - **Search**: Text search in log messages

## Best Practices

### Naming Conventions

Use descriptive names that indicate purpose:

- `code-reviewer` - Reviews pull requests
- `bug-fixer` - Fixes reported bugs
- `test-writer` - Generates test cases

### Resource Management

- Set appropriate memory limits to prevent runaway usage
- Configure timeouts to avoid stuck sessions
- Use max sessions to prevent overload

### Monitoring

- Check agent health regularly via Fleet dashboard
- Set up alerts for error states
- Review logs when performance degrades
