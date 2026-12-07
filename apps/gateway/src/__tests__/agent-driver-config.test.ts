/**
 * Agent driver configuration tests.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { type AgentDriver, DriverRegistry } from "@flywheel/agent-drivers";
import { readAcpAdapters, registerDrivers } from "../config/drivers";
import {
  clearConfigCache,
  flywheelConfigSchema,
  loadConfig,
} from "../services/config.service";

const originalEnv: Record<string, string | undefined> = {};

function setEnv(key: string, value: string): void {
  if (!(key in originalEnv)) {
    originalEnv[key] = process.env[key];
  }
  process.env[key] = value;
}

function restoreEnv(): void {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) {
      delete process.env[key];
      continue;
    }
    process.env[key] = value;
  }
  for (const key of Object.keys(originalEnv)) {
    delete originalEnv[key];
  }
}

describe("Agent driver configuration", () => {
  afterEach(() => {
    restoreEnv();
    clearConfigCache();
  });

  test("defaults to sdk driver", () => {
    const parsed = flywheelConfigSchema.parse({});
    expect(parsed.agent.defaultDriver).toBe("sdk");
  });

  test("accepts claude_code_ws as default driver", () => {
    const parsed = flywheelConfigSchema.parse({
      agent: { defaultDriver: "claude_code_ws" },
    });
    expect(parsed.agent.defaultDriver).toBe("claude_code_ws");
  });

  test("rejects unknown driver values", () => {
    const parsed = flywheelConfigSchema.safeParse({
      agent: { defaultDriver: "invalid-driver" },
    });
    expect(parsed.success).toBe(false);
  });

  test("AGENT_DRIVER overrides config", async () => {
    setEnv("AGENT_DRIVER", "claude_code_ws");
    const config = await loadConfig({ cwd: "/tmp", forceReload: true });
    expect(config.agent.defaultDriver).toBe("claude_code_ws");
  });
});

// An independent local ACP peer exercises the real process boundary. It does
// not use provider credentials or execute an external model request.
const adapterSource = String.raw`
import { createInterface } from "node:readline";
const provider = process.env.FLYWHEEL_TEST_PROVIDER;
let model = provider + "-default";
let authenticated = false;
const sessionId = provider + "-session";
const configOptions = () => [{id:"model", name:"Model", category:"model", type:"select", currentValue:model,
  options:[{value:provider + "-default", name:"Default"},{value:provider + "-selected", name:"Selected"}]}];
const send = value => process.stdout.write(JSON.stringify(value) + "\n");
const reply = (id, result) => send({jsonrpc:"2.0", id, result});
createInterface({input:process.stdin}).on("line", line => {
  const {id, method, params} = JSON.parse(line);
  if (method === "initialize") return reply(id, {protocolVersion:1, agentCapabilities:{},
    authMethods:[{id:"existing", name:"Existing credentials"}]});
  if (method === "authenticate") {
    authenticated = params.methodId === "existing";
    return reply(id, {});
  }
  if (method === "session/new") return reply(id, {sessionId, configOptions:configOptions()});
  if (method === "session/set_config_option") {
    model = params.value;
    return reply(id, {configOptions:configOptions()});
  }
  if (method === "session/prompt") {
    send({jsonrpc:"2.0", method:"session/update", params:{sessionId, update:{
      sessionUpdate:"agent_message_chunk", content:{type:"text", text:JSON.stringify({
        provider, model, authenticated, marker:process.env.FLYWHEEL_TEST_MARKER, args:process.argv,
        prompt:params.prompt})}}}});
    return reply(id, {stopReason:"end_turn"});
  }
});
`;

describe("Configured ACP providers", () => {
  const running: Array<{ driver: AgentDriver; id: string }> = [];
  afterEach(async () => {
    for (const { driver, id } of running.splice(0))
      await driver.terminate(id, false);
  });

  test("keeps the existing Claude default and accepts an explicit executable", () => {
    expect(readAcpAdapters({})).toEqual({
      claude: { binary: "claude-agent-acp" },
    });
    expect(
      readAcpAdapters({ FLYWHEEL_ACP_BINARY: "/opt/claude adapter" }),
    ).toEqual({ claude: { binary: "/opt/claude adapter" } });
  });

  test("validates the complete trusted map without publishing partial entries or secrets", () => {
    for (const value of [
      "not-json",
      "null",
      "[]",
      "{}",
      JSON.stringify({ openai: { binary: "adapter" } }),
      JSON.stringify({ codex: { binary: " " } }),
      JSON.stringify({ codex: { binary: "adapter", args: "--mode acp" } }),
      JSON.stringify({ codex: { binary: "adapter", env: { TOKEN: 123 } } }),
      JSON.stringify({ codex: { binary: "adapter", rpcTimeoutMs: 0 } }),
      JSON.stringify({
        codex: { binary: "adapter", accountIsolation: "true" },
      }),
      JSON.stringify({
        codex: {
          binary: "adapter",
          accountIsolation: true,
          authMethodId: "secret-do-not-log",
        },
      }),
      JSON.stringify({
        codex: { binary: "adapter", args: ["secret-do-not-log\0"] },
      }),
      JSON.stringify({
        codex: { binary: "adapter", provider: "secret-do-not-log" },
      }),
    ]) {
      const registry = new DriverRegistry();
      let failure: unknown;
      try {
        registerDrivers(registry, { FLYWHEEL_ACP_ADAPTERS: value });
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(Error);
      expect(String(failure)).toContain("FLYWHEEL_ACP_ADAPTERS");
      expect(String(failure)).not.toContain("secret-do-not-log");
      expect(registry.getRegisteredTypes()).toEqual([]);
    }
  });

  test("an explicit map determines supported providers and a stable providerless default", async () => {
    const registry = new DriverRegistry();
    registerDrivers(registry, {
      FLYWHEEL_ACP_BINARY: "/ignored-claude-adapter",
      FLYWHEEL_ACP_ADAPTERS: JSON.stringify({
        gemini: { binary: "/configured-gemini-adapter" },
        codex: { binary: "/configured-codex-adapter" },
      }),
    });
    const defaultDriver = await registry.getDriver("acp");
    expect(defaultDriver.driverId).toBe("acp-codex-default");
    expect(await registry.getDriver("acp", { provider: "codex" })).toBe(
      defaultDriver,
    );
    await expect(
      registry.getDriver("acp", { provider: "claude" }),
    ).rejects.toThrow("does not support provider claude");
    registerDrivers(registry, {
      FLYWHEEL_ACP_ADAPTERS: "invalid-later-change",
    });
    expect(await registry.getDriver("acp", { provider: "codex" })).toBe(
      defaultDriver,
    );
  });

  test("keeps account-bound and metered selections out of ambient ACP adapters", async () => {
    const registry = new DriverRegistry();
    registerDrivers(registry, {
      FLYWHEEL_ACP_ADAPTERS: JSON.stringify({
        codex: { binary: "/must-not-be-probed" },
      }),
    });
    await expect(
      registry.selectDriver({
        preferredType: "acp",
        allowFallback: false,
        provider: "codex",
        account: {
          provider: "codex",
          accountId: "isolated-account",
          workspaceId: "workspace-a",
        },
      }),
    ).rejects.toThrow("cannot isolate the selected account");
    await expect(
      registry.selectDriver({
        preferredType: "acp",
        allowFallback: false,
        provider: "codex",
        requiredCapabilities: ["usageAccounting"],
      }),
    ).rejects.toThrow("lacks required capabilities");
    expect(registry.getInstances()).toEqual([]);
  });

  test("applies isolation opt-in only to the selected provider's adapter", async () => {
    const registry = new DriverRegistry();
    registerDrivers(registry, {
      FLYWHEEL_ACP_ADAPTERS: JSON.stringify({
        codex: { binary: "/isolated-codex-adapter", accountIsolation: true },
        gemini: { binary: "/ambient-gemini-must-not-be-probed" },
      }),
    });
    expect(registry.getCapabilities("acp")?.accountIsolation).toBe(true);
    await expect(
      registry.selectDriver({
        preferredType: "acp",
        allowFallback: false,
        provider: "gemini",
        account: {
          provider: "gemini",
          accountId: "isolated-gemini",
          workspaceId: "workspace-a",
        },
      }),
    ).rejects.toThrow("cannot isolate the selected account");
    expect(registry.getInstances().map((driver) => driver.driverId)).toEqual([
      "acp-gemini-default",
    ]);
    const ambient = await registry.getDriver("acp", { provider: "gemini" });
    expect(ambient.getCapabilities().accountIsolation).toBe(false);
    const isolated = await registry.getDriver("acp", { provider: "codex" });
    expect(isolated.getCapabilities()).toMatchObject({
      accountIsolation: true,
      usageAccounting: false,
      checkpoint: false,
    });
    await expect(
      registry.selectDriver({
        preferredType: "acp",
        allowFallback: false,
        provider: "codex",
        requiredCapabilities: ["usageAccounting"],
        account: {
          provider: "codex",
          accountId: "isolated-codex",
          workspaceId: "workspace-a",
        },
      }),
    ).rejects.toThrow("lacks required capabilities");
  });

  test("runs Claude, Codex and Gemini through distinct configured ACP processes", async () => {
    const registry = new DriverRegistry();
    const literalArgument = "literal spaces; $(must-stay-an-argument)";
    registerDrivers(registry, {
      FLYWHEEL_ACP_ADAPTERS: JSON.stringify(
        Object.fromEntries(
          ["claude", "codex", "gemini"].map((provider) => [
            provider,
            {
              binary: process.execPath,
              args: ["-e", adapterSource, "--", literalArgument],
              env: {
                FLYWHEEL_TEST_PROVIDER: provider,
                FLYWHEEL_TEST_MARKER: `trusted-${provider}`,
              },
              authMethodId: "existing",
              rpcTimeoutMs: 3000,
              promptTimeoutMs: 3000,
              cancellationTimeoutMs: 1000,
            },
          ]),
        ),
      ),
    });
    const drivers = await Promise.all(
      (["claude", "codex", "gemini"] as const).map(async (provider) => {
        const { driver } = await registry.selectDriver({
          provider,
          preferredType: "acp",
          allowFallback: false,
        });
        const id = `acp-config-${provider}-${crypto.randomUUID()}`;
        await driver.spawn({
          id,
          provider,
          model: `${provider}-selected`,
          workingDirectory: process.cwd(),
          providerOptions: {
            agentBinary: "/untrusted-request-executable",
            agentEnv: { FLYWHEEL_TEST_MARKER: "untrusted-request-env" },
          },
        });
        running.push({ driver, id });
        await driver.send(id, `Prompt for ${provider}`);
        const deadline = Date.now() + 3000;
        while ((await driver.getState(id)).activityState !== "idle") {
          if (Date.now() >= deadline)
            throw new Error("ACP peer did not finish");
          await Bun.sleep(5);
        }
        const line = (await driver.getOutput(id)).find(
          (entry) => entry.type === "text",
        );
        expect(line).toBeDefined();
        const output = JSON.parse(line!.content);
        expect(output.provider).toBe(provider);
        expect(output.model).toBe(`${provider}-selected`);
        expect(output.marker).toBe(`trusted-${provider}`);
        expect(output.authenticated).toBe(true);
        expect(output.args).toContain(literalArgument);
        expect(output.prompt).toEqual([
          { type: "text", text: `Prompt for ${provider}` },
        ]);
        expect(registry.getInstance(driver.driverId)).toBe(driver);
        return driver;
      }),
    );
    expect(new Set(drivers).size).toBe(3);
    expect(new Set(drivers.map((driver) => driver.driverId)).size).toBe(3);
  });
});
