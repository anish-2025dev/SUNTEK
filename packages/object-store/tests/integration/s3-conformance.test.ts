import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { S3ObjectStore, objectStoreConformance } from '../../src/index.js';

const endpoint = process.env.S3_ENDPOINT ?? 'http://127.0.0.1:9000';
const accessKeyId = process.env.S3_ACCESS_KEY ?? 'suntek-dev';
const secretAccessKey = process.env.S3_SECRET_KEY ?? 'suntek-dev-secret';
const bucket = 'suntek-conformance';
const store = new S3ObjectStore({
  flavor: 'generic',
  endpoint,
  region: 'us-east-1',
  bucket,
  prefix: 'umbrella/',
  accessKeyId,
  secretAccessKey,
});

beforeAll(async () => {
  const admin = new S3Client({
    endpoint,
    region: 'us-east-1',
    forcePathStyle: true,
    credentials: { accessKeyId, secretAccessKey },
  });
  await admin.send(new CreateBucketCommand({ Bucket: bucket })).catch((err: unknown) => {
    const name = (err as { name?: string }).name;
    if (name !== 'BucketAlreadyOwnedByYou' && name !== 'BucketAlreadyExists') throw err;
  });
  admin.destroy();
});
afterAll(() => {
  store.destroy();
});

describe('S3ObjectStore (SeaweedFS S3) conformance', () => {
  for (const c of objectStoreConformance(store)) {
    it(c.name, c.run);
  }
});
