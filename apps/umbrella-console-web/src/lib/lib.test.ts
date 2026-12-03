// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '@suntek/ui';
import { keyFor, outcomeUnknown, useCommand } from './command.js';
import { conflictOf, toggleTargets } from './conflict.js';
import { MAX_AGREEMENT_BYTES, agreementContentType, readAgreementFile, toBase64 } from './files.js';
import { PAGE_SIZE, pageUrl } from './paged.js';

const apiError = (status: number, code: string, details?: Record<string, unknown>) =>
  new ApiError(status, code, code, false, details, 'req_1', undefined);

describe('idempotent commands (plan §9)', () => {
  it('treats network errors, 5xx, 408 and 429 as outcome-unknown', () => {
    expect(outcomeUnknown(new TypeError('fetch failed'))).toBe(true);
    expect(outcomeUnknown(apiError(503, 'DEPENDENCY_UNAVAILABLE'))).toBe(true);
    expect(outcomeUnknown(apiError(429, 'RATE_LIMITED'))).toBe(true);
    expect(outcomeUnknown(apiError(409, 'VERSION_CONFLICT'))).toBe(false);
    expect(outcomeUnknown(apiError(422, 'VALIDATION_ERROR'))).toBe(false);
  });

  it('reuses a pending key only for the identical submission', () => {
    const fresh = vi.fn(() => 'new');
    expect(keyFor({ key: 'k1', fingerprint: '{"a":1}' }, '{"a":1}', fresh)).toBe('k1');
    expect(keyFor({ key: 'k1', fingerprint: '{"a":1}' }, '{"a":2}', fresh)).toBe('new');
    expect(keyFor(null, '{"a":1}', fresh)).toBe('new');
  });

  it('retries a lost response with the same key and starts fresh after a definite answer', async () => {
    const { result } = renderHook(() => useCommand());
    const keys: string[] = [];
    const failNetwork = (k: string) => {
      keys.push(k);
      return Promise.reject(new TypeError('network'));
    };
    const ok = (k: string) => {
      keys.push(k);
      return Promise.resolve('done');
    };
    await act(async () => {
      await result.current.run({ a: 1 }, failNetwork);
    });
    let out: unknown;
    await act(async () => {
      out = await result.current.run({ a: 1 }, ok);
    });
    expect(out).toEqual({ ok: true, value: 'done' });
    await act(async () => {
      await result.current.run({ a: 1 }, ok);
    });
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[1]);

    await act(async () => {
      await result.current.run({ b: 1 }, (k) => {
        keys.push(k);
        return Promise.reject(apiError(422, 'VALIDATION_ERROR'));
      });
    });
    await act(async () => {
      await result.current.run({ b: 1 }, ok);
    });
    expect(keys[4]).not.toBe(keys[3]);
    expect(result.current.error).toBeNull();
  });
});

describe('conflicts and the single toggle', () => {
  it('reads the server-disclosed current state from a VERSION_CONFLICT', () => {
    expect(
      conflictOf(
        apiError(409, 'VERSION_CONFLICT', { currentVersion: 4, currentState: 'read_only' }),
      ),
    ).toEqual({
      currentVersion: 4,
      currentState: 'read_only',
    });
    expect(conflictOf(apiError(409, 'VERSION_CONFLICT'))).toEqual({
      currentVersion: null,
      currentState: null,
    });
    expect(conflictOf(apiError(409, 'CONFLICT'))).toBeNull();
    expect(conflictOf(new Error('x'))).toBeNull();
  });

  it('offers the state machine transitions without the purge-only terminal state', () => {
    expect(toggleTargets('active')).toEqual([
      'grace_period',
      'read_only',
      'suspended',
      'deactivated',
    ]);
    expect(toggleTargets('deactivated')).toEqual(['active']);
    expect(toggleTargets('archived_deleted')).toEqual([]);
  });
});

describe('agreement files', () => {
  it('accepts markdown and PDF by extension only', () => {
    expect(agreementContentType('Terms.MD')).toBe('text/markdown');
    expect(agreementContentType('terms.pdf')).toBe('application/pdf');
    expect(agreementContentType('terms.html')).toBeNull();
  });

  it('encodes markdown as base64 of the exact bytes', async () => {
    const r = await readAgreementFile(new File(['# Terms ✓\n'], 'terms.md'));
    expect(r).toEqual({
      ok: true,
      contentType: 'text/markdown',
      bodyBase64: Buffer.from('# Terms ✓\n').toString('base64'),
      size: Buffer.byteLength('# Terms ✓\n'),
    });
  });

  it('rejects empty, oversized, mislabelled and unsupported files', async () => {
    expect(await readAgreementFile(new File([], 'a.md'))).toMatchObject({ ok: false });
    expect(
      await readAgreementFile(new File(['x'.repeat(MAX_AGREEMENT_BYTES + 1)], 'a.md')),
    ).toMatchObject({
      ok: false,
      error: 'The file is larger than 640 KiB.',
    });
    expect(await readAgreementFile(new File(['not a pdf'], 'a.pdf'))).toMatchObject({
      ok: false,
      error: 'The file is not a PDF.',
    });
    expect(await readAgreementFile(new File(['%PDF-1.7 ...'], 'a.pdf'))).toMatchObject({
      ok: true,
      contentType: 'application/pdf',
    });
    expect(await readAgreementFile(new File(['<p>'], 'a.html'))).toMatchObject({ ok: false });
  });

  it('base64-encodes large buffers in chunks', () => {
    const bytes = new Uint8Array(200_000).map((_, i) => i % 256);
    expect(toBase64(bytes)).toBe(Buffer.from(bytes).toString('base64'));
  });
});

describe('keyset pages', () => {
  it('always bounds the page and never sends empty filters', () => {
    expect(pageUrl('/v1/admin/audit-events', { organizationId: undefined })).toBe(
      `/v1/admin/audit-events?limit=${String(PAGE_SIZE)}`,
    );
    expect(pageUrl('/v1/admin/webhooks', { productKey: 'suntek-hrs' }, 'c1')).toBe(
      `/v1/admin/webhooks?limit=${String(PAGE_SIZE)}&productKey=suntek-hrs&cursor=c1`,
    );
  });
});
