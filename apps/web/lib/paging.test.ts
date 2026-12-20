import type {
  InboxItem,
  Issue,
  Page,
  PendingApproval,
  TimelineEntry,
} from "@bord/contracts"
import { QueryClient } from "@tanstack/react-query"
import { describe, expect, it } from "vitest"

import {
  approvalKey,
  byId,
  flattenPages,
  nextCursorParam,
  replacePagedItem,
  selectChronological,
  selectFlattened,
  timelineKey,
  writePagedItem,
  type CursorPages,
  type CursorParam,
} from "./paging.ts"

function issue(id: string, title = id): Issue {
  return { id, key: id.toUpperCase(), title, labels: [] } as unknown as Issue
}

function chunks<T>(items: T[], size: number): Page<T>[] {
  const pages: Page<T>[] = []
  for (let i = 0; i < items.length; i += size) {
    const slice = items.slice(i, i + size)
    pages.push({
      items: slice,
      nextCursor: i + size < items.length ? `cursor-${i + size}` : null,
    })
  }
  return pages
}

function paged<T>(pages: Page<T>[], size = 200): CursorPages<T> {
  return {
    pages,
    pageParams: pages.map((_, index) =>
      index === 0 ? undefined : `cursor-${index * size}`
    ),
  }
}

function timelineEntry(
  kind: TimelineEntry["kind"],
  id: string
): TimelineEntry {
  return { kind, id, at: "2026-01-01T00:00:00.000Z" } as unknown as TimelineEntry
}

function approval(index: number, issueTitle = `issue-${index}`): PendingApproval {
  return {
    task: { id: `task-${index}` },
    issue: {
      id: `issue-${index}`,
      key: `P-${index}`,
      title: issueTitle,
      projectId: "project-1",
      projectKey: "P",
    },
  } as unknown as PendingApproval
}

function inboxItem(index: number, summary = `summary-${index}`): InboxItem {
  return { id: `inbox-${index}`, summary } as unknown as InboxItem
}

describe("paged cursor lists", () => {
  it("flattens synthetic issue pages beyond the old 2,000 cap and dedups by id", () => {
    const all = Array.from({ length: 2200 }, (_, index) =>
      issue(`issue-${index}`, `title-${index}`)
    )
    const pageList = chunks(all, 200)
    pageList[1]!.items.unshift(issue("issue-199", "duplicate title"))
    const flat = selectFlattened(paged(pageList), byId)

    expect(flat.length).toBe(2200)
    expect(flat.length).toBeGreaterThan(2000)
    expect(flat[0]?.id).toBe("issue-0")
    expect(flat[199]?.id).toBe("issue-199")
    expect(flat[200]?.id).toBe("issue-200")
    expect(flat.at(-1)?.id).toBe("issue-2199")
    expect(flat.filter((item) => item.id === "issue-199")).toHaveLength(1)
    expect(flat.find((item) => item.id === "issue-199")?.title).toBe("title-199")
  })

  it("dedups approvals by task id and keeps more than the old 1,000 cap", () => {
    const all = Array.from({ length: 1001 }, (_, index) => approval(index))
    const pageList = chunks(all, 200)
    pageList[1]!.items.unshift(approval(199, "duplicate approval"))
    const flat = selectFlattened<PendingApproval>(paged(pageList), approvalKey)
    expect(flat).toHaveLength(1001)
    expect(flat.length).toBeGreaterThan(1000)
    expect(flat[0]?.task.id).toBe("task-0")
    expect(flat.at(-1)?.task.id).toBe("task-1000")
    expect(flat.filter((item) => item.task.id === "task-199")).toHaveLength(1)
    expect(flat.find((item) => item.task.id === "task-199")?.issue.title).toBe(
      "issue-199"
    )
  })

  it("flattens synthetic inbox pages beyond the old 600 cap and dedups by id", () => {
    const all = Array.from({ length: 601 }, (_, index) => inboxItem(index))
    const pageList = chunks(all, 200)
    pageList[1]!.items.unshift(inboxItem(199, "duplicate summary"))
    const flat = selectFlattened(paged(pageList), byId)
    expect(flat).toHaveLength(601)
    expect(flat.length).toBeGreaterThan(600)
    expect(flat.filter((item) => item.id === "inbox-199")).toHaveLength(1)
    expect(flat.find((item) => item.id === "inbox-199")?.summary).toBe(
      "summary-199"
    )
  })

  it("dedups timeline entries by kind and id, then reverses descending pages for display", () => {
    const newer = timelineEntry("task_event", "n")
    const sharedComment = timelineEntry("comment", "shared")
    const sharedUpdate = timelineEntry("issue_updated", "shared")
    const older = timelineEntry("comment", "o")
    const pages: Page<TimelineEntry>[] = [
      { items: [newer, sharedUpdate, sharedComment], nextCursor: "next" },
      {
        items: [timelineEntry("comment", "shared"), older],
        nextCursor: null,
      },
    ]

    const entries = selectChronological(paged(pages), timelineKey)
    expect(entries.map(timelineKey)).toEqual([
      "comment:o",
      "comment:shared",
      "issue_updated:shared",
      "task_event:n",
    ])
  })

  it("flattens synthetic timeline pages beyond the old 2,000 cap", () => {
    const all = Array.from({ length: 2101 }, (_, index) =>
      timelineEntry(index % 2 === 0 ? "comment" : "issue_updated", `m-${index}`)
    ).reverse()
    const pageList = chunks(all, 200)
    pageList[1]!.items.unshift(timelineEntry("issue_updated", "m-1901"))

    const entries = selectChronological(paged(pageList), timelineKey)
    expect(entries).toHaveLength(2101)
    expect(entries.length).toBeGreaterThan(2000)
    expect(entries[0]?.id).toBe("m-0")
    expect(entries.at(-1)?.id).toBe("m-2100")
    expect(new Set(entries.map(timelineKey)).size).toBe(entries.length)
  })

  it("guards against null next cursors and repeated cursor values", () => {
    const page = (nextCursor: string | null) => ({ items: [], nextCursor })
    const noParam: CursorParam = undefined

    expect(nextCursorParam(page("next"), [], noParam, [noParam])).toBe("next")
    expect(
      nextCursorParam(page(null), [], "last", [undefined, "last"])
    ).toBeUndefined()
    expect(
      nextCursorParam(page("same"), [], "same", [undefined, "same"])
    ).toBeUndefined()
    expect(
      nextCursorParam(page("earlier"), [], "last", [undefined, "earlier", "last"])
    ).toBeUndefined()
  })

  it("keeps original data and page references when no item matches", () => {
    const first = { items: [issue("a"), issue("b")], nextCursor: "cursor-2" }
    const second = { items: [issue("c")], nextCursor: null }
    const cache: CursorPages<Issue> = {
      pages: [first, second],
      pageParams: [undefined, "cursor-2"],
    }

    const untouched = replacePagedItem(
      cache,
      (item) => item.id === "missing",
      issue("missing", "changed")
    )
    expect(untouched).toBe(cache)
    expect(untouched!.pages).toBe(cache.pages)
    expect(untouched!.pages[0]).toBe(first)
    expect(untouched!.pages[1]).toBe(second)

    const replacement = issue("b", "B new")
    const changed = replacePagedItem(
      cache,
      (item) => item.id === "b",
      replacement
    )!
    expect(changed).not.toBe(cache)
    expect(changed.pages).not.toBe(cache.pages)
    expect(changed.pages[0]).not.toBe(first)
    expect(changed.pages[1]).toBe(second)
    expect(changed.pages[0]!.items[0]).toBe(first.items[0])
    expect(changed.pages[0]!.items[1]).toBe(replacement)
  })

  it("rolls back one optimistic issue without dropping concurrent pages or edits to another issue", () => {
    const client = new QueryClient()
    const listKey = ["issues", { project: ["P"], sort: "priority" }] as const
    const otherListKey = ["issues", { project: ["P"], sort: "manual" }] as const

    const aOld = issue("a", "A old")
    const bOld = issue("b", "B old")
    const cOld = issue("c", "C old")
    const dNew = issue("d", "D new")
    const initial: CursorPages<Issue> = {
      pages: [{ items: [aOld, bOld], nextCursor: "cursor-2" }],
      pageParams: [undefined],
    }
    const otherInitial: CursorPages<Issue> = {
      pages: [{ items: [bOld, cOld], nextCursor: null }],
      pageParams: [undefined],
    }
    client.setQueryData(listKey, initial)
    client.setQueryData(otherListKey, otherInitial)

    const bOptimistic = issue("b", "B optimistic")
    writePagedItem<Issue>(
      client,
      ["issues"],
      (item) => item.id === bOptimistic.id,
      bOptimistic
    )

    // While the update is in flight, a new page loads and another issue is edited.
    client.setQueryData<CursorPages<Issue>>(
      listKey,
      (current) =>
        current && {
          ...current,
          pages: [...current.pages, { items: [dNew], nextCursor: null }],
          pageParams: [...current.pageParams, "cursor-2"],
        }
    )
    const aConcurrent = issue("a", "A concurrent")
    writePagedItem<Issue>(
      client,
      ["issues"],
      (item) => item.id === aConcurrent.id,
      aConcurrent
    )

    // Failure rollback writes only the original issue back over the latest cache.
    writePagedItem<Issue>(
      client,
      ["issues"],
      (item) => item.id === bOld.id,
      bOld
    )

    const rolledBack = client.getQueryData<CursorPages<Issue>>(listKey)!
    expect(rolledBack.pages).toHaveLength(2)
    expect(rolledBack.pageParams).toEqual([undefined, "cursor-2"])
    expect(rolledBack.pages[0]!.nextCursor).toBe("cursor-2")
    expect(rolledBack.pages[1]!.nextCursor).toBeNull()
    expect(
      selectFlattened(rolledBack, byId).map((item) => [item.id, item.title])
    ).toEqual([
      ["a", "A concurrent"],
      ["b", "B old"],
      ["d", "D new"],
    ])
    expect(rolledBack.pages[1]!.items[0]?.id).toBe("d")

    const otherRolled = client.getQueryData<CursorPages<Issue>>(otherListKey)!
    expect(
      otherRolled.pages[0]!.items.map((item) => [item.id, item.title])
    ).toEqual([
      ["b", "B old"],
      ["c", "C old"],
    ])
  })

  it("returns an empty list without pages", () => {
    expect(flattenPages<Issue>(undefined, byId)).toEqual([])
  })
})
