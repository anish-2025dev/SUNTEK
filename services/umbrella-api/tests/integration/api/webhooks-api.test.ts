import { randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decryptField, isWebhookSecret } from '@suntek/crypto-kit';
import {
  createOrg,
  createPlatformAdmin,
  createProduct,
  createTestDatabase,
  type TestDatabase,
} from '@suntek/umbrella-db/testing';
import { secretAad } from '../../../src/modules/webhooks/service.js';
import { createTestApp, newKey, type AdminFixture, type TestApp } from '../support/app.js';

let tdb: TestDatabase;
let admin: pg.Client;
let t: TestApp;
let sa: string;
let support: AdminFixture;
let auditor: AdminFixture;
let product: Awaited<ReturnType<typeof createProduct>>;

beforeAll(async () => {
  tdb = await createTestDatabase();
  admin = await tdb.admin();
  t = await createTestApp(tdb);
  sa = await t.token(await createPlatformAdmin(admin, 'super_admin'));
  support = await createPlatformAdmin(admin, 'support_ops');
  auditor = await createPlatformAdmin(admin, 'auditor');
  product = await createProduct(admin, `wh-${randomBytes(3).toString('hex')}`);
});
afterAll(async () => {
  await t.close();
  await admin.end();
  await tdb.drop();
});

interface Created {
  endpoint: {
    endpointId: string;
    version: number;
    status: string;
    previousSecretExpiresAt: string | null;
  };
  secret: string | null;
}

async function register(extra: Record<string, unknown> = {}, key = newKey()) {
  return t.call('POST', '/v1/admin/webhooks', {
    token: sa,
    key,
    body: {
      productKey: product.productKey,
      url: 'https://hooks.example.com/suntek',
      eventTypes: ['subscription.state_changed.v1'],
      ...extra,
    },
  });
}

async function storedSecret(endpointId: string, column = 'secret_ciphertext'): Promise<string> {
  const r = await admin.query<{ c: Buffer }>(
    `select ${column} as c from umbrella.webhook_endpoints where endpoint_id = $1`,
    [endpointId],
  );
  return decryptField(t.secrets, r.rows[0]?.c ?? Buffer.alloc(0), secretAad(endpointId));
}

describe('webhook endpoint APIs', () => {
  it('registers once, shows the secret once (never in the idempotency record), stores it encrypted', async () => {
    const key = newKey();
    const first = await register({}, key);
    expect(first.statusCode).toBe(201);
    expect(first.headers['cache-control']).toBe('no-store');
    const body = first.json<Created>();
    expect(isWebhookSecret(body.secret ?? '')).toBe(true);
    expect(await storedSecret(body.endpoint.endpointId)).toBe(body.secret);
    const replay = await register({}, key);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.json<Created>()).toEqual({ endpoint: body.endpoint, secret: null });
    const leaked = await admin.query(
      `select 1 from umbrella.idempotency_records where response_body::text like '%' || $1 || '%'`,
      [body.secret],
    );
    expect(leaked.rowCount).toBe(0);
    const audit = await admin.query(
      `select 1 from umbrella.audit_events where action_key = 'webhook.endpoint_created' and target_id = $1`,
      [body.endpoint.endpointId],
    );
    expect(audit.rowCount).toBe(1);
  });

  it('validates URLs, event types, products and organizations', async () => {
    for (const url of [
      'http://hooks.example.com/x',
      'https://user:pw@hooks.example.com/',
      'https://hooks.example.com/#f',
      'https://localhost/x',
      'https://10.0.0.5/x',
      'https://169.254.169.254/latest',
      'https://[::1]/x',
      'https://db.internal/x',
    ]) {
      expect([url, (await register({ url })).statusCode]).toEqual([url, 400]);
    }
    expect((await register({ eventTypes: ['identity.sessions_revoked.v1'] })).statusCode).toBe(400);
    expect((await register({ eventTypes: [] })).statusCode).toBe(400);
    expect((await register({ productKey: 'no-such-product' })).statusCode).toBe(404);
    expect((await register({ organizationId: randomUUID() })).statusCode).toBe(404);
    const org = await createOrg(admin);
    expect((await register({ organizationId: org.organizationId })).statusCode).toBe(201);
  });

  it('rotates with expectedVersion: parallel rotations give one 200 and the rest 409', async () => {
    const created = (await register()).json<Created>();
    const id = created.endpoint.endpointId;
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        t.call('POST', `/v1/admin/webhooks/${id}/rotate-secret`, {
          token: sa,
          key: newKey(),
          body: { expectedVersion: 1 },
        }),
      ),
    );
    const codes = results.map((r) => r.statusCode).sort();
    expect(codes).toEqual([200, 409, 409, 409, 409]);
    const ok = results.find((r) => r.statusCode === 200)?.json<Created>();
    expect(ok?.endpoint.version).toBe(2);
    expect(ok?.endpoint.previousSecretExpiresAt).not.toBeNull();
    expect(await storedSecret(id)).toBe(ok?.secret);
    expect(await storedSecret(id, 'previous_secret_ciphertext')).toBe(created.secret);
    expect(results.find((r) => r.statusCode === 409)?.json()).toMatchObject({
      error: { code: 'VERSION_CONFLICT', details: { currentVersion: 2 } },
    });
  });

  it('disables and re-enables with optimistic concurrency', async () => {
    const id = (await register()).json<Created>().endpoint.endpointId;
    const off = await t.call('PATCH', `/v1/admin/webhooks/${id}/status`, {
      token: sa,
      key: newKey(),
      body: { status: 'disabled', expectedVersion: 1 },
    });
    expect(off.json()).toMatchObject({ status: 'disabled', version: 2 });
    const stale = await t.call('PATCH', `/v1/admin/webhooks/${id}/status`, {
      token: sa,
      key: newKey(),
      body: { status: 'active', expectedVersion: 1 },
    });
    expect(stale.statusCode).toBe(409);
  });

  it('lists endpoints and deliveries with keyset pagination; roles are enforced', async () => {
    const id = (await register()).json<Created>().endpoint.endpointId;
    await admin.query(
      `insert into umbrella.webhook_deliveries (endpoint_id, event_id, event_type, payload, created_at)
       select $1, gen_random_uuid(), 'subscription.state_changed.v1', '{}', now() - make_interval(secs => g)
       from generate_series(1, 5) g`,
      [id],
    );
    const pages: string[] = [];
    let cursor: string | null = null;
    do {
      const url = `/v1/admin/webhooks/${id}/deliveries?limit=2${cursor ? `&cursor=${cursor}` : ''}`;
      const res = await t.call('GET', url, { token: await t.token(auditor) });
      expect(res.statusCode).toBe(200);
      const page = res.json<{ items: { deliveryId: string }[]; nextCursor: string | null }>();
      pages.push(...page.items.map((i) => i.deliveryId));
      cursor = page.nextCursor;
    } while (cursor);
    expect(pages).toHaveLength(5);
    expect(new Set(pages).size).toBe(5);

    const list = await t.call(
      'GET',
      `/v1/admin/webhooks?productKey=${product.productKey}&limit=100`,
      {
        token: await t.token(support),
      },
    );
    expect(list.statusCode).toBe(200);
    expect(JSON.stringify(list.json())).not.toContain('whsec_');
    const denied = await t.call('POST', '/v1/admin/webhooks', {
      token: await t.token(support),
      key: newKey(),
      body: {
        productKey: product.productKey,
        url: 'https://a.example.com',
        eventTypes: ['product.status_changed.v1'],
      },
    });
    expect(denied.statusCode).toBe(403);
  });

  it('redelivers a dead delivery exactly once under concurrency', async () => {
    const id = (await register()).json<Created>().endpoint.endpointId;
    const d = await admin.query<{ delivery_id: string }>(
      `insert into umbrella.webhook_deliveries (endpoint_id, event_id, event_type, payload, status, attempts)
       values ($1, gen_random_uuid(), 'subscription.state_changed.v1', '{}', 'dead', 8) returning delivery_id`,
      [id],
    );
    const deliveryId = d.rows[0]?.delivery_id ?? '';
    const token = await t.token(support);
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        t.call('POST', `/v1/admin/webhooks/deliveries/${deliveryId}/redeliver`, {
          token,
          key: newKey(),
        }),
      ),
    );
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409, 409, 409]);
    const row = await admin.query(
      `select status, attempts from umbrella.webhook_deliveries where delivery_id = $1`,
      [deliveryId],
    );
    expect(row.rows[0]).toEqual({ status: 'pending', attempts: 0 });
    const missing = await t.call(
      'POST',
      `/v1/admin/webhooks/deliveries/${randomUUID()}/redeliver`,
      {
        token,
        key: newKey(),
      },
    );
    expect(missing.statusCode).toBe(404);
  });
});
