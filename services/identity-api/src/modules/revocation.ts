import type { Transaction } from 'kysely';
import { EVENT_TYPES, sessionsRevokedV1, type SessionsRevokedV1 } from '@suntek/contracts';
import type { RevocationStore } from '@suntek/redis-kit';
import { appendOutbox, type Database, type SessionKind } from '@suntek/umbrella-db';

type Reason = SessionsRevokedV1['reason'];

/**
 * Inside the revoking transaction: a durable outbox record so the relay (Sprint 3) re-applies the
 * Redis revocation even if the direct write below fails.
 */
export async function recordRevocation(
  trx: Transaction<Database>,
  kind: SessionKind,
  sids: readonly string[],
  reason: Reason,
  aggregateId: string,
): Promise<void> {
  if (sids.length === 0) return;
  const payload = sessionsRevokedV1.parse({
    sessionKind: kind,
    sids,
    reason,
    revokedAt: new Date().toISOString(),
  });
  await appendOutbox(trx, {
    aggregateType: 'session_family',
    aggregateId,
    // Monotonic per aggregate: microseconds since epoch (bigint-safe).
    aggregateVersion: `${String(Date.now())}${String(Math.floor(Math.random() * 1000)).padStart(3, '0')}`,
    eventType: EVENT_TYPES.sessionsRevoked,
    payload,
  });
}

/** After commit only (never inside a transaction): write `revoked:sid:*` with bounded retries. */
export class RevocationPublisher {
  constructor(
    private readonly store: RevocationStore,
    private readonly log: { error: (obj: object, msg: string) => void },
  ) {}

  async publish(sids: readonly string[]): Promise<void> {
    if (sids.length === 0) return;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await this.store.revoke(sids);
        return;
      } catch (err) {
        if (attempt === 2) {
          // PostgreSQL already holds the revocation; the outbox relay re-applies it.
          this.log.error(
            { err, count: sids.length },
            'revocation cache write failed; outbox will retry',
          );
          return;
        }
        await new Promise((r) => setTimeout(r, 50 * 2 ** attempt + Math.random() * 50));
      }
    }
  }
}
