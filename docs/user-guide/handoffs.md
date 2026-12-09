# Handing work to another agent

Use **Agents → select an agent → Handoffs** to pass a task, its context, and its
associated resources to another live agent. The source and receiver must share
the same workspace and working directory. Both must be idle, without a pending
tool request or another operation that owns their context.

The dashboard checks the drivers' actual capabilities. A source must support
capturing live state; a receiver must also support importing and verifying the
context. If an agent cannot participate, the panel explains why. An explicit
workspace ID is used when configured; otherwise the working directory identifies
the workspace.

## Request a handoff

Open **Collaboration Graph → Handoffs** to find offers, active transfers, and handoffs needing review. Select a project to narrow the list. Recovery cases appear first. Select a handoff ID to open its context, receipts, and available actions. For a workspace-wide offer, **Review as a receiving agent** lists compatible receivers. Selecting one opens the offer for review and leaves acceptance to the operator.

1. Select the source agent and open **Request a handoff**.
2. Choose a compatible receiving agent. Busy agents and agents in another
   workspace are excluded.
3. Describe the task, conversation summary, next steps, and constraints. Set the
   reason, urgency, current phase, progress, and expiration as needed.
4. Choose **All source resources**, **Choose reservations and checkpoints**, or **Context only**. The picker shows the source's current reservations and checkpoints. Select the resources to offer, then submit the request. If ownership has changed, reload the list and review the selection. The receiver must accept before the transfer begins.

Select the receiver to review an incoming request and its context. Expand **Requested resources** to inspect reservation IDs, file patterns, expiration times, and checkpoint descriptions before accepting. Accept it,
reject it with a reason, or let the source cancel it. An unsuccessful action
keeps the form and error visible so the operator can correct the problem.

## What acceptance does

The Gateway holds both agent context locks, captures their live state, and saves
a verified recovery checkpoint for the receiver. It transfers the requested
resources and appends the handoff context to the receiver's existing
conversation. It then reads back the resulting state and verifies that the full
context arrived while preserving the receiver's configuration, tool state, and
lifetime usage accounting.

Every requested resource must transfer by default. The source can select **Allow partial resource transfer** when creating the request. The receiver sees this choice before accepting. All file reservations must still transfer together. The gateway can skip a checkpoint confirmed to remain with the source, or an unsupported Agent Mail message or subscription. A partial handoff requires at least one successful resource transfer and verified context delivery. Its acknowledgment lists each transferred and skipped ID and the reason for each skip.

A handoff becomes **complete** only after verified context delivery and a
successful resource transfer. The source stays paused. The receiver is released
from the pause introduced by the handoff; a pause that existed beforehand is
preserved. Acceptance does not send a prompt. Inspect the receiver and send its
next instruction when ready to continue.

## Read the delivery receipt

The handoff details include a delivery receipt and, when available, the
receiver's recovery checkpoint ID. The receipt distinguishes these outcomes:

| Delivery status | Meaning | Next step |
| --- | --- | --- |
| `verified` | The imported context was read back and verified. | Check that the handoff phase is `complete`, then continue with the receiver. |
| `not_applied` | Context import did not begin. | Read the error, check whether resource compensation and pause restoration succeeded, and correct the reported condition. |
| `uncertain` | Import began, but its final outcome could not be proven. | Inspect the receiver and recovery checkpoint before resuming either agent. Do not blindly repeat acceptance. |

An uncertain import or resource compensation keeps the affected agents paused
for operator review. A cancellation that races an import can therefore leave a
cancelled handoff with an uncertain delivery receipt. The phase alone is not
enough to decide whether context reached the receiver.

The **Resource outcomes** section lists each recorded transfer and rollback by resource ID. An interrupted transfer or rollback can leave ownership unconfirmed. Check the current owner of that reservation or checkpoint before resuming work.

Handoff records and receipts survive Gateway restarts. An interrupted transfer
whose local owner has exited is marked failed for review; the Gateway does not
automatically repeat its external operations. Transfers owned by another live
or remote process are not taken over automatically.

## API access

When authentication is enabled, the handoff API requires an admin credential, matching access to the managed agents.

| Operation | Endpoint |
| --- | --- |
| Preview source resources | `GET /handoffs/resources?sourceAgentId=…&projectId=…` |
| Request a handoff | `POST /handoffs` |
| Inspect its phase and receipt | `GET /handoffs/:handoffId` |
| Review the packaged context | `GET /handoffs/:handoffId/context` |
| Review its audit trail | `GET /handoffs/:handoffId/audit` |
| Accept as the receiver | `POST /handoffs/:handoffId/accept` |
| Reject as the receiver | `POST /handoffs/:handoffId/reject` |
| Cancel as an authorized participant | `POST /handoffs/:handoffId/cancel` |

`GET /agents/:agentId` reports `handoffCapabilities` so clients can check capture,
receive, and readiness support. The Gateway repeats these checks under the
context locks before performing the transfer. Failed acceptance responses can
include `error.details.deliveryReceipt`; inspect the current handoff record as
well as the error message.
