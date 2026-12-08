import type { Context, Next } from "hono";
import { matchedRoutes } from "hono/route";
import { logger } from "../services/logger";
import { recordLatencySample } from "../services/slo.service";

let nextFailureLogAt = 0;
let droppedSamples = 0;

/** Measures time until the response is produced, not the lifetime of streamed
 * bodies. Use Hono's registered templates, never paths supplied by a caller.
 * Unmatched requests and middleware-only wildcard matches are not cataloged. */
export function sloMetricsMiddleware() {
  return async (c: Context, next: Next) => {
    const started = performance.now();
    let failed = false;
    try {
      await next();
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      try {
        const matches = matchedRoutes(c);
        const isEndpoint = (candidate: (typeof matches)[number] | undefined) =>
          candidate?.method !== "ALL" && candidate?.path.startsWith("/");
        // Hono's match list also contains later overlapping routes which never
        // ran (for example /agents/health-scores and /agents/:agentId). The
        // terminal executed index survives middleware unwinding. If auth,
        // maintenance, or another middleware returned early, attribute to the
        // first endpoint that routing would have reached, never the last match.
        const executed = matches[c.req.routeIndex];
        const route = isEndpoint(executed)
          ? executed
          : matches.find(isEndpoint);
        if (
          route &&
          /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(c.req.method)
        ) {
          recordLatencySample({
            target: `${c.req.method} ${route.path}`,
            latencyMs: Math.min(
              86_400_000,
              Math.max(0, performance.now() - started),
            ),
            isError: failed || c.res.status >= 500,
          });
        }
      } catch (error) {
        // Telemetry must never replace a response or hide its original error.
        // Rate-limit failure logs as an unavailable database affects every request.
        const now = Date.now();
        droppedSamples++;
        if (now >= nextFailureLogAt) {
          nextFailureLogAt = now + 60_000;
          logger.error(
            { error, droppedSamples },
            "SLO request sample dropped; telemetry is incomplete but the HTTP response is preserved",
          );
        }
      }
    }
  };
}
