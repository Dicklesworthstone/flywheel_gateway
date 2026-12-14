# Flywheel Gateway

**SDK-first multi-agent orchestration platform** for managing AI coding agents at scale.

[![License: MIT](https://img.shields.io/badge/License-MIT%2BOpenAI%2FAnthropic%20Rider-blue.svg)](LICENSE)

## Overview

Flywheel Gateway provides infrastructure for orchestrating multiple AI coding agents (Claude, Codex, Gemini) with:

- **BYOA (Bring Your Own Account)** - Use your own API keys with automatic rotation and failover
- **Real-time Dashboard** - Monitor agent sessions, outputs, and health via WebSocket
- **DCG (Destructive Command Guard)** - Prevent dangerous operations before they execute
- **Fleet Management** - Coordinate agents across multiple repositories
- **Cross-Agent Search** - Learn from past agent sessions via CASS indexing

## Quick Start

### Prerequisites

- [Bun](https://bun.sh) 1.3+
- Node.js 20+ (for some tooling)

### Installation

```bash
# Clone the repository
git clone https://github.com/Dicklesworthstone/flywheel_gateway.git
cd flywheel_gateway

# Install dependencies
bun install

# Initialize the database
bun db:migrate

# Start development servers
bun dev
```

The gateway API will be available at `http://localhost:3000` and the web dashboard at `http://localhost:5173`.

### Environment Variables

Create a `.env` file in the root directory:

```bash
# Database (SQLite for development)
DATABASE_URL="file:./data/gateway.db"

# Authentication
JWT_SECRET="your-secret-key-at-least-32-chars"

# Optional: External services
ANTHROPIC_API_KEY=""
OPENAI_API_KEY=""
GOOGLE_AI_API_KEY=""
```

### ACP agent execution

The ACP driver launches an actual [ACP v1](https://agentclientprotocol.com/protocol/v1/initialization) adapter over JSON-RPC on stdio. The default adapter is [Claude Agent ACP](https://github.com/agentclientprotocol/claude-agent-acp). Install it and configure its authentication before selecting the driver:

```bash
bun install --global @agentclientprotocol/claude-agent-acp

# Add to the gateway environment after configuring adapter authentication
AGENT_DRIVER=acp
FLYWHEEL_ACP_BINARY=claude-agent-acp
```

The binary must be an ACP adapter; a normal `claude --print` command is not compatible. `FLYWHEEL_ACP_BINARY` may also be an absolute executable path. This single-adapter setting selects Claude.

To run multiple providers, set `FLYWHEEL_ACP_ADAPTERS` to a JSON object with a trusted adapter configuration for each provider you want to enable. For example, replace these executable paths with installed ACP adapters:

```bash
FLYWHEEL_ACP_ADAPTERS='{
  "claude": {"binary": "claude-agent-acp"},
  "codex": {
    "binary": "/absolute/path/to/your-codex-acp-adapter",
    "args": [],
    "rpcTimeoutMs": 30000
  },
  "gemini": {
    "binary": "/absolute/path/to/your-gemini-acp-adapter",
    "args": []
  }
}'
```

The map replaces the single-adapter setting; only its listed providers are available through ACP. The gateway keeps a separate adapter instance for each provider, so REST agent creation, pipelines, and model routing use the selected provider's process and model. Use `provider: "codex"` or `provider: "gemini"` with `driver: "acp"` and an exact model ID supported by that adapter. Package callers using `getDriver("acp")` without a provider receive the first configured provider in the fixed order Claude, Codex, Gemini; calls with an explicit provider always use that provider.

Each adapter accepts `binary`, optional `args` (a JSON string array), `env` (string environment overrides), `authMethodId` (an explicitly advertised ACP authentication method), `accountIsolation` (a boolean, disabled by default), and positive integer `rpcTimeoutMs`, `promptTimeoutMs`, and `cancellationTimeoutMs`. Arguments pass literally to the executable; they are not parsed as shell commands. The configuration comes from the gateway's environment, never from an agent creation request. Invalid JSON, unknown providers or fields, and invalid values fail configuration before drivers are registered. Restart the gateway after changing the map so active sessions keep their original backend and credentials. Applications using the driver package directly can configure the same process options through `createAcpDriver`.

Create agents with an absolute workspace directory and the exact model ID advertised by the adapter's model configuration option. Session creation fails if the model cannot be selected and confirmed. The health probe negotiates the protocol without creating a conversation or sending a paid prompt.

Text, thoughts, tool activity, file-operation metadata, and available active-context measurements stream through the existing agent events. Cancellation uses `session/cancel` and waits for the active prompt to settle. Explicit adapter permission requests enter the gateway's durable approval queue; a decision grants only one execution, and cancellation invalidates pending permission. The adapter owns execution of its tools and decides when to request permission, so its own tool policy must also be configured appropriately. Unsupported client filesystem and terminal RPCs are rejected.

To use a selected CAAM account, explicitly enable `accountIsolation: true` for that provider's adapter. Enable this only for an adapter that uses existing credentials exclusively from its child process environment and respects the isolated home/configuration paths. For example:

```json
{
  "codex": {
    "binary": "/absolute/path/to/your-codex-acp-adapter",
    "accountIsolation": true
  }
}
```

Register and verify the isolated profile in the gateway's configured local CAAM workspace, then select it in New Session or pass its `accountId`, matching `workspaceId` and `provider`, and an exact adapter-supported `model` when creating an agent. A selected Codex or Gemini account defaults to ACP; a selected Claude account retains the native SDK default and can explicitly use `driver: "acp"`. Each provider needs its own opt-in. Adapters without the opt-in remain available for unbound sessions.

The gateway verifies the exact selected profile for the health probe and again immediately before spawning the session. Each child receives that profile's private environment, with ambient and configured provider credentials and home/configuration overrides removed before CAAM's values are applied. Other launch settings remain available. Resolved credentials stay out of agent configuration, database records, checkpoints, and ACP request payloads. A different account's healthy session cannot authorize the selected account, and a failed account never falls back to ambient credentials or another provider. This path does not globally activate or rotate CAAM profiles. `accountIsolation` cannot be combined with `authMethodId`: isolated adapters must use their existing profile credentials without starting an authentication flow. Direct package callers enable this contract through `resolveAccountEnvironment` and must provide equivalent exact-profile verification.

ACP does not provide portable checkpoint rewind or reliable billable input/output token accounting in this implementation. Those capabilities remain disabled for both bound and unbound sessions, including for budget-based driver selection. A configured `systemPrompt` is sent once as operator-provided user context because ACP has no standard system-message override.

## Architecture

```
flywheel_gateway/
├── apps/
│   ├── gateway/          # Hono API server + WebSocket
│   └── web/              # React dashboard
├── packages/
│   ├── shared/           # Shared types and utilities
│   ├── flywheel-clients/ # SDK clients (CASS, CM)
│   └── test-utils/       # Testing utilities
├── tests/
│   ├── e2e/              # Playwright E2E tests
│   ├── contract/         # API schema validation
│   └── load/             # k6 load tests
└── docs/                 # Documentation
```

### Tech Stack

| Layer | Technology |
|-------|------------|
| Runtime | Bun 1.3+ |
| Backend | Hono 4.11+, Drizzle ORM, bun:sqlite |
| Frontend | React 19, Vite 7, TanStack Router/Query |
| Testing | Bun test, Playwright, k6 |
| Tooling | TypeScript 5.9+, Biome 2.0+ |

## Development

```bash
# Run all apps in development mode
bun dev

# Run tests
bun run test

# Run E2E tests
bun test:e2e

# Lint and format
bun lint:fix
bun format

# Type checking
bun typecheck

# Database operations
bun db:generate    # Generate migrations
bun db:migrate     # Apply migrations
bun db:studio      # Open Drizzle Studio
```

## API Overview

The gateway exposes a RESTful API with WebSocket support for real-time updates.

### Key Endpoints

| Endpoint | Description |
|----------|-------------|
| `GET /health` | Health check with version and uptime |
| `GET /api/agents` | List all agents |
| `POST /api/agents` | Create a new agent |
| `GET /api/sessions` | List sessions |
| `WS /ws` | WebSocket for real-time updates |

See [API Documentation](docs/api/) for the complete OpenAPI specification.

## Features

### BYOA (Bring Your Own Account)

Link your own AI provider accounts for direct billing and control:

1. Navigate to **Accounts** in the dashboard
2. Click **Add Account** and select a provider
3. Complete OAuth or paste your API key
4. The gateway handles rotation and failover automatically

### DCG (Destructive Command Guard)

DCG is a pre-execution safety layer that blocks dangerous commands:

- Git destructive ops (`reset --hard`, `push --force`)
- Filesystem ops (`rm -rf` outside safe directories)
- Database ops (`DROP`, `TRUNCATE`, `DELETE` without WHERE)

Commands are blocked before execution with clear explanations.

### Fleet Management

Coordinate agents across multiple repositories:

```bash
ru sync              # Sync all repos in fleet
ru status            # View fleet status
ru agent-sweep       # Run automated maintenance
```

### Beads across projects

Use **Project** on the Beads page to select a registered fleet checkout. The
checkout must be cloned locally and contain a `.beads` directory. Board views,
triage, task changes, dependencies, and sync all use the selected project. The
selection is retained for the current browser tab; switching projects closes
the previous project's dialogs and clears its selected task.

The Beads API requires administrator access when authentication is enabled.
Get eligible repository IDs from `GET /beads/projects`, then include
`repositoryId` on Beads requests:

| Method | Endpoint | Purpose |
|--------|----------|---------|
| `GET` | `/beads/projects` | List available fleet projects |
| `GET` | `/beads?repositoryId=<id>` | List tasks in the selected project |
| `GET` | `/beads/triage?repositoryId=<id>` | Triage the selected project's tasks |
| `POST` | `/beads/<bead-id>/claim?repositoryId=<id>` | Claim a task in that project |
| `POST` | `/beads/sync?repositoryId=<id>` | Sync that project's Beads data |

The gateway resolves the ID through its trusted fleet registry on every request;
clients do not supply a filesystem path. An unknown or unavailable checkout,
including one without a `.beads` directory, returns HTTP 404 with
`BEADS_PROJECT_UNAVAILABLE`. Omit `repositoryId` to use the existing default
project. Returned Beads action links retain the selected repository's scope.

## Outbound webhook connections

Pipeline webhook steps, notification webhooks, and Slack/Discord alert channels
require a direct HTTP(S) connection to a public receiver. The gateway validates
all DNS answers, connects to the checked address while preserving the receiver's
HTTP Host and TLS certificate identity, and rejects redirects. Configure the
receiver's final URL; internal, loopback, metadata, and local-file destinations
are blocked.

These integrations fail with a configuration error when `HTTP_PROXY`,
`HTTPS_PROXY`, or `ALL_PROXY` (including lowercase variants) is configured.
Bun 1.3.9 cannot reliably disable ambient proxies for an individual request, so
start the gateway without those variables when using outbound webhooks. A
`NO_PROXY` setting does not bypass this restriction. Request timeouts also cover
DNS resolution, and delivery failures remain visible in pipeline results or
notification/channel delivery status.

## Operator notifications

The notification worker automatically turns pending safety approvals and current,
unacknowledged budget threshold alerts into inbox entries and durable delivery
jobs. It recovers existing actionable requests after downtime and prevents
duplicate notifications across workers, restarts and inbox deletion. Approvals
link to the Agents review queue; budget warnings link to Cost Analytics. Raw
commands, tool parameters and task text stay in the authenticated review UI.

Set `GATEWAY_NOTIFICATION_RECIPIENTS` to a comma-separated list of trusted
operator recipient IDs (at most 50), for example `alice,bob`. These are the same
IDs used by `/notifications` and `/notifications/preferences`, not email
addresses. This server setting grants that audience visibility into approvals
and budgets across the gateway's workspaces; do not include ordinary scoped
users. Each recipient's categories, channels, quiet hours and digest settings
still apply. Configure their email or webhook destination in their preferences.

With authentication enabled, there is no implicit audience: configure the
operator IDs explicitly. Without authentication, the default audience is
`default`, matching the local UI. An explicitly empty setting disables automatic
operator notifications. Saving preferences alone never subscribes a user to
gateway-wide events. External delivery rechecks the source and cancels obsolete
warnings, resolved or expired approvals, and recipients removed from the setting.

## SMTP notification delivery

The gateway can submit notification and digest emails through a standard SMTP
relay. Configure the gateway process with the relay settings below, then set the
recipient's email address in notification preferences. SMTP credentials and the
sender belong to the server configuration; recipients cannot choose a relay or
override the envelope sender.

Saving recipient channel settings also requires `ALERT_CHANNEL_ENCRYPTION_KEY`
or `FLYWHEEL_SECRET_KEY`, which encrypts those settings in the gateway database.

```bash
SMTP_HOST=smtp.example.com
SMTP_TLS_MODE=starttls
SMTP_PORT=587
SMTP_FROM=notifications@example.com
SMTP_USER=your-smtp-user
SMTP_PASS=your-smtp-password
```

| Variable | Default | Purpose |
|----------|---------|---------|
| `SMTP_HOST` | Required | Relay hostname or IP address, without a URL scheme or path |
| `SMTP_FROM` | Required | One sender email address; display name is Flywheel Gateway |
| `SMTP_TLS_MODE` | `starttls` | `starttls` requires a successful TLS upgrade; `implicit` starts with TLS immediately |
| `SMTP_PORT` | `587` or `465` | Defaults to 587 for STARTTLS and 465 for implicit TLS |
| `SMTP_USER`, `SMTP_PASS` | Unset | Configure both for password authentication; omit both for an operator-managed relay that permits unauthenticated submission |
| `SMTP_TLS_SERVERNAME` | `SMTP_HOST` | Certificate hostname, useful when connecting to a relay by IP address |
| `SMTP_CA_FILE` | System trust roots | Optional local PEM CA bundle for a private relay; certificate and hostname verification remain enabled |
| `SMTP_TIMEOUT_MS` | `10000` | Whole-send deadline, from 100 to 30000 milliseconds; connection setup and DNS are bounded to half this interval |

SMTP connections require certificate-verified TLS 1.2 or newer. There is no
plaintext fallback or option to disable certificate verification. Messages use a
single validated recipient, a server-owned sender, and plain text; URL, file and
attachment loading are disabled. Provider responses and credentials are not
included in persisted delivery errors.

A successful delivery records the relay's SMTP acceptance, which does not prove
arrival in the recipient's inbox. Explicit temporary SMTP refusals and failures
known to occur before submission can be retried by the notification worker.
Permanent rejection, authentication and configuration errors stop automatic
retries. If a connection closes or a send is cancelled after submission may have
started, its outcome is recorded as unknown and automatic retry is suppressed:
the recipient may already have received it. The same rule applies after a worker
crash when an email attempt has started but no final result was saved. An expired
email lease with no attempt can be reclaimed safely. Webhook and Slack deliveries
retain their retry behavior. Messages retain a stable Message-ID across attempts,
but SMTP does not guarantee deduplication.

### Scheduled digests

Enable a daily or weekly digest through `PUT /notifications/preferences`. For
example, this schedules a daily summary at 09:00 UTC using the recipient's inbox
and email delivery channels:

```json
{
  "defaultChannels": ["in_app", "email"],
  "channelConfig": { "email": { "address": "you@example.com" } },
  "digest": {
    "enabled": true,
    "frequency": "daily",
    "timeOfDay": "09:00",
    "timezone": "UTC"
  }
}
```

Digests use `defaultChannels` and honor the recipient's notification enablement,
category and minimum-priority preferences, and quiet hours. The schedule defaults
to UTC when no IANA timezone is supplied. Weekly schedules accept `dayOfWeek`
from 0 (Sunday) to 6 (Saturday), defaulting to Monday. Empty periods produce no
summary. After downtime, one catch-up summary includes the pending updates;
persisted period receipts prevent the same period from being generated again.

## Agent preset templates

Agent presets create managed sessions through the same driver selection, cost
admission, lifecycle tracking, and persistence as `POST /agents`. For example,
send this JSON to `POST /templates/agents/agt_tpl_refactor/instantiate` using the
normal administrator authorization:

```json
{
  "workingDirectory": "/absolute/path/on/the/gateway/host",
  "workspaceId": "my-project",
  "agentName": "Refactoring helper",
  "driver": "sdk"
}
```

`workingDirectory` must be an existing absolute directory on the gateway host.
The other fields are optional: the workspace defaults to that directory, the
name to the preset name, and the driver to normal gateway selection. A successful
response contains the real `agentId`, effective provider/model, and state, with a
`Location` header pointing to `/agents/<agentId>`. The agent is available through
the normal agent APIs; instantiation prepares the session and its instructions,
and does not send a task prompt.

Custom definitions created at `POST /templates/agents`, and successful usage
counts, survive gateway restarts. Read a definition at
`GET /templates/agents/<templateId>`. IDs must be unique; custom definitions cannot
overwrite another definition or a built-in preset. Supported execution settings
are `agentType`, `modelConfig.model`, `systemPrompt`, and
`contextConfig.maxContextTokens`. Environment hints are descriptive metadata.

Requested template controls that the runtime cannot enforce return HTTP 422
`TEMPLATE_UNSUPPORTED`: temperature, output-token limits, rotation strategies,
custom safety rule sets, tool permission lists, and per-session budget limits.
Configure cost controls, safety, and context automation through their existing
gateway settings. Normal driver capability errors and workspace budget denials
also propagate to the caller. Failed spawns do not increment usage. If a session
was created but its auxiliary usage counter could not be saved, the response
still returns that real session with `templateUsageRecorded: false`.

## Integration Direction (2026)

- **ACFS manifest registry (in progress)** — Setup/detection will read tool metadata from the ACFS manifest to keep UI, readiness, and CLI inventory in sync.
- **NTM execution plane (in progress)** — NTM driver + ingest/WS bridge for unified agent state, telemetry, and fleet coordination.

## Documentation

- [Getting Started Guide](docs/user-guide/getting-started.md)
- [Architecture Overview](docs/architecture/README.md)
- [Deployment Guide](docs/deployment/README.md)
- [API Reference](docs/api/)
- [Agent Guidelines](AGENTS.md)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development guidelines.

## License

MIT License (with OpenAI/Anthropic Rider) — see [LICENSE](LICENSE) for details.
