import { randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import { EVENT_TYPES, sessionsRevokedV1 } from '@suntek/contracts';
import type { Redis, RevocationStore } from '@suntek/redis-kit';
import { UMBRELLA_EVENTS_STREAM } from '@suntek/redis-kit';
import type { Database } from '@suntek/umbrella-db';

export interface RelayOptions {
  db: Kysely<Database>;
  redis: Redis;
  /** Unique per process; leases are acknowledged only by their owner. */
  owner?: string;
  batchSize?: number;
  leaseSeconds?: number;
  maxAttempts?: number;
  streamMaxLen?: number;
  stream?: string;
  onDead?: (event: { eventId: string; eventType: string; attempts: number }) => void;
  /**
   * Re-applies `revoked:sid:*` for `identity.sessions_revoked.v1` events before acknowledging them,
   * so a revocation committed in PostgreSQL reaches the gateway cache at least once even if the
   * writer crashed after its commit (the writer's own direct Valkey write is only the fast path).
   */
  revocations?: Pick<RevocationStore, 'revoke'>;
}

export interface LeasedEvent {
  event_id: string;
  event_type: string;
  schema_version: number;
  aggregate_type: string;
  aggregate_id: string;
  aggregate_version: string;
  payload: unknown;
  created_at: Date;
  attempts: number;
  status: 'leased' | 'dead';
}

export interface RelayTickResult {
  leased: number;
  published: number;
  failed: number;
  dead: number;
}

/**
 * Transactional outbox relay (V4 §10). Each tick:
 * 1. leases due rows with `FOR UPDATE SKIP LOCKED` and commits (rows over the attempt cap go `dead`);
 * 2. publishes with `XADD … *` outside any transaction;
 * 3. acknowledges only rows still leased by this owner (a lease that expired and was taken over by
 *    another relay is left alone; consumers deduplicate by `event_id`).
 */
export class OutboxRelay {
  readonly owner: string;
  private readonly batchSize: number;
  private readonly leaseSeconds: number;
  private readonly maxAttempts: number;
  private readonly streamMaxLen: number;
  private readonly stream: string;

  constructor(private readonly options: RelayOptions) {
    this.owner = options.owner ?? `relay-${randomUUID()}`;
    this.batchSize = options.batchSize ?? 100;
    this.leaseSeconds = options.leaseSeconds ?? 30;
    this.maxAttempts = options.maxAttempts ?? 10;
    this.streamMaxLen = options.streamMaxLen ?? 1_000_000;
    this.stream = options.stream ?? UMBRELLA_EVENTS_STREAM;
  }

  async lease(): Promise<LeasedEvent[]> {
    const lease = `${String(this.leaseSeconds)} seconds`;
    const result = await sql<LeasedEvent>`
      with due as (
        select event_id from umbrella.outbox_events
        where status in ('pending', 'leased') and available_at <= now()
        order by available_at, created_at
        limit ${this.batchSize}
        for update skip locked
      )
      update umbrella.outbox_events o set
        status = case when o.attempts >= ${this.maxAttempts}
          then 'dead'::umbrella.outbox_status else 'leased'::umbrella.outbox_status end,
        lease_owner = case when o.attempts >= ${this.maxAttempts} then null else ${this.owner} end,
        lease_until = case when o.attempts >= ${this.maxAttempts} then null
          else now() + ${lease}::interval end,
        available_at = case when o.attempts >= ${this.maxAttempts} then o.available_at
          else now() + ${lease}::interval end,
        attempts = case when o.attempts >= ${this.maxAttempts} then o.attempts else o.attempts + 1 end,
        last_error_code = case when o.attempts >= ${this.maxAttempts} then 'MAX_ATTEMPTS'
          else o.last_error_code end
      from due
      where o.event_id = due.event_id
      returning o.event_id, o.event_type, o.schema_version, o.aggregate_type, o.aggregate_id,
        o.aggregate_version::text as aggregate_version, o.payload, o.created_at, o.attempts, o.status
    `.execute(this.options.db);
    return result.rows;
  }

  /** XADD every leased event in one pipeline; returns the ids that were appended. */
  /** Applies revocation events; returns the ids whose revocation could not be applied. */
  private async applyRevocations(events: readonly LeasedEvent[]): Promise<Set<string>> {
    const failed = new Set<string>();
    const store = this.options.revocations;
    if (!store) return failed;
    for (const e of events) {
      if (e.event_type !== EVENT_TYPES.sessionsRevoked) continue;
      const parsed = sessionsRevokedV1.safeParse(e.payload);
      try {
        // A malformed payload never succeeds: it retries to `dead` and raises the dead alert.
        if (!parsed.success) throw new Error('invalid sessions_revoked payload');
        await store.revoke(parsed.data.sids);
      } catch {
        failed.add(e.event_id);
      }
    }
    return failed;
  }

  async publish(events: readonly LeasedEvent[]): Promise<{ ok: string[]; failed: string[] }> {
    if (events.length === 0) return { ok: [], failed: [] };
    const notRevoked = await this.applyRevocations(events);
    const pending = events.filter((e) => !notRevoked.has(e.event_id));
    const pipeline = this.options.redis.pipeline();
    for (const e of pending) {
      pipeline.xadd(
        this.stream,
        'MAXLEN',
        '~',
        this.streamMaxLen,
        '*',
        'event_id',
        e.event_id,
        'type',
        e.event_type,
        'schema_version',
        String(e.schema_version),
        'aggregate_type',
        e.aggregate_type,
        'aggregate_id',
        e.aggregate_id,
        'aggregate_version',
        e.aggregate_version,
        'occurred_at',
        e.created_at.toISOString(),
        'payload',
        JSON.stringify(e.payload),
      );
    }
    let results: [Error | null, unknown][] | null;
    try {
      results = await pipeline.exec();
    } catch {
      results = null;
    }
    const ok: string[] = [];
    const failed: string[] = [...notRevoked];
    pending.forEach((e, i) => {
      const r = results?.[i];
      if (r?.[0] === null) ok.push(e.event_id);
      else failed.push(e.event_id);
    });
    return { ok, failed };
  }

  async ack(eventIds: readonly string[]): Promise<number> {
    if (eventIds.length === 0) return 0;
    const r = await this.options.db
      .updateTable('umbrella.outbox_events')
      .set({
        status: 'published',
        published_at: sql<Date>`now()`,
        lease_owner: null,
        lease_until: null,
        last_error_code: null,
      })
      .where('event_id', 'in', eventIds)
      .where('status', '=', 'leased')
      .where('lease_owner', '=', this.owner)
      .executeTakeFirst();
    return Number(r.numUpdatedRows);
  }

  /** Back to `pending` with exponential backoff (1 s · 2^attempts, max 5 min) and ±20 % jitter. */
  async release(eventIds: readonly string[], errorCode: string): Promise<number> {
    if (eventIds.length === 0) return 0;
    const r = await this.options.db
      .updateTable('umbrella.outbox_events')
      .set({
        status: 'pending',
        lease_owner: null,
        lease_until: null,
        last_error_code: errorCode,
        available_at: sql<Date>`now() + make_interval(secs => least(300, power(2, attempts)) * (0.8 + random() * 0.4))`,
      })
      .where('event_id', 'in', eventIds)
      .where('status', '=', 'leased')
      .where('lease_owner', '=', this.owner)
      .executeTakeFirst();
    return Number(r.numUpdatedRows);
  }

  async tick(): Promise<RelayTickResult> {
    const rows = await this.lease();
    const dead = rows.filter((r) => r.status === 'dead');
    for (const d of dead) {
      this.options.onDead?.({ eventId: d.event_id, eventType: d.event_type, attempts: d.attempts });
    }
    const leased = rows.filter((r) => r.status === 'leased');
    const { ok, failed } = await this.publish(leased);
    await this.ack(ok);
    await this.release(failed, 'PUBLISH_FAILED');
    return {
      leased: leased.length,
      published: ok.length,
      failed: failed.length,
      dead: dead.length,
    };
  }
}
