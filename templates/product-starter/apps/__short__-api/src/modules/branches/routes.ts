import type { Kysely } from 'kysely';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Database } from '@__PRODUCT_KEY__/__short__-db';
import { memberOf } from '../../http/pipeline.js';
import { branchListQuery, branchPageSchema } from './schemas.js';
import { branchPage } from './service.js';

/** Branches every member may see (identifiers and status only; Umbrella owns the records). */
export function branchRoutes(deps: { db: Kysely<Database> }): FastifyPluginAsyncZod {
  return (app) => {
    app.get(
      '/v1/branches',
      {
        schema: {
          operationId: 'listBranches',
          summary: "The organization's branches (projection of Umbrella branches, keyset)",
          tags: ['organization'],
          security: [{ gatewayAssertion: [] }],
          querystring: branchListQuery,
          response: { 200: branchPageSchema },
        },
      },
      (req) => branchPage(deps.db, memberOf(req).member.organizationId, req.query),
    );
    return Promise.resolve();
  };
}
