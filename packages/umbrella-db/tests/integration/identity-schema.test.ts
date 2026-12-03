import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createIdentity,
  createOrg,
  createPlatformAdmin,
  createTestDatabase,
  type OrgFixture,
  type TestDatabase,
} from '@suntek/umbrella-db/testing';

/** Migration 0007 (identity platform) invariants: append-only ledgers, checks and least privilege. */
let t: TestDatabase;
let admin: pg.Client;
let auth: pg.Pool;
let tenant: pg.Pool;
let org: OrgFixture;

const h32 = () => createHash('sha256').update(randomBytes(16)).digest();
const sqlstate = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? 'unknown';
  }
};

beforeAll(async () => {
  t = await createTestDatabase();
  admin = await t.admin();
  auth = t.pool('umbrella_auth_svc');
  tenant = t.pool('umbrella_tenant_svc');
  org = await createOrg(admin);
});
afterAll(async () => {
  await admin.end();
  await t.drop();
});

describe('identity ledgers are append-only', () => {
  it('refresh_rotations and consumed_refresh_tokens reject UPDATE and DELETE, even for the owner', async () => {
    const sid = randomUUID();
    const fam = randomUUID();
    await auth.query(
      `insert into identity.refresh_rotations (session_kind, sid, token_family_id, old_hash, client_op_id, successor_ciphertext)
       values ('customer', $1, $2, $3, 'op_12345678', $4)`,
      [sid, fam, h32(), randomBytes(40)],
    );
    await auth.query(
      `insert into identity.consumed_refresh_tokens (token_hash, session_kind, sid, token_family_id) values ($1, 'operator', $2, $3)`,
      [h32(), sid, fam],
    );
    expect(
      await sqlstate(
        admin.query(`update identity.refresh_rotations set client_op_id = 'op_xxxxxxxx'`),
      ),
    ).toBe('55000');
    expect(await sqlstate(admin.query(`delete from identity.refresh_rotations`))).toBe('55000');
    expect(await sqlstate(admin.query(`delete from identity.consumed_refresh_tokens`))).toBe(
      '55000',
    );
    // The auth role has no UPDATE/DELETE grant at all.
    expect(await sqlstate(auth.query(`delete from identity.refresh_rotations`))).toBe('42501');
  });

  it('the (old_hash, client_op_id) pair is unique', async () => {
    const old = h32();
    const row = ['customer', randomUUID(), randomUUID(), old, 'op_abcdefgh', randomBytes(8)];
    const q = `insert into identity.refresh_rotations (session_kind, sid, token_family_id, old_hash, client_op_id, successor_ciphertext) values ($1,$2,$3,$4,$5,$6)`;
    await auth.query(q, row);
    expect(await sqlstate(auth.query(q, row))).toBe('23505');
  });
});

describe('identity constraints', () => {
  it('mfa_challenges: operator purpose requires an admin, lifetime capped at 10 minutes', async () => {
    const identityId = await createIdentity(admin);
    const ins = (purpose: string, adminId: string | null, ttl: string) =>
      auth.query(
        `insert into identity.mfa_challenges (identity_id, admin_id, purpose, expires_at) values ($1, $2, $3, now() + $4::interval)`,
        [identityId, adminId, purpose, ttl],
      );
    expect(await sqlstate(ins('operator_login', null, '5 minutes'))).toBe('23514');
    expect(await sqlstate(ins('customer_login', null, '11 minutes'))).toBe('23514');
    expect(await sqlstate(ins('customer_login', null, '5 minutes'))).toBe('ok');
    const op = await createPlatformAdmin(admin, 'auditor');
    // An operator challenge must name the admin's own identity (composite FK).
    expect(await sqlstate(ins('operator_login', op.adminId, '5 minutes'))).toBe('23503');
    const ok = await sqlstate(
      auth.query(
        `insert into identity.mfa_challenges (identity_id, admin_id, purpose, expires_at) values ($1, $2, 'operator_login', now() + interval '5 minutes')`,
        [op.identityId, op.adminId],
      ),
    );
    expect(ok).toBe('ok');
  });

  it('authorization_codes: S256 challenge format and a 2-minute lifetime cap', async () => {
    const identityId = await createIdentity(admin);
    const sess = await admin.query<{ sid: string }>(
      `insert into identity.sessions (identity_id, token_family_id, expires_at) values ($1, $2, now() + interval '1 hour') returning sid`,
      [identityId, randomUUID()],
    );
    await admin.query(
      `insert into identity.oauth_clients (client_id, client_kind, client_type, redirect_uris, allowed_scopes, allowed_audiences)
       values ('shell-web', 'shell', 'public', '{https://app.suntek.test/cb}', '{openid}', '{umbrella-shell}')`,
    );
    const ins = (challenge: string, ttl: string) =>
      auth.query(
        `insert into identity.authorization_codes (code_hash, client_id, identity_id, parent_sid, redirect_uri, code_challenge, scope, expires_at)
         values ($1, 'shell-web', $2, $3, 'https://app.suntek.test/cb', $4, 'openid', now() + $5::interval)`,
        [h32(), identityId, sess.rows[0]!.sid, challenge, ttl],
      );
    expect(await sqlstate(ins('short', '1 minute'))).toBe('23514');
    expect(await sqlstate(ins('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', '3 minutes'))).toBe(
      '23514',
    );
    expect(await sqlstate(ins('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', '1 minute'))).toBe(
      'ok',
    );
  });

  it('organization login codes are uppercase alphanumerics and globally unique', async () => {
    const other = await createOrg(admin);
    expect(
      await sqlstate(
        admin.query(
          `update umbrella.organizations set login_code = 'abc1' where organization_id = $1`,
          [org.organizationId],
        ),
      ),
    ).toBe('23514');
    await admin.query(
      `update umbrella.organizations set login_code = 'SUN123' where organization_id = $1`,
      [org.organizationId],
    );
    expect(
      await sqlstate(
        admin.query(
          `update umbrella.organizations set login_code = 'SUN123' where organization_id = $1`,
          [other.organizationId],
        ),
      ),
    ).toBe('23505');
  });
});

describe('least privilege for the new tables', () => {
  it('the tenant role cannot reach the identity schema at all', async () => {
    for (const table of [
      'totp_factors',
      'recovery_codes',
      'mfa_challenges',
      'refresh_rotations',
      'authorization_codes',
      'sessions',
    ]) {
      expect(await sqlstate(tenant.query(`select 1 from identity.${table} limit 1`))).toBe('42501');
    }
  });

  it('the auth role cannot delete sessions or factors, nor change protected admin columns', async () => {
    expect(await sqlstate(auth.query(`delete from identity.sessions`))).toBe('42501');
    expect(await sqlstate(auth.query(`delete from identity.totp_factors`))).toBe('42501');
    expect(
      await sqlstate(auth.query(`update identity.platform_admins set admin_role = 'super_admin'`)),
    ).toBe('42501');
    expect(
      await sqlstate(
        auth.query(`update identity.platform_admins set mfa_last_used_step = 1 where false`),
      ),
    ).toBe('ok');
  });

  it('the auth role may create memberships (invite acceptance) but not mark them billing owners', async () => {
    const identityId = await createIdentity(admin);
    const r = await sqlstate(
      auth.query(
        `insert into umbrella.organization_memberships (organization_id, identity_id, status) values ($1, $2, 'active')`,
        [org.organizationId, identityId],
      ),
    );
    expect(r).toBe('ok');
    expect(
      await sqlstate(
        auth.query(
          `update umbrella.organization_memberships set is_primary_billing = true where identity_id = $1`,
          [identityId],
        ),
      ),
    ).toBe('42501');
  });

  it("records 'member' as an audit actor kind", async () => {
    const { rows } = await admin.query<{ ok: boolean }>(
      `select 'member'::umbrella.actor_kind is not null as ok`,
    );
    expect(rows[0]!.ok).toBe(true);
  });
});
