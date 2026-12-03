import { describe, expect, it } from 'vitest';
import type { WorkspaceProduct } from './api-types.js';
import { productGate } from './gate.js';

const manifest = {
  schemaVersion: 1 as const,
  productKey: 'e2e-alpha',
  version: '1.0.0',
  displayName: 'Alpha',
  basePath: '/e2e-alpha/',
  entry: 'app.js',
  integrity: `sha384-${'A'.repeat(64)}`,
  navigation: [{ path: '', label: 'Home' }],
  minShellVersion: '1.0.0',
};

function product(over: Partial<WorkspaceProduct>): WorkspaceProduct {
  return {
    productKey: 'e2e-alpha',
    displayName: 'Alpha',
    state: 'active',
    access: 'full',
    maintenance: false,
    agreementPending: false,
    manifest,
    manifestSha256: 'a'.repeat(64),
    ...over,
  };
}

describe('productGate (plan U3)', () => {
  it('mounts an active product with full access', () => {
    expect(productGate(product({}))).toEqual({ kind: 'mount', readOnly: false });
  });

  it('mounts read-only for read access', () => {
    expect(productGate(product({ access: 'read' }))).toEqual({ kind: 'mount', readOnly: true });
  });

  it('blocks on a pending agreement before anything else', () => {
    expect(
      productGate(product({ agreementPending: true, maintenance: true, access: 'none' })),
    ).toEqual({ kind: 'agreement_pending' });
  });

  it('shows maintenance before suspension', () => {
    expect(productGate(product({ maintenance: true, access: 'none' }))).toEqual({
      kind: 'maintenance',
    });
  });

  it('never mounts a product without access', () => {
    expect(productGate(product({ access: 'none' }))).toEqual({ kind: 'suspended' });
  });

  it('does not mount a product with no pinned manifest', () => {
    expect(productGate(product({ manifest: null }))).toEqual({ kind: 'not_installed' });
  });
});
