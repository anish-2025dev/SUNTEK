import { sql, type Kysely, type Transaction } from 'kysely';
import type { KeysetCursor } from '@suntek/contracts';
import type { Database } from '@suntek/umbrella-db';
import { afterCursor, cursorTimestamp } from '../../http/pagination.js';

type Db = Kysely<Database> | Transaction<Database>;

const endpointColumns = [
  'e.endpoint_id',
  'p.product_key',
  'e.organization_id',
  'e.url',
  'e.event_types',
  'e.status',
  'e.version',
  'e.previous_secret_expires_at',
  'e.created_at',
  'e.updated_at',
] as const;

export async function productIdByKey(db: Db, productKey: string): Promise<string | undefined> {
  const r = await db
    .selectFrom('umbrella.products')
    .select('product_id')
    .where('product_key', '=', productKey)
    .executeTakeFirst();
  return r?.product_id;
}

export function findEndpoint(db: Db, endpointId: string, forUpdate = false) {
  let q = db
    .selectFrom('umbrella.webhook_endpoints as e')
    .innerJoin('umbrella.products as p', 'p.product_id', 'e.product_id')
    .select([...endpointColumns, 'e.secret_ciphertext'])
    .where('e.endpoint_id', '=', endpointId);
  if (forUpdate) q = q.forUpdate('e');
  return q.executeTakeFirst();
}
export type EndpointRow = NonNullable<Awaited<ReturnType<typeof findEndpoint>>>;

export function listEndpoints(
  db: Db,
  productId: string,
  limit: number,
  cursor: KeysetCursor | undefined,
) {
  let q = db
    .selectFrom('umbrella.webhook_endpoints as e')
    .innerJoin('umbrella.products as p', 'p.product_id', 'e.product_id')
    .select([
      ...endpointColumns,
      'e.secret_ciphertext',
      cursorTimestamp('e.created_at').as('cursor_ts'),
    ])
    .where('e.product_id', '=', productId);
  if (cursor) q = q.where(afterCursor('e.created_at', 'e.endpoint_id', cursor, 'desc'));
  return q
    .orderBy('e.created_at', 'desc')
    .orderBy('e.endpoint_id', 'desc')
    .limit(limit + 1)
    .execute();
}

export function listDeliveries(
  db: Db,
  endpointId: string,
  limit: number,
  cursor: KeysetCursor | undefined,
) {
  let q = db
    .selectFrom('umbrella.webhook_deliveries as d')
    .select([
      'd.delivery_id',
      'd.endpoint_id',
      'd.event_id',
      'd.event_type',
      'd.status',
      'd.attempts',
      'd.next_attempt_at',
      'd.last_status_code',
      'd.last_error_code',
      'd.delivered_at',
      'd.created_at',
      cursorTimestamp('d.created_at').as('cursor_ts'),
    ])
    .where('d.endpoint_id', '=', endpointId);
  if (cursor) q = q.where(afterCursor('d.created_at', 'd.delivery_id', cursor, 'desc'));
  return q
    .orderBy('d.created_at', 'desc')
    .orderBy('d.delivery_id', 'desc')
    .limit(limit + 1)
    .execute();
}
export type DeliveryRow = Awaited<ReturnType<typeof listDeliveries>>[number];

/** dead → pending, attempts reset. Only one of several concurrent requests can match. */
export function redeliver(db: Db, deliveryId: string) {
  return db
    .updateTable('umbrella.webhook_deliveries')
    .set({
      status: 'pending',
      attempts: 0,
      next_attempt_at: sql<Date>`now()`,
      lease_owner: null,
      lease_until: null,
      last_error_code: null,
    })
    .where('delivery_id', '=', deliveryId)
    .where('status', '=', 'dead')
    .returning(['delivery_id', 'endpoint_id'])
    .executeTakeFirst();
}
