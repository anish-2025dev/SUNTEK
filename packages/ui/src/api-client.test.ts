import { describe, expect, it, vi } from 'vitest';
import { ApiError, createApiClient, type TokenSource } from './api-client.js';

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function tokens(initial = 't1', next = 't2'): TokenSource & { refreshes: number } {
  let current = initial;
  return {
    refreshes: 0,
    getAccessToken() {
      return Promise.resolve(current);
    },
    forceRefresh() {
      this.refreshes++;
      current = next;
      return Promise.resolve(current);
    },
  };
}

describe('api client', () => {
  it('sends CSRF and idempotency headers on unsafe requests only, never on GET', async () => {
    const fetch = vi.fn(() => Promise.resolve(jsonResponse(200, { ok: true })));
    const api = createApiClient({ fetch, newKey: () => 'web_key123' });
    await api.get('/v1/me/workspace');
    await api.post('/v1/admin/products', { a: 1 }, { idempotencyKey: true });
    const inits = fetch.mock.calls.map((c) => (c as unknown as [string, RequestInit])[1]);
    const getInit = inits[0]!;
    const postInit = inits[1]!;
    expect(getInit.headers).not.toHaveProperty('x-requested-with');
    expect(postInit.headers).toMatchObject({
      'x-requested-with': 'suntek-web',
      'idempotency-key': 'web_key123',
      'content-type': 'application/json',
    });
    expect(postInit.credentials).toBe('same-origin');
  });

  it('refreshes once on 401 and replays the same command with the same idempotency key', async () => {
    const t = tokens();
    const fetch = vi
      .fn<(url: RequestInfo | URL, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(jsonResponse(401, { error: { code: 'UNAUTHORIZED', message: 'x' } }))
      .mockResolvedValueOnce(jsonResponse(200, { done: 1 }));
    const api = createApiClient({ fetch, tokens: t, newKey: () => 'web_k' });
    await expect(api.post('/v1/x', {}, { idempotencyKey: true })).resolves.toEqual({ done: 1 });
    expect(t.refreshes).toBe(1);
    const headersOf = (c: unknown[]) => (c[1] as RequestInit).headers as Record<string, string>;
    const auths = fetch.mock.calls.map((c) => headersOf(c).authorization);
    expect(auths).toEqual(['Bearer t1', 'Bearer t2']);
    const keys = fetch.mock.calls.map((c) => headersOf(c)['idempotency-key']);
    expect(keys).toEqual(['web_k', 'web_k']);
  });

  it('turns the error envelope into ApiError with code, details, request id and Retry-After', async () => {
    const fetch = vi.fn(() =>
      Promise.resolve(
        jsonResponse(
          503,
          {
            error: {
              code: 'MAINTENANCE_MODE',
              message: 'Down',
              retryable: true,
              details: { a: 1 },
            },
            requestId: 'req_1',
          },
          { 'retry-after': '120' },
        ),
      ),
    );
    const api = createApiClient({ fetch });
    const err = await api.get('/v1/x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({
      status: 503,
      code: 'MAINTENANCE_MODE',
      retryable: true,
      details: { a: 1 },
      requestId: 'req_1',
      retryAfterSeconds: 120,
    });
  });

  it('survives non-JSON error pages and refuses cross-origin URLs', async () => {
    const fetch = vi.fn(() =>
      Promise.resolve(new Response('<html>Bad gateway</html>', { status: 502 })),
    );
    const api = createApiClient({ fetch });
    await expect(api.get('/v1/x')).rejects.toMatchObject({ status: 502, code: 'UNAVAILABLE' });
    await expect(api.get('https://evil.example/x')).rejects.toThrow('same-origin');
    await expect(api.get('//evil.example/x')).rejects.toThrow('same-origin');
  });
});
