"use client"

import type { Issue, User } from "@bord/contracts"
import { CalendarBlankIcon, QuestionIcon, SealQuestionIcon } from "@phosphor-icons/react"
import { cn } from "cn"
import Link from "next/link"

import { LabelChip } from "@/components/common/label-chip"
import { AssigneePicker, PriorityPicker, StatePicker } from "@/components/issue/pickers"
import { Progress } from "@/components/ui/progress"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { toast } from "@/components/ui/toast"
import { errorMessage } from "@/lib/api"
import { fullDateTime, isOverdue, shortAgo, shortDate } from "@/lib/format"
import { isClosedState } from "@/lib/meta"
import { useUpdateIssue } from "@/lib/queries"

export function NeedsInputBadge({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex h-5 shrink-0 items-center gap-1 rounded-full bg-amber-500/15 px-1.5 text-[0.625rem] font-semibold text-amber-700 dark:text-amber-300",
        className
      )}
    >
      <QuestionIcon weight="bold" className="size-3" aria-hidden />
      Needs input
    </span>
  )
}

export function AwaitingApprovalBadge({
  count,
  className,
}: {
  count: number
  className?: string
}) {
  if (count <= 0) return null
  return (
    <span
      title={`${count} task${count === 1 ? "" : "s"} awaiting approval`}
      className={cn(
        "inline-flex h-5 shrink-0 items-center gap-1 rounded-full bg-amber-500/15 px-1.5 text-[0.625rem] font-semibold text-amber-700 dark:text-amber-300",
        className
      )}
    >
      <SealQuestionIcon weight="bold" className="size-3" aria-hidden />
      {count} to approve
    </span>
  )
}

export function EstimateChip({ estimate }: { estimate: number }) {
  return (
    <span
      title={`${estimate} point${estimate === 1 ? "" : "s"}`}
      className="inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-md border border-border px-1 font-mono text-[0.625rem] text-muted-foreground"
    >
      {estimate}
      <span className="sr-only"> points</span>
    </span>
  )
}

export function DueChip({ issue }: { issue: Issue }) {
  if (!issue.dueDate) return null
  const overdue = isOverdue(issue.dueDate) && !isClosedState(issue.state)
  return (
    <span
      className={cn(
        "inline-flex h-5 shrink-0 items-center gap-1 rounded-md border border-border px-1.5 text-[0.625rem] text-muted-foreground",
        overdue && "border-destructive/40 text-destructive"
      )}
      title={overdue ? `Overdue: due ${issue.dueDate}` : `Due ${issue.dueDate}`}
    >
      <CalendarBlankIcon className="size-3" aria-hidden />
      {shortDate(issue.dueDate)}
    </span>
  )
}

/**
 * Compact task progress: a small bar and `completed/total`, nothing when the
 * issue has no tasks (or board was unavailable). Blocked tasks tint it amber.
 */
export function TaskProgress({
  counts,
  className,
}: {
  counts: Issue["taskCounts"]
  className?: string
}) {
  if (!counts || counts.total === 0) return null
  const blocked = counts.blocked > 0
  const pct = (counts.completed / counts.total) * 100
  const label = `${counts.completed} of ${counts.total} tasks completed${blocked ? `, ${counts.blocked} blocked` : ""}`
  return (
    <div
      className={cn("inline-flex shrink-0 items-center gap-1.5", className)}
      title={label}
    >
      <Progress
        value={pct}
        aria-label={label}
        className="w-8 flex-nowrap gap-0"
        trackClassName="h-1"
        indicatorClassName={blocked ? "bg-amber-500" : undefined}
      />
      <span
        aria-hidden
        className={cn(
          "text-[0.6875rem] tabular-nums text-muted-foreground",
          blocked && "font-medium text-amber-700 dark:text-amber-300"
        )}
      >
        {counts.completed}/{counts.total}
      </span>
    </div>
  )
}

export function useIssueEditor() {
  const update = useUpdateIssue()
  return (issue: Issue, patch: Parameters<typeof update.mutate>[0]["patch"]) =>
    update.mutate(
      { issue, patch },
      { onError: (error) => toast.error(`Couldn't update ${issue.key}`, { description: errorMessage(error) }) }
    )
}

/**
 * One dense list row. The whole row links to the issue (a stretched link), and
 * the state, priority and assignee controls sit above that link.
 */
export function IssueRow({ issue, users }: { issue: Issue; users: User[] }) {
  const edit = useIssueEditor()
  const assignee = users.find((u) => u.id === issue.assigneeUserId) ?? null
  const extraLabels = issue.labels.length - 2

  return (
    <li
      data-issue-row={issue.key}
      className="group/row relative flex h-9 items-center gap-1 border-b border-border/60 pr-3 pl-2 text-xs hover:bg-muted/50 focus-within:bg-muted/50 md:pl-4"
    >
      <div className="relative z-10 flex items-center">
        <PriorityPicker
          look="ghost"
          showLabel={false}
          value={issue.priority}
          onChange={(priority) => edit(issue, { priority })}
          className="w-6 justify-center px-0"
        />
      </div>
      <span className="hidden w-16 shrink-0 font-mono text-[0.6875rem] text-muted-foreground sm:block">
        {issue.key}
      </span>
      <div className="relative z-10 flex items-center">
        <StatePicker
          look="ghost"
          showLabel={false}
          value={issue.state}
          onChange={(state) => edit(issue, { state })}
          className="w-6 justify-center px-0"
        />
      </div>
      <Link
        href={`/issues/${issue.key}`}
        className="min-w-0 flex-1 truncate pl-1 font-medium outline-none after:absolute after:inset-0 focus-visible:underline"
        data-issue-link
      >
        <span className="sr-only sm:hidden">{issue.key} </span>
        {issue.title}
      </Link>
      {issue.needsInput ? <NeedsInputBadge className="relative z-0" /> : null}
      {issue.taskCounts?.awaitingApproval ? (
        <AwaitingApprovalBadge
          count={issue.taskCounts.awaitingApproval}
          className="relative z-0"
        />
      ) : null}
      <div className="hidden shrink-0 items-center gap-1 md:flex">
        {issue.labels.slice(0, 2).map((label) => (
          <LabelChip key={label} label={label} />
        ))}
        {extraLabels > 0 ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <span
                  tabIndex={0}
                  className="relative z-10 inline-flex h-5 items-center rounded-full border border-border px-1.5 text-[0.625rem] text-muted-foreground"
                />
              }
            >
              +{extraLabels}
            </TooltipTrigger>
            <TooltipContent>{issue.labels.slice(2).join(", ")}</TooltipContent>
          </Tooltip>
        ) : null}
      </div>
      <div className="hidden shrink-0 items-center gap-1 sm:flex">
        {issue.estimate ? <EstimateChip estimate={issue.estimate} /> : null}
        <TaskProgress counts={issue.taskCounts} />
        <DueChip issue={issue} />
      </div>
      <span
        className="hidden w-10 shrink-0 text-right text-[0.6875rem] text-muted-foreground tabular-nums lg:block"
        title={`Updated ${fullDateTime(issue.updatedAt)}`}
      >
        {shortAgo(issue.updatedAt)}
      </span>
      <div className="relative z-10 flex items-center">
        <AssigneePicker
          look="ghost"
          showLabel={false}
          value={issue.assigneeUserId}
          users={users}
          onChange={(assigneeUserId) => edit(issue, { assigneeUserId })}
          className="w-7 justify-center px-0"
        />
      </div>
      {assignee ? <span className="sr-only">Assigned to {assignee.displayName}</span> : null}
    </li>
  )
}

