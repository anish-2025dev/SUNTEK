import { randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { AppError, EVENT_TYPES, membershipActivatedV1 } from '@suntek/contracts';
import { encryptField, lookupHash, sha256 } from '@suntek/crypto-kit';
import { appendAudit, appendOutbox } from '@suntek/umbrella-db';
import type { IdentityDeps } from '../../deps.js';
import { enforceLimits, limiterKey } from '../../security/limits.js';
import { hashPassword, passwordProblems, verifyPassword } from '../../security/passwords.js';

const INVALID = () => new AppError('NOT_FOUND', 'Invitation is invalid or has expired');
export const emailAad = (identityId: string) => `identity.identities.email:${identityId}`;

async function liveInvite(deps: IdentityDeps, token: string) {
  return deps.db
    .selectFrom('umbrella.invites as v')
    .innerJoin('umbrella.organizations as o', 'o.organization_id', 'v.organization_id')
    .select([
      'v.invite_id',
      'v.organization_id',
      'v.intended_email_lookup_hash',
      'v.grants_owner',
      'o.display_name',
      'o.status',
    ])
    .where('v.token_hash', '=', sha256(token))
    .where('v.consumed_at', 'is', null)
    .where('v.revoked_at', 'is', null)
    .where('v.expires_at', '>', sql<Date>`now()`)
    .executeTakeFirst();
}

/** Invite tokens travel only in POST bodies (never URLs or logs; package FR-04). */
export async function inspectInvite(deps: IdentityDeps, token: string, ip: string) {
  await enforceLimits(deps.limiter, [
    { scope: 'invite-inspect-ip', key: limiterKey(ip), limit: 30, windowMs: 15 * 60_000 },
  ]);
  const inv = await liveInvite(deps, token);
  if (inv?.status === 'closed' || !inv) throw INVALID();
  return { organizationName: inv.display_name, grantsOwner: inv.grants_owner };
}

/**
 * Accepts an invitation: an existing identity proves its password; a new one is created with an
 * Argon2id password (hashed before the transaction). Owners must enroll TOTP at first sign-in (Q-8).
 */
export async function acceptInvite(
  deps: IdentityDeps,
  input: { token: string; email: string; password: string },
  ip: string,
  requestId: string,
): Promise<{ organizationId: string; isOwner: boolean; mfaEnrollmentRequired: boolean }> {
  await enforceLimits(deps.limiter, [
    { scope: 'invite-accept-ip', key: limiterKey(ip), limit: 20, windowMs: 15 * 60_000 },
  ]);
  const inv = await liveInvite(deps, input.token);
  if (!inv || inv.status === 'closed') throw INVALID();
  let emailHash: Buffer;
  try {
    emailHash = await lookupHash(deps.secrets, 'email', input.email);
  } catch {
    throw new AppError('VALIDATION_ERROR', 'Invalid email');
  }
  if (inv.intended_email_lookup_hash && !inv.intended_email_lookup_hash.equals(emailHash))
    throw INVALID();

  const existing = await deps.db
    .selectFrom('identity.identities')
    .select(['identity_id', 'password_hash', 'status'])
    .where('email_lookup_hash', '=', emailHash)
    .executeTakeFirst();
  let newIdentity: { id: string; subject: string; emailCt: Buffer; passwordHash: string } | null =
    null;
  if (existing) {
    if (
      existing.status === 'disabled' ||
      !(await verifyPassword(existing.password_hash, input.password))
    ) {
      throw new AppError('UNAUTHORIZED', 'Sign in with your existing password to accept');
    }
  } else {
    const problem = passwordProblems(input.password);
    if (problem)
      throw new AppError('VALIDATION_ERROR', 'Password does not meet the policy', {
        details: { reason: problem },
      });
    const id = randomUUID();
    newIdentity = {
      id,
      subject: randomBytes(16).toString('hex'),
      emailCt: await encryptField(deps.secrets, input.email.trim().toLowerCase(), emailAad(id)),
      passwordHash: await hashPassword(input.password),
    };
  }

  return deps.db.transaction().execute(async (trx) => {
    const locked = await trx
      .updateTable('umbrella.invites')
      .set({ consumed_at: sql`now()` })
      .where('invite_id', '=', inv.invite_id)
      .where('consumed_at', 'is', null)
      .where('revoked_at', 'is', null)
      .where('expires_at', '>', sql<Date>`now()`)
      .executeTakeFirst();
    if (locked.numUpdatedRows !== 1n) throw INVALID();
    let identityId = existing?.identity_id;
    if (newIdentity) {
      await trx
        .insertInto('identity.identities')
        .values({
          identity_id: newIdentity.id,
          issuer_subject: newIdentity.subject,
          email_ciphertext: newIdentity.emailCt,
          email_lookup_hash: emailHash,
          email_verified_at: sql`now()`,
          password_hash: newIdentity.passwordHash,
        })
        .execute();
      identityId = newIdentity.id;
    }
    if (!identityId) throw INVALID();
    const m = await trx
      .insertInto('umbrella.organization_memberships')
      .values({
        organization_id: inv.organization_id,
        identity_id: identityId,
        status: 'active',
        is_owner: inv.grants_owner,
      })
      .onConflict((oc) => oc.columns(['organization_id', 'identity_id']).doNothing())
      .returning(['membership_id', 'membership_version'])
      .executeTakeFirst();
    if (!m) throw new AppError('CONFLICT', 'Already a member of this organization');
    await appendAudit(trx, {
      actorKind: 'member',
      actorIdentityId: identityId,
      actionKey: 'membership.invite_accepted',
      targetType: 'membership',
      targetId: m.membership_id,
      organizationId: inv.organization_id,
      productId: null,
      requestId,
      metadata: { owner: inv.grants_owner },
    });
    await appendOutbox(trx, {
      aggregateType: 'membership',
      aggregateId: m.membership_id,
      aggregateVersion: m.membership_version,
      eventType: EVENT_TYPES.membershipActivated,
      payload: membershipActivatedV1.parse({
        organizationId: inv.organization_id,
        membershipId: m.membership_id,
        isOwner: inv.grants_owner,
        membershipVersion: Number(m.membership_version),
        activatedAt: new Date().toISOString(),
      }),
    });
    return {
      organizationId: inv.organization_id,
      isOwner: inv.grants_owner,
      mfaEnrollmentRequired: inv.grants_owner,
    };
  });
}
