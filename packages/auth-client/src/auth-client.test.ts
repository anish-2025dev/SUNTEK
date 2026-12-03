import { describe, expect, it, vi } from 'vitest';
import {
  TokenManager,
  createBrowserTokenManager,
  type ChannelLike,
  type LockManagerLike,
} from './index.js';

/** In-memory model of navigator.locks (exclusive, FIFO) shared by "tabs". */
class FakeLocks implements LockManagerLike {
  private tail: Promise<unknown> = Promise.resolve();
  request<T>(_name: string, cb: () => Promise<T>): Promise<T> {
    const next = this.tail.then(cb, cb);
    this.tail = next.catch(() => undefined);
    return next;
  }
}

/** In-memory BroadcastChannel bus: delivers to every other member synchronously. */
class Bus {
  members = new Set<FakeChannel>();
  channel(): FakeChannel {
    const c = new FakeChannel(this);
    this.members.add(c);
    return c;
  }
}
class FakeChannel implements ChannelLike {
  listeners: ((e: { data: unknown }) => void)[] = [];
  constructor(private readonly bus: Bus) {}
  postMessage(message: unknown): void {
    for (const m of this.bus.members)
      if (m !== this) for (const l of m.listeners) l({ data: message });
  }
  addEventListener(_t: 'message', l: (e: { data: unknown }) => void): void {
    this.listeners.push(l);
  }
  close(): void {
    this.bus.members.delete(this);
  }
}

const NOW = 1_000_000;

describe('TokenManager', () => {
  it('performs exactly one refresh for many concurrent callers across three tabs', async () => {
    const locks = new FakeLocks();
    const bus = new Bus();
    let calls = 0;
    const refresh = vi.fn(async (opId: string) => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 10));
      return { token: `t-${opId}`, expiresAt: NOW + 900_000 };
    });
    const tabs = [0, 1, 2].map(
      (i) =>
        new TokenManager({
          refresh,
          locks,
          channel: bus.channel(),
          now: () => NOW,
          newOpId: () => `op${String(i)}`,
        }),
    );
    const results = await Promise.all(
      tabs.flatMap((t) => [t.getAccessToken(), t.getAccessToken(), t.getAccessToken()]),
    );
    expect(calls).toBe(1);
    expect(new Set(results).size).toBe(1);
  });

  it('returns the cached token while fresh and refreshes inside the leeway', async () => {
    let now = NOW;
    const refresh = vi.fn(() =>
      Promise.resolve({ token: `t${String(now)}`, expiresAt: now + 60_000 }),
    );
    const tm = new TokenManager({ refresh, now: () => now, leewayMs: 30_000 });
    const a = await tm.getAccessToken();
    expect(await tm.getAccessToken()).toBe(a);
    now += 31_000;
    expect(await tm.getAccessToken()).not.toBe(a);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('forceRefresh bypasses a token that the server rejected', async () => {
    let n = 0;
    const refresh = vi.fn(() =>
      Promise.resolve({ token: `t${String(++n)}`, expiresAt: NOW + 900_000 }),
    );
    const tm = new TokenManager({ refresh, now: () => NOW });
    expect(await tm.getAccessToken()).toBe('t1');
    expect(await tm.forceRefresh()).toBe('t2');
  });

  it('a 401 on refresh signs every tab out', async () => {
    const bus = new Bus();
    const err = Object.assign(new Error('revoked'), { status: 401 });
    const refresh = vi.fn(async () => Promise.reject(err));
    const a = new TokenManager({ refresh, channel: bus.channel(), now: () => NOW });
    const b = new TokenManager({ refresh, channel: bus.channel(), now: () => NOW });
    b.setToken({ token: 'x', expiresAt: NOW + 900_000 });
    const signedOut = vi.fn();
    b.onSignedOut(signedOut);
    await expect(a.forceRefresh()).rejects.toThrow('revoked');
    expect(signedOut).toHaveBeenCalled();
  });

  it('ignores malformed broadcast messages', async () => {
    const bus = new Bus();
    const refresh = vi.fn(() => Promise.resolve({ token: 'real', expiresAt: NOW + 900_000 }));
    const tm = new TokenManager({ refresh, channel: bus.channel(), now: () => NOW });
    bus.channel().postMessage({ type: 'suntek:tokens', token: 42 });
    expect(await tm.getAccessToken()).toBe('real');
  });
});

describe('createBrowserTokenManager', () => {
  it('keeps session kinds on separate channels so tokens never cross over', () => {
    const names: string[] = [];
    class FakeChannel {
      constructor(name: string) {
        names.push(name);
      }
      readonly postMessage = vi.fn();
      readonly addEventListener = vi.fn();
      readonly close = vi.fn();
    }
    vi.stubGlobal('BroadcastChannel', FakeChannel);
    try {
      createBrowserTokenManager(() => Promise.reject(new Error('unused')));
      createBrowserTokenManager(() => Promise.reject(new Error('unused')), {
        channelName: 'suntek:auth:org',
        lockName: 'suntek:refresh:org',
      });
      expect(names).toEqual(['suntek:auth', 'suntek:auth:org']);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
