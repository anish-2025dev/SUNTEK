import { z } from 'zod';

const bool = z.enum(['true', 'false']).transform((v) => v === 'true');

export const configSchema = z
  .object({
    APP_ENV: z
      .enum(['development', 'test', 'demo', 'staging', 'production'])
      .default('development'),
    HOST: z.string().default('0.0.0.0'),
    PORT: z.coerce.number().int().min(1).max(65535).default(4100),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    TRUST_PROXY: bool.default(false),
    UMBRELLA_DB_URL: z.string().startsWith('postgres'),
    UMBRELLA_TENANT_DB_URL: z.string().startsWith('postgres'),
    DB_POOL_MAX: z.coerce.number().int().min(1).max(50).default(10),
    DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(5_000),
    // Operator auth: tokens issued by identity-api (Sprint 2). JWKS is public material only.
    IDENTITY_ISSUER: z.url().optional(),
    CONSOLE_AUDIENCE: z.string().min(3).default('umbrella-console'),
    IDENTITY_JWKS_JSON: z.string().min(2).optional(),
    // Gateway → downstream trust (V4 §8). `required` in every deployed environment.
    SERVICE_ASSERTION_MODE: z.enum(['off', 'required']).default('off'),
    GATEWAY_ISSUER: z.url().optional(),
    /** Public JWKS of the gateway's assertion keys (JSON), overlapping kids during rotation. */
    GATEWAY_JWKS_JSON: z.string().min(2).optional(),
    /** Valkey as the `umbrella` ACL user: single-use assertion `jti`s (`jti:umbrella:*`). */
    UMBRELLA_REDIS_URL: z.string().startsWith('redis').optional(),
    // Field encryption (see @suntek/crypto-kit LocalSecretProvider).
    SUNTEK_DATA_KEYS: z.string().min(1).optional(),
    SUNTEK_ACTIVE_DATA_KEY: z.string().min(1).optional(),
    SUNTEK_LOOKUP_KEY: z.string().min(1).optional(),
  })
  .superRefine((c, ctx) => {
    // Deployed environments must not silently run with operator auth or encryption disabled.
    if (c.APP_ENV === 'staging' || c.APP_ENV === 'production' || c.APP_ENV === 'demo') {
      for (const key of [
        'IDENTITY_ISSUER',
        'IDENTITY_JWKS_JSON',
        'SUNTEK_DATA_KEYS',
        'SUNTEK_ACTIVE_DATA_KEY',
        'SUNTEK_LOOKUP_KEY',
      ] as const) {
        if (c[key] === undefined)
          ctx.addIssue({ code: 'custom', path: [key], message: 'required' });
      }
      if (c.SERVICE_ASSERTION_MODE !== 'required') {
        ctx.addIssue({
          code: 'custom',
          path: ['SERVICE_ASSERTION_MODE'],
          message: 'must be required',
        });
      }
    }
    if (c.SERVICE_ASSERTION_MODE === 'required') {
      for (const key of ['GATEWAY_ISSUER', 'GATEWAY_JWKS_JSON', 'UMBRELLA_REDIS_URL'] as const) {
        if (c[key] === undefined)
          ctx.addIssue({ code: 'custom', path: [key], message: 'required' });
      }
    }
  });

export type AppConfig = z.infer<typeof configSchema>;

export function loadConfig(env: Record<string, string | undefined>): AppConfig {
  const parsed = configSchema.safeParse(env);
  if (!parsed.success) {
    // Report only variable names, never values (they may hold credentials).
    const names = parsed.error.issues.map((i) => i.path.join('.')).join(', ');
    throw new Error(`invalid configuration: ${names}`);
  }
  return parsed.data;
}
