import { randomUUID } from 'node:crypto';
import { sql, type Kysely, type RawBuilder } from 'kysely';
import {
  decryptField,
  signWebhook,
  WEBHOOK_EVENT_ID_HEADER,
  WEBHOOK_EVENT_TYPE_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
  type ISecretProvider,
} from '@suntek/crypto-kit';
import type { Database } from '@suntek/umbrella-db';
import { MAX_ATTEMPTS, nextDelaySeconds } from './schedule.js';
import type { WebhookTransport } from './transport.js';

export const MAX_BODY_BYTES = 64 * 1024;

export interface SenderOptions {
  db: Kysely<Database>;
  secrets: ISecretProvider;
  transport: WebhookTransport;
  owner?: string;
  batchSize?: number;
  /** In-flight deliveries per endpoint in one batch (plan: 4). */
  perEndpoint?: number;
  /** Lease must outlive the transport timeout. */
  leaseSeconds?: number;
  random?: () => number;
  onDead?: (d: { deliveryId: string; endpointId: string; errorCode: string | null }) => void;
}

interface Leased {
  delivery_id: string;
  endpoint_id: string;
  event_id: string;
  event_type: string;
  payload: unknown;
  attempts: number;
  url: string;
  secret_ciphertext: Buffer;
  previous_secret_ciphertext: Buffer | null;
  previous_valid: boolean;
}

export interface SenderTickResult {
  leased: number;
  delivered: number;
  retried: number;
  dead: number;
}

/**
 * Webhook sender (plan W2). Lease (SKIP LOCKED, ≤ `perEndpoint` per endpoint per batch) and commit;
 * POST outside any transaction; then record the outcome only if this owner still holds the lease.
 */
export class WebhookSender {
  readonly owner: string;
  private readonly batchSize: number;
  private readonly perEndpoint: number;
  private readonly leaseSeconds: number;

  constructor(private readonly options: SenderOptions) {
    this.owner = options.owner ?? `sender-${randomUUID()}`;
    this.batchSize = options.batchSize ?? 20;
    this.perEndpoint = options.perEndpoint ?? 4;
    this.leaseSeconds = options.leaseSeconds ?? 60;
  }

  async lease(): Promise<Leased[]> {
    const lease = `${String(this.leaseSeconds)} seconds`;
    const r = await sql<Leased>`
      with due as (
        select d.delivery_id,
               row_number() over (partition by d.endpoint_id order by d.next_attempt_at, d.delivery_id) as rn
        from umbrella.webhook_deliveries d
        join umbrella.webhook_endpoints e on e.endpoint_id = d.endpoint_id and e.status = 'active'
        where d.status in ('pending', 'leased') and d.next_attempt_at <= now()
        order by d.next_attempt_at
        limit ${this.batchSize * 10}
      ), pick as (
        select d.delivery_id from umbrella.webhook_deliveries d
        join due on due.delivery_id = d.delivery_id and due.rn <= ${this.perEndpoint}
        order by d.next_attempt_at
        limit ${this.batchSize}
        for update of d skip locked
      )
      update umbrella.webhook_deliveries w set
        status = 'leased', lease_owner = ${this.owner},
        lease_until = now() + ${lease}::interval, next_attempt_at = now() + ${lease}::interval,
        attempts = w.attempts + 1
      from pick, umbrella.webhook_endpoints e
      where w.delivery_id = pick.delivery_id and e.endpoint_id = w.endpoint_id
        and w.status in ('pending', 'leased') and w.next_attempt_at <= now()
      returning w.delivery_id, w.endpoint_id, w.event_id, w.event_type, w.payload, w.attempts, e.url,
        e.secret_ciphertext, e.previous_secret_ciphertext,
        coalesce(e.previous_secret_expires_at > now(), false) as previous_valid`.execute(
      this.options.db,
    );
    return r.rows;
  }

  private async signingSecrets(d: Leased): Promise<string[]> {
    const aad = `umbrella.webhook_endpoints.secret:${d.endpoint_id}`;
    const secrets = [await decryptField(this.options.secrets, d.secret_ciphertext, aad)];
    if (d.previous_valid && d.previous_secret_ciphertext) {
      secrets.push(await decryptField(this.options.secrets, d.previous_secret_ciphertext, aad));
    }
    return secrets;
  }

  /** Sends one leased delivery and records the outcome. */
  async deliver(d: Leased): Promise<'delivered' | 'retried' | 'dead'> {
    const body = Buffer.from(JSON.stringify(d.payload));
    if (body.length > MAX_BODY_BYTES) return this.finish(d, null, 'PAYLOAD_TOO_LARGE', true);
    let secrets: string[];
    try {
      secrets = await this.signingSecrets(d);
    } catch {
      return this.finish(d, null, 'SECRET_UNAVAILABLE', false);
    }
    const result = await this.options.transport.post(d.url, body, {
      'content-type': 'application/json',
      'user-agent': 'Suntek-Webhooks/1',
      [WEBHOOK_SIGNATURE_HEADER]: signWebhook(body, secrets),
      [WEBHOOK_EVENT_ID_HEADER]: d.event_id,
      [WEBHOOK_EVENT_TYPE_HEADER]: d.event_type,
      'x-suntek-delivery-id': d.delivery_id,
    });
    if (result.status !== null && result.status >= 200 && result.status < 300) {
      return this.finish(d, result.status, null, false);
    }
    const code = result.errorCode ?? (result.status !== null ? 'HTTP_STATUS' : 'SEND_FAILED');
    return this.finish(d, result.status, code, false);
  }

  private async finish(
    d: Leased,
    status: number | null,
    errorCode: string | null,
    permanent: boolean,
  ): Promise<'delivered' | 'retried' | 'dead'> {
    const statusCode = status !== null && status >= 100 && status <= 599 ? status : null;
    const update = (values: Parameters<typeof this.record>[1]) =>
      this.record(d.delivery_id, values);
    if (errorCode === null) {
      await update({
        status: 'delivered',
        delivered_at: sql<Date>`now()`,
        last_status_code: statusCode,
        last_error_code: null,
        lease_owner: null,
        lease_until: null,
      });
      return 'delivered';
    }
    const delay = permanent ? null : nextDelaySeconds(d.attempts, this.options.random);
    if (delay === null) {
      await update({
        status: 'dead',
        last_status_code: statusCode,
        last_error_code: errorCode,
        lease_owner: null,
        lease_until: null,
      });
      this.options.onDead?.({ deliveryId: d.delivery_id, endpointId: d.endpoint_id, errorCode });
      return 'dead';
    }
    await update({
      status: 'pending',
      next_attempt_at: sql<Date>`now() + make_interval(secs => ${delay})`,
      last_status_code: statusCode,
      last_error_code: errorCode,
      lease_owner: null,
      lease_until: null,
    });
    return 'retried';
  }

  /** Writes an outcome only while this owner still holds the lease. */
  private async record(
    deliveryId: string,
    values: {
      status: 'delivered' | 'pending' | 'dead';
      delivered_at?: RawBuilder<Date>;
      next_attempt_at?: RawBuilder<Date>;
      last_status_code: number | null;
      last_error_code: string | null;
      lease_owner: null;
      lease_until: null;
    },
  ): Promise<void> {
    await this.options.db
      .updateTable('umbrella.webhook_deliveries')
      .set(values)
      .where('delivery_id', '=', deliveryId)
      .where('status', '=', 'leased')
      .where('lease_owner', '=', this.owner)
      .execute();
  }

  async tick(): Promise<SenderTickResult> {
    const leased = await this.lease();
    const outcomes = await Promise.all(leased.map((d) => this.deliver(d)));
    return {
      leased: leased.length,
      delivered: outcomes.filter((o) => o === 'delivered').length,
      retried: outcomes.filter((o) => o === 'retried').length,
      dead: outcomes.filter((o) => o === 'dead').length,
    };
  }
}

export { MAX_ATTEMPTS };
