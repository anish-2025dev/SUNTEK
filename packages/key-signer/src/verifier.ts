import {
  createLocalJWKSet,
  createRemoteJWKSet,
  jwtVerify,
  type JSONWebKeySet,
  type JWK,
  type JWTPayload,
  type JWTVerifyGetKey,
} from 'jose';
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
  | { ok: false; reason: 'invalid' | 'expired' | 'claims' | 'unavailable' };

/** A JWKS published by another service, fetched over HTTPS with bounded timeouts and caching. */
export interface RemoteJwksOptions {
  url: URL;
  /** Per-fetch timeout (default 2 s). */
  timeoutMs?: number;
  /** Minimum time between refetches triggered by an unknown `kid` (default 30 s). */
  cooldownMs?: number;
  /** Maximum age of the cached key set (default 10 min). */
  cacheMaxAgeMs?: number;
}

/** jose error codes meaning "the key set could not be obtained", not "the token is bad". */
const UNAVAILABLE_CODES = new Set(['ERR_JWKS_TIMEOUT', 'ERR_JOSE_GENERIC']);

/**
 * Verifies ES256 JWTs against a JWKS that may hold several overlapping `kid`s (rotation).
 * `alg` is pinned to ES256, so `none` and algorithm substitution (e.g. HS256 with the public key)
 * are rejected.
 */
export class JwtVerifier {
  private readonly keySet: JWTVerifyGetKey;

  constructor(jwks: JSONWebKeySet | readonly JWK[] | RemoteJwksOptions) {
    if ('url' in jwks) {
      this.keySet = createRemoteJWKSet(jwks.url, {
        timeoutDuration: jwks.timeoutMs ?? 2_000,
        cooldownDuration: jwks.cooldownMs ?? 30_000,
        cacheMaxAge: jwks.cacheMaxAgeMs ?? 600_000,
      });
      return;
    }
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
      // Remote key set unreachable (timeout, network, bad response): callers fail closed with 503.
      if (code === undefined || UNAVAILABLE_CODES.has(code))
        return { ok: false, reason: 'unavailable' };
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
