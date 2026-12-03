import {
  createBrowserTokenManager,
  type AccessToken,
  type TokenManager,
} from '@suntek/auth-client';
import { ApiError, createApiClient, type ApiClient } from '@suntek/ui';

/**
 * Operator console session (V4 §8, Q-8): password → mandatory TOTP → `__Host-suntek_op` refresh
 * cookie. Operators are provisioned with TOTP (identity-api `admin:create`), so there is no
 * enrolment step here. Access tokens stay in memory; refresh is single-flight across tabs.
 */
interface TokenResponse {
  accessToken: string;
  tokenType: string;
  expiresIn: number;
}

function toToken(r: TokenResponse, now = Date.now()): AccessToken {
  return { token: r.accessToken, expiresAt: now + r.expiresIn * 1000 };
}

export interface OperatorSessionDeps {
  fetch?: typeof fetch;
  tokens?: TokenManager;
}

export class OperatorSession {
  readonly tokens: TokenManager;
  readonly api: ApiClient;
  private readonly anon: ApiClient;

  constructor(deps: OperatorSessionDeps = {}) {
    const fetchImpl = deps.fetch ?? globalThis.fetch.bind(globalThis);
    this.anon = createApiClient({ fetch: fetchImpl });
    this.tokens =
      deps.tokens ??
      createBrowserTokenManager(
        async (opId) =>
          toToken(
            await this.anon.post<TokenResponse>('/v1/identity/operator/refresh', undefined, {
              idempotencyKey: opId,
            }),
          ),
        { channelName: 'suntek:auth:op', lockName: 'suntek:refresh:op' },
      );
    this.api = createApiClient({ fetch: fetchImpl, tokens: this.tokens });
  }

  /** True when the refresh cookie still holds a live session. Outages are thrown, not hidden. */
  async resume(): Promise<boolean> {
    try {
      await this.tokens.forceRefresh();
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return false;
      throw err;
    }
  }

  async login(email: string, password: string): Promise<string> {
    const r = await this.anon.post<{ challengeId: string }>('/v1/identity/operator/login', {
      email,
      password,
    });
    return r.challengeId;
  }

  async verify(challengeId: string, code: string): Promise<void> {
    const r = await this.anon.post<TokenResponse>('/v1/identity/operator/mfa', {
      challengeId,
      code,
    });
    this.tokens.setToken(toToken(r));
  }

  async logout(): Promise<void> {
    try {
      await this.anon.post('/v1/identity/operator/logout');
    } finally {
      this.tokens.signOut();
    }
  }
}
