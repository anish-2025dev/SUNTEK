import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { pageQuerySchema } from '@suntek/contracts';
import { member, type MemberGuard } from '../../http/member-auth.js';
import { idempotencyHeaders, idempotencyKeyFrom, markReplay } from '../../http/idempotency.js';
import {
  branchPageSchema,
  branchParams,
  branchSchema,
  createBranchBody,
  grantParams,
  grantRoleBody,
  memberDetailSchema,
  memberPageSchema,
  orgProductListSchema,
  memberParams,
  provisionPhoneMemberBody,
  revokeRoleBody,
  roleListSchema,
  roleQuerySchema,
  signInSettingsSchema,
  updateBranchBody,
  updateMemberBody,
} from './schemas.js';
import * as service from './service.js';
import type { OrgAdminDeps } from './service.js';

const tags = ['organization'];
const security = [{ serviceAssertion: [] }];

/**
 * Tenant administration for owners and admins in MFA sessions (plan sprint-5 P3), reached only
 * through the gateway (`/v1/me/`, shell token audience). Every mutation takes an Idempotency-Key
 * and an `expectedVersion`; every change is audited and published.
 */
export function orgAdminRoutes(deps: OrgAdminDeps & { guard: MemberGuard }): FastifyPluginAsyncZod {
  const { guard } = deps;
  return (app) => {
    const ctx = (req: Parameters<typeof idempotencyKeyFrom>[0]) => ({
      idempotencyKey: idempotencyKeyFrom(req),
      requestId: req.id,
      log: req.log,
    });

    app.get(
      '/v1/me/org/sign-in',
      {
        preHandler: guard,
        schema: {
          operationId: 'getOrgSignIn',
          summary: 'Company code employees use to sign in with their mobile',
          tags,
          security,
          response: { 200: signInSettingsSchema },
        },
      },
      (req) => service.getSignInSettings(deps.tenant, member(req)),
    );

    app.post(
      '/v1/me/org/sign-in/login-code',
      {
        preHandler: guard,
        schema: {
          operationId: 'rotateOrgLoginCode',
          summary: 'Create or replace the company code (the old one stops working)',
          tags,
          security,
          headers: idempotencyHeaders,
          response: { 200: signInSettingsSchema },
        },
      },
      async (req, reply) => {
        const r = await service.rotateLoginCode(deps, member(req), ctx(req));
        markReplay(reply, r);
        return reply.code(200).send(r.body);
      },
    );

    app.get(
      '/v1/me/org/branches',
      {
        preHandler: guard,
        schema: {
          operationId: 'listOrgBranches',
          summary: 'Branches of the organization (keyset)',
          tags,
          security,
          querystring: pageQuerySchema,
          response: { 200: branchPageSchema },
        },
      },
      (req) => service.listBranches(deps.tenant, member(req), req.query),
    );

    app.post(
      '/v1/me/org/branches',
      {
        preHandler: guard,
        schema: {
          operationId: 'createOrgBranch',
          summary: 'Create a branch (owner or admin with MFA)',
          tags,
          security,
          headers: idempotencyHeaders,
          body: createBranchBody,
          response: { 201: branchSchema },
        },
      },
      async (req, reply) => {
        const r = await service.createBranch(deps, member(req), req.body, ctx(req));
        markReplay(reply, r);
        return reply.code(201).send(r.body);
      },
    );

    app.patch(
      '/v1/me/org/branches/:branchId',
      {
        preHandler: guard,
        schema: {
          operationId: 'updateOrgBranch',
          summary: 'Rename, deactivate or close a branch (version-checked)',
          tags,
          security,
          headers: idempotencyHeaders,
          params: branchParams,
          body: updateBranchBody,
          response: { 200: branchSchema },
        },
      },
      async (req, reply) => {
        const r = await service.updateBranch(
          deps,
          member(req),
          req.params.branchId,
          req.body,
          ctx(req),
        );
        markReplay(reply, r);
        return reply.code(200).send(r.body);
      },
    );

    app.get(
      '/v1/me/org/members',
      {
        preHandler: guard,
        schema: {
          operationId: 'listOrgMembers',
          summary: 'Members with masked contacts (keyset)',
          tags,
          security,
          querystring: pageQuerySchema,
          response: { 200: memberPageSchema },
        },
      },
      (req) => service.listMembers(deps, member(req), req.query),
    );

    app.post(
      '/v1/me/org/members/phone',
      {
        preHandler: guard,
        schema: {
          operationId: 'provisionPhoneMember',
          summary: 'Add a member who signs in with a one-time code to their mobile',
          tags,
          security,
          headers: idempotencyHeaders,
          body: provisionPhoneMemberBody,
          response: { 201: memberDetailSchema },
        },
      },
      async (req, reply) => {
        const r = await service.provisionPhoneMember(deps, member(req), req.body, ctx(req));
        markReplay(reply, r);
        return reply.code(201).send(r.body);
      },
    );

    app.get(
      '/v1/me/org/members/:membershipId',
      {
        preHandler: guard,
        schema: {
          operationId: 'getOrgMember',
          summary: 'A member with their product role grants',
          tags,
          security,
          params: memberParams,
          response: { 200: memberDetailSchema },
        },
      },
      (req) => service.getMember(deps, member(req), req.params.membershipId),
    );

    app.patch(
      '/v1/me/org/members/:membershipId',
      {
        preHandler: guard,
        schema: {
          operationId: 'updateOrgMember',
          summary:
            'Suspend, reactivate or remove a member, or change admin rights (version-checked)',
          tags,
          security,
          headers: idempotencyHeaders,
          params: memberParams,
          body: updateMemberBody,
          response: { 200: memberDetailSchema },
        },
      },
      async (req, reply) => {
        const r = await service.updateMember(
          deps,
          member(req),
          req.params.membershipId,
          req.body,
          ctx(req),
        );
        markReplay(reply, r);
        return reply.code(200).send(r.body);
      },
    );

    app.get(
      '/v1/me/org/products',
      {
        preHandler: guard,
        schema: {
          operationId: 'listOrgRoleProducts',
          summary: 'Subscribed products whose roles can be granted',
          tags,
          security,
          response: { 200: orgProductListSchema },
        },
      },
      (req) => service.listRoleProducts(deps.tenant, member(req)),
    );

    app.get(
      '/v1/me/org/roles',
      {
        preHandler: guard,
        schema: {
          operationId: 'listOrgRoles',
          summary: 'Roles of a subscribed product',
          tags,
          security,
          querystring: roleQuerySchema,
          response: { 200: roleListSchema },
        },
      },
      (req) => service.listRoles(deps, member(req), req.query.productKey),
    );

    app.post(
      '/v1/me/org/members/:membershipId/roles',
      {
        preHandler: guard,
        schema: {
          operationId: 'grantOrgMemberRole',
          summary: 'Grant a product role, organization-wide or for one branch (version-checked)',
          tags,
          security,
          headers: idempotencyHeaders,
          params: memberParams,
          body: grantRoleBody,
          response: { 201: memberDetailSchema },
        },
      },
      async (req, reply) => {
        const r = await service.grantRole(
          deps,
          member(req),
          req.params.membershipId,
          req.body,
          ctx(req),
        );
        markReplay(reply, r);
        return reply.code(201).send(r.body);
      },
    );

    app.post(
      '/v1/me/org/members/:membershipId/roles/:membershipRoleId/revoke',
      {
        preHandler: guard,
        schema: {
          operationId: 'revokeOrgMemberRole',
          summary: 'Revoke a product role grant (version-checked)',
          tags,
          security,
          headers: idempotencyHeaders,
          params: grantParams,
          body: revokeRoleBody,
          response: { 200: memberDetailSchema },
        },
      },
      async (req, reply) => {
        const r = await service.revokeRole(deps, member(req), req.params, req.body, ctx(req));
        markReplay(reply, r);
        return reply.code(200).send(r.body);
      },
    );
    return Promise.resolve();
  };
}
