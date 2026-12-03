/**
 * Cloud-portable key access. Local (env/file) in dev/test; OCI Vault and Azure Key Vault adapters
 * implement the same interface (Sprint 7). Keys never leave this boundary except as in-memory buffers.
 */
export interface DataKey {
  keyId: string;
  key: Buffer;
}

export interface ISecretProvider {
  /** Key used for new encryptions. */
  activeDataKey(): Promise<DataKey>;
  /** Any key still able to decrypt (rotation keeps old keys readable). */
  dataKeyById(keyId: string): Promise<DataKey | null>;
  /** HMAC key for deterministic lookup hashes. */
  lookupKey(): Promise<Buffer>;
}

const KEY_ID = /^[A-Za-z0-9._-]{1,32}$/;

/**
 * Reads `SUNTEK_DATA_KEYS="k1:<base64 32 bytes>,k2:<...>"`, `SUNTEK_ACTIVE_DATA_KEY=k2` and
 * `SUNTEK_LOOKUP_KEY=<base64 >=32 bytes>`.
 */
export class LocalSecretProvider implements ISecretProvider {
  private readonly keys: Map<string, Buffer>;

  constructor(
    keys: Record<string, Buffer>,
    private readonly activeId: string,
    private readonly lookup: Buffer,
  ) {
    this.keys = new Map(Object.entries(keys));
    for (const [id, key] of this.keys) {
      if (!KEY_ID.test(id)) throw new Error(`invalid data key id: ${id}`);
      if (key.length !== 32) throw new Error(`data key ${id} must be 32 bytes`);
    }
    if (!this.keys.has(activeId)) throw new Error('active data key id not found');
    if (lookup.length < 32) throw new Error('lookup key must be at least 32 bytes');
  }

  static fromEnv(env: Record<string, string | undefined>): LocalSecretProvider {
    const raw = env.SUNTEK_DATA_KEYS;
    const active = env.SUNTEK_ACTIVE_DATA_KEY;
    const lookup = env.SUNTEK_LOOKUP_KEY;
    if (!raw || !active || !lookup) {
      throw new Error(
        'SUNTEK_DATA_KEYS, SUNTEK_ACTIVE_DATA_KEY and SUNTEK_LOOKUP_KEY are required',
      );
    }
    const keys: Record<string, Buffer> = {};
    for (const part of raw.split(',')) {
      const idx = part.indexOf(':');
      if (idx <= 0) throw new Error('SUNTEK_DATA_KEYS entries must be id:base64');
      keys[part.slice(0, idx).trim()] = Buffer.from(part.slice(idx + 1).trim(), 'base64');
    }
    return new LocalSecretProvider(keys, active, Buffer.from(lookup, 'base64'));
  }

  activeDataKey(): Promise<DataKey> {
    const key = this.keys.get(this.activeId);
    if (!key) return Promise.reject(new Error('active key missing'));
    return Promise.resolve({ keyId: this.activeId, key });
  }

  dataKeyById(keyId: string): Promise<DataKey | null> {
    const key = this.keys.get(keyId);
    return Promise.resolve(key ? { keyId, key } : null);
  }

  lookupKey(): Promise<Buffer> {
    return Promise.resolve(this.lookup);
  }
}
