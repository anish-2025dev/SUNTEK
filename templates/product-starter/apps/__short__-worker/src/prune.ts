import { sql, type Kysely } from 'kysely';
import type { Database } from '@__PRODUCT_KEY__/__short__-db';

/**
 * Deletes inbox rows older than the retention window in bounded batches (one short transaction each,
 * using the `processed_at` index). Returns how many rows were deleted.
 */
export async function pruneInbox(
  db: Kysely<Database>,
  retentionDays: number,
  batchSize = 1_000,
): Promise<number> {
  const result = await sql`
    delete from __short__.processed_events
     where (consumer_name, event_id) in (
       select consumer_name, event_id from __short__.processed_events
        where processed_at < now() - make_interval(days => ${retentionDays})
        order by processed_at
        limit ${batchSize})`.execute(db);
  return Number(result.numAffectedRows ?? 0n);
}
