import { randomUUID } from 'node:crypto';
import { sql, type Transaction } from 'kysely';
import { AppError } from '@suntek/contracts';
import {
  decryptField,
  encryptField,
  generateRecoveryCodes,
  generateTotpSecret,
  normalizeRecoveryCode,
  otpauthUri,
  base32Encode,
  randomToken,
  sha256,
  verifyTotp,
} from '@suntek/crypto-kit';
import { appendAudit, type Database } from '@suntek/umbrella-db';
import { CUSTOMER_SESSION_DAYS, MFA_CHALLENGE_MINUTES, type IdentityDeps } from '../../deps.js';
import { passwordAmr, type IssuedToken } from '../../security/tokens.js';
import { authenticatePassword, takeMfaAttempt } from '../login.js';
import { recordRevocation } from '../revocation.js';
import { rotateRefreshToken } from '../refresh.js';
import { revokeSessions } from '../sessions-repository.js';
import {
  findActiveMembership,
  findTotp,
  listOrganizations,
  liveCustomerSession,
  requiresMfa,
} from './repository.js';

export const totpAad = (identityId: string) => `identity.totp_factors.secret:${identityId}`;
const MFA_FAILED = () => new AppError('UNAUTHORIZED', 'Invalid or expired verification code');

export interface SessionGrant extends IssuedToken {
  sid: string;
  refreshToken: string;
  refreshMaxAgeSeconds: number;
}

export type LoginOutcome =
  | { status: 'mfa_required' | 'mfa_enrollment_required'; challengeId: string; expiresAt: string }
  | { status: 'authenticated'; grant: SessionGrant; organizations: OrganizationSummary[] };

export interface OrganizationSummary {
  organizationId: string;
  displayName: string;
  isOwner: boolean;
}

async function organizationsOf(
  deps: IdentityDeps,
  identityId: string,
): Promise<OrganizationSummary[]> {
  return (await listOrganizations(deps.db, identityId)).map((o) => ({
    organizationId: o.organization_id,
    displayName: o.display_name,
    isOwner: o.is_owner,
  }));
}

/** Identity-level (SSO) session: lists organizations and switches into them. */
async function startIdentitySession(
  trx: Transaction<Database>,
  identityId: string,
  mfaVerified: boolean,
  requestId: string,
): Promise<{ sid: string; refreshToken: string }> {
  const refreshToken = randomToken(32);
  const s = await trx
    .insertInto('identity.sessions')
    .values({
      identity_id: identityId,
      token_family_id: randomUUID(),
      refresh_token_hash: sha256(refreshToken),
      expires_at: sql`now() + make_interval(days => ${CUSTOMER_SESSION_DAYS})`,
      mfa_verified_at: mfaVerified ? sql`now()` : null,
    })
    .returning('sid')
    .executeTakeFirstOrThrow();
  await appendAudit(trx, {
    actorKind: 'member',
    actorIdentityId: identityId,
    actionKey: 'identity.session_started',
    targetType: 'session',
    targetId: s.sid,
    organizationId: null,
    productId: null,
    requestId,
    metadata: { mfa: mfaVerified },
  });
  return { sid: s.sid, refreshToken };
}

async function grantIdentitySession(
  deps: IdentityDeps,
  identityId: string,
  issuerSubject: string,
  mfaVerified: boolean,
  requestId: string,
  inTrx?: (trx: Transaction<Database>) => Promise<void>,
): Promise<SessionGrant> {
  const s = await deps.db.transaction().execute(async (trx) => {
    if (inTrx) await inTrx(trx);
    return startIdentitySession(trx, identityId, mfaVerified, requestId);
  });
  const token = await deps.tokens.identity(deps.settings.IDENTITY_AUDIENCE, issuerSubject, s.sid);
  return {
    ...token,
    sid: s.sid,
    refreshToken: s.refreshToken,
    refreshMaxAgeSeconds: CUSTOMER_SESSION_DAYS * 86_400,
  };
}

async function openChallenge(
  deps: IdentityDeps,
  identityId: string,
  purpose: 'customer_login' | 'enroll_required',
) {
  const c = await deps.db
    .insertInto('identity.mfa_challenges')
    .values({
      identity_id: identityId,
      purpose,
      expires_at: sql`now() + make_interval(mins => ${MFA_CHALLENGE_MINUTES})`,
    })
    .returning(['challenge_id', 'expires_at'])
    .executeTakeFirstOrThrow();
  return { challengeId: c.challenge_id, expiresAt: new Date(c.expires_at).toISOString() };
}

export async function customerLogin(
  deps: IdentityDeps,
  email: string,
  password: string,
  ip: string,
  requestId: string,
): Promise<LoginOutcome> {
  const who = await authenticatePassword(deps, 'customer', email, password, ip);
  const factor = await findTotp(deps.db, who.identityId);
  if (factor?.confirmed_at) {
    return {
      status: 'mfa_required',
      ...(await openChallenge(deps, who.identityId, 'customer_login')),
    };
  }
  if (await requiresMfa(deps.db, who.identityId)) {
    return {
      status: 'mfa_enrollment_required',
      ...(await openChallenge(deps, who.identityId, 'enroll_required')),
    };
  }
  const grant = await grantIdentitySession(
    deps,
    who.identityId,
    who.issuerSubject,
    false,
    requestId,
  );
  return {
    status: 'authenticated',
    grant,
    organizations: await organizationsOf(deps, who.identityId),
  };
}

async function subjectOf(deps: IdentityDeps, identityId: string): Promise<string> {
  const i = await deps.db
    .selectFrom('identity.identities')
    .select(['issuer_subject', 'status'])
    .where('identity_id', '=', identityId)
    .executeTakeFirst();
  if (!i || i.status === 'disabled') throw MFA_FAILED();
  return i.issuer_subject;
}

/** TOTP or a single-use recovery code completes a `customer_login` challenge. */
export async function customerMfa(
  deps: IdentityDeps,
  challengeId: string,
  proof: { code: string } | { recoveryCode: string },
  requestId: string,
): Promise<{ grant: SessionGrant; organizations: OrganizationSummary[] }> {
  const challenge = await takeMfaAttempt(deps, challengeId, ['customer_login']);
  if (!challenge) throw MFA_FAILED();
  const identityId = challenge.identity_id;
  const subject = await subjectOf(deps, identityId);
  let step: bigint | null = null;
  if ('code' in proof) {
    const factor = await findTotp(deps.db, identityId);
    if (!factor?.confirmed_at) throw MFA_FAILED();
    const secret = Buffer.from(
      await decryptField(deps.secrets, factor.secret_ciphertext, totpAad(identityId)),
      'base64',
    );
    step = verifyTotp(secret, proof.code, {
      lastUsedStep: factor.last_used_step === null ? null : BigInt(factor.last_used_step),
    });
    if (step === null) throw MFA_FAILED();
  }
  const grant = await grantIdentitySession(
    deps,
    identityId,
    subject,
    true,
    requestId,
    async (trx) => {
      if (step !== null) {
        const g = await trx
          .updateTable('identity.totp_factors')
          .set({ last_used_step: step.toString() })
          .where('identity_id', '=', identityId)
          .where((eb) =>
            eb.or([eb('last_used_step', 'is', null), eb('last_used_step', '<', step.toString())]),
          )
          .executeTakeFirst();
        if (g.numUpdatedRows !== 1n) throw MFA_FAILED();
      } else if ('recoveryCode' in proof) {
        const used = await trx
          .updateTable('identity.recovery_codes')
          .set({ used_at: sql`now()` })
          .where('identity_id', '=', identityId)
          .where('code_hash', '=', sha256(normalizeRecoveryCode(proof.recoveryCode)))
          .where('used_at', 'is', null)
          .executeTakeFirst();
        if (used.numUpdatedRows !== 1n) throw MFA_FAILED();
      }
      await consumeInTrx(trx, challengeId);
    },
  );
  return { grant, organizations: await organizationsOf(deps, identityId) };
}

async function consumeInTrx(trx: Transaction<Database>, challengeId: string): Promise<void> {
  const r = await trx
    .updateTable('identity.mfa_challenges')
    .set({ consumed_at: sql`now()` })
    .where('challenge_id', '=', challengeId)
    .where('consumed_at', 'is', null)
    .executeTakeFirst();
  if (r.numUpdatedRows !== 1n) throw MFA_FAILED();
}

/** Starts (or restarts) TOTP enrollment for an `enroll_required` challenge. Secret is shown once. */
export async function beginEnrollment(
  deps: IdentityDeps,
  challengeId: string,
): Promise<{ otpauthUri: string; secretBase32: string }> {
  const challenge = await deps.db
    .selectFrom('identity.mfa_challenges')
    .select(['identity_id'])
    .where('challenge_id', '=', challengeId)
    .where('purpose', '=', 'enroll_required')
    .where('consumed_at', 'is', null)
    .where('expires_at', '>', sql<Date>`now()`)
    .executeTakeFirst();
  if (!challenge) throw MFA_FAILED();
  const identityId = challenge.identity_id;
  const secret = generateTotpSecret();
  const ciphertext = await encryptField(
    deps.secrets,
    secret.toString('base64'),
    totpAad(identityId),
  );
  const written = await deps.db
    .insertInto('identity.totp_factors')
    .values({ identity_id: identityId, secret_ciphertext: ciphertext })
    .onConflict((oc) =>
      oc
        .column('identity_id')
        .doUpdateSet({ secret_ciphertext: ciphertext })
        // A confirmed factor is never silently replaced here.
        .where('identity.totp_factors.confirmed_at', 'is', null),
    )
    .executeTakeFirst();
  if (written.numInsertedOrUpdatedRows !== 1n)
    throw new AppError('CONFLICT', 'MFA is already enrolled');
  const subject = await subjectOf(deps, identityId);
  return {
    otpauthUri: otpauthUri(secret, 'Suntek', subject.slice(0, 12)),
    secretBase32: base32Encode(secret),
  };
}

/** Confirms enrollment with a first code; returns recovery codes (shown once) and a session. */
export async function confirmEnrollment(
  deps: IdentityDeps,
  challengeId: string,
  code: string,
  requestId: string,
): Promise<{ grant: SessionGrant; organizations: OrganizationSummary[]; recoveryCodes: string[] }> {
  const challenge = await takeMfaAttempt(deps, challengeId, ['enroll_required']);
  if (!challenge) throw MFA_FAILED();
  const identityId = challenge.identity_id;
  const factor = await findTotp(deps.db, identityId);
  if (!factor || factor.confirmed_at) throw MFA_FAILED();
  const secret = Buffer.from(
    await decryptField(deps.secrets, factor.secret_ciphertext, totpAad(identityId)),
    'base64',
  );
  const step = verifyTotp(secret, code);
  if (step === null) throw MFA_FAILED();
  const subject = await subjectOf(deps, identityId);
  const recoveryCodes = generateRecoveryCodes();
  const grant = await grantIdentitySession(
    deps,
    identityId,
    subject,
    true,
    requestId,
    async (trx) => {
      const c = await trx
        .updateTable('identity.totp_factors')
        .set({ confirmed_at: sql`now()`, last_used_step: step.toString() })
        .where('identity_id', '=', identityId)
        .where('confirmed_at', 'is', null)
        .executeTakeFirst();
      if (c.numUpdatedRows !== 1n) throw MFA_FAILED();
      await trx
        .insertInto('identity.recovery_codes')
        .values(
          recoveryCodes.map((rc) => ({
            identity_id: identityId,
            code_hash: sha256(normalizeRecoveryCode(rc)),
          })),
        )
        .execute();
      await trx
        .updateTable('identity.identities')
        .set({ mfa_level: 2 })
        .where('identity_id', '=', identityId)
        .execute();
      await consumeInTrx(trx, challengeId);
      await appendAudit(trx, {
        actorKind: 'member',
        actorIdentityId: identityId,
        actionKey: 'identity.mfa_enrolled',
        targetType: 'identity',
        targetId: identityId,
        organizationId: null,
        productId: null,
        requestId,
      });
    },
  );
  return { grant, organizations: await organizationsOf(deps, identityId), recoveryCodes };
}

/** Bearer identity token → live identity-level session (never an org-scoped child). */
export async function authenticateIdentityToken(deps: IdentityDeps, bearer: string | undefined) {
  const token = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(bearer ?? '')?.[1];
  if (!token) throw new AppError('UNAUTHORIZED', 'Bearer token required');
  const result = await deps.verifier.verify(token, {
    issuer: deps.settings.IDENTITY_ISSUER,
    audience: deps.settings.IDENTITY_AUDIENCE,
    requiredClaims: ['sid'],
    maxLifetimeSeconds: 900,
    type: 'JWT',
  });
  if (!result.ok || typeof result.payload.sid !== 'string')
    throw new AppError('UNAUTHORIZED', 'Invalid or expired token');
  const session = await liveCustomerSession(deps.db, result.payload.sid);
  if (session?.parent_sid !== null || session.organization_id !== null) {
    throw new AppError('UNAUTHORIZED', 'Session is not active');
  }
  if (session.identity_status === 'disabled' || session.issuer_subject !== result.payload.sub) {
    throw new AppError('UNAUTHORIZED', 'Session is not active');
  }
  return session;
}

export async function myOrganizations(
  deps: IdentityDeps,
  identityId: string,
): Promise<OrganizationSummary[]> {
  return organizationsOf(deps, identityId);
}

/**
 * Org switch (V4 §1 #7): a child session scoped to (identity, organization, membership) under the
 * identity session, with an organization access token for the shell. The previous org child of the
 * same browser (if presented) is revoked.
 */
export async function switchOrganization(
  deps: IdentityDeps,
  parent: {
    sid: string;
    identity_id: string;
    issuer_subject: string;
    expires_at: Date;
    mfa_verified_at: Date | null;
  },
  organizationId: string,
  previousOrgRefresh: string | null,
  requestId: string,
): Promise<SessionGrant & { organizationId: string }> {
  const membership = await findActiveMembership(deps.db, parent.identity_id, organizationId);
  if (membership?.status !== 'active' || membership.org_status !== 'active') {
    throw new AppError('FORBIDDEN', 'No active membership in this organization');
  }
  if (!parent.mfa_verified_at && (await requiresMfa(deps.db, parent.identity_id))) {
    throw new AppError('FORBIDDEN', 'Multi-factor authentication required', {
      details: { reason: 'MFA_REQUIRED' },
    });
  }
  const refreshToken = randomToken(32);
  const { sid, revoked } = await deps.db.transaction().execute(async (trx) => {
    let revokedSids: string[] = [];
    if (previousOrgRefresh) {
      const prev = await trx
        .selectFrom('identity.sessions')
        .select(['sid', 'token_family_id'])
        .where('refresh_token_hash', '=', sha256(previousOrgRefresh))
        .where('parent_sid', '=', parent.sid)
        .executeTakeFirst();
      if (prev) {
        revokedSids = await revokeSessions(trx, 'customer', { sid: prev.sid }, 'logout');
        await recordRevocation(trx, 'customer', revokedSids, 'logout', prev.token_family_id);
      }
    }
    const s = await trx
      .insertInto('identity.sessions')
      .values({
        identity_id: parent.identity_id,
        organization_id: organizationId,
        membership_id: membership.membership_id,
        parent_sid: parent.sid,
        token_family_id: randomUUID(),
        refresh_token_hash: sha256(refreshToken),
        expires_at: parent.expires_at,
        mfa_verified_at: parent.mfa_verified_at,
      })
      .returning('sid')
      .executeTakeFirstOrThrow();
    await appendAudit(trx, {
      actorKind: 'member',
      actorIdentityId: parent.identity_id,
      actionKey: 'identity.organization_selected',
      targetType: 'session',
      targetId: s.sid,
      organizationId,
      productId: null,
      requestId,
    });
    return { sid: s.sid, revoked: revokedSids };
  });
  await deps.revocations.publish(revoked);
  const token = await deps.tokens.organization(
    deps.settings.SHELL_AUDIENCE,
    parent.issuer_subject,
    sid,
    organizationId,
    Number(membership.membership_version),
    passwordAmr(parent.mfa_verified_at !== null),
  );
  const maxAge = Math.floor((new Date(parent.expires_at).getTime() - Date.now()) / 1000);
  return { ...token, sid, refreshToken, refreshMaxAgeSeconds: maxAge, organizationId };
}

/**
 * Refresh for identity (`kind = identity`) or organization sessions. Organization refresh re-checks
 * the membership and organization, so removal or suspension takes effect at the next refresh at the
 * latest (and immediately through revocation).
 */
export async function customerRefresh(
  deps: IdentityDeps,
  kind: 'identity' | 'organization',
  presented: string,
  clientOpId: string,
): Promise<SessionGrant> {
  const r = await rotateRefreshToken(deps.db, deps.secrets, 'customer', presented, clientOpId);
  if (r.outcome === 'reuse_revoked') {
    await deps.revocations.publish(r.revokedSids);
    throw new AppError('UNAUTHORIZED', 'Session revoked');
  }
  if (r.outcome === 'invalid') throw new AppError('UNAUTHORIZED', 'Session expired');
  const s = r.session;
  const isOrg = s.organizationId !== null;
  if ((kind === 'organization') !== isOrg || !s.identityId)
    throw new AppError('UNAUTHORIZED', 'Wrong session type');
  const identity = await deps.db
    .selectFrom('identity.identities')
    .select(['issuer_subject', 'status'])
    .where('identity_id', '=', s.identityId)
    .executeTakeFirst();
  if (!identity || identity.status === 'disabled')
    throw new AppError('UNAUTHORIZED', 'Identity is not active');
  const maxAge = Math.floor((new Date(s.expiresAt).getTime() - Date.now()) / 1000);
  if (!isOrg || !s.organizationId) {
    const t = await deps.tokens.identity(
      deps.settings.IDENTITY_AUDIENCE,
      identity.issuer_subject,
      s.sid,
    );
    return { ...t, sid: s.sid, refreshToken: r.refreshToken, refreshMaxAgeSeconds: maxAge };
  }
  const membership = await findActiveMembership(deps.db, s.identityId, s.organizationId);
  if (membership?.status !== 'active' || membership.org_status !== 'active') {
    const revoked = await deps.db.transaction().execute(async (trx) => {
      const sids = await revokeSessions(trx, 'customer', { sid: s.sid }, 'membership_removed');
      await recordRevocation(trx, 'customer', sids, 'membership_removed', s.tokenFamilyId);
      return sids;
    });
    await deps.revocations.publish(revoked);
    throw new AppError('UNAUTHORIZED', 'Membership is not active');
  }
  const t = await deps.tokens.organization(
    deps.settings.SHELL_AUDIENCE,
    identity.issuer_subject,
    s.sid,
    s.organizationId,
    Number(membership.membership_version),
    passwordAmr(s.mfaVerified),
  );
  return { ...t, sid: s.sid, refreshToken: r.refreshToken, refreshMaxAgeSeconds: maxAge };
}

/** Logout of this browser (identity session + its org children) or of every session of the identity. */
export async function customerLogout(
  deps: IdentityDeps,
  identityRefresh: string | null,
  orgRefresh: string | null,
  everywhere: boolean,
  requestId: string,
): Promise<void> {
  const presented = identityRefresh ?? orgRefresh;
  if (!presented) return;
  const sids = await deps.db.transaction().execute(async (trx) => {
    const s = await trx
      .selectFrom('identity.sessions')
      .select(['sid', 'parent_sid', 'identity_id', 'token_family_id'])
      .where('refresh_token_hash', '=', sha256(presented))
      .executeTakeFirst();
    if (!s) return [];
    const root = s.parent_sid ?? s.sid;
    const revoked = everywhere
      ? await revokeSessions(trx, 'customer', { identityId: s.identity_id }, 'logout_everywhere')
      : await revokeSessions(trx, 'customer', { sid: root }, 'logout');
    await recordRevocation(
      trx,
      'customer',
      revoked,
      everywhere ? 'logout_everywhere' : 'logout',
      s.token_family_id,
    );
    await appendAudit(trx, {
      actorKind: 'member',
      actorIdentityId: s.identity_id,
      actionKey: everywhere ? 'identity.logout_everywhere' : 'identity.logout',
      targetType: 'session',
      targetId: root,
      organizationId: null,
      productId: null,
      requestId,
    });
    return revoked;
  });
  await deps.revocations.publish(sids);
}
