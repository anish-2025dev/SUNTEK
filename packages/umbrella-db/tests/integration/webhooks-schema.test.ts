import { randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOrg, createPlatformAdmin, createProduct } from '../../src/fixtures.js';
import { createTestDatabase, type TestDatabase } from '../../src/testing.js';

let t: TestDatabase;
let admin: pg.Client;
let productId: string;
let creator: string;

beforeAll(async () => {
  t = await createTestDatabase();
  admin = await t.admin();
  productId = (await createProduct(admin)).productId;
  creator = (await createPlatformAdmin(admin, 'super_admin')).identityId;
});
afterAll(async () => {
  await admin.end();
  await t.drop();
});

async function endpoint(url = 'https://hooks.example.test/suntek', orgId: string | null = null) {
  const r = await admin.query<{ endpoint_id: string }>(
    `insert into umbrella.webhook_endpoints (product_id, organization_id, url, event_types, secret_ciphertext, created_by)
     values ($1, $2, $3, '{subscription.state_changed.v1}', $4, $5) returning endpoint_id`,
    [productId, orgId, url, randomBytes(48), creator],
  );
  return r.rows[0]?.endpoint_id ?? '';
}

async function code(fn: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await fn();
    return undefined;
  } catch (err) {
    return (err as { code?: string }).code;
  }
}

describe('webhook schema (migration 0008)', () => {
  it('accepts only https URLs without credentials or fragments', async () => {
    expect(await endpoint()).toMatch(/^[0-9a-f-]{36}$/);
    for (const bad of [
      'http://hooks.example.test/x',
      'https://user:pw@hooks.example.test/',
      'https://h.test/#frag',
      'ftp://h.test',
    ]) {
      expect(await code(() => endpoint(bad))).toBe('23514');
    }
  });

  it('keeps one delivery per (endpoint, event) and uses uuidv7 keys', async () => {
    const e = await endpoint();
    const eventId = randomUUID();
    const insert = () =>
      admin.query(
        `insert into umbrella.webhook_deliveries (endpoint_id, event_id, event_type, payload) values ($1, $2, 'subscription.state_changed.v1', '{}')`,
        [e, eventId],
      );
    await insert();
    expect(await code(insert)).toBe('23505');
    const r = await admin.query<{ v: number }>(
      `select uuid_extract_version(delivery_id) as v from umbrella.webhook_deliveries where endpoint_id = $1`,
      [e],
    );
    expect(r.rows[0]?.v).toBe(7);
  });

  it('enforces lease and delivered invariants, and paired previous-secret columns', async () => {
    const e = await endpoint();
    expect(
      await code(() =>
        admin.query(
          `insert into umbrella.webhook_deliveries (endpoint_id, event_id, event_type, payload, status) values ($1, $2, 'a.b.c', '{}', 'leased')`,
          [e, randomUUID()],
        ),
      ),
    ).toBe('23514');
    expect(
      await code(() =>
        admin.query(
          `insert into umbrella.webhook_deliveries (endpoint_id, event_id, event_type, payload, status) values ($1, $2, 'a.b.c', '{}', 'delivered')`,
          [e, randomUUID()],
        ),
      ),
    ).toBe('23514');
    expect(
      await code(() =>
        admin.query(
          `update umbrella.webhook_endpoints set previous_secret_ciphertext = $2 where endpoint_id = $1`,
          [e, randomBytes(10)],
        ),
      ),
    ).toBe('23514');
  });

  it('denies the tenant role and scopes the worker role to delivery bookkeeping', async () => {
    const org = await createOrg(admin);
    await endpoint('https://hooks.example.test/org', org.organizationId);
    const tenant = t.pool('umbrella_tenant_svc', 1);
    expect(await code(() => tenant.query('select 1 from umbrella.webhook_endpoints'))).toBe(
      '42501',
    );
    expect(await code(() => tenant.query('select 1 from umbrella.webhook_deliveries'))).toBe(
      '42501',
    );
    const worker = t.pool('umbrella_worker_svc', 1);
    const seen = await worker.query('select endpoint_id from umbrella.webhook_endpoints');
    expect(seen.rowCount).toBeGreaterThan(0);
    expect(
      await code(() => worker.query(`update umbrella.webhook_endpoints set status = 'disabled'`)),
    ).toBe('42501');
    expect(await code(() => worker.query('delete from umbrella.webhook_deliveries'))).toBe('42501');
  });
});
