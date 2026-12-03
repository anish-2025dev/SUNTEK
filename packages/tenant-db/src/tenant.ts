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
    await sql`select set_config('app.current_organization_id', ${organizationId}, true)`.execute(
      trx,
    );
    return fn(trx);
  });
}
