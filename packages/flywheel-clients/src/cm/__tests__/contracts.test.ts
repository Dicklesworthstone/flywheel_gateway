import { describe, expect, test } from "bun:test";
import { CMClientError, type CMCommandRunner, createCMClient } from "../index";

// Representative output from cass_memory_system's commands/{context,stats,
// playbook,outcome,doctor}.ts and utils.ts JSON envelope. These are separate
// from client.test.ts, which retains the older flat-output compatibility cases.
function envelope(data: unknown, extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    success: true,
    command: "context",
    timestamp: "2026-12-02T00:00:00Z",
    metadata: { executionMs: 4, version: "0.3.0" },
    data,
    ...extra,
  });
}

function createRunner(stdout: string, exitCode = 0) {
  const calls: Array<{ command: string; args: string[] }> = [];
  const runner: CMCommandRunner = {
    run: async (command, args) => {
      calls.push({ command, args });
      return { stdout, stderr: "private diagnostic output", exitCode };
    },
  };
  return { ...runner, calls };
}

const rule = {
  id: "b-rule",
  content: "Keep migrations reversible",
  kind: "workflow_rule",
  type: "rule",
  state: "active",
  maturity: "established",
  scope: "workspace",
  workspace: "/work/project",
  category: "database",
  helpfulCount: 4,
  harmfulCount: 1,
  effectiveScore: 3,
};

describe("current CM CLI contracts", () => {
  test("normalizes enveloped task guidance, real rule kinds, and degraded search", async () => {
    const client = createCMClient({
      runner: createRunner(
        envelope({
          task: "Plan a database migration",
          relevantBullets: [rule],
          antiPatterns: [
            {
              ...rule,
              id: "b-warning",
              content: "Avoid unbounded locks",
              kind: "anti_pattern",
              isNegative: true,
            },
          ],
          historySnippets: [
            {
              source_path: "/sessions/migration.jsonl",
              line_number: 42,
              agent: "claude",
              snippet: "The staged rollout kept locks short.",
              created_at: "2026-12-01T00:00:00Z",
            },
            {
              source_path: "/sessions/older.jsonl",
              line_number: 5,
              agent: "codex",
              snippet: "Earlier session",
              created_at: null,
            },
          ],
          deprecatedWarnings: ["An older migration rule was retired"],
          suggestedCassQueries: ["migration lock timeout"],
          semanticMode: "keyword",
          semanticNotice: "Semantic model is unavailable offline",
          degraded: {
            cass: {
              available: false,
              reason: "NOT_FOUND",
              message: "Session history is unavailable",
            },
          },
        }),
      ),
    });
    const result = await client.context("Plan a database migration");
    expect(result.success).toBe(true);
    expect(result.relevantBullets[0]).toMatchObject({
      id: "b-rule",
      text: rule.content,
      kind: "procedure",
      score: 3,
      workspace: "/work/project",
    });
    expect(result.antiPatterns[0]?.kind).toBe("anti-pattern");
    expect(result.historySnippets[0]?.source_path).toBe(
      "/sessions/migration.jsonl",
    );
    expect(result.historySnippets[0]?.created_at).toBe("2026-12-01T00:00:00Z");
    expect(result.historySnippets[1]?.created_at).toBeNull();
    expect(result.semanticMode).toBe("keyword");
    expect(result.degraded?.cass?.message).toBe(
      "Session history is unavailable",
    );
  });

  test("normalizes real statistics and doctor envelopes", async () => {
    const client = createCMClient({
      runner: createRunner(
        envelope({
          total: 8,
          byScope: { workspace: 5, global: 3 },
          byState: { active: 5, draft: 2, retired: 1 },
          byKind: {
            project_convention: 2,
            stack_pattern: 3,
            workflow_rule: 2,
            anti_pattern: 1,
          },
          scoreDistribution: { excellent: 1, good: 4, neutral: 2, atRisk: 1 },
          topPerformers: [rule],
          mostHelpful: [
            { id: rule.id, content: rule.content, helpfulCount: 4 },
          ],
          atRiskCount: 1,
          staleCount: 0,
        }),
      ),
    });
    const result = await client.stats();
    expect(result.byState).toEqual({ active: 5, pending: 2, deprecated: 1 });
    expect(result.byKind).toEqual({ rule: 5, procedure: 2, "anti-pattern": 1 });
    expect(result.topPerformers[0]?.text).toBe(rule.content);
    const doctor = createCMClient({
      runner: createRunner(
        envelope({
          version: "0.3.0",
          overallStatus: "degraded",
          checks: [
            {
              category: "CASS",
              item: "history",
              status: "warn",
              message: "Not installed",
              details: ["Install cass"],
            },
          ],
        }),
      ),
    });
    expect((await doctor.doctor()).overallStatus).toBe("degraded");
  });

  test("filters normalized kinds and limits without unsupported list arguments", async () => {
    const runner = createRunner(
      envelope({
        bullets: [
          rule,
          { ...rule, id: "b-warning", kind: "anti_pattern", state: "draft" },
          { ...rule, id: "b-warning-2", kind: "anti_pattern", state: "draft" },
        ],
      }),
    );
    const result = await createCMClient({ runner }).listPlaybook({
      kind: "anti-pattern",
      state: "pending",
      limit: 1,
    });
    expect(runner.calls[0]?.args).toEqual(["playbook", "list", "--json"]);
    expect(result.bullets.map((bullet) => bullet.id)).toEqual(["b-warning"]);
  });

  test("uses the supported export command when deprecated rules are requested", async () => {
    const runner = createRunner(
      envelope({
        bullets: [rule, { ...rule, id: "b-retired", state: "retired" }],
      }),
    );
    const result = await createCMClient({ runner }).listPlaybook({
      state: "deprecated",
      category: "database",
    });
    expect(runner.calls[0]?.args).toEqual([
      "playbook",
      "export",
      "--all",
      "--json",
    ]);
    expect(result.bullets.map((bullet) => bullet.id)).toEqual(["b-retired"]);
  });

  test("preserves applied count and missing rules and sends the original workspace and submission ID", async () => {
    const runner = createRunner(
      envelope({
        applied: 1,
        missing: ["b-missing"],
        outcomeId: "outcome-1",
        type: "helpful",
      }),
    );
    const result = await createCMClient({ runner }).outcome(
      "success",
      ["b-rule", "b-missing"],
      {
        workspace: "/work/project",
        session: "session-1",
        requestId: "submission-1",
      },
    );
    expect(runner.calls[0]?.args).toEqual([
      "outcome",
      "success",
      "b-rule,b-missing",
      "--json",
      "--session",
      "session-1",
      "--workspace",
      "/work/project",
      "--request-id",
      "submission-1",
    ]);
    expect(result).toMatchObject({
      success: true,
      recorded: 1,
      missing: ["b-missing"],
      outcomeId: "outcome-1",
    });
  });

  test("does not turn a successful no-effect outcome into claimed feedback", async () => {
    const client = createCMClient({
      runner: createRunner(
        envelope(
          { feedbackRecorded: false, rulesProvided: ["b-rule"] },
          {
            effect: false,
            reason: "No implicit signal strong enough to record feedback",
          },
        ),
      ),
    });
    expect(await client.outcome("partial", ["b-rule"])).toMatchObject({
      success: true,
      effect: false,
      recorded: 0,
      reason: "No implicit signal strong enough to record feedback",
    });
  });

  test("rejects explicit CLI failures even when the process exited zero", async () => {
    const client = createCMClient({
      runner: createRunner(
        JSON.stringify({
          success: false,
          error: {
            code: "FILE_WRITE_FAILED",
            message:
              "Outcome recorded, but feedback application did not complete.",
          },
        }),
      ),
    });
    await expect(client.outcome("success", ["b-rule"])).rejects.toThrow(
      "Outcome recorded, but feedback application did not complete.",
    );
  });

  test("preserves actionable structured failures without raw stderr or arguments", async () => {
    const client = createCMClient({
      runner: createRunner(
        JSON.stringify({
          success: false,
          error: { message: "Workspace playbook is not writable" },
        }),
        1,
      ),
    });
    try {
      await client.outcome("success", ["b-rule"]);
      throw new Error("Expected a failure");
    } catch (error) {
      expect(error).toBeInstanceOf(CMClientError);
      expect((error as Error).message).toBe(
        "Workspace playbook is not writable",
      );
      expect((error as CMClientError).details).toMatchObject({ exitCode: 1 });
      expect((error as CMClientError).details).not.toHaveProperty("stderr");
      expect((error as CMClientError).details).not.toHaveProperty("args");
    }
  });
});
