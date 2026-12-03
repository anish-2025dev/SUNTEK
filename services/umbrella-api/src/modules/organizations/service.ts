import { randomUUID } from 'node:crypto';
import type { Kysely } from 'kysely';
import {
  AppError,
  EVENT_TYPES,
  organizationOnboardedV1,
  organizationStatusChangedV1,
  sessionsRevokedV1,
  type Page,
} from '@suntek/contracts';
import {
  encryptField,
  lookupHash,
  randomToken,
  sha256,
  type ISecretProvider,
} from '@suntek/crypto-kit';
import type { Database } from '@suntek/umbrella-db';
import { appendAudit, appendOutbox } from '@suntek/umbrella-db';
import type { AdminPrincipal } from '../../http/admin-auth.js';
import {
  requestFingerprint,
  runIdempotent,
  type IdempotentResult,
} from '../../http/idempotency.js';
import { parseCursor, toPage } from '../../http/pagination.js';
import { listOrgSubscriptions } from '../subscriptions/repository.js';
import { createSubscriptionsInTx, toSubscriptionDto } from '../subscriptions/service.js';
import * as repo from './repository.js';
import type {
  ChangeOrganizationStatusInput,
  OnboardInput,
  OnboardResult,
  OrganizationDto,
} from './schemas.js';

/** Writes `revoked:sid:*` after commit (fast path; the outbox relay re-applies it at least once). */
export interface RevocationSink {
  revoke(sids: readonly string[]): Promise<void>;
}

/** `identity.sessions_revoked.v1` carries at most 1000 sids per event. */
const REVOCATION_EVENT_CHUNK = 1000;

export interface CommandContext {
  idempotencyKey: string;
  requestId: string;
}

export const OWNER_INVITE_TTL_DAYS = 7;
const DAY_MS = 86_400_000;

/** AAD binds each ciphertext to its column and row, so values cannot be swapped between rows. */
export const billingEmailAad = (customerId: string) =>
  `umbrella.customers.billing_email:${customerId}`;
export const billingPhoneAad = (customerId: string) =>
  `umbrella.customers.billing_phone:${customerId}`;

function toOrganizationDto(r: repo.OrganizationRow): OrganizationDto {
  return {
    organizationId: r.organization_id,
    customerId: r.customer_id,
    legalEntityId: r.legal_entity_id,
    parentOrganizationId: r.parent_organization_id,
    orgKey: r.org_key,
    displayName: r.display_name,
    timezone: r.timezone,
    status: r.status,
    version: Number(r.version),
    statusReasonCode: r.status_reason_code,
    statusChangedAt: r.status_changed_at ? r.status_changed_at.toISOString() : null,
    createdAt: r.created_at.toISOString(),
  };
}

/**
 * 1-form onboarding. Encryption and hashing (which may call a Vault/KMS) run BEFORE the transaction,
 * so no lock or transaction is ever held across key-service I/O (CLAUDE.md §3).
 * The invite secret is returned once and stored only as SHA-256; the idempotency record keeps a
 * redacted body.
 */
export async function onboardOrganization(
  db: Kysely<Database>,
  secrets: ISecretProvider | undefined,
  actor: AdminPrincipal,
  input: OnboardInput,
  ctx: CommandContext,
): Promise<IdempotentResult<OnboardResult>> {
  if (!secrets) throw new AppError('DEPENDENCY_UNAVAILABLE', 'Field encryption is not configured');

  const customerId = randomUUID();
  const phone = input.customer.billingPhone;
  const [emailCipher, phoneCipher, billingEmailHash, billingPhoneHash, ownerEmailHash] =
    await Promise.all([
      encryptField(secrets, input.customer.billingEmail, billingEmailAad(customerId)),
      phone === undefined
        ? Promise.resolve(null)
        : encryptField(secrets, phone, billingPhoneAad(customerId)),
      lookupHash(secrets, 'email', input.customer.billingEmail),
      phone === undefined ? Promise.resolve(null) : lookupHash(secrets, 'phone', phone),
      lookupHash(secrets, 'email', input.owner.email),
    ]);
  const inviteToken = randomToken(32);

  // Fingerprint never contains raw PII: contact fields are replaced by their keyed lookup hashes.
  const fingerprint = requestFingerprint({
    op: 'organization.onboard',
    input: {
      ...input,
      customer: {
        ...input.customer,
        billingEmail: billingEmailHash.toString('hex'),
        billingPhone: billingPhoneHash?.toString('hex') ?? null,
      },
      owner: { email: ownerEmailHash.toString('hex') },
    },
  });

  return runIdempotent(
    db,
    {
      organizationId: null,
      scope: `admin:${actor.adminId}:organization.onboard`,
      key: ctx.idempotencyKey,
      fingerprint,
    },
    async (trx) => {
      await repo.insertCustomer(trx, {
        customer_id: customerId,
        customer_key: input.customer.customerKey,
        display_name: input.customer.displayName,
        billing_email_ciphertext: emailCipher,
        billing_phone_ciphertext: phoneCipher,
        billing_country: input.customer.billingCountry,
        status: 'active',
      });
      const legalEntityId = await repo.insertLegalEntity(trx, {
        customer_id: customerId,
        legal_name: input.legalEntity.legalName,
        jurisdiction: input.legalEntity.jurisdiction,
      });
      const org = await repo.insertOrganization(trx, {
        organization_id: randomUUID(),
        customer_id: customerId,
        legal_entity_id: legalEntityId,
        org_key: input.organization.orgKey,
        display_name: input.organization.displayName,
        timezone: input.organization.timezone,
        status: 'active',
      });
      const branchId = await repo.insertBranch(trx, {
        organization_id: org.organization_id,
        branch_key: input.branch.branchKey,
        display_name: input.branch.displayName,
      });
      const invite = await repo.insertInvite(trx, {
        organization_id: org.organization_id,
        intended_email_lookup_hash: ownerEmailHash,
        grants_owner: true,
        token_hash: sha256(inviteToken),
        created_by: actor.identityId,
        expires_at: new Date(org.created_at.getTime() + OWNER_INVITE_TTL_DAYS * DAY_MS),
      });
      const subs = await createSubscriptionsInTx(
        trx,
        actor,
        org.organization_id,
        input.subscriptions,
        ctx.requestId,
      );

      await appendAudit(trx, [
        {
          actorKind: 'platform_admin',
          actorIdentityId: actor.identityId,
          actionKey: 'organization.onboarded',
          targetType: 'organization',
          targetId: org.organization_id,
          organizationId: org.organization_id,
          productId: null,
          requestId: ctx.requestId,
          metadata: { customerId, subscriptionCount: subs.length },
        },
        {
          actorKind: 'platform_admin',
          actorIdentityId: actor.identityId,
          actionKey: 'invite.created',
          targetType: 'invite',
          targetId: invite.invite_id,
          organizationId: org.organization_id,
          productId: null,
          requestId: ctx.requestId,
          metadata: { grantsOwner: true },
        },
      ]);
      await appendOutbox(trx, {
        aggregateType: 'organization',
        aggregateId: org.organization_id,
        aggregateVersion: 1,
        eventType: EVENT_TYPES.organizationOnboarded,
        payload: organizationOnboardedV1.parse({
          organizationId: org.organization_id,
          customerId,
          productKeys: subs.map((s) => s.product_key),
          onboardedAt: org.created_at.toISOString(),
        }),
      });

      const body: OnboardResult = {
        organizationId: org.organization_id,
        customerId,
        legalEntityId,
        branchId,
        ownerInvite: {
          inviteId: invite.invite_id,
          expiresAt: invite.expires_at.toISOString(),
          token: inviteToken,
        },
        subscriptions: subs.map((s) => toSubscriptionDto(s, s.product_key)),
      };
      return {
        status: 201,
        body,
        stored: { ...body, ownerInvite: { ...body.ownerInvite, token: null } },
      };
    },
  );
}

export async function listOrganizations(
  db: Kysely<Database>,
  query: { limit: number; cursor?: string | undefined },
): Promise<Page<OrganizationDto>> {
  const rows = await repo.listOrganizations(db, query.limit, parseCursor(query.cursor));
  return toPage(rows, query.limit, (r) => r.organization_id, toOrganizationDto);
}

export async function getOrganization(db: Kysely<Database>, organizationId: string) {
  const [org, subs] = await Promise.all([
    repo.findOrganization(db, organizationId),
    listOrgSubscriptions(db, organizationId),
  ]);
  if (!org) throw new AppError('NOT_FOUND', 'Organization not found');
  return {
    ...toOrganizationDto(org),
    customerDisplayName: org.customer_display_name,
    subscriptions: subs.map((s) => toSubscriptionDto(s, s.product_key)),
  };
}

/**
 * Suspends or reactivates an organization (plan C5/B6). Suspension revokes every organization
 * session in the same transaction (one indexed UPDATE; no network I/O), with durable
 * `identity.sessions_revoked.v1` outbox records, so a crash after commit cannot leave a session
 * alive. Reads, writes and sign-in are refused from the next request (leases carry `org_active`).
 */
export async function changeOrganizationStatus(
  db: Kysely<Database>,
  revocations: RevocationSink | undefined,
  actor: AdminPrincipal,
  organizationId: string,
  input: ChangeOrganizationStatusInput,
  ctx: CommandContext & { log?: { warn: (obj: object, msg: string) => void } },
): Promise<IdempotentResult<OrganizationDto>> {
  let revoked: string[] = [];
  const result = await runIdempotent(
    db,
    {
      organizationId,
      scope: `admin:${actor.adminId}:organization.status`,
      key: ctx.idempotencyKey,
      fingerprint: requestFingerprint({ op: 'organization.status', organizationId, input }),
    },
    async (trx) => {
      const current = await repo.lockOrganization(trx, organizationId);
      if (!current) throw new AppError('NOT_FOUND', 'Organization not found');
      if (Number(current.version) !== input.expectedVersion) {
        throw new AppError('VERSION_CONFLICT', 'Organization was changed by someone else', {
          details: { currentVersion: Number(current.version), currentStatus: current.status },
        });
      }
      const allowed =
        (current.status === 'active' && input.status === 'suspended') ||
        (current.status === 'suspended' && input.status === 'active');
      if (!allowed) {
        throw new AppError('INVALID_TRANSITION', 'Organization status change is not allowed', {
          details: { from: current.status, to: input.status },
        });
      }
      const row = await repo.updateOrganizationStatus(
        trx,
        organizationId,
        current.version,
        input.status,
        input.reasonCode,
      );
      if (!row) throw new AppError('VERSION_CONFLICT', 'Organization was changed by someone else');
      if (input.status === 'suspended') {
        revoked = await repo.revokeOrganizationSessions(trx, organizationId);
        for (let i = 0; i < revoked.length; i += REVOCATION_EVENT_CHUNK) {
          const sids = revoked.slice(i, i + REVOCATION_EVENT_CHUNK);
          await appendOutbox(trx, {
            aggregateType: 'organization_sessions',
            aggregateId: organizationId,
            aggregateVersion: `${row.version}${String(i / REVOCATION_EVENT_CHUNK).padStart(6, '0')}`,
            eventType: EVENT_TYPES.sessionsRevoked,
            payload: sessionsRevokedV1.parse({
              sessionKind: 'customer',
              sids,
              reason: 'organization_suspended',
              revokedAt: new Date().toISOString(),
            }),
          });
        }
      }
      await appendAudit(trx, {
        actorKind: 'platform_admin',
        actorIdentityId: actor.identityId,
        actionKey:
          input.status === 'suspended' ? 'organization.suspended' : 'organization.reactivated',
        targetType: 'organization',
        targetId: organizationId,
        organizationId,
        productId: null,
        requestId: ctx.requestId,
        reasonCode: input.reasonCode,
        metadata: {
          from: current.status,
          to: row.status,
          version: Number(row.version),
          revokedSessions: revoked.length,
        },
      });
      await appendOutbox(trx, {
        aggregateType: 'organization',
        aggregateId: organizationId,
        aggregateVersion: row.version,
        eventType: EVENT_TYPES.organizationStatusChanged,
        payload: organizationStatusChangedV1.parse({
          organizationId,
          fromStatus: current.status,
          toStatus: row.status,
          version: Number(row.version),
          changedAt: (row.status_changed_at ?? new Date()).toISOString(),
        }),
      });
      return { status: 200, body: toOrganizationDto(row) };
    },
  );
  // After commit only: never hold the transaction across Valkey I/O (CLAUDE.md §3).
  if (revoked.length > 0 && revocations) {
    try {
      await revocations.revoke(revoked);
    } catch (err) {
      ctx.log?.warn(
        { err, count: revoked.length },
        'direct revocation failed; relay will apply it',
      );
    }
  }
  return result;
}
