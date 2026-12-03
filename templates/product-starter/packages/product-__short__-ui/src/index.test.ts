// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { productAccessCatalog } from '@suntek/contracts';
import { __SHORT___ACCESS_CATALOG } from './access-catalog.js';
import { __short__Module, PRODUCT_KEY, registerWithShell, type ShellContext } from './index.js';

const ctx = (over: Partial<ShellContext> = {}): ShellContext => ({
  productKey: PRODUCT_KEY,
  basePath: '/__PRODUCT_KEY__/',
  organization: {
    organizationId: '0195d3a0-0000-7000-8000-000000000001',
    displayName: '<b>Acme</b>',
  },
  access: 'full',
  maintenance: false,
  navigate: () => undefined,
  ...over,
});

describe('__SHORT__ shell module', () => {
  it('mounts, renders tenant text safely and unmounts cleanly', () => {
    const el = document.createElement('div');
    const unmount = __short__Module.mount(el, ctx());
    expect(el.querySelector('[data-testid="__short__-root"] h1')?.textContent).toBe('HR — <b>Acme</b>');
    expect(el.querySelector('b')).toBeNull();
    unmount?.();
    expect(el.childElementCount).toBe(0);
  });

  it('shows a view-only notice for read access and maintenance', () => {
    const el = document.createElement('div');
    __short__Module.mount(el, ctx({ access: 'read' }));
    expect(el.querySelector('[role="status"]')?.textContent).toBe('View only');
    const m = document.createElement('div');
    __short__Module.mount(m, ctx({ maintenance: true }));
    expect(m.querySelector('[role="status"]')?.textContent).toBe('Maintenance: view only');
  });

  it('registers under its product key only when a shell is present', () => {
    const register = vi.fn();
    expect(registerWithShell({ suntekShell: { register } })).toBe(true);
    expect(register).toHaveBeenCalledWith('__PRODUCT_KEY__', __short__Module);
    expect(registerWithShell({})).toBe(false);
  });
});

describe('__SHORT__ access catalog', () => {
  it('satisfies the strict SUNTEK contract for this product', () => {
    expect(productAccessCatalog.safeParse(__SHORT___ACCESS_CATALOG).success).toBe(true);
    expect(__SHORT___ACCESS_CATALOG.productKey).toBe(PRODUCT_KEY);
  });
});
