// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type ApiClient } from '@suntek/ui';
import type { OrganizationDetail, Subscription } from '../api-types.js';
import { OrganizationDetailPage } from './organization-detail.js';
import { OrganizationsPage } from './organizations.js';
import { parseManifest } from './product-detail.js';

afterEach(cleanup);

const ORG = '0197a6d8-0000-7000-8000-000000000001';
/** Fake one-time invite value (low entropy on purpose: not a credential). */
const INVITE = 'i'.repeat(40);

function sub(over: Partial<Subscription>): Subscription {
  return {
    subscriptionId: 's1',
    productKey: 'suntek-hrs',
    state: 'active',
    stateReasonCode: 'ONBOARDING',
    stateReasonCategory: 'operator',
    version: 1,
    legalHold: false,
    maintenanceMode: false,
    changedAt: '2026-12-03T00:00:00.000Z',
    ...over,
  };
}

function org(s: Subscription): OrganizationDetail {
  return {
    organizationId: ORG,
    orgKey: 'acme',
    displayName: 'Acme',
    timezone: 'Asia/Kolkata',
    status: 'active',
    version: 1,
    statusReasonCode: null,
    createdAt: '2026-12-03T00:00:00.000Z',
    customerDisplayName: 'Acme Customer',
    subscriptions: [s],
  };
}

function renderAt(path: string, element: React.ReactNode, pattern: string) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path={pattern} element={element} />
        <Route path="*" element={<p>elsewhere</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('subscription toggle: 409 reconciliation (plan §9, U5)', () => {
  it('shows the conflict, refetches the latest version and applies on the next confirm', async () => {
    const current = { value: org(sub({ version: 1 })) };
    const get = vi.fn(() => Promise.resolve(current.value));
    const patch = vi
      .fn()
      .mockImplementationOnce(() => {
        // Someone else moved it to read_only (version 2) in the meantime.
        current.value = org(sub({ state: 'read_only', version: 2 }));
        return Promise.reject(
          new ApiError(
            409,
            'VERSION_CONFLICT',
            'changed',
            false,
            { currentVersion: 2, currentState: 'read_only' },
            'r',
            undefined,
          ),
        );
      })
      .mockImplementationOnce(() => {
        current.value = org(sub({ state: 'suspended', version: 3 }));
        return Promise.resolve({ state: 'suspended', version: 3 });
      });
    const api = { get, patch, post: vi.fn() } as unknown as ApiClient;
    renderAt(
      `/organizations/${ORG}`,
      <OrganizationDetailPage api={api} />,
      '/organizations/:orgId',
    );

    const card = await screen.findByTestId('subscription-suntek-hrs');
    const form = within(card).getByRole('form', { name: 'Change suntek-hrs state' });
    await userEvent.selectOptions(within(form).getByLabelText('New state'), 'suspended');
    await userEvent.type(within(form).getByLabelText('Reason code'), 'NON_PAYMENT');
    await userEvent.click(within(form).getByRole('button', { name: 'Apply' }));

    expect(await screen.findByTestId('conflict')).toBeTruthy();
    expect(screen.getByTestId('conflict').textContent).toContain('It is now read_only (version 2)');
    await waitFor(() => {
      expect(card.getAttribute('data-state')).toBe('read_only');
    });
    expect(patch).toHaveBeenNthCalledWith(
      1,
      `/v1/admin/organizations/${ORG}/subscriptions/suntek-hrs/state`,
      expect.objectContaining({ targetState: 'suspended', expectedVersion: 1 }),
      expect.objectContaining({ idempotencyKey: expect.any(String) as string }),
    );

    // The operator's choice survives the refetch; confirming again uses the new version.
    await userEvent.click(within(form).getByRole('button', { name: 'Apply' }));
    await waitFor(() => {
      expect(card.getAttribute('data-state')).toBe('suspended');
    });
    expect(patch).toHaveBeenNthCalledWith(
      2,
      expect.any(String),
      expect.objectContaining({ targetState: 'suspended', expectedVersion: 2 }),
      expect.anything(),
    );
    expect(screen.queryByTestId('conflict')).toBeNull();
  });

  it('never offers the purge-only state', async () => {
    const api = {
      get: vi.fn(() => Promise.resolve(org(sub({ state: 'deactivated' })))),
      patch: vi.fn(),
    } as unknown as ApiClient;
    renderAt(
      `/organizations/${ORG}`,
      <OrganizationDetailPage api={api} />,
      '/organizations/:orgId',
    );
    const card = await screen.findByTestId('subscription-suntek-hrs');
    const options = within(within(card).getByLabelText('New state'))
      .getAllByRole('option')
      .map((o) => o.textContent);
    expect(options).toEqual(['active']);
  });
});

describe('manifest upload validation', () => {
  const good = {
    schemaVersion: 1,
    productKey: 'suntek-hrs',
    version: '1.2.0',
    displayName: 'HRS',
    basePath: '/suntek-hrs/',
    entry: 'assets/app.js',
    integrity: `sha384-${'A'.repeat(64)}`,
    navigation: [{ path: '', label: 'Home' }],
    minShellVersion: '1.0.0',
  };

  it('accepts a strict manifest for this product', () => {
    expect(parseManifest(JSON.stringify(good), 'suntek-hrs')).toEqual({ ok: true, manifest: good });
  });

  it('reports invalid JSON, unknown keys, unsafe entries and another product', () => {
    expect(parseManifest('{', 'suntek-hrs')).toEqual({ ok: false, errors: ['Not valid JSON.'] });
    expect(parseManifest(JSON.stringify({ ...good, extra: 1 }), 'suntek-hrs').ok).toBe(false);
    expect(parseManifest(JSON.stringify({ ...good, entry: '../x.js' }), 'suntek-hrs').ok).toBe(
      false,
    );
    expect(parseManifest(JSON.stringify(good), 'healthos')).toEqual({
      ok: false,
      errors: ['productKey must be healthos'],
    });
  });
});

describe('onboarding shows the invite token once', () => {
  it('displays the token in a dialog and drops it on close', async () => {
    const post = vi.fn(() =>
      Promise.resolve({
        organizationId: ORG,
        ownerInvite: {
          inviteId: 'i',
          expiresAt: '2026-12-10T00:00:00Z',
          token: INVITE,
        },
        subscriptions: [],
      }),
    );
    const get = vi.fn(() => Promise.resolve({ items: [], nextCursor: null }));
    const api = { get, post } as unknown as ApiClient;
    renderAt('/organizations', <OrganizationsPage api={api} />, '/organizations');
    await userEvent.click(screen.getByRole('button', { name: 'Onboard organization' }));
    const form = screen.getByRole('form', { name: 'Onboard organization' });
    for (const [label, value] of [
      ['Customer key', 'acme'],
      ['Customer name', 'Acme'],
      ['Billing email', 'billing@example.test'],
      ['Legal name', 'Acme Pvt Ltd'],
      ['Organization key', 'acme'],
      ['Organization name', 'Acme'],
      ['Owner email', 'owner@example.test'],
    ] as const) {
      await userEvent.type(within(form).getByLabelText(label), value);
    }
    await userEvent.click(within(form).getByRole('button', { name: 'Onboard' }));
    expect((await screen.findByTestId('one-time-secret')).textContent).toBe(INVITE);
    // Empty subscription rows are not sent.
    expect(post).toHaveBeenCalledWith(
      '/v1/admin/organizations',
      expect.objectContaining({ subscriptions: [], owner: { email: 'owner@example.test' } }),
      expect.anything(),
    );
    await userEvent.click(screen.getByRole('button', { name: 'I have stored it' }));
    expect(await screen.findByText('elsewhere')).toBeTruthy();
    expect(screen.queryByText(INVITE)).toBeNull();
  });
});
