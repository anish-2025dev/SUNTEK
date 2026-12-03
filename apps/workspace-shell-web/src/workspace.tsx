import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, NavLink, Route, Routes, useNavigate, useParams } from 'react-router';
import {
  ApiError,
  Banner,
  Button,
  EmptyState,
  type ApiClient,
  type ProductRegistry,
} from '@suntek/ui';
import { AgreementGate } from './agreement-gate.js';
import { canAdminister, OrganizationArea } from './org/organization.js';
import type { Workspace, WorkspaceProduct } from './api-types.js';
import { productGate } from './gate.js';
import { ProductFrame } from './product-frame.js';
import type { OrganizationSummary } from './session.js';

type Load =
  | { kind: 'loading' }
  | { kind: 'ready'; workspace: Workspace }
  | { kind: 'suspended' }
  | { kind: 'error'; retryAfter?: number | undefined };

function useWorkspace(api: ApiClient, onSessionLost: () => void) {
  const [state, setState] = useState<Load>({ kind: 'loading' });
  const reload = useCallback(() => {
    api
      .get<Workspace>('/v1/me/workspace')
      .then((workspace) => {
        setState({ kind: 'ready', workspace });
      })
      .catch((err: unknown) => {
        if (err instanceof ApiError && err.code === 'ORGANIZATION_SUSPENDED') {
          setState({ kind: 'suspended' });
        } else if (err instanceof ApiError && err.status === 401) {
          onSessionLost();
        } else {
          setState({
            kind: 'error',
            retryAfter: err instanceof ApiError ? err.retryAfterSeconds : undefined,
          });
        }
      });
  }, [api, onSessionLost]);
  useEffect(() => {
    reload();
    // Entitlements change server-side (toggles, agreements, suspension): refresh on focus.
    const onFocus = () => {
      reload();
    };
    window.addEventListener('focus', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
    };
  }, [reload]);
  return { state, reload };
}

function ProductPage({
  api,
  registry,
  workspace,
  reload,
}: {
  api: ApiClient;
  registry: ProductRegistry;
  workspace: Workspace;
  reload: () => void;
}) {
  const { productKey = '' } = useParams();
  const nav = useNavigate();
  const product = workspace.products.find((p) => p.productKey === productKey);
  const navigate = useCallback(
    (path: string) => {
      void nav(`/w/${productKey}/${path.replace(/^\/+/, '')}`);
    },
    [nav, productKey],
  );
  const organization = useMemo(
    () => ({
      organizationId: workspace.organization.organizationId,
      displayName: workspace.organization.displayName,
    }),
    [workspace.organization.organizationId, workspace.organization.displayName],
  );
  if (!product) {
    return (
      <EmptyState title="Product not found">
        Your organization does not use this product.
      </EmptyState>
    );
  }
  const gate = productGate(product);
  switch (gate.kind) {
    case 'agreement_pending':
      return (
        <AgreementGate
          api={api}
          workspace={workspace}
          productKey={product.productKey}
          productName={product.displayName}
          onChanged={reload}
        />
      );
    case 'maintenance':
      return (
        <div data-testid="product-maintenance">
          <Banner tone="warning" title={`${product.displayName} is under maintenance`}>
            <p>It will be back shortly. Your data is safe.</p>
          </Banner>
        </div>
      );
    case 'suspended':
      return (
        <div data-testid="product-suspended">
          <Banner tone="danger" title={`${product.displayName} is not available`}>
            <p>Access to this product is suspended for your organization. Contact your owner.</p>
          </Banner>
        </div>
      );
    case 'not_installed':
      return (
        <div data-testid="product-not-installed">
          <EmptyState title={`${product.displayName} is not available yet`} />
        </div>
      );
    case 'mount':
      return (
        <>
          {gate.readOnly ? (
            <div data-testid="product-read-only">
              <Banner tone="warning" title="Read-only access">
                <p>You can view data but not make changes. Contact your owner about billing.</p>
              </Banner>
            </div>
          ) : null}
          {product.manifest ? (
            <ProductFrame
              registry={registry}
              manifest={product.manifest}
              displayName={product.displayName}
              context={{
                organization,
                access: product.access,
                maintenance: product.maintenance,
                navigate,
              }}
            />
          ) : null}
        </>
      );
  }
}

function Home({ workspace }: { workspace: Workspace }) {
  if (workspace.products.length === 0) {
    return (
      <EmptyState title="No products yet">Your organization has no products enabled.</EmptyState>
    );
  }
  return (
    <section aria-labelledby="home-title">
      <h1 id="home-title">{workspace.organization.displayName}</h1>
      {workspace.pendingAgreementCount > 0 ? (
        <Banner tone="warning" title="Agreements are waiting for acceptance" />
      ) : null}
      <ul className="shell-tiles">
        {workspace.products.map((p) => (
          <li key={p.productKey}>
            <Link to={`/w/${p.productKey}/`}>{p.displayName}</Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

function ProductNav({ product }: { product: WorkspaceProduct }) {
  return (
    <li>
      <NavLink to={`/w/${product.productKey}/`} end={false}>
        {product.displayName}
      </NavLink>
      {product.manifest && product.manifest.navigation.length > 1 ? (
        <ul>
          {product.manifest.navigation.map((n) => (
            <li key={n.path}>
              <NavLink to={`/w/${product.productKey}/${n.path}`}>{n.label}</NavLink>
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}

export function WorkspaceView({
  api,
  registry,
  organizationId,
  organizations,
  onSwitch,
  onSignOut,
  onSessionLost,
}: {
  api: ApiClient;
  registry: ProductRegistry;
  organizationId: string;
  organizations: OrganizationSummary[];
  onSwitch: (organizationId: string) => Promise<void>;
  onSignOut: () => void;
  onSessionLost: () => void;
}) {
  const { state, reload } = useWorkspace(api, onSessionLost);
  const nav = useNavigate();
  const [switching, setSwitching] = useState(false);

  const header = (
    <header className="shell-header">
      <strong>Suntek</strong>
      {organizations.length > 1 ? (
        <label>
          Organization{' '}
          <select
            value={organizationId}
            disabled={switching}
            onChange={(e) => {
              setSwitching(true);
              onSwitch(e.target.value)
                .then(() => nav('/'))
                .catch(() => undefined)
                .finally(() => {
                  setSwitching(false);
                });
            }}
          >
            {organizations.map((o) => (
              <option key={o.organizationId} value={o.organizationId}>
                {o.displayName}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <Button variant="secondary" onClick={onSignOut}>
        Sign out
      </Button>
    </header>
  );

  if (state.kind === 'loading')
    return (
      <>
        {header}
        <p role="status">Loading your workspace…</p>
      </>
    );
  if (state.kind === 'suspended') {
    return (
      <>
        {header}
        <main data-testid="org-suspended">
          <Banner tone="danger" title="This organization is suspended">
            <p>Contact Suntek support or your organization owner.</p>
          </Banner>
        </main>
      </>
    );
  }
  if (state.kind === 'error') {
    return (
      <>
        {header}
        <main>
          <Banner tone="danger" title="Your workspace could not be loaded">
            <Button variant="secondary" onClick={reload}>
              Try again
            </Button>
          </Banner>
        </main>
      </>
    );
  }
  const { workspace } = state;
  return (
    <>
      {header}
      <div className="shell-body">
        <nav aria-label="Products" className="shell-nav">
          <ul>
            <li>
              <NavLink to="/" end>
                Home
              </NavLink>
            </li>
            {workspace.products.map((p) => (
              <ProductNav key={p.productKey} product={p} />
            ))}
            {canAdminister(workspace) ? (
              <li>
                <NavLink to="/org/members">Organization</NavLink>
              </li>
            ) : null}
          </ul>
        </nav>
        <main
          className="shell-main"
          data-testid="workspace"
          data-org={workspace.organization.organizationId}
        >
          <Routes>
            <Route path="/" element={<Home workspace={workspace} />} />
            <Route
              path="/w/:productKey/*"
              element={
                <ProductPage api={api} registry={registry} workspace={workspace} reload={reload} />
              }
            />
            <Route path="/org/*" element={<OrganizationArea api={api} workspace={workspace} />} />
            <Route path="*" element={<EmptyState title="Page not found" />} />
          </Routes>
        </main>
      </div>
    </>
  );
}
