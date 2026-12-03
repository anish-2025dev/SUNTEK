import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessPrincipal } from '@suntek/access-context';
import { riskOf } from '@suntek/access-context';
import { AppError, type AccessContext, type Risk } from '@suntek/contracts';
import {
  ASSERTION_HEADER,
  type AssertionVerifier,
  type VerifiedAssertion,
} from '@suntek/service-assertion';

/** Who may call a route: members through the gateway, Umbrella itself, or nobody needs to (health). */
export type Caller = 'gateway' | 'umbrella' | 'none';

declare module 'fastify' {
  interface FastifyContextConfig {
    caller?: Caller;
    risk?: Risk;
  }
  interface FastifyRequest {
    assertion: VerifiedAssertion | null;
    member: AccessPrincipal | null;
    access: AccessContext | null;
  }
}

/** The subset of the entitlement guard and access resolver the pipeline needs (fakes in unit tests). */
export interface PipelineDeps {
  verifier: AssertionVerifier;
  gatewayIssuer: string;
  umbrellaIssuer: string | null;
  guard: { enforce(organizationId: string, risk: Risk): Promise<void> };
  access: { resolve(p: AccessPrincipal, risk: Risk): Promise<AccessContext> };
}

/**
 * The product request pipeline, in order:
 * 1. `preValidation`: verify the assertion (signature, ≤ 30 s, audience, method + path + body hash,
 *    single-use `jti`) and check that its issuer may call this route. Client `X-Auth-*` headers were
 *    already stripped by http-kit and are never read.
 * 2. `preHandler`: entitlement guard for the assertion's organization (fails closed by risk).
 * 3. `preHandler`: the member's access context from Umbrella (cached by membership version).
 * Handlers then open a tenant transaction with `withTenant(db, req.member.organizationId, …)`.
 */
export function registerPipeline(app: FastifyInstance, deps: PipelineDeps): void {
  app.decorateRequest('assertion', null);
  app.decorateRequest('member', null);
  app.decorateRequest('access', null);

  app.addHook('preValidation', async (req) => {
    const caller = callerOf(req);
    if (caller === 'none') return;
    const header = req.headers[ASSERTION_HEADER];
    const result = await deps.verifier.verify(typeof header === 'string' ? header : undefined, {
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
    const expected = caller === 'gateway' ? deps.gatewayIssuer : deps.umbrellaIssuer;
    if (result.assertion.issuer !== expected) {
      throw new AppError('FORBIDDEN', 'Service assertion not valid for this route');
    }
    req.assertion = result.assertion;
    if (caller === 'gateway') {
      const a = result.assertion;
      if (!a.sid || !a.organizationId || a.membershipVersion === null) {
        throw new AppError('UNAUTHORIZED', 'Member context required');
      }
      req.member = {
        organizationId: a.organizationId,
        subject: a.subject,
        sid: a.sid,
        membershipVersion: a.membershipVersion,
      };
    }
  });

  app.addHook('preHandler', async (req) => {
    if (callerOf(req) !== 'gateway') return;
    const member = req.member;
    if (!member) throw new AppError('UNAUTHORIZED', 'Member context required');
    const risk = riskOf(req.method, req.routeOptions.config.risk);
    await deps.guard.enforce(member.organizationId, risk);
    req.access = await deps.access.resolve(member, risk);
  });
}

function callerOf(req: FastifyRequest): Caller {
  return req.routeOptions.config.caller ?? 'gateway';
}

/** The verified member and access context of a gateway route (throws if the pipeline did not run). */
export function memberOf(req: FastifyRequest): { member: AccessPrincipal; access: AccessContext } {
  if (!req.member || !req.access) throw new AppError('UNAUTHORIZED', 'Member context required');
  return { member: req.member, access: req.access };
}
