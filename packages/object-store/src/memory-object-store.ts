import { createHash } from 'node:crypto';
import {
  assertObjectKey,
  type IObjectStore,
  type ObjectHead,
  type PutObjectInput,
} from './object-store.js';

/** In-memory adapter for unit tests; passes the same conformance suite as real adapters. */
export class MemoryObjectStore implements IObjectStore {
  private readonly objects = new Map<
    string,
    { body: Buffer; contentType: string; sha256Hex: string }
  >();

  put(input: PutObjectInput): Promise<void> {
    assertObjectKey(input.key);
    if (createHash('sha256').update(input.body).digest('hex') !== input.sha256Hex) {
      return Promise.reject(new Error('sha256 mismatch'));
    }
    this.objects.set(input.key, {
      body: Buffer.from(input.body),
      contentType: input.contentType,
      sha256Hex: input.sha256Hex,
    });
    return Promise.resolve();
  }

  get(key: string): Promise<Buffer | null> {
    assertObjectKey(key);
    const o = this.objects.get(key);
    return Promise.resolve(o ? Buffer.from(o.body) : null);
  }

  head(key: string): Promise<ObjectHead | null> {
    assertObjectKey(key);
    const o = this.objects.get(key);
    return Promise.resolve(
      o ? { key, size: o.body.length, contentType: o.contentType, sha256Hex: o.sha256Hex } : null,
    );
  }

  delete(key: string): Promise<void> {
    assertObjectKey(key);
    this.objects.delete(key);
    return Promise.resolve();
  }
}
