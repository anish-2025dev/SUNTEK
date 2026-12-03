import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { request } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { isPublicAddress } from '@suntek/http-kit';

export interface SendResult {
  status: number | null;
  /** Stable error code when no HTTP status was received. */
  errorCode: string | null;
}

export interface WebhookTransport {
  post(url: string, body: Buffer, headers: Record<string, string>): Promise<SendResult>;
}

export interface HttpsTransportOptions {
  timeoutMs?: number;
  /** Development/test only: allow private targets (refused by config in deployed environments). */
  allowPrivateTargets?: boolean;
  /** Extra trusted CA (tests with a self-signed receiver). */
  ca?: string | Buffer;
}

class SsrfError extends Error {
  readonly code = 'SSRF_BLOCKED';
}

/**
 * DNS lookup that refuses the connection if **any** resolved address is not public, and returns the
 * vetted address so the socket connects to exactly what was checked (no rebinding window).
 */
export function guardedLookup(allowPrivate: boolean): LookupFunction {
  return (hostname, options, callback) => {
    dnsLookup(
      hostname,
      { all: true, family: options.family ?? 0 },
      (err, addresses: LookupAddress[]) => {
        if (err) {
          callback(err, '', 0);
          return;
        }
        if (
          !allowPrivate &&
          (addresses.length === 0 || addresses.some((a) => !isPublicAddress(a.address)))
        ) {
          callback(new SsrfError('webhook target resolves to a non-public address'), '', 0);
          return;
        }
        if (options.all) {
          (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, addresses);
          return;
        }
        const first = addresses[0];
        if (!first) {
          callback(new SsrfError('no address'), '', 0);
          return;
        }
        callback(null, first.address, first.family);
      },
    );
  };
}

const MAX_RESPONSE_BYTES = 64 * 1024;

function errorCodeOf(err: unknown): string {
  const code = (err as { code?: unknown }).code;
  if (code === 'SSRF_BLOCKED') return 'SSRF_BLOCKED';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'DNS_FAILED';
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EHOSTUNREACH')
    return 'CONNECT_FAILED';
  if (code === 'TIMEOUT') return 'TIMEOUT';
  if (typeof code === 'string' && (code.startsWith('ERR_TLS') || code.includes('CERT')))
    return 'TLS_FAILED';
  return 'SEND_FAILED';
}

/**
 * HTTPS POST with a hard timeout, no redirects (3xx is a failure), a bounded response read and the
 * SSRF guard applied after DNS resolution. Literal IP hosts are checked up front (Node skips lookup
 * for them).
 */
export class HttpsTransport implements WebhookTransport {
  constructor(private readonly options: HttpsTransportOptions = {}) {}

  post(url: string, body: Buffer, headers: Record<string, string>): Promise<SendResult> {
    const target = new URL(url);
    const allowPrivate = this.options.allowPrivateTargets ?? false;
    if (target.protocol !== 'https:')
      return Promise.resolve({ status: null, errorCode: 'SSRF_BLOCKED' });
    const host = target.hostname.replace(/^\[|\]$/g, '');
    if (!allowPrivate && isIP(host) !== 0 && !isPublicAddress(host)) {
      return Promise.resolve({ status: null, errorCode: 'SSRF_BLOCKED' });
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = (r: SendResult) => {
        if (!settled) {
          settled = true;
          resolve(r);
        }
      };
      const req = request(
        target,
        {
          method: 'POST',
          headers: { ...headers, 'content-length': String(body.length) },
          lookup: guardedLookup(allowPrivate),
          timeout: this.options.timeoutMs ?? 10_000,
          ...(this.options.ca === undefined ? {} : { ca: this.options.ca }),
          agent: false,
        },
        (res) => {
          let read = 0;
          res.on('data', (chunk: Buffer) => {
            read += chunk.length;
            if (read > MAX_RESPONSE_BYTES) res.destroy();
          });
          res.on('close', () => {
            done({ status: res.statusCode ?? null, errorCode: null });
          });
          res.on('error', () => {
            done({ status: res.statusCode ?? null, errorCode: null });
          });
        },
      );
      const timeout = () => req.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' }));
      req.on('timeout', timeout);
      // Absolute deadline: a slow-drip receiver cannot hold a sender slot past the timeout.
      const deadline = setTimeout(timeout, this.options.timeoutMs ?? 10_000);
      req.on('close', () => {
        clearTimeout(deadline);
      });
      req.on('error', (err) => {
        done({ status: null, errorCode: errorCodeOf(err) });
      });
      req.end(body);
    });
  }
}
