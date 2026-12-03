import { sql, type Kysely, type Transaction } from 'kysely';
import type { Database, SessionKind } from '@suntek/umbrella-db';

/** SQL for both session tables (customer `identity.sessions`, operator `identity.platform_admin_sessions`). */
type Db = Kysely<Database> | Transaction<Database>;

export interface LockedSession {
  sid: string;
  tokenFamilyId: string;
  refreshTokenHash: Buffer | null;
  live: boolean;
  /** Customer only. */
  identityId: string | null;
  organizationId: string | null;
  membershipId: string | null;
  parentSid: string | null;
  /** Operator only. */
  adminId: string | null;
  expiresAt: Date;
  /** The session passed a second factor (customer `mfa_verified_at`; operators always). */
  mfaVerified: boolean;
}

export async function lockByHash(trx: Transaction<Database>, kind: SessionKind, hash: Buffer) {
  return kind === 'customer'
    ? toCustomer(
        await trx
          .selectFrom('identity.sessions')
          .selectAll()
          .select(sql<boolean>`revoked_at is null and expires_at > now()`.as('live'))
          .where('refresh_token_hash', '=', hash)
          .forUpdate()
          .executeTakeFirst(),
      )
    : toOperator(
        await trx
          .selectFrom('identity.platform_admin_sessions')
          .selectAll()
          .select(sql<boolean>`revoked_at is null and expires_at > now()`.as('live'))
          .where('refresh_token_hash', '=', hash)
          .forUpdate()
          .executeTakeFirst(),
      );
}

export async function lockBySid(trx: Transaction<Database>, kind: SessionKind, sid: string) {
  return kind === 'customer'
    ? toCustomer(
        await trx
          .selectFrom('identity.sessions')
          .selectAll()
          .select(sql<boolean>`revoked_at is null and expires_at > now()`.as('live'))
          .where('sid', '=', sid)
          .forUpdate()
          .executeTakeFirst(),
      )
    : toOperator(
        await trx
          .selectFrom('identity.platform_admin_sessions')
          .selectAll()
          .select(sql<boolean>`revoked_at is null and expires_at > now()`.as('live'))
          .where('sid', '=', sid)
          .forUpdate()
          .executeTakeFirst(),
      );
}

interface CustomerRow {
  sid: string;
  token_family_id: string;
  refresh_token_hash: Buffer | null;
  live: boolean;
  identity_id: string;
  organization_id: string | null;
  membership_id: string | null;
  parent_sid: string | null;
  expires_at: Date;
  mfa_verified_at: Date | null;
}
function toCustomer(r: CustomerRow | undefined): LockedSession | null {
  if (!r) return null;
  return {
    sid: r.sid,
    tokenFamilyId: r.token_family_id,
    refreshTokenHash: r.refresh_token_hash,
    live: r.live,
    identityId: r.identity_id,
    organizationId: r.organization_id,
    membershipId: r.membership_id,
    parentSid: r.parent_sid,
    adminId: null,
    expiresAt: r.expires_at,
    mfaVerified: r.mfa_verified_at !== null,
  };
}
interface OperatorRow {
  sid: string;
  token_family_id: string;
  refresh_token_hash: Buffer | null;
  live: boolean;
  admin_id: string;
  expires_at: Date;
}
function toOperator(r: OperatorRow | undefined): LockedSession | null {
  if (!r) return null;
  return {
    sid: r.sid,
    tokenFamilyId: r.token_family_id,
    refreshTokenHash: r.refresh_token_hash,
    live: r.live,
    identityId: null,
    organizationId: null,
    membershipId: null,
    parentSid: null,
    adminId: r.admin_id,
    expiresAt: r.expires_at,
    mfaVerified: true,
  };
}

export async function setRefreshHash(
  trx: Transaction<Database>,
  kind: SessionKind,
  sid: string,
  hash: Buffer,
): Promise<void> {
  if (kind === 'customer') {
    await trx
      .updateTable('identity.sessions')
      .set({ refresh_token_hash: hash, rotated_at: sql`now()`, last_seen_at: sql`now()` })
      .where('sid', '=', sid)
      .execute();
  } else {
    await trx
      .updateTable('identity.platform_admin_sessions')
      .set({ refresh_token_hash: hash, rotated_at: sql`now()`, last_seen_at: sql`now()` })
      .where('sid', '=', sid)
      .execute();
  }
}

export async function findConsumed(trx: Db, hash: Buffer) {
  return trx
    .selectFrom('identity.consumed_refresh_tokens')
    .select(['sid', 'token_family_id', 'session_kind'])
    .where('token_hash', '=', hash)
    .executeTakeFirst();
}

export async function recordRotation(
  trx: Transaction<Database>,
  row: {
    kind: SessionKind;
    sid: string;
    familyId: string;
    oldHash: Buffer;
    clientOpId: string;
    successorCiphertext: Buffer;
  },
): Promise<void> {
  await trx
    .insertInto('identity.consumed_refresh_tokens')
    .values({
      token_hash: row.oldHash,
      session_kind: row.kind,
      sid: row.sid,
      token_family_id: row.familyId,
    })
    .execute();
  await trx
    .insertInto('identity.refresh_rotations')
    .values({
      session_kind: row.kind,
      sid: row.sid,
      token_family_id: row.familyId,
      old_hash: row.oldHash,
      client_op_id: row.clientOpId,
      successor_ciphertext: row.successorCiphertext,
    })
    .execute();
}

/** The rotation recorded for this (old token, client op) within the replay window. */
export async function findRecentRotation(
  trx: Db,
  oldHash: Buffer,
  clientOpId: string,
  windowSeconds: number,
) {
  return trx
    .selectFrom('identity.refresh_rotations')
    .select(['sid', 'successor_ciphertext'])
    .where('old_hash', '=', oldHash)
    .where('client_op_id', '=', clientOpId)
    .where('created_at', '>', sql<Date>`now() - make_interval(secs => ${windowSeconds})`)
    .executeTakeFirst();
}

/**
 * Revokes sessions and returns the affected sids. For customers, revoking a session also revokes its
 * org-scoped children (a parent SSO session owns them).
 */
export async function revokeSessions(
  trx: Transaction<Database>,
  kind: SessionKind,
  where: { familyId?: string; sid?: string; identityId?: string; adminId?: string },
  reason: string,
): Promise<string[]> {
  if (kind === 'operator') {
    let q = trx
      .updateTable('identity.platform_admin_sessions')
      .set({ revoked_at: sql`now()`, revoke_reason: reason, refresh_token_hash: null })
      .where('revoked_at', 'is', null);
    if (where.familyId) q = q.where('token_family_id', '=', where.familyId);
    if (where.sid) q = q.where('sid', '=', where.sid);
    if (where.adminId) q = q.where('admin_id', '=', where.adminId);
    return (await q.returning('sid').execute()).map((r) => r.sid);
  }
  let roots = trx
    .updateTable('identity.sessions')
    .set({ revoked_at: sql`now()`, revoke_reason: reason, refresh_token_hash: null })
    .where('revoked_at', 'is', null);
  if (where.familyId) roots = roots.where('token_family_id', '=', where.familyId);
  if (where.sid) roots = roots.where('sid', '=', where.sid);
  if (where.identityId) roots = roots.where('identity_id', '=', where.identityId);
  const revoked = (await roots.returning('sid').execute()).map((r) => r.sid);
  if (revoked.length === 0) return revoked;
  const children = await trx
    .updateTable('identity.sessions')
    .set({ revoked_at: sql`now()`, revoke_reason: reason, refresh_token_hash: null })
    .where('revoked_at', 'is', null)
    .where('parent_sid', 'in', revoked)
    .returning('sid')
    .execute();
  return [...revoked, ...children.map((r) => r.sid)];
}
