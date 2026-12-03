import { AppError } from '@suntek/contracts';
import { CircuitBreaker } from './circuit-breaker.js';

/** Hop-by-hop and identity headers never forwarded in either direction (RFC 9110 §7.6.1). */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
]);

/** Client-supplied headers that could impersonate the gateway or forge identity. */
export function isForbiddenInbound(name: string): boolean {
  const n = name.toLowerCase();
  return (
    HOP_BY_HOP.has(n) ||
    n.startsWith('x-auth-') ||
    n === 'x-service-assertion' ||
    n === 'x-service-assertion-verified' ||
    n.startsWith('x-forwarded-') ||
    n === 'forwarded' ||
    n === 'x-real-ip'
  );
}

/** Rejects paths that could be normalised differently by the gateway and the upstream. */
export function isSafePath(url: string): boolean {
  const path = url.split('?', 1)[0] ?? '';
  if (!path.startsWith('/') || path.includes('//') || path.includes('\\')) return false;
  if (/%2e|%2f|%5c|%00/i.test(path)) return false;
  return !path.split('/').some((seg) => seg === '.' || seg === '..');
}

export interface UpstreamRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: Buffer | undefined;
}

export interface UpstreamResponse {
  status: number;
  headers: [string, string][];
  setCookies: string[];
  body: Buffer;
}

/** Bounded upstream client: timeout, no redirects, size cap, per-upstream circuit breaker. */
export class Upstream {
  readonly breaker: CircuitBreaker;

  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs: number,
    private readonly maxResponseBytes = 5 * 1024 * 1024,
    breaker?: CircuitBreaker,
  ) {
    this.breaker = breaker ?? new CircuitBreaker();
  }

  async send(req: UpstreamRequest): Promise<UpstreamResponse> {
    if (!this.breaker.tryAcquire()) {
      throw new AppError('DEPENDENCY_UNAVAILABLE', 'Upstream temporarily unavailable');
    }
    let res: Response;
    try {
      const init: RequestInit = {
        method: req.method,
        headers: req.headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
      };
      if (req.body !== undefined && req.body.length > 0) init.body = req.body;
      res = await fetch(new URL(req.url, this.baseUrl), init);
    } catch (cause) {
      this.breaker.failure();
      const timedOut = cause instanceof Error && cause.name === 'TimeoutError';
      throw new AppError(
        timedOut ? 'UPSTREAM_TIMEOUT' : 'DEPENDENCY_UNAVAILABLE',
        timedOut ? 'Upstream did not respond in time' : 'Upstream unavailable',
        { cause },
      );
    }
    const declared = Number(res.headers.get('content-length') ?? '0');
    if (declared > this.maxResponseBytes) {
      await res.body?.cancel();
      this.breaker.success();
      throw new AppError('DEPENDENCY_UNAVAILABLE', 'Upstream response too large');
    }
    const body = Buffer.from(await res.arrayBuffer());
    // A 5xx is the upstream's answer, not a transport failure: pass it on without tripping.
    this.breaker.success();
    const headers: [string, string][] = [];
    res.headers.forEach((value, name) => {
      if (!HOP_BY_HOP.has(name) && name !== 'set-cookie') headers.push([name, value]);
    });
    return { status: res.status, headers, setCookies: res.headers.getSetCookie(), body };
  }
}
