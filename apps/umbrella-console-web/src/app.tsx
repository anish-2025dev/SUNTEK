import { useCallback, useEffect, useState } from 'react';
import { BrowserRouter, Navigate, NavLink, Route, Routes } from 'react-router';
import { Banner, Button, EmptyState } from '@suntek/ui';
import { AuditPage } from './pages/audit.js';
import { OrganizationDetailPage } from './pages/organization-detail.js';
import { OrganizationsPage } from './pages/organizations.js';
import { ProductDetailPage } from './pages/product-detail.js';
import { ProductsPage } from './pages/products.js';
import { WebhooksPage } from './pages/webhooks.js';
import type { OperatorSession } from './session.js';
import { SignIn } from './sign-in.js';

type State =
  { kind: 'loading' } | { kind: 'signed_out'; notice?: string } | { kind: 'in' } | { kind: 'down' };

export function App({ session }: { session: OperatorSession }) {
  const [state, setState] = useState<State>({ kind: 'loading' });
  const resume = useCallback(() => {
    setState({ kind: 'loading' });
    session
      .resume()
      .then((ok) => {
        setState(ok ? { kind: 'in' } : { kind: 'signed_out' });
      })
      .catch(() => {
        setState({ kind: 'down' });
      });
  }, [session]);
  useEffect(() => {
    resume();
  }, [resume]);

  switch (state.kind) {
    case 'loading':
      return <p role="status">Loading…</p>;
    case 'down':
      return (
        <main className="console-auth">
          <Banner tone="danger" title="The console is not reachable right now">
            <Button variant="secondary" onClick={resume}>
              Try again
            </Button>
          </Banner>
        </main>
      );
    case 'signed_out':
      return (
        <SignIn
          session={session}
          notice={state.notice}
          onSignedIn={() => {
            setState({ kind: 'in' });
          }}
        />
      );
    case 'in':
      return (
        <BrowserRouter>
          <header className="console-header">
            <strong>Suntek console</strong>
            <nav aria-label="Console">
              <NavLink to="/organizations">Organizations</NavLink>
              <NavLink to="/products">Products</NavLink>
              <NavLink to="/webhooks">Webhooks</NavLink>
              <NavLink to="/audit">Audit log</NavLink>
            </nav>
            <Button
              variant="secondary"
              onClick={() => {
                void session.logout().finally(() => {
                  setState({ kind: 'signed_out', notice: 'You have signed out.' });
                });
              }}
            >
              Sign out
            </Button>
          </header>
          <main className="console-main">
            <Routes>
              <Route path="/" element={<Navigate to="/organizations" replace />} />
              <Route path="/organizations" element={<OrganizationsPage api={session.api} />} />
              <Route
                path="/organizations/:orgId"
                element={<OrganizationDetailPage api={session.api} />}
              />
              <Route path="/products" element={<ProductsPage api={session.api} />} />
              <Route
                path="/products/:productKey"
                element={<ProductDetailPage api={session.api} />}
              />
              <Route path="/webhooks" element={<WebhooksPage api={session.api} />} />
              <Route path="/audit" element={<AuditPage api={session.api} />} />
              <Route path="*" element={<EmptyState title="Page not found" />} />
            </Routes>
          </main>
        </BrowserRouter>
      );
  }
}
