# Troubleshooting

Common issues and their solutions.

## Circular reservation waits

Open **Collaboration Graph → Circular reservation waits** when agents are each waiting on leases held by others in the same project. The graph joins unresolved reservation requests to the current holders of live leases. A handoff can change which agents participate in a cycle.

Review the affected paths with the holder. Once that agent can safely give up the entire lease, select **Review release** for its reservation ID and **Confirm release**. All paths listed under that lease become available. Waiting agents must retry their reservation requests. A change in ownership, expiration, or the wait cycle requires a fresh review.

Administrators can take the same action with `POST /collaboration/graph/deadlocks/:id/release`. Use the cycle ID and the exact `projectId`, `reservationId`, and `holderId` from `GET /collaboration/graph`. The response records who released the lease and when. Retrying the same confirmed request returns its original receipt. HTTP 409 calls for refreshing the graph before selecting a lease again.

## Connection Issues

### "Unable to connect to server"

**Symptoms**: Dashboard shows "Disconnected" or API requests fail.

**Solutions**:

1. Check if the gateway server is running:
   ```bash
   curl http://localhost:3000/health
   ```

2. Verify the server URL in your browser
3. Check firewall rules allow the port
4. Review server logs for errors

### "WebSocket connection failed"

**Symptoms**: Real-time updates don't appear, session output doesn't stream.

**Solutions**:

1. Check WebSocket endpoint is accessible:
   ```bash
   wscat -c ws://localhost:3000/ws
   ```

2. If using a reverse proxy, ensure WebSocket upgrade is configured:
   ```nginx
   proxy_http_version 1.1;
   proxy_set_header Upgrade $http_upgrade;
   proxy_set_header Connection "upgrade";
   ```

3. Check for network proxies that block WebSocket

### "Connection timeout"

**Symptoms**: Requests hang then fail with timeout.

**Solutions**:

1. Increase timeout settings in nginx/reverse proxy
2. Check network latency to server
3. Verify DNS resolution is working
4. Check if server is overloaded

## Authentication Issues

### "Invalid token"

**Symptoms**: API requests return 401 Unauthorized.

**Solutions**:

1. Check that JWT_SECRET matches between server restarts
2. Verify token hasn't expired
3. Ensure token is properly formatted in Authorization header:
   ```
   Authorization: Bearer <token>
   ```

### "OAuth callback failed"

**Symptoms**: OAuth flow redirects to error page.

**Solutions**:

1. Verify callback URL matches provider configuration
2. Check provider application settings
3. Ensure HTTPS is properly configured
4. Review server logs for detailed error

## Session Issues

### "Session stuck in 'Starting' state"

**Symptoms**: Session never transitions to Running.

**Solutions**:

1. Check agent is running and healthy
2. Review agent logs for errors
3. Verify provider account is verified
4. Check available system resources

### "Session output not appearing"

**Symptoms**: Session shows Running but output panel is empty.

**Solutions**:

1. Check WebSocket connection is established
2. Try refreshing the page
3. Check browser console for JavaScript errors
4. Verify session ID in URL is correct

### "Session failed immediately"

**Symptoms**: Session goes to Failed state within seconds.

**Solutions**:

1. Check the error message in session detail
2. Review agent logs around the failure time
3. Verify provider account has sufficient quota
4. Check for rate limiting issues

## Account Issues

### "Account verification failed"

**Symptoms**: Linked account shows Error status.

**Solutions**:

1. Verify API key is correct and active
2. Check key has required permissions
3. Ensure provider service is operational
4. Try re-linking the account

### "Rate limit exceeded"

**Symptoms**: Account shows Cooldown status, requests fail with 429.

**Solutions**:

1. Wait for cooldown period to expire
2. Add additional accounts for load balancing
3. Reduce concurrent session count
4. Contact provider to increase limits

### "Tokens expired"

**Symptoms**: OAuth-linked account shows Expired status.

**Solutions**:

1. Click Re-authenticate on the account
2. Complete OAuth flow again
3. If persistent, revoke and re-link from scratch

## Database Issues

### "Database connection failed"

**Symptoms**: Server fails to start, database errors in logs.

**Solutions**:

1. Verify DATABASE_URL is correct
2. Check database server is running
3. Verify credentials and permissions
4. For SQLite, check file permissions

### "Migration failed"

**Symptoms**: `bun db:migrate` fails with error.

**Solutions**:

1. Check migration files in `apps/gateway/src/db/migrations/`
2. Verify database connectivity
3. Try rolling back and re-applying:
   ```bash
   bun db:rollback
   bun db:migrate
   ```

## Performance Issues

### "Slow dashboard loading"

**Symptoms**: Dashboard takes >5 seconds to load.

**Solutions**:

1. Check network tab for slow requests
2. Verify server isn't overloaded
3. Consider enabling caching
4. Reduce data pagination limits

### "High memory usage"

**Symptoms**: Server consumes >2GB RAM.

**Solutions**:

1. Check for memory leaks in logs
2. Reduce max concurrent sessions
3. Lower WebSocket max payload size
4. Restart server to clear memory

### "Session output lag"

**Symptoms**: Output streams with significant delay.

**Solutions**:

1. Check network latency
2. Reduce output buffering
3. Verify WebSocket connection health
4. Consider output pagination for large sessions

## Getting Help

If you can't resolve an issue:

1. **Gather information**:
   - Server version (`/health` endpoint)
   - Browser and OS version
   - Relevant log entries
   - Steps to reproduce

2. **Check existing issues**: [GitHub Issues](https://github.com/Dicklesworthstone/flywheel_gateway/issues)

3. **Create a new issue** with gathered information

4. **Join community discussions** for help from other users

## Diagnostic Commands

```bash
# Check server health
curl http://localhost:3000/health

# View server logs
docker compose logs -f gateway

# Check database connectivity
bun db:test

# Validate configuration
bun run config:validate

# Run diagnostics
bun run diagnostics
```

## Interrupted fleet sweeps

Fleet sweeps record the gateway that starts them and a dispatch receipt for each
repository before launching RU. Shutdown closes admission, interrupts locally
owned work, and waits for all parallel workers and their direct processes within
the overall shutdown deadline. A gateway cannot cancel a running sweep owned by
another process.

RU can create tmux agents outside its process group. Interrupting its main
process does not prove those agents stopped, so an interrupted command retains
the `interrupted` state and reserves its original checkout locations. The Fleet
page displays the uncertainty and disables ordinary cancellation and approval.

If a gateway exits before recording a sweep outcome, open its recovery details
in **Fleet → Sweeps**. **Recover interrupted sweep** becomes available only when
the recorded gateway process can be proved absent using its host, boot, PID
namespace, PID, and process start identity. Recording this recovery changes the
sweep from running to interrupted and retains the original checkout reservations.
It does not restart RU, terminate surviving processes, or claim that they stopped.

The recovery details show whether a recorded RU process or process group is
still alive. A known live process blocks the final review even after its gateway
owner exits. Wait for that work to stop on the originating host and refresh the
inspection. A missing child receipt means dispatch may have occurred; recovery
retains this uncertainty for the administrator's explicit review.

After the local worker settles, open **Fleet → Sweeps → Recover and review sweep**.
Inspect RU, its tmux agents and children on the originating host, and the changes
in every recorded checkout. Provide review notes and explicitly confirm that
the work has stopped. Recording the review marks the sweep failed and releases
its reservations. It preserves plan outcomes and counters; it neither rolls back
changes nor executes the plans again.

The administrator API exposes read-only `GET /ru/sweeps/:id/recovery`. For a
`recoverable` running sweep, send its inspected `expectedRevision` to
`POST /ru/sweeps/:id/recover`, then inspect the interrupted sweep again. When its
state is `review_required`, send `expectedRevision`, notes between 8 and 2000
characters, and `acknowledgeStopped: true` to `POST /ru/sweeps/:id/reconcile`.
Both changes record the authenticated administrator and audit evidence. Changed
evidence requires a fresh inspection. An active owner, known live process, or
missing original checkout locations prevents release.

Older running sweeps without a durable ownership receipt remain blocked for
investigation, as do running sweeps whose owner identity cannot be verified on
this host. Malformed receipts cannot be overwritten through recovery. A restart
alone is never evidence that the previous gateway or its agents stopped. These
sweep receipts use the existing session configuration; no schema migration is
needed.

## Resolve a stranded fleet sync

New sync operations retain their original checkout, process owner, and every
command's dispatch receipt. A gateway restart does not release an unfinished
operation's checkout reservation. In **Fleet → Sync**, select the session and
choose **Review recovery** beside a repository to inspect the saved evidence.

The gateway refuses recovery while a known owner or process group is alive,
including a surviving child after the group leader exits. It distinguishes
recorded process absence from work that cannot be verified locally. Legacy
records, another host or PID namespace, and a crash between dispatch and saving
the child process identity require the administrator to confirm separately that
all originating RU, Git, and child processes have stopped.

Inspect the repository changes, choose **Succeeded** or **Failed or incomplete**,
and explain the reviewed outcome. The API checks the evidence again before
recording it. Changed evidence requires a fresh review. Known live work and
malformed saved receipts cannot be overridden. An unresolved operation without
a trustworthy original checkout conservatively blocks all new sync admission;
changing its repository registration cannot erase that claim.

For API access, inspect `GET /ru/sync/operations/:opId/recovery`, then send
`POST /ru/sync/operations/:opId/reconcile` with the returned `expectedRevision`,
`outcome: "success" | "failed"`, and notes between 8 and 2000 characters. When
inspection returns `review_required`, include `acknowledgeUnverifiedStop: true`
only after that external review. These routes require administrator access.

Reconciliation records the operator, time, outcome, notes, and whether process
absence was verified or operator-attested. It does not execute Git, fabricate a
new commit ID, mark a checkout cloned, or repeat the sync. The original receipt,
error evidence, and repository metadata remain available. A later explicit sync
can refresh the checkout metadata after recovery.

Upgrade the database through the normal migration command before using this
feature. Migration `0028_fleet_sync_execution_receipts` adds nullable execution
receipts; existing operation history remains intact and is reviewed as legacy
work when no original execution evidence exists.

## A sync and sweep target the same checkout

Syncs and sweeps share durable checkout reservations. Admission checks both kinds
of work in the same SQLite transaction that records the new claim, including
when separate gateway processes use the same database. A pending sync, pending
sweep, active worker, or interrupted sweep can reserve a checkout. Repository
aliases and later registration changes cannot bypass its original saved path.

The conflict response identifies unfinished work; inspect its owning session
before starting more work there. Unrelated known checkouts remain available.
Unknown legacy checkout claims block admission until resolved through the
appropriate recovery flow. Sweep approval rechecks these reservations before it
starts a worker, so approval cannot override an intervening sync claim. These
checks coordinate gateway-admitted work; independently launched external tools
do not participate in the gateway's database reservations.
