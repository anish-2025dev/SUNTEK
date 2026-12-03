import {
  createBrowserTokenManager,
  type AccessToken,
  type TokenManager,
} from '@suntek/auth-client';
import { ApiError, createApiClient, newIdempotencyKey, type ApiClient } from '@suntek/ui';

/**
 * Staff sign-in for the shell (plan §8). Two cookie-backed sessions, each with its own multi-tab
 * token manager:
 *  - identity session (`__Host-suntek_id`): lists organizations and switches into one;
 *  - organization session (`__Host-suntek_org`): the token the gateway accepts for `/v1/me/*`.
 * Access tokens live in memory only.
 */
export interface OrganizationSummary {
  organizationId: string;
  displayName: string;
  isOwner: boolean;
}

interface TokenResponse {
  accessToken: string;
  tokenType: string;
  expiresIn: number;
}

export type LoginResult =
  | { status: 'authenticated'; organizations: OrganizationSummary[] }
  | { status: 'mfa_required' | 'mfa_enrollment_required'; challengeId: string };

export interface Enrollment {
  otpauthUri: string;
  secretBase32: string;
}

export type SessionState =
  | { kind: 'loading' }
  | { kind: 'signed_out'; notice?: string }
  | { kind: 'choose_org'; organizations: OrganizationSummary[] }
  | { kind: 'in_org'; organizationId: string; organizations: OrganizationSummary[] };

function toToken(r: TokenResponse, now = Date.now()): AccessToken {
  return { token: r.accessToken, expiresAt: now + r.expiresIn * 1000 };
}

/** Reads `org_id` from our own access token for routing only; the server enforces everything. */
export function organizationOf(token: string): string | null {
  const part = token.split('.')[1];
  if (!part) return null;
  try {
    const json = atob(part.replaceAll('-', '+').replaceAll('_', '/'));
    const claims = JSON.parse(json) as { org_id?: unknown };
    return typeof claims.org_id === 'string' ? claims.org_id : null;
  } catch {
    return null;
  }
}

export interface SessionDeps {
  fetch?: typeof fetch;
  identityTokens?: TokenManager;
  orgTokens?: TokenManager;
}

export class ShellSession {
  readonly identityTokens: TokenManager;
  readonly orgTokens: TokenManager;
  /** Unauthenticated, cookie-only calls to identity (login, refresh, logout). */
  private readonly anon: ApiClient;
  /** Calls with the identity access token (organization list, switch). */
  private readonly identityApi: ApiClient;
  /** Calls with the organization access token (`/v1/me/*`). */
  readonly api: ApiClient;

  constructor(deps: SessionDeps = {}) {
    const fetchImpl = deps.fetch ?? globalThis.fetch.bind(globalThis);
    this.anon = createApiClient({ fetch: fetchImpl });
    const refresher = (path: string) => async (opId: string) =>
      toToken(await this.anon.post<TokenResponse>(path, undefined, { idempotencyKey: opId }));
    this.identityTokens =
      deps.identityTokens ??
      createBrowserTokenManager(refresher('/v1/identity/auth/session/refresh'), {
        channelName: 'suntek:auth:identity',
        lockName: 'suntek:refresh:identity',
      });
    this.orgTokens =
      deps.orgTokens ??
      createBrowserTokenManager(refresher('/v1/identity/auth/refresh'), {
        channelName: 'suntek:auth:org',
        lockName: 'suntek:refresh:org',
      });
    this.identityApi = createApiClient({ fetch: fetchImpl, tokens: this.identityTokens });
    this.api = createApiClient({ fetch: fetchImpl, tokens: this.orgTokens });
  }

  /** On page load: resume the organization session, else the identity session, else sign in. */
  async resume(): Promise<SessionState> {
    try {
      const token = await this.orgTokens.forceRefresh();
      const organizationId = organizationOf(token);
      if (organizationId) {
        const organizations = await this.organizations().catch(() => []);
        return { kind: 'in_org', organizationId, organizations };
      }
    } catch (err) {
      if (!(err instanceof ApiError) || err.status !== 401) throw err;
    }
    try {
      await this.identityTokens.forceRefresh();
      return { kind: 'choose_org', organizations: await this.organizations() };
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return { kind: 'signed_out' };
      throw err;
    }
  }

  async login(email: string, password: string): Promise<LoginResult> {
    const r = await this.anon.post<
      | (TokenResponse & { status: 'authenticated'; organizations: OrganizationSummary[] })
      | { status: 'mfa_required' | 'mfa_enrollment_required'; challengeId: string }
    >('/v1/identity/auth/login', { email, password });
    if (r.status !== 'authenticated') return { status: r.status, challengeId: r.challengeId };
    this.identityTokens.setToken(toToken(r));
    return { status: 'authenticated', organizations: r.organizations };
  }

  async verifyMfa(challengeId: string, code: string): Promise<OrganizationSummary[]> {
    const r = await this.anon.post<TokenResponse & { organizations: OrganizationSummary[] }>(
      '/v1/identity/auth/mfa/verify',
      { challengeId, code },
    );
    this.identityTokens.setToken(toToken(r));
    return r.organizations;
  }

  beginEnrollment(challengeId: string): Promise<Enrollment> {
    return this.anon.post<Enrollment>('/v1/identity/auth/mfa/enroll', { challengeId });
  }

  async confirmEnrollment(
    challengeId: string,
    code: string,
  ): Promise<{ organizations: OrganizationSummary[]; recoveryCodes: string[] }> {
    const r = await this.anon.post<
      TokenResponse & { organizations: OrganizationSummary[]; recoveryCodes: string[] }
    >('/v1/identity/auth/mfa/enroll/confirm', { challengeId, code });
    this.identityTokens.setToken(toToken(r));
    return { organizations: r.organizations, recoveryCodes: r.recoveryCodes };
  }

  async organizations(): Promise<OrganizationSummary[]> {
    const r = await this.identityApi.get<{ items: OrganizationSummary[] }>(
      '/v1/identity/me/organizations',
    );
    return r.items;
  }

  /** Opens an organization session; the previous one (if any) is replaced server-side. */
  async switchOrganization(organizationId: string): Promise<void> {
    const r = await this.identityApi.post<TokenResponse & { organizationId: string }>(
      '/v1/identity/auth/switch-org',
      { organizationId },
    );
    this.orgTokens.setToken(toToken(r));
  }

  async logout(): Promise<void> {
    try {
      await this.anon.post('/v1/identity/auth/logout', { everywhere: false });
    } finally {
      this.orgTokens.signOut();
      this.identityTokens.signOut();
    }
  }
}

export { newIdempotencyKey };
