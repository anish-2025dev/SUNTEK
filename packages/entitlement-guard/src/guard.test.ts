import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { LEASE_TYPE, type EntitlementLeaseClaims } from '@suntek/contracts';
import { JwtVerifier, LocalEs256Signer, buildJwks } from '@suntek/key-signer';
import { entitlementHook } from './fastify.js';
import { EntitlementGuard, type LeaseCache, type LeaseSource } from './guard.js';

const PRODUCT = 'suntek-hrs';
const ISS = 'urn:suntek:umbrella';
const ORG = '8f3c0000-0000-4000-8000-000000000001';
const signer = (await LocalEs256Signer.generate('lease-1')).signer;
const verifier = new JwtVerifier(await buildJwks([signer]));

function claims(
  access: EntitlementLeaseClaims['access'],
  extra: Partial<EntitlementLeaseClaims> = {},
) {
  return {
    org_id: ORG,
    product_key: PRODUCT,
    state: access === 'full' ? 'active' : access === 'read' ? 'read_only' : 'suspended',
    access,
    plan_key: 'free',
    modules: [],
    quotas: {},
    sub_version: '1',
    legal_hold: false,
    maintenance: false,
    org_active: true,
    agreement_pending: false,
    ...extra,
  } satisfies EntitlementLeaseClaims;
}

class FakeSource implements LeaseSource {
  calls = 0;
  down = false;
  next: () => Promise<string> = () => this.sign(claims('full'));
  sign(c: Record<string, unknown>, opts: { audience?: string; subject?: string } = {}) {
    return signer.sign(c, {
      issuer: ISS,
      audience: opts.audience ?? PRODUCT,
      subject: opts.subject ?? ORG,
      ttlSeconds: 300,
      jwtId: randomUUID(),
      type: LEASE_TYPE,
    });
  }
  async fetchLease(): Promise<string> {
    this.calls += 1;
    if (this.down) throw new Error('ECONNREFUSED');
    return this.next();
  }
}

class MemoryCache implements LeaseCache {
  readonly store = new Map<string, string>();
  down = false;
  get(k: string) {
    return this.down
      ? Promise.reject(new Error('down'))
      : Promise.resolve(this.store.get(k) ?? null);
  }
  set(k: string, v: string) {
    if (this.down) return Promise.reject(new Error('down'));
    this.store.set(k, v);
    return Promise.resolve();
  }
  del(k: string) {
    if (this.down) return Promise.reject(new Error('down'));
    this.store.delete(k);
    return Promise.resolve();
  }
}

let clock: number;
let source: FakeSource;
let l2: MemoryCache;
const guard = (extra: Partial<ConstructorParameters<typeof EntitlementGuard>[0]> = {}) =>
  new EntitlementGuard({
    productKey: PRODUCT,
    source,
    verifier,
    leaseIssuer: ISS,
    l2,
    now: () => clock,
    failureCooldownMs: 0,
    ...extra,
  });

beforeEach(() => {
  clock = Date.now();
  source = new FakeSource();
  l2 = new MemoryCache();
});

describe('entitlement guard', () => {
  it('serves from L1 for 15 s, then refreshes (single-flight under concurrency)', async () => {
    const g = guard();
    const results = await Promise.all(Array.from({ length: 20 }, () => g.check(ORG, 'high')));
    expect(results.every((r) => r.allowed)).toBe(true);
    expect(source.calls).toBe(1);
    clock += 10_000;
    await g.check(ORG, 'high');
    expect(source.calls).toBe(1);
    clock += 6_000; // L1 expired; the shared L2 copy is still fresh (≤ 30 s)
    await g.check(ORG, 'high');
    expect(source.calls).toBe(1);
    clock += 15_000;
    await g.check(ORG, 'high');
    expect(source.calls).toBe(2);
  });

  it('shares fresh leases through L2 between replicas', async () => {
    await guard().check(ORG, 'read');
    const other = guard();
    expect((await other.check(ORG, 'high')).allowed).toBe(true);
    expect(source.calls).toBe(1);
  });

  it('applies a fresh suspension immediately after invalidation by a stream event', async () => {
    const g = guard();
    expect((await g.check(ORG, 'high')).allowed).toBe(true);
    source.next = () => source.sign(claims('none'));
    const handled = await g.handleEvent({
      type: 'subscription.state_changed.v1',
      payload: JSON.stringify({ organizationId: ORG, productKey: PRODUCT, toState: 'suspended' }),
    });
    expect(handled).toBe(true);
    expect(await g.check(ORG, 'read')).toMatchObject({ allowed: false, code: 'PRODUCT_SUSPENDED' });
    expect(
      await g.handleEvent({
        type: 'subscription.state_changed.v1',
        payload: JSON.stringify({ organizationId: ORG, productKey: 'other' }),
      }),
    ).toBe(false);
    expect(await g.handleEvent({ type: 'identity.sessions_revoked.v1', payload: '{}' })).toBe(
      false,
    );
    expect(await g.handleEvent({ type: 'subscription.x', payload: 'not json' })).toBe(false);
  });

  it('product-wide events make every cached snapshot stale', async () => {
    const g = guard();
    await g.check(ORG, 'read');
    expect(
      await g.handleEvent({
        type: 'product.status_changed.v1',
        payload: JSON.stringify({ productKey: PRODUCT }),
      }),
    ).toBe(true);
    await g.check(ORG, 'read');
    expect(source.calls).toBe(2);
  });

  it('maps restrictions to specific codes: maintenance 503 + Retry-After, agreement, org suspension', async () => {
    source.next = () => source.sign(claims('read', { state: 'active', maintenance: true }));
    const g = guard();
    expect((await g.check(ORG, 'read')).allowed).toBe(true);
    await expect(g.enforce(ORG, 'low')).rejects.toMatchObject({
      code: 'MAINTENANCE_MODE',
      status: 503,
      retryAfterSeconds: 300,
    });
    source.next = () => source.sign(claims('read', { state: 'active', agreement_pending: true }));
    await g.handleEvent({
      type: 'agreement.published.v1',
      payload: JSON.stringify({ productKey: PRODUCT }),
    });
    expect(await g.check(ORG, 'high')).toMatchObject({ allowed: false, code: 'AGREEMENT_PENDING' });
    expect((await g.check(ORG, 'read')).allowed).toBe(true);
    source.next = () => source.sign(claims('none', { state: 'active', org_active: false }));
    // Organization events carry no product key and still reach every product's guard.
    expect(
      await g.handleEvent({
        type: 'organization.status_changed.v1',
        payload: JSON.stringify({ organizationId: ORG, toStatus: 'suspended' }),
      }),
    ).toBe(true);
    expect(await g.check(ORG, 'read')).toMatchObject({
      allowed: false,
      code: 'ORGANIZATION_SUSPENDED',
    });
  });

  it('access decides, restriction flags only pick the error code', async () => {
    // Issuers cap access themselves; the guard trusts `access` and uses flags only for the code.
    source.next = () => source.sign(claims('full', { maintenance: true }));
    expect((await guard().check(ORG, 'high')).allowed).toBe(true);
    source.next = () => source.sign(claims('none', { maintenance: true }));
    expect(await guard({ l2: new MemoryCache() }).check(ORG, 'read')).toMatchObject({
      allowed: false,
      code: 'PRODUCT_SUSPENDED',
    });
  });

  it('Umbrella unreachable: grace for read/low, high fails closed, read-only lock after 24 h', async () => {
    const g = guard();
    await g.check(ORG, 'read');
    source.down = true;
    clock += 60_000;
    expect(await g.check(ORG, 'read')).toEqual({ allowed: true, mode: 'grace' });
    expect(await g.check(ORG, 'low')).toEqual({ allowed: true, mode: 'grace' });
    expect(await g.check(ORG, 'high')).toMatchObject({
      allowed: false,
      code: 'ENTITLEMENT_UNAVAILABLE',
    });
    clock += 24 * 60 * 60 * 1000;
    expect(await g.check(ORG, 'read')).toEqual({ allowed: true, mode: 'locked' });
    expect(await g.check(ORG, 'low')).toMatchObject({ allowed: false, mode: 'locked' });
  });

  it('a restarted replica recovers the last state from L2 within the grace', async () => {
    await guard().check(ORG, 'read');
    source.down = true;
    clock += 60 * 60 * 1000; // lease itself (5 min) has expired; the grace still applies
    const restarted = guard();
    expect(await restarted.check(ORG, 'low')).toEqual({ allowed: true, mode: 'grace' });
    expect(await restarted.check(ORG, 'high')).toMatchObject({ allowed: false });
  });

  it('fails closed with no lease, and when both Umbrella and Valkey are down', async () => {
    source.down = true;
    l2.down = true;
    for (const r of ['read', 'low', 'high'] as const) {
      expect(await guard().check(ORG, r)).toMatchObject({ allowed: false, mode: 'unavailable' });
    }
  });

  it('works without L2 (Valkey down) as long as Umbrella answers', async () => {
    l2.down = true;
    expect((await guard().check(ORG, 'high')).allowed).toBe(true);
  });

  it('rejects leases for another organization, product, issuer or type, and forged signatures', async () => {
    const other = (await LocalEs256Signer.generate('evil')).signer;
    const bad: (() => Promise<string>)[] = [
      () => source.sign(claims('full', { org_id: '8f3c0000-0000-4000-8000-000000000002' })),
      () => source.sign(claims('full'), { audience: 'healthos' }),
      () => source.sign(claims('full'), { subject: '8f3c0000-0000-4000-8000-000000000002' }),
      () =>
        signer.sign(claims('full'), {
          issuer: 'x',
          audience: PRODUCT,
          subject: ORG,
          ttlSeconds: 60,
          jwtId: 'j',
          type: LEASE_TYPE,
        }),
      () =>
        signer.sign(claims('full'), {
          issuer: ISS,
          audience: PRODUCT,
          subject: ORG,
          ttlSeconds: 60,
          jwtId: 'j',
        }),
      () =>
        other.sign(claims('full'), {
          issuer: ISS,
          audience: PRODUCT,
          subject: ORG,
          ttlSeconds: 60,
          jwtId: 'j',
          type: LEASE_TYPE,
        }),
      () => source.sign({ ...claims('full'), access: 'admin' }),
    ];
    for (const next of bad) {
      source.next = next;
      expect(await guard().check(ORG, 'read')).toMatchObject({
        allowed: false,
        mode: 'unavailable',
      });
    }
  });

  it('allows purge only when Umbrella confirms no legal hold', async () => {
    expect(await guard().purgeAllowed(ORG)).toBe(true);
    source.next = () => source.sign(claims('full', { legal_hold: true }));
    expect(await guard().purgeAllowed(ORG)).toBe(false);
    source.down = true;
    expect(await guard().purgeAllowed(ORG)).toBe(false);
  });

  it('backs off Umbrella for the cooldown after a failure', async () => {
    source.down = true;
    const g = guard({ failureCooldownMs: 2_000 });
    await g.check(ORG, 'read');
    await g.check(ORG, 'read');
    expect(source.calls).toBe(1);
    clock += 2_001;
    await g.check(ORG, 'read');
    expect(source.calls).toBe(2);
  });

  it('fastify hook classifies risk and throws the standard error', async () => {
    source.next = () => source.sign(claims('read'));
    const hook = entitlementHook(guard(), () => ORG);
    await expect(hook({ method: 'GET', routeOptions: { config: {} } })).resolves.toBeUndefined();
    await expect(
      hook({ method: 'POST', routeOptions: { config: { risk: 'low' } } }),
    ).rejects.toMatchObject({
      code: 'PRODUCT_READ_ONLY',
      productKey: PRODUCT,
    });
    const noOrg = entitlementHook(guard(), () => null);
    await expect(noOrg({ method: 'GET', routeOptions: { config: {} } })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });
});
