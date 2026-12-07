# Working with Sessions

Sessions represent individual agent task executions. This guide covers the session lifecycle and how to work with session outputs.

## Session Lifecycle

```
Created → Queued → Running → Completed/Failed/Cancelled
```

| State | Description |
|-------|-------------|
| Created | Session created, waiting to start |
| Queued | Session waiting for available agent |
| Running | Agent is executing the task |
| Completed | Task finished successfully |
| Failed | Task encountered an error |
| Cancelled | Session was manually stopped |

## Creating a Session

### From Dashboard

1. Navigate to **Sessions**
2. Click **New Session**
3. Fill in the form:
   - **Agent**: Select the agent to use
   - **Task**: Describe what you want done
   - **Repository**: (Optional) Target repository
   - **Branch**: (Optional) Git branch
4. Click **Start**

### From API

```bash
curl -X POST https://api.flywheel.example.com/api/sessions \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "agentId": "agent_abc123",
    "task": "Fix the authentication bug in login.ts",
    "repository": "owner/repo",
    "branch": "main"
  }'
```

## Viewing Session Output

The session detail page shows real-time output:

### Output Panel

- **Live streaming** via WebSocket
- **Syntax highlighting** for code blocks
- **Search** within output (Ctrl+F)
- **Copy** individual sections

### Metrics Panel

| Metric | Description |
|--------|-------------|
| Duration | Total execution time |
| Tokens | Input + output token count |
| Cost | Estimated cost in USD |
| Tool Calls | Number of tool invocations |

### Events Timeline

View structured events:

- `tool_call` - Agent invoked a tool
- `tool_result` - Tool returned a result
- `text_delta` - Agent output text
- `error` - An error occurred

## Session Controls

| Action | Description | When Available |
|--------|-------------|----------------|
| Pause | Temporarily halt execution | Running |
| Resume | Continue after pause | Paused |
| Stop | Terminate the session | Running, Paused |
| Retry | Re-run with same parameters | Failed |
| Delete | Remove session record | Any final state |

## Working with Checkpoints

Checkpoints capture session state at specific points:

### Automatic Checkpoints

For drivers that expose restorable conversation and tool state, the gateway can
create checkpoints on a time interval, after a number of accepted messages, or
after a number of newly consumed tokens. The defaults are five minutes, 50
messages, and 10,000 new tokens, with a 30-second cooldown. Token thresholds use
the driver's cumulative usage and reset their baseline after each checkpoint;
repeated usage reports do not count the same work again.

Configure a live session with `POST /sessions/:sessionId/checkpoints/auto`:

```json
{
  "enabled": true,
  "intervalMinutes": 5,
  "messageCountThreshold": 50,
  "tokenThreshold": 10000,
  "cooldownSeconds": 30,
  "compressAutoCheckpoints": true
}
```

Set an individual threshold or interval to zero to disable that trigger. A
threshold reached during cooldown is checked again when the cooldown ends,
without requiring another prompt. Concurrent triggers share one capture.

`GET /sessions/:sessionId/checkpoints/auto` reports the active state, saved
configuration, and checkpoint progress. `DELETE` at that URL persistently
disables automatic capture; sending another message does not enable it again.
Use `POST` with `{"enabled":true}` to re-enable it. Policies and their progress
are stored in SQLite and reloaded when the managed session is recovered.

Include `"triggerNow": true` to request an explicit checkpoint immediately.
Automatic capture requires a real driver checkpoint and does not substitute an
output-only transcript when the driver cannot provide restorable state. If the
checkpoint is created but recording scheduler progress fails, the result keeps
`created: true` and the checkpoint ID and includes a `warning`; the checkpoint
can still be restored.

### Restoring from Checkpoint

Native SDK failures also create a recovery checkpoint when the owning driver
can capture its conversation, tool state, and usage. This includes asynchronous
failures after Send has been acknowledged, even when the ordinary automatic
checkpoint thresholds have not been reached. The gateway saves that snapshot
before releasing the failed runtime. Capture failures leave the original error
and cleanup behavior intact; they do not produce a recovery receipt.

The agent detail response and lifecycle failure details include
`recoveryCheckpointId` when persistence succeeds. Pipeline task results retain
the same ID in `error.details.agentAttempts`, including when process cleanup
could not be confirmed. A saved checkpoint does not prove that the failed task
made no changes or that its source has stopped. Review completed tool effects
and any unresolved cleanup before continuing.

The snapshot retains the source workspace, provider, model, and selected account
binding. Restore imports saved reference state into an idle or paused session;
it does not resend the failed prompt. Native portable history retains the first
message and the most recent tail, up to 100 messages, rather than the complete
provider transcript of an arbitrarily long session.

1. Open session detail
2. Click **Checkpoints** tab
3. Select the checkpoint to restore
4. Click **Restore**

This creates a new session from that checkpoint.

## Session Search

Find sessions using filters:

| Filter | Description | Example |
|--------|-------------|---------|
| Status | Session state | `status:completed` |
| Agent | Agent name or ID | `agent:code-reviewer` |
| Date | Date range | `after:2026-01-01` |
| Task | Text in task description | `fix authentication` |

## Exporting Session Data

Export session data for analysis:

1. Open session detail
2. Click **Export** dropdown
3. Select format:
   - **JSON**: Full session data
   - **Markdown**: Formatted transcript
   - **CSV**: Metrics only

## Best Practices

### Task Descriptions

Write clear, specific task descriptions:

**Good**:
> Fix the authentication bug in src/auth/login.ts where users can't log in with valid credentials. The error appears in the console as "Invalid token format".

**Poor**:
> Fix the login bug

### Repository Context

Provide repository context when relevant:

- Link to the repository
- Specify the branch
- Reference related issues or PRs

### Monitoring Long Sessions

For sessions longer than a few minutes:

1. Check progress via the output panel
2. Use checkpoints for recovery
3. Set appropriate timeouts
4. Consider breaking into smaller tasks
