import { createServer, type Server } from 'node:http';

export interface HealthChecks {
  /** Liveness: the process loop is progressing. */
  live: () => boolean;
  /** Readiness: dependencies respond. Must be bounded by timeouts. */
  ready: () => Promise<Record<string, boolean>>;
}

/** Minimal health server for workers (`/health`, `/health/ready`); no other routes. */
export function startHealthServer(
  host: string,
  port: number,
  checks: HealthChecks,
): Promise<Server> {
  const server = createServer((req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    if (req.method !== 'GET') {
      send(405, { status: 'method_not_allowed' });
      return;
    }
    if (req.url === '/health') {
      if (checks.live()) send(200, { status: 'ok' });
      else send(503, { status: 'stalled' });
      return;
    }
    if (req.url === '/health/ready') {
      checks.ready().then(
        (deps) => {
          const ok = Object.values(deps).every(Boolean);
          send(ok ? 200 : 503, { status: ok ? 'ready' : 'degraded', dependencies: deps });
        },
        () => {
          send(503, { status: 'degraded' });
        },
      );
      return;
    }
    send(404, { status: 'not_found' });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      resolve(server);
    });
  });
}
