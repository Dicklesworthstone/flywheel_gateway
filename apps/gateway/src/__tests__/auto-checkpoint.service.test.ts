import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { agents, db, sqlite } from "../db";
import { AutoCheckpointService } from "../services/auto-checkpoint.service";
import { getAgentCheckpoints, restoreCheckpoint } from "../services/checkpoint";
import { kvGet } from "../services/kv-persistence.service";

const services: AutoCheckpointService[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) {
    service.stop();
    await service.settle();
  }
});

async function fixture(
  config: ConstructorParameters<typeof AutoCheckpointService>[1] = {},
) {
  const id = `auto-${randomUUID()}`;
  await db.insert(agents).values({
    id,
    repoUrl: "/auto-checkpoint",
    task: "durable task",
    status: "ready",
    model: "test-model",
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  const service = new AutoCheckpointService(id, {
    intervalMinutes: 0,
    messageCountThreshold: 0,
    tokenThreshold: 100,
    cooldownSeconds: 0,
    ...config,
  });
  services.push(service);
  const state = {
    tokens: 0,
    captures: 0,
    gate: undefined as Promise<void> | undefined,
  };
  service.setStateProvider(async () => {
    state.captures++;
    const snapshot = {
      conversationHistory: [
        { role: "user", content: `Work through token ${state.tokens}` },
      ],
      toolState: { file: "src/main.ts" },
      tokenUsage: {
        promptTokens: state.tokens,
        completionTokens: 0,
        totalTokens: state.tokens,
      },
    };
    await state.gate;
    return snapshot;
  });
  service.start();
  const usage = async (tokens: number) => {
    state.tokens = tokens;
    return service.onTokenUsage({
      promptTokens: tokens,
      completionTokens: 0,
      totalTokens: tokens,
    });
  };
  return { id, service, state, usage };
}

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() > deadline)
      throw new Error("Automatic checkpoint did not settle");
    await Bun.sleep(5);
  }
}

describe("automatic checkpoint execution", () => {
  test("token thresholds measure new work between durable restorable checkpoints", async () => {
    const f = await fixture();
    expect((await f.usage(99)).created).toBe(false);
    const first = await f.usage(100);
    expect(first.created).toBe(true);
    expect((await f.usage(100)).created).toBe(false);
    expect((await f.usage(199)).created).toBe(false);
    expect((await f.usage(200)).created).toBe(true);
    expect(f.service.getState().checkpointCount).toBe(2);
    expect(
      (await restoreCheckpoint(first.checkpointId!)).conversationHistory,
    ).toEqual([{ role: "user", content: "Work through token 100" }]);
  });

  test("all trigger sources share one capture and preserve work arriving during it", async () => {
    const f = await fixture({ messageCountThreshold: 1 });
    let release!: () => void;
    f.state.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = f.usage(100);
    const second = f.service.onMessage();
    const manual = f.service.forceCheckpoint();
    await Bun.sleep(5);
    expect(f.state.captures).toBe(1);
    release();
    const results = await Promise.all([first, second, manual]);
    expect(new Set(results.map((r) => r.checkpointId)).size).toBe(1);
    expect(f.service.getState().messageCount).toBe(1);
    f.service.stop();
    expect((await getAgentCheckpoints(f.id)).length).toBe(1);
  });

  test("a cooldown threshold is retried without requiring another user message", async () => {
    const f = await fixture({ cooldownSeconds: 0.04 });
    expect((await f.usage(100)).created).toBe(true);
    expect((await f.usage(200)).created).toBe(false);
    await until(() => f.service.getState().checkpointCount === 2);
    expect(f.service.getState().totalTokens).toBe(200);
  });

  test("disabled and stopped policies cannot create automatic checkpoints", async () => {
    const f = await fixture({ enabled: false, messageCountThreshold: 1 });
    expect(f.service.isActive()).toBe(false);
    expect((await f.service.onMessage()).created).toBe(false);
    expect((await f.usage(500)).created).toBe(false);
    expect((await f.service.forceCheckpoint()).created).toBe(true);
    f.service.configure({ enabled: true });
    f.service.start();
    f.service.stop();
    expect((await f.service.onMessage()).created).toBe(false);
    expect((await f.usage(600)).created).toBe(false);
    expect(f.service.getState().checkpointCount).toBe(1);
  });

  test("configuration updates change an existing service and survive reconstruction", async () => {
    const f = await fixture();
    await f.usage(100);
    f.service.configure({
      tokenThreshold: 250,
      descriptionPrefix: "Saved policy",
    });
    expect((await f.usage(200)).created).toBe(false);
    f.service.stop();
    const restored = new AutoCheckpointService(f.id);
    services.push(restored);
    restored.setStateProvider(async () => ({
      conversationHistory: ["continued"],
      toolState: {},
      tokenUsage: { promptTokens: 350, completionTokens: 0, totalTokens: 350 },
    }));
    restored.start();
    expect(restored.getConfig().tokenThreshold).toBe(250);
    expect(restored.getState().checkpointCount).toBe(1);
    const result = await restored.onTokenUsage({
      promptTokens: 350,
      completionTokens: 0,
      totalTokens: 350,
    });
    expect(result.created).toBe(true);
    expect(restored.getState().checkpointCount).toBe(2);
    restored.configure({ enabled: false });
    const disabled = new AutoCheckpointService(f.id);
    services.push(disabled);
    disabled.start();
    expect(disabled.isActive()).toBe(false);
  });

  test("stopping or reconfiguring while capture awaits prevents a stale write", async () => {
    const f = await fixture();
    let release!: () => void;
    f.state.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = f.usage(100);
    f.service.configure({ enabled: false });
    release();
    expect((await pending).created).toBe(false);
    expect((await getAgentCheckpoints(f.id)).length).toBe(0);
  });

  test("a failed capture preserves the threshold for a later retry", async () => {
    const f = await fixture();
    f.service.setStateProvider(async () => {
      throw new Error("provider unavailable");
    });
    const failure = await f.usage(100);
    expect(failure.created).toBe(false);
    expect(failure.reason).toContain("provider unavailable");
    expect(f.service.getState().checkpointCount).toBe(0);
    f.service.setStateProvider(async () => ({
      conversationHistory: ["recovered"],
      toolState: {},
      tokenUsage: { promptTokens: 100, completionTokens: 0, totalTokens: 100 },
    }));
    expect((await f.usage(100)).created).toBe(true);
  });

  test("provider counter restoration begins a fresh token interval", async () => {
    const f = await fixture();
    await f.usage(200);
    expect((await f.usage(20)).created).toBe(false);
    expect((await f.usage(119)).created).toBe(false);
    expect((await f.usage(120)).created).toBe(true);
  });

  test("a restored provider counter fences an in-flight capture and starts from its new baseline", async () => {
    const f = await fixture();
    let release!: () => void;
    f.state.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = f.usage(100);
    expect((await f.usage(20)).created).toBe(false);
    release();
    expect((await pending).created).toBe(false);
    f.state.gate = undefined;
    expect((await f.usage(119)).created).toBe(false);
    expect((await f.usage(120)).created).toBe(true);
    expect((await getAgentCheckpoints(f.id)).length).toBe(1);
  });

  test("invalid or failed durable policy changes preserve the running scheduler", async () => {
    const f = await fixture();
    const config = f.service.getConfig();
    const saved = kvGet("agent_auto_checkpoint", f.id, { required: true });
    expect(() => f.service.configure({ tokenThreshold: -1 })).toThrow();
    expect(f.service.isActive()).toBe(true);
    expect(f.service.getConfig()).toEqual(config);
    sqlite.exec(`CREATE TEMP TRIGGER reject_auto_policy BEFORE INSERT ON gateway_kv_store
      WHEN NEW.namespace = 'agent_auto_checkpoint' AND NEW.key = '${f.id}'
      BEGIN SELECT RAISE(ABORT, 'policy storage unavailable'); END`);
    try {
      expect(() => f.service.configure({ enabled: false })).toThrow(
        "policy storage unavailable",
      );
      expect(f.service.isActive()).toBe(true);
      expect(f.service.getConfig()).toEqual(config);
      expect(kvGet("agent_auto_checkpoint", f.id, { required: true })).toEqual(
        saved,
      );
    } finally {
      sqlite.exec("DROP TRIGGER reject_auto_policy");
    }
    expect((await f.usage(100)).created).toBe(true);
  });

  test("a durable checkpoint remains successful when its progress write fails", async () => {
    const f = await fixture();
    sqlite.exec(`CREATE TEMP TRIGGER reject_auto_progress BEFORE INSERT ON gateway_kv_store
      WHEN NEW.namespace = 'agent_auto_checkpoint' AND NEW.key = '${f.id}'
        AND json_extract(NEW.value_json, '$.state.lastCheckpointId') IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'progress storage unavailable'); END`);
    let checkpointId: string | undefined;
    try {
      const result = await f.usage(100);
      expect(result.created).toBe(true);
      expect(result.warning).toContain("progress could not be persisted");
      checkpointId = result.checkpointId;
      expect(checkpointId).toBeDefined();
      expect(
        (await restoreCheckpoint(checkpointId!)).tokenUsage.totalTokens,
      ).toBe(100);
      expect((await getAgentCheckpoints(f.id)).length).toBe(1);
    } finally {
      sqlite.exec("DROP TRIGGER reject_auto_progress");
    }
    expect((await f.usage(100)).created).toBe(false);
    const persisted = kvGet<{ state: { lastCheckpointId: string } }>(
      "agent_auto_checkpoint",
      f.id,
      { required: true },
    );
    expect(persisted?.state.lastCheckpointId).toBe(checkpointId);
    expect(f.state.captures).toBe(1);
  });

  test("repeated starts schedule only one interval and stop fences later ticks", async () => {
    const f = await fixture({ tokenThreshold: 0, intervalMinutes: 0.001 });
    f.service.start();
    f.service.start();
    await until(() => f.service.getState().checkpointCount === 1);
    f.service.stop();
    await f.service.settle();
    await Bun.sleep(100);
    expect(f.service.getState().checkpointCount).toBe(1);
  });
});
