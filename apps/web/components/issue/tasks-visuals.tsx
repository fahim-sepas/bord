"use client"

import type { Task, TaskState } from "@bord/contracts"
import { CaretRightIcon, GitBranchIcon, LightningIcon } from "@phosphor-icons/react"
import {
  Tree,
  TreeGroup,
  TreeItem,
  TreeItemIndicator,
  TreeItemLabel,
  type TreeItemData,
} from "@ui-sdk/react/tree"
import {
  createWaterfallController,
  visibleWaterfallRows,
  Waterfall,
  WaterfallAxis,
  WaterfallBar,
  WaterfallCell,
  WaterfallColumnHeader,
  WaterfallHeaderRow,
  WaterfallIndicator,
  WaterfallRow,
  WaterfallRowHeader,
  WaterfallTick,
  type WaterfallDataItem,
} from "@ui-sdk/react/waterfall"
import { cn } from "cn"
import * as React from "react"

import { ActorAvatar, ActorName } from "@/components/common/actor"
import { Markdown } from "@/components/common/markdown"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { TASK_STATE_LABEL, TASK_STATE_TONE } from "@/lib/meta"

function firstLine(text: string) {
  return text.split("\n")[0]?.trim() || text.trim()
}

function formatDurationMs(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000))
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min}m ${sec % 60}s`
  const hrs = Math.floor(min / 60)
  return `${hrs}h ${min % 60}m`
}

const BAR_TONE: Record<TaskState, string> = {
  completed: "bg-emerald-500/85",
  claimed: "bg-sky-500/90",
  blocked: "bg-amber-500/90",
  failed: "bg-destructive/85",
  ready: "bg-foreground/30",
  waiting: "bg-muted-foreground/30",
  canceled: "bg-muted-foreground/20",
}

type TaskTreeNode = {
  task: Task
  children: TaskTreeNode[]
  descendants: number
}

/**
 * Turns a flat task list with `needs` dependencies into a cycle-safe tree.
 * Tasks with dependencies attach under their first known upstream task so
 * sequential chains nest naturally in both Waterfall and Tree views.
 */
export function buildTaskHierarchy(tasks: Task[]): TaskTreeNode[] {
  const byId = new Map(tasks.map((t) => [t.id, t]))
  const childrenByParent = new Map<string, Task[]>()
  const parentOf = new Map<string, string>()

  const createsCycle = (childId: string, candidateParent: string) => {
    let cur: string | undefined = candidateParent
    const seen = new Set<string>([childId])
    while (cur) {
      if (seen.has(cur)) return true
      seen.add(cur)
      cur = parentOf.get(cur)
    }
    return false
  }

  for (const task of tasks) {
    const parentId = task.needs.find((dep) => byId.has(dep) && !createsCycle(task.id, dep))
    if (parentId) {
      parentOf.set(task.id, parentId)
      const list = childrenByParent.get(parentId) ?? []
      list.push(task)
      childrenByParent.set(parentId, list)
    }
  }

  const build = (task: Task): TaskTreeNode => {
    const kids = (childrenByParent.get(task.id) ?? []).map(build)
    const descendants = kids.reduce((acc, k) => acc + 1 + k.descendants, 0)
    return { task, children: kids, descendants }
  }

  return tasks.filter((t) => !parentOf.has(t.id)).map(build)
}

export function TaskWaterfallView({
  tasks,
  onSelectListView,
}: {
  tasks: Task[]
  onSelectListView?: () => void
}) {
  const [controller] = React.useState(createWaterfallController)
  const [selectedId, setSelectedId] = React.useState<string | null>(null)
  const hasActive = React.useMemo(
    () =>
      tasks.some(
        (t) =>
          t.state === "claimed" ||
          t.state === "blocked" ||
          t.state === "ready" ||
          t.state === "waiting"
      ),
    [tasks]
  )
  const [now, setNow] = React.useState(() => Date.now())

  React.useEffect(() => {
    if (!hasActive) return
    const id = window.setInterval(() => setNow(Date.now()), 5000)
    return () => window.clearInterval(id)
  }, [hasActive])

  const byId = React.useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks])

  const { items, allBranchIds } = React.useMemo(() => {
    const roots = buildTaskHierarchy(tasks)
    const starts = tasks.map((t) => Date.parse(t.createdAt)).filter(Number.isFinite)
    const origin = starts.length > 0 ? Math.min(...starts) : now
    const branches: string[] = []

    const toSpan = (node: TaskTreeNode): WaterfallDataItem => {
      const startMs = Math.max(0, Date.parse(node.task.createdAt) - origin)
      const active =
        node.task.state === "claimed" ||
        node.task.state === "blocked" ||
        node.task.state === "ready" ||
        node.task.state === "waiting"
      const endTs = active ? now : Date.parse(node.task.updatedAt)
      const duration = Math.max(1000, (Number.isFinite(endTs) ? endTs : now) - Date.parse(node.task.createdAt))
      if (node.children.length > 0) branches.push(node.task.id)
      return {
        value: node.task.id,
        label: firstLine(node.task.text),
        start: startMs,
        duration,
        ...(node.children.length > 0 ? { children: node.children.map(toSpan) } : {}),
      }
    }

    return { items: roots.map(toSpan), allBranchIds: branches }
  }, [now, tasks])

  const [expanded, setExpanded] = React.useState<string[] | null>(null)
  const activeExpanded = expanded ?? allBranchIds

  const rows = React.useMemo(
    () => visibleWaterfallRows(items, activeExpanded),
    [activeExpanded, items]
  )
  const selectedTask = selectedId ? byId.get(selectedId) ?? null : null

  return (
    <div className="flex flex-col gap-2">
      {allBranchIds.length > 0 ? (
        <div className="flex items-center justify-end gap-1">
          <Button variant="ghost" size="xs" onClick={() => controller.expandAll()}>
            Expand all
          </Button>
          <Button variant="ghost" size="xs" onClick={() => controller.collapseAll()}>
            Collapse all
          </Button>
        </div>
      ) : null}

      <div className="overflow-x-auto rounded-lg border bg-card">
        <Waterfall
          aria-label="Task execution waterfall"
          items={items}
          controller={controller}
          expanded={activeExpanded}
          onExpandedChange={setExpanded}
          value={selectedId}
          onValueChange={setSelectedId}
          format={(ms) => formatDurationMs(ms)}
          getBarLabel={(span, { duration }) => {
            const task = byId.get(span.value)
            const state = task ? TASK_STATE_LABEL[task.state] : ""
            return `${state}, ${duration}`
          }}
          className="grid min-w-[34rem] grid-cols-[minmax(12rem,1.2fr)_5.5rem_minmax(12rem,1.4fr)] text-xs"
        >
          <WaterfallHeaderRow className="contents">
            <WaterfallColumnHeader className="border-b bg-muted/40 px-2.5 py-1.5 text-left text-[0.6875rem] font-medium text-muted-foreground">
              Task
            </WaterfallColumnHeader>
            <WaterfallColumnHeader className="border-b bg-muted/40 px-2 py-1.5 text-left text-[0.6875rem] font-medium text-muted-foreground">
              State
            </WaterfallColumnHeader>
            <WaterfallColumnHeader
              aria-label="Timeline"
              className="relative border-b bg-muted/40 px-2 py-1.5 text-[0.625rem] text-muted-foreground"
            >
              <WaterfallAxis maxTicks={4} className="relative block h-4 w-full overflow-hidden">
                {({ ticks }) =>
                  ticks.map((tick) => (
                    <WaterfallTick
                      key={tick.time}
                      time={tick.time}
                      className="absolute top-0 -translate-x-1/2 whitespace-nowrap tabular-nums first:translate-x-0 last:-translate-x-full"
                      style={{ insetInlineStart: "var(--waterfall-tick)" }}
                    >
                      {tick.label}
                    </WaterfallTick>
                  ))
                }
              </WaterfallAxis>
            </WaterfallColumnHeader>
          </WaterfallHeaderRow>

          {rows.map(({ item }) => {
            const task = byId.get(item.value)
            if (!task) return null
            const label = task.awaitingApproval ? "Approval" : TASK_STATE_LABEL[task.state]
            const tone = task.awaitingApproval
              ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
              : TASK_STATE_TONE[task.state]
            const barTone = task.awaitingApproval ? "bg-amber-500/90" : BAR_TONE[task.state]

            return (
              <WaterfallRow
                key={item.value}
                value={item.value}
                className="group/wrow contents"
              >
                <WaterfallRowHeader
                  className={cn(
                    "flex items-center gap-1 border-b border-border/60 py-1.5 pr-2 text-left outline-none",
                    "pl-[calc(0.625rem+(var(--waterfall-level,1)-1)*0.875rem)]",
                    "group-data-selected/wrow:bg-accent/60 hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring/40"
                  )}
                >
                  {item.children ? (
                    <WaterfallIndicator className="inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-transform data-expanded:rotate-90">
                      <CaretRightIcon className="size-3" aria-hidden />
                    </WaterfallIndicator>
                  ) : (
                    <span className="size-4 shrink-0" aria-hidden />
                  )}
                  <span className="truncate font-medium">{item.label}</span>
                  {task.needs.length > 1 ? (
                    <Badge
                      variant="outline"
                      className="ml-auto h-4 shrink-0 px-1 text-[0.5625rem] font-normal text-muted-foreground tabular-nums"
                      title={`Waits for ${task.needs.length} tasks: ${task.needs.map((id) => `#${id}`).join(", ")}`}
                    >
                      +{task.needs.length - 1} more dep{task.needs.length - 1 === 1 ? "" : "s"}
                    </Badge>
                  ) : null}
                </WaterfallRowHeader>

                <WaterfallCell className="flex items-center border-b border-border/60 px-2 py-1.5 group-data-selected/wrow:bg-accent/60">
                  <Badge className={cn("h-4.5 px-1.5 text-[0.625rem]", tone)}>{label}</Badge>
                </WaterfallCell>

                <WaterfallBar className="relative flex items-center border-b border-border/60 px-2 py-1.5 group-data-selected/wrow:bg-accent/60">
                  <span
                    aria-hidden
                    className="relative block h-4 w-full rounded-sm bg-muted/30"
                  >
                    <span
                      className={cn(
                        "absolute inset-y-0.5 min-w-1.5 rounded-sm transition-opacity",
                        barTone,
                        task.state === "claimed" && "animate-pulse"
                      )}
                      style={{
                        insetInlineStart: "var(--waterfall-start)",
                        width: "var(--waterfall-size)",
                      }}
                    />
                  </span>
                </WaterfallBar>
              </WaterfallRow>
            )
          })}
        </Waterfall>
      </div>

      {selectedTask ? (
        <TaskDetailPreview task={selectedTask} onSelectListView={onSelectListView} />
      ) : null}
    </div>
  )
}

export function TaskDependencyTree({
  tasks,
  onSelectListView,
}: {
  tasks: Task[]
  onSelectListView?: () => void
}) {
  const [selectedId, setSelectedId] = React.useState<string | null>(null)
  const byId = React.useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks])
  const roots = React.useMemo(() => buildTaskHierarchy(tasks), [tasks])

  const { treeData, allBranches } = React.useMemo(() => {
    const branches: string[] = []
    const toData = (node: TaskTreeNode): TreeItemData => {
      if (node.children.length > 0) branches.push(node.task.id)
      return {
        value: node.task.id,
        label: firstLine(node.task.text),
        ...(node.children.length > 0 ? { children: node.children.map(toData) } : {}),
      }
    }
    return { treeData: roots.map(toData), allBranches: branches }
  }, [roots])

  const selectedTask = selectedId ? byId.get(selectedId) ?? null : null

  return (
    <div className="flex flex-col gap-2">
      <div className="rounded-lg border bg-card p-2">
        <Tree
          aria-label="Task dependency tree"
          items={treeData}
          defaultExpanded={allBranches}
          value={selectedId}
          onValueChange={(next) => setSelectedId(typeof next === "string" ? next : null)}
          expandOnPress={false}
          className="flex flex-col gap-0.5 text-xs"
        >
          <TaskTreeNodes nodes={roots} />
        </Tree>
      </div>
      {selectedTask ? (
        <TaskDetailPreview task={selectedTask} onSelectListView={onSelectListView} />
      ) : null}
    </div>
  )
}

function TaskTreeNodes({ nodes }: { nodes: TaskTreeNode[] }) {
  return nodes.map((node) => {
    const task = node.task
    const label = task.awaitingApproval ? "Approval" : TASK_STATE_LABEL[task.state]
    const tone = task.awaitingApproval
      ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
      : TASK_STATE_TONE[task.state]
    return (
      <TreeItem key={task.id} value={task.id} className="outline-none">
        <TreeItemLabel className="flex cursor-default items-center gap-1.5 rounded-md px-2 py-1.5 outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring/40 data-selected:bg-accent/70">
          {node.children.length > 0 ? (
            <TreeItemIndicator className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground transition-transform data-expanded:rotate-90">
              <CaretRightIcon className="size-3" aria-hidden />
            </TreeItemIndicator>
          ) : (
            <GitBranchIcon className="size-3.5 shrink-0 text-muted-foreground/60" aria-hidden />
          )}
          <Badge className={cn("h-4.5 shrink-0 px-1.5 text-[0.625rem]", tone)}>{label}</Badge>
          <span className="min-w-0 flex-1 truncate font-medium">{firstLine(task.text)}</span>
          {task.needs.length > 1 ? (
            <Badge
              variant="outline"
              className="h-4 shrink-0 px-1 text-[0.5625rem] font-normal text-muted-foreground tabular-nums"
              title={`Waits for ${task.needs.length} tasks: ${task.needs.map((id) => `#${id}`).join(", ")}`}
            >
              +{task.needs.length - 1} more dep{task.needs.length - 1 === 1 ? "" : "s"}
            </Badge>
          ) : null}
          {node.descendants > 0 ? (
            <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-muted px-1.5 py-0.5 text-[0.625rem] text-muted-foreground tabular-nums">
              <LightningIcon className="size-2.5 text-amber-500" weight="fill" aria-hidden />
              unlocks {node.descendants}
            </span>
          ) : null}
          {task.claim?.claimedBy ? <ActorAvatar actor={task.claim.claimedBy} size="xs" /> : null}
        </TreeItemLabel>
        {node.children.length > 0 ? (
          <TreeGroup className="ml-4 border-l border-border/70 pl-2">
            <TaskTreeNodes nodes={node.children} />
          </TreeGroup>
        ) : null}
      </TreeItem>
    )
  })
}

function TaskDetailPreview({
  task,
  onSelectListView,
}: {
  task: Task
  onSelectListView?: () => void
}) {
  const actor = task.lastActor ?? task.claim?.claimedBy ?? task.createdBy
  return (
    <div className="flex flex-col gap-2 rounded-lg border bg-muted/20 p-3 text-xs">
      <div className="flex items-center gap-2">
        <Badge className={cn("h-4.5 px-1.5 text-[0.625rem]", TASK_STATE_TONE[task.state])}>
          {task.awaitingApproval ? "Awaiting approval" : TASK_STATE_LABEL[task.state]}
        </Badge>
        <span className="font-mono text-[0.6875rem] text-muted-foreground">#{task.id}</span>
        {actor ? (
          <span className="ml-auto inline-flex items-center gap-1 text-[0.6875rem] text-muted-foreground">
            <ActorAvatar actor={actor} size="xs" />
            <ActorName actor={actor} />
          </span>
        ) : null}
      </div>
      <Markdown className="text-xs">{task.text}</Markdown>
      {task.blocked?.reason ? (
        <p className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-xs text-amber-900 dark:text-amber-100">
          {task.blocked.reason}
        </p>
      ) : null}
      {task.result ? (
        <pre className="overflow-x-auto rounded-md bg-emerald-500/10 p-2 font-mono text-[0.6875rem] whitespace-pre-wrap text-foreground/90">
          {task.result}
        </pre>
      ) : null}
      {task.reason ? (
        <p className="rounded-md bg-muted p-2 text-xs text-muted-foreground">{task.reason}</p>
      ) : null}
      {onSelectListView ? (
        <div className="flex items-center justify-between gap-2 border-t pt-2 text-[0.6875rem] text-muted-foreground">
          <span>Read-only preview</span>
          <Button variant="ghost" size="xs" onClick={onSelectListView}>
            Switch to List view to act on this task
          </Button>
        </div>
      ) : null}
    </div>
  )
}
