import { z } from 'zod';

const bool = z.enum(['true', 'false']).transform((v) => v === 'true');
const csv = z.string().transform((v) =>
  v
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0),
);

const productRoutes = z
  .string()
  .default('[]')
  .transform((raw, ctx) => {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      ctx.addIssue({ code: 'custom', message: 'invalid JSON' });
      return z.NEVER;
    }
  })
  .pipe(
    z
      .array(
        z
          .object({ productKey: z.string().regex(/^[a-z][a-z0-9-]{1,47}$/), upstream: z.url() })
          .strict(),
      )
      .max(50)
      .refine((a) => new Set(a.map((p) => p.productKey)).size === a.length, 'duplicate productKey'),
  );

export const configSchema = z
  .object({
    APP_ENV: z
      .enum(['development', 'test', 'demo', 'staging', 'production'])
      .default('development'),
    HOST: z.string().default('0.0.0.0'),
    PORT: z.coerce.number().int().min(1).max(65535).default(4300),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    TRUST_PROXY: bool.default(false),
    /** Valkey as the `gateway` ACL user: read `revoked:*`, own `rl:gateway:*`. */
    GATEWAY_REDIS_URL: z.string().startsWith('redis'),
    /** Issuer of user tokens and where its JWKS is fetched (internal URL in deployments). */
    IDENTITY_ISSUER: z.url(),
    IDENTITY_JWKS_URL: z.url(),
    IDENTITY_UPSTREAM_URL: z.url(),
    UMBRELLA_UPSTREAM_URL: z.url(),
    /** The gateway's own assertion identity and ES256 key (PKCS#8 PEM, `\n` escaped). */
    GATEWAY_ISSUER: z.url(),
    GATEWAY_ASSERTION_KEY_PEM: z.string().min(100),
    GATEWAY_ASSERTION_KID: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
    ALLOWED_ORIGINS: csv.default([]),
    CONSOLE_AUDIENCE: z.string().min(3).default('umbrella-console'),
    SHELL_AUDIENCE: z.string().min(3).default('umbrella-shell'),
    /** First-party product APIs: `[{"productKey":"suntek-hrs","upstream":"http://hrs-api:4400"}]`. */
    PRODUCT_ROUTES: productRoutes,
    UPSTREAM_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(10_000),
  })
  .superRefine((c, ctx) => {
    const deployed = c.APP_ENV === 'staging' || c.APP_ENV === 'production' || c.APP_ENV === 'demo';
    if (deployed && c.ALLOWED_ORIGINS.length === 0) {
      ctx.addIssue({ code: 'custom', path: ['ALLOWED_ORIGINS'], message: 'required' });
    }
    if (deployed) {
      for (const key of ['IDENTITY_JWKS_URL', 'IDENTITY_ISSUER', 'GATEWAY_ISSUER'] as const) {
        if (!c[key].startsWith('https://')) {
          ctx.addIssue({ code: 'custom', path: [key], message: 'https required' });
        }
      }
    }
  });

export type GatewayConfig = z.infer<typeof configSchema>;

export function loadConfig(env: Record<string, string | undefined>): GatewayConfig {
  const parsed = configSchema.safeParse(env);
  if (!parsed.success) {
    const names = parsed.error.issues.map((i) => i.path.join('.')).join(', ');
    throw new Error(`invalid configuration: ${names}`);
  }
  return parsed.data;
}
