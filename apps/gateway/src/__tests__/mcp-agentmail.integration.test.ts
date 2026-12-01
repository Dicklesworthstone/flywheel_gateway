import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { createAgentMailClient } from "@flywheel/flywheel-clients";
import { Hono } from "hono";
import type { AuthContext } from "../middleware/auth";
import { createMailRoutes } from "../routes/mail";
import { createAgentMailService } from "../services/agentmail";
import {
  _clearAllBreakers,
  getBreakerStatus,
} from "../services/circuit-breaker.service";
import {
  createMcpAgentMailTransport,
  type McpAgentMailTransport,
} from "../services/mcp-agentmail";
import {
  fixtureProject,
  fixtureRecipient,
  fixtureSender,
  NativeAgentMailFixture,
} from "./fixtures/agentmail-mcp.fixture";

const fixturePath = fileURLToPath(
  new URL("./fixtures/agentmail-mcp.fixture.ts", import.meta.url),
);
const transports: McpAgentMailTransport[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];
const sendInput = {
  project_key: fixtureProject,
  sender_name: fixtureSender,
  to: [fixtureRecipient],
  subject: "MCP contract",
  body_md: "Transport integration",
  ack_required: true,
};

beforeEach(() => {
  _clearAllBreakers();
});
afterEach(async () => {
  for (const transport of transports.splice(0)) await transport.close();
  for (const server of servers.splice(0)) await server.stop(true);
  _clearAllBreakers();
});

function subprocess(
  mode: ConstructorParameters<typeof NativeAgentMailFixture>[0] = "normal",
) {
  const transport = createMcpAgentMailTransport({
    command: process.execPath,
    args: [fixturePath, mode],
    clientName: "gateway-contract-test",
    clientVersion: "1.0.0",
  });
  transports.push(transport);
  return { transport, client: createAgentMailClient(transport) };
}

describe("Agent Mail real MCP transport", () => {
  test("REST operations cross a real stdio MCP handshake and share native server state", async () => {
    const { transport, client } = subprocess();
    const app = new Hono<{ Variables: { auth: AuthContext } }>();
    app.use("*", async (c, next) => {
      c.set("auth", { userId: "test-admin", workspaceIds: [], isAdmin: true });
      await next();
    });
    app.route("/mail", createMailRoutes(createAgentMailService(transport)));
    const post = (path: string, body: unknown) =>
      app.request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const session = await post("/mail/sessions", {
      human_key: fixtureProject,
      name: fixtureSender,
      program: "codex",
      model: "fixture",
    });
    expect(session.status).toBe(201);
    const token = (await session.json()).data.agent.registration_token;
    const send = await post("/mail/messages", {
      ...sendInput,
      sender_token: token,
    });
    expect(send.status).toBe(201);
    expect((await send.json()).data.verified_sender).toBe(true);
    const inbox = await client.fetchInbox({
      project_key: fixtureProject,
      agent_name: fixtureRecipient,
      include_bodies: true,
    });
    expect(inbox).toHaveLength(1);
    const id = inbox[0]!.id;
    expect(inbox[0]?.body_md).toBe(sendInput.body_md);
    expect(
      (
        await client.readMessage({
          project_key: fixtureProject,
          message_id: id,
          agent: fixtureRecipient,
          agent_token: "blue-token",
        })
      ).body_md,
    ).toBe(sendInput.body_md);
    expect(
      (
        await client.markMessageRead({
          project_key: fixtureProject,
          message_id: id,
          agent_name: fixtureRecipient,
        })
      ).read,
    ).toBe(true);
    expect(
      (
        await client.acknowledgeMessage({
          project_key: fixtureProject,
          message_id: id,
          agent_name: fixtureRecipient,
        })
      ).acknowledged,
    ).toBe(true);
    const reply = await client.reply({
      project_key: fixtureProject,
      message_id: id,
      sender_name: fixtureRecipient,
      body_md: "Received.",
    });
    expect(reply["reply_to"]).toBe(id);
    expect(
      (
        await client.fetchInbox({
          project_key: fixtureProject,
          agent_name: fixtureSender,
          include_bodies: true,
        })
      )[0]?.body_md,
    ).toBe("Received.");

    const lease = await client.requestFileReservation({
      project_key: fixtureProject,
      agent_name: fixtureSender,
      paths: ["src/**"],
      ttl_seconds: 300,
    });
    expect(lease.granted).toHaveLength(1);
    expect(
      await client.listFileReservations({ project_key: fixtureProject }),
    ).toHaveLength(1);
    expect(
      (
        await client.renewFileReservations({
          project_key: fixtureProject,
          agent_name: fixtureSender,
          extend_seconds: 600,
        })
      ).renewed,
    ).toBe(1);
    const released = await app.request(
      "/mail/reservations/" +
        lease.granted[0]!.id +
        "?project_key=" +
        encodeURIComponent(fixtureProject) +
        "&agent_name=" +
        fixtureSender,
      { method: "DELETE" },
    );
    expect(released.status).toBe(200);
    expect((await released.json()).data.released).toBe(1);
    expect(
      await client.listFileReservations({ project_key: fixtureProject }),
    ).toEqual([]);
    expect(
      (await client.listAgents({ project_key: fixtureProject })).agents.map(
        (agent) => agent.name,
      ),
    ).toContain(fixtureSender);
    expect((await client.healthCheck())["message_count"]).toBe(2);
  });

  test("accepts structured MCP results and text array results", async () => {
    const { client } = subprocess("structured");
    expect(
      (await client.ensureProject({ human_key: fixtureProject })).slug,
    ).toBe("workspace-example");
    await client.sendMessage(sendInput);
    expect(
      await client.fetchInbox({
        project_key: fixtureProject,
        agent_name: fixtureRecipient,
      }),
    ).toHaveLength(1);
  });

  test("decodes Python FastMCP's structured array wrapper for native list tools", async () => {
    const { client } = subprocess("wrapped-structured");
    await client.sendMessage(sendInput);
    expect(
      await client.fetchInbox({
        project_key: fixtureProject,
        agent_name: fixtureRecipient,
      }),
    ).toHaveLength(1);
    expect(
      await client.searchMessages({
        project_key: fixtureProject,
        query: "Transport",
      }),
    ).toHaveLength(1);
  });

  test("isError cannot masquerade as a successful delivery even with a valid-looking payload", async () => {
    const { client } = subprocess("error-envelope");
    await expect(client.sendMessage(sendInput)).rejects.toMatchObject({
      kind: "tool_error",
      details: { tool: "send_message", outcome: "unknown" },
    });
    expect(getBreakerStatus("agentmail").consecutiveFailures).toBe(0);
    expect((await client.healthCheck())["message_count"]).toBe(1);
  });

  test("malformed delivery receipts preserve uncertainty about the committed mutation", async () => {
    const { client } = subprocess("malformed-result");
    await expect(client.sendMessage(sendInput)).rejects.toMatchObject({
      kind: "response_validation",
      details: { tool: "send_message", outcome: "unknown" },
    });
    expect((await client.healthCheck())["message_count"]).toBe(1);
  });

  test("a timed out committed send is never silently replayed on the next request", async () => {
    const { client } = subprocess("lost-send-response");
    await client.healthCheck(); // Finish initialization before testing the call deadline.
    await expect(
      client.sendMessage(sendInput, { timeoutMs: 30 }),
    ).rejects.toMatchObject({
      kind: "transport",
      details: { tool: "send_message", outcome: "unknown" },
    });
    const status = await client.healthCheck();
    expect(status["message_count"]).toBe(1);
    expect(status["cancellations"]).toBeGreaterThanOrEqual(1);
    expect(
      await client.fetchInbox({
        project_key: fixtureProject,
        agent_name: fixtureRecipient,
      }),
    ).toHaveLength(1);
    expect((await client.healthCheck())["message_count"]).toBe(1);
  });

  test("abort before sending has no effect and abort after sending reports unknown", async () => {
    const { client } = subprocess("lost-send-response");
    const early = AbortSignal.abort();
    await expect(
      client.sendMessage(sendInput, { signal: early }),
    ).rejects.toMatchObject({ details: { outcome: "not_started" } });
    expect((await client.healthCheck())["message_count"]).toBe(0);
    const controller = new AbortController();
    const pending = client.sendMessage(sendInput, {
      signal: controller.signal,
      timeoutMs: 1000,
    });
    // The fixture handles the send before this following read, proving commit.
    expect(
      await client.fetchInbox({
        project_key: fixtureProject,
        agent_name: fixtureRecipient,
      }),
    ).toHaveLength(1);
    controller.abort();
    await expect(pending).rejects.toMatchObject({
      details: { outcome: "unknown" },
    });
    expect((await client.healthCheck())["message_count"]).toBe(1);
  });

  test("invalid resource data fails without exposing token-bearing resource URIs", async () => {
    const { client } = subprocess("invalid-resource");
    await client.sendMessage(sendInput);
    try {
      await client.readMessage({
        project_key: fixtureProject,
        message_id: 1,
        agent: fixtureRecipient,
        agent_token: "private-token",
      });
      throw new Error("Expected invalid resource failure");
    } catch (error) {
      expect(error).toMatchObject({
        kind: "response_validation",
        details: { tool: "resources/read" },
      });
      expect(JSON.stringify(error)).not.toContain("private-token");
    }
  });

  test("Streamable HTTP performs initialization, passes bearer authentication, and reads resources", async () => {
    const fixture = new NativeAgentMailFixture("structured");
    const methods: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        expect(request.headers.get("authorization")).toBe(
          "Bearer fixture-http-token",
        );
        if (request.method === "GET")
          return new Response(null, { status: 405 });
        if (request.method === "DELETE")
          return new Response(null, { status: 200 });
        const rpc = await request.json();
        methods.push(rpc.method);
        const response = await fixture.handle(rpc);
        if (!response) return new Response(null, { status: 202 });
        return Response.json(response, {
          headers: { "Mcp-Session-Id": "fixture-session" },
        });
      },
    });
    servers.push(server);
    const transport = createMcpAgentMailTransport({
      url: "http://127.0.0.1:" + server.port + "/mcp/",
      bearerToken: "fixture-http-token",
      clientName: "gateway-http-contract",
      clientVersion: "1.0.0",
    });
    transports.push(transport);
    const client = createAgentMailClient(transport);
    await client.ensureProject({ human_key: fixtureProject });
    expect(fixture.initialized).toBe(true);
    await client.sendMessage(sendInput);
    expect(
      await client.fetchInbox({
        project_key: fixtureProject,
        agent_name: fixtureRecipient,
      }),
    ).toHaveLength(1);
    expect(
      (await client.listAgents({ project_key: fixtureProject })).agents,
    ).toHaveLength(2);
    expect(methods.slice(0, 3)).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/call",
    ]);
    expect(methods.filter((method) => method === "tools/call")).toHaveLength(3);
  });

  test("closing a transport prevents reopening or sending new operations", async () => {
    const { client, transport } = subprocess();
    await client.healthCheck();
    await transport.close();
    await expect(client.sendMessage(sendInput)).rejects.toMatchObject({
      details: { outcome: "not_started" },
    });
  });
});
