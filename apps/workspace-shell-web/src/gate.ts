import type { WorkspaceProduct } from './api-types.js';

/**
 * What the shell shows for a product before (or instead of) mounting it (plan U3). Order matters:
 * the most restrictive state wins, mirroring the entitlement guard's denial order.
 */
export type ProductGate =
  | { kind: 'not_installed' }
  | { kind: 'suspended' }
  | { kind: 'maintenance' }
  | { kind: 'agreement_pending' }
  | { kind: 'mount'; readOnly: boolean };

export function productGate(p: WorkspaceProduct): ProductGate {
  if (p.agreementPending) return { kind: 'agreement_pending' };
  if (p.maintenance) return { kind: 'maintenance' };
  if (p.access === 'none') return { kind: 'suspended' };
  if (!p.manifest) return { kind: 'not_installed' };
  return { kind: 'mount', readOnly: p.access === 'read' };
}
