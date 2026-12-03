import { useCallback, useRef, useState } from 'react';
import { ApiError, newIdempotencyKey } from './api-client.js';

/**
 * One `Idempotency-Key` per logical command (plan §9). A retry of the *same* submission after an
 * outcome-unknown failure (network error, 5xx, 408/429) reuses the key, so a lost response is never
 * applied twice; a changed submission or a definite 4xx answer starts a new key.
 */
export function outcomeUnknown(err: unknown): boolean {
  if (!(err instanceof ApiError)) return true;
  return err.status >= 500 || err.status === 408 || err.status === 429;
}

export interface PendingKey {
  key: string;
  fingerprint: string;
}

export function keyFor(pending: PendingKey | null, fingerprint: string, fresh = newIdempotencyKey) {
  return pending?.fingerprint === fingerprint ? pending.key : fresh();
}

export type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

export function useCommand() {
  const pending = useRef<PendingKey | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const run = useCallback(
    async <T>(input: unknown, fn: (idempotencyKey: string) => Promise<T>): Promise<Outcome<T>> => {
      const fingerprint = JSON.stringify(input ?? null);
      const key = keyFor(pending.current, fingerprint);
      pending.current = { key, fingerprint };
      setBusy(true);
      setError(null);
      try {
        const value = await fn(key);
        pending.current = null;
        return { ok: true, value };
      } catch (err) {
        if (!outcomeUnknown(err)) pending.current = null;
        setError(err);
        return { ok: false, error: err };
      } finally {
        setBusy(false);
      }
    },
    [],
  );
  const clear = useCallback(() => {
    setError(null);
  }, []);
  return { run, busy, error, clear };
}
