import { LocalSecretProvider } from '@suntek/crypto-kit';
import { JwtVerifier } from '@suntek/key-signer';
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
const app = await buildApp({ config, dbs, adminAuth, secrets });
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
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

await app.listen({ host: config.HOST, port: config.PORT });
