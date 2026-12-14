import { describe, expect, it, spyOn } from "bun:test";
import { runBrCommand } from "../services/br.service";
import {
  clearBvCache,
  createBvCommandRunner,
  getBvClient,
  getBvTriage,
  runCommand,
  withBeadsProjectScope,
} from "../services/bv.service";

describe("BV service runner", () => {
  it("keeps concurrent BR/BV child environments scoped while retaining default behavior", async () => {
    const keys = [
      "BEADS_DIR",
      "BEADS_DB",
      "BD_DB",
      "BD_DATABASE",
      "BEADS_JSONL",
      "BEADS_CACHE_DIR",
    ];
    const previous = keys.map((key) => process.env[key]);
    const script = `process.stdout.write(JSON.stringify(Object.fromEntries(${JSON.stringify(keys)}.map(key => [key, process.env[key] ?? null]))))`;
    try {
      for (const key of keys) process.env[key] = `/ambient/${key}`;
      const [alpha, beta, unselected] = await Promise.all([
        withBeadsProjectScope("/selected/alpha", async () => {
          await Promise.resolve();
          return runBrCommand(process.execPath, ["-e", script], {
            cwd: process.cwd(),
          });
        }),
        withBeadsProjectScope("/selected/beta", async () => {
          await Promise.resolve();
          return runCommand(process.execPath, ["-e", script], {
            cwd: process.cwd(),
          });
        }),
        runCommand(process.execPath, ["-e", script], { cwd: process.cwd() }),
      ]);
      for (const [result, project] of [
        [alpha, "alpha"],
        [beta, "beta"],
      ] as const) {
        expect(result.exitCode).toBe(0);
        const env = JSON.parse(result.stdout);
        expect(env.BEADS_DIR).toBe(`/selected/${project}/.beads`);
        for (const key of keys.slice(1)) expect(env[key]).toBeNull();
      }
      expect(JSON.parse(unselected.stdout).BEADS_DB).toBe("/ambient/BEADS_DB");
      for (const key of keys) expect(process.env[key]).toBe(`/ambient/${key}`);
    } finally {
      keys.forEach((key, index) => {
        if (previous[index] === undefined) delete process.env[key];
        else process.env[key] = previous[index];
      });
    }
  });

  it("does not reuse unselected triage or recache data invalidated during retrieval", async () => {
    const cwd = "/beads-cache-fixture";
    let calls = 0;
    let complete: () => void = () => {};
    const pending = new Promise<void>((resolve) => {
      complete = resolve;
    });
    const request = spyOn(getBvClient(), "getTriage").mockImplementation(
      async () => {
        const call = ++calls;
        if (call === 2) await pending;
        return {
          generated_at: "2026-01-10T00:00:00Z",
          data_hash: String(call),
          triage: {},
        };
      },
    );
    clearBvCache();
    try {
      expect((await getBvTriage({ cwd })).data_hash).toBe("1");
      const selected = withBeadsProjectScope(cwd, () => getBvTriage({ cwd }));
      clearBvCache(cwd);
      complete();
      expect((await selected).data_hash).toBe("2");
      expect(
        (await withBeadsProjectScope(cwd, () => getBvTriage({ cwd })))
          .data_hash,
      ).toBe("3");
      expect(
        (await withBeadsProjectScope(cwd, () => getBvTriage({ cwd })))
          .data_hash,
      ).toBe("3");
    } finally {
      complete();
      request.mockRestore();
      clearBvCache();
    }
  });

  it("propagates non-zero exit codes", async () => {
    const runner = createBvCommandRunner(async () => ({
      stdout: "",
      stderr: "no bv",
      exitCode: 127,
    }));

    const result = await runner.run("bv", ["--robot-triage"]);
    expect(result.exitCode).toBe(127);
    expect(result.stderr).toBe("no bv");
  });

  it("returns output even when stderr is present", async () => {
    const runner = createBvCommandRunner(async () => ({
      stdout: '{"ok":true}',
      stderr: "warning",
      exitCode: 0,
    }));

    const result = await runner.run("bv", ["--robot-triage"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('{"ok":true}');
    expect(result.stderr).toBe("warning");
  });

  it("times out when process hangs", async () => {
    const originalSpawn = Bun.spawn;
    const restore = () => {
      Bun.spawn = originalSpawn;
    };

    Bun.spawn = ((args: string[], options: Record<string, unknown>) => {
      const encoder = new TextEncoder();
      const makeStream = () =>
        new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(""));
            controller.close();
          },
        });
      // Create a resolvable promise that kill() will resolve
      let resolveExited: () => void;
      const exitedPromise = new Promise<void>((resolve) => {
        resolveExited = resolve;
      });
      const proc = {
        stdout: makeStream(),
        stderr: makeStream(),
        exited: exitedPromise,
        exitCode: null,
        kill: () => {
          // When killed, resolve the exited promise after a tick
          setTimeout(() => resolveExited(), 0);
        },
      } as unknown as ReturnType<typeof Bun.spawn>;
      void options;
      void args;
      return proc;
    }) as typeof Bun.spawn;

    try {
      const result = await runCommand("bv", ["--robot-triage"], {
        timeoutMs: 10,
      });
      expect(result.exitCode).toBe(-1);
    } finally {
      restore();
    }
  });
});
