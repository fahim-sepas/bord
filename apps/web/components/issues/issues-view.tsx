"use client"

import type { Issue, IssueState, Project } from "@bord/contracts"
import {
  CaretRightIcon,
  FloppyDiskIcon,
  KanbanIcon,
  ListBulletsIcon,
  PlusIcon,
  SquaresFourIcon,
} from "@phosphor-icons/react"
import { useShortcut } from "@ui-sdk/react/shortcuts"
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@ui-sdk/react/collapsible"
import { usePathname, useRouter, useSearchParams } from "next/navigation"
import * as React from "react"

import { QueryError } from "@/components/common/not-available"
import { StateIcon } from "@/components/common/state-icon"
import { FilterChips, FilterMenu, SearchInput } from "@/components/issues/filter-bar"
import { IssueRow } from "@/components/issues/issue-row"
import { KanbanBoard, KanbanHelp } from "@/components/issues/kanban-board"
import { useAppCommands } from "@/components/shell/app-commands"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { toast } from "@/components/ui/toast"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { errorMessage } from "@/lib/api"
import {
  filterFromSearchParams,
  filterToSearchParams,
  isFilterEmpty,
  type IssueFilter,
} from "@/lib/filters"
import { ISSUE_STATES, PRIORITY_RANK, STATE_LABEL } from "@/lib/meta"
import { useCreateSavedView, useIssues, useKnownLabels, useProjects, useUsers } from "@/lib/queries"

type Layout = "list" | "board"

/**
 * The layout last picked on each project's page, kept per browser: a project
 * opens in the layout it was left in, and other projects keep their own.
 */
const layoutKey = (projectId: string) => `bord.projectLayout.${projectId}`

function storedLayout(projectId: string): Layout | null {
  try {
    const value = window.localStorage.getItem(layoutKey(projectId))
    return value === "board" || value === "list" ? value : null
  } catch {
    return null
  }
}

function storeLayout(projectId: string, layout: Layout) {
  try {
    window.localStorage.setItem(layoutKey(projectId), layout)
    window.localStorage.removeItem("bord.projectLayout") // the old one-for-every-project choice
  } catch {
    // Storage off (private window): the choice lasts for this page only.
  }
}
type ListKey = "project" | "state" | "assignee" | "priority" | "label"

export type IssuesViewProps = {
  title: string
  icon?: React.ReactNode
  /** Filters the view always applies; not shown as removable chips. */
  base?: IssueFilter
  hidden?: ListKey[]
  /** Set on a project page: enables the board layout and new-issue defaults. */
  project?: Project
  /** Filters a saved view starts with, before URL edits. */
  initial?: IssueFilter
  initialLayout?: Layout
  description?: React.ReactNode
}

function mergeFilters(base: IssueFilter | undefined, user: IssueFilter): IssueFilter {
  return { ...user, ...base }
}

function sortIssues(issues: Issue[]) {
  return [...issues].sort(
    (a, b) =>
      PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] ||
      b.updatedAt.localeCompare(a.updatedAt)
  )
}

export function IssuesView({
  title,
  icon,
  base,
  hidden = [],
  project,
  initial,
  initialLayout,
  description,
}: IssuesViewProps) {
  const router = useRouter()
  const pathname = usePathname()
  const params = useSearchParams()
  const { openNewIssue } = useAppCommands()

  const touched = params.has("f")
  const userFilter = touched || !initial ? filterFromSearchParams(params) : initial
  // On a project page: the URL (a shared link) wins, then `initialLayout` if given, then the
  // layout last picked for this project in this browser. IssuesView renders only in the browser (behind its
  // project query), so storage is readable here.
  const [preferred, setPreferred] = React.useState<Layout | null>(() =>
    project ? storedLayout(project.id) : null
  )
  const layout: Layout =
    project && (params.get("layout") ?? initialLayout ?? preferred) === "board" ? "board" : "list"
  const filter = mergeFilters(base, userFilter)

  const issues = useIssues(filter)
  const { data: projects = [] } = useProjects()
  const { data: users = [] } = useUsers()
  const labels = useKnownLabels()
  const [saveOpen, setSaveOpen] = React.useState(false)

  const setFilter = React.useCallback(
    (next: IssueFilter, nextLayout: Layout = layout) => {
      const search = filterToSearchParams(next)
      // `f` marks the URL as the source of truth once edited, so a saved view's own filter stops applying.
      if (initial) search.set("f", "1")
      // On a project page the URL always says which layout, so a shared link opens as it was.
      if (project) search.set("layout", nextLayout)
      const qs = search.toString()
      router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false })
    },
    [initial, layout, pathname, project, router]
  )
  const setQuery = React.useCallback(
    (q: string) => setFilter({ ...userFilter, q: q || undefined }),
    [setFilter, userFilter]
  )

  const sorted = React.useMemo(() => sortIssues(issues.data ?? []), [issues.data])
  const newIssueDefaults = project ? { project: project.id } : undefined

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-col gap-2 border-b px-3 py-2 md:px-4">
        <div className="flex min-h-8 flex-wrap items-center gap-2">
          <h1 className="flex items-center gap-2 text-sm font-semibold">
            {icon ?? <SquaresFourIcon className="size-4 text-muted-foreground" aria-hidden />}
            {title}
          </h1>
          {issues.data ? (
            <span className="text-xs text-muted-foreground tabular-nums" aria-live="polite">
              {issues.data.length} issue{issues.data.length === 1 ? "" : "s"}
            </span>
          ) : null}
          <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
            <SearchInput value={userFilter.q ?? ""} onChange={setQuery} />
            <FilterMenu
              filter={userFilter}
              onChange={(f) => setFilter(f)}
              projects={projects}
              users={users}
              labels={labels}
              hidden={hidden}
            />
            {!isFilterEmpty(userFilter) ? (
              <Button variant="ghost" size="sm" onClick={() => setSaveOpen(true)}>
                <FloppyDiskIcon />
                Save view
              </Button>
            ) : null}
            {project ? (
              <ToggleGroup
                value={[layout]}
                onValueChange={(value) => {
                  const next = value[0] as Layout | undefined
                  if (!next || next === layout) return
                  setPreferred(next)
                  storeLayout(project.id, next)
                  setFilter(userFilter, next)
                }}
                variant="outline"
                size="sm"
                spacing={0}
                aria-label="Layout"
              >
                <ToggleGroupItem value="list" aria-label="List">
                  <ListBulletsIcon />
                </ToggleGroupItem>
                <ToggleGroupItem value="board" aria-label="Board">
                  <KanbanIcon />
                </ToggleGroupItem>
              </ToggleGroup>
            ) : null}
          </div>
        </div>
        {description}
        <FilterChips
          filter={userFilter}
          onChange={(f) => setFilter(f)}
          projects={projects}
          users={users}
          hidden={hidden}
        />
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-auto">
        {issues.isPending ? (
          <ListSkeleton />
        ) : issues.isError ? (
          <QueryError error={issues.error} what="Issues" className="m-4" />
        ) : sorted.length === 0 ? (
          <EmptyIssues
            filtered={!isFilterEmpty(userFilter)}
            onClear={() => setFilter({})}
            onCreate={() => openNewIssue(newIssueDefaults)}
          />
        ) : layout === "board" ? (
          <>
            <KanbanHelp />
            <KanbanBoard issues={sorted} users={users} projectId={project?.id} />
          </>
        ) : (
          <GroupedList issues={sorted} onCreate={(state) => openNewIssue({ ...newIssueDefaults, state })} />
        )}
      </div>

      <SaveViewDialog
        open={saveOpen}
        onOpenChange={setSaveOpen}
        filter={filter}
        layout={layout}
        suggestedName={userFilter.q ? `“${userFilter.q}”` : `${title} (filtered)`}
      />
    </div>
  )
}

function GroupedList({
  issues,
  onCreate,
}: {
  issues: Issue[]
  onCreate: (state: IssueState) => void
}) {
  const { data: users = [] } = useUsers()
  const groups = ISSUE_STATES.map((state) => ({
    state,
    items: issues.filter((i) => i.state === state),
  })).filter((g) => g.items.length > 0)
  const listRef = React.useRef<HTMLDivElement>(null)

  const moveFocus = (delta: number) => {
    const links = Array.from(
      listRef.current?.querySelectorAll<HTMLAnchorElement>("[data-issue-link]") ?? []
    )
    if (!links.length) return
    const index = links.findIndex((l) => l === document.activeElement)
    const next = index === -1 ? (delta > 0 ? 0 : links.length - 1) : index + delta
    links[Math.max(0, Math.min(links.length - 1, next))]?.focus()
  }
  useShortcut("j", () => moveFocus(1), { description: "Next issue", repeat: true })
  useShortcut("k", () => moveFocus(-1), { description: "Previous issue", repeat: true })

  return (
    <div ref={listRef}>
      {groups.map(({ state, items }) => (
        <Collapsible key={state} defaultOpen={state !== "done" && state !== "canceled"}>
          <h2 className="sticky top-0 z-20 flex h-9 items-center gap-2 border-b border-border/60 bg-muted/60 pr-3 pl-2 text-xs backdrop-blur supports-backdrop-filter:bg-muted/50 md:pl-4">
            <CollapsibleTrigger className="group/trigger flex items-center gap-2 rounded-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring/30">
              <CaretRightIcon
                className="size-3 text-muted-foreground transition-transform group-data-[open]/trigger:rotate-90"
                aria-hidden
              />
              <StateIcon state={state} />
              {STATE_LABEL[state]}
              <span className="font-normal text-muted-foreground tabular-nums">{items.length}</span>
            </CollapsibleTrigger>
            <Button
              variant="ghost"
              size="icon-sm"
              className="ml-auto"
              aria-label={`New issue in ${STATE_LABEL[state]}`}
              onClick={() => onCreate(state)}
            >
              <PlusIcon />
            </Button>
          </h2>
          <CollapsiblePanel>
            <ul aria-label={`${STATE_LABEL[state]} issues`}>
              {items.map((issue) => (
                <IssueRow key={issue.id} issue={issue} users={users} />
              ))}
            </ul>
          </CollapsiblePanel>
        </Collapsible>
      ))}
    </div>
  )
}

function ListSkeleton() {
  return (
    <div aria-busy aria-label="Loading issues" className="flex flex-col">
      {["a", "b", "c", "d", "e", "f", "g"].map((k, i) => (
        <div key={k} className="flex h-9 items-center gap-3 border-b border-border/60 px-4">
          <Skeleton className="size-3.5 rounded-sm" />
          <Skeleton className="h-3 w-12" />
          <Skeleton className="size-3.5 rounded-full" />
          <Skeleton className="h-3" style={{ width: `${30 + ((i * 17) % 35)}%` }} />
          <Skeleton className="ml-auto size-5 rounded-full" />
        </div>
      ))}
    </div>
  )
}

function EmptyIssues({
  filtered,
  onClear,
  onCreate,
}: {
  filtered: boolean
  onClear: () => void
  onCreate: () => void
}) {
  return (
    <Empty className="m-auto">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <SquaresFourIcon />
        </EmptyMedia>
        <EmptyTitle>{filtered ? "No issues match" : "No issues yet"}</EmptyTitle>
        <EmptyDescription>
          {filtered
            ? "Try removing a filter or searching for something else."
            : "Create the first one. Agents can pick up its tasks once it exists."}
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent className="flex-row justify-center">
        {filtered ? (
          <Button variant="outline" onClick={onClear}>
            Clear filters
          </Button>
        ) : null}
        <Button onClick={onCreate}>
          <PlusIcon />
          New issue
        </Button>
      </EmptyContent>
    </Empty>
  )
}

function SaveViewDialog({
  open,
  onOpenChange,
  filter,
  layout,
  suggestedName,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  filter: IssueFilter
  layout: Layout
  suggestedName: string
}) {
  const router = useRouter()
  const create = useCreateSavedView()
  const [name, setName] = React.useState(suggestedName)
  const [seen, setSeen] = React.useState(open)
  if (open !== seen) {
    setSeen(open)
    if (open) setName(suggestedName)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent initialFocus="#view-name">
        <form
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault()
            create.mutate(
              { name: name.trim(), filter, layout: layout === "board" ? "kanban" : "list" },
              {
                onSuccess: (view) => {
                  toast.success(`Saved “${view.name}”`)
                  onOpenChange(false)
                  router.push(`/views/${view.id}`)
                },
                onError: (error) => toast.error("Couldn't save the view", { description: errorMessage(error) }),
              }
            )
          }}
        >
          <DialogHeader>
            <DialogTitle>Save view</DialogTitle>
            <DialogDescription>
              Keep these filters in your sidebar. Only you see your views.
            </DialogDescription>
          </DialogHeader>
          <Field>
            <FieldLabel htmlFor="view-name">Name</FieldLabel>
            <Input
              id="view-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
              maxLength={120}
            />
            <FieldDescription>Saved with the current filters and layout.</FieldDescription>
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!name.trim() || create.isPending}>
              {create.isPending ? "Saving…" : "Save view"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
