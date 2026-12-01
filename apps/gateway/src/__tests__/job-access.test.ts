import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { Hono } from "hono";
import { authMiddleware } from "../middleware/auth";
import jobs from "../routes/jobs";
import { ws } from "../routes/ws";
import { canSubscribe } from "../ws/authorization";

test("host-wide jobs and their two result channels require the same administrator access", async () => {
  const previous = process.env["JWT_SECRET"];
  const secret = crypto.randomUUID();
  process.env["JWT_SECRET"] = secret;
  const app = new Hono();
  app.use("*", authMiddleware());
  app.route("/jobs", jobs);
  app.route("/ws", ws);
  function authorization(isAdmin: boolean) {
    const header = Buffer.from(JSON.stringify({ alg: "HS256" })).toString(
      "base64url",
    );
    const claims = Buffer.from(
      JSON.stringify({ sub: "operator", isAdmin }),
    ).toString("base64url");
    const signature = createHmac("sha256", secret)
      .update(header + "." + claims)
      .digest("base64url");
    return { Authorization: "Bearer " + [header, claims, signature].join(".") };
  }

  try {
    expect((await app.request("/jobs")).status).toBe(401);
    for (const [method, path] of [
      ["GET", "/jobs"],
      ["GET", "/jobs/types"],
      ["POST", "/jobs"],
      ["GET", "/jobs/example/output"],
      ["GET", "/jobs/example/logs"],
      ["POST", "/jobs/example/retry"],
      ["POST", "/jobs/example/cancel"],
      ["GET", "/ws/replay?channel=session:job:example"],
    ] as const) {
      expect(
        (await app.request(path, { method, headers: authorization(false) }))
          .status,
      ).toBe(403);
    }
    expect(
      (await app.request("/jobs", { headers: authorization(true) })).status,
    ).toBe(200);
    for (const isAdmin of [true, false]) {
      const auth = { isAdmin, userId: "operator", workspaceIds: ["example"] };
      expect(
        canSubscribe(auth, { type: "session:job", id: "example" }).allowed,
      ).toBe(isAdmin);
      expect(canSubscribe(auth, { type: "system:jobs" }).allowed).toBe(isAdmin);
    }
  } finally {
    if (previous === undefined) delete process.env["JWT_SECRET"];
    else process.env["JWT_SECRET"] = previous;
  }
});
