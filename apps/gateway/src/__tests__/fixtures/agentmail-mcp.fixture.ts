/**
 * Isolated Agent Mail protocol fixture. No live server or filesystem archive is
 * contacted. Native names and result shapes follow mcp_agent_mail/app.py and
 * mcp_agent_mail_rust's messaging.rs; these validators deliberately do not import
 * the Gateway client schemas.
 */
import { createInterface } from "node:readline";

export const fixtureProject = "/workspace/example";
export const fixtureSender = "RedFox";
export const fixtureRecipient = "BlueLake";

type JsonObject = Record<string, unknown>;
type Mode =
  | "normal"
  | "structured"
  | "wrapped-structured"
  | "lost-send-response"
  | "error-envelope"
  | "malformed-result"
  | "invalid-resource";

interface Message {
  id: number;
  project_id: number;
  sender_id: number;
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body_md: string;
  importance: string;
  ack_required: boolean;
  created_ts: string;
  thread_id: string | null;
}

export interface FixtureReservation {
  id: number;
  agent: string | null;
  agent_id: number | null;
  path_pattern: string;
  exclusive: boolean;
  reason: string;
  created_ts: string;
  expires_ts: string;
  released_ts: string | null;
}

function record(value: unknown): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected object");
  return value as JsonObject;
}

function string(input: JsonObject, key: string): string {
  if (typeof input[key] !== "string" || !input[key].trim())
    throw new Error("Missing " + key);
  return input[key];
}

function strings(input: JsonObject, key: string): string[] {
  const value = input[key];
  if (
    !Array.isArray(value) ||
    value.some((entry) => typeof entry !== "string" || !entry)
  )
    throw new Error("Invalid " + key);
  return value as string[];
}

function identifier(input: JsonObject, key: string): number {
  const value = input[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    throw new Error("Invalid " + key);
  return value;
}

export class NativeAgentMailFixture {
  readonly calls: Array<{ tool: string; input: JsonObject }> = [];
  readonly resourceUris: string[] = [];
  readonly messages: Message[] = [];
  readonly reservations: FixtureReservation[] = [];
  readonly agents = new Map([
    [
      fixtureSender,
      {
        id: 1,
        name: fixtureSender,
        program: "codex",
        model: "fixture",
        registration_token: "red-token",
      },
    ],
    [
      fixtureRecipient,
      {
        id: 2,
        name: fixtureRecipient,
        program: "claude-code",
        model: "fixture",
        registration_token: "blue-token",
      },
    ],
  ]);
  readonly readTimes = new Map<string, string>();
  readonly ackTimes = new Map<string, string>();
  initialized = false;
  cancellations = 0;
  failRelease = false;

  constructor(readonly mode: Mode = "normal") {}

  callTool = async (tool: string, raw: unknown): Promise<unknown> => {
    const input = record(raw);
    this.calls.push({ tool, input });
    if (tool !== "health_check" && tool !== "ensure_project")
      string(input, "project_key");
    switch (tool) {
      case "health_check":
        if (Object.keys(input).length)
          throw new Error("health_check takes no probe parameter");
        return {
          status: "ok",
          environment: "test",
          message_count: this.messages.length,
          cancellations: this.cancellations,
        };
      case "ensure_project":
        return {
          id: 1,
          slug: "workspace-example",
          human_key: string(input, "human_key"),
          project_token: "project-token",
        };
      case "register_agent": {
        const name =
          typeof input["name"] === "string" ? input["name"] : "GreenHill";
        const agent = {
          id: this.agents.get(name)?.id ?? this.agents.size + 1,
          name,
          program: string(input, "program"),
          model: string(input, "model"),
          registration_token: name + "-token",
        };
        this.agents.set(name, agent);
        return agent;
      }
      case "send_message":
      case "reply_message": {
        for (const invented of [
          "projectId",
          "body",
          "ttl",
          "priority",
          "agentId",
        ]) {
          if (invented in input)
            throw new Error("Non-native parameter " + invented);
        }
        const sender = string(input, "sender_name");
        const agent = this.agents.get(sender);
        if (!agent) throw new Error("Sender not registered");
        if (
          input["sender_token"] !== undefined &&
          input["sender_token"] !== agent.registration_token
        )
          throw new Error("Invalid sender token");
        if (typeof input["body_md"] !== "string")
          throw new Error("Missing body_md");
        const parent =
          tool === "reply_message"
            ? this.messages.find(
                (message) => message.id === identifier(input, "message_id"),
              )
            : undefined;
        if (tool === "reply_message" && !parent)
          throw new Error("Reply parent not found");
        const to =
          input["to"] === undefined && parent
            ? [parent.from]
            : strings(input, "to");
        const cc = input["cc"] === undefined ? [] : strings(input, "cc");
        const bcc = input["bcc"] === undefined ? [] : strings(input, "bcc");
        if (to.length + cc.length + bcc.length === 0)
          throw new Error("At least one recipient required");
        for (const recipient of [...to, ...cc, ...bcc]) {
          if (!this.agents.has(recipient))
            throw new Error("Recipient not registered");
        }
        const message: Message = {
          id: this.messages.length + 1,
          project_id: 1,
          sender_id: agent.id,
          from: sender,
          to,
          cc,
          bcc,
          subject: parent ? "Re: " + parent.subject : string(input, "subject"),
          body_md: input["body_md"],
          importance: String(
            input["importance"] ?? parent?.importance ?? "normal",
          ),
          ack_required: Boolean(
            input["ack_required"] ?? parent?.ack_required ?? false,
          ),
          created_ts: new Date().toISOString(),
          thread_id: parent
            ? (parent.thread_id ?? String(parent.id))
            : typeof input["thread_id"] === "string"
              ? input["thread_id"]
              : null,
        };
        this.messages.push(message);
        const delivery = {
          deliveries: [{ project: input["project_key"], payload: message }],
          count: 1,
          verified_sender: input["sender_token"] !== undefined,
        };
        return parent
          ? { ...message, ...delivery, reply_to: parent.id }
          : delivery;
      }
      case "fetch_inbox": {
        const agent = string(input, "agent_name");
        return this.messages
          .filter(
            (message) =>
              [...message.to, ...message.cc, ...message.bcc].includes(agent) &&
              (!input["unread_only"] ||
                !this.readTimes.has(agent + ":" + message.id)) &&
              (!input["urgent_only"] ||
                ["high", "urgent"].includes(message.importance)) &&
              (typeof input["since_ts"] !== "string" ||
                message.created_ts > input["since_ts"]),
          )
          .slice(0, typeof input["limit"] === "number" ? input["limit"] : 20)
          .map((message) => {
            const { body_md, ...metadata } = message;
            return {
              ...metadata,
              read_at: this.readTimes.get(agent + ":" + message.id) ?? null,
              ack_ts: this.ackTimes.get(agent + ":" + message.id) ?? null,
              ...(input["include_bodies"] === true ? { body_md } : {}),
            };
          });
      }
      case "mark_message_read":
      case "acknowledge_message": {
        const agent = string(input, "agent_name");
        const id = identifier(input, "message_id");
        const message = this.messages.find(
          (entry) =>
            entry.id === id &&
            [...entry.to, ...entry.cc, ...entry.bcc].includes(agent),
        );
        if (!message) throw new Error("Message not visible to agent");
        const key = agent + ":" + id;
        const now = this.readTimes.get(key) ?? new Date().toISOString();
        this.readTimes.set(key, now);
        if (tool === "mark_message_read")
          return { message_id: id, read: true, read_at: now };
        this.ackTimes.set(key, this.ackTimes.get(key) ?? now);
        return {
          message_id: id,
          acknowledged: true,
          acknowledged_at: this.ackTimes.get(key),
          read_at: now,
        };
      }
      case "file_reservation_paths": {
        const agent = string(input, "agent_name");
        const paths = strings(input, "paths");
        const ttl = input["ttl_seconds"];
        if (!paths.length || typeof ttl !== "number" || ttl < 60)
          throw new Error("Invalid lease duration or paths");
        const now = Date.now();
        const conflicts = paths.flatMap((path) => {
          const holders = this.reservations.filter(
            (reservation) =>
              !reservation.released_ts &&
              Date.parse(reservation.expires_ts) > now &&
              reservation.agent !== agent &&
              reservation.path_pattern === path &&
              (input["exclusive"] !== false || reservation.exclusive),
          );
          return holders.length ? [{ path, holders }] : [];
        });
        const granted = paths.map((path_pattern) => {
          const reservation: FixtureReservation = {
            id: this.reservations.length + 1,
            agent,
            agent_id: this.agents.get(agent)?.id ?? null,
            path_pattern,
            exclusive: input["exclusive"] !== false,
            reason: String(input["reason"] ?? ""),
            created_ts: new Date(now).toISOString(),
            expires_ts: new Date(now + ttl * 1000).toISOString(),
            released_ts: null,
          };
          this.reservations.push(reservation);
          return reservation;
        });
        return { granted, conflicts };
      }
      case "release_file_reservations": {
        if (this.failRelease)
          throw new Error("Reservation service unavailable");
        const agent = string(input, "agent_name");
        const ids = input["file_reservation_ids"];
        const paths = input["paths"];
        const released_at = new Date().toISOString();
        let released = 0;
        for (const reservation of this.reservations) {
          if (reservation.agent !== agent || reservation.released_ts) continue;
          if (Array.isArray(ids) && !ids.includes(reservation.id)) continue;
          if (Array.isArray(paths) && !paths.includes(reservation.path_pattern))
            continue;
          reservation.released_ts = released_at;
          released++;
        }
        return { released, released_at };
      }
      case "renew_file_reservations": {
        const agent = string(input, "agent_name");
        const file_reservations = this.reservations
          .filter(
            (reservation) =>
              reservation.agent === agent && !reservation.released_ts,
          )
          .map((reservation) => {
            const old_expires_ts = reservation.expires_ts;
            reservation.expires_ts = new Date(
              Date.parse(old_expires_ts) +
                Number(input["extend_seconds"] ?? 3600) * 1000,
            ).toISOString();
            return {
              id: reservation.id,
              path_pattern: reservation.path_pattern,
              old_expires_ts,
              new_expires_ts: reservation.expires_ts,
            };
          });
        return { renewed: file_reservations.length, file_reservations };
      }
      case "search_messages":
        string(input, "query");
        return this.messages;
      case "summarize_thread":
        return {
          thread_id: string(input, "thread_id"),
          summary: {
            participants: [...this.agents.keys()],
            key_points: [],
            action_items: [],
          },
        };
      case "whois": {
        const agent = this.agents.get(string(input, "agent_name"));
        if (!agent) throw new Error("Agent not found");
        return agent;
      }
      default:
        throw new Error("Unsupported native tool: " + tool);
    }
  };

  readResource = async (uri: string): Promise<unknown> => {
    this.resourceUris.push(uri);
    const url = new URL(uri);
    switch (url.hostname) {
      case "agents":
        return {
          project: {
            slug: "workspace-example",
            human_key: decodeURIComponent(url.pathname.slice(1)),
          },
          agents: [...this.agents.values()].map(
            ({ registration_token: _token, ...agent }) => agent,
          ),
        };
      case "file_reservations":
        return this.reservations.filter(
          (reservation) =>
            url.searchParams.get("active_only") === "false" ||
            !reservation.released_ts,
        );
      case "message": {
        if (!url.searchParams.get("project"))
          throw new Error("Missing project");
        const message = this.messages.find(
          (entry) => entry.id === Number(url.pathname.slice(1)),
        );
        if (!message) throw new Error("Message not found");
        return message;
      }
      default:
        throw new Error("Unsupported resource");
    }
  };

  handle = async (raw: unknown): Promise<JsonObject | undefined> => {
    const request = record(raw);
    const method = request["method"];
    if (method === "notifications/initialized") {
      this.initialized = true;
      return;
    }
    if (method === "notifications/cancelled") {
      this.cancellations++;
      return;
    }
    const response = (result: unknown) => ({
      jsonrpc: "2.0",
      id: request["id"],
      result,
    });
    if (method === "initialize") {
      return response({
        protocolVersion: record(request["params"])["protocolVersion"],
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: "native-agentmail-fixture", version: "1.0.0" },
      });
    }
    if (!this.initialized)
      throw new Error("Client must finish MCP initialization");
    if (method === "ping") return response({});
    const params = record(request["params"]);
    if (method === "resources/read") {
      const uri = string(params, "uri");
      const value = await this.readResource(uri);
      return response({
        contents: [
          {
            uri,
            mimeType: "application/json",
            text:
              this.mode === "invalid-resource"
                ? "not JSON"
                : JSON.stringify(value),
          },
        ],
      });
    }
    if (method !== "tools/call") throw new Error("Unsupported MCP method");
    const name = string(params, "name");
    try {
      const value = await this.callTool(name, params["arguments"]);
      if (name === "send_message" && this.mode === "lost-send-response") return;
      const result =
        this.mode === "malformed-result" && name === "send_message"
          ? { delivered: true }
          : value;
      return response({
        content: [{ type: "text", text: JSON.stringify(result) }],
        ...(this.mode === "structured" && !Array.isArray(result)
          ? { structuredContent: result }
          : {}),
        ...(this.mode === "wrapped-structured"
          ? { structuredContent: Array.isArray(result) ? { result } : result }
          : {}),
        ...(this.mode === "error-envelope" && name === "send_message"
          ? { isError: true }
          : {}),
      });
    } catch (error) {
      return response({
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              error: {
                type: "INVALID_ARGUMENT",
                message: error instanceof Error ? error.message : String(error),
              },
            }),
          },
        ],
      });
    }
  };
}

if (import.meta.main) {
  const fixture = new NativeAgentMailFixture(
    (process.argv[2] ?? "normal") as Mode,
  );
  for await (const line of createInterface({
    input: process.stdin,
    crlfDelay: Number.POSITIVE_INFINITY,
  })) {
    const response = await fixture.handle(JSON.parse(line));
    if (response) process.stdout.write(JSON.stringify(response) + "\n");
  }
}
