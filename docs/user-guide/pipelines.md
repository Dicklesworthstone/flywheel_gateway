# Pipelines

Pipelines run ordered workflows through the same execution engine whether started
manually, on a schedule, by an authenticated webhook, or by a Gateway bead mutation.
Runs keep an immutable copy of the definition they started with. Editing a pipeline
changes future runs, while an active run continues with its original steps.

## Create and edit a workflow

Open **Pipelines**, select **New Pipeline**, and add the steps in execution order.
The form supports agent tasks, scripts, approval gates, and waits. Agent tasks retain
the normal provider, driver, model, workspace, and routing controls. Use the advanced
definition editor for parallel branches, conditions, loops, transforms, outbound
webhooks, sub-pipelines, or additional step options. Switching between editors keeps
the complete definition, including fields without dedicated form controls.

Both the pipeline and its automatic trigger can be disabled. A disabled pipeline
cannot run. Disabling only its trigger stops automatic admission while preserving
manual runs. Create a disabled pipeline to prepare a draft without arming it.

Editing sends the version that was loaded. A concurrent edit returns HTTP 409 and
leaves the newer definition intact. Reload before applying changes to that version.
Invalid step references, duplicate IDs, control-flow cycles, and impossible dependency
ordering are rejected before the API saves the definition.

## Schedules

Schedule triggers use five fields: minute, hour, day of month, month, day of week.
Lists, numeric ranges, steps, and month/weekday names are supported. For example,
`0 9 * * MON-FRI` runs at 09:00 on weekdays in the configured timezone. UTC is the
default. Specify an IANA zone such as `America/New_York` for local civil time.

Named timezones follow their daylight-saving rules. Optional start/end bounds are
inclusive ISO timestamps with `Z` or an explicit offset, such as
`2026-12-02T09:00:00-05:00`. Date-only and timezone-less bounds are rejected, along
with invalid zones, cron fields, and reversed date windows.

The Gateway checks schedules once per second. Missed occurrences coalesce into one
run: `triggeredBy.id` and `triggerParams.scheduledAt` identify the first pending
occurrence, and the next occurrence advances beyond the dispatch time. Downtime does
not create a burst of catch-up work. No occurrence is admitted after the end bound.
A running or paused run prevents scheduled overlap. Cancelling active work keeps
that pipeline blocked until execution cleanup settles. The next occurrence is
persisted, and competing dispatchers cannot admit the same occurrence twice.

Disabling the pipeline or its trigger removes the next occurrence. Re-enabling or
editing its schedule calculates a new occurrence from the edit time. Switching to a
manual trigger removes the stored schedule. Existing definitions without schedule
state are armed from the first scheduler pass, without replaying historical work.
See [Scheduled pipelines](../pipeline-schedules.md) for a complete API example.

## Webhook triggers

Send the original JSON event to `POST /pipelines/{id}/trigger/webhook` on the Gateway
API. The web application's proxy adds the usual `/api` prefix. Supply normal Gateway
authentication plus these headers:

| Header | Meaning |
| --- | --- |
| `X-Pipeline-Delivery-Id` | Required stable event ID, 1–256 characters. Reuse it when retrying one event. |
| `X-Pipeline-Webhook-Token` | Additional credential, required when the trigger has a secret. |
| Configured expected headers | Additional exact header values required by that trigger. |

The first accepted delivery returns HTTP 201. A retry with the same ID and JSON
returns HTTP 200 with the original run and `data.triggerDelivery.duplicate: true`.
Reusing the ID for changed content returns HTTP 409. JSON object key ordering does
not affect duplicate detection. Authentication is checked using the current
credentials even for a retry after a secret rotation.

The run receives the full event at `context.webhook`. Payload mappings copy selected
values into named context fields. For example:

```json
{
  "type": "webhook",
  "config": {
    "type": "webhook",
    "config": {
      "payloadMapping": {
        "taskTitle": "$.task.title",
        "repository": "repository.full_name",
        "firstFile": "files[0].path"
      }
    }
  },
  "enabled": true
}
```

Mappings support property names and numeric array indexes. Missing fields and unsafe
paths are rejected before execution. Expressions, filters, and executable JSONPath
are not supported. Use `${taskTitle}` in a later agent prompt.

Secrets and expected header values are omitted from API responses. Their configured
status remains visible. An edit that omits these values preserves them; send an
empty secret or an empty expected-headers object to explicitly clear that setting.

## Bead events

Bead-event triggers listen for successful create, update, close, and assignment
operations performed through the running Gateway. Filters can restrict issue types,
priorities, and labels. Every configured label must be present; type and priority
lists match any listed value. The run receives `bead`, `beadEvent`, and `projectRoot`
in its context. Accepted event identities are deduplicated durably.

This is a live Gateway mutation subscription. It does not observe independent `br`
CLI writes or recover bead events that happened while Gateway was stopped. It does
not provide a durable event outbox between the external CLI mutation and dispatch.

## Restart, maintenance, and recovery

Webhook and bead admission, their delivery receipt, and the run's immutable snapshot
are committed in one SQLite transaction before any step begins. Scheduled admission
commits its schedule cursor and immutable snapshot together. Storage failure rolls
back admission. An interrupted run is paused for explicit recovery at startup; a
delivery retry returns its existing identity and never silently repeats external
work. Inspect unfinished steps before resuming: a command may have taken effect
before its result was saved.

A live or remote Gateway retains run ownership, so mutation requests must reach that
Gateway. An agent cleanup failure pauses the pipeline with `RUN_CLEANUP_FAILED`;
inspect the agent before explicitly resuming or cancelling the paused run.

Maintenance and shutdown suspend trigger admission. Instance-backup restoration keeps
pipelines and triggers disabled until an operator explicitly re-enables them. A
paused interrupted run continues to block its scheduled pipeline until it is resumed
or cancelled and execution cleanup has settled. Manual run parameters are JSON and
override matching context defaults.
