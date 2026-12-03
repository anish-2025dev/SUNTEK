import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { AppError } from '@suntek/contracts';
import { decryptField, randomToken, sha256, verifyTotp } from '@suntek/crypto-kit';
import { appendAudit } from '@suntek/umbrella-db';
import { MFA_CHALLENGE_MINUTES, OPERATOR_SESSION_HOURS, type IdentityDeps } from '../../deps.js';
import type { IssuedToken } from '../../security/tokens.js';
import { authenticatePassword, takeMfaAttempt } from '../login.js';
import { recordRevocation } from '../revocation.js';
import { rotateRefreshToken } from '../refresh.js';
import { revokeSessions } from '../sessions-repository.js';

export const adminSecretAad = (adminId: string) => `identity.platform_admins.mfa_secret:${adminId}`;
const MFA_FAILED = () => new AppError('UNAUTHORIZED', 'Invalid or expired verification code');

export interface OperatorSession extends IssuedToken {
  refreshToken: string;
  refreshMaxAgeSeconds: number;
}

/** Step 1: password → MFA challenge (operators always need TOTP; owner decision Q-8). */
export async function operatorPasswordStep(
  deps: IdentityDeps,
  email: string,
  password: string,
  ip: string,
  requestId: string,
): Promise<{ challengeId: string; expiresAt: string }> {
  const who = await authenticatePassword(deps, 'operator', email, password, ip);
  const admin = await deps.db
    .selectFrom('identity.platform_admins')
    .select(['admin_id', 'status'])
    .where('identity_id', '=', who.identityId)
    .executeTakeFirst();
  if (admin?.status !== 'active') throw new AppError('UNAUTHORIZED', 'Invalid email or password');
  const challenge = await deps.db.transaction().execute(async (trx) => {
    const c = await trx
      .insertInto('identity.mfa_challenges')
      .values({
        identity_id: who.identityId,
        admin_id: admin.admin_id,
        purpose: 'operator_login',
        expires_at: sql`now() + make_interval(mins => ${MFA_CHALLENGE_MINUTES})`,
      })
      .returning(['challenge_id', 'expires_at'])
      .executeTakeFirstOrThrow();
    await appendAudit(trx, {
      actorKind: 'platform_admin',
      actorIdentityId: who.identityId,
      actionKey: 'operator.password_verified',
      targetType: 'platform_admin',
      targetId: admin.admin_id,
      organizationId: null,
      productId: null,
      requestId,
    });
    return c;
  });
  return {
    challengeId: challenge.challenge_id,
    expiresAt: new Date(challenge.expires_at).toISOString(),
  };
}

/** Step 2: TOTP → MFA-verified operator session + console access token. */
export async function operatorMfaStep(
  deps: IdentityDeps,
  challengeId: string,
  code: string,
  requestId: string,
): Promise<OperatorSession> {
  const challenge = await takeMfaAttempt(deps, challengeId, ['operator_login']);
  if (!challenge?.admin_id) throw MFA_FAILED();
  const adminId = challenge.admin_id;
  const admin = await deps.db
    .selectFrom('identity.platform_admins as a')
    .innerJoin('identity.identities as i', 'i.identity_id', 'a.identity_id')
    .select([
      'a.mfa_secret_ciphertext',
      'a.mfa_last_used_step',
      'a.status',
      'i.issuer_subject',
      'i.identity_id',
    ])
    .where('a.admin_id', '=', adminId)
    .executeTakeFirst();
  if (admin?.status !== 'active') throw MFA_FAILED();
  const secret = Buffer.from(
    await decryptField(deps.secrets, admin.mfa_secret_ciphertext, adminSecretAad(adminId)),
    'base64',
  );
  const step = verifyTotp(secret, code, {
    lastUsedStep: admin.mfa_last_used_step === null ? null : BigInt(admin.mfa_last_used_step),
  });
  if (step === null) throw MFA_FAILED();

  const refreshToken = randomToken(32);
  const session = await deps.db.transaction().execute(async (trx) => {
    // Replay guard: the step must be newer than any accepted one (atomic with concurrent attempts).
    const guarded = await trx
      .updateTable('identity.platform_admins')
      .set({ mfa_last_used_step: step.toString() })
      .where('admin_id', '=', adminId)
      .where((eb) =>
        eb.or([
          eb('mfa_last_used_step', 'is', null),
          eb('mfa_last_used_step', '<', step.toString()),
        ]),
      )
      .executeTakeFirst();
    if (guarded.numUpdatedRows !== 1n) throw MFA_FAILED();
    const consumed = await trx
      .updateTable('identity.mfa_challenges')
      .set({ consumed_at: sql`now()` })
      .where('challenge_id', '=', challengeId)
      .where('consumed_at', 'is', null)
      .executeTakeFirst();
    if (consumed.numUpdatedRows !== 1n) throw MFA_FAILED();
    const s = await trx
      .insertInto('identity.platform_admin_sessions')
      .values({
        admin_id: adminId,
        token_family_id: randomUUID(),
        refresh_token_hash: sha256(refreshToken),
        mfa_verified_at: sql`now()`,
        expires_at: sql`now() + make_interval(hours => ${OPERATOR_SESSION_HOURS})`,
      })
      .returning(['sid'])
      .executeTakeFirstOrThrow();
    await appendAudit(trx, {
      actorKind: 'platform_admin',
      actorIdentityId: admin.identity_id,
      actionKey: 'operator.session_started',
      targetType: 'platform_admin_session',
      targetId: s.sid,
      organizationId: null,
      productId: null,
      requestId,
    });
    return s;
  });
  const token = await deps.tokens.operator(
    deps.settings.CONSOLE_AUDIENCE,
    admin.issuer_subject,
    session.sid,
    adminId,
  );
  return { ...token, refreshToken, refreshMaxAgeSeconds: OPERATOR_SESSION_HOURS * 3600 };
}

export async function operatorRefresh(
  deps: IdentityDeps,
  presented: string,
  clientOpId: string,
): Promise<OperatorSession> {
  const result = await rotateRefreshToken(deps.db, deps.secrets, 'operator', presented, clientOpId);
  if (result.outcome === 'reuse_revoked') {
    await deps.revocations.publish(result.revokedSids);
    throw new AppError('UNAUTHORIZED', 'Session revoked');
  }
  if (result.outcome === 'invalid' || !result.session.adminId)
    throw new AppError('UNAUTHORIZED', 'Session expired');
  const adminId = result.session.adminId;
  const admin = await deps.db
    .selectFrom('identity.platform_admins as a')
    .innerJoin('identity.identities as i', 'i.identity_id', 'a.identity_id')
    .select(['a.status', 'i.issuer_subject', 'i.status as identity_status'])
    .where('a.admin_id', '=', adminId)
    .executeTakeFirst();
  if (admin?.status !== 'active' || admin.identity_status === 'disabled') {
    throw new AppError('UNAUTHORIZED', 'Operator is not active');
  }
  const token = await deps.tokens.operator(
    deps.settings.CONSOLE_AUDIENCE,
    admin.issuer_subject,
    result.session.sid,
    adminId,
  );
  const remaining = Math.floor((new Date(result.session.expiresAt).getTime() - Date.now()) / 1000);
  return { ...token, refreshToken: result.refreshToken, refreshMaxAgeSeconds: remaining };
}

export async function operatorLogout(deps: IdentityDeps, presented: string | null): Promise<void> {
  if (!presented) return;
  const sids = await deps.db.transaction().execute(async (trx) => {
    const s = await trx
      .selectFrom('identity.platform_admin_sessions')
      .select(['sid', 'token_family_id'])
      .where('refresh_token_hash', '=', sha256(presented))
      .executeTakeFirst();
    if (!s) return [];
    const revoked = await revokeSessions(trx, 'operator', { sid: s.sid }, 'logout');
    await recordRevocation(trx, 'operator', revoked, 'logout', s.token_family_id);
    return revoked;
  });
  await deps.revocations.publish(sids);
}
