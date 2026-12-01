import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type {
  AgentMailResourceReader,
  AgentMailToolCaller,
} from "@flywheel/flywheel-clients";
import { createAgentMailServiceFromEnv } from "../services/agentmail";
import {
  createMcpAgentMailTransport,
  getAgentMailConfigFromEnv,
} from "../services/mcp-agentmail";

const envKeys = [
  "AGENT_MAIL_TOOL_PREFIX",
  "AGENT_MAIL_DEFAULT_TTL_SECONDS",
  "AGENT_MAIL_MCP_ENABLED",
  "AGENT_MAIL_MCP_COMMAND",
  "AGENT_MAIL_MCP_ARGS",
  "AGENT_MAIL_MCP_URL",
  "AGENT_MAIL_MCP_TOKEN",
  "AGENT_MAIL_MCP_CLIENT_NAME",
  "AGENT_MAIL_MCP_CLIENT_VERSION",
];
const savedEnv = new Map<string, string | undefined>();
const globals = globalThis as typeof globalThis & {
  agentMailCallTool?: AgentMailToolCaller;
  agentMailReadResource?: AgentMailResourceReader;
};
let previousCaller: AgentMailToolCaller | undefined;
let previousReader: AgentMailResourceReader | undefined;

beforeEach(() => {
  for (const key of envKeys) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  previousCaller = globals.agentMailCallTool;
  previousReader = globals.agentMailReadResource;
  delete globals.agentMailCallTool;
  delete globals.agentMailReadResource;
});
afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  if (previousCaller) globals.agentMailCallTool = previousCaller;
  else delete globals.agentMailCallTool;
  if (previousReader) globals.agentMailReadResource = previousReader;
  else delete globals.agentMailReadResource;
});

describe("Agent Mail environment configuration", () => {
  test("an enabled flag or command alone cannot invent a working server mode", () => {
    process.env["AGENT_MAIL_MCP_ENABLED"] = "true";
    expect(() => getAgentMailConfigFromEnv()).toThrow("requires an explicit");
    process.env["AGENT_MAIL_MCP_COMMAND"] = "stdio-server";
    expect(() => getAgentMailConfigFromEnv()).toThrow(
      "requires explicit AGENT_MAIL_MCP_ARGS",
    );
    process.env["AGENT_MAIL_MCP_ARGS"] = "[]";
    expect(getAgentMailConfigFromEnv()).toMatchObject({
      command: "stdio-server",
      args: [],
    });
  });
  test.each([
    "not-a-number",
    "0",
    "-10",
    "59",
    "1.5",
    "1200junk",
  ])("invalid lease default %s uses the native client default", async (value) => {
    process.env["AGENT_MAIL_DEFAULT_TTL_SECONDS"] = value;
    const calls: Array<{ tool: string; input: unknown }> = [];
    globals.agentMailCallTool = async (tool, input) => {
      calls.push({ tool, input });
      return { granted: [], conflicts: [] };
    };
    await createAgentMailServiceFromEnv().client.requestFileReservation({
      project_key: "/workspace/example",
      agent_name: "RedFox",
      paths: ["src/**"],
    });
    expect(calls).toEqual([
      {
        tool: "file_reservation_paths",
        input: {
          project_key: "/workspace/example",
          agent_name: "RedFox",
          paths: ["src/**"],
          ttl_seconds: 3600,
        },
      },
    ]);
  });

  test("valid lease default is applied only to reservation requests", async () => {
    process.env["AGENT_MAIL_DEFAULT_TTL_SECONDS"] = "1200";
    let captured: unknown;
    globals.agentMailCallTool = async (_tool, input) => {
      captured = input;
      return { granted: [], conflicts: [] };
    };
    await createAgentMailServiceFromEnv().client.requestFileReservation({
      project_key: "/workspace/example",
      agent_name: "RedFox",
      paths: ["src/**"],
    });
    expect(captured).toMatchObject({ ttl_seconds: 1200 });
  });

  test("registers resource transport in services and fails honestly when unconfigured", async () => {
    globals.agentMailReadResource = async () => [];
    expect(
      await createAgentMailServiceFromEnv().client.listFileReservations({
        project_key: "/workspace/example",
      }),
    ).toEqual([]);
    await expect(
      createAgentMailServiceFromEnv().client.healthCheck(),
    ).rejects.toMatchObject({
      kind: "transport",
      details: { outcome: "not_started" },
    });
  });

  test("an explicit HTTP URL enables Streamable HTTP without a subprocess command", () => {
    process.env["AGENT_MAIL_MCP_URL"] = "http://127.0.0.1:8765/mcp/";
    process.env["AGENT_MAIL_MCP_TOKEN"] = "server-token";
    expect(getAgentMailConfigFromEnv()).toMatchObject({
      url: "http://127.0.0.1:8765/mcp/",
      bearerToken: "server-token",
    });
    expect(getAgentMailConfigFromEnv()).not.toHaveProperty("command");
  });

  test("subprocess JSON args preserve spaces without command shell expansion", () => {
    process.env["AGENT_MAIL_MCP_COMMAND"] = "/path/to/bun";
    process.env["AGENT_MAIL_MCP_ARGS"] = JSON.stringify([
      "/path with spaces/server.ts",
      "--stdio",
    ]);
    expect(getAgentMailConfigFromEnv()).toMatchObject({
      command: "/path/to/bun",
      args: ["/path with spaces/server.ts", "--stdio"],
    });
  });

  test("malformed JSON args fail without leaking their contents", () => {
    process.env["AGENT_MAIL_MCP_COMMAND"] = "/path/to/bun";
    process.env["AGENT_MAIL_MCP_ARGS"] = '["secret-token"';
    expect(() => getAgentMailConfigFromEnv()).toThrow(
      "AGENT_MAIL_MCP_ARGS must be a valid JSON array of strings",
    );
  });

  test("ambiguous or unsafe transport configuration is rejected before connecting", () => {
    const identity = { clientName: "test", clientVersion: "1" };
    expect(() => createMcpAgentMailTransport(identity)).toThrow("exactly one");
    expect(() =>
      createMcpAgentMailTransport({
        ...identity,
        command: "server",
        url: "http://127.0.0.1/mcp",
      }),
    ).toThrow("exactly one");
    expect(() =>
      createMcpAgentMailTransport({ ...identity, url: "file:///private" }),
    ).toThrow("HTTP(S)");
    expect(() =>
      createMcpAgentMailTransport({
        ...identity,
        url: "https://user:secret@example.invalid/mcp",
      }),
    ).toThrow("without URL credentials");
  });
});
