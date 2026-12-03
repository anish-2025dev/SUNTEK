import type { AccessContext, AccessResolveRequest } from '@suntek/contracts';
import type { ISigner } from '@suntek/key-signer';
import { ASSERTION_HEADER, mintAssertion } from '@suntek/service-assertion';
import { AccessRefusedError, type AccessSource } from './resolver.js';

export const ACCESS_RESOLVE_PATH = '/_internal/v1/access/resolve';

export interface HttpAccessSourceOptions {
  /** Internal base URL of umbrella-api (mTLS-terminated in deployments). */
  baseUrl: string;
  /** This product runtime's assertion identity, registered in umbrella's `PEER_SERVICES_JSON`. */
  issuer: string;
  signer: ISigner;
  /** Workload subject, e.g. `workload:suntek-hrs-api`. */
  subject: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Calls umbrella-api's internal access resolve with a fresh single-use peer assertion. Definitive
 * answers (401, 409 version conflict, 403 organization suspended) become `AccessRefusedError`;
 * everything else (timeouts, 5xx, 404) is an outage for the resolver's grace policy.
 */
export class HttpAccessSource implements AccessSource {
  private readonly url: URL;

  constructor(private readonly options: HttpAccessSourceOptions) {
    this.url = new URL(ACCESS_RESOLVE_PATH, options.baseUrl);
  }

  async resolve(request: AccessResolveRequest): Promise<AccessContext> {
    const body = JSON.stringify(request);
    const assertion = await mintAssertion(this.options.signer, {
      issuer: this.options.issuer,
      audience: 'umbrella-api',
      subject: this.options.subject,
      method: 'POST',
      path: ACCESS_RESOLVE_PATH,
      body,
    });
    const res = await (this.options.fetchImpl ?? fetch)(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [ASSERTION_HEADER]: assertion },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(this.options.timeoutMs ?? 2_000),
    });
    if (res.status === 200) return (await res.json()) as AccessContext;
    let code: unknown;
    let currentVersion: unknown;
    try {
      const err = (
        (await res.json()) as { error?: { code?: unknown; details?: { currentVersion?: unknown } } }
      ).error;
      code = err?.code;
      currentVersion = err?.details?.currentVersion;
    } catch {
      // Non-JSON error bodies count as outages below.
    }
    if (res.status === 401) throw new AccessRefusedError('unauthorized');
    if (res.status === 409 && code === 'VERSION_CONFLICT') {
      throw new AccessRefusedError(
        'membership_changed',
        typeof currentVersion === 'number' ? currentVersion : undefined,
      );
    }
    if (res.status === 403 && code === 'ORGANIZATION_SUSPENDED') {
      throw new AccessRefusedError('organization_suspended');
    }
    throw new Error(`ACCESS_RESOLVE_HTTP_${String(res.status)}`);
  }
}
