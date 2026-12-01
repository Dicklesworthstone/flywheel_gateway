# Building and using context packs

Use **Agents → select an agent → Prepare context for the next prompt** to gather
project context for that agent's next prompt. A pack combines the project's bead triage, relevant
Collective Memory rules, CASS search results, and the agent's recent history.
It uses the selected agent's actual working directory and model.

## Build, review, attach, and send

1. Select an idle, unpaused managed agent and write its next instruction in the
   prompt box. Open **Build a context pack** and optionally enter a different task description, a
   search query, and a token budget. An empty task description uses the prompt
   draft for retrieval.
2. Choose **Build and preview**. The Gateway saves the complete rendered pack before
   returning it. Building a pack does not send a prompt or start agent work.
3. Review the workspace, model, estimated token usage, expiry, source results,
   truncation notices, and full rendered text. A missing tool or failed source is
   shown explicitly; it is not presented as a successful search with no results.
4. Choose **Attach to next prompt**, then send your instruction using the normal
   agent prompt control. You can detach the pack without discarding the prompt.

The dashboard sends the saved pack's ID. The Gateway loads and validates the
stored content, combines it with the current instruction, and sends it through
the normal driver, cost-admission, and checkpoint path. Editing the preview in
a browser request cannot replace the saved pack's contents.

The **Saved context packs** selector lets you review earlier packs. A successful
send clears its attachment and the submitted prompt. A rejected send keeps the
attachment and draft so you can inspect the error and rebuild if necessary.
Demo mode does not build, load, or send live packs.

## Freshness and capacity

A saved pack expires after 30 minutes. Its binding records the owning agent
instance, workspace, working directory, provider, model, context capacity, and
conversation state. The Gateway checks that binding again immediately before
calling the driver, including after waiting for cost admission.

Build a fresh pack after the agent sends another prompt, changes configuration,
compacts or rotates its context, or recovers under a new owner. An attempted
driver send also invalidates previous pack attachments because a transport
failure cannot prove that the provider did not receive the prompt. Packs remain
available for review after a Gateway restart, but they cannot be attached to a
newly recovered session without rebuilding.

The requested token budget is capped by the smaller of the agent's configured
context window and the known model limit, then by the space remaining in that
window. Before sending, the Gateway checks existing active
context, the estimated size of the entire composed prompt, and the response
reserve together. If these exceed the window, reduce the pack or compact the
agent. This is an estimate, not a provider tokenizer guarantee.

The agent-spawn `maxTokens` setting is the session's context window budget; it
does not set the length of each response. Existing health checks and compaction
use that same session budget. The SDK's output-token limit is configured
separately by its driver. The `maxTokens` field on a context-pack build request
only limits that pack's budget within the session's available capacity.

Attachment requires a driver that can report active context usage or provide a
live conversation snapshot from which the Gateway can estimate usage. Drivers
without either capability can still build and review packs; attachment fails with
`CONTEXT_PACK_UNSUPPORTED`. Lifetime billed token totals are not substituted for
the active context window.

## API access

The `sessionId` in these endpoints is the managed agent's ID. Builds require an
idle, unpaused live owner with no pipeline or job holding its next prompt;
saved-pack reads remain available after the owner ends.

| Operation | Endpoint |
| --- | --- |
| Build and save a pack | `POST /sessions/:sessionId/context/build` |
| List saved pack summaries | `GET /sessions/:sessionId/context/packs` |
| Read a saved pack and rendered preview | `GET /sessions/:sessionId/context/packs/:packId` |
| Attach it to an explicit user prompt | `POST /agents/:agentId/send` |

Example build body:

```json
{
  "taskContext": "Implement the highest-priority ready task",
  "searchQuery": "pipeline failure recovery",
  "maxTokens": 12000
}
```

The created resource includes `id`, `rendered`, `renderedTokens`, `digest`,
`expiresAt`, `binding`, and `metadata.sources`. Its `Location` identifies the saved
pack detail endpoint. Source statuses distinguish `available`, `empty`,
`unavailable`, `error`, and `disabled`.

Build returns HTTP 201. A successful send returns HTTP 202 with the message
receipt, `contextPackId`, and `contextPackDigest`. The receipt confirms that the
driver accepted the prompt; follow the agent's output for its eventual result.

Example explicit send body:

```json
{
  "type": "user",
  "content": "Implement the selected task and report the result.",
  "contextPackId": "the-id-returned-by-the-build"
}
```

`CONTEXT_PACK_STALE`, `CONTEXT_PACK_EXPIRED`, `CONTEXT_PACK_TOO_LARGE`, and
`CONTEXT_PACK_UNSUPPORTED` reject admission before a driver send. Inspect the
returned error instead of automatically retrying the same attachment. A pack
from another agent cannot be attached, even if both agents use the same project.
