"use client"

import { ArrowClockwiseIcon, CaretDownIcon, CaretUpIcon } from "@phosphor-icons/react"
import { cn } from "cn"
import * as React from "react"

import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { continuationOf, type PagedQuery } from "@/lib/pagination"

export type ContinuationProps = {
  /** A paged list query result with hasNextPage/fetchNextPage state. */
  query: PagedQuery
  /** Plural noun for the button, e.g. "issues", "tasks", "activity". */
  label: string
  /** How many items are currently loaded, shown with a lower-bound `+`. */
  loadedCount?: number
  /** "older" is placed above a chronological list to prepend earlier pages. */
  direction?: "more" | "older"
  compact?: boolean
  className?: string
}

/**
 * Visible, keyboard-accessible continuation and retry control shared by every
 * paged list. Loading keeps the button focusable via `aria-disabled` so
 * keyboard focus is not dropped while the next page is fetched.
 */
export function Continuation({
  query,
  label,
  loadedCount,
  direction = "more",
  compact = false,
  className,
}: ContinuationProps) {
  const state = continuationOf(query)
  if (!state.hasNextPage && !state.isFetchingNextPage && !state.isFetchNextPageError) {
    return null
  }

  const loading = state.isFetchingNextPage
  const failed = state.isFetchNextPageError
  const older = direction === "older"
  const action = older ? `Load older ${label}` : `Load more ${label}`
  const loadingText = older ? `Loading older ${label}…` : `Loading more ${label}…`
  const count = loadedCount === undefined ? null : `${loadedCount}${state.hasNextPage ? "+" : ""}`

  return (
    <div
      data-continuation={label}
      aria-live="polite"
      className={cn(
        "flex flex-wrap items-center justify-center gap-2 text-xs text-muted-foreground",
        compact ? "py-1" : "py-2",
        className
      )}
    >
      {count !== null ? (
        <span className="tabular-nums">{count} loaded</span>
      ) : null}
      {failed ? (
        <>
          <span role="alert" className="text-destructive">
            Couldn&apos;t load {older ? "older" : "more"} {label}.
          </span>
          <Button
            type="button"
            variant="outline"
            size={compact ? "xs" : "sm"}
            onClick={state.fetchNextPage}
          >
            <ArrowClockwiseIcon aria-hidden />
            Retry
          </Button>
        </>
      ) : (
        <Button
          type="button"
          variant="outline"
          size={compact ? "xs" : "sm"}
          aria-busy={loading || undefined}
          aria-disabled={loading || undefined}
          onClick={state.fetchNextPage}
        >
          {loading ? (
            <span aria-hidden>
              <Spinner className="size-3" />
            </span>
          ) : older ? (
            <CaretUpIcon aria-hidden />
          ) : (
            <CaretDownIcon aria-hidden />
          )}
          {loading ? loadingText : action}
        </Button>
      )}
    </div>
  )
}
