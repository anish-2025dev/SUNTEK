/**
 * __SHORT__ UI module, mounted by the workspace shell (SUNTEK `@suntek/ui` product-host contract):
 * the shell loads the pinned entry with Subresource Integrity, and the module registers itself on
 * `globalThis.suntekShell`. Until the first pages ship, the module renders a placeholder so the
 * mount/unmount contract is exercised end to end.
 */
export interface ShellContext {
  productKey: string;
  basePath: string;
  organization: { organizationId: string; displayName: string };
  access: 'full' | 'read' | 'none';
  maintenance: boolean;
  navigate(path: string): void;
}

export interface ProductModule {
  mount(element: HTMLElement, context: ShellContext): (() => void) | undefined;
}

export const PRODUCT_KEY = '__PRODUCT_KEY__';

export const __short__Module: ProductModule = {
  mount(element, context) {
    const root = element.ownerDocument.createElement('section');
    root.setAttribute('data-testid', '__short__-root');
    const heading = element.ownerDocument.createElement('h1');
    // textContent only: organization names are tenant data and never parsed as HTML.
    heading.textContent = `HR — ${context.organization.displayName}`;
    root.append(heading);
    if (context.access !== 'full' || context.maintenance) {
      const note = element.ownerDocument.createElement('p');
      note.setAttribute('role', 'status');
      note.textContent = context.maintenance ? 'Maintenance: view only' : 'View only';
      root.append(note);
    }
    element.append(root);
    return () => {
      root.remove();
    };
  },
};

interface ShellGlobal {
  suntekShell?: { register(productKey: string, module: ProductModule): void };
}

/** Registers with the shell when loaded in the browser; a no-op elsewhere (tests, SSR). */
export function registerWithShell(g: ShellGlobal = globalThis as ShellGlobal): boolean {
  if (!g.suntekShell) return false;
  g.suntekShell.register(PRODUCT_KEY, __short__Module);
  return true;
}

registerWithShell();
