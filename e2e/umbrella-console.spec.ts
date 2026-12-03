import { randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { totp, totpSecretOf } from './support/totp.js';
import { CONSOLE_URL } from './urls.js';

/**
 * Sprint 4b-2 acceptance (plan U2/U5, §9): the operator console behind the edge. Everything here is
 * done through the UI as an operator would: register a product with a plan, publish an agreement,
 * onboard an organization (invite shown once), resolve a concurrent toggle (409), register a
 * webhook (secret shown once), read the audit log, suspend the organization, sign out.
 */
const EMAIL = process.env.E2E_CONSOLE_ADMIN_EMAIL ?? '';
const PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? '';
const TOTP_URI = process.env.E2E_CONSOLE_TOTP_URI ?? '';

const form = (page: Page | Locator, name: string) => page.getByRole('form', { name });

async function fill(scope: Locator, values: Record<string, string>) {
  for (const [label, value] of Object.entries(values)) {
    await scope.getByLabel(label, { exact: true }).fill(value);
  }
}

test.describe('operator console', () => {
  test.skip(!EMAIL || !PASSWORD || !TOTP_URI, 'E2E console operator not provisioned');

  test('product, agreement, onboarding, 409 reconciliation, webhook, audit, suspension', async ({
    browser,
  }, testInfo) => {
    test.setTimeout(180_000);
    const suffix = randomUUID().slice(0, 8);
    const productKey = `con-${suffix}`;
    const context = await browser.newContext({ baseURL: CONSOLE_URL });
    const page = await context.newPage();
    const scriptErrors: string[] = [];
    page.on('pageerror', (e) => scriptErrors.push(e.message));

    await test.step('operator signs in with password and TOTP', async () => {
      await page.goto('/');
      await page.getByLabel('Email').fill(EMAIL);
      await page.getByLabel('Password').fill(PASSWORD);
      await page.getByRole('button', { name: 'Continue' }).click();
      await page
        .getByLabel('Authenticator code')
        .fill(totp(totpSecretOf(TOTP_URI), testInfo.retry));
      await page.getByRole('button', { name: 'Verify' }).click();
      await expect(page.getByRole('heading', { name: 'Organizations' })).toBeVisible();
    });

    await test.step('register a product, add a plan and activate it', async () => {
      await page
        .getByRole('navigation', { name: 'Console' })
        .getByRole('link', { name: 'Products' })
        .click();
      await page.getByRole('button', { name: 'Register product' }).click();
      const create = form(page, 'Register product');
      await fill(create, { 'Product key': productKey, 'Display name': `Console ${suffix}` });
      await create.getByLabel('Integration').selectOption('standalone');
      await create.getByRole('button', { name: 'Register' }).click();
      await expect(page.getByTestId('product-detail')).toHaveAttribute('data-status', 'draft');

      const plan = form(page, 'Create plan');
      await fill(plan, { 'Plan key': 'free', 'Plan name': 'Free', 'Price (minor units)': '0' });
      await plan.getByRole('button', { name: 'Create plan' }).click();
      await expect(
        page.getByRole('table', { name: 'Plans' }).getByRole('cell', { name: 'Free', exact: true }),
      ).toBeVisible();

      const status = form(page, 'Product status');
      await status.getByLabel('Product status').selectOption('active');
      await status.getByLabel('Reason code').fill('E2E_LAUNCH');
      await status.getByRole('button', { name: 'Change status' }).click();
      await expect(page.getByTestId('product-detail')).toHaveAttribute('data-status', 'active');
    });

    await test.step('upload and publish an agreement', async () => {
      const upload = form(page, 'Upload agreement');
      await fill(upload, { 'Agreement key': 'terms', Title: 'Console Terms' });
      await upload.getByLabel('Agreement file').setInputFiles({
        name: 'terms.md',
        mimeType: 'text/markdown',
        buffer: Buffer.from(`# Console terms ${suffix}\n\n<img src=x onerror=alert(1)> is text.\n`),
      });
      await upload.getByRole('button', { name: 'Upload draft' }).click();
      await expect(page.getByTestId('agreement-status-terms-1')).toHaveText('draft');
      await page.getByRole('button', { name: 'Publish v1' }).click();
      await expect(page.getByTestId('agreement-status-terms-1')).toHaveText('published');
      await page
        .getByRole('row', { name: /Console Terms/ })
        .getByRole('button', { name: 'View' })
        .click();
      const dialog = page.getByRole('dialog', { name: 'Console Terms' });
      await expect(dialog.locator('pre')).toContainText('<img src=x onerror=alert(1)> is text.');
      await dialog.getByRole('button', { name: 'Close' }).click();
    });

    let orgUrl = '';
    let inviteToken = '';
    await test.step('onboard an organization; the invite token is shown once', async () => {
      await page
        .getByRole('navigation', { name: 'Console' })
        .getByRole('link', { name: 'Organizations' })
        .click();
      await page.getByRole('button', { name: 'Onboard organization' }).click();
      const onboard = form(page, 'Onboard organization');
      await fill(onboard, {
        'Customer key': `con-${suffix}`,
        'Customer name': `Console Customer ${suffix}`,
        'Billing email': 'billing@example.test',
        'Legal name': `Console ${suffix} Pvt Ltd`,
        'Organization key': `con-${suffix}`,
        'Organization name': `Console Org ${suffix}`,
        'Owner email': `owner-${suffix}@example.test`,
        'Product key 1': productKey,
        'Plan key 1': 'free',
      });
      await onboard.getByRole('button', { name: 'Onboard' }).click();
      const secret = page.getByTestId('one-time-secret');
      await expect(secret).toHaveText(/^[A-Za-z0-9_-]{32,128}$/);
      inviteToken = (await secret.textContent()) ?? '';
      await page.getByRole('button', { name: 'I have stored it' }).click();
      await expect(page.getByTestId('org-detail')).toHaveAttribute('data-status', 'active');
      orgUrl = new URL(page.url()).pathname;
      await page.reload();
      await expect(page.getByTestId('org-detail')).toBeVisible();
      expect(await page.content()).not.toContain(inviteToken);
    });

    await test.step('a concurrent change is refused with 409 and reconciled', async () => {
      const card = page.getByTestId(`subscription-${productKey}`);
      await expect(card).toHaveAttribute('data-state', 'active');

      // A second tab (same operator session) changes the subscription first.
      const other = await context.newPage();
      await other.goto(orgUrl);
      const otherToggle = form(
        other.getByTestId(`subscription-${productKey}`),
        `Change ${productKey} state`,
      );
      await otherToggle.getByLabel('New state').selectOption('read_only');
      await otherToggle.getByLabel('Reason code').fill('E2E_OTHER_TAB');
      await otherToggle.getByRole('button', { name: 'Apply' }).click();
      await expect(other.getByTestId(`subscription-${productKey}`)).toHaveAttribute(
        'data-state',
        'read_only',
      );
      await other.close();

      // This tab still shows version 1 and is refused.
      const toggle = form(card, `Change ${productKey} state`);
      await toggle.getByLabel('New state').selectOption('suspended');
      await toggle.getByLabel('Reason code').fill('E2E_SUSPEND');
      await toggle.getByRole('button', { name: 'Apply' }).click();
      await expect(page.getByTestId('conflict')).toContainText('It is now read_only');
      await expect(card).toHaveAttribute('data-state', 'read_only');

      // The operator confirms again against the latest version.
      await toggle.getByRole('button', { name: 'Apply' }).click();
      await expect(card).toHaveAttribute('data-state', 'suspended');
      await expect(page.getByTestId('conflict')).toHaveCount(0);

      await card.getByRole('button', { name: 'Show history' }).click();
      const history = card.getByRole('table', { name: 'State history' });
      await expect(history.getByRole('row')).toHaveCount(4); // header + onboarding + 2 changes
    });

    await test.step('register a webhook; the signing secret is shown once, rotation too', async () => {
      await page
        .getByRole('navigation', { name: 'Console' })
        .getByRole('link', { name: 'Webhooks' })
        .click();
      const choose = form(page, 'Choose product');
      await choose.getByLabel('Product key').fill(productKey);
      await choose.getByRole('button', { name: 'Show endpoints' }).click();
      const register = form(page, 'Register webhook');
      await register.getByLabel('Endpoint URL').fill(`https://hooks.example.com/suntek-${suffix}`);
      await register.getByLabel('subscription.state_changed.v1').check();
      await register.getByRole('button', { name: 'Register endpoint' }).click();
      const secret = page.getByTestId('one-time-secret');
      await expect(secret).toHaveText(/\S{24,}/);
      const first = await secret.textContent();
      await page.getByRole('button', { name: 'I have stored it' }).click();
      await expect(
        page.getByRole('cell', { name: `https://hooks.example.com/suntek-${suffix}` }),
      ).toBeVisible();
      await page.getByRole('button', { name: 'Rotate secret' }).click();
      await expect(secret).toHaveText(/\S{24,}/);
      expect(await secret.textContent()).not.toBe(first);
      await page.getByRole('button', { name: 'I have stored it' }).click();
    });

    await test.step('the audit log shows what happened to the organization', async () => {
      await page
        .getByRole('navigation', { name: 'Console' })
        .getByRole('link', { name: 'Audit log' })
        .click();
      const orgId = orgUrl.split('/').pop() ?? '';
      const filter = form(page, 'Filter audit log');
      await filter.getByLabel('Organization ID').fill(orgId);
      await filter.getByRole('button', { name: 'Filter' }).click();
      const table = page.getByRole('table', { name: 'Audit events (newest first)' });
      await expect(table.getByRole('cell', { name: 'organization.onboarded' })).toHaveCount(1);
      await expect(table.getByRole('cell', { name: 'subscription.state_changed' })).toHaveCount(2);
    });

    await test.step('suspend the organization, then sign out', async () => {
      await page.goto(orgUrl);
      const status = form(page, 'Organization status');
      await status.getByLabel('Status reason code').fill('E2E_ORG_SUSPEND');
      await status.getByRole('button', { name: 'Suspend organization' }).click();
      await expect(page.getByTestId('org-detail')).toHaveAttribute('data-status', 'suspended');
      await page.getByRole('button', { name: 'Sign out' }).click();
      await expect(page.getByRole('heading', { name: 'Suntek operator console' })).toBeVisible();
      await page.reload();
      await expect(page.getByLabel('Email')).toBeVisible();
    });

    expect(scriptErrors).toEqual([]);
    await context.close();
  });
});
