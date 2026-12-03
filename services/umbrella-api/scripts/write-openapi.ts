import { writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { buildApp } from '../src/app.js';
import type { Database } from '../src/db/schema.js';

/** Writes the OpenAPI 3.1 contract to docs/openapi/umbrella-api.json (no database connection made). */
const db = new Kysely<Database>({
  dialect: new PostgresDialect({ pool: new pg.Pool({ max: 1 }) }),
});
const app = await buildApp({
  config: { LOG_LEVEL: 'silent', TRUST_PROXY: false, APP_ENV: 'test' },
  dbs: { control: db, tenant: db },
});
await app.ready();
const out = path.resolve(import.meta.dirname, '../../../docs/openapi/umbrella-api.json');
await mkdir(path.dirname(out), { recursive: true });
await writeFile(out, `${JSON.stringify(app.swagger(), null, 2)}\n`);
await app.close();
await db.destroy();
process.stdout.write(`wrote ${out}\n`);
