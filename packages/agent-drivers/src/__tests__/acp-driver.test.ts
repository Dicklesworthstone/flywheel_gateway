/** Real stdio protocol tests: the fixture is a local ACP adapter, never a paid model. */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpDriver, type AcpDriverOptions, createAcpDriver } from "../acp";
import { createDriverOptions } from "../base-driver";
import {
  type AgentAccountBinding,
  type AgentConfig,
  type AgentEvent,
  PartialAgentSpawnError,
} from "../types";

const workspace = await mkdtemp(join(tmpdir(), "flywheel-acp-protocol-"));
const running: { driver: AcpDriver; id: string }[] = [];
let nextId = 0;

// Independent ACP peer. Request/response logs let tests assert wire semantics,
// including permissions, cancellation, model selection, and session continuity.
const adapterSource = String.raw`
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
import { spawn } from "node:child_process";
const scenario = process.env.ACP_TEST_SCENARIO;
const record = process.env.ACP_TEST_RECORD;
if(scenario === "slow-exit") {
  process.on("SIGTERM",()=>setTimeout(()=>process.exit(0),100));
  process.on("exit",code=>appendFileSync(record,JSON.stringify({exited:code})+"\n"));
}
const sessionId = "adapter-session";
let model = "model-a";
let active;
let turns = 0;
const configs = () => [{id:"model",name:"Model",category:"model",type:"select",currentValue:model,
  options:[{group:"Models",options:[{value:"model-a",name:"A"},{value:"model-b",name:"B"}]}]}];
const send = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const result = (id, value) => send({jsonrpc:"2.0",id,result:value});
const update = (value) => send({jsonrpc:"2.0",method:"session/update",params:{sessionId,update:value}});
const accountEnvironment = () => Object.fromEntries([
  "HOME", "USERPROFILE", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR",
  "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS",
  "CLOUDSDK_CONFIG", "OPENAI_FLYWHEEL_TEST_SECRET", "FLYWHEEL_TEST_KEEP", "FLYWHEEL_TEST_REMOVE",
].map(name => [name, process.env[name] ?? null]));
const finish = (reason="end_turn") => { if(active) {result(active.id,{stopReason:reason});active=undefined;} };
const permission = (id=77) => send({jsonrpc:"2.0",id,method:"session/request_permission",params:{
  sessionId,toolCall:{toolCallId:"tool-1",title:"Run tests",kind:"execute",rawInput:{command:"bun test"}},
  options:scenario === "always-only" ? [{optionId:"always",name:"Always",kind:"allow_always"}] : [
    {optionId:"always",name:"Always",kind:"allow_always"},
    {optionId:"once",name:"Allow once",kind:"allow_once"},
    {optionId:"deny",name:"Reject",kind:"reject_once"}]}});
createInterface({input:process.stdin}).on("line", async (line) => {
  const message = JSON.parse(line);
  appendFileSync(record,JSON.stringify(message)+"\n");
  const {id,method,params} = message;
  if(method === "initialize") {
    if(scenario === "isolated-account") appendFileSync(record,JSON.stringify({environment:accountEnvironment()})+"\n");
    if(scenario === "init-timeout") return;
    if(scenario === "init-null") return result(id,null);
    if(scenario === "init-error-malformed") return send({jsonrpc:"2.0",id,error:{code:-1}});
    const reply = () => result(id,{protocolVersion:scenario === "wrong-version" ? 9 : 1,
      agentCapabilities:{},authMethods:[{id:"existing",name:"Existing credentials"}]});
    if(scenario === "slow-init") return setTimeout(reply,50);
    return reply();
  }
  if(method === "authenticate") return result(id,{});
  if(method === "session/new") {
    if(scenario === "auth-required") return send({jsonrpc:"2.0",id,error:{code:-32000,message:"Authentication required"}});
    if(scenario === "setup-held-pipes") {
      // The adapter can exit while a child still owns its stdio descriptors.
      // Keep the drain incomplete long enough to exercise the cleanup deadline.
      spawn(process.execPath,["-e","setTimeout(()=>{},400)"],{stdio:["ignore",process.stdout,process.stderr]});
      return result(id,{sessionId});
    }
    // Both frames in one write deliberately exercise the response/notification race.
    process.stdout.write(JSON.stringify({jsonrpc:"2.0",id,result:{sessionId,
      ...(scenario === "no-model-config" ? {} : {configOptions:configs()})}})+"\n"+
      JSON.stringify({jsonrpc:"2.0",method:"session/update",params:{sessionId,update:{
        sessionUpdate:"config_option_update",configOptions:configs()}}})+"\n");
    return;
  }
  if(method === "session/set_config_option") {
    if(scenario !== "wrong-model") model=params.value;
    return result(id,{configOptions:configs()});
  }
  if(method === "session/prompt") {
    active=message; turns++;
    if(["hang","ignore-cancel","cancel-permission","late-permission","slow-exit","cancel-completes"].includes(scenario)) {
      if(scenario === "cancel-permission") permission();
      return;
    }
    if(scenario.startsWith("stop-") && turns === 1) {
      update({sessionUpdate:"agent_message_chunk",content:{type:"text",text:"partial response"}});
      return finish(scenario.slice(5));
    }
    if(scenario === "bad-json") return process.stdout.write("not-json\n");
    if(scenario === "bad-utf8") return process.stdout.write(Buffer.from([0xff,0x0a]));
    if(scenario === "oversized") return process.stdout.write("x".repeat(9000));
    if(scenario === "truncated") { process.stdout.write('{"jsonrpc":'); return process.exit(0); }
    if(scenario === "wrong-session") {
      send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"foreign",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"foreign"}}}});
      return;
    }
    if(scenario === "unknown-response") return result(876,{});
    if(scenario === "bad-stop") return result(id,{stopReason:"invented"});
    if(scenario === "model-changed") {
      model="model-b";update({sessionUpdate:"config_option_update",configOptions:configs()});return;
    }
    if(scenario === "exit") return process.exit(7);
    if(["permission","always-only"].includes(scenario)) {
      update({sessionUpdate:"tool_call",toolCallId:"tool-1",title:"Run tests",kind:"execute",status:"pending"});
      permission();return;
    }
    if(scenario === "client-fs") {
      send({jsonrpc:"2.0",id:91,method:"fs/read_text_file",params:{sessionId,path:"/etc/passwd"}});return;
    }
    if(scenario === "stream") {
      update({sessionUpdate:"agent_thought_chunk",content:{type:"text",text:"Inspecting"}});
      const text=Buffer.from(JSON.stringify({jsonrpc:"2.0",method:"session/update",params:{sessionId,
        update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"Hello 🌍"}}}})+"\n");
      const split=text.indexOf(Buffer.from("🌍"))+2;
      process.stdout.write(text.subarray(0,split));
      await new Promise(resolve=>setTimeout(resolve,5));
      process.stdout.write(text.subarray(split));
      update({sessionUpdate:"tool_call",toolCallId:"read-1",title:"Read file",kind:"read",status:"in_progress",
        rawInput:{file_path:"src/index.ts"},locations:[{path:"src/index.ts",line:1}]});
      update({sessionUpdate:"tool_call_update",toolCallId:"read-1",status:"completed",rawOutput:"file contents"});
      // Repeated completion must not count the same tool twice.
      update({sessionUpdate:"tool_call_update",toolCallId:"read-1",status:"completed"});
      update({sessionUpdate:"usage_update",used:80,size:100,cost:{amount:3,currency:"USD"}});
      return finish();
    }
    update({sessionUpdate:"agent_message_chunk",content:{type:"text",text:JSON.stringify({
      turns,model,cwd:process.cwd(),prompt:params.prompt,
      ...(scenario === "isolated-account" ? {environment:accountEnvironment()} : {})})}});
    return finish();
  }
  if(method === "session/cancel") {
    if(scenario === "ignore-cancel") return;
    if(scenario === "late-permission") permission(78);
    update({sessionUpdate:"agent_message_chunk",content:{type:"text",text:"cancelled cleanly"}});
    return finish(scenario === "cancel-completes" ? "end_turn" : "cancelled");
  }
  if(!method && id === 77) {
    if(scenario === "cancel-permission") return;
    update({sessionUpdate:"agent_message_chunk",content:{type:"text",text:JSON.stringify(message.result.outcome)}});
    return finish();
  }
  if(!method && id === 91) {
    update({sessionUpdate:"agent_message_chunk",content:{type:"text",text:JSON.stringify(message.error)}});
    return finish();
  }
});
`;

async function fixture(scenario = "normal", options: AcpDriverOptions = {}) {
  const id = `acp-${++nextId}`;
  const record = join(workspace, `${id}.jsonl`);
  const driver = await createAcpDriver({
    agentBinary: process.execPath,
    agentArgs: ["-e", adapterSource],
    rpcTimeoutMs: 5000,
    promptTimeoutMs: 2000,
    cancellationTimeoutMs: 300,
    outputDrainTimeoutMs: 1000,
    ...options,
    agentEnv: {
      ACP_TEST_SCENARIO: scenario,
      ACP_TEST_RECORD: record,
      ...options.agentEnv,
    },
  });
  const config: AgentConfig = {
    id,
    provider: "claude",
    model: "model-a",
    workingDirectory: workspace,
  };
  return {
    driver,
    config,
    async spawn(overrides: Partial<AgentConfig> = {}) {
      const result = await driver.spawn({ ...config, ...overrides });
      running.push({ driver, id: result.agent.id });
      return result;
    },
    async messages() {
      return (await readFile(record, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    },
  };
}

async function eventually(check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!(await check())) {
    if (Date.now() >= deadline)
      throw new Error("ACP test condition did not settle");
    await Bun.sleep(5);
  }
}

async function settled(driver: AcpDriver, id: string): Promise<void> {
  await eventually(
    async () => (await driver.getState(id)).activityState === "idle",
  );
}

function collect(driver: AcpDriver, id: string) {
  const controller = new AbortController();
  const events: AgentEvent[] = [];
  const done = (async () => {
    for await (const event of driver.subscribe(id, controller.signal))
      events.push(event);
  })();
  return {
    events,
    done,
    async stop() {
      controller.abort();
      await done;
    },
  };
}

afterEach(async () => {
  for (const { driver, id } of running.splice(0)) {
    const present = await driver.getState(id).then(
      () => true,
      (error: unknown) => {
        if (
          error instanceof Error &&
          error.message === `Agent not found: ${id}`
        )
          return false;
        throw error;
      },
    );
    if (present) await driver.terminate(id, false);
  }
});

describe("ACP v1 subprocess client", () => {
  it("negotiates protocol, cwd and exact model without provider CLI flags", async () => {
    const peer = await fixture();
    const { agent } = await peer.spawn({
      model: "model-b",
      systemPrompt: "Review carefully",
    });
    expect(agent.activityState).toBe("idle");
    await peer.driver.send(agent.id, "first");
    await settled(peer.driver, agent.id);
    await peer.driver.send(agent.id, "second");
    await settled(peer.driver, agent.id);
    const messages = await peer.messages();
    expect(messages[0]).toMatchObject({
      jsonrpc: "2.0",
      method: "initialize",
      params: {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
      },
    });
    expect(messages.find((m) => m.method === "session/new")?.params).toEqual({
      cwd: workspace,
      mcpServers: [],
    });
    expect(
      messages.find((m) => m.method === "session/set_config_option")?.params,
    ).toEqual({
      sessionId: "adapter-session",
      configId: "model",
      value: "model-b",
    });
    const prompts = messages.filter((m) => m.method === "session/prompt");
    expect(prompts).toHaveLength(2);
    expect(prompts[0]?.params.prompt).toEqual([
      {
        type: "text",
        text: "Session instructions supplied by the operator:\nReview carefully",
      },
      { type: "text", text: "first" },
    ]);
    expect(prompts[1]?.params).toEqual({
      sessionId: "adapter-session",
      prompt: [{ type: "text", text: "second" }],
    });
    const outputs = await peer.driver.getOutput(agent.id);
    expect(JSON.parse(outputs[1]!.content)).toMatchObject({
      turns: 2,
      model: "model-b",
      cwd: workspace,
    });
  });

  it("health checks the protocol without creating a session or sending prompts", async () => {
    const peer = await fixture();
    expect(await peer.driver.isHealthy()).toBe(true);
    expect((await peer.messages()).map((m) => m.method)).toEqual([
      "initialize",
    ]);
    const ordinary = await createAcpDriver({
      agentBinary: "echo",
      rpcTimeoutMs: 100,
    });
    expect(await ordinary.isHealthy()).toBe(false);
    const absent = await createAcpDriver({
      agentBinary: "/missing/flywheel-acp-adapter",
    });
    expect(await absent.isHealthy()).toBe(false);
  });

  it("requires an explicit isolated environment contract and never authenticates a bound account", async () => {
    const advertised = createDriverOptions("acp");
    const driver = new AcpDriver({
      ...advertised,
      capabilities: { ...advertised.capabilities, accountIsolation: true },
    });
    const binding: AgentAccountBinding = {
      accountId: "selected-account",
      workspaceId: "workspace-a",
      provider: "claude",
    };
    expect(driver.getCapabilities().accountIsolation).toBe(false);
    expect(await driver.isAccountHealthy(binding)).toBe(false);
    await expect(
      driver.spawn({
        id: "unbound-contract",
        model: "model-a",
        workingDirectory: workspace,
        ...binding,
      }),
    ).rejects.toThrow("opted-in adapter");
    await expect(
      createAcpDriver({
        authMethodId: "existing",
        resolveAccountEnvironment: async () => ({ set: {}, unset: [] }),
      }),
    ).rejects.toThrow("without an authentication flow");
  });

  it("probes and runs simultaneous selected accounts in separate private process environments", async () => {
    const bindings: AgentAccountBinding[] = [];
    const previousAmbient = process.env["OPENAI_FLYWHEEL_TEST_SECRET"];
    process.env["OPENAI_FLYWHEEL_TEST_SECRET"] = "ambient-test-secret";
    try {
      const peer = await fixture("isolated-account", {
        provider: "codex",
        agentEnv: {
          HOME: "/configured-ambient-home",
          USERPROFILE: "/configured-user-home",
          XDG_CONFIG_HOME: "/configured-config",
          XDG_DATA_HOME: "/configured-data",
          CODEX_HOME: "/configured-codex",
          CLAUDE_CONFIG_DIR: "/configured-claude",
          OPENAI_API_KEY: "configured-openai-secret",
          ANTHROPIC_API_KEY: "configured-anthropic-secret",
          GEMINI_API_KEY: "configured-gemini-secret",
          GOOGLE_APPLICATION_CREDENTIALS: "/configured-google-secret",
          CLOUDSDK_CONFIG: "/configured-cloudsdk",
          FLYWHEEL_TEST_KEEP: "trusted-launch-setting",
          FLYWHEEL_TEST_REMOVE: "removed-by-profile",
        },
        resolveAccountEnvironment: async (binding) => {
          bindings.push(structuredClone(binding));
          return {
            set: {
              HOME: `/private/${binding.accountId}`,
              CODEX_HOME: `/private/${binding.accountId}/codex`,
              OPENAI_API_KEY: `selected-key-${binding.accountId}`,
            },
            unset: ["FLYWHEEL_TEST_REMOVE"],
          };
        },
      });
      const account = (accountId: string): AgentAccountBinding => ({
        accountId,
        workspaceId: "workspace-a",
        provider: "codex",
      });
      expect(peer.driver.getCapabilities()).toMatchObject({
        accountIsolation: true,
        usageAccounting: false,
        checkpoint: false,
      });
      expect(await peer.driver.isAccountHealthy(account("one"))).toBe(true);
      expect(
        (await peer.messages())
          .filter((message) => message.method)
          .map((message) => message.method),
      ).toEqual(["initialize"]);
      const agents = await Promise.all(
        ["one", "two"].map((accountId) =>
          peer.spawn({
            ...account(accountId),
            id: `isolated-${accountId}`,
            model: "model-b",
          }),
        ),
      );
      for (const { agent } of agents) {
        await peer.driver.send(agent.id, "inspect isolated runtime");
        await settled(peer.driver, agent.id);
        const output = JSON.parse(
          (await peer.driver.getOutput(agent.id))[0]!.content,
        );
        const accountId = agent.config.accountId!;
        expect(output.environment).toEqual({
          HOME: `/private/${accountId}`,
          CODEX_HOME: `/private/${accountId}/codex`,
          OPENAI_API_KEY: `selected-key-${accountId}`,
          FLYWHEEL_TEST_KEEP: "trusted-launch-setting",
          USERPROFILE: null,
          XDG_CONFIG_HOME: null,
          XDG_DATA_HOME: null,
          CLAUDE_CONFIG_DIR: null,
          ANTHROPIC_API_KEY: null,
          GEMINI_API_KEY: null,
          GOOGLE_APPLICATION_CREDENTIALS: null,
          CLOUDSDK_CONFIG: null,
          OPENAI_FLYWHEEL_TEST_SECRET: null,
          FLYWHEEL_TEST_REMOVE: null,
        });
        expect(output.model).toBe("model-b");
        const state = JSON.stringify(await peer.driver.getState(agent.id));
        expect(state).not.toContain("selected-key-");
        expect(state).not.toContain("/private/");
        expect(agent.config).toMatchObject(account(accountId));
      }
      expect(bindings).toEqual([
        account("one"),
        account("one"),
        account("two"),
      ]);
      const messages = (await peer.messages()).filter(
        (message) => message.method,
      );
      expect(
        messages.some((message) => message.method === "authenticate"),
      ).toBe(false);
      expect(JSON.stringify(messages)).not.toContain("selected-key-");
      expect(JSON.stringify(messages)).not.toContain("/private/");
      expect(process.env["OPENAI_FLYWHEEL_TEST_SECRET"]).toBe(
        "ambient-test-secret",
      );
    } finally {
      if (previousAmbient === undefined)
        delete process.env["OPENAI_FLYWHEEL_TEST_SECRET"];
      else process.env["OPENAI_FLYWHEEL_TEST_SECRET"] = previousAmbient;
    }
  });

  it("revalidates the exact account at spawn and never reuses another account's health", async () => {
    let ready = true;
    const calls: AgentAccountBinding[] = [];
    const peer = await fixture("normal", {
      provider: "gemini",
      resolveAccountEnvironment: async (binding) => {
        calls.push(structuredClone(binding));
        if (
          !ready ||
          binding.accountId !== "accepted" ||
          binding.workspaceId !== "workspace-a"
        )
          throw new Error("synthetic-private-resolver-failure");
        return { set: { HOME: "/private/gemini" }, unset: [] };
      },
    });
    const accepted: AgentAccountBinding = {
      provider: "gemini",
      accountId: "accepted",
      workspaceId: "workspace-a",
    };
    expect(await peer.driver.isHealthy()).toBe(true);
    expect(await peer.driver.isAccountHealthy(accepted)).toBe(true);
    expect(
      await peer.driver.isAccountHealthy({
        ...accepted,
        accountId: "rejected",
      }),
    ).toBe(false);
    expect(
      await peer.driver.isAccountHealthy({ ...accepted, provider: "codex" }),
    ).toBe(false);
    expect(
      await peer.driver.isAccountHealthy({
        ...accepted,
        workspaceId: "other-workspace",
      }),
    ).toBe(false);
    ready = false;
    await expect(peer.spawn(accepted)).rejects.toThrow(
      "The selected isolated ACP account could not be verified",
    );
    expect(calls).toEqual([
      accepted,
      { ...accepted, accountId: "rejected" },
      { ...accepted, workspaceId: "other-workspace" },
      accepted,
    ]);
    expect((await peer.messages()).map((message) => message.method)).toEqual([
      "initialize",
      "initialize",
    ]);
    await expect(peer.driver.getState(peer.config.id)).rejects.toThrow(
      "not found",
    );
    const malformed = await fixture("normal", {
      provider: "codex",
      resolveAccountEnvironment: async () => ({
        set: { HOME: "/private/codex" },
        unset: [],
      }),
    });
    expect(
      await malformed.driver.isAccountHealthy({
        ...accepted,
        provider: "codex",
      }),
    ).toBe(false);
    await expect(
      malformed.spawn({ ...accepted, provider: "codex" }),
    ).rejects.toThrow("invalid isolated environment");
  });

  it.each([
    ["wrong-version", "Unsupported ACP protocol version"],
    ["init-null", "Invalid ACP result"],
    ["init-error-malformed", "Invalid ACP error message"],
    ["auth-required", "Authentication required"],
    ["no-model-config", "does not advertise a model"],
  ])("rejects unusable setup: %s", async (scenario, message) => {
    const peer = await fixture(scenario);
    await expect(peer.spawn()).rejects.toThrow(message);
  });

  it("times out initialization and reserves capacity while setup is in flight", async () => {
    const stalled = await fixture("init-timeout", { rpcTimeoutMs: 50 });
    await expect(stalled.spawn()).rejects.toThrow("initialize timed out");
    const peer = await fixture("slow-init", { maxConcurrentAgents: 1 });
    const first = peer.spawn();
    await expect(peer.spawn()).rejects.toThrow("already exists");
    await expect(peer.spawn({ id: "another-agent" })).rejects.toThrow(
      "capacity",
    );
    await first;
  });

  it("releases a crashed adapter's capacity and completes its event stream", async () => {
    const peer = await fixture("exit", { maxConcurrentAgents: 1 });
    await peer.spawn();
    const observed = collect(peer.driver, peer.config.id);
    await peer.driver.send(peer.config.id, "exit");
    await eventually(async () =>
      observed.events.some((event) => event.type === "terminated"),
    );
    await observed.done;
    expect(
      observed.events.filter((event) => event.type === "terminated"),
    ).toEqual([expect.objectContaining({ reason: "error", exitCode: 7 })]);
    await expect(peer.driver.getState(peer.config.id)).rejects.toThrow(
      "not found",
    );
    const replacement = await peer.spawn({ id: "after-crashed-adapter" });
    expect(replacement.agent.activityState).toBe("idle");
  });

  it("retains failed-spawn ownership until incomplete cleanup can be retried", async () => {
    const peer = await fixture("setup-held-pipes", {
      maxConcurrentAgents: 1,
      outputDrainTimeoutMs: 30,
    });
    const failure = await peer.spawn().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(PartialAgentSpawnError);
    if (!(failure instanceof PartialAgentSpawnError))
      throw new Error("Failed spawn must return a cleanup ownership receipt");
    running.push({ driver: peer.driver, id: peer.config.id });
    expect(failure.getRetainedAgent()).toMatchObject({
      id: peer.config.id,
      driverId: peer.driver.driverId,
      activityState: "error",
    });
    expect((await peer.driver.getState(peer.config.id)).activityState).toBe(
      "error",
    );
    await expect(peer.spawn()).rejects.toThrow("already exists");
    await expect(
      peer.spawn({ id: "while-cleanup-unconfirmed" }),
    ).rejects.toThrow("capacity");
    await expect(
      peer.driver.send(peer.config.id, "must not run"),
    ).rejects.toThrow();
    const observed = collect(peer.driver, peer.config.id);
    await eventually(async () => {
      try {
        await peer.driver.terminate(peer.config.id, false);
        return true;
      } catch (error) {
        if (
          error instanceof Error &&
          error.message.includes("output pipes did not close")
        )
          return false;
        throw error;
      }
    });
    await observed.done;
    expect(
      observed.events.filter((event) => event.type === "terminated"),
    ).toHaveLength(1);
    await expect(peer.driver.getState(peer.config.id)).rejects.toThrow(
      "not found",
    );
  });

  it("settles concurrent termination through one owner and permits reusing the ID", async () => {
    const peer = await fixture("slow-exit", { maxConcurrentAgents: 1 });
    await peer.spawn();
    const observed = collect(peer.driver, peer.config.id);
    await peer.driver.send(peer.config.id, "run");
    await Promise.all([
      peer.driver.terminate(peer.config.id),
      peer.driver.terminate(peer.config.id),
    ]);
    await observed.done;
    expect(
      observed.events.filter((event) => event.type === "terminated"),
    ).toHaveLength(1);
    expect(
      (await peer.messages()).filter(
        (message) => message.method === "session/cancel",
      ),
    ).toHaveLength(1);
    const replacement = await peer.spawn();
    expect(replacement.agent.activityState).toBe("idle");
    await peer.driver.send(peer.config.id, "new session");
    await peer.driver.interrupt(peer.config.id);
    expect((await peer.driver.getState(peer.config.id)).activityState).toBe(
      "idle",
    );
  });

  it("only invokes an explicitly requested advertised authentication method", async () => {
    const peer = await fixture("normal", { authMethodId: "existing" });
    await peer.spawn();
    expect((await peer.messages()).map((m) => m.method)).toEqual([
      "initialize",
      "authenticate",
      "session/new",
    ]);
    const unknown = await fixture("normal", { authMethodId: "unadvertised" });
    await expect(unknown.spawn()).rejects.toThrow("not advertised");
  });

  it("refuses unadvertised models and adapters that ignore the requested model", async () => {
    const unavailable = await fixture();
    await expect(unavailable.spawn({ model: "unavailable" })).rejects.toThrow(
      "not advertised",
    );
    const mismatch = await fixture("wrong-model");
    await expect(mismatch.spawn({ model: "model-b" })).rejects.toThrow(
      "did not confirm",
    );
  });

  it("does not claim billing or portable checkpoint support", async () => {
    const peer = await fixture();
    expect(peer.driver.getCapabilities()).toMatchObject({
      checkpoint: false,
      usageAccounting: false,
      streaming: true,
      interrupt: true,
    });
    await expect(
      peer.spawn({ providerOptions: { conversationHistory: [] } }),
    ).rejects.toThrow("cannot import");
    await expect(
      peer.spawn({ providerOptions: { toolState: {} } }),
    ).rejects.toThrow("cannot import");
    await expect(peer.spawn({ workingDirectory: "relative" })).rejects.toThrow(
      "absolute",
    );
    await expect(peer.spawn({ provider: "codex" })).rejects.toThrow(
      "only supports claude",
    );
  });

  it("streams split Unicode, thoughts, merged tool results and active context without billing it", async () => {
    const peer = await fixture("stream");
    await peer.spawn();
    const observed = collect(peer.driver, peer.config.id);
    await peer.driver.send(peer.config.id, "inspect");
    await settled(peer.driver, peer.config.id);
    await observed.stop();
    const output = await peer.driver.getOutput(peer.config.id);
    expect(output.find((line) => line.type === "text")?.content).toBe(
      "Hello 🌍",
    );
    expect(output.find((line) => line.type === "thinking")?.content).toBe(
      "Inspecting",
    );
    const starts = observed.events.filter((e) => e.type === "tool_call_start");
    const ends = observed.events.filter((e) => e.type === "tool_call_end");
    expect(starts).toHaveLength(1);
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({
      toolId: "read-1",
      toolName: "Read file",
      output: "file contents",
      success: true,
    });
    expect(observed.events.filter((e) => e.type === "file_read")).toHaveLength(
      1,
    );
    expect(observed.events.filter((e) => e.type === "usage")).toHaveLength(0);
    expect(await peer.driver.getState(peer.config.id)).toMatchObject({
      contextUsage: { tokens: 80, estimated: false },
      contextHealth: "warning",
      tokenUsage: { totalTokens: 0 },
    });
  });

  it.each([
    "max_tokens",
    "max_turn_requests",
    "refusal",
    "cancelled",
  ])("reports %s before idle and keeps the session available for an explicit follow-up", async (stopReason) => {
    const peer = await fixture(`stop-${stopReason}`);
    await peer.spawn();
    const observed = collect(peer.driver, peer.config.id);
    try {
      await peer.driver.send(peer.config.id, "run");
      await eventually(async () =>
        observed.events.some(
          (event) => event.type === "state_change" && event.newState === "idle",
        ),
      );
      const diagnosticIndex = observed.events.findIndex(
        (event) => event.type === "output" && event.output.type === "error",
      );
      const interruptIndex = observed.events.findIndex(
        (event) => event.type === "interrupt",
      );
      const idleIndex = observed.events.findIndex(
        (event) => event.type === "state_change" && event.newState === "idle",
      );
      expect(diagnosticIndex).toBeGreaterThan(-1);
      expect(interruptIndex).toBeGreaterThan(diagnosticIndex);
      expect(idleIndex).toBeGreaterThan(interruptIndex);
      expect(observed.events[interruptIndex]).toMatchObject({
        type: "interrupt",
        reason: stopReason === "max_tokens" ? "context_limit" : "system",
      });
      expect(
        observed.events.filter((event) => event.type === "error"),
      ).toHaveLength(0);
      expect(
        (await peer.driver.getOutput(peer.config.id)).at(-1),
      ).toMatchObject({
        type: "error",
        content: `ACP prompt stopped before completing: ${stopReason}`,
        metadata: {
          code: `ACP_PROMPT_${stopReason.toUpperCase()}`,
          acpStopReason: stopReason,
        },
      });

      await peer.driver.send(peer.config.id, "explicit follow-up");
      await settled(peer.driver, peer.config.id);
      const messages = await peer.messages();
      expect(
        messages.filter((message) => message.method === "session/new"),
      ).toHaveLength(1);
      const prompts = messages.filter(
        (message) => message.method === "session/prompt",
      );
      expect(prompts).toHaveLength(2);
      expect(prompts[1]?.params.sessionId).toBe("adapter-session");
      expect(
        JSON.parse(
          (await peer.driver.getOutput(peer.config.id)).at(-1)!.content,
        ),
      ).toMatchObject({
        turns: 2,
        prompt: [{ type: "text", text: "explicit follow-up" }],
      });
    } finally {
      await observed.stop();
    }
  });

  it.each([
    "hang",
    "cancel-completes",
  ])("publishes a user interrupt before idle even when cancellation races completion: %s", async (scenario) => {
    const peer = await fixture(scenario);
    await peer.spawn();
    const observed = collect(peer.driver, peer.config.id);
    try {
      await peer.driver.send(peer.config.id, "run");
      await peer.driver.interrupt(peer.config.id);
      await eventually(async () =>
        observed.events.some(
          (event) => event.type === "state_change" && event.newState === "idle",
        ),
      );
      const interruptIndex = observed.events.findIndex(
        (event) => event.type === "interrupt",
      );
      const idleIndex = observed.events.findIndex(
        (event) => event.type === "state_change" && event.newState === "idle",
      );
      expect(interruptIndex).toBeGreaterThan(-1);
      expect(idleIndex).toBeGreaterThan(interruptIndex);
      expect(
        observed.events.filter((event) => event.type === "interrupt"),
      ).toHaveLength(1);
      expect(observed.events[interruptIndex]).toMatchObject({ reason: "user" });
      expect(
        observed.events.filter((event) => event.type === "error"),
      ).toHaveLength(0);
    } finally {
      await observed.stop();
    }
  });

  it("denies permission by default and never promotes an approval to allow_always", async () => {
    const denied = await fixture("permission");
    await denied.spawn();
    await denied.driver.send(denied.config.id, "run");
    await settled(denied.driver, denied.config.id);
    expect((await denied.messages()).find((m) => m.id === 77)?.result).toEqual({
      outcome: { outcome: "selected", optionId: "deny" },
    });
    const requests: unknown[] = [];
    const allowed = await fixture("permission", {
      authorizeTool: async (request) => {
        requests.push(request.toolCall);
        return { allowed: true };
      },
    });
    await allowed.spawn();
    await allowed.driver.send(allowed.config.id, "run");
    await settled(allowed.driver, allowed.config.id);
    expect(requests[0]).toMatchObject({
      toolCallId: "tool-1",
      kind: "execute",
      rawInput: { command: "bun test" },
    });
    expect((await allowed.messages()).find((m) => m.id === 77)?.result).toEqual(
      { outcome: { outcome: "selected", optionId: "once" } },
    );
    const unsafeChoice = await fixture("always-only", {
      authorizeTool: async () => ({ allowed: true }),
    });
    await unsafeChoice.spawn();
    await unsafeChoice.driver.send(unsafeChoice.config.id, "run");
    await settled(unsafeChoice.driver, unsafeChoice.config.id);
    expect(
      (await unsafeChoice.messages()).find((m) => m.id === 77)?.result,
    ).toEqual({ outcome: { outcome: "cancelled" } });
  });

  it("cancels pending permission and waits for the prompt response before allowing another turn", async () => {
    let finishApproval: ((decision: { allowed: boolean }) => void) | undefined;
    let approvalSignal: AbortSignal | undefined;
    const peer = await fixture("cancel-permission", {
      authorizeTool: (request) => {
        approvalSignal = request.signal;
        return new Promise((resolve) => {
          finishApproval = resolve;
        });
      },
    });
    await peer.spawn();
    await peer.driver.send(peer.config.id, "run");
    await eventually(async () => Boolean(approvalSignal));
    await expect(peer.driver.send(peer.config.id, "overlap")).rejects.toThrow(
      "not settled",
    );
    expect((await peer.driver.getState(peer.config.id)).activityState).toBe(
      "waiting_input",
    );
    await peer.driver.interrupt(peer.config.id);
    expect(approvalSignal?.aborted).toBe(true);
    finishApproval?.({ allowed: true });
    await settled(peer.driver, peer.config.id);
    const messages = await peer.messages();
    expect(messages.find((m) => m.method === "session/cancel")).toEqual({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: "adapter-session" },
    });
    expect(messages.find((m) => m.id === 77)?.result).toEqual({
      outcome: { outcome: "cancelled" },
    });
    expect((await peer.driver.getOutput(peer.config.id)).at(-1)?.content).toBe(
      "cancelled cleanly",
    );
    await peer.driver.send(peer.config.id, "next");
    await peer.driver.interrupt(peer.config.id);
  });

  it("rejects late permission prompts after cancellation without invoking an approver", async () => {
    let approvals = 0;
    const peer = await fixture("late-permission", {
      authorizeTool: async () => {
        approvals++;
        return { allowed: true };
      },
    });
    await peer.spawn();
    await peer.driver.send(peer.config.id, "run");
    await peer.driver.interrupt(peer.config.id);
    await eventually(async () =>
      (await peer.messages()).some((m) => m.id === 78),
    );
    expect(approvals).toBe(0);
    expect((await peer.messages()).find((m) => m.id === 78)?.result).toEqual({
      outcome: { outcome: "cancelled" },
    });
  });

  it("fails an adapter that ignores protocol cancellation instead of claiming idle", async () => {
    const peer = await fixture("ignore-cancel", { cancellationTimeoutMs: 50 });
    await peer.spawn();
    const observed = collect(peer.driver, peer.config.id);
    await peer.driver.send(peer.config.id, "run");
    await expect(peer.driver.interrupt(peer.config.id)).rejects.toThrow(
      "cancellation did not settle",
    );
    await eventually(async () =>
      observed.events.some((event) => event.type === "terminated"),
    );
    await observed.done;
    expect(observed.events.some((event) => event.type === "error")).toBe(true);
    expect(
      observed.events.some(
        (event) => event.type === "state_change" && event.newState === "idle",
      ),
    ).toBe(false);
    await expect(peer.driver.getState(peer.config.id)).rejects.toThrow(
      "not found",
    );
  });

  it("rejects unadvertised client file access with method-not-found", async () => {
    const peer = await fixture("client-fs");
    await peer.spawn();
    await peer.driver.send(peer.config.id, "run");
    await settled(peer.driver, peer.config.id);
    expect((await peer.messages()).find((m) => m.id === 91)?.error.code).toBe(
      -32601,
    );
  });

  it("graceful termination cancels the active turn and waits for the child to exit", async () => {
    const peer = await fixture("slow-exit");
    await peer.spawn();
    await peer.driver.send(peer.config.id, "run");
    await peer.driver.terminate(peer.config.id);
    running.splice(
      running.findIndex((entry) => entry.driver === peer.driver),
      1,
    );
    const messages = await peer.messages();
    expect(
      messages.some((message) => message.method === "session/cancel"),
    ).toBe(true);
    expect(messages.at(-1)).toEqual({ exited: 0 });
    await expect(peer.driver.getState(peer.config.id)).rejects.toThrow(
      "Agent not found",
    );
  });

  it.each([
    "bad-json",
    "bad-utf8",
    "oversized",
    "truncated",
    "wrong-session",
    "unknown-response",
    "bad-stop",
    "model-changed",
    "exit",
    "hang",
  ])("fails and stops an invalid or stalled adapter: %s", async (scenario) => {
    const peer = await fixture(scenario, {
      maxFrameBytes: 4096,
      promptTimeoutMs: 80,
    });
    await peer.spawn();
    const observed = collect(peer.driver, peer.config.id);
    await peer.driver.send(peer.config.id, "run");
    await eventually(async () =>
      observed.events.some((event) => event.type === "terminated"),
    );
    await observed.done;
    expect(
      observed.events.some((e) => e.type === "error" && !e.recoverable),
    ).toBe(true);
    expect(
      observed.events.filter((event) => event.type === "terminated"),
    ).toHaveLength(1);
    await expect(peer.driver.getState(peer.config.id)).rejects.toThrow(
      "not found",
    );
    await expect(peer.driver.send(peer.config.id, "retry")).rejects.toThrow();
  });
});
