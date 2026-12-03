import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { migrate } from '@suntek/db-migrate';
import { createDb, createPool } from '@suntek/tenant-db';
import type { Kysely } from 'kysely';
import { bootstrapUmbrellaDatabase, type UmbrellaRuntimeRole } from '../../../src/db/bootstrap.js';
import type { Database } from '../../../src/db/schema.js';

export const MIGRATIONS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../migrations',
);

/** Admin URL of an ephemeral PostgreSQL 18 (docker compose locally, service container in CI). */
export const ADMIN_URL =
  process.env.PG_ADMIN_URL ?? 'postgres://postgres:postgres@127.0.0.1:55432/postgres';

type Role = UmbrellaRuntimeRole | 'umbrella_owner';

export interface TestDatabase {
  name: string;
  url: (role: Role) => string;
  db: (role: UmbrellaRuntimeRole, max?: number) => Kysely<Database>;
  pool: (role: Role, max?: number) => pg.Pool;
  admin: () => Promise<pg.Client>;
  drop: () => Promise<void>;
}

/** Creates a fresh, uniquely named database, bootstraps roles and applies every migration from scratch. */
export async function createTestDatabase(
  options: { migrate?: boolean } = {},
): Promise<TestDatabase> {
  const name = `umbrella_t_${randomBytes(6).toString('hex')}`;
  // Roles are cluster-global: reuse the configured passwords so a test run never changes the
  // credentials of a dev/E2E database on the same server. Random ones only on a throwaway server.
  const fallback = `t-${randomBytes(12).toString('hex')}`;
  const env = process.env;
  const passwords: Record<Role, string> = {
    umbrella_owner: env.UMBRELLA_OWNER_PASSWORD ?? fallback,
    umbrella_control_svc: env.UMBRELLA_CONTROL_PASSWORD ?? fallback,
    umbrella_tenant_svc: env.UMBRELLA_TENANT_PASSWORD ?? fallback,
    umbrella_auth_svc: env.UMBRELLA_AUTH_PASSWORD ?? fallback,
    umbrella_worker_svc: env.UMBRELLA_WORKER_PASSWORD ?? fallback,
  };
  await bootstrapUmbrellaDatabase({ adminUrl: ADMIN_URL, databaseName: name, passwords });
  const base = new URL(ADMIN_URL);
  const url = (role: Role) => {
    const u = new URL(base.toString());
    u.username = role;
    u.password = passwords[role];
    u.pathname = `/${name}`;
    return u.toString();
  };
  if (options.migrate !== false) await migrate(url('umbrella_owner'), MIGRATIONS_DIR);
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
