/**
 * DCG CLI contract and execution-boundary regressions.
 *
 * Fixtures follow destructive_command_guard's versioned TestOutput (v1),
 * trace JSON (v4), and scan-results schema (v1), rather than gateway DTOs.
 */

import { beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  DCGCommandError,
  DCGNotAvailableError,
  DCGPackNotFoundError,
  explainCommand,
  getPackInfo,
  getPacksCached,
  invalidatePacksCache,
  listPacks,
  preValidateCommand,
  scanContent,
  scanFile,
  testCommand,
  validateAgentScript,
} from "../services/dcg-cli.service";

function createMockSpawn(stdout: string, exitCode = 0, stderr = "") {
  return {
    stdout: new Response(stdout).body,
    stderr: new Response(stderr).body,
    exited: Promise.resolve(exitCode),
    exitCode,
    signalCode: null,
    kill: mock(() => {}),
  };
}

function testOutput(command: string, decision = "allow") {
  return { schema_version: 1, command, decision, dcg_version: "0.5.0", robot_mode: false };
}

function scanOutput(findings: Record<string, unknown>[] = []) {
  return {
    schema_version: 1,
    summary: {
      files_scanned: 1,
      files_skipped: 0,
      commands_extracted: Math.max(1, findings.length),
      findings_total: findings.length,
      decisions: {
        allow: 0,
        warn: findings.filter((finding) => finding["decision"] === "warn").length,
        deny: findings.filter((finding) => finding["decision"] === "deny").length,
      },
      severities: {
        info: findings.filter((finding) => finding["severity"] === "info").length,
        warning: findings.filter((finding) => finding["severity"] === "warning").length,
        error: findings.filter((finding) => finding["severity"] === "error").length,
      },
      max_findings_reached: false,
    },
    findings,
  };
}

const deniedFinding = {
  file: "/tmp/test.sh",
  line: 2,
  col: 3,
  extractor_id: "shell.script",
  extracted_command: "git reset --hard",
  decision: "deny",
  severity: "error",
  rule_id: "core.git:reset-hard",
  reason: "Discards uncommitted changes",
};

async function withDcg(
  output: unknown,
  exitCode: number,
  check: () => Promise<void>,
): Promise<void> {
  const spawnSpy = spyOn(Bun, "spawn").mockImplementation((args) => {
    const fixture = typeof output === "function"
      ? (output as (args: readonly string[]) => unknown)(args as string[])
      : output;
    return createMockSpawn(
      typeof fixture === "string" ? fixture : (JSON.stringify(fixture) ?? ""),
      exitCode,
    ) as ReturnType<typeof Bun.spawn>;
  });
  try {
    await check();
  } finally {
    spawnSpy.mockRestore();
  }
}

describe("DCG CLI Service", () => {
  beforeEach(() => {
    invalidatePacksCache();
  });

  describe("explainCommand", () => {
    test("uses the documented JSON flag and keeps the command one positional argument", async () => {
      const command = "--config attacker.toml";
      const spawnSpy = spyOn(Bun, "spawn").mockReturnValue(
        createMockSpawn(JSON.stringify({
          schema_version: 4, command, decision: "allow", outcome: "allow",
        })) as ReturnType<typeof Bun.spawn>,
      );
      try {
        expect((await explainCommand(command)).wouldBlock).toBe(false);
        expect(spawnSpy).toHaveBeenCalledWith(
          ["dcg", "explain", "--format", "json", "--", command],
          expect.objectContaining({ stdin: "ignore", stdout: "pipe", stderr: "pipe" }),
        );
      } finally {
        spawnSpy.mockRestore();
      }
    });

    test("normalizes an actual deny trace which exits zero", async () => {
      const command = "git reset --hard";
      await withDcg({
        schema_version: 4, command, decision: "deny", mode: "deny", outcome: "deny",
        match: {
          pack_id: "core.git", rule_id: "core.git:reset-hard",
          pattern_name: "reset-hard", severity: "critical",
          reason: "Discards uncommitted changes",
        },
        suggestions: [{ command: "git diff" }, { url: "https://git-scm.com/docs/git-reset" }],
      }, 0, async () => {
        const result = await explainCommand(command);
        expect(result.wouldBlock).toBe(true);
        expect(result.matchedRules[0]?.ruleId).toBe("core.git:reset-hard");
        expect(result.safeAlternatives).toEqual(["git diff"]);
        expect(result.documentation).toBe("https://git-scm.com/docs/git-reset");
      });
    });

    test("uses the effective warning policy rather than the matched deny", async () => {
      await withDcg({
        schema_version: 4, command: "git reset --hard",
        decision: "deny", mode: "warn", outcome: "warn",
      }, 0, async () => {
        expect((await explainCommand("git reset --hard")).wouldBlock).toBe(false);
      });
    });

    test("never explains an unavailable guard as a safe command", async () => {
      const spawnSpy = spyOn(Bun, "spawn").mockImplementation(() => {
        throw new Error("ENOENT");
      });
      try {
        await expect(explainCommand("git status")).rejects.toThrow(DCGNotAvailableError);
      } finally {
        spawnSpy.mockRestore();
      }
    });

    test("rejects contradictory and unknown explanation outcomes", async () => {
      for (const outcome of ["allow", "future"]) {
        await withDcg({
          schema_version: 4, command: "git reset --hard",
          decision: "deny", mode: "deny", outcome,
        }, 0, async () => {
          await expect(explainCommand("git reset --hard")).rejects.toThrow(DCGCommandError);
        });
      }
    });
  });

  describe("testCommand", () => {
    test("normalizes real allow and allowlist decisions", async () => {
      await withDcg({
        ...testOutput("git status"),
        allowlist: { layer: "project", reason: "Reviewed repository command" },
      }, 0, async () => {
        const result = await testCommand("git status");
        expect(result.blocked).toBe(false);
        expect(result.allowlisted).toBe(true);
        expect(result.allowlistReason).toBe("Reviewed repository command");
      });
    });

    test("maps rule identifiers and severity from a real deny response", async () => {
      await withDcg({
        ...testOutput("git reset --hard", "deny"),
        pack_id: "core.git", rule_id: "core.git:reset-hard",
        severity: "critical", reason: "Discards uncommitted changes",
      }, 1, async () => {
        const result = await testCommand("git reset --hard");
        expect(result.blocked).toBe(true);
        expect(result.matchedRule).toEqual({
          pack: "core.git", ruleId: "core.git:reset-hard",
          severity: "critical", reason: "Discards uncommitted changes",
        });
      });
    });

    test("deny, ask, and indeterminate never allow without matched-rule metadata", async () => {
      for (const decision of ["deny", "ask", "indeterminate"]) {
        await withDcg(testOutput("candidate", decision), 1, async () => {
          const result = await testCommand("candidate");
          expect(result.blocked).toBe(true);
          expect(result.matchedRule).toBeUndefined();
          expect((await preValidateCommand("agent-1", "candidate")).allowed).toBe(false);
        });
      }
    });

    test("respects explicit nonblocking warn and log policies", async () => {
      for (const decision of ["warn", "log"]) {
        await withDcg(testOutput("candidate", decision), 0, async () => {
          expect((await testCommand("candidate")).blocked).toBe(false);
        });
      }
    });

    test("rejects malformed, unsupported, and mismatched responses", async () => {
      const responses = [
        "", "{", "null", "[]", "{}",
        { ...testOutput("candidate"), schema_version: 99 },
        testOutput("candidate", "future"),
        testOutput("different command"),
        { command: "candidate", blocked: false, allowlisted: false },
      ];
      for (const response of responses) {
        await withDcg(response, 0, async () => {
          await expect(testCommand("candidate")).rejects.toThrow(DCGCommandError);
          expect((await preValidateCommand("agent-1", "candidate")).allowed).toBe(false);
        });
      }
    });

    test("rejects exit failures even when stdout claims allow", async () => {
      for (const exitCode of [1, 2, 127, 137]) {
        await withDcg(testOutput("candidate"), exitCode, async () => {
          await expect(testCommand("candidate")).rejects.toThrow(DCGCommandError);
        });
      }
    });

    test("rejects a deny that incorrectly exits zero", async () => {
      await withDcg(testOutput("candidate", "deny"), 0, async () => {
        await expect(testCommand("candidate")).rejects.toThrow(DCGCommandError);
      });
    });

    test("withholds execution when dcg cannot be started", async () => {
      const spawnSpy = spyOn(Bun, "spawn").mockImplementation(() => {
        throw new Error("ENOENT");
      });
      try {
        await expect(testCommand("candidate")).rejects.toThrow(DCGNotAvailableError);
        const result = await preValidateCommand("agent-1", "candidate");
        expect(result.allowed).toBe(false);
        expect(result.warning).toContain("could not complete");
      } finally {
        spawnSpy.mockRestore();
      }
    });

    test("bounds processes and pipes that never settle", async () => {
      const proc = {
        stdout: new ReadableStream<Uint8Array>(),
        stderr: new ReadableStream<Uint8Array>(),
        exited: new Promise<number>(() => {}),
        signalCode: null,
        kill: mock(() => {}),
      };
      const spawnSpy = spyOn(Bun, "spawn").mockReturnValue(
        proc as ReturnType<typeof Bun.spawn>,
      );
      try {
        await expect(testCommand("candidate", { timeoutMs: 5 })).rejects.toThrow("timed out");
        expect(proc.kill).toHaveBeenCalledWith("SIGKILL");
      } finally {
        spawnSpy.mockRestore();
      }
    });

    test("bounds inherited pipes even after the direct child exits", async () => {
      const proc = {
        ...createMockSpawn(JSON.stringify(testOutput("candidate"))),
        stderr: new ReadableStream<Uint8Array>(),
      };
      const spawnSpy = spyOn(Bun, "spawn").mockReturnValue(
        proc as ReturnType<typeof Bun.spawn>,
      );
      try {
        await expect(testCommand("candidate", { timeoutMs: 5 })).rejects.toThrow("timed out");
      } finally {
        spawnSpy.mockRestore();
      }
    });

    test("rejects oversized output and signalled processes", async () => {
      await withDcg("x".repeat(4 * 1024 * 1024 + 1), 0, async () => {
        await expect(testCommand("candidate")).rejects.toThrow("size limit");
      });
      const proc = {
        ...createMockSpawn(JSON.stringify(testOutput("candidate"))),
        signalCode: "SIGKILL",
      };
      const spawnSpy = spyOn(Bun, "spawn").mockReturnValue(
        proc as ReturnType<typeof Bun.spawn>,
      );
      try {
        await expect(testCommand("candidate")).rejects.toThrow(DCGCommandError);
      } finally {
        spawnSpy.mockRestore();
      }
    });

    test("drains stderr concurrently so it cannot deadlock stdout", async () => {
      const bytes = new TextEncoder();
      let finishOutput: ((value: Uint8Array) => void) | undefined;
      const stdout = new ReadableStream<Uint8Array>({
        start(controller) {
          finishOutput = (value) => { controller.enqueue(value); controller.close(); };
        },
      });
      const stderr = new ReadableStream<Uint8Array>({
        pull(controller) {
          finishOutput?.(bytes.encode(JSON.stringify(testOutput("candidate"))));
          controller.enqueue(bytes.encode("diagnostic"));
          controller.close();
        },
      }, { highWaterMark: 0 });
      const spawnSpy = spyOn(Bun, "spawn").mockReturnValue({
        ...createMockSpawn(""), stdout, stderr,
      } as ReturnType<typeof Bun.spawn>);
      try {
        expect((await testCommand("candidate", { timeoutMs: 200 })).blocked).toBe(false);
      } finally {
        spawnSpy.mockRestore();
      }
    });
  });

  describe("scanFile and scanContent", () => {
    test("normalizes the actual scan schema and enforces file selection flags", async () => {
      const spawnSpy = spyOn(Bun, "spawn").mockReturnValue(
        createMockSpawn(JSON.stringify(scanOutput([deniedFinding])), 1) as ReturnType<typeof Bun.spawn>,
      );
      try {
        const result = await scanFile("/tmp/test.sh");
        expect(result.findings[0]).toEqual({
          line: 2, column: 3, command: "git reset --hard",
          ruleId: "core.git:reset-hard", severity: "high",
          reason: "Discards uncommitted changes",
        });
        expect(result.summary.high).toBe(1);
        expect(spawnSpy).toHaveBeenCalledWith(
          ["dcg", "scan", "--format", "json", "--fail-on", "error", "--paths", "/tmp/test.sh"],
          expect.any(Object),
        );
      } finally {
        spawnSpy.mockRestore();
      }
    });

    test("accepts a complete safe scan", async () => {
      await withDcg(scanOutput(), 0, async () => {
        expect((await scanFile("/tmp/test.sh")).findings).toHaveLength(0);
      });
    });

    test("never approves skipped, truncated, or inconsistent scans", async () => {
      const summaries = [
        { files_scanned: 0 },
        { files_skipped: 1 },
        { paths_skipped: [{ path: "/tmp/test.sh", reason: "path_not_found" }] },
        { max_findings_reached: true },
        { findings_total: 1 },
        { severities: { info: 0, warning: 0, error: 1 } },
        { decisions: { allow: 0, warn: 0, deny: 1 } },
        { decisions: { allow: 1, warn: 0, deny: 0 } },
      ];
      for (const summary of summaries) {
        const fixture = scanOutput();
        await withDcg({ ...fixture, summary: { ...fixture.summary, ...summary } }, 0, async () => {
          await expect(scanFile("/tmp/test.sh")).rejects.toThrow(DCGCommandError);
        });
      }
    });

    test("rejects a finding belonging to a different scan target", async () => {
      await withDcg(scanOutput([{ ...deniedFinding, file: "/tmp/other.sh" }]), 1, async () => {
        await expect(scanFile("/tmp/test.sh")).rejects.toThrow(DCGCommandError);
      });
    });

    test("preserves an inline script's extractor filename and line count", async () => {
      const spawnSpy = spyOn(Bun, "spawn").mockReturnValue(
        createMockSpawn(JSON.stringify(scanOutput())) as ReturnType<typeof Bun.spawn>,
      );
      try {
        const result = await scanContent("echo hello\necho world", "build.sh");
        expect(result.file).toBe("build.sh");
        expect(result.lineCount).toBe(2);
        const args = spawnSpy.mock.calls[0]?.[0] as string[];
        expect(args[args.length - 1]).toMatch(/flywheel-dcg-scan-[^/]+\/build\.sh$/);
      } finally {
        spawnSpy.mockRestore();
      }
    });

    test("does not approve a denied command merely because its severity is low", async () => {
      await withDcg((args: readonly string[]) => scanOutput([{
        ...deniedFinding,
        file: args[args.length - 1],
        severity: "warning",
      }]), 0, async () => {
        const result = await validateAgentScript("agent-1", "git reset --hard", "build.sh");
        expect(result.safe).toBe(false);
      });
    });

    test("rejects failed script validation instead of returning an empty safe scan", async () => {
      await withDcg("not JSON", 0, async () => {
        await expect(validateAgentScript("agent-1", "candidate", "build.sh")).rejects.toThrow(DCGCommandError);
      });
      const spawnSpy = spyOn(Bun, "spawn").mockImplementation(() => {
        throw new Error("ENOENT");
      });
      try {
        await expect(scanFile("/tmp/build.sh")).rejects.toThrow(DCGNotAvailableError);
      } finally {
        spawnSpy.mockRestore();
      }
    });
  });

  describe("listPacks", () => {
    test("returns list of available packs", async () => {
      const mockPacks = [
        {
          id: "core.git",
          name: "Git",
          description: "Git operations",
          ruleCount: 5,
          enabled: true,
          rules: [],
        },
        {
          id: "core.filesystem",
          name: "Filesystem",
          description: "FS operations",
          ruleCount: 10,
          enabled: true,
          rules: [],
        },
      ];

      const spawnSpy = spyOn(Bun, "spawn").mockReturnValue(
        createMockSpawn(JSON.stringify(mockPacks), 0) as ReturnType<
          typeof Bun.spawn
        >,
      );

      try {
        const packs = await listPacks();

        expect(packs).toHaveLength(2);
        expect(packs[0]?.id).toBe("core.git");
        expect(packs[1]?.ruleCount).toBe(10);
      } finally {
        spawnSpy.mockRestore();
      }
    });
  });

  describe("getPackInfo", () => {
    test("returns detailed pack information", async () => {
      const mockPack = {
        id: "core.git",
        name: "Git",
        description: "Git operations",
        ruleCount: 3,
        enabled: true,
        rules: [
          {
            id: "git:force-push",
            pattern: "git push --force",
            severity: "critical",
            description: "Force push",
          },
          {
            id: "git:hard-reset",
            pattern: "git reset --hard",
            severity: "high",
            description: "Hard reset",
          },
        ],
      };

      const spawnSpy = spyOn(Bun, "spawn").mockReturnValue(
        createMockSpawn(JSON.stringify(mockPack), 0) as ReturnType<
          typeof Bun.spawn
        >,
      );

      try {
        const pack = await getPackInfo("core.git");

        expect(pack.id).toBe("core.git");
        expect(pack.rules).toHaveLength(2);
        expect(pack.rules[0]?.severity).toBe("critical");
      } finally {
        spawnSpy.mockRestore();
      }
    });

    test("throws DCGPackNotFoundError for unknown pack", async () => {
      const spawnSpy = spyOn(Bun, "spawn").mockReturnValue(
        createMockSpawn("", 1, "pack not found") as ReturnType<
          typeof Bun.spawn
        >,
      );

      try {
        await expect(getPackInfo("nonexistent.pack")).rejects.toThrow(
          DCGPackNotFoundError,
        );
      } finally {
        spawnSpy.mockRestore();
      }
    });
  });

  describe("getPacksCached", () => {
    test("caches pack list", async () => {
      const mockPacks = [
        {
          id: "core.git",
          name: "Git",
          description: "Git",
          ruleCount: 5,
          enabled: true,
          rules: [],
        },
      ];

      let callCount = 0;
      const spawnSpy = spyOn(Bun, "spawn").mockImplementation(() => {
        callCount++;
        return createMockSpawn(JSON.stringify(mockPacks), 0) as ReturnType<
          typeof Bun.spawn
        >;
      });

      try {
        // First call should spawn
        await getPacksCached();
        expect(callCount).toBe(1);

        // Second call should use cache
        await getPacksCached();
        expect(callCount).toBe(1);

        // After invalidation, should spawn again
        invalidatePacksCache();
        await getPacksCached();
        expect(callCount).toBe(2);
      } finally {
        spawnSpy.mockRestore();
      }
    });
  });

});
