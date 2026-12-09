import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import {
  type Agent,
  type AgentConfig,
  BaseDriver,
  type Checkpoint,
  type CheckpointMetadata,
  createDriverOptions,
  DriverRegistry,
  getDriverRegistry,
  setDriverRegistry,
} from "@flywheel/agent-drivers";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { db, history as historyTable } from "../db";
import { authMiddleware } from "../middleware/auth";
import {
  clearIdempotencyStore,
  idempotencyMiddleware,
} from "../middleware/idempotency";
import { history as historyRoutes } from "../routes/history";
import {
  _clearAgentsForTest,
  recoverAgent,
  spawnAgent,
} from "../services/agent";
import {
  clearCostCapsForTesting,
  recordWorkspaceSpend,
  upsertCostCapPolicy,
} from "../services/cost-cap.service";
import {
  completeHistoryEntry,
  createHistoryEntry,
  getHistoryEntry,
  queryHistory,
} from "../services/history.service";

/** A real managed driver boundary; routes, admission, history and SQLite remain real. */
class ReplayDriver extends BaseDriver {
  sends: Array<{ agentId: string; content: string }> = [];
  failAfterDispatch = false;
  beforeReturn?: () => Promise<void>;

  constructor() {
    super({
      ...createDriverOptions("mock", { driverId: "history-replay-driver" }),
      stallThresholdMs: 0,
    });
  }
  protected async doHealthCheck() {
    return true;
  }
  protected async doSpawn(config: AgentConfig): Promise<Agent> {
    return {
      id: config.id,
      config,
      driverId: this.driverId,
      driverType: this.driverType,
      activityState: "idle",
      tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      contextHealth: "healthy",
      startedAt: new Date(),
      lastActivityAt: new Date(),
    };
  }
  protected async doSend(agentId: string, content: string) {
    this.sends.push({ agentId, content });
    await this.beforeReturn?.();
    if (this.failAfterDispatch)
      throw new Error(
        "Provider accepted work but response connection was lost",
      );
    return { messageId: crypto.randomUUID(), queued: true };
  }
  protected async doInterrupt() {}
  protected async doTerminate() {}
  async createCheckpoint(agentId: string): Promise<CheckpointMetadata> {
    const state = await this.getState(agentId);
    return {
      id: `checkpoint-${agentId}`,
      agentId,
      createdAt: new Date(),
      tokenUsage: state.tokenUsage,
      description: undefined,
      tags: undefined,
    };
  }
  async getCheckpoint(agentId: string): Promise<Checkpoint> {
    return {
      ...(await this.createCheckpoint(agentId)),
      conversationHistory: [],
      toolState: {},
    };
  }
}

const ADMIN_TOKEN = "history-admin-token";
let driver: ReplayDriver;
let oldRegistry: DriverRegistry;
let oldAdmin: string | undefined;
let oldSecret: string | undefined;

function app() {
  return new Hono()
    .use("*", authMiddleware())
    .use("*", idempotencyMiddleware())
    .route("/history", historyRoutes);
}

async function fixture(outcome: "success" | "pending" = "success") {
  const workspaceId = `history-replay-${crypto.randomUUID()}`;
  const source = await spawnAgent({
    workingDirectory: "/tmp",
    workspaceId,
    driver: "mock",
  });
  const target = await spawnAgent({
    workingDirectory: "/tmp",
    workspaceId,
    driver: "mock",
  });
  const prompt =
    "Review the release diff.\nPreserve the public API and run the focused checks.";
  const entry = await createHistoryEntry(source.agentId, {
    prompt,
    contextPackId: "old-context-pack",
    metadata: { messageType: "system" },
  });
  if (outcome !== "pending")
    await completeHistoryEntry(
      entry.id,
      {
        responseSummary: "Recorded review result",
        outcome,
        responseTokens: 17,
      },
      1500,
    );
  return { source, target, prompt, entry, workspaceId };
}

function replayRequest(
  data: Awaited<ReturnType<typeof fixture>>,
  options: {
    key?: string;
    targetAgentId?: string;
    expectedPrompt?: string;
    token?: string;
    omitKey?: boolean;
  } = {},
) {
  return new Request(`http://gateway.test/history/${data.entry.id}/replay`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${options.token ?? ADMIN_TOKEN}`,
      ...(!options.omitKey && {
        "Idempotency-Key": options.key ?? crypto.randomUUID(),
      }),
    },
    body: JSON.stringify({
      targetAgentId: options.targetAgentId ?? data.target.agentId,
      expectedPrompt: options.expectedPrompt ?? data.prompt,
    }),
  });
}

beforeEach(() => {
  oldAdmin = process.env["GATEWAY_ADMIN_KEY"];
  oldSecret = process.env["JWT_SECRET"];
  process.env["GATEWAY_ADMIN_KEY"] = ADMIN_TOKEN;
  process.env["JWT_SECRET"] = "history-scoped-token-secret";
  _clearAgentsForTest();
  clearIdempotencyStore();
  clearCostCapsForTesting();
  oldRegistry = getDriverRegistry();
  setDriverRegistry(new DriverRegistry());
  driver = new ReplayDriver();
  getDriverRegistry().register({
    type: "mock",
    factory: async () => driver,
    description: "History replay integration driver",
    defaultCapabilities: driver.getCapabilities(),
    supportedProviders: ["claude", "codex", "gemini"],
  });
});

afterEach(() => {
  _clearAgentsForTest();
  clearIdempotencyStore();
  clearCostCapsForTesting();
  setDriverRegistry(oldRegistry);
  if (oldAdmin === undefined) delete process.env["GATEWAY_ADMIN_KEY"];
  else process.env["GATEWAY_ADMIN_KEY"] = oldAdmin;
  if (oldSecret === undefined) delete process.env["JWT_SECRET"];
  else process.env["JWT_SECRET"] = oldSecret;
});

describe("Recorded history HTTP journeys", () => {
  test("browses, filters, paginates and stars actual recorded entries", async () => {
    const data = await fixture();
    const older = await createHistoryEntry(data.source.agentId, {
      prompt: "Second release review",
      tags: ["release"],
    });
    await completeHistoryEntry(
      older.id,
      { responseSummary: "Failure details", outcome: "failure" },
      250,
    );
    const server = app();
    const headers = { Authorization: `Bearer ${ADMIN_TOKEN}` };
    const first = await (
      await server.request(`/history?agentId=${data.source.agentId}&limit=1`, {
        headers,
      })
    ).json();
    expect(first.data).toHaveLength(1);
    expect(first.hasMore).toBe(true);
    const next = await (
      await server.request(
        `/history?agentId=${data.source.agentId}&limit=1&cursor=${encodeURIComponent(first.nextCursor)}`,
        { headers },
      )
    ).json();
    expect(next.data).toHaveLength(1);
    expect(next.data[0].id).not.toBe(first.data[0].id);
    expect(next.hasMore).toBe(false);
    const starred = await server.request(`/history/${data.entry.id}/star`, {
      method: "POST",
      headers,
    });
    expect((await starred.json()).data.starred).toBe(true);
    const filtered = await (
      await server.request(
        `/history?agentId=${data.source.agentId}&search=public%20API&starred=true&outcome=success`,
        { headers },
      )
    ).json();
    expect(filtered.data.map((entry: { id: string }) => entry.id)).toEqual([
      data.entry.id,
    ]);
    const detail = await (
      await server.request(`/history/${data.entry.id}`, { headers })
    ).json();
    expect(detail.data.prompt).toBe(data.prompt);
    expect(detail.data.responseSummary).toBe("Recorded review result");
  });

  test("dispatches the reviewed stored text as a new user message and returns its actual receipt", async () => {
    const data = await fixture();
    const response = await app().request(replayRequest(data));
    expect(response.status).toBe(202);
    const receipt = (await response.json()).data;
    expect(receipt).toMatchObject({
      historyEntryId: data.entry.id,
      targetAgentId: data.target.agentId,
      state: "queued",
      replayCount: 1,
      replayCountRecorded: true,
    });
    expect(receipt.messageId).toBeString();
    expect(Number.isNaN(Date.parse(receipt.receivedAt))).toBe(false);
    expect(driver.sends).toEqual([
      { agentId: data.target.agentId, content: data.prompt },
    ]);
    expect((await getHistoryEntry(data.entry.id))?.replayCount).toBe(1);
    const recorded = (await queryHistory({ agentId: data.target.agentId }))
      .entries;
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.prompt).toBe(data.prompt);
    expect(recorded[0]?.metadata?.["messageType"]).toBe("user");
    expect(recorded[0]?.metadata?.["contextPackDigest"]).toBeUndefined();
  });

  test("replays an idempotent receipt without dispatching or counting the prompt twice", async () => {
    const data = await fixture();
    const server = app();
    const key = crypto.randomUUID();
    const first = await server.request(replayRequest(data, { key }));
    const firstBody = await first.json();
    // A new middleware instance reads the same durable receipt store.
    const repeated = await app().request(replayRequest(data, { key }));
    expect(repeated.status).toBe(202);
    expect(repeated.headers.get("X-Idempotent-Replayed")).toBe("true");
    expect((await repeated.json()).data.messageId).toBe(
      firstBody.data.messageId,
    );
    expect(driver.sends).toHaveLength(1);
    expect((await getHistoryEntry(data.entry.id))?.replayCount).toBe(1);
  });

  test("coalesces concurrent requests with the same replay key before invoking the driver", async () => {
    const data = await fixture();
    let release!: () => void;
    let entered!: () => void;
    const entry = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    driver.beforeReturn = async () => {
      entered();
      await gate;
    };
    const server = app();
    const key = crypto.randomUUID();
    const first = server.request(replayRequest(data, { key }));
    await entry;
    const repeated = server.request(replayRequest(data, { key }));
    release();
    const responses = await Promise.all([first, repeated]);
    expect(responses.map((response) => response.status)).toEqual([202, 202]);
    expect(driver.sends).toHaveLength(1);
    expect((await getHistoryEntry(data.entry.id))?.replayCount).toBe(1);
  });

  test("requires an explicit target, reviewed text and a stable replay key", async () => {
    const data = await fixture();
    const server = app();
    const invalidBody = await server.request(
      `/history/${data.entry.id}/replay`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ADMIN_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      },
    );
    expect(invalidBody.status).toBe(400);
    expect(
      (await server.request(replayRequest(data, { omitKey: true }))).status,
    ).toBe(400);
    const changed = await server.request(
      replayRequest(data, { expectedPrompt: "Unreviewed substituted prompt" }),
    );
    expect(changed.status).toBe(409);
    expect((await changed.json()).error.code).toBe("HISTORY_PROMPT_CHANGED");
    expect(driver.sends).toHaveLength(0);
    expect((await getHistoryEntry(data.entry.id))?.replayCount).toBe(0);
  });

  test("does not replay a source turn that still has a pending outcome", async () => {
    const data = await fixture("pending");
    const response = await app().request(replayRequest(data));
    expect(response.status).toBe(409);
    expect((await response.json()).error.code).toBe("HISTORY_ENTRY_PENDING");
    expect(driver.sends).toHaveLength(0);
    expect((await getHistoryEntry(data.entry.id))?.replayCount).toBe(0);
  });

  test("preserves missing-agent and paused-agent admission errors without counting a replay", async () => {
    const data = await fixture();
    const server = app();
    const missing = await server.request(
      replayRequest(data, { targetAgentId: "no-such-agent" }),
    );
    expect(missing.status).toBe(404);
    expect((await missing.json()).error).toMatchObject({
      code: "AGENT_NOT_FOUND",
      details: { delivery: "not_sent" },
    });
    await recoverAgent(data.target.agentId, "pause");
    const paused = await server.request(replayRequest(data));
    expect(paused.status).toBe(409);
    expect((await paused.json()).error).toMatchObject({
      code: "AGENT_PAUSED",
      details: { delivery: "not_sent" },
    });
    expect(driver.sends).toHaveLength(0);
    expect((await getHistoryEntry(data.entry.id))?.replayCount).toBe(0);
  });

  test("enforces the existing workspace cost cap before dispatch", async () => {
    const data = await fixture();
    upsertCostCapPolicy({
      workspaceId: data.workspaceId,
      softCapUsd: 0.5,
      hardCapUsd: 1,
      actions: { onSoftCap: "notify", onHardCap: "pause" },
    });
    await recordWorkspaceSpend({ workspaceId: data.workspaceId, amountUsd: 2 });
    const response = await app().request(replayRequest(data));
    expect(response.status).toBe(429);
    expect((await response.json()).error).toMatchObject({
      code: "QUOTA_EXCEEDED",
      details: { delivery: "not_sent" },
    });
    expect(driver.sends).toHaveLength(0);
    expect((await getHistoryEntry(data.entry.id))?.replayCount).toBe(0);
  });

  test("retains an unknown dispatch outcome so a repeated replay key cannot send again", async () => {
    const data = await fixture();
    driver.failAfterDispatch = true;
    const key = crypto.randomUUID();
    const first = await app().request(replayRequest(data, { key }));
    expect(first.status).toBe(409);
    expect((await first.json()).error).toMatchObject({
      code: "HISTORY_REPLAY_UNCERTAIN",
      recoverable: false,
      details: { delivery: "uncertain" },
    });
    const repeated = await app().request(replayRequest(data, { key }));
    expect(repeated.status).toBe(409);
    expect(repeated.headers.get("X-Idempotent-Replayed")).toBe("true");
    expect(driver.sends).toHaveLength(1);
    expect((await getHistoryEntry(data.entry.id))?.replayCount).toBe(0);
  });

  test("keeps an accepted replay successful if its source is pruned before the counter update", async () => {
    const data = await fixture();
    driver.beforeReturn = async () => {
      await db.delete(historyTable).where(eq(historyTable.id, data.entry.id));
    };
    const key = crypto.randomUUID();
    const response = await app().request(replayRequest(data, { key }));
    expect(response.status).toBe(202);
    expect((await response.json()).data).toMatchObject({
      state: "queued",
      replayCount: null,
      replayCountRecorded: false,
    });
    expect((await app().request(replayRequest(data, { key }))).status).toBe(
      202,
    );
    expect(driver.sends).toHaveLength(1);
  });

  test("protects history reads and replay from anonymous and workspace-scoped callers", async () => {
    const data = await fixture();
    const server = app();
    expect((await server.request("/history")).status).toBe(401);
    const head = Buffer.from(
      JSON.stringify({ alg: "HS256", typ: "JWT" }),
    ).toString("base64url");
    const payload = Buffer.from(
      JSON.stringify({
        sub: "scoped-operator",
        workspaceIds: [data.workspaceId],
        exp: Math.floor(Date.now() / 1000) + 60,
      }),
    ).toString("base64url");
    const unsigned = `${head}.${payload}`;
    const token = `${unsigned}.${createHmac("sha256", process.env["JWT_SECRET"]!).update(unsigned).digest("base64url")}`;
    expect(
      (
        await server.request("/history", {
          headers: { Authorization: `Bearer ${token}` },
        })
      ).status,
    ).toBe(403);
    expect((await server.request(replayRequest(data, { token }))).status).toBe(
      403,
    );
    expect(driver.sends).toHaveLength(0);
    expect((await getHistoryEntry(data.entry.id))?.replayCount).toBe(0);

    const admitted = await server.request(replayRequest(data));
    expect(admitted.status).toBe(202);
    expect((await admitted.json()).data.historyEntryId).toBe(data.entry.id);
    expect(driver.sends).toEqual([{ agentId: data.target.agentId, content: data.prompt }]);
    expect((await getHistoryEntry(data.entry.id))?.replayCount).toBe(1);
  });
});
