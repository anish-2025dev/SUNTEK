import { sql, type Kysely, type Transaction } from 'kysely';
import type { Database } from '@suntek/umbrella-db';

type Db = Kysely<Database> | Transaction<Database>;

/** Active memberships of an identity in organizations that can sign in. */
export async function listOrganizations(db: Db, identityId: string) {
  return db
    .selectFrom('umbrella.organization_memberships as m')
    .innerJoin('umbrella.organizations as o', 'o.organization_id', 'm.organization_id')
    .select(['o.organization_id', 'o.display_name', 'm.is_owner'])
    .where('m.identity_id', '=', identityId)
    .where('m.status', '=', 'active')
    .where('o.status', '=', 'active')
    .orderBy('o.display_name')
    .limit(200)
    .execute();
}

export async function findActiveMembership(db: Db, identityId: string, organizationId: string) {
  return db
    .selectFrom('umbrella.organization_memberships as m')
    .innerJoin('umbrella.organizations as o', 'o.organization_id', 'm.organization_id')
    .select([
      'm.membership_id',
      'm.membership_version',
      'm.is_owner',
      'o.status as org_status',
      'm.status',
    ])
    .where('m.identity_id', '=', identityId)
    .where('m.organization_id', '=', organizationId)
    .executeTakeFirst();
}

/**
 * MFA is mandatory for owners and admins of any active membership, and for members holding a role
 * whose product catalog marks it `mfaRequired` (owner decision Q-8).
 */
export async function requiresMfa(db: Db, identityId: string): Promise<boolean> {
  const row = await db
    .selectFrom('umbrella.organization_memberships as m')
    .leftJoin('umbrella.membership_roles as mr', 'mr.membership_id', 'm.membership_id')
    .leftJoin('umbrella.roles as r', 'r.role_id', 'mr.role_id')
    .select(
      sql<boolean>`bool_or(m.is_owner or m.is_admin or coalesce((r.mfa_required and r.retired_at is null) or r.role_key in ('admin', 'org_admin'), false))`.as(
        'required',
      ),
    )
    .where('m.identity_id', '=', identityId)
    .where('m.status', '=', 'active')
    .executeTakeFirst();
  return row?.required === true;
}

export async function findTotp(db: Db, identityId: string) {
  return db
    .selectFrom('identity.totp_factors')
    .select(['secret_ciphertext', 'confirmed_at', 'last_used_step'])
    .where('identity_id', '=', identityId)
    .executeTakeFirst();
}

export async function liveCustomerSession(db: Db, sid: string) {
  return db
    .selectFrom('identity.sessions as s')
    .innerJoin('identity.identities as i', 'i.identity_id', 's.identity_id')
    .select([
      's.sid',
      's.identity_id',
      's.organization_id',
      's.parent_sid',
      's.token_family_id',
      's.expires_at',
      's.mfa_verified_at',
      'i.issuer_subject',
      'i.status as identity_status',
    ])
    .where('s.sid', '=', sid)
    .where('s.revoked_at', 'is', null)
    .where('s.expires_at', '>', sql<Date>`now()`)
    .executeTakeFirst();
}
