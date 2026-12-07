import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  createClaudeDriver,
  createDriverOptions,
  DriverRegistry,
  getDriverRegistry,
  setDriverRegistry,
} from "@flywheel/agent-drivers";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { Hono } from "hono";
import { agents, db, sqlite } from "../db";
import { checkpoints } from "../routes/checkpoints";
import {
  captureAgentCheckpointState,
  getAgentDriver,
  getManagedAgent,
  sendMessage,
  spawnAgent,
  terminateAgent,
  withAgentContextMutation,
} from "../services/agent";
import { removeAutoCheckpointService } from "../services/auto-checkpoint.service";
import {
  createCheckpoint,
  getAgentCheckpoints,
  restoreCheckpoint,
} from "../services/checkpoint";

describe("Live checkpoint restoration routes", () => {
  const app = new Hono().route("/sessions", checkpoints);
  const sourceHistory = [
    { role: "user", content: "Preserve the parser requirements" },
    { role: "assistant", content: "The parser must accept empty inputs" },
  ];
  const managedIds = new Set<string>();
  let previousRegistry: ReturnType<typeof getDriverRegistry>;
  let server: ReturnType<typeof Bun.serve>;
  let requests: Array<{ prompt: string; resume: string | undefined }>;
  let releaseResponse: (() => void) | undefined;
  let responseGate: Promise<void> | undefined;

  beforeAll(async () => {
    await migrate(db, { migrationsFolder: "apps/gateway/src/db/migrations" });
  });

  beforeEach(() => {
    previousRegistry = getDriverRegistry();
    requests = [];
    responseGate = undefined;
    releaseResponse = undefined;
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        if (new URL(request.url).pathname === "/v1/models") {
          return Response.json({ data: [] });
        }
        return Response.json({
          content: [{ type: "text", text: "The requested work is recorded" }],
          usage: { input_tokens: 24, output_tokens: 12 },
        });
      },
    });
    const registry = new DriverRegistry();
    registry.register({
      type: "sdk",
      description: "Checkpoint restoration test driver",
      supportedProviders: ["claude"],
      defaultCapabilities: createDriverOptions("sdk").capabilities,
      factory: (options) =>
        createClaudeDriver({
          ...options,
          apiKey: "checkpoint-test-key",
          baseUrl: `http://127.0.0.1:${server.port}`,
          streaming: false,
          query: ({ prompt, options: sdkOptions }) => {
            const sessionId = sdkOptions.resume ?? crypto.randomUUID();
            requests.push({ prompt, resume: sdkOptions.resume });
            return {
              async *[Symbol.asyncIterator]() {
                await responseGate;
                yield {
                  type: "assistant",
                  uuid: crypto.randomUUID(),
                  session_id: sessionId,
                  parent_tool_use_id: null,
                  message: {
                    id: crypto.randomUUID(),
                    model: "claude-sonnet-4-20250514",
                    role: "assistant",
                    content: [
                      { type: "text", text: "The requested work is recorded" },
                    ],
                    usage: { input_tokens: 24, output_tokens: 12 },
                  },
                } as SDKMessage;
                yield {
                  type: "result",
                  subtype: "success",
                  is_error: false,
                  uuid: crypto.randomUUID(),
                  session_id: sessionId,
                  result: "The requested work is recorded",
                  modelUsage: {},
                  usage: { input_tokens: 24, output_tokens: 12 },
                } as SDKMessage;
              },
              close() {},
            };
          },
        }),
    });
    setDriverRegistry(registry);
  });

  afterEach(async () => {
    releaseResponse?.();
    for (const agentId of managedIds) {
      if (await getManagedAgent(agentId).catch(() => null)) {
        await terminateAgent(agentId, false);
      }
    }
    managedIds.clear();
    setDriverRegistry(previousRegistry);
    await server.stop(true);
  });

  async function createSource() {
    const source = await spawnAgent({
      driver: "sdk",
      provider: "claude",
      model: "claude-sonnet-4-20250514",
      workingDirectory: "/tmp/checkpoint-workspace",
      workspaceId: "checkpoint-workspace",
      systemPrompt: "Keep the user's requirements intact",
      maxTokens: 40000,
      conversationHistory: structuredClone(sourceHistory),
    });
    managedIds.add(source.agentId);
    return source.agentId;
  }

  async function waitForIdle(agentId: string) {
    for (let attempt = 0; attempt < 200; attempt++) {
      if ((await getManagedAgent(agentId)).activityState === "idle") return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("Agent did not finish its provider request");
  }

  async function saveCheckpoint(agentId: string) {
    const response = await app.request(`/sessions/${agentId}/checkpoints`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(response.status).toBe(201);
    return (await response.json()).data.id as string;
  }

  function restore(agentId: string, checkpointId: string, body = "{}") {
    return app.request(
      `/sessions/${agentId}/checkpoints/${checkpointId}/restore`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      },
    );
  }

  function configureAuto(agentId: string, body: Record<string, unknown>) {
    return app.request(`/sessions/${agentId}/checkpoints/auto`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  async function waitForCheckpointCount(agentId: string, count: number) {
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      const saved = await getAgentCheckpoints(agentId);
      if (saved.length === count) return saved;
      await Bun.sleep(5);
    }
    throw new Error(`Expected ${count} automatic checkpoints`);
  }

  test("real cumulative provider usage triggers restorable checkpoints for each new token interval", async () => {
    const agentId = await createSource();
    const configured = await configureAuto(agentId, {
      intervalMinutes: 0,
      messageCountThreshold: 0,
      tokenThreshold: 36,
      cooldownSeconds: 0,
    });
    expect(configured.status).toBe(200);
    expect((await configured.json()).data.active).toBe(true);
    await sendMessage(agentId, "user", "Make the first durable change");
    await waitForIdle(agentId);
    const [first] = await waitForCheckpointCount(agentId, 1);
    expect(first!.tokenUsage.totalTokens).toBe(36);
    expect(
      (await restoreCheckpoint(first!.id)).conversationHistory,
    ).toMatchObject([
      ...sourceHistory,
      { role: "user", content: "Make the first durable change" },
      { role: "assistant", content: "The requested work is recorded" },
    ]);

    await sendMessage(agentId, "user", "Make the second durable change");
    await waitForIdle(agentId);
    const saved = await waitForCheckpointCount(agentId, 2);
    expect(
      saved.map((item) => item.tokenUsage.totalTokens).sort((a, b) => a - b),
    ).toEqual([36, 72]);
    const status = await app.request(`/sessions/${agentId}/checkpoints/auto`);
    expect((await status.json()).data.state.checkpointCount).toBe(2);
  });

  test("disable survives service reconstruction and re-enable updates the existing live policy", async () => {
    const agentId = await createSource();
    expect(
      (
        await configureAuto(agentId, {
          intervalMinutes: 0,
          messageCountThreshold: 1,
          tokenThreshold: 0,
          cooldownSeconds: 0,
        })
      ).status,
    ).toBe(200);
    await sendMessage(agentId, "user", "Save this message milestone");
    await waitForIdle(agentId);
    await waitForCheckpointCount(agentId, 1);
    const disabled = await app.request(
      `/sessions/${agentId}/checkpoints/auto`,
      { method: "DELETE" },
    );
    expect(disabled.status).toBe(200);
    removeAutoCheckpointService(agentId);
    const reconstructed = await configureAuto(agentId, {});
    expect((await reconstructed.json()).data).toMatchObject({
      active: false,
      config: { enabled: false, messageCountThreshold: 1 },
    });
    await sendMessage(agentId, "user", "Keep automatic capture disabled");
    await waitForIdle(agentId);
    expect((await getAgentCheckpoints(agentId)).length).toBe(1);

    const enabled = await configureAuto(agentId, {
      enabled: true,
      descriptionPrefix: "Re-enabled",
    });
    expect((await enabled.json()).data).toMatchObject({
      active: true,
      config: { enabled: true },
    });
    await sendMessage(agentId, "user", "Capture after explicit re-enable");
    await waitForIdle(agentId);
    const saved = await waitForCheckpointCount(agentId, 2);
    expect(
      saved.some((item) => item.description?.startsWith("Re-enabled:")),
    ).toBe(true);
  });

  test("automatic checkpoint endpoints reject invalid policies and unknown owners", async () => {
    const agentId = await createSource();
    const malformed = await app.request(
      `/sessions/${agentId}/checkpoints/auto`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{broken",
      },
    );
    expect(malformed.status).toBe(400);
    expect(
      (await configureAuto(agentId, { messageCountThreshold: 0.5 })).status,
    ).toBe(400);
    expect((await configureAuto("missing-auto-owner", {})).status).toBe(404);
    expect(
      (
        await app.request("/sessions/missing-auto-owner/checkpoints/auto", {
          method: "DELETE",
        })
      ).status,
    ).toBe(404);
  });

  test("checkpoint bookkeeping failure never turns an accepted provider prompt into a failed send", async () => {
    const agentId = await createSource();
    await configureAuto(agentId, {
      intervalMinutes: 0,
      messageCountThreshold: 1,
      tokenThreshold: 0,
      cooldownSeconds: 0,
    });
    sqlite.exec(`CREATE TEMP TRIGGER reject_auto_message BEFORE INSERT ON gateway_kv_store
      WHEN NEW.namespace = 'agent_auto_checkpoint' AND NEW.key = '${agentId}'
        AND json_extract(NEW.value_json, '$.state.messageCount') > 0
      BEGIN SELECT RAISE(ABORT, 'checkpoint bookkeeping unavailable'); END`);
    try {
      const sent = await sendMessage(
        agentId,
        "user",
        "Execute this prompt exactly once",
      );
      expect(sent.messageId).toBeDefined();
      expect(sent.state).toBe("processing");
      await waitForIdle(agentId);
      expect(requests).toHaveLength(1);
      expect(requests[0]?.prompt).toEndWith("Execute this prompt exactly once");
      expect((await getAgentCheckpoints(agentId)).length).toBe(0);
    } finally {
      sqlite.exec("DROP TRIGGER reject_auto_message");
    }
  });

  test("restores the actual provider conversation and preserves a safety checkpoint", async () => {
    const agentId = await createSource();
    const checkpointId = await saveCheckpoint(agentId);
    await getAgentDriver(agentId).send(
      agentId,
      "A later instruction to roll back",
    );
    await waitForIdle(agentId);

    const response = await restore(agentId, checkpointId);
    const data = (await response.json()).data;
    expect(response.status).toBe(200);
    expect(data.sessionId).toBe(agentId);
    expect(data.sourceSessionId).toBe(agentId);
    expect(data.createdNew).toBe(false);
    expect(data.safetyCheckpointId).toBeDefined();

    const safety = await restoreCheckpoint(data.safetyCheckpointId);
    expect(safety.conversationHistory).toHaveLength(4);
    expect(safety.conversationHistory[2]).toMatchObject({
      content: "A later instruction to roll back",
    });
    expect(
      (await captureAgentCheckpointState(agentId)).conversationHistory,
    ).toMatchObject(sourceHistory);

    await getAgentDriver(agentId).send(
      agentId,
      "Continue from the restored checkpoint",
    );
    await waitForIdle(agentId);
    expect(requests.at(-1)?.prompt).toContain(JSON.stringify(sourceHistory));
    expect(requests.at(-1)?.prompt).toEndWith(
      "Continue from the restored checkpoint",
    );
    expect(requests.at(-1)?.prompt).not.toContain(
      "A later instruction to roll back",
    );
    expect(requests.at(-1)?.resume).toBeUndefined();
  });

  test("rejects an in-place restore with a different account before changing the live session", async () => {
    const sourceId = await createSource();
    const before = await captureAgentCheckpointState(sourceId);
    if (!before.agentConfig)
      throw new Error("Expected saved runtime configuration");
    const saved = await createCheckpoint(sourceId, {
      ...before,
      agentConfig: { ...before.agentConfig, accountId: "another-account" },
      conversationHistory: [
        { role: "user", content: "Unrelated account work" },
      ],
    });
    const driver = getAgentDriver(sourceId);
    const apply = driver.applyCheckpoint;
    if (!apply) throw new Error("Expected checkpoint import support");
    let imports = 0;
    driver.applyCheckpoint = async (...args) => {
      imports++;
      return apply.apply(driver, args);
    };
    try {
      const response = await restore(sourceId, saved.id);
      expect(response.status).toBe(409);
      expect((await response.json()).error).toMatchObject({
        code: "CHECKPOINT_RESTORE_UNSUPPORTED",
        message:
          "The checkpoint's driver, provider, or account does not match the live agent",
      });
      expect(imports).toBe(0);
      expect(requests).toHaveLength(0);
      expect(await getAgentCheckpoints(sourceId)).toHaveLength(1);
      expect(
        (await getManagedAgent(sourceId)).config.accountId,
      ).toBeUndefined();
      expect(
        (await captureAgentCheckpointState(sourceId)).conversationHistory,
      ).toEqual(before.conversationHistory);
    } finally {
      driver.applyCheckpoint = apply;
    }
  });

  test("createNew imports before the replacement becomes ready and preserves the source", async () => {
    const sourceId = await createSource();
    const checkpointId = await saveCheckpoint(sourceId);
    const sourceDriver = getAgentDriver(sourceId);
    const apply = sourceDriver.applyCheckpoint;
    if (!apply) throw new Error("Expected checkpoint import support");
    let observedBeforePublication = false;
    sourceDriver.applyCheckpoint = async (agentId, snapshot, options) => {
      if (agentId !== sourceId) {
        await expect(getManagedAgent(agentId)).rejects.toThrow("not found");
        observedBeforePublication = true;
      }
      return apply.call(sourceDriver, agentId, snapshot, options);
    };
    try {
      const response = await restore(
        sourceId,
        checkpointId,
        '{"createNew":true}',
      );
      const data = (await response.json()).data;
      if (data?.sessionId) managedIds.add(data.sessionId);
      expect(response.status).toBe(200);
      expect(data.createdNew).toBe(true);
      expect(data.sessionId).not.toBe(sourceId);
      expect(observedBeforePublication).toBe(true);
      expect((await getManagedAgent(sourceId)).activityState).toBe("idle");
      expect(
        (await captureAgentCheckpointState(data.sessionId)).conversationHistory,
      ).toMatchObject(sourceHistory);
      await getAgentDriver(data.sessionId).send(
        data.sessionId,
        "Continue the copied task",
      );
      await waitForIdle(data.sessionId);
      expect(requests.at(-1)?.prompt).toContain(JSON.stringify(sourceHistory));
      expect(requests.at(-1)?.prompt).toEndWith("Continue the copied task");
      expect(requests.at(-1)?.resume).toBeUndefined();
    } finally {
      sourceDriver.applyCheckpoint = apply;
    }
  });

  test("recovers a portable export in an empty target session and resumes its conversation", async () => {
    const sourceId = await createSource();
    const tokenUsage = {
      promptTokens: 100,
      completionTokens: 20,
      totalTokens: 120,
      cachedTokens: 60,
      cacheCreationTokens: 20,
      cacheCreation1hTokens: 5,
    };
    const checkpoint = await createCheckpoint(sourceId, {
      ...(await captureAgentCheckpointState(sourceId)),
      tokenUsage,
    });
    const checkpointId = checkpoint.id;
    const saved = await restoreCheckpoint(checkpointId);
    const exportedResponse = await app.request(
      `/sessions/${sourceId}/checkpoints/${checkpointId}/export`,
    );
    expect(exportedResponse.status).toBe(200);
    const exported = (await exportedResponse.json()).data;
    expect(exported.checkpoint.agentConfig).toEqual(saved.agentConfig);
    await terminateAgent(sourceId);

    const targetId = `recovered-${crypto.randomUUID()}`;
    const importedResponse = await app.request(
      `/sessions/${targetId}/checkpoints/import`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(exported),
      },
    );
    expect(importedResponse.status).toBe(201);
    const imported = (await importedResponse.json()).data;
    expect(imported.id).not.toBe(checkpointId);
    expect(imported.sessionId).toBe(targetId);
    const owner = await db
      .select()
      .from(agents)
      .where(eq(agents.id, targetId))
      .get();
    expect(owner).toMatchObject({
      status: "terminated",
      repoUrl: "/tmp/checkpoint-workspace",
      model: saved.agentConfig?.model,
    });
    expect((await restoreCheckpoint(imported.id)).agentConfig).toEqual(
      saved.agentConfig,
    );
    expect((await restoreCheckpoint(imported.id)).tokenUsage).toEqual(
      tokenUsage,
    );

    const response = await restore(targetId, imported.id, '{"createNew":true}');
    const data = (await response.json()).data;
    if (data?.sessionId) managedIds.add(data.sessionId);
    expect(response.status).toBe(200);
    expect(data.createdNew).toBe(true);
    expect(data.sessionId).not.toBe(sourceId);
    const recovered = await getManagedAgent(data.sessionId);
    expect(recovered.tokenUsage).toEqual(tokenUsage);
    expect(recovered.config).toMatchObject({
      provider: "claude",
      model: "claude-sonnet-4-20250514",
      workingDirectory: "/tmp/checkpoint-workspace",
      workspaceId: "checkpoint-workspace",
      systemPrompt: "Keep the user's requirements intact",
      maxTokens: 40000,
    });
    await getAgentDriver(data.sessionId).send(
      data.sessionId,
      "Continue the imported task",
    );
    await waitForIdle(data.sessionId);
    expect(requests.at(-1)?.prompt).toContain(JSON.stringify(sourceHistory));
    expect(requests.at(-1)?.prompt).toEndWith("Continue the imported task");
    expect(requests.at(-1)?.resume).toBeUndefined();
  });

  test("rejects imported checkpoints whose runtime configuration was changed or removed", async () => {
    const sourceId = await createSource();
    const checkpointId = await saveCheckpoint(sourceId);
    const exportedResponse = await app.request(
      `/sessions/${sourceId}/checkpoints/${checkpointId}/export`,
    );
    expect(exportedResponse.status).toBe(200);
    const exported = (await exportedResponse.json()).data;
    const changed = structuredClone(exported);
    changed.checkpoint.agentConfig.workspaceId = "another-workspace";
    const removed = structuredClone(exported);
    delete removed.checkpoint.agentConfig;

    for (const tampered of [changed, removed]) {
      const response = await app.request(
        `/sessions/${sourceId}/checkpoints/import`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(tampered),
        },
      );
      expect(response.status).toBe(400);
      expect((await response.json()).error.code).toBe("IMPORT_HASH_MISMATCH");
    }
    expect(
      (await captureAgentCheckpointState(sourceId)).conversationHistory,
    ).toMatchObject(sourceHistory);
  });

  test("creates a replacement from saved configuration when the source state is unavailable", async () => {
    const sourceId = await createSource();
    const checkpointId = await saveCheckpoint(sourceId);
    const driver = getAgentDriver(sourceId);
    const getState = driver.getState;
    driver.getState = async (agentId) => {
      if (agentId === sourceId) {
        throw new Error("Source provider state is unavailable");
      }
      return getState.call(driver, agentId);
    };
    try {
      const response = await restore(
        sourceId,
        checkpointId,
        '{"createNew":true}',
      );
      const data = (await response.json()).data;
      if (data?.sessionId) managedIds.add(data.sessionId);
      expect(response.status).toBe(200);
      expect(data.createdNew).toBe(true);
      expect(data.sessionId).not.toBe(sourceId);
      expect((await getManagedAgent(data.sessionId)).activityState).toBe(
        "idle",
      );
      expect(
        (await captureAgentCheckpointState(data.sessionId)).conversationHistory,
      ).toMatchObject(sourceHistory);
      await getAgentDriver(data.sessionId).send(
        data.sessionId,
        "Continue despite the unavailable source",
      );
      await waitForIdle(data.sessionId);
      expect(requests.at(-1)?.prompt).toContain(JSON.stringify(sourceHistory));
      expect(requests.at(-1)?.prompt).toEndWith(
        "Continue despite the unavailable source",
      );
      expect(requests.at(-1)?.resume).toBeUndefined();
    } finally {
      driver.getState = getState;
    }
  });

  test("recovers a terminated session with its durable runtime configuration", async () => {
    const sourceId = await createSource();
    const checkpointId = await saveCheckpoint(sourceId);
    const saved = await restoreCheckpoint(checkpointId);
    expect(saved.agentConfig).toEqual({
      driver: "sdk",
      provider: "claude",
      model: "claude-sonnet-4-20250514",
      workingDirectory: "/tmp/checkpoint-workspace",
      workspaceId: "checkpoint-workspace",
      systemPrompt: "Keep the user's requirements intact",
      maxTokens: 40000,
    });
    await terminateAgent(sourceId);

    const unavailable = await restore(sourceId, checkpointId);
    expect(unavailable.status).toBe(409);
    expect((await unavailable.json()).error.code).toBe(
      "CHECKPOINT_AGENT_UNAVAILABLE",
    );

    const response = await restore(
      sourceId,
      checkpointId,
      '{"createNew":true}',
    );
    const data = (await response.json()).data;
    if (data?.sessionId) managedIds.add(data.sessionId);
    expect(response.status).toBe(200);
    const recovered = await getManagedAgent(data.sessionId);
    expect(recovered.config).toMatchObject({
      provider: saved.agentConfig?.provider,
      model: saved.agentConfig?.model,
      workingDirectory: saved.agentConfig?.workingDirectory,
      workspaceId: saved.agentConfig?.workspaceId,
      systemPrompt: saved.agentConfig?.systemPrompt,
      maxTokens: saved.agentConfig?.maxTokens,
    });
    expect(
      (await captureAgentCheckpointState(recovered.id)).conversationHistory,
    ).toMatchObject(sourceHistory);
  });

  test("rejects a busy source without interrupting its request", async () => {
    const sourceId = await createSource();
    const checkpointId = await saveCheckpoint(sourceId);
    responseGate = new Promise((resolve) => {
      releaseResponse = resolve;
    });
    await getAgentDriver(sourceId).send(sourceId, "Work still in flight");

    const response = await restore(sourceId, checkpointId);
    expect(response.status).toBe(409);
    expect((await response.json()).error.code).toBe("CHECKPOINT_AGENT_BUSY");
    releaseResponse?.();
    await waitForIdle(sourceId);
    const after = await captureAgentCheckpointState(sourceId);
    expect(after.conversationHistory[2]).toMatchObject({
      content: "Work still in flight",
    });
  });

  test("serializes in-place restore with context maintenance while allowing independent copies", async () => {
    const sourceId = await createSource();
    const checkpointId = await saveCheckpoint(sourceId);
    const before = await captureAgentCheckpointState(sourceId);
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const maintenance = withAgentContextMutation(
      sourceId,
      async (assertCurrent) => {
        await gate;
        assertCurrent();
      },
    );
    try {
      const inPlace = await restore(sourceId, checkpointId);
      expect(inPlace.status).toBe(409);
      expect((await inPlace.json()).error.message).toContain("maintenance");
      const copy = await restore(sourceId, checkpointId, '{"createNew":true}');
      expect(copy.status).toBe(200);
      const result = (await copy.json()).data;
      managedIds.add(result.sessionId);
      expect(result.sessionId).not.toBe(sourceId);
      expect(
        (await captureAgentCheckpointState(sourceId)).conversationHistory,
      ).toEqual(before.conversationHistory);
    } finally {
      release();
      await maintenance;
    }
  });

  test("rejects changed state when a prompt arrives during safety capture", async () => {
    const sourceId = await createSource();
    const checkpointId = await saveCheckpoint(sourceId);
    const driver = getAgentDriver(sourceId);
    const read = driver.captureCheckpointState;
    if (!read) throw new Error("Expected checkpoint support");
    driver.captureCheckpointState = async (agentId) => {
      const snapshot = await read.call(driver, agentId);
      await driver.send(agentId, "Concurrent instruction must survive");
      await waitForIdle(agentId);
      return snapshot;
    };
    try {
      const response = await restore(sourceId, checkpointId);
      const body = await response.json();
      expect(response.status).toBe(409);
      expect(body.error.message).toContain("changed while preparing");
      expect(body.error.details.safetyCheckpointId).toBeDefined();
    } finally {
      driver.captureCheckpointState = read;
    }
    const current = await captureAgentCheckpointState(sourceId);
    expect(current.conversationHistory[2]).toMatchObject({
      content: "Concurrent instruction must survive",
    });
  });

  test("does not report success or alter state when checkpoint imports are unsupported", async () => {
    const sourceId = await createSource();
    const checkpointId = await saveCheckpoint(sourceId);
    const driver = getAgentDriver(sourceId);
    const apply = driver.applyCheckpoint;
    Object.defineProperty(driver, "applyCheckpoint", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      for (const body of ["{}", '{"createNew":true}']) {
        const response = await restore(sourceId, checkpointId, body);
        expect(response.status).toBe(409);
        expect((await response.json()).error.code).toBe(
          "CHECKPOINT_RESTORE_UNSUPPORTED",
        );
      }
    } finally {
      Object.defineProperty(driver, "applyCheckpoint", {
        value: apply,
        configurable: true,
        writable: true,
      });
    }
    expect(
      (await captureAgentCheckpointState(sourceId)).conversationHistory,
    ).toMatchObject(sourceHistory);
  });

  test("checks provider readback before confirming a restore or publishing a new copy", async () => {
    const sourceId = await createSource();
    const original = await captureAgentCheckpointState(sourceId, {
      requireDriverCheckpoint: true,
    });
    const saved = await createCheckpoint(sourceId, {
      ...original,
      toolState: { lastFile: "parser.ts" },
      conversationHistory: sourceHistory,
    });
    const driver = getAgentDriver(sourceId);
    const apply = driver.applyCheckpoint;
    if (!apply) throw new Error("Expected checkpoint import support");
    let replacementId: string | undefined;
    driver.applyCheckpoint = async (id, snapshot, options) => {
      if (id !== sourceId) replacementId = id;
      // Simulate an adapter reporting a successful but incomplete import.
      snapshot.toolState = {};
      return apply.call(driver, id, snapshot, options);
    };
    try {
      const inPlace = await restore(sourceId, saved.id);
      expect(inPlace.status).toBe(409);
      const error = (await inPlace.json()).error;
      expect(error.code).toBe("CHECKPOINT_RESTORE_FAILED");
      const safety = await restoreCheckpoint(error.details.safetyCheckpointId);
      expect(JSON.stringify(safety.conversationHistory)).toBe(
        JSON.stringify(original.conversationHistory),
      );
      expect(safety.toolState).toEqual(original.toolState);
      const copied = await restore(sourceId, saved.id, '{"createNew":true}');
      expect(copied.status).toBe(409);
      expect(replacementId).toBeDefined();
      await expect(getManagedAgent(replacementId!)).rejects.toThrow(
        "not found",
      );
      const terminate = driver.terminate;
      driver.terminate = async () => {
        throw new Error("Unconfirmed stop");
      };
      try {
        const retained = await restore(
          sourceId,
          saved.id,
          '{"createNew":true}',
        );
        expect(retained.status).toBe(409);
        const recoveryId = (await retained.json()).error.details.newAgentId;
        expect(recoveryId).toBe(replacementId);
        managedIds.add(recoveryId);
        expect((await getManagedAgent(recoveryId)).id).toBe(recoveryId);
        await expect(sendMessage(recoveryId, "user", "hold")).rejects.toThrow();
      } finally {
        driver.terminate = terminate;
      }
      expect(requests).toHaveLength(0);
    } finally {
      driver.applyCheckpoint = apply;
    }
    // Native checkpoints remain a supported readback fallback and the driver
    // may supply timestamps for the undated turns in a portable archive.
    const capture = driver.captureCheckpointState;
    Object.defineProperty(driver, "captureCheckpointState", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      expect((await restore(sourceId, saved.id)).status).toBe(200);
    } finally {
      Object.defineProperty(driver, "captureCheckpointState", {
        value: capture,
        configurable: true,
        writable: true,
      });
    }
  });

  test("fails invalid snapshot imports atomically and cleans up failed copies", async () => {
    const sourceId = await createSource();
    const before = await captureAgentCheckpointState(sourceId);
    const invalid = await createCheckpoint(sourceId, {
      ...before,
      conversationHistory: [
        { role: "tool", content: "Not a valid SDK conversation" },
      ],
    });
    const driver = getAgentDriver(sourceId);
    const terminate = driver.terminate;
    const retired: string[] = [];
    driver.terminate = async (agentId, graceful) => {
      retired.push(agentId);
      await terminate.call(driver, agentId, graceful);
    };
    try {
      const inPlace = await restore(sourceId, invalid.id);
      expect(inPlace.status).toBe(409);
      expect(
        (await inPlace.json()).error.details.safetyCheckpointId,
      ).toBeDefined();
      const copied = await restore(sourceId, invalid.id, '{"createNew":true}');
      expect(copied.status).toBe(409);
      expect(retired).toHaveLength(1);
      expect(retired[0]).not.toBe(sourceId);
      await expect(getManagedAgent(retired[0]!)).rejects.toThrow("not found");
    } finally {
      driver.terminate = terminate;
    }
    expect(
      (await captureAgentCheckpointState(sourceId)).conversationHistory,
    ).toMatchObject(sourceHistory);
  });

  test("rejects checkpoint ownership mismatches and malformed restore JSON", async () => {
    const sourceId = await createSource();
    const checkpointId = await saveCheckpoint(sourceId);
    const beforeCount = (await getAgentCheckpoints(sourceId)).length;
    expect((await restore("another-session", checkpointId)).status).toBe(404);
    expect((await restore(sourceId, checkpointId, "{broken")).status).toBe(400);
    expect(
      (await restore(sourceId, checkpointId, '{"unexpected":true}')).status,
    ).toBe(400);
    expect((await getAgentCheckpoints(sourceId)).length).toBe(beforeCount);
    expect(
      (await captureAgentCheckpointState(sourceId)).conversationHistory,
    ).toMatchObject(sourceHistory);
  });

  test("driver checkpoint snapshots cannot be mutated through returned objects", async () => {
    const sourceId = await createSource();
    const driver = getAgentDriver(sourceId);
    if (!driver.createCheckpoint || !driver.getCheckpoint) {
      throw new Error("Expected checkpoint support");
    }
    const saved = await driver.createCheckpoint(sourceId);
    const exported = await driver.getCheckpoint(sourceId, saved.id);
    (exported.conversationHistory[0] as { content: string }).content =
      "External mutation";
    exported.tokenUsage.totalTokens = 500;
    exported.toolState["external"] = true;
    const stored = await driver.getCheckpoint(sourceId, saved.id);
    expect(stored.conversationHistory).toMatchObject(sourceHistory);
    expect(stored.tokenUsage.totalTokens).toBe(0);
    expect(stored.toolState).toEqual({});
    expect(
      (await captureAgentCheckpointState(sourceId)).conversationHistory,
    ).toMatchObject(sourceHistory);
  });

  test("restoring recorded usage does not bill the historical tokens again", async () => {
    const sourceId = await createSource();
    const driver = getAgentDriver(sourceId);
    const cancellation = new AbortController();
    const billed: number[] = [];
    const events = (async () => {
      for await (const event of driver.subscribe(
        sourceId,
        cancellation.signal,
      )) {
        if (event.type === "usage") billed.push(event.usage.totalTokens);
      }
    })();
    try {
      await driver.send(sourceId, "Accrue real provider usage");
      await waitForIdle(sourceId);
      const checkpointId = await saveCheckpoint(sourceId);
      const saved = await restoreCheckpoint(checkpointId);
      expect(saved.tokenUsage.totalTokens).toBe(36);
      expect(billed).toEqual([36]);

      const response = await restore(sourceId, checkpointId);
      expect(response.status).toBe(200);
      expect((await getManagedAgent(sourceId)).tokenUsage.totalTokens).toBe(36);
      expect(billed).toEqual([36]);

      await driver.send(
        sourceId,
        "Only this new request incurs another charge",
      );
      await waitForIdle(sourceId);
      expect(billed).toEqual([36, 36]);
    } finally {
      cancellation.abort();
      await events;
    }
  });
});
