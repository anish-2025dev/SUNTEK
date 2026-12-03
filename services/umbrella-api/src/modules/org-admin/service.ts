import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import type { Kysely, Transaction } from 'kysely';
import {
  AppError,
  branchChangedV1,
  EVENT_TYPES,
  memberChangedV1,
  sessionsRevokedV1,
  type Page,
} from '@suntek/contracts';
import {
  decryptField,
  encryptField,
  lookupHash,
  normalizePhoneE164,
  type ISecretProvider,
} from '@suntek/crypto-kit';
import { withTenant } from '@suntek/tenant-db';
import { appendAudit, appendOutbox, fieldAad, type Database } from '@suntek/umbrella-db';
import { requireAdminWithMfa, type MemberPrincipal } from '../../http/member-auth.js';
import {
  requestFingerprint,
  runIdempotent,
  type IdempotentResult,
} from '../../http/idempotency.js';
import { parseCursor, toPage } from '../../http/pagination.js';
import { ensureSystemRoles } from '../access/materialize.js';
import type { RevocationSink } from '../organizations/service.js';
import * as repo from './repository.js';
import type {
  BranchDto,
  CreateBranchInput,
  GrantDto,
  GrantRoleInput,
  MemberDetailDto,
  MemberDto,
  OrgProductListDto,
  ProvisionPhoneMemberInput,
  RevokeRoleInput,
  RoleDto,
  SignInSettingsDto,
  UpdateBranchInput,
  UpdateMemberInput,
} from './schemas.js';

type Trx = Transaction<Database>;

export interface OrgAdminDeps {
  tenant: Kysely<Database>;
  control: Kysely<Database>;
  /** Absent → routes that encrypt or decrypt contact data fail closed with 503. */
  secrets: ISecretProvider | undefined;
  revocations: RevocationSink | undefined;
}

export interface CommandContext {
  idempotencyKey: string;
  requestId: string;
  log: FastifyBaseLogger;
}

const REVOCATION_EVENT_CHUNK = 1000;

function needSecrets(deps: OrgAdminDeps): ISecretProvider {
  if (!deps.secrets) {
    throw new AppError('DEPENDENCY_UNAVAILABLE', 'Field encryption is not configured');
  }
  return deps.secrets;
}

function tenantScope(m: MemberPrincipal, op: string, key: string, parts: unknown) {
  return {
    organizationId: m.organizationId,
    scope: `member:${m.membershipId}:${op}`,
    key,
    fingerprint: requestFingerprint({ op, parts }),
    tenantContext: true,
  };
}

// ---- masking -----------------------------------------------------------------------------------

/** `+919876543210` → `+91••••••3210`. */
export function maskPhone(e164: string): string {
  if (e164.length <= 7) return '•'.repeat(e164.length);
  return `${e164.slice(0, 3)}${'•'.repeat(e164.length - 7)}${e164.slice(-4)}`;
}

/** `asha@example.com` → `a•••@example.com`. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at < 1) return '•••';
  return `${email.slice(0, 1)}•••${email.slice(at)}`;
}

// ---- employee sign-in code ----------------------------------------------------------------------

/** No look-alike characters (0/O, 1/I); 32 symbols, so a random byte maps without bias. */
const LOGIN_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function newLoginCode(bytes: Buffer = randomBytes(8)): string {
  return Array.from(bytes, (b) => LOGIN_CODE_ALPHABET[b % 32]).join('');
}

export async function getSignInSettings(
  tenant: Kysely<Database>,
  m: MemberPrincipal,
): Promise<SignInSettingsDto> {
  requireAdminWithMfa(m);
  const row = await withTenant(tenant, m.organizationId, (trx) =>
    trx
      .selectFrom('umbrella.organizations')
      .select('login_code')
      .where('organization_id', '=', m.organizationId)
      .executeTakeFirst(),
  );
  return { loginCode: row?.login_code ?? null };
}

/** Creates or replaces the company code; the previous code stops working immediately. */
export async function rotateLoginCode(
  deps: OrgAdminDeps,
  m: MemberPrincipal,
  ctx: CommandContext,
): Promise<IdempotentResult<SignInSettingsDto>> {
  requireAdminWithMfa(m);
  try {
    return await runIdempotent(
      deps.tenant,
      tenantScope(m, 'org.login_code', ctx.idempotencyKey, null),
      async (trx) => {
        const loginCode = newLoginCode();
        const r = await trx
          .updateTable('umbrella.organizations')
          .set({ login_code: loginCode })
          .where('organization_id', '=', m.organizationId)
          .executeTakeFirst();
        if (Number(r.numUpdatedRows) !== 1)
          throw new AppError('NOT_FOUND', 'Organization not found');
        await appendAudit(trx, {
          actorKind: 'member',
          actorIdentityId: m.identityId,
          actionKey: 'organization.login_code_rotated',
          targetType: 'organization',
          targetId: m.organizationId,
          organizationId: m.organizationId,
          productId: null,
          requestId: ctx.requestId,
          metadata: {},
        });
        return { status: 200, body: { loginCode } };
      },
    );
  } catch (err) {
    // A collision with another organization's code (about 1 in 10^12): the caller simply retries.
    if ((err as { code?: unknown }).code === '23505') {
      throw new AppError('CONFLICT', 'Please try again', { retryable: true });
    }
    throw err;
  }
}

// ---- branches ----------------------------------------------------------------------------------

function toBranchDto(r: repo.BranchRow): BranchDto {
  return {
    branchId: r.branch_id,
    branchKey: r.branch_key,
    displayName: r.display_name,
    status: r.status,
    version: Number(r.version),
    createdAt: r.created_at.toISOString(),
  };
}

async function branchEvent(trx: Trx, r: repo.BranchRow) {
  await appendOutbox(trx, {
    aggregateType: 'branch',
    aggregateId: r.branch_id,
    aggregateVersion: r.version,
    eventType: EVENT_TYPES.branchChanged,
    payload: branchChangedV1.parse({
      organizationId: r.organization_id,
      branchId: r.branch_id,
      branchKey: r.branch_key,
      status: r.status,
      version: Number(r.version),
      changedAt: (r.updated_at ?? r.created_at).toISOString(),
    }),
  });
}

/** Any active member may list branch names (they appear across products). Keyset by creation. */
export async function listBranches(
  tenant: Kysely<Database>,
  m: MemberPrincipal,
  query: { limit: number; cursor?: string | undefined },
): Promise<Page<BranchDto>> {
  const rows = await withTenant(tenant, m.organizationId, (trx) =>
    repo.listBranches(trx, m.organizationId, query.limit, parseCursor(query.cursor)),
  );
  return toPage(rows, query.limit, (r) => r.branch_id, toBranchDto);
}

export async function createBranch(
  deps: OrgAdminDeps,
  m: MemberPrincipal,
  input: CreateBranchInput,
  ctx: CommandContext,
): Promise<IdempotentResult<BranchDto>> {
  requireAdminWithMfa(m);
  return runIdempotent(
    deps.tenant,
    tenantScope(m, 'branch.create', ctx.idempotencyKey, input),
    async (trx) => {
      const row = await repo.insertBranch(trx, { organizationId: m.organizationId, ...input });
      if (!row) throw new AppError('CONFLICT', 'A branch with this key already exists');
      await appendAudit(trx, {
        actorKind: 'member',
        actorIdentityId: m.identityId,
        actionKey: 'branch.created',
        targetType: 'branch',
        targetId: row.branch_id,
        organizationId: m.organizationId,
        productId: null,
        requestId: ctx.requestId,
        metadata: { branchKey: row.branch_key },
      });
      await branchEvent(trx, row);
      return { status: 201, body: toBranchDto(row) };
    },
  );
}

const BRANCH_TRANSITIONS: Record<string, readonly string[]> = {
  active: ['inactive', 'closed'],
  inactive: ['active', 'closed'],
  closed: [],
};

export async function updateBranch(
  deps: OrgAdminDeps,
  m: MemberPrincipal,
  branchId: string,
  input: UpdateBranchInput,
  ctx: CommandContext,
): Promise<IdempotentResult<BranchDto>> {
  requireAdminWithMfa(m);
  return runIdempotent(
    deps.tenant,
    tenantScope(m, 'branch.update', ctx.idempotencyKey, { branchId, input }),
    async (trx) => {
      const current = await repo.findBranch(trx, m.organizationId, branchId, true);
      if (!current) throw new AppError('NOT_FOUND', 'Branch not found');
      if (Number(current.version) !== input.expectedVersion) {
        throw new AppError('VERSION_CONFLICT', 'Branch was changed by someone else', {
          details: { currentVersion: Number(current.version) },
        });
      }
      if (input.status !== undefined && input.status !== current.status) {
        if (!BRANCH_TRANSITIONS[current.status]?.includes(input.status)) {
          throw new AppError(
            'INVALID_TRANSITION',
            `A ${current.status} branch cannot become ${input.status}`,
          );
        }
      }
      const set: { display_name?: string; status?: 'active' | 'inactive' | 'closed' } = {};
      if (input.displayName !== undefined) set.display_name = input.displayName;
      if (input.status !== undefined) set.status = input.status;
      const row = await repo.updateBranch(
        trx,
        m.organizationId,
        branchId,
        input.expectedVersion,
        set,
      );
      if (!row) throw new AppError('VERSION_CONFLICT', 'Branch was changed by someone else');
      await appendAudit(trx, {
        actorKind: 'member',
        actorIdentityId: m.identityId,
        actionKey: 'branch.updated',
        targetType: 'branch',
        targetId: branchId,
        organizationId: m.organizationId,
        productId: null,
        requestId: ctx.requestId,
        metadata: { from: current.status, to: row.status, version: Number(row.version) },
      });
      await branchEvent(trx, row);
      return { status: 200, body: toBranchDto(row) };
    },
  );
}

// ---- members -----------------------------------------------------------------------------------

async function toMemberDto(secrets: ISecretProvider, r: repo.MemberRow): Promise<MemberDto> {
  let contact: string | null = null;
  if (r.phone_ciphertext) {
    contact = maskPhone(
      await decryptField(secrets, r.phone_ciphertext, fieldAad.identityPhone(r.identity_id)),
    );
  } else if (r.email_ciphertext) {
    contact = maskEmail(
      await decryptField(secrets, r.email_ciphertext, fieldAad.identityEmail(r.identity_id)),
    );
  }
  const displayName = r.display_name_ciphertext
    ? await decryptField(
        secrets,
        r.display_name_ciphertext,
        fieldAad.memberDisplayName(r.membership_id),
      )
    : null;
  return {
    membershipId: r.membership_id,
    status: r.status,
    isOwner: r.is_owner,
    isAdmin: r.is_admin,
    membershipVersion: Number(r.membership_version),
    displayName,
    contact,
    phoneVerified: r.phone_verified,
    createdAt: r.created_at.toISOString(),
  };
}

export async function listMembers(
  deps: OrgAdminDeps,
  m: MemberPrincipal,
  query: { limit: number; cursor?: string | undefined },
): Promise<Page<MemberDto>> {
  requireAdminWithMfa(m);
  const secrets = needSecrets(deps);
  const rows = await withTenant(deps.tenant, m.organizationId, (trx) =>
    repo.listMembers(trx, m.organizationId, query.limit, parseCursor(query.cursor)),
  );
  const page = toPage(
    rows,
    query.limit,
    (r) => r.membership_id,
    (r) => r,
  );
  return {
    items: await Promise.all(page.items.map((r) => toMemberDto(secrets, r))),
    nextCursor: page.nextCursor,
  };
}

function toGrantDto(g: Awaited<ReturnType<typeof repo.listGrants>>[number]): GrantDto {
  return {
    membershipRoleId: g.membership_role_id,
    roleId: g.role_id,
    productKey: g.product_key,
    roleKey: g.role_key,
    displayName: g.display_name,
    branchId: g.branch_id,
    expiresAt: g.expires_at ? g.expires_at.toISOString() : null,
    retired: g.retired_at !== null,
  };
}

/** Idempotency records are stored unencrypted: replays carry no decrypted display name. */
function withStored(body: MemberDetailDto) {
  return { body, stored: { ...body, displayName: null } };
}

async function memberDetail(
  secrets: ISecretProvider,
  trx: Trx,
  organizationId: string,
  membershipId: string,
): Promise<MemberDetailDto> {
  const r = await repo.findMember(trx, organizationId, membershipId);
  if (!r) throw new AppError('NOT_FOUND', 'Member not found');
  const grants = await repo.listGrants(trx, organizationId, membershipId);
  return { ...(await toMemberDto(secrets, r)), grants: grants.map(toGrantDto) };
}

export async function getMember(
  deps: OrgAdminDeps,
  m: MemberPrincipal,
  membershipId: string,
): Promise<MemberDetailDto> {
  requireAdminWithMfa(m);
  const secrets = needSecrets(deps);
  return withTenant(deps.tenant, m.organizationId, (trx) =>
    memberDetail(secrets, trx, m.organizationId, membershipId),
  );
}

async function memberEvent(
  trx: Trx,
  organizationId: string,
  membershipId: string,
  change:
    'provisioned' | 'roles_changed' | 'admin_changed' | 'suspended' | 'reactivated' | 'removed',
  correlationId: string | null = null,
) {
  const row = await trx
    .selectFrom('umbrella.organization_memberships')
    .select(['status', 'membership_version'])
    .where('organization_id', '=', organizationId)
    .where('membership_id', '=', membershipId)
    .executeTakeFirstOrThrow();
  await appendOutbox(trx, {
    aggregateType: 'membership',
    aggregateId: membershipId,
    aggregateVersion: row.membership_version,
    eventType: EVENT_TYPES.memberChanged,
    payload: memberChangedV1.parse({
      organizationId,
      membershipId,
      change,
      status: row.status,
      membershipVersion: Number(row.membership_version),
      correlationId,
      changedAt: new Date().toISOString(),
    }),
  });
}

/**
 * Provisions a phone member (employee self-service, plan A5/A7) inside the caller's tenant
 * transaction: the identity is found or created by the phone's lookup hash; the membership starts
 * `invited` and becomes `active` at the member's first OTP sign-in (possession of the phone). An
 * existing membership is returned with `created: false` (nothing written).
 */
export async function provisionPhoneMemberTx(
  trx: Trx,
  secrets: ISecretProvider,
  v: {
    organizationId: string;
    phone: string;
    displayName: string | undefined;
    invitedBy: string | null;
    requestId: string;
    actorIdentityId: string | null;
    correlationId: string | null;
  },
): Promise<{ membershipId: string; created: boolean; status: string }> {
  let e164: string;
  let phoneHash: Buffer;
  try {
    e164 = normalizePhoneE164(v.phone);
    phoneHash = await lookupHash(secrets, 'phone', e164);
  } catch {
    throw new AppError('VALIDATION_ERROR', 'Invalid phone number');
  }
  const newId = randomUUID();
  const identityId = await repo.provisionPhoneIdentity(trx, {
    identityId: newId,
    subject: randomBytes(16).toString('hex'),
    phoneCt: await encryptField(secrets, e164, fieldAad.identityPhone(newId)),
    phoneHash,
  });
  const membershipId = randomUUID();
  const inserted = await repo.insertInvitedMember(
    trx,
    {
      organizationId: v.organizationId,
      identityId,
      invitedBy: v.invitedBy,
      displayNameCt: v.displayName
        ? await encryptField(secrets, v.displayName, fieldAad.memberDisplayName(membershipId))
        : null,
    },
    membershipId,
  );
  if (!inserted) {
    const existing = await repo.existingMembership(trx, v.organizationId, identityId);
    if (!existing) throw new AppError('CONFLICT', 'Concurrent update; retry the request');
    return { membershipId: existing.membership_id, created: false, status: existing.status };
  }
  await appendAudit(trx, {
    actorKind: v.actorIdentityId ? 'member' : 'system',
    actorIdentityId: v.actorIdentityId,
    actionKey: 'membership.provisioned',
    targetType: 'membership',
    targetId: membershipId,
    organizationId: v.organizationId,
    productId: null,
    requestId: v.requestId,
    metadata: { channel: 'phone', newIdentity: identityId === newId },
  });
  await memberEvent(trx, v.organizationId, membershipId, 'provisioned', v.correlationId);
  return { membershipId, created: true, status: 'invited' };
}

export async function provisionPhoneMember(
  deps: OrgAdminDeps,
  m: MemberPrincipal,
  input: ProvisionPhoneMemberInput,
  ctx: CommandContext,
): Promise<IdempotentResult<MemberDetailDto>> {
  requireAdminWithMfa(m);
  const secrets = needSecrets(deps);
  // The fingerprint hashes the phone; the idempotency record never stores it in clear text.
  return runIdempotent(
    deps.tenant,
    tenantScope(m, 'member.provision_phone', ctx.idempotencyKey, input),
    async (trx) => {
      const { membershipId, created, status } = await provisionPhoneMemberTx(trx, secrets, {
        organizationId: m.organizationId,
        phone: input.phone,
        displayName: input.displayName,
        invitedBy: m.identityId,
        requestId: ctx.requestId,
        actorIdentityId: m.identityId,
        correlationId: null,
      });
      if (!created) {
        throw new AppError('CONFLICT', 'This phone already belongs to a member', {
          details: { membershipId, status },
        });
      }
      return {
        status: 201,
        ...withStored(await memberDetail(secrets, trx, m.organizationId, membershipId)),
      };
    },
  );
}

/** Owners are managed by the operator; admins are managed by owners; nobody changes themselves. */
function assertCanManage(
  m: MemberPrincipal,
  target: { membership_id: string; is_owner: boolean; is_admin: boolean },
) {
  if (target.membership_id === m.membershipId) {
    throw new AppError('FORBIDDEN', 'You cannot change your own membership');
  }
  if (target.is_owner) {
    throw new AppError('FORBIDDEN', 'Owners are managed by Suntek support');
  }
  if (target.is_admin && !m.isOwner) {
    throw new AppError('FORBIDDEN', 'Only an owner can change an admin');
  }
}

function checkVersion(current: string | number, expected: number) {
  if (Number(current) !== expected) {
    throw new AppError('VERSION_CONFLICT', 'Member was changed by someone else', {
      details: { currentVersion: Number(current) },
    });
  }
}

const MEMBER_TRANSITIONS: Record<string, readonly string[]> = {
  invited: ['removed'],
  active: ['suspended', 'removed'],
  suspended: ['active', 'removed'],
  removed: [],
};

export async function updateMember(
  deps: OrgAdminDeps,
  m: MemberPrincipal,
  membershipId: string,
  input: UpdateMemberInput,
  ctx: CommandContext,
): Promise<IdempotentResult<MemberDetailDto>> {
  requireAdminWithMfa(m);
  const secrets = needSecrets(deps);
  let revoked: string[] = [];
  const result = await runIdempotent(
    deps.tenant,
    tenantScope(m, 'member.update', ctx.idempotencyKey, { membershipId, input }),
    async (trx) => {
      const target = await repo.lockMember(trx, m.organizationId, membershipId);
      if (!target) throw new AppError('NOT_FOUND', 'Member not found');
      if (input.status !== undefined || input.isAdmin !== undefined) assertCanManage(m, target);
      if (input.isAdmin !== undefined && !m.isOwner) {
        throw new AppError('FORBIDDEN', 'Only an owner can make or remove admins');
      }
      checkVersion(target.membership_version, input.expectedVersion);
      if (input.isAdmin === true && target.status !== 'active') {
        throw new AppError('CONFLICT', 'Only an active member can become an admin');
      }
      if (input.isAdmin === true && !target.has_password) {
        throw new AppError('CONFLICT', 'Admins need email and password sign-in first', {
          details: { reason: 'credentials_required' },
        });
      }
      if (input.status !== undefined && input.status !== target.status) {
        if (!MEMBER_TRANSITIONS[target.status]?.includes(input.status)) {
          throw new AppError(
            'INVALID_TRANSITION',
            `A ${target.status} member cannot become ${input.status}`,
          );
        }
      }
      const set: {
        status?: 'active' | 'suspended' | 'removed';
        is_admin?: boolean;
        display_name_ciphertext?: Buffer;
      } = {};
      if (input.status !== undefined) set.status = input.status;
      if (input.isAdmin !== undefined) set.is_admin = input.isAdmin;
      if (input.displayName !== undefined) {
        set.display_name_ciphertext = await encryptField(
          secrets,
          input.displayName,
          fieldAad.memberDisplayName(membershipId),
        );
      }
      // Removing or suspending also drops admin rights.
      if (input.status === 'removed' || input.status === 'suspended') set.is_admin = false;
      await trx
        .updateTable('umbrella.organization_memberships')
        .set(set)
        .where('organization_id', '=', m.organizationId)
        .where('membership_id', '=', membershipId)
        .execute();
      const changes: ('suspended' | 'reactivated' | 'removed' | 'admin_changed')[] = [];
      if (input.status !== undefined && input.status !== target.status) {
        changes.push(input.status === 'active' ? 'reactivated' : input.status);
        if (input.status !== 'active') {
          const reason = input.status === 'removed' ? 'membership_removed' : 'membership_suspended';
          revoked = await repo.revokeMemberSessions(trx, membershipId, reason);
          for (let i = 0; i < revoked.length; i += REVOCATION_EVENT_CHUNK) {
            await appendOutbox(trx, {
              aggregateType: 'membership',
              aggregateId: membershipId,
              aggregateVersion: target.membership_version,
              eventType: EVENT_TYPES.sessionsRevoked,
              payload: sessionsRevokedV1.parse({
                sessionKind: 'customer',
                sids: revoked.slice(i, i + REVOCATION_EVENT_CHUNK),
                reason,
                revokedAt: new Date().toISOString(),
              }),
            });
          }
        }
      }
      if (input.isAdmin !== undefined && input.isAdmin !== target.is_admin)
        changes.push('admin_changed');
      await appendAudit(trx, {
        actorKind: 'member',
        actorIdentityId: m.identityId,
        actionKey: 'membership.updated',
        targetType: 'membership',
        targetId: membershipId,
        organizationId: m.organizationId,
        productId: null,
        requestId: ctx.requestId,
        metadata: {
          fromStatus: target.status,
          toStatus: input.status ?? target.status,
          isAdmin: input.isAdmin ?? target.is_admin,
          displayNameChanged: input.displayName !== undefined,
          revokedSessions: revoked.length,
        },
      });
      for (const c of changes) await memberEvent(trx, m.organizationId, membershipId, c);
      return {
        status: 200,
        ...withStored(await memberDetail(secrets, trx, m.organizationId, membershipId)),
      };
    },
  );
  if (revoked.length > 0 && deps.revocations) {
    try {
      await deps.revocations.revoke(revoked);
    } catch (err) {
      // The outbox relay re-applies the revocation; the gateway catches up within one relay cycle.
      ctx.log.warn({ err, count: revoked.length }, 'revocation fast path failed');
    }
  }
  return result;
}

// ---- roles -------------------------------------------------------------------------------------

/** System roles of a subscribed product, materialized from the active access catalog on demand. */
export async function listRoleProducts(
  tenant: Kysely<Database>,
  m: MemberPrincipal,
): Promise<OrgProductListDto> {
  requireAdminWithMfa(m);
  const products = await withTenant(tenant, m.organizationId, (trx) =>
    repo.subscribedProducts(trx, m.organizationId),
  );
  return {
    items: products
      .filter((p) => p.active_access_catalog_id !== null)
      .map((p) => ({ productKey: p.product_key, displayName: p.display_name })),
  };
}

export async function listRoles(
  deps: OrgAdminDeps,
  m: MemberPrincipal,
  productKey: string,
): Promise<{ items: RoleDto[] }> {
  requireAdminWithMfa(m);
  const product = await withTenant(deps.tenant, m.organizationId, async (trx) =>
    (await repo.subscribedProducts(trx, m.organizationId)).find(
      (p) => p.product_key === productKey,
    ),
  );
  if (!product)
    throw new AppError('NOT_FOUND', 'This organization is not subscribed to the product');
  await ensureSystemRoles(deps.control, m.organizationId, product);
  const roles = await withTenant(deps.tenant, m.organizationId, (trx) =>
    repo.listRoles(trx, m.organizationId, product.product_id),
  );
  return {
    items: roles.map((r) => ({
      roleId: r.role_id,
      productKey,
      roleKey: r.role_key,
      displayName: r.display_name,
      mfaRequired: r.mfa_required,
      ownerOnly: r.owner_only,
    })),
  };
}

export async function grantRole(
  deps: OrgAdminDeps,
  m: MemberPrincipal,
  membershipId: string,
  input: GrantRoleInput,
  ctx: CommandContext,
): Promise<IdempotentResult<MemberDetailDto>> {
  requireAdminWithMfa(m);
  const secrets = needSecrets(deps);
  if (input.expiresAt !== null && Date.parse(input.expiresAt) <= Date.now()) {
    throw new AppError('VALIDATION_ERROR', 'The grant must expire in the future');
  }
  return runIdempotent(
    deps.tenant,
    tenantScope(m, 'member.grant_role', ctx.idempotencyKey, { membershipId, input }),
    async (trx) => {
      const target = await repo.lockMember(trx, m.organizationId, membershipId);
      if (!target) throw new AppError('NOT_FOUND', 'Member not found');
      if ((target.is_owner || target.is_admin) && !m.isOwner) {
        throw new AppError('FORBIDDEN', 'Only an owner can change the roles of owners and admins');
      }
      checkVersion(target.membership_version, input.expectedVersion);
      if (target.status === 'removed' || target.status === 'suspended') {
        throw new AppError('CONFLICT', `A ${target.status} member cannot receive roles`);
      }
      const role = await repo.findRole(trx, m.organizationId, input.roleId);
      if (!role) throw new AppError('NOT_FOUND', 'Role not found');
      if (role.retired_at !== null) throw new AppError('CONFLICT', 'This role has been retired');
      if (role.owner_only && !(target.is_owner && m.isOwner)) {
        throw new AppError('FORBIDDEN', 'This role can only be held by an owner');
      }
      // Roles that force a second factor need password sign-in: a phone-only member would be
      // locked out (S2 P0A-10).
      if (role.mfa_required && !target.has_password) {
        throw new AppError('CONFLICT', 'This role needs email and password sign-in first', {
          details: { reason: 'credentials_required' },
        });
      }
      const subscribed = await repo.subscribedProducts(trx, m.organizationId);
      if (!subscribed.some((p) => p.product_id === role.product_id)) {
        throw new AppError('CONFLICT', 'This organization is not subscribed to the product');
      }
      if (input.branchId !== null) {
        const b = await repo.findBranch(trx, m.organizationId, input.branchId);
        if (b?.status !== 'active') throw new AppError('NOT_FOUND', 'Active branch not found');
      }
      const inserted = await repo.insertGrant(trx, {
        organizationId: m.organizationId,
        productId: role.product_id,
        membershipId,
        roleId: role.role_id,
        branchId: input.branchId,
        grantedBy: m.identityId,
        expiresAt: input.expiresAt,
      });
      if (!inserted) throw new AppError('CONFLICT', 'The member already has this role here');
      await appendAudit(trx, {
        actorKind: 'member',
        actorIdentityId: m.identityId,
        actionKey: 'membership.role_granted',
        targetType: 'membership',
        targetId: membershipId,
        organizationId: m.organizationId,
        productId: role.product_id,
        requestId: ctx.requestId,
        metadata: {
          membershipRoleId: inserted.membership_role_id,
          roleKey: role.role_key,
          branchId: input.branchId,
          expiresAt: input.expiresAt,
        },
      });
      await memberEvent(trx, m.organizationId, membershipId, 'roles_changed');
      return {
        status: 201,
        ...withStored(await memberDetail(secrets, trx, m.organizationId, membershipId)),
      };
    },
  );
}

export async function revokeRole(
  deps: OrgAdminDeps,
  m: MemberPrincipal,
  params: { membershipId: string; membershipRoleId: string },
  input: RevokeRoleInput,
  ctx: CommandContext,
): Promise<IdempotentResult<MemberDetailDto>> {
  requireAdminWithMfa(m);
  const secrets = needSecrets(deps);
  return runIdempotent(
    deps.tenant,
    tenantScope(m, 'member.revoke_role', ctx.idempotencyKey, { params, input }),
    async (trx) => {
      const target = await repo.lockMember(trx, m.organizationId, params.membershipId);
      if (!target) throw new AppError('NOT_FOUND', 'Member not found');
      if ((target.is_owner || target.is_admin) && !m.isOwner) {
        throw new AppError('FORBIDDEN', 'Only an owner can change the roles of owners and admins');
      }
      checkVersion(target.membership_version, input.expectedVersion);
      const removed = await repo.deleteGrant(
        trx,
        m.organizationId,
        params.membershipId,
        params.membershipRoleId,
      );
      if (!removed) throw new AppError('NOT_FOUND', 'Role grant not found');
      await appendAudit(trx, {
        actorKind: 'member',
        actorIdentityId: m.identityId,
        actionKey: 'membership.role_revoked',
        targetType: 'membership',
        targetId: params.membershipId,
        organizationId: m.organizationId,
        productId: removed.product_id,
        requestId: ctx.requestId,
        metadata: {
          membershipRoleId: removed.membership_role_id,
          roleId: removed.role_id,
          branchId: removed.branch_id,
        },
      });
      await memberEvent(trx, m.organizationId, params.membershipId, 'roles_changed');
      return {
        status: 200,
        ...withStored(await memberDetail(secrets, trx, m.organizationId, params.membershipId)),
      };
    },
  );
}
