import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";
import { quarantineStagedDatabase } from "../services/backup-activation.service";

let database: Database;

beforeEach(() => {
  database = new Database(":memory:");
});

afterEach(() => {
  database.close();
});

function createFixture(): void {
  database.exec(
    [
      "CREATE TABLE jobs (id TEXT PRIMARY KEY, status TEXT, progress_message TEXT, error_code TEXT, error_message TEXT, retry_next_at INTEGER, output TEXT)",
      "CREATE TABLE agents (id TEXT PRIMARY KEY, status TEXT, checkpoint_id TEXT)",
      "CREATE TABLE pipelines (id TEXT PRIMARY KEY, enabled INTEGER, trigger_enabled INTEGER)",
      "CREATE TABLE pipeline_schedules (id TEXT PRIMARY KEY, enabled INTEGER)",
      "CREATE TABLE pipeline_runs (id TEXT PRIMARY KEY, status TEXT, error_code TEXT, error_message TEXT)",
      "CREATE TABLE pipeline_step_results (id TEXT PRIMARY KEY, run_id TEXT, status TEXT, success INTEGER, error_code TEXT, error_message TEXT, output TEXT)",
      "CREATE TABLE pipeline_approvals (id TEXT PRIMARY KEY, run_id TEXT, status TEXT)",
      "CREATE TABLE pipeline_run_snapshots (run_id TEXT PRIMARY KEY, execution_state BLOB)",
      "CREATE TABLE approval_requests (id TEXT PRIMARY KEY, status TEXT, decision_reason TEXT)",
      "CREATE TABLE dcg_pending_exceptions (id TEXT PRIMARY KEY, status TEXT)",
      "CREATE TABLE agent_runbooks (id TEXT PRIMARY KEY, enabled INTEGER)",
      "CREATE TABLE agent_recovery_history (id TEXT PRIMARY KEY, status TEXT, block_reason TEXT, reason TEXT)",
      "CREATE TABLE alert_channels (id TEXT PRIMARY KEY, enabled INTEGER, config TEXT)",
      "CREATE TABLE alert_routing_rules (id TEXT PRIMARY KEY, enabled INTEGER)",
      "CREATE TABLE alert_deliveries (id TEXT PRIMARY KEY, status TEXT, next_retry_at INTEGER, attempts INTEGER, max_attempts INTEGER, last_error_code TEXT, last_error TEXT)",
      "CREATE TABLE audit_logs (id TEXT PRIMARY KEY, message TEXT)",
      "INSERT INTO jobs (id,status,output) VALUES ('queued','pending',NULL),('active','running','partial result'),('done','completed','receipt')",
      "INSERT INTO agents VALUES ('active','working','checkpoint-1'),('paused','paused','checkpoint-2'),('done','terminated','checkpoint-3')",
      "INSERT INTO pipelines VALUES ('workflow',1,1)",
      "INSERT INTO pipeline_schedules VALUES ('schedule',1)",
      "INSERT INTO pipeline_runs (id,status) VALUES ('active','running'),('paused','paused'),('done','completed')",
      "INSERT INTO pipeline_step_results (id,run_id,status,success,output) VALUES ('active-step','active','running',NULL,'partial'),('done-step','active','completed',1,'effect receipt')",
      "INSERT INTO pipeline_approvals VALUES ('pending','active','pending'),('historical','done','approved')",
      "INSERT INTO approval_requests (id,status) VALUES ('pending','pending'),('approved','approved'),('denied','denied')",
      "INSERT INTO dcg_pending_exceptions VALUES ('approved','approved'),('used','executed')",
      "INSERT INTO agent_runbooks VALUES ('recovery',1)",
      "INSERT INTO agent_recovery_history (id,status) VALUES ('running','running'),('waiting','pending_approval'),('done','executed')",
      "INSERT INTO alert_channels VALUES ('channel',1,'preserve credential configuration')",
      "INSERT INTO alert_routing_rules VALUES ('rule',1)",
      "INSERT INTO alert_deliveries (id,status,next_retry_at,attempts,max_attempts) VALUES ('pending','pending',123,0,3),('retry','failed',456,1,3),('sent','sent',NULL,1,3)",
      "INSERT INTO audit_logs VALUES ('audit','original action and approval evidence')",
    ].join(";"),
  );
  database.query("INSERT INTO pipeline_run_snapshots VALUES (?, ?)").run(
    "active",
    Buffer.from(
      JSON.stringify({
        approvals: {
          gate: {
            records: [{ userId: "operator", decision: "approved" }],
            deadlineAt: 1,
          },
        },
        retainedMetadata: "keep",
      }),
    ),
  );
}

function row(table: string, id: string): Record<string, unknown> {
  return database
    .query("SELECT * FROM " + table + " WHERE id = ?")
    .get(id) as Record<string, unknown>;
}

function createWebhookFixture(): void {
  database.exec(
    readFileSync(
      new URL(
        "../db/migrations/0021_durable_event_delivery.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  for (const enabled of [true, false]) {
    const id = enabled ? "enabled" : "disabled";
    database.query("INSERT INTO webhook_subscriptions VALUES (?, ?, ?, ?)").run(
      id,
      JSON.stringify({
        id,
        name: id,
        url: "https://receiver.example/webhook",
        eventTypes: ["job.completed"],
        maxRetries: 3,
        baseDelayMs: 100,
        timeoutMs: 1000,
        enabled,
        verified: true,
        challengeToken: "retained-challenge",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
      Buffer.from("opaque encrypted subscription secret"),
      1000,
    );
  }
  const fixtures = [
    { id: "queued", status: "pending", nextAt: 0, lease: null },
    {
      id: "retry",
      status: "pending",
      nextAt: Date.now() + 60_000,
      lease: null,
    },
    {
      id: "active",
      status: "delivering",
      nextAt: 0,
      lease: Date.now() + 60_000,
    },
    { id: "expired", status: "delivering", nextAt: 0, lease: 1 },
    { id: "delivered", status: "delivered", nextAt: 0, lease: null },
    { id: "dead", status: "dlq", nextAt: 0, lease: null },
    { id: "skipped", status: "skipped_disabled", nextAt: 0, lease: null },
  ];
  for (const [index, fixture] of fixtures.entries()) {
    database
      .query(
        "INSERT INTO stream_events (sequence, id, event_type, source, payload_json, created_at) VALUES (?, ?, 'job.completed', 'gateway', ?, 1000)",
      )
      .run(
        index + 1,
        `event-${fixture.id}`,
        JSON.stringify({ id: fixture.id }),
      );
    database
      .query(
        "INSERT INTO webhook_deliveries (id, subscription_id, event_sequence, status, attempts, next_attempt_at, owner, lease_until, retry_delays_json, receipt_json, last_error, created_at, updated_at) VALUES (?, 'enabled', ?, ?, 2, ?, ?, ?, '[100]', ?, 'original error', 1000, 2000)",
      )
      .run(
        fixture.id,
        index + 1,
        fixture.status,
        fixture.nextAt,
        fixture.lease === null ? null : "previous-process-owner",
        fixture.lease,
        JSON.stringify({ receiptId: fixture.id, status: fixture.status }),
      );
  }
}

describe("staged database activation quarantine", () => {
  test("prevents startup replay while preserving completed work and evidence", () => {
    createFixture();

    const report = quarantineStagedDatabase(database);

    expect(report.quarantined["jobs"]).toBe(2);
    expect(row("jobs", "queued")["status"]).toBe("paused");
    expect(row("jobs", "active")["status"]).toBe("paused");
    expect(row("jobs", "active")["output"]).toBe("partial result");
    expect(row("jobs", "done")["status"]).toBe("completed");
    expect(row("jobs", "done")["output"]).toBe("receipt");
    expect(row("agents", "active")["status"]).toBe("failed");
    expect(row("agents", "paused")["status"]).toBe("failed");
    expect(row("agents", "active")["checkpoint_id"]).toBe("checkpoint-1");
    expect(row("agents", "done")["status"]).toBe("terminated");
    expect(row("pipelines", "workflow")["enabled"]).toBe(0);
    expect(row("pipelines", "workflow")["trigger_enabled"]).toBe(0);
    expect(row("pipeline_schedules", "schedule")["enabled"]).toBe(0);
    expect(row("pipeline_runs", "active")["status"]).toBe("paused");
    expect(row("pipeline_runs", "paused")["error_code"]).toBe(
      "SNAPSHOT_RECOVERY_REVIEW_REQUIRED",
    );
    expect(row("pipeline_runs", "done")["status"]).toBe("completed");
    expect(row("pipeline_step_results", "active-step")["status"]).toBe(
      "pending",
    );
    expect(row("pipeline_step_results", "done-step")["output"]).toBe(
      "effect receipt",
    );
    expect(row("pipeline_step_results", "done-step")["status"]).toBe(
      "completed",
    );
    expect(row("pipeline_approvals", "pending")["status"]).toBe("expired");
    expect(row("pipeline_approvals", "historical")["status"]).toBe("approved");

    const snapshot = database
      .query(
        "SELECT execution_state FROM pipeline_run_snapshots WHERE run_id = 'active'",
      )
      .get() as { execution_state: string };
    expect(JSON.parse(snapshot.execution_state)).toEqual({
      approvals: {},
      retainedMetadata: "keep",
    });
    expect(row("audit_logs", "audit")["message"]).toBe(
      "original action and approval evidence",
    );
    expect(report.instructions.join(" ")).toContain("DB_FILE_NAME");
    expect(report.instructions.join(" ")).toContain("does not rewind");
  });

  test("revokes stale consent, blocks recovery, and prevents outbound alert retries", () => {
    createFixture();

    quarantineStagedDatabase(database);

    expect(row("approval_requests", "pending")["status"]).toBe("cancelled");
    expect(row("approval_requests", "approved")["status"]).toBe("cancelled");
    expect(row("approval_requests", "denied")["status"]).toBe("denied");
    expect(row("dcg_pending_exceptions", "approved")["status"]).toBe("expired");
    expect(row("dcg_pending_exceptions", "used")["status"]).toBe("executed");
    expect(row("agent_runbooks", "recovery")["enabled"]).toBe(0);
    expect(row("agent_recovery_history", "running")["status"]).toBe(
      "interrupted",
    );
    expect(row("agent_recovery_history", "running")["block_reason"]).toBe(
      "recovery_unresolved",
    );
    expect(row("agent_recovery_history", "waiting")["status"]).toBe("denied");
    expect(row("agent_recovery_history", "done")["status"]).toBe("executed");
    expect(row("alert_channels", "channel")["enabled"]).toBe(0);
    expect(row("alert_channels", "channel")["config"]).toBe(
      "preserve credential configuration",
    );
    expect(row("alert_routing_rules", "rule")["enabled"]).toBe(0);
    for (const id of ["pending", "retry"]) {
      expect(row("alert_deliveries", id)["status"]).toBe("failed");
      expect(row("alert_deliveries", id)["next_retry_at"]).toBeNull();
      expect(row("alert_deliveries", id)["attempts"]).toBe(3);
    }
    expect(row("alert_deliveries", "sent")["status"]).toBe("sent");
  });

  test("is idempotent and preserves the first recovery explanation", () => {
    createFixture();
    quarantineStagedDatabase(database);
    const firstReason = row("jobs", "active")["error_message"];

    const repeated = quarantineStagedDatabase(database);

    expect(
      Object.values(repeated.quarantined).every((count) => count === 0),
    ).toBe(true);
    expect(row("jobs", "active")["error_message"]).toBe(firstReason);
  });

  test("disables restored context automation and retains unresolved mutation evidence", () => {
    database.exec(
      "CREATE TABLE agent_context_policies (agent_id TEXT PRIMARY KEY, enabled INTEGER, revision INTEGER, config_json TEXT);" +
        "CREATE TABLE agent_context_attempts (id TEXT PRIMARY KEY, status TEXT, error TEXT, completed_at TEXT, acknowledged_at TEXT, acknowledged_by TEXT, record_json TEXT);" +
        "INSERT INTO agent_context_policies VALUES ('source',1,4,'{\"targetReduction\":0.3}'),('disabled',0,2,'{}');" +
        "INSERT INTO agent_context_attempts VALUES ('active','running',NULL,NULL,NULL,NULL,'{\"checkpointId\":\"safety-checkpoint\"}'),('done','applied',NULL,'before-recovery',NULL,NULL,'{\"replacementAgentId\":\"replacement\"}');",
    );

    const report = quarantineStagedDatabase(database);
    const policies = database
      .query(
        "SELECT agent_id, enabled, revision, config_json FROM agent_context_policies ORDER BY agent_id",
      )
      .all();
    expect(policies).toEqual([
      { agent_id: "disabled", enabled: 0, revision: 2, config_json: "{}" },
      {
        agent_id: "source",
        enabled: 0,
        revision: 5,
        config_json: '{"targetReduction":0.3}',
      },
    ]);
    expect(report.quarantined["agent_context_policies"]).toBe(1);
    expect(report.quarantined["agent_context_attempts"]).toBe(1);
    expect(row("agent_context_attempts", "active")).toMatchObject({
      status: "interrupted",
      acknowledged_at: null,
      acknowledged_by: null,
      record_json: '{"checkpointId":"safety-checkpoint"}',
    });
    expect(row("agent_context_attempts", "active")["error"]).toContain(
      "Review effects",
    );
    expect(row("agent_context_attempts", "done")["status"]).toBe("applied");
    expect(row("agent_context_attempts", "done")["record_json"]).toContain(
      "replacement",
    );
    expect(
      Object.values(quarantineStagedDatabase(database).quarantined),
    ).toEqual([0, 0]);
  });

  test("rolls back every quarantine change when a known table is incompatible", () => {
    database.exec(
      "CREATE TABLE jobs (id TEXT, status TEXT, progress_message TEXT, error_code TEXT, error_message TEXT, retry_next_at INTEGER); INSERT INTO jobs (id,status) VALUES ('active','running'); CREATE TABLE pipelines (id TEXT, enabled INTEGER)",
    );

    expect(() => quarantineStagedDatabase(database)).toThrow();

    expect(row("jobs", "active")["status"]).toBe("running");
    expect(row("jobs", "active")["error_code"]).toBeNull();
  });

  test("quarantines unmaterialized gateway captures while preserving source snapshots and legacy replay history", () => {
    const migration = (name: string) =>
      database.exec(
        readFileSync(
          new URL("../db/migrations/" + name, import.meta.url),
          "utf8",
        ),
      );
    migration("0011_durable_ws_replay.sql");
    database
      .query(
        "INSERT INTO ws_event_log (id,channel,cursor,sequence,message_type,payload,created_at) VALUES ('legacy','system:jobs','old-cursor',0,'job.completed','{}',1000)",
      )
      .run();
    // An older staged database remains recoverable before capture columns exist.
    expect(() => quarantineStagedDatabase(database)).not.toThrow();
    migration("0021_durable_event_delivery.sql");
    migration("0022_durable_gateway_capture.sql");
    expect(row("ws_event_log", "legacy")["stream_capture_state"]).toBe(
      "not_requested",
    );

    const snapshot = JSON.stringify({
      timestamp: 1000123,
      recipients: [{ id: "original-recipient", status: "pending" }],
      metadata: { correlationId: "original-correlation" },
    });
    for (const state of [
      "pending",
      "blocked",
      "captured",
      "quarantined",
      "discarded",
    ]) {
      database
        .query(
          "INSERT INTO ws_event_log (id,channel,cursor,sequence,message_type,payload,created_at,stream_capture_state,stream_capture_json,stream_capture_error) VALUES (?,'system:jobs',?,1,'job.completed',?,1000,?,?,?)",
        )
        .run(
          state,
          "cursor-" + state,
          '{"jobId":"retained-source"}',
          state,
          snapshot,
          "prior-" + state,
        );
    }
    const settled = ["captured", "quarantined", "discarded", "legacy"].map(
      (id) => row("ws_event_log", id),
    );
    const report = quarantineStagedDatabase(database);
    expect(report.quarantined["ws_event_log"]).toBe(2);
    for (const id of ["pending", "blocked"]) {
      expect(row("ws_event_log", id)).toMatchObject({
        id,
        stream_capture_state: "quarantined",
        stream_capture_json: snapshot,
        payload: '{"jobId":"retained-source"}',
        cursor: "cursor-" + id,
      });
      expect(row("ws_event_log", id)["stream_capture_error"]).toContain(
        "SNAPSHOT_RECOVERY_REVIEW_REQUIRED",
      );
    }
    expect(
      ["captured", "quarantined", "discarded", "legacy"].map((id) =>
        row("ws_event_log", id),
      ),
    ).toEqual(settled);
    expect(
      database
        .query(
          "SELECT count(*) AS count FROM ws_event_log WHERE stream_capture_state = 'pending'",
        )
        .get(),
    ).toEqual({ count: 0 });
    expect(quarantineStagedDatabase(database).quarantined["ws_event_log"]).toBe(
      0,
    );
    expect(report.instructions.join(" ")).toContain("/events/capture");
  });

  test("quarantines restored webhooks without replaying uncertain receiver effects", () => {
    createFixture();
    createWebhookFixture();
    const originalSubscription = row("webhook_subscriptions", "enabled");
    const disabledSubscription = row("webhook_subscriptions", "disabled");
    const completed = ["delivered", "dead", "skipped"].map((id) =>
      row("webhook_deliveries", id),
    );
    const originalEvents = database.query("SELECT * FROM stream_events").all();

    const report = quarantineStagedDatabase(database);

    expect(report.quarantined["webhook_subscriptions"]).toBe(1);
    expect(report.quarantined["webhook_deliveries"]).toBe(4);
    const recoveredSubscription = row("webhook_subscriptions", "enabled");
    expect(JSON.parse(recoveredSubscription["config_json"] as string)).toEqual({
      ...JSON.parse(originalSubscription["config_json"] as string),
      enabled: false,
      updatedAt: expect.any(String),
    });
    expect(recoveredSubscription["secret_ciphertext"]).toEqual(
      originalSubscription["secret_ciphertext"],
    );
    expect(row("webhook_subscriptions", "disabled")).toEqual(
      disabledSubscription,
    );
    for (const id of ["queued", "retry", "active", "expired"]) {
      const delivery = row("webhook_deliveries", id);
      expect(delivery).toMatchObject({
        id,
        subscription_id: "enabled",
        status: "dlq",
        attempts: 2,
        next_attempt_at: 0,
        owner: null,
        lease_until: null,
        retry_delays_json: "[100]",
        receipt_json: null,
        created_at: 1000,
      });
      expect(delivery["last_error"]).toContain(
        "SNAPSHOT_RECOVERY_REVIEW_REQUIRED",
      );
      expect(delivery["last_error"]).toContain("Review effects");
      expect(delivery["updated_at"]).toBeGreaterThan(2000);
    }
    expect(
      database
        .query(
          "SELECT id FROM webhook_deliveries WHERE (status = 'pending' AND next_attempt_at <= ?) OR (status = 'delivering' AND lease_until <= ?)",
        )
        .all(Date.now() + 120_000, Date.now() + 120_000),
    ).toEqual([]);
    expect(
      ["delivered", "dead", "skipped"].map((id) =>
        row("webhook_deliveries", id),
      ),
    ).toEqual(completed);
    expect(database.query("SELECT * FROM stream_events").all()).toEqual(
      originalEvents,
    );
    const quarantinedDeliveries = database
      .query("SELECT * FROM webhook_deliveries")
      .all();
    expect(
      Object.values(quarantineStagedDatabase(database).quarantined).every(
        (count) => count === 0,
      ),
    ).toBe(true);
    expect(database.query("SELECT * FROM webhook_deliveries").all()).toEqual(
      quarantinedDeliveries,
    );
    expect(report.instructions.join(" ")).toContain("receiver effects");
    expect(report.instructions.join(" ")).toContain("delivery IDs");
  });

  test.each([
    "{broken",
    "[]",
    '{"enabled":"true"}',
  ])("refuses invalid restored webhook configuration and rolls back all work: %s", (config) => {
    createFixture();
    createWebhookFixture();
    database
      .query("UPDATE webhook_subscriptions SET config_json = ? WHERE id = ?")
      .run(config, "disabled");
    const enabledSubscription = row("webhook_subscriptions", "enabled");
    const activeDelivery = row("webhook_deliveries", "active");

    expect(() => quarantineStagedDatabase(database)).toThrow();

    expect(row("jobs", "active")["status"]).toBe("running");
    expect(row("webhook_subscriptions", "enabled")).toEqual(
      enabledSubscription,
    );
    expect(row("webhook_deliveries", "active")).toEqual(activeDelivery);
  });
});
