import type {
  IssueListQuery,
  IssueState,
  Priority,
  SavedViewFilter,
} from "@bord/contracts"

import { ISSUE_STATES, PRIORITIES } from "@/lib/meta"

/** The issue list filters the UI edits. Lives in the URL so views are linkable. */
export type IssueFilter = {
  project?: string[]
  state?: IssueState[]
  assignee?: string[]
  priority?: Priority[]
  label?: string[]
  q?: string
  needsInput?: boolean
}

const LIST_KEYS = ["project", "state", "assignee", "priority", "label"] as const

function list(params: URLSearchParams, key: string) {
  const values = params
    .getAll(key)
    .flatMap((v) => v.split(","))
    .map((v) => v.trim())
    .filter(Boolean)
  return values.length ? values : undefined
}

export function filterFromSearchParams(params: URLSearchParams): IssueFilter {
  const filter: IssueFilter = {}
  const project = list(params, "project")
  if (project) filter.project = project
  const state = list(params, "state")?.filter((s): s is IssueState =>
    (ISSUE_STATES as readonly string[]).includes(s)
  )
  if (state?.length) filter.state = state
  const assignee = list(params, "assignee")
  if (assignee) filter.assignee = assignee
  const priority = list(params, "priority")?.filter((p): p is Priority =>
    (PRIORITIES as readonly string[]).includes(p)
  )
  if (priority?.length) filter.priority = priority
  // Labels contain commas rarely but `=` always: keep them as repeated params.
  const label = params.getAll("label").filter(Boolean)
  if (label.length) filter.label = label
  const q = params.get("q")?.trim()
  if (q) filter.q = q
  if (params.get("needsInput") === "true") filter.needsInput = true
  return filter
}

export function filterToSearchParams(filter: IssueFilter) {
  const params = new URLSearchParams()
  for (const key of LIST_KEYS) {
    const values = filter[key]
    if (!values?.length) continue
    if (key === "label") values.forEach((v) => params.append(key, v))
    else params.set(key, values.join(","))
  }
  if (filter.q) params.set("q", filter.q)
  if (filter.needsInput) params.set("needsInput", "true")
  return params
}

export function filterToQuery(filter: IssueFilter): IssueListQuery {
  return {
    project: filter.project,
    state: filter.state,
    assignee: filter.assignee,
    priority: filter.priority,
    label: filter.label,
    q: filter.q,
    needsInput: filter.needsInput,
  }
}

export function savedFilterToFilter(saved: SavedViewFilter): IssueFilter {
  const filter: IssueFilter = {}
  const asList = (v: unknown) =>
    v === undefined ? undefined : Array.isArray(v) ? v.map(String) : [String(v)]
  const project = asList(saved.project)
  if (project?.length) filter.project = project
  const state = asList(saved.state) as IssueState[] | undefined
  if (state?.length) filter.state = state
  const assignee = asList(saved.assignee)
  if (assignee?.length) filter.assignee = assignee
  const priority = asList(saved.priority) as Priority[] | undefined
  if (priority?.length) filter.priority = priority
  const label = asList(saved.label)
  if (label?.length) filter.label = label
  if (typeof saved.q === "string" && saved.q) filter.q = saved.q
  if (saved.needsInput === true || saved.needsInput === "true")
    filter.needsInput = true
  return filter
}

export function isFilterEmpty(filter: IssueFilter) {
  return Object.values(filter).every(
    (v) => v === undefined || (Array.isArray(v) && v.length === 0) || v === false
  )
}

export function countActiveFilters(filter: IssueFilter) {
  return (
    LIST_KEYS.reduce((n, key) => n + (filter[key]?.length ? 1 : 0), 0) +
    (filter.needsInput ? 1 : 0)
  )
}
