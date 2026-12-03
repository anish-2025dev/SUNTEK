import { createLocalJWKSet, jwtVerify, type JSONWebKeySet, type JWK, type JWTPayload } from 'jose';
import { SIGNING_ALG } from './signer.js';

export interface VerifyOptions {
  issuer: string;
  audience: string;
  /** Claims that must be present (e.g. sid, jti, org_id, membership_version). */
  requiredClaims?: readonly string[];
  /** Reject tokens whose exp - iat exceeds this. */
  maxLifetimeSeconds?: number;
  clockToleranceSeconds?: number;
  /** Expected `typ` header. */
  type?: string;
}

export type VerifyResult =
  | { ok: true; payload: JWTPayload; kid: string }
  | { ok: false; reason: 'invalid' | 'expired' | 'claims' };

/**
 * Verifies ES256 JWTs against a JWKS that may hold several overlapping `kid`s (rotation).
 * `alg` is pinned to ES256, so `none` and algorithm substitution (e.g. HS256 with the public key)
 * are rejected.
 */
export class JwtVerifier {
  private readonly keySet: ReturnType<typeof createLocalJWKSet>;

  constructor(jwks: JSONWebKeySet | readonly JWK[]) {
    const keys: JWK[] = isKeyArray(jwks) ? [...jwks] : [...jwks.keys];
    for (const k of keys) {
      if (k.kty !== 'EC' || k.crv !== 'P-256' || !k.kid) {
        throw new Error('JWKS may only contain EC P-256 keys with a kid');
      }
      if ('d' in k) throw new Error('JWKS must not contain private key material');
    }
    this.keySet = createLocalJWKSet({ keys });
  }

  async verify(token: string, options: VerifyOptions): Promise<VerifyResult> {
    try {
      const { payload, protectedHeader } = await jwtVerify(token, this.keySet, {
        algorithms: [SIGNING_ALG],
        issuer: options.issuer,
        audience: options.audience,
        clockTolerance: options.clockToleranceSeconds ?? 5,
        requiredClaims: ['iat', 'exp', 'nbf', 'sub', 'jti', ...(options.requiredClaims ?? [])],
        ...(options.type === undefined ? {} : { typ: options.type }),
      });
      if (
        options.maxLifetimeSeconds !== undefined &&
        (payload.exp ?? 0) - (payload.iat ?? 0) > options.maxLifetimeSeconds
      ) {
        return { ok: false, reason: 'claims' };
      }
      return { ok: true, payload, kid: protectedHeader.kid ?? '' };
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === 'ERR_JWT_EXPIRED') return { ok: false, reason: 'expired' };
      if (code === 'ERR_JWT_CLAIM_VALIDATION_FAILED') return { ok: false, reason: 'claims' };
      return { ok: false, reason: 'invalid' };
    }
  }
}

export async function buildJwks(
  signers: readonly { publicJwk(): Promise<JWK> }[],
): Promise<JSONWebKeySet> {
  return { keys: await Promise.all(signers.map((s) => s.publicJwk())) };
}

function isKeyArray(value: JSONWebKeySet | readonly JWK[]): value is readonly JWK[] {
  return Array.isArray(value);
}
