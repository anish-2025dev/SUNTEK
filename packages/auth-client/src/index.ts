/**
 * Browser access-token manager (V4 §1 #6, §8): one refresh at a time across all open tabs.
 * `navigator.locks` serialises refreshes; `BroadcastChannel` hands the fresh token to the other tabs,
 * so a tab that waited for the lock reuses the result instead of presenting the (now rotated)
 * refresh cookie again, which the server would treat as reuse and revoke the token family.
 * Access tokens live only in memory; the refresh token is an HttpOnly cookie the code never sees.
 */

export interface AccessToken {
  token: string;
  /** Epoch milliseconds. */
  expiresAt: number;
}

/** Performs `POST …/refresh` with the cookie and `Idempotency-Key: clientOpId`. */
export type RefreshFn = (clientOpId: string) => Promise<AccessToken>;

export interface LockManagerLike {
  request<T>(name: string, callback: () => Promise<T>): Promise<T>;
}

export interface ChannelLike {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  close(): void;
}

export interface TokenManagerOptions {
  refresh: RefreshFn;
  locks?: LockManagerLike | null;
  channel?: ChannelLike | null;
  /** Refresh this long before expiry (default 30 s). */
  leewayMs?: number;
  now?: () => number;
  newOpId?: () => string;
  lockName?: string;
}

interface TokenMessage {
  type: 'suntek:tokens';
  token: string;
  expiresAt: number;
}
interface SignedOutMessage {
  type: 'suntek:signed-out';
}

function isTokenMessage(value: unknown): value is TokenMessage {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    v.type === 'suntek:tokens' && typeof v.token === 'string' && typeof v.expiresAt === 'number'
  );
}
function isSignedOut(value: unknown): value is SignedOutMessage {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { type?: unknown }).type === 'suntek:signed-out'
  );
}

export class TokenManager {
  private current: AccessToken | null = null;
  private inflight: Promise<AccessToken> | null = null;
  private signedOutListeners = new Set<() => void>();
  private readonly leeway: number;
  private readonly now: () => number;
  private readonly newOpId: () => string;
  private readonly lockName: string;

  constructor(private readonly options: TokenManagerOptions) {
    this.leeway = options.leewayMs ?? 30_000;
    this.now = options.now ?? (() => Date.now());
    this.newOpId = options.newOpId ?? (() => globalThis.crypto.randomUUID());
    this.lockName = options.lockName ?? 'suntek:refresh';
    options.channel?.addEventListener('message', (event) => {
      if (isTokenMessage(event.data))
        this.adopt({ token: event.data.token, expiresAt: event.data.expiresAt });
      else if (isSignedOut(event.data)) this.clear(false);
    });
  }

  /** Seeds the token after login or MFA. */
  setToken(token: AccessToken): void {
    this.adopt(token);
    this.broadcast(token);
  }

  /** A valid access token, refreshing (once across all tabs) when it is missing or near expiry. */
  async getAccessToken(): Promise<string> {
    if (this.isFresh(this.current)) return this.current.token;
    return (await this.refreshSingleFlight()).token;
  }

  /** Forces a refresh, e.g. after a 401 with a token that looked valid. */
  async forceRefresh(): Promise<string> {
    const stale = this.current?.token;
    return (await this.refreshSingleFlight(stale)).token;
  }

  signOut(): void {
    this.clear(true);
  }

  onSignedOut(listener: () => void): () => void {
    this.signedOutListeners.add(listener);
    return () => this.signedOutListeners.delete(listener);
  }

  private isFresh(token: AccessToken | null): token is AccessToken {
    return token !== null && token.expiresAt - this.leeway > this.now();
  }

  private adopt(token: AccessToken): void {
    if (!this.current || token.expiresAt >= this.current.expiresAt) this.current = token;
  }

  private broadcast(token: AccessToken): void {
    const msg: TokenMessage = {
      type: 'suntek:tokens',
      token: token.token,
      expiresAt: token.expiresAt,
    };
    this.options.channel?.postMessage(msg);
  }

  private clear(notifyOthers: boolean): void {
    this.current = null;
    if (notifyOthers)
      this.options.channel?.postMessage({ type: 'suntek:signed-out' } satisfies SignedOutMessage);
    for (const l of this.signedOutListeners) l();
  }

  private refreshSingleFlight(staleToken?: string): Promise<AccessToken> {
    if (this.inflight) return this.inflight;
    const run = async (): Promise<AccessToken> => {
      // Another tab may have refreshed while this one waited for the lock.
      if (this.isFresh(this.current) && this.current.token !== staleToken) return this.current;
      try {
        const token = await this.options.refresh(this.newOpId());
        this.adopt(token);
        this.broadcast(token);
        return token;
      } catch (error) {
        if ((error as { status?: number }).status === 401) this.clear(true);
        throw error;
      }
    };
    const locks = this.options.locks;
    this.inflight = (locks ? locks.request(this.lockName, run) : run()).finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }
}

/** Wires the browser primitives when available (falls back to in-tab single flight). */
export function createBrowserTokenManager(
  refresh: RefreshFn,
  options: Omit<TokenManagerOptions, 'refresh' | 'locks' | 'channel'> & {
    /** Separate session kinds (identity vs organization) need separate channels and locks. */
    channelName?: string;
  } = {},
): TokenManager {
  const { channelName = 'suntek:auth', ...rest } = options;
  const nav = (globalThis as { navigator?: { locks?: LockManagerLike } }).navigator;
  const Channel = (
    globalThis as unknown as { BroadcastChannel?: new (name: string) => ChannelLike }
  ).BroadcastChannel;
  return new TokenManager({
    ...rest,
    refresh,
    locks: nav?.locks ?? null,
    channel: Channel ? new Channel(channelName) : null,
  });
}
