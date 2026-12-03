/**
 * Browser API client for the Suntek apps. Same-origin only (the edge proxies `/v1/*` to the
 * gateway), so there is no CORS and the refresh cookie never leaves the site.
 *
 * - Parses the standard error envelope (CLAUDE.md §4) into `ApiError`.
 * - Sends the CSRF header on every unsafe request (gateway and identity require it).
 * - Adds `Idempotency-Key` when asked (operator mutations).
 * - Bearer tokens come from `@suntek/auth-client`; a 401 triggers one forced refresh and one retry.
 */
export interface TokenSource {
  getAccessToken(): Promise<string>;
  forceRefresh(): Promise<string>;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryable: boolean,
    readonly details: Record<string, unknown> | undefined,
    readonly requestId: string | undefined,
    readonly retryAfterSeconds: number | undefined,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface RequestOptions {
  body?: unknown;
  /** `true` generates a fresh key; a string reuses one (retrying the same command). */
  idempotencyKey?: string | true;
  /** Attach the bearer token (default true when the client has a token source). */
  auth?: boolean;
  signal?: AbortSignal;
}

export interface ApiClient {
  request<T>(method: string, path: string, options?: RequestOptions): Promise<T>;
  get<T>(path: string, options?: Omit<RequestOptions, 'body' | 'idempotencyKey'>): Promise<T>;
  post<T>(path: string, body?: unknown, options?: Omit<RequestOptions, 'body'>): Promise<T>;
  patch<T>(path: string, body?: unknown, options?: Omit<RequestOptions, 'body'>): Promise<T>;
}

export interface ApiClientOptions {
  tokens?: TokenSource | null;
  fetch?: typeof fetch;
  newKey?: () => string;
}

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

export function newIdempotencyKey(): string {
  return `web_${globalThis.crypto.randomUUID().replaceAll('-', '')}`;
}

async function toApiError(res: Response): Promise<ApiError> {
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    // Non-JSON error (proxy page, network middlebox): fall through to a generic error.
  }
  const env = (body as { error?: Record<string, unknown>; requestId?: unknown } | null) ?? null;
  const e = env?.error;
  const retryAfter = Number(res.headers.get('retry-after'));
  return new ApiError(
    res.status,
    typeof e?.code === 'string' ? e.code : res.status >= 500 ? 'UNAVAILABLE' : 'HTTP_ERROR',
    typeof e?.message === 'string' ? e.message : `Request failed (${res.status})`,
    typeof e?.retryable === 'boolean' ? e.retryable : res.status >= 500,
    typeof e?.details === 'object' && e.details !== null
      ? (e.details as Record<string, unknown>)
      : undefined,
    typeof env?.requestId === 'string' ? env.requestId : undefined,
    Number.isSafeInteger(retryAfter) && retryAfter > 0 ? retryAfter : undefined,
  );
}

export function createApiClient(options: ApiClientOptions = {}): ApiClient {
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  const newKey = options.newKey ?? newIdempotencyKey;
  const tokens = options.tokens ?? null;

  async function send(
    method: string,
    path: string,
    o: RequestOptions,
    token: string | null,
    key: string | null,
  ): Promise<Response> {
    if (!path.startsWith('/') || path.startsWith('//')) throw new Error('same-origin paths only');
    const headers: Record<string, string> = { accept: 'application/json' };
    if (!SAFE.has(method)) headers['x-requested-with'] = 'suntek-web';
    if (key) headers['idempotency-key'] = key;
    if (token) headers.authorization = `Bearer ${token}`;
    const init: RequestInit = { method, headers, credentials: 'same-origin', cache: 'no-store' };
    if (o.body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(o.body);
    }
    if (o.signal) init.signal = o.signal;
    return doFetch(path, init);
  }

  async function request<T>(method: string, path: string, o: RequestOptions = {}): Promise<T> {
    const m = method.toUpperCase();
    const useAuth = (o.auth ?? true) && tokens !== null;
    // One key per logical command: the retry after a refresh replays the same command.
    const key = o.idempotencyKey === true ? newKey() : (o.idempotencyKey ?? null);
    let res = await send(m, path, o, useAuth ? await tokens.getAccessToken() : null, key);
    if (res.status === 401 && useAuth) {
      res = await send(m, path, o, await tokens.forceRefresh(), key);
    }
    if (!res.ok) throw await toApiError(res);
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  return {
    request,
    get: (path, o) => request('GET', path, o),
    post: (path, body, o) => request('POST', path, { ...o, body }),
    patch: (path, body, o) => request('PATCH', path, { ...o, body }),
  };
}
