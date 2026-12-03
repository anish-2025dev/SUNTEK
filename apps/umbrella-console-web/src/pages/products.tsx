import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { Button, Field, Table, type ApiClient } from '@suntek/ui';
import type { Product } from '../api-types.js';
import { LoadMore, SelectField } from '../components.js';
import { useCommand } from '../lib/command.js';
import { ErrorBanner } from '../lib/errors.js';
import { usePaged } from '../lib/paged.js';

export function ProductsPage({ api }: { api: ApiClient }) {
  const list = usePaged<Product>(api, '/v1/admin/products');
  const [creating, setCreating] = useState(false);
  return (
    <section aria-labelledby="products-title">
      <header className="console-page-header">
        <h1 id="products-title">Products</h1>
        <Button
          onClick={() => {
            setCreating((v) => !v);
          }}
        >
          {creating ? 'Close form' : 'Register product'}
        </Button>
      </header>
      {creating ? <CreateProductForm api={api} /> : null}
      <ErrorBanner error={list.error} title="Products could not be loaded" />
      <Table
        caption="Products"
        rowKey={(p) => p.productId}
        rows={list.items}
        columns={[
          {
            key: 'name',
            header: 'Name',
            render: (p) => <Link to={`/products/${p.productKey}`}>{p.displayName}</Link>,
          },
          { key: 'key', header: 'Key', render: (p) => p.productKey },
          { key: 'mode', header: 'Integration', render: (p) => p.integrationMode },
          { key: 'status', header: 'Status', render: (p) => p.status },
          { key: 'version', header: 'Version', render: (p) => p.version },
        ]}
      />
      <LoadMore hasMore={list.hasMore} loading={list.loading} onMore={list.loadMore} />
    </section>
  );
}

function CreateProductForm({ api }: { api: ApiClient }) {
  const nav = useNavigate();
  const cmd = useCommand();
  const [productKey, setProductKey] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [mode, setMode] = useState<'first_party' | 'standalone'>('first_party');
  const [manifestUrl, setManifestUrl] = useState('');
  return (
    <form
      className="console-form"
      aria-label="Register product"
      onSubmit={(e) => {
        e.preventDefault();
        const body = {
          productKey,
          displayName,
          integrationMode: mode,
          ...(manifestUrl ? { manifestUrl } : {}),
        };
        void cmd
          .run(body, (idempotencyKey) =>
            api.post<Product>('/v1/admin/products', body, { idempotencyKey }),
          )
          .then((r) => {
            if (r.ok) void nav(`/products/${r.value.productKey}`);
          });
      }}
    >
      <Field
        label="Product key"
        required
        pattern="[a-z][a-z0-9-]{1,47}"
        value={productKey}
        onChange={(e) => {
          setProductKey(e.target.value);
        }}
      />
      <Field
        label="Display name"
        required
        value={displayName}
        onChange={(e) => {
          setDisplayName(e.target.value);
        }}
      />
      <SelectField
        label="Integration"
        options={['first_party', 'standalone']}
        value={mode}
        onChange={(e) => {
          setMode(e.target.value === 'standalone' ? 'standalone' : 'first_party');
        }}
      />
      <Field
        label="Manifest URL"
        type="url"
        required={mode === 'first_party'}
        hint="HTTPS. Required for first-party products."
        value={manifestUrl}
        onChange={(e) => {
          setManifestUrl(e.target.value);
        }}
      />
      <ErrorBanner error={cmd.error} title="Registration failed" />
      <Button type="submit" busy={cmd.busy}>
        Register
      </Button>
    </form>
  );
}
