import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { getCapabilities } from "../services/build-info";

const savedEnv: Record<string, string | undefined> = {};

function setEnv(key: string, value: string): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  process.env[key] = value;
}

function clearEnv(key: string): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  delete process.env[key];
}

function restoreEnv(): void {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const key of Object.keys(savedEnv)) {
    delete savedEnv[key];
  }
}

beforeEach(() => {
  clearEnv("AGENT_MAIL_MCP_URL");
  clearEnv("AGENT_MAIL_MCP_ARGS");
});

afterEach(() => {
  restoreEnv();
});

describe("build-info capabilities", () => {
  it("reports agentMail=true for a configured MCP HTTP server", () => {
    clearEnv("AGENT_MAIL_MCP_ENABLED");
    clearEnv("AGENT_MAIL_MCP_COMMAND");
    clearEnv("AGENTMAIL_URL");
    setEnv("AGENT_MAIL_MCP_URL", "http://127.0.0.1:8765/mcp/");
    expect(getCapabilities().agentMail).toBe(true);
  });
  it("reports agentMail=false when no Agent Mail env vars are set", async () => {
    clearEnv("AGENT_MAIL_MCP_ENABLED");
    clearEnv("AGENT_MAIL_MCP_COMMAND");
    clearEnv("AGENTMAIL_URL");

    expect(getCapabilities().agentMail).toBe(false);
  });

  it("does not advertise a transport from AGENT_MAIL_MCP_ENABLED alone", async () => {
    setEnv("AGENT_MAIL_MCP_ENABLED", "true");
    clearEnv("AGENT_MAIL_MCP_COMMAND");
    clearEnv("AGENTMAIL_URL");

    expect(getCapabilities().agentMail).toBe(false);
  });

  it("reports agentMail=true when subprocess command and arguments are explicit", async () => {
    clearEnv("AGENT_MAIL_MCP_ENABLED");
    setEnv("AGENT_MAIL_MCP_COMMAND", "mcp-agent-mail");
    setEnv("AGENT_MAIL_MCP_ARGS", '["serve-stdio"]');
    clearEnv("AGENTMAIL_URL");

    expect(getCapabilities().agentMail).toBe(true);
  });

  it("does not advertise the unused legacy AGENTMAIL_URL as a configured transport", async () => {
    clearEnv("AGENT_MAIL_MCP_ENABLED");
    clearEnv("AGENT_MAIL_MCP_COMMAND");
    setEnv("AGENTMAIL_URL", "http://127.0.0.1:8765");

    expect(getCapabilities().agentMail).toBe(false);
  });

  it("does not advertise malformed or ambiguous transport configuration", () => {
    clearEnv("AGENT_MAIL_MCP_COMMAND");
    setEnv("AGENT_MAIL_MCP_URL", "file:///private");
    expect(getCapabilities().agentMail).toBe(false);
    setEnv("AGENT_MAIL_MCP_URL", "http://127.0.0.1/mcp/");
    setEnv("AGENT_MAIL_MCP_COMMAND", "server");
    setEnv("AGENT_MAIL_MCP_ARGS", "[]");
    expect(getCapabilities().agentMail).toBe(false);
    clearEnv("AGENT_MAIL_MCP_URL");
    clearEnv("AGENT_MAIL_MCP_ARGS");
    expect(getCapabilities().agentMail).toBe(false);
  });
});
