import { createHash } from 'node:crypto';
import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { S3ObjectStore } from '@suntek/object-store';
import {
  createPlatformAdmin,
  createProduct,
  createTestDatabase,
  type TestDatabase,
} from '@suntek/umbrella-db/testing';
import { createTestApp, newKey, type TestApp } from '../support/app.js';

const endpoint = process.env.S3_ENDPOINT ?? 'http://127.0.0.1:8333';
const accessKeyId = process.env.S3_ACCESS_KEY ?? 'suntek-dev';
const secretAccessKey = process.env.S3_SECRET_KEY ?? 'suntek-dev-secret';
const bucket = 'suntek-umbrella-it';

let tdb: TestDatabase;
let admin: pg.Client;
let t: TestApp;
let store: S3ObjectStore;

beforeAll(async () => {
  const s3 = new S3Client({
    endpoint,
    region: 'us-east-1',
    forcePathStyle: true,
    credentials: { accessKeyId, secretAccessKey },
  });
  await s3.send(new CreateBucketCommand({ Bucket: bucket })).catch((err: unknown) => {
    const name = (err as { name?: string }).name;
    if (name !== 'BucketAlreadyOwnedByYou' && name !== 'BucketAlreadyExists') throw err;
  });
  s3.destroy();
  store = new S3ObjectStore({
    flavor: 'generic',
    endpoint,
    region: 'us-east-1',
    bucket,
    prefix: 'umbrella/',
    accessKeyId,
    secretAccessKey,
  });
  tdb = await createTestDatabase();
  admin = await tdb.admin();
  t = await createTestApp(tdb, { objectStore: store });
});
afterAll(async () => {
  await t.close();
  store.destroy();
  await admin.end();
  await tdb.drop();
});

describe('agreements on real S3 storage (SeaweedFS)', () => {
  it('stores, publishes and serves a PDF with its hash verified end to end', async () => {
    const sa = await t.token(await createPlatformAdmin(admin, 'super_admin'));
    const p = await createProduct(admin);
    const base = `/v1/admin/products/${p.productKey}/agreements`;
    const pdf = Buffer.concat([
      Buffer.from('%PDF-1.7\n'),
      Buffer.alloc(200 * 1024, 0x20),
      Buffer.from('\n%%EOF'),
    ]);
    const created = await t.call('POST', base, {
      token: sa,
      key: newKey(),
      body: {
        agreementKey: 'dpa',
        title: 'Data Processing Agreement',
        contentType: 'application/pdf',
        bodyBase64: pdf.toString('base64'),
      },
    });
    expect(created.statusCode).toBe(201);
    const sha = createHash('sha256').update(pdf).digest('hex');
    expect(created.json().bodySha256).toBe(sha);
    const id = created.json().agreementId as string;
    const pub = await t.call('POST', `${base}/${id}/publish`, { token: sa, key: newKey() });
    expect(pub.statusCode).toBe(200);
    const content = await t.call('GET', `${base}/${id}/content`, { token: sa });
    expect(content.statusCode).toBe(200);
    expect(Buffer.from(content.json().bodyBase64 as string, 'base64').equals(pdf)).toBe(true);
  });
});
