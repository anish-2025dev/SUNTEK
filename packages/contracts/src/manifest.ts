import { z } from 'zod';

/**
 * Product UI manifest (V4 §4, plan C6/B1/B2). A first-party product's CI produces it; an operator pins
 * it in Umbrella; the shell loads `entry` from the same origin with Subresource Integrity and never
 * fetches a manifest from the product at runtime. Browser-safe: no Node built-ins here (the shell
 * imports this module); hashing lives with the server.
 */
const productKey = z.string().regex(/^[a-z][a-z0-9-]{1,47}$/);
const semver = z.string().regex(/^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/);
/** Path segments: lowercase letters, digits, `-`, `_` and `.`; no traversal, no empty segment. */
const SAFE_SEGMENTS = /^(?:[a-z0-9][a-z0-9._-]{0,63}\/)*[a-z0-9][a-z0-9._-]{0,63}$/;

function isSafeRelative(path: string): boolean {
  return SAFE_SEGMENTS.test(path) && !path.split('/').some((s) => s === '.' || s === '..');
}

export const manifestNavigationItem = z
  .object({
    /** Route inside the product, relative to `basePath` (`''` is the product home). */
    path: z
      .string()
      .max(200)
      .refine((p) => p === '' || isSafeRelative(p), 'unsafe path'),
    label: z.string().trim().min(1).max(40),
  })
  .strict();

export const productUiManifest = z
  .object({
    schemaVersion: z.literal(1),
    productKey,
    /** Product UI build version (semver), shown to operators. */
    version: semver,
    displayName: z.string().trim().min(2).max(60),
    /** Same-origin mount point, always `/{productKey}/`. */
    basePath: z.string(),
    /** ES module entry, relative to `basePath`, single bundled `.js` file. */
    entry: z
      .string()
      .max(200)
      .refine((p) => isSafeRelative(p) && p.endsWith('.js'), 'entry must be a relative .js path'),
    /** Subresource Integrity of the entry (`sha384-` + base64 of 48 bytes). */
    integrity: z.string().regex(/^sha384-[A-Za-z0-9+/]{64}$/),
    navigation: z.array(manifestNavigationItem).min(1).max(20),
    /** Oldest shell (semver) that supports this manifest's mount contract. */
    minShellVersion: semver,
  })
  .strict()
  .refine((m) => m.basePath === `/${m.productKey}/`, {
    error: 'basePath must be /{productKey}/',
    path: ['basePath'],
  });
export type ProductUiManifest = z.infer<typeof productUiManifest>;

/** Deterministic JSON (sorted object keys, no whitespace) so equal manifests hash equally. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/** Full URL path of the entry module, e.g. `/suntek-hrs/assets/app.js`. */
export function manifestEntryPath(manifest: ProductUiManifest): string {
  return `${manifest.basePath}${manifest.entry}`;
}
