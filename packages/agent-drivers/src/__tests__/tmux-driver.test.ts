import { afterEach, describe, expect, it } from "bun:test";
import {
  type CliCommandOptions,
  type CliCommandResult,
  type CliCommandRunner,
  createBunCliRunner,
} from "@flywheel/flywheel-clients";
import { createDriverOptions } from "../base-driver";
import { createTmuxDriver, TmuxDriver, type TmuxDriverOptions } from "../tmux";
import {
  type AgentConfig,
  type AgentEvent,
  PartialAgentSpawnError,
} from "../types";

const config = (overrides: Partial<AgentConfig> = {}): AgentConfig => ({
  id: "terminal-agent",
  provider: "claude",
  model: "requested-model",
  workingDirectory: "/tmp",
  ...overrides,
});

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const ok = (stdout = ""): CliCommandResult => ({
  stdout,
  stderr: "",
  exitCode: 0,
});
const failed = (): CliCommandResult => ({
  stdout: "",
  stderr: "native command failed",
  exitCode: 1,
});

/** Independent native-server state: commands must address the original identity. */
class TmuxFixture implements CliCommandRunner {
  calls: Array<{
    command: string;
    args: string[];
    options?: CliCommandOptions;
  }> = [];
  identity = {
    pid: "101",
    session_id: "$3",
    window_id: "@7",
    pane_id: "%19",
    pane_pid: "919",
  };
  owner = "";
  exists = false;
  dead = false;
  exitCode: number | undefined;
  output = "";
  buffers = new Map<string, string>();
  delivered: string[] = [];
  enters = 0;
  interrupts = 0;
  kills = 0;
  failSetup = false;
  failCapture = false;
  truncateCapture = false;
  timeoutCapture = false;
  failInventory = false;
  failKill = false;
  loseKillReceipt = false;
  loseSendReceipt = false;
  replaceAfterPaste = false;
  malformedSpawn = false;
  spawnGate: Promise<void> | undefined;
  captureGate: Promise<void> | undefined;
  captureEntered: (() => void) | undefined;
  sendGate: Promise<void> | undefined;

  async run(
    command: string,
    rawArgs: string[],
    options?: CliCommandOptions,
  ): Promise<CliCommandResult> {
    const args = rawArgs.slice(2);
    this.calls.push({ command, args, ...(options && { options }) });
    const verb = args[0];
    if (verb === "-V") return ok("tmux 3.4\n");
    if (verb === "new-session") {
      if (this.spawnGate) await this.spawnGate;
      this.exists = true;
      const marker = args[args.indexOf("-F") + 1]?.split("\t")[0];
      return ok(
        this.malformedSpawn
          ? "not a physical receipt\n"
          : `${marker}\t${Object.values(this.identity).join("\t")}\n`,
      );
    }
    if (verb === "load-buffer") {
      this.buffers.set(args[2]!, options?.stdin ?? "");
      return ok();
    }
    if (verb === "delete-buffer") {
      this.buffers.delete(args[2]!);
      return ok();
    }
    if (verb === "display-message") {
      if (this.failInventory) return failed();
      return ok(
        `${this.identity.pid}\n${this.exists ? `${Object.values(this.identity).join("\t")}\n` : ""}`,
      );
    }
    if (verb !== "if-shell")
      throw new Error(`Unexpected native command: ${verb}`);
    const condition = args[4]!;
    const body = args[5]!;
    const owned =
      this.exists &&
      args[3] === this.identity.pane_id &&
      Object.entries(this.identity).every(([key, value]) =>
        condition.includes(`#{==:#{${key}},${value}}`),
      ) &&
      (!condition.includes("@flywheel_owner") ||
        condition.includes(`#{==:#{@flywheel_owner},${this.owner}}`)) &&
      (!condition.includes("#{pane_dead}") || !this.dead);
    if (!owned) {
      expect(args[6]).toMatch(/^has-session -t =flywheel_guard_rejected_/);
      return {
        ...failed(),
        stderr: `can't find session: ${args[6]?.replace("has-session -t =", "")}`,
      };
    }
    expect(body).not.toContain(" ; ");
    if (body.includes("set-option")) {
      if (this.failSetup) return failed();
      const owner = body.match(/@flywheel_owner (\w+)/)?.[1];
      if (owner) this.owner = owner;
      expect(body).toContain(
        body.includes("history-limit")
          ? `-t '${this.identity.session_id}'`
          : `-t ${this.identity.pane_id}`,
      );
      expect(body).not.toContain("agent.0");
      return ok();
    }
    if (body.startsWith("wait-for")) {
      expect(body).toBe(`wait-for -S ${this.owner}`);
      return ok();
    }
    if (body.startsWith("display-message")) {
      return ok(`${this.dead ? 1 : 0}\t${this.exitCode ?? ""}\t\n`);
    }
    if (body.includes("capture-pane")) {
      if (this.failCapture) return failed();
      const snapshot = this.output;
      this.captureEntered?.();
      if (this.captureGate) await this.captureGate;
      return {
        ...ok(snapshot),
        ...(this.truncateCapture && { stdoutTruncated: true }),
        ...(this.timeoutCapture && { timedOut: true }),
      };
    }
    if (body.includes("paste-buffer")) {
      if (this.sendGate) await this.sendGate;
      const buffer = body.match(/paste-buffer -p -r -d -b (\w+)/)?.[1];
      if (!buffer || !this.buffers.has(buffer)) return failed();
      this.delivered.push(this.buffers.get(buffer)!);
      this.buffers.delete(buffer);
      if (this.replaceAfterPaste) this.identity.pane_pid = "2222";
      return this.loseSendReceipt ? failed() : ok();
    }
    if (body.endsWith(" Enter")) {
      this.enters++;
      return ok();
    }
    if (body.includes(" C-c")) {
      this.interrupts++;
      return ok();
    }
    if (body.includes("kill-pane")) {
      if (this.failKill) return failed();
      this.kills++;
      this.exists = false;
      return this.loseKillReceipt ? failed() : ok();
    }
    throw new Error(`Unexpected guarded operation: ${body}`);
  }
}

const drivers: TestTmuxDriver[] = [];
class TestTmuxDriver extends TmuxDriver {
  events: AgentEvent[] = [];
  constructor(options: TmuxDriverOptions = {}) {
    super(
      { ...createDriverOptions("tmux", options), stallThresholdMs: 0 },
      {
        captureIntervalMs: 60000,
        commandTimeoutMs: 1000,
        ...options,
      },
    );
    drivers.push(this);
  }
  protected override emitEvent(agentId: string, event: AgentEvent) {
    this.events.push(event);
    super.emitEvent(agentId, event);
  }
  getSession(agentId: string) {
    // @ts-expect-error - expose native binding solely for lifecycle tests
    return this.sessions.get(agentId);
  }
  async poll(agentId: string) {
    const session = this.getSession(agentId);
    if (session) {
      // @ts-expect-error - deterministic polling without timing-dependent sleeps
      await this.captureOutput(agentId, session);
    }
  }
  dispose() {
    // @ts-expect-error - clear test-only polling without making native assertions
    for (const session of this.sessions.values()) {
      if (session.captureInterval) clearInterval(session.captureInterval);
    }
  }
}

afterEach(() => {
  for (const driver of drivers.splice(0)) driver.dispose();
});

describe("tmux native protocol lifecycle", () => {
  it("exposes terminal capabilities without inventing usage measurements", async () => {
    const fixture = new TmuxFixture();
    const driver = await createTmuxDriver({ runner: fixture });
    expect(await driver.isHealthy()).toBe(true);
    expect(driver.getCapabilities()).toMatchObject({
      terminalAttach: true,
      interrupt: true,
      streaming: true,
      checkpoint: false,
      usageAccounting: false,
    });
    const absent = await createTmuxDriver({
      tmuxBinary: "no-such-tmux-executable",
      commandTimeoutMs: 100,
    });
    expect(await absent.isHealthy()).toBe(false);
  });

  for (const provider of ["claude", "codex", "gemini"] as const) {
    it(`launches ${provider} with the requested model and native directory`, async () => {
      const fixture = new TmuxFixture();
      const driver = new TestTmuxDriver({
        runner: fixture,
        agentEnv: { EXAMPLE: "a'b; $(literal)" },
      });
      const requested = config({
        provider,
        workingDirectory: "/tmp/project with spaces;",
      });
      const { agent } = await driver.spawn(requested);
      const launch = fixture.calls.find(
        (call) => call.args[0] === "new-session",
      )!;
      expect(launch.args[launch.args.indexOf("-c") + 1]).toBe(
        "/tmp/project with spaces\\;",
      );
      expect(launch.args.at(-1)).toContain(
        `'${provider}' '--model' 'requested-model'`,
      );
      expect(launch.args.at(-1)).toContain("'EXAMPLE=a'\\''b; $(literal)'");
      expect(launch.args.join(" ")).not.toContain("--working-directory");
      expect(agent.contextUsage).toBeUndefined();
      requested.provider = "gemini";
      requested.model = "changed";
      expect((await driver.getState(requested.id)).config.model).toBe(
        "requested-model",
      );
      expect(
        fixture.calls.every(
          (call) =>
            call.options?.timeoutMs === 1000 &&
            call.options.maxOutputBytes === 2 * 1024 * 1024,
        ),
      ).toBe(true);
    });
  }

  it("rejects unsupported settings before creating any native process", async () => {
    const fixture = new TmuxFixture();
    const driver = new TestTmuxDriver({ runner: fixture });
    for (const overrides of [
      { systemPrompt: "instructions" },
      { temperature: 0.1 },
      { accountId: "account" },
      { providerOptions: { conversationHistory: [] } },
      { workingDirectory: "relative" },
    ]) {
      await expect(driver.spawn(config(overrides))).rejects.toThrow();
    }
    expect(fixture.calls).toHaveLength(0);
  });

  it("reserves duplicate IDs and capacity while native creation is pending", async () => {
    const fixture = new TmuxFixture();
    const gate = deferred();
    fixture.spawnGate = gate.promise;
    const driver = new TestTmuxDriver({
      runner: fixture,
      maxConcurrentAgents: 1,
    });
    const first = driver.spawn(config());
    await expect(driver.spawn(config())).rejects.toThrow("already exists");
    await expect(driver.spawn(config({ id: "second" }))).rejects.toThrow(
      "capacity",
    );
    gate.resolve();
    await first;
    expect(
      fixture.calls.filter((call) => call.args[0] === "new-session"),
    ).toHaveLength(1);
  });

  it("retains exact partial-spawn ownership when cleanup is unconfirmed", async () => {
    const fixture = new TmuxFixture();
    fixture.failSetup = true;
    fixture.failKill = true;
    fixture.failInventory = true;
    const driver = new TestTmuxDriver({ runner: fixture });
    await expect(driver.spawn(config())).rejects.toBeInstanceOf(
      PartialAgentSpawnError,
    );
    expect((await driver.getState(config().id)).activityState).toBe("error");
    expect(driver.getSession(config().id)?.paneId).toBe("%19");
    await expect(driver.spawn(config())).rejects.toThrow("already exists");
    fixture.failKill = false;
    await driver.terminate(config().id, false);
    expect(fixture.kills).toBe(1);
    await expect(driver.getState(config().id)).rejects.toThrow(
      "Agent not found",
    );
  });

  it("never guesses ownership when creation returned no physical receipt", async () => {
    const fixture = new TmuxFixture();
    fixture.malformedSpawn = true;
    const driver = new TestTmuxDriver({ runner: fixture });
    await expect(driver.spawn(config())).rejects.toThrow(
      "physical spawn receipt",
    );
    expect(fixture.kills).toBe(0);
    expect(fixture.calls).toHaveLength(1);
  });

  it("sends literal multiline input through stdin and does not replay a lost acknowledgement", async () => {
    const fixture = new TmuxFixture();
    const driver = new TestTmuxDriver({ runner: fixture });
    await driver.spawn(config());
    fixture.loseSendReceipt = true;
    const prompt = "quotes ' \"; $(touch not-a-command)\nUnicode: 日本語";
    await expect(driver.send(config().id, prompt)).rejects.toThrow();
    expect(fixture.delivered).toEqual([prompt]);
    expect(fixture.buffers.size).toBe(0);
    expect(
      fixture.calls.some((call) =>
        call.args.some((arg) => arg.includes(prompt)),
      ),
    ).toBe(false);
    await expect(driver.send(config().id, prompt)).rejects.toThrow(
      "admission is closed",
    );
    expect(fixture.delivered).toHaveLength(1);
    await driver.interrupt(config().id);
    expect(fixture.interrupts).toBe(1);
    expect((await driver.getState(config().id)).activityState).toBe("thinking");
    await expect(driver.send(config().id, "new work")).rejects.toThrow("busy");
    fixture.output = "Ready for your command\n>\n";
    await driver.poll(config().id);
    expect((await driver.getState(config().id)).activityState).toBe("idle");
  });

  for (const field of ["pid", "session_id", "window_id", "pane_pid"] as const) {
    it(`does not control a replacement when ${field} changes`, async () => {
      const fixture = new TmuxFixture();
      const driver = new TestTmuxDriver({ runner: fixture });
      await driver.spawn(config());
      fixture.identity[field] = `${fixture.identity[field]}9`;
      await expect(driver.interrupt(config().id)).rejects.toThrow();
      await expect(driver.terminate(config().id, false)).rejects.toThrow();
      expect(fixture.interrupts).toBe(0);
      expect(fixture.kills).toBe(0);
      expect(driver.getSession(config().id)).toBeDefined();
    });
  }

  it("withholds Enter when a paste hook respawns the physical pane", async () => {
    const fixture = new TmuxFixture();
    const driver = new TestTmuxDriver({ runner: fixture });
    await driver.spawn(config());
    fixture.replaceAfterPaste = true;
    await expect(driver.send(config().id, "first prompt")).rejects.toThrow(
      "identity changed",
    );
    expect(fixture.delivered).toEqual(["first prompt"]);
    expect(fixture.enters).toBe(0);
    await expect(driver.send(config().id, "retry")).rejects.toThrow(
      "admission is closed",
    );
  });

  it("rejects a changed ownership token without touching the replacement", async () => {
    const fixture = new TmuxFixture();
    const driver = new TestTmuxDriver({ runner: fixture });
    await driver.spawn(config());
    fixture.owner = "replacement_owner";
    await expect(driver.send(config().id, "work")).rejects.toThrow(
      "identity changed",
    );
    await expect(driver.terminate(config().id, false)).rejects.toThrow();
    expect(fixture.delivered).toHaveLength(0);
    expect(fixture.kills).toBe(0);
    expect(driver.getSession(config().id)).toBeDefined();
  });

  it("retains ownership and reports no termination on failed control and telemetry", async () => {
    const fixture = new TmuxFixture();
    const driver = new TestTmuxDriver({ runner: fixture });
    await driver.spawn(config());
    fixture.failKill = true;
    fixture.failInventory = true;
    await expect(driver.terminate(config().id, false)).rejects.toThrow();
    expect(
      driver.events.filter((event) => event.type === "terminated"),
    ).toHaveLength(0);
    expect((await driver.getState(config().id)).activityState).toBe("error");
    fixture.failKill = false;
    await driver.terminate(config().id, false);
    expect(
      driver.events.filter((event) => event.type === "terminated"),
    ).toHaveLength(1);
    expect(
      fixture.calls.some((call) =>
        call.args.join(" ").includes("kill-session"),
      ),
    ).toBe(false);
  });

  it("reconciles a lost removal receipt only with a successful original-server inventory", async () => {
    const fixture = new TmuxFixture();
    const driver = new TestTmuxDriver({ runner: fixture });
    await driver.spawn(config());
    fixture.loseKillReceipt = true;
    fixture.failInventory = true;
    await expect(driver.terminate(config().id, false)).rejects.toThrow();
    expect(driver.getSession(config().id)).toBeDefined();
    fixture.failInventory = false;
    await driver.terminate(config().id, false);
    await expect(driver.getState(config().id)).rejects.toThrow();
    expect(fixture.kills).toBe(1);
  });

  it("keeps a live agent through monitor failures and never invents normal exit", async () => {
    const fixture = new TmuxFixture();
    const driver = new TestTmuxDriver({
      runner: fixture,
      maxConsecutivePollErrors: 2,
    });
    await driver.spawn(config());
    fixture.failCapture = true;
    fixture.failInventory = true;
    await driver.poll(config().id);
    await driver.poll(config().id);
    expect(driver.events.some((event) => event.type === "terminated")).toBe(
      false,
    );
    expect((await driver.getState(config().id)).activityState).toBe("error");
    await expect(driver.isSessionRunning(config().id)).rejects.toThrow();
    await expect(driver.send(config().id, "work")).rejects.toThrow(
      "admission is closed",
    );
  });

  for (const failure of ["truncateCapture", "timeoutCapture"] as const) {
    it(`rejects ${failure} even when the partial response claims a clean exit`, async () => {
      const fixture = new TmuxFixture();
      const driver = new TestTmuxDriver({
        runner: fixture,
        maxConsecutivePollErrors: 1,
      });
      await driver.spawn(config());
      fixture[failure] = true;
      fixture.dead = true;
      fixture.exitCode = 0;
      fixture.output = "partial terminal data\n";
      await driver.poll(config().id);
      expect(driver.events.some((event) => event.type === "terminated")).toBe(
        false,
      );
      expect(await driver.getOutput(config().id)).toHaveLength(0);
      expect((await driver.getState(config().id)).activityState).toBe("error");
      expect(fixture.kills).toBe(0);
    });
  }

  it("emits fixed-window scrolling increments and ignores blank screen padding", async () => {
    const fixture = new TmuxFixture();
    fixture.output = "first\nsecond\nthird\n    \n    \n";
    const driver = new TestTmuxDriver({ runner: fixture });
    await driver.spawn(config());
    fixture.output = "second\nthird\nfourth\n    \n    \n";
    await driver.poll(config().id);
    await driver.poll(config().id);
    expect(
      (await driver.getOutput(config().id)).map((line) => line.content),
    ).toEqual(["first", "second", "third", "fourth"]);
    fixture.output = "second\nthird\nfourth\nfifth\n    \n";
    await driver.poll(config().id);
    expect((await driver.getOutput(config().id)).at(-1)?.content).toBe("fifth");
  });

  it("fences stale capture results and permits only one poll at a time", async () => {
    const fixture = new TmuxFixture();
    const driver = new TestTmuxDriver({ runner: fixture });
    await driver.spawn(config());
    const gate = deferred();
    fixture.output = "Ready for stale work\n>\n";
    fixture.captureGate = gate.promise;
    const entered = deferred();
    fixture.captureEntered = entered.resolve;
    const pending = driver.poll(config().id);
    await entered.promise;
    const captures = fixture.calls.filter((call) =>
      call.args.join(" ").includes("capture-pane"),
    ).length;
    await driver.poll(config().id);
    expect(
      fixture.calls.filter((call) =>
        call.args.join(" ").includes("capture-pane"),
      ),
    ).toHaveLength(captures);
    await driver.send(config().id, "do work");
    gate.resolve();
    await pending;
    expect((await driver.getState(config().id)).activityState).toBe("thinking");
    expect(await driver.getOutput(config().id)).toHaveLength(0);
  });

  it("settles an accepted send before removing its pane", async () => {
    const fixture = new TmuxFixture();
    const driver = new TestTmuxDriver({ runner: fixture });
    await driver.spawn(config());
    const gate = deferred();
    fixture.sendGate = gate.promise;
    const sending = driver.send(config().id, "work");
    const terminating = driver.terminate(config().id, false);
    await Promise.resolve();
    expect(fixture.kills).toBe(0);
    gate.resolve();
    await Promise.all([sending, terminating]);
    expect(fixture.delivered).toEqual(["work"]);
    expect(fixture.kills).toBe(1);
  });

  it("retains final output and the real exit status", async () => {
    const fixture = new TmuxFixture();
    const driver = new TestTmuxDriver({ runner: fixture });
    await driver.spawn(config());
    fixture.dead = true;
    fixture.exitCode = 7;
    fixture.output = "provider failed\n";
    await driver.poll(config().id);
    const termination = driver.events.find(
      (event) => event.type === "terminated",
    );
    expect(termination).toMatchObject({ reason: "error", exitCode: 7 });
    expect(
      driver.events.findIndex((event) => event.type === "output"),
    ).toBeLessThan(
      driver.events.findIndex((event) => event.type === "terminated"),
    );
    expect(fixture.kills).toBe(1);
    await expect(driver.getState(config().id)).rejects.toThrow();
  });

  it("does not invent an exit status for an externally removed pane", async () => {
    const fixture = new TmuxFixture();
    const driver = new TestTmuxDriver({ runner: fixture });
    await driver.spawn(config());
    fixture.exists = false;
    await driver.poll(config().id);
    expect(
      driver.events.find((event) => event.type === "terminated"),
    ).toMatchObject({ reason: "error", exitCode: undefined });
  });
});

const tmuxBinary = Bun.which("tmux");
const nativeRunner = createBunCliRunner({
  timeoutMs: 2000,
  maxOutputBytes: 1024 * 1024,
});

async function until(check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await Bun.sleep(10);
  }
  throw new Error("Timed out waiting for native provider output");
}

describe.skipIf(!tmuxBinary)("tmux real terminal integration", () => {
  it("applies model/cwd/env, sends and interrupts the original pane, preserving other panes", async () => {
    const socketName = `flywheel-native-${process.pid}-${Date.now()}`;
    const run = (args: string[]) =>
      nativeRunner.run(tmuxBinary!, ["-L", socketName, ...args]);
    const driver = new TestTmuxDriver({
      tmuxBinary: tmuxBinary!,
      socketName,
      agentBinary: "/bin/sh",
      agentEnv: { EXAMPLE: "literal ' ; $(not-command)" },
      agentArgs: [
        "-c",
        'printf \'model=%s cwd=%s env=%s\\n>\\n\' "$2" "$PWD" "$EXAMPLE"; trap \'printf "interrupted\\n>\\n"\' INT; while :; do IFS= read -r line || continue; printf \'received:%s\\n>\\n\' "$line"; done',
        "provider-fixture",
      ],
    });
    try {
      expect(
        (
          await run([
            "-f",
            "/dev/null",
            "new-session",
            "-d",
            "-s",
            "keeper",
            "sleep",
            "60",
          ])
        ).exitCode,
      ).toBe(0);
      expect(
        (await run(["set-option", "-g", "pane-base-index", "7"])).exitCode,
      ).toBe(0);
      expect(
        (await run(["set-option", "-g", "base-index", "9"])).exitCode,
      ).toBe(0);
      await driver.spawn(config());
      await until(async () =>
        (await driver.capturePaneContents(config().id)).includes(
          "model=requested-model cwd=/tmp env=literal ' ; $(not-command)",
        ),
      );
      const session = driver.getSession(config().id)!;
      const extra = await run([
        "split-window",
        "-d",
        "-t",
        session.paneId,
        "-P",
        "-F",
        "#{pane_id}",
        "sleep",
        "60",
      ]);
      expect(extra.exitCode).toBe(0);
      const extraPane = extra.stdout.trim();
      expect((await run(["select-pane", "-t", extraPane])).exitCode).toBe(0);
      await driver.send(config().id, "hello ; $(literal)\nUnicode: 日本語");
      await until(async () => {
        const output = await driver.capturePaneContents(config().id);
        return (
          output.includes("received:hello ; $(literal)") &&
          output.includes("received:Unicode: 日本語")
        );
      });
      await driver.interrupt(config().id);
      await until(async () =>
        (await driver.capturePaneContents(config().id)).includes("interrupted"),
      );
      expect(driver.getAttachCommand(config().id)).toContain(
        `'=${session.sessionName}'`,
      );
      await driver.terminate(config().id, false);
      const remaining = await run(["list-panes", "-a", "-F", "#{pane_id}"]);
      expect(remaining.exitCode).toBe(0);
      expect(remaining.stdout.split("\n")).toContain(extraPane);
      expect(remaining.stdout.split("\n")).not.toContain(session.paneId);
    } finally {
      driver.dispose();
      await run(["kill-server"]);
    }
  });

  it("confirms removal when the owned pane is the server's last pane", async () => {
    const socketName = `flywheel-native-last-${process.pid}-${Date.now()}`;
    const driver = new TestTmuxDriver({
      tmuxBinary: tmuxBinary!,
      socketName,
      agentBinary: "/bin/sh",
      agentArgs: ["-c", "exec sleep 60", "provider-fixture"],
    });
    try {
      await driver.spawn(config());
      expect(await driver.isSessionRunning(config().id)).toBe(true);
      await driver.terminate(config().id, false);
      await expect(driver.getState(config().id)).rejects.toThrow(
        "Agent not found",
      );
    } finally {
      driver.dispose();
      await nativeRunner.run(tmuxBinary!, ["-L", socketName, "kill-server"]);
    }
  });
});
