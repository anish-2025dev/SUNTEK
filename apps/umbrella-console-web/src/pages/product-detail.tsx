import { useCallback, useEffect, useState } from 'react';
import { useParams } from 'react-router';
import { PRODUCT_STATUSES, productUiManifest, type ProductStatus } from '@suntek/contracts';
import { Banner, Button, Dialog, Field, Table, type ApiClient } from '@suntek/ui';
import type { Agreement, AgreementContent, Manifest, Plan, Product } from '../api-types.js';
import { LoadMore, SelectField, TextAreaField, when } from '../components.js';
import { useCommand } from '../lib/command.js';
import { REASON_CODE } from '../lib/conflict.js';
import { ErrorBanner } from '../lib/errors.js';
import { fromBase64, readAgreementFile, sha256Hex, type AgreementFile } from '../lib/files.js';
import { usePaged } from '../lib/paged.js';

const enc = encodeURIComponent;

export function ProductDetailPage({ api }: { api: ApiClient }) {
  const { productKey = '' } = useParams();
  const base = `/v1/admin/products/${enc(productKey)}`;
  const [product, setProduct] = useState<Product | null>(null);
  const [error, setError] = useState<unknown>(null);
  const reload = useCallback(() => {
    api
      .get<Product>(base)
      .then((p) => {
        setProduct(p);
        setError(null);
      })
      .catch((err: unknown) => {
        setError(err);
      });
  }, [api, base]);
  useEffect(() => {
    reload();
  }, [reload]);
  if (!product) {
    return error ? (
      <ErrorBanner error={error} title="Product could not be loaded" />
    ) : (
      <p role="status">Loading…</p>
    );
  }
  return (
    <section
      aria-labelledby="product-title"
      data-testid="product-detail"
      data-status={product.status}
    >
      <h1 id="product-title">{product.displayName}</h1>
      <p className="console-muted">
        {product.productKey} · {product.integrationMode} · status <strong>{product.status}</strong>{' '}
        · version {product.version}
      </p>
      <ProductStatusForm api={api} base={base} product={product} onChanged={reload} />
      <Plans api={api} base={base} />
      {product.integrationMode === 'first_party' ? (
        <Manifests api={api} base={base} product={product} onChanged={reload} />
      ) : null}
      <Agreements api={api} base={base} />
    </section>
  );
}

function ProductStatusForm({
  api,
  base,
  product,
  onChanged,
}: {
  api: ApiClient;
  base: string;
  product: Product;
  onChanged: () => void;
}) {
  const cmd = useCommand();
  const options = PRODUCT_STATUSES.filter((s) => s !== product.status && s !== 'draft');
  const [status, setStatus] = useState<ProductStatus>(options[0] ?? 'active');
  const [reasonCode, setReasonCode] = useState('');
  if (options.length === 0) return null;
  const target = options.includes(status) ? status : (options[0] ?? status);
  return (
    <form
      className="console-form console-inline"
      aria-label="Product status"
      onSubmit={(e) => {
        e.preventDefault();
        const body = { status: target, expectedVersion: product.version, reasonCode };
        void cmd
          .run(body, (idempotencyKey) => api.patch(`${base}/status`, body, { idempotencyKey }))
          .then(() => {
            onChanged();
          });
      }}
    >
      <SelectField
        label="Product status"
        options={options}
        value={target}
        onChange={(e) => {
          setStatus(e.target.value as ProductStatus);
        }}
      />
      <Field
        label="Reason code"
        required
        pattern={REASON_CODE.source.slice(1, -1)}
        value={reasonCode}
        onChange={(e) => {
          setReasonCode(e.target.value.toUpperCase());
        }}
      />
      <Button type="submit" busy={cmd.busy}>
        Change status
      </Button>
      <ErrorBanner error={cmd.error} />
    </form>
  );
}

function Plans({ api, base }: { api: ApiClient; base: string }) {
  const [plans, setPlans] = useState<Plan[]>([]);
  const [error, setError] = useState<unknown>(null);
  const reload = useCallback(() => {
    api
      .get<{ items: Plan[] }>(`${base}/plans`)
      .then((r) => {
        setPlans(r.items);
      })
      .catch((err: unknown) => {
        setError(err);
      });
  }, [api, base]);
  useEffect(() => {
    reload();
  }, [reload]);
  const cmd = useCommand();
  const [f, setF] = useState({
    planKey: '',
    displayName: '',
    currency: 'INR',
    priceMinor: '0',
    interval: 'free',
  });
  return (
    <section aria-labelledby="plans-title">
      <h2 id="plans-title">Plans</h2>
      <ErrorBanner error={error} />
      <Table
        caption="Plans"
        rowKey={(p) => p.planId}
        rows={plans}
        columns={[
          { key: 'key', header: 'Key', render: (p) => p.planKey },
          { key: 'name', header: 'Name', render: (p) => p.displayName },
          {
            key: 'price',
            header: 'Price (minor units)',
            render: (p) => `${p.priceMinor} ${p.currency}`,
          },
          { key: 'interval', header: 'Interval', render: (p) => p.billingInterval },
          {
            key: 'days',
            header: 'Trial / grace / read-only days',
            render: (p) =>
              `${String(p.trialDays)} / ${String(p.graceDays)} / ${String(p.readOnlyDays)}`,
          },
        ]}
      />
      <form
        className="console-form console-inline"
        aria-label="Create plan"
        onSubmit={(e) => {
          e.preventDefault();
          const body = {
            planKey: f.planKey,
            displayName: f.displayName,
            currency: f.currency,
            priceMinor: f.priceMinor,
            billingInterval: f.interval,
          };
          void cmd
            .run(body, (idempotencyKey) => api.post(`${base}/plans`, body, { idempotencyKey }))
            .then((r) => {
              if (r.ok) reload();
            });
        }}
      >
        <Field
          label="Plan key"
          required
          pattern="[a-z][a-z0-9-]{1,47}"
          value={f.planKey}
          onChange={(e) => {
            setF({ ...f, planKey: e.target.value });
          }}
        />
        <Field
          label="Plan name"
          required
          value={f.displayName}
          onChange={(e) => {
            setF({ ...f, displayName: e.target.value });
          }}
        />
        <Field
          label="Currency"
          required
          pattern="[A-Z]{3}"
          value={f.currency}
          onChange={(e) => {
            setF({ ...f, currency: e.target.value.toUpperCase() });
          }}
        />
        <Field
          label="Price (minor units)"
          required
          inputMode="numeric"
          pattern="(0|[1-9][0-9]{0,17})"
          hint="Integer paise/cents, e.g. 49900 for 499.00. Never a decimal."
          value={f.priceMinor}
          onChange={(e) => {
            setF({ ...f, priceMinor: e.target.value.trim() });
          }}
        />
        <SelectField
          label="Billing interval"
          options={['free', 'month', 'year', 'one_time']}
          value={f.interval}
          onChange={(e) => {
            setF({ ...f, interval: e.target.value });
          }}
        />
        <Button type="submit" busy={cmd.busy}>
          Create plan
        </Button>
        <ErrorBanner error={cmd.error} />
      </form>
    </section>
  );
}

/** Parse and validate a manifest exactly as the server will (strict `productUiManifest`). */
export function parseManifest(
  text: string,
  productKey: string,
): { ok: true; manifest: unknown } | { ok: false; errors: string[] } {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, errors: ['Not valid JSON.'] };
  }
  const r = productUiManifest.safeParse(json);
  if (!r.success) {
    return {
      ok: false,
      errors: r.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
    };
  }
  if (r.data.productKey !== productKey)
    return { ok: false, errors: [`productKey must be ${productKey}`] };
  return { ok: true, manifest: r.data };
}

function Manifests({
  api,
  base,
  product,
  onChanged,
}: {
  api: ApiClient;
  base: string;
  product: Product;
  onChanged: () => void;
}) {
  const list = usePaged<Manifest>(api, `${base}/manifests`);
  const upload = useCommand();
  const activate = useCommand();
  const [text, setText] = useState('');
  const [invalid, setInvalid] = useState<string[]>([]);
  return (
    <section aria-labelledby="manifests-title">
      <h2 id="manifests-title">UI manifests</h2>
      <ErrorBanner error={list.error} />
      <Table
        caption="Manifests"
        rowKey={(m) => m.manifestId}
        rows={list.items}
        columns={[
          { key: 'v', header: 'Version', render: (m) => m.manifest.version },
          {
            key: 'entry',
            header: 'Entry',
            render: (m) => `${m.manifest.basePath}${m.manifest.entry}`,
          },
          {
            key: 'sha',
            header: 'SHA-256',
            render: (m) => <code>{m.manifestSha256.slice(0, 16)}…</code>,
          },
          { key: 'at', header: 'Uploaded', render: (m) => when(m.createdAt) },
          {
            key: 'active',
            header: 'Active',
            render: (m) =>
              m.active ? (
                <strong>active</strong>
              ) : (
                <Button
                  variant="secondary"
                  busy={activate.busy}
                  onClick={() => {
                    const body = { expectedVersion: product.version };
                    void activate
                      .run({ ...body, m: m.manifestId }, (idempotencyKey) =>
                        api.post(`${base}/manifests/${enc(m.manifestId)}/activate`, body, {
                          idempotencyKey,
                        }),
                      )
                      .then(() => {
                        onChanged();
                        list.reload();
                      });
                  }}
                >
                  Activate
                </Button>
              ),
          },
        ]}
      />
      <LoadMore hasMore={list.hasMore} loading={list.loading} onMore={list.loadMore} />
      <ErrorBanner error={activate.error} title="Activation failed" />
      <form
        className="console-form"
        aria-label="Upload manifest"
        onSubmit={(e) => {
          e.preventDefault();
          const parsed = parseManifest(text, product.productKey);
          if (!parsed.ok) {
            setInvalid(parsed.errors);
            return;
          }
          setInvalid([]);
          const body = { manifest: parsed.manifest };
          void upload
            .run(body, (idempotencyKey) => api.post(`${base}/manifests`, body, { idempotencyKey }))
            .then((r) => {
              if (r.ok) {
                setText('');
                list.reload();
              }
            });
        }}
      >
        <TextAreaField
          label="Manifest JSON (from the product's CI)"
          rows={8}
          required
          value={text}
          onChange={(e) => {
            setText(e.target.value);
          }}
        />
        {invalid.length > 0 ? (
          <Banner tone="danger" title="The manifest is not valid" testId="manifest-invalid">
            <ul>
              {invalid.map((m) => (
                <li key={m}>{m}</li>
              ))}
            </ul>
          </Banner>
        ) : null}
        <ErrorBanner error={upload.error} title="Upload failed" />
        <Button type="submit" busy={upload.busy}>
          Upload manifest
        </Button>
      </form>
    </section>
  );
}

function Agreements({ api, base }: { api: ApiClient; base: string }) {
  const list = usePaged<Agreement>(api, `${base}/agreements`);
  const create = useCommand();
  const publish = useCommand();
  const [agreementKey, setAgreementKey] = useState('');
  const [title, setTitle] = useState('');
  const [file, setFile] = useState<AgreementFile | null>(null);
  const [viewing, setViewing] = useState<Agreement | null>(null);
  return (
    <section aria-labelledby="agreements-title">
      <h2 id="agreements-title">Agreements</h2>
      <ErrorBanner error={list.error} />
      <Table
        caption="Agreements"
        rowKey={(a) => a.agreementId}
        rows={list.items}
        columns={[
          { key: 'key', header: 'Key', render: (a) => a.agreementKey },
          { key: 'v', header: 'Version', render: (a) => a.version },
          { key: 'title', header: 'Title', render: (a) => a.title ?? '—' },
          {
            key: 'status',
            header: 'Status',
            render: (a) => (
              <span data-testid={`agreement-status-${a.agreementKey}-${String(a.version)}`}>
                {a.status}
              </span>
            ),
          },
          { key: 'published', header: 'Published', render: (a) => when(a.publishedAt) },
          {
            key: 'actions',
            header: 'Actions',
            render: (a) => (
              <>
                <Button
                  variant="secondary"
                  onClick={() => {
                    setViewing(a);
                  }}
                >
                  View
                </Button>{' '}
                {a.status === 'draft' ? (
                  <Button
                    busy={publish.busy}
                    onClick={() => {
                      void publish
                        .run({ publish: a.agreementId }, (idempotencyKey) =>
                          api.post(`${base}/agreements/${enc(a.agreementId)}/publish`, undefined, {
                            idempotencyKey,
                          }),
                        )
                        .then(() => {
                          list.reload();
                        });
                    }}
                  >
                    Publish v{a.version}
                  </Button>
                ) : null}
              </>
            ),
          },
        ]}
      />
      <LoadMore hasMore={list.hasMore} loading={list.loading} onMore={list.loadMore} />
      <ErrorBanner error={publish.error} title="Publishing failed" />
      <AgreementViewer
        api={api}
        base={base}
        agreement={viewing}
        onClose={() => {
          setViewing(null);
        }}
      />
      <form
        className="console-form"
        aria-label="Upload agreement"
        onSubmit={(e) => {
          e.preventDefault();
          if (!file?.ok) return;
          const body = {
            agreementKey,
            title,
            contentType: file.contentType,
            bodyBase64: file.bodyBase64,
          };
          void create
            .run(body, (idempotencyKey) => api.post(`${base}/agreements`, body, { idempotencyKey }))
            .then((r) => {
              if (r.ok) list.reload();
            });
        }}
      >
        <h3>New agreement version (draft)</h3>
        <Field
          label="Agreement key"
          required
          pattern="[a-z][a-z0-9-]{1,47}"
          value={agreementKey}
          onChange={(e) => {
            setAgreementKey(e.target.value);
          }}
        />
        <Field
          label="Title"
          required
          minLength={3}
          maxLength={200}
          value={title}
          onChange={(e) => {
            setTitle(e.target.value);
          }}
        />
        <Field
          label="Agreement file"
          type="file"
          accept=".md,.markdown,.pdf,text/markdown,application/pdf"
          required
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (!f) {
              setFile(null);
              return;
            }
            void readAgreementFile(f).then(setFile);
          }}
          error={file && !file.ok ? file.error : null}
        />
        <ErrorBanner error={create.error} title="Upload failed" />
        <Button type="submit" busy={create.busy} disabled={!file?.ok}>
          Upload draft
        </Button>
      </form>
    </section>
  );
}

function AgreementViewer({
  api,
  base,
  agreement,
  onClose,
}: {
  api: ApiClient;
  base: string;
  agreement: Agreement | null;
  onClose: () => void;
}) {
  const [text, setText] = useState<string | null>(null);
  const [pdf, setPdf] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setText(null);
    setPdf(null);
    setError(null);
    if (!agreement) return;
    let cancelled = false;
    let url: string | null = null;
    api
      .get<AgreementContent>(`${base}/agreements/${enc(agreement.agreementId)}/content`)
      .then(async (c) => {
        const bytes = fromBase64(c.bodyBase64);
        if ((await sha256Hex(bytes)) !== agreement.bodySha256) throw new Error('integrity');
        if (cancelled) return;
        if (c.contentType === 'application/pdf') {
          url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
          setPdf(url);
        } else {
          setText(new TextDecoder().decode(bytes));
        }
      })
      .catch(() => {
        if (!cancelled) setError('The agreement could not be loaded or verified.');
      });
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [api, base, agreement]);
  return (
    <Dialog open={agreement !== null} title={agreement?.title ?? 'Agreement'} onClose={onClose}>
      {error ? <Banner tone="danger" title={error} /> : null}
      {text !== null ? <pre className="console-agreement">{text}</pre> : null}
      {pdf ? (
        <a href={pdf} download={`${agreement?.agreementKey ?? 'agreement'}.pdf`}>
          Download PDF
        </a>
      ) : null}
      <p>
        <Button onClick={onClose}>Close</Button>
      </p>
    </Dialog>
  );
}
