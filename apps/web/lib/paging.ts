import type { Page, PendingApproval, TimelineEntry } from "@bord/contracts"
import type { InfiniteData, QueryClient } from "@tanstack/react-query"

/** Cursor for the first page; later pages use the previous page's `nextCursor`. */
export type CursorParam = string | undefined

/** The cache shape React Query keeps for a paged list. */
export type CursorPages<T> = InfiniteData<Page<T>, CursorParam>

export type ItemKey<T> = (item: T) => string

export function byId<T extends { id: string }>(item: T): string {
  return item.id
}

export function approvalKey(item: PendingApproval): string {
  return item.task.id
}

export function timelineKey(item: TimelineEntry): string {
  return `${item.kind}:${item.id}`
}

/**
 * Compute the next page cursor, stopping when the server ends the list or
 * repeats a cursor we have already requested (so pagination cannot spin).
 */
export function nextCursorParam<T>(
  lastPage: Page<T>,
  _allPages: Page<T>[],
  lastPageParam: CursorParam,
  allPageParams: CursorParam[]
): CursorParam {
  const next = lastPage.nextCursor ?? undefined
  if (!next) return undefined
  if (next === lastPageParam || allPageParams.includes(next)) return undefined
  return next
}

/** Flatten pages in order, keeping only the first occurrence of each item key. */
export function flattenPages<T>(
  pages: readonly Page<T>[] | undefined,
  keyOf: ItemKey<T>
): T[] {
  if (!pages?.length) return []
  const seen = new Set<string>()
  const items: T[] = []
  for (const page of pages) {
    for (const item of page.items) {
      const key = keyOf(item)
      if (seen.has(key)) continue
      seen.add(key)
      items.push(item)
    }
  }
  return items
}

export function selectFlattened<T>(
  data: CursorPages<T>,
  keyOf: ItemKey<T>
): T[] {
  return flattenPages(data.pages, keyOf)
}

/** Timeline pages are fetched newest first; dedup, then reverse for display. */
export function selectChronological<T>(
  data: CursorPages<T>,
  keyOf: ItemKey<T>
): T[] {
  return flattenPages(data.pages, keyOf).reverse()
}

/**
 * Replace matching items in every loaded page, preserving page boundaries,
 * cursors and the position of each item. Used for optimistic issue writes.
 */
export function replacePagedItem<T>(
  data: CursorPages<T> | undefined,
  match: (item: T) => boolean,
  replacement: T
): CursorPages<T> | undefined {
  if (!data) return data
  let changed = false
  const pages = data.pages.map((page) => {
    let pageChanged = false
    const items = page.items.map((item) => {
      if (!match(item)) return item
      pageChanged = true
      changed = true
      return replacement
    })
    return pageChanged ? { ...page, items } : page
  })
  return changed ? { ...data, pages } : data
}

/** Apply a replacement to every cached query under `queryKey`. */
export function writePagedItem<T>(
  client: QueryClient,
  queryKey: readonly unknown[],
  match: (item: T) => boolean,
  replacement: T
) {
  client.setQueriesData<CursorPages<T>>({ queryKey }, (data) =>
    replacePagedItem(data, match, replacement)
  )
}
