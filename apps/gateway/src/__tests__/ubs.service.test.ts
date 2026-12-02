import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrIssue } from "@flywheel/flywheel-clients";
import { createUBSService } from "../services/ubs.service";

// UBS's combined JSON report uses a canonical finding ledger, not summary.files_scanned.
function report(overrides: Record<string, unknown> = {}) {
  return {
    project: "/projects/one",
    timestamp: "2026-12-02T00:00:00Z",
    status: "ok",
    failed_modules: [],
    scanners: [],
    totals: { files: 1, critical: 0, warning: 1, info: 0 },
    findings: [
      {
        lang: "javascript",
        rule_id: "test-null",
        category_id: "null-safety",
        severity: "warning",
        file: "src/app.ts",
        line: 42,
        col: 10,
        message: "Potential null reference",
        confidence: "high",
        remediation: "Add a null check",
        fingerprint: "0123456789abcdef",
        suppressed: false,
      },
    ],
    ...overrides,
  };
}

function stubScanner(output: () => unknown = report) {
  const invocations: Array<{ args: string[]; cwd: unknown }> = [];
  Bun.spawn = ((args: string[], options: Record<string, unknown>) => {
    invocations.push({ args, cwd: options["cwd"] });
    return {
      stdout: new Response(JSON.stringify(output())).body,
      stderr: new Response("").body,
      exited: Promise.resolve(0),
      exitCode: 0,
      kill: () => {},
    } as unknown as ReturnType<typeof Bun.spawn>;
  }) as typeof Bun.spawn;
  return invocations;
}

describe("durable scanner review", () => {
  const originalSpawn = Bun.spawn;
  let database: Database;

  beforeEach(() => {
    database = new Database(":memory:");
  });
  afterEach(() => {
    Bun.spawn = originalSpawn;
    database.close();
  });

  test("bounds scan history and unique findings without pruning other projects", async () => {
    let sequence = 0;
    stubScanner(() => {
      const output = report();
      output.findings[0]!.file = `src/file-${sequence++}.ts`;
      return output;
    });
    const other = createUBSService("/projects/two", { database });
    const otherScan = await other.runScan();
    const service = createUBSService("/projects/one", { database });
    const oldest = await service.runScan();
    for (let i = 1; i < 60; i++) await service.runScan();
    expect(service.getStats()).toEqual({
      totalScans: 50,
      totalFindings: 50,
      openFindings: 50,
      dismissedFindings: 0,
    });
    expect(service.getScan(oldest.scanId)).toBeUndefined();
    expect(other.getScan(otherScan.scanId)?.findings).toHaveLength(1);
    expect(other.getStats().totalScans).toBe(1);
  });

  test("identical rescans reuse finding identity, but different rules, languages or projects do not", async () => {
    const output = report();
    stubScanner(() => output);
    const service = createUBSService("/projects/one", { database });
    const first = (await service.runScan()).findings[0]!;
    output.findings[0]!.file = "/projects/one/src/app.ts";
    expect((await service.runScan()).findings[0]!.id).toBe(first.id);
    expect(service.getFindings()).toHaveLength(1);
    const other = createUBSService("/projects/two", { database });
    expect(other.getFinding(first.id)).toBeUndefined();
    expect((await other.runScan()).findings[0]!.id).not.toBe(first.id);
    output.findings[0]!.rule_id = "another-rule";
    expect((await service.runScan()).findings[0]!.id).not.toBe(first.id);
    expect(service.getFindings()).toHaveLength(2);
    output.findings[0]!.rule_id = "test-null";
    output.findings[0]!.lang = "typescript";
    const otherLanguage = (await service.runScan()).findings[0]!;
    expect(otherLanguage.id).not.toBe(first.id);
    expect(otherLanguage.language).toBe("typescript");
    expect(service.getFindings()).toHaveLength(3);
  });

  test("dismissals, dates, history and bead links survive closing and reopening SQLite", async () => {
    const file = join(
      mkdtempSync(join(tmpdir(), "scanner-review-")),
      "scanner.db",
    );
    const connection = new Database(file);
    stubScanner();
    const createBead = mock(async () => ({
      id: "bd-saved",
      title: "Saved finding",
    }));
    const firstService = createUBSService("/projects/one", {
      database: connection,
      createBead,
    });
    const scan = await firstService.runScan();
    const finding = scan.findings[0]!;
    expect(
      firstService.dismissFinding(
        finding.id,
        " Reviewer ",
        " Intentional pattern ",
      ),
    ).toBe(true);
    await firstService.createBead(finding.id);
    connection.close();

    const reopened = new Database(file);
    try {
      const service = createUBSService("/projects/one", {
        database: reopened,
        createBead,
      });
      expect(service.getScanHistory()[0]?.startedAt).toBeInstanceOf(Date);
      expect(service.getScan(scan.scanId)?.completedAt).toBeInstanceOf(Date);
      const persisted = service.getFinding(finding.id)!;
      expect(persisted).toMatchObject({
        status: "dismissed",
        dismissedBy: "Reviewer",
        dismissReason: "Intentional pattern",
        beadId: "bd-saved",
        beadCreationStatus: "created",
      });
      expect(persisted.dismissedAt).toBeInstanceOf(Date);
      expect((await service.runScan()).findings[0]).toMatchObject({
        id: finding.id,
        status: "dismissed",
        beadId: "bd-saved",
      });
      expect((await service.createBead(finding.id)).beadId).toBe("bd-saved");
      expect(createBead).toHaveBeenCalledTimes(1);
    } finally {
      reopened.close();
    }
  });

  test("review decisions survive history retention and are reapplied on a later rescan", async () => {
    const output = report();
    stubScanner(() => output);
    const service = createUBSService("/projects/one", { database });
    const finding = (await service.runScan()).findings[0]!;
    service.dismissFinding(finding.id, "reviewer", "Reviewed");
    for (let i = 0; i < 51; i++) {
      output.findings[0]!.file = `src/other-${i}.ts`;
      await service.runScan();
    }
    expect(service.getFinding(finding.id)).toBeUndefined();
    output.findings[0]!.file = "src/app.ts";
    expect((await service.runScan()).findings[0]).toMatchObject({
      id: finding.id,
      status: "dismissed",
      dismissReason: "Reviewed",
    });
  });

  test("queries severity, status and literal file filters before stable pagination", async () => {
    const base = report().findings[0]!;
    stubScanner(() =>
      report({
        totals: { files: 3, critical: 2, warning: 1, info: 0 },
        findings: [
          { ...base, file: "src/a.ts", severity: "warning" },
          { ...base, file: "src/b_%.ts", severity: "critical" },
          { ...base, file: "src/c.ts", severity: "critical" },
        ],
      }),
    );
    const service = createUBSService("/projects/one", { database });
    await service.runScan();
    expect(
      service.getFindings({ limit: 1 }).map((finding) => finding.file),
    ).toEqual(["src/b_%.ts"]);
    expect(
      service
        .getFindings({ limit: 1, offset: 1 })
        .map((finding) => finding.file),
    ).toEqual(["src/c.ts"]);
    expect(service.getFindings({ file: "_%" })).toHaveLength(1);
    const critical = service.getFindings({ severity: "critical" });
    service.dismissFinding(critical[0]!.id, "reviewer", "Reviewed");
    expect(
      service.getFindings({ severity: "critical", status: "open" }),
    ).toHaveLength(1);
    expect(service.getStats()).toMatchObject({
      totalFindings: 3,
      openFindings: 2,
      dismissedFindings: 1,
    });
  });

  test("creates through the project-aware service and does not repeat a completed mutation", async () => {
    const invocations = stubScanner();
    const createBead = mock(async () => ({
      id: "bd-created",
      title: "Confirmed",
    }));
    const service = createUBSService("/projects/one", { database, createBead });
    const finding = (await service.runScan()).findings[0]!;
    const result = await service.createBead(finding.id, {
      priority: 0,
      agentId: "Reviewer",
    });
    expect(invocations[0]?.cwd).toBe("/projects/one");
    expect(createBead).toHaveBeenCalledWith(
      expect.objectContaining({
        priority: 0,
        externalRef: `ubs:${finding.id}`,
        description: expect.stringContaining("Add a null check"),
      }),
      { cwd: "/projects/one", actor: "Reviewer" },
    );
    expect(result).toMatchObject({
      beadId: "bd-created",
      findingId: finding.id,
      priority: 0,
    });
    expect(await service.createBead(finding.id, { priority: 4 })).toEqual(
      result,
    );
    expect(createBead).toHaveBeenCalledTimes(1);
  });

  test("two connections cannot run concurrent creation for one finding", async () => {
    const file = join(
      mkdtempSync(join(tmpdir(), "scanner-claim-")),
      "scanner.db",
    );
    const firstDb = new Database(file);
    const secondDb = new Database(file);
    let finish!: (issue: BrIssue) => void;
    const createBead = mock(
      () =>
        new Promise<BrIssue>((resolve) => {
          finish = resolve;
        }),
    );
    stubScanner();
    try {
      const first = createUBSService("/projects/one", {
        database: firstDb,
        createBead,
      });
      const second = createUBSService("/projects/one", {
        database: secondDb,
        createBead,
      });
      const finding = (await first.runScan()).findings[0]!;
      const pending = first.createBead(finding.id);
      await expect(second.createBead(finding.id)).rejects.toMatchObject({
        code: "BEAD_CREATION_IN_PROGRESS",
      });
      expect(second.getFinding(finding.id)?.beadCreationStatus).toBe("pending");
      second.dismissFinding(finding.id, "reviewer", "Confirmed false positive");
      finish({ id: "bd-once", title: "Finding" });
      await pending;
      expect(second.getFinding(finding.id)).toMatchObject({
        status: "dismissed",
        beadId: "bd-once",
      });
      expect((await second.createBead(finding.id)).beadId).toBe("bd-once");
      expect(createBead).toHaveBeenCalledTimes(1);
    } finally {
      firstDb.close();
      secondDb.close();
    }
  });

  test("an uncertain command is not replayed, and only a matching project bead can reconcile it", async () => {
    stubScanner();
    const createBead = mock(async (): Promise<BrIssue> => {
      throw new Error("Response lost after commit");
    });
    const showBead = mock(
      async (): Promise<BrIssue[]> => [
        {
          id: "bd-existing",
          title: "Unrelated",
          external_ref: "ubs:another-finding",
        },
      ],
    );
    const service = createUBSService("/projects/one", {
      database,
      createBead,
      showBead,
    });
    const finding = (await service.runScan()).findings[0]!;
    await expect(service.createBead(finding.id)).rejects.toMatchObject({
      code: "BEAD_CREATION_UNCERTAIN",
    });
    const reopenedService = createUBSService("/projects/one", {
      database,
      createBead,
      showBead,
    });
    await expect(reopenedService.createBead(finding.id)).rejects.toMatchObject({
      code: "BEAD_CREATION_UNCERTAIN",
    });
    expect(createBead).toHaveBeenCalledTimes(1);
    await expect(
      reopenedService.linkBead(finding.id, "bd-existing"),
    ).rejects.toMatchObject({ code: "BEAD_LINK_MISMATCH" });
    expect(reopenedService.getFinding(finding.id)?.beadCreationStatus).toBe(
      "uncertain",
    );
    showBead.mockResolvedValue([
      {
        id: "bd-existing",
        title: "Recovered",
        external_ref: `ubs:${finding.id}`,
        priority: 2,
      },
    ]);
    expect(
      await reopenedService.linkBead(finding.id, "bd-existing"),
    ).toMatchObject({ beadId: "bd-existing", title: "Recovered", priority: 2 });
    expect(showBead).toHaveBeenLastCalledWith("bd-existing", {
      cwd: "/projects/one",
    });
    expect(reopenedService.getFinding(finding.id)?.beadCreationStatus).toBe(
      "created",
    );
    expect(createBead).toHaveBeenCalledTimes(1);
  });

  test("late creation failure cannot erase a confirmed recovery", async () => {
    stubScanner();
    let fail!: (error: Error) => void;
    let findingId = "";
    const service = createUBSService("/projects/one", {
      database,
      createBead: () =>
        new Promise<BrIssue>((_resolve, reject) => {
          fail = reject;
        }),
      showBead: async () => [
        {
          id: "bd-recovered",
          title: "Recovered",
          external_ref: `ubs:${findingId}`,
        },
      ],
    });
    findingId = (await service.runScan()).findings[0]!.id;
    const pending = service.createBead(findingId);
    await service.linkBead(findingId, "bd-recovered");
    fail(new Error("Lost response"));
    expect((await pending).beadId).toBe("bd-recovered");
    expect(service.getFinding(findingId)).toMatchObject({
      beadId: "bd-recovered",
      beadCreationStatus: "created",
    });
  });

  test("missing IDs never become successful creation responses", async () => {
    stubScanner();
    const createBead = mock(async () => ({
      id: "",
      title: "Malformed result",
    }));
    const service = createUBSService("/projects/one", { database, createBead });
    const finding = (await service.runScan()).findings[0]!;
    await expect(service.createBead(finding.id)).rejects.toMatchObject({
      code: "BEAD_CREATION_UNCERTAIN",
    });
    expect(service.getFinding(finding.id)).toMatchObject({
      beadCreationStatus: "uncertain",
    });
    expect(service.getFinding(finding.id)?.beadId).toBeUndefined();
    await expect(service.createBead("unknown")).rejects.toMatchObject({
      code: "FINDING_NOT_FOUND",
    });
    expect(createBead).toHaveBeenCalledTimes(1);
  });

  test("suppression and textual confidence are preserved without fabricating a percentage", async () => {
    const output = report();
    output.findings[0]!.suppressed = true;
    stubScanner(() => output);
    const service = createUBSService("/projects/one", { database });
    const finding = (await service.runScan()).findings[0]!;
    expect(finding).toMatchObject({
      status: "dismissed",
      confidenceLabel: "high",
      suppressed: true,
    });
    expect(finding.confidence).toBeUndefined();
    expect(service.getFindings({ status: "open" })).toHaveLength(0);
    expect(service.getStats().dismissedFindings).toBe(1);
    output.findings[0]!.suppressed = false;
    await service.runScan();
    expect(service.getFindings({ status: "open" })).toHaveLength(1);
  });

  test("malformed or partial output never becomes a clean scan", async () => {
    stubScanner(() => ({ unexpected: "format" }));
    const service = createUBSService("/projects/one", { database });
    const invalid = await service.runScan();
    expect(invalid.status).toBe("error");
    expect(service.getFindings()).toHaveLength(0);
    stubScanner(() =>
      report({
        status: "partial",
        failed_modules: [
          {
            language: "python",
            status: "timeout",
            message: "Module timed out",
          },
        ],
      }),
    );
    const partial = await service.runScan();
    expect(partial.status).toBe("error");
    expect(partial.error).toBeTruthy();
    expect(partial.findings).toHaveLength(1);
    expect(service.getScan(partial.scanId)?.status).toBe("error");
  });
});
