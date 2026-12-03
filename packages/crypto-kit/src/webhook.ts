import { createHmac, timingSafeEqual } from 'node:crypto';

/** Header carrying `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>[,v1=…]`. */
export const WEBHOOK_SIGNATURE_HEADER = 'x-suntek-signature';
export const WEBHOOK_EVENT_ID_HEADER = 'x-suntek-event-id';
export const WEBHOOK_EVENT_TYPE_HEADER = 'x-suntek-event-type';
/** V4 §10: receivers reject signatures older or newer than ±300 s. */
export const WEBHOOK_TOLERANCE_SECONDS = 300;
const SECRET_PREFIX = 'whsec_';
const MAX_HEADER_LENGTH = 1024;

/** Webhook secrets are shown to operators once, as `whsec_<base64url 32 bytes>`. */
export function isWebhookSecret(value: string): boolean {
  return /^whsec_[A-Za-z0-9_-]{43}$/.test(value);
}

function hmac(secret: string, timestamp: number, rawBody: Buffer | string): Buffer {
  if (!secret.startsWith(SECRET_PREFIX)) throw new Error('invalid webhook secret');
  return createHmac('sha256', secret)
    .update(`${String(timestamp)}.`)
    .update(rawBody)
    .digest();
}

/** Signs the exact bytes that will be sent. One `v1` per secret (current, then previous). */
export function signWebhook(
  rawBody: Buffer | string,
  secrets: readonly string[],
  timestamp: number = Math.floor(Date.now() / 1000),
): string {
  if (secrets.length === 0) throw new Error('no webhook secret');
  return [
    `t=${String(timestamp)}`,
    ...secrets.map((s) => `v1=${hmac(s, timestamp, rawBody).toString('hex')}`),
  ].join(',');
}

export type WebhookVerifyResult =
  { ok: true; timestamp: number } | { ok: false; reason: 'malformed' | 'stale' | 'signature' };

/**
 * Receiver helper (plan W3): checks the timestamp window and compares in constant time **before**
 * the body is parsed. Accepts any of the receiver's secrets (current and, during rotation, previous).
 */
export function verifyWebhook(
  rawBody: Buffer | string,
  header: string | undefined,
  secrets: readonly string[],
  nowSeconds: number = Math.floor(Date.now() / 1000),
  toleranceSeconds: number = WEBHOOK_TOLERANCE_SECONDS,
): WebhookVerifyResult {
  if (!header || header.length > MAX_HEADER_LENGTH) return { ok: false, reason: 'malformed' };
  let timestamp: number | null = null;
  const signatures: Buffer[] = [];
  for (const part of header.split(',')) {
    const [k, v] = part.trim().split('=', 2);
    if (k === 't' && v !== undefined && /^\d{1,12}$/.test(v)) timestamp = Number(v);
    else if (k === 'v1' && v !== undefined && /^[0-9a-f]{64}$/.test(v))
      signatures.push(Buffer.from(v, 'hex'));
  }
  if (timestamp === null || signatures.length === 0 || signatures.length > 4) {
    return { ok: false, reason: 'malformed' };
  }
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) return { ok: false, reason: 'stale' };
  let match = false;
  for (const secret of secrets) {
    if (!secret.startsWith(SECRET_PREFIX)) continue;
    const expected = hmac(secret, timestamp, rawBody);
    for (const sig of signatures) {
      // Evaluate every pair: no early exit that would leak which secret matched.
      if (timingSafeEqual(expected, sig)) match = true;
    }
  }
  return match ? { ok: true, timestamp } : { ok: false, reason: 'signature' };
}
