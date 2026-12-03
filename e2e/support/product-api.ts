import { createServer, type IncomingMessage, type Server } from 'node:http';
import { AccessResolver, HttpAccessSource } from '@suntek/access-context';
import { AppError } from '@suntek/contracts';
import { JwtVerifier, type ISigner } from '@suntek/key-signer';
import { ASSERTION_HEADER, AssertionVerifier } from '@suntek/service-assertion';

/**
 * A product API behind the gateway's `/v1/p/{productKey}/` route, built only from the SDK:
 * verifies the gateway assertion (audience `{productKey}-api`) and resolves the caller's access
 * from umbrella with its own peer key. `GET /v1/me/access` answers the caller's permissions.
 */
export class StubProductApi {
  private server: Server | null = null;
  private readonly seen = new Set<string>();
  readonly resolver: AccessResolver;
  private readonly verifier: AssertionVerifier;

  constructor(
    readonly productKey: string,
    readonly port: number,
    opts: { umbrellaUrl: string; gatewayIssuer: string; gatewayJwks: string; signer: ISigner },
  ) {
    this.resolver = new AccessResolver({
      productKey,
      source: new HttpAccessSource({
        baseUrl: opts.umbrellaUrl,
        issuer: `urn:suntek:service:${productKey}`,
        signer: opts.signer,
        subject: `workload:${productKey}`,
      }),
    });
    this.verifier = new AssertionVerifier({
      verifier: new JwtVerifier((JSON.parse(opts.gatewayJwks) as { keys: never[] }).keys),
      issuers: [opts.gatewayIssuer],
      audience: `${productKey}-api`,
      replay: {
        firstUse: (jti) => {
          if (this.seen.has(jti)) return Promise.resolve(false);
          this.seen.add(jti);
          return Promise.resolve(true);
        },
      },
    });
  }

  private async handle(req: IncomingMessage, body: Buffer) {
    const header = req.headers[ASSERTION_HEADER];
    const v = await this.verifier.verify(typeof header === 'string' ? header : undefined, {
      method: req.method ?? 'GET',
      path: req.url ?? '/',
      body: body.length > 0 ? body : undefined,
    });
    if (!v.ok) throw new AppError('UNAUTHORIZED', `assertion ${v.reason}`);
    const a = v.assertion;
    if (req.method !== 'GET' || req.url !== '/v1/me/access')
      throw new AppError('NOT_FOUND', 'Not found');
    if (!a.sid || !a.organizationId || a.membershipVersion === null) {
      throw new AppError('UNAUTHORIZED', 'Member context required');
    }
    const ctx = await this.resolver.resolve(
      {
        organizationId: a.organizationId,
        subject: a.subject,
        sid: a.sid,
        membershipVersion: a.membershipVersion,
      },
      'read',
    );
    return { membershipVersion: ctx.membershipVersion, permissions: ctx.permissions };
  }

  async start(): Promise<void> {
    if (this.server) return;
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        this.handle(req, Buffer.concat(chunks)).then(
          (out) => {
            res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
          },
          (err: unknown) => {
            const e = err instanceof AppError ? err : new AppError('INTERNAL', 'failed');
            res.writeHead(e.status, { 'content-type': 'application/json' }).end(
              JSON.stringify({
                error: { code: e.code, message: e.message, retryable: e.retryable },
              }),
            );
          },
        );
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.port, '127.0.0.1', resolve);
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

/** Stands in for the SMS provider: identity-api's `sink` sender posts `{ phone, code }` here. */
export class SmsSink {
  private server: Server | null = null;
  private readonly codes = new Map<string, string>();

  constructor(readonly port: number) {}

  lastCodeFor(phone: string): string | undefined {
    return this.codes.get(phone);
  }

  async start(): Promise<void> {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        try {
          const m = JSON.parse(Buffer.concat(chunks).toString()) as { phone: string; code: string };
          this.codes.set(m.phone, m.code);
          res.writeHead(204).end();
        } catch {
          res.writeHead(400).end();
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.port, '127.0.0.1', resolve);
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
