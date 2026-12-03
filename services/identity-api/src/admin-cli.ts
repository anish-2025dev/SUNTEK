/**
 * Creates the first platform operator (break-glass bootstrap). Run once per environment by the owner:
 *   ADMIN_EMAIL=… ADMIN_ROLE=super_admin UMBRELLA_MIGRATE_DB_URL=… SUNTEK_DATA_KEYS=… \
 *   pnpm --filter @suntek/identity-api admin:create < password-file
 * The password is read from stdin (never argv/env, which leak into shell history and process lists).
 * The TOTP provisioning URI is printed once to stdout; store it in an authenticator immediately.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { stdin } from 'node:process';
import type { Kysely } from 'kysely';
import {
  encryptField,
  generateTotpSecret,
  LocalSecretProvider,
  lookupHash,
  otpauthUri,
} from '@suntek/crypto-kit';
import { createDb, createPool } from '@suntek/tenant-db';
import type { Database } from '@suntek/umbrella-db';
import { emailAad } from './modules/auth/invites.js';
import { adminSecretAad } from './modules/operator/service.js';
import { hashPassword, passwordProblems } from './security/passwords.js';

const ROLES = ['super_admin', 'billing_ops', 'support_ops', 'auditor'] as const;

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks)
    .toString('utf8')
    .replace(/\r?\n$/, '');
}

async function main(): Promise<void> {
  const email = process.env.ADMIN_EMAIL;
  const role = process.env.ADMIN_ROLE as (typeof ROLES)[number] | undefined;
  const url = process.env.UMBRELLA_MIGRATE_DB_URL;
  if (!email || !role || !ROLES.includes(role) || !url) {
    throw new Error(
      'ADMIN_EMAIL, ADMIN_ROLE (super_admin|billing_ops|support_ops|auditor) and UMBRELLA_MIGRATE_DB_URL are required',
    );
  }
  const password = await readStdin();
  const problem = passwordProblems(password);
  if (problem) throw new Error(`password rejected: ${problem}`);
  const secrets = LocalSecretProvider.fromEnv(process.env);
  const db: Kysely<Database> = createDb<Database>(
    createPool({ connectionString: url, max: 1, applicationName: 'identity-admin-cli' }),
  );
  try {
    const identityId = randomUUID();
    const adminId = randomUUID();
    const subject = randomBytes(16).toString('hex');
    const secret = generateTotpSecret();
    const [emailCt, emailHash, pwHash, secretCt] = await Promise.all([
      encryptField(secrets, email.trim().toLowerCase(), emailAad(identityId)),
      lookupHash(secrets, 'email', email),
      hashPassword(password),
      encryptField(secrets, secret.toString('base64'), adminSecretAad(adminId)),
    ]);
    await db.transaction().execute(async (trx) => {
      await trx
        .insertInto('identity.identities')
        .values({
          identity_id: identityId,
          issuer_subject: subject,
          email_ciphertext: emailCt,
          email_lookup_hash: emailHash,
          email_verified_at: new Date(),
          password_hash: pwHash,
          mfa_level: 2,
        })
        .execute();
      await trx
        .insertInto('identity.platform_admins')
        .values({
          admin_id: adminId,
          identity_id: identityId,
          admin_role: role,
          mfa_secret_ciphertext: secretCt,
        })
        .execute();
    });
    process.stdout.write(
      `created operator ${adminId} (${role})\n${otpauthUri(secret, 'Suntek Console', subject.slice(0, 12))}\n`,
    );
  } finally {
    await db.destroy();
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
