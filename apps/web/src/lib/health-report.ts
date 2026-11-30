type ReportKind = "system_snapshot" | "safety_posture";

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function strings(value: unknown): boolean {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function healthStatus(value: unknown): boolean {
  return value === "healthy" || value === "degraded" || value === "unhealthy";
}

function validTools(value: unknown): boolean {
  return ["dcg", "slb", "ubs"].every((key) => {
    const tool = record(record(value)[key]);
    return typeof tool["installed"] === "boolean" && typeof tool["healthy"] === "boolean" &&
      (tool["version"] == null || typeof tool["version"] === "string");
  });
}

function validReport(data: Record<string, unknown>, kind: ReportKind): boolean {
  const summary = record(data["summary"]);
  if (!validTools(data["tools"]) || !strings(summary["issues"])) return false;
  if (kind === "safety_posture") {
    const checksums = record(data["checksums"]);
    return healthStatus(data["status"]) && typeof summary["overallHealthy"] === "boolean" &&
      strings(summary["recommendations"]) && typeof checksums["isStale"] === "boolean" &&
      typeof checksums["toolsWithChecksums"] === "number" && typeof checksums["staleThresholdMs"] === "number" &&
      (checksums["registryAgeMs"] === null || typeof checksums["registryAgeMs"] === "number");
  }

  const meta = record(data["meta"]);
  const ntm = record(data["ntm"]);
  const beads = record(data["beads"]);
  const counts = record(beads["statusCounts"]);
  const sessions = ntm["sessions"];
  return ["status", "ntm", "beads", "agentMail", "tools"].every((key) => healthStatus(summary[key]) || summary[key] === "unknown") &&
    typeof meta["generatedAt"] === "string" && typeof meta["generationDurationMs"] === "number" &&
    typeof beads["bvAvailable"] === "boolean" && typeof beads["actionableCount"] === "number" &&
    ["open", "inProgress", "blocked", "closed", "total"].every((key) => typeof counts[key] === "number") &&
    strings(ntm["alerts"]) && Array.isArray(sessions) && sessions.every((session) => {
      const entry = record(session);
      const agents = entry["agents"];
      return typeof entry["name"] === "string" && Array.isArray(agents) && agents.every((agent) => {
        const item = record(agent);
        return ["type", "state", "pane"].every((key) => typeof item[key] === "string") &&
          ["variant", "currentBead"].every((key) => item[key] == null || typeof item[key] === "string");
      });
    });
}

/** Health endpoints use HTTP 503 for a completed assessment that found a problem. */
export async function readHealthReport<T>(response: Response, kind: ReportKind): Promise<T> {
  const body = record(await response.json().catch(() => null));
  const wrapped = "object" in body || "data" in body;
  const data = wrapped ? record(body["data"]) : body;
  const status = kind === "system_snapshot" ? record(data["summary"])["status"] : data["status"];
  const unhealthyReport = response.status === 503 && body["object"] === kind && status === "unhealthy";
  if ("error" in body || (!response.ok && !unhealthyReport)) {
    const message = record(body["error"])["message"] ?? body["message"];
    throw new Error(typeof message === "string" ? message : `HTTP ${response.status}`);
  }
  if (("object" in body && body["object"] !== kind) || !validReport(data, kind)) {
    throw new Error(`Invalid ${kind} response`);
  }
  return data as T;
}
