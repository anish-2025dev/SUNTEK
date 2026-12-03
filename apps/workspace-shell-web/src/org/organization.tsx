import { NavLink, Route, Routes } from 'react-router';
import { Banner, EmptyState, type ApiClient } from '@suntek/ui';
import type { Workspace } from '../api-types.js';
import { BranchesPage } from './branches.js';
import { MemberDetailPage } from './member-detail.js';
import { MembersPage } from './members.js';

/** Who sees the Organization area: owners and admins (the server enforces every action). */
export function canAdminister(workspace: Workspace): boolean {
  return workspace.member.isOwner || workspace.member.isAdmin;
}

export function OrganizationArea({ api, workspace }: { api: ApiClient; workspace: Workspace }) {
  if (!canAdminister(workspace)) {
    return (
      <EmptyState title="Organization settings">
        Only owners and admins of {workspace.organization.displayName} can manage branches and
        members.
      </EmptyState>
    );
  }
  // Changes need a sign-in with the authenticator app (Q-8); without it the pages are read-only.
  const canManage = workspace.member.mfa;
  return (
    <div className="shell-org" data-testid="org-area">
      <nav aria-label="Organization" className="shell-subnav">
        <NavLink to="/org/members">Members</NavLink>
        <NavLink to="/org/branches">Branches</NavLink>
      </nav>
      {canManage ? null : (
        <Banner tone="warning" title="View only" testId="org-mfa-required">
          <p>Sign in with your authenticator app to add or change branches, members and roles.</p>
        </Banner>
      )}
      <Routes>
        <Route index element={<MembersPage api={api} canManage={canManage} />} />
        <Route path="members" element={<MembersPage api={api} canManage={canManage} />} />
        <Route
          path="members/:membershipId"
          element={
            <MemberDetailPage
              api={api}
              products={workspace.products}
              canManage={canManage}
              self={workspace.member.membershipId}
            />
          }
        />
        <Route path="branches" element={<BranchesPage api={api} canManage={canManage} />} />
        <Route path="*" element={<EmptyState title="Page not found" />} />
      </Routes>
    </div>
  );
}
