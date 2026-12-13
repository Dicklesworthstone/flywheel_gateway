import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { idempotencyMiddleware } from "../middleware/idempotency";
import { SqliteIdempotencyStore } from "../middleware/idempotency.store";

const migration = readFileSync(
  new URL(
    "../db/migrations/0014_durable_http_idempotency.sql",
    import.meta.url,
  ),
  "utf8",
);

function openDatabase(file: string) {
  const db = new Database(file);
  if (
    !db
      .query("SELECT 1 FROM sqlite_master WHERE name = 'http_idempotency'")
      .get()
  )
    db.exec(migration);
  return db;
}

function post(app: Hono, key: string, extra: RequestInit = {}) {
  return app.request("/jobs", {
    ...extra,
    method: "POST",
    headers: { "Idempotency-Key": key, ...extra.headers },
  });
}

test("a fresh connection replays the exact encrypted response and rejects changed request credentials", async () => {
  const file = join(
    mkdtempSync(join(tmpdir(), "flywheel-idempotency-")),
    "gateway.db",
  );
  const key = crypto.randomUUID();
  const token = "callback-token-for-test";
  const result = "sensitive-response-for-test";
  const headers = { "X-Pipeline-Webhook-Token": token };
  const first = openDatabase(file);
  try {
    const app = new Hono();
    app.use("*", idempotencyMiddleware({}, new SqliteIdempotencyStore(first)));
    app.post(
      "/jobs",
      () =>
        new Response(result, {
          status: 201,
          headers: { Location: "/jobs/first", "Set-Cookie": "private=value" },
        }),
    );
    expect((await post(app, key, { headers })).status).toBe(201);
    const disk = readFileSync(file);
    for (const secret of [key, token, result, "/jobs/first", "private=value"])
      expect(disk.includes(Buffer.from(secret))).toBe(false);
    if (!process.env["FLYWHEEL_SECRET_KEY"])
      expect(statSync(file + ".idempotency.key").mode & 0o777).toBe(0o600);
  } finally {
    first.close();
  }

  const restarted = openDatabase(file);
  try {
    let calls = 0;
    const app = new Hono();
    app.use(
      "*",
      idempotencyMiddleware({}, new SqliteIdempotencyStore(restarted)),
    );
    app.post("/jobs", (c) => {
      calls++;
      return c.text("executed again");
    });
    const replay = await post(app, key, { headers });
    expect(replay.status).toBe(201);
    expect(replay.headers.get("x-idempotent-replayed")).toBe("true");
    expect(replay.headers.get("location")).toBe("/jobs/first");
    expect(replay.headers.get("set-cookie")).toBeNull();
    expect(await replay.text()).toBe(result);
    expect((await post(app, key)).status).toBe(422);
    expect(calls).toBe(0);
    restarted.run("UPDATE http_idempotency SET response = X'00'");
    expect((await post(app, key, { headers })).status).toBe(503);
    expect(calls).toBe(0);
  } finally {
    restarted.close();
  }
});

test("workers sharing a database coalesce requests and an aborted waiter cannot acquire a retry", async () => {
  const file = join(
    mkdtempSync(join(tmpdir(), "flywheel-workers-")),
    "gateway.db",
  );
  const left = openDatabase(file);
  const right = openDatabase(file);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const key = crypto.randomUUID();
  let calls = 0;
  const makeApp = (db: Database) => {
    const app = new Hono();
    app.use("*", idempotencyMiddleware({}, new SqliteIdempotencyStore(db)));
    app.post("/jobs", async (c) => {
      calls++;
      started.resolve();
      await release.promise;
      return c.json({ job: 123 }, 201);
    });
    return app;
  };
  try {
    const a = makeApp(left);
    const b = makeApp(right);
    const owner = post(a, key);
    await started.promise;
    const remote = post(b, key);
    const aborted = new AbortController();
    const waiter = post(a, key, { signal: aborted.signal });
    await Bun.sleep(10);
    aborted.abort();
    expect((await waiter).status).toBe(408);
    release.resolve();
    const [first, second] = await Promise.all([owner, remote]);
    expect(first.status).toBe(201);
    expect(second.headers.get("x-idempotent-replayed")).toBe("true");
    expect(await second.json()).toEqual({ job: 123 });
    expect(calls).toBe(1);
  } finally {
    release.resolve();
    left.close();
    right.close();
  }
});

test("replay binds Agent Mail registration credentials without storing them in plaintext", async () => {
  const db = openDatabase(":memory:");
  try {
    const app = new Hono();
    app.use("*", idempotencyMiddleware({}, new SqliteIdempotencyStore(db)));
    let calls = 0;
    app.post("/jobs", (c) => {
      calls++;
      return c.json({ accepted: true }, 201);
    });
    const key = crypto.randomUUID();
    const headers = {
      "X-Agent-Mail-Registration-Token": "private-agent-token",
    };
    expect((await post(app, key, { headers })).status).toBe(201);
    expect((await post(app, key)).status).toBe(422);
    expect(
      (
        await post(app, key, {
          headers: {
            "X-Agent-Mail-Registration-Token": "different-agent-token",
          },
        })
      ).status,
    ).toBe(422);
    const replay = await post(app, key, { headers });
    expect(replay.status).toBe(201);
    expect(replay.headers.get("X-Idempotent-Replayed")).toBe("true");
    expect(calls).toBe(1);
    expect(
      db.serialize().includes(Buffer.from("private-agent-token")),
    ).toBe(false);
  } finally {
    db.close();
  }
});

test("a failed response cannot repeat a committed operation after restart", async () => {
  const file = join(
    mkdtempSync(join(tmpdir(), "flywheel-failed-operation-")),
    "gateway.db",
  );
  const key = crypto.randomUUID();
  const first = openDatabase(file);
  const failure = {
    error: "Provider accepted the job before the connection failed",
  };
  try {
    first.exec("CREATE TABLE accepted_jobs (id INTEGER PRIMARY KEY)");
    const app = new Hono();
    app.use("*", idempotencyMiddleware({}, new SqliteIdempotencyStore(first)));
    app.post("/jobs", (c) => {
      first.run("INSERT INTO accepted_jobs DEFAULT VALUES");
      return c.json(failure, 502);
    });
    expect((await post(app, key)).status).toBe(502);
  } finally {
    first.close();
  }

  const restarted = openDatabase(file);
  try {
    const app = new Hono();
    app.use(
      "*",
      idempotencyMiddleware({}, new SqliteIdempotencyStore(restarted)),
    );
    app.post("/jobs", (c) => {
      restarted.run("INSERT INTO accepted_jobs DEFAULT VALUES");
      return c.json({ accepted: true }, 201);
    });

    const replay = await post(app, key);
    expect(replay.status).toBe(502);
    expect(replay.headers.get("X-Idempotent-Replayed")).toBe("true");
    expect(await replay.json()).toEqual(failure);
    expect(
      restarted
        .query<{ count: number }, []>(
          "SELECT COUNT(*) AS count FROM accepted_jobs",
        )
        .get()?.count,
    ).toBe(1);

    // Only a caller's explicit new operation may dispatch another job.
    expect((await post(app, crypto.randomUUID())).status).toBe(201);
    expect(
      restarted
        .query<{ count: number }, []>(
          "SELECT COUNT(*) AS count FROM accepted_jobs",
        )
        .get()?.count,
    ).toBe(2);
  } finally {
    restarted.close();
  }
});

test("ownership fences survive worker loss, time passing and cleanup", () => {
  const file = join(
    mkdtempSync(join(tmpdir(), "flywheel-owner-")),
    "gateway.db",
  );
  const first = openDatabase(file);
  const store = new SqliteIdempotencyStore(first);
  const claim = store.claim("operation", "fingerprint", 1);
  expect(claim.kind).toBe("acquired");
  if (claim.kind !== "acquired") throw new Error("Missing owner");
  first.run("UPDATE http_idempotency SET created_at = 0");
  first.close();

  const db = openDatabase(file);
  try {
    const next = new SqliteIdempotencyStore(db);
    expect(next.prune()).toBe(0);
    expect(next.trim(0)).toBe(0);
    expect(next.claim("operation", "fingerprint", 1).kind).toBe("pending");
    expect(next.claim("operation", "changed", 1).kind).toBe("mismatch");
    next.release("operation", "different-owner");
    expect(() =>
      next.finish("operation", "different-owner", Date.now()),
    ).toThrow();
    expect(next.claim("another-key", "fingerprint", 1).kind).toBe("full");
    // Only the owner can indicate a known HTTP failure and release its key.
    next.release("operation", claim.owner);
    const replacement = next.claim("operation", "fingerprint", 1);
    expect(replacement.kind).toBe("acquired");
    next.release("operation", claim.owner);
    expect(next.claim("operation", "fingerprint", 1).kind).toBe("pending");
  } finally {
    db.close();
  }
});

test("completed keys protect their TTL at capacity and stream responses cannot repeat a side effect", async () => {
  const db = openDatabase(":memory:");
  try {
    const app = new Hono();
    const store = new SqliteIdempotencyStore(db);
    const key = crypto.randomUUID();
    let calls = 0;
    app.use("*", idempotencyMiddleware({ maxRecords: 1 }, store));
    app.post("/jobs", () => {
      calls++;
      return new Response("event: started\n\n", {
        headers: { "Content-Type": "text/event-stream" },
      });
    });
    expect(await (await post(app, key)).text()).toBe("event: started\n\n");
    expect((await post(app, key)).status).toBe(409);
    expect((await post(app, crypto.randomUUID())).status).toBe(503);
    expect(calls).toBe(1);
    db.run("UPDATE http_idempotency SET expires_at = 0");
    expect((await post(app, key)).status).toBe(200);
    expect(calls).toBe(2);
  } finally {
    db.close();
  }
});
