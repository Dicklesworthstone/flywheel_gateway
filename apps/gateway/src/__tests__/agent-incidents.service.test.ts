import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ActivityState,
  type Agent,
  type AgentConfig,
  BaseDriver,
  type Checkpoint,
  type CheckpointMetadata,
  createDriverOptions,
  DriverRegistry,
  getDriverRegistry,
  setDriverRegistry,
} from "@flywheel/agent-drivers";
import { Hono } from "hono";
import { sqlite } from "../db/connection";
import type { AuthContext } from "../middleware/auth";
import { LifecycleState } from "../models/agent-state";
import { agents as agentRoutes } from "../routes/agents";
import {
  _clearAgentsForTest,
  getAgent,
  initializeAgentService,
  recoverAgent,
  resumeAgent,
  sendMessage,
  spawnAgent,
  terminateAgent,
} from "../services/agent";
import {
  acknowledgeAgentIncident,
  agentNotificationIsActionable,
  beginAgentIncidentRuntime,
  getCurrentAgentIncident,
  recordAgentIncident,
  resolveAgentIncident,
} from "../services/agent-incidents.service";
import { getAgentState } from "../services/agent-state-machine";
import {
  clearNotifications,
  clearPreferences,
  deleteNotification,
  processOperatorNotifications,
  updatePreferences,
} from "../services/notification.service";

class IncidentDriver extends BaseDriver {
  terminations = 0;
  failTermination = false;
  history = new Map<string, unknown[]>();
  checkpoints = new Map<string, Checkpoint>();

  constructor() {
    super({
      ...createDriverOptions("sdk", { driverId: "incident-driver" }),
      stallThresholdMs: 0,
    });
  }
  protected async doHealthCheck() {
    return true;
  }
  protected async doSpawn(config: AgentConfig): Promise<Agent> {
    this.history.set(config.id, []);
    const now = new Date();
    return {
      id: config.id,
      config,
      driverId: this.driverId,
      driverType: this.driverType,
      activityState: "idle",
      tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      contextHealth: "healthy",
      startedAt: now,
      lastActivityAt: now,
    };
  }
  protected async doSend(agentId: string, content: string) {
    this.history.get(agentId)!.push({ role: "user", content });
    return { messageId: crypto.randomUUID(), queued: false };
  }
  protected async doInterrupt() {}
  protected async doTerminate() {
    this.terminations++;
    if (this.failTermination)
      throw new Error("Fixture termination unavailable");
  }
  changeState(agentId: string, activityState: ActivityState) {
    this.updateState(agentId, { activityState });
  }
  warn(agentId: string) {
    this.emitEvent(agentId, {
      type: "error",
      agentId,
      timestamp: new Date(),
      error: new Error(
        "Provider refused this prompt without failing the session",
      ),
      recoverable: true,
    });
  }
  fail(agentId: string) {
    this.changeState(agentId, "error");
    this.emitEvent(agentId, {
      type: "error",
      agentId,
      timestamp: new Date(),
      error: new Error("private-provider-error /private/credential-path"),
      recoverable: true,
    });
  }
  crash(agentId: string) {
    this.emitEvent(agentId, {
      type: "terminated",
      agentId,
      timestamp: new Date(),
      reason: "error",
      exitCode: 7,
    });
    this.agents.delete(agentId);
  }
  ids() {
    return [...this.agents.keys()];
  }
  async captureCheckpointState(agentId: string) {
    return {
      conversationHistory: structuredClone(this.history.get(agentId)!),
      toolState: {},
      tokenUsage: (await this.getState(agentId)).tokenUsage,
    };
  }
  async createCheckpoint(agentId: string): Promise<CheckpointMetadata> {
    const captured = await this.captureCheckpointState(agentId);
    const checkpoint: Checkpoint = {
      ...captured,
      id: crypto.randomUUID(),
      agentId,
      createdAt: new Date(),
      description: undefined,
      tags: undefined,
    };
    this.checkpoints.set(checkpoint.id, checkpoint);
    return checkpoint;
  }
  async getCheckpoint(
    _agentId: string,
    checkpointId: string,
  ): Promise<Checkpoint> {
    return structuredClone(this.checkpoints.get(checkpointId)!);
  }
  async applyCheckpoint(agentId: string, checkpoint: Checkpoint) {
    this.history.set(agentId, structuredClone(checkpoint.conversationHistory));
    this.updateState(agentId, {
      tokenUsage: structuredClone(checkpoint.tokenUsage),
      activityState: "idle",
    });
  }
}

const app = new Hono<{ Variables: { auth?: AuthContext } }>();
let auth: AuthContext | undefined;
app.use("*", async (c, next) => {
  if (auth) c.set("auth", auth);
  await next();
});
app.route("/agents", agentRoutes);
let driver: IncidentDriver;
let previousRegistry: DriverRegistry;
const ids: string[] = [];
const envKeys = [
  "GATEWAY_ADMIN_KEY",
  "JWT_SECRET",
  "GATEWAY_NOTIFICATION_RECIPIENTS",
] as const;
const savedEnv = new Map<string, string | undefined>();

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() >= deadline)
      throw new Error("Agent incident did not settle");
    await Bun.sleep(2);
  }
}
async function spawn() {
  const agentId = `incident-test-${crypto.randomUUID()}`;
  ids.push(agentId);
  await spawnAgent({ agentId, driver: "sdk", workingDirectory: "/tmp" });
  return agentId;
}
function runtime(agentId: string) {
  return sqlite
    .query<{ runtime_id: string }, [string]>(
      "SELECT runtime_id FROM gateway_agent_incidents WHERE agent_id = ?",
    )
    .get(agentId)!.runtime_id;
}

beforeEach(() => {
  _clearAgentsForTest();
  previousRegistry = getDriverRegistry();
  setDriverRegistry(new DriverRegistry());
  driver = new IncidentDriver();
  getDriverRegistry().register({
    type: "sdk",
    factory: async () => driver,
    description: "Incident integration fixture",
    defaultCapabilities: driver.getCapabilities(),
    supportedProviders: ["claude"],
  });
  for (const key of envKeys) savedEnv.set(key, process.env[key]);
  delete process.env["GATEWAY_ADMIN_KEY"];
  delete process.env["JWT_SECRET"];
  process.env["GATEWAY_NOTIFICATION_RECIPIENTS"] = "operator-a,operator-b";
  auth = { isAdmin: true, userId: "incident-reviewer", workspaceIds: [] };
  clearNotifications();
  clearPreferences();
  for (const recipient of ["operator-a", "operator-b"])
    updatePreferences(recipient, {
      categories: { agents: { channels: ["in_app"] } },
    });
});
afterEach(async () => {
  sqlite.exec("DROP TRIGGER IF EXISTS incident_test_registration_failure");
  sqlite.exec("DROP TRIGGER IF EXISTS incident_test_transition_failure");
  sqlite.exec("DROP TRIGGER IF EXISTS incident_test_audit_failure");
  driver.failTermination = false;
  _clearAgentsForTest();
  for (const id of driver.ids()) await driver.terminate(id);
  setDriverRegistry(previousRegistry);
  for (const id of ids.splice(0)) {
    sqlite.query("DELETE FROM agents WHERE id = ?").run(id);
    sqlite
      .query(
        "DELETE FROM audit_logs WHERE resource = ? AND action = 'agent.incident.acknowledge'",
      )
      .run(id);
  }
  clearNotifications();
  clearPreferences();
  for (const key of envKeys) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("Managed agent incident notifications", () => {
  for (const cleanupFails of [false, true]) {
    test(`source registration failure ${cleanupFails ? "retains and closes" : "rolls back"} its admitted runtime`, async () => {
      const id = `incident-test-${crypto.randomUUID()}`;
      ids.push(id);
      sqlite.exec(`CREATE TRIGGER incident_test_registration_failure
        BEFORE INSERT ON gateway_agent_incidents
        BEGIN SELECT RAISE(FAIL, 'Fixture incident registration unavailable'); END`);
      driver.failTermination = cleanupFails;
      await expect(
        spawnAgent({ agentId: id, driver: "sdk", workingDirectory: "/tmp" }),
      ).rejects.toThrow(
        cleanupFails
          ? "cleanup could not be confirmed"
          : "Fixture incident registration unavailable",
      );
      expect(driver.terminations).toBe(1);
      expect(driver.ids().includes(id)).toBe(cleanupFails);
      expect((await getAgent(id)).runtimeAvailable).toBe(cleanupFails);
      if (cleanupFails) {
        expect(getAgentState(id)?.currentState).toBe(
          LifecycleState.TERMINATING,
        );
        await expect(
          sendMessage(id, "user", "Must not be admitted"),
        ).rejects.toThrow();
        expect(driver.history.get(id)).toEqual([]);
      }
    });
  }

  test("source registration failure cannot abandon a backend during service recovery", async () => {
    const id = await spawn();
    _clearAgentsForTest();
    sqlite.exec(`CREATE TRIGGER incident_test_registration_failure
      BEFORE INSERT ON gateway_agent_incidents
      BEGIN SELECT RAISE(FAIL, 'Fixture incident registration unavailable'); END`);
    await initializeAgentService();
    expect((await getAgent(id)).runtimeAvailable).toBe(true);
    expect(getAgentState(id)?.currentState).toBe(LifecycleState.READY);
    expect(driver.terminations).toBe(0);
    await sendMessage(id, "user", "Still owned after recovery");
    expect(driver.history.get(id)).toEqual([
      { role: "user", content: "Still owned after recovery" },
    ]);
  });

  test("service recovery retains the same failure episode even after its backend disappears", async () => {
    const id = await spawn();
    driver.fail(id);
    await until(() => getCurrentAgentIncident(id)?.kind === "failed");
    const incident = getCurrentAgentIncident(id)!;
    const runtimeId = runtime(id);
    _clearAgentsForTest();
    await initializeAgentService();
    expect((await getAgent(id)).runtimeAvailable).toBe(true);
    expect(runtime(id)).toBe(runtimeId);
    expect(getCurrentAgentIncident(id)).toEqual(incident);

    _clearAgentsForTest();
    await driver.terminate(id);
    await initializeAgentService();
    const saved = await getAgent(id);
    expect(saved.runtimeAvailable).toBe(false);
    expect(runtime(id)).toBe(runtimeId);
    // Reattachment can capture a fresher recovery checkpoint without creating
    // a new attention episode or resetting its delivery identity.
    expect(getCurrentAgentIncident(id)).toEqual({
      ...incident,
      recoveryCheckpointId: saved.recoveryCheckpointId,
    });
  });

  test("incident storage failure preserves the real failed lifecycle and explicit cleanup", async () => {
    const id = await spawn();
    sqlite.exec(`CREATE TRIGGER incident_test_transition_failure
      BEFORE UPDATE ON gateway_agent_incidents
      BEGIN SELECT RAISE(FAIL, 'Fixture incident update unavailable'); END`);
    driver.fail(id);
    await until(
      () => getAgentState(id)?.currentState === LifecycleState.FAILED,
    );
    expect((await getAgent(id)).runtimeAvailable).toBe(true);
    expect(getCurrentAgentIncident(id)).toBeUndefined();
    sqlite.exec("DROP TRIGGER incident_test_transition_failure");
    await terminateAgent(id);
    expect((await getAgent(id)).runtimeAvailable).toBe(false);
    expect(driver.ids()).not.toContain(id);
  });

  test("retains one safe failure episode through duplicate events, inbox deletion and automatic cleanup", async () => {
    const id = await spawn();
    await sendMessage(id, "user", "private-user-prompt");
    driver.fail(id);
    await until(() => getCurrentAgentIncident(id)?.kind === "failed");
    const incident = getCurrentAgentIncident(id)!;
    expect(incident.recoveryCheckpointId).toBeString();
    const notifications = processOperatorNotifications().filter(
      (n) => n.source.id === id,
    );
    expect(notifications).toHaveLength(2);
    for (const notification of notifications) {
      expect(notification.type).toBe("agent.failed");
      expect(notification.link).toBe(
        `/agents?agentId=${encodeURIComponent(id)}`,
      );
      expect(notification.metadata?.["recoveryCheckpointId"]).toBe(
        incident.recoveryCheckpointId,
      );
      const exposed = JSON.stringify(notification);
      expect(exposed).not.toContain("private-user-prompt");
      expect(exposed).not.toContain("private-provider-error");
      expect(exposed).not.toContain("credential-path");
      expect(exposed).not.toContain(runtime(id));
    }
    const first = notifications.find((n) => n.recipientId === "operator-a")!;
    deleteNotification("operator-a", first.id);
    expect(
      processOperatorNotifications().filter((n) => n.source.id === id),
    ).toEqual([]);
    await terminateAgent(id);
    expect(getCurrentAgentIncident(id)).toMatchObject({
      id: incident.id,
      active: true,
    });
    expect(
      agentNotificationIsActionable(incident.id, "failed", new Date()),
    ).toBe(true);
  });

  test("allows an authenticated operator to review an auto-exited runtime without pretending to stop it", async () => {
    const id = await spawn();
    driver.crash(id);
    await until(() => getCurrentAgentIncident(id)?.active === true);
    await until(
      () => getAgentState(id)?.currentState === LifecycleState.TERMINATED,
    );
    const incident = getCurrentAgentIncident(id)!;
    const before = driver.terminations;
    const detail = await app.request(`/agents/${id}/incidents/current`);
    expect((await detail.json()).data.incident).toMatchObject({
      id: incident.id,
      kind: "failed",
      active: true,
    });
    const response = await app.request(
      `/agents/${id}/incidents/${incident.id}/acknowledge`,
      { method: "POST" },
    );
    expect(response.status).toBe(200);
    const reviewed = (await response.json()).data.incident;
    expect(reviewed).toMatchObject({
      id: incident.id,
      active: false,
      resolution: "operator_acknowledged",
    });
    expect(reviewed.runtimeId).toBeUndefined();
    expect(driver.terminations).toBe(before);
    expect(
      agentNotificationIsActionable(incident.id, "failed", new Date()),
    ).toBe(false);
    const duplicate = await app.request(
      `/agents/${id}/incidents/${incident.id}/acknowledge`,
      { method: "POST" },
    );
    expect(duplicate.status).toBe(200);
    expect((await duplicate.json()).data.incident.resolvedAt).toBe(
      reviewed.resolvedAt,
    );
    const audits = sqlite
      .query<{ metadata: Uint8Array }, [string]>(
        "SELECT metadata FROM audit_logs WHERE action = 'agent.incident.acknowledge' AND resource = ?",
      )
      .all(id);
    expect(audits).toHaveLength(1);
    expect(
      JSON.parse(Buffer.from(audits[0]!.metadata).toString()),
    ).toMatchObject({ incidentId: incident.id, actorId: "incident-reviewer" });
    expect((await getAgent(id)).runtimeAvailable).toBe(false);
  });

  test("an audit write failure rolls back the incident acknowledgement", async () => {
    const id = await spawn();
    const episodeId = recordAgentIncident(id, runtime(id), "failed")!;
    sqlite.exec(`CREATE TRIGGER incident_test_audit_failure
      BEFORE INSERT ON audit_logs
      WHEN NEW.action = 'agent.incident.acknowledge'
      BEGIN SELECT RAISE(FAIL, 'Fixture audit unavailable'); END`);
    expect(() => acknowledgeAgentIncident(id, episodeId, "operator")).toThrow(
      "Fixture audit unavailable",
    );
    expect(getCurrentAgentIncident(id)).toMatchObject({
      id: episodeId,
      active: true,
    });
    expect(agentNotificationIsActionable(episodeId, "failed", new Date())).toBe(
      true,
    );
    sqlite.exec("DROP TRIGGER incident_test_audit_failure");
    expect(acknowledgeAgentIncident(id, episodeId, "operator")).toMatchObject({
      id: episodeId,
      active: false,
      resolution: "operator_acknowledged",
    });
  });

  for (const reviewed of [false, true]) {
    test(`a ${reviewed ? "reviewed" : "pending"} stall gets a new episode only after actual recovery`, async () => {
      const id = await spawn();
      await sendMessage(id, "user", "Slow task");
      driver.changeState(id, "stalled");
      await until(() => getCurrentAgentIncident(id)?.kind === "stalled");
      const incident = getCurrentAgentIncident(id)!;
      const identity = runtime(id);
      if (reviewed) {
        acknowledgeAgentIncident(id, incident.id, "operator");
        recordAgentIncident(id, identity, "stalled");
        expect(getCurrentAgentIncident(id)).toMatchObject({
          id: incident.id,
          active: false,
        });
      }
      await expect(resumeAgent(id)).rejects.toThrow("must be idle");
      driver.changeState(id, "idle");
      await until(
        () => getCurrentAgentIncident(id)?.resolution === "recovered",
      );
      expect(
        agentNotificationIsActionable(incident.id, "stalled", new Date()),
      ).toBe(false);
      await sendMessage(id, "user", "Another task");
      driver.changeState(id, "stalled");
      await until(() => getCurrentAgentIncident(id)?.active === true);
      const current = getCurrentAgentIncident(id)!;
      expect(current.id).not.toBe(incident.id);
      const stale = await app.request(
        `/agents/${id}/incidents/${incident.id}/acknowledge`,
        { method: "POST" },
      );
      expect(stale.status).toBe(409);
      expect(getCurrentAgentIncident(id)).toMatchObject({
        id: current.id,
        active: true,
      });
    });
  }

  test("fences a replacement runtime from an old callback or old acknowledgement", async () => {
    const id = await spawn();
    const oldRuntime = runtime(id);
    const oldEpisode = recordAgentIncident(id, oldRuntime, "failed")!;
    const replacementRuntime = crypto.randomUUID();
    beginAgentIncidentRuntime(id, replacementRuntime);
    const currentEpisode = recordAgentIncident(
      id,
      replacementRuntime,
      "stalled",
    )!;
    expect(recordAgentIncident(id, oldRuntime, "failed")).toBeUndefined();
    resolveAgentIncident(id, oldRuntime, "operator_stop");
    expect(
      acknowledgeAgentIncident(id, oldEpisode, "operator"),
    ).toBeUndefined();
    expect(getCurrentAgentIncident(id)).toMatchObject({
      id: currentEpisode,
      kind: "stalled",
      active: true,
    });
  });

  test("does not turn a recoverable idle warning into a failed lifecycle or notification", async () => {
    const id = await spawn();
    driver.warn(id);
    await Bun.sleep(5);
    expect(getAgentState(id)?.currentState).toBe(LifecycleState.READY);
    expect(getCurrentAgentIncident(id)).toBeUndefined();
    expect(
      processOperatorNotifications().filter((n) => n.source.id === id),
    ).toEqual([]);
  });

  test("a deliberate operator stop resolves the episode after confirmed termination", async () => {
    const id = await spawn();
    driver.fail(id);
    await until(() => getCurrentAgentIncident(id)?.active === true);
    const episode = getCurrentAgentIncident(id)!;
    const response = await app.request(`/agents/${id}`, { method: "DELETE" });
    expect(response.status).toBe(202);
    expect(getCurrentAgentIncident(id)).toMatchObject({
      id: episode.id,
      active: false,
      resolution: "operator_stop",
    });
    expect(recordAgentIncident(id, runtime(id), "failed")).toBeUndefined();
    expect(
      agentNotificationIsActionable(episode.id, "failed", new Date()),
    ).toBe(false);
  });

  test("successful checkpoint recovery resolves its source only after replacement activation", async () => {
    const id = await spawn();
    await sendMessage(id, "user", "Preserved task");
    driver.fail(id);
    await until(() => getCurrentAgentIncident(id)?.active === true);
    const episode = getCurrentAgentIncident(id)!;
    const result = await recoverAgent(id, "restart", {
      onProgress(progress) {
        if (
          progress.replacementAgentId &&
          !ids.includes(progress.replacementAgentId)
        )
          ids.push(progress.replacementAgentId);
        expect(getCurrentAgentIncident(id)).toMatchObject({
          id: episode.id,
          active: true,
        });
      },
    });
    expect(result.phase).toBe("replacement_activated");
    expect(getCurrentAgentIncident(id)).toMatchObject({
      id: episode.id,
      active: false,
      resolution: "recovered",
    });
    expect((await getAgent(result.replacementAgentId!)).runtimeAvailable).toBe(
      true,
    );
  });

  test("requires admin review and derives the audit actor from authentication", async () => {
    const id = await spawn();
    const episode = recordAgentIncident(id, runtime(id), "failed")!;
    process.env["GATEWAY_ADMIN_KEY"] = "incident-auth-test";
    auth = { isAdmin: false, userId: "observer", workspaceIds: [] };
    const path = `/agents/${id}/incidents/${episode}/acknowledge`;
    expect((await app.request(path, { method: "POST" })).status).toBe(403);
    expect((await app.request(`/agents/${id}/incidents/current`)).status).toBe(
      403,
    );
    auth = undefined;
    expect((await app.request(path, { method: "POST" })).status).toBe(401);
    expect(getCurrentAgentIncident(id)?.active).toBe(true);
    auth = { isAdmin: true, userId: "trusted-reviewer", workspaceIds: [] };
    const reviewed = await app.request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ actorId: "forged", runtimeId: "forged" }),
    });
    expect(reviewed.status).toBe(200);
    const audit = sqlite
      .query<{ metadata: Uint8Array }, [string]>(
        "SELECT metadata FROM audit_logs WHERE action = 'agent.incident.acknowledge' AND resource = ?",
      )
      .get(id)!;
    expect(JSON.parse(Buffer.from(audit.metadata).toString()).actorId).toBe(
      "trusted-reviewer",
    );
  });

  test("fresh workers recover a persisted incident, race once and retain the receipt after inbox deletion", async () => {
    const directory = await mkdtemp(
      join(tmpdir(), "flywheel-agent-incidents-"),
    );
    const file = join(directory, "gateway.sqlite");
    const serviceUrl = new URL(
      "../services/notification.service.ts",
      import.meta.url,
    ).href;
    const sourceUrl = new URL(
      "../services/agent-incidents.service.ts",
      import.meta.url,
    ).href;
    const databaseUrl = new URL("../db/connection.ts", import.meta.url).href;
    const run = async (source: string) => {
      const child = Bun.spawn([process.execPath, "--eval", source], {
        env: {
          ...process.env,
          NODE_ENV: "test",
          LOG_LEVEL: "silent",
          DB_FILE_NAME: file,
          DB_AUTO_MIGRATE: "1",
          NOTIFICATION_SERVICE_URL: serviceUrl,
          INCIDENT_SERVICE_URL: sourceUrl,
          INCIDENT_DATABASE_URL: databaseUrl,
          GATEWAY_NOTIFICATION_RECIPIENTS: "operator",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exit, output, errors] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      if (exit !== 0)
        throw new Error(`Agent incident process failed: ${errors}`);
      return JSON.parse(output);
    };
    await run(`
      const { sqlite } = await import(process.env.INCIDENT_DATABASE_URL);
      const source = await import(process.env.INCIDENT_SERVICE_URL);
      const service = await import(process.env.NOTIFICATION_SERVICE_URL);
      sqlite.query("INSERT INTO agents (id, repo_url, task, model, status, created_at, updated_at) VALUES ('crashed-agent', '', '', 'test', 'terminated', unixepoch(), unixepoch())").run();
      source.beginAgentIncidentRuntime('crashed-agent', crypto.randomUUID());
      const runtime = sqlite.query("SELECT runtime_id FROM gateway_agent_incidents WHERE agent_id = 'crashed-agent'").get();
      const episode = source.recordAgentIncident('crashed-agent', runtime.runtime_id, 'failed');
      service.updatePreferences('operator', { categories: { agents: { channels: ['in_app'] } } });
      console.log(JSON.stringify({ episode }));
    `);
    const processSource = `const service = await import(process.env.NOTIFICATION_SERVICE_URL); console.log(JSON.stringify(service.processOperatorNotifications().map(n => n.id)));`;
    const results = await Promise.all([run(processSource), run(processSource)]);
    const emitted = results.flat();
    expect(emitted).toHaveLength(1);
    const next = await run(
      `const service = await import(process.env.NOTIFICATION_SERVICE_URL); service.deleteNotification('operator', ${JSON.stringify(emitted[0])}); console.log(JSON.stringify(service.processOperatorNotifications()));`,
    );
    expect(next).toEqual([]);
  }, 30_000);
});
