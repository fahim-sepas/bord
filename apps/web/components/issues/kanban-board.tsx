"use client"

import type { Issue, IssueState, User } from "@bord/contracts"
import type { TransferLists } from "@ui-sdk/core"
import { createParts } from "@ui-sdk/react/primitive"
import { PlusIcon, SidebarSimpleIcon } from "@phosphor-icons/react"
import { cn } from "cn"
import Link from "next/link"
import { useRouter } from "next/navigation"
import * as React from "react"

import { UserAvatar } from "@/components/common/actor"
import { LabelChip } from "@/components/common/label-chip"
import { PriorityIcon } from "@/components/common/priority-icon"
import { StateIcon } from "@/components/common/state-icon"
import { AwaitingApprovalBadge, DueChip, EstimateChip, NeedsInputBadge, TaskProgress } from "@/components/issues/issue-row"
import { useAppCommands } from "@/components/shell/app-commands"
import { Button } from "@/components/ui/button"
import { toast } from "@/components/ui/toast"
import { errorMessage } from "@/lib/api"
import { kanban } from "@/lib/kanban"
import { planKanbanMove } from "@/lib/kanban-move"
import { ISSUE_STATES, STATE_LABEL } from "@/lib/meta"
import { compareRank, useMoveIssue, usePrefetchIssue } from "@/lib/queries"

const {
  Root: Board,
  List: Column,
  Item: Card,
} = createParts(kanban, { root: "div", list: "ul", item: "li" })

/**
 * Columns are the six fixed states; each column is in the project's manual
 * order (`rank`). Dropping a card puts it between its new neighbours, and in
 * another column also sets the issue's state.
 */
export function KanbanBoard({
  issues,
  users,
  projectId,
  hasNextPage,
  onPeek,
}: {
  issues: Issue[]
  users: User[]
  projectId?: string
  hasNextPage?: boolean
  onPeek?: (issueKey: string) => void
}) {
  const router = useRouter()
  const move = useMoveIssue()
  const prefetch = usePrefetchIssue()
  const { openNewIssue } = useAppCommands()
  const byKey = React.useMemo(() => new Map(issues.map((i) => [i.key, i])), [issues])
  const lists = React.useMemo(() => {
    const result: TransferLists = {}
    for (const state of ISSUE_STATES) result[state] = []
    for (const issue of [...issues].sort(compareRank)) result[issue.state]?.push(issue.key)
    return result
  }, [issues])

  return (
    <Board
      lists={lists}
      order={[...ISSUE_STATES]}
      itemLabel={(key) => {
        const issue = byKey.get(key)
        return issue ? `${issue.key} ${issue.title}` : key
      }}
      listLabel={(list) => STATE_LABEL[list as IssueState] ?? list}
      onOpen={(key) => router.push(`/issues/${key}`)}
      onListsChange={(next, details) => {
        const issue = byKey.get(details.key)
        if (!issue) return
        const plan = planKanbanMove(issue, details.to as IssueState, next, lists, byKey)
        if (!plan) return
        move.mutate(
          {
            issue,
            state: plan.state,
            after: plan.after,
            before: plan.before,
            known: issues,
          },
          { onError: (error) => toast.error(`Couldn't move ${issue.key}`, { description: errorMessage(error) }) }
        )
      }}
      className="flex h-full min-h-0 gap-3 overflow-x-auto p-3 md:p-4"
    >
      {({ lists: shown }) =>
        ISSUE_STATES.map((state) => {
          const keys = shown[state] ?? []
          return (
            <section
              key={state}
              aria-labelledby={`col-${state}`}
              className="flex w-72 shrink-0 flex-col rounded-xl bg-muted/40 dark:bg-muted/20"
            >
              <header className="flex h-10 items-center gap-2 px-3">
                <StateIcon state={state} />
                <h2 id={`col-${state}`} className="text-xs font-medium">
                  {STATE_LABEL[state]}
                </h2>
                <span
                  className="text-xs text-muted-foreground tabular-nums"
                  title={
                    hasNextPage
                      ? `${keys.length}+ loaded in ${STATE_LABEL[state]}`
                      : undefined
                  }
                >
                  {keys.length}
                  {hasNextPage ? "+" : ""}
                </span>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="ml-auto"
                  aria-label={`New issue in ${STATE_LABEL[state]}`}
                  onClick={() => openNewIssue({ state, ...(projectId ? { project: projectId } : {}) })}
                >
                  <PlusIcon />
                </Button>
              </header>
              <Column
                value={state}
                aria-labelledby={`col-${state}`}
                className="flex min-h-24 flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2"
              >
                {keys.map((key) => {
                  const issue = byKey.get(key)
                  if (!issue) return null
                  return (
                    <Card
                      key={key}
                      value={key}
                      aria-label={`${issue.key} ${issue.title}`}
                      aria-describedby="kanban-help"
                      onMouseEnter={() => prefetch(issue.key, issue)}
                      className="group/card cursor-grab rounded-lg border border-border bg-card p-2.5 text-xs shadow-xs outline-none transition-shadow hover:border-foreground/20 focus-visible:ring-2 focus-visible:ring-ring/40 active:cursor-grabbing data-[dragging]:opacity-40 data-[dragging]:outline-dashed data-[dragging]:outline-1 data-[drag-preview]:rotate-1 data-[drag-preview]:shadow-lg data-[moving]:ring-2 data-[moving]:ring-sky-500/60"
                    >
                      <KanbanCard issue={issue} users={users} onPeek={onPeek} />
                    </Card>
                  )
                })}
              </Column>
            </section>
          )
        })
      }
    </Board>
  )
}

function KanbanCard({
  issue,
  users,
  onPeek,
}: {
  issue: Issue
  users: User[]
  onPeek?: (issueKey: string) => void
}) {
  const assignee = users.find((u) => u.id === issue.assigneeUserId)
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-1.5 text-[0.6875rem] text-muted-foreground">
        <PriorityIcon priority={issue.priority} title />
        <span className="font-mono">{issue.key}</span>
        <span className="ml-auto flex items-center gap-1">
          {onPeek ? (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={`Peek ${issue.key}`}
              className="opacity-0 transition-opacity group-hover/card:opacity-100 focus-visible:opacity-100"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation()
                onPeek(issue.key)
              }}
            >
              <SidebarSimpleIcon />
            </Button>
          ) : null}
          {assignee ? (
            <span title={`Assigned to ${assignee.displayName}`}>
              <UserAvatar user={assignee} size="sm" />
            </span>
          ) : null}
        </span>
      </div>
      <Link
        href={`/issues/${issue.key}`}
        tabIndex={-1}
        draggable={false}
        className={cn("line-clamp-3 font-medium hover:underline")}
      >
        {issue.title}
      </Link>
      {issue.needsInput || issue.labels.length || issue.estimate || issue.dueDate || issue.taskCounts?.total ? (
        <div className="flex flex-wrap items-center gap-1">
          {issue.needsInput ? <NeedsInputBadge /> : null}
          {issue.taskCounts?.awaitingApproval ? (
            <AwaitingApprovalBadge count={issue.taskCounts.awaitingApproval} />
          ) : null}
          {issue.estimate ? <EstimateChip estimate={issue.estimate} /> : null}
          <TaskProgress counts={issue.taskCounts} />
          <DueChip issue={issue} />
          {issue.labels.slice(0, 3).map((label) => (
            <LabelChip key={label} label={label} />
          ))}
        </div>
      ) : null}
    </div>
  )
}

export function KanbanHelp() {
  return (
    <p id="kanban-help" className="sr-only">
      Space picks the card up, Up and Down move it within its column, Left and Right move it between
      columns, Space drops it, Escape cancels. O opens the issue.
    </p>
  )
}
