import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';
import type { CursorPage } from '../../../../packages/shared-types/src/polls-expenses';

export const MAX_PAGE_SIZE = 100;

export class ListPageQueryDto {
  @IsOptional()
  @IsUUID()
  cursor?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_PAGE_SIZE)
  limit?: number;
}

/**
 * Cursor paging for lists that were plain arrays. A request with neither `limit` nor `cursor`
 * keeps the old unpaged array, so existing clients work unchanged.
 */
export function pageArgs(page: ListPageQueryDto): { take?: number; cursor?: { id: string }; skip?: number } {
  if (page.limit === undefined && page.cursor === undefined) return {};
  return {
    take: (page.limit ?? MAX_PAGE_SIZE) + 1,
    ...(page.cursor ? { cursor: { id: page.cursor }, skip: 1 } : {}),
  };
}

/** Shapes rows fetched with `pageArgs`: the array as is, or one page with the cursor of its last row. */
export function pageResult<T extends { id: string }, R>(
  rows: T[],
  page: ListPageQueryDto,
  map: (row: T) => R,
): R[] | CursorPage<R> {
  if (page.limit === undefined && page.cursor === undefined) return rows.map(map);
  const limit = page.limit ?? MAX_PAGE_SIZE;
  const items = rows.slice(0, limit);
  return { items: items.map(map), nextCursor: rows.length > limit ? items[limit - 1].id : null };
}
