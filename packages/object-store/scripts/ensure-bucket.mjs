// Creates an S3 bucket if it does not exist (dev/CI SeaweedFS only; deployed buckets are
// provisioned by infrastructure). Usage: node scripts/ensure-bucket.mjs <bucket>
// Reads S3_ENDPOINT, S3_ACCESS_KEY, S3_SECRET_KEY and optional S3_REGION.
import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3';

const bucket = process.argv[2];
if (!bucket || !/^[a-z0-9][a-z0-9.-]{2,62}$/.test(bucket)) {
  console.error('usage: ensure-bucket.mjs <bucket>');
  process.exit(2);
}
const client = new S3Client({
  endpoint: process.env.S3_ENDPOINT,
  region: process.env.S3_REGION ?? 'us-east-1',
  forcePathStyle: true,
  credentials: {
    accessKeyId: process.env.S3_ACCESS_KEY ?? '',
    secretAccessKey: process.env.S3_SECRET_KEY ?? '',
  },
  requestChecksumCalculation: 'WHEN_REQUIRED',
});
try {
  await client.send(new CreateBucketCommand({ Bucket: bucket }));
  console.log(`created bucket ${bucket}`);
} catch (err) {
  if (err?.name !== 'BucketAlreadyOwnedByYou' && err?.name !== 'BucketAlreadyExists') throw err;
  console.log(`bucket ${bucket} exists`);
} finally {
  client.destroy();
}
