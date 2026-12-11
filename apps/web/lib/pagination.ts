import type { CursorPage } from '@societyos/shared-types';
import { apiRequest } from './api';

/** Follows nextCursor through a paged list endpoint, 100 rows per request. */
export async function fetchAllPages<T>(path: string, params: Record<string, string> = {}): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | null = null;
  const seen = new Set<string>();
  while (true) {
    const query = new URLSearchParams({ ...params, limit: '100' });
    if (cursor) query.set('cursor', cursor);
    const page: CursorPage<T> = await apiRequest<CursorPage<T>>(`${path}?${query.toString()}`);
    items.push(...page.items);
    cursor = page.nextCursor;
    if (!cursor) break;
    if (seen.has(cursor)) throw new Error('Pagination returned a repeated cursor. Please retry.');
    seen.add(cursor);
  }
  return items;
}
