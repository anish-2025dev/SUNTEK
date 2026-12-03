import { z } from 'zod';

/**
 * Conventions every product plane shares with Umbrella and the gateway (V4 §4 "/_umbrella/* contract",
 * plan sprint-5 §7). Browser-safe: no Node built-ins.
 */
const productKey = z.string().regex(/^[a-z][a-z0-9-]{1,47}$/);
const semver = z.string().regex(/^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/);

/** Assertion audience the gateway mints for `/v1/p/{productKey}/…` (ADR 0014). */
export function productApiAudience(key: string): string {
  return `${key}-api`;
}

/** Issuer a product's workload uses for peer assertions to Umbrella (`UMBRELLA_PEERS`). */
export function productPeerIssuer(key: string): string {
  return `urn:suntek:service:${key}`;
}

export const PRODUCT_HEALTH_PATH = '/_umbrella/health';

export const productHealthStatus = z.enum(['ok', 'degraded', 'down']);
export type ProductHealthStatus = z.infer<typeof productHealthStatus>;

export const productHealthCheck = z
  .object({
    /** Dependency name, e.g. `database`, `valkey`, `umbrella`. Never a host name or credential. */
    name: z.string().regex(/^[a-z][a-z0-9_]{1,31}$/),
    status: productHealthStatus,
  })
  .strict();

/** `GET /_umbrella/health` (peer-authenticated): PII-free, bounded, no infrastructure details. */
export const productHealth = z
  .object({
    schemaVersion: z.literal(1),
    productKey,
    version: semver,
    status: productHealthStatus,
    checks: z.array(productHealthCheck).max(20),
    checkedAt: z.iso.datetime({ offset: false }),
  })
  .strict();
export type ProductHealth = z.infer<typeof productHealth>;

/**
 * Overall status from dependency checks: `down` when a required dependency is down, `degraded`
 * when any check is not ok, else `ok`. Unknown names count as optional.
 */
export function overallHealth(
  checks: readonly { name: string; status: ProductHealthStatus }[],
  required: readonly string[],
): ProductHealthStatus {
  if (checks.some((c) => c.status === 'down' && required.includes(c.name))) return 'down';
  if (required.some((r) => !checks.some((c) => c.name === r))) return 'down';
  return checks.every((c) => c.status === 'ok') ? 'ok' : 'degraded';
}
