import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryObjectStore, type IObjectStore, type ObjectHead } from '@suntek/object-store';
import {
  createIdentity,
  createMembership,
  createOrg,
  createPlatformAdmin,
  createProduct,
  createSubscription,
  createTestDatabase,
  type TestDatabase,
} from '@suntek/umbrella-db/testing';
import { createTestApp, newKey, type AdminFixture, type TestApp } from '../support/app.js';
import type { RevocationSink } from '../../../src/modules/organizations/service.js';

let tdb: TestDatabase;
let admin: pg.Client;
let t: TestApp;
let down: TestApp;
let bare: TestApp;
let superAdmin: AdminFixture;
let auditorToken: string;
let sa: string;
const store = new MemoryObjectStore();
const directRevocations: string[][] = [];
let revocationFails = false;

/** Storage that is unreachable: every call fails like a network error. */
class DownStore implements IObjectStore {
  put(): Promise<void> {
    return Promise.reject(new Error('connect ECONNREFUSED'));
  }
  get(): Promise<Buffer | null> {
    return Promise.reject(new Error('connect ECONNREFUSED'));
  }
  head(): Promise<ObjectHead | null> {
    return Promise.reject(new Error('connect ECONNREFUSED'));
  }
  delete(): Promise<void> {
    return Promise.reject(new Error('connect ECONNREFUSED'));
  }
}

const revocations: RevocationSink = {
  revoke: (sids) => {
    if (revocationFails) return Promise.reject(new Error('valkey down'));
    directRevocations.push([...sids]);
    return Promise.resolve();
  },
};

async function count(sql: string, params: unknown[] = []): Promise<number> {
  const r = await admin.query<{ n: string }>(`select count(*)::text as n from (${sql}) x`, params);
  return Number(r.rows[0]?.n);
}

beforeAll(async () => {
  tdb = await createTestDatabase();
  admin = await tdb.admin();
  t = await createTestApp(tdb, { objectStore: store, revocations });
  down = await createTestApp(tdb, { objectStore: new DownStore() });
  bare = await createTestApp(tdb);
  superAdmin = await createPlatformAdmin(admin, 'super_admin');
  sa = await t.token(superAdmin);
  auditorToken = await t.token(await createPlatformAdmin(admin, 'auditor'));
});

afterAll(async () => {
  await t.close();
  await down.close();
  await bare.close();
  await admin.end();
  await tdb.drop();
});

describe('subscription maintenance (plan C4)', () => {
  async function sub() {
    const org = await createOrg(admin);
    const product = await createProduct(admin);
    await createSubscription(admin, org.organizationId, product);
    return `/v1/admin/organizations/${org.organizationId}/subscriptions/${product.productKey}/maintenance`;
  }
  const body = (enabled: boolean, expectedVersion: number) => ({
    enabled,
    expectedVersion,
    reasonCode: 'PLANNED_UPGRADE',
  });

  it('toggles with version checks, audit and outbox, and refuses a no-op', async () => {
    const url = await sub();
    const on = await t.call('PATCH', url, { token: sa, key: newKey(), body: body(true, 1) });
    expect(on.statusCode).toBe(200);
    expect(on.json()).toMatchObject({ maintenanceMode: true, version: 2 });
    const again = await t.call('PATCH', url, { token: sa, key: newKey(), body: body(true, 2) });
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('CONFLICT');
    const off = await t.call('PATCH', url, { token: sa, key: newKey(), body: body(false, 2) });
    expect(off.statusCode).toBe(200);
    const subId = on.json().subscriptionId as string;
    expect(
      await count(
        `select 1 from umbrella.outbox_events where event_type = 'subscription.maintenance_changed.v1' and aggregate_id = $1`,
        [subId],
      ),
    ).toBe(2);
    expect(
      await count(
        `select 1 from umbrella.audit_events where target_id = $1 and action_key like 'subscription.maintenance_%'`,
        [subId],
      ),
    ).toBe(2);
    // Maintenance is not a lifecycle state: no history row.
    expect(
      await count(`select 1 from umbrella.subscription_history where subscription_id = $1`, [
        subId,
      ]),
    ).toBe(0);
  });

  it('parallel toggles with one expectedVersion: exactly one 200', async () => {
    const url = await sub();
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        t.call('PATCH', url, { token: sa, key: newKey(), body: body(true, 1) }),
      ),
    );
    const codes = results.map((r) => r.statusCode);
    expect(codes.filter((c) => c === 200)).toHaveLength(1);
    expect(codes.filter((c) => c === 409)).toHaveLength(5);
  });

  it('is super_admin only', async () => {
    const url = await sub();
    const r = await t.call('PATCH', url, {
      token: auditorToken,
      key: newKey(),
      body: body(true, 1),
    });
    expect(r.statusCode).toBe(403);
  });
});

describe('organization suspension (plan C5/B6)', () => {
  async function orgWithSessions(n: number) {
    const org = await createOrg(admin);
    const sids: string[] = [];
    for (let i = 0; i < n; i++) {
      const identityId = await createIdentity(admin);
      const membershipId = await createMembership(admin, org.organizationId, identityId, i === 0);
      const s = await admin.query<{ sid: string }>(
        `insert into identity.sessions (identity_id, organization_id, membership_id, token_family_id, refresh_token_hash, expires_at)
         values ($1, $2, $3, $4, $5, now() + interval '1 day') returning sid`,
        [identityId, org.organizationId, membershipId, randomUUID(), randomBytes(32)],
      );
      sids.push(s.rows[0]!.sid);
    }
    return {
      orgId: org.organizationId,
      sids,
      url: `/v1/admin/organizations/${org.organizationId}/status`,
    };
  }
  const body = (status: 'active' | 'suspended', expectedVersion: number) => ({
    status,
    expectedVersion,
    reasonCode: 'ABUSE_REPORT',
  });

  it('suspends atomically: sessions revoked in-transaction, durable revocation events, fast path after commit', async () => {
    const o = await orgWithSessions(3);
    directRevocations.length = 0;
    const r = await t.call('PATCH', o.url, {
      token: sa,
      key: newKey(),
      body: body('suspended', 1),
    });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({
      status: 'suspended',
      version: 2,
      statusReasonCode: 'ABUSE_REPORT',
    });
    const live = await count(
      `select 1 from identity.sessions where organization_id = $1 and (revoked_at is null or refresh_token_hash is not null)`,
      [o.orgId],
    );
    expect(live).toBe(0);
    const evt = await admin.query<{ payload: { sids: string[]; reason: string } }>(
      `select payload from umbrella.outbox_events where event_type = 'identity.sessions_revoked.v1' and aggregate_id = $1`,
      [o.orgId],
    );
    expect(evt.rows.flatMap((e) => e.payload.sids).sort()).toEqual([...o.sids].sort());
    expect(evt.rows[0]!.payload.reason).toBe('organization_suspended');
    expect(directRevocations.flat().sort()).toEqual([...o.sids].sort());
    expect(
      await count(
        `select 1 from umbrella.outbox_events where event_type = 'organization.status_changed.v1' and aggregate_id = $1`,
        [o.orgId],
      ),
    ).toBe(1);
    expect(
      await count(
        `select 1 from umbrella.audit_events where organization_id = $1 and action_key = 'organization.suspended' and reason_code = 'ABUSE_REPORT'`,
        [o.orgId],
      ),
    ).toBe(1);

    const back = await t.call('PATCH', o.url, {
      token: sa,
      key: newKey(),
      body: body('active', 2),
    });
    expect(back.statusCode).toBe(200);
    expect(back.json()).toMatchObject({ status: 'active', version: 3 });
  });

  it('commits even when the direct Valkey write fails (the relay re-applies it)', async () => {
    const o = await orgWithSessions(1);
    revocationFails = true;
    try {
      const r = await t.call('PATCH', o.url, {
        token: sa,
        key: newKey(),
        body: body('suspended', 1),
      });
      expect(r.statusCode).toBe(200);
    } finally {
      revocationFails = false;
    }
    expect(
      await count(
        `select 1 from umbrella.outbox_events where event_type = 'identity.sessions_revoked.v1' and aggregate_id = $1`,
        [o.orgId],
      ),
    ).toBe(1);
  });

  it('parallel suspensions with one expectedVersion: exactly one 200, the rest 409', async () => {
    const o = await orgWithSessions(2);
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        t.call('PATCH', o.url, { token: sa, key: newKey(), body: body('suspended', 1) }),
      ),
    );
    const codes = results.map((r) => r.statusCode);
    expect(codes.filter((c) => c === 200)).toHaveLength(1);
    expect(codes.filter((c) => c === 409)).toHaveLength(5);
    for (const r of results.filter((x) => x.statusCode === 409)) {
      expect(r.json().error.code).toBe('VERSION_CONFLICT');
    }
    expect(
      await count(
        `select 1 from umbrella.outbox_events where event_type = 'organization.status_changed.v1' and aggregate_id = $1`,
        [o.orgId],
      ),
    ).toBe(1);
  });

  it('replays idempotently and rejects invalid transitions', async () => {
    const o = await orgWithSessions(1);
    const key = newKey();
    const a = await t.call('PATCH', o.url, { token: sa, key, body: body('suspended', 1) });
    const b = await t.call('PATCH', o.url, { token: sa, key, body: body('suspended', 1) });
    expect(b.statusCode).toBe(200);
    expect(b.headers['idempotent-replayed']).toBe('true');
    expect(b.json()).toEqual(a.json());
    const same = await t.call('PATCH', o.url, {
      token: sa,
      key: newKey(),
      body: body('suspended', 2),
    });
    expect(same.statusCode).toBe(409);
    expect(same.json().error.code).toBe('INVALID_TRANSITION');
    const missing = await t.call('PATCH', `/v1/admin/organizations/${randomUUID()}/status`, {
      token: sa,
      key: newKey(),
      body: body('suspended', 1),
    });
    expect(missing.statusCode).toBe(404);
  });
});

function manifestFor(productKey: string, version = '1.0.0') {
  return {
    schemaVersion: 1,
    productKey,
    version,
    displayName: 'Test Product',
    basePath: `/${productKey}/`,
    entry: 'assets/app.js',
    integrity: `sha384-${randomBytes(48).toString('base64')}`,
    navigation: [{ path: '', label: 'Home' }],
    minShellVersion: '0.1.0',
  };
}

describe('product UI manifests (plan C6/B1)', () => {
  it('stores once per content hash, lists newest first and pins with optimistic versioning', async () => {
    const p = await createProduct(admin);
    const base = `/v1/admin/products/${p.productKey}/manifests`;
    const m = manifestFor(p.productKey);
    const first = await t.call('POST', base, { token: sa, key: newKey(), body: { manifest: m } });
    expect(first.statusCode).toBe(201);
    // Same manifest with keys in another order hashes identically → existing row, 200.
    const reordered = Object.fromEntries(Object.entries(m).reverse());
    const dup = await t.call('POST', base, {
      token: sa,
      key: newKey(),
      body: { manifest: reordered },
    });
    expect(dup.statusCode).toBe(200);
    expect(dup.json().manifestId).toBe(first.json().manifestId);
    const second = await t.call('POST', base, {
      token: sa,
      key: newKey(),
      body: { manifest: manifestFor(p.productKey, '1.1.0') },
    });
    expect(second.statusCode).toBe(201);

    const list = await t.call('GET', base, { token: auditorToken });
    const listed = list.json<{ items: { manifestId: string }[] }>().items;
    expect(listed.map((i) => i.manifestId)).toEqual([
      second.json().manifestId,
      first.json().manifestId,
    ]);

    const product = await admin.query<{ version: string }>(
      'select version from umbrella.products where product_id = $1',
      [p.productId],
    );
    const v = Number(product.rows[0]!.version);
    const activate = (id: string, expectedVersion: number) =>
      t.call('POST', `${base}/${id}/activate`, {
        token: sa,
        key: newKey(),
        body: { expectedVersion },
      });
    const results = await Promise.all([
      activate(first.json().manifestId as string, v),
      activate(second.json().manifestId as string, v),
    ]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    const winner = results.find((r) => r.statusCode === 200)!;
    expect(winner.json()).toMatchObject({ version: v + 1 });
    expect(
      await count(
        `select 1 from umbrella.outbox_events where event_type = 'product.manifest_activated.v1' and aggregate_id = $1`,
        [p.productId],
      ),
    ).toBe(1);
  });

  it('rejects mismatched product keys, unsafe paths and unknown fields', async () => {
    const p = await createProduct(admin);
    const base = `/v1/admin/products/${p.productKey}/manifests`;
    const bad = [
      manifestFor('some-other'),
      { ...manifestFor(p.productKey), entry: '../evil.js' },
      { ...manifestFor(p.productKey), basePath: '/elsewhere/' },
      { ...manifestFor(p.productKey), scripts: ['x'] },
      { ...manifestFor(p.productKey), integrity: 'sha256-abc' },
    ];
    for (const manifest of bad) {
      const r = await t.call('POST', base, { token: sa, key: newKey(), body: { manifest } });
      expect([400, 409]).toContain(r.statusCode);
    }
    expect(
      await count('select 1 from umbrella.product_manifests where product_id = $1', [p.productId]),
    ).toBe(0);
  });
});

describe('agreements (plan C1–C3/B3/B5)', () => {
  const md = (text: string) => ({
    agreementKey: 'terms',
    title: 'Terms of Service',
    contentType: 'text/markdown',
    bodyBase64: Buffer.from(text, 'utf8').toString('base64'),
  });

  it('drafts, publishes (retiring the previous version) and serves verified bytes', async () => {
    const p = await createProduct(admin);
    const base = `/v1/admin/products/${p.productKey}/agreements`;
    const v1 = await t.call('POST', base, { token: sa, key: newKey(), body: md('# Terms v1') });
    expect(v1.statusCode).toBe(201);
    expect(v1.json()).toMatchObject({ version: 1, status: 'draft', contentType: 'text/markdown' });
    const sha = createHash('sha256').update('# Terms v1').digest('hex');
    expect(v1.json().bodySha256).toBe(sha);
    expect(await store.head(`agreements/${p.productId}/terms/${sha}`)).toMatchObject({
      sha256Hex: sha,
    });

    const pub1 = await t.call('POST', `${base}/${v1.json().agreementId}/publish`, {
      token: sa,
      key: newKey(),
    });
    expect(pub1.statusCode).toBe(200);
    expect(pub1.json().status).toBe('published');

    const v2 = await t.call('POST', base, { token: sa, key: newKey(), body: md('# Terms v2') });
    expect(v2.json().version).toBe(2);
    const pub2 = await t.call('POST', `${base}/${v2.json().agreementId}/publish`, {
      token: sa,
      key: newKey(),
    });
    expect(pub2.statusCode).toBe(200);
    const statuses = await admin.query<{ version: number; status: string }>(
      `select version, status from umbrella.product_agreements where product_id = $1 order by version`,
      [p.productId],
    );
    expect(statuses.rows).toEqual([
      { version: 1, status: 'retired' },
      { version: 2, status: 'published' },
    ]);
    expect(
      await count(
        `select 1 from umbrella.outbox_events where event_type = 'agreement.published.v1' and payload->>'productId' = $1`,
        [p.productId],
      ),
    ).toBe(2);

    const content = await t.call('GET', `${base}/${v2.json().agreementId}/content`, {
      token: auditorToken,
    });
    expect(content.statusCode).toBe(200);
    expect(Buffer.from(content.json().bodyBase64 as string, 'base64').toString()).toBe(
      '# Terms v2',
    );

    const page = await t.call('GET', `${base}?limit=1`, { token: auditorToken });
    expect(page.json().items[0].version).toBe(2);
    const next = await t.call('GET', `${base}?limit=1&cursor=${page.json().nextCursor}`, {
      token: auditorToken,
    });
    expect(next.json().items[0].version).toBe(1);
    expect(next.json().nextCursor).toBeNull();

    const twice = await t.call('POST', `${base}/${v2.json().agreementId}/publish`, {
      token: sa,
      key: newKey(),
    });
    expect(twice.statusCode).toBe(409);
    expect(twice.json().error.code).toBe('INVALID_TRANSITION');
  });

  it('parallel publishes of different drafts leave exactly one published version', async () => {
    const p = await createProduct(admin);
    const base = `/v1/admin/products/${p.productKey}/agreements`;
    const drafts = [];
    for (let i = 0; i < 4; i++) {
      drafts.push(
        (await t.call('POST', base, { token: sa, key: newKey(), body: md(`# v${i}`) })).json(),
      );
    }
    const results = await Promise.all(
      drafts.map((d: { agreementId: string }) =>
        t.call('POST', `${base}/${d.agreementId}/publish`, { token: sa, key: newKey() }),
      ),
    );
    expect(results.every((r) => r.statusCode === 200)).toBe(true);
    expect(
      await count(
        `select 1 from umbrella.product_agreements where product_id = $1 and status = 'published'`,
        [p.productId],
      ),
    ).toBe(1);
    // Parallel drafts get distinct, gap-free versions.
    expect(drafts.map((d: { version: number }) => d.version).sort()).toEqual([1, 2, 3, 4]);
  });

  it('validates bytes: PDF magic, UTF-8, NUL, canonical base64 and size', async () => {
    const p = await createProduct(admin);
    const base = `/v1/admin/products/${p.productKey}/agreements`;
    const cases: [Record<string, unknown>, number][] = [
      [
        {
          ...md('x'),
          contentType: 'application/pdf',
          bodyBase64: Buffer.from('not a pdf').toString('base64'),
        },
        400,
      ],
      [{ ...md('x'), bodyBase64: Buffer.from([0xc3, 0x28, 0x41, 0x42]).toString('base64') }, 400],
      [{ ...md('x'), bodyBase64: Buffer.from('a\u0000b').toString('base64') }, 400],
      [{ ...md('x'), bodyBase64: 'QUJD===' }, 400],
      [{ ...md('x'), bodyBase64: Buffer.alloc(640 * 1024 + 3, 0x41).toString('base64') }, 400],
      [{ ...md('x'), extra: true }, 400],
    ];
    for (const [body, status] of cases) {
      const r = await t.call('POST', base, { token: sa, key: newKey(), body });
      expect(r.statusCode).toBe(status);
    }
    const pdf = await t.call('POST', base, {
      token: sa,
      key: newKey(),
      body: {
        ...md('x'),
        contentType: 'application/pdf',
        bodyBase64: Buffer.from('%PDF-1.7\n%%EOF').toString('base64'),
      },
    });
    expect(pdf.statusCode).toBe(201);
    const max = await t.call('POST', base, {
      token: sa,
      key: newKey(),
      body: { ...md('x'), bodyBase64: Buffer.alloc(640 * 1024, 0x41).toString('base64') },
    });
    expect(max.statusCode).toBe(201);
    expect(
      await count('select 1 from umbrella.product_agreements where product_id = $1', [p.productId]),
    ).toBe(2);
  });

  it('fails closed with 503 and writes nothing when storage is down or unconfigured', async () => {
    const p = await createProduct(admin);
    const base = `/v1/admin/products/${p.productKey}/agreements`;
    const dt = await down.token(superAdmin);
    const r = await down.call('POST', base, { token: dt, key: newKey(), body: md('# Terms') });
    expect(r.statusCode).toBe(503);
    expect(r.json().error).toMatchObject({ retryable: true });
    const none = await bare.call('POST', base, {
      token: await bare.token(superAdmin),
      key: newKey(),
      body: md('# Terms'),
    });
    expect(none.statusCode).toBe(503);
    expect(none.json().error.code).toBe('DEPENDENCY_UNAVAILABLE');
    expect(
      await count('select 1 from umbrella.product_agreements where product_id = $1', [p.productId]),
    ).toBe(0);
  });

  it('refuses to publish or serve bytes that no longer match their hash', async () => {
    const p = await createProduct(admin);
    const base = `/v1/admin/products/${p.productKey}/agreements`;
    const d = (
      await t.call('POST', base, { token: sa, key: newKey(), body: md('# Original') })
    ).json();
    // Simulate storage corruption: different bytes at the content-addressed key.
    const key = `agreements/${p.productId}/terms/${d.bodySha256 as string}`;
    const evil = Buffer.from('# Tampered');
    await store.put({
      key,
      body: evil,
      contentType: 'text/markdown',
      sha256Hex: createHash('sha256').update(evil).digest('hex'),
    });
    const pub = await t.call('POST', `${base}/${d.agreementId}/publish`, {
      token: sa,
      key: newKey(),
    });
    expect(pub.statusCode).toBe(409);
    const content = await t.call('GET', `${base}/${d.agreementId}/content`, { token: sa });
    expect(content.statusCode).toBe(500);
    expect(content.body).not.toContain('Tampered');
  });
});
