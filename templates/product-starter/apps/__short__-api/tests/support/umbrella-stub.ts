import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ACCESS_RESOLVE_PATH } from '@suntek/access-context';
import {
  accessResolveRequest,
  entitlementResolveRequest,
  LEASE_TYPE,
  type AccessContext,
  type EntitlementLeaseClaims,
} from '@suntek/contracts';
import { RESOLVE_PATH } from '@suntek/entitlement-guard';
import { JwtVerifier, type ISigner } from '@suntek/key-signer';
import { ASSERTION_HEADER, AssertionVerifier } from '@suntek/service-assertion';

/**
 * Contract stub of Umbrella's internal endpoints for product integration tests. It is not a mock of
 * the security boundary: every call must carry a real ES256 peer assertion from the product's key,
 * bound to method, path and body and used once, exactly as umbrella-api verifies it. Answers come from
 * per-organization tables the test controls; `down` makes every call fail like an outage.
 */
export class UmbrellaStub {
  private server: Server | null = null;
  private readonly seen = new Set<string>();
  private readonly verifier: AssertionVerifier;
  readonly leases = new Map<string, Partial<EntitlementLeaseClaims>>();
  /** `${org}:${sid}` → answer; a string is an error code to return. */
  readonly access = new Map<string, AccessContext | 'VERSION_CONFLICT' | 'UNAUTHORIZED'>();
  down = false;
  calls = { lease: 0, access: 0, rejected: 0 };

  constructor(
    private readonly opts: {
      productKey: string;
      peerIssuer: string;
      peerJwks: { keys: Record<string, unknown>[] };
      leaseSigner: ISigner;
      leaseIssuer: string;
    },
  ) {
    this.verifier = new AssertionVerifier({
      verifier: new JwtVerifier(opts.peerJwks),
      issuers: [opts.peerIssuer],
      audience: 'umbrella-api',
      replay: {
        firstUse: (jti) => {
          if (this.seen.has(jti)) return Promise.resolve(false);
          this.seen.add(jti);
          return Promise.resolve(true);
        },
      },
    });
  }

  get url(): string {
    const addr = this.server?.address() as AddressInfo | null;
    if (!addr) throw new Error('stub not started');
    return `http://127.0.0.1:${String(addr.port)}`;
  }

  private async handle(req: IncomingMessage, body: Buffer): Promise<[number, unknown]> {
    if (this.down) return [503, { error: { code: 'DEPENDENCY_UNAVAILABLE' } }];
    const header = req.headers[ASSERTION_HEADER];
    const v = await this.verifier.verify(typeof header === 'string' ? header : undefined, {
      method: req.method ?? 'GET',
      path: req.url ?? '/',
      body,
    });
    if (!v.ok) {
      this.calls.rejected += 1;
      return [401, { error: { code: 'UNAUTHORIZED', details: { reason: v.reason } } }];
    }
    const json = JSON.parse(body.toString('utf8')) as unknown;
    if (req.method === 'POST' && req.url === RESOLVE_PATH) {
      this.calls.lease += 1;
      const r = entitlementResolveRequest.parse(json);
      if (r.productKey !== this.opts.productKey) return [403, { error: { code: 'FORBIDDEN' } }];
      const claims: EntitlementLeaseClaims = {
        org_id: r.organizationId,
        product_key: r.productKey,
        state: 'active',
        access: 'full',
        plan_key: null,
        modules: [],
        quotas: {},
        sub_version: '1',
        legal_hold: false,
        maintenance: false,
        org_active: true,
        agreement_pending: false,
        ...this.leases.get(r.organizationId),
      };
      const lease = await this.opts.leaseSigner.sign(claims, {
        issuer: this.opts.leaseIssuer,
        audience: claims.product_key,
        subject: claims.org_id,
        ttlSeconds: 300,
        jwtId: randomUUID(),
        type: LEASE_TYPE,
      });
      return [200, { lease }];
    }
    if (req.method === 'POST' && req.url === ACCESS_RESOLVE_PATH) {
      this.calls.access += 1;
      const r = accessResolveRequest.parse(json);
      const answer = this.access.get(`${r.organizationId}:${r.sid}`);
      if (answer === undefined || answer === 'UNAUTHORIZED') {
        return [401, { error: { code: 'UNAUTHORIZED' } }];
      }
      if (answer === 'VERSION_CONFLICT') {
        return [
          409,
          {
            error: {
              code: 'VERSION_CONFLICT',
              details: { currentVersion: r.membershipVersion + 1 },
            },
          },
        ];
      }
      if (answer.membershipVersion !== r.membershipVersion) {
        return [
          409,
          {
            error: {
              code: 'VERSION_CONFLICT',
              details: { currentVersion: answer.membershipVersion },
            },
          },
        ];
      }
      return [200, answer];
    }
    return [404, { error: { code: 'NOT_FOUND' } }];
  }

  /** Listens on 127.0.0.1 (`port` 0 picks a free one). */
  async start(port = 0): Promise<void> {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        this.handle(req, Buffer.concat(chunks)).then(
          ([status, out]) => {
            res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(out));
          },
          () => {
            res.writeHead(500).end();
          },
        );
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
    this.server = server;
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = null;
    server.closeAllConnections();
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
  }
}
