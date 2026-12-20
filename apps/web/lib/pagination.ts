import type { UseInfiniteQueryResult } from "@tanstack/react-query"

/**
 * The next-page fields shared by paged list queries. The hooks already expose
 * flattened, deduplicated `data`; components only need these structural fields.
 */
export type PagedQuery = Pick<
  UseInfiniteQueryResult,
  "hasNextPage" | "isFetchingNextPage" | "isFetchNextPageError" | "fetchNextPage"
>

export type ContinuationState = {
  hasNextPage: boolean
  isFetchingNextPage: boolean
  isFetchNextPageError: boolean
  fetchNextPage: () => void
}

export function continuationOf(query: PagedQuery): ContinuationState {
  return {
    hasNextPage: query.hasNextPage,
    isFetchingNextPage: query.isFetchingNextPage,
    isFetchNextPageError: query.isFetchNextPageError,
    fetchNextPage: () => {
      if (query.isFetchingNextPage) return
      void query.fetchNextPage()
    },
  }
}

/** Formats a count from a possibly partial result ("12" or "12+"). */
export function countWithMore(count: number, hasNextPage: boolean | undefined): string {
  return `${count}${hasNextPage ? "+" : ""}`
}
