import { JwtVerifier, LocalEs256Signer } from '@suntek/key-signer';
import { connectRedis, RevocationStore } from '@suntek/redis-kit';
import type { GatewayDeps } from './app.js';
import type { GatewayConfig } from './config.js';
import { Upstream } from './proxy.js';
import { defaultRoutes, productRoutes, productUpstreamName } from './routes-table.js';

/** Revocation TTL is the identity-api's concern; the gateway only reads (EXISTS). */
const READ_ONLY_TTL = 1025;

export async function createRuntime(config: GatewayConfig) {
  const redis = await connectRedis({ url: config.GATEWAY_REDIS_URL, name: 'gateway-bff' });
  const signer = await LocalEs256Signer.fromPkcs8Pem(
    config.GATEWAY_ASSERTION_KID,
    config.GATEWAY_ASSERTION_KEY_PEM.replace(/\\n/g, '\n'),
  );
  const deps: GatewayDeps = {
    routes: [
      ...defaultRoutes({ console: config.CONSOLE_AUDIENCE, shell: config.SHELL_AUDIENCE }),
      ...productRoutes(config.PRODUCT_ROUTES, config.SHELL_AUDIENCE),
    ],
    upstreams: {
      identity: new Upstream(config.IDENTITY_UPSTREAM_URL, config.UPSTREAM_TIMEOUT_MS),
      umbrella: new Upstream(config.UMBRELLA_UPSTREAM_URL, config.UPSTREAM_TIMEOUT_MS),
      ...Object.fromEntries(
        config.PRODUCT_ROUTES.map((p) => [
          productUpstreamName(p.productKey),
          new Upstream(p.upstream, config.UPSTREAM_TIMEOUT_MS),
        ]),
      ),
    },
    verifier: new JwtVerifier({ url: new URL(config.IDENTITY_JWKS_URL) }),
    identityIssuer: config.IDENTITY_ISSUER,
    revocations: new RevocationStore(redis, READ_ONLY_TTL),
    signer,
    gatewayIssuer: config.GATEWAY_ISSUER,
    allowedOrigins: config.ALLOWED_ORIGINS,
    redis,
    logLevel: config.LOG_LEVEL,
    trustProxy: config.TRUST_PROXY,
  };
  return {
    deps,
    close: () => {
      redis.disconnect();
    },
  };
}
