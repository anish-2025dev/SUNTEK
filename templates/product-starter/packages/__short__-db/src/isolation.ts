import { randomUUID } from 'node:crypto';
import type pg from 'pg';

/**
 * Tenant isolation matrix (exit gate "0 leaks"). Every table in schema `__short__` with an
 * `organization_id` column is a tenant table and MUST have a fixture here: the matrix test fails for a
 * table without one, so a new table can never ship untested. Fixtures return column → value for one
 * valid row of the given organization; values are passed as parameters, never interpolated.
 */
export type RowFixture = (organizationId: string) => Record<string, unknown>;

export const ISOLATION_FIXTURES: Record<string, RowFixture> = {
  branch_refs: (org) => ({
    organization_id: org,
    branch_id: randomUUID(),
    branch_key: `b-${randomUUID().slice(0, 8)}`,
    status: 'active',
    version: 1,
    changed_at: new Date().toISOString(),
  }),
  audit_events: (org) => ({
    organization_id: org,
    action: 'test.isolation',
    target_type: 'probe',
    target_id: randomUUID(),
  }),
};

/** Tables without tenant data (identifiers only); each must be justified here. */
export const NON_TENANT_TABLES: Record<string, string> = {
  processed_events: 'consumer inbox: (consumer, event id) only, no tenant data',
};

export interface TableInfo {
  name: string;
  tenant: boolean;
  rls: boolean;
  forced: boolean;
}

type Queryable = Pick<pg.Client, 'query'>;

export async function listTables(client: Queryable): Promise<TableInfo[]> {
  const { rows } = await client.query<TableInfo>(
    `select c.relname as name,
            exists (select 1 from pg_attribute a
                     where a.attrelid = c.oid and a.attname = 'organization_id'
                       and not a.attisdropped) as tenant,
            c.relrowsecurity as rls, c.relforcerowsecurity as forced
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = '__short__' and c.relkind in ('r', 'p')
      order by c.relname`,
  );
  return rows;
}

/** Builds a parameterised INSERT for `__short__.<table>` from a fixture row (identifiers are quoted). */
export function insertStatement(
  client: { escapeIdentifier: (s: string) => string },
  table: string,
  row: Record<string, unknown>,
): { text: string; values: unknown[] } {
  const cols = Object.keys(row);
  const params = cols.map((_, i) => '$' + String(i + 1));
  return {
    text: `insert into __short__.${client.escapeIdentifier(table)} (${cols
      .map((c) => client.escapeIdentifier(c))
      .join(', ')}) values (${params.join(', ')})`,
    values: cols.map((c) => row[c]),
  };
}
