// @vitest-environment jsdom
import { createHash } from 'node:crypto';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApiClient } from '@suntek/ui';
import { AgreementGate } from './agreement-gate.js';
import type { MemberAgreement, Workspace } from './api-types.js';

afterEach(cleanup);

const TEXT = '# Terms\n\n<b>not html</b>\n';
const SHA = createHash('sha256').update(TEXT).digest('hex');

const agreement: MemberAgreement = {
  agreementId: '0197a6d8-0000-7000-8000-0000000000a1',
  productKey: 'e2e-alpha',
  productDisplayName: 'Alpha',
  agreementKey: 'terms',
  version: 2,
  title: 'Terms of Service',
  contentType: 'text/markdown',
  bodySha256: SHA,
  publishedAt: '2026-12-01T00:00:00.000Z',
  acceptedAt: null,
};

function workspace(isOwner: boolean, mfa: boolean): Workspace {
  return {
    organization: { organizationId: 'org', displayName: 'Acme', status: 'active' },
    member: { membershipId: 'm', isOwner, isAdmin: false, mfa },
    products: [],
    pendingAgreementCount: 1,
  };
}

function fakeApi(body = TEXT) {
  const get = vi.fn((path: string) =>
    Promise.resolve(
      path === '/v1/me/agreements'
        ? { items: [agreement, { ...agreement, agreementId: 'other', productKey: 'e2e-beta' }] }
        : {
            agreementId: agreement.agreementId,
            contentType: 'text/markdown',
            bodySha256: SHA,
            bodyBase64: Buffer.from(body).toString('base64'),
          },
    ),
  );
  const post = vi.fn(() => Promise.resolve({}));
  return { api: { get, post } as unknown as ApiClient, get, post };
}

function renderGate(api: ApiClient, ws: Workspace, onChanged = vi.fn()) {
  render(
    <AgreementGate
      api={api}
      workspace={ws}
      productKey="e2e-alpha"
      productName="Alpha"
      onChanged={onChanged}
    />,
  );
  return onChanged;
}

describe('AgreementGate (plan B4/B5, U3)', () => {
  it('lets an MFA owner accept the exact bytes shown, as plain text', async () => {
    const { api, post } = fakeApi();
    const onChanged = renderGate(api, workspace(true, true));
    const card = await screen.findByTestId('agreement-terms');
    await waitFor(() => {
      expect(card.querySelector('pre')?.textContent).toBe(TEXT);
    });
    expect(card.querySelector('b')).toBeNull();
    // Only this product's pending agreements are shown.
    expect(screen.getAllByRole('article')).toHaveLength(1);
    await userEvent.click(
      screen.getByRole('button', { name: 'I accept on behalf of the organization' }),
    );
    expect(post).toHaveBeenCalledWith(`/v1/me/agreements/${agreement.agreementId}/accept`, {
      acceptedSha256: SHA,
    });
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it('refuses text that does not match the published hash', async () => {
    const { api } = fakeApi('# Tampered\n');
    renderGate(api, workspace(true, true));
    expect(
      await screen.findByText('The agreement text could not be loaded or verified.'),
    ).toBeTruthy();
    expect(
      screen
        .getByRole('button', { name: 'I accept on behalf of the organization' })
        .hasAttribute('disabled'),
    ).toBe(true);
  });

  it('shows other members that they are waiting for an owner, without an accept button', async () => {
    const { api } = fakeApi();
    renderGate(api, workspace(false, true));
    expect(screen.getByTestId('agreement-waiting')).toBeTruthy();
    await screen.findByTestId('agreement-terms');
    expect(screen.queryByRole('button', { name: /I accept/ })).toBeNull();
  });

  it('asks an owner without MFA to sign in with the authenticator', async () => {
    const { api } = fakeApi();
    renderGate(api, workspace(true, false));
    expect(screen.getByTestId('agreement-needs-mfa')).toBeTruthy();
    await screen.findByTestId('agreement-terms');
    expect(screen.queryByRole('button', { name: /I accept/ })).toBeNull();
  });
});
