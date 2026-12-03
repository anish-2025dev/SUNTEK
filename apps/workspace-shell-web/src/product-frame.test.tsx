// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ProductLoadError,
  ProductRegistry,
  type ProductModule,
  type ShellContext,
} from '@suntek/ui';
import type { ProductUiManifest } from '@suntek/contracts';
import { ProductFrame } from './product-frame.js';

afterEach(cleanup);

function manifest(productKey: string): ProductUiManifest {
  return {
    schemaVersion: 1,
    productKey,
    version: '1.0.0',
    displayName: productKey,
    basePath: `/${productKey}/`,
    entry: 'app.js',
    integrity: `sha384-${'A'.repeat(64)}`,
    navigation: [{ path: '', label: 'Home' }],
    minShellVersion: '1.0.0',
  };
}

const context: Omit<ShellContext, 'basePath' | 'productKey'> = {
  organization: { organizationId: 'org', displayName: 'Acme' },
  access: 'full',
  maintenance: false,
  navigate: () => undefined,
};

/** A registry whose `load` is scripted per product, without touching the DOM loader. */
class FakeRegistry extends ProductRegistry {
  constructor(private readonly loads: Record<string, () => Promise<ProductModule>>) {
    super();
  }
  override load(_doc: Document, opts: { productKey: string }): Promise<ProductModule> {
    const fn = this.loads[opts.productKey];
    return fn ? fn() : Promise.reject(new ProductLoadError(opts.productKey, 'load_error'));
  }
}

function okModule(text: string, onUnmount = vi.fn()): ProductModule {
  return {
    mount(el) {
      el.textContent = text;
      return onUnmount;
    },
  };
}

describe('ProductFrame isolation (plan §8 exit gate)', () => {
  it('mounts the product into its own host and unmounts it on leave', async () => {
    const unmount = vi.fn();
    const registry = new FakeRegistry({
      alpha: () => Promise.resolve(okModule('alpha up', unmount)),
    });
    const view = render(
      <ProductFrame
        registry={registry}
        manifest={manifest('alpha')}
        context={context}
        displayName="Alpha"
      />,
    );
    expect(await screen.findByText('alpha up')).toBeTruthy();
    view.unmount();
    expect(unmount).toHaveBeenCalledOnce();
  });

  it('shows an isolated error card when one product fails while a sibling keeps working', async () => {
    const registry = new FakeRegistry({
      alpha: () => Promise.reject(new ProductLoadError('alpha', 'load_error')),
      beta: () => Promise.resolve(okModule('beta up')),
    });
    render(
      <>
        <ProductFrame
          registry={registry}
          manifest={manifest('alpha')}
          context={context}
          displayName="Alpha"
        />
        <ProductFrame
          registry={registry}
          manifest={manifest('beta')}
          context={context}
          displayName="Beta"
        />
      </>,
    );
    const card = await screen.findByTestId('product-error');
    expect(card.getAttribute('data-reason')).toBe('load_error');
    expect(card.textContent).toContain('Alpha is unavailable');
    expect(await screen.findByText('beta up')).toBeTruthy();
  });

  it('reports a timeout distinctly and recovers on retry', async () => {
    let calls = 0;
    const registry = new FakeRegistry({
      alpha: () =>
        ++calls === 1
          ? Promise.reject(new ProductLoadError('alpha', 'timeout'))
          : Promise.resolve(okModule('alpha back')),
    });
    render(
      <ProductFrame
        registry={registry}
        manifest={manifest('alpha')}
        context={context}
        displayName="Alpha"
      />,
    );
    const card = await screen.findByTestId('product-error');
    expect(card.getAttribute('data-reason')).toBe('timeout');
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('alpha back')).toBeTruthy();
    expect(screen.queryByTestId('product-error')).toBeNull();
  });

  it('contains a product that throws in mount', async () => {
    const registry = new FakeRegistry({
      alpha: () =>
        Promise.resolve({
          mount: () => {
            throw new Error('boom');
          },
        }),
    });
    await act(async () => {
      render(
        <ProductFrame
          registry={registry}
          manifest={manifest('alpha')}
          context={context}
          displayName="Alpha"
        />,
      );
      await Promise.resolve();
    });
    expect((await screen.findByTestId('product-error')).getAttribute('data-reason')).toBe(
      'mount_error',
    );
  });
});
