import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sqlite } from "../db";
import { conflicts as conflictsRoutes } from "../routes/conflicts";
import {
  _clearAllGitData,
  _evictGitCacheForTesting,
  assignBranch,
  type BranchAssignment,
  coordinateSync,
  getAssignment,
  getBranchAssignments,
  getGitGraph,
  getGitStats,
  getMergeBase,
  getOverlappingFiles,
  predictConflicts,
  recordSyncResult,
  releaseBranch,
  renewAssignment,
  updateAssignmentStatus,
} from "../services/git.service";

let repositoryPath: string;
let rootCommit: string;
let indexSequence = 0;
const sharedPath = "shared.txt";
const unusualPath = "path with spaces\nand newline.txt";
const baseLines = `${Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n")}\n`;

function git(
  args: string[],
  options: { input?: string; index?: string; cwd?: string } = {},
): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: options.cwd ?? repositoryPath,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Gateway Tests",
      GIT_AUTHOR_EMAIL: "gateway@example.invalid",
      GIT_COMMITTER_NAME: "Gateway Tests",
      GIT_COMMITTER_EMAIL: "gateway@example.invalid",
      ...(options.index && { GIT_INDEX_FILE: options.index }),
    },
    stdin: options.input === undefined ? "ignore" : Buffer.from(options.input),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0)
    throw new Error(new TextDecoder().decode(result.stderr));
  return new TextDecoder().decode(result.stdout).trimEnd();
}

/** Build fixture commits through a private index, leaving the worktree alone. */
function commitFiles(
  branch: string,
  parent: string,
  files: Record<string, string | null>,
): string {
  const index = join(repositoryPath, ".git", `test-index-${indexSequence++}`);
  git(["read-tree", parent], { index });
  for (const [path, content] of Object.entries(files)) {
    if (content === null) {
      git(["update-index", "--force-remove", "--", path], { index });
    } else {
      const blob = git(["hash-object", "-w", "--stdin"], { input: content });
      git(["update-index", "--add", "--cacheinfo", "100644", blob, path], {
        index,
      });
    }
  }
  const tree = git(["write-tree"], { index });
  const commit = git([
    "commit-tree",
    tree,
    "-p",
    parent,
    "-m",
    `Changes on ${branch}`,
  ]);
  git(["update-ref", `refs/heads/${branch}`, commit]);
  return commit;
}

function registerCheckout(id: string, path = repositoryPath): void {
  sqlite
    .query(`INSERT OR REPLACE INTO fleet_repos
    (id, owner, name, full_name, url, local_path, is_cloned, default_branch, added_at)
    VALUES (?, 'tests', ?, ?, 'https://example.invalid/repository', ?, 1, 'main', ?)`)
    .run(id, id, `tests/${id}`, path, Date.now());
}

describe("Git Coordination Service", () => {
  beforeAll(() => {
    repositoryPath = mkdtempSync(join(tmpdir(), "flywheel-git-analysis-"));
    git(["init", "--initial-branch=main"]);
    writeFileSync(join(repositoryPath, sharedPath), baseLines);
    writeFileSync(join(repositoryPath, unusualPath), "base\n");
    writeFileSync(join(repositoryPath, "delete-me.txt"), "base\n");
    writeFileSync(join(repositoryPath, "binary.dat"), "\0base\0");
    git(["add", "."]);
    git(["commit", "-m", "Initial fixture"]);
    rootCommit = git(["rev-parse", "HEAD"]);
    for (const branch of ["a", "b", "c"]) {
      commitFiles(`feature/${branch}`, rootCommit, {
        [sharedPath]: baseLines.replace(
          "line 1\n",
          `${branch} changed line 1\n`,
        ),
        [`${branch}.txt`]: `${branch}\n`,
      });
    }
    git(["branch", "feature/test", rootCommit]);
    git(["branch", "feature/alpha", "feature/a"]);
    git(["branch", "feature/beta", "feature/b"]);
    registerCheckout("repo-1");
    registerCheckout("repo-persist");
  });

  beforeEach(() => {
    _clearAllGitData();
  });

  afterEach(() => {
    _clearAllGitData();
  });

  describe("assignBranch", () => {
    test("creates a new branch assignment", async () => {
      const result = await assignBranch({
        repositoryId: "repo-1",
        agentId: "agent-1",
        branchName: "feature/test",
        baseBranch: "main",
      });

      expect(result.granted).toBe(true);
      expect(result.assignment).not.toBeNull();
      expect(result.assignment?.branchName).toBe("feature/test");
      expect(result.assignment?.agentId).toBe("agent-1");
      expect(result.assignment?.status).toBe("active");
    });

    test("allows same agent to reassign same branch", async () => {
      const first = await assignBranch({
        repositoryId: "repo-1",
        agentId: "agent-1",
        branchName: "feature/test",
      });

      const second = await assignBranch({
        repositoryId: "repo-1",
        agentId: "agent-1",
        branchName: "feature/test",
      });

      expect(second.granted).toBe(true);
      expect(second.assignment?.id).toBe(first.assignment?.id);
    });

    test("prevents different agent from taking assigned branch", async () => {
      await assignBranch({
        repositoryId: "repo-1",
        agentId: "agent-1",
        branchName: "feature/test",
      });

      const result = await assignBranch({
        repositoryId: "repo-1",
        agentId: "agent-2",
        branchName: "feature/test",
      });

      expect(result.granted).toBe(false);
      expect(result.error).toContain("already assigned");
      expect(result.existingAssignment).toBeDefined();
    });

    test("allows different agents for different branches", async () => {
      const first = await assignBranch({
        repositoryId: "repo-1",
        agentId: "agent-1",
        branchName: "feature/a",
      });

      const second = await assignBranch({
        repositoryId: "repo-1",
        agentId: "agent-2",
        branchName: "feature/b",
      });

      expect(first.granted).toBe(true);
      expect(second.granted).toBe(true);
    });

    test("caps TTL at maximum value", async () => {
      const result = await assignBranch({
        repositoryId: "repo-1",
        agentId: "agent-1",
        branchName: "feature/test",
        ttlMs: 24 * 60 * 60 * 1000, // 24 hours (over max)
      });

      expect(result.granted).toBe(true);
      // Max is 4 hours
      const maxTtl = 4 * 60 * 60 * 1000;
      const actualTtl =
        result.assignment!.expiresAt.getTime() -
        result.assignment!.assignedAt.getTime();
      expect(actualTtl).toBeLessThanOrEqual(maxTtl + 1000); // 1s tolerance
    });

    test("stores metadata in assignment", async () => {
      const result = await assignBranch({
        repositoryId: "repo-1",
        agentId: "agent-1",
        branchName: "feature/test",
        taskId: "task-123",
        taskDescription: "Implement new feature",
        reservedPatterns: ["src/**/*.ts"],
      });

      expect(result.assignment?.metadata.taskId).toBe("task-123");
      expect(result.assignment?.metadata.taskDescription).toBe(
        "Implement new feature",
      );
      expect(result.assignment?.metadata.reservedPatterns).toEqual([
        "src/**/*.ts",
      ]);
    });

    test("rejects empty branch name", async () => {
      const result = await assignBranch({
        repositoryId: "repo-1",
        agentId: "agent-1",
        branchName: "",
      });

      expect(result.granted).toBe(false);
      expect(result.error).toBe("Branch name is required");
    });
  });

  describe("releaseBranch", () => {
    test("releases an assignment by specific branch", async () => {
      await assignBranch({
        repositoryId: "repo-1",
        agentId: "agent-1",
        branchName: "feature/test",
      });

      const result = await releaseBranch({
        repositoryId: "repo-1",
        agentId: "agent-1",
        branchName: "feature/test",
      });

      expect(result.released).toBe(true);
      expect(result.releasedAssignments.length).toBe(1);
    });

    test("releases all assignments for agent when no branch specified", async () => {
      await assignBranch({
        repositoryId: "repo-1",
        agentId: "agent-1",
        branchName: "feature/a",
      });

      await assignBranch({
        repositoryId: "repo-1",
        agentId: "agent-1",
        branchName: "feature/b",
      });

      const result = await releaseBranch({
        repositoryId: "repo-1",
        agentId: "agent-1",
      });

      expect(result.released).toBe(true);
      expect(result.releasedAssignments.length).toBe(2);
    });

    test("returns error for non-existent branch assignment", async () => {
      const result = await releaseBranch({
        repositoryId: "repo-1",
        agentId: "agent-1",
        branchName: "nonexistent",
      });

      expect(result.released).toBe(false);
      expect(result.error).toBe("No matching assignment found");
    });

    test("does not release other agent's assignments", async () => {
      await assignBranch({
        repositoryId: "repo-1",
        agentId: "agent-1",
        branchName: "feature/test",
      });

      const result = await releaseBranch({
        repositoryId: "repo-1",
        agentId: "agent-2",
        branchName: "feature/test",
      });

      expect(result.released).toBe(false);

      // Verify still assigned to agent-1
      const assignments = await getBranchAssignments("repo-1");
      expect(assignments.length).toBe(1);
      expect(assignments[0]?.agentId).toBe("agent-1");
    });
  });

  describe("renewAssignment", () => {
    test("extends assignment expiration", async () => {
      const { assignment } = await assignBranch({
        repositoryId: "repo-1",
        agentId: "agent-1",
        branchName: "feature/test",
      });

      const originalExpiry = assignment!.expiresAt;

      const result = await renewAssignment({
        assignmentId: assignment!.id,
        agentId: "agent-1",
        additionalTtlMs: 30 * 60 * 1000, // 30 minutes
      });

      expect(result.renewed).toBe(true);
      expect(result.newExpiresAt!.getTime()).toBeGreaterThan(
        originalExpiry.getTime(),
      );
    });

    test("rejects renewal by non-holder", async () => {
      const { assignment } = await assignBranch({
        repositoryId: "repo-1",
        agentId: "agent-1",
        branchName: "feature/test",
      });

      const result = await renewAssignment({
        assignmentId: assignment!.id,
        agentId: "agent-2",
      });

      expect(result.renewed).toBe(false);
      expect(result.error).toContain("does not hold");
    });

    test("returns error for non-existent assignment", async () => {
      const result = await renewAssignment({
        assignmentId: "nonexistent",
        agentId: "agent-1",
      });

      expect(result.renewed).toBe(false);
      expect(result.error).toBe("Assignment not found");
    });
  });

  describe("getBranchAssignments", () => {
    test("returns all active assignments for repository", async () => {
      await assignBranch({
        repositoryId: "repo-1",
        agentId: "agent-1",
        branchName: "feature/a",
      });

      await assignBranch({
        repositoryId: "repo-1",
        agentId: "agent-2",
        branchName: "feature/b",
      });

      const assignments = await getBranchAssignments("repo-1");

      expect(assignments.length).toBe(2);
    });

    test("filters by agentId", async () => {
      await assignBranch({
        repositoryId: "repo-1",
        agentId: "agent-1",
        branchName: "feature/a",
      });

      await assignBranch({
        repositoryId: "repo-1",
        agentId: "agent-2",
        branchName: "feature/b",
      });

      const assignments = await getBranchAssignments("repo-1", {
        agentId: "agent-1",
      });

      expect(assignments.length).toBe(1);
      expect(assignments[0]?.agentId).toBe("agent-1");
    });

    test("returns empty array for repository with no assignments", async () => {
      const assignments = await getBranchAssignments("repo-1");
      expect(assignments).toEqual([]);
    });
  });

  describe("updateAssignmentStatus", () => {
    test("updates status to merged", async () => {
      const { assignment } = await assignBranch({
        repositoryId: "repo-1",
        agentId: "agent-1",
        branchName: "feature/test",
      });

      const updated = await updateAssignmentStatus(
        assignment!.id,
        "merged",
        "agent-1",
      );

      expect(updated).toBe(true);

      const current = await getAssignment(assignment!.id);
      expect(current?.status).toBe("merged");
    });

    test("rejects status update by non-holder", async () => {
      const { assignment } = await assignBranch({
        repositoryId: "repo-1",
        agentId: "agent-1",
        branchName: "feature/test",
      });

      const updated = await updateAssignmentStatus(
        assignment!.id,
        "merged",
        "agent-2",
      );

      expect(updated).toBe(false);
    });
  });

  describe("predictConflicts", () => {
    test("returns no conflicts for a branch and its ancestor regardless of reservations", async () => {
      await assignBranch({
        repositoryId: "repo-1",
        agentId: "agent-1",
        branchName: "feature/a",
        reservedPatterns: ["src/a/**"],
      });

      await assignBranch({
        repositoryId: "repo-1",
        agentId: "agent-2",
        branchName: "feature/b",
        reservedPatterns: ["src/b/**"],
      });

      const prediction = await predictConflicts({
        repositoryId: "repo-1",
        branchA: "feature/a",
        branchB: "main",
      });

      expect(prediction.hasConflicts).toBe(false);
      expect(prediction.severity).toBe("none");
    });

    test("detects committed content conflicts independently of reserved patterns", async () => {
      await assignBranch({
        repositoryId: "repo-1",
        agentId: "agent-1",
        branchName: "feature/a",
        reservedPatterns: ["src/shared/**", "src/utils/**"],
      });

      await assignBranch({
        repositoryId: "repo-1",
        agentId: "agent-2",
        branchName: "feature/b",
        reservedPatterns: ["src/shared/**", "src/models/**"],
      });

      const prediction = await predictConflicts({
        repositoryId: "repo-1",
        branchA: "feature/a",
        branchB: "feature/b",
      });

      expect(prediction.hasConflicts).toBe(true);
      expect(prediction.conflictingFiles).toEqual([sharedPath]);
      expect(prediction.details.commonAncestor).toBe(rootCommit);
      expect(prediction.details.changesInA).toBe(2);
      expect(prediction.details.changesInB).toBe(2);
    });

    test("caches predictions for 5 minutes", async () => {
      await assignBranch({
        repositoryId: "repo-1",
        agentId: "agent-1",
        branchName: "feature/a",
        reservedPatterns: ["src/**"],
      });

      await assignBranch({
        repositoryId: "repo-1",
        agentId: "agent-2",
        branchName: "feature/b",
        reservedPatterns: ["src/**"],
      });

      const first = await predictConflicts({
        repositoryId: "repo-1",
        branchA: "feature/a",
        branchB: "feature/b",
      });

      const second = await predictConflicts({
        repositoryId: "repo-1",
        branchA: "feature/a",
        branchB: "feature/b",
      });

      // Same prediction ID means it was cached
      expect(second.id).toBe(first.id);
    });
  });

  describe("getOverlappingFiles", () => {
    test("finds actual overlapping files across branches", async () => {
      await assignBranch({
        repositoryId: "repo-1",
        agentId: "agent-1",
        branchName: "feature/a",
        reservedPatterns: ["src/shared/**", "src/utils/**"],
      });

      await assignBranch({
        repositoryId: "repo-1",
        agentId: "agent-2",
        branchName: "feature/b",
        reservedPatterns: ["src/shared/**", "src/models/**"],
      });

      await assignBranch({
        repositoryId: "repo-1",
        agentId: "agent-3",
        branchName: "feature/c",
        reservedPatterns: ["src/shared/**"],
      });

      const report = await getOverlappingFiles({
        repositoryId: "repo-1",
        branches: ["feature/a", "feature/b", "feature/c"],
      });

      expect(report.overlappingFiles.length).toBeGreaterThan(0);
      const sharedFile = report.overlappingFiles.find(
        (f) => f.path === sharedPath,
      );
      expect(sharedFile?.modifiedIn.length).toBe(3);
      expect(sharedFile?.risk).toBe("high");
    });
  });

  describe("real repository analysis", () => {
    test("distinguishes same-file overlap from an actual merge conflict", async () => {
      commitFiles("clean/first", rootCommit, {
        [sharedPath]: baseLines.replace("line 1\n", "first change\n"),
      });
      commitFiles("clean/last", rootCommit, {
        [sharedPath]: baseLines.replace("line 40\n", "last change\n"),
      });
      const result = await predictConflicts({
        repositoryId: "repo-1",
        branchA: "clean/first",
        branchB: "clean/last",
      });
      expect(result.hasConflicts).toBe(false);
      expect(result.conflictingFiles).toEqual([]);
      expect(result.details.overlappingFiles).toEqual([sharedPath]);
      expect(result.recommendation).toContain("Review");
    });

    test("detects delete/modify and binary conflicts with no reservations", async () => {
      commitFiles("conflict/delete", rootCommit, {
        "delete-me.txt": null,
        "binary.dat": "\0left\0",
      });
      commitFiles("conflict/modify", rootCommit, {
        "delete-me.txt": "changed\n",
        "binary.dat": "\0right\0",
      });
      const result = await predictConflicts({
        repositoryId: "repo-1",
        branchA: "conflict/delete",
        branchB: "conflict/modify",
      });
      expect(result.hasConflicts).toBe(true);
      expect(result.conflictingFiles.sort()).toEqual([
        "binary.dat",
        "delete-me.txt",
      ]);
    });

    test("detects rename/modify conflicts using Git's merge engine", async () => {
      commitFiles("rename/left", rootCommit, {
        [sharedPath]: null,
        "renamed.txt": baseLines.replace("line 1\n", "left change\n"),
      });
      commitFiles("rename/right", rootCommit, {
        [sharedPath]: baseLines.replace("line 1\n", "right change\n"),
      });
      const result = await predictConflicts({
        repositoryId: "repo-1",
        branchA: "rename/left",
        branchB: "rename/right",
      });
      expect(result.hasConflicts).toBe(true);
      expect(result.conflictingFiles).toContain("renamed.txt");
    });

    test("preserves paths containing whitespace and newlines", async () => {
      commitFiles("odd/left", rootCommit, { [unusualPath]: "left\n" });
      commitFiles("odd/right", rootCommit, { [unusualPath]: "right\n" });
      const result = await predictConflicts({
        repositoryId: "repo-1",
        branchA: "odd/left",
        branchB: "odd/right",
      });
      expect(result.conflictingFiles).toEqual([unusualPath]);
      expect(result.details.overlappingFiles).toEqual([unusualPath]);
    });

    test("resolves branches explicitly when tags share their names", async () => {
      git(["branch", "shadow/a", "refs/heads/feature/a"]);
      git(["tag", "shadow/a", rootCommit]);
      git(["tag", "main", rootCommit]);
      await assignBranch({
        repositoryId: "repo-1",
        agentId: "shadow-agent",
        branchName: "shadow/a",
      });
      const prediction = await predictConflicts({
        repositoryId: "repo-1",
        branchA: "shadow/a",
        branchB: "feature/b",
      });
      expect(prediction.hasConflicts).toBe(true);
      expect(prediction.details.branchACommit).toBe(
        git(["rev-parse", "refs/heads/shadow/a"]),
      );
      expect((await getMergeBase("repo-1", "shadow/a", "main")).aheadBy).toBe(
        1,
      );
      const graph = await getGitGraph("repo-1", {
        branches: ["shadow/a", "main"],
      });
      expect(
        graph.branches.find((branch) => branch.name === "shadow/a"),
      ).toMatchObject({
        assignedTo: "shadow-agent",
      });
      expect(
        graph.branches.find((branch) => branch.name === "main")?.isDefault,
      ).toBe(true);
      await expect(
        getMergeBase("repo-1", "refs/tags/shadow/a", "main"),
      ).rejects.toMatchObject({ code: "INVALID_BRANCH" });
      expect(
        (await getMergeBase("repo-1", "refs/heads/shadow/a", "main")).aheadBy,
      ).toBe(1);
    });

    test("rechecks branch tips before reusing a prediction or divergence cache", async () => {
      git(["branch", "mutable", "feature/a"]);
      const before = await predictConflicts({
        repositoryId: "repo-1",
        branchA: "mutable",
        branchB: "feature/b",
      });
      const divergence = await getMergeBase("repo-1", "mutable", "main");
      expect(before.hasConflicts).toBe(true);
      expect(divergence.aheadBy).toBe(1);
      git(["update-ref", "refs/heads/mutable", rootCommit]);
      const after = await predictConflicts({
        repositoryId: "repo-1",
        branchA: "mutable",
        branchB: "feature/b",
      });
      expect(after.id).not.toBe(before.id);
      expect(after.hasConflicts).toBe(false);
      expect(after.details.changesInA).toBe(0);
      expect((await getMergeBase("repo-1", "mutable", "main")).aheadBy).toBe(0);
    });

    test("keeps directional details when the branch order is reversed", async () => {
      const forward = await predictConflicts({
        repositoryId: "repo-1",
        branchA: "main",
        branchB: "feature/a",
      });
      const reverse = await predictConflicts({
        repositoryId: "repo-1",
        branchA: "feature/a",
        branchB: "main",
      });
      expect(forward.details.changesInA).toBe(0);
      expect(reverse.branchA).toBe("feature/a");
      expect(reverse.details.changesInA).toBe(2);
      expect(reverse.details.changesInB).toBe(0);
    });

    test("reports real ahead/behind counts for diverged branches", async () => {
      const result = await getMergeBase("repo-1", "feature/a", "feature/b");
      expect(result.mergeBase).toBe(rootCommit);
      expect(result.aheadBy).toBe(1);
      expect(result.behindBy).toBe(1);
      expect(result.diverged).toBe(true);
    });

    test("leaves dirty files, index, branch refs, and HEAD untouched", async () => {
      writeFileSync(
        join(repositoryPath, "untracked.txt"),
        "uncommitted data\n",
      );
      writeFileSync(join(repositoryPath, sharedPath), "staged changes\n");
      git(["add", "--", sharedPath]);
      writeFileSync(join(repositoryPath, sharedPath), "unstaged changes\n");
      const before = {
        status: git(["status", "--porcelain=v1", "-z"]),
        index: git(["ls-files", "--stage", "-z"]),
        refs: git(["show-ref"]),
        head: git(["rev-parse", "HEAD"]),
      };
      await predictConflicts({
        repositoryId: "repo-1",
        branchA: "feature/a",
        branchB: "feature/b",
      });
      expect(git(["status", "--porcelain=v1", "-z"])).toBe(before.status);
      expect(git(["ls-files", "--stage", "-z"])).toBe(before.index);
      expect(git(["show-ref"])).toBe(before.refs);
      expect(git(["rev-parse", "HEAD"])).toBe(before.head);
      expect(await Bun.file(join(repositoryPath, "untracked.txt")).text()).toBe(
        "uncommitted data\n",
      );
      expect(await Bun.file(join(repositoryPath, sharedPath)).text()).toBe(
        "unstaged changes\n",
      );
    });

    test("fails explicitly for missing repos, branches, invalid names, and unrelated histories", async () => {
      await expect(getGitGraph("missing-repo")).rejects.toMatchObject({
        code: "REPOSITORY_NOT_FOUND",
        status: 404,
      });
      await expect(
        getMergeBase("repo-1", "missing-branch", "main"),
      ).rejects.toMatchObject({ code: "BRANCH_NOT_FOUND" });
      await expect(
        getMergeBase("repo-1", "--all", "main"),
      ).rejects.toMatchObject({ code: "INVALID_BRANCH" });
      await expect(
        getMergeBase("repo-1", "main~1", "main"),
      ).rejects.toMatchObject({ code: "INVALID_BRANCH" });
      const unrelated = git([
        "commit-tree",
        git(["rev-parse", "main^{tree}"]),
        "-m",
        "Unrelated root",
      ]);
      git(["update-ref", "refs/heads/unrelated", unrelated]);
      await expect(
        predictConflicts({
          repositoryId: "repo-1",
          branchA: "main",
          branchB: "unrelated",
        }),
      ).rejects.toMatchObject({ code: "UNRELATED_HISTORIES", status: 409 });
    });

    test("deduplicates branches in overlap reports", async () => {
      const report = await getOverlappingFiles({
        repositoryId: "repo-1",
        branches: ["feature/a", "feature/a", "feature/b"],
      });
      expect(report.branches).toEqual(["feature/a", "feature/b"]);
      expect(report.overlappingFiles).toEqual([
        {
          path: sharedPath,
          modifiedIn: ["feature/a", "feature/b"],
          risk: "medium",
        },
      ]);
    });

    test("returns actual commit graph nodes and bounded parent edges", async () => {
      const graph = await getGitGraph("repo-1", {
        branches: ["feature/a"],
        maxCommits: 2,
      });
      const tip = git(["rev-parse", "feature/a"]);
      expect(graph.nodes.map((node) => node.sha)).toEqual([tip, rootCommit]);
      expect(graph.nodes[0]?.message).toBe("Changes on feature/a");
      expect(graph.nodes[0]?.author).toBe("Gateway Tests");
      expect(graph.nodes[0]?.date.getTime()).toBeGreaterThan(0);
      expect(graph.nodes[1]?.isHead).toBe(true);
      expect(graph.edges).toEqual([{ from: tip, to: rootCommit }]);
      expect(graph.branches.map((branch) => branch.name)).toEqual([
        "feature/a",
      ]);
      const bounded = await getGitGraph("repo-1", {
        branches: ["feature/a"],
        maxCommits: 1,
      });
      expect(bounded.nodes).toHaveLength(1);
      expect(bounded.edges).toEqual([]);
      await expect(
        getGitGraph("repo-1", { maxCommits: -1 }),
      ).rejects.toMatchObject({ code: "INVALID_LIMIT" });
    });

    test("returns an empty graph for an unborn repository", async () => {
      const emptyPath = mkdtempSync(join(tmpdir(), "flywheel-git-empty-"));
      git(["init", "--initial-branch=main"], { cwd: emptyPath });
      registerCheckout("repo-empty", emptyPath);
      expect(await getGitGraph("repo-empty")).toEqual({
        nodes: [],
        edges: [],
        branches: [],
      });
    });

    test("exposes real analysis and actionable errors through REST", async () => {
      const prediction = await conflictsRoutes.request("/git/predict", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          repositoryId: "repo-1",
          branchA: "feature/a",
          branchB: "feature/b",
        }),
      });
      expect(prediction.status).toBe(200);
      expect((await prediction.json()).data.hasConflicts).toBe(true);
      const divergence = await conflictsRoutes.request(
        "/git/merge-base/repo-1?branch=feature%2Fa&target=main",
      );
      expect(divergence.status).toBe(200);
      expect((await divergence.json()).data.aheadBy).toBe(1);
      expect(
        (await conflictsRoutes.request("/git/graph/repo-1?maxCommits=50oops"))
          .status,
      ).toBe(400);
      expect(
        (await conflictsRoutes.request("/git/graph/missing-repo")).status,
      ).toBe(404);
      expect(
        (await conflictsRoutes.request("/git/merge-base/repo-1?branch=missing"))
          .status,
      ).toBe(404);
    });
  });

  describe("getMergeBase", () => {
    test("returns merge base info", async () => {
      const info = await getMergeBase("repo-1", "feature/test", "main");

      expect(info.branch).toBe("feature/test");
      expect(info.target).toBe("main");
      expect(info.mergeBase).toBeDefined();
      expect(info.mergeBase).toBe(rootCommit);
      expect(info.aheadBy).toBe(0);
      expect(info.behindBy).toBe(0);
    });

    test("caches merge base for 1 minute", async () => {
      const first = await getMergeBase("repo-1", "feature/test", "main");
      const second = await getMergeBase("repo-1", "feature/test", "main");

      expect(first.lastChecked.getTime()).toBe(second.lastChecked.getTime());
    });
  });

  describe("coordinateSync", () => {
    test("approves sync for agent with assignment", async () => {
      await assignBranch({
        repositoryId: "repo-1",
        agentId: "agent-1",
        branchName: "feature/test",
      });

      const result = await coordinateSync("repo-1", "agent-1", {
        type: "push",
        branch: "feature/test",
      });

      expect(result.approved).toBe(true);
    });

    test("rejects push without assignment", async () => {
      const result = await coordinateSync("repo-1", "agent-1", {
        type: "push",
        branch: "feature/test",
      });

      expect(result.approved).toBe(false);
      expect(result.error).toContain("does not have branch assignment");
    });

    test("approves pull without assignment but adds recommendation", async () => {
      const result = await coordinateSync("repo-1", "agent-1", {
        type: "pull",
        branch: "feature/test",
      });

      expect(result.approved).toBe(true);
      expect(result.recommendations.length).toBeGreaterThan(0);
    });

    test("adds warning for force operations", async () => {
      await assignBranch({
        repositoryId: "repo-1",
        agentId: "agent-1",
        branchName: "feature/test",
      });

      const result = await coordinateSync("repo-1", "agent-1", {
        type: "push",
        branch: "feature/test",
        force: true,
      });

      expect(result.approved).toBe(true);
      expect(result.warnings.some((w) => w.includes("Force"))).toBe(true);
    });
  });

  describe("recordSyncResult", () => {
    test("updates assignment activity on sync", async () => {
      const { assignment } = await assignBranch({
        repositoryId: "repo-1",
        agentId: "agent-1",
        branchName: "feature/test",
      });

      const originalActivity = assignment!.lastActivityAt;

      // Wait a bit
      await new Promise((resolve) => setTimeout(resolve, 10));

      await recordSyncResult("repo-1", "agent-1", {
        success: true,
        operation: { type: "push", branch: "feature/test" },
        filesChanged: 5,
        duration: 1000,
      });

      const updated = await getAssignment(assignment!.id);
      expect(updated!.lastActivityAt.getTime()).toBeGreaterThan(
        originalActivity.getTime(),
      );
    });
  });

  describe("getGitGraph", () => {
    test("returns graph with assigned branches", async () => {
      await assignBranch({
        repositoryId: "repo-1",
        agentId: "agent-1",
        branchName: "feature/test",
      });

      const graph = await getGitGraph("repo-1");

      expect(graph.branches.length).toBeGreaterThan(0);
      const featureBranch = graph.branches.find(
        (b) => b.name === "feature/test",
      );
      expect(featureBranch?.assignedTo).toBe("agent-1");
    });

    test("always includes main branch", async () => {
      const graph = await getGitGraph("repo-1");

      const mainBranch = graph.branches.find((b) => b.name === "main");
      expect(mainBranch).toBeDefined();
      expect(mainBranch?.isDefault).toBe(true);
    });
  });

  describe("getGitStats", () => {
    test("returns accurate statistics", async () => {
      await assignBranch({
        repositoryId: "repo-1",
        agentId: "agent-1",
        branchName: "feature/a",
      });

      await assignBranch({
        repositoryId: "repo-1",
        agentId: "agent-2",
        branchName: "feature/b",
      });

      await assignBranch({
        repositoryId: "repo-2",
        agentId: "agent-3",
        branchName: "feature/c",
      });

      const stats = getGitStats();

      expect(stats.totalActiveAssignments).toBe(3);
      expect(stats.byRepository["repo-1"]).toBe(2);
      expect(stats.byRepository["repo-2"]).toBe(1);
      expect(stats.byStatus.active).toBe(3);
    });
  });

  describe("SQLite persistence & rehydration", () => {
    test("rehydrates branch assignments and conflict predictions after cache eviction", async () => {
      const a1 = await assignBranch({
        repositoryId: "repo-persist",
        agentId: "agent-alpha",
        branchName: "feature/alpha",
        baseBranch: "main",
        reservedPatterns: ["src/shared/**"],
        taskId: "bd-rza6z.7",
        taskDescription: "Alpha work",
      });
      const a2 = await assignBranch({
        repositoryId: "repo-persist",
        agentId: "agent-beta",
        branchName: "feature/beta",
        baseBranch: "main",
        reservedPatterns: ["src/shared/**"],
      });
      expect(a1.granted).toBe(true);
      expect(a2.granted).toBe(true);

      const prediction = await predictConflicts({
        repositoryId: "repo-persist",
        branchA: "feature/alpha",
        branchB: "feature/beta",
      });
      expect(prediction.hasConflicts).toBe(true);

      // Evict in-memory caches without clearing SQLite tables
      _evictGitCacheForTesting();

      const rehydrated = await getAssignment(a1.assignment!.id);
      expect(rehydrated).not.toBeNull();
      expect(rehydrated!.agentId).toBe("agent-alpha");
      expect(rehydrated!.branchName).toBe("feature/alpha");
      expect(rehydrated!.metadata.reservedPatterns).toEqual(["src/shared/**"]);
      expect(rehydrated!.metadata.taskId).toBe("bd-rza6z.7");

      const cachedPrediction = await predictConflicts({
        repositoryId: "repo-persist",
        branchA: "feature/alpha",
        branchB: "feature/beta",
      });
      // A restarted gateway rechecks branch tips instead of trusting a
      // persisted prediction that lacks the analyzed revision identifiers.
      expect(cachedPrediction.id).not.toBe(prediction.id);
      expect(cachedPrediction.hasConflicts).toBe(true);
    });
  });
});
