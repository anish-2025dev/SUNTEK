import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { fromDatabaseError } from '@suntek/http-kit';
import { requestFingerprint, stableStringify } from './idempotency.js';
import { canChangeProductStatus } from '../modules/products/service.js';

describe('stableStringify / requestFingerprint', () => {
  it('is independent of key order and drops undefined', () => {
    expect(stableStringify({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: undefined } })).toBe(
      '{"a":{"d":[1,{"x":1,"y":2}]},"b":1}',
    );
    expect(requestFingerprint({ a: 1, b: 2 }).equals(requestFingerprint({ b: 2, a: 1 }))).toBe(
      true,
    );
    expect(requestFingerprint({ a: 1 }).equals(requestFingerprint({ a: '1' }))).toBe(false);
  });
});

describe('fromDatabaseError', () => {
  const dbErr = (code: string) =>
    Object.assign(new pg.DatabaseError('boom: secret_constraint_name', 1, 'error'), { code });
  it('maps SQLSTATEs without leaking constraint names', () => {
    expect(fromDatabaseError(dbErr('23505'))).toMatchObject({ code: 'CONFLICT', status: 409 });
    expect(fromDatabaseError(dbErr('23514'))).toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(fromDatabaseError(dbErr('40P01'))).toMatchObject({ code: 'CONFLICT', retryable: true });
    expect(fromDatabaseError(dbErr('57014'))).toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    expect(fromDatabaseError(dbErr('XX000'))).toMatchObject({ code: 'INTERNAL' });
    expect(fromDatabaseError(dbErr('23505')).message).not.toContain('secret_constraint_name');
  });
});

describe('product lifecycle', () => {
  it('retired is terminal; maintenance is reversible; nothing returns to draft', () => {
    expect(canChangeProductStatus('draft', 'active')).toBe(true);
    expect(canChangeProductStatus('active', 'maintenance')).toBe(true);
    expect(canChangeProductStatus('maintenance', 'active')).toBe(true);
    expect(canChangeProductStatus('active', 'draft')).toBe(false);
    expect(canChangeProductStatus('retired', 'active')).toBe(false);
  });
});
