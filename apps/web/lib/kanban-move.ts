import type { Issue, IssueState } from "@bord/contracts"
import { generateKeyBetween } from "fractional-indexing"

/** Columns of issue keys, in board order. */
export type IssueLists = Readonly<Record<string, readonly string[] | undefined>>

export type MoveIssueBody = {
  state?: IssueState
  after?: string | null
  before?: string | null
}

export type PlannedKanbanMove = {
  issue: Issue
  state: IssueState
  after: Issue | null
  before: Issue | null
  body: MoveIssueBody
  /** Target column has no other same-project card: the move only changes state. */
  stateOnly: boolean
}

function compareStrings(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0
}

/** Bytewise, as the server orders ranks (COLLATE "C"); ties by id, as the server breaks them. */
export function compareRank(
  a: Pick<Issue, "rank" | "id">,
  b: Pick<Issue, "rank" | "id">
) {
  if (a.rank !== b.rank) return a.rank < b.rank ? -1 : 1
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

function sameProjectNeighbor(issue: Issue, neighbor: Issue | null): Issue | null {
  if (!neighbor || neighbor.id === issue.id || neighbor.projectId !== issue.projectId) return null
  return neighbor
}

/**
 * The closest same-project cards above and below `issue` in `column`. Other
 * projects' cards are skipped, so a mixed-project board never sends a
 * neighbour the server rejects and keeps the project's own ranking intact.
 */
export function sameProjectNeighbors(
  issue: Issue,
  column: readonly string[],
  byKey: ReadonlyMap<string, Issue>,
  at = column.indexOf(issue.key)
): { after: Issue | null; before: Issue | null } {
  if (at === -1) return { after: null, before: null }
  let after: Issue | null = null
  for (let i = at - 1; i >= 0; i--) {
    const candidate = byKey.get(column[i]!)
    if (candidate && candidate.id !== issue.id && candidate.projectId === issue.projectId) {
      after = candidate
      break
    }
  }
  let before: Issue | null = null
  for (let i = at + 1; i < column.length; i++) {
    const candidate = byKey.get(column[i]!)
    if (candidate && candidate.id !== issue.id && candidate.projectId === issue.projectId) {
      before = candidate
      break
    }
  }
  return { after, before }
}

/**
 * What to send to `moveIssue`: same-project neighbours when present, or a
 * state-only move into a column without any. Null means the drop changes nothing.
 */
export function moveIssueBody(
  issue: Issue,
  state: IssueState | undefined,
  afterInput: Issue | null,
  beforeInput: Issue | null
): MoveIssueBody | null {
  const after = sameProjectNeighbor(issue, afterInput)
  const before = sameProjectNeighbor(issue, beforeInput)
  const changedState = state !== undefined && state !== issue.state ? state : undefined
  if (!after && !before) return changedState ? { state: changedState } : null
  return {
    ...(changedState ? { state: changedState } : {}),
    after: after?.id ?? null,
    before: before?.id ?? null,
  }
}

/**
 * Resolves a drop in `next` lists against the previous board lists. In a
 * mixed-project column only same-project neighbours count; a drop that keeps
 * their order does nothing. A column with no same-project neighbours becomes a
 * state-only move in another state, or a no-op in the same state.
 */
export function planKanbanMove(
  issue: Issue,
  to: IssueState,
  next: IssueLists,
  previous: IssueLists,
  byKey: ReadonlyMap<string, Issue>
): PlannedKanbanMove | null {
  const targetColumn = next[to] ?? []
  const at = targetColumn.indexOf(issue.key)
  if (at === -1) return null
  const planned = sameProjectNeighbors(issue, targetColumn, byKey, at)
  if (to === issue.state) {
    const currentColumn = previous[issue.state] ?? []
    const current = sameProjectNeighbors(issue, currentColumn, byKey)
    if (current.after?.id === planned.after?.id && current.before?.id === planned.before?.id) {
      return null
    }
  }
  const body = moveIssueBody(issue, to, planned.after, planned.before)
  if (!body) return null
  return {
    issue,
    state: to,
    after: planned.after,
    before: planned.before,
    body,
    stateOnly: planned.after === null && planned.before === null,
  }
}

/**
 * The rank the server will give `issue`: right after `after` and before the
 * next same-project rank anywhere in the project, else right before `before`.
 * Only same-project ranks count (as on the server); ranks in other projects
 * or a neighbour from another project never affect the result. Null when the
 * move has no same-project neighbour (state-only move keeps the current rank) or
 * the known ranks are out of step.
 */
export function provisionalRank(
  issue: Issue,
  known: readonly Issue[],
  afterInput: Issue | null,
  beforeInput: Issue | null
): string | null {
  const after = sameProjectNeighbor(issue, afterInput)
  const before = sameProjectNeighbor(issue, beforeInput)
  const others = known
    .filter((candidate) => candidate.projectId === issue.projectId && candidate.id !== issue.id)
    .map((candidate) => candidate.rank)
  try {
    if (after) {
      const next = others.filter((rank) => rank > after.rank).sort(compareStrings)[0] ?? null
      return generateKeyBetween(after.rank, next)
    }
    if (before) {
      const prev = others.filter((rank) => rank < before.rank).sort(compareStrings).at(-1) ?? null
      return generateKeyBetween(prev, before.rank)
    }
  } catch {
    // Out of step with the server: its answer puts the card right.
  }
  return null
}
