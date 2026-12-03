import { describe, expect, it } from 'vitest';
import { JwtVerifier, LocalEs256Signer, buildJwks } from '@suntek/key-signer';
import { AssertionVerifier, mintAssertion, type ReplayGuard } from './index.js';

class MemoryReplay implements ReplayGuard {
  private readonly seen = new Set<string>();
  firstUse(jti: string): Promise<boolean> {
    if (this.seen.has(jti)) return Promise.resolve(false);
    this.seen.add(jti);
    return Promise.resolve(true);
  }
}

const ISS = 'https://gateway.suntek.test';

async function setup(replay: ReplayGuard = new MemoryReplay()) {
  const { signer } = await LocalEs256Signer.generate('gw-1');
  const verifier = new JwtVerifier(await buildJwks([signer]));
  const av = new AssertionVerifier({ verifier, issuers: [ISS], audience: 'umbrella-api', replay });
  const ctx = {
    issuer: ISS,
    audience: 'umbrella-api',
    subject: 'subj_0123456789abcdef',
    method: 'post',
    path: '/v1/things?x=1',
    body: '{"a":1}',
    sid: '0193b7f0-6c1e-7c1a-9d1e-2b4f5a6c7d8e',
    organizationId: '8f3c0000-0000-4000-8000-000000000001',
    membershipVersion: 3,
  };
  return { signer, av, ctx };
}

describe('service assertions', () => {
  it('verifies a correctly bound assertion once, then rejects the replay', async () => {
    const { signer, av, ctx } = await setup();
    const token = await mintAssertion(signer, ctx);
    const req = { method: 'POST', path: ctx.path, body: Buffer.from(ctx.body) };
    const first = await av.verify(token, req);
    expect(first.ok && first.assertion.organizationId).toBe(ctx.organizationId);
    expect(first.ok && first.assertion.membershipVersion).toBe(3);
    expect(await av.verify(token, req)).toEqual({ ok: false, reason: 'replayed' });
  });

  it.each([
    ['method', { method: 'PUT', path: '/v1/things?x=1', body: '{"a":1}' }],
    ['path', { method: 'POST', path: '/v1/things?x=2', body: '{"a":1}' }],
    ['body', { method: 'POST', path: '/v1/things?x=1', body: '{"a":2}' }],
  ])('rejects a %s mismatch', async (_name, req) => {
    const { signer, av, ctx } = await setup();
    const token = await mintAssertion(signer, ctx);
    expect(await av.verify(token, req)).toEqual({ ok: false, reason: 'binding' });
  });

  it('rejects other audiences, unknown issuers, user tokens and missing tokens', async () => {
    const { signer, av, ctx } = await setup();
    const req = { method: 'POST', path: ctx.path, body: ctx.body };
    expect(
      (await av.verify(await mintAssertion(signer, { ...ctx, audience: 'healthos-api' }), req)).ok,
    ).toBe(false);
    expect(
      (await av.verify(await mintAssertion(signer, { ...ctx, issuer: 'https://evil.test' }), req))
        .ok,
    ).toBe(false);
    const userToken = await signer.sign(
      {},
      { issuer: ISS, audience: 'umbrella-api', subject: 's', ttlSeconds: 30, jwtId: 'j1234567' },
    );
    expect((await av.verify(userToken, req)).ok).toBe(false);
    expect(await av.verify(undefined, req)).toEqual({ ok: false, reason: 'missing' });
  });

  it('rejects tokens signed by an unknown key and refuses TTL above 30 s', async () => {
    const { av, ctx } = await setup();
    const { signer: rogue } = await LocalEs256Signer.generate('gw-1');
    const token = await mintAssertion(rogue, ctx);
    expect((await av.verify(token, { method: 'POST', path: ctx.path, body: ctx.body })).ok).toBe(
      false,
    );
    await expect(mintAssertion(rogue, ctx, 31)).rejects.toThrow();
  });

  it('fails closed when the replay store is unavailable', async () => {
    const broken: ReplayGuard = { firstUse: () => Promise.reject(new Error('down')) };
    const { signer, av, ctx } = await setup(broken);
    const token = await mintAssertion(signer, ctx);
    expect(await av.verify(token, { method: 'POST', path: ctx.path, body: ctx.body })).toEqual({
      ok: false,
      reason: 'unavailable',
    });
  });

  it('binds each trusted issuer to its own keys (a peer key cannot speak as the gateway)', async () => {
    const gw = (await LocalEs256Signer.generate('gw-1')).signer;
    const hrs = (await LocalEs256Signer.generate('hrs-1')).signer;
    const PEER = 'urn:suntek:service:suntek-hrs';
    const av = new AssertionVerifier({
      audience: 'umbrella-api',
      replay: new MemoryReplay(),
      trusted: [
        { issuer: ISS, verifier: new JwtVerifier(await buildJwks([gw])) },
        { issuer: PEER, verifier: new JwtVerifier(await buildJwks([hrs])) },
      ],
    });
    const base = { audience: 'umbrella-api', subject: 'svc', method: 'POST', path: '/x', body: '' };
    const req = { method: 'POST', path: '/x', body: '' };
    const peer = await av.verify(await mintAssertion(hrs, { ...base, issuer: PEER }), req);
    expect(peer.ok && peer.assertion.issuer).toBe(PEER);
    const gateway = await av.verify(await mintAssertion(gw, { ...base, issuer: ISS }), req);
    expect(gateway.ok && gateway.assertion.issuer).toBe(ISS);
    const forged = await av.verify(await mintAssertion(hrs, { ...base, issuer: ISS }), req);
    expect(forged.ok).toBe(false);
    expect(
      () =>
        new AssertionVerifier({
          audience: 'a',
          replay: new MemoryReplay(),
          trusted: [
            { issuer: ISS, verifier: new JwtVerifier([]) },
            { issuer: ISS, verifier: new JwtVerifier([]) },
          ],
        }),
    ).toThrow('duplicate');
  });
});
