import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { Button, Field, Table, type ApiClient } from '@suntek/ui';
import type { OnboardResult, Organization } from '../api-types.js';
import { LoadMore, OneTimeSecret, SelectField, when } from '../components.js';
import { useCommand } from '../lib/command.js';
import { ErrorBanner } from '../lib/errors.js';
import { usePaged } from '../lib/paged.js';

export function OrganizationsPage({ api }: { api: ApiClient }) {
  const list = usePaged<Organization>(api, '/v1/admin/organizations');
  const [onboarding, setOnboarding] = useState(false);
  return (
    <section aria-labelledby="orgs-title">
      <header className="console-page-header">
        <h1 id="orgs-title">Organizations</h1>
        <Button
          onClick={() => {
            setOnboarding((v) => !v);
          }}
        >
          {onboarding ? 'Close form' : 'Onboard organization'}
        </Button>
      </header>
      {onboarding ? <OnboardForm api={api} onDone={list.reload} /> : null}
      <ErrorBanner error={list.error} title="Organizations could not be loaded" />
      <Table
        caption="Organizations"
        rowKey={(o) => o.organizationId}
        rows={list.items}
        columns={[
          {
            key: 'name',
            header: 'Name',
            render: (o) => <Link to={`/organizations/${o.organizationId}`}>{o.displayName}</Link>,
          },
          { key: 'key', header: 'Key', render: (o) => o.orgKey },
          { key: 'status', header: 'Status', render: (o) => o.status },
          { key: 'created', header: 'Created', render: (o) => when(o.createdAt) },
        ]}
      />
      <LoadMore hasMore={list.hasMore} loading={list.loading} onMore={list.loadMore} />
    </section>
  );
}

interface SubRow {
  productKey: string;
  planKey: string;
  startAs: 'active' | 'trial';
}

/** 1-form onboarding (V4 §5): customer, legal entity, organization, owner invite, subscriptions. */
function OnboardForm({ api, onDone }: { api: ApiClient; onDone: () => void }) {
  const nav = useNavigate();
  const cmd = useCommand();
  const [f, setF] = useState({
    customerKey: '',
    customerName: '',
    billingEmail: '',
    legalName: '',
    orgKey: '',
    orgName: '',
    ownerEmail: '',
  });
  const [subs, setSubs] = useState<SubRow[]>([{ productKey: '', planKey: '', startAs: 'active' }]);
  const [invite, setInvite] = useState<{ token: string; organizationId: string } | null>(null);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => {
    setF((prev) => ({ ...prev, [k]: e.target.value }));
  };

  const submit = async () => {
    const body = {
      customer: {
        customerKey: f.customerKey,
        displayName: f.customerName,
        billingEmail: f.billingEmail,
      },
      legalEntity: { legalName: f.legalName },
      organization: { orgKey: f.orgKey, displayName: f.orgName },
      owner: { email: f.ownerEmail },
      subscriptions: subs.filter((s) => s.productKey && s.planKey),
    };
    const out = await cmd.run(body, (idempotencyKey) =>
      api.post<OnboardResult>('/v1/admin/organizations', body, { idempotencyKey }),
    );
    if (!out.ok) return;
    const r = out.value;
    onDone();
    if (r.ownerInvite.token)
      setInvite({ token: r.ownerInvite.token, organizationId: r.organizationId });
    else void nav(`/organizations/${r.organizationId}`);
  };

  return (
    <form
      className="console-form"
      aria-label="Onboard organization"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <fieldset>
        <legend>Customer</legend>
        <Field
          label="Customer key"
          required
          pattern="[a-z][a-z0-9-]{1,47}"
          value={f.customerKey}
          onChange={set('customerKey')}
        />
        <Field
          label="Customer name"
          required
          value={f.customerName}
          onChange={set('customerName')}
        />
        <Field
          label="Billing email"
          type="email"
          required
          value={f.billingEmail}
          onChange={set('billingEmail')}
        />
        <Field label="Legal name" required value={f.legalName} onChange={set('legalName')} />
      </fieldset>
      <fieldset>
        <legend>Organization</legend>
        <Field
          label="Organization key"
          required
          pattern="[a-z][a-z0-9-]{1,47}"
          value={f.orgKey}
          onChange={set('orgKey')}
        />
        <Field label="Organization name" required value={f.orgName} onChange={set('orgName')} />
        <Field
          label="Owner email"
          type="email"
          required
          hint="The owner receives a one-time invitation."
          value={f.ownerEmail}
          onChange={set('ownerEmail')}
        />
      </fieldset>
      <fieldset>
        <legend>Subscriptions</legend>
        {subs.map((s, i) => (
          <div className="console-row" key={i}>
            <Field
              label={`Product key ${String(i + 1)}`}
              value={s.productKey}
              onChange={(e) => {
                const v = e.target.value;
                setSubs((p) => p.map((x, j) => (j === i ? { ...x, productKey: v } : x)));
              }}
            />
            <Field
              label={`Plan key ${String(i + 1)}`}
              value={s.planKey}
              onChange={(e) => {
                const v = e.target.value;
                setSubs((p) => p.map((x, j) => (j === i ? { ...x, planKey: v } : x)));
              }}
            />
            <SelectField
              label={`Start as ${String(i + 1)}`}
              options={['active', 'trial']}
              value={s.startAs}
              onChange={(e) => {
                const v = e.target.value === 'trial' ? 'trial' : 'active';
                setSubs((p) => p.map((x, j) => (j === i ? { ...x, startAs: v } : x)));
              }}
            />
          </div>
        ))}
        <Button
          variant="secondary"
          disabled={subs.length >= 20}
          onClick={() => {
            setSubs((p) => [...p, { productKey: '', planKey: '', startAs: 'active' }]);
          }}
        >
          Add product
        </Button>
      </fieldset>
      <ErrorBanner error={cmd.error} title="Onboarding failed" />
      <Button type="submit" busy={cmd.busy}>
        Onboard
      </Button>
      <OneTimeSecret
        title="Owner invitation"
        secret={invite?.token ?? null}
        onClose={() => {
          const id = invite?.organizationId;
          setInvite(null);
          if (id) void nav(`/organizations/${id}`);
        }}
      >
        <p>Send this invitation token to the owner over a trusted channel.</p>
      </OneTimeSecret>
    </form>
  );
}
