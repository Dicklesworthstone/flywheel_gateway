# Flywheel Gateway API Guide

This guide covers the REST API patterns, authentication, and common operations for integrating with Flywheel Gateway.

## API Overview

The Gateway exposes a RESTful JSON API over HTTP with WebSocket support for real-time updates.

**Base URL**: `http://localhost:3000` (development)

**Documentation**:
- Swagger UI: `/docs`
- ReDoc: `/redoc`
- OpenAPI JSON: `/openapi.json`

## Request/Response Format

### Request Headers

```http
Content-Type: application/json
Accept: application/json
```

### Standard Response Envelope

All responses follow a consistent envelope format:

```json
{
  "type": "agent",
  "data": { ... },
  "links": { ... }
}
```

For list responses:

```json
{
  "type": "list",
  "data": [ ... ],
  "meta": {
    "total": 100,
    "hasMore": true,
    "nextCursor": "abc123"
  }
}
```

### Error Responses

```json
{
  "type": "error",
  "error": {
    "code": "AGENT_NOT_FOUND",
    "message": "Agent with ID 'xyz' not found",
    "details": { ... }
  }
}
```

HTTP status codes follow standard conventions:
- `200` - Success
- `201` - Created
- `202` - Accepted (async operation started)
- `204` - No Content (successful deletion)
- `400` - Bad Request (validation error)
- `404` - Not Found
- `500` - Internal Server Error

## Agent API

Agents are AI coding assistants that execute tasks in a working directory.

### Spawn Agent

```http
POST /agents
```

**Request Body:**
```json
{
  "workingDirectory": "/path/to/project",
  "systemPrompt": "You are a helpful coding assistant.",
  "agentId": "my-custom-id",
  "timeout": 3600000,
  "maxTokens": 100000
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `workingDirectory` | string | Yes | Project directory for the agent |
| `systemPrompt` | string | No | Custom system prompt |
| `agentId` | string | No | Custom agent ID (auto-generated if omitted) |
| `timeout` | number | No | Max execution time in ms (1000-86400000) |
| `maxTokens` | number | No | Token limit (1000-1000000) |

**Response (201):**
```json
{
  "type": "agent",
  "data": {
    "agentId": "ag_abc123",
    "state": "ready",
    "workingDirectory": "/path/to/project",
    "createdAt": "2026-01-12T10:00:00Z"
  },
  "links": {
    "self": "/agents/ag_abc123",
    "send": "/agents/ag_abc123/send",
    "output": "/agents/ag_abc123/output",
    "terminate": "/agents/ag_abc123"
  }
}
```

### List Agents

```http
GET /agents?state=ready,executing&limit=50&cursor=abc123
```

**Query Parameters:**
| Parameter | Type | Description |
|-----------|------|-------------|
| `state` | string | Filter by state (comma-separated) |
| `driver` | string | Filter by driver type |
| `createdAfter` | string | ISO date filter |
| `createdBefore` | string | ISO date filter |
| `limit` | number | Max results (default: 50) |
| `cursor` | string | Pagination cursor |

### Get Agent Details

```http
GET /agents/:agentId
```

### Get Agent Status

```http
GET /agents/:agentId/status
```

Returns detailed status including lifecycle state, health checks, metrics, and recent state history.

### Send Message to Agent

```http
POST /agents/:agentId/send
```

**Request Body:**
```json
{
  "type": "user",
  "content": "Please fix the bug in auth.ts"
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `type` | string | Yes | `"user"` or `"system"` |
| `content` | string | Yes | Message content |
| `stream` | boolean | No | Enable streaming response |

**Response (202):**
```json
{
  "type": "message_sent",
  "data": {
    "messageId": "msg_xyz789",
    "agentId": "ag_abc123",
    "status": "queued"
  }
}
```

### Interrupt Agent

```http
POST /agents/:agentId/interrupt
```

**Request Body:**
```json
{
  "signal": "SIGINT"
}
```

Supported signals: `SIGINT`, `SIGTSTP`, `SIGCONT`

### Get Agent Output

```http
GET /agents/:agentId/output?cursor=abc&limit=100&types=text,tool
```

**Query Parameters:**
| Parameter | Type | Description |
|-----------|------|-------------|
| `cursor` | string | Pagination cursor |
| `limit` | number | Max chunks (default: 100) |
| `types` | string | Filter by output type (comma-separated) |

### Terminate Agent

```http
DELETE /agents/:agentId?graceful=true
```

Returns `202 Accepted` with termination status.

## Pipeline Templates

Pipeline templates require administrator access. `GET /templates/pipelines`
lists the built-in and saved custom templates; `?category=quality` filters the
catalog. `GET /templates/pipelines/{id}` returns one definition. Custom templates
are stored in SQLite and remain available after restart and to other gateway
processes using the same database.

Prepare a template for editing with:

```http
POST /templates/pipelines/tpl_pipe_multifile_refactor/prepare
Content-Type: application/json

{
  "name": "Refactor the parser",
  "workingDirectory": "/absolute/path/to/project",
  "workspaceId": "project-workspace",
  "variables": { "MODULE_PATH": "src/parser" }
}
```

The response contains `data.templateId`, `data.templateVersion`, and
`data.definition`, a complete manual pipeline definition. Preparation validates
the variables and existing working directory. It creates no pipeline, agent, or
run. Review and edit the definition, save it with `POST /pipelines`, and start it
separately with `POST /pipelines/{id}/run`.

Templates contain ordered `script` and `agent` steps. An agent step becomes a
normal `agent_task` that waits for completion. Its `{{VARIABLE}}` placeholders
become context bindings whose literal values are available in
`definition.contextDefaults`. Model, provider, account, and driver choices can
be edited using the ordinary agent-step configuration before saving.

Script templates use quoted environment bindings such as
`printf '%s' "$FLYWHEEL_TEMPLATE_MODULE_PATH"`. Supplied values are copied to
each script's `config.config.env`; they are never inserted into shell source.
Variable names must be unique even after uppercasing. The prepared definition
keeps the source script visible for review. Legacy script `{{VARIABLE}}`
substitution and description-only conditional, approval, or parallel steps
return `422 TEMPLATE_UNSUPPORTED`; add structured control flow in the pipeline
editor instead. Missing or unknown variables return `400`. An unknown template
returns `404`.

Use `POST /templates/pipelines` to save a custom template,
`GET /templates/pipelines/{id}/export` to retrieve a shareable JSON definition,
and `POST /templates/pipelines/import` to import one. An existing ID, including a
built-in ID, returns `409 TEMPLATE_ALREADY_EXISTS`; supply a new ID or omit it
when importing a copy. A failed storage write returns an error without claiming
that the template was saved. The older `POST /templates/pipelines/{id}/instantiate`
endpoint remains a text preview; use `/prepare` to obtain an executable pipeline
definition.

## Pipeline Webhook Waits

A pipeline `wait` step with `mode: "webhook"` pauses downstream work until an
external result arrives. Set `timeout` in milliseconds. You may also configure
`webhookToken` as an additional shared secret; ordinary gateway authentication
still applies to every callback.

After starting the pipeline, fetch `GET /pipelines/{pipelineId}/runs/{runId}`.
The running step includes `webhookWait.id`, `webhookWait.expiresAt`, and
`webhookWait.callbackPath`. Send the callback to that path:

```http
POST /pipelines/{pipelineId}/runs/{runId}/steps/{stepId}/webhook
Authorization: Bearer <gateway-token>
X-Pipeline-Webhook-Token: <optional-configured-secret>
Content-Type: application/json

{"waitId":"<webhookWait.id>","payload":{"answer":42}}
```

Any gateway sharing the run database can accept the callback. A successful
response confirms that the payload is durable. The executor then completes the
step with `reason: "webhook_received"` and makes the payload available at
`step_{stepId}_output.payload`. Retrying the same wait ID and JSON payload
returns `200` with `duplicate: true`, including after the run completes. A
different payload for that ID, an expired or cancelled wait, or a stale ID
returns `409 WEBHOOK_NOT_PENDING`. An incorrect configured secret returns `403`.

Each loop iteration gets its own wait ID. Explicitly pausing and resuming a
pending wait rotates its ID while preserving its deadline. An interrupted run
requires explicit resume to consume a saved callback or reopen a pending wait.
A deadline reached without a callback fails the step with `WEBHOOK_WAIT_TIMEOUT`.

Pipeline and run responses omit the secret and report `webhookTokenConfigured`.
Updating an existing step without a token preserves its configured secret. Set
`webhookToken` to an empty string to remove that optional credential.

## Background Jobs

Background jobs require administrator access. Discover executable job types before submitting work:

```http
GET /jobs/types
```

The response's `data` array contains objects such as `{ "type": "checkpoint_compact", "supportsPause": false }`. The list reflects the worker's registered handlers. Submitting an unavailable type returns HTTP 400 with `JOB_TYPE_UNAVAILABLE` and creates no job.

To compact one agent's saved checkpoint chains using the configured retention policy:

```http
POST /jobs
Content-Type: application/json

{
  "type": "checkpoint_compact",
  "agentId": "agent_123",
  "input": {}
}
```

The HTTP 201 response includes `data.id`. Poll `GET /jobs/{id}` for progress and retrieve the completed result from `GET /jobs/{id}/output`. Compaction reports merged/deleted checkpoint counts, freed bytes, and storage statistics before and after maintenance. A target can also be supplied through `sessionId` or `input.agentId`; all supplied target IDs must agree, and the target must have saved checkpoints.

Use `POST /jobs/{id}/cancel` to cancel queued or running work. Checkpoint compaction checks cancellation before its atomic database transaction; cancellation cannot interrupt that transaction or undo maintenance already completed. A job whose handler reports `supportsPause: false` rejects `POST /jobs/{id}/pause` with HTTP 409 and `JOB_PAUSE_UNSUPPORTED`, leaving its state unchanged.

### Shared worker limits and recovery

Workers sharing the same SQLite database enforce the configured overall, job-type, and session concurrency limits together. Use the same `JobQueueConfig.concurrency` settings on each worker. Each admission counts durable execution ownership and claims its job in one database transaction, so starting another worker does not multiply the available capacity. Queued jobs retain priority and FIFO ordering within the groups that have capacity.

Workers check a bounded batch of execution owners on every queue poll, including after startup. If a local worker process disappears, a surviving worker with the relevant handler requeues only replay-safe work, retaining its retry budget, backoff, and checkpoint. Other interrupted work becomes `paused` with `JOB_INTERRUPTED`; review its progress and external effects before using `POST /jobs/{id}/resume` or cancelling it. Workers that do not implement the job type leave this recovery decision to a capable worker.

Paused executions and cancelled or timed-out operations whose cleanup is still running retain their capacity. `JOB_CLEANUP_FAILED` also keeps capacity reserved while that worker process lives: a returned handler does not prove an upstream operation stopped when termination failed. After the local owner process is confirmed gone, recovery releases the retained slot without changing the terminal result, discarding its error/checkpoint evidence, or replaying the operation. Live owners, owners on another host, and malformed ownership records are never reclaimed merely because time passed.

## Cost Analytics API

Track AI usage costs, manage budgets, and get optimization recommendations.

### Approved Prices and Estimates

Settlement requires a configured rate card or an explicitly accepted built-in
snapshot. Built-in defaults are estimate-only until accepted. A price applies
when `effectiveDate <= usageTimestamp < expiresAt`; an omitted expiry means
there is no end date. Historical retries use the original occurrence time,
including milliseconds, rather than the time of the retry.

Configure account-approved coefficients using `POST /cost-analytics/rate-cards`.
Rates are nonnegative integer millicents per 1,000 tokens. One dollar is 100,000
millicents. Supply `promptCostPer1kTokens`, `completionCostPer1kTokens`, and every
cache tier used by the model: `cachedPromptCostPer1kTokens`,
`cacheCreationCostPer1kTokens` (five-minute writes), and
`cacheCreation1hCostPer1kTokens` (one-hour writes). An explicit zero rate is valid;
an omitted cache rate cannot settle usage of that tier. Set `effectiveDate` to
cover the original usage when resolving a pending receipt.

To preview usage without creating a charge:

```http
POST /cost-analytics/estimates
Content-Type: application/json

{
  "model": "claude-sonnet-4",
  "provider": "anthropic",
  "promptTokens": 1500,
  "completionTokens": 500
}
```

The response has `data.kind: "estimate"` and `data.pricing`, identifying the
price source and validity interval. An estimate may use configured prices or
an estimate-only built-in snapshot; it never settles pending usage. For a quote
at a historical time, include an ISO `timestamp` in the request.

To explicitly accept a built-in snapshot, supply its exact model/provider and
the validity interval you approve:

```http
POST /cost-analytics/rate-cards/accept-builtin
Content-Type: application/json

{
  "model": "claude-sonnet-4",
  "provider": "anthropic",
  "effectiveDate": "2026-06-01T00:00:00.000Z",
  "expiresAt": "2026-07-01T00:00:00.000Z"
}
```

Acceptance stores a separate revision with source `accepted_builtin` and a
content-derived `builtinId`. Ordinary configured cards have source
`configured`. `GET /cost-analytics/rate-cards` returns these identities and
their intervals. Configured card input cannot supply its own approval source.

### Record Cost

```http
POST /cost-analytics/records
```

**Request Body:**
```json
{
  "eventId": "provider-request-123",
  "timestamp": "2026-06-15T12:00:00.123Z",
  "model": "claude-sonnet-4",
  "provider": "anthropic",
  "promptTokens": 1500,
  "completionTokens": 500,
  "agentId": "ag_abc123",
  "success": true
}
```

Supply both `eventId` and the original `timestamp` for retryable ingestion;
an ID without an occurrence timestamp is rejected. Replay the same payload to
receive the existing charge. A conflicting payload with the same ID is rejected.
For direct REST ingestion, callers retain that payload and retry after pricing
or database errors. Agent-driver usage is journaled durably before pricing:
unresolved receipts remain pending and block further accounted execution until
reconciliation succeeds.

New charge responses and record listings include `pricing.usageTimestamp` and
the complete `pricing.rateCard` snapshot: revision ID, source, resolved model,
rates, and validity interval. Later price edits do not reprice a settled event
or change its evidence. Legacy charges without stored evidence omit `pricing`.
The normal reporting `timestamp` retains its existing second precision; the
pricing timestamp preserves the exact occurrence time.

The cache retains historical and scheduled cards and refreshes at known price
transitions or after five minutes. Exact configured aliases and dated models
take precedence over canonical fallback; unrelated model generations require
their own prices.

Apply migration `0036_usage_pricing_provenance` before running this version on
an existing database. It adds nullable charge evidence, preserves configured
cards, and converts their validity timestamps from seconds to milliseconds.

### Get Cost Summary

```http
GET /cost-analytics/summary?since=2026-01-01&until=2026-01-12
```

**Response:**
```json
{
  "type": "costSummary",
  "data": {
    "totalCostUnits": 125000,
    "formattedTotalCost": "$1.25",
    "totalRequests": 150,
    "totalPromptTokens": 50000,
    "totalCompletionTokens": 25000,
    "avgCostPerRequest": 833,
    "formattedAvgCost": "$0.01"
  }
}
```

### Cost Breakdown by Dimension

```http
GET /cost-analytics/breakdown/:dimension
```

Dimensions: `model`, `agent`, `project`, `provider`

### Cost Trends

```http
# Daily trend (last 30 days)
GET /cost-analytics/trends/daily?days=30

# Hourly trend (last 24 hours)
GET /cost-analytics/trends/hourly?hours=24
```

### Budget Management

**Create Budget:**
```http
POST /cost-analytics/budgets
```

```json
{
  "name": "Monthly AI Budget",
  "period": "monthly",
  "amountUnits": 10000000,
  "alertThresholds": [50, 80, 95],
  "actionOnExceed": "alert"
}
```

| Field | Type | Description |
|-------|------|-------------|
| `period` | string | `daily`, `weekly`, `monthly`, `yearly` |
| `amountUnits` | number | Budget in cost units (1 unit = $0.00001) |
| `alertThresholds` | number[] | Percentage thresholds for alerts |
| `actionOnExceed` | string | `alert`, `throttle`, `block` |

**Get Budget Status:**
```http
GET /cost-analytics/budgets/:budgetId/status
```

Response includes usage percentage, burn rate, projected end-of-period costs, and days until exhaustion.

### Cost Forecasting

**Generate Forecast:**
```http
POST /cost-analytics/forecasts
```

```json
{
  "horizonDays": 30,
  "historicalDays": 90,
  "methodology": "ensemble"
}
```

**Get Latest Forecast:**
```http
GET /cost-analytics/forecasts/latest
```

### Optimization Recommendations

**Generate Recommendations:**
```http
POST /cost-analytics/recommendations/generate
```

**Get Recommendations:**
```http
GET /cost-analytics/recommendations?status=pending&category=model_optimization
```

Categories: `model_optimization`, `caching`, `batching`, `context_optimization`, `consolidation`, `scheduling`, `rate_limiting`

**Update Recommendation Status:**
```http
PUT /cost-analytics/recommendations/:id/status
```

```json
{
  "status": "implemented",
  "implementedBy": "user@example.com",
  "actualSavingsUnits": 50000
}
```

## WebSocket API

Connect to `/ws` for real-time updates.

### Connection

```javascript
const ws = new WebSocket('ws://localhost:3000/ws');
```

### Subscribe to Channels

```javascript
ws.send(JSON.stringify({
  type: 'subscribe',
  channel: 'agent:output:*'
}));
```

**Channel Patterns:**
| Pattern | Description |
|---------|-------------|
| `agent:output:*` | All agent output |
| `agent:output:{agentId}` | Specific agent output |
| `agent:state:*` | All state changes |
| `agent:tools:*` | Tool execution events |

### Message Format

```json
{
  "channel": "agent:output:ag_abc123",
  "cursor": "cursor_xyz",
  "timestamp": "2026-01-12T10:00:00Z",
  "payload": {
    "type": "text",
    "content": "Working on the task..."
  }
}
```

### Replay from Cursor

For reconnection, request messages from a specific cursor:

```javascript
ws.send(JSON.stringify({
  type: 'replay',
  channel: 'agent:output:ag_abc123',
  fromCursor: 'cursor_xyz'
}));
```

## Setup API

The Setup API provides tool detection, readiness checks, and installation management.

### Get Readiness Status

```http
GET /setup/readiness?bypass_cache=false
```

**Query Parameters:**
| Parameter | Type | Description |
|-----------|------|-------------|
| `bypass_cache` | boolean | Force fresh detection (default: false) |

**Response (200):**
```json
{
  "object": "readiness_status",
  "data": {
    "ready": true,
    "agents": [
      {
        "name": "claude",
        "available": true,
        "version": "1.0.0",
        "path": "/usr/local/bin/claude",
        "authenticated": true,
        "detectedAt": "2026-01-12T10:00:00Z",
        "durationMs": 150
      }
    ],
    "tools": [
      {
        "name": "dcg",
        "available": true,
        "version": "v0.2.15",
        "path": "/home/user/.local/bin/dcg",
        "detectedAt": "2026-01-12T10:00:00Z",
        "durationMs": 30
      }
    ],
    "manifest": {
      "schemaVersion": "1.0.0",
      "source": "acfs",
      "generatedAt": "2026-01-12T09:00:00Z",
      "manifestPath": "/path/to/manifest.json",
      "manifestHash": "sha256:abc123..."
    },
    "summary": {
      "agentsAvailable": 1,
      "agentsTotal": 1,
      "toolsAvailable": 3,
      "toolsTotal": 4,
      "authIssues": [],
      "missingRequired": []
    },
    "toolCategories": {
      "required": ["dcg", "br"],
      "recommended": ["bv", "claude"],
      "optional": []
    },
    "installOrder": [
      { "phase": 0, "tools": ["dcg"] },
      { "phase": 1, "tools": ["br", "claude"] },
      { "phase": 2, "tools": ["bv"] }
    ],
    "recommendations": [],
    "detectedAt": "2026-01-12T10:00:00Z",
    "durationMs": 500
  }
}
```

> **Migration Note (bd-jfoa):** The `toolCategories` and `installOrder` fields are optional for backwards compatibility. When the ACFS manifest is unavailable, the gateway returns a fallback registry with `schemaVersion: "1.0.0-fallback"`. Clients should check `schemaVersion !== "1.0.0-fallback"` to detect fallback mode.

### List Available Tools

```http
GET /setup/tools
```

**Response (200):**
```json
{
  "object": "list",
  "data": [
    {
      "name": "dcg",
      "displayName": "DCG",
      "description": "Destructive Command Guard",
      "category": "tool",
      "tags": ["critical", "required"],
      "optional": false,
      "enabledByDefault": true,
      "phase": 0,
      "installCommand": "curl -fsSL https://... | bash",
      "docsUrl": "https://github.com/Dicklesworthstone/dcg"
    }
  ]
}
```

### Get Tool Info

```http
GET /setup/tools/:name
```

Returns detailed info for a specific tool including current detection status.

### Verify Tool Installation

```http
POST /setup/verify/:name
```

**Response (200):**
```json
{
  "object": "verification_result",
  "data": {
    "tool": "dcg",
    "available": true,
    "version": "v0.2.15",
    "path": "/home/user/.local/bin/dcg",
    "detectedAt": "2026-01-12T10:00:00Z",
    "durationMs": 100
  }
}
```

### Clear Detection Cache

```http
DELETE /setup/cache
```

Clears the CLI detection cache, forcing fresh detection on next request.

### Refresh Tool Registry

```http
POST /setup/registry/refresh
```

Reloads the tool registry from the ACFS manifest. Returns structured error if manifest is unavailable.

### Clear Registry Cache

```http
DELETE /setup/registry/cache
```

Clears the tool registry cache.

## Retained Agent Output Search

`GET /search/outputs/stream` searches actual retained output across all agents.
Pass `agentId` to restrict results to one agent. When authentication is enabled,
this endpoint requires an administrator credential, like the other search routes.
The web application accesses it through the `/api` proxy.

| Parameter | Type | Description |
|-----------|------|-------------|
| `q` | string, required | Literal text, 1–160 characters after trimming; ASCII case insensitive. `%` and `_` are literal characters. |
| `agentId` | string | Exact agent ID; omit to search all agents. |
| `errorsOnly` | `true` or `false` | Include only error output or stderr; defaults to `false`. |
| `from`, `to` | ISO datetime | Inclusive bounds on the retained event timestamp; include `Z` or a timezone offset. `from` must not be after `to`. |
| `limit` | integer | Page size, 1–100; defaults to 25. |
| `cursor` | string | Opaque `nextCursor` from the previous page, with the same search and filters. |

Results include `id`, `agentId`, `snippet`, `timestamp`, `isError`, and the output
`type` and `streamType` when available. The agent ID comes from the stored output
channel. Excerpts are at most 240 characters and centered near the first match;
they are plain text, including any markup present in the original output. Render
them as text. Pagination uses the standard list envelope with `data`, `hasMore`,
and optional `nextCursor` at the top level.

Pages run from newer to older retained events and keep the first page's database
position boundary. New output does not move existing pages; start a new search
to see it. Changing the query or filters requires a new search without a cursor.
Page size may change between requests. Cursors also work after a gateway restart
while their snapshot boundary remains retained; expired or mismatched cursors,
including a boundary removed by retention, return HTTP 400. Refresh the search
to establish a new boundary.

The search reads the WebSocket event log directly. It does not retain a second
copy of output or recover content after the configured event retention expires.
Disabled persistence, including current per-channel policies, suppresses those
results even if old rows are still present. It searches the output body, including
structured tool output serialized as text; it does not search unrelated agent
state events. This endpoint has no dependency on the separate manual indexing,
tagging, or saved-search API.

## Service Level Objectives

The Dashboard's **Service level objectives** panel creates, edits and deletes
latency and error-budget objectives. Gateway requests are measured automatically
using the HTTP method and registered route template, such as `GET /agents/:agentId`.
Use the observed-target selector to discover the exact template. Concrete IDs,
query strings and unmatched paths are not cataloged. Latency measures the time
until the response is produced; it does not measure a streaming body's lifetime.

The following routes require administrator access when authentication is enabled.
The web application accesses them through the `/api` proxy.

| Endpoint | Behavior |
|----------|----------|
| `GET /slo` | List durable objective definitions. |
| `POST /slo` | Create a definition, or update the definition specified by `id`. |
| `DELETE /slo/:id` | Delete a definition and its measurement counters; returns 204. |
| `GET /slo/targets` | Discover observed HTTP and synthetic targets with cumulative observation counts. |
| `GET /slo/status` | Read rolling measurements, approximate percentiles, exact violation counts and budget state. |
| `POST /slo/probes` | Submit a synthetic probe with `probeName`, `target`, `latencyMs` and `success`. |
| `GET /slo/annotations` | List annotations, optionally filtered by `sloId`. |
| `POST /slo/annotations` | Add an annotation with type `deployment`, `incident`, `config_change` or `note`; actor comes from authentication. |
| `GET /slo/export` | Export status, annotations and recent synthetic probes without emitting alerts. |

For example, create an HTTP objective with this `POST /slo` body:

```json
{
  "name": "Agent details",
  "source": "http",
  "target": "GET /agents/:agentId",
  "objectiveMs": 500,
  "errorBudgetPercent": 1,
  "window": "1h"
}
```

Windows are `1h`, `6h` or `24h`. `source` defaults to `http`; use `synthetic` for
probe targets. HTTP and synthetic measurements remain separate even when their
target labels match. A violation is a response slower than the latency limit,
an HTTP 5xx response, or a failed synthetic probe. A response exactly at the
latency limit passes. Budget burn is the violation percentage divided by the
allowed percentage; exceeding the budget triggers a breach.

Measurements begin after creation. Changing the target, source, latency limit,
budget or window starts a new revision and clears prior measurements. Renaming
preserves them. Up to 100 objectives can be configured. The observed-target
catalog is bounded to 512 entries; its counts are cumulative since `firstSeenAt`,
not counts for an objective's rolling window.

Status distinguishes `healthy`, `breached` and `no_data`. Empty windows have
zero sample and violation counts and null percentiles, violation rate and burn
rate; missing traffic does not demonstrate recovery. Percentiles use bounded
histograms and are approximate upper estimates. Alert decisions use exact
violation counts. Windows exclude the partial oldest minute, so coverage can
be slightly shorter than the named window; `windowStart` gives the actual bound.

Definitions, measurements, annotations and alert transitions persist in SQLite.
A background monitor evaluates objectives every 30 seconds. Breach and recovery
transitions feed the existing operator notification worker, inbox, digest and
delivery channels. Reading status or exporting a snapshot never creates alerts.
Alerts use the configured operator audience and notification preferences;
authenticated deployments must set `GATEWAY_NOTIFICATION_RECIPIENTS`. Telemetry
writes never wait behind another SQLite writer. If the database is busy, the
gateway preserves the response and logs the dropped measurement as incomplete
telemetry; collection resumes after contention clears.

## Health & Metrics

### Health Check

```http
GET /health
```

**Response:**
```json
{
  "status": "ok",
  "version": "1.0.0",
  "uptime": "2h 30m"
}
```

### Prometheus Metrics

```http
GET /metrics
```

Returns Prometheus-formatted metrics for monitoring.

## Pagination

List endpoints support cursor-based pagination:

```http
GET /agents?limit=50&cursor=eyJpZCI6MTAwfQ
```

**Response includes:**
```json
{
  "meta": {
    "total": 150,
    "hasMore": true,
    "nextCursor": "eyJpZCI6MTUwfQ"
  }
}
```

## Rate Limiting

The API enforces rate limits per API key:
- Default: 100 requests/minute
- Burst: 20 requests/second

Rate limit headers are included in responses:
```http
X-RateLimit-Limit: 100
X-RateLimit-Remaining: 95
X-RateLimit-Reset: 1736683200
```

## Error Codes

| Code | HTTP Status | Description |
|------|-------------|-------------|
| `AGENT_NOT_FOUND` | 404 | Agent ID does not exist |
| `AGENT_NOT_READY` | 409 | Agent is not in ready state |
| `INVALID_REQUEST` | 400 | Malformed request body |
| `VALIDATION_ERROR` | 400 | Request validation failed |
| `BUDGET_EXCEEDED` | 429 | Budget limit reached |
| `RATE_LIMITED` | 429 | Too many requests |

## SDK Usage

### JavaScript/TypeScript

```typescript
import { FlywheelClient } from '@flywheel/client';

const client = new FlywheelClient({
  baseUrl: 'http://localhost:3000',
  apiKey: 'your-api-key'
});

// Spawn an agent
const agent = await client.agents.spawn({
  workingDirectory: '/path/to/project'
});

// Send a message
await client.agents.send(agent.agentId, {
  type: 'user',
  content: 'Fix the login bug'
});

// Subscribe to output
const subscription = client.subscribe(`agent:output:${agent.agentId}`);
for await (const event of subscription) {
  console.log(event.payload);
}
```

## References

- [Architecture Overview](architecture.md)
- [Getting Started](getting-started.md)
- [OpenAPI Spec](/openapi.json)
