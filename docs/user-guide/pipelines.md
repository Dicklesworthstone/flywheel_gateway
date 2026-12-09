# Pipelines

Pipelines run ordered workflows through the same execution engine whether started
manually, on a schedule, by an authenticated webhook, or by a Gateway bead mutation.
Runs keep an immutable copy of the definition they started with. Editing a pipeline
changes future runs, while an active run continues with its original steps.

When multiple gateways share a database, any gateway can show a run's latest
persisted status, step results, and approval votes. The history view includes
runs started by other gateways. Any gateway sharing the database can record an
approval vote or webhook callback. Only the run's executor advances the workflow.

The run view displays the current approval gate and its votes. API clients can
read the step's `approvalGateId` and send it as `gate_id` alongside `step_id`
on the approval endpoint. The dashboard sends it automatically. A loop requires
this ID so a delayed decision cannot authorize a different iteration. Refresh the
run after a `409 APPROVAL_GATE_CHANGED` response and review the current gate.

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

## Agent task attempts

Before starting an agent, the Gateway saves an attempt record. It records dispatch
before calling Send, because the provider can begin work before an acknowledgement
returns. A missing response, a lost acknowledgement, or a rate-limit refusal does
not establish that the task had no effects.

An agent task's retry policy can retry preparation failures after its exact agent
has been confirmed stopped. Once dispatch begins, failures stop the task without
automatically sending its prompt again. This rule also applies when the error code
is listed in `retryableErrors`. Unknown startup outcomes and unconfirmed cleanup
cannot authorize another attempt. One invocation retains at most 64 attempts.

Successful step output includes `agentAttempts`. Failed or paused steps expose the
same trace in `error.details.agentAttempts`. Each entry records its account ID when
configured, agent and message IDs when known, status, a stable error code when
applicable, and the `dispatched` and `stopped` flags. `dispatched` means dispatch
was started; it does not confirm delivery. `stopped` confirms that the owned agent
was stopped, or that no spawn began. Explicitly detached tasks remain running
after submission, so their `stopped` flag stays false. The trace contains no prompt
text or credentials and survives a Gateway restart.

When a failed native runtime saves a recovery checkpoint, its attempt also carries
`recoveryCheckpointId`. The run inspector displays this ID even after the agent
has been removed. A checkpoint can preserve completed tool results and partial
context while `stopped` is still false; it does not prove that cleanup succeeded.
Review the source's effects and cleanup before restoring saved state, then submit
a new instruction explicitly. The pipeline never replays the failed prompt from
this receipt.

### Optional accounts before dispatch

An agent task can use an explicitly ordered list of alternative isolated Claude
accounts. Select its primary **Account**, then enable **Fallback accounts** in the
pipeline editor. In an API or advanced definition, use:

```json
{
  "type": "agent_task",
  "config": {
    "prompt": "Review the release changes",
    "workingDirectory": "/path/to/workspace",
    "workspaceId": "default",
    "accountId": "primary-profile-id",
    "accountFailover": {
      "accountIds": ["fallback-profile-id", "another-profile-id"]
    },
    "provider": "claude",
    "driver": "sdk",
    "waitForCompletion": true,
    "timeout": 300000
  }
}
```

Configure one to five distinct fallback IDs, excluding the primary. Every profile
must belong to the task's workspace, use isolated Claude credentials, and refer to
a different CAAM profile name. The Gateway validates the complete list before
starting an agent. Provider and driver can be omitted; bound execution uses the
Claude SDK. Use the configured local CAAM workspace ID (`default` unless changed)
and the project's filesystem path as `workingDirectory`. Detached tasks cannot
enable fallback accounts.

The Gateway considers each account once, in order. It skips profiles that are
cooling down, expired, or unverified. An isolated credential verification refusal
can advance to the next account only when startup explicitly confirms that no
driver session was started and the original profile identity still matches.
Routing and cost admission failures, changed identities, unknown startup outcomes,
and unconfirmed cleanup stop the task. If an account becomes unavailable after
its idle session has started, the Gateway stops that session and fails the task.

All candidates share one task deadline, limited by any shorter step or enclosing
control-flow deadline. The Gateway saves that deadline, the admitted profile
identities, and the consumed account order privately with the run. A safe Resume
continues with unused accounts and the remaining original time; it cannot reset
the list or silently accept a renamed profile. Generic step retries cannot restart
this account policy. When no configured account passes admission, the step fails
with `ACCOUNT_CANDIDATES_EXHAUSTED` and retains the attempt trace.

Success output identifies the selected `accountId` and `agentId`; `agentAttempts`
also records skipped or refused candidates. A provider refusal after dispatch,
including a rate limit with no visible output, ends the task without sending the
prompt through another account. Review any dispatched work before starting a new
run.

## Workflow conditions

Step guards, conditional branches, and `while` or `until` loops use the same
predicate syntax. For example, `${context.enabled} && (${context.score} >= 4 || override)`
checks the current run context each time the step or loop evaluates. Use `!` to
negate a flag. Parentheses group expressions and `&&` binds more tightly than
`||`. Missing values, `false`, zero, the empty string, and the string flags
`"false"` and `"0"` are false in guards.

Use `${context.path}` for typed operands, including nested step outputs.
Strict equality (`===` and `!==`) preserves the input types. The `==` and `!=`
forms also recognize the string forms of numbers, booleans, and null.
Numeric comparisons accept numeric strings. A bare word in a comparison is a string literal, as in
`${context.status} == ready`. Quote strings that contain spaces or operators.
Quoted strings can include context references. Values supplied by a run are
always data. The API checks all conditions before saving a workflow and the
executor checks saved definitions before starting the first step.

## Parallel branches and loops

Parallel branches receive independent snapshots of the parent context. Their
outputs are joined when the branches settle. Use distinct output variables:
different writes to the same top-level context key fail the run with
`PARALLEL_CONTEXT_CONFLICT` instead of choosing a result based on completion timing.
Branch variables and completed child IDs are checkpointed together, so explicit
recovery after a Gateway restart preserves the inputs of unfinished branch steps.

For `for_each` and `times` loops, set `parallel: true` to run iterations concurrently.
`parallelLimit` defaults to 4 and accepts 1–64 workers. `maxIterations` remains a
hard limit. Collections can be context paths such as `tasks`, or direct references
such as `${context.tasks}`. Each parallel iteration receives its own copy of the
context, including nested objects. The loop's `outputVariable` contains the final
step output from each iteration in input order, regardless of completion order.
Private iteration mutations are not merged into the parent context.

Sequential loops share their accumulator context. Nested loops restore the outer
item/index bindings when they finish, including after errors. `while` and `until`
loops remain sequential because each condition depends on the preceding iteration.
Approval gates and incoming-webhook waits also require sequential iterations so a
review or callback always identifies one execution. The API rejects unsupported
parallel combinations before starting any work.

An iteration failure stops new admission and waits for active workers to stop.
Leaf steps apply their retry policy; control-flow containers do not automatically
repeat already completed children. Pausing a parent pauses and settles its waited
sub-pipelines; cancellation or timeout cancels them. `waitForCompletion: false`
explicitly detaches a child after its handoff result is saved. Unconfirmed child
cleanup pauses the parent for review.
An interrupted loop cannot be resumed automatically; inspect completed iteration
effects before starting replacement work when its checkpoint is unavailable or its
unfinished operation has an uncertain outcome.

### Resume sequential loops

Explicit **Resume** can continue a sequential `times` or `for_each` loop whose body
contains agent tasks, scripts, outbound webhooks, transforms, waits, approval
gates, or sub-pipelines, including conditional branches composed of these steps
and nested conditionals. This applies to top-level loops and loops inside parallel
branches or conditional branches with a saved decision. The Gateway saves each
completed child with its context and the current iteration cursor. Resume
skips completed children and iterations, including their external effects. A `for_each`
collection is frozen before the first iteration, so changing its source variable
does not change the remaining schedule. Each item is copied into its iteration.

The current approval gate retains its votes and original deadline across a pause or
Gateway restart; the next iteration receives a fresh quorum. Original item and index
bindings are restored when a loop stops. Parallel branches continue to own separate
contexts and reject conflicting writes. Admission conditions on an already started
loop or parallel container are preserved, rather than checked again against values
changed by its children.

Each iteration owns its conditional decisions, context, completed children, and
agent or child-pipeline invocation receipts. Resuming a later iteration cannot use
an earlier iteration's completion to replay dispatched work or reuse its approval
votes. A conditional that changed its own predicate continues along the saved branch.
The original loop and conditional execution deadlines include time spent paused;
Resume does not grant a new budget to the current branch or to later iterations.

An unfinished script or outbound webhook may already have applied external changes.
Resume rejects that invocation with `UNSAFE_LOOP_RESUME`. An unfinished agent task
can resume only when its exact attempt journal proves no prompt was dispatched and
all owned agents were stopped. Completed agent tasks are skipped.

An incoming webhook keeps its original deadline across outages and pauses. An
explicit pause rotates a pending wait ID on resume. After an interruption,
explicit resume consumes any callback durably received before the deadline.
Retry the same wait ID and JSON payload if the HTTP response was lost. A
matching retry returns success with `duplicate: true`, even after completion.
Duration waits start a new wait.

Loop bodies containing another loop or a parallel container, concurrent iterations,
and `while`/`until` loops still require review and a new run after interruption. The
Gateway also rejects missing or inconsistent iteration checkpoints. Older timed
loop checkpoints that did not save the original execution deadline require review;
untimed checkpoints can still resume when their invocation receipts are valid.
The Gateway never starts replacement work merely because an earlier process stopped
responding.

### Resume conditional branches

Before a conditional starts its chosen branch, the Gateway saves the decision and
its invocation path. Explicit **Resume** follows that same branch and skips its
completed children, even when an earlier child changed the predicate's inputs or
the conditional's admission guard. The run keeps its original pipeline definition;
editing a pipeline does not change the branch already admitted by an existing run.

Nested conditionals and conditionals inside parallel branches retain their own
decisions and completion receipts. Parallel branches keep their separate contexts
and still reject conflicting output writes. Approval gates retain their votes and
original deadlines. A conditional's execution timeout and any shorter enclosing
budget also retain their original deadline across a pause or Gateway restart.
A waited sub-pipeline keeps its original child identity and
continues through the same selected branch, including when the child finished
before the parent could save its result.

A missing or inconsistent branch checkpoint returns `UNSAFE_CONDITIONAL_RESUME`.
An unfinished script or outbound webhook in the chosen branch may already have
applied external changes, so Resume requires review instead of replaying it.
Other unfinished children retain their own recovery requirements. Completed
conditional branches need no active decision checkpoint when resuming later steps.
An explicitly continued failure consumes that branch; recovery does not retry its
abandoned descendants, including a failed agent task that already stopped. A timed
legacy branch without its original deadline cannot safely resume. Untimed legacy
decisions remain supported. Each newly executed loop iteration makes a fresh
conditional decision, while a supported interrupted iteration retains its saved
branch and current approval quorum as described above.

### Resume sub-pipelines

Before a child starts, the Gateway saves its run and the parent's admission receipt
in one transaction. Both records identify the same parent invocation, child run,
immutable definition, input parameters, workspace, and original deadline. If this
transaction fails, the child does not start. A sequential loop records a distinct
child identity for each iteration, including when the loop belongs to a parallel
branch.

Explicit **Resume** reattaches the original child. A completed child's saved result
is consumed without running it again. A paused child continues from its own saved
checkpoint, preserving completed steps and approval votes. Editing or disabling the
child's pipeline changes future runs while the admitted child keeps its original
definition. Resume does not extend the child's deadline or accept changed input or
workspace identities.

The child's existing recovery rules still apply. A dispatched agent task, an
unfinished script or outbound webhook, an unsupported loop checkpoint, or uncertain
cleanup can require review before the parent continues. Missing or inconsistent
child receipts return `UNSAFE_SUB_PIPELINE_RESUME`; older interrupted sub-pipelines
without admission receipts retain this review requirement. The Gateway does not
create a replacement child to work around these cases. Child recovery follows saved
conditional decisions and branch contexts. Conditional containers without a saved
branch decision still cannot recover an interrupted child.

A child executing on another live gateway can be observed through its durable
status, but this gateway cannot claim or confirm stopping that gateway's work.
Unconfirmed cancellation leaves the parent paused with a cleanup error. Cancelling
a recovered parent attempts to settle every child it still owns, including when
another child requires operator attention.

A detached child becomes independent only when its handoff commits with the parent
step result. If the Gateway stops before that write, Resume recovers the exact child
before acknowledging the handoff, and Cancel retains responsibility for stopping
it. Once the handoff is saved, cancelling the parent leaves the detached child
running independently.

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

Bead-event triggers respond to successful create, update, close, and assignment
operations performed through the Gateway. Filters can restrict issue types,
priorities, and labels. Every configured label must be present; type and priority
lists match any listed value. The run receives the captured `bead`, `beadEvent`,
and `projectRoot` in its context. A dry-run creation never emits a mutation event.

### Choose the project

In the trigger editor, set **Project directory (optional)** to the absolute
directory used for that project's Gateway BR commands. The API field is
`trigger.config.config.projectRoot`. Paths are normalized before comparison, so
`/work/repository/.` and `/work/repository` select the same directory. Relative
paths are rejected. Leaving the field empty accepts matching Gateway events from
every project; it does not select the working directory of an agent step.

For example, this trigger responds to a task closing in one project:

```json
{
  "type": "bead_event",
  "config": {
    "type": "bead_event",
    "config": {
      "events": ["closed"],
      "projectRoot": "/work/repository",
      "beadType": ["task"]
    }
  },
  "enabled": true
}
```

### Durable capture and delivery

Before starting a Gateway BR mutation, the Gateway records a durable intent and
the IDs, versions, and filters of the enabled bead-trigger pipelines. If this
initial write fails, the CLI command does not start. After the command succeeds,
the Gateway stores the immutable event and matching subscriber deliveries in one
transaction. Capture works even when the delivery worker is stopped.

Each subscriber is processed independently. A transient admission failure leaves
that delivery pending; other subscribers can proceed. The worker checks pending
deliveries once per second and backs off failed attempts from one second up to
60 seconds. Maintenance suspends admission without discarding captured events.
Startup drains the saved backlog. An existing run receipt prevents a duplicate
run if the Gateway stopped after admission but before acknowledging delivery.

The subscriber list is fixed before the CLI command starts. A newly created or
newly enabled pipeline does not receive an earlier mutation. Any saved pipeline
edit changes its version; an undelivered event for the older version is skipped.
Disabling or deleting a subscriber also skips its pending delivery. If a run was
already admitted, its original receipt is retained and its immutable definition
continues to govern that run.

### Inspect delivery and uncertainty

Open **Pipelines → Bead event delivery** to see pending, admitted, and skipped
counts. Expand **Recent delivery details** for pipeline versions, run IDs, and
errors. The panel refreshes every ten seconds; **Refresh deliveries** requests an
immediate update. The corresponding API is:

```text
GET /pipelines/bead-deliveries?limit=50
GET /pipelines/bead-deliveries?pipelineId=<pipeline-id>&limit=50
```

`limit` accepts 1–200. The response includes `summary`, `deliveries`, and
`mutations`. Delivery status has these meanings:

| Status | Meaning |
| --- | --- |
| `pending` | The event is saved and admission will be retried when eligible. Check `lastError`, `attempts`, and `nextAttemptAt` for failures. |
| `admitted` | A durable pipeline run exists. Inspect that run to determine whether its work completed. |
| `skipped` | This subscriber was not admitted because its definition changed, it was disabled/deleted, or its saved configuration was invalid. The reason remains available. |

Successful bead mutation responses include `data.eventCapture` and an
`X-Bead-Event-Capture` header. `recorded` means that event capture succeeded; it
does not mean that every pipeline finished. `uncertain` means the bead command
succeeded but the Gateway could not confirm durable capture. The bead action
remains successful, and the Beads page shows a warning linked to delivery review.

The external BR database and Gateway database are separate. A process can stop
after BR commits but before Gateway captures its result. The pre-command intent
then remains `prepared` or `uncertain`, and the delivery panel reports an
unconfirmed mutation. A `prepared` command may also still be running. Inspect the
bead, mutation ID, and run history before repeating a command or starting work
manually. The Gateway never automatically replays an unconfirmed BR command.

This capture path covers Gateway-issued mutations. It does not observe independent
`br` CLI writes, and it cannot reconstruct external changes made while Gateway
was stopped. Saved Gateway events are replayable; an unconfirmed intent is recovery
evidence, not proof that its event was captured.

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
inspect the recorded agent before cancelling the paused run or starting replacement
work. Resume returns `UNSAFE_AGENT_TASK_RESUME` when an unfinished agent task was
dispatched or its cleanup is unconfirmed. Older unfinished tasks without a durable
attempt journal are also blocked conservatively. A started, unfinished sub-pipeline
without a valid admission receipt returns `UNSAFE_SUB_PIPELINE_RESUME`, because
relaunching its child could repeat work. A valid receipt reattaches the existing
child subject to its own recovery checks. Conditional branches require their saved
decisions and completion receipts; inconsistent or missing checkpoints return
`UNSAFE_CONDITIONAL_RESUME`.
Review those attempts and their external effects before starting a new run.

Maintenance and shutdown suspend trigger admission. Instance-backup restoration keeps
pipelines and triggers disabled until an operator explicitly re-enables them. A
paused interrupted run continues to block its scheduled pipeline until it is resumed
or cancelled and execution cleanup has settled. Manual run parameters are JSON and
override matching context defaults.
