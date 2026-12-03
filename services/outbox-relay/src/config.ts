import { z } from 'zod';

export const configSchema = z.object({
  APP_ENV: z.enum(['development', 'test', 'demo', 'staging', 'production']).default('development'),
  HOST: z.string().default('0.0.0.0'),
  /** Health endpoints only (no business API). */
  PORT: z.coerce.number().int().min(1).max(65535).default(4400),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /** PostgreSQL as `umbrella_worker_svc` (lease/ack outbox rows, prune). */
  WORKER_DB_URL: z.string().startsWith('postgres'),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(20).default(4),
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(5_000),
  /** Valkey as the `umbrella` ACL user (`stream:umbrella-*`). */
  UMBRELLA_REDIS_URL: z.string().startsWith('redis'),
  RELAY_BATCH_SIZE: z.coerce.number().int().min(1).max(500).default(100),
  RELAY_LEASE_SECONDS: z.coerce.number().int().min(5).max(300).default(30),
  RELAY_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(50).default(10),
  RELAY_BUSY_POLL_MS: z.coerce.number().int().min(10).max(10_000).default(250),
  RELAY_IDLE_POLL_MS: z.coerce.number().int().min(100).max(60_000).default(2_000),
  /**
   * TTL of `revoked:sid:*` keys the relay re-applies from `identity.sessions_revoked.v1` events. Must
   * exceed the longest access token (900 s) plus clock skew (CLAUDE.md §4).
   */
  REVOCATION_TTL_SECONDS: z.coerce.number().int().min(960).max(86_400).default(1_025),
  STREAM_MAXLEN: z.coerce.number().int().min(1_000).max(100_000_000).default(1_000_000),
  JANITOR_INTERVAL_MS: z.coerce.number().int().min(1_000).max(3_600_000).default(60_000),
  OUTBOX_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(7),
  PROCESSED_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(30),
});
export type RelayConfig = z.infer<typeof configSchema>;

export function loadConfig(env: NodeJS.ProcessEnv): RelayConfig {
  return configSchema.parse(env);
}
