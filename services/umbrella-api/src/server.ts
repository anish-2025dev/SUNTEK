import { LocalSecretProvider } from '@suntek/crypto-kit';
import { JwtVerifier } from '@suntek/key-signer';
import { connectRedis, ReplayCache } from '@suntek/redis-kit';
import { AssertionVerifier } from '@suntek/service-assertion';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { closeDatabases, createDatabases } from './db/database.js';

const config = loadConfig(process.env);
const dbs = createDatabases(config);
const adminAuth =
  config.IDENTITY_ISSUER !== undefined && config.IDENTITY_JWKS_JSON !== undefined
    ? {
        verifier: new JwtVerifier(
          JSON.parse(config.IDENTITY_JWKS_JSON) as ConstructorParameters<typeof JwtVerifier>[0],
        ),
        issuer: config.IDENTITY_ISSUER,
        audience: config.CONSOLE_AUDIENCE,
      }
    : undefined;
const secrets =
  config.SUNTEK_DATA_KEYS !== undefined ? LocalSecretProvider.fromEnv(process.env) : undefined;
const redis =
  config.SERVICE_ASSERTION_MODE === 'required' && config.UMBRELLA_REDIS_URL !== undefined
    ? await connectRedis({ url: config.UMBRELLA_REDIS_URL, name: 'umbrella-api' })
    : undefined;
const serviceAssertions =
  redis && config.GATEWAY_ISSUER !== undefined && config.GATEWAY_JWKS_JSON !== undefined
    ? new AssertionVerifier({
        verifier: new JwtVerifier(
          JSON.parse(config.GATEWAY_JWKS_JSON) as ConstructorParameters<typeof JwtVerifier>[0],
        ),
        issuers: [config.GATEWAY_ISSUER],
        audience: 'umbrella-api',
        replay: new ReplayCache(redis, 'umbrella'),
      })
    : undefined;
const app = await buildApp({ config, dbs, adminAuth, secrets, serviceAssertions });
if (!serviceAssertions)
  app.log.warn('service assertions disabled: direct (non-gateway) calls accepted');
if (!adminAuth) app.log.warn('operator auth not configured: /v1/admin routes will return 401');
if (!secrets) app.log.warn('field encryption not configured: onboarding will return 503');

let closing = false;
async function shutdown(signal: string): Promise<void> {
  if (closing) return;
  closing = true;
  app.log.info({ signal }, 'shutting down');
  const timer = setTimeout(() => process.exit(1), 10_000);
  timer.unref();
  await app.close();
  await closeDatabases(dbs);
  redis?.disconnect();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

await app.listen({ host: config.HOST, port: config.PORT });
