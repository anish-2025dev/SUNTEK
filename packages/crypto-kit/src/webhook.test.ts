import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { isWebhookSecret, signWebhook, verifyWebhook } from './webhook.js';

const secret = () => `whsec_${randomBytes(32).toString('base64url')}`;
const body = Buffer.from('{"type":"subscription.state_changed.v1","data":{"toState":"suspended"}}');
const T = 1_800_000_000;

describe('webhook signatures', () => {
  it('round-trips with the exact raw body and secret format', () => {
    const s = secret();
    expect(isWebhookSecret(s)).toBe(true);
    expect(isWebhookSecret('whsec_short')).toBe(false);
    const header = signWebhook(body, [s], T);
    expect(header).toMatch(/^t=1800000000,v1=[0-9a-f]{64}$/);
    expect(verifyWebhook(body, header, [s], T)).toEqual({ ok: true, timestamp: T });
    expect(verifyWebhook(body.toString(), header, [s], T + 300).ok).toBe(true);
  });

  it('rejects tampered bodies, wrong secrets and timestamps outside ±300 s', () => {
    const s = secret();
    const header = signWebhook(body, [s], T);
    expect(verifyWebhook(Buffer.from(`${body.toString()} `), header, [s], T)).toEqual({
      ok: false,
      reason: 'signature',
    });
    expect(verifyWebhook(body, header, [secret()], T)).toEqual({ ok: false, reason: 'signature' });
    expect(verifyWebhook(body, header, [s], T + 301)).toEqual({ ok: false, reason: 'stale' });
    expect(verifyWebhook(body, header, [s], T - 301)).toEqual({ ok: false, reason: 'stale' });
    // Re-using a valid v1 with a new timestamp does not verify (timestamp is signed).
    const forged = header.replace(`t=${String(T)}`, `t=${String(T + 100)}`);
    expect(verifyWebhook(body, forged, [s], T + 100)).toEqual({ ok: false, reason: 'signature' });
  });

  it('supports rotation: signed with current and previous, verified with either', () => {
    const current = secret();
    const previous = secret();
    const header = signWebhook(body, [current, previous], T);
    expect(header.split('v1=')).toHaveLength(3);
    expect(verifyWebhook(body, header, [previous], T).ok).toBe(true);
    expect(verifyWebhook(body, header, [current], T).ok).toBe(true);
    expect(verifyWebhook(body, signWebhook(body, [current], T), [previous, current], T).ok).toBe(
      true,
    );
  });

  it('rejects malformed headers without throwing', () => {
    const s = secret();
    for (const h of [
      undefined,
      '',
      'v1=abc',
      't=1',
      't=x,v1=' + 'a'.repeat(64),
      'x'.repeat(2000),
      `t=${String(T)},v1=${'g'.repeat(64)}`,
    ]) {
      expect(verifyWebhook(body, h, [s], T)).toEqual({ ok: false, reason: 'malformed' });
    }
    expect(() => signWebhook(body, ['not-a-secret'], T)).toThrow();
    expect(() => signWebhook(body, [], T)).toThrow();
    expect(verifyWebhook(body, signWebhook(body, [s], T), ['not-a-secret'], T).ok).toBe(false);
  });
});
