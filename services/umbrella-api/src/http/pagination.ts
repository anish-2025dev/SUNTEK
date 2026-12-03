import { sql, type RawBuilder } from 'kysely';
import {
  AppError,
  decodeCursor,
  encodeCursor,
  type KeysetCursor,
  type Page,
} from '@suntek/contracts';

export function parseCursor(raw: string | undefined): KeysetCursor | undefined {
  if (raw === undefined) return undefined;
  const cursor = decodeCursor(raw);
  if (!cursor) throw new AppError('VALIDATION_ERROR', 'Malformed cursor');
  return cursor;
}

/**
 * Microsecond-precision UTC text of a timestamptz column for keyset cursors. A JS Date only keeps
 * milliseconds, which would skip or repeat rows that share a millisecond.
 */
export function cursorTimestamp(column: string): RawBuilder<string> {
  return sql<string>`to_char(${sql.ref(column)} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}

/** Row-value comparison `(ts, id) > / < (cursor)` matching a composite index. */
export function afterCursor(
  tsColumn: string,
  idColumn: string,
  cursor: KeysetCursor,
  direction: 'asc' | 'desc',
): RawBuilder<boolean> {
  const left = sql`(${sql.ref(tsColumn)}, ${sql.ref(idColumn)})`;
  const right = sql`(${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`;
  return direction === 'asc' ? sql<boolean>`${left} > ${right}` : sql<boolean>`${left} < ${right}`;
}

/** Callers fetch `limit + 1` rows; the extra row only signals that another page exists. */
export function toPage<R extends { cursor_ts: string }, T>(
  rows: R[],
  limit: number,
  idOf: (row: R) => string,
  map: (row: R) => T,
): Page<T> {
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const last = pageRows.at(-1);
  return {
    items: pageRows.map(map),
    nextCursor:
      hasMore && last ? encodeCursor({ createdAt: last.cursor_ts, id: idOf(last) }) : null,
  };
}
