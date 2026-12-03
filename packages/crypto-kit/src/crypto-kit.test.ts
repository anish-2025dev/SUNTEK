import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  LocalSecretProvider,
  ciphertextKeyId,
  constantTimeEqual,
  decryptField,
  encryptField,
  lookupHash,
  normalizePhoneE164,
  randomToken,
  sha256,
} from './index.js';

const k1 = randomBytes(32);
const k2 = randomBytes(32);
const lookup = randomBytes(32);
const p1 = new LocalSecretProvider({ k1 }, 'k1', lookup);

describe('field encryption', () => {
  it('round-trips and never repeats ciphertext for the same input', async () => {
    const a = await encryptField(p1, 'billing@example.test', 'customers.billing_email:1');
    const b = await encryptField(p1, 'billing@example.test', 'customers.billing_email:1');
    expect(a.equals(b)).toBe(false);
    expect(await decryptField(p1, a, 'customers.billing_email:1')).toBe('billing@example.test');
  });

  it('fails when AAD (row/column binding) differs', async () => {
    const ct = await encryptField(p1, 'x', 'customers.billing_email:1');
    await expect(decryptField(p1, ct, 'customers.billing_email:2')).rejects.toThrow();
  });

  it('fails on tampering', async () => {
    const ct = await encryptField(p1, 'secret', 'aad');
    ct[ct.length - 1] = (ct[ct.length - 1] ?? 0) ^ 1;
    await expect(decryptField(p1, ct, 'aad')).rejects.toThrow();
  });

  it('keeps old keys readable after rotation', async () => {
    const old = await encryptField(p1, 'v', 'aad');
    const rotated = new LocalSecretProvider({ k1, k2 }, 'k2', lookup);
    const fresh = await encryptField(rotated, 'v', 'aad');
    expect(ciphertextKeyId(old)).toBe('k1');
    expect(ciphertextKeyId(fresh)).toBe('k2');
    expect(await decryptField(rotated, old, 'aad')).toBe('v');
    await expect(
      decryptField(new LocalSecretProvider({ k2 }, 'k2', lookup), old, 'aad'),
    ).rejects.toThrow(/unknown data key/);
  });

  it('validates key material', () => {
    expect(() => new LocalSecretProvider({ k1: randomBytes(16) }, 'k1', lookup)).toThrow(
      /32 bytes/,
    );
    expect(() => new LocalSecretProvider({ k1 }, 'nope', lookup)).toThrow(/active/);
    expect(() => new LocalSecretProvider({ k1 }, 'k1', randomBytes(8))).toThrow(/lookup/);
  });

  it('parses env configuration', async () => {
    const p = LocalSecretProvider.fromEnv({
      SUNTEK_DATA_KEYS: `k1:${k1.toString('base64')}`,
      SUNTEK_ACTIVE_DATA_KEY: 'k1',
      SUNTEK_LOOKUP_KEY: lookup.toString('base64'),
    });
    expect((await p.activeDataKey()).keyId).toBe('k1');
    expect(() => LocalSecretProvider.fromEnv({})).toThrow(/required/);
  });
});

describe('lookup hashes', () => {
  it('normalises email case and whitespace', async () => {
    const a = await lookupHash(p1, 'email', ' Owner@Example.TEST ');
    const b = await lookupHash(p1, 'email', 'owner@example.test');
    expect(a.equals(b)).toBe(true);
    expect(a.length).toBe(32);
  });

  it('domain-separates kinds and depends on the key', async () => {
    const other = new LocalSecretProvider({ k1 }, 'k1', randomBytes(32));
    const a = await lookupHash(p1, 'phone', '+919876543210');
    expect(a.equals(await lookupHash(other, 'phone', '+919876543210'))).toBe(false);
  });

  it('requires E.164 phones and valid emails', async () => {
    expect(normalizePhoneE164('+91 98765-43210')).toBe('+919876543210');
    expect(() => normalizePhoneE164('09876543210')).toThrow();
    await expect(lookupHash(p1, 'email', 'not-an-email')).rejects.toThrow();
  });
});

describe('hash helpers', () => {
  it('random tokens are 256-bit and unique', () => {
    const a = randomToken();
    expect(Buffer.from(a, 'base64url').length).toBe(32);
    expect(a).not.toBe(randomToken());
  });
  it('constant-time equality handles length mismatch', () => {
    expect(constantTimeEqual(sha256('a'), sha256('a'))).toBe(true);
    expect(constantTimeEqual(sha256('a'), Buffer.alloc(1))).toBe(false);
  });
});
