import type { Database } from "bun:sqlite";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

export interface IdempotencyRecord {
  key: string;
  method: string;
  path: string;
  status: number;
  headers: Record<string, string>;
  body: string | ArrayBuffer | null;
  createdAt: Date;
  expiresAt: Date;
  fingerprint: string;
}

type Receipt = {
  fingerprint: string;
  owner: string | null;
  created_at: number;
  expires_at: number | null;
  response: Uint8Array | null;
};

type Claim =
  | { kind: "acquired"; owner: string }
  | { kind: "completed"; record: IdempotencyRecord }
  | { kind: "pending" | "mismatch" | "unavailable" | "full" };

function digest(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

const memoryKeys = new WeakMap<Database, Buffer>();

/** One row per scoped client key. No transaction remains open during a handler. */
export class SqliteIdempotencyStore {
  private encryptionKey?: Buffer;

  constructor(private readonly db: Database) {}

  private key(create = false): Buffer {
    if (this.encryptionKey) return this.encryptionKey;
    const configured = process.env["FLYWHEEL_SECRET_KEY"];
    if (configured) {
      this.encryptionKey = createHash("sha256")
        .update("flywheel:http-idempotency:v1\0")
        .update(configured)
        .digest();
    } else if (!this.db.filename || this.db.filename === ":memory:") {
      this.encryptionKey = memoryKeys.get(this.db) ?? randomBytes(32);
      memoryKeys.set(this.db, this.encryptionKey);
    } else {
      // Executed under an IMMEDIATE transaction. All workers of this database
      // see the complete key file before acquiring a new claim.
      const file = `${this.db.filename}.idempotency.key`;
      let key: Buffer;
      try {
        key = readFileSync(file);
      } catch (error) {
        if (!create || (error as NodeJS.ErrnoException).code !== "ENOENT")
          throw error;
        if (
          this.db
            .query(
              "SELECT 1 FROM http_idempotency WHERE response IS NOT NULL LIMIT 1",
            )
            .get()
        ) {
          throw new Error(
            "Missing idempotency encryption key for existing receipts",
          );
        }
        key = randomBytes(32);
        writeFileSync(file, key, { flag: "wx", mode: 0o600, flush: true });
      }
      if (key.length !== 32)
        throw new Error("Invalid idempotency encryption key");
      this.encryptionKey = key;
    }
    return this.encryptionKey;
  }

  private seal(record: IdempotencyRecord): Buffer {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key(true), iv);
    cipher.setAAD(
      Buffer.from(JSON.stringify([digest(record.key), record.fingerprint])),
    );
    const binary = record.body instanceof ArrayBuffer;
    const payload = JSON.stringify({
      method: record.method,
      path: record.path,
      status: record.status,
      headers: record.headers,
      body:
        record.body instanceof ArrayBuffer
          ? Buffer.from(record.body).toString("base64")
          : record.body,
      binary,
    });
    const bytes = Buffer.concat([
      cipher.update(payload, "utf8"),
      cipher.final(),
    ]);
    return Buffer.concat([iv, cipher.getAuthTag(), bytes]);
  }

  private open(key: string, row: Receipt): IdempotencyRecord {
    if (row.response === null || row.expires_at === null)
      throw new Error("Incomplete idempotency receipt");
    const bytes = row.response;
    const cipher = createDecipheriv(
      "aes-256-gcm",
      this.key(),
      bytes.subarray(0, 12),
    );
    cipher.setAAD(Buffer.from(JSON.stringify([digest(key), row.fingerprint])));
    cipher.setAuthTag(bytes.subarray(12, 28));
    const plain = Buffer.concat([
      cipher.update(bytes.subarray(28)),
      cipher.final(),
    ]);
    const data = JSON.parse(plain.toString("utf8")) as {
      method: string;
      path: string;
      status: number;
      headers: Record<string, string>;
      binary: boolean;
      body: string | null;
    };
    const { binary, body, ...metadata } = data;
    return {
      ...metadata,
      key,
      fingerprint: row.fingerprint,
      body:
        binary && body !== null
          ? Uint8Array.from(Buffer.from(body, "base64")).buffer
          : body,
      createdAt: new Date(row.created_at),
      expiresAt: new Date(row.expires_at),
    };
  }

  private row(hash: string): Receipt | null {
    return this.db
      .query<Receipt, [string]>(
        "SELECT fingerprint, owner, created_at, expires_at, response FROM http_idempotency WHERE key_hash = ?",
      )
      .get(hash);
  }

  private lookup(
    key: string,
    hash: string,
    fingerprint: string,
  ): Claim | undefined {
    const existing = this.row(hash);
    if (
      !existing ||
      (existing.expires_at !== null && existing.expires_at <= Date.now())
    )
      return undefined;
    if (existing.fingerprint !== fingerprint) return { kind: "mismatch" };
    if (existing.owner !== null) return { kind: "pending" };
    if (existing.response === null) return { kind: "unavailable" };
    return { kind: "completed", record: this.open(key, existing) };
  }

  claim(key: string, fingerprint: string, maxRecords: number): Claim {
    const hash = digest(key);
    // Replays and waiters do not take the SQLite writer lock.
    const existing = this.lookup(key, hash, fingerprint);
    if (existing) return existing;
    return this.db
      .transaction((): Claim => {
        const raced = this.lookup(key, hash, fingerprint);
        if (raced) return raced;
        this.prune();
        const occupied = this.db
          .query<{ n: number }, []>(
            "SELECT COUNT(*) AS n FROM http_idempotency",
          )
          .get()!.n;
        if (occupied >= maxRecords) return { kind: "full" };
        this.key(true); // Discover key-storage errors before allowing a side effect.
        const owner = randomUUID();
        this.db.run(
          "INSERT INTO http_idempotency (key_hash, fingerprint, owner, created_at) VALUES (?, ?, ?, ?)",
          [hash, fingerprint, owner, Date.now()],
        );
        return { kind: "acquired", owner };
      })
      .immediate();
  }

  finish(
    key: string,
    owner: string,
    expiresAt: number,
    record?: IdempotencyRecord,
  ): void {
    const changes = this.db.run(
      "UPDATE http_idempotency SET owner = NULL, response = ?, created_at = ?, expires_at = ? WHERE key_hash = ? AND owner = ?",
      [
        record ? this.seal(record) : null,
        record?.createdAt.getTime() ?? Date.now(),
        expiresAt,
        digest(key),
        owner,
      ],
    ).changes;
    if (changes !== 1) throw new Error("Idempotency claim ownership lost");
  }

  release(key: string, owner: string): void {
    this.db.run(
      "DELETE FROM http_idempotency WHERE key_hash = ? AND owner = ?",
      [digest(key), owner],
    );
  }

  get(key: string): IdempotencyRecord | undefined {
    const row = this.row(digest(key));
    return row?.response &&
      row.expires_at !== null &&
      row.expires_at > Date.now()
      ? this.open(key, row)
      : undefined;
  }

  set(record: IdempotencyRecord): void {
    this.db
      .transaction(() =>
        this.db.run(
          `INSERT INTO http_idempotency (key_hash, fingerprint, created_at, expires_at, response)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT(key_hash) DO UPDATE SET
       fingerprint=excluded.fingerprint, created_at=excluded.created_at, expires_at=excluded.expires_at,
       response=excluded.response WHERE http_idempotency.owner IS NULL`,
          [
            digest(record.key),
            record.fingerprint,
            record.createdAt.getTime(),
            record.expiresAt.getTime(),
            this.seal(record),
          ],
        ),
      )
      .immediate();
  }

  delete(key: string): boolean {
    return (
      this.db.run(
        "DELETE FROM http_idempotency WHERE key_hash = ? AND owner IS NULL",
        [digest(key)],
      ).changes > 0
    );
  }

  prune(): number {
    return this.db.run("DELETE FROM http_idempotency WHERE expires_at <= ?", [
      Date.now(),
    ]).changes;
  }

  trim(max: number): number {
    return this.db.run(
      `DELETE FROM http_idempotency WHERE key_hash IN
      (SELECT key_hash FROM http_idempotency WHERE owner IS NULL ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?)`,
      [max],
    ).changes;
  }

  stats() {
    const stats = this.db
      .query<
        {
          completed: number;
          pending: number;
          oldest: number | null;
          newest: number | null;
        },
        []
      >(
        `SELECT COUNT(expires_at) AS completed, COUNT(owner) AS pending,
       MIN(CASE WHEN owner IS NULL THEN created_at END) AS oldest,
       MAX(CASE WHEN owner IS NULL THEN created_at END) AS newest FROM http_idempotency`,
      )
      .get()!;
    return {
      totalRecords: stats.completed,
      pendingRequests: stats.pending,
      oldestRecord: stats.oldest === null ? null : new Date(stats.oldest),
      newestRecord: stats.newest === null ? null : new Date(stats.newest),
    };
  }

  clear(): void {
    this.db.run("DELETE FROM http_idempotency");
  }
}
