import type { Kysely } from 'kysely';
import type pg from 'pg';
import { createDb, createPool } from '@suntek/tenant-db';
import type { AppConfig } from '../config.js';
import type { Database } from '@suntek/umbrella-db';

/** One bounded pool per database role (V4 §7 role separation). */
export interface Databases {
  control: Kysely<Database>;
  tenant: Kysely<Database>;
  pools: pg.Pool[];
}

export function createDatabases(config: AppConfig): Databases {
  const opts = { max: config.DB_POOL_MAX, statementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS };
  const controlPool = createPool({
    ...opts,
    connectionString: config.UMBRELLA_DB_URL,
    applicationName: 'umbrella-api:control',
  });
  const tenantPool = createPool({
    ...opts,
    connectionString: config.UMBRELLA_TENANT_DB_URL,
    applicationName: 'umbrella-api:tenant',
  });
  return {
    control: createDb<Database>(controlPool),
    tenant: createDb<Database>(tenantPool),
    pools: [controlPool, tenantPool],
  };
}

export async function closeDatabases(dbs: Databases): Promise<void> {
  await Promise.all([dbs.control.destroy(), dbs.tenant.destroy()]);
}
