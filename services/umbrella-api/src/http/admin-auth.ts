import type { FastifyRequest, onRequestAsyncHookHandler } from 'fastify';
import { sql, type Kysely } from 'kysely';
import { AppError } from '@suntek/contracts';
import type { JwtVerifier } from '@suntek/key-signer';
import { isUuid } from '@suntek/tenant-db';
import type { Database } from '@suntek/umbrella-db';

export const ADMIN_ROLES = ['super_admin', 'billing_ops', 'support_ops', 'auditor'] as const;
export type AdminRole = (typeof ADMIN_ROLES)[number];

export interface AdminAuthOptions {
  verifier: JwtVerifier;
  issuer: string;
  audience: string;
}

export interface AdminPrincipal {
  adminId: string;
  identityId: string;
  role: AdminRole;
  sid: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    admin: AdminPrincipal | null;
  }
}

export type AdminGuard = (roles: readonly AdminRole[]) => onRequestAsyncHookHandler;

/** OpenAPI security requirement for operator routes. */
export const ADMIN_SECURITY = [{ adminBearer: [] }];

const BEARER = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/;
const MAX_ACCESS_TTL_SECONDS = 900;

/**
 * Operator console authentication (V4 §8): an ES256 access token for the console audience, bound
 * to a live, MFA-verified `platform_admin_sessions` row of an active admin. The session check makes
 * revocation authoritative even before the Redis revocation cache exists (Sprint 2).
 * Runs in `onRequest`, so unauthenticated callers never reach body validation.
 */
export function createAdminGuard(
  db: Kysely<Database>,
  options: AdminAuthOptions | undefined,
): AdminGuard {
  return (roles) => async (req: FastifyRequest) => {
    if (!options) throw new AppError('UNAUTHORIZED', 'Operator authentication is not configured');
    const match = BEARER.exec(req.headers.authorization ?? '');
    const token = match?.[1];
    if (!token) throw new AppError('UNAUTHORIZED', 'Bearer token required');

    const result = await options.verifier.verify(token, {
      issuer: options.issuer,
      audience: options.audience,
      requiredClaims: ['sid', 'adm'],
      maxLifetimeSeconds: MAX_ACCESS_TTL_SECONDS,
      type: 'JWT',
    });
    if (!result.ok) throw new AppError('UNAUTHORIZED', 'Invalid or expired token');
    const { sid, adm } = result.payload;
    if (!isUuid(sid) || !isUuid(adm)) throw new AppError('UNAUTHORIZED', 'Invalid token claims');

    let row;
    try {
      row = await db
        .selectFrom('identity.platform_admin_sessions as s')
        .innerJoin('identity.platform_admins as a', 'a.admin_id', 's.admin_id')
        .select(['a.admin_id', 'a.identity_id', 'a.admin_role'])
        .where('s.sid', '=', sid)
        .where('s.admin_id', '=', adm)
        .where('s.revoked_at', 'is', null)
        .where('s.mfa_verified_at', 'is not', null)
        .where('s.expires_at', '>', sql<Date>`now()`)
        .where('a.status', '=', 'active')
        .executeTakeFirst();
    } catch (err) {
      req.log.warn({ err }, 'admin session lookup failed');
      throw new AppError('DEPENDENCY_UNAVAILABLE', 'Session store unavailable');
    }
    if (!row) throw new AppError('UNAUTHORIZED', 'Session is not active');
    if (!roles.includes(row.admin_role)) {
      throw new AppError('FORBIDDEN', 'Operator role is not permitted for this action');
    }
    req.admin = { adminId: row.admin_id, identityId: row.identity_id, role: row.admin_role, sid };
  };
}

/** The authenticated operator. Only call from routes protected by the guard. */
export function principal(req: FastifyRequest): AdminPrincipal {
  if (!req.admin) throw new AppError('UNAUTHORIZED', 'Not authenticated');
  return req.admin;
}
