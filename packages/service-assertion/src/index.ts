import { createHash, randomUUID } from 'node:crypto';
import type { ISigner, JwtVerifier } from '@suntek/key-signer';

/** `typ` header that distinguishes service assertions from user access tokens. */
export const ASSERTION_TYPE = 'suntek-assertion+jwt';
/** Owner decision 3 / V4 §8: assertions live at most 30 s; verifiers allow ±5 s skew. */
export const MAX_ASSERTION_TTL_SECONDS = 30;
export const ASSERTION_CLOCK_SKEW_SECONDS = 5;
export const ASSERTION_HEADER = 'x-service-assertion';

export interface AssertionContext {
  /** Gateway/service identity issuing the assertion (e.g. `https://gateway.suntek.internal`). */
  issuer: string;
  /** Downstream audience, e.g. `umbrella-api`, `suntek-hrs-api`, `healthos-api`. */
  audience: string;
  /** Opaque end-user subject (`issuer_subject`) or the calling workload. */
  subject: string;
  method: string;
  /** Path including the query string, exactly as forwarded. */
  path: string;
  body: Buffer | string | undefined;
  sid?: string;
  organizationId?: string;
  membershipVersion?: number;
  /** Extra non-sensitive claims (`adm`, `scope`, …). Never PII. */
  extra?: Record<string, string | number | boolean>;
}

export function bodySha256(body: Buffer | string | undefined): string {
  return createHash('sha256')
    .update(body ?? '')
    .digest('base64url');
}

export async function mintAssertion(
  signer: ISigner,
  ctx: AssertionContext,
  ttlSeconds = MAX_ASSERTION_TTL_SECONDS,
): Promise<string> {
  if (ttlSeconds > MAX_ASSERTION_TTL_SECONDS) throw new Error('assertion TTL exceeds 30 s');
  const claims: Record<string, unknown> = {
    ...ctx.extra,
    htm: ctx.method.toUpperCase(),
    htu: ctx.path,
    bsh: bodySha256(ctx.body),
  };
  if (ctx.sid !== undefined) claims.sid = ctx.sid;
  if (ctx.organizationId !== undefined) claims.org_id = ctx.organizationId;
  if (ctx.membershipVersion !== undefined) claims.membership_version = ctx.membershipVersion;
  return signer.sign(claims, {
    issuer: ctx.issuer,
    audience: ctx.audience,
    subject: ctx.subject,
    ttlSeconds,
    jwtId: randomUUID(),
    type: ASSERTION_TYPE,
  });
}

/** One-time `jti` acceptance; `@suntek/redis-kit` `ReplayCache` implements this. */
export interface ReplayGuard {
  firstUse(jti: string, ttlMs: number): Promise<boolean>;
}

export interface VerifiedAssertion {
  subject: string;
  issuer: string;
  sid: string | null;
  organizationId: string | null;
  membershipVersion: number | null;
  claims: Record<string, unknown>;
}

export type AssertionFailure =
  'missing' | 'invalid' | 'expired' | 'binding' | 'replayed' | 'issuer' | 'unavailable';

export type AssertionResult =
  { ok: true; assertion: VerifiedAssertion } | { ok: false; reason: AssertionFailure };

/** An accepted issuer bound to its own key set: a key of one issuer never verifies another. */
export interface TrustedIssuer {
  issuer: string;
  verifier: JwtVerifier;
}

export type AssertionVerifierOptions = {
  audience: string;
  replay: ReplayGuard;
} & (
  | {
      /** One key set shared by these issuers (single trusted signer, e.g. the gateway). */
      verifier: JwtVerifier;
      issuers: readonly string[];
    }
  | {
      /** Several signers (gateway and peer services), each verified only with its own keys. */
      trusted: readonly TrustedIssuer[];
    }
);

/**
 * Downstream verification (V4 §8): ES256 signature with a pinned `typ`, ≤ 30 s lifetime, `aud`,
 * method + path + body hash binding, then single-use `jti`. Replay-store errors fail closed.
 */
export class AssertionVerifier {
  private readonly trusted: readonly TrustedIssuer[];

  constructor(private readonly options: AssertionVerifierOptions) {
    this.trusted =
      'trusted' in options
        ? options.trusted
        : options.issuers.map((issuer) => ({ issuer, verifier: options.verifier }));
    if (new Set(this.trusted.map((t) => t.issuer)).size !== this.trusted.length) {
      throw new Error('duplicate trusted issuer');
    }
  }

  async verify(
    token: string | undefined,
    request: { method: string; path: string; body: Buffer | string | undefined },
  ): Promise<AssertionResult> {
    if (!token) return { ok: false, reason: 'missing' };
    let lastReason: AssertionFailure = 'invalid';
    for (const { issuer, verifier } of this.trusted) {
      const result = await verifier.verify(token, {
        issuer,
        audience: this.options.audience,
        type: ASSERTION_TYPE,
        maxLifetimeSeconds: MAX_ASSERTION_TTL_SECONDS,
        clockToleranceSeconds: ASSERTION_CLOCK_SKEW_SECONDS,
        requiredClaims: ['htm', 'htu', 'bsh'],
      });
      if (!result.ok) {
        lastReason =
          result.reason === 'expired'
            ? 'expired'
            : result.reason === 'claims'
              ? 'issuer'
              : 'invalid';
        continue;
      }
      const p = result.payload as Record<string, unknown>;
      if (
        p.htm !== request.method.toUpperCase() ||
        p.htu !== request.path ||
        p.bsh !== bodySha256(request.body)
      ) {
        return { ok: false, reason: 'binding' };
      }
      const jti = String(p.jti);
      const exp = Number(p.exp);
      const ttlMs = Math.max(1, (exp + ASSERTION_CLOCK_SKEW_SECONDS) * 1000 - Date.now());
      let first: boolean;
      try {
        first = await this.options.replay.firstUse(jti, ttlMs);
      } catch {
        return { ok: false, reason: 'unavailable' };
      }
      if (!first) return { ok: false, reason: 'replayed' };
      return {
        ok: true,
        assertion: {
          subject: String(p.sub),
          issuer,
          sid: typeof p.sid === 'string' ? p.sid : null,
          organizationId: typeof p.org_id === 'string' ? p.org_id : null,
          membershipVersion: typeof p.membership_version === 'number' ? p.membership_version : null,
          claims: p,
        },
      };
    }
    return { ok: false, reason: lastReason };
  }
}
