import { describe, expect, it, vi } from "vitest"

import {
  continuationOf,
  countWithMore,
  type PagedQuery,
} from "./pagination"

function paged(overrides: Partial<PagedQuery> = {}): PagedQuery {
  return {
    hasNextPage: false,
    isFetchingNextPage: false,
    isFetchNextPageError: false,
    fetchNextPage: vi.fn(async () => undefined) as unknown as PagedQuery["fetchNextPage"],
    ...overrides,
  }
}

describe("pagination helpers", () => {
  it("exposes next-page state and calls fetchNextPage once", () => {
    const fetchNextPage = vi.fn(async () => undefined)
    const state = continuationOf(
      paged({
        hasNextPage: true,
        fetchNextPage: fetchNextPage as unknown as PagedQuery["fetchNextPage"],
      })
    )

    expect(state.hasNextPage).toBe(true)
    expect(state.isFetchingNextPage).toBe(false)
    expect(state.isFetchNextPageError).toBe(false)
    state.fetchNextPage()
    expect(fetchNextPage).toHaveBeenCalledTimes(1)
  })

  it("does not start another fetch while a page is already loading", () => {
    const fetchNextPage = vi.fn(async () => undefined)
    const state = continuationOf(
      paged({
        hasNextPage: true,
        isFetchingNextPage: true,
        fetchNextPage: fetchNextPage as unknown as PagedQuery["fetchNextPage"],
      })
    )

    state.fetchNextPage()
    expect(fetchNextPage).not.toHaveBeenCalled()
  })

  it("keeps retry state when fetching the next page failed", () => {
    const state = continuationOf(
      paged({ hasNextPage: true, isFetchNextPageError: true })
    )
    expect(state.isFetchNextPageError).toBe(true)
    expect(state.hasNextPage).toBe(true)
  })

  it("marks partial counts with a lower-bound plus", () => {
    expect(countWithMore(12, false)).toBe("12")
    expect(countWithMore(12, true)).toBe("12+")
    expect(countWithMore(0, undefined)).toBe("0")
  })
})
