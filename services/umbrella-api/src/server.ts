import { LocalSecretProvider } from '@suntek/crypto-kit';
import { JwtVerifier, LocalEs256Signer } from '@suntek/key-signer';
import { connectRedis, ReplayCache, RevocationStore } from '@suntek/redis-kit';
import { S3ObjectStore } from '@suntek/object-store';
import { AssertionVerifier } from '@suntek/service-assertion';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { closeDatabases, createDatabases } from './db/database.js';
import { parsePeers } from './modules/entitlements/peers.js';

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
type Jwks = ConstructorParameters<typeof JwtVerifier>[0];
const peerList = parsePeers(config.PEER_SERVICES_JSON, config.GATEWAY_ISSUER);
const peers = new Map(peerList.map((p) => [p.issuer, p.productKey]));
const serviceAssertions =
  redis && config.GATEWAY_ISSUER !== undefined && config.GATEWAY_JWKS_JSON !== undefined
    ? new AssertionVerifier({
        trusted: [
          {
            issuer: config.GATEWAY_ISSUER,
            verifier: new JwtVerifier(JSON.parse(config.GATEWAY_JWKS_JSON) as Jwks),
          },
          ...peerList.map((p) => ({ issuer: p.issuer, verifier: new JwtVerifier(p.jwks as Jwks) })),
        ],
        audience: 'umbrella-api',
        replay: new ReplayCache(redis, 'umbrella'),
      })
    : undefined;
const lease =
  config.UMBRELLA_LEASE_KEY_PEM !== undefined && config.UMBRELLA_LEASE_KID !== undefined
    ? {
        signer: await LocalEs256Signer.fromPkcs8Pem(
          config.UMBRELLA_LEASE_KID,
          config.UMBRELLA_LEASE_KEY_PEM.replace(/\\n/g, '\n'),
        ),
        issuer: config.UMBRELLA_LEASE_ISSUER,
        ttlSeconds: config.ENTITLEMENT_LEASE_TTL_SECONDS,
      }
    : undefined;
const objectStore =
  config.S3_ENDPOINT !== undefined &&
  config.S3_ACCESS_KEY !== undefined &&
  config.S3_SECRET_KEY !== undefined
    ? new S3ObjectStore({
        flavor: config.STORAGE_PROVIDER === 'oci_s3' ? 'oci' : 'generic',
        endpoint: config.S3_ENDPOINT,
        region: config.S3_REGION,
        bucket: config.UMBRELLA_S3_BUCKET,
        prefix: 'umbrella/',
        accessKeyId: config.S3_ACCESS_KEY,
        secretAccessKey: config.S3_SECRET_KEY,
      })
    : undefined;
const app = await buildApp({
  config,
  dbs,
  adminAuth,
  secrets,
  serviceAssertions,
  lease,
  peers,
  webhookAllowPrivateTargets: config.WEBHOOK_ALLOW_PRIVATE_TARGETS,
  // Access tokens live ≤ 900 s; the key must outlive them plus skew (CLAUDE.md §4).
  revocations: redis ? new RevocationStore(redis, RevocationStore.ttlFor(900, 5)) : undefined,
  objectStore,
});
if (!serviceAssertions)
  app.log.warn('service assertions disabled: direct (non-gateway) calls accepted');
if (!adminAuth) app.log.warn('operator auth not configured: /v1/admin routes will return 401');
if (!lease) app.log.warn('lease key not configured: entitlement resolve will return 503');
if (!objectStore) app.log.warn('object storage not configured: agreement routes will return 503');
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
  objectStore?.destroy();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

await app.listen({ host: config.HOST, port: config.PORT });
