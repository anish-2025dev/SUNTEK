import { sql, type Kysely, type Transaction } from 'kysely';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

/**
 * Runs `fn` in a transaction whose RLS tenant context is `organizationId`. The setting is
 * transaction-local (`set_config(..., true)`), so it can never leak to the next user of a pooled
 * connection. There is no bypass flag.
 */
export async function withTenant<DB, T>(
  db: Kysely<DB>,
  organizationId: string,
  fn: (trx: Transaction<DB>) => Promise<T>,
): Promise<T> {
  if (!isUuid(organizationId)) throw new Error('withTenant requires a UUID organization id');
  return db.transaction().execute(async (trx) => {
    await setTenantContext(trx, organizationId);
    return fn(trx);
  });
}

/**
 * Sets the transaction-local RLS tenant context on a transaction the caller already opened (for
 * helpers that own the transaction, such as idempotent command runners).
 */
export async function setTenantContext<DB>(
  trx: Transaction<DB>,
  organizationId: string,
): Promise<void> {
  if (!isUuid(organizationId)) throw new Error('setTenantContext requires a UUID organization id');
  await sql`select set_config('app.current_organization_id', ${organizationId}, true)`.execute(trx);
}
