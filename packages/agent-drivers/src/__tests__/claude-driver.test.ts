/**
 * Tests for Claude SDK Driver.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createDriverOptions } from "../base-driver";
import { ClaudeSDKDriver } from "../sdk/claude-driver";
import type { AgentConfig, UsageEvent } from "../types";

describe("ClaudeSDKDriver", () => {
  describe("health check", () => {
    const originalFetch = globalThis.fetch;
    const testApiKey = "unit" + "-" + "test" + "-" + "value";

    afterEach(() => {
      globalThis.fetch = originalFetch;
    });

    it("should return false when apiKey is missing", async () => {
      let called = false;
      globalThis.fetch = (async () => {
        called = true;
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch;

      const config = createDriverOptions("sdk", {
        driverId: "test-claude-health-missing",
      });
      const driver = new ClaudeSDKDriver(config, { apiKey: "" });

      const healthy = await driver.isHealthy();
      expect(healthy).toBe(false);
      expect(called).toBe(false);
    });

    it("should return true when /v1/models returns OK", async () => {
      let call:
        | {
            input: Parameters<typeof fetch>[0];
            init: Parameters<typeof fetch>[1];
          }
        | undefined;

      globalThis.fetch = (async (
        input: Parameters<typeof fetch>[0],
        init: Parameters<typeof fetch>[1],
      ) => {
        call = { input, init };
        return new Response("{}", {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as unknown as typeof fetch;

      const config = createDriverOptions("sdk", {
        driverId: "test-claude-health-ok",
      });
      const driver = new ClaudeSDKDriver(config, {
        apiKey: testApiKey,
        baseUrl: "https://example.anthropic",
      });

      const healthy = await driver.isHealthy();
      expect(healthy).toBe(true);
      expect(call).toBeDefined();
      if (!call) {
        throw new Error("Expected driver to call fetch()");
      }

      expect(call.input).toBe("https://example.anthropic/v1/models");
      expect(call.init?.method).toBe("GET");
      expect(call.init?.signal).toBeDefined();

      const headers = call.init?.headers as Record<string, string> | undefined;
      expect(headers?.["x-api-key"]).toBe(testApiKey);
      expect(headers?.["anthropic-version"]).toBe("2023-06-01");
    });

    it("should return false when /v1/models returns non-OK", async () => {
      globalThis.fetch = (async () => {
        return new Response("unauthorized", { status: 401 });
      }) as unknown as typeof fetch;

      const config = createDriverOptions("sdk", {
        driverId: "test-claude-health-non-ok",
      });
      const driver = new ClaudeSDKDriver(config, {
        apiKey: testApiKey,
        baseUrl: "https://example.anthropic",
      });

      const healthy = await driver.isHealthy();
      expect(healthy).toBe(false);
    });

    it("should return false when fetch throws", async () => {
      globalThis.fetch = (async () => {
        throw new Error("network down");
      }) as unknown as typeof fetch;

      const config = createDriverOptions("sdk", {
        driverId: "test-claude-health-throw",
      });
      const driver = new ClaudeSDKDriver(config, { apiKey: testApiKey });

      const healthy = await driver.isHealthy();
      expect(healthy).toBe(false);
    });
  });

  describe("API execution", () => {
    const originalFetch = globalThis.fetch;
    const agentConfig: AgentConfig = {
      id: "api-agent",
      provider: "claude",
      model: "claude-test-model",
      workingDirectory: "/tmp",
      systemPrompt:
        "Follow the project instructions and supplied context pack.",
      temperature: 0.2,
    };
    let driver: ClaudeSDKDriver;
    let requests: Array<Record<string, unknown>>;

    function response(text = "A useful response"): Response {
      return Response.json({
        content: [{ type: "text", text }],
        usage: { input_tokens: 12, output_tokens: 8 },
      });
    }

    async function waitForState(state: "idle" | "error"): Promise<void> {
      for (let attempt = 0; attempt < 100; attempt++) {
        if ((await driver.getState(agentConfig.id)).activityState === state) {
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw new Error(`Agent did not reach ${state}`);
    }

    function watchUsage() {
      const events: UsageEvent[] = [];
      const controller = new AbortController();
      const finished = (async () => {
        for await (const event of driver.subscribe(
          agentConfig.id,
          controller.signal,
        )) {
          if (event.type === "usage") events.push(event);
        }
      })();
      return {
        async finish() {
          // Let the event iterator consume the usage emitted before idle/exit.
          await new Promise((resolve) => setTimeout(resolve, 1));
          controller.abort();
          await finished;
          return events;
        },
      };
    }

    beforeEach(() => {
      requests = [];
      globalThis.fetch = (async (_input, init) => {
        requests.push(JSON.parse(String(init?.body)));
        return response();
      }) as typeof fetch;
      driver = new ClaudeSDKDriver(
        {
          ...createDriverOptions("sdk", { driverId: "claude-api-test" }),
          stallThresholdMs: 0,
        },
        { apiKey: "test-value", defaultMaxTokens: 512, streaming: false },
      );
    });

    afterEach(async () => {
      globalThis.fetch = originalFetch;
      if (await driver.getState(agentConfig.id).catch(() => null)) {
        await driver.terminate(agentConfig.id);
      }
    });

    it("measures the latest context separately from repeated billed prompts", async () => {
      globalThis.fetch = (async () =>
        Response.json({
          content: [{ type: "text", text: "Retain this result." }],
          usage: { input_tokens: 800, output_tokens: 100 },
        })) as typeof fetch;
      await driver.spawn({ ...agentConfig, maxTokens: 1000 });
      await driver.send(agentConfig.id, "First task");
      await waitForState("idle");
      await driver.send(agentConfig.id, "Continue the task");
      await waitForState("idle");

      const state = await driver.getState(agentConfig.id);
      expect(state.tokenUsage.totalTokens).toBe(1800);
      expect(state.contextUsage).toEqual({ tokens: 900, estimated: false });
      expect(state.contextHealth).toBe("critical");
    });

    it("refreshes context after history replacement without refunding or rebilling usage", async () => {
      globalThis.fetch = (async (_input, init) => {
        requests.push(JSON.parse(String(init?.body)));
        return Response.json({
          content: [{ type: "text", text: "A previous detailed response." }],
          usage: { input_tokens: 900, output_tokens: 100 },
        });
      }) as typeof fetch;
      await driver.spawn({ ...agentConfig, maxTokens: 1000 });
      const usage = watchUsage();
      await driver.send(agentConfig.id, "Finish the previous task");
      await waitForState("idle");
      const checkpoint = await driver.createCheckpoint(agentConfig.id);
      const saved = await driver.getCheckpoint(agentConfig.id, checkpoint.id);
      const state = await driver.applyCheckpoint(
        agentConfig.id,
        {
          ...saved,
          conversationHistory: [
            { role: "user", content: "Preserve the decision.", timestamp: new Date() },
          ],
        },
        { expectedState: saved },
      );
      expect(state.tokenUsage).toEqual(saved.tokenUsage);
      expect(state.tokenUsage.totalTokens).toBe(1000);
      expect(state.contextUsage?.estimated).toBe(true);
      expect(state.contextUsage?.tokens).toBeLessThan(100);
      expect(state.contextHealth).toBe("healthy");
      expect(await usage.finish()).toHaveLength(1);

      await driver.send(agentConfig.id, "Continue from the decision");
      await waitForState("idle");
      expect(requests[1]?.["messages"]).toEqual([
        { role: "user", content: "Preserve the decision." },
        { role: "user", content: "Continue from the decision" },
      ]);
    });

    it("estimates restored history and system instructions before the first request", async () => {
      const { agent } = await driver.spawn({
        ...agentConfig,
        maxTokens: 100,
        systemPrompt: "s".repeat(400),
        providerOptions: {
          conversationHistory: [
            { role: "user", content: "u".repeat(400), timestamp: new Date() },
          ],
        },
      });
      expect(agent.tokenUsage.totalTokens).toBe(0);
      expect(agent.contextUsage?.estimated).toBe(true);
      expect(agent.contextUsage?.tokens).toBeGreaterThanOrEqual(200);
      expect(agent.contextHealth).toBe("emergency");
      expect((await driver.getState(agentConfig.id)).contextHealth).toBe("emergency");
      expect(requests).toHaveLength(0);
    });

    it("remeasures retained context after automatic history pruning", async () => {
      driver = new ClaudeSDKDriver(
        {
          ...createDriverOptions("sdk", { driverId: "claude-context-prune" }),
          stallThresholdMs: 0,
        },
        { apiKey: "test-value", streaming: false, maxHistoryMessages: 3 },
      );
      globalThis.fetch = (async () =>
        Response.json({
          content: [{ type: "text", text: "A short response." }],
          usage: { input_tokens: 800, output_tokens: 100 },
        })) as typeof fetch;
      await driver.spawn({ ...agentConfig, maxTokens: 1000 });
      await driver.send(agentConfig.id, "First prompt");
      await waitForState("idle");
      await driver.send(agentConfig.id, "Second prompt");
      await waitForState("idle");

      const state = await driver.getState(agentConfig.id);
      expect(state.tokenUsage.totalTokens).toBe(1800);
      expect(state.contextUsage?.estimated).toBe(true);
      expect(state.contextUsage?.tokens).toBeLessThan(100);
      expect(state.contextHealth).toBe("healthy");
      const checkpoint = await driver.createCheckpoint(agentConfig.id);
      expect(
        (await driver.getCheckpoint(agentConfig.id, checkpoint.id)).conversationHistory,
      ).toHaveLength(3);
    });

    it("sends system instructions, restored context and model options on every request", async () => {
      const history = [
        {
          role: "user",
          content: "Retain the completed implementation decisions.",
          timestamp: "2026-01-01T00:00:00.000Z",
        },
        {
          role: "assistant",
          content: "The decisions are recorded.",
          timestamp: "2026-01-01T00:00:01.000Z",
        },
      ];
      await driver.spawn({
        ...agentConfig,
        providerOptions: { conversationHistory: history },
      });
      history[0]!.content = "External mutation must not replace the context";

      await driver.send(agentConfig.id, "Continue the task");
      await waitForState("idle");
      await driver.send(agentConfig.id, "Verify the result");
      await waitForState("idle");

      expect(requests).toHaveLength(2);
      for (const request of requests) {
        expect(request["system"]).toBe(agentConfig.systemPrompt);
        expect(request["model"]).toBe(agentConfig.model);
        expect(request["temperature"]).toBe(0.2);
        expect(request["max_tokens"]).toBe(512);
        expect(request["stream"]).toBe(false);
      }
      expect(requests[0]?.["messages"]).toEqual([
        {
          role: "user",
          content: "Retain the completed implementation decisions.",
        },
        { role: "assistant", content: "The decisions are recorded." },
        { role: "user", content: "Continue the task" },
      ]);
      expect(requests[1]?.["messages"]).toEqual([
        ...(requests[0]?.["messages"] as unknown[]),
        { role: "assistant", content: "A useful response" },
        { role: "user", content: "Verify the result" },
      ]);
      expect(history).toHaveLength(2);
    });

    it("rejects malformed restored history before creating a session", async () => {
      for (const history of [
        "invalid history",
        [null],
        [{ role: "system", content: "Use the system prompt field" }],
        [{ role: "user", content: { text: "not a string" } }],
      ]) {
        await expect(
          driver.spawn({
            ...agentConfig,
            providerOptions: { conversationHistory: history },
          }),
        ).rejects.toThrow("conversationHistory");
        await expect(driver.getState(agentConfig.id)).rejects.toThrow(
          "Agent not found",
        );
      }
      expect(requests).toHaveLength(0);
    });

    it("keeps every text block in output and subsequent conversation context", async () => {
      globalThis.fetch = (async (_input, init) => {
        requests.push(JSON.parse(String(init?.body)));
        return Response.json({
          content: [
            { type: "thinking", thinking: "Internal reasoning" },
            { type: "text", text: "First paragraph.\n\n" },
            { type: "text", text: "Second paragraph." },
          ],
          usage: { input_tokens: 12, output_tokens: 8 },
        });
      }) as typeof fetch;
      await driver.spawn(agentConfig);
      await driver.send(agentConfig.id, "Explain the result");
      await waitForState("idle");

      const output = await driver.getOutput(agentConfig.id);
      expect(output.map((line) => line.content).join("")).toBe(
        "First paragraph.\n\nSecond paragraph.",
      );
      await driver.send(agentConfig.id, "Continue");
      await waitForState("idle");
      expect(requests[1]?.["messages"]).toContainEqual({
        role: "assistant",
        content: "First paragraph.\n\nSecond paragraph.",
      });
      expect((await driver.getState(agentConfig.id)).tokenUsage).toEqual({
        promptTokens: 24,
        completionTokens: 16,
        totalTokens: 40,
      });
    });

    it("exposes API failure without inventing output and supports a subsequent request", async () => {
      globalThis.fetch = (async (_input, init) => {
        requests.push(JSON.parse(String(init?.body)));
        return requests.length === 1
          ? new Response("Rate limited", { status: 429 })
          : response("Recovered");
      }) as typeof fetch;
      await driver.spawn(agentConfig);
      await driver.send(agentConfig.id, "First request");
      await waitForState("error");
      expect(await driver.getOutput(agentConfig.id)).toHaveLength(0);
      expect(
        (await driver.getState(agentConfig.id)).tokenUsage.totalTokens,
      ).toBe(0);

      await driver.send(agentConfig.id, "Try again");
      await waitForState("idle");
      expect((await driver.getOutput(agentConfig.id))[0]?.content).toBe(
        "Recovered",
      );
      expect(requests[1]?.["system"]).toBe(agentConfig.systemPrompt);
      expect(requests[1]?.["messages"]).toEqual([
        { role: "user", content: "First request" },
        { role: "user", content: "Try again" },
      ]);
    });

    it("emits one incremental billable receipt per real response using the provider's model ID", async () => {
      globalThis.fetch = (async () =>
        Response.json({
          model: "claude-sonnet-4-20250514",
          content: [{ type: "text", text: "Accounted response" }],
          usage: { input_tokens: 12, output_tokens: 8 },
        })) as typeof fetch;
      await driver.spawn(agentConfig);
      const usage = watchUsage();
      await driver.send(agentConfig.id, "First request");
      await waitForState("idle");
      await driver.send(agentConfig.id, "Second request");
      await waitForState("idle");
      const events = await usage.finish();
      expect(events).toHaveLength(2);
      expect(events[0]?.eventId).not.toBe(events[1]?.eventId);
      for (const event of events) {
        expect(event).toMatchObject({
          provider: "claude",
          model: "claude-sonnet-4-20250514",
          success: true,
          usage: { promptTokens: 12, completionTokens: 8, totalTokens: 20 },
        });
      }
    });

    it("keeps simulated responses out of billable usage", async () => {
      driver = new ClaudeSDKDriver(
        { ...createDriverOptions("sdk"), stallThresholdMs: 0 },
        { apiKey: "" },
      );
      await driver.spawn(agentConfig);
      const usage = watchUsage();
      await driver.send(agentConfig.id, "A local simulation");
      await waitForState("idle");
      expect(
        (await driver.getState(agentConfig.id)).tokenUsage.totalTokens,
      ).toBe(150);
      expect(await usage.finish()).toHaveLength(0);
    });

    it("preserves disjoint cache reads and cache writes in a billable receipt", async () => {
      globalThis.fetch = (async () =>
        Response.json({
          content: [{ type: "text", text: "Cached response" }],
          usage: {
            input_tokens: 12,
            cache_read_input_tokens: 100,
            cache_creation_input_tokens: 7,
            cache_creation: {
              ephemeral_5m_input_tokens: 3,
              ephemeral_1h_input_tokens: 4,
            },
            output_tokens: 8,
          },
        })) as typeof fetch;
      await driver.spawn(agentConfig);
      const usage = watchUsage();
      await driver.send(agentConfig.id, "Read a cached prompt");
      await waitForState("idle");
      const expected = {
        promptTokens: 119,
        cachedTokens: 100,
        cacheCreationTokens: 7,
        cacheCreation1hTokens: 4,
        completionTokens: 8,
        totalTokens: 127,
      };
      expect((await driver.getState(agentConfig.id)).tokenUsage).toEqual(
        expected,
      );
      expect((await usage.finish())[0]?.usage).toEqual(expected);
    });

    it("bounds termination of a transport ignoring abort and retains late reported usage", async () => {
      let release!: (response: Response) => void;
      globalThis.fetch = (() =>
        new Promise<Response>((resolve) => {
          release = resolve;
        })) as typeof fetch;
      driver = new ClaudeSDKDriver(
        { ...createDriverOptions("sdk"), stallThresholdMs: 0 },
        {
          apiKey: "test-value",
          streaming: false,
          terminationTimeoutMs: 5,
        },
      );
      await driver.spawn(agentConfig);
      const usage = watchUsage();
      await driver.send(agentConfig.id, "Unresponsive transport");
      try {
        await expect(driver.terminate(agentConfig.id)).rejects.toThrow(
          "session retained",
        );
        expect((await driver.getState(agentConfig.id)).id).toBe(agentConfig.id);
      } finally {
        release(response("Cancelled late response"));
      }
      await driver.terminate(agentConfig.id);
      const events = await usage.finish();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        success: false,
        usage: { promptTokens: 12, completionTokens: 8, totalTokens: 20 },
      });
    });

    it("ignores late interrupted responses and preserves cancellation of the new request", async () => {
      const pending: Array<{
        signal: AbortSignal;
        resolve: (response: Response) => void;
      }> = [];
      globalThis.fetch = ((_input, init) =>
        new Promise<Response>((resolve) => {
          pending.push({ signal: init!.signal!, resolve });
        })) as typeof fetch;
      await driver.spawn(agentConfig);
      await driver.send(agentConfig.id, "Old request");
      await driver.interrupt(agentConfig.id);
      await driver.send(agentConfig.id, "Current request");
      expect(pending).toHaveLength(2);

      pending[0]!.resolve(response("Stale output"));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(await driver.getOutput(agentConfig.id)).toHaveLength(0);
      expect((await driver.getState(agentConfig.id)).activityState).toBe(
        "thinking",
      );

      await driver.interrupt(agentConfig.id);
      expect(pending[1]!.signal.aborted).toBe(true);
      pending[1]!.resolve(response("Also cancelled"));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(await driver.getOutput(agentConfig.id)).toHaveLength(0);
      expect((await driver.getState(agentConfig.id)).activityState).toBe(
        "idle",
      );
      expect(
        (await driver.getState(agentConfig.id)).tokenUsage.totalTokens,
      ).toBe(40);
    });
    describe("streaming", () => {
      const encoder = new TextEncoder();

      function frame(event: Record<string, unknown>, newline = "\n"): string {
        return `event: ${event["type"]}${newline}data: ${JSON.stringify(event)}${newline}${newline}`;
      }

      function startFrame(): string {
        return frame({
          type: "message_start",
          message: { usage: { input_tokens: 25, output_tokens: 1 } },
        });
      }

      function textFrame(text: string): string {
        return frame({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text },
        });
      }

      function streamResponse(
        body: string | Uint8Array,
        splitBytes = false,
      ): Response {
        const bytes = typeof body === "string" ? encoder.encode(body) : body;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              if (splitBytes) {
                for (let index = 0; index < bytes.length; index++) {
                  controller.enqueue(bytes.slice(index, index + 1));
                }
              } else {
                controller.enqueue(bytes);
              }
              controller.close();
            },
          }),
          { headers: { "content-type": "text/event-stream; charset=utf-8" } },
        );
      }

      async function waitForOutput(): Promise<void> {
        for (let attempt = 0; attempt < 100; attempt++) {
          if ((await driver.getOutput(agentConfig.id)).length > 0) return;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        throw new Error("Agent did not emit streamed output");
      }

      beforeEach(() => {
        driver = new ClaudeSDKDriver(
          {
            ...createDriverOptions("sdk", { driverId: "claude-stream-test" }),
            stallThresholdMs: 0,
          },
          { apiKey: "test-value" },
        );
      });

      it("emits output before completion and commits final history exactly once", async () => {
        let controller!: ReadableStreamDefaultController<Uint8Array>;
        let cancelled = false;
        globalThis.fetch = (async (_input, init) => {
          requests.push(JSON.parse(String(init?.body)));
          return new Response(
            new ReadableStream<Uint8Array>({
              start(value) {
                controller = value;
              },
              cancel() {
                cancelled = true;
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
        }) as typeof fetch;
        await driver.spawn(agentConfig);
        const usage = watchUsage();
        await driver.send(agentConfig.id, "Stream a response");
        controller.enqueue(
          encoder.encode(startFrame() + textFrame("First part")),
        );
        await waitForOutput();

        expect(requests[0]?.["stream"]).toBe(true);
        expect((await driver.getState(agentConfig.id)).activityState).toBe(
          "working",
        );
        const pending = await driver.createCheckpoint(agentConfig.id);
        expect(
          (await driver.getCheckpoint(agentConfig.id, pending.id))
            .conversationHistory,
        ).toHaveLength(1);

        controller.enqueue(
          encoder.encode(
            textFrame(" and last part") +
              frame({ type: "message_delta", usage: { output_tokens: 7 } }) +
              frame({ type: "message_delta", usage: { output_tokens: 9 } }) +
              frame({ type: "message_stop" }),
          ),
        );
        await waitForState("idle");

        expect(cancelled).toBe(true);
        expect(
          (await driver.getOutput(agentConfig.id)).map((line) => line.content),
        ).toEqual(["First part", " and last part"]);
        expect((await driver.getState(agentConfig.id)).tokenUsage).toEqual({
          promptTokens: 25,
          completionTokens: 9,
          totalTokens: 34,
        });
        const checkpoint = await driver.createCheckpoint(agentConfig.id);
        const history = (
          await driver.getCheckpoint(agentConfig.id, checkpoint.id)
        ).conversationHistory;
        expect(history).toHaveLength(2);
        expect(history[1]).toMatchObject({
          role: "assistant",
          content: "First part and last part",
          tokenUsage: {
            promptTokens: 25,
            completionTokens: 9,
            totalTokens: 34,
          },
        });
        const events = await usage.finish();
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
          success: true,
          usage: { promptTokens: 25, completionTokens: 9, totalTokens: 34 },
        });
      });

      it("decodes split UTF-8, CRLF and multiline events across multiple text blocks", async () => {
        const body =
          ": heartbeat\r\n\r\n" +
          startFrame().replaceAll("\n", "\r\n") +
          frame({ type: "ping" }, "\r") +
          frame({ type: "future_event", data: { ignored: true } }) +
          frame({
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "Hello " },
          }) +
          textFrame("🌍") +
          frame({ type: "content_block_stop", index: 0 }) +
          frame({
            type: "content_block_start",
            index: 1,
            content_block: { type: "text", text: "\n" },
          }) +
          textFrame("Café") +
          'data: {"type":"message_delta",\r\ndata: "usage":{"output_tokens":5}}\r\n\r\n' +
          frame({ type: "message_stop" }, "\r\n");
        globalThis.fetch = (async () =>
          streamResponse(body, true)) as unknown as typeof fetch;
        await driver.spawn(agentConfig);
        await driver.send(agentConfig.id, "Unicode response");
        await waitForState("idle");

        expect(
          (await driver.getOutput(agentConfig.id))
            .map((line) => line.content)
            .join(""),
        ).toBe("Hello 🌍\nCafé");
        expect((await driver.getState(agentConfig.id)).tokenUsage).toEqual({
          promptTokens: 25,
          completionTokens: 5,
          totalTokens: 30,
        });
      });

      it("retains cache categories across output-only cumulative stream deltas", async () => {
        globalThis.fetch = (async () =>
          streamResponse(
            frame({
              type: "message_start",
              message: {
                usage: {
                  input_tokens: 25,
                  cache_read_input_tokens: 100,
                  cache_creation_input_tokens: 5,
                  cache_creation: {
                    ephemeral_5m_input_tokens: 2,
                    ephemeral_1h_input_tokens: 3,
                  },
                  output_tokens: 1,
                },
              },
            }) +
              frame({ type: "message_delta", usage: { output_tokens: 7 } }) +
              frame({ type: "message_delta", usage: { output_tokens: 9 } }) +
              frame({ type: "message_stop" }),
          )) as typeof fetch;
        await driver.spawn(agentConfig);
        const usage = watchUsage();
        await driver.send(agentConfig.id, "Cached stream");
        await waitForState("idle");
        const events = await usage.finish();
        expect(events).toHaveLength(1);
        expect(events[0]?.usage).toEqual({
          promptTokens: 130,
          cachedTokens: 100,
          cacheCreationTokens: 5,
          cacheCreation1hTokens: 3,
          completionTokens: 9,
          totalTokens: 139,
        });
      });

      for (const [name, ending] of [
        [
          "provider error",
          frame({
            type: "error",
            error: { type: "overloaded_error", message: "Overloaded" },
          }),
        ],
        ["premature EOF", ""],
        ["malformed JSON", "data: {not-json}\n\n"],
        ["unterminated terminal event", 'data: {"type":"message_stop"}'],
      ]) {
        it(`reports ${name} without recording a completed assistant turn`, async () => {
          globalThis.fetch = (async () =>
            streamResponse(
              startFrame() + textFrame("Partial output") + ending,
            )) as unknown as typeof fetch;
          await driver.spawn(agentConfig);
          const usage = watchUsage();
          await driver.send(agentConfig.id, "A request");
          await waitForState("error");

          expect((await driver.getOutput(agentConfig.id))[0]?.content).toBe(
            "Partial output",
          );
          const checkpoint = await driver.createCheckpoint(agentConfig.id);
          expect(
            (await driver.getCheckpoint(agentConfig.id, checkpoint.id))
              .conversationHistory,
          ).toHaveLength(1);
          const events = await usage.finish();
          expect(events).toHaveLength(1);
          expect(events[0]).toMatchObject({
            success: false,
            usage: { promptTokens: 25, completionTokens: 1, totalTokens: 26 },
          });
        });
      }

      it("interrupts a stalled stream reader and allows the next request", async () => {
        let cancelled = false;
        globalThis.fetch = (async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  encoder.encode(startFrame() + textFrame("Partial output")),
                );
              },
              cancel() {
                cancelled = true;
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          )) as unknown as typeof fetch;
        await driver.spawn(agentConfig);
        const usage = watchUsage();
        await driver.send(agentConfig.id, "A request");
        await waitForOutput();
        await driver.interrupt(agentConfig.id);
        expect(cancelled).toBe(true);

        globalThis.fetch = (async () =>
          streamResponse(
            startFrame() +
              textFrame("New response") +
              frame({ type: "message_stop" }),
          )) as unknown as typeof fetch;
        await driver.send(agentConfig.id, "New request");
        await waitForState("idle");
        const checkpoint = await driver.createCheckpoint(agentConfig.id);
        const history = (
          await driver.getCheckpoint(agentConfig.id, checkpoint.id)
        ).conversationHistory;
        expect(history).toHaveLength(3);
        expect(history[2]).toMatchObject({
          role: "assistant",
          content: "New response",
        });
        const events = await usage.finish();
        expect(events).toHaveLength(2);
        expect(events.map((event) => event.success)).toEqual([false, true]);
        expect(events.map((event) => event.usage.totalTokens)).toEqual([
          26, 26,
        ]);
      });

      it("settles reported partial usage before termination removes subscribers", async () => {
        globalThis.fetch = (async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  encoder.encode(startFrame() + textFrame("Partial")),
                );
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          )) as typeof fetch;
        await driver.spawn(agentConfig);
        const usage = watchUsage();
        await driver.send(agentConfig.id, "Cancel an active request");
        await waitForOutput();
        await driver.terminate(agentConfig.id);
        const events = await usage.finish();
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
          success: false,
          usage: { promptTokens: 25, completionTokens: 1, totalTokens: 26 },
        });
      });

      it("rejects oversized unfinished events and releases the response reader", async () => {
        let cancelled = false;
        globalThis.fetch = (async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  encoder.encode(`data: ${"x".repeat(1024 * 1024)}`),
                );
              },
              cancel() {
                cancelled = true;
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          )) as unknown as typeof fetch;
        await driver.spawn(agentConfig);
        await driver.send(agentConfig.id, "A request");
        await waitForState("error");
        expect(cancelled).toBe(true);
        expect(await driver.getOutput(agentConfig.id)).toHaveLength(0);
      });

      it("rejects invalid UTF-8 without adding replacement characters to output", async () => {
        const prefix = encoder.encode(startFrame());
        const bytes = new Uint8Array(prefix.length + 1);
        bytes.set(prefix);
        bytes[prefix.length] = 0xff;
        globalThis.fetch = (async () =>
          streamResponse(bytes)) as unknown as typeof fetch;
        await driver.spawn(agentConfig);
        await driver.send(agentConfig.id, "A request");
        await waitForState("error");
        expect(await driver.getOutput(agentConfig.id)).toHaveLength(0);
      });

      it("fails clearly when a streaming request receives a non-stream response", async () => {
        globalThis.fetch = (async () => response()) as unknown as typeof fetch;
        await driver.spawn(agentConfig);
        await driver.send(agentConfig.id, "A request");
        await waitForState("error");
        expect(await driver.getOutput(agentConfig.id)).toHaveLength(0);
      });

      it("bounds total response text even when each event is small enough", async () => {
        let cancelled = false;
        let chunks = 0;
        globalThis.fetch = (async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                controller.enqueue(
                  encoder.encode(
                    chunks++ === 0
                      ? startFrame()
                      : textFrame("x".repeat(512 * 1024)),
                  ),
                );
              },
              cancel() {
                cancelled = true;
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          )) as unknown as typeof fetch;
        await driver.spawn(agentConfig);
        await driver.send(agentConfig.id, "A request");
        await waitForState("error");
        expect(cancelled).toBe(true);
        expect(
          (await driver.getOutput(agentConfig.id)).reduce(
            (length, line) => length + line.content.length,
            0,
          ),
        ).toBe(16 * 1024 * 1024);
      });
    });
  });

  it("should accumulate token usage correctly", async () => {
    const config = createDriverOptions("sdk", { driverId: "test-claude" });
    const driver = new ClaudeSDKDriver(config, { apiKey: "" });

    // Spawn agent
    const agentConfig: AgentConfig = {
      id: "agent-1",
      provider: "claude",
      model: "claude-3-sonnet",
      workingDirectory: "/tmp",
    };
    await driver.spawn(agentConfig);

    // Initial state
    let state = await driver.getState("agent-1");
    expect(state.tokenUsage.totalTokens).toBe(0);

    // Send message 1
    await driver.send("agent-1", "Hello");

    // Wait for processing to complete (state back to idle)
    // processRequest has a 100ms delay
    await new Promise((resolve) => setTimeout(resolve, 200));

    state = await driver.getState("agent-1");
    // ClaudeSDKDriver simulates usage: 100 prompt, 50 completion, 150 total
    expect(state.tokenUsage.promptTokens).toBe(100);
    expect(state.tokenUsage.completionTokens).toBe(50);
    expect(state.tokenUsage.totalTokens).toBe(150);

    // Send message 2
    await driver.send("agent-1", "Another message");

    // Wait for processing
    await new Promise((resolve) => setTimeout(resolve, 200));

    state = await driver.getState("agent-1");
    // Should be accumulated: 100+100=200 prompt, 50+50=100 completion, 150+150=300 total
    expect(state.tokenUsage.promptTokens).toBe(200);
    expect(state.tokenUsage.completionTokens).toBe(100);
    expect(state.tokenUsage.totalTokens).toBe(300);
  });

  it("should prune conversation history when it exceeds maxHistoryMessages", async () => {
    // Create driver with small history limit for testing
    const config = createDriverOptions("sdk", {
      driverId: "test-claude-prune",
    });
    const driver = new ClaudeSDKDriver(config, {
      apiKey: "",
      maxHistoryMessages: 5,
    });

    const agentConfig: AgentConfig = {
      id: "agent-prune",
      provider: "claude",
      model: "claude-3-sonnet",
      workingDirectory: "/tmp",
    };
    await driver.spawn(agentConfig);

    // Send multiple messages to exceed the limit
    // Each send adds 1 user message + 1 assistant response = 2 messages
    // With maxHistoryMessages=5, we expect pruning after 3 sends (6 messages)
    for (let i = 0; i < 4; i++) {
      await driver.send("agent-prune", `Message ${i}`);
      // Wait for processing (simulation mode has 100ms delay)
      await new Promise((resolve) => setTimeout(resolve, 200));
    }

    // After 4 sends: 8 messages total, but should be pruned to 5
    // We can verify by checking that checkpointing captures the right length
    const checkpoint = await driver.createCheckpoint("agent-prune", "test");
    expect(checkpoint).toBeDefined();

    // Verify the checkpoint was created (indicates history is working)
    const checkpoints = await driver.listCheckpoints("agent-prune");
    expect(checkpoints.length).toBe(1);

    // Get the full checkpoint to verify history length
    const fullCheckpoint = await driver.getCheckpoint(
      "agent-prune",
      checkpoint.id,
    );
    // Should be exactly maxHistoryMessages (5) due to pruning
    expect(fullCheckpoint.conversationHistory).toBeDefined();
    expect((fullCheckpoint.conversationHistory as unknown[]).length).toBe(5);
  });

  it("should preserve the first message when pruning", async () => {
    const config = createDriverOptions("sdk", {
      driverId: "test-claude-first-msg",
    });
    const driver = new ClaudeSDKDriver(config, {
      apiKey: "",
      maxHistoryMessages: 3,
    });

    const agentConfig: AgentConfig = {
      id: "agent-first-msg",
      provider: "claude",
      model: "claude-3-sonnet",
      workingDirectory: "/tmp",
    };
    await driver.spawn(agentConfig);

    // Send enough messages to trigger pruning multiple times
    for (let i = 0; i < 5; i++) {
      await driver.send("agent-first-msg", `Message ${i}`);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }

    // Create checkpoint to inspect history
    const checkpoint = await driver.createCheckpoint("agent-first-msg", "test");
    const fullCheckpoint = await driver.getCheckpoint(
      "agent-first-msg",
      checkpoint.id,
    );

    const history = fullCheckpoint.conversationHistory as Array<{
      content: string;
      role: string;
    }>;
    expect(history.length).toBe(3);

    // First message should be the original "Message 0" (user message preserved)
    const firstMsg = history[0];
    expect(firstMsg).toBeDefined();
    if (!firstMsg) {
      throw new Error("Expected first history message to be present");
    }
    expect(firstMsg.content).toBe("Message 0");
    expect(firstMsg.role).toBe("user");
  });

  it("should not prune when history is under the limit", async () => {
    const config = createDriverOptions("sdk", {
      driverId: "test-claude-no-prune",
    });
    const driver = new ClaudeSDKDriver(config, {
      apiKey: "",
      maxHistoryMessages: 100, // Default, high limit
    });

    const agentConfig: AgentConfig = {
      id: "agent-no-prune",
      provider: "claude",
      model: "claude-3-sonnet",
      workingDirectory: "/tmp",
    };
    await driver.spawn(agentConfig);

    // Send just a few messages
    for (let i = 0; i < 3; i++) {
      await driver.send("agent-no-prune", `Message ${i}`);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }

    // Create checkpoint to inspect history
    const checkpoint = await driver.createCheckpoint("agent-no-prune", "test");
    const fullCheckpoint = await driver.getCheckpoint(
      "agent-no-prune",
      checkpoint.id,
    );

    const history = fullCheckpoint.conversationHistory as unknown[];
    // 3 sends = 6 messages (3 user + 3 assistant), no pruning
    expect(history.length).toBe(6);
  });

  it("should not prune when history is exactly at the limit", async () => {
    const config = createDriverOptions("sdk", {
      driverId: "test-claude-at-limit",
    });
    const driver = new ClaudeSDKDriver(config, {
      apiKey: "",
      maxHistoryMessages: 6, // Exactly 3 sends = 6 messages
    });

    const agentConfig: AgentConfig = {
      id: "agent-at-limit",
      provider: "claude",
      model: "claude-3-sonnet",
      workingDirectory: "/tmp",
    };
    await driver.spawn(agentConfig);

    // Send exactly enough messages to reach the limit (3 sends = 6 messages)
    for (let i = 0; i < 3; i++) {
      await driver.send("agent-at-limit", `Message ${i}`);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }

    const checkpoint = await driver.createCheckpoint("agent-at-limit", "test");
    const fullCheckpoint = await driver.getCheckpoint(
      "agent-at-limit",
      checkpoint.id,
    );

    const history = fullCheckpoint.conversationHistory as unknown[];
    // Exactly at limit - no pruning should occur
    expect(history.length).toBe(6);
  });

  it("should isolate pruning between multiple sessions", async () => {
    const config = createDriverOptions("sdk", {
      driverId: "test-claude-multi-session",
    });
    const driver = new ClaudeSDKDriver(config, {
      apiKey: "",
      maxHistoryMessages: 4,
    });

    // Spawn two agents (separate sessions)
    const agentConfig1: AgentConfig = {
      id: "agent-session-1",
      provider: "claude",
      model: "claude-3-sonnet",
      workingDirectory: "/tmp",
    };
    const agentConfig2: AgentConfig = {
      id: "agent-session-2",
      provider: "claude",
      model: "claude-3-sonnet",
      workingDirectory: "/tmp",
    };
    await driver.spawn(agentConfig1);
    await driver.spawn(agentConfig2);

    // Send messages to session 1 to trigger pruning (3 sends = 6 messages > 4 limit)
    for (let i = 0; i < 3; i++) {
      await driver.send("agent-session-1", `Session1 Message ${i}`);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }

    // Send only 1 message to session 2 (2 messages < 4 limit, no pruning)
    await driver.send("agent-session-2", "Session2 Message 0");
    await new Promise((resolve) => setTimeout(resolve, 200));

    // Check session 1 - should be pruned to 4 messages
    const checkpoint1 = await driver.createCheckpoint(
      "agent-session-1",
      "test",
    );
    const fullCheckpoint1 = await driver.getCheckpoint(
      "agent-session-1",
      checkpoint1.id,
    );
    const history1 = fullCheckpoint1.conversationHistory as unknown[];
    expect(history1.length).toBe(4);

    // Check session 2 - should still have 2 messages (no pruning)
    const checkpoint2 = await driver.createCheckpoint(
      "agent-session-2",
      "test",
    );
    const fullCheckpoint2 = await driver.getCheckpoint(
      "agent-session-2",
      checkpoint2.id,
    );
    const history2 = fullCheckpoint2.conversationHistory as unknown[];
    expect(history2.length).toBe(2);
  });

  it("should handle agent with initial conversation history from providerOptions", async () => {
    const config = createDriverOptions("sdk", {
      driverId: "test-claude-initial-history",
    });
    const driver = new ClaudeSDKDriver(config, {
      apiKey: "",
      maxHistoryMessages: 5,
    });

    // Spawn with pre-existing conversation history
    const agentConfig: AgentConfig = {
      id: "agent-initial-history",
      provider: "claude",
      model: "claude-3-sonnet",
      workingDirectory: "/tmp",
      providerOptions: {
        conversationHistory: [
          { role: "user", content: "Initial message", timestamp: new Date() },
          {
            role: "assistant",
            content: "Initial response",
            timestamp: new Date(),
          },
        ],
      },
    };
    await driver.spawn(agentConfig);

    // Send more messages to trigger pruning (2 initial + 4 new = 6 > 5)
    for (let i = 0; i < 2; i++) {
      await driver.send("agent-initial-history", `New message ${i}`);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }

    const checkpoint = await driver.createCheckpoint(
      "agent-initial-history",
      "test",
    );
    const fullCheckpoint = await driver.getCheckpoint(
      "agent-initial-history",
      checkpoint.id,
    );
    const history = fullCheckpoint.conversationHistory as Array<{
      content: string;
    }>;

    // Should be pruned to 5 messages
    expect(history.length).toBe(5);
    // First message should be the initial "Initial message"
    const firstMsg = history[0];
    expect(firstMsg).toBeDefined();
    if (!firstMsg) {
      throw new Error("Expected first history message to be present");
    }
    expect(firstMsg.content).toBe("Initial message");
  });
});
