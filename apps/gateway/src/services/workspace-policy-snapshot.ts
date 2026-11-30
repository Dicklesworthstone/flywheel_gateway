import { z } from "zod";
import { sqlite } from "../db";
import { redactSensitiveData } from "./audit-redaction.service";
import { validateRule } from "./safety-rules.engine";

export class InvalidBackupError extends Error {}

const scope = z.enum(["agent", "workspace", "session"]);
const category = z.enum([
  "filesystem",
  "git",
  "network",
  "execution",
  "resources",
  "content",
]);
const count = z.number().nonnegative();
const flag = z.union([z.literal(0), z.literal(1)]);
const condition = z.strictObject({
  field: z.string().min(1),
  patternType: z.enum(["glob", "regex", "exact", "prefix", "suffix"]),
  pattern: z.string().min(1),
  negate: z.boolean().optional(),
});

// Keep the existing SQLite JSON text byte-for-byte, but validate its contents
// before it can be archived or written back into an active policy.
function jsonText(schema: z.ZodType) {
  return z.string().refine((value) => {
    try {
      return schema.safeParse(JSON.parse(value)).success;
    } catch {
      return false;
    }
  }, "Invalid policy JSON");
}

const common = {
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().nullable(),
  enabled: flag,
  created_at: z.number().int(),
  updated_at: z.number().int(),
};

const config = z.strictObject({
  ...common,
  category_enables: jsonText(z.record(category, z.boolean())),
  rate_limits: jsonText(
    z.strictObject({
      scope,
      limits: z.strictObject({
        tokensPerMinute: count,
        requestsPerMinute: count,
        fileWritesPerMinute: count,
        networkRequestsPerMinute: count,
        commandsPerMinute: count,
      }),
      burstAllowance: count,
      cooldownSeconds: count,
    }),
  ),
  budget: jsonText(
    z.strictObject({
      scope,
      limits: z.strictObject({
        totalTokens: count,
        totalDollars: count,
        perRequestDollars: count,
      }),
      alertThresholds: z.array(count),
      action: z.enum(["warn", "pause", "terminate"]),
    }),
  ),
  approval_workflow: jsonText(
    z.strictObject({
      enabled: z.boolean(),
      approvers: z.array(z.string()),
      timeoutMinutes: count,
      defaultAction: z.enum(["deny", "allow"]),
    }),
  ),
});

const ruleColumns = z.strictObject({
  ...common,
  config_id: z.string().min(1),
  category,
  conditions: jsonText(z.array(condition).min(1)),
  condition_logic: z.enum(["and", "or"]),
  action: z.enum(["allow", "deny", "warn", "approve"]),
  severity: z.enum(["low", "medium", "high", "critical"]),
  message: z.string().min(1),
  alternatives: jsonText(z.array(z.string())).nullable(),
  priority: z.number().int(),
});

export const WorkspacePolicySnapshotSchema = z
  .strictObject({
    configs: z.array(config),
    rules: z.array(ruleColumns),
  })
  .superRefine(({ configs, rules }, ctx) => {
    const configIds = new Set(configs.map((r) => r.id));
    if (
      configIds.size !== configs.length ||
      new Set(rules.map((r) => r.id)).size !== rules.length
    ) {
      ctx.addIssue({ code: "custom", message: "Duplicate policy identifier" });
    }
    for (const rule of rules) {
      if (!configIds.has(rule.config_id)) {
        ctx.addIssue({
          code: "custom",
          message: "Rule refers to a configuration outside the snapshot",
        });
      }
    }
  });

type Snapshot = z.infer<typeof WorkspacePolicySnapshotSchema>;

const policyTables = {
  safety_configs: Object.keys(config.shape),
  safety_rules: Object.keys(ruleColumns.shape),
};

function checkOwnership(workspaceId: string): void {
  if (
    sqlite
      .query(`SELECT 1 FROM safety_rules r JOIN safety_configs c ON r.config_id = c.id
    WHERE r.workspace_id <> c.workspace_id AND (r.workspace_id = ? OR c.workspace_id = ?) LIMIT 1`)
      .get(workspaceId, workspaceId)
  ) {
    throw new InvalidBackupError(
      "A policy rule references a configuration belonging to another workspace",
    );
  }
}

export function captureWorkspacePolicy(workspaceId: string): Snapshot {
  checkOwnership(workspaceId);
  const read = (table: keyof typeof policyTables) =>
    sqlite
      .query(
        `SELECT ${policyTables[table].join(", ")} FROM ${table} WHERE workspace_id = ? ORDER BY id`,
      )
      .all(workspaceId);
  const result = WorkspacePolicySnapshotSchema.safeParse({
    configs: read("safety_configs"),
    rules: read("safety_rules"),
  });
  if (!result.success)
    throw new InvalidBackupError(
      "Workspace contains an unsupported or invalid policy",
    );
  validatePolicyForRecovery(result.data);
  return result.data;
}

export function validatePolicyForRecovery(snapshot: Snapshot): void {
  for (const rule of snapshot.rules) {
    const errors = validateRule({
      name: rule.name,
      category: rule.category,
      action: rule.action,
      severity: rule.severity,
      message: rule.message,
      conditions: JSON.parse(rule.conditions),
    });
    if (errors.length)
      throw new InvalidBackupError("Snapshot contains an invalid safety rule");
  }
  // Silently masking a rule condition could change which operations it denies.
  // Refuse to archive recognized credentials instead of creating a lossy backup.
  if (
    JSON.stringify(redactSensitiveData(snapshot)) !== JSON.stringify(snapshot)
  ) {
    throw new InvalidBackupError(
      "Policy contains sensitive data. Remove embedded credentials before backup.",
    );
  }
}

export function applyWorkspacePolicy(
  workspaceId: string,
  snapshot: Snapshot,
): void {
  checkOwnership(workspaceId);
  // Defer constraints until all rules are restored. Historical violations or
  // approvals referring to a removed rule must abort the entire transaction.
  sqlite.exec("PRAGMA defer_foreign_keys = ON");
  function removeMissing(table: keyof typeof policyTables, ids: string[]) {
    sqlite
      .query(`DELETE FROM ${table} WHERE workspace_id = ?
      AND id NOT IN (SELECT value FROM json_each(?))`)
      .run(workspaceId, JSON.stringify(ids));
  }
  removeMissing(
    "safety_rules",
    snapshot.rules.map((row) => row.id),
  );
  removeMissing(
    "safety_configs",
    snapshot.configs.map((row) => row.id),
  );

  function write(
    table: keyof typeof policyTables,
    rows: Record<string, string | number | null>[],
  ) {
    const columns = policyTables[table];
    const updates = columns
      .filter((col) => col !== "id")
      .map((col) => `${col}=excluded.${col}`);
    const stmt =
      sqlite.query(`INSERT INTO ${table} (workspace_id, ${columns.join(", ")})
      VALUES (?, ${columns.map(() => "?").join(", ")}) ON CONFLICT(id) DO UPDATE SET ${updates.join(", ")}
      WHERE ${table}.workspace_id = excluded.workspace_id`);
    for (const row of rows) {
      if (
        !stmt.run(workspaceId, ...columns.map((column) => row[column] ?? null))
          .changes
      ) {
        throw new InvalidBackupError(
          "A policy identifier belongs to another workspace",
        );
      }
    }
  }
  write("safety_configs", snapshot.configs);
  write("safety_rules", snapshot.rules);
  if (sqlite.query("PRAGMA foreign_key_check").get()) {
    throw new InvalidBackupError(
      "Restoring these policies would break a reference in the gateway database",
    );
  }
}
