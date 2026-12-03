/** Response shapes of umbrella-api `/v1/me/org/*` (docs/openapi/umbrella-api.json). */
export type BranchStatus = 'active' | 'inactive' | 'closed';
export type MemberStatus = 'invited' | 'active' | 'suspended' | 'removed';

export interface Branch {
  branchId: string;
  branchKey: string;
  displayName: string;
  status: BranchStatus;
  version: number;
  createdAt: string;
}

export interface Member {
  membershipId: string;
  status: MemberStatus;
  isOwner: boolean;
  isAdmin: boolean;
  membershipVersion: number;
  displayName: string | null;
  /** Masked by the server; the full phone or email never reaches the browser. */
  contact: string | null;
  phoneVerified: boolean;
  createdAt: string;
}

export interface Grant {
  membershipRoleId: string;
  roleId: string;
  productKey: string;
  roleKey: string;
  displayName: string;
  branchId: string | null;
  expiresAt: string | null;
  retired: boolean;
}

export interface MemberDetail extends Member {
  grants: Grant[];
}

export interface Role {
  roleId: string;
  productKey: string;
  roleKey: string;
  displayName: string;
  mfaRequired: boolean;
  ownerOnly: boolean;
}

export interface OrgProduct {
  productKey: string;
  displayName: string;
}
