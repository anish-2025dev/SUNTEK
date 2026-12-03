import { z } from 'zod';

export const configSchema = z.object({
  APP_ENV: z.enum(['development', 'test', 'demo', 'staging', 'production']).default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(__WORKER_PORT__),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /** `__short___worker` role: RLS-bound for tenant tables (sets the tenant per event), owns nothing. */
  __SHORT___WORKER_DB_URL: z.string().startsWith('postgres'),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(20).default(4),
  /** Valkey holding `stream:umbrella-events` (the `__short__` ACL user may only read and consume it). */
  __SHORT___REDIS_URL: z.string().startsWith('redis'),
  EVENTS_STREAM: z
    .string()
    .regex(/^stream:[a-z0-9:-]{1,60}$/)
    .default('stream:umbrella-events'),
  CONSUMER_GROUP: z
    .string()
    .regex(/^[a-z][a-z0-9.-]{2,63}$/)
    .default('__PRODUCT_KEY__'),
  /** Unique per replica; defaults to the container host name. */
  CONSUMER_NAME: z
    .string()
    .regex(/^[A-Za-z0-9._-]{1,64}$/)
    .optional(),
  BATCH_SIZE: z.coerce.number().int().min(1).max(500).default(50),
  /** Inbox rows older than this are pruned (redelivery after this long is impossible: stream MAXLEN). */
  INBOX_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(30),
});

export type Config = z.infer<typeof configSchema>;

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = configSchema.safeParse(env);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((i) => i.path.join('.')).join(', ');
    throw new Error(`invalid __short__-worker configuration: ${fields}`);
  }
  return parsed.data;
}
