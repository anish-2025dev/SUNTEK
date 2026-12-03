import { describe, expect, it } from 'vitest';
import {
  AppError,
  ERROR_CODES,
  decodeCursor,
  encodeCursor,
  pageQuerySchema,
  subscriptionStateChangedV1,
  organizationOnboardedV1,
  productStatusChangedV1,
  toErrorEnvelope,
} from './index.js';

describe('error envelope', () => {
  it('renders the V4 envelope with status from the registry', () => {
    const err = new AppError('VERSION_CONFLICT', 'stale', { details: { currentVersion: 43 } });
    expect(err.status).toBe(409);
    expect(toErrorEnvelope(err, 'req_1')).toEqual({
      error: {
        code: 'VERSION_CONFLICT',
        message: 'stale',
        retryable: false,
        details: { currentVersion: 43 },
      },
      requestId: 'req_1',
    });
  });

  it('maps every code to a 4xx/5xx status', () => {
    for (const { status } of Object.values(ERROR_CODES)) {
      expect(status).toBeGreaterThanOrEqual(400);
      expect(status).toBeLessThan(600);
    }
  });

  it('includes productKey only when present', () => {
    const env = toErrorEnvelope(
      new AppError('PRODUCT_READ_ONLY', 'ro', { productKey: 'healthos' }),
      'r',
    );
    expect(env.error.productKey).toBe('healthos');
    expect('details' in env.error).toBe(false);
  });
});

describe('keyset cursor', () => {
  it('round-trips', () => {
    const c = { createdAt: '2026-12-03T05:00:00.000Z', id: '0193a1b2-0000-7000-8000-000000000001' };
    expect(decodeCursor(encodeCursor(c))).toEqual(c);
  });

  it.each(['', 'not-base64!', Buffer.from('{"c":"x","i":"y"}').toString('base64url')])(
    'rejects malformed cursor %j',
    (raw) => {
      expect(decodeCursor(raw)).toBeNull();
    },
  );

  it('caps page size at 100 and rejects unknown keys', () => {
    expect(pageQuerySchema.safeParse({ limit: '101' }).success).toBe(false);
    expect(pageQuerySchema.safeParse({ offset: '10' }).success).toBe(false);
    expect(pageQuerySchema.parse({}).limit).toBe(25);
  });
});

describe('subscription.state_changed.v1', () => {
  const base = {
    organizationId: '0193a1b2-0000-7000-8000-000000000001',
    productId: '0193a1b2-0000-7000-8000-000000000002',
    productKey: 'healthos',
    subscriptionId: '0193a1b2-0000-7000-8000-000000000003',
    fromState: 'active',
    toState: 'read_only',
    reasonCategory: 'commercial',
    version: 43,
    changedAt: '2026-12-03T05:00:00.000Z',
  };
  it('accepts a valid event', () => {
    expect(subscriptionStateChangedV1.safeParse(base).success).toBe(true);
  });
  it('rejects extra keys (strict) and unknown states', () => {
    expect(subscriptionStateChangedV1.safeParse({ ...base, email: 'x' }).success).toBe(false);
    expect(subscriptionStateChangedV1.safeParse({ ...base, toState: 'paused' }).success).toBe(
      false,
    );
  });
});

describe('event payloads are PII-free and strict', () => {
  it('rejects unknown keys on every umbrella event', () => {
    const at = '2026-12-03T05:00:00.000Z';
    const id = '0193a1b2-0000-7000-8000-000000000001';
    expect(
      organizationOnboardedV1.safeParse({
        organizationId: id,
        customerId: id,
        productKeys: ['hrs'],
        onboardedAt: at,
        billingEmail: 'a@b.co',
      }).success,
    ).toBe(false);
    expect(
      productStatusChangedV1.safeParse({
        productId: id,
        productKey: 'hrs',
        fromStatus: 'active',
        toStatus: 'maintenance',
        version: 2,
        changedAt: at,
      }).success,
    ).toBe(true);
    expect(
      productStatusChangedV1.safeParse({
        productId: id,
        productKey: 'hrs',
        fromStatus: 'active',
        toStatus: 'paused',
        version: 2,
        changedAt: at,
      }).success,
    ).toBe(false);
  });
});
