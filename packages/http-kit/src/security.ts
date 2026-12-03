import type { FastifyInstance } from 'fastify';

/** Identity headers are only ever set by the gateway after verification; clients cannot supply them. */
export function stripClientIdentityHeaders(app: FastifyInstance): void {
  app.addHook('onRequest', (req, _reply, done) => {
    for (const name of Object.keys(req.headers)) {
      if (name.startsWith('x-auth-') || name === 'x-service-assertion-verified') {
        Reflect.deleteProperty(req.headers, name);
      }
    }
    done();
  });
}

export function securityHeaders(app: FastifyInstance): void {
  app.addHook('onSend', (req, reply, payload, done) => {
    reply.header('x-request-id', req.id);
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('cache-control', 'no-store');
    reply.header('x-frame-options', 'DENY');
    done(null, payload);
  });
}

const REQUEST_ID = /^[A-Za-z0-9._-]{8,64}$/;

export function requestIdFrom(header: unknown, fallback: () => string): string {
  return typeof header === 'string' && REQUEST_ID.test(header) ? header : fallback();
}
