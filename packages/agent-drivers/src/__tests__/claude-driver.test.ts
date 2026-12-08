/** Contract and lifecycle regressions for real Claude Agent SDK execution. */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { createDriverOptions } from "../base-driver";
import {
  type ClaudeAccountEnvironment,
  type ClaudeQuery,
  ClaudeSDKDriver,
  createClaudeDriver,
} from "../sdk/claude-driver";
import {
  type ActivityState,
  type AgentAccountBinding,
  AgentBusyError,
  type AgentConfig,
  type AgentEvent,
} from "../types";

const config: AgentConfig = {
  id: "sdk-agent",
  provider: "claude",
  model: "claude-sonnet-4-20250514",
  workingDirectory: "/tmp",
  systemPrompt: "Follow the repository instructions.",
};
const model = config.model;
const sessionId = "11111111-1111-4111-8111-111111111111";
function event(value: Record<string, unknown>): SDKMessage {
  return {
    uuid: crypto.randomUUID(),
    session_id: sessionId,
    parent_tool_use_id: null,
    ...value,
  } as unknown as SDKMessage;
}
function assistant(
  content: unknown[],
  id = "response",
  usage = { input_tokens: 12, output_tokens: 8 },
): SDKMessage {
  return event({ type: "assistant", message: { id, model, content, usage } });
}
const PRIVATE_RATE_LIMIT_DIAGNOSTIC = "private-provider-diagnostic";
function rateLimitRefusal(parentToolUseId: string | null = null): SDKMessage {
  return event({
    type: "assistant",
    error: "rate_limit",
    parent_tool_use_id: parentToolUseId,
    message: {
      id: "rate-limit-refusal",
      model,
      content: [{ type: "text", text: PRIVATE_RATE_LIMIT_DIAGNOSTIC }],
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  });
}
function result(
  inputTokens = 12,
  outputTokens = 8,
  extra: Record<string, unknown> = {},
): SDKMessage {
  return event({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "Done",
    usage: { input_tokens: inputTokens, output_tokens: outputTokens },
    modelUsage: {
      [model]: {
        inputTokens,
        outputTokens,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
      },
    },
    ...extra,
  });
}
function stream(
  messages: SDKMessage[],
  closed?: () => void,
): ReturnType<ClaudeQuery> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const message of messages) yield message;
    },
    close() {
      closed?.();
    },
  };
}

async function waitFor(
  driver: ClaudeSDKDriver,
  state: ActivityState,
  id = config.id,
): Promise<void> {
  for (let i = 0; i < 200; i++) {
    await Bun.sleep(2);
    if ((await driver.getState(id)).activityState === state) return;
  }
  throw new Error(`Agent did not reach ${state}`);
}
function watch(driver: ClaudeSDKDriver) {
  const events: AgentEvent[] = [];
  const stop = new AbortController();
  const done = (async () => {
    for await (const item of driver.subscribe(config.id, stop.signal))
      events.push(item);
  })();
  return {
    events,
    async finish() {
      await Bun.sleep(1);
      stop.abort();
      await done;
      return events;
    },
  };
}

describe("ClaudeSDKDriver", () => {
  let driver: ClaudeSDKDriver;
  let calls: Parameters<ClaudeQuery>[0][];
  let responses: SDKMessage[][];
  let closed: number;
  beforeEach(() => {
    calls = [];
    responses = [
      [assistant([{ type: "text", text: "A useful response" }]), result()],
    ];
    closed = 0;
    driver = new ClaudeSDKDriver(
      { ...createDriverOptions("sdk"), stallThresholdMs: 0 },
      {
        apiKey: "test-key",
        defaultMaxTokens: 512,
        query: (args) => {
          calls.push(args);
          return stream(responses.shift() ?? [], () => {
            closed++;
          });
        },
      },
    );
  });
  afterEach(async () => {
    if (await driver.getState(config.id).catch(() => null))
      await driver.terminate(config.id);
  });

  it("uses the real SDK execution contract with repository settings, tools and preserved environment", async () => {
    await driver.spawn(config);
    await driver.send(config.id, "Inspect the repository");
    await waitFor(driver, "idle");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.prompt).toBe("Inspect the repository");
    expect(calls[0]?.options).toMatchObject({
      cwd: "/tmp",
      model,
      executable: "bun",
      includePartialMessages: true,
      tools: { type: "preset", preset: "claude_code" },
      settingSources: ["user", "project", "local"],
      permissionMode: "default",
      systemPrompt: {
        type: "preset",
        preset: "claude_code",
        append: config.systemPrompt,
      },
      env: {
        PATH: process.env["PATH"],
        ANTHROPIC_API_KEY: "test-key",
        CLAUDE_CODE_MAX_OUTPUT_TOKENS: "512",
      },
    });
    expect(calls[0]?.options.allowDangerouslySkipPermissions).toBeUndefined();
    expect(closed).toBe(1);
    expect(
      (await driver.getOutput(config.id)).map((line) => line.content).join(""),
    ).toBe("A useful response");
  });

  it("resumes native sessions without sending the old user request again or rebilling cumulative usage", async () => {
    responses.push([
      assistant([{ type: "text", text: "Second response" }], "response-2"),
      result(24, 16),
    ]);
    await driver.spawn(config);
    const watched = watch(driver);
    await driver.send(config.id, "First request");
    await waitFor(driver, "idle");
    await driver.send(config.id, "Second request");
    await waitFor(driver, "idle");
    const usage = (await watched.finish()).filter(
      (item) => item.type === "usage",
    );
    expect(calls[0]?.options.resume).toBeUndefined();
    expect(calls[1]?.options.resume).toBe(sessionId);
    expect(calls[1]?.prompt).toBe("Second request");
    expect(usage).toHaveLength(2);
    for (const receipt of usage)
      expect(receipt).toMatchObject({
        model,
        success: true,
        usage: { promptTokens: 12, completionTokens: 8, totalTokens: 20 },
      });
    expect(usage[0]?.eventId).not.toBe(usage[1]?.eventId);
    expect((await driver.getState(config.id)).tokenUsage.totalTokens).toBe(40);
  });

  it("captures tool calls, actual results and file operations as structured events and checkpoint context", async () => {
    responses[0] = [
      assistant([
        {
          type: "tool_use",
          id: "write-1",
          name: "Write",
          input: {
            file_path: "/tmp/result.ts",
            content: "export const answer = 42;",
          },
        },
      ]),
      event({
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "write-1",
              content: "File written",
              is_error: false,
            },
          ],
        },
      }),
      assistant(
        [{ type: "text", text: "The implementation is ready." }],
        "response-2",
      ),
      result(24, 16),
    ];
    await driver.spawn(config);
    const watched = watch(driver);
    await driver.send(config.id, "Implement the function");
    await waitFor(driver, "idle");
    const events = await watched.finish();
    expect(
      events.find((item) => item.type === "tool_call_start"),
    ).toMatchObject({
      toolId: "write-1",
      toolName: "Write",
      input: { file_path: "/tmp/result.ts" },
    });
    expect(events.find((item) => item.type === "tool_call_end")).toMatchObject({
      toolId: "write-1",
      success: true,
      output: "File written",
    });
    expect(events.find((item) => item.type === "file_write")).toMatchObject({
      path: "/tmp/result.ts",
      operation: "write",
      success: true,
    });
    const metadata = await driver.createCheckpoint(config.id);
    const checkpoint = await driver.getCheckpoint(config.id, metadata.id);
    expect(JSON.stringify(checkpoint.conversationHistory)).toContain(
      "File written",
    );
    expect(checkpoint.toolState["lastTool"]).toMatchObject({
      id: "write-1",
      success: true,
    });
  });

  it("measures the latest native context separately from repeated billed prompts", async () => {
    responses = [
      [
        assistant([{ type: "text", text: "Retain this result." }], "first", {
          input_tokens: 800,
          output_tokens: 100,
        }),
        result(800, 100),
      ],
      [
        assistant([{ type: "text", text: "Continue." }], "second", {
          input_tokens: 800,
          output_tokens: 100,
        }),
        result(1600, 200),
      ],
    ];
    await driver.spawn({ ...config, maxTokens: 1000 });
    await driver.send(config.id, "First task");
    await waitFor(driver, "idle");
    await driver.send(config.id, "Continue the task");
    await waitFor(driver, "idle");
    const state = await driver.getState(config.id);
    expect(state.tokenUsage.totalTokens).toBe(1800);
    expect(state.contextUsage).toEqual({ tokens: 900, estimated: false });
    expect(state.contextHealth).toBe("critical");
  });

  it("captures detached live snapshots without retaining native checkpoints or emitting checkpoint events", async () => {
    responses[0] = [
      assistant([
        {
          type: "tool_use",
          id: "read-snapshot",
          name: "Read",
          input: { file_path: "/tmp/context.ts", options: { offset: 2 } },
        },
      ]),
      event({
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "read-snapshot",
              content: [{ type: "text", text: "Actual file contents" }],
              is_error: false,
            },
          ],
        },
      }),
      result(),
    ];
    responses.push([
      assistant(
        [{ type: "text", text: "Continue from that evidence." }],
        "next",
      ),
      result(24, 16),
    ]);
    await driver.spawn(config);
    const watched = watch(driver);
    await driver.send(config.id, "Read the file");
    await waitFor(driver, "idle");
    await driver.send(config.id, "Continue");
    await waitFor(driver, "idle");

    const captured = await driver.captureCheckpointState(config.id);
    const expected = structuredClone(captured);
    expect(Object.keys(captured).sort()).toEqual([
      "conversationHistory",
      "tokenUsage",
      "toolState",
    ]);
    expect(captured.tokenUsage).toMatchObject({
      promptTokens: 24,
      completionTokens: 16,
      totalTokens: 40,
    });
    expect(captured.toolState["lastTool"]).toMatchObject({
      id: "read-snapshot",
      input: { file_path: "/tmp/context.ts", options: { offset: 2 } },
      output: [{ type: "text", text: "Actual file contents" }],
      success: true,
    });
    expect(JSON.stringify(captured.conversationHistory)).toContain(
      "Actual file contents",
    );
    for (let i = 0; i < 100; i++)
      await driver.captureCheckpointState(config.id);
    expect(await driver.listCheckpoints(config.id)).toHaveLength(0);

    const message = captured.conversationHistory[0] as {
      content: string;
      timestamp: Date;
    };
    message.content = "Caller mutation";
    message.timestamp.setFullYear(2000);
    captured.conversationHistory.pop();
    const tool = captured.toolState["lastTool"] as {
      input: { options: { offset: number } };
      output: { text: string }[];
    };
    tool.input.options.offset = 999;
    tool.output[0]!.text = "Changed output";
    captured.tokenUsage.totalTokens = 0;
    expect(await driver.captureCheckpointState(config.id)).toEqual(expected);
    expect((await driver.getState(config.id)).tokenUsage).toEqual(
      expected.tokenUsage,
    );

    const explicit = await driver.createCheckpoint(config.id, "Keep this one");
    for (let i = 0; i < 20; i++) await driver.captureCheckpointState(config.id);
    expect(
      (await driver.listCheckpoints(config.id)).map((item) => item.id),
    ).toEqual([explicit.id]);
    expect(
      (await watched.finish())
        .filter((item) => item.type === "checkpoint_created")
        .map((item) => item.checkpointId),
    ).toEqual([explicit.id]);
  });

  it("captures all snapshot fields before a subsequent live checkpoint application", async () => {
    await driver.spawn(config);
    await driver.send(config.id, "Establish the source state");
    await waitFor(driver, "idle");
    const before = await driver.captureCheckpointState(config.id);
    const next = {
      id: "imported-context",
      agentId: config.id,
      createdAt: new Date(),
      description: undefined,
      tags: undefined,
      conversationHistory: [
        {
          role: "user",
          content: "A new compacted context",
          timestamp: new Date(),
        },
      ],
      toolState: { preserved: { files: ["/tmp/current.ts"] } },
      tokenUsage: {
        promptTokens: 120,
        completionTokens: 30,
        totalTokens: 150,
        cachedTokens: 12,
        cacheCreationTokens: 6,
        cacheCreation1hTokens: 2,
        estimatedCost: 1.25,
      },
    };
    const pendingSnapshot = driver.captureCheckpointState(config.id);
    const applying = driver.applyCheckpoint(config.id, next, {
      expectedState: before,
    });
    expect(await pendingSnapshot).toEqual(before);
    await applying;
    expect(await driver.captureCheckpointState(config.id)).toEqual({
      conversationHistory: next.conversationHistory,
      toolState: next.toolState,
      tokenUsage: next.tokenUsage,
    });
    expect((await driver.getState(config.id)).tokenUsage).toEqual(
      next.tokenUsage,
    );
    expect(await driver.listCheckpoints(config.id)).toHaveLength(0);
  });

  it("rejects snapshots of missing or terminated sessions", async () => {
    await expect(
      driver.captureCheckpointState("missing-agent"),
    ).rejects.toThrow("Session not found");
    await driver.spawn(config);
    await driver.terminate(config.id);
    await expect(driver.captureCheckpointState(config.id)).rejects.toThrow(
      "Session not found",
    );
  });

  it("refreshes restored context without refunding or rebilling consumed usage", async () => {
    responses[0] = [
      assistant(
        [{ type: "text", text: "A previous detailed response." }],
        "first",
        { input_tokens: 900, output_tokens: 100 },
      ),
      result(900, 100),
    ];
    await driver.spawn({ ...config, maxTokens: 1000 });
    const watched = watch(driver);
    await driver.send(config.id, "Finish the previous task");
    await waitFor(driver, "idle");
    const metadata = await driver.createCheckpoint(config.id);
    const saved = await driver.getCheckpoint(config.id, metadata.id);
    const expected = structuredClone(saved);
    saved.tokenUsage.estimatedCost = 1.25;
    const restored = await driver.applyCheckpoint(
      config.id,
      {
        ...saved,
        conversationHistory: [
          {
            role: "user",
            content: "Preserve the decision.",
            timestamp: new Date(),
          },
        ],
      },
      { expectedState: expected },
    );
    expect(restored.tokenUsage).toEqual(saved.tokenUsage);
    expect(restored.tokenUsage.totalTokens).toBe(1000);
    expect(restored.contextUsage?.estimated).toBe(true);
    expect(restored.contextUsage?.tokens).toBeLessThan(100);
    expect(restored.contextHealth).toBe("healthy");
    expect(
      (await watched.finish()).filter((item) => item.type === "usage"),
    ).toHaveLength(1);
  });

  it("rejects a stale checkpoint when only the receiver tool state changed", async () => {
    await driver.spawn(config);
    const metadata = await driver.createCheckpoint(config.id);
    const before = await driver.getCheckpoint(config.id, metadata.id);
    const newerTools = { workingSet: ["src/newer.ts"], revision: 2 };
    await driver.applyCheckpoint(config.id, {
      ...before,
      toolState: newerTools,
    });

    await expect(
      driver.applyCheckpoint(
        config.id,
        {
          ...before,
          conversationHistory: [
            { role: "user", content: "Stale handoff", timestamp: new Date() },
          ],
        },
        { expectedState: before },
      ),
    ).rejects.toThrow("Agent changed while preparing checkpoint restoration");

    const current = await driver.createCheckpoint(config.id);
    const after = await driver.getCheckpoint(config.id, current.id);
    expect(after.toolState).toEqual(newerTools);
    expect(after.conversationHistory).toEqual(before.conversationHistory);
    expect(after.tokenUsage).toEqual(before.tokenUsage);
    expect(calls).toHaveLength(0);
  });

  it("rejects stale billing metadata even when the three token totals match", async () => {
    await driver.spawn(config);
    const metadata = await driver.createCheckpoint(config.id);
    const before = await driver.getCheckpoint(config.id, metadata.id);
    const newerUsage = { ...before.tokenUsage, estimatedCost: 1.25 };
    await driver.applyCheckpoint(config.id, {
      ...before,
      tokenUsage: newerUsage,
    });

    await expect(
      driver.applyCheckpoint(config.id, before, { expectedState: before }),
    ).rejects.toThrow("Agent changed while preparing checkpoint restoration");
    expect((await driver.getState(config.id)).tokenUsage).toEqual(newerUsage);
    expect(calls).toHaveLength(0);
  });

  it("estimates restored history and system instructions before the first request", async () => {
    const { agent } = await driver.spawn({
      ...config,
      maxTokens: 100,
      systemPrompt: "s".repeat(400),
      providerOptions: {
        conversationHistory: [{ role: "user", content: "u".repeat(400) }],
      },
    });
    expect(agent.tokenUsage.totalTokens).toBe(0);
    expect(agent.contextUsage?.estimated).toBe(true);
    expect(agent.contextUsage?.tokens).toBeGreaterThanOrEqual(200);
    expect(agent.contextHealth).toBe("emergency");
    expect(calls).toHaveLength(0);
  });

  it("does not confuse pruning portable history with compacting the native transcript", async () => {
    driver = new ClaudeSDKDriver(
      { ...createDriverOptions("sdk"), stallThresholdMs: 0 },
      {
        maxHistoryMessages: 3,
        query: (args) => {
          calls.push(args);
          return stream([
            assistant(
              [{ type: "text", text: "A short response." }],
              `turn-${calls.length}`,
              { input_tokens: 800, output_tokens: 100 },
            ),
            result(800 * calls.length, 100 * calls.length),
          ]);
        },
      },
    );
    await driver.spawn({ ...config, maxTokens: 1000 });
    await driver.send(config.id, "First prompt");
    await waitFor(driver, "idle");
    await driver.send(config.id, "Second prompt");
    await waitFor(driver, "idle");
    const state = await driver.getState(config.id);
    expect(state.tokenUsage.totalTokens).toBe(1800);
    expect(state.contextUsage).toEqual({ tokens: 900, estimated: false });
    expect(state.contextHealth).toBe("critical");
    const metadata = await driver.createCheckpoint(config.id);
    expect(
      (await driver.getCheckpoint(config.id, metadata.id)).conversationHistory,
    ).toHaveLength(3);
  });

  it("keeps result-only session identity aligned with cumulative billing", async () => {
    responses = [[result()], [result(24, 16)]];
    await driver.spawn(config);
    await driver.send(config.id, "First request");
    await waitFor(driver, "idle");
    await driver.send(config.id, "Second request");
    await waitFor(driver, "idle");
    expect(calls[1]?.options.resume).toBe(sessionId);
    expect((await driver.getState(config.id)).tokenUsage.totalTokens).toBe(40);
  });

  it("preserves all model baselines when one cumulative total regresses", async () => {
    const multiModel = (main: number, child: number) =>
      result(main, main, {
        modelUsage: {
          [model]: { inputTokens: main, outputTokens: main },
          "claude-haiku-4-5": { inputTokens: child, outputTokens: child },
        },
      });
    responses = [
      [multiModel(10, 5)],
      [multiModel(20, 4)],
      [multiModel(30, 15)],
    ];
    await driver.spawn(config);
    await driver.send(config.id, "First");
    await waitFor(driver, "idle");
    await driver.send(config.id, "Malformed totals");
    await waitFor(driver, "error");
    expect((await driver.getState(config.id)).tokenUsage.totalTokens).toBe(30);
    await driver.interrupt(config.id);
    await driver.send(config.id, "Correct totals");
    await waitFor(driver, "idle");
    expect((await driver.getState(config.id)).tokenUsage.totalTokens).toBe(90);
  });

  it("settles reported usage even when closing the SDK transport fails", async () => {
    driver = new ClaudeSDKDriver(
      { ...createDriverOptions("sdk"), stallThresholdMs: 0 },
      {
        query: () =>
          stream([result()], () => {
            throw new Error("Close failed");
          }),
      },
    );
    await driver.spawn(config);
    const watched = watch(driver);
    await driver.send(config.id, "Work");
    await waitFor(driver, "error");
    const events = await watched.finish();
    expect(events.find((item) => item.type === "usage")).toMatchObject({
      success: false,
      usage: { totalTokens: 20 },
    });
    expect(
      events.find((item) => item.type === "error")?.error.message,
    ).toContain("Close failed");
  });

  it("resumes the billed native session even when its identity arrived after cancellation", async () => {
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    driver = new ClaudeSDKDriver(
      { ...createDriverOptions("sdk"), stallThresholdMs: 0 },
      {
        query: (args) => {
          calls.push(args);
          if (calls.length > 1) return stream([result(24, 16)]);
          return {
            async *[Symbol.asyncIterator]() {
              started();
              await new Promise<void>((resolve) =>
                args.options.abortController!.signal.addEventListener(
                  "abort",
                  () => resolve(),
                  { once: true },
                ),
              );
              yield result();
            },
            close() {},
          };
        },
      },
    );
    await driver.spawn(config);
    await driver.send(config.id, "Interrupted request");
    await ready;
    await driver.interrupt(config.id);
    await driver.send(config.id, "Continue");
    await waitFor(driver, "idle");
    expect(calls[1]?.options.resume).toBe(sessionId);
    expect(calls[1]?.prompt).toBe("Continue");
    expect((await driver.getState(config.id)).tokenUsage.totalTokens).toBe(40);
  });

  it("does not publish duplicated final text after partial streaming events", async () => {
    responses[0] = [
      event({
        type: "stream_event",
        event: {
          type: "message_start",
          message: {
            id: "response",
            model,
            usage: { input_tokens: 12, output_tokens: 0 },
          },
        },
      }),
      event({
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "Hello " },
        },
      }),
      event({
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "world" },
        },
      }),
      assistant([{ type: "text", text: "Hello world" }]),
      result(),
    ];
    await driver.spawn(config);
    await driver.send(config.id, "Hello");
    await waitFor(driver, "idle");
    expect(
      (await driver.getOutput(config.id)).map((line) => line.content),
    ).toEqual(["Hello ", "world"]);
    expect((await driver.getState(config.id)).tokenUsage.totalTokens).toBe(20);
  });

  it("reports actual failure and bills reported work without claiming completion", async () => {
    responses[0] = [
      assistant([{ type: "text", text: "Partial work" }]),
      result(12, 8, {
        subtype: "error_max_turns",
        is_error: true,
        errors: ["Turn limit reached"],
      }),
    ];
    await driver.spawn(config);
    const watched = watch(driver);
    await driver.send(config.id, "Work");
    await waitFor(driver, "error");
    const events = await watched.finish();
    expect(
      events.find((item) => item.type === "error")?.error.message,
    ).toContain("Turn limit reached");
    expect(events.find((item) => item.type === "usage")).toMatchObject({
      success: false,
      usage: { totalTokens: 20 },
    });
    expect(closed).toBe(1);
  });

  it("classifies a failed root rate limit without exposing diagnostics or losing final usage", async () => {
    responses[0] = [
      event({
        type: "rate_limit_event",
        rate_limit_info: {
          status: "rejected",
          resetsAt: 1_800_000_000,
          overageStatus: "allowed",
          overageResetsAt: 1_900_000_000,
        },
      }),
      rateLimitRefusal(),
      result(12, 8, {
        subtype: "error_during_execution",
        is_error: true,
        errors: [PRIVATE_RATE_LIMIT_DIAGNOSTIC],
      }),
    ];
    await driver.spawn(config);
    const watched = watch(driver);
    await driver.send(config.id, "Work");
    await waitFor(driver, "error");
    const events = await watched.finish();
    const failure = events.find((item) => item.type === "error");
    expect(failure?.providerFailure).toEqual({ code: "rate_limit" });
    expect(failure?.error.message).toBe("Claude request was rate limited");
    // The SDK does not document reset-number units or overage semantics.
    expect(failure?.providerFailure?.retryAt).toBeUndefined();
    expect(events.find((item) => item.type === "usage")).toMatchObject({
      success: false,
      usage: { totalTokens: 20 },
    });
    expect(
      JSON.stringify({
        events,
        output: await driver.getOutput(config.id),
        snapshot: await driver.captureCheckpointState(config.id),
      }),
    ).not.toContain(PRIVATE_RATE_LIMIT_DIAGNOSTIC);
    expect(calls).toHaveLength(1);
    expect(closed).toBe(1);
  });

  it("classifies an authoritative refusal when the stream ends without a result", async () => {
    responses[0] = [rateLimitRefusal()];
    await driver.spawn(config);
    const watched = watch(driver);
    await driver.send(config.id, "Work");
    await waitFor(driver, "error");
    expect(
      (await watched.finish()).find((item) => item.type === "error")
        ?.providerFailure,
    ).toEqual({ code: "rate_limit" });
    expect(calls).toHaveLength(1);
  });

  const unclassifiedSignals: Record<string, SDKMessage[]> = {
    "an informational rejection with allowed overage": [
      event({
        type: "rate_limit_event",
        rate_limit_info: { status: "rejected", overageStatus: "allowed" },
      }),
    ],
    "a usage warning": [
      event({
        type: "rate_limit_event",
        rate_limit_info: { status: "allowed_warning", utilization: 0.9 },
      }),
    ],
    "an internal SDK retry": [
      event({
        type: "system",
        subtype: "api_retry",
        error: "rate_limit",
        error_status: 429,
        attempt: 1,
        max_retries: 2,
        retry_delay_ms: 500,
      }),
    ],
    "a subagent refusal": [rateLimitRefusal("child-tool")],
    "rate-limit words in ordinary assistant output": [
      assistant([{ type: "text", text: "Explain the rate_limit 429 error" }]),
    ],
    "a refusal superseded by later root progress": [
      rateLimitRefusal(),
      assistant([{ type: "text", text: "Recovered and continued work" }]),
    ],
  };
  for (const [scenario, messages] of Object.entries(unclassifiedSignals)) {
    it(`does not infer account throttling from ${scenario}`, async () => {
      responses[0] = [
        ...messages,
        result(12, 8, {
          subtype: "error_during_execution",
          is_error: true,
          errors: ["Unclassified provider error mentioning rate_limit 429"],
        }),
      ];
      await driver.spawn(config);
      const watched = watch(driver);
      await driver.send(config.id, "The user asks about rate_limit errors");
      await waitFor(driver, "error");
      const errors = (await watched.finish()).filter(
        (item) => item.type === "error",
      );
      expect(errors).toHaveLength(1);
      expect(errors[0]?.providerFailure).toBeUndefined();
      expect(calls).toHaveLength(1);
    });
  }

  it("allows native retry recovery without publishing a rate-limit failure or replaying work", async () => {
    responses[0] = [
      event({
        type: "system",
        subtype: "api_retry",
        error: "rate_limit",
        error_status: 429,
        attempt: 1,
        max_retries: 2,
        retry_delay_ms: 500,
      }),
      rateLimitRefusal(),
      result(),
    ];
    await driver.spawn(config);
    const watched = watch(driver);
    await driver.send(config.id, "Work");
    await waitFor(driver, "idle");
    const events = await watched.finish();
    expect(events.filter((item) => item.type === "error")).toEqual([]);
    expect(events.find((item) => item.type === "usage")).toMatchObject({
      success: true,
      usage: { totalTokens: 20 },
    });
    expect(await driver.getOutput(config.id)).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it("lets the parent complete after a subagent rate-limit refusal", async () => {
    responses[0] = [
      rateLimitRefusal("child-tool"),
      assistant([{ type: "text", text: "The parent completed the task" }]),
      result(),
    ];
    await driver.spawn(config);
    const watched = watch(driver);
    await driver.send(config.id, "Work");
    await waitFor(driver, "idle");
    expect(
      (await watched.finish()).filter((item) => item.type === "error"),
    ).toEqual([]);
    expect(
      (await driver.getOutput(config.id)).map((line) => line.content),
    ).toEqual(["The parent completed the task"]);
    expect(calls).toHaveLength(1);
  });

  it("does not classify cancellation after a rate-limit refusal as an account failure", async () => {
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    driver = new ClaudeSDKDriver(
      { ...createDriverOptions("sdk"), stallThresholdMs: 0 },
      {
        query: (args) => {
          calls.push(args);
          return {
            async *[Symbol.asyncIterator]() {
              yield rateLimitRefusal();
              started();
              await new Promise<void>((resolve) =>
                args.options.abortController!.signal.addEventListener(
                  "abort",
                  () => resolve(),
                  { once: true },
                ),
              );
              yield result(12, 8, {
                subtype: "error_during_execution",
                is_error: true,
                errors: [PRIVATE_RATE_LIMIT_DIAGNOSTIC],
              });
            },
            close() {
              closed++;
            },
          };
        },
      },
    );
    await driver.spawn(config);
    const watched = watch(driver);
    await driver.send(config.id, "Work");
    await ready;
    await driver.interrupt(config.id);
    const events = await watched.finish();
    expect(events.filter((item) => item.type === "error")).toEqual([]);
    expect(events.find((item) => item.type === "usage")).toMatchObject({
      success: false,
      usage: { totalTokens: 20 },
    });
    expect(await driver.getOutput(config.id)).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(closed).toBe(1);
  });

  it("charges a truncated stream once, including cache reads and one-hour writes", async () => {
    responses[0] = [
      assistant([{ type: "text", text: "Partial" }], "response", {
        input_tokens: 12,
        output_tokens: 8,
        cache_read_input_tokens: 100,
        cache_creation_input_tokens: 7,
        cache_creation: {
          ephemeral_5m_input_tokens: 3,
          ephemeral_1h_input_tokens: 4,
        },
      } as any),
    ];
    await driver.spawn(config);
    const watched = watch(driver);
    await driver.send(config.id, "Work");
    await waitFor(driver, "error");
    const usage = (await watched.finish()).filter(
      (item) => item.type === "usage",
    );
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({
      success: false,
      usage: {
        promptTokens: 119,
        completionTokens: 8,
        totalTokens: 127,
        cachedTokens: 100,
        cacheCreationTokens: 7,
        cacheCreation1hTokens: 4,
      },
    });
  });

  it("accounts for subagent models and cache lifetimes from the final SDK totals", async () => {
    responses[0] = [
      result(12, 8, {
        modelUsage: {
          [model]: {
            inputTokens: 12,
            outputTokens: 8,
            cacheReadInputTokens: 100,
            cacheCreationInputTokens: 7,
            cacheCreationEphemeral1hInputTokens: 4,
          },
          "claude-haiku-4-5": {
            inputTokens: 3,
            outputTokens: 2,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
          },
        },
      }),
    ];
    await driver.spawn(config);
    const watched = watch(driver);
    await driver.send(config.id, "Delegate work");
    await waitFor(driver, "idle");
    const usage = (await watched.finish()).filter(
      (item) => item.type === "usage",
    );
    expect(usage).toHaveLength(2);
    expect(usage[0]?.usage).toMatchObject({
      totalTokens: 127,
      cacheCreation1hTokens: 4,
    });
    expect(usage[1]).toMatchObject({
      model: "claude-haiku-4-5",
      usage: { totalTokens: 5 },
    });
  });

  it("restores portable history into a fresh SDK session and never replays newer native turns", async () => {
    const history = [
      { role: "user", content: "Original requirements" },
      { role: "assistant", content: "Original decisions" },
    ];
    await driver.spawn({
      ...config,
      providerOptions: { conversationHistory: history },
    });
    const checkpoint = await driver.createCheckpoint(config.id);
    history[0]!.content = "External mutation";
    await driver.send(config.id, "Unwanted turn");
    await waitFor(driver, "idle");
    const watched = watch(driver);
    await driver.restoreCheckpoint(config.id, checkpoint.id);
    expect(
      (await watched.finish()).filter((item) => item.type === "usage"),
    ).toHaveLength(0);
    responses.push([
      assistant([{ type: "text", text: "Restored response" }]),
      result(),
    ]);
    await driver.send(config.id, "Continue restored work");
    await waitFor(driver, "idle");
    expect(calls[1]?.options.resume).toBeUndefined();
    expect(calls[1]?.prompt).toContain("Original requirements");
    expect(calls[1]?.prompt).not.toContain("Unwanted turn");
    expect(calls[1]?.prompt).not.toContain("External mutation");
    expect((await driver.getState(config.id)).tokenUsage.totalTokens).toBe(20);
    const copy = await driver.getCheckpoint(config.id, checkpoint.id);
    (copy.conversationHistory[0] as any).content = "Mutated";
    expect(
      JSON.stringify(
        (await driver.getCheckpoint(config.id, checkpoint.id))
          .conversationHistory,
      ),
    ).toContain("Original requirements");
  });

  it("rejects malformed history and stale checkpoint swaps before altering the session", async () => {
    for (const history of [
      "invalid",
      [null],
      [{ role: "system", content: "invalid" }],
      [{ role: "user", content: {} }],
    ]) {
      await expect(
        driver.spawn({
          ...config,
          providerOptions: { conversationHistory: history },
        }),
      ).rejects.toThrow("conversationHistory");
    }
    await driver.spawn(config);
    const metadata = await driver.createCheckpoint(config.id);
    const checkpoint = await driver.getCheckpoint(config.id, metadata.id);
    await driver.send(config.id, "Newer turn");
    await waitFor(driver, "idle");
    await expect(
      driver.applyCheckpoint(config.id, checkpoint, {
        expectedState: checkpoint,
      }),
    ).rejects.toThrow("Agent changed");
    expect((await driver.getState(config.id)).tokenUsage.totalTokens).toBe(20);
  });

  it("requires explicit simulation and keeps simulated work out of billing", async () => {
    driver = new ClaudeSDKDriver(
      { ...createDriverOptions("sdk"), stallThresholdMs: 0 },
      { apiKey: "", simulation: true },
    );
    await driver.spawn(config);
    const watched = watch(driver);
    await driver.send(config.id, "Local demo");
    await waitFor(driver, "idle");
    expect((await driver.getOutput(config.id))[0]?.content).toContain(
      "Simulated",
    );
    expect(
      (await watched.finish()).filter((item) => item.type === "usage"),
    ).toHaveLength(0);
    expect(await driver.isHealthy()).toBe(false);
  });

  it("attempts SDK execution with absent API keys rather than fabricating a successful response", async () => {
    driver = new ClaudeSDKDriver(
      { ...createDriverOptions("sdk"), stallThresholdMs: 0 },
      {
        apiKey: "",
        query: () => {
          throw new Error("Authentication required");
        },
      },
    );
    await driver.spawn(config);
    await driver.send(config.id, "Work");
    await waitFor(driver, "error");
    expect(await driver.getOutput(config.id)).toHaveLength(0);
  });

  it("denies native permission prompts when no host approver is configured", async () => {
    await driver.spawn(config);
    await driver.send(config.id, "Work");
    await waitFor(driver, "idle");
    const answer = await calls[0]!.options.canUseTool!(
      "Bash",
      { command: "echo test" },
      {
        signal: new AbortController().signal,
        toolUseID: "tool",
        requestId: "permission",
      },
    );
    expect(answer?.behavior).toBe("deny");
  });

  it("runs host preflight before permitted tools and preserves native permission decisions", async () => {
    const seen: boolean[] = [];
    driver = new ClaudeSDKDriver(
      { ...createDriverOptions("sdk"), stallThresholdMs: 0 },
      {
        query: (args) => {
          calls.push(args);
          return stream([result()]);
        },
        authorizeTool: async ({ permissionPrompt, input }) => {
          seen.push(permissionPrompt);
          return {
            allowed: input["command"] !== "blocked",
            reason: "Blocked by policy",
          };
        },
      },
    );
    await driver.spawn(config);
    await driver.send(config.id, "Work");
    await waitFor(driver, "idle");
    const opts = calls[0]!.options;
    expect(opts.hooks?.PreToolUse?.[0]?.onFailure).toBe("block");
    const hook = opts.hooks!.PreToolUse![0]!.hooks[0]!;
    const input = {
      hook_event_name: "PreToolUse",
      session_id: sessionId,
      transcript_path: "/tmp/transcript",
      cwd: "/tmp",
      tool_name: "Bash",
      tool_input: { command: "blocked" },
      tool_use_id: "tool",
    } as const;
    expect(
      await hook(input, "tool", { signal: new AbortController().signal }),
    ).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    expect(
      await hook({ ...input, tool_input: { command: "echo ok" } }, "tool", {
        signal: new AbortController().signal,
      }),
    ).toEqual({});
    expect(seen).toEqual([false, false]);
  });

  it("rejects another prompt during tool approval without failing the active request", async () => {
    let approve!: () => void;
    const decision = new Promise<void>((resolve) => {
      approve = resolve;
    });
    driver = new ClaudeSDKDriver(
      { ...createDriverOptions("sdk"), stallThresholdMs: 0 },
      {
        authorizeTool: async () => {
          await decision;
          return { allowed: true };
        },
        query: (args) => {
          calls.push(args);
          return {
            async *[Symbol.asyncIterator]() {
              await args.options.canUseTool!(
                "Bash",
                { command: "echo approved" },
                {
                  signal: args.options.abortController!.signal,
                  toolUseID: "approval-tool",
                },
              );
              yield assistant([{ type: "text", text: "Approved response" }]);
              yield result();
            },
            close() {},
          };
        },
      },
    );
    await driver.spawn(config);
    const watched = watch(driver);
    try {
      await driver.send(config.id, "Original request");
      await waitFor(driver, "waiting_input");
      const before = await driver.getState(config.id);
      const rejected = await driver
        .send(config.id, "Rejected concurrent prompt")
        .catch((error: unknown) => error);
      expect(await driver.getState(config.id)).toEqual(before);
      expect(rejected).toBeInstanceOf(AgentBusyError);
      expect(calls).toHaveLength(1);
    } finally {
      approve();
      await waitFor(driver, "idle");
      await watched.finish();
    }
    expect(watched.events.filter((item) => item.type === "error")).toEqual([]);
    expect((await driver.getState(config.id)).tokenUsage.totalTokens).toBe(20);
    const checkpoint = await driver.createCheckpoint(config.id);
    expect(
      JSON.stringify(
        (await driver.getCheckpoint(config.id, checkpoint.id))
          .conversationHistory,
      ),
    ).not.toContain("Rejected concurrent prompt");
    await driver.send(config.id, "Next accepted request");
    await waitFor(driver, "idle");
    expect(calls).toHaveLength(2);
  });

  it("keeps a stalled request intact when another prompt is rejected", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    driver = new ClaudeSDKDriver(
      { ...createDriverOptions("sdk"), stallThresholdMs: 5 },
      {
        query: (args) => {
          calls.push(args);
          return {
            async *[Symbol.asyncIterator]() {
              await gate;
              yield assistant([{ type: "text", text: "Original response" }]);
              yield result();
            },
            close() {},
          };
        },
      },
    );
    await driver.spawn(config);
    const watched = watch(driver);
    try {
      await driver.send(config.id, "Slow original request");
      await waitFor(driver, "stalled");
      const before = await driver.getState(config.id);
      const rejected = await driver
        .send(config.id, "Rejected concurrent prompt")
        .catch((error: unknown) => error);
      expect(await driver.getState(config.id)).toEqual(before);
      expect(rejected).toBeInstanceOf(AgentBusyError);
      expect(calls).toHaveLength(1);
    } finally {
      release();
      await waitFor(driver, "idle");
      await watched.finish();
    }
    expect(watched.events.filter((item) => item.type === "error")).toEqual([]);
    expect((await driver.getState(config.id)).tokenUsage.totalTokens).toBe(20);
  });

  it("interrupts and drains an active SDK request before allowing checkpoint restore", async () => {
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    driver = new ClaudeSDKDriver(
      { ...createDriverOptions("sdk"), stallThresholdMs: 0 },
      {
        query: ({ options }) => ({
          async *[Symbol.asyncIterator]() {
            yield assistant([{ type: "text", text: "Started" }]);
            started();
            await new Promise<void>((resolve) =>
              options.abortController!.signal.addEventListener(
                "abort",
                () => resolve(),
                { once: true },
              ),
            );
            yield result();
          },
          close() {
            closed++;
          },
        }),
      },
    );
    await driver.spawn(config);
    const watched = watch(driver);
    await driver.send(config.id, "Long task");
    await ready;
    await driver.interrupt(config.id);
    expect((await driver.getState(config.id)).activityState).toBe("idle");
    const metadata = await driver.createCheckpoint(config.id);
    await driver.restoreCheckpoint(config.id, metadata.id);
    expect(
      (await watched.finish()).find((item) => item.type === "usage"),
    ).toMatchObject({ success: false, usage: { totalTokens: 20 } });
    expect(closed).toBe(1);
  });

  it("retains ownership and late usage when the transport ignores cancellation", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    driver = new ClaudeSDKDriver(
      { ...createDriverOptions("sdk"), stallThresholdMs: 0 },
      {
        terminationTimeoutMs: 5,
        query: () => ({
          async *[Symbol.asyncIterator]() {
            await gate;
            yield assistant([{ type: "text", text: "Late output" }]);
            yield result();
          },
          close() {
            closed++;
          },
        }),
      },
    );
    await driver.spawn(config);
    const watched = watch(driver);
    await driver.send(config.id, "Work");
    await expect(driver.interrupt(config.id)).rejects.toThrow(
      "session retained",
    );
    expect((await driver.getState(config.id)).activityState).not.toBe("idle");
    release();
    await Bun.sleep(5);
    await driver.terminate(config.id);
    const events = await watched.finish();
    expect(events.filter((item) => item.type === "usage")).toHaveLength(1);
    expect(events.some((item) => item.type === "output")).toBe(false);
  });

  it("keeps history bounded without dropping the first requirements message", async () => {
    driver = new ClaudeSDKDriver(
      { ...createDriverOptions("sdk"), stallThresholdMs: 0 },
      { simulation: true, maxHistoryMessages: 5 },
    );
    await driver.spawn(config);
    for (let i = 0; i < 4; i++) {
      await driver.send(config.id, `Request ${i}`);
      await waitFor(driver, "idle");
    }
    const metadata = await driver.createCheckpoint(config.id);
    const cp = await driver.getCheckpoint(config.id, metadata.id);
    expect(cp.conversationHistory.length).toBeLessThanOrEqual(5);
    expect(cp.conversationHistory[0]).toMatchObject({ content: "Request 0" });
    expect((await driver.getState(config.id)).tokenUsage.totalTokens).toBe(600);
  });
});

describe("Claude SDK isolated account execution", () => {
  const originalFetch = globalThis.fetch;
  const account: AgentAccountBinding = {
    accountId: "profile-alice",
    workspaceId: "workspace-a",
    provider: "claude",
  };
  const secondAgentId = "sdk-agent-bob";
  let driver: ClaudeSDKDriver;

  function environment(accountId: string): ClaudeAccountEnvironment {
    return {
      set: {
        HOME: `/tmp/accounts/${accountId}/home`,
        XDG_CONFIG_HOME: `/tmp/accounts/${accountId}/config`,
        CLAUDE_CONFIG_DIR: `/tmp/accounts/${accountId}/config/claude-code`,
      },
      unset: [
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_BASE_URL",
        "ANTHROPIC_AUTH_TOKEN",
        "CLAUDE_CODE_OAUTH_TOKEN",
      ],
    };
  }

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    for (const id of [config.id, secondAgentId]) {
      if (driver && (await driver.getState(id).catch(() => null))) {
        await driver.terminate(id);
      }
    }
  });

  it("verifies the selected profile without an ambient API-key probe or a paid prompt", async () => {
    let ambientChecks = 0;
    let queries = 0;
    const checked: AgentAccountBinding[] = [];
    globalThis.fetch = (async () => {
      ambientChecks++;
      throw new Error("Ambient authentication must not be consulted");
    }) as unknown as typeof fetch;
    driver = await createClaudeDriver({
      apiKey: "unrelated-host-api-key",
      resolveAccountEnvironment: async (binding) => {
        checked.push(binding);
        return environment(binding.accountId);
      },
      query: () => {
        queries++;
        return stream([]);
      },
    });
    expect(await driver.isAccountHealthy(account)).toBe(true);
    expect(driver.getCapabilities().accountIsolation).toBe(true);
    expect(checked).toEqual([account]);
    expect(ambientChecks).toBe(0);
    expect(queries).toBe(0);
  });

  it("isolates concurrent profiles and keeps launch environment out of public state and checkpoints", async () => {
    const calls: Parameters<ClaudeQuery>[0][] = [];
    const checked: AgentAccountBinding[] = [];
    const environments = new Map([
      [account.accountId, environment(account.accountId)],
      ["profile-bob", environment("profile-bob")],
    ]);
    const turns = new Map<string, number>();
    driver = new ClaudeSDKDriver(
      { ...createDriverOptions("sdk"), stallThresholdMs: 0 },
      {
        apiKey: "unrelated-host-api-key",
        baseUrl: "https://unrelated-host-provider.invalid",
        resolveAccountEnvironment: async (binding) => {
          checked.push(binding);
          return environments.get(binding.accountId)!;
        },
        query: (args) => {
          calls.push(args);
          const home = args.options.env!["HOME"]!;
          const turn = (turns.get(home) ?? 0) + 1;
          turns.set(home, turn);
          return stream([
            assistant([{ type: "text", text: "Completed" }]),
            result(12 * turn, 8 * turn),
          ]);
        },
      },
    );
    await Promise.all([
      driver.spawn({ ...config, ...account }),
      driver.spawn({
        ...config,
        ...account,
        id: secondAgentId,
        accountId: "profile-bob",
      }),
    ]);
    // A host resolver may reuse or refresh its return object. Existing
    // sessions must not pick up another profile's paths on their next turn.
    environments.get(account.accountId)!.set["HOME"] = "/tmp/changed-home";
    await Promise.all([
      driver.send(config.id, "Alice work"),
      driver.send(secondAgentId, "Bob work"),
    ]);
    await Promise.all([
      waitFor(driver, "idle"),
      waitFor(driver, "idle", secondAgentId),
    ]);
    await driver.send(config.id, "Continue Alice work");
    await waitFor(driver, "idle");

    expect(checked).toHaveLength(2);
    expect(calls.map((call) => call.options.env!["HOME"])).toEqual([
      "/tmp/accounts/profile-alice/home",
      "/tmp/accounts/profile-bob/home",
      "/tmp/accounts/profile-alice/home",
    ]);
    for (const call of calls) {
      expect(call.options.env!["ANTHROPIC_API_KEY"]).toBeUndefined();
      expect(call.options.env!["ANTHROPIC_BASE_URL"]).toBeUndefined();
      expect(call.options.env!["ANTHROPIC_AUTH_TOKEN"]).toBeUndefined();
      expect(call.options.env!["CLAUDE_CODE_OAUTH_TOKEN"]).toBeUndefined();
      expect(call.options.env!["PATH"]).toBe(process.env["PATH"]);
    }
    const metadata = await driver.createCheckpoint(config.id);
    const state = await driver.getState(config.id);
    const checkpoint = await driver.getCheckpoint(config.id, metadata.id);
    expect(state.config.accountId).toBe(account.accountId);
    const exposed = JSON.stringify({ state, checkpoint });
    expect(exposed).not.toContain("/tmp/accounts/");
    expect(exposed).not.toContain("unrelated-host-api-key");
    expect(exposed).not.toContain("ANTHROPIC_API_KEY");
  });

  it("keeps account credentials private while preserving gateway tool approvals", async () => {
    const calls: Parameters<ClaudeQuery>[0][] = [];
    const approvals: boolean[] = [];
    const selected = environment(account.accountId);
    selected.set["ANTHROPIC_API_KEY"] = "selected-account-secret";
    driver = new ClaudeSDKDriver(
      { ...createDriverOptions("sdk"), stallThresholdMs: 0 },
      {
        apiKey: "unrelated-host-api-key",
        resolveAccountEnvironment: async () => selected,
        query: (args) => {
          calls.push(args);
          return stream([result()]);
        },
        authorizeTool: async ({ permissionPrompt }) => {
          approvals.push(permissionPrompt);
          return { allowed: false, reason: "Gateway policy denied the tool" };
        },
      },
    );
    await driver.spawn({ ...config, ...account });
    await driver.send(config.id, "Work with the selected account");
    await waitFor(driver, "idle");
    const options = calls[0]!.options;
    // User/project/local settings can replace authentication in -p mode.
    // Keep the credential only in the isolated environment, never --settings.
    expect(options.settingSources).toEqual([]);
    expect(options.settings).toBeUndefined();
    expect(options.extraArgs).toBeUndefined();
    expect(options.env).toMatchObject(selected.set);
    expect(options.env!["ANTHROPIC_AUTH_TOKEN"]).toBeUndefined();
    expect(options.env!["CLAUDE_CODE_OAUTH_TOKEN"]).toBeUndefined();
    expect(options.permissionMode).toBe("default");
    expect(options.allowDangerouslySkipPermissions).not.toBe(true);
    expect(options.systemPrompt).toMatchObject({
      type: "preset",
      preset: "claude_code",
      append: config.systemPrompt,
    });
    const signal = new AbortController().signal;
    expect(options.hooks?.PreToolUse?.[0]?.onFailure).toBe("block");
    const hook = options.hooks!.PreToolUse![0]!.hooks[0]!;
    expect(
      await hook(
        {
          hook_event_name: "PreToolUse",
          session_id: sessionId,
          transcript_path: "/tmp/transcript",
          cwd: "/tmp",
          tool_name: "Bash",
          tool_input: { command: "blocked" },
          tool_use_id: "tool",
        },
        "tool",
        { signal },
      ),
    ).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    expect(
      await options.canUseTool!(
        "Bash",
        { command: "blocked" },
        {
          signal,
          toolUseID: "tool",
        },
      ),
    ).toMatchObject({ behavior: "deny" });
    expect(approvals).toEqual([false, true]);
    expect(JSON.stringify(await driver.getState(config.id))).not.toContain(
      "selected-account-secret",
    );
  });

  it("revalidates at spawn and rejects a profile revoked after readiness", async () => {
    let available = true;
    let queries = 0;
    driver = new ClaudeSDKDriver(
      { ...createDriverOptions("sdk"), stallThresholdMs: 0 },
      {
        resolveAccountEnvironment: async (binding) => {
          if (!available)
            throw new Error("Selected profile is no longer available");
          return environment(binding.accountId);
        },
        query: () => {
          queries++;
          return stream([]);
        },
      },
    );
    expect(await driver.isAccountHealthy(account)).toBe(true);
    available = false;
    await expect(driver.spawn({ ...config, ...account })).rejects.toThrow(
      "Selected profile is no longer available",
    );
    expect(await driver.isAccountHealthy(account)).toBe(false);
    await expect(driver.getState(config.id)).rejects.toThrow("Agent not found");
    expect(queries).toBe(0);
    available = true;
    expect(
      (await driver.spawn({ ...config, ...account })).agent.config.accountId,
    ).toBe(account.accountId);
  });

  it("fails closed for an unbound resolver, absent workspace, or malformed launch environment", async () => {
    driver = new ClaudeSDKDriver(createDriverOptions("sdk"), {
      apiKey: "host-key-is-not-the-selected-account",
    });
    expect(await driver.isAccountHealthy(account)).toBe(false);
    expect(driver.getCapabilities().accountIsolation).toBe(false);
    await expect(driver.spawn({ ...config, ...account })).rejects.toThrow(
      "isolated Claude account resolver",
    );
    let resolutions = 0;
    driver = new ClaudeSDKDriver(createDriverOptions("sdk"), {
      resolveAccountEnvironment: async () => {
        resolutions++;
        return { set: { HOME: "private-invalid-value" }, unset: [] };
      },
    });
    await expect(
      driver.spawn({ ...config, accountId: account.accountId }),
    ).rejects.toThrow("explicit workspace");
    expect(resolutions).toBe(0);
    await expect(driver.spawn({ ...config, ...account })).rejects.toThrow(
      "invalid isolated environment",
    );
    expect(await driver.isAccountHealthy(account)).toBe(false);
    await expect(driver.getState(config.id)).rejects.toThrow("Agent not found");
  });
});

describe("Claude SDK health checks", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });
  it("checks API authentication without spending tokens", async () => {
    let url = "";
    globalThis.fetch = (async (input) => {
      url = String(input);
      return Response.json({ data: [] });
    }) as typeof fetch;
    const driver = new ClaudeSDKDriver(createDriverOptions("sdk"), {
      apiKey: "test",
      baseUrl: "https://example.anthropic",
    });
    expect(await driver.isHealthy()).toBe(true);
    expect(url).toBe("https://example.anthropic/v1/models");
  });
  it("reports missing credentials, unauthorized providers and network failures", async () => {
    expect(
      await new ClaudeSDKDriver(createDriverOptions("sdk"), {
        apiKey: "",
      }).isHealthy(),
    ).toBe(false);
    globalThis.fetch = (async () =>
      new Response("unauthorized", { status: 401 })) as unknown as typeof fetch;
    expect(
      await new ClaudeSDKDriver(createDriverOptions("sdk"), {
        apiKey: "test",
      }).isHealthy(),
    ).toBe(false);
    globalThis.fetch = (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    expect(
      await new ClaudeSDKDriver(createDriverOptions("sdk"), {
        apiKey: "test",
      }).isHealthy(),
    ).toBe(false);
  });
});
