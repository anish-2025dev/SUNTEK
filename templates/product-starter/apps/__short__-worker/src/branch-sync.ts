import type { Kysely } from 'kysely';
import { branchChangedV1, EVENT_TYPES } from '@suntek/contracts';
import { PoisonEntryError, type StreamEntry } from '@suntek/redis-kit';
import { isUuid } from '@suntek/tenant-db';
import { processOnce, upsertBranchRef, type Database } from '@__PRODUCT_KEY__/__short__-db';

export const BRANCH_CONSUMER = '__short__.branch-refs';

export type HandleResult = 'applied' | 'stale' | 'duplicate' | 'ignored';

/**
 * Applies `organization.branch_changed.v1` to the branch projection (plan A6), at most once per event
 * (inbox in the same transaction) and in version order (older versions never overwrite newer ones).
 * Other event types are ignored. A malformed event is poison: acknowledged and logged, never retried.
 * Database errors propagate so the entry stays pending and is retried (at-least-once).
 */
export function branchSyncHandler(
  db: Kysely<Database>,
): (entry: StreamEntry) => Promise<HandleResult> {
  return async (entry) => {
    const f = entry.fields;
    if (f.type !== EVENT_TYPES.branchChanged) return 'ignored';
    const eventId = f.event_id;
    if (!isUuid(eventId)) throw new PoisonEntryError('BAD_EVENT_ID');
    let raw: unknown;
    try {
      raw = JSON.parse(f.payload ?? '');
    } catch {
      throw new PoisonEntryError('BAD_PAYLOAD_JSON');
    }
    const parsed = branchChangedV1.safeParse(raw);
    if (!parsed.success) throw new PoisonEntryError('BAD_PAYLOAD_CONTRACT');
    const b = parsed.data;
    const outcome = { changed: false };
    const fresh = await processOnce(db, BRANCH_CONSUMER, eventId, b.organizationId, async (trx) => {
      outcome.changed = await upsertBranchRef(trx, {
        organizationId: b.organizationId,
        branchId: b.branchId,
        branchKey: b.branchKey,
        status: b.status,
        version: b.version,
        changedAt: b.changedAt,
      });
    });
    if (!fresh) return 'duplicate';
    return outcome.changed ? 'applied' : 'stale';
  };
}
