'use client';

import { useEffect, useRef, useState } from 'react';
import type { CursorPage } from '@societyos/shared-types';
import { apiRequest } from '@/lib/api';
import { errorMessage } from '@/components/ui';

export function useCommunityPage<T>(path: string) {
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [page, setPage] = useState<CursorPage<T>>({ items: [], nextCursor: null });
  const [version, setVersion] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const cursor = cursors[cursors.length - 1];

  useEffect(() => {
    const controller = new AbortController();
    const url = cursor ? `${path}${path.includes('?') ? '&' : '?'}cursor=${cursor}` : path;
    setLoading(true);
    setError('');
    apiRequest<CursorPage<T>>(url, { signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) setPage(result); })
      .catch((failure: unknown) => { if (!controller.signal.aborted) setError(errorMessage(failure)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [cursor, path, version]);

  return {
    items: page.items,
    loading,
    error,
    refresh: (first = false) => {
      if (first) setCursors([null]);
      setVersion((value) => value + 1);
    },
    previous: cursors.length > 1 ? () => setCursors(cursors.slice(0, -1)) : undefined,
    next: page.nextCursor ? () => setCursors([...cursors, page.nextCursor]) : undefined,
  };
}

export function PageControls({ loading, previous, next }: {
  loading: boolean; previous?: () => void; next?: () => void;
}) {
  if (!previous && !next) return null;
  return (
    <div className="row">
      <button type="button" className="btn" disabled={loading || !previous} onClick={previous}>Previous page</button>
      <button type="button" className="btn" disabled={loading || !next} onClick={next}>Next page</button>
    </div>
  );
}

export function useCommunityCreate(path: string) {
  const pending = useRef<{ body: string; key: string } | null>(null);
  return async (data: object) => {
    const body = JSON.stringify(data);
    if (!pending.current || pending.current.body !== body) {
      const key = globalThis.crypto?.randomUUID?.() ?? `community-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      pending.current = { body, key };
    }
    await apiRequest(path, { method: 'POST', body, idempotencyKey: pending.current.key });
    pending.current = null;
  };
}
