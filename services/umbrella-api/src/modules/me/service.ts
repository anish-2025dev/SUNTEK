import type { Kysely } from 'kysely';
import {
  accessForState,
  AppError,
  agreementAcceptedV1,
  EVENT_TYPES,
  productUiManifest,
} from '@suntek/contracts';
import type { IObjectStore } from '@suntek/object-store';
import { withTenant } from '@suntek/tenant-db';
import { appendAudit, appendOutbox, type Database } from '@suntek/umbrella-db';
import type { MemberPrincipal } from '../../http/member-auth.js';
import { requireOwnerWithMfa } from '../../http/member-auth.js';
import { readAgreementContent } from '../agreements/service.js';
import type { AgreementContentDto } from '../agreements/schemas.js';
import * as repo from './repository.js';
import type {
  AcceptAgreementInput,
  AcceptanceDto,
  MemberAgreementDto,
  WorkspaceDto,
} from './schemas.js';

type AgreementRow = Awaited<ReturnType<typeof repo.listMemberAgreements>>[number];

function toMemberAgreement(r: AgreementRow): MemberAgreementDto {
  return {
    agreementId: r.agreement_id,
    productKey: r.product_key,
    productDisplayName: r.product_display_name,
    agreementKey: r.agreement_key,
    version: r.version,
    title: r.title,
    contentType: r.content_type,
    bodySha256: r.body_sha256.toString('hex'),
    publishedAt: r.published_at ? r.published_at.toISOString() : null,
    acceptedAt: r.accepted_at ? r.accepted_at.toISOString() : null,
  };
}

/**
 * Everything the staff shell needs to render (plan C8): organization, member, and each subscribed
 * first-party product with its effective access and pinned manifest. Access uses the same rules
 * as entitlement leases, so the shell and the products never disagree.
 */
export async function workspace(
  tenant: Kysely<Database>,
  m: MemberPrincipal,
): Promise<WorkspaceDto> {
  return withTenant(tenant, m.organizationId, async (trx) => {
    const [org, products, agreements] = await Promise.all([
      repo.findOrganization(trx, m.organizationId),
      repo.listWorkspaceProducts(trx, m.organizationId),
      repo.listMemberAgreements(trx, m.organizationId),
    ]);
    if (!org) throw new AppError('UNAUTHORIZED', 'Member context required');
    const pendingByProduct = new Set(
      agreements.filter((a) => a.accepted_at === null).map((a) => a.product_id),
    );
    const orgActive = org.status === 'active';
    return {
      organization: {
        organizationId: org.organization_id,
        displayName: org.display_name,
        status: org.status,
      },
      member: {
        membershipId: m.membershipId,
        isOwner: m.isOwner,
        isAdmin: m.isAdmin,
        mfa: m.mfa,
      },
      products: products.map((p) => {
        const maintenance = p.product_status === 'maintenance' || p.maintenance_mode;
        const agreementPending = pendingByProduct.has(p.product_id);
        const live = p.product_status === 'active' || p.product_status === 'maintenance';
        // A stored manifest that no longer parses (schema evolved) is withheld, never served raw.
        const parsed = p.manifest === null ? null : productUiManifest.safeParse(p.manifest);
        return {
          productKey: p.product_key,
          displayName: p.display_name,
          state: p.state,
          access: live
            ? accessForState(p.state, {
                maintenance,
                agreementPending,
                orgActive,
              })
            : 'none',
          maintenance,
          agreementPending,
          manifest: parsed?.success ? parsed.data : null,
          manifestSha256:
            parsed?.success && p.manifest_sha256 ? p.manifest_sha256.toString('hex') : null,
        };
      }),
      pendingAgreementCount: agreements.filter((a) => a.accepted_at === null).length,
    };
  });
}

export async function listAgreements(
  tenant: Kysely<Database>,
  m: MemberPrincipal,
): Promise<{ items: MemberAgreementDto[] }> {
  const rows = await withTenant(tenant, m.organizationId, (trx) =>
    repo.listMemberAgreements(trx, m.organizationId),
  );
  return { items: rows.map(toMemberAgreement) };
}

/** Storage read happens after the tenant transaction has committed (no I/O inside it). */
export async function agreementContent(
  tenant: Kysely<Database>,
  store: IObjectStore | undefined,
  m: MemberPrincipal,
  agreementId: string,
  log?: { error: (obj: object, msg: string) => void },
): Promise<AgreementContentDto> {
  const row = await withTenant(tenant, m.organizationId, (trx) =>
    repo.findReadableAgreement(trx, m.organizationId, agreementId),
  );
  if (!row || !(row.status === 'published' || row.accepted)) {
    throw new AppError('NOT_FOUND', 'Agreement not found');
  }
  return readAgreementContent(store, row, log);
}

/**
 * Records the organization's acceptance of a published agreement (plan B4/B5). Owner in an MFA
 * session only; binds to the exact bytes shown (`acceptedSha256` must equal the published hash).
 * Naturally idempotent: one acceptance per (organization, agreement); a repeat returns the
 * original record with 200 and writes nothing.
 */
export async function acceptAgreement(
  tenant: Kysely<Database>,
  m: MemberPrincipal,
  agreementId: string,
  input: AcceptAgreementInput,
  ctx: { requestId: string },
): Promise<{ status: 200 | 201; body: AcceptanceDto }> {
  requireOwnerWithMfa(m);
  return withTenant(tenant, m.organizationId, async (trx) => {
    const a = await repo.findReadableAgreement(trx, m.organizationId, agreementId);
    if (!a) throw new AppError('NOT_FOUND', 'Agreement not found');
    const existing = await repo.findAcceptance(trx, m.organizationId, agreementId);
    if (existing) {
      return {
        status: 200,
        body: {
          agreementId,
          acceptedAt: existing.accepted_at.toISOString(),
          acceptedSha256: existing.accepted_sha256.toString('hex'),
        },
      };
    }
    if (a.status !== 'published') {
      throw new AppError('CONFLICT', 'This agreement version is no longer current', {
        details: { status: a.status },
      });
    }
    const hash = a.body_sha256.toString('hex');
    if (input.acceptedSha256 !== hash) {
      throw new AppError('CONFLICT', 'The agreement text has changed; review it again', {
        details: { reason: 'sha256_mismatch' },
      });
    }
    const inserted = await repo.insertAcceptance(trx, {
      organizationId: m.organizationId,
      productId: a.product_id,
      agreementId,
      identityId: m.identityId,
      sha256: a.body_sha256,
    });
    if (!inserted) {
      // A concurrent request by another owner won: return its record.
      const won = await repo.findAcceptance(trx, m.organizationId, agreementId);
      if (!won) throw new AppError('CONFLICT', 'Concurrent update; retry the request');
      return {
        status: 200,
        body: {
          agreementId,
          acceptedAt: won.accepted_at.toISOString(),
          acceptedSha256: won.accepted_sha256.toString('hex'),
        },
      };
    }
    await appendAudit(trx, {
      actorKind: 'member',
      actorIdentityId: m.identityId,
      actionKey: 'agreement.accepted',
      targetType: 'agreement',
      targetId: agreementId,
      organizationId: m.organizationId,
      productId: a.product_id,
      requestId: ctx.requestId,
      metadata: {
        agreementKey: a.agreement_key,
        version: a.version,
        sha256: hash,
        membershipId: m.membershipId,
        sid: m.sid,
      },
    });
    await appendOutbox(trx, {
      aggregateType: 'agreement_acceptance',
      aggregateId: inserted.acceptance_id,
      aggregateVersion: 1,
      eventType: EVENT_TYPES.agreementAccepted,
      payload: agreementAcceptedV1.parse({
        organizationId: m.organizationId,
        productId: a.product_id,
        productKey: a.product_key,
        agreementId,
        agreementKey: a.agreement_key,
        agreementVersion: a.version,
        acceptedAt: inserted.accepted_at.toISOString(),
      }),
    });
    return {
      status: 201,
      body: {
        agreementId,
        acceptedAt: inserted.accepted_at.toISOString(),
        acceptedSha256: hash,
      },
    };
  });
}
