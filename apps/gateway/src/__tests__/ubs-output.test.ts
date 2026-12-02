import { describe, expect, test } from "bun:test";
import { parseUBSOutput } from "../services/ubs-output";

// UBS v5.5.205 --schema=json and findings_merge.py define this public shape.
// In particular col/category_id/textual confidence differ from the gateway's
// former assumed flat findings + summary format.
const canonicalFinding = {
  lang: "js",
  rule_id: "js.security.eval",
  category_id: "js.security",
  severity: "critical",
  confidence: "high",
  file: "src/example.js",
  line: 2,
  col: 10,
  message: "Dynamic evaluation of untrusted input",
  remediation: "Parse data without executing it.",
  fix: "",
  fingerprint: "0123456789abcdef",
  suppressed: false,
};
const scanner = {
  language: "js",
  status: "ok",
  files: 1,
  critical: 1,
  warning: 0,
  info: 0,
  findings_sink: true,
};
const report = {
  project: "/fixtures/project",
  timestamp: "2026-12-02T05:00:00Z",
  status: "ok",
  failed_modules: [],
  scanners: [scanner],
  findings: [canonicalFinding],
  totals: { critical: 1, warning: 0, info: 0, files: 1 },
};

describe("UBS JSON output normalization", () => {
  test("reads the public canonical ledger and preserves textual confidence", () => {
    const output = parseUBSOutput(report);
    expect(output.status).toBe("ok");
    expect(output.error).toBeUndefined();
    expect(output.filesScanned).toBe(1);
    expect(output.summary).toEqual({
      total: 1,
      critical: 1,
      high: 0,
      medium: 0,
      low: 0,
      byCategory: { "js.security": 1 },
    });
    expect(output.findings).toEqual([
      {
        language: "js",
        file: "src/example.js",
        line: 2,
        column: 10,
        message: "Dynamic evaluation of untrusted input",
        category: "js.security",
        severity: "critical",
        confidenceLabel: "high",
        suggestion: "Parse data without executing it.",
        ruleId: "js.security.eval",
        suppressed: false,
      },
    ]);
    expect(output.findings[0]?.confidence).toBeUndefined();
    expect(output.findings[0]?.scope).toBeUndefined();
    expect(output.findings[0]?.count).toBeUndefined();
  });

  test("converts only bounded numerical confidence and preserves missing certainty", () => {
    const output = parseUBSOutput({
      ...report,
      findings: ["0.87", "", "2", "medium"].map((confidence) => ({
        ...canonicalFinding,
        confidence,
      })),
    });
    expect(output.findings[0]?.confidence).toBe(0.87);
    expect(output.findings[0]?.confidenceLabel).toBeUndefined();
    expect(output.findings[1]?.confidence).toBeUndefined();
    expect(output.findings[1]?.confidenceLabel).toBeUndefined();
    expect(output.findings[2]?.confidence).toBeUndefined();
    expect(output.findings[2]?.confidenceLabel).toBe("2");
    expect(output.findings[3]?.confidenceLabel).toBe("medium");
  });

  test("maps scanner severities and retains remediation plus fix evidence", () => {
    const output = parseUBSOutput({
      ...report,
      findings: ["critical", "warning", "info"].map((severity) => ({
        ...canonicalFinding,
        severity,
        fix: "JSON.parse(input)",
      })),
      totals: { critical: 1, warning: 1, info: 1, files: 1 },
    });
    expect(output.findings.map((finding) => finding.severity)).toEqual([
      "critical",
      "high",
      "low",
    ]);
    expect(output.summary.total).toBe(3);
    expect(output.summary.high).toBe(1);
    expect(output.summary.low).toBe(1);
    expect(output.findings[0]?.suggestion).toBe(
      "Parse data without executing it.\n\nJSON.parse(input)",
    );
  });

  test("retains suppressed evidence without adding it to category counts", () => {
    const output = parseUBSOutput({
      ...report,
      findings: [{ ...canonicalFinding, suppressed: true }],
      totals: { critical: 0, warning: 0, info: 0, files: 1 },
    });
    expect(output.findings[0]?.suppressed).toBe(true);
    expect(output.summary.total).toBe(0);
    expect(output.summary.byCategory).toEqual({});
  });

  test("an explicitly empty canonical ledger wins over aggregate previews", () => {
    const output = parseUBSOutput({
      ...report,
      findings: [],
      scanners: [
        {
          ...scanner,
          findings: [
            {
              severity: "critical",
              count: 1,
              title: "Old preview",
              samples: [{ file: "src/old.js", line: 10, code: "eval(input)" }],
            },
          ],
        },
      ],
    });
    expect(output.findings).toEqual([]);
    expect(output.status).toBe("ok");
  });

  test("accepts a clean report with no ledger and no counted findings", () => {
    const output = parseUBSOutput({
      ...report,
      findings: undefined,
      scanners: [{ ...scanner, critical: 0 }],
      totals: { critical: 0, warning: 0, info: 0, files: 1 },
    });
    expect(output.findings).toEqual([]);
    expect(output.status).toBe("ok");
    expect(output.error).toBeUndefined();
  });

  test("does not pretend aggregate sample previews provide complete triage", () => {
    const output = parseUBSOutput({
      ...report,
      findings: undefined,
      scanners: [
        {
          ...scanner,
          findings: [
            {
              severity: "critical",
              title: "Dynamic evaluation",
              count: 12,
              samples: [
                { file: "src/example.js", line: 2, code: "eval(input)" },
              ],
            },
          ],
        },
      ],
      totals: { critical: 12, warning: 0, info: 0, files: 1 },
    });
    expect(output.status).toBe("partial");
    expect(output.findings).toEqual([]);
    expect(output.summary.critical).toBe(12);
    expect(output.error).toContain("without a canonical findings ledger");
  });

  test("retains canonical findings and reports partial module failures", () => {
    const failed = {
      language: "python",
      status: "timeout",
      module_error: "MODULE_TIMEOUT",
      message: "The Python analyzer exceeded its deadline.",
    };
    const output = parseUBSOutput({
      ...report,
      status: "partial",
      failed_modules: [failed],
      scanners: [scanner, { ...scanner, ...failed, files: 0, critical: 0 }],
      exit_code: 2,
    });
    expect(output.status).toBe("partial");
    expect(output.findings).toHaveLength(1);
    expect(output.error).toContain("python: timeout: MODULE_TIMEOUT");
    expect(output.error).toContain("exceeded its deadline");
  });

  test("an ok root cannot hide a failed scanner or a failed module list", () => {
    for (const failureEvidence of [
      {
        scanners: [
          { ...scanner, status: "error", module_error: "ANALYZER_ERROR" },
        ],
      },
      { failed_modules: [{ language: "js", status: "error" }] },
      { exit_code: 2 },
    ]) {
      const output = parseUBSOutput({ ...report, ...failureEvidence });
      expect(output.status).toBe("partial");
      expect(output.error).toBeTruthy();
    }
  });

  test("preserves findings from an error report instead of discarding evidence", () => {
    const output = parseUBSOutput({
      ...report,
      status: "error",
      error: "analysis",
      message: "Semantic analysis was incomplete.",
    });
    expect(output.status).toBe("error");
    expect(output.findings).toHaveLength(1);
    expect(output.error).toContain("Semantic analysis was incomplete");
  });

  test("understands environment and refusal envelopes before scanning starts", () => {
    for (const failure of [
      { error: "environment", status: "error", reason: "ast-grep-missing" },
      { error: "refused", status: "refused", reason: "directory-too-large" },
    ]) {
      const output = parseUBSOutput({
        ...failure,
        project: "/fixtures/project",
        exit_code: 2,
        message: "Scanner could not run.",
        failed_modules: ["js"],
      });
      expect(output.status).toBe("error");
      expect(output.filesScanned).toBe(0);
      expect(output.findings).toEqual([]);
      expect(output.error).toContain("Scanner could not run");
      expect(output.error).toContain("js");
    }
  });

  test("no supported languages is not reported as a successful clean scan", () => {
    const output = parseUBSOutput({
      result: "no-supported-languages",
      exit_code: 3,
      project: "/fixtures/project",
      scanners: [],
      totals: { critical: 0, warning: 0, info: 0, files: 0 },
    });
    expect(output.status).toBe("error");
    expect(output.error).toContain("did not scan");
  });

  test("keeps project aggregate locations and occurrence counts truthful", () => {
    const output = parseUBSOutput({
      ...report,
      findings: [
        {
          ...canonicalFinding,
          file: "",
          line: 0,
          col: 0,
          scope: "project_aggregate",
          count: 3,
        },
      ],
      totals: { critical: 3, warning: 0, info: 0, files: 1 },
    });
    expect(output.findings[0]?.file).toBe("");
    expect(output.findings[0]?.line).toBe(0);
    expect(output.findings[0]?.column).toBe(0);
    expect(output.findings[0]?.language).toBe("js");
    expect(output.findings[0]?.scope).toBe("project_aggregate");
    expect(output.findings[0]?.count).toBe(3);
    expect(output.summary.byCategory).toEqual({ "js.security": 3 });
  });

  test("preserves language and scope for otherwise identical project findings", () => {
    const output = parseUBSOutput({
      ...report,
      findings: ["js", "python"].map((lang) => ({
        ...canonicalFinding,
        lang,
        file: "",
        line: 0,
        col: 0,
        scope: "project",
        count: 0,
      })),
      totals: { critical: 0, warning: 0, info: 0, files: 1 },
    });
    expect(output.findings.map((finding) => finding.language)).toEqual([
      "js",
      "python",
    ]);
    for (const finding of output.findings) {
      expect(finding.scope).toBe("project");
      expect(finding.count).toBe(0);
      expect(finding.file).toBe("");
      expect(finding.line).toBe(0);
      expect(finding.column).toBe(0);
    }
  });

  test("rejects malformed counts, locations, and the unsupported former shape", () => {
    for (const malformed of [
      null,
      [],
      {},
      { findings: [], summary: { total: 0, files_scanned: 1 } },
      { ...report, totals: { ...report.totals, critical: -1 } },
      { ...report, findings: [{ ...canonicalFinding, col: "10" }] },
      { ...report, findings: [{ ...canonicalFinding, suppressed: "false" }] },
      { ...report, findings: [{ ...canonicalFinding, fingerprint: "bad" }] },
    ]) {
      expect(() => parseUBSOutput(malformed)).toThrow();
    }
  });

  test("does not mutate scanner output while normalizing it", () => {
    const input = structuredClone(report);
    parseUBSOutput(input);
    expect(input).toEqual(report);
  });
});
