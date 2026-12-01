# Scheduled pipelines

The gateway starts a durable pipeline scheduler automatically. Create or update a
pipeline with a `schedule` trigger through the existing pipeline API:

```json
{
  "name": "Weekday repository check",
  "trigger": {
    "type": "schedule",
    "enabled": true,
    "config": {
      "type": "schedule",
      "config": {
        "cron": "0 9 * * 1-5",
        "timezone": "America/New_York"
      }
    }
  },
  "steps": [
    {
      "id": "check",
      "name": "Run project checks",
      "type": "script",
      "config": {
        "type": "script",
        "config": {
          "script": "bun test",
          "workingDirectory": "/absolute/path/to/repository",
          "timeout": 300000
        }
      }
    }
  ]
}
```

Cron expressions have five fields: minute, hour, day of month, month, weekday.
The default timezone is UTC. Named timezones follow their daylight-saving rules.
Optional `startDate` and `endDate` are inclusive ISO timestamps with an explicit
timezone, such as `2026-12-02T09:00:00-05:00`. Invalid expressions, zones, windows,
and mismatched trigger/configuration types are rejected before saving changes.

## Execution behavior

- The dispatcher checks once per second while the gateway is running. Maintenance
  and shutdown stop new admissions.
- Schedule state and the immutable run snapshot are committed in the same SQLite
  transaction before execution starts. Two gateways sharing that database cannot
  claim the same occurrence twice.
- Missed occurrences coalesce into one run. Its `triggeredBy.id` and
  `triggerParams.scheduledAt` identify the first pending occurrence; the next
  cursor advances beyond the dispatch time. Occurrences are not admitted after
  the schedule's end boundary.
- A running or paused run blocks automatic overlap for that pipeline. Cancelling
  active work keeps it blocked until execution cleanup settles. Explicitly
  detached agent tasks can outlive a completed pipeline by design.
- Disabling the pipeline or its trigger removes the next occurrence. Re-enabling
  or changing the schedule computes a new occurrence from the edit time.
  Switching to a manual trigger removes the stored schedule.
- Existing schedule definitions are armed from the first scheduler pass, without
  creating a backlog from the period before scheduling was implemented.

The pipeline response exposes `trigger.nextTriggerAt` and
`trigger.lastTriggeredAt`. Run history records scheduled executions alongside
manual ones. Completing an older run updates counters without reverting a newer
pipeline definition or schedule edit.

## Interrupted work

Recovery pauses interrupted runs for explicit review; it never repeats external
commands automatically. The original definition, completed steps, context, and
approval votes remain attached to that run. A live or remote gateway retains
ownership, so mutation requests must reach that gateway. An agent cleanup failure
also pauses the pipeline with `RUN_CLEANUP_FAILED`; inspect the agent before
explicitly resuming or cancelling the paused run.

Durable admission does not make external side effects transactional. Review
unfinished steps after a crash because a command may have taken effect before
its result was saved.
