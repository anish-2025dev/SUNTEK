import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { sql } from 'kysely';
import { z } from 'zod';
import { isValidPkceVerifier, pkceS256Challenge, randomToken, sha256 } from '@suntek/crypto-kit';
import type { IdentityDeps } from '../../deps.js';
import { readCookie } from '../../security/cookies.js';
import { ACCESS_TOKEN_TTL_SECONDS, passwordAmr } from '../../security/tokens.js';
import { rotateRefreshToken } from '../refresh.js';
import { findActiveMembership, requiresMfa } from '../auth/repository.js';

const TAGS = ['oidc'];
const CODE_TTL_SECONDS = 60;

const authorizeQuery = z
  .object({
    response_type: z.literal('code'),
    client_id: z.string().regex(/^[a-z][a-z0-9._-]{2,63}$/),
    redirect_uri: z.url(),
    scope: z.string().max(512).default('openid'),
    state: z.string().min(8).max(512),
    code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    code_challenge_method: z.literal('S256'),
    nonce: z.string().min(8).max(256).optional(),
    organization_id: z.uuid().optional(),
    response_mode: z.literal('form_post').default('form_post'),
  })
  .strict();

const escapeHtml = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c,
  );

/**
 * OAuth 2.0 form_post response (keeps the code out of URLs, history and Referer). A CSP nonce allows
 * only the one auto-submit script; `form-action` is limited to the registered redirect origin.
 */
function formPost(reply: FastifyReply, redirectUri: string, fields: Record<string, string>) {
  const nonce = randomBytes(16).toString('base64');
  const inputs = Object.entries(fields)
    .map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`)
    .join('');
  const origin = new URL(redirectUri).origin;
  return reply
    .header('content-type', 'text/html; charset=utf-8')
    .header(
      'content-security-policy',
      `default-src 'none'; script-src 'nonce-${nonce}'; form-action ${origin}; frame-ancestors 'none'; base-uri 'none'`,
    )
    .send(
      `<!doctype html><html><head><meta charset="utf-8"><title>Signing in…</title></head><body>` +
        `<form method="post" action="${escapeHtml(redirectUri)}">${inputs}<noscript><button type="submit">Continue</button></noscript></form>` +
        `<script nonce="${nonce}">document.forms[0].submit()</script></body></html>`,
    );
}

export function oidcRoutes(deps: IdentityDeps): FastifyPluginAsync {
  return (root) => {
    const app = root.withTypeProvider<ZodTypeProvider>();
    const issuer = deps.settings.IDENTITY_ISSUER;

    // RFC 6749 token requests are application/x-www-form-urlencoded.
    app.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string', bodyLimit: 8192 },
      (_req, body, done) => {
        done(null, Object.fromEntries(new URLSearchParams(String(body))));
      },
    );

    app.get(
      '/.well-known/openid-configuration',
      {
        schema: {
          operationId: 'openidConfiguration',
          security: [],
          summary: 'OIDC discovery document',
          tags: TAGS,
        },
      },
      async (_req, reply) => {
        reply.header('cache-control', 'public, max-age=300');
        return {
          issuer,
          authorization_endpoint: `${issuer}/oauth2/authorize`,
          token_endpoint: `${issuer}/oauth2/token`,
          jwks_uri: `${issuer}/.well-known/jwks.json`,
          response_types_supported: ['code'],
          response_modes_supported: ['form_post'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['ES256'],
          token_endpoint_auth_methods_supported: ['none'],
          scopes_supported: ['openid', 'offline_access'],
        };
      },
    );

    app.get(
      '/.well-known/jwks.json',
      {
        schema: {
          operationId: 'jwks',
          security: [],
          summary: 'Public ES256 signing keys (current and overlapping)',
          tags: TAGS,
        },
      },
      async (_req, reply) => {
        reply.header('cache-control', 'public, max-age=300');
        return deps.tokens.jwks();
      },
    );

    app.get(
      '/oauth2/authorize',
      {
        schema: {
          operationId: 'authorize',
          security: [{ identityCookie: [] }, {}],
          summary: 'Authorization Code + PKCE (S256) with form_post response',
          tags: TAGS,
          querystring: authorizeQuery,
        },
      },
      async (req, reply) => {
        const q = req.query;
        const client = await deps.db
          .selectFrom('identity.oauth_clients')
          .select(['client_id', 'redirect_uris', 'is_active', 'client_type', 'product_id'])
          .where('client_id', '=', q.client_id)
          .executeTakeFirst();
        // Unknown client or unregistered redirect: never redirect (open-redirect protection).
        if (!client?.is_active || !client.redirect_uris.includes(q.redirect_uri)) {
          return reply.code(400).send({
            error: {
              code: 'VALIDATION_ERROR',
              message: 'Unknown client or redirect_uri',
              retryable: false,
            },
            requestId: req.id,
          });
        }
        const cookie = readCookie(req, 'identity');
        const session = cookie
          ? await deps.db
              .selectFrom('identity.sessions')
              .select(['sid', 'identity_id', 'mfa_verified_at'])
              .where('refresh_token_hash', '=', sha256(cookie))
              .where('parent_sid', 'is', null)
              .where('revoked_at', 'is', null)
              .where('expires_at', '>', sql<Date>`now()`)
              .executeTakeFirst()
          : undefined;
        if (!session)
          return formPost(reply, q.redirect_uri, { error: 'login_required', state: q.state });
        // Same MFA rule as switch-org (Q-8): a session opened before the identity became an
        // owner/admin must re-authenticate with MFA before any client gets a code.
        if (!session.mfa_verified_at && (await requiresMfa(deps.db, session.identity_id))) {
          return formPost(reply, q.redirect_uri, { error: 'interaction_required', state: q.state });
        }
        if (q.organization_id) {
          const m = await findActiveMembership(deps.db, session.identity_id, q.organization_id);
          if (m?.status !== 'active' || m.org_status !== 'active') {
            return formPost(reply, q.redirect_uri, { error: 'access_denied', state: q.state });
          }
        }
        const code = randomToken(32);
        await deps.db
          .insertInto('identity.authorization_codes')
          .values({
            code_hash: sha256(code),
            client_id: client.client_id,
            identity_id: session.identity_id,
            parent_sid: session.sid,
            organization_id: q.organization_id ?? null,
            redirect_uri: q.redirect_uri,
            code_challenge: q.code_challenge,
            nonce: q.nonce ?? null,
            scope: q.scope,
            expires_at: sql`now() + make_interval(secs => ${CODE_TTL_SECONDS})`,
          })
          .execute();
        return formPost(reply, q.redirect_uri, { code, state: q.state, iss: issuer });
      },
    );

    const tokenError = (reply: FastifyReply, error: string, status = 400) =>
      reply.code(status).header('cache-control', 'no-store').send({ error });

    app.post(
      '/oauth2/token',
      {
        schema: {
          operationId: 'token',
          security: [],
          summary:
            'Token endpoint: authorization_code (PKCE) and refresh_token grants for public clients',
          tags: TAGS,
          body: z.looseObject({ grant_type: z.string() }),
        },
      },
      async (req, reply) => {
        const body = req.body as Record<string, string | undefined>;
        if (body.grant_type === 'authorization_code') {
          const {
            code,
            redirect_uri: redirectUri,
            client_id: clientId,
            code_verifier: verifier,
          } = body;
          if (!code || !redirectUri || !clientId || !verifier || !isValidPkceVerifier(verifier)) {
            return tokenError(reply, 'invalid_request');
          }
          // Single use: the first caller consumes the code; any later use fails.
          const row = await deps.db
            .updateTable('identity.authorization_codes')
            .set({ consumed_at: sql`now()` })
            .where('code_hash', '=', sha256(code))
            .where('consumed_at', 'is', null)
            .where('expires_at', '>', sql<Date>`now()`)
            .returningAll()
            .executeTakeFirst();
          if (row?.client_id !== clientId || row.redirect_uri !== redirectUri)
            return tokenError(reply, 'invalid_grant');
          const expected = Buffer.from(row.code_challenge);
          const actual = Buffer.from(pkceS256Challenge(verifier));
          if (expected.length !== actual.length || !timingSafeEqual(expected, actual))
            return tokenError(reply, 'invalid_grant');
          const client = await deps.db
            .selectFrom('identity.oauth_clients')
            .select(['allowed_audiences', 'is_active'])
            .where('client_id', '=', clientId)
            .executeTakeFirst();
          const audience = client?.allowed_audiences[0];
          if (!client?.is_active || !audience) return tokenError(reply, 'unauthorized_client');
          const identity = await deps.db
            .selectFrom('identity.identities')
            .select(['issuer_subject', 'status'])
            .where('identity_id', '=', row.identity_id)
            .executeTakeFirst();
          if (!identity || identity.status === 'disabled')
            return tokenError(reply, 'invalid_grant');
          let membership: Awaited<ReturnType<typeof findActiveMembership>>;
          if (row.organization_id) {
            membership = await findActiveMembership(deps.db, row.identity_id, row.organization_id);
            if (membership?.status !== 'active' || membership.org_status !== 'active')
              return tokenError(reply, 'invalid_grant');
          }
          const refreshToken = randomToken(32);
          const parent = await deps.db
            .selectFrom('identity.sessions')
            .select(['expires_at', 'mfa_verified_at'])
            .where('sid', '=', row.parent_sid)
            .where('revoked_at', 'is', null)
            .executeTakeFirst();
          if (!parent) return tokenError(reply, 'invalid_grant');
          const s = await deps.db
            .insertInto('identity.sessions')
            .values({
              identity_id: row.identity_id,
              organization_id: row.organization_id,
              membership_id: membership?.membership_id ?? null,
              parent_sid: row.parent_sid,
              client_id: clientId,
              token_family_id: randomUUID(),
              refresh_token_hash: sha256(refreshToken),
              expires_at: parent.expires_at,
              mfa_verified_at: parent.mfa_verified_at,
            })
            .returning('sid')
            .executeTakeFirstOrThrow();
          const access =
            row.organization_id && membership
              ? await deps.tokens.organization(
                  audience,
                  identity.issuer_subject,
                  s.sid,
                  row.organization_id,
                  Number(membership.membership_version),
                  passwordAmr(parent.mfa_verified_at !== null),
                )
              : await deps.tokens.identity(audience, identity.issuer_subject, s.sid);
          const idToken = await deps.tokens.idToken(
            clientId,
            identity.issuer_subject,
            s.sid,
            row.nonce,
          );
          return reply.header('cache-control', 'no-store').send({
            access_token: access.accessToken,
            token_type: 'Bearer',
            expires_in: ACCESS_TOKEN_TTL_SECONDS,
            refresh_token: refreshToken,
            id_token: idToken,
            scope: row.scope,
          });
        }
        if (body.grant_type === 'refresh_token') {
          const presented = body.refresh_token;
          const clientId = body.client_id;
          if (!presented || !/^[A-Za-z0-9_-]{32,128}$/.test(presented) || !clientId)
            return tokenError(reply, 'invalid_request');
          // Native clients have no multi-tab problem: every refresh is its own operation (no replay window).
          const r = await rotateRefreshToken(
            deps.db,
            deps.secrets,
            'customer',
            presented,
            `oidc_${randomUUID()}`,
          );
          if (r.outcome === 'reuse_revoked') {
            await deps.revocations.publish(r.revokedSids);
            return tokenError(reply, 'invalid_grant');
          }
          if (r.outcome === 'invalid' || !r.session.identityId)
            return tokenError(reply, 'invalid_grant');
          const sess = await deps.db
            .selectFrom('identity.sessions as s')
            .innerJoin('identity.identities as i', 'i.identity_id', 's.identity_id')
            .innerJoin('identity.oauth_clients as c', 'c.client_id', 's.client_id')
            .select([
              's.client_id',
              'i.issuer_subject',
              'i.status',
              'c.allowed_audiences',
              'c.is_active',
            ])
            .where('s.sid', '=', r.session.sid)
            .executeTakeFirst();
          const audience = sess?.allowed_audiences[0];
          if (
            sess?.client_id !== clientId ||
            !sess.is_active ||
            sess.status === 'disabled' ||
            !audience
          ) {
            return tokenError(reply, 'invalid_grant');
          }
          let access;
          if (r.session.organizationId) {
            const m = await findActiveMembership(
              deps.db,
              r.session.identityId,
              r.session.organizationId,
            );
            if (m?.status !== 'active' || m.org_status !== 'active')
              return tokenError(reply, 'invalid_grant');
            access = await deps.tokens.organization(
              audience,
              sess.issuer_subject,
              r.session.sid,
              r.session.organizationId,
              Number(m.membership_version),
              passwordAmr(r.session.mfaVerified),
            );
          } else {
            access = await deps.tokens.identity(audience, sess.issuer_subject, r.session.sid);
          }
          return reply.header('cache-control', 'no-store').send({
            access_token: access.accessToken,
            token_type: 'Bearer',
            expires_in: ACCESS_TOKEN_TTL_SECONDS,
            refresh_token: r.refreshToken,
          });
        }
        return tokenError(reply, 'unsupported_grant_type');
      },
    );
    return Promise.resolve();
  };
}
