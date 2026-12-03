import { createHash } from 'node:crypto';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  NoSuchKey,
  NotFound,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import {
  assertObjectKey,
  type IObjectStore,
  type ObjectHead,
  type PutObjectInput,
} from './object-store.js';

export type S3Flavor = 'generic' | 'oci';

export interface S3ObjectStoreOptions {
  flavor: S3Flavor;
  endpoint: string;
  region: string;
  bucket: string;
  /** Tenant/plane prefix, e.g. "umbrella/". Every key is stored under it. */
  prefix: string;
  accessKeyId: string;
  secretAccessKey: string;
  requestTimeoutMs?: number;
}

/**
 * S3-compatible adapter for SeaweedFS (dev/CI) and OCI Object Storage. OCI quirks (V4 §11) stay here:
 * AWS SDK v3 checksum defaults must be WHEN_REQUIRED; lifecycle rules use the OCI native API (not
 * S3 XML); CORS is not configurable through S3, so browsers never talk to the bucket directly.
 */
export class S3ObjectStore implements IObjectStore {
  private readonly client: S3Client;

  constructor(private readonly options: S3ObjectStoreOptions) {
    if (!/^[a-z0-9][a-z0-9-]*\/$/.test(options.prefix))
      throw new Error('prefix must look like "plane/"');
    this.client = new S3Client({
      endpoint: options.endpoint,
      region: options.region,
      forcePathStyle: true,
      credentials: { accessKeyId: options.accessKeyId, secretAccessKey: options.secretAccessKey },
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      maxAttempts: 3,
      requestHandler: {
        requestTimeout: options.requestTimeoutMs ?? 10_000,
        connectionTimeout: 3_000,
      },
    });
  }

  private fullKey(key: string): string {
    assertObjectKey(key);
    return `${this.options.prefix}${key}`;
  }

  async put(input: PutObjectInput): Promise<void> {
    const actual = createHash('sha256').update(input.body).digest('hex');
    if (actual !== input.sha256Hex) throw new Error('sha256 mismatch');
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.options.bucket,
        Key: this.fullKey(input.key),
        Body: input.body,
        ContentType: input.contentType,
        Metadata: { sha256: actual },
      }),
    );
  }

  async get(key: string): Promise<Buffer | null> {
    try {
      const res = await this.client.send(
        new GetObjectCommand({ Bucket: this.options.bucket, Key: this.fullKey(key) }),
      );
      if (!res.Body) return null;
      return Buffer.from(await res.Body.transformToByteArray());
    } catch (err) {
      if (err instanceof NoSuchKey || err instanceof NotFound) return null;
      throw err;
    }
  }

  async head(key: string): Promise<ObjectHead | null> {
    try {
      const res = await this.client.send(
        new HeadObjectCommand({ Bucket: this.options.bucket, Key: this.fullKey(key) }),
      );
      return {
        key,
        size: res.ContentLength ?? 0,
        contentType: res.ContentType,
        sha256Hex: res.Metadata?.sha256,
      };
    } catch (err) {
      if (err instanceof NotFound || (err as { name?: string }).name === 'NotFound') return null;
      throw err;
    }
  }

  async delete(key: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.options.bucket, Key: this.fullKey(key) }),
    );
  }

  destroy(): void {
    this.client.destroy();
  }
}
