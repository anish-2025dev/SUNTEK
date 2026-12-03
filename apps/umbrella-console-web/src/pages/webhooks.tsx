import { useState } from 'react';
import { WEBHOOK_EVENT_TYPES } from '@suntek/contracts';
import { Button, Field, Table, type ApiClient } from '@suntek/ui';
import type { WebhookDelivery, WebhookEndpoint, WebhookWithSecret } from '../api-types.js';
import { LoadMore, OneTimeSecret, when } from '../components.js';
import { useCommand } from '../lib/command.js';
import { ErrorBanner } from '../lib/errors.js';
import { usePaged } from '../lib/paged.js';

const enc = encodeURIComponent;
const KEY = /^[a-z][a-z0-9-]{1,47}$/;

export function WebhooksPage({ api }: { api: ApiClient }) {
  const [productKey, setProductKey] = useState('');
  const [shown, setShown] = useState('');
  return (
    <section aria-labelledby="webhooks-title">
      <h1 id="webhooks-title">Webhooks</h1>
      <form
        className="console-form console-inline"
        aria-label="Choose product"
        onSubmit={(e) => {
          e.preventDefault();
          setShown(productKey);
        }}
      >
        <Field
          label="Product key"
          required
          pattern={KEY.source.slice(1, -1)}
          value={productKey}
          onChange={(e) => {
            setProductKey(e.target.value);
          }}
        />
        <Button type="submit">Show endpoints</Button>
      </form>
      {KEY.test(shown) ? <Endpoints key={shown} api={api} productKey={shown} /> : null}
    </section>
  );
}

function Endpoints({ api, productKey }: { api: ApiClient; productKey: string }) {
  const list = usePaged<WebhookEndpoint>(api, '/v1/admin/webhooks', { productKey });
  const action = useCommand();
  const [secret, setSecret] = useState<string | null>(null);
  const [deliveriesOf, setDeliveriesOf] = useState<string | null>(null);
  return (
    <>
      <ErrorBanner error={list.error} />
      <Table
        caption={`Endpoints for ${productKey}`}
        rowKey={(w) => w.endpointId}
        rows={list.items}
        columns={[
          { key: 'url', header: 'URL', render: (w) => w.url },
          { key: 'org', header: 'Organization', render: (w) => w.organizationId ?? 'all' },
          { key: 'events', header: 'Events', render: (w) => w.eventTypes.join(', ') },
          { key: 'status', header: 'Status', render: (w) => w.status },
          {
            key: 'actions',
            header: 'Actions',
            render: (w) => (
              <>
                <Button
                  variant="secondary"
                  busy={action.busy}
                  onClick={() => {
                    const body = { expectedVersion: w.version };
                    void action
                      .run({ rotate: w.endpointId, ...body }, (idempotencyKey) =>
                        api.post<WebhookWithSecret>(
                          `/v1/admin/webhooks/${enc(w.endpointId)}/rotate-secret`,
                          body,
                          {
                            idempotencyKey,
                          },
                        ),
                      )
                      .then((r) => {
                        if (r.ok) setSecret(r.value.secret);
                        list.reload();
                      });
                  }}
                >
                  Rotate secret
                </Button>{' '}
                <Button
                  variant="secondary"
                  busy={action.busy}
                  onClick={() => {
                    const body = {
                      status: w.status === 'active' ? 'disabled' : 'active',
                      expectedVersion: w.version,
                    };
                    void action
                      .run({ toggle: w.endpointId, ...body }, (idempotencyKey) =>
                        api.patch(`/v1/admin/webhooks/${enc(w.endpointId)}/status`, body, {
                          idempotencyKey,
                        }),
                      )
                      .then(() => {
                        list.reload();
                      });
                  }}
                >
                  {w.status === 'active' ? 'Disable' : 'Enable'}
                </Button>{' '}
                <Button
                  variant="secondary"
                  onClick={() => {
                    setDeliveriesOf((cur) => (cur === w.endpointId ? null : w.endpointId));
                  }}
                >
                  Deliveries
                </Button>
              </>
            ),
          },
        ]}
      />
      <LoadMore hasMore={list.hasMore} loading={list.loading} onMore={list.loadMore} />
      <ErrorBanner error={action.error} />
      {deliveriesOf ? <Deliveries key={deliveriesOf} api={api} endpointId={deliveriesOf} /> : null}
      <RegisterForm api={api} productKey={productKey} onSecret={setSecret} onDone={list.reload} />
      <OneTimeSecret
        title="Webhook signing secret"
        secret={secret}
        onClose={() => {
          setSecret(null);
        }}
      >
        <p>Configure the receiver with this secret to verify the `x-suntek-signature` header.</p>
      </OneTimeSecret>
    </>
  );
}

function RegisterForm({
  api,
  productKey,
  onSecret,
  onDone,
}: {
  api: ApiClient;
  productKey: string;
  onSecret: (s: string | null) => void;
  onDone: () => void;
}) {
  const cmd = useCommand();
  const [url, setUrl] = useState('');
  const [organizationId, setOrganizationId] = useState('');
  const [events, setEvents] = useState<string[]>([]);
  return (
    <form
      className="console-form"
      aria-label="Register webhook"
      onSubmit={(e) => {
        e.preventDefault();
        const body = {
          productKey,
          url,
          organizationId: organizationId.trim() || null,
          eventTypes: events,
        };
        void cmd
          .run(body, (idempotencyKey) =>
            api.post<WebhookWithSecret>('/v1/admin/webhooks', body, { idempotencyKey }),
          )
          .then((r) => {
            if (!r.ok) return;
            onSecret(r.value.secret);
            onDone();
          });
      }}
    >
      <h2>Register endpoint</h2>
      <Field
        label="Endpoint URL"
        type="url"
        required
        hint="HTTPS only."
        value={url}
        onChange={(e) => {
          setUrl(e.target.value);
        }}
      />
      <Field
        label="Organization ID (optional)"
        hint="Leave empty for all organizations using this product."
        value={organizationId}
        onChange={(e) => {
          setOrganizationId(e.target.value);
        }}
      />
      <fieldset>
        <legend>Events</legend>
        {WEBHOOK_EVENT_TYPES.map((t) => (
          <label key={t} className="console-check">
            <input
              type="checkbox"
              checked={events.includes(t)}
              onChange={(e) => {
                const on = e.target.checked;
                setEvents((prev) => (on ? [...prev, t] : prev.filter((x) => x !== t)));
              }}
            />{' '}
            {t}
          </label>
        ))}
      </fieldset>
      <ErrorBanner error={cmd.error} title="Registration failed" />
      <Button type="submit" busy={cmd.busy} disabled={events.length === 0}>
        Register endpoint
      </Button>
    </form>
  );
}

function Deliveries({ api, endpointId }: { api: ApiClient; endpointId: string }) {
  const list = usePaged<WebhookDelivery>(api, `/v1/admin/webhooks/${enc(endpointId)}/deliveries`);
  const redeliver = useCommand();
  return (
    <section aria-label="Deliveries">
      <ErrorBanner error={list.error} />
      <Table
        caption="Deliveries"
        rowKey={(d) => d.deliveryId}
        rows={list.items}
        columns={[
          { key: 'type', header: 'Event', render: (d) => d.eventType },
          { key: 'status', header: 'Status', render: (d) => d.status },
          { key: 'attempts', header: 'Attempts', render: (d) => d.attempts },
          {
            key: 'last',
            header: 'Last result',
            render: (d) => d.lastStatusCode ?? d.lastErrorCode ?? '—',
          },
          { key: 'at', header: 'Created', render: (d) => when(d.createdAt) },
          {
            key: 'redeliver',
            header: '',
            render: (d) =>
              d.status === 'dead' ? (
                <Button
                  variant="secondary"
                  busy={redeliver.busy}
                  onClick={() => {
                    void redeliver
                      .run({ redeliver: d.deliveryId }, (idempotencyKey) =>
                        api.post(
                          `/v1/admin/webhooks/deliveries/${enc(d.deliveryId)}/redeliver`,
                          undefined,
                          {
                            idempotencyKey,
                          },
                        ),
                      )
                      .then(() => {
                        list.reload();
                      });
                  }}
                >
                  Redeliver
                </Button>
              ) : null,
          },
        ]}
      />
      <LoadMore hasMore={list.hasMore} loading={list.loading} onMore={list.loadMore} />
      <ErrorBanner error={redeliver.error} title="Redelivery failed" />
    </section>
  );
}
