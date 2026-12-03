// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { ProductLoadError, ProductRegistry, installShellRegistry } from './product-host.js';

const INTEGRITY = `sha384-${'A'.repeat(64)}`;
const spec = (productKey: string, timeoutMs = 1000) => ({
  productKey,
  src: `/${productKey}/assets/app.js`,
  integrity: INTEGRITY,
  timeoutMs,
});

function script(productKey: string): HTMLScriptElement {
  const s = document.querySelector<HTMLScriptElement>(
    `script[data-suntek-product="${productKey}"]`,
  );
  if (!s) throw new Error('no script');
  return s;
}

describe('product loader (SRI module + self-registration)', () => {
  it('injects a module script with integrity and resolves once the module registers', async () => {
    const r = new ProductRegistry();
    const p = r.load(document, spec('alpha'));
    const s = script('alpha');
    expect(s.type).toBe('module');
    expect(s.integrity).toBe(INTEGRITY);
    expect(s.getAttribute('crossorigin')).toBe('anonymous');
    const mod = { mount: vi.fn(() => undefined) };
    r.register('alpha', mod);
    s.dispatchEvent(new Event('load'));
    await expect(p).resolves.toBe(mod);
    // Loading again reuses the same promise (no second script).
    expect(r.load(document, spec('alpha'))).toBe(p);
  });

  it('rejects on script error (down, 404, integrity mismatch) and allows a later retry', async () => {
    const r = new ProductRegistry();
    const p = r.load(document, spec('beta'));
    script('beta').dispatchEvent(new Event('error'));
    await expect(p).rejects.toEqual(new ProductLoadError('beta', 'load_error'));
    expect(document.querySelector('script[data-suntek-product="beta"]')).toBeNull();
    const again = r.load(document, spec('beta'));
    expect(again).not.toBe(p);
    r.register('beta', { mount: () => undefined });
    await expect(again).resolves.toBeDefined();
  });

  it('rejects a module that loads but never registers, and times out a hung load', async () => {
    const r = new ProductRegistry();
    const p = r.load(document, spec('gamma'));
    script('gamma').dispatchEvent(new Event('load'));
    await expect(p).rejects.toMatchObject({ reason: 'invalid_module' });
    vi.useFakeTimers();
    try {
      const hung = r.load(document, spec('delta', 500));
      vi.advanceTimersByTime(600);
      await expect(hung).rejects.toMatchObject({ reason: 'timeout' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores malformed registrations and installs one page-wide registry', () => {
    const target = {};
    const a = installShellRegistry(target);
    expect(installShellRegistry(target)).toBe(a);
    a.register('x', {} as never);
    expect(a.get('x')).toBeUndefined();
  });
});
