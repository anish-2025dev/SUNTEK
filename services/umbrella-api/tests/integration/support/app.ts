import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from 'fastify';
import { LocalSecretProvider } from '@suntek/crypto-kit';
import { JwtVerifier, LocalEs256Signer, buildJwks } from '@suntek/key-signer';
import { buildApp, type AppDeps } from '../../../src/app.js';
import type { TestDatabase } from '@suntek/umbrella-db/testing';

export const ISSUER = 'https://identity.suntek.test';
export const AUDIENCE = 'umbrella-console';

export interface AdminFixture {
  adminId: string;
  sid: string;
  issuerSubject: string;
}

export interface TestApp {
  app: FastifyInstance;
  secrets: LocalSecretProvider;
  token: (
    admin: AdminFixture,
    overrides?: { audience?: string; signer?: LocalEs256Signer },
  ) => Promise<string>;
  call: (
    method: 'GET' | 'POST' | 'PATCH',
    url: string,
    opts?: { token?: string; body?: unknown; key?: string },
  ) => Promise<LightMyRequestResponse>;
  close: () => Promise<void>;
}

export const newKey = () => `test_${randomBytes(12).toString('hex')}`;

/** The real app, wired to the test database with the least-privilege control role. */
export async function createTestApp(
  tdb: TestDatabase,
  extra: Pick<AppDeps, 'objectStore' | 'revocations'> = {},
): Promise<TestApp> {
  const { signer } = await LocalEs256Signer.generate('test-kid-1');
  const verifier = new JwtVerifier(await buildJwks([signer]));
  const secrets = new LocalSecretProvider({ k1: randomBytes(32) }, 'k1', randomBytes(32));
  const control = tdb.db('umbrella_control_svc', 20);
  const tenant = tdb.db('umbrella_tenant_svc', 2);
  const app = await buildApp({
    config: { LOG_LEVEL: 'silent', TRUST_PROXY: false, APP_ENV: 'test' },
    dbs: { control, tenant },
    adminAuth: { verifier, issuer: ISSUER, audience: AUDIENCE },
    secrets,
    ...extra,
  });
  await app.ready();
  return {
    app,
    secrets,
    token: (admin, overrides = {}) =>
      (overrides.signer ?? signer).sign(
        { sid: admin.sid, adm: admin.adminId },
        {
          issuer: ISSUER,
          audience: overrides.audience ?? AUDIENCE,
          subject: admin.issuerSubject,
          ttlSeconds: 300,
          jwtId: randomUUID(),
        },
      ),
    call: (method, url, opts = {}) => {
      const headers: Record<string, string> = {};
      if (opts.token !== undefined) headers.authorization = `Bearer ${opts.token}`;
      if (opts.key !== undefined) headers['idempotency-key'] = opts.key;
      const req: InjectOptions = { method, url, headers };
      if (opts.body !== undefined) req.payload = opts.body as object;
      return app.inject(req);
    },
    close: () => app.close(),
  };
}
