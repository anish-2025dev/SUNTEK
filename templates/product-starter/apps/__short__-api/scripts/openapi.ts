import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { JwtVerifier, LocalEs256Signer } from '@suntek/key-signer';
import { AssertionVerifier } from '@suntek/service-assertion';
import type { Database } from '@__PRODUCT_KEY__/__short__-db';
import { buildApp } from '../src/app.js';

/** Writes the OpenAPI 3.1 contract to docs/openapi/__short__-api.json (no connection is made). */
const db = new Kysely<Database>({
  dialect: new PostgresDialect({ pool: new pg.Pool({ max: 1 }) }),
});
const { signer } = await LocalEs256Signer.generate('openapi');
const unused = () => Promise.reject(new Error('not used'));
const app = await buildApp({
  config: { LOG_LEVEL: 'silent', TRUST_PROXY: false, PRODUCT_KEY: '__PRODUCT_KEY__' },
  db,
  probes: [],
  verifier: new AssertionVerifier({
    verifier: new JwtVerifier([await signer.publicJwk()]),
    issuers: ['urn:openapi'],
    audience: '__PRODUCT_KEY__-api',
    replay: { firstUse: () => Promise.resolve(false) },
  }),
  gatewayIssuer: 'urn:openapi',
  umbrellaIssuer: null,
  guard: { enforce: unused },
  access: { resolve: unused },
});
await app.ready();
const out = path.resolve(import.meta.dirname, '../../../docs/openapi/__short__-api.json');
await mkdir(path.dirname(out), { recursive: true });
await writeFile(out, `${JSON.stringify(app.swagger(), null, 2)}\n`);
await app.close();
await db.destroy();
process.stdout.write(`wrote ${out}\n`);
