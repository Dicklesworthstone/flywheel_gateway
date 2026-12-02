import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { cp, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { scannerFindings, scannerScans, scannerTriage } from "../db/schema";

const migrationsFolder = fileURLToPath(
  new URL("../db/migrations/", import.meta.url),
);

function columns(sqlite: Database, table: string): string[] {
  return sqlite
    .query<{ name: string }, []>(`PRAGMA table_info(${table})`)
    .all()
    .map((column) => column.name);
}

function expectBothFeatures(sqlite: Database): void {
  expect(columns(sqlite, "cost_records")).toContain("cache_creation_tokens");
  expect(columns(sqlite, "cost_records")).toContain("cache_creation_1h_tokens");
  expect(columns(sqlite, "cost_records")).toContain(
    "cache_creation_cost_units",
  );
  expect(columns(sqlite, "model_rate_cards")).toContain(
    "cache_creation_cost_per_1k_tokens",
  );
  expect(columns(sqlite, "model_rate_cards")).toContain(
    "cache_creation_1h_cost_per_1k_tokens",
  );
  expect(columns(sqlite, "pipeline_run_snapshots")).toEqual([
    "run_id",
    "definition",
    "execution_state",
  ]);
  expect(columns(sqlite, "pipeline_trigger_receipts")).toEqual([
    "pipeline_id",
    "trigger_type",
    "delivery_id",
    "payload_hash",
    "run_id",
    "received_at",
  ]);
  expect(columns(sqlite, "handoff_records")).toEqual([
    "id",
    "phase",
    "source_agent_id",
    "target_agent_id",
    "project_id",
    "record_json",
    "revision",
    "owner_id",
    "owner_pid",
    "owner_hostname",
    "created_at",
    "updated_at",
  ]);
  expect(columns(sqlite, "gateway_notifications")).toEqual([
    "id",
    "recipient_id",
    "created_at",
    "payload",
  ]);
  expect(columns(sqlite, "gateway_kv_store")).toEqual([
    "namespace",
    "key",
    "value_json",
    "updated_at",
  ]);
  expect(columns(sqlite, "br_mutation_intents")).toEqual([
    "id",
    "operation",
    "source_key",
    "project_root",
    "db_path",
    "input_json",
    "targets_json",
    "phase",
    "error",
    "created_at",
    "updated_at",
  ]);
  expect(columns(sqlite, "br_mutation_events")).toEqual([
    "id",
    "mutation_id",
    "source_key",
    "project_root",
    "bead_id",
    "event_type",
    "payload_json",
    "payload_hash",
    "captured_at",
  ]);
  expect(columns(sqlite, "pipeline_bead_deliveries")).toEqual([
    "event_id",
    "pipeline_id",
    "pipeline_version",
    "status",
    "attempts",
    "next_attempt_at",
    "last_error",
    "run_id",
    "created_at",
    "updated_at",
  ]);
  expect(columns(sqlite, "scanner_scans")).toEqual([
    "id",
    "project_root",
    "started_at",
    "result_json",
  ]);
  expect(columns(sqlite, "scanner_findings")).toEqual([
    "id",
    "project_root",
    "scan_id",
    "last_seen_at",
    "finding_json",
  ]);
  expect(columns(sqlite, "scanner_triage")).toEqual([
    "finding_id",
    "project_root",
    "status",
    "dismissed_by",
    "dismissed_at",
    "dismiss_reason",
    "bead_json",
    "bead_creation_status",
    "bead_creation_error",
  ]);
  for (const index of [
    "scanner_scans_project_started_idx",
    "scanner_findings_project_idx",
    "scanner_triage_project_idx",
  ]) {
    expect(
      sqlite
        .query(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?",
        )
        .get(index),
    ).toEqual({ name: index });
  }
}

test("fresh databases include pricing, pipeline snapshots and durable delivery records", () => {
  const sqlite = new Database(":memory:");
  try {
    migrate(drizzle(sqlite), { migrationsFolder });
    expectBothFeatures(sqlite);
  } finally {
    sqlite.close();
  }
});

test("pipeline migration upgrades an existing cache-pricing database without losing data", async () => {
  const directory = await mkdtemp(
    join(tmpdir(), "flywheel-pipeline-migration-"),
  );
  const previousMigrations = join(directory, "previous-migrations");
  await cp(migrationsFolder, previousMigrations, { recursive: true });
  const journalPath = join(previousMigrations, "meta", "_journal.json");
  const journal = JSON.parse(await readFile(journalPath, "utf8")) as {
    entries: { tag: string }[];
  };
  const previousIndex = journal.entries.findIndex(
    (entry) => entry.tag === "0012_cache_write_pricing",
  );
  expect(previousIndex).toBeGreaterThanOrEqual(0);
  await writeFile(
    journalPath,
    JSON.stringify({
      ...journal,
      entries: journal.entries.slice(0, previousIndex + 1),
    }),
  );

  const filename = join(directory, "gateway.db");
  const previous = new Database(filename);
  try {
    migrate(drizzle(previous), { migrationsFolder: previousMigrations });
    expect(columns(previous, "pipeline_run_snapshots")).toEqual([]);
    previous.run(`
      INSERT INTO model_rate_cards (
        id, model, provider, prompt_cost_per_1k_tokens,
        completion_cost_per_1k_tokens, cache_creation_cost_per_1k_tokens,
        cache_creation_1h_cost_per_1k_tokens, effective_date, created_at
      ) VALUES ('preserved-rate', 'claude-test', 'anthropic', 300, 1500, 375, 600, 1, 1)
    `);
    // Existing deployments initialize the control-plane KV table lazily.
    // Promoting it into migrations must preserve those settings and secrets.
    previous.exec(`CREATE TABLE gateway_kv_store (
      namespace TEXT NOT NULL, key TEXT NOT NULL,
      value_json TEXT NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY (namespace, key)
    )`);
    previous
      .query("INSERT INTO gateway_kv_store VALUES (?, ?, ?, ?)")
      .run("config", "preserved-setting", '{"enabled":false}', 42);
  } finally {
    previous.close();
  }

  const upgraded = new Database(filename);
  try {
    const db = drizzle(upgraded);
    migrate(db, { migrationsFolder });
    expectBothFeatures(upgraded);
    expect(
      upgraded
        .query(
          "SELECT cache_creation_cost_per_1k_tokens, cache_creation_1h_cost_per_1k_tokens FROM model_rate_cards WHERE id = 'preserved-rate'",
        )
        .get(),
    ).toEqual({
      cache_creation_cost_per_1k_tokens: 375,
      cache_creation_1h_cost_per_1k_tokens: 600,
    });
    expect(
      upgraded
        .query(
          "SELECT value_json, updated_at FROM gateway_kv_store WHERE namespace = ? AND key = ?",
        )
        .get("config", "preserved-setting"),
    ).toEqual({ value_json: '{"enabled":false}', updated_at: 42 });

    // A second startup must not reapply the preceding ALTER TABLE migration.
    migrate(db, { migrationsFolder });
    expect(
      upgraded
        .query("SELECT COUNT(*) AS count FROM __drizzle_migrations")
        .get(),
    ).toEqual({ count: journal.entries.length });
  } finally {
    upgraded.close();
  }
});

test("scanner migration preserves existing reviews and unresolved bead deliveries across upgrades", async () => {
  const directory = await mkdtemp(
    join(tmpdir(), "flywheel-scanner-migration-"),
  );
  const previousMigrations = join(directory, "previous-migrations");
  await cp(migrationsFolder, previousMigrations, { recursive: true });
  const journalPath = join(previousMigrations, "meta", "_journal.json");
  const journal = JSON.parse(await readFile(journalPath, "utf8")) as {
    entries: { tag: string }[];
  };
  const previousIndex = journal.entries.findIndex(
    (entry) => entry.tag === "0019_job_execution_ownership",
  );
  expect(previousIndex).toBeGreaterThanOrEqual(0);
  await writeFile(
    journalPath,
    JSON.stringify({
      ...journal,
      entries: journal.entries.slice(0, previousIndex + 1),
    }),
  );

  const sqlite = new Database(join(directory, "gateway.db"));
  try {
    const db = drizzle(sqlite);
    migrate(db, { migrationsFolder: previousMigrations });
    expect(columns(sqlite, "scanner_triage")).toEqual([]);

    // The scanner can initialize storage before the deployment runs migrations.
    // Its existing data must survive promotion to the managed schema unchanged.
    sqlite.exec(`
      CREATE TABLE scanner_scans (
        id TEXT PRIMARY KEY, project_root TEXT NOT NULL,
        started_at INTEGER NOT NULL, result_json TEXT NOT NULL
      );
      CREATE TABLE scanner_findings (
        id TEXT PRIMARY KEY, project_root TEXT NOT NULL, scan_id TEXT NOT NULL,
        last_seen_at INTEGER NOT NULL, finding_json TEXT NOT NULL
      );
      CREATE TABLE scanner_triage (
        finding_id TEXT PRIMARY KEY, project_root TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open', dismissed_by TEXT,
        dismissed_at INTEGER, dismiss_reason TEXT, bead_json TEXT,
        bead_creation_status TEXT, bead_creation_error TEXT
      );
    `);
    const projectRoot = "/work/scanner-project";
    const scanJson = JSON.stringify({
      scanId: "scan-before-upgrade",
      findings: ["fnd-reviewed"],
    });
    const findingJson = JSON.stringify({
      message: "A reviewed finding",
      status: "open",
    });
    const beadJson = JSON.stringify({
      beadId: "bd-existing",
      findingId: "fnd-reviewed",
      title: "Repair finding",
      type: "bug",
      priority: 1,
    });
    db.insert(scannerScans)
      .values({
        id: "scan-before-upgrade",
        projectRoot,
        startedAt: 123,
        resultJson: scanJson,
      })
      .run();
    db.insert(scannerFindings)
      .values({
        id: "fnd-reviewed",
        projectRoot,
        scanId: "scan-before-upgrade",
        lastSeenAt: 123,
        findingJson,
      })
      .run();
    db.insert(scannerTriage)
      .values([
        {
          findingId: "fnd-reviewed",
          projectRoot,
          status: "dismissed",
          dismissedBy: "reviewer-one",
          dismissedAt: 124,
          dismissReason: "Validated the existing parameter binding.",
          beadJson,
          beadCreationStatus: "created",
        },
        {
          findingId: "fnd-pending",
          projectRoot,
          beadCreationStatus: "pending",
        },
        {
          findingId: "fnd-uncertain",
          projectRoot,
          beadCreationStatus: "uncertain",
          beadCreationError:
            "The CLI exited before delivery could be confirmed.",
        },
      ])
      .run();

    for (let startup = 0; startup < 2; startup++) {
      migrate(db, { migrationsFolder });
      expectBothFeatures(sqlite);
      expect(db.select().from(scannerScans).all()).toEqual([
        {
          id: "scan-before-upgrade",
          projectRoot,
          startedAt: 123,
          resultJson: scanJson,
        },
      ]);
      expect(db.select().from(scannerFindings).all()).toEqual([
        {
          id: "fnd-reviewed",
          projectRoot,
          scanId: "scan-before-upgrade",
          lastSeenAt: 123,
          findingJson,
        },
      ]);
      expect(
        db
          .select()
          .from(scannerTriage)
          .where(eq(scannerTriage.findingId, "fnd-reviewed"))
          .get(),
      ).toEqual({
        findingId: "fnd-reviewed",
        projectRoot,
        status: "dismissed",
        dismissedBy: "reviewer-one",
        dismissedAt: 124,
        dismissReason: "Validated the existing parameter binding.",
        beadJson,
        beadCreationStatus: "created",
        beadCreationError: null,
      });
      for (const state of ["pending", "uncertain"]) {
        const receipt = db
          .select()
          .from(scannerTriage)
          .where(eq(scannerTriage.findingId, `fnd-${state}`))
          .get();
        expect(receipt?.status).toBe("open");
        expect(receipt?.beadCreationStatus).toBe(state);
        expect(receipt?.beadJson).toBeNull();
        expect(receipt?.beadCreationError).toBe(
          state === "pending"
            ? null
            : "The CLI exited before delivery could be confirmed.",
        );
      }
      expect(
        sqlite
          .query("SELECT COUNT(*) AS count FROM __drizzle_migrations")
          .get(),
      ).toEqual({ count: journal.entries.length });
    }
  } finally {
    sqlite.close();
  }
});
