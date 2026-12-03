import { createHash, randomUUID } from 'node:crypto';
import type { IObjectStore } from './object-store.js';

export interface ConformanceCheck {
  name: string;
  run: () => Promise<void>;
}

function check(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`conformance: ${msg}`);
}

/** Behaviour every IObjectStore adapter (memory, SeaweedFS S3, OCI, Azure) must satisfy. */
export function objectStoreConformance(store: IObjectStore): ConformanceCheck[] {
  const key = `conformance/${randomUUID()}.bin`;
  const body = Buffer.from(`suntek-${randomUUID()}`);
  const sha256Hex = createHash('sha256').update(body).digest('hex');
  return [
    {
      name: 'missing object reads as null',
      run: async () => {
        check((await store.get(key)) === null, 'get missing');
        check((await store.head(key)) === null, 'head missing');
      },
    },
    {
      name: 'put then get/head returns identical bytes and sha256 metadata',
      run: async () => {
        await store.put({ key, body, contentType: 'application/octet-stream', sha256Hex });
        const got = await store.get(key);
        check(got?.equals(body) === true, 'bytes differ');
        const head = await store.head(key);
        check(head?.size === body.length, 'size');
        check(head?.sha256Hex === sha256Hex, 'sha256 metadata');
      },
    },
    {
      name: 'put rejects a wrong sha256',
      run: async () => {
        let failed = false;
        try {
          await store.put({
            key: `${key}.bad`,
            body,
            contentType: 'text/plain',
            sha256Hex: '0'.repeat(64),
          });
        } catch {
          failed = true;
        }
        check(failed, 'wrong sha256 accepted');
      },
    },
    {
      name: 'rejects path traversal keys',
      run: async () => {
        let failed = false;
        try {
          await store.get('../etc/passwd');
        } catch {
          failed = true;
        }
        check(failed, 'traversal accepted');
      },
    },
    {
      name: 'delete removes the object',
      run: async () => {
        await store.delete(key);
        check((await store.get(key)) === null, 'still present');
      },
    },
  ];
}
