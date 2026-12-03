import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Kysely } from 'kysely';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  encryptField,
  LocalSecretProvider,
  verifyWebhook,
  WEBHOOK_SIGNATURE_HEADER,
} from '@suntek/crypto-kit';
import { PoisonEntryError } from '@suntek/redis-kit';
import type { Database } from '@suntek/umbrella-db';
import {
  createOrg,
  createPlatformAdmin,
  createProduct,
  createTestDatabase,
  type TestDatabase,
} from '@suntek/umbrella-db/testing';
import { fanOut } from '../../src/fanout.js';
import { WebhookSender } from '../../src/sender.js';
import { HttpsTransport } from '../../src/transport.js';

let tdb: TestDatabase;
let admin: pg.Client;
let worker: Kysely<Database>;
let secrets: LocalSecretProvider;
let product: Awaited<ReturnType<typeof createProduct>>;
let creator: string;
let certDir: string;
let ca: Buffer;
let server: Server;
let port: number;

interface Received {
  path: string;
  body: string;
  headers: Record<string, string | string[] | undefined>;
}
let received: Received[] = [];
let respond: (path: string) => {
  status: number;
  headers?: Record<string, string>;
  hang?: boolean;
} = () => ({
  status: 204,
});

beforeAll(async () => {
  tdb = await createTestDatabase();
  admin = await tdb.admin();
  worker = tdb.db('umbrella_worker_svc', 10);
  secrets = new LocalSecretProvider({ k1: randomBytes(32) }, 'k1', randomBytes(32));
  product = await createProduct(admin, `wd-${randomBytes(3).toString('hex')}`);
  creator = (await createPlatformAdmin(admin, 'super_admin')).identityId;
  certDir = mkdtempSync(join(tmpdir(), 'wh-cert-'));
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:P-256',
      '-nodes',
      '-keyout',
      join(certDir, 'key.pem'),
      '-out',
      join(certDir, 'cert.pem'),
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=DNS:localhost,IP:127.0.0.1',
    ],
    { stdio: 'ignore' },
  );
  ca = readFileSync(join(certDir, 'cert.pem'));
  server = createServer({ key: readFileSync(join(certDir, 'key.pem')), cert: ca }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const r = respond(req.url ?? '');
      received.push({
        path: req.url ?? '',
        body: Buffer.concat(chunks).toString(),
        headers: req.headers,
      });
      if (r.hang) return;
      res.writeHead(r.status, r.headers);
      res.end('ok');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  server.closeAllConnections();
  server.close();
  rmSync(certDir, { recursive: true, force: true });
  await admin.end();
  await tdb.drop();
});
beforeEach(async () => {
  received = [];
  respond = () => ({ status: 204 });
  await admin.query('delete from umbrella.webhook_deliveries');
  await admin.query(`update umbrella.webhook_endpoints set status = 'disabled'`);
});

const secretOf = () => `whsec_${randomBytes(32).toString('base64url')}`;

async function endpoint(
  opts: { path?: string; orgId?: string | null; types?: string[]; host?: string } = {},
) {
  const id = randomUUID();
  const secret = secretOf();
  const ct = await encryptField(secrets, secret, `umbrella.webhook_endpoints.secret:${id}`);
  await admin.query(
    `insert into umbrella.webhook_endpoints (endpoint_id, product_id, organization_id, url, event_types, secret_ciphertext, created_by)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [
      id,
      product.productId,
      opts.orgId ?? null,
      `https://${opts.host ?? 'localhost'}:${String(port)}${opts.path ?? '/hook'}`,
      opts.types ?? ['subscription.state_changed.v1'],
      ct,
      creator,
    ],
  );
  return { id, secret };
}

function entry(type: string, data: Record<string, unknown>, eventId = randomUUID()) {
  return {
    id: '1-0',
    fields: {
      event_id: eventId,
      type,
      occurred_at: new Date().toISOString(),
      payload: JSON.stringify({ productKey: product.productKey, ...data }),
    },
  };
}

const transport = (timeoutMs = 2_000) =>
  new HttpsTransport({ allowPrivateTargets: true, ca, timeoutMs });
const sender = (extra: Partial<ConstructorParameters<typeof WebhookSender>[0]> = {}) =>
  new WebhookSender({ db: worker, secrets, transport: transport(), random: () => 0.5, ...extra });

async function deliveries() {
  const r = await admin.query<{
    status: string;
    attempts: number;
    last_error_code: string | null;
    last_status_code: number | null;
    delay: number;
  }>(
    `select status, attempts, last_error_code, last_status_code,
            extract(epoch from next_attempt_at - now())::float8 as delay
     from umbrella.webhook_deliveries order by created_at`,
  );
  return r.rows;
}

describe('fan-out', () => {
  it('creates one delivery per matching endpoint and deduplicates redelivered entries', async () => {
    const org = await createOrg(admin);
    const other = await createOrg(admin);
    await endpoint(); // all organizations
    await endpoint({ orgId: org.organizationId });
    await endpoint({ orgId: other.organizationId }); // other organization: no
    await endpoint({ types: ['product.status_changed.v1'] }); // other type: no
    const e = entry('subscription.state_changed.v1', {
      organizationId: org.organizationId,
      toState: 'suspended',
    });
    const counts = await Promise.all(Array.from({ length: 5 }, () => fanOut(worker, e)));
    expect(counts.reduce((a, b) => a + b, 0)).toBe(2);
    expect(await deliveries()).toHaveLength(2);
  });

  it('ignores non-webhook events and refuses malformed entries as poison', async () => {
    await endpoint();
    expect(await fanOut(worker, entry('identity.sessions_revoked.v1', {}))).toBe(0);
    const bad = entry('subscription.state_changed.v1', {});
    await expect(
      fanOut(worker, { ...bad, fields: { ...bad.fields, payload: '{nope' } }),
    ).rejects.toBeInstanceOf(PoisonEntryError);
    await expect(
      fanOut(worker, { ...bad, fields: { ...bad.fields, event_id: 'x' } }),
    ).rejects.toBeInstanceOf(PoisonEntryError);
    await expect(
      fanOut(worker, { ...bad, fields: { ...bad.fields, payload: '{"organizationId":"a"}' } }),
    ).rejects.toBeInstanceOf(PoisonEntryError);
  });
});

describe('sender', () => {
  it('delivers a signed event the receiver can verify, exactly as stored', async () => {
    const { secret } = await endpoint();
    const e = entry('subscription.state_changed.v1', {
      organizationId: randomUUID(),
      toState: 'read_only',
    });
    await fanOut(worker, e);
    expect(await sender().tick()).toEqual({ leased: 1, delivered: 1, retried: 0, dead: 0 });
    expect(received).toHaveLength(1);
    const got = received[0]!;
    const header = got.headers[WEBHOOK_SIGNATURE_HEADER] as string;
    expect(verifyWebhook(got.body, header, [secret])).toMatchObject({ ok: true });
    expect(verifyWebhook(got.body, header, [secretOf()])).toMatchObject({ ok: false });
    expect(got.headers['x-suntek-event-id']).toBe(e.fields.event_id);
    expect(JSON.parse(got.body)).toMatchObject({
      id: e.fields.event_id,
      type: 'subscription.state_changed.v1',
      data: { toState: 'read_only' },
    });
    expect((await deliveries())[0]).toMatchObject({
      status: 'delivered',
      attempts: 1,
      last_status_code: 204,
    });
  });

  it('retries on failure with the schedule and dead-letters after the last attempt', async () => {
    await endpoint();
    await fanOut(worker, entry('subscription.state_changed.v1', {}));
    respond = () => ({ status: 503 });
    const dead: string[] = [];
    const s = sender({ onDead: (d) => dead.push(d.errorCode ?? '') });
    expect(await s.tick()).toMatchObject({ retried: 1 });
    const [first] = await deliveries();
    expect(first).toMatchObject({
      status: 'pending',
      attempts: 1,
      last_status_code: 503,
      last_error_code: 'HTTP_STATUS',
    });
    expect(first?.delay).toBeGreaterThan(25);
    expect(first?.delay).toBeLessThan(35);
    await admin.query(
      `update umbrella.webhook_deliveries set attempts = 6, next_attempt_at = now()`,
    );
    expect(await s.tick()).toMatchObject({ dead: 1 });
    expect((await deliveries())[0]).toMatchObject({ status: 'dead', attempts: 7 });
    expect(dead).toEqual(['HTTP_STATUS']);
  });

  it('does not follow redirects and times out slow receivers', async () => {
    await endpoint({ path: '/redirect' });
    await endpoint({ path: '/slow' });
    await fanOut(worker, entry('subscription.state_changed.v1', {}));
    respond = (path) =>
      path === '/redirect'
        ? { status: 302, headers: { location: 'https://169.254.169.254/latest/meta-data' } }
        : { status: 200, hang: true };
    const started = Date.now();
    const r = await sender({ transport: transport(1_000) }).tick();
    expect(r).toMatchObject({ leased: 2, retried: 2 });
    expect(Date.now() - started).toBeLessThan(5_000);
    const codes = (await deliveries()).map((d) => d.last_error_code).sort();
    expect(codes).toEqual(['HTTP_STATUS', 'TIMEOUT']);
    expect(received.filter((x) => x.path.startsWith('/latest'))).toHaveLength(0);
  });

  it('blocks private targets (literal IPs and names resolving to them) without the dev override', async () => {
    const strict = new HttpsTransport({ ca, timeoutMs: 2_000 });
    const body = Buffer.from('{}');
    expect(await strict.post(`https://127.0.0.1:${String(port)}/x`, body, {})).toEqual({
      status: null,
      errorCode: 'SSRF_BLOCKED',
    });
    expect(await strict.post(`https://localhost:${String(port)}/x`, body, {})).toEqual({
      status: null,
      errorCode: 'SSRF_BLOCKED',
    });
    expect(await strict.post(`https://[::1]:${String(port)}/x`, body, {})).toEqual({
      status: null,
      errorCode: 'SSRF_BLOCKED',
    });
    expect(await strict.post(`http://example.com/x`, body, {})).toEqual({
      status: null,
      errorCode: 'SSRF_BLOCKED',
    });
    expect(received).toHaveLength(0);
    const untrusted = new HttpsTransport({ allowPrivateTargets: true, timeoutMs: 2_000 });
    expect(await untrusted.post(`https://localhost:${String(port)}/x`, body, {})).toEqual({
      status: null,
      errorCode: 'TLS_FAILED',
    });
  });

  it('signs with current and previous secrets during the rotation overlap', async () => {
    const { id, secret: oldSecret } = await endpoint();
    const newSecret = secretOf();
    const aad = `umbrella.webhook_endpoints.secret:${id}`;
    await admin.query(
      `update umbrella.webhook_endpoints set previous_secret_ciphertext = secret_ciphertext,
         previous_secret_expires_at = now() + interval '1 hour', secret_ciphertext = $2 where endpoint_id = $1`,
      [id, await encryptField(secrets, newSecret, aad)],
    );
    await fanOut(worker, entry('subscription.state_changed.v1', {}));
    await sender().tick();
    const got = received[0]!;
    const header = got.headers[WEBHOOK_SIGNATURE_HEADER] as string;
    expect(header.split('v1=')).toHaveLength(3);
    expect(verifyWebhook(got.body, header, [oldSecret]).ok).toBe(true);
    expect(verifyWebhook(got.body, header, [newSecret]).ok).toBe(true);
  });

  it('parallel senders deliver every event exactly once, capped per endpoint per batch', async () => {
    await endpoint();
    for (let i = 0; i < 12; i += 1)
      await fanOut(worker, entry('subscription.state_changed.v1', { n: i }));
    const senders = [sender({ batchSize: 3 }), sender({ batchSize: 3 }), sender({ batchSize: 3 })];
    const first = await Promise.all(senders.map((s) => s.lease()));
    for (const batch of first) expect(batch.length).toBeLessThanOrEqual(3);
    await Promise.all(first.flatMap((batch, i) => batch.map((d) => senders[i]!.deliver(d))));
    for (let round = 0; round < 6; round += 1) await Promise.all(senders.map((s) => s.tick()));
    const ids = received.map((r) => (JSON.parse(r.body) as { id: string }).id);
    expect(ids).toHaveLength(12);
    expect(new Set(ids).size).toBe(12);
    expect((await deliveries()).every((d) => d.status === 'delivered')).toBe(true);
  });

  it('a sender that lost its lease cannot overwrite the outcome', async () => {
    await endpoint();
    await fanOut(worker, entry('subscription.state_changed.v1', {}));
    const slow = sender();
    const [leased] = await slow.lease();
    await admin.query(`update umbrella.webhook_deliveries set lease_owner = 'someone-else'`);
    await slow.deliver(leased!);
    expect((await deliveries())[0]).toMatchObject({ status: 'leased' });
  });

  it('skips disabled endpoints until they are enabled again', async () => {
    const { id } = await endpoint();
    await fanOut(worker, entry('subscription.state_changed.v1', {}));
    await admin.query(
      `update umbrella.webhook_endpoints set status = 'disabled' where endpoint_id = $1`,
      [id],
    );
    expect((await sender().tick()).leased).toBe(0);
    await admin.query(
      `update umbrella.webhook_endpoints set status = 'active' where endpoint_id = $1`,
      [id],
    );
    expect((await sender().tick()).delivered).toBe(1);
  });
});
