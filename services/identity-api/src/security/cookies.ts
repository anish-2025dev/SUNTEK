import type { FastifyReply, FastifyRequest } from 'fastify';
import { AppError } from '@suntek/contracts';

/**
 * Refresh cookies. `__Host-` prefix: Secure, Path=/, no Domain (cannot be set by a sibling
 * subdomain). Operator and org cookies are SameSite=Strict; the identity SSO cookie is Lax so that a
 * top-level OIDC /authorize navigation from another site can see it (it is never accepted by a
 * state-changing endpoint without the CSRF header check below).
 */
export const COOKIES = {
  operator: { name: '__Host-suntek_op', sameSite: 'Strict' },
  identity: { name: '__Host-suntek_id', sameSite: 'Lax' },
  organization: { name: '__Host-suntek_org', sameSite: 'Strict' },
} as const;
export type CookieKind = keyof typeof COOKIES;

const TOKEN = /^[A-Za-z0-9_-]{32,128}$/;

export function readCookie(req: FastifyRequest, kind: CookieKind): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  const want = COOKIES[kind].name;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === want) {
      const value = part.slice(idx + 1).trim();
      return TOKEN.test(value) ? value : null;
    }
  }
  return null;
}

export function setCookie(
  reply: FastifyReply,
  kind: CookieKind,
  value: string,
  maxAgeSeconds: number,
  secure: boolean,
): void {
  const c = COOKIES[kind];
  const attrs = [
    `${c.name}=${value}`,
    'Path=/',
    'HttpOnly',
    `SameSite=${c.sameSite}`,
    `Max-Age=${String(Math.max(0, Math.floor(maxAgeSeconds)))}`,
  ];
  if (secure) attrs.push('Secure');
  appendSetCookie(reply, attrs.join('; '));
}

export function clearCookie(reply: FastifyReply, kind: CookieKind, secure: boolean): void {
  setCookie(reply, kind, '', 0, secure);
}

/** Fastify appends repeated `set-cookie` headers itself; merging here would duplicate them. */
function appendSetCookie(reply: FastifyReply, value: string): void {
  reply.header('set-cookie', value);
}

/**
 * CSRF defence for cookie-authenticated endpoints: a custom header (cannot be sent cross-site
 * without a CORS preflight, which is never granted) plus an Origin allow-list when Origin is sent.
 */
export function assertCsrf(req: FastifyRequest, allowedOrigins: readonly string[]): void {
  if (req.headers['x-requested-with'] !== 'suntek-web') {
    throw new AppError('FORBIDDEN', 'Missing CSRF header');
  }
  const origin = req.headers.origin;
  if (origin !== undefined && !allowedOrigins.includes(origin)) {
    throw new AppError('FORBIDDEN', 'Origin not allowed');
  }
}
