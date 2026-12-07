# Configuration

This guide covers system configuration options for Flywheel Gateway.

## Configuration Methods

Configuration can be set via:

1. **Environment variables** - Server-side settings
2. **Dashboard settings** - User preferences
3. **Config files** - Advanced customization

## Environment Variables

### Core Settings

```bash
# Server
PORT=3000                    # HTTP server port
NODE_ENV=production          # Environment mode
LOG_LEVEL=info               # Logging verbosity

# Database
DB_FILE_NAME="./data/gateway.db" # Persistent SQLite database

# Security
JWT_SECRET="..."              # JWT signing secret (32+ chars)
CORS_ORIGINS="https://..."    # Allowed CORS origins
```

### WebSocket Settings

```bash
WS_HEARTBEAT_INTERVAL=30000   # Heartbeat interval (ms)
WS_MAX_PAYLOAD=16777216       # Max message size (bytes)
WS_RECONNECT_DELAY=1000       # Initial reconnect delay (ms)
WS_MAX_RECONNECT_DELAY=30000  # Max reconnect delay (ms)
WS_ACK_DEADLINE_MS=30000      # Critical event ACK deadline (1,000–3,600,000 ms)
WS_ACK_MAX_RETRIES=3          # Retries after the first delivery (0–10)
```

Critical events are retried with the same message ID until acknowledged. Clients
must ACK repeated IDs even when they have already handled the event. Retry frames
have `redelivered: true`; they must not move a client's resume cursor backwards.
The dashboard handles these retries without repeating event handlers.

The welcome message advertises the active `ackPolicy`. The corresponding
configuration fields, `websocket.ackDeadlineMs` and `websocket.ackMaxRetries`,
support validated hot reload. When the retry budget expires, the gateway reports
`WS_ACK_TIMEOUT` when the socket is writable and closes it with code `4008`.
Reconnect and reconcile current state; replay remains subject to event retention.

For authenticated recipients, an exhausted delivery also queues one private
failure notification per original event while its inbox receipt is retained.
External delivery uses that recipient's configured channels, preferences, and
quiet hours. Failure notifications do not recursively generate more notices.

### Agent Settings

```bash
AGENT_DEFAULT_TIMEOUT=3600000  # Default session timeout (ms)
AGENT_MAX_SESSIONS=10          # Max concurrent sessions per agent
AGENT_MEMORY_LIMIT=2147483648  # Memory limit per agent (bytes)
```

### Automatic Runbook Recovery

Automatic recovery is disabled by default. To evaluate enabled runbooks against
live managed agents, explicitly set `RUNBOOK_AUTO_RECOVERY_ENABLED=true`:

```bash
RUNBOOK_AUTO_RECOVERY_ENABLED=false # Change to true to enable automatic recovery
RUNBOOK_POLL_INTERVAL_MS=10000      # Delay between passes (1000–300000 ms)
```

The equivalent `flywheel.config.ts` settings are
`runbooks.autoRecoveryEnabled` and `runbooks.pollIntervalMs`. The scheduler uses
server telemetry, honors runbook approval requirements and cooldowns, and skips
explicitly paused agents. Maintenance and shutdown stop new recovery work;
an action already admitted can finish within the gateway's shutdown deadline.
Manual recovery remains available when automatic evaluation is disabled.

Restart and model-downgrade recovery attempts save progress before crossing the
next lifecycle boundary.
`GET /runbooks/agents/:agentId/history` exposes the checkpoint ID, reserved
replacement ID, and last confirmed phase in each entry's `result`:

| Phase | Confirmed progress |
|-------|--------------------|
| `checkpoint_persisted` | The source checkpoint has been saved. |
| `replacement_reserved` | A replacement identity has been recorded before spawning it. |
| `replacement_verified` | The replacement has imported the checkpoint and remains paused. |
| `source_retired` | The original managed runtime has been retired. |
| `replacement_activated` | The replacement's activation has been confirmed. |

A reserved ID does not prove that a replacement was created. A saved phase
also does not prove that no later effects occurred: the gateway might stop
between an effect and its next receipt. The history preserves these identifiers
across restarts and associates the replacement with the original recovery
subject, so an interrupted attempt cannot silently create another replacement.

Unfinished or unresolved recovery keeps the affected agents from accepting new
work, including after restart. Review the source and replacement runtimes,
checkpoint, and any tool effects before acknowledging an interrupted attempt
with `POST /runbooks/recoveries/:id/acknowledge` and a `reason`. Acknowledgement
records that review and releases the recovery admission gate; it does not
spawn a replacement, resume an agent, or replay a prompt.

### DCG (Destructive Command Guard)

```bash
DCG_ENABLED=true              # Enable/disable DCG
DCG_SAFE_DIRS="/tmp,/var/tmp" # Directories exempt from rm checks
DCG_ALLOWLIST=""              # Patterns to allow (comma-separated)
```

## Dashboard Settings

Access via **Settings** in the sidebar.

### Display Preferences

| Setting | Default | Description |
|---------|---------|-------------|
| Theme | System | Light, Dark, or System |
| Compact Mode | Off | Reduce UI spacing |
| Animations | On | Enable motion effects |
| Font Size | Medium | Small, Medium, Large |

### Notification Preferences

| Setting | Default | Description |
|---------|---------|-------------|
| Session Complete | On | Notify when sessions finish |
| Session Error | On | Notify on session errors |
| Account Issues | On | Notify on account problems |
| Sound | Off | Play notification sounds |

The notification inbox, read/action acknowledgements, and preferences are saved
in the gateway's SQLite database. Each recipient retains their newest 500
notifications. Use a persistent `DB_FILE_NAME` and run `bun db:migrate` before
starting an upgraded production gateway; migration `0017_durable_notifications`
adds the inbox and initializes the existing key-value store.

Before saving email, Slack, or webhook settings, configure a private encryption
key through `ALERT_CHANNEL_ENCRYPTION_KEY`. If that variable is unset,
`FLYWHEEL_SECRET_KEY` is used instead. Keep the selected key stable across
restarts and identical for workers sharing the database. Channel settings are
encrypted at rest, and a missing or incorrect key never silently resets them.
Partial updates preserve existing webhook signing secrets and Slack webhook
URLs; an explicit empty secret clears that field.

Inbox persistence does not replay interrupted external deliveries after a
restart. Slack and webhook delivery statuses record the result of the current
attempt. Email delivery reports failure until an email transport is implemented.

### Session Defaults

| Setting | Default | Description |
|---------|---------|-------------|
| Auto-scroll Output | On | Scroll to new output |
| Line Wrap | Off | Wrap long lines |
| Timestamp Format | Relative | Relative or Absolute |
| Max History | 1000 | Lines to keep in view |

## Advanced Configuration

### Custom DCG Rules

Create `dcg.config.json` in the project root:

```json
{
  "enabled": true,
  "rules": [
    {
      "pattern": "rm -rf /important",
      "action": "block",
      "message": "Cannot delete /important directory"
    },
    {
      "pattern": "git push --force",
      "action": "warn",
      "requireConfirmation": true
    }
  ],
  "allowlist": [
    "rm -rf /tmp/build-*",
    "rm -rf node_modules"
  ],
  "safeDirs": [
    "/tmp",
    "/var/tmp",
    ".cache"
  ]
}
```

### Custom Agent Drivers

Register custom agent drivers in `agents.config.json`:

```json
{
  "drivers": {
    "custom-sdk": {
      "type": "sdk",
      "endpoint": "https://custom-api.example.com",
      "auth": {
        "type": "bearer",
        "tokenEnv": "CUSTOM_API_TOKEN"
      }
    }
  }
}
```

### Logging Configuration

Create `pino.config.json` for custom logging:

```json
{
  "level": "info",
  "transport": {
    "target": "pino-pretty",
    "options": {
      "colorize": true,
      "translateTime": "SYS:standard"
    }
  },
  "redact": [
    "req.headers.authorization",
    "*.apiKey",
    "*.password"
  ]
}
```

## Configuration Precedence

When the same setting is defined multiple times:

1. Environment variables (highest priority)
2. Config files
3. Dashboard settings
4. Default values (lowest priority)

## Validating Configuration

Check your configuration:

```bash
# Validate all config files
bun run config:validate

# Show effective configuration
bun run config:show

# Test database connection
bun run db:test
```

## Security Recommendations

### Production Settings

```bash
NODE_ENV=production
LOG_LEVEL=warn
DCG_ENABLED=true
```

### Secrets Management

- Never commit secrets to version control
- Use environment variables for sensitive values
- Consider secrets managers (Vault, AWS Secrets Manager)
- Rotate secrets periodically

### Network Security

- Always use HTTPS in production
- Configure strict CORS origins
- Use a reverse proxy (nginx, Caddy)
- Enable rate limiting
