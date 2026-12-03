import { describe, expect, it, vi } from 'vitest';
import { TokenManager } from '@suntek/auth-client';
import { ApiError } from '@suntek/ui';
import { OperatorSession } from './session.js';

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('OperatorSession', () => {
  it('signs in with password then TOTP, keeping the token in memory', async () => {
    const fetchImpl = vi.fn<typeof fetch>((input) => {
      const url = input as string;
      if (url.endsWith('/operator/login'))
        return Promise.resolve(json({ challengeId: 'c1', expiresAt: 'x' }));
      return Promise.resolve(
        json({ accessToken: 'op.token', tokenType: 'Bearer', expiresIn: 600 }),
      );
    });
    const tokens = new TokenManager({ refresh: () => Promise.reject(new Error('unused')) });
    const s = new OperatorSession({ fetch: fetchImpl, tokens });
    expect(await s.login('op@example.test', 'pw')).toBe('c1');
    await s.verify('c1', '123456');
    expect(await tokens.getAccessToken()).toBe('op.token');
    const mfaCall = fetchImpl.mock.calls[1];
    expect(mfaCall?.[0] as string).toBe('/v1/identity/operator/mfa');
    expect(JSON.parse(mfaCall?.[1]?.body as string)).toEqual({ challengeId: 'c1', code: '123456' });
  });

  it('resumes from the refresh cookie, reports no session, and surfaces outages', async () => {
    const live = new OperatorSession({
      fetch: vi.fn<typeof fetch>(),
      tokens: new TokenManager({
        refresh: () => Promise.resolve({ token: 't', expiresAt: Date.now() + 60_000 }),
      }),
    });
    await expect(live.resume()).resolves.toBe(true);
    const none = new OperatorSession({
      fetch: vi.fn<typeof fetch>(),
      tokens: new TokenManager({
        refresh: () =>
          Promise.reject(new ApiError(401, 'UNAUTHORIZED', 'x', false, undefined, 'r', undefined)),
      }),
    });
    await expect(none.resume()).resolves.toBe(false);
    const outage = new ApiError(503, 'DEPENDENCY_UNAVAILABLE', 'x', true, undefined, 'r', 5);
    const down = new OperatorSession({
      fetch: vi.fn<typeof fetch>(),
      tokens: new TokenManager({ refresh: () => Promise.reject(outage) }),
    });
    await expect(down.resume()).rejects.toBe(outage);
  });
});
