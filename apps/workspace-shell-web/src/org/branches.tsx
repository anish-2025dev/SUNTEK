import { useState, type SyntheticEvent } from 'react';
import { Button, Field, Table, useCommand, usePaged, type ApiClient } from '@suntek/ui';
import { ErrorNote, isConflict, StatusTag } from './common.js';
import type { Branch, BranchStatus } from './types.js';

const KEY = /^[a-z][a-z0-9-]{1,47}$/;

/** Next states the server allows; `closed` is terminal (S2: branches are never deleted). */
const ACTIONS: Record<BranchStatus, { to: BranchStatus; label: string }[]> = {
  active: [
    { to: 'inactive', label: 'Deactivate' },
    { to: 'closed', label: 'Close' },
  ],
  inactive: [
    { to: 'active', label: 'Activate' },
    { to: 'closed', label: 'Close' },
  ],
  closed: [],
};

export function BranchesPage({ api, canManage }: { api: ApiClient; canManage: boolean }) {
  const list = usePaged<Branch>(api, '/v1/me/org/branches');
  const create = useCommand();
  const change = useCommand();
  const [form, setForm] = useState({ branchKey: '', displayName: '' });
  const keyError =
    form.branchKey && !KEY.test(form.branchKey)
      ? 'Lowercase letters, digits and dashes; start with a letter.'
      : null;

  const submit = async (e: SyntheticEvent) => {
    e.preventDefault();
    if (keyError) return;
    const r = await create.run(form, (k) =>
      api.post<Branch>('/v1/me/org/branches', form, { idempotencyKey: k }),
    );
    if (r.ok) {
      setForm({ branchKey: '', displayName: '' });
      list.reload();
    }
  };

  const move = async (b: Branch, to: BranchStatus) => {
    if (
      to === 'closed' &&
      !window.confirm(`Close ${b.displayName}? A closed branch cannot be reopened.`)
    ) {
      return;
    }
    const body = { expectedVersion: b.version, status: to };
    const r = await change.run({ id: b.branchId, ...body }, (k) =>
      api.patch<Branch>(`/v1/me/org/branches/${b.branchId}`, body, { idempotencyKey: k }),
    );
    if (r.ok || isConflict(r.error)) list.reload();
  };

  return (
    <section aria-labelledby="branches-title" data-testid="org-branches">
      <h1 id="branches-title">Branches</h1>
      <ErrorNote error={list.error ?? change.error} />
      <Table
        caption="Branches of your organization"
        rows={list.items}
        rowKey={(b) => b.branchId}
        columns={[
          { key: 'name', header: 'Name', render: (b) => b.displayName },
          { key: 'key', header: 'Code', render: (b) => <code>{b.branchKey}</code> },
          { key: 'status', header: 'Status', render: (b) => <StatusTag status={b.status} /> },
          {
            key: 'actions',
            header: 'Actions',
            render: (b) =>
              canManage
                ? ACTIONS[b.status].map((a) => (
                    <Button
                      key={a.to}
                      variant={a.to === 'closed' ? 'danger' : 'secondary'}
                      busy={change.busy}
                      onClick={() => void move(b, a.to)}
                    >
                      {a.label}
                    </Button>
                  ))
                : null,
          },
        ]}
      />
      {list.hasMore ? (
        <Button variant="secondary" busy={list.loading} onClick={list.loadMore}>
          Load more
        </Button>
      ) : null}
      {canManage ? (
        <form onSubmit={(e) => void submit(e)} aria-labelledby="new-branch-title">
          <h2 id="new-branch-title">Add a branch</h2>
          <Field
            label="Branch name"
            required
            minLength={2}
            maxLength={200}
            value={form.displayName}
            onChange={(e) => {
              setForm({ ...form, displayName: e.target.value });
            }}
          />
          <Field
            label="Branch code"
            hint="Short code used in reports, e.g. pune-main. It cannot be changed later."
            required
            value={form.branchKey}
            error={keyError}
            onChange={(e) => {
              setForm({ ...form, branchKey: e.target.value.trim().toLowerCase() });
            }}
          />
          <ErrorNote error={create.error} />
          <Button type="submit" busy={create.busy}>
            Add branch
          </Button>
        </form>
      ) : null}
    </section>
  );
}
