import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { AppError } from '@suntek/contracts';
import { createServiceApp } from '@suntek/http-kit';
import type { ISigner, JwtVerifier } from '@suntek/key-signer';
import type { Redis, RevocationStore } from '@suntek/redis-kit';
import { ASSERTION_HEADER, mintAssertion } from '@suntek/service-assertion';
import { isForbiddenInbound, isSafePath, type Upstream } from './proxy.js';
import { matchRoute, upstreamUrl, type GatewayRoute, type UpstreamName } from './routes-table.js';

export const MAX_BODY_BYTES = 1024 * 1024;
const MAX_ACCESS_TTL_SECONDS = 900;
const BEARER = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/;
const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface GatewayDeps {
  routes: readonly GatewayRoute[];
  upstreams: Readonly<Record<UpstreamName, Upstream>>;
  /** Verifies user tokens against identity-api's JWKS. */
  verifier: JwtVerifier;
  identityIssuer: string;
  revocations: Pick<RevocationStore, 'isRevoked'>;
  signer: ISigner;
  gatewayIssuer: string;
  allowedOrigins: readonly string[];
  redis: Pick<Redis, 'ping'>;
  logLevel: string;
  trustProxy: boolean;
}

/** CSRF for every unsafe method: custom header + Origin allow-list (when the browser sends one). */
function assertCsrf(req: FastifyRequest, allowedOrigins: readonly string[]): void {
  if (!UNSAFE.has(req.method)) return;
  if (req.headers['x-requested-with'] !== 'suntek-web') {
    throw new AppError('FORBIDDEN', 'Missing CSRF header');
  }
  const origin = req.headers.origin;
  if (origin !== undefined && !allowedOrigins.includes(origin)) {
    throw new AppError('FORBIDDEN', 'Origin not allowed');
  }
}

interface Principal {
  sub: string;
  sid: string;
  claims: Record<string, unknown>;
}

async function authenticate(
  deps: GatewayDeps,
  req: FastifyRequest,
  route: Extract<GatewayRoute, { kind: 'protected' }>,
): Promise<Principal> {
  const token = BEARER.exec(req.headers.authorization ?? '')?.[1];
  if (!token) throw new AppError('UNAUTHORIZED', 'Bearer token required');
  const result = await deps.verifier.verify(token, {
    issuer: deps.identityIssuer,
    audience: route.tokenAudience,
    requiredClaims: route.requiredClaims,
    maxLifetimeSeconds: MAX_ACCESS_TTL_SECONDS,
    type: 'JWT',
  });
  if (!result.ok) {
    if (result.reason === 'unavailable') {
      throw new AppError('DEPENDENCY_UNAVAILABLE', 'Token keys unavailable');
    }
    throw new AppError('UNAUTHORIZED', 'Invalid or expired token');
  }
  const { sub, sid } = result.payload;
  if (typeof sub !== 'string' || typeof sid !== 'string' || !UUID.test(sid)) {
    throw new AppError('UNAUTHORIZED', 'Invalid token claims');
  }
  let revoked: boolean;
  try {
    revoked = await deps.revocations.isRevoked(sid);
  } catch (cause) {
    // Fail closed (V4 §10): without the revocation cache a revoked session could still act.
    throw new AppError('DEPENDENCY_UNAVAILABLE', 'Session check unavailable', { cause });
  }
  if (revoked) throw new AppError('UNAUTHORIZED', 'Session revoked');
  return { sub, sid, claims: result.payload };
}

function forwardHeaders(req: FastifyRequest): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || isForbiddenInbound(name)) continue;
    out[name] = Array.isArray(value) ? value.join(', ') : value;
  }
  out['x-request-id'] = req.id;
  out['x-forwarded-for'] = req.ip;
  out['x-forwarded-proto'] = req.protocol;
  return out;
}

async function proxy(deps: GatewayDeps, req: FastifyRequest, reply: FastifyReply) {
  if (!isSafePath(req.url)) throw new AppError('NOT_FOUND', 'Not found');
  const path = req.url.split('?', 1)[0] ?? '';
  const route = matchRoute(deps.routes, path);
  const upstream = route ? deps.upstreams[route.upstream] : undefined;
  if (!route || !upstream) throw new AppError('NOT_FOUND', 'Not found');
  const url = upstreamUrl(route, req.url);
  assertCsrf(req, deps.allowedOrigins);

  const body = Buffer.isBuffer(req.body) ? req.body : undefined;
  const headers = forwardHeaders(req);
  if (route.kind === 'protected') {
    const p = await authenticate(deps, req, route);
    const orgId = p.claims.org_id;
    const membershipVersion = p.claims.membership_version;
    const extra: Record<string, string | boolean> = {};
    if (typeof p.claims.adm === 'string') extra.adm = p.claims.adm;
    // Second-factor evidence for downstream step-up checks (RFC 8176 `amr` on the user token).
    if (typeof orgId === 'string') {
      extra.mfa = Array.isArray(p.claims.amr) && p.claims.amr.includes('otp');
    }
    headers[ASSERTION_HEADER] = await mintAssertion(deps.signer, {
      issuer: deps.gatewayIssuer,
      audience: route.assertionAudience,
      subject: p.sub,
      method: req.method,
      path: url,
      body,
      sid: p.sid,
      ...(typeof orgId === 'string' ? { organizationId: orgId } : {}),
      ...(typeof membershipVersion === 'number' ? { membershipVersion } : {}),
      extra,
    });
  }

  const res = await upstream.send({
    method: req.method,
    url,
    headers,
    body,
  });
  for (const [name, value] of res.headers) reply.header(name, value);
  for (const cookie of res.setCookies) reply.header('set-cookie', cookie);
  return reply.code(res.status).send(res.body);
}

export async function buildGateway(deps: GatewayDeps): Promise<FastifyInstance> {
  const app = await createServiceApp({
    title: 'Suntek Gateway BFF',
    version: '0.1.0',
    logLevel: deps.logLevel,
    trustProxy: deps.trustProxy,
    bodyLimit: MAX_BODY_BYTES,
  });
  // Bodies are forwarded byte-for-byte so the assertion's body hash matches what upstreams read.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser(
    '*',
    { parseAs: 'buffer', bodyLimit: MAX_BODY_BYTES },
    (_req, body, done) => {
      done(null, body);
    },
  );

  app.get('/health', () => ({ status: 'ok' }));
  app.get('/health/ready', async (_req, reply) => {
    const redis = await deps.redis.ping().then(
      () => 'ok' as const,
      () => 'down' as const,
    );
    const circuits = Object.fromEntries(
      Object.entries(deps.upstreams).map(([name, u]) => [name, u.breaker.state]),
    );
    const ready = redis === 'ok';
    return reply
      .code(ready ? 200 : 503)
      .send({ status: ready ? 'ready' : 'degraded', checks: { redis, circuits } });
  });
  app.all('/*', (req, reply) => proxy(deps, req, reply));
  return app;
}
