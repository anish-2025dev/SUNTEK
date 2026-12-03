import { useCallback, useEffect, useRef, useState } from 'react';
import type { ApiClient } from './api-client.js';

/** Keyset page envelope of every growing list (`nextCursor` null = last page). */
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export const PAGE_SIZE = 50;

export function pageUrl(path: string, params: Record<string, string | undefined>, cursor?: string) {
  const q = new URLSearchParams({ limit: String(PAGE_SIZE) });
  for (const [k, v] of Object.entries(params)) if (v) q.set(k, v);
  if (cursor) q.set('cursor', cursor);
  return `${path}?${q.toString()}`;
}

export interface Paged<T> {
  items: T[];
  loading: boolean;
  error: unknown;
  hasMore: boolean;
  loadMore: () => void;
  reload: () => void;
}

/** Keyset ("Load more") list: never an offset, never unbounded. */
export function usePaged<T>(
  api: ApiClient,
  path: string | null,
  params: Record<string, string | undefined> = {},
): Paged<T> {
  const [items, setItems] = useState<T[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const key = JSON.stringify(params);
  const generation = useRef(0);

  const load = useCallback(
    (after: string | null, append: boolean) => {
      if (!path) return;
      const gen = ++generation.current;
      setLoading(true);
      setError(null);
      api
        .get<Page<T>>(pageUrl(path, JSON.parse(key) as Record<string, string>, after ?? undefined))
        .then((p) => {
          if (gen !== generation.current) return;
          setItems((prev) => (append ? [...prev, ...p.items] : p.items));
          setCursor(p.nextCursor);
        })
        .catch((err: unknown) => {
          if (gen === generation.current) setError(err);
        })
        .finally(() => {
          if (gen === generation.current) setLoading(false);
        });
    },
    [api, path, key],
  );

  useEffect(() => {
    load(null, false);
  }, [load]);

  return {
    items,
    loading,
    error,
    hasMore: cursor !== null,
    loadMore: () => {
      load(cursor, true);
    },
    reload: () => {
      load(null, false);
    },
  };
}
