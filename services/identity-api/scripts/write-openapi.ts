import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { LocalSecretProvider } from '@suntek/crypto-kit';
import { JwtVerifier, LocalEs256Signer } from '@suntek/key-signer';
import { createRedis, RevocationStore, SlidingWindowLimiter } from '@suntek/redis-kit';
import type { Database } from '@suntek/umbrella-db';
import { buildApp } from '../src/app.js';
import { RevocationPublisher } from '../src/modules/revocation.js';
import { TokenIssuer } from '../src/security/tokens.js';
import { FakeSmsSender } from '../src/sms/sms.js';

/** Writes docs/openapi/identity-api.json. No database or Valkey connection is made. */
const db = new Kysely<Database>({
  dialect: new PostgresDialect({ pool: new pg.Pool({ max: 1 }) }),
});
const redis = createRedis({ url: 'redis://127.0.0.1:1/0', name: 'openapi' });
const { signer } = await LocalEs256Signer.generate('openapi');
const tokens = new TokenIssuer(signer, 'https://identity.example');
const app = await buildApp({
  deps: {
    settings: {
      APP_ENV: 'test',
      ALLOWED_ORIGINS: [],
      COOKIE_SECURE: true,
      CONSOLE_AUDIENCE: 'umbrella-console',
      SHELL_AUDIENCE: 'umbrella-shell',
      IDENTITY_AUDIENCE: 'suntek-identity',
      IDENTITY_ISSUER: 'https://identity.example',
    },
    db,
    secrets: new LocalSecretProvider({ k1: randomBytes(32) }, 'k1', randomBytes(32)),
    tokens,
    verifier: new JwtVerifier((await tokens.jwks()).keys),
    limiter: new SlidingWindowLimiter(redis, 'identity'),
    revocations: new RevocationPublisher(new RevocationStore(redis, 1025), {
      error: () => undefined,
    }),
    sms: new FakeSmsSender(),
  },
  redis,
  logLevel: 'silent',
  trustProxy: false,
});
await app.ready();
const out = path.resolve(import.meta.dirname, '../../../docs/openapi/identity-api.json');
await mkdir(path.dirname(out), { recursive: true });
await writeFile(out, `${JSON.stringify(app.swagger(), null, 2)}\n`);
await app.close();
await db.destroy();
redis.disconnect();
process.stdout.write(`wrote ${out}\n`);
