/**
 * Product UI module contract (plan §8, ADR 0011 D20). The shell loads a product's pinned entry as
 * `<script type="module" integrity=…>` from the same origin (dynamic `import()` cannot carry SRI and
 * `blob:` would break CSP `script-src 'self'`). On evaluation the module registers itself:
 *
 *   globalThis.suntekShell.register('suntek-hrs', { mount(el, ctx) { …; return () => {…} } })
 */
export type ProductAccess = 'full' | 'read' | 'none';

export interface ShellContext {
  productKey: string;
  basePath: string;
  organization: { organizationId: string; displayName: string };
  access: ProductAccess;
  maintenance: boolean;
  /** Navigate inside the product (path relative to `basePath`). */
  navigate(path: string): void;
}

export interface ProductModule {
  mount(element: HTMLElement, context: ShellContext): (() => void) | undefined;
}

export interface ShellRegistry {
  register(productKey: string, module: ProductModule): void;
}

export type LoadFailure = 'load_error' | 'timeout' | 'invalid_module';

export class ProductLoadError extends Error {
  constructor(
    readonly productKey: string,
    readonly reason: LoadFailure,
  ) {
    super(`Product ${productKey} failed to load (${reason})`);
    this.name = 'ProductLoadError';
  }
}

interface Waiter {
  resolve: (m: ProductModule) => void;
}

/** Holds registered modules and pending loads. One per page (installed on `globalThis`). */
export class ProductRegistry implements ShellRegistry {
  private readonly modules = new Map<string, ProductModule>();
  private readonly waiters = new Map<string, Waiter[]>();
  private readonly loading = new Map<string, Promise<ProductModule>>();

  register(productKey: string, module: ProductModule): void {
    // Called by untrusted product code: validate the shape at runtime.
    const m = module as Partial<ProductModule> | null | undefined;
    if (typeof productKey !== 'string' || typeof m?.mount !== 'function') return;
    this.modules.set(productKey, module);
    for (const w of this.waiters.get(productKey) ?? []) w.resolve(module);
    this.waiters.delete(productKey);
  }

  get(productKey: string): ProductModule | undefined {
    return this.modules.get(productKey);
  }

  /**
   * Loads `src` with SRI once per (product, src, integrity). A failed load is forgotten so a later
   * attempt (product back up) retries; the failed `<script>` element is removed.
   */
  load(
    doc: Document,
    spec: { productKey: string; src: string; integrity: string; timeoutMs?: number },
  ): Promise<ProductModule> {
    const id = `${spec.productKey}|${spec.src}|${spec.integrity}`;
    const known = this.loading.get(id);
    if (known) return known;
    const p = new Promise<ProductModule>((resolve, reject) => {
      const script = doc.createElement('script');
      let settled = false;
      const finish = (err: ProductLoadError | null, m?: ProductModule) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          script.remove();
          this.loading.delete(id);
          reject(err);
        } else if (m) resolve(m);
      };
      const timer = setTimeout(() => {
        finish(new ProductLoadError(spec.productKey, 'timeout'));
      }, spec.timeoutMs ?? 10_000);
      const list = this.waiters.get(spec.productKey) ?? [];
      list.push({
        resolve: (m) => {
          finish(null, m);
        },
      });
      this.waiters.set(spec.productKey, list);
      script.type = 'module';
      script.src = spec.src;
      script.integrity = spec.integrity;
      script.crossOrigin = 'anonymous';
      script.dataset.suntekProduct = spec.productKey;
      script.addEventListener('error', () => {
        finish(new ProductLoadError(spec.productKey, 'load_error'));
      });
      script.addEventListener('load', () => {
        // Module scripts run before `load`; a module that never registered is invalid.
        queueMicrotask(() => {
          const m = this.modules.get(spec.productKey);
          finish(m ? null : new ProductLoadError(spec.productKey, 'invalid_module'), m);
        });
      });
      doc.head.appendChild(script);
    });
    this.loading.set(id, p);
    return p;
  }
}

/** Installs the page-wide registry as `globalThis.suntekShell` (idempotent). */
export function installShellRegistry(target: object = globalThis): ProductRegistry {
  const g = target as { suntekShell?: unknown };
  if (g.suntekShell instanceof ProductRegistry) return g.suntekShell;
  const registry = new ProductRegistry();
  Object.defineProperty(g, 'suntekShell', {
    value: registry,
    configurable: false,
    writable: false,
  });
  return registry;
}
