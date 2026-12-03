import { useEffect, useState, type SyntheticEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { Button, Field, Table, useCommand, usePaged, type ApiClient } from '@suntek/ui';
import { ErrorNote, StatusTag } from './common.js';
import type { Member, MemberDetail } from './types.js';

export function memberLabel(m: Pick<Member, 'displayName' | 'contact'>): string {
  return m.displayName ?? m.contact ?? 'Member';
}

/** The company code employees type with their mobile number at sign-in. */
function CompanyCode({ api }: { api: ApiClient }) {
  const [code, setCode] = useState<string | null | undefined>(undefined);
  const [loadError, setLoadError] = useState<unknown>(null);
  const rotate = useCommand();
  useEffect(() => {
    api
      .get<{ loginCode: string | null }>('/v1/me/org/sign-in')
      .then((r) => {
        setCode(r.loginCode);
      })
      .catch((err: unknown) => {
        setLoadError(err);
      });
  }, [api]);
  const change = async () => {
    if (
      code &&
      !window.confirm('Replace the company code? The current code stops working at once.')
    ) {
      return;
    }
    const r = await rotate.run({ at: code ?? null }, (k) =>
      api.post<{ loginCode: string }>('/v1/me/org/sign-in/login-code', undefined, {
        idempotencyKey: k,
      }),
    );
    if (r.ok) setCode(r.value.loginCode);
  };
  if (loadError) return <ErrorNote error={loadError} />;
  if (code === undefined) return null;
  return (
    <section aria-labelledby="company-code-title" data-testid="company-code">
      <h2 id="company-code-title">Mobile sign-in</h2>
      {code ? (
        <p>
          Members added by mobile number sign in with the company code{' '}
          <strong data-testid="login-code">{code}</strong> and a one-time code sent to their phone.
        </p>
      ) : (
        <p>Create a company code so members added by mobile number can sign in.</p>
      )}
      <ErrorNote error={rotate.error} />
      <Button variant="secondary" busy={rotate.busy} onClick={() => void change()}>
        {code ? 'Change company code' : 'Create company code'}
      </Button>
    </section>
  );
}

export function MembersPage({ api, canManage }: { api: ApiClient; canManage: boolean }) {
  const list = usePaged<Member>(api, '/v1/me/org/members');
  const add = useCommand();
  const nav = useNavigate();
  const [form, setForm] = useState({ phone: '', displayName: '' });

  const submit = async (e: SyntheticEvent) => {
    e.preventDefault();
    // The phone travels in the body only (never in a URL); the server normalizes and validates it.
    const body = {
      phone: form.phone.trim(),
      ...(form.displayName.trim() ? { displayName: form.displayName.trim() } : {}),
    };
    const r = await add.run(body, (k) =>
      api.post<MemberDetail>('/v1/me/org/members/phone', body, { idempotencyKey: k }),
    );
    if (r.ok) {
      setForm({ phone: '', displayName: '' });
      void nav(`/org/members/${r.value.membershipId}`);
    }
  };

  return (
    <section aria-labelledby="members-title" data-testid="org-members">
      <h1 id="members-title">Members</h1>
      <ErrorNote error={list.error} />
      <Table
        caption="People in your organization"
        rows={list.items}
        rowKey={(m) => m.membershipId}
        columns={[
          {
            key: 'name',
            header: 'Name',
            render: (m) => <Link to={`/org/members/${m.membershipId}`}>{memberLabel(m)}</Link>,
          },
          { key: 'contact', header: 'Contact', render: (m) => m.contact ?? '—' },
          {
            key: 'role',
            header: 'Organization role',
            render: (m) => (m.isOwner ? 'Owner' : m.isAdmin ? 'Admin' : 'Member'),
          },
          { key: 'status', header: 'Status', render: (m) => <StatusTag status={m.status} /> },
        ]}
      />
      {list.hasMore ? (
        <Button variant="secondary" busy={list.loading} onClick={list.loadMore}>
          Load more
        </Button>
      ) : null}
      {canManage ? <CompanyCode api={api} /> : null}
      {canManage ? (
        <form onSubmit={(e) => void submit(e)} aria-labelledby="add-member-title">
          <h2 id="add-member-title">Add a member by mobile number</h2>
          <p className="shell-muted">
            They sign in with a one-time code sent to this number. Their first sign-in activates
            them. No password or invitation link is needed.
          </p>
          <Field
            label="Mobile number"
            type="tel"
            autoComplete="off"
            inputMode="tel"
            required
            minLength={8}
            maxLength={20}
            value={form.phone}
            onChange={(e) => {
              setForm({ ...form, phone: e.target.value });
            }}
          />
          <Field
            label="Name (shown only in your organization)"
            maxLength={120}
            value={form.displayName}
            onChange={(e) => {
              setForm({ ...form, displayName: e.target.value });
            }}
          />
          <ErrorNote error={add.error} />
          <Button type="submit" busy={add.busy}>
            Add member
          </Button>
        </form>
      ) : null}
    </section>
  );
}
