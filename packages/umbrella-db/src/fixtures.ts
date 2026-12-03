import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';

/** Synthetic fixtures inserted through the admin connection (superuser bypasses RLS). No real data. */
const h32 = (s: string) => createHash('sha256').update(s).digest();
const slug = (p: string) => `${p}-${randomBytes(4).toString('hex')}`;

function first<T>(rows: readonly T[]): T {
  const row = rows[0];
  if (row === undefined) throw new Error('fixture insert returned no row');
  return row;
}

export interface OrgFixture {
  customerId: string;
  legalEntityId: string;
  organizationId: string;
  branchId: string;
}

export async function createIdentity(admin: pg.Client): Promise<string> {
  const { rows } = await admin.query<{ identity_id: string }>(
    `insert into identity.identities (issuer_subject) values ($1) returning identity_id`,
    [randomBytes(16).toString('hex')],
  );
  return first(rows).identity_id;
}

export async function createPlatformAdmin(
  admin: pg.Client,
  role: 'super_admin' | 'billing_ops' | 'support_ops' | 'auditor',
): Promise<{ identityId: string; adminId: string; sid: string; issuerSubject: string }> {
  const issuerSubject = randomBytes(16).toString('hex');
  const id = await admin.query<{ identity_id: string }>(
    `insert into identity.identities (issuer_subject, mfa_level) values ($1, 2) returning identity_id`,
    [issuerSubject],
  );
  const identityId = first(id.rows).identity_id;
  const a = await admin.query<{ admin_id: string }>(
    `insert into identity.platform_admins (identity_id, admin_role, mfa_secret_ciphertext) values ($1, $2, $3) returning admin_id`,
    [identityId, role, randomBytes(32)],
  );
  const adminId = first(a.rows).admin_id;
  const s = await admin.query<{ sid: string }>(
    `insert into identity.platform_admin_sessions (admin_id, token_family_id, mfa_verified_at, expires_at)
     values ($1, $2, now(), now() + interval '8 hours') returning sid`,
    [adminId, randomUUID()],
  );
  return { identityId, adminId, sid: first(s.rows).sid, issuerSubject };
}

export async function createProduct(
  admin: pg.Client,
  key = slug('prod'),
): Promise<{ productId: string; productKey: string; planId: string }> {
  const p = await admin.query<{ product_id: string }>(
    `insert into umbrella.products (product_key, display_name, integration_mode, status, manifest_url)
     values ($1, $2, 'first_party', 'active', 'https://example.test/manifest.json') returning product_id`,
    [key, `Product ${key}`],
  );
  const productId = first(p.rows).product_id;
  const plan = await admin.query<{ plan_id: string }>(
    `insert into umbrella.product_plans (product_id, plan_key, display_name, price_minor, billing_interval, quotas_json)
     values ($1, 'standard', 'Standard', 99900, 'month', '{"api_calls": 100}') returning plan_id`,
    [productId],
  );
  return { productId, productKey: key, planId: first(plan.rows).plan_id };
}

export async function createOrg(admin: pg.Client): Promise<OrgFixture> {
  const c = await admin.query<{ customer_id: string }>(
    `insert into umbrella.customers (customer_key, display_name, billing_email_ciphertext) values ($1, 'Test Customer', $2) returning customer_id`,
    [slug('cust'), randomBytes(40)],
  );
  const customerId = first(c.rows).customer_id;
  const le = await admin.query<{ legal_entity_id: string }>(
    `insert into umbrella.legal_entities (customer_id, legal_name) values ($1, 'Test Legal Pvt Ltd') returning legal_entity_id`,
    [customerId],
  );
  const legalEntityId = first(le.rows).legal_entity_id;
  const o = await admin.query<{ organization_id: string }>(
    `insert into umbrella.organizations (customer_id, legal_entity_id, org_key, display_name, status)
     values ($1, $2, $3, 'Test Org', 'active') returning organization_id`,
    [customerId, legalEntityId, slug('org')],
  );
  const organizationId = first(o.rows).organization_id;
  const b = await admin.query<{ branch_id: string }>(
    `insert into umbrella.branches (organization_id, branch_key, display_name) values ($1, 'main', 'Main') returning branch_id`,
    [organizationId],
  );
  return { customerId, legalEntityId, organizationId, branchId: first(b.rows).branch_id };
}

export async function createMembership(
  admin: pg.Client,
  organizationId: string,
  identityId: string,
  owner = true,
): Promise<string> {
  const m = await admin.query<{ membership_id: string }>(
    `insert into umbrella.organization_memberships (organization_id, identity_id, status, is_owner)
     values ($1, $2, 'active', $3) returning membership_id`,
    [organizationId, identityId, owner],
  );
  return first(m.rows).membership_id;
}

export async function createSubscription(
  admin: pg.Client,
  organizationId: string,
  product: { productId: string; planId: string },
  state = 'active',
): Promise<string> {
  const s = await admin.query<{ subscription_id: string }>(
    `insert into umbrella.subscriptions (organization_id, product_id, plan_id, state, state_reason_code, state_reason_category, trial_ends_at)
     values ($1, $2, $3, $4, 'INITIAL', 'commercial', now() + interval '14 days') returning subscription_id`,
    [organizationId, product.productId, product.planId, state],
  );
  return first(s.rows).subscription_id;
}

/** One row in each of the 15 RLS tables for an organization. */
export async function seedEveryTenantTable(
  admin: pg.Client,
  org: OrgFixture,
  product: { productId: string; planId: string; agreementId: string },
): Promise<void> {
  const identityId = await createIdentity(admin);
  const operator = await createIdentity(admin);
  const membershipId = await createMembership(admin, org.organizationId, identityId);
  const r = await admin.query<{ role_id: string }>(
    `insert into umbrella.roles (organization_id, product_id, role_key, display_name) values ($1, $2, 'admin', 'Admin') returning role_id`,
    [org.organizationId, product.productId],
  );
  const roleId = first(r.rows).role_id;
  await admin.query(
    `insert into umbrella.permissions (permission_key, description) values ('test.read', 'Test') on conflict do nothing`,
  );
  await admin.query(
    `insert into umbrella.role_permissions (organization_id, product_id, role_id, permission_key) values ($1, $2, $3, 'test.read')`,
    [org.organizationId, product.productId, roleId],
  );
  await admin.query(
    `insert into umbrella.membership_roles (organization_id, product_id, membership_id, role_id, branch_id) values ($1, $2, $3, $4, $5)`,
    [org.organizationId, product.productId, membershipId, roleId, org.branchId],
  );
  await admin.query(
    `insert into umbrella.invites (organization_id, token_hash, created_by, expires_at) values ($1, $2, $3, now() + interval '7 days')`,
    [org.organizationId, h32(randomUUID()), identityId],
  );
  const subscriptionId = await createSubscription(admin, org.organizationId, product);
  await admin.query(
    `insert into umbrella.organization_quota_counters (organization_id, product_id, quota_key, used) values ($1, $2, 'api_calls', 1)`,
    [org.organizationId, product.productId],
  );
  await admin.query(
    `insert into umbrella.subscription_history (organization_id, product_id, subscription_id, to_state, to_version, actor_kind, reason_code, reason_category)
     values ($1, $2, $3, 'active', 1, 'system', 'INITIAL', 'system')`,
    [org.organizationId, product.productId, subscriptionId],
  );
  await admin.query(
    `insert into umbrella.agreement_acceptances (organization_id, product_id, agreement_id, accepted_by, accepted_as, accepted_sha256) values ($1, $2, $3, $4, 'owner', $5)`,
    [org.organizationId, product.productId, product.agreementId, identityId, h32('body')],
  );
  await admin.query(
    `insert into umbrella.support_grants (organization_id, product_id, requested_by, operator_identity_id, ticket_ref, reason, scopes, expires_at)
     values ($1, $2, $3, $3, 'T-1', 'investigate', array['read:config'], now() + interval '1 hour')`,
    [org.organizationId, product.productId, operator],
  );
  await admin.query(
    `insert into umbrella.telemetry_daily_rollups (rollup_date, product_id, organization_id, metric_key, metric_value) values (current_date, $1, $2, 'appointments_completed', 5)`,
    [product.productId, org.organizationId],
  );
  await admin.query(
    `insert into umbrella.audit_events (actor_kind, action_key, target_type, organization_id, request_id) values ('system', 'test.seeded', 'organization', $1, 'req_seed')`,
    [org.organizationId],
  );
  await admin.query(
    `insert into umbrella.idempotency_records (organization_id, scope_key, idempotency_key, request_sha256, expires_at) values ($1, 'test', $2, $3, now() + interval '1 day')`,
    [org.organizationId, randomBytes(12).toString('hex'), h32('req')],
  );
}

export async function createPublishedAgreement(
  admin: pg.Client,
  productId: string,
): Promise<string> {
  const id = await createIdentity(admin);
  const a = await admin.query<{ agreement_id: string }>(
    `insert into umbrella.product_agreements (product_id, agreement_key, version, status, immutable_object_key, body_sha256, published_at, created_by)
     values ($1, 'terms', 1, 'published', 'agreements/terms/v1.pdf', $2, now(), $3) returning agreement_id`,
    [productId, h32('terms-v1'), id],
  );
  await admin.query(
    `insert into umbrella.telemetry_metric_catalog (product_id, metric_key, description, unit) values ($1, 'appointments_completed', 'Completed appointments', 'count') on conflict do nothing`,
    [productId],
  );
  return first(a.rows).agreement_id;
}
