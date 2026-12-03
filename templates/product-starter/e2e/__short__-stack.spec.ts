import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { productPeerIssuer } from '@suntek/contracts';
import { LocalEs256Signer } from '@suntek/key-signer';
import { connectRedis, type Redis } from '@suntek/redis-kit';
import { ASSERTION_HEADER, mintAssertion } from '@suntek/service-assertion';
import { UmbrellaStub } from '../apps/__short__-api/tests/support/umbrella-stub.js';

/**
 * The __SHORT__ plane end to end, as deployed: the __short__-api and __short__-worker images, PostgreSQL 18 (__short___db) and
 * Valkey with production ACLs. An Umbrella branch event flows through the stream into the worker's
 * projection and is served by the API to a member with a gateway assertion; Umbrella's internal API
 * is the assertion-verifying contract stub.
 */
const env = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is required (scripts/ci/stack-env.sh)`);
  return v;
};
const pem = (name: string) => env(name).replace(/\\n/g, '\n');

let stub: UmbrellaStub;
let gateway: LocalEs256Signer;
let events: Redis;
const org = randomUUID();
const member = { sid: randomUUID(), membershipId: randomUUID() };

test.beforeAll(async () => {
  gateway = await LocalEs256Signer.fromPkcs8Pem('e2e-gw', pem('E2E_GATEWAY_KEY_PEM'));
  stub = new UmbrellaStub({
    productKey: '__PRODUCT_KEY__',
    peerIssuer: productPeerIssuer('__PRODUCT_KEY__'),
    peerJwks: JSON.parse(env('E2E_PEER_JWKS_JSON')) as { keys: Record<string, unknown>[] },
    leaseSigner: await LocalEs256Signer.fromPkcs8Pem('e2e-lease', pem('E2E_LEASE_KEY_PEM')),
    leaseIssuer: 'urn:suntek:umbrella',
  });
  stub.access.set(`${org}:${member.sid}`, {
    organizationId: org,
    membershipId: member.membershipId,
    membershipVersion: 1,
    isOwner: true,
    isAdmin: false,
    catalogId: null,
    roles: [],
    permissions: [{ key: 'organization.read', branchIds: null }],
  });
  await stub.start(__STUB_PORT__);
  events = await connectRedis({ url: env('__SHORT___EVENTS_REDIS_URL'), name: '__short__-e2e-events' });
});

test.afterAll(async () => {
  events.disconnect();
  await stub.stop();
});

const assertion = (path: string) =>
  mintAssertion(gateway, {
    issuer: env('E2E_GATEWAY_ISSUER'),
    audience: '__PRODUCT_KEY__-api',
    subject: 'sub_e2e_member_0001',
    method: 'GET',
    path,
    body: undefined,
    sid: member.sid,
    organizationId: org,
    membershipVersion: 1,
  });

test('an Umbrella branch event reaches the member through the worker and the API', async ({
  request,
}) => {
  const branchId = randomUUID();
  await events.xadd(
    'stream:umbrella-events',
    '*',
    'event_id',
    randomUUID(),
    'type',
    'organization.branch_changed.v1',
    'payload',
    JSON.stringify({
      organizationId: org,
      branchId,
      branchKey: 'pune-hq',
      status: 'active',
      version: 1,
      changedAt: new Date().toISOString(),
    }),
  );
  await expect
    .poll(
      async () => {
        const res = await request.get('/v1/branches', {
          headers: { [ASSERTION_HEADER]: await assertion('/v1/branches') },
        });
        if (res.status() !== 200) return `HTTP ${String(res.status())}`;
        return ((await res.json()) as { items: { branchId: string; branchKey: string }[] }).items;
      },
      { timeout: 20_000, intervals: [250, 500, 1_000] },
    )
    .toEqual([{ branchId, branchKey: 'pune-hq', status: 'active' }]);

  const me = await request.get('/v1/me/access', {
    headers: { [ASSERTION_HEADER]: await assertion('/v1/me/access') },
  });
  expect(me.status()).toBe(200);
  expect(await me.json()).toMatchObject({
    isOwner: true,
    permissions: [{ key: 'organization.read', branchIds: null }],
  });
});

test('the deployed API refuses forged identity headers and replayed assertions', async ({
  request,
}) => {
  const forged = await request.get('/v1/branches', {
    headers: { 'x-auth-org-id': org, 'x-auth-sub': 'sub_e2e_member_0001' },
  });
  expect(forged.status()).toBe(401);
  const once = await assertion('/v1/me/access');
  expect(
    (await request.get('/v1/me/access', { headers: { [ASSERTION_HEADER]: once } })).status(),
  ).toBe(200);
  const replay = await request.get('/v1/me/access', { headers: { [ASSERTION_HEADER]: once } });
  expect(replay.status()).toBe(401);
  expect(await replay.json()).toMatchObject({ error: { details: { reason: 'replayed' } } });
});
