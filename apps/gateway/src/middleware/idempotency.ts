/**
 * Idempotency Middleware - Ensures safe request retries.
 *
 * Clients include an `Idempotency-Key` header with a unique identifier.
 * The middleware:
 * 1. On first request: Execute handler, cache its response, including failures
 * 2. On duplicate request: Return cached response without re-execution
 * 3. On concurrent duplicate: Block until first completes, return same result
 *
 * A failed HTTP response does not prove that the handler had no side effects.
 * Authentication, rate limiting and other pre-admission checks belong before
 * this middleware; an admitted operation keeps its key for the receipt TTL.
 */

import { createHash } from "node:crypto";
import type { Context, Next } from "hono";
import { sqlite } from "../db/connection";
import { getCorrelationId, getLogger } from "./correlation";
import {
  type IdempotencyRecord,
  SqliteIdempotencyStore,
} from "./idempotency.store";

// ============================================================================
// Types
// ============================================================================

export type { IdempotencyRecord } from "./idempotency.store";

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

type PendingRequest = {
  createdAt: number;
  waitExpired: boolean;
  wake: Set<() => void>;
};

const PENDING_REQUEST_MAX_AGE_MS = 5 * 60 * 1000;
const OTHER_WORKER_WAIT_MS = 1000;
const MAX_REPLAY_BYTES = 10 * 1024 * 1024;
const activeOwners = new Set<PendingRequest>();
const defaultStore = new SqliteIdempotencyStore(sqlite);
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
  // A token with no subject or API-key ID still identifies a distinct caller.
  const auth = c.get("auth") as AuthLike | undefined;
  const inputs = [
    getIdempotencyScopeKey(c),
    idempotencyKey,
    auth?.userId || auth?.apiKeyId ? null : c.req.header("Authorization"),
  ];
  return createHash("sha256").update(JSON.stringify(inputs)).digest("hex");
}

let cleanupIntervalHandle: ReturnType<typeof setInterval> | null = null;

export function getIdempotencyRecord(key: string) {
  return defaultStore.get(key);
}

export function setIdempotencyRecord(record: IdempotencyRecord): void {
  defaultStore.set(record);
}

export function deleteIdempotencyRecord(key: string): boolean {
  return defaultStore.delete(key);
}

export function pruneExpiredRecords(): number {
  return defaultStore.prune();
}

export function pruneStalePendingRequests(): number {
  let count = 0;
  for (const pending of activeOwners) {
    if (
      !pending.waitExpired &&
      Date.now() - pending.createdAt > PENDING_REQUEST_MAX_AGE_MS
    ) {
      pending.waitExpired = true;
      for (const wake of pending.wake) wake();
      count++;
    }
  }
  return count;
}

/** Clear the test database and local waiters. */
export function clearIdempotencyStore(): void {
  stopIdempotencyCleanup();
  defaultStore.clear();
  for (const pending of activeOwners) {
    for (const wake of pending.wake) wake();
  }
  activeOwners.clear();
}

export function enforceMaxRecords(max: number): number {
  return defaultStore.trim(max);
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
export function getIdempotencyStats() {
  return defaultStore.stats();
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
    // Route-level credentials and selectors must match before replay bypasses
    // the handler. A changed selector must never start a second operation.
    ...[
      "x-pipeline-webhook-token",
      "x-pipeline-delivery-id",
      "x-agent-mail-registration-token",
      "x-session-id",
      "x-agent-id",
      "x-user-id",
      "x-user",
      "x-connection-id",
    ].map((header) => request.headers.get(header)),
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

function errorResponse(
  c: Context,
  status: 408 | 409 | 503,
  code: string,
  message: string,
) {
  return c.json(
    {
      error: {
        code,
        message,
        correlationId: getCorrelationId(),
        timestamp: new Date().toISOString(),
      },
    },
    status,
  );
}

/** Wake on local completion, remote poll deadline, or client disconnect. */
function waitForOwner(
  pending: PendingRequest | undefined,
  signal: AbortSignal,
  ms: number,
) {
  return new Promise<void>((resolve) => {
    const wake = () => {
      clearTimeout(timer);
      pending?.wake.delete(wake);
      signal.removeEventListener("abort", wake);
      resolve();
    };
    const timer = setTimeout(wake, ms);
    pending?.wake.add(wake);
    signal.addEventListener("abort", wake, { once: true });
    if (signal.aborted) wake();
  });
}

async function responseBody(
  response: Response,
): Promise<ArrayBuffer | null | undefined> {
  if (!response.body) return null;
  if (
    Number(response.headers.get("content-length")) > MAX_REPLAY_BYTES ||
    response.headers
      .get("content-type")
      ?.toLowerCase()
      .startsWith("text/event-stream")
  ) {
    return undefined;
  }
  const reader = response.clone().body!.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.length;
        }
        return bytes.buffer;
      }
      size += value.byteLength;
      if (size > MAX_REPLAY_BYTES) {
        // The original branch belongs to the client; never await tee cancellation.
        void reader.cancel().catch(() => {});
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * Idempotency middleware for Hono.
 *
 * Usage:
 * ```typescript
 * app.use("/api/*", idempotencyMiddleware());
 * ```
 */
export function idempotencyMiddleware(
  config: IdempotencyConfig = {},
  store = defaultStore,
) {
  const localOwners = new Map<string, PendingRequest>();
  const settings = { ...DEFAULT_CONFIG, ...config };

  // Start periodic cleanup (singleton - only creates one interval regardless of how many times middleware is mounted)
  if (store === defaultStore && cleanupIntervalHandle === null) {
    cleanupIntervalHandle = setInterval(() => {
      try {
        store.prune();
      } catch {
        getLogger().error("Idempotency receipt cleanup failed");
      }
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
    const signal = c.req.raw.signal;
    const remoteDeadline = Date.now() + OTHER_WORKER_WAIT_MS;
    let token: string;
    while (true) {
      if (signal.aborted)
        return errorResponse(
          c,
          408,
          "REQUEST_ABORTED",
          "The request was canceled.",
        );
      let claim: ReturnType<SqliteIdempotencyStore["claim"]>;
      try {
        claim = store.claim(scopedKey, fingerprint, settings.maxRecords);
      } catch {
        log.error("Idempotency receipt store unavailable");
        return errorResponse(
          c,
          503,
          "IDEMPOTENCY_STORE_UNAVAILABLE",
          "The gateway cannot verify this idempotency key.",
        );
      }
      if (claim.kind === "acquired") {
        token = claim.owner;
        break;
      }
      if (claim.kind === "completed") return replayResponse(claim.record);
      if (claim.kind === "mismatch") return mismatchResponse(c);
      if (claim.kind === "full")
        return errorResponse(
          c,
          503,
          "IDEMPOTENCY_STORE_FULL",
          "The gateway cannot accept a new idempotency key yet.",
        );
      if (claim.kind === "unavailable")
        return errorResponse(
          c,
          409,
          "IDEMPOTENCY_RESULT_UNAVAILABLE",
          "The request completed, but its response cannot be replayed. Check the operation status.",
        );
      const local = localOwners.get(scopedKey);
      const wait = local
        ? local.createdAt + PENDING_REQUEST_MAX_AGE_MS - Date.now()
        : remoteDeadline - Date.now();
      if (local?.waitExpired || wait <= 0) {
        return errorResponse(
          c,
          409,
          "IDEMPOTENCY_IN_PROGRESS",
          "The original request has no confirmed result. Check its status before retrying.",
        );
      }
      await waitForOwner(local, signal, local ? wait : Math.min(wait, 100));
    }

    const owner: PendingRequest = {
      createdAt: Date.now(),
      waitExpired: false,
      wake: new Set(),
    };
    activeOwners.add(owner);
    localOwners.set(scopedKey, owner);
    try {
      await next();
      const response = c.res;
      const { status } = response;
      // The handler may have dispatched a prompt or committed another effect
      // before returning an error, timeout, throttle or redirect. Preserve its
      // result instead of interpreting an HTTP status as permission to retry.
      // If next() throws without a response, the durable owner remains pending.
      const body = await responseBody(response);
      const createdAt = new Date();
      const expiresAt = new Date(createdAt.getTime() + settings.ttlMs);
      let record: IdempotencyRecord | undefined;
      if (body !== undefined) {
        const headers: Record<string, string> = {};
        response.headers.forEach((value, key) => {
          if (
            key === "content-type" ||
            key === "location" ||
            key.startsWith("x-")
          )
            headers[key] = value;
        });
        record = {
          key: scopedKey,
          method,
          path,
          status,
          headers,
          body,
          createdAt,
          expiresAt,
          fingerprint,
        };
      }
      store.finish(scopedKey, token, expiresAt.getTime(), record);
    } finally {
      activeOwners.delete(owner);
      localOwners.delete(scopedKey);
      for (const wake of owner.wake) wake();
    }
  };
}
