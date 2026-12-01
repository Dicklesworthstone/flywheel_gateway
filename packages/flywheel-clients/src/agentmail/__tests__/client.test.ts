import { describe, expect, test } from "bun:test";
import {
  AgentMailClientError,
  type AgentMailToolCaller,
  createAgentMailClient,
  mapAgentMailError,
} from "../index";

const project = {
  id: 1,
  slug: "workspace-example",
  human_key: "/workspace/example",
};
const registration = {
  id: 1,
  name: "RedFox",
  program: "codex",
  model: "test-model",
};
const message = {
  id: 41,
  project_id: 1,
  sender_id: 1,
  from: "RedFox",
  to: ["BlueLake"],
  subject: "Handoff",
  body_md: "The checkpoint is ready.",
  importance: "normal" as const,
  ack_required: true,
  created_ts: "2026-08-12T19:00:00",
  thread_id: "bd-237",
};
const receipt = {
  deliveries: [{ project: project.human_key, payload: message }],
  count: 1,
  verified_sender: true,
};
const sendInput = {
  project_key: project.human_key,
  sender_name: "RedFox",
  to: ["BlueLake"],
  subject: message.subject,
  body_md: message.body_md,
};
const lease = {
  id: 7,
  path_pattern: "src/**",
  exclusive: true,
  reason: "implement handoff",
  created_ts: "2026-08-12T19:00:00",
  expires_ts: "2026-08-12T20:00:00",
};

function mockClient(result: unknown) {
  const calls: Array<{ tool: string; input: unknown }> = [];
  const callTool: AgentMailToolCaller = async (tool, input) => {
    calls.push({ tool, input });
    return result;
  };
  return { calls, client: createAgentMailClient({ callTool }) };
}

describe("Agent Mail native client contract", () => {
  test("ensures projects using human_key and preserves the project token", async () => {
    const { calls, client } = mockClient({
      ...project,
      project_token: "project-secret",
    });
    const result = await client.ensureProject({ human_key: project.human_key });
    expect(calls).toEqual([
      { tool: "ensure_project", input: { human_key: project.human_key } },
    ]);
    expect(result.id).toBe(1);
    expect(result.project_token).toBe("project-secret");
    expect(result["created"]).toBeUndefined();
  });

  test("registers the program/model and returns the server assigned name", async () => {
    const { calls, client } = mockClient({
      ...registration,
      registration_token: "agent-secret",
    });
    const result = await client.registerAgent({
      project_key: project.human_key,
      program: "codex",
      model: "test-model",
    });
    expect(calls[0]?.tool).toBe("register_agent");
    expect(result.name).toBe("RedFox");
    expect(result.registration_token).toBe("agent-secret");
  });

  test("sends native recipient arrays, explicit sender and Markdown without invented TTL fields", async () => {
    const { calls, client } = mockClient(receipt);
    const input = {
      ...sendInput,
      to: ["BlueLake", "GreenHill"],
      importance: "urgent" as const,
      sender_token: "agent-secret",
      idempotency_key: "handoff:237",
    };
    const result = await client.sendMessage(input);
    expect(calls).toEqual([{ tool: "send_message", input }]);
    expect(result).toEqual(receipt);
    expect(calls[0]?.input).not.toHaveProperty("ttl");
  });

  test("rejects the old senderless shape before invoking transport", async () => {
    const { calls, client } = mockClient(receipt);
    await expect(
      client.sendMessage({
        ...sendInput,
        sender_name: "",
      }),
    ).rejects.toMatchObject({ kind: "input_validation" });
    expect(calls).toEqual([]);
  });

  test("preserves partial delivery details and never inflates delivery count", async () => {
    const delivery_errors = [
      {
        project: "/workspace/other",
        error: { type: "RECIPIENT_NOT_FOUND", message: "Missing recipient" },
      },
    ];
    const { client } = mockClient({ ...receipt, delivery_errors });
    expect(await client.sendMessage(sendInput)).toEqual({
      ...receipt,
      delivery_errors,
    });

    const malformed = mockClient({ ...receipt, count: 2 });
    await expect(malformed.client.sendMessage(sendInput)).rejects.toMatchObject(
      {
        kind: "response_validation",
        details: { tool: "send_message", outcome: "unknown" },
      },
    );
  });

  test("accepts redacted native receipts without adding message contents", async () => {
    const redacted = {
      receipt_mode: "redacted" as const,
      project: project.human_key,
      message_id: 41,
      project_id: 1,
      sender_id: 1,
      thread_id: "bd-237",
      created_ts: message.created_ts,
      verified_sender: true,
      target_outcomes: [
        {
          recipient: "BlueLake",
          kind: "to" as const,
          outcome: "delivered" as const,
        },
      ],
    };
    const { client } = mockClient(redacted);
    const result = await client.sendMessage(sendInput);
    expect(result).toEqual(redacted);
    expect(result).not.toHaveProperty("body_md");
    expect(result).not.toHaveProperty("deliveries");
    expect(result).not.toHaveProperty("subject");
  });

  test("uses reply_message and preserves native threading plus optional false flags", async () => {
    const response = { ...message, ...receipt, reply_to: 39 };
    const { calls, client } = mockClient(response);
    const input = {
      project_key: project.human_key,
      message_id: 39,
      sender_name: "RedFox",
      body_md: "Acknowledged.",
      ack_required: false,
      to: [],
    };
    expect(await client.reply(input)).toEqual(response);
    expect(calls).toEqual([{ tool: "reply_message", input }]);
  });

  test("unexpected redacted outcomes cannot be reported as delivered", async () => {
    const { client } = mockClient({
      receipt_mode: "redacted",
      project: project.human_key,
      message_id: 41,
      target_outcomes: [
        { recipient: "BlueLake", kind: "to", outcome: "failed" },
      ],
    });
    await expect(client.sendMessage(sendInput)).rejects.toMatchObject({
      kind: "response_validation",
      details: { outcome: "unknown" },
    });
  });

  test("accepts redacted reply linkage", async () => {
    const redacted = {
      receipt_mode: "redacted" as const,
      project: project.human_key,
      message_id: 42,
      reply_to: 41,
      target_outcomes: [
        {
          recipient: "BlueLake",
          kind: "to" as const,
          outcome: "delivered" as const,
        },
      ],
    };
    const { client } = mockClient(redacted);
    expect(
      await client.reply({
        project_key: project.human_key,
        message_id: 41,
        sender_name: "RedFox",
        body_md: "Reply",
      }),
    ).toEqual(redacted);
  });

  test("fetches the native array and preserves read/ack state and UTC timestamps", async () => {
    const inbox = [{ ...message, read_at: null, ack_ts: null, kind: "to" }];
    const { calls, client } = mockClient(inbox);
    const input = {
      project_key: project.human_key,
      agent_name: "BlueLake",
      since_ts: "2026-08-01T00:00:00Z",
      include_bodies: true,
      unread_only: false,
      urgent_only: false,
    };
    expect(await client.fetchInbox(input)).toEqual(inbox);
    expect(calls).toEqual([{ tool: "fetch_inbox", input }]);
  });

  test("keeps granted leases even when the server reports advisory conflicts", async () => {
    const conflicts = [
      {
        path: "src/**",
        holders: [
          {
            agent: "BlueLake",
            path_pattern: "src/main.ts",
            exclusive: true,
            expires_ts: lease.expires_ts,
          },
        ],
      },
    ];
    const { calls, client } = mockClient({ granted: [lease], conflicts });
    const result = await client.requestFileReservation({
      project_key: project.human_key,
      agent_name: "RedFox",
      paths: ["src/**"],
    });
    expect(result).toEqual({ granted: [lease], conflicts });
    expect(calls).toEqual([
      {
        tool: "file_reservation_paths",
        input: {
          project_key: project.human_key,
          agent_name: "RedFox",
          paths: ["src/**"],
          ttl_seconds: 3600,
        },
      },
    ]);
  });

  test("enforces native minimum lease duration before transport", async () => {
    const { calls, client } = mockClient({ granted: [], conflicts: [] });
    await expect(
      client.requestFileReservation({
        project_key: project.human_key,
        agent_name: "RedFox",
        paths: ["src/**"],
        ttl_seconds: 59,
      }),
    ).rejects.toMatchObject({ kind: "input_validation" });
    expect(calls).toEqual([]);
  });

  test("lists actual resource leases including orphaned ownership", async () => {
    const uris: string[] = [];
    const orphan = { ...lease, agent: null, agent_id: null, released_ts: null };
    const client = createAgentMailClient({
      callTool: async () => {
        throw new Error("A resource must not invoke an invented list tool");
      },
      readResource: async (uri) => {
        uris.push(uri);
        return [orphan];
      },
    });
    expect(
      await client.listFileReservations({
        project_key: "/workspace/a b?#",
        active_only: false,
      }),
    ).toEqual([orphan]);
    expect(uris).toEqual([
      "resource://file_reservations/%2Fworkspace%2Fa%20b%3F%23?active_only=false",
    ]);
  });

  test("directory and message detail use real resources with encoded viewer credentials", async () => {
    const uris: string[] = [];
    const client = createAgentMailClient({
      callTool: async () => {
        throw new Error("No tool call expected");
      },
      readResource: async (uri) => {
        uris.push(uri);
        return uri.startsWith("resource://agents/")
          ? { project, agents: [registration] }
          : message;
      },
    });
    expect(
      (await client.listAgents({ project_key: project.human_key })).agents[0]
        ?.name,
    ).toBe("RedFox");
    expect(
      await client.readMessage({
        project_key: project.human_key,
        message_id: 41,
        agent: "BlueLake",
        agent_token: "secret +&",
      }),
    ).toEqual(message);
    expect(uris[0]).toBe("resource://agents/%2Fworkspace%2Fexample");
    const uri = new URL(uris[1]!);
    expect(uri.searchParams.get("agent_token")).toBe("secret +&");
    expect(uri.searchParams.get("project")).toBe(project.human_key);
  });

  test("missing resource transport fails honestly without pretending there are no leases", async () => {
    const { client } = mockClient([]);
    await expect(
      client.listFileReservations({ project_key: project.human_key }),
    ).rejects.toMatchObject({
      kind: "transport",
      details: { tool: "resources/read", outcome: "not_started" },
    });
  });

  test("release and renewal report the native server results", async () => {
    const released = mockClient({
      released: 0,
      released_at: message.created_ts,
    });
    expect(
      await released.client.releaseFileReservations({
        project_key: project.human_key,
        agent_name: "RedFox",
        file_reservation_ids: [7],
      }),
    ).toEqual({ released: 0, released_at: message.created_ts });
    expect(released.calls[0]?.tool).toBe("release_file_reservations");
    const renewal = {
      renewed: 1,
      file_reservations: [
        {
          id: 7,
          path_pattern: "src/**",
          old_expires_ts: lease.expires_ts,
          new_expires_ts: "2026-08-12T21:00:00",
        },
      ],
    };
    const renewed = mockClient(renewal);
    expect(
      await renewed.client.renewFileReservations({
        project_key: project.human_key,
        agent_name: "RedFox",
        extend_seconds: 600,
      }),
    ).toEqual(renewal);
    expect(renewed.calls[0]?.tool).toBe("renew_file_reservations");
  });

  test("read and acknowledgement preserve native false/pending outcomes", async () => {
    const read = mockClient({
      message_id: 41,
      read: true,
      read_at: message.created_ts,
    });
    await read.client.markMessageRead({
      project_key: project.human_key,
      agent_name: "BlueLake",
      message_id: 41,
    });
    expect(read.calls[0]?.tool).toBe("mark_message_read");
    const ack = mockClient({
      message_id: 41,
      acknowledged: false,
      acknowledged_at: null,
      read_at: null,
      queued: true,
    });
    const result = await ack.client.acknowledgeMessage({
      project_key: project.human_key,
      agent_name: "BlueLake",
      message_id: 41,
      registration_token: "agent-secret",
    });
    expect(result.acknowledged).toBe(false);
    expect(result["queued"]).toBe(true);
    expect(ack.calls[0]?.tool).toBe("acknowledge_message");
  });

  test("search, summary and whois use native names", async () => {
    const search = mockClient([message]);
    expect(
      await search.client.searchMessages({
        project_key: project.human_key,
        query: "checkpoint",
        agent_name: "BlueLake",
        registration_token: "token",
      }),
    ).toEqual([message]);
    expect(search.calls[0]?.tool).toBe("search_messages");
    const summary = {
      thread_id: "bd-237",
      summary: { participants: ["RedFox"], key_points: [], action_items: [] },
    };
    const thread = mockClient(summary);
    expect(
      await thread.client.summarizeThread({
        project_key: project.human_key,
        thread_id: "bd-237",
      }),
    ).toEqual(summary);
    expect(thread.calls[0]?.tool).toBe("summarize_thread");
    const whois = mockClient(registration);
    expect(
      await whois.client.whois({
        project_key: project.human_key,
        agent_name: "RedFox",
      }),
    ).toEqual(registration);
    expect(whois.calls[0]?.tool).toBe("whois");
  });

  test("health_check accepts the native status without requiring an invented timestamp", async () => {
    const { calls, client } = mockClient({
      status: "ok",
      environment: "production",
    });
    expect(await client.healthCheck()).toEqual({
      status: "ok",
      environment: "production",
    });
    expect(calls).toEqual([{ tool: "health_check", input: {} }]);
  });

  test("startSession passes the issued project token into registration", async () => {
    const calls: Array<{ tool: string; input: unknown }> = [];
    const client = createAgentMailClient({
      callTool: async (tool, input) => {
        calls.push({ tool, input });
        return tool === "ensure_project"
          ? { ...project, project_token: "issued-project-token" }
          : registration;
      },
    });
    const result = await client.startSession({
      human_key: project.human_key,
      program: "codex",
      model: "test-model",
    });
    expect(calls.map((call) => call.tool)).toEqual([
      "ensure_project",
      "register_agent",
    ]);
    expect(calls[1]?.input).toMatchObject({
      project_key: project.human_key,
      project_token: "issued-project-token",
      program: "codex",
      model: "test-model",
    });
    expect(calls[1]?.input).not.toHaveProperty("human_key");
    expect(result.registration.name).toBe("RedFox");
  });

  test("native error payloads are rejected and retain machine readable codes", async () => {
    const { client } = mockClient({
      error: { type: "RECIPIENT_NOT_FOUND", message: "BlueLake was not found" },
      deliveries: [],
      count: 0,
    });
    await expect(client.sendMessage(sendInput)).rejects.toMatchObject({
      kind: "tool_error",
      message: "BlueLake was not found",
      details: {
        tool: "send_message",
        remoteCode: "RECIPIENT_NOT_FOUND",
        outcome: "unknown",
      },
    });
  });

  test("failed mutations have unknown outcome and are invoked only once", async () => {
    let attempts = 0;
    const client = createAgentMailClient({
      callTool: async () => {
        attempts++;
        throw new Error("Lost response");
      },
    });
    await expect(client.sendMessage(sendInput)).rejects.toMatchObject({
      kind: "transport",
      details: { outcome: "unknown" },
    });
    expect(attempts).toBe(1);
  });

  test("preserves explicit not_started errors and maps outcome into gateway details", async () => {
    const error = new AgentMailClientError("transport", "Circuit open", {
      tool: "send_message",
      outcome: "not_started",
    });
    const client = createAgentMailClient({
      callTool: async () => {
        throw error;
      },
    });
    await expect(client.sendMessage(sendInput)).rejects.toBe(error);
    const mapped = mapAgentMailError(error);
    expect(mapped.code).toBe("SYSTEM_UNAVAILABLE");
    expect(mapped.details).toMatchObject({
      tool: "send_message",
      outcome: "not_started",
    });
  });

  test("invalid resource errors never expose viewer tokens through tool names", async () => {
    const client = createAgentMailClient({
      callTool: async () => null,
      readResource: async () => ({ invalid: true }),
    });
    try {
      await client.readMessage({
        project_key: project.human_key,
        message_id: 41,
        agent: "BlueLake",
        agent_token: "secret-token",
      });
      throw new Error("Expected resource validation error");
    } catch (error) {
      expect(error).toBeInstanceOf(AgentMailClientError);
      const mapped = mapAgentMailError(error);
      expect(mapped.code).toBe("SYSTEM_INTERNAL_ERROR");
      expect(mapped.details?.["tool"]).toBe("resources/read");
      expect(JSON.stringify(mapped)).not.toContain("secret-token");
    }
  });
});
