# Agent Mail integration

The authenticated `/mail` API connects Gateway clients to an Agent Mail MCP
server. Project identities, messages, inboxes, and file reservations are read
from that server. Gateway uses the native tool names and snake_case arguments.
The mail routes require Gateway administrator access as well as any identity
credentials required by the Agent Mail server.

## Connect a server

For an existing Streamable HTTP MCP server, configure its actual MCP endpoint:

```bash
AGENT_MAIL_MCP_URL=https://mail.example.test/mcp/
AGENT_MAIL_MCP_TOKEN=your-server-bearer-token
```

For a subprocess server, set `AGENT_MAIL_MCP_COMMAND` to the installed executable
and `AGENT_MAIL_MCP_ARGS` to a JSON array of its arguments. Use the server's stdio
mode. Configure exactly one of the URL and subprocess command. The optional
`AGENT_MAIL_TOOL_PREFIX` is for servers that deliberately rename their tools;
native servers use no prefix.

`AGENT_MAIL_MCP_ENABLED=true` alone is insufficient. Gateway requires an explicit
URL or command and arguments; it does not guess an executable or a server mode.
Set `AGENT_MAIL_MCP_ARGS=[]` explicitly if your subprocess needs no arguments.
Missing or invalid transport configuration is reported clearly and does not
advertise the Agent Mail capability as available. The unused legacy
`AGENTMAIL_URL` variable does not enable an MCP transport.

For the Python server, a configured interpreter can run
`["-m", "mcp_agent_mail.cli", "serve-stdio"]`; use an interpreter environment in
which Agent Mail is installed. The Python `serve-http` command starts an HTTP
server and is not a stdio command. Point `AGENT_MAIL_MCP_URL` at its MCP endpoint
instead. Arguments vary between server implementations, so specify the command
and argument array for the server you installed.

`GET /mail/health` checks the actual MCP connection. A missing configuration,
failed handshake, malformed response, or unavailable server returns an error.
The Gateway does not replace unavailable inboxes or reservation lists with empty
success responses.

## Register project and agent identities

Ensure the project with `POST /mail/projects`:

```json
{ "human_key": "/absolute/path/to/project" }
```

Register an agent with `POST /mail/agents`:

```json
{
  "project_key": "/absolute/path/to/project",
  "program": "flywheel-gateway",
  "model": "your-agent-model",
  "name": "BlueLake",
  "task_description": "Implement pipeline recovery"
}
```

Keep any returned project or registration credentials. Agent Mail identities are
server identities; a Gateway agent ID is not automatically a registered mail
identity. `GET /mail/agents?project_key=...` reads the server's project directory.
`POST /mail/sessions` combines project creation and agent registration, using
`human_key` plus the registration fields.

## Send, read, and acknowledge messages

Send with `POST /mail/messages`:

```json
{
  "project_key": "/absolute/path/to/project",
  "sender_name": "BlueLake",
  "to": ["RedStone"],
  "subject": "Pipeline recovery is ready for review",
  "body_md": "The durable delivery implementation is ready. Please review it.",
  "importance": "normal",
  "ack_required": true
}
```

Supply `sender_token` when the server requires sender credentials. Message IDs
are positive integers. Send and reply responses preserve the server's delivery
receipts, including redacted receipts and recipient-specific outcomes. A partial
delivery returns HTTP 207; inspect the outcomes instead of treating every
recipient as delivered. Messages do not have a native TTL argument.

| Operation | Endpoint and required identity |
| --- | --- |
| Fetch inbox | `GET /mail/messages/inbox?project_key=...&agent_name=...` |
| Read one message | `GET /mail/messages/:messageId?project_key=...&agent=...` |
| Reply | `POST /mail/messages/:messageId/reply` with `project_key`, `sender_name`, and `body_md` |
| Mark read | `POST /mail/messages/:messageId/read` with `project_key` and `agent_name` |
| Acknowledge | `POST /mail/messages/:messageId/acknowledge` with `project_key` and `agent_name` |
| Search | `GET /mail/messages/search?project_key=...&query=...` |

Inbox filters include `limit`, `since_ts`, `urgent_only`, `unread_only`, and
`include_bodies`. Boolean query values accept `true`, `false`, `1`, and `0`.
For reads requiring an agent's registration token, send it in the
`X-Agent-Mail-Registration-Token` header. Do not put that token in a URL.
State-changing JSON requests accept `registration_token` where supported.

The Gateway does not queue or automatically replay failed messages. A failure
after a remote call begins may mean the message committed but its response was
lost. Inspect the server's inbox or receipt before repeating it. An
`idempotency_key` only provides the guarantees implemented by the connected
server; the Gateway does not invent a local delivery guarantee.
The current Rust server supports idempotency keys and optional reply overrides
such as `importance` and `ack_required`; those fields are not accepted by the
Python server's corresponding tool signatures. Gateway passes supplied fields
unchanged. It does not retry a rejected request after dropping an idempotency
key or another unsupported option. Omit optional extensions unless your server
supports them.

## Reserve and release files

Create reservations with `POST /mail/reservations`:

```json
{
  "project_key": "/absolute/path/to/project",
  "agent_name": "BlueLake",
  "paths": ["src/pipelines/**"],
  "ttl_seconds": 1800,
  "exclusive": true,
  "reason": "Implement durable pipeline delivery"
}
```

The response includes the server's `granted` leases and `conflicts` together.
Reservations are advisory: examine both arrays before proceeding. A conflict
does not imply that the server granted nothing.

`GET /mail/reservations?project_key=...` reads the current server resource, so
reservations created by other Gateway instances or CLI agents are visible.
`GET /mail/reservations/conflicts` accepts `project_key`, `agent_name`, repeated
`path` parameters, and optional `exclusive`. It returns an advisory check over
current server leases, including leases whose owner is unavailable.

Release one lease with
`DELETE /mail/reservations/:reservationId?project_key=...&agent_name=...`, supplying
the registration-token header when needed. This calls the server and returns
its actual released count. It does not remove only a local cache entry.

For bulk release, use `POST /mail/reservations/release` with `project_key`,
`agent_name`, and `file_reservation_ids`. Use `POST /mail/reservations/renew` to
extend leases. These operations report the server's actual result.

## Updating an older client

Use `project_key`, `sender_name` or `agent_name`, recipient arrays, `body_md`, and
numeric message/reservation IDs. The former prefixed tool names, camelCase
identity fields, single-string recipient, and synthetic success shapes do not
match native Agent Mail. Read the returned envelope's `data` field and preserve
partial and redacted receipt semantics.
