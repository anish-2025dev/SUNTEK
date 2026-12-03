import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';

/**
 * A Playwright-controlled product UI (plan §8 E2E stubs): serves `/{key}/assets/app.js`, which
 * registers with the shell and renders a marker. The spec can stop it (product down) or make it
 * serve different bytes than the pinned manifest's integrity (tampered build).
 */
export function stubModule(productKey: string): string {
  return `globalThis.suntekShell.register(${JSON.stringify(productKey)}, {
  mount(el, ctx) {
    const p = document.createElement('p');
    p.dataset.testid = ${JSON.stringify(`stub-${productKey}`)};
    p.textContent = ${JSON.stringify(productKey)} + ' mounted for ' + ctx.organization.displayName + ' (' + ctx.access + ')';
    el.append(p);
    return () => { p.remove(); };
  },
});
`;
}

export function sriOf(body: string): string {
  return `sha384-${createHash('sha384').update(body).digest('base64')}`;
}

export class StubProduct {
  private server: Server | null = null;
  tampered = false;

  constructor(
    readonly productKey: string,
    readonly port: number,
  ) {}

  get body(): string {
    return stubModule(this.productKey);
  }

  get integrity(): string {
    return sriOf(this.body);
  }

  async start(): Promise<void> {
    if (this.server) return;
    const server = createServer((req, res) => {
      if (req.method === 'GET' && req.url === `/${this.productKey}/assets/app.js`) {
        const body = this.tampered ? `${this.body}// tampered build\n` : this.body;
        res.writeHead(200, {
          'content-type': 'text/javascript; charset=utf-8',
          'cache-control': 'no-store',
        });
        res.end(body);
        return;
      }
      res.writeHead(404).end();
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
