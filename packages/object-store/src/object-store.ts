/** Cloud-portable object storage (V4 §11). Domain code depends only on this interface. */
export interface PutObjectInput {
  key: string;
  body: Buffer;
  contentType: string;
  /** Hex SHA-256 of `body`; the adapter verifies it before upload and stores it as metadata. */
  sha256Hex: string;
}

export interface ObjectHead {
  key: string;
  size: number;
  contentType: string | undefined;
  sha256Hex: string | undefined;
}

export interface IObjectStore {
  put(input: PutObjectInput): Promise<void>;
  get(key: string): Promise<Buffer | null>;
  head(key: string): Promise<ObjectHead | null>;
  delete(key: string): Promise<void>;
}

const KEY_RE = /^[a-z0-9][a-z0-9/_.-]{0,1023}$/;

export function assertObjectKey(key: string): void {
  if (!KEY_RE.test(key) || key.includes('..') || key.includes('//')) {
    throw new Error('invalid object key');
  }
}
