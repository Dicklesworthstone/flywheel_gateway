/**
 * Protected instance database snapshots and validated staged recovery.
 *
 * Contains every workspace and private data. Local artifacts stay owner-only;
 * there is no raw download export. Staging never replaces the live database.
 */
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statfsSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { ulid } from "ulid";
import { z } from "zod";
import { sqlite } from "../db";
import {
  quarantineStagedDatabase,
  recoveryQuarantineInstructions,
  stageHasCopiedApprovalGates,
  stageHasCopiedWebhookWaits,
} from "./backup-activation.service";
import { withScheduledSnapshotReader } from "./instance-backup-schedule";

export const CreateInstanceBackupSchema = z
  .object({
    scope: z.literal("instance"),
    label: z.string().trim().min(1).max(120).default("manual-backup"),
  })
  .strict();
export const StageInstanceBackupSchema = z.object({}).strict();

const BackupIdSchema = z.string().regex(/^bkp_[0-9A-HJKMNP-TV-Z]{26}$/);
export const StageIdSchema = z.string().regex(/^stage_[0-9A-HJKMNP-TV-Z]{26}$/);
const ChecksumSchema = z.string().regex(/^[a-f0-9]{64}$/);
const ManifestSchema = z
  .object({
    formatVersion: z.literal(1),
    id: BackupIdSchema,
    scope: z.literal("instance"),
    label: z.string().min(1).max(120),
    createdAt: z.string().datetime(),
    status: z.literal("ready"),
    integrityCheck: z.literal("ok"),
    sqliteIntegrityDetail: z.literal("ok"),
    checksumSha256: ChecksumSchema,
    schemaSha256: ChecksumSchema,
    migrationSha256: ChecksumSchema,
    snapshotBytes: z.number().int().positive().safe(),
    sqliteVersion: z.string().min(1),
    tableCount: z.number().int().nonnegative(),
    eventLogCount: z.number().int().nonnegative(),
    storage: z.literal("protected_local"),
    encryption: z.literal("none"),
    containsPrivateData: z.literal(true),
    excludes: z.array(z.string()),
  })
  .strict();

export type InstanceBackupManifest = z.infer<typeof ManifestSchema>;
export type ScheduledSnapshotReceipt = Pick<
  InstanceBackupManifest,
  "id" | "checksumSha256" | "snapshotBytes"
>;

export interface StagedDatabaseRecovery {
  stageId: string;
  backupId: string;
  status: "staged";
  activated: false;
  integrityVerified: true;
  databasePath: string;
  checksumSha256: string;
  createdAt: string;
  quarantine: { quarantined: Record<string, number>; instructions: string[] };
  startup: {
    environment: {
      DB_FILE_NAME: string;
      DB_AUTO_MIGRATE: "false";
      RUNBOOK_AUTO_RECOVERY_ENABLED: "false";
      NTM_ENABLED: "false";
    };
    instructions: string[];
  };
}

export type StagedRecoverySummary = Pick<
  StagedDatabaseRecovery,
  "stageId" | "backupId" | "createdAt"
>;
const StageManifestSchema = z.object({
  stageId: StageIdSchema,
  backupId: BackupIdSchema,
  status: z.literal("staged"),
  activated: z.literal(false),
  integrityVerified: z.literal(true),
  databasePath: z.string(),
  checksumSha256: ChecksumSchema,
  createdAt: z.string().datetime(),
  quarantine: z.object({
    quarantined: z.record(z.string(), z.number().int().nonnegative()),
    instructions: z.array(z.string()),
  }),
  startup: z.object({
    environment: z
      .object({
        DB_FILE_NAME: z.string(),
        DB_AUTO_MIGRATE: z.literal("false"),
        RUNBOOK_AUTO_RECOVERY_ENABLED: z.literal("false"),
        NTM_ENABLED: z.literal("false"),
      })
      .strict(),
    instructions: z.array(z.string()),
  }),
});

function stagedStartup(
  databasePath: string,
  quarantineInstructions: string[],
): StagedDatabaseRecovery["startup"] {
  return {
    environment: {
      DB_FILE_NAME: databasePath,
      DB_AUTO_MIGRATE: "false",
      RUNBOOK_AUTO_RECOVERY_ENABLED: "false",
      NTM_ENABLED: "false",
    },
    instructions: [
      "Stop every gateway process that uses the original instance before starting a recovered instance.",
      "Use the same gateway version and set the listed startup environment variables in the gateway service.",
      "Keep the original database and snapshot for rollback. This operation has not changed the live database.",
      "External configuration, credentials, working trees, and external agent processes are not restored.",
      ...quarantineInstructions,
    ],
  };
}

export class InstanceBackupError extends Error {
  constructor(
    public readonly code:
      | "INVALID_BACKUP_ID"
      | "BACKUP_NOT_FOUND"
      | "BACKUP_MANIFEST_INVALID"
      | "BACKUP_INTEGRITY_FAILED"
      | "BACKUP_SCHEMA_INCOMPATIBLE"
      | "BACKUP_STAGE_ACTIVE"
      | "BACKUP_STORAGE_UNSAFE"
      | "BACKUP_STORAGE_FULL"
      | "BACKUP_OPERATION_FAILED",
    message: string,
    public readonly status: 400 | 404 | 409 | 422 | 500 | 507 = 409,
  ) {
    super(message);
    this.name = "InstanceBackupError";
  }
}

function isMissing(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT",
  );
}
function ownedByCurrentUser(uid: number): boolean {
  return typeof process.getuid !== "function" || uid === process.getuid();
}
function ensurePrivateDirectory(path: string, create = true): string {
  if (create) mkdirSync(path, { recursive: true, mode: 0o700 });
  const info = lstatSync(path);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    !ownedByCurrentUser(info.uid) ||
    (info.mode & 0o077) !== 0
  ) {
    throw new InstanceBackupError(
      "BACKUP_STORAGE_UNSAFE",
      "Backup directories must belong to the gateway user, have mode 0700, and not be symlinks",
    );
  }
  return realpathSync(path);
}
function openPrivateFile(path: string): number {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ELOOP"
    ) {
      throw new InstanceBackupError(
        "BACKUP_STORAGE_UNSAFE",
        "Backup files cannot be symbolic links",
      );
    }
    throw error;
  }
  const info = fstatSync(fd);
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    !ownedByCurrentUser(info.uid) ||
    (info.mode & 0o077) !== 0
  ) {
    closeSync(fd);
    throw new InstanceBackupError(
      "BACKUP_STORAGE_UNSAFE",
      "Backup files must belong to the gateway user, have mode 0600, and not be links",
    );
  }
  return fd;
}
function createPrivateFile(path: string): number {
  return openSync(
    path,
    constants.O_RDWR |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    0o600,
  );
}
function syncDirectory(path: string): void {
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function publishJson(path: string, value: unknown): void {
  const pending = path + ".pending";
  const fd = createPrivateFile(pending);
  try {
    writeFileSync(fd, JSON.stringify(value, null, 2) + "\n", "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  if (existsSync(path)) {
    throw new InstanceBackupError(
      "BACKUP_STORAGE_UNSAFE",
      "Refusing to replace an existing recovery manifest",
    );
  }
  renameSync(pending, path);
  syncDirectory(dirname(path));
}
function fingerprintFile(path: string): {
  checksumSha256: string;
  bytes: number;
} {
  const fd = openPrivateFile(path);
  try {
    const before = fstatSync(fd);
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let bytes = 0;
    while (true) {
      const count = readSync(fd, buffer, 0, buffer.length, null);
      if (count === 0) break;
      hash.update(buffer.subarray(0, count));
      bytes += count;
    }
    const after = fstatSync(fd);
    if (
      bytes !== before.size ||
      after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs
    ) {
      throw new InstanceBackupError(
        "BACKUP_INTEGRITY_FAILED",
        "Snapshot changed while its checksum was being verified",
        422,
      );
    }
    return { checksumSha256: hash.digest("hex"), bytes };
  } finally {
    closeSync(fd);
  }
}
function copyPrivateFile(source: string, destination: string): void {
  const sourceFd = openPrivateFile(source);
  let destinationFd: number | undefined;
  try {
    destinationFd = createPrivateFile(destination);
    const buffer = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const count = readSync(sourceFd, buffer, 0, buffer.length, null);
      if (count === 0) break;
      let written = 0;
      while (written < count) {
        const progress = writeSync(
          destinationFd,
          buffer,
          written,
          count - written,
        );
        if (progress === 0)
          throw new Error("Could not finish writing the staged database");
        written += progress;
      }
    }
    fsyncSync(destinationFd);
  } finally {
    closeSync(sourceFd);
    if (destinationFd !== undefined) closeSync(destinationFd);
  }
}
function hashJson(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
function hasTable(database: Database, name: string): boolean {
  return Boolean(
    database
      .query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?")
      .get(name),
  );
}
function databaseIdentity(database: Database): {
  schemaSha256: string;
  migrationSha256: string;
  sqliteVersion: string;
  tableCount: number;
  eventLogCount: number;
} {
  const schema = database
    .query(
      "SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
    )
    .all() as {
    type: string;
    name: string;
    tbl_name: string;
    sql: string | null;
  }[];
  const userVersion = database.query("PRAGMA user_version").get();
  const applicationId = database.query("PRAGMA application_id").get();
  const migrations = hasTable(database, "__drizzle_migrations")
    ? database.query('SELECT * FROM "__drizzle_migrations" ORDER BY id').all()
    : null;
  const version = database
    .query("SELECT sqlite_version() AS version")
    .get() as { version: string };
  const eventLogCount = hasTable(database, "ws_event_log")
    ? (
        database.query("SELECT count(*) AS count FROM ws_event_log").get() as {
          count: number;
        }
      ).count
    : 0;
  return {
    schemaSha256: hashJson({ schema, userVersion, applicationId }),
    migrationSha256: hashJson(migrations),
    sqliteVersion: version.version,
    tableCount: schema.filter((entry) => entry.type === "table").length,
    eventLogCount,
  };
}
function verifyDatabase(database: Database): void {
  try {
    const rows = database.query("PRAGMA integrity_check").all() as {
      integrity_check?: string;
    }[];
    if (rows.length !== 1 || rows[0]?.integrity_check !== "ok") {
      throw new InstanceBackupError(
        "BACKUP_INTEGRITY_FAILED",
        "SQLite integrity_check did not return ok",
        422,
      );
    }
    if (database.query("PRAGMA foreign_key_check").get()) {
      throw new InstanceBackupError(
        "BACKUP_INTEGRITY_FAILED",
        "SQLite foreign_key_check found invalid references",
        422,
      );
    }
  } catch (error) {
    if (error instanceof InstanceBackupError) throw error;
    throw new InstanceBackupError(
      "BACKUP_INTEGRITY_FAILED",
      "SQLite could not validate the database",
      422,
    );
  }
}
function assertSpace(directory: string, bytes: number): void {
  const capacity = statfsSync(directory);
  const available = Number(capacity.bavail) * Number(capacity.bsize);
  // Allow room for a journal and metadata without exhausting the volume.
  if (
    !Number.isFinite(bytes) ||
    bytes < 0 ||
    available < bytes * 2 + 4 * 1024 * 1024
  ) {
    throw new InstanceBackupError(
      "BACKUP_STORAGE_FULL",
      "Insufficient free space for a verified database snapshot",
      507,
    );
  }
}
function checkedBackupId(id: string): string {
  const parsed = BackupIdSchema.safeParse(id);
  if (!parsed.success)
    throw new InstanceBackupError(
      "INVALID_BACKUP_ID",
      "Invalid instance backup ID",
      400,
    );
  return parsed.data;
}

/** Uses a real SQLite connection; no in-memory catalog or caller-supplied data. */
export class InstanceBackupService {
  constructor(
    private readonly options: { database: Database; directory: string },
  ) {}

  private root(): string {
    return ensurePrivateDirectory(resolve(this.options.directory));
  }
  private directory(id: string): string {
    const path = join(this.root(), checkedBackupId(id));
    try {
      return ensurePrivateDirectory(path, false);
    } catch (error) {
      if (isMissing(error))
        throw new InstanceBackupError(
          "BACKUP_NOT_FOUND",
          "Instance backup not found",
          404,
        );
      throw error;
    }
  }
  get(id: string): InstanceBackupManifest {
    return this.readManifest(this.directory(id), id);
  }
  private readManifest(directory: string, id: string): InstanceBackupManifest {
    const path = join(directory, "manifest.json");
    let fd: number;
    try {
      fd = openPrivateFile(path);
    } catch (error) {
      if (isMissing(error))
        throw new InstanceBackupError(
          "BACKUP_NOT_FOUND",
          "Instance backup manifest not found",
          404,
        );
      throw error;
    }
    try {
      if (fstatSync(fd).size > 256 * 1024) {
        throw new InstanceBackupError(
          "BACKUP_MANIFEST_INVALID",
          "Backup manifest exceeds the supported size",
        );
      }
      const parsed = ManifestSchema.safeParse(
        JSON.parse(readFileSync(fd, "utf8")),
      );
      if (!parsed.success || parsed.data.id !== id) {
        throw new InstanceBackupError(
          "BACKUP_MANIFEST_INVALID",
          "Backup manifest is incompatible or malformed",
        );
      }
      return parsed.data;
    } catch (error) {
      if (error instanceof InstanceBackupError) throw error;
      throw new InstanceBackupError(
        "BACKUP_MANIFEST_INVALID",
        "Backup manifest is not valid JSON",
      );
    } finally {
      closeSync(fd);
    }
  }
  list(): InstanceBackupManifest[] {
    const root = this.root();
    const manifests: InstanceBackupManifest[] = [];
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!BackupIdSchema.safeParse(entry.name).success) continue;
      try {
        manifests.push(this.get(entry.name));
      } catch (error) {
        // Interrupted creation has no published manifest and is not ready.
        if (
          error instanceof InstanceBackupError &&
          error.code === "BACKUP_NOT_FOUND"
        )
          continue;
        throw error;
      }
    }
    return manifests.sort(
      (a, b) =>
        b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
    );
  }
  /** Only a SQLite receipt written for a verified scheduler claim authorizes retirement. */
  scheduledSnapshotState(
    receipt: ScheduledSnapshotReceipt,
    verifyChecksum = false,
  ): "ready" | "retiring" | "missing" {
    const root = this.root();
    const id = checkedBackupId(receipt.id);
    const visible = join(root, id);
    const retired = join(root, ".retiring-" + id);
    const present = (directory: string): boolean => {
      try {
        ensurePrivateDirectory(directory, false);
        return true;
      } catch (error) {
        if (isMissing(error)) return false;
        throw error;
      }
    };
    const live = present(visible);
    const retiring = present(retired);
    if (live && retiring)
      throw new InstanceBackupError(
        "BACKUP_STORAGE_UNSAFE",
        "Both active and retiring snapshot directories exist",
      );
    if (!live && !retiring) return "missing";
    const directory = live ? visible : retired;
    const names = readdirSync(directory);
    if (
      names.some(
        (name) => name !== "database.sqlite" && name !== "manifest.json",
      )
    ) {
      throw new InstanceBackupError(
        "BACKUP_STORAGE_UNSAFE",
        "Snapshot directory contains files outside the verified backup",
      );
    }
    if (retiring && names.length === 0) return "retiring";
    const manifest = this.readManifest(directory, id);
    if (
      manifest.checksumSha256 !== receipt.checksumSha256 ||
      manifest.snapshotBytes !== receipt.snapshotBytes
    ) {
      throw new InstanceBackupError(
        "BACKUP_INTEGRITY_FAILED",
        "Snapshot no longer matches its scheduled backup receipt",
        422,
      );
    }
    if (live || names.includes("database.sqlite")) {
      const path = join(directory, "database.sqlite");
      const fd = openPrivateFile(path);
      try {
        if (fstatSync(fd).size !== receipt.snapshotBytes) {
          throw new InstanceBackupError(
            "BACKUP_INTEGRITY_FAILED",
            "Scheduled snapshot size differs from its verified receipt",
            422,
          );
        }
      } finally {
        closeSync(fd);
      }
      if (
        verifyChecksum &&
        fingerprintFile(path).checksumSha256 !== receipt.checksumSha256
      ) {
        throw new InstanceBackupError(
          "BACKUP_INTEGRITY_FAILED",
          "Scheduled recovery point failed checksum verification",
          422,
        );
      }
    }
    return live ? "ready" : "retiring";
  }
  retireScheduledSnapshot(receipt: ScheduledSnapshotReceipt): boolean {
    const state = this.scheduledSnapshotState(receipt);
    if (state === "missing") return false;
    const root = this.root();
    const retired = join(root, ".retiring-" + receipt.id);
    if (state === "ready") {
      renameSync(join(root, receipt.id), retired);
      syncDirectory(root);
    }
    // Remove only inspected files. Keep the manifest until the data unlink is
    // durable, so an interrupted retirement can verify the receipt and resume.
    const names = readdirSync(retired);
    if (names.includes("database.sqlite")) {
      unlinkSync(join(retired, "database.sqlite"));
      syncDirectory(retired);
    }
    if (names.includes("manifest.json"))
      unlinkSync(join(retired, "manifest.json"));
    rmdirSync(retired);
    syncDirectory(root);
    return true;
  }
  private readStage(stages: string, id: string): StagedDatabaseRecovery {
    try {
      const directory = ensurePrivateDirectory(join(stages, id), false);
      const databasePath = join(directory, "database.sqlite");
      const fd = openPrivateFile(join(directory, "manifest.json"));
      try {
        if (fstatSync(fd).size > 256 * 1024) {
          throw new InstanceBackupError(
            "BACKUP_MANIFEST_INVALID",
            "Staged recovery manifest exceeds the supported size",
          );
        }
        const parsed = StageManifestSchema.safeParse(
          JSON.parse(readFileSync(fd, "utf8")),
        );
        if (
          !parsed.success ||
          parsed.data.stageId !== id ||
          parsed.data.databasePath !== databasePath ||
          parsed.data.startup.environment.DB_FILE_NAME !== databasePath
        ) {
          throw new InstanceBackupError(
            "BACKUP_MANIFEST_INVALID",
            "Invalid staged recovery manifest or startup environment",
          );
        }
        const saved = parsed.data;
        // Historical versions had fewer quarantine instructions. Only return
        // instructions issued by this gateway and recorded for that stage.
        const instructions = recoveryQuarantineInstructions().filter((line) =>
          saved.quarantine.instructions.includes(line),
        );
        return {
          ...saved,
          databasePath,
          quarantine: {
            quarantined: saved.quarantine.quarantined,
            instructions,
          },
          startup: stagedStartup(databasePath, instructions),
        };
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      if (error instanceof InstanceBackupError) throw error;
      if (isMissing(error))
        throw new InstanceBackupError(
          "BACKUP_NOT_FOUND",
          "Staged recovery manifest not found",
          404,
        );
      if (error instanceof SyntaxError)
        throw new InstanceBackupError(
          "BACKUP_MANIFEST_INVALID",
          "Staged recovery manifest is not valid JSON",
        );
      throw error;
    }
  }
  listStages(
    limit: number,
    startingAfter?: string,
  ): { items: StagedRecoverySummary[]; hasMore: boolean; nextCursor?: string } {
    const items: StagedRecoverySummary[] = [];
    let stages: string;
    try {
      stages = ensurePrivateDirectory(join(this.root(), "staged"), false);
    } catch (error) {
      if (isMissing(error)) return { items, hasMore: false };
      throw error;
    }
    const ids = readdirSync(stages, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() &&
          StageIdSchema.safeParse(entry.name).success &&
          (startingAfter === undefined || entry.name < startingAfter),
      )
      .map((entry) => entry.name)
      .sort()
      .reverse();
    for (const id of ids) {
      try {
        const { stageId, backupId, createdAt } = this.readStage(stages, id);
        if (items.length === limit)
          return {
            items,
            hasMore: true,
            nextCursor: items[items.length - 1]!.stageId,
          };
        items.push({ stageId, backupId, createdAt });
      } catch (error) {
        // One failed or interrupted staging operation cannot hide its siblings.
        if (
          error instanceof InstanceBackupError &&
          [
            "BACKUP_NOT_FOUND",
            "BACKUP_MANIFEST_INVALID",
            "BACKUP_STORAGE_UNSAFE",
          ].includes(error.code)
        )
          continue;
        throw error;
      }
    }
    return { items, hasMore: false };
  }
  verifyStage(id: string): StagedDatabaseRecovery {
    if (!StageIdSchema.safeParse(id).success)
      throw new InstanceBackupError(
        "INVALID_BACKUP_ID",
        "Invalid staged recovery ID",
        400,
      );
    try {
      const stages = ensurePrivateDirectory(join(this.root(), "staged"), false);
      const stage = this.readStage(stages, id);
      const path = stage.databasePath;
      const main = this.options.database
        .query<{ file: string }, []>(
          "SELECT file FROM pragma_database_list WHERE name = 'main'",
        )
        .get();
      if (main?.file && realpathSync(main.file) === path) {
        throw new InstanceBackupError(
          "BACKUP_STAGE_ACTIVE",
          "This staged copy is the running database",
        );
      }
      const assertOffline = () => {
        for (const suffix of ["-wal", "-shm", "-journal"]) {
          try {
            lstatSync(path + suffix);
          } catch (error) {
            if (isMissing(error)) continue;
            throw error;
          }
          throw new InstanceBackupError(
            "BACKUP_STAGE_ACTIVE",
            "Staged database has a WAL or journal. Review the active database separately.",
          );
        }
      };
      assertOffline();
      const fd = openPrivateFile(path);
      try {
        // Opening even a read-only WAL database can create sidecars. Check its
        // file format first so a verification request leaves the copy untouched.
        const header = Buffer.alloc(20);
        if (readSync(fd, header, 0, header.length, 0) !== header.length) {
          throw new InstanceBackupError(
            "BACKUP_INTEGRITY_FAILED",
            "Staged database is incomplete",
            422,
          );
        }
        if (header[18] === 2 || header[19] === 2)
          throw new InstanceBackupError(
            "BACKUP_STAGE_ACTIVE",
            "Staged database uses WAL mode",
          );
      } finally {
        closeSync(fd);
      }
      const archived = new Database(path, { readonly: true, strict: true });
      try {
        verifyDatabase(archived);
        const identity = databaseIdentity(archived);
        const live = databaseIdentity(this.options.database);
        if (
          identity.schemaSha256 !== live.schemaSha256 ||
          identity.migrationSha256 !== live.migrationSha256
        ) {
          throw new InstanceBackupError(
            "BACKUP_SCHEMA_INCOMPATIBLE",
            "Staged database schema or migration history differs from the running gateway",
          );
        }
        if (
          hasTable(archived, "pipeline_approval_gates") &&
          stageHasCopiedApprovalGates(archived)
        ) {
          throw new InstanceBackupError(
            "BACKUP_INTEGRITY_FAILED",
            "This recovery contains pre-snapshot approval gates. Stage a fresh copy before cutover.",
            422,
          );
        }
        if (
          hasTable(archived, "pipeline_webhook_waits") &&
          stageHasCopiedWebhookWaits(
            archived,
            stage.quarantine.quarantined["pipeline_webhook_waits"] ?? 0,
          )
        ) {
          throw new InstanceBackupError(
            "BACKUP_INTEGRITY_FAILED",
            "This recovery contains pre-snapshot pipeline callback IDs. Stage a fresh copy before cutover.",
            422,
          );
        }
      } finally {
        archived.close();
      }
      if (fingerprintFile(path).checksumSha256 !== stage.checksumSha256) {
        throw new InstanceBackupError(
          "BACKUP_INTEGRITY_FAILED",
          "Staged database differs from its published checksum",
          422,
        );
      }
      assertOffline();
      return stage;
    } catch (error) {
      if (error instanceof InstanceBackupError) throw error;
      if (isMissing(error))
        throw new InstanceBackupError(
          "BACKUP_NOT_FOUND",
          "Staged database or recovery directory not found",
          404,
        );
      throw new InstanceBackupError(
        "BACKUP_INTEGRITY_FAILED",
        "Staged database could not be opened and verified",
        422,
      );
    }
  }
  create(
    input: z.input<typeof CreateInstanceBackupSchema>,
    reservedId?: string,
  ): InstanceBackupManifest {
    const parsed = CreateInstanceBackupSchema.parse(input);
    verifyDatabase(this.options.database);
    const root = this.root();
    const pageCount = this.options.database
      .query("PRAGMA page_count")
      .get() as { page_count: number };
    const pageSize = this.options.database.query("PRAGMA page_size").get() as {
      page_size: number;
    };
    assertSpace(root, pageCount.page_count * pageSize.page_size);
    const id =
      reservedId === undefined
        ? "bkp_" + ulid()
        : BackupIdSchema.parse(reservedId);
    const directory = join(root, id);
    mkdirSync(directory, { mode: 0o700 });
    const snapshotPath = join(directory, "database.sqlite");
    closeSync(createPrivateFile(snapshotPath));
    try {
      // Includes committed WAL contents; the live database is not replaced.
      this.options.database.query("VACUUM main INTO ?").run(snapshotPath);
      const snapshot = new Database(snapshotPath, { strict: true });
      let identity: ReturnType<typeof databaseIdentity>;
      try {
        snapshot.exec("PRAGMA journal_mode = DELETE");
        verifyDatabase(snapshot);
        identity = databaseIdentity(snapshot);
      } finally {
        snapshot.close();
      }
      const fd = openPrivateFile(snapshotPath);
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      const fingerprint = fingerprintFile(snapshotPath);
      const manifest: InstanceBackupManifest = {
        formatVersion: 1,
        id,
        scope: "instance",
        label: parsed.label,
        createdAt: new Date().toISOString(),
        status: "ready",
        integrityCheck: "ok",
        sqliteIntegrityDetail: "ok",
        checksumSha256: fingerprint.checksumSha256,
        ...identity,
        snapshotBytes: fingerprint.bytes,
        storage: "protected_local",
        encryption: "none",
        containsPrivateData: true,
        excludes: [
          "External configuration files and environment variables",
          "Provider credential files and external secret stores",
          "Working tree files and external agent processes",
        ],
      };
      publishJson(join(directory, "manifest.json"), manifest);
      syncDirectory(root);
      return manifest;
    } catch (error) {
      if (error instanceof InstanceBackupError) throw error;
      throw new InstanceBackupError(
        "BACKUP_OPERATION_FAILED",
        "Could not finish the database snapshot; no ready manifest was published",
        500,
      );
    }
  }
  stage(id: string): StagedDatabaseRecovery {
    if (hasTable(this.options.database, "gateway_kv_store")) {
      return withScheduledSnapshotReader(
        this.options.database,
        checkedBackupId(id),
        () => this.stageSnapshot(id),
      );
    }
    return this.stageSnapshot(id);
  }
  private stageSnapshot(id: string): StagedDatabaseRecovery {
    const manifest = this.get(id);
    const snapshotPath = join(this.directory(id), "database.sqlite");
    let archived: ReturnType<typeof databaseIdentity>;
    try {
      const stored = fingerprintFile(snapshotPath);
      if (
        stored.bytes !== manifest.snapshotBytes ||
        stored.checksumSha256 !== manifest.checksumSha256
      ) {
        throw new InstanceBackupError(
          "BACKUP_INTEGRITY_FAILED",
          "Snapshot SHA-256 checksum or size does not match its manifest",
          422,
        );
      }
      const snapshot = new Database(snapshotPath, {
        readonly: true,
        strict: true,
      });
      try {
        verifyDatabase(snapshot);
        archived = databaseIdentity(snapshot);
      } finally {
        snapshot.close();
      }
    } catch (error) {
      if (error instanceof InstanceBackupError) throw error;
      throw new InstanceBackupError(
        "BACKUP_INTEGRITY_FAILED",
        "Snapshot is missing, unreadable, or is not a valid SQLite database",
        422,
      );
    }
    if (
      archived.schemaSha256 !== manifest.schemaSha256 ||
      archived.migrationSha256 !== manifest.migrationSha256
    ) {
      throw new InstanceBackupError(
        "BACKUP_INTEGRITY_FAILED",
        "Snapshot schema or migration history does not match its manifest",
        422,
      );
    }
    const current = databaseIdentity(this.options.database);
    // Deliberately conservative: lazily initialized extension tables also count
    // as schema drift. Recovery never silently migrates historical data.
    if (
      archived.schemaSha256 !== current.schemaSha256 ||
      archived.migrationSha256 !== current.migrationSha256
    ) {
      throw new InstanceBackupError(
        "BACKUP_SCHEMA_INCOMPATIBLE",
        "This snapshot requires the same database schema and migration history; automatic migration during recovery is not supported",
      );
    }
    const root = this.root();
    assertSpace(root, manifest.snapshotBytes);
    const stages = ensurePrivateDirectory(join(root, "staged"));
    const stageId = "stage_" + ulid();
    const directory = join(stages, stageId);
    mkdirSync(directory, { mode: 0o700 });
    const databasePath = join(directory, "database.sqlite");
    try {
      copyPrivateFile(snapshotPath, databasePath);
      const copied = fingerprintFile(databasePath);
      if (
        copied.checksumSha256 !== manifest.checksumSha256 ||
        copied.bytes !== manifest.snapshotBytes
      ) {
        throw new InstanceBackupError(
          "BACKUP_INTEGRITY_FAILED",
          "Staged database differs from the verified snapshot",
          422,
        );
      }
      const staged = new Database(databasePath, { strict: true });
      let quarantine: StagedDatabaseRecovery["quarantine"];
      try {
        staged.exec("PRAGMA journal_mode = DELETE");
        staged.exec("PRAGMA foreign_keys = ON");
        verifyDatabase(staged);
        quarantine = quarantineStagedDatabase(staged);
        verifyDatabase(staged);
      } finally {
        staged.close();
      }
      const fd = openPrivateFile(databasePath);
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      const result: StagedDatabaseRecovery = {
        stageId,
        backupId: id,
        status: "staged",
        activated: false,
        integrityVerified: true,
        databasePath,
        checksumSha256: fingerprintFile(databasePath).checksumSha256,
        createdAt: new Date().toISOString(),
        quarantine,
        startup: stagedStartup(databasePath, quarantine.instructions),
      };
      publishJson(join(directory, "manifest.json"), result);
      syncDirectory(stages);
      return result;
    } catch (error) {
      if (error instanceof InstanceBackupError) throw error;
      throw new InstanceBackupError(
        "BACKUP_OPERATION_FAILED",
        "Could not finish staging a safe recovery database; the live database was not changed",
        500,
      );
    }
  }
}

export function productionBackupService(): InstanceBackupService {
  const main = (
    sqlite.query("PRAGMA database_list").all() as {
      name: string;
      file: string;
    }[]
  ).find((entry) => entry.name === "main");
  const baseDirectory = main?.file ? dirname(main.file) : resolve("./data");
  return new InstanceBackupService({
    database: sqlite,
    directory:
      process.env["GATEWAY_BACKUP_DIR"]?.trim() ||
      join(baseDirectory, "instance-backups"),
  });
}
export function createInstanceBackup(
  input: z.input<typeof CreateInstanceBackupSchema>,
): InstanceBackupManifest {
  return productionBackupService().create(input);
}
export function listInstanceBackups(): InstanceBackupManifest[] {
  return productionBackupService().list();
}
export function getInstanceBackup(id: string): InstanceBackupManifest {
  return productionBackupService().get(id);
}
export function stageInstanceBackup(id: string): StagedDatabaseRecovery {
  return productionBackupService().stage(id);
}
export function listStagedRecoveries(limit: number, startingAfter?: string) {
  return productionBackupService().listStages(limit, startingAfter);
}
export function verifyStagedRecovery(id: string): StagedDatabaseRecovery {
  return productionBackupService().verifyStage(id);
}
