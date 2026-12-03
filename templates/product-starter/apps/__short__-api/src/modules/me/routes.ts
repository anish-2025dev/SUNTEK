import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { grantedPermission } from '@suntek/contracts';
import { memberOf } from '../../http/pipeline.js';

const meAccessSchema = z
  .object({
    membershipVersion: z.number().int().positive(),
    isOwner: z.boolean(),
    isAdmin: z.boolean(),
    permissions: z.array(grantedPermission),
  })
  .strict();

/** What the signed-in member may do in __SHORT__ (the UI hides actions; the API enforces them). */
export function meRoutes(): FastifyPluginAsyncZod {
  return (app) => {
    app.get(
      '/v1/me/access',
      {
        schema: {
          operationId: 'getMyAccess',
          summary: "The caller's __SHORT__ permissions and their branch scope",
          tags: ['me'],
          security: [{ gatewayAssertion: [] }],
          response: { 200: meAccessSchema },
        },
      },
      (req) => {
        const { access } = memberOf(req);
        return {
          membershipVersion: access.membershipVersion,
          isOwner: access.isOwner,
          isAdmin: access.isAdmin,
          permissions: access.permissions,
        };
      },
    );
    return Promise.resolve();
  };
}
