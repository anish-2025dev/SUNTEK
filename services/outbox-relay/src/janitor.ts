import { sql, type Kysely } from 'kysely';
import type { Database } from '@suntek/umbrella-db';

export interface JanitorOptions {
  db: Kysely<Database>;
  outboxRetentionDays?: number;
  processedRetentionDays?: number;
  /** Rows per delete statement (each its own short transaction). */
  batchSize?: number;
  /** Upper bound of batches per run, so one run never monopolises the database. */
  maxBatches?: number;
}

/**
 * Bounded pruning. Published outbox rows are selected by uuidv7 key range (`event_id <
 * uuidv7(-retention)`), which walks the primary key instead of scanning; dedupe records use their
 * `processed_at` index. Pending and dead outbox rows are never pruned.
 */
export async function runJanitor(
  options: JanitorOptions,
): Promise<{ outbox: number; processed: number }> {
  const batch = options.batchSize ?? 1_000;
  const maxBatches = options.maxBatches ?? 20;
  const outboxAge = `${String(options.outboxRetentionDays ?? 7)} days`;
  const processedAge = `${String(options.processedRetentionDays ?? 30)} days`;
  let outbox = 0;
  let processed = 0;
  for (let i = 0; i < maxBatches; i += 1) {
    const r = await sql`
      delete from umbrella.outbox_events where event_id in (
        select event_id from umbrella.outbox_events
        where event_id < uuidv7(-${outboxAge}::interval) and status = 'published'
        order by event_id limit ${batch})`.execute(options.db);
    const n = Number(r.numAffectedRows ?? 0n);
    outbox += n;
    if (n < batch) break;
  }
  for (let i = 0; i < maxBatches; i += 1) {
    const r = await sql`
      delete from umbrella.processed_events where (consumer_name, event_id) in (
        select consumer_name, event_id from umbrella.processed_events
        where processed_at < now() - ${processedAge}::interval
        order by processed_at limit ${batch})`.execute(options.db);
    const n = Number(r.numAffectedRows ?? 0n);
    processed += n;
    if (n < batch) break;
  }
  return { outbox, processed };
}
