/**
 * UBS (Ultimate Bug Scanner) Service
 *
 * Wraps the UBS CLI for static analysis scanning. Provides:
 * - On-demand scans with configurable options
 * - Finding retrieval and filtering
 * - Finding dismissal tracking
 * - Scan history management
 * - Bead creation from findings
 */

import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { sqlite } from "../db";
import { getLogger } from "../middleware/correlation";
import { createToolLogger } from "../utils/cli-logging";
import { createBrIssue, getBrProjectRoot, getBrShow } from "./br.service";
import { type NormalizedUBSOutput, parseUBSOutput } from "./ubs-output";

// Create a scoped logger for ubs operations
const ubsLogger = createToolLogger("ubs");

// ============================================================================
// Types
// ============================================================================

export type FindingType = "bug" | "security" | "performance" | "style";
export type FindingSeverity = "critical" | "high" | "medium" | "low";
export type FindingStatus = "open" | "dismissed" | "fixed";

export interface Finding {
  id: string;
  language?: string;
  scope?: "project" | "project_aggregate";
  count?: number;
  type: FindingType;
  severity: FindingSeverity;
  file: string;
  line: number;
  column: number;
  message: string;
  suggestion?: string;
  category: string;
  confidence?: number;
  confidenceLabel?: string;
  suppressed?: boolean;
  status: FindingStatus;
  ruleId?: string;
  dismissedBy?: string;
  dismissedAt?: Date;
  dismissReason?: string;
  beadId?: string;
  beadCreationStatus?: "pending" | "created" | "uncertain";
}

export interface FindingBead {
  beadId: string;
  findingId: string;
  title: string;
  type: "bug" | "task";
  priority: number;
}

export class FindingBeadError extends Error {
  constructor(
    public readonly code:
      | "FINDING_NOT_FOUND"
      | "BEAD_CREATION_UNCERTAIN"
      | "BEAD_CREATION_IN_PROGRESS"
      | "BEAD_LINK_MISMATCH",
    message: string,
  ) {
    super(message);
    this.name = "FindingBeadError";
  }
}

export interface ScanOptions {
  /** Files or directories to scan */
  paths?: string[];
  /** Only scan staged files */
  staged?: boolean;
  /** Only scan changed files (working tree vs HEAD) */
  diff?: boolean;
  /** Language filter (e.g., ["js", "python"]) */
  languages?: string[];
  /** Category filter */
  categories?: number[];
  /** Categories to skip */
  skipCategories?: number[];
  /** Profile: "strict" or "loose" */
  profile?: "strict" | "loose";
  /** Fail on warnings (for CI mode) */
  failOnWarning?: boolean;
  /** Paths to exclude */
  exclude?: string[];
  /** Custom rules directory */
  rulesDir?: string;
}

export interface ScanResult {
  scanId: string;
  status: "success" | "failed" | "error";
  exitCode: number;
  startedAt: Date;
  completedAt: Date;
  durationMs: number;
  filesScanned: number;
  findings: Finding[];
  summary: {
    total: number;
    critical: number;
    high: number;
    medium: number;
    low: number;
    byCategory: Record<string, number>;
  };
  /** Paths that were scanned */
  paths: string[];
  error?: string;
}

export interface FindingFilter {
  severity?: FindingSeverity;
  type?: FindingType;
  status?: FindingStatus;
  file?: string;
  category?: string;
  limit?: number;
  offset?: number;
}

export interface ScanHistoryEntry {
  scanId: string;
  startedAt: Date;
  completedAt: Date;
  durationMs: number;
  exitCode: number;
  filesScanned: number;
  totalFindings: number;
  criticalFindings: number;
  paths: string[];
}

// ============================================================================
// Durable project-scoped storage
// ============================================================================

const MAX_STORED_SCANS = 50;

function ensureScannerStorage(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS scanner_scans (
      id TEXT PRIMARY KEY, project_root TEXT NOT NULL,
      started_at INTEGER NOT NULL, result_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS scanner_scans_project_started_idx
      ON scanner_scans(project_root, started_at, id);
    CREATE TABLE IF NOT EXISTS scanner_findings (
      id TEXT PRIMARY KEY, project_root TEXT NOT NULL, scan_id TEXT NOT NULL,
      last_seen_at INTEGER NOT NULL, finding_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS scanner_findings_project_idx
      ON scanner_findings(project_root, scan_id);
    CREATE TABLE IF NOT EXISTS scanner_triage (
      finding_id TEXT PRIMARY KEY, project_root TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open', dismissed_by TEXT,
      dismissed_at INTEGER, dismiss_reason TEXT, bead_json TEXT,
      bead_creation_status TEXT, bead_creation_error TEXT
    );
    CREATE INDEX IF NOT EXISTS scanner_triage_project_idx
      ON scanner_triage(project_root);
  `);
}

interface TriageRow {
  status: FindingStatus;
  dismissed_by: string | null;
  dismissed_at: number | null;
  dismiss_reason: string | null;
  bead_json: string | null;
  bead_creation_status: Finding["beadCreationStatus"] | null;
}

function applyTriage(finding: Finding, triage: TriageRow | null): Finding {
  if (!triage) return finding;
  const updated: Finding = {
    ...finding,
    status: triage.status === "open" ? finding.status : triage.status,
  };
  if (triage.dismissed_by !== null) updated.dismissedBy = triage.dismissed_by;
  if (triage.dismissed_at !== null)
    updated.dismissedAt = new Date(triage.dismissed_at);
  if (triage.dismiss_reason !== null)
    updated.dismissReason = triage.dismiss_reason;
  if (triage.bead_json !== null)
    updated.beadId = (JSON.parse(triage.bead_json) as FindingBead).beadId;
  if (triage.bead_creation_status)
    updated.beadCreationStatus = triage.bead_creation_status;
  return updated;
}

// ============================================================================
// UBS CLI Interface
// ============================================================================

function mapType(category: string): FindingType {
  const lower = category.toLowerCase();
  if (
    lower.includes("security") ||
    lower.includes("xss") ||
    lower.includes("injection")
  ) {
    return "security";
  }
  if (lower.includes("performance") || lower.includes("memory")) {
    return "performance";
  }
  if (lower.includes("style") || lower.includes("format")) {
    return "style";
  }
  return "bug";
}

function generateId(prefix: string): string {
  return `${prefix}_${randomUUID()}`;
}

// ============================================================================
// Service Implementation
// ============================================================================

export interface UBSService {
  /** Run a scan with the given options */
  runScan(options?: ScanOptions): Promise<ScanResult>;

  /** Get findings with optional filtering */
  getFindings(filter?: FindingFilter): Finding[];

  /** Get a specific finding by ID */
  getFinding(id: string): Finding | undefined;

  /** Dismiss a finding */
  dismissFinding(id: string, dismissedBy: string, reason: string): boolean;

  /** Create at most one bead for a finding, preserving uncertain deliveries. */
  createBead(
    id: string,
    options?: { priority?: number; agentId?: string },
  ): Promise<FindingBead>;

  /** Recover a lost creation response by verifying an existing issue in this project. */
  linkBead(id: string, beadId: string): Promise<FindingBead>;

  /** Get scan history */
  getScanHistory(limit?: number): ScanHistoryEntry[];

  /** Get a specific scan result */
  getScan(scanId: string): ScanResult | undefined;

  /** Get scanner statistics */
  getStats(): {
    totalScans: number;
    totalFindings: number;
    openFindings: number;
    dismissedFindings: number;
  };

  /** Check if UBS is available */
  checkHealth(): Promise<{
    available: boolean;
    version?: string;
    error?: string;
  }>;
}

export function createUBSService(
  projectRoot?: string,
  dependencies: {
    database?: Database;
    createBead?: typeof createBrIssue;
    showBead?: typeof getBrShow;
  } = {},
): UBSService {
  const cwd = path.resolve(projectRoot ?? getBrProjectRoot());
  const database = dependencies.database ?? sqlite;
  const createBead = dependencies.createBead ?? createBrIssue;
  const showBead = dependencies.showBead ?? getBrShow;
  ensureScannerStorage(database);

  const getTriage = (id: string): TriageRow | null =>
    database
      .query<TriageRow, [string, string]>(
        "SELECT * FROM scanner_triage WHERE finding_id = ? AND project_root = ?",
      )
      .get(id, cwd);

  const getFinding = (id: string): Finding | undefined => {
    const row = database
      .query<{ finding_json: string }, [string, string]>(
        "SELECT finding_json FROM scanner_findings WHERE id = ? AND project_root = ?",
      )
      .get(id, cwd);
    return row
      ? applyTriage(JSON.parse(row.finding_json) as Finding, getTriage(id))
      : undefined;
  };

  const confirmBead = database.transaction(
    (result: FindingBead): FindingBead => {
      const current = getTriage(result.findingId);
      if (current?.bead_json) {
        const linked = JSON.parse(current.bead_json) as FindingBead;
        if (linked.beadId !== result.beadId) {
          throw new FindingBeadError(
            "BEAD_LINK_MISMATCH",
            "A different bead is already linked to this finding",
          );
        }
        return linked;
      }
      database
        .query(`INSERT INTO scanner_triage
      (finding_id, project_root, bead_json, bead_creation_status)
      VALUES (?, ?, ?, 'created') ON CONFLICT(finding_id) DO UPDATE SET
        bead_json = excluded.bead_json, bead_creation_status = 'created', bead_creation_error = NULL
    `)
        .run(result.findingId, cwd, JSON.stringify(result));
      return result;
    },
  );

  const persistScan = database.transaction((result: ScanResult) => {
    database
      .query(
        "INSERT INTO scanner_scans (id, project_root, started_at, result_json) VALUES (?, ?, ?, ?)",
      )
      .run(
        result.scanId,
        cwd,
        result.startedAt.getTime(),
        JSON.stringify(result),
      );
    const insertFinding = database.query(`
      INSERT INTO scanner_findings (id, project_root, scan_id, last_seen_at, finding_json)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET scan_id = excluded.scan_id,
        last_seen_at = excluded.last_seen_at, finding_json = excluded.finding_json
      WHERE excluded.last_seen_at >= scanner_findings.last_seen_at
    `);
    for (const finding of result.findings) {
      // Review state lives separately so an overlapping scan cannot undo a dismissal or bead link.
      const {
        dismissedBy: _by,
        dismissedAt: _at,
        dismissReason: _reason,
        beadId: _bead,
        beadCreationStatus: _creation,
        ...details
      } = finding;
      insertFinding.run(
        finding.id,
        cwd,
        result.scanId,
        result.startedAt.getTime(),
        JSON.stringify({
          ...details,
          status: finding.suppressed ? "dismissed" : "open",
          ...(finding.suppressed
            ? { dismissReason: "Suppressed by UBS configuration" }
            : {}),
        }),
      );
    }
    database
      .query(`DELETE FROM scanner_scans WHERE project_root = ? AND id IN (
      SELECT id FROM scanner_scans WHERE project_root = ?
      ORDER BY started_at DESC, rowid DESC LIMIT -1 OFFSET ?
    )`)
      .run(cwd, cwd, MAX_STORED_SCANS);
    database
      .query(`DELETE FROM scanner_findings WHERE project_root = ?
      AND scan_id NOT IN (SELECT id FROM scanner_scans WHERE project_root = ?)`)
      .run(cwd, cwd);
    // Keep review decisions independently of bounded history; a later rescan must not lose them.
  });

  return {
    async runScan(options?: ScanOptions): Promise<ScanResult> {
      const log = getLogger();
      const scanId = generateId("scan");
      const startedAt = new Date();

      // Build command arguments
      const args = ["ubs"];

      // Track what paths were scanned
      let scanPaths: string[];

      // Add paths or default to current directory
      if (options?.paths && options.paths.length > 0) {
        args.push(...options.paths);
        scanPaths = options.paths;
      } else if (options?.staged) {
        args.push("--staged");
        scanPaths = ["--staged"];
      } else if (options?.diff) {
        args.push("--diff");
        scanPaths = ["--diff"];
      } else {
        args.push(".");
        scanPaths = ["."];
      }

      // Always use JSON output for parsing
      args.push("--format=json");

      // Add optional flags
      if (options?.failOnWarning) {
        args.push("--fail-on-warning");
      }
      if (options?.profile) {
        args.push(`--profile=${options.profile}`);
      }
      if (options?.languages && options.languages.length > 0) {
        args.push(`--only=${options.languages.join(",")}`);
      }
      if (options?.skipCategories && options.skipCategories.length > 0) {
        args.push(`--skip=${options.skipCategories.join(",")}`);
      }
      if (options?.exclude && options.exclude.length > 0) {
        args.push(`--exclude=${options.exclude.join(",")}`);
      }
      if (options?.rulesDir) {
        args.push(`--rules=${options.rulesDir}`);
      }

      log.info({ scanId, args: args.slice(1), cwd }, "Starting UBS scan");

      try {
        const proc = Bun.spawn(args, {
          cwd,
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, NO_COLOR: "1" },
        });

        // Drain both pipes concurrently; a verbose stderr must not deadlock stdout.
        const [stdout, stderr] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);

        const completedAt = new Date();
        const durationMs = completedAt.getTime() - startedAt.getTime();
        const exitCode = proc.exitCode ?? -1;

        // Parse JSON output
        let ubsOutput: NormalizedUBSOutput;
        try {
          ubsOutput = parseUBSOutput(JSON.parse(stdout));
        } catch {
          // If JSON parsing fails, UBS might have errored
          log.error({ scanId, stderr, stdout }, "Failed to parse UBS output");
          const errorResult: ScanResult = {
            scanId,
            status: "error",
            exitCode,
            startedAt,
            completedAt,
            durationMs,
            filesScanned: 0,
            findings: [],
            summary: {
              total: 0,
              critical: 0,
              high: 0,
              medium: 0,
              low: 0,
              byCategory: {},
            },
            paths: scanPaths,
            error: stderr || "Failed to parse UBS output",
          };
          persistScan(errorResult);
          return errorResult;
        }

        // Convert findings
        const findings: Finding[] = ubsOutput.findings.map((f) => {
          const file = f.file
            ? path.relative(cwd, path.resolve(cwd, f.file)) || "."
            : "";
          // Stable identity prevents rescans from reopening dismissed findings or
          // creating a second bead for the same rule and source location.
          const fingerprint = createHash("sha256")
            .update(
              JSON.stringify([
                cwd,
                f.language,
                f.scope ?? "",
                file,
                f.line,
                f.column,
                f.ruleId ?? "",
                f.category,
                f.message,
              ]),
            )
            .digest("hex");
          const finding: Finding = {
            id: `fnd_${fingerprint}`,
            language: f.language,
            type: mapType(f.category),
            severity: f.severity,
            file,
            line: f.line,
            column: f.column,
            message: f.message,
            category: f.category,
            status: f.suppressed ? "dismissed" : "open",
          };
          if (f.suggestion) finding.suggestion = f.suggestion;
          if (f.ruleId) finding.ruleId = f.ruleId;
          if (f.scope !== undefined) finding.scope = f.scope;
          if (f.count !== undefined) finding.count = f.count;
          if (f.confidence !== undefined) finding.confidence = f.confidence;
          if (f.confidenceLabel !== undefined)
            finding.confidenceLabel = f.confidenceLabel;
          if (f.suppressed) {
            finding.suppressed = true;
            finding.dismissReason = "Suppressed by UBS configuration";
          }

          return applyTriage(finding, getTriage(finding.id));
        });

        const result: ScanResult = {
          scanId,
          status:
            ubsOutput.status !== "ok"
              ? "error"
              : exitCode === 0
                ? "success"
                : exitCode === 1
                  ? "failed"
                  : "error",
          exitCode,
          startedAt,
          completedAt,
          durationMs,
          filesScanned: ubsOutput.filesScanned,
          findings,
          summary: ubsOutput.summary,
          paths: scanPaths,
          ...(ubsOutput.error ? { error: ubsOutput.error } : {}),
        };

        persistScan(result);

        ubsLogger.result("ubs scan", durationMs, "ubs scan completed", {
          scanId,
          filesScanned: result.filesScanned,
          findings: result.summary.total,
          critical: result.summary.critical,
          high: result.summary.high,
        });

        return result;
      } catch (error) {
        const completedAt = new Date();
        const errorResult: ScanResult = {
          scanId,
          status: "error",
          exitCode: -1,
          startedAt,
          completedAt,
          durationMs: completedAt.getTime() - startedAt.getTime(),
          filesScanned: 0,
          findings: [],
          summary: {
            total: 0,
            critical: 0,
            high: 0,
            medium: 0,
            low: 0,
            byCategory: {},
          },
          paths: scanPaths,
          error: error instanceof Error ? error.message : String(error),
        };
        persistScan(errorResult);
        log.error({ scanId, error }, "UBS scan failed");
        return errorResult;
      }
    },

    getFindings(filter?: FindingFilter): Finding[] {
      const conditions = ["f.project_root = ?"];
      const params: Array<string | number> = [cwd];
      for (const key of ["severity", "type", "category"] as const) {
        if (filter?.[key]) {
          conditions.push(`json_extract(f.finding_json, '$.${key}') = ?`);
          params.push(filter[key]);
        }
      }
      if (filter?.status) {
        conditions.push(
          "COALESCE(NULLIF(t.status, 'open'), json_extract(f.finding_json, '$.status'), 'open') = ?",
        );
        params.push(filter.status);
      }
      if (filter?.file) {
        conditions.push("instr(json_extract(f.finding_json, '$.file'), ?) > 0");
        params.push(filter.file);
      }
      params.push(filter?.limit ?? 100, filter?.offset ?? 0);
      const rows = database
        .query<TriageRow & { finding_json: string }, Array<string | number>>(`
        SELECT f.finding_json,
          COALESCE(NULLIF(t.status, 'open'), json_extract(f.finding_json, '$.status'), 'open') AS status,
          t.dismissed_by, t.dismissed_at, t.dismiss_reason, t.bead_json, t.bead_creation_status
        FROM scanner_findings f LEFT JOIN scanner_triage t
          ON t.finding_id = f.id AND t.project_root = f.project_root
        WHERE ${conditions.join(" AND ")}
        ORDER BY CASE json_extract(f.finding_json, '$.severity')
          WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END,
          json_extract(f.finding_json, '$.file'), json_extract(f.finding_json, '$.line'), f.id
        LIMIT ? OFFSET ?
      `)
        .all(...params);
      return rows.map((row) =>
        applyTriage(JSON.parse(row.finding_json) as Finding, row),
      );
    },

    getFinding,

    dismissFinding(id: string, dismissedBy: string, reason: string): boolean {
      const finding = getFinding(id);
      if (!finding) return false;
      if (!dismissedBy.trim() || !reason.trim())
        throw new Error("A reviewer and dismissal reason are required");
      database
        .query(`INSERT INTO scanner_triage
        (finding_id, project_root, status, dismissed_by, dismissed_at, dismiss_reason)
        VALUES (?, ?, 'dismissed', ?, ?, ?)
        ON CONFLICT(finding_id) DO UPDATE SET status = 'dismissed',
          dismissed_by = excluded.dismissed_by, dismissed_at = excluded.dismissed_at,
          dismiss_reason = excluded.dismiss_reason
      `)
        .run(id, cwd, dismissedBy.trim(), Date.now(), reason.trim());

      const log = getLogger();
      log.info({ findingId: id, dismissedBy, reason }, "Finding dismissed");

      return true;
    },

    async createBead(id, options = {}): Promise<FindingBead> {
      const finding = getFinding(id);
      if (!finding)
        throw new FindingBeadError(
          "FINDING_NOT_FOUND",
          `Finding ${id} was not found`,
        );
      if (
        options.priority !== undefined &&
        (!Number.isInteger(options.priority) ||
          options.priority < 0 ||
          options.priority > 4)
      ) {
        throw new Error("Bead priority must be an integer from 0 to 4");
      }
      const claim = database
        .transaction(() => {
          const existing = getTriage(id);
          if (existing?.bead_json)
            return JSON.parse(existing.bead_json) as FindingBead;
          if (existing?.bead_creation_status) {
            throw new FindingBeadError(
              existing.bead_creation_status === "pending"
                ? "BEAD_CREATION_IN_PROGRESS"
                : "BEAD_CREATION_UNCERTAIN",
              "A bead creation attempt is already recorded for this finding. Inspect Beads and the mutation audit before retrying; the command may have completed.",
            );
          }
          database
            .query(`INSERT INTO scanner_triage (finding_id, project_root, bead_creation_status)
          VALUES (?, ?, 'pending')
          ON CONFLICT(finding_id) DO UPDATE SET bead_creation_status = 'pending', bead_creation_error = NULL
        `)
            .run(id, cwd);
          return undefined;
        })
        .immediate();
      if (claim) return claim;

      const priorityMap = { critical: 0, high: 1, medium: 2, low: 3 };
      const type =
        finding.type === "bug" || finding.type === "security" ? "bug" : "task";
      const priority = options.priority ?? priorityMap[finding.severity];
      const title = `[UBS] ${finding.category}: ${finding.message.slice(0, 80)}`;
      const description = [
        "## UBS Finding",
        "",
        finding.scope
          ? "**Location:** Project-level finding"
          : `**File:** \`${finding.file}:${finding.line}:${finding.column}\``,
        finding.count === undefined ? "" : `**Occurrences:** ${finding.count}`,
        finding.language ? `**Language:** ${finding.language}` : "",
        `**Category:** ${finding.category}`,
        `**Severity:** ${finding.severity}`,
        `**Confidence:** ${finding.confidenceLabel ?? (finding.confidence === undefined ? "Not reported" : `${(finding.confidence * 100).toFixed(0)}%`)}`,
        "",
        "### Message",
        finding.message,
        finding.suggestion ? `\n### Suggestion\n${finding.suggestion}` : "",
        "",
        "---",
        `*Auto-generated from UBS finding \`${id}\`*`,
      ].join("\n");
      try {
        const bead = await createBead(
          { title, type, priority, description, externalRef: `ubs:${id}` },
          { cwd, ...(options.agentId ? { actor: options.agentId } : {}) },
        );
        if (!bead.id?.trim())
          throw new Error("Beads did not return a confirmed issue ID");
        const result: FindingBead = {
          beadId: bead.id,
          findingId: id,
          title,
          type,
          priority,
        };
        return confirmBead.immediate(result);
      } catch (error) {
        // The external command may have committed before its response was lost.
        // Persist uncertainty instead of allowing an automatic duplicate creation.
        database
          .query(`UPDATE scanner_triage SET bead_creation_status = 'uncertain',
          bead_creation_error = ? WHERE finding_id = ? AND project_root = ?
          AND bead_json IS NULL AND bead_creation_status = 'pending'`)
          .run(error instanceof Error ? error.message : String(error), id, cwd);
        const reconciled = getTriage(id);
        if (reconciled?.bead_json && !(error instanceof FindingBeadError))
          return JSON.parse(reconciled.bead_json) as FindingBead;
        if (error instanceof FindingBeadError) throw error;
        throw new FindingBeadError(
          "BEAD_CREATION_UNCERTAIN",
          "Bead creation could not be confirmed. Inspect Beads and the mutation audit before retrying; the command may have completed.",
        );
      }
    },

    async linkBead(id, beadId): Promise<FindingBead> {
      const finding = getFinding(id);
      if (!finding)
        throw new FindingBeadError(
          "FINDING_NOT_FOUND",
          `Finding ${id} was not found`,
        );
      const issues = await showBead(beadId, { cwd });
      const bead = issues.find((issue) => issue.id === beadId);
      if (!bead || bead.external_ref !== `ubs:${id}`) {
        throw new FindingBeadError(
          "BEAD_LINK_MISMATCH",
          "The selected bead does not identify this scanner finding in this project. No link was changed.",
        );
      }
      const priorityMap = { critical: 0, high: 1, medium: 2, low: 3 };
      return confirmBead.immediate({
        beadId,
        findingId: id,
        title: bead.title,
        type:
          finding.type === "bug" || finding.type === "security"
            ? "bug"
            : "task",
        priority: bead.priority ?? priorityMap[finding.severity],
      });
    },

    getScanHistory(limit = 50): ScanHistoryEntry[] {
      const scans = database
        .query<{ result_json: string }, [string, number]>(
          "SELECT result_json FROM scanner_scans WHERE project_root = ? ORDER BY started_at DESC, rowid DESC LIMIT ?",
        )
        .all(cwd, limit)
        .map((row) => JSON.parse(row.result_json) as ScanResult);

      return scans.map((scan) => ({
        scanId: scan.scanId,
        startedAt: new Date(scan.startedAt),
        completedAt: new Date(scan.completedAt),
        durationMs: scan.durationMs,
        exitCode: scan.exitCode,
        filesScanned: scan.filesScanned,
        totalFindings: scan.summary.total,
        criticalFindings: scan.summary.critical,
        paths: scan.paths,
      }));
    },

    getScan(scanId: string): ScanResult | undefined {
      const row = database
        .query<{ result_json: string }, [string, string]>(
          "SELECT result_json FROM scanner_scans WHERE id = ? AND project_root = ?",
        )
        .get(scanId, cwd);
      if (!row) return undefined;
      const scan = JSON.parse(row.result_json) as ScanResult;
      return {
        ...scan,
        startedAt: new Date(scan.startedAt),
        completedAt: new Date(scan.completedAt),
        findings: scan.findings.map((finding) =>
          applyTriage(finding, getTriage(finding.id)),
        ),
      };
    },

    getStats(): {
      totalScans: number;
      totalFindings: number;
      openFindings: number;
      dismissedFindings: number;
    } {
      return database
        .query<ReturnType<UBSService["getStats"]>, [string, string]>(`
        SELECT (SELECT count(*) FROM scanner_scans WHERE project_root = ?) AS totalScans,
          count(*) AS totalFindings,
          COALESCE(sum(CASE WHEN COALESCE(NULLIF(t.status, 'open'), json_extract(f.finding_json, '$.status'), 'open') = 'open' THEN 1 ELSE 0 END), 0) AS openFindings,
          COALESCE(sum(CASE WHEN COALESCE(NULLIF(t.status, 'open'), json_extract(f.finding_json, '$.status'), 'open') = 'dismissed' THEN 1 ELSE 0 END), 0) AS dismissedFindings
        FROM scanner_findings f LEFT JOIN scanner_triage t
          ON t.finding_id = f.id AND t.project_root = f.project_root
        WHERE f.project_root = ?
      `)
        .get(cwd, cwd)!;
    },

    async checkHealth(): Promise<{
      available: boolean;
      version?: string;
      error?: string;
    }> {
      try {
        const proc = Bun.spawn(["ubs", "--version"], {
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, NO_COLOR: "1" },
        });

        const stdout = await new Response(proc.stdout).text();
        await proc.exited;

        if (proc.exitCode === 0) {
          return { available: true, version: stdout.trim() };
        }
        return {
          available: false,
          error: "UBS command returned non-zero exit code",
        };
      } catch (error) {
        return {
          available: false,
          error: error instanceof Error ? error.message : "UBS not found",
        };
      }
    },
  };
}

// ============================================================================
// Singleton instance
// ============================================================================

let ubsServiceInstance: UBSService | null = null;

export function getUBSService(): UBSService {
  if (!ubsServiceInstance) {
    ubsServiceInstance = createUBSService();
  }
  return ubsServiceInstance;
}

export function setUBSService(service: UBSService): void {
  ubsServiceInstance = service;
}

// ============================================================================
// Test helpers
// ============================================================================

export function _resetUBSStore(): void {
  // Reset the injectable singleton only; persisted review decisions are not a cache.
  ubsServiceInstance = null;
}
