import type { Issue, IssueState } from "@bord/contracts"
import { generateKeyBetween } from "fractional-indexing"
import { describe, expect, it } from "vitest"

import {
  moveIssueBody,
  planKanbanMove,
  provisionalRank,
  sameProjectNeighbors,
  type IssueLists,
} from "./kanban-move.ts"

function makeIssue(
  key: string,
  projectId: string,
  state: IssueState,
  rank: string
): Issue {
  return {
    id: `id-${key}`,
    projectId,
    key,
    state,
    rank,
  } as unknown as Issue
}

function byKey(...issues: Issue[]) {
  return new Map(issues.map((issue) => [issue.key, issue]))
}

function lists(columns: Partial<Record<IssueState, string[]>>): IssueLists {
  return columns
}

describe("mixed-project kanban moves", () => {
  const a1 = makeIssue("A-1", "A", "todo", "a0")
  const b1 = makeIssue("B-1", "B", "todo", "a1")
  const b2 = makeIssue("B-2", "B", "todo", "a2")
  const a2 = makeIssue("A-2", "A", "todo", "a3")
  const a3 = makeIssue("A-3", "A", "in_progress", "a4")
  const a4 = makeIssue("A-4", "A", "todo", "a5")
  const all = byKey(a1, b1, b2, a2, a3, a4)

  it("chooses the nearest same-project neighbours, skipping other projects", () => {
    const next = lists({
      todo: ["A-1", "B-1", "B-2", "A-3", "A-2"],
      in_progress: [],
    })
    const previous = lists({
      todo: ["A-1", "B-1", "B-2", "A-2"],
      in_progress: ["A-3"],
    })
    const plan = planKanbanMove(a3, "todo", next, previous, all)
    expect(plan).not.toBeNull()
    expect(plan!.after?.key).toBe("A-1")
    expect(plan!.before?.key).toBe("A-2")
    expect(plan!.stateOnly).toBe(false)
    expect(plan!.body).toEqual({
      state: "todo",
      after: a1.id,
      before: a2.id,
    })
  })

  it("uses only same-project cards as neighbours at the edges of a mixed column", () => {
    expect(
      sameProjectNeighbors(a3, ["B-1", "A-3", "B-2"], all)
    ).toEqual({ after: null, before: null })
    expect(
      sameProjectNeighbors(a3, ["A-1", "B-1", "A-3", "B-2"], all)
    ).toEqual({ after: a1, before: null })
    expect(
      sameProjectNeighbors(a3, ["B-1", "A-3", "B-2", "A-2"], all)
    ).toEqual({ after: null, before: a2 })
  })

  it("keeps same-project order when moving within a mixed column across other projects is a no-op", () => {
    const previous = lists({
      todo: ["A-1", "B-1", "A-2", "B-2"],
    })
    const next = lists({
      todo: ["B-1", "A-1", "B-2", "A-2"],
    })
    expect(planKanbanMove(a1, "todo", next, previous, all)).toBeNull()
    expect(planKanbanMove(a2, "todo", next, previous, all)).toBeNull()
  })

  it("still reorders same-project cards in a mixed column", () => {
    const previous = lists({
      todo: ["A-1", "B-1", "A-2", "B-2"],
    })
    const next = lists({
      todo: ["A-2", "B-1", "A-1", "B-2"],
    })
    const plan = planKanbanMove(a2, "todo", next, previous, all)
    expect(plan).not.toBeNull()
    expect(plan!.after).toBeNull()
    expect(plan!.before?.key).toBe("A-1")
    expect(plan!.body).toEqual({ after: null, before: a1.id })
  })

  it("moves into a column with no same-project neighbours as a state-only move", () => {
    const previous = lists({
      todo: ["A-1", "B-1"],
      in_progress: ["B-2"],
    })
    const next = lists({
      todo: ["B-1"],
      in_progress: ["B-2", "A-1"],
    })
    const plan = planKanbanMove(a1, "in_progress", next, previous, all)
    expect(plan).not.toBeNull()
    expect(plan!.after).toBeNull()
    expect(plan!.before).toBeNull()
    expect(plan!.stateOnly).toBe(true)
    expect(plan!.body).toEqual({ state: "in_progress" })
    expect(provisionalRank(a1, [a1, a2, a3, b1, b2], null, null)).toBeNull()
  })

  it("is a no-op for the same state in a column with no same-project peers", () => {
    const previous = lists({ todo: ["B-1", "A-4", "B-2"] })
    const next = lists({ todo: ["A-4", "B-1", "B-2"] })
    expect(planKanbanMove(a4, "todo", next, previous, all)).toBeNull()
  })
})

describe("single-project kanban moves", () => {
  const x = makeIssue("X-1", "X", "todo", "a0")
  const y = makeIssue("X-2", "X", "todo", "a1")
  const z = makeIssue("X-3", "X", "todo", "a2")
  const all = byKey(x, y, z)

  it("reorders between immediate project neighbours", () => {
    const previous = lists({ todo: ["X-1", "X-2", "X-3"] })
    const next = lists({ todo: ["X-1", "X-3", "X-2"] })
    const plan = planKanbanMove(z, "todo", next, previous, all)
    expect(plan).not.toBeNull()
    expect(plan!.after?.key).toBe("X-1")
    expect(plan!.before?.key).toBe("X-2")
    expect(plan!.stateOnly).toBe(false)
    expect(plan!.body).toEqual({ after: x.id, before: y.id })
  })

  it("moves to the edges and between states", () => {
    const previous = lists({ todo: ["X-1", "X-2", "X-3"], done: [] })
    const top = planKanbanMove(z, "todo", lists({ todo: ["X-3", "X-1", "X-2"] }), previous, all)
    expect(top?.after).toBeNull()
    expect(top?.before?.key).toBe("X-1")
    expect(top?.body).toEqual({ after: null, before: x.id })

    const bottom = planKanbanMove(x, "todo", lists({ todo: ["X-2", "X-3", "X-1"] }), previous, all)
    expect(bottom?.after?.key).toBe("X-3")
    expect(bottom?.before).toBeNull()
    expect(bottom?.body).toEqual({ after: z.id, before: null })

    const moved = planKanbanMove(
      x,
      "done",
      lists({ todo: ["X-2", "X-3"], done: ["X-1"] }),
      previous,
      all
    )
    expect(moved?.stateOnly).toBe(true)
    expect(moved?.body).toEqual({ state: "done" })
  })

  it("does nothing when dropped back in the same place", () => {
    const previous = lists({ todo: ["X-1", "X-2", "X-3"] })
    expect(planKanbanMove(y, "todo", previous, previous, all)).toBeNull()
  })
})

describe("same-project provisional rank and request context", () => {
  const after = makeIssue("P-1", "P", "todo", "a0")
  const hidden = makeIssue("P-2", "P", "in_progress", "a2")
  const before = makeIssue("P-3", "P", "todo", "a4")
  const moving = makeIssue("P-4", "P", "todo", "a5")
  const other = makeIssue("Q-1", "Q", "todo", "a1")

  it("uses only same-project ranks across columns when computing provisional rank", () => {
    const nextKey = generateKeyBetween(after.rank, hidden.rank)
    const otherCloser = { ...other, rank: nextKey }
    const rank = provisionalRank(
      moving,
      [after, hidden, before, otherCloser, moving],
      after,
      before
    )
    expect(rank).toBe(nextKey)
  })

  it("handles the before branch in same-project context and ignores other projects", () => {
    const expected = generateKeyBetween(hidden.rank, before.rank)
    const otherCloser = { ...other, rank: generateKeyBetween(hidden.rank, before.rank) }
    const rank = provisionalRank(
      moving,
      [after, hidden, before, otherCloser, moving],
      null,
      before
    )
    expect(rank).toBe(expected)
  })

  it("ignores neighbour candidates from another project", () => {
    expect(provisionalRank(moving, [after, before, other, moving], other, null)).toBeNull()
    expect(moveIssueBody(moving, "todo", other, null)).toBeNull()
    expect(moveIssueBody(moving, "in_progress", other, null)).toEqual({ state: "in_progress" })
  })

  it("keeps plan neighbours and body in the same project", () => {
    const next = lists({ todo: ["P-1", "Q-1", "P-4", "P-3"] })
    const previous = lists({ todo: ["P-1", "Q-1", "P-3"] })
    const plan = planKanbanMove(moving, "todo", next, previous, byKey(after, before, moving, other))
    expect(plan).not.toBeNull()
    expect(plan!.after?.projectId).toBe("P")
    expect(plan!.before?.projectId).toBe("P")
    expect(plan!.body).toEqual({ after: after.id, before: before.id })
    const rank = provisionalRank(moving, [after, hidden, before, other, moving], plan!.after, plan!.before)
    expect(rank).not.toBeNull()
    expect(rank! > after.rank).toBe(true)
    expect(rank! < hidden.rank).toBe(true)
  })
})
