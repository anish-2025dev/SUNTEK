import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { AppError } from '@suntek/contracts';
import { isUuid, withTenant } from '@suntek/tenant-db';
import type { Database } from '@suntek/umbrella-db';

/** The verified staff member behind a `/v1/me/*` request (staff shell, plan C8). */
export interface MemberPrincipal {
  organizationId: string;
  identityId: string;
  membershipId: string;
  sid: string;
  isOwner: boolean;
  /** Organization admin (runs branches, members and product roles; not owners or other admins). */
  isAdmin: boolean;
  /** Current membership version (optimistic concurrency for member self-changes). */
  membershipVersion: number;
  /** Second factor in this session (gateway `mfa` claim from the token's `amr`). */
  mfa: boolean;
}

declare module 'fastify' {
  interface FastifyRequest {
    member: MemberPrincipal | null;
  }
}

export type MemberGuard = (req: FastifyRequest, reply: FastifyReply) => Promise<void>;

/**
 * Member routes trust nothing but the gateway assertion (V4 §8): it names the opaque subject, the
 * session, the organization and the membership version the token was minted for. The guard runs
 * after assertion verification (`preHandler`) and re-checks the database under the tenant role
 * with RLS (`withTenant`): session live and bound to this membership, identity active, membership
 * active at the same version, organization active. Any mismatch is 401 (the shell refreshes);
 * a suspended organization is 403 ORGANIZATION_SUSPENDED. Without assertions: always 401.
 */
export function createMemberGuard(tenant: Kysely<Database>): MemberGuard {
  return async (req) => {
    const a = req.serviceAssertion;
    const sid = a?.sid;
    const organizationId = a?.organizationId;
    const membershipVersion = a?.membershipVersion;
    if (!a || !isUuid(sid) || !isUuid(organizationId) || typeof membershipVersion !== 'number') {
      throw new AppError('UNAUTHORIZED', 'Member context required');
    }
    const row = await withTenant(tenant, organizationId, (trx) =>
      trx
        .selectFrom('umbrella.member_session_context as s')
        .innerJoin('umbrella.organization_memberships as m', 'm.membership_id', 's.membership_id')
        .innerJoin('umbrella.organizations as o', 'o.organization_id', 'm.organization_id')
        .select([
          'm.membership_id',
          'm.identity_id',
          'm.is_owner',
          'm.is_admin',
          'm.membership_version',
          'm.status as membership_status',
          's.identity_status',
          'o.status as org_status',
        ])
        .where('s.sid', '=', sid)
        .where('s.issuer_subject', '=', a.subject)
        .executeTakeFirst(),
    );
    if (
      row?.identity_status !== 'active' ||
      row.membership_status !== 'active' ||
      Number(row.membership_version) !== membershipVersion
    ) {
      throw new AppError('UNAUTHORIZED', 'Session or membership is no longer valid');
    }
    if (row.org_status !== 'active') {
      throw new AppError('ORGANIZATION_SUSPENDED', 'This organization is suspended');
    }
    req.member = {
      organizationId,
      identityId: row.identity_id,
      membershipId: row.membership_id,
      sid,
      isOwner: row.is_owner,
      isAdmin: row.is_admin,
      membershipVersion,
      mfa: a.claims.mfa === true,
    };
  };
}

export function member(req: FastifyRequest): MemberPrincipal {
  if (!req.member) throw new AppError('UNAUTHORIZED', 'Member context required');
  return req.member;
}

/** Step-up for legally binding actions (plan B4): organization owner in an MFA session. */
export function requireOwnerWithMfa(m: MemberPrincipal): void {
  if (!m.isOwner) throw new AppError('FORBIDDEN', 'Only an organization owner can do this');
  if (!m.mfa) {
    throw new AppError('FORBIDDEN', 'Sign in with your second factor to do this', {
      details: { reason: 'mfa_required' },
    });
  }
}

/** Organization administration: an owner or admin in an MFA session (Q-8). */
export function requireAdminWithMfa(m: MemberPrincipal): void {
  if (!m.isOwner && !m.isAdmin) {
    throw new AppError('FORBIDDEN', 'Only organization owners and admins can do this');
  }
  if (!m.mfa) {
    throw new AppError('FORBIDDEN', 'Sign in with your second factor to do this', {
      details: { reason: 'mfa_required' },
    });
  }
}
