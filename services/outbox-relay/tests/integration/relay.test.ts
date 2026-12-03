import { randomBytes, randomUUID } from 'node:crypto';
import type { Kysely } from 'kysely';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  connectRedis,
  createRedis,
  RevocationStore,
  StreamConsumer,
  type Redis,
} from '@suntek/redis-kit';
import { processOnce, type Database } from '@suntek/umbrella-db';
import { createTestDatabase, type TestDatabase } from '@suntek/umbrella-db/testing';
import { runJanitor } from '../../src/janitor.js';
import { OutboxRelay } from '../../src/relay.js';

const REDIS_URL =
  process.env.UMBRELLA_REDIS_URL ?? process.env.REDIS_URL ?? 'redis://127.0.0.1:6379/0';

let t: TestDatabase;
let admin: pg.Client;
let worker: Kysely<Database>;
let redis: Redis;
let stream: string;

beforeAll(async () => {
  t = await createTestDatabase();
  admin = await t.admin();
  worker = t.db('umbrella_worker_svc', 10);
  redis = await connectRedis({ url: REDIS_URL, name: 'relay-test', commandTimeoutMs: 5_000 });
});
afterAll(async () => {
  redis.disconnect();
  await admin.end();
  await t.drop();
});
beforeEach(async () => {
  await admin.query('delete from umbrella.outbox_events');
  await admin.query('delete from umbrella.processed_events');
  stream = `stream:umbrella-test-${randomBytes(6).toString('hex')}`;
});

async function addEvents(n: number, eventIdSql = 'uuidv7()'): Promise<string[]> {
  const r = await admin.query<{ event_id: string }>(
    `insert into umbrella.outbox_events (event_id, aggregate_type, aggregate_id, aggregate_version, event_type, payload)
     select ${eventIdSql}, 'subscription', gen_random_uuid(), g, 'subscription.state_changed.v1', jsonb_build_object('n', g)
     from generate_series(1, $1) g returning event_id`,
    [n],
  );
  return r.rows.map((row) => row.event_id);
}

async function streamEventIds(): Promise<string[]> {
  const entries = (await redis.xrange(stream, '-', '+')) as [string, string[]][];
  return entries.map(([, f]) => f[f.indexOf('event_id') + 1] ?? '');
}

async function statuses(): Promise<Record<string, number>> {
  const r = await admin.query<{ status: string; n: string }>(
    'select status, count(*) as n from umbrella.outbox_events group by status',
  );
  return Object.fromEntries(r.rows.map((row) => [row.status, Number(row.n)]));
}

function relay(extra: Partial<ConstructorParameters<typeof OutboxRelay>[0]> = {}) {
  return new OutboxRelay({ db: worker, redis, stream, ...extra });
}

describe('outbox relay', () => {
  it('publishes each event once with Redis-assigned ids and acknowledges it', async () => {
    const ids = await addEvents(3);
    const r = await relay().tick();
    expect(r).toEqual({ leased: 3, published: 3, failed: 0, dead: 0 });
    const entries = (await redis.xrange(stream, '-', '+')) as [string, string[]][];
    expect(entries.map(([id]) => id).every((id) => /^\d+-\d+$/.test(id))).toBe(true);
    expect((await streamEventIds()).sort()).toEqual([...ids].sort());
    const fields = entries[0]?.[1] ?? [];
    expect(fields).toContain('subscription.state_changed.v1');
    expect(await statuses()).toEqual({ published: 3 });
    expect((await relay().tick()).leased).toBe(0);
  });

  it('never double-publishes a row when three relays run in parallel (SKIP LOCKED)', async () => {
    const ids = await addEvents(120);
    const relays = [relay({ batchSize: 10 }), relay({ batchSize: 10 }), relay({ batchSize: 10 })];
    for (let round = 0; round < 10; round += 1) {
      await Promise.all(relays.map((r) => r.tick()));
    }
    const published = await streamEventIds();
    expect(published).toHaveLength(120);
    expect(new Set(published).size).toBe(120);
    expect(new Set(published)).toEqual(new Set(ids));
    expect(await statuses()).toEqual({ published: 120 });
  });

  it('republishes after a crash between XADD and ack; consumers deduplicate to one effect', async () => {
    const [eventId] = await addEvents(1);
    const crashed = relay();
    const leased = await crashed.lease();
    await crashed.publish(leased); // crash: never acknowledged
    await admin.query(
      `update umbrella.outbox_events set lease_until = now() - interval '1 second', available_at = now() - interval '1 second'`,
    );
    const survivor = relay();
    expect((await survivor.tick()).published).toBe(1);
    // The crashed relay waking up later cannot acknowledge a lease it no longer owns.
    expect(await crashed.ack([eventId ?? ''])).toBe(0);
    expect(await streamEventIds()).toEqual([eventId, eventId]);

    const effects: string[] = [];
    const consumer = await groupConsumer('crash-test');
    await consumer.poll(async (entry) => {
      await processOnce(worker, 'crash-test', entry.fields.event_id ?? '', () => {
        effects.push(entry.id);
        return Promise.resolve();
      });
    });
    expect(effects).toHaveLength(1);
  });

  it('backs off on publish failure and moves an exhausted event to dead', async () => {
    const [eventId] = await addEvents(1);
    const broken = createRedis({
      url: 'redis://127.0.0.1:1/0',
      name: 'broken',
      connectTimeoutMs: 200,
    });
    const failing = new OutboxRelay({ db: worker, redis: broken, stream });
    expect(await failing.tick()).toEqual({ leased: 1, published: 0, failed: 1, dead: 0 });
    const row = await admin.query<{ status: string; last_error_code: string; delay: number }>(
      `select status, last_error_code, extract(epoch from available_at - now())::float8 as delay
       from umbrella.outbox_events where event_id = $1`,
      [eventId],
    );
    expect(row.rows[0]?.status).toBe('pending');
    expect(row.rows[0]?.last_error_code).toBe('PUBLISH_FAILED');
    expect(row.rows[0]?.delay).toBeGreaterThan(1);
    broken.disconnect();

    await admin.query(`update umbrella.outbox_events set attempts = 10, available_at = now()`);
    const dead: string[] = [];
    const r = await relay({ onDead: (e) => dead.push(e.eventId) }).tick();
    expect(r).toEqual({ leased: 0, published: 0, failed: 0, dead: 1 });
    expect(dead).toEqual([eventId]);
    expect(await statuses()).toEqual({ dead: 1 });
    expect(await streamEventIds()).toEqual([]);
  });

  it('re-applies revoked:sid:* from sessions_revoked events before acknowledging them', async () => {
    const sids = [randomUUID(), randomUUID()];
    const payload = {
      sessionKind: 'customer',
      sids,
      reason: 'organization_suspended',
      revokedAt: new Date().toISOString(),
    };
    const insert = (p: unknown) =>
      admin.query<{ event_id: string }>(
        `insert into umbrella.outbox_events (aggregate_type, aggregate_id, aggregate_version, event_type, payload)
         values ('organization', gen_random_uuid(), 1, 'identity.sessions_revoked.v1', $1) returning event_id`,
        [JSON.stringify(p)],
      );
    await insert(payload);
    const store = new RevocationStore(redis, 1_025);
    // Revocation store down: the event is not published and retries later (never lost).
    const failing = relay({
      revocations: { revoke: () => Promise.reject(new Error('NOPERM')) },
    });
    expect(await failing.tick()).toMatchObject({ leased: 1, published: 0, failed: 1 });
    expect(await streamEventIds()).toEqual([]);
    for (const sid of sids) expect(await store.isRevoked(sid)).toBe(false);

    await admin.query(`update umbrella.outbox_events set available_at = now()`);
    expect(await relay({ revocations: store }).tick()).toMatchObject({ published: 1 });
    for (const sid of sids) expect(await store.isRevoked(sid)).toBe(true);
    expect(await statuses()).toEqual({ published: 1 });

    // A malformed payload can never be applied: it is retried towards dead, never acknowledged.
    await admin.query('delete from umbrella.outbox_events');
    await insert({ sids: ['not-a-uuid'] });
    expect(await relay({ revocations: store }).tick()).toMatchObject({ published: 0, failed: 1 });
    expect(await statuses()).toEqual({ pending: 1 });
  });

  it('janitor prunes only old published events and old dedupe rows, in bounded batches', async () => {
    await addEvents(5, `uuidv7(-interval '8 days')`);
    await addEvents(2);
    await admin.query(
      `update umbrella.outbox_events set status = 'published', published_at = now()`,
    );
    await addEvents(1, `uuidv7(-interval '9 days')`); // old but still pending: kept
    await admin.query(
      `insert into umbrella.processed_events (consumer_name, event_id, processed_at)
       select 'janitor-test', gen_random_uuid(), now() - interval '31 days' from generate_series(1, 3)`,
    );
    await admin.query(
      `insert into umbrella.processed_events (consumer_name, event_id) values ('janitor-test', gen_random_uuid())`,
    );
    const r = await runJanitor({ db: worker, batchSize: 2 });
    expect(r).toEqual({ outbox: 5, processed: 3 });
    expect(await statuses()).toEqual({ published: 2, pending: 1 });
  });
});

async function groupConsumer(group: string, consumer = 'c1'): Promise<StreamConsumer> {
  const c = new StreamConsumer({ redis, stream, group, consumer, startId: '0', blockMs: 50 });
  await c.ensureGroup();
  return c;
}

describe('consumer idempotency (Sprint 3 exit gate)', () => {
  it('applies an event delivered five times exactly once, across concurrent consumers', async () => {
    const eventId = randomUUID();
    for (let i = 0; i < 5; i += 1) {
      await redis.xadd(
        stream,
        '*',
        'event_id',
        eventId,
        'type',
        'subscription.state_changed.v1',
        'payload',
        '{}',
      );
    }
    const consumers = await Promise.all(
      ['a', 'b', 'c', 'd', 'e'].map((n) => groupConsumer('gate', n)),
    );
    let effects = 0;
    const handler = async (entry: { fields: Record<string, string> }) => {
      await processOnce(worker, 'exit-gate', entry.fields.event_id ?? '', async (trx) => {
        effects += 1;
        await trx
          .insertInto('umbrella.audit_events')
          .values({
            actor_kind: 'system',
            actor_identity_id: null,
            action_key: 'test.effect',
            target_type: 'event',
            target_id: eventId,
            organization_id: null,
            product_id: null,
            request_id: randomUUID(),
            reason_code: null,
            metadata: '{}',
          })
          .execute();
      });
    };
    // Each consumer reads a share of the five copies; they race on the dedupe row.
    await Promise.all(consumers.map((c) => c.poll(handler)));
    for (const c of consumers) await c.poll(handler);
    expect(effects).toBe(1);
    const audits = await admin.query(
      `select count(*)::int as n from umbrella.audit_events where action_key = 'test.effect' and target_id = $1`,
      [eventId],
    );
    expect(audits.rows[0]).toEqual({ n: 1 });
    const pending = (await redis.xpending(stream, 'gate')) as [number, ...unknown[]];
    expect(pending[0]).toBe(0);
  });

  it('leaves a failed entry pending and reclaims it from a dead consumer (XAUTOCLAIM)', async () => {
    const eventId = randomUUID();
    await redis.xadd(stream, '*', 'event_id', eventId, 'payload', '{}');
    const first = new StreamConsumer({
      redis,
      stream,
      group: 'reclaim',
      consumer: 'dies',
      startId: '0',
      blockMs: 50,
      claimIdleMs: 1_000,
    });
    await first.ensureGroup();
    await expect(first.poll(() => Promise.reject(new Error('transient')))).rejects.toThrow(
      'transient',
    );
    const second = new StreamConsumer({
      redis,
      stream,
      group: 'reclaim',
      consumer: 'lives',
      startId: '0',
      blockMs: 50,
      claimIdleMs: 1_000,
    });
    expect(await second.poll(() => Promise.resolve())).toBe(0);
    await new Promise((r) => setTimeout(r, 1_100));
    const seen: string[] = [];
    expect(
      await second.poll((e) => {
        seen.push(e.fields.event_id ?? '');
        return Promise.resolve();
      }),
    ).toBe(1);
    expect(seen).toEqual([eventId]);
  });
});
