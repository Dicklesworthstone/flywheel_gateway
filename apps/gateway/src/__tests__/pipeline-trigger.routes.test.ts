import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { authMiddleware } from "../middleware/auth";
import type { CreatePipelineInput } from "../models/pipeline";
import { pipelines } from "../routes/pipelines";
import {
  clearAll,
  createPipeline,
  getPipeline,
  listRuns,
} from "../services/pipeline.service";

const app = new Hono().route("/pipelines", pipelines);
beforeEach(clearAll);
afterEach(clearAll);

function input(): CreatePipelineInput {
  return {
    name: "Webhook workflow",
    trigger: {
      type: "webhook",
      config: {
        type: "webhook",
        config: {
          secret: "trigger-test-secret",
          expectedHeaders: { "X-Source": "trusted-source" },
          payloadMapping: { taskTitle: "$.task.title" },
        },
      },
    },
    steps: [
      {
        id: "mark",
        name: "Mark delivery",
        type: "transform",
        config: {
          type: "transform",
          config: {
            operations: [{ op: "set", path: "delivered", value: true }],
            outputVariable: "result",
          },
        },
      },
    ],
  };
}

function deliver(
  id: string,
  options: {
    headers?: Record<string, string>;
    payload?: unknown;
    target?: Hono;
  } = {},
) {
  return (options.target ?? app).request(`/pipelines/${id}/trigger/webhook`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Pipeline-Delivery-Id": "event-1",
      "X-Pipeline-Webhook-Token": "trigger-test-secret",
      "X-Source": "trusted-source",
      ...options.headers,
    },
    body: JSON.stringify(
      options.payload ?? { task: { title: "Review changes" } },
    ),
  });
}

describe("pipeline webhook HTTP admission", () => {
  test("concurrent retries return the original run, with explicit replay status", async () => {
    const pipeline = createPipeline(input());
    const responses = await Promise.all([
      deliver(pipeline.id),
      deliver(pipeline.id),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([
      200, 201,
    ]);
    const bodies = await Promise.all(
      responses.map((response) => response.json()),
    );
    expect(bodies[0].data.id).toBe(bodies[1].data.id);
    expect(
      bodies.map((body) => body.data.triggerDelivery.duplicate).sort(),
    ).toEqual([false, true]);
    expect(bodies[0].data.context.taskTitle).toBe("Review changes");
    expect(listRuns(pipeline.id).total).toBe(1);
    expect(
      (
        await deliver(pipeline.id, {
          payload: { task: { title: "Different" } },
        })
      ).status,
    ).toBe(409);
    expect(listRuns(pipeline.id).total).toBe(1);
  });

  test("bad credentials, delivery IDs and payloads never start a run", async () => {
    const pipeline = createPipeline(input());
    expect(
      (
        await deliver(pipeline.id, {
          headers: { "X-Pipeline-Delivery-Id": " " },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await deliver(pipeline.id, {
          headers: { "X-Pipeline-Webhook-Token": "wrong" },
        })
      ).status,
    ).toBe(403);
    expect(
      (await deliver(pipeline.id, { headers: { "X-Source": "untrusted" } }))
        .status,
    ).toBe(403);
    expect((await deliver(pipeline.id, { payload: {} })).status).toBe(400);
    expect(
      (
        await app.request(`/pipelines/${pipeline.id}/trigger/webhook`, {
          method: "POST",
          headers: { "X-Pipeline-Delivery-Id": "event-1" },
          body: "{",
        })
      ).status,
    ).toBe(400);
    expect(listRuns(pipeline.id).total).toBe(0);
    expect((await deliver("unknown")).status).toBe(404);
  });

  test("gateway authentication is required in addition to the webhook secret", async () => {
    const previous = process.env["GATEWAY_ADMIN_KEY"];
    process.env["GATEWAY_ADMIN_KEY"] = "webhook-route-test-admin";
    try {
      const target = new Hono();
      target.use("*", authMiddleware());
      target.route("/pipelines", pipelines);
      const pipeline = createPipeline(input());
      expect((await deliver(pipeline.id, { target })).status).toBe(401);
      expect(listRuns(pipeline.id).total).toBe(0);
      expect(
        (
          await deliver(pipeline.id, {
            target,
            headers: { Authorization: "Bearer webhook-route-test-admin" },
          })
        ).status,
      ).toBe(201);
    } finally {
      if (previous === undefined) delete process.env["GATEWAY_ADMIN_KEY"];
      else process.env["GATEWAY_ADMIN_KEY"] = previous;
    }
  });

  test("redacted credentials survive version-checked editing", async () => {
    const create = await app.request("/pipelines", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input()),
    });
    expect(create.status).toBe(201);
    const initial = (await create.json()).data;
    expect(initial.trigger.config.config.secret).toBeUndefined();
    expect(initial.trigger.config.config.expectedHeaders).toBeUndefined();
    expect(initial.trigger.config.config.secretConfigured).toBe(true);
    expect(initial.trigger.config.config.expectedHeadersConfigured).toBe(true);
    const edit = (name: string) =>
      app.request(`/pipelines/${initial.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          expectedVersion: initial.version,
          trigger: initial.trigger,
          steps: initial.steps,
        }),
      });
    expect((await edit("New version")).status).toBe(200);
    expect((await edit("Stale overwrite")).status).toBe(409);
    expect(getPipeline(initial.id)?.name).toBe("New version");
    expect((await deliver(initial.id)).status).toBe(201);
    const serialized = JSON.stringify(
      await (await app.request("/pipelines")).json(),
    );
    expect(serialized).not.toContain("trigger-test-secret");
    expect(serialized).not.toContain("trusted-source");
  });

  test("disabled drafts and invalid definitions are handled before execution", async () => {
    const disabled = await app.request("/pipelines", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...input(), enabled: false }),
    });
    expect(disabled.status).toBe(201);
    const draft = (await disabled.json()).data;
    expect(draft.enabled).toBe(false);
    expect((await deliver(draft.id)).status).toBe(409);
    expect(listRuns(draft.id).total).toBe(0);

    const step = input().steps[0]!;
    for (const steps of [
      [step, step],
      [{ ...step, dependsOn: ["missing"] }],
      [{ ...step, type: "script" }],
      [
        {
          id: "cycle",
          name: "Cycle",
          type: "parallel",
          config: { type: "parallel", config: { steps: ["cycle"] } },
        },
      ],
    ]) {
      const response = await app.request(`/pipelines/${draft.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          expectedVersion: draft.version,
          name: "Invalid edit",
          steps,
        }),
      });
      expect(response.status).toBe(400);
    }
    expect(getPipeline(draft.id)?.version).toBe(1);
    expect(getPipeline(draft.id)?.name).toBe("Webhook workflow");
  });
});
