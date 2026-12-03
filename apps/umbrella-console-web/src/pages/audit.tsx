import { useState } from 'react';
import { Button, Field, Table, type ApiClient } from '@suntek/ui';
import type { AuditEvent } from '../api-types.js';
import { LoadMore, when } from '../components.js';
import { ErrorBanner } from '../lib/errors.js';
import { usePaged } from '../lib/paged.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function AuditPage({ api }: { api: ApiClient }) {
  const [draft, setDraft] = useState('');
  const [organizationId, setOrganizationId] = useState<string | undefined>(undefined);
  const list = usePaged<AuditEvent>(api, '/v1/admin/audit-events', { organizationId });
  return (
    <section aria-labelledby="audit-title">
      <h1 id="audit-title">Audit log</h1>
      <form
        className="console-form console-inline"
        aria-label="Filter audit log"
        onSubmit={(e) => {
          e.preventDefault();
          setOrganizationId(UUID.test(draft.trim()) ? draft.trim() : undefined);
        }}
      >
        <Field
          label="Organization ID"
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
          }}
        />
        <Button type="submit" variant="secondary">
          Filter
        </Button>
      </form>
      <ErrorBanner error={list.error} title="Audit log could not be loaded" />
      <Table
        caption="Audit events (newest first)"
        rowKey={(a) => a.auditId}
        rows={list.items}
        columns={[
          { key: 'at', header: 'When', render: (a) => when(a.occurredAt) },
          { key: 'action', header: 'Action', render: (a) => a.actionKey },
          { key: 'actor', header: 'Actor', render: (a) => a.actorKind },
          {
            key: 'target',
            header: 'Target',
            render: (a) => `${a.targetType}${a.targetId ? ` ${a.targetId}` : ''}`,
          },
          { key: 'org', header: 'Organization', render: (a) => a.organizationId ?? '—' },
          { key: 'reason', header: 'Reason', render: (a) => a.reasonCode ?? '—' },
          { key: 'req', header: 'Request', render: (a) => <code>{a.requestId}</code> },
        ]}
      />
      <LoadMore hasMore={list.hasMore} loading={list.loading} onMore={list.loadMore} />
    </section>
  );
}
