import type { Kysely, Selectable } from 'kysely';
import type { KeysetCursor } from '@suntek/contracts';
import type { AuditEventsTable, Database } from '@suntek/umbrella-db';
import { afterCursor, cursorTimestamp } from '../../http/pagination.js';

export type AuditRow = Selectable<AuditEventsTable> & { cursor_ts: string };

/** Newest-first keyset over audit_org_time_idx (with org filter) or audit_time_idx. */
export async function listAuditEvents(
  db: Kysely<Database>,
  filter: { organizationId?: string | undefined },
  limit: number,
  cursor: KeysetCursor | undefined,
): Promise<AuditRow[]> {
  let q = db
    .selectFrom('umbrella.audit_events')
    .selectAll()
    .select(cursorTimestamp('occurred_at').as('cursor_ts'))
    .orderBy('occurred_at', 'desc')
    .orderBy('audit_id', 'desc')
    .limit(limit + 1);
  if (filter.organizationId !== undefined)
    q = q.where('organization_id', '=', filter.organizationId);
  if (cursor) q = q.where(afterCursor('occurred_at', 'audit_id', cursor, 'desc'));
  return q.execute();
}
