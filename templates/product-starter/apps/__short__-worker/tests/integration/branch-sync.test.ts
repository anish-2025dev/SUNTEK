import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectRedis, StreamConsumer, type Redis } from '@suntek/redis-kit';
import { createDb, createPool, withTenant } from '@suntek/tenant-db';
import type { Database } from '@__PRODUCT_KEY__/__short__-db';
import { createTestDatabase, type TestDatabase } from '@__PRODUCT_KEY__/__short__-db/testing';
import { branchSyncHandler } from '../../src/branch-sync.js';
import { loadConfig } from '../../src/config.js';
import { pruneInbox } from '../../src/prune.js';
import { createWorker, type WorkerRuntime } from '../../src/runtime.js';

/**
 * __short__-worker against real PostgreSQL 18 (`__short___worker`, RLS) and real Valkey (`__short__` ACL user may only
 * read and consume the stream; the test publishes as the `events` user like Umbrella's relay would).
 */
const STREAM = 'stream:umbrella-events';
const REDIS_URL = process.env.__SHORT___REDIS_URL ?? 'redis://__short__:__short__valkeypw1234@127.0.0.1:__VALKEY_PORT__/0';
const EVENTS_URL =
  process.env.__SHORT___EVENTS_REDIS_URL ?? 'redis://events:__short__eventspw1234@127.0.0.1:__VALKEY_PORT__/0';

let t: TestDatabase;
let events: Redis;
let worker: WorkerRuntime;
const port = __TEST_PORT_BASE__ + Math.floor(Math.random() * 100);
const org = randomUUID();

async function publish(
  payload: Record<string, unknown> | string,
  opts: { eventId?: string; type?: string } = {},
): Promise<string> {
  const eventId = opts.eventId ?? randomUUID();
  await events.xadd(
    STREAM,
    '*',
    'event_id',
    eventId,
    'type',
    opts.type ?? 'organization.branch_changed.v1',
    'payload',
    typeof payload === 'string' ? payload : JSON.stringify(payload),
  );
  return eventId;
}

function branchEvent(branchId: string, version: number, status = 'active', key = 'hq') {
  return {
    organizationId: org,
    branchId,
    branchKey: key,
    status,
    version,
    changedAt: new Date().toISOString(),
  };
}

async function branch(branchId: string) {
  return withTenant(t.db('__short___worker'), org, (trx) =>
    trx
      .selectFrom('__short__.branch_refs')
      .select(['branch_key', 'status', 'version'])
      .where('branch_id', '=', branchId)
      .executeTakeFirst(),
  );
}

beforeAll(async () => {
  t = await createTestDatabase();
  events = await connectRedis({ url: EVENTS_URL, name: '__short__-worker-test-events' });
  worker = await createWorker(
    loadConfig({
      LOG_LEVEL: 'silent',
      HOST: '127.0.0.1',
      PORT: String(port),
      __SHORT___WORKER_DB_URL: t.url('__short___worker'),
      __SHORT___REDIS_URL: REDIS_URL,
      CONSUMER_GROUP: `__short__-test-${randomUUID().slice(0, 8)}`,
      CONSUMER_NAME: 'w1',
    }),
  );
  await worker.start();
});

afterAll(async () => {
  await worker.stop();
  events.disconnect();
  await t.drop();
});

describe('branch projection consumer', () => {
  it('applies create and update events in version order', async () => {
    const id = randomUUID();
    await publish(branchEvent(id, 1, 'active', 'hq'));
    await publish(branchEvent(id, 2, 'inactive', 'hq-main'));
    await expect
      .poll(() => branch(id), { timeout: 10_000 })
      .toEqual({
        branch_key: 'hq-main',
        status: 'inactive',
        version: '2',
      });
  });

  it('ignores an older version that arrives late', async () => {
    const id = randomUUID();
    await publish(branchEvent(id, 3, 'closed'));
    await publish(branchEvent(id, 2, 'active'));
    const marker = randomUUID();
    await publish(branchEvent(marker, 1));
    await expect.poll(() => branch(marker), { timeout: 10_000 }).toBeDefined();
    expect(await branch(id)).toMatchObject({ status: 'closed', version: '3' });
  });

  it('processes a redelivered event id once', async () => {
    const id = randomUUID();
    const eventId = await publish(branchEvent(id, 1));
    await publish(branchEvent(id, 1), { eventId });
    await expect.poll(() => branch(id), { timeout: 10_000 }).toBeDefined();
    const admin = await t.admin();
    try {
      const { rows } = await admin.query<{ n: string }>(
        'select count(*) as n from __short__.processed_events where event_id = $1',
        [eventId],
      );
      expect(rows[0]?.n).toBe('1');
    } finally {
      await admin.end();
    }
  });

  it('drops poison events and keeps consuming', async () => {
    await publish('{not json');
    await publish({ ...branchEvent(randomUUID(), 1), extra: 'field' });
    await publish({ ...branchEvent(randomUUID(), 1), organizationId: 'not-a-uuid' });
    await publish(branchEvent(randomUUID(), 1), { eventId: 'not-a-uuid' });
    const after = randomUUID();
    await publish(branchEvent(after, 1));
    await expect.poll(() => branch(after), { timeout: 10_000 }).toBeDefined();
  });

  it('ignores other event types', async () => {
    await publish({ organizationId: org }, { type: 'subscription.state_changed.v1' });
    const after = randomUUID();
    await publish(branchEvent(after, 1));
    await expect.poll(() => branch(after), { timeout: 10_000 }).toBeDefined();
  });

  it('serves readiness from its health server', async () => {
    const res = await fetch(`http://127.0.0.1:${String(port)}/health/ready`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: 'ready',
      dependencies: { database: true, valkey: true },
    });
  });
});

describe('failure modes', () => {
  it('leaves an entry pending while the database is down and another replica reclaims it', async () => {
    const group = `__short__-fail-${randomUUID().slice(0, 8)}`;
    const redis = await connectRedis({ url: REDIS_URL, name: '__short__-fail', commandTimeoutMs: 5_000 });
    const dead = createDb<Database>(
      createPool({
        connectionString: 'postgres://__short___worker:wrong@127.0.0.1:1/none',
        max: 1,
        applicationName: 'dead',
        connectionTimeoutMs: 200,
      }),
    );
    const good = t.db('__short___worker');
    try {
      const mk = (consumer: string) =>
        new StreamConsumer({
          redis,
          stream: STREAM,
          group,
          consumer,
          startId: '$',
          claimIdleMs: 1_000,
        });
      const c1 = mk('down');
      await c1.ensureGroup();
      const id = randomUUID();
      await publish(branchEvent(id, 1));
      const failing = branchSyncHandler(dead);
      await expect(
        c1.poll(async (e) => {
          await failing(e);
        }),
      ).rejects.toThrow();
      const c2 = mk('up');
      const working = branchSyncHandler(good);
      await new Promise((r) => setTimeout(r, 1_100));
      await expect
        .poll(
          async () => {
            await c2.poll(async (e) => {
              await working(e);
            });
            return branch(id);
          },
          { timeout: 10_000, interval: 300 },
        )
        .toBeDefined();
    } finally {
      await dead.destroy();
      redis.disconnect();
    }
  });

  it('prunes inbox rows past retention in bounded batches and keeps recent ones', async () => {
    const owner = t.pool('__short___owner', 1);
    const old = Array.from({ length: 5 }, () => randomUUID());
    const recent = randomUUID();
    for (const id of old) {
      await owner.query(
        "insert into __short__.processed_events (consumer_name, event_id, processed_at) values ('__short__.prune', $1, now() - interval '40 days')",
        [id],
      );
    }
    await owner.query(
      "insert into __short__.processed_events (consumer_name, event_id) values ('__short__.prune', $1)",
      [recent],
    );
    const db = t.db('__short___worker');
    expect(await pruneInbox(db, 30, 3)).toBe(3);
    expect(await pruneInbox(db, 30, 3)).toBe(2);
    expect(await pruneInbox(db, 30, 3)).toBe(0);
    const { rows } = await owner.query<{ event_id: string }>(
      "select event_id from __short__.processed_events where consumer_name = '__short__.prune'",
    );
    expect(rows.map((r) => r.event_id)).toEqual([recent]);
  });
});
