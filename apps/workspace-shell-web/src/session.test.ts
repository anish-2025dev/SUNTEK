import { describe, expect, it, vi } from 'vitest';
import { TokenManager } from '@suntek/auth-client';
import { ApiError } from '@suntek/ui';
import { ShellSession, organizationOf } from './session.js';

function jwt(claims: Record<string, unknown>): string {
  const b64 = (s: string) => btoa(s).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
  return `${b64('{"alg":"ES256"}')}.${b64(JSON.stringify(claims))}.sig`;
}

const ORG = '0197a6d8-0000-7000-8000-000000000001';
const unauthorized = () =>
  new ApiError(401, 'UNAUTHENTICATED', 'no session', false, undefined, 'req', undefined);

function managers(org: () => Promise<string>, identity: () => Promise<string>) {
  const orgTokens = new TokenManager({
    refresh: async () => ({ token: await org(), expiresAt: Date.now() + 600_000 }),
  });
  const identityTokens = new TokenManager({
    refresh: async () => ({ token: await identity(), expiresAt: Date.now() + 600_000 }),
  });
  return { orgTokens, identityTokens };
}

function jsonFetch(body: unknown) {
  return vi.fn<typeof fetch>(() =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    ),
  );
}

describe('organizationOf', () => {
  it('reads org_id from the token payload', () => {
    expect(organizationOf(jwt({ org_id: ORG }))).toBe(ORG);
  });

  it('returns null for tokens without an organization or malformed tokens', () => {
    expect(organizationOf(jwt({ sub: 'x' }))).toBeNull();
    expect(organizationOf('not-a-token')).toBeNull();
    expect(organizationOf('a.%%%.c')).toBeNull();
  });
});

describe('ShellSession.resume', () => {
  it('resumes straight into the organization when its session is alive', async () => {
    const fetchImpl = jsonFetch({
      items: [{ organizationId: ORG, displayName: 'Acme', isOwner: true }],
    });
    const session = new ShellSession({
      fetch: fetchImpl,
      ...managers(
        () => Promise.resolve(jwt({ org_id: ORG })),
        () => Promise.resolve(jwt({})),
      ),
    });
    await expect(session.resume()).resolves.toEqual({
      kind: 'in_org',
      organizationId: ORG,
      organizations: [{ organizationId: ORG, displayName: 'Acme', isOwner: true }],
    });
  });

  it('falls back to the identity session and asks for an organization', async () => {
    const fetchImpl = jsonFetch({ items: [] });
    const session = new ShellSession({
      fetch: fetchImpl,
      ...managers(
        () => Promise.reject(unauthorized()),
        () => Promise.resolve(jwt({})),
      ),
    });
    await expect(session.resume()).resolves.toEqual({ kind: 'choose_org', organizations: [] });
  });

  it('is signed out when neither session can be refreshed', async () => {
    const session = new ShellSession({
      fetch: jsonFetch({}),
      ...managers(
        () => Promise.reject(unauthorized()),
        () => Promise.reject(unauthorized()),
      ),
    });
    await expect(session.resume()).resolves.toEqual({ kind: 'signed_out' });
  });

  it('surfaces outages instead of signing the user out', async () => {
    const outage = new ApiError(503, 'DEPENDENCY_UNAVAILABLE', 'down', true, undefined, 'r', 5);
    const session = new ShellSession({
      fetch: jsonFetch({}),
      ...managers(
        () => Promise.reject(outage),
        () => Promise.resolve(jwt({})),
      ),
    });
    await expect(session.resume()).rejects.toBe(outage);
  });
});
