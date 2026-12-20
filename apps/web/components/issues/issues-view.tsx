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

import { Continuation } from "@/components/common/continuation"
import { QueryError } from "@/components/common/not-available"
import { StateIcon } from "@/components/common/state-icon"
import { BulkActionToolbar } from "@/components/issues/bulk-action-toolbar"
import { FilterChips, FilterMenu } from "@/components/issues/filter-bar"
import { IssuePeekDrawer } from "@/components/issues/issue-peek-drawer"
import { IssueRow } from "@/components/issues/issue-row"
import { KanbanBoard, KanbanHelp } from "@/components/issues/kanban-board"
import { TokenFilterBar } from "@/components/issues/token-filter-bar"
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
import {
  SegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
} from "@/components/ui/segmented-control"
import { Skeleton } from "@/components/ui/skeleton"
import { toast } from "@/components/ui/toast"
import { errorMessage } from "@/lib/api"
import {
  filterFromSearchParams,
  filterToSearchParams,
  isFilterEmpty,
  type IssueFilter,
} from "@/lib/filters"
import { ISSUE_STATES, PRIORITY_RANK, STATE_LABEL } from "@/lib/meta"
import { countWithMore, continuationOf } from "@/lib/pagination"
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
  // A project page, or a saved view saved as board, can show the board. The URL (a shared
  // link) wins, then a choice made here, then `initialLayout`, then the layout last picked for
  // this project in this browser. IssuesView renders only in the browser (behind its project
  // query), so storage is readable here.
  const [preferred, setPreferred] = React.useState<Layout | null>(() =>
    project ? storedLayout(project.id) : null
  )
  const canUseBoard = Boolean(project || initialLayout === "board")
  const layout: Layout =
    canUseBoard && (params.get("layout") ?? preferred ?? initialLayout ?? "list") === "board"
      ? "board"
      : "list"
  const filter = mergeFilters(base, userFilter)

  const issues = useIssues(filter, layout === "board" ? "manual" : "priority")
  const { data: projects = [] } = useProjects()
  const { data: users = [] } = useUsers()
  const labels = useKnownLabels()
  const [saveOpen, setSaveOpen] = React.useState(false)
  const [peekKey, setPeekKey] = React.useState<string | null>(null)
  const [selectedIds, setSelectedIds] = React.useState<ReadonlySet<string>>(() => new Set())

  // A changed filter or layout can hide selected rows; drop the selection so they don't
  // reappear as selected later.
  const selectionKey = `${filterToSearchParams(filter).toString()}|${layout}`
  const [syncedSelectionKey, setSyncedSelectionKey] = React.useState(selectionKey)
  if (selectionKey !== syncedSelectionKey) {
    setSyncedSelectionKey(selectionKey)
    setSelectedIds(new Set())
  }

  const toggleSelect = React.useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  const clearSelection = React.useCallback(() => setSelectedIds(new Set()), [])

  useShortcut("escape", clearSelection, {
    description: "Clear selected issues",
    when: () => selectedIds.size > 0 && peekKey === null,
  })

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

  const issuesPage = continuationOf(issues)
  const sorted = React.useMemo(() => sortIssues(issues.data ?? []), [issues.data])
  const selectedIssues = React.useMemo(
    () => sorted.filter((i) => selectedIds.has(i.id)),
    [selectedIds, sorted]
  )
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
            <span
              className="text-xs text-muted-foreground tabular-nums"
              aria-live="polite"
              title={
                issuesPage.hasNextPage
                  ? `${sorted.length}+ issues loaded; more may exist`
                  : undefined
              }
            >
              {countWithMore(sorted.length, issuesPage.hasNextPage)} issue
              {sorted.length === 1 && !issuesPage.hasNextPage ? "" : "s"}
            </span>
          ) : null}
          <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
            <TokenFilterBar
              filter={userFilter}
              onChange={(f) => setFilter(f)}
              users={users}
              labels={labels}
              hidden={hidden}
            />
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
            {canUseBoard ? (
              <SegmentedControl
                value={layout}
                onValueChange={(value) => {
                  const next = value as Layout | null
                  if (!next || next === layout) return
                  setPreferred(next)
                  if (project) storeLayout(project.id, next)
                  setFilter(userFilter, next)
                }}
                aria-label="Layout"
              >
                <SegmentedControlIndicator />
                <SegmentedControlItem value="list" aria-label="List">
                  <ListBulletsIcon />
                </SegmentedControlItem>
                <SegmentedControlItem value="board" aria-label="Board">
                  <KanbanIcon />
                </SegmentedControlItem>
              </SegmentedControl>
            ) : null}
          </div>
        </div>
        {description}
        {/* TokenFilterBar already shows state, priority, assignee, label and needs:input as
            removable tokens, so chips only add the project dimension (when not hidden). */}
        <FilterChips
          filter={{ ...userFilter, label: undefined, needsInput: undefined }}
          onChange={(next) =>
            setFilter({ ...next, label: userFilter.label, needsInput: userFilter.needsInput })
          }
          projects={projects}
          users={users}
          hidden={[...hidden, "state", "priority", "assignee", "label"]}
        />
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-auto">
        {issues.isPending ? (
          <ListSkeleton />
        ) : issues.isError && !issues.data ? (
          <QueryError error={issues.error} what="Issues" className="m-4" />
        ) : sorted.length === 0 && !issuesPage.hasNextPage ? (
          <EmptyIssues
            filtered={!isFilterEmpty(userFilter)}
            onClear={() => setFilter({})}
            onCreate={() => openNewIssue(newIssueDefaults)}
          />
        ) : layout === "board" ? (
          <>
            <KanbanHelp />
            <div className="flex min-h-0 flex-1 flex-col">
              <div className="min-h-0 flex-1">
                <KanbanBoard
                  issues={sorted}
                  users={users}
                  projectId={project?.id}
                  hasNextPage={issuesPage.hasNextPage}
                  onPeek={setPeekKey}
                />
              </div>
              <Continuation
                query={issues}
                label="issues"
                loadedCount={sorted.length}
                className="shrink-0 border-t bg-background px-3 py-2 md:px-4"
              />
            </div>
          </>
        ) : (
          <>
            <GroupedList
              issues={sorted}
              hasNextPage={issuesPage.hasNextPage}
              selectedIds={selectedIds}
              onToggleSelect={toggleSelect}
              onPeek={setPeekKey}
              onCreate={(state) => openNewIssue({ ...newIssueDefaults, state })}
            />
            <Continuation
              query={issues}
              label="issues"
              loadedCount={sorted.length}
              className="border-t px-3 py-2 md:px-4"
            />
          </>
        )}
      </div>

      <BulkActionToolbar selected={selectedIssues} users={users} onClear={clearSelection} />
      <IssuePeekDrawer issueKey={peekKey} onClose={() => setPeekKey(null)} />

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
  hasNextPage,
  selectedIds,
  onToggleSelect,
  onPeek,
  onCreate,
}: {
  issues: Issue[]
  hasNextPage?: boolean
  selectedIds: ReadonlySet<string>
  onToggleSelect: (issueId: string) => void
  onPeek: (issueKey: string) => void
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
  const focusedLink = () => {
    const active = document.activeElement
    return active instanceof HTMLElement ? active.closest<HTMLElement>("[data-issue-link]") : null
  }
  useShortcut("j", () => moveFocus(1), { description: "Next issue", repeat: true })
  useShortcut("k", () => moveFocus(-1), { description: "Previous issue", repeat: true })
  useShortcut(
    "x",
    () => {
      const id = focusedLink()?.dataset.issueId
      if (id) onToggleSelect(id)
    },
    { description: "Select focused issue" }
  )
  useShortcut(
    "space",
    () => {
      const key = focusedLink()?.dataset.issueKey
      if (key) onPeek(key)
    },
    {
      description: "Peek focused issue",
      when: () => Boolean(focusedLink()?.dataset.issueKey),
    }
  )

  const anySelected = selectedIds.size > 0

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
              <span
                className="font-normal text-muted-foreground tabular-nums"
                title={hasNextPage ? `${items.length}+ loaded in this state` : undefined}
              >
                {countWithMore(items.length, hasNextPage)}
              </span>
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
                <IssueRow
                  key={issue.id}
                  issue={issue}
                  users={users}
                  selected={selectedIds.has(issue.id)}
                  anySelected={anySelected}
                  onToggleSelect={onToggleSelect}
                  onPeek={onPeek}
                />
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
