import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  AgentMailClientError,
  type AgentMailToolCaller,
} from "@flywheel/flywheel-clients";
import { Hono } from "hono";
import type { AuthContext } from "../middleware/auth";
import { createMailRoutes } from "../routes/mail";
import { createAgentMailService } from "../services/agentmail";
import {
  fixtureProject,
  fixtureRecipient,
  fixtureSender,
  NativeAgentMailFixture,
} from "./fixtures/agentmail-mcp.fixture";

const savedAuth = new Map<string, string | undefined>();
beforeEach(() => {
  for (const key of ["GATEWAY_ADMIN_KEY", "JWT_SECRET"]) {
    savedAuth.set(key, process.env[key]);
    delete process.env[key];
  }
});
afterEach(() => {
  for (const [key, value] of savedAuth) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedAuth.clear();
});

const sendInput = {
  project_key: fixtureProject,
  sender_name: fixtureSender,
  to: [fixtureRecipient],
  subject: "Checkpoint ready",
  body_md: "Ready to continue.",
  ack_required: true,
};
const leaseInput = {
  project_key: fixtureProject,
  agent_name: fixtureSender,
  paths: ["src/**"],
  exclusive: true,
};
const projectQuery = "project_key=" + encodeURIComponent(fixtureProject);
const inboxUrl =
  "/mail/messages/inbox?" + projectQuery + "&agent_name=" + fixtureRecipient;

function createTestApp(
  fixture = new NativeAgentMailFixture(),
  callTool: AgentMailToolCaller = fixture.callTool,
) {
  const app = new Hono();
  app.route(
    "/mail",
    createMailRoutes(
      createAgentMailService({ callTool, readResource: fixture.readResource }),
    ),
  );
  const post = (path: string, body: unknown) =>
    app.request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  return { app, post, fixture };
}

describe("native Agent Mail routes", () => {
  test("ensure/register/session return actual native identities and project tokens", async () => {
    const { app, post, fixture } = createTestApp();
    const ensured = await post("/mail/projects", { human_key: fixtureProject });
    expect(ensured.status).toBe(200);
    expect((await ensured.json()).data).toMatchObject({
      id: 1,
      slug: "workspace-example",
      human_key: fixtureProject,
    });
    const session = await post("/mail/sessions", {
      human_key: fixtureProject,
      program: "codex",
      model: "test-model",
      name: "GreenHill",
    });
    expect(session.status).toBe(201);
    const result = await session.json();
    expect(result.data.agent.name).toBe("GreenHill");
    expect(result.links.self).toContain("/mail/agents/GreenHill/whois?");
    expect(fixture.calls.at(-1)).toMatchObject({
      tool: "register_agent",
      input: { project_key: fixtureProject, project_token: "project-token" },
    });
    const directory = await app.request("/mail/agents?" + projectQuery);
    expect(directory.status).toBe(200);
    expect(
      (await directory.json()).data.map(
        (agent: { name: string }) => agent.name,
      ),
    ).toContain("GreenHill");
  });

  test("send, inbox, detail, read, acknowledge and reply form a working conversation", async () => {
    const { app, post, fixture } = createTestApp();
    const sent = await post("/mail/messages", sendInput);
    expect(sent.status).toBe(201);
    const delivery = await sent.json();
    expect(delivery.object).toBe("message_delivery");
    expect(delivery.data.count).toBe(1);
    const id = delivery.data.deliveries[0].payload.id;
    const inbox = await app.request(
      inboxUrl + "&include_bodies=true&unread_only=false&urgent_only=false",
      {
        headers: { "X-Agent-Mail-Registration-Token": "blue-token" },
      },
    );
    expect(inbox.status).toBe(200);
    const rows = (await inbox.json()).data;
    expect(rows).toHaveLength(1);
    expect(rows[0].body_md).toBe(sendInput.body_md);
    expect(rows[0].read_at).toBeNull();
    expect(rows[0].links.self).not.toContain("blue-token");
    const detail = await app.request(rows[0].links.self, {
      headers: { "X-Agent-Mail-Registration-Token": "blue-token" },
    });
    expect((await detail.json()).data.id).toBe(id);
    expect(
      new URL(fixture.resourceUris.at(-1)!).searchParams.get("agent_token"),
    ).toBe("blue-token");

    const read = await post("/mail/messages/" + id + "/read", {
      project_key: fixtureProject,
      agent_name: fixtureRecipient,
    });
    expect(read.status).toBe(200);
    expect((await read.json()).data.read).toBe(true);
    const ack = await post("/mail/messages/" + id + "/acknowledge", {
      project_key: fixtureProject,
      agent_name: fixtureRecipient,
    });
    expect(ack.status).toBe(200);
    expect((await ack.json()).data.acknowledged).toBe(true);
    const unread = await app.request(inboxUrl + "&unread_only=true");
    expect((await unread.json()).data).toEqual([]);

    const reply = await post("/mail/messages/" + id + "/reply", {
      project_key: fixtureProject,
      sender_name: fixtureRecipient,
      body_md: "Taking over.",
    });
    expect(reply.status).toBe(201);
    const replied = (await reply.json()).data;
    expect(replied.reply_to).toBe(id);
    expect(replied.thread_id).toBe(String(id));
    expect(replied.to).toEqual([fixtureSender]);
    expect(
      fixture.calls.find((call) => call.tool === "fetch_inbox")?.input,
    ).toMatchObject({
      include_bodies: true,
      unread_only: false,
      urgent_only: false,
      registration_token: "blue-token",
    });
  });

  test("rejects senderless or malformed requests before any remote mutation", async () => {
    const { app, post, fixture } = createTestApp();
    expect(
      (await post("/mail/messages", { ...sendInput, sender_name: "" })).status,
    ).toBe(400);
    expect(
      (
        await app.request("/mail/messages", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{",
        })
      ).status,
    ).toBe(400);
    expect(fixture.calls).toEqual([]);
  });

  test("preserves partial delivery receipts with HTTP 207", async () => {
    const fixture = new NativeAgentMailFixture();
    const { post } = createTestApp(fixture, async (tool, input) => ({
      ...((await fixture.callTool(tool, input)) as Record<string, unknown>),
      delivery_errors: [
        {
          project: "/other",
          error: { type: "RECIPIENT_NOT_FOUND", message: "No recipient" },
        },
      ],
    }));
    const response = await post("/mail/messages", sendInput);
    expect(response.status).toBe(207);
    const result = (await response.json()).data;
    expect(result.count).toBe(1);
    expect(result.delivery_errors).toHaveLength(1);
    expect(result).not.toHaveProperty("delivered");
  });

  test("does not turn zero native deliveries into a delivered message", async () => {
    const { post } = createTestApp(new NativeAgentMailFixture(), async () => ({
      deliveries: [],
      count: 0,
    }));
    const response = await post("/mail/messages", sendInput);
    expect(response.status).toBe(200);
    expect((await response.json()).data).toEqual({ deliveries: [], count: 0 });
  });

  test("respects redacted server receipts instead of copying private contents from the request", async () => {
    const receipt = {
      receipt_mode: "redacted",
      project: fixtureProject,
      message_id: 42,
      target_outcomes: [
        { recipient: fixtureRecipient, kind: "to", outcome: "delivered" },
      ],
    };
    const { post } = createTestApp(
      new NativeAgentMailFixture(),
      async () => receipt,
    );
    const response = await post("/mail/messages", sendInput);
    expect(response.status).toBe(201);
    expect((await response.json()).data).toEqual(receipt);
  });

  test("returns pending acknowledgements as HTTP 202", async () => {
    const { post } = createTestApp(new NativeAgentMailFixture(), async () => ({
      message_id: 1,
      acknowledged: false,
      acknowledged_at: null,
      read_at: null,
      queued: true,
    }));
    const response = await post("/mail/messages/1/acknowledge", {
      project_key: fixtureProject,
      agent_name: fixtureRecipient,
    });
    expect(response.status).toBe(202);
    expect((await response.json()).data.acknowledged).toBe(false);
  });

  test("strict numeric path IDs prevent accidental mutations of a different message", async () => {
    const { app, post, fixture } = createTestApp();
    for (const id of ["1junk", "0", "-1", "1.5", "9007199254740992"]) {
      for (const action of ["reply", "read", "acknowledge"]) {
        const response = await post("/mail/messages/" + id + "/" + action, {
          project_key: fixtureProject,
          sender_name: fixtureSender,
          agent_name: fixtureRecipient,
          body_md: "reply",
        });
        expect(response.status).toBe(400);
      }
      expect(
        (await app.request("/mail/messages/" + id + "?" + projectQuery)).status,
      ).toBe(400);
    }
    expect(fixture.calls).toEqual([]);
  });

  test("unavailable transport returns its uncertain outcome without claiming queued delivery", async () => {
    const { post } = createTestApp(new NativeAgentMailFixture(), async () => {
      throw new AgentMailClientError("transport", "Response lost", {
        tool: "send_message",
        outcome: "unknown",
      });
    });
    const response = await post("/mail/messages", sendInput);
    expect(response.status).toBe(503);
    const result = await response.json();
    expect(result.error.code).toBe("SYSTEM_UNAVAILABLE");
    expect(result.error.details).toMatchObject({
      tool: "send_message",
      outcome: "unknown",
    });
    expect(JSON.stringify(result)).not.toContain("queuedOffline");
  });

  test("search and thread summary preserve native filters and route precedence", async () => {
    const { app, post, fixture } = createTestApp();
    await post("/mail/messages", sendInput);
    const search = await app.request(
      "/mail/messages/search?" +
        projectQuery +
        "&query=checkpoint&limit=5&agent_name=BlueLake",
      { headers: { "X-Agent-Mail-Registration-Token": "blue-token" } },
    );
    expect(search.status).toBe(200);
    expect((await search.json()).data).toHaveLength(1);
    expect(fixture.calls.at(-1)).toMatchObject({
      tool: "search_messages",
      input: {
        limit: 5,
        agent_name: "BlueLake",
        registration_token: "blue-token",
      },
    });
    const summary = await app.request(
      "/mail/threads/1/summary?" +
        projectQuery +
        "&include_examples=false&llm_mode=false",
    );
    expect(summary.status).toBe(200);
    expect(fixture.calls.at(-1)?.input).toMatchObject({
      include_examples: false,
      llm_mode: false,
    });
    expect((await app.request(inboxUrl + "&limit=2bad")).status).toBe(400);
    expect((await app.request(inboxUrl + "&urgent_only=wrong")).status).toBe(
      400,
    );
  });

  test("native health status drives the existing dashboard healthy flag", async () => {
    const { app, fixture } = createTestApp();
    const response = await app.request("/mail/health");
    expect(response.status).toBe(200);
    expect((await response.json()).data).toMatchObject({
      status: "ok",
      healthy: true,
    });
    expect(fixture.calls).toEqual([{ tool: "health_check", input: {} }]);
  });

  test("admin authorization still applies before transport", async () => {
    process.env["GATEWAY_ADMIN_KEY"] = "fixture-admin-key";
    const { app, fixture } = createTestApp();
    expect((await app.request(inboxUrl)).status).toBe(401);
    const member = new Hono<{ Variables: { auth: AuthContext } }>();
    member.use("*", async (c, next) => {
      c.set("auth", { userId: "member", workspaceIds: [], isAdmin: false });
      await next();
    });
    member.route(
      "/mail",
      createMailRoutes(
        createAgentMailService({
          callTool: fixture.callTool,
          readResource: fixture.readResource,
        }),
      ),
    );
    expect((await member.request(inboxUrl)).status).toBe(403);
    expect(fixture.calls).toEqual([]);
  });
});

describe("authoritative Agent Mail reservations", () => {
  test("reservations created outside this route instance are visible and actually released", async () => {
    const fixture = new NativeAgentMailFixture();
    const first = createTestApp(fixture);
    const second = createTestApp(fixture);
    const created = await first.post("/mail/reservations", leaseInput);
    expect(created.status).toBe(201);
    const granted = (await created.json()).data.granted;
    const listing = await second.app.request(
      "/mail/reservations?" + projectQuery,
    );
    expect((await listing.json()).data).toEqual(granted);
    const response = await second.app.request(
      "/mail/reservations/" +
        granted[0].id +
        "?" +
        projectQuery +
        "&agent_name=" +
        fixtureSender,
      {
        method: "DELETE",
        headers: { "X-Agent-Mail-Registration-Token": "red-token" },
      },
    );
    expect(response.status).toBe(200);
    expect((await response.json()).data.released).toBe(1);
    expect(fixture.calls.at(-1)).toMatchObject({
      tool: "release_file_reservations",
      input: {
        file_reservation_ids: [granted[0].id],
        agent_name: fixtureSender,
        registration_token: "red-token",
      },
    });
    const after = await first.app.request("/mail/reservations?" + projectQuery);
    expect((await after.json()).data).toEqual([]);
    const history = await first.app.request(
      "/mail/reservations?" + projectQuery + "&active_only=false",
    );
    expect((await history.json()).data[0].released_ts).not.toBeNull();
  });

  test("server advisory conflicts coexist with actual grants", async () => {
    const { post, fixture } = createTestApp();
    await post("/mail/reservations", leaseInput);
    const response = await post("/mail/reservations", {
      ...leaseInput,
      agent_name: fixtureRecipient,
    });
    expect(response.status).toBe(200);
    const result = (await response.json()).data;
    expect(result.granted).toHaveLength(1);
    expect(result.conflicts).toHaveLength(1);
    expect(fixture.reservations).toHaveLength(2);
    expect(fixture.calls.map((call) => call.tool)).toEqual([
      "file_reservation_paths",
      "file_reservation_paths",
    ]);
  });

  test("conflict advice reads current server leases including orphaned owners", async () => {
    const { app, post, fixture } = createTestApp();
    await post("/mail/reservations", leaseInput);
    fixture.reservations[0]!.agent = null;
    const conflictUrl =
      "/mail/reservations/conflicts?" +
      projectQuery +
      "&agent_name=" +
      fixtureRecipient +
      "&path=src/index.ts&path=docs/plan.md";
    const response = await app.request(conflictUrl);
    expect(response.status).toBe(200);
    const result = (await response.json()).data;
    expect(result.advisory).toBe(true);
    expect(result.hasConflicts).toBe(true);
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0].holders[0].agent).toBeNull();
    fixture.reservations[0]!.expires_ts = "2020-01-01T00:00:00";
    const expired = await app.request(conflictUrl);
    expect((await expired.json()).data.hasConflicts).toBe(false);
    expect(fixture.resourceUris).toHaveLength(2);
  });

  test("failed external release cannot remove a lease from the dashboard", async () => {
    const { app, post, fixture } = createTestApp();
    await post("/mail/reservations", leaseInput);
    fixture.failRelease = true;
    const response = await app.request(
      "/mail/reservations/1?" + projectQuery + "&agent_name=" + fixtureSender,
      { method: "DELETE" },
    );
    expect(response.status).toBe(503);
    expect((await response.json()).error.details.outcome).toBe("unknown");
    const listing = await app.request("/mail/reservations?" + projectQuery);
    expect((await listing.json()).data).toHaveLength(1);
    expect(fixture.reservations[0]?.released_ts).toBeNull();
  });

  test("release no-op remains a native zero count rather than fabricated success", async () => {
    const { app } = createTestApp();
    const response = await app.request(
      "/mail/reservations/123?" + projectQuery + "&agent_name=" + fixtureSender,
      { method: "DELETE" },
    );
    expect(response.status).toBe(200);
    expect((await response.json()).data.released).toBe(0);
  });

  test("missing owner and invalid lease IDs cannot release every reservation", async () => {
    const { app, fixture } = createTestApp();
    expect(
      (
        await app.request("/mail/reservations/1?" + projectQuery, {
          method: "DELETE",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await app.request(
          "/mail/reservations/1junk?" +
            projectQuery +
            "&agent_name=" +
            fixtureSender,
          { method: "DELETE" },
        )
      ).status,
    ).toBe(400);
    expect((await app.request("/mail/reservations")).status).toBe(400);
    expect(
      (await app.request("/mail/reservations/conflicts?" + projectQuery))
        .status,
    ).toBe(400);
    expect(fixture.calls).toEqual([]);
  });

  test("renewal and bulk release use native server operations", async () => {
    const { post } = createTestApp();
    await post("/mail/reservations", leaseInput);
    const renewal = await post("/mail/reservations/renew", {
      project_key: fixtureProject,
      agent_name: fixtureSender,
      extend_seconds: 600,
    });
    expect(renewal.status).toBe(200);
    expect((await renewal.json()).data.renewed).toBe(1);
    const release = await post("/mail/reservations/release", {
      project_key: fixtureProject,
      agent_name: fixtureSender,
      paths: ["src/**"],
    });
    expect(release.status).toBe(200);
    expect((await release.json()).data.released).toBe(1);
  });
});
