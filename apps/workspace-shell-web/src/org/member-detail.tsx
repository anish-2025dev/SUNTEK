import { useCallback, useEffect, useState, type SyntheticEvent } from 'react';
import { Link, useParams } from 'react-router';
import { Banner, Button, Field, Table, useCommand, usePaged, type ApiClient } from '@suntek/ui';
import { ErrorNote, isConflict, Select, StatusTag } from './common.js';
import { memberLabel } from './members.js';
import type { Branch, Grant, MemberDetail, OrgProduct, Role } from './types.js';

type Load =
  { kind: 'loading' } | { kind: 'ready'; member: MemberDetail } | { kind: 'error'; error: unknown };

function useMember(api: ApiClient, id: string) {
  const [state, setState] = useState<Load>({ kind: 'loading' });
  const reload = useCallback(() => {
    api
      .get<MemberDetail>(`/v1/me/org/members/${id}`)
      .then((member) => {
        setState({ kind: 'ready', member });
      })
      .catch((error: unknown) => {
        setState({ kind: 'error', error });
      });
  }, [api, id]);
  useEffect(() => {
    reload();
  }, [reload]);
  return { state, reload };
}

function GrantRole({
  api,
  member,
  products,
  branches,
  onChanged,
}: {
  api: ApiClient;
  member: MemberDetail;
  products: readonly OrgProduct[];
  branches: readonly Branch[];
  onChanged: () => void;
}) {
  const [productKey, setProductKey] = useState(products[0]?.productKey ?? '');
  const [roles, setRoles] = useState<Role[]>([]);
  const [rolesError, setRolesError] = useState<unknown>(null);
  const [roleId, setRoleId] = useState('');
  const [scope, setScope] = useState('org');
  const [until, setUntil] = useState('');
  const cmd = useCommand();

  useEffect(() => {
    if (!productKey) return;
    let live = true;
    setRoles([]);
    setRoleId('');
    setRolesError(null);
    // Query parameters carry only the public product key (no PII or secrets).
    api
      .get<{ items: Role[] }>(`/v1/me/org/roles?productKey=${encodeURIComponent(productKey)}`)
      .then((r) => {
        if (!live) return;
        setRoles(r.items);
        setRoleId(r.items[0]?.roleId ?? '');
      })
      .catch((err: unknown) => {
        if (live) setRolesError(err);
      });
    return () => {
      live = false;
    };
  }, [api, productKey]);

  const role = roles.find((r) => r.roleId === roleId);
  const submit = async (e: SyntheticEvent) => {
    e.preventDefault();
    if (!role) return;
    const body = {
      expectedVersion: member.membershipVersion,
      roleId: role.roleId,
      branchId: scope === 'org' ? null : scope,
      // End of the chosen day in UTC; empty = no expiry.
      expiresAt: until ? new Date(`${until}T23:59:59Z`).toISOString() : null,
    };
    const r = await cmd.run(body, (k) =>
      api.post(`/v1/me/org/members/${member.membershipId}/roles`, body, { idempotencyKey: k }),
    );
    if (r.ok || isConflict(r.error)) onChanged();
  };

  if (products.length === 0) return <p>None of your products offers roles yet.</p>;
  return (
    <form onSubmit={(e) => void submit(e)} aria-labelledby="grant-title" data-testid="grant-role">
      <h2 id="grant-title">Give a product role</h2>
      <Select label="Product" value={productKey} onChange={setProductKey}>
        {products.map((p) => (
          <option key={p.productKey} value={p.productKey}>
            {p.displayName}
          </option>
        ))}
      </Select>
      <ErrorNote error={rolesError} />
      <Select label="Role" value={roleId} onChange={setRoleId} disabled={roles.length === 0}>
        {roles.map((r) => (
          <option key={r.roleId} value={r.roleId}>
            {r.displayName}
            {r.ownerOnly ? ' (owners only)' : ''}
          </option>
        ))}
      </Select>
      {role?.mfaRequired ? (
        <p className="shell-muted">
          This role needs an authenticator app at sign-in. The member must set up a password and
          authenticator first.
        </p>
      ) : null}
      <Select label="Where" value={scope} onChange={setScope}>
        <option value="org">All branches</option>
        {branches
          .filter((b) => b.status !== 'closed')
          .map((b) => (
            <option key={b.branchId} value={b.branchId}>
              {b.displayName} only
            </option>
          ))}
      </Select>
      <Field
        label="Ends on (optional)"
        type="date"
        value={until}
        onChange={(e) => {
          setUntil(e.target.value);
        }}
      />
      <ErrorNote error={cmd.error} />
      <Button type="submit" busy={cmd.busy} disabled={!role}>
        Give role
      </Button>
    </form>
  );
}

function useRoleProducts(api: ApiClient, enabled: boolean): OrgProduct[] {
  const [items, setItems] = useState<OrgProduct[]>([]);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    api
      .get<{ items: OrgProduct[] }>('/v1/me/org/products')
      .then((r) => {
        if (live) setItems(r.items);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [api, enabled]);
  return items;
}

export function MemberDetailPage({
  api,
  canManage,
  self,
}: {
  api: ApiClient;
  canManage: boolean;
  self: string;
}) {
  const { membershipId = '' } = useParams();
  const { state, reload } = useMember(api, membershipId);
  const products = useRoleProducts(api, canManage);
  const branches = usePaged<Branch>(api, '/v1/me/org/branches');
  const change = useCommand();
  const revoke = useCommand();

  if (state.kind === 'loading') return <p role="status">Loading member…</p>;
  if (state.kind === 'error') return <ErrorNote error={state.error} />;
  const m = state.member;
  const branchName = (id: string | null) =>
    id === null
      ? 'All branches'
      : (branches.items.find((b) => b.branchId === id)?.displayName ?? 'A branch');
  const editable = canManage && !m.isOwner && m.membershipId !== self && m.status !== 'removed';

  const update = async (patch: { status?: string; isAdmin?: boolean }, confirmText?: string) => {
    if (confirmText && !window.confirm(confirmText)) return;
    const body = { expectedVersion: m.membershipVersion, ...patch };
    const r = await change.run({ id: m.membershipId, ...body }, (k) =>
      api.patch(`/v1/me/org/members/${m.membershipId}`, body, { idempotencyKey: k }),
    );
    if (r.ok || isConflict(r.error)) reload();
  };

  const revokeGrant = async (g: Grant) => {
    const body = { expectedVersion: m.membershipVersion };
    const r = await revoke.run({ id: g.membershipRoleId, ...body }, (k) =>
      api.post(`/v1/me/org/members/${m.membershipId}/roles/${g.membershipRoleId}/revoke`, body, {
        idempotencyKey: k,
      }),
    );
    if (r.ok || isConflict(r.error)) reload();
  };

  return (
    <section aria-labelledby="member-title" data-testid="org-member" data-status={m.status}>
      <p>
        <Link to="/org/members">← Members</Link>
      </p>
      <h1 id="member-title">{memberLabel(m)}</h1>
      <p>
        {m.contact ?? 'No contact on file'} · <StatusTag status={m.status} /> ·{' '}
        {m.isOwner ? 'Owner' : m.isAdmin ? 'Admin' : 'Member'}
      </p>
      {m.status === 'invited' ? (
        <Banner tone="info" title="Not signed in yet">
          <p>They become active the first time they sign in with the code sent to their mobile.</p>
        </Banner>
      ) : null}
      <ErrorNote error={change.error ?? revoke.error} />
      {editable ? (
        <div className="shell-actions">
          {m.status === 'suspended' ? (
            <Button
              variant="secondary"
              busy={change.busy}
              onClick={() => void update({ status: 'active' })}
            >
              Reactivate
            </Button>
          ) : (
            <Button
              variant="secondary"
              busy={change.busy}
              onClick={() =>
                void update(
                  { status: 'suspended' },
                  `Suspend ${memberLabel(m)}? They are signed out everywhere.`,
                )
              }
            >
              Suspend
            </Button>
          )}
          <Button
            variant="secondary"
            busy={change.busy}
            onClick={() => void update({ isAdmin: !m.isAdmin })}
          >
            {m.isAdmin ? 'Remove admin rights' : 'Make admin'}
          </Button>
          <Button
            variant="danger"
            busy={change.busy}
            onClick={() =>
              void update(
                { status: 'removed' },
                `Remove ${memberLabel(m)} from your organization? They are signed out everywhere.`,
              )
            }
          >
            Remove
          </Button>
        </div>
      ) : null}
      <Table
        caption="Product roles"
        rows={m.grants}
        rowKey={(g) => g.membershipRoleId}
        columns={[
          {
            key: 'product',
            header: 'Product',
            render: (g) =>
              products.find((p) => p.productKey === g.productKey)?.displayName ?? g.productKey,
          },
          {
            key: 'role',
            header: 'Role',
            render: (g) => (g.retired ? `${g.displayName} (no longer offered)` : g.displayName),
          },
          { key: 'where', header: 'Where', render: (g) => branchName(g.branchId) },
          {
            key: 'until',
            header: 'Ends',
            render: (g) => (g.expiresAt ? new Date(g.expiresAt).toLocaleDateString() : '—'),
          },
          {
            key: 'actions',
            header: 'Actions',
            render: (g) =>
              canManage && m.status !== 'removed' ? (
                <Button variant="secondary" busy={revoke.busy} onClick={() => void revokeGrant(g)}>
                  Take away
                </Button>
              ) : null,
          },
        ]}
      />
      {canManage && m.status !== 'removed' && m.status !== 'suspended' ? (
        <GrantRole
          api={api}
          member={m}
          products={products}
          branches={branches.items}
          onChanged={reload}
        />
      ) : null}
    </section>
  );
}
