import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("initializes an empty agent database without selecting a backend", async () => {
  // A separate process keeps the real empty database and driver registry
  // isolated from the agent sessions used by other gateway tests.
  const agentModuleUrl = new URL("../services/agent.ts", import.meta.url).href;
  const child = Bun.spawn(
    [
      process.execPath,
      "--eval",
      `
        import { DriverRegistry, setDriverRegistry } from "@flywheel/agent-drivers";
        const { initializeAgentService } = await import(${JSON.stringify(agentModuleUrl)});
        const registry = new DriverRegistry();
        registry.selectDriver = async () => {
          throw new Error("Empty database initialization attempted to select a backend");
        };
        setDriverRegistry(registry);
        await initializeAgentService();
        console.log("initialized");
      `,
    ],
    {
      cwd: fileURLToPath(new URL("../../../../", import.meta.url)),
      env: {
        ...process.env,
        DB_FILE_NAME: ":memory:",
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );

  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);

  expect(stderr).toBe("");
  expect(exitCode).toBe(0);
  expect(stdout).toBe("initialized\n");
});
