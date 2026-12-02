import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { logger } from "../services/logger";
import {
  approveRequest,
  getHistory,
  getRequest,
  listPendingRequests,
  listSessions,
  rejectRequest,
  resumeSession,
  startSession,
} from "../services/slb.service";

const session = {
  session_id: "session-reviewer",
  session_key: "secret-session-key",
  agent_name: "Reviewer",
  program: "flywheel-web",
  model: "human",
  project_path: "/work/project",
  started_at: "2026-12-02T00:00:00Z",
};
const request = {
  request_id: "request-1",
  command: "git push",
  risk_tier: "dangerous",
  status: "pending",
  requestor_agent: "Worker",
  project_path: "/work/project",
  created_at: "2026-12-02T00:00:00Z",
  min_approvals: 2,
  reason: "Publish verified work",
  safety_argument: "Reviewed branch",
  approval_policy: "same_host",
  approval_policy_label: "Same-host peer review",
};
const receipt = {
  review_id: "review-1",
  request_id: "request-1",
  request_status: "pending",
  decision: "approve",
  approvals: 1,
  rejections: 0,
};
const originalSpawn = Bun.spawn;

function fakeCli(output: unknown, exitCode = 0, stderr = "") {
  const calls: string[][] = [];
  Bun.spawn = ((cmd: string[]) => {
    calls.push(cmd);
    return {
      stdout: new Response(JSON.stringify(output)).body!,
      stderr: new Response(stderr).body!,
      exited: Promise.resolve(exitCode),
      kill() {},
    };
  }) as unknown as typeof Bun.spawn;
  return calls;
}

afterEach(() => {
  Bun.spawn = originalSpawn;
});

describe("SLB CLI contracts", () => {
  test("normalizes real flat session credentials and never includes the key in session listings", async () => {
    fakeCli(session);
    const started = await startSession({
      agent: "Reviewer",
      program: "flywheel-web",
      model: "human",
      project: "/work/project",
    });
    expect(started).toEqual({
      key: "secret-session-key",
      session: {
        id: "session-reviewer",
        agent: "Reviewer",
        program: "flywheel-web",
        model: "human",
        project_path: "/work/project",
        started_at: session.started_at,
        last_active_at: session.started_at,
        status: "active",
      },
    });
    fakeCli([session]);
    expect(await listSessions({ project: "/work/project" })).toEqual([
      started.session,
    ]);
    expect(JSON.stringify(await listSessions())).not.toContain(
      session.session_key,
    );
  });

  test("resumes only the original authenticated session without silently creating another", async () => {
    const calls = fakeCli(session);
    await resumeSession({
      agent: "Reviewer",
      program: "flywheel-web",
      model: "human",
      project: "/work/project",
      sessionId: session.session_id,
      sessionKey: session.session_key,
    });
    expect(calls[0]).toEqual([
      "slb",
      "-C",
      "/work/project",
      "--json",
      "session",
      "resume",
      "-a",
      "Reviewer",
      "-p",
      "flywheel-web",
      "-m",
      "human",
      "--session-id",
      session.session_id,
      "--session-key",
      session.session_key,
      "--create-if-missing=false",
    ]);
  });

  test("maps actual pending, history and detail fields with redacted command display", async () => {
    fakeCli([{ ...request, command_redacted: "git push [REDACTED]" }]);
    const [pending] = await listPendingRequests();
    expect(pending).toMatchObject({
      id: "request-1",
      tier: "dangerous",
      required_approvals: 2,
      command: "git push [REDACTED]",
      project_path: "/work/project",
      approval_policy: "same_host",
    });
    fakeCli([{ ...request, status: "executed" }]);
    expect((await getHistory())[0]?.status).toBe("executed");
    fakeCli(request);
    expect(await getRequest("request-1")).toMatchObject({
      id: "request-1",
      safety: "Reviewed branch",
    });
  });

  test("uses the reviewer-specific long session flag and required rejection reason", async () => {
    const credentials = {
      sessionId: session.session_id,
      sessionKey: session.session_key,
      project: "/work/project",
    };
    let calls = fakeCli(receipt);
    expect(await approveRequest("request-1", credentials)).toEqual(receipt);
    expect(calls[0]).toEqual([
      "slb",
      "-C",
      "/work/project",
      "--json",
      "approve",
      "request-1",
      "--session-id",
      session.session_id,
      "-k",
      session.session_key,
    ]);
    calls = fakeCli({ ...receipt, decision: "reject" });
    await rejectRequest("request-1", {
      ...credentials,
      reason: "Tests failed",
    });
    expect(calls[0]).toEqual([
      "slb",
      "-C",
      "/work/project",
      "--json",
      "reject",
      "request-1",
      "--session-id",
      session.session_id,
      "-k",
      session.session_key,
      "--reason",
      "Tests failed",
    ]);
  });

  test("does not turn unavailable queues into successful empty lists", async () => {
    fakeCli(null, 1, "database unavailable");
    await expect(listPendingRequests()).rejects.toThrow("database unavailable");
    await expect(getHistory()).rejects.toThrow("database unavailable");
    await expect(listSessions()).rejects.toThrow("database unavailable");
  });

  test("redacts reviewer keys from errors and never logs command arguments", async () => {
    fakeCli(null, 1, `invalid key: ${session.session_key}`);
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      await expect(
        approveRequest("request-1", {
          sessionId: session.session_id,
          sessionKey: session.session_key,
        }),
      ).rejects.toThrow("invalid key: [REDACTED]");
      expect(JSON.stringify(warn.mock.calls)).not.toContain(
        session.session_key,
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain("args");
    } finally {
      warn.mockRestore();
    }
  });

  test("fails closed when CLI session credentials or request identity are malformed", async () => {
    fakeCli({ ...session, session_key: "" });
    await expect(
      startSession({
        agent: "Reviewer",
        program: "flywheel-web",
        model: "human",
      }),
    ).rejects.toThrow("SLB returned an invalid response");
    fakeCli([{ ...request, request_id: "" }]);
    await expect(listPendingRequests()).rejects.toThrow(
      "SLB returned an invalid response",
    );
  });
});
