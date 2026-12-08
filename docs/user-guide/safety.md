# Workspace Emergency Stop

Use **Destructive Command Guard → Workspace emergency stop** to stop new managed agent activity for a specific workspace and request interruption of its agents. Choose the actual workspace in the selector. The list includes workspaces from live agents, saved agent inventory, and saved guardrail configuration; it does not silently target a workspace named `default`.

## Stop a workspace

1. Select the workspace and wait for its saved stop status to load.
2. Click **Emergency Stop**.
3. Read the individual interruption receipts. An active workspace stop does not establish that every provider has finished stopping its current work.

The gateway saves the stop before requesting interruption. New agent creation, prompt dispatch, and resume requests for that workspace fail with `WORKSPACE_EMERGENCY_STOP` (HTTP 409). Requests that were waiting for admission when the stop occurred also fail, even if an operator clears the stop before they finish waiting. A backend that finishes starting during the stop is terminated instead of being published as ready. If termination cannot be confirmed, its owned session remains visible with admission closed for operator cleanup.

Before requesting any interruption, the gateway closes admission for every matching agent it currently owns. SDK, ACP, tmux, and NTM agents use the same managed lifecycle controls. Agents in other workspaces continue normally.

## Understand interruption receipts

| Receipt | Meaning | Next action |
| --- | --- | --- |
| `paused` | The owning driver's interrupt operation completed, and the agent remains paused. | Review the agent's completed effects before resuming. |
| `unconfirmed`, with `pending: true` on the attempt | The driver's interrupt has not settled. Admission remains closed. | The dashboard refreshes the receipt while it is pending. Inspect the provider if it does not settle. |
| `unconfirmed`, with an error | The gateway could not confirm interruption, for example because a competing recovery owns the agent or a provider refused cancellation. | Inspect the error and agent, then use **Retry interruptions** when appropriate. |

The stop endpoint waits up to one second for driver interruptions, then returns HTTP 202 with the persisted pending receipts. This bounds the HTTP wait; it does not cancel the underlying interrupt, release the recovery lease, or claim that the agent has stopped. A completed interrupt later updates the receipt for that stop. Results from an older stop cannot overwrite a newer stop's receipt.

An empty receipt list means that this gateway owned no matching live agents when the stop was requested. Saved inventory describes past sessions; it is not evidence that the gateway currently controls their processes.

## Clear and resume deliberately

Click **Clear Emergency Stop** after reviewing the situation. Clearing the workspace stop allows new explicit work to be admitted. It does not resume paused agents or replay any interrupted prompt.

Resume each agent explicitly through the agent controls or `POST /agents/AGENT_ID/resume`. Resume requires an idle owning driver and no pending recovery operation. While a driver is still interrupting, resume returns a recovery conflict and leaves admission closed. An agent whose cancellation failed may require termination or checkpoint recovery before it is safe to resume.

The stop survives gateway restarts. It is stored independently of editable guardrail rules: disabling normal safety checks, toggling categories, or removing the displayed Emergency Stop rules does not clear it. Clearing preserves the workspace's ordinary safety configuration and keeps the previous stop generation and receipt available for inspection.

## API

These paths are relative to the gateway API. The dashboard uses its `/api` proxy. Use the gateway's administrator authentication when authentication is enabled. The server derives the actor from authenticated identity; a client-supplied actor name does not grant authority.

| Method and path | Result |
| --- | --- |
| `GET /safety/workspaces` | Available workspace IDs, live and saved agent counts, and each saved emergency stop. |
| `GET /safety/emergency-stop?workspaceId=WORKSPACE_ID` | The durable stop state and latest interruption receipts. |
| `POST /safety/emergency-stop` | Activate the stop, close local admission, request interruption, and return settled or pending receipts. |
| `DELETE /safety/emergency-stop?workspaceId=WORKSPACE_ID` | Clear workspace admission without resuming agents. |
| `GET /safety/stats?workspaceId=WORKSPACE_ID` | Existing guardrail telemetry plus the durable emergency stop state. |

The stop, clear, and status operations require an explicit nonempty workspace ID. For direct agent creation, the agent's workspace is its configured `workspaceId`, or its `workingDirectory` when no workspace ID was supplied. Use that exact value, URL-encoded in query parameters.

Example activation body:

```json
{
  "workspaceId": "my-workspace",
  "reason": "Review unexpected provider activity"
}
```

The response's `data.active` describes admission. `data.interruption.pending` and `data.interruption.agents` describe the interruption attempt separately. HTTP 200 can include unconfirmed interruption errors; inspect the receipts instead of treating the status code as proof that every agent stopped. If a network error prevents a response, read the saved status before assuming activation or clearing failed.

## Scope

Interruption targets the live agents owned by the gateway that receives the stop. Gateways sharing the same SQLite database read the durable stop at managed execution boundaries, so their subsequent creation, prompt, and resume requests also fail. The endpoint does not send remote process-control requests to another gateway, and it cannot stop commands launched outside managed agent control. Already completed file changes, tool calls, and remote effects are not undone.

Demo mode exposes no real workspace stop controls. The dashboard retains the last confirmed state on a failed request, displays the error, and prevents stale responses for a previously selected workspace from replacing the current workspace's status.
