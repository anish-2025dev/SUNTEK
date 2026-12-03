import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AppError } from '@suntek/contracts';
import type { IdentityDeps } from '../../deps.js';
import {
  assertCsrf,
  clearCookie,
  readCookie,
  setCookie,
  type CookieKind,
} from '../../security/cookies.js';
import { requireClientOpId } from '../refresh.js';
import {
  authenticatedResponse,
  challengeResponse,
  cookieAuthHeaders,
  csrfHeaders,
  emailField,
  organizationSummary,
  passwordField,
  recoveryCodeField,
  tokenResponse,
  totpCode,
} from '../schemas.js';
import { acceptInvite, inspectInvite } from './invites.js';
import { startOtp, verifyOtp } from './otp.js';
import {
  authenticateIdentityToken,
  beginEnrollment,
  confirmEnrollment,
  customerLogin,
  customerLogout,
  customerMfa,
  customerRefresh,
  myOrganizations,
  switchOrganization,
  type SessionGrant,
} from './service.js';

const TAGS = ['auth'];
const BEARER = [{ identityBearer: [] }];
const inviteToken = z.string().regex(/^[A-Za-z0-9_-]{32,128}$/);
const loginCode = z.string().regex(/^[A-Za-z0-9]{4,12}$/);

export function authRoutes(deps: IdentityDeps): FastifyPluginAsync {
  return (root) => {
    const app = root.withTypeProvider<ZodTypeProvider>();
    const secure = deps.settings.COOKIE_SECURE;
    const origins = deps.settings.ALLOWED_ORIGINS;
    const grant = (reply: FastifyReply, kind: CookieKind, g: SessionGrant) => {
      setCookie(reply, kind, g.refreshToken, g.refreshMaxAgeSeconds, secure);
      return { accessToken: g.accessToken, tokenType: g.tokenType, expiresIn: g.expiresIn };
    };

    app.post(
      '/v1/identity/auth/login',
      {
        schema: {
          operationId: 'login',
          security: [],
          summary: 'Sign in with email and password',
          tags: TAGS,
          headers: csrfHeaders,
          body: z.object({ email: emailField, password: passwordField }).strict(),
          response: { 200: z.union([authenticatedResponse, challengeResponse]) },
        },
      },
      async (req, reply) => {
        assertCsrf(req, origins);
        const r = await customerLogin(deps, req.body.email, req.body.password, req.ip, req.id);
        if (r.status !== 'authenticated') return r;
        return {
          status: r.status,
          organizations: r.organizations,
          ...grant(reply, 'identity', r.grant),
        };
      },
    );

    app.post(
      '/v1/identity/auth/mfa/verify',
      {
        schema: {
          operationId: 'verifyMfa',
          security: [],
          summary: 'Complete sign-in with a TOTP code or a recovery code',
          tags: TAGS,
          headers: csrfHeaders,
          body: z.union([
            z.object({ challengeId: z.uuid(), code: totpCode }).strict(),
            z.object({ challengeId: z.uuid(), recoveryCode: recoveryCodeField }).strict(),
          ]),
          response: { 200: authenticatedResponse },
        },
      },
      async (req, reply) => {
        assertCsrf(req, origins);
        const proof =
          'code' in req.body ? { code: req.body.code } : { recoveryCode: req.body.recoveryCode };
        const r = await customerMfa(deps, req.body.challengeId, proof, req.id);
        return {
          status: 'authenticated' as const,
          organizations: r.organizations,
          ...grant(reply, 'identity', r.grant),
        };
      },
    );

    app.post(
      '/v1/identity/auth/mfa/enroll',
      {
        schema: {
          operationId: 'beginMfaEnrollment',
          security: [],
          summary: 'Create a TOTP secret for a sign-in that requires enrollment',
          tags: TAGS,
          headers: csrfHeaders,
          body: z.object({ challengeId: z.uuid() }).strict(),
          response: { 200: z.object({ otpauthUri: z.string(), secretBase32: z.string() }) },
        },
      },
      async (req) => {
        assertCsrf(req, origins);
        return beginEnrollment(deps, req.body.challengeId);
      },
    );

    app.post(
      '/v1/identity/auth/mfa/enroll/confirm',
      {
        schema: {
          operationId: 'confirmMfaEnrollment',
          security: [],
          summary: 'Confirm TOTP enrollment; returns one-time recovery codes',
          tags: TAGS,
          headers: csrfHeaders,
          body: z.object({ challengeId: z.uuid(), code: totpCode }).strict(),
          response: { 200: authenticatedResponse.extend({ recoveryCodes: z.array(z.string()) }) },
        },
      },
      async (req, reply) => {
        assertCsrf(req, origins);
        const r = await confirmEnrollment(deps, req.body.challengeId, req.body.code, req.id);
        return {
          status: 'authenticated' as const,
          organizations: r.organizations,
          recoveryCodes: r.recoveryCodes,
          ...grant(reply, 'identity', r.grant),
        };
      },
    );

    app.get(
      '/v1/identity/me/organizations',
      {
        schema: {
          operationId: 'listMyOrganizations',
          summary: 'Organizations the signed-in identity can switch into',
          tags: TAGS,
          security: BEARER,
          response: { 200: z.object({ items: z.array(organizationSummary) }) },
        },
      },
      async (req) => {
        const session = await authenticateIdentityToken(deps, req.headers.authorization);
        return { items: await myOrganizations(deps, session.identity_id) };
      },
    );

    app.post(
      '/v1/identity/auth/switch-org',
      {
        schema: {
          operationId: 'switchOrganization',
          summary: 'Open an organization-scoped session and access token',
          tags: TAGS,
          security: BEARER,
          headers: csrfHeaders,
          body: z.object({ organizationId: z.uuid() }).strict(),
          response: { 200: tokenResponse.extend({ organizationId: z.uuid() }) },
        },
      },
      async (req, reply) => {
        assertCsrf(req, origins);
        const parent = await authenticateIdentityToken(deps, req.headers.authorization);
        const g = await switchOrganization(
          deps,
          parent,
          req.body.organizationId,
          readCookie(req, 'organization'),
          req.id,
        );
        return { ...grant(reply, 'organization', g), organizationId: g.organizationId };
      },
    );

    for (const [path, kind, operationId] of [
      ['/v1/identity/auth/refresh', 'organization', 'refreshOrganizationSession'],
      ['/v1/identity/auth/session/refresh', 'identity', 'refreshIdentitySession'],
    ] as const) {
      app.post(
        path,
        {
          schema: {
            operationId,
            security: [kind === 'identity' ? { identityCookie: [] } : { organizationCookie: [] }],
            summary: `Rotate the ${kind} refresh cookie and mint a new access token`,
            tags: TAGS,
            headers: cookieAuthHeaders,
            response: { 200: tokenResponse },
          },
        },
        async (req, reply) => {
          assertCsrf(req, origins);
          const opId = requireClientOpId(req.headers['idempotency-key']);
          const presented = readCookie(req, kind);
          if (!presented) throw new AppError('UNAUTHORIZED', 'No session');
          try {
            return grant(reply, kind, await customerRefresh(deps, kind, presented, opId));
          } catch (err) {
            clearCookie(reply, kind, secure);
            throw err;
          }
        },
      );
    }

    app.post(
      '/v1/identity/auth/logout',
      {
        schema: {
          operationId: 'logout',
          security: [{ identityCookie: [] }, { organizationCookie: [] }, {}],
          summary: 'Sign out of this browser, or of every session',
          tags: TAGS,
          headers: csrfHeaders,
          body: z.object({ everywhere: z.boolean().default(false) }).strict(),
          response: { 204: z.null() },
        },
      },
      async (req, reply) => {
        assertCsrf(req, origins);
        await customerLogout(
          deps,
          readCookie(req, 'identity'),
          readCookie(req, 'organization'),
          req.body.everywhere,
          req.id,
        );
        clearCookie(reply, 'identity', secure);
        clearCookie(reply, 'organization', secure);
        return reply.code(204).send(null);
      },
    );

    app.post(
      '/v1/identity/auth/otp/send',
      {
        schema: {
          operationId: 'sendOtp',
          security: [],
          summary: 'Employee sign-in: send a one-time code to a registered mobile',
          tags: TAGS,
          headers: csrfHeaders,
          body: z.object({ loginCode, phone: z.string().min(8).max(20) }).strict(),
          response: {
            202: z.object({ challengeId: z.uuid(), expiresInSeconds: z.number().int() }),
          },
        },
      },
      async (req, reply) => {
        assertCsrf(req, origins);
        return reply
          .code(202)
          .send(await startOtp(deps, req.body.loginCode, req.body.phone, req.ip));
      },
    );

    app.post(
      '/v1/identity/auth/otp/verify',
      {
        schema: {
          operationId: 'verifyOtp',
          security: [],
          summary: 'Employee sign-in: verify the code and open an organization session',
          tags: TAGS,
          headers: csrfHeaders,
          body: z.object({ challengeId: z.uuid(), loginCode, code: totpCode }).strict(),
          response: { 200: tokenResponse.extend({ organizationId: z.uuid() }) },
        },
      },
      async (req, reply) => {
        assertCsrf(req, origins);
        const g = await verifyOtp(
          deps,
          req.body.challengeId,
          req.body.loginCode,
          req.body.code,
          req.id,
        );
        return { ...grant(reply, 'organization', g), organizationId: g.organizationId };
      },
    );

    app.post(
      '/v1/identity/invites/inspect',
      {
        schema: {
          operationId: 'inspectInvite',
          security: [],
          summary: 'Show which organization an invitation is for (token in body only)',
          tags: TAGS,
          headers: csrfHeaders,
          body: z.object({ token: inviteToken }).strict(),
          response: { 200: z.object({ organizationName: z.string(), grantsOwner: z.boolean() }) },
        },
      },
      async (req) => {
        assertCsrf(req, origins);
        return inspectInvite(deps, req.body.token, req.ip);
      },
    );

    app.post(
      '/v1/identity/invites/accept',
      {
        schema: {
          operationId: 'acceptInvite',
          security: [],
          summary: 'Accept an invitation with a new or existing identity',
          tags: TAGS,
          headers: csrfHeaders,
          body: z
            .object({ token: inviteToken, email: emailField, password: passwordField })
            .strict(),
          response: {
            200: z.object({
              organizationId: z.uuid(),
              isOwner: z.boolean(),
              mfaEnrollmentRequired: z.boolean(),
            }),
          },
        },
      },
      async (req) => {
        assertCsrf(req, origins);
        return acceptInvite(deps, req.body, req.ip, req.id);
      },
    );
    return Promise.resolve();
  };
}
