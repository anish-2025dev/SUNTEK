import { useCallback, useEffect, useState } from 'react';
import { useParams } from 'react-router';
import { REASON_CATEGORIES, type ReasonCategory, type SubscriptionState } from '@suntek/contracts';
import { Banner, Button, Field, Table, type ApiClient } from '@suntek/ui';
import type { HistoryItem, OrganizationDetail, Subscription } from '../api-types.js';
import { LoadMore, SelectField, when } from '../components.js';
import { useCommand } from '../lib/command.js';
import { REASON_CODE, conflictOf, toggleTargets, type Conflict } from '../lib/conflict.js';
import { ErrorBanner } from '../lib/errors.js';
import { usePaged } from '../lib/paged.js';

const enc = encodeURIComponent;

export function OrganizationDetailPage({ api }: { api: ApiClient }) {
  const { orgId = '' } = useParams();
  const [org, setOrg] = useState<OrganizationDetail | null>(null);
  const [error, setError] = useState<unknown>(null);
  const reload = useCallback(() => {
    api
      .get<OrganizationDetail>(`/v1/admin/organizations/${enc(orgId)}`)
      .then((o) => {
        setOrg(o);
        setError(null);
      })
      .catch((err: unknown) => {
        setError(err);
      });
  }, [api, orgId]);
  useEffect(() => {
    reload();
  }, [reload]);

  if (!org) {
    return error ? (
      <ErrorBanner error={error} title="Organization could not be loaded" />
    ) : (
      <p role="status">Loading…</p>
    );
  }
  return (
    <section aria-labelledby="org-title" data-testid="org-detail" data-status={org.status}>
      <h1 id="org-title">{org.displayName}</h1>
      <p className="console-muted">
        {org.orgKey} · customer {org.customerDisplayName} · status <strong>{org.status}</strong>
        {org.statusReasonCode ? ` (${org.statusReasonCode})` : ''} · version {org.version}
      </p>
      <ErrorBanner error={error} title="Refresh failed" />
      <OrgStatusForm api={api} org={org} onChanged={reload} />
      <h2>Subscriptions</h2>
      {org.subscriptions.map((s) => (
        <SubscriptionCard
          key={s.subscriptionId}
          api={api}
          orgId={org.organizationId}
          sub={s}
          onChanged={reload}
        />
      ))}
      <AddSubscriptionForm api={api} orgId={org.organizationId} onChanged={reload} />
    </section>
  );
}

function OrgStatusForm({
  api,
  org,
  onChanged,
}: {
  api: ApiClient;
  org: OrganizationDetail;
  onChanged: () => void;
}) {
  const cmd = useCommand();
  const [reasonCode, setReasonCode] = useState('');
  const target = org.status === 'suspended' ? 'active' : 'suspended';
  if (org.status !== 'active' && org.status !== 'suspended') return null;
  return (
    <form
      className="console-form console-inline"
      aria-label="Organization status"
      onSubmit={(e) => {
        e.preventDefault();
        const body = { status: target, expectedVersion: org.version, reasonCode };
        void cmd
          .run(body, (idempotencyKey) =>
            api.patch(`/v1/admin/organizations/${enc(org.organizationId)}/status`, body, {
              idempotencyKey,
            }),
          )
          .then((r) => {
            if (r.ok || conflictOf(r.error)) onChanged();
          });
      }}
    >
      <Field
        label="Status reason code"
        required
        pattern={REASON_CODE.source.slice(1, -1)}
        value={reasonCode}
        onChange={(e) => {
          setReasonCode(e.target.value.toUpperCase());
        }}
      />
      <Button type="submit" variant={target === 'suspended' ? 'danger' : 'primary'} busy={cmd.busy}>
        {target === 'suspended' ? 'Suspend organization' : 'Reactivate organization'}
      </Button>
      {target === 'suspended' ? (
        <p className="console-muted">Suspension signs every member out immediately.</p>
      ) : null}
      <ConflictOrError error={cmd.error} />
    </form>
  );
}

function ConflictOrError({ error }: { error: unknown }) {
  const c = conflictOf(error);
  if (c) return <ConflictBanner conflict={c} />;
  return <ErrorBanner error={error} />;
}

export function ConflictBanner({ conflict }: { conflict: Conflict }) {
  return (
    <Banner tone="warning" title="Changed by someone else" testId="conflict">
      <p>
        Your change was not applied.
        {conflict.currentState ? ` It is now ${conflict.currentState}` : ''}
        {conflict.currentVersion !== null ? ` (version ${String(conflict.currentVersion)})` : ''}.
        The latest values are shown; review them and apply again if still needed.
      </p>
    </Banner>
  );
}

/** The single toggle (V4 §5) plus legal hold, maintenance and history for one subscription. */
function SubscriptionCard({
  api,
  orgId,
  sub,
  onChanged,
}: {
  api: ApiClient;
  orgId: string;
  sub: Subscription;
  onChanged: () => void;
}) {
  const base = `/v1/admin/organizations/${enc(orgId)}/subscriptions/${enc(sub.productKey)}`;
  const targets = toggleTargets(sub.state);
  return (
    <article
      className="console-card"
      data-testid={`subscription-${sub.productKey}`}
      data-state={sub.state}
    >
      <h3>
        {sub.productKey}: <span data-testid="sub-state">{sub.state}</span>
      </h3>
      <p className="console-muted">
        version {sub.version} · {sub.stateReasonCategory}/{sub.stateReasonCode} · changed{' '}
        {when(sub.changedAt)}
        {sub.legalHold ? ' · LEGAL HOLD' : ''}
        {sub.maintenanceMode ? ' · maintenance' : ''}
      </p>
      {targets.length > 0 ? (
        <ToggleForm
          api={api}
          path={`${base}/state`}
          sub={sub}
          targets={targets}
          onChanged={onChanged}
        />
      ) : null}
      <FlagForm
        api={api}
        label="Legal hold"
        path={`${base}/legal-hold`}
        enabled={sub.legalHold}
        version={sub.version}
        reasonField="reason"
        onChanged={onChanged}
      />
      <FlagForm
        api={api}
        label="Maintenance"
        path={`${base}/maintenance`}
        enabled={sub.maintenanceMode}
        version={sub.version}
        reasonField="reasonCode"
        onChanged={onChanged}
      />
      <History api={api} path={`${base}/history`} />
    </article>
  );
}

function ToggleForm({
  api,
  path,
  sub,
  targets,
  onChanged,
}: {
  api: ApiClient;
  path: string;
  sub: Subscription;
  targets: SubscriptionState[];
  onChanged: () => void;
}) {
  const cmd = useCommand();
  const [target, setTarget] = useState<SubscriptionState>(targets[0] ?? 'active');
  const [category, setCategory] = useState<ReasonCategory>('operator');
  const [reasonCode, setReasonCode] = useState('');
  const [reasonText, setReasonText] = useState('');
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const effectiveTarget = targets.includes(target) ? target : (targets[0] ?? target);
  return (
    <form
      className="console-form console-inline"
      aria-label={`Change ${sub.productKey} state`}
      onSubmit={(e) => {
        e.preventDefault();
        const body = {
          targetState: effectiveTarget,
          expectedVersion: sub.version,
          reasonCode,
          reasonCategory: category,
          ...(reasonText.trim() ? { reasonText: reasonText.trim() } : {}),
        };
        void cmd
          .run(body, (idempotencyKey) => api.patch(path, body, { idempotencyKey }))
          .then((r) => {
            const c = r.ok ? null : conflictOf(r.error);
            setConflict(c);
            // Success or conflict: refetch so the card shows the latest state and version.
            if (r.ok || c) onChanged();
          });
      }}
    >
      <SelectField
        label="New state"
        options={targets}
        value={effectiveTarget}
        onChange={(e) => {
          setTarget(e.target.value as SubscriptionState);
        }}
      />
      <SelectField
        label="Reason category"
        options={REASON_CATEGORIES}
        value={category}
        onChange={(e) => {
          setCategory(e.target.value as ReasonCategory);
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
      <Field
        label="Note (optional)"
        maxLength={500}
        value={reasonText}
        onChange={(e) => {
          setReasonText(e.target.value);
        }}
      />
      <Button type="submit" busy={cmd.busy}>
        Apply
      </Button>
      {conflict ? <ConflictBanner conflict={conflict} /> : <ErrorBanner error={cmd.error} />}
    </form>
  );
}

function FlagForm({
  api,
  label,
  path,
  enabled,
  version,
  reasonField,
  onChanged,
}: {
  api: ApiClient;
  label: string;
  path: string;
  enabled: boolean;
  version: number;
  reasonField: 'reason' | 'reasonCode';
  onChanged: () => void;
}) {
  const cmd = useCommand();
  const [reason, setReason] = useState('');
  const next = !enabled;
  return (
    <form
      className="console-form console-inline"
      aria-label={label}
      onSubmit={(e) => {
        e.preventDefault();
        const body = { enabled: next, expectedVersion: version, [reasonField]: reason };
        void cmd
          .run(body, (idempotencyKey) => api.patch(path, body, { idempotencyKey }))
          .then((r) => {
            if (r.ok || conflictOf(r.error)) onChanged();
          });
      }}
    >
      <Field
        label={`${label} reason`}
        required
        {...(reasonField === 'reasonCode'
          ? { pattern: REASON_CODE.source.slice(1, -1) }
          : { minLength: 3, maxLength: 500 })}
        value={reason}
        onChange={(e) => {
          setReason(reasonField === 'reasonCode' ? e.target.value.toUpperCase() : e.target.value);
        }}
      />
      <Button type="submit" variant="secondary" busy={cmd.busy}>
        {next ? `Turn on ${label.toLowerCase()}` : `Turn off ${label.toLowerCase()}`}
      </Button>
      <ConflictOrError error={cmd.error} />
    </form>
  );
}

function History({ api, path }: { api: ApiClient; path: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <Button
        variant="secondary"
        onClick={() => {
          setOpen((v) => !v);
        }}
      >
        {open ? 'Hide history' : 'Show history'}
      </Button>
      {open ? <HistoryTable api={api} path={path} /> : null}
    </div>
  );
}

function HistoryTable({ api, path }: { api: ApiClient; path: string }) {
  const list = usePaged<HistoryItem>(api, path);
  return (
    <>
      <ErrorBanner error={list.error} />
      <Table
        caption="State history"
        rowKey={(h) => h.historyId}
        rows={list.items}
        columns={[
          { key: 'at', header: 'When', render: (h) => when(h.createdAt) },
          {
            key: 'change',
            header: 'Change',
            render: (h) => `${h.fromState ?? '∅'} → ${h.toState}`,
          },
          { key: 'v', header: 'Version', render: (h) => h.toVersion },
          { key: 'actor', header: 'Actor', render: (h) => h.actorKind },
          {
            key: 'reason',
            header: 'Reason',
            render: (h) =>
              `${h.reasonCategory}/${h.reasonCode}${h.reasonText ? `: ${h.reasonText}` : ''}`,
          },
        ]}
      />
      <LoadMore hasMore={list.hasMore} loading={list.loading} onMore={list.loadMore} />
    </>
  );
}

function AddSubscriptionForm({
  api,
  orgId,
  onChanged,
}: {
  api: ApiClient;
  orgId: string;
  onChanged: () => void;
}) {
  const cmd = useCommand();
  const [productKey, setProductKey] = useState('');
  const [planKey, setPlanKey] = useState('');
  const [startAs, setStartAs] = useState<'active' | 'trial'>('active');
  return (
    <form
      className="console-form console-inline"
      aria-label="Add subscription"
      onSubmit={(e) => {
        e.preventDefault();
        const body = { productKey, planKey, startAs };
        void cmd
          .run(body, (idempotencyKey) =>
            api.post(`/v1/admin/organizations/${enc(orgId)}/subscriptions`, body, {
              idempotencyKey,
            }),
          )
          .then((r) => {
            if (r.ok) onChanged();
          });
      }}
    >
      <h2>Add a product</h2>
      <Field
        label="Product key"
        required
        value={productKey}
        onChange={(e) => {
          setProductKey(e.target.value);
        }}
      />
      <Field
        label="Plan key"
        required
        value={planKey}
        onChange={(e) => {
          setPlanKey(e.target.value);
        }}
      />
      <SelectField
        label="Start as"
        options={['active', 'trial']}
        value={startAs}
        onChange={(e) => {
          setStartAs(e.target.value === 'trial' ? 'trial' : 'active');
        }}
      />
      <Button type="submit" busy={cmd.busy}>
        Add subscription
      </Button>
      <ErrorBanner error={cmd.error} />
    </form>
  );
}
