import { createHash, randomBytes } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decryptField } from '@suntek/crypto-kit';
import { LocalEs256Signer } from '@suntek/key-signer';
import { createTestDatabase, type TestDatabase } from '@suntek/umbrella-db/testing';
import { createPlatformAdmin, createProduct } from '@suntek/umbrella-db/testing';
import { createTestApp, newKey, type AdminFixture, type TestApp } from '../support/app.js';
import { billingEmailAad } from '../../../src/modules/organizations/service.js';
import type { OnboardResult } from '../../../src/modules/organizations/schemas.js';
import { consumeQuota } from '../../../src/modules/quotas/service.js';

let tdb: TestDatabase;
let admin: pg.Client;
let t: TestApp;
let superAdmin: AdminFixture;
let billingOps: AdminFixture;
let supportOps: AdminFixture;
let auditor: AdminFixture;
let sa: string;
let bo: string;

const sha = (s: string) => createHash('sha256').update(s).digest();
const uniq = (p: string) => `${p}-${randomBytes(4).toString('hex')}`;

async function count(sql: string, params: unknown[] = []): Promise<number> {
  const r = await admin.query<{ n: string }>(`select count(*)::text as n from (${sql}) x`, params);
  return Number(r.rows[0]?.n);
}

function onboardBody(product?: { productKey: string }, overrides: Record<string, unknown> = {}) {
  return {
    customer: {
      customerKey: uniq('cust'),
      displayName: 'Acme Health',
      billingEmail: 'Billing@Acme.example',
    },
    legalEntity: { legalName: 'Acme Health Pvt Ltd' },
    organization: { orgKey: uniq('org'), displayName: 'Acme Clinic' },
    owner: { email: 'owner@acme.example' },
    subscriptions: product
      ? [{ productKey: product.productKey, planKey: 'standard', startAs: 'active' }]
      : [],
    ...overrides,
  };
}

beforeAll(async () => {
  tdb = await createTestDatabase();
  admin = await tdb.admin();
  t = await createTestApp(tdb);
  superAdmin = await createPlatformAdmin(admin, 'super_admin');
  billingOps = await createPlatformAdmin(admin, 'billing_ops');
  supportOps = await createPlatformAdmin(admin, 'support_ops');
  auditor = await createPlatformAdmin(admin, 'auditor');
  sa = await t.token(superAdmin);
  bo = await t.token(billingOps);
});

afterAll(async () => {
  await t.close();
  await admin.end();
  await tdb.drop();
});

describe('operator authentication (fail closed)', () => {
  it('rejects missing, malformed, foreign-key and wrong-audience tokens with the 401 envelope', async () => {
    const other = (await LocalEs256Signer.generate('test-kid-1')).signer;
    const cases = [
      undefined,
      'not-a-jwt',
      await t.token(superAdmin, { signer: other }),
      await t.token(superAdmin, { audience: 'workspace-shell' }),
    ];
    for (const token of cases) {
      const res = await t.call('GET', '/v1/admin/products', token === undefined ? {} : { token });
      expect(res.statusCode).toBe(401);
      expect(res.json()).toMatchObject({ error: { code: 'UNAUTHORIZED', retryable: false } });
      expect(res.json().requestId).toMatch(/^req_/);
    }
  });

  it('401 before body validation, so unauthenticated callers learn nothing about schemas', async () => {
    const res = await t.call('POST', '/v1/admin/products', {
      body: { nonsense: true },
      key: newKey(),
    });
    expect(res.statusCode).toBe(401);
  });

  it('a revoked or non-MFA session is rejected even with a valid signature', async () => {
    const victim = await createPlatformAdmin(admin, 'super_admin');
    const token = await t.token(victim);
    expect((await t.call('GET', '/v1/admin/products', { token })).statusCode).toBe(200);
    await admin.query(
      `update identity.platform_admin_sessions set revoked_at = now() where sid = $1`,
      [victim.sid],
    );
    expect((await t.call('GET', '/v1/admin/products', { token })).statusCode).toBe(401);

    const noMfa = await createPlatformAdmin(admin, 'super_admin');
    await admin.query(
      `update identity.platform_admin_sessions set mfa_verified_at = null where sid = $1`,
      [noMfa.sid],
    );
    expect(
      (await t.call('GET', '/v1/admin/products', { token: await t.token(noMfa) })).statusCode,
    ).toBe(401);

    const disabled = await createPlatformAdmin(admin, 'super_admin');
    await admin.query(
      `update identity.platform_admins set status = 'disabled' where admin_id = $1`,
      [disabled.adminId],
    );
    expect(
      (await t.call('GET', '/v1/admin/products', { token: await t.token(disabled) })).statusCode,
    ).toBe(401);
  });

  it('enforces operator roles per route (403)', async () => {
    const body = { productKey: uniq('p'), displayName: 'X Product', integrationMode: 'standalone' };
    for (const who of [auditor, supportOps, billingOps]) {
      const res = await t.call('POST', '/v1/admin/products', {
        token: await t.token(who),
        body,
        key: newKey(),
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('FORBIDDEN');
    }
    const audit = await t.call('GET', '/v1/admin/audit-events', {
      token: await t.token(supportOps),
    });
    expect(audit.statusCode).toBe(403);
  });

  it('requires Idempotency-Key on mutations (428) and validates its format', async () => {
    const body = { productKey: uniq('p'), displayName: 'X Product', integrationMode: 'standalone' };
    const missing = await t.call('POST', '/v1/admin/products', { token: sa, body });
    expect(missing.statusCode).toBe(428);
    expect(missing.json().error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    const bad = await t.call('POST', '/v1/admin/products', { token: sa, body, key: 'short' });
    expect(bad.statusCode).toBe(400);
  });
});

describe('product catalog', () => {
  it('registers a product once: replay returns the same body, key reuse and duplicates conflict', async () => {
    const key = newKey();
    const body = {
      productKey: uniq('hrs'),
      displayName: 'Suntek HRS',
      integrationMode: 'first_party',
      manifestUrl: 'https://hrs.suntek.test/manifest.json',
    };
    const first = await t.call('POST', '/v1/admin/products', { token: sa, body, key });
    expect(first.statusCode).toBe(201);
    const product = first.json();
    expect(product).toMatchObject({ productKey: body.productKey, status: 'draft', version: 1 });

    const replay = await t.call('POST', '/v1/admin/products', { token: sa, body, key });
    expect(replay.statusCode).toBe(201);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.json()).toEqual(product);

    const reused = await t.call('POST', '/v1/admin/products', {
      token: sa,
      body: { ...body, displayName: 'Other' },
      key,
    });
    expect(reused.statusCode).toBe(409);
    expect(reused.json().error.code).toBe('IDEMPOTENCY_KEY_REUSED');

    const dup = await t.call('POST', '/v1/admin/products', { token: sa, body, key: newKey() });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error.code).toBe('CONFLICT');
    expect(JSON.stringify(dup.json())).not.toContain('products_product_key');

    expect(
      await count(`select 1 from umbrella.products where product_key = $1`, [body.productKey]),
    ).toBe(1);
    expect(
      await count(
        `select 1 from umbrella.outbox_events where aggregate_id = $1 and event_type = 'product.registered.v1'`,
        [product.productId],
      ),
    ).toBe(1);
    expect(
      await count(
        `select 1 from umbrella.audit_events where target_id = $1 and action_key = 'product.registered'`,
        [product.productId],
      ),
    ).toBe(1);
  });

  it('rejects first_party without manifest and non-https URLs', async () => {
    const r1 = await t.call('POST', '/v1/admin/products', {
      token: sa,
      key: newKey(),
      body: { productKey: uniq('p'), displayName: 'X Product', integrationMode: 'first_party' },
    });
    expect(r1.statusCode).toBe(400);
    const r2 = await t.call('POST', '/v1/admin/products', {
      token: sa,
      key: newKey(),
      body: {
        productKey: uniq('p'),
        displayName: 'X Product',
        integrationMode: 'standalone',
        healthUrl: 'http://x.test/h',
      },
    });
    expect(r2.statusCode).toBe(400);
  });

  it('changes status with optimistic concurrency and a guarded lifecycle', async () => {
    const productKey = uniq('opr');
    await t.call('POST', '/v1/admin/products', {
      token: sa,
      key: newKey(),
      body: { productKey, displayName: 'HealthOS', integrationMode: 'standalone' },
    });
    const url = `/v1/admin/products/${productKey}/status`;
    const ok = await t.call('PATCH', url, {
      token: sa,
      key: newKey(),
      body: { status: 'active', expectedVersion: 1, reasonCode: 'LAUNCH' },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ status: 'active', version: 2 });

    const stale = await t.call('PATCH', url, {
      token: sa,
      key: newKey(),
      body: { status: 'maintenance', expectedVersion: 1, reasonCode: 'MAINT' },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toMatchObject({
      code: 'VERSION_CONFLICT',
      details: { currentVersion: 2 },
    });

    const back = await t.call('PATCH', url, {
      token: sa,
      key: newKey(),
      body: { status: 'draft', expectedVersion: 2, reasonCode: 'UNDO' },
    });
    expect(back.statusCode).toBe(409);
    expect(back.json().error.code).toBe('INVALID_TRANSITION');

    const missing = await t.call('PATCH', '/v1/admin/products/no-such-product/status', {
      token: sa,
      key: newKey(),
      body: { status: 'active', expectedVersion: 1, reasonCode: 'LAUNCH' },
    });
    expect(missing.statusCode).toBe(404);
  });

  it('creates plans with integer minor-unit prices (never floats) and lists them', async () => {
    const { productKey } = await createProduct(admin);
    const url = `/v1/admin/products/${productKey}/plans`;
    const plan = {
      planKey: 'pro',
      displayName: 'Pro',
      priceMinor: '249900',
      billingInterval: 'month',
      quotas: { api_calls: 5000 },
    };
    const ok = await t.call('POST', url, { token: bo, key: newKey(), body: plan });
    expect(ok.statusCode).toBe(201);
    expect(ok.json()).toMatchObject({ priceMinor: '249900', quotas: { api_calls: 5000 } });

    for (const priceMinor of [2499.5, '2499.50', '-1', '01']) {
      const bad = await t.call('POST', url, {
        token: bo,
        key: newKey(),
        body: { ...plan, planKey: uniq('x'), priceMinor },
      });
      expect(bad.statusCode).toBe(400);
    }
    const free = await t.call('POST', url, {
      token: bo,
      key: newKey(),
      body: { ...plan, planKey: 'free', billingInterval: 'free', priceMinor: '100' },
    });
    expect(free.statusCode).toBe(400);

    const list = await t.call('GET', url, { token: await t.token(auditor) });
    expect(list.json<{ items: { planKey: string }[] }>().items.map((p) => p.planKey)).toEqual([
      'standard',
      'pro',
    ]);
  });

  it('registers telemetry metrics in the dynamic allow-list', async () => {
    const { productKey, productId } = await createProduct(admin);
    const res = await t.call('POST', `/v1/admin/products/${productKey}/telemetry-metrics`, {
      token: sa,
      key: newKey(),
      body: { metricKey: 'employees_active', description: 'Active employees', unit: 'count' },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      productId,
      metricKey: 'employees_active',
      maxDaily: '1000000000',
    });
  });

  it('keyset-paginates products without gaps or duplicates', async () => {
    for (let i = 0; i < 5; i++) await createProduct(admin);
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const q: string = cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`;
      const res = await t.call('GET', `/v1/admin/products?limit=2${q}`, { token: sa });
      expect(res.statusCode).toBe(200);
      const page = res.json<{ items: { productId: string }[]; nextCursor: string | null }>();
      expect(page.items.length).toBeLessThanOrEqual(2);
      seen.push(...page.items.map((p) => p.productId));
      cursor = page.nextCursor;
      pages++;
    } while (cursor !== null && pages < 100);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.length).toBe(await count(`select 1 from umbrella.products`));

    const bad = await t.call('GET', '/v1/admin/products?cursor=garbage', { token: sa });
    expect(bad.statusCode).toBe(400);
    const tooBig = await t.call('GET', '/v1/admin/products?limit=1000', { token: sa });
    expect(tooBig.statusCode).toBe(400);
  });
});

describe('1-form organization onboarding', () => {
  it('creates the whole hierarchy atomically with encrypted PII and a hashed one-time invite', async () => {
    const product = await createProduct(admin);
    const key = newKey();
    const body = onboardBody(product);
    const res = await t.call('POST', '/v1/admin/organizations', { token: sa, key, body });
    expect(res.statusCode).toBe(201);
    const out = res.json<OnboardResult>();
    expect(out.ownerInvite.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(out.subscriptions).toHaveLength(1);
    expect(out.subscriptions[0]).toMatchObject({
      productKey: product.productKey,
      state: 'active',
      version: 1,
    });

    const cust = await admin.query<{ billing_email_ciphertext: Buffer }>(
      `select billing_email_ciphertext from umbrella.customers where customer_id = $1`,
      [out.customerId],
    );
    const blob = cust.rows[0]!.billing_email_ciphertext;
    expect(blob.toString('latin1').toLowerCase()).not.toContain('acme.example');
    expect(await decryptField(t.secrets, blob, billingEmailAad(out.customerId))).toBe(
      'Billing@Acme.example',
    );
    await expect(
      decryptField(t.secrets, blob, billingEmailAad(out.organizationId)),
    ).rejects.toThrow();

    const invite = await admin.query<{
      token_hash: Buffer;
      grants_owner: boolean;
      expires_at: Date;
      created_at: Date;
    }>(
      `select token_hash, grants_owner, expires_at, created_at from umbrella.invites where invite_id = $1`,
      [out.ownerInvite.inviteId],
    );
    const inv = invite.rows[0]!;
    expect(inv.token_hash.equals(sha(out.ownerInvite.token ?? ''))).toBe(true);
    expect(inv.grants_owner).toBe(true);
    expect(inv.expires_at.getTime() - inv.created_at.getTime()).toBe(7 * 86_400_000);

    const stored = await admin.query<{ body: string }>(
      `select response_body::text as body from umbrella.idempotency_records where idempotency_key = $1`,
      [key],
    );
    expect(stored.rows[0]!.body).not.toContain(out.ownerInvite.token);
    expect(stored.rows[0]!.body.toLowerCase()).not.toContain('acme.example');

    expect(
      await count(
        `select 1 from umbrella.branches where organization_id = $1 and branch_key = 'main'`,
        [out.organizationId],
      ),
    ).toBe(1);
    expect(
      await count(
        `select 1 from umbrella.subscription_history where organization_id = $1 and from_state is null`,
        [out.organizationId],
      ),
    ).toBe(1);
    const events = await admin.query<{ event_type: string; payload: string }>(
      `select event_type, payload::text from umbrella.outbox_events where aggregate_id = any($1::uuid[]) order by event_type`,
      [[out.organizationId, out.subscriptions[0]!.subscriptionId]],
    );
    expect(events.rows.map((e) => e.event_type)).toEqual([
      'organization.onboarded.v1',
      'subscription.state_changed.v1',
    ]);
    for (const e of events.rows) expect(e.payload.toLowerCase()).not.toContain('acme.example');
    expect(
      await count(`select 1 from umbrella.audit_events where organization_id = $1`, [
        out.organizationId,
      ]),
    ).toBe(3);

    const replay = await t.call('POST', '/v1/admin/organizations', { token: sa, key, body });
    expect(replay.statusCode).toBe(201);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.json()).toMatchObject({
      organizationId: out.organizationId,
      ownerInvite: { token: null },
    });
  });

  it('starts trials with a plan-derived trial end', async () => {
    const product = await createProduct(admin);
    const body = onboardBody(undefined, {
      subscriptions: [{ productKey: product.productKey, planKey: 'standard', startAs: 'trial' }],
    });
    const res = await t.call('POST', '/v1/admin/organizations', { token: bo, key: newKey(), body });
    expect(res.statusCode).toBe(201);
    const sub = res.json<OnboardResult>().subscriptions[0]!;
    expect(sub.state).toBe('trial');
    expect(new Date(sub.trialEndsAt ?? 0).getTime() - new Date(sub.changedAt).getTime()).toBe(
      14 * 86_400_000,
    );
  });

  it('concurrent duplicates with one key create exactly one organization', async () => {
    const key = newKey();
    const body = onboardBody();
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        t.call('POST', '/v1/admin/organizations', { token: sa, key, body }),
      ),
    );
    expect(results.map((r) => r.statusCode)).toEqual(Array(6).fill(201));
    const ids = new Set(results.map((r) => r.json().organizationId as string));
    expect(ids.size).toBe(1);
    expect(
      await count(`select 1 from umbrella.organizations where org_key = $1`, [
        body.organization.orgKey,
      ]),
    ).toBe(1);
    expect(results.filter((r) => r.json().ownerInvite.token !== null)).toHaveLength(1);
  });

  it('rolls back everything on failure: duplicate keys and unknown products leave no partial rows', async () => {
    const before = await count(`select 1 from umbrella.customers`);
    const body = onboardBody();
    expect(
      (await t.call('POST', '/v1/admin/organizations', { token: sa, key: newKey(), body }))
        .statusCode,
    ).toBe(201);
    const dup = await t.call('POST', '/v1/admin/organizations', { token: sa, key: newKey(), body });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error.code).toBe('CONFLICT');

    const unknown = await t.call('POST', '/v1/admin/organizations', {
      token: sa,
      key: newKey(),
      body: onboardBody(undefined, {
        subscriptions: [{ productKey: 'no-such-product', planKey: 'standard', startAs: 'trial' }],
      }),
    });
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json().error.details).toMatchObject({ productKey: 'no-such-product' });
    expect(await count(`select 1 from umbrella.customers`)).toBe(before + 1);
  });

  it('validates input strictly (unknown keys, emails, time zones, duplicate products)', async () => {
    const product = await createProduct(admin);
    const bad = [
      { ...onboardBody(), extra: true },
      onboardBody(undefined, { owner: { email: 'not-an-email' } }),
      onboardBody(undefined, {
        organization: { orgKey: uniq('o'), displayName: 'Org', timezone: 'Mars/Olympus' },
      }),
      onboardBody(undefined, {
        subscriptions: [
          { productKey: product.productKey, planKey: 'standard' },
          { productKey: product.productKey, planKey: 'standard' },
        ],
      }),
    ];
    for (const body of bad) {
      const res = await t.call('POST', '/v1/admin/organizations', {
        token: sa,
        key: newKey(),
        body,
      });
      expect(res.statusCode).toBe(400);
      expect(JSON.stringify(res.json())).not.toContain('not-an-email');
    }
    const forbidden = await t.call('POST', '/v1/admin/organizations', {
      token: await t.token(supportOps),
      key: newKey(),
      body: onboardBody(),
    });
    expect(forbidden.statusCode).toBe(403);
  });

  it('lists organizations (keyset) and returns detail with subscriptions', async () => {
    const product = await createProduct(admin);
    const res = await t.call('POST', '/v1/admin/organizations', {
      token: sa,
      key: newKey(),
      body: onboardBody(product),
    });
    const orgId = res.json().organizationId as string;
    const detail = await t.call('GET', `/v1/admin/organizations/${orgId}`, {
      token: await t.token(auditor),
    });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({
      organizationId: orgId,
      customerDisplayName: 'Acme Health',
    });
    expect(detail.json().subscriptions).toHaveLength(1);
    expect(JSON.stringify(detail.json()).toLowerCase()).not.toContain('acme.example');
    const page = await t.call('GET', '/v1/admin/organizations?limit=1', { token: sa });
    expect(page.json().items).toHaveLength(1);
    expect(page.json().nextCursor).toEqual(expect.any(String));
    expect(
      (await t.call('GET', `/v1/admin/organizations/${crypto.randomUUID()}`, { token: sa }))
        .statusCode,
    ).toBe(404);
  });
});

describe('single-toggle subscription state machine', () => {
  async function onboarded(startAs: 'trial' | 'active' = 'active') {
    const product = await createProduct(admin);
    const res = await t.call('POST', '/v1/admin/organizations', {
      token: sa,
      key: newKey(),
      body: onboardBody(undefined, {
        subscriptions: [{ productKey: product.productKey, planKey: 'standard', startAs }],
      }),
    });
    const orgId = res.json().organizationId as string;
    return {
      orgId,
      ...product,
      url: `/v1/admin/organizations/${orgId}/subscriptions/${product.productKey}`,
    };
  }
  const toggle = (url: string, token: string, body: Record<string, unknown>, key = newKey()) =>
    t.call('PATCH', `${url}/state`, {
      token,
      key,
      body: { reasonCode: 'TEST_CHANGE', reasonCategory: 'commercial', ...body },
    });

  it('changes state atomically: subscription, history, audit and outbox in one transaction', async () => {
    const s = await onboarded();
    const res = await toggle(s.url, sa, { targetState: 'read_only', expectedVersion: 1 });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      previousState: 'active',
      state: 'read_only',
      version: 2,
      propagation: 'pending',
    });

    const row = await admin.query<{ state: string; version: string; read_only_until: Date | null }>(
      `select state, version, read_only_until from umbrella.subscriptions where organization_id = $1`,
      [s.orgId],
    );
    expect(row.rows[0]).toMatchObject({ state: 'read_only', version: '2' });
    expect(row.rows[0]!.read_only_until).not.toBeNull();
    expect(
      await count(
        `select 1 from umbrella.subscription_history where organization_id = $1 and to_version = 2 and from_state = 'active'`,
        [s.orgId],
      ),
    ).toBe(1);
    const evt = await admin.query<{ payload: { toState: string; version: number } }>(
      `select payload from umbrella.outbox_events where event_type = 'subscription.state_changed.v1' and aggregate_version = 2 and payload->>'organizationId' = $1`,
      [s.orgId],
    );
    expect(evt.rows[0]!.payload).toMatchObject({ toState: 'read_only', version: 2 });
    expect(
      await count(
        `select 1 from umbrella.audit_events where organization_id = $1 and action_key = 'subscription.state_changed'`,
        [s.orgId],
      ),
    ).toBe(1);
  });

  it('parallel toggles with the same expectedVersion: exactly one 200, the rest 409 VERSION_CONFLICT', async () => {
    const s = await onboarded();
    const results = await Promise.all(
      [
        'read_only',
        'suspended',
        'grace_period',
        'read_only',
        'suspended',
        'grace_period',
        'read_only',
        'suspended',
      ].map((toState) => toggle(s.url, sa, { targetState: toState, expectedVersion: 1 })),
    );
    const codes = results.map((r) => r.statusCode).sort();
    expect(codes.filter((c) => c === 200)).toHaveLength(1);
    expect(codes.filter((c) => c === 409)).toHaveLength(results.length - 1);
    for (const r of results.filter((x) => x.statusCode === 409)) {
      expect(r.json().error).toMatchObject({
        code: 'VERSION_CONFLICT',
        details: { currentVersion: 2 },
      });
    }
    expect(
      await count(`select 1 from umbrella.subscription_history where organization_id = $1`, [
        s.orgId,
      ]),
    ).toBe(2);
    expect(
      await count(
        `select 1 from umbrella.outbox_events where event_type = 'subscription.state_changed.v1' and payload->>'organizationId' = $1`,
        [s.orgId],
      ),
    ).toBe(2);
  });

  it('replays an idempotent toggle without a second transition', async () => {
    const s = await onboarded();
    const key = newKey();
    const first = await toggle(s.url, sa, { targetState: 'grace_period', expectedVersion: 1 }, key);
    const again = await toggle(s.url, sa, { targetState: 'grace_period', expectedVersion: 1 }, key);
    expect(first.statusCode).toBe(200);
    expect(again.statusCode).toBe(200);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.json()).toEqual(first.json());
    expect(
      await count(`select 1 from umbrella.subscription_history where organization_id = $1`, [
        s.orgId,
      ]),
    ).toBe(2);
  });

  it('rejects invalid transitions and routes purge to the two-person workflow', async () => {
    const s = await onboarded();
    const same = await toggle(s.url, sa, { targetState: 'active', expectedVersion: 1 });
    expect(same.json().error).toMatchObject({
      code: 'INVALID_TRANSITION',
      details: { reason: 'SAME_STATE' },
    });
    const toTrial = await toggle(s.url, sa, { targetState: 'trial', expectedVersion: 1 });
    expect(toTrial.statusCode).toBe(409);

    expect(
      (await toggle(s.url, sa, { targetState: 'deactivated', expectedVersion: 1 })).statusCode,
    ).toBe(200);
    const purge = await toggle(s.url, sa, { targetState: 'archived_deleted', expectedVersion: 2 });
    expect(purge.json().error).toMatchObject({
      code: 'INVALID_TRANSITION',
      details: { reason: 'PURGE_WORKFLOW_REQUIRED' },
    });

    const hold = await t.call('PATCH', `${s.url}/legal-hold`, {
      token: sa,
      key: newKey(),
      body: { enabled: true, reason: 'Litigation ref L-42', expectedVersion: 2 },
    });
    expect(hold.statusCode).toBe(200);
    expect(hold.json()).toMatchObject({ legalHold: true, version: 3 });
    const blocked = await toggle(s.url, sa, {
      targetState: 'archived_deleted',
      expectedVersion: 3,
    });
    expect(blocked.json().error.code).toBe('LEGAL_HOLD_ACTIVE');
    expect(
      await count(
        `select 1 from umbrella.legal_hold_history lh join umbrella.subscriptions s using (subscription_id) where s.organization_id = $1`,
        [s.orgId],
      ),
    ).toBe(1);

    const holdByOps = await t.call('PATCH', `${s.url}/legal-hold`, {
      token: bo,
      key: newKey(),
      body: { enabled: false, reason: 'release', expectedVersion: 3 },
    });
    expect(holdByOps.statusCode).toBe(403);
  });

  it('billing_ops: commercial only, cannot deactivate, cannot lift a security suspension', async () => {
    const s = await onboarded();
    const sec = await toggle(s.url, bo, {
      targetState: 'suspended',
      expectedVersion: 1,
      reasonCategory: 'security',
    });
    expect(sec.json().error).toMatchObject({
      code: 'FORBIDDEN',
      details: { reason: 'BILLING_OPS_COMMERCIAL_ONLY' },
    });
    const deact = await toggle(s.url, bo, { targetState: 'deactivated', expectedVersion: 1 });
    expect(deact.json().error.details.reason).toBe('DEACTIVATION_REQUIRES_SUPER_ADMIN');

    expect(
      (
        await toggle(s.url, sa, {
          targetState: 'suspended',
          expectedVersion: 1,
          reasonCategory: 'security',
          reasonCode: 'FRAUD_REVIEW',
        })
      ).statusCode,
    ).toBe(200);
    const lift = await toggle(s.url, bo, { targetState: 'active', expectedVersion: 2 });
    expect(lift.json().error.details.reason).toBe('PROTECTED_SUSPENSION');
    expect(
      (
        await toggle(s.url, sa, {
          targetState: 'active',
          expectedVersion: 2,
          reasonCategory: 'security',
        })
      ).statusCode,
    ).toBe(200);

    const forbidden = await toggle(s.url, await t.token(auditor), {
      targetState: 'read_only',
      expectedVersion: 3,
    });
    expect(forbidden.statusCode).toBe(403);
  });

  it('paginates history newest-first and 404s unknown subscriptions', async () => {
    const s = await onboarded();
    let v = 1;
    for (const toState of ['read_only', 'active', 'grace_period', 'active']) {
      expect(
        (await toggle(s.url, sa, { targetState: toState, expectedVersion: v })).statusCode,
      ).toBe(200);
      v++;
    }
    const p1 = await t.call('GET', `${s.url}/history?limit=3`, { token: sa });
    const page1 = p1.json<{ items: { toVersion: number }[]; nextCursor: string }>();
    expect(page1.items.map((i) => i.toVersion)).toEqual([5, 4, 3]);
    const p2 = await t.call(
      'GET',
      `${s.url}/history?limit=3&cursor=${encodeURIComponent(page1.nextCursor)}`,
      { token: sa },
    );
    expect(p2.json()).toMatchObject({
      items: [{ toVersion: 2 }, { toVersion: 1 }],
      nextCursor: null,
    });

    const unknown = await toggle(
      `/v1/admin/organizations/${crypto.randomUUID()}/subscriptions/${s.productKey}`,
      sa,
      { targetState: 'read_only', expectedVersion: 1 },
    );
    expect(unknown.statusCode).toBe(404);
  });

  it('adds a product to an existing organization once', async () => {
    const s = await onboarded();
    const extra = await createProduct(admin);
    const url = `/v1/admin/organizations/${s.orgId}/subscriptions`;
    const body = { productKey: extra.productKey, planKey: 'standard', startAs: 'trial' };
    const ok = await t.call('POST', url, { token: bo, key: newKey(), body });
    expect(ok.statusCode).toBe(201);
    const dup = await t.call('POST', url, { token: bo, key: newKey(), body });
    expect(dup.statusCode).toBe(409);
    const noOrg = await t.call(
      'POST',
      `/v1/admin/organizations/${crypto.randomUUID()}/subscriptions`,
      { token: bo, key: newKey(), body },
    );
    expect(noOrg.statusCode).toBe(404);
  });
});

describe('quota counters', () => {
  it('never overshoots under contention (120 parallel units against a limit of 100)', async () => {
    const product = await createProduct(admin);
    const res = await t.call('POST', '/v1/admin/organizations', {
      token: sa,
      key: newKey(),
      body: onboardBody(product),
    });
    const organizationId = res.json().organizationId as string;
    const db = tdb.db('umbrella_control_svc', 10);
    const results = await Promise.allSettled(
      Array.from({ length: 120 }, () =>
        consumeQuota(db, {
          organizationId,
          productKey: product.productKey,
          quotaKey: 'api_calls',
          amount: 1n,
        }),
      ),
    );
    const ok = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(ok).toHaveLength(100);
    expect(rejected).toHaveLength(20);
    for (const r of rejected) expect((r.reason as { code: string }).code).toBe('QUOTA_EXCEEDED');
    const counter = await admin.query<{ used: string }>(
      `select used::text from umbrella.organization_quota_counters where organization_id = $1`,
      [organizationId],
    );
    expect(counter.rows[0]!.used).toBe('100');

    await expect(
      consumeQuota(db, {
        organizationId,
        productKey: product.productKey,
        quotaKey: 'not_in_plan',
        amount: 1n,
      }),
    ).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });
    await admin.query(
      `update umbrella.subscriptions set state = 'read_only' where organization_id = $1`,
      [organizationId],
    );
    await expect(
      consumeQuota(db, {
        organizationId,
        productKey: product.productKey,
        quotaKey: 'api_calls',
        amount: 1n,
      }),
    ).rejects.toMatchObject({ code: 'PRODUCT_READ_ONLY' });
  });
});

describe('audit trail', () => {
  it('auditors page through audit events newest-first, filtered by organization', async () => {
    const product = await createProduct(admin);
    const res = await t.call('POST', '/v1/admin/organizations', {
      token: sa,
      key: newKey(),
      body: onboardBody(product),
    });
    const orgId = res.json().organizationId as string;
    const token = await t.token(auditor);
    const p1 = await t.call('GET', `/v1/admin/audit-events?organizationId=${orgId}&limit=2`, {
      token,
    });
    expect(p1.statusCode).toBe(200);
    const page1 = p1.json<{
      items: { organizationId: string; actionKey: string }[];
      nextCursor: string;
    }>();
    expect(page1.items).toHaveLength(2);
    const p2 = await t.call(
      'GET',
      `/v1/admin/audit-events?organizationId=${orgId}&limit=2&cursor=${encodeURIComponent(page1.nextCursor)}`,
      { token },
    );
    const all = [...page1.items, ...p2.json<{ items: typeof page1.items }>().items];
    expect(all.map((i) => i.actionKey).sort()).toEqual([
      'invite.created',
      'organization.onboarded',
      'subscription.created',
    ]);
    expect(all.every((i) => i.organizationId === orgId)).toBe(true);
  });
});
