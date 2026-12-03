import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AppError } from '@suntek/contracts';
import type { IdentityDeps } from '../../deps.js';
import { assertCsrf, clearCookie, readCookie, setCookie } from '../../security/cookies.js';
import { requireClientOpId } from '../refresh.js';
import {
  cookieAuthHeaders,
  csrfHeaders,
  emailField,
  passwordField,
  tokenResponse,
  totpCode,
} from '../schemas.js';
import {
  operatorLogout,
  operatorMfaStep,
  operatorPasswordStep,
  operatorRefresh,
} from './service.js';

const TAGS = ['operator-auth'];

/** Operator console sign-in (V4 §8, owner decision Q-8): password → mandatory TOTP → session. */
export function operatorRoutes(deps: IdentityDeps): FastifyPluginAsync {
  return (root) => {
    const app = root.withTypeProvider<ZodTypeProvider>();
    const secure = deps.settings.COOKIE_SECURE;

    app.post(
      '/v1/identity/operator/login',
      {
        schema: {
          operationId: 'operatorLogin',
          security: [],
          summary: 'Verify operator password and open an MFA challenge',
          tags: TAGS,
          headers: csrfHeaders,
          body: z.object({ email: emailField, password: passwordField }).strict(),
          response: { 200: z.object({ challengeId: z.uuid(), expiresAt: z.string() }) },
        },
      },
      async (req) => {
        assertCsrf(req, deps.settings.ALLOWED_ORIGINS);
        return operatorPasswordStep(deps, req.body.email, req.body.password, req.ip, req.id);
      },
    );

    app.post(
      '/v1/identity/operator/mfa',
      {
        schema: {
          operationId: 'operatorMfa',
          security: [],
          summary: 'Verify the operator TOTP code and start a console session',
          tags: TAGS,
          headers: csrfHeaders,
          body: z.object({ challengeId: z.uuid(), code: totpCode }).strict(),
          response: { 200: tokenResponse },
        },
      },
      async (req, reply) => {
        assertCsrf(req, deps.settings.ALLOWED_ORIGINS);
        const s = await operatorMfaStep(deps, req.body.challengeId, req.body.code, req.id);
        setCookie(reply, 'operator', s.refreshToken, s.refreshMaxAgeSeconds, secure);
        return { accessToken: s.accessToken, tokenType: s.tokenType, expiresIn: s.expiresIn };
      },
    );

    app.post(
      '/v1/identity/operator/refresh',
      {
        schema: {
          operationId: 'operatorRefresh',
          security: [{ operatorCookie: [] }],
          summary: 'Rotate the operator refresh cookie and mint a new console access token',
          tags: TAGS,
          headers: cookieAuthHeaders,
          response: { 200: tokenResponse },
        },
      },
      async (req, reply) => {
        assertCsrf(req, deps.settings.ALLOWED_ORIGINS);
        const opId = requireClientOpId(req.headers['idempotency-key']);
        const presented = readCookie(req, 'operator');
        if (!presented) throw new AppError('UNAUTHORIZED', 'No session');
        try {
          const s = await operatorRefresh(deps, presented, opId);
          setCookie(reply, 'operator', s.refreshToken, s.refreshMaxAgeSeconds, secure);
          return { accessToken: s.accessToken, tokenType: s.tokenType, expiresIn: s.expiresIn };
        } catch (err) {
          clearCookie(reply, 'operator', secure);
          throw err;
        }
      },
    );

    app.post(
      '/v1/identity/operator/logout',
      {
        schema: {
          operationId: 'operatorLogout',
          security: [{ operatorCookie: [] }, {}],
          summary: 'Revoke the operator session',
          tags: TAGS,
          headers: csrfHeaders,
          response: { 204: z.null() },
        },
      },
      async (req, reply) => {
        assertCsrf(req, deps.settings.ALLOWED_ORIGINS);
        await operatorLogout(deps, readCookie(req, 'operator'));
        clearCookie(reply, 'operator', secure);
        return reply.code(204).send(null);
      },
    );
    return Promise.resolve();
  };
}
