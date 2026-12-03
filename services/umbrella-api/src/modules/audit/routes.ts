import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { ACTOR_KINDS, pageQuerySchema } from '@suntek/contracts';
import { ADMIN_SECURITY } from '../../http/admin-auth.js';
import { parseCursor, toPage } from '../../http/pagination.js';
import { listAuditEvents, type AuditRow } from './repository.js';
import type { AdminRouteDeps } from '../products/routes.js';

const auditItemSchema = z.object({
  auditId: z.uuid(),
  actorKind: z.enum(ACTOR_KINDS),
  actorIdentityId: z.uuid().nullable(),
  actionKey: z.string(),
  targetType: z.string(),
  targetId: z.uuid().nullable(),
  organizationId: z.uuid().nullable(),
  productId: z.uuid().nullable(),
  requestId: z.string(),
  reasonCode: z.string().nullable(),
  metadata: z.record(z.string(), z.unknown()),
  occurredAt: z.string(),
});

function toAuditDto(r: AuditRow) {
  return {
    auditId: r.audit_id,
    actorKind: r.actor_kind,
    actorIdentityId: r.actor_identity_id,
    actionKey: r.action_key,
    targetType: r.target_type,
    targetId: r.target_id,
    organizationId: r.organization_id,
    productId: r.product_id,
    requestId: r.request_id,
    reasonCode: r.reason_code,
    metadata: r.metadata,
    occurredAt: r.occurred_at.toISOString(),
  };
}

export function auditRoutes(deps: AdminRouteDeps): FastifyPluginAsyncZod {
  const { control, guard } = deps;
  return (app) => {
    app.get(
      '/v1/admin/audit-events',
      {
        onRequest: guard(['super_admin', 'auditor']),
        schema: {
          operationId: 'listAuditEvents',
          summary: 'Audit events, newest first (keyset)',
          tags: ['audit'],
          security: ADMIN_SECURITY,
          querystring: pageQuerySchema.extend({ organizationId: z.uuid().optional() }),
          response: {
            200: z.object({ items: z.array(auditItemSchema), nextCursor: z.string().nullable() }),
          },
        },
      },
      async (req) => {
        const { limit, organizationId } = req.query;
        const rows = await listAuditEvents(
          control,
          { organizationId },
          limit,
          parseCursor(req.query.cursor),
        );
        return toPage(rows, limit, (r) => r.audit_id, toAuditDto);
      },
    );
    return Promise.resolve();
  };
}
