# Durable events, webhooks, and SSE

The admin-only `/events` API keeps subscriptions, ordered event history, delivery attempts, receipts, and the dead-letter queue in SQLite. Apply migration `0021_durable_event_delivery` when upgrading an existing database.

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

Activating a staged database backup disables restored webhook subscriptions and moves pending or in-flight deliveries to the dead-letter queue with `SNAPSHOT_RECOVERY_REVIEW_REQUIRED`. Review what receivers already accepted after the snapshot, restore the encryption key, and deliberately re-enable subscriptions before redriving selected deliveries. Their original delivery IDs remain available for deduplication. A database restore does not undo external receiver effects.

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

The production gateway also mirrors control events published through its WebSocket hub into the event stream, preserving their existing event types and using the channel as `source`. Their payload contains `data` and optional `metadata`. High-volume agent output and system metrics remain on their dedicated WebSocket channels. Event filters accept exact types or `*`. Capture remains active through shutdown draining so final control events are retained for the next worker.

Automatic hub mirroring is best effort at admission: if SQLite fails or retained unfinished deliveries fill history, the gateway logs the capture failure and the original business operation continues. That failed mirror is not retried from the WebSocket log. Integrations that require an explicit durable-admission acknowledgement should use `POST /events/publish`, which reports admission failure to its caller. Once admitted, both sources use the same persistent event and delivery records.

## Consume the live event stream

`GET /events/stream` remains open and receives both retained history and future events. Resume with the numeric `Last-Event-ID` header or `sinceSeq` query parameter. `types=job.completed,job.failed` restricts delivery to selected event types. The stream polls shared SQLite, so it also observes events admitted by another gateway process. Pull-based delivery bounds buffering for slow consumers, and cancellation releases the stream.

For a finite historical page, use `GET /events/stream?live=false&sinceSeq=123`. This returns up to 1,000 events and an `X-Event-Next-Seq` response header for the next page. The SDK's `streamEvents()` supports both modes and closes its HTTP reader when a consumer breaks a `for await` loop.

Malformed cursors return 400; a cursor ahead of the current database returns 409. A resumed cursor outside retained history returns 410, or a `stream.reset` event if retention advances while the connection is open. Refresh application state before reconnecting without a cursor. A new subscription with no cursor starts from the oldest retained event.

History is bounded to 10,000 events and 1,000 subscriptions. Settled history is pruned from the oldest end. Pending deliveries and DLQ entries are retained; if they prevent pruning, new publication fails explicitly instead of silently discarding unfinished work. Resolve the oldest failed deliveries or remove their subscriptions to release that backlog. Event payloads are limited to 256 KiB.
