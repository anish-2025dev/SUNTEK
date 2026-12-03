import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import type { ISecretProvider } from './secret-provider.js';

/**
 * Field-level envelope encryption: AES-256-GCM, random 96-bit nonce, AAD binding the ciphertext to
 * its context (e.g. "umbrella.customers.billing_email:<customer_id>") so values cannot be swapped
 * between rows or columns.
 *
 * Layout: 0x01 | keyIdLen(1) | keyId | nonce(12) | tag(16) | ciphertext
 */
const VERSION = 0x01;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export async function encryptField(
  provider: ISecretProvider,
  plaintext: string,
  aad: string,
): Promise<Buffer> {
  const { keyId, key } = await provider.activeDataKey();
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const kid = Buffer.from(keyId, 'utf8');
  return Buffer.concat([Buffer.from([VERSION, kid.length]), kid, nonce, cipher.getAuthTag(), ct]);
}

export async function decryptField(
  provider: ISecretProvider,
  blob: Buffer,
  aad: string,
): Promise<string> {
  if (blob.length < 2 || blob[0] !== VERSION) throw new Error('unsupported ciphertext version');
  const kidLen = blob[1] ?? 0;
  const headerEnd = 2 + kidLen;
  if (blob.length < headerEnd + NONCE_BYTES + TAG_BYTES) throw new Error('ciphertext truncated');
  const keyId = blob.subarray(2, headerEnd).toString('utf8');
  const dataKey = await provider.dataKeyById(keyId);
  if (!dataKey) throw new Error('unknown data key');
  const nonce = blob.subarray(headerEnd, headerEnd + NONCE_BYTES);
  const tag = blob.subarray(headerEnd + NONCE_BYTES, headerEnd + NONCE_BYTES + TAG_BYTES);
  const ct = blob.subarray(headerEnd + NONCE_BYTES + TAG_BYTES);
  const decipher = createDecipheriv('aes-256-gcm', dataKey.key, nonce, {
    authTagLength: TAG_BYTES,
  });
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

/** Returns the key id a ciphertext was written with (for rotation jobs). */
export function ciphertextKeyId(blob: Buffer): string {
  const kidLen = blob[1] ?? 0;
  return blob.subarray(2, 2 + kidLen).toString('utf8');
}

export type LookupKind = 'email' | 'phone';

export function normalizeEmail(value: string): string {
  const v = value.normalize('NFC').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) || v.length > 254) throw new Error('invalid email');
  return v;
}

/** Accepts E.164 only (`+` then 8–15 digits); callers normalise national formats first. */
export function normalizePhoneE164(value: string): string {
  const v = value.replace(/[\s()-]/g, '');
  if (!/^\+[1-9]\d{7,14}$/.test(v)) throw new Error('invalid E.164 phone');
  return v;
}

/** Deterministic HMAC-SHA-256 lookup hash (32 bytes) over a normalised value, domain-separated by kind. */
export async function lookupHash(
  provider: ISecretProvider,
  kind: LookupKind,
  value: string,
): Promise<Buffer> {
  const normalized = kind === 'email' ? normalizeEmail(value) : normalizePhoneE164(value);
  return createHmac('sha256', await provider.lookupKey())
    .update(`${kind}\u0000${normalized}`, 'utf8')
    .digest();
}
