import type { Kysely, Transaction } from 'kysely';
import { setTenantContext } from '@suntek/tenant-db';
import type { Database } from './schema.js';

/**
 * Consumer inbox (V4 §10): runs `effect` at most once per (consumer, event) inside the tenant context of
 * `organizationId`. The dedupe row and the effect commit in one transaction, so a crash between them
 * leaves neither and redelivery is safe. Returns false when the event was already processed.
 */
export async function processOnce(
  db: Kysely<Database>,
  consumerName: string,
  eventId: string,
  organizationId: string,
  effect: (trx: Transaction<Database>) => Promise<void>,
): Promise<boolean> {
  return db.transaction().execute(async (trx) => {
    await setTenantContext(trx, organizationId);
    const inserted = await trx
      .insertInto('__short__.processed_events')
      .values({ consumer_name: consumerName, event_id: eventId })
      .onConflict((oc) => oc.doNothing())
      .returning('event_id')
      .executeTakeFirst();
    if (!inserted) return false;
    await effect(trx);
    return true;
  });
}

export interface BranchRef {
  organizationId: string;
  branchId: string;
  branchKey: string;
  status: 'active' | 'inactive' | 'closed';
  version: number;
  changedAt: string;
}

/**
 * Upserts a branch projection row in the current tenant context. A row with an equal or higher version
 * wins (out-of-order or replayed events are ignored). Returns whether the row changed.
 */
export async function upsertBranchRef(trx: Transaction<Database>, b: BranchRef): Promise<boolean> {
  const row = await trx
    .insertInto('__short__.branch_refs')
    .values({
      organization_id: b.organizationId,
      branch_id: b.branchId,
      branch_key: b.branchKey,
      status: b.status,
      version: b.version,
      changed_at: b.changedAt,
    })
    .onConflict((oc) =>
      oc
        .columns(['organization_id', 'branch_id'])
        .doUpdateSet((eb) => ({
          branch_key: eb.ref('excluded.branch_key'),
          status: eb.ref('excluded.status'),
          version: eb.ref('excluded.version'),
          changed_at: eb.ref('excluded.changed_at'),
          synced_at: new Date(),
        }))
        .where('__short__.branch_refs.version', '<', (eb) => eb.ref('excluded.version')),
    )
    .returning('branch_id')
    .executeTakeFirst();
  return row !== undefined;
}
