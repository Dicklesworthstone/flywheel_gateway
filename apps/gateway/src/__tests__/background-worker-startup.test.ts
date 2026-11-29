import { expect, test } from "bun:test";
import { resolve } from "node:path";

test("gateway startup executes queued context jobs through the public API", async () => {
  const root = resolve(import.meta.dir, "../../../..");
  const listener = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("port reservation"),
  });
  const port = listener.port;
  await listener.stop(true);

  const child = Bun.spawn([process.execPath, "apps/gateway/src/server.ts"], {
    cwd: root,
    env: {
      ...process.env,
      NODE_ENV: "test",
      DB_FILE_NAME: ":memory:",
      HOST: "127.0.0.1",
      PORT: String(port),
      NTM_ENABLED: "false",
      OTEL_ENABLED: "false",
      GATEWAY_ADMIN_KEY: "startup-worker-test-key",
      JWT_SECRET: "",
      LOG_LEVEL: "error",
    },
    stdout: "ignore",
    stderr: "pipe",
  });
  const stderr = new Response(child.stderr).text();
  const base = `http://127.0.0.1:${port}`;
  const headers = {
    Authorization: "Bearer startup-worker-test-key",
    "Content-Type": "application/json",
  };

  try {
    const deadline = Date.now() + 15_000;
    let ready = false;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(`Gateway exited during startup: ${await stderr}`);
      }
      try {
        ready = (await fetch(`${base}/health`)).ok;
      } catch {
        // Wait for the actual server entry point to finish initialization.
      }
      if (ready) break;
      await Bun.sleep(25);
    }
    expect(ready).toBe(true);

    const created = await fetch(`${base}/jobs`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "context_build",
        input: {
          files: [resolve(root, "README.md")],
          format: "markdown",
        },
      }),
    });
    expect(created.status).toBe(201);
    const { data: job } = (await created.json()) as {
      data: { id: string };
    };

    let status = "pending";
    while (Date.now() < deadline && status !== "completed") {
      const response = await fetch(`${base}/jobs/${job.id}`, { headers });
      const { data } = (await response.json()) as {
        data: { status: string; error?: unknown };
      };
      status = data.status;
      if (status === "failed") {
        throw new Error(`Context job failed: ${JSON.stringify(data.error)}`);
      }
      if (status !== "completed") await Bun.sleep(25);
    }
    expect(status).toBe("completed");

    const response = await fetch(`${base}/jobs/${job.id}/output`, { headers });
    expect(response.status).toBe(200);
    const { data } = (await response.json()) as {
      data: { output: { context: string; filesIncluded: number } };
    };
    expect(data.output.filesIncluded).toBe(1);
    expect(data.output.context).toContain("# Flywheel Gateway");
  } finally {
    child.kill("SIGTERM");
    await child.exited;
    await stderr;
  }
}, 20_000);
