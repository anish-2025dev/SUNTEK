import { z } from 'zod';
import { isLoopbackUrl } from './sms/sms.js';

const bool = z.enum(['true', 'false']).transform((v) => v === 'true');
const csv = z.string().transform((v) =>
  v
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0),
);

export const configSchema = z
  .object({
    APP_ENV: z
      .enum(['development', 'test', 'demo', 'staging', 'production'])
      .default('development'),
    HOST: z.string().default('0.0.0.0'),
    PORT: z.coerce.number().int().min(1).max(65535).default(4200),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    TRUST_PROXY: bool.default(false),
    /** umbrella_db as `umbrella_auth_svc` (identity schema + read-only org/membership lookups). */
    IDENTITY_DB_URL: z.string().startsWith('postgres'),
    DB_POOL_MAX: z.coerce.number().int().min(1).max(50).default(10),
    DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(5_000),
    /** Valkey as the `identity` ACL user (rl:identity:*, revoked:*, jti:identity:*). */
    IDENTITY_REDIS_URL: z.string().startsWith('redis'),
    IDENTITY_ISSUER: z.url(),
    /** Current ES256 signing key (PKCS#8 PEM, `\n` escaped). OCI/Azure Vault signers replace it in Sprint 7. */
    IDENTITY_SIGNING_KEY_PEM: z.string().min(100),
    IDENTITY_SIGNING_KID: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
    /** Public JWKs of retired keys still inside the overlap window (JSON array). */
    IDENTITY_PREVIOUS_JWKS_JSON: z.string().default('[]'),
    /** Browser origins allowed to call cookie-authenticated endpoints (CSRF allow-list). */
    ALLOWED_ORIGINS: csv.default([]),
    COOKIE_SECURE: bool.default(true),
    CONSOLE_AUDIENCE: z.string().min(3).default('umbrella-console'),
    SHELL_AUDIENCE: z.string().min(3).default('umbrella-shell'),
    IDENTITY_AUDIENCE: z.string().min(3).default('suntek-identity'),
    SUNTEK_DATA_KEYS: z.string().min(1),
    SUNTEK_ACTIVE_DATA_KEY: z.string().min(1),
    SUNTEK_LOOKUP_KEY: z.string().min(1),
    /**
     * `console`: in-memory dev sender that logs nothing sensitive (dev/test only).
     * `sink`: POSTs codes to `SMS_SINK_URL` on loopback for end-to-end tests (development/test only).
     */
    SMS_PROVIDER: z.enum(['console', 'sink', 'msg91']).default('console'),
    SMS_SINK_URL: z.url().optional(),
    MSG91_AUTH_KEY: z.string().min(8).optional(),
    MSG91_TEMPLATE_ID: z.string().min(4).optional(),
  })
  .superRefine((c, ctx) => {
    const deployed = c.APP_ENV === 'staging' || c.APP_ENV === 'production' || c.APP_ENV === 'demo';
    if (deployed && c.SMS_PROVIDER === 'console') {
      ctx.addIssue({
        code: 'custom',
        path: ['SMS_PROVIDER'],
        message: 'console provider not allowed',
      });
    }
    if (c.SMS_PROVIDER === 'sink') {
      const local = c.APP_ENV === 'development' || c.APP_ENV === 'test';
      if (!local || !c.SMS_SINK_URL || !isLoopbackUrl(c.SMS_SINK_URL)) {
        ctx.addIssue({
          code: 'custom',
          path: ['SMS_SINK_URL'],
          message: 'sink needs development/test and a loopback http URL',
        });
      }
    }
    if (deployed && !c.COOKIE_SECURE) {
      ctx.addIssue({ code: 'custom', path: ['COOKIE_SECURE'], message: 'must be true' });
    }
    if (c.SMS_PROVIDER === 'msg91' && (!c.MSG91_AUTH_KEY || !c.MSG91_TEMPLATE_ID)) {
      ctx.addIssue({ code: 'custom', path: ['MSG91_AUTH_KEY'], message: 'required for msg91' });
    }
  });

export type IdentityConfig = z.infer<typeof configSchema>;

export function loadConfig(env: Record<string, string | undefined>): IdentityConfig {
  const parsed = configSchema.safeParse(env);
  if (!parsed.success) {
    // Names only: values may be credentials.
    const names = parsed.error.issues.map((i) => i.path.join('.')).join(', ');
    throw new Error(`invalid configuration: ${names}`);
  }
  return parsed.data;
}
