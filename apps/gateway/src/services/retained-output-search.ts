import { createCursor, decodeCursor } from "@flywheel/shared/api/pagination";
import { z } from "zod";
import { sqlite } from "../db/connection";
import { channelEventPersistenceEnabled } from "./ws-event-log.service";

export const StreamSearchQuery = z
  .object({
    agentId: z.string().min(1).max(256),
    q: z.string().trim().min(1).max(160),
    limit: z.coerce.number().int().min(1).max(100).default(25),
    cursor: z.string().min(1).max(2048).optional(),
  })
  .superRefine(({ cursor, agentId }, ctx) => {
    if (cursor === undefined) return;
    const decoded = decodeCursor(cursor);
    const before = decoded?.sortValue;
    if (
      decoded?.id !== agentId ||
      typeof before !== "number" ||
      !Number.isSafeInteger(before) ||
      before <= 0
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["cursor"],
        message: "Invalid cursor for this agent",
      });
    }
  });

interface StreamHitRow {
  id: string;
  position: number;
  createdAt: number;
  snippet: string;
  isError: number;
}

// The event log already applies the configured output retention policy. Search
// those rows directly so disabling persistence or expiring a chunk never leaves
// a second searchable copy behind. Project only the excerpt for matching rows.
const searchSql = `
  WITH output AS (
    SELECT rowid AS position, id, created_at,
      CASE WHEN json_valid(payload) THEN coalesce(
        json_extract(payload, '$.content'), json_extract(payload, '$.text')
      ) END AS content,
      CASE WHEN json_valid(payload) THEN
        json_extract(payload, '$.streamType') = 'stderr' OR json_extract(payload, '$.type') = 'error'
      END AS isError
    FROM ws_event_log
    WHERE channel = $channel AND message_type = 'output.chunk'
      AND (expires_at IS NULL OR expires_at > unixepoch())
      AND rowid < $before
  ), hits AS (
    SELECT *, instr(lower(content), lower($q)) AS hit FROM output WHERE typeof(content) = 'text'
  )
  SELECT id, position, created_at AS createdAt, coalesce(isError, 0) AS isError,
    substr(content, max(1, hit - 45), 240) AS snippet
  FROM hits WHERE hit > 0 ORDER BY position DESC LIMIT $limit
`;

export function searchRetainedOutput({
  agentId,
  q,
  limit,
  cursor,
}: z.output<typeof StreamSearchQuery>) {
  const channel = `agent:output:${agentId}`;
  if (!channelEventPersistenceEnabled(channel)) return { hits: [], hasMore: false };
  const rows = sqlite
    .query<
      StreamHitRow,
      { $channel: string; $q: string; $before: number; $limit: number }
    >(searchSql)
    .all({
      $channel: channel,
      $q: q,
      $before: cursor
        ? Number(decodeCursor(cursor)?.sortValue)
        : Number.MAX_SAFE_INTEGER,
      $limit: limit + 1,
    });
  const page = rows.slice(0, limit);
  const hasMore = rows.length > limit;
  return {
    hits: page.map((row) => ({
      id: row.id,
      snippet: row.snippet,
      timestamp: new Date(row.createdAt * 1000).toISOString(),
      isError: Boolean(row.isError),
    })),
    hasMore,
    ...(hasMore && {
      nextCursor: createCursor(agentId, page[page.length - 1]!.position),
    }),
  };
}
