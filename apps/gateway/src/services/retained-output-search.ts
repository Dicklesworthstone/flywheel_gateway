import { createHash } from "node:crypto";
import { decodeCursor, encodeCursor } from "@flywheel/shared/api/pagination";
import { z } from "zod";
import { sqlite } from "../db/connection";
import { channelEventPersistenceEnabled } from "./ws-event-log.service";

const StreamSearchFilters = z.object({
  agentId: z.string().min(1).max(256).optional(),
  q: z.string().trim().min(1).max(160),
  errorsOnly: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().min(1).max(2048).optional(),
});

type StreamSearchInput = z.output<typeof StreamSearchFilters>;

function queryScope(query: StreamSearchInput): string {
  // Bind pagination to everything that changes the result set, but allow a
  // caller to change page size. Never put the user's search text in the cursor.
  return createHash("sha256")
    .update(
      JSON.stringify([
        "retained-output-v1",
        query.agentId ?? null,
        // SQLite lower() folds ASCII only without an ICU extension. Match its
        // semantics so different Unicode queries cannot reuse each other's page.
        query.q.replace(/[A-Z]/g, (letter) => letter.toLowerCase()),
        query.errorsOnly,
        query.from ? Date.parse(query.from) : null,
        query.to ? Date.parse(query.to) : null,
      ]),
    )
    .digest("hex");
}

function readSearchCursor(query: StreamSearchInput) {
  if (query.cursor === undefined) return undefined;
  const decoded = decodeCursor(query.cursor);
  if (
    decoded?.id !== queryScope(query) ||
    typeof decoded.sortValue !== "string"
  )
    return undefined;
  const match = /^(\d+):(\d+):([a-f0-9]{64})$/.exec(decoded.sortValue);
  if (
    !match ||
    !Number.isFinite(decoded.createdAt) ||
    decoded.createdAt > Date.now()
  )
    return undefined;
  const snapshot = Number(match[1]);
  const before = Number(match[2]);
  if (
    !Number.isSafeInteger(snapshot) ||
    !Number.isSafeInteger(before) ||
    before <= 0 ||
    before > snapshot
  )
    return undefined;
  const anchor = sqlite
    .query<{ id: string }, [number]>(
      "SELECT id FROM ws_event_log WHERE rowid = ?",
    )
    .get(snapshot);
  // SQLite may reuse its highest rowid after retention deletes that row. An
  // identity anchor prevents a restarted scan from admitting newer output at
  // reused positions. Ask the caller to refresh when the boundary is gone.
  if (
    !anchor ||
    createHash("sha256").update(anchor.id).digest("hex") !== match[3]
  )
    return undefined;
  return {
    snapshot,
    before,
    anchorHash: match[3],
    createdAt: decoded.createdAt,
  };
}

export const StreamSearchQuery = StreamSearchFilters.superRefine(
  (query, ctx) => {
    if (
      query.from &&
      query.to &&
      Date.parse(query.from) > Date.parse(query.to)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["to"],
        message: "Must be on or after from",
      });
    }
    if (query.cursor !== undefined && !readSearchCursor(query)) {
      ctx.addIssue({
        code: "custom",
        path: ["cursor"],
        message: "Invalid or expired cursor for these search filters",
      });
    }
  },
);

interface StreamHitRow {
  id: string;
  channel: string;
  position: number;
  createdAt: number;
  snippet: string;
  isError: number;
  type: string | null;
  streamType: string | null;
}

// The event log already applies the configured output retention policy. Search
// those rows directly so disabling persistence or expiring a chunk never leaves
// a second searchable copy behind. Project only the excerpt for matching rows.
const searchSql = `
  WITH output AS (
    SELECT rowid AS position, id, channel, created_at,
      CASE WHEN json_valid(payload) THEN coalesce(
        json_extract(payload, '$.content'), json_extract(payload, '$.text')
      ) END AS content,
      CASE WHEN json_valid(payload) THEN
        json_extract(payload, '$.streamType') = 'stderr' OR json_extract(payload, '$.type') = 'error'
      END AS isError,
      CASE WHEN json_valid(payload) THEN
        CASE WHEN json_type(payload, '$.type') = 'text'
          THEN json_extract(payload, '$.type') END END AS type,
      CASE WHEN json_valid(payload) THEN
        CASE WHEN json_type(payload, '$.streamType') = 'text'
          THEN json_extract(payload, '$.streamType') END END AS streamType
    FROM ws_event_log
    WHERE channel IN (SELECT value FROM json_each($channels)) AND message_type = 'output.chunk'
      AND (expires_at IS NULL OR expires_at > unixepoch())
      AND rowid < $before AND rowid <= $snapshot
      AND ($from IS NULL OR created_at >= $from)
      AND ($to IS NULL OR created_at <= $to)
  ), hits AS (
    SELECT *, instr(lower(content), lower($q)) AS hit FROM output WHERE typeof(content) = 'text'
  )
  SELECT id, channel, position, type, streamType, created_at AS createdAt, coalesce(isError, 0) AS isError,
    substr(content, max(1, hit - 45), 240) AS snippet
  FROM hits WHERE hit > 0 AND ($errorsOnly = 0 OR isError = 1)
  ORDER BY position DESC LIMIT $limit
`;

const OUTPUT_CHANNEL_PREFIX = "agent:output:";

export function searchRetainedOutput(
  query: z.output<typeof StreamSearchQuery>,
) {
  const { agentId, q, limit } = query;
  const previous = readSearchCursor(query);
  // The schema is also used by direct service callers. Reject an invalid cursor
  // here instead of silently restarting their scan at the newest results.
  if (query.cursor !== undefined && !previous)
    throw new Error("Invalid output search cursor");
  const newest = previous
    ? undefined
    : sqlite
        .query<{ position: number; id: string }, []>(
          "SELECT rowid AS position, id FROM ws_event_log ORDER BY rowid DESC LIMIT 1",
        )
        .get();
  const snapshot = previous?.snapshot ?? newest?.position ?? 0;
  const anchorHash =
    previous?.anchorHash ??
    (newest ? createHash("sha256").update(newest.id).digest("hex") : "");
  const before = previous?.before ?? Number.MAX_SAFE_INTEGER;
  const createdAt = previous?.createdAt ?? Date.now();
  const candidates = agentId
    ? [`${OUTPUT_CHANNEL_PREFIX}${agentId}`]
    : sqlite
        .query<
          { channel: string },
          { $snapshot: number; $before: number }
        >(`SELECT DISTINCT channel FROM ws_event_log
      WHERE channel GLOB 'agent:output:?*' AND message_type = 'output.chunk'
        AND rowid <= $snapshot AND rowid < $before
        AND (expires_at IS NULL OR expires_at > unixepoch())`)
        .all({ $snapshot: snapshot, $before: before })
        .map((row) => row.channel);
  // Resolve the same wildcard/exact policies as replay before reading any
  // payloads. Filtering channels before LIMIT avoids losing older permitted
  // matches when many newer channels have subsequently disabled persistence.
  const channels = candidates.filter(channelEventPersistenceEnabled);
  if (channels.length === 0) return { hits: [], hasMore: false };
  const rows = sqlite
    .query<
      StreamHitRow,
      {
        $channels: string;
        $q: string;
        $before: number;
        $snapshot: number;
        $limit: number;
        $errorsOnly: number;
        $from: number | null;
        $to: number | null;
      }
    >(searchSql)
    .all({
      $channels: JSON.stringify(channels),
      $q: q,
      $before: before,
      $snapshot: snapshot,
      $limit: limit + 1,
      $errorsOnly: Number(query.errorsOnly),
      $from: query.from ? Date.parse(query.from) / 1000 : null,
      $to: query.to ? Date.parse(query.to) / 1000 : null,
    });
  const page = rows.slice(0, limit);
  const hasMore = rows.length > limit;
  return {
    hits: page.map((row) => ({
      id: row.id,
      agentId: row.channel.slice(OUTPUT_CHANNEL_PREFIX.length),
      snippet: row.snippet,
      timestamp: new Date(row.createdAt * 1000).toISOString(),
      isError: Boolean(row.isError),
      ...(row.type !== null && { type: row.type }),
      ...(row.streamType !== null && { streamType: row.streamType }),
    })),
    hasMore,
    ...(hasMore && {
      nextCursor: encodeCursor({
        id: queryScope(query),
        sortValue: `${snapshot}:${page[page.length - 1]!.position}:${anchorHash}`,
        createdAt,
      }),
    }),
  };
}
