import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from 'fastify';
import type pg from 'pg';
import {
  encryptField,
  generateTotpSecret,
  LocalSecretProvider,
  lookupHash,
  totp,
} from '@suntek/crypto-kit';
import { JwtVerifier, LocalEs256Signer } from '@suntek/key-signer';
import { RevocationStore, SlidingWindowLimiter, connectRedis, type Redis } from '@suntek/redis-kit';
import { createOrg, createTestDatabase, type TestDatabase } from '@suntek/umbrella-db/testing';
import { buildApp } from '../../../src/app.js';
import type { IdentityDeps } from '../../../src/deps.js';
import { emailAad } from '../../../src/modules/auth/invites.js';
import { totpAad } from '../../../src/modules/auth/service.js';
import { adminSecretAad } from '../../../src/modules/operator/service.js';
import { RevocationPublisher } from '../../../src/modules/revocation.js';
import { hashPassword } from '../../../src/security/passwords.js';
import { TokenIssuer } from '../../../src/security/tokens.js';
import { FakeSmsSender } from '../../../src/sms/sms.js';

export const ISSUER = 'https://identity.suntek.test';
export const ORIGIN = 'https://console.suntek.test';
export const REDIS_URL = process.env.IDENTITY_REDIS_URL ?? 'redis://127.0.0.1:6379/0';

export const revocationErrors: { obj: object; msg: string }[] = [];

export interface Harness {
  t: TestDatabase;
  admin: pg.Client;
  app: FastifyInstance;
  deps: IdentityDeps;
  redis: Redis;
  sms: FakeSmsSender;
  verifier: JwtVerifier;
  close(): Promise<void>;
}

export async function createHarness(overrides: Partial<IdentityDeps> = {}): Promise<Harness> {
  const t = await createTestDatabase();
  const admin = await t.admin();
  const redis = await connectRedis({ url: REDIS_URL, name: 'identity-test' });
  const { signer } = await LocalEs256Signer.generate(`kid-${randomBytes(3).toString('hex')}`);
  const tokens = new TokenIssuer(signer, ISSUER);
  const verifier = new JwtVerifier((await tokens.jwks()).keys);
  const secrets = new LocalSecretProvider({ k1: randomBytes(32) }, 'k1', randomBytes(32));
  const sms = new FakeSmsSender();
  const deps: IdentityDeps = {
    settings: {
      APP_ENV: 'test',
      ALLOWED_ORIGINS: [ORIGIN],
      COOKIE_SECURE: true,
      CONSOLE_AUDIENCE: 'umbrella-console',
      SHELL_AUDIENCE: 'umbrella-shell',
      IDENTITY_AUDIENCE: 'suntek-identity',
      IDENTITY_ISSUER: ISSUER,
    },
    db: t.db('umbrella_auth_svc', 20),
    secrets,
    tokens,
    verifier,
    limiter: new SlidingWindowLimiter(redis, 'identity'),
    revocations: new RevocationPublisher(new RevocationStore(redis, 1025), {
      error: (obj, msg) => revocationErrors.push({ obj, msg }),
    }),
    sms,
    ...overrides,
  };
  const app = await buildApp({ deps, redis, logLevel: 'silent', trustProxy: false });
  return {
    t,
    admin,
    app,
    deps,
    redis,
    sms,
    verifier,
    close: async () => {
      await app.close();
      await admin.end();
      await t.drop();
      redis.disconnect();
    },
  };
}

export const web = { 'x-requested-with': 'suntek-web', origin: ORIGIN };

export function post(
  app: FastifyInstance,
  url: string,
  payload?: object,
  headers: Record<string, string> = {},
) {
  // A distinct client address per request keeps per-IP limits from coupling unrelated tests.
  const opts: InjectOptions = {
    method: 'POST',
    url,
    headers: { ...web, ...headers },
    remoteAddress: `10.${String(randomBytes(1)[0])}.${String(randomBytes(1)[0])}.${String(randomBytes(1)[0])}`,
  };
  if (payload !== undefined) opts.payload = payload;
  return app.inject(opts);
}

/** `name=value` pairs from Set-Cookie headers, for replaying cookies in the next request. */
export function cookiesFrom(res: LightMyRequestResponse): Record<string, string> {
  const raw = res.headers['set-cookie'];
  const list = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
  const out: Record<string, string> = {};
  for (const c of list) {
    const [pair] = c.split(';');
    const idx = pair?.indexOf('=') ?? -1;
    if (pair && idx > 0) out[pair.slice(0, idx)] = pair.slice(idx + 1);
  }
  return out;
}

export function cookieHeader(cookies: Record<string, string>): string {
  return Object.entries(cookies)
    .filter(([, v]) => v !== '')
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

export const uniqueEmail = () => `u-${randomBytes(6).toString('hex')}@example.test`;
export const PASSWORD = 'correct horse battery staple';
export const opId = () => `op_${randomUUID().replace(/-/g, '')}`;

export async function createIdentityWithPassword(
  h: Harness,
  email: string,
  options: { phone?: string; password?: string } = {},
): Promise<{ identityId: string; subject: string }> {
  const identityId = randomUUID();
  const subject = randomBytes(16).toString('hex');
  const secrets = h.deps.secrets;
  await h.admin.query(
    `insert into identity.identities (identity_id, issuer_subject, email_ciphertext, email_lookup_hash, email_verified_at,
       password_hash, phone_lookup_hash, phone_verified_at)
     values ($1, $2, $3, $4, now(), $5, $6, case when $6::bytea is null then null else now() end)`,
    [
      identityId,
      subject,
      await encryptField(secrets, email, emailAad(identityId)),
      await lookupHash(secrets, 'email', email),
      await hashPassword(options.password ?? PASSWORD),
      options.phone ? await lookupHash(secrets, 'phone', options.phone) : null,
    ],
  );
  return { identityId, subject };
}

export async function createOperator(h: Harness, role = 'super_admin') {
  const email = uniqueEmail();
  const { identityId, subject } = await createIdentityWithPassword(h, email);
  const adminId = randomUUID();
  const secret = generateTotpSecret();
  await h.admin.query(
    `insert into identity.platform_admins (admin_id, identity_id, admin_role, mfa_secret_ciphertext) values ($1, $2, $3, $4)`,
    [
      adminId,
      identityId,
      role,
      await encryptField(h.deps.secrets, secret.toString('base64'), adminSecretAad(adminId)),
    ],
  );
  return { email, identityId, adminId, subject, secret };
}

export async function addTotp(h: Harness, identityId: string) {
  const secret = generateTotpSecret();
  await h.admin.query(
    `insert into identity.totp_factors (identity_id, secret_ciphertext, confirmed_at) values ($1, $2, now())`,
    [
      identityId,
      await encryptField(h.deps.secrets, secret.toString('base64'), totpAad(identityId)),
    ],
  );
  return secret;
}

export async function activeOrg(h: Harness, loginCode?: string) {
  const org = await createOrg(h.admin);
  await h.admin.query(
    `update umbrella.organizations set status = 'active', login_code = $2 where organization_id = $1`,
    [org.organizationId, loginCode ?? null],
  );
  return org;
}

export async function addMembership(
  h: Harness,
  organizationId: string,
  identityId: string,
  isOwner = false,
) {
  const r = await h.admin.query<{ membership_id: string }>(
    `insert into umbrella.organization_memberships (organization_id, identity_id, status, is_owner)
     values ($1, $2, 'active', $3) returning membership_id`,
    [organizationId, identityId, isOwner],
  );
  return r.rows[0]?.membership_id ?? '';
}

/** A code for the next TOTP step, so tests never collide with the replay guard. */
export function codeAt(secret: Buffer, offsetSteps = 0): string {
  return totp(secret, Math.floor(Date.now() / 1000) + offsetSteps * 30);
}

/** Verified claims of a token this service issued; throws if verification fails. */
export async function claimsOf(h: Harness, token: string, audience: string) {
  const r = await h.verifier.verify(token, { issuer: ISSUER, audience });
  if (!r.ok) throw new Error(`token rejected: ${r.reason}`);
  return r.payload as Record<string, unknown> & { sid: string; sub: string };
}
