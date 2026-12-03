import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { StubProduct } from './support/stub-product.js';
import { base32Decode, totp, totpSecretOf } from './support/totp.js';
import { GATEWAY_URL, SHELL_URL } from './urls.js';

/**
 * Sprint 4b-1 acceptance (plan U3/U5): the staff workspace shell served by the edge.
 *  - Owner sign-in with TOTP enrolment, org picker, agreement sign-off gate.
 *  - Exit gate: a product UI that is down or serves bytes that do not match its pinned SRI shows an
 *    isolated error card while the shell and the other product keep working.
 *  - Read-only and suspended states, org switch without a reload, org suspension revokes the session.
 */
const env = process.env;
const EMAIL = env.E2E_SHELL_ADMIN_EMAIL ?? '';
const PASSWORD = env.E2E_ADMIN_PASSWORD ?? '';
const TOTP_URI = env.E2E_SHELL_TOTP_URI ?? '';
const WEB = { 'x-requested-with': 'suntek-web', origin: GATEWAY_URL };
const key = () => `e2e_${randomUUID().replaceAll('-', '')}`;

// Fixed keys and ports: infra/caddy/products.e2e routes /e2e-alpha/* and /e2e-beta/* to them.
const alpha = new StubProduct('e2e-alpha', 4611);
const beta = new StubProduct('e2e-beta', 4612);

interface Api {
  get: (url: string) => Promise<unknown>;
  post: (
    url: string,
    data?: unknown,
    expected?: number[],
  ) => Promise<{ status: number; body: unknown }>;
  patch: (url: string, data: unknown) => Promise<unknown>;
}

async function operatorApi(request: APIRequestContext, retry: number): Promise<Api> {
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
  return {
    async get(url) {
      const r = await request.get(url, { headers: auth });
      expect(r.status(), url).toBe(200);
      return (await r.json()) as unknown;
    },
    async post(url, data, expected = [200, 201]) {
      const r = await request.post(url, {
        headers: { ...WEB, ...auth, 'idempotency-key': key() },
        ...(data === undefined ? {} : { data }),
      });
      expect(expected, `${url} → ${String(r.status())} ${await r.text()}`).toContain(r.status());
      return { status: r.status(), body: r.status() === 204 ? null : await r.json() };
    },
    async patch(url, data) {
      const r = await request.patch(url, {
        headers: { ...WEB, ...auth, 'idempotency-key': key() },
        data,
      });
      expect(r.status(), `${url} → ${await r.text()}`).toBe(200);
      return (await r.json()) as unknown;
    },
  };
}

interface Product {
  status: string;
  version: number;
}

/** Creates (or completes) a first-party stub product with a free plan and its pinned manifest. */
async function ensureProduct(api: Api, stub: StubProduct, displayName: string): Promise<void> {
  const path = `/v1/admin/products/${stub.productKey}`;
  await api.post(
    '/v1/admin/products',
    {
      productKey: stub.productKey,
      displayName,
      integrationMode: 'first_party',
      manifestUrl: `https://example.test/${stub.productKey}/manifest.json`,
    },
    [201, 409],
  );
  await api.post(
    `${path}/plans`,
    { planKey: 'free', displayName: 'Free', priceMinor: '0', billingInterval: 'free' },
    [201, 409],
  );
  let product = (await api.get(path)) as Product;
  if (product.status === 'draft') {
    product = (await api.patch(`${path}/status`, {
      status: 'active',
      expectedVersion: product.version,
      reasonCode: 'E2E_LAUNCH',
    })) as Product;
  }
  const manifest = (
    await api.post(`${path}/manifests`, {
      manifest: {
        schemaVersion: 1,
        productKey: stub.productKey,
        version: '1.0.0',
        displayName,
        basePath: `/${stub.productKey}/`,
        entry: 'assets/app.js',
        integrity: stub.integrity,
        navigation: [{ path: '', label: 'Home' }],
        minShellVersion: '1.0.0',
      },
    })
  ).body as { manifestId: string; active: boolean };
  if (!manifest.active) {
    await api.post(`${path}/manifests/${manifest.manifestId}/activate`, {
      expectedVersion: product.version,
    });
  }
}

interface Onboarded {
  organizationId: string;
  ownerInvite: { token: string };
  subscriptions: { productKey: string; version: number }[];
}

async function onboard(api: Api, name: string, ownerEmail: string, products: string[]) {
  const suffix = randomUUID().slice(0, 8);
  return (
    await api.post('/v1/admin/organizations', {
      customer: {
        customerKey: `shell-${suffix}`,
        displayName: name,
        billingEmail: 'billing@example.test',
      },
      legalEntity: { legalName: `${name} Pvt Ltd` },
      organization: { orgKey: `shell-${suffix}`, displayName: name },
      owner: { email: ownerEmail },
      subscriptions: products.map((productKey) => ({
        productKey,
        planKey: 'free',
        startAs: 'active',
      })),
    })
  ).body as Onboarded;
}

const nav = (page: Page, name: string) =>
  page.getByRole('navigation', { name: 'Products' }).getByRole('link', { name, exact: true });

test.describe('workspace shell', () => {
  test.skip(!EMAIL || !PASSWORD || !TOTP_URI, 'E2E shell operator not provisioned');
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async () => {
    await Promise.all([alpha.start(), beta.start()]);
  });
  test.afterAll(async () => {
    await Promise.all([alpha.stop(), beta.stop()]);
  });

  test('sign-in, agreement gate, product isolation, access states, org switch, suspension', async ({
    browser,
    playwright,
  }, testInfo) => {
    test.setTimeout(180_000);
    const request = await playwright.request.newContext({ baseURL: GATEWAY_URL });
    const api = await operatorApi(request, testInfo.retry);
    await ensureProduct(api, alpha, 'E2E Alpha');
    await ensureProduct(api, beta, 'E2E Beta');

    // A new agreement version for alpha on every run: every subscribed org must sign it off.
    const draft = (
      await api.post('/v1/admin/products/e2e-alpha/agreements', {
        agreementKey: 'e2e-terms',
        title: 'E2E Terms of Service',
        contentType: 'text/markdown',
        bodyBase64: Buffer.from(
          `# Terms ${randomUUID()}\n\n<script>alert(1)</script> stays text.\n`,
        ).toString('base64'),
      })
    ).body as { agreementId: string };
    await api.post(`/v1/admin/products/e2e-alpha/agreements/${draft.agreementId}/publish`);

    // One owner identity in two organizations (fresh per attempt).
    const suffix = randomUUID().slice(0, 8);
    const ownerEmail = `shell-owner-${suffix}@example.test`;
    const ownerPassword = `Shell-${randomUUID()}`;
    const orgA = await onboard(api, `Shell A ${suffix}`, ownerEmail, ['e2e-alpha', 'e2e-beta']);
    const orgB = await onboard(api, `Shell B ${suffix}`, ownerEmail, ['e2e-alpha']);
    for (const org of [orgA, orgB]) {
      const accepted = await request.post('/v1/identity/invites/accept', {
        headers: WEB,
        data: { token: org.ownerInvite.token, email: ownerEmail, password: ownerPassword },
      });
      expect(accepted.status(), await accepted.text()).toBe(200);
    }
    const version = (org: Onboarded, productKey: string) =>
      org.subscriptions.find((s) => s.productKey === productKey)?.version ?? 1;

    const context = await browser.newContext({ baseURL: SHELL_URL });
    const page = await context.newPage();
    const scriptErrors: string[] = [];
    page.on('pageerror', (e) => scriptErrors.push(e.message));

    await test.step('owner signs in, enrols TOTP and picks an organization', async () => {
      await page.goto('/');
      await page.getByLabel('Email').fill(ownerEmail);
      await page.getByLabel('Password').fill(ownerPassword);
      await page.getByRole('button', { name: 'Continue' }).click();
      const secret = (await page.getByTestId('totp-secret').textContent()) ?? '';
      await page.getByLabel('Authenticator code').fill(totp(base32Decode(secret)));
      await page.getByRole('button', { name: 'Verify' }).click();
      await expect(page.getByTestId('recovery-codes').locator('li')).not.toHaveCount(0);
      await page.getByRole('button', { name: 'I have saved them' }).click();
      await page.getByRole('button', { name: `Shell A ${suffix}` }).click();
      await expect(page.getByTestId('workspace')).toHaveAttribute('data-org', orgA.organizationId);
    });

    await test.step('agreement sign-off gate, then the product mounts', async () => {
      await nav(page, 'E2E Alpha').click();
      const card = page.getByTestId('agreement-e2e-terms');
      // Markdown is shown as text, never interpreted as HTML.
      await expect(card.locator('pre')).toContainText('<script>alert(1)</script> stays text.');
      await card.getByRole('button', { name: 'I accept on behalf of the organization' }).click();
      await expect(page.getByTestId('stub-e2e-alpha')).toHaveText(
        `e2e-alpha mounted for Shell A ${suffix} (full)`,
      );
      await nav(page, 'E2E Beta').click();
      await expect(page.getByTestId('stub-e2e-alpha')).toHaveCount(0);
      await expect(page.getByTestId('stub-e2e-beta')).toBeVisible();
    });

    await test.step('exit gate: a product that is down shows an isolated error card', async () => {
      await alpha.stop();
      const fresh = await context.newPage();
      await fresh.goto('/w/e2e-alpha/');
      await expect(fresh.getByTestId('product-error')).toHaveAttribute('data-reason', 'load_error');
      await expect(fresh.getByTestId('product-error')).toContainText('E2E Alpha is unavailable');
      await nav(fresh, 'E2E Beta').click();
      await expect(fresh.getByTestId('stub-e2e-beta')).toBeVisible();
      await expect(fresh.getByRole('button', { name: 'Sign out' })).toBeVisible();
      await fresh.close();
    });

    await test.step('exit gate: bytes that do not match the pinned integrity are refused', async () => {
      alpha.tampered = true;
      await alpha.start();
      const fresh = await context.newPage();
      const console: string[] = [];
      fresh.on('console', (m) => console.push(m.text()));
      await fresh.goto('/w/e2e-alpha/');
      await expect(fresh.getByTestId('product-error')).toHaveAttribute('data-reason', 'load_error');
      await expect(fresh.getByTestId('stub-e2e-alpha')).toHaveCount(0);
      // Refused by the browser's SRI check, not by a network error.
      expect(console.some((t) => t.includes('integrity'))).toBe(true);
      await nav(fresh, 'E2E Beta').click();
      await expect(fresh.getByTestId('stub-e2e-beta')).toBeVisible();
      await fresh.close();
      alpha.tampered = false;
    });

    await test.step('read-only and suspended products', async () => {
      await api.patch(
        `/v1/admin/organizations/${orgA.organizationId}/subscriptions/e2e-alpha/state`,
        {
          targetState: 'read_only',
          expectedVersion: version(orgA, 'e2e-alpha'),
          reasonCode: 'E2E_READ_ONLY',
          reasonCategory: 'operator',
        },
      );
      await api.patch(
        `/v1/admin/organizations/${orgA.organizationId}/subscriptions/e2e-beta/state`,
        {
          targetState: 'suspended',
          expectedVersion: version(orgA, 'e2e-beta'),
          reasonCode: 'E2E_SUSPEND',
          reasonCategory: 'operator',
        },
      );
      await page.goto('/w/e2e-alpha/');
      await expect(page.getByTestId('product-read-only')).toBeVisible();
      await expect(page.getByTestId('stub-e2e-alpha')).toHaveText(
        `e2e-alpha mounted for Shell A ${suffix} (read)`,
      );
      await nav(page, 'E2E Beta').click();
      await expect(page.getByTestId('product-suspended')).toBeVisible();
      await expect(page.getByTestId('stub-e2e-beta')).toHaveCount(0);
    });

    await test.step('org switch without a page reload', async () => {
      await page.evaluate(() => {
        (globalThis as unknown as { __kept: string }).__kept = 'same document';
      });
      await page.getByLabel('Organization').selectOption({ label: `Shell B ${suffix}` });
      await expect(page.getByTestId('workspace')).toHaveAttribute('data-org', orgB.organizationId);
      expect(await page.evaluate(() => (globalThis as unknown as { __kept?: string }).__kept)).toBe(
        'same document',
      );
      // Org B has not signed alpha's agreement: its own gate, independent of org A.
      await nav(page, 'E2E Alpha').click();
      await expect(page.getByTestId('agreement-gate')).toBeVisible();
    });

    await test.step('suspending the organization revokes the shell session', async () => {
      await api.patch(`/v1/admin/organizations/${orgB.organizationId}/status`, {
        status: 'suspended',
        expectedVersion: 1,
        reasonCode: 'E2E_SUSPEND',
      });
      // The next request (workspace refresh on focus) is refused and the shell leaves the org.
      await page.evaluate('window.dispatchEvent(new Event("focus"))');
      await expect(page.getByTestId('workspace')).toHaveCount(0);
      await expect(page.getByRole('heading', { name: 'Choose an organization' })).toBeVisible();
    });

    expect(scriptErrors).toEqual([]);
    await context.close();
    await request.dispose();
  });
});
