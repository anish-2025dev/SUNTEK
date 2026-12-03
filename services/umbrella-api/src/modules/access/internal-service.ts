import type { Kysely } from 'kysely';
import { accessForState, AppError, type Page } from '@suntek/contracts';
import type { ISecretProvider } from '@suntek/crypto-kit';
import { withTenant } from '@suntek/tenant-db';
import { appendAudit, type Database } from '@suntek/umbrella-db';
import { requestFingerprint, runIdempotent } from '../../http/idempotency.js';
import { parseCursor, toPage } from '../../http/pagination.js';
import * as orgRepo from '../org-admin/repository.js';
import { provisionPhoneMemberTx } from '../org-admin/service.js';
import { ensureSystemRoles } from './materialize.js';
import type { ProvisionMemberInput, ProvisionMemberResponse } from './internal-schemas.js';

export interface InternalDeps {
  control: Kysely<Database>;
  tenant: Kysely<Database>;
  secrets: ISecretProvider | undefined;
}

async function subscription(tenant: Kysely<Database>, organizationId: string, productKey: string) {
  return withTenant(tenant, organizationId, async (trx) => {
    const org = await trx
      .selectFrom('umbrella.organizations')
      .select('status')
      .where('organization_id', '=', organizationId)
      .executeTakeFirst();
    const sub = (await orgRepo.subscribedProducts(trx, organizationId)).find(
      (p) => p.product_key === productKey,
    );
    return org && sub ? { ...sub, orgActive: org.status === 'active' } : undefined;
  });
}

/** Branches of an organization subscribed to the calling product (keyset; plan A6). */
export async function listBranchesForPeer(
  deps: InternalDeps,
  productKey: string,
  organizationId: string,
  query: { limit: number; cursor?: string | undefined },
): Promise<
  Page<{
    branchId: string;
    branchKey: string;
    displayName: string;
    status: 'active' | 'inactive' | 'closed';
    version: number;
  }>
> {
  if (!(await subscription(deps.tenant, organizationId, productKey))) {
    throw new AppError('NOT_FOUND', 'Organization is not subscribed to this product');
  }
  const rows = await withTenant(deps.tenant, organizationId, (trx) =>
    orgRepo.listBranches(trx, organizationId, query.limit, parseCursor(query.cursor)),
  );
  return toPage(
    rows,
    query.limit,
    (r) => r.branch_id,
    (r) => ({
      branchId: r.branch_id,
      branchKey: r.branch_key,
      displayName: r.display_name,
      status: r.status,
      version: Number(r.version),
    }),
  );
}

/**
 * Provisions (or reuses) a phone member for a product's self-service users and grants the
 * requested roles of that product only. Owner-only and MFA-required roles are never grantable this
 * way, and the subscription must allow writes. Idempotent per (product, correlationId).
 */
export async function provisionMemberForPeer(
  deps: InternalDeps,
  productKey: string,
  input: ProvisionMemberInput,
  requestId: string,
): Promise<ProvisionMemberResponse> {
  if (!deps.secrets)
    throw new AppError('DEPENDENCY_UNAVAILABLE', 'Field encryption is not configured');
  const secrets = deps.secrets;
  const sub = await subscription(deps.tenant, input.organizationId, productKey);
  if (!sub) throw new AppError('NOT_FOUND', 'Organization is not subscribed to this product');
  if (accessForState(sub.state, { orgActive: sub.orgActive }) !== 'full') {
    throw new AppError('PRODUCT_READ_ONLY', 'The subscription does not allow changes');
  }
  await ensureSystemRoles(deps.control, input.organizationId, sub);
  const r = await runIdempotent(
    deps.tenant,
    {
      organizationId: input.organizationId,
      scope: `peer:${productKey}:member.provision`,
      key: input.correlationId,
      fingerprint: requestFingerprint({ op: 'peer.member.provision', productKey, input }),
      tenantContext: true,
    },
    async (trx) => {
      const roles = await orgRepo.listRoles(trx, input.organizationId, sub.product_id);
      const wanted = input.roleKeys.map((k) => {
        const role = roles.find((x) => x.role_key === k);
        if (!role) throw new AppError('VALIDATION_ERROR', `Unknown role ${k}`);
        if (role.owner_only || role.mfa_required) {
          throw new AppError('FORBIDDEN', `Role ${k} cannot be granted to self-service members`);
        }
        return role;
      });
      if (input.branchId !== null) {
        const b = await orgRepo.findBranch(trx, input.organizationId, input.branchId);
        if (b?.status !== 'active') throw new AppError('NOT_FOUND', 'Active branch not found');
      }
      const { membershipId, created } = await provisionPhoneMemberTx(trx, secrets, {
        organizationId: input.organizationId,
        phone: input.phone,
        displayName: input.displayName,
        invitedBy: null,
        requestId,
        actorIdentityId: null,
        correlationId: input.correlationId,
      });
      const target = await orgRepo.lockMember(trx, input.organizationId, membershipId);
      if (!target || (target.status !== 'invited' && target.status !== 'active')) {
        throw new AppError('CONFLICT', 'This phone belongs to a suspended or removed member');
      }
      for (const role of wanted) {
        await orgRepo.insertGrant(trx, {
          organizationId: input.organizationId,
          productId: sub.product_id,
          membershipId,
          roleId: role.role_id,
          branchId: input.branchId,
          grantedBy: null,
          expiresAt: null,
        });
      }
      await appendAudit(trx, {
        actorKind: 'system',
        actorIdentityId: null,
        actionKey: 'membership.self_service_provisioned',
        targetType: 'membership',
        targetId: membershipId,
        organizationId: input.organizationId,
        productId: sub.product_id,
        requestId,
        metadata: {
          productKey,
          correlationId: input.correlationId,
          roles: input.roleKeys,
          created,
        },
      });
      return {
        status: 200,
        body: { membershipId, status: target.status, created },
      };
    },
  );
  return r.body;
}
