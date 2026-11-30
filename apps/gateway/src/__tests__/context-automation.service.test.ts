import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import {
  type ContextAutomationAttempt,
  type ContextAutomationObservation,
  type ContextAutomationRuntime,
  ContextAutomationService,
} from "../services/context-automation.service";

const databases: Database[] = [];
const services: ContextAutomationService[] = [];
const AGENT = "managed-agent";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture(
  options: {
    pollIntervalMs?: number;
    isOwnerAlive?: (owner: { id: string; pid: number }) => boolean;
  } = {},
) {
  const database = new Database(":memory:", { strict: true });
  databases.push(database);
  const clock = { now: Date.UTC(2026, 10, 30, 10) };
  const observations = new Map<string, ContextAutomationObservation>();
  const calls: Array<{
    action: string;
    agentId: string;
    preparationId?: string;
  }> = [];
  const mode = { value: "running" };
  function setUsage(agentId: string, percent: number) {
    observations.set(agentId, {
      state: "idle",
      currentTokens: percent * 10,
      maxTokens: 1000,
      usagePercent: percent,
      usageKnown: true,
      tokenEstimate: true,
      capabilities: {
        prepare: true,
        compact: true,
        rotate: true,
        reason: null,
      },
    });
  }
  setUsage(AGENT, 20);
  const result = (
    agentId: string,
    beforeTokens: number,
    afterTokens: number,
  ) => ({
    agentId,
    changed: afterTokens < beforeTokens,
    compacted: afterTokens < beforeTokens,
    beforeTokens,
    afterTokens,
    reduction: beforeTokens - afterTokens,
    reductionPercent: ((beforeTokens - afterTokens) / beforeTokens) * 100,
    tokenEstimate: true as const,
    method: "extractive" as const,
    targetMet: true,
    sourceFingerprint: "source-" + beforeTokens,
    preparedReused: false,
    safetyCheckpointId: "real-safety-checkpoint",
  });
  const runtime: ContextAutomationRuntime = {
    observe: async (agentId) => {
      const observed = observations.get(agentId);
      if (!observed)
        throw Object.assign(new Error("Agent is no longer managed"), {
          code: "AGENT_NOT_FOUND",
        });
      return structuredClone(observed);
    },
    prepare: async (agentId, input) => {
      expect(input.canProceed()).toBe(true);
      calls.push({ action: "prepare", agentId });
      expect(
        database
          .query(
            "SELECT status FROM agent_context_attempts WHERE agent_id=? ORDER BY started_at_ms DESC LIMIT 1",
          )
          .get(agentId),
      ).toEqual({ status: "running" });
      const tokens = observations.get(agentId)!.currentTokens!;
      return {
        preparationId: "prepared-" + tokens,
        agentId,
        preparedAt: new Date(clock.now).toISOString(),
        sourceFingerprint: "source-" + tokens,
        beforeTokens: tokens,
        afterTokens: 500,
        reduction: tokens - 500,
        reductionPercent: ((tokens - 500) / tokens) * 100,
        tokenEstimate: true,
        method: "extractive",
        compacted: true,
        targetMet: true,
      };
    },
    compact: async (agentId, input) => {
      expect(input.respectPause).toBe(true);
      expect(input.canProceed()).toBe(true);
      calls.push({
        action: "compact",
        agentId,
        ...(input.preparationId && { preparationId: input.preparationId }),
      });
      const before = observations.get(agentId)!.currentTokens!;
      setUsage(agentId, 50);
      return result(agentId, before, 500);
    },
    rotate: async (agentId, input) => {
      expect(input.respectPause).toBe(true);
      expect(input.canProceed()).toBe(true);
      calls.push({ action: "rotate", agentId });
      const before = observations.get(agentId)!.currentTokens!;
      const replacementAgentId = agentId + "-replacement";
      setUsage(replacementAgentId, 50);
      observations.get(replacementAgentId)!.state = "paused";
      const completed = {
        ...result(agentId, before, 500),
        replacementAgentId,
        checkpointId: "real-rotation-checkpoint",
        safetyCheckpointId: "real-rotation-checkpoint",
      };
      input.onReplacementCreated?.({ ...completed, changed: false });
      observations.delete(agentId);
      observations.get(replacementAgentId)!.state = "idle";
      return completed;
    },
    maintenanceMode: () => mode.value,
  };
  const makeService = () => {
    const service = new ContextAutomationService({
      database,
      runtime,
      now: () => clock.now,
      ...options,
    });
    services.push(service);
    return service;
  };
  const service = makeService();
  service.getPolicy(AGENT);
  return {
    database,
    service,
    makeService,
    runtime,
    calls,
    clock,
    observations,
    setUsage,
    result,
    mode,
  };
}

function seedRunning(
  database: Database,
  agentId: string,
  action: "prepare" | "compact" | "rotate",
  ownerId: string,
  ownerPid: number,
  now: number,
): string {
  const id = "unfinished-" + crypto.randomUUID();
  const entry: ContextAutomationAttempt = {
    id,
    agentId,
    subjectId: AGENT,
    policyRevision: 1,
    action,
    status: "running",
    startedAt: new Date(now - 120_000).toISOString(),
    completedAt: null,
    reason: null,
    acknowledgedAt: null,
    acknowledgedBy: null,
  };
  database
    .query(`INSERT INTO agent_context_attempts
    (id,agent_id,subject_id,action,status,error,started_at,started_at_ms,completed_at,acknowledged_at,
    acknowledged_by,owner_id,owner_pid,policy_revision,record_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(
      id,
      agentId,
      AGENT,
      action,
      "running",
      null,
      entry.startedAt,
      now - 120_000,
      null,
      null,
      null,
      ownerId,
      ownerPid,
      1,
      JSON.stringify(entry),
    );
  return id;
}

afterEach(async () => {
  for (const service of services.splice(0)) await service.stop();
  for (const database of databases.splice(0)) database.close();
});

describe("durable graduated automatic context management", () => {
  test("defaults off, validates thresholds, and preserves policy revisions across service reload", async () => {
    const { service, makeService, calls, setUsage } = fixture();
    expect(service.getPolicy(AGENT).enabled).toBe(false);
    setUsage(AGENT, 99);
    expect((await service.evaluate(AGENT)).state).toBe("disabled");
    expect(calls).toHaveLength(0);
    const saved = service.updatePolicy(AGENT, {
      enabled: true,
      expectedRevision: 0,
      thresholds: { warning: 70 },
      cooldownMs: 2000,
    });
    expect(makeService().getPolicy(AGENT)).toEqual(saved);
    expect(saved.revision).toBe(1);
    expect(() =>
      service.updatePolicy(AGENT, { enabled: false, expectedRevision: 0 }),
    ).toThrow(/reload/);
    expect(() =>
      service.updatePolicy(AGENT, {
        thresholds: { warning: 90, critical: 80 },
      }),
    ).toThrow(/warning < critical/);
    expect(service.getPolicy(AGENT)).toEqual(saved);
  });

  test("unknown occupancy, operator pause, busy agents, and unsupported drivers do not mutate", async () => {
    const { service, observations, calls, setUsage } = fixture();
    service.updatePolicy(AGENT, { enabled: true });
    setUsage(AGENT, 96);
    observations.get(AGENT)!.usageKnown = false;
    observations.get(AGENT)!.currentTokens = null;
    observations.get(AGENT)!.usagePercent = null;
    const unknown = await service.evaluate(AGENT);
    expect(unknown.state).toBe("unknown");
    expect(unknown.lastSample?.tokens).toBeNull();
    expect(unknown.lastSample?.delta).toBeNull();
    for (const state of [
      "paused",
      "working",
      "thinking",
      "tool_calling",
      "terminated",
    ]) {
      setUsage(AGENT, 96);
      observations.get(AGENT)!.state = state;
      expect((await service.evaluate(AGENT)).state).toBe("deferred");
    }
    setUsage(AGENT, 96);
    observations.get(AGENT)!.capabilities = {
      prepare: false,
      compact: false,
      rotate: false,
      reason: "No atomic import",
    };
    expect((await service.evaluate(AGENT)).reason).toBe("No atomic import");
    expect(calls).toHaveLength(0);
    expect(service.listAttempts(AGENT)).toHaveLength(0);
  });

  test("warning prepares once without spending the mutation budget, then critical compacts real state", async () => {
    const { service, calls, clock, setUsage } = fixture();
    service.updatePolicy(AGENT, { enabled: true, maxActionsPerHour: 1 });
    setUsage(AGENT, 76);
    const warning = await service.evaluate(AGENT);
    expect(warning.state).toBe("prepared");
    expect(warning.lastAttempt?.status).toBe("prepared");
    expect(warning.prepared?.beforeTokens).toBe(760);
    clock.now += 120_000;
    await service.evaluate(AGENT);
    expect(calls.map((call) => call.action)).toEqual(["prepare"]);
    setUsage(AGENT, 86);
    clock.now++;
    const compacted = await service.evaluate(AGENT);
    expect(calls.map((call) => call.action)).toEqual(["prepare", "compact"]);
    expect(calls[1]?.preparationId).toBe("prepared-760");
    expect(compacted.lastAttempt?.status).toBe("applied");
    expect(compacted.lastAttempt?.result?.safetyCheckpointId).toBe(
      "real-safety-checkpoint",
    );
    expect(compacted.lastSample?.tokens).toBe(500);
    expect(compacted.state).toBe("healthy");
    expect(compacted.prepared).toBeNull();
  });

  test("no safe reduction backs off and the hourly mutation budget survives reload", async () => {
    const { service, runtime, makeService, clock, calls, setUsage, result } =
      fixture();
    service.updatePolicy(AGENT, {
      enabled: true,
      cooldownMs: 1000,
      maxActionsPerHour: 1,
    });
    setUsage(AGENT, 86);
    runtime.compact = async (agentId) => {
      calls.push({ action: "compact", agentId });
      return { ...result(agentId, 860, 860), targetMet: false };
    };
    const first = await service.evaluate(AGENT);
    expect(first.lastAttempt?.status).toBe("no_change");
    expect(first.state).toBe("deferred");
    clock.now += 2000;
    const reloaded = makeService();
    expect((await reloaded.evaluate(AGENT)).reason).toContain("hourly");
    expect(calls).toHaveLength(1);
    clock.now += 3_600_000;
    await reloaded.evaluate(AGENT);
    expect(calls).toHaveLength(2);
  });

  test("a cooldown longer than an hour remains effective after an hour", async () => {
    const { service, runtime, clock, calls, setUsage, result } = fixture();
    service.updatePolicy(AGENT, { enabled: true, cooldownMs: 7_200_000 });
    setUsage(AGENT, 86);
    runtime.compact = async (agentId) => {
      calls.push({ action: "compact", agentId });
      return result(agentId, 860, 860);
    };
    await service.evaluate(AGENT);
    clock.now += 3_600_001;
    expect((await service.evaluate(AGENT)).reason).toContain("cooling down");
    expect(calls).toHaveLength(1);
  });

  test("concurrent evaluators admit only one live mutation", async () => {
    const { service, runtime, makeService, calls, setUsage, result } =
      fixture();
    service.updatePolicy(AGENT, { enabled: true });
    setUsage(AGENT, 86);
    const entered = deferred<void>();
    const finish = deferred<void>();
    runtime.compact = async (agentId) => {
      calls.push({ action: "compact", agentId });
      entered.resolve();
      await finish.promise;
      setUsage(agentId, 50);
      return result(agentId, 860, 500);
    };
    const first = service.evaluate(AGENT);
    await entered.promise;
    try {
      const second = await makeService().evaluate(AGENT);
      expect(second.state).toBe("running");
      expect(calls).toHaveLength(1);
    } finally {
      finish.resolve();
    }
    expect((await first).lastAttempt?.status).toBe("applied");
    expect(service.listAttempts(AGENT)).toHaveLength(1);
  });

  test("policy revocation after observation prevents admission", async () => {
    const { service, runtime, calls, setUsage } = fixture();
    service.updatePolicy(AGENT, { enabled: true });
    setUsage(AGENT, 86);
    const original = runtime.observe;
    const entered = deferred<void>();
    const finish = deferred<void>();
    runtime.observe = async (agentId) => {
      entered.resolve();
      await finish.promise;
      return original(agentId);
    };
    const pending = service.evaluate(AGENT);
    await entered.promise;
    service.updatePolicy(AGENT, { enabled: false });
    finish.resolve();
    expect((await pending).state).toBe("disabled");
    expect(calls).toHaveLength(0);
    expect(service.listAttempts(AGENT)).toHaveLength(0);
  });

  test("cancellation immediately before import is deferred without claiming a mutation", async () => {
    const { service, runtime, setUsage, observations } = fixture();
    service.updatePolicy(AGENT, { enabled: true });
    setUsage(AGENT, 86);
    runtime.compact = async (_agentId, options) => {
      service.updatePolicy(AGENT, { enabled: false });
      expect(options.canProceed()).toBe(false);
      throw Object.assign(new Error("Policy changed before import"), {
        code: "CONTEXT_MAINTENANCE_CANCELLED",
        contextMaintenanceResult: {
          uncertain: false,
          safetyCheckpointId: "saved-before-cancel",
        },
      });
    };
    const status = await service.evaluate(AGENT);
    expect(status.lastAttempt?.status).toBe("deferred");
    expect(status.lastAttempt?.result?.safetyCheckpointId).toBe(
      "saved-before-cancel",
    );
    expect(status.lastAttempt?.result?.uncertain).toBe(false);
    expect(observations.get(AGENT)?.currentTokens).toBe(860);
    expect(status.state).toBe("disabled");
  });

  test("emergency rotation transfers policy and budget lineage and freezes each sweep", async () => {
    const { service, runtime, calls, clock, setUsage } = fixture();
    service.updatePolicy(AGENT, {
      enabled: true,
      maxActionsPerHour: 1,
      cooldownMs: 1000,
    });
    setUsage(AGENT, 96);
    const rotate = runtime.rotate;
    runtime.rotate = async (agentId, options) => {
      const result = (await rotate(agentId, options)) as {
        replacementAgentId: string;
      };
      // A still-large successor must not bypass lineage limits.
      setUsage(result.replacementAgentId, 96);
      clock.now += 2000;
      return result;
    };
    await service.evaluateAll();
    const replacement = AGENT + "-replacement";
    expect(calls.map((call) => call.action)).toEqual(["rotate"]);
    expect(service.getPolicy(AGENT).enabled).toBe(false);
    expect(service.getPolicy(replacement).enabled).toBe(true);
    expect(service.getPolicy(replacement).subjectId).toBe(AGENT);
    expect(
      service.listAttempts(replacement)[0]?.result?.replacementAgentId,
    ).toBe(replacement);
    await service.evaluateAll();
    expect(calls).toHaveLength(1);
    expect((await service.getStatus(replacement)).reason).toContain("hourly");
  });

  test("a policy disabled after a completed rotation is never resurrected on the replacement", async () => {
    const { service, runtime, setUsage } = fixture();
    service.updatePolicy(AGENT, { enabled: true });
    setUsage(AGENT, 96);
    const rotate = runtime.rotate;
    runtime.rotate = async (agentId, options) => {
      const completed = await rotate(agentId, options);
      service.updatePolicy(AGENT, { enabled: false });
      return completed;
    };
    const status = await service.evaluate(AGENT);
    expect(status.lastAttempt?.status).toBe("applied");
    expect(service.getPolicy(AGENT + "-replacement").enabled).toBe(false);
  });

  test("an operator-configured replacement preserves its settings but shares source limits before activation", async () => {
    const { service, runtime, observations, setUsage, result, calls } =
      fixture();
    service.updatePolicy(AGENT, {
      enabled: true,
      maxActionsPerHour: 1,
      cooldownMs: 1000,
    });
    setUsage(AGENT, 96);
    const replacement = "operator-configured-replacement";
    runtime.rotate = async (agentId, options) => {
      calls.push({ action: "rotate", agentId });
      setUsage(replacement, 96);
      observations.get(replacement)!.state = "paused";
      service.updatePolicy(replacement, {
        enabled: true,
        maxActionsPerHour: 1,
        targetReduction: 0.2,
      });
      const completed = {
        ...result(agentId, 960, 500),
        replacementAgentId: replacement,
        checkpointId: "verified-checkpoint",
        safetyCheckpointId: "verified-checkpoint",
      };
      options.onReplacementCreated?.({ ...completed, changed: false });
      expect(service.getPolicy(replacement).subjectId).toBe(AGENT);
      const journal = service.listAttempts(replacement)[0];
      expect(journal?.status).toBe("running");
      expect(journal?.result?.checkpointId).toBe("verified-checkpoint");
      expect(journal?.result?.replacementAgentId).toBe(replacement);
      expect(journal?.result?.uncertain).toBe(true);
      expect(observations.has(agentId)).toBe(true);
      expect((await service.evaluate(replacement)).state).toBe("running");
      observations.delete(agentId);
      observations.get(replacement)!.state = "idle";
      return completed;
    };
    await service.evaluate(AGENT);
    expect(service.getPolicy(replacement).enabled).toBe(true);
    expect(service.getPolicy(replacement).targetReduction).toBe(0.2);
    expect(service.getPolicy(replacement).subjectId).toBe(AGENT);
    expect((await service.evaluate(replacement)).reason).toContain("hourly");
    expect(calls).toHaveLength(1);
  });

  test("an explicit replacement disable after preparation wins over inherited opt-in", async () => {
    const { service, runtime, setUsage } = fixture();
    service.updatePolicy(AGENT, { enabled: true });
    setUsage(AGENT, 96);
    const rotate = runtime.rotate;
    runtime.rotate = async (agentId, options) =>
      rotate(agentId, {
        ...options,
        onReplacementCreated: (progress) => {
          options.onReplacementCreated?.(progress);
          const id = (progress as { replacementAgentId: string })
            .replacementAgentId;
          service.updatePolicy(id, { enabled: false, targetReduction: 0.2 });
        },
      });
    await service.evaluate(AGENT);
    const replacement = service.getPolicy(AGENT + "-replacement");
    expect(replacement.enabled).toBe(false);
    expect(replacement.targetReduction).toBe(0.2);
    expect(replacement.subjectId).toBe(AGENT);
  });

  test("a persisted paused-replacement receipt identifies the target after owner loss", async () => {
    const {
      service,
      database,
      runtime,
      clock,
      observations,
      setUsage,
      result,
    } = fixture();
    service.updatePolicy(AGENT, { enabled: true });
    setUsage(AGENT, 96);
    let persisted: Uint8Array | undefined;
    runtime.rotate = async (agentId, options) => {
      const replacementAgentId = "prepared-before-crash";
      setUsage(replacementAgentId, 50);
      observations.get(replacementAgentId)!.state = "paused";
      options.onReplacementCreated?.({
        ...result(agentId, 960, 500),
        changed: false,
        replacementAgentId,
        checkpointId: "persisted-checkpoint",
        safetyCheckpointId: "persisted-checkpoint",
      });
      persisted = database.serialize();
      throw Object.assign(
        new Error("Process lost after replacement preparation"),
        {
          contextMaintenanceResult: {
            uncertain: true,
            replacementRetained: true,
            replacementAgentId,
            checkpointId: "persisted-checkpoint",
          },
        },
      );
    };
    await service.evaluate(AGENT);
    const restoredDatabase = Database.deserialize(persisted!);
    databases.push(restoredDatabase);
    const restarted = new ContextAutomationService({
      database: restoredDatabase,
      runtime,
      now: () => clock.now,
      owner: { id: "new-process-generation", pid: process.pid },
    });
    services.push(restarted);
    const status = await restarted.getStatus("prepared-before-crash");
    expect(status.state).toBe("needs_review");
    expect(status.lastAttempt?.status).toBe("interrupted");
    expect(status.lastAttempt?.result?.replacementAgentId).toBe(
      "prepared-before-crash",
    );
    expect(status.lastAttempt?.result?.checkpointId).toBe(
      "persisted-checkpoint",
    );
    expect(status.policy.subjectId).toBe(AGENT);
    expect(status.policy.enabled).toBe(false);
  });

  test("malformed or mismatched replacement progress is rejected before source retirement", async () => {
    const { service, runtime, observations, setUsage, result } = fixture();
    service.updatePolicy(AGENT, { enabled: true });
    setUsage(AGENT, 96);
    let retired = false;
    runtime.rotate = async (agentId, options) => {
      options.onReplacementCreated?.({
        ...result("wrong-source", 960, 500),
        changed: false,
        replacementAgentId: agentId,
        checkpointId: "checkpoint",
        safetyCheckpointId: "checkpoint",
      });
      retired = true;
      return result(agentId, 960, 500);
    };
    const status = await service.evaluate(AGENT);
    expect(retired).toBe(false);
    expect(observations.has(AGENT)).toBe(true);
    expect(status.lastAttempt?.status).toBe("interrupted");
    expect(status.lastAttempt?.reason).toContain(
      "inconsistent paused replacement receipt",
    );
  });

  test("another live gateway's attempt is neither interrupted nor acknowledged", async () => {
    const { service, database, clock, calls, setUsage } = fixture({
      isOwnerAlive: (owner) => owner.id === "other-live-gateway",
    });
    service.updatePolicy(AGENT, { enabled: true });
    setUsage(AGENT, 96);
    const id = seedRunning(
      database,
      AGENT,
      "rotate",
      "other-live-gateway",
      12345,
      clock.now,
    );
    expect(service.reconcileInterrupted()).toBe(0);
    expect((await service.evaluate(AGENT)).state).toBe("running");
    expect(() => service.acknowledge(AGENT, id)).toThrow(/live operation/);
    expect(calls).toHaveLength(0);
  });

  test("a dead or reused-PID owner requires review, and acknowledgement disables the whole lineage", async () => {
    const { service, database, clock, calls, setUsage } = fixture();
    service.updatePolicy(AGENT, { enabled: true });
    service.updatePolicy("replacement", { enabled: true });
    database
      .query("UPDATE agent_context_policies SET subject_id=? WHERE agent_id=?")
      .run(AGENT, "replacement");
    setUsage(AGENT, 96);
    const id = seedRunning(
      database,
      AGENT,
      "compact",
      "previous-process-generation",
      process.pid,
      clock.now,
    );
    const blocked = await service.evaluate(AGENT);
    expect(blocked.state).toBe("needs_review");
    expect(blocked.lastAttempt?.id).toBe(id);
    expect(blocked.lastAttempt?.status).toBe("interrupted");
    expect(calls).toHaveLength(0);
    const acknowledged = service.acknowledge(AGENT, id, "reviewing-operator");
    expect(acknowledged.acknowledgedBy).toBe("reviewing-operator");
    expect(service.getPolicy(AGENT).enabled).toBe(false);
    expect(service.getPolicy("replacement").enabled).toBe(false);
    expect(service.getPolicy("replacement").revision).toBe(2);
    await service.evaluate(AGENT);
    expect(calls).toHaveLength(0);
  });

  test("interrupted read-only preparation can be prepared again without a mutation review", async () => {
    const { service, database, clock, calls, setUsage } = fixture();
    service.updatePolicy(AGENT, { enabled: true });
    setUsage(AGENT, 76);
    seedRunning(
      database,
      AGENT,
      "prepare",
      "dead-generation",
      process.pid,
      clock.now,
    );
    const status = await service.evaluate(AGENT);
    expect(status.state).toBe("prepared");
    expect(calls.map((call) => call.action)).toEqual(["prepare"]);
    expect(
      service
        .listAttempts(AGENT)
        .some((attempt) => attempt.status === "interrupted"),
    ).toBe(false);
  });

  test("uncertain imports retain real resource IDs and block repeated recovery", async () => {
    const { service, runtime, calls, setUsage } = fixture();
    service.updatePolicy(AGENT, { enabled: true });
    setUsage(AGENT, 96);
    runtime.rotate = async (agentId) => {
      calls.push({ action: "rotate", agentId });
      throw Object.assign(new Error("Replacement retained for inspection"), {
        code: "CONTEXT_MAINTENANCE_CANCELLED",
        contextMaintenanceResult: {
          uncertain: true,
          replacementRetained: true,
          replacementAgentId: "retained-real-agent",
          checkpointId: "real-checkpoint",
        },
      });
    };
    const status = await service.evaluate(AGENT);
    expect(status.state).toBe("needs_review");
    expect(status.lastAttempt?.result?.replacementAgentId).toBe(
      "retained-real-agent",
    );
    expect(status.lastAttempt?.result?.checkpointId).toBe("real-checkpoint");
    expect(status.lastAttempt?.result?.uncertain).toBe(true);
    expect(status.lastAttempt?.result?.replacementRetained).toBe(true);
    await service.evaluate(AGENT);
    expect(calls).toHaveLength(1);
  });

  test("receipt persistence failure after an actual mutation is reported as unresolved", async () => {
    const { service, database, calls, setUsage } = fixture();
    service.updatePolicy(AGENT, { enabled: true });
    setUsage(AGENT, 86);
    database.exec(`CREATE TRIGGER fail_completed_receipt BEFORE UPDATE ON agent_context_attempts
      WHEN NEW.status='applied' BEGIN SELECT RAISE(FAIL,'receipt storage unavailable'); END`);
    const status = await service.evaluate(AGENT);
    expect(status.state).toBe("needs_review");
    expect(status.lastAttempt?.status).toBe("interrupted");
    expect(status.lastAttempt?.result?.changed).toBe(true);
    expect(status.lastSample?.tokens).toBe(500);
    await service.evaluate(AGENT);
    expect(calls).toHaveLength(1);
  });

  test("maintenance and scheduler shutdown revoke pending mutation admission", async () => {
    const { service, runtime, mode, setUsage, observations } = fixture({
      pollIntervalMs: 1,
    });
    service.updatePolicy(AGENT, { enabled: true });
    setUsage(AGENT, 86);
    mode.value = "maintenance";
    expect((await service.evaluate(AGENT)).state).toBe("deferred");
    mode.value = "running";
    const entered = deferred<void>();
    const release = deferred<void>();
    runtime.compact = async (_agentId, options) => {
      entered.resolve();
      await release.promise;
      expect(options.canProceed()).toBe(false);
      throw Object.assign(new Error("Scheduler stopped before import"), {
        code: "CONTEXT_MAINTENANCE_CANCELLED",
        contextMaintenanceResult: { uncertain: false },
      });
    };
    service.start();
    await entered.promise;
    const stopped = service.stop();
    release.resolve();
    await stopped;
    expect(observations.get(AGENT)?.currentTokens).toBe(860);
    expect(service.listAttempts(AGENT)[0]?.status).toBe("deferred");
  });

  test("history is bounded and records observed unknown values without inventing token deltas", async () => {
    const { service, clock, observations } = fixture();
    for (let index = 0; index < 220; index++) {
      clock.now++;
      await service.getStatus(AGENT);
    }
    expect(service.listSamples(AGENT, { limit: 500 })).toHaveLength(200);
    observations.get(AGENT)!.usageKnown = false;
    observations.get(AGENT)!.currentTokens = null;
    observations.get(AGENT)!.usagePercent = null;
    clock.now++;
    const status = await service.getStatus(AGENT);
    expect(status.lastSample?.tokens).toBeNull();
    expect(status.lastSample?.delta).toBeNull();
    expect(status.lastSample?.level).toBe("unknown");
    expect(
      service.listSamples(AGENT, { since: new Date(clock.now), limit: 1 })[0],
    ).toEqual(status.lastSample!);
  });
});
