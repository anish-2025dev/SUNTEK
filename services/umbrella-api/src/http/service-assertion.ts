import type { FastifyInstance } from 'fastify';
import { AppError } from '@suntek/contracts';
import {
  ASSERTION_HEADER,
  type AssertionVerifier,
  type VerifiedAssertion,
} from '@suntek/service-assertion';

declare module 'fastify' {
  interface FastifyContextConfig {
    /** Set to false on routes reachable without the gateway (health, readiness). */
    serviceAssertion?: boolean;
  }
  interface FastifyRequest {
    /** The verified assertion of this request (null when assertions are disabled or exempt). */
    serviceAssertion: VerifiedAssertion | null;
  }
}

/**
 * Downstream half of V4 §8 gateway trust: every request must carry a gateway-minted assertion bound
 * to its method, path and exact body bytes, used once. Runs in `preValidation` (after the body is
 * read, before any handler). The bearer's session (admin guard, `onRequest`) must be the same
 * session the assertion names.
 */
export function requireServiceAssertions(
  app: FastifyInstance,
  verifier: AssertionVerifier,
  /** Peer service issuers: their assertions are accepted on `/_internal/` routes only. */
  internalOnlyIssuers: ReadonlySet<string> = new Set(),
): void {
  app.addHook('preValidation', async (req) => {
    if (req.routeOptions.config.serviceAssertion === false) return;
    const header = req.headers[ASSERTION_HEADER];
    const result = await verifier.verify(typeof header === 'string' ? header : undefined, {
      method: req.method,
      path: req.url,
      body: req.rawBody,
    });
    if (!result.ok) {
      if (result.reason === 'unavailable') {
        throw new AppError('DEPENDENCY_UNAVAILABLE', 'Assertion replay store unavailable');
      }
      throw new AppError('UNAUTHORIZED', 'Service assertion rejected', {
        details: { reason: result.reason },
      });
    }
    if (internalOnlyIssuers.has(result.assertion.issuer) && !req.url.startsWith('/_internal/')) {
      throw new AppError('FORBIDDEN', 'Service assertion not valid for this route');
    }
    req.serviceAssertion = result.assertion;
    if (req.admin && result.assertion.sid !== req.admin.sid) {
      throw new AppError('UNAUTHORIZED', 'Service assertion does not match the session');
    }
  });
}
