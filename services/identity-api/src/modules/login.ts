import { sql } from 'kysely';
import { AppError } from '@suntek/contracts';
import { lookupHash } from '@suntek/crypto-kit';
import { LOCKOUT_MINUTES, MAX_LOGIN_FAILURES, type IdentityDeps } from '../deps.js';
import { enforceLimits, limiterKey } from '../security/limits.js';
import { verifyPassword } from '../security/passwords.js';

export interface AuthenticatedIdentity {
  identityId: string;
  issuerSubject: string;
}

const INVALID = () => new AppError('UNAUTHORIZED', 'Invalid email or password');

/**
 * Password step shared by operator and customer sign-in:
 * - fail-closed rate limits per account and per client IP;
 * - identical 401 for unknown email, wrong password and disabled accounts (dummy Argon2 verify);
 * - atomic failure counter (`UPDATE … + 1 RETURNING`), lockout after 5 failures → 423.
 */
export async function authenticatePassword(
  deps: Pick<IdentityDeps, 'db' | 'secrets' | 'limiter'>,
  scope: 'operator' | 'customer',
  email: string,
  password: string,
  ip: string,
): Promise<AuthenticatedIdentity> {
  let emailHash: Buffer;
  try {
    emailHash = await lookupHash(deps.secrets, 'email', email);
  } catch {
    throw INVALID();
  }
  await enforceLimits(deps.limiter, [
    { scope: `${scope}-login-acct`, key: limiterKey(emailHash), limit: 10, windowMs: 15 * 60_000 },
    { scope: `${scope}-login-ip`, key: limiterKey(ip), limit: 50, windowMs: 15 * 60_000 },
  ]);

  const row = await deps.db
    .selectFrom('identity.identities')
    .select([
      'identity_id',
      'issuer_subject',
      'password_hash',
      'status',
      sql<boolean>`coalesce(locked_until > now(), false)`.as('locked'),
    ])
    .where('email_lookup_hash', '=', emailHash)
    .executeTakeFirst();

  if (row?.locked) {
    throw new AppError('ACCOUNT_LOCKED', 'Account temporarily locked after repeated failures', {
      details: { retryAfterSeconds: LOCKOUT_MINUTES * 60 },
    });
  }
  const ok = await verifyPassword(row?.password_hash ?? null, password);
  if (!row || row.status === 'disabled') throw INVALID();
  if (!ok) {
    const updated = await deps.db
      .updateTable('identity.identities')
      .set({
        failed_login_count: sql`least(failed_login_count + 1, 32000)`,
        locked_until: sql`case when failed_login_count + 1 >= ${MAX_LOGIN_FAILURES}
          then now() + make_interval(mins => ${LOCKOUT_MINUTES}) else locked_until end`,
      })
      .where('identity_id', '=', row.identity_id)
      .returning(['failed_login_count'])
      .executeTakeFirst();
    if ((updated?.failed_login_count ?? 0) >= MAX_LOGIN_FAILURES) {
      throw new AppError('ACCOUNT_LOCKED', 'Account temporarily locked after repeated failures', {
        details: { retryAfterSeconds: LOCKOUT_MINUTES * 60 },
      });
    }
    throw INVALID();
  }
  await deps.db
    .updateTable('identity.identities')
    .set({ failed_login_count: 0, locked_until: null })
    .where('identity_id', '=', row.identity_id)
    .where((eb) => eb.or([eb('failed_login_count', '>', 0), eb('locked_until', 'is not', null)]))
    .execute();
  return { identityId: row.identity_id, issuerSubject: row.issuer_subject };
}

/** Atomically consumes one attempt on an MFA challenge; returns it only while attempts remain. */
export async function takeMfaAttempt(
  deps: Pick<IdentityDeps, 'db'>,
  challengeId: string,
  purposes: readonly ('operator_login' | 'customer_login' | 'enroll_required')[],
) {
  return deps.db
    .updateTable('identity.mfa_challenges')
    .set({ attempts: sql`attempts + 1` })
    .where('challenge_id', '=', challengeId)
    .where('purpose', 'in', purposes)
    .where('consumed_at', 'is', null)
    .where('expires_at', '>', sql<Date>`now()`)
    .where('attempts', '<', 5)
    .returning(['challenge_id', 'identity_id', 'admin_id', 'purpose', 'attempts'])
    .executeTakeFirst();
}

/** Marks a challenge consumed exactly once (concurrent verifications: one wins). */
export async function consumeChallenge(
  deps: Pick<IdentityDeps, 'db'>,
  challengeId: string,
): Promise<boolean> {
  const r = await deps.db
    .updateTable('identity.mfa_challenges')
    .set({ consumed_at: sql`now()` })
    .where('challenge_id', '=', challengeId)
    .where('consumed_at', 'is', null)
    .executeTakeFirst();
  return r.numUpdatedRows === 1n;
}
