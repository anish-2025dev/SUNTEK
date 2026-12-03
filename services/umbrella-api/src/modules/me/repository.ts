import { sql, type Transaction } from 'kysely';
import type { Database } from '@suntek/umbrella-db';

type Trx = Transaction<Database>;

/** Bound on subscribed products per organization (catalog-sized, not tenant-growing). */
export const MAX_WORKSPACE_PRODUCTS = 50;
/** Bound on published agreements across those products (keys × products). */
export const MAX_MEMBER_AGREEMENTS = 200;

export function findOrganization(trx: Trx, organizationId: string) {
  return trx
    .selectFrom('umbrella.organizations')
    .select(['organization_id', 'display_name', 'status'])
    .where('organization_id', '=', organizationId)
    .executeTakeFirst();
}

/** First-party subscriptions with the product and its pinned manifest (RLS-scoped). */
export function listWorkspaceProducts(trx: Trx, organizationId: string) {
  return trx
    .selectFrom('umbrella.subscriptions as s')
    .innerJoin('umbrella.products as p', 'p.product_id', 's.product_id')
    .leftJoin('umbrella.product_manifests as m', (j) =>
      j
        .onRef('m.product_id', '=', 'p.product_id')
        .onRef('m.manifest_id', '=', 'p.active_manifest_id'),
    )
    .select([
      'p.product_id',
      'p.product_key',
      'p.display_name',
      'p.status as product_status',
      's.state',
      's.maintenance_mode',
      'm.manifest',
      'm.manifest_sha256',
    ])
    .where('s.organization_id', '=', organizationId)
    .where('p.integration_mode', '=', 'first_party')
    .where('s.state', 'not in', ['deactivated', 'archived_deleted'])
    .orderBy('p.product_key')
    .limit(MAX_WORKSPACE_PRODUCTS)
    .execute();
}

/** Published agreements of the organization's subscribed products, with this org's acceptance. */
export function listMemberAgreements(trx: Trx, organizationId: string) {
  return trx
    .selectFrom('umbrella.product_agreements as a')
    .innerJoin('umbrella.subscriptions as s', (j) =>
      j.onRef('s.product_id', '=', 'a.product_id').on('s.organization_id', '=', organizationId),
    )
    .innerJoin('umbrella.products as p', 'p.product_id', 'a.product_id')
    .leftJoin('umbrella.agreement_acceptances as x', (j) =>
      j.onRef('x.agreement_id', '=', 'a.agreement_id').on('x.organization_id', '=', organizationId),
    )
    .select([
      'a.agreement_id',
      'a.product_id',
      'a.agreement_key',
      'a.version',
      'a.title',
      'a.content_type',
      'a.body_sha256',
      'a.published_at',
      'p.product_key',
      'p.display_name as product_display_name',
      'x.accepted_at',
    ])
    .where('a.status', '=', 'published')
    .where('s.state', 'not in', ['deactivated', 'archived_deleted'])
    .orderBy('p.product_key')
    .orderBy('a.agreement_key')
    .limit(MAX_MEMBER_AGREEMENTS)
    .execute();
}

/**
 * An agreement this organization may read: its product is subscribed, and it is either the
 * published version or one the organization accepted (its own record).
 */
export function findReadableAgreement(trx: Trx, organizationId: string, agreementId: string) {
  return trx
    .selectFrom('umbrella.product_agreements as a')
    .innerJoin('umbrella.subscriptions as s', (j) =>
      j.onRef('s.product_id', '=', 'a.product_id').on('s.organization_id', '=', organizationId),
    )
    .innerJoin('umbrella.products as p', 'p.product_id', 'a.product_id')
    .selectAll('a')
    .select(['p.product_key', sql<boolean>`x.acceptance_id is not null`.as('accepted')])
    .leftJoin('umbrella.agreement_acceptances as x', (j) =>
      j.onRef('x.agreement_id', '=', 'a.agreement_id').on('x.organization_id', '=', organizationId),
    )
    .where('a.agreement_id', '=', agreementId)
    .executeTakeFirst();
}

export function insertAcceptance(
  trx: Trx,
  v: {
    organizationId: string;
    productId: string;
    agreementId: string;
    identityId: string;
    sha256: Buffer;
  },
) {
  return trx
    .insertInto('umbrella.agreement_acceptances')
    .values({
      organization_id: v.organizationId,
      product_id: v.productId,
      agreement_id: v.agreementId,
      accepted_by: v.identityId,
      accepted_as: 'owner',
      accepted_sha256: v.sha256,
    })
    .onConflict((c) => c.columns(['organization_id', 'agreement_id']).doNothing())
    .returning(['acceptance_id', 'accepted_at', 'accepted_sha256'])
    .executeTakeFirst();
}

export function findAcceptance(trx: Trx, organizationId: string, agreementId: string) {
  return trx
    .selectFrom('umbrella.agreement_acceptances')
    .select(['acceptance_id', 'accepted_at', 'accepted_sha256'])
    .where('organization_id', '=', organizationId)
    .where('agreement_id', '=', agreementId)
    .executeTakeFirst();
}
