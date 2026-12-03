import type { JWK } from 'jose';
import { LocalSecretProvider } from '@suntek/crypto-kit';
import { JwtVerifier, LocalEs256Signer } from '@suntek/key-signer';
import { RevocationStore, SlidingWindowLimiter, connectRedis, type Redis } from '@suntek/redis-kit';
import { createDb, createPool } from '@suntek/tenant-db';
import type { Database } from '@suntek/umbrella-db';
import type { IdentityConfig } from './config.js';
import type { IdentityDeps } from './deps.js';
import { RevocationPublisher } from './modules/revocation.js';
import { ACCESS_TOKEN_TTL_SECONDS, TokenIssuer } from './security/tokens.js';
import { FakeSmsSender, HttpSinkSmsSender, Msg91SmsSender } from './sms/sms.js';

/** Wires real adapters from configuration (used by server.ts; tests build deps directly). */
export async function createRuntime(
  config: IdentityConfig,
  log: { error: (obj: object, msg: string) => void },
) {
  const pool = createPool({
    connectionString: config.IDENTITY_DB_URL,
    max: config.DB_POOL_MAX,
    statementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS,
    applicationName: 'identity-api',
  });
  const db = createDb<Database>(pool);
  const redis: Redis = await connectRedis({ url: config.IDENTITY_REDIS_URL, name: 'identity-api' });
  const signer = await LocalEs256Signer.fromPkcs8Pem(
    config.IDENTITY_SIGNING_KID,
    config.IDENTITY_SIGNING_KEY_PEM.replace(/\\n/g, '\n'),
  );
  const previous = JSON.parse(config.IDENTITY_PREVIOUS_JWKS_JSON) as JWK[];
  const tokens = new TokenIssuer(signer, config.IDENTITY_ISSUER, previous);
  const verifier = new JwtVerifier((await tokens.jwks()).keys);
  const sms =
    config.SMS_PROVIDER === 'msg91' && config.MSG91_AUTH_KEY && config.MSG91_TEMPLATE_ID
      ? new Msg91SmsSender({ authKey: config.MSG91_AUTH_KEY, templateId: config.MSG91_TEMPLATE_ID })
      : config.SMS_PROVIDER === 'sink' && config.SMS_SINK_URL
        ? new HttpSinkSmsSender(config.SMS_SINK_URL)
        : new FakeSmsSender();
  const deps: IdentityDeps = {
    settings: config,
    db,
    secrets: LocalSecretProvider.fromEnv(process.env),
    tokens,
    verifier,
    limiter: new SlidingWindowLimiter(redis, 'identity'),
    revocations: new RevocationPublisher(
      new RevocationStore(redis, RevocationStore.ttlFor(ACCESS_TOKEN_TTL_SECONDS, 5)),
      log,
    ),
    sms,
  };
  return {
    deps,
    redis,
    close: async () => {
      await db.destroy();
      redis.disconnect();
    },
  };
}
