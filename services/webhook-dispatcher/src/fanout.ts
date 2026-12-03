import { sql, type Kysely } from 'kysely';
import { WEBHOOK_EVENT_TYPES } from '@suntek/contracts';
import { PoisonEntryError, type StreamEntry } from '@suntek/redis-kit';
import { processOnce, type Database } from '@suntek/umbrella-db';

export const FANOUT_CONSUMER = 'webhook-fanout';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const webhookTypes = new Set<string>(WEBHOOK_EVENT_TYPES);

/** The JSON document delivered to receivers (signed over its exact serialized bytes). */
export interface WebhookEnvelope {
  id: string;
  type: string;
  occurredAt: string;
  data: Record<string, unknown>;
}

/**
 * One stream entry → one delivery per matching active endpoint (same product, all organizations or
 * the event's organization, subscribed to the type). Dedupe: the consumer inbox and
 * `unique (endpoint_id, event_id)`, both in one transaction. Returns the number of deliveries created.
 */
export async function fanOut(db: Kysely<Database>, entry: StreamEntry): Promise<number> {
  const { event_id: eventId, type, payload: rawPayload, occurred_at: occurredAt } = entry.fields;
  if (!type || !webhookTypes.has(type)) return 0;
  if (!eventId || !UUID.test(eventId) || !rawPayload) throw new PoisonEntryError('MALFORMED_ENTRY');
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(rawPayload) as Record<string, unknown>;
  } catch {
    throw new PoisonEntryError('MALFORMED_PAYLOAD');
  }
  if (typeof data !== 'object' || Array.isArray(data) || typeof data.productKey !== 'string') {
    throw new PoisonEntryError('MALFORMED_PAYLOAD');
  }
  const productKey = data.productKey;
  const organizationId = typeof data.organizationId === 'string' ? data.organizationId : null;
  const envelope: WebhookEnvelope = {
    id: eventId,
    type,
    occurredAt: occurredAt ?? new Date().toISOString(),
    data,
  };
  let created = 0;
  await processOnce(db, FANOUT_CONSUMER, eventId, async (trx) => {
    const r = await sql`
      insert into umbrella.webhook_deliveries (endpoint_id, event_id, event_type, payload)
      select e.endpoint_id, ${eventId}::uuid, ${type}, ${JSON.stringify(envelope)}::jsonb
      from umbrella.webhook_endpoints e
      join umbrella.products p on p.product_id = e.product_id
      where p.product_key = ${productKey}
        and e.status = 'active'
        and (e.organization_id is null or e.organization_id = ${organizationId}::uuid)
        and ${type} = any (e.event_types)
      on conflict (endpoint_id, event_id) do nothing`.execute(trx);
    created = Number(r.numAffectedRows ?? 0n);
  });
  return created;
}
