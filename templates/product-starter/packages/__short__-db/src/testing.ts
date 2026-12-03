import { randomBytes } from 'node:crypto';
import pg from 'pg';
import type { Kysely } from 'kysely';
import { migrate } from '@suntek/db-migrate';
import { createDb, createPool } from '@suntek/tenant-db';
import { bootstrap__Short__Database, type __Short__Role, type __Short__RuntimeRole } from './bootstrap.js';
import { MIGRATIONS_DIR } from './paths.js';
import type { Database } from './schema.js';

export { MIGRATIONS_DIR };
export * from './isolation.js';

/** Admin URL of an ephemeral PostgreSQL 18 (docker compose locally, service container in CI). */
export const ADMIN_URL =
  process.env.PG_ADMIN_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

export interface TestDatabase {
  name: string;
  url: (role: __Short__Role) => string;
  db: (role: __Short__RuntimeRole, max?: number) => Kysely<Database>;
  pool: (role: __Short__Role, max?: number) => pg.Pool;
  admin: () => Promise<pg.Client>;
  drop: () => Promise<void>;
}

/** Creates a fresh, uniquely named database, bootstraps roles and applies every migration from scratch. */
export async function createTestDatabase(
  options: { migrate?: boolean } = {},
): Promise<TestDatabase> {
  const name = `__short___t_${randomBytes(6).toString('hex')}`;
  // Roles are cluster-global: reuse configured passwords so a test run never changes the credentials of
  // a dev database on the same server. Random ones only on a throwaway server.
  const fallback = `t-${randomBytes(12).toString('hex')}`;
  const env = process.env;
  const passwords: Record<__Short__Role, string> = {
    __short___owner: env.__SHORT___OWNER_PASSWORD ?? fallback,
    __short___app: env.__SHORT___APP_PASSWORD ?? fallback,
    __short___worker: env.__SHORT___WORKER_PASSWORD ?? fallback,
  };
  await bootstrap__Short__Database({ adminUrl: ADMIN_URL, databaseName: name, passwords });
  const url = (role: __Short__Role) => {
    const u = new URL(ADMIN_URL);
    u.username = role;
    u.password = passwords[role];
    u.pathname = `/${name}`;
    return u.toString();
  };
  if (options.migrate !== false) await migrate(url('__short___owner'), MIGRATIONS_DIR);
  const pools: pg.Pool[] = [];
  const dbs: Kysely<Database>[] = [];
  return {
    name,
    url,
    pool: (role, max = 5) => {
      const p = createPool({ connectionString: url(role), max, applicationName: `test:${role}` });
      pools.push(p);
      return p;
    },
    db: (role, max = 5) => {
      const d = createDb<Database>(
        createPool({ connectionString: url(role), max, applicationName: `test:${role}` }),
      );
      dbs.push(d);
      return d;
    },
    admin: async () => {
      const u = new URL(ADMIN_URL);
      u.pathname = `/${name}`;
      const c = new pg.Client({ connectionString: u.toString() });
      await c.connect();
      return c;
    },
    drop: async () => {
      await Promise.all(dbs.map((d) => d.destroy()));
      await Promise.all(pools.map((p) => p.end()));
      const c = new pg.Client({ connectionString: ADMIN_URL });
      await c.connect();
      await c.query(`drop database if exists ${c.escapeIdentifier(name)} with (force)`);
      await c.end();
    },
  };
}
