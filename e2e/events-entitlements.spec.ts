import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { verifyWebhook } from '@suntek/crypto-kit';
import { EntitlementGuard, HttpLeaseSource } from '@suntek/entitlement-guard';
import { JwtVerifier, LocalEs256Signer } from '@suntek/key-signer';
import { connectRedis, StreamTail, UMBRELLA_EVENTS_STREAM } from '@suntek/redis-kit';
import { totp, totpSecretOf } from './support/totp.js';
import { GATEWAY_URL, UMBRELLA_API_URL } from './urls.js';

/**
 * Sprint 3 acceptance (plan §5 E2E): an operator suspends a subscription through the gateway; the
 * outbox relay publishes it; a stub product runtime using @suntek/entitlement-guard refuses
 * mutations within one stream read; the webhook dispatcher delivers a signed event to a receiver.
 */
const env = process.env;
const EMAIL = env.E2E_EVENTS_ADMIN_EMAIL ?? '';
const PASSWORD = env.E2E_ADMIN_PASSWORD ?? '';
const TOTP_URI = env.E2E_EVENTS_TOTP_URI ?? '';
const PRODUCT = 'e2e-stub';
const WEB = { 'x-requested-with': 'suntek-web', origin: GATEWAY_URL };
const pem = (v: string | undefined) => (v ?? '').replace(/\\n/g, '\n');
const key = () => `e2e_${randomUUID().replaceAll('-', '')}`;

async function operatorToken(request: APIRequestContext, retry: number): Promise<string> {
  const login = await request.post('/v1/identity/operator/login', {
    headers: WEB,
    data: { email: EMAIL, password: PASSWORD },
  });
  expect(login.status()).toBe(200);
  const { challengeId } = (await login.json()) as { challengeId: string };
  const mfa = await request.post('/v1/identity/operator/mfa', {
    headers: WEB,
    data: { challengeId, code: totp(totpSecretOf(TOTP_URI), retry) },
  });
  expect(mfa.status()).toBe(200);
  return ((await mfa.json()) as { accessToken: string }).accessToken;
}

test.describe('events, entitlements and webhooks', () => {
  test.skip(
    !EMAIL || !TOTP_URI || !env.E2E_PEER_KEY_PEM || !env.E2E_WEBHOOK_CERT_PEM || !env.REDIS_URL,
    'Sprint 3 E2E stack not provisioned',
  );

  let receiver: Server;
  let receiverUrl = '';
  const received: { body: string; signature: string; type: string }[] = [];

  test.beforeAll(async () => {
    receiver = createServer(
      { key: pem(env.E2E_WEBHOOK_KEY_PEM), cert: pem(env.E2E_WEBHOOK_CERT_PEM) },
      (req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          received.push({
            body: Buffer.concat(chunks).toString(),
            signature: String(req.headers['x-suntek-signature'] ?? ''),
            type: String(req.headers['x-suntek-event-type'] ?? ''),
          });
          res.writeHead(204).end();
        });
      },
    );
    await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
    receiverUrl = `https://localhost:${String((receiver.address() as AddressInfo).port)}/suntek-hook`;
  });
  test.afterAll(() => {
    receiver.closeAllConnections();
    receiver.close();
  });

  test('suspension reaches the product guard within one stream read and a signed webhook', async ({
    playwright,
  }, testInfo) => {
    test.setTimeout(90_000);
    const request = await playwright.request.newContext({ baseURL: GATEWAY_URL });
    const token = await operatorToken(request, testInfo.retry);
    const auth = { authorization: `Bearer ${token}` };
    const post = (url: string, data: unknown) =>
      request.post(url, { headers: { ...WEB, ...auth, 'idempotency-key': key() }, data });
    const patch = (url: string, data: unknown) =>
      request.patch(url, { headers: { ...WEB, ...auth, 'idempotency-key': key() }, data });

    // Stub product (fixed key: umbrella's PEER_SERVICES_JSON names it), idempotent across reruns.
    const created = await post('/v1/admin/products', {
      productKey: PRODUCT,
      displayName: 'E2E Stub Product',
      integrationMode: 'standalone',
    });
    expect([201, 409]).toContain(created.status());
    if (created.status() === 201) {
      expect(
        (
          await post(`/v1/admin/products/${PRODUCT}/plans`, {
            planKey: 'free',
            displayName: 'Free',
            priceMinor: '0',
            billingInterval: 'free',
          })
        ).status(),
      ).toBe(201);
      expect(
        (
          await patch(`/v1/admin/products/${PRODUCT}/status`, {
            status: 'active',
            expectedVersion: 1,
            reasonCode: 'E2E_LAUNCH',
          })
        ).status(),
      ).toBe(200);
    }
    const suffix = randomUUID().slice(0, 8);
    const onboard = await post('/v1/admin/organizations', {
      customer: {
        customerKey: `e2e-${suffix}`,
        displayName: 'E2E Customer',
        billingEmail: 'billing@example.test',
      },
      legalEntity: { legalName: 'E2E Legal Pvt Ltd' },
      organization: { orgKey: `e2e-${suffix}`, displayName: 'E2E Org' },
      owner: { email: 'owner@example.test' },
      subscriptions: [{ productKey: PRODUCT, planKey: 'free', startAs: 'active' }],
    });
    expect(onboard.status()).toBe(201);
    const org = (await onboard.json()) as {
      organizationId: string;
      subscriptions: { version: number }[];
    };

    const hook = await post('/v1/admin/webhooks', {
      productKey: PRODUCT,
      organizationId: org.organizationId,
      url: receiverUrl,
      eventTypes: ['subscription.state_changed.v1'],
    });
    expect(hook.status()).toBe(201);
    const { secret } = (await hook.json()) as { secret: string };

    // The stub product runtime: its own peer key, umbrella's lease keys, a stream tail.
    const signer = await LocalEs256Signer.fromPkcs8Pem(
      env.E2E_PEER_KID ?? '',
      pem(env.E2E_PEER_KEY_PEM),
    );
    const guard = new EntitlementGuard({
      productKey: PRODUCT,
      source: new HttpLeaseSource({
        baseUrl: UMBRELLA_API_URL,
        productKey: PRODUCT,
        issuer: `urn:suntek:service:${PRODUCT}`,
        signer,
        subject: 'workload:e2e-stub',
      }),
      verifier: new JwtVerifier({
        url: new URL('/_internal/v1/entitlements/jwks.json', UMBRELLA_API_URL),
      }),
      leaseIssuer: 'urn:suntek:umbrella',
    });
    expect(await guard.check(org.organizationId, 'high')).toEqual({ allowed: true, mode: 'fresh' });

    const redis = await connectRedis({
      url: env.REDIS_URL ?? '',
      name: 'e2e-stub',
      commandTimeoutMs: 5_000,
    });
    try {
      const tail = new StreamTail(redis, UMBRELLA_EVENTS_STREAM, { blockMs: 1_000 });
      await tail.poll(() => undefined);

      const suspended = await patch(
        `/v1/admin/organizations/${org.organizationId}/subscriptions/${PRODUCT}/state`,
        {
          targetState: 'suspended',
          expectedVersion: org.subscriptions[0]?.version ?? 1,
          reasonCode: 'E2E_SUSPEND',
          reasonCategory: 'operator',
        },
      );
      expect(suspended.status()).toBe(200);

      // Within the L1 window the cached snapshot still says active; the stream event invalidates it.
      let invalidated = false;
      const deadline = Date.now() + 20_000;
      while (!invalidated && Date.now() < deadline) {
        const events: Record<string, string>[] = [];
        await tail.poll((e) => events.push(e.fields));
        for (const fields of events) {
          if (await guard.handleEvent(fields)) invalidated = true;
        }
      }
      expect(invalidated).toBe(true);
      await expect(guard.enforce(org.organizationId, 'high')).rejects.toMatchObject({
        code: 'PRODUCT_SUSPENDED',
      });
      expect((await guard.check(org.organizationId, 'read')).allowed).toBe(false);
    } finally {
      redis.disconnect();
    }

    // The activation event published at onboarding is delivered too (fan-out runs after the
    // endpoint exists); wait for the suspension and check every delivery is signed.
    const isSuspension = (body: string) =>
      (JSON.parse(body) as { data?: { toState?: string } }).data?.toState === 'suspended';
    await expect
      .poll(() => received.some((r) => isSuspension(r.body)), { timeout: 20_000 })
      .toBe(true);
    for (const r of received) {
      expect(r.type).toBe('subscription.state_changed.v1');
      expect(verifyWebhook(r.body, r.signature, [secret])).toMatchObject({ ok: true });
    }
    const delivery = received.find((r) => isSuspension(r.body));
    expect(JSON.parse(delivery?.body ?? '{}')).toMatchObject({
      type: 'subscription.state_changed.v1',
      data: { organizationId: org.organizationId, productKey: PRODUCT, toState: 'suspended' },
    });
    await request.dispose();
  });
});
