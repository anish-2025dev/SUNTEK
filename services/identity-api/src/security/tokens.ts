import { randomUUID } from 'node:crypto';
import type { JWK, JSONWebKeySet } from 'jose';
import type { ISigner } from '@suntek/key-signer';

export const ACCESS_TOKEN_TTL_SECONDS = 900;

/**
 * Authentication methods (RFC 8176) carried as `amr` on organization tokens, so downstream services
 * can require a second factor (e.g. owner agreement sign-off) without reading identity sessions.
 */
export type Amr = readonly ('pwd' | 'otp' | 'sms')[];

/** `pwd` sign-in, plus `otp` once the (parent) session passed TOTP. */
export function passwordAmr(mfaVerified: boolean): Amr {
  return mfaVerified ? ['pwd', 'otp'] : ['pwd'];
}

export interface IssuedToken {
  accessToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
}

/**
 * Access tokens (V4 §8): ES256, 15 min, `iss`, opaque `sub`, `aud`, `sid`, `jti`, `iat`, `nbf`,
 * `exp`, plus `org_id`, `membership_version` and `amr` for organization tokens and `adm` for operators.
 * No permission arrays: services resolve permissions from `membership_version`.
 */
export class TokenIssuer {
  constructor(
    private readonly signer: ISigner,
    private readonly issuer: string,
    private readonly previousKeys: readonly JWK[] = [],
  ) {}

  private async issue(
    audience: string,
    subject: string,
    claims: Record<string, unknown>,
  ): Promise<IssuedToken> {
    const accessToken = await this.signer.sign(claims, {
      issuer: this.issuer,
      audience,
      subject,
      ttlSeconds: ACCESS_TOKEN_TTL_SECONDS,
      jwtId: randomUUID(),
    });
    return { accessToken, tokenType: 'Bearer', expiresIn: ACCESS_TOKEN_TTL_SECONDS };
  }

  operator(audience: string, subject: string, sid: string, adminId: string): Promise<IssuedToken> {
    return this.issue(audience, subject, { sid, adm: adminId, scope: 'console' });
  }

  identity(audience: string, subject: string, sid: string): Promise<IssuedToken> {
    return this.issue(audience, subject, { sid, scope: 'identity' });
  }

  organization(
    audience: string,
    subject: string,
    sid: string,
    organizationId: string,
    membershipVersion: number,
    amr: Amr,
  ): Promise<IssuedToken> {
    return this.issue(audience, subject, {
      amr: [...amr],
      sid,
      org_id: organizationId,
      membership_version: membershipVersion,
    });
  }

  /** OIDC ID token for the client (audience = client_id), bound to the session and nonce. */
  async idToken(
    clientId: string,
    subject: string,
    sid: string,
    nonce: string | null,
  ): Promise<string> {
    const claims: Record<string, unknown> = { sid, auth_time: Math.floor(Date.now() / 1000) };
    if (nonce) claims.nonce = nonce;
    return this.signer.sign(claims, {
      issuer: this.issuer,
      audience: clientId,
      subject,
      ttlSeconds: ACCESS_TOKEN_TTL_SECONDS,
      jwtId: randomUUID(),
    });
  }

  /** Current key first, then retired keys still inside the overlap window. */
  async jwks(): Promise<JSONWebKeySet> {
    const current = await this.signer.publicJwk();
    const kids = new Set([current.kid]);
    const previous = this.previousKeys.filter((k) => {
      if (kids.has(k.kid)) return false;
      kids.add(k.kid);
      return true;
    });
    return { keys: [current, ...previous] };
  }

  get issuerUrl(): string {
    return this.issuer;
  }
}
