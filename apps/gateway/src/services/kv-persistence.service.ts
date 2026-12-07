/**
 * Durable SQLite Key-Value Persistence Service (bd-7ojci.5)
 *
 * Provides write-through and read-through SQLite storage (`gateway_kv_store`)
 * for control-plane services (`config.service.ts`, `feature-flag.service.ts`,
 * `cost-cap.service.ts`, and `secrets-provider.service.ts`) so runtime state
 * survives process restarts.
 */

import { sqlite } from "../db";

let tableInitialized = false;

function ensureKvTable(): void {
  if (tableInitialized) return;
  try {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS gateway_kv_store (
        namespace TEXT NOT NULL,
        key TEXT NOT NULL,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (namespace, key)
      )
    `);
    tableInitialized = true;
  } catch {
    // Ignore if sqlite is closed during teardown
  }
}

export function kvSet<T>(
  namespace: string,
  key: string,
  value: T,
  options: { required?: boolean } = {},
): void {
  ensureKvTable();
  try {
    sqlite
      .query(
        `INSERT OR REPLACE INTO gateway_kv_store (namespace, key, value_json, updated_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(namespace, key, JSON.stringify(value), Date.now());
  } catch (error) {
    if (options.required) throw error;
    // Non-fatal fallback if DB is closed
  }
}

export function kvGet<T>(
  namespace: string,
  key: string,
  options: { required?: boolean } = {},
): T | undefined {
  return kvGetEntry<T>(namespace, key, options)?.value;
}

export function kvGetEntry<T>(
  namespace: string,
  key: string,
  options: { required?: boolean } = {},
): { value: T; updatedAt: number } | undefined {
  ensureKvTable();
  try {
    const row = sqlite
      .query<{ value_json: string; updated_at: number }, [string, string]>(
        `SELECT value_json, updated_at FROM gateway_kv_store WHERE namespace = ? AND key = ?`,
      )
      .get(namespace, key);
    if (!row) return undefined;
    return {
      value: JSON.parse(row.value_json) as T,
      updatedAt: row.updated_at,
    };
  } catch (error) {
    if (options.required) throw error;
    return undefined;
  }
}

export function kvGetAll<T>(
  namespace: string,
  options: { required?: boolean } = {},
): Array<{ key: string; value: T; updatedAt: number }> {
  ensureKvTable();
  try {
    const rows = sqlite
      .query(
        `SELECT key, value_json, updated_at FROM gateway_kv_store WHERE namespace = ? ORDER BY updated_at ASC`,
      )
      .all(namespace) as Array<{
      key: string;
      value_json: string;
      updated_at: number;
    }>;
    const out: Array<{ key: string; value: T; updatedAt: number }> = [];
    for (const row of rows) {
      try {
        out.push({
          key: row.key,
          value: JSON.parse(row.value_json) as T,
          updatedAt: Number(row.updated_at),
        });
      } catch (error) {
        if (options.required) throw error;
        // Skip malformed entry
      }
    }
    return out;
  } catch (error) {
    if (options.required) throw error;
    return [];
  }
}

export function kvDelete(
  namespace: string,
  key: string,
  options: { required?: boolean } = {},
): void {
  ensureKvTable();
  try {
    sqlite
      .query(`DELETE FROM gateway_kv_store WHERE namespace = ? AND key = ?`)
      .run(namespace, key);
  } catch (error) {
    if (options.required) throw error;
    // Ignore
  }
}

export function kvClearNamespace(namespace: string): void {
  ensureKvTable();
  try {
    sqlite
      .query(`DELETE FROM gateway_kv_store WHERE namespace = ?`)
      .run(namespace);
  } catch {
    // Ignore
  }
}
