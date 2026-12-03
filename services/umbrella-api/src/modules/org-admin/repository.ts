import { sql, type Selectable, type Transaction } from 'kysely';
import type { KeysetCursor } from '@suntek/contracts';
import type { BranchesTable, Database } from '@suntek/umbrella-db';
import { afterCursor, cursorTimestamp } from '../../http/pagination.js';

type Trx = Transaction<Database>;
export type BranchRow = Selectable<BranchesTable>;

export async function listBranches(
  trx: Trx,
  organizationId: string,
  limit: number,
  cursor: KeysetCursor | undefined,
): Promise<(BranchRow & { cursor_ts: string })[]> {
  let q = trx
    .selectFrom('umbrella.branches')
    .selectAll()
    .select(cursorTimestamp('created_at').as('cursor_ts'))
    .where('organization_id', '=', organizationId)
    .orderBy('created_at', 'asc')
    .orderBy('branch_id', 'asc')
    .limit(limit + 1);
  if (cursor) q = q.where(afterCursor('created_at', 'branch_id', cursor, 'asc'));
  return q.execute();
}

export async function insertBranch(
  trx: Trx,
  v: { organizationId: string; branchKey: string; displayName: string },
): Promise<BranchRow | undefined> {
  return trx
    .insertInto('umbrella.branches')
    .values({
      organization_id: v.organizationId,
      branch_key: v.branchKey,
      display_name: v.displayName,
    })
    .onConflict((oc) => oc.columns(['organization_id', 'branch_key']).doNothing())
    .returningAll()
    .executeTakeFirst();
}

export async function findBranch(trx: Trx, organizationId: string, branchId: string, lock = false) {
  const q = trx
    .selectFrom('umbrella.branches')
    .selectAll()
    .where('organization_id', '=', organizationId)
    .where('branch_id', '=', branchId);
  return (lock ? q.forUpdate() : q).executeTakeFirst();
}

export async function updateBranch(
  trx: Trx,
  organizationId: string,
  branchId: string,
  expectedVersion: number,
  set: { display_name?: string; status?: 'active' | 'inactive' | 'closed' },
): Promise<BranchRow | undefined> {
  return trx
    .updateTable('umbrella.branches')
    .set({ ...set, version: sql<string>`version + 1`, updated_at: sql<Date>`now()` })
    .where('organization_id', '=', organizationId)
    .where('branch_id', '=', branchId)
    .where('version', '=', String(expectedVersion))
    .returningAll()
    .executeTakeFirst();
}

const MEMBER_COLUMNS = [
  'm.membership_id',
  'm.identity_id',
  'm.status',
  'm.is_owner',
  'm.is_admin',
  'm.membership_version',
  'm.display_name_ciphertext',
  'm.created_at',
  'd.email_ciphertext',
  'd.phone_ciphertext',
  'd.phone_verified',
  'd.has_password',
] as const;

function members(trx: Trx, organizationId: string) {
  return trx
    .selectFrom('umbrella.organization_memberships as m')
    .innerJoin('umbrella.member_directory as d', 'd.membership_id', 'm.membership_id')
    .select(MEMBER_COLUMNS)
    .where('m.organization_id', '=', organizationId);
}

export async function listMembers(
  trx: Trx,
  organizationId: string,
  limit: number,
  cursor: KeysetCursor | undefined,
) {
  let q = members(trx, organizationId)
    .select(cursorTimestamp('m.created_at').as('cursor_ts'))
    .where('m.status', '!=', 'removed')
    .orderBy('m.created_at', 'asc')
    .orderBy('m.membership_id', 'asc')
    .limit(limit + 1);
  if (cursor) q = q.where(afterCursor('m.created_at', 'm.membership_id', cursor, 'asc'));
  return q.execute();
}
export type MemberRow = Awaited<ReturnType<typeof listMembers>>[number];

export async function findMember(trx: Trx, organizationId: string, membershipId: string) {
  return members(trx, organizationId)
    .select(cursorTimestamp('m.created_at').as('cursor_ts'))
    .where('m.membership_id', '=', membershipId)
    .executeTakeFirst();
}

/** Locks the membership row: grants and member changes serialize per member (version checked). */
export async function lockMember(trx: Trx, organizationId: string, membershipId: string) {
  const row = await trx
    .selectFrom('umbrella.organization_memberships')
    .select(['membership_id', 'status', 'is_owner', 'is_admin', 'membership_version'])
    .where('organization_id', '=', organizationId)
    .where('membership_id', '=', membershipId)
    .forUpdate()
    .executeTakeFirst();
  if (!row) return undefined;
  const d = await trx
    .selectFrom('umbrella.member_directory')
    .select('has_password')
    .where('membership_id', '=', membershipId)
    .executeTakeFirst();
  return { ...row, has_password: d?.has_password ?? false };
}

export async function insertInvitedMember(
  trx: Trx,
  v: {
    organizationId: string;
    identityId: string;
    invitedBy: string | null;
    displayNameCt: Buffer | null;
  },
  membershipId: string,
) {
  return trx
    .insertInto('umbrella.organization_memberships')
    .values({
      membership_id: membershipId,
      organization_id: v.organizationId,
      identity_id: v.identityId,
      status: 'invited',
      is_owner: false,
      invited_by: v.invitedBy,
      display_name_ciphertext: v.displayNameCt,
    })
    .onConflict((oc) => oc.columns(['organization_id', 'identity_id']).doNothing())
    .returning(['membership_id', 'membership_version'])
    .executeTakeFirst();
}

export async function existingMembership(trx: Trx, organizationId: string, identityId: string) {
  return trx
    .selectFrom('umbrella.organization_memberships')
    .select(['membership_id', 'status'])
    .where('organization_id', '=', organizationId)
    .where('identity_id', '=', identityId)
    .executeTakeFirst();
}

export async function provisionPhoneIdentity(
  trx: Trx,
  v: { identityId: string; subject: string; phoneCt: Buffer; phoneHash: Buffer },
): Promise<string> {
  const r = await sql<{
    id: string;
  }>`select umbrella.provision_phone_identity(${v.identityId}::uuid, ${v.subject}, ${v.phoneCt}, ${v.phoneHash}) as id`.execute(
    trx,
  );
  const id = r.rows[0]?.id;
  if (!id) throw new Error('phone identity provisioning returned nothing');
  return id;
}

export async function revokeMemberSessions(
  trx: Trx,
  membershipId: string,
  reason: 'membership_removed' | 'membership_suspended',
): Promise<string[]> {
  const r = await sql<{
    sid: string;
  }>`select umbrella.revoke_member_sessions(${membershipId}::uuid, ${reason}) as sid`.execute(trx);
  return r.rows.map((x) => x.sid);
}

/** Products this organization is subscribed to and can use roles of (non-terminal states). */
export async function subscribedProducts(trx: Trx, organizationId: string) {
  return trx
    .selectFrom('umbrella.subscriptions as s')
    .innerJoin('umbrella.products as p', 'p.product_id', 's.product_id')
    .select([
      'p.product_id',
      'p.product_key',
      'p.display_name',
      'p.active_access_catalog_id',
      's.state',
    ])
    .where('s.organization_id', '=', organizationId)
    .where('s.state', 'not in', ['deactivated', 'archived_deleted'])
    .orderBy('p.product_key')
    .execute();
}

export async function listRoles(trx: Trx, organizationId: string, productId: string) {
  return trx
    .selectFrom('umbrella.roles')
    .select(['role_id', 'role_key', 'display_name', 'mfa_required', 'owner_only'])
    .where('organization_id', '=', organizationId)
    .where('product_id', '=', productId)
    .where('retired_at', 'is', null)
    .orderBy('role_key')
    .execute();
}

export async function findRole(trx: Trx, organizationId: string, roleId: string) {
  return trx
    .selectFrom('umbrella.roles as r')
    .innerJoin('umbrella.products as p', 'p.product_id', 'r.product_id')
    .select([
      'r.role_id',
      'r.product_id',
      'r.role_key',
      'r.owner_only',
      'r.mfa_required',
      'r.retired_at',
      'p.product_key',
    ])
    .where('r.organization_id', '=', organizationId)
    .where('r.role_id', '=', roleId)
    .executeTakeFirst();
}

export async function listGrants(trx: Trx, organizationId: string, membershipId: string) {
  return trx
    .selectFrom('umbrella.membership_roles as mr')
    .innerJoin('umbrella.roles as r', 'r.role_id', 'mr.role_id')
    .innerJoin('umbrella.products as p', 'p.product_id', 'mr.product_id')
    .select([
      'mr.membership_role_id',
      'mr.role_id',
      'mr.branch_id',
      'mr.expires_at',
      'r.role_key',
      'r.display_name',
      'r.retired_at',
      'p.product_key',
    ])
    .where('mr.organization_id', '=', organizationId)
    .where('mr.membership_id', '=', membershipId)
    .orderBy('p.product_key')
    .orderBy('r.role_key')
    .limit(500)
    .execute();
}

export async function insertGrant(
  trx: Trx,
  v: {
    organizationId: string;
    productId: string;
    membershipId: string;
    roleId: string;
    branchId: string | null;
    grantedBy: string | null;
    expiresAt: string | null;
  },
) {
  return trx
    .insertInto('umbrella.membership_roles')
    .values({
      organization_id: v.organizationId,
      product_id: v.productId,
      membership_id: v.membershipId,
      role_id: v.roleId,
      branch_id: v.branchId,
      granted_by: v.grantedBy,
      expires_at: v.expiresAt,
    })
    .onConflict((oc) => oc.doNothing())
    .returning(['membership_role_id'])
    .executeTakeFirst();
}

export async function deleteGrant(
  trx: Trx,
  organizationId: string,
  membershipId: string,
  membershipRoleId: string,
) {
  return trx
    .deleteFrom('umbrella.membership_roles')
    .where('organization_id', '=', organizationId)
    .where('membership_id', '=', membershipId)
    .where('membership_role_id', '=', membershipRoleId)
    .returning(['membership_role_id', 'role_id', 'branch_id', 'product_id'])
    .executeTakeFirst();
}

export async function currentVersion(trx: Trx, organizationId: string, membershipId: string) {
  const r = await trx
    .selectFrom('umbrella.organization_memberships')
    .select('membership_version')
    .where('organization_id', '=', organizationId)
    .where('membership_id', '=', membershipId)
    .executeTakeFirstOrThrow();
  return Number(r.membership_version);
}
