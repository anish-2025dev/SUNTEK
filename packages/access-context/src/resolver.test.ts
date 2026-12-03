import { describe, expect, it } from 'vitest';
import { AppError, type AccessContext, type AccessResolveRequest } from '@suntek/contracts';
import { accessHook, requirePermission, riskOf } from './hook.js';
import { HttpAccessSource } from './http-source.js';
import {
  AccessRefusedError,
  AccessResolver,
  type AccessCache,
  type AccessPrincipal,
  type AccessSource,
} from './resolver.js';
import { LocalEs256Signer } from '@suntek/key-signer';

const peerSigner = (await LocalEs256Signer.generate('peer-1')).signer;
const ORG = '0195d3a0-0000-7000-8000-000000000001';
const BRANCH = '0195d3a0-0000-7000-8000-00000000000a';
const principal: AccessPrincipal = {
  organizationId: ORG,
  subject: 'subject_abcdefghijklmnop',
  sid: '0195d3a0-0000-7000-8000-000000000099',
  membershipVersion: 3,
};
const ctxFor = (r: AccessResolveRequest, keys = ['employees.read']): AccessContext => ({
  organizationId: r.organizationId,
  membershipId: '0195d3a0-0000-7000-8000-000000000002',
  membershipVersion: r.membershipVersion,
  isOwner: false,
  isAdmin: false,
  catalogId: null,
  roles: [{ key: 'hr_manager', branchId: null }],
  permissions: keys.map((key) => ({ key, branchIds: null })),
});

class FakeSource implements AccessSource {
  calls = 0;
  mode: 'ok' | 'down' | AccessRefusedError = 'ok';
  keys = ['employees.read'];
  gate: Promise<void> | null = null;
  async resolve(r: AccessResolveRequest): Promise<AccessContext> {
    this.calls += 1;
    if (this.gate) await this.gate;
    if (this.mode === 'down') throw new Error('ECONNREFUSED');
    if (this.mode instanceof AccessRefusedError) throw this.mode;
    return ctxFor(r, this.keys);
  }
}

class MapCache implements AccessCache {
  m = new Map<string, string>();
  get(k: string) {
    return Promise.resolve(this.m.get(k) ?? null);
  }
  set(k: string, v: string) {
    this.m.set(k, v);
    return Promise.resolve();
  }
  del(k: string) {
    this.m.delete(k);
    return Promise.resolve();
  }
}

function setup(l2?: AccessCache) {
  let t = 1_000_000;
  const source = new FakeSource();
  const resolver = new AccessResolver({
    productKey: 'suntek-hrs',
    source,
    l2,
    now: () => t,
    failureCooldownMs: 0,
  });
  return { source, resolver, advance: (ms: number) => (t += ms) };
}

const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return e instanceof AppError ? e.code : String(e);
  }
};

describe('AccessResolver', () => {
  it('serves fresh entries from memory and refetches after the fresh window', async () => {
    const { source, resolver, advance } = setup();
    await resolver.resolve(principal, 'read');
    await resolver.resolve(principal, 'high');
    expect(source.calls).toBe(1);
    advance(61_000);
    await resolver.resolve(principal, 'read');
    expect(source.calls).toBe(2);
  });

  it('never serves another membership version from cache', async () => {
    const { source, resolver } = setup();
    await resolver.resolve(principal, 'read');
    const ctx = await resolver.resolve({ ...principal, membershipVersion: 4 }, 'read');
    expect(ctx.membershipVersion).toBe(4);
    expect(source.calls).toBe(2);
  });

  it('coalesces concurrent misses into one Umbrella call', async () => {
    const { source, resolver } = setup();
    let open!: () => void;
    source.gate = new Promise((r) => (open = r));
    const all = Promise.all([1, 2, 3, 4, 5].map(() => resolver.resolve(principal, 'read')));
    open();
    expect((await all).length).toBe(5);
    expect(source.calls).toBe(1);
  });

  it('graces reads and low-risk writes for 24 h but fails high-risk closed during an outage', async () => {
    const { source, resolver, advance } = setup();
    await resolver.resolve(principal, 'read');
    source.mode = 'down';
    advance(2 * 60 * 60 * 1000);
    expect(await codeOf(resolver.resolve(principal, 'read'))).toBe('ok');
    expect(await codeOf(resolver.resolve(principal, 'low'))).toBe('ok');
    expect(await codeOf(resolver.resolve(principal, 'high'))).toBe('DEPENDENCY_UNAVAILABLE');
    advance(23 * 60 * 60 * 1000);
    expect(await codeOf(resolver.resolve(principal, 'read'))).toBe('DEPENDENCY_UNAVAILABLE');
  });

  it('fails closed with no prior answer', async () => {
    const { source, resolver } = setup();
    source.mode = 'down';
    expect(await codeOf(resolver.resolve(principal, 'read'))).toBe('DEPENDENCY_UNAVAILABLE');
  });

  it('maps refusals to errors, drops cached entries and never graces them', async () => {
    const l2 = new MapCache();
    const { source, resolver, advance } = setup(l2);
    await resolver.resolve(principal, 'read');
    expect(l2.m.size).toBe(1);
    advance(61_000);
    source.mode = new AccessRefusedError('organization_suspended');
    expect(await codeOf(resolver.resolve(principal, 'read'))).toBe('ORGANIZATION_SUSPENDED');
    expect(l2.m.size).toBe(0);
    source.mode = new AccessRefusedError('membership_changed', 4);
    expect(await codeOf(resolver.resolve(principal, 'read'))).toBe('UNAUTHORIZED');
    source.mode = new AccessRefusedError('unauthorized');
    expect(await codeOf(resolver.resolve(principal, 'read'))).toBe('UNAUTHORIZED');
  });

  it('shares answers across replicas through L2 and ignores corrupt or foreign L2 entries', async () => {
    const l2 = new MapCache();
    const a = setup(l2);
    await a.resolver.resolve(principal, 'read');
    const b = setup(l2);
    await b.resolver.resolve(principal, 'read');
    expect(b.source.calls).toBe(0);
    const key = AccessResolver.keyOf(principal);
    l2.m.set(key, '{not json');
    const c = setup(l2);
    await c.resolver.resolve(principal, 'read');
    expect(c.source.calls).toBe(1);
    // An entry for another org under this key (tampering) is never served.
    l2.m.set(
      key,
      JSON.stringify({
        ctx: ctxFor({ ...principal, organizationId: BRANCH }),
        fetchedAt: 1_000_000,
      }),
    );
    const d = setup(l2);
    await d.resolver.resolve(principal, 'read');
    expect(d.source.calls).toBe(1);
  });

  it('treats a down L2 (Valkey) as a miss: fresh answers still flow, grace still uses L1', async () => {
    const down: AccessCache = {
      get: () => Promise.reject(new Error('ECONNREFUSED')),
      set: () => Promise.reject(new Error('ECONNREFUSED')),
      del: () => Promise.reject(new Error('ECONNREFUSED')),
    };
    const { source, resolver, advance } = setup(down);
    expect((await resolver.resolve(principal, 'high')).membershipVersion).toBe(3);
    source.mode = 'down';
    advance(61_000);
    expect(await codeOf(resolver.resolve(principal, 'read'))).toBe('ok');
    expect(await codeOf(resolver.resolve(principal, 'high'))).toBe('DEPENDENCY_UNAVAILABLE');
    source.mode = new AccessRefusedError('unauthorized');
    expect(await codeOf(resolver.resolve(principal, 'read'))).toBe('UNAUTHORIZED');
  });

  it('invalidates everything when this product activates a new catalog', async () => {
    const l2 = new MapCache();
    const { source, resolver } = setup(l2);
    await resolver.resolve(principal, 'read');
    const event = (productKey: string) => ({
      type: 'product.access_catalog_activated.v1',
      payload: JSON.stringify({ productKey }),
    });
    expect(resolver.handleEvent(event('suntek-healthos'))).toBe(false);
    expect(resolver.handleEvent({ type: 'organization.member_changed.v1', payload: '{}' })).toBe(
      false,
    );
    expect(
      resolver.handleEvent({ type: 'product.access_catalog_activated.v1', payload: '{' }),
    ).toBe(false);
    await resolver.resolve(principal, 'read');
    expect(source.calls).toBe(1);
    source.keys = ['employees.read', 'payroll.manage'];
    expect(resolver.handleEvent(event('suntek-hrs'))).toBe(true);
    const ctx = await resolver.resolve(principal, 'read');
    expect(source.calls).toBe(2);
    expect(ctx.permissions.map((p) => p.key)).toContain('payroll.manage');
  });

  it('refuses a stale token at once when a member-change event supersedes its version', async () => {
    const l2 = new MapCache();
    const { source, resolver } = setup(l2);
    const ctx = await resolver.resolve(principal, 'read');
    const changed = (membershipVersion: number, membershipId = ctx.membershipId) => ({
      type: 'organization.member_changed.v1',
      payload: JSON.stringify({ organizationId: ORG, membershipId, membershipVersion }),
    });
    // Another member, an older version and malformed events change nothing.
    expect(resolver.handleEvent(changed(9, '0195d3a0-0000-7000-8000-0000000000ff'))).toBe(true);
    expect(resolver.handleEvent(changed(3))).toBe(true);
    expect(resolver.handleEvent({ type: 'organization.member_changed.v1', payload: '{}' })).toBe(
      false,
    );
    expect(await codeOf(resolver.resolve(principal, 'read'))).toBe('ok');
    expect(source.calls).toBe(1);
    // The role was taken away (version 4): the cached answer for version 3 is never served again,
    // not from L1, not from L2 (another replica), and not as an outage grace.
    expect(resolver.handleEvent(changed(4))).toBe(true);
    expect(await codeOf(resolver.resolve(principal, 'read'))).toBe('UNAUTHORIZED');
    expect(source.calls).toBe(1);
    expect(l2.m.size).toBe(0);
    source.mode = 'down';
    expect(await codeOf(resolver.resolve(principal, 'read'))).toBe('DEPENDENCY_UNAVAILABLE');
    // The refreshed token (version 4) resolves normally.
    source.mode = 'ok';
    expect(
      (await resolver.resolve({ ...principal, membershipVersion: 4 }, 'read')).membershipVersion,
    ).toBe(4);
  });

  it('ignores superseded answers shared by another replica through L2', async () => {
    const l2 = new MapCache();
    const a = setup(l2);
    const ctx = await a.resolver.resolve(principal, 'read');
    const b = setup(l2);
    b.resolver.supersede(ORG, ctx.membershipId, 5);
    expect(await codeOf(b.resolver.resolve(principal, 'read'))).toBe('UNAUTHORIZED');
    expect(b.source.calls).toBe(0);
  });

  it('bounds the in-process cache', async () => {
    let t = 0;
    const source = new FakeSource();
    const r = new AccessResolver({ productKey: 'x-p', source, maxEntries: 2, now: () => t });
    for (const v of [1, 2, 3]) await r.resolve({ ...principal, membershipVersion: v }, 'read');
    t += 1;
    await r.resolve({ ...principal, membershipVersion: 1 }, 'read');
    expect(source.calls).toBe(4);
  });

  it('keeps raw subjects and sids out of cache keys', () => {
    const key = AccessResolver.keyOf(principal);
    expect(key).not.toContain(principal.subject);
    expect(key).not.toContain(principal.sid);
    expect(key.endsWith(':3')).toBe(true);
  });
});

interface Req {
  method: string;
  routeOptions: { config: { risk?: 'read' | 'low' | 'high' } };
  p: AccessPrincipal | null;
  ctx?: AccessContext;
}

describe('hook helpers', () => {
  it('classifies risk like the entitlement guard', () => {
    expect(riskOf('GET', undefined)).toBe('read');
    expect(riskOf('GET', 'high')).toBe('high');
    expect(riskOf('POST', undefined)).toBe('high');
    expect(riskOf('PATCH', 'low')).toBe('low');
    expect(riskOf('DELETE', 'read')).toBe('high');
  });

  it('stores the context and fails closed without a principal', async () => {
    const { resolver } = setup();
    const hook = accessHook<Req>(
      resolver,
      (r) => r.p,
      (r, c) => (r.ctx = c),
    );
    const req: Req = { method: 'GET', routeOptions: { config: {} }, p: principal };
    await hook(req);
    expect(req.ctx?.membershipVersion).toBe(3);
    expect(await codeOf(hook({ ...req, p: null }))).toBe('UNAUTHORIZED');
  });

  it('requirePermission throws FORBIDDEN for missing or branch-only grants', () => {
    const ctx: AccessContext = {
      ...ctxFor(principal),
      permissions: [{ key: 'employees.read', branchIds: [BRANCH] }],
    };
    expect(() => {
      requirePermission(ctx, 'employees.read', BRANCH);
    }).not.toThrow();
    expect(() => {
      requirePermission(ctx, 'employees.read');
    }).toThrow(AppError);
    expect(() => {
      requirePermission(ctx, 'payroll.approve', BRANCH);
    }).toThrow(AppError);
  });
});

describe('HttpAccessSource', () => {
  const make = (status: number, body: unknown) => {
    const seen: { headers?: Record<string, string>; url?: string } = {};
    const fetchImpl = ((url: URL, init: RequestInit) => {
      seen.url = String(url);
      seen.headers = init.headers as Record<string, string>;
      return Promise.resolve(
        new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }),
      );
    }) as unknown as typeof fetch;
    const src = new HttpAccessSource({
      baseUrl: 'http://umbrella.internal:3000',
      issuer: 'suntek-hrs-api',
      subject: 'workload:suntek-hrs-api',
      signer: peerSigner,
      fetchImpl,
    });
    return { src, seen };
  };
  const req: AccessResolveRequest = { ...principal };
  const refusal = async (p: Promise<unknown>) => {
    try {
      await p;
      return 'ok';
    } catch (e) {
      return e instanceof AccessRefusedError
        ? `${e.refusal}:${String(e.currentVersion)}`
        : 'outage';
    }
  };

  it('posts with a peer assertion and returns the context', async () => {
    const { src, seen } = make(200, ctxFor(req));
    const ctx = await src.resolve(req);
    expect(ctx.organizationId).toBe(ORG);
    expect(seen.url).toBe('http://umbrella.internal:3000/_internal/v1/access/resolve');
    expect(Object.keys(seen.headers ?? {}).some((h) => h.toLowerCase().includes('assertion'))).toBe(
      true,
    );
  });

  it('maps definitive answers to refusals and everything else to outages', async () => {
    expect(await refusal(make(401, { error: { code: 'UNAUTHORIZED' } }).src.resolve(req))).toBe(
      'unauthorized:undefined',
    );
    expect(
      await refusal(
        make(409, {
          error: { code: 'VERSION_CONFLICT', details: { currentVersion: 5 } },
        }).src.resolve(req),
      ),
    ).toBe('membership_changed:5');
    expect(
      await refusal(make(403, { error: { code: 'ORGANIZATION_SUSPENDED' } }).src.resolve(req)),
    ).toBe('organization_suspended:undefined');
    expect(await refusal(make(403, { error: { code: 'FORBIDDEN' } }).src.resolve(req))).toBe(
      'outage',
    );
    expect(await refusal(make(503, 'oops').src.resolve(req))).toBe('outage');
    expect(await refusal(make(404, {}).src.resolve(req))).toBe('outage');
  });
});
