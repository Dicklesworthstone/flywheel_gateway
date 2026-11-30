/**
 * WebSocket Replay Routes
 *
 * Provides HTTP endpoints for WebSocket event replay and statistics.
 * Enables clients to retrieve missed events after reconnection.
 *
 * Endpoints:
 * - GET /ws/replay - Replay events from a cursor
 * - GET /ws/stats - Get event log statistics
 */

import { Hono } from "hono";
import { requireAdminMiddleware } from "../middleware/auth";
import { getStats } from "../services/ws-event-log.service";
import { sendResource } from "../utils/response";
import { replayChannel } from "./ws";

const wsReplay = new Hono();

/**
 * GET /ws/replay - Replay WebSocket events from a cursor.
 *
 * Query parameters:
 * - channel (required): Channel to replay events from
 * - cursor (optional): Starting cursor (exclusive); omit for all available
 * - limit (optional): Maximum events to return (default: 100, max: 1000)
 *
 * Headers:
 * - X-Connection-Id (optional): Connection ID for rate limiting and audit
 *
 * Returns:
 * - messages: Array of HubMessage objects
 * - lastCursor: Cursor of the last message (for pagination)
 * - hasMore: Whether there are more messages available
 * - cursorExpired: Whether the provided cursor was expired
 */
wsReplay.get("/replay", async (c) => {
  // Parse query parameters
  const channel = c.req.query("channel");
  if (!channel) {
    return c.json(
      {
        type: "error",
        code: "MISSING_CHANNEL",
        message: "Channel query parameter is required",
        hint: "Add ?channel=agent:output:YOUR_AGENT_ID to the URL",
      },
      400,
    );
  }

  const cursor = c.req.query("cursor");
  const limitStr = c.req.query("limit");
  const limit = limitStr ? Math.min(parseInt(limitStr, 10) || 100, 1000) : 100;

  return replayChannel(c, channel, cursor, limit);
});

/**
 * GET /ws/stats - Get WebSocket event log statistics.
 *
 * Returns:
 * - totalEvents: Total number of events in the log
 * - eventsByChannel: Event counts per channel
 * - oldestEventAge: Age of oldest event in milliseconds
 * - newestEventAge: Age of newest event in milliseconds
 */
wsReplay.get("/stats", requireAdminMiddleware(), async (c) => {
  const stats = await getStats();

  return sendResource(c, "ws_event_log_stats", {
    ...stats,
    oldestEventAgeFormatted: stats.oldestEventAge
      ? formatDuration(stats.oldestEventAge)
      : undefined,
    newestEventAgeFormatted: stats.newestEventAge
      ? formatDuration(stats.newestEventAge)
      : undefined,
  });
});

/**
 * Format duration in milliseconds to human-readable string.
 */
function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 3600_000) return `${(ms / 60_000).toFixed(1)}m`;
  return `${(ms / 3600_000).toFixed(1)}h`;
}

export { wsReplay };
