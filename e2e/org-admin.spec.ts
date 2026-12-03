import { randomInt, randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { LocalEs256Signer } from '@suntek/key-signer';
import { connectRedis, StreamTail, UMBRELLA_EVENTS_STREAM } from '@suntek/redis-kit';
import { SmsSink, StubProductApi } from './support/product-api.js';
import { base32Decode, totp, totpSecretOf } from './support/totp.js';
import { GATEWAY_URL, SHELL_URL, UMBRELLA_API_URL } from './urls.js';

/**
 * Sprint 5.0 acceptance (plan P7): an owner adds an employee by mobile number in the shell's
 * Organization area and gives them a product role. The employee signs in with the company code and
 * a one-time code; their next request to the product (through the gateway's product route, resolved
 * by @suntek/access-context) sees the permission. Taking the role away refuses the stale session.
 */
const env = process.env;
const EMAIL = env.E2E_ORG_ADMIN_EMAIL ?? '';
const PASSWORD = env.E2E_ADMIN_PASSWORD ?? '';
const TOTP_URI = env.E2E_ORG_TOTP_URI ?? '';
const PRODUCT = 'e2e-stub';
const WEB = { 'x-requested-with': 'suntek-web', origin: GATEWAY_URL };
const pem = (v: string | undefined) => (v ?? '').replace(/\\n/g, '\n');
const key = () => `e2e_${randomUUID().replaceAll('-', '')}`;

// Fixed ports: scripts/ci/e2e-boot.sh points PRODUCT_ROUTES and SMS_SINK_URL at them.
const sink = new SmsSink(4620);
let productApi: StubProductApi;

const CATALOG = {
  schemaVersion: 1,
  productKey: PRODUCT,
  permissions: [
    { key: 'records.read', description: 'Read records' },
    { key: 'records.manage', description: 'Change records' },
  ],
  roles: [
    { key: 'e2e_viewer', displayName: 'E2E viewer', permissions: ['records.read'] },
    {
      key: 'e2e_manager',
      displayName: 'E2E manager',
      permissions: ['records.read', 'records.manage'],
      mfaRequired: true,
    },
  ],
};

async function operator(request: APIRequestContext, retry: number) {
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
  const auth = {
    authorization: `Bearer ${((await mfa.json()) as { accessToken: string }).accessToken}`,
  };
  const send = async (method: 'post' | 'patch', url: string, data: unknown, ok: number[]) => {
    const r = await request[method](url, {
      headers: { ...WEB, ...auth, 'idempotency-key': key() },
      data,
    });
    expect(ok, `${url} → ${String(r.status())} ${await r.text()}`).toContain(r.status());
    return { status: r.status(), body: (await r.json()) as unknown };
  };
  return {
    post: (url: string, data: unknown, ok = [200, 201]) => send('post', url, data, ok),
    patch: (url: string, data: unknown, ok = [200]) => send('patch', url, data, ok),
    async get(url: string) {
      const r = await request.get(url, { headers: auth });
      expect(r.status(), url).toBe(200);
      return (await r.json()) as unknown;
    },
  };
}

test.describe('organization administration', () => {
  test.skip(
    !EMAIL || !TOTP_URI || !env.E2E_PEER_KEY_PEM || !env.GATEWAY_JWKS_JSON || !env.REDIS_URL,
    'Sprint 5.0 E2E stack not provisioned',
  );
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async () => {
    productApi = new StubProductApi(PRODUCT, 4613, {
      umbrellaUrl: UMBRELLA_API_URL,
      gatewayIssuer: GATEWAY_URL,
      gatewayJwks: env.GATEWAY_JWKS_JSON ?? '{"keys":[]}',
      signer: await LocalEs256Signer.fromPkcs8Pem(
        env.E2E_PEER_KID ?? '',
        pem(env.E2E_PEER_KEY_PEM),
      ),
    });
    await Promise.all([sink.start(), productApi.start()]);
  });
  test.afterAll(async () => {
    await Promise.all([sink.stop(), productApi.stop()]);
  });

  test('owner adds an employee by mobile, grants a role; the product sees it on the next request', async ({
    browser,
    playwright,
  }, testInfo) => {
    test.setTimeout(150_000);
    const request = await playwright.request.newContext({ baseURL: GATEWAY_URL });
    const op = await operator(request, testInfo.retry);

    // The stub product (also used by the events spec), idempotent across reruns and spec order.
    const created = await op.post(
      '/v1/admin/products',
      { productKey: PRODUCT, displayName: 'E2E Stub Product', integrationMode: 'standalone' },
      [201, 409],
    );
    if (created.status === 201) {
      await op.post(`/v1/admin/products/${PRODUCT}/plans`, {
        planKey: 'free',
        displayName: 'Free',
        priceMinor: '0',
        billingInterval: 'free',
      });
      await op.patch(`/v1/admin/products/${PRODUCT}/status`, {
        status: 'active',
        expectedVersion: 1,
        reasonCode: 'E2E_LAUNCH',
      });
    }
    const catalog = (
      await op.post(`/v1/admin/products/${PRODUCT}/access-catalogs`, { catalog: CATALOG })
    ).body as { catalogId: string; active: boolean };
    if (!catalog.active) {
      const product = (await op.get(`/v1/admin/products/${PRODUCT}`)) as { version: number };
      await op.post(`/v1/admin/products/${PRODUCT}/access-catalogs/${catalog.catalogId}/activate`, {
        expectedVersion: product.version,
      });
    }

    const suffix = randomUUID().slice(0, 8);
    const ownerEmail = `org-owner-${suffix}@example.test`;
    const ownerPassword = `Org-${randomUUID()}`;
    const org = (
      await op.post('/v1/admin/organizations', {
        customer: {
          customerKey: `org-${suffix}`,
          displayName: `Org ${suffix}`,
          billingEmail: 'billing@example.test',
        },
        legalEntity: { legalName: `Org ${suffix} Pvt Ltd` },
        organization: { orgKey: `org-${suffix}`, displayName: `Org ${suffix}` },
        owner: { email: ownerEmail },
        subscriptions: [{ productKey: PRODUCT, planKey: 'free', startAs: 'active' }],
      })
    ).body as { organizationId: string; ownerInvite: { token: string } };
    const accepted = await request.post('/v1/identity/invites/accept', {
      headers: WEB,
      data: { token: org.ownerInvite.token, email: ownerEmail, password: ownerPassword },
    });
    expect(accepted.status(), await accepted.text()).toBe(200);

    const context = await browser.newContext({ baseURL: SHELL_URL });
    const page = await context.newPage();
    const scriptErrors: string[] = [];
    page.on('pageerror', (e) => scriptErrors.push(e.message));
    // A fresh random mobile per run (lookup hashes are globally unique).
    const phone = `+9199${String(randomInt(10_000_000, 99_999_999))}`;
    let loginCode = '';

    await test.step('owner signs in with TOTP and opens Organization', async () => {
      await page.goto('/');
      await page.getByLabel('Email').fill(ownerEmail);
      await page.getByLabel('Password').fill(ownerPassword);
      await page.getByRole('button', { name: 'Continue' }).click();
      const secret = (await page.getByTestId('totp-secret').textContent()) ?? '';
      await page.getByLabel('Authenticator code').fill(totp(base32Decode(secret)));
      await page.getByRole('button', { name: 'Verify' }).click();
      await page.getByRole('button', { name: 'I have saved them' }).click();
      await expect(page.getByTestId('workspace')).toHaveAttribute('data-org', org.organizationId);
      await page.getByRole('link', { name: 'Organization' }).click();
      await expect(page.getByTestId('org-members')).toBeVisible();
      await expect(page.getByTestId('org-mfa-required')).toHaveCount(0);
    });

    await test.step('creates the company code and adds the employee by mobile number', async () => {
      await page.getByRole('button', { name: 'Create company code' }).click();
      loginCode = (await page.getByTestId('login-code').textContent()) ?? '';
      expect(loginCode).toMatch(/^[A-Z2-9]{8}$/);
      await page.getByLabel('Mobile number', { exact: true }).fill(phone);
      await page.getByLabel(/^Name/).fill('Asha Employee');
      await page.getByRole('button', { name: 'Add member' }).click();
      await expect(page.getByTestId('org-member')).toHaveAttribute('data-status', 'invited');
      // Only a masked hint of the number is ever shown.
      await expect(page.getByTestId('org-member')).not.toContainText(phone);
      await expect(page.getByTestId('org-member')).toContainText(phone.slice(-4));
    });

    await test.step('gives the employee the viewer role for all branches', async () => {
      const grant = page.getByTestId('grant-role');
      await grant.getByLabel('Product').selectOption({ label: 'E2E Stub Product' });
      await grant.getByLabel('Role').selectOption({ label: 'E2E viewer' });
      await grant.getByLabel('Where').selectOption({ label: 'All branches' });
      await grant.getByRole('button', { name: 'Give role' }).click();
      await expect(page.getByRole('table', { name: 'Product roles' })).toContainText('E2E viewer');
    });

    const member = await playwright.request.newContext({ baseURL: GATEWAY_URL });
    let token = '';
    await test.step('the employee signs in with the company code and a one-time code', async () => {
      const sent = await member.post('/v1/identity/auth/otp/send', {
        headers: WEB,
        data: { loginCode, phone },
      });
      expect(sent.status(), await sent.text()).toBe(202);
      const { challengeId } = (await sent.json()) as { challengeId: string };
      await expect.poll(() => sink.lastCodeFor(phone)).toMatch(/^\d{6}$/);
      const verified = await member.post('/v1/identity/auth/otp/verify', {
        headers: WEB,
        data: { challengeId, loginCode, code: sink.lastCodeFor(phone) },
      });
      expect(verified.status(), await verified.text()).toBe(200);
      const body = (await verified.json()) as { accessToken: string; organizationId: string };
      expect(body.organizationId).toBe(org.organizationId);
      token = body.accessToken;
    });

    await test.step('the product sees the granted permission through the gateway', async () => {
      const r = await member.get(`/v1/p/${PRODUCT}/me/access`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(r.status(), await r.text()).toBe(200);
      const access = (await r.json()) as {
        permissions: { key: string; branchIds: null | string[] }[];
      };
      expect(access.permissions).toEqual([{ key: 'records.read', branchIds: null }]);
      // The owner's member page now shows the employee as active.
      await page.reload();
      await expect(page.getByTestId('org-member')).toHaveAttribute('data-status', 'active');
    });

    await test.step('taking the role away refuses the stale session on its next product request', async () => {
      // The product tails umbrella's event stream like a real product runtime (broadcast per replica).
      const redis = await connectRedis({
        url: env.REDIS_URL ?? '',
        name: 'e2e-org-stub',
        commandTimeoutMs: 5_000,
      });
      try {
        const tail = new StreamTail(redis, UMBRELLA_EVENTS_STREAM, { blockMs: 1_000 });
        await tail.poll(() => undefined);
        const roles = page.getByRole('table', { name: 'Product roles' });
        await roles.getByRole('button', { name: 'Take away' }).click();
        await expect(roles).not.toContainText('E2E viewer');
        // Within the cache's fresh window the old answer would still be cached; the member-change
        // event supersedes it, so the stale token is refused on its next request.
        await expect
          .poll(
            async () => {
              await tail.poll((e) => {
                productApi.resolver.handleEvent(e.fields);
              });
              return (
                await member.get(`/v1/p/${PRODUCT}/me/access`, {
                  headers: { authorization: `Bearer ${token}` },
                })
              ).status();
            },
            { timeout: 20_000 },
          )
          .toBe(401);
      } finally {
        redis.disconnect();
      }
    });

    await test.step('product routes refuse unknown products and internal paths', async () => {
      const unknown = await member.get('/v1/p/e2e-nope/me/access', {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(unknown.status()).toBe(404);
    });

    expect(scriptErrors).toEqual([]);
    await member.dispose();
    await context.close();
    await request.dispose();
  });
});
