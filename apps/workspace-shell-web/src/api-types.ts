import type { ProductUiManifest } from '@suntek/contracts';
import type { ProductAccess } from '@suntek/ui';

/** Response shapes of umbrella-api `/v1/me/*` (docs/openapi/umbrella-api.json). */
export interface WorkspaceProduct {
  productKey: string;
  displayName: string;
  state: string;
  access: ProductAccess;
  maintenance: boolean;
  agreementPending: boolean;
  manifest: ProductUiManifest | null;
  manifestSha256: string | null;
}

export interface Workspace {
  organization: { organizationId: string; displayName: string; status: string };
  member: { membershipId: string; isOwner: boolean; isAdmin: boolean; mfa: boolean };
  products: WorkspaceProduct[];
  pendingAgreementCount: number;
}

export interface MemberAgreement {
  agreementId: string;
  productKey: string;
  productDisplayName: string;
  agreementKey: string;
  version: number;
  title: string | null;
  contentType: 'text/markdown' | 'application/pdf' | null;
  bodySha256: string;
  publishedAt: string | null;
  acceptedAt: string | null;
}

export interface AgreementContent {
  agreementId: string;
  contentType: 'text/markdown' | 'application/pdf';
  bodySha256: string;
  bodyBase64: string;
}
