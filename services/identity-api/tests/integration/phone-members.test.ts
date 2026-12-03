import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encryptField, lookupHash } from '@suntek/crypto-kit';
import { fieldAad } from '@suntek/umbrella-db';
import {
  activeOrg,
  addMembership,
  claimsOf,
  createHarness,
  createIdentityWithPassword,
  post,
  uniqueEmail,
  type Harness,
} from './support/harness.js';

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => {
  await h.close();
});

const phone = () => `+9197${String(randomBytes(4).readUInt32BE() % 100_000_000).padStart(8, '0')}`;
const loginCode = () => `P${randomBytes(4).toString('hex').toUpperCase()}`;
const send = (lc: string, p: string) =>
  post(h.app, '/v1/identity/auth/otp/send', { loginCode: lc, phone: p });
const verify = (challengeId: string, lc: string, code: string) =>
  post(h.app, '/v1/identity/auth/otp/verify', { challengeId, loginCode: lc, code });

/** What umbrella-api's phone provisioning writes: unverified phone identity + `invited` member. */
async function provisioned() {
  const p = phone();
  const code = loginCode();
  const org = await activeOrg(h, code);
  const identityId = randomUUID();
  await h.admin.query(
    `insert into identity.identities (identity_id, issuer_subject, phone_ciphertext, phone_lookup_hash)
     values ($1, $2, $3, $4)`,
    [
      identityId,
      randomBytes(16).toString('hex'),
      await encryptField(h.deps.secrets, p, fieldAad.identityPhone(identityId)),
      await lookupHash(h.deps.secrets, 'phone', p),
    ],
  );
  const m = await h.admin.query<{ membership_id: string }>(
    `insert into umbrella.organization_memberships (organization_id, identity_id, status) values ($1, $2, 'invited') returning membership_id`,
    [org.organizationId, identityId],
  );
  return { phone: p, loginCode: code, org, identityId, membershipId: m.rows[0]!.membership_id };
}

describe('phone-provisioned members (plan sprint-5 A5)', () => {
  it('the first OTP sign-in verifies the phone and activates the membership exactly once', async () => {
    const e = await provisioned();
    const s = await send(e.loginCode, e.phone);
    const { challengeId } = s.json<{ challengeId: string }>();
    const v = await verify(challengeId, e.loginCode, h.sms.lastCodeFor(e.phone) ?? '');
    expect(v.statusCode).toBe(200);
    const claims = await claimsOf(
      h,
      v.json<{ accessToken: string }>().accessToken,
      'umbrella-shell',
    );
    const row = await h.admin.query<{
      status: string;
      membership_version: string;
      verified: boolean;
    }>(
      `select m.status, m.membership_version, i.phone_verified_at is not null as verified
         from umbrella.organization_memberships m join identity.identities i using (identity_id)
        where m.membership_id = $1`,
      [e.membershipId],
    );
    expect(row.rows[0]).toEqual({ status: 'active', membership_version: '2', verified: true });
    // The token carries the version after activation, so the member guard accepts it.
    expect(claims.membership_version).toBe(2);
    const events = await h.admin.query<{ n: number }>(
      `select count(*)::int as n from umbrella.outbox_events where event_type = 'identity.membership_activated.v1' and aggregate_id = $1`,
      [e.membershipId],
    );
    expect(events.rows[0]!.n).toBe(1);
  });

  it('never activates a removed or suspended membership', async () => {
    const e = await provisioned();
    await h.admin.query(
      `update umbrella.organization_memberships set status = 'removed' where membership_id = $1`,
      [e.membershipId],
    );
    const before = h.sms.sent.length;
    const s = await send(e.loginCode, e.phone);
    expect(s.statusCode).toBe(202);
    expect(h.sms.sent.length).toBe(before); // decoy answer, nothing sent
  });

  it('requires password + authenticator for admins and members with MFA-required roles', async () => {
    const p = phone();
    const code = loginCode();
    const who = await createIdentityWithPassword(h, uniqueEmail(), { phone: p });
    const org = await activeOrg(h, code);
    const membershipId = await addMembership(h, org.organizationId, who.identityId, false);
    // Each attempt clears earlier challenges, so the 30 s send cooldown does not apply.
    const attempt = async () => {
      await h.admin.query(
        'delete from identity.otp_challenges where destination_lookup_hash = $1',
        [await lookupHash(h.deps.secrets, 'phone', p)],
      );
      const { challengeId } = (await send(code, p)).json<{ challengeId: string }>();
      return verify(challengeId, code, h.sms.lastCodeFor(p) ?? '');
    };
    await h.admin.query(
      'update umbrella.organization_memberships set is_admin = true where membership_id = $1',
      [membershipId],
    );
    const asAdmin = await attempt();
    expect(asAdmin.statusCode).toBe(403);
    expect(asAdmin.json<{ error: { details: { reason: string } } }>().error.details.reason).toBe(
      'MFA_REQUIRED',
    );

    await h.admin.query(
      'update umbrella.organization_memberships set is_admin = false where membership_id = $1',
      [membershipId],
    );
    const product = await h.admin.query<{ product_id: string }>(
      `insert into umbrella.products (product_key, display_name, integration_mode, status, manifest_url)
       values ($1, 'MFA Product', 'first_party', 'active', 'https://example.test/m.json') returning product_id`,
      [`mfa-${randomBytes(4).toString('hex')}`],
    );
    const productId = product.rows[0]!.product_id;
    const role = await h.admin.query<{ role_id: string }>(
      `insert into umbrella.roles (organization_id, product_id, role_key, display_name, is_system, mfa_required)
       values ($1, $2, 'payroll_manager', 'Payroll manager', true, true) returning role_id`,
      [org.organizationId, productId],
    );
    await h.admin.query(
      `insert into umbrella.membership_roles (organization_id, product_id, membership_id, role_id) values ($1, $2, $3, $4)`,
      [org.organizationId, productId, membershipId, role.rows[0]!.role_id],
    );
    expect((await attempt()).statusCode).toBe(403);
    // A retired MFA role no longer forces the second factor.
    await h.admin.query('update umbrella.roles set retired_at = now() where role_id = $1', [
      role.rows[0]!.role_id,
    ]);
    expect((await attempt()).statusCode).toBe(200);
  });
});
