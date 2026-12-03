import { z } from 'zod';

const bool = z.enum(['true', 'false']).transform((v) => v === 'true');
const kid = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/);
const pem = z
  .string()
  .min(100)
  .transform((v) => v.replace(/\\n/g, '\n'));
const jwksJson = z
  .string()
  .min(2)
  .transform((v, ctx) => {
    try {
      const parsed = JSON.parse(v) as unknown;
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        Array.isArray((parsed as { keys?: unknown }).keys)
      ) {
        return parsed as { keys: Record<string, unknown>[] };
      }
    } catch {
      // fall through
    }
    ctx.addIssue({ code: 'custom', message: 'must be a JWKS JSON object' });
    return z.NEVER;
  });

/**
 * __short__-api configuration. There is no "assertions off" mode: the API only ever serves requests that
 * carry a verified gateway (or Umbrella) assertion, so every trust input is required at start-up.
 */
export const configSchema = z
  .object({
    APP_ENV: z
      .enum(['development', 'test', 'demo', 'staging', 'production'])
      .default('development'),
    HOST: z.string().default('0.0.0.0'),
    PORT: z.coerce.number().int().min(1).max(65535).default(__API_PORT__),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    TRUST_PROXY: bool.default(false),
    /** Product key registered in Umbrella; the gateway audience is `{key}-api`. */
    PRODUCT_KEY: z.literal('__PRODUCT_KEY__').default('__PRODUCT_KEY__'),
    /** `__short___app` role: RLS-bound, owns nothing. */
    __SHORT___API_DB_URL: z.string().startsWith('postgres'),
    DB_POOL_MAX: z.coerce.number().int().min(1).max(50).default(10),
    DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(5_000),
    /** Valkey as the `__short__` ACL user: assertion `jti`s, entitlement and access L2 caches. */
    __SHORT___REDIS_URL: z.string().startsWith('redis'),
    /** Event stream read for cache invalidation (plain XREAD; every replica sees every event). */
    EVENTS_STREAM: z
      .string()
      .regex(/^stream:[a-z0-9:-]{1,60}$/)
      .default('stream:umbrella-events'),
    // Gateway → product trust (V4 §8).
    GATEWAY_ISSUER: z.url(),
    GATEWAY_JWKS_JSON: jwksJson,
    // Umbrella → product calls (`/_umbrella/*`). Absent: those routes reject every caller.
    UMBRELLA_CALLER_ISSUER: z.string().min(3).optional(),
    UMBRELLA_CALLER_JWKS_JSON: jwksJson.optional(),
    // Product → Umbrella (entitlement leases, access resolve): this workload's peer key.
    UMBRELLA_INTERNAL_URL: z.url(),
    __SHORT___PEER_KEY_PEM: pem,
    __SHORT___PEER_KID: kid,
    UMBRELLA_LEASE_ISSUER: z.string().min(3).default('urn:suntek:umbrella'),
    UMBRELLA_LEASE_JWKS_JSON: jwksJson,
  })
  .superRefine((c, ctx) => {
    if ((c.UMBRELLA_CALLER_ISSUER === undefined) !== (c.UMBRELLA_CALLER_JWKS_JSON === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: ['UMBRELLA_CALLER_JWKS_JSON'],
        message: 'UMBRELLA_CALLER_ISSUER and UMBRELLA_CALLER_JWKS_JSON go together',
      });
    }
    const deployed = c.APP_ENV === 'staging' || c.APP_ENV === 'production' || c.APP_ENV === 'demo';
    if (deployed && !c.UMBRELLA_INTERNAL_URL.startsWith('https:')) {
      ctx.addIssue({
        code: 'custom',
        path: ['UMBRELLA_INTERNAL_URL'],
        message: 'must be https when deployed',
      });
    }
  });

export type Config = z.infer<typeof configSchema>;

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = configSchema.safeParse(env);
  if (!parsed.success) {
    // Names only: values may be secrets.
    const fields = parsed.error.issues.map((i) => i.path.join('.')).join(', ');
    throw new Error(`invalid __short__-api configuration: ${fields}`);
  }
  return parsed.data;
}
