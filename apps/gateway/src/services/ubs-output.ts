import { z } from "zod";

export interface NormalizedUBSFinding {
  language: string;
  file: string;
  line: number;
  column: number;
  message: string;
  category: string;
  severity: "critical" | "high" | "medium" | "low";
  confidence?: number;
  confidenceLabel?: string;
  suggestion?: string;
  ruleId?: string;
  suppressed?: boolean;
  scope?: "project" | "project_aggregate";
  count?: number;
}

export interface NormalizedUBSOutput {
  findings: NormalizedUBSFinding[];
  filesScanned: number;
  summary: {
    total: number;
    critical: number;
    high: number;
    medium: number;
    low: number;
    byCategory: Record<string, number>;
  };
  status: "ok" | "partial" | "error";
  error?: string;
}

// The public contract is emitted by UBS --schema=json. Canonical findings are
// assembled by upstream modules/helpers/ubs_core/findings_merge.py; scanner
// findings[].samples are only aggregate previews, not a full occurrence ledger.
const countSchema = z.number().int().nonnegative();
const totalsSchema = z.object({
  critical: countSchema,
  warning: countSchema,
  info: countSchema,
  files: countSchema,
});
const failureSchema = z.object({
  language: z.string().min(1),
  status: z.enum(["timeout", "error", "partial"]),
  module_error: z.string().nullable().optional(),
  message: z.string().nullable().optional(),
});
const scannerSchema = z.object({
  language: z.string().min(1),
  status: z.enum(["ok", "timeout", "error", "partial"]).optional(),
  files: countSchema,
  critical: countSchema,
  warning: countSchema,
  info: countSchema,
  module_error: z.string().nullable().optional(),
  message: z.string().nullable().optional(),
});
const canonicalFindingSchema = z.object({
  lang: z.string().min(1),
  rule_id: z.string().min(1),
  category_id: z.string().optional(),
  severity: z.enum(["critical", "warning", "info"]),
  confidence: z.string().optional(),
  file: z.string(),
  line: z.number().int(),
  col: z.number().int(),
  message: z.string(),
  remediation: z.string().optional(),
  fix: z.string().optional(),
  fingerprint: z.string().regex(/^[0-9a-f]{16}$/),
  suppressed: z.boolean(),
  scope: z.enum(["project", "project_aggregate"]).optional(),
  count: countSchema.optional(),
});
const reportSchema = z.object({
  project: z.string(),
  timestamp: z.string(),
  status: z.enum(["ok", "partial", "error"]),
  failed_modules: z.array(failureSchema),
  scanners: z.array(scannerSchema),
  totals: totalsSchema,
  findings: z.array(canonicalFindingSchema).optional(),
  message: z.string().optional(),
  reason: z.string().optional(),
  error: z.string().optional(),
  exit_code: z.number().int().optional(),
});
const errorEnvelopeSchema = z.object({
  error: z.enum(["environment", "refused"]),
  status: z.enum(["error", "refused"]),
  reason: z.string(),
  exit_code: z.literal(2),
  project: z.string(),
  message: z.string(),
  failed_modules: z.array(z.union([z.string(), failureSchema])).optional(),
});
const noScanSchema = z.object({
  result: z.literal("no-supported-languages"),
  exit_code: z.union([z.literal(0), z.literal(3)]),
  project: z.string(),
  totals: totalsSchema,
  scanners: z.array(z.unknown()).max(0),
});

function normalizeFinding(
  finding: z.infer<typeof canonicalFindingSchema>,
): NormalizedUBSFinding {
  const normalized: NormalizedUBSFinding = {
    language: finding.lang,
    file: finding.file,
    line: finding.line,
    column: finding.col,
    message: finding.message || finding.rule_id,
    category:
      finding.category_id ||
      finding.rule_id.split(".").slice(0, -1).join(".") ||
      finding.lang,
    severity:
      finding.severity === "warning"
        ? "high"
        : finding.severity === "info"
          ? "low"
          : "critical",
    ruleId: finding.rule_id,
    suppressed: finding.suppressed,
  };
  if (finding.scope !== undefined) normalized.scope = finding.scope;
  if (finding.count !== undefined) normalized.count = finding.count;
  const confidence = finding.confidence?.trim();
  if (confidence) {
    const numeric = Number(confidence);
    if (Number.isFinite(numeric) && numeric >= 0 && numeric <= 1) {
      normalized.confidence = numeric;
    } else {
      normalized.confidenceLabel = confidence;
    }
  }
  const suggestion = [finding.remediation, finding.fix]
    .filter((value): value is string => Boolean(value?.trim()))
    .filter((value, index, values) => values.indexOf(value) === index)
    .join("\n\n");
  if (suggestion) normalized.suggestion = suggestion;
  return normalized;
}

function failureMessage(failure: {
  language: string;
  status?: string | undefined;
  module_error?: string | null | undefined;
  message?: string | null | undefined;
}): string {
  return [
    failure.language,
    failure.status,
    failure.module_error,
    failure.message,
  ]
    .filter(Boolean)
    .join(": ");
}

function emptyError(error: string): NormalizedUBSOutput {
  return {
    findings: [],
    filesScanned: 0,
    summary: {
      total: 0,
      critical: 0,
      high: 0,
      medium: 0,
      low: 0,
      byCategory: {},
    },
    status: "error",
    error,
  };
}

/** Parse a UBS JSON document, rejecting unknown or malformed output. */
export function parseUBSOutput(raw: unknown): NormalizedUBSOutput {
  const envelope = z.record(z.string(), z.unknown()).parse(raw);
  if (envelope["result"] === "no-supported-languages") {
    noScanSchema.parse(raw);
    return emptyError("UBS did not scan any supported source files.");
  }
  if (!("totals" in envelope) && !("scanners" in envelope)) {
    const failure = errorEnvelopeSchema.parse(raw);
    const details = failure.failed_modules?.map((module) =>
      typeof module === "string" ? module : failureMessage(module),
    );
    return emptyError(
      [failure.message || failure.reason, ...(details ?? [])]
        .filter(Boolean)
        .join("; "),
    );
  }

  const report = reportSchema.parse(raw);
  // Even [] is authoritative after --new-only filtering. Do not fall back to
  // module samples just because the canonical ledger is empty.
  const findings = (report.findings ?? []).map(normalizeFinding);
  const categories = new Map<string, number>();
  for (const [index, finding] of (report.findings ?? []).entries()) {
    const normalized = findings[index];
    if (!normalized || finding.suppressed) continue;
    const weight = finding.scope ? (finding.count ?? 1) : 1;
    categories.set(
      normalized.category,
      (categories.get(normalized.category) ?? 0) + weight,
    );
  }
  const failures = [
    ...report.failed_modules,
    ...report.scanners.filter(
      (scanner) =>
        (scanner.status && scanner.status !== "ok") || scanner.module_error,
    ),
  ];
  const incomplete =
    report.status !== "ok" ||
    failures.length > 0 ||
    report.exit_code === 2 ||
    Boolean(report.error);
  let status: NormalizedUBSOutput["status"] =
    report.status === "error" ? "error" : incomplete ? "partial" : "ok";
  const messages = incomplete
    ? [
        report.message || report.reason || "UBS analysis is incomplete.",
        ...failures.map(failureMessage),
      ]
    : [];
  const total =
    report.totals.critical + report.totals.warning + report.totals.info;
  if (
    report.findings === undefined &&
    (total > 0 ||
      report.scanners.some(
        (scanner) => scanner.critical + scanner.warning + scanner.info > 0,
      ))
  ) {
    if (status !== "error") status = "partial";
    messages.push(
      "UBS returned summary counts without a canonical findings ledger. " +
        "Aggregate samples are incomplete and cannot be used for full triage.",
    );
  }
  return {
    findings,
    filesScanned: report.totals.files,
    summary: {
      total,
      critical: report.totals.critical,
      high: report.totals.warning,
      medium: 0,
      low: report.totals.info,
      byCategory: Object.fromEntries(categories),
    },
    status,
    ...(messages.length ? { error: [...new Set(messages)].join("; ") } : {}),
  };
}
