import { z } from 'zod';

const bool = z.enum(['true', 'false']).transform((v) => v === 'true');

export const configSchema = z
  .object({
    APP_ENV: z
      .enum(['development', 'test', 'demo', 'staging', 'production'])
      .default('development'),
    HOST: z.string().default('0.0.0.0'),
    /** Health endpoints only. */
    PORT: z.coerce.number().int().min(1).max(65535).default(4500),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    /** PostgreSQL as `umbrella_worker_svc`. */
    WORKER_DB_URL: z.string().startsWith('postgres'),
    DB_POOL_MAX: z.coerce.number().int().min(1).max(20).default(4),
    DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(5_000),
    /** Valkey as the `umbrella` ACL user (`stream:umbrella-*`). */
    UMBRELLA_REDIS_URL: z.string().startsWith('redis'),
    /** Field encryption keys (decrypt endpoint secrets); see @suntek/crypto-kit LocalSecretProvider. */
    SUNTEK_DATA_KEYS: z.string().min(1),
    SUNTEK_ACTIVE_DATA_KEY: z.string().min(1),
    SUNTEK_LOOKUP_KEY: z.string().min(1),
    FANOUT_BATCH_SIZE: z.coerce.number().int().min(1).max(500).default(50),
    SENDER_BATCH_SIZE: z.coerce.number().int().min(1).max(200).default(20),
    SENDER_PER_ENDPOINT: z.coerce.number().int().min(1).max(32).default(4),
    SENDER_BUSY_POLL_MS: z.coerce.number().int().min(10).max(10_000).default(200),
    SENDER_IDLE_POLL_MS: z.coerce.number().int().min(100).max(60_000).default(1_000),
    WEBHOOK_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(30_000).default(10_000),
    /** Development/test only (local receivers). Refused in deployed environments. */
    WEBHOOK_ALLOW_PRIVATE_TARGETS: bool.default(false),
    /** Extra CA (PEM, `\n` escaped) for test receivers with self-signed certificates. */
    WEBHOOK_EXTRA_CA_PEM: z.string().min(100).optional(),
  })
  .superRefine((c, ctx) => {
    const deployed = c.APP_ENV === 'staging' || c.APP_ENV === 'production' || c.APP_ENV === 'demo';
    if (deployed && c.WEBHOOK_ALLOW_PRIVATE_TARGETS) {
      ctx.addIssue({
        code: 'custom',
        path: ['WEBHOOK_ALLOW_PRIVATE_TARGETS'],
        message: 'forbidden',
      });
    }
    if (deployed && c.WEBHOOK_EXTRA_CA_PEM !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['WEBHOOK_EXTRA_CA_PEM'], message: 'forbidden' });
    }
  });
export type DispatcherConfig = z.infer<typeof configSchema>;

export function loadConfig(env: NodeJS.ProcessEnv): DispatcherConfig {
  const parsed = configSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(
      `invalid configuration: ${parsed.error.issues.map((i) => i.path.join('.')).join(', ')}`,
    );
  }
  return parsed.data;
}
