import pg from 'pg';
import { Kysely, PostgresDialect } from 'kysely';

export interface PoolOptions {
  connectionString: string;
  /** Bounded per container; size from (DB max_connections - reserve) / replicas. */
  max: number;
  applicationName: string;
  statementTimeoutMs?: number;
  idleInTransactionTimeoutMs?: number;
  connectionTimeoutMs?: number;
  idleTimeoutMs?: number;
}

// Return bigint/numeric as strings: money and counters must never become JS floats.
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => v);
pg.types.setTypeParser(pg.types.builtins.NUMERIC, (v) => v);

export function createPool(options: PoolOptions): pg.Pool {
  if (!Number.isInteger(options.max) || options.max < 1 || options.max > 100) {
    throw new Error('pool max must be an integer between 1 and 100');
  }
  const pool = new pg.Pool({
    connectionString: options.connectionString,
    max: options.max,
    application_name: options.applicationName,
    statement_timeout: options.statementTimeoutMs ?? 5_000,
    idle_in_transaction_session_timeout: options.idleInTransactionTimeoutMs ?? 10_000,
    connectionTimeoutMillis: options.connectionTimeoutMs ?? 3_000,
    idleTimeoutMillis: options.idleTimeoutMs ?? 30_000,
  });
  // An idle client error must not crash the process; the pool discards the client.
  pool.on('error', () => undefined);
  return pool;
}

export function createDb<DB>(pool: pg.Pool): Kysely<DB> {
  return new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
}
