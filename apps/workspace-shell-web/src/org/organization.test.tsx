// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type ApiClient } from '@suntek/ui';
import type { Workspace } from '../api-types.js';
import { canAdminister, OrganizationArea } from './organization.js';
import type { Branch, MemberDetail, Role } from './types.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const ORG = '0197a6d8-0000-7000-8000-000000000001';
const SELF = '0197a6d8-0000-7000-8000-0000000000aa';
const MEMBER = '0197a6d8-0000-7000-8000-0000000000bb';
const BRANCH = '0197a6d8-0000-7000-8000-0000000000c1';

function workspace(member: Partial<Workspace['member']> = {}): Workspace {
  return {
    organization: { organizationId: ORG, displayName: 'Acme', status: 'active' },
    member: { membershipId: SELF, isOwner: true, isAdmin: false, mfa: true, ...member },
    products: [
      {
        productKey: 'suntek-hrs',
        displayName: 'HRS',
        state: 'active',
        access: 'full',
        maintenance: false,
        agreementPending: false,
        manifest: null,
        manifestSha256: null,
      },
    ],
    pendingAgreementCount: 0,
  };
}

const branch: Branch = {
  branchId: BRANCH,
  branchKey: 'pune-main',
  displayName: 'Pune Main',
  status: 'active',
  version: 4,
  createdAt: '2026-12-01T00:00:00.000Z',
};
const detail: MemberDetail = {
  membershipId: MEMBER,
  status: 'invited',
  isOwner: false,
  isAdmin: false,
  membershipVersion: 7,
  displayName: 'Asha',
  contact: '+91••••••4321',
  phoneVerified: false,
  createdAt: '2026-12-01T00:00:00.000Z',
  grants: [],
};
const role: Role = {
  roleId: '0197a6d8-0000-7000-8000-0000000000d1',
  productKey: 'suntek-hrs',
  roleKey: 'hr_manager',
  displayName: 'HR manager',
  mfaRequired: false,
  ownerOnly: false,
};

function fakeApi(
  overrides: Partial<Record<'post' | 'patch', (...a: unknown[]) => Promise<unknown>>> = {},
) {
  const get = vi.fn((path: string) => {
    if (path.startsWith('/v1/me/org/branches'))
      return Promise.resolve({ items: [branch], nextCursor: null });
    if (path.startsWith('/v1/me/org/members?')) {
      return Promise.resolve({ items: [detail], nextCursor: null });
    }
    if (path === `/v1/me/org/members/${MEMBER}`) return Promise.resolve(detail);
    if (path.startsWith('/v1/me/org/roles')) return Promise.resolve({ items: [role] });
    if (path === '/v1/me/org/sign-in') return Promise.resolve({ loginCode: null });
    if (path === '/v1/me/org/products') {
      return Promise.resolve({ items: [{ productKey: 'suntek-hrs', displayName: 'HRS' }] });
    }
    return Promise.reject(new Error(`unexpected GET ${path}`));
  });
  const post = vi.fn(overrides.post ?? (() => Promise.resolve(detail)));
  const patch = vi.fn(overrides.patch ?? (() => Promise.resolve(branch)));
  return { api: { get, post, patch } as unknown as ApiClient, get, post, patch };
}

function renderArea(api: ApiClient, ws: Workspace, path: string) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/org/*" element={<OrganizationArea api={api} workspace={ws} />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('Organization area', () => {
  it('is only offered to owners and admins', () => {
    expect(canAdminister(workspace())).toBe(true);
    expect(canAdminister(workspace({ isOwner: false, isAdmin: true }))).toBe(true);
    expect(canAdminister(workspace({ isOwner: false }))).toBe(false);
    const { api, get } = fakeApi();
    renderArea(api, workspace({ isOwner: false }), '/org/members');
    expect(screen.getByText(/Only owners and admins/)).toBeTruthy();
    expect(get).not.toHaveBeenCalled();
  });

  it('is view-only without an authenticator sign-in', async () => {
    const { api } = fakeApi();
    renderArea(api, workspace({ mfa: false }), '/org/members');
    expect(screen.getByTestId('org-mfa-required')).toBeTruthy();
    await screen.findByText('Asha');
    expect(screen.queryByRole('button', { name: 'Add member' })).toBeNull();
  });

  it('adds a phone member with the number in the body only and opens the member', async () => {
    const { api, post } = fakeApi();
    renderArea(api, workspace(), '/org/members');
    await screen.findByText('Asha');
    await userEvent.type(screen.getByLabelText('Mobile number'), '+91 98765 43210');
    await userEvent.type(screen.getByLabelText(/^Name/), 'Ravi');
    await userEvent.click(screen.getByRole('button', { name: 'Add member' }));
    await screen.findByTestId('org-member');
    expect(post).toHaveBeenCalledWith(
      '/v1/me/org/members/phone',
      { phone: '+91 98765 43210', displayName: 'Ravi' },
      { idempotencyKey: expect.any(String) },
    );
    const [path] = post.mock.calls[0] as [string];
    expect(path).not.toContain('98765');
  });

  it('creates the company code employees sign in with', async () => {
    const { api, post } = fakeApi({ post: () => Promise.resolve({ loginCode: 'ABCD2345' }) });
    renderArea(api, workspace(), '/org/members');
    await userEvent.click(await screen.findByRole('button', { name: 'Create company code' }));
    expect((await screen.findByTestId('login-code')).textContent).toBe('ABCD2345');
    expect(post).toHaveBeenCalledWith('/v1/me/org/sign-in/login-code', undefined, {
      idempotencyKey: expect.any(String),
    });
    expect(screen.getByRole('button', { name: 'Change company code' })).toBeTruthy();
  });

  it('grants a product role organization-wide or per branch with the member version', async () => {
    const { api, post, get } = fakeApi();
    renderArea(api, workspace(), `/org/members/${MEMBER}`);
    await screen.findByText(/Not signed in yet/);
    await waitFor(() => {
      expect(screen.getByLabelText<HTMLSelectElement>('Role').value).toBe(role.roleId);
    });
    await userEvent.selectOptions(screen.getByLabelText('Where'), BRANCH);
    await userEvent.click(screen.getByRole('button', { name: 'Give role' }));
    await waitFor(() => {
      expect(post).toHaveBeenCalledWith(
        `/v1/me/org/members/${MEMBER}/roles`,
        { expectedVersion: 7, roleId: role.roleId, branchId: BRANCH, expiresAt: null },
        { idempotencyKey: expect.any(String) },
      );
    });
    // Reloaded after the grant.
    await waitFor(() => {
      expect(get.mock.calls.filter(([p]) => p === `/v1/me/org/members/${MEMBER}`).length).toBe(2);
    });
  });

  it('shows a conflict in plain words and reloads the member', async () => {
    const conflict = new ApiError(
      409,
      'VERSION_CONFLICT',
      'conflict',
      false,
      { currentVersion: 8 },
      'req_1',
      undefined,
    );
    const { api, get } = fakeApi({ patch: () => Promise.reject(conflict) });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderArea(api, workspace(), `/org/members/${MEMBER}`);
    await userEvent.click(await screen.findByRole('button', { name: 'Suspend' }));
    expect(await screen.findByText(/Someone else changed this/)).toBeTruthy();
    await waitFor(() => {
      expect(get.mock.calls.filter(([p]) => p === `/v1/me/org/members/${MEMBER}`).length).toBe(2);
    });
  });

  it('never offers changes to owners or to yourself', async () => {
    const { api, get } = fakeApi();
    const ownerDetail = { ...detail, isOwner: true };
    get.mockImplementation((path: string) =>
      path === `/v1/me/org/members/${MEMBER}`
        ? Promise.resolve(ownerDetail)
        : Promise.resolve({ items: [], nextCursor: null }),
    );
    renderArea(api, workspace(), `/org/members/${MEMBER}`);
    await screen.findByTestId('org-member');
    expect(screen.queryByRole('button', { name: 'Suspend' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull();
  });

  it('validates branch codes and moves branches with their version', async () => {
    const { api, post, patch } = fakeApi();
    renderArea(api, workspace(), '/org/branches');
    await screen.findByText('Pune Main');
    await userEvent.type(screen.getByLabelText('Branch name'), 'Mumbai');
    await userEvent.type(screen.getByLabelText('Branch code'), '9bad');
    expect(screen.getByText(/start with a letter/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Add branch' }));
    expect(post).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Deactivate' }));
    await waitFor(() => {
      expect(patch).toHaveBeenCalledWith(
        `/v1/me/org/branches/${BRANCH}`,
        { expectedVersion: 4, status: 'inactive' },
        { idempotencyKey: expect.any(String) },
      );
    });
  });
});
