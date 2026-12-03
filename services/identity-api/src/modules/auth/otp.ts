import { createHmac, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { sql } from 'kysely';
import { AppError, EVENT_TYPES, membershipActivatedV1 } from '@suntek/contracts';
import { lookupHash, normalizePhoneE164, randomToken, sha256 } from '@suntek/crypto-kit';
import { appendAudit, appendOutbox } from '@suntek/umbrella-db';
import { CUSTOMER_SESSION_DAYS, type IdentityDeps } from '../../deps.js';
import { enforceLimits, limiterKey } from '../../security/limits.js';
import { findActiveMembership, requiresMfa } from './repository.js';
import type { SessionGrant } from './service.js';

export const OTP_TTL_SECONDS = 300;
export const OTP_COOLDOWN_SECONDS = 30;
export const OTP_MAX_ATTEMPTS = 5;

/** Keyed hash of the code bound to its challenge: a DB dump cannot brute-force 6-digit codes offline. */
async function codeHash(
  deps: Pick<IdentityDeps, 'secrets'>,
  challengeId: string,
  code: string,
): Promise<Buffer> {
  return createHmac('sha256', await deps.secrets.lookupKey())
    .update(`otp\u0000${challengeId}\u0000${code}`)
    .digest();
}

/**
 * Employee sign-in step 1 (organization code + mobile). Always answers the same way, so it reveals
 * neither the organization code nor the phone. The SMS is sent after commit, outside any transaction.
 * Cooldown: one live code per destination per 30 s, decided under a transaction-scoped advisory lock.
 */
export async function startOtp(
  deps: IdentityDeps,
  loginCode: string,
  phone: string,
  ip: string,
): Promise<{ challengeId: string; expiresInSeconds: number }> {
  let e164: string;
  let phoneHash: Buffer;
  try {
    e164 = normalizePhoneE164(phone);
    phoneHash = await lookupHash(deps.secrets, 'phone', e164);
  } catch {
    throw new AppError('VALIDATION_ERROR', 'Invalid phone number');
  }
  await enforceLimits(deps.limiter, [
    { scope: 'otp-send-phone', key: limiterKey(phoneHash), limit: 5, windowMs: 60 * 60_000 },
    { scope: 'otp-send-ip', key: limiterKey(ip), limit: 30, windowMs: 60 * 60_000 },
  ]);
  const decoyId = randomUUID();
  const target = await deps.db
    .selectFrom('identity.identities as i')
    .innerJoin('umbrella.organization_memberships as m', 'm.identity_id', 'i.identity_id')
    .innerJoin('umbrella.organizations as o', 'o.organization_id', 'm.organization_id')
    .select(['i.identity_id', 'o.organization_id'])
    .where('i.phone_lookup_hash', '=', phoneHash)
    .where('i.status', '=', 'active')
    .where('o.login_code', '=', loginCode.toUpperCase())
    .where('o.status', '=', 'active')
    // Active members with a verified phone, or members provisioned by phone (`invited`), whose
    // first code both verifies the phone and activates the membership (plan sprint-5 A5).
    .where((eb) =>
      eb.or([
        eb.and([eb('m.status', '=', 'active'), eb('i.phone_verified_at', 'is not', null)]),
        eb('m.status', '=', 'invited'),
      ]),
    )
    .executeTakeFirst();
  if (!target) return { challengeId: decoyId, expiresInSeconds: OTP_TTL_SECONDS };

  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const challengeId = decoyId;
  const hash = await codeHash(deps, challengeId, code);
  const cooldownId = await deps.db.transaction().execute(async (trx) => {
    await sql`select pg_advisory_xact_lock(hashtextextended(${phoneHash.toString('hex')}, 0))`.execute(
      trx,
    );
    const recent = await trx
      .selectFrom('identity.otp_challenges')
      .select('challenge_id')
      .where('destination_lookup_hash', '=', phoneHash)
      .where('purpose', '=', 'login')
      .where('created_at', '>', sql<Date>`now() - make_interval(secs => ${OTP_COOLDOWN_SECONDS})`)
      .executeTakeFirst();
    // Cooldown: hand back the live challenge instead of sending another SMS.
    if (recent) return recent.challenge_id;
    await trx
      .insertInto('identity.otp_challenges')
      .values({
        challenge_id: challengeId,
        identity_id: target.identity_id,
        destination_lookup_hash: phoneHash,
        code_hash: hash,
        purpose: 'login',
        max_attempts: OTP_MAX_ATTEMPTS,
        expires_at: sql`now() + make_interval(secs => ${OTP_TTL_SECONDS})`,
      })
      .execute();
    return null;
  });
  if (cooldownId !== null) return { challengeId: cooldownId, expiresInSeconds: OTP_TTL_SECONDS };
  {
    // After commit; a provider failure leaves an unusable challenge and the user retries after cooldown.
    await deps.sms.sendOtp(e164, code).catch(() => {
      throw new AppError('DEPENDENCY_UNAVAILABLE', 'Could not send the code, try again shortly');
    });
  }
  return { challengeId, expiresInSeconds: OTP_TTL_SECONDS };
}

/**
 * Employee sign-in step 2. The attempt counter is consumed atomically before comparing, so parallel
 * guesses can never exceed the cap. Owners/admins must use password + TOTP instead.
 */
export async function verifyOtp(
  deps: IdentityDeps,
  challengeId: string,
  loginCode: string,
  code: string,
  requestId: string,
): Promise<SessionGrant & { organizationId: string }> {
  const fail = () => new AppError('UNAUTHORIZED', 'Invalid or expired code');
  const row = await deps.db
    .updateTable('identity.otp_challenges')
    .set({ attempts: sql`attempts + 1` })
    .where('challenge_id', '=', challengeId)
    .where('purpose', '=', 'login')
    .where('consumed_at', 'is', null)
    .where('expires_at', '>', sql<Date>`now()`)
    .where(sql<boolean>`attempts < max_attempts`)
    .returning(['identity_id', 'code_hash'])
    .executeTakeFirst();
  if (!row?.identity_id) throw fail();
  const expected = await codeHash(deps, challengeId, code);
  if (!timingSafeEqual(expected, row.code_hash)) throw fail();
  const identityId = row.identity_id;

  const org = await deps.db
    .selectFrom('umbrella.organizations')
    .select('organization_id')
    .where('login_code', '=', loginCode.toUpperCase())
    .executeTakeFirst();
  if (!org) throw fail();
  const membership = await findActiveMembership(deps.db, identityId, org.organization_id);
  if (
    (membership?.status !== 'active' && membership?.status !== 'invited') ||
    membership.org_status !== 'active'
  ) {
    throw fail();
  }
  if (await requiresMfa(deps.db, identityId)) {
    throw new AppError('FORBIDDEN', 'Use email, password and authenticator to sign in', {
      details: { reason: 'MFA_REQUIRED' },
    });
  }
  const identity = await deps.db
    .selectFrom('identity.identities')
    .select('issuer_subject')
    .where('identity_id', '=', identityId)
    .executeTakeFirstOrThrow();

  const refreshToken = randomToken(32);
  let membershipVersion = Number(membership.membership_version);
  const sid = await deps.db.transaction().execute(async (trx) => {
    const consumed = await trx
      .updateTable('identity.otp_challenges')
      .set({ consumed_at: sql`now()` })
      .where('challenge_id', '=', challengeId)
      .where('consumed_at', 'is', null)
      .executeTakeFirst();
    if (consumed.numUpdatedRows !== 1n) throw fail();
    // The code proves possession of the phone: verify it and activate a phone-provisioned member.
    await trx
      .updateTable('identity.identities')
      .set({ phone_verified_at: sql`coalesce(phone_verified_at, now())` })
      .where('identity_id', '=', identityId)
      .execute();
    if (membership.status === 'invited') {
      const activated = await trx
        .updateTable('umbrella.organization_memberships')
        .set({ status: 'active' })
        .where('membership_id', '=', membership.membership_id)
        .where('status', '=', 'invited')
        .returning(['membership_version'])
        .executeTakeFirst();
      if (!activated) throw fail();
      membershipVersion = Number(activated.membership_version);
      await appendAudit(trx, {
        actorKind: 'member',
        actorIdentityId: identityId,
        actionKey: 'membership.activated_by_otp',
        targetType: 'membership',
        targetId: membership.membership_id,
        organizationId: org.organization_id,
        productId: null,
        requestId,
      });
      await appendOutbox(trx, {
        aggregateType: 'membership',
        aggregateId: membership.membership_id,
        aggregateVersion: activated.membership_version,
        eventType: EVENT_TYPES.membershipActivated,
        payload: membershipActivatedV1.parse({
          organizationId: org.organization_id,
          membershipId: membership.membership_id,
          isOwner: false,
          membershipVersion,
          activatedAt: new Date().toISOString(),
        }),
      });
    }
    const parent = await trx
      .insertInto('identity.sessions')
      .values({
        identity_id: identityId,
        token_family_id: randomUUID(),
        refresh_token_hash: null,
        expires_at: sql`now() + make_interval(days => ${CUSTOMER_SESSION_DAYS})`,
      })
      .returning(['sid', 'expires_at'])
      .executeTakeFirstOrThrow();
    const child = await trx
      .insertInto('identity.sessions')
      .values({
        identity_id: identityId,
        organization_id: org.organization_id,
        membership_id: membership.membership_id,
        parent_sid: parent.sid,
        token_family_id: randomUUID(),
        refresh_token_hash: sha256(refreshToken),
        expires_at: parent.expires_at,
      })
      .returning('sid')
      .executeTakeFirstOrThrow();
    await appendAudit(trx, {
      actorKind: 'member',
      actorIdentityId: identityId,
      actionKey: 'identity.otp_session_started',
      targetType: 'session',
      targetId: child.sid,
      organizationId: org.organization_id,
      productId: null,
      requestId,
    });
    return child.sid;
  });
  const t = await deps.tokens.organization(
    deps.settings.SHELL_AUDIENCE,
    identity.issuer_subject,
    sid,
    org.organization_id,
    membershipVersion,
    ['sms'],
  );
  return {
    ...t,
    sid,
    refreshToken,
    refreshMaxAgeSeconds: CUSTOMER_SESSION_DAYS * 86_400,
    organizationId: org.organization_id,
  };
}

export const otpCodeHashForTests = codeHash;
