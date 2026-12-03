import type { FastifyInstance } from 'fastify';
import { captureRawBody, createServiceApp } from '@suntek/http-kit';
import type { AssertionVerifier } from '@suntek/service-assertion';
import type { AppConfig } from './config.js';
import type { Databases } from './db/database.js';
import type { ISecretProvider } from '@suntek/crypto-kit';
import { createAdminGuard, type AdminAuthOptions } from './http/admin-auth.js';
import { createMemberGuard } from './http/member-auth.js';
import { requireServiceAssertions } from './http/service-assertion.js';
import type { IObjectStore } from '@suntek/object-store';
import { accessRoutes } from './modules/access/routes.js';
import { accessCatalogRoutes } from './modules/access-catalogs/routes.js';
import { agreementRoutes } from './modules/agreements/routes.js';
import { auditRoutes } from './modules/audit/routes.js';
import { entitlementRoutes } from './modules/entitlements/routes.js';
import type { LeaseIssuer } from './modules/entitlements/service.js';
import { healthRoutes } from './modules/health/routes.js';
import { meRoutes } from './modules/me/routes.js';
import { manifestRoutes } from './modules/manifests/routes.js';
import { orgAdminRoutes } from './modules/org-admin/routes.js';
import { organizationRoutes } from './modules/organizations/routes.js';
import type { RevocationSink } from './modules/organizations/service.js';
import { productRoutes } from './modules/products/routes.js';
import { subscriptionRoutes } from './modules/subscriptions/routes.js';
import { webhookRoutes } from './modules/webhooks/routes.js';

export interface AppDeps {
  config: Pick<AppConfig, 'LOG_LEVEL' | 'TRUST_PROXY' | 'APP_ENV'>;
  dbs: Pick<Databases, 'control' | 'tenant'>;
  /** Operator token verification. Absent → every operator route fails closed with 401. */
  adminAuth?: AdminAuthOptions | undefined;
  /** Field encryption keys. Absent → PII-writing routes fail closed with 503. */
  secrets?: ISecretProvider | undefined;
  /**
   * Gateway assertion verification (V4 §8). Present → every non-health route requires a valid,
   * single-use assertion (`SERVICE_ASSERTION_MODE=required`, mandatory when deployed).
   */
  serviceAssertions?: AssertionVerifier | undefined;
  /** Entitlement lease signing (internal resolve). Absent → resolve fails closed with 503. */
  lease?: LeaseIssuer | undefined;
  /**
   * Peer service assertion issuers → the product key each may resolve. The gateway is never a peer:
   * internal routes refuse gateway-minted assertions.
   */
  peers?: ReadonlyMap<string, string> | undefined;
  /** Test/development only (config refuses it when deployed). */
  webhookAllowPrivateTargets?: boolean | undefined;
  /**
   * `revoked:sid:*` writer for organization suspension (fast path after commit). The outbox relay
   * re-applies every revocation, so absence only delays gateway-side rejection, never loses it.
   */
  revocations?: RevocationSink | undefined;
  /** Agreement bytes (umbrella prefix). Absent → agreement upload/publish/content return 503. */
  objectStore?: IObjectStore | undefined;
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const app = await createServiceApp({
    title: 'Suntek Umbrella API',
    version: '0.1.0',
    logLevel: deps.config.LOG_LEVEL,
    trustProxy: deps.config.TRUST_PROXY,
    securitySchemes: {
      adminBearer: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        description:
          'ES256 operator access token (audience umbrella-console) bound to an MFA-verified session.',
      },
      serviceAssertion: {
        type: 'apiKey',
        in: 'header',
        name: 'x-service-assertion',
        description:
          'ES256 service assertion (typ suntek-assertion+jwt, ≤ 30 s, bound to method, path and body, single use).',
      },
    },
  });
  app.decorateRequest('admin', null);
  app.decorateRequest('serviceAssertion', null);
  app.decorateRequest('member', null);
  captureRawBody(app);
  if (deps.serviceAssertions) {
    requireServiceAssertions(app, deps.serviceAssertions, new Set(deps.peers?.keys() ?? []));
  }

  await app.register(healthRoutes(deps.dbs));
  const adminDeps = {
    control: deps.dbs.control,
    guard: createAdminGuard(deps.dbs.control, deps.adminAuth),
  };
  await app.register(productRoutes(adminDeps));
  await app.register(
    organizationRoutes({ ...adminDeps, secrets: deps.secrets, revocations: deps.revocations }),
  );
  await app.register(subscriptionRoutes(adminDeps));
  await app.register(manifestRoutes(adminDeps));
  await app.register(accessCatalogRoutes(adminDeps));
  await app.register(agreementRoutes({ ...adminDeps, objectStore: deps.objectStore }));
  const memberGuard = createMemberGuard(deps.dbs.tenant);
  await app.register(
    meRoutes({ tenant: deps.dbs.tenant, guard: memberGuard, objectStore: deps.objectStore }),
  );
  await app.register(
    orgAdminRoutes({
      tenant: deps.dbs.tenant,
      control: deps.dbs.control,
      secrets: deps.secrets,
      revocations: deps.revocations,
      guard: memberGuard,
    }),
  );
  await app.register(auditRoutes(adminDeps));
  await app.register(
    webhookRoutes({
      ...adminDeps,
      secrets: deps.secrets,
      allowPrivateTargets: deps.webhookAllowPrivateTargets ?? false,
    }),
  );
  await app.register(
    accessRoutes({
      control: deps.dbs.control,
      tenant: deps.dbs.tenant,
      peers: deps.peers ?? new Map(),
      secrets: deps.secrets,
    }),
  );
  await app.register(
    entitlementRoutes({
      control: deps.dbs.control,
      lease: deps.lease,
      peers: deps.peers ?? new Map(),
    }),
  );

  if (deps.config.APP_ENV !== 'production') {
    app.get('/openapi.json', { config: { serviceAssertion: false }, schema: { hide: true } }, () =>
      app.swagger(),
    );
  }
  return app;
}
