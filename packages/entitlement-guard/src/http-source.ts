import type { ISigner } from '@suntek/key-signer';
import { ASSERTION_HEADER, mintAssertion } from '@suntek/service-assertion';
import type { LeaseSource } from './guard.js';

export const RESOLVE_PATH = '/_internal/v1/entitlements/resolve';

export interface HttpLeaseSourceOptions {
  /** Internal base URL of umbrella-api (mTLS-terminated in deployments). */
  baseUrl: string;
  productKey: string;
  /** This product runtime's assertion identity, registered in umbrella's `PEER_SERVICES_JSON`. */
  issuer: string;
  signer: ISigner;
  /** Workload subject, e.g. `workload:suntek-hrs-api`. */
  subject: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/** Calls umbrella-api's internal resolve with a fresh single-use peer assertion (≤ 30 s, body-bound). */
export class HttpLeaseSource implements LeaseSource {
  private readonly url: URL;

  constructor(private readonly options: HttpLeaseSourceOptions) {
    this.url = new URL(RESOLVE_PATH, options.baseUrl);
  }

  async fetchLease(organizationId: string): Promise<string> {
    const body = JSON.stringify({ organizationId, productKey: this.options.productKey });
    const assertion = await mintAssertion(this.options.signer, {
      issuer: this.options.issuer,
      audience: 'umbrella-api',
      subject: this.options.subject,
      method: 'POST',
      path: RESOLVE_PATH,
      body,
    });
    const res = await (this.options.fetchImpl ?? fetch)(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [ASSERTION_HEADER]: assertion },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(this.options.timeoutMs ?? 2_000),
    });
    if (res.status !== 200) {
      await res.body?.cancel();
      throw new Error(`RESOLVE_HTTP_${String(res.status)}`);
    }
    const json = (await res.json()) as { lease?: unknown };
    if (typeof json.lease !== 'string') throw new Error('RESOLVE_BAD_RESPONSE');
    return json.lease;
  }
}
