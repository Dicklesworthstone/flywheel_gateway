# Durable events, webhooks, and SSE

The admin-only `/events` API keeps subscriptions, ordered event history, delivery attempts, receipts, and the dead-letter queue in SQLite. Apply migrations `0021_durable_event_delivery` and `0022_durable_gateway_capture` when upgrading an existing database.

## Operational alerts to Slack, Discord, and webhooks

Configured alert channels receive cost thresholds, health warnings, SLO breaches,
and recovery notifications through the routing rules in `/alert-channels/rules`.
The gateway now commits each selected destination and the complete alert payload
to SQLite before sending. Routing quotas are reserved in that same transaction.
If queue persistence fails, the routing call fails without contacting a receiver.
The additional queue columns are installed automatically on existing alert tables.

The gateway starts a recovery worker on startup. It processes up to four deliveries
concurrently per process, claims each attempt with a renewable lease, and saves its
attempt count before transport begins. After a gateway crash, another worker can
recover an expired claim. A late result from the old owner cannot replace a newer
receipt or increment channel health twice. Every attempt reads the channel's current
configuration; a disabled or deleted channel prevents subsequent sends.

Transient failures retry with exponential backoff, with a total budget of three
attempts. Ordinary permanent HTTP client errors and rejected destinations terminate
without consuming further attempts; HTTP 408, 429, and server failures remain
retryable. Existing callers such as runbook notifications still await their delivery
attempts, including a successful retry. Shutdown stops new claims, cancels active
transport, and waits for the owning attempt to settle. Any retained pending work is
eligible after the next startup.

Use `GET /alert-channels/deliveries` to inspect durable receipts, with optional
`alertId`, `channelId`, `status`, and `limit` filters. History is read from SQLite, so
another gateway or a restarted process sees the same outcomes. Payloads and lease
tokens are internal and are not returned in receipt responses. Pending receipts
created by older versions without a stored payload become failed with
`PAYLOAD_UNAVAILABLE`; the gateway cannot reconstruct their original message.
An expired final attempt with no saved outcome becomes `DELIVERY_UNCONFIRMED`.

External delivery remains at least once within the attempt budget: a receiver may
accept a message just before the gateway crashes, and an expired attempt may then
be retried. Generic webhooks retain the original `X-Flywheel-Alert-Id` for receiver
deduplication. Slack and Discord may display a duplicate in this case. Activating
a database backup continues to disable restored channels and routing rules and
fail unfinished alert receipts with `SNAPSHOT_RECOVERY_REVIEW_REQUIRED`; it does
not automatically replay historical messages. The durable guarantee begins when
alert routing commits its queue, rather than at an earlier producer operation.

## Register and verify a receiver

Create a subscription with `POST /events/subscriptions`:

```json
{
  "name": "Build coordinator",
  "url": "https://receiver.example.com/flywheel",
  "secret": "a-long-random-shared-secret",
  "eventTypes": ["job.completed", "job.failed"],
  "maxRetries": 3,
  "baseDelayMs": 500,
  "timeoutMs": 10000,
  "requireVerification": true
}
```

The response includes a subscription ID and challenge token, but never echoes the signing secret. Submit that token to `POST /events/subscriptions/:id/verify`. The gateway sends an actual signed HTTP POST to the configured receiver with `type: "webhook.challenge"`, `subscriptionId`, and `challenge`. Verification succeeds only when the receiver returns a successful HTTP status and echoes the challenge as plain text or `{ "challenge": "..." }` JSON. Challenge responses are limited to 4 KiB. Administrators can explicitly choose `requireVerification: false` for a receiver they already control.

Only HTTP and HTTPS URLs without embedded credentials or fragments are accepted. Redirects are not followed. Signing secrets are encrypted with AES-256-GCM, using `FLYWHEEL_SECRET_KEY` when configured or a random database-local `<database>.webhooks.key` file with mode `0600`. Preserve that file alongside a database backup, or restore the original configured secret key. Missing or changed encryption keys never fall back to plaintext or a predictable key.

Activating a staged database backup disables restored webhook subscriptions and moves pending or in-flight deliveries to the dead-letter queue with `SNAPSHOT_RECOVERY_REVIEW_REQUIRED`. It also quarantines pending or blocked gateway captures before they can create new deliveries. Review what receivers already accepted after the snapshot, restore the encryption key, and deliberately re-enable the intended subscriptions before redriving deliveries or retrying captures. Original delivery IDs remain available for receiver deduplication. A database restore does not undo external receiver effects.

## Publish and observe delivery

`POST /events/publish` atomically stores an event and the matching delivery records. It returns the event's monotonically increasing sequence and receipts that may still be `pending`; it does not wait for slow receivers. The production gateway runs a bounded background dispatcher. Code embedding the Hono application directly must call `startEventDeliveryWorker()` and stop it during shutdown.

The worker sends the serialized event envelope with these headers:

| Header | Meaning |
| --- | --- |
| `X-Flywheel-Delivery` | Stable per-subscription delivery ID; unchanged across automatic and explicit retries |
| `X-Flywheel-Event-Id` | Original event ID |
| `X-Flywheel-Event` | Event type |
| `X-Flywheel-Version` | Envelope version |
| `X-Flywheel-Signature` | `sha256=` followed by the HMAC-SHA256 of the exact request body |

Delivery is **at least once**. A receiver can accept a request just before a worker crashes or loses the response. Receivers must deduplicate on `X-Flywheel-Delivery`; the gateway cannot promise exactly-once external effects. SQLite claims prevent healthy workers from simultaneously claiming the same attempt. Expired claims recover after a crash, and all attempts consume the persisted retry budget. `maxRetries` is the total attempt budget, including the first attempt, preserving the original API convention.

Failed requests use real exponential delays with jitter and a 30-second cap. Request timeouts are bounded to 30 seconds. The dispatcher admits four concurrent requests per process and pauses new admission during gateway maintenance or draining. Disabling or deleting a subscription prevents later queued attempts; a request already accepted by the receiver cannot be recalled.

Use `GET /events/deliveries?eventSeq=123` to inspect current receipts. Completed attempts include delivery and receipt signatures when the signing key is available. Pending deliveries, subscriptions skipped before an attempt, and failures caused by an unavailable signing key have no success signature. `GET /events/dlq` lists exhausted or otherwise unrecoverable attempts, and `POST /events/dlq/:id/retry` explicitly requeues a failed delivery with the same identity and a fresh attempt budget.

## Recover gateway control events

The production gateway mirrors control events published through its WebSocket hub into the event stream, preserving their event types and using the channel as `source`. Their payload contains `data` and optional `metadata`; `sourceEventId` identifies the original hub event, and the envelope retains its original timestamp. High-volume agent output and system metrics remain on their dedicated WebSocket channels. Event filters accept exact types or `*`.

The hub durably records each captured source and its original subscription eligibility before adding it to memory replay or sending it to connected clients. The capture is retained independently of WebSocket replay settings. If unfinished stream deliveries temporarily prevent new stream admission, the source remains pending and the worker retries automatically after capacity becomes available, including after a gateway restart. Appending the stream event, creating its deliveries, and acknowledging the source use one SQLite transaction. A unique source identity prevents two workers or a retry from creating duplicate stream events.

Capture freezes the matching subscription IDs and their initial eligibility. A subscription created, verified, or enabled afterward does not retroactively receive that event. Deleting a subscription revokes its pending captures as well as queued deliveries. Disabling a previously eligible subscription also prevents later delivery attempts. Capture remains active through shutdown draining so final control events can be retained for the next worker.

`GET /events/capture` returns counts for `pending`, `blocked`, and `quarantined` captures, the backlog limit, and the first 100 unfinished entries. Each entry includes its source event ID, type, channel, state, recorded time, and recovery error. Normal pending work retries automatically. Invalid stored captures become blocked so that later valid sources can continue. Snapshot recovery places unfinished captures in quarantine for deliberate review.

To review one entry, send `POST /events/capture/:id/review`:

```json
{
  "action": "retry",
  "reason": "Checked the receiver and confirmed this source has not been delivered"
}
```

`retry` requeues blocked or quarantined captures; it does not reset work that is already pending. `discard` explicitly abandons a pending, blocked, or quarantined capture. Both actions require a reason of 1 to 1,000 characters, and the decision and redacted audit record commit together. Discarding a capture does not undo the original business operation or retract an event already delivered to WebSocket clients. Review receiver effects and re-enable the intended subscriptions before retrying captures from a restored snapshot.

Unfinished captures survive WebSocket expiry and count-based pruning. Their separate backlog is bounded to 10,000 entries, and captured payloads are limited to 256 KiB. If the source backlog itself is full or its initial SQLite write fails, hub publication reports an admission error before changing memory replay or sending the event. This is an explicit failure to accept a new event; durable recovery applies after source admission succeeds. The bridge does not make a producer's separate business transaction atomic with event publication. `POST /events/publish` likewise reports its own admission failures to callers.

Existing WebSocket rows from before migration `0022` are marked `not_requested` and are not replayed as new webhook events during upgrade.

## Consume the live event stream

`GET /events/stream` remains open and receives both retained history and future events. Resume with the numeric `Last-Event-ID` header or `sinceSeq` query parameter. `types=job.completed,job.failed` restricts delivery to selected event types. The stream polls shared SQLite, so it also observes events admitted by another gateway process. Pull-based delivery bounds buffering for slow consumers, and cancellation releases the stream.

For a finite historical page, use `GET /events/stream?live=false&sinceSeq=123`. This returns up to 1,000 events and an `X-Event-Next-Seq` response header for the next page. The SDK's `streamEvents()` supports both modes and closes its HTTP reader when a consumer breaks a `for await` loop.

Malformed cursors return 400; a cursor ahead of the current database returns 409. A resumed cursor outside retained history returns 410, or a `stream.reset` event if retention advances while the connection is open. Refresh application state before reconnecting without a cursor. A new subscription with no cursor starts from the oldest retained event.

History is bounded to 10,000 events and 1,000 subscriptions. Settled history is pruned from the oldest end. Pending deliveries and DLQ entries are retained; if they prevent pruning, new direct publication fails explicitly and admitted gateway captures remain queued. Resolve the oldest failed deliveries or remove their subscriptions to release that backlog. Event payloads are limited to 256 KiB.
