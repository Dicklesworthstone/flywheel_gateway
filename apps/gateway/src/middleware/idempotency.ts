/**
 * Idempotency Middleware - Ensures safe request retries.
 *
 * Clients include an `Idempotency-Key` header with a unique identifier.
 * The middleware:
 * 1. On first request: Execute handler, cache response with key
 * 2. On duplicate request: Return cached response without re-execution
 * 3. On concurrent duplicate: Block until first completes, return same result
 */

import { createHash } from "node:crypto";
import type { Context, Next } from "hono";
import { getCorrelationId, getLogger } from "./correlation";

// ============================================================================
// Types
// ============================================================================

export interface IdempotencyRecord {
  key: string;
  method: string;
  path: string;
  status: number;
  headers: Record<string, string>;
  body: string | ArrayBuffer | null;
  createdAt: Date;
  expiresAt: Date;
  fingerprint: string;
}

export interface IdempotencyConfig {
  /** Header name for the idempotency key (default: "Idempotency-Key") */
  headerName?: string;
  /** TTL for cached responses in milliseconds (default: 24 hours) */
  ttlMs?: number;
  /** Methods that require idempotency (default: ["POST", "PUT", "PATCH"]) */
  methods?: string[];
  /** Maximum number of cached records (default: 10000) */
  maxRecords?: number;
  /** Paths to exclude from idempotency checks (default: []) */
  excludePaths?: string[];
}

type PendingOutcome = IdempotencyRecord | "retry" | "still_processing";

type PendingRequest = {
  fingerprint: string;
  promise: Promise<PendingOutcome>;
  settle: (outcome: PendingOutcome) => void;
  createdAt: number;
  waitExpired: boolean;
};

/** Maximum age for pending requests before they're considered stale (5 minutes) */
const PENDING_REQUEST_MAX_AGE_MS = 5 * 60 * 1000;

// ============================================================================
// Key Scoping
// ============================================================================

type AuthLike = {
  userId?: unknown;
  apiKeyId?: unknown;
  workspaceIds?: unknown;
  isAdmin?: unknown;
};

function getIdempotencyScopeKey(c: Context): string | null {
  const auth = c.get("auth") as AuthLike | undefined;
  if (!auth || typeof auth !== "object") return null;

  const userId = typeof auth.userId === "string" ? auth.userId : undefined;
  const apiKeyId =
    typeof auth.apiKeyId === "string" ? auth.apiKeyId : undefined;
  const isAdmin = auth.isAdmin === true;
  const workspaceIds = Array.isArray(auth.workspaceIds)
    ? auth.workspaceIds.filter((id): id is string => typeof id === "string")
    : [];

  // Stable ordering so the same context yields the same scope key
  workspaceIds.sort();

  return JSON.stringify([isAdmin, userId, apiKeyId, workspaceIds]);
}

function getScopedIdempotencyKey(c: Context, idempotencyKey: string): string {
  return JSON.stringify([getIdempotencyScopeKey(c), idempotencyKey]);
}

// ============================================================================
// In-Memory Store
// ============================================================================

const idempotencyStore = new Map<string, IdempotencyRecord>();
const pendingRequests = new Map<string, PendingRequest>();

/** Singleton cleanup interval handle */
let cleanupIntervalHandle: ReturnType<typeof setInterval> | null = null;

/**
 * Get a cached idempotency record.
 */
export function getIdempotencyRecord(
  key: string,
): IdempotencyRecord | undefined {
  const record = idempotencyStore.get(key);
  if (!record) {
    return undefined;
  }
  // Check expiration
  if (record.expiresAt <= new Date()) {
    idempotencyStore.delete(key);
    return undefined;
  }
  return record;
}

/**
 * Store an idempotency record.
 */
export function setIdempotencyRecord(record: IdempotencyRecord): void {
  idempotencyStore.set(record.key, record);
}

/**
 * Delete an idempotency record.
 */
export function deleteIdempotencyRecord(key: string): boolean {
  return idempotencyStore.delete(key);
}

/**
 * Clear expired records from the store.
 */
export function pruneExpiredRecords(): number {
  const now = new Date();
  let count = 0;
  for (const [key, record] of idempotencyStore) {
    if (record.expiresAt <= now) {
      idempotencyStore.delete(key);
      count++;
    }
  }
  return count;
}

/**
 * Release waiters after the deadline. Only the owner can release the key:
 * a slow handler can still commit a side effect after its waiters time out.
 */
export function pruneStalePendingRequests(): number {
  const now = Date.now();
  let count = 0;
  for (const pending of pendingRequests.values()) {
    if (
      !pending.waitExpired &&
      now - pending.createdAt > PENDING_REQUEST_MAX_AGE_MS
    ) {
      pending.waitExpired = true;
      pending.settle("still_processing");
      count++;
    }
  }
  return count;
}

/**
 * Clear all records from the store (for testing).
 */
export function clearIdempotencyStore(): void {
  stopIdempotencyCleanup();
  idempotencyStore.clear();
  pendingRequests.clear();
}

/**
 * Enforce maximum number of records in the store.
 * Removes oldest records (based on insertion order) until size <= max.
 */
export function enforceMaxRecords(max: number): number {
  if (idempotencyStore.size <= max) {
    return 0;
  }

  let count = 0;
  // Map iterates in insertion order. Since we only append new records,
  // the first items are the oldest.
  const iterator = idempotencyStore.keys();
  while (idempotencyStore.size > max) {
    const result = iterator.next();
    if (result.done) break;
    idempotencyStore.delete(result.value);
    count++;
  }
  return count;
}

/**
 * Stop the cleanup interval (for graceful shutdown or testing).
 */
export function stopIdempotencyCleanup(): void {
  if (cleanupIntervalHandle !== null) {
    clearInterval(cleanupIntervalHandle);
    cleanupIntervalHandle = null;
  }
}

/**
 * Get store statistics.
 */
export function getIdempotencyStats(): {
  totalRecords: number;
  pendingRequests: number;
  oldestRecord: Date | null;
  newestRecord: Date | null;
} {
  let oldest: Date | null = null;
  let newest: Date | null = null;

  for (const record of idempotencyStore.values()) {
    if (!oldest || record.createdAt < oldest) {
      oldest = record.createdAt;
    }
    if (!newest || record.createdAt > newest) {
      newest = record.createdAt;
    }
  }

  return {
    totalRecords: idempotencyStore.size,
    pendingRequests: pendingRequests.size,
    oldestRecord: oldest,
    newestRecord: newest,
  };
}

// ============================================================================
// Request Fingerprinting
// ============================================================================

/**
 * Generate a fingerprint for a request to detect mismatched replay attempts.
 */
async function generateFingerprint(request: Request): Promise<string> {
  const url = new URL(request.url);
  const meta = [
    request.method,
    url.pathname + url.search,
    request.headers.get("content-type"),
  ];
  return createHash("sha256")
    .update(JSON.stringify(meta))
    .update(new Uint8Array(await request.clone().arrayBuffer()))
    .digest("hex");
}

function replayResponse(record: IdempotencyRecord): Response {
  const headers = new Headers(record.headers);
  headers.set("X-Idempotent-Replayed", "true");
  return new Response(record.body, { status: record.status, headers });
}

function mismatchResponse(c: Context) {
  return c.json(
    {
      error: {
        code: "IDEMPOTENCY_KEY_MISMATCH",
        message: "Idempotency key was used with a different request",
        correlationId: getCorrelationId(),
        timestamp: new Date().toISOString(),
      },
    },
    422,
  );
}

// ============================================================================
// Middleware
// ============================================================================

const DEFAULT_CONFIG: Required<IdempotencyConfig> = {
  headerName: "Idempotency-Key",
  ttlMs: 24 * 60 * 60 * 1000, // 24 hours
  methods: ["POST", "PUT", "PATCH"],
  maxRecords: 10000,
  excludePaths: [],
};

/**
 * Idempotency middleware for Hono.
 *
 * Usage:
 * ```typescript
 * app.use("/api/*", idempotencyMiddleware());
 * ```
 */
export function idempotencyMiddleware(config: IdempotencyConfig = {}) {
  const settings = { ...DEFAULT_CONFIG, ...config };

  // Start periodic cleanup (singleton - only creates one interval regardless of how many times middleware is mounted)
  if (cleanupIntervalHandle === null) {
    cleanupIntervalHandle = setInterval(() => {
      pruneExpiredRecords();
      enforceMaxRecords(settings.maxRecords);
      pruneStalePendingRequests();
    }, 60000); // Every minute

    // Don't keep the process alive just for cleanup
    if (cleanupIntervalHandle.unref) {
      cleanupIntervalHandle.unref();
    }
  }

  return async (c: Context, next: Next) => {
    const log = getLogger();
    const method = c.req.method;
    const path = c.req.path;

    // Skip if method doesn't require idempotency
    if (!settings.methods.includes(method)) {
      await next();
      return;
    }

    // Skip excluded paths
    if (settings.excludePaths.some((p) => path.startsWith(p))) {
      await next();
      return;
    }

    // Get idempotency key from header
    const idempotencyKey = c.req.header(settings.headerName);
    if (!idempotencyKey) {
      // No key provided, proceed normally
      await next();
      return;
    }

    const scopedKey = getScopedIdempotencyKey(c, idempotencyKey);

    // Validate key format (should be UUID-like or reasonable string)
    if (idempotencyKey.length < 8 || idempotencyKey.length > 256) {
      return c.json(
        {
          error: {
            code: "INVALID_IDEMPOTENCY_KEY",
            message: "Idempotency-Key must be between 8 and 256 characters",
            correlationId: getCorrelationId(),
            timestamp: new Date().toISOString(),
          },
        },
        400,
      );
    }

    const fingerprint = await generateFingerprint(c.req.raw);
    // Acquire synchronously after fingerprinting. When an owner fails, all
    // waiters re-enter this loop so only one can become the next owner.
    while (true) {
      const cached = getIdempotencyRecord(scopedKey);
      if (cached) {
        return cached.fingerprint === fingerprint
          ? replayResponse(cached)
          : mismatchResponse(c);
      }
      const pending = pendingRequests.get(scopedKey);
      if (!pending) break;
      if (pending.fingerprint !== fingerprint) return mismatchResponse(c);

      const outcome = await pending.promise;
      if (outcome === "still_processing") {
        return c.json(
          {
            error: {
              code: "IDEMPOTENCY_IN_PROGRESS",
              message:
                "The original request is still processing. Retry with the same key.",
              correlationId: getCorrelationId(),
              timestamp: new Date().toISOString(),
            },
          },
          409,
        );
      }
      if (outcome !== "retry") return replayResponse(outcome);
    }

    const { promise, resolve: settle } =
      Promise.withResolvers<PendingOutcome>();
    const owner = {
      fingerprint,
      promise,
      settle,
      createdAt: Date.now(),
      waitExpired: false,
    };
    pendingRequests.set(scopedKey, owner);
    let outcome: PendingOutcome = "retry";
    try {
      await next();

      const response = c.res;
      const { status } = response;
      const cacheable =
        (status >= 200 && status < 300) ||
        (status >= 400 && status < 500 && ![408, 425, 429].includes(status));
      if (cacheable) {
        const headers: Record<string, string> = {};
        response.headers.forEach((value, key) => {
          if (
            key === "content-type" ||
            key === "location" ||
            key.startsWith("x-")
          ) {
            headers[key] = value;
          }
        });
        const record: IdempotencyRecord = {
          key: scopedKey,
          method,
          path,
          status,
          headers,
          body:
            response.body === null
              ? null
              : await response.clone().arrayBuffer(),
          createdAt: new Date(),
          expiresAt: new Date(Date.now() + settings.ttlMs),
          fingerprint,
        };
        setIdempotencyRecord(record);
        outcome = record;
        log.debug({ status }, "Cached idempotent response");
      }
    } finally {
      if (pendingRequests.get(scopedKey) === owner)
        pendingRequests.delete(scopedKey);
      settle(outcome);
    }
  };
}
